import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import {
  createDefaultTimelineDoc,
  isTrackKindCompatibleWithItemKind,
  parseProjectDoc,
} from '../src/core/schema';
import {
  createProject,
  readProject,
  readProjectLock,
  saveProject,
} from '../src/core/projectStore';
import { DefaultLayerTextureProvider } from '../src/layers/LayerTextureProvider';
import { DualModeVideoDecodePool } from '../src/media/VideoDecodePool';
import { UnifiedCompositor } from '../src/renderer/UnifiedCompositor';
import { planFrame } from '../src/renderer/planFrame';
import { findElectronBinary, findElectronMainEntry } from '../src/server/HeadlessExportRunner';
import { SessionEngine } from '../src/server/SessionEngine';
import { assert, assertNonBlankSurface, cleanDir, REPO_ROOT, runProcess, TEST_DATA_ROOT } from './test-helpers';

async function assertThrowsMessage(
  fn: () => Promise<unknown>,
  expectedSubstr: string,
  label: string,
): Promise<void> {
  let threw = false;
  try {
    await fn();
  } catch (err) {
    threw = true;
    const msg = err instanceof Error ? err.message : String(err);
    assert(
      msg.includes(expectedSubstr),
      `${label}: expected error containing "${expectedSubstr}", got "${msg}"`,
    );
  }
  assert(threw, `${label}: expected error containing "${expectedSubstr}", but call succeeded`);
}

async function runBackendAndCompositorTests(): Promise<void> {
  const dataDir = await cleanDir(path.join(TEST_DATA_ROOT, 'block2_backend_data'));
  const engine = new SessionEngine({ dataDir });

  console.log('=== [1/5] Persistent UI Undo/Redo & MCP history isolation ===');
  const created = (await engine.executeTool(
    'create_project',
    { name: 'Block2 Backend Test', fps: 30, width: 1280, height: 720 },
    'ui',
  )) as { id: string };
  const pid = created.id;
  await engine.executeTool('target_project', { projectId: pid }, 'ui');

  // Seed initial V1 clip via UI autoCommit
  await engine.executeTool(
    'edit_item',
    {
      projectId: pid,
      autoCommit: true,
      adds: [
        {
          type: 'solid',
          track: 'V1',
          startFrame: 0,
          durationInFrames: 120,
          name: 'Base Solid',
          paperPreset: 'crimson-archive',
        },
      ],
    },
    'ui',
  );

  // Perform 3 UI edits with autoCommit: true (must NOT leave persistent edit.lock)
  const addTxtRes = (await engine.executeTool(
    'edit_item',
    {
      projectId: pid,
      autoCommit: true,
      adds: [
        {
          type: 'text',
          track: 'V2',
          startFrame: 0,
          durationInFrames: 90,
          name: 'Title 1',
          text: 'Hello',
          fontSize: 66,
        },
      ],
    },
    'ui',
  )) as { added: Array<{ item: { id: string } }> };
  const txtId = addTxtRes.added[0]!.item.id;
  assert((await readProjectLock(pid, dataDir)) === null, 'UI autoCommit left persistent edit.lock');

  await engine.executeTool(
    'move_item',
    { projectId: pid, autoCommit: true, itemId: txtId, startFrame: 30 },
    'ui',
  );
  assert((await readProjectLock(pid, dataDir)) === null, 'move_item autoCommit left edit.lock');

  await engine.executeTool(
    'edit_track',
    { projectId: pid, autoCommit: true, action: 'update', trackId: 'V2', name: '文字轨二' },
    'ui',
  );
  assert((await readProjectLock(pid, dataDir)) === null, 'edit_track autoCommit left edit.lock');

  // Undo x2
  await engine.executeTool('undo_last_change', { projectId: pid, autoCommit: true }, 'ui');
  let doc = await readProject(pid, dataDir);
  let tl = doc.timelines[doc.activeTimelineId]!;
  assert(tl.tracks['V2']?.name === 'V2', `Expected V2 name reverted to V2, got ${tl.tracks['V2']?.name}`);
  assert(tl.items[txtId]?.startFrame === 30, `Expected txt startFrame 30 after undo #1, got ${tl.items[txtId]?.startFrame}`);

  await engine.executeTool('undo_last_change', { projectId: pid, autoCommit: true }, 'ui');
  doc = await readProject(pid, dataDir);
  tl = doc.timelines[doc.activeTimelineId]!;
  assert(tl.items[txtId]?.startFrame === 0, `Expected txt startFrame 0 after undo #2, got ${tl.items[txtId]?.startFrame}`);

  // Redo x1
  await engine.executeTool('redo_last_change', { projectId: pid, autoCommit: true }, 'ui');
  doc = await readProject(pid, dataDir);
  tl = doc.timelines[doc.activeTimelineId]!;
  assert(tl.items[txtId]?.startFrame === 30, `Expected txt startFrame 30 after redo #1, got ${tl.items[txtId]?.startFrame}`);

  // External MCP commit must clear UI undo history cleanly
  const mcpSess = await engine.beginEditSession({ projectId: pid, owner: 'mcp', summary: 'external mcp edit' });
  await engine.executeTool(
    'edit_item',
    {
      editSessionId: mcpSess.editSessionId,
      updates: [{ itemId: txtId, name: 'MCP Updated Title' }],
    },
    'mcp',
  );
  await engine.reviewEditSession({ editSessionId: mcpSess.editSessionId, summary: 'commit' });
  await assertThrowsMessage(
    () => engine.executeTool('undo_last_change', { projectId: pid, autoCommit: true }, 'ui'),
    '没有可撤销的操作',
    'UI undo after external MCP commit',
  );
  console.log('PASS: Persistent UI Undo/Redo and MCP commit history clearing verified.');

  console.log('=== [2/5] Strict Track Controls, Roles, Cascade Delete, Default Import & Lock Guards ===');
  const addTextTrack = (await engine.executeTool(
    'edit_track',
    { projectId: pid, autoCommit: true, action: 'add', kind: 'video', visualRole: 'text', name: '文字专用轨' },
    'ui',
  )) as { created: string[] };
  const textTrackId = addTextTrack.created[0]!;
  const addFxTrack = (await engine.executeTool(
    'edit_track',
    { projectId: pid, autoCommit: true, action: 'add', kind: 'video', visualRole: 'effect', name: '特效专用轨' },
    'ui',
  )) as { created: string[] };
  const fxTrackId = addFxTrack.created[0]!;

  doc = await readProject(pid, dataDir);
  tl = doc.timelines[doc.activeTimelineId]!;
  assert(tl.tracks[textTrackId]?.visualRole === 'text', 'Expected visualRole=text');
  assert(tl.tracks[fxTrackId]?.visualRole === 'effect', 'Expected visualRole=effect');

  // Protected V1 main track cannot be deleted
  await assertThrowsMessage(
    () => engine.executeTool('edit_track', { projectId: pid, autoCommit: true, action: 'delete', trackId: 'V1' }, 'ui'),
    '主视频轨',
    'Delete V1 main track',
  );

  // Non-empty V2 cannot be deleted without cascade, succeeds with cascade: true, and undo restores it
  await assertThrowsMessage(
    () => engine.executeTool('edit_track', { projectId: pid, autoCommit: true, action: 'delete', trackId: 'V2' }, 'ui'),
    '不能删除非空轨道',
    'Delete non-empty V2 without cascade',
  );
  await engine.executeTool(
    'edit_track',
    { projectId: pid, autoCommit: true, action: 'delete', trackId: 'V2', cascade: true },
    'ui',
  );
  doc = await readProject(pid, dataDir);
  tl = doc.timelines[doc.activeTimelineId]!;
  assert(!tl.tracks['V2'] && !tl.items[txtId], 'Expected V2 and its item removed after cascade delete');

  await engine.executeTool('undo_last_change', { projectId: pid, autoCommit: true }, 'ui');
  doc = await readProject(pid, dataDir);
  tl = doc.timelines[doc.activeTimelineId]!;
  assert(Boolean(tl.tracks['V2']) && Boolean(tl.items[txtId]), 'Expected undo to restore cascade-deleted V2 + item');

  // Reorder video tracks within video section (newly created video tracks stack above V2/V1)
  const beforeVideoOrder = tl.trackOrder.filter((id) => id.startsWith('V'));
  assert(
    beforeVideoOrder[0] === fxTrackId && beforeVideoOrder[beforeVideoOrder.length - 1] === 'V1',
    `Expected new video track ${fxTrackId} at top and V1 at bottom, got ${beforeVideoOrder.join(',')}`,
  );
  await engine.executeTool(
    'edit_track',
    { projectId: pid, autoCommit: true, action: 'reorder', trackId: fxTrackId, direction: 'down' },
    'ui',
  );
  doc = await readProject(pid, dataDir);
  tl = doc.timelines[doc.activeTimelineId]!;
  const afterVideoOrder = tl.trackOrder.filter((id) => id.startsWith('V'));
  assert(
    JSON.stringify(beforeVideoOrder) !== JSON.stringify(afterVideoOrder),
    `Expected video trackOrder to change after reorder: ${beforeVideoOrder.join(',')} vs ${afterVideoOrder.join(',')}`,
  );

  // set_default_import: items added without explicit track land on default video track
  await engine.executeTool(
    'edit_track',
    { projectId: pid, autoCommit: true, action: 'set_default_import', trackId: textTrackId, defaultFor: 'video' },
    'ui',
  );
  await engine.executeTool(
    'edit_track',
    { projectId: pid, autoCommit: true, action: 'set_default_import', trackId: 'A2', defaultFor: 'audio' },
    'ui',
  );
  const autoLandRes = (await engine.executeTool(
    'edit_item',
    {
      projectId: pid,
      autoCommit: true,
      adds: [{ type: 'text', startFrame: 0, durationInFrames: 45, text: 'Auto Land' }],
    },
    'ui',
  )) as { added: Array<{ item: { id: string; track: string } }> };
  assert(
    autoLandRes.added[0]!.item.track === textTrackId,
    `Expected item without explicit track to land on default track ${textTrackId}, got ${autoLandRes.added[0]!.item.track}`,
  );

  // Locked track blocks delete track AND edit_item/move_item/remove_item/split_item
  await engine.executeTool(
    'edit_track',
    { projectId: pid, autoCommit: true, action: 'update', trackId: 'V2', locked: true },
    'ui',
  );
  await assertThrowsMessage(
    () => engine.executeTool('edit_track', { projectId: pid, autoCommit: true, action: 'delete', trackId: 'V2', cascade: true }, 'ui'),
    '已锁定',
    'Delete locked track',
  );
  await assertThrowsMessage(
    () => engine.executeTool('edit_item', { projectId: pid, autoCommit: true, updates: [{ itemId: txtId, name: 'Blocked' }] }, 'ui'),
    '已锁定',
    'edit_item on locked track',
  );
  await assertThrowsMessage(
    () => engine.executeTool('move_item', { projectId: pid, autoCommit: true, itemId: txtId, startFrame: 10 }, 'ui'),
    '已锁定',
    'move_item on locked track',
  );
  await assertThrowsMessage(
    () => engine.executeTool('remove_item', { projectId: pid, autoCommit: true, itemId: txtId }, 'ui'),
    '已锁定',
    'remove_item on locked track',
  );
  await assertThrowsMessage(
    () => engine.executeTool('split_item', { projectId: pid, autoCommit: true, itemId: txtId, atFrame: 45 }, 'ui'),
    '已锁定',
    'split_item on locked track',
  );
  await engine.executeTool(
    'edit_track',
    { projectId: pid, autoCommit: true, action: 'update', trackId: 'V2', locked: false },
    'ui',
  );

  // Track-type compatibility: reject visual clips on audio track, allow legacy misplaced video recovery to V1
  assert(
    isTrackKindCompatibleWithItemKind('video', 'video') === true &&
      isTrackKindCompatibleWithItemKind('audio', 'video') === false &&
      isTrackKindCompatibleWithItemKind('audio', 'audio') === true &&
      isTrackKindCompatibleWithItemKind('video', 'audio') === false,
    'Expected isTrackKindCompatibleWithItemKind contract to match track/item kinds',
  );
  await assertThrowsMessage(
    () =>
      engine.executeTool(
        'edit_item',
        { projectId: pid, autoCommit: true, adds: [{ type: 'video', track: 'A2', startFrame: 0, durationInFrames: 30 }] },
        'ui',
      ),
    '轨道类型不匹配',
    'add video clip onto audio track A2',
  );
  await assertThrowsMessage(
    () =>
      engine.executeTool(
        'edit_item',
        { projectId: pid, autoCommit: true, updates: [{ itemId: txtId, track: 'A2' }] },
        'ui',
      ),
    '轨道类型不匹配',
    'edit_item move text onto audio track A2',
  );
  await assertThrowsMessage(
    () => engine.executeTool('move_item', { projectId: pid, autoCommit: true, itemId: txtId, track: 'A2' }, 'ui'),
    '轨道类型不匹配',
    'move_item move text onto audio track A2',
  );
  await assertThrowsMessage(
    () => engine.executeTool('set_item_timing', { projectId: pid, autoCommit: true, itemId: txtId, track: 'A2' }, 'ui'),
    '轨道类型不匹配',
    'set_item_timing move text onto audio track A2',
  );

  doc = await readProject(pid, dataDir);
  tl = doc.timelines[doc.activeTimelineId]!;
  const legacyMisplacedId = 'item-legacy-a2-video';
  tl.items[legacyMisplacedId] = {
    id: legacyMisplacedId,
    track: 'A2',
    startFrame: 0,
    durationInFrames: 60,
    name: 'LegacyMisplacedVideo',
    kind: 'video',
  };
  tl.itemOrderByTrack['A2'] = [...(tl.itemOrderByTrack['A2'] ?? []), legacyMisplacedId];
  await saveProject(doc, dataDir);
  await engine.executeTool(
    'edit_item',
    { projectId: pid, autoCommit: true, updates: [{ itemId: legacyMisplacedId, track: 'V1', startFrame: 120 }] },
    'ui',
  );
  doc = await readProject(pid, dataDir);
  assert(
    doc.timelines[doc.activeTimelineId]!.items[legacyMisplacedId]?.track === 'V1',
    'Expected legacy misplaced video on A2 to move cleanly to V1 via edit_item',
  );

  tl = doc.timelines[doc.activeTimelineId]!;
  tl.items[legacyMisplacedId]!.track = 'A2';
  await saveProject(doc, dataDir);
  await engine.executeTool('move_item', { projectId: pid, autoCommit: true, itemId: legacyMisplacedId, track: 'V1' }, 'ui');
  doc = await readProject(pid, dataDir);
  assert(
    doc.timelines[doc.activeTimelineId]!.items[legacyMisplacedId]?.track === 'V1',
    'Expected legacy misplaced video on A2 to move cleanly to V1 via move_item',
  );

  tl = doc.timelines[doc.activeTimelineId]!;
  tl.items[legacyMisplacedId]!.track = 'A2';
  await saveProject(doc, dataDir);
  await engine.executeTool('set_item_timing', { projectId: pid, autoCommit: true, itemId: legacyMisplacedId, track: 'V1' }, 'ui');
  doc = await readProject(pid, dataDir);
  assert(
    doc.timelines[doc.activeTimelineId]!.items[legacyMisplacedId]?.track === 'V1',
    'Expected legacy misplaced video on A2 to move cleanly to V1 via set_item_timing',
  );
  await engine.executeTool('remove_item', { projectId: pid, autoCommit: true, itemId: legacyMisplacedId }, 'ui');

  console.log('PASS: Track roles, protection guards, cascade+undo, reorder, default import & lock checks passed.');

  console.log('=== [3/5] Linkage, Group/Ungroup, Ripple Delete, Trim Left/Right & Slip ===');
  const tl2Res = (await engine.executeTool(
    'manage_timelines',
    { projectId: pid, autoCommit: true, action: 'create', name: 'Linkage & Slip TL', activate: true },
    'ui',
  )) as { activeTimelineId: string };
  const tl2Id = tl2Res.activeTimelineId;

  const seedTl2 = (await engine.executeTool(
    'edit_item',
    {
      projectId: pid,
      timelineId: tl2Id,
      autoCommit: true,
      adds: [
        { type: 'solid', track: 'V1', startFrame: 0, durationInFrames: 90, name: 'Main1', paperPreset: 'crimson-archive' },
        { type: 'solid', track: 'V1', startFrame: 120, durationInFrames: 90, name: 'Main2', paperPreset: 'warm-xuan' },
        { type: 'text', track: 'V2', startFrame: 10, durationInFrames: 50, text: 'Follower', fontSize: 66 },
        { type: 'solid', track: 'V2', startFrame: 140, durationInFrames: 50, name: 'SecondOverlay', paperPreset: 'ink-blueprint' },
      ],
    },
    'ui',
  )) as { added: Array<{ item: { id: string } }> };
  const main1Id = seedTl2.added[0]!.item.id;
  const main2Id = seedTl2.added[1]!.item.id;
  const followerId = seedTl2.added[2]!.item.id;
  const secondOvId = seedTl2.added[3]!.item.id;

  // Group / Ungroup
  const grpRes = (await engine.executeTool(
    'edit_timeline_ops',
    { projectId: pid, timelineId: tl2Id, autoCommit: true, action: 'group', itemIds: [main1Id, followerId] },
    'ui',
  )) as { group: { id: string; itemIds: string[] } };
  assert(grpRes.group.itemIds.length === 2, 'Expected 2 items in group');

  await engine.executeTool(
    'edit_timeline_ops',
    { projectId: pid, timelineId: tl2Id, autoCommit: true, action: 'ungroup', itemIds: [main1Id] },
    'ui',
  );
  doc = await readProject(pid, dataDir);
  assert((doc.timelines[tl2Id]!.linkGroups?.length ?? 0) === 0, 'Expected group removed on ungroup');

  // Enable linkage -> auto-binds followerId -> main1Id
  await engine.executeTool(
    'edit_timeline_ops',
    { projectId: pid, timelineId: tl2Id, autoCommit: true, action: 'set_interaction', linkage: true },
    'ui',
  );
  doc = await readProject(pid, dataDir);
  assert(
    doc.timelines[tl2Id]!.items[followerId]?.mainClipId === main1Id,
    `Expected followerId bound to main1Id, got ${doc.timelines[tl2Id]!.items[followerId]?.mainClipId}`,
  );
  assert(
    doc.timelines[tl2Id]!.items[secondOvId]?.mainClipId === main2Id,
    `Expected secondOvId bound to main2Id, got ${doc.timelines[tl2Id]!.items[secondOvId]?.mainClipId}`,
  );

  // Move main1 -> shifts linked follower
  await engine.executeTool(
    'move_item',
    { projectId: pid, timelineId: tl2Id, autoCommit: true, itemId: main1Id, startFrame: 20 },
    'ui',
  );
  doc = await readProject(pid, dataDir);
  assert(
    doc.timelines[tl2Id]!.items[followerId]?.startFrame === 30,
    `Expected linked follower shifted from 10 to 30, got ${doc.timelines[tl2Id]!.items[followerId]?.startFrame}`,
  );

  // Ripple delete main1 -> deletes bound follower and shifts main2 + secondOvId left by 90 frames
  await engine.executeTool(
    'remove_item',
    { projectId: pid, timelineId: tl2Id, autoCommit: true, itemId: main1Id, ripple: true },
    'ui',
  );
  doc = await readProject(pid, dataDir);
  tl = doc.timelines[tl2Id]!;
  assert(!tl.items[main1Id] && !tl.items[followerId], 'Expected ripple delete on main1 to remove main1 and bound follower');
  assert(tl.items[main2Id]?.startFrame === 30, `Expected main2 shifted from 120 to 30, got ${tl.items[main2Id]?.startFrame}`);
  assert(tl.items[secondOvId]?.startFrame === 50, `Expected bound secondOv shifted from 140 to 50, got ${tl.items[secondOvId]?.startFrame}`);

  // Trim left & Trim right + Slip clamping
  await engine.executeTool(
    'edit_timeline_ops',
    { projectId: pid, timelineId: tl2Id, autoCommit: true, action: 'trim_left', itemId: main2Id, atFrame: 45 },
    'ui',
  );
  await engine.executeTool(
    'edit_timeline_ops',
    { projectId: pid, timelineId: tl2Id, autoCommit: true, action: 'trim_right', itemId: main2Id, atFrame: 105 },
    'ui',
  );
  doc = await readProject(pid, dataDir);
  const trimmedMain2 = doc.timelines[tl2Id]!.items[main2Id]!;
  assert(trimmedMain2.startFrame === 45 && trimmedMain2.durationInFrames === 60, `Unexpected trimmed bounds: ${JSON.stringify(trimmedMain2)}`);

  // Give trimmedMain2 explicit sourceDurationInFrames = 150 to verify slip clamping
  trimmedMain2.sourceDurationInFrames = 150;
  trimmedMain2.srcInFrame = 15;
  await saveProject(doc, dataDir);

  const slipHigh = (await engine.executeTool(
    'edit_timeline_ops',
    { projectId: pid, timelineId: tl2Id, autoCommit: true, action: 'slip', itemId: main2Id, srcInFrame: 999 },
    'ui',
  )) as { srcInFrame: number; item: { startFrame: number; durationInFrames: number } };
  assert(slipHigh.srcInFrame === 90, `Expected slip high clamp to 90 (150 - 60), got ${slipHigh.srcInFrame}`);
  assert(
    slipHigh.item.startFrame === 45 && slipHigh.item.durationInFrames === 60,
    'Slip must not alter timeline startFrame or durationInFrames',
  );

  const slipLow = (await engine.executeTool(
    'edit_timeline_ops',
    { projectId: pid, timelineId: tl2Id, autoCommit: true, action: 'slip', itemId: main2Id, srcInFrame: -40 },
    'ui',
  )) as { srcInFrame: number };
  assert(slipLow.srcInFrame === 0, `Expected slip low clamp to 0, got ${slipLow.srcInFrame}`);
  console.log('PASS: Linkage, group/ungroup, ripple delete, trim left/right, and slip clamping verified.');

  console.log('=== [4/5] Compound / Subdraft Delete Protection & Multi-Caption Rendering ===');
  const packRes = (await engine.executeTool(
    'manage_timelines',
    { projectId: pid, autoCommit: true, action: 'pack_compound', itemIds: [main2Id, secondOvId], name: '复合子草稿' },
    'ui',
  )) as { compoundTimelineId: string; sequenceItem: { id: string } };
  const compoundId = packRes.compoundTimelineId;
  const seqItemId = packRes.sequenceItem.id;

  await assertThrowsMessage(
    () => engine.executeTool('manage_timelines', { projectId: pid, autoCommit: true, action: 'delete', timelineId: compoundId }, 'ui'),
    '被其他时间轴引用',
    'Delete referenced subdraft',
  );

  const unpackRes = (await engine.executeTool(
    'manage_timelines',
    { projectId: pid, autoCommit: true, action: 'unpack_compound', itemId: seqItemId },
    'ui',
  )) as { unpackedItemIds: string[] };
  assert(unpackRes.unpackedItemIds.length === 2, `Expected 2 unpacked items, got ${unpackRes.unpackedItemIds.length}`);

  await engine.executeTool(
    'manage_timelines',
    { projectId: pid, autoCommit: true, action: 'delete', timelineId: compoundId },
    'ui',
  );
  doc = await readProject(pid, dataDir);
  assert(!doc.timelines[compoundId], 'Expected unreferenced subdraft deleted cleanly after unpack');

  // Multi-caption C1 + C2 isolation & UnifiedCompositor rendering
  await engine.executeTool(
    'edit_captions',
    {
      projectId: pid,
      timelineId: tl2Id,
      autoCommit: true,
      captionTrackId: 'C1',
      action: 'cue_add',
      json: { cues: [{ text: 'C1 主轨字幕', startMs: 0, endMs: 2500 }] },
    },
    'ui',
  );
  await engine.executeTool(
    'edit_track',
    { projectId: pid, timelineId: tl2Id, autoCommit: true, action: 'add', kind: 'caption', name: 'C2' },
    'ui',
  );
  await engine.executeTool(
    'edit_captions',
    {
      projectId: pid,
      timelineId: tl2Id,
      autoCommit: true,
      captionTrackId: 'C2',
      action: 'cue_add',
      json: { cues: [{ text: 'C2 独立双语字幕', startMs: 0, endMs: 2500 }] },
    },
    'ui',
  );
  await engine.executeTool(
    'edit_captions',
    {
      projectId: pid,
      timelineId: tl2Id,
      autoCommit: true,
      captionTrackId: 'C2',
      action: 'layout',
      json: { anchor: 'top', offsetYRatio: 0.12 },
    },
    'ui',
  );

  doc = await readProject(pid, dataDir);
  tl = doc.timelines[tl2Id]!;
  assert(
    tl.captions?.words?.[0]?.text === 'C1 主轨字幕',
    `C2 edit must NOT overwrite timeline.captions (C1), got ${tl.captions?.words?.[0]?.text}`,
  );
  assert(
    tl.tracks['C2']?.captions?.words?.[0]?.text === 'C2 独立双语字幕',
    'Expected C2 track captions preserved independently',
  );

  const plan = planFrame(doc, tl2Id, 15);
  assert(
    (plan.captionOverlays?.length ?? 0) === 2,
    `Expected planFrame captionOverlays length 2, got ${plan.captionOverlays?.length ?? 0}`,
  );
  const trackIdsInOverlays = new Set(plan.captionOverlays!.map((o) => o.trackId));
  assert(trackIdsInOverlays.has('C1') && trackIdsInOverlays.has('C2'), 'Expected both C1 and C2 in plan.captionOverlays');

  const compositor = new UnifiedCompositor({ forceCpu: true });
  await compositor.init();
  const textures = new DefaultLayerTextureProvider({ fps: tl.fps });
  const videoPool = new DualModeVideoDecodePool({ mode: 'preview', cacheDir: path.join(dataDir, 'cache') });
  try {
    await compositor.renderFrame(plan, textures, videoPool);
    const pixels = compositor.readPixelsTopDown();
    assertNonBlankSurface({ width: plan.width, height: plan.height, data: pixels }, 'Multi-caption C1+C2 frame');
  } finally {
    await videoPool.dispose();
    compositor.dispose();
  }
  console.log('PASS: Subdraft delete protection & multi-caption C1+C2 planFrame/UnifiedCompositor verified.');
}

async function seedBlock2UiProject(dataDir: string): Promise<string> {
  const doc = await createProject({
    id: 'block2-ui-verify',
    name: 'Block 2 编辑与合成验收',
    fps: 30,
    width: 1280,
    height: 720,
    dataDir,
  });

  const tl = doc.timelines[doc.activeTimelineId]!;
  tl.items['v1-a'] = {
    id: 'v1-a',
    track: 'V1',
    startFrame: 0,
    durationInFrames: 120,
    name: '档案底板 A',
    kind: 'solid',
    props: {
      paperPreset: 'crimson-archive',
      paperGrain: 22,
      paperVignette: 35,
      paperAccentLine: true,
    },
    effects: [
      {
        id: 'fx-blur-1',
        assetId: 'builtin:fx-local-gaussian-blur',
        overrides: {
          center_x: 0.5,
          center_y: 0.5,
          width_ratio: 0.36,
          height_ratio: 0.36,
          strength: 65,
          feather: 10,
        },
      },
    ],
  };
  tl.items['v1-b'] = {
    id: 'v1-b',
    track: 'V1',
    startFrame: 120,
    durationInFrames: 120,
    srcInFrame: 30,
    sourceDurationInFrames: 360,
    name: '宣纸底板 B',
    kind: 'solid',
    props: {
      paperPreset: 'warm-xuan',
      paperGrain: 18,
      paperVignette: 26,
      paperAccentLine: true,
    },
  };
  tl.itemOrderByTrack.V1 = ['v1-a', 'v1-b'];

  tl.transitions['tr-v1'] = {
    id: 'tr-v1',
    type: 'cross-dissolve',
    durationInFrames: 18,
    outgoingItemId: 'v1-a',
    incomingItemId: 'v1-b',
    trackId: 'V1',
    enabled: true,
  };

  tl.items['v2-text'] = {
    id: 'v2-text',
    track: 'V2',
    startFrame: 0,
    durationInFrames: 150,
    name: '运动路径标题',
    kind: 'text',
    props: {
      text: '左人剪刀 2.0 运动标题',
      fontSize: 66,
      color: '#f4ecda',
      entrance: 'none',
    },
    keyframes: {
      x: [
        { frame: 0, value: -14, easing: 'easeOut' },
        { frame: 60, value: 14 },
      ],
      y: [
        { frame: 0, value: -8, easing: 'easeOut' },
        { frame: 60, value: 8 },
      ],
    },
  };
  tl.itemOrderByTrack.V2 = ['v2-text'];

  tl.markers = [
    {
      id: 'mk-1',
      scope: 'project',
      fromFrame: 45,
      durationFrames: 0,
      color: 'yellow',
      note: '重点转场节点',
    },
  ];

  // Second timeline with 150 clips spanning >10 minutes (19,500 frames @ 30fps = 650s) for DOM virtualization test
  const longTl = createDefaultTimelineDoc({
    id: 'long-virt',
    name: '长片虚拟化测试',
    order: 1,
    fps: 30,
    width: 1280,
    height: 720,
  });
  for (let i = 0; i < 150; i += 1) {
    const id = `long-clip-${i}`;
    longTl.items[id] = {
      id,
      track: 'V1',
      startFrame: i * 130,
      durationInFrames: 120,
      name: `分镜_${i + 1}`,
      kind: 'solid',
      props: { paperPreset: i % 2 === 0 ? 'crimson-archive' : 'warm-xuan' },
    };
    longTl.itemOrderByTrack.V1!.push(id);
  }
  doc.timelines['long-virt'] = longTl;

  await saveProject(parseProjectDoc(doc), dataDir);
  return doc.id;
}

async function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

function httpGetJson<T>(url: string): Promise<T> {
  return new Promise((resolve, reject) => {
    const req = http.get(url, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => {
        body += chunk;
      });
      res.on('end', () => {
        if ((res.statusCode ?? 500) >= 400) {
          reject(new Error(`HTTP ${res.statusCode}: ${body}`));
          return;
        }
        try {
          resolve(JSON.parse(body) as T);
        } catch (err) {
          reject(err);
        }
      });
    });
    req.on('error', reject);
  });
}

interface CdpTarget {
  id: string;
  type: string;
  title: string;
  url: string;
  webSocketDebuggerUrl?: string;
}

class CdpClient {
  private ws: WebSocket;
  private nextId = 1;
  private pending = new Map<
    number,
    { resolve: (val: unknown) => void; reject: (err: Error) => void }
  >();

  private eventListeners = new Map<string, Array<() => void>>();

  private constructor(ws: WebSocket) {
    this.ws = ws;
    ws.addEventListener('message', (event) => {
      const raw = typeof event.data === 'string' ? event.data : String(event.data);
      const msg = JSON.parse(raw) as {
        id?: number;
        method?: string;
        result?: unknown;
        error?: { code?: number; message?: string };
      };
      if (typeof msg.method === 'string') {
        const listeners = this.eventListeners.get(msg.method);
        if (listeners && listeners.length > 0) {
          this.eventListeners.delete(msg.method);
          for (const cb of listeners) cb();
        }
      }
      if (typeof msg.id === 'number') {
        const entry = this.pending.get(msg.id);
        if (entry) {
          this.pending.delete(msg.id);
          if (msg.error) {
            entry.reject(new Error(`CDP error (${msg.error.code}): ${msg.error.message}`));
          } else {
            entry.resolve(msg.result);
          }
        }
      }
    });
    ws.addEventListener('close', () => {
      for (const entry of this.pending.values()) {
        entry.reject(new Error('CDP WebSocket closed'));
      }
      this.pending.clear();
    });
  }

  static async connect(wsUrl: string): Promise<CdpClient> {
    const ws = new WebSocket(wsUrl);
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('CDP WebSocket connect timeout')), 10_000);
      ws.addEventListener('open', () => {
        clearTimeout(timer);
        resolve();
      });
      ws.addEventListener('error', (ev) => {
        clearTimeout(timer);
        reject(new Error(`CDP WebSocket error: ${String((ev as { message?: string }).message ?? ev)}`));
      });
    });
    const client = new CdpClient(ws);
    await client.send('Page.enable');
    await client.send('Runtime.enable');
    return client;
  }

  send<T = Record<string, unknown>>(method: string, params?: Record<string, unknown>): Promise<T> {
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id);
          reject(new Error(`CDP call timed out: ${method}`));
        }
      }, 20_000);
      this.pending.set(id, {
        resolve: (val) => {
          clearTimeout(timer);
          resolve(val as T);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  waitForEvent(method: string, timeoutMs = 15_000): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        const cur = this.eventListeners.get(method) ?? [];
        this.eventListeners.set(
          method,
          cur.filter((fn) => fn !== onEvent),
        );
        reject(new Error(`Timed out waiting for CDP event ${method}`));
      }, timeoutMs);
      const onEvent = () => {
        clearTimeout(timer);
        resolve();
      };
      const arr = this.eventListeners.get(method) ?? [];
      arr.push(onEvent);
      this.eventListeners.set(method, arr);
    });
  }

  async evalJs<T>(expression: string): Promise<T> {
    const res = await this.send<{
      result?: { value?: T; description?: string; type?: string };
      exceptionDetails?: { text?: string; exception?: { description?: string } };
    }>('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    if (res.exceptionDetails) {
      throw new Error(
        `Runtime.evaluate exception: ${res.exceptionDetails.exception?.description ?? res.exceptionDetails.text ?? 'unknown'}`,
      );
    }
    return res.result?.value as T;
  }

  async waitFor<T>(fnExpr: string, desc: string, timeoutMs = 15_000): Promise<T> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      try {
        const val = await this.evalJs<T>(fnExpr);
        if (val) return val;
      } catch {
        // ignore transient errors during reload
      }
      await new Promise((r) => setTimeout(r, 150));
    }
    throw new Error(`Timed out waiting for: ${desc}`);
  }

  async settleFrames(count = 3): Promise<void> {
    await this.evalJs(
      `new Promise((resolve) => {
        let n = ${count};
        const fallback = setTimeout(() => resolve(true), 250);
        const tick = () => {
          if (--n <= 0) {
            clearTimeout(fallback);
            resolve(true);
          } else {
            requestAnimationFrame(tick);
          }
        };
        requestAnimationFrame(tick);
      })`,
    );
  }

  async capturePng(outPath: string): Promise<void> {
    await this.settleFrames(4);
    const { data } = await this.send<{ data: string }>('Page.captureScreenshot', {
      format: 'png',
    });
    const buf = Buffer.from(data, 'base64');
    assert(buf.length > 10_000, `Screenshot ${outPath} unexpectedly small (${buf.length} bytes)`);
    assert(
      buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47,
      `Screenshot ${outPath} missing PNG signature`,
    );
    await writeFile(outPath, buf);
  }

  close(): void {
    try {
      this.ws.close();
    } catch {
      // ignore
    }
  }
}

async function waitForPageWsUrl(port: number, timeoutMs = 20_000): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const targets = await httpGetJson<CdpTarget[]>(`http://127.0.0.1:${port}/json/list`);
      const page = targets.find(
        (t) =>
          t.type === 'page' &&
          Boolean(t.webSocketDebuggerUrl) &&
          !t.url.startsWith('devtools://'),
      );
      if (page?.webSocketDebuggerUrl) return page.webSocketDebuggerUrl;
    } catch {
      // ignore
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`CDP page target did not appear on port ${port}`);
}

async function listChildPidsWindows(parentPid: number): Promise<number[]> {
  if (process.platform !== 'win32') return [];
  const res = await runProcess('pwsh', [
    '-NoProfile',
    '-Command',
    `Get-CimInstance Win32_Process -Filter "ParentProcessId = ${parentPid}" | Select-Object -ExpandProperty ProcessId`,
  ]).catch(() => ({ stdout: '', stderr: '', exitCode: 1 }));
  return res.stdout
    .split(/\r?\n/)
    .map((s) => Number(s.trim()))
    .filter((n) => Number.isFinite(n) && n > 0);
}

async function isPidRunning(pid: number): Promise<boolean> {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function killProcessTree(pid: number): Promise<void> {
  if (pid <= 0) return;
  if (process.platform === 'win32') {
    await runProcess('taskkill', ['/PID', String(pid), '/T', '/F']).catch(() => {});
  } else {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // ignore
    }
  }
}

async function runDesktopGuiTests(): Promise<string[]> {
  console.log('=== [5/5] Real Desktop Electron GUI, Canvas Overlays, Subdraft & Virtualization ===');
  const uiDataDir = await cleanDir(path.join(TEST_DATA_ROOT, 'block2_ui_data'));
  const screenshotsDir = await cleanDir(path.join(TEST_DATA_ROOT, 'block2_screenshots'));
  await seedBlock2UiProject(uiDataDir);

  const electronBin = findElectronBinary(REPO_ROOT);
  const mainEntry = findElectronMainEntry(REPO_ROOT);
  assert(existsSync(electronBin), `Electron binary missing: ${electronBin}`);
  assert(existsSync(mainEntry), `Electron main entry missing: ${mainEntry}`);

  const cdpPort = await getFreePort();
  const env: NodeJS.ProcessEnv = { ...process.env, ZRJD2_DATA_DIR: uiDataDir };
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.ZRJD_SMOKE;

  const child = spawn(
    electronBin,
    [mainEntry, `--remote-debugging-port=${cdpPort}`, '--remote-allow-origins=*'],
    { cwd: REPO_ROOT, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true },
  );
  const electronPid = child.pid ?? 0;
  let stderr = '';
  child.stderr?.on('data', (c: Buffer) => {
    stderr += c.toString('utf8');
  });

  const exitPromise = new Promise<number>((resolve) => {
    child.on('close', (code) => resolve(code ?? 1));
  });

  let cdp: CdpClient | null = null;
  const savedScreenshots: string[] = [];

  try {
    const wsUrl = await waitForPageWsUrl(cdpPort, 25_000);
    cdp = await CdpClient.connect(wsUrl);
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: 1440,
      height: 900,
      deviceScaleFactor: 1,
      mobile: false,
    });

    await cdp.waitFor(
      `document.readyState === 'complete' && Boolean(document.querySelector('.zrjd-dashboard') && document.querySelector('.zrjd-project-card'))`,
      'Dashboard loaded',
    );
    await new Promise((r) => setTimeout(r, 500));
    await cdp.evalJs(`(() => {
      window.__preReloadMarker = true;
      localStorage.setItem('cc.skin', 'liquid-glass');
      localStorage.setItem('cc.skin.modePref', 'dark');
      localStorage.setItem('cc.locale', 'zh');
      localStorage.setItem('cc.shortcuts.preset', 'jianying');
      return true;
    })()`);
    await cdp.send('Page.reload', { ignoreCache: false });
    await new Promise((r) => setTimeout(r, 600));
    await cdp.waitFor(
      `!window.__preReloadMarker && document.readyState === 'complete' && Boolean(document.querySelector('.zrjd-project-actions .zrjd-btn-primary'))`,
      'Dashboard ready after clean localStorage reset',
      25_000,
    );

    // Open project into Editor (retry inside waitFor in case bootstrap re-fetches projects)
    await cdp.waitFor(
      `(() => {
        const btn = document.querySelector('.zrjd-project-actions .zrjd-btn-primary');
        if (!btn) return false;
        btn.click();
        return true;
      })()`,
      'Open project button clicked',
    );
    await cdp.waitFor(
      `Boolean(document.querySelector('.zrjd-topbar') && document.querySelectorAll('.zrjd-clip').length >= 3)`,
      'Editor opened with seeded clips',
    );

    // 1. Switch shortcut preset in TopBar (剪映方案 -> PR 方案) and open ShortcutsModal
    await cdp.evalJs(`(() => {
      const sel = document.querySelector('.zrjd-topbar button[aria-label="切换快捷键方案"]');
      if (!sel) throw new Error('Shortcut preset select not found in TopBar');
      sel.click();
      return true;
    })()`);
    await cdp.waitFor(
      `Boolean(document.querySelector('[role="listbox"] [role="option"][data-value="premiere"]'))`,
      'Shortcut preset options opened',
    );
    await cdp.evalJs(`document.querySelector('[role="listbox"] [role="option"][data-value="premiere"]').click()`);
    await cdp.waitFor(
      `document.querySelector('.zrjd-topbar button[aria-label="切换快捷键方案"]')?.getAttribute('data-value') === 'premiere'`,
      'Shortcut preset switched to premiere',
    );
    await cdp.evalJs(`(() => {
      const btn = document.querySelector('.zrjd-topbar button[aria-label="快捷键设置"]');
      if (!btn) throw new Error('ShortcutsModal button not found');
      btn.click();
      return true;
    })()`);
    await cdp.waitFor(
      `Boolean(document.querySelector('[role="dialog"][aria-label="快捷键设置"]'))`,
      'ShortcutsModal open',
    );
    const shot1 = path.join(screenshotsDir, '01_block2_shortcuts_modal.png');
    await cdp.capturePng(shot1);
    savedScreenshots.push(shot1);

    // Close ShortcutsModal
    await cdp.evalJs(`(() => {
      const closeBtn = document.querySelector('[role="dialog"][aria-label="快捷键设置"] button[aria-label="关闭"]');
      if (!closeBtn) throw new Error('ShortcutsModal close button missing');
      closeBtn.click();
      return true;
    })()`);
    await cdp.waitFor(
      `!document.querySelector('[role="dialog"][aria-label="快捷键设置"]')`,
      'ShortcutsModal closed',
    );

    // 2. Open Categorized Add-Track dropdown & capture screenshot, then create Text track
    await cdp.evalJs(`(() => {
      const btn = document.querySelector('.zrjd-tl-add-track-wrap button');
      if (!btn) throw new Error('Add Track dropdown button not found');
      btn.click();
      return true;
    })()`);
    await cdp.waitFor(
      `Boolean(document.querySelector('.zrjd-tl-add-track-wrap .zrjd-tl-menu'))`,
      'Categorized Add-Track menu open',
    );
    const shot2 = path.join(screenshotsDir, '02_block2_timeline_tracks_and_badges.png');
    await cdp.capturePng(shot2);
    savedScreenshots.push(shot2);

    // Click "文字轨" to add a text-role track and verify badge
    await cdp.evalJs(`(() => {
      const items = Array.from(document.querySelectorAll('.zrjd-tl-add-track-wrap .zrjd-tl-menu-item'));
      const textItem = items.find((el) => el.textContent?.includes('文字轨'));
      if (!textItem) throw new Error('Text track menu item not found');
      textItem.click();
      return true;
    })()`);
    await cdp.waitFor(
      `Boolean(document.querySelector('.zrjd-track-name-badge.is-text'))`,
      'Text role track badge rendered',
    );

    // R1.6: Verify bottom explicit-track bar refuses drop-to-create (track count remains unchanged)
    const trackCountStable = await cdp.evalJs<boolean>(`(() => {
      const bar = document.querySelector('[data-explicit-track-bar="true"]') ?? document.querySelector('.zrjd-lanes-canvas');
      if (!bar) throw new Error('Timeline lanes canvas missing');
      const before = document.querySelectorAll('.zrjd-track-lane').length;
      const dt = new DataTransfer();
      dt.setData('application/x-zrjd-asset', JSON.stringify({ assetId: 'img-a', kind: 'image' }));
      bar.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: dt }));
      bar.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt }));
      const after = document.querySelectorAll('.zrjd-track-lane').length;
      return before === after && before >= 4;
    })()`);
    assert(trackCountStable, 'Drop on NewTrackDropZone must not implicitly create a new track');

    // 3. Toggle Safe Zones, verify PreviewRegionOverlay on blur clip, then select keyframed text clip -> Transform + MotionPath + SafeZone
    await cdp.evalJs(`(() => {
      if (!document.querySelector('[data-safe-zone-toggle="true"]')) {
        const moreBtn = document.querySelector('button[aria-label="更多预览选项"], button[aria-label="More Options"]');
        if (moreBtn) moreBtn.click();
      }
      return true;
    })()`);
    await cdp.waitFor(`Boolean(document.querySelector('[data-safe-zone-toggle="true"]'))`, 'Safe zone toggle button visible');
    await cdp.evalJs(`(() => {
      const sz = document.querySelector('[data-safe-zone-toggle="true"]');
      if (!sz) throw new Error('Safe zone toggle button missing');
      sz.click();
      return true;
    })()`);
    await cdp.waitFor(`Boolean(document.querySelector('[data-preview-safe-zones="true"]'))`, 'SafeZoneOverlay visible');

    // Briefly select v1-a (which has builtin:fx-local-gaussian-blur) to verify PreviewRegionOverlay
    await cdp.evalJs(`(() => {
      const blurClip = Array.from(document.querySelectorAll('.zrjd-clip')).find((el) =>
        (el.getAttribute('title') || '').includes('档案底板 A')
      );
      if (!blurClip) throw new Error('Blur clip v1-a not found');
      blurClip.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 }));
      window.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
      return true;
    })()`);
    await cdp.waitFor(
      `Boolean(document.querySelector('[data-preview-region-overlay="true"]'))`,
      'PreviewRegionOverlay visible for local Gaussian blur FX',
    );

    // Select keyframed text clip v2-text -> Transform + MotionPath + SafeZones visible
    await cdp.evalJs(`(() => {
      const textClip = Array.from(document.querySelectorAll('.zrjd-clip')).find((el) =>
        (el.getAttribute('title') || '').includes('运动路径标题')
      );
      if (!textClip) throw new Error('Keyframed text clip v2-text not found');
      textClip.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 }));
      window.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
      return true;
    })()`);
    await cdp.waitFor(
      `Boolean(document.querySelector('[data-preview-selection="v2-text"]') && document.querySelector('[data-motion-path-overlay="true"]'))`,
      'PreviewTransformOverlay + MotionPathOverlay visible for v2-text',
    );
    const shot3 = path.join(screenshotsDir, '03_block2_canvas_transform_motionpath.png');
    await cdp.capturePng(shot3);
    savedScreenshots.push(shot3);

    // 4. Double-click text on canvas (offset from center keyframe diamond) -> verify PreviewInlineTextEditor opens
    const textHitPt = await cdp.evalJs<{ x: number; y: number }>(`(() => {
      const box = document.querySelector('[data-preview-selection="v2-text"]');
      if (!box) throw new Error('Selection box missing');
      const r = box.getBoundingClientRect();
      return { x: Math.round(r.left + r.width * 0.25), y: Math.round(r.top + r.height * 0.5) };
    })()`);
    await cdp.send('Input.dispatchMouseEvent', {
      type: 'mouseMoved',
      x: textHitPt.x,
      y: textHitPt.y,
    });
    await cdp.send('Input.dispatchMouseEvent', {
      type: 'mousePressed',
      x: textHitPt.x,
      y: textHitPt.y,
      button: 'left',
      clickCount: 1,
    });
    await cdp.send('Input.dispatchMouseEvent', {
      type: 'mouseReleased',
      x: textHitPt.x,
      y: textHitPt.y,
      button: 'left',
      clickCount: 1,
    });
    await cdp.send('Input.dispatchMouseEvent', {
      type: 'mousePressed',
      x: textHitPt.x,
      y: textHitPt.y,
      button: 'left',
      clickCount: 2,
    });
    await cdp.send('Input.dispatchMouseEvent', {
      type: 'mouseReleased',
      x: textHitPt.x,
      y: textHitPt.y,
      button: 'left',
      clickCount: 2,
    });
    await cdp.waitFor(
      `Boolean(document.querySelector('[data-preview-inline-editor="true"]') && document.querySelector('[data-inline-text-stylebar="true"]'))`,
      'PreviewInlineTextEditor open after canvas double-click',
    );
    const shot4 = path.join(screenshotsDir, '04_block2_canvas_inline_text.png');
    await cdp.capturePng(shot4);
    savedScreenshots.push(shot4);

    // Close inline text editor via Escape
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape' });
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape' });
    await cdp.waitFor(`!document.querySelector('[data-preview-inline-editor="true"]')`, 'Inline editor closed');

    // 5. Pack v1-a into Compound Clip / Subdraft & double-click to enter Subdraft breadcrumb
    await cdp.evalJs(`(() => {
      const clipA = Array.from(document.querySelectorAll('.zrjd-clip')).find((el) =>
        (el.getAttribute('title') || '').includes('档案底板 A')
      );
      if (!clipA) throw new Error('Clip A missing');
      clipA.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 }));
      window.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
      return true;
    })()`);
    await cdp.waitFor(`Boolean(document.querySelector('[data-preview-selection="v1-a"]'))`, 'v1-a selected');
    await cdp.evalJs(`(() => {
      const btn = document.querySelector('.zrjd-timeline-toolbar button[title*="复合片段"]');
      if (!btn) throw new Error('Pack compound button not found');
      btn.click();
      return true;
    })()`);
    await cdp.waitFor(
      `Array.from(document.querySelectorAll('.zrjd-clip')).some((el) => (el.getAttribute('title') || '').includes('复合片段'))`,
      'Compound clip created on timeline',
    );
    await cdp.evalJs(`(() => {
      const seqClip = Array.from(document.querySelectorAll('.zrjd-clip')).find((el) =>
        (el.getAttribute('title') || '').includes('复合片段')
      );
      if (!seqClip) throw new Error('Sequence clip missing');
      seqClip.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true }));
      return true;
    })()`);
    await cdp.waitFor(
      `Boolean(document.querySelector('.zrjd-tl-breadcrumb-btn') && document.querySelector('.zrjd-tl-breadcrumb-btn').textContent?.includes('返回上层'))`,
      'Subdraft entered with breadcrumb button',
    );
    const shot5 = path.join(screenshotsDir, '05_block2_subdraft_entered.png');
    await cdp.capturePng(shot5);
    savedScreenshots.push(shot5);

    // Return to parent timeline
    await cdp.evalJs(`document.querySelector('.zrjd-tl-breadcrumb-btn').click()`);
    await cdp.waitFor(`!document.querySelector('.zrjd-tl-breadcrumb-btn')`, 'Returned to main timeline');

    // 6. Verify Premiere Slip (Y) -> Select (V), then switch back to Jianying and test Slip (U), SlipTwoUpPreview drag, and Select (A)
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'y', code: 'KeyY', text: 'y' });
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'y', code: 'KeyY' });
    await cdp.waitFor(`Boolean(document.querySelector('.zrjd-clip.is-slip-mode'))`, 'Slip tool activated via Y (Premiere preset)');
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'v', code: 'KeyV', text: 'v' });
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'v', code: 'KeyV' });
    await cdp.waitFor(`!document.querySelector('.zrjd-clip.is-slip-mode')`, 'Select tool activated via V (Premiere preset)');

    await cdp.evalJs(`(() => {
      const sel = document.querySelector('.zrjd-topbar button[aria-label="切换快捷键方案"]');
      if (!sel) throw new Error('Shortcut preset select not found in TopBar');
      sel.click();
      return true;
    })()`);
    await cdp.waitFor(
      `Boolean(document.querySelector('[role="listbox"] [role="option"][data-value="jianying"]'))`,
      'Shortcut preset options opened for jianying',
    );
    await cdp.evalJs(`document.querySelector('[role="listbox"] [role="option"][data-value="jianying"]').click()`);
    await cdp.waitFor(
      `document.querySelector('.zrjd-topbar button[aria-label="切换快捷键方案"]')?.getAttribute('data-value') === 'jianying'`,
      'Shortcut preset switched back to jianying',
    );

    await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'u', code: 'KeyU', text: 'u' });
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'u', code: 'KeyU' });
    await cdp.waitFor(`Boolean(document.querySelector('.zrjd-clip.is-slip-mode'))`, 'Slip tool activated via U (Jianying preset)');

    // Trigger Slip drag on v1-b and assert SlipTwoUpPreview renders
    const clipBPos = await cdp.evalJs<{ x: number; y: number }>(`(() => {
      const clipB = Array.from(document.querySelectorAll('.zrjd-clip')).find((el) =>
        (el.getAttribute('title') || '').includes('宣纸底板 B')
      );
      if (!clipB) throw new Error('Clip B missing');
      const r = clipB.getBoundingClientRect();
      return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
    })()`);
    await cdp.evalJs(`(() => {
      const clipB = Array.from(document.querySelectorAll('.zrjd-clip')).find((el) =>
        (el.getAttribute('title') || '').includes('宣纸底板 B')
      );
      clipB.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0, clientX: ${clipBPos.x}, clientY: ${clipBPos.y} }));
      window.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, clientX: ${clipBPos.x + 24}, clientY: ${clipBPos.y} }));
      return true;
    })()`);
    await cdp.waitFor(`Boolean(document.querySelector('.zrjd-slip-two-up'))`, 'SlipTwoUpPreview visible during Slip drag');
    await cdp.evalJs(`window.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }))`);
    await cdp.waitFor(`!document.querySelector('.zrjd-slip-two-up')`, 'SlipTwoUpPreview closed after mouseup');

    // Switch back to Select tool (A), verify marker pin click opens MarkerPopover, then open ClipContextMenu for screenshot
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'a', code: 'KeyA', text: 'a' });
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'a', code: 'KeyA' });
    await cdp.waitFor(`!document.querySelector('.zrjd-clip.is-slip-mode')`, 'Select tool activated via A (Jianying preset)');
    await cdp.evalJs(`(() => {
      const pin = document.querySelector('.zrjd-marker-pin');
      if (!pin) throw new Error('Marker pin missing');
      pin.click();
      return true;
    })()`);
    await cdp.waitFor(`Boolean(document.querySelector('.zrjd-marker-popover'))`, 'MarkerPopover opened');
    // Close MarkerPopover cleanly then open ClipContextMenu on v2-text so marker pin + context menu both show
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape' });
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape' });
    await cdp.waitFor(`!document.querySelector('.zrjd-marker-popover')`, 'MarkerPopover closed');

    await cdp.evalJs(`(() => {
      const textClip = Array.from(document.querySelectorAll('.zrjd-clip')).find((el) =>
        (el.getAttribute('title') || '').includes('运动路径标题')
      );
      if (!textClip) throw new Error('v2-text missing');
      const r = textClip.getBoundingClientRect();
      textClip.dispatchEvent(new MouseEvent('contextmenu', {
        bubbles: true,
        cancelable: true,
        clientX: Math.round(r.left + 40),
        clientY: Math.round(r.top + 12),
      }));
      return true;
    })()`);
    await cdp.waitFor(`Boolean(document.querySelector('.zrjd-context-menu.zrjd-tl-menu'))`, 'ClipContextMenu open');
    const shot6 = path.join(screenshotsDir, '06_block2_context_menu_and_markers.png');
    await cdp.capturePng(shot6);
    savedScreenshots.push(shot6);

    await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape' });
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape' });

    // 7. Switch to 150-clip (>10 min) timeline & verify DOM virtualization
    await cdp.evalJs(`(() => {
      const tabs = Array.from(document.querySelectorAll('.zrjd-tl-tab'));
      const longTab = tabs.find((el) => el.textContent?.includes('长片虚拟化测试'));
      if (!longTab) throw new Error('Long timeline tab not found');
      longTab.click();
      return true;
    })()`);
    await cdp.waitFor(
      `Array.from(document.querySelectorAll('.zrjd-clip')).some((el) => (el.getAttribute('title') || '').includes('分镜_1'))`,
      'Long timeline loaded',
    );
    const virtStart = await cdp.evalJs<{ mounted: number; titles: string[] }>(`(() => {
      const clips = Array.from(document.querySelectorAll('.zrjd-clip'));
      return { mounted: clips.length, titles: clips.slice(0, 5).map((c) => c.getAttribute('title') ?? '') };
    })()`);
    assert(
      virtStart.mounted > 0 && virtStart.mounted < 150,
      `Expected virtualized mountedClips < 150 at start, got ${virtStart.mounted}`,
    );

    // Scroll to ~50% of 10+ min timeline and confirm window updates without mounting all 150 clips
    await cdp.evalJs(`(() => {
      const scroller = document.querySelector('.zrjd-lanes-scroll');
      if (!scroller) throw new Error('Scroller missing');
      scroller.scrollLeft = Math.round(scroller.scrollWidth * 0.45);
      scroller.dispatchEvent(new Event('scroll'));
      return true;
    })()`);
    await cdp.waitFor(
      `Array.from(document.querySelectorAll('.zrjd-clip')).some((el) => {
        const t = el.getAttribute('title') || '';
        return t.includes('分镜_6') || t.includes('分镜_7') || t.includes('分镜_8');
      })`,
      'Virtualized clips updated after scrolling mid-timeline',
    );
    const virtMid = await cdp.evalJs<number>(`document.querySelectorAll('.zrjd-clip').length`);
    assert(
      virtMid > 0 && virtMid < 150,
      `Expected virtualized mountedClips < 150 after scroll, got ${virtMid}`,
    );
    console.log(
      `PASS: Timeline DOM virtualization verified (totalClips=150, mountedAtStart=${virtStart.mounted}, mountedAtMid=${virtMid}).`,
    );

    // Wait for any background UI save to settle before closing Electron cleanly
    await cdp.waitFor(
      `!document.querySelector('[data-save-state="saving"]')`,
      'Pending UI save completed before window close',
    );
    await new Promise((r) => setTimeout(r, 250));

    // Close Electron cleanly
    await cdp.evalJs(`window.zrjdApi.windowControl('close')`).catch(() => {});
    const closeRace = await Promise.race([
      exitPromise.then((code) => ({ kind: 'exit' as const, code })),
      new Promise<{ kind: 'timeout' }>((resolve) => setTimeout(() => resolve({ kind: 'timeout' }), 10_000)),
    ]);
    let exitCode = closeRace.kind === 'exit' ? closeRace.code : -1;
    if (closeRace.kind === 'timeout') {
      const dialogTitle = await cdp
        .evalJs<string | null>(`document.querySelector('[role="dialog"]')?.getAttribute('aria-label') ?? null`)
        .catch(() => null);
      cdp.close();
      cdp = null;
      await killProcessTree(electronPid);
      throw new Error(
        `Electron did not exit with code 0 (got -1; activeDialog=${dialogTitle}). stderr:\n${stderr}`,
      );
    }
    cdp.close();
    cdp = null;
    if (exitCode !== 0) {
      await killProcessTree(electronPid);
      throw new Error(`Electron did not exit with code 0 (got ${exitCode}). stderr:\n${stderr}`);
    }

    await new Promise((r) => setTimeout(r, 400));
    if (electronPid > 0) {
      assert(!(await isPidRunning(electronPid)), `Electron root PID ${electronPid} still alive`);
      const leftovers = await listChildPidsWindows(electronPid);
      assert(leftovers.length === 0, `Orphan child processes left behind: ${leftovers.join(', ')}`);
    }

    console.log('PASS: All 6 Block 2 screenshots captured and verified with 0 orphan processes.');
    for (const s of savedScreenshots) {
      console.log(`  SCREENSHOT: ${s}`);
    }
    return savedScreenshots;
  } finally {
    if (cdp) cdp.close();
    if (electronPid > 0 && (await isPidRunning(electronPid))) {
      await killProcessTree(electronPid);
    }
  }
}

async function main(): Promise<void> {
  await runBackendAndCompositorTests();
  await runDesktopGuiTests();
}

main().catch((err) => {
  console.error('verify-block2-editing FAILED:', err);
  process.exit(1);
});
