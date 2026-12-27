import { X } from '@phosphor-icons/react';
import type { Stakeholder } from '../../shared/types';
import { PROJECT_ROLES, stakeholderRoles } from '../../shared/types';
import { RoleChips } from './RoleChips';
import { useApp } from '../lib/app';
import { useT } from '../lib/i18n';
import { teamRoleLabel } from '../lib/format';
import { Avatar, NameAvatar } from './ui';
import { SearchSelect } from './SearchSelect';

// The key stakeholders of a new project. Each is given a role, or several, and joins the project team with them.
// names: people written by name with no account (an older draft, the assistant), kept as they were written.

/** A key stakeholder picked with no role said yet is one: kept informed. */
const START_ROLES = ['Stakeholder'];
/** A picked person as the form holds them, also one saved before a person could hold several roles. */
export const asStakeholder = (m: { userId: number; roles?: unknown; role?: unknown }): Stakeholder => {
  const roles = stakeholderRoles(m);
  return { userId: m.userId, roles: roles.length ? roles : START_ROLES };
};

export function StakeholderPicker({ team, names, onChange, managerId }: { team: Stakeholder[]; names: string[]; onChange: (team: Stakeholder[], names: string[]) => void; managerId?: number }) {
  const { meta, user } = useApp();
  const { t, lang } = useT();
  const picked = new Set(team.map((m) => m.userId));
  const free = meta.users.filter((u) => u.active && !picked.has(u.id) && u.id !== managerId).sort((a, b) => a.name.localeCompare(b.name));
  return (
    <div className="stake">
      {(team.length > 0 || names.length > 0) && (
        <ul className="stake-list">
          {team.map((m) => {
            const u = user(m.userId);
            if (!u) return null;
            return (
              <li key={m.userId}>
                <Avatar user={u} size="sm" />
                <span className="stake-name">{u.name}</span>
                <button type="button" className="btn btn-ghost btn-icon btn-sm" aria-label={`${t('remove')} ${u.name}`} onClick={() => onChange(team.filter((x) => x.userId !== m.userId), names)}>
                  <X size={14} />
                </button>
                <RoleChips keepOne label={`${t('np_takesPart')}: ${u.name}`} value={m.roles} onChange={(roles) => onChange(team.map((x) => (x.userId === m.userId ? { ...x, roles } : x)), names)} />
              </li>
            );
          })}
          {names.map((n) => (
            <li key={n}>
              <NameAvatar name={n} size="sm" />
              <span className="stake-name">{n}</span>
              <span className="muted stake-none">{t('np_noAccount')}</span>
              <button type="button" className="btn btn-ghost btn-icon btn-sm" aria-label={`${t('remove')} ${n}`} onClick={() => onChange(team, names.filter((x) => x !== n))}>
                <X size={14} />
              </button>
            </li>
          ))}
        </ul>
      )}
      <SearchSelect
        people
        className="select stake-add"
        aria-label={t('np_addStakeholder')}
        value=""
        onChange={(e) => e.target.value && onChange([...team, { userId: Number(e.target.value), roles: START_ROLES }], names)}
      >
        <option value="">{t('np_addStakeholder')}</option>
        {free.map((u) => (
          <option key={u.id} value={u.id}>
            {u.name}
          </option>
        ))}
      </SearchSelect>
      <p className="stake-note">{t('np_stakeTeam')}</p>
      <ul className="stake-key">
        {PROJECT_ROLES.map((r) => (
          <li key={r}>
            <strong>{teamRoleLabel(r, lang)}</strong> {t(`role_help_${r}` as never)}
          </li>
        ))}
      </ul>
    </div>
  );
}

/** The stakeholders as the project states them: names, comma-separated. */
export const stakeholderNames = (team: Stakeholder[], names: string[], nameOf: (id: number) => string | undefined) =>
  [...new Set([...team.map((m) => nameOf(m.userId)).filter((n): n is string => !!n), ...names])].join(', ');

/** A written list of names as picked people (those with an account) and the rest; `had` keeps what each already is. */
export function stakeholdersFrom(written: string, users: { id: number; name: string; active: boolean }[], had: Stakeholder[] = []): { team: Stakeholder[]; names: string[] } {
  const team: Stakeholder[] = [];
  const names: string[] = [];
  for (const n of written.split(/\s*[,،\n]\s*/).map((x) => x.trim()).filter(Boolean)) {
    const is = (x: { name: string }) => x.name.toLowerCase() === n.toLowerCase();
    // Two accounts can share a name: the one already picked is the one meant.
    const u = users.find((x) => is(x) && had.some((m) => m.userId === x.id)) ?? users.find((x) => x.active && is(x));
    if (!u) names.push(n);
    else if (!team.some((m) => m.userId === u.id)) team.push(asStakeholder(had.find((m) => m.userId === u.id) ?? { userId: u.id }));
  }
  return { team, names };
}
