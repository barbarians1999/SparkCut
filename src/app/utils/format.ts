export function formatTimecode(frame: number, fps: number): string {
  const safeFps = fps > 0 && Number.isFinite(fps) ? Math.round(fps) : 30;
  const totalFrames = Math.max(0, Math.round(frame));
  const ff = totalFrames % safeFps;
  const totalSec = Math.floor(totalFrames / safeFps);
  const ss = totalSec % 60;
  const mm = Math.floor(totalSec / 60) % 60;
  const hh = Math.floor(totalSec / 3600);
  const pad2 = (n: number) => String(n).padStart(2, '0');
  return `${pad2(hh)}:${pad2(mm)}:${pad2(ss)}:${pad2(ff)}`;
}

export function formatShortTime(seconds: number): string {
  const s = Math.max(0, seconds);
  const mm = Math.floor(s / 60);
  const rem = s - mm * 60;
  return `${String(mm).padStart(2, '0')}:${rem.toFixed(1).padStart(4, '0')}`;
}

export function formatBytes(bytes?: number): string {
  if (!bytes || !Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

export function formatAspectLabel(w: number, h: number): string {
  if (w === 1920 && h === 1080) return '16:9';
  if (w === 1080 && h === 1920) return '9:16';
  if (w === 1080 && h === 1080) return '1:1';
  if (w === 1440 && h === 1080) return '4:3';
  if (w === 1080 && h === 1440) return '3:4';
  return `${w}×${h}`;
}
