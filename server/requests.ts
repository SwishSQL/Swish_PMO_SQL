import { db } from './db';
import type { Queryable } from './db';
import { loadCalendar } from './calendar';
import { changeApprovers } from './changes';
import { closers, deciders, notify } from './notify';
import { addDays, todayIso } from '../shared/dates';
import type { FollowUp, FollowUpRequest, RequestSla } from '../shared/types';

// Requests that wait for someone's decision (change requests, deadline moves, project closures) and the open
// escalations, in one place for the PMO, with how long each has waited in working days. A request nobody acts on
// is followed up by itself, like an escalation: a reminder, then the step above is told, then the last step.
// Nothing is ever approved by itself; at the last step of a department head's approval the PMO may decide for them.

export const DEFAULT_SLA: RequestSla = { remind: 2, escalate: 3, final: 5 };

export async function loadSla(q: Queryable = db): Promise<RequestSla> {
  const { rows } = await q.query(`SELECT value FROM app_settings WHERE [key] = 'request_sla'`);
  try {
    const v = rows[0] ? JSON.parse(rows[0].value) : {};
    const n = (x: unknown, d: number) => (Number.isInteger(x) && (x as number) >= 1 && (x as number) <= 30 ? (x as number) : d);
    const remind = n(v.remind, DEFAULT_SLA.remind);
    const escalate = Math.max(remind, n(v.escalate, DEFAULT_SLA.escalate));
    return { remind, escalate, final: Math.max(escalate, n(v.final, DEFAULT_SLA.final)) };
  } catch {
    return DEFAULT_SLA;
  }
}

export async function saveSla(q: Queryable, sla: RequestSla): Promise<void> {
  const value = JSON.stringify(sla);
  const r = await q.query(`UPDATE app_settings SET value = $1 WHERE [key] = 'request_sla'`, [value]);
  if (!(r as { rowCount?: number }).rowCount) await q.query(`INSERT INTO app_settings ([key], value) VALUES ('request_sla', $1)`, [value]);
}

/** The Kuwait calendar day of a moment. */
export const kuwaitDay = (v: unknown): string => new Date(v as string).toLocaleDateString('en-CA', { timeZone: 'Asia/Kuwait' });

/** Working days waited since a moment (the day itself not counted). */
export async function waitedSince(since: unknown, q: Queryable = db, today = todayIso()): Promise<number> {
  const cal = await loadCalendar(q);
  const day = kuwaitDay(since);
  return day >= today ? 0 : cal.workdays(addDays(day, 1), today);
}

const stateOf = (days: number, sla: RequestSla): FollowUpRequest['state'] =>
  days >= sla.final ? 'final' : days >= sla.escalate ? 'escalated' : days >= sla.remind ? 'reminded' : 'on_time';

async function ladderRole(q: Queryable, key: 'ibe' | 'ceo'): Promise<{ id: number; name: string } | null> {
  const { rows } = await q.query(`SELECT u.id, u.name FROM ladder_roles l JOIN users u ON u.id = l.user_id WHERE l.[key] = $1 AND u.active = 1`, [key]);
  return rows[0] ?? null;
}

/** The line manager of an account, from the staff directory (both linked by email). */
async function lineManager(q: Queryable, userId: number): Promise<{ id: number; name: string } | null> {
  const { rows } = await q.query(
    `SELECT mu.id, mu.name FROM users u
       JOIN staff s ON lower(s.email) = lower(u.email)
       JOIN staff m ON m.id = s.manager_id
       JOIN users mu ON lower(mu.email) = lower(m.email)
      WHERE u.id = $1 AND mu.active = 1 AND mu.id <> u.id`,
    [userId],
  );
  return rows[0] ?? null;
}

const names = async (q: Queryable, ids: number[]): Promise<string[]> =>
  ids.length ? (await q.query('SELECT name FROM users WHERE id IN (SELECT CAST(value AS INT) FROM OPENJSON($1)) ORDER BY name', [ids])).rows.map((r) => r.name as string) : [];

/** Who a request waits for, and who is told at each later step. */
interface Route {
  waiting: number[];
  waitingFor: string;
  escalateTo: number[];
  escalateName: string;
  finalTo: number[];
  finalName: string;
}

async function routeFor(q: Queryable, r: { kind: FollowUpRequest['kind']; stage: string | null; projectId: number }): Promise<Route> {
  const ibe = await ladderRole(q, 'ibe');
  const ceo = await ladderRole(q, 'ceo');
  const pmo = await changeApprovers(q);
  if (r.kind === 'change' && r.stage === 'head') {
    const { rows } = await q.query(
      `SELECT u.id, u.name FROM projects p JOIN departments d ON d.id = p.department_id JOIN users u ON u.id = d.head_user_id WHERE p.id = $1 AND u.active = 1`,
      [r.projectId],
    );
    const head = rows[0] ?? null;
    const boss = head ? await lineManager(q, head.id) : null;
    return {
      waiting: head ? [head.id] : pmo,
      waitingFor: head ? head.name : 'PMO',
      escalateTo: [...pmo, ...(boss ? [boss.id] : [])],
      escalateName: boss ? `PMO, ${boss.name}` : 'PMO',
      finalTo: pmo,
      finalName: 'PMO (may decide for the head)',
    };
  }
  if (r.kind === 'deadline') {
    const pm = await deciders(q, r.projectId);
    const { rows } = await q.query(
      `SELECT u.id FROM projects p JOIN departments d ON d.id = p.department_id JOIN users u ON u.id = d.head_user_id WHERE p.id = $1 AND u.active = 1`,
      [r.projectId],
    );
    const closing = await closers(q);
    return {
      waiting: pm,
      waitingFor: (await names(q, pm)).join(', ') || 'Project manager',
      escalateTo: [...rows.map((x) => x.id as number), ...closing],
      escalateName: 'Department head, PMO',
      finalTo: ibe ? [ibe.id] : [],
      finalName: ibe?.name ?? 'IBE',
    };
  }
  // A change request at the PMO's step, or a project closure: the PMO, then IBE, then the CEO.
  const waiting = r.kind === 'closure' ? await closers(q) : pmo;
  return {
    waiting,
    waitingFor: 'PMO',
    escalateTo: ibe ? [ibe.id] : [],
    escalateName: ibe?.name ?? 'IBE',
    finalTo: ceo ? [ceo.id] : [],
    finalName: ceo?.name ?? 'CEO',
  };
}

/** Every request waiting for a decision, with its route and how long it has waited. */
export async function pendingRequests(q: Queryable = db, today = todayIso()): Promise<(FollowUpRequest & { route: Route })[]> {
  const sla = await loadSla(q);
  const cal = await loadCalendar(q);
  const waited = (since: unknown) => {
    const day = kuwaitDay(since);
    return day >= today ? 0 : cal.workdays(addDays(day, 1), today);
  };
  const out: (FollowUpRequest & { route: Route })[] = [];
  const { rows: cr } = await q.query(
    `SELECT c.id, c.seq, c.project_id, c.description, c.stage, c.status, c.requested_at, c.head_at, c.requested_by, u.name AS requested_by_name, p.code, p.name, p.department_id
       FROM change_requests c JOIN projects p ON p.id = c.project_id LEFT JOIN users u ON u.id = c.requested_by
      WHERE c.status IN ('pending', 'on_hold') AND p.archived = 0 ORDER BY c.requested_at`,
  );
  for (const r of cr) {
    const since = r.stage === 'pmo' && r.head_at ? r.head_at : r.requested_at;
    const route = await routeFor(q, { kind: 'change', stage: r.stage, projectId: r.project_id });
    // A request put on hold is waiting on purpose: it is listed, never chased.
    const days = r.status === 'on_hold' ? 0 : waited(since);
    out.push({
      kind: 'change',
      id: r.id,
      code: `CR-${String(r.seq).padStart(3, '0')}`,
      title: r.description,
      projectId: r.project_id,
      projectCode: r.code,
      projectName: r.name,
      departmentId: r.department_id,
      taskId: null,
      requestedBy: r.requested_by ?? null,
      requestedByName: r.requested_by_name ?? null,
      requestedAt: new Date(r.requested_at).toISOString(),
      stage: r.stage,
      onHold: r.status === 'on_hold',
      waitingFor: route.waitingFor,
      waitingSince: new Date(since).toISOString(),
      days,
      state: r.status === 'on_hold' ? 'on_time' : stateOf(days, sla),
      escalatedTo: days >= sla.final ? route.finalName : days >= sla.escalate ? route.escalateName : null,
      route,
    });
  }
  const { rows: dl } = await q.query(
    `SELECT c.id, c.task_id, c.from_date, c.to_date, c.reason, c.requested_at, c.requested_by, u.name AS requested_by_name, t.name AS task_name, t.code AS task_code,
            t.project_id, p.code, p.name, p.department_id
       FROM deadline_changes c JOIN tasks t ON t.id = c.task_id JOIN projects p ON p.id = t.project_id LEFT JOIN users u ON u.id = c.requested_by
      WHERE c.status = 'pending' AND p.archived = 0 ORDER BY c.requested_at`,
  );
  for (const r of dl) {
    const route = await routeFor(q, { kind: 'deadline', stage: null, projectId: r.project_id });
    const days = waited(r.requested_at);
    out.push({
      kind: 'deadline',
      id: r.id,
      code: r.task_code ?? '',
      title: `${r.task_name}: ${String(r.from_date).slice(0, 10)} → ${String(r.to_date).slice(0, 10)}`,
      projectId: r.project_id,
      projectCode: r.code,
      projectName: r.name,
      departmentId: r.department_id,
      taskId: r.task_id,
      requestedBy: r.requested_by ?? null,
      requestedByName: r.requested_by_name ?? null,
      requestedAt: new Date(r.requested_at).toISOString(),
      stage: 'pm',
      onHold: false,
      waitingFor: route.waitingFor,
      waitingSince: new Date(r.requested_at).toISOString(),
      days,
      state: stateOf(days, sla),
      escalatedTo: days >= sla.final ? route.finalName : days >= sla.escalate ? route.escalateName : null,
      route,
    });
  }
  const { rows: cl } = await q.query(
    `SELECT c.id, c.project_id, c.note, c.created_at, c.requested_by, u.name AS requested_by_name, p.code, p.name, p.department_id
       FROM closure_requests c JOIN projects p ON p.id = c.project_id LEFT JOIN users u ON u.id = c.requested_by
      WHERE c.status = 'pending' ORDER BY c.created_at`,
  );
  for (const r of cl) {
    const route = await routeFor(q, { kind: 'closure', stage: null, projectId: r.project_id });
    const days = waited(r.created_at);
    out.push({
      kind: 'closure',
      id: r.id,
      code: r.code,
      title: r.note || r.name,
      projectId: r.project_id,
      projectCode: r.code,
      projectName: r.name,
      departmentId: r.department_id,
      taskId: null,
      requestedBy: r.requested_by ?? null,
      requestedByName: r.requested_by_name ?? null,
      requestedAt: new Date(r.created_at).toISOString(),
      stage: 'pmo',
      onHold: false,
      waitingFor: route.waitingFor,
      waitingSince: new Date(r.created_at).toISOString(),
      days,
      state: stateOf(days, sla),
      escalatedTo: days >= sla.final ? route.finalName : days >= sla.escalate ? route.escalateName : null,
      route,
    });
  }
  return out;
}

/** The PMO's overview: the requests, and the open escalations with how long each has waited. */
export async function followUp(q: Queryable = db, today = todayIso()): Promise<FollowUp> {
  const sla = await loadSla(q);
  const requests = (await pendingRequests(q, today)).map(({ route: _route, ...r }) => r);
  const cal = await loadCalendar(q);
  const { rows } = await q.query(
    `SELECT e.id, e.task_id, e.level, e.to_name, e.note, e.raised_at, t.name AS task_name, t.code AS task_code, t.end_date, t.project_id, p.code, p.name, p.department_id
       FROM escalations e JOIN tasks t ON t.id = e.task_id JOIN projects p ON p.id = t.project_id
      WHERE e.resolved_at IS NULL AND p.archived = 0 AND p.health <> 'done' AND t.status NOT IN ('done', 'cancelled')
      ORDER BY e.raised_at`,
  );
  // Only the highest open step of each milestone: the lower ones are the same escalation.
  const top = new Map<number, (typeof rows)[number]>();
  for (const r of rows) {
    const cur = top.get(r.task_id);
    if (!cur || r.level > cur.level || (r.level === cur.level && r.id > cur.id)) top.set(r.task_id, r);
  }
  const escalations = [...top.values()].map((r) => {
    const day = kuwaitDay(r.raised_at);
    return {
      id: r.id as number,
      taskId: r.task_id as number,
      taskName: r.task_name as string,
      taskCode: (r.task_code as string) ?? '',
      dueDate: String(r.end_date).slice(0, 10),
      projectId: r.project_id as number,
      projectCode: r.code as string,
      projectName: r.name as string,
      departmentId: r.department_id as number,
      level: r.level as number,
      toName: r.to_name as string,
      note: (r.note as string) ?? null,
      raisedAt: new Date(r.raised_at).toISOString(),
      days: day >= today ? 0 : cal.workdays(addDays(day, 1), today),
    };
  });
  return { sla, requests, escalations };
}

/**
 * One pass: for each request waiting long enough, the reminder, the escalation and the last step are each sent
 * once (the notifications are keyed by request, step and the day the wait started). Safe to run often.
 */
export async function followUpRequests(today = todayIso()): Promise<{ reminded: number; escalated: number; final: number }> {
  const sla = await loadSla(db);
  let reminded = 0;
  let escalated = 0;
  let final = 0;
  for (const r of await pendingRequests(db, today)) {
    if (r.onHold) continue;
    const key = `rq:${r.kind}:${r.id}:${r.stage}:${kuwaitDay(r.waitingSince)}`;
    const project = `${r.projectCode} ${r.projectName}`.trim();
    const data = { what: r.kind, code: r.code, name: r.title, project, days: r.days, waitingFor: r.route.waitingFor, by: 'PMO assistant' };
    const base = { projectId: r.projectId, taskId: r.taskId ?? undefined };
    if (r.days >= sla.remind && r.route.waiting.length) {
      await notify(db, r.route.waiting, { kind: 'request.reminder', ...base, data, dedupe: `${key}:remind` });
      reminded += 1;
    }
    if (r.days >= sla.escalate && r.route.escalateTo.length) {
      await notify(db, r.route.escalateTo, { kind: 'request.escalated', ...base, data: { ...data, step: 'escalate', to: r.route.escalateName }, dedupe: `${key}:escalate` });
      escalated += 1;
    }
    if (r.days >= sla.final && r.route.finalTo.length) {
      await notify(db, r.route.finalTo, { kind: 'request.escalated', ...base, data: { ...data, step: 'final', to: r.route.finalName }, dedupe: `${key}:final` });
      final += 1;
    }
  }
  return { reminded, escalated, final };
}
