import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import {
  DEFAULT_EXPORT_APPROVAL_TTL_MS,
  EXPORT_REQUIRES_USER_CONFIRM,
  type ExportApprovalTokenPayload,
  type ExportAuthorizationDecision,
  type IssueExportApprovalTokenOptions,
  type ToolCallContext,
  type VerifyExportApprovalTokenOptions,
  type VerifyExportApprovalTokenResult,
} from '../core/contracts';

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
      message: `${EXPORT_REQUIRES_USER_CONFIRM}: CLI 正式导出需要显式传入 --confirm-export（或在交互终端确认）。若仅做画面验收，请改用 scut frames 抽帧命令。`,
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
