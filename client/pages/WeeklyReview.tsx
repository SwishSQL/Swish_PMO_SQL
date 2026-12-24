import { useEffect, useMemo, useRef, useState } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import { CountUp, EASE_OUT, stagger } from '../lib/motion';
import { ArrowRight, ArrowsHorizontal, ArrowSquareOut, CaretLeft, CaretRight, PencilSimple, Presentation, X } from '@phosphor-icons/react';
import type { Health, MeetingNote, NoteKind, ProjectSummary, StatusUpdate } from '../../shared/types';
import { addDays, diffDays, weekStart } from '../../shared/dates';
import { expectedProgress } from '../../shared/schedule';
import { api } from '../api';
import { navigate, useApp, useLoad, useToast } from '../lib/app';
import { useT } from '../lib/i18n';
import type { Key } from '../lib/i18n';
import { useColumnWidths } from '../lib/columnWidths';
import { deptName, fmtDate, fmtDateTime, projectName, timeAway } from '../lib/format';
import { UpdateDialog } from '../components/UpdateDialog';
import { MeetingBrief } from '../components/MeetingBrief';
import { deptColor, Empty, ErrorState, HealthBadge, HealthIcon, Meter, PageSkeleton, Person, Segmented } from '../components/ui';
import { LearnMore } from '../components/Tour';

interface WeekData {
  week: string;
  updates: StatusUpdate[];
  previous: StatusUpdate[];
}

// The columns of the stand-up table, in order. Each can be made wider or narrower; the action at the end of a row
// is not one of them and keeps the room that remains.
const COLUMNS = ['project', 'manager', 'start', 'end', 'health', 'progress', 'decisions', 'status'] as const;
const HEADING: Record<(typeof COLUMNS)[number], Key> = {
  project: 'project',
  manager: 'manager',
  start: 'su_start',
  end: 'su_end',
  health: 'health',
  progress: 'progress',
  decisions: 'decisions',
  status: 'status',
};
/** An end date this close is worth a second look. */
const NEAR_END_DAYS = 14;

const RANK: Record<Health, number> = { off_track: 0, at_risk: 1, not_started: 3, on_track: 2, done: 4 };

function weekFromHash(fallback: string): string {
  const m = window.location.hash.match(/week=(\d{4}-\d{2}-\d{2})/);
  return m ? weekStart(m[1]) : fallback;
}

export function WeeklyReview({ meeting }: { meeting: boolean }) {
  const { meta, quarterId, user, can } = useApp();
  const { t, lang } = useT();
  const thisWeek = weekStart(meta.today);
  const [week, setWeek] = useState(() => weekFromHash(thisWeek));
  const [writing, setWriting] = useState<ProjectSummary | null>(null);
  const projects = useLoad(() => api.get<ProjectSummary[]>(`/api/projects?quarter=${quarterId ?? ''}`), [quarterId], 'projects-quarter');
  const updates = useLoad(() => api.get<WeekData>(`/api/updates?week=${week}`), [week]);
  const cols = useColumnWidths(`pmo.cols.standup.${meta.me.id}`, COLUMNS);

  const goWeek = (w: string) => {
    setWeek(w);
    window.history.replaceState(null, '', `#/updates${meeting ? '/meeting' : ''}?week=${w}`);
  };

  const rows = useMemo(() => {
    if (!projects.data || !updates.data) return [];
    const byProject = new Map(updates.data.updates.map((u) => [u.projectId, u]));
    const prev = new Map(updates.data.previous.map((p) => [p.projectId, p]));
    return projects.data
      .filter((p) => p.startDate <= addDays(week, 6) && p.health !== 'done')
      .map((p) => ({ p, u: byProject.get(p.id) ?? null, prev: prev.get(p.id) ?? null }))
      .sort((a, b) => RANK[a.u?.health ?? a.p.health] - RANK[b.u?.health ?? b.p.health] || a.p.code.localeCompare(b.p.code));
  }, [projects.data, updates.data, week]);

  const err = projects.error ?? updates.error;
  if (err) return <ErrorState message={err} onRetry={() => { projects.reload(); updates.reload(); }} />;
  if (!projects.data || !updates.data) return <PageSkeleton />;

  const filed = rows.filter((r) => r.u).length;
  const canWrite = (p: ProjectSummary) =>
    can('projects.edit_all') || (can('updates.write') && can('projects.edit_own') && p.managerId === meta.me.id);

  if (meeting) {
    return (
      <Meeting
        rows={rows}
        week={week}
        onExit={() => navigate(`/updates?week=${week}`)}
        onNoteAdded={() => {
          updates.reload();
          projects.reload();
        }}
      />
    );
  }

  return (
    <>
      <div className="page-head">
        <div>
          <h1 className="page-title">{t('weeklyReview')}</h1>
          <LearnMore page="standup" />
          <p className="page-sub">{t('updatesFiled', { n: filed, total: rows.length })}</p>
        </div>
        <div className="toolbar">
          <div className="week-nav">
            <button className="btn btn-ghost btn-icon" onClick={() => goWeek(addDays(week, -7))} aria-label={t('previousWeek')}>
              {lang === 'ar' ? <CaretRight size={16} /> : <CaretLeft size={16} />}
            </button>
            <span className="week-label">{t('weekOf', { d: fmtDate(week, lang, true) })}</span>
            <button className="btn btn-ghost btn-icon" onClick={() => goWeek(addDays(week, 7))} aria-label={t('nextWeek')} disabled={week >= thisWeek}>
              {lang === 'ar' ? <CaretLeft size={16} /> : <CaretRight size={16} />}
            </button>
          </div>
          <button className="btn btn-primary" onClick={() => navigate(`/updates/meeting?week=${week}`)} disabled={rows.length === 0}>
            <Presentation size={16} aria-hidden />
            {t('startMeeting')}
          </button>
        </div>
      </div>

      {rows.length === 0 ? (
        <div className="panel">
          <Empty title={t('noProjectsTitle')} />
        </div>
      ) : (
        <div className="panel">
          <div className="table-wrap">
          <table
            className={`table su-table${cols.widths ? ' is-sized' : ''}`}
            ref={cols.table}
            style={cols.total ? { width: `max(100%, ${cols.total}px)` } : undefined}
          >
            {cols.widths && (
              <colgroup>
                {COLUMNS.map((id) => (
                  <col key={id} style={{ width: cols.widths![id] }} />
                ))}
                <col />
              </colgroup>
            )}
            <thead>
              <tr>
                {COLUMNS.map((id) => (
                  <th key={id}>
                    <span className="su-th">{t(HEADING[id])}</span>
                    <button
                      type="button"
                      className={`col-resize${cols.dragging === id ? ' is-on' : ''}`}
                      aria-label={t('su_resize', { col: t(HEADING[id]) })}
                      title={t('su_resize', { col: t(HEADING[id]) })}
                      onPointerDown={(e) => cols.begin(id, e)}
                      onKeyDown={(e) => cols.onKey(id, e)}
                    />
                  </th>
                ))}
                <th />
              </tr>
            </thead>
            <tbody>
              {rows.map(({ p, u, prev }, i) => {
                const d = meta.departments.find((x) => x.id === p.departmentId);
                const delta = u && prev ? u.progress - prev.progress : null;
                // How long is left, read against today whichever week is shown.
                const past = p.endDate < meta.today;
                const near = !past && diffDays(meta.today, p.endDate) <= NEAR_END_DAYS;
                return (
                  <tr key={p.id} className="enter" style={stagger(i)}>
                    <td>
                      <a className="cell-project" href={`#/projects/${p.id}/updates`} style={{ textDecoration: 'none' }}>
                        <span className="code">
                          <span className="swatch" style={{ background: deptColor(d?.colorSlot), display: 'inline-block', marginInlineEnd: 6, verticalAlign: '-1px' }} />
                          {p.code} {deptName(d, lang)}
                        </span>
                        <strong>{projectName(p, lang)}</strong>
                      </a>
                    </td>
                    <td>
                      <Person user={user(p.managerId)} name={p.managerName} />
                    </td>
                    <td data-sort={p.startDate}>
                      <span className="su-date">
                        <span className="num">{fmtDate(p.startDate, lang, true)}</span>
                        {p.startDate > meta.today && <small>{t('su_startsIn', { when: timeAway(p.startDate, meta.today, lang) })}</small>}
                      </span>
                    </td>
                    <td data-sort={p.endDate}>
                      <span className="su-date">
                        <span className="num">{fmtDate(p.endDate, lang, true)}</span>
                        <small className={past ? 'is-past' : near ? 'is-near' : undefined}>{t(past ? 'su_ended' : 'su_endsIn', { when: timeAway(p.endDate, meta.today, lang) })}</small>
                      </span>
                    </td>
                    <td>
                      {u ? (
                        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                          {prev && prev.health !== u.health && (
                            <>
                              <span className={`h-${prev.health}`} title={t(`health_${prev.health}`)} style={{ display: 'inline-flex', opacity: 0.6 }}>
                                <HealthIcon health={prev.health} size={14} />
                              </span>
                              <ArrowRight size={12} className="muted" style={{ transform: lang === 'ar' ? 'scaleX(-1)' : undefined }} aria-hidden />
                            </>
                          )}
                          <HealthBadge health={u.health} />
                        </span>
                      ) : (
                        <span className="muted">-</span>
                      )}
                    </td>
                    <td className="num">
                      {u ? `${u.progress}%` : '-'}
                      {delta !== null && delta !== 0 && (
                        <span style={{ fontSize: 12, marginInlineStart: 6, color: delta > 0 ? 'var(--ok)' : 'var(--bad)' }}>
                          {delta > 0 ? '+' : ''}
                          {delta}
                        </span>
                      )}
                    </td>
                    <td style={{ maxWidth: 280 }}>
                      {u?.decisions ? (
                        <span style={{ display: '-webkit-box', WebkitLineClamp: 2, WebkitBoxOrient: 'vertical', overflow: 'hidden', fontWeight: 500 }}>{u.decisions}</span>
                      ) : (
                        <span className="muted">-</span>
                      )}
                    </td>
                    <td>
                      {u ? (
                        <span className="su-date">
                          <span className="ink-2">{t('filed')}</span>
                          <small>{fmtDateTime(u.submittedAt, lang)}</small>
                        </span>
                      ) : (
                        <span className="pill h-at_risk">{t('pending')}</span>
                      )}
                    </td>
                    <td style={{ textAlign: 'end' }}>
                      {canWrite(p) && week === thisWeek && (
                        <button className="btn btn-sm" onClick={() => setWriting(p)}>
                          <PencilSimple size={14} aria-hidden />
                          {u ? t('edit') : t('writeUpdate')}
                        </button>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
          </div>
          <div className="table-foot">
            <span>
              <ArrowsHorizontal size={15} aria-hidden />
              {t('su_colsHint')}
            </span>
            {cols.widths && (
              <button type="button" className="btn btn-ghost btn-sm" onClick={cols.reset}>
                {t('su_colsReset')}
              </button>
            )}
          </div>
        </div>
      )}

      {writing && (
        <UpdateDialog
          projectId={writing.id}
          projectLabel={`${writing.code} ${projectName(writing, lang)}`}
          week={week}
          existing={rows.find((r) => r.p.id === writing.id)?.u}
          planProgress={writing.progress}
          currentHealth={writing.health}
          onClose={() => setWriting(null)}
          onSaved={() => {
            setWriting(null);
            updates.reload();
            projects.reload();
          }}
        />
      )}
    </>
  );
}

// ---- Meeting mode -------------------------------------------------------------
// One project per screen, worst news first, notes captured as decisions and
// actions against the update they were raised on.

function Meeting({
  rows,
  week,
  onExit,
  onNoteAdded,
}: {
  rows: { p: ProjectSummary; u: StatusUpdate | null; prev: StatusUpdate | null }[];
  week: string;
  onExit: () => void;
  onNoteAdded: () => void;
}) {
  const { meta, user } = useApp();
  const { t, lang } = useT();
  const toast = useToast();
  const [i, setI] = useState(0);
  const [kind, setKind] = useState<NoteKind>('decision');
  // One draft per project: a half-typed note stays with the project it was
  // written for when the agenda moves on, and is there again on coming back.
  const [drafts, setDrafts] = useState<Record<number, string>>({});
  const [extra, setExtra] = useState<Record<number, MeetingNote[]>>({});
  const row = rows[Math.min(i, rows.length - 1)];
  // Slide forward or back depending on which way the agenda moved.
  const prevI = useRef(i);
  const dir = i >= prevI.current ? 1 : -1;
  useEffect(() => {
    prevI.current = i;
  }, [i]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.target as HTMLElement).closest('input, textarea, select')) return;
      // A popup open over the meeting takes its own keys: Esc closes it, not the meeting.
      if (document.querySelector('.scrim')) return;
      const fwd = lang === 'ar' ? 'ArrowLeft' : 'ArrowRight';
      const back = lang === 'ar' ? 'ArrowRight' : 'ArrowLeft';
      if (e.key === fwd || e.key === 'j') setI((x) => Math.min(rows.length - 1, x + 1));
      if (e.key === back || e.key === 'k') setI((x) => Math.max(0, x - 1));
      if (e.key === 'Escape') onExit();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [rows.length, onExit, lang]);

  useEffect(() => {
    document.body.style.overflow = 'hidden';
    return () => {
      document.body.style.overflow = '';
    };
  }, []);

  if (!row) return null;
  const { p, u, prev } = row;
  const d = meta.departments.find((x) => x.id === p.departmentId);
  const expected = expectedProgress(p.startDate, p.endDate, meta.today);
  const next = p.milestones.find((m) => !m.done);
  // Notes just added show at once; the reload that follows brings the same
  // rows back, so keep one copy of each.
  const notes = [...(u?.notes ?? []), ...(u ? extra[u.id] ?? [] : [])].filter(
    (n, idx, all) => all.findIndex((x) => x.id === n.id) === idx,
  );

  const text = drafts[p.id] ?? '';
  const setText = (value: string) => setDrafts((d) => ({ ...d, [p.id]: value }));

  const addNote = async () => {
    if (!u || !text.trim()) return;
    // Captured now: the agenda may move while the request is in flight.
    const projectId = p.id;
    try {
      const n = await api.post<MeetingNote>(`/api/updates/${u.id}/notes`, { kind, body: text.trim() });
      setExtra((x) => ({ ...x, [u.id]: [...(x[u.id] ?? []), n] }));
      setDrafts((d) => ({ ...d, [projectId]: '' }));
      onNoteAdded();
    } catch (e) {
      toast((e as Error).message, 'bad');
    }
  };

  return (
    <div className="meeting" role="dialog" aria-modal="true" aria-label={t('weeklyReview')}>
      <aside className="meeting-agenda">
        <div style={{ padding: '0 10px 12px', display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
          <strong>{t('agenda')}</strong>
          <span className="code">{t('weekOf', { d: fmtDate(week, lang) })}</span>
        </div>
        {rows.map((r, idx) => (
          <button key={r.p.id} className="agenda-item" aria-current={idx === i} onClick={() => setI(idx)}>
            <span className={`h-${r.u?.health ?? 'not_started'}`} style={{ display: 'inline-flex' }}>
              <HealthIcon health={r.u?.health ?? 'not_started'} size={15} />
            </span>
            <span className="agenda-name">{projectName(r.p, lang)}</span>
            <span className="code">{r.p.code.replace('PRJ-', '')}</span>
          </button>
        ))}
        <div style={{ marginTop: 'auto', padding: '16px 10px 0', fontSize: 12, color: 'var(--ink-3)', display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' }}>
          <kbd>{lang === 'ar' ? '→' : '←'}</kbd>
          <kbd>{lang === 'ar' ? '←' : '→'}</kbd>
          <kbd>Esc</kbd>
        </div>
      </aside>

      <section className="meeting-stage">
        <div className="meeting-top" style={{ position: 'relative', zIndex: 1 }}>
          <span className="code">{t('ofN', { i: Math.min(i, rows.length - 1) + 1, n: rows.length })}</span>
          <div className="toolbar">
            <button className="btn" disabled={i === 0} onClick={() => setI(i - 1)}>
              {t('back')}
            </button>
            <button className="btn btn-primary" disabled={i >= rows.length - 1} onClick={() => setI(i + 1)}>
              {t('next')}
            </button>
            <button className="btn btn-ghost" onClick={onExit}>
              <X size={16} aria-hidden />
              {t('exitMeeting')}
            </button>
          </div>
        </div>

        <AnimatePresence mode="wait" custom={dir}>
        <motion.div
          className="mt-slide"
          key={p.id}
          custom={dir}
          variants={{
            enter: (d: number) => ({ opacity: 0, x: d * (lang === 'ar' ? -48 : 48) }),
            center: { opacity: 1, x: 0 },
            exit: (d: number) => ({ opacity: 0, x: d * (lang === 'ar' ? 48 : -48) }),
          }}
          initial="enter"
          animate="center"
          exit="exit"
          transition={{ duration: 0.38, ease: EASE_OUT }}
        >
        <div className="mt-hero">
          <div className="mt-id">
            <div className="code">
              <span className="swatch" style={{ background: deptColor(d?.colorSlot), display: 'inline-block', marginInlineEnd: 6, verticalAlign: '-1px' }} />
              {p.code} · {deptName(d, lang)} · {t(`stage_${p.stage}` as never)}
            </div>
            <h2 className="meeting-title" title={projectName(p, lang)}>
              {projectName(p, lang)}
            </h2>
            <div className="mt-who">
              <Person user={user(p.managerId)} name={p.managerName} />
              <span title={t('healthFromPlan')}>
                <HealthBadge health={p.health} pill />
              </span>
              <a className="btn btn-ghost btn-sm" href={`#/projects/${p.id}/plan`} target="_blank" rel="noreferrer">
                <ArrowSquareOut size={14} aria-hidden /> {t('mbOpenProject')}
              </a>
              {prev && u && prev.health !== u.health && (
                <span className="muted" style={{ fontSize: 12.5 }}>
                  {t('previousWeek')}: {t(`health_${prev.health}`)}
                </span>
              )}
            </div>
          </div>
          <div className="mt-kpis">
            <div className="mt-kpi">
              <span className="mt-kpi-label">{t('progress')}</span>
              <span className="mt-kpi-value num">
                <CountUp value={u?.progress ?? p.progress} duration={0.9} />%
              </span>
              <Meter value={u?.progress ?? p.progress} expected={expected} />
              <span className="mt-kpi-note" style={{ color: expected - (u?.progress ?? p.progress) > 3 ? 'var(--bad)' : undefined }}>
                {expected - (u?.progress ?? p.progress) > 3 ? t('behindBy', { n: expected - (u?.progress ?? p.progress) }) : t('vsTime', { n: expected })}
              </span>
            </div>
            <div className="mt-kpi">
              <span className="mt-kpi-label">{t('start')}</span>
              <span className="mt-kpi-value num">{fmtDate(p.startDate, lang, true)}</span>
              <span className="mt-kpi-note">{t(p.startDate > meta.today ? 'su_startsIn' : 'su_started', { when: timeAway(p.startDate, meta.today, lang) })}</span>
            </div>
            <div className="mt-kpi">
              <span className="mt-kpi-label">{t('finish')}</span>
              <span className="mt-kpi-value num" style={{ color: p.health !== 'done' && p.endDate < meta.today ? 'var(--bad)' : undefined }}>
                {fmtDate(p.endDate, lang, true)}
              </span>
              <span className="mt-kpi-note" style={{ color: p.health !== 'done' && p.endDate < meta.today ? 'var(--bad)' : undefined }}>
                {t(p.endDate < meta.today ? 'su_ended' : 'su_endsIn', { when: timeAway(p.endDate, meta.today, lang) })}
              </span>
              {p.baselineFinish && p.baselineSlip ? (
                <span className="mt-kpi-note" style={{ color: 'var(--bad)' }}>
                  {t('movedFrom', { d: fmtDate(p.baselineFinish, lang) })}
                </span>
              ) : null}
            </div>
            <div className="mt-kpi mt-kpi-wide">
              <span className="mt-kpi-label">{t('nextMilestone')}</span>
              {next ? (
                <>
                  <span className="mt-kpi-value num" style={{ color: next.date < meta.today ? 'var(--bad)' : undefined }}>
                    {fmtDate(next.date, lang, true)}
                  </span>
                  <span className="mt-kpi-note clamp-1" title={next.name}>
                    {next.name}
                  </span>
                </>
              ) : (
                <span className="mt-kpi-value">-</span>
              )}
            </div>
          </div>
        </div>

        <MeetingBrief projectId={p.id} week={week} onNoteAdded={onNoteAdded} />
        </motion.div>
        </AnimatePresence>
      </section>
    </div>
  );
}
