import { useEffect, type JSX } from 'react';
import { initGlassControls } from './glassControls';

export interface GlassOverlayHostProps {
  enabled: boolean;
  themeMode?: 'dark' | 'light';
}

export function GlassOverlayHost({
  enabled,
  themeMode,
}: GlassOverlayHostProps): JSX.Element | null {
  useEffect(() => {
    if (!enabled) return;
    return initGlassControls({ enabled: true, themeMode });
  }, [enabled, themeMode]);

  return null;
}
