import { Router } from 'express';
import type { Request } from 'express';
import { db } from '../db';
import { HttpError, can, canManageAccounts, canViewProject, route } from '../auth';
import { logActivity } from '../service';
import { notify } from '../notify';
import { followUp, followUpRequests, loadSla, pendingRequests, saveSla } from '../requests';
import { date, idParam, oneOf } from '../validate';
import { todayIso } from '../../shared/dates';

// The PMO's Follow-up page: every request waiting for a decision and every open escalation, with how long each has
// waited. And, for everyone, the requests they made that still wait (My requests).

export const followUpPageRouter = Router();

/** The PMO (it decides and runs every project), the change approvers, the closure approvers and the system admins. */
export const watchesAll = (req: Request) =>
  can(req, 'projects.edit_all') || can(req, 'changes.approve') || can(req, 'projects.approve_close') || canManageAccounts(req);

followUpPageRouter.get(
  '/follow-up',
  route(async (req, res) => {
    if (!watchesAll(req)) throw new HttpError(403, 'The Follow-up page is for the PMO and the system admins.');
    res.json(await followUp(db, testDay(req.query.today) ?? todayIso()));
  }),
);

/** The tests move the day forward to see reminders and escalations build up; nobody else can. */
const testDay = (v: unknown) => (process.env.ALLOW_TEST_CLOCK === '1' && typeof v === 'string' ? date(v, 'Day') : undefined);

/** The reminders and escalations of waiting requests, now (they also run by themselves). The PMO only. */
followUpPageRouter.post(
  '/follow-up/run',
  route(async (req, res) => {
    if (!can(req, 'projects.edit_all')) throw new HttpError(403, 'Only the PMO runs the follow-up by hand.');
    res.json(await followUpRequests(testDay(req.body?.today) ?? todayIso()));
  }),
);

/** How many working days a request may wait before the reminder, the escalation and the last step: the PMO. */
followUpPageRouter.put(
  '/follow-up/sla',
  route(async (req, res) => {
    if (!can(req, 'projects.edit_all')) throw new HttpError(403, 'Only the PMO sets how long a request may wait.');
    const n = (v: unknown, what: string) => {
      const x = Number(v);
      if (!Number.isInteger(x) || x < 1 || x > 30) throw new HttpError(400, `${what}: a whole number of working days from 1 to 30.`);
      return x;
    };
    const sla = { remind: n(req.body?.remind, 'Reminder'), escalate: n(req.body?.escalate, 'Escalation'), final: n(req.body?.final, 'Last step') };
    if (!(sla.remind <= sla.escalate && sla.escalate <= sla.final)) throw new HttpError(400, 'The reminder comes first, then the escalation, then the last step.');
    const before = await loadSla(db);
    await saveSla(db, sla);
    await logActivity(db, null, req.user!.id, 'requests.sla_set', { from: before, to: sla });
    res.json(sla);
  }),
);

/** A nudge, now, to whoever a request waits for: the PMO, or the person who made the request. */
followUpPageRouter.post(
  '/follow-up/remind',
  route(async (req, res) => {
    const kind = oneOf(req.body?.kind, 'Request', ['change', 'deadline', 'closure'] as const);
    const id = idParam(String(req.body?.id ?? ''));
    const r = (await pendingRequests(db)).find((x) => x.kind === kind && x.id === id);
    if (!r) throw new HttpError(404, 'This request no longer waits for a decision.');
    if (!watchesAll(req) && r.requestedBy !== req.user!.id) throw new HttpError(403, 'The PMO, or whoever made the request, sends the reminder.');
    const to = r.route.waiting.filter((u) => u !== req.user!.id);
    if (!to.length) throw new HttpError(409, 'Nobody else to remind: it waits for you.');
    await notify(
      db,
      to,
      {
        kind: 'request.reminder',
        projectId: r.projectId,
        taskId: r.taskId ?? undefined,
        data: { what: r.kind, code: r.code, name: r.title, project: `${r.projectCode} ${r.projectName}`.trim(), days: r.days, waitingFor: r.waitingFor, by: req.user!.name },
        // One reminder a day by hand, however often the button is pressed.
        dedupe: `rq-manual:${kind}:${id}:${todayIso()}`,
      },
      req.user!.id,
    );
    await logActivity(db, r.projectId, req.user!.id, 'requests.reminded', { kind, id, code: r.code, to: r.waitingFor });
    res.json({ ok: true, to: r.waitingFor });
  }),
);

/** The requests this person made that still wait, with where each one is. */
followUpPageRouter.get(
  '/my-requests',
  route(async (req, res) => {
    res.json((await pendingRequests(db)).filter((r) => r.requestedBy === req.user!.id).map(({ route: _route, ...r }) => r));
  }),
);

/** Where the open requests of a project wait, and for how long: shown in the project's Changes tab. */
followUpPageRouter.get(
  '/projects/:id/requests-waiting',
  route(async (req, res) => {
    const projectId = idParam(req.params.id);
    if (!(await canViewProject(req, projectId))) throw new HttpError(404, 'Project not found.');
    const sla = await loadSla(db);
    res.json({ sla, requests: (await pendingRequests(db)).filter((r) => r.projectId === projectId).map(({ route: _route, ...r }) => r) });
  }),
);
