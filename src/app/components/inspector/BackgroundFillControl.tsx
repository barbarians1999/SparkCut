import { useT } from '../../i18n/locale';
import { ScalarControl } from './ScalarControl';

const STRENGTH_PRESETS = [
  { value: 25, zh: '轻度', en: 'Soft' },
  { value: 50, zh: '标准', en: 'Medium' },
  { value: 75, zh: '强烈', en: 'Strong' },
  { value: 100, zh: '极强', en: 'Max' },
] as const;

const SOLID_SWATCHES = ['#0f1115', '#000000', '#1c1816', '#f5efe1', '#4b0a0e', '#16202e'] as const;

export interface BackgroundFillControlProps {
  enabled: boolean;
  mixed?: boolean;
  mode?: 'blur' | 'solid';
  modeMixed?: boolean;
  strength: number;
  strengthMixed?: boolean;
  color?: string;
  colorMixed?: boolean;
  disabled?: boolean;
  onToggle: (enabled: boolean) => void;
  onModeChange: (mode: 'blur' | 'solid') => void;
  onStrengthChange: (strength: number) => void;
  onColorChange: (color: string) => void;
  onApplyToTrack?: () => void;
}

export function BackgroundFillControl({
  enabled,
  mixed = false,
  mode = 'blur',
  modeMixed = false,
  strength,
  strengthMixed = false,
  color = '#0f1115',
  colorMixed = false,
  disabled = false,
  onToggle,
  onModeChange,
  onStrengthChange,
  onColorChange,
  onApplyToTrack,
}: BackgroundFillControlProps) {
  const { locale, tt } = useT();
  const active = enabled || mixed;
  const clampedStrength = Math.max(0, Math.min(100, Math.round(strength)));

  return (
    <div className="zrjd-bg-fill-control" style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
      <label className="zrjd-check-row">
        <input
          ref={(el) => {
            if (el) el.indeterminate = mixed;
          }}
          type="checkbox"
          disabled={disabled}
          checked={enabled}
          aria-label={tt('启用画面补齐背景', 'Enable Background Fill')}
          onChange={(e) => onToggle(e.target.checked)}
        />
        <span>{tt('启用画面补齐背景', 'Enable Background Fill')}</span>
      </label>

      {active && (
        <>
          {/* Mode Switcher: Blurred vs Solid */}
          <div
            role="radiogroup"
            aria-label={tt('背景填充方式', 'Background Fill Mode')}
            style={{
              display: 'grid',
              gridTemplateColumns: '1fr 1fr',
              gap: 4,
              padding: 3,
              borderRadius: 7,
              background: 'var(--cc-inset, #141519)',
              border: '1px solid var(--cc-border, #2c2e36)',
            }}
          >
            {(['blur', 'solid'] as const).map((entry) => {
              const selected = !modeMixed && mode === entry;
              return (
                <button
                  key={entry}
                  type="button"
                  role="radio"
                  disabled={disabled}
                  aria-checked={selected}
                  onClick={() => onModeChange(entry)}
                  style={{
                    height: 26,
                    borderRadius: 5,
                    border: 'none',
                    background: selected ? 'var(--cc-accent, #3b9eff)' : 'transparent',
                    color: selected ? 'var(--cc-on-accent, #071426)' : 'var(--text-secondary)',
                    fontSize: 11.5,
                    fontWeight: selected ? 600 : 500,
                    cursor: disabled ? 'not-allowed' : 'pointer',
                  }}
                >
                  {entry === 'blur'
                    ? tt('模糊背景', 'Blur Backdrop')
                    : tt('纯色背景', 'Solid Color')}
                </button>
              );
            })}
          </div>

          {!modeMixed && mode === 'solid' ? (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                <span style={{ fontSize: 11, color: 'var(--text-secondary)' }}>
                  {tt('衬底颜色', 'Backdrop Color')}
                </span>
                <div style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                  <input
                    type="color"
                    disabled={disabled}
                    aria-label={tt('衬底颜色', 'Backdrop Color')}
                    value={color}
                    onChange={(e) => onColorChange(e.target.value)}
                    style={{
                      width: 28,
                      height: 24,
                      padding: 0,
                      border: '1px solid var(--cc-border, #2c2e36)',
                      borderRadius: 4,
                      background: 'transparent',
                      cursor: disabled ? 'not-allowed' : 'pointer',
                    }}
                  />
                  <span style={{ fontFamily: 'var(--font-mono)', fontSize: 11, color: 'var(--text-muted)' }}>
                    {colorMixed ? tt('混合值', 'Mixed') : color.toUpperCase()}
                  </span>
                </div>
              </div>
              <div style={{ display: 'flex', alignItems: 'center', gap: 5 }}>
                {SOLID_SWATCHES.map((hex) => {
                  const selected = !colorMixed && color.toLowerCase() === hex.toLowerCase();
                  return (
                    <button
                      key={hex}
                      type="button"
                      disabled={disabled}
                      aria-label={hex}
                      title={hex}
                      onClick={() => onColorChange(hex)}
                      style={{
                        width: 22,
                        height: 22,
                        borderRadius: 5,
                        border: selected
                          ? '2px solid var(--cc-accent, #3b9eff)'
                          : '1px solid var(--cc-border-light, #3c3f4a)',
                        background: hex,
                        cursor: disabled ? 'not-allowed' : 'pointer',
                      }}
                    />
                  );
                })}
              </div>
            </div>
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              <div className="zrjd-slider-row">
                <div className="zrjd-slider-head" style={{ alignItems: 'center' }}>
                  <span>{tt('模糊强度', 'Blur Strength')}</span>
                  <ScalarControl
                    ariaLabel={tt('模糊强度', 'Blur Strength')}
                    value={clampedStrength}
                    min={0}
                    max={100}
                    step={1}
                    defaultValue={50}
                    mixed={strengthMixed}
                    disabled={disabled}
                    formatValue={(v) => `${Math.round(v)}%`}
                    onChange={(v) => onStrengthChange(Math.round(v))}
                  />
                </div>
                <input
                  type="range"
                  aria-label={tt('模糊强度', 'Blur Strength')}
                  min={0}
                  max={100}
                  step={1}
                  disabled={disabled || strengthMixed}
                  value={clampedStrength}
                  onChange={(e) => onStrengthChange(Math.round(Number(e.target.value)))}
                />
              </div>

              <div
                role="radiogroup"
                aria-label={tt('模糊强度预设', 'Blur Strength Presets')}
                style={{ display: 'grid', gridTemplateColumns: 'repeat(4, 1fr)', gap: 4 }}
              >
                {STRENGTH_PRESETS.map((preset) => {
                  const selected = !strengthMixed && clampedStrength === preset.value;
                  return (
                    <button
                      key={preset.value}
                      type="button"
                      role="radio"
                      disabled={disabled}
                      aria-checked={selected}
                      onClick={() => onStrengthChange(preset.value)}
                      style={{
                        height: 26,
                        padding: '0 4px',
                        borderRadius: 5,
                        border: `1px solid ${selected ? 'var(--cc-accent, #3b9eff)' : 'var(--cc-border, #2c2e36)'}`,
                        background: selected
                          ? 'var(--cc-accent-soft, rgba(59, 158, 255, 0.14))'
                          : 'var(--cc-inset, #141519)',
                        color: selected ? 'var(--cc-accent, #3b9eff)' : 'var(--text-secondary)',
                        fontSize: 10.5,
                        fontWeight: selected ? 600 : 400,
                        cursor: disabled ? 'not-allowed' : 'pointer',
                      }}
                    >
                      {locale === 'en' ? preset.en : preset.zh} {preset.value}%
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          {onApplyToTrack && (
            <button
              type="button"
              className="zrjd-btn zrjd-btn-sm"
              disabled={disabled}
              onClick={onApplyToTrack}
              style={{ width: '100%' }}
            >
              {tt('应用到本轨全部片段', 'Apply to All Clips on Track')}
            </button>
          )}
        </>
      )}
    </div>
  );
}
