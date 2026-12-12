import { useSyncExternalStore } from 'react';

export interface PlaybackActivityState {
  playing: boolean;
  scrubbing: boolean;
  zooming: boolean;
}

export const TIMELINE_RESUME_DELAY_MS = 120;
export const PROXY_RESUME_DELAY_MS = 600;

let state: PlaybackActivityState = {
  playing: false,
  scrubbing: false,
  zooming: false,
};

let timelineBusy = false;
let proxyBusy = false;

let timelineTimer: ReturnType<typeof setTimeout> | null = null;
let proxyTimer: ReturnType<typeof setTimeout> | null = null;

const timelineListeners = new Set<() => void>();
const proxyListeners = new Set<() => void>();

function emitTimeline(): void {
  for (const listener of timelineListeners) {
    listener();
  }
}

function emitProxy(): void {
  for (const listener of proxyListeners) {
    listener();
  }
}

function clearTimers(): void {
  if (timelineTimer !== null) {
    clearTimeout(timelineTimer);
    timelineTimer = null;
  }
  if (proxyTimer !== null) {
    clearTimeout(proxyTimer);
    proxyTimer = null;
  }
}

function isRawBusy(): boolean {
  return state.playing || state.scrubbing || state.zooming;
}

export function getPlaybackActivity(): Readonly<PlaybackActivityState> {
  return state;
}

export function isPlaybackBusy(): boolean {
  return timelineBusy;
}

export function isProxyPlaybackBusy(): boolean {
  return proxyBusy;
}

export function setPlaybackActivity(
  patch: Partial<PlaybackActivityState>,
  settleMs = TIMELINE_RESUME_DELAY_MS,
): void {
  const nextPlaying = patch.playing !== undefined ? Boolean(patch.playing) : state.playing;
  const nextScrubbing = patch.scrubbing !== undefined ? Boolean(patch.scrubbing) : state.scrubbing;
  const nextZooming = patch.zooming !== undefined ? Boolean(patch.zooming) : state.zooming;

  state = {
    playing: nextPlaying,
    scrubbing: nextScrubbing,
    zooming: nextZooming,
  };

  if (isRawBusy()) {
    clearTimers();
    const timelineChanged = !timelineBusy;
    const proxyChanged = !proxyBusy;
    timelineBusy = true;
    proxyBusy = true;
    if (timelineChanged) emitTimeline();
    if (proxyChanged) emitProxy();
    return;
  }

  // All activity flags are now false: schedule debounced resume notifications.
  if (timelineBusy) {
    if (timelineTimer !== null) clearTimeout(timelineTimer);
    if (settleMs <= 0) {
      timelineTimer = null;
      timelineBusy = false;
      emitTimeline();
    } else {
      timelineTimer = setTimeout(() => {
        timelineTimer = null;
        if (!isRawBusy() && timelineBusy) {
          timelineBusy = false;
          emitTimeline();
        }
      }, settleMs);
    }
  }

  if (proxyBusy) {
    if (proxyTimer !== null) clearTimeout(proxyTimer);
    const proxyDelay = Math.max(settleMs, PROXY_RESUME_DELAY_MS);
    if (proxyDelay <= 0) {
      proxyTimer = null;
      proxyBusy = false;
      emitProxy();
    } else {
      proxyTimer = setTimeout(() => {
        proxyTimer = null;
        if (!isRawBusy() && proxyBusy) {
          proxyBusy = false;
          emitProxy();
        }
      }, proxyDelay);
    }
  }
}

export const setPlaybackBusy = setPlaybackActivity;

export function subscribePlaybackActivity(cb: () => void): () => void {
  timelineListeners.add(cb);
  return () => {
    timelineListeners.delete(cb);
  };
}

export function subscribeProxyPlaybackActivity(cb: () => void): () => void {
  proxyListeners.add(cb);
  return () => {
    proxyListeners.delete(cb);
  };
}

export function usePlaybackBusy(): boolean {
  return useSyncExternalStore(subscribePlaybackActivity, isPlaybackBusy, isPlaybackBusy);
}

export function useProxyPlaybackBusy(): boolean {
  return useSyncExternalStore(
    subscribeProxyPlaybackActivity,
    isProxyPlaybackBusy,
    isProxyPlaybackBusy,
  );
}

export function resetPlaybackActivity(): void {
  clearTimers();
  state = { playing: false, scrubbing: false, zooming: false };
  const timelineChanged = timelineBusy;
  const proxyChanged = proxyBusy;
  timelineBusy = false;
  proxyBusy = false;
  if (timelineChanged) emitTimeline();
  if (proxyChanged) emitProxy();
}
