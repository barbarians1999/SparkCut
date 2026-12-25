// Regression test verifying that animated text, vector shapes, and explainers
// render byte-identical output once their entrance/draw animation settles (before exit),
// and that DefaultLayerTextureProvider hits cache across hold frames while still animating
// entrance and exit frames.
import { EXPLAINER_TEMPLATE_CATALOG, VECTOR_SHAPE_DEFAULTS } from '../src/core/catalogs';
import type {
  PlannedCaptionOverlay,
  PlannedLayer,
  ResolvedFilters,
  ResolvedTransform,
} from '../src/core/contracts';
import type { TextEntrance } from '../src/core/types';
import { renderCaptionsOverlayToContext } from '../src/layers/captions';
import { createSurfaceCanvas } from '../src/layers/canvasBackend';
import {
  getExplainerHoldRange,
  getExplainerSettleFrame,
  renderExplainerToContext,
} from '../src/layers/explainers/index';
import { DefaultLayerTextureProvider } from '../src/layers/LayerTextureProvider';
import {
  renderTextLayerToContext,
  renderVectorShapeToContext,
  resolveVectorShape,
} from '../src/layers/textAndShapes';
import { placeSurfaceIntoFloatBuffer } from '../src/renderer/cpuKernelsHelper';
import { assert, computePixelParityMetrics } from './test-helpers';

const W = 320;
const H = 180;
const FPS = 30;

function bytesEqual(a: Uint8Array | Uint8ClampedArray, b: Uint8Array | Uint8ClampedArray): boolean {
  if (a.byteLength !== b.byteLength) return false;
  for (let i = 0; i < a.byteLength; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

const DEFAULT_TRANSFORM: ResolvedTransform = {
  x: 0,
  y: 0,
  scaleX: 1,
  scaleY: 1,
  rotation: 0,
  opacity: 1,
  borderRadius: 0,
  perspective: 0,
  rotateX: 0,
  rotateY: 0,
  skewX: 0,
  skewY: 0,
  blendMode: 'normal',
  parallax: 1,
};

const DEFAULT_FILTERS: ResolvedFilters = {
  brightness: 1,
  contrast: 1,
  saturate: 1,
  blur: 0,
};

function makeTextLayer(entrance: TextEntrance, frame: number): PlannedLayer {
  return {
    itemId: `txt-${entrance}`,
    trackId: 'V2',
    kind: 'text',
    zIndex: 2,
    localFrame: frame,
    quantizedLocalFrame: frame,
    width: 1920,
    height: 1080,
    transform: DEFAULT_TRANSFORM,
    filters: DEFAULT_FILTERS,
    effects: [],
    props: {
      text: '定格缓存测试文字\n第二行测试',
      fontSize: 64,
      color: '#f4ecda',
      entrance,
      exit: 'fade',
      entranceFrames: 18,
      exitFrames: 18,
      durationInFrames: 150,
    },
  };
}

function makeShapeLayer(frame: number): PlannedLayer {
  return {
    itemId: 'shape-path-1',
    trackId: 'V2',
    kind: 'shape',
    zIndex: 2,
    localFrame: frame,
    quantizedLocalFrame: frame,
    width: 1920,
    height: 1080,
    transform: DEFAULT_TRANSFORM,
    filters: DEFAULT_FILTERS,
    effects: [],
    props: {
      shapeKind: 'path',
      ...VECTOR_SHAPE_DEFAULTS.path,
      drawStartSec: 0,
      drawDurationSec: 0.4,
    },
  };
}

async function main(): Promise<void> {
  const entrances: TextEntrance[] = [
    'none',
    'fade',
    'baseline-up',
    'stagger-up',
    'word-stagger',
    'highlighter',
    'slide-up',
    'slide-down',
    'slide-left',
    'slide-right',
    'whip-left',
    'whip-right',
    'scale',
    'typewriter',
    'wipe',
    'blur',
    'spring',
    'tracking',
  ];

  // 1. Direct raw Canvas render byte-equality check on hold frames for all 18 TextEntrances
  console.log('=== [1/4] Verifying byte-identical hold output across all 18 TextEntrances ===');
  for (const ent of entrances) {
    const c1 = createSurfaceCanvas(W, H);
    const c2 = createSurfaceCanvas(W, H);
    renderTextLayerToContext(c1.ctx, makeTextLayer(ent, 50), W, H, FPS);
    renderTextLayerToContext(c2.ctx, makeTextLayer(ent, 95), W, H, FPS);
    assert(
      bytesEqual(c1.toRgbaSurface().data, c2.toRgbaSurface().data),
      `Text entrance "${ent}" differed between hold frames 50 and 95`,
    );
  }
  console.log(`PASS: All ${entrances.length} TextEntrances produce identical bytes in hold range.`);

  // 2. Direct raw Canvas render byte-equality check for animated vector shape
  console.log('=== [2/4] Verifying byte-identical settle output for animated path shape ===');
  {
    const c1 = createSurfaceCanvas(W, H);
    const c2 = createSurfaceCanvas(W, H);
    const l1 = makeShapeLayer(30);
    const l2 = makeShapeLayer(90);
    const shape1 = resolveVectorShape(l1.props)!;
    const shape2 = resolveVectorShape(l2.props)!;
    renderVectorShapeToContext(c1.ctx, shape1, W, H, l1.quantizedLocalFrame, FPS);
    renderVectorShapeToContext(c2.ctx, shape2, W, H, l2.quantizedLocalFrame, FPS);
    assert(
      bytesEqual(c1.toRgbaSurface().data, c2.toRgbaSurface().data),
      'Animated path shape differed after settle frame (30 vs 90)',
    );
  }

  // 3. Direct raw Canvas render byte-equality check for all 10 explainers
  console.log('=== [3/4] Verifying byte-identical hold output across all settled explainers ===');
  let settledExplainers = 0;
  for (const kit of EXPLAINER_TEMPLATE_CATALOG) {
    const baseLayer: PlannedLayer = {
      itemId: `exp-${kit.id}`,
      trackId: 'V2',
      kind: 'motion-graphic',
      templateId: kit.id,
      zIndex: 2,
      localFrame: 0,
      quantizedLocalFrame: 0,
      width: 1920,
      height: 1080,
      transform: DEFAULT_TRANSFORM,
      filters: DEFAULT_FILTERS,
      effects: [],
      props: {
        ...kit.defaultProps,
        themePreset: 'crimson-archive',
        visualStyle: 'classic',
        durationInFrames: 300,
      },
    };
    const settle = getExplainerSettleFrame(baseLayer, FPS);
    const hold = getExplainerHoldRange(baseLayer, FPS);
    if (settle === null || hold === null) continue;
    assert(hold.settleFrame <= hold.exitStartFrame, `${kit.id} settle > exitStart`);
    const fA = Math.min(hold.exitStartFrame, hold.settleFrame + 5);
    const fB = Math.min(hold.exitStartFrame, hold.settleFrame + 35);
    assert(fB > fA, `${kit.id} hold window too narrow`);
    const c1 = createSurfaceCanvas(W, H);
    const c2 = createSurfaceCanvas(W, H);
    await renderExplainerToContext(
      c1.ctx,
      { ...baseLayer, localFrame: fA, quantizedLocalFrame: fA },
      W,
      H,
      FPS,
    );
    await renderExplainerToContext(
      c2.ctx,
      { ...baseLayer, localFrame: fB, quantizedLocalFrame: fB },
      W,
      H,
      FPS,
    );
    assert(
      bytesEqual(c1.toRgbaSurface().data, c2.toRgbaSurface().data),
      `Explainer "${kit.id}" differed between hold frames ${fA} and ${fB}`,
    );
    settledExplainers += 1;
  }
  assert(settledExplainers === EXPLAINER_TEMPLATE_CATALOG.length, `Expected all 10 explainers to settle, got ${settledExplainers}`);
  console.log(`PASS: All ${settledExplainers} explainer templates produce identical bytes in hold range.`);

  // 4. DefaultLayerTextureProvider cache hit in hold range & miss in active animation/exit
  console.log('=== [4/4] Verifying DefaultLayerTextureProvider cache hits in hold & misses in animation ===');
  const provider = new DefaultLayerTextureProvider({ fps: FPS });

  const tHold1 = await provider.getLayerSurface(makeTextLayer('slide-up', 50), W, H);
  const tHold2 = await provider.getLayerSurface(makeTextLayer('slide-up', 95), W, H);
  assert(tHold1 === tHold2, 'Animated text hold frames should return same cached surface');

  const tAnim1 = await provider.getLayerSurface(makeTextLayer('slide-up', 4), W, H);
  const tAnim2 = await provider.getLayerSurface(makeTextLayer('slide-up', 10), W, H);
  assert(tAnim1 !== tAnim2, 'Animated text entrance frames must not collide in cache');

  const tExit1 = await provider.getLayerSurface(makeTextLayer('slide-up', 140), W, H);
  const tExit2 = await provider.getLayerSurface(makeTextLayer('slide-up', 145), W, H);
  assert(tExit1 !== tExit2, 'Animated text exit frames must not collide in cache');

  const sHold1 = await provider.getLayerSurface(makeShapeLayer(30), W, H);
  const sHold2 = await provider.getLayerSurface(makeShapeLayer(90), W, H);
  assert(sHold1 === sHold2, 'Animated shape hold frames should return same cached surface');

  const sAnim1 = await provider.getLayerSurface(makeShapeLayer(2), W, H);
  const sAnim2 = await provider.getLayerSurface(makeShapeLayer(8), W, H);
  assert(sAnim1 !== sAnim2, 'Animated shape draw frames must not collide in cache');

  const barKit = EXPLAINER_TEMPLATE_CATALOG.find((k) => k.id === 'zuoren-explainer-bar-chart')!;
  const makeBar = (f: number): PlannedLayer => ({
    itemId: 'exp-bar-cache-test',
    trackId: 'V2',
    kind: 'motion-graphic',
    templateId: barKit.id,
    zIndex: 2,
    localFrame: f,
    quantizedLocalFrame: f,
    width: 1920,
    height: 1080,
    transform: DEFAULT_TRANSFORM,
    filters: DEFAULT_FILTERS,
    effects: [],
    props: { ...barKit.defaultProps, durationInFrames: 300 },
  });
  const eHold1 = await provider.getLayerSurface(makeBar(120), W, H);
  const eHold2 = await provider.getLayerSurface(makeBar(200), W, H);
  assert(eHold1 === eHold2, 'Explainer hold frames should return same cached surface');

  const eAnim1 = await provider.getLayerSurface(makeBar(12), W, H);
  const eAnim2 = await provider.getLayerSurface(makeBar(20), W, H);
  assert(eAnim1 !== eAnim2, 'Explainer intro frames must not collide in cache');

  const eExit1 = await provider.getLayerSurface(makeBar(293), W, H);
  const eExit2 = await provider.getLayerSurface(makeBar(296), W, H);
  assert(eExit1 !== eExit2, 'Explainer exit frames must not collide in cache');

  // 5. Tight bounding-box cropping & animated caption volatile reuse
  console.log('=== [5/5] Verifying tight bbox cropping for 1080p text & captions + animated caption volatile reuse ===');
  const fullProvider = new DefaultLayerTextureProvider({ fps: FPS });
  const hdW = 1920;
  const hdH = 1080;
  const smallTextLayer = makeTextLayer('none', 40);
  smallTextLayer.itemId = 'txt-crop-test';
  smallTextLayer.props = { text: '局部小图裁剪验证', fontSize: 64, color: '#ffffff', entrance: 'none', exit: 'none' };
  const croppedTextSurf = await fullProvider.getLayerSurface(smallTextLayer, hdW, hdH);
  assert(
    croppedTextSurf.fullWidth === hdW && croppedTextSurf.fullHeight === hdH,
    `Expected fullWidth/fullHeight=1920x1080 on cropped text, got ${String(croppedTextSurf.fullWidth)}x${String(croppedTextSurf.fullHeight)}`,
  );
  assert(
    croppedTextSurf.width * croppedTextSurf.height < hdW * hdH * 0.35,
    `Expected cropped text area < 35% of 1080p, got ${croppedTextSurf.width}x${croppedTextSurf.height}`,
  );
  const uncroppedCanvas = createSurfaceCanvas(hdW, hdH);
  renderTextLayerToContext(uncroppedCanvas.ctx, smallTextLayer, hdW, hdH, FPS);
  const placedCropped = placeSurfaceIntoFloatBuffer(croppedTextSurf, hdW, hdH, 'contain', 1);
  const placedUncropped = placeSurfaceIntoFloatBuffer(uncroppedCanvas.toRgbaSurface(), hdW, hdH, 'contain', 1);
  const toRgbaBytes = (floats: Float32Array): Uint8Array => {
    const out = new Uint8Array(floats.length);
    for (let i = 0; i < floats.length; i += 1) {
      out[i] = Math.max(0, Math.min(255, Math.round(floats[i]! * 255)));
    }
    return out;
  };
  const textParity = computePixelParityMetrics(
    toRgbaBytes(placedCropped.data),
    toRgbaBytes(placedUncropped.data),
    hdW,
    hdH,
  );
  assert(textParity.meanPerChannelDelta <= 1.0, `Cropped text parity MAE=${textParity.meanPerChannelDelta}`);

  const capOverlay: PlannedCaptionOverlay = {
    enabled: true,
    timelineMs: 50,
    captions: {
      enabled: true,
      template: 'tiktok',
      pacing: 'phrase',
      motionPreset: 'word-pop',
      words: [
        { id: 'w1', text: '逐词', start: 0, end: 500 },
        { id: 'w2', text: '字幕', start: 500, end: 1000 },
      ],
    },
    activePages: [
      {
        start: 0,
        end: 1000,
        words: [
          { id: 'w1', text: '逐词', start: 0, end: 500 },
          { id: 'w2', text: '字幕', start: 500, end: 1000 },
        ],
      },
    ],
  };
  const croppedCapSurf = await fullProvider.getLayerSurface(capOverlay, hdW, hdH);
  assert(croppedCapSurf.volatile === true, 'Animated word-pop caption should mark surface volatile=true');
  assert(
    croppedCapSurf.fullWidth === hdW && croppedCapSurf.fullHeight === hdH,
    `Expected fullWidth/fullHeight=1920x1080 on cropped caption, got ${String(croppedCapSurf.fullWidth)}x${String(croppedCapSurf.fullHeight)}`,
  );
  assert(
    croppedCapSurf.width * croppedCapSurf.height < hdW * hdH * 0.35,
    `Expected cropped caption area < 35% of 1080p, got ${croppedCapSurf.width}x${croppedCapSurf.height}`,
  );
  const fullCapCanvas = createSurfaceCanvas(hdW, hdH);
  renderCaptionsOverlayToContext(fullCapCanvas.ctx, capOverlay, hdW, hdH);
  const placedCapCrop = placeSurfaceIntoFloatBuffer(croppedCapSurf, hdW, hdH, 'contain', 1);
  const placedCapFull = placeSurfaceIntoFloatBuffer(fullCapCanvas.toRgbaSurface(), hdW, hdH, 'contain', 1);
  const capParity = computePixelParityMetrics(
    toRgbaBytes(placedCapCrop.data),
    toRgbaBytes(placedCapFull.data),
    hdW,
    hdH,
  );
  assert(capParity.meanPerChannelDelta <= 1.0, `Cropped caption parity MAE=${capParity.meanPerChannelDelta}`);

  // 6. GPU-offloaded simple text entrance/exit animations draw once on CPU & share pixel buffer
  console.log('=== [6/6] Verifying GPU-offloaded simple text motions draw once & match CPU parity ===');
  const offloadMotions: TextEntrance[] = [
    'fade',
    'scale',
    'slide-up',
    'slide-down',
    'slide-left',
    'slide-right',
    'spring',
  ];
  for (const kind of offloadMotions) {
    const p = new DefaultLayerTextureProvider({ fps: FPS });
    const l0 = makeTextLayer(kind, 5);
    l0.itemId = `gpu-text-${kind}`;
    l0.props = { text: `显卡变换-${kind}`, fontSize: 64, color: '#ffffff', entrance: kind, exit: kind, entranceFrames: 12, exitFrames: 12, durationInFrames: 150 };
    const lHoldA = { ...l0, localFrame: 50, quantizedLocalFrame: 50 };
    const lHoldB = { ...l0, localFrame: 80, quantizedLocalFrame: 80 };
    const lExit = { ...l0, localFrame: 144, quantizedLocalFrame: 144 };

    const sEnt = await p.getLayerSurface(l0, hdW, hdH);
    const sHold1 = await p.getLayerSurface(lHoldA, hdW, hdH);
    const sHold2 = await p.getLayerSurface(lHoldB, hdW, hdH);
    const sExit = await p.getLayerSurface(lExit, hdW, hdH);

    assert(sHold1 === sHold2, `${kind}: hold frames should share exact surface instance`);
    assert(sEnt !== sHold1 && sExit !== sHold1, `${kind}: entrance/exit should wrap with per-frame motion`);
    assert(sEnt.volatile !== true && sExit.volatile !== true, `${kind}: offloaded motion should not be volatile`);
    assert(sEnt.data === sHold1.data && sExit.data === sHold1.data, `${kind}: entrance/hold/exit should share single CPU-rasterized pixel buffer`);
    assert(Boolean(sEnt.motion) && Boolean(sExit.motion), `${kind}: entrance/exit should attach surface.motion`);

    for (const [label, checkLayer, surf] of [
      ['entrance', l0, sEnt],
      ['exit', lExit, sExit],
    ] as const) {
      const refC = createSurfaceCanvas(hdW, hdH);
      renderTextLayerToContext(refC.ctx, checkLayer, hdW, hdH, FPS);
      const placed = placeSurfaceIntoFloatBuffer(surf, hdW, hdH, 'contain', 1);
      const refPlaced = placeSurfaceIntoFloatBuffer(refC.toRgbaSurface(), hdW, hdH, 'contain', 1);
      const m = computePixelParityMetrics(toRgbaBytes(placed.data), toRgbaBytes(refPlaced.data), hdW, hdH);
      assert(m.meanPerChannelDelta <= 1.5, `${kind} ${label} GPU offload parity MAE=${m.meanPerChannelDelta}`);
    }
  }

  console.log('PASS: verify-layer-animation-hold.regression succeeded.');
}

main().catch((err) => {
  console.error('verify-layer-animation-hold.regression FAILED:', err);
  process.exit(1);
});
