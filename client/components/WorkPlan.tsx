import { useEffect, useState } from 'react';
import { Diamond, ListChecks, LockKey, Plus, Trash } from '@phosphor-icons/react';
import { END_MILESTONE, START_MILESTONE, givesDirectly } from '../../shared/stageRequirements';
import type { PlanRow } from '../../shared/stageRequirements';
import { useApp } from '../lib/app';
import { useT } from '../lib/i18n';
import { useCalendar } from '../lib/calendar';
import { fmtDate } from '../lib/format';
import { DateInput } from './DateInput';
import { SearchSelect } from './SearchSelect';

// The work plan of a new project, stated step by step as in a scheduling tool: tasks (a name, a duration in working
// days, a start and a finish that follow each other, and who it is given to) and milestones (a name and a day). It
// opens with the Start milestone, on the project's start date. A secret project may state its Start and End alone.

const MAX_DAYS = 2000;

/** The duration as typed: it sets the finish once it is a whole number of days, and shows the real one again on leaving. */
function Duration({ value, onCommit, label }: { value: number; onCommit: (days: number) => void; label: string }) {
  const [text, setText] = useState(String(value || ''));
  useEffect(() => setText(String(value || '')), [value]);
  return (
    <input
      className="input num"
      inputMode="numeric"
      aria-label={label}
      value={text}
      onChange={(e) => {
        const v = e.target.value.replace(/[^\d]/g, '').slice(0, 4);
        setText(v);
        const n = Number(v);
        if (n >= 1 && n <= MAX_DAYS) onCommit(n);
      }}
      onBlur={() => setText(String(value || ''))}
    />
  );
}

interface Props {
  rows: PlanRow[];
  onChange: (rows: PlanRow[]) => void;
  secret: boolean;
  onSecret: (secret: boolean) => void;
  /** The project's dates (Basics): the plan sits inside them. */
  startDate: string;
  endDate: string;
  /** The department that runs the project: its people are given work directly, another department's through their head. */
  departmentId: number;
}

export function WorkPlan({ rows, onChange, secret, onSecret, startDate, endDate, departmentId }: Props) {
  const { meta, can } = useApp();
  const { t, lang } = useT();
  const cal = useCalendar();
  // Everyone can be named. The people of the project's department (and of a department the creator heads, and those
  // with no department) are given the task at once; anyone else is asked of their department head when the project is
  // created, as in the plan afterwards. The PMO gives work to anyone.
  const pmo = can('projects.edit_all');
  const giver = { id: meta.me.id, pmo };
  const active = meta.users.filter((u) => u.active).sort((a, b) => a.name.localeCompare(b.name));
  const deptOf = (userId: number | null) => meta.departments.find((d) => d.id === meta.users.find((u) => u.id === userId)?.departmentId) ?? null;
  const deptName = (d: { name: string; nameAr?: string | null }) => (lang === 'ar' && d.nameAr ? d.nameAr : d.name);
  const direct = (userId: number) => givesDirectly(giver, departmentId || null, deptOf(userId));
  const own = active.filter((u) => direct(u.id) && (pmo || deptOf(u.id)));
  const noDept = pmo ? [] : active.filter((u) => !deptOf(u.id));
  const others = meta.departments
    .map((d) => ({ d, people: active.filter((u) => u.departmentId === d.id && !direct(u.id)) }))
    .filter((g) => g.people.length > 0)
    .sort((a, b) => deptName(a.d).localeCompare(deptName(b.d)));
  /** Who is asked before this person has the task: their department head, or the PMO where there is none. */
  const asked = (userId: number | null) => {
    const d = userId && !direct(userId) ? deptOf(userId) : null;
    if (!d) return null;
    const who = meta.users.find((u) => u.id === userId)?.name ?? '';
    const head = meta.users.find((u) => u.id === d.headUserId)?.name;
    return head ? t('wp_asksHead', { name: who, dept: deptName(d), head }) : t('wp_asksPmo', { name: who, dept: deptName(d) });
  };
  const set = (i: number, patch: Partial<PlanRow>) => onChange(rows.map((r, j) => (j === i ? { ...r, ...patch } : r)));
  // The finish of a task that starts on this day and takes this many working days.
  const finish = (start: string, days: number) => (start ? cal.addWorkdays(cal.nextWorkday(start), Math.max(1, days) - 1) : '');
  const daysOf = (r: PlanRow) => (r.startDate && r.endDate && r.endDate >= r.startDate ? Math.max(1, cal.workdays(r.startDate, r.endDate)) : 0);
  const outside = (d: string) => !!d && ((!!startDate && d < startDate) || (!!endDate && d > endDate));
  const last = rows[rows.length - 1];
  const nextDay = () => {
    const after = last?.endDate ? cal.addWorkdays(last.endDate, last.kind === 'task' ? 1 : 0) : startDate ? cal.nextWorkday(startDate) : '';
    return after && endDate && after > endDate ? (startDate ? cal.nextWorkday(startDate) : after) : after;
  };
  const addTask = () => {
    const start = nextDay();
    onChange([...rows, { kind: 'task', name: '', startDate: start, endDate: finish(start, 1), assigneeId: null }]);
  };
  const addMilestone = () => {
    const day = last?.endDate || startDate;
    onChange([...rows, { kind: 'milestone', name: '', startDate: day, endDate: day, assigneeId: null }]);
  };
  const tasks = rows.filter((r) => r.kind === 'task');
  const named = tasks.filter((r) => r.name.trim());
  const fixed = (name: string, day: string, hint: string) => (
    <li className="wp-row wp-fixed" data-kind="milestone">
      <span className="wp-kind" aria-hidden>
        <Diamond size={14} weight="fill" />
      </span>
      <div className="wp-fixed-body">
        <strong>{name}</strong>
        <span className="muted">{hint}</span>
      </div>
      <span className="wp-fixed-date num">{day ? fmtDate(day, lang) : '—'}</span>
    </li>
  );
  let taskNo = 0;
  return (
    <section className="work-plan" aria-label={t('wp_title')}>
      <div className="wp-head">
        <div>
          <strong>
            {t('wp_title')} {secret ? '' : '*'}
          </strong>
          <span className="muted">{secret ? t('wp_hintSecret') : t('wp_hint')}</span>
        </div>
        <label className="wp-secret" data-on={secret}>
          <input type="checkbox" className="sr-only" checked={secret} onChange={(e) => onSecret(e.target.checked)} />
          <span className="wp-switch" aria-hidden>
            <i />
          </span>
          <LockKey size={15} weight={secret ? 'fill' : 'regular'} aria-hidden />
          <span>{t('wp_secret')}</span>
        </label>
      </div>
      {secret && (
        <p className="wp-secret-note" role="note">
          <LockKey size={16} weight="duotone" aria-hidden />
          <span>{t('wp_secretNote')}</span>
        </p>
      )}
      <ol className="wp-rows">
        {fixed(START_MILESTONE, startDate, t('wp_startHint'))}
        {rows.map((r, i) => {
          const n = r.kind === 'task' ? ++taskNo : 0;
          const bad = r.kind === 'task' ? outside(r.startDate) || outside(r.endDate) : outside(r.startDate);
          const title = r.kind === 'task' ? t('wp_taskN', { n }) : t('wp_milestone');
          return (
            <li key={i} className="wp-row" data-kind={r.kind} data-bad={bad || undefined}>
              <span className="wp-kind" aria-hidden>
                {r.kind === 'task' ? <ListChecks size={15} weight="bold" /> : <Diamond size={14} weight="fill" />}
              </span>
              <div className="wp-body">
                <div className="wp-line">
                  <span className="wp-no">{title}</span>
                  <input
                    className="input wp-name"
                    dir="auto"
                    maxLength={r.kind === 'task' ? 200 : 160}
                    placeholder={r.kind === 'task' ? t('wp_taskName') : t('wp_milestoneName')}
                    aria-label={`${title}: ${r.kind === 'task' ? t('wp_taskName') : t('wp_milestoneName')}`}
                    value={r.name}
                    onChange={(e) => set(i, { name: e.target.value })}
                  />
                  <button type="button" className="btn btn-ghost btn-icon btn-sm" aria-label={`${t('remove')} ${title}`} onClick={() => onChange(rows.filter((_, j) => j !== i))}>
                    <Trash size={15} />
                  </button>
                </div>
                {r.kind === 'task' ? (
                  <div className="wp-fields">
                    <label className="field wp-dur">
                      <span>{t('wp_duration')}</span>
                      <span className="wp-dur-box">
                        <Duration value={daysOf(r)} label={`${title}: ${t('wp_duration')}`} onCommit={(days) => set(i, { endDate: finish(r.startDate, days) })} />
                        <em>{t('wp_days')}</em>
                      </span>
                    </label>
                    <label className="field">
                      <span>{t('wp_start')}</span>
                      {/* Moving the start keeps the duration: the finish follows. */}
                      <DateInput value={r.startDate} min={startDate} max={endDate} onChange={(e) => set(i, { startDate: e.target.value, endDate: finish(e.target.value, daysOf(r) || 1) })} />
                    </label>
                    <label className="field">
                      <span>{t('wp_finish')}</span>
                      <DateInput value={r.endDate} min={r.startDate || startDate} max={endDate} onChange={(e) => set(i, { endDate: e.target.value })} />
                    </label>
                    <label className="field wp-who">
                      <span>{t('wp_assign')}</span>
                      <SearchSelect people className="select" value={r.assigneeId ?? ''} onChange={(e) => set(i, { assigneeId: e.target.value ? Number(e.target.value) : null })}>
                        <option value="">{t('unassigned')}</option>
                        <optgroup label={pmo ? t('op_everyone') : t('op_yourDept')}>
                          {own.map((u) => (
                            <option key={u.id} value={u.id}>
                              {u.name}
                            </option>
                          ))}
                        </optgroup>
                        {others.map(({ d, people }) => (
                          <optgroup key={d.id} label={`${deptName(d)} · ${d.headUserId ? t('op_headApproves') : t('op_pmoApproves')}`}>
                            {people.map((u) => (
                              <option key={u.id} value={u.id}>
                                {u.name}
                              </option>
                            ))}
                          </optgroup>
                        ))}
                        {noDept.length > 0 && (
                          <optgroup label={t('op_noDept')}>
                            {noDept.map((u) => (
                              <option key={u.id} value={u.id}>
                                {u.name}
                              </option>
                            ))}
                          </optgroup>
                        )}
                      </SearchSelect>
                    </label>
                  </div>
                ) : (
                  <div className="wp-fields">
                    <label className="field">
                      <span>{t('wp_date')}</span>
                      <DateInput value={r.startDate} min={startDate} max={endDate} onChange={(e) => set(i, { startDate: e.target.value, endDate: e.target.value })} />
                    </label>
                  </div>
                )}
                {bad && <em className="hint hint-warn">{t('wp_outside', { from: fmtDate(startDate, lang), to: fmtDate(endDate, lang) })}</em>}
                {r.kind === 'task' && asked(r.assigneeId) && <em className="hint wp-asks">{asked(r.assigneeId)}</em>}
              </div>
            </li>
          );
        })}
        {secret && fixed(END_MILESTONE, endDate, t('wp_endHint'))}
      </ol>
      <div className="wp-foot">
        <button type="button" className="btn btn-sm" onClick={addTask}>
          <Plus size={14} aria-hidden />
          {t('wp_addTask')}
        </button>
        <button type="button" className="btn btn-sm" onClick={addMilestone}>
          <Plus size={14} aria-hidden />
          {t('wp_addMilestone')}
        </button>
        <span className="wp-sum muted">
          {t('wp_sum', { tasks: named.length, milestones: rows.filter((r) => r.kind === 'milestone' && r.name.trim()).length + 1 + (secret ? 1 : 0), days: named.reduce((s, r) => s + daysOf(r), 0) })}
        </span>
      </div>
      <p className="wp-cal muted">{t('wp_calendar')}</p>
    </section>
  );
}
