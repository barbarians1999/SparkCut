import {
  EXPORT_REQUIRES_USER_CONFIRM,
  isExportRequiresUserConfirmError,
  type SessionOwner,
  type ToolCallContext,
} from '../core/contracts';
import { MCP_TOOL_CATALOG } from '../server/toolCatalog';
import {
  AssistantConfigStore,
  PROVIDER_DEFAULTS,
  type AssistantConfigStoreOptions,
  type AssistantProvider,
  type ResolvedAssistantSecrets,
} from './assistantConfig';

export interface AssistantSessionEngineLike {
  executeTool(
    name: string,
    args?: Record<string, unknown>,
    owner?: SessionOwner,
    context?: Partial<ToolCallContext>,
  ): Promise<unknown>;
}

export interface AssistantSkill {
  id: string;
  nameZh: string;
  nameEn: string;
  descriptionZh: string;
  descriptionEn: string;
  systemHint: string;
  recommendedTools: string[];
}

export const BUILTIN_ASSISTANT_SKILLS: readonly AssistantSkill[] = [
  {
    id: 'general-editor',
    nameZh: '通用剪辑管家',
    nameEn: 'General Editing Assistant',
    descriptionZh: '查看工程与轨道结构、安排素材片段、调整时长位置与常用剪辑操作。',
    descriptionEn: 'Inspect projects and tracks, arrange clips, adjust timing, and perform general edits.',
    systemHint:
      '优先使用 read_project / read_timeline 了解工程与现有轨道（严禁擅自建轨或删轨，除非用户明确指令），再执行精确的片段添加、移动或裁剪操作。',
    recommendedTools: ['read_project', 'read_timeline', 'edit_item', 'move_item', 'split_item', 'edit_track'],
  },
  {
    id: 'caption-subtitles',
    nameZh: '字幕与文本排版',
    nameEn: 'Captions & Typography',
    descriptionZh: '开启/关闭原生字幕、导入 SRT 文本、切换字幕模板与添加标题文字层。',
    descriptionEn: 'Enable captions, import SRT text, switch caption styles, and add title overlays.',
    systemHint:
      '处理字幕时使用 read_captions 与 edit_captions，按单行精简、清晰可读的原则设置样式与时间点。',
    recommendedTools: ['read_captions', 'edit_captions', 'edit_item', 'read_transcript'],
  },
  {
    id: 'explainer-motion',
    nameZh: '科普图卡与标注',
    nameEn: 'Explainer Cards & Callouts',
    descriptionZh: '插入数据对比卡、流程图、档案对照表、历史路线地图及箭头标注图层。',
    descriptionEn: 'Insert data cards, flowcharts, comparison tables, route maps, and vector arrows.',
    systemHint:
      '先用 list_templates / search_templates 确认内置科普模板参数，再用 add_motion_graphic 或 edit_item 插入到指定轨道与播放头位置。',
    recommendedTools: ['list_templates', 'search_templates', 'add_motion_graphic', 'edit_item', 'manage_effects'],
  },
  {
    id: 'audio-mix-ducking',
    nameZh: '配乐与人声闪避',
    nameEn: 'Audio Mix & Ducking',
    descriptionZh: '添加内置配乐与转场音效、调整音量淡入淡出及人声压低背景音乐效果。',
    descriptionEn: 'Add bundled music/SFX, adjust volume fades, and configure voice ducking.',
    systemHint:
      '使用 list_audio 查看内置配乐与音效，再用 add_audio / update_item_props 配置音频电平与平滑闪避参数。',
    recommendedTools: ['list_audio', 'add_audio', 'update_item_props', 'edit_item'],
  },
  {
    id: 'visual-qa-inspect',
    nameZh: '静默抽帧画面检查',
    nameEn: 'Silent Frame Inspection',
    descriptionZh: '在后台静默抽取当前时间轴单帧或拼接画面检查构图、字幕与对齐问题。',
    descriptionEn: 'Silently render timeline preview frames to inspect composition, captions, and alignment.',
    systemHint:
      '仅使用 view_timeline_frames / export_preview_frames 进行后台静默抽帧检查；绝对不要尝试触发正式成片导出。',
    recommendedTools: ['read_timeline', 'view_timeline_frames', 'export_preview_frames'],
  },
];

export interface AssistantChatMessage {
  role: 'user' | 'assistant' | 'system';
  content: string;
}

export interface AssistantToolCallTrace {
  id: string;
  toolName: string;
  args: Record<string, unknown>;
  ok: boolean;
  mutated: boolean;
  summary: string;
  errorCode?: string;
}

export interface AssistantChatRequest {
  messages: AssistantChatMessage[];
  projectId?: string;
  timelineId?: string;
  skillId?: string;
  maxToolRounds?: number;
}

export interface AssistantChatResult {
  ok: boolean;
  available: boolean;
  configured: boolean;
  provider: AssistantProvider;
  model: string;
  reply: string;
  reason?: string;
  mutated: boolean;
  toolCalls: AssistantToolCallTrace[];
}

export interface AssistantStatus {
  configured: boolean;
  available: boolean;
  provider: AssistantProvider;
  model: string;
  baseUrl: string;
  maskedKey?: string;
  storageMode: 'safeStorage' | 'fallback';
  reason?: string;
}

export type FetchLike = (input: string | URL, init?: RequestInit) => Promise<Response>;

export interface AssistantAgentOptions {
  configStore?: AssistantConfigStore;
  configOptions?: AssistantConfigStoreOptions;
  sessionEngine: AssistantSessionEngineLike;
  fetchFn?: FetchLike;
  maxToolRounds?: number;
  requestTimeoutMs?: number;
}

const READ_ONLY_TOOLS = new Set([
  'zrjd_status',
  'openchatcut_status',
  'list_projects',
  'list_edit_sessions',
  'get_edit_session',
  'read_project',
  'read_timeline',
  'read_captions',
  'read_transcript',
  'find_transcript',
  'browse_library',
  'list_templates',
  'search_templates',
  'search_fonts',
  'list_audio',
  'probe_media',
  'ToolSearch',
  'export_preview_frames',
  'view_timeline_frames',
  'view_asset_frames',
  'read_export_history',
  'detect_jianying_draft_roots',
]);

const CURATED_TOOL_NAMES = [
  'read_project',
  'read_timeline',
  'read_captions',
  'read_transcript',
  'find_transcript',
  'browse_library',
  'list_templates',
  'search_templates',
  'list_audio',
  'ToolSearch',
  'edit_track',
  'edit_item',
  'update_item_props',
  'move_item',
  'set_item_timing',
  'duplicate_item',
  'remove_item',
  'split_item',
  'edit_timeline_ops',
  'manage_effects',
  'edit_captions',
  'add_motion_graphic',
  'add_audio',
  'manage_markers',
  'undo_last_change',
  'redo_last_change',
  'export_preview_frames',
  'view_timeline_frames',
] as const;

const BLOCKED_EXPORT_TOOLS = new Set(['submit_export', 'submit_render_job']);

interface NormalizedLlmToolCall {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
}

interface NormalizedLlmTurn {
  text: string;
  toolCalls: NormalizedLlmToolCall[];
}

function safeJsonParseObject(raw: unknown): Record<string, unknown> {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    return raw as Record<string, unknown>;
  }
  if (typeof raw === 'string' && raw.trim()) {
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      return {};
    }
  }
  return {};
}

function summarizeToolOutcome(toolName: string, result: unknown): string {
  if (result && typeof result === 'object') {
    const rec = result as Record<string, unknown>;
    if (typeof rec.summary === 'string' && rec.summary.trim()) return rec.summary;
    if (typeof rec.message === 'string' && rec.message.trim()) return rec.message;
    if (rec.ok === true) return `${toolName} 执行成功`;
  }
  return `${toolName} 已完成`;
}

function buildCuratedToolDefs(skill?: AssistantSkill) {
  const names = new Set<string>(CURATED_TOOL_NAMES);
  if (skill) {
    for (const t of skill.recommendedTools) {
      if (!BLOCKED_EXPORT_TOOLS.has(t)) names.add(t);
    }
  }
  return MCP_TOOL_CATALOG.filter(
    (entry) => names.has(entry.tool.name) && !BLOCKED_EXPORT_TOOLS.has(entry.tool.name),
  ).map((entry) => entry.tool);
}

function sanitizeEndpointBase(baseUrl: string, provider: AssistantProvider): string {
  const trimmed = (baseUrl || PROVIDER_DEFAULTS[provider].defaultBaseUrl).trim().replace(/\/+$/, '');
  return trimmed;
}

export class AssistantAgent {
  private readonly configStore: AssistantConfigStore;
  private readonly sessionEngine: AssistantSessionEngineLike;
  private readonly fetchFn: FetchLike;
  private readonly maxToolRounds: number;
  private readonly requestTimeoutMs: number;

  constructor(opts: AssistantAgentOptions) {
    this.configStore = opts.configStore ?? new AssistantConfigStore(opts.configOptions);
    this.sessionEngine = opts.sessionEngine;
    this.fetchFn = opts.fetchFn ?? ((input, init) => fetch(input, init));
    this.maxToolRounds = Math.max(1, Math.min(10, opts.maxToolRounds ?? 6));
    this.requestTimeoutMs = Math.max(3000, opts.requestTimeoutMs ?? 45_000);
  }

  listSkills(): AssistantSkill[] {
    return BUILTIN_ASSISTANT_SKILLS.map((s) => ({
      ...s,
      recommendedTools: [...s.recommendedTools],
    }));
  }

  async getStatus(): Promise<AssistantStatus> {
    const cfg = await this.configStore.getSanitizedConfig();
    if (!cfg.configured) {
      return {
        configured: false,
        available: false,
        provider: cfg.provider,
        model: cfg.model,
        baseUrl: cfg.baseUrl,
        storageMode: cfg.storageMode,
        reason: '未配置内置 AI 服务商密钥；可在“偏好设置 → 内置 AI 助手”中添加密钥，不影响本地剪辑与导出。',
      };
    }
    return {
      configured: true,
      available: true,
      provider: cfg.provider,
      model: cfg.model,
      baseUrl: cfg.baseUrl,
      ...(cfg.maskedKey ? { maskedKey: cfg.maskedKey } : {}),
      storageMode: cfg.storageMode,
    };
  }

  private buildSystemPrompt(req: AssistantChatRequest, skill?: AssistantSkill): string {
    const parts: string[] = [
      '你是「星火剪 (SparkCut)」内置视频剪辑助手。请用简洁清晰的日常中文（若用户使用英文则用英文）回复，避免堆砌底层技术术语。',
      '操作规则：',
      '1. 修改工程前可先调用 read_project / read_timeline 查看当前轨道与片段；必须使用工程内已存在的轨道编号（如 V1、V2、A1、A2、C1），严禁隐式新建或删除轨道。',
      '2. 如需确认画面效果，请调用 view_timeline_frames 或 export_preview_frames 进行后台静默抽帧；严禁主动触发正式成片导出（submit_export / submit_render_job 受安全保护禁止自动调用）。',
      '3. 调用修改类工具时，若未显式开启 edit_session，可自动带入当前 projectId 并由引擎按单写事务锁原子提交。',
    ];
    if (req.projectId) {
      parts.push(`当前打开的工程 ID: ${req.projectId}`);
    }
    if (req.timelineId) {
      parts.push(`当前活动时间轴 ID: ${req.timelineId}`);
    }
    if (skill) {
      parts.push(`当前启用技能插件「${skill.nameZh}」(${skill.id}): ${skill.systemHint}`);
    }
    return parts.join('\n');
  }

  private async executeAssistantTool(
    toolName: string,
    rawArgs: Record<string, unknown>,
    req: AssistantChatRequest,
  ): Promise<{ trace: AssistantToolCallTrace; payloadForModel: unknown }> {
    const safeArgs: Record<string, unknown> = { ...rawArgs };
    // R1.5 security: NEVER accept or forward approval tokens or unattended flags from model args.
    delete safeArgs.exportApprovalToken;
    delete safeArgs.allowUnattendedExport;
    delete safeArgs.userConfirmedExport;
    delete safeArgs.cliConfirmExport;

    if (req.projectId && typeof safeArgs.projectId !== 'string') {
      safeArgs.projectId = req.projectId;
    }
    if (req.timelineId && typeof safeArgs.timelineId !== 'string' && toolName !== 'list_projects') {
      safeArgs.timelineId = req.timelineId;
    }

    const isReadOnly = READ_ONLY_TOOLS.has(toolName);
    const isSessionControl =
      toolName === 'begin_edit_session' ||
      toolName === 'review_edit_session' ||
      toolName === 'discard_edit_session' ||
      toolName === 'recover_edit_session';
    if (!isReadOnly && !isSessionControl && !BLOCKED_EXPORT_TOOLS.has(toolName)) {
      if (typeof safeArgs.editSessionId !== 'string' || !safeArgs.editSessionId.trim()) {
        safeArgs.autoCommit = true;
      }
    }

    try {
      // Strictly route through SessionEngine with owner = 'mcp' (single-writer lock + R1.5 enforcement)
      const res = await this.sessionEngine.executeTool(toolName, safeArgs, 'mcp');
      const summary = summarizeToolOutcome(toolName, res);
      return {
        trace: {
          id: `${toolName}-${Date.now().toString(36)}`,
          toolName,
          args: safeArgs,
          ok: true,
          mutated: !isReadOnly && !BLOCKED_EXPORT_TOOLS.has(toolName),
          summary,
        },
        payloadForModel: res,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const isExportBlocked = isExportRequiresUserConfirmError(err) || msg.includes(EXPORT_REQUIRES_USER_CONFIRM);
      return {
        trace: {
          id: `${toolName}-${Date.now().toString(36)}`,
          toolName,
          args: safeArgs,
          ok: false,
          mutated: false,
          summary: isExportBlocked
            ? '已拦截自动导出：正式成片导出需要用户在界面点击“导出视频”确认。'
            : msg,
          ...(isExportBlocked ? { errorCode: EXPORT_REQUIRES_USER_CONFIRM } : {}),
        },
        payloadForModel: {
          ok: false,
          error: msg,
          ...(isExportBlocked ? { code: EXPORT_REQUIRES_USER_CONFIRM } : {}),
        },
      };
    }
  }

  private async invokeProviderTurn(
    secrets: ResolvedAssistantSecrets,
    systemPrompt: string,
    conversation: Array<
      | { role: 'user' | 'assistant'; content: string }
      | { role: 'assistant_tool_calls'; text: string; calls: NormalizedLlmToolCall[] }
      | { role: 'tool_result'; toolCallId: string; toolName: string; content: string }
    >,
    tools: ReturnType<typeof buildCuratedToolDefs>,
  ): Promise<NormalizedLlmTurn> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.requestTimeoutMs);
    try {
      if (secrets.provider === 'anthropic') {
        return await this.callAnthropic(secrets, systemPrompt, conversation, tools, controller.signal);
      }
      if (secrets.provider === 'gemini') {
        return await this.callGemini(secrets, systemPrompt, conversation, tools, controller.signal);
      }
      return await this.callOpenAiCompatible(secrets, systemPrompt, conversation, tools, controller.signal);
    } finally {
      clearTimeout(timer);
    }
  }

  private async callOpenAiCompatible(
    secrets: ResolvedAssistantSecrets,
    systemPrompt: string,
    conversation: Array<
      | { role: 'user' | 'assistant'; content: string }
      | { role: 'assistant_tool_calls'; text: string; calls: NormalizedLlmToolCall[] }
      | { role: 'tool_result'; toolCallId: string; toolName: string; content: string }
    >,
    tools: ReturnType<typeof buildCuratedToolDefs>,
    signal: AbortSignal,
  ): Promise<NormalizedLlmTurn> {
    const base = sanitizeEndpointBase(secrets.baseUrl, secrets.provider);
    const url = base.endsWith('/chat/completions') ? base : `${base}/chat/completions`;
    const messages: Array<Record<string, unknown>> = [{ role: 'system', content: systemPrompt }];
    for (const msg of conversation) {
      if (msg.role === 'user' || msg.role === 'assistant') {
        messages.push({ role: msg.role, content: msg.content });
      } else if (msg.role === 'assistant_tool_calls') {
        messages.push({
          role: 'assistant',
          content: msg.text || null,
          tool_calls: msg.calls.map((c) => ({
            id: c.id,
            type: 'function',
            function: {
              name: c.name,
              arguments: JSON.stringify(c.arguments),
            },
          })),
        });
      } else if (msg.role === 'tool_result') {
        messages.push({
          role: 'tool',
          tool_call_id: msg.toolCallId,
          content: msg.content,
        });
      }
    }

    const body: Record<string, unknown> = {
      model: secrets.model,
      messages,
      temperature: 0.2,
    };
    if (tools.length > 0) {
      body.tools = tools.map((t) => ({
        type: 'function',
        function: {
          name: t.name,
          description: t.description ?? '',
          parameters: t.inputSchema ?? { type: 'object', properties: {} },
        },
      }));
    }

    const res = await this.fetchFn(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${secrets.apiKey ?? ''}`,
      },
      body: JSON.stringify(body),
      signal,
    });
    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      throw new Error(`AI 服务返回错误 (${res.status}): ${errText.slice(0, 240) || res.statusText}`);
    }
    const json = (await res.json()) as Record<string, any>;
    const choice = Array.isArray(json.choices) ? json.choices[0] : undefined;
    const message = choice?.message ?? {};
    const text = typeof message.content === 'string' ? message.content : '';
    const rawCalls = Array.isArray(message.tool_calls) ? message.tool_calls : [];
    const toolCalls: NormalizedLlmToolCall[] = rawCalls
      .filter((c: any) => c && (c.function?.name || c.name))
      .map((c: any, idx: number) => ({
        id: String(c.id || `call_${idx}_${Date.now()}`),
        name: String(c.function?.name ?? c.name),
        arguments: safeJsonParseObject(c.function?.arguments ?? c.arguments),
      }));
    return { text, toolCalls };
  }

  private async callAnthropic(
    secrets: ResolvedAssistantSecrets,
    systemPrompt: string,
    conversation: Array<
      | { role: 'user' | 'assistant'; content: string }
      | { role: 'assistant_tool_calls'; text: string; calls: NormalizedLlmToolCall[] }
      | { role: 'tool_result'; toolCallId: string; toolName: string; content: string }
    >,
    tools: ReturnType<typeof buildCuratedToolDefs>,
    signal: AbortSignal,
  ): Promise<NormalizedLlmTurn> {
    const base = sanitizeEndpointBase(secrets.baseUrl, 'anthropic');
    const url = base.endsWith('/messages') ? base : `${base}/messages`;
    const messages: Array<Record<string, unknown>> = [];
    for (const msg of conversation) {
      if (msg.role === 'user' || msg.role === 'assistant') {
        messages.push({ role: msg.role, content: msg.content });
      } else if (msg.role === 'assistant_tool_calls') {
        const blocks: Array<Record<string, unknown>> = [];
        if (msg.text) blocks.push({ type: 'text', text: msg.text });
        for (const c of msg.calls) {
          blocks.push({ type: 'tool_use', id: c.id, name: c.name, input: c.arguments });
        }
        messages.push({ role: 'assistant', content: blocks });
      } else if (msg.role === 'tool_result') {
        const last = messages[messages.length - 1];
        const block = { type: 'tool_result', tool_use_id: msg.toolCallId, content: msg.content };
        if (last && last.role === 'user' && Array.isArray(last.content)) {
          (last.content as Array<Record<string, unknown>>).push(block);
        } else {
          messages.push({ role: 'user', content: [block] });
        }
      }
    }

    const body: Record<string, unknown> = {
      model: secrets.model,
      max_tokens: 2048,
      system: systemPrompt,
      messages,
    };
    if (tools.length > 0) {
      body.tools = tools.map((t) => ({
        name: t.name,
        description: t.description ?? '',
        input_schema: t.inputSchema ?? { type: 'object', properties: {} },
      }));
    }

    const res = await this.fetchFn(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': secrets.apiKey ?? '',
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify(body),
      signal,
    });
    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      throw new Error(`Anthropic 接口返回错误 (${res.status}): ${errText.slice(0, 240) || res.statusText}`);
    }
    const json = (await res.json()) as Record<string, any>;
    const content = Array.isArray(json.content) ? json.content : [];
    const textParts: string[] = [];
    const toolCalls: NormalizedLlmToolCall[] = [];
    for (const block of content) {
      if (block?.type === 'text' && typeof block.text === 'string') {
        textParts.push(block.text);
      } else if (block?.type === 'tool_use' && typeof block.name === 'string') {
        toolCalls.push({
          id: String(block.id || `toolu_${Date.now()}`),
          name: block.name,
          arguments: safeJsonParseObject(block.input),
        });
      }
    }
    return { text: textParts.join('\n').trim(), toolCalls };
  }

  private async callGemini(
    secrets: ResolvedAssistantSecrets,
    systemPrompt: string,
    conversation: Array<
      | { role: 'user' | 'assistant'; content: string }
      | { role: 'assistant_tool_calls'; text: string; calls: NormalizedLlmToolCall[] }
      | { role: 'tool_result'; toolCallId: string; toolName: string; content: string }
    >,
    tools: ReturnType<typeof buildCuratedToolDefs>,
    signal: AbortSignal,
  ): Promise<NormalizedLlmTurn> {
    const base = sanitizeEndpointBase(secrets.baseUrl, 'gemini');
    const url = `${base}/models/${encodeURIComponent(secrets.model)}:generateContent`;
    const contents: Array<Record<string, unknown>> = [];
    for (const msg of conversation) {
      if (msg.role === 'user') {
        contents.push({ role: 'user', parts: [{ text: msg.content }] });
      } else if (msg.role === 'assistant') {
        contents.push({ role: 'model', parts: [{ text: msg.content }] });
      } else if (msg.role === 'assistant_tool_calls') {
        const parts: Array<Record<string, unknown>> = [];
        if (msg.text) parts.push({ text: msg.text });
        for (const c of msg.calls) {
          parts.push({ functionCall: { name: c.name, args: c.arguments } });
        }
        contents.push({ role: 'model', parts });
      } else if (msg.role === 'tool_result') {
        let parsedResp: unknown = { result: msg.content };
        try {
          parsedResp = JSON.parse(msg.content);
        } catch {
          // keep text wrapper
        }
        contents.push({
          role: 'user',
          parts: [
            {
              functionResponse: {
                name: msg.toolName,
                response: { output: parsedResp },
              },
            },
          ],
        });
      }
    }

    const body: Record<string, unknown> = {
      systemInstruction: { parts: [{ text: systemPrompt }] },
      contents,
    };
    if (tools.length > 0) {
      body.tools = [
        {
          functionDeclarations: tools.map((t) => ({
            name: t.name,
            description: t.description ?? '',
            parameters: t.inputSchema ?? { type: 'object', properties: {} },
          })),
        },
      ];
    }

    const res = await this.fetchFn(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': secrets.apiKey ?? '',
      },
      body: JSON.stringify(body),
      signal,
    });
    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      throw new Error(`Gemini 接口返回错误 (${res.status}): ${errText.slice(0, 240) || res.statusText}`);
    }
    const json = (await res.json()) as Record<string, any>;
    const candidate = Array.isArray(json.candidates) ? json.candidates[0] : undefined;
    const parts = Array.isArray(candidate?.content?.parts) ? candidate.content.parts : [];
    const textParts: string[] = [];
    const toolCalls: NormalizedLlmToolCall[] = [];
    for (let i = 0; i < parts.length; i += 1) {
      const part = parts[i];
      if (typeof part?.text === 'string') {
        textParts.push(part.text);
      } else if (part?.functionCall && typeof part.functionCall.name === 'string') {
        toolCalls.push({
          id: `gem_${i}_${Date.now()}`,
          name: part.functionCall.name,
          arguments: safeJsonParseObject(part.functionCall.args),
        });
      }
    }
    return { text: textParts.join('\n').trim(), toolCalls };
  }

  async chat(request: AssistantChatRequest): Promise<AssistantChatResult> {
    const secrets = await this.configStore.resolveRuntimeSecrets();
    if (!secrets.apiKey) {
      const reason =
        '尚未配置内置 AI 助手密钥。请前往「偏好设置 → 内置 AI 助手」填写对应服务商密钥；本地剪辑与导出功能仍可正常使用。';
      return {
        ok: false,
        available: false,
        configured: false,
        provider: secrets.provider,
        model: secrets.model,
        reply: reason,
        reason,
        mutated: false,
        toolCalls: [],
      };
    }

    const skill = request.skillId
      ? BUILTIN_ASSISTANT_SKILLS.find((s) => s.id === request.skillId)
      : undefined;
    const systemPrompt = this.buildSystemPrompt(request, skill);
    const tools = buildCuratedToolDefs(skill);

    const conversation: Array<
      | { role: 'user' | 'assistant'; content: string }
      | { role: 'assistant_tool_calls'; text: string; calls: NormalizedLlmToolCall[] }
      | { role: 'tool_result'; toolCallId: string; toolName: string; content: string }
    > = request.messages
      .filter((m) => m.role === 'user' || m.role === 'assistant')
      .map((m) => ({ role: m.role as 'user' | 'assistant', content: String(m.content ?? '') }));

    if (conversation.length === 0) {
      return {
        ok: false,
        available: true,
        configured: true,
        provider: secrets.provider,
        model: secrets.model,
        reply: '请输入您想让助手协助处理的剪辑需求。',
        reason: 'empty-messages',
        mutated: false,
        toolCalls: [],
      };
    }

    const traces: AssistantToolCallTrace[] = [];
    let mutated = false;
    const rounds = Math.max(1, Math.min(this.maxToolRounds, request.maxToolRounds ?? this.maxToolRounds));
    let finalReply = '';

    try {
      for (let round = 0; round < rounds; round += 1) {
        const turn = await this.invokeProviderTurn(secrets, systemPrompt, conversation, tools);
        if (turn.toolCalls.length === 0) {
          finalReply = turn.text || '已完成处理。';
          break;
        }

        conversation.push({
          role: 'assistant_tool_calls',
          text: turn.text,
          calls: turn.toolCalls,
        });

        for (const call of turn.toolCalls) {
          const { trace, payloadForModel } = await this.executeAssistantTool(
            call.name,
            call.arguments,
            request,
          );
          traces.push(trace);
          if (trace.mutated) mutated = true;
          const serialized = JSON.stringify(payloadForModel);
          conversation.push({
            role: 'tool_result',
            toolCallId: call.id,
            toolName: call.name,
            content: serialized.length > 16_000 ? `${serialized.slice(0, 16_000)}...(truncated)` : serialized,
          });
        }

        if (round === rounds - 1) {
          finalReply =
            turn.text ||
            `已完成 ${traces.filter((t) => t.ok).length} 项剪辑操作（共执行 ${traces.length} 次工具调用）。`;
        }
      }

      return {
        ok: true,
        available: true,
        configured: true,
        provider: secrets.provider,
        model: secrets.model,
        reply: finalReply,
        mutated,
        toolCalls: traces,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const offlineHint = /fetch failed|ENOTFOUND|ECONNREFUSED|ETIMEDOUT|aborted/i.test(msg)
        ? `当前网络不可达或连接超时，内置联网助手暂不可用（不影响本地剪辑与导出）：${msg}`
        : msg;
      return {
        ok: false,
        available: false,
        configured: true,
        provider: secrets.provider,
        model: secrets.model,
        reply: offlineHint,
        reason: offlineHint,
        mutated,
        toolCalls: traces,
      };
    }
  }
}
