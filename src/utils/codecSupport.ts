import type { MediaItem, PlaybackStreamMode } from '../types/media';

export interface BrowserCodecCapabilities {
  h264: boolean;
  hevc8: boolean;
  hevc10: boolean;
  vp9: boolean;
  av1: boolean;
  aac: boolean;
  mp3: boolean;
  opus: boolean;
  flac: boolean;
  ac3: boolean;
  eac3: boolean;
  nativeHls: boolean;
}

let cachedCaps: BrowserCodecCapabilities | null = null;

function canPlay(video: HTMLVideoElement, mime: string): boolean {
  try {
    const res = video.canPlayType(mime);
    return res === 'probably' || res === 'maybe';
  } catch {
    return false;
  }
}

export function getBrowserCodecCapabilities(): BrowserCodecCapabilities {
  if (cachedCaps) return cachedCaps;
  if (typeof document === 'undefined') {
    return {
      h264: true,
      hevc8: false,
      hevc10: false,
      vp9: true,
      av1: false,
      aac: true,
      mp3: true,
      opus: true,
      flac: true,
      ac3: false,
      eac3: false,
      nativeHls: false,
    };
  }

  const v = document.createElement('video');
  cachedCaps = {
    h264: canPlay(v, 'video/mp4; codecs="avc1.640028"'),
    hevc8:
      canPlay(v, 'video/mp4; codecs="hvc1.1.6.L93.B0"') ||
      canPlay(v, 'video/mp4; codecs="hev1.1.6.L93.B0"'),
    hevc10:
      canPlay(v, 'video/mp4; codecs="hvc1.2.4.L120.B0"') ||
      canPlay(v, 'video/mp4; codecs="hev1.2.4.L120.B0"'),
    vp9: canPlay(v, 'video/webm; codecs="vp9"'),
    av1: canPlay(v, 'video/mp4; codecs="av01.0.08M.08"'),
    aac: canPlay(v, 'audio/mp4; codecs="mp4a.40.2"'),
    mp3: canPlay(v, 'audio/mpeg'),
    opus: canPlay(v, 'audio/webm; codecs="opus"'),
    flac: canPlay(v, 'audio/flac'),
    ac3: canPlay(v, 'audio/mp4; codecs="ac-3"'),
    eac3: canPlay(v, 'audio/mp4; codecs="ec-3"'),
    nativeHls: canPlay(v, 'application/vnd.apple.mpegurl'),
  };
  return cachedCaps;
}

export interface StreamDecision {
  recommendedMode: Exclude<PlaybackStreamMode, 'auto'>;
  reason: string;
  needsTranscode: boolean;
}

const DIRECT_SAFE_CONTAINERS = new Set(['mp4', 'm4v', 'mov', 'webm']);
const UNSUPPORTED_AUDIO_CODECS = new Set([
  'dts',
  'dca',
  'truehd',
  'mlp',
  'pcm',
  'pcm_s16le',
  'pcm_s24le',
  'pcm_s32le',
  'pcm_bluray',
  'wmav2',
  'wmapro',
]);

/**
 * Inspects Jellyfin container, video codec, bit depth, and audio codec against
 * the current browser's real decoders so AC3/DTS/TrueHD/MKV/HEVC-10bit videos
 * never start muted or frozen on a cover image.
 */
export function analyzeCodecCompatibility(
  item: MediaItem,
  selectedAudioCodec?: string
): StreamDecision {
  if (item.origin !== 'jellyfin') {
    return {
      recommendedMode: 'direct',
      reason: 'Riproduzione locale nativa nel browser',
      needsTranscode: false,
    };
  }

  const caps = getBrowserCodecCapabilities();
  const container = (item.exif?.container || '').toLowerCase().split(',')[0].trim();
  const videoCodec = (item.exif?.videoCodec || '').toLowerCase();
  const audioCodec = (selectedAudioCodec || item.exif?.audioCodec || '').toLowerCase();
  const bitDepth = item.exif?.videoBitDepth || 8;

  // 1. Check container compatibility
  if (container && !DIRECT_SAFE_CONTAINERS.has(container)) {
    return {
      recommendedMode: item.videoHlsUrl ? 'hls' : 'transcode',
      reason: `Contenitore ${container.toUpperCase()} adattato automaticamente via HLS per piena compatibilità`,
      needsTranscode: true,
    };
  }

  // 2. Check audio codec compatibility (prevents silent video on AC3/EAC3/DTS/TrueHD!)
  if (audioCodec) {
    if (UNSUPPORTED_AUDIO_CODECS.has(audioCodec)) {
      return {
        recommendedMode: item.videoHlsUrl ? 'hls' : 'transcode',
        reason: `Audio ${audioCodec.toUpperCase()} convertito automaticamente in AAC per evitare video muti`,
        needsTranscode: true,
      };
    }
    if (audioCodec === 'ac3' && !caps.ac3) {
      return {
        recommendedMode: item.videoHlsUrl ? 'hls' : 'transcode',
        reason: 'Audio AC3 convertito automaticamente in AAC per questo browser',
        needsTranscode: true,
      };
    }
    if (audioCodec === 'eac3' && !caps.eac3) {
      return {
        recommendedMode: item.videoHlsUrl ? 'hls' : 'transcode',
        reason: 'Audio E-AC3 (Dolby Digital Plus) convertito automaticamente in AAC',
        needsTranscode: true,
      };
    }
    if (audioCodec === 'opus' && container !== 'webm' && !caps.opus) {
      return {
        recommendedMode: item.videoHlsUrl ? 'hls' : 'transcode',
        reason: 'Audio Opus adattato automaticamente via HLS',
        needsTranscode: true,
      };
    }
  }

  // 3. Check video codec & 10-bit profile compatibility
  if (videoCodec === 'hevc' || videoCodec === 'h265') {
    const supported = bitDepth >= 10 ? caps.hevc10 : caps.hevc8;
    if (!supported) {
      return {
        recommendedMode: item.videoHlsUrl ? 'hls' : 'transcode',
        reason: `Video HEVC ${bitDepth}-bit transcodificato automaticamente in H.264/AAC via HLS`,
        needsTranscode: true,
      };
    }
  } else if (videoCodec === 'av1' && !caps.av1) {
    return {
      recommendedMode: item.videoHlsUrl ? 'hls' : 'transcode',
      reason: 'Video AV1 adattato automaticamente in H.264 via HLS',
      needsTranscode: true,
    };
  } else if (videoCodec === 'vp9' && !caps.vp9) {
    return {
      recommendedMode: item.videoHlsUrl ? 'hls' : 'transcode',
      reason: 'Video VP9 adattato automaticamente in H.264 via HLS',
      needsTranscode: true,
    };
  } else if (
    videoCodec &&
    !['h264', 'avc', 'avc1', 'hevc', 'h265', 'vp9', 'vp8', 'av1'].includes(videoCodec)
  ) {
    return {
      recommendedMode: item.videoHlsUrl ? 'hls' : 'transcode',
      reason: `Codec video ${videoCodec.toUpperCase()} convertito automaticamente in H.264 via HLS`,
      needsTranscode: true,
    };
  }

  // 4. H.264 10-bit (Hi10P) is almost never hardware-decoded by browsers
  if ((videoCodec === 'h264' || videoCodec === 'avc') && bitDepth >= 10) {
    return {
      recommendedMode: item.videoHlsUrl ? 'hls' : 'transcode',
      reason: 'Video H.264 10-bit convertito automaticamente in H.264 8-bit via HLS',
      needsTranscode: true,
    };
  }

  return {
    recommendedMode: 'direct',
    reason: 'Formato audio e video compatibile nativamente (Direct Play a carico CPU zero)',
    needsTranscode: false,
  };
}
