export type ShortcutPreset = 'jianying' | 'premiere' | 'custom';

export type ShortcutActionId =
  | 'playPause'
  | 'shuttleBack'
  | 'shuttleStop'
  | 'shuttleForward'
  | 'stepBack'
  | 'stepForward'
  | 'home'
  | 'end'
  | 'undo'
  | 'redo'
  | 'split'
  | 'trimLeft'
  | 'trimRight'
  | 'delete'
  | 'rippleDelete'
  | 'toggleDisable'
  | 'toolSelect'
  | 'toolSelectRight'
  | 'toolSelectLeft'
  | 'toolBlade'
  | 'toolRipple'
  | 'toolSlip'
  | 'toggleSnap'
  | 'toggleLinkage'
  | 'mainTrackMagnet'
  | 'previewAxis'
  | 'cropMode'
  | 'group'
  | 'ungroup'
  | 'packCompound'
  | 'addMarker'
  | 'addMarkerNote'
  | 'prevMarker'
  | 'nextMarker'
  | 'zoomIn'
  | 'zoomOut'
  | 'zoomFit'
  | 'saveVersion'
  | 'copy'
  | 'cut'
  | 'paste'
  | 'pasteAttributes'
  | 'duplicate';

export type ShortcutCategory = 'playback' | 'edit' | 'tools' | 'timeline' | 'view';

export interface ShortcutActionDef {
  id: ShortcutActionId;
  category: ShortcutCategory;
  labelZh: string;
  labelEn: string;
}

export const SHORTCUT_CATEGORIES: ReadonlyArray<{
  id: ShortcutCategory;
  labelZh: string;
  labelEn: string;
}> = [
  { id: 'playback', labelZh: '播放控制', labelEn: 'Playback' },
  { id: 'edit', labelZh: '剪辑操作', labelEn: 'Edit' },
  { id: 'tools', labelZh: '鼠标工具', labelEn: 'Tools' },
  { id: 'timeline', labelZh: '时间轴与标记', labelEn: 'Timeline & Markers' },
  { id: 'view', labelZh: '视图缩放', labelEn: 'View' },
];

export const SHORTCUT_ACTIONS: ReadonlyArray<ShortcutActionDef> = [
  // Playback
  { id: 'playPause', category: 'playback', labelZh: '播放 / 暂停', labelEn: 'Play / Pause' },
  { id: 'shuttleBack', category: 'playback', labelZh: '快速倒放', labelEn: 'Shuttle Backward' },
  { id: 'shuttleStop', category: 'playback', labelZh: '暂停穿梭播放', labelEn: 'Shuttle Stop' },
  { id: 'shuttleForward', category: 'playback', labelZh: '快速正放', labelEn: 'Shuttle Forward' },
  { id: 'stepBack', category: 'playback', labelZh: '后退一帧', labelEn: 'Previous Frame' },
  { id: 'stepForward', category: 'playback', labelZh: '前进一帧', labelEn: 'Next Frame' },
  { id: 'home', category: 'playback', labelZh: '跳到开头', labelEn: 'Go to Start' },
  { id: 'end', category: 'playback', labelZh: '跳到结尾', labelEn: 'Go to End' },

  // Edit
  { id: 'undo', category: 'edit', labelZh: '撤销', labelEn: 'Undo' },
  { id: 'redo', category: 'edit', labelZh: '重做', labelEn: 'Redo' },
  { id: 'split', category: 'edit', labelZh: '切分片段', labelEn: 'Split Clip' },
  { id: 'trimLeft', category: 'edit', labelZh: '删掉播放头左侧', labelEn: 'Trim Left to Playhead' },
  { id: 'trimRight', category: 'edit', labelZh: '删掉播放头右侧', labelEn: 'Trim Right to Playhead' },
  { id: 'delete', category: 'edit', labelZh: '删除片段', labelEn: 'Delete Clip' },
  { id: 'rippleDelete', category: 'edit', labelZh: '波纹删除（自动合缝）', labelEn: 'Ripple Delete' },
  { id: 'toggleDisable', category: 'edit', labelZh: '停用 / 启用片段', labelEn: 'Enable / Disable Clip' },
  { id: 'group', category: 'edit', labelZh: '合并成组', labelEn: 'Group Clips' },
  { id: 'ungroup', category: 'edit', labelZh: '取消成组', labelEn: 'Ungroup Clips' },
  { id: 'packCompound', category: 'edit', labelZh: '合并为子草稿', labelEn: 'Create Compound Clip' },
  { id: 'saveVersion', category: 'edit', labelZh: '保存版本快照', labelEn: 'Save Version Snapshot' },
  { id: 'copy', category: 'edit', labelZh: '复制', labelEn: 'Copy' },
  { id: 'cut', category: 'edit', labelZh: '剪切', labelEn: 'Cut' },
  { id: 'paste', category: 'edit', labelZh: '粘贴', labelEn: 'Paste' },
  { id: 'pasteAttributes', category: 'edit', labelZh: '粘贴效果与属性', labelEn: 'Paste Attributes' },
  { id: 'duplicate', category: 'edit', labelZh: '复制副本', labelEn: 'Duplicate Clip' },

  // Tools
  { id: 'toolSelect', category: 'tools', labelZh: '选择工具', labelEn: 'Selection Tool' },
  { id: 'toolSelectRight', category: 'tools', labelZh: '向右全选工具', labelEn: 'Track Select Forward Tool' },
  { id: 'toolSelectLeft', category: 'tools', labelZh: '向左全选工具', labelEn: 'Track Select Backward Tool' },
  { id: 'toolBlade', category: 'tools', labelZh: '切割工具（刀片）', labelEn: 'Blade Tool' },
  { id: 'toolRipple', category: 'tools', labelZh: '波纹修剪工具', labelEn: 'Ripple Edit Tool' },
  { id: 'toolSlip', category: 'tools', labelZh: '画面滑移工具', labelEn: 'Slip Tool' },
  { id: 'cropMode', category: 'tools', labelZh: '裁剪模式', labelEn: 'Crop Mode' },

  // Timeline & Markers
  { id: 'toggleSnap', category: 'timeline', labelZh: '开关磁吸对齐', labelEn: 'Toggle Snapping' },
  { id: 'mainTrackMagnet', category: 'timeline', labelZh: '开关主轨磁吸', labelEn: 'Toggle Main Track Magnet' },
  { id: 'toggleLinkage', category: 'timeline', labelZh: '开关主轨联动', labelEn: 'Toggle Track Linkage' },
  { id: 'previewAxis', category: 'timeline', labelZh: '开关预览轴', labelEn: 'Toggle Preview Axis' },
  { id: 'addMarker', category: 'timeline', labelZh: '添加标记点', labelEn: 'Add Marker' },
  { id: 'addMarkerNote', category: 'timeline', labelZh: '添加标记并写备注', labelEn: 'Add Marker with Note' },
  { id: 'prevMarker', category: 'timeline', labelZh: '跳到上一标记', labelEn: 'Previous Marker' },
  { id: 'nextMarker', category: 'timeline', labelZh: '跳到下一标记', labelEn: 'Next Marker' },

  // View
  { id: 'zoomIn', category: 'view', labelZh: '放大时间轴', labelEn: 'Zoom In Timeline' },
  { id: 'zoomOut', category: 'view', labelZh: '缩小时间轴', labelEn: 'Zoom Out Timeline' },
  { id: 'zoomFit', category: 'view', labelZh: '全片适配视图', labelEn: 'Zoom Timeline to Fit' },
];

export const SHORTCUT_ACTION_BY_ID: Readonly<Record<ShortcutActionId, ShortcutActionDef>> =
  Object.fromEntries(SHORTCUT_ACTIONS.map((a) => [a.id, a])) as Record<
    ShortcutActionId,
    ShortcutActionDef
  >;

export const JIANYING_KEYMAP: Readonly<Record<ShortcutActionId, string>> = {
  playPause: 'Space',
  shuttleBack: 'J',
  shuttleStop: 'K',
  shuttleForward: 'L',
  stepBack: 'ArrowLeft',
  stepForward: 'ArrowRight',
  home: 'Home',
  end: 'End',
  undo: 'Mod+Z',
  redo: 'Mod+Shift+Z',
  split: 'Mod+B',
  trimLeft: 'Q',
  trimRight: 'W',
  delete: 'Delete',
  rippleDelete: 'Shift+Delete',
  toggleDisable: 'V',
  toolSelect: 'A',
  toolSelectRight: ']',
  toolSelectLeft: '[',
  toolBlade: 'B',
  toolRipple: 'N',
  toolSlip: 'U',
  cropMode: 'Alt+C',
  toggleSnap: 'S',
  mainTrackMagnet: 'P',
  toggleLinkage: 'Alt+L',
  previewAxis: 'Y',
  group: 'Mod+G',
  ungroup: 'Mod+Shift+G',
  packCompound: 'Alt+G',
  addMarker: 'M',
  addMarkerNote: 'Mod+M',
  prevMarker: 'Shift+ArrowUp',
  nextMarker: 'Shift+ArrowDown',
  zoomIn: 'Mod+=',
  zoomOut: 'Mod+-',
  zoomFit: 'Shift+Z',
  saveVersion: 'Mod+Shift+S',
  copy: 'Mod+C',
  cut: 'Mod+X',
  paste: 'Mod+V',
  pasteAttributes: 'Mod+Shift+V',
  duplicate: 'Mod+D',
};

export const PREMIERE_KEYMAP: Readonly<Record<ShortcutActionId, string>> = {
  ...JIANYING_KEYMAP,
  toolSelect: 'V',
  toolSelectRight: 'A',
  toolSelectLeft: 'Shift+A',
  toolBlade: 'C',
  split: 'Mod+K',
  toolRipple: 'B',
  toolSlip: 'Y',
  previewAxis: 'Alt+Y',
  toggleDisable: 'Shift+E',
  zoomIn: '=',
  zoomOut: '-',
  zoomFit: '\\',
  pasteAttributes: 'Mod+Alt+V',
};
