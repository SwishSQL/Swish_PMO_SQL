import type { FollowUpRequest } from '../../shared/types';
import { api } from '../api';
import { useLoad, useToast } from '../lib/app';
import { useT } from '../lib/i18n';
import type { Key as TKey } from '../lib/i18n';
import { fmtDate } from '../lib/format';
import { StateChip } from '../pages/FollowUp';

// On My work: the requests this person made that still wait (change requests, deadline moves, closures), with where
// each one is and for how many working days, and a reminder to send. Shown only while something waits.

export function MyRequests() {
  const { t, lang } = useT();
  const toast = useToast();
  const { data } = useLoad(() => api.get<FollowUpRequest[]>('/api/my-requests'), [], 'my-requests');
  if (!data || data.length === 0) return null;
  return (
    <section className="panel my-requests" aria-label={t('fu_myTitle')}>
      <div className="panel-head">
        <h2 className="panel-title">{t('fu_myTitle')}</h2>
        <span className="muted">{t('fu_myHint')}</span>
      </div>
      <ul className="closure-list">
        {data.map((r) => (
          <li key={`${r.kind}:${r.id}`}>
            <div className="closure-main">
              <a href={r.kind === 'change' ? `#/projects/${r.projectId}/changes` : r.taskId ? `#/projects/${r.projectId}/plan?task=${r.taskId}` : `#/projects/${r.projectId}/plan`}>
                <strong dir="auto">
                  {t(`fu_what_${r.kind}` as TKey)} · {r.code} · {r.projectName}
                </strong>
              </a>
              <div className="muted" style={{ fontSize: 13 }} dir="auto">
                {r.title}
              </div>
              <div style={{ fontSize: 13 }}>
                {r.onHold ? t('fu_onHold') : t('fu_waitingFor', { who: r.waitingFor, n: r.days })} · {t(`fu_stage_${r.stage}` as TKey)} · {fmtDate(r.requestedAt, lang, true)}
              </div>
            </div>
            <div className="toolbar">
              <StateChip r={r} />
              {!r.onHold && (
                <button
                  className="btn btn-sm"
                  onClick={async () => {
                    try {
                      const res = await api.post<{ to: string }>('/api/follow-up/remind', { kind: r.kind, id: r.id });
                      toast(t('fu_reminded', { who: res.to }));
                    } catch (e) {
                      toast((e as Error).message, 'bad');
                    }
                  }}
                >
                  {t('fu_remind')}
                </button>
              )}
            </div>
          </li>
        ))}
      </ul>
    </section>
  );
}
