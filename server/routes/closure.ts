import { Router } from 'express';
import { db } from '../db';
import { HttpError, can, canGovernProject, canReadProject, canViewProject, requirePermission, route } from '../auth';
import { closers, notify } from '../notify';
import { assertKeyStakeholders, assertMilestonesDone, logActivity, resync, setClosureMilestone, signoffsOf } from '../service';
import { idParam, int, oneOf, optStr } from '../validate';
import { readExtras, writeExtras } from '../projectExtras';
import { TEMPLATES, cleanDelivery } from '../delivery';
import path from 'node:path';
import fs from 'node:fs';
import { releaseDependents } from '../projectDeps';
import { ONLY_ACCEPT, actsFor } from '../delegate';

// Closing a project. Nobody marks one finished alone: its owner (or its department head) asks, the people the PMO
// named for it sign the closure off, and a PMO admin (whoever holds "Approve project closure") decides. Approval is
// what sets the project to Closed.
export const closureRouter = Router();

/** Everyone on the team of a project hears that it is closed: those kept informed as much as those who worked on it. */
async function tellTeamClosed(projectId: number, name: string, by: { id: number; name: string }, not: (number | null)[]): Promise<void> {
  const { rows } = await db.query('SELECT user_id FROM project_members WHERE project_id = $1', [projectId]);
  const team = rows.map((r) => r.user_id as number).filter((u) => !not.includes(u));
  await notify(db, team, { kind: 'project.closed', projectId, data: { name, by: by.name } }, by.id);
}

const NO_SIGNERS = 'Nobody is named to sign off the closure of this project yet. The PMO names them on the project page (Closure sign-off).';

/** The PMO names who signs the closure of a project off: one person or several, from its key stakeholders only. */
closureRouter.put(
  '/projects/:id/signoff',
  requirePermission('projects.edit_all'),
  route(async (req, res) => {
    const projectId = idParam(req.params.id);
    const { rows: pr } = await db.query('SELECT name, stakeholders FROM projects WHERE id = $1', [projectId]);
    if (!pr[0]) throw new HttpError(404, 'Project not found.');
    if (!Array.isArray(req.body?.userIds)) throw new HttpError(400, 'The people who sign off must be a list.');
    const ids = [...new Set<number>(req.body.userIds.map((x: unknown) => int(x, 'Person')))];
    if (!ids.length) throw new HttpError(400, 'Name at least one person to sign off the closure.');
    if (ids.length > 30) throw new HttpError(400, 'At most 30 people sign a closure off.');
    const { rows: people } = await db.query('SELECT id FROM users WHERE active = 1 AND id IN (SELECT CAST(value AS INT) FROM OPENJSON($1))', [ids]);
    if (people.length !== ids.length) throw new HttpError(400, 'Everyone who signs off must have an active account.');
    await assertKeyStakeholders(db, ids, pr[0].stakeholders);
    const before = (await readExtras(db, projectId)).signoff;
    await db.tx(async (q) => {
      await writeExtras(q, projectId, { signoff: ids });
      await logActivity(q, projectId, req.user!.id, 'closure.signers', { userIds: ids });
    });
    // A closure already waiting: whoever was just added is asked now.
    const { rows: open } = await db.query(`SELECT id, requested_by FROM closure_requests WHERE project_id = $1 AND status = 'pending'`, [projectId]);
    if (open[0]) {
      const fresh = ids.filter((u) => !before.includes(u) && u !== open[0].requested_by);
      await notify(db, fresh, { kind: 'closure.signoff', projectId, data: { name: pr[0].name, by: req.user!.name, note: '' } }, req.user!.id);
    }
    res.json({ userIds: ids });
  }),
);

/** Those named to sign off who have not approved this request yet. */
async function waitingSigners(projectId: number, requestId: number, createdAt: unknown): Promise<{ userId: number; name: string }[]> {
  const signers = (await readExtras(db, projectId)).signoff;
  const said = await signoffsOf(db, projectId, requestId, String(createdAt), signers);
  return said.filter((x) => signers.includes(x.userId) && x.decision !== 'approve');
}

/** Everything waiting for a decision, for the people who decide. */
closureRouter.get(
  '/closure-requests/pending',
  requirePermission('projects.approve_close'),
  route(async (_req, res) => {
    const { rows } = await db.query(
      `SELECT c.id, c.note, c.created_at, c.project_id, c.delivery_url, c.delivery_file_name, c.report_file_name, c.checklist_file_name, p.code, p.name, p.name_ar, p.progress, p.stage, p.health,
              u.name AS requested_by_name,
              (SELECT COUNT(*) FROM tasks t WHERE t.project_id = p.id AND t.kind = 'milestone' AND t.not_required = 0
                 AND t.status NOT IN ('done', 'cancelled') AND (t.system_key IS NULL OR t.system_key <> 'closure_docs')) AS open_milestones
         FROM closure_requests c JOIN projects p ON p.id = c.project_id LEFT JOIN users u ON u.id = c.requested_by
        WHERE c.status = 'pending' ORDER BY c.created_at`,
    );
    const signoffs = new Map<number, Awaited<ReturnType<typeof signoffsOf>>>();
    for (const r of rows) signoffs.set(r.id, await signoffsOf(db, r.project_id, r.id, r.created_at, (await readExtras(db, r.project_id)).signoff));
    res.json(
      rows.map((r) => ({
        id: r.id,
        signoffs: signoffs.get(r.id) ?? [],
        projectId: r.project_id,
        projectCode: r.code,
        projectName: r.name,
        projectNameAr: r.name_ar,
        progress: r.progress,
        openMilestones: r.open_milestones,
        note: r.note,
        deliveryUrl: r.delivery_url ?? null,
        deliveryFileName: r.delivery_file_name ?? null,
        reportFileName: r.report_file_name ?? null,
        checklistFileName: r.checklist_file_name ?? null,
        requestedByName: r.requested_by_name,
        createdAt: new Date(r.created_at).toISOString(),
      })),
    );
  }),
);

/** The project's owner, its department head or the PMO asks to close it. */
closureRouter.post(
  '/projects/:id/closure-request',
  route(async (req, res) => {
    const projectId = idParam(req.params.id);
    if (!(await canViewProject(req, projectId))) throw new HttpError(404, 'Project not found.');
    if (!(await canGovernProject(req, projectId))) {
      throw new HttpError(403, 'Only the project manager, the head of its department or the PMO can ask to close a project.');
    }
    const { rows: pr } = await db.query('SELECT name, stage, health FROM projects WHERE id = $1', [projectId]);
    if (pr[0].health === 'done') throw new HttpError(409, 'This project is already closed.');
    await assertMilestonesDone(db, projectId);
    // A project closes with the sign-off of the people named for it: the PMO names them first.
    const signers = (await readExtras(db, projectId)).signoff;
    if (!signers.length) throw new HttpError(400, NO_SIGNERS);
    const others = signers.filter((u) => u !== req.user!.id);
    // Whoever approves closures closes it at once (the same documents, kept as an approved closure), unless
    // someone else still has to sign it off: then it waits for them like any request.
    const direct = can(req, 'projects.approve_close') && others.length === 0;
    const note = optStr(req.body?.note, 'Note', 1000) ?? '';
    // A project does not finish without its closure report and its signed sign-off checklist.
    const delivery = cleanDelivery(req.body);
    let created;
    try {
      created = await db.query(
        `INSERT INTO closure_requests (project_id, requested_by, note, delivery_url, delivery_file_name, delivery_file_type, delivery_file,
            report_file_name, report_file_type, report_file, checklist_file_name, checklist_file_type, checklist_file, status, decided_by, decided_at)
         OUTPUT INSERTED.id
         VALUES ($1, $2, $3, $4, $5, $6, CAST($7 AS VARBINARY(MAX)), $8, $9, CAST($10 AS VARBINARY(MAX)), $11, $12, CAST($13 AS VARBINARY(MAX)), $14, $15, $16)`,
        [
          projectId, req.user!.id, note, delivery.url, delivery.file?.name ?? null, delivery.file?.type ?? null, delivery.file?.data ?? null,
          delivery.report.name, delivery.report.type, delivery.report.data, delivery.checklist.name, delivery.checklist.type, delivery.checklist.data,
          direct ? 'approved' : 'pending', direct ? req.user!.id : null, direct ? new Date() : null,
        ],
      );
    } catch (e) {
      if (/closure_one_pending_idx|unique/i.test((e as Error).message)) throw new HttpError(409, 'A request to close this project is already waiting for the PMO.');
      throw e;
    }
    // Asking to close is the sign-off of the one who asks, when they are named to sign.
    if (signers.includes(req.user!.id)) await logActivity(db, projectId, req.user!.id, 'closure.signoff', { requestId: created.rows[0].id, decision: 'approve', note: null, name: pr[0].name });
    if (direct) {
      await db.tx(async (q) => {
        await q.query(`UPDATE projects SET stage = 'closure', health = 'done', updated_at = SYSDATETIMEOFFSET() WHERE id = $1`, [projectId]);
        await setClosureMilestone(q, projectId, 'done');
        await resync(q, projectId);
        await logActivity(q, projectId, req.user!.id, 'closure.approved', { name: pr[0].name, note, direct: true, report: delivery.report.name, checklist: delivery.checklist.name });
      });
      await tellTeamClosed(projectId, pr[0].name, req.user!, []);
      await releaseDependents(projectId, req.user!.id);
      res.status(201).json({ id: created.rows[0].id, closed: true });
      return;
    }
    // The documents are in: the closure documents milestone waits for the PMO.
    await db.tx(async (q) => {
      await setClosureMilestone(q, projectId, 'in_progress');
      await resync(q, projectId);
    });
    await logActivity(db, projectId, req.user!.id, 'closure.requested', { name: pr[0].name, note, deliveryUrl: delivery.url, deliveryFile: delivery.file?.name ?? null, report: delivery.report.name, checklist: delivery.checklist.name });
    const delivered = [delivery.report.name, delivery.checklist.name, delivery.url ?? delivery.file?.name].filter(Boolean).join(', ');
    // The request reaches the people who sign it off, and the PMO.
    await notify(db, others, { kind: 'closure.signoff', projectId, data: { name: pr[0].name, by: req.user!.name, note, delivery: delivered } }, req.user!.id);
    await notify(db, (await closers(db)).filter((u) => !others.includes(u)), { kind: 'closure.requested', projectId, data: { name: pr[0].name, by: req.user!.name, note, delivery: delivered, signers: others.length } }, req.user!.id);
    res.status(201).json({ id: created.rows[0].id });
  }),
);

/**
 * A document of a closure request (?kind=report, checklist or delivery, the default): for whoever can see the project,
 * always as a download.
 */
closureRouter.get(
  '/closure-requests/:id/document',
  route(async (req, res) => {
    const id = idParam(req.params.id);
    const kind = oneOf(req.query.kind ?? 'delivery', 'Document', ['delivery', 'report', 'checklist'] as const);
    const { rows } = await db.query(`SELECT project_id, ${kind}_file_name AS name, ${kind}_file_type AS type, ${kind}_file AS data FROM closure_requests WHERE id = $1`, [id]);
    const c = rows[0];
    if (!c?.data || !(await canReadProject(req, c.project_id))) throw new HttpError(404, 'Document not found.');
    res.setHeader('Content-Type', c.type || 'application/octet-stream');
    res.setHeader('Content-Disposition', `attachment; filename="${String(c.name).replace(/[^A-Za-z0-9._ -]/g, '_')}"`);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.send(Buffer.from(c.data));
  }),
);

/** The templates of the closure documents, to download, fill in and attach. Any signed-in person. */
closureRouter.get(
  '/templates/:name',
  route(async (req, res) => {
    const t = TEMPLATES[String(req.params.name)];
    if (!t) throw new HttpError(404, 'Template not found.');
    const file = path.resolve(__dirname, '..', 'templates', t.file);
    const fallback = path.resolve(__dirname, '..', '..', '..', 'server', 'templates', t.file);
    const where = fs.existsSync(file) ? file : fallback;
    if (!fs.existsSync(where)) throw new HttpError(404, 'Template not found.');
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document');
    res.setHeader('Content-Disposition', `attachment; filename="${t.name}"`);
    res.sendFile(where);
  }),
);

/**
 * Someone named to sign the closure off approves it, or sends it back with the reason: a refusal returns the request
 * to the project manager, as a refusal by the PMO does. Once everyone has signed, the PMO hears that it is theirs.
 */
closureRouter.post(
  '/closure-requests/:id/signoff',
  route(async (req, res) => {
    const id = idParam(req.params.id);
    const decision = oneOf(req.body?.decision, 'Decision', ['approve', 'reject'] as const);
    const note = optStr(req.body?.note, 'Note', 1000);
    const { rows } = await db.query('SELECT c.id, c.project_id, c.status, c.requested_by, c.created_at, p.name AS project_name FROM closure_requests c JOIN projects p ON p.id = c.project_id WHERE c.id = $1', [id]);
    const c = rows[0];
    const me = req.user!.id;
    const signers = c ? (await readExtras(db, c.project_id)).signoff : [];
    // In the CEO's place ({ forCeo: true }): the CEO is named to sign, and this person is the one who approves for them.
    if (req.body?.forCeo === true) {
      const ceo = await actsFor(db, me);
      if (!c || !ceo || !signers.includes(ceo.id)) throw new HttpError(404, 'Request not found.');
      if (c.status !== 'pending') throw new HttpError(409, 'This request was already decided.');
      if (decision !== 'approve') throw new HttpError(403, ONLY_ACCEPT);
      if (c.requested_by === me) throw new HttpError(403, 'You cannot sign your own request off in the CEO\'s place.');
      const theirs = (await signoffsOf(db, c.project_id, id, c.created_at, signers)).find((x) => x.userId === ceo.id);
      if (theirs?.decision === 'approve') throw new HttpError(409, 'This closure is already signed off for the CEO.');
      await logActivity(db, c.project_id, me, 'closure.signoff', { requestId: id, decision, note, name: c.project_name, onBehalfOf: ceo.id, onBehalfOfName: ceo.name });
      await notify(db, [ceo.id], { kind: 'approval.on_behalf', projectId: c.project_id, data: { what: 'closure', name: c.project_name, by: req.user!.name } }, me);
      const left = await waitingSigners(c.project_id, id, c.created_at);
      if (!left.length) await notify(db, await closers(db), { kind: 'closure.signed', projectId: c.project_id, data: { name: c.project_name, by: `${req.user!.name} (on behalf of the CEO)` } }, me);
      return void res.json({ ok: true, waiting: left.length });
    }
    if (!c || !signers.includes(me)) throw new HttpError(404, 'Request not found.');
    if (c.status !== 'pending') throw new HttpError(409, 'This request was already decided.');
    if (decision === 'reject' && (note ?? '').trim().length < 5) throw new HttpError(400, 'Give the reason for not signing off.');
    const mine = (await signoffsOf(db, c.project_id, id, c.created_at, signers)).find((x) => x.userId === me);
    if (mine?.decision === 'approve') throw new HttpError(409, 'You have already signed this closure off.');
    if (decision === 'reject') {
      await db.tx(async (q) => {
        await q.query(`UPDATE closure_requests SET status = 'rejected', decided_by = $2, decided_at = SYSDATETIMEOFFSET(), decision_note = $3 WHERE id = $1 AND status = 'pending'`, [id, me, note]);
        await logActivity(q, c.project_id, me, 'closure.signoff', { requestId: id, decision, note, name: c.project_name });
        await setClosureMilestone(q, c.project_id, 'todo');
        await resync(q, c.project_id);
        await logActivity(q, c.project_id, me, 'closure.rejected', { name: c.project_name, note, signoff: true });
      });
      await notify(db, [c.requested_by, ...(await closers(db))], { kind: 'closure.decided', projectId: c.project_id, data: { name: c.project_name, decision: 'reject', by: req.user!.name, note } }, me);
      return void res.json({ ok: true, waiting: 0 });
    }
    await logActivity(db, c.project_id, me, 'closure.signoff', { requestId: id, decision, note, name: c.project_name });
    const waiting = await waitingSigners(c.project_id, id, c.created_at);
    // Everyone has signed: it is the PMO's to approve now.
    if (!waiting.length) await notify(db, await closers(db), { kind: 'closure.signed', projectId: c.project_id, data: { name: c.project_name, by: req.user!.name } }, me);
    res.json({ ok: true, waiting: waiting.length });
  }),
);

/**
 * A PMO admin approves (the project becomes Closed, once everyone named has signed it off) or rejects (it carries
 * on). Not their own request, unless it only waited for the sign-off of others.
 */
closureRouter.post(
  '/closure-requests/:id/decide',
  requirePermission('projects.approve_close'),
  route(async (req, res) => {
    const id = idParam(req.params.id);
    const decision = oneOf(req.body?.decision, 'Decision', ['approve', 'reject'] as const);
    const decisionNote = optStr(req.body?.note, 'Note', 1000);
    const { rows } = await db.query('SELECT c.*, p.name AS project_name FROM closure_requests c JOIN projects p ON p.id = c.project_id WHERE c.id = $1', [id]);
    const c = rows[0];
    if (!c) throw new HttpError(404, 'Request not found.');
    if (c.status !== 'pending') throw new HttpError(409, 'This request was already decided.');
    const signers = (await readExtras(db, c.project_id)).signoff;
    // Their own request waits only because others had to sign it off: with those in, it is theirs to finish.
    if (c.requested_by === req.user!.id && !signers.some((u) => u !== req.user!.id)) throw new HttpError(403, 'You cannot decide on your own request.');
    if (decision === 'approve') {
      await assertMilestonesDone(db, c.project_id);
      if (!signers.length) throw new HttpError(400, NO_SIGNERS);
      const waiting = await waitingSigners(c.project_id, id, c.created_at);
      if (waiting.length) throw new HttpError(409, `This closure still waits for the sign-off of: ${waiting.map((w) => w.name).join(', ')}.`);
    }
    await db.tx(async (q) => {
      await q.query(
        `UPDATE closure_requests SET status = $2, decided_by = $3, decided_at = SYSDATETIMEOFFSET(), decision_note = $4 WHERE id = $1`,
        [id, decision === 'approve' ? 'approved' : 'rejected', req.user!.id, decisionNote],
      );
      if (decision === 'approve') {
        await q.query(`UPDATE projects SET stage = 'closure', health = 'done', updated_at = SYSDATETIMEOFFSET() WHERE id = $1`, [c.project_id]);
        await setClosureMilestone(q, c.project_id, 'done');
      } else {
        await setClosureMilestone(q, c.project_id, 'todo');
      }
      await resync(q, c.project_id);
      await logActivity(q, c.project_id, req.user!.id, decision === 'approve' ? 'closure.approved' : 'closure.rejected', {
        name: c.project_name,
        note: decisionNote,
      });
    });
    await notify(db, [c.requested_by], {
      kind: 'closure.decided',
      projectId: c.project_id,
      data: { name: c.project_name, decision, by: req.user!.name, note: decisionNote },
    }, req.user!.id);
    if (decision === 'approve') {
      await tellTeamClosed(c.project_id, c.project_name, req.user!, [c.requested_by]);
      await releaseDependents(c.project_id, req.user!.id);
    }
    res.json({ ok: true });
  }),
);
