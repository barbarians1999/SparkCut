import { useId, useState, type KeyboardEvent } from 'react';
import {
  PICTURE_ANIMATIONS,
  PICTURE_COMBO_ANIMATIONS,
  TITLE_ANIMATIONS,
} from '../../../core/catalogs';
import { resolvePictureAnimation, resolvePictureComboAnimation } from '../../../core/keyframes';
import type { TimelineItem } from '../../../core/types';
import { useT } from '../../i18n/locale';
import { toHexColor } from './inspectorUtils';
import { ScalarControl } from './ScalarControl';
import { SegmentedTabsContainer, SlideTabPanel } from '../ui/SegmentedTabs';
import { PictureAnimMiniBadge } from '../library/LibraryLivePreviews';

export interface PictureAnimationControlProps {
  item: TimelineItem;
  mixed?: (key: string) => boolean;
  fps: number;
  disabled?: boolean;
  onChange: (key: string, value: unknown) => void;
}

type AnimationTab = 'entrance' | 'exit' | 'combo';
const GROUPS = ['全部', '常用', '位移', '缩放', '旋转与柔焦'] as const;
type AnimGroup = (typeof GROUPS)[number];

const GROUP_EN: Record<AnimGroup, string> = {
  全部: 'All',
  常用: 'Popular',
  位移: 'Slide',
  缩放: 'Zoom',
  旋转与柔焦: 'Spin & Blur',
};

const PICTURE_ANIM_EN: Record<string, { entrance: string; exit: string }> = {
  none: { entrance: 'None', exit: 'None' },
  fade: { entrance: 'Fade In', exit: 'Fade Out' },
  'push-left': { entrance: 'Push Left', exit: 'Exit Left' },
  'push-right': { entrance: 'Push Right', exit: 'Exit Right' },
  'slide-up': { entrance: 'Slide Up', exit: 'Slide Up Out' },
  'slide-down': { entrance: 'Slide Down', exit: 'Slide Down Out' },
  zoom: { entrance: 'Zoom In', exit: 'Zoom Shrink' },
  whip: { entrance: 'Whip In', exit: 'Whip Out' },
  'zoom-out': { entrance: 'Zoom Out In', exit: 'Zoom Enlarge Out' },
  'spin-left': { entrance: 'Spin Left In', exit: 'Spin Left Out' },
  'spin-right': { entrance: 'Spin Right In', exit: 'Spin Right Out' },
  pop: { entrance: 'Pop In', exit: 'Pop Out' },
  blur: { entrance: 'Blur Focus In', exit: 'Blur Out' },
  'whip-left': { entrance: 'Whip Left In', exit: 'Whip Left Out' },
  'whip-up': { entrance: 'Whip Up In', exit: 'Whip Up Out' },
  'whip-down': { entrance: 'Whip Down In', exit: 'Whip Down Out' },
};

const TITLE_ANIM_EN: Record<string, { entrance: string; exit: string }> = {
  none: { entrance: 'None', exit: 'None' },
  fade: { entrance: 'Fade In', exit: 'Fade Out' },
  'baseline-up': { entrance: 'Baseline Slide In', exit: 'Baseline Tuck' },
  'stagger-up': { entrance: 'Char Stagger In', exit: 'Char Stagger Out' },
  'word-stagger': { entrance: 'Word Stagger In', exit: 'Word Stagger Out' },
  highlighter: { entrance: 'Highlighter Sweep', exit: 'Fade Out' },
  'slide-up': { entrance: 'Slide Up', exit: 'Slide Up' },
  'slide-down': { entrance: 'Slide Down', exit: 'Slide Down' },
  'slide-left': { entrance: 'Slide Left', exit: 'Slide Left' },
  'slide-right': { entrance: 'Slide Right', exit: 'Slide Right' },
  'whip-left': { entrance: 'Whip Left In', exit: 'Whip Left Out' },
  'whip-right': { entrance: 'Whip Right In', exit: 'Whip Right Out' },
  scale: { entrance: 'Scale Pop', exit: 'Scale Shrink' },
  typewriter: { entrance: 'Typewriter In', exit: 'Typewriter Wipe' },
  wipe: { entrance: 'Wipe Reveal', exit: 'Wipe Hide' },
  blur: { entrance: 'Soft Focus In', exit: 'Soft Focus Out' },
  spring: { entrance: 'Spring Pop', exit: 'Spring Tuck' },
  tracking: { entrance: 'Tracking Expand', exit: 'Tracking Collapse' },
};

function groupFor(id: string): AnimGroup {
  if (['fade', 'whip', 'whip-left', 'whip-up', 'whip-down', 'pop'].includes(id)) return '常用';
  if (id.startsWith('push') || id.startsWith('slide')) return '位移';
  if (id.startsWith('zoom')) return '缩放';
  return '旋转与柔焦';
}

export function PictureAnimationControl({
  item,
  mixed,
  fps,
  disabled = false,
  onChange,
}: PictureAnimationControlProps) {
  const { locale, tt } = useT();
  const [tab, setTab] = useState<AnimationTab>('entrance');
  const [group, setGroup] = useState<AnimGroup>('全部');
  const id = useId();
  const safeFps = Math.max(1, fps);
  const isText = item.kind === 'text';

  const motion = resolvePictureAnimation(item.props);
  const comboId = resolvePictureComboAnimation(item.props);

  const tabs: readonly { id: AnimationTab; zh: string; en: string }[] = [
    { id: 'entrance', zh: '入场动画', en: 'Entrance' },
    { id: 'exit', zh: '出场动画', en: 'Exit' },
    { id: 'combo', zh: '组合动画', en: 'Combo' },
  ];

  const handleTabKeyDown = (current: AnimationTab, event: KeyboardEvent<HTMLButtonElement>) => {
    const order: AnimationTab[] = ['entrance', 'exit', 'combo'];
    const idx = order.indexOf(current);
    let nextIdx = idx;
    if (event.key === 'ArrowRight') nextIdx = (idx + 1) % order.length;
    else if (event.key === 'ArrowLeft') nextIdx = (idx - 1 + order.length) % order.length;
    else if (event.key === 'Home') nextIdx = 0;
    else if (event.key === 'End') nextIdx = order.length - 1;
    else return;
    event.preventDefault();
    const nextTab = order[nextIdx]!;
    setTab(nextTab);
    requestAnimationFrame(() => document.getElementById(`${id}-${nextTab}-tab`)?.focus());
  };

  const propKey =
    tab === 'combo'
      ? 'visualCombo'
      : isText
        ? tab
        : tab === 'entrance'
          ? 'visualEntrance'
          : 'visualExit';
  const framesKey = `${propKey}Frames`;

  const activeValue =
    tab === 'combo'
      ? comboId
      : isText
        ? String((item.props?.[tab] as string | undefined) ?? 'none')
        : tab === 'entrance'
          ? motion.entrance
          : motion.exit;

  const rawFrames =
    tab === 'combo'
      ? 12
      : isText
        ? Math.max(1, Number(item.props?.[framesKey] ?? 12))
        : tab === 'entrance'
          ? motion.entranceFrames
          : motion.exitFrames;
  const maxFrames = Math.max(1, Math.min(300, Math.max(1, item.durationInFrames - 1)));
  const clampedFrames = Math.min(rawFrames, maxFrames);
  const seconds = clampedFrames / safeFps;
  const maxSeconds = maxFrames / safeFps;
  const minSeconds = 1 / safeFps;
  const isMixedKey = Boolean(mixed?.(propKey));
  const isMixedFrames = Boolean(mixed?.(framesKey));
  const durationDisabled = disabled || tab === 'combo' || (!isMixedKey && activeValue === 'none');

  const options =
    tab === 'combo'
      ? PICTURE_COMBO_ANIMATIONS.map((c) => ({
          id: c.id,
          label: locale === 'en' ? c.labelEn : c.label,
        }))
      : isText
        ? TITLE_ANIMATIONS.map((a) => {
            const parts = a.label.split('／');
            const zhPart =
              tab === 'entrance' ? (parts[0] ?? a.label) : (parts[1] ?? parts[0] ?? a.label);
            const enPart =
              TITLE_ANIM_EN[a.id]?.[tab === 'entrance' ? 'entrance' : 'exit'] ?? zhPart;
            return {
              id: a.id,
              label: locale === 'en' ? enPart : zhPart,
            };
          })
        : PICTURE_ANIMATIONS.map((a) => {
            const parts = a.label.split('／');
            const zhPart =
              tab === 'entrance' ? (parts[0] ?? a.label) : (parts[1] ?? parts[0] ?? a.label);
            const enPart =
              PICTURE_ANIM_EN[a.id]?.[tab === 'entrance' ? 'entrance' : 'exit'] ?? zhPart;
            return {
              id: a.id,
              label: locale === 'en' ? enPart : zhPart,
            };
          });

  const shownOptions =
    tab === 'combo' || isText || group === '全部'
      ? options
      : options.filter((opt) => opt.id === 'none' || groupFor(opt.id) === group);

  const currentOpt = options.find((opt) => opt.id === activeValue);
  const showTypewriterCursorControls =
    isText && (item.props?.entrance === 'typewriter' || item.props?.exit === 'typewriter');
  const typewriterCursorEnabled = item.props?.typewriterCursor === true;
  const typewriterCursorColorHex = toHexColor(
    item.props?.typewriterCursorColor,
    toHexColor(item.props?.color, '#ffffff'),
  );

  return (
    <div className="zrjd-picture-anim" style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
      {/* 3 Tabs: Entrance / Exit / Combo */}
      <SegmentedTabsContainer
        activeKey={tab}
        role="tablist"
        aria-label={tt('画面动画类型', 'Clip Animation')}
        className="zrjd-picture-anim-tabs"
      >
        {tabs.map((itemTab) => {
          const selected = tab === itemTab.id;
          return (
            <button
              key={itemTab.id}
              id={`${id}-${itemTab.id}-tab`}
              type="button"
              role="tab"
              aria-selected={selected}
              aria-controls={`${id}-panel`}
              tabIndex={selected ? 0 : -1}
              className={`zrjd-picture-anim-tab${selected ? ' active' : ''}`}
              onKeyDown={(e) => handleTabKeyDown(itemTab.id, e)}
              onClick={() => setTab(itemTab.id)}
            >
              {locale === 'en' ? itemTab.en : itemTab.zh}
            </button>
          );
        })}
      </SegmentedTabsContainer>

      <SlideTabPanel tabKey={tab} tabOrder={['entrance', 'exit', 'combo']}>
      <div id={`${id}-panel`} role="tabpanel" aria-labelledby={`${id}-${tab}-tab`} style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 8,
            fontSize: 11,
            color: 'var(--text-muted)',
          }}
        >
          <span>
            {isMixedKey
              ? tt('所选片段使用了不同的动画', 'Selected clips use different animations')
              : activeValue === 'none'
                ? tt('当前未添加此类动画', 'No animation applied')
                : tt('已启用：{name}', 'Active: {name}', { name: currentOpt?.label ?? activeValue })}
          </span>
          {!isMixedKey && activeValue !== 'none' && !disabled && (
            <button
              type="button"
              className="zrjd-mini-btn"
              style={{ fontSize: 10.5, padding: '1px 7px', height: 20 }}
              onClick={() => onChange(propKey, 'none')}
            >
              {tt('清除', 'Clear')}
            </button>
          )}
        </div>

        {tab !== 'combo' && !isText && (
          <SegmentedTabsContainer
            activeKey={group}
            className="zrjd-anim-group-tabs"
            aria-label={tt('动画分类', 'Animation Category')}
          >
            {GROUPS.map((g) => {
              const active = group === g;
              return (
                <button
                  key={g}
                  type="button"
                  aria-pressed={active}
                  className={`zrjd-anim-group-chip${active ? ' is-active' : ''}`}
                  onClick={() => setGroup(g)}
                >
                  {locale === 'en' ? GROUP_EN[g] : g}
                </button>
              );
            })}
          </SegmentedTabsContainer>
        )}

        {/* Animation Grid Cards */}
        <div
          style={{
            display: 'grid',
            gridTemplateColumns: 'repeat(3, 1fr)',
            gap: 5,
            maxHeight: 204,
            overflowY: 'auto',
            paddingRight: 2,
          }}
        >
          {shownOptions.map((opt) => {
            const selected = !isMixedKey && activeValue === opt.id;
            return (
              <button
                key={opt.id}
                type="button"
                className={`zrjd-anim-card-btn${selected ? ' is-selected' : ''}`}
                disabled={disabled}
                aria-pressed={selected}
                onClick={() => onChange(propKey, opt.id)}
              >
                <PictureAnimMiniBadge animId={opt.id} tab={tab} isText={isText} selected={selected} />
                <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', maxWidth: '100%' }}>
                  {opt.label}
                </span>
              </button>
            );
          })}
        </div>

        {/* Duration Slider (Seconds) for Entrance / Exit */}
        {tab !== 'combo' ? (
          <div className="zrjd-slider-row">
            <div className="zrjd-slider-head" style={{ alignItems: 'center' }}>
              <span>{tt('动画时长（秒）', 'Duration (s)')}</span>
              <ScalarControl
                ariaLabel={tt('动画时长（秒）', 'Animation Duration (s)')}
                value={Number(seconds.toFixed(2))}
                min={Number(minSeconds.toFixed(2))}
                max={Number(maxSeconds.toFixed(2))}
                step={Number((1 / safeFps).toFixed(3))}
                mixed={isMixedFrames}
                disabled={durationDisabled}
                formatValue={(v) => `${v.toFixed(2)}s`}
                onChange={(sec) => {
                  const nextFrames = Math.max(1, Math.min(maxFrames, Math.round(sec * safeFps)));
                  onChange(framesKey, nextFrames);
                }}
              />
            </div>
            <input
              type="range"
              aria-label={tt('动画时长', 'Animation Duration')}
              min={1}
              max={maxFrames}
              step={1}
              disabled={durationDisabled || isMixedFrames}
              value={clampedFrames}
              onChange={(e) => onChange(framesKey, Number(e.target.value))}
            />
          </div>
        ) : (
          <div style={{ fontSize: 11, color: 'var(--text-muted)', lineHeight: 1.45 }}>
            {tt(
              '组合动画会在片段持续期间循环微微动起来，预览和导出效果完全一致。',
              'Combo motion animates continuously throughout the clip in both preview and export.',
            )}
          </div>
        )}
        {showTypewriterCursorControls && tab !== 'combo' && (
          <div className="zrjd-insp-style-pills" style={{ justifyContent: 'space-between' }}>
            <label className="zrjd-check-row">
              <input
                type="checkbox"
                disabled={disabled}
                checked={typewriterCursorEnabled}
                onChange={(e) => onChange('typewriterCursor', e.target.checked)}
              />
              <span>{tt('打字机光标', 'Typewriter Cursor')}</span>
            </label>
            {typewriterCursorEnabled && (
              <label className="zrjd-insp-color-chip" title={tt('光标颜色', 'Cursor Color')}>
                <span>{tt('光标色', 'Color')}</span>
                <input
                  type="color"
                  aria-label={tt('光标颜色', 'Cursor Color')}
                  disabled={disabled}
                  value={typewriterCursorColorHex}
                  onChange={(e) => onChange('typewriterCursorColor', e.target.value)}
                />
              </label>
            )}
          </div>
        )}
      </div>
      </SlideTabPanel>
    </div>
  );
}
