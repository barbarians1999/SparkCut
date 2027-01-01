import {
  buildTimedCharsFromItems,
  cleanCueEdgePunctuation,
  createCaptionLineMeasurer,
  matchScriptToCaptions,
  resolveCaptionPixelMetrics,
  type TimedChar,
} from '../src/app/utils/scriptCaptionMatcher';
import type { TimelineDoc, TimelineItem } from '../src/core/types';
import { assert } from './test-helpers';

function makeTimedCharsFromSpoken(text: string, startMs = 0, charMs = 200): TimedChar[] {
  const out: TimedChar[] = [];
  let t = startMs;
  for (const ch of [...text]) {
    if (/\s/.test(ch)) {
      t += Math.round(charMs * 0.5);
      continue;
    }
    out.push({
      ch,
      norm: ch.toLowerCase(),
      startMs: t,
      endMs: t + charMs,
    });
    t += charMs;
  }
  return out;
}

function makeMetrics(fontPx: number, widthRatio: number, strokeWidth = 10) {
  const tl = {
    width: 1920,
    height: 1080,
    trackOrder: ['C1'],
    tracks: {
      C1: {
        kind: 'caption' as const,
        name: 'C1',
        captions: {
          enabled: true,
          template: 'clean' as const,
          styleOverride: {
            sizePx: fontPx,
            strokeWidth,
            letterSpacing: 0,
            fontWeight: fontPx >= 75 ? 500 : 400,
          },
          layout: {
            widthRatio,
          },
        },
      },
    },
    captions: null,
  } as unknown as Pick<TimelineDoc, 'width' | 'height' | 'trackOrder' | 'tracks' | 'captions'>;
  return resolveCaptionPixelMetrics(tl, 'C1');
}

function runEdgePunctuationTests(): void {
  // Rule #1: strip trailing ！ / ! and ！” -> ”; keep ？
  assert(
    cleanCueEdgePunctuation('太荒唐了！') === '太荒唐了',
    'Rule #1: trailing ！ must be stripped',
  );
  assert(
    cleanCueEdgePunctuation('他高喊“我们赢了！”') === '他高喊“我们赢了”',
    'Rule #1: ！” must become ”',
  );
  assert(
    cleanCueEdgePunctuation('为什么会这样？') === '为什么会这样？',
    'Rule #1: trailing ？ must be preserved',
  );

  // Rule #2: strip dangling ——, keep single connecting dash —
  assert(
    cleanCueEdgePunctuation('——这就是全部真相——') === '这就是全部真相',
    'Rule #2: dangling leading/trailing —— must be stripped',
  );
  assert(
    cleanCueEdgePunctuation('赫鲁晓夫—勃列日涅夫时期') === '赫鲁晓夫—勃列日涅夫时期',
    'Rule #2: single proper-noun connecting dash — must be kept intact',
  );

  // Rule #3: preserve paired trailing ）
  assert(
    cleanCueEdgePunctuation('指数跌至新低（CAC 40）') === '指数跌至新低（CAC 40）',
    'Rule #3: trailing closing paren ） must be preserved',
  );
  assert(
    cleanCueEdgePunctuation('他说（2024年），') === '他说（2024年）',
    'Rule #3: trailing comma after ） stripped while keeping ）',
  );
}

function runShortClauseAndCommaRulesTests(): void {
  const m = makeMetrics(64, 0.8, 10);
  const measure = createCaptionLineMeasurer(m);

  // Rule #5: <= 5 effective chars merged into next clause with SINGLE SPACE `' '`
  const scriptShort = '然而，围绕法国人为什么频频走上街头，很多人并不知道原因。';
  const resShort = matchScriptToCaptions(
    scriptShort,
    makeTimedCharsFromSpoken('然而围绕法国人为什么频频走上街头很多人并不知道原因'),
    { maxLineWidthPx: m.maxLineWidthPx, measureLineWidthPx: measure, fps: 30 },
  );
  assert(
    resShort.cues.length >= 1 && resShort.cues[0]!.text.startsWith('然而 围绕法国人'),
    `Rule #5: <=5 char introducer "然而，" must merge with single space, got: ${JSON.stringify(resShort.cues.map((c) => c.text))}`,
  );
  assert(
    !resShort.cues.some((c) => c.text.includes('  ')),
    'Rule #5: must never emit double spaces',
  );

  // Rule #5 negative: > 5 effective chars clause must NOT merge with space
  const scriptLongIntro = '到了2024年，法国爆发了非常大规模的抗议。';
  const resLongIntro = matchScriptToCaptions(
    scriptLongIntro,
    makeTimedCharsFromSpoken('到了二零二四年法国爆发了非常大规模的抗议'),
    { maxLineWidthPx: m.maxLineWidthPx, measureLineWidthPx: measure, fps: 30 },
  );
  assert(
    !resLongIntro.cues[0]!.text.includes('到了2024年 法国'),
    `Rule #5: >5 char clause "到了2024年" must NOT be space-merged, got: ${JSON.stringify(resLongIntro.cues.map((c) => c.text))}`,
  );

  // Rule #6: inner commas preserved when whole sentence fits one line
  const scriptFit = '今天我们聊聊法国，也聊聊欧洲经济。';
  const resFit = matchScriptToCaptions(
    scriptFit,
    makeTimedCharsFromSpoken('今天我们聊聊法国也聊聊欧洲经济'),
    { maxLineWidthPx: m.maxLineWidthPx, measureLineWidthPx: measure, fps: 30 },
  );
  assert(
    resFit.cues.length === 1 && resFit.cues[0]!.text === '今天我们聊聊法国，也聊聊欧洲经济',
    `Rule #6: inner comma must be preserved when whole sentence fits, got: ${JSON.stringify(resFit.cues.map((c) => c.text))}`,
  );
}

function runDoubleDashAndParensAlignmentTests(): void {
  const m = makeMetrics(80, 0.98, 10);
  const measure = createCaptionLineMeasurer(m);

  // Rule #2: `——` splits sentence; single `—` stays intact
  const dashScript = '真相只有一个——那就是赫鲁晓夫—勃列日涅夫时期的改革困境。';
  const dashRes = matchScriptToCaptions(
    dashScript,
    makeTimedCharsFromSpoken('真相只有一个那就是赫鲁晓夫勃列日涅夫时期的改革困境'),
    { maxLineWidthPx: m.maxLineWidthPx, measureLineWidthPx: measure, fps: 30 },
  );
  assert(
    dashRes.cues.length === 2,
    `Rule #2: —— must split into 2 cues, got: ${JSON.stringify(dashRes.cues.map((c) => c.text))}`,
  );
  assert(
    !dashRes.cues.some((c) => c.text.includes('——')),
    'Rule #2: no cue may contain dangling ——',
  );
  assert(
    dashRes.cues[1]!.text.includes('赫鲁晓夫—勃列日涅夫'),
    `Rule #2: single proper-noun dash must remain intact, got: ${dashRes.cues[1]!.text}`,
  );

  // Rule #3: A/B/C-class non-spoken parens preserved verbatim even when absent from ASR
  const parenScript =
    '这一时期（1991—1999）里，法国基准指数（CAC 40）以及全国近一半（46.7%）的资产都在集中。';
  const parenSpoken = '这一时期里法国基准指数以及全国近一半的资产都在集中';
  const parenRes = matchScriptToCaptions(
    parenScript,
    makeTimedCharsFromSpoken(parenSpoken, 1000, 180),
    { maxLineWidthPx: m.maxLineWidthPx, measureLineWidthPx: measure, fps: 30 },
  );
  const joined = parenRes.cues.map((c) => c.text).join('');
  assert(
    joined.includes('（1991—1999）') &&
      joined.includes('（CAC 40）') &&
      joined.includes('（46.7%）'),
    `Rule #3: non-spoken parens must be preserved verbatim, got: ${joined}`,
  );
  assert(
    parenRes.overallMatchRatio >= 0.85,
    `Rule #3: omitting non-spoken parens in speech must NOT tank alignment ratio, got: ${parenRes.overallMatchRatio}`,
  );
}

function runSyntaxAndDeZaiExceptionTests(): void {
  const m = makeMetrics(80, 0.98, 10);
  const measure = createCaptionLineMeasurer(m);

  // Narrow pixel cap to force splitting the long clause into 2 lines
  const narrowMaxPx = Math.round(measure('1895年秋冬之交的俄国圣彼得堡') + 40);
  const scriptDeZai = '我们就把目光锁定在1895年秋冬之交的俄国圣彼得堡。';
  const resDeZai = matchScriptToCaptions(
    scriptDeZai,
    makeTimedCharsFromSpoken('我们就把目光锁定在1895年秋冬之交的俄国圣彼得堡'),
    { maxLineWidthPx: narrowMaxPx, measureLineWidthPx: measure, fps: 30 },
  );
  assert(
    resDeZai.cues.length === 2 &&
      resDeZai.cues[0]!.text === '我们就把目光锁定在' &&
      resDeZai.cues[1]!.text.startsWith('1895年'),
    `Rule #4: tight "在" semantic package exception should cut cleanly after 在, got: ${JSON.stringify(resDeZai.cues.map((c) => c.text))}`,
  );

  // Blacklist check: must NOT split between 爱马仕 and 家族 or 高达 and 728亿
  const banScript =
    '除了传统银行之外，爱马仕家族与香奈儿集团当年的现金分红高达728亿欧元。';
  const banRes = matchScriptToCaptions(
    banScript,
    makeTimedCharsFromSpoken('除了传统银行之外爱马仕家族与香奈儿集团当年的现金分红高达728亿欧元'),
    { maxLineWidthPx: Math.round(m.fontPx * 13 + m.strokeWidth * 2), measureLineWidthPx: measure, fps: 30 },
  );
  const pairs = banRes.cues.map((c, i) =>
    i + 1 < banRes.cues.length ? `${c.text}|${banRes.cues[i + 1]!.text}` : '',
  );
  assert(
    !pairs.some((p) => p.includes('爱马仕|家族')),
    `Blacklist: must not split 爱马仕|家族, got: ${JSON.stringify(banRes.cues.map((c) => c.text))}`,
  );
  assert(
    !pairs.some((p) => p.includes('高达|728')),
    `Blacklist: must not split 高达|728, got: ${JSON.stringify(banRes.cues.map((c) => c.text))}`,
  );
}

function runPixelMetricsAndAlignmentTests(): void {
  const big = makeMetrics(80, 0.98, 10);
  const small = makeMetrics(64, 0.8, 10);
  assert(
    big.maxLineWidthPx > small.maxLineWidthPx,
    `Rule #7: big template (${big.maxLineWidthPx}px) must allow wider lines than small template (${small.maxLineWidthPx}px)`,
  );
  assert(
    big.maxLineWidthPx >= 1650 && big.maxLineWidthPx <= 1760,
    `Rule #7: expected 80px/0.98 limit around 1720px, got ${big.maxLineWidthPx}px`,
  );
  assert(
    small.maxLineWidthPx >= 1480 && small.maxLineWidthPx <= 1540,
    `Rule #7: expected 64px/0.80 limit around 1514px, got ${small.maxLineWidthPx}px`,
  );

  // Forced alignment with ASR homophone typo + multi-clip timeline + digits/Chinese numeral match
  const clips: TimelineItem[] = [
    {
      id: 'a1',
      name: 'narration-1',
      kind: 'audio',
      track: 'A1',
      startFrame: 0,
      durationInFrames: 180,
      transcript: [
        { text: '烈宁', start: 0, end: 500 },
        { text: '在', start: 500, end: 700 },
        { text: '二零二四', start: 700, end: 1500 },
        { text: '年', start: 1500, end: 1700 },
        { text: '写下', start: 1700, end: 2200 },
        { text: '报告', start: 2200, end: 2800 },
      ],
    } as TimelineItem,
    {
      id: 'a2',
      name: 'narration-2',
      kind: 'audio',
      track: 'A1',
      startFrame: 120, // 4000ms -> real pause of 1200ms (> 800ms)
      durationInFrames: 150,
      transcript: [
        { text: '占比', start: 0, end: 500 },
        { text: '高达', start: 500, end: 1000 },
        { text: '百分之四十六点七', start: 1000, end: 2400 },
      ],
    } as TimelineItem,
  ];
  const timed = buildTimedCharsFromItems(clips, 30);
  const measureSmall = createCaptionLineMeasurer(small);
  const alignedRes = matchScriptToCaptions(
    '列宁在2024年写下报告 占比高达46.7%。',
    timed,
    { maxLineWidthPx: small.maxLineWidthPx, measureLineWidthPx: measureSmall, fps: 30 },
  );
  assert(
    alignedRes.cues.length === 2,
    `Pause > 800ms must split into 2 cues, got: ${JSON.stringify(alignedRes.cues.map((c) => c.text))}`,
  );
  assert(
    alignedRes.cues[0]!.text.includes('列宁') && alignedRes.cues[0]!.text.includes('2024年'),
    `Homophone typo must be replaced by manuscript text, got: ${alignedRes.cues[0]!.text}`,
  );
  assert(
    alignedRes.cues[1]!.startMs >= 3950 && alignedRes.cues[1]!.text.includes('46.7%'),
    `Second clip cue must start around 4000ms with 46.7%, got: ${JSON.stringify(alignedRes.cues[1])}`,
  );
  assert(
    alignedRes.overWidthCount === 0,
    'Generated cues must respect pixel max width limit',
  );

  // Preserve-lines mode
  const lineRes = matchScriptToCaptions(
    '第一行文案！\n第二行文案（2024）',
    makeTimedCharsFromSpoken('第一行文案第二行文案', 0, 200),
    {
      mode: 'preserve-lines',
      maxLineWidthPx: small.maxLineWidthPx,
      measureLineWidthPx: measureSmall,
      fps: 30,
    },
  );
  assert(
    lineRes.cues.length === 2 &&
      lineRes.cues[0]!.text === '第一行文案' &&
      lineRes.cues[1]!.text === '第二行文案（2024）',
    `preserve-lines mode must honor manual newlines and edge rules, got: ${JSON.stringify(lineRes.cues.map((c) => c.text))}`,
  );
}

runEdgePunctuationTests();
runShortClauseAndCommaRulesTests();
runDoubleDashAndParensAlignmentTests();
runSyntaxAndDeZaiExceptionTests();
runPixelMetricsAndAlignmentTests();
console.log('PASS: script caption matcher regression checks succeeded.');
