// Suppress Node ExperimentalWarning for built-in node:sqlite before modules load/run.
const _origEmitWarning = process.emitWarning.bind(process);
process.emitWarning = ((warning: string | Error, ...args: unknown[]) => {
  const msg = typeof warning === 'string' ? warning : warning?.message ?? '';
  const typeArg = typeof args[0] === 'string' ? args[0] : (warning as Error)?.name;
  if (typeArg === 'ExperimentalWarning' && /sqlite/i.test(msg)) {
    return;
  }
  return (_origEmitWarning as (...a: unknown[]) => void)(warning, ...args);
}) as typeof process.emitWarning;

import { existsSync, readFileSync, statSync } from 'node:fs';
import { readdir, readFile, realpath, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { createInterface } from 'node:readline/promises';
import { aiWorkerSupervisor } from '../ai/workerSupervisor';
import {
  EXPORT_REQUIRES_USER_CONFIRM,
  isExportRequiresUserConfirmError,
} from '../core/contracts';
import { resolveDataRoot } from '../core/paths';
import { isPidAlive } from '../core/projectStore';
import {
  getDiscoveryPath,
  startHttpMcpServer,
  startStdioMcpServer,
  type DiscoveryInfo,
} from '../server/McpServer';
import { IGNORED_FOLDER_NAMES, SessionEngine, SUPPORTED_MEDIA_EXTS } from '../server/SessionEngine';
import { ALL_MCP_TOOLS, MCP_TOOL_CATALOG, searchToolCatalog } from '../server/toolCatalog';

interface ParsedArgs {
  readonly command: string | null;
  readonly subcommand: string | null;
  readonly positionals: readonly string[];
  readonly flags: ReadonlyMap<string, string | boolean>;
}

const VALUE_FLAGS = new Set([
  'project', 'p',
  'url',
  'token',
  'profile',
  'data-dir',
  'timeline',
  'from',
  'to',
  'caption-track',
  'max-width',
  'seconds',
  'frames',
  'count',
  'format',
  'out',
  'project-file',
  'manifest',
  'ext',
  'snapshot',
  'snapshot-after',
  'args-file',
  'edit-session',
  'session',
  'action',
  'summary',
  'schema',
  'name',
  'description',
  'confirm-name',
  'width',
  'height',
  'fps',
  'id',
  'query',
  'codec',
  'hw',
  'resolution',
  'port',
  'host',
  'owner',
  'asset',
  'clip',
  'track',
  'old',
  'scope',
  'sync-duration',
]);

class CliError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'CliError';
    this.code = code;
  }
}

function parseArgv(argv: readonly string[]): ParsedArgs {
  const positionals: string[] = [];
  const flags = new Map<string, string | boolean>();

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === '--') {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (arg.startsWith('--')) {
      const eqIdx = arg.indexOf('=');
      if (eqIdx > 2) {
        flags.set(arg.slice(2, eqIdx), arg.slice(eqIdx + 1));
        continue;
      }
      const key = arg.slice(2);
      if (VALUE_FLAGS.has(key) && i + 1 < argv.length && !argv[i + 1]!.startsWith('--')) {
        flags.set(key, argv[i + 1]!);
        i += 1;
      } else {
        flags.set(key, true);
      }
      continue;
    }
    if (arg.startsWith('-') && arg.length === 2 && arg !== '-') {
      const short = arg.slice(1);
      const map: Record<string, string> = {
        p: 'project',
        h: 'help',
        v: 'version',
        q: 'quiet',
      };
      const key = map[short] ?? short;
      if (VALUE_FLAGS.has(key) && i + 1 < argv.length) {
        flags.set(key, argv[i + 1]!);
        i += 1;
      } else {
        flags.set(key, true);
      }
      continue;
    }
    positionals.push(arg);
  }

  return {
    command: positionals[0] ?? null,
    subcommand: positionals[1] ?? null,
    positionals,
    flags,
  };
}

function flagString(flags: ReadonlyMap<string, string | boolean>, ...names: string[]): string | undefined {
  for (const name of names) {
    const val = flags.get(name);
    if (typeof val === 'string' && val.trim()) return val.trim();
  }
  return undefined;
}

function flagBool(flags: ReadonlyMap<string, string | boolean>, ...names: string[]): boolean {
  for (const name of names) {
    const val = flags.get(name);
    if (val === true) return true;
    if (typeof val === 'string' && (val === 'true' || val === '1')) return true;
  }
  return false;
}

function flagNumber(flags: ReadonlyMap<string, string | boolean>, ...names: string[]): number | undefined {
  const raw = flagString(flags, ...names);
  if (raw === undefined) return undefined;
  const n = Number(raw);
  return Number.isFinite(n) ? n : undefined;
}

function parseNumberList(raw: string | undefined): number[] | undefined {
  if (!raw) return undefined;
  const list = raw
    .split(',')
    .map((s) => Number(s.trim()))
    .filter((n) => Number.isFinite(n));
  return list.length ? list : undefined;
}

function readPackageVersion(): string {
  const candidates = [
    path.join(process.cwd(), 'package.json'),
    path.resolve(import.meta.dirname ?? process.cwd(), '../package.json'),
  ];
  for (const p of candidates) {
    if (existsSync(p)) {
      try {
        const parsed = JSON.parse(readFileSync(p, 'utf8')) as { version?: string };
        if (typeof parsed.version === 'string' && parsed.version.trim()) return parsed.version.trim();
      } catch {
        // ignore
      }
    }
  }
  return '0.3.4';
}

function printOutput(data: unknown, humanText: string | null, asJson: boolean): void {
  if (asJson || humanText === null) {
    process.stdout.write(`${JSON.stringify(data, null, 2)}\n`);
  } else {
    process.stdout.write(`${humanText}\n`);
  }
}

// ── Transport Adapter (Online HTTP vs Offline Local SessionEngine) ────────────

interface ToolClient {
  readonly mode: 'online-http' | 'offline-local';
  readonly endpoint?: string;
  readonly discoveryPath?: string;
  callTool<T = unknown>(name: string, args?: Record<string, unknown>): Promise<T>;
  listTools(): Promise<Array<{ name: string; description?: string; inputSchema?: unknown }>>;
  close(): Promise<void>;
}

class HttpToolClient implements ToolClient {
  readonly mode = 'online-http' as const;
  readonly endpoint: string;
  readonly discoveryPath?: string;
  private readonly token: string;
  private sessionId: string | null = null;
  private nextId = 1;

  constructor(endpoint: string, token: string, discoveryPath?: string) {
    this.endpoint = endpoint;
    this.token = token;
    this.discoveryPath = discoveryPath;
  }

  private async rpc(method: string, params: Record<string, unknown>): Promise<Record<string, unknown>> {
    const id = this.nextId++;
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      Authorization: `Bearer ${this.token}`,
    };
    if (this.sessionId) headers['mcp-session-id'] = this.sessionId;

    const ac = new AbortController();
    const timeoutMs = method === 'tools/call' && (params?.name === 'submit_export' || params?.name === 'submit_render_job')
      ? 3_600_000
      : 120_000;
    const timer = setTimeout(() => ac.abort(new Error(`MCP HTTP 请求超时 (${timeoutMs}ms)`)), timeoutMs);
    timer.unref?.();
    let resp: Response;
    let rawText = '';
    try {
      resp = await fetch(this.endpoint, {
        method: 'POST',
        headers,
        body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
        signal: ac.signal,
      });
      const newSid = resp.headers.get('mcp-session-id');
      if (newSid) this.sessionId = newSid;

      rawText = await resp.text();
    } finally {
      clearTimeout(timer);
    }
    const ct = (resp.headers.get('content-type') ?? '').toLowerCase();
    if (!resp.ok) {
      throw new CliError('http-error', `MCP HTTP ${resp.status}: ${rawText.slice(0, 300)}`);
    }

    let payload: Record<string, unknown> | undefined;
    if (ct.includes('text/event-stream')) {
      for (const block of rawText.split(/\r?\n\r?\n/)) {
        const dataLines = block
          .split(/\r?\n/)
          .filter((l) => l.startsWith('data:'))
          .map((l) => l.slice(5).trimStart());
        if (!dataLines.length) continue;
        const joined = dataLines.join('\n').trim();
        if (!joined || joined === '[DONE]') continue;
        const parsed = JSON.parse(joined) as Record<string, unknown>;
        if (parsed.id === id || parsed.result !== undefined || parsed.error !== undefined) {
          payload = parsed;
        }
      }
    } else {
      payload = JSON.parse(rawText) as Record<string, unknown>;
    }

    if (!payload) throw new CliError('invalid-rpc', 'MCP 服务未返回有效 JSON-RPC 响应。');
    if (payload.error && typeof payload.error === 'object') {
      const errObj = payload.error as { message?: string };
      throw new CliError('rpc-error', errObj.message ?? JSON.stringify(payload.error));
    }
    return (payload.result ?? {}) as Record<string, unknown>;
  }

  async initialize(): Promise<void> {
    await this.rpc('initialize', {
      protocolVersion: '2025-03-26',
      capabilities: {},
      clientInfo: { name: 'zrjd-cli', version: readPackageVersion() },
    });
  }

  async callTool<T = unknown>(name: string, args: Record<string, unknown> = {}): Promise<T> {
    const res = await this.rpc('tools/call', { name, arguments: args });
    if (res.isError) {
      const sc = res.structuredContent as { error?: string } | undefined;
      throw new CliError('tool-error', sc?.error ?? JSON.stringify(res));
    }
    if (res.structuredContent !== undefined) {
      const sc = res.structuredContent;
      if (
        sc !== null &&
        typeof sc === 'object' &&
        !Array.isArray(sc) &&
        Object.keys(sc).length === 1 &&
        'result' in sc
      ) {
        const content = Array.isArray(res.content) ? res.content : [];
        for (const part of content) {
          if (part && typeof part === 'object' && (part as { type?: string }).type === 'text') {
            const txt = String((part as { text?: string }).text ?? '');
            try {
              const parsed = JSON.parse(txt) as unknown;
              if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
                return parsed as T;
              }
            } catch {
              // ignore and fall back to sc.result
            }
          }
        }
        const inner = (sc as { result: unknown }).result;
        if (Array.isArray(inner) || inner === null || typeof inner !== 'object') {
          return inner as T;
        }
      }
      return sc as T;
    }
    const content = Array.isArray(res.content) ? res.content : [];
    for (const part of content) {
      if (part && typeof part === 'object' && (part as { type?: string }).type === 'text') {
        const txt = String((part as { text?: string }).text ?? '');
        try {
          return JSON.parse(txt) as T;
        } catch {
          return txt as T;
        }
      }
    }
    return res as T;
  }

  async listTools(): Promise<Array<{ name: string; description?: string; inputSchema?: unknown }>> {
    const res = await this.rpc('tools/list', {});
    return Array.isArray(res.tools)
      ? (res.tools as Array<{ name: string; description?: string; inputSchema?: unknown }>)
      : [];
  }

  async close(): Promise<void> {
    if (this.sessionId) {
      await fetch(this.endpoint, {
        method: 'DELETE',
        headers: {
          Authorization: `Bearer ${this.token}`,
          'mcp-session-id': this.sessionId,
        },
      }).catch(() => {});
      this.sessionId = null;
    }
  }
}

class LocalToolClient implements ToolClient {
  readonly mode = 'offline-local' as const;
  private readonly engine: SessionEngine;
  private readonly cliConfirmExport: boolean;

  constructor(engine: SessionEngine, cliConfirmExport = false) {
    this.engine = engine;
    this.cliConfirmExport = cliConfirmExport;
  }

  async callTool<T = unknown>(name: string, args: Record<string, unknown> = {}): Promise<T> {
    return (await this.engine.executeTool(name, args, 'cli', {
      cliConfirmExport: this.cliConfirmExport,
    })) as T;
  }

  async listTools(): Promise<Array<{ name: string; description?: string; inputSchema?: unknown }>> {
    return ALL_MCP_TOOLS.map((t) => ({
      name: t.name,
      description: t.description,
      inputSchema: t.inputSchema,
    }));
  }

  async close(): Promise<void> {
    this.engine.exportRunner.dispose();
  }
}

async function createToolClient(
  flags: ReadonlyMap<string, string | boolean>,
  opts?: { cliConfirmExport?: boolean; forceOffline?: boolean },
): Promise<{
  client: ToolClient;
  dataDir: string;
}> {
  const explicitDataDir = flagString(flags, 'data-dir');
  const profile = flagString(flags, 'profile');
  const baseRoot = resolveDataRoot(explicitDataDir);
  const dataDir = profile ? path.join(baseRoot, 'dev-profiles', profile) : baseRoot;

  if (flagBool(flags, 'force-cpu')) {
    process.env.ZRJD_FORCE_CPU_RENDER = '1';
  }

  const offline = opts?.forceOffline === true || flagBool(flags, 'offline');
  const explicitUrl = flagString(flags, 'url') ?? process.env.ZRJD_URL?.trim();
  const explicitToken = flagString(flags, 'token') ?? process.env.ZRJD2_MCP_TOKEN?.trim();

  if (!offline && (explicitUrl || existsSync(getDiscoveryPath(dataDir)))) {
    let endpoint = explicitUrl ?? '';
    let token = explicitToken ?? '';
    let discoveryPath: string | undefined;
    let alive = Boolean(explicitUrl);

    if (!endpoint) {
      discoveryPath = getDiscoveryPath(dataDir);
      try {
        const disc = JSON.parse(await readFile(discoveryPath, 'utf8')) as Partial<DiscoveryInfo>;
        if (typeof disc.endpoint === 'string' && typeof disc.token === 'string') {
          if (typeof disc.pid !== 'number' || isPidAlive(disc.pid)) {
            endpoint = disc.endpoint;
            token = token || disc.token;
            alive = true;
          }
        }
      } catch {
        alive = false;
      }
    }

    if (alive && endpoint && token) {
      const httpClient = new HttpToolClient(endpoint, token, discoveryPath);
      try {
        await httpClient.initialize();
        return { client: httpClient, dataDir };
      } catch {
        if (explicitUrl) {
          throw new CliError('connect-failed', `无法连接指定 MCP 服务: ${endpoint}`);
        }
        // Fallback cleanly to offline-local if discovery.json was unreachable
      }
    }
  }

  const engine = new SessionEngine({ dataDir });
  const cliConfirmExport = opts?.cliConfirmExport === true || flagBool(flags, 'confirm-export');
  return { client: new LocalToolClient(engine, cliConfirmExport), dataDir };
}

// ── Batch Plan Execution ──────────────────────────────────────────────────────

interface BatchStep {
  readonly id?: string;
  readonly tool: string;
  readonly args?: Record<string, unknown>;
  readonly continueOnError?: boolean;
}

interface BatchPlan {
  readonly projectId?: string;
  readonly saveVersionBefore?: string;
  readonly saveVersionAfter?: string;
  readonly commit?: boolean;
  readonly summary?: string;
  readonly vars?: Record<string, unknown>;
  readonly steps: readonly BatchStep[];
}

const CONTROL_TOOLS_NO_SESSION = new Set(
  MCP_TOOL_CATALOG.filter(
    (entry) =>
      entry.category === 'control' ||
      (entry.category === 'session' &&
        !['manage_versions', 'undo_last_change', 'redo_last_change'].includes(entry.tool.name)) ||
      entry.tool.name === 'ToolSearch' ||
      entry.tool.name === 'export_preview_frames',
  ).map((entry) => entry.tool.name),
);

const READ_ONLY_TOOLS = new Set(
  MCP_TOOL_CATALOG.filter((entry) => entry.tool.annotations?.readOnlyHint === true).map(
    (entry) => entry.tool.name,
  ),
);

interface WithEditSessionOptions {
  readonly owner?: string;
  readonly summary?: string;
  readonly commitSummary?: string;
  readonly dryRun?: boolean;
  readonly noCommit?: boolean;
}

interface EditSessionHandle {
  readonly editSessionId: string;
  readonly baseRevision?: number;
  commit(summary?: string): Promise<Record<string, unknown>>;
  abort(): Promise<void>;
}

interface EditSessionOutcome<T> {
  readonly result: T;
  readonly editSessionId: string;
  readonly baseRevision?: number;
  readonly committed: boolean;
  readonly reviewResult?: Record<string, unknown>;
}

async function withEditSession<T>(
  client: ToolClient,
  projectId: string,
  opts: WithEditSessionOptions,
  fn: (session: EditSessionHandle) => Promise<T>,
): Promise<EditSessionOutcome<T>> {
  await client.callTool('target_project', { projectId });
  const begun = await client.callTool<{ editSessionId: string; baseRevision?: number }>('begin_edit_session', {
    projectId,
    owner: opts.owner ?? 'cli',
    ...(opts.summary ? { summary: opts.summary } : {}),
  });
  const editSessionId = begun.editSessionId;
  let settled = false;
  let committed = false;
  let reviewResult: Record<string, unknown> | undefined;
  let succeeded = false;

  const commit = async (summaryOverride?: string): Promise<Record<string, unknown>> => {
    const summary = summaryOverride ?? opts.commitSummary ?? opts.summary;
    const res = await client.callTool<Record<string, unknown>>('review_edit_session', {
      editSessionId,
      ...(summary ? { summary } : {}),
    });
    settled = true;
    committed = true;
    reviewResult = res;
    return res;
  };

  const abort = async (): Promise<void> => {
    if (settled) return;
    await client.callTool('discard_edit_session', { editSessionId });
    settled = true;
  };

  try {
    const result = await fn({
      editSessionId,
      baseRevision: begun.baseRevision,
      commit,
      abort,
    });
    if (!settled) {
      if (opts.dryRun) {
        await abort();
      } else if (!opts.noCommit) {
        await commit();
      }
    }
    succeeded = true;
    return {
      result,
      editSessionId,
      baseRevision: begun.baseRevision,
      committed,
      reviewResult,
    };
  } finally {
    if (!succeeded && !settled) {
      await client.callTool('discard_edit_session', { editSessionId }).catch(() => {});
    }
  }
}

function extractSnapshotMeta(
  snapshot: Record<string, unknown> | null,
  reviewResult: Record<string, unknown> | undefined,
  baseRevision: number | undefined,
): {
  readonly snapshotName: string | null;
  readonly snapshotId: string | null;
  readonly revision: number | null;
} {
  const snapVersion =
    snapshot && typeof snapshot.version === 'object' && snapshot.version !== null
      ? (snapshot.version as Record<string, unknown>)
      : null;
  const snapshotName =
    (snapshot && typeof snapshot.name === 'string' ? snapshot.name : null) ??
    (snapshot && typeof snapshot.label === 'string' ? snapshot.label : null) ??
    (snapVersion && typeof snapVersion.name === 'string' ? snapVersion.name : null) ??
    (snapVersion && typeof snapVersion.label === 'string' ? snapVersion.label : null);
  const snapshotId =
    (snapshot && typeof snapshot.versionId === 'string' ? snapshot.versionId : null) ??
    (snapVersion && typeof snapVersion.versionId === 'string' ? snapVersion.versionId : null) ??
    (snapVersion && typeof snapVersion.id === 'string' ? snapVersion.id : null);
  const revision =
    reviewResult && typeof reviewResult.revision === 'number'
      ? reviewResult.revision
      : typeof baseRevision === 'number'
        ? baseRevision
        : null;
  return { snapshotName, snapshotId, revision };
}

function readDotPath(root: unknown, dotPath: string): unknown {
  let cur: unknown = root;
  for (const part of dotPath.split('.').filter(Boolean)) {
    if (cur === null || cur === undefined) return undefined;
    if (Array.isArray(cur)) {
      const idx = Number(part);
      if (!Number.isInteger(idx) || idx < 0 || idx >= cur.length) return undefined;
      cur = cur[idx];
    } else if (typeof cur === 'object') {
      cur = (cur as Record<string, unknown>)[part];
    } else {
      return undefined;
    }
  }
  return cur;
}

function substituteTemplates(
  value: unknown,
  vars: Record<string, unknown>,
  stepOutputs: Record<string, unknown>,
): unknown {
  const resolveExpr = (expr: string): unknown => {
    const trimmed = expr.trim();
    if (trimmed.startsWith('vars.')) {
      const v = readDotPath(vars, trimmed.slice(5));
      if (v === undefined) throw new CliError('unresolved-template', `未定义变量 \${${trimmed}}`);
      return v;
    }
    if (trimmed.startsWith('steps.')) {
      const v = readDotPath(stepOutputs, trimmed.slice(6));
      if (v === undefined) throw new CliError('unresolved-template', `未找到步骤输出 \${${trimmed}}`);
      return v;
    }
    throw new CliError('invalid-template', `不支持的模板表达式 \${${trimmed}}`);
  };

  if (typeof value === 'string') {
    const whole = /^\$\{([^}]+)\}$/.exec(value);
    if (whole) return resolveExpr(whole[1]!);
    return value.replace(/\$\{([^}]+)\}/g, (_m, expr: string) => {
      const resolved = resolveExpr(expr);
      return typeof resolved === 'string' || typeof resolved === 'number' || typeof resolved === 'boolean'
        ? String(resolved)
        : JSON.stringify(resolved);
    });
  }
  if (Array.isArray(value)) return value.map((v) => substituteTemplates(v, vars, stepOutputs));
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = substituteTemplates(v, vars, stepOutputs);
    }
    return out;
  }
  return value;
}

// ── Help & Subcommands ────────────────────────────────────────────────────────

function helpText(): string {
  const version = readPackageVersion();
  return [
    `星火剪 (SparkCut) 命令行工具 scut v${version}`,
    '',
    '用法：scut <命令> [参数] [选项]',
    '',
    '常用命令：',
    '  status                         查看连接状态、数据目录与硬件编解码能力',
    '  projects [list|create|delete|restore|duplicate|rename|target]',
    '                                 管理 .zrjd2 工程生命周期',
    '  inspect [projectId] [--full]   只读免锁工程体检',
    '  frames [projectId]             静默渲染单帧 / 九宫格拼图 (--grid)',
    '  import <文件或目录...>         批量导入本地素材并去重入库',
    '  replace <新文件> [选项]        原位替换素材或时间轴片段（保留字幕、位置与效果）',
    '  batch <plan.json | ->          在单个编辑会话内执行批量编排（失败自动回滚）',
    '  export [projectId] --confirm-export',
    '                                 通过统一渲染引擎导出 MP4/HEVC/WebM/MP3/WAV（需显式确认）',
    '  session [list|begin|review|discard|recover]',
    '                                 管理单写者编辑会话与锁恢复',
    '  versions [list|create|save|restore|delete]',
    '                                 管理工程版本快照',
    '  tools [关键词]                 查询可用 MCP 工具与参数 Schema',
    '  call <工具名> [JSON参数]       直接调用任意 MCP 工具',
    '  mcp [--stdio | --http]         启动 MCP 服务（Stdio 或 Streamable HTTP）',
    '',
    '全局选项：',
    '  -p, --project <id>             指定目标工程 ID（支持前缀）',
    '      --offline                  强制走本地离线 SessionEngine',
    '      --json                     输出结构化 JSON',
    '      --data-dir <dir>           覆盖默认数据根目录（等效于 ZRJD2_DATA_DIR）',
    '      --profile <id>             使用隔离配置档位',
    '      --url <endpoint>           手动指定 HTTP MCP 地址',
    '      --token <token>            手动指定访问令牌',
    '      --force-cpu                强制使用 CPU 回退渲染（ZRJD_FORCE_CPU_RENDER=1）',
    '  -q, --quiet                    静默进度输出',
    '  -v, --version                  显示版本号',
    '  -h, --help                     显示帮助',
  ].join('\n');
}

function unwrapProjectList(raw: unknown): Array<Record<string, unknown>> {
  if (Array.isArray(raw)) return raw as Array<Record<string, unknown>>;
  if (raw && typeof raw === 'object') {
    const obj = raw as Record<string, unknown>;
    if (Array.isArray(obj.result)) return obj.result as Array<Record<string, unknown>>;
    if (Array.isArray(obj.projects)) return obj.projects as Array<Record<string, unknown>>;
  }
  return [];
}

async function resolveTargetProject(
  client: ToolClient,
  explicit: string | undefined,
): Promise<string> {
  if (explicit?.trim()) return explicit.trim();
  const status = await client.callTool<Record<string, unknown>>('zrjd_status', {});
  if (typeof status.activeProjectId === 'string' && status.activeProjectId) {
    return status.activeProjectId;
  }
  const rawProjects = await client.callTool<unknown>('list_projects', {});
  const projects = unwrapProjectList(rawProjects);
  if (projects.length > 0 && typeof projects[0]?.id === 'string' && projects[0].id) {
    return projects[0].id;
  }
  throw new CliError('missing-project', '未找到可用工程，请先执行 scut projects create 或传入 --project <id>。');
}

async function handleStatus(flags: ReadonlyMap<string, string | boolean>, asJson: boolean): Promise<void> {
  const { client, dataDir } = await createToolClient(flags);
  try {
    const status = await client.callTool<Record<string, unknown>>('zrjd_status', {});
    const payload = {
      ok: true,
      mode: client.mode,
      dataDir,
      ...(client.endpoint ? { endpoint: client.endpoint } : {}),
      ...(client.discoveryPath ? { discoveryPath: client.discoveryPath } : {}),
      status,
    };
    const human = [
      `星火剪状态：${client.mode === 'online-http' ? `已连接桌面服务 (${client.endpoint})` : '本地离线模式'}`,
      `数据目录：${dataDir}`,
      `可用工具数：${String(status.toolCount ?? ALL_MCP_TOOLS.length)}`,
      `当前工程：${String(status.activeProjectId ?? '（未绑定）')}`,
    ].join('\n');
    printOutput(payload, human, asJson);
  } finally {
    await client.close();
  }
}

async function handleProjects(parsed: ParsedArgs, asJson: boolean): Promise<void> {
  const { flags, positionals } = parsed;
  const sub = positionals[1] && !positionals[1].startsWith('-') ? positionals[1] : 'list';
  const { client } = await createToolClient(flags);
  try {
    if (sub === 'list') {
      const rawList = await client.callTool<unknown>('list_projects', {
        includeDeleted: flagBool(flags, 'deleted', 'include-deleted'),
      });
      const list = unwrapProjectList(rawList);
      const lines = list.length
        ? list.map((p) => `- ${String(p.id)} | ${String(p.name)} (r${String(p.revision ?? 0)}, ${String(p.updatedAt ?? '')})`)
        : ['（暂无工程）'];
      printOutput({ ok: true, count: list.length, projects: list }, lines.join('\n'), asJson);
      return;
    }
    if (sub === 'create') {
      const name = flagString(flags, 'name') ?? positionals[2] ?? '未命名工程';
      const res = await client.callTool<Record<string, unknown>>('create_project', {
        name,
        ...(flagString(flags, 'id') ? { id: flagString(flags, 'id') } : {}),
        ...(flagNumber(flags, 'width') ? { width: flagNumber(flags, 'width') } : {}),
        ...(flagNumber(flags, 'height') ? { height: flagNumber(flags, 'height') } : {}),
        ...(flagNumber(flags, 'fps') ? { fps: flagNumber(flags, 'fps') } : {}),
      });
      printOutput(res, `已创建工程：${String(res.name)} (id=${String(res.id)})`, asJson);
      return;
    }
    if (sub === 'delete') {
      const projectId = flagString(flags, 'project', 'p') ?? positionals[2];
      if (!projectId) throw new CliError('missing-project', '请指定要删除的工程 ID。');
      const res = await client.callTool<Record<string, unknown>>('delete_project', {
        projectId,
        permanent: flagBool(flags, 'permanent'),
        ...(flagString(flags, 'confirm-name') ? { expectedName: flagString(flags, 'confirm-name') } : {}),
        ...(flagBool(flags, 'force') ? { force: true } : {}),
      });
      printOutput(res, `已删除工程：${projectId}`, asJson);
      return;
    }
    if (sub === 'restore') {
      const projectId = flagString(flags, 'project', 'p') ?? positionals[2];
      if (!projectId) throw new CliError('missing-project', '请指定要恢复的工程 ID。');
      const res = await client.callTool<Record<string, unknown>>('restore_project', { projectId });
      printOutput(res, `已恢复工程：${String(res.name ?? projectId)}`, asJson);
      return;
    }
    if (sub === 'duplicate') {
      const projectId = flagString(flags, 'project', 'p') ?? positionals[2];
      const name = flagString(flags, 'name') ?? positionals[3];
      const res = await client.callTool<Record<string, unknown>>('duplicate_project', {
        ...(projectId ? { projectId } : {}),
        ...(name ? { name } : {}),
      });
      printOutput(res, `已复制工程：${String(res.name)} (newProjectId=${String(res.newProjectId)})`, asJson);
      return;
    }
    if (sub === 'rename') {
      const projectId = flagString(flags, 'project', 'p') ?? positionals[2];
      const name = flagString(flags, 'name') ?? positionals[3];
      if (!name) throw new CliError('missing-name', '请指定新的工程名称 (--name)。');
      const res = await client.callTool<Record<string, unknown>>('rename_project', {
        ...(projectId ? { projectId } : {}),
        name,
      });
      printOutput(res, `已重命名工程：${String(res.name)} (id=${String(res.id)})`, asJson);
      return;
    }
    if (sub === 'target') {
      const projectId = flagString(flags, 'project', 'p') ?? positionals[2];
      if (!projectId) throw new CliError('missing-project', '请指定目标工程 ID。');
      const res = await client.callTool<Record<string, unknown>>('target_project', {
        projectId,
        readOnly: flagBool(flags, 'read-only'),
      });
      printOutput(res, `已绑定工程：${String(res.projectId)}`, asJson);
      return;
    }
    throw new CliError('unknown-subcommand', `未知 projects 子命令：${sub}`);
  } finally {
    await client.close();
  }
}

async function handleInspect(parsed: ParsedArgs, asJson: boolean): Promise<void> {
  const { flags, positionals } = parsed;
  const { client } = await createToolClient(flags);
  try {
    const projectId = await resolveTargetProject(client, flagString(flags, 'project', 'p') ?? positionals[1]);
    await client.callTool('target_project', { projectId, readOnly: true });
    const digest = await client.callTool<Record<string, unknown>>('read_project', {
      projectId,
      view: 'inspect',
      maxCaptionWidth: flagNumber(flags, 'max-width') ?? 22,
      ...(flagString(flags, 'timeline') ? { timelineId: flagString(flags, 'timeline') } : {}),
      ...(flagString(flags, 'caption-track') ? { captionTrackId: flagString(flags, 'caption-track') } : {}),
      includeTimelineList: true,
    });
    const tl = (digest.timeline ?? {}) as Record<string, unknown>;
    const cap = (digest.captions ?? {}) as Record<string, unknown>;
    const capWarnings = Array.isArray(cap.warnings) ? (cap.warnings as unknown[]).map(String) : [];
    const human = [
      `工程体检：${String(digest.projectName ?? projectId)} (${projectId}, r${String(digest.revision ?? 0)})`,
      `时间轴：${String(tl.id)} | ${String(tl.width)}x${String(tl.height)} @ ${String(tl.fps)}fps | ${String(tl.totalFrames)}f (${String(tl.durationSeconds)}s)`,
      `片段总数：${String(tl.totalItemCount ?? 0)} | 媒体库：${String((digest.mediaPool as Record<string, unknown> | undefined)?.assetCount ?? 0)} 个`,
      `字幕检查：${String(cap.cueCount ?? 0)} 条 | 模式=${String(cap.pacing ?? '-')} | 超宽=${String(cap.overWidthCount ?? 0)} | 黑场拖尾=${String(cap.lingerOverGapCount ?? 0)}`,
      ...capWarnings.map((w) => `  ⚠ ${w}`),
    ].join('\n');
    printOutput(digest, human, asJson);
  } finally {
    await client.close();
  }
}

async function handleFrames(parsed: ParsedArgs, asJson: boolean): Promise<void> {
  const { flags, positionals } = parsed;
  const { client } = await createToolClient(flags);
  try {
    const projectFile = flagString(flags, 'project-file');
    const explicitProj = flagString(flags, 'project', 'p') ?? positionals[1];
    const projectId = projectFile ? explicitProj : await resolveTargetProject(client, explicitProj);
    const res = await client.callTool<Record<string, unknown>>('export_preview_frames', {
      ...(projectId ? { projectId } : {}),
      ...(projectFile ? { projectFile: path.resolve(projectFile) } : {}),
      ...(flagString(flags, 'timeline') ? { timelineId: flagString(flags, 'timeline') } : {}),
      ...(parseNumberList(flagString(flags, 'frames')) ? { frames: parseNumberList(flagString(flags, 'frames')) } : {}),
      ...(parseNumberList(flagString(flags, 'seconds')) ? { seconds: parseNumberList(flagString(flags, 'seconds')) } : {}),
      ...(flagNumber(flags, 'from') !== undefined ? { fromSeconds: flagNumber(flags, 'from') } : {}),
      ...(flagNumber(flags, 'to') !== undefined ? { toSeconds: flagNumber(flags, 'to') } : {}),
      ...(flagNumber(flags, 'count') !== undefined ? { count: flagNumber(flags, 'count') } : {}),
      ...(flagString(flags, 'format') ? { format: flagString(flags, 'format') } : {}),
      ...(flagString(flags, 'out') ? { outputDir: path.resolve(flagString(flags, 'out')!) } : {}),
      grid: flagBool(flags, 'grid'),
      fullResolution: !flagBool(flags, 'preview-res'),
      forceCpu: flagBool(flags, 'force-cpu'),
    });
    const files = Array.isArray(res.files) ? res.files : [];
    const human = [
      `静默抽帧完成（backend=${String(res.renderBackend ?? '-')}）：共 ${files.length} 帧`,
      ...(typeof res.outputDir === 'string' ? [`输出目录：${res.outputDir}`] : []),
      ...(typeof res.gridPath === 'string' ? [`拼图文件：${res.gridPath}`] : []),
    ].join('\n');
    printOutput(res, human, asJson);
  } finally {
    await client.close();
  }
}

async function handleImport(parsed: ParsedArgs, asJson: boolean): Promise<void> {
  const { flags, positionals } = parsed;
  const inputPaths = positionals.slice(1);
  const manifestPath = flagString(flags, 'manifest');
  const recursive = flagBool(flags, 'recursive');
  const extRaw = flagString(flags, 'ext');
  const allowedExts = extRaw
    ? new Set(extRaw.split(',').map((s) => (s.trim().startsWith('.') ? s.trim().toLowerCase() : `.${s.trim().toLowerCase()}`)))
    : null;

  const rawList = [...inputPaths];
  if (manifestPath) {
    const parsedManifest = JSON.parse(await readFile(path.resolve(manifestPath), 'utf8')) as unknown;
    const arr = Array.isArray(parsedManifest)
      ? parsedManifest
      : parsedManifest && typeof parsedManifest === 'object' && Array.isArray((parsedManifest as { paths?: unknown[] }).paths)
        ? (parsedManifest as { paths: unknown[] }).paths
        : [];
    for (const entry of arr) {
      if (typeof entry === 'string' && entry.trim()) rawList.push(entry.trim());
    }
  }
  if (!rawList.length) {
    throw new CliError('missing-paths', '请提供至少一个本地文件、文件夹或 --manifest。');
  }

  const effectiveExts = allowedExts ?? SUPPORTED_MEDIA_EXTS;
  const files: string[] = [];
  const visitedRealDirs = new Set<string>();
  const collectDir = async (dir: string) => {
    let realDir: string;
    try {
      realDir = await realpath(dir);
    } catch {
      return;
    }
    if (visitedRealDirs.has(realDir)) return;
    visitedRealDirs.add(realDir);
    const entries = await readdir(dir, { withFileTypes: true });
    for (const e of entries) {
      if (IGNORED_FOLDER_NAMES.has(e.name)) continue;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (recursive) await collectDir(full);
      } else if (e.isSymbolicLink()) {
        try {
          const st = await stat(full);
          if (st.isDirectory()) {
            if (recursive) await collectDir(full);
          } else if (st.isFile() && effectiveExts.has(path.extname(e.name).toLowerCase())) {
            files.push(full);
          }
        } catch {
          // Skip broken symlinks
        }
      } else if (e.isFile()) {
        if (effectiveExts.has(path.extname(e.name).toLowerCase())) {
          files.push(full);
        }
      }
    }
  };
  for (const item of rawList) {
    const abs = path.resolve(item);
    if (!existsSync(abs)) throw new CliError('path-not-found', `路径不存在：${abs}`);
    if (statSync(abs).isDirectory()) await collectDir(abs);
    else files.push(abs);
  }

  const { client } = await createToolClient(flags);
  try {
    const projectId = await resolveTargetProject(client, flagString(flags, 'project', 'p'));
    const { result: res, reviewResult } = await withEditSession(
      client,
      projectId,
      {
        summary: 'scut import',
        commitSummary: `scut import (${files.length} files)`,
        dryRun: flagBool(flags, 'dry-run'),
        noCommit: flagBool(flags, 'no-commit'),
      },
      async ({ editSessionId }) =>
        client.callTool<Record<string, unknown>>('import_assets', {
          paths: files,
          editSessionId,
        }),
    );
    const enriched =
      reviewResult && typeof reviewResult.revision === 'number'
        ? { ...res, revision: reviewResult.revision }
        : res;
    const outPath = flagString(flags, 'out');
    if (outPath) {
      await writeFile(path.resolve(outPath), JSON.stringify(enriched, null, 2), 'utf8');
    }
    printOutput(enriched, `素材导入完成：请求 ${files.length} 个，结果：${JSON.stringify(enriched)}`, asJson);
  } finally {
    await client.close();
  }
}

async function handleReplace(parsed: ParsedArgs, asJson: boolean): Promise<void> {
  const { flags, positionals } = parsed;
  const newPathRaw = positionals[1];
  if (!newPathRaw) {
    throw new CliError('missing-path', '请指定要替换成的新素材文件路径，例如：scut replace new_vo.wav --track A1');
  }
  const absNewPath = path.resolve(newPathRaw);
  if (!existsSync(absNewPath)) {
    throw new CliError('path-not-found', `新素材文件不存在：${absNewPath}`);
  }

  const assetId = flagString(flags, 'asset', 'id');
  const itemId = flagString(flags, 'clip');
  const track = flagString(flags, 'track');
  const oldSrc = flagString(flags, 'old');
  if (!assetId && !itemId && !track && !oldSrc) {
    throw new CliError('missing-target', '请指定定位方式：--track <轨道>、--clip <片段ID>、--asset <素材ID> 或 --old <旧文件>');
  }

  const { client } = await createToolClient(flags);
  try {
    const projectId = await resolveTargetProject(client, flagString(flags, 'project', 'p'));
    const dryRun = flagBool(flags, 'dry-run');
    const noCommit = flagBool(flags, 'no-commit');
    const snapshotName = flagString(flags, 'snapshot');
    const summaryArg = flagString(flags, 'summary');

    const {
      result: { snapshotResult, replaceRes },
      editSessionId,
      baseRevision,
      committed,
      reviewResult,
    } = await withEditSession(
      client,
      projectId,
      {
        summary: summaryArg ?? `scut replace ${path.basename(absNewPath)}`,
        commitSummary: summaryArg ?? `scut replace -> ${path.basename(absNewPath)}`,
        dryRun,
        noCommit,
      },
      async ({ editSessionId: sid }) => {
        let snapRes: Record<string, unknown> | null = null;
        if (snapshotName && !dryRun) {
          snapRes = await client.callTool<Record<string, unknown>>('manage_versions', {
            action: 'save',
            name: snapshotName,
            editSessionId: sid,
          });
        }
        const repRes = await client.callTool<Record<string, unknown>>('replace_asset', {
          path: absNewPath,
          ...(assetId ? { assetId } : {}),
          ...(itemId ? { itemId } : {}),
          ...(track ? { track } : {}),
          ...(oldSrc ? { oldSrc } : {}),
          ...(flagString(flags, 'timeline') ? { timelineId: flagString(flags, 'timeline') } : {}),
          ...(flagString(flags, 'scope') ? { scope: flagString(flags, 'scope') } : {}),
          ...(flagString(flags, 'sync-duration') ? { syncDuration: flagString(flags, 'sync-duration') } : {}),
          ...(flagString(flags, 'name') ? { name: flagString(flags, 'name') } : {}),
          ...(flagBool(flags, 'preserve-name') ? { preserveName: true } : {}),
          editSessionId: sid,
        });
        return { snapshotResult: snapRes, replaceRes: repRes };
      },
    );

    const {
      snapshotName: resolvedSnapshotName,
      snapshotId: resolvedSnapshotId,
      revision: resolvedRevision,
    } = extractSnapshotMeta(snapshotResult, reviewResult, baseRevision);

    const out = {
      ...replaceRes,
      projectId,
      revision: resolvedRevision,
      snapshotName: resolvedSnapshotName,
      snapshotId: resolvedSnapshotId,
      committed,
      dryRun,
      editSessionId,
      ...(snapshotResult ? { snapshot: snapshotResult } : {}),
      ...(reviewResult ? { reviewResult } : {}),
    };
    const delta = Number(replaceRes.durationDeltaFrames ?? 0);
    const deltaStr = delta === 0 ? '时长不变' : `时长变化 ${delta > 0 ? `+${delta}` : delta} 帧`;
    const human = [
      `原位替换完成：${String(replaceRes.oldSrc ?? '-')} -> ${String(replaceRes.newSrc ?? absNewPath)}`,
      `影响片段：${String(replaceRes.updatedClipCount ?? 0)} 个 (${deltaStr}) | committed=${committed}${resolvedRevision !== null ? ` | revision=r${resolvedRevision}` : ''}${resolvedSnapshotName ? ` | snapshot=${resolvedSnapshotName}` : ''}`,
    ].join('\n');
    printOutput(out, human, asJson);
  } finally {
    await client.close();
  }
}

async function handleBatch(parsed: ParsedArgs, asJson: boolean): Promise<void> {
  const { flags, positionals } = parsed;
  const planPath = positionals[1] ?? (flagBool(flags, 'stdin') ? '-' : undefined);
  if (!planPath) {
    throw new CliError('missing-plan', '请指定批处理计划文件，例如：scut batch plan.json');
  }

  let rawText: string;
  if (planPath === '-') {
    const chunks: Buffer[] = [];
    for await (const chunk of process.stdin) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
    }
    rawText = Buffer.concat(chunks).toString('utf8');
  } else {
    rawText = await readFile(path.resolve(planPath), 'utf8');
  }
  const plan = JSON.parse(rawText) as BatchPlan;
  if (!Array.isArray(plan.steps) || !plan.steps.length) {
    throw new CliError('invalid-plan', '批处理计划的 steps 必须是非空数组。');
  }

  const allowExport = flagBool(flags, 'allow-export');
  if (!allowExport) {
    const blocked = plan.steps.find((s) => s.tool === 'submit_export' || s.tool === 'submit_render_job');
    if (blocked) {
      throw new CliError('export-blocked', `计划包含导出工具 "${blocked.tool}"，请显式附加 --allow-export。`);
    }
  }

  const { client } = await createToolClient(flags, { cliConfirmExport: allowExport });
  try {
    const projectId = await resolveTargetProject(client, flagString(flags, 'project', 'p') ?? plan.projectId);
    const dryRun = flagBool(flags, 'dry-run');
    const noCommit = flagBool(flags, 'no-commit') || plan.commit === false;

    const {
      result: { latestSnapshot, stepResults },
      editSessionId,
      baseRevision,
      committed,
      reviewResult,
    } = await withEditSession(
      client,
      projectId,
      {
        summary: plan.summary ?? 'scut batch',
        commitSummary: plan.summary ?? `scut batch (${plan.steps.length} steps)`,
        dryRun,
        noCommit,
      },
      async ({ editSessionId: sid }) => {
        let preSnapshotResult: Record<string, unknown> | null = null;
        let stepSnapshotResult: Record<string, unknown> | null = null;
        let postSnapshotResult: Record<string, unknown> | null = null;

        const snapshotName = flagString(flags, 'snapshot') ?? plan.saveVersionBefore;
        if (snapshotName && !dryRun) {
          preSnapshotResult = await client.callTool<Record<string, unknown>>('manage_versions', {
            action: 'save',
            name: snapshotName,
            editSessionId: sid,
          });
        }

        const vars = plan.vars ?? {};
        const stepOutputs: Record<string, unknown> = {};
        const results: Array<Record<string, unknown>> = [];
        const quiet = flagBool(flags, 'quiet', 'q') || asJson;

        for (let i = 0; i < plan.steps.length; i += 1) {
          const step = plan.steps[i]!;
          const t0 = Date.now();
          try {
            const subArgs = step.args
              ? (substituteTemplates(step.args, vars, stepOutputs) as Record<string, unknown>)
              : {};
            const callArgs: Record<string, unknown> = { ...subArgs };
            if (!CONTROL_TOOLS_NO_SESSION.has(step.tool) && callArgs.editSessionId === undefined) {
              callArgs.editSessionId = sid;
            }
            const output = await client.callTool(step.tool, callArgs);
            if (step.id) stepOutputs[step.id] = output;
            if (
              step.tool === 'manage_versions' &&
              callArgs.action === 'save' &&
              output &&
              typeof output === 'object'
            ) {
              stepSnapshotResult = output as Record<string, unknown>;
            }
            const durationMs = Date.now() - t0;
            results.push({ index: i + 1, id: step.id ?? null, tool: step.tool, ok: true, durationMs, result: output });
            if (!quiet) process.stderr.write(`[${i + 1}/${plan.steps.length}] ${step.tool} ok (${durationMs}ms)\n`);
          } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            results.push({ index: i + 1, id: step.id ?? null, tool: step.tool, ok: false, error: message });
            if (!step.continueOnError) {
              throw new CliError('batch-step-failed', `第 ${i + 1} 步 (${step.tool}) 失败，已回滚草稿：${message}`);
            }
          }
        }

        const postSnapshotName = flagString(flags, 'snapshot-after') ?? plan.saveVersionAfter;
        if (postSnapshotName && !dryRun) {
          postSnapshotResult = await client.callTool<Record<string, unknown>>('manage_versions', {
            action: 'save',
            name: postSnapshotName,
            editSessionId: sid,
          });
        }

        return {
          latestSnapshot: postSnapshotResult ?? stepSnapshotResult ?? preSnapshotResult,
          stepResults: results,
        };
      },
    );

    const {
      snapshotName: resolvedSnapshotName,
      snapshotId: resolvedSnapshotId,
      revision: resolvedRevision,
    } = extractSnapshotMeta(latestSnapshot, reviewResult, baseRevision);
    const resolvedUpdatedAt =
      reviewResult && typeof reviewResult.updatedAt === 'string' ? reviewResult.updatedAt : null;

    const result = {
      ok: true,
      projectId,
      revision: resolvedRevision,
      updatedAt: resolvedUpdatedAt,
      snapshotName: resolvedSnapshotName,
      snapshotId: resolvedSnapshotId,
      committed,
      dryRun,
      editSessionId,
      completedSteps: stepResults.filter((s) => s.ok).length,
      totalSteps: plan.steps.length,
      steps: stepResults,
      ...(latestSnapshot ? { snapshot: latestSnapshot } : {}),
      ...(reviewResult ? { reviewResult } : {}),
    };
    const summaryParts = [
      `批处理完成：${result.completedSteps}/${result.totalSteps} 步成功`,
      `committed=${committed}`,
      ...(resolvedRevision !== null ? [`revision=r${resolvedRevision}`] : []),
      ...(resolvedSnapshotName ? [`snapshot=${resolvedSnapshotName}`] : []),
    ];
    printOutput(result, summaryParts.join(' | '), asJson);
  } finally {
    await client.close();
  }
}

async function handleExport(parsed: ParsedArgs, asJson: boolean): Promise<void> {
  const { flags, positionals } = parsed;
  let confirmed = flagBool(flags, 'confirm-export');
  if (!confirmed && process.stdin.isTTY && process.stdout.isTTY && !asJson && !flagBool(flags, 'quiet')) {
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    try {
      const answer = await rl.question('确认执行正式成片导出？此操作将输出正式成片文件 [y/N]: ');
      confirmed = /^y(es)?$/i.test(answer.trim());
    } finally {
      rl.close();
    }
  }
  if (!confirmed) {
    throw new CliError(
      EXPORT_REQUIRES_USER_CONFIRM,
      'CLI 正式导出需要显式传入 --confirm-export（或在交互终端输入 y 确认）。若仅做画面验收，请改用 scut frames 抽帧命令。',
    );
  }

  const explicitUrl = flagString(flags, 'url') ?? process.env.ZRJD_URL?.trim();
  const { client, dataDir } = await createToolClient(flags, { cliConfirmExport: confirmed });
  try {
    const projectId = await resolveTargetProject(client, flagString(flags, 'project', 'p') ?? positionals[1]);
    const codec = flagString(flags, 'codec') ?? 'h264';
    const format = codec === 'mp3' || codec === 'wav' ? 'audio' : 'video';
    const hw = flagString(flags, 'hw') ?? 'auto';
    const outPath = flagString(flags, 'out');
    const exportArgs = {
      projectId,
      format,
      codec,
      hw,
      forceCpu: flagBool(flags, 'force-cpu'),
      ...(flagString(flags, 'timeline') ? { timelineId: flagString(flags, 'timeline') } : {}),
      ...(flagString(flags, 'resolution') ? { resolution: flagString(flags, 'resolution') } : {}),
      ...(flagNumber(flags, 'fps') ? { fps: flagNumber(flags, 'fps') } : {}),
      ...(outPath ? { outputPath: path.resolve(outPath) } : {}),
    };

    let res: Record<string, unknown>;
    try {
      res = await client.callTool<Record<string, unknown>>('submit_export', exportArgs);
    } catch (err) {
      if (client.mode === 'online-http' && !explicitUrl && isExportRequiresUserConfirmError(err)) {
        const localEngine = new SessionEngine({ dataDir });
        try {
          res = (await localEngine.executeTool('submit_export', exportArgs, 'cli', {
            cliConfirmExport: true,
          })) as Record<string, unknown>;
        } finally {
          localEngine.exportRunner.dispose();
        }
      } else {
        throw err;
      }
    }

    const human = [
      `导出完成：${String(res.outputPath ?? '-')}`,
      `渲染后端：${String(res.renderBackend ?? '-')} | 编码：${String(res.videoCodecUsed ?? res.audioCodecUsed ?? codec)}`,
      `文件大小：${String(res.bytes ?? '-')} bytes`,
    ].join('\n');
    printOutput(res, human, asJson);
  } finally {
    await client.close();
  }
}

async function handleSession(parsed: ParsedArgs, asJson: boolean): Promise<void> {
  const { flags, positionals } = parsed;
  const sub = positionals[1] && !positionals[1].startsWith('-') ? positionals[1] : 'list';
  const { client } = await createToolClient(flags);
  try {
    const projectId = await resolveTargetProject(client, flagString(flags, 'project', 'p'));
    if (sub === 'list') {
      const res = await client.callTool('list_edit_sessions', { projectId });
      printOutput(res, JSON.stringify(res, null, 2), asJson);
      return;
    }
    if (sub === 'begin') {
      const res = await client.callTool<Record<string, unknown>>('begin_edit_session', {
        projectId,
        owner: flagString(flags, 'owner') ?? 'cli',
        ...(flagString(flags, 'summary') ? { summary: flagString(flags, 'summary') } : {}),
      });
      printOutput(res, `已开启编辑会话：${String(res.editSessionId)}`, asJson);
      return;
    }
    const editSessionId = flagString(flags, 'session', 'edit-session') ?? positionals[2];
    if (sub === 'review') {
      const res = await client.callTool('review_edit_session', {
        ...(editSessionId ? { editSessionId } : {}),
        ...(flagString(flags, 'summary') ? { summary: flagString(flags, 'summary') } : {}),
      });
      printOutput(res, `已提交会话：${editSessionId ?? 'active'}`, asJson);
      return;
    }
    if (sub === 'discard') {
      const res = await client.callTool('discard_edit_session', {
        ...(editSessionId ? { editSessionId } : {}),
      });
      printOutput(res, `已撤销会话：${editSessionId ?? 'active'}`, asJson);
      return;
    }
    if (sub === 'recover') {
      const res = await client.callTool('recover_edit_session', {
        projectId,
        ...(editSessionId ? { editSessionId } : {}),
        action: flagString(flags, 'action') ?? 'unlock',
        force: flagBool(flags, 'force'),
      });
      printOutput(res, `锁恢复完成：${JSON.stringify(res)}`, asJson);
      return;
    }
    throw new CliError('unknown-subcommand', `未知 session 子命令：${sub}`);
  } finally {
    await client.close();
  }
}

async function handleVersions(parsed: ParsedArgs, asJson: boolean): Promise<void> {
  const { flags, positionals } = parsed;
  const sub = positionals[1] && !positionals[1].startsWith('-') ? positionals[1] : 'list';
  const { client } = await createToolClient(flags);
  try {
    const projectId = await resolveTargetProject(client, flagString(flags, 'project', 'p'));
    if (sub === 'list') {
      await client.callTool('target_project', { projectId, readOnly: true });
      const res = await client.callTool('manage_versions', { action: 'list', projectId });
      printOutput(res, JSON.stringify(res, null, 2), asJson);
      return;
    }
    await withEditSession(
      client,
      projectId,
      { summary: `scut versions ${sub}`, noCommit: true },
      async (session) => {
        if (sub === 'create' || sub === 'save') {
          const name = flagString(flags, 'name') ?? positionals[2] ?? `zrjd-${new Date().toISOString().slice(0, 19)}`;
          const res = await client.callTool('manage_versions', {
            action: 'save',
            name,
            editSessionId: session.editSessionId,
          });
          await session.abort();
          printOutput(res, `已创建版本快照：${name}`, asJson);
          return;
        }
        if (sub === 'restore' || sub === 'delete') {
          const versionId = flagString(flags, 'id') ?? positionals[2];
          if (!versionId) throw new CliError('missing-version', '请指定版本快照 ID。');
          const confirm = sub === 'restore' && flagBool(flags, 'yes', 'confirm');
          const res = await client.callTool<Record<string, unknown>>('manage_versions', {
            action: sub,
            versionId,
            ...(sub === 'restore' ? { confirm } : {}),
            editSessionId: session.editSessionId,
          });
          if (sub === 'restore' && res.ok === true) {
            await session.commit(`restore ${versionId}`);
          } else {
            await session.abort();
            if (sub === 'restore' && res.needsConfirm) {
              throw new CliError('confirm-required', '恢复版本快照将覆盖当前工程，请附加 --yes 或 --confirm 确认。');
            }
          }
          printOutput(res, `版本操作 (${sub}) 完成：${versionId}`, asJson);
          return;
        }
        throw new CliError('unknown-subcommand', `未知 versions 子命令：${sub}`);
      },
    );
  } finally {
    await client.close();
  }
}

async function handleTools(parsed: ParsedArgs, asJson: boolean): Promise<void> {
  const { flags, positionals } = parsed;
  const schemaTarget = flagString(flags, 'schema');
  const query = flagString(flags, 'query') ?? positionals[1] ?? '';
  if (schemaTarget) {
    const found = ALL_MCP_TOOLS.find((t) => t.name === schemaTarget);
    if (!found) throw new CliError('tool-not-found', `未找到工具：${schemaTarget}`);
    printOutput(found, JSON.stringify(found, null, 2), asJson);
    return;
  }
  const matches = searchToolCatalog({ query, limit: 100 });
  const lines = matches.map((m) => `- ${m.name} [${m.category}]: ${m.description.slice(0, 100)}`);
  printOutput({ ok: true, count: matches.length, tools: matches }, `共 ${matches.length} 个工具：\n${lines.join('\n')}`, asJson);
}

async function handleCall(parsed: ParsedArgs, asJson: boolean): Promise<void> {
  const { flags, positionals } = parsed;
  const toolName = positionals[1];
  if (!toolName) throw new CliError('missing-tool', '请指定工具名，例如：scut call read_timeline "{}"');

  let args: Record<string, unknown> = {};
  const argsFile = flagString(flags, 'args-file');
  if (argsFile) {
    args = JSON.parse(await readFile(path.resolve(argsFile), 'utf8')) as Record<string, unknown>;
  } else if (flagBool(flags, 'stdin') || positionals[2] === '-') {
    const chunks: Buffer[] = [];
    for await (const chunk of process.stdin) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
    }
    const raw = Buffer.concat(chunks).toString('utf8').trim();
    args = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
  } else if (positionals[2]) {
    args = JSON.parse(positionals[2]) as Record<string, unknown>;
  }

  const { client } = await createToolClient(flags);
  try {
    const projectId = flagString(flags, 'project', 'p');
    if (projectId) {
      await client.callTool('target_project', {
        projectId,
        readOnly: flagBool(flags, 'read-only') || READ_ONLY_TOOLS.has(toolName),
      });
    }
    const finalArgs: Record<string, unknown> = {
      ...args,
      ...(flagBool(flags, 'auto-commit') ? { autoCommit: true } : {}),
      ...(flagString(flags, 'edit-session') ? { editSessionId: flagString(flags, 'edit-session') } : {}),
    };
    const res = await client.callTool(toolName, finalArgs);
    printOutput(res, null, asJson);
  } finally {
    await client.close();
  }
}

async function handleMcp(parsed: ParsedArgs): Promise<void> {
  const { flags } = parsed;
  if (flagBool(flags, 'force-cpu')) {
    process.env.ZRJD_FORCE_CPU_RENDER = '1';
  }
  const explicitDataDir = flagString(flags, 'data-dir');
  const profile = flagString(flags, 'profile');
  const baseRoot = resolveDataRoot(explicitDataDir);
  const dataDir = profile ? path.join(baseRoot, 'dev-profiles', profile) : baseRoot;
  const engine = new SessionEngine({ dataDir });
  const isHttp = flagBool(flags, 'http');

  if (isHttp) {
    const port = flagNumber(flags, 'port') ?? 0;
    const host = flagString(flags, 'host') ?? '127.0.0.1';
    const token = flagString(flags, 'token');
    const handle = await startHttpMcpServer(engine, {
      port,
      host,
      token,
      writeDiscovery: true,
      appVersion: readPackageVersion(),
    });
    process.stdout.write(
      `${JSON.stringify({ ok: true, transport: 'http', endpoint: handle.endpoint, discoveryPath: handle.discoveryPath, pid: process.pid })}\n`,
    );
    const shutdown = async () => {
      await handle.close();
      engine.exportRunner.dispose();
      await aiWorkerSupervisor.disposeAll();
      process.exit(0);
    };
    process.on('SIGINT', () => { void shutdown(); });
    process.on('SIGTERM', () => { void shutdown(); });
    return;
  }

  await startStdioMcpServer(engine);
}

async function main(): Promise<void> {
  const parsed = parseArgv(process.argv.slice(2));
  const asJson = flagBool(parsed.flags, 'json');

  if (flagBool(parsed.flags, 'version', 'v') && (!parsed.command || parsed.command === 'version')) {
    process.stdout.write(`scut v${readPackageVersion()}\n`);
    return;
  }
  if (parsed.command === 'version') {
    process.stdout.write(`scut v${readPackageVersion()}\n`);
    return;
  }
  if (!parsed.command || parsed.command === 'help' || flagBool(parsed.flags, 'help', 'h')) {
    process.stdout.write(`${helpText()}\n`);
    return;
  }

  switch (parsed.command) {
    case 'status':
      await handleStatus(parsed.flags, asJson);
      return;
    case 'projects':
      await handleProjects(parsed, asJson);
      return;
    case 'inspect':
      await handleInspect(parsed, asJson);
      return;
    case 'frames':
      await handleFrames(parsed, asJson);
      return;
    case 'import':
      await handleImport(parsed, asJson);
      return;
    case 'replace':
      await handleReplace(parsed, asJson);
      return;
    case 'batch':
      await handleBatch(parsed, asJson);
      return;
    case 'export':
      await handleExport(parsed, asJson);
      return;
    case 'session':
      await handleSession(parsed, asJson);
      return;
    case 'versions':
      await handleVersions(parsed, asJson);
      return;
    case 'tools':
      await handleTools(parsed, asJson);
      return;
    case 'call':
      await handleCall(parsed, asJson);
      return;
    case 'mcp':
      await handleMcp(parsed);
      return;
    default:
      throw new CliError('unknown-command', `未知命令 "${parsed.command}"，运行 scut --help 查看可用命令。`);
  }
}

main().catch((err) => {
  const asJson = process.argv.includes('--json');
  const code =
    err instanceof CliError
      ? err.code
      : isExportRequiresUserConfirmError(err)
        ? EXPORT_REQUIRES_USER_CONFIRM
        : 'unexpected-error';
  const message = err instanceof Error ? err.message : String(err);
  if (asJson) {
    process.stderr.write(`${JSON.stringify({ ok: false, code, error: message }, null, 2)}\n`);
  } else {
    process.stderr.write(`错误 [${code}]: ${message}\n`);
  }
  process.exit(1);
});
