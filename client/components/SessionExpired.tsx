import { useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { createPortal } from 'react-dom';
import { LockKey } from '@phosphor-icons/react';
import { api } from '../api';
import { useT } from '../lib/i18n';

// The session ended under someone's hands. The page stays exactly as it is, so nothing typed is lost: signing in
// here (or in another tab) carries on where they were.

export function SessionExpired({ email, check, onLeave }: { email: string; check: () => Promise<boolean>; onLeave: () => void }) {
  const { t } = useT();
  const [form, setForm] = useState({ email, password: '' });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const host = useRef<HTMLDivElement>(null);
  const checkRef = useRef(check);
  checkRef.current = check;

  useEffect(() => {
    // Everything behind is out of reach, and its keys (Escape closes a dialog) are not to hear what is typed here.
    const behind = [...document.body.children].filter((el) => el !== host.current && !el.hasAttribute('inert'));
    behind.forEach((el) => el.setAttribute('inert', ''));
    const hold = (e: KeyboardEvent) => e.stopPropagation();
    window.addEventListener('keydown', hold, true);
    host.current?.querySelector<HTMLInputElement>(email ? 'input[type=password]' : 'input')?.focus();
    // Signed in from another tab: nothing more to do here.
    const back = () => void checkRef.current();
    window.addEventListener('focus', back);
    return () => {
      behind.forEach((el) => el.removeAttribute('inert'));
      window.removeEventListener('keydown', hold, true);
      window.removeEventListener('focus', back);
    };
  }, [email]);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await api.post('/api/auth/login', { email: form.email.trim(), password: form.password });
      await checkRef.current();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return createPortal(
    <div ref={host} className="se-scrim">
      <form className="se-card" role="alertdialog" aria-modal="true" aria-labelledby="se-title" onSubmit={submit}>
        <span className="se-icon" aria-hidden>
          <LockKey size={24} weight="duotone" />
        </span>
        <h2 id="se-title">{t('se_title')}</h2>
        <p>{t('se_body')}</p>
        <label className="field">
          <span>{t('email')}</span>
          <input className="input" type="email" dir="ltr" autoComplete="username" required value={form.email} onChange={(e) => setForm({ ...form, email: e.target.value })} />
        </label>
        <label className="field">
          <span>{t('password')}</span>
          <input className="input" type="password" dir="ltr" autoComplete="current-password" required value={form.password} onChange={(e) => setForm({ ...form, password: e.target.value })} />
        </label>
        {error && (
          <span className="field-error" role="alert">
            {error}
          </span>
        )}
        <button className="btn btn-primary se-go" type="submit" disabled={busy}>
          {t('se_continue')}
        </button>
        <div className="se-other">
          <a href="/" target="_blank" rel="noreferrer">
            {t('se_otherTab')}
          </a>
          <button
            type="button"
            onClick={async () => {
              if (!(await checkRef.current())) setError(t('se_notYet'));
            }}
          >
            {t('se_check')}
          </button>
          <button type="button" className="muted" onClick={onLeave}>
            {t('se_leave')}
          </button>
        </div>
      </form>
    </div>,
    document.body,
  );
}
