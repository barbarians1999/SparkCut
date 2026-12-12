import type {
  FramePlan,
  LayerTextureProvider,
  UnifiedCompositor,
} from '../src/core/contracts';
import type { ProjectDoc } from '../src/core/types';
import type { PlanFrameOptions } from '../src/renderer/planFrame';

export interface NodeCpuFallbackRunner {
  planFrame: (
    project: ProjectDoc,
    timelineId: string,
    frame: number,
    options?: PlanFrameOptions,
  ) => FramePlan;
  createCompositor: (reason: string) => UnifiedCompositor;
  createTextureProvider: (fps: number) => LayerTextureProvider;
}

export function createNodeCpuFallbackRunner(): NodeCpuFallbackRunner;
