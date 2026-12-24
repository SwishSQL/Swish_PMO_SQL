// The person's own photo, at the top of My account: choose (or drop) a picture, place it in the frame, save.
// The picture is cut square and made small here, so what is sent is what is shown, and nothing else of the
// original file (where and when it was taken) leaves the computer.
import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Camera, MagnifyingGlassMinus, MagnifyingGlassPlus } from '@phosphor-icons/react';
import { api } from '../api';
import { useApp, useToast } from '../lib/app';
import { useT } from '../lib/i18n';
import { Avatar, Dialog } from './ui';

const OUTPUT = 320;
const MAX_ZOOM = 4;
const MAX_FILE = 20 * 1024 * 1024;

interface Picture {
  img: HTMLImageElement;
  url: string;
}

/** Where the picture sits, as parts of the frame's side: it always covers the whole frame. */
function placed(img: HTMLImageElement, zoom: number, x: number, y: number) {
  const short = Math.min(img.naturalWidth, img.naturalHeight);
  const width = (img.naturalWidth / short) * zoom;
  const height = (img.naturalHeight / short) * zoom;
  const clamp = (v: number, size: number) => Math.max(-(size - 1) / 2, Math.min((size - 1) / 2, v));
  const dx = clamp(x, width);
  const dy = clamp(y, height);
  return { width, height, left: (1 - width) / 2 + dx, top: (1 - height) / 2 + dy, x: dx, y: dy };
}

const percent = (v: number) => `${v * 100}%`;

export function MyPhoto({ children }: { children: React.ReactNode }) {
  const { meta, reloadMeta } = useApp();
  const { t } = useT();
  const toast = useToast();
  const input = useRef<HTMLInputElement>(null);
  const [picture, setPicture] = useState<Picture | null>(null);
  const [over, setOver] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // While viewing as someone else nothing is saved, so nothing is offered.
  const mine = !meta.viewingAs;

  useEffect(() => () => void (picture && URL.revokeObjectURL(picture.url)), [picture]);

  const take = (file: File | undefined) => {
    setError(null);
    if (!file) return;
    if (!file.type.startsWith('image/') || file.size > MAX_FILE) return setError(t('photoBad'));
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => setPicture({ img, url });
    img.onerror = () => {
      URL.revokeObjectURL(url);
      setError(t('photoBad'));
    };
    img.src = url;
  };

  const remove = async () => {
    setError(null);
    setBusy(true);
    try {
      await api.del('/api/me/photo');
      await reloadMeta();
      toast(t('photoRemoved'));
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const pick = () => input.current?.click();

  return (
    <div
      className={`profile-card ${over ? 'over' : ''}`}
      onDragOver={(e) => {
        if (!mine || !e.dataTransfer.types.includes('Files')) return;
        e.preventDefault();
        setOver(true);
      }}
      onDragLeave={(e) => !e.currentTarget.contains(e.relatedTarget as Node | null) && setOver(false)}
      onDrop={(e) => {
        if (!mine) return;
        e.preventDefault();
        setOver(false);
        take(e.dataTransfer.files[0]);
      }}
    >
      {mine ? (
        <button type="button" className="profile-photo" onClick={pick} aria-label={meta.me.photo ? t('photoChange') : t('photoUpload')} title={meta.me.photo ? t('photoChange') : t('photoUpload')}>
          <Avatar user={meta.me} size="xl" />
          <span className="profile-cam" aria-hidden>
            <Camera size={15} weight="fill" />
          </span>
        </button>
      ) : (
        <Avatar user={meta.me} size="xl" />
      )}
      <div className="profile-who">
        {children}
        {mine && (
          <div className="profile-actions">
            <button type="button" className="btn btn-sm" onClick={pick}>
              {meta.me.photo ? t('photoChange') : t('photoUpload')}
            </button>
            {meta.me.photo && (
              <button type="button" className="btn btn-sm btn-ghost" onClick={remove} disabled={busy}>
                {t('photoRemove')}
              </button>
            )}
          </div>
        )}
      </div>
      {mine && <p className="profile-hint">{t('photoHint')}</p>}
      {error && (
        <div className="field-error profile-error" role="alert">
          {error}
        </div>
      )}
      {/* Outside the dialog: choosing a file is not typing into the password form. */}
      {createPortal(
        <input
          ref={input}
          className="photo-file"
          type="file"
          accept="image/jpeg,image/png,image/webp"
          hidden
          onChange={(e) => {
            take(e.target.files?.[0]);
            e.target.value = '';
          }}
        />,
        document.body,
      )}
      {picture && <PhotoCrop picture={picture} onClose={() => setPicture(null)} />}
    </div>
  );
}

/** Drag to place, slide to zoom; the small copies show how it will look around the system. */
function PhotoCrop({ picture, onClose }: { picture: Picture; onClose: () => void }) {
  const { reloadMeta } = useApp();
  const { t } = useT();
  const toast = useToast();
  const [view, setView] = useState({ zoom: 1, x: 0, y: 0 });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const drag = useRef<{ px: number; py: number } | null>(null);
  const { img } = picture;
  const at = placed(img, view.zoom, view.x, view.y);
  const style = { width: percent(at.width), height: percent(at.height), left: percent(at.left), top: percent(at.top) };

  // The place is kept inside the frame at every step, so dragging back answers at once.
  const change = (zoom: (z: number) => number, dx = 0, dy = 0) =>
    setView((v) => {
      const z = Math.max(1, Math.min(MAX_ZOOM, zoom(v.zoom)));
      const next = placed(img, z, v.x * (z / v.zoom) + dx, v.y * (z / v.zoom) + dy);
      return { zoom: z, x: next.x, y: next.y };
    });
  const move = (dx: number, dy: number) => change((z) => z, dx, dy);

  const save = async () => {
    setError(null);
    setBusy(true);
    try {
      const canvas = document.createElement('canvas');
      canvas.width = canvas.height = OUTPUT;
      const g = canvas.getContext('2d')!;
      // A picture with see-through parts goes on white, not on the black a JPEG would give it.
      g.fillStyle = '#fff';
      g.fillRect(0, 0, OUTPUT, OUTPUT);
      g.imageSmoothingQuality = 'high';
      g.drawImage(img, at.left * OUTPUT, at.top * OUTPUT, at.width * OUTPUT, at.height * OUTPUT);
      await api.post('/api/me/photo', { image: canvas.toDataURL('image/jpeg', 0.86) });
      await reloadMeta();
      toast(t('photoSaved'));
      onClose();
    } catch (e) {
      setError((e as Error).message);
      setBusy(false);
    }
  };

  return (
    <Dialog
      title={t('photoAdjust')}
      onClose={onClose}
      width={420}
      // Closing is cancelling: there is nothing to lose but the placing.
      unsaved={{ dirty: false, label: t('photoAdjust'), save: async () => true }}
      footer={
        <>
          <button type="button" className="btn" onClick={onClose}>
            {t('cancel')}
          </button>
          <button type="button" className="btn btn-primary" onClick={save} disabled={busy}>
            {t('photoSave')}
          </button>
        </>
      }
    >
      <div
        className="crop-stage"
        dir="ltr"
        tabIndex={0}
        role="group"
        aria-label={t('photoMove')}
        onPointerDown={(e) => {
          drag.current = { px: e.clientX, py: e.clientY };
          e.currentTarget.setPointerCapture(e.pointerId);
        }}
        onPointerMove={(e) => {
          const from = drag.current;
          if (!from) return;
          const side = e.currentTarget.clientWidth;
          drag.current = { px: e.clientX, py: e.clientY };
          move((e.clientX - from.px) / side, (e.clientY - from.py) / side);
        }}
        onPointerUp={() => (drag.current = null)}
        onPointerCancel={() => (drag.current = null)}
        onWheel={(e) => change((z) => z * (e.deltaY < 0 ? 1.08 : 1 / 1.08))}
        onKeyDown={(e) => {
          const step = 0.04;
          if (e.key === 'ArrowLeft') move(-step, 0);
          else if (e.key === 'ArrowRight') move(step, 0);
          else if (e.key === 'ArrowUp') move(0, -step);
          else if (e.key === 'ArrowDown') move(0, step);
          else if (e.key === '+' || e.key === '=') change((z) => z * 1.1);
          else if (e.key === '-') change((z) => z / 1.1);
          else return;
          e.preventDefault();
        }}
      >
        <img src={picture.url} alt="" draggable={false} style={style} />
        <span className="crop-mask" aria-hidden />
      </div>
      <div className="crop-zoom">
        <MagnifyingGlassMinus size={16} aria-hidden />
        <input type="range" min={1} max={MAX_ZOOM} step={0.01} value={view.zoom} aria-label={t('photoZoom')} onChange={(e) => change(() => Number(e.target.value))} />
        <MagnifyingGlassPlus size={16} aria-hidden />
      </div>
      <div className="crop-previews">
        <span>{t('photoPreview')}</span>
        {[56, 36, 24].map((size) => (
          <span key={size} className="crop-preview" dir="ltr" style={{ width: size, height: size }} aria-hidden>
            <img src={picture.url} alt="" style={style} />
          </span>
        ))}
      </div>
      {error && (
        <div className="field-error" role="alert">
          {error}
        </div>
      )}
    </Dialog>
  );
}
