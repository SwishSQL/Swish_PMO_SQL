import { Children, isValidElement, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { CSSProperties, ReactElement, ReactNode } from 'react';
import { CaretDown, MagnifyingGlass } from '@phosphor-icons/react';
import { useApp } from '../lib/app';
import { useT } from '../lib/i18n';
import { deptName } from '../lib/format';

// A drop-down list you can type into: written like a <select> (the same <option>s and <optgroup>s as children, and an
// onChange that reads e.target.value), so any list of people becomes searchable by changing its tag. With `people`,
// each option that is an account (its value an id, "u:<id>", "ask:<id>", or the person's name) also shows the
// person's department, and is found by their email and department too.

type Opt = { value: string; label: string; group: string | null; disabled: boolean; sub: string; search: string };

const text = (n: ReactNode): string =>
  n == null || typeof n === 'boolean' ? '' : typeof n === 'string' || typeof n === 'number' ? String(n) : Array.isArray(n) ? n.map(text).join('') : isValidElement(n) ? text((n.props as { children?: ReactNode }).children) : '';

function collect(children: ReactNode, group: string | null, out: Opt[]) {
  Children.forEach(children, (c) => {
    if (!isValidElement(c)) return;
    const el = c as ReactElement<{ value?: unknown; label?: string; disabled?: boolean; children?: ReactNode }>;
    if (el.type === 'option') {
      const label = text(el.props.children).replace(/\s+/g, ' ').trim();
      out.push({ value: String(el.props.value ?? label), label, group, disabled: Boolean(el.props.disabled), sub: '', search: '' });
    } else if (el.type === 'optgroup') collect(el.props.children, el.props.label ?? null, out);
    else collect(el.props.children, group, out); // fragments
  });
}

const fold = (s: string) => s.toLowerCase().normalize('NFKD').replace(/[̀-ًͯ-ْ]/g, '');

export function SearchSelect({
  value,
  onChange,
  children,
  disabled,
  people,
  className,
  style,
  'aria-label': ariaLabel,
}: {
  value: string | number | null | undefined;
  onChange: (e: { target: { value: string } }) => void;
  children: ReactNode;
  disabled?: boolean;
  people?: boolean;
  className?: string;
  style?: CSSProperties;
  'aria-label'?: string;
}) {
  const { meta } = useApp();
  const { t, lang } = useT();
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState('');
  const [active, setActive] = useState(0);
  const [pos, setPos] = useState<{ top: number; left: number; width: number; up: boolean; max: number } | null>(null);
  const button = useRef<HTMLButtonElement>(null);
  const pop = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLUListElement>(null);

  const options = useMemo(() => {
    const out: Opt[] = [];
    collect(children, null, out);
    if (people) {
      for (const o of out) {
        const m = /^(?:u:|ask:)?(\d+)$/.exec(o.value);
        const u = m ? meta.users.find((x) => x.id === Number(m[1])) : meta.users.find((x) => x.name === o.value);
        if (!u) continue;
        const d = meta.departments.find((x) => x.id === u.departmentId);
        o.sub = d ? deptName(d, lang) : '';
        o.search = `${u.email} ${d?.name ?? ''} ${d?.nameAr ?? ''}`;
      }
    }
    return out;
  }, [children, people, meta.users, meta.departments, lang]);

  const current = options.find((o) => o.value === String(value ?? ''));
  const words = fold(q).split(/\s+/).filter(Boolean);
  const shown = words.length ? options.filter((o) => o.value !== '' && words.every((w) => fold(`${o.label} ${o.sub} ${o.search}`).includes(w))) : options;

  const place = () => {
    const r = button.current?.getBoundingClientRect();
    if (!r) return;
    const below = window.innerHeight - r.bottom;
    const up = below < 320 && r.top > below;
    // As tall as fits on that side of the field (at most 320), so the search box never leaves the window.
    const max = Math.max(140, Math.min(320, (up ? r.top : below) - 12));
    const width = Math.min(Math.max(r.width, 260), window.innerWidth - 16);
    setPos({ top: up ? r.top - 4 : r.bottom + 4, left: Math.max(8, Math.min(r.left, window.innerWidth - width - 8)), width, up, max });
  };
  useLayoutEffect(() => {
    if (open) place();
  }, [open]);
  useEffect(() => {
    if (!open) return;
    const away = (e: MouseEvent) => {
      if (!pop.current?.contains(e.target as Node) && !button.current?.contains(e.target as Node)) setOpen(false);
    };
    const move = () => place();
    document.addEventListener('mousedown', away);
    window.addEventListener('resize', move);
    window.addEventListener('scroll', move, true);
    return () => {
      document.removeEventListener('mousedown', away);
      window.removeEventListener('resize', move);
      window.removeEventListener('scroll', move, true);
    };
  }, [open]);
  useEffect(() => {
    listRef.current?.querySelector<HTMLElement>(`[data-i="${active}"]`)?.scrollIntoView({ block: 'nearest' });
  }, [active]);

  const openList = () => {
    if (disabled) return;
    setQ('');
    setActive(Math.max(0, options.findIndex((o) => o.value === String(value ?? ''))));
    setOpen(true);
  };
  const pick = (o: Opt | undefined) => {
    if (!o || o.disabled) return;
    setOpen(false);
    button.current?.focus();
    if (o.value !== String(value ?? '')) onChange({ target: { value: o.value } });
  };
  const key = (e: React.KeyboardEvent) => {
    if (e.key === 'ArrowDown') (e.preventDefault(), setActive((a) => Math.min(shown.length - 1, a + 1)));
    else if (e.key === 'ArrowUp') (e.preventDefault(), setActive((a) => Math.max(0, a - 1)));
    else if (e.key === 'Enter') (e.preventDefault(), pick(shown[active]));
    else if (e.key === 'Escape') (e.preventDefault(), e.stopPropagation(), setOpen(false), button.current?.focus());
    else if (e.key === 'Tab') setOpen(false);
  };

  let lastGroup: string | null = null;
  return (
    <>
      <button
        ref={button}
        type="button"
        className={`${className ?? 'select'} search-select`}
        style={style}
        disabled={disabled}
        aria-label={ariaLabel}
        aria-haspopup="listbox"
        aria-expanded={open}
        onClick={() => (open ? setOpen(false) : openList())}
        onKeyDown={(e) => {
          if (!open && (e.key === 'ArrowDown' || e.key === 'Enter' || e.key === ' ')) (e.preventDefault(), openList());
        }}
      >
        <span className={`search-select-value${!current || current.value === '' ? ' muted' : ''}`} dir="auto">
          {current?.label ?? (value ? String(value) : '')}
        </span>
        <CaretDown size={13} aria-hidden />
      </button>
      {open && pos && (
        <div
          ref={pop}
          className="search-select-pop"
          style={{ top: pos.top, left: pos.left, width: pos.width, maxHeight: pos.max, transform: pos.up ? 'translateY(-100%)' : undefined }}
          onKeyDown={key}
        >
          <label className="search-select-q">
            <MagnifyingGlass size={14} aria-hidden />
            <input
              autoFocus
              value={q}
              placeholder={people ? t('ss_searchPeople') : t('ss_search')}
              aria-label={people ? t('ss_searchPeople') : t('ss_search')}
              onChange={(e) => (setQ(e.target.value), setActive(0))}
            />
          </label>
          <ul ref={listRef} role="listbox" aria-label={ariaLabel}>
            {shown.length === 0 && <li className="muted search-select-none">{t('ss_none')}</li>}
            {shown.map((o, i) => {
              const head = !words.length && o.group && o.group !== lastGroup ? o.group : null;
              lastGroup = o.group;
              return (
                <li key={`${o.group}:${o.value}:${i}`} role="presentation">
                  {head && <div className="search-select-group">{head}</div>}
                  <div
                    role="option"
                    data-i={i}
                    aria-selected={o.value === String(value ?? '')}
                    aria-disabled={o.disabled}
                    className={`search-select-opt${i === active ? ' active' : ''}${o.value === String(value ?? '') ? ' chosen' : ''}${o.disabled ? ' disabled' : ''}`}
                    onMouseEnter={() => setActive(i)}
                    onMouseDown={(e) => e.preventDefault()}
                    // The list sits inside the field's <label>: without preventDefault the browser also "clicks" the
                    // label's first button, such as the × of the first co-owner chip, which removed that co-owner.
                    onClick={(e) => (e.preventDefault(), pick(o))}
                  >
                    <span dir="auto" className={o.value === '' ? 'muted' : ''}>
                      {o.label}
                    </span>
                    {o.sub && <span className="muted search-select-sub">{o.sub}</span>}
                  </div>
                </li>
              );
            })}
          </ul>
        </div>
      )}
    </>
  );
}
