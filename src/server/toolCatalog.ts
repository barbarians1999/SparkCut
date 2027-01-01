import type { Tool } from '@modelcontextprotocol/sdk/types.js';
import {
  ASPECT_PRESETS,
  CAPTION_MOTION_OPTIONS,
  CAPTION_TEMPLATE_IDS,
  CLIP_BLEND_MODES,
  CLIP_MASK_PRESETS,
  FX_ORDER,
  LUT_ORDER,
  PAPER_PRESET_IDS,
  PICTURE_ANIMATIONS,
  TITLE_ANIMATIONS,
  TRANSITION_ORDER,
  VECTOR_SHAPE_KINDS,
} from '../core/catalogs';

export type McpToolCategory =
  | 'control'
  | 'session'
  | 'read'
  | 'media'
  | 'timeline'
  | 'effects'
  | 'captions'
  | 'audio'
  | 'shader'
  | 'export';

export interface CatalogToolEntry {
  readonly category: McpToolCategory;
  readonly tool: Tool;
}

const CAPTION_ACTIONS = [
  'enable',
  'disable',
  'hide_overlay',
  'show_overlay',
  'cue_add',
  'cue_update',
  'cue_timing',
  'cue_split',
  'cue_merge',
  'cue_remove',
  'import_srt',
  'paste_transcript',
  'display_text',
  'template',
  'style',
  'animation',
  'layout',
  'layout_policy',
  'positions',
  'bilingual',
  'language_mode',
  'source_add',
  'source_list',
  'source_remove',
  'source_set',
  'source_update',
  'track',
] as const;

const ASPECT_RATIOS = ASPECT_PRESETS.map((a) => a.label);
const MARKER_COLORS = ['blue', 'cyan', 'fuchsia', 'green', 'pink', 'purple', 'red', 'yellow'] as const;

const SESSION_ID_PROP = {
  type: 'string',
  description: 'Active editSessionId from begin_edit_session (or pass autoCommit: true for single-call atomic commit).',
} as const;

const AUTO_COMMIT_PROP = {
  type: 'boolean',
  description: 'When true and editSessionId is omitted, automatically open, apply, and commit a short-lived edit session.',
} as const;

export const MCP_TOOL_CATALOG: readonly CatalogToolEntry[] = [
  // ── Control & Project ───────────────────────────────────────────────────────
  {
    category: 'control',
    tool: {
      name: 'zrjd_status',
      description: 'Show ZuorenJiandao 2.0 server status, active project, edit locks, HW capabilities, and tool count.',
      inputSchema: { type: 'object', properties: {} },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
  },
  {
    category: 'control',
    tool: {
      name: 'openchatcut_status',
      description: 'Compatibility alias for zrjd_status.',
      inputSchema: { type: 'object', properties: {} },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
  },
  {
    category: 'control',
    tool: {
      name: 'list_projects',
      description: 'List ZuorenJiandao 2.0 (.zrjd2) projects, newest first.',
      inputSchema: {
        type: 'object',
        properties: {
          includeDeleted: { type: 'boolean' },
          editorBaseUrl: { type: 'string' },
        },
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
  },
  {
    category: 'control',
    tool: {
      name: 'create_project',
      description: 'Create an empty .zrjd2 project with default timeline (C1, V2, V1, A1, A2).',
      inputSchema: {
        type: 'object',
        properties: {
          name: { type: 'string' },
          id: { type: 'string' },
          compositionWidth: { type: 'integer', minimum: 64 },
          compositionHeight: { type: 'integer', minimum: 64 },
          width: { type: 'integer', minimum: 64 },
          height: { type: 'integer', minimum: 64 },
          fps: { type: 'number', minimum: 1, maximum: 240 },
          editorBaseUrl: { type: 'string' },
        },
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
  },
  {
    category: 'control',
    tool: {
      name: 'delete_project',
      description: 'Delete a project (soft-delete to .trash by default; pass permanent=true to purge an active or trashed project; pass fromTrash=true to target only .trash). Blocked if an active target is locked by an active edit session.',
      inputSchema: {
        type: 'object',
        properties: {
          projectId: { type: 'string' },
          permanent: { type: 'boolean' },
          fromTrash: { type: 'boolean' },
          expectedName: { type: 'string' },
          confirmName: { type: 'string' },
          force: { type: 'boolean' },
        },
        required: ['projectId'],
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
  },
  {
    category: 'control',
    tool: {
      name: 'restore_project',
      description: 'Restore a soft-deleted project from .trash.',
      inputSchema: {
        type: 'object',
        properties: {
          projectId: { type: 'string' },
          editorBaseUrl: { type: 'string' },
        },
        required: ['projectId'],
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
  },
  {
    category: 'control',
    tool: {
      name: 'duplicate_project',
      description: 'Duplicate a project including its media folder and timelines.',
      inputSchema: {
        type: 'object',
        properties: {
          projectId: { type: 'string' },
          name: { type: 'string' },
          newId: { type: 'string' },
          editorBaseUrl: { type: 'string' },
        },
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
  },
  {
    category: 'control',
    tool: {
      name: 'rename_project',
      description: 'Rename an existing project.',
      inputSchema: {
        type: 'object',
        properties: {
          projectId: { type: 'string' },
          name: { type: 'string' },
          editorBaseUrl: { type: 'string' },
        },
        required: ['name'],
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
  },
  {
    category: 'control',
    tool: {
      name: 'target_project',
      description: 'Bind this session to a stored projectId (supports prefix match). Pass readOnly=true for lockless reads.',
      inputSchema: {
        type: 'object',
        properties: {
          projectId: { type: 'string' },
          readOnly: { type: 'boolean' },
          openInEditor: { type: 'boolean' },
          editorBaseUrl: { type: 'string' },
        },
        required: ['projectId'],
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
  },
  {
    category: 'control',
    tool: {
      name: 'get_editor_url',
      description: 'Return the editor URL for the targeted or named project.',
      inputSchema: {
        type: 'object',
        properties: {
          projectId: { type: 'string' },
          editorBaseUrl: { type: 'string' },
        },
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
  },

  // ── Edit Session Lock ───────────────────────────────────────────────────────
  {
    category: 'session',
    tool: {
      name: 'begin_edit_session',
      description: 'Acquire single-writer edit.lock and open an atomic draft edit session for a project.',
      inputSchema: {
        type: 'object',
        properties: {
          projectId: { type: 'string' },
          owner: { type: 'string', enum: ['ui', 'mcp', 'cli'] },
          clientName: { type: 'string' },
          approvalMode: { type: 'string', enum: ['auto', 'manual'] },
          summary: { type: 'string' },
        },
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
  },
  {
    category: 'session',
    tool: {
      name: 'get_edit_session',
      description: 'Inspect current or specific edit session state, lock holder, and undo/redo depth.',
      inputSchema: {
        type: 'object',
        properties: {
          editSessionId: { type: 'string' },
          projectId: { type: 'string' },
        },
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
  },
  {
    category: 'session',
    tool: {
      name: 'list_edit_sessions',
      description: 'List active/recorded/stale edit sessions and current edit.lock state for a project or across all projects.',
      inputSchema: {
        type: 'object',
        properties: {
          projectId: { type: 'string' },
          allProjects: { type: 'boolean' },
          staleOnly: { type: 'boolean' },
        },
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
  },
  {
    category: 'session',
    tool: {
      name: 'review_edit_session',
      description: 'Validate and atomically commit the draft edit session to disk, notify Desktop UI, and release edit.lock.',
      inputSchema: {
        type: 'object',
        properties: {
          editSessionId: { type: 'string' },
          summary: { type: 'string' },
        },
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
  },
  {
    category: 'session',
    tool: {
      name: 'discard_edit_session',
      description: 'Roll back uncommitted draft changes and release edit.lock.',
      inputSchema: {
        type: 'object',
        properties: {
          editSessionId: { type: 'string' },
        },
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
  },
  {
    category: 'session',
    tool: {
      name: 'recover_edit_session',
      description: 'Recover stale dead-PID edit.lock or orphaned/zombie drafting sessions on a project (or release all stale sessions across projects).',
      inputSchema: {
        type: 'object',
        properties: {
          projectId: { type: 'string' },
          editSessionId: { type: 'string' },
          action: { type: 'string', enum: ['resume', 'discard', 'unlock'] },
          force: { type: 'boolean' },
          releaseAllStale: { type: 'boolean' },
        },
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
  },

  // ── Read & Inspect ──────────────────────────────────────────────────────────
  {
    category: 'read',
    tool: {
      name: 'read_project',
      description: 'Read project overview, timeline, assets, or compact inspect health digest (supports draft view when editSessionId is supplied).',
      inputSchema: {
        type: 'object',
        properties: {
          projectId: { type: 'string' },
          editSessionId: { type: 'string' },
          view: { type: 'string', enum: ['timeline', 'assets', 'inspect'] },
          timelineId: { type: 'string' },
          track: { type: 'string' },
          fromFrame: { type: 'number' },
          toFrame: { type: 'number' },
          fromSeconds: { type: 'number' },
          toSeconds: { type: 'number' },
          itemId: { type: 'string' },
          assetId: { type: 'string' },
          code: { type: 'boolean' },
          maxCaptionWidth: { type: 'number' },
          captionTrackId: { type: 'string' },
          includeTimelineList: { type: 'boolean' },
        },
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
  },
  {
    category: 'read',
    tool: {
      name: 'read_timeline',
      description: 'Read timeline summary, tracks, clips, transitions, and markers with optional track/frame/time filtering.',
      inputSchema: {
        type: 'object',
        properties: {
          projectId: { type: 'string' },
          editSessionId: { type: 'string' },
          timelineId: { type: 'string' },
          trackId: { type: 'string' },
          track: { type: 'string' },
          fromFrame: { type: 'number' },
          toFrame: { type: 'number' },
          fromSeconds: { type: 'number' },
          toSeconds: { type: 'number' },
          summaryOnly: { type: 'boolean' },
        },
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
  },
  {
    category: 'read',
    tool: {
      name: 'read_captions',
      description: 'Read caption track configuration, resolved pages, and cues.',
      inputSchema: {
        type: 'object',
        properties: {
          projectId: { type: 'string' },
          editSessionId: { type: 'string' },
          timelineId: { type: 'string' },
          captionTrackId: { type: 'string' },
          list: { type: 'boolean' },
        },
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
  },
  {
    category: 'read',
    tool: {
      name: 'read_transcript',
      description: 'Read grouped transcript phrases from timeline items or media pool assets.',
      inputSchema: {
        type: 'object',
        properties: {
          projectId: { type: 'string' },
          editSessionId: { type: 'string' },
          timelineId: { type: 'string' },
          itemId: { type: 'string' },
          track: { type: 'string' },
          silenceThresholdSeconds: { type: 'number', minimum: 0, maximum: 10 },
          maxWordsPerPhrase: { type: 'integer', minimum: 1, maximum: 100 },
          offset: { type: 'integer', minimum: 0 },
          limit: { type: 'integer', minimum: 1, maximum: 200 },
        },
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
  },
  {
    category: 'read',
    tool: {
      name: 'find_transcript',
      description: 'Search spoken words/phrases across timeline items or a specific media asset and return timeline frame coordinates.',
      inputSchema: {
        type: 'object',
        properties: {
          query: { type: 'string' },
          projectId: { type: 'string' },
          editSessionId: { type: 'string' },
          timelineId: { type: 'string' },
          asset: { type: 'string' },
          track: { type: 'string' },
          fuzzy: { type: 'boolean' },
          includeWordTimestamps: { type: 'boolean' },
          limit: { type: 'integer', minimum: 1, maximum: 100 },
        },
        required: ['query'],
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
  },
  {
    category: 'read',
    tool: {
      name: 'browse_library',
      description: `Browse ZuorenJiandao 2.0 built-in library: 37 FX (${FX_ORDER.slice(0, 3).join(', ')}...), 16 LUTs/looks, 21+1 transitions, 10 zoom shapes, 10 zuoren-explainer-* kits, paper presets, and bundled audio.`,
      inputSchema: {
        type: 'object',
        properties: {
          category: {
            type: 'string',
            enum: ['motion-graphics', 'luts', 'zoom', 'fx', 'audio-fx', 'sound-effects', 'transitions', 'papers', 'text-presets', 'captions'],
          },
          group: { type: 'string' },
          query: { type: 'string' },
          id: { type: 'string' },
          limit: { type: 'integer', minimum: 1, maximum: 100 },
          offset: { type: 'integer', minimum: 0 },
        },
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
  },
  {
    category: 'read',
    tool: {
      name: 'list_templates',
      description: 'List built-in motion-graphic explainer kits (zuoren-explainer-*) and template categories.',
      inputSchema: {
        type: 'object',
        properties: {
          category: { type: 'string' },
        },
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
  },
  {
    category: 'read',
    tool: {
      name: 'search_templates',
      description: 'Search built-in explainer/motion-graphic templates by name, description, or tag.',
      inputSchema: {
        type: 'object',
        properties: {
          query: { type: 'string' },
        },
        required: ['query'],
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
  },
  {
    category: 'read',
    tool: {
      name: 'search_fonts',
      description: 'Search bundled fonts (assets/fonts + public/fonts), Google font catalog, and installed OS system fonts.',
      inputSchema: {
        type: 'object',
        properties: {
          query: { type: 'string' },
          projectId: { type: 'string' },
        },
        required: ['query'],
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
  },
  {
    category: 'read',
    tool: {
      name: 'list_audio',
      description: 'List bundled audio tracks (assets/audio/*) and project media-pool audio assets.',
      inputSchema: {
        type: 'object',
        properties: {
          projectId: { type: 'string' },
          editSessionId: { type: 'string' },
        },
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
  },
  {
    category: 'read',
    tool: {
      name: 'probe_media',
      description: 'Probe a local media file or project media-pool asset using ffprobe (dimensions, fps, duration, codecs, audio).',
      inputSchema: {
        type: 'object',
        properties: {
          source: { type: 'string' },
          projectId: { type: 'string' },
          editSessionId: { type: 'string' },
        },
        required: ['source'],
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
  },
  {
    category: 'read',
    tool: {
      name: 'ToolSearch',
      description: 'Search available ZuorenJiandao 2.0 MCP tools by keyword or category.',
      inputSchema: {
        type: 'object',
        properties: {
          query: { type: 'string' },
          category: { type: 'string' },
          limit: { type: 'integer', minimum: 1, maximum: 100 },
        },
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
  },

  // ── Media Pool & Import ─────────────────────────────────────────────────────
  {
    category: 'media',
    tool: {
      name: 'manage_media_pool',
      description: 'Manage media folders and assets: list, scan_unused, clean_unused, create_folder, rename_folder, delete_empty_folder, move_assets, rename_asset, favorite_assets, unfavorite_assets, delete_assets, relink_asset, replace_asset, set_transcript.',
      inputSchema: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: [
              'list',
              'scan_unused',
              'clean_unused',
              'create_folder',
              'rename_folder',
              'delete_empty_folder',
              'move_assets',
              'rename_asset',
              'favorite_assets',
              'unfavorite_assets',
              'delete_assets',
              'relink_asset',
              'replace_asset',
              'set_transcript',
            ],
          },
          assetId: { type: 'string' },
          assetIds: { type: ['string', 'array'], items: { type: 'string' } },
          itemId: { type: 'string' },
          track: { type: 'string' },
          oldSrc: { type: 'string' },
          path: { type: 'string' },
          scope: { type: 'string', enum: ['asset', 'clip'] },
          syncDuration: { type: 'string', enum: ['auto', 'keep', 'source'] },
          preserveName: { type: 'boolean' },
          timelineId: { type: 'string' },
          folderPath: { type: 'string' },
          name: { type: 'string' },
          newName: { type: 'string' },
          parentPath: { type: 'string' },
          targetPath: { type: 'string' },
          src: { type: 'string' },
          durationInFrames: { type: 'integer', minimum: 1 },
          width: { type: 'integer', minimum: 1 },
          height: { type: 'integer', minimum: 1 },
          sourceFilename: { type: 'string' },
          transcript: { type: 'array', items: { type: 'object' } },
          transcriptStale: { type: 'boolean' },
          transcriptGenerationId: { type: 'string' },
          confirm: { type: 'boolean' },
          editSessionId: SESSION_ID_PROP,
          autoCommit: AUTO_COMMIT_PROP,
        },
        required: ['action'],
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
  },
  {
    category: 'media',
    tool: {
      name: 'import_asset',
      description: 'Import one local media file (video/image/audio/gif/svg) into the project media pool with ffprobe metadata and SHA-1 dedup.',
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string' },
          folderPath: { type: 'string' },
          editSessionId: SESSION_ID_PROP,
          autoCommit: AUTO_COMMIT_PROP,
        },
        required: ['path'],
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
  },
  {
    category: 'media',
    tool: {
      name: 'import_assets',
      description: 'Batch import multiple local media files into the project media pool with ffprobe metadata and SHA-1 dedup.',
      inputSchema: {
        type: 'object',
        properties: {
          paths: { type: 'array', items: { type: 'string' }, minItems: 1 },
          folderPath: { type: 'string' },
          editSessionId: SESSION_ID_PROP,
          autoCommit: AUTO_COMMIT_PROP,
        },
        required: ['paths'],
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
  },
  {
    category: 'media',
    tool: {
      name: 'import_folder',
      description: 'Import all supported media files from a local folder (recursively by default) into the project media pool.',
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string' },
          recursive: { type: 'boolean' },
          extensions: { type: 'array', items: { type: 'string' } },
          folderPath: { type: 'string' },
          editSessionId: SESSION_ID_PROP,
          autoCommit: AUTO_COMMIT_PROP,
        },
        required: ['path'],
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
  },
  {
    category: 'media',
    tool: {
      name: 'replace_asset',
      description:
        'Non-ripple in-place media file replacement: re-probes the new local file (metadata & SHA-1 hash) and updates the target asset and referencing timeline clip(s) in place while preserving subtitles, clip startFrame, volume, fades, effects, masks, and keyframes.',
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Local path to the replacement media file.' },
          src: { type: 'string', description: 'Alias for path.' },
          assetId: { type: 'string', description: 'Target media pool asset ID, prefix, or unique name.' },
          itemId: { type: 'string', description: 'Target timeline clip ID or prefix.' },
          track: { type: 'string', description: 'Target track ID/alias when the track holds a single replaceable media clip (e.g. A1).' },
          oldSrc: { type: 'string', description: 'Old file path or filename to match.' },
          timelineId: { type: 'string' },
          scope: { type: 'string', enum: ['asset', 'clip'] },
          syncDuration: { type: 'string', enum: ['auto', 'keep', 'source'] },
          preserveName: { type: 'boolean' },
          name: { type: 'string' },
          editSessionId: SESSION_ID_PROP,
          autoCommit: AUTO_COMMIT_PROP,
        },
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
  },

  // ── Timeline & Authoring ────────────────────────────────────────────────────
  {
    category: 'timeline',
    tool: {
      name: 'manage_timelines',
      description: 'Manage timelines/sequences: list, create, duplicate, switch, update, delete, insert, pack_compound, unpack_compound, import_from_project.',
      inputSchema: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: ['list', 'create', 'duplicate', 'switch', 'update', 'delete', 'insert', 'pack_compound', 'unpack_compound', 'import_from_project'],
          },
          sourceProjectId: { type: 'string' },
          sourceTimelineId: { type: 'string' },
          insertIntoActive: { type: 'boolean' },
          timelineId: { type: 'string' },
          timelineIds: { type: 'array', items: { type: 'string' } },
          name: { type: 'string' },
          ratio: { type: 'string', enum: ASPECT_RATIOS },
          width: { type: 'integer' },
          height: { type: 'integer' },
          fps: { type: 'number' },
          fit: { type: 'string', enum: ['contain', 'cover'] },
          hidden: { type: 'boolean' },
          activate: { type: 'boolean' },
          timelines: { type: 'array', items: { type: 'object' } },
          track: { type: 'string' },
          startFrame: { type: 'integer', minimum: 0 },
          sourceStartFrame: { type: 'integer', minimum: 0 },
          sourceDurationInFrames: { type: 'integer', minimum: 1 },
          playbackRate: { type: 'number', minimum: 0.1, maximum: 8 },
          itemIds: { type: 'array', items: { type: 'string' } },
          itemId: { type: 'string' },
          editSessionId: SESSION_ID_PROP,
          autoCommit: AUTO_COMMIT_PROP,
        },
        required: ['action'],
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
  },
  {
    category: 'timeline',
    tool: {
      name: 'edit_track',
      description: 'Manage timeline tracks: list, create (add), update (rename), delete (with cascade), reorder, set_default_import, select, tighten, reorder_items.',
      inputSchema: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: [
              'list',
              'create',
              'update',
              'delete',
              'tighten',
              'reorder_items',
              'reorder',
              'set_default_import',
              'select',
              'add',
              'rename',
            ],
          },
          json: { type: ['string', 'object'] },
          timelineId: { type: 'string' },
          trackType: { type: 'string', enum: ['video', 'audio', 'caption'] },
          kind: { type: 'string', enum: ['video', 'audio', 'caption'] },
          visualRole: { type: 'string', enum: ['text', 'effect'] },
          name: { type: 'string' },
          count: { type: 'integer', minimum: 1, maximum: 20 },
          hidden: { type: 'boolean' },
          muted: { type: 'boolean' },
          soloed: { type: 'boolean' },
          locked: { type: 'boolean' },
          heightPx: { type: 'number', minimum: 20, maximum: 400 },
          isMain: { type: 'boolean' },
          cascade: { type: 'boolean' },
          direction: { type: 'string', enum: ['up', 'down'] },
          toIndex: { type: 'integer', minimum: 0 },
          targetIndex: { type: 'integer', minimum: 0 },
          trackOrder: { type: 'array', items: { type: 'string' } },
          defaultFor: { type: 'string', enum: ['video', 'audio', 'caption'] },
          role: { type: 'string', enum: ['anchor', 'follower'] },
          audioRouting: { type: 'object' },
          trackId: { type: 'string' },
          trackIds: { type: 'array', items: { type: 'string' } },
          editSessionId: SESSION_ID_PROP,
          autoCommit: AUTO_COMMIT_PROP,
        },
        required: ['action'],
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
  },
  {
    category: 'timeline',
    tool: {
      name: 'edit_item',
      description: `Unified atomic adds/updates/deletes across video/image/gif/svg/audio/text/solid/shape/motion-graphic/camera/mosaic/sequence/effect/transition/zoom. Supports operation='replace_clip_slot' (non-ripple in-place source swap preserving timing/transitions/effects/keyframes), operation='slip', and all ${FX_ORDER.length} FX, ${LUT_ORDER.length} LUTs, ${TRANSITION_ORDER.length} visual transitions, ${CLIP_MASK_PRESETS.length} mask presets, ${CLIP_BLEND_MODES.length} blend modes, ${PAPER_PRESET_IDS.length} paper presets, ${TITLE_ANIMATIONS.length} title animations, ${PICTURE_ANIMATIONS.length} picture animations, and ${VECTOR_SHAPE_KINDS.length} vector shapes.`,
      inputSchema: {
        type: 'object',
        properties: {
          timelineId: { type: 'string' },
          adds: { type: 'array', items: { type: 'object' } },
          updates: { type: 'array', items: { type: 'object' } },
          deletes: { type: 'array', items: { type: 'object' } },
          ripple: { type: 'boolean' },
          validateOnly: { type: 'boolean' },
          editSessionId: SESSION_ID_PROP,
          autoCommit: AUTO_COMMIT_PROP,
        },
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
  },
  {
    category: 'timeline',
    tool: {
      name: 'update_item_props',
      description: 'Update editable props of a timeline item (text, colors, fontFamily, paperPreset, archivalCard, explainer props, etc.).',
      inputSchema: {
        type: 'object',
        properties: {
          itemId: { type: 'string' },
          timelineId: { type: 'string' },
          props: { type: 'object' },
          editSessionId: SESSION_ID_PROP,
          autoCommit: AUTO_COMMIT_PROP,
        },
        required: ['itemId', 'props'],
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
  },
  {
    category: 'timeline',
    tool: {
      name: 'move_item',
      description: 'Move a timeline clip to another track and/or startFrame.',
      inputSchema: {
        type: 'object',
        properties: {
          itemId: { type: 'string' },
          timelineId: { type: 'string' },
          track: { type: 'string' },
          startFrame: { type: 'integer', minimum: 0 },
          editSessionId: SESSION_ID_PROP,
          autoCommit: AUTO_COMMIT_PROP,
        },
        required: ['itemId'],
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
  },
  {
    category: 'timeline',
    tool: {
      name: 'set_item_timing',
      description: 'Change clip startFrame, durationInFrames, fadeInSeconds, fadeOutSeconds, optionally rippling subsequent clips on the track.',
      inputSchema: {
        type: 'object',
        properties: {
          itemId: { type: 'string' },
          timelineId: { type: 'string' },
          startFrame: { type: 'integer', minimum: 0 },
          durationInFrames: { type: 'integer', minimum: 1 },
          fadeInSeconds: { type: 'number', minimum: 0 },
          fadeOutSeconds: { type: 'number', minimum: 0 },
          ripple: { type: 'boolean' },
          editSessionId: SESSION_ID_PROP,
          autoCommit: AUTO_COMMIT_PROP,
        },
        required: ['itemId'],
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
  },
  {
    category: 'timeline',
    tool: {
      name: 'duplicate_item',
      description: 'Duplicate a timeline clip and append it to the end of its track.',
      inputSchema: {
        type: 'object',
        properties: {
          itemId: { type: 'string' },
          timelineId: { type: 'string' },
          editSessionId: SESSION_ID_PROP,
          autoCommit: AUTO_COMMIT_PROP,
        },
        required: ['itemId'],
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
  },
  {
    category: 'timeline',
    tool: {
      name: 'remove_item',
      description: 'Delete one or more timeline clips (pass ripple=true to close the gap on the track).',
      inputSchema: {
        type: 'object',
        properties: {
          itemId: { type: 'string' },
          itemIds: { type: 'array', items: { type: 'string' } },
          timelineId: { type: 'string' },
          ripple: { type: 'boolean' },
          editSessionId: SESSION_ID_PROP,
          autoCommit: AUTO_COMMIT_PROP,
        },
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    },
  },
  {
    category: 'timeline',
    tool: {
      name: 'edit_timeline_ops',
      description: 'Advanced timeline operations: group, ungroup, set_interaction, bind_to_main, unbind_from_main, trim_left, trim_right, slip, detach_audio, replace_clip.',
      inputSchema: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: [
              'group',
              'ungroup',
              'set_interaction',
              'bind_to_main',
              'unbind_from_main',
              'trim_left',
              'trim_right',
              'slip',
              'detach_audio',
              'replace_clip',
            ],
          },
          timelineId: { type: 'string' },
          itemId: { type: 'string' },
          itemIds: { type: 'array', items: { type: 'string' } },
          mainClipId: { type: 'string' },
          atFrame: { type: 'integer', minimum: 0 },
          srcInFrame: { type: 'integer', minimum: 0 },
          ripple: { type: 'boolean' },
          assetId: { type: 'string' },
          magnet: { type: 'boolean' },
          mainTrackMagnet: { type: 'boolean' },
          linkage: { type: 'boolean' },
          snapping: { type: 'boolean' },
          previewAxis: { type: 'boolean' },
          dragCollisionMode: { type: 'string', enum: ['forbid', 'overwrite', 'ripple'] },
          mainTrackId: { type: 'string' },
          defaultImportTracks: {
            type: 'object',
            properties: {
              video: { type: 'string' },
              audio: { type: 'string' },
              caption: { type: 'string' },
            },
          },
          editSessionId: SESSION_ID_PROP,
          autoCommit: AUTO_COMMIT_PROP,
        },
        required: ['action'],
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
  },
  {
    category: 'timeline',
    tool: {
      name: 'sync_multicam',
      description: 'Synchronize multiple multicam clips/tracks using source-timecode, capture-clock, or audio waveform FFT cross-correlation.',
      inputSchema: {
        type: 'object',
        properties: {
          projectId: { type: 'string' },
          timelineId: { type: 'string' },
          itemIds: { type: 'array', items: { type: 'string' } },
          referenceItemId: { type: 'string' },
          method: { type: 'string', enum: ['auto', 'audio', 'source-timecode', 'capture-clock'] },
          maxLagSec: { type: 'number', minimum: 0.5, maximum: 120 },
          applyOffsets: { type: 'boolean' },
          multicamGroupId: { type: 'string' },
          editSessionId: SESSION_ID_PROP,
          autoCommit: AUTO_COMMIT_PROP,
        },
        required: ['itemIds'],
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
  },
  {
    category: 'timeline',
    tool: {
      name: 'apply_script_rough_cut',
      description: 'Match a multi-line script/storyboard against clip transcripts or media names and assemble a rough-cut sequence onto an explicit unlocked track (R1.6: never auto-creates tracks).',
      inputSchema: {
        type: 'object',
        properties: {
          projectId: { type: 'string' },
          timelineId: { type: 'string' },
          scriptText: { type: 'string' },
          lines: { type: 'array', items: { type: 'string' } },
          targetTrackId: { type: 'string' },
          startFrame: { type: 'integer', minimum: 0 },
          replaceTrack: { type: 'boolean' },
          previewOnly: { type: 'boolean' },
          plan: { type: 'object' },
          editSessionId: SESSION_ID_PROP,
          autoCommit: AUTO_COMMIT_PROP,
        },
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
  },
  {
    category: 'timeline',
    tool: {
      name: 'split_item',
      description: 'Split a clip into two items at absolute timeline frame atFrame (splitting keyframes and source window cleanly).',
      inputSchema: {
        type: 'object',
        properties: {
          itemId: { type: 'string' },
          atFrame: { type: 'integer', minimum: 1 },
          timelineId: { type: 'string' },
          editSessionId: SESSION_ID_PROP,
          autoCommit: AUTO_COMMIT_PROP,
        },
        required: ['itemId', 'atFrame'],
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
  },
  {
    category: 'timeline',
    tool: {
      name: 'clear_timeline',
      description: 'Remove all clips and transitions from the active (or specified) timeline.',
      inputSchema: {
        type: 'object',
        properties: {
          timelineId: { type: 'string' },
          editSessionId: SESSION_ID_PROP,
          autoCommit: AUTO_COMMIT_PROP,
        },
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
  },
  {
    category: 'timeline',
    tool: {
      name: 'set_aspect_ratio',
      description: 'Retarget the timeline canvas to a standard aspect ratio (16:9, 9:16, 1:1, 4:3, 3:4) with contain or cover fit.',
      inputSchema: {
        type: 'object',
        properties: {
          ratio: { type: 'string', enum: ASPECT_RATIOS },
          fit: { type: 'string', enum: ['contain', 'cover'] },
          timelineId: { type: 'string' },
          editSessionId: SESSION_ID_PROP,
          autoCommit: AUTO_COMMIT_PROP,
        },
        required: ['ratio'],
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
  },
  {
    category: 'effects',
    tool: {
      name: 'manage_effects',
      description: 'List built-in FX/LUT catalog or add/update/remove effects on any visual clip.',
      inputSchema: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['list', 'add', 'update', 'remove'] },
          targetItemId: { type: 'string' },
          effectId: { type: 'string' },
          assetId: { type: 'string' },
          propertyOverrides: { type: 'object' },
          timelineId: { type: 'string' },
          editSessionId: SESSION_ID_PROP,
          autoCommit: AUTO_COMMIT_PROP,
        },
        required: ['action'],
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
  },
  {
    category: 'captions',
    tool: {
      name: 'edit_captions',
      description: `Manage captions/subtitles overlay (${CAPTION_TEMPLATE_IDS.length} templates, ${CAPTION_MOTION_OPTIONS.length} motions, SRT import, manual cues, style/layout, bilingual/sources).`,
      inputSchema: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: [...CAPTION_ACTIONS] },
          json: { type: ['string', 'object'] },
          templatePreset: { type: 'string' },
          preset: { type: 'string' },
          motionPreset: { type: 'string', enum: CAPTION_MOTION_OPTIONS.map((m) => m.id) },
          pacing: { type: 'string', enum: ['word', 'phrase'] },
          maxLines: { type: 'integer', minimum: 1 },
          trackId: { type: 'string' },
          trackOrder: { type: ['number', 'string'] },
          list: { type: 'boolean' },
          captionTrackId: { type: 'string' },
          captionsItemId: { type: 'string' },
          sourceId: { type: 'string' },
          cueId: { type: 'string' },
          cueIds: { type: 'array', items: { type: 'string' } },
          index: { type: 'integer', minimum: 0 },
          text: { type: 'string' },
          startMs: { type: 'number', minimum: 0 },
          endMs: { type: 'number', minimum: 0 },
          splitMs: { type: 'number', minimum: 0 },
          splitCharIndex: { type: 'integer', minimum: 1 },
          skipAvoidance: { type: 'boolean' },
          timelineId: { type: 'string' },
          editSessionId: SESSION_ID_PROP,
          autoCommit: AUTO_COMMIT_PROP,
        },
        required: ['action'],
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
  },
  {
    category: 'timeline',
    tool: {
      name: 'add_motion_graphic',
      description: 'Place a built-in zuoren-explainer-* motion graphic template onto a video track.',
      inputSchema: {
        type: 'object',
        properties: {
          templateName: { type: 'string' },
          templateId: { type: 'string' },
          track: { type: 'string' },
          startFrame: { type: 'integer', minimum: 0 },
          durationInFrames: { type: 'integer', minimum: 1 },
          ripple: { type: 'boolean' },
          props: { type: 'object' },
          timelineId: { type: 'string' },
          editSessionId: SESSION_ID_PROP,
          autoCommit: AUTO_COMMIT_PROP,
        },
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
  },
  {
    category: 'audio',
    tool: {
      name: 'add_audio',
      description: 'Place a bundled or media-pool audio clip onto an audio track (A1/A2), optionally configuring duckByTrack sidechain ducking.',
      inputSchema: {
        type: 'object',
        properties: {
          audioName: { type: 'string' },
          assetId: { type: 'string' },
          track: { type: 'string' },
          startFrame: { type: 'integer', minimum: 0 },
          durationInFrames: { type: 'integer', minimum: 1 },
          volume: { type: 'number', minimum: 0, maximum: 2 },
          duckByTrack: { type: 'string' },
          duckDb: { type: 'number', minimum: -60, maximum: 0 },
          duckAttackMs: { type: 'number', minimum: 10, maximum: 2000 },
          duckReleaseMs: { type: 'number', minimum: 20, maximum: 4000 },
          ripple: { type: 'boolean' },
          timelineId: { type: 'string' },
          editSessionId: SESSION_ID_PROP,
          autoCommit: AUTO_COMMIT_PROP,
        },
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
  },
  {
    category: 'timeline',
    tool: {
      name: 'manage_markers',
      description: 'List, create, update, or delete timeline markers (point or range, project or item scope).',
      inputSchema: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['list', 'create', 'update', 'delete'] },
          timelineId: { type: 'string' },
          fromFrame: { type: 'integer', minimum: 0 },
          durationFrames: { type: 'integer', minimum: 0 },
          note: { type: 'string' },
          color: { type: 'string', enum: [...MARKER_COLORS] },
          scope: { type: 'string', enum: ['project', 'item'] },
          itemId: { type: 'string' },
          markerId: { type: 'string' },
          markers: { type: 'array', items: { type: 'object' } },
          updates: { type: 'array', items: { type: 'object' } },
          editSessionId: SESSION_ID_PROP,
          autoCommit: AUTO_COMMIT_PROP,
        },
        required: ['action'],
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
  },
  {
    category: 'session',
    tool: {
      name: 'manage_versions',
      description: 'List, save, restore, or delete named project version snapshots under versions/.',
      inputSchema: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['list', 'save', 'restore', 'delete'] },
          name: { type: 'string' },
          versionId: { type: 'string' },
          confirm: { type: 'boolean' },
          editSessionId: SESSION_ID_PROP,
          autoCommit: AUTO_COMMIT_PROP,
        },
        required: ['action'],
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
  },
  {
    category: 'timeline',
    tool: {
      name: 'update_watermark',
      description: 'Configure timeline text watermark overlay (enabled, text, position, opacity, fontSize, color).',
      inputSchema: {
        type: 'object',
        properties: {
          enabled: { type: 'boolean' },
          text: { type: 'string' },
          position: { type: 'string', enum: ['tl', 'tr', 'bl', 'br'] },
          opacity: { type: 'number', minimum: 0, maximum: 1 },
          fontSize: { type: 'number', minimum: 8, maximum: 200 },
          color: { type: 'string' },
          timelineId: { type: 'string' },
          editSessionId: SESSION_ID_PROP,
          autoCommit: AUTO_COMMIT_PROP,
        },
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
  },
  {
    category: 'shader',
    tool: {
      name: 'submit_shader',
      description: 'Register a custom WebGL2 GLSL ES 3.00 fragment shader (effect or transition) into the project customShaders registry.',
      inputSchema: {
        type: 'object',
        properties: {
          type: { type: 'string', enum: ['effect', 'transition'] },
          prompt: { type: 'string' },
          description: { type: 'string' },
          name: { type: 'string' },
          frag: { type: 'string', description: 'Optional explicit GLSL ES 3.00 fragment shader body.' },
          referenceAssetIds: { type: 'array', items: { type: 'string' } },
          properties: { type: 'array', items: { type: 'object' } },
          editSessionId: SESSION_ID_PROP,
          autoCommit: AUTO_COMMIT_PROP,
        },
        required: ['type'],
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
  },
  {
    category: 'session',
    tool: {
      name: 'undo_last_change',
      description: 'Undo the previous edit in the active edit session or persistent UI history stack.',
      inputSchema: {
        type: 'object',
        properties: {
          projectId: { type: 'string' },
          historyScope: { type: 'string', enum: ['session', 'ui'] },
          editSessionId: SESSION_ID_PROP,
          autoCommit: AUTO_COMMIT_PROP,
        },
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
  },
  {
    category: 'session',
    tool: {
      name: 'redo_last_change',
      description: 'Redo the previously undone edit in the active edit session or persistent UI history stack.',
      inputSchema: {
        type: 'object',
        properties: {
          projectId: { type: 'string' },
          historyScope: { type: 'string', enum: ['session', 'ui'] },
          editSessionId: SESSION_ID_PROP,
          autoCommit: AUTO_COMMIT_PROP,
        },
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
  },

  // ── Frame Inspection & Export ───────────────────────────────────────────────
  {
    category: 'export',
    tool: {
      name: 'export_preview_frames',
      description: 'Headless still-frame render (PNG/JPG + optional contact-sheet grid) via UnifiedCompositor without opening an editor window.',
      inputSchema: {
        type: 'object',
        properties: {
          projectId: { type: 'string' },
          projectFile: { type: 'string' },
          latest: { type: 'boolean' },
          timelineId: { type: 'string' },
          editSessionId: { type: 'string' },
          frames: { type: 'array', items: { type: 'number' } },
          seconds: { type: 'array', items: { type: 'number' } },
          fromSeconds: { type: 'number' },
          toSeconds: { type: 'number' },
          count: { type: 'integer', minimum: 1, maximum: 64 },
          format: { type: 'string', enum: ['png', 'jpg', 'jpeg'] },
          fullResolution: { type: 'boolean' },
          grid: { type: 'boolean' },
          outputDir: { type: 'string' },
          forceCpu: { type: 'boolean' },
        },
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
  },
  {
    category: 'export',
    tool: {
      name: 'view_timeline_frames',
      description: 'Render still frames (plus contact sheet for >=2 frames) of the current timeline (draft state included).',
      inputSchema: {
        type: 'object',
        properties: {
          projectId: { type: 'string' },
          editSessionId: { type: 'string' },
          timelineId: { type: 'string' },
          frames: { type: 'array', items: { type: 'number' }, maxItems: 16 },
          seconds: { type: 'array', items: { type: 'number' }, maxItems: 16 },
          count: { type: 'integer', minimum: 1, maximum: 16 },
          fromSeconds: { type: 'number' },
          toSeconds: { type: 'number' },
          format: { type: 'string', enum: ['jpeg', 'jpg', 'png'] },
          fullResolution: { type: 'boolean' },
          grid: { type: 'boolean' },
          outputDir: { type: 'string' },
          forceCpu: { type: 'boolean' },
        },
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
  },
  {
    category: 'export',
    tool: {
      name: 'view_asset_frames',
      description: 'Extract source frames and labeled contact sheet directly from a media-pool asset or clip source window using ffmpeg.',
      inputSchema: {
        type: 'object',
        properties: {
          assetId: { type: 'string' },
          itemId: { type: 'string' },
          timelineId: { type: 'string' },
          projectId: { type: 'string' },
          editSessionId: { type: 'string' },
          sourceTimesMs: { type: 'array', items: { type: 'number' }, maxItems: 8 },
          frames: { type: 'array', items: { type: 'number' }, maxItems: 8 },
          seconds: { type: 'array', items: { type: 'number' }, maxItems: 8 },
          count: { type: 'integer', minimum: 1, maximum: 8 },
          fromSeconds: { type: 'number' },
          toSeconds: { type: 'number' },
          outputDir: { type: 'string' },
        },
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
  },
  {
    category: 'export',
    tool: {
      name: 'submit_export',
      description:
        'Synchronously export the timeline through the unified GPU compositor (with automatic CPU fallback) + HW/SW FFmpeg encoding. Blocked for external AI by default (EXPORT_REQUIRES_USER_CONFIRM) unless a single-use GUI exportApprovalToken is presented; use export_preview_frames / view_timeline_frames for silent visual inspection.',
      inputSchema: {
        type: 'object',
        properties: {
          projectId: { type: 'string' },
          editSessionId: { type: 'string' },
          timelineId: { type: 'string' },
          format: { type: 'string', enum: ['video', 'audio'] },
          codec: { type: 'string', enum: ['h264', 'hevc', 'vp8', 'prores', 'prores4444', 'mp3', 'wav'] },
          hw: { type: 'string', enum: ['auto', 'off'] },
          forceCpu: { type: 'boolean' },
          resolution: { type: 'string', enum: ['480p', '720p', '1080p', '4k', '2160p'] },
          fps: { type: 'number' },
          videoBitrate: { type: 'integer', minimum: 500_000, maximum: 100_000_000 },
          outputPath: { type: 'string' },
          name: { type: 'string' },
          startFrame: { type: 'integer', minimum: 0 },
          endFrameExclusive: { type: 'integer', minimum: 1 },
          startSeconds: { type: 'number', minimum: 0 },
          endSeconds: { type: 'number', minimum: 0 },
          saveToMediaPool: { type: 'boolean' },
          transparentBackground: { type: 'boolean' },
          isolatedItemId: { type: 'string' },
          stripPrivacyMetadata: { type: 'boolean' },
          includeAudio: { type: 'boolean' },
          exportApprovalToken: {
            type: 'string',
            description: 'Single-use HMAC approval token issued exclusively by the desktop UI confirmation dialog.',
          },
        },
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
  },
  {
    category: 'export',
    tool: {
      name: 'submit_render_job',
      description:
        'Submit an asynchronous background export job and return renderId immediately for track_export polling. Blocked for external AI by default (EXPORT_REQUIRES_USER_CONFIRM) unless a single-use GUI exportApprovalToken is presented; use export_preview_frames / view_timeline_frames for silent visual inspection.',
      inputSchema: {
        type: 'object',
        properties: {
          projectId: { type: 'string' },
          editSessionId: { type: 'string' },
          timelineId: { type: 'string' },
          format: { type: 'string', enum: ['video', 'audio'] },
          codec: { type: 'string', enum: ['h264', 'hevc', 'vp8', 'prores', 'prores4444', 'mp3', 'wav'] },
          hw: { type: 'string', enum: ['auto', 'off'] },
          forceCpu: { type: 'boolean' },
          resolution: { type: 'string', enum: ['480p', '720p', '1080p', '4k', '2160p'] },
          fps: { type: 'number' },
          videoBitrate: { type: 'integer', minimum: 500_000, maximum: 100_000_000 },
          outputPath: { type: 'string' },
          name: { type: 'string' },
          startFrame: { type: 'integer', minimum: 0 },
          endFrameExclusive: { type: 'integer', minimum: 1 },
          startSeconds: { type: 'number', minimum: 0 },
          endSeconds: { type: 'number', minimum: 0 },
          saveToMediaPool: { type: 'boolean' },
          transparentBackground: { type: 'boolean' },
          isolatedItemId: { type: 'string' },
          stripPrivacyMetadata: { type: 'boolean' },
          includeAudio: { type: 'boolean' },
          exportApprovalToken: {
            type: 'string',
            description: 'Single-use HMAC approval token issued exclusively by the desktop UI confirmation dialog.',
          },
        },
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
  },
  {
    category: 'export',
    tool: {
      name: 'export_subtitles',
      description: 'Export cues from a caption track (C1..Cn) into a standard .srt or .txt file without OS dialogs.',
      inputSchema: {
        type: 'object',
        properties: {
          projectId: { type: 'string' },
          editSessionId: { type: 'string' },
          timelineId: { type: 'string' },
          trackId: { type: 'string' },
          captionTrackId: { type: 'string' },
          format: { type: 'string', enum: ['srt', 'txt'] },
          outputPath: { type: 'string' },
          name: { type: 'string' },
        },
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
  },
  {
    category: 'export',
    tool: {
      name: 'export_fcpxml',
      description: 'Export the timeline to FCPXML 1.9 for Premiere Pro / DaVinci Resolve, optionally linking a transparent ProRes 4444 .mov overlay.',
      inputSchema: {
        type: 'object',
        properties: {
          projectId: { type: 'string' },
          editSessionId: { type: 'string' },
          timelineId: { type: 'string' },
          outputPath: { type: 'string' },
          overlayMovPath: { type: 'string' },
          nleFormat: { type: 'string', enum: ['fcp_xml', 'fcp_xml_resolve'] },
          title: { type: 'string' },
          name: { type: 'string' },
        },
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
  },
  {
    category: 'export',
    tool: {
      name: 'export_jianying_draft',
      description: 'Export the timeline as a plaintext Jianying / CapCut draft directory (draft_content.json and draft_meta_info.json).',
      inputSchema: {
        type: 'object',
        properties: {
          projectId: { type: 'string' },
          editSessionId: { type: 'string' },
          timelineId: { type: 'string' },
          draftRootDir: { type: 'string' },
          draftName: { type: 'string' },
        },
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
  },
  {
    category: 'export',
    tool: {
      name: 'detect_jianying_draft_roots',
      description: 'Detect standard local JianyingPro / CapCut draft directories on this machine.',
      inputSchema: { type: 'object', properties: {} },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
  },
  {
    category: 'export',
    tool: {
      name: 'export_project_package',
      description: 'Export a self-contained SparkCut project package (.sparkcut) bundling project JSON, media assets, custom fonts, and optional version snapshots.',
      inputSchema: {
        type: 'object',
        properties: {
          projectId: { type: 'string' },
          editSessionId: { type: 'string' },
          outputPath: { type: 'string' },
          scope: { type: 'string', enum: ['all', 'used'] },
          includeVersions: { type: 'boolean' },
          name: { type: 'string' },
        },
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
  },
  {
    category: 'export',
    tool: {
      name: 'import_project_package',
      description: 'Import a self-contained SparkCut project package (.sparkcut) into the local project store with all bundled media and custom fonts restored.',
      inputSchema: {
        type: 'object',
        properties: {
          packagePath: { type: 'string' },
          name: { type: 'string' },
        },
        required: ['packagePath'],
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
  },
  {
    category: 'export',
    tool: {
      name: 'track_export',
      description: 'Check or wait on asynchronous export jobs submitted via submit_render_job.',
      inputSchema: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['status', 'wait'] },
          renderIds: { type: 'string' },
          latest: { type: 'boolean' },
          onlyActive: { type: 'boolean' },
          timelineId: { type: 'string' },
          timeoutSeconds: { type: 'number', minimum: 0, maximum: 3600 },
        },
        required: ['action'],
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
  },
  {
    category: 'export',
    tool: {
      name: 'verify_export',
      description: 'Verify a completed video export with ffprobe/ffmpeg (streams, duration, black/frozen/silence checks, and edit-boundary contact sheet).',
      inputSchema: {
        type: 'object',
        properties: {
          renderId: { type: 'string' },
          src: { type: 'string' },
          outputPath: { type: 'string' },
          projectId: { type: 'string' },
          timelineId: { type: 'string' },
          maxCuts: { type: 'integer', minimum: 1, maximum: 8 },
        },
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
  },
  {
    category: 'export',
    tool: {
      name: 'read_export_history',
      description: 'List recent completed exports with codec, backend, file size, frame range, and output path.',
      inputSchema: {
        type: 'object',
        properties: {
          limit: { type: 'integer', minimum: 1, maximum: 100 },
          projectId: { type: 'string' },
        },
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
  },
];

export const ALL_MCP_TOOLS: readonly Tool[] = MCP_TOOL_CATALOG.map((entry) => entry.tool);

export function searchToolCatalog(opts: {
  query?: string;
  category?: string;
  limit?: number;
}): Array<{ name: string; category: McpToolCategory; description: string; inputSchema: Tool['inputSchema'] }> {
  const q = (opts.query ?? '').trim().toLowerCase();
  const cat = (opts.category ?? '').trim().toLowerCase();
  const limit = Math.max(1, Math.min(100, Math.round(opts.limit ?? 30)));
  const matches = MCP_TOOL_CATALOG.filter((entry) => {
    if (cat && entry.category !== cat) return false;
    if (!q) return true;
    return (
      entry.tool.name.toLowerCase().includes(q) ||
      (entry.tool.description ?? '').toLowerCase().includes(q) ||
      entry.category.toLowerCase().includes(q)
    );
  });
  return matches.slice(0, limit).map((entry) => ({
    name: entry.tool.name,
    category: entry.category,
    description: entry.tool.description ?? '',
    inputSchema: entry.tool.inputSchema,
  }));
}
