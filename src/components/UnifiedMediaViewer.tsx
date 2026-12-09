import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Hls from 'hls.js';
import {
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  Film,
  Heart,
  Images,
  Info,
  Loader2,
  Maximize2,
  Minimize2,
  Pause,
  Play,
  Repeat,
  RotateCcw,
  SlidersHorizontal,
  Volume2,
  VolumeX,
  X,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import { buildJellyfinVideoStreamUrls } from '../services/jellyfinApi';
import type {
  JellyfinSession,
  MediaItem,
  PlaybackStreamMode,
} from '../types/media';
import {
  analyzeCodecCompatibility,
  getBrowserCodecCapabilities,
} from '../utils/codecSupport';
import {
  formatDuration,
  formatItalianDate,
  formatResolutionLabel,
} from '../utils/formatters';
import {
  getMediaRemoteAction,
  isBackKeyEvent,
  moveSpatialFocus,
} from '../utils/tvNavigation';
import { DemoCinemaPlayer } from './DemoCinemaPlayer';

interface UnifiedMediaViewerProps {
  items: MediaItem[];
  currentIndex: number;
  session: JellyfinSession | null;
  autoAdvance: boolean;
  photoDurationSec: number;
  preferredStreamMode: PlaybackStreamMode;
  showFilmstrip: boolean;
  onChangeIndex: (nextIndex: number) => void;
  onClose: () => void;
  onToggleAutoAdvance: () => void;
  onChangePhotoDuration: (sec: number) => void;
  onChangePreferredStreamMode: (mode: PlaybackStreamMode) => void;
  onToggleFilmstrip: () => void;
  onToggleFavorite: (item: MediaItem) => void;
}

type ActiveEngine = 'direct' | 'hls' | 'transcode';

const SPEED_OPTIONS = [0.5, 1, 1.5, 2];
const PHOTO_DURATION_OPTIONS = [3, 5, 8];
const STREAM_MODE_OPTIONS: Array<{ id: PlaybackStreamMode; label: string }> = [
  { id: 'auto', label: 'Auto' },
  { id: 'direct', label: 'Direct' },
  { id: 'hls', label: 'HLS' },
  { id: 'transcode', label: 'MP4' },
];

export function UnifiedMediaViewer({
  items,
  currentIndex,
  session,
  autoAdvance,
  photoDurationSec,
  preferredStreamMode,
  showFilmstrip,
  onChangeIndex,
  onClose,
  onToggleAutoAdvance,
  onChangePhotoDuration,
  onChangePreferredStreamMode,
  onToggleFilmstrip,
  onToggleFavorite,
}: UnifiedMediaViewerProps) {
  const item = items[currentIndex];
  const containerRef = useRef<HTMLDivElement | null>(null);
  const stageRef = useRef<HTMLDivElement | null>(null);
  const topToolbarRef = useRef<HTMLDivElement | null>(null);
  const bottomDockRef = useRef<HTMLDivElement | null>(null);
  const playToggleBtnRef = useRef<HTMLButtonElement | null>(null);
  const scrubberRef = useRef<HTMLInputElement | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const hlsRef = useRef<Hls | null>(null);
  const filmstripRef = useRef<HTMLDivElement | null>(null);
  const resumeTimeRef = useRef<number>(0);
  const bottomPeekTimerRef = useRef<number | null>(null);
  const seekingUntilRef = useRef<number>(0);
  const pendingSeekRef = useRef<{ target: number; ts: number } | null>(null);
  const transcodeSeekTimerRef = useRef<number | null>(null);
  const seekBadgeTimerRef = useRef<number | null>(null);
  const seekVerifyTimerRef = useRef<number | null>(null);

  const [isPlaying, setIsPlaying] = useState(true);
  const [muted, setMuted] = useState(false);
  const [playbackRate, setPlaybackRate] = useState(1);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(item?.durationSec || 0);
  const [isBuffering, setIsBuffering] = useState(false);

  // Scoped strictly to item.id so previous item state never bleeds into Render #1 of next item
  const [fallbackState, setFallbackState] = useState<{
    itemId: string;
    engine: ActiveEngine;
    reason: string;
  } | null>(null);
  const [transcodeOffsetState, setTranscodeOffsetState] = useState<{
    itemId: string;
    offsetSec: number;
  } | null>(null);
  const [seekBadge, setSeekBadge] = useState<string | null>(null);
  const [audioOverrides, setAudioOverrides] = useState<Record<string, number>>({});
  const [videoError, setVideoError] = useState<string | null>(null);
  const [autoplayMutedNotice, setAutoplayMutedNotice] = useState(false);
  const [demoSeekRequest, setDemoSeekRequest] = useState<{
    time: number;
    seq: number;
  } | null>(null);

  // Live refs so async video events (MANIFEST_PARSED / canplay) never read stale closures
  const isPlayingRef = useRef(isPlaying);
  const mutedRef = useRef(muted);
  const playbackRateRef = useRef(playbackRate);
  isPlayingRef.current = isPlaying;
  mutedRef.current = muted;
  playbackRateRef.current = playbackRate;

  // Photo-specific state
  const [photoProgress, setPhotoProgress] = useState(0);
  const photoProgressRef = useRef(0);
  const [zoom, setZoom] = useState(1);
  const [imgLoaded, setImgLoaded] = useState(false);

  // Chrome & inspector state
  const [showInfo, setShowInfo] = useState(false);
  const [showStreamMenu, setShowStreamMenu] = useState(false);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [isPointerInBottomZone, setIsPointerInBottomZone] = useState(false);
  const [isScrubbing, setIsScrubbing] = useState(false);
  const [isBottomPeeking, setIsBottomPeeking] = useState(false);

  const bottomDockVisible =
    isPointerInBottomZone || showStreamMenu || isScrubbing || isBottomPeeking;

  const peekBottomDock = useCallback((durationMs = 2000) => {
    setIsBottomPeeking(true);
    if (bottomPeekTimerRef.current !== null) {
      window.clearTimeout(bottomPeekTimerRef.current);
    }
    bottomPeekTimerRef.current = window.setTimeout(() => {
      setIsBottomPeeking(false);
      bottomPeekTimerRef.current = null;
    }, durationMs);
  }, []);

  useEffect(() => {
    return () => {
      if (bottomPeekTimerRef.current !== null) {
        window.clearTimeout(bottomPeekTimerRef.current);
      }
      if (transcodeSeekTimerRef.current !== null) {
        window.clearTimeout(transcodeSeekTimerRef.current);
      }
      if (seekBadgeTimerRef.current !== null) {
        window.clearTimeout(seekBadgeTimerRef.current);
      }
      if (seekVerifyTimerRef.current !== null) {
        window.clearTimeout(seekVerifyTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    if (!isScrubbing) return;
    const stopScrubbing = () => setIsScrubbing(false);
    window.addEventListener('pointerup', stopScrubbing);
    window.addEventListener('pointercancel', stopScrubbing);
    return () => {
      window.removeEventListener('pointerup', stopScrubbing);
      window.removeEventListener('pointercancel', stopScrubbing);
    };
  }, [isScrubbing]);

  const handleStageMouseMove = useCallback(
    (e: React.MouseEvent<HTMLDivElement>) => {
      const rect = e.currentTarget.getBoundingClientRect();
      const distanceFromBottom = rect.bottom - e.clientY;
      const threshold = bottomDockVisible
        ? showFilmstrip
          ? 200
          : 124
        : 92;
      const inZone = distanceFromBottom >= 0 && distanceFromBottom <= threshold;
      setIsPointerInBottomZone((prev) => (prev === inZone ? prev : inZone));
    },
    [bottomDockVisible, showFilmstrip]
  );

  const handleStageMouseLeave = useCallback(() => {
    setIsPointerInBottomZone(false);
  }, []);

  // Touch swipe tracking
  const touchStartX = useRef<number | null>(null);

  const isVideo = item?.kind === 'video';
  const isDemoVideo = isVideo && item.origin === 'demo' && !item.videoDirectUrl;
  const isJellyfinVideo = isVideo && item.origin === 'jellyfin';

  const fallbackEngine =
    fallbackState && item && fallbackState.itemId === item.id
      ? fallbackState.engine
      : null;
  const fallbackReason =
    fallbackState && item && fallbackState.itemId === item.id
      ? fallbackState.reason
      : null;

  const selectedAudioIndex = item ? audioOverrides[item.id] : undefined;

  // Compute active audio track metadata (immediately accurate on Render #1!)
  const activeAudioTrack = useMemo(() => {
    if (!item?.audioTracks?.length) return undefined;
    if (typeof selectedAudioIndex === 'number') {
      return (
        item.audioTracks.find((t) => t.index === selectedAudioIndex) ||
        item.audioTracks[0]
      );
    }
    return item.audioTracks.find((t) => t.isDefault) || item.audioTracks[0];
  }, [item?.audioTracks, selectedAudioIndex]);

  // Proactive codec compatibility decision
  const codecDecision = useMemo(() => {
    if (!item || !isVideo) {
      return {
        recommendedMode: 'direct' as ActiveEngine,
        reason: '',
        needsTranscode: false,
      };
    }
    return analyzeCodecCompatibility(item, activeAudioTrack?.codec);
  }, [item, isVideo, activeAudioTrack?.codec]);

  // Determine the effective playback engine (Auto smart probe, manual override, or runtime fallback)
  const effectiveEngine: ActiveEngine = useMemo(() => {
    if (!isJellyfinVideo) return 'direct';
    if (fallbackEngine) return fallbackEngine;
    if (preferredStreamMode !== 'auto') return preferredStreamMode;
    // If user explicitly switched away from the default audio track, route via HLS
    if (
      typeof selectedAudioIndex === 'number' &&
      item?.audioTracks?.length &&
      selectedAudioIndex !==
        (item.audioTracks.find((t) => t.isDefault)?.index ??
          item.audioTracks[0].index)
    ) {
      return 'hls';
    }
    return codecDecision.recommendedMode;
  }, [
    isJellyfinVideo,
    fallbackEngine,
    preferredStreamMode,
    selectedAudioIndex,
    item?.audioTracks,
    codecDecision.recommendedMode,
  ]);

  const transcodeOffsetSec =
    effectiveEngine === 'transcode' &&
    transcodeOffsetState &&
    item &&
    transcodeOffsetState.itemId === item.id
      ? transcodeOffsetState.offsetSec
      : 0;

  // Build resolved stream URLs (only applies StartTimeTicks offset when in progressive transcode mode)
  const resolvedStreamUrls = useMemo(() => {
    if (!item || !isVideo || isDemoVideo) return null;
    if (isJellyfinVideo && session) {
      return buildJellyfinVideoStreamUrls(
        session,
        item.id,
        item.mediaSourceId,
        activeAudioTrack?.index,
        transcodeOffsetSec
      );
    }
    return {
      directUrl: item.videoDirectUrl || '',
      hlsUrl: item.videoHlsUrl || '',
      transcodeUrl: item.videoTranscodeUrl || '',
    };
  }, [
    item,
    isVideo,
    isDemoVideo,
    isJellyfinVideo,
    session,
    activeAudioTrack?.index,
    transcodeOffsetSec,
  ]);

  const activeStreamUrl = useMemo(() => {
    if (!resolvedStreamUrls) return undefined;
    if (effectiveEngine === 'hls' && resolvedStreamUrls.hlsUrl) {
      return resolvedStreamUrls.hlsUrl;
    }
    if (effectiveEngine === 'transcode' && resolvedStreamUrls.transcodeUrl) {
      return resolvedStreamUrls.transcodeUrl;
    }
    return resolvedStreamUrls.directUrl || resolvedStreamUrls.transcodeUrl;
  }, [resolvedStreamUrls, effectiveEngine]);

  const goNext = useCallback(() => {
    if (items.length <= 1) return;
    onChangeIndex((currentIndex + 1) % items.length);
  }, [currentIndex, items.length, onChangeIndex]);

  const goPrev = useCallback(() => {
    if (items.length <= 1) return;
    onChangeIndex((currentIndex - 1 + items.length) % items.length);
  }, [currentIndex, items.length, onChangeIndex]);

  // Helper that safely starts playback without mistaking AbortError for pause
  const safePlayVideo = useCallback((video: HTMLVideoElement) => {
    if (!isPlayingRef.current) return;
    video.playbackRate = playbackRateRef.current;
    video.muted = mutedRef.current;

    if (resumeTimeRef.current > 0.5 && video.readyState >= 1) {
      try {
        video.currentTime = resumeTimeRef.current;
      } catch {
        // ignore if not seekable yet
      }
      resumeTimeRef.current = 0;
    }

    const playPromise = video.play();
    if (playPromise !== undefined) {
      playPromise.catch((err: unknown) => {
        const name = err instanceof Error ? err.name : '';
        // AbortError happens transiently when a new load supersedes an earlier play(); never pause for it
        if (name === 'AbortError') return;
        if (name === 'NotAllowedError' && !video.muted) {
          video.muted = true;
          mutedRef.current = true;
          setMuted(true);
          setAutoplayMutedNotice(true);
          void video.play().catch((retryErr: unknown) => {
            const retryName = retryErr instanceof Error ? retryErr.name : '';
            if (retryName !== 'AbortError') {
              setIsPlaying(false);
            }
          });
        }
      });
    }
  }, []);

  // Reset per-item states cleanly when switching item
  useEffect(() => {
    resumeTimeRef.current = 0;
    pendingSeekRef.current = null;
    seekingUntilRef.current = 0;
    if (transcodeSeekTimerRef.current !== null) {
      window.clearTimeout(transcodeSeekTimerRef.current);
      transcodeSeekTimerRef.current = null;
    }
    if (seekVerifyTimerRef.current !== null) {
      window.clearTimeout(seekVerifyTimerRef.current);
      seekVerifyTimerRef.current = null;
    }
    setTranscodeOffsetState(null);
    setSeekBadge(null);
    setCurrentTime(0);
    setDuration(item?.durationSec || 0);
    setVideoError(null);
    setAutoplayMutedNotice(false);
    setPhotoProgress(0);
    photoProgressRef.current = 0;
    setZoom(1);
    setImgLoaded(false);
    isPlayingRef.current = true;
    setIsPlaying(true);
    setIsBuffering(Boolean(item?.kind === 'video' && item?.origin !== 'demo'));
    setShowStreamMenu(false);
  }, [item?.id, item?.durationSec, item?.kind, item?.origin]);

  // Reset runtime fallback whenever user manually picks a mode or audio track
  useEffect(() => {
    setFallbackState(null);
    setTranscodeOffsetState(null);
    setVideoError(null);
  }, [preferredStreamMode, selectedAudioIndex]);

  // Predictive Lookahead Preloader (preloads n+1, n+2, n-1 photos)
  useEffect(() => {
    if (!items.length) return;
    const candidateIndices = [
      (currentIndex + 1) % items.length,
      (currentIndex + 2) % items.length,
      (currentIndex - 1 + items.length) % items.length,
    ];
    const uniqueIndices = Array.from(new Set(candidateIndices)).filter(
      (idx) => idx !== currentIndex
    );
    const preloadedImages: HTMLImageElement[] = [];

    for (const idx of uniqueIndices) {
      const target = items[idx];
      if (!target) continue;
      const url = target.kind === 'photo' ? target.fullUrl : target.thumbnailUrl;
      if (url) {
        const img = new Image();
        img.decoding = 'async';
        img.src = url;
        preloadedImages.push(img);
      }
    }

    return () => {
      preloadedImages.length = 0;
    };
  }, [currentIndex, items]);

  // Keep active thumbnail centered in bottom filmstrip (including right after revealing)
  useEffect(() => {
    if (!showFilmstrip || !bottomDockVisible) return;
    const strip = filmstripRef.current;
    if (!strip) return;
    const activeEl = strip.querySelector<HTMLElement>(
      `[data-filmstrip-idx="${currentIndex}"]`
    );
    if (activeEl) {
      activeEl.scrollIntoView({
        behavior: 'smooth',
        inline: 'center',
        block: 'nearest',
      });
    }
  }, [currentIndex, showFilmstrip, bottomDockVisible]);

  // Runtime automatic fallback escalation: Direct -> HLS -> Transcode MP4
  const triggerPlaybackFallback = useCallback(
    (reason: string) => {
      if (!item || !isJellyfinVideo) {
        setIsBuffering(false);
        setVideoError(
          'Questo formato video locale non è supportato dai decoder nativi del browser.'
        );
        return;
      }

      if (effectiveEngine === 'direct' && resolvedStreamUrls?.hlsUrl) {
        resumeTimeRef.current = videoRef.current?.currentTime || 0;
        setFallbackState({ itemId: item.id, engine: 'hls', reason });
        setVideoError(null);
        return;
      }

      if (effectiveEngine !== 'transcode' && resolvedStreamUrls?.transcodeUrl) {
        const resumeSec = videoRef.current?.currentTime || 0;
        resumeTimeRef.current = 0;
        if (resumeSec > 1) {
          setTranscodeOffsetState({ itemId: item.id, offsetSec: Math.floor(resumeSec) });
        }
        setFallbackState({ itemId: item.id, engine: 'transcode', reason });
        setVideoError(null);
        return;
      }

      setIsBuffering(false);
      setVideoError(
        'Impossibile riprodurre questo video. Verifica che FFmpeg/transcodifica sia attiva sul server Jellyfin.'
      );
    },
    [item, isJellyfinVideo, effectiveEngine, resolvedStreamUrls]
  );

  // Attach HLS.js or direct/transcode source to the <video> element
  useEffect(() => {
    if (!isVideo || isDemoVideo || !activeStreamUrl) return;
    const video = videoRef.current;
    if (!video) return;

    setIsBuffering(true);

    if (hlsRef.current) {
      hlsRef.current.destroy();
      hlsRef.current = null;
    }

    const caps = getBrowserCodecCapabilities();

    if (effectiveEngine === 'hls') {
      if (Hls.isSupported()) {
        const hls = new Hls({
          enableWorker: true,
          lowLatencyMode: false,
          maxBufferLength: 30,
          backBufferLength: 20,
          startPosition: resumeTimeRef.current > 0.5 ? resumeTimeRef.current : -1,
        });
        hlsRef.current = hls;
        hls.loadSource(activeStreamUrl);
        hls.attachMedia(video);

        hls.on(Hls.Events.MANIFEST_PARSED, () => {
          resumeTimeRef.current = 0;
          safePlayVideo(video);
        });

        hls.on(Hls.Events.ERROR, (_evt, data) => {
          if (!data.fatal) return;
          if (data.type === Hls.ErrorTypes.MEDIA_ERROR) {
            hls.recoverMediaError();
            return;
          }
          hls.destroy();
          hlsRef.current = null;
          triggerPlaybackFallback(
            'Stream HLS non riuscito: passaggio automatico a transcode MP4'
          );
        });

        return () => {
          hls.destroy();
          hlsRef.current = null;
        };
      }

      if (caps.nativeHls) {
        video.src = activeStreamUrl;
        video.load();
        safePlayVideo(video);
        return;
      }

      triggerPlaybackFallback(
        'HLS non supportato dal browser: passaggio automatico a MP4'
      );
      return;
    }

    // Direct Play or Progressive Transcode MP4
    video.src = activeStreamUrl;
    video.load();
    safePlayVideo(video);

    return () => {
      if (hlsRef.current) {
        hlsRef.current.destroy();
        hlsRef.current = null;
      }
    };
  }, [
    item?.id,
    isVideo,
    isDemoVideo,
    activeStreamUrl,
    effectiveEngine,
    safePlayVideo,
    triggerPlaybackFallback,
  ]);

  // Sync play/pause, mute, and playbackRate without reloading the stream
  useEffect(() => {
    if (!isVideo || isDemoVideo) return;
    const video = videoRef.current;
    if (!video) return;

    video.playbackRate = playbackRate;
    video.muted = muted;

    if (isPlaying) {
      if (video.paused && video.readyState >= 1) {
        safePlayVideo(video);
      }
    } else if (!video.paused) {
      video.pause();
    }
  }, [isVideo, isDemoVideo, isPlaying, muted, playbackRate, safePlayVideo]);

  // Continuous photo auto-advance timer
  useEffect(() => {
    if (!item || isVideo || !autoAdvance || !isPlaying || zoom > 1 || showInfo) {
      return;
    }

    const totalMs = photoDurationSec * 1000;
    let startTimestamp: number | null = null;
    let rafId = 0;

    const tick = (ts: number) => {
      if (startTimestamp === null) {
        startTimestamp = ts - photoProgressRef.current * totalMs;
      }
      const elapsed = ts - startTimestamp;
      const ratio = Math.min(1, elapsed / totalMs);
      photoProgressRef.current = ratio;
      setPhotoProgress(ratio);

      if (ratio >= 1) {
        photoProgressRef.current = 0;
        goNext();
        return;
      }
      rafId = window.requestAnimationFrame(tick);
    };

    rafId = window.requestAnimationFrame(tick);
    return () => window.cancelAnimationFrame(rafId);
  }, [item, isVideo, autoAdvance, isPlaying, zoom, showInfo, photoDurationSec, goNext]);

  const showSeekBadge = useCallback((label: string) => {
    setSeekBadge(label);
    if (seekBadgeTimerRef.current !== null) {
      window.clearTimeout(seekBadgeTimerRef.current);
    }
    seekBadgeTimerRef.current = window.setTimeout(() => {
      setSeekBadge(null);
      seekBadgeTimerRef.current = null;
    }, 1100);
  }, []);

  const handleSeek = useCallback(
    (rawNextSec: number, fromRemote = false) => {
      if (!item) return;
      const effectiveDur =
        duration > 0
          ? duration
          : Number.isFinite(videoRef.current?.duration) &&
            (videoRef.current?.duration || 0) > 0
          ? videoRef.current!.duration
          : item.durationSec || 0;
      const maxTarget = effectiveDur > 1 ? effectiveDur - 0.5 : Math.max(0, effectiveDur);
      const nextSec = Math.max(0, Math.min(maxTarget || rawNextSec, rawNextSec));

      setCurrentTime(nextSec);
      seekingUntilRef.current = Date.now() + 750;
      if (fromRemote) {
        showSeekBadge(
          effectiveDur > 0
            ? `${formatDuration(nextSec)} / ${formatDuration(effectiveDur)}`
            : formatDuration(nextSec)
        );
      }

      if (isDemoVideo) {
        setDemoSeekRequest((prev) => ({ time: nextSec, seq: (prev?.seq || 0) + 1 }));
        return;
      }

      // Progressive Jellyfin MP4 transcode cannot byte-range seek locally; use StartTimeTicks
      if (isJellyfinVideo && effectiveEngine === 'transcode') {
        const targetInt = Math.floor(nextSec);
        if (transcodeSeekTimerRef.current !== null) {
          window.clearTimeout(transcodeSeekTimerRef.current);
        }
        setIsBuffering(true);
        transcodeSeekTimerRef.current = window.setTimeout(() => {
          transcodeSeekTimerRef.current = null;
          setTranscodeOffsetState({ itemId: item.id, offsetSec: targetInt });
        }, fromRemote ? 320 : 120);
        return;
      }

      const video = videoRef.current;
      if (!video) return;

      // If Direct Play container is not seekable on this TV/browser, transparently upgrade to seekable HLS
      if (
        isJellyfinVideo &&
        effectiveEngine === 'direct' &&
        nextSec >= 2 &&
        resolvedStreamUrls?.hlsUrl
      ) {
        const seekableEnd =
          video.seekable.length > 0
            ? video.seekable.end(video.seekable.length - 1)
            : 0;
        if (seekableEnd < 1) {
          resumeTimeRef.current = nextSec;
          setFallbackState({
            itemId: item.id,
            engine: 'hls',
            reason: 'Passaggio automatico a HLS per supportare lo scorrimento della barra video',
          });
          return;
        }
      }

      try {
        video.currentTime = nextSec;
      } catch {
        // Ignore transient invalid state while media initializes
      }

      // Verify Direct Play actually honored the seek; if server/WebView silently snapped back to 0:00, switch to HLS at nextSec
      if (
        isJellyfinVideo &&
        effectiveEngine === 'direct' &&
        nextSec >= 4 &&
        resolvedStreamUrls?.hlsUrl
      ) {
        if (seekVerifyTimerRef.current !== null) {
          window.clearTimeout(seekVerifyTimerRef.current);
        }
        const targetItemId = item.id;
        seekVerifyTimerRef.current = window.setTimeout(() => {
          seekVerifyTimerRef.current = null;
          const v = videoRef.current;
          if (!v) return;
          if (v.currentTime < 1.5) {
            resumeTimeRef.current = nextSec;
            setFallbackState({
              itemId: targetItemId,
              engine: 'hls',
              reason: 'Direct Play ha azzerato lo spostamento: passaggio automatico a HLS',
            });
          }
        }, 550);
      }
    },
    [
      item,
      duration,
      isDemoVideo,
      isJellyfinVideo,
      effectiveEngine,
      resolvedStreamUrls?.hlsUrl,
      showSeekBadge,
    ]
  );

  const stepSeekByDelta = useCallback(
    (deltaSec: number) => {
      const now = Date.now();
      const baseTime =
        pendingSeekRef.current && now - pendingSeekRef.current.ts < 1200
          ? pendingSeekRef.current.target
          : currentTime;
      const effectiveDur = duration || item?.durationSec || 0;
      const maxTarget = effectiveDur > 1 ? effectiveDur - 0.5 : Math.max(0, baseTime + deltaSec);
      const target = Math.max(0, Math.min(maxTarget, baseTime + deltaSec));
      pendingSeekRef.current = { target, ts: now };
      handleSeek(target, true);
    },
    [currentTime, duration, item?.durationSec, handleSeek]
  );

  // Keyboard & TV Remote shortcuts (Android TV + LG webOS)
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (
        e.target instanceof HTMLTextAreaElement ||
        e.target instanceof HTMLSelectElement ||
        (e.target instanceof HTMLInputElement && e.target.type !== 'range')
      ) {
        if (isBackKeyEvent(e) && e.target instanceof HTMLElement) {
          e.preventDefault();
          e.target.blur();
        }
        return;
      }

      const activeEl =
        document.activeElement instanceof HTMLElement ? document.activeElement : null;
      const inBottomDock = Boolean(activeEl && bottomDockRef.current?.contains(activeEl));
      const inTopToolbar = Boolean(activeEl && topToolbarRef.current?.contains(activeEl));
      const inRangeSlider =
        activeEl instanceof HTMLInputElement && activeEl.type === 'range';

      // Hardware TV remote media buttons (Play, Pause, Next, Prev, Stop)
      const mediaAction = getMediaRemoteAction(e);
      if (mediaAction) {
        e.preventDefault();
        if (mediaAction === 'playPause') setIsPlaying((prev) => !prev);
        else if (mediaAction === 'play') setIsPlaying(true);
        else if (mediaAction === 'pause') setIsPlaying(false);
        else if (mediaAction === 'next') goNext();
        else if (mediaAction === 'prev') goPrev();
        else if (mediaAction === 'stop') onClose();
        return;
      }

      // Back button (Escape / Backspace / Android Back / LG webOS 461)
      if (isBackKeyEvent(e)) {
        e.preventDefault();
        if (showStreamMenu) {
          setShowStreamMenu(false);
          return;
        }
        if (showInfo) {
          setShowInfo(false);
          return;
        }
        if (inBottomDock || isBottomPeeking) {
          setIsBottomPeeking(false);
          setIsPointerInBottomZone(false);
          activeEl?.blur();
          return;
        }
        if (inTopToolbar) {
          activeEl?.blur();
          return;
        }
        onClose();
        return;
      }

      // TV D-Pad Down: reveal bottom controls & navigate down inside bottom dock
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        if (inTopToolbar) {
          activeEl?.blur();
          return;
        }
        peekBottomDock(6500);
        if (!inBottomDock) {
          window.setTimeout(() => {
            if (isVideo && scrubberRef.current) {
              scrubberRef.current.focus({ preventScroll: true });
            } else {
              playToggleBtnRef.current?.focus({ preventScroll: true });
            }
          }, 40);
        } else if (bottomDockRef.current) {
          moveSpatialFocus('down', bottomDockRef.current);
        }
        return;
      }

      // TV D-Pad Up: move up inside bottom dock, hide dock back to stage, or jump to top toolbar
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        if (inBottomDock && bottomDockRef.current) {
          const movedUp = moveSpatialFocus('up', bottomDockRef.current);
          if (!movedUp) {
            setIsBottomPeeking(false);
            setIsPointerInBottomZone(false);
            activeEl?.blur();
          } else {
            peekBottomDock(6500);
          }
          return;
        }
        if (!inTopToolbar && topToolbarRef.current) {
          moveSpatialFocus('down', topToolbarRef.current);
        }
        return;
      }

      // Left / Right: scrub video cleanly on range bar, navigate focused TV bar, or switch Previous / Next item
      if (e.key === 'ArrowRight') {
        if (inRangeSlider) {
          e.preventDefault();
          peekBottomDock(6500);
          const stepSec = (duration || item?.durationSec || 0) > 60 ? 10 : 5;
          stepSeekByDelta(stepSec);
          return;
        }
        if (inBottomDock && bottomDockRef.current) {
          e.preventDefault();
          peekBottomDock(6500);
          moveSpatialFocus('right', bottomDockRef.current);
          return;
        }
        if (inTopToolbar && topToolbarRef.current) {
          e.preventDefault();
          moveSpatialFocus('right', topToolbarRef.current);
          return;
        }
        e.preventDefault();
        goNext();
      } else if (e.key === 'ArrowLeft') {
        if (inRangeSlider) {
          e.preventDefault();
          peekBottomDock(6500);
          const stepSec = (duration || item?.durationSec || 0) > 60 ? 10 : 5;
          stepSeekByDelta(-stepSec);
          return;
        }
        if (inBottomDock && bottomDockRef.current) {
          e.preventDefault();
          peekBottomDock(6500);
          moveSpatialFocus('left', bottomDockRef.current);
          return;
        }
        if (inTopToolbar && topToolbarRef.current) {
          e.preventDefault();
          moveSpatialFocus('left', topToolbarRef.current);
          return;
        }
        e.preventDefault();
        goPrev();
      } else if (e.key === 'Enter' && (inRangeSlider || (!inBottomDock && !inTopToolbar))) {
        // TV Remote OK/Center button toggles Play/Pause on stage or on scrubber
        e.preventDefault();
        setIsPlaying((prev) => !prev);
        peekBottomDock(2400);
      } else if (e.key === ' ') {
        e.preventDefault();
        setIsPlaying((prev) => !prev);
      } else if (e.key === 'm' || e.key === 'M') {
        e.preventDefault();
        setMuted((prev) => !prev);
        setAutoplayMutedNotice(false);
      } else if (e.key === 'i' || e.key === 'I') {
        e.preventDefault();
        setShowInfo((prev) => !prev);
      } else if (e.key === 'h' || e.key === 'H') {
        e.preventDefault();
        if (item) onToggleFavorite(item);
      } else if (e.key === 'f' || e.key === 'F') {
        e.preventDefault();
        void toggleFullscreen();
      } else if (e.key === 't' || e.key === 'T') {
        e.preventDefault();
        onToggleFilmstrip();
        peekBottomDock(2400);
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [
    goNext,
    goPrev,
    item,
    isVideo,
    duration,
    onClose,
    onToggleFavorite,
    onToggleFilmstrip,
    peekBottomDock,
    stepSeekByDelta,
    showInfo,
    showStreamMenu,
    isBottomPeeking,
  ]);

  useEffect(() => {
    const onFsChange = () => {
      setIsFullscreen(Boolean(document.fullscreenElement));
    };
    document.addEventListener('fullscreenchange', onFsChange);
    return () => document.removeEventListener('fullscreenchange', onFsChange);
  }, []);

  const toggleFullscreen = async () => {
    try {
      if (!document.fullscreenElement && containerRef.current) {
        await containerRef.current.requestFullscreen();
      } else if (document.fullscreenElement) {
        await document.exitFullscreen();
      }
    } catch {
      // Fullscreen may be restricted inside iframes
    }
  };

  const handleVideoEnded = useCallback(() => {
    if (autoAdvance && items.length > 1) {
      goNext();
    } else {
      setIsPlaying(false);
    }
  }, [autoAdvance, goNext, items.length]);

  const cyclePlaybackRate = () => {
    const idx = SPEED_OPTIONS.indexOf(playbackRate);
    setPlaybackRate(SPEED_OPTIONS[(idx + 1) % SPEED_OPTIONS.length]);
  };

  const cyclePhotoDuration = () => {
    const idx = PHOTO_DURATION_OPTIONS.indexOf(photoDurationSec);
    onChangePhotoDuration(
      PHOTO_DURATION_OPTIONS[(idx + 1) % PHOTO_DURATION_OPTIONS.length]
    );
  };

  if (!item) return null;

  const nextItem =
    items.length > 1 ? items[(currentIndex + 1) % items.length] : null;
  const nextVideoPreloadUrl =
    nextItem &&
    nextItem.kind === 'video' &&
    nextItem.videoDirectUrl &&
    !analyzeCodecCompatibility(nextItem).needsTranscode
      ? nextItem.videoDirectUrl
      : null;

  const progressRatio = isVideo
    ? duration > 0
      ? Math.min(1, currentTime / duration)
      : 0
    : photoProgress;

  const engineLabel = isDemoVideo
    ? 'Demo Cinema 60fps'
    : effectiveEngine === 'hls'
    ? 'HLS Adattivo (H.264/AAC)'
    : effectiveEngine === 'transcode'
    ? 'Transcode MP4 (H.264/AAC)'
    : 'Direct Play originale';

  const engineShortLabel =
    effectiveEngine === 'hls'
      ? 'HLS'
      : effectiveEngine === 'transcode'
      ? 'MP4'
      : 'Direct';

  const engineExplanation =
    fallbackReason ||
    (preferredStreamMode !== 'auto'
      ? `Modalità impostata manualmente (${engineShortLabel})`
      : codecDecision.reason);

  return (
    <div
      ref={containerRef}
      role="dialog"
      aria-modal="true"
      aria-label={`Visualizzatore multimediale: ${item.title}`}
      className="fixed inset-0 z-50 flex flex-col bg-[#050507] text-zinc-100 select-none"
      onTouchStart={(e) => {
        touchStartX.current = e.touches[0]?.clientX ?? null;
      }}
      onTouchEnd={(e) => {
        if (touchStartX.current === null || zoom > 1) return;
        const endX = e.changedTouches[0]?.clientX ?? touchStartX.current;
        const delta = endX - touchStartX.current;
        if (delta < -50) goNext();
        if (delta > 50) goPrev();
        touchStartX.current = null;
      }}
    >
      {/* Top continuous progress hairline */}
      <div className="h-[2px] w-full bg-white/10">
        <div
          className="h-full bg-[#2563EB] transition-[width] duration-75 ease-linear"
          style={{ width: `${Math.round(progressRatio * 100)}%` }}
        />
      </div>

      {/* Top Viewer Toolbar */}
      <div
        ref={topToolbarRef}
        className="flex items-center justify-between gap-4 border-b border-white/[0.08] bg-[#09090B]/90 px-4 py-3 backdrop-blur-md sm:px-6"
      >
        <div className="min-w-0 flex-1">
          <h2 className="truncate font-display text-base font-semibold text-white">
            {item.title}
          </h2>
          <div className="mt-0.5 flex items-center gap-2 text-xs text-zinc-400">
            <span className="font-mono tabular-nums text-zinc-300">
              {currentIndex + 1} / {items.length}
            </span>
            <span aria-hidden="true">·</span>
            <span>
              {isVideo
                ? isJellyfinVideo
                  ? `Video · ${engineShortLabel}`
                  : 'Video in riproduzione'
                : 'Foto'}
            </span>
            {formatResolutionLabel(item.width, item.height) && (
              <>
                <span aria-hidden="true">·</span>
                <span className="font-mono tabular-nums">
                  {formatResolutionLabel(item.width, item.height)}
                </span>
              </>
            )}
            <span className="hidden sm:inline" aria-hidden="true">
              ·
            </span>
            <span className="hidden sm:inline truncate">
              {formatItalianDate(item.dateTaken)}
            </span>
          </div>
        </div>

        <div className="flex items-center gap-1.5 sm:gap-2 shrink-0">
          <button
            type="button"
            onClick={onToggleAutoAdvance}
            title="Avanzamento automatico tra foto e video"
            className={`inline-flex h-10 items-center gap-2 rounded-lg border px-3 text-xs font-medium transition-colors whitespace-nowrap shrink-0 ${
              autoAdvance
                ? 'border-[#2563EB] bg-[#2563EB]/20 text-white'
                : 'border-white/10 bg-[#141418] text-zinc-400 hover:text-zinc-100'
            }`}
          >
            <Repeat className="h-3.5 w-3.5" aria-hidden="true" />
            <span className="hidden sm:inline">
              {autoAdvance ? 'Sequenza attiva' : 'Sequenza off'}
            </span>
          </button>

          {autoAdvance && (
            <button
              type="button"
              onClick={cyclePhotoDuration}
              title="Durata di permanenza sulle foto"
              className="hidden h-10 items-center rounded-lg border border-white/10 bg-[#141418] px-2.5 font-mono text-xs tabular-nums text-zinc-300 transition-colors hover:border-white/25 hover:text-white md:inline-flex whitespace-nowrap shrink-0"
            >
              Foto {photoDurationSec}s
            </button>
          )}

          {!isVideo && (
            <div className="hidden items-center gap-1 sm:flex">
              <button
                type="button"
                onClick={() =>
                  setZoom((z) => (z >= 3 ? 1 : Number((z + 0.75).toFixed(2))))
                }
                aria-label="Ingrandisci foto"
                className="flex h-10 w-10 items-center justify-center rounded-lg text-zinc-300 transition-colors hover:bg-white/10 hover:text-white"
              >
                {zoom > 1 ? (
                  <ZoomOut className="h-4 w-4" aria-hidden="true" />
                ) : (
                  <ZoomIn className="h-4 w-4" aria-hidden="true" />
                )}
              </button>
            </div>
          )}

          <button
            type="button"
            onClick={() => onToggleFavorite(item)}
            aria-label={
              item.isFavorite ? 'Rimuovi dai preferiti' : 'Aggiungi ai preferiti'
            }
            className={`flex h-10 w-10 items-center justify-center rounded-lg transition-colors hover:bg-white/10 ${
              item.isFavorite ? 'text-rose-400' : 'text-zinc-300 hover:text-white'
            }`}
          >
            <Heart
              className={`h-4 w-4 ${item.isFavorite ? 'fill-current' : ''}`}
              aria-hidden="true"
            />
          </button>

          <button
            type="button"
            onClick={() => setShowInfo((prev) => !prev)}
            aria-label="Dettagli e metadati"
            className={`flex h-10 w-10 items-center justify-center rounded-lg transition-colors ${
              showInfo
                ? 'bg-white/15 text-white'
                : 'text-zinc-300 hover:bg-white/10 hover:text-white'
            }`}
          >
            <Info className="h-4 w-4" aria-hidden="true" />
          </button>

          <button
            type="button"
            onClick={() => void toggleFullscreen()}
            aria-label={isFullscreen ? 'Esci da schermo intero' : 'Schermo intero'}
            className="hidden h-10 w-10 items-center justify-center rounded-lg text-zinc-300 transition-colors hover:bg-white/10 hover:text-white sm:flex"
          >
            {isFullscreen ? (
              <Minimize2 className="h-4 w-4" aria-hidden="true" />
            ) : (
              <Maximize2 className="h-4 w-4" aria-hidden="true" />
            )}
          </button>

          <button
            type="button"
            onClick={onClose}
            aria-label="Chiudi visualizzatore (ESC)"
            className="flex h-10 w-10 items-center justify-center rounded-lg bg-white/10 text-zinc-100 transition-colors hover:bg-white/20"
          >
            <X className="h-5 w-5" aria-hidden="true" />
          </button>
        </div>
      </div>

      {/* Main Stage + Optional Inspector Drawer */}
      <div className="relative flex min-h-0 flex-1 overflow-hidden">
        <div
          ref={stageRef}
          onMouseMove={handleStageMouseMove}
          onMouseLeave={handleStageMouseLeave}
          onTouchEnd={(e) => {
            const touchY = e.changedTouches[0]?.clientY;
            const rect = e.currentTarget.getBoundingClientRect();
            if (typeof touchY === 'number' && rect.bottom - touchY <= 120) {
              peekBottomDock(3500);
            }
          }}
          className="relative flex flex-1 items-center justify-center overflow-hidden p-3 sm:p-5"
        >
          {items.length > 1 && (
            <button
              type="button"
              onClick={goPrev}
              aria-label="Elemento precedente"
              className="absolute left-3 top-1/2 z-20 flex h-11 w-11 -translate-y-1/2 items-center justify-center rounded-full bg-black/55 text-white backdrop-blur-sm ring-1 ring-white/15 transition-all hover:scale-105 hover:bg-black/80 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#2563EB]"
            >
              <ChevronLeft className="h-6 w-6" aria-hidden="true" />
            </button>
          )}

          {items.length > 1 && (
            <button
              type="button"
              onClick={goNext}
              aria-label="Elemento successivo"
              className="absolute right-3 top-1/2 z-20 flex h-11 w-11 -translate-y-1/2 items-center justify-center rounded-full bg-black/55 text-white backdrop-blur-sm ring-1 ring-white/15 transition-all hover:scale-105 hover:bg-black/80 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#2563EB]"
            >
              <ChevronRight className="h-6 w-6" aria-hidden="true" />
            </button>
          )}

          {isVideo ? (
            isDemoVideo ? (
              <DemoCinemaPlayer
                item={item}
                isPlaying={isPlaying}
                muted={muted}
                playbackRate={playbackRate}
                seekRequest={demoSeekRequest}
                onTimeUpdate={(t, dur) => {
                  if (Date.now() < seekingUntilRef.current) return;
                  setCurrentTime(t);
                  setDuration(dur);
                }}
                onEnded={handleVideoEnded}
                onTogglePlay={() => setIsPlaying((p) => !p)}
                expanded
              />
            ) : (
              <div className="relative flex max-h-full max-w-full items-center justify-center">
                {videoError ? (
                  <div className="max-w-md rounded-xl border border-white/10 bg-[#111114] p-6 text-center">
                    <Film className="mx-auto h-8 w-8 text-zinc-400" aria-hidden="true" />
                    <p className="mt-3 text-sm text-zinc-200">{videoError}</p>
                    <div className="mt-4 flex flex-wrap justify-center gap-2.5">
                      {isJellyfinVideo && (
                        <button
                          type="button"
                          onClick={() => {
                            setVideoError(null);
                            setFallbackState({
                              itemId: item.id,
                              engine: 'transcode',
                              reason: 'Transcode MP4 forzato manualmente',
                            });
                          }}
                          className="inline-flex items-center gap-1.5 rounded-lg bg-[#2563EB] px-4 py-2 text-xs font-medium text-white hover:bg-[#1D4ED8]"
                        >
                          <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
                          <span>Forza Transcode MP4</span>
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={goNext}
                        className="rounded-lg border border-white/15 px-4 py-2 text-xs font-medium text-zinc-200 hover:text-white"
                      >
                        Vai al successivo
                      </button>
                    </div>
                  </div>
                ) : (
                  <video
                    key={`${item.id}-${effectiveEngine}-${activeAudioTrack?.index ?? 'default'}-${transcodeOffsetSec}`}
                    ref={videoRef}
                    poster={item.thumbnailUrl || undefined}
                    playsInline
                    autoPlay
                    muted={muted}
                    onClick={() => setIsPlaying((p) => !p)}
                    onLoadedMetadata={(e) => {
                      const v = e.currentTarget;
                      if (Number.isFinite(v.duration) && v.duration > 0) {
                        const reportedTotal =
                          effectiveEngine === 'transcode'
                            ? Math.max(item.durationSec || 0, transcodeOffsetSec + v.duration)
                            : v.duration;
                        setDuration(reportedTotal);
                      }
                      // If Direct Play opened container without decoding video track (e.g. HEVC on Windows without extension), escalate automatically
                      if (
                        isJellyfinVideo &&
                        effectiveEngine === 'direct' &&
                        v.videoWidth === 0 &&
                        v.readyState >= 1
                      ) {
                        triggerPlaybackFallback(
                          'Traccia video non decodificata in Direct Play: passaggio automatico a HLS H.264'
                        );
                        return;
                      }
                      if (v.readyState >= 2) {
                        safePlayVideo(v);
                      }
                    }}
                    onCanPlay={(e) => {
                      setIsBuffering(false);
                      safePlayVideo(e.currentTarget);
                    }}
                    onPlaying={() => setIsBuffering(false)}
                    onWaiting={() => setIsBuffering(true)}
                    onTimeUpdate={(e) => {
                      if (Date.now() < seekingUntilRef.current) return;
                      const v = e.currentTarget;
                      const nextTime =
                        effectiveEngine === 'transcode'
                          ? transcodeOffsetSec + v.currentTime
                          : v.currentTime;
                      setCurrentTime(nextTime);
                      if (Number.isFinite(v.duration) && v.duration > 0) {
                        const reportedTotal =
                          effectiveEngine === 'transcode'
                            ? Math.max(item.durationSec || 0, transcodeOffsetSec + v.duration)
                            : v.duration;
                        setDuration(reportedTotal);
                      }
                    }}
                    onEnded={handleVideoEnded}
                    onError={() => {
                      if (effectiveEngine !== 'hls') {
                        triggerPlaybackFallback(
                          'Errore di decodifica diretta: passaggio automatico a flusso compatibile'
                        );
                      }
                    }}
                    className="max-h-[calc(100vh-104px)] max-w-[94vw] cursor-pointer rounded-lg bg-black object-contain shadow-2xl"
                  />
                )}

                {isBuffering && !videoError && (
                  <div className="pointer-events-none absolute inset-0 flex items-center justify-center">
                    <div className="inline-flex items-center gap-2 rounded-lg bg-black/70 px-3.5 py-2 text-xs font-medium text-zinc-100 backdrop-blur-sm ring-1 ring-white/15">
                      <Loader2 className="h-4 w-4 animate-spin text-[#2563EB]" aria-hidden="true" />
                      <span>Avvio video ({engineShortLabel})...</span>
                    </div>
                  </div>
                )}

                {autoplayMutedNotice && !videoError && (
                  <button
                    type="button"
                    onClick={() => {
                      setMuted(false);
                      setAutoplayMutedNotice(false);
                      if (videoRef.current) videoRef.current.muted = false;
                    }}
                    className="absolute right-4 top-4 inline-flex items-center gap-2 rounded-lg bg-black/75 px-3 py-2 text-xs font-medium text-white backdrop-blur-md ring-1 ring-white/20 hover:bg-black"
                  >
                    <VolumeX className="h-3.5 w-3.5" aria-hidden="true" />
                    <span>Attiva audio</span>
                  </button>
                )}
              </div>
            )
          ) : (
            <div
              onDoubleClick={() => setZoom((z) => (z > 1 ? 1 : 2))}
              className="relative flex max-h-full max-w-full items-center justify-center overflow-hidden"
            >
              <img
                key={item.id}
                src={item.fullUrl}
                alt={item.title}
                referrerPolicy="no-referrer"
                onLoad={() => setImgLoaded(true)}
                style={{ transform: `scale(${zoom})` }}
                className={`max-h-[calc(100vh-104px)] max-w-[94vw] rounded-lg object-contain shadow-2xl transition-all duration-200 ease-out ${
                  zoom > 1 ? 'cursor-zoom-out' : 'cursor-zoom-in'
                } ${imgLoaded ? 'opacity-100' : 'opacity-50'}`}
              />
            </div>
          )}

          {/* Hidden metadata pre-warmer for upcoming Direct Play video */}
          {nextVideoPreloadUrl && (
            <video
              key={`preload-${nextItem?.id}`}
              src={nextVideoPreloadUrl}
              preload="metadata"
              muted
              className="hidden"
              aria-hidden="true"
            />
          )}

          {/* Seek timecode overlay badge for TV remote seeking */}
          {seekBadge && isVideo && !videoError && (
            <div className="pointer-events-none absolute inset-x-0 top-6 z-20 flex justify-center">
              <div className="rounded-lg bg-black/80 px-4 py-2 font-mono text-sm font-medium tabular-nums text-white backdrop-blur-md ring-1 ring-white/20 shadow-xl">
                {seekBadge}
              </div>
            </div>
          )}

          {/* Auto-Hiding Bottom Transport Controls + Toggleable Mixed Filmstrip */}
          <div
            ref={bottomDockRef}
            onMouseEnter={() => setIsPointerInBottomZone(true)}
            className={`absolute inset-x-0 bottom-0 z-20 border-t border-white/[0.08] bg-gradient-to-t from-[#050507]/95 via-[#09090B]/92 to-[#09090B]/85 px-4 pb-3 pt-2.5 backdrop-blur-md transition-all duration-300 ease-out sm:px-6 ${
              bottomDockVisible
                ? 'translate-y-0 opacity-100 pointer-events-auto'
                : 'translate-y-full opacity-0 pointer-events-none'
            }`}
          >
            {/* Dedicated Full-Width Video Scrubber Row (clean TV D-Pad Left/Right seeking) */}
            {isVideo && (
              <div className="mx-auto mb-2.5 flex max-w-4xl items-center gap-3">
                <span className="w-11 shrink-0 font-mono text-xs tabular-nums text-zinc-300">
                  {formatDuration(currentTime)}
                </span>

                <div className="relative flex flex-1 items-center py-1">
                  <div className="pointer-events-none absolute inset-x-0 h-1.5 rounded-full bg-white/15">
                    <div
                      className="h-full rounded-full bg-[#2563EB]"
                      style={{
                        width: `${
                          duration > 0 ? Math.min(100, (currentTime / duration) * 100) : 0
                        }%`,
                      }}
                    />
                  </div>
                  <input
                    ref={scrubberRef}
                    type="range"
                    min={0}
                    max={Math.max(0.1, duration)}
                    step={0.5}
                    value={Math.min(currentTime, duration || 0)}
                    onPointerDown={() => setIsScrubbing(true)}
                    onChange={(e) => handleSeek(Number(e.target.value), false)}
                    aria-label="Posizione video (frecce sinistra/destra per spostarti)"
                    className="cinema-range relative z-10 w-full"
                  />
                </div>

                <span className="w-11 shrink-0 text-right font-mono text-xs tabular-nums text-zinc-400">
                  {formatDuration(duration)}
                </span>
              </div>
            )}

            <div
              className={`relative mx-auto flex max-w-4xl items-center gap-3 ${
                showFilmstrip ? 'mb-2.5' : 'mb-0'
              }`}
            >
              <button
                ref={playToggleBtnRef}
                type="button"
                onClick={() => setIsPlaying((p) => !p)}
                aria-label={isPlaying ? 'Pausa' : 'Riproduci'}
                className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-white text-[#09090B] transition-transform hover:scale-105"
              >
                {isPlaying ? (
                  <Pause className="h-4 w-4 fill-current" aria-hidden="true" />
                ) : (
                  <Play className="ml-0.5 h-4 w-4 fill-current" aria-hidden="true" />
                )}
              </button>

              {isVideo ? (
                <>
                  <div className="flex flex-1 items-center gap-2 text-xs text-zinc-400 min-w-0">
                    <span className="hidden sm:inline truncate text-zinc-400">
                      {isPlaying ? 'In riproduzione' : 'In pausa'}
                    </span>
                    {nextItem && (
                      <span className="hidden md:inline truncate text-zinc-500">
                        · Prossimo: {nextItem.kind === 'video' ? 'Video' : 'Foto'} —{' '}
                        {nextItem.title}
                      </span>
                    )}
                  </div>

                  {/* Quick Stream Mode & Audio Switcher Popover for Jellyfin videos */}
                  {isJellyfinVideo && (
                    <div className="relative shrink-0">
                      <button
                        type="button"
                        onClick={() => setShowStreamMenu((v) => !v)}
                        title="Seleziona modalità flusso (Auto / Direct / HLS / MP4) e traccia audio"
                        className={`inline-flex items-center gap-1.5 rounded-md border px-2.5 py-1 font-mono text-xs transition-colors whitespace-nowrap ${
                          showStreamMenu
                            ? 'border-[#2563EB] bg-[#2563EB]/20 text-white'
                            : 'border-white/10 text-zinc-300 hover:border-white/25 hover:text-white'
                        }`}
                      >
                        <SlidersHorizontal className="h-3.5 w-3.5" aria-hidden="true" />
                        <span>
                          {preferredStreamMode === 'auto'
                            ? `Auto (${engineShortLabel})`
                            : engineShortLabel}
                        </span>
                      </button>

                      {showStreamMenu && (
                        <div className="absolute bottom-11 right-0 z-30 w-64 rounded-xl border border-white/12 bg-[#141418] p-3.5 shadow-2xl">
                          <p className="text-[11px] font-medium text-zinc-400">
                            Motore di streaming
                          </p>
                          <div className="mt-2 grid grid-cols-2 gap-1.5">
                            {STREAM_MODE_OPTIONS.map((opt) => (
                              <button
                                key={opt.id}
                                type="button"
                                onClick={() => {
                                  resumeTimeRef.current =
                                    videoRef.current?.currentTime || 0;
                                  onChangePreferredStreamMode(opt.id);
                                  setShowStreamMenu(false);
                                }}
                                className={`rounded-md px-2.5 py-1.5 text-xs font-medium transition-colors ${
                                  preferredStreamMode === opt.id
                                    ? 'bg-[#2563EB] text-white'
                                    : 'bg-[#09090B] text-zinc-300 hover:text-white'
                                }`}
                              >
                                {opt.id === 'auto'
                                  ? 'Auto (Consigliato)'
                                  : opt.id === 'direct'
                                  ? 'Direct Play'
                                  : opt.id === 'hls'
                                  ? 'HLS Adattivo'
                                  : 'Transcode MP4'}
                              </button>
                            ))}
                          </div>

                          {item.audioTracks && item.audioTracks.length > 1 && (
                            <div className="mt-3 border-t border-white/[0.08] pt-3">
                              <label
                                htmlFor="jf-quick-audio"
                                className="block text-[11px] font-medium text-zinc-400"
                              >
                                Traccia audio
                              </label>
                              <select
                                id="jf-quick-audio"
                                value={activeAudioTrack?.index ?? ''}
                                onChange={(e) => {
                                  resumeTimeRef.current =
                                    videoRef.current?.currentTime || 0;
                                  const nextIdx = Number(e.target.value);
                                  setAudioOverrides((prev) => ({
                                    ...prev,
                                    [item.id]: nextIdx,
                                  }));
                                  setShowStreamMenu(false);
                                }}
                                className="mt-1.5 w-full rounded-lg border border-white/10 bg-[#09090B] px-2.5 py-1.5 text-xs text-zinc-100 focus:border-[#2563EB] focus:outline-none"
                              >
                                {item.audioTracks.map((track) => (
                                  <option key={track.index} value={track.index}>
                                    {track.title}
                                  </option>
                                ))}
                              </select>
                            </div>
                          )}

                          {engineExplanation && (
                            <p className="mt-2.5 text-[11px] leading-snug text-zinc-400">
                              {engineExplanation}
                            </p>
                          )}
                        </div>
                      )}
                    </div>
                  )}

                  <button
                    type="button"
                    onClick={cyclePlaybackRate}
                    title="Velocità di riproduzione"
                    className="rounded-md border border-white/10 px-2 py-1 font-mono text-xs tabular-nums text-zinc-300 transition-colors hover:border-white/25 hover:text-white shrink-0"
                  >
                    {playbackRate}x
                  </button>

                  <button
                    type="button"
                    onClick={() => {
                      setMuted((m) => !m);
                      setAutoplayMutedNotice(false);
                    }}
                    aria-label={muted ? 'Riattiva audio' : 'Disattiva audio'}
                    className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg text-zinc-300 transition-colors hover:bg-white/10 hover:text-white"
                  >
                    {muted ? (
                      <VolumeX className="h-4 w-4" aria-hidden="true" />
                    ) : (
                      <Volume2 className="h-4 w-4" aria-hidden="true" />
                    )}
                  </button>
                </>
              ) : (
                <div className="flex flex-1 items-center justify-between gap-4 text-xs text-zinc-400">
                  <span>
                    {autoAdvance
                      ? isPlaying
                        ? `Foto in vista · passaggio automatico al prossimo elemento tra ${Math.max(
                            1,
                            Math.ceil(photoDurationSec * (1 - photoProgress))
                          )}s`
                        : 'Sequenza in pausa · premi Spazio per riprendere'
                      : 'Navigazione manuale · usa le frecce ← / → per foto e video consecutivi'}
                  </span>
                  {nextItem && (
                    <span className="hidden sm:inline truncate text-zinc-500">
                      Prossimo: {nextItem.kind === 'video' ? 'Video' : 'Foto'} —{' '}
                      {nextItem.title}
                    </span>
                  )}
                </div>
              )}

              {/* Toggle Bottom Filmstrip Visibility */}
              <button
                type="button"
                onClick={onToggleFilmstrip}
                aria-expanded={showFilmstrip}
                aria-label={
                  showFilmstrip
                    ? 'Nascondi barra miniature (T)'
                    : 'Mostra barra miniature (T)'
                }
                title={
                  showFilmstrip
                    ? 'Nascondi barra miniature (T)'
                    : 'Mostra barra miniature (T)'
                }
                className={`inline-flex h-9 shrink-0 items-center gap-1.5 rounded-lg border px-2.5 text-xs font-medium transition-colors whitespace-nowrap ${
                  showFilmstrip
                    ? 'border-white/15 bg-white/10 text-white hover:bg-white/15'
                    : 'border-white/10 bg-[#141418] text-zinc-400 hover:border-white/25 hover:text-zinc-100'
                }`}
              >
                <Images className="h-3.5 w-3.5" aria-hidden="true" />
                <span className="hidden lg:inline">
                  {showFilmstrip ? 'Nascondi miniature' : 'Mostra miniature'}
                </span>
                {showFilmstrip ? (
                  <ChevronDown className="h-3.5 w-3.5" aria-hidden="true" />
                ) : (
                  <ChevronUp className="h-3.5 w-3.5" aria-hidden="true" />
                )}
              </button>
            </div>

            {/* Continuous Mixed Filmstrip */}
            {showFilmstrip && (
              <div
                ref={filmstripRef}
                className="mx-auto flex max-w-5xl items-center gap-2 overflow-x-auto pb-1 pt-0.5"
              >
                {items.map((entry, idx) => {
                  const active = idx === currentIndex;
                  return (
                    <button
                      key={entry.id}
                      type="button"
                      data-filmstrip-idx={idx}
                      onClick={() => onChangeIndex(idx)}
                      aria-label={`Vai a ${entry.title}`}
                      className={`relative h-12 w-16 shrink-0 overflow-hidden rounded-md transition-all duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#2563EB] ${
                        active
                          ? 'ring-2 ring-[#2563EB] opacity-100 scale-105'
                          : 'opacity-50 hover:opacity-90'
                      }`}
                    >
                      {entry.thumbnailUrl ? (
                        <img
                          src={entry.thumbnailUrl}
                          alt={entry.title}
                          loading="lazy"
                          referrerPolicy="no-referrer"
                          className="h-full w-full object-cover"
                        />
                      ) : (
                        <div className="flex h-full w-full items-center justify-center bg-[#18181B]">
                          <Film className="h-4 w-4 text-zinc-500" aria-hidden="true" />
                        </div>
                      )}
                      {entry.kind === 'video' && (
                        <span
                          aria-hidden="true"
                          className="absolute bottom-1 right-1 flex h-4 w-4 items-center justify-center rounded-full bg-black/75 text-white"
                        >
                          <Play className="ml-0.5 h-2.5 w-2.5 fill-current" />
                        </span>
                      )}
                    </button>
                  );
                })}
              </div>
            )}
          </div>
        </div>

        {/* Slide-out EXIF, Codec & Stream Diagnostics Inspector */}
        {showInfo && (
          <aside className="w-80 shrink-0 overflow-y-auto border-l border-white/[0.08] bg-[#0D0D10] p-5">
            <h3 className="font-display text-base font-semibold text-white">
              Informazioni file
            </h3>
            {item.description && (
              <p className="mt-2 text-xs leading-relaxed text-zinc-400">
                {item.description}
              </p>
            )}

            {/* Stream & Audio Selector Controls for Jellyfin Videos */}
            {isJellyfinVideo && (
              <div className="mt-4 space-y-3 rounded-xl border border-white/[0.08] bg-[#141418] p-3.5">
                <div>
                  <span className="block text-[11px] font-medium text-zinc-400">
                    Modalità riproduzione
                  </span>
                  <div className="mt-1.5 grid grid-cols-4 gap-1 rounded-lg bg-[#09090B] p-1">
                    {STREAM_MODE_OPTIONS.map((opt) => (
                      <button
                        key={opt.id}
                        type="button"
                        onClick={() => {
                          resumeTimeRef.current = videoRef.current?.currentTime || 0;
                          onChangePreferredStreamMode(opt.id);
                        }}
                        className={`rounded-md py-1.5 text-[11px] font-medium transition-colors ${
                          preferredStreamMode === opt.id
                            ? 'bg-[#2563EB] text-white'
                            : 'text-zinc-400 hover:text-zinc-100'
                        }`}
                      >
                        {opt.label}
                      </button>
                    ))}
                  </div>
                </div>

                {item.audioTracks && item.audioTracks.length > 1 && (
                  <div>
                    <label
                      htmlFor="jf-audio-track"
                      className="block text-[11px] font-medium text-zinc-400"
                    >
                      Traccia audio
                    </label>
                    <select
                      id="jf-audio-track"
                      value={activeAudioTrack?.index ?? ''}
                      onChange={(e) => {
                        resumeTimeRef.current = videoRef.current?.currentTime || 0;
                        const nextIdx = Number(e.target.value);
                        setAudioOverrides((prev) => ({ ...prev, [item.id]: nextIdx }));
                      }}
                      className="mt-1.5 w-full rounded-lg border border-white/10 bg-[#09090B] px-2.5 py-1.5 text-xs text-zinc-100 focus:border-[#2563EB] focus:outline-none"
                    >
                      {item.audioTracks.map((track) => (
                        <option key={track.index} value={track.index}>
                          {track.title}
                        </option>
                      ))}
                    </select>
                  </div>
                )}

                {engineExplanation && (
                  <p className="text-[11px] leading-relaxed text-zinc-400">
                    {engineExplanation}
                  </p>
                )}
              </div>
            )}

            <dl className="mt-5 space-y-3.5 text-xs">
              <div className="flex justify-between gap-4 border-b border-white/[0.06] pb-2.5">
                <dt className="text-zinc-500">Tipo</dt>
                <dd className="font-medium text-zinc-200">
                  {isVideo ? 'Video' : 'Fotografia'}
                </dd>
              </div>
              <div className="flex justify-between gap-4 border-b border-white/[0.06] pb-2.5">
                <dt className="text-zinc-500">Data</dt>
                <dd className="text-zinc-200">{formatItalianDate(item.dateTaken)}</dd>
              </div>
              <div className="flex justify-between gap-4 border-b border-white/[0.06] pb-2.5">
                <dt className="text-zinc-500">Risoluzione</dt>
                <dd className="font-mono tabular-nums text-zinc-200">
                  {item.width} × {item.height}
                </dd>
              </div>
              {item.location && (
                <div className="flex justify-between gap-4 border-b border-white/[0.06] pb-2.5">
                  <dt className="text-zinc-500">Luogo</dt>
                  <dd className="text-right text-zinc-200">{item.location}</dd>
                </div>
              )}
              {isVideo && (
                <div className="flex justify-between gap-4 border-b border-white/[0.06] pb-2.5">
                  <dt className="text-zinc-500">Motore attivo</dt>
                  <dd className="text-right text-zinc-200">{engineLabel}</dd>
                </div>
              )}
              {item.exif?.cameraMake && (
                <div className="flex justify-between gap-4 border-b border-white/[0.06] pb-2.5">
                  <dt className="text-zinc-500">Fotocamera</dt>
                  <dd className="text-right text-zinc-200">
                    {[item.exif.cameraMake, item.exif.cameraModel]
                      .filter(Boolean)
                      .join(' ')}
                  </dd>
                </div>
              )}
              {item.exif?.focalLength && (
                <div className="flex justify-between gap-4 border-b border-white/[0.06] pb-2.5">
                  <dt className="text-zinc-500">Esposizione</dt>
                  <dd className="font-mono tabular-nums text-zinc-200">
                    {[
                      item.exif.focalLength,
                      item.exif.aperture,
                      item.exif.shutterSpeed,
                      item.exif.iso ? `ISO ${item.exif.iso}` : null,
                    ]
                      .filter(Boolean)
                      .join(' · ')}
                  </dd>
                </div>
              )}
              {item.exif?.videoCodec && (
                <div className="flex justify-between gap-4 border-b border-white/[0.06] pb-2.5">
                  <dt className="text-zinc-500">Codec Video</dt>
                  <dd className="font-mono text-zinc-200">
                    {item.exif.videoCodec}
                    {item.exif.videoBitDepth ? ` ${item.exif.videoBitDepth}-bit` : ''}
                    {item.exif.fps ? ` · ${item.exif.fps} fps` : ''}
                  </dd>
                </div>
              )}
              {(activeAudioTrack?.codec || item.exif?.audioCodec) && (
                <div className="flex justify-between gap-4 border-b border-white/[0.06] pb-2.5">
                  <dt className="text-zinc-500">Audio</dt>
                  <dd className="font-mono text-zinc-200">
                    {activeAudioTrack?.codec || item.exif?.audioCodec}
                    {activeAudioTrack?.channels || item.exif?.audioChannels
                      ? ` · ${activeAudioTrack?.channels || item.exif?.audioChannels}ch`
                      : ''}
                  </dd>
                </div>
              )}
              {item.exif?.bitrateMbps && (
                <div className="flex justify-between gap-4 border-b border-white/[0.06] pb-2.5">
                  <dt className="text-zinc-500">Bitrate</dt>
                  <dd className="font-mono tabular-nums text-zinc-200">
                    {item.exif.bitrateMbps}
                  </dd>
                </div>
              )}
              {item.exif?.fileSizeMb && (
                <div className="flex justify-between gap-4 border-b border-white/[0.06] pb-2.5">
                  <dt className="text-zinc-500">Dimensione</dt>
                  <dd className="font-mono tabular-nums text-zinc-200">
                    {item.exif.fileSizeMb}
                    {item.exif.container ? ` (${item.exif.container})` : ''}
                  </dd>
                </div>
              )}
            </dl>

            <div className="mt-6 border-t border-white/[0.06] pt-4 text-[11px] text-zinc-500">
              <p className="font-medium text-zinc-400">Tastiera e telecomando TV</p>
              <p className="mt-1.5 leading-relaxed">
                ← / → Cambia elemento · ↓ Mostra controlli · OK / Spazio Pausa/Play · M Audio · T Miniature · I Dettagli · F Schermo intero · Indietro / ESC Chiudi
              </p>
            </div>
          </aside>
        )}
      </div>
    </div>
  );
}
