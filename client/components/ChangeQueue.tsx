import { GitPullRequest } from '@phosphor-icons/react';
import type { ChangeRequest } from '../../shared/types';
import { api } from '../api';
import { useLoad } from '../lib/app';
import { useT } from '../lib/i18n';
import { fmtDate, fmtDateTime } from '../lib/format';
import { stagger } from '../lib/motion';
import { StatusChip } from './ChangesTab';

type Waiting = ChangeRequest & { projectCode: string; projectName: string; canDecide: boolean; waitingFor: string | null; waitingSince: string };

/**
 * Open change requests on the Dashboard, shown only while there are some. First those waiting for this person's
 * decision (as head of a project's department, or as a PMO approver). The PMO then sees every other open request,
 * with the step it waits at, whom it waits for and since when, so one held up anywhere is visible.
 */
export function ChangeQueue() {
  const { t, lang } = useT();
  const { data } = useLoad(() => api.get<Waiting[]>('/api/change-requests/pending'), [], 'changes-pending');
  if (!data || data.length === 0) return null;
  const mine = data.filter((c) => c.canDecide);
  const others = data.filter((c) => !c.canDecide);

  const item = (c: Waiting, i: number) => (
    <li key={c.id} className="enter" style={stagger(i)}>
      <div className="closure-main">
        <a href={`#/projects/${c.projectId}/changes`}>
          <strong>
            {c.code} · {c.projectName}
          </strong>
        </a>
        <span className="code">{c.projectCode}</span>
        <div className="muted" style={{ fontSize: 13 }}>
          {c.requestedByName} · {fmtDateTime(c.requestedAt, lang)} · {c.areas.map((a) => t(`cr_area_${a}`)).join(', ')}
        </div>
        <div style={{ fontSize: 13.5 }} dir="auto">
          {c.description}
        </div>
        {!c.canDecide && (
          <div style={{ fontSize: 13 }}>
            <strong>{t('cr_waitsAt')}</strong>{' '}
            {c.stage === 'head' ? `${t('cr_stageHead')}${c.waitingFor ? ` (${c.waitingFor})` : ` - ${t('cr_noHead')}`}` : t('cr_stagePmo')} · {t('cr_since')}{' '}
            {fmtDate(c.waitingSince, lang, true)}
          </div>
        )}
      </div>
      <div className="toolbar">
        <StatusChip c={c} />
        <a className={`btn btn-sm${c.canDecide ? ' btn-primary' : ''}`} href={`#/projects/${c.projectId}/changes`}>
          {c.canDecide ? t('cr_review') : t('cr_open')}
        </a>
      </div>
    </li>
  );

  return (
    <>
      {mine.length > 0 && (
        <section className="panel closure-queue" aria-label={t('cr_queueTitle')}>
          <div className="panel-head">
            <h2 className="panel-title">
              <GitPullRequest size={18} weight="duotone" aria-hidden /> {t('cr_queueTitle')}
            </h2>
            <span className="muted">{t('cr_queueHint')}</span>
          </div>
          <ul className="closure-list">{mine.map(item)}</ul>
        </section>
      )}
      {others.length > 0 && (
        <section className="panel closure-queue" aria-label={t('cr_trackTitle')}>
          <div className="panel-head">
            <h2 className="panel-title">
              <GitPullRequest size={18} weight="duotone" aria-hidden /> {t('cr_trackTitle')} ({others.length})
            </h2>
            <span className="muted">{t('cr_trackHint')}</span>
          </div>
          <ul className="closure-list">{others.map(item)}</ul>
        </section>
      )}
    </>
  );
}
