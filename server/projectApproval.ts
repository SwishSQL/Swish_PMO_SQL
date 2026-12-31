import { db } from './db';
import { notify } from './notify';
import { hasPermSql } from './visibility';
import { standInOf } from './delegate';
import { approverAt } from '../shared/approvals';
import type { Approval, ApprovalChain, ApprovalStep } from '../shared/approvals';

// A new project is accepted before it exists. Under the transformation plan: by the manager of its program, then
// the manager of its portfolio, then the PMO. Outside the plan: by the PMO alone. This file knows who those people
// are and tells them; the steps themselves are in shared/approvals.ts, the decisions in routes/projectRequests.ts.

/** A manager who has left (an account switched off) is no step: the request goes on to the next one. */
export const MANAGERS_SQL = `
  CASE WHEN dm.active = 1 THEN d.manager_user_id END AS program_manager, CASE WHEN dm.active = 1 THEN dm.name END AS program_manager_name,
  CASE WHEN cm.active = 1 THEN c.manager_user_id END AS portfolio_manager, CASE WHEN cm.active = 1 THEN cm.name END AS portfolio_manager_name`;
export const MANAGERS_JOIN = `LEFT JOIN users dm ON dm.id = d.manager_user_id LEFT JOIN users cm ON cm.id = c.manager_user_id`;

export interface ProgramInfo {
  id: number;
  name: string;
  managerId: number | null;
  managerName: string | null;
  portfolioManagerId: number | null;
  portfolioManagerName: string | null;
}

export async function programInfo(programId: number): Promise<ProgramInfo | null> {
  const { rows } = await db.query(
    `SELECT d.id, d.name, ${MANAGERS_SQL} FROM dimensions d JOIN capabilities c ON c.id = d.capability_id ${MANAGERS_JOIN} WHERE d.id = $1`,
    [programId],
  );
  const r = rows[0];
  if (!r) return null;
  return {
    id: r.id,
    name: r.name,
    managerId: r.program_manager ?? null,
    managerName: r.program_manager_name ?? null,
    portfolioManagerId: r.portfolio_manager ?? null,
    portfolioManagerName: r.portfolio_manager_name ?? null,
  };
}

export const chainOf = (requestedBy: number, p: Pick<ProgramInfo, 'managerId' | 'portfolioManagerId'>, approvals: Approval[] | null): ApprovalChain => ({
  requestedBy,
  programManagerId: p.managerId,
  portfolioManagerId: p.portfolioManagerId,
  approvals,
});

/** The name of the one a step waits for; null at the PMO's step (an office, not a person). */
export const waitsFor = (p: Pick<ProgramInfo, 'managerName' | 'portfolioManagerName'>, step: ApprovalStep): string | null =>
  step === 'program' ? p.managerName : step === 'portfolio' ? p.portfolioManagerName : null;

async function pmoAccounts(): Promise<number[]> {
  const { rows } = await db.query(`SELECT u.id FROM users u WHERE u.active = 1 AND ${hasPermSql('u', 'projects.edit_all')}`);
  return rows.map((r) => r.id as number);
}

/** Tells whoever decides at this step that a new project waits for them (and, when it is the CEO, the one who approves in their place). */
export async function tellApprovers(
  c: ApprovalChain,
  step: ApprovalStep,
  r: { id: number; source: 'plan' | 'direct'; name: string; program: string | null; dimensionId: number | null; by: string; byId: number },
): Promise<void> {
  const one = approverAt(c, step);
  await notify(
    db,
    one ? [one, await standInOf(db, one)] : await pmoAccounts(),
    { kind: 'project.request', data: { name: r.name, program: r.program, by: r.by, requestId: r.id, step, source: r.source, dimensionId: r.dimensionId } },
    r.byId,
  );
}
