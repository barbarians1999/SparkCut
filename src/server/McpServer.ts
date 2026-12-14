import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { unlink } from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import path from 'node:path';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';
import type { SessionOwner } from '../core/contracts';
import { isPidAlive, atomicWriteFile } from '../core/projectStore';
import type { SessionEngine } from './SessionEngine';
import { ALL_MCP_TOOLS } from './toolCatalog';

export interface DiscoveryInfo {
  readonly app: 'zuoren-jiandao-2';
  readonly appVersion: string;
  readonly pid: number;
  readonly role: 'desktop-primary' | 'headless';
  readonly endpoint: string;
  readonly token: string;
  readonly startedAt: string;
  readonly editorBaseUrl?: string;
}

export interface HttpMcpServerOptions {
  readonly port?: number;
  readonly host?: string;
  readonly token?: string;
  readonly writeDiscovery?: boolean;
  readonly appVersion?: string;
  readonly owner?: SessionOwner;
  readonly role?: 'desktop-primary' | 'headless';
  readonly editorBaseUrl?: string;
}

export interface HttpMcpServerHandle {
  readonly endpoint: string;
  readonly port: number;
  readonly token: string;
  readonly discoveryPath: string;
  readonly role: 'desktop-primary' | 'headless';
  readonly wroteDiscovery: boolean;
  close(): Promise<void>;
}

const MAX_POST_BYTES = 4 * 1024 * 1024;
const SESSION_IDLE_MS = 60 * 60 * 1000;
const SESSION_LIMIT = 64;

function readPackageVersion(): string {
  const candidates = [
    path.join(process.cwd(), 'package.json'),
    path.resolve(import.meta.dirname ?? process.cwd(), '../../package.json'),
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
  return '0.2.0';
}

function toStructuredObject(value: unknown): Record<string, unknown> {
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return { result: value };
}

export function createMcpProtocolServer(
  engine: SessionEngine,
  owner: SessionOwner = 'mcp',
): Server {
  const appVersion = readPackageVersion();
  const server = new Server(
    { name: 'zuoren-jiandao-2', version: appVersion },
    {
      capabilities: {
        tools: { listChanged: false },
      },
      instructions:
        'SparkCut (星火剪) MCP server. Use begin_edit_session -> mutations -> review_edit_session for safe atomic project edits, or read_project/read_timeline/export_preview_frames for lockless inspection.',
    },
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: [...ALL_MCP_TOOLS],
  }));

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const toolName = request.params.name;
    const rawArgs = request.params.arguments;
    const args =
      rawArgs !== null && typeof rawArgs === 'object' && !Array.isArray(rawArgs)
        ? (rawArgs as Record<string, unknown>)
        : {};
    try {
      const result = await engine.executeTool(toolName, args, owner);
      const structured = toStructuredObject(result);
      return {
        content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
        structuredContent: structured,
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const errObj = { ok: false, error: message, tool: toolName };
      return {
        isError: true,
        content: [{ type: 'text', text: JSON.stringify(errObj, null, 2) }],
        structuredContent: errObj,
      };
    }
  });

  return server;
}

export async function startStdioMcpServer(
  engine: SessionEngine,
): Promise<{ server: Server; close: () => Promise<void> }> {
  const server = createMcpProtocolServer(engine, 'mcp');
  const transport = new StdioServerTransport();
  await server.connect(transport);
  return {
    server,
    close: async () => {
      await server.close();
    },
  };
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(body));
}

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    bytes += buf.length;
    if (bytes > MAX_POST_BYTES) {
      throw new Error('Request body exceeds 4 MiB limit');
    }
    chunks.push(buf);
  }
  if (bytes === 0) throw new Error('Empty request body');
  return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
}

interface ActiveHttpMcpSession {
  id: string;
  server: Server;
  transport: StreamableHTTPServerTransport;
  lastUsed: number;
}

export function getDiscoveryPath(dataDir: string): string {
  return path.join(dataDir, 'discovery.json');
}

async function isDiscoveryEndpointHealthy(endpoint: string, timeoutMs = 500): Promise<boolean> {
  try {
    const healthUrl = new URL('/health', endpoint).toString();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    timer.unref?.();
    try {
      const res = await fetch(healthUrl, {
        method: 'GET',
        signal: controller.signal,
      });
      return res.status === 200;
    } finally {
      clearTimeout(timer);
    }
  } catch {
    return false;
  }
}

export async function startHttpMcpServer(
  engine: SessionEngine,
  options: HttpMcpServerOptions = {},
): Promise<HttpMcpServerHandle> {
  const host = options.host ?? '127.0.0.1';
  const token = options.token?.trim() || randomBytes(24).toString('hex');
  const appVersion = options.appVersion ?? readPackageVersion();
  const owner = options.owner ?? 'mcp';
  const discoveryPath = getDiscoveryPath(engine.dataDir);
  const sessions = new Map<string, ActiveHttpMcpSession>();

  const pruneSessions = () => {
    const now = Date.now();
    for (const [id, sess] of sessions) {
      if (now - sess.lastUsed > SESSION_IDLE_MS) {
        sessions.delete(id);
        void sess.server.close().catch(() => {});
      }
    }
    if (sessions.size > SESSION_LIMIT) {
      const oldest = [...sessions.entries()].sort((a, b) => a[1].lastUsed - b[1].lastUsed);
      for (const [id, sess] of oldest.slice(0, sessions.size - SESSION_LIMIT)) {
        sessions.delete(id);
        void sess.server.close().catch(() => {});
      }
    }
  };

  const pruneTimer = setInterval(pruneSessions, 5 * 60 * 1000);
  pruneTimer.unref?.();

  const checkAuth = (req: IncomingMessage): boolean => {
    const auth = req.headers.authorization;
    if (!auth) return false;
    const prefix = 'Bearer ';
    if (!auth.startsWith(prefix)) return false;
    return auth.slice(prefix.length).trim() === token;
  };

  const httpServer = createServer(async (req, res) => {
    try {
      const urlHost = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
      const url = new URL(req.url ?? '/', `http://${urlHost}`);

      if (req.method === 'GET' && url.pathname === '/health') {
        sendJson(res, 200, { ok: true, app: 'zuoren-jiandao-2', version: appVersion, pid: process.pid });
        return;
      }

      if (!checkAuth(req)) {
        sendJson(res, 401, {
          jsonrpc: '2.0',
          error: { code: -32001, message: 'Unauthorized: missing or invalid Bearer token' },
          id: null,
        });
        return;
      }

      if (url.pathname === '/api/tool' && req.method === 'POST') {
        try {
          const body = (await readJsonBody(req)) as { tool?: string; args?: Record<string, unknown> };
          if (!body || typeof body.tool !== 'string') {
            sendJson(res, 400, { ok: false, error: 'Missing tool name' });
            return;
          }
          const result = await engine.executeTool(body.tool, body.args ?? {}, owner);
          sendJson(res, 200, { ok: true, result });
        } catch (err) {
          sendJson(res, 400, { ok: false, error: err instanceof Error ? err.message : String(err) });
        }
        return;
      }

      if (url.pathname !== '/mcp') {
        sendJson(res, 404, { error: 'Not found' });
        return;
      }

      let parsedBody: unknown;
      if (req.method === 'POST') {
        try {
          parsedBody = await readJsonBody(req);
        } catch (err) {
          sendJson(res, 400, {
            jsonrpc: '2.0',
            error: { code: -32700, message: err instanceof Error ? err.message : 'Invalid JSON' },
            id: null,
          });
          return;
        }
      }

      const sidHeader = req.headers['mcp-session-id'];
      const sid = typeof sidHeader === 'string' && sidHeader.trim() ? sidHeader.trim() : null;

      if (sid) {
        pruneSessions();
        const existing = sessions.get(sid);
        if (!existing) {
          sendJson(res, 404, {
            jsonrpc: '2.0',
            error: { code: -32001, message: 'MCP session not found or expired' },
            id: null,
          });
          return;
        }
        existing.lastUsed = Date.now();
        await existing.transport.handleRequest(req, res, parsedBody);
        if (req.method === 'DELETE') {
          sessions.delete(sid);
        }
        return;
      }

      if (req.method !== 'POST') {
        sendJson(res, 400, {
          jsonrpc: '2.0',
          error: { code: -32000, message: 'mcp-session-id header is required' },
          id: null,
        });
        return;
      }

      pruneSessions();
      const server = createMcpProtocolServer(engine, owner);
      let assignedId = '';
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: () => randomUUID(),
        onsessioninitialized: (sessionId) => {
          assignedId = sessionId;
          sessions.set(sessionId, {
            id: sessionId,
            server,
            transport,
            lastUsed: Date.now(),
          });
        },
      });
      transport.onclose = () => {
        if (assignedId) sessions.delete(assignedId);
      };
      await server.connect(transport);
      await transport.handleRequest(req, res, parsedBody);
      if (!transport.sessionId) {
        await server.close();
      }
    } catch (err) {
      if (!res.headersSent) {
        sendJson(res, 500, {
          jsonrpc: '2.0',
          error: { code: -32603, message: err instanceof Error ? err.message : String(err) },
          id: null,
        });
      }
    }
  });

  await new Promise<void>((resolve, reject) => {
    httpServer.once('error', reject);
    httpServer.listen(options.port ?? 0, host, () => {
      httpServer.removeListener('error', reject);
      resolve();
    });
  });

  const addr = httpServer.address();
  const port = typeof addr === 'object' && addr ? addr.port : options.port ?? 0;
  const endpoint = `http://${host}:${port}/mcp`;
  const role: 'desktop-primary' | 'headless' =
    options.role ??
    (process.versions.electron && !process.env.ELECTRON_RUN_AS_NODE ? 'desktop-primary' : 'headless');

  let wroteDiscovery = false;
  if (options.writeDiscovery !== false) {
    let shouldWriteDiscovery = true;
    if (existsSync(discoveryPath)) {
      try {
        const existing = JSON.parse(readFileSync(discoveryPath, 'utf8')) as Partial<DiscoveryInfo>;
        const existingPid = typeof existing.pid === 'number' ? existing.pid : 0;
        const existingEndpoint = typeof existing.endpoint === 'string' ? existing.endpoint : '';
        const diffLivePid = existingPid > 0 && existingPid !== process.pid && isPidAlive(existingPid);
        const samePidOtherPrimary =
          existingPid === process.pid &&
          role === 'headless' &&
          existing.role === 'desktop-primary' &&
          Boolean(existingEndpoint) &&
          existingEndpoint !== endpoint;
        if ((diffLivePid || samePidOtherPrimary) && existingEndpoint) {
          const existingIsPrimary = existing.role !== 'headless';
          if (role === 'headless' || existingIsPrimary) {
            const healthy = await isDiscoveryEndpointHealthy(existingEndpoint, 500);
            if (healthy) {
              shouldWriteDiscovery = false;
            }
          }
        }
      } catch {
        // Corrupt discovery.json -> safe to overwrite
      }
    }

    if (shouldWriteDiscovery) {
      const discovery: DiscoveryInfo = {
        app: 'zuoren-jiandao-2',
        appVersion,
        pid: process.pid,
        role,
        endpoint,
        token,
        startedAt: new Date().toISOString(),
        ...(options.editorBaseUrl ? { editorBaseUrl: options.editorBaseUrl } : {}),
      };
      await atomicWriteFile(discoveryPath, JSON.stringify(discovery, null, 2));
      wroteDiscovery = true;
    }
  }

  return {
    endpoint,
    port,
    token,
    discoveryPath,
    role,
    wroteDiscovery,
    close: async () => {
      clearInterval(pruneTimer);
      for (const sess of sessions.values()) {
        await sess.server.close().catch(() => {});
      }
      sessions.clear();
      await new Promise<void>((resolve) => {
        httpServer.close(() => resolve());
        httpServer.closeAllConnections?.();
      });
      if (wroteDiscovery && existsSync(discoveryPath)) {
        try {
          const cur = JSON.parse(readFileSync(discoveryPath, 'utf8')) as Partial<DiscoveryInfo>;
          if (cur.pid === process.pid && (!cur.endpoint || cur.endpoint === endpoint)) {
            await unlink(discoveryPath).catch(() => {});
          }
        } catch {
          // ignore
        }
      }
    },
  };
}
