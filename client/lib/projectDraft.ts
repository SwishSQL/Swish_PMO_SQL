import { useCallback, useEffect, useRef, useState } from 'react';
import type { ProjectDraftData } from '../../shared/types';
import { ApiError, api } from '../api';
import { safeGet, safeSet, useApp, useToast } from './app';
import { useT } from './i18n';

// Nothing typed in the New project form is lost, from the form or from the assistant:
//  - it is saved on its own to the person's drafts a moment after each change, once the project has a name;
//  - until the server has it, a copy stays on this device and is offered back the next time the form opens;
//  - "Save as draft" saves it at once. "My drafts" on the Portfolio opens it again (components/ProjectDrafts.tsx).

/** Fired when a draft was saved, or used up by creating its project: "My drafts" reads its list again. */
export const DRAFTS_CHANGED = 'pmo:drafts';
export const draftsChanged = () => window.dispatchEvent(new Event(DRAFTS_CHANGED));

/** Which slide is open is kept with the draft, but moving between slides is not a change. */
const contentOf = ({ step: _step, ...rest }: ProjectDraftData) => JSON.stringify(rest);

// ---- The copy on this device ----------------------------------------------------

export interface Backup {
  data: ProjectDraftData;
  draftId: number | null;
  at: number;
}

const KEEP_MS = 7 * 86_400_000;
const keyOf = (userId: number) => `pmo.newProject.${userId}`;

export function dropBackup(userId: number): void {
  try {
    window.localStorage.removeItem(keyOf(userId));
  } catch {
    /* no storage: there was no copy */
  }
}

export function readBackup(userId: number): Backup | null {
  try {
    const b = JSON.parse(safeGet(keyOf(userId)) ?? 'null') as Backup | null;
    if (!b?.data || typeof b.data.name !== 'string' || !b.data.stage || !b.at) return null;
    if (Date.now() - b.at < KEEP_MS) return b;
    dropBackup(userId);
  } catch {
    /* a copy that cannot be read is no copy */
  }
  return null;
}

// ---- Saving ---------------------------------------------------------------------

const AUTOSAVE_MS = 1500;
const RETRY_MS = 15_000;

/**
 * unsynced: what the form opens with is not on the server yet (restored from this device).
 * hold: an earlier copy on this device is still on offer, so it is not to be written over.
 */
export function useProjectDraft(data: ProjectDraftData, resumedId: number | null, onError: (message: string) => void, { unsynced = false, hold = false } = {}) {
  const { t } = useT();
  const toast = useToast();
  const { meta } = useApp();
  const userId = meta.me.id;
  // Viewing the app as someone else saves nothing.
  const off = Boolean(meta.viewingAs);
  const content = contentOf(data);
  const dataRef = useRef(data);
  dataRef.current = data;
  const holdRef = useRef(hold);
  holdRef.current = hold;
  const [pristine] = useState(() => contentOf(data));
  const [saved, setSaved] = useState(() => (unsynced ? '' : contentOf(data)));
  const savedRef = useRef(saved);
  const [id, setId] = useState(resumedId);
  const idRef = useRef(resumedId);
  const [status, setStatus] = useState<'idle' | 'saving' | 'saved' | 'local'>('idle');
  const [savedAt, setSavedAt] = useState<number | null>(null);
  const [saving, setSaving] = useState(false);
  const [attempt, setAttempt] = useState(0);
  // One save at a time: two at once could make two drafts of one form.
  const queue = useRef<Promise<unknown>>(Promise.resolve());
  const stopped = useRef(false);

  const write = useCallback((): Promise<void> => {
    const run = async () => {
      const d = dataRef.current;
      const written = contentOf(d);
      let to = idRef.current;
      if (to !== null) {
        try {
          await api.put(`/api/project-drafts/${to}`, d);
        } catch (e) {
          // Deleted meanwhile (another tab): what was typed is kept as a new draft.
          if (!(e instanceof ApiError && e.status === 404)) throw e;
          to = null;
        }
      }
      if (to === null) to = (await api.post<{ id: number }>('/api/project-drafts', d)).id;
      idRef.current = to;
      savedRef.current = written;
      setId(to);
      setSaved(written);
      setSavedAt(Date.now());
      setStatus('saved');
      if (!holdRef.current && contentOf(dataRef.current) === written) dropBackup(userId);
      draftsChanged();
    };
    const next = queue.current.then(run, run);
    queue.current = next.catch(() => undefined);
    return next;
  }, [userId]);

  const keepHere = useCallback(() => {
    const d = dataRef.current;
    const now = contentOf(d);
    if (off || holdRef.current || stopped.current || now === savedRef.current || now === pristine) return;
    safeSet(keyOf(userId), JSON.stringify({ data: d, draftId: idRef.current, at: Date.now() } satisfies Backup));
  }, [off, pristine, userId]);

  useEffect(() => {
    if (off || stopped.current || content === savedRef.current) return;
    const local = window.setTimeout(keepHere, 300);
    const remote = dataRef.current.name.trim()
      ? window.setTimeout(() => {
          setStatus('saving');
          write().catch(() => {
            keepHere();
            setStatus('local');
          });
        }, AUTOSAVE_MS)
      : undefined;
    return () => {
      window.clearTimeout(local);
      window.clearTimeout(remote);
    };
  }, [content, attempt, off, keepHere, write]);

  // The server could not be reached, or the session ended: tried again until it is through.
  useEffect(() => {
    if (status !== 'local') return;
    const again = () => setAttempt((n) => n + 1);
    const timer = window.setTimeout(again, RETRY_MS);
    window.addEventListener('pmo:signed-in', again);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener('pmo:signed-in', again);
    };
  }, [status, attempt]);

  // Leaving (the form closed, the page going) with something not yet saved: keep it, and send it.
  useEffect(() => {
    window.addEventListener('pagehide', keepHere);
    return () => {
      window.removeEventListener('pagehide', keepHere);
      if (off || stopped.current || contentOf(dataRef.current) === savedRef.current) return;
      keepHere();
      if (dataRef.current.name.trim()) write().catch(() => undefined);
    };
  }, [off, keepHere, write]);

  /** "Save as draft". False when it could not be saved: the form stays open and says why. */
  const save = async (): Promise<boolean> => {
    if (saving) return false;
    if (!data.name.trim()) {
      onError(t('draftNeedsName'));
      return false;
    }
    setSaving(true);
    try {
      await write();
      toast(t('draftSaved'));
      return true;
    } catch (e) {
      keepHere();
      setStatus('local');
      onError((e as Error).message);
      return false;
    } finally {
      setSaving(false);
    }
  };

  return {
    id,
    saving,
    status,
    savedAt,
    save,
    // Worth asking about before leaving only when it cannot save itself: no name yet, or the server is not reached.
    dirty: content !== saved && content !== pristine && (off || status === 'local' || !data.name.trim()),
    /** Whether closing now leaves something of this session under My drafts. */
    kept: () => !off && !!dataRef.current.name.trim() && contentOf(dataRef.current) !== pristine,
    /** Before creating the project: no more saving, and the draft to use up. */
    stop: async (): Promise<number | null> => {
      stopped.current = true;
      await queue.current;
      return idRef.current;
    },
    /** The project was not created after all: saving goes on. */
    goOn: () => {
      stopped.current = false;
      setAttempt((n) => n + 1);
    },
    /** The person chose to drop what was not saved. */
    discard: () => {
      stopped.current = true;
      if (!holdRef.current) dropBackup(userId);
    },
  };
}
