import { Check } from '@phosphor-icons/react';
import { useApp } from '../lib/app';
import { useT } from '../lib/i18n';
import { deptName } from '../lib/format';
import { deptColor } from './ui';

// The departments that receive a project's outcome: one, several, or all of them. Each is a chip that is on or off.

export function DepartmentsPicker({ ids, all, onChange, disabled }: { ids: number[]; all: boolean; onChange: (ids: number[], all: boolean) => void; disabled?: boolean }) {
  const { meta } = useApp();
  const { t, lang } = useT();
  const toggle = (id: number) => {
    // Taking one out of "all" leaves the others picked, one by one.
    if (all) onChange(meta.departments.filter((d) => d.id !== id).map((d) => d.id), false);
    else onChange(ids.includes(id) ? ids.filter((x) => x !== id) : [...ids, id], false);
  };
  return (
    <div className="dept-pick" role="group" aria-label={t('np_beneficiaries')}>
      <button type="button" className="dept-chip dept-all" aria-pressed={all} disabled={disabled} onClick={() => onChange([], !all)}>
        {all && <Check size={13} weight="bold" aria-hidden />}
        {t('np_allDepts')}
      </button>
      {meta.departments.map((d) => {
        const on = all || ids.includes(d.id);
        return (
          <button type="button" key={d.id} className="dept-chip" aria-pressed={on} disabled={disabled} style={{ '--tone': deptColor(d.colorSlot) } as React.CSSProperties} onClick={() => toggle(d.id)}>
            {on ? <Check size={13} weight="bold" aria-hidden /> : <i aria-hidden />}
            {deptName(d, lang)}
          </button>
        );
      })}
    </div>
  );
}
