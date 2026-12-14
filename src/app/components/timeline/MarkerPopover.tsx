import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Bookmark, Trash2, X } from 'lucide-react';
import type { Marker, MarkerColor } from '../../../core/types';
import { useT } from '../../i18n/locale';
import { formatTimecode } from '../../utils/format';
import { MARKER_COLOR_ORDER, MARKER_HEX } from './timelineUtils';

export interface MarkerPopoverProps {
  marker: Marker;
  fps: number;
  x: number;
  y: number;
  onUpdate: (patch: { note?: string; color?: MarkerColor; durationFrames?: number }) => void;
  onDelete: () => void;
  onClose: () => void;
}

export function MarkerPopover({
  marker,
  fps,
  x,
  y,
  onUpdate,
  onDelete,
  onClose,
}: MarkerPopoverProps) {
  const { tt } = useT();
  const ref = useRef<HTMLDivElement | null>(null);
  const lastMarkerIdRef = useRef(marker.id);
  const [note, setNote] = useState(marker.note);
  const [color, setColor] = useState<MarkerColor>(marker.color);
  const [durationSec, setDurationSec] = useState(() =>
    Number((marker.durationFrames / Math.max(1, fps)).toFixed(2)),
  );
  const [pos, setPos] = useState({ left: x, top: y });

  useEffect(() => {
    if (lastMarkerIdRef.current !== marker.id) {
      lastMarkerIdRef.current = marker.id;
      setNote(marker.note);
      setColor(marker.color);
      setDurationSec(Number((marker.durationFrames / Math.max(1, fps)).toFixed(2)));
    }
  }, [marker.id, marker.note, marker.color, marker.durationFrames, fps]);

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    setPos({
      left: Math.max(8, Math.min(x, window.innerWidth - rect.width - 8)),
      top: Math.max(8, Math.min(y, window.innerHeight - rect.height - 8)),
    });
  }, [x, y]);

  const commitAndClose = () => {
    const frames = Math.max(0, Math.round((Number.isFinite(durationSec) ? durationSec : 0) * Math.max(1, fps)));
    if (
      note !== marker.note ||
      color !== marker.color ||
      frames !== marker.durationFrames
    ) {
      onUpdate({ note: note.trim() || tt('标记', 'Marker'), color, durationFrames: frames });
    }
    onClose();
  };
  const commitAndCloseRef = useRef(commitAndClose);
  commitAndCloseRef.current = commitAndClose;

  useEffect(() => {
    const onDown = (e: PointerEvent) => {
      if (!ref.current?.contains(e.target as Node)) commitAndCloseRef.current();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('pointerdown', onDown, true);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('pointerdown', onDown, true);
      window.removeEventListener('keydown', onKey);
    };
  }, [onClose]);

  return (
    <div
      ref={ref}
      className="zrjd-popover zrjd-marker-popover"
      role="dialog"
      aria-label={tt('编辑标记批注', 'Edit Marker Note')}
      style={{ position: 'fixed', left: pos.left, top: pos.top, zIndex: 2150 }}
      onPointerDown={(e) => e.stopPropagation()}
    >
      <div className="zrjd-marker-pop-head">
        <span className="zrjd-marker-pop-title">
          <Bookmark size={13} fill={MARKER_HEX[color]} color={MARKER_HEX[color]} />
          <span>{tt('标记', 'Marker')}</span>
          <small>{formatTimecode(marker.fromFrame, fps)}</small>
        </span>
        <button
          type="button"
          className="zrjd-mini-btn"
          onClick={onClose}
          aria-label={tt('关闭', 'Close')}
        >
          <X size={13} />
        </button>
      </div>

      <textarea
        autoFocus
        rows={3}
        className="zrjd-textarea zrjd-marker-note-input"
        value={note}
        placeholder={tt('输入批注内容…', 'Enter note...')}
        onChange={(e) => setNote(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
            e.preventDefault();
            commitAndClose();
          }
        }}
      />

      <div className="zrjd-marker-color-row" role="group" aria-label={tt('标记颜色', 'Marker color')}>
        {MARKER_COLOR_ORDER.map((c) => (
          <button
            key={c}
            type="button"
            className={`zrjd-marker-swatch${color === c ? ' is-active' : ''}`}
            style={{ backgroundColor: MARKER_HEX[c] }}
            title={c}
            aria-label={c}
            aria-pressed={color === c}
            onClick={() => {
              setColor(c);
              onUpdate({ color: c });
            }}
          />
        ))}
      </div>

      <div className="zrjd-marker-dur-row">
        <span>{tt('时长', 'Duration')}</span>
        <input
          type="number"
          min={0}
          step={0.1}
          className="zrjd-input zrjd-input-sm zrjd-marker-dur-input"
          value={durationSec}
          onChange={(e) => setDurationSec(Math.max(0, Number(e.target.value) || 0))}
        />
        <span className="zrjd-marker-dur-hint">
          {tt('秒', 's')} {durationSec > 0 ? tt('（区间）', '(range)') : tt('（单点）', '(point)')}
        </span>
      </div>

      <div className="zrjd-marker-pop-actions">
        <button
          type="button"
          className="zrjd-btn zrjd-btn-sm zrjd-btn-danger"
          onClick={() => {
            onDelete();
            onClose();
          }}
        >
          <Trash2 size={12} />
          {tt('删除', 'Delete')}
        </button>
        <button
          type="button"
          className="zrjd-btn zrjd-btn-sm zrjd-btn-primary"
          onClick={commitAndClose}
        >
          {tt('完成', 'Done')}
        </button>
      </div>
    </div>
  );
}
