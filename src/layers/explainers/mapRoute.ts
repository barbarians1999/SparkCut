// Direct Canvas2D renderer for zuoren-explainer-map-route

import type { PlannedLayer } from '../../core/contracts';
import {
  drawStyledText,
  setCanvasFont,
  type Canvas2DContextLike,
} from '../canvasBackend';
import type { FontRegistry } from '../FontRegistry';
import {
  clamp,
  clamp01,
  cubicOut,
  drawExplainerCardChrome,
  easeInOut,
  explainerTiming,
  getExplainerPreset,
  hexToRgba,
  pickThemeColor,
  resolveExplainerCardChrome,
  resolveExplainerFont,
  withDesignSpace,
} from './theme';

interface Waypoint {
  label: string;
  x: number;
  y: number;
}

interface Pt2 {
  x: number;
  y: number;
}

const MAX_MAP_IMAGE_CACHE_ENTRIES = 64;
const mapImageCache = new Map<string, HTMLImageElement>();

function getCachedMapImage(key: string): HTMLImageElement | undefined {
  const hit = mapImageCache.get(key);
  if (!hit) return undefined;
  mapImageCache.delete(key);
  mapImageCache.set(key, hit);
  return hit;
}

function setCachedMapImage(key: string, img: HTMLImageElement): void {
  if (mapImageCache.has(key)) {
    mapImageCache.delete(key);
  } else if (mapImageCache.size >= MAX_MAP_IMAGE_CACHE_ENTRIES) {
    const oldest = mapImageCache.keys().next().value;
    if (oldest !== undefined) mapImageCache.delete(oldest);
  }
  mapImageCache.set(key, img);
}

function buildSpline(pts: readonly Waypoint[], curveStyle: 'smooth' | 'straight') {
  const dense: Pt2[] = [];
  const wpSampleIdx: number[] = [];
  if (pts.length < 2) {
    return { dense, wpSampleIdx, cumLen: [0], totalLen: 1 };
  }

  dense.push({ x: pts[0]!.x, y: pts[0]!.y });
  wpSampleIdx.push(0);

  if (curveStyle === 'straight') {
    for (let i = 1; i < pts.length; i += 1) {
      const a = pts[i - 1]!;
      const b = pts[i]!;
      for (let s = 1; s <= 16; s += 1) {
        const t = s / 16;
        dense.push({ x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t });
      }
      wpSampleIdx.push(dense.length - 1);
    }
  } else {
    for (let i = 0; i < pts.length - 1; i += 1) {
      const p0 = pts[Math.max(0, i - 1)]!;
      const p1 = pts[i]!;
      const p2 = pts[i + 1]!;
      const p3 = pts[Math.min(pts.length - 1, i + 2)]!;
      const c1x = p1.x + (p2.x - p0.x) / 6;
      const c1y = p1.y + (p2.y - p0.y) / 6;
      const c2x = p2.x - (p3.x - p1.x) / 6;
      const c2y = p2.y - (p3.y - p1.y) / 6;
      for (let s = 1; s <= 24; s += 1) {
        const t = s / 24;
        const u = 1 - t;
        dense.push({
          x: u * u * u * p1.x + 3 * u * u * t * c1x + 3 * u * t * t * c2x + t * t * t * p2.x,
          y: u * u * u * p1.y + 3 * u * u * t * c1y + 3 * u * t * t * c2y + t * t * t * p2.y,
        });
      }
      wpSampleIdx.push(dense.length - 1);
    }
  }

  const cumLen = [0];
  let totalLen = 0;
  for (let i = 1; i < dense.length; i += 1) {
    totalLen += Math.hypot(dense[i]!.x - dense[i - 1]!.x, dense[i]!.y - dense[i - 1]!.y);
    cumLen.push(totalLen);
  }
  return { dense, wpSampleIdx, cumLen, totalLen: Math.max(1, totalLen) };
}

function sampleSplineAt(geom: ReturnType<typeof buildSpline>, progress: number) {
  const target = clamp01(progress) * geom.totalLen;
  const { dense, cumLen } = geom;
  if (!dense.length) return { x: 0, y: 0, angleDeg: 0 };
  let idx = 1;
  while (idx < cumLen.length - 1 && cumLen[idx]! < target) idx += 1;
  const prevL = cumLen[idx - 1] ?? 0;
  const nextL = cumLen[idx] ?? geom.totalLen;
  const localT = clamp01((target - prevL) / Math.max(1e-4, nextL - prevL));
  const a = dense[idx - 1] ?? dense[0]!;
  const b = dense[idx] ?? a;
  return {
    x: a.x + (b.x - a.x) * localT,
    y: a.y + (b.y - a.y) * localT,
    angleDeg: (Math.atan2(b.y - a.y, b.x - a.x) * 180) / Math.PI,
  };
}

function strokePartialSpline(
  ctx: Canvas2DContextLike,
  geom: ReturnType<typeof buildSpline>,
  progress: number,
): void {
  const p = clamp01(progress);
  if (p <= 0.001 || geom.dense.length < 2) return;
  const target = p * geom.totalLen;
  ctx.beginPath();
  ctx.moveTo(geom.dense[0]!.x, geom.dense[0]!.y);
  for (let i = 1; i < geom.dense.length; i += 1) {
    const l = geom.cumLen[i]!;
    if (l <= target) {
      ctx.lineTo(geom.dense[i]!.x, geom.dense[i]!.y);
    } else {
      const prevL = geom.cumLen[i - 1] ?? 0;
      const frac = clamp01((target - prevL) / Math.max(1e-4, l - prevL));
      const a = geom.dense[i - 1]!;
      const b = geom.dense[i]!;
      ctx.lineTo(a.x + (b.x - a.x) * frac, a.y + (b.y - a.y) * frac);
      break;
    }
  }
  ctx.stroke();
}

export async function renderMapRouteToContext(
  ctx: Canvas2DContextLike,
  layer: PlannedLayer,
  width: number,
  height: number,
  fpsInput: number,
  fonts?: FontRegistry,
): Promise<void> {
  const p = layer.props ?? {};
  const { f, fps, dur, dw, dh } = explainerTiming(layer, fpsInput, 240);

  const mapImageSrc = String(p.mapImageSrc || '').trim();
  const defaultMapBgOpacity = mapImageSrc ? 100 : 0;
  const rawMapBgOp =
    p.mapBgOpacity !== undefined && p.mapBgOpacity !== ''
      ? Number(p.mapBgOpacity)
      : defaultMapBgOpacity;
  const mapBgAlpha = clamp01(
    (Number.isFinite(rawMapBgOp) ? rawMapBgOp : defaultMapBgOpacity) / 100,
  );

  let loadedBgImg: HTMLImageElement | null = null;
  if (mapImageSrc && mapBgAlpha > 0 && typeof Image !== 'undefined' && ctx.drawImage) {
    loadedBgImg = getCachedMapImage(mapImageSrc) ?? null;
    if (!loadedBgImg) {
      loadedBgImg = new Image();
      loadedBgImg.crossOrigin = 'anonymous';
      await new Promise<void>((resolve) => {
        loadedBgImg!.onload = () => resolve();
        loadedBgImg!.onerror = () => resolve();
        loadedBgImg!.src = mapImageSrc;
      });
      if (loadedBgImg.complete && loadedBgImg.naturalWidth > 0) {
        setCachedMapImage(mapImageSrc, loadedBgImg);
      }
    }
  }

  withDesignSpace(ctx, width, height, dw, dh, () => {
    const resolvedFont = resolveExplainerFont(p, 'Noto Sans SC', fonts);
    const themeKey = String(p.themePreset || 'warm-paper');
    const visualStyle = String(p.visualStyle || 'classic');
    const activePreset = getExplainerPreset(themeKey);
    const cardBg = pickThemeColor(themeKey, p.cardBgColor, '#f4ecda', activePreset.cardBg);
    const inkColor = pickThemeColor(themeKey, p.inkColor, '#1c1816', activePreset.ink);
    const accentColor = pickThemeColor(themeKey, p.accentColor, '#a62121', activePreset.accent);
    const mutedInk = activePreset.mutedInk;
    const fontScale = clamp(Number(p.fontScale ?? 1) || 1, 0.7, 1.8);
    const fs = (base: number) => Math.round(base * fontScale);

    const enterP = cubicOut(f / 10);
    const exitP = f > dur - 10 ? clamp01((dur - f) / 10) : 1;
    const alpha = enterP * exitP;
    if (alpha <= 0.002) return;

    const showGrid = p.showGridOverlay !== undefined ? Boolean(p.showGridOverlay) : !mapImageSrc;
    const curveStyle: 'smooth' | 'straight' =
      String(p.curveStyle || 'smooth') === 'straight' ? 'straight' : 'smooth';
    const strokeW = clamp(Number(p.strokeWidth ?? 5) || 5, 2, 14);
    const showHeadGlow = p.showHeadGlow !== false;
    const showWaypoints = p.showWaypoints !== false;
    const title = String(p.title ?? '重点路线与区域示意图').trim();
    const subtitle = String(p.subtitle || '').trim();

    const defaultRoutes = `北京(56,42) -> 沈阳(72,30) -> 鞍山(74,35) -> 长春(78,22) | 0.4 | 1.8 | ${accentColor} | solid\n西安(44,58) -> 武汉(58,64) -> 株洲(57,74) | 1.1 | 1.6 | ${activePreset.secondary || '#3d5a73'} | dashed`;
    const rawRoutes = String(p.routesText ?? defaultRoutes)
      .split(/\n/)
      .map((l) => l.trim())
      .filter(Boolean);

    const parseWaypoint = (token: string): Waypoint | null => {
      const m = /^(.*?)\(\s*([-\d.]+)\s*[,，]\s*([-\d.]+)\s*\)$/.exec(token.trim());
      if (!m) return null;
      const xPct = Number(m[2]);
      const yPct = Number(m[3]);
      if (!Number.isFinite(xPct) || !Number.isFinite(yPct)) return null;
      return {
        label: m[1]!.trim(),
        x: (clamp(xPct, 0, 100) * dw) / 100,
        y: (clamp(yPct, 0, 100) * dh) / 100,
      };
    };

    const routes = rawRoutes
      .map((line, rIdx) => {
        const parts = line.split('|').map((s) => s.trim());
        const wpRaw = (parts[0] || '')
          .split(/->|→/)
          .map(parseWaypoint)
          .filter((w): w is Waypoint => w !== null);
        const startSec =
          parts[1] !== undefined && parts[1] !== '' && Number.isFinite(Number(parts[1]))
            ? Math.max(0, Number(parts[1]))
            : rIdx * 0.6;
        const durSec =
          parts[2] !== undefined && parts[2] !== '' && Number.isFinite(Number(parts[2]))
            ? Math.max(0.1, Number(parts[2]))
            : 1.5;
        const color =
          parts[3] && /^#/.test(parts[3])
            ? parts[3]
            : rIdx === 0
              ? accentColor
              : activePreset.secondary || '#3d5a73';
        const styleKind = String(parts[4] || 'solid').toLowerCase() === 'dashed' ? 'dashed' : 'solid';
        const geom = buildSpline(wpRaw, curveStyle);
        const startF = startSec * fps;
        const spanF = Math.max(3, durSec * fps);
        const rawP = clamp01((f - startF) / spanF);
        const drawP = easeInOut(rawP);
        return { rIdx, waypoints: wpRaw, color, styleKind, geom, rawP, drawP };
      })
      .filter((r) => r.waypoints.length >= 2);

    const defaultZones = `东北工业走廊(75,30,11,10) | 1.8 | ${accentColor}`;
    const rawZones = String(p.zonesText ?? defaultZones)
      .split(/\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    const zones = rawZones
      .map((line, zIdx) => {
        const parts = line.split('|').map((s) => s.trim());
        const m = /^(.*?)\(\s*([-\d.]+)\s*[,，]\s*([-\d.]+)\s*[,，]\s*([-\d.]+)(?:\s*[,，]\s*([-\d.]+))?\s*\)$/.exec(
          parts[0] || '',
        );
        if (!m) return null;
        const cx = (clamp(Number(m[2]), 0, 100) * dw) / 100;
        const cy = (clamp(Number(m[3]), 0, 100) * dh) / 100;
        const rx = Math.max(20, (Number(m[4]) * dw) / 100);
        const ry = m[5] !== undefined ? Math.max(20, (Number(m[5]) * dh) / 100) : rx;
        const startSec =
          parts[1] !== undefined && parts[1] !== '' && Number.isFinite(Number(parts[1]))
            ? Math.max(0, Number(parts[1]))
            : 1.4 + zIdx * 0.4;
        const color = parts[2] && /^#/.test(parts[2]) ? parts[2] : accentColor;
        const zp = cubicOut((f - startSec * fps) / Math.max(4, 0.45 * fps));
        return { zIdx, label: m[1]!.trim(), cx, cy, rx, ry, color, zp };
      })
      .filter((z): z is NonNullable<typeof z> => z !== null);

    ctx.save();
    ctx.globalAlpha *= alpha;

    // 1. Optional background map image
    if (loadedBgImg && loadedBgImg.complete && loadedBgImg.naturalWidth > 0 && ctx.drawImage) {
      ctx.save();
      ctx.globalAlpha *= mapBgAlpha;
      const scale = Math.max(dw / loadedBgImg.naturalWidth, dh / loadedBgImg.naturalHeight);
      const iw = loadedBgImg.naturalWidth * scale;
      const ih = loadedBgImg.naturalHeight * scale;
      ctx.drawImage(loadedBgImg, (dw - iw) / 2, (dh - ih) / 2, iw, ih);
      ctx.restore();
    }

    // 2. Grid + Compass rose
    if (showGrid) {
      ctx.save();
      ctx.globalAlpha *= 0.22;
      ctx.strokeStyle = mutedInk;
      ctx.lineWidth = 1;
      ctx.setLineDash([6, 8]);
      for (let gx = 1; gx <= 9; gx += 1) {
        const x = (gx * dw) / 10;
        ctx.beginPath();
        ctx.moveTo(x, 0);
        ctx.lineTo(x, dh);
        ctx.stroke();
      }
      for (let gy = 1; gy <= 5; gy += 1) {
        const y = (gy * dh) / 6;
        ctx.beginPath();
        ctx.moveTo(0, y);
        ctx.lineTo(dw, y);
        ctx.stroke();
      }
      ctx.setLineDash([]);

      // Compass rose
      ctx.globalAlpha *= 0.85 / 0.22;
      ctx.save();
      ctx.globalAlpha *= 0.22 * 0.85;
      ctx.translate(dw - 100, dh - 120);
      ctx.strokeStyle = inkColor;
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.arc(0, 0, 34, 0, Math.PI * 2);
      ctx.stroke();

      ctx.fillStyle = accentColor;
      ctx.beginPath();
      ctx.moveTo(0, -28);
      ctx.lineTo(8, 4);
      ctx.lineTo(0, -2);
      ctx.lineTo(-8, 4);
      ctx.closePath();
      ctx.fill();

      ctx.save();
      ctx.globalAlpha *= 0.5;
      ctx.fillStyle = mutedInk;
      ctx.beginPath();
      ctx.moveTo(0, 28);
      ctx.lineTo(8, -4);
      ctx.lineTo(0, 2);
      ctx.lineTo(-8, -4);
      ctx.closePath();
      ctx.fill();
      ctx.restore();

      setCanvasFont(ctx, { fontWeight: 800, fontSize: 14, fontFamily: resolvedFont });
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      drawStyledText(ctx, 'N', 0, -44, { fillColor: inkColor });
      ctx.restore();
      ctx.restore();
    }

    // 3. Highlight Zones
    for (const z of zones) {
      if (z.zp <= 0.01) continue;
      ctx.save();
      ctx.globalAlpha *= z.zp;
      const rx = z.rx * (0.85 + 0.15 * z.zp);
      const ry = z.ry * (0.85 + 0.15 * z.zp);
      ctx.fillStyle = hexToRgba(z.color, 0.14);
      ctx.strokeStyle = z.color;
      ctx.lineWidth = 2.5;
      ctx.setLineDash([10, 6]);
      ctx.beginPath();
      ctx.ellipse(z.cx, z.cy, rx, ry, 0, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
      ctx.setLineDash([]);

      if (z.label) {
        setCanvasFont(ctx, { fontWeight: 800, fontSize: fs(22), fontFamily: resolvedFont });
        ctx.textAlign = 'center';
        ctx.textBaseline = 'bottom';
        drawStyledText(ctx, z.label, z.cx, z.cy - z.ry - 14, {
          fillColor: z.color,
          strokeColor: cardBg,
          strokeWidth: 2.5,
        });
      }
      ctx.restore();
    }

    // 4. Routes + Waypoints + Head Arrow
    for (const r of routes) {
      if (r.rawP <= 0.002) continue;
      const head = sampleSplineAt(r.geom, r.drawP);
      const headVisible = r.drawP > 0.02;
      const arrowSize = Math.max(12, strokeW * 2.8);

      // Soft halo path
      ctx.save();
      ctx.strokeStyle = hexToRgba(r.color, 0.22);
      ctx.lineWidth = strokeW + 8;
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
      strokePartialSpline(ctx, r.geom, r.drawP);
      ctx.restore();

      // Main route path
      ctx.save();
      ctx.strokeStyle = r.color;
      ctx.lineWidth = strokeW;
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
      if (r.styleKind === 'dashed') ctx.setLineDash([strokeW * 3, strokeW * 2]);
      strokePartialSpline(ctx, r.geom, r.drawP);
      ctx.restore();

      // Waypoints
      if (showWaypoints) {
        for (let wi = 0; wi < r.waypoints.length; wi += 1) {
          const wp = r.waypoints[wi]!;
          const sIdx = r.geom.wpSampleIdx[wi] ?? 0;
          const arrivalFrac = (r.geom.cumLen[sIdx] ?? 0) / r.geom.totalLen;
          const wpP = cubicOut((r.drawP - arrivalFrac * 0.92) / 0.1);
          if (wpP <= 0.01) continue;
          const isEnd = wi === 0 || wi === r.waypoints.length - 1;
          const rad = (isEnd ? 8.5 : 6) * wpP;

          ctx.save();
          ctx.globalAlpha *= wpP;
          ctx.save();
          ctx.globalAlpha *= 0.92;
          ctx.fillStyle = cardBg;
          ctx.beginPath();
          ctx.arc(wp.x, wp.y, rad + 4, 0, Math.PI * 2);
          ctx.fill();
          ctx.restore();

          ctx.fillStyle = isEnd ? r.color : cardBg;
          ctx.strokeStyle = r.color;
          ctx.lineWidth = 3;
          ctx.beginPath();
          ctx.arc(wp.x, wp.y, rad, 0, Math.PI * 2);
          ctx.fill();
          ctx.stroke();

          if (wp.label) {
            setCanvasFont(ctx, {
              fontWeight: isEnd ? 800 : 700,
              fontSize: fs(isEnd ? 24 : 20),
              fontFamily: resolvedFont,
            });
            ctx.textAlign = 'center';
            ctx.textBaseline = 'bottom';
            drawStyledText(ctx, wp.label, wp.x, wp.y - rad - 12, {
              fillColor: inkColor,
              strokeColor: cardBg,
              strokeWidth: 3,
            });
          }
          ctx.restore();
        }
      }

      // Moving head glow & arrowhead
      if (headVisible) {
        ctx.save();
        ctx.translate(head.x, head.y);
        ctx.rotate((head.angleDeg * Math.PI) / 180);
        if (showHeadGlow && r.drawP < 0.995) {
          ctx.fillStyle = hexToRgba(r.color, 0.25);
          ctx.beginPath();
          ctx.arc(0, 0, strokeW * 3.4, 0, Math.PI * 2);
          ctx.fill();

          ctx.fillStyle = '#ffffff';
          ctx.strokeStyle = r.color;
          ctx.lineWidth = 2.5;
          ctx.beginPath();
          ctx.arc(0, 0, strokeW * 1.5, 0, Math.PI * 2);
          ctx.fill();
          ctx.stroke();
        }
        ctx.fillStyle = r.color;
        ctx.beginPath();
        ctx.moveTo(arrowSize * 0.65, 0);
        ctx.lineTo(-arrowSize * 0.55, -arrowSize * 0.48);
        ctx.lineTo(-arrowSize * 0.28, 0);
        ctx.lineTo(-arrowSize * 0.55, arrowSize * 0.48);
        ctx.closePath();
        ctx.fill();
        ctx.restore();
      }
    }

    // 5. Title / Subtitle badge
    if (title) {
      const headerChrome = resolveExplainerCardChrome(
        visualStyle,
        activePreset,
        cardBg,
        inkColor,
        accentColor,
        0.92,
        {
          radius: 12,
          padX: Math.round(24 * fontScale),
          padY: Math.round(14 * fontScale),
          padPlainX: 18,
          padPlainY: 10,
          topBarW: 5,
          classicAccentSide: 'left',
        },
      );
      setCanvasFont(ctx, { fontWeight: 800, fontSize: fs(30), fontFamily: resolvedFont });
      const titleW = ctx.measureText(title).width;
      setCanvasFont(ctx, { fontWeight: 600, fontSize: fs(19), fontFamily: resolvedFont });
      const subW = subtitle ? ctx.measureText(subtitle).width : 0;
      const boxW = Math.min(
        780,
        Math.max(titleW, subW) + headerChrome.padX * 2 + headerChrome.leftBarWidth,
      );
      const boxH =
        headerChrome.padY * 2 +
        fs(30) * 1.25 +
        (subtitle ? 4 + fs(19) * 1.25 : 0);

      drawExplainerCardChrome(ctx, 56, 44, boxW, boxH, headerChrome);
      const textX = 56 + headerChrome.padX + headerChrome.leftBarWidth;
      let ty = 44 + headerChrome.padY;
      ctx.textAlign = 'left';
      ctx.textBaseline = 'middle';
      setCanvasFont(ctx, { fontWeight: 800, fontSize: fs(30), fontFamily: resolvedFont });
      drawStyledText(ctx, title, textX, ty + (fs(30) * 1.25) / 2, { fillColor: inkColor });
      if (subtitle) {
        ty += fs(30) * 1.25 + 4;
        setCanvasFont(ctx, { fontWeight: 600, fontSize: fs(19), fontFamily: resolvedFont });
        drawStyledText(ctx, subtitle, textX, ty + (fs(19) * 1.25) / 2, { fillColor: mutedInk });
      }
    }

    ctx.restore();
  });
}
