import { existsSync } from 'node:fs';
import path from 'node:path';
import { AudioPlaybackEngine } from '../src/app/audio/AudioPlaybackEngine';
import {
  computeCaptionBoxResizeLayout,
  computeTextBoxResizeUpdate,
  measureItemBaseRect,
} from '../src/app/components/preview/liveTransformPreview';
import { applyCaptionsActionImmutable } from '../src/core/captionsMutations';
import { getProjectLockPath, readProject, saveProject } from '../src/core/projectStore';
import type { TimelineItem } from '../src/core/types';
import { captionStyleFor } from '../src/core/catalogs';
import { createDefaultTimelineDoc, createEmptyProjectDoc } from '../src/core/schema';
import {
  describeCaptionOverlayCacheState,
  measureCaptionOverlayGeometry,
} from '../src/layers/captions';
import { resolveTextStyle } from '../src/layers/textAndShapes';
import { planFrame } from '../src/renderer/planFrame';
import { SessionEngine } from '../src/server/SessionEngine';
import { applyCaptionsAction } from '../src/server/authoringHelpers';
import {
  buildFontWeightSelectOptions,
  formatFontWeightShort,
  normalizeFontWeight,
  resolveFontWeightForSelection,
} from '../src/app/utils/fontWeight';
import {
  DEFAULT_SUBTITLE_WARN_CHARS,
  SUBTITLE_ROW_ESTIMATED_HEIGHT,
  SUBTITLE_ROW_GAP,
  buildReplaceUpdates,
  buildSingleCueReplaceUpdate,
  buildTimeShiftUpdates,
  computeCenteredScrollTop,
  computeVirtualCenteredScrollTop,
  computeVirtualRowMetrics,
  computeVirtualWindow,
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
import { assert, cleanDir, TEST_DATA_ROOT } from './test-helpers';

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

  // Virtualization math helpers
  const emptyMetrics = computeVirtualRowMetrics([], new Map());
  assert(emptyMetrics.totalHeight === 0 && emptyMetrics.offsets.length === 0, 'empty virtual metrics');
  const emptyWin = computeVirtualWindow(emptyMetrics.offsets, emptyMetrics.heights, emptyMetrics.totalHeight, 0, 500);
  assert(emptyWin.startIdx === 0 && emptyWin.endIdx === -1 && emptyWin.topSpacerPx === 0 && emptyWin.bottomSpacerPx === 0, 'empty virtual window');

  const ids600 = Array.from({ length: 600 }, (_, i) => `v-${i}`);
  const measured = new Map<string, number>([
    ['v-0', 80],
    ['v-2', 100],
  ]);
  const m600 = computeVirtualRowMetrics(ids600, measured, SUBTITLE_ROW_ESTIMATED_HEIGHT, SUBTITLE_ROW_GAP);
  assert(m600.offsets[0] === 0 && m600.heights[0] === 80, 'virtual row 0 uses measured height');
  assert(m600.offsets[1] === 80 + SUBTITLE_ROW_GAP, 'virtual row 1 offset includes gap');
  assert(
    m600.offsets[2] === 80 + SUBTITLE_ROW_GAP + SUBTITLE_ROW_ESTIMATED_HEIGHT + SUBTITLE_ROW_GAP,
    'virtual row 2 offset includes measured + estimated + gaps',
  );

  const winTop = computeVirtualWindow(m600.offsets, m600.heights, m600.totalHeight, 0, 500, 8);
  assert(winTop.startIdx === 0 && winTop.topSpacerPx === 0, 'top window starts at 0 with 0 top spacer');
  assert(winTop.endIdx - winTop.startIdx + 1 <= 30, `600-cue top window mounts <= 30 rows (got ${winTop.endIdx - winTop.startIdx + 1})`);
  const mountedHeightTop =
    (m600.offsets[winTop.endIdx]! + m600.heights[winTop.endIdx]!) - m600.offsets[winTop.startIdx]!;
  assert(
    Math.abs(winTop.topSpacerPx + mountedHeightTop + winTop.bottomSpacerPx - m600.totalHeight) < 1e-6,
    'top virtual spacers + mounted height sum to totalHeight',
  );

  const midScroll = m600.offsets[300]!;
  const winMid = computeVirtualWindow(m600.offsets, m600.heights, m600.totalHeight, midScroll, 500, 8);
  assert(winMid.startIdx > 0 && winMid.endIdx < 599, 'mid window excludes head and tail');
  assert(winMid.endIdx - winMid.startIdx + 1 <= 30, `600-cue mid window mounts <= 30 rows (got ${winMid.endIdx - winMid.startIdx + 1})`);
  const mountedHeightMid =
    (m600.offsets[winMid.endIdx]! + m600.heights[winMid.endIdx]!) - m600.offsets[winMid.startIdx]!;
  assert(
    Math.abs(winMid.topSpacerPx + mountedHeightMid + winMid.bottomSpacerPx - m600.totalHeight) < 1e-6,
    'mid virtual spacers + mounted height sum to totalHeight',
  );

  const winBot = computeVirtualWindow(
    m600.offsets,
    m600.heights,
    m600.totalHeight,
    m600.totalHeight - 500,
    500,
    8,
  );
  assert(winBot.endIdx === 599 && winBot.bottomSpacerPx === 0, 'bottom window ends at last cue with 0 bottom spacer');
  assert(winBot.endIdx - winBot.startIdx + 1 <= 30, `600-cue bottom window mounts <= 30 rows (got ${winBot.endIdx - winBot.startIdx + 1})`);

  assert(
    computeVirtualCenteredScrollTop(120, 3000, 68, 500, 40000) === 2904,
    'computeVirtualCenteredScrollTop centers row in container',
  );
  assert(
    computeVirtualCenteredScrollTop(120, 0, 68, 500, 40000) === 0,
    'computeVirtualCenteredScrollTop clamps to 0 at top',
  );
  assert(
    computeVirtualCenteredScrollTop(120, 40000, 68, 500, 39000) === 39000,
    'computeVirtualCenteredScrollTop clamps to maxScrollTop at bottom',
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

function runCaptionBoxResizeTests(): void {
  console.log('=== [4/4] PPT-style caption text box resize & geometry tests ===');

  const baseLayout = {
    anchor: 'bottom-center' as const,
    offsetXRatio: 0,
    offsetYRatio: 0,
    widthRatio: 0.5,
    scale: 1,
    scaleX: 1,
    scaleY: 1,
    rotation: 0,
    opacity: 1,
  };

  // 1. Symmetric resize via right handle ('e') and corner handle ('se'): widens box without changing scaleX/scaleY
  const widenedE = computeCaptionBoxResizeLayout({
    handle: 'e',
    startLayout: baseLayout,
    startWidthRatio: 0.5,
    startOffsetXRatio: 0,
    startOffsetYRatio: 0,
    startScaleX: 1,
    startRotationDeg: 0,
    verticalAnchor: 'bottom',
    startCenter: { x: 960, y: 900 },
    startComp: { x: 1440, y: 900 },
    currentComp: { x: 1536, y: 900 }, // +96px outward on right -> +192px total = +0.10 widthRatio
    timelineWidth: 1920,
    timelineHeight: 1080,
  });
  assert(
    Math.abs((widenedE.widthRatio ?? 0) - 0.6) < 1e-4,
    `symmetric 'e' drag widens widthRatio 0.5 -> 0.6 (got ${widenedE.widthRatio})`,
  );
  assert(
    widenedE.scale === 1 && widenedE.scaleX === 1 && widenedE.scaleY === 1 && widenedE.offsetXRatio === 0,
    'symmetric resize preserves scale/scaleX/scaleY and centered offsetXRatio',
  );

  const widenedSE = computeCaptionBoxResizeLayout({
    handle: 'se',
    startLayout: baseLayout,
    startWidthRatio: 0.5,
    startOffsetXRatio: 0,
    startOffsetYRatio: 0,
    startScaleX: 1,
    startRotationDeg: 0,
    verticalAnchor: 'bottom',
    startCenter: { x: 960, y: 900 },
    startComp: { x: 1440, y: 940 },
    currentComp: { x: 1536, y: 990 }, // vertical drag on corner must NOT scale font
    timelineWidth: 1920,
    timelineHeight: 1080,
  });
  assert(
    Math.abs((widenedSE.widthRatio ?? 0) - 0.6) < 1e-4 &&
      widenedSE.scaleX === 1 &&
      widenedSE.scaleY === 1,
    'corner drag only widens widthRatio and never stretches scaleX/scaleY',
  );

  // 2. Narrowing via left handle ('w') clamps cleanly to [0.2, 0.98]
  const narrowedW = computeCaptionBoxResizeLayout({
    handle: 'w',
    startLayout: baseLayout,
    startWidthRatio: 0.5,
    startOffsetXRatio: 0,
    startOffsetYRatio: 0,
    startScaleX: 1,
    startRotationDeg: 0,
    verticalAnchor: 'bottom',
    startCenter: { x: 960, y: 900 },
    startComp: { x: 480, y: 900 },
    currentComp: { x: 920, y: 900 }, // dragged inward past min
    timelineWidth: 1920,
    timelineHeight: 1080,
  });
  assert(narrowedW.widthRatio === 0.2, `left handle clamps to min 0.2 (got ${narrowedW.widthRatio})`);

  const maxClamped = computeCaptionBoxResizeLayout({
    handle: 'e',
    startLayout: baseLayout,
    startWidthRatio: 0.8,
    startOffsetXRatio: 0,
    startOffsetYRatio: 0,
    startScaleX: 1,
    startRotationDeg: 0,
    verticalAnchor: 'bottom',
    startCenter: { x: 960, y: 900 },
    startComp: { x: 1728, y: 900 },
    currentComp: { x: 2200, y: 900 },
    timelineWidth: 1920,
    timelineHeight: 1080,
  });
  assert(maxClamped.widthRatio === 0.98, `right handle clamps to max 0.98 (got ${maxClamped.widthRatio})`);

  // 3. Opposite-edge anchored resize keeps opposite edge pinned by shifting center offsetXRatio
  const anchoredRight = computeCaptionBoxResizeLayout({
    handle: 'e',
    startLayout: baseLayout,
    startWidthRatio: 0.5,
    startOffsetXRatio: 0,
    startOffsetYRatio: 0,
    startScaleX: 1,
    startRotationDeg: 0,
    verticalAnchor: 'bottom',
    startCenter: { x: 960, y: 900 },
    startComp: { x: 1440, y: 900 },
    currentComp: { x: 1632, y: 900 }, // +192px outward on right -> +0.10 widthRatio, +0.05 center shift
    timelineWidth: 1920,
    timelineHeight: 1080,
    anchorOppositeEdge: true,
  });
  assert(
    Math.abs((anchoredRight.widthRatio ?? 0) - 0.6) < 1e-4 &&
      Math.abs((anchoredRight.offsetXRatio ?? 0) - 0.05) < 1e-4 &&
      anchoredRight.scaleX === 1 &&
      anchoredRight.scaleY === 1,
    `anchored opposite edge widens 0.5->0.6 and shifts offsetXRatio +0.05 (got width=${anchoredRight.widthRatio}, x=${anchoredRight.offsetXRatio})`,
  );

  // 4. Geometry measurement: short cue shows full wrapping box width while keeping tight hitCorners;
  //    long cue reduces wrapped height (fewer lines) when widthRatio increases, without changing scaleX/scaleY.
  const proj = createEmptyProjectDoc({ id: 'cap-box-test', name: 'cap-box-test', fps: 30, width: 1920, height: 1080 });
  let tl = createDefaultTimelineDoc({ id: 'main', name: 'main', fps: 30, width: 1920, height: 1080 });
  tl = applyCaptionsAction(tl, {
    action: 'import_srt',
    captionTrackId: 'C1',
    json: {
      mode: 'replace',
      srt: [
        '1',
        '00:00:00,000 --> 00:00:01,000',
        '短字幕',
        '',
        '2',
        '00:00:01,500 --> 00:00:04,000',
        '这是一句非常非常长的中文测试字幕用来验证拉宽文本框后行数会减少而字号不变',
      ].join('\n'),
    },
  }).timeline;
  tl.tracks.C1!.captions!.template = 'plain';
  tl.tracks.C1!.captions!.layout = { widthRatio: 0.6 };
  proj.timelines.main = tl;

  const shortPlan = planFrame(proj, 'main', 10);
  const shortOverlay = shortPlan.captionOverlays?.[0] ?? shortPlan.captions;
  assert(Boolean(shortOverlay), 'short caption overlay planned');
  const shortGeom = measureCaptionOverlayGeometry(shortOverlay!, 1920, 1080);
  assert(shortGeom !== null, 'short caption geometry measured');
  assert(
    Math.abs(shortGeom!.rect.width - 1920 * 0.6) < 2,
    `short caption box rect.width reflects widthRatio*width=${1920 * 0.6} (got ${shortGeom!.rect.width})`,
  );
  const tightWidth = shortGeom!.hitCorners[1].x - shortGeom!.hitCorners[0].x;
  assert(
    tightWidth < shortGeom!.rect.width * 0.5,
    `short caption hitCorners stays tight around glyphs (${tightWidth.toFixed(1)} < box ${shortGeom!.rect.width.toFixed(1)})`,
  );

  tl.tracks.C1!.captions!.layout = { widthRatio: 0.3 };
  const narrowPlan = planFrame(proj, 'main', 60);
  const narrowOverlay = narrowPlan.captionOverlays?.[0] ?? narrowPlan.captions;
  const narrowGeom = measureCaptionOverlayGeometry(narrowOverlay!, 1920, 1080);

  tl.tracks.C1!.captions!.layout = { widthRatio: 0.9 };
  const widePlan = planFrame(proj, 'main', 60);
  const wideOverlay = widePlan.captionOverlays?.[0] ?? widePlan.captions;
  const wideGeom = measureCaptionOverlayGeometry(wideOverlay!, 1920, 1080);

  assert(narrowGeom !== null && wideGeom !== null, 'long caption geometries measured');
  assert(
    wideGeom!.rect.width > narrowGeom!.rect.width && wideGeom!.rect.height < narrowGeom!.rect.height,
    `widening widthRatio 0.3->0.9 increases box width (${narrowGeom!.rect.width.toFixed(0)}->${wideGeom!.rect.width.toFixed(0)}) and reduces wrapped height (${narrowGeom!.rect.height.toFixed(0)}->${wideGeom!.rect.height.toFixed(0)})`,
  );
  assert(
    wideGeom!.scaleX === 1 && wideGeom!.scaleY === 1 && narrowGeom!.scaleX === 1 && narrowGeom!.scaleY === 1,
    'text box reflow keeps scaleX=1 and scaleY=1',
  );
}

function runTextBoxResizeTests(): void {
  console.log('=== [5/5] PPT-style regular text item box resize & reflow tests ===');

  assert(resolveTextStyle({ text: '测试', maxWidth: 640 }).maxWidth === 640, 'resolveTextStyle parses maxWidth');
  assert(resolveTextStyle({ text: '测试' }).maxWidth === undefined, 'resolveTextStyle keeps default undefined maxWidth');

  const baseTransform = { x: 0, y: 0, scaleX: 1, scaleY: 1, rotation: 0 };

  // 1. Centered symmetric resize ('e' and 'se') widens maxWidth without shiftTransform
  const centerSymE = computeTextBoxResizeUpdate({
    handle: 'e',
    boxEdgeMode: 'center',
    startMaxWidth: 600,
    maxAllowedWidth: 1920,
    startTransform: baseTransform,
    fitScale: 1,
    startCenter: { x: 960, y: 540 },
    startComp: { x: 1260, y: 540 },
    currentComp: { x: 1360, y: 540 }, // +100px right -> +200px total
  });
  assert(
    centerSymE.maxWidth === 800 && centerSymE.shiftTransform === undefined,
    `centered symmetric 'e' widens 600->800 with no shift (got maxWidth=${centerSymE.maxWidth})`,
  );

  const centerSymSE = computeTextBoxResizeUpdate({
    handle: 'se',
    boxEdgeMode: 'center',
    startMaxWidth: 600,
    maxAllowedWidth: 1920,
    startTransform: baseTransform,
    fitScale: 1,
    startCenter: { x: 960, y: 540 },
    startComp: { x: 1260, y: 600 },
    currentComp: { x: 1210, y: 680 }, // -50px inward -> -100px total
  });
  assert(
    centerSymSE.maxWidth === 500 && centerSymSE.shiftTransform === undefined,
    `centered symmetric 'se' narrows 600->500 ignoring vertical delta (got maxWidth=${centerSymSE.maxWidth})`,
  );

  // 2. Centered opposite-edge anchored (Alt): shifts x by +delta/2
  const centerAnchored = computeTextBoxResizeUpdate({
    handle: 'e',
    boxEdgeMode: 'center',
    startMaxWidth: 600,
    maxAllowedWidth: 1920,
    startTransform: baseTransform,
    fitScale: 1,
    startCenter: { x: 960, y: 540 },
    startComp: { x: 1260, y: 540 },
    currentComp: { x: 1460, y: 540 }, // +200px -> maxWidth=800, shift x=+100
    anchorOppositeEdge: true,
  });
  assert(
    centerAnchored.maxWidth === 800 &&
      centerAnchored.shiftTransform?.x === 100 &&
      centerAnchored.shiftTransform?.y === 0,
    `centered anchored opposite edge shifts x=+100 (got maxWidth=${centerAnchored.maxWidth}, x=${centerAnchored.shiftTransform?.x})`,
  );

  // 3. Left-aligned: 'e' keeps left edge pinned (no shift); 'w' shifts x by -delta to keep right edge pinned
  const leftDragE = computeTextBoxResizeUpdate({
    handle: 'e',
    boxEdgeMode: 'left',
    startMaxWidth: 600,
    maxAllowedWidth: 1920,
    startTransform: baseTransform,
    fitScale: 1,
    startCenter: { x: 396, y: 540 },
    startComp: { x: 696, y: 540 },
    currentComp: { x: 896, y: 540 },
  });
  assert(
    leftDragE.maxWidth === 800 && leftDragE.shiftTransform === undefined,
    `left-aligned 'e' widens with no shift (got maxWidth=${leftDragE.maxWidth})`,
  );

  const leftDragW = computeTextBoxResizeUpdate({
    handle: 'w',
    boxEdgeMode: 'left',
    startMaxWidth: 600,
    maxAllowedWidth: 1920,
    startTransform: baseTransform,
    fitScale: 1,
    startCenter: { x: 396, y: 540 },
    startComp: { x: 96, y: 540 },
    currentComp: { x: -4, y: 540 }, // -100px outward -> +100px width, shift x=-100
  });
  assert(
    leftDragW.maxWidth === 700 && leftDragW.shiftTransform?.x === -100,
    `left-aligned 'w' widens 600->700 and shifts x=-100 (got maxWidth=${leftDragW.maxWidth}, x=${leftDragW.shiftTransform?.x})`,
  );

  // 4. Right-aligned: 'w' keeps right edge pinned (no shift); 'e' shifts x by +delta to keep left edge pinned
  const rightDragW = computeTextBoxResizeUpdate({
    handle: 'w',
    boxEdgeMode: 'right',
    startMaxWidth: 600,
    maxAllowedWidth: 1920,
    startTransform: baseTransform,
    fitScale: 1,
    startCenter: { x: 1524, y: 540 },
    startComp: { x: 1224, y: 540 },
    currentComp: { x: 1024, y: 540 },
  });
  assert(
    rightDragW.maxWidth === 800 && rightDragW.shiftTransform === undefined,
    `right-aligned 'w' widens with no shift (got maxWidth=${rightDragW.maxWidth})`,
  );

  const rightDragE = computeTextBoxResizeUpdate({
    handle: 'e',
    boxEdgeMode: 'right',
    startMaxWidth: 600,
    maxAllowedWidth: 1920,
    startTransform: baseTransform,
    fitScale: 1,
    startCenter: { x: 1524, y: 540 },
    startComp: { x: 1824, y: 540 },
    currentComp: { x: 1924, y: 540 },
  });
  assert(
    rightDragE.maxWidth === 700 && rightDragE.shiftTransform?.x === 100,
    `right-aligned 'e' widens 600->700 and shifts x=+100 (got maxWidth=${rightDragE.maxWidth}, x=${rightDragE.shiftTransform?.x})`,
  );

  // 5. measureItemBaseRect for text items respects maxWidth & reflows long Chinese text without changing fontSize
  const proj = createEmptyProjectDoc({ id: 'text-box-test', name: 'text-box-test', fps: 30, width: 1920, height: 1080 });
  const tl = createDefaultTimelineDoc({ id: 'main', name: 'main', fps: 30, width: 1920, height: 1080 });
  proj.timelines.main = tl;

  const shortTextItem: TimelineItem = {
    id: 'txt-short',
    name: '短文字',
    kind: 'text',
    track: 'T1',
    startFrame: 0,
    durationInFrames: 90,
    width: 1920,
    height: 1080,
    props: { text: '短文字', fontSize: 64, maxWidth: 800 },
  };
  const shortRect = measureItemBaseRect(proj, tl, shortTextItem, 0);
  assert(
    Math.abs(shortRect.width - 800) < 1,
    `short text item with maxWidth=800 measures rect.width=800 (got ${shortRect.width})`,
  );

  const longText = '这是一段用于测试普通文字框拉宽后会自动重新换行减少行数且字号完全保持不变的示例文案';
  const narrowTextItem: TimelineItem = {
    id: 'txt-long',
    name: '长文字',
    kind: 'text',
    track: 'T1',
    startFrame: 0,
    durationInFrames: 90,
    width: 1920,
    height: 1080,
    props: { text: longText, fontSize: 64, maxWidth: 320 },
  };
  const wideTextItem: TimelineItem = {
    ...narrowTextItem,
    props: { ...narrowTextItem.props, maxWidth: 1200 },
  };
  const narrowRect = measureItemBaseRect(proj, tl, narrowTextItem, 0);
  const wideRect = measureItemBaseRect(proj, tl, wideTextItem, 0);
  assert(
    wideRect.width > narrowRect.width && wideRect.height < narrowRect.height,
    `widening text box 320->1200 increases rect.width (${narrowRect.width.toFixed(0)}->${wideRect.width.toFixed(0)}) and reduces wrapped height (${narrowRect.height.toFixed(0)}->${wideRect.height.toFixed(0)})`,
  );
  assert(
    resolveTextStyle(narrowTextItem.props).fontSize === resolveTextStyle(wideTextItem.props).fontSize,
    'text box reflow keeps fontSize unchanged',
  );
}

async function runOptimizationRegressionTests(): Promise<void> {
  console.log('=== [6/6] Optimization regressions: immutable captions, planFrame cache, autoCommit perf ===');

  // 1. applyCaptionsActionImmutable preserves === refs & deterministic IDs replay identically
  {
    const baseTl = createDefaultTimelineDoc({ id: 'main', name: 'main', fps: 30, width: 1920, height: 1080 });
    baseTl.items['v1'] = {
      id: 'v1',
      name: 'clip',
      kind: 'video',
      track: 'V1',
      startFrame: 0,
      durationInFrames: 300,
      width: 1920,
      height: 1080,
    };
    baseTl.itemOrderByTrack.V1 = ['v1'];
    baseTl.tracks.V1 = { ...baseTl.tracks.V1, kind: 'video', name: 'V1' };
    baseTl.tracks.C1 = {
      kind: 'caption',
      name: 'C1',
      captions: {
        enabled: true,
        template: 'black-bar',
        pacing: 'word',
        words: [
          { id: 'w-init-1', text: '第一句字幕内容', start: 0, end: 2000 },
          { id: 'w-init-2', text: '第二句字幕内容', start: 2200, end: 4200 },
        ],
      },
    };
    baseTl.captions = baseTl.tracks.C1.captions!;

    const replayTl = structuredClone(baseTl);

    // cue_add
    const addImm = applyCaptionsActionImmutable(baseTl, {
      action: 'cue_add',
      captionTrackId: 'C1',
      json: { text: '新增字幕', startMs: 4500, endMs: 6500 },
    });
    assert(addImm.timeline.items === baseTl.items, 'immutable cue_add preserves items ref');
    assert(addImm.timeline.transitions === baseTl.transitions, 'immutable cue_add preserves transitions ref');
    assert(addImm.timeline.markers === baseTl.markers, 'immutable cue_add preserves markers ref');
    assert(addImm.timeline.tracks.V1 === baseTl.tracks.V1, 'immutable cue_add preserves V1 track ref');
    assert(
      addImm.timeline.itemOrderByTrack.V1 === baseTl.itemOrderByTrack.V1,
      'immutable cue_add preserves V1 order ref',
    );
    const addReplay = applyCaptionsAction(replayTl, addImm.deterministicArgs);
    assert(
      (addImm.result.cue as { id?: string })?.id === (addReplay.result.cue as { id?: string })?.id,
      'cue_add deterministicArgs replays identical ID',
    );

    // cue_split
    const splitImm = applyCaptionsActionImmutable(addImm.timeline, {
      action: 'cue_split',
      captionTrackId: 'C1',
      json: {
        cueId: 'w-init-1',
        index: 0,
        leftText: '第一句',
        rightText: '字幕内容',
        splitMs: 1000,
      },
    });
    assert(splitImm.timeline.items === baseTl.items, 'immutable cue_split preserves items ref');
    const splitReplay = applyCaptionsAction(replayTl, splitImm.deterministicArgs);
    assert(
      (splitImm.result.rightCue as { id?: string })?.id === (splitReplay.result.rightCue as { id?: string })?.id,
      'cue_split deterministicArgs replays identical rightCue ID',
    );

    // cue_merge
    const splitRightId = (splitImm.result.rightCue as { id: string }).id;
    const mergeImm = applyCaptionsActionImmutable(splitImm.timeline, {
      action: 'cue_merge',
      captionTrackId: 'C1',
      json: { cueIds: ['w-init-1', splitRightId], mergedText: '第一句字幕内容' },
    });
    assert(mergeImm.timeline.items === baseTl.items, 'immutable cue_merge preserves items ref');
    const mergeReplay = applyCaptionsAction(replayTl, mergeImm.deterministicArgs);
    assert(
      (mergeImm.result.mergedCue as { id?: string })?.id === (mergeReplay.result.mergedCue as { id?: string })?.id,
      'cue_merge deterministicArgs replays identical mergedCue ID',
    );

    // import_srt
    const srt = '1\n00:00:00,000 --> 00:00:01,500\n甲\n\n2\n00:00:02,000 --> 00:00:03,500\n乙\n';
    const importImm = applyCaptionsActionImmutable(mergeImm.timeline, {
      action: 'import_srt',
      captionTrackId: 'C1',
      json: { srt, mode: 'replace' },
    });
    assert(importImm.timeline.items === baseTl.items, 'immutable import_srt preserves items ref');
    const importReplay = applyCaptionsAction(replayTl, importImm.deterministicArgs);
    const immWords = importImm.timeline.tracks.C1!.captions!.words ?? [];
    const replayWords = replayTl.tracks.C1!.captions!.words ?? [];
    assert(
      immWords.length === 2 &&
        replayWords.length === 2 &&
        immWords[0]!.id === replayWords[0]!.id &&
        immWords[1]!.id === replayWords[1]!.id,
      `import_srt deterministicArgs replays identical IDs (${JSON.stringify(importImm.result)} vs ${JSON.stringify(importReplay.result)})`,
    );
  }

  // 2. planFrame 500 cues × 1000 calls < 40 ms & catches both immutable and in-place edits
  {
    const proj = createEmptyProjectDoc({ id: 'plan-perf', name: 'plan-perf', fps: 30, width: 1920, height: 1080 });
    const tl = createDefaultTimelineDoc({ id: 'main', name: 'main', fps: 30, width: 1920, height: 1080 });
    const words = Array.from({ length: 500 }, (_, i) => ({
      id: `cue-${i}`,
      text: `第${i}句字幕文本`,
      start: i * 1000,
      end: i * 1000 + 850,
    }));
    tl.tracks.C1 = {
      kind: 'caption',
      name: 'C1',
      captions: {
        enabled: true,
        template: 'black-bar',
        pacing: 'word',
        words,
      },
    };
    tl.captions = tl.tracks.C1.captions!;
    proj.timelines.main = tl;

    // Warmup once
    const initialPlan = planFrame(proj, 'main', 250 * 30 + 5);
    assert(
      initialPlan.captions?.activePages[0]?.words[0]?.text === '第250句字幕文本',
      'initial planFrame cue 250 text matches',
    );

    const t0 = performance.now();
    for (let i = 0; i < 1000; i += 1) {
      const f = ((i * 7) % 500) * 30 + 5;
      const p = planFrame(proj, 'main', f);
      if (!p.captions?.activePages.length) {
        throw new Error(`Expected active caption page at frame ${f}`);
      }
    }
    const elapsedMs = performance.now() - t0;
    console.log(`planFrame 500 cues x 1000 calls: ${elapsedMs.toFixed(2)} ms`);
    assert(
      elapsedMs < 40,
      `Expected planFrame 500 cues x 1000 calls < 40 ms, got ${elapsedMs.toFixed(2)} ms`,
    );

    // In-place middle-char edit must invalidate cache
    tl.tracks.C1!.captions!.words![250]!.text = '第2X0句字幕文本';
    const afterInPlace = planFrame(proj, 'main', 250 * 30 + 5);
    assert(
      afterInPlace.captions?.activePages[0]?.words[0]?.text === '第2X0句字幕文本',
      'planFrame reflects in-place middle-character CaptionsData edit',
    );

    // Immutable edit must reflect immediately
    const imm = applyCaptionsActionImmutable(tl, {
      action: 'cue_update',
      captionTrackId: 'C1',
      json: { cues: [{ cueId: 'cue-250', index: 250, text: '不可变更新后' }] },
    });
    proj.timelines.main = imm.timeline;
    const afterImm = planFrame(proj, 'main', 250 * 30 + 5);
    assert(
      afterImm.captions?.activePages[0]?.words[0]?.text === '不可变更新后',
      'planFrame reflects immutable CaptionsData edit',
    );
  }

  // 3. 20 consecutive autoCommit edit_captions calls on 180-asset / 150-item / 450-cue project
  {
    const dataDir = await cleanDir(path.join(TEST_DATA_ROOT, 'subtitle_autocommit_perf'));
    const engine = new SessionEngine({ dataDir });
    const created = (await engine.executeTool('create_project', {
      name: 'subtitle-perf',
      fps: 30,
      width: 1920,
      height: 1080,
    })) as { id: string };
    const projectId = created.id;
    const doc = await readProject(projectId, dataDir);
    for (let i = 0; i < 180; i += 1) {
      doc.media[`asset-${i}`] = {
        id: `asset-${i}`,
        name: `media-${i}.mp4`,
        kind: 'video',
        src: `C:/fake/media-${i}.mp4`,
        durationInFrames: 300,
        width: 1920,
        height: 1080,
      };
    }
    const tl = doc.timelines[doc.activeTimelineId]!;
    tl.itemOrderByTrack.V1 = [];
    for (let i = 0; i < 150; i += 1) {
      const id = `item-${i}`;
      tl.items[id] = {
        id,
        name: `clip-${i}`,
        kind: 'video',
        track: 'V1',
        sourceAssetId: `asset-${i}`,
        src: `C:/fake/media-${i}.mp4`,
        startFrame: i * 90,
        durationInFrames: 90,
        width: 1920,
        height: 1080,
      };
      tl.itemOrderByTrack.V1.push(id);
    }
    tl.tracks.C1 = {
      kind: 'caption',
      name: 'C1',
      captions: {
        enabled: true,
        template: 'black-bar',
        pacing: 'word',
        words: Array.from({ length: 450 }, (_, i) => ({
          id: `c-${i}`,
          text: `原始字幕${i}`,
          start: i * 1000,
          end: i * 1000 + 800,
        })),
      },
    };
    tl.captions = tl.tracks.C1.captions!;
    await saveProject(doc, dataDir);
    engine.targetLoadedProject(projectId);

    const t0 = performance.now();
    for (let i = 0; i < 20; i += 1) {
      await engine.executeTool(
        'edit_captions',
        {
          projectId,
          autoCommit: true,
          action: 'cue_update',
          captionTrackId: 'C1',
          json: { cues: [{ cueId: `c-${i}`, index: i, text: `已修改字幕${i}` }] },
        },
        'ui',
      );
    }
    const elapsedMs = performance.now() - t0;
    console.log(
      `20x autoCommit edit_captions (180 media, 150 items, 450 cues): ${elapsedMs.toFixed(1)} ms (${(elapsedMs / 20).toFixed(1)} ms/edit)`,
    );
    const lockPath = getProjectLockPath(projectId, dataDir);
    assert(!existsSync(lockPath), 'edit.lock must not remain after autoCommit edits');

    const after20 = await readProject(projectId, dataDir);
    assert(
      after20.timelines[after20.activeTimelineId]!.tracks.C1!.captions!.words![19]!.text === '已修改字幕19',
      '20th edit persisted',
    );

    await engine.executeTool('undo_last_change', { projectId, autoCommit: true, historyScope: 'ui' }, 'ui');
    const afterUndo = await readProject(projectId, dataDir);
    assert(
      afterUndo.timelines[afterUndo.activeTimelineId]!.tracks.C1!.captions!.words![19]!.text === '原始字幕19',
      'undo_last_change reverted 20th edit',
    );

    await engine.executeTool('redo_last_change', { projectId, autoCommit: true, historyScope: 'ui' }, 'ui');
    const afterRedo = await readProject(projectId, dataDir);
    assert(
      afterRedo.timelines[afterRedo.activeTimelineId]!.tracks.C1!.captions!.words![19]!.text === '已修改字幕19',
      'redo_last_change re-applied 20th edit',
    );

    await engine.dispose();
  }
}

async function runAll(): Promise<void> {
  runPureUtilTests();
  runCaptionsIntegrationTests();
  runPerformanceCheck();
  runCaptionBoxResizeTests();
  runTextBoxResizeTests();
  await runOptimizationRegressionTests();
  console.log('ALL SUBTITLE LIST TESTS PASSED');
}

void runAll().catch((err) => {
  console.error(err);
  process.exit(1);
});
