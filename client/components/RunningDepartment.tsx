import { Buildings } from '@phosphor-icons/react';
import type { Department } from '../../shared/types';
import { useApp } from '../lib/app';
import { useT } from '../lib/i18n';
import { deptName } from '../lib/format';
import { Field } from './ui';

// The department that runs a new project. It is the project manager's, so it is stated and not asked: the list
// opens only when the accounts cannot say which it is, or a head of several departments has to choose.

export function RunningDepartment({ managerId, value, allowed, choose, onChange }: { managerId: number; value: number; allowed: Department[]; choose?: boolean; onChange: (id: number) => void }) {
  const { meta } = useApp();
  const { t, lang } = useT();
  const pmDept = meta.users.find((u) => u.id === managerId)?.departmentId ?? null;
  const here = meta.departments.find((d) => d.id === value);
  if (managerId > 0 && (choose || !pmDept || !allowed.some((d) => d.id === pmDept)))
    return (
      <Field label={t('np_runDept')} hint={t('np_runDeptPick')} className="span-2">
        <select className="select" value={value || ''} onChange={(e) => onChange(Number(e.target.value))}>
          {!value && <option value="">{t('np_chooseDept')}</option>}
          {allowed.map((d) => (
            <option key={d.id} value={d.id}>
              {deptName(d, lang)}
            </option>
          ))}
        </select>
      </Field>
    );
  return (
    <p className="np-rundept span-2">
      <Buildings size={15} aria-hidden />
      <strong>{t('np_runDept')}</strong>
      {here ? t('np_runDeptFrom', { dept: deptName(here, lang) }) : t('np_runDeptWait')}
    </p>
  );
}
