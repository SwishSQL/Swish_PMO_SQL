// SWiSH World single sign-on: the pure parts of the handoff (server/sso.ts) - the token check, the host check, the
// landing path and the mapping rule. No database and no server: `npm test` runs it with the other tests.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import {
  CLOCK_TOLERANCE_SECONDS,
  HUB_ISSUER,
  KNOWN_HOSTS,
  landingPath,
  mappingRefused,
  normalizeEmail,
  ownHosts,
  sharedSecret,
  sourceCode,
  verifyHandoffToken,
} from '../server/sso';

// The shape of SSO_SECRET_PMO (64 hex characters), not the real one.
const SECRET = 'ab12'.padEnd(64, 'f');
const NOW = 1_800_000_000;

const part = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64url');
/** A token as SWiSH World mints it with jsonwebtoken: HS256, iss swish-task-hub, aud PMO, 60 seconds. */
function sign(payload: Record<string, unknown>, secret = SECRET, header: Record<string, unknown> = { alg: 'HS256', typ: 'JWT' }): string {
  const body = `${part(header)}.${part(payload)}`;
  return `${body}.${crypto.createHmac('sha256', secret).update(body).digest('base64url')}`;
}
const claims = (over: Record<string, unknown> = {}) => ({
  email: 'Someone@swishhh.net',
  name: 'Someone',
  role: 'USER',
  returnUrl: 'https://pmo.swishhh.net/#/my-work',
  iat: NOW,
  exp: NOW + 60,
  iss: HUB_ISSUER,
  aud: 'PMO',
  ...over,
});
const verify = (token: string, now = NOW) => verifyHandoffToken(token, SECRET, { audience: 'PMO', now });
const reason = (token: string, now = NOW) => {
  const r = verify(token, now);
  return r.ok ? 'ok' : r.reason;
};

test('a token SWiSH World signed for PMO is accepted, with its claims', () => {
  const r = verify(sign(claims()));
  assert.equal(r.ok, true);
  if (r.ok) {
    assert.equal(r.claims.email, 'Someone@swishhh.net');
    assert.equal(r.claims.returnUrl, 'https://pmo.swishhh.net/#/my-work');
  }
  assert.equal(reason(sign(claims({ aud: ['PMO', 'OTHER'] }))), 'ok', 'an audience list that names us');
  assert.equal(reason(sign(claims(), SECRET, { alg: 'HS256' })), 'ok', 'typ is optional');
  assert.equal(reason(sign(claims({ nbf: NOW - 1 }))), 'ok', 'nbf in the past');
});

test('another secret, a changed payload, alg none or HS512, another issuer or audience: refused', () => {
  assert.equal(reason(sign(claims(), 'another-secret-'.padEnd(64, 'x'))), 'signature');
  const [h, , s] = sign(claims()).split('.');
  assert.equal(reason(`${h}.${part(claims({ email: 'boss@swishhh.net' }))}.${s}`), 'signature', 'payload swapped under the same signature');
  assert.equal(reason(sign(claims(), SECRET, { alg: 'none' })), 'algorithm');
  assert.equal(reason(`${part({ alg: 'none' })}.${part(claims())}.`), 'malformed', 'alg none with an empty signature');
  assert.equal(reason(sign(claims(), SECRET, { alg: 'HS512' })), 'algorithm');
  assert.equal(reason(sign(claims(), SECRET, { alg: 'hs256' })), 'algorithm', 'exactly HS256');
  assert.equal(reason(sign(claims({ iss: 'someone-else' }))), 'issuer');
  assert.equal(reason(sign(claims({ iss: undefined }))), 'issuer');
  assert.equal(reason(sign(claims({ aud: 'KPI' }))), 'audience');
  assert.equal(reason(sign(claims({ aud: ['KPI', 'GROWTH'] }))), 'audience');
  assert.equal(reason(sign(claims({ aud: undefined }))), 'audience');
});

test('exp, nbf and iat: 60 seconds of life plus the clock tolerance, nothing from the future', () => {
  const at = (over: Record<string, unknown>, now: number) => reason(sign(claims(over)), now);
  assert.equal(at({}, NOW + 59), 'ok');
  assert.equal(at({}, NOW + 60 + CLOCK_TOLERANCE_SECONDS), 'ok', 'expired within the tolerance: still accepted');
  assert.equal(at({}, NOW + 60 + CLOCK_TOLERANCE_SECONDS + 1), 'expired');
  assert.ok(CLOCK_TOLERANCE_SECONDS <= 5, 'a handoff link must not outlive its 60 seconds by more than a few seconds');
  assert.equal(at({ exp: undefined }, NOW), 'no-expiry', 'a token that never expires is not one of ours');
  assert.equal(at({ exp: 'soon' }, NOW), 'no-expiry');
  assert.equal(at({ nbf: NOW + CLOCK_TOLERANCE_SECONDS + 1 }, NOW), 'not-yet-valid');
  assert.equal(at({ nbf: NOW + CLOCK_TOLERANCE_SECONDS }, NOW), 'ok');
  assert.equal(at({ nbf: 'later' }, NOW), 'not-yet-valid');
  assert.equal(at({ iat: NOW + CLOCK_TOLERANCE_SECONDS + 1 }, NOW), 'issued-in-future');
  assert.equal(at({ iat: undefined }, NOW), 'ok', 'iat is optional');
});

test('malformed tokens are refused without throwing', () => {
  for (const bad of ['', 'abc', 'a.b', 'a.b.c.d', '..', 'a..c', '!!.!!.!!', 'a b.c.d', `${part('x')}.${part(claims())}.AAAA`, `${part({ alg: 'HS256' })}.notjson.AAAA`]) {
    assert.equal(verify(bad).ok, false, JSON.stringify(bad));
  }
  // Well signed, but the header or the payload is not an object.
  const signedRaw = (head: unknown, body: unknown) => {
    const text = `${part(head)}.${part(body)}`;
    return `${text}.${crypto.createHmac('sha256', SECRET).update(text).digest('base64url')}`;
  };
  assert.equal(reason(signedRaw({ alg: 'HS256' }, [1, 2])), 'payload');
  assert.equal(reason(signedRaw({ alg: 'HS256' }, 'text')), 'payload');
  assert.equal(reason(signedRaw(['HS256'], claims())), 'algorithm');
  assert.equal(reason(signedRaw({ alg: 'HS256' }, null)), 'payload');
});

test('ownHosts: the known public host, APP_URL and the forwarded host (first value, lower-cased); a bad APP_URL adds nothing', () => {
  assert.deepEqual([...ownHosts()], KNOWN_HOSTS);
  assert.deepEqual([...ownHosts({ appUrl: 'https://PMO.swishhh.net/' })], ['pmo.swishhh.net']);
  assert.deepEqual([...ownHosts({ appUrl: 'https://pmo-test.swishhh.net:8443', forwardedHost: 'Pmo.Swishhh.Net, 10.0.0.1' })], [
    'pmo.swishhh.net',
    'pmo-test.swishhh.net:8443',
  ]);
  assert.deepEqual([...ownHosts({ forwardedHost: 'world.swishhh.net' })], ['pmo.swishhh.net', 'world.swishhh.net']);
  assert.deepEqual([...ownHosts({ appUrl: 'not a url', forwardedHost: '  ' })], ['pmo.swishhh.net']);
});

test('landingPath keeps our own pages, hash routes included, and sends everything else to the Portfolio', () => {
  const hosts = ownHosts({ appUrl: 'https://pmo.swishhh.net' });
  const to = (url: unknown) => landingPath(url, hosts);
  assert.equal(to('https://pmo.swishhh.net/#/projects/12/plan?task=345'), '/#/projects/12/plan?task=345', 'a task deep link');
  assert.equal(to('https://pmo.swishhh.net/'), '/', 'the Apps tile');
  assert.equal(to('https://pmo.swishhh.net'), '/');
  assert.equal(to('HTTPS://PMO.SWISHHH.NET/#/updates'), '/#/updates', 'host case does not matter');
  assert.equal(to('/#/my-work'), '/#/my-work', 'a relative path is ours');
  assert.equal(to('https://pmo.swishhh.net/#/follow-up?x=1&y=2'), '/#/follow-up?x=1&y=2');
  assert.equal(to('http://pmo.swishhh.net/#/assignments'), '/#/assignments', 'plain http on our host (IIS redirects it)');
  // Not ours, or not a page: the Portfolio.
  assert.equal(to('https://world.swishhh.net/'), '/');
  assert.equal(to('https://evil.example/#/projects/1'), '/');
  assert.equal(to('//evil.example/x'), '/', 'protocol-relative');
  assert.equal(to('https://pmo.swishhh.net//evil.example'), '/', 'a path that would be protocol-relative as a Location');
  assert.equal(to('https://pmo.swishhh.net/\\evil.example'), '/');
  assert.equal(to('https://pmo.swishhh.net/api/meta'), '/', 'never the API');
  assert.equal(to('https://pmo.swishhh.net/api'), '/');
  assert.equal(to('https://pmo.swishhh.net/?sso=no-user&email=x'), '/', 'never the sign-in page with a reason');
  assert.equal(to('https://pmo.swishhh.net/login'), '/', 'never the sign-in page itself');
  assert.equal(to('https://pmo.swishhh.net/login?sso=disabled&email=x'), '/');
  assert.equal(to('https://pmo.swishhh.net/LOGIN/'), '/');
  assert.equal(to('javascript:alert(1)'), '/');
  assert.equal(to('ftp://pmo.swishhh.net/'), '/');
  assert.equal(to('https://pmo.swishhh.net:8443/#/x'), '/', 'another port is another host');
  assert.equal(to('https://pmo.swishhh.net.evil.example/'), '/');
  assert.equal(to(undefined), '/');
  assert.equal(to(42), '/');
  assert.equal(to('   '), '/');
  assert.equal(landingPath('https://pmo.swishhh.net/#/x', new Set()), '/', 'no own host known: nothing is honoured');
  assert.equal(landingPath(undefined, hosts, '/#/my-work'), '/#/my-work', 'another fallback');
});

test('a SWiSH World identity mapping may only sign in as the same e-mail, never as an administrator', () => {
  const was = process.env.OWNER_EMAIL;
  try {
    process.env.OWNER_EMAIL = 'owner@swishhh.net';
    const member = { email: 'Someone@swishhh.net', role_id: 'member', is_system_admin: false };
    assert.equal(mappingRefused(member, 'someone@swishhh.net'), false, 'same e-mail, plain member');
    assert.equal(mappingRefused(member, 'other@swishhh.net'), true, 'another person');
    assert.equal(mappingRefused({ ...member, role_id: 'admin' }, 'someone@swishhh.net'), true, 'PMO admin');
    assert.equal(mappingRefused({ ...member, is_system_admin: true }, 'someone@swishhh.net'), true, 'system admin');
    assert.equal(mappingRefused({ ...member, is_system_admin: 1 }, 'someone@swishhh.net'), true, 'system admin as a bit');
    assert.equal(mappingRefused({ ...member, email: 'Owner@swishhh.net' }, 'owner@swishhh.net'), true, 'owner');
  } finally {
    if (was === undefined) delete process.env.OWNER_EMAIL;
    else process.env.OWNER_EMAIL = was;
  }
});

test('normalizeEmail, sharedSecret and sourceCode read what they are given', () => {
  assert.equal(normalizeEmail('  Someone@Swishhh.NET '), 'someone@swishhh.net');
  assert.equal(normalizeEmail(42), '');
  assert.equal(normalizeEmail(undefined), '');
  assert.equal(sharedSecret({ TASK_HUB_SSO_SECRET: '  abc ' }), 'abc');
  assert.equal(sharedSecret({}), '');
  assert.equal(sourceCode({}), 'PMO');
  assert.equal(sourceCode({ TASK_HUB_SOURCE_CODE: ' pmo2 ' }), 'pmo2');
  assert.equal(sourceCode({ TASK_HUB_SOURCE_CODE: '  ' }), 'PMO');
});
