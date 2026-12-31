import { Router } from 'express';
import { db } from '../db';
import { HttpError, can, canEditProject, canGovernProject, canReadProject, route } from '../auth';
import { logActivity } from '../service';
import { notify } from '../notify';
import { idParam, oneOf, optDate, optStr, str } from '../validate';
import { loadSla, waitedSince } from '../requests';
import { CHANGE_SELECT, applyChange, changeApprovers, cleanChanges, headOf, loadChange, mapChange, nextSeq } from '../changes';
import { ONLY_ACCEPT, actsFor, onBehalfNote, standInOf } from '../delegate';
import { todayIso } from '../../shared/dates';
import type { ChangeArea } from '../../shared/types';

// The change process, step by step: anyone on the project asks (the change request form), the head of the
// project's department approves, the PMO gives the final approval, and the system applies the change. Each
// request stays in the project's change log.
export const changesRouter = Router();

const AREAS: ChangeArea[] = ['scope', 'cost', 'schedule'];

/** The project's change log, newest first. Whoever can see the project can read it. */
changesRouter.get(
  '/projects/:id/changes',
  route(async (req, res) => {
    const id = idParam(req.params.id);
    if (!(await canReadProject(req, id))) throw new HttpError(404, 'Project not found.');
    const { rows } = await db.query(`${CHANGE_SELECT} WHERE c.project_id = $1 ORDER BY c.seq DESC`, [id]);
    res.json(rows.map(mapChange));
  }),
);

/** The milestone a request names: one of the project's own milestones, or none (null). */
async function milestoneOf(projectId: number, raw: unknown): Promise<number | null> {
  if (raw === undefined || raw === null || raw === '') return null;
  const id = Number(raw);
  if (!Number.isInteger(id)) throw new HttpError(400, 'Choose one of the milestones of this project.');
  const { rows } = await db.query(`SELECT 1 FROM tasks WHERE id = $1 AND project_id = $2 AND kind = 'milestone'`, [id, projectId]);
  if (!rows[0]) throw new HttpError(400, 'Choose one of the milestones of this project.');
  return id;
}

/** A new change request (the form). Anyone on the project team may ask. */
changesRouter.post(
  '/projects/:id/changes',
  route(async (req, res) => {
    const projectId = idParam(req.params.id);
    if (!(await canReadProject(req, projectId))) throw new HttpError(404, 'Project not found.');
    if (!(await canEditProject(req, projectId))) throw new HttpError(403, 'Only the project team and the PMO can ask for a change to this project.');
    const b = req.body ?? {};
    const description = str(b.description, 'Request description', 4000).trim();
    const reason = str(b.reason, 'Reasons for the change', 4000).trim();
    if (description.length < 3) throw new HttpError(400, 'Describe the change.');
    if (reason.length < 3) throw new HttpError(400, 'Give the reasons for the change.');
    const actions = (optStr(b.actions, 'Actions to implement the change', 4000) ?? '').trim();
    const actionsDate = optDate(b.actionsDate, 'Date of the actions');
    const { changes, snapshot, areas } = await cleanChanges(db, projectId, b.changes ?? {});
    // The milestone the request is about: the one chosen on the form, else the first one the request itself cancels or moves.
    const chosen = await milestoneOf(projectId, b.milestoneId);
    const milestoneId = chosen ?? changes.milestones?.[0]?.taskId ?? null;
    // The areas ticked on the form, and those the proposed values touch.
    const ticked = Array.isArray(b.areas) ? AREAS.filter((a) => b.areas.includes(a)) : [];
    const allAreas = AREAS.filter((a) => ticked.includes(a) || areas.includes(a));
    if (!allAreas.length) throw new HttpError(400, 'Say what the change touches: scope, cost or schedule.');
    // A change to scope or schedule that gives no new value must say which milestone it is about.
    if (!milestoneId && !Object.keys(changes).length && (allAreas.includes('scope') || allAreas.includes('schedule'))) {
      throw new HttpError(400, 'Choose the milestone this request is about.');
    }

    // The head of the department approves first, unless they asked themselves or the department has none.
    const head = await headOf(db, projectId);
    const skipped = !head ? 'The department has no head.' : head === req.user!.id ? 'Asked by the head of the department.' : null;
    const created = await db.tx(async (q) => {
      const seq = await nextSeq(q, projectId);
      const { rows } = await q.query(
        `INSERT INTO change_requests (project_id, seq, requested_by, areas, description, reason, actions, actions_date, changes, snapshot, stage, head_skipped, milestone_id)
         OUTPUT INSERTED.id
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)`,
        [projectId, seq, req.user!.id, JSON.stringify(allAreas), description, reason, actions, actionsDate, JSON.stringify(changes), JSON.stringify(snapshot), skipped ? 'pmo' : 'head', skipped, milestoneId],
      );
      await logActivity(q, projectId, req.user!.id, 'change.requested', { code: `CR-${String(seq).padStart(3, '0')}`, description, areas: allAreas });
      return rows[0].id as number;
    });
    const cr = (await loadChange(db, created))!;
    const { rows: pr } = await db.query('SELECT name FROM projects WHERE id = $1', [projectId]);
    const to = skipped ? await changeApprovers(db) : [head, await standInOf(db, head)];
    await notify(db, to, { kind: 'change.pending', projectId, data: { code: cr.code, name: description, project: pr[0]?.name, by: req.user!.name, reason, stage: cr.stage } }, req.user!.id);
    res.status(201).json(cr);
  }),
);

/**
 * A decision on a request: approve, reject (with the reason), put on hold, or take off hold. The head of the
 * department decides at the first step, a PMO approver at the second. Nobody decides on their own request.
 * The PMO's approval applies the change.
 */
changesRouter.post(
  '/changes/:id/decide',
  route(async (req, res) => {
    const id = idParam(req.params.id);
    const cr = await loadChange(db, id);
    if (!cr) throw new HttpError(404, 'Change request not found.');
    const decision = oneOf(req.body?.decision, 'Decision', ['approve', 'reject', 'hold', 'resume'] as const);
    const note = (optStr(req.body?.note, 'Note', 2000) ?? '').trim() || null;
    if (cr.status !== 'pending' && cr.status !== 'on_hold') throw new HttpError(409, 'This request was already decided.');
    if (decision === 'resume' ? cr.status !== 'on_hold' : cr.status === 'on_hold' && decision === 'hold') throw new HttpError(409, decision === 'resume' ? 'This request is not on hold.' : 'This request is already on hold.');
    if (cr.requestedBy === req.user!.id) throw new HttpError(403, 'You cannot decide on your own request.');
    let forHead: string | null = null;
    // The head's step, when the head is the CEO and this person is the one named to approve in the CEO's place.
    let ceo: { id: number; name: string } | null = null;
    if (cr.stage === 'head') {
      // A department left without an active head (the head left, or none is set) would hold the request forever:
      // then a PMO approver decides in their place.
      const head = await headOf(db, cr.projectId);
      // And once the head has let it wait to the last step (working days, see Follow-up), the PMO may decide for them.
      const overdue = can(req, 'changes.approve') && head !== null && (await waitedSince(cr.requestedAt)) >= (await loadSla()).final;
      const stood = head !== null && head !== req.user!.id ? await actsFor(db, req.user!.id) : null;
      if (stood && stood.id === head) ceo = stood;
      if (head !== req.user!.id && !(head === null && can(req, 'changes.approve')) && !overdue && !ceo) {
        throw new HttpError(403, 'The head of the project\'s department decides at this step.');
      }
      // In the CEO's place it is approved, nothing else (unless the PMO may decide the step anyway, as it is overdue).
      if (ceo && !overdue && decision !== 'approve') throw new HttpError(403, ONLY_ACCEPT);
      if (ceo && decision === 'approve') forHead = onBehalfNote(req.user!.name, ceo.name);
      else if (head !== req.user!.id) forHead = head === null ? 'The department has no active head: the PMO decided this step.' : 'No answer from the department head in time: the PMO decided this step in their place.';
    } else if (!can(req, 'changes.approve')) {
      throw new HttpError(403, 'Only the PMO gives the final approval of a change.');
    }
    if (decision === 'reject' && (!note || note.length < 3)) throw new HttpError(400, 'Give the reason for rejecting it.');

    let final = false;
    await db.tx(async (q) => {
      if (decision === 'hold' || decision === 'resume') {
        await q.query('UPDATE change_requests SET status = $2 WHERE id = $1', [id, decision === 'hold' ? 'on_hold' : 'pending']);
      } else if (decision === 'reject') {
        final = true;
        await q.query(
          `UPDATE change_requests SET status = 'rejected', decided_by = $2, decided_at = SYSDATETIMEOFFSET(), decision_note = $3 WHERE id = $1`,
          [id, req.user!.id, note],
        );
      } else if (cr.stage === 'head') {
        await q.query(`UPDATE change_requests SET stage = 'pmo', status = 'pending', head_by = $2, head_at = SYSDATETIMEOFFSET(), head_note = $3 WHERE id = $1`, [id, req.user!.id, forHead ? [forHead, note].filter(Boolean).join(' ') : note]);
      } else {
        final = true;
        const applied = await applyChange(q, cr.projectId, cr, req.user!.id);
        await q.query(
          `UPDATE change_requests SET status = 'approved', decided_by = $2, decided_at = SYSDATETIMEOFFSET(), decision_note = $3, applied = $4,
                  completion_date = COALESCE(completion_date, $5) WHERE id = $1`,
          [id, req.user!.id, note, JSON.stringify(applied), todayIso()],
        );
      }
      await logActivity(q, cr.projectId, req.user!.id, `change.${decision === 'approve' ? (cr.stage === 'head' ? 'head_approved' : 'approved') : decision === 'reject' ? 'rejected' : decision === 'hold' ? 'on_hold' : 'resumed'}`, {
        code: cr.code,
        note,
        ...(ceo && decision === 'approve' ? { onBehalfOf: ceo.id, onBehalfOfName: ceo.name } : {}),
      });
    });
    const { rows: pr } = await db.query('SELECT name, manager_id FROM projects WHERE id = $1', [cr.projectId]);
    if (decision === 'approve' && cr.stage === 'head') {
      // The CEO hears what was approved in their place.
      if (ceo) await notify(db, [ceo.id], { kind: 'approval.on_behalf', projectId: cr.projectId, data: { what: 'change', code: cr.code, name: cr.description, project: pr[0]?.name, by: req.user!.name } }, req.user!.id);
      await notify(db, await changeApprovers(db), { kind: 'change.pending', projectId: cr.projectId, data: { code: cr.code, name: cr.description, project: pr[0]?.name, by: cr.requestedByName, reason: cr.reason, stage: 'pmo' } }, req.user!.id);
    } else if (final) {
      await notify(db, [cr.requestedBy, pr[0]?.manager_id], { kind: 'change.decided', projectId: cr.projectId, data: { code: cr.code, name: cr.description, project: pr[0]?.name, decision, by: req.user!.name, note } }, req.user!.id);
    }
    res.json(await loadChange(db, id));
  }),
);

/** The person who asked takes the request back, while nobody has decided on it. */
changesRouter.post(
  '/changes/:id/withdraw',
  route(async (req, res) => {
    const id = idParam(req.params.id);
    const cr = await loadChange(db, id);
    if (!cr) throw new HttpError(404, 'Change request not found.');
    if (cr.requestedBy !== req.user!.id) throw new HttpError(403, 'Only the person who asked can withdraw a request.');
    if (cr.status !== 'pending' && cr.status !== 'on_hold') throw new HttpError(409, 'This request was already decided.');
    await db.query(`UPDATE change_requests SET status = 'withdrawn' WHERE id = $1`, [id]);
    await logActivity(db, cr.projectId, req.user!.id, 'change.withdrawn', { code: cr.code });
    res.json(await loadChange(db, id));
  }),
);

/** The PMO removes a request that was never approved (a test, a duplicate). An approved one applied changes and stays in the log. */
changesRouter.delete(
  '/changes/:id',
  route(async (req, res) => {
    const id = idParam(req.params.id);
    const cr = await loadChange(db, id);
    if (!cr) throw new HttpError(404, 'Change request not found.');
    if (!can(req, 'changes.approve')) throw new HttpError(403, 'Only the PMO removes a change request.');
    if (cr.status === 'approved') throw new HttpError(409, 'An approved change request stays in the change log.');
    await db.query('DELETE FROM change_requests WHERE id = $1', [id]);
    await logActivity(db, cr.projectId, req.user!.id, 'change.deleted', { code: cr.code, description: cr.description });
    res.json({ ok: true });
  }),
);

/** The change log's follow-up columns: progress, completion / launch date, notes. The project owner, head or PMO. */
changesRouter.patch(
  '/changes/:id',
  route(async (req, res) => {
    const id = idParam(req.params.id);
    const cr = await loadChange(db, id);
    if (!cr) throw new HttpError(404, 'Change request not found.');
    if (!(await canGovernProject(req, cr.projectId))) throw new HttpError(403, 'Only the project manager, the head of its department or the PMO keeps the change log.');
    const b = req.body ?? {};
    const sets: string[] = [];
    const vals: unknown[] = [id];
    const set = (col: string, v: unknown) => (vals.push(v), sets.push(`${col} = $${vals.length}`));
    if ('progress' in b) set('progress', (optStr(b.progress, 'Progress', 4000) ?? '').trim());
    if ('notes' in b) set('notes', (optStr(b.notes, 'Notes', 4000) ?? '').trim());
    if ('completionDate' in b) set('completion_date', optDate(b.completionDate, 'Completion date'));
    if ('milestoneId' in b) set('milestone_id', await milestoneOf(cr.projectId, b.milestoneId));
    if (!sets.length) throw new HttpError(400, 'Nothing to change.');
    await db.query(`UPDATE change_requests SET ${sets.join(', ')} WHERE id = $1`, vals);
    await logActivity(db, cr.projectId, req.user!.id, 'change.log_updated', { code: cr.code, fields: Object.keys(b) });
    res.json(await loadChange(db, id));
  }),
);

/**
 * The open requests this person should see: those waiting for their decision (as head of a project's department,
 * or as a PMO approver), and, for the PMO (approvers and edit-all), every other open request with the step it
 * waits at and whom it waits for, so a request held up at a department head (or raised by the PMO itself) is seen.
 */
changesRouter.get(
  '/change-requests/pending',
  route(async (req, res) => {
    const pmo = can(req, 'changes.approve');
    const watchAll = pmo || can(req, 'projects.edit_all');
    // What waits for the CEO as the head of a department is also theirs who approves in the CEO's place.
    const ceoId = (await actsFor(db, req.user!.id))?.id ?? -1;
    const { rows } = await db.query(
      `${CHANGE_SELECT.replace(
        'FROM change_requests c',
        `, p.code AS project_code, p.name AS project_name, hu.name AS head_name, d.head_user_id
           FROM change_requests c JOIN projects p ON p.id = c.project_id LEFT JOIN departments d ON d.id = p.department_id
           LEFT JOIN users hu ON hu.id = d.head_user_id AND hu.active = 1`,
      )}
        WHERE c.status IN ('pending', 'on_hold') AND p.archived = 0
          AND ($3 = 1 OR ((c.requested_by <> $1 OR c.requested_by IS NULL) AND ((c.stage = 'head' AND d.head_user_id IN ($1, $4)) OR (c.stage = 'pmo' AND $2 = 1))))
        ORDER BY c.requested_at`,
      [req.user!.id, pmo, watchAll, ceoId],
    );
    const sla = await loadSla();
    const out = [];
    for (const r of rows) {
        const c = mapChange(r);
        const mine = c.requestedBy === req.user!.id;
        // head_name is set only for an active head; without one a PMO approver decides the first step, and also
        // once the head has let it wait to the last step.
        const overdue = pmo && c.stage === 'head' && c.status === 'pending' && (await waitedSince(c.requestedAt)) >= sla.final;
        const behalf = c.stage === 'head' && r.head_name != null && r.head_user_id === ceoId;
        const canDecide = !mine && (c.stage === 'head' ? (r.head_name != null ? r.head_user_id === req.user!.id || overdue || behalf : pmo) : pmo);
        out.push({
          ...c,
          projectCode: r.project_code,
          projectName: r.project_name,
          canDecide,
          waitingFor: c.stage === 'head' ? (r.head_name ?? null) : null,
          waitingSince: (c.stage === 'pmo' && c.headAt) || c.requestedAt,
        });
    }
    res.json(out);
  }),
);
