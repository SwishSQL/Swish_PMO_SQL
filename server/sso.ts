/**
 * SWiSH World single sign-on: the pure parts of the handoff (no database, no Express), so they can be tested on
 * their own in test/sso.test.ts. routes/sso.ts puts them together.
 *
 * SWiSH World (world.swishhh.net, the company's task hub) opens SWiSH PMO through
 *
 *     GET /api/sso/handoff?token=<60-second JWT>
 *
 * The token is signed with the shared secret (HS256, issuer "swish-task-hub", audience = this app's code in SWiSH
 * World, PMO) and carries the person's e-mail, name, role and the page to land on (returnUrl); when SWiSH World's
 * Settings -> Identity mapping knows the person's PMO account, also sourceUsername / sourceUserId / sourceName.
 * This project has no JWT library, so the token is checked here with node:crypto: the algorithm is pinned to HS256
 * (an "alg" of none or anything else is refused), then the signature, the issuer, the audience, exp and nbf.
 */
import crypto from 'node:crypto';
import { ADMIN_ROLE_ID } from '../shared/permissions';
import { isOwnerEmail } from './ownerEmails';

export const HUB_ISSUER = 'swish-task-hub';
/** The code SWiSH World knows this app by: the token's audience. TASK_HUB_SOURCE_CODE in .env overrides it. */
export const DEFAULT_SOURCE_CODE = 'PMO';
/**
 * Seconds of clock difference tolerated on exp, nbf and iat. The hub runs on the same server, so a few seconds is
 * plenty; more would let a handoff link (which sits in the browser history and the IIS log) be replayed for that long
 * after its 60 seconds. The other SWiSH apps allow 0 (jsonwebtoken's default).
 */
export const CLOCK_TOLERANCE_SECONDS = 5;
/** The shared secret is a 64-character value; anything shorter is a setting gone wrong, not a secret. */
export const MIN_SECRET_LENGTH = 32;
/** Public hosts this app answers on besides APP_URL. IIS/ARR rewrites to 127.0.0.1:8090, so the Host header is no use here. */
export const KNOWN_HOSTS = ['pmo.swishhh.net'];

/** What SWiSH World puts in the token. Typed as unknown: nothing in it is trusted until checked. */
export interface HandoffClaims {
  iss?: unknown;
  aud?: unknown;
  exp?: unknown;
  nbf?: unknown;
  iat?: unknown;
  email?: unknown;
  name?: unknown;
  role?: unknown;
  returnUrl?: unknown;
  sourceUsername?: unknown;
  sourceUserId?: unknown;
  sourceName?: unknown;
}

export type TokenCheck = { ok: true; claims: HandoffClaims } | { ok: false; reason: string };

/** The columns of users the handoff needs to decide; nothing else is read. */
export interface AccountRow {
  id: number;
  email: string;
  active: boolean | number | null;
  role_id: string | null;
  is_system_admin: boolean | number | null;
}

export function sharedSecret(env: NodeJS.ProcessEnv = process.env): string {
  return (env.TASK_HUB_SSO_SECRET ?? '').trim();
}

export function sourceCode(env: NodeJS.ProcessEnv = process.env): string {
  return (env.TASK_HUB_SOURCE_CODE ?? '').trim() || DEFAULT_SOURCE_CODE;
}

const BASE64URL = /^[A-Za-z0-9_-]+$/;

function decodePart(part: string): unknown {
  try {
    return JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));
  } catch {
    return undefined;
  }
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isNumber = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

/**
 * Checks a token the way jsonwebtoken's verify({ algorithms: ['HS256'], issuer, audience }) does, plus a tolerance
 * on the times. `now` is in seconds since the epoch. Never throws: a malformed token is a refused token.
 */
export function verifyHandoffToken(
  token: string,
  secret: string,
  options: { audience: string; issuer?: string; now?: number; toleranceSeconds?: number },
): TokenCheck {
  const issuer = options.issuer ?? HUB_ISSUER;
  const now = options.now ?? Math.floor(Date.now() / 1000);
  const tolerance = options.toleranceSeconds ?? CLOCK_TOLERANCE_SECONDS;
  if (typeof token !== 'string' || !token) return { ok: false, reason: 'missing' };
  const parts = token.split('.');
  if (parts.length !== 3 || parts.some((p) => !p || !BASE64URL.test(p))) return { ok: false, reason: 'malformed' };
  const [head, body, signature] = parts as [string, string, string];

  const header = decodePart(head);
  if (!isObject(header) || header.alg !== 'HS256') return { ok: false, reason: 'algorithm' };

  // Compared in constant time, and only when the lengths agree (timingSafeEqual throws otherwise).
  const expected = crypto.createHmac('sha256', secret).update(`${head}.${body}`).digest();
  const given = Buffer.from(signature, 'base64url');
  if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) return { ok: false, reason: 'signature' };

  const claims = decodePart(body);
  if (!isObject(claims)) return { ok: false, reason: 'payload' };
  if (claims.iss !== issuer) return { ok: false, reason: 'issuer' };
  const aud = claims.aud;
  const audienceOk = typeof aud === 'string' ? aud === options.audience : Array.isArray(aud) && aud.includes(options.audience);
  if (!audienceOk) return { ok: false, reason: 'audience' };
  if (!isNumber(claims.exp)) return { ok: false, reason: 'no-expiry' };
  if (now > claims.exp + tolerance) return { ok: false, reason: 'expired' };
  if (claims.nbf !== undefined && (!isNumber(claims.nbf) || claims.nbf - tolerance > now)) return { ok: false, reason: 'not-yet-valid' };
  if (claims.iat !== undefined && (!isNumber(claims.iat) || claims.iat - tolerance > now)) return { ok: false, reason: 'issued-in-future' };
  return { ok: true, claims: claims as HandoffClaims };
}

/** Trimmed and lower-cased, '' for anything that is not text: how the sign-in form compares e-mails (lower(email)). */
export function normalizeEmail(value: unknown): string {
  return typeof value === 'string' ? value.trim().toLowerCase() : '';
}

/**
 * The hosts a returnUrl may point at: the known public host, the public address in APP_URL, and the host the proxy
 * says the browser asked for (x-forwarded-host, when IIS passes it). Not the Host header: behind ARR it reads
 * 127.0.0.1:8090 on every request, and the redirect is a relative path anyway.
 */
export function ownHosts(input: { appUrl?: string; forwardedHost?: string } = {}): Set<string> {
  const hosts = new Set<string>(KNOWN_HOSTS);
  if (input.appUrl) {
    try {
      hosts.add(new URL(input.appUrl).host.toLowerCase());
    } catch {
      /* a malformed APP_URL adds nothing */
    }
  }
  const forwarded = (input.forwardedHost ?? '').split(',')[0]?.trim().toLowerCase();
  if (forwarded) hosts.add(forwarded);
  return hosts;
}

/**
 * Where to land after the sign-in. SWiSH World sends the full address of the page: the tile's address
 * (https://pmo.swishhh.net/) or a task's deep link (https://pmo.swishhh.net/#/projects/12/plan?task=345). Only an
 * http(s) address on one of our own hosts is honoured, never the API or the sign-in page itself; everything else
 * lands on the Portfolio ("/"). The result is a relative path, hash included (the client is a hash router), so the
 * browser stays on the public address it came in on, whatever host the proxy forwarded.
 */
export function landingPath(returnUrl: unknown, hosts: Set<string>, fallback = '/'): string {
  if (typeof returnUrl !== 'string' || !returnUrl.trim()) return fallback;
  try {
    // A relative path resolves against our own host; "//other" and "/\other" resolve to that other host and fail below.
    const url = new URL(returnUrl.trim(), `https://${KNOWN_HOSTS[0]}`);
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return fallback;
    if (!hosts.has(url.host.toLowerCase())) return fallback;
    if (/^\/api(\/|$)/i.test(url.pathname)) return fallback;
    if (/^\/login(\/|$)/i.test(url.pathname) || url.searchParams.has('sso')) return fallback;
    const path = `${url.pathname}${url.search}${url.hash}`;
    // A Location of "//host" would leave the site: only a plain path goes out.
    return path.startsWith('/') && !path.startsWith('//') ? path : fallback;
  } catch {
    return fallback;
  }
}

/** PMO admins, system admins and the owners: a SWiSH World identity mapping may never sign in as one of them. */
export function isAdminAccount(row: Pick<AccountRow, 'email' | 'role_id' | 'is_system_admin'>): boolean {
  return row.role_id === ADMIN_ROLE_ID || Boolean(row.is_system_admin) || isOwnerEmail(String(row.email ?? ''));
}

/**
 * Whether a mapping from SWiSH World (sourceUserId / sourceUsername) may sign in as this account. Every PMO account
 * has its own e-mail, so a mapped account with another e-mail is another person: refused. So is any administrator:
 * a mapping must never hand out more than the person's own access.
 */
export function mappingRefused(candidate: Pick<AccountRow, 'email' | 'role_id' | 'is_system_admin'>, tokenEmail: string): boolean {
  const own = normalizeEmail(candidate.email);
  if (own && own !== tokenEmail) return true;
  return isAdminAccount(candidate);
}
