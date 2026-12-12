import { useEffect, useState } from 'react';
import { CheckSquare, Square, X } from 'lucide-react';
import type { PasteAttributesMask } from '../../core/contracts';
import { useT } from '../i18n/locale';

export interface PasteAttributesModalProps {
  open: boolean;
  availableMask: PasteAttributesMask;
  targetCount: number;
  onConfirm: (mask: PasteAttributesMask) => Promise<void> | void;
  onClose: () => void;
}

interface AttributeOption {
  key: keyof PasteAttributesMask;
  zh: string;
  en: string;
  hintZh: string;
  hintEn: string;
}

const ATTRIBUTE_OPTIONS: readonly AttributeOption[] = [
  {
    key: 'transform',
    zh: '位置、缩放与旋转',
    en: 'Position, Scale & Rotation',
    hintZh: '位置偏移、缩放比例、旋转角度、不透明度与混合模式',
    hintEn: 'Position, scale, rotation, opacity, and blend mode',
  },
  {
    key: 'perspective25d',
    zh: '立体倾斜（2.5D）',
    en: '3D Tilt (2.5D)',
    hintZh: '透视距离、上下倾斜、左右侧转与水平斜切',
    hintEn: 'Perspective, X/Y tilt, and horizontal/vertical skew',
  },
  {
    key: 'crop',
    zh: '画面裁剪',
    en: 'Crop',
    hintZh: '上下左右四边裁剪比例',
    hintEn: 'Left, right, top, and bottom crop edges',
  },
  {
    key: 'filters',
    zh: '基础调色与模糊',
    en: 'Color & Blur',
    hintZh: '亮度、对比度、色彩鲜艳度与模糊度',
    hintEn: 'Brightness, contrast, saturation, and blur',
  },
  {
    key: 'effects',
    zh: '特效链',
    en: 'Effects',
    hintZh: '已添加的画面特效与滤镜参数',
    hintEn: 'Applied visual effects and LUT color presets',
  },
  {
    key: 'mask',
    zh: '蒙版遮罩',
    en: 'Mask',
    hintZh: '遮罩形状、位置尺寸、圆角与羽化设置',
    hintEn: 'Mask shape, bounds, corner radius, and feather',
  },
  {
    key: 'zoom',
    zh: '推拉缩放动画',
    en: 'Zoom Motion',
    hintZh: '镜头推拉方式与放大倍率',
    hintEn: 'Camera zoom curve and magnification',
  },
  {
    key: 'fades',
    zh: '淡入淡出',
    en: 'Fade In & Out',
    hintZh: '片头淡入与片尾淡出时长',
    hintEn: 'Clip fade-in and fade-out durations',
  },
  {
    key: 'volume',
    zh: '音量大小',
    en: 'Volume',
    hintZh: '音视频片段音量增益比例',
    hintEn: 'Audio/video clip volume level',
  },
  {
    key: 'keyframes',
    zh: '关键帧动画',
    en: 'Keyframes',
    hintZh: '时间轴上的属性动画关键帧与缓动曲线',
    hintEn: 'Animated property keyframes and easing curves',
  },
];

function buildInitialMask(availableMask: PasteAttributesMask): PasteAttributesMask {
  const next: PasteAttributesMask = {};
  for (const opt of ATTRIBUTE_OPTIONS) {
    next[opt.key] = Boolean(availableMask[opt.key]);
  }
  return next;
}

export function PasteAttributesModal({
  open,
  availableMask,
  targetCount,
  onConfirm,
  onClose,
}: PasteAttributesModalProps) {
  const { tt } = useT();
  const [mask, setMask] = useState<PasteAttributesMask>(() => buildInitialMask(availableMask));
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    if (!open) return;
    setMask(buildInitialMask(availableMask));
    setSubmitting(false);
  }, [open, availableMask]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [open, onClose]);

  if (!open) return null;

  const selectedCount = ATTRIBUTE_OPTIONS.filter((opt) => Boolean(mask[opt.key])).length;

  const handleSelectAll = () => {
    const next: PasteAttributesMask = {};
    for (const opt of ATTRIBUTE_OPTIONS) {
      next[opt.key] = true;
    }
    setMask(next);
  };

  const handleSelectNone = () => {
    const next: PasteAttributesMask = {};
    for (const opt of ATTRIBUTE_OPTIONS) {
      next[opt.key] = false;
    }
    setMask(next);
  };

  const handleApply = async () => {
    if (selectedCount === 0 || submitting) return;
    setSubmitting(true);
    try {
      await onConfirm(mask);
      onClose();
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div
      className="zrjd-modal-backdrop"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !submitting) onClose();
      }}
    >
      <div
        className="zrjd-modal"
        role="dialog"
        aria-modal="true"
        aria-label={tt('选择性粘贴属性', 'Paste Attributes')}
        data-paste-attributes-modal="true"
      >
        <div className="zrjd-modal-header">
          <h3>{tt('选择性粘贴属性', 'Paste Attributes')}</h3>
          <button
            type="button"
            className="zrjd-icon-btn"
            onClick={onClose}
            disabled={submitting}
            aria-label={tt('关闭', 'Close')}
          >
            <X size={15} />
          </button>
        </div>

        <div className="zrjd-modal-body">
          <div className="zrjd-paste-attrs-toolbar">
            <span className="zrjd-paste-attrs-summary">
              {tt('将所选属性应用到 {n} 个目标片段', 'Apply checked attributes to {n} clip(s)', {
                n: targetCount,
              })}
            </span>
            <div className="zrjd-paste-attrs-actions">
              <button
                type="button"
                className="zrjd-btn zrjd-btn-sm"
                data-paste-select-all="true"
                onClick={handleSelectAll}
                disabled={submitting}
              >
                {tt('全选', 'Select All')}
              </button>
              <button
                type="button"
                className="zrjd-btn zrjd-btn-sm"
                data-paste-select-none="true"
                onClick={handleSelectNone}
                disabled={submitting}
              >
                {tt('全不选', 'None')}
              </button>
            </div>
          </div>

          <div className="zrjd-paste-attrs-list">
            {ATTRIBUTE_OPTIONS.map((opt) => {
              const checked = Boolean(mask[opt.key]);
              const hasSource = Boolean(availableMask[opt.key]);
              return (
                <label
                  key={opt.key}
                  className={`zrjd-paste-attr-row${checked ? ' is-checked' : ''}`}
                  data-paste-attr-key={opt.key}
                >
                  <input
                    type="checkbox"
                    checked={checked}
                    disabled={submitting}
                    onChange={(e) =>
                      setMask((prev) => ({ ...prev, [opt.key]: e.target.checked }))
                    }
                  />
                  <span className="zrjd-paste-attr-check-icon" aria-hidden="true">
                    {checked ? <CheckSquare size={15} /> : <Square size={15} />}
                  </span>
                  <div className="zrjd-paste-attr-copy">
                    <div className="zrjd-paste-attr-title">
                      <span>{tt(opt.zh, opt.en)}</span>
                      {!hasSource && (
                        <span className="zrjd-paste-attr-empty-tag">
                          {tt('源片段为默认', 'Default on source')}
                        </span>
                      )}
                    </div>
                    <div className="zrjd-paste-attr-hint">{tt(opt.hintZh, opt.hintEn)}</div>
                  </div>
                </label>
              );
            })}
          </div>
        </div>

        <div className="zrjd-modal-footer">
          <button
            type="button"
            className="zrjd-btn zrjd-btn-sm"
            onClick={onClose}
            disabled={submitting}
          >
            {tt('取消', 'Cancel')}
          </button>
          <button
            type="button"
            className="zrjd-btn zrjd-btn-sm zrjd-btn-primary"
            data-paste-attrs-confirm="true"
            disabled={selectedCount === 0 || submitting}
            onClick={() => void handleApply()}
          >
            {submitting
              ? tt('正在应用…', 'Applying…')
              : tt('应用粘贴 ({n})', 'Apply ({n})', { n: selectedCount })}
          </button>
        </div>
      </div>
    </div>
  );
}
