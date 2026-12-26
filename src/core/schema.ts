import { z } from 'zod';
import {
  CURRENT_SCHEMA_VERSION,
  type CaptionsData,
  type ProjectDoc,
  type TimelineDoc,
  type TimelineItem,
  type TrackKind,
  type TransitionItem,
  type Watermark,
} from './types';

const nonNegInt = z.number().int().min(0);
const posInt = z.number().int().min(1);
const finiteNum = z.number().finite();

export const TranscriptWordSchema = z.object({
  id: z.string().optional(),
  text: z.string(),
  start: finiteNum.min(0),
  end: finiteNum.min(0),
  speaker: z.string().nullable().optional(),
  deleted: z.boolean().optional(),
});

export const TranscriptVariantSchema = z.object({
  id: z.string().min(1),
  lang: z.string(),
  kind: z.enum(['translation', 'corrected']),
  label: z.string(),
  words: z.array(
    z.object({
      i: nonNegInt,
      text: z.string(),
    }),
  ),
});

export const SourceClockMetadataSchema = z.object({
  frameCount: nonNegInt,
  frameRate: z.object({
    numerator: posInt,
    denominator: posInt,
  }),
  dropFrame: z.boolean(),
});

export const MediaAssetKindSchema = z.enum([
  'video',
  'image',
  'audio',
  'motion-graphic',
  'gif',
  'svg',
  'document',
  'file',
]);

export const MediaAssetSchema = z.object({
  id: z.string().min(1),
  name: z.string(),
  sourceFilename: z.string().optional(),
  originalFilePath: z.string().optional(),
  kind: MediaAssetKindSchema,
  src: z.string(),
  durationInFrames: nonNegInt,
  fps: finiteNum.positive().optional(),
  hasAudio: z.boolean().optional(),
  sourceRevision: z.string().optional(),
  sourceContentHash: z.string().optional(),
  sourceSize: finiteNum.min(0).optional(),
  sourceModifiedAt: finiteNum.optional(),
  sourceTimecode: SourceClockMetadataSchema.optional(),
  captureClock: SourceClockMetadataSchema.optional(),
  width: posInt.optional(),
  height: posInt.optional(),
  code: z.string().optional(),
  props: z.record(z.unknown()).optional(),
  folderId: z.string().optional(),
  favorite: z.boolean().optional(),
  transcript: z.array(TranscriptWordSchema).optional(),
  transcriptGenerationId: z.string().optional(),
  transcriptStale: z.boolean().optional(),
  transcriptSourceRevision: z.string().optional(),
  transcribeStatus: z.enum(['running', 'done', 'failed']).optional(),
  transcribeError: z.string().optional(),
});

export const MediaFolderSchema = z.object({
  id: z.string().min(1),
  name: z.string(),
  parentId: z.string().optional(),
});

export const NamedEasingSchema = z.enum([
  'linear',
  'easeIn',
  'easeOut',
  'easeInOut',
  'cubicOut',
  'cubicIn',
  'expoOut',
  'quartInOut',
  'springOut',
]);

export const CubicBezierTupleSchema = z
  .tuple([
    finiteNum.min(0).max(1),
    finiteNum,
    finiteNum.min(0).max(1),
    finiteNum,
  ]);

export const KeyframeEasingSchema = z.union([NamedEasingSchema, CubicBezierTupleSchema]);

export const KeyframeSchema = z.object({
  frame: nonNegInt,
  value: finiteNum,
  easing: KeyframeEasingSchema.optional(),
});

export const KeyframePropSchema = z.enum([
  'x',
  'y',
  'scale',
  'scaleX',
  'scaleY',
  'rotation',
  'opacity',
  'borderRadius',
  'perspective',
  'rotateX',
  'rotateY',
  'skewX',
  'skewY',
  'brightness',
  'contrast',
  'saturate',
  'blur',
  'maskX',
  'maskY',
  'maskWidth',
  'maskHeight',
  'maskFeather',
  'volume',
]);

export const ItemKeyframesSchema = z
  .record(KeyframePropSchema, z.array(KeyframeSchema))
  .optional();

export const ClipFiltersSchema = z.object({
  brightness: finiteNum.min(0).max(2).optional(),
  contrast: finiteNum.min(0).max(2).optional(),
  saturate: finiteNum.min(0).max(2).optional(),
  blur: finiteNum.min(0).max(30).optional(),
});

export const ZoomShapeSchema = z.enum([
  'hold',
  'punch',
  'slow-push',
  'instant',
  'zoom-out',
  'ease-in',
  'bounce',
  'snap',
  'pulse',
  'whip-in',
]);

export const ZoomEffectSchema = z.object({
  magnification: finiteNum.min(0.05).max(16).optional(),
  focalPointX: finiteNum.min(0).max(1).optional(),
  focalPointY: finiteNum.min(0).max(1).optional(),
  shape: ZoomShapeSchema.optional(),
  easeInFrames: nonNegInt.optional(),
  easeOutFrames: nonNegInt.optional(),
  reframeCurve: z
    .object({
      version: z.literal(1),
      timebase: z.literal('effect-frame'),
      coordinateSpace: z.literal('composition-normalized'),
      keyframes: z.array(
        z.object({
          frame: nonNegInt,
          focalPointX: finiteNum.min(0).max(1),
          focalPointY: finiteNum.min(0).max(1),
          magnification: finiteNum.min(0.05).max(16),
        }),
      ),
    })
    .optional(),
  envelope: z.array(finiteNum).optional(),
  label: z.string().optional(),
});

export const FlexCropSchema = z.object({
  left: finiteNum.min(0).max(1).optional(),
  top: finiteNum.min(0).max(1).optional(),
  right: finiteNum.min(0).max(1).optional(),
  bottom: finiteNum.min(0).max(1).optional(),
});

export const ClipMaskSchema = z.object({
  type: z.enum(['rectangle', 'ellipse', 'circle', 'polygon', 'image']),
  x: finiteNum.min(0).max(1),
  y: finiteNum.min(0).max(1),
  width: finiteNum.min(0.001).max(1),
  height: finiteNum.min(0.001).max(1),
  feather: finiteNum.min(0).max(0.5).optional(),
  cornerRadius: finiteNum.min(0).max(0.5).optional(),
  points: z.array(z.tuple([finiteNum.min(0).max(1), finiteNum.min(0).max(1)])).min(3).max(16).optional(),
  invert: z.boolean().optional(),
  maskSrc: z.string().optional(),
  maskAssetId: z.string().optional(),
  maskChannel: z.enum(['luminance', 'alpha']).optional(),
});

export const ClipBlendModeSchema = z.enum([
  'normal',
  'multiply',
  'screen',
  'overlay',
  'soft-light',
  'hard-light',
  'darken',
  'lighten',
  'color-dodge',
  'color-burn',
  'difference',
  'luminosity',
]);

export const ClipTransformSchema = z.object({
  scale: finiteNum.min(0).max(10).optional(),
  scaleX: finiteNum.min(0).max(10).optional(),
  scaleY: finiteNum.min(0).max(10).optional(),
  x: finiteNum.min(-400).max(400).optional(),
  y: finiteNum.min(-400).max(400).optional(),
  rotation: finiteNum.min(-3600).max(3600).optional(),
  perspective: finiteNum.min(200).max(4000).optional(),
  rotateX: finiteNum.min(-75).max(75).optional(),
  rotateY: finiteNum.min(-75).max(75).optional(),
  skewX: finiteNum.min(-45).max(45).optional(),
  skewY: finiteNum.min(-45).max(45).optional(),
  opacity: finiteNum.min(0).max(1).optional(),
  borderRadius: finiteNum.min(0).max(1000).optional(),
  crop: FlexCropSchema.optional(),
  blendMode: ClipBlendModeSchema.optional(),
  parentId: z.string().optional(),
  parallax: finiteNum.min(0).max(3).optional(),
});

export const ClipEffectSchema = z.object({
  id: z.string().min(1),
  assetId: z.string().min(1),
  overrides: z.record(z.union([finiteNum, z.array(finiteNum)])).optional(),
  mosaicTrack: z
    .object({
      sourceIdentity: z.string(),
      sourceWidth: posInt,
      sourceHeight: posInt,
      points: z.array(
        z.object({
          sourceFrame: nonNegInt,
          x: finiteNum,
          y: finiteNum,
        }),
      ),
    })
    .optional(),
});

export const CompositionMosaicSchema = z.object({
  shape: z.enum(['rectangle', 'ellipse']),
  centerX: finiteNum.min(0).max(1),
  centerY: finiteNum.min(0).max(1),
  width: finiteNum.min(0.01).max(1),
  height: finiteNum.min(0.01).max(1),
  strength: finiteNum.min(1).max(100),
  feather: finiteNum.min(0).max(100),
  opacity: finiteNum.min(0).max(1),
});

export const CaptionAnchorSchema = z.enum([
  'top',
  'center',
  'bottom',
  'top-left',
  'top-center',
  'top-right',
  'middle-left',
  'middle-center',
  'middle-right',
  'bottom-left',
  'bottom-center',
  'bottom-right',
]);

export const CaptionTemplateSchema = z.enum([
  'plain',
  'black-bar',
  'persona',
  'off-the-wall',
  'the-french-dispatch',
  'dogme',
  'boyz-n-the-hood',
  'bubble-pop',
  'submagic',
  'story',
  'bili',
  'luxe',
  'noir',
  'atelier',
  'product',
  'signal',
  'studio',
  'white-card',
  'bold-outline',
  'deyi-card',
  'tiktok',
  'netflix',
]);

export const CaptionMotionPresetSchema = z.enum([
  'none',
  'fade-up',
  'pop',
  'word-pop',
  'karaoke-pulse',
]);

export const CaptionStyleOverrideSchema = z
  .object({
    fontFamily: z.string().optional(),
    fontAssetId: z.string().nullable().optional(),
    fontSize: finiteNum.positive().optional(),
    fontWeight: finiteNum.min(100).max(900).optional(),
    fontStyle: z.enum(['normal', 'italic', 'oblique']).optional(),
    textAlign: z.enum(['left', 'center', 'right']).optional(),
    underline: z.boolean().optional(),
    strike: z.boolean().optional(),
    letterSpacing: finiteNum.optional(),
    lineHeight: finiteNum.positive().optional(),
    color: z.string().optional(),
    highlightColor: z.string().optional(),
    highlightBackground: z.string().optional(),
    strokeColor: z.string().optional(),
    strokeWidth: finiteNum.min(0).optional(),
    strokeOpacity: finiteNum.min(0).max(1).optional(),
    textShadow: z.string().optional(),
    textShadowSize: finiteNum.min(0).optional(),
    boxBorderColor: z.string().optional(),
    boxBorderWidth: finiteNum.min(0).optional(),
    boxBorderOpacity: finiteNum.min(0).max(1).optional(),
    boxBorderRadius: finiteNum.min(0).optional(),
    boxShadow: z.string().optional(),
    boxShadowSize: finiteNum.min(0).optional(),
    textTransform: z.enum(['none', 'uppercase']).optional(),
    displayMode: z.enum(['stacked', 'inline']).optional(),
    wordsPerPage: posInt.optional(),
    maxLines: posInt.optional(),
    wholeLine: z.boolean().optional(),
    background: z.string().optional(),
    backgroundOpacity: finiteNum.min(0).max(1).optional(),
  })
  .partial();

export const CaptionSourceEntrySchema = z.object({
  id: z.string().min(1),
  itemId: z.string().min(1),
  words: z.array(TranscriptWordSchema).optional(),
  trackOrder: nonNegInt.optional(),
  variant: z
    .object({
      variantKind: z.literal('translation'),
      languageCode: z.string(),
    })
    .optional(),
  label: z.string().optional(),
  visible: z.boolean().optional(),
  priority: finiteNum.optional(),
  slotId: z.string().optional(),
  anchor: CaptionAnchorSchema.optional(),
  offsetXRatio: finiteNum.optional(),
  offsetYRatio: finiteNum.optional(),
  scale: finiteNum.positive().optional(),
  rotation: finiteNum.optional(),
  opacity: finiteNum.min(0).max(1).optional(),
  widthRatio: finiteNum.positive().optional(),
  heightRatio: finiteNum.positive().optional(),
  style: CaptionStyleOverrideSchema.optional(),
  displayCueEdits: z
    .array(
      z.object({
        id: z.string().min(1),
        coveredWordRefs: z.array(z.string()),
        parts: z.array(
          z.object({
            id: z.string().min(1),
            text: z.string(),
            sourceSpans: z.array(
              z.object({
                wordRef: z.string(),
                startMs: finiteNum,
                endMs: finiteNum,
                sourceText: z.string(),
                timingOffsetMs: finiteNum.optional(),
              }),
            ),
          }),
        ),
      }),
    )
    .optional(),
});

export const CaptionLayoutPolicySchema = z.union([
  z.object({
    mode: z.literal('single-lane'),
    maxVisibleSources: posInt.optional(),
  }),
  z.object({
    mode: z.literal('auto-stack'),
    maxVisibleSources: posInt.optional(),
  }),
  z.object({
    mode: z.literal('manual-slots'),
    slots: z.array(
      z.object({
        id: z.string().min(1),
        anchor: CaptionAnchorSchema,
        offsetXRatio: finiteNum.optional(),
        offsetYRatio: finiteNum.optional(),
        widthRatio: finiteNum.positive().optional(),
        heightRatio: finiteNum.positive().optional(),
      }),
    ),
  }),
]);

export const CaptionsDataSchema = z.object({
  enabled: z.boolean(),
  template: CaptionTemplateSchema,
  pacing: z.enum(['word', 'phrase']),
  motionPreset: CaptionMotionPresetSchema.optional(),
  sourceItemId: z.string().nullable().optional(),
  sources: z.array(z.string()).optional(),
  sourceMode: z.enum(['item', 'timeline']).optional(),
  words: z.array(TranscriptWordSchema).optional(),
  offsetFrames: nonNegInt.optional(),
  bilingual: z.boolean().optional(),
  translationLang: z.string().optional(),
  translation: z
    .array(
      z.object({
        start: finiteNum.min(0),
        end: finiteNum.min(0),
        text: z.string(),
      }),
    )
    .optional(),
  translationFingerprint: z.string().optional(),
  captionVariantId: z.string().optional(),
  wordOverrides: z
    .record(
      z.string(),
      z.object({
        wordRef: z.string().optional(),
        hidden: z.boolean().optional(),
        text: z.string().optional(),
        forceBreak: z.boolean().optional(),
        timingOffsetMs: finiteNum.optional(),
      }),
    )
    .optional(),
  styleOverride: CaptionStyleOverrideSchema.optional(),
  cueFonts: z
    .record(
      z.string(),
      z.object({
        fontFamily: z.string().optional(),
        fontAssetId: z.string().nullable().optional(),
      }),
    )
    .optional(),
  layout: z
    .object({
      anchor: CaptionAnchorSchema.optional(),
      offsetXRatio: finiteNum.optional(),
      offsetYRatio: finiteNum.optional(),
      widthRatio: finiteNum.positive().optional(),
      scale: finiteNum.positive().optional(),
      scaleX: finiteNum.positive().optional(),
      scaleY: finiteNum.positive().optional(),
      rotation: finiteNum.optional(),
      opacity: finiteNum.min(0).max(1).optional(),
    })
    .optional(),
  sourceEntries: z.array(CaptionSourceEntrySchema).optional(),
  layoutPolicy: CaptionLayoutPolicySchema.nullable().optional(),
  perSource: z
    .record(
      z.string(),
      z.object({
        maxLines: posInt.optional(),
      }),
    )
    .optional(),
});

export const TimelineItemKindSchema = z.enum([
  'video',
  'image',
  'gif',
  'svg',
  'solid',
  'text',
  'shape',
  'motion-graphic',
  'captions',
  'audio',
  'mosaic',
  'camera',
  'sequence',
]);

export const TimelineItemSchema = z
  .object({
    id: z.string().min(1),
    mainClipId: z.string().optional(),
    track: z.string().min(1),
    startFrame: nonNegInt,
    durationInFrames: posInt,
    name: z.string(),
    kind: TimelineItemKindSchema,
    templateId: z.string().optional(),
    code: z.string().optional(),
    props: z.record(z.unknown()).optional(),
    width: posInt.optional(),
    height: posInt.optional(),
    src: z.string().optional(),
    sourceFilename: z.string().optional(),
    originalFilePath: z.string().optional(),
    sourceAssetId: z.string().optional(),
    sourceRevision: z.string().optional(),
    sourceContentHash: z.string().optional(),
    timelineId: z.string().optional(),
    frameOffset: nonNegInt.optional(),
    sourceDurationInFrames: posInt.optional(),
    disabled: z.boolean().optional(),
    pictureDisabled: z.boolean().optional(),
    multicamGroupId: z.string().optional(),
    multicamAngleId: z.string().optional(),
    volume: finiteNum.min(0).max(2).optional(),
    duckByTrack: z.string().optional(),
    duckDb: finiteNum.min(-60).max(0).optional(),
    duckAttackMs: finiteNum.min(10).max(2000).optional(),
    duckReleaseMs: finiteNum.min(20).max(4000).optional(),
    audioDetached: z.boolean().optional(),
    srcInFrame: nonNegInt.optional(),
    fadeInFrames: nonNegInt.optional(),
    fadeOutFrames: nonNegInt.optional(),
    audioFadeInFrames: nonNegInt.optional(),
    audioFadeOutFrames: nonNegInt.optional(),
    transform: ClipTransformSchema.optional(),
    posterizeFps: posInt.max(30).optional(),
    keyframes: ItemKeyframesSchema,
    filters: ClipFiltersSchema.optional(),
    mask: ClipMaskSchema.optional(),
    mosaic: CompositionMosaicSchema.optional(),
    backgroundFill: z.boolean().optional(),
    backgroundFillMode: z.enum(['blur', 'solid']).optional(),
    backgroundFillColor: z.string().optional(),
    backgroundFillStrength: finiteNum.min(0).max(100).optional(),
    zoom: ZoomEffectSchema.optional(),
    effects: z.array(ClipEffectSchema).optional(),
    playbackRate: finiteNum.min(0.05).max(16).optional(),
    transcript: z.array(TranscriptWordSchema).optional(),
    transcriptGenerationId: z.string().optional(),
    transcriptStale: z.boolean().optional(),
    variants: z.array(TranscriptVariantSchema).optional(),
    denoisedSrc: z.string().nullable().optional(),
    denoiseStrength: finiteNum.min(0).max(100).nullable().optional(),
  })
  .superRefine((item, ctx) => {
    if (item.kind === 'sequence' && !item.timelineId) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['timelineId'],
        message: 'sequence item requires timelineId',
      });
    }
  });

export const TransitionTypeSchema = z.enum([
  'cross-dissolve',
  'dip-to-black',
  'soft-wipe',
  'whip-pan',
  'flash',
  'luma-blend',
  'ink-bleed',
  'archival-line-wipe',
  'page-curl',
  'rack-focus',
  'organic-dissolve',
  'impact-shake',
  'anticipation-zoom',
  'clean-line-wipe',
  'circle-wipe',
  'radial-blur',
  'glitch-cut',
  'dip-to-color',
  'mosaic-reveal',
  'blinds-reveal',
  'split-slide',
  'audio-cross-fade',
  'custom-shader',
]);

export const TransitionItemSchema = z.object({
  id: z.string().min(1),
  type: TransitionTypeSchema,
  durationInFrames: posInt,
  outgoingItemId: z.string().min(1),
  incomingItemId: z.string().min(1),
  trackId: z.string().min(1),
  enabled: z.boolean().optional(),
  direction: z.enum(['left', 'right', 'up', 'down']).optional(),
  originX: finiteNum.min(0).max(1).optional(),
  originY: finiteNum.min(0).max(1).optional(),
  lineColor: z.string().optional(),
  lineWidthPx: finiteNum.min(1).max(20).optional(),
  customFrag: z.string().optional(),
  customUniforms: z.record(finiteNum).optional(),
  customLabel: z.string().optional(),
});

export const TrackConfigSchema = z.object({
  kind: z.enum(['video', 'audio', 'caption']).optional(),
  visualRole: z.enum(['text', 'effect']).optional(),
  name: z.string().optional(),
  captions: CaptionsDataSchema.nullable().optional(),
  hidden: z.boolean().optional(),
  muted: z.boolean().optional(),
  soloed: z.boolean().optional(),
  locked: z.boolean().optional(),
  collapsed: z.boolean().optional(),
  heightPx: finiteNum.positive().optional(),
  isMain: z.boolean().optional(),
  role: z.enum(['anchor', 'follower']).optional(),
  audioRouting: z
    .object({
      duckDepthDb: finiteNum.min(-60).max(0).optional(),
      gainDb: finiteNum.min(-60).max(12).optional(),
      duckByTrack: z.string().optional(),
      duckAttackMs: finiteNum.min(10).max(2000).optional(),
      duckReleaseMs: finiteNum.min(20).max(4000).optional(),
    })
    .optional(),
});

export const MarkerSchema = z.object({
  id: z.string().min(1),
  scope: z.enum(['project', 'item']),
  itemId: z.string().optional(),
  fromFrame: nonNegInt,
  durationFrames: nonNegInt,
  note: z.string(),
  color: z.enum(['blue', 'cyan', 'fuchsia', 'green', 'pink', 'purple', 'red', 'yellow']),
});

export const WatermarkSchema = z.object({
  enabled: z.boolean(),
  text: z.string(),
  position: z.enum(['tl', 'tr', 'bl', 'br']),
  opacity: finiteNum.min(0).max(1),
  fontSize: posInt.optional(),
  color: z.string().optional(),
});

export const SerializableFxDefSchema = z.object({
  id: z.string().min(1),
  name: z.string(),
  desc: z.string(),
  frag: z.string(),
  props: z.array(
    z.union([
      z.object({
        key: z.string().min(1),
        label: z.string(),
        kind: z.literal('number').optional(),
        default: finiteNum,
        min: finiteNum,
        max: finiteNum,
        step: finiteNum.optional(),
        uniform: z.string().optional(),
      }),
      z.object({
        key: z.string().min(1),
        label: z.string(),
        kind: z.literal('color'),
        default: z.array(finiteNum).length(3),
        uniform: z.string().optional(),
      }),
    ]),
  ),
  passes: z.array(z.string()).optional(),
  cube: z.string().optional(),
});

export const DesignStyleSchema = z.object({
  colors: z.array(z.object({ role: z.string(), value: z.string() })),
  fonts: z.array(z.object({ family: z.string(), role: z.string() })),
  styleGuide: z.string().optional(),
});

export const TimelineDocSchema = z.object({
  id: z.string().min(1),
  name: z.string(),
  order: nonNegInt,
  hidden: z.boolean().optional(),
  fps: posInt.max(240),
  width: posInt.max(7680),
  height: posInt.max(4320),
  fit: z.enum(['contain', 'cover']).optional(),
  compositingOrder: z.literal('tracks').optional(),
  trackOrder: z.array(z.string().min(1)),
  tracks: z.record(z.string(), TrackConfigSchema),
  items: z.record(z.string(), TimelineItemSchema),
  itemOrderByTrack: z.record(z.string(), z.array(z.string())),
  transitions: z.record(z.string(), TransitionItemSchema),
  captions: CaptionsDataSchema.nullable().optional(),
  markers: z.array(MarkerSchema),
  watermark: WatermarkSchema,
  interaction: z
    .object({
      mainTrackId: z.string().optional(),
      magnet: z.boolean().optional(),
      mainTrackMagnet: z.boolean().optional(),
      linkage: z.boolean().optional(),
      snapping: z.boolean().optional(),
      previewAxis: z.boolean().optional(),
      dragCollisionMode: z.enum(['forbid', 'overwrite', 'ripple']).optional(),
      linkedKinds: z.array(z.enum(['text', 'video', 'image', 'audio', 'other'])).optional(),
      defaultImportTracks: z
        .object({
          video: z.string().optional(),
          audio: z.string().optional(),
          caption: z.string().optional(),
        })
        .optional(),
      selectedTrackId: z.string().optional(),
    })
    .optional(),
  linkGroups: z
    .array(
      z.object({
        id: z.string().min(1),
        itemIds: z.array(z.string()),
        anchorItemId: z.string(),
        mode: z.enum(['linked', 'sync-lock', 'group']),
      }),
    )
    .optional(),
  foldGroups: z
    .array(
      z.object({
        id: z.string().min(1),
        track: z.string(),
        itemIds: z.array(z.string()),
        collapsed: z.boolean(),
        label: z.string().optional(),
        sourceTranscript: z.array(TranscriptWordSchema).optional(),
        transcriptGenerationId: z.string().optional(),
        sourceVariants: z.array(TranscriptVariantSchema).optional(),
        sourceSpan: z
          .object({
            srcStartFrame: nonNegInt,
            srcEndFrame: nonNegInt,
          })
          .optional(),
      }),
    )
    .optional(),
  multicamGroups: z.array(z.any()).optional(),
  captionsHidden: z.boolean().optional(),
  selectedId: z.string().nullable().optional(),
  selectedIds: z.array(z.string()).optional(),
});

export const ProjectDocSchema = z
  .object({
    schemaVersion: z.literal(CURRENT_SCHEMA_VERSION),
    id: z.string().min(1),
    name: z.string().min(1),
    createdAt: z.string(),
    updatedAt: z.string(),
    revision: nonNegInt,
    activeTimelineId: z.string().min(1),
    media: z.record(z.string(), MediaAssetSchema),
    mediaFolders: z.record(z.string(), MediaFolderSchema),
    timelines: z.record(z.string(), TimelineDocSchema),
    designStyle: DesignStyleSchema.optional(),
    customShaders: z.record(z.string(), SerializableFxDefSchema).optional(),
  })
  .superRefine((doc, ctx) => {
    if (!doc.timelines[doc.activeTimelineId]) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['activeTimelineId'],
        message: `activeTimelineId "${doc.activeTimelineId}" does not exist in timelines`,
      });
    }
  });

export const DEFAULT_WATERMARK: Watermark = {
  enabled: false,
  text: '',
  position: 'br',
  opacity: 0.7,
};

export const DEFAULT_CAPTIONS_DATA: CaptionsData = {
  enabled: false,
  template: 'black-bar',
  pacing: 'phrase',
  motionPreset: 'none',
};

export function createDefaultTimelineDoc(opts?: {
  id?: string;
  name?: string;
  order?: number;
  fps?: number;
  width?: number;
  height?: number;
}): TimelineDoc {
  const id = opts?.id ?? 'main';
  const trackOrder = ['C1', 'V2', 'V1', 'A1', 'A2'];
  return {
    id,
    name: opts?.name ?? '主时间轴',
    order: opts?.order ?? 0,
    fps: opts?.fps ?? 30,
    width: opts?.width ?? 1920,
    height: opts?.height ?? 1080,
    fit: 'contain',
    compositingOrder: 'tracks',
    trackOrder,
    tracks: {
      C1: { kind: 'caption', name: 'C1', captions: null },
      V2: { kind: 'video', name: 'V2' },
      V1: { kind: 'video', name: 'V1' },
      A1: { kind: 'audio', name: 'A1', role: 'anchor' },
      A2: { kind: 'audio', name: 'A2', role: 'follower' },
    },
    items: {},
    itemOrderByTrack: {
      C1: [],
      V2: [],
      V1: [],
      A1: [],
      A2: [],
    },
    transitions: {},
    captions: null,
    markers: [],
    watermark: { ...DEFAULT_WATERMARK },
    interaction: {
      mainTrackId: 'V1',
      snapping: true,
      mainTrackMagnet: false,
      magnet: false,
      linkage: true,
      previewAxis: false,
      dragCollisionMode: 'forbid',
    },
    selectedId: null,
    selectedIds: [],
  };
}

export function createEmptyProjectDoc(opts: {
  id: string;
  name: string;
  fps?: number;
  width?: number;
  height?: number;
  now?: string;
}): ProjectDoc {
  const now = opts.now ?? new Date().toISOString();
  const mainTimeline = createDefaultTimelineDoc({
    id: 'main',
    name: '主时间轴',
    order: 0,
    fps: opts.fps ?? 30,
    width: opts.width ?? 1920,
    height: opts.height ?? 1080,
  });
  return {
    schemaVersion: CURRENT_SCHEMA_VERSION,
    id: opts.id,
    name: opts.name,
    createdAt: now,
    updatedAt: now,
    revision: 0,
    activeTimelineId: mainTimeline.id,
    media: {},
    mediaFolders: {},
    timelines: {
      [mainTimeline.id]: mainTimeline,
    },
  };
}

export function parseProjectDoc(raw: unknown): ProjectDoc {
  return ProjectDocSchema.parse(raw) as ProjectDoc;
}

export function safeParseProjectDoc(
  raw: unknown,
): { success: true; data: ProjectDoc } | { success: false; error: z.ZodError } {
  const res = ProjectDocSchema.safeParse(raw);
  if (res.success) return { success: true, data: res.data as ProjectDoc };
  return { success: false, error: res.error };
}

export function timelineTrackIds(timeline: Pick<TimelineDoc, 'trackOrder' | 'tracks' | 'items'>): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const id of timeline.trackOrder) {
    if (!seen.has(id)) {
      seen.add(id);
      out.push(id);
    }
  }
  for (const id of Object.keys(timeline.tracks)) {
    if (!seen.has(id)) {
      seen.add(id);
      out.push(id);
    }
  }
  for (const item of Object.values(timeline.items)) {
    if (!seen.has(item.track)) {
      seen.add(item.track);
      out.push(item.track);
    }
  }
  return out;
}

export function trackKindOf(
  timeline: Pick<TimelineDoc, 'tracks'>,
  trackId: string,
): TrackKind {
  const explicit = timeline.tracks[trackId]?.kind;
  if (explicit) return explicit;
  const prefix = trackId.trim().toUpperCase()[0];
  if (prefix === 'A') return 'audio';
  if (prefix === 'C') return 'caption';
  return 'video';
}

export function isTrackKindCompatibleWithItemKind(
  trackKind: TrackKind,
  itemKind: string,
): boolean {
  if (trackKind === 'audio') return itemKind === 'audio';
  if (trackKind === 'caption') return itemKind === 'captions';
  return itemKind !== 'audio' && itemKind !== 'captions';
}

export function timelineDurationFrames(timeline: Pick<TimelineDoc, 'items' | 'fps'>): number {
  let maxEnd = 0;
  for (const item of Object.values(timeline.items)) {
    const end = item.startFrame + item.durationInFrames;
    if (end > maxEnd) maxEnd = end;
  }
  return Math.max(maxEnd, timeline.fps);
}

export function isTransitionPairValid(
  timeline: Pick<TimelineDoc, 'items'>,
  tr: Pick<TransitionItem, 'outgoingItemId' | 'incomingItemId' | 'type'>,
): boolean {
  const outgoing = timeline.items[tr.outgoingItemId];
  const incoming = timeline.items[tr.incomingItemId];
  if (!outgoing || !incoming || outgoing.id === incoming.id) return false;
  if (outgoing.track !== incoming.track) return false;
  if (outgoing.startFrame >= incoming.startFrame) return false;
  const outEnd = outgoing.startFrame + outgoing.durationInFrames;
  if (Math.abs(outEnd - incoming.startFrame) > 2) return false;
  if (tr.type === 'audio-cross-fade') {
    return outgoing.kind === 'audio' && incoming.kind === 'audio';
  }
  return outgoing.kind !== 'audio' && incoming.kind !== 'audio';
}

/** Normalize text clip content into a concise single-line timeline clip name. */
export function formatTextClipName(text: unknown, fallback = '标题文字'): string {
  const normalized = String(text ?? '')
    .replace(/\s+/g, ' ')
    .trim();
  return (normalized || fallback).slice(0, 24);
}

/** Resolve the display name of a timeline clip; text clips track their live `props.text`. */
export function getClipDisplayName(
  item: Pick<TimelineItem, 'kind' | 'name' | 'props'>,
): string {
  if (item.kind === 'text') {
    const liveText = item.props?.text;
    if (typeof liveText === 'string') {
      const normalized = liveText.replace(/\s+/g, ' ').trim();
      if (normalized) return normalized.slice(0, 24);
    }
  }
  return item.name;
}

/** Rebuild itemOrderByTrack deterministically from items sorted by (startFrame, id) and prune orphaned transitions. */
export function normalizeTimelineDoc(timeline: TimelineDoc): TimelineDoc {
  const trackIds = timelineTrackIds(timeline);
  const byTrack: Record<string, TimelineItem[]> = {};
  for (const tid of trackIds) byTrack[tid] = [];
  for (const item of Object.values(timeline.items)) {
    if (!byTrack[item.track]) byTrack[item.track] = [];
    byTrack[item.track]!.push(item);
  }
  const itemOrderByTrack: Record<string, string[]> = {};
  for (const tid of trackIds) {
    const list = byTrack[tid] ?? [];
    list.sort((a, b) => a.startFrame - b.startFrame || a.id.localeCompare(b.id));
    itemOrderByTrack[tid] = list.map((it) => it.id);
  }
  const tracks = { ...timeline.tracks };
  for (const tid of trackIds) {
    if (!tracks[tid]) {
      tracks[tid] = { kind: trackKindOf(timeline, tid), name: tid };
    }
  }
  const validTransitions: TimelineDoc['transitions'] = {};
  for (const [trId, tr] of Object.entries(timeline.transitions ?? {})) {
    if (!tr || !isTransitionPairValid(timeline, tr)) continue;
    const outgoing = timeline.items[tr.outgoingItemId]!;
    validTransitions[trId] = tr.trackId === outgoing.track ? tr : { ...tr, trackId: outgoing.track };
  }
  return {
    ...timeline,
    trackOrder: trackIds,
    tracks,
    itemOrderByTrack,
    transitions: validTransitions,
  };
}
