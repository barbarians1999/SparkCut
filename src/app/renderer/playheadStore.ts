import { useCallback, useRef, useSyncExternalStore } from 'react';

let playheadFrame = 0;
let hoverPlayheadFrame: number | null = null;

const playheadListeners = new Set<() => void>();
const hoverPlayheadListeners = new Set<() => void>();

function normalizeFrame(frame: number): number {
  if (!Number.isFinite(frame)) return 0;
  return Math.max(0, Math.round(frame));
}

function emitPlayhead(): void {
  for (const listener of playheadListeners) {
    listener();
  }
}

function emitHoverPlayhead(): void {
  for (const listener of hoverPlayheadListeners) {
    listener();
  }
}

export function getPlayheadFrame(): number {
  return playheadFrame;
}

export function getHoverPlayheadFrame(): number | null {
  return hoverPlayheadFrame;
}

export function getEffectivePreviewFrame(isPlaying: boolean): number {
  return hoverPlayheadFrame !== null && !isPlaying ? hoverPlayheadFrame : playheadFrame;
}

export function setPlayheadFrame(frame: number): void {
  const next = normalizeFrame(frame);
  if (next === playheadFrame) return;
  playheadFrame = next;
  emitPlayhead();
}

export function setHoverPlayheadFrame(frame: number | null): void {
  const next = frame === null ? null : Number.isFinite(frame) ? normalizeFrame(frame) : null;
  if (next === hoverPlayheadFrame) return;
  hoverPlayheadFrame = next;
  emitHoverPlayhead();
}

export function resetPlayheadStore(frame = 0): void {
  const nextFrame = normalizeFrame(frame);
  const playheadChanged = nextFrame !== playheadFrame;
  const hoverChanged = hoverPlayheadFrame !== null;
  playheadFrame = nextFrame;
  hoverPlayheadFrame = null;
  if (playheadChanged) emitPlayhead();
  if (hoverChanged) emitHoverPlayhead();
}

export function subscribePlayhead(cb: () => void): () => void {
  playheadListeners.add(cb);
  return () => {
    playheadListeners.delete(cb);
  };
}

export function subscribeHoverPlayhead(cb: () => void): () => void {
  hoverPlayheadListeners.add(cb);
  return () => {
    hoverPlayheadListeners.delete(cb);
  };
}

function subscribeEffectivePreview(cb: () => void): () => void {
  const unsubPlayhead = subscribePlayhead(cb);
  const unsubHover = subscribeHoverPlayhead(cb);
  return () => {
    unsubPlayhead();
    unsubHover();
  };
}

export function usePlayheadFrame(): number {
  return useSyncExternalStore(subscribePlayhead, getPlayheadFrame, getPlayheadFrame);
}

export function useHoverPlayheadFrame(): number | null {
  return useSyncExternalStore(
    subscribeHoverPlayhead,
    getHoverPlayheadFrame,
    getHoverPlayheadFrame,
  );
}

export function useEffectivePreviewFrame(isPlaying: boolean): number {
  const getSnapshot = useCallback(
    () => getEffectivePreviewFrame(isPlaying),
    [isPlaying],
  );
  return useSyncExternalStore(subscribeEffectivePreview, getSnapshot, getSnapshot);
}

/**
 * Subscribes to playhead updates and only triggers a React re-render when the
 * derived `selector(frame)` result changes according to `isEqual` (defaults to `Object.is`).
 */
export function usePlayheadSelector<T>(
  selector: (frame: number) => T,
  isEqual: (a: T, b: T) => boolean = Object.is,
): T {
  const selectorRef = useRef(selector);
  selectorRef.current = selector;
  const isEqualRef = useRef(isEqual);
  isEqualRef.current = isEqual;
  const cacheRef = useRef<{ hasValue: boolean; value: T }>({
    hasValue: false,
    value: undefined as T,
  });

  const getSnapshot = useCallback((): T => {
    const next = selectorRef.current(getPlayheadFrame());
    if (cacheRef.current.hasValue && isEqualRef.current(cacheRef.current.value, next)) {
      return cacheRef.current.value;
    }
    cacheRef.current = { hasValue: true, value: next };
    return next;
  }, []);

  return useSyncExternalStore(subscribePlayhead, getSnapshot, getSnapshot);
}
