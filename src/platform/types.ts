export type PlatformKind = 'win32' | 'darwin' | 'linux';

export interface WindowChromeConfig {
  titleBarStyle: 'default' | 'hidden' | 'hiddenInset';
  frame: boolean;
  backgroundColor: string;
  trafficLightPosition?: { x: number; y: number };
}

export type HwDecodeMethod =
  | 'd3d11va'
  | 'dxva2'
  | 'd3d12va'
  | 'videotoolbox'
  | 'vaapi'
  | 'cuda'
  | 'qsv'
  | 'vulkan'
  | 'none';

export type HwEncodeCodec =
  | 'h264_amf'
  | 'hevc_amf'
  | 'h264_nvenc'
  | 'hevc_nvenc'
  | 'h264_qsv'
  | 'hevc_qsv'
  | 'h264_mf'
  | 'hevc_mf'
  | 'h264_videotoolbox'
  | 'hevc_videotoolbox'
  | 'h264_vaapi'
  | 'hevc_vaapi'
  | 'libx264'
  | 'libx265';

export type HwAudioEncodeCodec = 'aac_at' | 'aac_mf' | 'aac';

export interface HwEncodeProbeResult {
  h264: HwEncodeCodec;
  hevc: HwEncodeCodec;
  available: HwEncodeCodec[];
  audio: HwAudioEncodeCodec;
}

export interface HwPolicy {
  platform: PlatformKind;
  ffmpegPath: string;
  ffprobePath: string;
  hwDecode: HwDecodeMethod[];
  hwEncodeH264: HwEncodeCodec;
  hwEncodeHevc: HwEncodeCodec;
  availableEncoders: HwEncodeCodec[];
  audioEncoder: HwAudioEncodeCodec;
  probedAt: string;
}

export interface PlatformAdapter {
  readonly platform: PlatformKind;
  getWindowChrome(): WindowChromeConfig;
  findFfmpeg(): Promise<string>;
  findFfprobe(): Promise<string>;
  probeHwDecode(ffmpegPath: string): Promise<HwDecodeMethod[]>;
  probeHwEncode(ffmpegPath: string): Promise<HwEncodeProbeResult>;
  getFontSearchDirs(): string[];
  getDataDir(): string;
  normalizePath(input: string): string;
}
