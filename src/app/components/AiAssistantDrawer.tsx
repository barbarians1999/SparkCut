import { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertCircle,
  Bot,
  CheckCircle2,
  KeyRound,
  RefreshCw,
  Send,
  Sparkles,
  Trash2,
  Wrench,
  X,
} from 'lucide-react';
import { useT } from '../i18n/locale';

export interface AiAssistantDrawerProps {
  open: boolean;
  onClose: () => void;
  projectId?: string;
  timelineId?: string;
  onOpenSettings?: () => void;
  onProjectUpdated?: () => Promise<void> | void;
  onToast?: (msg: string) => void;
}

interface SanitizedConfigView {
  configured: boolean;
  provider: string;
  baseUrl: string;
  model: string;
  maskedKey?: string;
  storageMode: 'safeStorage' | 'fallback';
}

interface SkillOption {
  id: string;
  nameZh: string;
  nameEn: string;
  descriptionZh: string;
  descriptionEn: string;
}

interface ToolCallSummary {
  id: string;
  toolName: string;
  ok: boolean;
  mutated: boolean;
  summary: string;
  errorCode?: string;
}

interface DrawerMessage {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  toolCalls?: ToolCallSummary[];
  isError?: boolean;
}

const FALLBACK_SKILLS: readonly SkillOption[] = [
  {
    id: 'general-editor',
    nameZh: '通用剪辑管家',
    nameEn: 'General Editing Assistant',
    descriptionZh: '查看工程与轨道结构、安排素材片段与常用剪辑操作。',
    descriptionEn: 'Inspect tracks, arrange clips, and adjust timing.',
  },
  {
    id: 'caption-subtitles',
    nameZh: '字幕与文本排版',
    nameEn: 'Captions & Typography',
    descriptionZh: '开启/关闭原生字幕、导入 SRT 与切换字幕样式。',
    descriptionEn: 'Manage captions, import SRT, and switch subtitle styles.',
  },
  {
    id: 'explainer-motion',
    nameZh: '科普图卡与标注',
    nameEn: 'Explainer Cards & Callouts',
    descriptionZh: '插入数据对比卡、流程图、档案对照表与箭头标注。',
    descriptionEn: 'Insert explainer cards, charts, tables, and vector arrows.',
  },
  {
    id: 'audio-mix-ducking',
    nameZh: '配乐与人声闪避',
    nameEn: 'Audio Mix & Ducking',
    descriptionZh: '添加配乐与音效、调整淡入淡出及人声压低背景音。',
    descriptionEn: 'Add music/SFX and balance voice with background audio.',
  },
  {
    id: 'visual-qa-inspect',
    nameZh: '静默抽帧画面检查',
    nameEn: 'Silent Frame Inspection',
    descriptionZh: '在后台静默抽取当前时间轴画面检查构图与对齐问题。',
    descriptionEn: 'Silently capture timeline frames to check visual layout.',
  },
];

export function AiAssistantDrawer({
  open,
  onClose,
  projectId,
  timelineId,
  onOpenSettings,
  onProjectUpdated,
  onToast,
}: AiAssistantDrawerProps) {
  const { locale, tt } = useT();
  const [config, setConfig] = useState<SanitizedConfigView | null>(null);
  const [skills, setSkills] = useState<readonly SkillOption[]>(FALLBACK_SKILLS);
  const [skillId, setSkillId] = useState<string>('general-editor');
  const [messages, setMessages] = useState<DrawerMessage[]>([]);
  const [input, setInput] = useState('');
  const [sending, setSending] = useState(false);
  const [loadingMeta, setLoadingMeta] = useState(false);
  const scrollEndRef = useRef<HTMLDivElement | null>(null);

  const loadMeta = useCallback(async () => {
    const api = window.zrjdApi as Record<string, any> | undefined;
    setLoadingMeta(true);
    try {
      if (typeof api?.assistantConfigGet === 'function') {
        const cfg = (await api.assistantConfigGet()) as SanitizedConfigView | null;
        if (cfg && typeof cfg === 'object') {
          setConfig(cfg);
        }
      }
      if (typeof api?.assistantListSkills === 'function') {
        const list = (await api.assistantListSkills()) as SkillOption[] | null;
        if (Array.isArray(list) && list.length > 0) {
          setSkills(list);
        }
      }
    } catch {
      // keep safe fallback
    } finally {
      setLoadingMeta(false);
    }
  }, []);

  useEffect(() => {
    if (!open) return;
    void loadMeta();
  }, [open, loadMeta]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, onClose]);

  useEffect(() => {
    scrollEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages, sending]);

  if (!open) return null;

  const activeSkill = skills.find((s) => s.id === skillId) ?? skills[0];

  const quickPrompts = [
    tt('查看当前时间轴有哪些轨道和片段', 'Summarize tracks and clips on this timeline'),
    tt('开启原生字幕并切换为经典黑底条样式', 'Enable captions with classic dark-bar style'),
    tt('在播放头位置插入一个数据滚动对比图卡', 'Insert a rolling data counter card at playhead'),
    tt('静默抽帧检查当前时间轴的画面构图', 'Silently inspect timeline frames for visual layout'),
  ];

  const handleSend = async (overrideText?: string) => {
    const text = (overrideText ?? input).trim();
    if (!text || sending) return;

    const userMsg: DrawerMessage = {
      id: `u-${Date.now()}`,
      role: 'user',
      content: text,
    };
    const nextHistory = [...messages, userMsg];
    setMessages(nextHistory);
    if (!overrideText) setInput('');

    const api = window.zrjdApi as Record<string, any> | undefined;
    if (typeof api?.assistantChat !== 'function') {
      setMessages((prev) => [
        ...prev,
        {
          id: `a-${Date.now()}`,
          role: 'assistant',
          isError: true,
          content: tt(
            '内置智能助手服务尚未连接，不影响任何本地剪辑与导出操作。',
            'Built-in AI assistant service is not connected; local editing and export remain unaffected.',
          ),
        },
      ]);
      return;
    }

    setSending(true);
    try {
      const res = (await api.assistantChat(
        nextHistory.map((m) => ({ role: m.role, content: m.content })),
        projectId,
        { timelineId, skillId },
      )) as {
        ok?: boolean;
        available?: boolean;
        configured?: boolean;
        reply?: string;
        reason?: string;
        mutated?: boolean;
        toolCalls?: ToolCallSummary[];
      };

      const replyText =
        res?.reply ||
        res?.reason ||
        (res?.ok
          ? tt('已完成处理。', 'Done.')
          : tt('当前助手不可用，请检查服务商密钥或网络连接。', 'Assistant unavailable; check key or network.'));

      setMessages((prev) => [
        ...prev,
        {
          id: `a-${Date.now()}`,
          role: 'assistant',
          content: replyText,
          toolCalls: Array.isArray(res?.toolCalls) ? res.toolCalls : [],
          isError: res?.ok === false,
        },
      ]);

      if (res?.mutated) {
        await onProjectUpdated?.();
      }
      if (res?.configured !== undefined) {
        await loadMeta();
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setMessages((prev) => [
        ...prev,
        {
          id: `a-${Date.now()}`,
          role: 'assistant',
          content: msg,
          isError: true,
        },
      ]);
    } finally {
      setSending(false);
    }
  };

  return (
    <div
      className="zrjd-modal-backdrop"
      style={{ justifyContent: 'flex-end', alignItems: 'stretch', zIndex: 1200 }}
      role="dialog"
      aria-modal="true"
      aria-label={tt('内置 AI 剪辑助手', 'Built-in AI Assistant')}
      data-ai-assistant-drawer="true"
      onClick={onClose}
    >
      <aside
        style={{
          width: 'min(440px, 94vw)',
          height: '100%',
          background: 'var(--bg-panel)',
          color: 'var(--text-primary)',
          borderLeft: '1px solid var(--border-strong)',
          boxShadow: '-12px 0 36px rgba(0, 0, 0, 0.45)',
          display: 'flex',
          flexDirection: 'column',
          overflow: 'hidden',
        }}
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div
          className="zrjd-modal-header"
          style={{
            padding: '12px 14px',
            borderBottom: '1px solid var(--border-subtle)',
            color: 'var(--text-primary)',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <Sparkles size={16} color="var(--accent)" />
            <div>
              <h3 style={{ margin: 0, fontSize: 14, color: 'var(--text-primary)' }}>
                {tt('内置 AI 剪辑助手', 'AI Editing Assistant')}
              </h3>
              <div style={{ fontSize: 11, color: 'var(--text-secondary)', marginTop: 1 }}>
                {config?.configured
                  ? `${config.provider.toUpperCase()} · ${config.model}${config.maskedKey ? ` (${config.maskedKey})` : ''}`
                  : tt('未配置模型密钥（可选增强功能）', 'API key not configured (optional)')}
              </div>
            </div>
          </div>

          <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
            <button
              type="button"
              className="zrjd-icon-btn zrjd-btn-sm"
              onClick={() => void loadMeta()}
              disabled={loadingMeta}
              title={tt('刷新配置状态', 'Refresh status')}
              aria-label={tt('刷新配置状态', 'Refresh status')}
            >
              <RefreshCw size={14} />
            </button>
            <button
              type="button"
              className="zrjd-icon-btn zrjd-btn-sm"
              onClick={() => {
                setMessages([]);
                onToast?.(tt('已清空当前对话记录', 'Conversation cleared'));
              }}
              title={tt('清空对话', 'Clear chat')}
              aria-label={tt('清空对话', 'Clear chat')}
            >
              <Trash2 size={14} />
            </button>
            <button
              type="button"
              className="zrjd-icon-btn zrjd-btn-sm"
              onClick={onClose}
              aria-label={tt('关闭', 'Close')}
            >
              <X size={15} />
            </button>
          </div>
        </div>

        {/* Unconfigured guidance banner */}
        {config && !config.configured && (
          <div
            style={{
              margin: '10px 14px 0',
              padding: '10px 12px',
              borderRadius: 8,
              background: 'var(--bg-elevated)',
              border: '1px solid var(--border-subtle)',
              display: 'flex',
              flexDirection: 'column',
              gap: 8,
            }}
          >
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: 6,
                fontSize: 12,
                fontWeight: 600,
                color: 'var(--text-primary)',
              }}
            >
              <KeyRound size={14} color="var(--accent)" />
              <span style={{ color: 'var(--text-primary)' }}>
                {tt('尚未填写智能模型密钥', 'Model API Key Not Configured')}
              </span>
            </div>
            <div style={{ fontSize: 11.5, color: 'var(--text-secondary)', lineHeight: 1.5 }}>
              {tt(
                '本地多轨剪辑、字幕与视频导出完全不需要任何密钥即可离线运行。如需在应用内直接对话编排时间轴，请先配置任一服务商密钥。',
                'Local editing, captions, and export work 100% offline. Add an AI provider key in Settings to chat here.',
              )}
            </div>
            {onOpenSettings && (
              <div>
                <button
                  type="button"
                  className="zrjd-btn zrjd-btn-primary zrjd-btn-sm"
                  onClick={() => {
                    onClose();
                    onOpenSettings();
                  }}
                >
                  <KeyRound size={12} />
                  {tt('前往设置服务商密钥', 'Configure Provider Key')}
                </button>
              </div>
            )}
          </div>
        )}

        {/* Skill plugin selector */}
        <div
          style={{
            padding: '10px 14px',
            borderBottom: '1px solid var(--border-subtle)',
            display: 'flex',
            flexDirection: 'column',
            gap: 6,
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
            <span style={{ fontSize: 11.5, fontWeight: 600, color: 'var(--text-secondary)', display: 'inline-flex', alignItems: 'center', gap: 5 }}>
              <Wrench size={12} />
              {tt('技能插件模式', 'Skill Plugin')}
            </span>
            <select
              className="zrjd-select zrjd-select-sm"
              style={{ width: 'auto', minWidth: 165, height: 28, fontSize: 11.5 }}
              value={skillId}
              aria-label={tt('选择技能插件', 'Select Skill Plugin')}
              onChange={(e) => setSkillId(e.target.value)}
            >
              {skills.map((s) => (
                <option key={s.id} value={s.id}>
                  {locale === 'en' ? s.nameEn : s.nameZh}
                </option>
              ))}
            </select>
          </div>
          {activeSkill && (
            <div style={{ fontSize: 11, color: 'var(--text-muted)' }}>
              {locale === 'en' ? activeSkill.descriptionEn : activeSkill.descriptionZh}
            </div>
          )}
        </div>

        {/* Messages */}
        <div
          style={{
            flex: 1,
            overflowY: 'auto',
            padding: 14,
            display: 'flex',
            flexDirection: 'column',
            gap: 10,
          }}
        >
          {messages.length === 0 ? (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
              <div style={{ fontSize: 12, color: 'var(--text-secondary)', lineHeight: 1.55 }}>
                {tt(
                  '你可以直接用自然语言告诉我剪辑需求。所有修改都经过工程安全锁保护，成片导出仍需由你手动点击确认。',
                  'Describe what you want to edit in plain language. All changes go through the single-writer project lock, and final video export always requires your confirmation.',
                )}
              </div>
              <div style={{ fontSize: 11, fontWeight: 600, color: 'var(--text-muted)' }}>
                {tt('快捷指令示例', 'Quick Prompts')}
              </div>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                {quickPrompts.map((prompt) => (
                  <button
                    key={prompt}
                    type="button"
                    className="zrjd-btn zrjd-btn-sm"
                    style={{
                      justifyContent: 'flex-start',
                      height: 'auto',
                      padding: '7px 10px',
                      textAlign: 'left',
                      whiteSpace: 'normal',
                      lineHeight: 1.4,
                    }}
                    disabled={sending}
                    onClick={() => void handleSend(prompt)}
                  >
                    <Bot size={13} style={{ flexShrink: 0 }} />
                    <span>{prompt}</span>
                  </button>
                ))}
              </div>
            </div>
          ) : (
            messages.map((msg) => (
              <div
                key={msg.id}
                style={{
                  alignSelf: msg.role === 'user' ? 'flex-end' : 'flex-start',
                  maxWidth: '92%',
                  padding: '9px 12px',
                  borderRadius: 10,
                  background:
                    msg.role === 'user'
                      ? 'var(--accent-soft)'
                      : msg.isError
                        ? 'color-mix(in srgb, var(--danger) 12%, var(--bg-elevated))'
                        : 'var(--bg-elevated)',
                  border:
                    msg.role === 'user'
                      ? '1px solid var(--accent)'
                      : msg.isError
                        ? '1px solid color-mix(in srgb, var(--danger) 40%, transparent)'
                        : '1px solid var(--border-subtle)',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 6,
                }}
              >
                <div style={{ fontSize: 12.5, lineHeight: 1.55, whiteSpace: 'pre-wrap', wordBreak: 'break-word', color: 'var(--text-primary)' }}>
                  {msg.content}
                </div>
                {msg.toolCalls && msg.toolCalls.length > 0 && (
                  <div
                    style={{
                      display: 'flex',
                      flexDirection: 'column',
                      gap: 4,
                      paddingTop: 6,
                      borderTop: '1px solid var(--border-subtle)',
                    }}
                  >
                    <span style={{ fontSize: 10.5, fontWeight: 600, color: 'var(--text-muted)' }}>
                      {tt('执行动作摘要 ({n})', 'Executed Actions ({n})', { n: msg.toolCalls.length })}
                    </span>
                    {msg.toolCalls.map((tc) => (
                      <div
                        key={tc.id}
                        style={{
                          display: 'flex',
                          alignItems: 'flex-start',
                          gap: 5,
                          fontSize: 11,
                          color: tc.ok ? 'var(--text-secondary)' : 'var(--danger)',
                        }}
                      >
                        {tc.ok ? (
                          <CheckCircle2 size={12} style={{ flexShrink: 0, marginTop: 2, color: 'var(--success)' }} />
                        ) : (
                          <AlertCircle size={12} style={{ flexShrink: 0, marginTop: 2 }} />
                        )}
                        <span>
                          <strong>{tc.toolName}</strong>：{tc.summary}
                        </span>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            ))
          )}
          {sending && (
            <div style={{ fontSize: 11.5, color: 'var(--text-muted)', padding: '4px 2px' }}>
              {tt('助手正在思考与核对时间轴…', 'Assistant is analyzing the timeline…')}
            </div>
          )}
          <div ref={scrollEndRef} />
        </div>

        {/* Composer */}
        <div
          style={{
            padding: '10px 14px',
            borderTop: '1px solid var(--border-subtle)',
            background: 'var(--bg-panel)',
            display: 'flex',
            flexDirection: 'column',
            gap: 8,
          }}
        >
          <textarea
            className="zrjd-textarea"
            rows={2}
            placeholder={tt('输入剪辑指令，例如“在 V2 轨道添加一个标题” (Enter 发送)', 'Describe an edit (Enter to send, Shift+Enter for newline)')}
            value={input}
            disabled={sending}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault();
                void handleSend();
              }
            }}
          />
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
            <span style={{ fontSize: 10.5, color: 'var(--text-muted)' }}>
              {tt('仅在本地执行安全编辑 · 不自动导出成片', 'Safe local edits · Never auto-exports')}
            </span>
            <button
              type="button"
              className="zrjd-btn zrjd-btn-primary zrjd-btn-sm"
              disabled={sending || !input.trim()}
              onClick={() => void handleSend()}
            >
              <Send size={13} />
              {sending ? tt('处理中…', 'Sending…') : tt('发送', 'Send')}
            </button>
          </div>
        </div>
      </aside>
    </div>
  );
}
