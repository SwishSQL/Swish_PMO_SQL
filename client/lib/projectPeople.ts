import type { ProjectPhase } from '../../shared/phases';

// Which department runs a new project, for the form and the assistant alike. It is the project manager's: nobody
// picks it unless the accounts cannot say (the manager has no department, or one this person may not start in).

export function runningDepartment(managerDept: number | null | undefined, ownDept: number | null | undefined, allowed: number[]): number {
  if (managerDept && allowed.includes(managerDept)) return managerDept;
  // A head naming someone from another department keeps the project in their own.
  if (managerDept && ownDept && allowed.includes(ownDept)) return ownDept;
  return allowed.length === 1 ? allowed[0] : 0;
}

/** The words a lifecycle stage is named by (stage_initiation, stageHint_planning, ...). */
export const STAGE_KEY: Record<ProjectPhase, string> = {
  Initiation: 'initiation',
  Planning: 'planning',
  Execution: 'execution',
  'Monitoring & Control': 'monitoring',
  Closure: 'closure',
};
