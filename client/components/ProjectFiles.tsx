import { DownloadSimple } from '@phosphor-icons/react';
import { api } from '../api';
import { useLoad } from '../lib/app';
import { useT } from '../lib/i18n';
import { fmtDateTime } from '../lib/format';

// Every file attached to a milestone of the project, in one list, so nobody opens the milestones one by one.

interface ProjectFile {
  id: number;
  taskId: number;
  taskName: string;
  name: string;
  size: number;
  uploadedByName: string | null;
  createdAt: string;
}

const sizeLabel = (n: number) => (n < 1024 * 1024 ? `${Math.max(1, Math.round(n / 1024))} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`);

export function ProjectFiles({ projectId }: { projectId: number }) {
  const { t, lang } = useT();
  const { data } = useLoad(() => api.get<ProjectFile[]>(`/api/projects/${projectId}/attachments`), [projectId], 'project-files');
  if (!data || data.length === 0) return null;
  return (
    <section className="panel" style={{ marginTop: 16 }} aria-label={t('filesOfProject')}>
      <div className="panel-body">
        <strong>
          {t('filesOfProject')} ({data.length})
        </strong>
        <div className="table-wrap" style={{ marginTop: 8 }}>
          <table className="table">
            <thead>
              <tr>
                <th>{t('attachments')}</th>
                <th>{t('filesMilestone')}</th>
                <th>{t('filesAddedBy')}</th>
                <th>{t('cr_date')}</th>
              </tr>
            </thead>
            <tbody>
              {data.map((f) => (
                <tr key={f.id}>
                  <td>
                    <a href={`/api/attachments/${f.id}`} download={f.name} className="attachment-link" title={t('attachDownload')}>
                      <DownloadSimple size={15} aria-hidden />
                      <span className="attachment-name" dir="auto">{f.name}</span>
                    </a>
                    <span className="muted attachment-meta"> {sizeLabel(f.size)}</span>
                  </td>
                  <td dir="auto">{f.taskName}</td>
                  <td>{f.uploadedByName ?? '—'}</td>
                  <td className="num">{fmtDateTime(f.createdAt, lang)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </section>
  );
}
