import { Router } from 'express';
import { db } from '../db';
import { HttpError, can, route } from '../auth';
import { logActivity } from '../service';
import { notify } from '../notify';
import { permissionsOf } from '../roles';
import { idParam, optInt } from '../validate';
import { assertCanOwn, assertComplete, createProject, pmoIds, readNewProject } from './projects';
import { formOf, requestOf } from './projectDrafts';
import { MANAGERS_JOIN, MANAGERS_SQL, chainOf, tellApprovers, waitsFor } from '../projectApproval';
import { ONLY_ACCEPT, actsFor } from '../delegate';
import { approverAt, stepsOf, waitsAt } from '../../shared/approvals';
import type { Approval, ApprovalChain, ApprovalStep } from '../../shared/approvals';
import type { ProjectRequest } from '../../shared/types';

// A new project waits to be accepted before it exists (shared/approvals.ts). Under the transformation plan it is a
// request here, accepted by its program's manager, then its portfolio's, then the PMO: the acceptances on the way are
// kept with the form, in body ("approvals"). Outside the plan it waits for the PMO alone, in the draft of the one who
// asked (routes/projectDrafts.ts). Either way the project is created, from the form kept, when the PMO accepts, and
// shows nowhere before that. Anyone whose turn it is may reject it instead, with a reason.

export const projectRequestsRouter = Router();

const SELECT = `
  SELECT r.id, r.dimension_id, r.initiative_id, r.name, r.body, r.status, r.note, r.project_id, r.created_at, r.decided_at,
         r.requested_by, ru.name AS requested_by_name, du.name AS decided_by_name,
         d.name AS program, c.name AS portfolio, i.name AS plan_project, ${MANAGERS_SQL}
    FROM project_requests r
    JOIN users ru ON ru.id = r.requested_by
    LEFT JOIN users du ON du.id = r.decided_by
    JOIN dimensions d ON d.id = r.dimension_id
    JOIN capabilities c ON c.id = d.capability_id
    ${MANAGERS_JOIN}
    LEFT JOIN initiatives i ON i.id = r.initiative_id`;

const DIRECT = `
  SELECT f.id, f.user_id, f.body, u.name AS requested_by_name FROM project_drafts f JOIN users u ON u.id = f.user_id`;

const parse = (text: string): any => {
  try {
    return JSON.parse(text);
  } catch {
    return {};
  }
};

/** The acceptances so far; null for a request made before the chain existed (it waits for the PMO, as it did). */
const approvalsOf = (b: any): Approval[] | null => (Array.isArray(b.approvals) ? (b.approvals as Approval[]) : null);

const managersOf = (r: any) => ({
  managerId: (r.program_manager ?? null) as number | null,
  managerName: (r.program_manager_name ?? null) as string | null,
  portfolioManagerId: (r.portfolio_manager ?? null) as number | null,
  portfolioManagerName: (r.portfolio_manager_name ?? null) as string | null,
});

const chainOfRow = (r: any, b: any): ApprovalChain => chainOf(r.requested_by, managersOf(r), approvalsOf(b));

/** Whether this step is this person's to decide. */
const isMine = (c: ApprovalChain, step: ApprovalStep, me: number, pmo: boolean) => (step === 'pmo' ? pmo : approverAt(c, step) === me);

/**
 * Whether this step is this person's in the CEO's place: it waits for the CEO as a manager, they are the one named to
 * approve for the CEO (ceoId), and the request is not their own.
 */
const isBehalf = (c: ApprovalChain, step: ApprovalStep, me: number, ceoId: number | null) =>
  step !== 'pmo' && ceoId !== null && approverAt(c, step) === ceoId && ceoId !== me && c.requestedBy !== me;

const formFields = (b: any) => ({
  departmentId: Number(b.departmentId) || null,
  managerId: Number(b.managerId) || null,
  sponsor: b.sponsor ?? null,
  startDate: b.startDate ?? null,
  endDate: b.endDate ?? null,
  description: b.description ?? null,
});

function mapRequest(r: any, me: number, pmo: boolean, pmos: Set<number>, ceoId: number | null): ProjectRequest {
  const b = parse(r.body);
  const chain = chainOfRow(r, b);
  const step = r.status === 'pending' ? waitsAt(chain) : null;
  const m = managersOf(r);
  return {
    source: 'plan',
    id: r.id,
    dimensionId: r.dimension_id,
    initiativeId: r.initiative_id ?? null,
    name: r.name,
    program: r.program,
    portfolio: r.portfolio,
    planProject: r.plan_project ?? null,
    waitsAt: step,
    waitsFor: step ? waitsFor(managersOf(r), step) : null,
    mine: step ? isMine(chain, step, me, pmo) || isBehalf(chain, step, me, ceoId) : false,
    ...(step && !isMine(chain, step, me, pmo) && isBehalf(chain, step, me, ceoId) ? { onBehalf: true } : {}),
    steps: stepsOf(chain, { program: m.managerName, portfolio: m.portfolioManagerName }, r.status === 'pending', pmos.has(r.requested_by)),
    ...formFields(b),
    status: r.status,
    note: r.note ?? null,
    projectId: r.project_id ?? null,
    requestedBy: r.requested_by,
    requestedByName: r.requested_by_name,
    decidedByName: r.decided_by_name ?? null,
    createdAt: new Date(r.created_at).toISOString(),
    decidedAt: r.decided_at ? new Date(r.decided_at).toISOString() : null,
  };
}

/** A project outside the plan, waiting for the PMO in its author's draft (or rejected there). */
function mapDirect(f: any, pmo: boolean): ProjectRequest | null {
  const sent = requestOf(parse(f.body));
  if (!sent) return null;
  const waits = sent.status === 'pending';
  return {
    source: 'direct',
    id: f.id,
    dimensionId: null,
    initiativeId: null,
    name: sent.name,
    program: null,
    portfolio: null,
    planProject: null,
    waitsAt: waits ? 'pmo' : null,
    waitsFor: null,
    mine: waits && pmo,
    steps: waits ? [{ step: 'pmo', state: 'now', name: null }] : [],
    ...formFields(sent.payload ?? {}),
    status: sent.status,
    note: sent.note ?? null,
    projectId: null,
    requestedBy: f.user_id,
    requestedByName: f.requested_by_name,
    decidedByName: sent.decidedByName ?? null,
    createdAt: sent.sentAt,
    decidedAt: sent.decidedAt ?? null,
  };
}

/**
 * The PMO: every request waiting (whoever it waits for), and those decided in the last 30 days. Anyone else: their
 * own requests and those in the programs and portfolios they manage (and, for the one who approves in the CEO's
 * place, those the CEO manages). ?programId= narrows to one program; without it the PMO also gets the projects
 * outside the plan that wait for it.
 */
async function listRequests(me: number, pmo: boolean, programId: number | null): Promise<ProjectRequest[]> {
  const ceoId = (await actsFor(db, me))?.id ?? null;
  const { rows } = await db.query(
    `${SELECT}
      WHERE (r.status = 'pending' OR r.created_at > DATEADD(day, -30, SYSDATETIMEOFFSET()))
        AND ($1 IS NULL OR r.dimension_id = $1)
        AND ($2 = 1 OR r.requested_by = $3 OR d.manager_user_id IN ($3, $4) OR c.manager_user_id IN ($3, $4))
      ORDER BY CASE WHEN r.status = 'pending' THEN 0 ELSE 1 END, r.created_at DESC`,
    [programId, pmo ? 1 : 0, me, ceoId ?? -1],
  );
  const pmos = new Set(rows.length ? await pmoIds() : []);
  const out = rows.map((r) => mapRequest(r, me, pmo, pmos, ceoId));
  if (pmo && !programId) {
    const { rows: direct } = await db.query(`${DIRECT} WHERE JSON_VALUE(f.body, '$.request.status') IN ('pending', 'rejected') ORDER BY f.updated_at DESC`);
    const recent = Date.now() - 30 * 86_400_000;
    for (const f of direct) {
      const r = mapDirect(f, pmo);
      if (r && (r.status === 'pending' || Date.parse(r.decidedAt ?? r.createdAt) > recent)) out.push(r);
    }
    out.sort((a, b) => Number(a.status !== 'pending') - Number(b.status !== 'pending') || b.createdAt.localeCompare(a.createdAt));
  }
  return out;
}

/** The new projects that wait for this person's decision now ("Needs your action"). */
export async function requestsWaitingFor(me: number, pmo: boolean): Promise<ProjectRequest[]> {
  return (await listRequests(me, pmo, null)).filter((r) => r.mine);
}

projectRequestsRouter.get(
  '/project-requests',
  route(async (req, res) => {
    res.json(await listRequests(req.user!.id, can(req, 'projects.edit_all'), optInt(req.query.programId, 'Program') ?? null));
  }),
);

/**
 * The whole form of a request under the plan, as it was asked: read before accepting or rejecting it. For the same
 * people as the list: the PMO, the one who asked, and the managers of its program and its portfolio (the one who
 * approves in the CEO's place reads what the CEO would).
 */
projectRequestsRouter.get(
  '/project-requests/:id/form',
  route(async (req, res) => {
    const id = idParam(req.params.id);
    const ceoId = (await actsFor(db, req.user!.id))?.id ?? -1;
    const { rows } = await db.query(`${SELECT} WHERE r.id = $1 AND ($2 = 1 OR r.requested_by = $3 OR d.manager_user_id IN ($3, $4) OR c.manager_user_id IN ($3, $4))`, [id, can(req, 'projects.edit_all') ? 1 : 0, req.user!.id, ceoId]);
    if (!rows[0]) throw new HttpError(404, 'Request not found.');
    res.json(formOf(parse(rows[0].body)));
  }),
);

/** The same for a project outside the plan (it waits in its author's draft): the PMO, and the one who asked. */
projectRequestsRouter.get(
  '/project-requests/direct/:id/form',
  route(async (req, res) => {
    const id = idParam(req.params.id);
    const { rows } = await db.query(`${DIRECT} WHERE f.id = $1`, [id]);
    const f = rows[0];
    const body = f ? parse(f.body) : null;
    const sent = requestOf(body);
    if (!f || !sent || (!can(req, 'projects.edit_all') && f.user_id !== req.user!.id)) throw new HttpError(404, 'Request not found.');
    // While it waits, what was sent; rejected, the draft it went back to (the form as it is kept).
    const { request: _state, ...draft } = body;
    res.json(sent.payload ? formOf(sent.payload) : draft);
  }),
);

const noteOf = (body: any): string => (typeof body?.note === 'string' ? body.note.trim().slice(0, 1000) : '');

/** The project of a request under the plan, created as it was asked for, by the one who asked. */
async function createFromRequest(r: any, decider: { id: number; name: string }, note: string): Promise<number> {
  const b = parse(r.body);
  const { name, startDate, endDate, departmentId } = readNewProject(b);
  const { rows: dep } = await db.query('SELECT head_user_id FROM departments WHERE id = $1', [departmentId]);
  if (!dep[0]) throw new HttpError(409, 'The department of this request no longer exists: reject it and ask for a new one.');
  // A request for a plan project nobody had started keeps to that: started since, it cannot be accepted.
  const claims = !approvalsOf(b) || b.claims === true;
  if (r.initiative_id && claims) {
    const { rows: taken } = await db.query('SELECT 1 FROM projects WHERE initiative_id = $1 AND archived = 0', [r.initiative_id]);
    if (taken.length) throw new HttpError(409, 'Its plan project has been started since: reject this request.');
  }
  const managerId = Number(b.managerId) || r.requested_by;
  // Asked from a program's page, the project manager is someone who can run a project (or the one who asked).
  if (!approvalsOf(b) || b.programId) await assertCanOwn(managerId, r.requested_by);
  // A request made before the Risk Register and the beneficiary departments is approved as it was asked.
  // One made before the work plan was asked for, likewise.
  assertComplete(b, !Array.isArray(b.risks), !Array.isArray(b.tasks));
  const projectId = await createProject({
    b,
    name,
    startDate,
    endDate,
    departmentId,
    depHead: dep[0].head_user_id,
    managerId,
    initiativeId: r.initiative_id ?? null,
    dimensionId: r.initiative_id ? null : r.dimension_id,
    actor: { id: r.requested_by, name: r.requested_by_name },
    fromPlan: false,
    // Once only: a second approval at the same moment finds it decided.
    before: async (q) => {
      const { rowCount: claimed } = await q.query(
        "UPDATE project_requests SET status = 'approved', decided_by = $2, decided_at = SYSDATETIMEOFFSET(), note = $3 WHERE id = $1 AND status = 'pending'",
        [r.id, decider.id, note || null],
      );
      if (!claimed) throw new HttpError(409, 'This request has already been decided.');
    },
    after: async (q, pid) => {
      await q.query('UPDATE project_requests SET project_id = $2 WHERE id = $1', [r.id, pid]);
    },
  });
  await logActivity(db, projectId, decider.id, 'project.request_approved', { requestId: r.id, name });
  await notify(db, [r.requested_by], { kind: 'project.request_decided', projectId, data: { decision: 'approve', name, by: decider.name, dimensionId: r.dimension_id } }, decider.id);
  return projectId;
}

/**
 * Whoever the request waits for accepts it or rejects it with a reason. A manager's acceptance passes it on to the
 * next step; the PMO's creates the project. The PMO's own request needs no third step: it is created as soon as the
 * managers have accepted.
 */
projectRequestsRouter.post(
  '/project-requests/:id/decide',
  route(async (req, res) => {
    const id = idParam(req.params.id);
    const approve = req.body?.approve === true;
    const note = noteOf(req.body);
    const { rows } = await db.query(`${SELECT} WHERE r.id = $1`, [id]);
    const r = rows[0];
    if (!r) throw new HttpError(404, 'Request not found.');
    if (r.status !== 'pending') throw new HttpError(409, 'This request has already been decided.');
    const me = req.user!;
    const chain = chainOfRow(r, parse(r.body));
    const step = waitsAt(chain);
    // In the CEO's place: the step waits for the CEO, and this person is the one named to approve for them.
    const ceo = isMine(chain, step, me.id, can(req, 'projects.edit_all')) ? null : await actsFor(db, me.id);
    const behalf = ceo !== null && isBehalf(chain, step, me.id, ceo.id);
    if (!behalf && !isMine(chain, step, me.id, can(req, 'projects.edit_all'))) {
      const who = waitsFor(managersOf(r), step);
      throw new HttpError(403, step === 'pmo' ? 'It waits for the PMO: only the PMO gives the last approval of a new project.' : `It waits for ${who ?? 'someone else'}: only they accept or reject it now.`);
    }
    if (!approve) {
      if (behalf) throw new HttpError(403, ONLY_ACCEPT);
      if (note.length < 3) throw new HttpError(400, 'Give the reason for rejecting it.');
      const { rowCount: done } = await db.query(
        "UPDATE project_requests SET status = 'rejected', decided_by = $2, decided_at = SYSDATETIMEOFFSET(), note = $3 WHERE id = $1 AND status = 'pending'",
        [id, me.id, note],
      );
      if (!done) throw new HttpError(409, 'This request has already been decided.');
      await logActivity(db, null, me.id, 'project.request_rejected', { requestId: id, name: r.name, note, step });
      await notify(db, [r.requested_by], { kind: 'project.request_decided', data: { decision: 'reject', name: r.name, by: me.name, reason: note, dimensionId: r.dimension_id } }, me.id);
      return void res.json({ ok: true });
    }

    if (step !== 'pmo') {
      // The manager's acceptance is written with the form, once: read again under a lock, so two at the same
      // moment (or a withdrawal) cannot both go through.
      const next = await db.tx(async (q) => {
        const { rows: now } = await q.query("SELECT body FROM project_requests WITH (UPDLOCK) WHERE id = $1 AND status = 'pending'", [id]);
        if (!now[0]) throw new HttpError(409, 'This request has already been decided.');
        const b = parse(now[0].body);
        const fresh = chainOfRow(r, b);
        if (waitsAt(fresh) !== step) throw new HttpError(409, 'This step has already been accepted.');
        if (behalf && !isBehalf(fresh, step, me.id, ceo!.id)) throw new HttpError(409, 'This step no longer waits for the CEO.');
        const approvals: Approval[] = [...(fresh.approvals ?? []), { step, userId: me.id, name: me.name, at: new Date().toISOString(), ...(behalf ? { forUserId: ceo!.id, forName: ceo!.name } : {}) }];
        const body = JSON.stringify({ ...b, approvals });
        await q.query('UPDATE project_requests SET body = $2 WHERE id = $1', [id, body]);
        r.body = body;
        return waitsAt({ ...fresh, approvals });
      });
      await logActivity(db, null, me.id, 'project.request_accepted', { requestId: id, name: r.name, step, ...(behalf ? { onBehalfOf: ceo!.id, onBehalfOfName: ceo!.name } : {}) });
      // The CEO hears what was accepted in their place.
      if (behalf) await notify(db, [ceo!.id], { kind: 'approval.on_behalf', data: { what: 'project', name: r.name, by: me.name, dimensionId: r.dimension_id } }, me.id);
      const by = behalf ? `${me.name} (on behalf of the CEO)` : me.name;
      const byPmo = (await permissionsOf(db, r.requested_by)).includes('projects.edit_all');
      if (!(next === 'pmo' && byPmo)) {
        const after = chainOfRow(r, parse(r.body));
        await tellApprovers(after, next, { id, source: 'plan', name: r.name, program: r.program, dimensionId: r.dimension_id, by: r.requested_by_name, byId: r.requested_by });
        // The one who asked follows it: who accepted, and whom it waits for now.
        await notify(db, [r.requested_by], { kind: 'project.request_decided', data: { decision: 'step', name: r.name, by, next, nextName: waitsFor(managersOf(r), next), dimensionId: r.dimension_id } }, me.id);
        return void res.json({ ok: true, waitsAt: next, waitsFor: waitsFor(managersOf(r), next) });
      }
    }

    const projectId = await createFromRequest(r, me, note);
    res.json({ ok: true, projectId });
  }),
);

/** The one who asked takes it back while it waits. */
projectRequestsRouter.delete(
  '/project-requests/:id',
  route(async (req, res) => {
    const id = idParam(req.params.id);
    const { rowCount } = await db.query(
      "UPDATE project_requests SET status = 'withdrawn', decided_at = SYSDATETIMEOFFSET() WHERE id = $1 AND requested_by = $2 AND status = 'pending'",
      [id, req.user!.id],
    );
    if (!rowCount) throw new HttpError(409, 'Only your own request, while it waits, can be withdrawn.');
    res.json({ ok: true });
  }),
);

/**
 * A project outside the plan (it waits in its author's draft): the PMO accepts it, and the project is created from
 * what was sent, or rejects it with a reason, and the draft is its author's again.
 */
projectRequestsRouter.post(
  '/project-requests/direct/:id/decide',
  route(async (req, res) => {
    if (!can(req, 'projects.edit_all')) throw new HttpError(403, 'Only the PMO accepts a new project.');
    const id = idParam(req.params.id);
    const approve = req.body?.approve === true;
    const note = noteOf(req.body);
    const { rows } = await db.query(`${DIRECT} WHERE f.id = $1`, [id]);
    const f = rows[0];
    const sent = f ? requestOf(parse(f.body)) : null;
    if (!f || !sent) throw new HttpError(404, 'Request not found.');
    if (sent.status !== 'pending') throw new HttpError(409, 'This request has already been decided.');
    const me = req.user!;
    const stillWaits = "JSON_VALUE(body, '$.request.status') = 'pending'";
    if (!approve) {
      if (note.length < 3) throw new HttpError(400, 'Give the reason for rejecting it.');
      const { request: _was, ...form } = parse(f.body);
      const rejected = { status: 'rejected', name: sent.name, sentAt: sent.sentAt, note, decidedBy: me.id, decidedByName: me.name, decidedAt: new Date().toISOString() };
      const { rowCount: done } = await db.query(`UPDATE project_drafts SET body = $2, updated_at = SYSDATETIMEOFFSET() WHERE id = $1 AND ${stillWaits}`, [id, JSON.stringify({ ...form, request: rejected })]);
      if (!done) throw new HttpError(409, 'This request has already been decided.');
      await logActivity(db, null, me.id, 'project.request_rejected', { draftId: id, name: sent.name, note, step: 'pmo' });
      await notify(db, [f.user_id], { kind: 'project.request_decided', data: { decision: 'reject', name: sent.name, by: me.name, reason: note } }, me.id);
      return void res.json({ ok: true });
    }

    const b = sent.payload ?? {};
    const { name, startDate, endDate, departmentId } = readNewProject(b);
    const { rows: dep } = await db.query('SELECT head_user_id FROM departments WHERE id = $1', [departmentId]);
    if (!dep[0]) throw new HttpError(409, 'The department of this request no longer exists: reject it and ask for a new one.');
    assertComplete(b);
    const projectId = await createProject({
      b,
      name,
      startDate,
      endDate,
      departmentId,
      depHead: dep[0].head_user_id,
      managerId: Number(b.managerId) || f.user_id,
      initiativeId: null,
      dimensionId: null,
      actor: { id: f.user_id, name: f.requested_by_name },
      fromPlan: false,
      // Once only, and the draft goes with the project it became.
      before: async (q) => {
        const { rowCount: claimed } = await q.query(`DELETE FROM project_drafts WHERE id = $1 AND ${stillWaits}`, [id]);
        if (!claimed) throw new HttpError(409, 'This request has already been decided.');
      },
    });
    await logActivity(db, projectId, me.id, 'project.request_approved', { draftId: id, name });
    await notify(db, [f.user_id], { kind: 'project.request_decided', projectId, data: { decision: 'approve', name, by: me.name } }, me.id);
    res.json({ ok: true, projectId });
  }),
);
