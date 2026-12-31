import { useState } from 'react';
import { CheckCircle, Clock, PencilSimple, Signature, XCircle } from '@phosphor-icons/react';
import type { ProjectDetail } from '../../shared/types';
import { api } from '../api';
import { useApp, useToast } from '../lib/app';
import { useT } from '../lib/i18n';
import { Avatar, Dialog, Field } from './ui';
import { SearchSelect } from './SearchSelect';

// Who signs the closure of a project off: one person or several, from its key stakeholders only (the accounts the
// project names as key stakeholders). Picked when the project is created, changed by the PMO; a project cannot be
// closed before. A request to close reaches each of them, and each signs it off here (or
// sends it back with the reason) before the PMO approves.

export function ClosureSignoff({ detail, canGovern, onChanged }: { detail: ProjectDetail; canGovern: boolean; onChanged: () => void }) {
  const { t } = useT();
  const { meta, can } = useApp();
  const toast = useToast();
  const p = detail.project;
  const pmo = can('projects.edit_all');
  const c = detail.closure;
  const pending = c?.status === 'pending';
  const closed = p.health === 'done';
  const [editing, setEditing] = useState<number[] | null>(null);
  const [deciding, setDeciding] = useState<'approve' | 'reject' | null>(null);
  /** Signing in the CEO's place (I am the one named to approve for them), not for myself. */
  const [forCeo, setForCeo] = useState(false);
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const mine = p.signoff.includes(meta.me.id);
  const ceo = meta.actsFor && p.signoff.includes(meta.actsFor.id) ? meta.actsFor : null;
  if (!pmo && !canGovern && !mine && !ceo) return null;
  if (closed && !p.signoff.length) return null;
  const userOf = (id: number) => meta.users.find((u) => u.id === id);
  // What each has said on the request that waits (or on the one that closed the project).
  const saidBy = new Map((pending || closed ? (c?.signoffs ?? []) : []).map((s) => [s.userId, s]));
  const myTurn = mine && pending && saidBy.get(meta.me.id)?.decision !== 'approve';
  // The CEO is named and has not signed: I sign in their place (never the closure I asked for myself).
  const ceoTurn = !!ceo && pending && saidBy.get(ceo.id)?.decision !== 'approve' && c?.requestedBy !== meta.me.id;
  const done = p.signoff.filter((id) => saidBy.get(id)?.decision === 'approve').length;
  // Only the key stakeholders can be named.
  const key = meta.users.filter((u) => u.active && p.keyStakeholders.includes(u.id)).sort((a, b) => a.name.localeCompare(b.name));
  const sponsor = key.find((u) => !!p.sponsor && u.name.trim().toLowerCase() === p.sponsor.trim().toLowerCase());

  const save = async () => {
    if (!editing) return;
    setBusy(true);
    try {
      await api.put(`/api/projects/${p.id}/signoff`, { userIds: editing });
      setEditing(null);
      onChanged();
      toast(t('saved'));
    } catch (e) {
      toast((e as Error).message, 'bad');
    } finally {
      setBusy(false);
    }
  };
  const decide = async () => {
    if (!deciding || !c) return;
    setBusy(true);
    try {
      await api.post(`/api/closure-requests/${c.id}/signoff`, { decision: deciding, note, ...(forCeo ? { forCeo: true } : {}) });
      setDeciding(null);
      setForCeo(false);
      setNote('');
      onChanged();
      toast(t('saved'));
    } catch (e) {
      toast((e as Error).message, 'bad');
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="signoff" data-empty={!p.signoff.length || undefined} data-turn={myTurn || ceoTurn || undefined} aria-label={t('so_title')}>
      <div className="signoff-head">
        <span className="signoff-icon" aria-hidden>
          <Signature size={18} weight="duotone" />
        </span>
        <div>
          <strong>{t('so_title')}</strong>
          <span className="muted">
            {myTurn ? t('so_yours') : ceoTurn ? t('ob_signYours', { name: ceo!.name }) : !p.signoff.length ? (pmo ? t('so_nonePmo') : t('so_none')) : pending ? t('so_progress', { done, total: p.signoff.length }) : t('so_hint')}
          </span>
        </div>
        {myTurn && (
          <span className="signoff-actions">
            <button
              className="btn btn-sm btn-primary"
              onClick={() => {
                setForCeo(false);
                setDeciding('approve');
              }}
            >
              {t('so_sign')}
            </button>
            <button
              className="btn btn-sm"
              onClick={() => {
                setForCeo(false);
                setDeciding('reject');
              }}
            >
              {t('so_reject')}
            </button>
          </span>
        )}
        {ceoTurn && (
          <span className="signoff-actions">
            <button
              className={`btn btn-sm${myTurn ? '' : ' btn-primary'}`}
              title={t('ob_hint', { name: ceo!.name })}
              onClick={() => {
                setForCeo(true);
                setDeciding('approve');
              }}
            >
              {t('ob_sign')}
            </button>
          </span>
        )}
        {pmo && !closed && (
          <button className={`btn btn-sm ${p.signoff.length ? '' : 'btn-primary'}`} onClick={() => setEditing(p.signoff)}>
            <PencilSimple size={14} aria-hidden />
            {t('so_edit')}
          </button>
        )}
      </div>
      {p.signoff.length > 0 && (
        <ul className="signoff-people">
          {p.signoff.map((id) => {
            const u = userOf(id);
            const s = saidBy.get(id);
            const state = s?.decision === 'approve' ? 'signed' : s?.decision === 'reject' ? 'rejected' : pending ? 'waiting' : 'named';
            return (
              <li key={id} data-state={state} title={s?.note ?? undefined}>
                <Avatar user={u} size="sm" />
                <span className="signoff-name">{u?.name ?? `#${id}`}</span>
                {state === 'signed' && (
                  <span className="signoff-state">
                    <CheckCircle size={14} weight="fill" aria-hidden /> {t('so_signed')}
                    {s?.by ? ` · ${t('ob_by', { by: s.by })}` : ''}
                  </span>
                )}
                {state === 'waiting' && (
                  <span className="signoff-state">
                    <Clock size={14} aria-hidden /> {t('so_waiting')}
                  </span>
                )}
                {state === 'rejected' && (
                  <span className="signoff-state">
                    <XCircle size={14} weight="fill" aria-hidden /> {t('so_rejected')}
                  </span>
                )}
              </li>
            );
          })}
        </ul>
      )}

      {editing && (
        <Dialog
          title={t('so_title')}
          onClose={() => setEditing(null)}
          width={520}
          footer={
            <>
              <button className="btn" onClick={() => setEditing(null)}>
                {t('cancel')}
              </button>
              <button className="btn btn-primary" disabled={busy || !editing.length} onClick={save}>
                {t('save')}
              </button>
            </>
          }
        >
          <p className="muted" style={{ margin: '0 0 12px', fontSize: 13 }}>
            {t('so_hint')} {t('so_pickHint')}
          </p>
          {!key.length && <p className="signoff-nokey">{t('so_noKey')}</p>}
          <ul className="signoff-people signoff-pick">
            {editing.map((id) => (
              <li key={id}>
                <Avatar user={userOf(id)} size="sm" />
                <span className="signoff-name">{userOf(id)?.name ?? `#${id}`}</span>
                <button type="button" className="chip-x" aria-label={`${t('remove')} ${userOf(id)?.name ?? ''}`} onClick={() => setEditing(editing.filter((x) => x !== id))}>
                  ×
                </button>
              </li>
            ))}
          </ul>
          <div className="signoff-add">
            <SearchSelect people className="select" aria-label={t('so_add')} value="" onChange={(e) => e.target.value && setEditing([...new Set([...editing, Number(e.target.value)])])}>
              <option value="">{t('so_add')}</option>
              {key
                .filter((u) => !editing.includes(u.id))
                .map((u) => (
                  <option key={u.id} value={u.id}>
                    {u.name}
                  </option>
                ))}
            </SearchSelect>
            {sponsor && !editing.includes(sponsor.id) && (
              <button type="button" className="btn btn-sm" onClick={() => setEditing([...editing, sponsor.id])}>
                {t('so_sponsor', { name: sponsor.name })}
              </button>
            )}
          </div>
        </Dialog>
      )}
      {deciding && (
        <Dialog
          title={`${deciding === 'approve' ? (forCeo ? t('ob_sign') : t('so_signTitle')) : t('so_rejectTitle')}: ${p.code}`}
          onClose={() => setDeciding(null)}
          width={520}
          footer={
            <>
              <button className="btn" onClick={() => setDeciding(null)}>
                {t('cancel')}
              </button>
              <button className="btn btn-primary" disabled={busy || (deciding === 'reject' && note.trim().length < 5)} onClick={decide}>
                {deciding === 'approve' ? (forCeo ? t('ob_sign') : t('so_sign')) : t('so_reject')}
              </button>
            </>
          }
        >
          {forCeo && ceo && (
            <p className="muted" style={{ margin: '0 0 12px', fontSize: 13 }}>
              {t('ob_hint', { name: ceo.name })}
            </p>
          )}
          <Field label={deciding === 'approve' ? t('so_note') : t('so_reason')}>
            <textarea className="textarea" rows={4} dir="auto" maxLength={1000} value={note} onChange={(e) => setNote(e.target.value)} />
          </Field>
        </Dialog>
      )}
    </section>
  );
}

/**
 * The same choice in the form of a new project: who signs its closure off, switched on among the key stakeholders
 * picked on the Initiation slide (those with an account).
 */
export function SignoffPick({ people, value, onChange }: { people: number[]; value: number[]; onChange: (ids: number[]) => void }) {
  const { t } = useT();
  const { user } = useApp();
  const list = people.map((id) => user(id)).filter((u): u is NonNullable<typeof u> => !!u);
  return (
    <div className="field span-2 signoff-pick-field">
      <span>{t('so_title')} *</span>
      {list.length ? (
        <div className="signoff-toggle" role="group" aria-label={t('so_title')}>
          {list.map((u) => {
            const on = value.includes(u.id);
            return (
              <button type="button" key={u.id} aria-pressed={on} onClick={() => onChange(on ? value.filter((x) => x !== u.id) : [...value, u.id])}>
                <Avatar user={u} size="sm" />
                <span>{u.name}</span>
                {on && <CheckCircle size={15} weight="fill" aria-hidden />}
              </button>
            );
          })}
        </div>
      ) : (
        <p className="signoff-nokey">{t('so_noKeyNew')}</p>
      )}
      <em className="hint">{t('so_newHint')}</em>
    </div>
  );
}
