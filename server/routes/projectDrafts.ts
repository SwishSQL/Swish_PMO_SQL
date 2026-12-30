import { Router } from 'express';
import type { Request } from 'express';
import { db } from '../db';
import type { Queryable } from '../db';
import { HttpError, route } from '../auth';
import { idParam, oneOf, optDate, optInt, optStr, str } from '../validate';
import { PRIORITIES, stakeholderRoles } from '../../shared/types';
import type { DraftRequestState, ProjectDraftData, SavedProjectDraft } from '../../shared/types';
import { PROJECT_PHASES } from '../../shared/phases';
import { RISK_LEVELS, STAGE_FIELD_KEYS } from '../../shared/stageRequirements';

const isoOrBlank = (v: unknown) => (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) ? v : '');

// The New project form, kept half filled. A draft is not a project: it has no code, counts nowhere, holds no plan
// project and tells nobody. It belongs to the person who wrote it, and only they see it. Whether they may create the
// project, and whether it is complete, is checked when they create it (POST /projects), which also removes the draft.
//
// A project outside the transformation plan waits for the PMO before it exists. It waits here, in the person's own
// draft, under "request": what was asked (payload, the body of POST /projects) and where it stands. Accepted, the
// project is created from the payload and the draft goes; rejected, the draft is theirs again with the reason.

export const projectDraftsRouter = Router();

const MAX_DRAFTS = 50;

/** What the form holds, as far as it was filled: only a name is needed. Anything else in the request is dropped. */
function readDraft(b: any): ProjectDraftData {
  const text = (k: string, max: number) => optStr(b[k], k, max) ?? '';
  const list = (k: string, max: number): any[] => {
    const v = Array.isArray(b[k]) ? b[k] : [];
    if (v.length > max) throw new HttpError(400, `At most ${max} ${k} in a draft.`);
    return v;
  };
  return {
    name: str(b.name, 'Project name', 160),
    departmentId: optInt(b.departmentId, 'Department'),
    departmentIds: list('departmentIds', 200).map((x) => optInt(x, 'Department')).filter((x): x is number => x !== null),
    allDepartments: b.allDepartments === true,
    team: list('team', 200).flatMap((m: any) => {
      const userId = optInt(m?.userId, 'Stakeholder');
      const roles = stakeholderRoles(m);
      return userId === null ? [] : [{ userId, roles: roles.length ? roles : ['Stakeholder'] }];
    }),
    risks: list('risks', 100).map((r: any) => ({
      title: optStr(r?.title, 'Risk description', 240) ?? '',
      level: (RISK_LEVELS as readonly string[]).includes(r?.level) ? r.level : 'medium',
      action: optStr(r?.action, 'Action required', 4000) ?? '',
    })),
    managerId: optInt(b.managerId, 'Project manager'),
    sponsor: text('sponsor', 120),
    priority: b.priority ? oneOf(b.priority, 'Priority', PRIORITIES) : 'medium',
    quarterId: optInt(b.quarterId, 'Quarter'),
    description: text('description', 5000),
    startDate: optDate(b.startDate, 'Start date') ?? '',
    endDate: optDate(b.endDate, 'End date') ?? '',
    stage: Object.fromEntries(STAGE_FIELD_KEYS.map((k) => [k, optStr(b.stage?.[k], k, 4000) ?? ''])),
    // The work plan as far as it was typed: a line may still lack its name or its dates.
    plan: list('plan', 400).map((r: any) => ({
      kind: r?.kind === 'milestone' ? ('milestone' as const) : ('task' as const),
      name: optStr(r?.name, 'Name', 200) ?? '',
      startDate: isoOrBlank(r?.startDate),
      endDate: isoOrBlank(r?.endDate),
      assigneeId: optInt(r?.assigneeId, 'Assignee'),
    })),
    secret: b.secret === true,
    signoff: [...new Set(list('signoff', 30).map((x) => optInt(x, 'Person')).filter((x): x is number => x !== null))],
    initiativeId: optInt(b.initiativeId, 'Plan project'),
    programId: optInt(b.programId, 'Program'),
    step: optInt(b.step, 'Step', 0, PROJECT_PHASES.length) ?? 0,
  };
}

/** A draft sent to the PMO: where it stands, and (while it waits) the project to create. */
export interface DraftRequest {
  status: 'pending' | 'rejected';
  name: string;
  sentAt: string;
  payload?: any;
  note?: string;
  decidedBy?: number;
  decidedByName?: string;
  decidedAt?: string;
}

export const requestOf = (body: any): DraftRequest | null => (body?.request && typeof body.request === 'object' ? (body.request as DraftRequest) : null);

const stateOf = (r: DraftRequest | null): DraftRequestState | null =>
  r ? { status: r.status, sentAt: r.sentAt, note: r.note ?? null, decidedByName: r.decidedByName ?? null, decidedAt: r.decidedAt ?? null } : null;

/** The form as a draft keeps it, rebuilt from what was sent to create the project (the form was never saved). */
export function formOf(b: any): ProjectDraftData {
  const text = (v: unknown) => (v === null || v === undefined ? '' : String(v));
  try {
    return readDraft({
      ...b,
      stage: Object.fromEntries(STAGE_FIELD_KEYS.map((k) => [k, text(b[k]).slice(0, 4000)])),
      plan: [
        ...(Array.isArray(b.milestones) ? b.milestones : []).map((m: any) => ({ kind: 'milestone', name: m?.name, startDate: m?.date, endDate: m?.date })),
        ...(Array.isArray(b.tasks) ? b.tasks : []).map((t: any) => ({ kind: 'task', name: t?.name, startDate: t?.startDate, endDate: t?.endDate, assigneeId: t?.assigneeId })),
      ],
    });
  } catch {
    return readDraft({ name: b.name, departmentId: b.departmentId, startDate: b.startDate, endDate: b.endDate });
  }
}

/**
 * Sends a project outside the plan to the PMO: kept in the draft it was written in, or in a new one when the form
 * was never saved. Returns the draft's id. Once only: a draft that already waits is not sent again.
 */
export async function sendToPmo(q: Queryable, p: { draftId: number | null; userId: number; name: string; payload: any }): Promise<number> {
  const request: DraftRequest = { status: 'pending', name: p.name, sentAt: new Date().toISOString(), payload: p.payload };
  const { rows: same } = await q.query(
    `SELECT 1 AS yes FROM project_drafts WHERE user_id = $1 AND JSON_VALUE(body, '$.request.status') = 'pending' AND lower(JSON_VALUE(body, '$.request.name')) = lower($2)`,
    [p.userId, p.name],
  );
  if (same.length) throw new HttpError(409, 'A project with this name is already waiting for the PMO.');
  if (p.draftId) {
    const { rows } = await q.query('SELECT body FROM project_drafts WITH (UPDLOCK) WHERE id = $1 AND user_id = $2', [p.draftId, p.userId]);
    if (rows[0]) {
      const { request: _was, ...form } = JSON.parse(rows[0].body);
      await q.query('UPDATE project_drafts SET body = $2, updated_at = SYSDATETIMEOFFSET() WHERE id = $1', [p.draftId, JSON.stringify({ ...form, request })]);
      return p.draftId;
    }
  }
  const { rows } = await q.query('INSERT INTO project_drafts (user_id, body) OUTPUT INSERTED.id VALUES ($1, $2)', [p.userId, JSON.stringify({ ...formOf(p.payload), request })]);
  return rows[0].id;
}

/** Removes the draft a project (or a request for one) was made from. Only ever the person's own. */
export async function dropDraft(q: Queryable, draftId: number | null, userId: number): Promise<void> {
  if (draftId) await q.query('DELETE FROM project_drafts WHERE id = $1 AND user_id = $2', [draftId, userId]);
}

const own = async (req: Request, id: number, sql: string, params: unknown[]) => {
  const { rows } = await db.query(sql, [id, req.user!.id, ...params]);
  if (!rows[0]) throw new HttpError(404, 'This draft no longer exists.');
};

/** My drafts, the last one edited first. */
projectDraftsRouter.get(
  '/project-drafts',
  route(async (req, res) => {
    // Private to the person who wrote them: an admin viewing the app as them does not see them.
    if (req.realUser) return void res.json([]);
    const { rows } = await db.query(
      `SELECT f.id, f.body, f.updated_at, i.name AS plan_project, d.name AS program
         FROM project_drafts f
         LEFT JOIN initiatives i ON i.id = CAST(JSON_VALUE(f.body, '$.initiativeId') AS INT)
         LEFT JOIN dimensions d ON d.id = CAST(JSON_VALUE(f.body, '$.programId') AS INT)
        WHERE f.user_id = $1 ORDER BY f.updated_at DESC, f.id DESC`,
      [req.user!.id],
    );
    res.json(
      rows.map((r): SavedProjectDraft => {
        const { request, ...data } = JSON.parse(r.body);
        return {
          id: r.id,
          data,
          planProject: r.plan_project ?? null,
          program: r.program ?? null,
          updatedAt: new Date(r.updated_at).toISOString(),
          request: stateOf(requestOf({ request })),
        };
      }),
    );
  }),
);

projectDraftsRouter.post(
  '/project-drafts',
  route(async (req, res) => {
    const data = readDraft(req.body ?? {});
    const { rows: n } = await db.query('SELECT count(*) AS n FROM project_drafts WHERE user_id = $1', [req.user!.id]);
    if (n[0].n >= MAX_DRAFTS) throw new HttpError(400, `You already have ${MAX_DRAFTS} drafts. Finish or delete one first.`);
    const { rows } = await db.query('INSERT INTO project_drafts (user_id, body) OUTPUT INSERTED.id VALUES ($1, $2)', [req.user!.id, JSON.stringify(data)]);
    res.status(201).json({ id: rows[0].id });
  }),
);

projectDraftsRouter.put(
  '/project-drafts/:id',
  route(async (req, res) => {
    const id = idParam(req.params.id);
    const data = readDraft(req.body ?? {});
    const { rows } = await db.query('SELECT body FROM project_drafts WHERE id = $1 AND user_id = $2', [id, req.user!.id]);
    if (!rows[0]) throw new HttpError(404, 'This draft no longer exists.');
    // While it waits for the PMO it is what they are deciding on. Rejected, it keeps the reason until it is sent again.
    const sent = requestOf(JSON.parse(rows[0].body));
    if (sent?.status === 'pending') throw new HttpError(409, 'This project waits for the PMO. Withdraw it to change it.');
    await own(req, id, 'UPDATE project_drafts SET body = $3, updated_at = SYSDATETIMEOFFSET() OUTPUT INSERTED.id WHERE id = $1 AND user_id = $2', [JSON.stringify(sent ? { ...data, request: sent } : data)]);
    res.json({ id });
  }),
);

/** The one who sent it takes it back while it waits: it is an ordinary draft again. */
projectDraftsRouter.post(
  '/project-drafts/:id/withdraw',
  route(async (req, res) => {
    const id = idParam(req.params.id);
    await db.tx(async (q) => {
      const { rows } = await q.query('SELECT body FROM project_drafts WITH (UPDLOCK) WHERE id = $1 AND user_id = $2', [id, req.user!.id]);
      if (!rows[0]) throw new HttpError(404, 'This draft no longer exists.');
      const { request, ...form } = JSON.parse(rows[0].body);
      if (request?.status !== 'pending') throw new HttpError(409, 'Only a project that still waits for the PMO can be withdrawn.');
      await q.query('UPDATE project_drafts SET body = $2, updated_at = SYSDATETIMEOFFSET() WHERE id = $1', [id, JSON.stringify(form)]);
    });
    res.json({ ok: true });
  }),
);

projectDraftsRouter.delete(
  '/project-drafts/:id',
  route(async (req, res) => {
    await own(req, idParam(req.params.id), 'DELETE FROM project_drafts OUTPUT DELETED.id WHERE id = $1 AND user_id = $2', []);
    res.json({ ok: true });
  }),
);
