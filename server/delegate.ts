import type { Queryable } from './db';
import { db } from './db';

// One person may approve in the CEO's place, so that what waits for the CEO does not wait for the CEO to sign in.
// The PMO names both on the ladder (ladder_roles: 'ceo', and 'ceo_delegate' for the one who stands in). It covers
// only the steps that wait for the CEO by name: a new project at the step of a program or portfolio the CEO manages,
// a change request at the head's step in a department the CEO heads, and a closure the CEO is named to sign off.
// Standing in is accepting only (rejecting stays with the CEO), never on one's own request, and it is written as
// "approved by X on behalf of the CEO" wherever the approval shows. The CEO is told each time.

export const CEO_DELEGATE = 'ceo_delegate';

export interface Person {
  id: number;
  name: string;
}

/** The CEO and the one who approves in their place: null unless both are named, active and two different people. */
export async function ceoStandIn(q: Queryable = db): Promise<{ ceo: Person; delegate: Person } | null> {
  const { rows } = await q.query(`SELECT l.[key], u.id, u.name FROM ladder_roles l JOIN users u ON u.id = l.user_id AND u.active = 1 WHERE l.[key] IN ('ceo', $1)`, [CEO_DELEGATE]);
  const of = (key: string): Person | null => {
    const r = rows.find((x) => x.key === key);
    return r ? { id: r.id as number, name: r.name as string } : null;
  };
  const ceo = of('ceo');
  const delegate = of(CEO_DELEGATE);
  return ceo && delegate && ceo.id !== delegate.id ? { ceo, delegate } : null;
}

/** The CEO, when this person is the one who approves in their place (null for everyone else). */
export async function actsFor(q: Queryable, userId: number): Promise<Person | null> {
  const s = await ceoStandIn(q);
  return s && s.delegate.id === userId ? s.ceo : null;
}

/** The one who approves in the CEO's place, when this person is the CEO: told of a step that waits for the CEO. */
export async function standInOf(q: Queryable, userId: number | null): Promise<number | null> {
  if (userId === null) return null;
  const s = await ceoStandIn(q);
  return s && s.ceo.id === userId ? s.delegate.id : null;
}

/** How an approval given in the CEO's place reads. */
export const onBehalfNote = (by: string, ceo: string): string => `Approved by ${by} on behalf of the CEO (${ceo}).`;

export const ONLY_ACCEPT = 'In the CEO\'s place you can only approve: rejecting it stays with the CEO.';
