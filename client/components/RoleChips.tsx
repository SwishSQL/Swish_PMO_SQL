import { Check } from '@phosphor-icons/react';
import { PROJECT_ROLES } from '../../shared/types';
import { teamRoleLabel } from '../lib/format';
import { useT } from '../lib/i18n';

// What a person is on one project: one role or several, each a chip that is switched on or off.

export function RoleChips({ value, onChange, label, keepOne }: { value: string[]; onChange: (roles: string[]) => void; label: string; keepOne?: boolean }) {
  const { lang } = useT();
  const toggle = (r: string) => {
    const on = value.includes(r);
    // Someone already on the team keeps at least one role.
    if (on && keepOne && value.length === 1) return;
    const next = on ? value.filter((x) => x !== r) : [...value, r];
    onChange(PROJECT_ROLES.filter((x) => next.includes(x)));
  };
  return (
    <div className="role-chips" role="group" aria-label={label}>
      {PROJECT_ROLES.map((r) => (
        <button type="button" key={r} aria-pressed={value.includes(r)} onClick={() => toggle(r)}>
          {value.includes(r) && <Check size={12} weight="bold" aria-hidden />}
          {teamRoleLabel(r, lang)}
        </button>
      ))}
    </div>
  );
}

/** The same roles, only shown. */
export function RoleTags({ roles }: { roles: string[] }) {
  const { lang } = useT();
  return (
    <span className="role-tags">
      {roles.map((r) => (
        <span key={r} className="role-tag">
          {teamRoleLabel(r, lang)}
        </span>
      ))}
    </span>
  );
}
