import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';

export interface SegmentedTabsContainerProps extends React.HTMLAttributes<HTMLDivElement> {
  /** Key of the currently selected tab so the indicator re-measures when selection changes */
  activeKey: string;
  children: React.ReactNode;
}

/**
 * Wraps any tab strip / segmented bar (e.g. `.zrjd-library-rail`, `.zrjd-insp-tabs`, `.zrjd-insp-segmented`)
 * and renders a smooth spring-sliding pill `.zrjd-seg-indicator` behind the active button across all theme families.
 */
export const SegmentedTabsContainer: React.FC<SegmentedTabsContainerProps> = ({
  activeKey,
  className = '',
  children,
  ...rest
}) => {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const [rect, setRect] = useState<{ left: number; top: number; width: number; height: number } | null>(null);
  const [isMoving, setIsMoving] = useState(false);
  const hasMountedRef = useRef(false);
  const prevActiveKeyRef = useRef<string>(activeKey);
  const moveTimerRef = useRef<number | null>(null);

  const measure = useCallback(() => {
    const el = containerRef.current;
    if (!el) return;
    const activeEl = el.querySelector<HTMLElement>(
      '[aria-selected="true"], [aria-pressed="true"], [aria-checked="true"], .active, .is-active',
    );
    if (!activeEl) {
      setRect((prev) => (prev === null ? prev : null));
      return;
    }
    const next = {
      left: activeEl.offsetLeft,
      top: activeEl.offsetTop,
      width: activeEl.offsetWidth,
      height: activeEl.offsetHeight,
    };
    setRect((prev) =>
      prev &&
      prev.left === next.left &&
      prev.top === next.top &&
      prev.width === next.width &&
      prev.height === next.height
        ? prev
        : next,
    );
  }, []);

  useLayoutEffect(() => {
    measure();
    if (!hasMountedRef.current) {
      const raf = requestAnimationFrame(() => {
        hasMountedRef.current = true;
      });
      return () => cancelAnimationFrame(raf);
    }
  }, [activeKey, measure]);

  useEffect(() => {
    if (activeKey === prevActiveKeyRef.current) return;
    prevActiveKeyRef.current = activeKey;
    if (!hasMountedRef.current) return;
    setIsMoving(true);
    if (moveTimerRef.current !== null) {
      window.clearTimeout(moveTimerRef.current);
    }
    moveTimerRef.current = window.setTimeout(() => {
      setIsMoving(false);
      moveTimerRef.current = null;
    }, 300);
  }, [activeKey]);

  useEffect(() => {
    return () => {
      if (moveTimerRef.current !== null) {
        window.clearTimeout(moveTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => measure());
    ro.observe(el);
    window.addEventListener('resize', measure, { passive: true });
    return () => {
      ro.disconnect();
      window.removeEventListener('resize', measure);
    };
  }, [measure]);

  return (
    <div
      ref={containerRef}
      className={`zrjd-seg-tabs-container ${rect ? 'has-indicator' : ''} ${isMoving ? 'is-moving' : ''} ${className}`.trim()}
      {...rest}
    >
      {rect && (
        <span
          className={`zrjd-seg-indicator${isMoving ? ' is-moving' : ''}`}
          aria-hidden="true"
          style={{
            width: `${rect.width}px`,
            height: `${rect.height}px`,
            transform: `translate3d(${rect.left}px, ${rect.top}px, 0)`,
            transition: hasMountedRef.current ? undefined : 'none',
          }}
        />
      )}
      {children}
    </div>
  );
};

export interface SlideTabPanelProps {
  /** Active tab identifier */
  tabKey: string;
  /** Ordered list of tab keys used to determine slide direction (left vs right) */
  tabOrder: readonly string[];
  className?: string;
  style?: React.CSSProperties;
  children: React.ReactNode;
}

/**
 * Directional horizontal slide+fade transition container synced with tab order.
 */
export const SlideTabPanel: React.FC<SlideTabPanelProps> = ({
  tabKey,
  tabOrder,
  className = '',
  style,
  children,
}) => {
  const prevIndexRef = useRef<number>(tabOrder.indexOf(tabKey));
  const lastTabKeyRef = useRef<string>(tabKey);
  const dirRef = useRef<'dir-forward' | 'dir-backward' | ''>('');

  if (lastTabKeyRef.current !== tabKey) {
    const nextIdx = tabOrder.indexOf(tabKey);
    const prevIdx = prevIndexRef.current;
    if (prevIdx >= 0 && nextIdx >= 0 && nextIdx !== prevIdx) {
      dirRef.current = nextIdx > prevIdx ? 'dir-forward' : 'dir-backward';
    } else {
      dirRef.current = '';
    }
    prevIndexRef.current = nextIdx;
    lastTabKeyRef.current = tabKey;
  }

  return (
    <div key={tabKey} className={`zrjd-slide-tab-panel ${dirRef.current} ${className}`.trim()} style={style}>
      {children}
    </div>
  );
};
