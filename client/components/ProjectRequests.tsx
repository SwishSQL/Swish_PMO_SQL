import { useState } from 'react';
import { ArrowSquareOut, Check, Plus, X } from '@phosphor-icons/react';
import type { Dimension, ProjectRequest } from '../../shared/types';
import { api } from '../api';
import { navigate, useApp, useLoad, useToast } from '../lib/app';
import { useT } from '../lib/i18n';
import { deptName, fmtDate } from '../lib/format';
import { NewProjectDialog } from './NewProject';

// A program manager asks for a new project in their program; the PMO approves it (the project is created) or
// rejects it with a reason. The button sits on the program's page; the requests show there and on Follow-up.

/** The New project button of a program's page: its manager (or its portfolio's) asks, the PMO creates at once. */
export function ProgramNewProject({ dim, portfolioManagerId, onChanged }: { dim: Dimension; portfolioManagerId: number | null; onChanged: () => void }) {
  const { meta, can } = useApp();
  const { t } = useT();
  const toast = useToast();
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
            toast(t('prSent'));
            onChanged();
          }}
        />
      )}
    </>
  );
}

/**
 * The requests for new projects: on a program's page those of that program (waiting and recent), on Follow-up
 * every one waiting. The PMO approves or rejects; the one who asked can withdraw theirs while it waits.
 */
export function ProjectRequests({ programId, pendingOnly, version = 0, onDecided }: { programId?: number; pendingOnly?: boolean; version?: number; onDecided?: () => void }) {
  const { meta, can } = useApp();
  const { t, lang } = useT();
  const toast = useToast();
  const load = useLoad(() => api.get<ProjectRequest[]>(`/api/project-requests${programId ? `?programId=${programId}` : ''}`), [programId ?? 0, version]);
  const [busy, setBusy] = useState(false);
  const [rejecting, setRejecting] = useState<number | null>(null);
  const [reason, setReason] = useState('');
  const pmo = can('projects.edit_all');
  const rows = (load.data ?? []).filter((r) => !pendingOnly || r.status === 'pending');
  if (!rows.length) return null;
  const userName = (id: number | null) => (id ? (meta.users.find((u) => u.id === id)?.name ?? '') : '');
  const act = async (fn: () => Promise<unknown>, done: string) => {
    setBusy(true);
    try {
      await fn();
      toast(done);
      setRejecting(null);
      setReason('');
      load.reload();
      onDecided?.();
    } catch (e) {
      toast((e as Error).message, 'bad');
    } finally {
      setBusy(false);
    }
  };
  const status = (r: ProjectRequest) =>
    r.status === 'pending' ? t('prWaiting') : r.status === 'approved' ? t('prApproved') : r.status === 'rejected' ? t('prRejected') : t('prWithdrawn');
  return (
    <section className="panel pr-list enter">
      <h2 className="plan-section" style={{ marginTop: 0 }}>{t('prTitle', { n: rows.filter((r) => r.status === 'pending').length })}</h2>
      <ul className="pr-rows">
        {rows.map((r) => {
          const dept = meta.departments.find((d) => d.id === r.departmentId);
          return (
            <li key={r.id} className="pr-row" data-status={r.status}>
              <div className="pr-main">
                <strong dir="auto">{r.name}</strong>
                <span className="muted">
                  {programId ? '' : `${r.portfolio} › ${r.program} · `}
                  {r.planProject ?? t('planProgramOnly', { name: r.program })}
                  {dept ? ` · ${deptName(dept, lang)}` : ''}
                  {r.managerId ? ` · ${t('prOwner', { name: userName(r.managerId) })}` : ''}
                  {r.startDate && r.endDate ? ` · ${fmtDate(r.startDate, lang)} – ${fmtDate(r.endDate, lang)}` : ''}
                </span>
                <span className="muted pr-by">
                  {t('prBy', { name: r.requestedByName, date: fmtDate(r.createdAt.slice(0, 10), lang) })}
                  {r.note && r.status !== 'pending' ? ` · ${r.note}` : ''}
                </span>
              </div>
              <div className="pr-actions">
                <span className={`tag${r.status === 'rejected' ? ' tag-bad' : r.status === 'approved' ? ' tag-ok' : ''}`}>{status(r)}</span>
                {r.status === 'approved' && r.projectId && (
                  <a className="btn btn-ghost btn-sm" href={`#/projects/${r.projectId}/plan`}>
                    {t('prOpen')} <ArrowSquareOut size={13} aria-hidden />
                  </a>
                )}
                {r.status === 'pending' && pmo && rejecting !== r.id && (
                  <>
                    <button className="btn btn-sm" disabled={busy} onClick={() => setRejecting(r.id)}>
                      <X size={14} aria-hidden /> {t('prReject')}
                    </button>
                    <button className="btn btn-primary btn-sm" disabled={busy} onClick={() => act(() => api.post(`/api/project-requests/${r.id}/decide`, { approve: true }), t('prApprovedToast'))}>
                      <Check size={14} aria-hidden /> {t('prApprove')}
                    </button>
                  </>
                )}
                {r.status === 'pending' && !pmo && r.requestedBy === meta.me.id && (
                  <button className="btn btn-ghost btn-sm" disabled={busy} onClick={() => act(() => api.del(`/api/project-requests/${r.id}`), t('saved'))}>
                    {t('prWithdraw')}
                  </button>
                )}
              </div>
              {rejecting === r.id && (
                <div className="pr-reject">
                  <input className="input" autoFocus placeholder={t('prRejectReason')} aria-label={t('prRejectReason')} value={reason} onChange={(e) => setReason(e.target.value)} maxLength={1000} />
                  <button className="btn btn-sm" onClick={() => (setRejecting(null), setReason(''))}>
                    {t('cancel')}
                  </button>
                  <button className="btn btn-danger btn-sm" disabled={busy || reason.trim().length < 3} onClick={() => act(() => api.post(`/api/project-requests/${r.id}/decide`, { approve: false, note: reason }), t('prRejectedToast'))}>
                    {t('prReject')}
                  </button>
                </div>
              )}
            </li>
          );
        })}
      </ul>
    </section>
  );
}
