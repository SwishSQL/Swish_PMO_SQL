import { useState } from 'react';
import { ArrowSquareOut, Check, Eye, Plus, X } from '@phosphor-icons/react';
import type { Dimension, ProjectRequest } from '../../shared/types';
import { api } from '../api';
import { navigate, useApp, useLoad, useToast } from '../lib/app';
import { useT } from '../lib/i18n';
import { deptName, fmtDate } from '../lib/format';
import { NewProjectDialog } from './NewProject';
import { ProjectRequestView } from './ProjectRequestView';

// A new project is accepted before it exists: under the plan by its program's manager, then its portfolio's, then
// the PMO; outside the plan by the PMO alone. The requests show on the program's page, on the Portfolio (one's own,
// and those waiting for one) and on Follow-up; each row shows its way and whom it waits for.

/** The New project button of a program's page, for its manager, its portfolio's and the PMO: each asks, and it is accepted step by step. */
export function ProgramNewProject({ dim, portfolioManagerId, onChanged }: { dim: Dimension; portfolioManagerId: number | null; onChanged: () => void }) {
  const { meta, can } = useApp();
  const { t } = useT();
  const [open, setOpen] = useState(false);
  if (!can('projects.edit_all') && dim.managerUserId !== meta.me.id && portfolioManagerId !== meta.me.id) return null;
  return (
    <>
      <button className="btn btn-primary" onClick={() => setOpen(true)}>
        <Plus size={15} weight="bold" aria-hidden /> {t('prNewButton')}
      </button>
      {open && (
        <NewProjectDialog
          program={{ id: dim.id, name: dim.name, initiatives: dim.initiatives.filter((i) => i.projectIds.length === 0) }}
          onClose={() => setOpen(false)}
          onCreated={(id) => {
            setOpen(false);
            navigate(`/projects/${id}/plan`);
          }}
          onRequested={() => {
            setOpen(false);
            onChanged();
          }}
        />
      )}
    </>
  );
}

const keyOf = (r: ProjectRequest) => `${r.source}:${r.id}`;
const decideUrl = (r: ProjectRequest) => (r.source === 'direct' ? `/api/project-requests/direct/${r.id}/decide` : `/api/project-requests/${r.id}/decide`);

/**
 * The requests for new projects: on a program's page those of that program (waiting and recent); on the Portfolio
 * (mineOnly) one's own and those waiting for one; on Follow-up (pendingOnly) every one waiting. Whoever a request
 * waits for accepts or rejects it; the one who asked can withdraw theirs while it waits. The eye of a row opens the
 * whole project as it was asked, to read before deciding.
 */
export function ProjectRequests({ programId, pendingOnly, mineOnly, version = 0, onDecided }: { programId?: number; pendingOnly?: boolean; mineOnly?: boolean; version?: number; onDecided?: () => void }) {
  const { meta } = useApp();
  const { t, lang } = useT();
  const toast = useToast();
  const load = useLoad(() => api.get<ProjectRequest[]>(`/api/project-requests${programId ? `?programId=${programId}` : ''}`), [programId ?? 0, version]);
  const [busy, setBusy] = useState(false);
  const [rejecting, setRejecting] = useState<string | null>(null);
  const [reason, setReason] = useState('');
  const [viewing, setViewing] = useState<string | null>(null);
  const rows = (load.data ?? []).filter((r) => (!pendingOnly || r.status === 'pending') && (!mineOnly || r.mine || r.requestedBy === meta.me.id));
  if (!rows.length) return null;
  const userName = (id: number | null) => (id ? (meta.users.find((u) => u.id === id)?.name ?? '') : '');
  const act = async <T,>(fn: () => Promise<T>, done: (res: T) => string) => {
    setBusy(true);
    try {
      toast(done(await fn()));
      setRejecting(null);
      setReason('');
      setViewing(null);
      load.reload();
      onDecided?.();
    } catch (e) {
      toast((e as Error).message, 'bad');
    } finally {
      setBusy(false);
    }
  };
  const who = (name: string | null) => name ?? t('prPmo');
  const status = (r: ProjectRequest) =>
    r.status === 'pending' ? t('prWaitingFor', { who: who(r.waitsFor) }) : r.status === 'approved' ? t('prApproved') : r.status === 'rejected' ? t('prRejected') : t('prWithdrawn');
  const placeOf = (r: ProjectRequest, short: boolean) => (r.source === 'direct' ? t('prOutsidePlan') : `${short ? '' : `${r.portfolio} › ${r.program} · `}${r.planProject ?? t('planProgramOnly', { name: r.program ?? '' })}`);
  const approve = (r: ProjectRequest) =>
    act(
      () => api.post<{ projectId?: number; waitsFor?: string | null }>(decideUrl(r), { approve: true }),
      (res) => (res.projectId ? t('prApprovedToast') : t('prPassedOn', { who: who(res.waitsFor ?? null) })),
    );
  const reject = (r: ProjectRequest, note: string) => act(() => api.post(decideUrl(r), { approve: false, note }), () => t('prRejectedToast'));
  const viewed = rows.find((r) => keyOf(r) === viewing);
  const waiting = rows.filter((r) => r.status === 'pending').length;
  return (
    <section className="panel pr-list enter" aria-label={t('prTitle', { n: waiting })}>
      <h2 className="plan-section" style={{ marginTop: 0 }}>{t('prTitle', { n: waiting })}</h2>
      <ul className="pr-rows">
        {rows.map((r) => {
          const dept = meta.departments.find((d) => d.id === r.departmentId);
          const key = keyOf(r);
          const place = placeOf(r, !!programId);
          return (
            <li key={key} className="pr-row" data-status={r.status} data-mine={r.mine || undefined}>
              <div className="pr-main">
                <button type="button" className="pr-name" dir="auto" title={t('prViewHint')} onClick={() => setViewing(key)}>
                  {r.name}
                </button>
                <span className="muted">
                  {place}
                  {dept ? ` · ${deptName(dept, lang)}` : ''}
                  {r.managerId ? ` · ${t('prOwner', { name: userName(r.managerId) })}` : ''}
                  {r.startDate && r.endDate ? ` · ${fmtDate(r.startDate, lang)} – ${fmtDate(r.endDate, lang)}` : ''}
                </span>
                <span className="muted pr-by">
                  {t('prBy', { name: r.requestedByName, date: fmtDate(r.createdAt.slice(0, 10), lang) })}
                  {r.note && r.status !== 'pending' ? ` · ${r.decidedByName ? `${r.decidedByName}: ` : ''}${r.note}` : ''}
                </span>
                {r.steps.length > 0 && (
                  <ol className="pr-steps" aria-label={t('prWay')}>
                    {r.steps.map((st) => (
                      <li key={st.step} data-state={st.state} aria-current={st.state === 'now' ? 'step' : undefined}>
                        <span className="pr-dot" aria-hidden>
                          {st.state === 'done' && <Check size={10} weight="bold" />}
                        </span>
                        <span>
                          {t(`prStep_${st.step}`)}
                          {st.name ? <span className="pr-step-name" dir="auto"> · {st.name}</span> : null}
                          {st.onBehalfOf ? <span className="pr-step-name"> ({t('ob_for', { name: st.onBehalfOf })})</span> : null}
                        </span>
                        <span className="sr-only">: {t(`prState_${st.state}`)}</span>
                      </li>
                    ))}
                  </ol>
                )}
              </div>
              <div className="pr-actions">
                <span className={`tag${r.status === 'rejected' ? ' tag-bad' : r.status === 'approved' ? ' tag-ok' : ''}`}>{status(r)}</span>
                <button type="button" className="btn btn-sm pr-view" title={t('prViewHint')} onClick={() => setViewing(key)}>
                  <Eye size={15} aria-hidden /> {t('prView')}
                </button>
                {r.status === 'approved' && r.projectId && (
                  <a className="btn btn-ghost btn-sm" href={`#/projects/${r.projectId}/plan`}>
                    {t('prOpen')} <ArrowSquareOut size={13} aria-hidden />
                  </a>
                )}
                {r.mine && rejecting !== key && (
                  <>
                    {/* In the CEO's place it is approved only: rejecting stays with the CEO. */}
                    {!r.onBehalf && (
                      <button className="btn btn-sm" disabled={busy} onClick={() => setRejecting(key)}>
                        <X size={14} aria-hidden /> {t('prReject')}
                      </button>
                    )}
                    <button className="btn btn-primary btn-sm" disabled={busy} title={r.onBehalf ? t('ob_hint', { name: who(r.waitsFor) }) : undefined} onClick={() => approve(r)}>
                      <Check size={14} aria-hidden /> {r.onBehalf ? t('ob_approve') : t('prApprove')}
                    </button>
                  </>
                )}
                {r.status === 'pending' && !r.mine && r.source === 'plan' && r.requestedBy === meta.me.id && (
                  <button className="btn btn-ghost btn-sm" disabled={busy} onClick={() => act(() => api.del(`/api/project-requests/${r.id}`), () => t('saved'))}>
                    {t('prWithdraw')}
                  </button>
                )}
              </div>
              {rejecting === key && (
                <div className="pr-reject">
                  <input className="input" autoFocus placeholder={t('prRejectReason')} aria-label={t('prRejectReason')} value={reason} onChange={(e) => setReason(e.target.value)} maxLength={1000} />
                  <button className="btn btn-sm" onClick={() => (setRejecting(null), setReason(''))}>
                    {t('cancel')}
                  </button>
                  <button className="btn btn-danger btn-sm" disabled={busy || reason.trim().length < 3} onClick={() => reject(r, reason)}>
                    {t('prReject')}
                  </button>
                </div>
              )}
            </li>
          );
        })}
      </ul>
      {viewed && (
        <ProjectRequestView
          request={viewed}
          place={placeOf(viewed, false)}
          status={status(viewed)}
          busy={busy}
          onClose={() => setViewing(null)}
          onDecide={(yes, note) => (yes ? approve(viewed) : reject(viewed, note ?? ''))}
        />
      )}
    </section>
  );
}
