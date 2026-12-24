import { Plus, Trash } from '@phosphor-icons/react';
import { RISK_LEVELS } from '../../shared/stageRequirements';
import type { RiskEntry } from '../../shared/stageRequirements';
import { useT } from '../lib/i18n';

// The Risk Register of a new project: one card per risk, with what it is, how serious, and what must be done.

const BLANK: RiskEntry = { title: '', level: 'medium', action: '' };

export function RiskRegister({ risks, onChange }: { risks: RiskEntry[]; onChange: (risks: RiskEntry[]) => void }) {
  const { t } = useT();
  // One empty card waits to be filled: there is always at least one risk to state.
  const rows = risks.length ? risks : [BLANK];
  const set = (i: number, patch: Partial<RiskEntry>) => onChange(rows.map((r, j) => (j === i ? { ...r, ...patch } : r)));
  return (
    <div className="risk-reg">
      <div className="risk-reg-head">
        <strong>{t('np_riskRegister')} *</strong>
        <span className="muted">{t('np_riskRegisterHint')}</span>
      </div>
      {rows.map((r, i) => (
        <div key={i} className="risk-card" data-level={r.level}>
          <div className="risk-card-top">
            <span className="risk-no">{t('np_riskN', { n: i + 1 })}</span>
            <div className="segmented risk-levels" role="group" aria-label={`${t('np_riskLevel')} ${i + 1}`}>
              {RISK_LEVELS.map((l) => (
                <button type="button" key={l} data-level={l} aria-pressed={r.level === l} onClick={() => set(i, { level: l })}>
                  {t(`level_${l}`)}
                </button>
              ))}
            </div>
            <button type="button" className="btn btn-ghost btn-icon btn-sm" aria-label={`${t('remove')} ${t('np_riskN', { n: i + 1 })}`} disabled={rows.length === 1 && !r.title && !r.action} onClick={() => onChange(rows.filter((_, j) => j !== i))}>
              <Trash size={15} />
            </button>
          </div>
          <label className="field">
            <span>{t('np_riskText')}</span>
            <textarea className="textarea" rows={2} dir="auto" maxLength={240} value={r.title} onChange={(e) => set(i, { title: e.target.value })} />
          </label>
          <label className="field">
            <span>{t('np_riskAction')}</span>
            <textarea className="textarea" rows={2} dir="auto" maxLength={4000} value={r.action} onChange={(e) => set(i, { action: e.target.value })} />
          </label>
        </div>
      ))}
      <button type="button" className="btn btn-sm risk-add" onClick={() => onChange([...rows, BLANK])}>
        <Plus size={14} aria-hidden />
        {t('np_addRisk')}
      </button>
    </div>
  );
}
