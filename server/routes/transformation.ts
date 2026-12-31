import { Router } from 'express';
import { db } from '../db';
import { HttpError, can, canManageAccounts, route, seesAllProjects } from '../auth';
import { listProjects, logActivity } from '../service';
import { importPlan, loadPlan, planLinks, readPlanWorkbook } from '../transformation';
import { planScope } from '../planScope';
import { notify } from '../notify';
import { permissionsOf } from '../roles';
import { CEO_DELEGATE } from '../delegate';

// The transformation plan on the Portfolio: Capability > Dimension > plan project > the system's projects.
export const transformationRouter = Router();

const pmoOnly = (req: Parameters<typeof can>[0]) => {
  if (!can(req, 'projects.edit_all')) throw new HttpError(403, 'Only the PMO keeps the transformation plan and its links.');
};

/**
 * Who sets where projects sit in the plan: the PMO (any project: null) and the heads of departments (only the projects of the
 * departments they head: those ids).
 */
async function linkScope(req: Parameters<typeof can>[0]): Promise<number[] | null> {
  if (can(req, 'projects.edit_all')) return null;
  const { rows } = await db.query('SELECT id FROM departments WHERE head_user_id = $1', [req.user!.id]);
  if (!rows.length) throw new HttpError(403, 'Only the PMO and the heads of departments link projects to the plan.');
  return rows.map((r) => r.id as number);
}

/** The plan, with the projects this person can see under each plan project. */
transformationRouter.get(
  '/transformation',
  route(async (req, res) => {
    // The system admins, the PMO and the department heads; everyone else gets an empty plan.
    const heads = (await db.query('SELECT TOP (1) 1 AS x FROM departments WHERE head_user_id = $1', [req.user!.id])).rows.length > 0;
    const manages = (await db.query('SELECT TOP (1) 1 AS x FROM (SELECT 1 AS x FROM capabilities WHERE manager_user_id = $1 UNION ALL SELECT 1 FROM dimensions WHERE manager_user_id = $1) m', [req.user!.id])).rows.length > 0;
    // A project manager sees the plan projects nobody has started yet, to start one (and those of their projects).
    const starts = can(req, 'projects.start_plan');
    // The plan projects given to this person to start.
    const { rows: mine } = await db.query('SELECT id FROM initiatives WHERE manager_user_id = $1', [req.user!.id]);
    if (!canManageAccounts(req) && !can(req, 'projects.edit_all') && !heads && !manages && !starts && !mine.length) return void res.json([]);
    const visible = seesAllProjects(req) ? null : new Set((await listProjects(null, req.user!.id)).map((p) => p.id));
    const plan = await loadPlan(visible);
    // Outside the PMO: only the plan projects of their portfolios, programs and department.
    const scope = await planScope(req);
    if (!scope) return void res.json(plan);
    if (starts) {
      const { rows } = await db.query('SELECT i.id FROM initiatives i WHERE NOT EXISTS (SELECT 1 FROM projects p WHERE p.initiative_id = i.id AND p.archived = 0)');
      for (const r of rows) scope.add(r.id);
    }
    for (const r of mine) scope.add(r.id);
    res.json(
      plan
        .map((c) => ({ ...c, dimensions: c.dimensions.map((d) => ({ ...d, initiatives: d.initiatives.filter((i) => scope.has(i.id)) })).filter((d) => d.initiatives.length > 0 || d.projectIds.length > 0) }))
        .filter((c) => c.dimensions.length > 0),
    );
  }),
);

/** The plan projects nobody has started yet, for a project manager to start one: with their portfolio and program. */
transformationRouter.get(
  '/transformation/open',
  route(async (req, res) => {
    if (!can(req, 'projects.start_plan') && !can(req, 'projects.edit_all')) return void res.json([]);
    const plan = await loadPlan(null);
    // One given to a project manager is theirs to start: the others do not see it (the PMO sees all).
    const all = can(req, 'projects.edit_all');
    res.json(
      plan.flatMap((c) =>
        c.dimensions.flatMap((d) =>
          d.initiatives
            .filter((i) => i.projectIds.length === 0 && (all || i.managerUserId === null || i.managerUserId === req.user!.id))
            .map((i) => ({ ...i, portfolio: c.name, program: d.name })),
        ),
      ),
    );
  }),
);

/**
 * Gives a plan project that has not started to the project manager who will start it ({ userId }, or null to take it
 * back): the PMO, or the manager of its program or portfolio. The person must be able to start plan projects.
 */
transformationRouter.put(
  '/transformation/initiatives/:id/manager',
  route(async (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id)) throw new HttpError(404, 'Plan project not found.');
    const { rows: cur } = await db.query(
      `SELECT i.id, i.name, i.manager_user_id, i.dimension_id, d.name AS program, d.manager_user_id AS program_manager, c.manager_user_id AS portfolio_manager,
              CASE WHEN EXISTS (SELECT 1 FROM projects p WHERE p.initiative_id = i.id AND p.archived = 0) THEN 1 ELSE 0 END AS started
         FROM initiatives i JOIN dimensions d ON d.id = i.dimension_id JOIN capabilities c ON c.id = d.capability_id WHERE i.id = $1`,
      [id],
    );
    const it = cur[0];
    if (!it) throw new HttpError(404, 'Plan project not found.');
    const me = req.user!.id;
    if (!can(req, 'projects.edit_all') && it.program_manager !== me && it.portfolio_manager !== me) {
      throw new HttpError(403, 'Only the PMO, or the manager of its program, gives a plan project to a project manager.');
    }
    if (it.started) throw new HttpError(409, 'This plan project has already started: its project has a project manager.');
    const userId = req.body?.userId ? Number(req.body.userId) : null;
    if (userId !== null) {
      const { rows: u } = await db.query('SELECT u.id FROM users u WHERE u.id = $1 AND u.active = 1', [userId]);
      if (!u[0]) throw new HttpError(400, 'Choose an active person.');
      const perms = await permissionsOf(db, userId);
      if (!['projects.start_plan', 'projects.edit_all', 'projects.create', 'projects.assign'].some((x) => perms.includes(x as any))) {
        throw new HttpError(400, 'This person cannot start projects. Give them the project manager role first.');
      }
    }
    if ((it.manager_user_id ?? null) === userId) return void res.json({ ok: true });
    await db.query('UPDATE initiatives SET manager_user_id = $2 WHERE id = $1', [id, userId]);
    await logActivity(db, null, me, 'plan.pm_assigned', { initiativeId: id, name: it.name, from: it.manager_user_id ?? null, to: userId });
    if (userId && userId !== me) {
      await notify(db, [userId], { kind: 'plan.start', data: { name: it.name, project: it.program, dimensionId: it.dimension_id, by: req.user!.name } }, me);
    }
    res.json({ ok: true });
  }),
);

/**
 * The PMO removes a plan project from the plan for good ({ reason }: it stays in the log). Only one that no project
 * delivers: a project is deleted on its own page first, with everything under it, or moved elsewhere in the plan. A
 * request waiting to start it is closed as rejected, with the reason, and the one who asked is told.
 */
transformationRouter.post(
  '/transformation/initiatives/:id/delete',
  route(async (req, res) => {
    if (!can(req, 'projects.edit_all')) throw new HttpError(403, 'Only the PMO deletes a plan project.');
    const id = Number(req.params.id);
    if (!Number.isInteger(id)) throw new HttpError(404, 'Plan project not found.');
    const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim().slice(0, 1000) : '';
    if (reason.length < 5) throw new HttpError(400, 'Give the reason for deleting the plan project.');
    const me = req.user!;
    const closed = await db.tx(async (q) => {
      const { rows: cur } = await q.query(
        `SELECT i.id, i.name, i.dimension_id, d.name AS program, c.name AS portfolio
           FROM initiatives i WITH (UPDLOCK) JOIN dimensions d ON d.id = i.dimension_id JOIN capabilities c ON c.id = d.capability_id WHERE i.id = $1`,
        [id],
      );
      const it = cur[0];
      if (!it) throw new HttpError(404, 'Plan project not found.');
      const { rows: linked } = await q.query('SELECT code, name, archived FROM projects WHERE initiative_id = $1 ORDER BY code', [id]);
      if (linked.length) {
        const names = linked.map((p) => `${p.code} ${p.name}${p.archived ? ' (archived)' : ''}`).join(', ');
        throw new HttpError(409, `This plan project has started: ${names}. Delete that project on its own page first, or move it elsewhere in the plan.`);
      }
      const { rows: waiting } = await q.query("SELECT id, name, requested_by, dimension_id FROM project_requests WITH (UPDLOCK) WHERE initiative_id = $1 AND status = 'pending'", [id]);
      const note = `The plan project was removed from the plan: ${reason}`;
      for (const r of waiting) {
        await q.query("UPDATE project_requests SET status = 'rejected', decided_by = $2, decided_at = SYSDATETIMEOFFSET(), note = $3 WHERE id = $1 AND status = 'pending'", [r.id, me.id, note]);
        await logActivity(q, null, me.id, 'project.request_rejected', { requestId: r.id, name: r.name, note, step: 'pmo' });
      }
      // The record outlives the plan project: who removed it, from where, and why.
      await logActivity(q, null, me.id, 'plan.project_deleted', { initiativeId: id, name: it.name, program: it.program, portfolio: it.portfolio, reason, requestsClosed: waiting.length });
      await q.query('DELETE FROM initiatives WHERE id = $1', [id]);
      return waiting.map((r) => ({ ...r, note }));
    });
    for (const r of closed) {
      if (r.requested_by === me.id) continue;
      await notify(db, [r.requested_by], { kind: 'project.request_decided', data: { decision: 'reject', name: r.name, by: me.name, reason: r.note, dimensionId: r.dimension_id } }, me.id);
    }
    res.json({ ok: true, requestsClosed: closed.length });
  }),
);

/** The PMO adds a program (dimension) to a portfolio (capability): { capabilityId, name, managerUserId? }. */
transformationRouter.post(
  '/transformation/dimensions',
  route(async (req, res) => {
    pmoOnly(req);
    const capabilityId = Number(req.body?.capabilityId);
    const name = typeof req.body?.name === 'string' ? req.body.name.trim().replace(/\s+/g, ' ').slice(0, 160) : '';
    const managerUserId = req.body?.managerUserId ? Number(req.body.managerUserId) : null;
    if (!Number.isInteger(capabilityId)) throw new HttpError(400, 'Choose the portfolio.');
    if (!name) throw new HttpError(400, 'Name the program.');
    const { rows: cap } = await db.query('SELECT id, name FROM capabilities WHERE id = $1', [capabilityId]);
    if (!cap[0]) throw new HttpError(400, 'That portfolio does not exist.');
    if (managerUserId !== null && !(await db.query('SELECT 1 FROM users WHERE id = $1 AND active = 1', [managerUserId])).rows.length) {
      throw new HttpError(400, 'That program manager does not exist or is switched off.');
    }
    const { rows: dup } = await db.query('SELECT 1 FROM dimensions WHERE capability_id = $1 AND LOWER(name) = LOWER($2)', [capabilityId, name]);
    if (dup.length) throw new HttpError(409, `${cap[0].name} already has a program called ${name}.`);
    const { rows } = await db.query(
      `INSERT INTO dimensions (capability_id, name, sort, manager_user_id)
       OUTPUT INSERTED.id
       VALUES ($1, $2, (SELECT COALESCE(MAX(sort), 0) + 1 FROM dimensions WHERE capability_id = $1), $3)`,
      [capabilityId, name, managerUserId],
    );
    await logActivity(db, null, req.user!.id, 'plan.program_added', { capability: cap[0].name, name, managerUserId });
    if (managerUserId && managerUserId !== req.user!.id) {
      await notify(db, [managerUserId], { kind: 'plan.manager', data: { name, role: 'program', by: req.user!.name } }, req.user!.id);
    }
    res.status(201).json({ id: rows[0].id });
  }),
);

/** The PMO names the manager of a portfolio (capability) or a program (dimension). */
transformationRouter.put(
  '/transformation/manager',
  route(async (req, res) => {
    pmoOnly(req);
    const kind = req.body?.kind === 'capability' ? 'capabilities' : req.body?.kind === 'dimension' ? 'dimensions' : null;
    if (!kind) throw new HttpError(400, 'Say whether it is a portfolio or a program.');
    const id = Number(req.body?.id);
    const userId = req.body?.userId ? Number(req.body.userId) : null;
    if (userId) {
      const { rows } = await db.query('SELECT 1 FROM users WHERE id = $1 AND active = 1', [userId]);
      if (!rows.length) throw new HttpError(400, 'Choose an active person.');
    }
    const r = await db.query(`UPDATE ${kind} SET manager_user_id = $2 WHERE id = $1`, [id, userId]);
    if (!(r as any).rowCount) throw new HttpError(404, 'Not found.');
    await logActivity(db, null, req.user!.id, 'plan.manager_set', { kind, id, userId });
    if (userId) {
      const { rows: nm } = await db.query(`SELECT name FROM ${kind} WHERE id = $1`, [id]);
      await notify(db, [userId], { kind: 'plan.manager', data: { name: nm[0]?.name ?? '', role: kind === 'capabilities' ? 'portfolio' : 'program', by: req.user!.name } }, req.user!.id);
    }
    res.json({ ok: true });
  }),
);

/**
 * The named top steps of the escalation ladder (IBE and CEO), and the one person who approves in the CEO's place
 * (ceo_delegate, see server/delegate.ts): read by the PMO, set by the PMO.
 */
transformationRouter.get(
  '/ladder-roles',
  route(async (req, res) => {
    pmoOnly(req);
    const { rows } = await db.query('SELECT [key], user_id FROM ladder_roles');
    res.json(Object.fromEntries(rows.map((r) => [r.key, r.user_id])));
  }),
);
transformationRouter.put(
  '/ladder-roles',
  route(async (req, res) => {
    pmoOnly(req);
    for (const key of ['ibe', 'ceo', CEO_DELEGATE]) {
      if (!(key in (req.body ?? {}))) continue;
      const userId = req.body[key] ? Number(req.body[key]) : null;
      if (userId !== null) {
        const { rows: u } = await db.query('SELECT 1 FROM users WHERE id = $1 AND active = 1', [userId]);
        if (!u.length) throw new HttpError(400, 'Choose an active person.');
      }
      // Standing in for oneself means nothing: the two are different people.
      if (userId !== null && (key === 'ceo' || key === CEO_DELEGATE)) {
        const { rows: other } = await db.query('SELECT user_id FROM ladder_roles WHERE [key] = $1', [key === 'ceo' ? CEO_DELEGATE : 'ceo']);
        if (other[0]?.user_id === userId) throw new HttpError(400, 'The CEO and the one who approves in their place are two different people.');
      }
      const { rows: was } = await db.query('SELECT user_id FROM ladder_roles WHERE [key] = $1', [key]);
      await db.query(
        `UPDATE ladder_roles SET user_id = $2 WHERE [key] = $1;
         IF @@ROWCOUNT = 0 INSERT INTO ladder_roles ([key], user_id) VALUES ($1, $2)`,
        [key, userId],
      );
      if (userId && was[0]?.user_id !== userId) await notify(db, [userId], { kind: 'ladder.role', data: { role: key, by: req.user!.name } }, req.user!.id);
    }
    await logActivity(db, null, req.user!.id, 'ladder.roles_set', req.body ?? {});
    const { rows } = await db.query('SELECT [key], user_id FROM ladder_roles');
    res.json(Object.fromEntries(rows.map((r) => [r.key, r.user_id])));
  }),
);

/** Every project with its link, for the PMO to review; a head of a department gets the projects of their department. */
transformationRouter.get(
  '/transformation/links',
  route(async (req, res) => {
    const scope = await linkScope(req);
    const all = await planLinks();
    res.json(scope ? all.filter((p) => scope.includes(p.departmentId)) : all);
  }),
);

/**
 * Sets (or clears) where projects sit in the plan: { links: [{ projectId, initiativeId | null, dimensionId? }] }. A
 * project delivers one plan project, or (a project of its own) belongs to a program directly: never both.
 */
transformationRouter.post(
  '/transformation/links',
  route(async (req, res) => {
    const scope = await linkScope(req);
    const links: unknown = req.body?.links;
    if (!Array.isArray(links) || links.length > 2000) throw new HttpError(400, 'Send the links to save.');
    let saved = 0;
    await db.tx(async (q) => {
      for (const l of links as { projectId: unknown; initiativeId: unknown; dimensionId?: unknown }[]) {
        const projectId = Number(l?.projectId);
        const id = (v: unknown) => (v === null || v === undefined || v === '' ? null : Number(v));
        const initiativeId = id(l?.initiativeId);
        // The program only when there is no plan project: the plan project already says which program it is in.
        const dimensionId = initiativeId === null ? id(l?.dimensionId) : null;
        if (!Number.isInteger(projectId) || [initiativeId, dimensionId].some((x) => x !== null && !Number.isInteger(x))) throw new HttpError(400, 'A link is not valid.');
        if (initiativeId !== null) {
          const { rows } = await q.query('SELECT 1 FROM initiatives WHERE id = $1', [initiativeId]);
          if (!rows[0]) throw new HttpError(400, 'A plan project in the links does not exist.');
        }
        if (dimensionId !== null) {
          const { rows } = await q.query('SELECT 1 FROM dimensions WHERE id = $1', [dimensionId]);
          if (!rows[0]) throw new HttpError(400, 'A program in the links does not exist.');
        }
        // Compared here, not in SQL: a NULL parameter inside ISNULL() takes the parameter's type, not INT.
        const { rows: cur } = await q.query('SELECT initiative_id, dimension_id, department_id FROM projects WHERE id = $1', [projectId]);
        if (cur[0] && scope && !scope.includes(cur[0].department_id)) throw new HttpError(403, 'You link only the projects of the department you head.');
        if (!cur[0] || ((cur[0].initiative_id ?? null) === initiativeId && (cur[0].dimension_id ?? null) === dimensionId)) continue;
        const { rowCount } = await q.query('UPDATE projects SET initiative_id = $2, dimension_id = $3 WHERE id = $1', [projectId, initiativeId, dimensionId]);
        if (rowCount > 0) {
          saved += 1;
          await logActivity(q, projectId, req.user!.id, 'project.plan_linked', { initiativeId, dimensionId });
        }
      }
    });
    res.json({ saved });
  }),
);

/** A new version of the Transformation Capabilities workbook (base64 .xlsx): its rows update the plan. */
transformationRouter.post(
  '/transformation/import',
  route(async (req, res) => {
    pmoOnly(req);
    const data = typeof req.body?.data === 'string' ? Buffer.from(req.body.data, 'base64') : null;
    if (!data?.length) throw new HttpError(400, 'Attach the workbook.');
    const rows = await readPlanWorkbook(data);
    const result = await db.tx((q) => importPlan(q, rows));
    await logActivity(db, null, req.user!.id, 'plan.imported', { ...result, file: String(req.body?.name ?? '').slice(0, 160) });
    res.json(result);
  }),
);
