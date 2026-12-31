// End to end through the API: the real server on an empty SQL Server database made for the run (and dropped after),
// no company data. The login in TEST_MSSQL_* may create databases (see docs/DEPLOY-IT.md, local testing). Covers the rules that matter most: who may do what, deadline changes and their approval,
// notifications, and the working calendar. Run with `npm test`.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import http from 'node:http';
import net from 'node:net';
import type { ChildProcess } from 'node:child_process';
import { appendFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import sql from 'mssql';
import { addDays, todayIso, weekStart, weekday } from '../shared/dates';
import { replyTag } from '../server/inbound';

const ROOT = path.resolve(__dirname, '..');
const INBOUND_SECRET = 'test-inbound-secret-0123456789';
const PORT = 18000 + Math.floor(Math.random() * 1000);
const BASE = `http://127.0.0.1:${PORT}`;
let server: ChildProcess;
let dir: string;
let testDb = '';

// The server under test gets its own database on a SQL Server the tester provides (TEST_MSSQL_HOST, _PORT, _USER, _PASSWORD).
const admin = () => ({ server: process.env.TEST_MSSQL_HOST || 'localhost', port: Number(process.env.TEST_MSSQL_PORT || 1433), user: process.env.TEST_MSSQL_USER, password: process.env.TEST_MSSQL_PASSWORD, database: 'master', options: { encrypt: false, trustServerCertificate: true } });
async function adminRun(text: string) {
  const pool = await new sql.ConnectionPool(admin()).connect();
  try {
    await pool.request().batch(text);
  } finally {
    await pool.close();
  }
}
/** A query on the database under test: for what the application stores, and to write as another version would. */
async function testRun(text: string): Promise<any[]> {
  const pool = await new sql.ConnectionPool({ ...admin(), database: testDb }).connect();
  try {
    return (await pool.request().batch(text)).recordset ?? [];
  } finally {
    await pool.close();
  }
}
let serverEnv: NodeJS.ProcessEnv = {};
/** A second start of the application on the same database, as after an update. Returns what it printed. */
async function startAgain(): Promise<string> {
  const again = spawn(process.execPath, [path.join(ROOT, 'node_modules/tsx/dist/cli.mjs'), path.join(ROOT, 'server/index.ts')], { cwd: dir, env: { ...serverEnv, PORT: String(PORT + 1000) } });
  let out = '';
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`the second start did not finish:\n${out}`)), 90_000);
    const on = (chunk: Buffer) => {
      out += chunk.toString();
      if (/listening on/.test(out)) {
        clearTimeout(timer);
        resolve();
      }
    };
    again.stdout!.on('data', on);
    again.stderr!.on('data', on);
    again.on('exit', (code) => reject(new Error(`the second start exited (${code}):\n${out}`)));
  });
  await new Promise<void>((resolve) => {
    if (again.exitCode !== null || again.signalCode !== null) return resolve();
    again.once('exit', () => resolve());
    again.kill();
  });
  return out;
}
let ownerToken = '';
let log = '';

// A stand-in for the Anthropic API: the real SDK code in the server talks to this, so no network and no key.
// Tests set aiAnswer to what the "model" should say, and read aiCalls to see what the server sent it.
let aiAnswer: any = { reply: '', assumptions: [], draft: {} };
let aiStop = 'end_turn';
/** When set, the stand-in refuses a request that carries the optional settings (as a model that does not take them would). */
let aiRejectOptional = false;
const aiCalls: any[] = [];
let aiServer: http.Server;

// A stand-in for the mail server (Microsoft 365 in production): it speaks just enough SMTP to take a message and
// keeps what it was given. Nothing here is a real mailbox or a real password.
interface Mail { from: string; to: string[]; raw: string }
const mails: Mail[] = [];
let smtpRefuse = false;
/** The next messages, this many, are answered "not now" the way Microsoft 365 does when too many connections are open. */
let smtpBusy = 0;
/** How long the stand-in takes to accept a message, and how many messages it was being given at once. */
let smtpDelay = 0;
let smtpOpen = 0;
let smtpPeak = 0;
let smtpServer: net.Server;
let smtpPort = 0;
let aiPort = 0;

before(async () => {
  smtpServer = net.createServer((sock) => {
    let buf = '';
    let mail: Mail | null = null;
    let data = false;
    let loginStep = 0;
    let inMail = false;
    const say = (l: string) => sock.write(l + '\r\n');
    const endMail = () => {
      if (inMail) smtpOpen -= 1;
      inMail = false;
    };
    say('220 test ESMTP');
    sock.on('data', (chunk) => {
      buf += chunk.toString('latin1');
      for (;;) {
        if (data) {
          const end = buf.indexOf('\r\n.\r\n');
          if (end < 0) return;
          mail!.raw = buf.slice(0, end);
          buf = buf.slice(end + 5);
          data = false;
          const got = mail!;
          const answer = () => {
            endMail();
            if (smtpBusy > 0) {
              smtpBusy -= 1;
              say('432 4.3.2 Concurrent connections limit exceeded');
            } else {
              mails.push(got);
              say('250 queued');
            }
          };
          if (smtpDelay) setTimeout(answer, smtpDelay);
          else answer();
          continue;
        }
        const nl = buf.indexOf('\r\n');
        if (nl < 0) return;
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 2);
        const up = line.toUpperCase();
        if (loginStep === 1) { loginStep = 2; say('334 UGFzc3dvcmQ6'); }
        else if (loginStep === 2) { loginStep = 0; say('235 ok'); }
        else if (up.startsWith('EHLO') || up.startsWith('HELO')) say('250-test\r\n250 AUTH PLAIN LOGIN');
        else if (up.startsWith('AUTH LOGIN')) { loginStep = 1; say('334 VXNlcm5hbWU6'); }
        else if (up.startsWith('AUTH')) say('235 ok');
        else if (up.startsWith('MAIL FROM')) {
          mail = { from: line, to: [], raw: '' };
          endMail();
          inMail = true;
          smtpOpen += 1;
          smtpPeak = Math.max(smtpPeak, smtpOpen);
          say('250 ok');
        }
        else if (up.startsWith('RCPT TO')) {
          if (smtpRefuse) { endMail(); say('550 no such mailbox'); }
          else { mail!.to.push(line.replace(/^RCPT TO:\s*<?|>?\s*$/gi, '')); say('250 ok'); }
        }
        else if (up === 'DATA') { data = true; say('354 go'); }
        else if (up === 'QUIT') { say('221 bye'); sock.end(); }
        else say('250 ok');
      }
    });
    sock.on('error', () => undefined);
    sock.on('close', endMail);
  });
  await new Promise<void>((r) => smtpServer.listen(0, '127.0.0.1', () => r()));
  smtpPort = (smtpServer.address() as { port: number }).port;

  aiServer = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      try {
        aiCalls.push(JSON.parse(body));
      } catch {
        aiCalls.push({ unreadable: body });
      }
      res.setHeader('content-type', 'application/json');
      const last = aiCalls[aiCalls.length - 1];
      if (aiRejectOptional && (last.thinking || last.fallbacks)) {
        res.statusCode = 400;
        res.end(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: 'thinking: not supported on this model' } }));
        return;
      }
      res.end(
        JSON.stringify({
          id: 'msg_test',
          type: 'message',
          role: 'assistant',
          model: 'claude-opus-5-5',
          content: [{ type: 'text', text: JSON.stringify(aiAnswer) }],
          stop_reason: aiStop,
          stop_sequence: null,
          usage: { input_tokens: 10, output_tokens: 10 },
        }),
      );
    });
  });
  await new Promise<void>((r) => aiServer.listen(0, '127.0.0.1', () => r()));
  aiPort = (aiServer.address() as { port: number }).port;

  dir = mkdtempSync(path.join(tmpdir(), 'pmo-test-'));
  testDb = `pmo_test_${randomBytes(4).toString('hex')}`;
  await adminRun(`CREATE DATABASE [${testDb}]`);
  // Compatibility level 150 is SQL Server 2019: the port must not use anything newer (IS DISTINCT FROM, GREATEST, DATETRUNC, ...).
  await adminRun(`ALTER DATABASE [${testDb}] SET COMPATIBILITY_LEVEL = 150`);
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PORT: String(PORT),
    OWNER_EMAIL: 'owner.test@swishhh.net',
    OWNER_NAME: 'Test Owner',
    ANTHROPIC_API_KEY: 'test-key',
    ANTHROPIC_BASE_URL: `http://127.0.0.1:${aiPort}`,
    NO_REMINDER_JOB: '1',
    SMTP_HOST: '127.0.0.1',
    SMTP_PORT: String(smtpPort),
    SMTP_USER: 'pmo-test@swishhh.net',
    SMTP_PASS: 'not-a-real-password',
    SMTP_INSECURE: '1',
    MAIL_RETRY_MS: '60',
    INBOUND_ADDRESS: 'abc123@inbound.example.test',
    INBOUND_SECRET: INBOUND_SECRET,
    FOLLOWUP_ENABLED: '1',
    ALLOW_TEST_CLOCK: '1',
    RECOMMEND_PER_DAY: '50',
    // Set on purpose: a password email must never be copied to a list.
    MAIL_CC: 'copy-list@swishhh.net',
    MSSQL_HOST: admin().server,
    MSSQL_PORT: String(admin().port),
    MSSQL_USER: admin().user,
    MSSQL_PASSWORD: admin().password,
    MSSQL_DATABASE: testDb,
  };
  for (const k of ['DATABASE_URL', 'NODE_ENV', 'RAILWAY_ENVIRONMENT', 'RAILWAY_ENVIRONMENT_NAME', 'APP_URL', 'RAILWAY_PUBLIC_DOMAIN']) delete env[k];
  serverEnv = env;
  // Started from the temp folder, so no local .env is read.
  server = spawn(process.execPath, [path.join(ROOT, 'node_modules/tsx/dist/cli.mjs'), path.join(ROOT, 'server/index.ts')], { cwd: dir, env });
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`server did not start:\n${log}`)), 90_000);
    const on = (chunk: Buffer) => {
      log += chunk.toString();
      if (process.env.TEST_SERVER_LOG) appendFileSync(process.env.TEST_SERVER_LOG, chunk);
      const m = log.match(/#\/activate\/([\w-]+)/);
      if (m) ownerToken = m[1];
      if (ownerToken && /listening on/.test(log)) {
        clearTimeout(timer);
        resolve();
      }
    };
    server.stdout!.on('data', on);
    server.stderr!.on('data', on);
    server.on('exit', (code) => reject(new Error(`server exited (${code}):\n${log}`)));
  });
});

after(async () => {
  server?.kill();
  aiServer?.close();
  smtpServer?.close();
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {
    /* Windows may hold the folder a moment longer; the OS cleans temp */
  }
  await new Promise((r) => setTimeout(r, 500));
  if (testDb) await adminRun(`ALTER DATABASE [${testDb}] SET SINGLE_USER WITH ROLLBACK IMMEDIATE; DROP DATABASE [${testDb}]`).catch((e) => console.error('could not drop', testDb, e.message));
});

type Call = (method: string, url: string, body?: unknown) => Promise<{ status: number; body: any; headers: Headers }>;
/**
 * A new project must state every stage (shared/stageRequirements); a milestone in each is optional. Most tests are
 * about something else: this fills in what they leave out, and a milestone per stage inside their dates (unless
 * the body says noMilestones: true), unless the body says complete: false (the test of the rule itself).
 * It also names a beneficiary department (one with nobody in it, so it shows the project to nobody) and a risk.
 */
function completeProject(body: any): any {
  if (!body || typeof body !== 'object' || body.complete === false) {
    if (body && typeof body === 'object') delete body.complete;
    return body;
  }
  const out = { ...body };
  const noMilestones = out.noMilestones === true; // the test of "a milestone in a stage is optional"
  delete out.noMilestones;
  for (const [k, v] of Object.entries({ sponsor: 'Test Sponsor', objective: 'Deliver the agreed change', problemStatement: 'The current way is slow', scope: 'In: the pilot stores', stakeholders: 'Operations, Finance', businessCase: 'Saves time and cost', budget: '0', resources: 'The project team', riskPlan: 'Weekly risk review', deliverables: 'The working solution', successTarget: '90% of stores', acceptanceCriteria: 'Signed off by the sponsor' }))
    if (out[k] === undefined || out[k] === '') out[k] = v;
  if (!out.allDepartments && !out.departmentIds?.length) out.departmentIds = [ids.quiet];
  if (!out.risks?.length) out.risks = [{ title: 'Supplier delay', level: 'medium', action: 'Review weekly' }];
  const ms = Array.isArray(out.milestones) ? [...out.milestones] : [];
  const phases = ['Initiation', 'Planning', 'Execution', 'Monitoring & Control', 'Closure'];
  const start = out.startDate;
  const end = out.endDate;
  if (start && end && !noMilestones) {
    const span = Math.max(0, Math.round((Date.parse(end) - Date.parse(start)) / 86_400_000));
    phases.forEach((phase, i) => {
      if (!ms.some((m: any) => m.phase === phase)) ms.push({ name: `${phase} gate`, date: addDays(start, Math.floor((span * (i + 1)) / phases.length)), phase });
    });
  }
  out.milestones = ms;
  // The work plan: at least one task (a secret project needs none).
  if (!Array.isArray(out.tasks) && out.secret !== true && start) out.tasks = [{ name: 'Planned work', startDate: start, endDate: start }];
  return out;
}

/**
 * A project closes with the sign-off of the people the PMO named. Unless a test names them itself, the one who asks
 * to close is named (asking is their sign-off), so the closure tests read as they did.
 */
async function nameSigner(c: Call, url: string): Promise<void> {
  const projectId = Number(/\/api\/projects\/(\d+)\/closure-request$/.exec(url)?.[1]);
  if (!projectId) return;
  const detail = await owner('GET', `/api/projects/${projectId}`);
  if (detail.status !== 200 || detail.body.project.signoff.length) return;
  const me = await c('GET', '/api/meta');
  if (me.status !== 200) return;
  // Only a key stakeholder signs off: the one who asks is named as one first.
  await owner('PATCH', `/api/projects/${projectId}`, { stakeholders: [detail.body.project.stakeholders, me.body.me.name].filter(Boolean).join(', ') });
  await owner('PUT', `/api/projects/${projectId}/signoff`, { userIds: [me.body.me.id] });
}

function client(): Call {
  let cookie = '';
  const call: Call = async (method, url, body) => {
    if (method === 'POST' && url === '/api/projects') body = completeProject(body);
    if (method === 'POST' && url.endsWith('/closure-request')) await nameSigner(call, url);
    const r = await fetch(BASE + url, {
      method,
      headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const set = r.headers.get('set-cookie');
    if (set) cookie = set.split(';')[0];
    const text = await r.text();
    let parsed: any = text;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      /* not JSON (a file) */
    }
    return { status: r.status, body: parsed, headers: r.headers };
  };
  return call;
}
const activate = async (c: Call, token: string) => {
  const p = 'T-' + randomBytes(9).toString('base64url');
  const r = await c('POST', '/api/auth/activate', { token, password: p, confirm: p });
  assert.equal(r.status, 200, JSON.stringify(r.body));
};
/** The setup link from the latest account email to this address: it reaches the person only. */
function tokenOf(email: string): string {
  const raw = mails.filter((x) => x.to.includes(email) && /#\/activate\//.test(x.raw.replace(/=\r?\n/g, ''))).at(-1)?.raw.replace(/=\r?\n/g, '') ?? '';
  const m = /#\/activate\/([A-Za-z0-9_-]+)/.exec(raw);
  assert.ok(m, `a setup email to ${email}`);
  return m![1];
}

// The cast, set up once and shared by the tests below (they run in order).
const owner = client();
const pm = client();
const member = client();

/**
 * A new project is accepted before it exists: outside the plan by the PMO, under it by the managers on the way
 * first. Most tests are about something else: here the PMO accepts what waits for it, and the answer reads as a
 * creation does (201 and the project). An answer that is not a request is returned as it is.
 */
async function accepted(r: { status: number; body: any; headers?: any }): Promise<{ status: number; body: any }> {
  if (r.status !== 202) return r;
  assert.equal(r.body.waitsAt, 'pmo', `it waits for ${r.body.waitsFor ?? r.body.waitsAt}`);
  const ok = await owner('POST', r.body.source === 'direct' ? `/api/project-requests/direct/${r.body.id}/decide` : `/api/project-requests/${r.body.id}/decide`, { approve: true });
  if (ok.status !== 200) return ok;
  return { status: 201, body: (await owner('GET', `/api/projects/${ok.body.projectId}`)).body };
}
const outsider = client();
const ids: Record<string, number> = {};
// Plan dates: a Sunday at least three weeks out, so no flag about today interferes.
let sun = addDays(todayIso(), 21);
while (weekday(sun) !== 0) sun = addDays(sun, 1);

test('health answers, and nothing else does without a session', async () => {
  const h = (await fetch(`${BASE}/api/health`).then((r) => r.json())) as { ok: boolean };
  assert.equal(h.ok, true);
  assert.equal((await client()('GET', '/api/projects')).status, 401);
});

test('the owner sets up from the boot-log link; it works once', async () => {
  await activate(owner, ownerToken);
  const again = await client()('POST', '/api/auth/activate', { token: ownerToken, password: 'Another-pass-1', confirm: 'Another-pass-1' });
  assert.notEqual(again.status, 200);
  assert.equal((await owner('GET', '/api/meta')).body.isOwner, true);
});

test('accounts: company email only, and set up by link', async () => {
  const gmail = await owner('POST', '/api/users', { email: 'someone@gmail.com', name: 'Outside', roleId: 'member' });
  assert.equal(gmail.status, 400);
  const firstDept = (await owner('GET', '/api/meta')).body.departments[0].id;
  const quiet = await owner('POST', '/api/departments', { name: 'Quiet Test Department', code: 'QTD' });
  assert.equal(quiet.status, 201, JSON.stringify(quiet.body));
  ids.quiet = quiet.body.id;
  for (const [key, c, email, name, roleId] of [
    ['pm', pm, 'pm.test@swishhh.net', 'Nora Manager', 'pm'],
    ['member', member, 'member.test@swishhh.net', 'Omar Member', 'member'],
    ['outsider', outsider, 'outsider.test@swishhh.net', 'Zed Outsider', 'member'],
  ] as const) {
    // Everyone is in the first department, the one the test projects belong to: work is given only inside it.
    const u = await owner('POST', '/api/users', { email, name, roleId, departmentId: firstDept });
    assert.equal(u.status, 201, JSON.stringify(u.body));
    ids[key] = u.body.id;
    await activate(c, tokenOf(email));
  }
  assert.equal((await member('POST', '/api/users', { email: 'x.test@swishhh.net', name: 'X', roleId: 'member' })).status, 403);
});

test('a project with a manager, a team and milestones; outsiders cannot see it', async () => {
  const meta = (await owner('GET', '/api/meta')).body;
  const r = await owner('POST', '/api/projects', {
    name: 'Test rollout',
    departmentId: meta.departments[0].id,
    managerId: ids.pm,
    memberIds: [ids.member],
    startDate: sun,
    endDate: addDays(sun, 60),
    milestones: [
      { name: 'Design signed off', date: addDays(sun, 4) },
      { name: 'Go live', date: addDays(sun, 40) },
    ],
  });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  ids.project = r.body.project.id;
  ids.design = r.body.tasks.find((t: any) => t.name === 'Design signed off').id;
  ids.golive = r.body.tasks.find((t: any) => t.name === 'Go live').id;
  // On the team with nothing given to them yet: everyone added to a project sees it, and is told they were added.
  assert.equal((await member('GET', `/api/projects/${ids.project}`)).status, 200);
  assert.ok([403, 404].includes((await outsider('GET', `/api/projects/${ids.project}`)).status));
  assert.ok((await member('GET', '/api/notifications')).body.filter((n: any) => n.kind === 'team.added').length > 0);
});

test('the project manager gives work out; a member changes only what is given to them', async () => {
  // Not given yet: the member can neither change nor even read the milestone.
  assert.equal((await member('PATCH', `/api/tasks/${ids.golive}`, { progress: 10 })).status, 403);
  assert.equal((await member('GET', `/api/tasks/${ids.golive}/changes`)).status, 404);
  assert.equal((await member('POST', `/api/projects/${ids.project}/tasks`, { kind: 'task', name: 'Mine', startDate: sun })).status, 403);
  for (const t of [ids.golive, ids.design]) {
    const r = await pm('PATCH', `/api/tasks/${t}`, { assigneeId: ids.member });
    assert.equal(r.status, 200, JSON.stringify(r.body));
  }
  assert.equal((await member('PATCH', `/api/tasks/${ids.golive}`, { assigneeId: ids.outsider })).status, 403);
});

test('milestone attachments: any file, by its owners and the manager, downloaded as a file, removed by its uploader', async () => {
  const b64 = (t: string) => Buffer.from(t).toString('base64');
  assert.equal((await outsider('POST', `/api/tasks/${ids.golive}/attachments`, { name: 'x.txt', data: b64('x') })).status, 403);
  const mine = await member('POST', `/api/tasks/${ids.golive}/attachments`, { name: 'site photo.heic', data: b64('any bytes') });
  assert.equal(mine.status, 201, JSON.stringify(mine.body));
  const byPm = await pm('POST', `/api/tasks/${ids.golive}/attachments`, { name: 'run.exe', data: b64('MZ') });
  assert.equal(byPm.status, 201, 'any kind of file');
  assert.equal((await pm('POST', `/api/tasks/${ids.golive}/attachments`, { name: 'empty.txt', data: '' })).status, 400);
  const list = (await member('GET', `/api/tasks/${ids.golive}/attachments`)).body;
  assert.deepEqual(list.map((a: any) => a.name).sort(), ['run.exe', 'site photo.heic']);
  assert.equal((await outsider('GET', `/api/tasks/${ids.golive}/attachments`)).status, 404);
  // The whole project's files in one list, with the milestone each belongs to.
  const all = (await pm('GET', `/api/projects/${ids.project}/attachments`)).body;
  assert.deepEqual(all.map((a: any) => a.name).sort(), ['run.exe', 'site photo.heic']);
  assert.ok(all.every((a: any) => typeof a.taskName === 'string' && a.taskName.length > 0), 'each file names its milestone');
  assert.equal((await member('GET', `/api/projects/${ids.project}/attachments`)).body.length, 2, 'the owner of the task sees both files on it');
  assert.equal((await outsider('GET', `/api/projects/${ids.project}/attachments`)).status, 404);
  const file =await member('GET', `/api/attachments/${mine.body.id}`);
  assert.equal(file.status, 200);
  assert.equal(file.body, 'any bytes');
  assert.equal((await outsider('GET', `/api/attachments/${mine.body.id}`)).status, 404);
  assert.equal((await member('DELETE', `/api/attachments/${byPm.body.id}`)).status, 403, 'not their file');
  assert.equal((await member('DELETE', `/api/attachments/${mine.body.id}`)).status, 200);
  assert.equal((await pm('DELETE', `/api/attachments/${byPm.body.id}`)).status, 200);
  assert.deepEqual((await pm('GET', `/api/tasks/${ids.golive}/attachments`)).body, []);
});

test('moving a milestone needs a reason; a member’s move waits for the manager, who is told', async () => {
  const to = addDays(sun, 42);
  const bare = await member('PATCH', `/api/tasks/${ids.golive}`, { startDate: to });
  assert.equal(bare.status, 400);
  const moved = await member('PATCH', `/api/tasks/${ids.golive}`, { startDate: to, changeReason: 'Vendor delivery slipped' });
  assert.equal(moved.status, 200, JSON.stringify(moved.body));
  const changes = (await pm('GET', `/api/tasks/${ids.golive}/changes`)).body;
  const pending = changes.find((c: any) => c.status === 'pending');
  assert.ok(pending, 'a pending change is on record');
  assert.equal(pending.reason, 'Vendor delivery slipped');
  const note = (await pm('GET', '/api/notifications')).body.find((n: any) => n.kind === 'deadline.pending');
  assert.equal(note?.taskId, ids.golive);
  assert.equal((await member('POST', `/api/deadline-changes/${pending.id}/decide`, { decision: 'approve' })).status, 403);
  assert.equal((await outsider('GET', '/api/notifications')).body.length, 0);
  ids.pending = pending.id;
});

test('the manager rejects it: the date goes back and the member hears', async () => {
  const r = await pm('POST', `/api/deadline-changes/${ids.pending}/decide`, { decision: 'reject' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const plan = (await pm('GET', `/api/projects/${ids.project}`)).body;
  assert.equal(plan.tasks.find((t: any) => t.id === ids.golive).endDate, addDays(sun, 40));
  const heard = (await member('GET', '/api/notifications')).body.find((n: any) => n.kind === 'deadline.decided');
  assert.equal(heard?.data.decision, 'reject');
});

test('escalations climb a level each time while the earlier ones are open', async () => {
  const a = await member('POST', `/api/tasks/${ids.design}/escalations`, { toName: 'Nora Manager', note: 'Need sign-off' });
  // The team member raises the first step (to the project manager); only the manager or the PMO takes it higher.
  assert.equal((await member('POST', `/api/tasks/${ids.design}/escalations`, { note: 'Still waiting' })).status, 403);
  const b = await owner('POST', `/api/tasks/${ids.design}/escalations`, { note: 'Still waiting' });
  assert.deepEqual([a.status, b.status], [201, 201]);
  // No program or portfolio manager on this project: their steps are skipped, it goes to the PMO.
  assert.deepEqual([a.body.level, b.body.level], [1, 4]);
  const ladder = (await member('GET', `/api/tasks/${ids.design}/escalation-ladder`)).body;
  assert.deepEqual(ladder.map((x: any) => x.role), ['pm', 'program', 'portfolio', 'pmo', 'ibe', 'ceo']);
  assert.equal(a.body.toName, ladder[0].name, 'level 1 goes to the project manager');
  assert.equal((await outsider('POST', `/api/tasks/${ids.design}/escalations`, { toName: 'X', note: 'n' })).status, 403);
});

test('holidays: kept by admins only, and the schedule steps over them', async () => {
  // Eid on the Sunday and Monday of the second week.
  const eid = { from: addDays(sun, 7), to: addDays(sun, 8), name: 'Eid', nameAr: 'العيد' };
  assert.equal((await pm('POST', '/api/holidays', eid)).status, 403);
  const added = await owner('POST', '/api/holidays', eid);
  assert.equal(added.status, 201, JSON.stringify(added.body));
  assert.deepEqual(added.body.map((h: any) => h.date), [eid.from, eid.to]);
  assert.equal((await member('GET', '/api/meta')).body.holidays.length, 2);

  // A five-day task in the first week, and the design milestone linked after it: it lands on Tuesday.
  const plan = await pm('POST', `/api/projects/${ids.project}/tasks`, { kind: 'task', name: 'Build', startDate: sun, endDate: addDays(sun, 4), parentId: ids.golive });
  const build = plan.body.tasks.find((t: any) => t.name === 'Build' && t.kind === 'task').id;
  const linked = await pm('POST', `/api/projects/${ids.project}/dependencies`, { predecessorId: build, successorId: ids.design });
  assert.equal(linked.status, 201, JSON.stringify(linked.body));
  assert.equal(linked.body.tasks.find((t: any) => t.id === ids.design).endDate, addDays(sun, 9));
  // The push is on record as an automatic, approved move.
  const auto = (await pm('GET', `/api/tasks/${ids.design}/changes`)).body.find((c: any) => c.automatic);
  assert.equal(auto?.status, 'approved');

  const removed = await owner('POST', '/api/holidays/remove', { days: [eid.from, eid.to] });
  assert.equal(removed.body.length, 0);
});

test('the project exports to Excel', async () => {
  const r = await fetch(`${BASE}/api/projects/${ids.project}/export.xlsx`);
  assert.equal(r.status, 401);
  const c = await pm('GET', `/api/projects/${ids.project}/export.xlsx`);
  assert.equal(c.status, 200);
});

test('search: sees only your projects, folds Arabic letter forms, and treats % literally', async () => {
  const meta = (await owner('GET', '/api/meta')).body;
  const ar = await owner('POST', '/api/projects', {
    name: 'Risk office',
    nameAr: 'إدارة المخاطر',
    departmentId: meta.departments[0].id,
    managerId: ids.pm,
    startDate: sun,
    endDate: addDays(sun, 30),
  });
  assert.equal(ar.status, 201, JSON.stringify(ar.body));

  const byName = await member('GET', '/api/search?q=rollout');
  assert.equal(byName.status, 200);
  assert.equal(byName.body.projects.length, 1);
  // The member is on 'Test rollout' only, so 'Risk office' (the PM's) stays hidden from them.
  assert.equal((await member('GET', '/api/search?q=risk')).body.projects.length, 0);
  assert.equal((await pm('GET', '/api/search?q=risk')).body.projects.length, 1);

  // Milestones by name or owner, with where to go.
  const ms = (await member('GET', '/api/search?q=go%20live')).body.milestones;
  assert.equal(ms.length, 1);
  assert.equal(ms[0].projectId, ids.project);

  // 'ادارة' (plain alef, teh marbuta) finds 'إدارة' (hamza alef) and 'اداره' (heh) too.
  for (const q of ['ادارة', 'اداره', 'إدارة']) {
    assert.equal((await owner('GET', `/api/search?q=${encodeURIComponent(q)}`)).body.projects.length, 1, q);
  }

  assert.equal((await outsider('GET', '/api/search?q=rollout')).body.projects.length, 0);
  assert.deepEqual((await owner('GET', '/api/search?q=r')).body, { projects: [], milestones: [] });
  assert.equal((await owner('GET', '/api/search?q=%25%25')).body.projects.length, 0);
  assert.equal((await client()('GET', '/api/search?q=rollout')).status, 401);
});

// ---- The hierarchy: company owner, department head, project manager, employee -----------------------

const head = client();
const cowner = client();
test('only a department head starts a project, in their own department; the company owner hands one over', async () => {
  const meta = (await owner('GET', '/api/meta')).body;
  const roles = meta.roles.map((r: any) => r.id);
  assert.ok(roles.includes('company_owner') && roles.includes('dept_head'), roles.join(','));
  assert.ok(meta.departments.some((d: any) => d.code === 'CC' && d.name === 'Customer Care' && d.nameAr === 'خدمة العملاء'), 'Customer Care is a department');
  const pmRole = meta.roles.find((r: any) => r.id === 'pm');
  assert.equal(pmRole.permissions.includes('projects.create'), false, 'the old Project manager role cannot start projects');

  for (const [key, c, email, name, roleId] of [
    ['head', head, 'head.test@swishhh.net', 'Hana Head', 'dept_head'],
    ['cowner', cowner, 'cowner.test@swishhh.net', 'Cora Owner', 'company_owner'],
  ] as const) {
    const u = await owner('POST', '/api/users', { email, name, roleId });
    assert.equal(u.status, 201, JSON.stringify(u.body));
    ids[key] = u.body.id;
    await activate(c, tokenOf(email));
  }
  const [dA, dB] = meta.departments;
  const set = await owner('PATCH', `/api/departments/${dA.id}`, { headUserId: ids.head });
  assert.equal(set.status, 200, JSON.stringify(set.body));
  assert.equal(set.body.headUserId, ids.head);
  assert.equal(set.body.headName, 'Hana Head');
  ids.deptA = dA.id;
  ids.deptB = dB.id;

  const body = (dept: number, extra: object = {}) => ({
    name: 'Hierarchy ' + Math.random().toString(36).slice(2, 6),
    departmentId: dept,
    startDate: sun,
    endDate: addDays(sun, 30),
    ...extra,
  });
  assert.equal((await member('POST', '/api/projects', body(dA.id))).status, 403, 'an employee cannot start one');
  assert.equal((await pm('POST', '/api/projects', body(dA.id))).status, 403, 'nor a project manager');
  assert.equal((await head('POST', '/api/projects', body(dB.id))).status, 403, 'a head cannot start one in another department');

  const own = await accepted(await head('POST', '/api/projects', body(dA.id)));
  assert.equal(own.status, 201, JSON.stringify(own.body));
  assert.equal(own.body.project.managerId, ids.head, 'whoever creates it manages it unless they name someone');
  // The same person is a project manager here and an ordinary employee in "Test rollout".
  const named = await accepted(await head('POST', '/api/projects', body(dA.id, { managerId: ids.member })));
  assert.equal(named.status, 201);
  assert.equal(named.body.project.managerId, ids.member);
  ids.memberOwned = named.body.project.id;
  const planned = await member('POST', `/api/projects/${ids.memberOwned}/tasks`, { kind: 'milestone', name: 'Planned by its owner', startDate: sun, endDate: sun });
  assert.equal(planned.status, 201, JSON.stringify(planned.body));
  assert.equal((await member('POST', `/api/projects/${ids.project}/tasks`, { kind: 'task', name: 'Not allowed here', startDate: sun, endDate: sun })).status, 403);

  // The company owner starts one in any department but changes nothing, so it goes to the head of that department,
  // who is told, unless they name someone else.
  const handed = await accepted(await cowner('POST', '/api/projects', body(dA.id)));
  assert.equal(handed.status, 201, JSON.stringify(handed.body));
  assert.equal(handed.body.project.managerId, ids.head, 'someone who can run it');
  const told = (await head('GET', '/api/notifications')).body.filter((n: any) => n.projectId === handed.body.project.id);
  assert.ok(told.length > 0, 'the head hears about it');
  // Named, the department head runs it.
  const given = await accepted(await cowner('POST', '/api/projects', body(dA.id, { managerId: ids.head })));
  assert.equal(given.status, 201, JSON.stringify(given.body));
  assert.equal(given.body.project.managerId, ids.head);
});

test('what each level sees', async () => {
  // The company owner sees everything and changes nothing.
  const all = (await cowner('GET', '/api/projects')).body;
  assert.ok(all.some((p: any) => p.id === ids.project) && all.some((p: any) => p.id === ids.memberOwned));
  assert.equal((await cowner('PATCH', `/api/tasks/${ids.golive}`, { progress: 5 })).status, 403);
  assert.equal((await cowner('PATCH', `/api/projects/${ids.project}`, { name: 'Renamed by the owner' })).status, 403);

  // The department head sees the whole plan of a project in their department they are not on, and runs it.
  const mk = await owner('POST', '/api/projects', {
    name: 'Run by the head',
    departmentId: ids.deptA,
    managerId: ids.pm,
    startDate: sun,
    endDate: addDays(sun, 30),
    milestones: [
      { name: 'Alpha', date: addDays(sun, 5) },
      { name: 'Beta', date: addDays(sun, 9) },
    ],
  });
  assert.equal(mk.status, 201, JSON.stringify(mk.body));
  const pid = mk.body.project.id;
  const seen = (await head('GET', `/api/projects/${pid}`)).body;
  assert.equal(seen.tasks.filter((t: any) => t.kind === 'milestone' && !t.systemKey && !t.name.endsWith(' gate')).length, 2);
  // Team roles come from a fixed list; the project manager is the owner, never picked.
  const mgr = (await head('GET', `/api/projects/${pid}`)).body.project.managerId;
  const notOwner = [ids.pm, ids.member].find((u) => u !== mgr);
  assert.equal((await head('PUT', `/api/projects/${pid}/members`, { members: [{ userId: notOwner, role: 'Project owner' }] })).status, 400, 'not a role of the list');
  assert.equal((await head('PUT', `/api/projects/${pid}/members`, { members: [{ userId: notOwner, role: 'Project manager' }] })).status, 400, 'only the one who runs it is the project manager');
  const team = await head('PUT', `/api/projects/${pid}/members`, { members: [{ userId: ids.pm, role: 'Team lead' }, { userId: ids.member, role: 'Member' }] });
  assert.equal(team.status, 200, JSON.stringify(team.body));
  const roles = Object.fromEntries(team.body.members.map((m: any) => [m.userId, m.role]));
  if (mgr) assert.equal(roles[mgr], 'Project manager', 'whoever runs it is always the project manager');
  assert.equal(roles[ids.member], mgr === ids.member ? 'Project manager' : 'Task assignee', 'Member, as it was called before, is the task assignee');

  // A member sees the whole plan of a project they see, and opens only what is given to them.
  const plain = (ts: any[]) => ts.filter((t: any) => t.kind !== 'summary' && !t.systemKey && !t.name.endsWith(' gate')).map((t: any) => t.name).sort();
  assert.equal((await member('GET', `/api/projects/${pid}`)).status, 200, 'on the team with no work in it yet: everyone added sees the project');
  const alpha = seen.tasks.find((t: any) => t.name === 'Alpha');
  await pm('PATCH', `/api/tasks/${alpha.id}`, { assigneeId: ids.member });
  assert.deepEqual(plain((await member('GET', `/api/projects/${pid}`)).body.tasks), ['Alpha', 'Beta', 'Planned work'], 'with a milestone, the whole plan');
  const rows = (await member('GET', '/api/milestones')).body.filter((m: any) => m.projectId === pid && !/^Closure documents| gate$/.test(m.name));
  assert.deepEqual(rows.map((m: any) => [m.name, m.openable]), [['Alpha', true], ['Beta', false]], 'all shown, only their own opens');
  assert.equal((await member('GET', '/api/search?q=beta')).body.milestones.length, 0, 'search finds only their own milestones');
  // The owner of the project still sees both.
  assert.equal((await pm('GET', `/api/projects/${pid}`)).body.tasks.filter((t: any) => t.kind === 'milestone' && !t.systemKey && !t.name.endsWith(' gate')).length, 2);
});

// ---- Closing a project --------------------------------------------------------------------------------

test('a project closes only when a PMO admin approves a request', async () => {
  const P = ids.project;
  // No project finishes without its Delivery Document: a link to it, or the file.
  const early = await pm('POST', `/api/projects/${P}/closure-request`, { note: 'x', ...closeDocs() });
  assert.equal(early.status, 400, 'not while milestones are open');
  assert.match(early.body.error, /milestones/);
  await finishMilestones(P);
  assert.equal((await pm('POST', `/api/projects/${P}/closure-request`, { note: 'Everything is delivered' })).status, 400, 'a request needs the closure documents');
  assert.equal((await pm('POST', `/api/projects/${P}/closure-request`, { note: 'x', reportFile: closeDocs().reportFile })).status, 400, 'the signed checklist too');
  assert.equal((await pm('POST', `/api/projects/${P}/closure-request`, { note: 'x', deliveryUrl: 'not a link', ...closeDocs() })).status, 400);
  assert.equal((await pm('POST', `/api/projects/${P}/closure-request`, { note: 'x', deliveryUrl: 'javascript:alert(1)', ...closeDocs() })).status, 400);
  const req1 = await pm('POST', `/api/projects/${P}/closure-request`, { note: 'Everything is delivered', deliveryUrl: 'https://swish.example/sites/pmo/delivery.docx', reportFile: { name: 'Closure Report.pptx', data: Buffer.from('slides').toString('base64') }, checklistFile: { name: 'Signed checklist.jpg', data: Buffer.from('scan').toString('base64') } });
  assert.equal(req1.status, 201, 'any office file or a scan is accepted: ' + JSON.stringify(req1.body));
  assert.equal((await pm('POST', `/api/projects/${P}/closure-request`, { deliveryUrl: 'https://swish.example/again', ...closeDocs() })).status, 409, 'one request at a time');
  assert.equal((await member('POST', `/api/projects/${P}/closure-request`, {})).status, 403, 'an employee cannot even ask');

  // No other door closes it. The stage and the health follow the plan: nobody types them.
  assert.equal((await pm('PATCH', `/api/projects/${P}`, { stage: 'initiation' })).status, 400, 'the stage is not typed');
  assert.equal((await pm('PATCH', `/api/projects/${P}`, { health: 'at_risk' })).status, 400, 'the health is not typed');
  assert.equal((await pm('PATCH', `/api/projects/${P}`, { health: 'done' })).status, 403);
  await pm('PUT', `/api/projects/${P}/updates/${todayIso()}`, { health: 'done', progress: 100 });
  assert.notEqual((await pm('GET', `/api/projects/${P}`)).body.project.health, 'done', 'a weekly update cannot finish it');

  // The PMO admin is told, sees it waiting, and only an approver can decide.
  assert.ok((await owner('GET', '/api/notifications')).body.some((n: any) => n.kind === 'closure.requested' && n.projectId === P));
  const waiting = (await owner('GET', '/api/closure-requests/pending')).body;
  assert.equal(waiting.length, 1);
  assert.equal(waiting[0].projectId, P);
  assert.equal((await pm('GET', '/api/closure-requests/pending')).status, 403);
  assert.equal((await pm('POST', `/api/closure-requests/${waiting[0].id}/decide`, { decision: 'approve' })).status, 403);

  // Rejected: the project carries on and its owner hears.
  const no = await owner('POST', `/api/closure-requests/${waiting[0].id}/decide`, { decision: 'reject', note: 'Two milestones are still open' });
  assert.equal(no.status, 200, JSON.stringify(no.body));
  let detail = (await pm('GET', `/api/projects/${P}`)).body;
  assert.notEqual(detail.project.health, 'done');
  assert.equal(detail.closure.status, 'rejected');
  assert.equal(detail.closure.decisionNote, 'Two milestones are still open');
  assert.ok((await pm('GET', '/api/notifications')).body.some((n: any) => n.kind === 'closure.decided' && n.data.decision === 'reject'));
  assert.equal((await owner('POST', `/api/closure-requests/${waiting[0].id}/decide`, { decision: 'approve' })).status, 409, 'decided once');

  // Asked again and approved: now it is closed.
  await pm('POST', `/api/projects/${P}/closure-request`, { note: 'Done now', deliveryUrl: 'https://swish.example/final', ...closeDocs() });
  const again = (await owner('GET', '/api/closure-requests/pending')).body[0];
  assert.equal((await owner('POST', `/api/closure-requests/${again.id}/decide`, { decision: 'approve' })).status, 200);
  const closedNow = (await owner('GET', '/api/projects?quarter=')).body.find((p: any) => p.id === P);
  assert.equal(closedNow.closedOn, todayIso(), 'the list says which day it was closed, for the quarterly figures');
  detail = (await pm('GET', `/api/projects/${P}`)).body;
  assert.equal(detail.project.stage, 'closure');
  assert.equal(detail.project.health, 'done');
  // The closure documents milestone is in the plan, never held up the request, and is done with the approval.
  const docs = detail.tasks.find((t: any) => t.systemKey === 'closure_docs');
  assert.ok(docs, 'every plan has the closure documents milestone');
  assert.equal(docs.status, 'done');
  assert.equal((await owner('DELETE', `/api/tasks/${docs.id}`)).status, 400, 'it cannot be deleted');
  assert.equal((await owner('PATCH', `/api/tasks/${docs.id}`, { status: 'todo' })).status, 400, 'nor edited');
  assert.equal(detail.project.baselineSlip ?? 0, 0, 'adding it is not a slip');
  assert.equal((await pm('POST', `/api/projects/${P}/closure-request`, {})).status, 409, 'already closed');

  // Those who approve may also close directly, and it is all on the record.
  assert.equal((await owner('PATCH', `/api/projects/${P}`, { stage: 'monitoring', health: 'on_track' })).status, 200);
  assert.equal((await owner('PATCH', `/api/projects/${P}`, { stage: 'closure', health: 'done' })).status, 200);
  const log = (await owner('GET', '/api/audit?group=closure')).body.rows.map((r: any) => r.action);
  assert.ok(['closure.requested', 'closure.rejected', 'closure.approved'].every((a) => log.includes(a)), log.join(','));
});

// ---- The project assistant -----------------------------------------------------------------------------

const say = (text: string) => ({ messages: [{ role: 'user', content: text }] });
/** The system prompt of a call to the stand-in, as text. */
const sysOf = (call: any): string => (typeof call.system === 'string' ? call.system : JSON.stringify(call.system));

test('assistant: only people who may start a project can use it, and the model sees only what they may use', async () => {
  assert.equal((await client()('POST', '/api/ai/project-draft', say('x'))).status, 401);
  assert.equal((await member('GET', '/api/ai/status')).body.enabled, true);
  // An employee may start no project anywhere: refused before the model is ever asked.
  const before = aiCalls.length;
  assert.equal((await member('POST', '/api/ai/project-draft', say('New project: Warehouse'))).status, 403);
  assert.equal(aiCalls.length, before);
  // A project manager starts plan projects, so the assistant helps them too, with every department offered.
  aiAnswer = { reply: 'Filled in.', assumptions: [], draft: { name: 'Plan item', nameAr: '', departmentId: ids.deptA, ownerId: 0, sponsor: '', priority: 'medium', objective: '', scope: '', startDate: sun, endDate: addDays(sun, 30), milestones: [] } };
  assert.equal((await pm('POST', '/api/ai/project-draft', say('Start the plan project Plan item'))).status, 200, 'a project manager may use the assistant');

  aiAnswer = { reply: 'Filled in.', assumptions: [], draft: { name: 'Warehouse', nameAr: '', departmentId: ids.deptA, ownerId: 0, sponsor: '', priority: 'medium', objective: '', scope: '', startDate: sun, endDate: addDays(sun, 30), milestones: [] } };
  const r = await head('POST', '/api/ai/project-draft', say('We have a new project called Warehouse'));
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const call = aiCalls[aiCalls.length - 1];
  assert.equal(call.model, 'claude-haiku-5-5', 'the fast model is the default');
  assert.deepEqual(call.thinking, { type: 'disabled' }, 'a form needs no thinking, and thinking is the wait');
  assert.ok(call.output_config?.format?.schema, 'a fixed output shape is requested');
  assert.equal(call.output_config.effort, 'low', 'filling a form needs little thinking, which is most of the wait');
  assert.ok(call.max_tokens <= 3000, 'a small ceiling bounds the wait');
  assert.ok(/Write in English only/.test(sysOf(call)), 'the assistant answers in English even to Arabic input');
  const sys = sysOf(call);
  const meta = (await owner('GET', '/api/meta')).body;
  const nameOf = (id: number) => meta.departments.find((d: any) => d.id === id).name;
  assert.ok(sys.includes(`"name": "${nameOf(ids.deptA)}"`) && sys.includes(`"name": "${nameOf(ids.deptB)}"`), 'any department may receive the outcome');
  assert.ok(!/@swishhh\.net/.test(sys), 'no email address goes to the model');
  assert.ok(sys.includes('Hana Head'), 'people are offered by name');

});

test('assistant: whatever the model returns is made safe before it reaches the person', async () => {
  aiAnswer = {
    reply: 'Here is a draft.',
    assumptions: ['I proposed the dates'],
    draft: {
      name: '  Sorting hall  ',
      departmentId: ids.deptB, // not theirs: dropped
      departmentIds: [999999], // not a department: dropped
      risks: [
        { title: '  Late delivery  ', level: 'extreme', action: ' Order early ' }, // not a level: medium
        { title: '   ', level: 'low', action: '' }, // empty: dropped
      ],
      ownerId: 987654, // not a person: dropped
      sponsor: '',
      priority: 'urgent', // not a priority: medium
      objective: 'Faster sorting',
      scope: '',
      startDate: sun,
      endDate: addDays(sun, 30),
      milestones: [{ name: 'Go live', date: addDays(sun, 10) }], // not part of a new project: dropped
    },
  };
  const r = await head('POST', '/api/ai/project-draft', say('Sorting hall project, go live end of the quarter'));
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const d = r.body.draft;
  assert.equal(d.name, 'Sorting hall');
  assert.equal(d.departmentId, 0);
  assert.equal(d.ownerId, 0);
  assert.equal(d.priority, 'medium');
  assert.deepEqual(r.body.missing, ['department']);
  assert.deepEqual(d.departmentIds, []);
  assert.deepEqual(d.risks, [{ title: 'Late delivery', level: 'medium', action: 'Order early' }]);
  assert.ok(!('milestones' in d), 'milestones are planned afterwards');
  assert.deepEqual(r.body.assumptions, ['I proposed the dates']);

  // The person fixes the department by hand, and the next turn carries that draft to the model.
  const turn2 = await head('POST', '/api/ai/project-draft', {
    messages: [
      { role: 'user', content: 'Sorting hall project' },
      { role: 'assistant', content: 'Here is a draft.' },
      { role: 'user', content: 'Add a risk about testing' },
    ],
    draft: { ...d, departmentId: ids.deptA, name: 'Sorting hall (edited)' },
  });
  assert.equal(turn2.status, 200);
  const sent = sysOf(aiCalls[aiCalls.length - 1]);
  assert.ok(sent.includes('Sorting hall (edited)') && sent.includes(`"departmentId": ${ids.deptA}`), 'the hand edits reach the model');
  assert.equal(aiCalls[aiCalls.length - 1].messages.length, 3);

  // A draft from the browser naming a department that is not theirs is cleaned the same way.
  await head('POST', '/api/ai/project-draft', { ...say('hi'), draft: { name: 'Sneaky', departmentId: ids.deptB, ownerId: 0, priority: 'low', milestones: [] } });
  assert.ok(sysOf(aiCalls[aiCalls.length - 1]).includes('"departmentId": 0'));
});

test('assistant: the draft becomes a project only through the normal creation, with its rules', async () => {
  aiAnswer = { reply: 'Done.', assumptions: [], draft: { name: 'Assistant project', departmentId: ids.deptA, departmentIds: [ids.quiet], ownerId: ids.member, sponsor: '', priority: 'high', objective: 'Check the flow', scope: '', startDate: sun, endDate: addDays(sun, 30), risks: [{ title: 'First risk', level: 'high', action: 'Watch it' }, { title: 'Second risk', level: 'low', action: 'Note it' }] } };
  const r = await head('POST', '/api/ai/project-draft', say('Assistant project'));
  assert.deepEqual(r.body.missing, []);
  const draft = r.body.draft;
  // The page sends the draft to the normal creation, naming the owner as managerId.
  const body = { ...draft, managerId: draft.ownerId || undefined };
  const made = await accepted(await head('POST', '/api/projects', body));
  assert.equal(made.status, 201, JSON.stringify(made.body));
  assert.equal(made.body.project.managerId, ids.member);
  assert.deepEqual(made.body.risks.map((x: any) => x.title).sort(), ['First risk', 'Second risk']);
  assert.deepEqual(made.body.project.departmentIds, [ids.quiet]);
  // The same draft, sent by someone who may not start a project there, is refused like any other.
  assert.equal((await member('POST', '/api/projects', body)).status, 403);
});

test('assistant: refusals, cut-off answers and bad input are handled', async () => {
  aiStop = 'refusal';
  assert.equal((await head('POST', '/api/ai/project-draft', say('x'))).status, 422);
  aiStop = 'max_tokens';
  assert.equal((await head('POST', '/api/ai/project-draft', say('x'))).status, 502);
  aiStop = 'end_turn';
  assert.equal((await head('POST', '/api/ai/project-draft', { messages: [] })).status, 400);
  assert.equal((await head('POST', '/api/ai/project-draft', { messages: [{ role: 'assistant', content: 'hi' }] })).status, 400);
  assert.equal((await head('POST', '/api/ai/project-draft', { messages: [{ role: 'user', content: 'a' }, { role: 'assistant', content: 'b' }] })).status, 400);
  assert.equal((await head('POST', '/api/ai/project-draft', say('x'.repeat(20001)))).status, 400);
  assert.equal((await head('POST', '/api/ai/project-draft', { messages: [{ role: 'system', content: 'x' }] })).status, 400);
});

test('assistant: each person has an allowance', async () => {
  aiAnswer = { reply: 'ok', assumptions: [], draft: {} };
  let limited = 0;
  for (let i = 0; i < 24; i++) if ((await cowner('POST', '/api/ai/project-draft', say(`n${i}`))).status === 429) limited++;
  assert.ok(limited >= 1, 'the allowance stops a flood');
  // Someone else is not affected.
  assert.equal((await owner('POST', '/api/ai/project-draft', say('hello'))).status, 200);
});

test('weekly draft: written from the reports of the week, only for who files the update, and nothing is saved', async () => {
  const meta = (await owner('GET', '/api/meta')).body;
  const p = await owner('POST', '/api/projects', { name: 'Weekly draft project', departmentId: meta.departments[0].id, managerId: ids.pm, startDate: sun, endDate: addDays(sun, 60) });
  assert.equal(p.status, 201, JSON.stringify(p.body));
  const pid = p.body.project.id;
  const t = (await pm('POST', `/api/projects/${pid}/tasks`, { kind: 'milestone', name: 'Secret-free task', startDate: addDays(sun, 5) })).body;
  const taskId = (t.tasks ?? t.plan?.tasks ?? []).find((x: any) => x.name === 'Secret-free task')?.id;
  assert.ok(taskId, JSON.stringify(t).slice(0, 200));
  assert.equal((await pm('PATCH', `/api/tasks/${taskId}`, { status: 'in_progress', progress: 40, updateComment: 'Supplier chosen', blocker: 'Waiting for the contract' })).status, 200);

  aiAnswer = { health: 'at_risk', accomplishments: '- Supplier chosen.', nextSteps: '- Sign the contract.', blockers: '- Waiting for the contract.', decisions: '' };
  const before = aiCalls.length;
  const r = await pm('POST', `/api/ai/weekly-draft/${pid}`);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.health, 'at_risk');
  assert.equal(r.body.accomplishments, '- Supplier chosen.');
  assert.equal(r.body.basedOn, 1);
  const sent = JSON.stringify(aiCalls[aiCalls.length - 1]);
  assert.equal(aiCalls.length, before + 1);
  assert.ok(sent.includes('Supplier chosen') && sent.includes('Waiting for the contract'), 'the reports reach the model');
  assert.ok(!sent.includes('pm.test@swishhh.net') && !sent.includes('Nora Manager'), 'no people or emails are sent');
  // Nothing was filed.
  assert.equal((await pm('GET', `/api/projects/${pid}`)).body.updates.length, 0);
  // Only whoever may file the update.
  assert.equal((await member('POST', `/api/ai/weekly-draft/${pid}`)).status, 403);
  // A health the model made up is not accepted.
  aiAnswer = { health: 'on fire', accomplishments: 'x', nextSteps: '', blockers: '', decisions: '' };
  assert.equal((await pm('POST', `/api/ai/weekly-draft/${pid}`)).body.health, 'on_track');
});

test('ask the portfolio: answers from what the person can see, only reads, and links real projects', async () => {
  const meta = (await owner('GET', '/api/meta')).body;
  const mine = await owner('POST', '/api/projects', { name: 'Askable Alpha', departmentId: meta.departments[0].id, managerId: ids.member, startDate: addDays(sun, -30), endDate: addDays(sun, -3) });
  const theirs = await owner('POST', '/api/projects', { name: 'Hidden Beta Programme', departmentId: meta.departments[1].id, managerId: ids.pm, startDate: addDays(sun, -30), endDate: addDays(sun, -3) });
  assert.equal(mine.status, 201);
  assert.equal(theirs.status, 201);
  const mineId = mine.body.project.id;
  aiAnswer = { answer: 'Alpha is late.', projectIds: [mineId, 999999, mineId] };
  const q = { messages: [{ role: 'user', content: 'Which projects are late and why?' }] };

  // A team member: the model is given only the projects they can see.
  const before = aiCalls.length;
  const r = await member('POST', '/api/ai/ask', q);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.answer, 'Alpha is late.');
  assert.deepEqual(r.body.projects.map((p: any) => p.id), [mineId], 'unknown and repeated ids are dropped');
  assert.equal(aiCalls.length, before + 1);
  const sent = JSON.stringify(aiCalls[aiCalls.length - 1]);
  assert.ok(sent.includes('Askable Alpha'), 'their own project is in the snapshot');
  assert.ok(!sent.includes('Hidden Beta Programme'), 'a project they cannot see is not');

  // The PMO sees both.
  const all = await owner('POST', '/api/ai/ask', q);
  assert.equal(all.status, 200);
  const sentAll = JSON.stringify(aiCalls[aiCalls.length - 1]);
  assert.ok(sentAll.includes('Askable Alpha') && sentAll.includes('Hidden Beta Programme'));

  // A question has a length limit and must come from the person.
  assert.equal((await member('POST', '/api/ai/ask', { messages: [{ role: 'user', content: 'x'.repeat(1501) }] })).status, 400);
  assert.equal((await member('POST', '/api/ai/ask', { messages: [] })).status, 400);
});

test('assistant: a long pasted plan is accepted', async () => {
  const rows = Array.from({ length: 60 }, (_, i) => `Step ${i + 1} - finish ${addDays(sun, 2 + i)}`).join('\n');
  aiAnswer = {
    reply: 'Read 60 rows.',
    assumptions: ['60 rows read'],
    draft: {
      name: 'Imported plan', departmentId: ids.deptA, ownerId: 0, sponsor: '', priority: 'medium', objective: '', scope: '',
      startDate: sun, endDate: addDays(sun, 90), deliverables: 'Sixty steps',
    },
  };
  const before = aiCalls.length;
  const r = await head('POST', '/api/ai/project-draft', { messages: [{ role: 'user', content: 'Create the project from this plan:\n' + rows }] });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.draft.deliverables, 'Sixty steps');
  assert.equal(r.body.draft.endDate, addDays(sun, 90));
  assert.ok(JSON.stringify(aiCalls[before]).includes('PASTED PLANS'), 'the model is told how to read a pasted plan');
});

test('assistant: it asks for what a complete project still lacks, and keeps the phases it was told', async () => {
  aiAnswer = {
    reply: 'I started the draft.',
    questions: ['Which department runs it: Supply Chain or Finance?', 'Who will own it?', '', 'When does it start and end?'],
    assumptions: [],
    draft: { name: 'Cold store', nameAr: '', departmentId: 0, ownerId: 0, sponsor: '', priority: 'medium', objective: '', scope: '', startDate: '', endDate: '', phases: ['Execution', 'Initiation', 'Not a phase'], milestones: [] },
  };
  const before = aiCalls.length;
  const r = await head('POST', '/api/ai/project-draft', say('New project: cold store'));
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(r.body.questions, ['Which department runs it: Supply Chain or Finance?', 'Who will own it?', 'When does it start and end?'], 'the questions reach the person, empty ones dropped');
  assert.deepEqual(r.body.draft.phases, ['Initiation', 'Planning', 'Execution', 'Monitoring & Control', 'Closure'], 'every stage is a phase');
  const sys = JSON.stringify(aiCalls[before]);
  assert.ok(sys.includes('COMPLETE PROJECT') && sys.includes('ASK'), 'the model is told to ask for what is missing');

  // A model that says nothing about phases, or leaves none, keeps them all; no questions means none.
  aiAnswer = { reply: 'Done.', assumptions: [], draft: { name: 'Cold store', departmentId: ids.deptA, phases: [], milestones: [] } };
  const r2 = await head('POST', '/api/ai/project-draft', say('Supply chain'));
  assert.equal(r2.body.draft.phases.length, 5);
  assert.deepEqual(r2.body.questions, []);
});

test('assistant: a model that rejects the optional settings is asked again with the plain request', async () => {
  aiAnswer = { reply: 'ok', assumptions: [], draft: { name: 'Plain retry', departmentId: ids.deptA, startDate: sun, endDate: addDays(sun, 10), milestones: [] } };
  aiRejectOptional = true;
  const before = aiCalls.length;
  const r = await owner('POST', '/api/ai/project-draft', say('retry please'));
  aiRejectOptional = false;
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.draft.name, 'Plain retry');
  const [first, second] = aiCalls.slice(before);
  assert.ok(first.thinking && first.fallbacks, 'first the full request');
  assert.ok(!second.thinking && !second.fallbacks && second.output_config.format, 'then the plain one, still with the fixed shape');
});

// ---- New project: beneficiaries, stakeholders, the Risk Register -------------------------------------

test('a beneficiary department sees the project and its progress only; each stakeholder gets what their part says', async () => {
  const meta = (await owner('GET', '/api/meta')).body;
  const receiving = await owner('POST', '/api/departments', { name: 'Receiving Test Department', code: 'RTD' });
  const make = async (key: string, name: string) => {
    const c = client();
    const u = await owner('POST', '/api/users', { email: `${key}.test@swishhh.net`, name, roleId: 'member', departmentId: receiving.body.id });
    assert.equal(u.status, 201, JSON.stringify(u.body));
    await activate(c, tokenOf(`${key}.test@swishhh.net`));
    return { c, id: u.body.id as number };
  };
  const reader = await make('reader', 'Rana Reader');
  const fyi = await make('informed', 'Fadi Informed');
  const doer = await make('doer', 'Dina Doer');
  const base = { name: 'Beneficiary rules', departmentId: meta.departments[0].id, managerId: ids.pm, startDate: sun, endDate: addDays(sun, 30), budget: '5000' };

  // Refused without a risk, or without saying who receives the outcome.
  const full = { ...base, sponsor: 'S', objective: 'o', problemStatement: 'p', scope: 's', stakeholders: 'x', businessCase: 'b', resources: 'r', deliverables: 'd', successMetric: 'm', successTarget: 't', acceptanceCriteria: 'a' };
  const noRisk = await owner('POST', '/api/projects', { ...full, complete: false, departmentIds: [receiving.body.id] });
  assert.equal(noRisk.status, 400);
  assert.match(noRisk.body.error, /Risk Register: add at least one risk/);
  const half = await owner('POST', '/api/projects', { ...full, complete: false, departmentIds: [receiving.body.id], risks: [{ title: 'Late', level: 'high', action: '' }] });
  assert.match(half.body.error, /every risk needs a description and an action/);
  const nobody = await owner('POST', '/api/projects', { ...full, complete: false, risks: [{ title: 'Late', level: 'high', action: 'Order early' }] });
  assert.equal(nobody.status, 400);
  assert.match(nobody.body.error, /will receive the outcome/);

  const made = await owner('POST', '/api/projects', { ...base, departmentIds: [receiving.body.id], team: [{ userId: fyi.id, role: 'FYI' }, { userId: doer.id, role: 'Task assignee' }], risks: [{ title: 'Late supplier', level: 'high', action: 'Order early' }] });
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const pid = made.body.project.id;
  assert.deepEqual(made.body.project.departmentIds, [receiving.body.id]);
  assert.deepEqual(made.body.risks.map((x: any) => [x.title, x.impact, x.mitigation, x.ownerId]), [['Late supplier', 'high', 'Order early', ids.pm]]);
  assert.equal(made.body.members.find((m: any) => m.userId === fyi.id).role, 'FYI');
  assert.equal(made.body.members.find((m: any) => m.userId === doer.id).role, 'Task assignee');

  // Someone of the receiving department: sees it, not its money, and changes nothing.
  const seen = await reader.c('GET', `/api/projects/${pid}`);
  assert.equal(seen.status, 200);
  assert.equal(seen.body.project.budget, null);
  assert.equal((await reader.c('PATCH', `/api/projects/${pid}`, { name: 'Mine now' })).status, 403);
  assert.equal((await reader.c('POST', `/api/projects/${pid}/risks`, { title: 'Not mine to raise' })).status, 403);
  assert.ok((await reader.c('GET', '/api/projects')).body.some((p: any) => p.id === pid));
  assert.equal((await outsider('GET', `/api/projects/${pid}`)).status, 404, 'another department does not');

  // Told only if the notice opens: a task assignee with no task yet would get an error page.
  const told = async (c: Call) => (await c('GET', '/api/notifications')).body.filter((n: any) => n.projectId === pid).map((n: any) => n.kind);
  assert.ok((await told(fyi.c)).length > 0, 'the one kept informed is told');

  // Every department: someone in any of them sees it. None again: they no longer do.
  assert.equal((await owner('PATCH', `/api/projects/${pid}`, { allDepartments: true, departmentIds: [] })).status, 200);
  assert.equal((await outsider('GET', `/api/projects/${pid}`)).status, 200);
  assert.equal((await owner('PATCH', `/api/projects/${pid}`, { allDepartments: false, departmentIds: [] })).status, 200);
  assert.equal((await outsider('GET', `/api/projects/${pid}`)).status, 404);
  assert.equal((await reader.c('GET', `/api/projects/${pid}`)).status, 404);
  assert.equal((await fyi.c('GET', `/api/projects/${pid}`)).status, 200, 'still on the team');

  // Deleting a project and a department that receive one leaves nothing behind that stops it.
  assert.equal((await owner('PATCH', `/api/projects/${pid}`, { departmentIds: [receiving.body.id] })).status, 200);
  assert.equal((await owner('POST', `/api/projects/${pid}/delete`, { reason: 'Made by the beneficiary test' })).status, 200);
});

test('a session in use is put off, up to its limit, and an ended one is refused', async () => {
  const c = client();
  const u = await owner('POST', '/api/users', { email: 'sliding.test@swishhh.net', name: 'Sali Sliding', roleId: 'member' });
  await activate(c, tokenOf('sliding.test@swishhh.net'));
  const expiry = async () => (await testRun(`SELECT expires_at FROM sessions WHERE user_id = ${u.body.id}`))[0].expires_at as Date;
  const age = (created: number, expires: number) => testRun(`UPDATE sessions SET created_at = DATEADD(day, ${-created}, SYSDATETIMEOFFSET()), expires_at = DATEADD(day, ${expires}, SYSDATETIMEOFFSET()) WHERE user_id = ${u.body.id}`);
  const daysLeft = async () => Math.round((+(await expiry()) - Date.now()) / 86_400_000);

  await age(10, 4); // used ten days after signing in
  assert.equal((await c('GET', '/api/meta')).status, 200);
  assert.equal(await daysLeft(), 14);
  await age(25, 2); // near the limit: not past thirty days from sign-in
  assert.equal((await c('GET', '/api/meta')).status, 200);
  assert.equal(await daysLeft(), 5);
  await age(31, -1);
  assert.equal((await c('GET', '/api/meta')).status, 401);
});

// ---- First sign-in by email -------------------------------------------------------------------------

/** The text of a mail: its parts decoded (base64 or quoted-printable), so the password can be read out of it. */
function mailText(raw: string): string {
  const out: string[] = [];
  const re = /Content-Transfer-Encoding:\s*(base64|quoted-printable)\r?\n(?:[^\r\n]+\r?\n)*?\r?\n([\s\S]*?)(?:\r?\n--|$)/gi;
  for (const m of raw.matchAll(re)) {
    if (m[1].toLowerCase() === 'base64') out.push(Buffer.from(m[2].replace(/\s+/g, ''), 'base64').toString('utf8'));
    else out.push(Buffer.from(m[2].replace(/=\r?\n/g, '').replace(/=([0-9A-F]{2})/g, (_x, h) => String.fromCharCode(parseInt(h, 16))), 'latin1').toString('utf8'));
  }
  return (out.length ? out : [raw]).join('\n');
}
const tempOf = (m: Mail): string => {
  // The password stands alone on an indented line of the decoded body (the headers hold look-alike ids).
  const hit = mailText(m.raw).match(/^ {4}([A-Za-z0-9]{4}-[A-Za-z0-9]{4}-[A-Za-z0-9]{4})\s*$/m);
  assert.ok(hit, 'the mail carries a temporary password');
  return hit![1];
};
/** The two documents a project cannot close without (stand-ins). */
/** A project closes only once its milestones are done. */
async function finishMilestones(pid: number) {
  const d = (await owner('GET', `/api/projects/${pid}`)).body;
  for (const t of d.tasks) {
    if (t.kind === 'milestone' && !t.systemKey && t.status !== 'done' && t.status !== 'cancelled' && !t.notRequired) {
      const r = await owner('PATCH', `/api/tasks/${t.id}`, { status: 'done' });
      assert.equal(r.status, 200, JSON.stringify(r.body));
    }
  }
}

const closeDocs = () => ({
  reportFile: { name: 'Closure Report.pdf', data: Buffer.from('%PDF report').toString('base64') },
  checklistFile: { name: 'Sign-Off Checklist.pdf', data: Buffer.from('%PDF checklist').toString('base64') },
});
const mailsTo = (email: string) => mails.filter((m) => m.to.includes(email));
/** The setup link of the latest account email to this address. */
const isSetupMail = (m: Mail) => /#\/activate\//.test(m.raw.replace(/=\r?\n/g, ''));
function setupToken(email: string): string {
  const m = mails.filter((x) => x.to.includes(email) && isSetupMail(x)).at(-1);
  assert.ok(m, `a setup email to ${email}`);
  return /#\/activate\/([A-Za-z0-9_-]+)/.exec(m!.raw.replace(/=\r?\n/g, ''))![1];
}
/** The emails with a temporary password (not the account emails). */
const pwMails = (email: string) => mailsTo(email).filter((m) => !isSetupMail(m));
const loginRaw = (email: string, password: string) => client()('POST', '/api/auth/login', { email, password });

test('first sign-in by email: the password goes to the mailbox, is temporary, and must be replaced', async () => {
  assert.equal((await client()('GET', '/api/auth/config')).body.emailSignIn, true);
  const email = 'newhire.test@swishhh.net';
  const created = await owner('POST', '/api/users', { email, name: 'Nadia Newhire', roleId: 'member' });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  // The account email goes to the person; the admin never sees the link.
  assert.equal(created.body.emailed, true);
  assert.equal(created.body.inviteToken, undefined);
  assert.match(mailText(mailsTo(email).at(-1)!.raw), /account is ready[\s\S]*newhire\.test@swishhh\.net/i);
  const anon = client();

  // Before a password exists, the form says where to go, and nothing can be guessed.
  const early = await loginRaw(email, 'anything-at-all');
  assert.equal(early.status, 403);
  assert.match(early.body.error, /Email me my password/);

  // A stranger's questions all get the same answer, and nothing is sent.
  const before = mails.length;
  for (const e of ['nobody.here@swishhh.net', 'member.test@swishhh.net']) {
    const r = await anon('POST', '/api/auth/first-access', { email: e });
    assert.deepEqual([r.status, r.body], [200, { sent: true }], e);
  }
  assert.equal((await anon('POST', '/api/auth/first-access', { email: 'someone@gmail.com' })).status, 400);
  assert.equal(mails.length, before, 'no mail for an unknown address or for an account that already has its own password');

  // The real one: one email, to that address only, from the system mailbox, never copied.
  const r = await anon('POST', '/api/auth/first-access', { email });
  assert.deepEqual([r.status, r.body], [200, { sent: true }]);
  assert.equal(pwMails(email).length, 1);
  const m = pwMails(email)[0];
  assert.equal(m.to.length, 1);
  assert.match(m.raw, /Subject:[\s\S]*SWiSH[ _]PMO/i, 'the subject names the system');
  assert.ok(!/^cc:/im.test(m.raw) && !/copy-list@/i.test(m.raw), 'a password is never copied to a list');
  assert.match(mailText(m.raw), /Hello Nadia/);
  assert.ok(!/[؀-ۿ]/.test(mailText(m.raw)), 'emails are in English only');
  const temp = tempOf(m);

  // Asking again inside the cool-down changes nothing: still one email, and the first password still works.
  assert.deepEqual((await anon('POST', '/api/auth/first-access', { email })).body, { sent: true });
  assert.equal(pwMails(email).length, 1);

  // It signs in, but only to choose a password of their own.
  assert.equal((await loginRaw(email, 'wrong-wrong-wrong')).status, 401);
  const session = client();
  const login = await session('POST', '/api/auth/login', { email, password: temp });
  assert.equal(login.status, 200, JSON.stringify(login.body));
  assert.equal(login.body.mustChangePassword, true);
  const blocked = await session('GET', '/api/projects');
  assert.equal(blocked.status, 403);
  assert.equal(blocked.body.code, 'password_change_required');
  assert.equal((await session('GET', '/api/ai/status')).status, 403);
  const meta = await session('GET', '/api/meta');
  assert.equal(meta.status, 200);
  assert.equal(meta.body.mustChangePassword, true);

  assert.equal((await session('POST', '/api/auth/password', { current: temp, next: temp })).status, 400, 'not the same one');
  assert.equal((await session('POST', '/api/auth/password', { current: 'not-the-one', next: 'A-New-Password-1' })).status, 400);
  assert.equal((await session('POST', '/api/auth/password', { current: temp, next: 'short' })).status, 400);
  assert.equal((await session('POST', '/api/auth/password', { current: temp, next: 'A-New-Password-1' })).status, 200);

  // Now it is an ordinary account: everything opens, the emailed password is dead, the new one works.
  assert.equal((await session('GET', '/api/projects')).status, 200);
  assert.equal((await session('GET', '/api/meta')).body.mustChangePassword, false);
  assert.equal((await loginRaw(email, temp)).status, 401);
  const again = await loginRaw(email, 'A-New-Password-1');
  assert.equal(again.status, 200);
  assert.equal(again.body.mustChangePassword, false);
  // And a finished account cannot be knocked over by someone asking for an email.
  const mailsBefore = mails.length;
  assert.deepEqual((await anon('POST', '/api/auth/first-access', { email })).body, { sent: true });
  assert.equal(mails.length, mailsBefore);
  assert.equal((await loginRaw(email, 'A-New-Password-1')).status, 200);
  ids.newhire = created.body.id;
});

test('forgot password: a one-time link by email; the old password works until it is used', async () => {
  const email = 'forgot.test@swishhh.net';
  assert.equal((await owner('POST', '/api/users', { email, name: 'Fadi Forgot', roleId: 'member' })).status, 201);
  const old = 'Old-Pass-12345';
  assert.equal((await client()('POST', '/api/auth/activate', { token: tokenOf(email), password: old, confirm: old })).status, 200);
  const anon = client();
  const resetMail = () => mails.filter((x) => x.to.includes(email) && /#\/reset\//.test(x.raw.replace(/=\r?\n/g, '')));
  const before = mails.length;

  assert.equal((await anon('POST', '/api/auth/forgot', { email: 'someone@gmail.com' })).status, 400, 'company email only');
  assert.deepEqual((await anon('POST', '/api/auth/forgot', { email: 'nobody.here@swishhh.net' })).body, { sent: true }, 'same answer for no account');
  assert.equal(mails.length, before, 'and no email');

  assert.deepEqual((await anon('POST', '/api/auth/forgot', { email: email.toUpperCase() })).body, { sent: true });
  assert.equal(resetMail().length, 1, 'the link goes to the mailbox');
  const raw = resetMail().at(-1)!.raw.replace(/=\r?\n/g, '');
  const token = /#\/reset\/([A-Za-z0-9_-]+)/.exec(raw)![1];
  assert.equal((await loginRaw(email, old)).status, 200, 'the old password still works');
  await anon('POST', '/api/auth/forgot', { email });
  assert.equal(resetMail().length, 1, 'one email per few minutes');

  assert.equal((await anon('GET', `/api/auth/reset/${token}`)).body.email, email);
  assert.equal((await anon('POST', '/api/auth/reset', { token, password: 'New-Pass-12345', confirm: 'Other-12345' })).status, 400);
  assert.equal((await anon('POST', '/api/auth/reset', { token, password: 'short', confirm: 'short' })).status, 400);
  const done = await anon('POST', '/api/auth/reset', { token, password: 'New-Pass-12345', confirm: 'New-Pass-12345' });
  assert.equal(done.status, 200, JSON.stringify(done.body));
  assert.equal((await anon('GET', '/api/meta')).status, 200, 'signed in');
  assert.equal((await loginRaw(email, old)).status, 401, 'the old password stops');
  assert.equal((await loginRaw(email, 'New-Pass-12345')).status, 200);
  assert.equal((await client()('POST', '/api/auth/reset', { token, password: 'Again-12345', confirm: 'Again-12345' })).status, 410, 'the link works once');
  assert.equal((await client()('GET', '/api/auth/reset/not-a-real-token')).status, 410);
});

test('first sign-in by email: if the mail cannot be sent nothing is lost, and the admin can still use a link', async () => {
  const email = 'stuck.test@swishhh.net';
  const created = await owner('POST', '/api/users', { email, name: 'Sami Stuck', roleId: 'member' });
  const anon = client();
  smtpRefuse = true;
  const r = await anon('POST', '/api/auth/first-access', { email });
  smtpRefuse = false;
  assert.equal(r.status, 502, JSON.stringify(r.body));
  assert.equal(pwMails(email).length, 0);
  // Still waiting for its first sign-in, and the link the admin got still opens the account.
  const stuck = (await owner('GET', '/api/meta')).body.users.find((u: any) => u.email === email);
  assert.equal(stuck.pending, true);
  const opened = await client()('POST', '/api/auth/activate', { token: setupToken(email), password: 'Chosen-By-Link-1', confirm: 'Chosen-By-Link-1' });
  assert.equal(opened.status, 200, JSON.stringify(opened.body));
});

test('first sign-in by email: admin reset and the backup link still work', async () => {
  // Reset: the person asks again and a new temporary password is emailed.
  const email = 'newhire.test@swishhh.net';
  const reset = await owner('POST', `/api/users/${ids.newhire}/reset-password`);
  assert.equal(reset.status, 200, JSON.stringify(reset.body));
  assert.equal((await loginRaw(email, 'A-New-Password-1')).status, 403, 'no password until they ask');
  // The cool-down of the earlier request does not hold a reset back.
  await client()('POST', '/api/auth/first-access', { email });
  const sent = pwMails(email);
  assert.equal(sent.length, 2, 'a second email after the reset');
  assert.equal((await loginRaw(email, tempOf(sent[1]))).status, 200);

  // While someone is on an emailed password, an admin can replace it with a link: that password stops working.
  const email2 = 'switch.test@swishhh.net';
  const made = await owner('POST', '/api/users', { email: email2, name: 'Sara Switch', roleId: 'member' });
  await client()('POST', '/api/auth/first-access', { email: email2 });
  const temp2 = tempOf(pwMails(email2)[0]);
  const link = await owner('POST', `/api/users/${made.body.id}/invite`);
  assert.equal(link.status, 200, JSON.stringify(link.body));
  assert.equal((await loginRaw(email2, temp2)).status, 403);
  assert.equal((await client()('POST', '/api/auth/activate', { token: setupToken(email2), password: 'Chosen-By-Link-2', confirm: 'Chosen-By-Link-2' })).status, 200);
  // The owner's own first sign-in is by link too (it printed it at boot), as every other test did.
});

// ---- Deleting a person ---------------------------------------------------------------------------------

test('deleting a person: who may, what blocks it, and what it leaves behind', async () => {
  const me = (await owner('GET', '/api/meta')).body.me.id;
  assert.equal((await member('DELETE', `/api/users/${ids.outsider}`)).status, 403, 'an employee cannot delete anyone');
  assert.equal((await owner('DELETE', `/api/users/${me}`)).status, 400, 'nobody deletes their own account');
  assert.equal((await owner('DELETE', '/api/users/999999')).status, 404);

  // Owning a project, or heading a department, blocks it and says what to hand over.
  const owned = await owner('DELETE', `/api/users/${ids.pm}`);
  assert.equal(owned.status, 409, JSON.stringify(owned.body));
  assert.match(owned.body.error, /manages \d+ project/);
  const headed = await owner('DELETE', `/api/users/${ids.head}`);
  assert.equal(headed.status, 409);
  assert.match(headed.body.error, /heads 1 department/);
  const fp = (await owner('GET', `/api/users/${ids.pm}/footprint`)).body;
  assert.ok(fp.projects.length >= 1 && fp.projects[0].code);
  assert.equal((await member('GET', `/api/users/${ids.pm}/footprint`)).status, 403);

  // Someone with open tasks and nothing else: deleted, their tasks become unassigned, the account is gone.
  const email = 'gone.test@swishhh.net';
  const gone = await owner('POST', '/api/users', { email, name: 'Gina Gone', roleId: 'member' });

  // The sign-in email can be corrected after creation: by account managers only, to a free company address.
  assert.equal((await pm('PATCH', `/api/users/${gone.body.id}`, { email: 'gina.new@swishhh.net' })).status, 403);
  assert.equal((await owner('PATCH', `/api/users/${gone.body.id}`, { email: 'gina@gmail.com' })).status, 400);
  const someoneElse = (await owner('GET', '/api/meta')).body.users.find((u: any) => u.id === ids.pm).email;
  assert.equal((await owner('PATCH', `/api/users/${gone.body.id}`, { email: someoneElse })).status, 409);
  const moved = await owner('PATCH', `/api/users/${gone.body.id}`, { email: 'Gina.New@swishhh.net' });
  assert.equal(moved.status, 200, JSON.stringify(moved.body));
  assert.equal(moved.body.email, 'gina.new@swishhh.net');
  assert.equal((await owner('PATCH', `/api/users/${gone.body.id}`, { email })).status, 200, 'and back');
  const goneClient = client();
  await activate(goneClient, setupToken(email));
  const assigned = await owner('PATCH', `/api/tasks/${ids.design}`, { assigneeId: gone.body.id, status: 'in_progress' });
  assert.equal(assigned.status, 200, JSON.stringify(assigned.body));
  assert.equal((await owner('GET', `/api/users/${gone.body.id}/footprint`)).body.openTasks, 1);
  assert.equal((await goneClient('GET', '/api/projects')).status, 200, 'she is signed in before');

  const removed = await owner('DELETE', `/api/users/${gone.body.id}`);
  assert.equal(removed.status, 200, JSON.stringify(removed.body));
  assert.equal((await owner('GET', '/api/meta')).body.users.some((u: any) => u.email === email), false);
  assert.equal((await loginRaw(email, 'anything-at-all-1')).status, 401, 'she cannot sign in');
  assert.equal((await goneClient('GET', '/api/projects')).status, 401, 'her open session ended with the account');
  const plan = (await owner('GET', `/api/projects/${ids.project}`)).body;
  assert.equal(plan.tasks.find((t: any) => t.id === ids.design).assigneeId, null, 'the task is unassigned, not deleted');
  const log = (await owner('GET', '/api/audit?group=user')).body.rows.find((r: any) => r.action === 'user.deleted');
  assert.ok(log && log.detail.email === email && log.detail.tasksUnassigned === 1, 'the deletion is on the record');

  // Someone who never signed in: deleted too, and the link they were given dies with the account.
  const pending = await owner('POST', '/api/users', { email: 'never.test@swishhh.net', name: 'Nora Never', roleId: 'member' });
  assert.equal((await owner('DELETE', `/api/users/${pending.body.id}`)).status, 200);
  const dead = await client()('POST', '/api/auth/activate', { token: setupToken('never.test@swishhh.net'), password: 'Some-Password-123', confirm: 'Some-Password-123' });
  assert.notEqual(dead.status, 200);
  assert.equal((await client()('POST', '/api/auth/first-access', { email: 'never.test@swishhh.net' })).status, 200, 'and asking for her password sends nothing');
});

test('mail check: an admin can test the mail setup and sees what the mail server said', async () => {
  assert.equal((await member('POST', '/api/mail/test')).status, 403, 'only people who manage accounts');
  const before = mails.length;
  const ok = await owner('POST', '/api/mail/test');
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.equal(ok.body.sentTo, 'owner.test@swishhh.net');
  assert.equal(mails.length, before + 1);
  assert.deepEqual(mails[mails.length - 1].to, ['owner.test@swishhh.net']);
  // A server that refuses: the reason reaches the screen (and never the password).
  smtpRefuse = true;
  const bad = await owner('POST', '/api/mail/test');
  smtpRefuse = false;
  assert.equal(bad.status, 502);
  assert.match(bad.body.error, /550/);
  assert.ok(!/not-a-real-password/.test(JSON.stringify(bad.body)));
});

test('emails leave one at a time, and one the mail server answers "not now" to is sent again', async () => {
  // Five emails asked for in the same moment: the mail server is never given two at once, and all five arrive.
  smtpDelay = 120;
  smtpPeak = 0;
  let since = mails.length;
  const burst = await Promise.all(Array.from({ length: 5 }, () => owner('POST', '/api/mail/test')));
  smtpDelay = 0;
  assert.deepEqual(burst.map((r) => r.status), [200, 200, 200, 200, 200], JSON.stringify(burst.map((r) => r.body)));
  assert.equal(mails.length, since + 5);
  assert.equal(smtpPeak, 1, 'the mail server never had two messages open at once');

  // "Not now" once (what Microsoft 365 answers a mailbox with too many connections): the email is sent again.
  since = mails.length;
  smtpBusy = 1;
  const again = await owner('POST', '/api/mail/test');
  assert.equal(again.status, 200, JSON.stringify(again.body));
  assert.equal(smtpBusy, 0);
  assert.equal(mails.length, since + 1, 'it arrived on the second try, once');

  // Still "not now" on the second try: the admin sees what the mail server said.
  smtpBusy = 2;
  const bad = await owner('POST', '/api/mail/test');
  assert.equal(bad.status, 502);
  assert.match(bad.body.error, /432/);
  assert.equal(smtpBusy, 0, 'it was tried twice');
  assert.equal(mails.length, since + 1);
});

test('work is given only to people of the project department; the PMO may cross', async () => {
  const meta = (await owner('GET', '/api/meta')).body;
  const other = await owner('POST', '/api/users', { email: 'otherdept.test@swishhh.net', name: 'Olga Elsewhere', roleId: 'member', departmentId: meta.departments[1].id });
  assert.equal(other.status, 201, JSON.stringify(other.body));
  const plan = (await pm('GET', `/api/projects/${ids.project}`)).body;
  const t = plan.tasks.find((x: any) => x.kind !== 'summary').id;
  const refused = await pm('PATCH', `/api/tasks/${t}`, { assigneeId: other.body.id });
  assert.equal(refused.status, 400, JSON.stringify(refused.body));
  assert.equal((await pm('PATCH', `/api/tasks/${t}`, { assigneeId: ids.member })).status, 200);
  assert.equal((await owner('PATCH', `/api/tasks/${t}`, { assigneeId: other.body.id })).status, 200, 'the PMO may give work to any department');
  const team = (await pm('GET', `/api/projects/${ids.project}`)).body.members.map((m: any) => ({ userId: m.userId, role: m.role }));
  assert.equal((await pm('PUT', `/api/projects/${ids.project}/members`, { members: [...team, { userId: other.body.id, role: 'Member' }] })).status, 200, 'anyone may join the team: work across departments is asked for');
  assert.equal((await owner('PUT', `/api/projects/${ids.project}/members`, { members: [...team, { userId: other.body.id, role: 'Member' }] })).status, 200);
});

/** Mail is sent after the request has answered: wait for it to reach the stand-in server. */
async function waitForMail(to: string, since: number, text: string): Promise<Mail> {
  for (let i = 0; i < 60; i++) {
    const hit = mails.slice(since).find((m) => m.to.includes(to) && mailText(m.raw).includes(text));
    if (hit) return hit;
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.fail(`no mail to ${to} containing "${text}"`);
}

test('work given to someone is also emailed: a project manager, a task, and not to who switched it off', async () => {
  const meta = (await owner('GET', '/api/meta')).body;
  const mk = async (email: string, name: string) => {
    const u = await owner('POST', '/api/users', { email, name, roleId: 'member', departmentId: meta.departments[0].id });
    assert.equal(u.status, 201, JSON.stringify(u.body));
    return u.body.id as number;
  };
  const ownerId = await mk('mailowner.test@swishhh.net', 'Mona Mailowner');
  const workerId = await mk('mailworker.test@swishhh.net', 'Wael Mailworker');

  // The project manager hears by email when a project is created with them as its manager.
  let since = mails.length;
  const p = await owner('POST', '/api/projects', { name: 'Mail Alpha Programme', departmentId: meta.departments[0].id, managerId: ownerId, startDate: sun, endDate: addDays(sun, 40) });
  assert.equal(p.status, 201, JSON.stringify(p.body));
  const pid = p.body.project.id;
  const m1 = await waitForMail('mailowner.test@swishhh.net', since, 'Mail Alpha Programme');
  assert.ok(mailText(m1.raw).includes('made you the project manager of'), 'the email says what happened');
  assert.ok(await (async () => (await owner('GET', '/api/notifications')).status === 200)());

  // The owner gives a task to an employee: the employee is emailed.
  const gate = (await owner('POST', `/api/projects/${pid}/tasks`, { kind: 'milestone', name: 'Rollout gate', startDate: addDays(sun, 4) })).body;
  const gateId = gate.tasks.find((x: any) => x.name === 'Rollout gate').id;
  const planBody = (await owner('POST', `/api/projects/${pid}/tasks`, { kind: 'task', name: 'Prepare the rollout', startDate: sun, endDate: addDays(sun, 4), parentId: gateId })).body;
  const taskId = (planBody.tasks ?? planBody.plan?.tasks ?? []).find((x: any) => x.name === 'Prepare the rollout')?.id;
  assert.ok(taskId);
  since = mails.length;
  assert.equal((await owner('PATCH', `/api/tasks/${taskId}`, { assigneeId: workerId })).status, 200);
  const m2 = await waitForMail('mailworker.test@swishhh.net', since, 'Prepare the rollout');
  assert.ok(mailText(m2.raw).includes('Mail Alpha Programme'), 'the email names the project');

  // Handing the project to someone else emails the new owner.
  const newOwnerId = await mk('mailowner2.test@swishhh.net', 'Nadim Newowner');
  since = mails.length;
  assert.equal((await owner('PATCH', `/api/projects/${pid}`, { managerId: newOwnerId })).status, 200);
  await waitForMail('mailowner2.test@swishhh.net', since, 'Mail Alpha Programme');

  // A person can switch it off: the in-app notification stays, the email stops.
  assert.deepEqual((await member('GET', '/api/notifications/email')).body, { enabled: true, available: true });
  assert.equal((await member('PUT', '/api/notifications/email', { enabled: false })).body.enabled, false);
  since = mails.length;
  assert.equal((await owner('PATCH', `/api/tasks/${taskId}`, { assigneeId: ids.member })).status, 200);
  await new Promise((r) => setTimeout(r, 700));
  assert.equal(mails.slice(since).filter((m) => m.to.includes('member.test@swishhh.net')).length, 0, 'no email after switching it off');
  const note = (await member('GET', '/api/notifications')).body.find((n: any) => n.kind === 'task.assigned' && n.taskId === taskId);
  assert.ok(note, 'the in-app notification is still there');
  assert.equal((await member('PUT', '/api/notifications/email', { enabled: true })).body.enabled, true);
  assert.equal((await owner('PATCH', `/api/tasks/${taskId}`, { assigneeId: workerId })).status, 200);
  assert.equal((await owner('PATCH', `/api/tasks/${taskId}`, { assigneeId: ids.member })).status, 200);
  await waitForMail('member.test@swishhh.net', since, 'Prepare the rollout');
});

test('a new project states every stage, with milestones optional, or it is not created; its plan has the five phases', async () => {
  const meta = (await owner('GET', '/api/meta')).body;
  const base = { name: 'Phased project', departmentId: meta.departments[0].id, departmentIds: [ids.quiet], managerId: ids.pm, sponsor: 'Test Owner', startDate: sun, endDate: addDays(sun, 59) };
  const PHASES = ['Initiation', 'Planning', 'Execution', 'Monitoring & Control', 'Closure'];

  // Half-stated: refused, saying what each stage still lacks.
  const bare = await owner('POST', '/api/projects', { ...base, complete: false, objective: 'Faster stores' });
  assert.equal(bare.status, 400);
  assert.match(bare.body.error, /Initiation: Problem statement, High-level scope, Key stakeholders, Business case;/);
  assert.match(bare.body.error, /Closure: Acceptance and sign-off\./);
  assert.doesNotMatch(bare.body.error, /milestone/i, 'a missing milestone is not a reason to refuse');
  // A milestone that is given must sit inside the project's dates: refused, saying which one and why.
  const outside = await owner('POST', '/api/projects', { ...base, milestones: [{ name: 'Too late', date: addDays(sun, 90), phase: 'Closure' }] });
  assert.equal(outside.status, 400);
  assert.match(outside.body.error, /Closure: Milestone "Too late" is dated .*, outside the project dates \(.* to .*\)/);
  const undated = await owner('POST', '/api/projects', { ...base, milestones: [{ name: 'No date yet', date: '', phase: 'Planning' }] });
  assert.equal(undated.status, 400);
  assert.match(undated.body.error, /Planning: Milestone "No date yet" has no date/);

  // No milestone at all, in any stage: created, with the five phases empty.
  const none = await owner('POST', '/api/projects', { ...base, name: 'No milestones', noMilestones: true });
  assert.equal(none.status, 201, JSON.stringify(none.body));
  const noneDetail = (await pm('GET', `/api/projects/${none.body.project.id}`)).body;
  assert.deepEqual(noneDetail.tasks.filter((t: any) => t.kind === 'summary').map((t: any) => t.name), PHASES);
  assert.equal(noneDetail.tasks.filter((t: any) => t.kind === 'milestone' && !t.systemKey).length, 0);

  // Complete: created, with the five phases in order, each one used, each with its milestone.
  const made = await owner('POST', '/api/projects', base);
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const pid = made.body.project.id;
  const detail = (await pm('GET', `/api/projects/${pid}`)).body;
  const phases = detail.tasks.filter((t: any) => t.kind === 'summary');
  assert.deepEqual(phases.map((t: any) => t.name), PHASES, 'always all five, in the fixed order');
  assert.equal(phases.filter((t: any) => t.notRequired).length, 0);
  for (const ph of phases) assert.ok(detail.tasks.some((t: any) => t.parentId === ph.id && t.kind === 'milestone'), `${ph.name} has its milestone`);
  assert.equal(detail.project.problemStatement, 'The current way is slow');
  assert.equal(detail.project.acceptanceCriteria, 'Signed off by the sponsor');
  // What a stage stated can be edited afterwards.
  assert.equal((await owner('PATCH', `/api/projects/${pid}`, { stakeholders: 'Operations, Finance, IT' })).status, 200);
  assert.equal((await pm('GET', `/api/projects/${pid}`)).body.project.stakeholders, 'Operations, Finance, IT');
});

test('the delivery document: a file is kept, served only as a download, and only to who can see the project', async () => {
  const meta = (await owner('GET', '/api/meta')).body;
  const made = await owner('POST', '/api/projects', { name: 'Delivered project', departmentId: meta.departments[0].id, managerId: ids.pm, startDate: sun, endDate: addDays(sun, 30) });
  const pid = made.body.project.id;
  await finishMilestones(pid);
  const pdf = Buffer.from('%PDF-1.4 the delivery report');
  const bad = await pm('POST', `/api/projects/${pid}/closure-request`, { ...closeDocs(), deliveryFile: { name: 'page.html', data: Buffer.from('<script>alert(1)</script>').toString('base64') } });
  assert.equal(bad.status, 400, 'a web page is not accepted as a document');
  const big = await pm('POST', `/api/projects/${pid}/closure-request`, { ...closeDocs(), deliveryFile: { name: 'big.pdf', data: Buffer.alloc(9 * 1024 * 1024, 1).toString('base64') } });
  assert.equal(big.status, 400, 'larger than 8 MB: use a link');
  const ok = await pm('POST', `/api/projects/${pid}/closure-request`, { note: 'Delivered', ...closeDocs(), deliveryFile: { name: 'report.pdf', type: 'text/html', data: pdf.toString('base64') } });
  assert.equal(ok.status, 201, JSON.stringify(ok.body));

  const detail = (await pm('GET', `/api/projects/${pid}`)).body;
  assert.equal(detail.closure.deliveryFileName, 'report.pdf');
  assert.equal(detail.closure.deliveryUrl, null);
  assert.ok(!JSON.stringify(detail).includes('JVBERi'), 'the file itself is not inside the project');

  const down = await pm('GET', `/api/closure-requests/${ok.body.id}/document`);
  assert.equal(down.status, 200);
  assert.equal(down.headers.get('content-type'), 'application/pdf', 'the type is the servers own, not the browsers claim');
  assert.match(down.headers.get('content-disposition') ?? '', /^attachment; filename="report.pdf"/);
  assert.equal(down.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(down.body, pdf.toString());
  assert.equal((await outsider('GET', `/api/closure-requests/${ok.body.id}/document`)).status, 404, 'not for someone who cannot see the project');

  const rep = await pm('GET', `/api/closure-requests/${ok.body.id}/document?kind=report`);
  assert.equal(rep.status, 200);
  assert.equal(rep.body, '%PDF report');
  assert.equal((await pm('GET', `/api/closure-requests/${ok.body.id}/document?kind=checklist`)).body, '%PDF checklist');
  assert.equal((await pm('GET', `/api/projects/${pid}`)).body.closure.reportFileName, 'Closure Report.pdf');
  const tpl = await pm('GET', '/api/templates/sign-off-checklist');
  assert.equal(tpl.status, 200);
  assert.match(tpl.headers.get('content-disposition') ?? '', /Sign-Off Checklist Template\.docx/);
  assert.equal((await pm('GET', '/api/templates/..%2F..%2Fpackage.json')).status, 404);
  // The approver sees it in the queue.
  const waiting = (await owner('GET', '/api/closure-requests/pending')).body.find((c: any) => c.projectId === pid);
  assert.equal(waiting.deliveryFileName, 'report.pdf');
});

test('what waits for a decision is emailed: a deadline move to its manager, a closure to the approvers', async () => {
  const meta = (await owner('GET', '/api/meta')).body;
  const made = await owner('POST', '/api/projects', {
    name: 'Decision Mail Project', departmentId: meta.departments[0].id, managerId: ids.pm, memberIds: [ids.member],
    startDate: sun, endDate: addDays(sun, 40), milestones: [{ name: 'Mail milestone', date: addDays(sun, 10) }],
  });
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const pid = made.body.project.id;
  const ms = (await pm('GET', `/api/projects/${pid}`)).body.tasks.find((t: any) => t.name === 'Mail milestone');
  assert.equal((await pm('PATCH', `/api/tasks/${ms.id}`, { assigneeId: ids.member })).status, 200);

  // A team member asks to move the deadline: the manager is emailed, with the reason.
  let since = mails.length;
  const moved = await member('PATCH', `/api/tasks/${ms.id}`, { endDate: addDays(sun, 14), startDate: addDays(sun, 14), changeReason: 'The supplier is late' });
  assert.equal(moved.status, 200, JSON.stringify(moved.body));
  const m1 = await waitForMail('pm.test@swishhh.net', since, 'asks to move the deadline');
  const t1 = mailText(m1.raw);
  assert.ok(t1.includes('Mail milestone') && t1.includes('The supplier is late') && t1.includes('Decision Mail Project'), 'the email carries the task, the reason and the project');
  assert.ok(!/[؀-ۿ]/.test(t1) && !/[؀-ۿ]/.test(m1.raw), 'emails are in English only');

  // The manager asks to close: the approvers are emailed, with the delivery document.
  since = mails.length;
  await finishMilestones(pid);
  const asked = await pm('POST', `/api/projects/${pid}/closure-request`, { note: 'All delivered', deliveryUrl: 'https://swish.example/delivery-report', ...closeDocs() });
  assert.equal(asked.status, 201, JSON.stringify(asked.body));
  const m2 = await waitForMail('owner.test@swishhh.net', since, 'asks to close the project');
  const t2 = mailText(m2.raw);
  assert.ok(t2.includes('Decision Mail Project') && t2.includes('https://swish.example/delivery-report'), 'the email carries the project and the delivery document');
});

test('the plan is phases, milestones inside phases, and tasks inside milestones or phases', async () => {
  const meta = (await owner('GET', '/api/meta')).body;
  const made = await owner('POST', '/api/projects', {
    name: 'Nested plan', departmentId: meta.departments[0].id, managerId: ids.pm, startDate: sun, endDate: addDays(sun, 99),
    phases: ['Initiation', 'Execution', 'Closure'],
    milestones: [
      { name: 'Charter signed', date: addDays(sun, 3) },
      { name: 'Go live', date: addDays(sun, 30), phase: 'Closure' },
    ],
  });
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const pid = made.body.project.id;
  let plan = (await pm('GET', `/api/projects/${pid}`)).body.tasks;
  const byName = (n: string) => plan.find((t: any) => t.name === n);
  assert.equal(byName('Charter signed').parentId, byName('Initiation').id, 'placed in the phase its date falls in');
  assert.equal(byName('Go live').parentId, byName('Closure').id, 'placed in the phase it names');

  const post = (body: any) => pm('POST', `/api/projects/${pid}/tasks`, { startDate: sun, endDate: addDays(sun, 2), ...body });
  assert.equal((await post({ kind: 'task', name: 'Loose' })).status, 400, 'not at the top of the plan');
  assert.equal((await post({ kind: 'task', name: 'In a phase', parentId: byName('Execution').id })).status, 201, 'a task of the work plan sits straight inside a phase');
  assert.equal((await post({ kind: 'milestone', name: 'Inside a milestone', parentId: byName('Go live').id })).status, 400);
  const ok = await post({ kind: 'task', name: 'Prepare the charter', parentId: byName('Charter signed').id, endDate: addDays(sun, 45) });
  assert.equal(ok.status, 201, JSON.stringify(ok.body));
  assert.equal((await post({ kind: 'milestone', name: 'Build done', parentId: byName('Execution').id })).status, 201);
  plan = (await pm('GET', `/api/projects/${pid}`)).body.tasks;
  assert.equal((await post({ kind: 'task', name: 'Under a task', parentId: byName('Prepare the charter').id })).status, 400, 'not inside another task');

  // Moving and retyping keep the shape.
  const task = byName('Prepare the charter');
  assert.equal((await pm('PATCH', `/api/tasks/${task.id}`, { parentId: byName('Execution').id })).status, 200, 'a task moves into a phase');
  assert.equal((await pm('PATCH', `/api/tasks/${task.id}`, { parentId: byName('Go live').id })).status, 200, 'and into another milestone');
  assert.equal((await pm('PATCH', `/api/tasks/${byName('Go live').id}`, { kind: 'task' })).status, 400, 'a milestone with tasks in it stays a milestone');

  // The phase spans the work inside its milestones; the milestone keeps its own date.
  plan = (await pm('GET', `/api/projects/${pid}`)).body.tasks;
  assert.equal(byName('Go live').endDate, addDays(sun, 30));
  assert.equal(byName('Closure').endDate, addDays(sun, 45), 'the task after the milestone date widens the phase');
});

test('a department head given a department with no head becomes its head', async () => {
  const meta = (await owner('GET', '/api/meta')).body;
  const free = meta.departments.find((d: any) => !d.headUserId);
  assert.ok(free, 'a department with no head');
  const first = await owner('POST', '/api/users', { email: 'newhead.test@swishhh.net', name: 'Hadi Newhead', roleId: 'dept_head', departmentId: free.id });
  assert.equal(first.status, 201, JSON.stringify(first.body));
  assert.equal(first.body.linkedHeadOf, free.name);
  assert.equal((await owner('GET', '/api/meta')).body.departments.find((d: any) => d.id === free.id).headUserId, first.body.id);

  // A second one does not take the place of the first; a team member is never made a head.
  const second = await owner('POST', '/api/users', { email: 'otherhead.test@swishhh.net', name: 'Huda Otherhead', roleId: 'dept_head', departmentId: free.id });
  assert.equal(second.body.linkedHeadOf, null);
  // Unless the admin asks to make them the head: then they replace the first.
  const replaced = await owner('PATCH', `/api/users/${second.body.id}`, { makeHead: true, roleId: 'dept_head', departmentId: free.id });
  assert.equal(replaced.body.linkedHeadOf, free.name, JSON.stringify(replaced.body));
  assert.equal((await owner('GET', '/api/meta')).body.departments.find((d: any) => d.id === free.id).headUserId, second.body.id);
  const meta2 = (await owner('GET', '/api/meta')).body;
  const free2 = meta2.departments.find((d: any) => !d.headUserId);
  if (free2) {
    const plain = await owner('POST', '/api/users', { email: 'plainmember.test@swishhh.net', name: 'Pam Plain', roleId: 'member', departmentId: free2.id });
    assert.equal(plain.body.linkedHeadOf, null);
    // Made a department head later: linked then.
    const promoted = await owner('PATCH', `/api/users/${plain.body.id}`, { roleId: 'dept_head' });
    assert.equal(promoted.status, 200, JSON.stringify(promoted.body));
    assert.equal(promoted.body.linkedHeadOf, free2.name);
  }
});

test('change requests: after the baseline, scope, cost and schedule change only through an approved request', async () => {
  const made = await owner('POST', '/api/projects', {
    name: 'Controlled project', departmentId: ids.deptA, managerId: ids.pm, memberIds: [ids.member],
    startDate: sun, endDate: addDays(sun, 59), budget: 1000,
    milestones: [{ name: 'Gate one', date: addDays(sun, 10) }, { name: 'Gate two', date: addDays(sun, 20) }],
  });
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const pid = made.body.project.id;
  const plan = async () => (await pm('GET', `/api/projects/${pid}`)).body;
  let p = await plan();
  const gate1 = p.tasks.find((t: any) => t.name === 'Gate one');
  const phase = p.tasks.find((t: any) => t.kind === 'summary' && !t.notRequired);

  // Before the baseline the owner plans freely.
  assert.equal((await pm('PATCH', `/api/tasks/${gate1.id}`, { endDate: addDays(sun, 11), startDate: addDays(sun, 11), changeReason: 'Planning it' })).status, 200);
  assert.equal((await pm('POST', `/api/projects/${pid}/baseline`, {})).status, 200);
  assert.ok((await plan()).project.baselineEnd, 'baselined');

  // After it, the commitments are locked: dates, budget, scope, milestones.
  const locked = async (r: Promise<any>, what: string) => {
    const x = await r;
    assert.equal(x.status, 409, what + ': ' + JSON.stringify(x.body));
    assert.match(x.body.error, /change request/);
  };
  await locked(pm('PATCH', `/api/projects/${pid}`, { endDate: addDays(sun, 70) }), 'end date');
  await locked(pm('PATCH', `/api/projects/${pid}`, { budget: 2000 }), 'budget');
  await locked(pm('PATCH', `/api/projects/${pid}`, { scope: 'Something else' }), 'scope');
  await locked(pm('PATCH', `/api/tasks/${gate1.id}`, { endDate: addDays(sun, 13), startDate: addDays(sun, 13), changeReason: 'Late supplier' }), 'milestone date');
  await locked(pm('PATCH', `/api/tasks/${gate1.id}`, { status: 'cancelled' }), 'cancel milestone');
  await locked(pm('POST', `/api/projects/${pid}/tasks`, { kind: 'milestone', name: 'Extra', startDate: addDays(sun, 30), parentId: phase.id }), 'new milestone');
  await locked(pm('DELETE', `/api/tasks/${gate1.id}`), 'delete milestone');
  // What is not a commitment still changes: the name, and the work inside a milestone.
  assert.equal((await pm('PATCH', `/api/projects/${pid}`, { name: 'Controlled project (renamed)' })).status, 200);
  assert.equal((await pm('POST', `/api/projects/${pid}/tasks`, { kind: 'task', name: 'Prepare gate one', startDate: sun, endDate: addDays(sun, 3), parentId: gate1.id })).status, 201);

  // The request (the form). A team member may ask. Nothing moves yet.
  assert.equal((await pm('PATCH', `/api/tasks/${gate1.id}`, { assigneeId: ids.member })).status, 200, 'the member has work in it');
  assert.equal((await member('POST', `/api/projects/${pid}/changes`, { description: 'x', reason: 'Because of the supplier' })).status, 400, 'a description');
  // The two project dates are the whole project's. A finish before the last work of the plan (or a start after the
  // first) would be approved and change nothing, so it is refused with the work in the way; naming a milestone on
  // the request moves none. With that work moved in the same request, the same finish is fine.
  const lastGate = p.tasks.find((t: any) => t.name === 'Closure gate');
  assert.equal(lastGate.endDate, addDays(sun, 59), 'the last work of the plan');
  const early = await member('POST', `/api/projects/${pid}/changes`, { description: 'Bring the last gate forward', reason: 'Ready early', milestoneId: lastGate.id, changes: { endDate: addDays(sun, 50) } });
  assert.equal(early.status, 400, JSON.stringify(early.body));
  assert.match(early.body.error, /until .*"Closure gate".*cannot finish before it/);
  const lateStart = await member('POST', `/api/projects/${pid}/changes`, { description: 'Start later', reason: 'Team busy', changes: { startDate: addDays(sun, 5) } });
  assert.equal(lateStart.status, 400, JSON.stringify(lateStart.body));
  assert.match(lateStart.body.error, /cannot start after it/);
  const fits = await member('POST', `/api/projects/${pid}/changes`, { description: 'Bring the last gate forward', reason: 'Ready early', changes: { endDate: addDays(sun, 50), milestones: [{ taskId: lastGate.id, action: 'move', to: addDays(sun, 50) }] } });
  assert.equal(fits.status, 201, JSON.stringify(fits.body));
  assert.equal((await member('POST', `/api/changes/${fits.body.id}/withdraw`)).status, 200);
  assert.equal((await owner('DELETE', `/api/changes/${fits.body.id}`)).status, 200, 'out of the log, so the numbering below is as it was');

  let since = mails.length;
  const cr = await member('POST', `/api/projects/${pid}/changes`, {
    description: 'Move gate one and extend the project',
    reason: 'The supplier delivers two weeks late',
    actions: 'Tell operations, update the plan',
    actionsDate: addDays(sun, 12),
    changes: {
      endDate: addDays(sun, 73),
      budget: 1500,
      milestones: [{ taskId: gate1.id, action: 'move', to: addDays(sun, 24) }],
      newMilestones: [{ name: 'Supplier check', date: addDays(sun, 18), parentId: phase.id }],
    },
  });
  assert.equal(cr.status, 201, JSON.stringify(cr.body));
  assert.equal(cr.body.code, 'CR-001');
  assert.equal(cr.body.stage, 'head');
  assert.equal(cr.body.status, 'pending');
  assert.deepEqual(cr.body.areas.sort(), ['cost', 'schedule', 'scope']);
  assert.equal(cr.body.before.endDate, addDays(sun, 59));
  assert.equal((await plan()).project.endDate, addDays(sun, 59), 'nothing changes before the approvals');
  await waitForMail('head.test@swishhh.net', since, 'asks for a change');

  // The head of the department first. Nobody else at this step, and nobody on their own request.
  const id = cr.body.id;
  assert.equal((await owner('POST', `/api/changes/${id}/decide`, { decision: 'approve' })).status, 403, 'the PMO waits for the head');
  assert.equal((await pm('POST', `/api/changes/${id}/decide`, { decision: 'approve' })).status, 403);
  assert.equal((await member('POST', `/api/changes/${id}/decide`, { decision: 'approve' })).status, 403);
  assert.equal((await head('GET', '/api/change-requests/pending')).body.filter((c: any) => c.id === id && c.canDecide).length, 1, 'waiting for the head');
  // The PMO sees it too, at the head's step, with whom it waits for, but does not decide it.
  const watched = (await owner('GET', '/api/change-requests/pending')).body.find((c: any) => c.id === id);
  assert.ok(watched, 'the PMO sees a request held at the department head');
  assert.equal(watched.canDecide, false);
  assert.equal(watched.stage, 'head');
  assert.equal(watched.waitingFor, 'Hana Head');

  // The Follow-up page: where it waits and for how long; a request nobody acts on is reminded, then raised.
  assert.equal((await member('GET', '/api/follow-up')).status, 403, 'the page is for the PMO');
  const fu = (await owner('GET', '/api/follow-up')).body;
  const row = fu.requests.find((r: any) => r.kind === 'change' && r.id === id);
  assert.equal(row.waitingFor, 'Hana Head');
  assert.equal(row.stage, 'head');
  assert.equal(row.state, 'on_time');
  const later = addDays(todayIso(), 14);
  const lateRow = (await owner('GET', `/api/follow-up?today=${later}`)).body.requests.find((r: any) => r.kind === 'change' && r.id === id);
  assert.equal(lateRow.state, 'final', 'two weeks later it has reached the last step');
  assert.match(lateRow.escalatedTo, /PMO/);
  assert.equal((await pm('POST', '/api/follow-up/run', { today: later })).status, 403);
  assert.equal((await owner('POST', '/api/follow-up/run', { today: later })).status, 200);
  const headReminders = async () => (await head('GET', '/api/notifications')).body.filter((n: any) => n.kind === 'request.reminder' && n.data.code === 'CR-001').length;
  assert.equal(await headReminders(), 1, 'the head is reminded');
  assert.ok((await owner('GET', '/api/notifications')).body.some((n: any) => n.kind === 'request.escalated' && n.data.code === 'CR-001'), 'the PMO hears it waited too long');
  await owner('POST', '/api/follow-up/run', { today: later });
  assert.equal(await headReminders(), 1, 'each step is sent once');
  // The person who asked sees where it is, and may nudge; nobody else outside the PMO.
  const mine = (await member('GET', '/api/my-requests')).body.find((r: any) => r.kind === 'change' && r.id === id);
  assert.equal(mine.waitingFor, 'Hana Head');
  assert.equal((await member('POST', '/api/follow-up/remind', { kind: 'change', id })).status, 200);
  assert.equal((await outsider('POST', '/api/follow-up/remind', { kind: 'change', id })).status, 403);
  // How long a request may wait: the PMO sets it, in order.
  assert.equal((await pm('PUT', '/api/follow-up/sla', { remind: 2, escalate: 3, final: 5 })).status, 403);
  assert.equal((await owner('PUT', '/api/follow-up/sla', { remind: 3, escalate: 2, final: 5 })).status, 400);
  assert.deepEqual((await owner('PUT', '/api/follow-up/sla', { remind: 2, escalate: 3, final: 5 })).body, { remind: 2, escalate: 3, final: 5 });
  assert.equal((await head('POST', `/api/changes/${id}/decide`, { decision: 'hold' })).body.status, 'on_hold');
  assert.equal((await head('POST', `/api/changes/${id}/decide`, { decision: 'resume' })).body.status, 'pending');
  since = mails.length;
  const headOk = await head('POST', `/api/changes/${id}/decide`, { decision: 'approve', note: 'Fine by the department' });
  assert.equal(headOk.status, 200, JSON.stringify(headOk.body));
  assert.equal(headOk.body.stage, 'pmo');
  assert.equal(headOk.body.headByName, 'Hana Head');
  assert.equal((await plan()).project.endDate, addDays(sun, 59), 'still nothing applied');
  await waitForMail('owner.test@swishhh.net', since, 'asks for a change');

  // The PMO's final approval applies it, and the new dates become the approved ones.
  assert.equal((await owner('POST', `/api/changes/${id}/decide`, { decision: 'reject' })).status, 400, 'a rejection needs its reason');
  const final = await owner('POST', `/api/changes/${id}/decide`, { decision: 'approve' });
  assert.equal(final.status, 200, JSON.stringify(final.body));
  assert.equal(final.body.status, 'approved');
  assert.ok(final.body.applied.length >= 4, JSON.stringify(final.body.applied));
  assert.equal(final.body.completionDate, todayIso());
  p = await plan();
  assert.equal(p.project.endDate, addDays(sun, 73));
  assert.equal(p.project.baselineEnd, addDays(sun, 73), 'the approved end is the baseline');
  assert.equal(Number(p.project.budget), 1500);
  const moved = p.tasks.find((t: any) => t.id === gate1.id);
  assert.equal(moved.endDate, addDays(sun, 24));
  assert.equal(moved.baselineEnd, addDays(sun, 24));
  assert.ok(p.tasks.some((t: any) => t.name === 'Supplier check' && t.kind === 'milestone' && t.parentId === phase.id));
  assert.equal((await owner('POST', `/api/changes/${id}/decide`, { decision: 'approve' })).status, 409, 'decided once');

  // The change log: everyone on the project reads it; the owner keeps its follow-up columns.
  const log = (await member('GET', `/api/projects/${pid}/changes`)).body;
  assert.equal(log.length, 1);
  assert.equal((await pm('PATCH', `/api/changes/${id}`, { progress: 'Supplier confirmed', notes: 'Watch the new date' })).body.progress, 'Supplier confirmed');
  assert.equal((await member('PATCH', `/api/changes/${id}`, { notes: 'mine' })).status, 403);

  // Asked by the head: no step of their own, straight to the PMO. A request can be withdrawn while waiting.
  const byHead = await head('POST', `/api/projects/${pid}/changes`, { description: 'Cut the budget back', reason: 'Savings found', changes: { budget: 1200 } });
  assert.equal(byHead.status, 201, JSON.stringify(byHead.body));
  assert.equal(byHead.body.stage, 'pmo');
  assert.ok(byHead.body.headSkipped);
  assert.equal((await owner('POST', `/api/changes/${byHead.body.id}/decide`, { decision: 'reject', note: 'Not now' })).body.status, 'rejected');
  assert.equal(Number((await plan()).project.budget), 1500, 'a rejected change changes nothing');
  const third = await pm('POST', `/api/projects/${pid}/changes`, { description: 'Change the scope text', reason: 'Clearer wording', changes: { scope: 'Clearer scope' } });
  assert.equal(third.body.code, 'CR-003');
  assert.equal((await member('POST', `/api/changes/${third.body.id}/withdraw`)).status, 403);
  assert.equal((await pm('POST', `/api/changes/${third.body.id}/withdraw`)).body.status, 'withdrawn');
  // The PMO removes a request that was never approved (a test, a duplicate); an approved one stays in the log.
  assert.equal((await member('DELETE', `/api/changes/${third.body.id}`)).status, 403);
  assert.equal((await pm('DELETE', `/api/changes/${third.body.id}`)).status, 403, 'the project manager is not the PMO');
  assert.equal((await owner('DELETE', `/api/changes/${id}`)).status, 409, 'an approved change stays in the log');
  assert.equal((await owner('DELETE', `/api/changes/${third.body.id}`)).status, 200);
  assert.ok(!(await pm('GET', `/api/projects/${pid}/changes`)).body.some((c: any) => c.id === third.body.id), 'gone from the log');
  assert.equal((await owner('DELETE', `/api/changes/${third.body.id}`)).status, 404);
  // A request must say what it touches.
  assert.equal((await pm('POST', `/api/projects/${pid}/changes`, { description: 'Just talk', reason: 'No reason at all' })).status, 400);
  // A change to scope or schedule with no new value must name the milestone it is about; a cost-only one need not.
  assert.equal((await pm('POST', `/api/projects/${pid}/changes`, { description: 'A process change', reason: 'Better control', areas: ['scope'] })).status, 400, 'no milestone named');
  assert.equal((await pm('POST', `/api/projects/${pid}/changes`, { description: 'A process change', reason: 'Better control', areas: ['scope'], milestoneId: 99999 })).status, 400, 'not a milestone of this project');
  const named = await pm('POST', `/api/projects/${pid}/changes`, { description: 'A process change', reason: 'Better control', areas: ['scope'], milestoneId: gate1.id });
  assert.equal(named.status, 201, JSON.stringify(named.body));
  assert.equal(named.body.milestoneId, gate1.id);
  assert.equal(named.body.milestoneName, gate1.name, 'the log shows the milestone by name');
  assert.equal((await pm('POST', `/api/projects/${pid}/changes`, { description: 'Spend less', reason: 'Savings', areas: ['cost'] })).status, 201, 'cost only: no milestone needed');
  // A request that moves a milestone is about that milestone without being told.
  const movedGate = await pm('POST', `/api/projects/${pid}/changes`, { description: 'Move the gate', reason: 'Late supplier', changes: { milestones: [{ taskId: gate1.id, action: 'move', to: addDays(sun, 40) }] } });
  assert.equal(movedGate.status, 201, JSON.stringify(movedGate.body));
  assert.equal(movedGate.body.milestoneId, gate1.id);
  // The PMO can name it afterwards on a request that has none, and clear it.
  const fixed = await pm('PATCH', `/api/changes/${named.body.id}`, { milestoneId: null });
  assert.equal(fixed.status, 200, JSON.stringify(fixed.body));
  assert.equal(fixed.body.milestoneId, null);
  assert.equal((await pm('PATCH', `/api/changes/${named.body.id}`, { milestoneId: gate1.id })).body.milestoneName, gate1.name);
  assert.equal((await pm('PATCH', `/api/changes/${named.body.id}`, { milestoneId: 99999 })).status, 400);
});

test('the transformation plan: capabilities, dimensions and plan projects, with the projects linked under them', async () => {

  assert.deepEqual((await member('GET', '/api/transformation')).body, [], 'not for team members');
  const plan = (await owner('GET', '/api/transformation')).body;
  assert.equal(plan.length, 7, 'seven capabilities from the workbook');
  const dims = plan.flatMap((c: any) => c.dimensions);
  const inits = dims.flatMap((d: any) => d.initiatives);
  assert.equal(dims.length, 58);
  assert.equal(inits.length, 172);
  assert.equal(plan[0].name, 'Customer Experience Capability');
  assert.equal(plan[0].dimensions[0].name, 'Product Availability');
  const demand = inits.find((i: any) => i.name === 'Demand Planning Model Implementation');
  assert.ok(demand);

  // Only the PMO links projects to the plan; the list says what is suggested.
  assert.equal((await member('GET', '/api/transformation/links')).status, 403);
  const links = (await owner('GET', '/api/transformation/links')).body;
  assert.ok(links.length > 0 && links.every((l: any) => !('suggestion' in l)), 'no automatic suggestions');
  assert.equal((await pm('POST', '/api/transformation/links', { links: [{ projectId: ids.project, initiativeId: demand.id }] })).status, 403);
  const saved = await owner('POST', '/api/transformation/links', { links: [{ projectId: ids.project, initiativeId: demand.id }] });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  assert.equal(saved.body.saved, 1);
  assert.equal((await owner('POST', '/api/transformation/links', { links: [{ projectId: ids.project, initiativeId: 99999 }] })).status, 400);

  // A head of a department links the projects of their own department, and only those.
  const mineLinks = (await head('GET', '/api/transformation/links')).body;
  assert.ok(mineLinks.length > 0 && mineLinks.every((l: any) => l.departmentId === ids.deptA), 'the head lists only their own department');
  const elsewhere = await owner('POST', '/api/projects', { name: 'Elsewhere ' + Math.random().toString(36).slice(2, 6), departmentId: ids.deptB, startDate: sun, endDate: addDays(sun, 30) });
  assert.equal(elsewhere.status, 201, JSON.stringify(elsewhere.body));
  const foreign = await head('POST', '/api/transformation/links', { links: [{ projectId: elsewhere.body.project?.id ?? elsewhere.body.id, initiativeId: demand.id }] });
  assert.equal(foreign.status, 403, 'not a project of their department');
  const unlinkOwn = await head('POST', '/api/transformation/links', { links: [{ projectId: ids.project, initiativeId: null }] });
  assert.equal(unlinkOwn.status, 200, JSON.stringify(unlinkOwn.body));
  assert.equal(unlinkOwn.body.saved, 1, 'their own project is unlinked');
  assert.equal((await head('POST', '/api/transformation/links', { links: [{ projectId: ids.project, initiativeId: demand.id }] })).body.saved, 1, 'and linked again');

  // The plan shows it under its plan project, to those who can see the project, and the project knows its link.
  const find = (p: any[]) => p.flatMap((c: any) => c.dimensions).flatMap((d: any) => d.initiatives).find((i: any) => i.id === demand.id);
  assert.deepEqual(find((await owner('GET', '/api/transformation')).body).projectIds, [ids.project]);
  assert.deepEqual((await outsider('GET', '/api/transformation')).body, [], 'no plan for someone outside the PMO and the department heads');
  // A department head sees only the plan projects of their department (and of portfolios or programs they manage).
  const mine = (await head('GET', '/api/transformation')).body.flatMap((c: any) => c.dimensions).flatMap((d: any) => d.initiatives).map((i: any) => i.id);
  assert.deepEqual(mine, [demand.id], 'only the plan project their department delivers');
  const outside = inits.find((i: any) => i.projectIds.length === 0 && i.id !== demand.id);
  assert.equal((await head('POST', '/api/projects', { name: 'Not mine to start', departmentId: ids.deptA, sponsor: 'Sponsor', startDate: sun, endDate: addDays(sun, 10), initiativeId: outside.id })).status, 403, 'cannot start a plan project outside their scope');
  assert.equal((await pm('GET', `/api/projects/${ids.project}`)).body.project.initiativeId, demand.id);

  // An empty plan project starts its project from the list: created under its name and linked at once.
  const empty = inits.find((i: any) => i.projectIds.length === 0 && i.id !== demand.id);
  const started = await owner('POST', '/api/projects', { name: empty.name, initiativeId: empty.id, departmentId: ids.deptA, managerId: ids.pm, startDate: sun, endDate: addDays(sun, 30) });
  assert.equal(started.status, 201, JSON.stringify(started.body));
  assert.equal((await owner('GET', `/api/projects/${started.body.project.id}`)).body.project.initiativeId, empty.id);
  assert.equal((await owner('POST', '/api/projects', { name: 'Nowhere', initiativeId: 99999, departmentId: ids.deptA, managerId: ids.pm, startDate: sun, endDate: addDays(sun, 30) })).status, 400);

  // A project manager starts a plan project nobody has started yet, in any department, and runs it; the PMO hears.
  const open = (await pm('GET', '/api/transformation/open')).body;
  assert.ok(!open.some((i: any) => i.id === empty.id || i.id === demand.id), 'started plan projects are not offered');
  const free = open[0];
  assert.ok(free, 'a plan project not started yet is offered');
  const pmPlan = (await pm('GET', '/api/transformation')).body.flatMap((c: any) => c.dimensions).flatMap((d: any) => d.initiatives).map((i: any) => i.id);
  assert.ok(pmPlan.includes(free.id), 'the plan shows a project manager the plan projects not started yet');
  const pmBody = { name: free.name, initiativeId: free.id, departmentId: ids.deptA, managerId: ids.head, sponsor: 'Sponsor', startDate: sun, endDate: addDays(sun, 30) };
  const byPm = await accepted(await pm('POST', '/api/projects', pmBody));
  assert.equal(byPm.status, 201, JSON.stringify(byPm.body));
  assert.equal(byPm.body.project.managerId, ids.pm, 'the project manager who starts it runs it');
  assert.equal(byPm.body.project.initiativeId, free.id);
  assert.equal((await pm('POST', '/api/projects', pmBody)).status, 409, 'a plan project starts once');
  assert.equal((await pm('POST', '/api/projects', { ...pmBody, initiativeId: undefined })).status, 403, 'outside the plan only heads and the PMO start projects');
  assert.deepEqual((await outsider('GET', '/api/transformation/open')).body, [], 'a team member is offered none');

  // The PMO gives a plan project that has not started to a project manager: only they (or the PMO) start it.
  const given = (await owner('GET', '/api/transformation/open')).body[0];
  const assign = (who: any, userId: number | null) => who('PUT', `/api/transformation/initiatives/${given.id}/manager`, { userId });
  assert.equal((await assign(pm, ids.pm)).status, 403, 'not a project manager\'s to give');
  assert.equal((await assign(owner, ids.member)).status, 400, 'someone who cannot start projects');
  assert.equal((await assign(owner, ids.head)).status, 200);
  assert.ok((await head('GET', '/api/notifications')).body.some((n: any) => n.kind === 'plan.start' && n.data.name === given.name), 'they hear of it');
  assert.ok(!(await pm('GET', '/api/transformation/open')).body.some((i: any) => i.id === given.id), 'not offered to the other project managers');
  const givenBody = { name: given.name, initiativeId: given.id, departmentId: ids.deptA, sponsor: 'Sponsor', startDate: sun, endDate: addDays(sun, 30) };
  assert.equal((await pm('POST', '/api/projects', givenBody)).status, 403, 'another project manager cannot start it');
  assert.equal((await assign(owner, null)).status, 200, 'taken back');
  assert.ok((await pm('GET', '/api/transformation/open')).body.some((i: any) => i.id === given.id), 'open to all again');
  assert.equal((await assign(owner, ids.pm)).status, 200);
  const byGiven = await accepted(await pm('POST', '/api/projects', givenBody));
  assert.equal(byGiven.status, 201, JSON.stringify(byGiven.body));
  assert.equal(byGiven.body.project.managerId, ids.pm);
  assert.equal((await assign(owner, ids.head)).status, 409, 'once started, its project has a project manager');

  // A new version of the workbook updates the plan: new rows are added, existing ones take its values, nothing is lost.
  const ExcelJS = (await import('exceljs')).default;
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('Projects');
  ws.addRow(['Transformation Projects']);
  ws.addRow([]);
  ws.addRow(['Capability', 'Dimension', 'Project', 'Type', 'Status', 'Priority', 'Project Owner']);
  ws.addRow(['Customer Experience Capability', 'Product Availability', 'Demand Planning Model Implementation', 'Strategic', 'In Progress', 'High', 'Hassan']);
  ws.addRow(['New Capability', 'New Dimension', 'A brand new plan project']);
  const data = Buffer.from(await wb.xlsx.writeBuffer()).toString('base64');
  assert.equal((await pm('POST', '/api/transformation/import', { data })).status, 403);
  const imported = await owner('POST', '/api/transformation/import', { data, name: 'plan.xlsx' });
  assert.equal(imported.status, 200, JSON.stringify(imported.body));
  assert.equal(imported.body.added, 1);
  assert.equal(imported.body.notInWorkbook, 171, 'the others stay');
  const after = (await owner('GET', '/api/transformation')).body;
  const updated = find(after);
  assert.equal(updated.owner, 'Hassan');
  assert.equal(updated.priority, 'High');
  assert.deepEqual(updated.projectIds, [ids.project], 'the link survives the import');
  assert.ok(after.some((c: any) => c.name === 'New Capability'));
  assert.equal((await owner('POST', '/api/transformation/import', { data: Buffer.from('not a workbook').toString('base64') })).status, 400);

  // Clearing a link.
  assert.equal((await owner('POST', '/api/transformation/links', { links: [{ projectId: ids.project, initiativeId: null }] })).body.saved, 1);

  // A project of its own sits in a program directly: no plan project of it is taken, and the program lists it.
  const dim = dims.find((d: any) => d.initiatives.some((i: any) => i.id === demand.id));
  assert.equal((await owner('POST', '/api/transformation/links', { links: [{ projectId: ids.project, initiativeId: null, dimensionId: 99999 }] })).status, 400);
  assert.equal((await owner('POST', '/api/transformation/links', { links: [{ projectId: ids.project, initiativeId: null, dimensionId: dim.id }] })).body.saved, 1);
  const own = (await owner('GET', '/api/transformation')).body.flatMap((c: any) => c.dimensions);
  const ownDim = own.find((d: any) => d.id === dim.id);
  assert.deepEqual(ownDim.projectIds, [ids.project], 'the program lists it');
  assert.ok(ownDim.initiatives.every((i: any) => !i.projectIds.includes(ids.project)), 'no plan project is taken');
  const ownLink = (await owner('GET', '/api/transformation/links')).body.find((l: any) => l.projectId === ids.project);
  assert.equal(ownLink.dimensionId, dim.id);
  assert.equal(ownLink.initiativeId, null);
  // Linking it to a plan project instead takes it out of the program's own list (one place only).
  await owner('POST', '/api/transformation/links', { links: [{ projectId: ids.project, initiativeId: demand.id, dimensionId: dim.id }] });
  const moved = (await owner('GET', '/api/transformation/links')).body.find((l: any) => l.projectId === ids.project);
  assert.deepEqual([moved.initiativeId, moved.dimensionId], [demand.id, null]);
  assert.equal((await owner('POST', '/api/transformation/links', { links: [{ projectId: ids.project, initiativeId: null }] })).body.saved, 1);
});

test('a new project under the plan is accepted by the program manager, then the portfolio manager, then the PMO', async () => {
  const plan = (await owner('GET', '/api/transformation')).body;
  const dims = plan.flatMap((c: any) => c.dimensions);
  const prog = dims.find((d: any) => d.initiatives.some((i: any) => i.projectIds.length === 0) && d.initiatives.length > 1);
  const cap = plan.find((c: any) => c.dimensions.some((d: any) => d.id === prog.id));
  const other = dims.find((d: any) => d.id !== prog.id);
  const free = prog.initiatives.find((i: any) => i.projectIds.length === 0);
  const nameOf = async (id: number) => (await owner('GET', '/api/meta')).body.users.find((u: any) => u.id === id).name as string;
  const setManager = (kind: 'dimension' | 'capability', id: number, userId: number | null) => owner('PUT', '/api/transformation/manager', { kind, id, userId });
  const decide = (c: Call, id: number, b: any) => c('POST', `/api/project-requests/${id}/decide`, b);
  const row = async (c: Call, id: number) => (await c('GET', `/api/project-requests?programId=${prog.id}`)).body.find((r: any) => r.id === id);
  const heard = async (c: Call, id: number, kind: string) => (await c('GET', '/api/notifications')).body.filter((n: any) => n.kind === kind && (n.data.requestId === id || kind !== 'project.request'));
  const projects = async () => (await owner('GET', '/api/projects')).body.length;
  // The program is the member's, its portfolio the project manager's.
  assert.equal((await setManager('dimension', prog.id, ids.member)).status, 200);
  assert.equal((await setManager('capability', cap.id, ids.pm)).status, 200);
  const sun = '2026-12-06';
  const body = { name: 'Program pilot', departmentId: ids.deptA, sponsor: 'Sponsor', startDate: sun, endDate: addDays(sun, 40), programId: prog.id, managerId: ids.pm };

  // Who may ask from a program's page is what it was: its managers and the PMO, for someone who can run a project.
  assert.equal((await member('POST', '/api/projects', { ...body, programId: other.id })).status, 403, 'not in another program');
  assert.equal((await member('POST', '/api/projects', { ...body, managerId: ids.outsider })).status, 400, 'a team member cannot own it');
  assert.equal((await member('POST', '/api/projects', { ...body, initiativeId: other.initiatives[0].id })).status, 400, 'a plan project of another program');

  // The program manager asks: their own step is theirs already, so it waits for the portfolio manager. No project yet.
  const before = await projects();
  const asked = await member('POST', '/api/projects', body);
  assert.equal(asked.status, 202, JSON.stringify(asked.body));
  assert.deepEqual([asked.body.source, asked.body.waitsAt, asked.body.waitsFor], ['plan', 'portfolio', await nameOf(ids.pm)]);
  assert.equal(await projects(), before, 'nothing exists before the last approval');
  assert.equal((await member('POST', '/api/projects', body)).status, 409, 'the same request once');
  assert.equal((await outsider('GET', '/api/project-requests')).body.some((r: any) => r.id === asked.body.id), false, 'not shown to others');
  // Whoever follows it reads the whole project as it was asked, before deciding; nobody else does.
  const formUrl = `/api/project-requests/${asked.body.id}/form`;
  const form = await pm('GET', formUrl);
  assert.equal(form.status, 200, JSON.stringify(form.body));
  assert.deepEqual([form.body.name, form.body.departmentId, form.body.managerId, form.body.sponsor, form.body.startDate, form.body.endDate, form.body.programId], ['Program pilot', ids.deptA, ids.pm, 'Sponsor', sun, addDays(sun, 40), prog.id]);
  assert.ok(!('approvals' in form.body), 'the form alone, not how it is kept');
  assert.equal((await member('GET', formUrl)).status, 200, 'the one who asked');
  assert.equal((await owner('GET', formUrl)).status, 200, 'the PMO');
  assert.equal((await outsider('GET', formUrl)).status, 404, 'not to others');
  assert.equal((await owner('GET', '/api/project-requests/999999/form')).status, 404);
  assert.ok((await heard(pm, asked.body.id, 'project.request')).some((n: any) => n.data.step === 'portfolio'), 'the portfolio manager is told');
  assert.ok((await pm('GET', '/api/my-actions')).body.some((a: any) => a.kind === 'project_request' && a.title === 'Program pilot' && a.programId === prog.id), 'and it waits in their actions');
  assert.ok(!(await owner('GET', '/api/my-actions')).body.some((a: any) => a.kind === 'project_request' && a.title === 'Program pilot'), 'not in the PMO\'s yet');
  const waiting = await row(owner, asked.body.id);
  assert.deepEqual([waiting.status, waiting.waitsAt, waiting.mine], ['pending', 'portfolio', false], 'the PMO sees where it is');
  assert.deepEqual(waiting.steps.map((x: any) => [x.step, x.state]), [['portfolio', 'now'], ['pmo', 'next']]);
  assert.equal((await row(pm, asked.body.id)).mine, true);

  // Only the one it waits for decides, each in turn.
  assert.equal((await decide(owner, asked.body.id, { approve: true })).status, 403, 'not the PMO before the portfolio manager');
  assert.equal((await decide(member, asked.body.id, { approve: true })).status, 403, 'not the one who asked');
  const passed = await decide(pm, asked.body.id, { approve: true });
  assert.equal(passed.status, 200, JSON.stringify(passed.body));
  assert.deepEqual([passed.body.waitsAt, passed.body.projectId], ['pmo', undefined], 'accepted: on to the PMO, still no project');
  assert.equal(await projects(), before);
  assert.equal((await decide(pm, asked.body.id, { approve: true })).status, 403, 'their step is done');
  assert.ok((await heard(owner, asked.body.id, 'project.request')).some((n: any) => n.data.step === 'pmo'), 'the PMO is told when it is its turn');
  assert.ok((await heard(member, asked.body.id, 'project.request_decided')).some((n: any) => n.data.decision === 'step' && n.data.name === 'Program pilot' && n.data.next === 'pmo'), 'the one who asked follows it');
  const atPmo = await row(member, asked.body.id);
  assert.deepEqual(atPmo.steps.map((x: any) => [x.step, x.state, x.name]), [['portfolio', 'done', await nameOf(ids.pm)], ['pmo', 'now', null]]);

  // The PMO's approval creates it, in the program, run by who was named, once.
  const ok = await decide(owner, asked.body.id, { approve: true });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  const made = (await owner('GET', `/api/projects/${ok.body.projectId}`)).body.project;
  assert.equal(made.managerId, ids.pm);
  assert.equal(made.dimensionId, prog.id, 'a project of its own in the program');
  assert.equal((await decide(owner, asked.body.id, { approve: true })).status, 409, 'decided once');
  assert.equal((await row(member, asked.body.id)).status, 'approved');

  // Started from the plan by a project manager (not from the program's page): the same way. Here the one who asks
  // is the portfolio manager, so it waits for the program manager, who rejects it with a reason.
  const planBody = { name: free.name, initiativeId: free.id, departmentId: ids.deptA, sponsor: 'Sponsor', startDate: sun, endDate: addDays(sun, 30) };
  const second = await pm('POST', '/api/projects', planBody);
  assert.equal(second.status, 202, JSON.stringify(second.body));
  assert.deepEqual([second.body.waitsAt, second.body.waitsFor], ['program', await nameOf(ids.member)]);
  assert.equal((await pm('POST', '/api/projects', { ...planBody, name: 'The same plan project again' })).status, 409, 'a plan project is asked for once at a time');
  assert.equal((await decide(member, second.body.id, { approve: false })).status, 400, 'a reason to reject');
  assert.equal((await decide(member, second.body.id, { approve: false, note: 'Not this quarter' })).status, 200);
  const rejected = await row(pm, second.body.id);
  assert.deepEqual([rejected.status, rejected.note, rejected.waitsAt], ['rejected', 'Not this quarter', null]);
  assert.ok((await heard(pm, second.body.id, 'project.request_decided')).some((n: any) => n.data.decision === 'reject' && n.data.reason === 'Not this quarter'));
  // The plan project stays free: asked again, withdrawn while it waits, then asked and accepted all the way.
  const third = await pm('POST', '/api/projects', planBody);
  assert.equal(third.status, 202, JSON.stringify(third.body));
  assert.equal((await member('DELETE', `/api/project-requests/${third.body.id}`)).status, 409, 'only by the one who asked');
  assert.equal((await pm('DELETE', `/api/project-requests/${third.body.id}`)).status, 200, 'withdrawn while it waits');
  const fourth = await pm('POST', '/api/projects', planBody);
  assert.equal((await decide(member, fourth.body.id, { approve: true })).body.waitsAt, 'pmo', 'the portfolio step is the asker\'s own');
  const started = await decide(owner, fourth.body.id, { approve: true });
  assert.equal(started.status, 200, JSON.stringify(started.body));
  const plannedProject = (await owner('GET', `/api/projects/${started.body.projectId}`)).body.project;
  assert.deepEqual([plannedProject.initiativeId, plannedProject.managerId], [free.id, ids.pm]);

  // The PMO's own project under the plan goes to the two managers, and exists as soon as they have accepted.
  const own = await owner('POST', '/api/projects', { ...body, name: 'PMO pilot' });
  assert.equal(own.status, 202, JSON.stringify(own.body));
  assert.equal(own.body.waitsAt, 'program');
  assert.deepEqual((await row(owner, own.body.id)).steps.map((x: any) => x.step), ['program', 'portfolio'], 'no third step for the PMO\'s own');
  assert.equal((await decide(member, own.body.id, { approve: true })).body.waitsAt, 'portfolio');
  const last = await decide(pm, own.body.id, { approve: true });
  assert.equal(last.status, 200, JSON.stringify(last.body));
  assert.equal((await owner('GET', `/api/projects/${last.body.projectId}`)).body.project.dimensionId, prog.id, 'created with the last manager\'s acceptance');

  // A request made before these steps existed waits for the PMO, as it did.
  const [old] = await testRun(
    `INSERT INTO project_requests (dimension_id, name, body, requested_by) OUTPUT INSERTED.id VALUES (${prog.id}, N'Asked the old way', N'${JSON.stringify({ name: 'Asked the old way', departmentId: ids.deptA, sponsor: 'Sponsor', startDate: sun, endDate: addDays(sun, 10) })}', ${ids.head})`,
  );
  assert.equal((await row(owner, old.id)).waitsAt, 'pmo');
  assert.equal((await decide(member, old.id, { approve: true })).status, 403);
  assert.equal((await decide(owner, old.id, { approve: false, note: 'Ask again' })).status, 200);

  // With nobody managing the program or its portfolio, the PMO's own project there exists at once.
  await setManager('dimension', prog.id, null);
  await setManager('capability', cap.id, null);
  const direct = await owner('POST', '/api/projects', { ...body, name: 'PMO pilot at once' });
  assert.equal(direct.status, 201, JSON.stringify(direct.body));
  assert.equal(direct.body.project.dimensionId, prog.id);
});

test('a new project outside the plan waits for the PMO, in the draft of the one who asked', async () => {
  const drafts = async (c: Call) => (await c('GET', '/api/project-drafts')).body as any[];
  const waitingAtPmo = async () => (await owner('GET', '/api/project-requests')).body.filter((r: any) => r.source === 'direct');
  const projects = async () => (await owner('GET', '/api/projects')).body.length;
  const decide = (c: Call, id: number, b: any) => c('POST', `/api/project-requests/direct/${id}/decide`, b);
  const sun = '2026-12-06';
  const body = { name: 'Outside the plan', departmentId: ids.deptA, startDate: sun, endDate: addDays(sun, 40) };
  const before = await projects();
  const had = (await drafts(head)).length;

  // A department head starts a project in their department: it is sent to the PMO, and is no project yet.
  const sent = await head('POST', '/api/projects', body);
  assert.equal(sent.status, 202, JSON.stringify(sent.body));
  assert.deepEqual([sent.body.source, sent.body.waitsAt, sent.body.waitsFor], ['direct', 'pmo', null]);
  assert.equal(await projects(), before, 'nothing shows before the PMO accepts');
  assert.equal((await head('POST', '/api/projects', body)).status, 409, 'sent once');
  const mine = (await drafts(head)).find((d: any) => d.id === sent.body.id);
  assert.equal((await drafts(head)).length, had + 1, 'it waits among their drafts');
  assert.deepEqual([mine.data.name, mine.data.departmentId, mine.request.status], ['Outside the plan', ids.deptA, 'pending']);
  assert.ok(!('request' in mine.data) && !('payload' in mine.request), 'what was sent stays on the server');
  assert.equal((await head('PUT', `/api/project-drafts/${mine.id}`, { name: 'Changed while it waits' })).status, 409, 'not changed while the PMO decides');

  // The PMO sees it and is told; nobody else does.
  const atPmo = (await waitingAtPmo()).find((r: any) => r.id === mine.id);
  assert.deepEqual([atPmo.name, atPmo.status, atPmo.waitsAt, atPmo.mine, atPmo.requestedBy, atPmo.departmentId], ['Outside the plan', 'pending', 'pmo', true, ids.head, ids.deptA]);
  assert.ok((await owner('GET', '/api/notifications')).body.some((n: any) => n.kind === 'project.request' && n.data.source === 'direct' && n.data.requestId === mine.id));
  assert.ok((await owner('GET', '/api/my-actions')).body.some((a: any) => a.kind === 'project_request' && a.title === 'Outside the plan' && !a.programId));
  assert.equal((await pm('GET', '/api/project-requests')).body.some((r: any) => r.source === 'direct'), false);
  // The PMO reads the whole project before deciding; so does the one who asked, and nobody else.
  const whole = await owner('GET', `/api/project-requests/direct/${mine.id}/form`);
  assert.deepEqual([whole.status, whole.body.name, whole.body.departmentId, whole.body.startDate, whole.body.endDate], [200, 'Outside the plan', ids.deptA, sun, addDays(sun, 40)]);
  assert.ok(!('request' in whole.body) && !('payload' in whole.body), 'the form alone');
  assert.equal((await head('GET', `/api/project-requests/direct/${mine.id}/form`)).status, 200, 'the one who asked');
  assert.equal((await pm('GET', `/api/project-requests/direct/${mine.id}/form`)).status, 404, 'nobody else');
  assert.equal((await decide(head, mine.id, { approve: true })).status, 403, 'only the PMO');

  // Taken back, it is an ordinary draft again; sent again from that draft, the PMO rejects it with a reason.
  assert.equal((await head('POST', `/api/project-drafts/${mine.id}/withdraw`, {})).status, 200);
  assert.equal((await head('POST', `/api/project-drafts/${mine.id}/withdraw`, {})).status, 409);
  assert.equal((await drafts(head)).find((d: any) => d.id === mine.id).request, null);
  assert.equal((await waitingAtPmo()).some((r: any) => r.id === mine.id), false);
  assert.equal((await decide(owner, mine.id, { approve: true })).status, 404, 'nothing to decide');
  const again = await head('POST', '/api/projects', { ...body, draftId: mine.id });
  assert.deepEqual([again.status, again.body.id], [202, mine.id], 'the same draft carries it');
  assert.equal((await decide(owner, mine.id, { approve: false })).status, 400, 'a reason to reject');
  assert.equal((await decide(owner, mine.id, { approve: false, note: 'Budget first' })).status, 200);
  assert.equal((await decide(owner, mine.id, { approve: true })).status, 409, 'decided once');
  const back = (await drafts(head)).find((d: any) => d.id === mine.id);
  assert.deepEqual([back.request.status, back.request.note], ['rejected', 'Budget first'], 'theirs again, with the reason');
  assert.ok((await head('GET', '/api/notifications')).body.some((n: any) => n.kind === 'project.request_decided' && n.data.decision === 'reject' && n.data.reason === 'Budget first'));
  assert.equal(await projects(), before);
  assert.equal((await head('PUT', `/api/project-drafts/${mine.id}`, { name: 'Outside the plan', departmentId: ids.deptA })).status, 200, 'they change it');
  assert.equal((await drafts(head)).find((d: any) => d.id === mine.id).request.note, 'Budget first', 'the reason stays until it is sent again');

  // Sent once more and accepted: the project exists, run by the one who asked, and the draft is gone.
  assert.equal((await head('POST', '/api/projects', { ...body, draftId: mine.id })).status, 202);
  const ok = await decide(owner, mine.id, { approve: true });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  const made = (await owner('GET', `/api/projects/${ok.body.projectId}`)).body.project;
  assert.deepEqual([made.name, made.managerId, made.departmentId], ['Outside the plan', ids.head, ids.deptA]);
  assert.equal(await projects(), before + 1);
  assert.equal((await drafts(head)).length, had, 'the draft went with it');
  assert.ok((await head('GET', '/api/notifications')).body.some((n: any) => n.kind === 'project.request_decided' && n.data.decision === 'approve' && n.projectId === ok.body.projectId));
  assert.equal((await decide(owner, mine.id, { approve: true })).status, 404);

  // The PMO's own project outside the plan needs nobody's approval.
  const pmoOwn = await owner('POST', '/api/projects', { ...body, name: 'The PMO\'s own' });
  assert.equal(pmoOwn.status, 201, JSON.stringify(pmoOwn.body));
  for (const id of [ok.body.projectId, pmoOwn.body.project.id]) await owner('POST', `/api/projects/${id}/delete`, { reason: 'Made by the approvals test' });
});

test('a new project is saved as a draft, private to its author, and goes when the project is created', async () => {
  const list = async (c: Call) => (await c('GET', '/api/project-drafts')).body as any[];
  const projects = async () => (await owner('GET', '/api/projects')).body.length;
  const before = await projects();

  // Only a name is needed; what is given must still make sense, and nothing else is kept.
  assert.equal((await head('POST', '/api/project-drafts', { name: ' ' })).status, 400, 'a name');
  assert.equal((await head('POST', '/api/project-drafts', { name: 'Bad', startDate: '31/12/2026' })).status, 400, 'a real date');
  const heard = (await member('GET', '/api/notifications')).body;
  const saved = await head('POST', '/api/project-drafts', { name: 'Half a project', stage: { objective: 'Ask @Omar Member', nonsense: 'x' }, milestones: [{ name: 'Gate', date: '', phase: 'Planning' }], step: 2, code: 'PRJ-999', departmentIds: [ids.quiet], team: [{ userId: ids.member, role: 'FYI' }], risks: [{ title: 'Half a risk', level: 'high', action: '' }] });
  assert.equal(saved.status, 201, JSON.stringify(saved.body));
  const [mine] = await list(head);
  assert.equal(mine.id, saved.body.id);
  assert.deepEqual([mine.data.name, mine.data.step, mine.data.departmentId, mine.data.stage.objective], ['Half a project', 2, null, 'Ask @Omar Member']);
  assert.ok(!('milestones' in mine.data), 'milestones are planned afterwards');
  assert.deepEqual([mine.data.departmentIds, mine.data.allDepartments, mine.data.team], [[ids.quiet], false, [{ userId: ids.member, roles: ['Stakeholder'] }]]);
  assert.deepEqual(mine.data.risks, [{ title: 'Half a risk', level: 'high', action: '' }]);
  assert.ok(!('code' in mine.data) && !('nonsense' in mine.data.stage), 'unknown fields are dropped');
  assert.equal(await projects(), before, 'a draft is not a project');
  await new Promise((r) => setTimeout(r, 300));
  assert.deepEqual((await member('GET', '/api/notifications')).body, heard, 'naming someone in a draft tells nobody');

  // Nobody else sees, changes, deletes or uses it: not the PMO, not even while viewing as its author.
  assert.deepEqual(await list(owner), []);
  assert.equal((await owner('PUT', `/api/project-drafts/${mine.id}`, { name: 'Taken' })).status, 404);
  assert.equal((await owner('DELETE', `/api/project-drafts/${mine.id}`)).status, 404);
  assert.equal((await owner('POST', '/api/view-as', { userId: ids.head })).status, 200);
  assert.deepEqual(await list(owner), []);
  await owner('POST', '/api/view-as/exit');
  const start = '2026-12-06';
  const body = { name: 'From a draft', departmentId: ids.deptA, startDate: start, endDate: addDays(start, 40), draftId: mine.id };
  const first = await owner('POST', '/api/projects', body);
  assert.equal(first.status, 201, JSON.stringify(first.body));
  assert.equal((await list(head)).length, 1, "another person's draft is not touched");

  // Saved again, then created: a creation that is refused keeps the draft, one that works takes it along.
  assert.equal((await head('PUT', `/api/project-drafts/${mine.id}`, { name: 'Most of a project', step: 5 })).status, 200);
  assert.equal((await list(head))[0].data.name, 'Most of a project');
  assert.equal((await owner('POST', '/api/project-drafts', { name: 'Owner draft', departmentId: ids.deptA })).status, 201);
  const [theirs] = await list(owner);
  assert.equal((await owner('POST', '/api/projects', { ...body, draftId: theirs.id, complete: false })).status, 400);
  assert.equal((await list(owner)).length, 1, 'kept when the project is refused');
  const second = await owner('POST', '/api/projects', { ...body, name: 'Created from a draft', draftId: theirs.id });
  assert.equal(second.status, 201, JSON.stringify(second.body));
  assert.deepEqual(await list(owner), [], 'gone with the creation');

  // A program manager's request to the PMO uses the draft up as well.
  const prog = (await owner('GET', '/api/transformation')).body.flatMap((c: any) => c.dimensions)[0];
  await owner('PUT', '/api/transformation/manager', { kind: 'dimension', id: prog.id, userId: ids.member });
  const asked = await member('POST', '/api/project-drafts', { name: 'Asked from a draft', programId: prog.id });
  assert.equal((await list(member))[0].program, prog.name);
  const sent = await member('POST', '/api/projects', { ...body, name: 'Asked from a draft', programId: prog.id, draftId: asked.body.id });
  assert.equal(sent.status, 202, JSON.stringify(sent.body));
  assert.deepEqual(await list(member), []);
  await member('DELETE', `/api/project-requests/${sent.body.id}`);
  await owner('PUT', '/api/transformation/manager', { kind: 'dimension', id: prog.id, userId: null });

  // Deleted by its author, once.
  assert.equal((await head('DELETE', `/api/project-drafts/${mine.id}`)).status, 200);
  assert.equal((await head('DELETE', `/api/project-drafts/${mine.id}`)).status, 404);
  for (const made of [first, second]) await owner('POST', `/api/projects/${made.body.project.id}/delete`, { reason: 'Made by the drafts test' });
});

test('the PMO adds a program to a portfolio; nobody else can', async () => {
  // The PMO adds a program to a portfolio; nobody else can, and a portfolio has each name once.
  const cap = (await owner('GET', '/api/transformation')).body[0];
  assert.equal((await pm('POST', '/api/transformation/dimensions', { capabilityId: cap.id, name: 'New program' })).status, 403);
  assert.equal((await head('POST', '/api/transformation/dimensions', { capabilityId: cap.id, name: 'New program' })).status, 403);
  const added = await owner('POST', '/api/transformation/dimensions', { capabilityId: cap.id, name: 'New program', managerUserId: ids.head });
  assert.equal(added.status, 201, JSON.stringify(added.body));
  assert.equal((await owner('POST', '/api/transformation/dimensions', { capabilityId: cap.id, name: 'new  PROGRAM' })).status, 409);
  assert.equal((await owner('POST', '/api/transformation/dimensions', { capabilityId: cap.id, name: ' ' })).status, 400);
  const dim = (await owner('GET', '/api/transformation')).body[0].dimensions.find((d: any) => d.id === added.body.id);
  assert.equal(dim.name, 'New program');
  assert.equal(dim.managerUserId, ids.head);
});

test('the milestones tracker: preview, create new projects, update only status/%/comment/blocker, dates recovered from "days"', async () => {
  const ExcelJS = (await import('exceljs')).default;
  const HEAD = ['Project ID', 'Project Name', 'Phase', 'Milestone ID', 'Milestone Description', 'Responsible Department', 'Responsible Owner', 'Escalate To', 'Original Deadline', 'Current Deadline', 'Days to Deadline', 'Status', '% Complete', 'Last Update', 'Update Comment', 'Dependency / Blocker'];
  const book = async (rows: any[][]) => {
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet('in');
    ws.addRow(['Milestones Tracker']);
    ws.addRow([]);
    ws.addRow([]);
    ws.addRow([]);
    ws.addRow(HEAD);
    for (const r of rows) ws.addRow(r);
    return Buffer.from(await wb.xlsx.writeBuffer()).toString('base64');
  };
  // The file was calculated on BASE: a real date and its days give it; the other months were lost ("?").
  const BASE = addDays(sun, 0);
  const lost = (n: number) => `${String(Number(addDays(BASE, n).slice(8, 10))).padStart(2, '0')}-?????-26`;
  const rows1 = [
    ['TRK1', 'Tracked project one', 'Design', 'TRK1-01', 'Draft the design', 'HR', 'Mona', 'Zed', lost(2), lost(2), 2, 'On Track', 0.5, '', 'Started', ''],
    ['TRK1', 'Tracked project one', 'Design', 'TRK1-02', 'Review the design', 'HR', 'Mona', 'Zed', lost(5), addDays(BASE, 5), 5, 'Not Started', '', '', '', ''],
    ['TRK1', 'Tracked project one', 'Rollout', 'TRK1-03', 'Launch', 'HR', 'Wael', 'Zed', lost(9), addDays(BASE, 9), 9, 'On Hold', 0, '', 'Waiting for IT', 'Server not ready'],
  ];
  const first = await book(rows1);
  assert.equal((await pm('POST', '/api/tracker/preview', { data: first })).status, 403, 'only the PMO');
  const pre = await owner('POST', '/api/tracker/preview', { data: first });
  assert.equal(pre.status, 200, JSON.stringify(pre.body));
  assert.equal(pre.body.base, BASE, 'the day the file was calculated is found from the real dates and their days');
  assert.equal(pre.body.created.length, 1);
  assert.equal(pre.body.created[0].milestones, 3);
  assert.equal(pre.body.created[0].start, addDays(BASE, 2), 'the lost months are recovered from the days');
  assert.equal(pre.body.created[0].end, addDays(BASE, 9));
  assert.equal((await owner('GET', '/api/projects')).body.some((p: any) => p.code === 'TRK1'), false, 'a preview writes nothing');

  const applied = await owner('POST', '/api/tracker/apply', { data: first, name: 'tracker.xlsx' });
  assert.equal(applied.status, 200, JSON.stringify(applied.body));
  const proj = (await owner('GET', '/api/projects')).body.find((p: any) => p.code === 'TRK1');
  assert.ok(proj, 'the new project exists');
  const detail = (await owner('GET', `/api/projects/${proj.id}`)).body;
  const ms = detail.tasks.filter((t: any) => t.kind === 'milestone' && !t.systemKey);
  assert.equal(ms.length, 3);
  assert.deepEqual(detail.tasks.filter((t: any) => t.kind === 'summary').map((t: any) => t.name).sort(), ['Design', 'Rollout'], 'phases hold the milestones');
  assert.equal(ms.find((t: any) => t.code === 'TRK1-03').status, 'blocked', 'On Hold is blocked');
  assert.equal(ms.find((t: any) => t.code === 'TRK1-01').progress, 50);

  // A later file: only the news changes. The same file again changes nothing.
  assert.equal((await owner('POST', '/api/tracker/preview', { data: first })).body.updated.length, 0, 'applied once: nothing left to change');
  const rows2 = [
    ['TRK1', 'Tracked project one', 'Design', 'TRK1-1', 'Draft the design', 'HR', 'Mona', 'Zed', lost(2), addDays(BASE, 40), 2, 'Completed', 1, '', 'Done and signed', ''],
    rows1[1],
    rows1[2],
  ];
  const second = await owner('POST', '/api/tracker/apply', { data: await book(rows2) });
  assert.equal(second.status, 200, JSON.stringify(second.body));
  assert.equal(second.body.created.length, 0);
  assert.equal(second.body.updated[0].changes.length, 1, 'TRK1-1 is TRK1-01: zeros do not matter');
  const after = (await owner('GET', `/api/projects/${proj.id}`)).body.tasks.filter((t: any) => t.kind === 'milestone');
  const one = after.find((t: any) => t.code === 'TRK1-01');
  assert.equal(one.status, 'done');
  assert.equal(one.progress, 100);
  assert.equal(one.updateComment, 'Done and signed');
  assert.equal(one.endDate, addDays(BASE, 2), 'dates are never touched by an update');
  const history = (await owner('GET', `/api/tasks/${one.id}/updates`)).body;
  assert.ok(history.length >= 1, 'the change is in the milestone history');

  // Not the tracker.
  const wrong = new ExcelJS.Workbook();
  wrong.addWorksheet('x').addRow(['nothing', 'here']);
  assert.equal((await owner('POST', '/api/tracker/preview', { data: Buffer.from(await wrong.xlsx.writeBuffer()).toString('base64') })).status, 400);
});

test('first sign-in by email: asking is limited per address', async () => {
  let limited = 0;
  for (let i = 0; i < 25; i++) if ((await client()('POST', '/api/auth/first-access', { email: `nobody${i}@swishhh.net` })).status === 429) limited++;
  assert.ok(limited >= 1, 'a flood of requests is stopped');
});

test('replies by email: system emails carry a signed Reply-To, and a reply is answered from what the person can see', async () => {
  const hook = (body: unknown, password = INBOUND_SECRET) =>
    fetch(`${BASE}/api/inbound/postmark`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Basic ${Buffer.from(`postmark:${password}`).toString('base64')}` },
      body: JSON.stringify(body),
    });
  const waitForMail = async (n: number) => {
    for (let i = 0; i < 50 && mails.length < n; i++) await new Promise((r) => setTimeout(r, 100));
  };
  const reply = (email: string, tag: string, id: string) => ({
    FromFull: { Email: email },
    MailboxHash: tag,
    MessageID: id,
    Subject: 'SWiSH PMO: your weekly update is due',
    StrippedTextReply: 'Which of my projects are late?',
    Headers: [{ Name: 'Message-ID', Value: `<${id}@mail.example.test>` }],
  });

  // Outgoing mail tells the client to reply to the inbound address, tagged for its recipient.
  const before = mails.length;
  assert.equal((await owner('POST', '/api/mail/test', {})).status, 200);
  await waitForMail(before + 1);
  assert.ok(mails[mails.length - 1].raw.includes(`abc123+${replyTag('owner.test@swishhh.net', '', INBOUND_SECRET)}@inbound.example.test`));

  // The webhook needs its password.
  assert.equal((await hook(reply('member.test@swishhh.net', replyTag('member.test@swishhh.net', '', INBOUND_SECRET), 'm0'), 'wrong')).status, 401);

  // A tag made for someone else, or no tag, gets no answer.
  let since = mails.length;
  assert.equal((await hook(reply('member.test@swishhh.net', replyTag('pm.test@swishhh.net', '', INBOUND_SECRET), 'm1'))).status, 200);
  assert.equal((await hook(reply('member.test@swishhh.net', '', 'm2'))).status, 200);
  await new Promise((r) => setTimeout(r, 600));
  assert.equal(mails.length, since);

  // A real reply: answered by email, read only, from the member's own projects, once even if posted twice.
  const { body: list } = await member('GET', '/api/projects');
  const mineId = list.find((p: any) => p.name === 'Askable Alpha').id;
  aiAnswer = { answer: 'مشروع Alpha متأخر.\nCheck it today.', projectIds: [mineId] };
  const calls = aiCalls.length;
  const ok = reply('Member.Test@swishhh.net', replyTag('member.test@swishhh.net', '', INBOUND_SECRET), 'm3');
  assert.equal((await hook(ok)).status, 200);
  await waitForMail(since + 1);
  assert.equal(mails.length, since + 1);
  const m = mails[mails.length - 1];
  assert.deepEqual(m.to, ['member.test@swishhh.net']);
  assert.ok(m.raw.includes('Re: SWiSH PMO: your weekly update is due'));
  assert.ok(m.raw.includes('In-Reply-To: <m3@mail.example.test>'));
  const sent = JSON.stringify(aiCalls[calls]);
  assert.ok(sent.includes('Which of my projects are late?') && sent.includes('Askable Alpha') && !sent.includes('Hidden Beta Programme'));
  await hook(ok);
  await new Promise((r) => setTimeout(r, 600));
  assert.equal(mails.length, since + 1, 'the same message is answered once');
});

test('changes by email: proposed back, made only on a YES to that email, as the person, once', async () => {
  const hook = (body: unknown) =>
    fetch(`${BASE}/api/inbound/postmark`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Basic ${Buffer.from(`postmark:${INBOUND_SECRET}`).toString('base64')}` },
      body: JSON.stringify(body),
    });
  const next = async (n: number) => {
    for (let i = 0; i < 50 && mails.length < n; i++) await new Promise((r) => setTimeout(r, 100));
    assert.equal(mails.length, n);
    return mails[n - 1].raw.replace(/=\r\n/g, '');
  };
  const mail = (email: string, ref: string, id: string, text: string) => ({
    FromFull: { Email: email },
    MailboxHash: `${ref ? `${ref}-` : ''}${replyTag(email, ref, INBOUND_SECRET)}`,
    MessageID: id,
    Subject: 'SWiSH PMO: a project',
    StrippedTextReply: text,
  });
  const none = { projectId: -1, taskId: -1, itemId: -1, startDate: '', endDate: '', progress: -1, status: '', health: '', comment: '', blocker: '', reason: '', decision: '', accomplishments: '', nextSteps: '', blockers: '', decisions: '' };
  const list = (await owner('GET', '/api/projects')).body;
  const alpha = list.find((p: any) => p.name === 'Askable Alpha');
  const newStart = addDays(alpha.startDate, -1);

  // The model proposes; the person gets the server's own sentence back, and nothing has changed yet.
  aiAnswer = { answer: 'I will move the start.', projectIds: [alpha.id], actions: [{ ...none, type: 'project_dates', projectId: alpha.id, startDate: newStart }] };
  let n = mails.length;
  await hook(mail('owner.test@swishhh.net', `p${alpha.id}`, 'c1', 'Move the start of this project one day earlier'));
  let raw = await next(n + 1);
  assert.ok(raw.includes(`Change the start date from ${alpha.startDate} to ${newStart} of the project`), raw.slice(0, 3000));
  assert.ok(raw.includes('Reply to this email to confirm'));
  const ref = /abc123\+(a\d+)-[0-9a-f]{24}@/.exec(raw)?.[1];
  assert.ok(ref, 'the confirmation names the proposal in its Reply-To');
  assert.equal((await owner('GET', `/api/projects/${alpha.id}`)).body.project.startDate, alpha.startDate);

  // Someone else cannot confirm it, even with a genuine tag of their own for that proposal.
  n = mails.length;
  await hook(mail('pm.test@swishhh.net', ref!, 'c2', 'YES'));
  raw = await next(n + 1);
  assert.ok(raw.includes('already done, or it is more than 24 hours old'));
  assert.equal((await owner('GET', `/api/projects/${alpha.id}`)).body.project.startDate, alpha.startDate);

  // The YES makes it, through the normal API.
  n = mails.length;
  await hook(mail('owner.test@swishhh.net', ref!, 'c3', 'Yes\n\nthanks'));
  raw = await next(n + 1);
  assert.ok(raw.includes('Done: Change the start date'), raw.slice(0, 3000));
  assert.equal((await owner('GET', `/api/projects/${alpha.id}`)).body.project.startDate, newStart);

  // Only once.
  n = mails.length;
  await hook(mail('owner.test@swishhh.net', ref!, 'c4', 'نعم'));
  raw = await next(n + 1);
  assert.ok(raw.includes('already done'));

  // The system's own rules still apply on a YES, and its reason comes back by email.
  aiAnswer = { answer: 'Moving it.', projectIds: [alpha.id], actions: [{ ...none, type: 'project_dates', projectId: alpha.id, endDate: addDays(alpha.endDate, 5) }] };
  n = mails.length;
  await hook(mail('member.test@swishhh.net', `p${alpha.id}`, 'c5', 'Move the end of Askable Alpha by 5 days'));
  raw = await next(n + 1);
  const mref = /abc123\+(a\d+)-[0-9a-f]{24}@/.exec(raw)?.[1];
  // Before the YES, the project is handed to someone else: the member may no longer change it.
  assert.equal((await owner('PATCH', `/api/projects/${alpha.id}`, { managerId: ids.pm })).status, 200);
  await new Promise((r) => setTimeout(r, 500)); // its own email to the new owner
  n = mails.length;
  await hook(mail('member.test@swishhh.net', mref!, 'c6', 'YES'));
  raw = await next(n + 1);
  assert.ok(raw.includes('The system did not make this change'), raw.slice(raw.indexOf('Hello'), raw.indexOf('Hello') + 600));

  // An id outside what the person was shown is never proposed: the answer comes back instead.
  aiAnswer = { answer: 'Which project?', projectIds: [], actions: [{ ...none, type: 'project_dates', projectId: 999999, startDate: newStart }] };
  n = mails.length;
  await hook(mail('owner.test@swishhh.net', '', 'c7', 'Move the start of project 999999'));
  raw = await next(n + 1);
  assert.ok(raw.includes('Which project?') && !raw.includes('Reply to this email to confirm'));
});

test('replies by email: with no project named, the model is given the person\'s own projects and the earlier thread', async () => {
  const none = { projectId: -1, taskId: -1, itemId: -1, startDate: '', endDate: '', progress: -1, status: '', health: '', comment: '', blocker: '', reason: '', decision: '', accomplishments: '', nextSteps: '', blockers: '', decisions: '' };
  aiAnswer = { answer: 'Which one?', projectIds: [], actions: [] };
  const calls = aiCalls.length;
  const n = mails.length;
  await fetch(`${BASE}/api/inbound/postmark`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Basic ${Buffer.from(`postmark:${INBOUND_SECRET}`).toString('base64')}` },
    body: JSON.stringify({
      FromFull: { Email: 'pm.test@swishhh.net' },
      MailboxHash: replyTag('pm.test@swishhh.net', '', INBOUND_SECRET),
      MessageID: 'own-1',
      Subject: 'RE: SWiSH PMO: your answer',
      StrippedTextReply: 'the one that started already',
      TextBody: 'the one that started already\n\n> Which project would you like to change?\n> You asked: move the start of my project to yesterday',
    }),
  });
  for (let i = 0; i < 50 && mails.length <= n; i++) await new Promise((r) => setTimeout(r, 100));
  assert.equal(mails.length, n + 1);
  const sent = JSON.stringify(aiCalls[calls]);
  assert.ok(sent.includes('\\"focus\\":{\\"projects\\":[{') && sent.includes('Hidden Beta Programme') && sent.includes('Askable Alpha'), 'their projects, with tasks');
  assert.ok(sent.includes('move the start of my project to yesterday'), 'the earlier thread');
  assert.ok(sent.includes('\\"yourRole\\":\\"manager\\"'), 'and which ones they manage');
});

test('changes by email: several changes in one email are listed together and made with one YES', async () => {
  const none = { projectId: -1, taskId: -1, itemId: -1, startDate: '', endDate: '', progress: -1, status: '', health: '', comment: '', blocker: '', reason: '', decision: '', accomplishments: '', nextSteps: '', blockers: '', decisions: '' };
  const hook = (email: string, ref: string, id: string, text: string) =>
    fetch(`${BASE}/api/inbound/postmark`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Basic ${Buffer.from(`postmark:${INBOUND_SECRET}`).toString('base64')}` },
      body: JSON.stringify({ FromFull: { Email: email }, MailboxHash: `${ref ? `${ref}-` : ''}${replyTag(email, ref, INBOUND_SECRET)}`, MessageID: id, Subject: 'x', StrippedTextReply: text }),
    });
  const next = async (n: number) => {
    for (let i = 0; i < 50 && mails.length < n; i++) await new Promise((r) => setTimeout(r, 100));
    assert.equal(mails.length, n);
    return mails[n - 1].raw.replace(/=\r\n/g, '');
  };
  const alpha = (await owner('GET', '/api/projects')).body.find((p: any) => p.name === 'Askable Alpha');
  const start = addDays(alpha.startDate, -2);
  const end = addDays(alpha.endDate, 3);
  aiAnswer = { answer: '', projectIds: [alpha.id], actions: [{ ...none, type: 'project_dates', projectId: alpha.id, startDate: start }, { ...none, type: 'project_dates', projectId: alpha.id, endDate: end }] };
  let n = mails.length;
  await hook('owner.test@swishhh.net', `p${alpha.id}`, 'multi-1', 'Start two days earlier and end three days later');
  let raw = await next(n + 1);
  assert.ok(raw.includes('1. Change the start date') && raw.includes('2. Change the end date') && raw.includes('approve all of them'), raw.slice(raw.indexOf('Hello'), raw.indexOf('Hello') + 600));
  const ref = /abc123\+(a\d+)-[0-9a-f]{24}@/.exec(raw)?.[1];
  n = mails.length;
  await hook('owner.test@swishhh.net', ref!, 'multi-2', 'ok proceed');
  raw = await next(n + 1);
  assert.ok(raw.includes('Done:'));
  const p = (await owner('GET', `/api/projects/${alpha.id}`)).body.project;
  assert.equal(p.startDate, start);
  assert.equal(p.endDate, end);
});

test('changes by email: any words that agree confirm, a no cancels, and the model reads the unusual ones', async () => {
  const none = { projectId: -1, taskId: -1, itemId: -1, startDate: '', endDate: '', progress: -1, status: '', health: '', comment: '', blocker: '', reason: '', decision: '', accomplishments: '', nextSteps: '', blockers: '', decisions: '' };
  const hook = (ref: string, id: string, text: string) =>
    fetch(`${BASE}/api/inbound/postmark`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Basic ${Buffer.from(`postmark:${INBOUND_SECRET}`).toString('base64')}` },
      body: JSON.stringify({ FromFull: { Email: 'owner.test@swishhh.net' }, MailboxHash: `${ref ? `${ref}-` : ''}${replyTag('owner.test@swishhh.net', ref, INBOUND_SECRET)}`, MessageID: id, Subject: 'x', StrippedTextReply: text }),
    });
  const next = async (n: number) => {
    for (let i = 0; i < 50 && mails.length < n; i++) await new Promise((r) => setTimeout(r, 100));
    assert.equal(mails.length, n);
    return mails[n - 1].raw.replace(/=\r\n/g, '');
  };
  const alpha = (await owner('GET', '/api/projects')).body.find((p: any) => p.name === 'Askable Alpha');
  const propose = async (id: string, start: string) => {
    aiAnswer = { answer: '', projectIds: [alpha.id], actions: [{ ...none, type: 'project_dates', projectId: alpha.id, startDate: start }] };
    const n = mails.length;
    await hook(`p${alpha.id}`, id, 'move the start');
    return /abc123\+(a\d+)-[0-9a-f]{24}@/.exec(await next(n + 1))![1];
  };

  // "no thanks" cancels; nothing changes, and a later yes to the same email does nothing.
  const first = await propose('w1', addDays(alpha.startDate, -5));
  let n = mails.length;
  await hook(first, 'w2', 'No thanks, leave it');
  assert.ok((await next(n + 1)).includes('Cancelled. Nothing was changed.'));
  n = mails.length;
  await hook(first, 'w3', 'yes');
  assert.ok((await next(n + 1)).includes('already done'));
  assert.equal((await owner('GET', `/api/projects/${alpha.id}`)).body.project.startDate, alpha.startDate);

  // Unusual wording is read by the model; agreeing makes the change.
  const want = addDays(alpha.startDate, -6);
  const second = await propose('w4', want);
  aiAnswer = { intent: 'agree' };
  n = mails.length;
  await hook(second, 'w5', 'Sounds good to me, carry on');
  assert.ok((await next(n + 1)).includes('Done:'));
  assert.equal((await owner('GET', `/api/projects/${alpha.id}`)).body.project.startDate, want);
});

test('a project end date can never be before its start, whichever of the two is changed', async () => {
  const meta = (await owner('GET', '/api/meta')).body;
  const r = await owner('POST', '/api/projects', { name: 'Date Guard', departmentId: meta.departments[0].id, startDate: sun, endDate: addDays(sun, 30) });
  assert.equal(r.status, 201);
  const id = r.body.project.id;
  const end = await owner('PATCH', `/api/projects/${id}`, { endDate: addDays(sun, -1) });
  assert.equal(end.status, 400);
  assert.match(end.body.error, /end date is before the start/);
  assert.equal((await owner('PATCH', `/api/projects/${id}`, { startDate: addDays(sun, 31) })).status, 400);
  assert.equal((await owner('PATCH', `/api/projects/${id}`, { startDate: addDays(sun, 40), endDate: addDays(sun, 35) })).status, 400);
  assert.equal((await owner('PATCH', `/api/projects/${id}`, { startDate: addDays(sun, 30) })).status, 200, 'the same day is fine');
  const p = (await owner('GET', `/api/projects/${id}`)).body.project;
  assert.equal(p.startDate, addDays(sun, 30));
  assert.equal(p.endDate, addDays(sun, 30));
});

test('daily follow-up: the owner of a late milestone is asked once, the PMO can preview, and the next day waits', async () => {
  const meta = (await owner('GET', '/api/meta')).body;
  const p = await owner('POST', '/api/projects', { name: 'Followed Project', departmentId: meta.departments[0].id, managerId: ids.pm, startDate: addDays(todayIso(), -40), endDate: addDays(todayIso(), 40) });
  assert.equal(p.status, 201, JSON.stringify(p.body));
  const pid = p.body.project.id;
  const m = await owner('POST', `/api/projects/${pid}/tasks`, { kind: 'milestone', name: 'Late Vendor Contract', startDate: addDays(todayIso(), -3), assigneeId: ids.member });
  assert.equal(m.status, 201, JSON.stringify(m.body));

  assert.equal((await member('POST', '/api/followups/run', { dryRun: true })).status, 403);
  const dry = await owner('POST', '/api/followups/run', { dryRun: true });
  assert.equal(dry.status, 200);
  assert.equal(dry.body.mode, 'live');
  const omar = dry.body.recipients.find((r: any) => r.name === 'Omar Member');
  assert.ok(omar && omar.overdue >= 1, JSON.stringify(dry.body));

  let n = mails.length;
  assert.equal((await owner('POST', '/api/followups/run', {})).status, 200);
  for (let i = 0; i < 30 && !mails.slice(n).some((x) => x.to.includes('member.test@swishhh.net')); i++) await new Promise((r) => setTimeout(r, 100));
  const sent = mails.slice(n).find((x) => x.to.includes('member.test@swishhh.net'));
  assert.ok(sent, 'the owner is emailed');
  const raw = sent!.raw.replace(/=\r\n/g, '');
  assert.ok(raw.includes('Late Vendor Contract') && raw.includes('3 days overdue') && raw.includes('Reply to this email'));
  assert.ok(/abc123\+p\d+-[0-9a-f]{24}@/.test(raw), 'a reply comes back to the email assistant, about that project');

  // Asked today: not again until FOLLOWUP_EVERY_DAYS have passed.
  n = mails.length;
  const again = await owner('POST', '/api/followups/run', { dryRun: true });
  assert.ok(!again.body.recipients.some((r: any) => r.name === 'Omar Member'));
});

test('escalation: two unanswered follow-ups climb one level, to the project manager, then the department head, recorded on the milestone', async () => {
  const task = (await member('GET', '/api/my-work')).body;
  const list = (await owner('GET', '/api/projects')).body;
  const pid = list.find((p: any) => p.name === 'Followed Project').id;
  const detail = (await owner('GET', `/api/projects/${pid}`)).body;
  const ms = detail.tasks.find((t: any) => t.name === 'Late Vendor Contract');
  assert.ok(ms && task);
  const run = (days: number) => owner('POST', '/api/followups/run', { today: addDays(todayIso(), days) });
  const mailTo = async (to: string, n: number, text: string) => {
    for (let i = 0; i < 40 && !mails.slice(n).some((x) => x.to.includes(to) && x.raw.replace(/=\r\n/g, '').includes(text)); i++) await new Promise((r) => setTimeout(r, 100));
    return mails.slice(n).find((x) => x.to.includes(to) && x.raw.replace(/=\r\n/g, '').includes(text));
  };

  // Day +2: the second follow-up. Nothing to escalate yet (one unanswered so far counts from the first).
  let n = mails.length;
  let r = await run(2);
  assert.equal(r.body.escalations.length, 0, JSON.stringify(r.body));
  assert.ok(await mailTo('member.test@swishhh.net', n, '2nd reminder'));

  // Day +4: two unanswered: level 1 goes to the project manager, and the owner is still asked.
  n = mails.length;
  r = await run(4);
  assert.ok(r.body.escalations.some((e: any) => e.name === 'Nora Manager'), JSON.stringify(r.body.escalations));
  const esc1 = await mailTo('pm.test@swishhh.net', n, 'Escalation: your decision is needed');
  assert.ok(esc1, 'the manager gets the escalation');
  const raw = esc1!.raw.replace(/=\r\n/g, '');
  assert.ok(raw.includes('Late Vendor Contract') && raw.includes('Level 1') && raw.includes('Omar Member was asked 2 times'));
  let escs = (await owner('GET', `/api/tasks/${ms.id}/escalations`)).body;
  assert.equal(escs.length, 1);
  assert.equal(escs[0].level, 1);
  assert.equal(escs[0].toName, 'Nora Manager');

  // Day +6: one follow-up since that escalation is not enough. Day +8: two more without an answer: level 2, to the
  // next person up the line (the head of the department, else the PMO), never the manager again.
  await run(6);
  assert.equal((await owner('GET', `/api/tasks/${ms.id}/escalations`)).body.length, 1);
  n = mails.length;
  await run(8);
  for (let i = 0; i < 40 && !mails.slice(n).some((x) => /Late Vendor Contract[\s\S]{0,400}Level 2/.test(x.raw.replace(/=\r\n/g, ''))); i++) await new Promise((r) => setTimeout(r, 100));
  assert.ok(mails.slice(n).some((x) => /Late Vendor Contract[\s\S]{0,400}Level 2/.test(x.raw.replace(/=\r\n/g, ''))), 'the next level is emailed');
  escs = (await owner('GET', `/api/tasks/${ms.id}/escalations`)).body;
  assert.deepEqual(escs.map((e: any) => e.level).sort(), [1, 2]);
  const l2 = escs.find((e: any) => e.level === 2);
  assert.notEqual(l2.toName, 'Nora Manager');
  assert.notEqual(l2.toName, 'Omar Member');
  assert.match(l2.note, /PMO assistant: Omar Member was asked 2 times/);

  // Nobody else may move the clock or run it.
  assert.equal((await pm('POST', '/api/followups/run', { today: addDays(todayIso(), 10) })).status, 403);
});

test('recommendations: the AI proposes, the server keeps only what checks out, and the manager approves some by number', async () => {
  const list = (await owner('GET', '/api/projects')).body;
  const proj = list.find((p: any) => p.name === 'Followed Project');
  const detail = (await owner('GET', `/api/projects/${proj.id}`)).body;
  const ms = detail.tasks.find((t: any) => t.name === 'Late Vendor Contract');
  const blank = { projectId: -1, taskId: -1, assigneeId: -1, priority: '', startDate: '', endDate: '', status: '', reason: '' };
  const newDue = addDays(todayIso(), 20);
  aiAnswer = {
    summary: 'The vendor contract is late.',
    recommendations: [
      { ...blank, type: 'task_update', taskId: ms.id, endDate: newDue, reason: 'The vendor needs three more weeks', why: 'It is 3 days late and its owner has not answered.' },
      { ...blank, type: 'project_priority', projectId: proj.id, priority: 'critical', why: 'Its only milestone is late.' },
      { ...blank, type: 'task_reassign', taskId: ms.id, assigneeId: 999999, why: 'Someone who does not exist.' },
      { ...blank, type: 'task_update', taskId: ms.id, endDate: addDays(todayIso(), -1), reason: 'In the past', why: 'A date in the past is never proposed.' },
    ],
  };
  assert.equal((await member('POST', '/api/recommendations/run', {})).status, 403);
  const n = mails.length;
  const r = await owner('POST', '/api/recommendations/run', {});
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const mine = r.body.projects.find((p: any) => p.code === proj.code);
  assert.deepEqual(mine, { code: proj.code, to: 'Nora Manager', recommendations: 2 });
  for (let i = 0; i < 40 && !mails.slice(n).some((x) => x.to.includes('pm.test@swishhh.net') && x.raw.includes('recommendations for')); i++) await new Promise((r2) => setTimeout(r2, 100));
  const mail = mails.slice(n).find((x) => x.to.includes('pm.test@swishhh.net') && x.raw.includes('recommendations for'));
  assert.ok(mail, 'the manager gets them');
  const raw = mail!.raw.replace(/=\r\n/g, '');
  assert.ok(raw.includes(`2 recommendations for ${proj.code} Followed Project`) && raw.includes('Why:') && raw.includes('The vendor contract is late.'));
  assert.ok(!raw.includes('999999') && !raw.includes('In the past'));
  const ref = /abc123\+(a\d+)-[0-9a-f]{24}@/.exec(raw)?.[1];
  assert.ok(ref);

  // "2" approves only the second: the priority changes, the deadline does not.
  const m = mails.length;
  await fetch(`${BASE}/api/inbound/postmark`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Basic ${Buffer.from(`postmark:${INBOUND_SECRET}`).toString('base64')}` },
    body: JSON.stringify({ FromFull: { Email: 'pm.test@swishhh.net' }, MailboxHash: `${ref}-${replyTag('pm.test@swishhh.net', ref!, INBOUND_SECRET)}`, MessageID: 'reco-1', Subject: 'x', StrippedTextReply: 'approve 2 only' }),
  });
  for (let i = 0; i < 40 && mails.length <= m; i++) await new Promise((r2) => setTimeout(r2, 100));
  assert.ok(mails[mails.length - 1].raw.replace(/=\r\n/g, '').includes('2. Set the priority'));
  const after = (await owner('GET', `/api/projects/${proj.id}`)).body;
  assert.equal(after.project.priority, 'critical');
  assert.equal(after.tasks.find((t: any) => t.id === ms.id).endDate, ms.endDate);

  // Asked this week: not again for seven days.
  const again = await owner('POST', '/api/recommendations/run', { dryRun: true });
  assert.ok(!again.body.projects.some((p: any) => p.code === proj.code));
});

test('a project is deleted only by a PMO admin, with a reason kept in the log; progress comes from the plan', async () => {
  const meta = (await owner('GET', '/api/meta')).body;
  const p = await owner('POST', '/api/projects', { name: 'To Be Deleted', departmentId: meta.departments[0].id, managerId: ids.pm, startDate: addDays(sun, 1), endDate: addDays(sun, 30) });
  const pid = p.body.project.id;

  // A milestone with tasks under it takes its % from them.
  const ms = await owner('POST', `/api/projects/${pid}/tasks`, { kind: 'milestone', name: 'Rollout ready', startDate: addDays(sun, 20) });
  const msId = ms.body.tasks.find((t: any) => t.name === 'Rollout ready').id;
  const t1 = await owner('POST', `/api/projects/${pid}/tasks`, { kind: 'task', name: 'Prepare A', startDate: addDays(sun, 2), endDate: addDays(sun, 5), parentId: msId });
  assert.equal(t1.status, 201, JSON.stringify(t1.body));
  const a = t1.body.tasks.find((t: any) => t.name === 'Prepare A').id;
  await owner('POST', `/api/projects/${pid}/tasks`, { kind: 'task', name: 'Prepare B', startDate: addDays(sun, 2), endDate: addDays(sun, 5), parentId: msId });
  const plan = (await owner('PATCH', `/api/tasks/${a}`, { progress: 100, status: 'done' })).body;
  assert.equal(plan.tasks.find((t: any) => t.id === msId).progress, 50, 'half its tasks done');

  // The weekly update's % is the plan's, whatever is sent.
  const up = await pm('PUT', `/api/projects/${pid}/updates/${todayIso()}`, { health: 'on_track', progress: 99 });
  assert.equal(up.status, 200, JSON.stringify(up.body));
  const detail = (await pm('GET', `/api/projects/${pid}`)).body;
  assert.equal(detail.updates[0].progress, detail.project.progress);
  assert.notEqual(detail.updates[0].progress, 99);

  // Delete: not the manager, not without a reason; the PMO admin with one. It is gone, and the log keeps why.
  assert.equal((await pm('POST', `/api/projects/${pid}/delete`, { reason: 'No longer needed' })).status, 403);
  assert.equal((await owner('POST', `/api/projects/${pid}/delete`, { reason: 'x' })).status, 400);
  assert.equal((await owner('POST', `/api/projects/${pid}/delete`, { reason: 'Created twice by mistake' })).status, 200);
  assert.equal((await owner('GET', `/api/projects/${pid}`)).status, 404);
  const log = (await owner('GET', '/api/audit')).body.rows;
  assert.ok(log.some((r: any) => r.action === 'project.deleted' && JSON.stringify(r).includes('Created twice by mistake')), JSON.stringify(log.slice(0, 3)));
});

test('the weekly meeting: every part of a project is there, notes need no update, actions come back until done', async () => {
  const meta = (await owner('GET', '/api/meta')).body;
  const p = await owner('POST', '/api/projects', { name: 'Meeting Project', departmentId: meta.departments[0].id, managerId: ids.pm, sponsor: 'Test Owner', startDate: addDays(todayIso(), -20), endDate: addDays(todayIso(), 40) });
  const pid = p.body.project.id;
  const week = weekStart(todayIso());
  let b = (await owner('GET', `/api/projects/${pid}/meeting?week=${week}`)).body;
  assert.equal(b.update, null, 'no update filed');
  for (const k of ['blockers', 'comments', 'overdue', 'dueThisWeek', 'escalations', 'decisions', 'notes', 'openActions']) assert.ok(Array.isArray(b[k]), k);
  assert.equal(b.canNote, true);
  assert.equal((await outsider('GET', `/api/projects/${pid}/meeting?week=${week}`)).status, 404);

  // The PMO notes an action with an owner and a due date, with no update filed.
  const n = await owner('POST', `/api/projects/${pid}/meeting-notes`, { week, kind: 'action', body: 'Send the revised plan', ownerId: ids.pm, dueDate: addDays(week, 3) });
  assert.equal(n.status, 201, JSON.stringify(n.body));
  assert.equal(n.body.ownerName, 'Nora Manager');
  assert.equal((await outsider('POST', `/api/projects/${pid}/meeting-notes`, { week, body: 'x' })).status, 403);

  // Next week it is still open; once done it stops coming back.
  b = (await owner('GET', `/api/projects/${pid}/meeting?week=${addDays(week, 7)}`)).body;
  assert.deepEqual(b.openActions.map((a: any) => a.body), ['Send the revised plan']);
  assert.equal((await pm('PATCH', `/api/notes/${n.body.id}`, { done: true })).status, 200);
  b = (await owner('GET', `/api/projects/${pid}/meeting?week=${addDays(week, 7)}`)).body;
  assert.equal(b.openActions.length, 0);
  // A blocker on the whole project, raised in the meeting: open in later weeks until cleared, and not a note.
  const bl = await owner('POST', `/api/projects/${pid}/meeting-notes`, { week, kind: 'blocker', body: 'Vendor contract not signed' });
  assert.equal(bl.status, 201, JSON.stringify(bl.body));
  b = (await owner('GET', `/api/projects/${pid}/meeting?week=${addDays(week, 7)}`)).body;
  assert.deepEqual(b.projectBlockers.map((x: any) => x.body), ['Vendor contract not signed']);
  assert.ok(Array.isArray(b.openTasks));
  b = (await owner('GET', `/api/projects/${pid}/meeting?week=${week}`)).body;
  assert.ok(!b.notes.some((x: any) => x.kind === 'blocker'));
  assert.equal((await owner('PATCH', `/api/notes/${bl.body.id}`, { done: true })).status, 200);
  b = (await owner('GET', `/api/projects/${pid}/meeting?week=${week}`)).body;
  assert.equal(b.projectBlockers.length, 0);
  // The project keeps every meeting note, with who wrote it and when.
  const pd = (await owner('GET', `/api/projects/${pid}`)).body;
  assert.ok(pd.meetingNotes.length > 0 && pd.meetingNotes.every((n: any) => n.createdAt && n.week && 'authorName' in n), JSON.stringify(pd.meetingNotes));
  // A decision the meeting asks for: who decides is required; it waits every week until decided.
  assert.equal((await owner('POST', `/api/projects/${pid}/meeting-notes`, { week, kind: 'decision_needed', body: 'Approve the budget' })).status, 400);
  const ask = await owner('POST', `/api/projects/${pid}/meeting-notes`, { week, kind: 'decision_needed', body: 'Approve the budget', ownerId: ids.pm, dueDate: addDays(week, 5) });
  assert.equal(ask.status, 201, JSON.stringify(ask.body));
  b = (await owner('GET', `/api/projects/${pid}/meeting?week=${addDays(week, 7)}`)).body;
  assert.ok(b.decisions.some((d: any) => d.kind === 'ask' && d.text === 'Approve the budget' && d.owner === 'Nora Manager'), JSON.stringify(b.decisions));
  assert.equal((await owner('PATCH', `/api/notes/${ask.body.id}`, { done: true })).status, 200);
  b = (await owner('GET', `/api/projects/${pid}/meeting?week=${addDays(week, 7)}`)).body;
  assert.ok(!b.decisions.some((d: any) => d.kind === 'ask'));

});

// ---- View as ---------------------------------------------------------------------------------------------

test('a PMO admin views the app as someone else: their view, and nothing saved', async () => {
  assert.equal((await member('POST', '/api/view-as', { userId: ids.pm })).status, 403, 'only the PMO');
  assert.equal((await owner('POST', '/api/view-as', { userId: ids.member })).status, 200);
  const meta = (await owner('GET', '/api/meta')).body;
  assert.equal(meta.me.id, ids.member, 'the app is the member\'s');
  assert.ok(meta.viewingAs, 'and says who is looking');
  assert.ok(!meta.permissions.includes('projects.edit_all'), 'with the member\'s rights only');
  const tried = await owner('PATCH', `/api/projects/${ids.project}`, { name: 'Changed while viewing' });
  assert.equal(tried.status, 423, 'nothing is saved');
  assert.match(tried.body.error, /Test mode/);
  assert.notEqual((await owner('GET', `/api/projects/${ids.project}`)).body.project?.name, 'Changed while viewing');
  assert.equal((await owner('POST', '/api/view-as/exit')).status, 200);
  const back = (await owner('GET', '/api/meta')).body;
  assert.notEqual(back.me.id, ids.member);
  assert.ok(!back.viewingAs);
});

test('a team member does not get the budget, resources, business case or risk plan of a project', async () => {
  const P = ids.project;
  const set = await owner('PATCH', `/api/projects/${P}`, { budget: 12345, resources: 'Two analysts', businessCase: 'Saves 5%', riskPlan: 'Weekly review' });
  assert.ok([200, 400].includes(set.status), JSON.stringify(set.body));
  const full = (await owner('GET', `/api/projects/${P}`)).body.project;
  const seen = await member('GET', `/api/projects/${P}`);
  assert.equal(seen.status, 200, 'the member still sees the project');
  for (const k of ['budget', 'resources', 'businessCase', 'riskPlan']) assert.equal(seen.body.project[k], null, `${k} is hidden`);
  assert.equal(seen.body.project.name, full.name, 'the rest is there');
  const inList = (await member('GET', '/api/projects?quarter=')).body.find((p: any) => p.id === P);
  if (inList) assert.equal(inList.budget, null, 'not in the list either');
  assert.equal((await member('GET', `/api/projects/${P}/export.xlsx`)).status, 403, 'nor in the project export');
  // The portfolio export holds only the projects the person runs (this member runs one elsewhere in the tests).
  assert.notEqual((await member('GET', '/api/export/portfolio.xlsx?quarter=all')).status, 500);
  assert.equal((await owner('GET', `/api/projects/${P}`)).body.project.budget, full.budget, 'the PMO still sees it');
});

test('a team member reports on their milestone but does not change its details', async () => {
  const P = ids.project;
  const d = (await owner('GET', `/api/projects/${P}`)).body;
  const ms = d.tasks.find((t: any) => t.kind === 'milestone' && !t.systemKey && t.status !== 'done' && t.status !== 'cancelled');
  assert.ok(ms, 'a milestone to work on');
  assert.equal((await owner('PATCH', `/api/tasks/${ms.id}`, { assigneeId: ids.member })).status, 200);
  assert.equal((await member('PATCH', `/api/tasks/${ms.id}`, { notes: 'my notes' })).status, 403, 'not the notes');
  assert.equal((await member('PATCH', `/api/tasks/${ms.id}`, { responsibleDept: 'Elsewhere' })).status, 403, 'not the department');
  assert.equal((await member('PATCH', `/api/tasks/${ms.id}`, { escalateTo: 'Someone' })).status, 403, 'not who to escalate to');
  const r = await member('PATCH', `/api/tasks/${ms.id}`, { status: 'in_progress', progress: 30, blocker: 'Waiting for data', updateComment: 'Started' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
});

test('an escalation nobody answers climbs the ladder by itself, one level per wait, and stops at the executives', async () => {
  // A fresh open project (the main test project is closed by now).
  const mk = await owner('POST', '/api/projects', { name: 'Climb project', departmentId: ids.deptA, managerId: ids.pm, startDate: sun, endDate: addDays(sun, 30), milestones: [{ name: 'Climb test', date: addDays(sun, 5) }] });
  assert.equal(mk.status, 201, JSON.stringify(mk.body));
  const ms = mk.body.tasks.find((t: any) => t.name === 'Climb test');
  assert.ok(ms);
  await owner('PATCH', `/api/tasks/${ms.id}`, { assigneeId: ids.member });
  // The project sits in a program with a manager; the CEO step is named, IBE is not.
  const plan = (await owner('GET', '/api/transformation')).body;
  const dim = plan[1].dimensions[0];
  assert.equal((await owner('POST', '/api/transformation/links', { links: [{ projectId: mk.body.project.id, initiativeId: dim.initiatives[0].id }] })).status, 200);
  assert.equal((await pm('PUT', '/api/transformation/manager', { kind: 'dimension', id: dim.id, userId: ids.head })).status, 403, 'the PMO names managers');
  assert.equal((await owner('PUT', '/api/transformation/manager', { kind: 'dimension', id: dim.id, userId: ids.head })).status, 200);
  assert.equal((await owner('PUT', '/api/ladder-roles', { ibe: null, ceo: ids.cowner })).status, 200);
  assert.equal((await head('GET', `/api/projects/${mk.body.project.id}`)).status, 200, 'the program manager sees the project');
  assert.equal((await pm('POST', `/api/tasks/${ms.id}/escalations`, { note: 'Blocked by data access' })).status, 201);
  assert.equal((await member('POST', '/api/escalations/climb', {})).status, 403, 'only the PMO runs it by hand');
  const later = addDays(todayIso(), 30);
  const levels = async () => (await owner('GET', `/api/tasks/${ms.id}/escalations`)).body.filter((e: any) => !e.resolvedAt).map((e: any) => e.level).sort();
  await owner('POST', '/api/escalations/climb', { today: later });
  assert.deepEqual(await levels(), [1, 2], 'to the program manager');
  await owner('POST', '/api/escalations/climb', { today: later });
  assert.deepEqual(await levels(), [1, 2, 4], 'no portfolio manager: on to the PMO');
  await owner('POST', '/api/escalations/climb', { today: later });
  assert.deepEqual(await levels(), [1, 2, 4, 6], 'no IBE named: on to the CEO');
  await owner('POST', '/api/escalations/climb', { today: later });
  assert.deepEqual(await levels(), [1, 2, 4, 6], 'and no further');
  const auto = (await owner('GET', `/api/tasks/${ms.id}/escalations`)).body.find((e: any) => e.level === 2);
  assert.match(auto.note, /Raised automatically/);
  // Closing the top step closes the whole line, so nothing climbs back up afterwards.
  const top = (await owner('GET', `/api/tasks/${ms.id}/escalations`)).body.find((e: any) => e.level === 6 && !e.resolvedAt);
  assert.equal((await owner('POST', `/api/escalations/${top.id}/resolve`)).status, 200);
  assert.deepEqual(await levels(), [], 'every step is closed');
  await owner('POST', '/api/escalations/climb', { today: later });
  assert.deepEqual(await levels(), [], 'and none is raised again');
});

test('an account can be made now and its setup email sent later, one by one or to everyone at once', async () => {
  const email = `held.${Date.now()}@swishhh.net`;
  const made = await owner('POST', '/api/users', { email, name: 'Held Person', roleId: 'member', sendEmail: false });
  assert.equal(made.status, 201, JSON.stringify(made.body));
  assert.equal(made.body.held, true);
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(mailsTo(email).length, 0, 'nothing sent yet');
  const listed = (await owner('GET', '/api/meta')).body.users.find((u: any) => u.email === email);
  assert.equal(listed.setupEmailed, false, 'shown as not sent');
  assert.equal((await member('POST', '/api/users/send-setup-emails')).status, 403);
  const all = await owner('POST', '/api/users/send-setup-emails');
  assert.equal(all.status, 200, JSON.stringify(all.body));
  assert.ok(all.body.sent >= 1);
  await new Promise((r) => setTimeout(r, 200));
  assert.ok(mailsTo(email).length >= 1, 'the setup email went out');
  assert.equal((await owner('GET', '/api/meta')).body.users.find((u: any) => u.email === email).setupEmailed, true);
});

test('"Needs your action" lists an escalation for the person it reached, and nobody else', async () => {
  const mk = await owner('POST', '/api/projects', { name: 'Action project', departmentId: ids.deptA, managerId: ids.pm, startDate: sun, endDate: addDays(sun, 30), milestones: [{ name: 'Needs a hand', date: addDays(sun, 5) }] });
  assert.equal(mk.status, 201, JSON.stringify(mk.body));
  const ms = mk.body.tasks.find((t: any) => t.name === 'Needs a hand');
  assert.equal((await owner('POST', `/api/tasks/${ms.id}/escalations`, { note: 'Blocked' })).status, 201);
  const mine = (await pm('GET', '/api/my-actions')).body;
  assert.ok(mine.some((a: any) => a.kind === 'escalation' && a.taskId === ms.id && a.level === 1), 'the project manager is asked to act');
  const theirs = (await member('GET', '/api/my-actions')).body;
  assert.ok(!theirs.some((a: any) => a.kind === 'escalation' && a.taskId === ms.id), 'not someone else');

  // It says enough to be judged before it is opened: why, by whom, on which project, and when the item is due.
  const esc = mine.find((a: any) => a.kind === 'escalation' && a.taskId === ms.id);
  assert.equal(esc.detail, 'Blocked', 'the note written with it');
  assert.equal(esc.projectName, 'Action project');
  assert.equal(esc.projectCode, mk.body.project.code);
  assert.equal(esc.date, addDays(sun, 5), 'the due date of the item');
  assert.equal(esc.by, (await owner('GET', '/api/meta')).body.me.name, 'who raised it');
  // The notification carries the same, with the project to open from it.
  const note = (await pm('GET', '/api/notifications')).body.find((n: any) => n.kind === 'escalation.raised' && n.taskId === ms.id);
  assert.ok(note, 'the project manager is told');
  assert.equal(note.data.note, 'Blocked');
  assert.equal(note.projectId, mk.body.project.id);
  assert.equal(note.projectName, 'Action project');
});

test('the weekly stand-up list is for project managers and the PMO, not team members', async () => {
  const week = weekStart(todayIso());
  assert.equal((await owner('GET', `/api/updates?week=${week}`)).status, 200);
  assert.equal((await pm('GET', `/api/updates?week=${week}`)).status, 200);
  assert.equal((await member('GET', `/api/updates?week=${week}`)).status, 403);
  // The last status of each project per quarter, one row each, for the projects the person sees.
  const reported = await owner('GET', '/api/updates/health');
  assert.equal(reported.status, 200, JSON.stringify(reported.body));
  assert.ok(reported.body.every((r: any) => /^\d{4}-\d{2}-\d{2}$/.test(r.week) && r.projectId && r.health), 'project, week and status');
  assert.ok((await member('GET', '/api/updates/health')).body.length <= reported.body.length);
});

test('a team member finds only their own milestones in search, and is reminded of their milestones due soon', async () => {
  const mk = await owner('POST', '/api/projects', { name: 'Search project', departmentId: ids.deptA, managerId: ids.pm, startDate: sun, endDate: addDays(sun, 30), milestones: [{ name: 'Zebra mine', date: addDays(sun, 5) }, { name: 'Zebra theirs', date: addDays(sun, 6) }] });
  assert.equal(mk.status, 201, JSON.stringify(mk.body));
  const mine = mk.body.tasks.find((t: any) => t.name === 'Zebra mine');
  assert.equal((await owner('PATCH', `/api/tasks/${mine.id}`, { assigneeId: ids.member })).status, 200);
  const found = (await member('GET', '/api/search?q=zebra')).body.milestones.map((m: any) => m.name);
  assert.deepEqual(found, ['Zebra mine'], 'only their own');
  assert.equal((await owner('GET', '/api/search?q=zebra')).body.milestones.length, 2, 'the PMO finds both');
  // Due soon: move it to today and it shows in "Needs your action".
  assert.equal((await owner('PATCH', `/api/tasks/${mine.id}`, { startDate: todayIso(), endDate: todayIso(), changeReason: 'Brought forward' })).status, 200);
  const acts = (await member('GET', '/api/my-actions')).body;
  assert.ok(acts.some((a: any) => a.kind === 'due' && a.taskId === mine.id), 'reminded');
});

test('a project manager is asked to approve a plan that has no baseline yet, and to give owners to milestones nobody owns', async () => {
  const mk = await owner('POST', '/api/projects', { name: 'Fresh plan', departmentId: ids.deptA, managerId: ids.pm, startDate: sun, endDate: addDays(sun, 30), milestones: [{ name: 'Owned one', date: addDays(sun, 5) }, { name: 'Nobody yet', date: addDays(sun, 6) }] });
  assert.equal(mk.status, 201, JSON.stringify(mk.body));
  const owned = mk.body.tasks.find((t: any) => t.name === 'Owned one');
  assert.equal((await owner('PATCH', `/api/tasks/${owned.id}`, { assigneeId: ids.member })).status, 200);
  const acts = (await pm('GET', '/api/my-actions')).body.filter((a: any) => a.projectId === mk.body.project.id);
  const base = acts.find((a: any) => a.kind === 'baseline');
  assert.ok(base && base.first === true, 'never baselined: asked to approve the dates');
  const unowned = acts.find((a: any) => a.kind === 'no_owner');
  assert.ok(unowned && unowned.count >= 1, 'milestones without an owner');
  assert.ok(!(await member('GET', '/api/my-actions')).body.some((a: any) => a.projectId === mk.body.project.id && (a.kind === 'baseline' || a.kind === 'no_owner')), 'not for team members');
});

test('work across departments: asked of the other department, decided by its head (or a system admin for someone new)', async () => {
  const other = await owner('POST', '/api/users', { email: `cross.${Date.now()}@swishhh.net`, name: 'Cross Person', roleId: 'member', departmentId: ids.deptA, sendEmail: false });
  assert.equal(other.status, 201, JSON.stringify(other.body));
  const mk = await owner('POST', '/api/projects', {
    name: 'Cross project', departmentId: ids.deptB, managerId: ids.pm, sponsor: 'Sponsor', startDate: sun, endDate: addDays(sun, 30),
    milestones: [{ name: 'Ask person', date: addDays(sun, 5) }, { name: 'Ask dept', date: addDays(sun, 6) }, { name: 'Ask new', date: addDays(sun, 7) }],
  });
  assert.equal(mk.status, 201, JSON.stringify(mk.body));
  const ms = (n: string) => mk.body.tasks.find((t: any) => t.name === n).id;
  // Directly: refused. Asked: waits for the head of that department.
  assert.equal((await pm('PATCH', `/api/tasks/${ms('Ask person')}`, { assigneeId: other.body.id })).status, 400);
  // Someone who joined with no department yet: there is no head to ask, so the project manager gives it directly.
  const newcomer = await owner('POST', '/api/users', { email: `nodept.${Date.now()}@swishhh.net`, name: 'New Joiner', roleId: 'member', sendEmail: false });
  assert.equal(newcomer.status, 201, JSON.stringify(newcomer.body));
  assert.equal((await pm('PATCH', `/api/tasks/${ms('Ask new')}`, { assigneeId: newcomer.body.id })).status, 200, 'no department: given directly');
  assert.equal((await pm('PATCH', `/api/tasks/${ms('Ask new')}`, { assigneeId: null })).status, 200);
  const ask = await pm('POST', `/api/tasks/${ms('Ask person')}/owner-request`, { userId: other.body.id });
  assert.equal(ask.status, 201, JSON.stringify(ask.body));
  assert.equal(ask.body.kind, 'person');
  assert.ok((await head('GET', '/api/owner-requests/inbox')).body.some((r: any) => r.id === ask.body.id), 'the head of that department decides');
  assert.ok((await head('GET', '/api/my-actions')).body.some((a: any) => a.kind === 'owner_request'), 'and is told');
  assert.equal((await pm('POST', `/api/owner-requests/${ask.body.id}/decide`, { decision: 'approve' })).status, 403, 'not the asker');
  assert.equal((await head('POST', `/api/owner-requests/${ask.body.id}/decide`, { decision: 'approve' })).status, 200);
  const plan = async () => (await owner('GET', `/api/projects/${mk.body.project.id}`)).body.tasks;
  assert.equal((await plan()).find((t: any) => t.id === ms('Ask person')).assigneeId, other.body.id, 'given once approved');
  // A department: its head picks the person.
  const dep = await pm('POST', `/api/tasks/${ms('Ask dept')}/owner-request`, { departmentId: ids.deptA });
  assert.equal(dep.body.kind, 'department');
  assert.equal((await head('POST', `/api/owner-requests/${dep.body.id}/decide`, { decision: 'approve' })).status, 400, 'a person must be picked');
  assert.equal((await head('POST', `/api/owner-requests/${dep.body.id}/decide`, { decision: 'approve', userId: other.body.id })).status, 200);
  // Someone new: a system admin creates the account, the milestone is theirs.
  const email = `newbie.${Date.now()}@swishhh.net`;
  const nw = await pm('POST', `/api/tasks/${ms('Ask new')}/owner-request`, { newName: 'New Bie', newEmail: email, departmentId: ids.deptA });
  assert.equal(nw.body.kind, 'new');
  assert.ok(!(await head('GET', '/api/owner-requests/inbox')).body.some((r: any) => r.id === nw.body.id), 'not for the head');
  assert.equal((await owner('POST', `/api/owner-requests/${nw.body.id}/decide`, { decision: 'approve' })).status, 200);
  const made = (await owner('GET', '/api/meta')).body.users.find((u: any) => u.email === email);
  assert.ok(made && made.setupEmailed === false, 'account made, setup email held');
  assert.equal(made.companyRoleId, 'member', 'a team member to begin with, like any account added with no role chosen');
  assert.deepEqual(made.roleIds, []);
  const theirTeam = (await owner('GET', `/api/projects/${mk.body.project.id}`)).body.members;
  assert.equal(theirTeam.find((m: any) => m.userId === made.id)?.role, 'Task assignee', 'given work, so on the team');
  assert.equal((await plan()).find((t: any) => t.id === ms('Ask new')).assigneeId, made.id);
  // Anyone may join the team (no work is given by joining).
  const team = await pm('PUT', `/api/projects/${mk.body.project.id}/members`, { members: [{ userId: ids.pm, role: 'Project manager' }, { userId: other.body.id, role: 'Member' }] });
  assert.equal(team.status, 200, JSON.stringify(team.body));
});

test('a PMO admin manages accounts like a system admin; the owner alone appoints system admins', async () => {
  const pmoAdmin = client();
  const email = 'pmo.admin.test@swishhh.net';
  const made = await owner('POST', '/api/users', { email, name: 'Paula PMO', roleId: 'admin' });
  assert.equal(made.status, 201, JSON.stringify(made.body));
  await activate(pmoAdmin, tokenOf(email));
  assert.equal((await pmoAdmin('GET', '/api/meta')).body.canManageUsers, true, 'sees Users & permissions');
  const added = await pmoAdmin('POST', '/api/users', { email: 'added.by.pmo@swishhh.net', name: 'Added By PMO', roleId: 'member' });
  assert.equal(added.status, 201, JSON.stringify(added.body));
  assert.equal((await pmoAdmin('POST', '/api/users', { email: 'sysadmin.by.pmo@swishhh.net', name: 'No', roleId: 'member', systemAdmin: true })).status, 403, 'only the owner appoints a system admin');
  assert.equal((await pm('GET', '/api/meta')).body.canManageUsers, false, 'a project manager does not');
});

test('the staff directory: kept by system admins, read by the PMO, linked to accounts by email, no loops', async () => {
  const boss = await owner('POST', '/api/staff', { name: 'Org Boss', email: 'org.boss@swishhh.net', departmentId: ids.deptA, position: 'Head' });
  assert.equal(boss.status, 201, JSON.stringify(boss.body));
  const pmEmail = (await owner('GET', '/api/meta')).body.users.find((u: any) => u.id === ids.pm).email;
  const rep = await owner('POST', '/api/staff', { name: 'Org Report', email: pmEmail.toUpperCase(), departmentId: ids.deptA, managerId: boss.body.id });
  assert.equal(rep.status, 201);
  assert.equal(rep.body.userId, ids.pm, 'linked to the account by email');
  assert.equal((await owner('PATCH', `/api/staff/${boss.body.id}`, { managerId: rep.body.id })).status, 400, 'no reporting loop');
  assert.equal((await pm('POST', '/api/staff', { name: 'Nope' })).status, 403, 'only system admins edit');
  assert.equal((await member('GET', '/api/staff')).status, 403, 'not for team members');
  assert.equal((await pm('GET', '/api/staff')).status, 403, 'the org chart is for the PMO and admins');
  const list = (await owner('GET', '/api/staff')).body;
  assert.ok(list.some((s: any) => s.name === 'Org Report' && s.managerId === boss.body.id));
  const look = (await pm('GET', '/api/staff/lookup')).body;
  assert.ok(look.some((s: any) => s.name === 'Org Boss') && !look.some((s: any) => s.name === 'Org Report'), 'project managers look up people without an account');
});

test('the PMO closes a project directly, but with the closure documents', async () => {
  const mk = await owner('POST', '/api/projects', { name: 'Direct close', departmentId: ids.deptA, managerId: ids.pm, sponsor: 'Sponsor', startDate: sun, endDate: addDays(sun, 10), milestones: [{ name: 'Only one', date: addDays(sun, 3) }] });
  assert.equal(mk.status, 201, JSON.stringify(mk.body));
  for (const t of mk.body.tasks.filter((x: any) => x.kind !== 'summary' && !x.systemKey)) assert.equal((await owner('PATCH', `/api/tasks/${t.id}`, { status: 'done', progress: 100 })).status, 200);
  const P = mk.body.project.id;
  assert.equal((await owner('POST', `/api/projects/${P}/closure-request`, { note: 'Done' })).status, 400, 'documents are needed');
  const done = await owner('POST', `/api/projects/${P}/closure-request`, { note: 'Done', ...closeDocs() });
  assert.equal(done.status, 201, JSON.stringify(done.body));
  assert.equal(done.body.closed, true);
  assert.equal((await owner('GET', `/api/projects/${P}`)).body.project.health, 'done', 'closed at once');
});

test('the PMO sends an escalation straight to the executives; others raise the next step', async () => {
  const mk = await owner('POST', '/api/projects', { name: 'Straight up', departmentId: ids.deptA, managerId: ids.pm, sponsor: 'Sponsor', startDate: sun, endDate: addDays(sun, 20), milestones: [{ name: 'Needs the CEO', date: addDays(sun, 4) }] });
  assert.equal(mk.status, 201, JSON.stringify(mk.body));
  const ms = mk.body.tasks.find((t: any) => t.name === 'Needs the CEO');
  await owner('PUT', '/api/ladder-roles', { ceo: ids.cowner });
  assert.equal((await pm('POST', `/api/tasks/${ms.id}/escalations`, { note: 'x', level: 6 })).status, 403, 'only the PMO skips steps');
  const up = await owner('POST', `/api/tasks/${ms.id}/escalations`, { note: 'Decided in the weekly meeting', level: 6 });
  assert.equal(up.status, 201, JSON.stringify(up.body));
  assert.equal(up.body.level, 6);
  assert.ok((await cowner('GET', '/api/my-actions')).body.some((a: any) => a.kind === 'escalation' && a.taskId === ms.id), 'the CEO is asked to act at once');
  assert.equal((await owner('POST', `/api/tasks/${ms.id}/escalations`, { level: 2 })).status, 400, 'not below what is already open');
});

test('steps with nobody assigned are skipped, and the escalation says so', async () => {
  // Not linked to the plan: no program or portfolio manager, so levels 2 and 3 have nobody.
  const mk = await owner('POST', '/api/projects', { name: 'No program', departmentId: ids.deptA, managerId: ids.pm, sponsor: 'Sponsor', startDate: sun, endDate: addDays(sun, 20), milestones: [{ name: 'Stuck', date: addDays(sun, 4) }] });
  assert.equal(mk.status, 201, JSON.stringify(mk.body));
  const ms = mk.body.tasks.find((t: any) => t.name === 'Stuck');
  const first = await owner('POST', `/api/tasks/${ms.id}/escalations`, { note: 'Late' });
  assert.equal(first.body.level, 1);
  assert.deepEqual(first.body.skipped, []);
  assert.equal((await owner('POST', `/api/tasks/${ms.id}/escalations`, { note: 'x', level: 2 })).status, 400, 'a step with nobody on it cannot be chosen');
  const second = await owner('POST', `/api/tasks/${ms.id}/escalations`, { note: 'Still late' });
  assert.equal(second.status, 201, JSON.stringify(second.body));
  assert.equal(second.body.level, 4, 'straight to the PMO');
  assert.deepEqual(second.body.skipped, [2, 3], 'the program and portfolio steps were skipped');
  const note = (await pm('GET', '/api/notifications')).body.find((n: any) => n.kind === 'escalation.raised' && n.taskId === ms.id && n.data.level === 4);
  assert.match(note?.data.note ?? '', /Skipped level 2 \(Program manager\), level 3 \(Portfolio manager\): nobody is assigned/);
});

test('a project waits for the projects it depends on: no progress, updates or baseline until they close', async () => {
  const mk = (name: string) => owner('POST', '/api/projects', { name, departmentId: ids.deptA, managerId: ids.pm, sponsor: 'Sponsor', startDate: sun, endDate: addDays(sun, 20), milestones: [{ name: `${name} step`, date: addDays(sun, 4) }] });
  const first = await mk('Goes first');
  const second = await mk('Waits');
  assert.equal(first.status, 201);
  const A = first.body.project.id;
  const B = second.body.project.id;
  assert.equal((await pm('PUT', `/api/projects/${B}/depends-on`, { ids: [A] })).status, 403, 'only the PMO links projects');
  assert.equal((await owner('PUT', `/api/projects/${B}/depends-on`, { ids: [B] })).status, 400, 'not on itself');
  const set = await owner('PUT', `/api/projects/${B}/depends-on`, { ids: [A] });
  assert.equal(set.status, 200, JSON.stringify(set.body));
  assert.equal(set.body.dependsOn[0].open, true);
  assert.equal((await owner('PUT', `/api/projects/${A}/depends-on`, { ids: [B] })).status, 400, 'no loop');
  const step = second.body.tasks.find((t: any) => t.name === 'Waits step');
  assert.equal((await pm('PATCH', `/api/tasks/${step.id}`, { status: 'in_progress', progress: 20 })).status, 409, 'progress waits');
  assert.equal((await pm('PATCH', `/api/tasks/${step.id}`, { name: 'Waits step, renamed' })).status, 200, 'the plan can be prepared');
  assert.equal((await pm('POST', `/api/projects/${B}/baseline`, {})).status, 409, 'the baseline waits');
  assert.ok((await pm('GET', '/api/projects')).body.find((p: any) => p.id === B).blockedBy.length === 1, 'shown as waiting');
  // A closes: B is free, its manager is told.
  for (const t of first.body.tasks.filter((x: any) => x.kind !== 'summary' && !x.systemKey)) await owner('PATCH', `/api/tasks/${t.id}`, { status: 'done', progress: 100 });
  assert.equal((await owner('POST', `/api/projects/${A}/closure-request`, { note: 'Done', ...closeDocs() })).status, 201);
  assert.equal((await pm('PATCH', `/api/tasks/${step.id}`, { status: 'in_progress', progress: 20 })).status, 200, 'free once it closed');
  assert.ok((await pm('GET', '/api/notifications')).body.some((n: any) => n.kind === 'project.unblocked' && n.projectId === B), 'the manager is told');
});

test('closure requests go to the PMO, not to owners and executives', async () => {
  const mk = await owner('POST', '/api/projects', { name: 'Close ask', departmentId: ids.deptA, managerId: ids.pm, sponsor: 'Sponsor', startDate: sun, endDate: addDays(sun, 10), milestones: [{ name: 'All of it', date: addDays(sun, 3) }] });
  for (const t of mk.body.tasks.filter((x: any) => x.kind !== 'summary' && !x.systemKey)) await owner('PATCH', `/api/tasks/${t.id}`, { status: 'done', progress: 100 });
  const P = mk.body.project.id;
  const asked = await pm('POST', `/api/projects/${P}/closure-request`, { note: 'Done', ...closeDocs() });
  assert.equal(asked.status, 201, JSON.stringify(asked.body));
  assert.ok((await owner('GET', '/api/my-actions')).body.some((a: any) => a.kind === 'closure' && a.projectId === P), 'the PMO is asked');
  assert.ok(!(await cowner('GET', '/api/my-actions')).body.some((a: any) => a.kind === 'closure'), 'not the owners');
  assert.ok(!(await cowner('GET', '/api/notifications')).body.some((n: any) => n.kind === 'closure.requested' && n.projectId === P), 'nor notified');
});

test('the org chart is the reference: editing a person there updates their account, and the other way round', async () => {
  const email = `sync.${Date.now()}@swishhh.net`;
  const u = await owner('POST', '/api/users', { email, name: 'Sync Short', roleId: 'member', departmentId: ids.deptA, sendEmail: false });
  assert.equal(u.status, 201, JSON.stringify(u.body));
  const s = await owner('POST', '/api/staff', { name: 'Sync Short', email, departmentId: ids.deptA });
  const ch = await owner('PATCH', `/api/staff/${s.body.id}`, { name: 'Sync Full Name', position: 'Analyst', departmentId: ids.deptB });
  assert.equal(ch.status, 200, JSON.stringify(ch.body));
  const acc = (await owner('GET', '/api/meta')).body.users.find((x: any) => x.email === email);
  assert.equal(acc.name, 'Sync Full Name');
  assert.equal(acc.title, 'Analyst');
  assert.equal(acc.departmentId, ids.deptB);
  assert.equal((await owner('PATCH', `/api/users/${u.body.id}`, { title: 'Senior Analyst' })).status, 200);
  assert.equal((await owner('GET', '/api/staff')).body.find((x: any) => x.id === s.body.id).position, 'Senior Analyst', 'copied back to the org chart');
});

test('@mentions: naming someone as @Full Name in a comment notifies them, linked to the milestone', async () => {
  const mk = await owner('POST', '/api/projects', { name: 'Mention project', departmentId: ids.deptA, managerId: ids.pm, sponsor: 'Sponsor', startDate: sun, endDate: addDays(sun, 20), milestones: [{ name: 'Mention step', date: addDays(sun, 5) }] });
  const ms = mk.body.tasks.find((t: any) => t.name === 'Mention step');
  const memberName = (await owner('GET', '/api/meta')).body.users.find((u: any) => u.id === ids.member).name;
  const r = await pm('PATCH', `/api/tasks/${ms.id}`, { status: 'in_progress', progress: 10, updateComment: `Started. @${memberName} please send the data.` });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  await new Promise((res) => setTimeout(res, 300));
  const n = (await member('GET', '/api/notifications')).body.find((x: any) => x.kind === 'mention' && x.taskId === ms.id);
  assert.ok(n, 'the person named is told');
  assert.match(n.data.excerpt, /please send the data/);
  assert.ok(!(await pm('GET', '/api/notifications')).body.some((x: any) => x.kind === 'mention' && x.taskId === ms.id), 'not the writer');
});

test('whoever is given something is told: a risk, a co-ownership, a meeting action; the work shows in the pop-up', async () => {
  const mk = await owner('POST', '/api/projects', { name: 'Assign tells', departmentId: ids.deptA, managerId: ids.pm, sponsor: 'Sponsor', startDate: sun, endDate: addDays(sun, 20), milestones: [{ name: 'Tell step', date: addDays(sun, 5) }] });
  const P = mk.body.project.id;
  const ms = mk.body.tasks.find((t: any) => t.name === 'Tell step');
  const memberName = (await owner('GET', '/api/meta')).body.users.find((u: any) => u.id === ids.member).name;
  assert.equal((await owner('POST', `/api/projects/${P}/risks`, { title: 'Data late', ownerId: ids.member })).status, 201);
  assert.equal((await owner('PATCH', `/api/tasks/${ms.id}`, { coOwners: memberName })).status, 200);
  const notes = (await member('GET', '/api/notifications')).body.filter((n: any) => n.projectId === P);
  assert.ok(notes.some((n: any) => n.kind === 'risk.assigned'), 'the risk owner is told');
  assert.ok(notes.some((n: any) => n.kind === 'task.coowner'), 'the co-owner is told');
  const acts = (await member('GET', '/api/my-actions')).body.filter((a: any) => a.kind === 'note' && a.projectId === P);
  assert.ok(acts.some((a: any) => a.noteKind === 'risk.assigned') && acts.some((a: any) => a.noteKind === 'task.coowner'), 'and both wait in the pop-up');
});

test('co-owners are added and removed one at a time, on the saved list: a second never drops the first', async () => {
  const mk = await owner('POST', '/api/projects', { name: 'Co-owner list', departmentId: ids.deptA, managerId: ids.pm, sponsor: 'Sponsor', startDate: sun, endDate: addDays(sun, 20), milestones: [{ name: 'Co step', date: addDays(sun, 5) }] });
  const ms = mk.body.tasks.find((t: any) => t.name === 'Co step');
  const users = (await owner('GET', '/api/meta')).body.users;
  const [a, b2] = [users.find((u: any) => u.id === ids.member).name, users.find((u: any) => u.id === ids.head).name];
  const co = async () => (await owner('GET', `/api/projects/${mk.body.project.id}`)).body.tasks.find((t: any) => t.id === ms.id).coOwners;
  assert.equal((await pm('PATCH', `/api/tasks/${ms.id}`, { addCoOwner: a })).status, 200);
  // Both at once, as two screens would: each name is added to what is saved.
  await Promise.all([pm('PATCH', `/api/tasks/${ms.id}`, { addCoOwner: b2 }), pm('PATCH', `/api/tasks/${ms.id}`, { addCoOwner: a })]);
  assert.equal(await co(), `${a}, ${b2}`);
  assert.equal((await pm('PATCH', `/api/tasks/${ms.id}`, { removeCoOwner: a })).status, 200);
  assert.equal(await co(), b2);
  await pm('PATCH', `/api/tasks/${ms.id}`, { removeCoOwner: b2 });
  assert.equal(await co(), null);
});

test('the AI project manager reminds owners on a switched-on project, once per step; insights are for the PMO', async () => {
  const due = addDays(sun, 4);
  const mk = await owner('POST', '/api/projects', { name: 'AI follows', departmentId: ids.deptA, managerId: ids.pm, sponsor: 'Sponsor', startDate: sun, endDate: addDays(sun, 20), milestones: [{ name: 'AI step', date: due }] });
  const P = mk.body.project.id;
  const ms = mk.body.tasks.find((t: any) => t.name === 'AI step');
  await owner('PATCH', `/api/tasks/${ms.id}`, { assigneeId: ids.member });
  assert.equal((await member('PUT', `/api/projects/${P}/ai-pm`, { enabled: true })).status, 403, 'not a team member');
  assert.equal((await pm('PUT', `/api/projects/${P}/ai-pm`, { enabled: true })).status, 200, 'its manager switches it on');
  const r1 = (await owner('POST', '/api/ai-pm/run', { today: due })).body;
  assert.ok(r1.reminders >= 1, JSON.stringify(r1));
  const told = (await member('GET', '/api/notifications')).body.filter((n: any) => n.kind === 'ai.reminder' && n.taskId === ms.id);
  assert.equal(told.length, 1, 'the owner is reminded on the day');
  await owner('POST', '/api/ai-pm/run', { today: due });
  assert.equal((await member('GET', '/api/notifications')).body.filter((n: any) => n.kind === 'ai.reminder' && n.taskId === ms.id).length, 1, 'not twice for the same step');
  assert.ok((await pm('GET', `/api/projects/${P}/ai-pm`)).body.some((e: any) => e.action === 'reminder'), 'logged on the project');
  assert.equal((await pm('GET', '/api/insights')).status, 403, 'insights are for the PMO');
  assert.ok(Array.isArray((await owner('GET', '/api/insights')).body));
  const mine = (await member('GET', '/api/insights/me')).body;
  assert.ok(['strong', 'on_track', 'attention', 'not_enough'].includes(mine.label) && !('score' in mine), 'a person sees only their label and tip');
});

test('the guided tour opens until the person finishes or skips it', async () => {
  assert.equal((await member('GET', '/api/meta')).body.me.tourDone, false);
  assert.equal((await member('POST', '/api/me/tour-done', {})).status, 200);
  assert.equal((await member('GET', '/api/meta')).body.me.tourDone, true);
});

test('page tours: each is remembered once finished, and the role tour separately', async () => {
  assert.deepEqual((await member('GET', '/api/meta')).body.me.toursSeen, []);
  await member('POST', '/api/me/tour-done', { page: 'mywork' });
  await member('POST', '/api/me/tour-done', { page: 'mywork' });
  await member('POST', '/api/me/tour-done', { page: 'Not a page!' });
  const me = (await member('GET', '/api/meta')).body.me;
  assert.deepEqual(me.toursSeen, ['mywork'], 'once, and only a real page name');
});

test('each sign-in has its own opaque marker, so the pop-up opens once per sign-in', async () => {
  const s = (await member('GET', '/api/meta')).body.session;
  assert.match(s, /^[0-9a-f]{16}$/);
  assert.equal((await member('GET', '/api/meta')).body.session, s, 'the same sign-in keeps it');
  assert.notEqual((await owner('GET', '/api/meta')).body.session, s, 'another sign-in has another');
});

test('a department head also sees, in the plan, the plan projects of the projects they run in other departments', async () => {
  const plan = (await owner('GET', '/api/transformation')).body;
  const free = plan.flatMap((c: any) => c.dimensions).flatMap((d: any) => d.initiatives).find((i: any) => i.projectIds.length === 0);
  const made = await owner('POST', '/api/projects', { name: 'Run by the head, elsewhere', initiativeId: free.id, departmentId: ids.deptB, managerId: ids.head, startDate: sun, endDate: addDays(sun, 30) });
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const seen = (await head('GET', '/api/transformation')).body.flatMap((c: any) => c.dimensions).flatMap((d: any) => d.initiatives).map((i: any) => i.id);
  assert.ok(seen.includes(free.id), 'the plan project of the project they run');
});

test('an unused department can be deleted; one with projects or people says what to move first', async () => {
  const made = await owner('POST', '/api/departments', { name: 'Cost Control Audit Test', code: 'CCAT' });
  assert.equal(made.status, 201, JSON.stringify(made.body));
  assert.equal((await member('DELETE', `/api/departments/${made.body.id}`)).status, 403, 'only those who manage accounts');
  const used = (await owner('GET', '/api/meta')).body.departments[0];
  const refused = await owner('DELETE', `/api/departments/${used.id}`);
  assert.equal(refused.status, 409);
  assert.match(refused.body.error, /Move them to another department first/);
  assert.equal((await owner('DELETE', `/api/departments/${made.body.id}`)).status, 200);
  assert.ok(!(await owner('GET', '/api/meta')).body.departments.some((d: any) => d.id === made.body.id), 'gone');
});

// ---- Roles: a company role (one) and system roles (several), apart ------------------------------------------

const twoHats = client();
test('a person holds one company role and several system roles: both show, and they may do what all allow together', async () => {
  const meta = (await owner('GET', '/api/meta')).body;
  const kind = (id: string) => meta.roles.find((r: any) => r.id === id)?.kind;
  assert.equal(kind('dept_head'), 'company');
  assert.equal(kind('company_owner'), 'company');
  assert.equal(kind('executive'), 'company');
  assert.equal(kind('admin'), 'system');
  assert.equal(kind('pm'), 'system');
  assert.equal(kind('program_manager'), 'system', 'program manager is a system role of its own');
  assert.equal(kind('member'), 'company', 'team member is a position in the company, chosen under Company role');
  // Accounts from before the two fields: the one role they had is where it belongs.
  const before = (id: number) => meta.users.find((u: any) => u.id === id);
  assert.equal(before(ids.head).companyRoleId, 'dept_head');
  assert.deepEqual(before(ids.head).roleIds, []);
  assert.equal(before(ids.pm).companyRoleId, null);
  assert.deepEqual(before(ids.pm).roleIds, ['pm']);
  assert.ok(meta.users.find((u: any) => u.owner).roleIds.includes('admin'), 'the owner always holds PMO admin');

  // A department head who is also a project manager: one company role, two system roles. No department here, so
  // nothing about who heads which department changes.
  const email = 'twohats.test@swishhh.net';
  const made = await owner('POST', '/api/users', { email, name: 'Alia Twohats', companyRoleId: 'dept_head', roleIds: ['pm', 'program_manager'] });
  assert.equal(made.status, 201, JSON.stringify(made.body));
  assert.equal(made.body.companyRoleId, 'dept_head');
  assert.deepEqual([...made.body.roleIds].sort(), ['pm', 'program_manager']);
  ids.twoHats = made.body.id;
  await activate(twoHats, tokenOf(email));
  // In the list of people they are under both: neither role hides the other.
  const listed = (await owner('GET', '/api/meta')).body.users.find((u: any) => u.id === ids.twoHats);
  assert.equal(listed.companyRoleId, 'dept_head');
  assert.ok(listed.roleIds.includes('pm') && listed.roleIds.includes('program_manager'));
  // What they may do is what all their roles allow together.
  const mine = (await twoHats('GET', '/api/meta')).body;
  assert.equal(mine.me.companyRoleId, 'dept_head');
  assert.ok(mine.permissions.includes('projects.create'), 'from the company role (department head)');
  assert.ok(mine.permissions.includes('projects.start_plan'), 'from the system role (project manager)');

  // Each role in the field of its kind, and never nobody's role at all.
  const url = `/api/users/${ids.twoHats}`;
  assert.equal((await owner('PATCH', url, { roleIds: ['dept_head'] })).status, 400, 'a company role is not ticked among the system roles');
  assert.equal((await owner('PATCH', url, { roleIds: ['pm', 'member'] })).status, 400, 'nor is team member: it is a company role');
  assert.equal((await owner('PATCH', url, { companyRoleId: 'pm' })).status, 400, 'a system role is not a company role');
  assert.equal((await owner('PATCH', url, { roleIds: ['no-such-role'] })).status, 400);
  assert.equal((await owner('PATCH', url, { companyRoleId: null, roleIds: [] })).status, 400, 'someone with no role could do nothing');
  assert.equal((await owner('POST', '/api/users', { email: 'norole.test@swishhh.net', name: 'No Role', companyRoleId: null, roleIds: [] })).status, 400);

  // Changing one field leaves the other as it was.
  const noCompany = await owner('PATCH', url, { companyRoleId: null });
  assert.equal(noCompany.status, 200, JSON.stringify(noCompany.body));
  assert.equal(noCompany.body.companyRoleId, null);
  assert.deepEqual([...noCompany.body.roleIds].sort(), ['pm', 'program_manager']);
  const less = (await twoHats('GET', '/api/meta')).body.permissions;
  assert.equal(less.includes('projects.create'), false, 'gone with the company role');
  assert.ok(less.includes('projects.start_plan'), 'the system roles are untouched');
  const back = await owner('PATCH', url, { companyRoleId: 'dept_head', roleIds: ['pm'] });
  assert.equal(back.status, 200, JSON.stringify(back.body));
  assert.equal(back.body.companyRoleId, 'dept_head');
  assert.deepEqual(back.body.roleIds, ['pm']);
  // Nobody changes their own roles, and only those who manage accounts change anyone's.
  const selfAdmin = client();
  const selfEmail = 'own.roles.test@swishhh.net';
  const selfMade = await owner('POST', '/api/users', { email: selfEmail, name: 'Paula Ownroles', roleIds: ['admin'] });
  assert.equal(selfMade.status, 201, JSON.stringify(selfMade.body));
  await activate(selfAdmin, tokenOf(selfEmail));
  assert.equal((await selfAdmin('PATCH', `/api/users/${selfMade.body.id}`, { roleIds: ['admin', 'pm'] })).status, 400, 'not your own roles');
  assert.equal((await selfAdmin('PATCH', `/api/users/${selfMade.body.id}`, { companyRoleId: 'executive' })).status, 400, 'nor your own company role');
  assert.equal((await selfAdmin('PATCH', `/api/users/${selfMade.body.id}`, { title: 'PMO' })).status, 200, 'the rest of your own account is yours');
  assert.equal((await twoHats('PATCH', url, { roleIds: ['admin'] })).status, 403);
  // The owner apart: nobody else may change the owner, so the owner sets their own position and further roles.
  // PMO admin stays theirs whatever they send.
  const me = (await owner('GET', '/api/meta')).body.me;
  assert.equal((await selfAdmin('PATCH', `/api/users/${me.id}`, { companyRoleId: 'executive' })).status, 403, 'only the owner changes the owner');
  const mine2 = await owner('PATCH', `/api/users/${me.id}`, { companyRoleId: 'executive', roleIds: [...me.roleIds, 'pm'] });
  assert.equal(mine2.status, 200, JSON.stringify(mine2.body));
  assert.equal(mine2.body.companyRoleId, 'executive', 'the owner has a position in the company too');
  assert.deepEqual([...mine2.body.roleIds].sort(), [...new Set([...me.roleIds, 'pm'])].sort());
  assert.equal((await owner('PATCH', `/api/users/${me.id}`, { roleIds: ['pm'] })).status, 400, 'and the owner always keeps PMO admin');
  const asBefore = await owner('PATCH', `/api/users/${me.id}`, { companyRoleId: me.companyRoleId, roleIds: me.roleIds });
  assert.equal(asBefore.status, 200, JSON.stringify(asBefore.body));
  assert.equal(asBefore.body.companyRoleId, me.companyRoleId);
  assert.deepEqual([...asBefore.body.roleIds].sort(), [...me.roleIds].sort());
});

test('a role is a company role or a system role; changing its kind moves the people on it and loses nothing', async () => {
  const made = await owner('POST', '/api/roles', { name: 'Chairman Test', nameAr: 'رئيس مجلس الإدارة', kind: 'company', permissions: ['projects.view_all', 'report.view'] });
  assert.equal(made.status, 201, JSON.stringify(made.body));
  assert.equal(made.body.kind, 'company');
  const rid = made.body.id;
  assert.equal((await owner('POST', '/api/roles', { name: 'Neither', kind: 'other', permissions: [] })).status, 400);
  const plain = await owner('POST', '/api/roles', { name: 'Plain Test Role', permissions: [] });
  assert.equal(plain.body.kind, 'system', 'a system role unless said otherwise');
  assert.equal((await owner('DELETE', `/api/roles/${plain.body.id}`)).status, 200);

  // Given as a company role (in place of team member, the one they had), beside a system role.
  const url = `/api/users/${ids.outsider}`;
  const was = (await owner('GET', '/api/meta')).body.users.find((x: any) => x.id === ids.outsider);
  assert.deepEqual([was.companyRoleId, was.roleIds], ['member', []]);
  const set = await owner('PATCH', url, { companyRoleId: rid, roleIds: ['pm'] });
  assert.equal(set.status, 200, JSON.stringify(set.body));
  assert.equal(set.body.companyRoleId, rid);
  assert.deepEqual(set.body.roleIds, ['pm']);
  assert.ok((await outsider('GET', '/api/meta')).body.permissions.includes('projects.view_all'), 'the company role counts');
  const find = async () => (await owner('GET', '/api/meta')).body.users.find((u: any) => u.id === ids.outsider);

  // Made a system role, it moves among their system roles.
  const toSystem = await owner('PATCH', `/api/roles/${rid}`, { kind: 'system' });
  assert.equal(toSystem.status, 200, JSON.stringify(toSystem.body));
  assert.equal(toSystem.body.kind, 'system');
  let u = await find();
  assert.equal(u.companyRoleId, null);
  assert.deepEqual([...u.roleIds].sort(), ['pm', rid].sort());
  assert.ok((await outsider('GET', '/api/meta')).body.permissions.includes('projects.view_all'), 'nothing is lost');

  // Back to a company role: refused while one of its people already has another company role.
  assert.equal((await owner('PATCH', url, { companyRoleId: 'executive' })).status, 200);
  const clash = await owner('PATCH', `/api/roles/${rid}`, { kind: 'company' });
  assert.equal(clash.status, 400, JSON.stringify(clash.body));
  assert.equal((await owner('PATCH', url, { companyRoleId: null })).status, 200);
  assert.equal((await owner('PATCH', `/api/roles/${rid}`, { kind: 'company' })).status, 200);
  u = await find();
  assert.equal(u.companyRoleId, rid);
  assert.deepEqual(u.roleIds, ['pm']);
  assert.equal((await owner('PATCH', '/api/roles/admin', { kind: 'company' })).status, 400, 'PMO admin stays as it is');

  // A role someone holds is not deleted, whichever field it is in.
  assert.equal((await owner('DELETE', `/api/roles/${rid}`)).status, 400);
  assert.equal((await owner('PATCH', url, { companyRoleId: null })).status, 200);
  assert.equal((await owner('DELETE', `/api/roles/${rid}`)).status, 200);
  assert.deepEqual((await find()).roleIds, ['pm']);
  // As they were: a team member and nothing else.
  const back = await owner('PATCH', url, { companyRoleId: 'member', roleIds: [] });
  assert.equal(back.status, 200, JSON.stringify(back.body));
  assert.deepEqual([back.body.companyRoleId, back.body.roleIds], ['member', []]);
});

test('on a project a person holds one role or several, whatever their role in the company, and everyone added sees it', async () => {
  const mk = await owner('POST', '/api/projects', { name: 'Roles on a project', departmentId: ids.deptA, managerId: ids.pm, startDate: sun, endDate: addDays(sun, 30) });
  assert.equal(mk.status, 201, JSON.stringify(mk.body));
  const pid = mk.body.project.id;
  const put = (members: object[]) => pm('PUT', `/api/projects/${pid}/members`, { members: [{ userId: ids.pm, role: 'Project manager' }, ...members] });
  const roleOf = (r: any, uid: number) => r.body.members.find((m: any) => m.userId === uid)?.role;

  // The project manager says what each person is on this project. Nothing said: a team member.
  const team = await put([{ userId: ids.member, role: 'Task assignee' }, { userId: ids.outsider, role: 'FYI' }, { userId: ids.twoHats }]);
  assert.equal(team.status, 200, JSON.stringify(team.body));
  assert.equal(roleOf(team, ids.pm), 'Project manager');
  assert.equal(roleOf(team, ids.member), 'Task assignee');
  assert.equal(roleOf(team, ids.outsider), 'FYI');
  assert.equal(roleOf(team, ids.twoHats), 'Team member', 'a department head in the company, a team member here');
  const stored = async (project: number, uid: number) => (await testRun(`SELECT role FROM project_members WHERE project_id = ${project} AND user_id = ${uid}`))[0].role;
  assert.equal(await stored(pid, ids.member), 'Member', 'a task assignee is written as before, so an older version reads the team the same way');
  assert.equal(await stored(pid, ids.outsider), 'FYI');
  assert.equal((await put([{ userId: ids.member, role: 'Project owner' }])).status, 400, 'not a role of the list');
  assert.equal((await put([{ userId: ids.member, role: 'Project manager' }])).status, 400, 'only the one who runs it is its project manager');
  assert.equal(roleOf(await put([{ userId: ids.member, role: 'Member' }, { userId: ids.outsider, role: 'FYI' }, { userId: ids.twoHats, role: 'Team member' }]), ids.member), 'Task assignee', 'the name it had before');

  // FYI: sees the project, changes nothing in it.
  assert.equal((await outsider('GET', `/api/projects/${pid}`)).status, 200, 'added for information: they see it');
  assert.equal((await outsider('POST', `/api/projects/${pid}/risks`, { title: 'Not mine to raise' })).status, 403, 'and change nothing');
  // A team member takes part.
  assert.equal((await twoHats('GET', `/api/projects/${pid}`)).status, 200);
  assert.equal((await twoHats('POST', `/api/projects/${pid}/risks`, { title: 'Raised by the team' })).status, 201);
  // A task owner sees it from the day they are added, and works on it once a task is theirs.
  assert.equal((await member('GET', `/api/projects/${pid}`)).status, 200, 'everyone added to a project sees it');
  assert.equal((await member('POST', `/api/projects/${pid}/risks`, { title: 'Nothing is mine yet' })).status, 403);
  const task = await pm('POST', `/api/projects/${pid}/tasks`, { kind: 'milestone', name: 'Given to the assignee', startDate: addDays(sun, 7), assigneeId: ids.member });
  assert.equal(task.status, 201, JSON.stringify(task.body));
  assert.equal((await member('GET', `/api/projects/${pid}`)).status, 200, 'and when a task is theirs');

  // The five roles, one or several for a person. What they let the person do is what the team column holds.
  const rolesOf = (r: any, uid: number) => r.body.members.find((m: any) => m.userId === uid)?.roles;
  assert.deepEqual(rolesOf(team, ids.pm), [], 'the project manager is the project manager');
  assert.deepEqual([rolesOf(team, ids.member), rolesOf(team, ids.outsider), rolesOf(team, ids.twoHats)], [['Task owner'], ['Stakeholder'], ['Team member']], 'the older names read as roles');
  const many = await put([
    { userId: ids.member, roles: ['Task owner', 'Team member'] },
    { userId: ids.outsider, roles: ['Stakeholder'] },
    { userId: ids.twoHats, roles: ['Reviewer', 'Subject matter expert', 'Stakeholder'] },
  ]);
  assert.equal(many.status, 200, JSON.stringify(many.body));
  assert.deepEqual(rolesOf(many, ids.member), ['Team member', 'Task owner'], 'a team member who also owns tasks, in the order of the list');
  assert.deepEqual(rolesOf(many, ids.outsider), ['Stakeholder']);
  assert.deepEqual(rolesOf(many, ids.twoHats), ['Subject matter expert', 'Stakeholder', 'Reviewer']);
  assert.deepEqual([roleOf(many, ids.member), roleOf(many, ids.outsider), roleOf(many, ids.twoHats)], ['Team member', 'FYI', 'Team member']);
  assert.deepEqual([await stored(pid, ids.member), await stored(pid, ids.outsider), await stored(pid, ids.twoHats)], ['Team member', 'FYI', 'Team member']);
  assert.deepEqual(rolesOf(await pm('GET', `/api/projects/${pid}`), ids.twoHats), ['Subject matter expert', 'Stakeholder', 'Reviewer'], 'kept');
  assert.equal((await put([{ userId: ids.member, roles: [] }])).status, 400, 'a role is given to everyone added');
  assert.equal((await put([{ userId: ids.member, roles: ['Team member', 'Boss'] }])).status, 400, 'not a role of the list');
  assert.equal((await outsider('GET', `/api/projects/${pid}`)).status, 200, 'for information: sees it');
  assert.equal((await outsider('POST', `/api/projects/${pid}/risks`, { title: 'Still not mine to raise' })).status, 403);
  // Someone given a task without being on the team joins it as a task assignee.
  const fresh = await owner('POST', '/api/projects', { name: 'Roles on a project 2', departmentId: ids.deptA, managerId: ids.pm, startDate: sun, endDate: addDays(sun, 30) });
  assert.equal(fresh.status, 201, JSON.stringify(fresh.body));
  const given = await pm('POST', `/api/projects/${fresh.body.project.id}/tasks`, { kind: 'milestone', name: 'One task', startDate: addDays(sun, 7), assigneeId: ids.member });
  assert.equal(given.status, 201, JSON.stringify(given.body));
  assert.equal(given.body.members.find((m: any) => m.userId === ids.member)?.role, 'Task assignee', 'the answer says who is on the team now');
  const after = await pm('GET', `/api/projects/${fresh.body.project.id}`);
  assert.equal(after.body.members.find((m: any) => m.userId === ids.member)?.role, 'Task assignee');
  assert.equal(await stored(fresh.body.project.id, ids.member), 'Member');
});

test('two roles lose nothing: a head who is also a project manager starts a plan project, and a former manager stays on the team', async () => {
  const email = 'both.test@swishhh.net';
  const made = await owner('POST', '/api/users', { email, name: 'Both Roles', companyRoleId: 'dept_head', roleIds: ['pm'] });
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const both = client();
  await activate(both, tokenOf(email));
  const wasHead = (await owner('GET', '/api/meta')).body.departments.find((d: any) => d.id === ids.deptB).headUserId;
  assert.equal((await owner('PATCH', `/api/departments/${ids.deptB}`, { headUserId: made.body.id })).status, 200);
  const free = (await both('GET', '/api/transformation/open')).body[0];
  assert.ok(free, 'a plan project not started yet is offered');
  // No project of theirs sits under it, so their department head role alone does not reach it: the project manager
  // role does, and they run it.
  const r = await accepted(await both('POST', '/api/projects', { name: free.name, initiativeId: free.id, departmentId: ids.deptB, sponsor: 'Sponsor', startDate: sun, endDate: addDays(sun, 30) }));
  assert.equal(r.status, 201, JSON.stringify(r.body));
  assert.equal(r.body.project.managerId, made.body.id);
  assert.equal(r.body.project.initiativeId, free.id);

  // Another project manager takes over: the former one stays as a team member, and the team still saves.
  const pid = r.body.project.id;
  const moved = await owner('PATCH', `/api/projects/${pid}`, { managerId: ids.pm });
  assert.equal(moved.status, 200, JSON.stringify(moved.body));
  const team = (await owner('GET', `/api/projects/${pid}`)).body.members;
  assert.equal(team.find((m: any) => m.userId === made.body.id)?.role, 'Team member');
  assert.equal(team.find((m: any) => m.userId === ids.pm)?.role, 'Project manager');
  const again = await pm('PUT', `/api/projects/${pid}/members`, { members: team });
  assert.equal(again.status, 200, JSON.stringify(again.body));
  assert.equal((await owner('PATCH', `/api/departments/${ids.deptB}`, { headUserId: wasHead })).status, 200);
});

test('what an older version of the application wrote is taken up at the next start, and nothing else moves', async () => {
  const add = async (email: string, roles: object) => {
    const r = await owner('POST', '/api/users', { email, name: email.split('@')[0], departmentId: ids.deptA, ...roles });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    return r.body.id as number;
  };
  const demoted = await add('older.demoted@swishhh.net', { roleIds: ['admin', 'pm'] });
  const moved = await add('older.moved@swishhh.net', { companyRoleId: 'executive', roleIds: ['pm'] });
  await add('older.kept@swishhh.net', { companyRoleId: 'executive', roleIds: ['pm', 'program_manager'] });
  // The version before knows one role per person, users.role_id: it takes PMO admin from one, gives another a
  // different role, and adds an account.
  await testRun(`UPDATE users SET role_id = N'pm' WHERE id = ${demoted};
    UPDATE users SET role_id = N'member' WHERE id = ${moved};
    INSERT INTO users (email, name, role_id, must_set_password) VALUES (N'older.added@swishhh.net', N'Added By An Older Version', N'dept_head', 1)`);
  const snapshot = () =>
    testRun(`SELECT u.email, u.role_id, u.company_role_id,
        (SELECT STRING_AGG(CAST(x.role_id AS NVARCHAR(MAX)), ',') WITHIN GROUP (ORDER BY x.role_id) FROM user_roles x WHERE x.user_id = u.id) AS roles
      FROM users u ORDER BY u.id`);
  const theirs = ['older.demoted@swishhh.net', 'older.moved@swishhh.net', 'older.added@swishhh.net'];
  const before = await snapshot();

  const out = await startAgain();
  assert.match(out, /Roles: 3 account/, 'the three, and no account this version wrote itself');

  const now = await snapshot();
  const roles = (email: string) => {
    const r = now.find((u) => u.email === email);
    return [r.company_role_id, r.roles, r.role_id];
  };
  assert.deepEqual(roles('older.demoted@swishhh.net'), [null, 'pm', 'pm'], 'the PMO admin who was demoted is no longer one');
  assert.deepEqual(roles('older.moved@swishhh.net'), ['member', null, 'member'], 'team member is a company role: it is their position now');
  assert.deepEqual(roles('older.added@swishhh.net'), ['dept_head', null, 'dept_head']);
  const others = (list: any[]) => list.filter((u) => !theirs.includes(u.email));
  assert.deepEqual(others(now), others(before), 'everyone else keeps every role');
  const added = (await owner('GET', '/api/meta')).body.users.find((u: any) => u.email === 'older.added@swishhh.net');
  assert.equal(added.companyRoleId, 'dept_head');
  // An older version deletes an account with a trigger that does not know user_roles: the key takes the roles along.
  assert.equal((await testRun(`SELECT delete_referential_action_desc AS a FROM sys.foreign_keys WHERE name = N'fk_user_roles_user'`))[0].a, 'CASCADE');
});

test('team member becomes a company role once, at the first start after the change, and its people move with it', async () => {
  // As on a system from before: Team member is a system role, ticked beside whatever else a person holds.
  assert.equal((await owner('PATCH', '/api/roles/member', { kind: 'system' })).status, 200);
  const add = async (email: string, roles: object) => {
    const r = await owner('POST', '/api/users', { email, name: email.split('@')[0], departmentId: ids.deptA, ...roles });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    return r.body.id as number;
  };
  await add('tm.plain@swishhh.net', { roleIds: ['member'] });
  await add('tm.manager@swishhh.net', { roleIds: ['member', 'pm'] });
  await add('tm.admin@swishhh.net', { roleIds: ['admin', 'member'] });
  await add('tm.executive@swishhh.net', { companyRoleId: 'executive', roleIds: ['member', 'pm'] });
  await testRun(`DELETE FROM schema_flags WHERE name = N'member-company-1'`);
  const snapshot = () =>
    testRun(`SELECT u.email, u.role_id, u.company_role_id,
        (SELECT STRING_AGG(CAST(x.role_id AS NVARCHAR(MAX)), ',') WITHIN GROUP (ORDER BY x.role_id) FROM user_roles x WHERE x.user_id = u.id) AS roles
      FROM users u ORDER BY u.id`);
  const before = await snapshot();
  const holders = before.filter((u) => String(u.roles ?? '').split(',').includes('member'));
  assert.ok(holders.length > 4, 'the accounts of the other tests hold it too');

  const out = await startAgain();
  assert.match(out, new RegExp(`Team member is now a company role: ${holders.length - 1} account\\(s\\) hold it as their company role; 1 already had a company role, kept it and no longer hold Team member \\(tm\\.executive\\)`));
  assert.doesNotMatch(out, /Roles: \d+ account/, 'and the start leaves them as it put them');

  const now = await snapshot();
  const roles = (email: string) => {
    const r = now.find((u) => u.email === email);
    return [r.company_role_id, r.roles, r.role_id];
  };
  assert.deepEqual(roles('tm.plain@swishhh.net'), ['member', null, 'member']);
  assert.deepEqual(roles('tm.manager@swishhh.net'), ['member', 'pm', 'member'], 'the other system roles stay');
  assert.deepEqual(roles('tm.admin@swishhh.net'), ['member', 'admin', 'admin']);
  assert.deepEqual(roles('tm.executive@swishhh.net'), ['executive', 'pm', 'executive'], 'one position per person: the one they had stays');
  assert.ok(now.every((u) => !String(u.roles ?? '').split(',').includes('member')), 'nobody holds it as a system role any more');
  const untouched = (list: any[]) => list.filter((u) => !holders.some((h) => h.email === u.email));
  assert.deepEqual(untouched(now), untouched(before), 'everyone else keeps every role');
  const meta = (await owner('GET', '/api/meta')).body;
  assert.equal(meta.roles.find((r: any) => r.id === 'member').kind, 'company');
  const plain = meta.users.find((u: any) => u.email === 'tm.plain@swishhh.net');
  assert.deepEqual([plain.companyRoleId, plain.roleIds], ['member', []]);
  assert.deepEqual((await testRun(`SELECT permissions FROM roles WHERE id = N'member'`))[0].permissions, '["projects.edit_own"]', 'what the role allows is as it was');

  // Done once: if the PMO makes it a system role again afterwards, the next start leaves that alone.
  assert.equal((await owner('PATCH', '/api/roles/member', { kind: 'system' })).status, 200);
  const later = await startAgain();
  assert.doesNotMatch(later, /Team member is now a company role/);
  assert.equal((await testRun(`SELECT kind FROM roles WHERE id = N'member'`))[0].kind, 'system');
  assert.equal((await owner('PATCH', '/api/roles/member', { kind: 'company' })).status, 200);
  assert.deepEqual(await snapshot(), now, 'and back as it was');
});

// ---- Photos -----------------------------------------------------------------------------------------

// ---- The work plan, secret projects, the two targets, closure sign-off ---------------------------------

test('a new project states its work plan: one task at least, dated inside the project and given to someone who can take it', async () => {
  const base = { name: 'Planned from the start', departmentId: ids.deptA, managerId: ids.pm, startDate: sun, endDate: addDays(sun, 30) };
  const none = await owner('POST', '/api/projects', { ...base, tasks: [] });
  assert.equal(none.status, 400);
  assert.match(none.body.error, /Work plan: add at least one task/);
  const late = await owner('POST', '/api/projects', { ...base, tasks: [{ name: 'Too late', startDate: addDays(sun, 29), endDate: addDays(sun, 40) }] });
  assert.equal(late.status, 400);
  assert.match(late.body.error, /outside the project dates/);

  const made = await owner('POST', '/api/projects', {
    ...base,
    noMilestones: true,
    milestones: [{ name: 'Start', date: sun }, { name: 'Handover', date: addDays(sun, 20) }],
    tasks: [
      { name: 'Build', startDate: addDays(sun, 6), endDate: addDays(sun, 12), assigneeId: ids.member },
      { name: 'Design', startDate: sun, endDate: addDays(sun, 4) },
    ],
  });
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const plan = made.body.tasks;
  const build = plan.find((x: any) => x.name === 'Build');
  assert.deepEqual([build.kind, build.assigneeId, build.startDate, build.endDate], ['task', ids.member, addDays(sun, 6), addDays(sun, 12)]);
  assert.equal(plan.find((x: any) => x.id === build.parentId).kind, 'summary', 'a task sits in the phase its start falls in');
  assert.deepEqual(plan.filter((x: any) => x.kind !== 'summary' && !x.systemKey).map((x: any) => x.name), ['Start', 'Design', 'Build', 'Handover'], 'the plan reads in the order of its dates');
  assert.ok(made.body.members.some((m: any) => m.userId === ids.member), 'whoever is given a task joins the team');
  assert.equal((await member('GET', `/api/projects/${made.body.project.id}`)).status, 200, 'and sees the project');

  // Anyone can be named in the work plan. Someone of another department is asked of their department head when the
  // project is created (the PMO, where it has no head yet): the task waits with nobody on it until that is decided.
  const far = await owner('POST', '/api/departments', { name: 'Away Department', code: 'AWY' });
  assert.equal(far.status, 201, JSON.stringify(far.body));
  const away = await owner('POST', '/api/users', { email: 'away.test@swishhh.net', name: 'Aya Away', roleId: 'member', departmentId: far.body.id });
  assert.equal(away.status, 201, JSON.stringify(away.body));
  const heardBefore = (await owner('GET', '/api/notifications')).body.filter((n: any) => n.kind === 'owner.requested').length;
  const cross = await accepted(await head('POST', '/api/projects', {
    ...base, name: 'Across departments', managerId: undefined,
    tasks: [
      { name: 'Theirs once approved', startDate: sun, endDate: sun, assigneeId: away.body.id },
      { name: 'Also theirs', startDate: addDays(sun, 1), endDate: addDays(sun, 1), assigneeId: away.body.id },
      { name: 'Mine at once', startDate: sun, endDate: sun, assigneeId: ids.head },
    ],
  }));
  assert.equal(cross.status, 201, JSON.stringify(cross.body));
  const crossId = cross.body.project.id;
  const crossTask = (n: string) => cross.body.tasks.find((x: any) => x.name === n);
  assert.equal(crossTask('Theirs once approved').assigneeId, null, 'nobody is on it until their head approves');
  assert.equal(crossTask('Mine at once').assigneeId, ids.head, 'the project\'s own people are given theirs at once');
  assert.ok(!cross.body.members.some((m: any) => m.userId === away.body.id), 'and they are not on the team yet');
  const waiting = (await head('GET', `/api/projects/${crossId}/owner-requests`)).body;
  assert.deepEqual(
    waiting.map((r: any) => [r.taskName, r.kind, r.userId, r.departmentId, r.status]).sort(),
    [['Also theirs', 'person', away.body.id, far.body.id, 'pending'], ['Theirs once approved', 'person', away.body.id, far.body.id, 'pending']],
  );
  const heard = (await owner('GET', '/api/notifications')).body.filter((n: any) => n.kind === 'owner.requested');
  assert.equal(heard.length, heardBefore + 1, 'whoever decides hears once for the project, not once a task');
  const first = waiting.find((r: any) => r.taskName === 'Theirs once approved');
  assert.ok((await owner('GET', '/api/owner-requests/inbox')).body.some((r: any) => r.id === first.id), 'no head yet: the PMO decides');
  assert.equal((await head('POST', `/api/owner-requests/${first.id}/decide`, { decision: 'approve' })).status, 403, 'not the one who asked');
  assert.equal((await owner('POST', `/api/owner-requests/${first.id}/decide`, { decision: 'approve' })).status, 200);
  const after = (await owner('GET', `/api/projects/${crossId}`)).body;
  assert.equal(after.tasks.find((x: any) => x.name === 'Theirs once approved').assigneeId, away.body.id, 'approved: the task is theirs');
  assert.equal(after.tasks.find((x: any) => x.name === 'Also theirs').assigneeId, null, 'the other one still waits');
  assert.ok(after.members.some((m: any) => m.userId === away.body.id), 'and they join the team');

  // The head of that department is the one who would be asked: they give their own people work directly.
  assert.equal((await owner('PATCH', `/api/departments/${far.body.id}`, { headUserId: ids.head })).status, 200);
  const theirs = await accepted(await head('POST', '/api/projects', { ...base, name: 'Across my two departments', managerId: undefined, tasks: [{ name: 'My other team', startDate: sun, endDate: sun, assigneeId: away.body.id }] }));
  assert.equal(theirs.status, 201, JSON.stringify(theirs.body));
  assert.equal(theirs.body.tasks.find((x: any) => x.name === 'My other team').assigneeId, away.body.id);
  assert.equal((await head('GET', `/api/projects/${theirs.body.project.id}/owner-requests`)).body.length, 0);
  const spare = theirs.body.tasks.find((x: any) => x.kind === 'milestone' && !x.systemKey) ?? theirs.body.tasks.find((x: any) => x.name === 'My other team');
  assert.equal((await head('PATCH', `/api/tasks/${spare.id}`, { assigneeId: away.body.id })).status, 200, 'and in the plan afterwards');
  assert.equal((await owner('PATCH', `/api/departments/${far.body.id}`, { headUserId: null })).status, 200);
  // The PMO gives work to anyone.
  const pmoGives = await owner('POST', '/api/projects', { ...base, name: 'Given by the PMO', tasks: [{ name: 'Anyone', startDate: sun, endDate: sun, assigneeId: away.body.id }] });
  assert.equal(pmoGives.status, 201, JSON.stringify(pmoGives.body));
  assert.equal(pmoGives.body.tasks.find((x: any) => x.name === 'Anyone').assigneeId, away.body.id);

  // The form as far as it was typed is kept with the draft, a line still lacking its name included.
  const draft = await owner('POST', '/api/project-drafts', { name: 'Half planned', plan: [{ kind: 'task', name: 'First', startDate: sun, endDate: addDays(sun, 2), assigneeId: ids.member }, { kind: 'milestone', name: '', startDate: '', endDate: '' }], secret: true });
  assert.equal(draft.status, 201, JSON.stringify(draft.body));
  const kept = (await owner('GET', '/api/project-drafts')).body.find((d: any) => d.id === draft.body.id).data;
  assert.deepEqual(kept.plan.map((r: any) => [r.kind, r.name, r.startDate]), [['task', 'First', sun], ['milestone', '', '']]);
  assert.equal(kept.secret, true);
  await owner('DELETE', `/api/project-drafts/${draft.body.id}`);
});

test('a secret project shows the departments it is for its timeline, and nothing else', async () => {
  const receiving = await owner('POST', '/api/departments', { name: 'Secret Readers Department', code: 'SRD' });
  const reader = client();
  const u = await owner('POST', '/api/users', { email: 'quiet.reader@swishhh.net', name: 'Qamar Reader', roleId: 'member', departmentId: receiving.body.id });
  assert.equal(u.status, 201, JSON.stringify(u.body));
  await activate(reader, tokenOf('quiet.reader@swishhh.net'));

  // Its Start and End milestones are enough: no task is asked of it.
  const made = await owner('POST', '/api/projects', {
    name: 'Quiet launch', departmentId: ids.deptA, managerId: ids.pm, startDate: sun, endDate: addDays(sun, 30), departmentIds: [receiving.body.id],
    secret: true, objective: 'Hidden objective', noMilestones: true, milestones: [{ name: 'Start', date: sun }, { name: 'End', date: addDays(sun, 30) }],
  });
  assert.equal(made.status, 201, JSON.stringify(made.body));
  assert.equal(made.body.project.secret, true);
  const pid = made.body.project.id;
  const end = made.body.tasks.find((x: any) => x.name === 'End');
  const hidden = await pm('POST', `/api/projects/${pid}/tasks`, { kind: 'task', name: 'Hidden task', parentId: end.id, startDate: addDays(sun, 5), endDate: addDays(sun, 9) });
  assert.equal(hidden.status, 201, JSON.stringify(hidden.body));
  const task = hidden.body.tasks.find((x: any) => x.name === 'Hidden task');

  // Those who run it see all of it.
  const full = (await pm('GET', `/api/projects/${pid}`)).body;
  assert.equal(full.project.objective, 'Hidden objective');
  assert.ok(!full.restricted && full.tasks.some((x: any) => x.kind === 'task'));

  // The department it is for: when it runs and its milestones, and no more.
  const seen = await reader('GET', `/api/projects/${pid}`);
  assert.equal(seen.status, 200);
  assert.equal(seen.body.restricted, true);
  assert.deepEqual([seen.body.project.startDate, seen.body.project.endDate], [sun, addDays(sun, 30)], 'the general timeline');
  assert.equal(seen.body.project.objective, null);
  assert.equal(seen.body.project.deliverables, null);
  assert.ok(!seen.body.tasks.some((x: any) => x.kind === 'task'), 'no task');
  assert.ok(['Start', 'End'].every((n) => seen.body.tasks.some((x: any) => x.name === n)), 'its milestones');
  assert.deepEqual([seen.body.risks, seen.body.updates, seen.body.activity, seen.body.meetingNotes], [[], [], [], []]);
  assert.equal((await reader('GET', `/api/tasks/${task.id}/updates`)).status, 404);
  assert.equal((await reader('GET', `/api/projects/${pid}/changes`)).status, 404);
  const listed = (await reader('GET', '/api/projects')).body.find((p: any) => p.id === pid);
  assert.ok(listed && listed.secret === true, 'it is in their list, marked secret');

  // No longer secret: they read it as any project made for their department.
  assert.equal((await pm('PATCH', `/api/projects/${pid}`, { secret: false })).status, 200);
  const open = (await reader('GET', `/api/projects/${pid}`)).body;
  assert.equal(open.project.objective, 'Hidden objective');
  assert.ok(!open.restricted && !open.project.secret);
});

test('the company target is the minimum the project is measured against; the project manager sets their own, higher one', async () => {
  const base = { name: 'Two targets', departmentId: ids.deptA, managerId: ids.pm, startDate: sun, endDate: addDays(sun, 30) };
  // Two fields are asked under KPI targets; the minimum KPIs for success are no longer one of them.
  const asked = { ...base, complete: false, sponsor: 'S', objective: 'obj', problemStatement: 'prb', scope: 'scp', stakeholders: 'stk', businessCase: 'bus', budget: '0', resources: 'res', deliverables: 'del', acceptanceCriteria: 'acc', departmentIds: [ids.quiet], risks: [{ title: 'Late', level: 'low', action: 'Watch' }], tasks: [{ name: 'Work', startDate: sun, endDate: sun }] };
  const bare = await owner('POST', '/api/projects', asked);
  assert.equal(bare.status, 400);
  assert.match(bare.body.error, /Company target \(minimum\)/);
  assert.doesNotMatch(bare.body.error, /Project manager target/, 'the project manager target is optional');
  assert.doesNotMatch(bare.body.error, /Minimum KPIs/, 'no longer asked');
  const two = await owner('POST', '/api/projects', { ...asked, name: 'Two targets, nothing else', successTarget: '5%' });
  assert.equal(two.status, 201, JSON.stringify(two.body));
  assert.deepEqual([two.body.project.successTarget, two.body.project.pmTarget, two.body.project.successMetric], ['5%', null, null]);

  const made = await owner('POST', '/api/projects', { ...base, successTarget: '6%', pmTarget: '10%' });
  assert.equal(made.status, 201, JSON.stringify(made.body));
  assert.deepEqual([made.body.project.successTarget, made.body.project.pmTarget], ['6%', '10%']);
  const pid = made.body.project.id;
  const raised = await pm('PATCH', `/api/projects/${pid}`, { successTarget: '6%', pmTarget: '12%' });
  assert.equal(raised.status, 200, JSON.stringify(raised.body));
  assert.equal(raised.body.project.pmTarget, '12%');
  assert.equal((await pm('PATCH', `/api/projects/${pid}`, { successTarget: '3%' })).status, 403, 'the project manager does not lower what the company requires');
  const byPmo = await owner('PATCH', `/api/projects/${pid}`, { successTarget: '7%' });
  assert.equal(byPmo.status, 200);
  assert.deepEqual([byPmo.body.project.successTarget, byPmo.body.project.pmTarget], ['7%', '12%']);
});

test('a project closes once everyone the PMO named has signed it off', async () => {
  const mk = await owner('POST', '/api/projects', { name: 'Signed closure', departmentId: ids.deptA, managerId: ids.pm, sponsor: 'Sponsor', startDate: sun, endDate: addDays(sun, 10), noMilestones: true, milestones: [{ name: 'Only step', date: addDays(sun, 3) }] });
  assert.equal(mk.status, 201, JSON.stringify(mk.body));
  const P = mk.body.project.id;
  for (const t of mk.body.tasks.filter((x: any) => x.kind !== 'summary' && !x.systemKey)) assert.equal((await owner('PATCH', `/api/tasks/${t.id}`, { status: 'done', progress: 100 })).status, 200);

  // Nobody named: no closing. (The query keeps the test helper from naming someone.)
  const early = await pm('POST', `/api/projects/${P}/closure-request?as=is`, { note: 'Done', ...closeDocs() });
  assert.equal(early.status, 400);
  assert.match(early.body.error, /Nobody is named to sign off/);
  // The PMO names them: one person or several, from the accounts.
  assert.equal((await pm('PUT', `/api/projects/${P}/signoff`, { userIds: [ids.member] })).status, 403);
  assert.equal((await owner('PUT', `/api/projects/${P}/signoff`, { userIds: [] })).status, 400);
  assert.equal((await owner('PUT', `/api/projects/${P}/signoff`, { userIds: [999999] })).status, 400);
  // Only the key stakeholders of the project sign it off: naming them as such comes first, and puts them on the team.
  const people = (await owner('GET', '/api/meta')).body.users;
  const nameOf = (id: number) => people.find((u: any) => u.id === id).name;
  const notKey = await owner('PUT', `/api/projects/${P}/signoff`, { userIds: [ids.member, ids.head] });
  assert.equal(notKey.status, 400);
  assert.match(notKey.body.error, /Only the project's key stakeholders sign its closure off/);
  const named = await pm('PATCH', `/api/projects/${P}`, { stakeholders: `Operations, ${nameOf(ids.member)}, ${nameOf(ids.head)}` });
  assert.equal(named.status, 200, JSON.stringify(named.body));
  assert.deepEqual(named.body.project.keyStakeholders.slice().sort(), [ids.member, ids.head].sort());
  assert.deepEqual(named.body.members.filter((m: any) => [ids.member, ids.head].includes(m.userId)).map((m: any) => m.roles), [['Stakeholder'], ['Stakeholder']], 'a key stakeholder joins the team');
  assert.equal((await owner('PUT', `/api/projects/${P}/signoff`, { userIds: [ids.member, ids.head] })).status, 200);
  // Whoever signs off stays a key stakeholder, and a key stakeholder stays on the team.
  const dropped = await pm('PATCH', `/api/projects/${P}`, { stakeholders: 'Operations' });
  assert.equal(dropped.status, 400);
  assert.match(dropped.body.error, /closure of this project off/);
  const out = await pm('PUT', `/api/projects/${P}/members`, { members: [] });
  assert.equal(out.status, 400);
  assert.match(out.body.error, /key stakeholder/);
  assert.deepEqual((await owner('GET', `/api/projects/${P}`)).body.project.signoff, [ids.member, ids.head]);
  assert.equal((await member('GET', `/api/projects/${P}`)).status, 200, 'someone named to sign off sees the project');

  // The request reaches them, and waits for each of them.
  mails.length = 0;
  const asked = await pm('POST', `/api/projects/${P}/closure-request`, { note: 'All delivered', ...closeDocs() });
  assert.equal(asked.status, 201, JSON.stringify(asked.body));
  const notes = (await member('GET', '/api/notifications')).body;
  assert.ok((notes.items ?? notes).some((n: any) => n.kind === 'closure.signoff' && n.projectId === P), 'the signer is asked');
  const wait = await owner('POST', `/api/closure-requests/${asked.body.id}/decide`, { decision: 'approve' });
  assert.equal(wait.status, 409);
  assert.match(wait.body.error, /waits for the sign-off of/);
  assert.equal((await outsider('POST', `/api/closure-requests/${asked.body.id}/signoff`, { decision: 'approve' })).status, 404, 'only those named sign off');
  const first = await member('POST', `/api/closure-requests/${asked.body.id}/signoff`, { decision: 'approve' });
  assert.deepEqual([first.status, first.body.waiting], [200, 1]);
  assert.equal((await member('POST', `/api/closure-requests/${asked.body.id}/signoff`, { decision: 'approve' })).status, 409, 'signed once');
  assert.equal((await head('POST', `/api/closure-requests/${asked.body.id}/signoff`, { decision: 'reject' })).status, 400, 'a refusal gives its reason');

  // One of them sends it back: the request is over, and the next one is signed afresh.
  assert.equal((await head('POST', `/api/closure-requests/${asked.body.id}/signoff`, { decision: 'reject', note: 'The handover is missing' })).status, 200);
  const back = (await pm('GET', `/api/projects/${P}`)).body.closure;
  assert.deepEqual([back.status, back.decisionNote], ['rejected', 'The handover is missing']);
  const again = await pm('POST', `/api/projects/${P}/closure-request`, { note: 'Handover added', ...closeDocs() });
  assert.equal(again.status, 201, JSON.stringify(again.body));
  assert.deepEqual((await pm('GET', `/api/projects/${P}`)).body.closure.signoffs.map((x: any) => x.decision), [null, null]);
  const pendingList = (await owner('GET', '/api/closure-requests/pending')).body.find((c: any) => c.id === again.body.id);
  assert.equal(pendingList.signoffs.length, 2);
  assert.equal((await member('POST', `/api/closure-requests/${again.body.id}/signoff`, { decision: 'approve' })).body.waiting, 1);
  assert.equal((await head('POST', `/api/closure-requests/${again.body.id}/signoff`, { decision: 'approve', note: 'Agreed' })).body.waiting, 0);
  assert.equal((await owner('POST', `/api/closure-requests/${again.body.id}/decide`, { decision: 'approve' })).status, 200);
  const closed = (await owner('GET', `/api/projects/${P}`)).body;
  assert.equal(closed.project.health, 'done');
  assert.deepEqual(closed.closure.signoffs.map((x: any) => x.decision), ['approve', 'approve']);
});

test('one person named by the PMO approves in the CEO\'s place: only what waits for the CEO by name, approving only, and said so', async () => {
  const notesOf = async (c: Call) => {
    const n = (await c('GET', '/api/notifications')).body;
    return (n.items ?? n) as any[];
  };
  const actionsOf = async (c: Call) => ((await c('GET', '/api/my-actions')).body as any[]).map((a) => a.key as string);
  const people = (await owner('GET', '/api/meta')).body.users;
  const nameOf = (id: number) => people.find((u: any) => u.id === id).name as string;
  const was = (await owner('GET', '/api/ladder-roles')).body;

  // The PMO names the CEO, and one other person who approves in their place.
  assert.equal((await pm('PUT', '/api/ladder-roles', { ceo_delegate: ids.member })).status, 403, 'the PMO names them');
  assert.equal((await owner('PUT', '/api/ladder-roles', { ceo: ids.head })).status, 200);
  assert.equal((await owner('PUT', '/api/ladder-roles', { ceo_delegate: ids.head })).status, 400, 'not the CEO themselves');
  assert.equal((await owner('PUT', '/api/ladder-roles', { ceo_delegate: 999999 })).status, 400);
  assert.equal((await member('GET', '/api/meta')).body.actsFor, null, 'nobody yet');
  assert.equal((await owner('PUT', '/api/ladder-roles', { ceo_delegate: ids.member })).body.ceo_delegate, ids.member);
  assert.deepEqual((await member('GET', '/api/meta')).body.actsFor, { id: ids.head, name: nameOf(ids.head) });
  assert.equal((await outsider('GET', '/api/meta')).body.actsFor, null, 'one person only');
  assert.equal((await head('GET', '/api/meta')).body.actsFor, null);
  assert.ok((await notesOf(member)).some((n) => n.kind === 'ladder.role' && n.data.role === 'ceo_delegate'), 'they are told');

  // 1. A change request at the head's step, in a department the CEO heads.
  const mk = await owner('POST', '/api/projects', { name: 'Stood in for', departmentId: ids.deptA, managerId: ids.pm, sponsor: 'Sponsor', startDate: sun, endDate: addDays(sun, 10), noMilestones: true, milestones: [{ name: 'Only step', date: addDays(sun, 3) }] });
  assert.equal(mk.status, 201, JSON.stringify(mk.body));
  const P = mk.body.project.id;
  const cr = await pm('POST', `/api/projects/${P}/changes`, { description: 'More budget for the pilot', reason: 'Prices went up', changes: { budget: 900 } });
  assert.equal(cr.status, 201, JSON.stringify(cr.body));
  assert.equal(cr.body.stage, 'head', 'it waits for the head of the department: the CEO');
  assert.ok((await notesOf(member)).some((n) => n.kind === 'change.pending' && n.projectId === P), 'the one who stands in hears it waits');
  assert.equal((await member('GET', '/api/change-requests/pending')).body.find((c: any) => c.id === cr.body.id)?.canDecide, true);
  assert.ok((await actionsOf(member)).includes(`cr:${cr.body.id}`), 'and it is in their actions');
  assert.ok(!(await actionsOf(outsider)).includes(`cr:${cr.body.id}`));
  const decideCr = (c: Call, b: any) => c('POST', `/api/changes/${cr.body.id}/decide`, b);
  assert.equal((await decideCr(outsider, { decision: 'approve' })).status, 403, 'nobody else');
  const noReject = await decideCr(member, { decision: 'reject', note: 'Too expensive' });
  assert.equal(noReject.status, 403);
  assert.match(noReject.body.error, /only approve/);
  assert.equal((await decideCr(member, { decision: 'hold' })).status, 403);
  const okCr = await decideCr(member, { decision: 'approve' });
  assert.equal(okCr.status, 200, JSON.stringify(okCr.body));
  assert.deepEqual([okCr.body.stage, okCr.body.headByName], ['pmo', nameOf(ids.member)]);
  assert.equal(okCr.body.headNote, `Approved by ${nameOf(ids.member)} on behalf of the CEO (${nameOf(ids.head)}).`);
  assert.ok((await notesOf(head)).some((n) => n.kind === 'approval.on_behalf' && n.data.what === 'change' && n.data.code === cr.body.code && n.data.by === nameOf(ids.member)), 'the CEO is told');
  assert.equal((await decideCr(member, { decision: 'approve' })).status, 403, 'the PMO\'s step is not the CEO\'s');

  // 2. A new project at the step of a program the CEO manages.
  const plan = (await owner('GET', '/api/transformation')).body;
  const cap = plan[0];
  const prog = cap.dimensions[0];
  const setManager = (kind: 'dimension' | 'capability', id: number, userId: number | null) => owner('PUT', '/api/transformation/manager', { kind, id, userId });
  assert.equal((await setManager('dimension', prog.id, ids.head)).status, 200);
  assert.equal((await setManager('capability', cap.id, null)).status, 200);
  const asked = await owner('POST', '/api/projects', { name: 'Stand-in pilot', departmentId: ids.deptA, sponsor: 'Sponsor', startDate: sun, endDate: addDays(sun, 40), programId: prog.id, managerId: ids.pm });
  assert.equal(asked.status, 202, JSON.stringify(asked.body));
  assert.deepEqual([asked.body.waitsAt, asked.body.waitsFor], ['program', nameOf(ids.head)]);
  const rowFor = async (c: Call) => (await c('GET', `/api/project-requests?programId=${prog.id}`)).body.find((r: any) => r.id === asked.body.id);
  assert.deepEqual([(await rowFor(member)).mine, (await rowFor(member)).onBehalf], [true, true], 'theirs, in the CEO\'s place');
  assert.deepEqual([(await rowFor(head)).mine, (await rowFor(head)).onBehalf], [true, undefined], 'the CEO\'s own');
  assert.equal(await rowFor(outsider), undefined);
  assert.ok((await actionsOf(member)).includes(`newproj:plan:${asked.body.id}:program`));
  assert.equal((await member('GET', `/api/project-requests/${asked.body.id}/form`)).status, 200, 'they read it before approving');
  assert.equal((await outsider('GET', `/api/project-requests/${asked.body.id}/form`)).status, 404);
  const decideNew = (c: Call, b: any) => c('POST', `/api/project-requests/${asked.body.id}/decide`, b);
  assert.equal((await decideNew(outsider, { approve: true })).status, 403);
  const noNo = await decideNew(member, { approve: false, note: 'Not this year' });
  assert.equal(noNo.status, 403);
  assert.match(noNo.body.error, /only approve/);
  const okNew = await decideNew(member, { approve: true });
  assert.equal(okNew.status, 200, JSON.stringify(okNew.body));
  assert.ok(okNew.body.projectId, 'asked by the PMO: created once the manager\'s step is accepted');
  assert.deepEqual((await rowFor(owner)).steps[0], { step: 'program', state: 'done', name: nameOf(ids.member), onBehalfOf: nameOf(ids.head) });
  assert.ok((await notesOf(head)).some((n) => n.kind === 'approval.on_behalf' && n.data.what === 'project' && n.data.name === 'Stand-in pilot'));
  assert.equal((await setManager('dimension', prog.id, prog.managerUserId)).status, 200);
  assert.equal((await setManager('capability', cap.id, cap.managerUserId)).status, 200);

  // 3. A closure the CEO is named to sign off.
  for (const t of mk.body.tasks.filter((x: any) => x.kind !== 'summary' && !x.systemKey)) assert.equal((await owner('PATCH', `/api/tasks/${t.id}`, { status: 'done', progress: 100 })).status, 200);
  assert.equal((await pm('PATCH', `/api/projects/${P}`, { stakeholders: nameOf(ids.head) })).status, 200);
  assert.equal((await owner('PUT', `/api/projects/${P}/signoff`, { userIds: [ids.head] })).status, 200);
  const close = await pm('POST', `/api/projects/${P}/closure-request?as=is`, { note: 'All delivered', ...closeDocs() });
  assert.equal(close.status, 201, JSON.stringify(close.body));
  const sign = (c: Call, b: any) => c('POST', `/api/closure-requests/${close.body.id}/signoff`, b);
  assert.ok((await actionsOf(head)).includes(`sign:${close.body.id}`), 'it waits for the CEO');
  assert.ok((await actionsOf(member)).includes(`signfor:${close.body.id}`), 'and for the one who signs in their place');
  assert.equal((await sign(member, { decision: 'approve' })).status, 404, 'not named themselves');
  assert.equal((await sign(outsider, { decision: 'approve', forCeo: true })).status, 404, 'nobody else signs for the CEO');
  assert.equal((await sign(member, { decision: 'reject', note: 'Not ready yet', forCeo: true })).status, 403, 'approving only');
  const signed = await sign(member, { decision: 'approve', forCeo: true });
  assert.deepEqual([signed.status, signed.body.waiting], [200, 0]);
  assert.equal((await sign(member, { decision: 'approve', forCeo: true })).status, 409, 'once');
  const said = (await owner('GET', `/api/projects/${P}`)).body.closure.signoffs;
  assert.deepEqual(said.map((x: any) => [x.userId, x.decision, x.by]), [[ids.head, 'approve', nameOf(ids.member)]], 'the CEO\'s sign-off, given by the one who stands in');
  assert.ok(!(await actionsOf(head)).includes(`sign:${close.body.id}`), 'no longer waiting for the CEO');
  assert.ok(!(await actionsOf(member)).includes(`signfor:${close.body.id}`));
  assert.ok((await notesOf(head)).some((n) => n.kind === 'approval.on_behalf' && n.data.what === 'closure' && n.projectId === P));
  assert.equal((await owner('POST', `/api/closure-requests/${close.body.id}/decide`, { decision: 'approve' })).status, 200, 'signed by all: the PMO closes it');

  // Taken back: nothing of the CEO's is theirs any more.
  assert.equal((await owner('PUT', '/api/ladder-roles', { ceo_delegate: null })).status, 200);
  assert.equal((await member('GET', '/api/meta')).body.actsFor, null);
  assert.equal((await owner('PUT', '/api/ladder-roles', { ceo: was.ceo ?? null })).status, 200);
});

test('key stakeholders join the team with their roles, and only they are named to sign the closure off', async () => {
  const people = (await owner('GET', '/api/meta')).body.users;
  const nameOf = (id: number) => people.find((u: any) => u.id === id).name;
  const base = { name: 'Stakeholders and sign-off', departmentId: ids.deptA, managerId: ids.pm, startDate: sun, endDate: addDays(sun, 30) };
  const team = [{ userId: ids.member, roles: ['Reviewer', 'Task owner'] }, { userId: ids.head, roles: ['Stakeholder'] }];
  const stakeholders = `${nameOf(ids.member)}, ${nameOf(ids.head)}, A Supplier`;

  // A form says who signs off: nobody chosen, or someone who is not a key stakeholder, and the project is not created.
  const none = await owner('POST', '/api/projects', { ...base, team, stakeholders, signoff: [] });
  assert.equal(none.status, 400);
  assert.match(none.body.error, /Closure: Closure sign-off: choose who signs it off, from the key stakeholders/);
  const stranger = await owner('POST', '/api/projects', { ...base, team, stakeholders, signoff: [ids.outsider] });
  assert.equal(stranger.status, 400);
  assert.match(stranger.body.error, /Only the project's key stakeholders sign its closure off/);
  assert.equal((await owner('POST', '/api/projects', { ...base, team: [{ userId: ids.member, roles: ['Boss'] }], stakeholders, signoff: [ids.member] })).status, 400, 'a role of the list');

  const made = await owner('POST', '/api/projects', { ...base, team, stakeholders, signoff: [ids.head] });
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const pid = made.body.project.id;
  const rolesOf = (r: any, uid: number) => r.body.members.find((m: any) => m.userId === uid)?.roles;
  assert.deepEqual([rolesOf(made, ids.member), rolesOf(made, ids.head)], [['Reviewer', 'Task owner'], ['Stakeholder']], 'on the team as they were picked');
  assert.deepEqual(made.body.project.keyStakeholders.slice().sort(), [ids.member, ids.head].sort(), 'the accounts among the key stakeholders');
  assert.deepEqual(made.body.project.signoff, [ids.head]);
  // Each of them sees the project in their own account, with their roles.
  const mine = await member('GET', `/api/projects/${pid}`);
  assert.equal(mine.status, 200);
  assert.deepEqual(rolesOf(mine, ids.member), ['Reviewer', 'Task owner']);
  assert.ok((await head('GET', '/api/projects')).body.some((p: any) => p.id === pid));

  // Someone added later from the Team tab is on the team, not a key stakeholder: they cannot be named to sign off.
  const added = await pm('PUT', `/api/projects/${pid}/members`, { members: [...team, { userId: ids.outsider, roles: ['Subject matter expert'] }] });
  assert.equal(added.status, 200, JSON.stringify(added.body));
  assert.deepEqual(rolesOf(added, ids.outsider), ['Subject matter expert']);
  assert.equal((await owner('PUT', `/api/projects/${pid}/signoff`, { userIds: [ids.head, ids.outsider] })).status, 400);
  assert.equal((await owner('PUT', `/api/projects/${pid}/signoff`, { userIds: [ids.head, ids.member] })).status, 200, 'several of the key stakeholders');
});

test('a person puts their own photo, their colleagues see it, and they can take it off', async () => {
  const jpeg = (size: number) => 'data:image/jpeg;base64,' + Buffer.concat([Buffer.from('ffd8ffe0', 'hex'), randomBytes(size)]).toString('base64');
  const mine = async (c: Call) => (await c('GET', '/api/meta')).body.me as { id: number; photo: number | null };
  const me = await mine(pm);
  assert.equal(me.photo, null);

  for (const image of [undefined, 'data:image/jpeg;base64,' + Buffer.from('<svg onload=alert(1)>').toString('base64'), jpeg(500_000), 'https://example.com/a.jpg'])
    assert.equal((await pm('POST', '/api/me/photo', { image })).status, 400);
  assert.equal((await pm('GET', `/api/users/${me.id}/photo`)).status, 404);

  assert.equal((await pm('POST', '/api/me/photo', { image: jpeg(2000) })).status, 200);
  const first = (await mine(pm)).photo!;
  assert.ok(first, 'meta says there is a photo');
  const seen = await owner('GET', `/api/users/${me.id}/photo?v=${first}`);
  assert.equal(seen.status, 200);
  assert.equal(seen.headers.get('content-type'), 'image/jpeg');
  assert.match(seen.headers.get('cache-control') ?? '', /^private, max-age/);
  assert.equal((await client()('GET', `/api/users/${me.id}/photo`)).status, 401, 'not for someone signed out');
  assert.equal((await owner('GET', '/api/meta')).body.users.find((u: any) => u.id === me.id).photo, first);

  // A new one replaces the old: one row each, and its address changes.
  assert.equal((await pm('POST', '/api/me/photo', { image: jpeg(150_000) })).status, 200);
  assert.notEqual((await mine(pm)).photo, first);
  assert.equal(Number((await testRun(`SELECT MAX(DATALENGTH(image)) AS bytes FROM user_photos`))[0].bytes), 150_004);

  // While viewing as someone else, nothing of theirs is changed.
  assert.equal((await owner('POST', '/api/view-as', { userId: me.id })).status, 200);
  assert.equal((await owner('DELETE', '/api/me/photo')).status, 423);
  assert.equal((await owner('POST', '/api/view-as/exit')).status, 200);

  assert.equal((await pm('DELETE', '/api/me/photo')).status, 200);
  assert.equal((await mine(pm)).photo, null);
  assert.equal((await owner('GET', `/api/users/${me.id}/photo`)).status, 404);

  // Two left in place, big enough to travel in pieces, for the backup below.
  assert.equal((await pm('POST', '/api/me/photo', { image: jpeg(150_000) })).status, 200);
  assert.equal((await owner('POST', '/api/me/photo', { image: jpeg(150_000) })).status, 200);
});

// ---- The backup ------------------------------------------------------------------------------------
// Last in the file: restoring replaces every row, and signs everyone out.

/** Every row of every table as text, so two states of the database can be compared. A backup leaves sign-ins out. */
async function everyRow(): Promise<Record<string, string[]>> {
  const names = (await testRun(`SELECT name FROM sys.tables WHERE SCHEMA_NAME(schema_id) = 'dbo' AND name <> 'sessions' ORDER BY name`)).map((r) => r.name as string);
  const noSecrets = ['password_hash', 'must_set_password', 'invite_token_hash', 'invite_expires_at', 'temp_password', 'temp_password_expires_at', 'temp_password_sent_at'];
  const out: Record<string, string[]> = {};
  for (const t of names) {
    const rows = await testRun(`SELECT * FROM [${t}]`);
    out[t] = rows.map((r) => JSON.stringify(t === 'users' ? Object.fromEntries(Object.entries(r).filter(([k]) => !noSecrets.includes(k))) : r)).sort();
  }
  return out;
}

test('the PMO deletes a plan project that has not started, with a reason; a started one keeps its project first', async () => {
  const load = async () => (await owner('GET', '/api/transformation')).body;
  const dimsOf = (plan: any[]) => plan.flatMap((c: any) => c.dimensions);
  const find = (plan: any[], id: number) => dimsOf(plan).flatMap((d: any) => d.initiatives).find((i: any) => i.id === id);
  const del = (c: Call, id: number, reason?: string) => c('POST', `/api/transformation/initiatives/${id}/delete`, reason === undefined ? {} : { reason });
  const prog = dimsOf(await load()).find((d: any) => d.initiatives.filter((i: any) => i.projectIds.length === 0).length >= 2);
  assert.ok(prog, 'a program with two plan projects nobody started');
  const [waited, started] = prog.initiatives.filter((i: any) => i.projectIds.length === 0);
  const sun = '2026-12-06';

  // Someone asks to start the first one: it waits for its approvals, as any new project under the plan.
  const was = prog.managerUserId;
  assert.equal((await owner('PUT', '/api/transformation/manager', { kind: 'dimension', id: prog.id, userId: ids.member })).status, 200);
  const asked = await member('POST', '/api/projects', { name: waited.name, departmentId: ids.deptA, sponsor: 'Sponsor', startDate: sun, endDate: addDays(sun, 30), programId: prog.id, initiativeId: waited.id, managerId: ids.pm });
  assert.equal(asked.status, 202, JSON.stringify(asked.body));

  // Only the PMO, and with a reason.
  assert.equal((await del(member, waited.id, 'It is my program')).status, 403, 'not the program manager');
  assert.equal((await del(pm, waited.id, 'Not needed any more')).status, 403);
  assert.equal((await del(owner, waited.id)).status, 400, 'a reason');
  assert.equal((await del(owner, waited.id, 'no')).status, 400, 'a real reason');
  assert.equal((await del(owner, 999999, 'Not needed any more')).status, 404);
  assert.ok(find(await load(), waited.id), 'still in the plan');

  // Deleted straight from the plan: no project is created for it. The request that waited is closed, and its author told.
  const since = (await member('GET', '/api/notifications')).body.length;
  const gone = await del(owner, waited.id, 'Dropped from the 2027 plan');
  assert.equal(gone.status, 200, JSON.stringify(gone.body));
  assert.equal(gone.body.requestsClosed, 1);
  assert.equal(find(await load(), waited.id), undefined, 'out of the plan');
  assert.ok(find(await load(), started.id), 'the others stay');
  const closed = (await owner('GET', `/api/project-requests?programId=${prog.id}`)).body.find((r: any) => r.id === asked.body.id);
  assert.equal(closed.status, 'rejected');
  assert.match(closed.note, /removed from the plan: Dropped from the 2027 plan/);
  const told = (await member('GET', '/api/notifications')).body;
  assert.ok(told.length > since && told.some((n: any) => n.kind === 'project.request_decided' && n.data.decision === 'reject' && /Dropped from the 2027 plan/.test(n.data.reason)), 'the one who asked is told why');
  assert.equal((await del(owner, waited.id, 'Dropped from the 2027 plan')).status, 404, 'once');
  const log = (await owner('GET', '/api/audit?group=plan')).body.rows.find((a: any) => a.action === 'plan.project_deleted');
  assert.ok(log, 'in the activity log');
  assert.deepEqual([log.detail.name, log.detail.reason, log.detail.requestsClosed], [waited.name, 'Dropped from the 2027 plan', 1]);

  // One that has started is not deleted from the plan: its project goes first, on its own page. (With no manager
  // on the program or its portfolio, the PMO's project is created at once.)
  const cap = (await load()).find((c: any) => c.dimensions.some((d: any) => d.id === prog.id));
  assert.equal((await owner('PUT', '/api/transformation/manager', { kind: 'dimension', id: prog.id, userId: null })).status, 200);
  assert.equal((await owner('PUT', '/api/transformation/manager', { kind: 'capability', id: cap.id, userId: null })).status, 200);
  const made = await owner('POST', '/api/projects', { name: started.name, initiativeId: started.id, departmentId: ids.deptA, managerId: ids.pm, startDate: sun, endDate: addDays(sun, 30) });
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const refused = await del(owner, started.id, 'Dropped from the 2027 plan');
  assert.equal(refused.status, 409, JSON.stringify(refused.body));
  assert.match(refused.body.error, new RegExp(`has started: ${made.body.project.code} `));
  assert.ok(find(await load(), started.id), 'still in the plan, with its project');
  assert.equal((await owner('POST', `/api/projects/${made.body.project.id}/delete`, { reason: 'Dropped from the 2027 plan' })).status, 200);
  assert.ok(find(await load(), started.id), 'deleting the project leaves the plan project, not started again');
  assert.equal((await del(owner, started.id, 'Dropped from the 2027 plan')).status, 200);
  assert.equal(find(await load(), started.id), undefined);

  assert.equal((await owner('PUT', '/api/transformation/manager', { kind: 'dimension', id: prog.id, userId: was })).status, 200);
  assert.equal((await owner('PUT', '/api/transformation/manager', { kind: 'capability', id: cap.id, userId: cap.managerUserId })).status, 200);
});

test('a backup restores every row it holds, stored JSON included', async () => {
  // Something in each kind of stored JSON, the Arabic included.
  assert.equal((await owner('POST', '/api/me/tour-done', { page: 'home' })).status, 200);
  assert.equal((await owner('POST', '/api/project-drafts', { name: 'محفوظ في النسخة', departmentIds: [ids.quiet], team: [{ userId: ids.pm, role: 'FYI' }] })).status, 201);
  await testRun(`IF NOT EXISTS (SELECT 1 FROM email_actions)
    INSERT INTO email_actions (user_id, summary, request) VALUES (${ids.pm}, N'تغيير', N'{"method":"PATCH","body":{"name":"اسم"}}')`);

  const before = await everyRow();
  for (const t of ['users', 'roles', 'activity', 'notifications', 'email_actions', 'project_drafts', 'project_departments', 'change_requests', 'user_photos']) assert.ok(before[t].length, `${t} has rows to restore`);
  const backup = await owner('GET', '/api/backup');
  assert.equal(backup.status, 200);

  await testRun(`UPDATE users SET tours_seen = N'[]'; DELETE FROM project_drafts; DELETE FROM project_departments;`);
  assert.equal((backup.body as string).match(/INSERT INTO \[dbo\]\.\[user_photos\]/g)?.length, 2, 'photos travel in pieces');

  await testRun(backup.body as string);

  const after = await everyRow();
  assert.deepEqual(Object.keys(after), Object.keys(before));
  for (const t of Object.keys(before)) assert.deepEqual(after[t], before[t], `${t} is as it was`);
  assert.equal((await owner('GET', '/api/meta')).status, 401, 'sign-ins are not in the file');
});
