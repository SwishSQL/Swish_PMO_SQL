// Who a new project waits for before it exists. Under the transformation plan: the manager of its program, then
// the manager of its portfolio, then the PMO. Outside the plan: the PMO alone. Nothing shows in the system until
// the last of them has accepted.

export type ApprovalStep = 'program' | 'portfolio' | 'pmo';

/** One acceptance on the way: which step, by whom, when. */
export interface Approval {
  step: 'program' | 'portfolio';
  userId: number;
  name: string;
  at: string;
  /** Given in someone's place (the CEO's, by the one named to stand in): the manager the step waited for. */
  forUserId?: number;
  forName?: string;
}

export interface ApprovalChain {
  requestedBy: number;
  programManagerId: number | null;
  portfolioManagerId: number | null;
  /** The acceptances so far. null: a request made before the chain existed, which waits for the PMO as it did. */
  approvals: Approval[] | null;
}

/**
 * The step a request waits at. A step with nobody on it is passed over, and so is one held by the person who asks
 * or by someone who has already accepted an earlier step (one person manages both the program and its portfolio).
 */
export function waitsAt(c: ApprovalChain): ApprovalStep {
  if (!c.approvals) return 'pmo';
  // An acceptance given in a manager's place counts as theirs too: a later step they hold is passed over the same.
  const accepted = new Set(c.approvals.flatMap((a) => (a.forUserId ? [a.userId, a.forUserId] : [a.userId])));
  const open = (step: 'program' | 'portfolio', managerId: number | null) =>
    managerId !== null && managerId !== c.requestedBy && !accepted.has(managerId) && !c.approvals!.some((a) => a.step === step);
  if (open('program', c.programManagerId)) return 'program';
  if (open('portfolio', c.portfolioManagerId)) return 'portfolio';
  return 'pmo';
}

/** Whose turn it is at a step of the managers: the program's manager, or its portfolio's. */
export function approverAt(c: ApprovalChain, step: ApprovalStep): number | null {
  return step === 'program' ? c.programManagerId : step === 'portfolio' ? c.portfolioManagerId : null;
}

/** A step as a request's row shows it: accepted (by whom), waiting now (for whom), or still to come. */
export interface StepView {
  step: ApprovalStep;
  state: 'done' | 'now' | 'next';
  /** A person's name; null at the PMO's step. */
  name: string | null;
  /** Accepted in this person's place (the CEO's) by the one named in "name". */
  onBehalfOf?: string;
}

/**
 * The way of a request, for the eye: the steps accepted, the one it waits at and those still ahead. A step nobody
 * holds is left out. ownPmo: the PMO asked for it themselves, so no step of the PMO follows the managers'.
 */
export function stepsOf(c: ApprovalChain, names: { program: string | null; portfolio: string | null }, pending: boolean, ownPmo = false): StepView[] {
  const out: StepView[] = (c.approvals ?? []).map((a) => ({ step: a.step, state: 'done' as const, name: a.name, ...(a.forName ? { onBehalfOf: a.forName } : {}) }));
  if (!pending) return out;
  let chain = c;
  let state: 'now' | 'next' = 'now';
  for (let i = 0; i < 3; i += 1) {
    const step = waitsAt(chain);
    if (step === 'pmo') {
      if (!ownPmo || state === 'now') out.push({ step, state, name: null });
      break;
    }
    out.push({ step, state, name: names[step] });
    chain = { ...chain, approvals: [...(chain.approvals ?? []), { step, userId: approverAt(chain, step) ?? 0, name: '', at: '' }] };
    state = 'next';
  }
  return out;
}
