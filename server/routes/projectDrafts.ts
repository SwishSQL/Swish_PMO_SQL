import { Router } from 'express';
import type { Request } from 'express';
import { db } from '../db';
import type { Queryable } from '../db';
import { HttpError, route } from '../auth';
import { idParam, oneOf, optDate, optInt, optStr, str } from '../validate';
import { PRIORITIES, stakeholderRoles } from '../../shared/types';
import type { ProjectDraftData, SavedProjectDraft } from '../../shared/types';
import { PROJECT_PHASES } from '../../shared/phases';
import { RISK_LEVELS, STAGE_FIELD_KEYS } from '../../shared/stageRequirements';

const isoOrBlank = (v: unknown) => (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) ? v : '');

// The New project form, kept half filled. A draft is not a project: it has no code, counts nowhere, holds no plan
// project and tells nobody. It belongs to the person who wrote it, and only they see it. Whether they may create the
// project, and whether it is complete, is checked when they create it (POST /projects), which also removes the draft.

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
      rows.map(
        (r): SavedProjectDraft => ({
          id: r.id,
          data: JSON.parse(r.body),
          planProject: r.plan_project ?? null,
          program: r.program ?? null,
          updatedAt: new Date(r.updated_at).toISOString(),
        }),
      ),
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
    await own(req, id, 'UPDATE project_drafts SET body = $3, updated_at = SYSDATETIMEOFFSET() OUTPUT INSERTED.id WHERE id = $1 AND user_id = $2', [JSON.stringify(data)]);
    res.json({ id });
  }),
);

projectDraftsRouter.delete(
  '/project-drafts/:id',
  route(async (req, res) => {
    await own(req, idParam(req.params.id), 'DELETE FROM project_drafts OUTPUT DELETED.id WHERE id = $1 AND user_id = $2', []);
    res.json({ ok: true });
  }),
);
