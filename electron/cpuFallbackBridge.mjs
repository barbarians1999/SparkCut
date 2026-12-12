import { DefaultLayerTextureProvider } from '../src/layers/LayerTextureProvider.ts';
import { CpuFallbackCompositor } from '../src/renderer/CpuFallbackCompositor.ts';
import { planFrame } from '../src/renderer/planFrame.ts';

export function createNodeCpuFallbackRunner() {
  return {
    planFrame: (project, timelineId, frame, options) => planFrame(project, timelineId, frame, options),
    createCompositor: (reason) => new CpuFallbackCompositor(reason),
    createTextureProvider: (fps) => new DefaultLayerTextureProvider({ fps }),
  };
}
