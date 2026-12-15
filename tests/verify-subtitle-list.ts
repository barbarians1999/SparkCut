import { AudioPlaybackEngine } from '../src/app/audio/AudioPlaybackEngine';
import { captionStyleFor } from '../src/core/catalogs';
import { createDefaultTimelineDoc, createEmptyProjectDoc } from '../src/core/schema';
import { describeCaptionOverlayCacheState } from '../src/layers/captions';
import { resolveTextStyle } from '../src/layers/textAndShapes';
import { planFrame } from '../src/renderer/planFrame';
import { applyCaptionsAction } from '../src/server/authoringHelpers';
import {
  buildFontWeightSelectOptions,
  formatFontWeightShort,
  normalizeFontWeight,
  resolveFontWeightForSelection,
} from '../src/app/utils/fontWeight';
import {
  DEFAULT_SUBTITLE_WARN_CHARS,
  buildReplaceUpdates,
  buildSingleCueReplaceUpdate,
  buildTimeShiftUpdates,
  computeCenteredScrollTop,
  countCueVisibleChars,
  filterCuesByQuery,
  findActiveCueIndex,
  formatCueMs,
  frameToCueStartMs,
  joinCueTexts,
  parseCueTimeMs,
  planCueSplitAtCaret,
  planCueSplitByTime,
  resolveCueSeekFrame,
  resolveSubtitleScrollBehavior,
  splitTextByHighlightQuery,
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
  const byIndex = filterCuesByQuery(sampleCues, '#2');
  assert(byIndex.length === 1 && byIndex[0]!.id === 'c2', 'filter by #index');
  const byTimeRange = filterCuesByQuery(sampleCues, '00:03');
  assert(
    byTimeRange.length === 2 && byTimeRange[0]!.id === 'c1' && byTimeRange[1]!.id === 'c2',
    'filter by mm:ss time matches start/end timestamps',
  );
  const byTimePadded = filterCuesByQuery(sampleCues, '00:03.5');
  assert(byTimePadded.length === 1 && byTimePadded[0]!.id === 'c2', 'filter by mm:ss.t time');
  const byTimeShort = filterCuesByQuery(sampleCues, '0:03.5');
  assert(byTimeShort.length === 1 && byTimeShort[0]!.id === 'c2', 'filter by m:ss.t time');

  const hlSegments = splitTextByHighlightQuery('竞技MOBA和moba游戏', 'moba');
  assert(
    hlSegments.length === 5 &&
      hlSegments[1]!.match &&
      hlSegments[1]!.text === 'MOBA' &&
      hlSegments[3]!.match &&
      hlSegments[3]!.text === 'moba',
    'splitTextByHighlightQuery preserves original casing on case-insensitive matches',
  );
  const hlEmpty = splitTextByHighlightQuery('测试字幕', '');
  assert(hlEmpty.length === 1 && !hlEmpty[0]!.match && hlEmpty[0]!.text === '测试字幕', 'highlight empty query');
  const hlNoHit = splitTextByHighlightQuery('测试字幕', '不存在');
  assert(hlNoHit.length === 1 && !hlNoHit[0]!.match && hlNoHit[0]!.text === '测试字幕', 'highlight no match');

  // Vertical centering & jump behavior helpers
  assert(
    computeCenteredScrollTop(2000, 100, 400, -1400, 80, 5000) === 340,
    'centers target row far above viewport',
  );
  assert(
    computeCenteredScrollTop(100, 100, 400, 2100, 80, 5000) === 1940,
    'centers target row far below viewport',
  );
  assert(
    computeCenteredScrollTop(300, 100, 400, -180, 80, 5000) === 0,
    'first row clamps scrollTop to 0',
  );
  assert(
    computeCenteredScrollTop(4800, 100, 400, 620, 80, 5000) === 5000,
    'last row clamps scrollTop to maxScrollTop',
  );
  assert(
    resolveSubtitleScrollBehavior(100, 1200, 400, 'smooth') === 'auto',
    'far jump (>1.5x viewport) uses instant auto scroll to prevent drift',
  );
  assert(
    resolveSubtitleScrollBehavior(100, 350, 400, 'smooth') === 'smooth',
    'nearby scroll uses smooth glide',
  );
  assert(
    resolveSubtitleScrollBehavior(100, 200, 400, 'auto') === 'auto',
    'explicit auto preference stays auto',
  );

  assert(countCueVisibleChars('你好\n世界 ') === 4, 'countCueVisibleChars strips newlines & trims');
  assert(DEFAULT_SUBTITLE_WARN_CHARS === 22, 'DEFAULT_SUBTITLE_WARN_CHARS === 22');

  const rep = buildReplaceUpdates(sampleCues, '左人剪刀', '星火剪');
  assert(rep.matchedCues === 2 && rep.replacementCount === 2, 'replace counts');
  assert(rep.updates[0]!.text === '第一句星火剪' && rep.updates[1]!.text === '第二句测试字幕，星火剪很好用', 'replace text');
  assert(buildReplaceUpdates(sampleCues, '', 'x').updates.length === 0, 'replace empty find noop');
  assert(buildReplaceUpdates(sampleCues, '左人剪刀', '左人剪刀').updates.length === 0, 'replace identical noop');

  const repCi = buildReplaceUpdates(sampleCues, 'inner', '内部');
  assert(
    repCi.matchedCues === 1 &&
      repCi.replacementCount === 1 &&
      repCi.updates[0]!.text === 'Overlapping 内部',
    'replace is case-insensitive',
  );
  const repCasing = buildReplaceUpdates(sampleCues, 'overlapping', 'OVERLAPPING');
  assert(
    repCasing.matchedCues === 2 &&
      repCasing.updates[0]!.text === 'OVERLAPPING outer' &&
      repCasing.updates[1]!.text === 'OVERLAPPING inner',
    'replace can fix casing when output differs',
  );
  assert(
    buildReplaceUpdates(sampleCues, 'overlapping', 'Overlapping').updates.length === 0,
    'replace skips cues where result equals original text',
  );
  const multiCue: SubtitleListCueLike = {
    id: 'm1',
    index: 0,
    text: 'MOBA和moba很好玩',
    startMs: 0,
    endMs: 1000,
  };
  const singleRes = buildSingleCueReplaceUpdate(multiCue, 'moba', '竞技');
  assert(
    singleRes !== null &&
      singleRes.replacementCount === 2 &&
      singleRes.update.text === '竞技和竞技很好玩',
    'buildSingleCueReplaceUpdate replaces multiple occurrences in one cue',
  );
  assert(
    buildSingleCueReplaceUpdate(multiCue, '不存在', 'x') === null,
    'buildSingleCueReplaceUpdate returns null when unmatched',
  );
  assert(
    buildSingleCueReplaceUpdate(sampleCues[2]!, 'overlapping', 'Overlapping') === null,
    'buildSingleCueReplaceUpdate returns null when output equals original text',
  );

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

  // planCueSplitAtCaret tests
  const zhSplit = planCueSplitAtCaret('今天天气真好', 0, 3000, 4, 4, 33);
  assert(
    zhSplit.kind === 'split' &&
      zhSplit.leftText === '今天天气' &&
      zhSplit.rightText === '真好' &&
      zhSplit.splitMs === 2000,
    `zhSplit proportional: ${JSON.stringify(zhSplit)}`,
  );

  const enSplit = planCueSplitAtCaret('Hello, world!', 1000, 3000, 6, 6, 33);
  assert(
    enSplit.kind === 'split' && enSplit.leftText === 'Hello,' && enSplit.rightText === 'world!',
    `enSplit trims space: ${JSON.stringify(enSplit)}`,
  );

  const rangeSplit = planCueSplitAtCaret('Hello, world!', 1000, 3000, 5, 7, 33);
  assert(
    rangeSplit.kind === 'split' && rangeSplit.leftText === 'Hello' && rangeSplit.rightText === 'world!',
    `rangeSplit drops selection: ${JSON.stringify(rangeSplit)}`,
  );

  assert(
    planCueSplitAtCaret('今天天气', 0, 2000, 0, 0, 33).kind === 'commit_only',
    'split at caret 0 -> commit_only',
  );
  assert(
    planCueSplitAtCaret('今天天气', 0, 2000, 4, 4, 33).kind === 'commit_only',
    'split at caret end -> commit_only',
  );
  assert(
    planCueSplitAtCaret('今天   ', 0, 2000, 2, 2, 33).kind === 'commit_only',
    'split with whitespace-only right -> commit_only',
  );
  assert(
    planCueSplitAtCaret('今天天气', 1000, 1050, 2, 2, 33).kind === 'too_short',
    'split on < 2*minHalfMs cue -> too_short',
  );
  const clampedSplit = planCueSplitAtCaret(`a${'b'.repeat(50)}`, 1000, 1100, 1, 1, 33);
  assert(
    clampedSplit.kind === 'split' && clampedSplit.splitMs >= 1033 && clampedSplit.splitMs <= 1067,
    `clampedSplit respects minHalfMs: ${JSON.stringify(clampedSplit)}`,
  );

  // joinCueTexts + round-trip tests
  const zhJoin = joinCueTexts('今天天气', '真好');
  assert(
    zhJoin.mergedText === '今天天气真好' &&
      zhJoin.joinCaretForBackward === 4 &&
      zhJoin.joinCaretForForward === 4,
    `zhJoin: ${JSON.stringify(zhJoin)}`,
  );

  const zhPunctJoin = joinCueTexts('长期以来，', '资产阶级');
  assert(
    zhPunctJoin.mergedText === '长期以来，资产阶级' &&
      zhPunctJoin.joinCaretForBackward === 5 &&
      zhPunctJoin.joinCaretForForward === 5,
    `zhPunctJoin no extra space: ${JSON.stringify(zhPunctJoin)}`,
  );

  const zhDigitJoinA = joinCueTexts('一共10', '个人');
  const zhDigitJoinB = joinCueTexts('第', '10个');
  assert(zhDigitJoinA.mergedText === '一共10个人', 'digits + Chinese no space');
  assert(zhDigitJoinB.mergedText === '第10个', 'Chinese + digits no space');

  const enJoin = joinCueTexts('Hello', 'world');
  assert(
    enJoin.mergedText === 'Hello world' &&
      enJoin.joinCaretForBackward === 6 &&
      enJoin.joinCaretForForward === 5,
    `enJoin: ${JSON.stringify(enJoin)}`,
  );

  // Round-trip: split at both join caret positions recovers original halves
  const enRtBack = planCueSplitAtCaret(
    enJoin.mergedText,
    0,
    4000,
    enJoin.joinCaretForBackward,
    enJoin.joinCaretForBackward,
    33,
  );
  const enRtFwd = planCueSplitAtCaret(
    enJoin.mergedText,
    0,
    4000,
    enJoin.joinCaretForForward,
    enJoin.joinCaretForForward,
    33,
  );
  assert(
    enRtBack.kind === 'split' &&
      enRtBack.leftText === 'Hello' &&
      enRtBack.rightText === 'world' &&
      enRtFwd.kind === 'split' &&
      enRtFwd.leftText === 'Hello' &&
      enRtFwd.rightText === 'world',
    'English join -> split round-trip recovers halves',
  );

  const emptyLeftJoin = joinCueTexts('   ', '只剩右边');
  assert(
    emptyLeftJoin.mergedText === '只剩右边' && emptyLeftJoin.joinCaretForBackward === 0,
    'join with empty left',
  );
  const emptyRightJoin = joinCueTexts('只剩左边', '');
  assert(
    emptyRightJoin.mergedText === '只剩左边' && emptyRightJoin.joinCaretForForward === 4,
    'join with empty right',
  );

  // planCueSplitByTime tests
  const playheadSplit = planCueSplitByTime('一二三四五六', 1000, 4000, 2000, 33);
  assert(
    playheadSplit.kind === 'split' &&
      playheadSplit.usedPlayhead === true &&
      playheadSplit.splitMs === 2000 &&
      playheadSplit.leftText === '一二' &&
      playheadSplit.rightText === '三四五六',
    `playheadSplit inside cue: ${JSON.stringify(playheadSplit)}`,
  );

  const outsideSplit = planCueSplitByTime('一二三四五六', 1000, 4000, 500, 33);
  assert(
    outsideSplit.kind === 'split' &&
      outsideSplit.usedPlayhead === false &&
      outsideSplit.splitMs === 2500 &&
      outsideSplit.leftText === '一二三' &&
      outsideSplit.rightText === '四五六',
    `outsideSplit falls back to midpoint: ${JSON.stringify(outsideSplit)}`,
  );

  const edgeSplit = planCueSplitByTime('一二三四五六', 1000, 4000, 1000, 33);
  assert(
    edgeSplit.kind === 'split' && edgeSplit.usedPlayhead === false && edgeSplit.splitMs === 2500,
    `edgeSplit at cue start falls back to midpoint: ${JSON.stringify(edgeSplit)}`,
  );

  assert(
    planCueSplitByTime('一二三四五六', 1000, 1050, 1025, 33).kind === 'too_short',
    'planCueSplitByTime short cue -> too_short',
  );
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

  // Split with explicit leftText/rightText/splitMs (unsaved edit split)
  const splitTargetId = tl.tracks.C1!.captions!.words![0]!.id!;
  const explicitSplitRes = applyCaptionsAction(tl, {
    action: 'cue_split',
    captionTrackId: 'C1',
    json: {
      cueId: splitTargetId,
      index: 0,
      leftText: '修改后前半句，',
      rightText: '后半句内容',
      splitMs: 2100,
    },
  });
  const splitWords = explicitSplitRes.timeline.tracks.C1!.captions!.words!;
  assert(
    splitWords[0]!.text === '修改后前半句，' &&
      splitWords[0]!.end === 2100 &&
      splitWords[1]!.text === '后半句内容' &&
      splitWords[1]!.start === 2100,
    'cue_split supports explicit leftText/rightText/splitMs',
  );

  // Merge without explicit mergedText preserves no-space after CJK punctuation
  const spId0 = splitWords[0]!.id!;
  const spId1 = splitWords[1]!.id!;
  const mergedCjkRes = applyCaptionsAction(explicitSplitRes.timeline, {
    action: 'cue_merge',
    captionTrackId: 'C1',
    json: { cueIds: [spId0, spId1] },
  });
  const mergedCjkWords = mergedCjkRes.timeline.tracks.C1!.captions!.words!;
  assert(
    mergedCjkWords[0]!.text === '修改后前半句，后半句内容',
    `cue_merge CJK punctuation without extra space: got "${mergedCjkWords[0]!.text}"`,
  );

  // Split again and merge with explicit mergedText (unsaved edit merge)
  const reSplit = applyCaptionsAction(mergedCjkRes.timeline, {
    action: 'cue_split',
    captionTrackId: 'C1',
    json: { cueId: spId0, index: 0, leftText: '左半句', rightText: '右半句', splitMs: 2000 },
  });
  const reSplitWords = reSplit.timeline.tracks.C1!.captions!.words!;
  const rs0 = reSplitWords[0]!.id!;
  const rs1 = reSplitWords[1]!.id!;
  const mergedExplicitRes = applyCaptionsAction(reSplit.timeline, {
    action: 'cue_merge',
    captionTrackId: 'C1',
    json: { cueIds: [rs0, rs1], mergedText: '左半句刚改的右半句' },
  });
  const mergedExplicitWords = mergedExplicitRes.timeline.tracks.C1!.captions!.words!;
  assert(
    mergedExplicitWords[0]!.text === '左半句刚改的右半句',
    'cue_merge supports explicit mergedText for unsaved edits',
  );
  tl = mergedExplicitRes.timeline;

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

  // Font weight helpers + caption styleOverride.fontWeight + cache key + resolveTextStyle
  assert(normalizeFontWeight(undefined, 700) === 700, 'normalizeFontWeight undefined fallback');
  assert(normalizeFontWeight('bold', 400) === 700, 'normalizeFontWeight bold -> 700');
  assert(normalizeFontWeight('normal', 700) === 400, 'normalizeFontWeight normal -> 400');
  assert(normalizeFontWeight('300', 700) === 300, 'normalizeFontWeight "300" -> 300');
  assert(normalizeFontWeight(1500, 400) === 900, 'normalizeFontWeight clamps >900');
  assert(normalizeFontWeight(20, 400) === 100, 'normalizeFontWeight clamps <100');
  assert(normalizeFontWeight('invalid', 500) === 500, 'normalizeFontWeight invalid fallback');

  assert(formatFontWeightShort(100, 'zh') === '极细', 'formatFontWeightShort 100 zh');
  assert(formatFontWeightShort(400, 'en') === 'Regular', 'formatFontWeightShort 400 en');
  assert(formatFontWeightShort(900, 'zh') === '超粗', 'formatFontWeightShort 900 zh');

  const stdOptsZh = buildFontWeightSelectOptions(700, 'zh');
  assert(stdOptsZh.length === 9 && stdOptsZh[0]!.value === '100' && stdOptsZh[8]!.value === '900', '9 standard weight options');
  const customOptsEn = buildFontWeightSelectOptions(550, 'en');
  assert(
    customOptsEn.length === 10 && customOptsEn[5]!.value === '550' && customOptsEn[5]!.label === 'Custom (550)',
    `custom weight 550 inserted in sorted order: ${JSON.stringify(customOptsEn)}`,
  );

  // Caption style action fontWeight normalization + cache invalidation
  const weightProj = createEmptyProjectDoc({ id: 'w-proj', name: 'w-proj', fps: 30, width: 1920, height: 1080 });
  const weightTl300 = applyCaptionsAction(seekTl, {
    action: 'style',
    captionTrackId: 'C1',
    json: { fontWeight: 300 },
  }).timeline;
  assert(weightTl300.tracks.C1!.captions!.styleOverride?.fontWeight === 300, 'caption style fontWeight=300');
  weightProj.timelines.main = weightTl300;
  const planW300 = planFrame(weightProj, 'main', resolveCueSeekFrame(3700, 6900, 30));
  const cacheW300 = JSON.stringify(describeCaptionOverlayCacheState(planW300.captions!));

  const weightTl900 = applyCaptionsAction(weightTl300, {
    action: 'style',
    captionTrackId: 'C1',
    json: { fontWeight: 900 },
  }).timeline;
  assert(weightTl900.tracks.C1!.captions!.styleOverride?.fontWeight === 900, 'caption style fontWeight=900');
  weightProj.timelines.main = weightTl900;
  const planW900 = planFrame(weightProj, 'main', resolveCueSeekFrame(3700, 6900, 30));
  const cacheW900 = JSON.stringify(describeCaptionOverlayCacheState(planW900.captions!));
  assert(cacheW300 !== cacheW900, 'caption overlay cache state changes when fontWeight changes');

  const clampedMaxTl = applyCaptionsAction(weightTl900, {
    action: 'style',
    captionTrackId: 'C1',
    json: { fontWeight: 1200 },
  }).timeline;
  assert(clampedMaxTl.tracks.C1!.captions!.styleOverride?.fontWeight === 900, 'caption style clamps 1200 -> 900');

  const clampedMinTl = applyCaptionsAction(weightTl900, {
    action: 'style',
    captionTrackId: 'C1',
    json: { fontWeight: '50' },
  }).timeline;
  assert(clampedMinTl.tracks.C1!.captions!.styleOverride?.fontWeight === 100, 'caption style clamps "50" -> 100');

  const boldStrTl = applyCaptionsAction(weightTl900, {
    action: 'style',
    captionTrackId: 'C1',
    json: { fontWeight: 'bold' },
  }).timeline;
  assert(boldStrTl.tracks.C1!.captions!.styleOverride?.fontWeight === 700, 'caption style normalizes "bold" -> 700');

  // resolveTextStyle with default and custom fontWeight
  assert(captionStyleFor('black-bar').fontWeight === 400, 'default caption template black-bar fontWeight is 400');
  assert(resolveTextStyle({ text: 'A' }).fontWeight === 400, 'resolveTextStyle default fontWeight is 400');
  assert(normalizeFontWeight(undefined) === 400, 'normalizeFontWeight default fallback is 400');
  assert(
    resolveFontWeightForSelection({ weight: 400 }, 800) === 400,
    'single-weight 400 font resets heavy weight to avoid faux-bold',
  );
  assert(
    resolveFontWeightForSelection({ weight: 700 }, 400) === 700,
    'single-weight 700 font uses native weight 700',
  );
  assert(
    resolveFontWeightForSelection({ weight: 400, weightRange: [100, 900] }, 600) === 600,
    'variable font preserves weight within range',
  );
  assert(
    resolveFontWeightForSelection({ weight: 400, weightRange: [400, 700] }, 900) === 700,
    'variable font clamps weight to max range',
  );
  assert(resolveTextStyle({ text: 'A', fontWeight: 200 }).fontWeight === 200, 'resolveTextStyle fontWeight 200');
  assert(resolveTextStyle({ text: 'A', fontWeight: 500 }).fontWeight === 500, 'resolveTextStyle fontWeight 500');
  assert(resolveTextStyle({ text: 'A', fontWeight: 900 }).fontWeight === 900, 'resolveTextStyle fontWeight 900');
  assert(resolveTextStyle({ text: 'A', fontWeight: 1200 }).fontWeight === 900, 'resolveTextStyle clamps 1200 -> 900');
  assert(resolveTextStyle({ text: 'A', fontWeight: 20 }).fontWeight === 100, 'resolveTextStyle clamps 20 -> 100');

  // AudioPlaybackEngine.seek() updates getCurrentTimeSec() synchronously without waiting for async buffering
  const audioEngine = new AudioPlaybackEngine();
  try {
    audioEngine.setTimeline('p1', 'main', 120);
    audioEngine.seek(42.5);
    assert(
      Math.abs(audioEngine.getCurrentTimeSec() - 42.5) < 1e-6,
      `AudioPlaybackEngine.seek(42.5) updates getCurrentTimeSec() synchronously (got ${audioEngine.getCurrentTimeSec()})`,
    );
    audioEngine.seek(15.25);
    assert(
      Math.abs(audioEngine.getCurrentTimeSec() - 15.25) < 1e-6,
      `AudioPlaybackEngine.seek(15.25) updates getCurrentTimeSec() synchronously (got ${audioEngine.getCurrentTimeSec()})`,
    );
  } finally {
    audioEngine.dispose();
  }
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
