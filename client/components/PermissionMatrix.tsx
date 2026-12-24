import { Fragment, useEffect, useMemo, useState } from 'react';
import { LockSimple } from '@phosphor-icons/react';
import { PERMISSIONS } from '../../shared/permissions';
import { rolesOf } from '../../shared/types';
import type { Permission } from '../../shared/permissions';
import { api } from '../api';
import { useApp, useToast } from '../lib/app';
import { useT } from '../lib/i18n';
import type { Key as TKey } from '../lib/i18n';

// Every role against every permission in one table: read across to compare roles, tick to change, save once.
// Company roles (a person's position) come first, then the system / project roles, under a heading each.
// The PMO admin role is protected (it holds everything). Managing accounts is not a role permission: it belongs
// to the system owner and the system admins they appoint.

export function PermissionMatrix() {
  const { meta, reloadMeta } = useApp();
  const { t, lang } = useT();
  const toast = useToast();
  // Keyed on what the roles hold, not on the object: the app re-reads its data in the background, and ticks not saved
  // yet must survive that.
  const saved = JSON.stringify(meta.roles.map((r) => [r.id, r.permissions]));
  const initial = useMemo(() => Object.fromEntries(JSON.parse(saved) as [string, Permission[]][]) as Record<string, Permission[]>, [saved]);
  const [draft, setDraft] = useState<Record<string, Permission[]>>(initial);
  const [busy, setBusy] = useState(false);
  useEffect(() => setDraft(initial), [initial]);
  const changed = meta.roles.filter((r) => !r.protected && JSON.stringify([...(draft[r.id] ?? [])].sort()) !== JSON.stringify([...r.permissions].sort()));
  const toggle = (roleId: string, p: Permission) =>
    setDraft((d) => ({ ...d, [roleId]: d[roleId].includes(p) ? d[roleId].filter((x) => x !== p) : [...d[roleId], p] }));
  const save = async () => {
    setBusy(true);
    try {
      for (const r of changed) await api.patch(`/api/roles/${r.id}`, { name: r.name, nameAr: r.nameAr, permissions: draft[r.id] });
      await reloadMeta();
      toast(t('permissionsSaved'));
    } catch (e) {
      toast((e as Error).message, 'bad');
    } finally {
      setBusy(false);
    }
  };
  const groups = [...new Set(PERMISSIONS.map((p) => p.group))];
  // Everyone who holds the role, as their company role or among their system roles.
  const users = (roleId: string) => meta.users.filter((u) => u.active && rolesOf(u).includes(roleId)).length;
  const company = meta.roles.filter((r) => r.kind === 'company');
  const system = meta.roles.filter((r) => r.kind === 'system');
  const cols = [...company, ...system];
  // The first system role starts a new block: a line sets it apart from the company roles.
  const kindStart = (roleId: string) => (company.length > 0 && system[0]?.id === roleId ? 'pm-kind-start' : '');
  return (
    <section className="panel">
      <div className="panel-head" style={{ flexWrap: 'wrap', gap: 8 }}>
        <p className="muted" style={{ margin: 0, fontSize: 13, flex: 1, minWidth: 260 }}>
          {t('pm_intro')}
        </p>
        <div className="toolbar">
          {changed.length > 0 && (
            <button className="btn" disabled={busy} onClick={() => setDraft(initial)}>
              {t('cancel')}
            </button>
          )}
          <button className="btn btn-primary" disabled={busy || changed.length === 0} onClick={save}>
            {changed.length ? t('pm_save', { n: changed.length }) : t('save')}
          </button>
        </div>
      </div>
      <div className="perm-matrix-wrap">
        <table className="perm-matrix">
          <thead>
            <tr className="pm-kinds">
              <th rowSpan={2} scope="col">
                {t('pm_permission')}
              </th>
              {company.length > 0 && (
                <th colSpan={company.length} scope="colgroup">
                  {t('us_companyRoles')}
                </th>
              )}
              {system.length > 0 && (
                <th colSpan={system.length} scope="colgroup" className={company.length ? 'pm-kind-start' : undefined}>
                  {t('us_systemRoles')}
                </th>
              )}
            </tr>
            <tr>
              {cols.map((r) => (
                <th key={r.id} scope="col" className={[changed.includes(r) ? 'is-changed' : '', kindStart(r.id)].join(' ').trim() || undefined}>
                  <span className="pm-role">
                    {r.protected && <LockSimple size={12} weight="fill" aria-hidden />}
                    {lang === 'ar' && r.nameAr ? r.nameAr : r.name}
                  </span>
                  <span className="pm-users">{t('usersOnRole', { n: users(r.id) })}</span>
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {groups.map((g) => (
              <Fragment key={g}>
                <tr className="pm-group">
                  <th colSpan={cols.length + 1} scope="colgroup">
                    {t(`permGroup_${g}` as TKey)}
                  </th>
                </tr>
                {PERMISSIONS.filter((p) => p.group === g).map((p) => (
                  <tr key={p.key}>
                    <th scope="row">
                      <span className="perm-name">{t(`perm_${p.key}` as TKey)}</span>
                      <span className="perm-desc">{t(`permd_${p.key}` as TKey)}</span>
                    </th>
                    {cols.map((r) => {
                      const on = r.protected || (draft[r.id] ?? []).includes(p.key);
                      const was = r.protected || r.permissions.includes(p.key);
                      return (
                        <td key={r.id} className={[on !== was ? 'is-changed' : '', kindStart(r.id)].join(' ').trim() || undefined}>
                          <input
                            type="checkbox"
                            checked={on}
                            disabled={r.protected || busy}
                            aria-label={`${lang === 'ar' && r.nameAr ? r.nameAr : r.name}: ${t(`perm_${p.key}` as TKey)}`}
                            onChange={() => toggle(r.id, p.key)}
                          />
                        </td>
                      );
                    })}
                  </tr>
                ))}
              </Fragment>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}
