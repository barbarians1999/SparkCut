import type { BundledAudioItem } from '../../types';

export type AudioCategory = 'all' | 'bgm' | 'whoosh' | 'ui' | 'impact' | 'ambient';

export interface BundledAudioEntry {
  id: string;
  name: string;
  labelZh: string;
  labelEn: string;
  category: Exclude<AudioCategory, 'all'>;
  assetUrl: string;
  filePath?: string;
}

export const FALLBACK_BUNDLED_AUDIO: readonly BundledAudioEntry[] = [
  // BGM tracks (assets/audio/)
  { id: 'library:sound:track-1', name: 'track-1', labelZh: '轻快纪录配乐 01', labelEn: 'Documentary BGM 01', category: 'bgm', assetUrl: '/assets/audio/track-1.mp3' },
  { id: 'library:sound:track-2', name: 'track-2', labelZh: '历史沉思配乐 02', labelEn: 'Reflective BGM 02', category: 'bgm', assetUrl: '/assets/audio/track-2.mp3' },
  { id: 'library:sound:track-3', name: 'track-3', labelZh: '叙事推进配乐 03', labelEn: 'Narrative Pulse BGM 03', category: 'bgm', assetUrl: '/assets/audio/track-3.mp3' },
  // Sound Effects (assets/sound-effects/)
  { id: 'library:sound:airy-short-whoosh', name: 'airy-short-whoosh', labelZh: '轻柔短风声甩入', labelEn: 'Airy Short Whoosh', category: 'whoosh', assetUrl: '/assets/sound-effects/airy-short-whoosh.mp3' },
  { id: 'library:sound:deep-short-whoosh', name: 'deep-short-whoosh', labelZh: '低沉短促转场声', labelEn: 'Deep Short Whoosh', category: 'whoosh', assetUrl: '/assets/sound-effects/deep-short-whoosh.mp3' },
  { id: 'library:sound:simple-whoosh', name: 'simple-whoosh', labelZh: '简洁擦过转场声', labelEn: 'Simple Whoosh', category: 'whoosh', assetUrl: '/assets/sound-effects/simple-whoosh.mp3' },
  { id: 'library:sound:soft-air-whoosh', name: 'soft-air-whoosh', labelZh: '柔和气流感转场', labelEn: 'Soft Air Whoosh', category: 'whoosh', assetUrl: '/assets/sound-effects/soft-air-whoosh.mp3' },
  { id: 'library:sound:record-scratch-rewind', name: 'record-scratch-rewind', labelZh: '唱片倒带划碟声', labelEn: 'Record Scratch Rewind', category: 'whoosh', assetUrl: '/assets/sound-effects/record-scratch-rewind.mp3' },
  { id: 'library:sound:record-scratch-stop', name: 'record-scratch-stop', labelZh: '唱片急停刹声', labelEn: 'Record Scratch Stop', category: 'whoosh', assetUrl: '/assets/sound-effects/record-scratch-stop.mp3' },
  { id: 'library:sound:clean-ding', name: 'clean-ding', labelZh: '清脆提示叮声', labelEn: 'Clean Ding', category: 'ui', assetUrl: '/assets/sound-effects/clean-ding.mp3' },
  { id: 'library:sound:crisp-ui-click', name: 'crisp-ui-click', labelZh: '清脆界面点击', labelEn: 'Crisp UI Click', category: 'ui', assetUrl: '/assets/sound-effects/crisp-ui-click.mp3' },
  { id: 'library:sound:mouse-click', name: 'mouse-click', labelZh: '鼠标清脆单击', labelEn: 'Mouse Click', category: 'ui', assetUrl: '/assets/sound-effects/mouse-click.mp3' },
  { id: 'library:sound:new-notification-ping', name: 'new-notification-ping', labelZh: '新消息提示音', labelEn: 'Notification Ping', category: 'ui', assetUrl: '/assets/sound-effects/new-notification-ping.mp3' },
  { id: 'library:sound:phone-notification-ping', name: 'phone-notification-ping', labelZh: '手机消息提示音', labelEn: 'Phone Notification', category: 'ui', assetUrl: '/assets/sound-effects/phone-notification-ping.mp3' },
  { id: 'library:sound:sent-message-ping', name: 'sent-message-ping', labelZh: '发送消息提示', labelEn: 'Sent Message Ping', category: 'ui', assetUrl: '/assets/sound-effects/sent-message-ping.mp3' },
  { id: 'library:sound:success-chime', name: 'success-chime', labelZh: '成功提示和弦', labelEn: 'Success Chime', category: 'ui', assetUrl: '/assets/sound-effects/success-chime.mp3' },
  { id: 'library:sound:synthetic-bubble-pop', name: 'synthetic-bubble-pop', labelZh: '气泡弹出声', labelEn: 'Bubble Pop', category: 'ui', assetUrl: '/assets/sound-effects/synthetic-bubble-pop.mp3' },
  { id: 'library:sound:tiny-bubble-pop', name: 'tiny-bubble-pop', labelZh: '小气泡轻弹声', labelEn: 'Tiny Bubble Pop', category: 'ui', assetUrl: '/assets/sound-effects/tiny-bubble-pop.mp3' },
  { id: 'library:sound:ui-pop-up-alert', name: 'ui-pop-up-alert', labelZh: '弹窗提示音', labelEn: 'Popup Alert', category: 'ui', assetUrl: '/assets/sound-effects/ui-pop-up-alert.mp3' },
  { id: 'library:sound:cash-register-success', name: 'cash-register-success', labelZh: '收银机叮咚声', labelEn: 'Cash Register', category: 'ui', assetUrl: '/assets/sound-effects/cash-register-success.mp3' },
  { id: 'library:sound:censor-beep', name: 'censor-beep', labelZh: '消音哔声', labelEn: 'Censor Beep', category: 'ui', assetUrl: '/assets/sound-effects/censor-beep.mp3' },
  { id: 'library:sound:deep-impact-hit', name: 'deep-impact-hit', labelZh: '重低音砸点冲击', labelEn: 'Deep Impact Hit', category: 'impact', assetUrl: '/assets/sound-effects/deep-impact-hit.mp3' },
  { id: 'library:sound:vine-boom-impact', name: 'vine-boom-impact', labelZh: '重鼓点强调冲击', labelEn: 'Boom Impact', category: 'impact', assetUrl: '/assets/sound-effects/vine-boom-impact.mp3' },
  { id: 'library:sound:dramatic-thunder-roll', name: 'dramatic-thunder-roll', labelZh: '戏剧雷鸣滚奏', labelEn: 'Dramatic Thunder Roll', category: 'impact', assetUrl: '/assets/sound-effects/dramatic-thunder-roll.mp3' },
  { id: 'library:sound:fast-suspense-riser', name: 'fast-suspense-riser', labelZh: '快速悬念拉升', labelEn: 'Fast Suspense Riser', category: 'impact', assetUrl: '/assets/sound-effects/fast-suspense-riser.mp3' },
  { id: 'library:sound:long-suspense-riser', name: 'long-suspense-riser', labelZh: '长悬念气氛推高', labelEn: 'Long Suspense Riser', category: 'impact', assetUrl: '/assets/sound-effects/long-suspense-riser.mp3' },
  { id: 'library:sound:sharp-bass-riser', name: 'sharp-bass-riser', labelZh: '低音上扬强调', labelEn: 'Sharp Bass Riser', category: 'impact', assetUrl: '/assets/sound-effects/sharp-bass-riser.mp3' },
  { id: 'library:sound:short-drum-roll-sting', name: 'short-drum-roll-sting', labelZh: '短鼓点收尾', labelEn: 'Short Drum Roll', category: 'impact', assetUrl: '/assets/sound-effects/short-drum-roll-sting.mp3' },
  { id: 'library:sound:anime-wow-reaction', name: 'anime-wow-reaction', labelZh: '惊叹反应音效', labelEn: 'Wow Reaction', category: 'impact', assetUrl: '/assets/sound-effects/anime-wow-reaction.mp3' },
  { id: 'library:sound:awkward-crow-flyby', name: 'awkward-crow-flyby', labelZh: '冷场乌鸦飞过', labelEn: 'Awkward Crow Flyby', category: 'impact', assetUrl: '/assets/sound-effects/awkward-crow-flyby.mp3' },
  { id: 'library:sound:sitcom-laugh-track', name: 'sitcom-laugh-track', labelZh: '情景喜剧笑声', labelEn: 'Laugh Track', category: 'impact', assetUrl: '/assets/sound-effects/sitcom-laugh-track.mp3' },
  { id: 'library:sound:camera-shutter', name: 'camera-shutter', labelZh: '相机快门定格', labelEn: 'Camera Shutter', category: 'ambient', assetUrl: '/assets/sound-effects/camera-shutter.mp3' },
  { id: 'library:sound:short-shutter-click', name: 'short-shutter-click', labelZh: '短促快门咔嚓', labelEn: 'Short Shutter Click', category: 'ambient', assetUrl: '/assets/sound-effects/short-shutter-click.mp3' },
  { id: 'library:sound:vintage-camera-shutter', name: 'vintage-camera-shutter', labelZh: '复古机械快门声', labelEn: 'Vintage Camera Shutter', category: 'ambient', assetUrl: '/assets/sound-effects/vintage-camera-shutter.mp3' },
  { id: 'library:sound:gear-turn-click', name: 'gear-turn-click', labelZh: '齿轮机械转动声', labelEn: 'Gear Turn Click', category: 'ambient', assetUrl: '/assets/sound-effects/gear-turn-click.mp3' },
  { id: 'library:sound:light-clock-tick', name: 'light-clock-tick', labelZh: '轻柔时钟走字声', labelEn: 'Clock Tick', category: 'ambient', assetUrl: '/assets/sound-effects/light-clock-tick.mp3' },
  { id: 'library:sound:keyboard-typing-loop', name: 'keyboard-typing-loop', labelZh: '键盘连续打字声', labelEn: 'Keyboard Typing Loop', category: 'ambient', assetUrl: '/assets/sound-effects/keyboard-typing-loop.mp3' },
  { id: 'library:sound:slow-dell-keyboard-typing', name: 'slow-dell-keyboard-typing', labelZh: '慢速薄膜键盘打字', labelEn: 'Slow Keyboard Typing', category: 'ambient', assetUrl: '/assets/sound-effects/slow-dell-keyboard-typing.mp3' },
  { id: 'library:sound:mechanical-clicking-loop', name: 'mechanical-clicking-loop', labelZh: '机械按键连续声', labelEn: 'Mechanical Clicking', category: 'ambient', assetUrl: '/assets/sound-effects/mechanical-clicking-loop.mp3' },
  { id: 'library:sound:glitchy-tv-signal', name: 'glitchy-tv-signal', labelZh: '电视信号雪花干扰', labelEn: 'Glitchy TV Signal', category: 'ambient', assetUrl: '/assets/sound-effects/glitchy-tv-signal.mp3' },
  { id: 'library:sound:tv-switch-off-noise', name: 'tv-switch-off-noise', labelZh: '老电视关机断电声', labelEn: 'TV Switch Off', category: 'ambient', assetUrl: '/assets/sound-effects/tv-switch-off-noise.mp3' },
  { id: 'library:sound:video-call-ringtone', name: 'video-call-ringtone', labelZh: '视频通话铃声', labelEn: 'Video Call Ringtone', category: 'ambient', assetUrl: '/assets/sound-effects/video-call-ringtone.mp3' },
];

export function mapBundledAudioList(list: readonly BundledAudioItem[]): BundledAudioEntry[] {
  const fallbackByName = new Map(FALLBACK_BUNDLED_AUDIO.map((b) => [b.name, b]));
  return list.map((item) => {
    const baseName = String(item.name ?? item.id ?? 'audio');
    const fb = fallbackByName.get(baseName);
    const cat: Exclude<AudioCategory, 'all'> =
      fb?.category ?? (item.category === 'bgm' || baseName.startsWith('track-') ? 'bgm' : 'ui');
    return {
      id: item.id || `library:sound:${baseName}`,
      name: baseName,
      labelZh: fb?.labelZh ?? baseName,
      labelEn: fb?.labelEn ?? baseName,
      category: cat,
      assetUrl:
        item.url ||
        (cat === 'bgm'
          ? `/assets/audio/${baseName}.mp3`
          : `/assets/sound-effects/${baseName}.mp3`),
      filePath: item.path,
    };
  });
}

export function filterBundledAudio(
  entries: readonly BundledAudioEntry[],
  audioCat: AudioCategory,
  query: string,
): BundledAudioEntry[] {
  const q = query.trim().toLowerCase();
  return entries.filter((entry) => {
    if (audioCat !== 'all' && entry.category !== audioCat) return false;
    if (!q) return true;
    return (
      entry.name.toLowerCase().includes(q) ||
      entry.labelZh.toLowerCase().includes(q) ||
      entry.labelEn.toLowerCase().includes(q)
    );
  });
}

export function buildBundledAudioAuditionUrl(
  entry: BundledAudioEntry,
  decodeBaseUrl?: string,
  decodeToken?: string,
): string {
  const base = decodeBaseUrl ? decodeBaseUrl.replace(/\/$/, '') : '';
  return entry.filePath && base
    ? `${base}/api/local-file?src=${encodeURIComponent(entry.filePath)}${decodeToken ? `&token=${encodeURIComponent(decodeToken)}` : ''}`
    : `${base}${entry.assetUrl}`;
}
