import { useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { ArrowSquareOut, CaretRight, FileArrowUp, LinkSimple, PencilSimple, Plus, Sparkle, Trash, WarningCircle } from '@phosphor-icons/react';
import type { Capability, Dimension, Health, Initiative, PlanLink, ProjectSummary } from '../../shared/types';
import { api } from '../api';
import { navigate, useApp, useToast } from '../lib/app';
import { NewProjectDialog, presetFrom } from './NewProject';
import { AiProjectDialog } from './AiProject';
import { useT } from '../lib/i18n';
import { averageProgress, planHealth, planState } from '../../shared/planStatus';
import type { PlanState } from '../../shared/planStatus';
import { fmtDate, projectName } from '../lib/format';
import { spotlight, stagger } from '../lib/motion';
import { Dialog, Field, HealthBadge, Meter } from './ui';
import { SearchSelect } from './SearchSelect';

// The Portfolio, the way the PMO's Transformation Capabilities workbook reads: Capability > Dimension > plan
// project > the projects of the system that deliver it > the project itself.

export type Level = { kind: 'root' } | { kind: 'capability'; id: number } | { kind: 'dimension'; id: number } | { kind: 'initiative'; id: number };

export function parseLevel(path: string[]): Level {
  const [, k, raw] = path;
  const id = Number(raw);
  if (!Number.isInteger(id) || id <= 0) return { kind: 'root' };
  if (k === 'c') return { kind: 'capability', id };
  if (k === 'd') return { kind: 'dimension', id };
  if (k === 'i') return { kind: 'initiative', id };
  return { kind: 'root' };
}

export const HEALTH_COLOR: Record<Health, string> = {
  on_track: 'var(--ok)',
  at_risk: 'var(--warn)',
  off_track: 'var(--bad)',
  not_started: 'var(--line-strong)',
  done: 'var(--ink-2)',
};

/** The projects of the system under a set of plan projects. */
export function projectsOf(inits: Initiative[], byId: Map<number, ProjectSummary>): ProjectSummary[] {
  return inits.flatMap((i) => i.projectIds.map((id) => byId.get(id)).filter((p): p is ProjectSummary => Boolean(p)));
}

export const STATE_COLOR: Record<PlanState, string> = {
  closed: 'var(--ink-2)',
  ongoing: 'var(--accent)',
  waiting: 'var(--line-strong)',
};

/** Whether a plan project is closed, ongoing or not activated yet: from the projects that deliver it. */
export function stateOf(it: Initiative, byId: Map<number, ProjectSummary>): PlanState {
  return planState(projectsOf([it], byId));
}

export function healthOfPlan(it: Initiative, byId: Map<number, ProjectSummary>): Health {
  return planHealth(projectsOf([it], byId).map((p) => p.health));
}

/**
 * The plan with every project counted: a project added straight to a program, delivering none of its plan projects,
 * stands as one of the program's projects (with a negative id). The figures read this; the lists of plan projects do not.
 */
export function withDirect(plan: Capability[], byId: Map<number, ProjectSummary>): Capability[] {
  return plan.map((c) => ({ ...c, dimensions: c.dimensions.map((d) => ({ ...d, initiatives: [...d.initiatives, ...directOf([d], byId).map((p) => asUnit(p, d.id))] })) }));
}

/** The system's projects as one portfolio with no name, for those who see the projects and not the plan. */
export function planOfProjects(projects: ProjectSummary[]): Capability[] {
  return [{ id: 0, name: '', managerUserId: null, dimensions: [{ id: 0, capabilityId: 0, name: '', managerUserId: null, projectIds: [], initiatives: projects.map((p) => asUnit(p, 0)) }] }] as unknown as Capability[];
}

function asUnit(p: ProjectSummary, dimensionId: number): Initiative {
  const none = { type: null, status: null, priority: null, owner: null, outcome: null, completionCriteria: null, outcomeKpi: null, baseline: null, target: null, startDate: null, targetCompletion: null, parentInitiative: null, dependency: null };
  return { ...none, id: -p.id, dimensionId, name: p.name, projectIds: [p.id], managerUserId: p.managerId };
}

/** The page of a plan project, or of the project itself for one added straight to a program. */
export const unitHref = (i: Initiative) => (i.id < 0 ? `#/projects/${-i.id}/plan` : `#/portfolio/i/${i.id}`);

/** What a set of projects adds up to: the one count behind the cards, the summary and the dashboard. */
export function tally(inits: Initiative[], byId: Map<number, ProjectSummary>, today: string) {
  const of = (s: PlanState) => inits.filter((i) => stateOf(i, byId) === s);
  const ongoing = of('ongoing');
  const closed = of('closed').length;
  const waiting = of('waiting').length;
  const total = inits.length;
  const activated = closed + ongoing.length;
  const h = (x: Health) => ongoing.filter((i) => healthOfPlan(i, byId) === x).length;
  return {
    total,
    activated,
    closed,
    ongoing: ongoing.length,
    waiting,
    pct: total ? Math.round((activated / total) * 100) : 0,
    late: h('off_track'),
    risk: h('at_risk'),
    progress: averageProgress(ongoing.map((i) => projectsOf([i], byId)), today),
  };
}

/** Who runs a plan project: the manager of its project, else the one it was given to. */
export function pmOf(it: Initiative, byId: Map<number, ProjectSummary>): number | null {
  return projectsOf([it], byId).find((p) => p.managerId)?.managerId ?? it.managerUserId;
}

/** The projects linked directly to a set of programs (projects of their own, delivering none of their plan projects). */
export function directOf(dims: Dimension[], byId: Map<number, ProjectSummary>): ProjectSummary[] {
  return dims.flatMap((d) => d.projectIds.map((id) => byId.get(id)).filter((p): p is ProjectSummary => Boolean(p)));
}

/** Every project in reach of a level: those delivering its plan projects and those linked to its programs directly. */
export function projectsAt(plan: Capability[], level: Level, byId: Map<number, ProjectSummary>): ProjectSummary[] {
  const where = locate(plan, level);
  const dims = where.initiative ? [] : where.dimension ? [where.dimension] : where.capability ? where.capability.dimensions : plan.flatMap((c) => c.dimensions);
  return [...projectsOf(initiativesAt(plan, level), byId), ...directOf(dims, byId)];
}

/** A portfolio's or a program's name with its level in front of it, as in "Portfolio: Growth Capability". */
export function LevelName({ kind, name }: { kind: 'capability' | 'dimension'; name: string }) {
  const { t } = useT();
  return (
    <>
      <span className="level-kind">{t(kind === 'capability' ? 'levelPortfolio' : 'levelProgram')}</span> <bdi>{name}</bdi>
    </>
  );
}

/** Where the person is in the plan, as a trail of links. */
export function Trail({ plan, level }: { plan: Capability[]; level: Level }) {
  const { t } = useT();
  const where = locate(plan, level);
  const parts: { label: ReactNode; href: string }[] = [{ label: t('groupHome'), href: '#/portfolio' }];
  if (where.capability) parts.push({ label: <LevelName kind="capability" name={where.capability.name} />, href: `#/portfolio/c/${where.capability.id}` });
  if (where.dimension) parts.push({ label: <LevelName kind="dimension" name={where.dimension.name} />, href: `#/portfolio/d/${where.dimension.id}` });
  if (where.initiative) parts.push({ label: where.initiative.name, href: `#/portfolio/i/${where.initiative.id}` });
  return (
    <nav className="plan-trail" aria-label={t('planTrail')}>
      {parts.map((p, i) => (
        <span key={p.href}>
          {i > 0 && <CaretRight size={12} aria-hidden className="plan-trail-sep" />}
          {i === parts.length - 1 ? <span aria-current="page">{p.label}</span> : <a href={p.href}>{p.label}</a>}
        </span>
      ))}
    </nav>
  );
}

export function locate(plan: Capability[], level: Level) {
  let capability: Capability | undefined;
  let dimension: Capability['dimensions'][number] | undefined;
  let initiative: Initiative | undefined;
  for (const c of plan)
    for (const d of c.dimensions) {
      if (level.kind === 'capability' && c.id === level.id) capability = c;
      if (level.kind === 'dimension' && d.id === level.id) ((capability = c), (dimension = d));
      for (const i of d.initiatives) if (level.kind === 'initiative' && i.id === level.id) ((capability = c), (dimension = d), (initiative = i));
    }
  return { capability, dimension, initiative };
}

/** The plan projects in reach of a level (all of them at the top). */
export function initiativesAt(plan: Capability[], level: Level): Initiative[] {
  const where = locate(plan, level);
  if (where.initiative) return [where.initiative];
  if (where.dimension) return where.dimension.initiatives;
  if (where.capability) return where.capability.dimensions.flatMap((d) => d.initiatives);
  return plan.flatMap((c) => c.dimensions.flatMap((d) => d.initiatives));
}

/** One card: a portfolio or a program, with its projects by where they stand, and how the ongoing ones perform. */
function GroupCard({ title, sub, role, manager, inits, byId, href, i }: { title: string; sub?: string; role: string; manager: string | undefined; inits: Initiative[]; byId: Map<number, ProjectSummary>; href: string; i: number }) {
  const { t } = useT();
  const { meta } = useApp();
  const n = tally(inits, byId, meta.today);
  const row = (label: string, value: number, color?: string) => (
    <div>
      <dt>
        {color && <span className="ps-dot" style={{ background: color }} />}
        {label}
      </dt>
      <dd className="num">{value}</dd>
    </div>
  );
  return (
    <a className="plan-card spotlight enter" href={href} style={stagger(i)} onPointerMove={spotlight}>
      <div className="plan-card-top">
        <strong className="plan-card-title">{title}</strong>
        <CaretRight size={16} aria-hidden className="plan-card-go" />
      </div>
      <div className="muted plan-card-sub">
        {sub && <div>{sub}</div>}
        <div>
          {role}: {manager ? <bdi className="plan-card-person">{manager}</bdi> : t('pp_notSet')}
        </div>
      </div>
      <div className="plan-card-main">
        <div className="plan-card-pct">
          <strong className="num">{n.pct}%</strong> {t('ps_activatedWord')}
        </div>
        <div className="health-strip plan-card-strip" aria-hidden>
          {n.closed > 0 && <span style={{ flex: n.closed, background: STATE_COLOR.closed }} />}
          {n.ongoing > 0 && <span style={{ flex: n.ongoing, background: STATE_COLOR.ongoing }} />}
          {n.waiting > 0 && <span style={{ flex: n.waiting, background: STATE_COLOR.waiting }} />}
        </div>
        <span className="how">{t('how_activated', { a: n.activated, b: n.total })}</span>
      </div>
      <dl className="plan-card-figures">
        {row(t('ps_total'), n.total)}
        {row(t('ps_activated'), n.activated)}
        {row(t('ps_ongoing'), n.ongoing, STATE_COLOR.ongoing)}
        {row(t('ps_closed'), n.closed, STATE_COLOR.closed)}
        {row(t('ps_waiting'), n.waiting, STATE_COLOR.waiting)}
      </dl>
      <div className="plan-card-foot">
        {n.ongoing > 0 ? (
          <>
            <div className="plan-card-health">
              <span>
                <span className="ps-dot" style={{ background: HEALTH_COLOR.off_track }} />
                {t('ps_nDelayed', { n: n.late })}
              </span>
              <span>
                <span className="ps-dot" style={{ background: HEALTH_COLOR.at_risk }} />
                {t('ps_nAtRisk', { n: n.risk })}
              </span>
            </div>
            <span>{t('ps_cardProgress', { n: n.progress.actual })}</span>
            <span className="how">{t('how_progressShort', { n: n.ongoing })}</span>
          </>
        ) : (
          <span className="how">{t('ps_noOngoing')}</span>
        )}
      </div>
    </a>
  );
}

/** The capabilities, or the dimensions of one capability, as cards. */
export function GroupGrid({ plan, level, byId, query }: { plan: Capability[]; level: Level; byId: Map<number, ProjectSummary>; query: string }) {
  const { meta } = useApp();
  const { t } = useT();
  const q = query.trim().toLowerCase();
  const nameOf = (id: number | null) => (id ? meta.users.find((u) => u.id === id)?.name : undefined);
  const hit = (name: string, inits: Initiative[]) => !q || name.toLowerCase().includes(q) || inits.some((i) => i.name.toLowerCase().includes(q));
  if (level.kind === 'root') {
    return (
      <div className="plan-grid">
        {plan
          .filter((c) => hit(c.name, c.dimensions.flatMap((d) => d.initiatives)))
          .map((c, i) => {
            const inits = c.dimensions.flatMap((d) => d.initiatives);
            return <GroupCard key={c.id} i={i} title={c.name} sub={t('ps_nPrograms', { n: c.dimensions.length })} role={t('pp_portfolioManager')} manager={nameOf(c.managerUserId)} inits={inits} byId={byId} href={`#/portfolio/c/${c.id}`} />;
          })}
      </div>
    );
  }
  const cap = locate(plan, level).capability;
  if (!cap) return null;
  return (
    <div className="plan-grid">
      {cap.dimensions
        .filter((d) => hit(d.name, d.initiatives))
        .map((d, i) => (
          <GroupCard key={d.id} i={i} title={d.name} role={t('pp_programManager')} manager={nameOf(d.managerUserId)} inits={d.initiatives} byId={byId} href={`#/portfolio/d/${d.id}`} />
        ))}
    </div>
  );
}

/**
 * A plan project with no project yet: a popup says so, shows what the workbook knows, and starts its project
 * with the assistant or by hand, under the same name and linked to it. Its own page stays one link away.
 */
export function EmptyPlanDialog({ it, onClose, showDetails = true }: { it: Initiative; onClose: () => void; showDetails?: boolean }) {
  const { t } = useT();
  const { meta, canCreateIn, can } = useApp();
  const [how, setHow] = useState<'ai' | 'manual' | null>(null);
  // A project manager starts a plan project nobody has started yet (the plan shows them only those, and theirs).
  const mayCreate = meta.departments.some((d) => canCreateIn(d.id)) || can('projects.start_plan');
  const done = (id: number) => {
    setHow(null);
    onClose();
    navigate(`/projects/${id}/plan`);
  };
  // Closing the form closes the popup as well: going back to the choice looked like the close button did nothing.
  if (how === 'ai') return <AiProjectDialog preset={presetFrom(it)} onClose={onClose} onCreated={done} />;
  if (how === 'manual') return <NewProjectDialog preset={presetFrom(it)} onClose={onClose} onCreated={done} />;
  const facts: [string, string | null][] = [
    [t('manager'), it.owner],
    [t('planOutcome'), it.outcome],
    [t('planKpi'), it.outcomeKpi],
    [t('planTarget'), it.target],
    [t('planTargetCompletion'), it.targetCompletion],
  ];
  return (
    <Dialog
      title={it.name}
      onClose={onClose}
      width={560}
      footer={
        <>
          {showDetails && (
            <a className="btn btn-ghost" href={`#/portfolio/i/${it.id}`} onClick={onClose} style={{ marginInlineEnd: 'auto' }}>
              {t('planViewDetails')}
            </a>
          )}
          {mayCreate && (
            <>
              <button className="btn" onClick={() => setHow('manual')}>
                <PencilSimple size={15} aria-hidden />
                {t('planCreateManual')}
              </button>
              <button className="btn btn-primary" onClick={() => setHow('ai')}>
                <Sparkle size={15} weight="fill" aria-hidden />
                {t('planCreateAi')}
              </button>
            </>
          )}
        </>
      }
    >
      <p className="empty-plan-note">
        <WarningCircle size={18} weight="fill" aria-hidden />
        <span>{mayCreate ? t('planEmptyNote') : t('planEmptyAskHead')}</span>
      </p>
      <dl className="plan-fields" style={{ marginTop: 12 }}>
        {facts
          .filter(([, v]) => v)
          .map(([k, v]) => (
            <div key={k}>
              <dt>{k}</dt>
              <dd dir="auto">{v}</dd>
            </div>
          ))}
      </dl>
    </Dialog>
  );
}

/** The Create project button of an empty plan project: opens the same popup. */
function StartProject({ it, big }: { it: Initiative; big?: boolean }) {
  const { t } = useT();
  const { meta, canCreateIn, can } = useApp();
  const [open, setOpen] = useState(false);
  const pmOnly = !meta.departments.some((d) => canCreateIn(d.id));
  if (pmOnly && !can('projects.start_plan')) return null;
  // Given to another project manager: theirs to start.
  if (pmOnly && it.managerUserId && it.managerUserId !== meta.me.id) return null;
  return (
    <>
      <button className={`btn ${big ? 'btn-primary' : 'btn-sm'}`} onClick={(e) => (e.preventDefault(), setOpen(true))}>
        <Plus size={14} weight="bold" aria-hidden />
        {t('planStartProject')}
      </button>
      {open && <EmptyPlanDialog it={it} onClose={() => setOpen(false)} showDetails={!big} />}
    </>
  );
}

const STARTERS = ['projects.start_plan', 'projects.edit_all', 'projects.create', 'projects.assign'] as const;

/**
 * The project manager of a plan project that has not started: who will start it. The PMO and the program's (or
 * portfolio's) manager choose them from the accounts; everyone else sees the name.
 */
function AssignPm({ it, mayAssign, onChanged }: { it: Initiative; mayAssign: boolean; onChanged?: () => void }) {
  const { t } = useT();
  const { meta, userCan } = useApp();
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const name = it.managerUserId ? (meta.users.find((u) => u.id === it.managerUserId)?.name ?? '') : '';
  if (!mayAssign) return name ? <span className="tag">{t('planPm', { name })}</span> : null;
  const save = async (v: string) => {
    setBusy(true);
    try {
      await api.put(`/api/transformation/initiatives/${it.id}/manager`, { userId: v ? Number(v) : null });
      toast(v ? t('planPmSaved') : t('planPmCleared'));
      onChanged?.();
    } catch (e) {
      toast((e as Error).message, 'bad');
    } finally {
      setBusy(false);
    }
  };
  return (
    <SearchSelect people className="select select-sm plan-pm" style={{ width: 'auto', minWidth: 190 }} aria-label={t('planAssignPm')} disabled={busy} value={it.managerUserId ?? ''} onChange={(e) => save(e.target.value)}>
      <option value="">{it.managerUserId ? t('planPmRemove') : t('planAssignPm')}</option>
      {meta.users
        // Only those who can start a project: project managers, department heads, the PMO.
        .filter((u) => u.active && (u.id === it.managerUserId || STARTERS.some((p) => userCan(u, p))))
        .sort((a, b) => a.name.localeCompare(b.name))
        .map((u) => (
          <option key={u.id} value={u.id}>
            {it.managerUserId === u.id ? t('planPm', { name: u.name }) : u.name}
          </option>
        ))}
    </SearchSelect>
  );
}

/** The plan projects of a dimension, each with the system's projects that deliver it. */
/**
 * Deleting a plan project for good: the PMO only, with the reason, which stays in the activity log. One that has
 * started is not deleted here: its project goes first, on its own page (or is unlinked), and the dialog says so.
 */
export function DeletePlanProject({ it, projects, onClose, onDeleted }: { it: Initiative; projects: ProjectSummary[]; onClose: () => void; onDeleted: () => void }) {
  const { t, lang } = useT();
  const toast = useToast();
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const started = projects.length > 0;
  const ok = reason.trim().length >= 5;
  const remove = async () => {
    setBusy(true);
    try {
      const r = await api.post<{ requestsClosed: number }>(`/api/transformation/initiatives/${it.id}/delete`, { reason: reason.trim() });
      toast(r.requestsClosed ? t('planDeletedRequests', { n: r.requestsClosed }) : t('planDeleted'));
      onDeleted();
    } catch (e) {
      toast((e as Error).message, 'bad');
      setBusy(false);
    }
  };
  return (
    <Dialog
      title={t('planDeleteTitle')}
      onClose={onClose}
      width={500}
      footer={
        started ? (
          <button className="btn" onClick={onClose}>
            {t('close')}
          </button>
        ) : (
          <>
            <button className="btn" onClick={onClose}>
              {t('cancel')}
            </button>
            <button className="btn btn-primary btn-danger-solid" disabled={!ok || busy} onClick={remove}>
              {t('deleteForever')}
            </button>
          </>
        )
      }
    >
      <div style={{ display: 'grid', gap: 14 }}>
        <div>
          <div style={{ fontWeight: 600 }} dir="auto">
            {it.name}
          </div>
          <p className="ink-2" style={{ margin: '8px 0 0', fontSize: 14 }}>
            {t(started ? 'planDeleteStarted' : 'planDeleteBody')}
          </p>
        </div>
        {started ? (
          <ul className="plan-delete-list">
            {projects.map((p) => (
              <li key={p.id}>
                <a href={`#/projects/${p.id}/plan`} onClick={onClose}>
                  <span className="code">{p.code}</span>
                  <span dir="auto">{projectName(p, lang)}</span>
                  <ArrowSquareOut size={13} aria-hidden />
                </a>
              </li>
            ))}
          </ul>
        ) : (
          <>
            <Field label={t('deleteReason')} hint={t('deleteReasonHint')}>
              <textarea className="textarea" autoFocus value={reason} onChange={(e) => setReason(e.target.value)} />
            </Field>
            <p className="muted" style={{ margin: 0, fontSize: 13 }}>
              {t('planDeleteReimport')}
            </p>
          </>
        )}
      </div>
    </Dialog>
  );
}

export function InitiativeList({ inits, byId, query, managers = [], onChanged }: { inits: Initiative[]; byId: Map<number, ProjectSummary>; query: string; managers?: (number | null)[]; onChanged?: () => void }) {
  const { t, lang } = useT();
  const { meta, can } = useApp();
  const mayAssign = can('projects.edit_all') || managers.includes(meta.me.id);
  const q = query.trim().toLowerCase();
  const shown = inits.filter((i) => !q || i.name.toLowerCase().includes(q) || i.projectIds.some((id) => (byId.get(id)?.name ?? '').toLowerCase().includes(q)));
  const [emptyOpen, setEmptyOpen] = useState<Initiative | null>(null);
  const [deleting, setDeleting] = useState<Initiative | null>(null);
  // A plan project of the workbook (a project of its own in the program is deleted on its own page).
  const mayDelete = (it: Initiative) => can('projects.edit_all') && it.id > 0;
  return (
    <div className="plan-list">
      {emptyOpen && <EmptyPlanDialog it={emptyOpen} onClose={() => setEmptyOpen(null)} />}
      {deleting && (
        <DeletePlanProject
          it={deleting}
          projects={projectsOf([deleting], byId)}
          onClose={() => setDeleting(null)}
          onDeleted={() => {
            setDeleting(null);
            onChanged?.();
          }}
        />
      )}
      {shown.map((it, n) => {
        const projects = projectsOf([it], byId);
        return (
          <div key={it.id} className="panel plan-item enter" style={stagger(n)}>
            <div className="plan-item-head">
              <a
                href={`#/portfolio/i/${it.id}`}
                className="plan-item-title"
                onClick={(e) => {
                  if (projects.length > 0) return;
                  e.preventDefault();
                  setEmptyOpen(it);
                }}
              >
                {it.name}
              </a>
              <div className="plan-item-tags">
                {it.status && <span className="tag">{it.status}</span>}
                {it.priority && <span className="tag">{it.priority}</span>}
                {it.owner && <span className="tag">{it.owner}</span>}
                {it.targetCompletion && <span className="tag num">{it.targetCompletion}</span>}
                {projects.length === 0 && <span className="tag muted">{t('planNotStarted')}</span>}
                {projects.length === 0 && <AssignPm it={it} mayAssign={mayAssign} onChanged={onChanged} />}
                {projects.length === 0 && <StartProject it={it} />}
                {mayDelete(it) && (
                  <button type="button" className="btn btn-ghost btn-icon btn-sm btn-danger" title={t('planDelete')} aria-label={`${t('planDelete')}: ${it.name}`} onClick={() => setDeleting(it)}>
                    <Trash size={15} aria-hidden />
                  </button>
                )}
              </div>
            </div>
            {projects.length > 0 && (
              <ul className="plan-projects">
                {projects.map((p) => (
                  <li key={p.id}>
                    <a href={`#/projects/${p.id}/plan`}>
                      <span className="code">{p.code}</span>
                      <span className="plan-project-name">{projectName(p, lang)}</span>
                    </a>
                    <HealthBadge health={p.health} />
                    <span className="num">{p.progress}%</span>
                    <Meter value={p.progress} />
                    <span className="num muted">{fmtDate(p.endDate, lang)}</span>
                  </li>
                ))}
              </ul>
            )}
          </div>
        );
      })}
      {shown.length === 0 && <div className="muted">{t('noMatchTitle')}</div>}
    </div>
  );
}

/** One plan project: the workbook's columns, and the system's projects under it. */
export function InitiativeDetail({ it, byId, projects, onLinked }: { it: Initiative; byId: Map<number, ProjectSummary>; projects: ProjectSummary[]; onLinked: () => void }) {
  const { t, lang } = useT();
  const { can } = useApp();
  const toast = useToast();
  const [adding, setAdding] = useState<number | ''>('');
  const [deleting, setDeleting] = useState(false);
  const linked = projectsOf([it], byId);
  const fields: [string, string | null][] = [
    [t('planType'), it.type],
    [t('status'), it.status],
    [t('priority'), it.priority],
    [t('manager'), it.owner],
    [t('planOutcome'), it.outcome],
    [t('planCompletion'), it.completionCriteria],
    [t('planKpi'), it.outcomeKpi],
    [t('planBaseline'), it.baseline],
    [t('planTarget'), it.target],
    [t('start'), it.startDate],
    [t('planTargetCompletion'), it.targetCompletion],
    [t('planParent'), it.parentInitiative],
    [t('planDependency'), it.dependency],
  ];
  const link = async (projectId: number, initiativeId: number | null) => {
    try {
      await api.post('/api/transformation/links', { links: [{ projectId, initiativeId }] });
      setAdding('');
      onLinked();
      toast(t('saved'));
    } catch (e) {
      toast((e as Error).message, 'bad');
    }
  };
  return (
    <>
      <div className="panel plan-detail enter">
        <dl className="plan-fields">
          {fields.map(([k, v]) => (
            <div key={k} className={v ? '' : 'empty'}>
              <dt>{k}</dt>
              <dd dir="auto">{v || '-'}</dd>
            </div>
          ))}
        </dl>
      </div>
      <h2 className="plan-section">{t('planDeliveredBy', { n: linked.length })}</h2>
      {linked.length === 0 && (
        <div style={{ display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
          <p className="muted" style={{ margin: 0 }}>{t('planNoProjects')}</p>
          <AssignPm it={it} mayAssign={can('projects.edit_all')} onChanged={onLinked} />
          <StartProject it={it} big />
        </div>
      )}
      <ul className="plan-projects plan-projects-big">
        {linked.map((p) => (
          <li key={p.id}>
            <a href={`#/projects/${p.id}/plan`}>
              <span className="code">{p.code}</span>
              <span className="plan-project-name">{projectName(p, lang)}</span>
              <ArrowSquareOut size={13} aria-hidden />
            </a>
            <HealthBadge health={p.health} />
            <span className="num">{p.progress}%</span>
            <Meter value={p.progress} />
            <span className="num muted">{fmtDate(p.endDate, lang)}</span>
            {can('projects.edit_all') && (
              <button className="btn btn-ghost btn-sm" onClick={() => link(p.id, null)}>
                {t('planUnlink')}
              </button>
            )}
          </li>
        ))}
      </ul>
      {can('projects.edit_all') && (
        <div className="plan-add">
          <select className="select" value={adding} aria-label={t('planLinkProject')} onChange={(e) => setAdding(e.target.value ? Number(e.target.value) : '')}>
            <option value="">{t('planLinkProject')}</option>
            {projects
              .filter((p) => p.initiativeId !== it.id)
              .map((p) => (
                <option key={p.id} value={p.id}>
                  {p.code} {projectName(p, lang)}
                  {p.initiativeId || p.dimensionId ? ` (${t('planMoves')})` : ''}
                </option>
              ))}
          </select>
          <button className="btn btn-sm" disabled={!adding} onClick={() => adding && link(adding, it.id)}>
            <LinkSimple size={14} aria-hidden /> {t('planLink')}
          </button>
        </div>
      )}
      {can('projects.edit_all') && it.id > 0 && (
        <div className="plan-delete">
          <button type="button" className="btn btn-ghost btn-sm btn-danger" onClick={() => setDeleting(true)}>
            <Trash size={15} aria-hidden /> {t('planDelete')}
          </button>
        </div>
      )}
      {deleting && (
        <DeletePlanProject
          it={it}
          projects={linked}
          onClose={() => setDeleting(false)}
          onDeleted={() => {
            setDeleting(false);
            navigate(`/portfolio/d/${it.dimensionId}`);
            onLinked();
          }}
        />
      )}
    </>
  );
}

/**
 * The projects of their own in a program: linked to the program directly, so they take no plan project's place
 * (its plan projects stay free to give a project manager and start). The PMO links and unlinks them here.
 */
export function ProgramProjects({ dim, byId, projects, onChanged }: { dim: Dimension; byId: Map<number, ProjectSummary>; projects: ProjectSummary[]; onChanged: () => void }) {
  const { t, lang } = useT();
  const { can } = useApp();
  const toast = useToast();
  const [adding, setAdding] = useState<number | ''>('');
  const own = directOf([dim], byId);
  const pmo = can('projects.edit_all');
  if (!own.length && !pmo) return null;
  const link = async (projectId: number, dimensionId: number | null) => {
    try {
      await api.post('/api/transformation/links', { links: [{ projectId, initiativeId: null, dimensionId }] });
      setAdding('');
      onChanged();
      toast(t('saved'));
    } catch (e) {
      toast((e as Error).message, 'bad');
    }
  };
  return (
    <section className="plan-own">
      <h2 className="plan-section">{t('planProgramProjects', { n: own.length })}</h2>
      <p className="muted" style={{ margin: '0 0 10px', fontSize: 13 }}>{t('planProgramProjectsHint')}</p>
      {own.length > 0 && (
        <ul className="plan-projects plan-projects-big">
          {own.map((p) => (
            <li key={p.id}>
              <a href={`#/projects/${p.id}/plan`}>
                <span className="code">{p.code}</span>
                <span className="plan-project-name">{projectName(p, lang)}</span>
                <ArrowSquareOut size={13} aria-hidden />
              </a>
              <HealthBadge health={p.health} />
              <span className="num">{p.progress}%</span>
              <Meter value={p.progress} />
              <span className="num muted">{fmtDate(p.endDate, lang)}</span>
              {pmo && (
                <button className="btn btn-ghost btn-sm" onClick={() => link(p.id, null)}>
                  {t('planUnlink')}
                </button>
              )}
            </li>
          ))}
        </ul>
      )}
      {pmo && (
        <div className="plan-add">
          <SearchSelect className="select" value={adding} aria-label={t('planLinkToProgram')} onChange={(e) => setAdding(e.target.value ? Number(e.target.value) : '')}>
            <option value="">{t('planLinkToProgram')}</option>
            {projects
              .filter((p) => p.dimensionId !== dim.id)
              .map((p) => (
                <option key={p.id} value={p.id}>
                  {p.code} {projectName(p, lang)}
                  {p.initiativeId || p.dimensionId ? ` (${t('planMoves')})` : ''}
                </option>
              ))}
          </SearchSelect>
          <button className="btn btn-sm" disabled={!adding} onClick={() => adding && link(adding, dim.id)}>
            <LinkSimple size={14} aria-hidden /> {t('planLink')}
          </button>
        </div>
      )}
    </section>
  );
}

/**
 * The PMO chooses, for each project, the plan project it delivers, or the program it belongs to as a project of its
 * own (or none). Nothing is linked automatically.
 */
export function LinkDialog({ plan, onClose, onSaved }: { plan: Capability[]; onClose: () => void; onSaved: () => void }) {
  const { t } = useT();
  const toast = useToast();
  const [rows, setRows] = useState<PlanLink[] | null>(null);
  const [chosen, setChosen] = useState<Record<number, string>>({});
  const [busy, setBusy] = useState(false);
  // By default only the projects not linked yet: what is left to do. A project linked here stays in view until saved.
  const [onlyUnlinked, setOnlyUnlinked] = useState(true);
  useEffect(() => {
    api
      .get<PlanLink[]>('/api/transformation/links')
      .then((r) => {
        setRows(r);
        if (!r.some((x) => !linkOf(x))) setOnlyUnlinked(false);
        setChosen(Object.fromEntries(r.map((x) => [x.projectId, linkOf(x)])));
      })
      .catch((e) => toast((e as Error).message, 'bad'));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const changed = (rows ?? []).filter((r) => (chosen[r.projectId] ?? '') !== linkOf(r));
  const save = async () => {
    setBusy(true);
    try {
      const r = await api.post<{ saved: number }>('/api/transformation/links', { links: changed.map((x) => linkBody(x.projectId, chosen[x.projectId] ?? '')) });
      toast(t('planLinksSaved', { n: r.saved }));
      onSaved();
    } catch (e) {
      toast((e as Error).message, 'bad');
      setBusy(false);
    }
  };
  return (
    <Dialog
      title={t('planLinkTitle')}
      onClose={onClose}
      width={980}
      footer={
        <>
          <button className="btn" onClick={onClose}>
            {t('cancel')}
          </button>
          <button className="btn btn-primary" disabled={busy || changed.length === 0} onClick={save}>
            {t('planSaveLinks', { n: changed.length })}
          </button>
        </>
      }
    >
      <p className="muted" style={{ marginTop: 0, fontSize: 13 }}>
        {t('planLinkHint')}
      </p>
      {rows && (
        <label style={{ display: 'inline-flex', alignItems: 'center', gap: 8, margin: '0 0 12px', fontSize: 14, cursor: 'pointer' }}>
          <input type="checkbox" checked={onlyUnlinked} onChange={(e) => setOnlyUnlinked(e.target.checked)} />
          {t('planOnlyUnlinked', { n: rows.filter((r) => !linkOf(r)).length, all: rows.length })}
        </label>
      )}
      {!rows ? (
        <div className="skeleton" style={{ height: 240, borderRadius: 12 }} />
      ) : (
        <div className="table-wrap">
          <table className="table plan-link-table">
            <thead>
              <tr>
                <th>{t('project')}</th>
                <th>{t('planLinkProgram')}</th>
              </tr>
            </thead>
            <tbody>
              {rows.filter((r) => !onlyUnlinked || !linkOf(r)).length === 0 && (
                <tr>
                  <td colSpan={2} className="muted">
                    {t('planAllLinked')}
                  </td>
                </tr>
              )}
              {rows.filter((r) => !onlyUnlinked || !linkOf(r)).map((r) => {
                const value = chosen[r.projectId] ?? '';
                return (
                  <tr key={r.projectId} className={value !== linkOf(r) ? 'plan-link-changed' : ''}>
                    <td>
                      <span className="code">{r.code}</span> <span dir="auto">{r.name}</span>
                    </td>
                    <td style={{ minWidth: 300 }}>
                      <select className="select" value={value} onChange={(e) => setChosen({ ...chosen, [r.projectId]: e.target.value })}>
                        <option value="">{t('planNotLinked')}</option>
                        {/* A project already delivering a plan project keeps that link until it is moved to a program. */}
                        {r.initiativeId && (() => {
                          const at = plan.flatMap((c) => c.dimensions.flatMap((d) => d.initiatives.filter((i) => i.id === r.initiativeId).map((i) => `${c.name} › ${d.name} › ${i.name}`)))[0];
                          return at ? <option value={`i:${r.initiativeId}`}>{t('planLinkNow', { at })}</option> : null;
                        })()}
                        {/* The portfolios and their programs only: a project is placed in a program, never on a plan project here. */}
                        {plan.map((c) => (
                          <optgroup key={c.id} label={c.name}>
                            {c.dimensions.map((d) => (
                              <option key={d.id} value={`d:${d.id}`}>
                                {d.name}
                              </option>
                            ))}
                          </optgroup>
                        ))}
                      </select>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </Dialog>
  );
}

/** Where a project sits now, as the link dialog's value: 'i:ID' a plan project, 'd:ID' a program itself, '' none. */
function linkOf(r: PlanLink): string {
  return r.initiativeId ? `i:${r.initiativeId}` : r.dimensionId ? `d:${r.dimensionId}` : '';
}
function linkBody(projectId: number, v: string) {
  const id = Number(v.slice(2));
  return { projectId, initiativeId: v.startsWith('i:') ? id : null, dimensionId: v.startsWith('d:') ? id : null };
}

/** The PMO loads a new version of the Transformation Capabilities workbook. */
export function ImportPlanButton({ onDone }: { onDone: () => void }) {
  const { t } = useT();
  const toast = useToast();
  const input = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  return (
    <>
      <button className="btn btn-ghost btn-sm" disabled={busy} onClick={() => input.current?.click()} title={t('planImportHint')}>
        <FileArrowUp size={15} aria-hidden /> {t('planImport')}
      </button>
      <input
        ref={input}
        type="file"
        accept=".xlsx"
        hidden
        onChange={async (e) => {
          const f = e.target.files?.[0];
          e.target.value = '';
          if (!f) return;
          setBusy(true);
          try {
            const data = await new Promise<string>((resolve, reject) => {
              const r = new FileReader();
              r.onload = () => resolve(String(r.result).split(',')[1] ?? '');
              r.onerror = () => reject(new Error(t('deliveryReadFailed')));
              r.readAsDataURL(f);
            });
            const r = await api.post<{ capabilities: number; dimensions: number; projects: number; added: number }>('/api/transformation/import', { data, name: f.name });
            toast(t('planImported', { c: r.capabilities, d: r.dimensions, p: r.projects, a: r.added }));
            onDone();
          } catch (err) {
            toast((err as Error).message, 'bad');
          } finally {
            setBusy(false);
          }
        }}
      />
    </>
  );
}

