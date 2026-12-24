import { useEffect, useRef, useState } from 'react';
import type { KeyboardEvent as ReactKeyboardEvent, PointerEvent as ReactPointerEvent } from 'react';
import { safeGet, safeSet } from './app';

// Column widths a person sets by dragging the edge of a heading, as in a spreadsheet. Until they touch a column the
// table lays itself out. From the first drag every column keeps a width of its own, saved for that person on this
// device, so the table opens the same way the next day. A column of the table that is not named here (the row's
// action, at the end) keeps the room it had and takes whatever is left over.

export const MIN_COLUMN = 64;
/** One press of an arrow key on a column's edge. */
const STEP = 16;

type Widths = Record<string, number>;
/** The room of the columns that are not resized, kept with the widths. */
const REST = '_rest';

function read(key: string, ids: readonly string[]): Widths | null {
  try {
    const saved = JSON.parse(safeGet(key) || 'null') as Record<string, unknown> | null;
    if (!saved || typeof saved !== 'object') return null;
    const out: Widths = {};
    for (const id of [...ids, REST]) {
      const w = Number(saved[id]);
      // A column added since the layout was saved: start again from the table's own layout.
      if (!Number.isFinite(w) || w <= 0) return null;
      out[id] = id === REST ? Math.round(w) : Math.max(MIN_COLUMN, Math.round(w));
    }
    return out;
  } catch {
    return null;
  }
}

export function useColumnWidths(key: string, ids: readonly string[]) {
  const table = useRef<HTMLTableElement>(null);
  const [widths, setWidths] = useState<Widths | null>(() => read(key, ids));
  const [dragging, setDragging] = useState<string | null>(null);
  const latest = useRef(widths);
  latest.current = widths;

  // Another person on the same computer has a layout of their own.
  useEffect(() => {
    setWidths(read(key, ids));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);

  const rtl = () => getComputedStyle(table.current ?? document.documentElement).direction === 'rtl';
  /** The widths the table gave itself, taken the first time a column is touched. */
  const measure = (): Widths => {
    const cells = table.current?.tHead?.rows[0]?.cells;
    const out: Widths = {};
    ids.forEach((id, i) => {
      // Rounded up: a fraction of a pixel less than the table gave a column would wrap its text.
      out[id] = Math.max(MIN_COLUMN, Math.ceil(cells?.[i]?.getBoundingClientRect().width ?? 140));
    });
    out[REST] = [...(cells ?? [])].slice(ids.length).reduce((sum, c) => sum + Math.ceil(c.getBoundingClientRect().width), 0);
    return out;
  };
  const save = (w: Widths | null) => safeSet(key, w ? JSON.stringify(w) : '');

  const begin = (id: string, e: ReactPointerEvent<HTMLElement>) => {
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    e.preventDefault();
    const base = latest.current ?? measure();
    const from = e.clientX;
    const sign = rtl() ? -1 : 1;
    let current = base;
    let moved = false;
    const move = (ev: PointerEvent) => {
      const by = (ev.clientX - from) * sign;
      if (!moved && Math.abs(by) < 2) return;
      moved = true;
      current = { ...base, [id]: Math.max(MIN_COLUMN, Math.round(base[id] + by)) };
      setWidths(current);
    };
    const end = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', end);
      window.removeEventListener('pointercancel', end);
      document.body.classList.remove('col-resizing');
      setDragging(null);
      if (!moved) return;
      save(current);
      // The click that ends a drag lands on the heading under the pointer: it must not sort the table.
      const swallow = (ev: MouseEvent) => {
        ev.stopPropagation();
        ev.preventDefault();
      };
      window.addEventListener('click', swallow, { capture: true, once: true });
      window.setTimeout(() => window.removeEventListener('click', swallow, true), 80);
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', end);
    window.addEventListener('pointercancel', end);
    document.body.classList.add('col-resizing');
    setDragging(id);
  };

  /** The arrow keys on a column's edge, for those who do not drag. */
  const onKey = (id: string, e: ReactKeyboardEvent<HTMLElement>) => {
    const dir = e.key === 'ArrowRight' ? 1 : e.key === 'ArrowLeft' ? -1 : 0;
    if (!dir) return;
    e.preventDefault();
    const base = latest.current ?? measure();
    const next = { ...base, [id]: Math.max(MIN_COLUMN, base[id] + dir * (rtl() ? -1 : 1) * STEP) };
    setWidths(next);
    save(next);
  };

  const reset = () => {
    setWidths(null);
    save(null);
  };

  /** The width the table needs once its columns have widths of their own. */
  const total = widths ? Object.values(widths).reduce((sum, w) => sum + w, 0) : null;

  return { table, widths, total, dragging, begin, onKey, reset };
}
