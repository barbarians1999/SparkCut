import { createDefaultTimelineDoc, createEmptyProjectDoc } from '../src/core/schema';
import { planFrame } from '../src/renderer/planFrame';
import { applyCaptionsAction } from '../src/server/authoringHelpers';
import {
  DEFAULT_SUBTITLE_WARN_CHARS,
  buildReplaceUpdates,
  buildTimeShiftUpdates,
  countCueVisibleChars,
  filterCuesByQuery,
  findActiveCueIndex,
  formatCueMs,
  frameToCueStartMs,
  parseCueTimeMs,
  resolveCueSeekFrame,
  type SubtitleListCueLike,
} from '../src/app/utils/subtitleListUtils';
import { assert } from './test-helpers';

function assertThrowsSync(fn: () => unknown, expectedSubstr: string, label: string): void {
  let threw = false;
  try {
    fn();
  } catch (err) {
    threw = true;
    const msg = err instanceof Error ? err.message : String(err);
    assert(
      msg.includes(expectedSubstr),
      `${label}: expected error containing "${expectedSubstr}", got "${msg}"`,
    );
  }
  assert(threw, `${label}: expected error containing "${expectedSubstr}", but succeeded`);
}

function runPureUtilTests(): void {
  console.log('=== [1/3] Subtitle List pure helper tests ===');

  assert(formatCueMs(0) === '00:00.0', 'formatCueMs(0)');
  assert(formatCueMs(-500) === '00:00.0', 'formatCueMs(-500)');
  assert(formatCueMs(83_400) === '01:23.4', `formatCueMs(83400) got ${formatCueMs(83_400)}`);
  assert(formatCueMs(59_960) === '01:00.0', `formatCueMs(59960) rollover got ${formatCueMs(59_960)}`);
  assert(formatCueMs(3_665_200) === '1:01:05.2', `formatCueMs(3665200) got ${formatCueMs(3_665_200)}`);

  assert(parseCueTimeMs('01:23.4') === 83_400, 'parseCueTimeMs 01:23.4');
  assert(parseCueTimeMs('00:01:23,450') === 83_450, 'parseCueTimeMs 00:01:23,450');
  assert(parseCueTimeMs('01:23') === 83_000, 'parseCueTimeMs 01:23');
  assert(parseCueTimeMs('83.5') === 83_500, 'parseCueTimeMs 83.5');
  assert(parseCueTimeMs('0') === 0, 'parseCueTimeMs 0');
  assert(parseCueTimeMs('') === null, 'parseCueTimeMs empty');
  assert(parseCueTimeMs('-1.5') === null, 'parseCueTimeMs negative');
  assert(parseCueTimeMs('01:75') === null, 'parseCueTimeMs invalid seconds');
  assert(parseCueTimeMs('01:65:10') === null, 'parseCueTimeMs invalid minutes');
  assert(parseCueTimeMs('abc') === null, 'parseCueTimeMs garbage');

  const sampleCues: SubtitleListCueLike[] = [
    { id: 'c1', index: 0, text: '第一句左人剪刀', startMs: 1000, endMs: 3000 },
    { id: 'c2', index: 1, text: '第二句测试字幕，左人剪刀很好用', startMs: 3500, endMs: 6000 },
    { id: 'c3', index: 2, text: 'Overlapping outer', startMs: 7000, endMs: 12000 },
    { id: 'c4', index: 3, text: 'Overlapping inner', startMs: 8000, endMs: 9000 },
  ];

  assert(findActiveCueIndex([], 500) === -1, 'empty cues');
  assert(findActiveCueIndex(sampleCues, 500) === -1, 'before first cue');
  assert(findActiveCueIndex(sampleCues, 1000) === 0, 'exact cue start');
  assert(findActiveCueIndex(sampleCues, 2000) === 0, 'mid cue');
  assert(findActiveCueIndex(sampleCues, 3000) === -1, 'exact cue end boundary');
  assert(findActiveCueIndex(sampleCues, 3200) === -1, 'gap between cues');
  assert(findActiveCueIndex(sampleCues, 8500) === 3, 'overlapping inner cue');
  assert(findActiveCueIndex(sampleCues, 10000) === 2, 'overlapping outer cue after inner ends');

  assert(filterCuesByQuery(sampleCues, '').length === 4, 'filter empty');
  assert(filterCuesByQuery(sampleCues, 'INNER').length === 1, 'filter case insensitive');
  assert(filterCuesByQuery(sampleCues, '左人剪刀').length === 2, 'filter Chinese');

  assert(countCueVisibleChars('你好\n世界 ') === 4, 'countCueVisibleChars strips newlines & trims');
  assert(DEFAULT_SUBTITLE_WARN_CHARS === 22, 'DEFAULT_SUBTITLE_WARN_CHARS === 22');

  const rep = buildReplaceUpdates(sampleCues, '左人剪刀', '星火剪');
  assert(rep.matchedCues === 2 && rep.replacementCount === 2, 'replace counts');
  assert(rep.updates[0]!.text === '第一句星火剪' && rep.updates[1]!.text === '第二句测试字幕，星火剪很好用', 'replace text');
  assert(buildReplaceUpdates(sampleCues, '', 'x').updates.length === 0, 'replace empty find noop');
  assert(buildReplaceUpdates(sampleCues, '左人剪刀', '左人剪刀').updates.length === 0, 'replace identical noop');

  const shiftNeg = buildTimeShiftUpdates(sampleCues, -1500, 120);
  assert(shiftNeg.shiftedCount === 4, 'shiftNeg count');
  assert(shiftNeg.updates[0]!.startMs === 0 && shiftNeg.updates[0]!.endMs === 1500, 'shiftNeg clamped startMs at 0');

  const shortCues: SubtitleListCueLike[] = [{ id: 's1', index: 0, text: 'short', startMs: 100, endMs: 250 }];
  const shiftClamp = buildTimeShiftUpdates(shortCues, -500, 150);
  assert(shiftClamp.updates[0]!.startMs === 0 && shiftClamp.updates[0]!.endMs === 150, 'shift preserves minDurationMs');

  // resolveCueSeekFrame: non-frame-aligned cues must seek to first frame >= startMs (never 1 frame earlier)
  assert(resolveCueSeekFrame(10_280, 13_700, 30) === 309, 'resolveCueSeekFrame(10280, 13700, 30) === 309');
  assert(
    (309 * 1000) / 30 >= 10_280 && (309 * 1000) / 30 < 13_700,
    'frame 309 lands inside [10280, 13700) at 30fps',
  );
  assert(resolveCueSeekFrame(0, 2000, 30) === 0, 'resolveCueSeekFrame start=0 -> frame 0');
  assert(resolveCueSeekFrame(1000, 3000, 30) === 30, 'exact frame boundary 1000ms@30fps -> frame 30');
  assert(resolveCueSeekFrame(10_300, 13_700, 30) === 309, 'exact frame boundary 10300ms@30fps -> frame 309');
  assert(resolveCueSeekFrame(10_267, 12_000, 30) === 309, '10267ms just past frame 308 (10266.67ms) -> frame 309');
  // Sub-frame cue guard: cue between frame 308 (10266.67ms) and frame 309 (10300ms)
  const subFrameSeek = resolveCueSeekFrame(10_270, 10_290, 30);
  assert(subFrameSeek === 308, `sub-frame cue seeks nearest frame 308, got ${subFrameSeek}`);

  for (const fpsVal of [24, 25, 29.97, 30, 60]) {
    const f = resolveCueSeekFrame(10_280, 13_700, fpsVal);
    const msAtFrame = (f * 1000) / fpsVal;
    assert(
      msAtFrame >= 10_280 && msAtFrame < 13_700,
      `resolveCueSeekFrame@${fpsVal}fps: frame ${f} (${msAtFrame}ms) within [10280, 13700)`,
    );
    for (let fr = 0; fr <= 100; fr += 1) {
      const cueMs = frameToCueStartMs(fr, fpsVal);
      assert(
        (fr * 1000) / fpsVal >= cueMs,
        `frameToCueStartMs(${fr}, ${fpsVal})=${cueMs} must be <= frame time ${(fr * 1000) / fpsVal}`,
      );
      assert(
        resolveCueSeekFrame(cueMs, cueMs + 2000, fpsVal) === fr,
        `round-trip resolveCueSeekFrame(frameToCueStartMs(${fr}, ${fpsVal})) === ${fr}`,
      );
    }
  }
}

function runCaptionsIntegrationTests(): void {
  console.log('=== [2/3] Subtitle List + applyCaptionsAction integration tests ===');

  let tl = createDefaultTimelineDoc({ id: 'main', width: 1920, height: 1080, fps: 30 });

  // Import SRT onto C1
  const srtSample = [
    '1',
    '00:00:01,000 --> 00:00:03,000',
    '左人剪刀字幕第一句',
    '',
    '2',
    '00:00:03,500 --> 00:00:06,000',
    '左人剪刀字幕第二句',
  ].join('\n');
  tl = applyCaptionsAction(tl, {
    action: 'import_srt',
    captionTrackId: 'C1',
    json: { srt: srtSample, mode: 'replace' },
  }).timeline;
  assert(tl.tracks.C1?.captions?.words?.length === 2, 'import_srt loaded 2 cues');

  // Create C2 track independently
  tl = applyCaptionsAction(tl, {
    action: 'import_srt',
    captionTrackId: 'C1',
    json: {
      srt: '1\n00:00:00,500 --> 00:00:02,000\nEnglish Line\n',
      mode: 'create_track',
      name: 'C2',
    },
  }).timeline;
  assert(tl.tracks.C2?.captions?.words?.[0]?.text === 'English Line', 'C2 created independently');
  assert(tl.tracks.C1?.captions?.words?.length === 2, 'C1 preserved when C2 created');

  // Add cue at playhead
  tl = applyCaptionsAction(tl, {
    action: 'cue_add',
    captionTrackId: 'C1',
    json: { text: '第三句新增', startMs: 7000, endMs: 9000 },
  }).timeline;
  assert(tl.tracks.C1?.captions?.words?.length === 3, 'cue_add added 3rd cue');

  // Batch find & replace via cue_update
  const c1Editable: SubtitleListCueLike[] = tl.tracks.C1!.captions!.words!.map((w, idx) => ({
    id: w.id ?? `cue-idx-${idx}`,
    index: idx,
    text: w.text,
    startMs: w.start,
    endMs: w.end,
  }));
  const batchRep = buildReplaceUpdates(c1Editable, '左人剪刀', '星火剪');
  tl = applyCaptionsAction(tl, {
    action: 'cue_update',
    captionTrackId: 'C1',
    json: { cues: batchRep.updates },
  }).timeline;
  assert(tl.tracks.C1!.captions!.words![0]!.text === '星火剪字幕第一句', 'batch replace updated cue 1');
  assert(tl.tracks.C1!.captions!.words![1]!.text === '星火剪字幕第二句', 'batch replace updated cue 2');
  assert(tl.tracks.C2!.captions!.words![0]!.text === 'English Line', 'C2 untouched by C1 replace');

  // Batch time shift +500ms
  const c1ForShift: SubtitleListCueLike[] = tl.tracks.C1!.captions!.words!.map((w, idx) => ({
    id: w.id ?? `cue-idx-${idx}`,
    index: idx,
    text: w.text,
    startMs: w.start,
    endMs: w.end,
  }));
  const shift = buildTimeShiftUpdates(c1ForShift, 500, 80);
  tl = applyCaptionsAction(tl, {
    action: 'cue_update',
    captionTrackId: 'C1',
    json: { cues: shift.updates },
  }).timeline;
  const shifted0 = tl.tracks.C1!.captions!.words![0]!;
  assert(shifted0.start === 1500 && shifted0.end === 3500, 'batch shift +500ms');

  // Inline cue_timing edit
  const targetCueId = shifted0.id!;
  tl = applyCaptionsAction(tl, {
    action: 'cue_timing',
    captionTrackId: 'C1',
    json: { cues: [{ cueId: targetCueId, index: 0, startMs: 1200, endMs: 3200 }] },
  }).timeline;
  const timed0 = tl.tracks.C1!.captions!.words![0]!;
  assert(timed0.start === 1200 && timed0.end === 3200, 'cue_timing updated');

  // Split cue 0 into 2
  tl = applyCaptionsAction(tl, {
    action: 'cue_split',
    captionTrackId: 'C1',
    json: { cueId: targetCueId, index: 0 },
  }).timeline;
  assert(tl.tracks.C1!.captions!.words!.length === 4, 'cue_split produced 4 cues');

  // Merge first two cues back
  const id0 = tl.tracks.C1!.captions!.words![0]!.id!;
  const id1 = tl.tracks.C1!.captions!.words![1]!.id!;
  tl = applyCaptionsAction(tl, {
    action: 'cue_merge',
    captionTrackId: 'C1',
    json: { cueIds: [id0, id1] },
  }).timeline;
  assert(tl.tracks.C1!.captions!.words!.length === 3, 'cue_merge restored 3 cues');

  // Delete last cue
  const idLast = tl.tracks.C1!.captions!.words![2]!.id!;
  tl = applyCaptionsAction(tl, {
    action: 'cue_remove',
    captionTrackId: 'C1',
    json: { cueId: idLast, index: 2 },
  }).timeline;
  assert(tl.tracks.C1!.captions!.words!.length === 2, 'cue_remove left 2 cues');

  // Locked track rejects edits
  tl.tracks.C1!.locked = true;
  assertThrowsSync(
    () =>
      applyCaptionsAction(tl, {
        action: 'cue_update',
        captionTrackId: 'C1',
        json: { cues: [{ index: 0, text: '禁止修改' }] },
      }),
    '锁定',
    'locked caption track rejection',
  );

  // Integration with planFrame: every cue seek frame must render that cue and highlight it in SubtitleList
  const proj = createEmptyProjectDoc({ id: 'sub-seek-proj', name: 'sub-seek-proj', fps: 30, width: 1920, height: 1080 });
  let seekTl = createDefaultTimelineDoc({ id: 'main', name: 'main', fps: 30, width: 1920, height: 1080 });
  // Test non-overlapping SRT cues with planFrame + findActiveCueIndex (including non-frame-aligned 10.28s and 14.267s)
  const cleanSrt = [
    '1',
    '00:00:03,700 --> 00:00:06,900',
    '围绕着中华人民共和国七十多年的历史',
    '',
    '2',
    '00:00:07,300 --> 00:00:09,900',
    '舆论场上始终存在着一场激烈的交锋',
    '',
    '3',
    '00:00:10,280 --> 00:00:13,700',
    '长期以来，资产阶级与修正主义的御用文人',
    '',
    '4',
    '00:00:14,267 --> 00:00:16,500',
    '紧邻帧边界测试字幕',
  ].join('\n');
  seekTl = applyCaptionsAction(seekTl, {
    action: 'import_srt',
    captionTrackId: 'C1',
    json: { srt: cleanSrt, mode: 'replace' },
  }).timeline;
  proj.timelines.main = seekTl;

  const importedWords = seekTl.tracks.C1!.captions!.words!;
  const importedCues: SubtitleListCueLike[] = importedWords.map((w, idx) => ({
    id: w.id ?? `cue-idx-${idx}`,
    index: idx,
    text: w.text,
    startMs: w.start,
    endMs: w.end,
  }));

  importedCues.forEach((cue, idx) => {
    const seekFrame = resolveCueSeekFrame(cue.startMs, cue.endMs, seekTl.fps);
    const plan = planFrame(proj, 'main', seekFrame);
    const pageText = plan.captions?.activePages.map((p) => p.words.map((w) => w.text).join('')).join(' ') ?? '';
    assert(
      pageText.includes(cue.text),
      `planFrame at seekFrame=${seekFrame} must render cue #${idx + 1} "${cue.text}", got "${pageText}"`,
    );
    const playheadMs = (seekFrame * 1000) / seekTl.fps;
    const activeIdx = findActiveCueIndex(importedCues, playheadMs);
    assert(
      activeIdx === idx,
      `findActiveCueIndex at playheadMs=${playheadMs} must match cue idx=${idx}, got ${activeIdx}`,
    );
  });
}

function runPerformanceCheck(): void {
  console.log('=== [3/3] 600-cue performance sanity check ===');
  const cues: SubtitleListCueLike[] = Array.from({ length: 600 }, (_, i) => ({
    id: `cue-${i}`,
    index: i,
    text: `第 ${i + 1} 条测试口播字幕内容，包含关键词左人剪刀`,
    startMs: i * 2000,
    endMs: i * 2000 + 1800,
  }));

  const t0 = performance.now();
  const filtered = filterCuesByQuery(cues, '第 5');
  const activeIdx = findActiveCueIndex(cues, 555_000);
  const replaced = buildReplaceUpdates(cues, '左人剪刀', '星火剪');
  const elapsedMs = performance.now() - t0;

  assert(filtered.length > 0, '600-cue filter returned hits');
  assert(activeIdx >= 0, '600-cue active lookup found cue');
  assert(replaced.matchedCues === 600, '600-cue batch replace matched all');
  assert(elapsedMs < 50, `600-cue operations took too long: ${elapsedMs.toFixed(2)}ms`);
  console.log(`600-cue filter + binary lookup + batch replace completed in ${elapsedMs.toFixed(2)}ms`);
}

runPureUtilTests();
runCaptionsIntegrationTests();
runPerformanceCheck();
console.log('ALL SUBTITLE LIST TESTS PASSED');
