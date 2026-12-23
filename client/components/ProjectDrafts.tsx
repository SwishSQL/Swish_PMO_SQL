import { useEffect, useState } from 'react';
import { PencilSimple, Trash } from '@phosphor-icons/react';
import type { Capability, SavedProjectDraft } from '../../shared/types';
import { api } from '../api';
import { navigate, useApp, useLoad, useToast } from '../lib/app';
import { useT } from '../lib/i18n';
import { deptName, fmtDateTime } from '../lib/format';
import { DRAFTS_CHANGED } from '../lib/projectDraft';
import { NewProjectDialog } from './NewProject';

/** "My drafts" on the Portfolio: the projects this person began to create and saved for later. Shown only when there are any. */
export function ProjectDrafts({ plan }: { plan: Capability[] }) {
  const { dept } = useApp();
  const { t, lang } = useT();
  const toast = useToast();
  const { data, reload } = useLoad(() => api.get<SavedProjectDraft[]>('/api/project-drafts'), []);
  const [open, setOpen] = useState<SavedProjectDraft | null>(null);
  const [deleting, setDeleting] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    window.addEventListener(DRAFTS_CHANGED, reload);
    return () => window.removeEventListener(DRAFTS_CHANGED, reload);
  }, [reload]);

  const remove = async (id: number) => {
    setBusy(true);
    try {
      await api.del(`/api/project-drafts/${id}`);
      toast(t('draftDeleted'));
    } catch (e) {
      toast((e as Error).message, 'bad');
    } finally {
      setBusy(false);
      setDeleting(null);
      reload();
    }
  };

  /** The program the draft was started in, with its plan projects nobody has started yet (the server checks who may). */
  const programOf = (d: SavedProjectDraft) => {
    if (!d.data.programId) return undefined;
    const dim = plan.flatMap((c) => c.dimensions).find((x) => x.id === d.data.programId);
    return { id: d.data.programId, name: dim?.name ?? d.program ?? '', initiatives: (dim?.initiatives ?? []).filter((i) => i.projectIds.length === 0) };
  };

  return (
    <>
      {data && data.length > 0 && (
        <section className="panel pr-list draft-list enter" aria-label={t('draftsTitle', { n: data.length })}>
          <h2 className="plan-section" style={{ marginTop: 0 }}>{t('draftsTitle', { n: data.length })}</h2>
          <ul className="pr-rows">
            {data.map((d) => {
              const department = dept(d.data.departmentId);
              const from = d.planProject ?? d.program;
              return (
                <li key={d.id} className="pr-row">
                  <div className="pr-main">
                    <strong dir="auto">{d.data.name}</strong>
                    <span className="muted">
                      {[department && deptName(department, lang), from, t('draftEdited', { d: fmtDateTime(d.updatedAt, lang) })].filter(Boolean).join(' · ')}
                    </span>
                  </div>
                  <div className="pr-actions">
                    {deleting === d.id ? (
                      <>
                        <span className="muted">{t('draftDeleteAsk')}</span>
                        <button className="btn btn-sm" onClick={() => setDeleting(null)}>
                          {t('cancel')}
                        </button>
                        <button className="btn btn-danger btn-sm" disabled={busy} onClick={() => remove(d.id)}>
                          {t('delete')}
                        </button>
                      </>
                    ) : (
                      <>
                        <button className="btn btn-ghost btn-sm" onClick={() => setDeleting(d.id)}>
                          <Trash size={14} aria-hidden /> {t('delete')}
                        </button>
                        <button className="btn btn-primary btn-sm" onClick={() => setOpen(d)}>
                          <PencilSimple size={14} aria-hidden /> {t('draftContinue')}
                        </button>
                      </>
                    )}
                  </div>
                </li>
              );
            })}
          </ul>
        </section>
      )}
      {open && (
        <NewProjectDialog
          resume={open}
          program={programOf(open)}
          onClose={() => setOpen(null)}
          onCreated={(id) => {
            setOpen(null);
            navigate(`/projects/${id}/plan`);
          }}
          onRequested={() => {
            setOpen(null);
            toast(t('prSent'));
          }}
        />
      )}
    </>
  );
}
