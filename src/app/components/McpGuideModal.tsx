import { useCallback, useEffect, useState } from 'react';
import { Bot, Check, Copy, KeyRound, Plug, RefreshCw, ShieldAlert, Terminal, X } from 'lucide-react';
import { useT } from '../i18n/locale';

type ClientId = 'claude' | 'codex' | 'cursor' | 'antigravity';
type ClientStatus = 'connected' | 'outdated' | 'not-configured' | 'invalid-config';

interface McpClientEntry {
  client: ClientId;
  status: ClientStatus;
  configPath?: string;
}

interface McpConfigInfo {
  endpoint: string;
  token?: string;
  discoveryPath: string;
  cliCommand?: string;
  cliAvailable?: boolean;
  clients?: McpClientEntry[];
  preferredPort?: number;
  usedFallbackPort?: boolean;
}

interface StaleSessionItem {
  projectId: string;
  sessionId: string;
  owner?: string;
  pid?: number;
  updatedAt?: string;
  reason?: string;
}

const CLIENT_META: ReadonlyArray<{
  id: ClientId;
  name: string;
  descZh: string;
  descEn: string;
  defaultPath: string;
}> = [
  {
    id: 'claude',
    name: 'Claude Code',
    descZh: '自动写入 ~/.claude.json，重启终端或客户端即可直接调用剪辑工具。',
    descEn: 'Writes to ~/.claude.json for direct MCP tool access.',
    defaultPath: '~/.claude.json',
  },
  {
    id: 'codex',
    name: 'Codex',
    descZh: '自动写入 ~/.codex/config.toml 并配置连接令牌。',
    descEn: 'Writes to ~/.codex/config.toml with endpoint and token.',
    defaultPath: '~/.codex/config.toml',
  },
  {
    id: 'cursor',
    name: 'Cursor',
    descZh: '写入 ~/.cursor/mcp.json 全局 MCP 配置。',
    descEn: 'Writes to ~/.cursor/mcp.json global MCP settings.',
    defaultPath: '~/.cursor/mcp.json',
  },
  {
    id: 'antigravity',
    name: 'Antigravity',
    descZh: '写入 ~/.gemini/antigravity/mcp_config.json 全局配置。',
    descEn: 'Writes to ~/.gemini/antigravity/mcp_config.json.',
    defaultPath: '~/.gemini/antigravity/mcp_config.json',
  },
];

export interface McpGuideContentProps {
  onToast?: (msg: string) => void;
}

export function McpGuideContent({ onToast }: McpGuideContentProps) {
  const { tt } = useT();
  const [info, setInfo] = useState<McpConfigInfo | null>(null);
  const [loading, setLoading] = useState(true);
  const [busyClient, setBusyClient] = useState<ClientId | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ text: string; ok: boolean } | null>(null);
  const [staleSessions, setStaleSessions] = useState<StaleSessionItem[]>([]);
  const [releasingStale, setReleasingStale] = useState(false);
  const [confirmResetToken, setConfirmResetToken] = useState(false);
  const [resettingToken, setResettingToken] = useState(false);

  const loadStaleSessions = useCallback(async () => {
    const api = window.zrjdApi as Record<string, any> | undefined;
    if (typeof api?.listStaleEditSessions !== 'function') {
      setStaleSessions([]);
      return;
    }
    try {
      const list = (await api.listStaleEditSessions()) as unknown;
      setStaleSessions(Array.isArray(list) ? (list as StaleSessionItem[]) : []);
    } catch {
      setStaleSessions([]);
    }
  }, []);

  const loadInfo = useCallback(async () => {
    setLoading(true);
    const api = window.zrjdApi as unknown as Record<string, any>;
    try {
      const [, mcpInfoRes, runtimeCfg] = await Promise.all([
        loadStaleSessions(),
        typeof api?.getMcpConfigInfo === 'function'
          ? (api.getMcpConfigInfo() as Promise<McpConfigInfo | null>).catch(() => null)
          : Promise.resolve(null),
        window.zrjdApi.getRuntimeConfig().catch(() => null),
      ]);
      if (mcpInfoRes && mcpInfoRes.endpoint) {
        setInfo(mcpInfoRes);
        return;
      }
      if (runtimeCfg) {
        setInfo({
          endpoint: runtimeCfg.mcpEndpoint || 'http://127.0.0.1:0/mcp',
          discoveryPath: runtimeCfg.dataDir
            ? `${runtimeCfg.dataDir.replace(/[\\/]$/, '')}/discovery.json`
            : 'discovery.json',
          cliCommand: 'scut',
          clients: CLIENT_META.map((c) => ({
            client: c.id,
            status: 'not-configured',
            configPath: c.defaultPath,
          })),
        });
        return;
      }
      setInfo({
        endpoint: 'http://127.0.0.1:<port>/mcp',
        discoveryPath: 'discovery.json',
        cliCommand: 'scut',
      });
    } catch {
      setInfo({
        endpoint: 'http://127.0.0.1:<port>/mcp',
        discoveryPath: 'discovery.json',
        cliCommand: 'scut',
      });
    } finally {
      setLoading(false);
    }
  }, [loadStaleSessions]);

  const handleResetToken = async () => {
    if (resettingToken) return;
    const api = window.zrjdApi as Record<string, any> | undefined;
    if (typeof api?.resetMcpToken !== 'function') {
      setNotice({
        ok: false,
        text: tt('密钥重置接口当前不可用。', 'Token reset is unavailable in this environment.'),
      });
      setConfirmResetToken(false);
      return;
    }
    setResettingToken(true);
    setNotice(null);
    try {
      const res = (await api.resetMcpToken()) as {
        ok?: boolean;
        updatedClients?: ClientId[];
        error?: string;
      };
      if (res?.ok) {
        const count = Array.isArray(res.updatedClients) ? res.updatedClients.length : 0;
        const msg =
          count > 0
            ? tt('已重置连接密钥，并同步更新 {n} 个已配置的助手。', 'Token rotated and synced to {n} configured client(s).', {
                n: count,
              })
            : tt('已重置连接密钥。', 'Connection token rotated.');
        setNotice({ ok: true, text: msg });
        onToast?.(msg);
        await loadInfo();
      } else {
        setNotice({
          ok: false,
          text: res?.error || tt('重置密钥失败。', 'Failed to rotate token.'),
        });
      }
    } catch (err) {
      setNotice({
        ok: false,
        text: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setResettingToken(false);
      setConfirmResetToken(false);
    }
  };

  const handleForceReleaseStale = async () => {
    if (releasingStale) return;
    const api = window.zrjdApi as Record<string, any> | undefined;
    if (typeof api?.forceReleaseStaleSessions !== 'function') {
      setNotice({
        ok: false,
        text: tt('挂起会话清理接口尚未就绪。', 'Stale session cleanup is not available yet.'),
      });
      return;
    }
    setReleasingStale(true);
    setNotice(null);
    try {
      const res = (await api.forceReleaseStaleSessions()) as { releasedCount?: number } | null;
      const releasedCount = Number(res?.releasedCount ?? 0);
      const msg =
        releasedCount > 0
          ? tt('已强制释放 {n} 个挂起会话并解除占用锁。', 'Force-released {n} stale session(s) and cleared locks.', {
              n: releasedCount,
            })
          : tt('当前没有需要释放的挂起会话。', 'No stale sessions needed to be released.');
      setNotice({ ok: true, text: msg });
      onToast?.(msg);
      await loadStaleSessions();
    } catch (err) {
      setNotice({
        ok: false,
        text: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setReleasingStale(false);
    }
  };

  useEffect(() => {
    void loadInfo();
  }, [loadInfo]);

  const copyText = async (key: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedKey(key);
      onToast?.(tt('已复制到剪贴板', 'Copied to clipboard'));
      setTimeout(() => setCopiedKey((prev) => (prev === key ? null : prev)), 2000);
    } catch {
      setNotice({ ok: false, text: tt('复制失败，请手动选中复制', 'Copy failed, please select manually') });
    }
  };

  const buildSnippet = (client: ClientId): string => {
    const endpoint = info?.endpoint ?? 'http://127.0.0.1:<port>/mcp';
    const token = info?.token ?? '<token-from-discovery.json>';
    if (client === 'codex') {
      return [
        '[mcp_servers.zuoren_jiandao_2]',
        `url = "${endpoint}"`,
        `bearer_token_env_var = "ZRJD_MCP_TOKEN"`,
        `# ZRJD_MCP_TOKEN=${token}`,
      ].join('\n');
    }
    return JSON.stringify(
      {
        mcpServers: {
          'zuoren-jiandao-2': {
            url: endpoint,
            headers: {
              Authorization: `Bearer ${token}`,
            },
          },
        },
      },
      null,
      2,
    );
  };

  const installClient = async (client: ClientId) => {
    const api = window.zrjdApi as unknown as Record<string, any>;
    if (typeof api?.installMcpClientConfig !== 'function') {
      await copyText(`snippet:${client}`, buildSnippet(client));
      setNotice({
        ok: true,
        text: tt('已复制该客户端配置片段，可直接粘贴到对应配置文件。', 'Copied configuration snippet to clipboard.'),
      });
      return;
    }
    setBusyClient(client);
    setNotice(null);
    try {
      const res = (await api.installMcpClientConfig(client)) as {
        ok?: boolean;
        path?: string;
        error?: string;
      };
      if (res?.ok) {
        setNotice({
          ok: true,
          text: tt('已写入 {client} 配置（{path}），重启该助手后即可连接。', 'Saved {client} config ({path}). Restart the client to connect.', {
            client,
            path: res.path ?? '',
          }),
        });
        await loadInfo();
      } else {
        setNotice({
          ok: false,
          text: res?.error || tt('写入配置失败，可点击右侧“复制配置”手动粘贴。', 'Failed to write config; use Copy Config instead.'),
        });
      }
    } catch (err) {
      setNotice({
        ok: false,
        text: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setBusyClient(null);
    }
  };

  const statusBadge = (st?: ClientStatus) => {
    if (loading && !st) {
      return <span className="zrjd-badge">{tt('检测中…', 'Checking…')}</span>;
    }
    const effective = st ?? 'not-configured';
    if (effective === 'connected') {
      return (
        <span
          className="zrjd-badge"
          style={{
            background: 'color-mix(in srgb, var(--success) 18%, transparent)',
            color: 'var(--success)',
            borderColor: 'color-mix(in srgb, var(--success) 45%, transparent)',
          }}
        >
          <Check size={11} /> {tt('已连接', 'Connected')}
        </span>
      );
    }
    if (effective === 'outdated' || effective === 'invalid-config') {
      return (
        <span
          className="zrjd-badge"
          style={{
            background: 'color-mix(in srgb, var(--warn) 18%, transparent)',
            color: 'var(--warn)',
            borderColor: 'color-mix(in srgb, var(--warn) 45%, transparent)',
          }}
        >
          {effective === 'outdated' ? tt('配置已过期', 'Outdated') : tt('配置异常', 'Invalid')}
        </span>
      );
    }
    return <span className="zrjd-badge">{tt('未连接', 'Not Configured')}</span>;
  };

  const cliSample = `scut status\nscut inspect --project <id>`;
  const [cliInstalling, setCliInstalling] = useState(false);
  const [cliResult, setCliResult] = useState<{ ok: boolean; message: string } | null>(null);
  const handleInstallCliPath = async () => {
    if (cliInstalling) return;
    const api = window.zrjdApi as unknown as Record<string, any>;
    if (typeof api?.installCliPath !== 'function') {
      setCliResult({
        ok: false,
        message: tt('当前环境暂不支持自动安装命令行工具。', 'CLI PATH installation is unavailable here.'),
      });
      return;
    }
    setCliInstalling(true);
    try {
      const res = (await api.installCliPath()) as { ok: boolean; message: string };
      setCliResult(res);
      if (res.ok) onToast?.(tt('已成功安装 scut 命令行工具', 'scut CLI installed to PATH'));
    } catch (err) {
      setCliResult({ ok: false, message: err instanceof Error ? err.message : String(err) });
    } finally {
      setCliInstalling(false);
    }
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
      {/* Dynamic Endpoint & Discovery Card */}
      <div
        style={{
          padding: 12,
          borderRadius: 8,
          background: 'var(--bg-elevated)',
          border: '1px solid var(--border-subtle)',
          display: 'flex',
          flexDirection: 'column',
          gap: 8,
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
          <strong style={{ fontSize: 12.5 }}>{tt('本机固定连接地址', 'Local Assistant Endpoint')}</strong>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
            {!confirmResetToken ? (
              <button
                type="button"
                className="zrjd-btn zrjd-btn-sm"
                data-reset-mcp-token="true"
                onClick={() => setConfirmResetToken(true)}
                disabled={resettingToken || loading}
                title={tt('重新生成长期密钥并同步已配置的助手', 'Rotate persistent token and sync configured clients')}
              >
                <KeyRound size={12} />
                {tt('重置密钥', 'Reset Token')}
              </button>
            ) : (
              <>
                <button
                  type="button"
                  className="zrjd-btn zrjd-btn-sm zrjd-btn-danger"
                  onClick={() => void handleResetToken()}
                  disabled={resettingToken}
                >
                  {resettingToken ? tt('重置中…', 'Resetting…') : tt('确认重置', 'Confirm')}
                </button>
                <button
                  type="button"
                  className="zrjd-btn zrjd-btn-sm"
                  onClick={() => setConfirmResetToken(false)}
                  disabled={resettingToken}
                >
                  {tt('取消', 'Cancel')}
                </button>
              </>
            )}
            <button
              type="button"
              className="zrjd-btn zrjd-btn-sm"
              onClick={() => void loadInfo()}
              disabled={loading}
            >
              <RefreshCw size={12} />
              {tt('刷新状态', 'Refresh')}
            </button>
          </div>
        </div>

        <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
          <code
            style={{
              flex: 1,
              padding: '6px 10px',
              borderRadius: 6,
              background: 'var(--cc-inset, #141519)',
              fontFamily: 'var(--font-mono)',
              fontSize: 11.5,
              color: 'var(--text-primary)',
              overflowX: 'auto',
              whiteSpace: 'nowrap',
              userSelect: 'text',
            }}
          >
            {info?.endpoint ?? '…'}
          </code>
          <button
            type="button"
            className="zrjd-btn zrjd-btn-sm"
            onClick={() => void copyText('endpoint', info?.endpoint ?? '')}
          >
            {copiedKey === 'endpoint' ? <Check size={12} /> : <Copy size={12} />}
            {tt('复制地址', 'Copy URL')}
          </button>
        </div>

        {info?.usedFallbackPort && (
          <div className="zrjd-warn-hint" role="status" style={{ fontSize: 11.5 }}>
            {tt(
              '默认端口 {preferred} 已被占用，当前临时改用上方地址。',
              'Default port {preferred} is in use; temporarily listening on the address above.',
              { preferred: info.preferredPort ?? 47890 },
            )}
          </div>
        )}

        <div style={{ fontSize: 11, color: 'var(--text-muted)', wordBreak: 'break-all' }}>
          {tt('自动发现文件路径：{path}', 'Discovery file: {path}', {
            path: info?.discoveryPath ?? 'discovery.json',
          })}
        </div>
      </div>

      {/* Stale / Zombie Sessions Card */}
      <div
        style={{
          padding: 12,
          borderRadius: 8,
          background: 'var(--bg-elevated)',
          border: staleSessions.length > 0
            ? '1px solid color-mix(in srgb, var(--warn) 45%, transparent)'
            : '1px solid var(--border-subtle)',
          display: 'flex',
          flexDirection: 'column',
          gap: 8,
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
            <ShieldAlert size={14} color={staleSessions.length > 0 ? 'var(--warn)' : 'var(--accent)'} />
            <strong style={{ fontSize: 12.5 }}>
              {tt('异常挂起会话检测 ({n})', 'Stale Session Recovery ({n})', { n: staleSessions.length })}
            </strong>
          </div>
          <button
            type="button"
            className="zrjd-btn zrjd-btn-sm"
            data-force-release-stale="true"
            disabled={releasingStale || staleSessions.length === 0}
            onClick={() => void handleForceReleaseStale()}
          >
            <ShieldAlert size={12} />
            {releasingStale
              ? tt('释放中…', 'Releasing…')
              : tt('强制释放挂起会话', 'Force Release Stale Sessions')}
          </button>
        </div>

        {staleSessions.length === 0 ? (
          <div style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
            {tt('当前没有检测到因外部助手异常退出而残留的挂起会话。', 'No orphaned or stale editing sessions detected.')}
          </div>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            {staleSessions.map((s) => (
              <div
                key={`${s.projectId}:${s.sessionId}`}
                style={{
                  padding: '7px 9px',
                  borderRadius: 6,
                  background: 'var(--cc-inset, #141519)',
                  border: '1px solid var(--border-subtle)',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 8,
                  fontSize: 11,
                }}
              >
                <div style={{ minWidth: 0, flex: 1 }}>
                  <div style={{ fontWeight: 600, color: 'var(--text-primary)' }}>
                    {tt('工程 {pid}', 'Project {pid}', { pid: s.projectId })} · {s.owner || 'mcp'}
                  </div>
                  <div
                    style={{
                      fontFamily: 'var(--font-mono)',
                      fontSize: 10.5,
                      color: 'var(--text-muted)',
                      overflow: 'hidden',
                      textOverflow: 'ellipsis',
                      whiteSpace: 'nowrap',
                    }}
                  >
                    {s.sessionId}
                    {typeof s.pid === 'number' ? ` · PID ${s.pid}` : ''}
                    {s.reason ? ` · ${s.reason}` : ''}
                  </div>
                </div>
                <span
                  className="zrjd-badge"
                  style={{
                    background: 'color-mix(in srgb, var(--warn) 18%, transparent)',
                    color: 'var(--warn)',
                    borderColor: 'color-mix(in srgb, var(--warn) 45%, transparent)',
                  }}
                >
                  {tt('已挂起', 'Stale')}
                </span>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* CLI Card */}
      <div
        style={{
          padding: 12,
          borderRadius: 8,
          background: 'var(--bg-elevated)',
          border: '1px solid var(--border-subtle)',
          display: 'flex',
          flexDirection: 'column',
          gap: 6,
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
          <span
            style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12.5, fontWeight: 600 }}
            title={tt(
              '可直接在终端运行 scut 自动连接本机窗口，省去复制端口与令牌的步骤',
              'Run scut in any terminal to auto-connect via discovery.json',
            )}
          >
            <Terminal size={14} color="var(--accent)" />
            {tt('命令行工具 (scut)', 'Command-Line Tool (scut)')}
          </span>
          <button
            type="button"
            className="zrjd-btn zrjd-btn-primary zrjd-btn-sm"
            disabled={cliInstalling}
            onClick={() => void handleInstallCliPath()}
          >
            <Terminal size={13} />
            {cliInstalling
              ? tt('正在安装…', 'Installing…')
              : tt('一键安装命令行工具', 'Install CLI Tool')}
          </button>
        </div>
        <pre
          style={{
            margin: 0,
            padding: '7px 10px',
            borderRadius: 6,
            background: 'var(--cc-inset, #141519)',
            fontFamily: 'var(--font-mono)',
            fontSize: 11,
            color: 'var(--text-primary)',
            userSelect: 'text',
            overflowX: 'auto',
          }}
        >
          {cliSample}
        </pre>
        {cliResult && (
          <div style={{ fontSize: 11.5, color: cliResult.ok ? 'var(--text-secondary)' : 'var(--danger)' }}>
            {cliResult.message}
          </div>
        )}
      </div>

      {/* AI Clients */}
      <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
        <div style={{ fontSize: 12, fontWeight: 600, color: 'var(--text-secondary)' }}>
          {tt('一键配置主流外部 AI 助手', 'One-Click Client Configuration')}
        </div>
        {CLIENT_META.map((c) => {
          const entry = info?.clients?.find((x) => x.client === c.id);
          const isBusy = busyClient === c.id;
          return (
            <div
              key={c.id}
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: 10,
                padding: '10px 12px',
                borderRadius: 8,
                background: 'var(--bg-elevated)',
                border: '1px solid var(--border-subtle)',
              }}
            >
              <div style={{ flex: 1, minWidth: 0 }} title={tt(c.descZh, c.descEn)}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                  <strong style={{ fontSize: 13 }}>{c.name}</strong>
                  {statusBadge(entry?.status)}
                </div>
                <div
                  style={{
                    fontSize: 10.5,
                    color: 'var(--text-muted)',
                    fontFamily: 'var(--font-mono)',
                    marginTop: 2,
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                    whiteSpace: 'nowrap',
                  }}
                >
                  {entry?.configPath ?? c.defaultPath}
                </div>
              </div>
              <button
                type="button"
                className="zrjd-btn zrjd-btn-sm"
                onClick={() => void copyText(`snippet:${c.id}`, buildSnippet(c.id))}
              >
                {copiedKey === `snippet:${c.id}` ? <Check size={12} /> : <Copy size={12} />}
                {tt('复制配置', 'Copy')}
              </button>
              <button
                type="button"
                className="zrjd-btn zrjd-btn-primary zrjd-btn-sm"
                disabled={isBusy}
                onClick={() => void installClient(c.id)}
              >
                <Plug size={12} />
                {isBusy
                  ? tt('写入中…', 'Writing…')
                  : entry?.status === 'connected'
                    ? tt('重新写入', 'Rewrite')
                    : tt('一键写入', 'Install')}
              </button>
            </div>
          );
        })}
      </div>

      {notice && (
        <div className={notice.ok ? 'zrjd-export-note' : 'zrjd-error-box'}>
          {notice.text}
        </div>
      )}
    </div>
  );
}

export interface McpGuideModalProps {
  open: boolean;
  onClose: () => void;
  onToast?: (msg: string) => void;
}

export function McpGuideModal({ open, onClose, onToast }: McpGuideModalProps) {
  const { tt } = useT();

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, onClose]);

  if (!open) return null;

  return (
    <div
      className="zrjd-modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={tt('外部助手连接指引', 'External Assistant Guide')}
      onClick={onClose}
    >
      <div
        className="zrjd-modal zrjd-modal-lg"
        style={{ width: 'min(640px, 94vw)' }}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="zrjd-modal-header">
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <Bot size={16} color="var(--accent)" />
            <h3>{tt('外部 AI 助手连接指引', 'External Assistant Connection Guide')}</h3>
          </div>
          <button
            type="button"
            className="zrjd-icon-btn zrjd-btn-sm"
            onClick={onClose}
            aria-label={tt('关闭', 'Close')}
          >
            <X size={15} />
          </button>
        </div>

        <div className="zrjd-modal-body">
          <McpGuideContent onToast={onToast} />
        </div>

        <div className="zrjd-modal-footer">
          <button type="button" className="zrjd-btn zrjd-btn-sm" onClick={onClose}>
            {tt('关闭', 'Close')}
          </button>
        </div>
      </div>
    </div>
  );
}
