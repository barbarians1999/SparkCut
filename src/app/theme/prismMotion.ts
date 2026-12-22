const RIPPLE_SELECTOR = [
  '.zrjd-btn',
  '.zrjd-icon-btn',
  '.zrjd-play-btn',
  '.zrjd-skin-picker-trigger',
  '.zrjd-skin-picker-option',
  '.zrjd-skin-picker-mode-btn',
  '.zrjd-skin-picker-lang-btn',
  '.zrjd-rail-btn',
  '.zrjd-insp-tab',
  '.zrjd-insp-segmented button',
  '.zrjd-picture-anim-tab',
  '.zrjd-chip',
  '.zrjd-tab-btn',
  '.zrjd-tl-tab',
  '.zrjd-pill-select',
  '.zrjd-pill-select-option',
  '.zrjd-tl-menu-item',
  '.zrjd-overlap-menu-item',
  '.zrjd-canvas-hud-btn',
  '.zrjd-canvas-hud-icon-btn',
  '.zrjd-mini-btn',
  '.zrjd-win-btn',
  '.zrjd-insp-section-toggle',
  '.zrjd-insp-reset-btn',
  '.zrjd-banner-btn',
  '.zrjd-media-card',
  '.zrjd-project-card',
  '.zrjd-lib-item-btn',
  '.zrjd-explainer-card',
  '.zrjd-fx-card',
  '.zrjd-asset-card',
  '.zrjd-sublist-row',
  '.zrjd-font-popover-row',
  '.zrjd-paste-attr-row',
  '.zrjd-settings-skin-card',
  '.zrjd-anim-card-btn',
  '.zrjd-speed-chip',
  '.zrjd-kf-btn',
].join(', ');

let initialized = false;
let rangeSyncRaf: number | null = null;

function isPrismActive(): boolean {
  return typeof document !== 'undefined' && document.documentElement.dataset.skin === 'prism';
}

function prefersReducedMotion(): boolean {
  try {
    return (
      typeof window !== 'undefined' &&
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches
    );
  } catch {
    return false;
  }
}

function syncRangeProgress(input: HTMLInputElement): void {
  const min = Number.isFinite(Number(input.min)) && input.min !== '' ? Number(input.min) : 0;
  const max = Number.isFinite(Number(input.max)) && input.max !== '' ? Number(input.max) : 100;
  const val = Number.isFinite(Number(input.value)) ? Number(input.value) : min;
  const span = max - min;
  const pct = span > 0 ? Math.max(0, Math.min(100, ((val - min) / span) * 100)) : 0;
  input.style.setProperty('--zrjd-range-pct', `${pct.toFixed(2)}%`);
}

function syncAllRanges(): void {
  if (typeof document === 'undefined') return;
  const ranges = document.querySelectorAll<HTMLInputElement>('input[type="range"]');
  for (const r of ranges) {
    syncRangeProgress(r);
  }
}

function scheduleSyncAllRanges(): void {
  if (typeof window === 'undefined') return;
  if (rangeSyncRaf !== null) return;
  rangeSyncRaf = window.requestAnimationFrame(() => {
    rangeSyncRaf = null;
    syncAllRanges();
  });
}

function spawnRipple(host: HTMLElement, clientX: number, clientY: number): void {
  const cs = getComputedStyle(host);
  if (cs.overflow !== 'hidden' && cs.overflow !== 'clip') {
    return;
  }
  const rect = host.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) return;

  const x = Number.isFinite(clientX) && clientX !== 0 ? clientX - rect.left : rect.width / 2;
  const y = Number.isFinite(clientY) && clientY !== 0 ? clientY - rect.top : rect.height / 2;
  const dx = Math.max(x, rect.width - x);
  const dy = Math.max(y, rect.height - y);
  const size = Math.ceil(Math.hypot(dx, dy) * 2.05);

  const ripple = document.createElement('span');
  ripple.className = 'zrjd-prism-ripple';
  ripple.setAttribute('aria-hidden', 'true');
  ripple.style.setProperty('--rx', `${x}px`);
  ripple.style.setProperty('--ry', `${y}px`);
  ripple.style.setProperty('--rsize', `${size}px`);

  const cleanup = () => {
    ripple.remove();
  };
  ripple.addEventListener('animationend', cleanup, { once: true });
  window.setTimeout(cleanup, 550);

  host.appendChild(ripple);
}

/**
 * Lightweight interaction delegate for the Prism (FlClash / Material 3) theme:
 * - Pointer-origin ink ripples on interactive surfaces
 * - Live `--zrjd-range-pct` progress variable for filled range tracks
 */
export function initPrismMotion(): void {
  if (initialized || typeof document === 'undefined') return;
  initialized = true;

  const handlePointerDown = (event: PointerEvent) => {
    if (!isPrismActive() || event.button !== 0 || prefersReducedMotion()) return;
    const rawTarget = event.target;
    if (!(rawTarget instanceof Element)) return;
    if (rawTarget.closest('input, textarea, select')) return;

    const host = rawTarget.closest<HTMLElement>(RIPPLE_SELECTOR);
    if (!host) return;
    if (host.matches(':disabled') || host.getAttribute('aria-disabled') === 'true') return;

    spawnRipple(host, event.clientX, event.clientY);
  };

  const handleRangeInput = (event: Event) => {
    const target = event.target;
    if (target instanceof HTMLInputElement && target.type === 'range') {
      syncRangeProgress(target);
    }
  };

  document.addEventListener('pointerdown', handlePointerDown, { passive: true });
  document.addEventListener('input', handleRangeInput, { passive: true });
  document.addEventListener('change', handleRangeInput, { passive: true });
  document.addEventListener('pointerup', scheduleSyncAllRanges, { passive: true });
  document.addEventListener('click', scheduleSyncAllRanges, { passive: true });
  document.addEventListener('focusin', scheduleSyncAllRanges, { passive: true });

  const syncRangesInNode = (node: Node): void => {
    if (node instanceof HTMLInputElement && node.type === 'range') {
      syncRangeProgress(node);
      return;
    }
    if (!(node instanceof Element)) return;
    if (node.classList.contains('zrjd-sublist-row')) return;
    if (!node.querySelector('input[type="range"]')) return;
    const ranges = node.querySelectorAll<HTMLInputElement>('input[type="range"]');
    for (const r of ranges) {
      syncRangeProgress(r);
    }
  };

  const observer = new MutationObserver((mutations) => {
    for (const m of mutations) {
      if (m.type === 'attributes' && m.target === document.documentElement) {
        scheduleSyncAllRanges();
        return;
      }
      if (m.type === 'attributes' && m.target instanceof HTMLInputElement && m.target.type === 'range') {
        syncRangeProgress(m.target);
      } else if (m.type === 'childList' && m.addedNodes.length > 0) {
        for (const added of m.addedNodes) {
          syncRangesInNode(added);
        }
      }
    }
  });

  observer.observe(document.documentElement, {
    attributes: true,
    attributeFilter: ['data-skin', 'data-theme'],
  });
  if (document.body) {
    observer.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['value', 'min', 'max'],
    });
  }

  scheduleSyncAllRanges();
}
