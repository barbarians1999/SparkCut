// Shared 2.5D projective transform + fit placement math for GPU (WebGL2) and CPU fallback.
// Matches CSS 3D transform order from 0.7.x CameraRiggedSurface + ClipWrapper + ZoomEffect.

import type { CameraRigSurfaceSpec, PlannedLayer, ResolvedTransform } from '../core/contracts';
import type { AspectFit } from '../core/types';

export interface PlacedRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** Compute contain/cover rectangle inside canvas of size (canvasW, canvasH). */
export function computeFitRect(
  canvasW: number,
  canvasH: number,
  srcW: number,
  srcH: number,
  fit: AspectFit,
  overscan = 1,
): PlacedRect {
  const cw = Math.max(1, canvasW);
  const ch = Math.max(1, canvasH);
  const sw = Math.max(1, srcW);
  const sh = Math.max(1, srcH);
  const scale =
    (fit === 'cover' ? Math.max(cw / sw, ch / sh) : Math.min(cw / sw, ch / sh)) * overscan;
  const width = sw * scale;
  const height = sh * scale;
  return {
    x: (cw - width) / 2,
    y: (ch - height) / 2,
    width,
    height,
  };
}

// Column-major 4x4 matrix helpers (matching WebGL uniformMatrix4fv column-major layout)
export type Mat4 = Float32Array; // length 16

export function mat4Identity(): Mat4 {
  const m = new Float32Array(16);
  m[0] = 1;
  m[5] = 1;
  m[10] = 1;
  m[15] = 1;
  return m;
}

/** Multiply column-major 4x4 matrices: out = A * B. */
export function mat4Mul(a: Mat4, b: Mat4): Mat4 {
  const out = new Float32Array(16);
  for (let col = 0; col < 4; col += 1) {
    const b0 = b[col * 4]!;
    const b1 = b[col * 4 + 1]!;
    const b2 = b[col * 4 + 2]!;
    const b3 = b[col * 4 + 3]!;
    out[col * 4] = a[0]! * b0 + a[4]! * b1 + a[8]! * b2 + a[12]! * b3;
    out[col * 4 + 1] = a[1]! * b0 + a[5]! * b1 + a[9]! * b2 + a[13]! * b3;
    out[col * 4 + 2] = a[2]! * b0 + a[6]! * b1 + a[10]! * b2 + a[14]! * b3;
    out[col * 4 + 3] = a[3]! * b0 + a[7]! * b1 + a[11]! * b2 + a[15]! * b3;
  }
  return out;
}

function mat4Translate(tx: number, ty: number, tz = 0): Mat4 {
  const m = mat4Identity();
  m[12] = tx;
  m[13] = ty;
  m[14] = tz;
  return m;
}

function mat4Scale(sx: number, sy: number, sz = 1): Mat4 {
  const m = mat4Identity();
  m[0] = sx;
  m[5] = sy;
  m[10] = sz;
  return m;
}

function mat4RotateZ(deg: number): Mat4 {
  const rad = (deg * Math.PI) / 180;
  const c = Math.cos(rad);
  const s = Math.sin(rad);
  const m = mat4Identity();
  m[0] = c;
  m[1] = s;
  m[4] = -s;
  m[5] = c;
  return m;
}

function mat4RotateX(deg: number): Mat4 {
  const rad = (deg * Math.PI) / 180;
  const c = Math.cos(rad);
  const s = Math.sin(rad);
  const m = mat4Identity();
  m[5] = c;
  m[6] = s;
  m[9] = -s;
  m[10] = c;
  return m;
}

function mat4RotateY(deg: number): Mat4 {
  const rad = (deg * Math.PI) / 180;
  const c = Math.cos(rad);
  const s = Math.sin(rad);
  const m = mat4Identity();
  m[0] = c;
  m[2] = -s;
  m[8] = s;
  m[10] = c;
  return m;
}

function mat4Skew(skewXDeg: number, skewYDeg: number): Mat4 {
  const m = mat4Identity();
  m[4] = Math.tan((skewXDeg * Math.PI) / 180);
  m[1] = Math.tan((skewYDeg * Math.PI) / 180);
  return m;
}

/** CSS perspective(d): maps z -> w = 1 - z / d. */
function mat4Perspective(d: number): Mat4 {
  const m = mat4Identity();
  if (Number.isFinite(d) && d > 1) {
    m[11] = -1 / d;
  }
  return m;
}

function applySurfaceMatrix(
  m: Mat4,
  s: Pick<
    CameraRigSurfaceSpec,
    'x' | 'y' | 'rotation' | 'scaleX' | 'scaleY' | 'perspective' | 'rotateX' | 'rotateY' | 'skewX' | 'skewY'
  >,
  width: number,
  height: number,
): Mat4 {
  const ox = width * 0.5;
  const oy = height * 0.5;
  let cur = mat4Mul(m, mat4Translate(ox, oy));
  const tx = (s.x / 100) * width;
  const ty = (s.y / 100) * height;
  if (tx !== 0 || ty !== 0) {
    cur = mat4Mul(cur, mat4Translate(tx, ty));
  }
  const rx = s.rotateX ?? 0;
  const ry = s.rotateY ?? 0;
  if (Math.abs(rx) > 1e-4 || Math.abs(ry) > 1e-4) {
    cur = mat4Mul(cur, mat4Perspective(s.perspective ?? 1000));
    if (Math.abs(rx) > 1e-4) cur = mat4Mul(cur, mat4RotateX(rx));
    if (Math.abs(ry) > 1e-4) cur = mat4Mul(cur, mat4RotateY(ry));
  }
  if (Math.abs(s.rotation) > 1e-4) {
    cur = mat4Mul(cur, mat4RotateZ(s.rotation));
  }
  const sxk = s.skewX ?? 0;
  const syk = s.skewY ?? 0;
  if (Math.abs(sxk) > 1e-4 || Math.abs(syk) > 1e-4) {
    cur = mat4Mul(cur, mat4Skew(sxk, syk));
  }
  if (Math.abs(s.scaleX - 1) > 1e-5 || Math.abs(s.scaleY - 1) > 1e-5) {
    cur = mat4Mul(cur, mat4Scale(s.scaleX, s.scaleY));
  }
  return mat4Mul(cur, mat4Translate(-ox, -oy));
}

/**
 * Build the 4x4 projective pixel-space matrix M mapping source canvas pixel (x, y, 0, 1)
 * -> destination canvas pixel (x', y', z', w').
 * Order: cameraRig surfaces (outermost -> innermost) -> layer transform -> zoom.
 */
export function buildLayerPixelMatrix(
  layer: Pick<PlannedLayer, 'transform' | 'cameraRig' | 'zoom'>,
  width: number,
  height: number,
): Mat4 {
  let m = mat4Identity();
  if (layer.cameraRig?.surfaces.length) {
    for (const surf of layer.cameraRig.surfaces) {
      m = applySurfaceMatrix(m, surf, width, height);
    }
  }
  const t: ResolvedTransform = layer.transform;
  m = applySurfaceMatrix(m, t, width, height);

  if (layer.zoom && Math.abs(layer.zoom.magnification - 1) > 1e-5) {
    const fx = layer.zoom.focalX * width;
    const fy = layer.zoom.focalY * height;
    const mag = Math.max(0.05, layer.zoom.magnification);
    m = mat4Mul(m, mat4Translate(fx, fy));
    m = mat4Mul(m, mat4Scale(mag, mag));
    m = mat4Mul(m, mat4Translate(-fx, -fy));
  }
  return m;
}

/** Check if a pixel matrix is pure identity (fast path). */
export function isIdentityPixelMatrix(m: Mat4): boolean {
  return (
    Math.abs(m[0]! - 1) < 1e-5 &&
    Math.abs(m[1]!) < 1e-5 &&
    Math.abs(m[3]!) < 1e-7 &&
    Math.abs(m[4]!) < 1e-5 &&
    Math.abs(m[5]! - 1) < 1e-5 &&
    Math.abs(m[7]!) < 1e-7 &&
    Math.abs(m[12]!) < 1e-3 &&
    Math.abs(m[13]!) < 1e-3 &&
    Math.abs(m[15]! - 1) < 1e-5
  );
}

/**
 * Convert pixel-space 4x4 matrix (top-down pixel coords) into WebGL2 clip-space MVP
 * that transforms quad vertices in [0..W] x [0..H] (top-down) into NDC [-1..1] x [-1..1]
 * (with Y flipped so top of image is NDC +1 and bottom is NDC -1, matching GL FBO orientation).
 */
export function pixelMatrixToClipMvp(pixelMat: Mat4, width: number, height: number): Mat4 {
  // P_ndc: x_ndc = 2*x/W - 1, y_ndc = 1 - 2*y/H (top-down y=0 -> +1, y=H -> -1)
  const ortho = new Float32Array(16);
  ortho[0] = 2 / Math.max(1, width);
  ortho[5] = -2 / Math.max(1, height);
  ortho[10] = 1 / 10000;
  ortho[12] = -1;
  ortho[13] = 1;
  ortho[15] = 1;
  return mat4Mul(ortho, pixelMat);
}

/**
 * Extract the planar 3x3 homography (row-major [h0..h8]) mapping z=0 source pixels (sx, sy, 1)
 * to destination homogeneous pixel coords (dx*w, dy*w, w), and invert it for CPU backward warping.
 */
export function invertPlanarHomography(pixelMat: Mat4): Float64Array | null {
  // For z=0:
  // dx' = m[0]*sx + m[4]*sy + m[12]
  // dy' = m[1]*sx + m[5]*sy + m[13]
  // w'  = m[3]*sx + m[7]*sy + m[15]
  const a = pixelMat[0]!;
  const b = pixelMat[4]!;
  const c = pixelMat[12]!;
  const d = pixelMat[1]!;
  const e = pixelMat[5]!;
  const f = pixelMat[13]!;
  const g = pixelMat[3]!;
  const h = pixelMat[7]!;
  const i = pixelMat[15]!;

  const A = e * i - f * h;
  const B = -(d * i - f * g);
  const C = d * h - e * g;
  const D = -(b * i - c * h);
  const E = a * i - c * g;
  const F = -(a * h - b * g);
  const G = b * f - c * e;
  const H = -(a * f - c * d);
  const I = a * e - b * d;

  const det = a * A + b * B + c * C;
  if (!Number.isFinite(det) || Math.abs(det) < 1e-12) return null;
  const invDet = 1 / det;
  return new Float64Array([
    A * invDet, D * invDet, G * invDet,
    B * invDet, E * invDet, H * invDet,
    C * invDet, F * invDet, I * invDet,
  ]);
}
