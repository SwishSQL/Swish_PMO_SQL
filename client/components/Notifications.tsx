import { useCallback, useEffect, useState } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import { Bell, BellRinging, CalendarX, Checks, Megaphone, SealCheck, Siren, UserPlus, X, At } from '@phosphor-icons/react';
import { api } from '../api';
import { useRoute } from '../lib/app';
import { useT } from '../lib/i18n';
import type { Key as TKey } from '../lib/i18n';
import { fmtDate, fmtDateTime } from '../lib/format';
import { EASE_OUT } from '../lib/motion';
import { Drawer } from './ui';
import { openTask } from './OpenTask';
import { ActionsInBell, useMyActions } from './ActionPopup';

export interface Notification {
  id: number;
  kind: string;
  projectId: number | null;
  projectCode: string | null;
  projectName?: string | null;
  taskId: number | null;
  data: Record<string, any>;
  createdAt: string;
  read: boolean;
}

const POLL_MS = 60_000;

/** The bell in the sidebar: unread count, and the list in a drawer. */
export function NotificationBell() {
  const { t } = useT();
  const route = useRoute();
  const [unread, setUnread] = useState(0);
  const [open, setOpen] = useState(false);
  const { waiting } = useMyActions();

  const refresh = useCallback(async () => {
    try {
      setUnread((await api.get<{ unread: number }>('/api/notifications/count')).unread);
    } catch {
      /* signed out or offline: the count waits for the next tick */
    }
  }, []);

  // On arrival, every minute, when the tab comes back into view, and after moving between pages.
  useEffect(() => {
    refresh();
    const timer = window.setInterval(refresh, POLL_MS);
    const onFocus = () => document.visibilityState === 'visible' && refresh();
    document.addEventListener('visibilitychange', onFocus);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', onFocus);
    };
  }, [refresh]);
  useEffect(() => {
    refresh();
  }, [route.join('/'), refresh]); // eslint-disable-line react-hooks/exhaustive-deps

  return (
    <>
      <button
        className="btn btn-ghost btn-sm btn-icon bell"
        onClick={() => setOpen(true)}
        aria-label={unread ? t('notificationsUnread', { n: unread }) : t('notifications')}
        title={t('notifications')}
      >
        {unread || waiting ? <BellRinging size={17} weight="fill" /> : <Bell size={17} />}
        {waiting && !unread && <span className="bell-dot" aria-hidden />}
        <AnimatePresence>
          {unread > 0 && (
            <motion.span
              className="bell-count num"
              initial={{ scale: 0 }}
              animate={{ scale: 1 }}
              exit={{ scale: 0 }}
              transition={{ duration: 0.25, ease: EASE_OUT }}
            >
              {unread > 99 ? '99+' : unread}
            </motion.span>
          )}
        </AnimatePresence>
      </button>
      {open && <NotificationsDrawer onClose={() => setOpen(false)} onCount={setUnread} />}
    </>
  );
}

function NotificationsDrawer({ onClose, onCount }: { onClose: () => void; onCount: (n: number) => void }) {
  const { t, lang } = useT();
  const [list, setList] = useState<Notification[] | null>(null);
  const [mailPref, setMailPref] = useState<{ enabled: boolean; available: boolean } | null>(null);

  useEffect(() => {
    api.get<Notification[]>('/api/notifications').then(setList).catch(() => setList([]));
    api.get<{ enabled: boolean; available: boolean }>('/api/notifications/email').then(setMailPref).catch(() => undefined);
  }, []);

  const toggleMail = async (enabled: boolean) => {
    setMailPref((m) => (m ? { ...m, enabled } : m));
    try {
      setMailPref(await api.put<{ enabled: boolean; available: boolean }>('/api/notifications/email', { enabled }));
    } catch {
      setMailPref((m) => (m ? { ...m, enabled: !enabled } : m));
    }
  };

  const markRead = async (ids?: number[]) => {
    const r = await api.post<{ unread: number }>('/api/notifications/read', ids ? { ids } : {});
    onCount(r.unread);
    setList((l) => l?.map((n) => (!ids || ids.includes(n.id) ? { ...n, read: true } : n)) ?? l);
  };

  const open = async (n: Notification) => {
    if (!n.read) await markRead([n.id]);
    onClose();
    // A milestone opens in its panel where you are; everything else goes to its page.
    if (n.projectId && n.taskId && !n.kind.startsWith('change.') && !n.kind.startsWith('closure.')) return openTask(n.projectId, n.taskId);
    window.location.hash = link(n);
  };

  // The project named under a notification is a way in of its own: it opens the project, whatever the notice is.
  const leave = (n: Notification) => {
    if (!n.read) void markRead([n.id]).catch(() => undefined);
    onClose();
  };

  const unread = list?.filter((n) => !n.read).length ?? 0;
  return (
    <Drawer onClose={onClose} label={t('notifications')}>
      <div className="dialog-head" style={{ paddingBottom: 14, borderBottom: '1px solid var(--line)' }}>
        <h2 className="dialog-title">{t('notifications')}</h2>
        <div style={{ display: 'flex', gap: 6 }}>
          {unread > 0 && (
            <button className="btn btn-ghost btn-sm" onClick={() => markRead()}>
              <Checks size={15} aria-hidden />
              {t('markAllRead')}
            </button>
          )}
          <button className="btn btn-ghost btn-icon btn-sm" onClick={onClose} aria-label={t('close')}>
            <X size={16} />
          </button>
        </div>
      </div>
      <div className="dialog-body" style={{ flex: 1 }}>
        <ActionsInBell onOpened={onClose} />
        {list === null ? (
          <div className="skeleton" style={{ height: 240, borderRadius: 12 }} />
        ) : list.length === 0 ? (
          <div className="muted" style={{ padding: '24px 0', textAlign: 'center' }}>
            {t('noNotifications')}
          </div>
        ) : (
          <ul className="notif-list">
            {list.map((n, i) => (
              <motion.li
                key={n.id}
                initial={{ opacity: 0, y: 6 }}
                animate={{ opacity: 1, y: 0 }}
                transition={{ duration: 0.3, delay: Math.min(i, 10) * 0.03, ease: EASE_OUT }}
              >
                <div className={`notif ${n.read ? '' : 'unread'}`}>
                  <button className="notif-main" onClick={() => open(n)}>
                    <span className={`notif-icon k-${n.kind.split('.')[0]}`} aria-hidden>
                      {icon(n.kind)}
                    </span>
                    <span className="notif-body">
                      <span>{text(n, t, lang)}</span>
                      {detail(n) && (
                        <span className="notif-detail" dir="auto">
                          {detail(n)}
                        </span>
                      )}
                    </span>
                  </button>
                  <span className="muted notif-meta">
                    {n.projectId && n.projectCode && (
                      <>
                        <a href={`#/projects/${n.projectId}/plan`} onClick={() => leave(n)} title={t('openProject')}>
                          <span className="code">{n.projectCode}</span>
                          {n.projectName ? <span dir="auto">{n.projectName}</span> : null}
                        </a>
                        {' · '}
                      </>
                    )}
                    {fmtDateTime(n.createdAt, lang)}
                  </span>
                </div>
              </motion.li>
            ))}
          </ul>
        )}
      </div>
      {mailPref?.available && (
        <label className="notif-mail" style={{ display: 'flex', gap: 10, alignItems: 'flex-start', padding: '12px 20px', borderTop: '1px solid var(--line)', fontSize: 13 }}>
          <input type="checkbox" checked={mailPref.enabled} onChange={(e) => toggleMail(e.target.checked)} style={{ marginTop: 3 }} />
          <span>
            {t('emailMeWork')}
            <span className="muted" style={{ display: 'block', fontSize: 12 }}>{t('emailMeWorkHint')}</span>
          </span>
        </label>
      )}
    </Drawer>
  );
}

function icon(kind: string) {
  if (kind.startsWith('deadline.')) return <CalendarX size={16} />;
  if (kind === 'escalation.raised' || kind === 'request.escalated') return <Siren size={16} />;
  if (kind === 'request.reminder') return <BellRinging size={16} />;
  if (kind === 'mention') return <At size={16} />;
  if (kind === 'team.added' || kind === 'owner.requested' || kind === 'owner.decided' || kind === 'task.assigned' || kind === 'project.assigned' || kind === 'project.plan_started' || kind === 'project.request' || kind === 'project.request_decided' || kind === 'project.owner') return <UserPlus size={16} />;
  if (kind.startsWith('closure.') || kind.startsWith('change.') || kind === 'approval.on_behalf') return <SealCheck size={16} />;
  return <Megaphone size={16} />;
}

/** Where a notification takes you. */
export function link(n: Notification): string {
  if (n.kind === 'reminder.daily') return '#/my-work';
  if (n.kind === 'plan.start') return `#/portfolio/d/${(n.data as any)?.dimensionId ?? ''}`;
  // A new project to accept: on its program's page for the managers, on Follow-up for the PMO.
  if (n.kind === 'project.request') return (n.data as any)?.step && (n.data as any).step !== 'pmo' && (n.data as any)?.dimensionId ? `#/portfolio/d/${(n.data as any).dimensionId}` : '#/follow-up';
  if (n.kind === 'project.request_decided' && !n.projectId) return (n.data as any)?.dimensionId ? `#/portfolio/d/${(n.data as any).dimensionId}` : '#/portfolio';
  // Approved in my place: the change on its project, the new project on its program, the closure on its project.
  if (n.kind === 'approval.on_behalf') return (n.data as any)?.what === 'change' && n.projectId ? `#/projects/${n.projectId}/changes` : n.projectId ? `#/projects/${n.projectId}/plan` : (n.data as any)?.dimensionId ? `#/portfolio/d/${(n.data as any).dimensionId}` : '#/portfolio';
  if (n.kind === 'owner.requested') return '#/assignments';
  if (n.kind === 'reminder.weekly') return '#/updates';
  if ((n.kind.startsWith('change.') || (n.kind.startsWith('request.') && (n.data as any)?.what === 'change')) && n.projectId) return `#/projects/${n.projectId}/changes`;
  if (n.projectId && n.taskId) return `#/projects/${n.projectId}/plan?task=${n.taskId}`;
  if (n.projectId) return `#/projects/${n.projectId}/plan`;
  return '#/dashboard';
}

/** The kinds whose one line leaves out what was written with them (a note, a reason). */
const WITH_DETAIL = new Set(['escalation.raised', 'change.pending', 'change.decided', 'closure.requested', 'closure.signoff', 'closure.decided']);

/** What was written with the notice, shown under its line: why it was escalated, why it was refused. */
export function detail(n: Notification): string | null {
  if (!WITH_DETAIL.has(n.kind)) return null;
  const d: Record<string, any> = n.data ?? {};
  const s = String(d.note ?? d.reason ?? '').trim();
  return s || null;
}

type T = ReturnType<typeof useT>['t'];
export function text(n: Notification, t: T, lang: 'en' | 'ar'): string {
  const raw: Record<string, any> = n.data ?? {};
  // Names are mostly English inside Arabic sentences: isolating each keeps it whole, in its own direction.
  const iso = (s: unknown) => `\u2068${s ?? ''}\u2069`;
  const d: Record<string, any> = { ...raw, by: iso(raw.by), to: iso(raw.to), reason: iso(raw.reason), project: iso(raw.project) };
  const name = iso(`"${raw.name ?? ''}"`);
  switch (n.kind) {
    case 'deadline.pending':
      return t('n_deadlinePending', { by: d.by, name, from: fmtDate(raw.from, lang), to: fmtDate(raw.to, lang), reason: d.reason });
    case 'deadline.decided':
      return t(d.decision === 'approve' ? 'n_deadlineApproved' : 'n_deadlineRejected', { by: d.by, name, to: fmtDate(raw.to, lang) });
    case 'request.reminder':
      return t(`n_reqRemind_${String(raw.what)}` as TKey, { project: d.project, code: d.code, days: String(raw.days ?? '') });
    case 'request.escalated':
      return t(raw.step === 'final' && raw.what === 'change' && raw.waitingFor !== 'PMO' ? 'n_reqFinalHead' : 'n_reqRaised', { project: d.project, who: d.waitingFor, days: String(raw.days ?? ''), what: t(`fu_what_${String(raw.what)}` as TKey) });
    case 'escalation.raised':
      return t('n_escalation', { by: d.by, name, to: d.to, level: d.level });
    case 'task.assigned':
      return t('n_assigned', { by: d.by, name });
    case 'team.added':
      return t('n_teamAdded', { by: d.by, project: d.project });
    case 'project.assigned':
      return t('n_projectAssigned', { by: d.by, project: d.project });
    case 'project.request':
      return raw.program ? t('n_projectRequest', { by: d.by, name, program: iso(raw.program) }) : t('n_projectRequestDirect', { by: d.by, name });
    case 'project.request_decided':
      if (raw.decision === 'step') return t('n_projectRequestStep', { by: d.by, name, next: raw.nextName ? iso(raw.nextName) : t('prPmo') });
      return t(raw.decision === 'approve' ? 'n_projectRequestApproved' : 'n_projectRequestRejected', { by: d.by, name, reason: d.reason });
    case 'project.plan_started':
      return t('n_planStarted', { by: d.by, project: d.project });
    case 'project.owner':
      return t('n_projectOwner', { by: d.by, project: d.project });
    case 'change.pending':
      return t('n_changePending', { by: d.by, code: raw.code ?? '', name });
    case 'change.decided':
      return t(d.decision === 'approve' ? 'n_changeApproved' : 'n_changeRejected', { by: d.by, code: raw.code ?? '', name });
    case 'closure.requested':
      return t('n_closureRequested', { by: d.by, name });
    case 'project.closed':
      return t('n_projectClosed', { name });
    case 'closure.signoff':
      return t('n_closureSignoff', { by: d.by, name });
    case 'closure.signed':
      return t('n_closureSigned', { name });
    case 'closure.decided':
      return t(d.decision === 'approve' ? 'n_closureApproved' : 'n_closureRejected', { by: d.by, name });
    case 'reminder.daily': {
      const parts = [
        d.overdue ? t('n_partOverdue', { n: d.overdue }) : '',
        d.soon ? t('n_partSoon', { n: d.soon }) : '',
        d.stale ? t('n_partStale', { n: d.stale }) : '',
      ].filter(Boolean);
      return t('n_daily', { parts: parts.join(lang === 'ar' ? '، ' : ', ') });
    }
    case 'ai.reminder':
      return t(raw.stage === 'before' ? 'n_aiBefore' : raw.stage === 'day' ? 'n_aiDay' : 'n_aiAfter', { name, due: fmtDate(raw.due, lang), project: d.project });
    case 'ai.digest':
      return t('n_aiDigest', { project: d.project, what: iso(raw.what ?? '') });
    case 'task.coowner':
      return t('n_coowner', { by: d.by, name });
    case 'meeting.owner':
      return t(raw.kind === 'decision_needed' ? 'n_meetingDecide' : 'n_meetingAction', { by: d.by, name, project: d.project });
    case 'plan.start':
      return t('n_planStart', { by: d.by, name });
    case 'plan.manager':
      return t(raw.role === 'portfolio' ? 'n_portfolioManager' : 'n_programManager', { by: d.by, name });
    case 'department.head':
      return t('n_deptHead', { by: d.by, name });
    case 'ladder.role':
      return t(raw.role === 'ceo' ? 'n_ladderCeo' : raw.role === 'ceo_delegate' ? 'n_ladderDelegate' : 'n_ladderIbe', { by: d.by });
    case 'approval.on_behalf':
      return raw.what === 'change' ? t('n_onBehalfChange', { by: d.by, code: raw.code ?? '', name }) : t(raw.what === 'closure' ? 'n_onBehalfClosure' : 'n_onBehalfProject', { by: d.by, name });
    case 'project.sponsor':
      return t('n_sponsor', { by: d.by, project: d.project });
    case 'project.stakeholder':
      return t('n_stakeholder', { by: d.by, project: d.project });
    case 'risk.assigned':
      return t('n_riskAssigned', { by: d.by, name, project: d.project });
    case 'mention':
      return t('n_mention', { by: d.by, excerpt: iso(raw.excerpt ?? ''), project: d.project });
    case 'project.unblocked':
      return t('n_unblocked', { name, project: d.project });
    case 'owner.requested':
      return t('n_ownerRequested', { by: d.by, name, project: d.project });
    case 'owner.decided':
      return t(d.decision === 'approve' ? 'n_ownerApproved' : 'n_ownerDeclined', { by: d.by, name, to: d.to });
    case 'reminder.weekly':
      return t('n_weekly', { n: d.count, codes: iso((raw.codes ?? []).join(', ')) });
    default:
      return n.kind;
  }
}
