import type { ReactNode } from 'react';
import { LockSimple } from '@phosphor-icons/react';
import { ADMIN_ROLE_ID } from '../../shared/permissions';
import type { RoleDef } from '../../shared/types';
import { useApp } from '../lib/app';
import { useT } from '../lib/i18n';
import { Field } from './ui';

// A person's roles, as two separate fields. The company role is their position in the company: one at most. The
// system / project roles are what they are responsible for in the system: every one that applies is ticked, and
// the person is listed under each. Neither field changes the other.

export interface RoleChoice {
  companyRoleId: string | null;
  roleIds: string[];
}

/** The roles as they are saved: a system admin (and the owner) always holds PMO admin. */
export function withAdminRole(c: RoleChoice, admin: boolean): RoleChoice {
  return admin && !c.roleIds.includes(ADMIN_ROLE_ID) ? { ...c, roleIds: [ADMIN_ROLE_ID, ...c.roleIds] } : c;
}

export function hasAnyRole(c: RoleChoice, admin = false): boolean {
  return admin || !!c.companyRoleId || c.roleIds.length > 0;
}

export function RolePicker({
  value,
  onChange,
  lockAdmin = false,
  disabled = false,
  wide = false,
  children,
}: {
  value: RoleChoice;
  onChange: (next: RoleChoice) => void;
  /** A system admin, or the owner: PMO admin stays ticked. */
  lockAdmin?: boolean;
  /** Nobody changes their own roles. */
  disabled?: boolean;
  /** The company role takes the whole row (a narrow dialog). */
  wide?: boolean;
  /** A field that sits beside the company role, such as the department. */
  children?: ReactNode;
}) {
  const { meta } = useApp();
  const { t, lang } = useT();
  const label = (r: RoleDef) => (lang === 'ar' && r.nameAr ? r.nameAr : r.name);
  const company = meta.roles.filter((r) => r.kind === 'company');
  const system = meta.roles.filter((r) => r.kind === 'system');
  const held = (id: string) => value.roleIds.includes(id) || (lockAdmin && id === ADMIN_ROLE_ID);
  const toggle = (id: string) => onChange({ ...value, roleIds: value.roleIds.includes(id) ? value.roleIds.filter((x) => x !== id) : [...value.roleIds, id] });
  return (
    <>
      <Field label={t('companyRole')} hint={t('companyRoleHint')} className={wide ? 'span-2' : undefined}>
        <select className="select" value={value.companyRoleId ?? ''} disabled={disabled} onChange={(e) => onChange({ ...value, companyRoleId: e.target.value || null })}>
          <option value="">{t('companyRoleNone')}</option>
          {company.map((r) => (
            <option key={r.id} value={r.id}>
              {label(r)}
            </option>
          ))}
        </select>
      </Field>
      {children}
      <fieldset className="role-set span-2" disabled={disabled}>
        <legend>{t('systemRoles')}</legend>
        <div className="role-checks">
          {system.map((r) => {
            const locked = lockAdmin && r.id === ADMIN_ROLE_ID;
            return (
              <label key={r.id} className="role-check" data-on={held(r.id)} data-locked={locked || undefined} title={locked ? t('adminRoleLocked') : undefined}>
                <input type="checkbox" checked={held(r.id)} disabled={disabled || locked} onChange={() => toggle(r.id)} />
                <span>{label(r)}</span>
                {locked && <LockSimple size={12} weight="fill" aria-hidden />}
              </label>
            );
          })}
        </div>
        {!hasAnyRole(value, lockAdmin) ? (
          <em className="hint hint-warn" role="status">
            {t('needOneRole')}
          </em>
        ) : (
          <em className="hint">{disabled ? t('ownRolesLocked') : t('systemRolesHint')}</em>
        )}
        {/* Said in words too: a tooltip is out of reach on a touch screen and from the keyboard. */}
        {lockAdmin && !disabled && <em className="hint">{t('adminRoleLocked')}</em>}
      </fieldset>
    </>
  );
}
