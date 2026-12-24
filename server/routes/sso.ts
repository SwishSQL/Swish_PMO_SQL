/**
 * SWiSH World single sign-on handoff: GET /api/sso/handoff?token=<JWT>
 *
 * SWiSH World (world.swishhh.net) sends the browser here with a 60-second token (checked in ../sso.ts). The e-mail
 * in it is matched to an active account, and that account gets its normal session: the same sessions row
 * (createSession in ../auth.ts), the same last_login_at stamp and the same pmo_session cookie as POST /api/auth/login.
 * Then a 302 to the page SWiSH World asked for (/#/projects/12/plan?task=345) or the Portfolio.
 *
 * The rules, the same as in every SWiSH app:
 * - Accounts are never created, and the role in the token is ignored: permissions come from the account's role here.
 * - No account with that e-mail: back to the sign-in page, /login?sso=no-user (Login.tsx explains). Switched off:
 *   ?sso=disabled. A SWiSH World identity mapping (sourceUserId / sourceUsername) is tried only when no e-mail
 *   matches, and may only point at an account with the same e-mail that is not an administrator: ?sso=mapping-refused.
 * - An account that is active but has no password yet (must_set_password) or is on an emailed temporary password
 *   (temp_password) is signed in: SWiSH World has already verified the mailbox. The temporary-password gate in
 *   requireAuth still applies afterwards (choose a password before anything else opens).
 * - Mounted in index.ts ABOVE requireAuth (a public GET: no session yet, nothing to carry). The token is never
 *   logged, and neither is req.url: it carries the token.
 * - Configuration (.env): TASK_HUB_SSO_SECRET (= SSO_SECRET_PMO in SWiSH World's .env), optional TASK_HUB_SOURCE_CODE
 *   (default PMO), APP_URL (the public host for the return-address check).
 */
import type { Request, Response } from 'express';
import { Router } from 'express';
import { db } from '../db';
import { SESSION_COOKIE, createSession, logSession, sessionCookie, sessionRef } from '../auth';
import { MIN_SECRET_LENGTH, landingPath, mappingRefused, normalizeEmail, ownHosts, sharedSecret, sourceCode, verifyHandoffToken } from '../sso';
import type { AccountRow } from '../sso';

export const ssoRouter = Router();

// Failed handoffs per address, in memory, like the sign-in form's failed passwords: enough to stop someone
// trying tokens against this instance. Generous, because a whole store shares one address, and a good token
// never counts.
type Strikes = { count: number; until: number };
const failures = new Map<string, Strikes>();
const MAX_FAILURES = 60;
const WINDOW_MS = 15 * 60_000;
const live = (s: Strikes | undefined) => (s && s.until > Date.now() ? s : undefined);
function strike(key: string): void {
  const cur = live(failures.get(key)) ?? { count: 0, until: Date.now() + WINDOW_MS };
  failures.set(key, { count: cur.count + 1, until: cur.until });
  if (failures.size > 5000) for (const [k, v] of failures) if (!live(v)) failures.delete(k);
}

const APP_NAME = 'SWiSH PMO';
// role_id reads 'admin' for anyone who holds the PMO admin role among their system roles: isAdminAccount goes by it.
const ACCOUNT_COLUMNS = `id, email, active, CASE WHEN EXISTS (SELECT 1 FROM user_roles ur WHERE ur.user_id = users.id AND ur.role_id = 'admin') THEN 'admin' ELSE role_id END AS role_id, is_system_admin`;

function plain(res: Response, status: number, message: string): void {
  res.status(status).set('Cache-Control', 'no-store, private').set('Referrer-Policy', 'no-referrer').type('text/plain; charset=utf-8').send(message);
}

/**
 * Back to the sign-in page with the reason. The SPA shows it on any path when there is no session (index.ts serves
 * index.html for every non-API path, and the hash router ignores the path and the query), so the address is /login:
 * a name SWiSH World's "Test sign-in as me" recognises as the sign-in page, where "/" would read as a success.
 * Login.tsx reads ?sso= and ?email=, then puts the address back to "/".
 */
function toSignIn(res: Response, reason: string, email: string): void {
  const params = new URLSearchParams({ sso: reason });
  if (email) params.set('email', email);
  res.set('Cache-Control', 'no-store, private').set('Referrer-Policy', 'no-referrer').redirect(302, `/login?${params.toString()}`);
}

async function accountsByEmail(email: string): Promise<AccountRow[]> {
  const { rows } = await db.query<AccountRow>(`SELECT TOP (2) ${ACCOUNT_COLUMNS} FROM users WHERE lower(email) = $1`, [email]);
  return rows;
}

async function handoff(req: Request, res: Response): Promise<void> {
  const secret = sharedSecret();
  if (secret.length < MIN_SECRET_LENGTH) {
    plain(
      res,
      500,
      `TASK_HUB_SSO_SECRET is not configured on ${APP_NAME} (it must be the 64-character value of SSO_SECRET_PMO from SWiSH World's .env, at least ${MIN_SECRET_LENGTH} characters). Ask IT.`,
    );
    return;
  }
  const ipKey = req.ip ?? 'unknown';
  if ((live(failures.get(ipKey))?.count ?? 0) >= MAX_FAILURES) {
    plain(res, 429, `Too many sign-in attempts from this address. Wait 15 minutes, then open ${APP_NAME} from SWiSH World again.`);
    return;
  }

  const token = typeof req.query.token === 'string' ? req.query.token : '';
  const checked = verifyHandoffToken(token, secret, { audience: sourceCode() });
  if (!checked.ok) {
    strike(ipKey);
    plain(res, 401, `This SWiSH World sign-in link is invalid or has expired (links last 60 seconds). Go back to SWiSH World and open ${APP_NAME} again.`);
    return;
  }
  const { claims } = checked;
  const email = normalizeEmail(claims.email);
  if (!email.includes('@')) {
    strike(ipKey);
    plain(res, 401, 'The SWiSH World sign-in token did not include an e-mail address.');
    return;
  }

  // 1) The e-mail, as the sign-in form matches it. The column is unique, so two rows cannot happen here; the answer
  //    is kept for parity with the other apps.
  const matches = await accountsByEmail(email);
  if (matches.length > 1) {
    toSignIn(res, 'ambiguous', email);
    return;
  }
  let account: AccountRow | undefined = matches[0];

  // 2) Only when no e-mail matched: the PMO account SWiSH World mapped to this person (Settings -> Identity mapping),
  //    by our user id, else by a login name (which here is an e-mail). Allowed only for the same e-mail and never
  //    for an administrator, so a mapping can never hand out someone else's access.
  if (!account) {
    const mappedId = String(claims.sourceUserId ?? '').trim();
    const mappedLogin = normalizeEmail(claims.sourceUsername);
    let candidate: AccountRow | undefined;
    if (/^\d{1,9}$/.test(mappedId)) {
      ({ rows: [candidate] } = await db.query<AccountRow>(`SELECT ${ACCOUNT_COLUMNS} FROM users WHERE id = $1`, [Number(mappedId)]));
    }
    if (!candidate && mappedLogin && mappedLogin !== email) {
      const byLogin = await accountsByEmail(mappedLogin);
      if (byLogin.length > 1) {
        toSignIn(res, 'ambiguous', email);
        return;
      }
      candidate = byLogin[0];
    }
    if (candidate) {
      if (mappingRefused(candidate, email)) {
        toSignIn(res, 'mapping-refused', email);
        return;
      }
      account = candidate;
    }
  }

  if (!account) {
    toSignIn(res, 'no-user', email);
    return;
  }
  if (!account.active) {
    toSignIn(res, 'disabled', email);
    return;
  }

  // The same three statements as a password sign-in (routes/auth.ts, POST /login).
  await db.query('UPDATE users SET last_login_at = SYSDATETIMEOFFSET() WHERE id = $1', [account.id]);
  const { token: session, expires } = await createSession(account.id);
  res.cookie(SESSION_COOKIE, session, sessionCookie(req, expires));
  logSession(`started ref=${sessionRef(session)} user=${account.id} by=sso`);
  res.set('Cache-Control', 'no-store, private').set('Referrer-Policy', 'no-referrer');
  res.redirect(302, landingPath(claims.returnUrl, ownHosts({ appUrl: process.env.APP_URL, forwardedHost: req.get('x-forwarded-host') })));
}

ssoRouter.get('/handoff', (req, res) => {
  // Express 4 does not catch a rejected promise from a handler, and the shared error handler answers JSON: this
  // route answers plain text and logs the message only (never req.url, which carries the token).
  handoff(req, res).catch((error: unknown) => {
    console.error('[sso] handoff failed:', error instanceof Error ? error.message : error);
    if (!res.headersSent) plain(res, 500, `${APP_NAME} could not complete the SWiSH World sign-in. Try again, or sign in with your e-mail and password.`);
  });
});
