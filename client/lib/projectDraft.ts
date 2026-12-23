import { useState } from 'react';
import type { ProjectDraftData } from '../../shared/types';
import { diffDays } from '../../shared/dates';
import { PROJECT_PHASES } from '../../shared/phases';
import type { ProjectPhase } from '../../shared/phases';
import { ApiError, api } from '../api';
import { useToast } from './app';
import { useT } from './i18n';

// Saving the New project form half filled, from the form or from the assistant. The draft is the person's own; "My
// drafts" on the Portfolio opens it again (components/ProjectDrafts.tsx).

/** Fired when a draft was saved, or used up by creating its project: "My drafts" reads its list again. */
export const DRAFTS_CHANGED = 'pmo:drafts';
export const draftsChanged = () => window.dispatchEvent(new Event(DRAFTS_CHANGED));

/** Which slide is open is kept with the draft, but moving between slides is not a change worth asking about. */
const contentOf = ({ step: _step, ...rest }: ProjectDraftData) => JSON.stringify(rest);

export function useProjectDraft(data: ProjectDraftData, resumedId: number | null, onError: (message: string) => void) {
  const { t } = useT();
  const toast = useToast();
  const [id, setId] = useState(resumedId);
  const [saved, setSaved] = useState(() => contentOf(data));
  const [saving, setSaving] = useState(false);

  /** False when it could not be saved: the form stays open and says why. */
  const save = async (): Promise<boolean> => {
    if (saving) return false;
    if (!data.name.trim()) {
      onError(t('draftNeedsName'));
      return false;
    }
    setSaving(true);
    try {
      let to = id;
      if (to !== null) {
        try {
          await api.put(`/api/project-drafts/${to}`, data);
        } catch (e) {
          // Deleted meanwhile (another tab): what was typed is kept as a new draft.
          if (!(e instanceof ApiError && e.status === 404)) throw e;
          to = null;
        }
      }
      if (to === null) to = (await api.post<{ id: number }>('/api/project-drafts', data)).id;
      setId(to);
      setSaved(contentOf(data));
      toast(t('draftSaved'));
      draftsChanged();
      return true;
    } catch (e) {
      onError((e as Error).message);
      return false;
    } finally {
      setSaving(false);
    }
  };
  return { id, saving, dirty: contentOf(data) !== saved, save };
}

/**
 * The phase of a milestone that names none (the assistant may leave it out): the one its date falls in, as the server
 * places it. The form shows milestones by phase, so one without a phase would not be seen.
 */
export function phaseFor(phase: string, date: string, start: string, end: string): ProjectPhase {
  const named = PROJECT_PHASES.find((p) => p === phase);
  if (named) return named;
  if (!date || !start || !end || end < start) return 'Execution';
  const at = Math.floor((diffDays(start, date) * PROJECT_PHASES.length) / (diffDays(start, end) + 1));
  return PROJECT_PHASES[Math.min(PROJECT_PHASES.length - 1, Math.max(0, at))];
}
