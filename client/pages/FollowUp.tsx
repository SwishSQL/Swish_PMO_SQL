import { useMemo, useState } from 'react';
import { motion } from 'motion/react';
import { BellRinging, CalendarX, FlagCheckered, GitPullRequest, Siren } from '@phosphor-icons/react';
import type { FollowUp as FollowUpData, FollowUpEscalation, FollowUpRequest, RequestSla } from '../../shared/types';
import { api } from '../api';
import { useApp, useLoad, useToast } from '../lib/app';
import { useT } from '../lib/i18n';
import type { Key as TKey } from '../lib/i18n';
import { deptName, fmtDate } from '../lib/format';
import { SPRING } from '../lib/motion';
import { ErrorState, PageSkeleton } from '../components/ui';
import { SearchSelect } from '../components/SearchSelect';
import { ProjectRequests } from '../components/ProjectRequests';

// The PMO's Follow-up page: every request waiting for a decision (change requests, deadline moves, project closures)
// and every open escalation, with where each one waits and for how many working days. A request nobody acts on is
// reminded, then raised, by itself (the days are set at the bottom).

type Tab = 'change' | 'deadline' | 'escalation' | 'closure';

const href = (r: { projectId: number; taskId?: number | null }, kind: Tab) =>
  kind === 'change' ? `#/projects/${r.projectId}/changes` : r.taskId ? `#/projects/${r.projectId}/plan?task=${r.taskId}` : `#/projects/${r.projectId}/plan`;

export function StateChip({ r }: { r: Pick<FollowUpRequest, 'state' | 'onHold'> }) {
  const { t } = useT();
  if (r.onHold) return <span className="fu-state fu-hold">{t('fu_onHoldShort')}</span>;
  return <span className={`fu-state fu-${r.state}`}>{t(`fu_state_${r.state}` as TKey)}</span>;
}

export function FollowUp() {
  const { t, lang } = useT();
  const { meta, can } = useApp();
  const toast = useToast();
  const { data, error, reload } = useLoad(() => api.get<FollowUpData>('/api/follow-up'), [], 'follow-up');
  const [tab, setTab] = useState<Tab>('change');
  const [q, setQ] = useState('');
  const [late, setLate] = useState(false);
  const [dept, setDept] = useState('');

  const match = (x: { projectCode: string; projectName: string; departmentId: number }, text: string) =>
    (!dept || x.departmentId === Number(dept)) && (!q.trim() || `${x.projectCode} ${x.projectName} ${text}`.toLowerCase().includes(q.trim().toLowerCase()));
  const requests = useMemo(
    () => (data?.requests ?? []).filter((r) => match(r, `${r.code} ${r.title} ${r.waitingFor} ${r.requestedByName ?? ''}`) && (!late || r.state !== 'on_time')),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [data, q, late, dept],
  );
  const escalations = useMemo(
    () => (data?.escalations ?? []).filter((e) => match(e, `${e.taskCode} ${e.taskName} ${e.toName}`) && (!late || e.days >= (data?.sla.remind ?? 2))),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [data, q, late, dept],
  );
  if (error) return <ErrorState message={error} onRetry={reload} />;
  if (!data) return <PageSkeleton />;

  const all = data.requests;
  const overdue = all.filter((r) => r.state !== 'on_time' && !r.onHold).length;
  const raised = all.filter((r) => r.state === 'escalated' || r.state === 'final').length;
  const count = (k: Tab) => (k === 'escalation' ? data.escalations.length : all.filter((r) => r.kind === k).length);
  const tabs: { key: Tab; label: string; icon: typeof Siren }[] = [
    { key: 'change', label: t('fu_tabChanges'), icon: GitPullRequest },
    { key: 'deadline', label: t('fu_tabDeadlines'), icon: CalendarX },
    { key: 'escalation', label: t('fu_tabEscalations'), icon: Siren },
    { key: 'closure', label: t('fu_tabClosures'), icon: FlagCheckered },
  ];
  const remind = async (r: FollowUpRequest) => {
    try {
      const res = await api.post<{ to: string }>('/api/follow-up/remind', { kind: r.kind, id: r.id });
      toast(t('fu_reminded', { who: res.to }));
    } catch (e) {
      toast((e as Error).message, 'bad');
    }
  };
  const rows = requests.filter((r) => r.kind === tab);

  return (
    <div className="page">
      <div className="page-head">
        <div>
          <h1 className="page-title">{t('fu_title')}</h1>
          <p className="page-sub">{t('fu_sub', { r: data.sla.remind, e: data.sla.escalate, f: data.sla.final })}</p>
        </div>
      </div>

      <ProjectRequests pendingOnly />

      <div className="fu-kpis">
        <div className="mt-kpi">
          <span className="mt-kpi-label">{t('fu_kpiWaiting')}</span>
          <span className="mt-kpi-value num">{all.length}</span>
        </div>
        <div className="mt-kpi">
          <span className="mt-kpi-label">{t('fu_kpiOverdue')}</span>
          <span className={`mt-kpi-value num${overdue ? ' fu-warn' : ''}`}>{overdue}</span>
        </div>
        <div className="mt-kpi">
          <span className="mt-kpi-label">{t('fu_kpiRaised')}</span>
          <span className={`mt-kpi-value num${raised ? ' fu-bad' : ''}`}>{raised}</span>
        </div>
        <div className="mt-kpi">
          <span className="mt-kpi-label">{t('fu_kpiEscalations')}</span>
          <span className="mt-kpi-value num">{data.escalations.length}</span>
        </div>
      </div>

      <nav className="tabs" aria-label={t('fu_title')}>
        {tabs.map((k) => (
          <button key={k.key} type="button" className="tab" aria-current={tab === k.key ? 'page' : undefined} onClick={() => setTab(k.key)}>
            {tab === k.key && <motion.span layoutId="fu-tab" className="tab-ink" transition={SPRING} />}
            <k.icon size={16} aria-hidden />
            {k.label}
            <span className="fu-count num">{count(k.key)}</span>
          </button>
        ))}
      </nav>

      <div className="filters">
        <input className="input" style={{ maxWidth: 280 }} placeholder={t('fu_search')} aria-label={t('fu_search')} value={q} onChange={(e) => setQ(e.target.value)} />
        <SearchSelect className="select" style={{ width: 'auto', minWidth: 200 }} aria-label={t('department')} value={dept} onChange={(e) => setDept(e.target.value)}>
          <option value="">{t('fu_allDepartments')}</option>
          {meta.departments.map((d) => (
            <option key={d.id} value={d.id}>
              {deptName(d, lang)}
            </option>
          ))}
        </SearchSelect>
        <label className="fu-check">
          <input type="checkbox" checked={late} onChange={(e) => setLate(e.target.checked)} /> {t('fu_lateOnly')}
        </label>
      </div>

      <div key={tab} className="panel table-wrap tab-body">
        {tab === 'escalation' ? (
          <EscalationTable rows={escalations} sla={data.sla} />
        ) : rows.length === 0 ? (
          <p className="muted" style={{ padding: 16, margin: 0 }}>
            {t('fu_none')}
          </p>
        ) : (
          <table className="table fu-table">
            <thead>
              <tr>
                <th>{t('fu_colRequest')}</th>
                <th>{t('project')}</th>
                <th>{t('fu_colBy')}</th>
                <th>{t('fu_colWaitingFor')}</th>
                <th className="num">{t('fu_colDays')}</th>
                <th>{t('status')}</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={`${r.kind}:${r.id}`} className={r.state === 'escalated' || r.state === 'final' ? 'fu-row-raised' : ''}>
                  <td>
                    <a className="fu-link" href={href(r, r.kind)}>
                      <span className="code">{r.code}</span> <span dir="auto">{r.title}</span>
                    </a>
                  </td>
                  <td>
                    <a className="fu-link" href={`#/projects/${r.projectId}/plan`}>
                      <span className="code">{r.projectCode}</span> <span dir="auto">{r.projectName}</span>
                    </a>
                  </td>
                  <td>
                    {r.requestedByName ?? '-'}
                    <div className="muted" style={{ fontSize: 12 }}>
                      {fmtDate(r.requestedAt, lang, true)}
                    </div>
                  </td>
                  <td>
                    <strong>{r.waitingFor}</strong>
                    <div className="muted" style={{ fontSize: 12 }}>
                      {t(`fu_stage_${r.stage}` as TKey)}
                      {r.escalatedTo && ` · ${t('fu_raisedTo', { who: r.escalatedTo })}`}
                    </div>
                  </td>
                  <td className="num">{r.onHold ? '-' : r.days}</td>
                  <td>
                    <StateChip r={r} />
                  </td>
                  <td style={{ textAlign: 'end', whiteSpace: 'nowrap' }}>
                    {!r.onHold && (
                      <button className="btn btn-ghost btn-sm" onClick={() => remind(r)} title={t('fu_remindHint', { who: r.waitingFor })}>
                        <BellRinging size={14} aria-hidden /> {t('fu_remind')}
                      </button>
                    )}
                    <a className="btn btn-sm" href={href(r, r.kind)}>
                      {t('cr_open')}
                    </a>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>

      {can('projects.edit_all') && <SlaSettings sla={data.sla} onSaved={reload} />}
    </div>
  );
}

function EscalationTable({ rows, sla }: { rows: FollowUpEscalation[]; sla: RequestSla }) {
  const { t, lang } = useT();
  if (rows.length === 0)
    return (
      <p className="muted" style={{ padding: 16, margin: 0 }}>
        {t('fu_noEscalations')}
      </p>
    );
  return (
    <table className="table fu-table">
      <thead>
        <tr>
          <th>{t('fu_colMilestone')}</th>
          <th>{t('project')}</th>
          <th>{t('fu_colLevel')}</th>
          <th>{t('fu_colRaised')}</th>
          <th className="num">{t('fu_colDays')}</th>
          <th />
        </tr>
      </thead>
      <tbody>
        {rows.map((e) => (
          <tr key={e.id} className={e.days >= sla.escalate ? 'fu-row-raised' : ''}>
            <td>
              <a className="fu-link" href={`#/projects/${e.projectId}/plan?task=${e.taskId}`}>
                <span className="code">{e.taskCode}</span> <span dir="auto">{e.taskName}</span>
              </a>
              <div className="muted" style={{ fontSize: 12 }}>
                {t('fu_due', { d: fmtDate(e.dueDate, lang, true) })}
              </div>
            </td>
            <td>
              <a className="fu-link" href={`#/projects/${e.projectId}/plan`}>
                <span className="code">{e.projectCode}</span> <span dir="auto">{e.projectName}</span>
              </a>
            </td>
            <td>
              <strong>{t('fu_level', { n: e.level })}</strong> · {e.toName}
              {e.note && (
                <div className="muted" style={{ fontSize: 12 }} dir="auto">
                  {e.note}
                </div>
              )}
            </td>
            <td>{fmtDate(e.raisedAt, lang, true)}</td>
            <td className="num">{e.days}</td>
            <td style={{ textAlign: 'end' }}>
              <a className="btn btn-sm" href={`#/projects/${e.projectId}/plan?task=${e.taskId}`}>
                {t('cr_open')}
              </a>
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

/** How many working days a request may wait before the reminder, the escalation and the last step. */
function SlaSettings({ sla, onSaved }: { sla: RequestSla; onSaved: () => void }) {
  const { t } = useT();
  const toast = useToast();
  const [v, setV] = useState(sla);
  const [busy, setBusy] = useState(false);
  const changed = v.remind !== sla.remind || v.escalate !== sla.escalate || v.final !== sla.final;
  const field = (k: keyof RequestSla, label: string) => (
    <label className="field" style={{ maxWidth: 170 }}>
      <span>{label}</span>
      <input className="input num" type="number" min={1} max={30} value={v[k]} onChange={(e) => setV({ ...v, [k]: Number(e.target.value) })} />
    </label>
  );
  return (
    <section className="panel fu-sla">
      <h2 className="panel-title">{t('fu_slaTitle')}</h2>
      <p className="muted" style={{ marginTop: 4 }}>
        {t('fu_slaHint')}
      </p>
      <div className="fu-sla-row">
        {field('remind', t('fu_slaRemind'))}
        {field('escalate', t('fu_slaEscalate'))}
        {field('final', t('fu_slaFinal'))}
        <button
          className="btn btn-primary"
          disabled={!changed || busy}
          onClick={async () => {
            setBusy(true);
            try {
              await api.put('/api/follow-up/sla', v);
              toast(t('saved'));
              onSaved();
            } catch (e) {
              toast((e as Error).message, 'bad');
            } finally {
              setBusy(false);
            }
          }}
        >
          {t('save')}
        </button>
      </div>
    </section>
  );
}
