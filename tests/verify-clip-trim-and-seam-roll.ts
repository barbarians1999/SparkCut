import path from 'node:path';
import {
  computeCaptionSeamRollResult,
  computeSeamRollResult,
  findAdjacentSeamPairs,
} from '../src/app/components/timeline/timelineUtils';
import { readProject } from '../src/core/projectStore';
import { createDefaultTimelineDoc, isTransitionPairValid } from '../src/core/schema';
import type { TimelineItem } from '../src/core/types';
import { SessionEngine } from '../src/server/SessionEngine';
import { assert, cleanDir, TEST_DATA_ROOT } from './test-helpers';

function makeVideoItem(overrides: Partial<TimelineItem> & { id: string }): TimelineItem {
  return {
    track: 'V1',
    startFrame: 0,
    durationInFrames: 100,
    name: overrides.id,
    kind: 'video',
    src: 'file:///dummy.mp4',
    srcInFrame: 30,
    sourceDurationInFrames: 300,
    playbackRate: 1,
    ...overrides,
  };
}

async function runUnitChecks(): Promise<void> {
  console.log('=== [1/3] Schema default mainTrackMagnet ===');
  const defaultTl = createDefaultTimelineDoc();
  assert(
    defaultTl.interaction?.mainTrackMagnet === false,
    `Expected createDefaultTimelineDoc().interaction.mainTrackMagnet === false, got ${String(defaultTl.interaction?.mainTrackMagnet)}`,
  );
  assert(
    defaultTl.interaction?.magnet === false,
    `Expected createDefaultTimelineDoc().interaction.magnet === false, got ${String(defaultTl.interaction?.magnet)}`,
  );
  console.log('PASS: Default timeline starts in Free Mode (mainTrackMagnet: false, magnet: false).');

  console.log('=== [2/3] Seam detection & roll math ===');
  const unsortedEntries = [
    { id: 'c', start: 220, end: 300, dur: 80 }, // gap after b (200 -> 220)
    { id: 'b', start: 101, end: 200, dur: 99 }, // 1-frame tolerant seam with a (100 -> 101)
    { id: 'a', start: 0, end: 100, dur: 100 },
  ];
  const seams = findAdjacentSeamPairs(unsortedEntries, 1);
  assert(seams.length === 1, `Expected 1 seam pair, got ${seams.length}`);
  assert(seams[0]!.key === 'a:b', `Expected seam key a:b, got ${seams[0]!.key}`);
  assert(seams[0]!.cutFrame === 100, `Expected cutFrame 100, got ${seams[0]!.cutFrame}`);

  // Standard roll right by +20f with playbackRate 1.5 on right clip
  const leftClip = makeVideoItem({ id: 'left', startFrame: 0, durationInFrames: 100, srcInFrame: 0, sourceDurationInFrames: 130 });
  const rightClip = makeVideoItem({ id: 'right', startFrame: 100, durationInFrames: 100, srcInFrame: 30, sourceDurationInFrames: 300, playbackRate: 1.5 });

  const rollRight = computeSeamRollResult(leftClip, rightClip, 20);
  assert(rollRight.delta === 20 && !rollRight.clamped, `Unexpected rollRight: ${JSON.stringify(rollRight)}`);
  assert(rollRight.leftDurationInFrames === 120, `Expected left dur 120, got ${rollRight.leftDurationInFrames}`);
  assert(rollRight.rightStartFrame === 120, `Expected right start 120, got ${rollRight.rightStartFrame}`);
  assert(rollRight.rightDurationInFrames === 80, `Expected right dur 80, got ${rollRight.rightDurationInFrames}`);
  assert(rollRight.rightSrcInFrame === 60, `Expected right srcInFrame 60 (30 + 20*1.5), got ${String(rollRight.rightSrcInFrame)}`);

  // Clamp right roll at left.sourceDurationInFrames (130 -> maxDelta +30)
  const rollClampedRight = computeSeamRollResult(leftClip, rightClip, 80);
  assert(rollClampedRight.delta === 30 && rollClampedRight.clamped, `Expected clamped +30, got ${JSON.stringify(rollClampedRight)}`);
  assert(rollClampedRight.leftDurationInFrames === 130, `Expected left dur 130, got ${rollClampedRight.leftDurationInFrames}`);

  // Clamp left roll at right.srcInFrame === 0 (30 / 1.5 = 20 -> minDelta -20)
  const rollClampedLeft = computeSeamRollResult(leftClip, rightClip, -50);
  assert(rollClampedLeft.delta === -20 && rollClampedLeft.clamped, `Expected clamped -20, got ${JSON.stringify(rollClampedLeft)}`);
  assert(rollClampedLeft.rightSrcInFrame === 0, `Expected right srcInFrame 0, got ${String(rollClampedLeft.rightSrcInFrame)}`);
  assert(rollClampedLeft.rightStartFrame === 80 && rollClampedLeft.rightDurationInFrames === 120, 'Unexpected right geometry on left clamp');

  // Infinite media (text/image) can roll freely down to 1-frame minimum
  const textLeft: TimelineItem = { id: 't1', track: 'V2', startFrame: 0, durationInFrames: 50, name: 'T1', kind: 'text' };
  const textRight: TimelineItem = { id: 't2', track: 'V2', startFrame: 50, durationInFrames: 50, name: 'T2', kind: 'text' };
  const textRoll = computeSeamRollResult(textLeft, textRight, 999);
  assert(textRoll.delta === 49 && textRoll.clamped, `Expected text roll clamped at +49, got ${JSON.stringify(textRoll)}`);
  assert(textRoll.leftDurationInFrames === 99 && textRoll.rightDurationInFrames === 1, 'Expected 99 / 1 durations');
  assert(textRoll.rightSrcInFrame === undefined, 'Expected undefined rightSrcInFrame for text');

  // Caption seam roll clamping
  const capRollRight = computeCaptionSeamRollResult({ startMs: 1000, endMs: 2000 }, { startMs: 2000, endMs: 3000 }, 2000, 100);
  assert(capRollRight.cutMs === 2900 && capRollRight.clamped, `Expected cap roll clamped at 2900ms, got ${JSON.stringify(capRollRight)}`);
  const capRollLeft = computeCaptionSeamRollResult({ startMs: 1000, endMs: 2000 }, { startMs: 2000, endMs: 3000 }, -2000, 100);
  assert(capRollLeft.cutMs === 1100 && capRollLeft.clamped, `Expected cap roll clamped at 1100ms, got ${JSON.stringify(capRollLeft)}`);
  console.log('PASS: Seam detection, clip roll clamping, and caption seam roll clamping verified.');
}

async function runServerChecks(): Promise<void> {
  console.log('=== [3/3] Server-side single-clip trim & atomic seam roll ===');
  const dataDir = await cleanDir(path.join(TEST_DATA_ROOT, 'clip_trim_seam_roll_data'));
  const engine = new SessionEngine({ dataDir });
  const created = (await engine.executeTool(
    'create_project',
    { name: 'Trim And Seam Test', fps: 30, width: 1280, height: 720 },
    'ui',
  )) as { id: string };
  const pid = created.id;
  await engine.executeTool('target_project', { projectId: pid }, 'ui');

  const addRes = (await engine.executeTool(
    'edit_item',
    {
      projectId: pid,
      autoCommit: true,
      adds: [
        { type: 'solid', track: 'V1', startFrame: 0, durationInFrames: 100, name: 'Clip 1' },
        {
          type: 'solid',
          track: 'V1',
          startFrame: 100,
          durationInFrames: 100,
          name: 'Clip 2',
          keyframes: { opacity: [{ frame: 0, value: 0 }, { frame: 40, value: 1 }] },
        },
        { type: 'solid', track: 'V1', startFrame: 200, durationInFrames: 100, name: 'Clip 3' },
      ],
    },
    'ui',
  )) as { added?: Array<{ id?: string; item?: { id: string } }> };

  const doc0 = await readProject(pid, dataDir);
  const tl0 = doc0.timelines[doc0.activeTimelineId]!;
  const items0 = Object.values(tl0.items).sort((a, b) => a.startFrame - b.startFrame);
  assert(items0.length === 3, `Expected 3 clips, got ${items0.length}`);
  const [c1, c2, c3] = items0 as [TimelineItem, TimelineItem, TimelineItem];

  // Add a transition between Clip 1 and Clip 2
  await engine.executeTool(
    'edit_item',
    {
      projectId: pid,
      autoCommit: true,
      adds: [
        {
          type: 'transition',
          transitionType: 'cross-dissolve',
          outgoingItemId: c1.id,
          incomingItemId: c2.id,
          durationInFrames: 10,
        },
      ],
    },
    'ui',
  );

  // Also test even if mainTrackMagnet is explicitly turned ON, set_item_timing without ripple: true edits ONLY Clip 1
  await engine.executeTool(
    'edit_timeline_ops',
    { projectId: pid, autoCommit: true, action: 'set_interaction', mainTrackMagnet: true },
    'ui',
  );
  await engine.executeTool(
    'set_item_timing',
    { projectId: pid, autoCommit: true, itemId: c1.id, startFrame: 0, durationInFrames: 80 },
    'ui',
  );
  const docAfterSingle = await readProject(pid, dataDir);
  const tlAfterSingle = docAfterSingle.timelines[docAfterSingle.activeTimelineId]!;
  assert(tlAfterSingle.items[c1.id]!.durationInFrames === 80, 'Expected Clip 1 trimmed to 80f');
  assert(tlAfterSingle.items[c2.id]!.startFrame === 100, 'Expected Clip 2 to remain unmoved at frame 100');
  assert(tlAfterSingle.items[c3.id]!.startFrame === 200, 'Expected Clip 3 to remain unmoved at frame 200');

  // Re-seat Clip 1 flush against Clip 2 and re-add transition for atomic roll check
  await engine.executeTool(
    'set_item_timing',
    { projectId: pid, autoCommit: true, itemId: c1.id, startFrame: 0, durationInFrames: 100 },
    'ui',
  );
  await engine.executeTool(
    'edit_item',
    {
      projectId: pid,
      autoCommit: true,
      adds: [
        {
          type: 'transition',
          transitionType: 'cross-dissolve',
          outgoingItemId: c1.id,
          incomingItemId: c2.id,
          durationInFrames: 10,
        },
      ],
    },
    'ui',
  );

  // Atomic dual-clip roll right by +15f (100 -> 115)
  await engine.executeTool(
    'edit_item',
    {
      projectId: pid,
      autoCommit: true,
      updates: [
        { itemId: c1.id, startFrame: 0, durationInFrames: 115 },
        { itemId: c2.id, startFrame: 115, durationInFrames: 85, trimEdge: 'left' },
      ],
    },
    'ui',
  );

  const docAfterRoll = await readProject(pid, dataDir);
  const tlAfterRoll = docAfterRoll.timelines[docAfterRoll.activeTimelineId]!;
  assert(tlAfterRoll.items[c1.id]!.durationInFrames === 115, 'Expected Clip 1 rolled to 115f');
  assert(tlAfterRoll.items[c2.id]!.startFrame === 115 && tlAfterRoll.items[c2.id]!.durationInFrames === 85, 'Expected Clip 2 rolled to [115, 200)');
  assert(tlAfterRoll.items[c3.id]!.startFrame === 200 && tlAfterRoll.items[c3.id]!.durationInFrames === 100, 'Expected Clip 3 unmoved at [200, 300)');
  const c2Kfs = tlAfterRoll.items[c2.id]!.keyframes?.opacity ?? [];
  assert(
    c2Kfs.length === 2 &&
      c2Kfs[0]!.frame === 0 &&
      Math.abs(c2Kfs[0]!.value - 0.375) < 1e-6 &&
      c2Kfs[1]!.frame === 25 &&
      c2Kfs[1]!.value === 1,
    `Expected Clip 2 keyframes split/shifted to [{frame:0,value:0.375},{frame:25,value:1}], got ${JSON.stringify(c2Kfs)}`,
  );
  const transitions = Object.values(tlAfterRoll.transitions);
  assert(transitions.length === 1 && isTransitionPairValid(tlAfterRoll, transitions[0]!), 'Expected transition between Clip 1 and Clip 2 to remain valid after seam roll');

  void addRes;
  console.log('PASS: Server-side single-clip trim isolation and atomic dual-clip seam roll verified.');
}

async function main(): Promise<void> {
  await runUnitChecks();
  await runServerChecks();
  console.log('ALL PASS: verify-clip-trim-and-seam-roll');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
