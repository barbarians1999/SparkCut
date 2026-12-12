// Frozen cross-milestone contracts (SPEC.md §4.7) shared across M1–M6.

import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type {
  ArchivalBorderStyle,
  CaptionPage,
  CaptionsData,
  ClipBlendMode,
  ClipEffect,
  ClipMaskType,
  CompositionMosaic,
  FadeSide,
  FlexCrop,
  LayerOutlineStyle,
  TimelineItemKind,
  TransitionDirection,
  TransitionType,
  WatermarkPosition,
} from './types';

export {
  resolveDataRoot,
  resolveManagedTestRoot,
  resolveRebuildableCacheRoot,
  resolveUserDataRoot,
} from './projectStore';

/**
 * R1.4 unified FFmpeg privacy metadata stripping flags.
 * Applied to all final video exports, audio mixes, proxy transcodes, and preview stills.
 */
export const FFMPEG_PRIVACY_STRIP_ARGS = ['-map_metadata', '-1', '-map_chapters', '-1'] as const;

export interface SurfaceMotionTransform {
  opacity: number;
  pivotX: number;
  pivotY: number;
  translateX: number;
  translateY: number;
  scale: number;
}

export interface RgbaSurface {
  width: number;
  height: number;
  data: Uint8ClampedArray | Uint8Array;
  premultiplied?: boolean;
  /** Direct GPU texture source (OffscreenCanvas | HTMLCanvasElement) to skip getImageData readback */
  gpuSource?: unknown;
  /** Marks per-frame animated/ping-pong surfaces that should not be retained in LRU caches */
  volatile?: boolean;
  /** Top-down offset inside full logical canvas when surface is tightly cropped */
  offsetX?: number;
  offsetY?: number;
  fullWidth?: number;
  fullHeight?: number;
  /** GPU-applied block motion for static text surfaces */
  motion?: SurfaceMotionTransform;
}

export type ColorSpaceTag = 'bt709' | 'bt601' | 'bt2020';
export type ColorRangeTag = 'tv' | 'pc';

export interface Nv12Surface {
  readonly format: 'nv12';
  width: number;
  height: number;
  /** Contiguous NV12 bytes: Y (width * height) + interleaved UV (width * height / 2). */
  data: Uint8Array;
  colorSpace: ColorSpaceTag;
  colorRange: ColorRangeTag;
}

export type DecodedFrameSurface = RgbaSurface | Nv12Surface;

export function isNv12Surface(s: DecodedFrameSurface): s is Nv12Surface {
  return 'format' in s && s.format === 'nv12';
}

export type ReadbackPixelFormat = 'rgba' | 'nv12';

export interface ReadbackTicket {
  readonly slot: number;
  readonly format: ReadbackPixelFormat;
  readonly width: number;
  readonly height: number;
  readonly byteLen: number;
}

export interface CameraRigSurfaceSpec {
  x: number;
  y: number;
  rotation: number;
  scaleX: number;
  scaleY: number;
  perspective?: number;
  rotateX?: number;
  rotateY?: number;
  skewX?: number;
  skewY?: number;
}

export interface CameraRigMatrix {
  surfaces: CameraRigSurfaceSpec[];
  controllerIds: string[];
}

export interface ResolvedTransform {
  x: number;
  y: number;
  scaleX: number;
  scaleY: number;
  rotation: number;
  opacity: number;
  borderRadius: number;
  perspective: number;
  rotateX: number;
  rotateY: number;
  skewX: number;
  skewY: number;
  crop?: FlexCrop;
  blendMode: ClipBlendMode;
  parentId?: string;
  parallax: number;
}

export interface ResolvedFilters {
  brightness: number;
  contrast: number;
  saturate: number;
  blur: number;
}

export interface ResolvedClipMask {
  type: ClipMaskType;
  x: number;
  y: number;
  width: number;
  height: number;
  feather: number;
  featherPx: number;
  cornerRadius: number;
  cornerRadiusPx: number;
  points?: Array<[number, number]>;
  invert?: boolean;
  maskSrc?: string;
  maskAssetId?: string;
  maskChannel?: 'luminance' | 'alpha';
}

export interface ResolvedImageStyling {
  bottomFade: number;
  singleSideFade: number;
  fadeSide: FadeSide;
  edgeFade: number;
  dropShadow: boolean;
  dropShadowBlur: number;
  dropShadowOffsetY: number;
  dropShadowOpacity: number;
  archivalCard: boolean;
  archivalTilt: number;
  archivalBw: number;
  archivalBorder: ArchivalBorderStyle;
}

export interface ResolvedLayerShadow {
  enabled: boolean;
  color: string;
  opacity: number;
  blur: number;
  offsetX: number;
  offsetY: number;
}

export interface ResolvedLayerOutline {
  enabled: boolean;
  style: LayerOutlineStyle;
  width: number;
  color: string;
  opacity: number;
}

export interface ResolvedLayerStyling {
  shadow: ResolvedLayerShadow;
  outline: ResolvedLayerOutline;
}

export interface ResolvedZoomState {
  magnification: number;
  focalX: number;
  focalY: number;
}

export interface PlannedLayer {
  itemId: string;
  trackId: string;
  kind: TimelineItemKind;
  zIndex: number;
  localFrame: number;
  quantizedLocalFrame: number;
  sourceFrame?: number;
  src?: string;
  sourceAssetId?: string;
  transform: ResolvedTransform;
  filters: ResolvedFilters;
  mask?: ResolvedClipMask;
  effects: ClipEffect[];
  imageStyling?: ResolvedImageStyling;
  layerStyling?: ResolvedLayerStyling;
  cameraRig?: CameraRigMatrix;
  backgroundFill?: { strength: number };
  zoom?: ResolvedZoomState;
  templateId?: string;
  width?: number;
  height?: number;
  props?: Record<string, unknown>;
}

export interface PlannedTransition {
  transitionId: string;
  type: TransitionType;
  progress: number;
  outgoingLayer: PlannedLayer;
  incomingLayer: PlannedLayer;
  direction?: TransitionDirection;
  originX?: number;
  originY?: number;
  lineColor?: string;
  lineWidthPx?: number;
  customFrag?: string;
  customUniforms?: Record<string, number>;
}

export interface PlannedCaptionOverlay {
  readonly trackId?: string;
  enabled: boolean;
  timelineMs: number;
  captions: CaptionsData;
  activePages: CaptionPage[];
}

export interface PlannedWatermark {
  enabled: boolean;
  text: string;
  position: WatermarkPosition;
  opacity: number;
  fontSize?: number;
  color?: string;
}

export interface FramePlan {
  timelineId: string;
  frame: number;
  fps: number;
  width: number;
  height: number;
  layers: PlannedLayer[];
  transitions: PlannedTransition[];
  mosaicRegions: CompositionMosaic[];
  captions?: PlannedCaptionOverlay;
  readonly captionOverlays?: readonly PlannedCaptionOverlay[];
  watermark?: PlannedWatermark;
  readonly transparentBackground?: boolean;
  readonly isolatedItemId?: string;
}

export interface LayerTextureProvider {
  getLayerSurface(
    layer: PlannedLayer | PlannedCaptionOverlay | PlannedWatermark,
    width: number,
    height: number,
  ): Promise<RgbaSurface> | RgbaSurface;
}

export interface VideoDecodePool {
  mode: 'preview' | 'export';
  getFrame(
    assetId: string,
    srcPath: string,
    frameIndex: number,
    fps: number,
  ): Promise<RgbaSurface>;
  getFrameSurface?(
    assetId: string,
    srcPath: string,
    frameIndex: number,
    fps: number,
    preferredFormat?: 'rgba' | 'nv12',
  ): Promise<DecodedFrameSurface>;
  getStats?(): {
    mode: 'preview' | 'export';
    openPipeCount: number;
    cachedFrames: number;
    cacheBytesUsed: number;
    pipeBufferedBytes: number;
    peakPipeBufferedBytes: number;
    swFallbackAssets: number;
    activeDecodeMethods?: string[];
    observedDecodeMethods?: string[];
    decodeMethodSummary?: string;
    hwDecodeUsed?: boolean;
    decodePixelFormat?: 'rgba' | 'nv12';
  };
  evictAsset(assetId: string): void;
  dispose(): Promise<void>;
}

export interface RenderTelemetry {
  backend: 'webgl2' | 'cpu-fallback';
  fallbackReason?: string;
  frameMs: number;
  layerCount: number;
  cpuAssistedLayers?: number;
  cpuAssistedFrame?: boolean;
  cpuAssistReasons?: string[];
  invalidatedPendingReadbacks?: boolean;
}

export interface UnifiedCompositor {
  /** Accepts an HTMLCanvasElement in browser/Electron renderer or undefined for CPU/offscreen init. */
  init(canvas?: unknown): Promise<RenderTelemetry>;
  renderFrame(
    plan: FramePlan,
    textures: LayerTextureProvider,
    videoPool: VideoDecodePool,
  ): Promise<RenderTelemetry>;
  readPixelsTopDown(outBuffer?: Uint8Array): Uint8Array;
  supportsAsyncReadback?(): boolean;
  beginAsyncReadback?(format: ReadbackPixelFormat): ReadbackTicket | null;
  finishAsyncReadback?(ticket: ReadbackTicket, outBuffer?: Uint8Array): Promise<Uint8Array>;
  discardPendingReadbacks?(): void;
  dispose(): void;
}

export type SessionOwner = 'ui' | 'mcp' | 'cli';

export interface ProjectLockInfo {
  owner: SessionOwner;
  sessionId: string;
  pid: number;
  acquiredAt: string;
}

export interface EditSessionState {
  sessionId: string;
  projectId: string;
  owner: SessionOwner;
  status: 'drafting' | 'committed' | 'discarded';
  baseRevision: number;
  startedAt: string;
  updatedAt: string;
  summary?: string;
}

// ── R1.5 Non-Forgeable Export Authorization Contract ─────────────────────────

export const EXPORT_REQUIRES_USER_CONFIRM = 'EXPORT_REQUIRES_USER_CONFIRM' as const;
export type ExportAuthorizationErrorCode = typeof EXPORT_REQUIRES_USER_CONFIRM;
export const DEFAULT_EXPORT_APPROVAL_TTL_MS = 5 * 60 * 1000;

export interface ToolCallContext {
  owner: SessionOwner;
  /**
   * Single-use HMAC-SHA256 token issued exclusively by the desktop main process
   * after an explicit user confirmation click in the GUI.
   */
  exportApprovalToken?: string;
  /**
   * Server startup opt-in flag (`allowUnattendedExport`). Must NEVER be populated
   * from untrusted MCP tool call arguments.
   */
  allowUnattendedExport?: boolean;
  /**
   * CLI explicit `--confirm-export` flag or interactive TTY `[y/N]` confirmation.
   */
  cliConfirmExport?: boolean;
}

export interface ExportApprovalTokenPayload {
  nonce: string;
  owner: 'ui';
  issuedAt: number;
  expiresAt: number;
  projectId?: string;
  timelineId?: string;
}

export interface IssueExportApprovalTokenOptions {
  projectId?: string;
  timelineId?: string;
  ttlMs?: number;
  nowMs?: number;
}

export interface VerifyExportApprovalTokenOptions {
  projectId?: string;
  timelineId?: string;
  consume?: boolean;
  nowMs?: number;
}

export interface VerifyExportApprovalTokenResult {
  valid: boolean;
  reason?:
    | 'missing'
    | 'malformed'
    | 'invalid-signature'
    | 'expired'
    | 'replayed'
    | 'project-mismatch'
    | 'timeline-mismatch';
  payload?: ExportApprovalTokenPayload;
}

export type ExportAuthorizationDecision =
  | {
      allowed: true;
      via: 'ui' | 'approval-token' | 'unattended-config' | 'cli-confirm';
      payload?: ExportApprovalTokenPayload;
    }
  | {
      allowed: false;
      code: ExportAuthorizationErrorCode;
      reason: string;
      message: string;
    };

const EXPORT_TOKEN_PREFIX = 'zrjd2exp';
let processExportSecret: Buffer | null = null;
const consumedExportNonces = new Map<string, number>();

function getProcessExportSecret(): Buffer {
  if (!processExportSecret) {
    processExportSecret = randomBytes(32);
  }
  return processExportSecret;
}

function pruneExpiredExportNonces(nowMs: number): void {
  for (const [nonce, expiresAt] of consumedExportNonces.entries()) {
    if (expiresAt <= nowMs) {
      consumedExportNonces.delete(nonce);
    }
  }
  // Hard cap against pathological bursts
  if (consumedExportNonces.size > 4096) {
    const overflow = consumedExportNonces.size - 4096;
    let removed = 0;
    for (const key of consumedExportNonces.keys()) {
      consumedExportNonces.delete(key);
      removed += 1;
      if (removed >= overflow) break;
    }
  }
}

export function createExportRequiresUserConfirmError(
  message = '外部 AI 或未授权入口默认禁止主动触发正式成片导出；请使用 export_preview_frames / view_timeline_frames 进行后台静默抽帧验收，或由用户在界面显式确认授权导出。',
): Error & { code: ExportAuthorizationErrorCode } {
  const err = new Error(`${EXPORT_REQUIRES_USER_CONFIRM}: ${message}`) as Error & {
    code: ExportAuthorizationErrorCode;
  };
  err.code = EXPORT_REQUIRES_USER_CONFIRM;
  return err;
}

export function isExportRequiresUserConfirmError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const maybe = err as { code?: unknown; message?: unknown };
  if (maybe.code === EXPORT_REQUIRES_USER_CONFIRM) return true;
  if (typeof maybe.message === 'string' && maybe.message.includes(EXPORT_REQUIRES_USER_CONFIRM)) {
    return true;
  }
  return false;
}

export function issueExportApprovalToken(opts?: IssueExportApprovalTokenOptions): string {
  const now = opts?.nowMs ?? Date.now();
  pruneExpiredExportNonces(now);
  const rawTtl = opts?.ttlMs ?? DEFAULT_EXPORT_APPROVAL_TTL_MS;
  const ttlMs = Math.max(1_000, Math.min(15 * 60 * 1000, Math.round(rawTtl)));
  const payload: ExportApprovalTokenPayload = {
    nonce: randomBytes(16).toString('hex'),
    owner: 'ui',
    issuedAt: now,
    expiresAt: now + ttlMs,
    ...(opts?.projectId ? { projectId: opts.projectId } : {}),
    ...(opts?.timelineId ? { timelineId: opts.timelineId } : {}),
  };
  const payloadB64 = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const sigB64 = createHmac('sha256', getProcessExportSecret())
    .update(payloadB64)
    .digest('base64url');
  return `${EXPORT_TOKEN_PREFIX}.${payloadB64}.${sigB64}`;
}

export function verifyExportApprovalToken(
  token: string | undefined | null,
  opts?: VerifyExportApprovalTokenOptions,
): VerifyExportApprovalTokenResult {
  if (!token || typeof token !== 'string') {
    return { valid: false, reason: 'missing' };
  }
  const parts = token.trim().split('.');
  if (parts.length !== 3 || parts[0] !== EXPORT_TOKEN_PREFIX || !parts[1] || !parts[2]) {
    return { valid: false, reason: 'malformed' };
  }
  const [, payloadB64, sigB64] = parts;
  const expectedSig = createHmac('sha256', getProcessExportSecret())
    .update(payloadB64)
    .digest('base64url');
  const actualBuf = Buffer.from(sigB64, 'utf8');
  const expectedBuf = Buffer.from(expectedSig, 'utf8');
  if (actualBuf.length !== expectedBuf.length || !timingSafeEqual(actualBuf, expectedBuf)) {
    return { valid: false, reason: 'invalid-signature' };
  }

  let payload: ExportApprovalTokenPayload;
  try {
    const parsed = JSON.parse(
      Buffer.from(payloadB64, 'base64url').toString('utf8'),
    ) as Partial<ExportApprovalTokenPayload>;
    if (
      typeof parsed.nonce !== 'string' ||
      !parsed.nonce ||
      parsed.owner !== 'ui' ||
      typeof parsed.issuedAt !== 'number' ||
      !Number.isFinite(parsed.issuedAt) ||
      typeof parsed.expiresAt !== 'number' ||
      !Number.isFinite(parsed.expiresAt)
    ) {
      return { valid: false, reason: 'malformed' };
    }
    payload = parsed as ExportApprovalTokenPayload;
  } catch {
    return { valid: false, reason: 'malformed' };
  }

  const now = opts?.nowMs ?? Date.now();
  pruneExpiredExportNonces(now);

  if (now > payload.expiresAt) {
    return { valid: false, reason: 'expired' };
  }
  if (payload.projectId && opts?.projectId && payload.projectId !== opts.projectId) {
    return { valid: false, reason: 'project-mismatch' };
  }
  if (payload.timelineId && opts?.timelineId && payload.timelineId !== opts.timelineId) {
    return { valid: false, reason: 'timeline-mismatch' };
  }
  if (consumedExportNonces.has(payload.nonce)) {
    return { valid: false, reason: 'replayed' };
  }

  if (opts?.consume !== false) {
    consumedExportNonces.set(payload.nonce, payload.expiresAt);
  }
  return { valid: true, payload };
}

export function authorizeExportRequest(
  ctx: ToolCallContext | undefined,
  opts?: { projectId?: string; timelineId?: string; consumeToken?: boolean; nowMs?: number },
): ExportAuthorizationDecision {
  if (ctx?.owner === 'ui') {
    return { allowed: true, via: 'ui' };
  }

  if (ctx?.owner === 'cli') {
    if (ctx.cliConfirmExport === true) {
      return { allowed: true, via: 'cli-confirm' };
    }
    if (ctx.exportApprovalToken) {
      const check = verifyExportApprovalToken(ctx.exportApprovalToken, {
        projectId: opts?.projectId,
        timelineId: opts?.timelineId,
        consume: opts?.consumeToken,
        nowMs: opts?.nowMs,
      });
      if (check.valid && check.payload) {
        return { allowed: true, via: 'approval-token', payload: check.payload };
      }
      return {
        allowed: false,
        code: EXPORT_REQUIRES_USER_CONFIRM,
        reason: check.reason ?? 'invalid-token',
        message: `${EXPORT_REQUIRES_USER_CONFIRM}: 导出审批令牌无效或已过期 (${check.reason ?? 'invalid'})；CLI 导出请显式传入 --confirm-export。`,
      };
    }
    return {
      allowed: false,
      code: EXPORT_REQUIRES_USER_CONFIRM,
      reason: 'cli-confirm-required',
      message: `${EXPORT_REQUIRES_USER_CONFIRM}: CLI 正式导出需要显式传入 --confirm-export（或在交互终端确认）。若仅做画面验收，请改用 zrjd frames 抽帧命令。`,
    };
  }

  // Default / MCP path: NEVER accept arbitrary boolean flags inside tool args.
  if (ctx?.exportApprovalToken) {
    const check = verifyExportApprovalToken(ctx.exportApprovalToken, {
      projectId: opts?.projectId,
      timelineId: opts?.timelineId,
      consume: opts?.consumeToken,
      nowMs: opts?.nowMs,
    });
    if (check.valid && check.payload) {
      return { allowed: true, via: 'approval-token', payload: check.payload };
    }
    return {
      allowed: false,
      code: EXPORT_REQUIRES_USER_CONFIRM,
      reason: check.reason ?? 'invalid-token',
      message: `${EXPORT_REQUIRES_USER_CONFIRM}: 导出审批令牌无效、已过期或已使用 (${check.reason ?? 'invalid'})；请提示用户确认，或使用 export_preview_frames / view_timeline_frames 进行无弹窗抽帧验收。`,
    };
  }

  if (ctx?.allowUnattendedExport === true) {
    return { allowed: true, via: 'unattended-config' };
  }

  return {
    allowed: false,
    code: EXPORT_REQUIRES_USER_CONFIRM,
    reason: 'mcp-export-blocked',
    message: `${EXPORT_REQUIRES_USER_CONFIRM}: MCP 外部 AI 接口默认禁止主动触发正式成片导出；请改用 export_preview_frames / view_timeline_frames 做静默抽帧验收，或由用户在桌面端弹窗显式确认授权。`,
  };
}

// ── M2 Shared Contracts (Selective Paste, Directory Watch, Image Compat, Multicam, Script Cut) ──

export interface PasteAttributesMask {
  transform?: boolean;
  perspective25d?: boolean;
  crop?: boolean;
  filters?: boolean;
  effects?: boolean;
  mask?: boolean;
  zoom?: boolean;
  fades?: boolean;
  volume?: boolean;
  keyframes?: boolean;
}

export interface DirectoryWatchRule {
  id: string;
  dirPath: string;
  projectId: string;
  folderName?: string;
  enabled: boolean;
  recursive?: boolean;
}

export interface WatchImportEvent {
  ruleId: string;
  projectId: string;
  filePath: string;
  assetId?: string;
  status: 'imported' | 'skipped' | 'error';
  message?: string;
  timestamp: number;
}

export interface ImageCompatibilityResult {
  detectedFormat: string;
  isDisguised: boolean;
  isCmykOrTiff: boolean;
  normalizedPath: string;
}

export type MulticamSyncMethod = 'auto' | 'audio' | 'source-timecode' | 'capture-clock';

export interface MulticamSyncRequest {
  projectId: string;
  timelineId?: string;
  itemIds: string[];
  referenceItemId?: string;
  method?: MulticamSyncMethod;
  maxLagSec?: number;
  applyOffsets?: boolean;
}

export interface MulticamSyncAlignedItem {
  itemId: string;
  trackId: string;
  offsetFrames: number;
  lagSeconds: number;
  confidence: number;
  method: 'source-timecode' | 'capture-clock' | 'audio';
  previousStartFrame: number;
  alignedStartFrame: number;
}

export interface MulticamSyncResult {
  ok: boolean;
  projectId: string;
  timelineId: string;
  referenceItemId: string;
  method: 'source-timecode' | 'capture-clock' | 'audio';
  alignedItems: MulticamSyncAlignedItem[];
  applied: boolean;
  message?: string;
}

export interface ScriptRoughCutSegment {
  segmentIndex: number;
  scriptText: string;
  matchedItemId?: string;
  matchedAssetId?: string;
  trackId?: string;
  srcInFrame: number;
  srcOutFrame: number;
  durationInFrames: number;
  score: number;
  matchedText?: string;
}

export interface ScriptRoughCutPlan {
  projectId: string;
  timelineId: string;
  targetTrackId: string;
  fps: number;
  segments: ScriptRoughCutSegment[];
  unmatchedLines: string[];
  totalDurationInFrames: number;
}

// ── M5 Shared Contracts (GitHub Releases Self-Updater & CLI PATH Installer) ──

export const DEFAULT_GITHUB_RELEASE_REPO = 'zuoren-jiandao/zuoren-jiandao-2' as const;

export function resolveGithubReleaseRepo(override?: string | null): string {
  const fromOverride = typeof override === 'string' ? override.trim() : '';
  if (fromOverride) {
    return fromOverride.replace(/^https?:\/\/github\.com\//i, '').replace(/\/+$/, '');
  }
  const fromEnv = typeof process !== 'undefined' ? (process.env.ZRJD_UPDATE_REPO ?? '').trim() : '';
  if (fromEnv) {
    return fromEnv.replace(/^https?:\/\/github\.com\//i, '').replace(/\/+$/, '');
  }
  return DEFAULT_GITHUB_RELEASE_REPO;
}

export interface ReleaseUpdateFile {
  url: string;
  sha512: string;
  size: number;
}

export interface ReleaseUpdateInfo {
  ok: boolean;
  currentVersion: string;
  latestVersion: string;
  hasUpdate: boolean;
  releaseDate?: string;
  fileName?: string;
  sha512?: string;
  size?: number;
  downloadUrl?: string;
  releasePageUrl?: string;
  notes?: string;
  repo: string;
  platform: string;
  arch: string;
  error?: string;
}

export interface UpdateProgressEvent {
  stage: 'checking' | 'downloading' | 'verifying' | 'extracting' | 'ready' | 'applying' | 'error';
  percent: number;
  transferred: number;
  total: number;
  message?: string;
}

export interface DownloadUpdateResult {
  ok: boolean;
  version: string;
  filePath: string;
  stagedAppPath?: string;
  sha512Verified: boolean;
  size: number;
}

export interface ApplyUpdateResult {
  ok: boolean;
  applied: boolean;
  rolledBack?: boolean;
  targetPath?: string;
  backupPath?: string;
  message: string;
}

export interface CliInstallResult {
  ok: boolean;
  binPath: string;
  targetPath?: string;
  pathUpdated?: boolean;
  message: string;
}
