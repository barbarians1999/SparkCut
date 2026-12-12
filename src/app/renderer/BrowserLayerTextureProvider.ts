import type {
  LayerTextureProvider,
  PlannedCaptionOverlay,
  PlannedLayer,
  PlannedWatermark,
  RgbaSurface,
} from '../../core/contracts';
import { DefaultLayerTextureProvider } from '../../layers/LayerTextureProvider';

function isLocalFilesystemPath(src: string): boolean {
  if (!src) return false;
  if (src.startsWith('data:') || src.startsWith('http://') || src.startsWith('https://') || src.startsWith('blob:')) {
    return false;
  }
  return /^[A-Za-z]:[\\/]/.test(src) || src.startsWith('/') || src.startsWith('\\\\');
}

export class BrowserLayerTextureProvider implements LayerTextureProvider {
  private readonly inner: DefaultLayerTextureProvider;
  private baseUrl: string;
  private token: string;

  constructor(fps: number, baseUrl: string, token: string) {
    this.inner = new DefaultLayerTextureProvider({ fps });
    this.baseUrl = baseUrl.replace(/\/+$/, '');
    this.token = token;
  }

  setFps(fps: number): void {
    this.inner.setFps(fps);
  }

  updateEndpoint(baseUrl: string, token: string): void {
    this.baseUrl = baseUrl.replace(/\/+$/, '');
    this.token = token;
  }

  clearCache(): void {
    this.inner.clearCache();
  }

  getLayerSurface(
    layer: PlannedLayer | PlannedCaptionOverlay | PlannedWatermark,
    width: number,
    height: number,
  ): Promise<RgbaSurface> | RgbaSurface {
    if ('itemId' in layer && this.baseUrl) {
      let nextLayer = layer;
      if (layer.kind === 'svg' && layer.src && isLocalFilesystemPath(layer.src)) {
        const proxiedUrl = `${this.baseUrl}/api/local-file?token=${encodeURIComponent(this.token)}&path=${encodeURIComponent(layer.src)}`;
        nextLayer = { ...nextLayer, src: proxiedUrl };
      }
      const rawMapSrc =
        typeof layer.props?.mapImageSrc === 'string' ? layer.props.mapImageSrc.trim() : '';
      if (rawMapSrc && isLocalFilesystemPath(rawMapSrc)) {
        const proxiedMapUrl = `${this.baseUrl}/api/local-file?token=${encodeURIComponent(this.token)}&path=${encodeURIComponent(rawMapSrc)}`;
        nextLayer = {
          ...nextLayer,
          props: { ...(nextLayer.props ?? {}), mapImageSrc: proxiedMapUrl },
        };
      }
      return this.inner.getLayerSurface(nextLayer, width, height);
    }
    return this.inner.getLayerSurface(layer, width, height);
  }
}
