import { Router } from 'express';
import { db } from '../db';
import { HttpError, can, route } from '../auth';
import { logActivity } from '../service';
import { notify } from '../notify';
import { idParam, optInt } from '../validate';
import { assertCanOwn, assertComplete, createProject, readNewProject } from './projects';
import type { ProjectRequest } from '../../shared/types';

// A program manager's request for a new project in their program, and the PMO's decision on it. Nothing exists in
// the portfolio until the PMO approves: then the project is created from the form kept with the request.

export const projectRequestsRouter = Router();

const SELECT = `
  SELECT r.id, r.dimension_id, r.initiative_id, r.name, r.body, r.status, r.note, r.project_id, r.created_at, r.decided_at,
         r.requested_by, ru.name AS requested_by_name, du.name AS decided_by_name,
         d.name AS program, c.name AS portfolio, i.name AS plan_project
    FROM project_requests r
    JOIN users ru ON ru.id = r.requested_by
    LEFT JOIN users du ON du.id = r.decided_by
    JOIN dimensions d ON d.id = r.dimension_id
    JOIN capabilities c ON c.id = d.capability_id
    LEFT JOIN initiatives i ON i.id = r.initiative_id`;

function mapRequest(r: any): ProjectRequest {
  const b = (() => {
    try {
      return JSON.parse(r.body);
    } catch {
      return {};
    }
  })();
  return {
    id: r.id,
    dimensionId: r.dimension_id,
    initiativeId: r.initiative_id ?? null,
    name: r.name,
    program: r.program,
    portfolio: r.portfolio,
    planProject: r.plan_project ?? null,
    departmentId: Number(b.departmentId) || null,
    managerId: Number(b.managerId) || null,
    sponsor: b.sponsor ?? null,
    startDate: b.startDate ?? null,
    endDate: b.endDate ?? null,
    description: b.description ?? null,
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

/**
 * The PMO: every request waiting, and those decided in the last 30 days. Anyone else: their own requests and those
 * in the programs and portfolios they manage. ?programId= narrows to one program.
 */
projectRequestsRouter.get(
  '/project-requests',
  route(async (req, res) => {
    const me = req.user!.id;
    const programId = optInt(req.query.programId, 'Program');
    const pmo = can(req, 'projects.edit_all');
    const { rows } = await db.query(
      `${SELECT}
        WHERE (r.status = 'pending' OR r.created_at > DATEADD(day, -30, SYSDATETIMEOFFSET()))
          AND ($1 IS NULL OR r.dimension_id = $1)
          AND ($2 = 1 OR r.requested_by = $3 OR d.manager_user_id = $3 OR c.manager_user_id = $3)
        ORDER BY CASE WHEN r.status = 'pending' THEN 0 ELSE 1 END, r.created_at DESC`,
      [programId ?? null, pmo ? 1 : 0, me],
    );
    res.json(rows.map(mapRequest));
  }),
);

/** The PMO approves (the project is created, run by the owner named in the request) or rejects with a reason. */
projectRequestsRouter.post(
  '/project-requests/:id/decide',
  route(async (req, res) => {
    if (!can(req, 'projects.edit_all')) throw new HttpError(403, 'Only the PMO approves a new project.');
    const id = idParam(req.params.id);
    const approve = req.body?.approve === true;
    const note = typeof req.body?.note === 'string' ? req.body.note.trim().slice(0, 1000) : '';
    const { rows } = await db.query(`${SELECT} WHERE r.id = $1`, [id]);
    const r = rows[0];
    if (!r) throw new HttpError(404, 'Request not found.');
    if (r.status !== 'pending') throw new HttpError(409, 'This request has already been decided.');
    const me = req.user!;
    if (!approve) {
      if (note.length < 3) throw new HttpError(400, 'Give the reason for rejecting it.');
      const { rowCount: done } = await db.query(
        "UPDATE project_requests SET status = 'rejected', decided_by = $2, decided_at = SYSDATETIMEOFFSET(), note = $3 WHERE id = $1 AND status = 'pending'",
        [id, me.id, note],
      );
      if (!done) throw new HttpError(409, 'This request has already been decided.');
      await logActivity(db, null, me.id, 'project.request_rejected', { requestId: id, name: r.name, note });
      await notify(db, [r.requested_by], { kind: 'project.request_decided', data: { decision: 'reject', name: r.name, by: me.name, reason: note, dimensionId: r.dimension_id } }, me.id);
      return void res.json({ ok: true });
    }

    // Created now as it was asked for, by the one who asked: the plan project still free, the owner still able to run it.
    const b = JSON.parse(r.body);
    const { name, startDate, endDate, departmentId } = readNewProject(b);
    const { rows: dep } = await db.query('SELECT head_user_id FROM departments WHERE id = $1', [departmentId]);
    if (!dep[0]) throw new HttpError(409, 'The department of this request no longer exists: reject it and ask for a new one.');
    if (r.initiative_id) {
      const { rows: taken } = await db.query('SELECT 1 FROM projects WHERE initiative_id = $1 AND archived = 0', [r.initiative_id]);
      if (taken.length) throw new HttpError(409, 'Its plan project has been started since: reject this request.');
    }
    const managerId = Number(b.managerId) || r.requested_by;
    await assertCanOwn(managerId, r.requested_by);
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
          [id, me.id, note || null],
        );
        if (!claimed) throw new HttpError(409, 'This request has already been decided.');
      },
      after: async (q, pid) => {
        await q.query('UPDATE project_requests SET project_id = $2 WHERE id = $1', [id, pid]);
      },
    });
    await logActivity(db, projectId, me.id, 'project.request_approved', { requestId: id, name });
    await notify(db, [r.requested_by], { kind: 'project.request_decided', projectId, data: { decision: 'approve', name, by: me.name, dimensionId: r.dimension_id } }, me.id);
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
