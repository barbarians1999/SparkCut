import { useState, type DragEvent } from 'react';
import { Plus } from 'lucide-react';
import type { TrackKind } from '../../../core/types';
import { useT } from '../../i18n/locale';

export interface DroppedAssetPayload {
  assetId: string;
  kind?: string;
  srcInFrame?: number;
  durationInFrames?: number;
}

export function parseDraggedAssetPayload(dt: DataTransfer): DroppedAssetPayload | null {
  try {
    const raw =
      dt.getData('application/x-zrjd-asset') ||
      dt.getData('application/x-openchatcut-editor-item') ||
      dt.getData('text/plain');
    if (!raw || !raw.trim().startsWith('{')) return null;
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (typeof parsed.assetId === 'string' && parsed.assetId) {
      return {
        assetId: parsed.assetId,
        kind: typeof parsed.kind === 'string' ? parsed.kind : undefined,
        srcInFrame: typeof parsed.srcInFrame === 'number' ? parsed.srcInFrame : undefined,
        durationInFrames:
          typeof parsed.durationInFrames === 'number' ? parsed.durationInFrames : undefined,
      };
    }
    if (Array.isArray(parsed.assetIds) && typeof parsed.assetIds[0] === 'string') {
      return {
        assetId: parsed.assetIds[0],
        kind: typeof parsed.kind === 'string' ? parsed.kind : undefined,
      };
    }
  } catch {
    // ignore malformed drag payload
  }
  return null;
}

export interface NewTrackDropZoneProps {
  disabled?: boolean;
  onExplicitCreateTrack: (kind: TrackKind) => Promise<void> | void;
  onForbiddenDrop?: () => void;
}

/**
 * R1.6 Explicit Track Creation Bar:
 * Zero drop-to-create behavior. Dropping media or clips here is strictly blocked;
 * new tracks are created ONLY when the user explicitly clicks "+ 新建视频轨" / "+ 新建音频轨".
 */
export function NewTrackDropZone({
  disabled = false,
  onExplicitCreateTrack,
  onForbiddenDrop,
}: NewTrackDropZoneProps) {
  const { tt } = useT();
  const [forbiddenHover, setForbiddenHover] = useState(false);

  const hasDraggedMedia = (dt: DataTransfer): boolean => {
    const types = Array.from(dt.types);
    return (
      types.includes('application/x-zrjd-asset') ||
      types.includes('application/x-zrjd-clip') ||
      types.includes('application/x-openchatcut-editor-item') ||
      types.includes('text/plain')
    );
  };

  const handleDragOver = (e: DragEvent<HTMLDivElement>) => {
    if (!hasDraggedMedia(e.dataTransfer)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'none';
    if (!forbiddenHover) setForbiddenHover(true);
  };

  const handleDragLeave = () => {
    if (forbiddenHover) setForbiddenHover(false);
  };

  const handleDrop = (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.stopPropagation();
    setForbiddenHover(false);
    onForbiddenDrop?.();
  };

  return (
    <div
      className={`zrjd-explicit-track-bar${forbiddenHover ? ' is-forbidden' : ''}`}
      data-explicit-track-bar="true"
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
    >
      {forbiddenHover ? (
        <span className="zrjd-explicit-track-forbidden-msg">
          {tt('拖拽不会自动建轨，请拖入已有轨道或点击下方按钮新建', 'Drop does not auto-create tracks; drop onto a track or click + Add')}
        </span>
      ) : (
        <div className="zrjd-explicit-track-actions">
          <button
            type="button"
            className="zrjd-btn zrjd-btn-sm"
            disabled={disabled}
            onClick={() => void onExplicitCreateTrack('video')}
            title={tt('显式新建视频轨道', 'Explicitly add video track')}
          >
            <Plus size={12} />
            {tt('新建视频轨', 'Add Video Track')}
          </button>
          <button
            type="button"
            className="zrjd-btn zrjd-btn-sm"
            disabled={disabled}
            onClick={() => void onExplicitCreateTrack('audio')}
            title={tt('显式新建音频轨道', 'Explicitly add audio track')}
          >
            <Plus size={12} />
            {tt('新建音频轨', 'Add Audio Track')}
          </button>
        </div>
      )}
    </div>
  );
}
