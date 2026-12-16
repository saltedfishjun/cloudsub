import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Hls from 'hls.js';
import {
  AlertCircle,
  Check,
  ChevronDown,
  Copy,
  ExternalLink,
  Film,
  Gauge,
  Layers,
  ListVideo,
  Loader2,
  Play,
  RotateCcw,
  SkipForward,
  Sparkles,
  Subtitles,
  Tv,
  X,
} from 'lucide-react';
import { apiRequest } from '../lib/api';
import { copyTextToClipboard } from '../lib/clipboard';
import type {
  MediaType,
  PanSouItem,
  WebPlaybackContextPayload,
  WebPlayEpisodeOption,
  WebPlayStreamPayload,
} from '../types/cloudsub';

export interface WebPlayTarget {
  cloudId?: string;
  embyItemId?: string;
  tmdbId?: number;
  mediaType: MediaType;
  title: string;
  year?: string;
  poster?: string;
  autoTrial?: boolean;
  prefetchedCandidates?: PanSouItem[];
}

interface WebPlayerModalProps {
  target: WebPlayTarget | null;
  onClose: () => void;
  onToast: (msg: string, tone?: 'info' | 'error') => void;
}

function formatTime(sec: number): string {
  const s = Math.max(0, Math.floor(sec || 0));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = s % 60;
  const mm = String(m).padStart(2, '0');
  const ss = String(r).padStart(2, '0');
  return h > 0 ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
}

function formatFileSize(bytes?: number): string {
  const b = Number(bytes || 0);
  if (b <= 0) return '';
  if (b >= 1024 ** 3) return `${(b / 1024 ** 3).toFixed(2)} GB`;
  return `${Math.round(b / 1024 ** 2)} MB`;
}

const PLAYBACK_SPEEDS = [0.75, 1, 1.25, 1.5, 2] as const;
const HLS_PROACTIVE_RENEW_MS = 48 * 60 * 1000;

export function WebPlayerModal({ target, onClose, onToast }: WebPlayerModalProps) {
  const stageRef = useRef<HTMLDivElement | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const hlsRef = useRef<Hls | null>(null);
  const lastSavedSecRef = useRef<number>(0);
  const currentItemIdRef = useRef<string>('');
  const pendingSeekRef = useRef<number>(0);
  const streamFetchedAtRef = useRef<number>(0);
  const renewingRef = useRef<boolean>(false);
  const lastAutoRenewAtRef = useRef<number>(0);
  const osdTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const playbackRateRef = useRef<number>(1);
  const cueBaselineRef = useRef<WeakMap<TextTrackCue, { start: number; end: number }>>(new WeakMap());

  const [ctx, setCtx] = useState<WebPlaybackContextPayload | null>(null);
  const [loadingCtx, setLoadingCtx] = useState(false);
  const [selectedEp, setSelectedEp] = useState<WebPlayEpisodeOption | null>(null);
  const [selectedPickCode, setSelectedPickCode] = useState<string>('');
  const [selectedSeason, setSelectedSeason] = useState<number>(1);
  const [selectedSubtitlePc, setSelectedSubtitlePc] = useState<string>('');
  const [subtitleOffsetSec, setSubtitleOffsetSec] = useState<number>(0);
  const [selectedQualityKey, setSelectedQualityKey] = useState<string>('');
  const [hlsLevels, setHlsLevels] = useState<Array<{ index: number; label: string }>>([]);
  const [selectedHlsLevel, setSelectedHlsLevel] = useState<number>(-1);
  const [useDirectProxy, setUseDirectProxy] = useState<boolean>(false);
  const [playbackRate, setPlaybackRate] = useState<number>(1);
  const [osdText, setOsdText] = useState<string>('');
  const [autoPlayNext, setAutoPlayNext] = useState<boolean>(true);
  const [nextCountdown, setNextCountdown] = useState<{ ep: WebPlayEpisodeOption; secLeft: number } | null>(null);

  const [stream, setStream] = useState<WebPlayStreamPayload | null>(null);
  const [loadingStream, setLoadingStream] = useState(false);
  const [trialLoading, setTrialLoading] = useState(false);
  const [trialMsg, setTrialMsg] = useState('');
  const [trialSeason, setTrialSeason] = useState<number>(1);
  const [trialEpisode, setTrialEpisode] = useState<number>(1);
  const [playerError, setPlayerError] = useState('');
  const [resumeBannerSec, setResumeBannerSec] = useState(0);
  const [showExternalMenu, setShowExternalMenu] = useState(false);
  const [copiedDirect, setCopiedDirect] = useState(false);

  const showOsd = useCallback((msg: string) => {
    setOsdText(msg);
    if (osdTimerRef.current) clearTimeout(osdTimerRef.current);
    osdTimerRef.current = setTimeout(() => {
      setOsdText('');
    }, 950);
  }, []);

  const applyPlaybackRate = useCallback(
    (rate: number, withOsd = false) => {
      playbackRateRef.current = rate;
      setPlaybackRate(rate);
      if (videoRef.current) {
        videoRef.current.playbackRate = rate;
      }
      if (withOsd) showOsd(`倍速 ${rate}x`);
    },
    [showOsd]
  );

  // Live HTML5 WebVTT TextTrackCue timing offset (±0.5s steps) without refetching the subtitle file
  const applySubtitleOffsetToTracks = useCallback((offsetSec: number) => {
    const video = videoRef.current;
    if (!video || !video.textTracks) return;
    const baseMap = cueBaselineRef.current;
    for (let i = 0; i < video.textTracks.length; i += 1) {
      const track = video.textTracks[i];
      if (!track || track.kind !== 'subtitles') continue;
      const cues = track.cues;
      if (!cues) continue;
      for (let j = 0; j < cues.length; j += 1) {
        const cue = cues[j] as VTTCue;
        if (!cue) continue;
        let orig = baseMap.get(cue);
        if (!orig) {
          orig = { start: cue.startTime, end: cue.endTime };
          baseMap.set(cue, orig);
        }
        const nextStart = Math.max(0, Number((orig.start + offsetSec).toFixed(3)));
        const nextEnd = Math.max(nextStart + 0.1, Number((orig.end + offsetSec).toFixed(3)));
        if (Math.abs(cue.startTime - nextStart) > 0.001) cue.startTime = nextStart;
        if (Math.abs(cue.endTime - nextEnd) > 0.001) cue.endTime = nextEnd;
      }
    }
  }, []);

  const nudgeSubtitleOffset = useCallback(
    (deltaSec: number | 'reset') => {
      setSubtitleOffsetSec((prev) => {
        const next =
          deltaSec === 'reset'
            ? 0
            : Math.max(-30, Math.min(30, Math.round((prev + deltaSec) * 10) / 10));
        showOsd(
          next === 0
            ? '字幕时间轴已重置 (0s)'
            : `字幕时间轴 ${next > 0 ? '+' : ''}${next.toFixed(1)}s`
        );
        return next;
      });
    },
    [showOsd]
  );

  const reportProgress = useCallback(
    async (opts?: { force?: boolean; played?: boolean }) => {
      const video = videoRef.current;
      const itemId = currentItemIdRef.current;
      if (!video || !itemId) return;
      const pos = Math.floor(video.currentTime || 0);
      const rt = Math.floor(Number.isFinite(video.duration) ? video.duration : 0);
      if (!opts?.force && Math.abs(pos - lastSavedSecRef.current) < 12) return;
      if (pos <= 0 && !opts?.played) return;
      lastSavedSecRef.current = pos;
      try {
        await apiRequest('/api/web-play/progress', {
          method: 'POST',
          body: JSON.stringify({
            item_id: itemId,
            position_sec: pos,
            runtime_sec: rt,
            played: opts?.played,
          }),
        });
      } catch {
        // non-fatal progress sync
      }
    },
    []
  );

  const loadStreamForPickCode = useCallback(
    async (pickCode: string, itemId: string, resumeSec = 0, qualityKey = '') => {
      if (!pickCode) return;
      setLoadingStream(true);
      setPlayerError('');
      setUseDirectProxy(false);
      setHlsLevels([]);
      setSelectedHlsLevel(-1);
      setStream(null);
      currentItemIdRef.current = itemId;
      pendingSeekRef.current = resumeSec > 10 ? resumeSec : 0;
      setResumeBannerSec(resumeSec > 15 ? resumeSec : 0);
      lastSavedSecRef.current = resumeSec;

      try {
        const res = await apiRequest<WebPlayStreamPayload>('/api/web-play/stream', {
          method: 'POST',
          body: JSON.stringify({ pick_code: pickCode, quality: qualityKey || undefined }),
        });
        streamFetchedAtRef.current = res.fetchedAt || Date.now();
        setStream(res);
        if (res.qualities && res.qualities.length > 0 && !qualityKey) {
          const activeQ = res.qualities.find((q) => q.url === res.hlsUrl) || res.qualities[0];
          setSelectedQualityKey(activeQ.key);
        }
      } catch (err) {
        setPlayerError((err as Error).message || '解析 115 播放流失败');
      } finally {
        setLoadingStream(false);
      }
    },
    []
  );

  // Seamless in-place HLS URL renewal for long movies (>48 min) or expired CDN tokens without unmounting <video>
  const renewHlsStreamInPlace = useCallback(
    async (reason: 'proactive' | 'expired'): Promise<boolean> => {
      if (renewingRef.current || !selectedPickCode) return false;
      const now = Date.now();
      if (now - lastAutoRenewAtRef.current < 30_000) return false;
      renewingRef.current = true;
      lastAutoRenewAtRef.current = now;
      const curTime = Math.floor(videoRef.current?.currentTime || 0);
      try {
        const res = await apiRequest<WebPlayStreamPayload>('/api/web-play/stream', {
          method: 'POST',
          body: JSON.stringify({
            pick_code: selectedPickCode,
            quality: selectedQualityKey || undefined,
            force_refresh: true,
          }),
        });
        if (res.ok && res.hlsUrl) {
          streamFetchedAtRef.current = res.fetchedAt || Date.now();
          pendingSeekRef.current = curTime > 1 ? curTime : 0;
          setPlayerError('');
          setStream(res);
          showOsd(reason === 'proactive' ? '长片播放流已无感续期' : '已自动续期播放流并续播');
          return true;
        }
        return false;
      } catch {
        return false;
      } finally {
        renewingRef.current = false;
      }
    },
    [selectedPickCode, selectedQualityKey, showOsd]
  );

  const handleTriggerTrialPlay = useCallback(
    async (tmdbId: number, mediaType: MediaType, season = 1, episode = 1) => {
      if (!tmdbId) return;
      const safeSeason = Math.max(0, Math.min(99, Math.floor(season || 1)));
      const safeEpisode = Math.max(1, Math.min(999, Math.floor(episode || 1)));
      const hasPrefetched = Boolean(target?.prefetchedCandidates && target.prefetchedCandidates.length > 0);
      setTrialLoading(true);
      setTrialMsg(
        hasPrefetched
          ? mediaType === 'tv'
            ? `已复用刚检索到的网盘片源，正在秒传第 ${safeSeason} 季第 ${safeEpisode} 集至 115 临时目录，请稍候...`
            : '已复用刚检索到的网盘片源，正在秒传至 115 临时目录，请稍候...'
          : mediaType === 'tv'
            ? `正在 PanSou 检索第 ${safeSeason} 季第 ${safeEpisode} 集并秒传至 115 临时目录，请稍候（通常 5-15 秒）...`
            : '正在 PanSou 检索并秒传至 115 临时目录，请稍候（通常 5-15 秒）...'
      );
      setPlayerError('');
      try {
        const res = await apiRequest<{
          ok: boolean;
          status?: string;
          itemId?: string;
          pickCode?: string;
          fileName?: string;
          msg?: string;
        }>('/api/web-play/trial', {
          method: 'POST',
          body: JSON.stringify({
            tmdb_id: tmdbId,
            media_type: mediaType,
            season: mediaType === 'tv' ? safeSeason : undefined,
            episode: mediaType === 'tv' ? safeEpisode : undefined,
            prefetched_candidates: hasPrefetched ? target?.prefetchedCandidates?.slice(0, 30) : undefined,
          }),
        });
        if (res.ok && res.pickCode) {
          setTrialMsg(res.msg || '秒传就绪，正在加载播放流...');
          const syntheticEp: WebPlayEpisodeOption = {
            id: res.itemId || `cs_trial_${res.pickCode}`,
            pickCode: res.pickCode,
            seasonNumber: mediaType === 'tv' ? safeSeason : 1,
            episodeNumber: mediaType === 'tv' ? safeEpisode : 1,
            title:
              res.fileName ||
              (mediaType === 'tv'
                ? `${target?.title || '即时试看'} S${String(safeSeason).padStart(2, '0')}E${String(safeEpisode).padStart(2, '0')}`
                : target?.title || '即时试看'),
            fileName: res.fileName || target?.title || '即时试看',
            quality: '云端试看',
            sizeBytes: 0,
            positionSec: 0,
            runtimeSec: 0,
            played: false,
            subtitles: [],
            versions: [
              {
                pickCode: res.pickCode,
                fileName: res.fileName || target?.title || '即时试看',
                quality: '云端试看',
                sizeBytes: 0,
              },
            ],
          };
          setSelectedEp(syntheticEp);
          setSelectedPickCode(res.pickCode);
          await loadStreamForPickCode(res.pickCode, syntheticEp.id, 0);
          setTrialMsg('');
        } else {
          setTrialMsg('');
          setPlayerError(res.msg || '暂未检索到可秒传的 115/阿里网盘资源');
        }
      } catch (err) {
        setTrialMsg('');
        setPlayerError((err as Error).message || '即时点播失败');
      } finally {
        setTrialLoading(false);
      }
    },
    [loadStreamForPickCode, target?.title, target?.prefetchedCandidates]
  );

  // Fetch playback context whenever modal target changes
  useEffect(() => {
    if (!target) return;
    let cancelled = false;
    setLoadingCtx(true);
    setCtx(null);
    setStream(null);
    setSelectedEp(null);
    setSelectedPickCode('');
    setSelectedSubtitlePc('');
    setSubtitleOffsetSec(0);
    setSelectedQualityKey('');
    setHlsLevels([]);
    setSelectedHlsLevel(-1);
    setUseDirectProxy(false);
    setNextCountdown(null);
    setTrialSeason(1);
    setTrialEpisode(1);
    setPlayerError('');
    setTrialMsg('');
    setShowExternalMenu(false);

    const qs = new URLSearchParams();
    if (target.cloudId) qs.set('cloud_id', target.cloudId);
    if (target.embyItemId) qs.set('emby_item_id', target.embyItemId);
    if (target.tmdbId) qs.set('tmdb_id', String(target.tmdbId));
    qs.set('media_type', target.mediaType);
    qs.set('title', target.title);
    if (target.year) qs.set('year', target.year);

    apiRequest<WebPlaybackContextPayload>(`/api/web-play/context?${qs.toString()}`)
      .then(async (res) => {
        if (cancelled) return;
        setCtx(res);
        if (res.found && res.episodes.length > 0) {
          const initialEp =
            res.episodes.find((e) => e.id === res.resumeEpisodeId) || res.episodes[0];
          setSelectedEp(initialEp);
          setSelectedSeason(initialEp.seasonNumber);
          setSelectedPickCode(initialEp.pickCode);
          setSelectedSubtitlePc(initialEp.subtitles[0]?.pickCode || '');
          await loadStreamForPickCode(
            initialEp.pickCode,
            initialEp.id,
            initialEp.positionSec || 0
          );
        } else if (target.autoTrial && target.tmdbId && res.canTrialPlay) {
          await handleTriggerTrialPlay(target.tmdbId, target.mediaType);
        }
      })
      .catch((err) => {
        if (!cancelled) setPlayerError((err as Error).message || '加载播放上下文失败');
      })
      .finally(() => {
        if (!cancelled) setLoadingCtx(false);
      });

    return () => {
      cancelled = true;
    };
  }, [target, loadStreamForPickCode, handleTriggerTrialPlay]);

  // Attach hls.js, native HLS, or same-origin direct proxy stream whenever playback source changes
  useEffect(() => {
    const video = videoRef.current;
    if (hlsRef.current) {
      hlsRef.current.destroy();
      hlsRef.current = null;
    }
    setHlsLevels([]);
    setSelectedHlsLevel(-1);
    if (!video || playerError) return;

    const seekOnReady = () => {
      if (video) {
        video.playbackRate = playbackRateRef.current;
      }
      if (pendingSeekRef.current > 0 && video) {
        const targetSec = pendingSeekRef.current;
        pendingSeekRef.current = 0;
        try {
          if (!Number.isFinite(video.duration) || targetSec < video.duration - 5) {
            video.currentTime = targetSec;
          }
        } catch {
          // ignore
        }
      }
    };

    if (useDirectProxy) {
      if (!stream?.directProxyUrl) return;
      video.src = stream.directProxyUrl;
      video.addEventListener('loadedmetadata', seekOnReady, { once: true });
      video.play().catch(() => {
        // autoplay may be blocked until user gesture
      });
      return () => {
        video.removeEventListener('loadedmetadata', seekOnReady);
        video.removeAttribute('src');
        video.load();
      };
    }

    if (!stream?.hlsUrl) return;

    const hlsUrl = stream.hlsUrl;

    if (Hls.isSupported()) {
      let networkRetries = 0;
      let mediaRetries = 0;
      const MAX_RETRIES = 2;
      const hls = new Hls({
        enableWorker: true,
        lowLatencyMode: false,
        backBufferLength: 60,
        maxBufferLength: 30,
      });
      hlsRef.current = hls;
      hls.loadSource(hlsUrl);
      hls.attachMedia(video);
      hls.on(Hls.Events.MANIFEST_PARSED, (_evt, data) => {
        networkRetries = 0;
        mediaRetries = 0;
        const parsedLevels = (data?.levels || hls.levels || []).map((lvl, idx) => {
          const h = Number(lvl.height || 0);
          const label =
            h >= 2100
              ? `4K (${h}p)`
              : h >= 1000
                ? `${h}p 蓝光`
                : h > 0
                  ? `${h}p`
                  : lvl.bitrate
                    ? `${Math.round(lvl.bitrate / 1000)} kbps`
                    : `清晰度 ${idx + 1}`;
          return { index: idx, label };
        });
        setHlsLevels(parsedLevels);
        setSelectedHlsLevel(-1);
        seekOnReady();
        video.play().catch(() => {
          // autoplay may be blocked until click
        });
      });
      hls.on(Hls.Events.ERROR, (_evt, data) => {
        if (!data.fatal) return;
        const httpCode = Number(data.response?.code || 0);
        if (data.type === Hls.ErrorTypes.NETWORK_ERROR) {
          // If playback already started and a 403/410/network drop happens (long movie token expiry),
          // attempt silent seamless HLS URL renewal before surfacing an error.
          const hasPlayed = (video.currentTime || 0) > 10;
          if (hasPlayed && (httpCode === 403 || httpCode === 410 || networkRetries >= MAX_RETRIES)) {
            void renewHlsStreamInPlace('expired').then((renewed) => {
              if (!renewed) {
                setPlayerError(
                  httpCode === 403
                    ? '115 播放签名已过期且自动续期失败（403），可尝试「浏览器直连原画试播」或改用「本地播放器原画」'
                    : '网页 HLS 播放流加载失败，可尝试「浏览器直连原画试播」或使用右上角「本地播放器原画」'
                );
              }
            });
            hls.destroy();
            hlsRef.current = null;
            return;
          }
          if (httpCode === 401 || httpCode === 403 || httpCode === 404 || networkRetries >= MAX_RETRIES) {
            setPlayerError(
              httpCode === 403
                ? '115 播放签名或凭据校验未通过（403），可尝试「浏览器直连原画试播」或使用右上角「本地播放器原画」'
                : '网页 HLS 播放流加载失败，可尝试「浏览器直连原画试播」或使用右上角「本地播放器原画」'
            );
            hls.destroy();
            hlsRef.current = null;
            return;
          }
          networkRetries += 1;
          hls.startLoad();
        } else if (data.type === Hls.ErrorTypes.MEDIA_ERROR) {
          if (mediaRetries >= MAX_RETRIES) {
            setPlayerError('网页视频解码多次失败（可能为特殊杜比/编码格式），建议点击「浏览器直连原画试播」或使用「本地播放器原画」');
            hls.destroy();
            hlsRef.current = null;
            return;
          }
          mediaRetries += 1;
          hls.recoverMediaError();
        } else {
          setPlayerError('网页 HLS 流解码中断，建议点击「浏览器直连原画试播」或使用右上角「本地播放器原画」');
          hls.destroy();
          hlsRef.current = null;
        }
      });
    } else if (video.canPlayType('application/vnd.apple.mpegurl')) {
      video.src = hlsUrl;
      video.addEventListener('loadedmetadata', seekOnReady, { once: true });
      video.play().catch(() => {
        // ignore
      });
    } else {
      setPlayerError('当前浏览器不支持 HLS 播放，可点击「浏览器直连原画试播」或使用右上角「本地播放器原画」');
    }

    return () => {
      if (hlsRef.current) {
        hlsRef.current.destroy();
        hlsRef.current = null;
      }
    };
  }, [stream?.hlsUrl, stream?.directProxyUrl, useDirectProxy, playerError, renewHlsStreamInPlace]);

  // Keyboard shortcuts (Space/K, Left/Right, Up/Down, M, F, [/], Escape) + progress save on unmount
  useEffect(() => {
    if (!target) return;
    const onKey = (e: KeyboardEvent) => {
      const el = e.target as HTMLElement | null;
      const tag = el?.tagName?.toLowerCase() || '';
      const isEditing = tag === 'input' || tag === 'textarea' || tag === 'select' || Boolean(el?.isContentEditable);

      if (e.key === 'Escape') {
        if (document.fullscreenElement) return;
        void reportProgress({ force: true });
        onClose();
        return;
      }

      if (isEditing || e.metaKey || e.ctrlKey || e.altKey) return;
      const video = videoRef.current;
      const playable = Boolean((useDirectProxy && stream?.directProxyUrl) || (!useDirectProxy && stream?.hlsUrl));
      if (!video || !playable || playerError) return;

      const lowerKey = e.key.toLowerCase();
      if (e.key === ' ' || lowerKey === 'k') {
        e.preventDefault();
        if (video.paused) {
          video.play().catch(() => {});
          showOsd('继续播放');
        } else {
          video.pause();
          showOsd('已暂停');
        }
      } else if (e.key === 'ArrowRight') {
        e.preventDefault();
        const dur = Number.isFinite(video.duration) ? video.duration : video.currentTime + 10;
        video.currentTime = Math.min(dur, video.currentTime + 10);
        showOsd('快进 10 秒');
      } else if (e.key === 'ArrowLeft') {
        e.preventDefault();
        video.currentTime = Math.max(0, video.currentTime - 10);
        showOsd('快退 10 秒');
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        video.muted = false;
        video.volume = Math.min(1, Math.round((video.volume + 0.1) * 10) / 10);
        showOsd(`音量 ${Math.round(video.volume * 100)}%`);
      } else if (e.key === 'ArrowDown') {
        e.preventDefault();
        video.volume = Math.max(0, Math.round((video.volume - 0.1) * 10) / 10);
        showOsd(`音量 ${Math.round(video.volume * 100)}%`);
      } else if (lowerKey === 'm') {
        e.preventDefault();
        video.muted = !video.muted;
        showOsd(video.muted ? '已静音' : `取消静音 (${Math.round(video.volume * 100)}%)`);
      } else if (lowerKey === 'f') {
        e.preventDefault();
        if (document.fullscreenElement) {
          document.exitFullscreen().catch(() => {});
        } else {
          (stageRef.current || video).requestFullscreen?.().catch(() => {});
        }
      } else if (e.key === ']' || e.key === '[') {
        e.preventDefault();
        const curIdx = PLAYBACK_SPEEDS.findIndex((s) => s === playbackRateRef.current);
        const safeIdx = curIdx >= 0 ? curIdx : 1;
        const nextIdx =
          e.key === ']'
            ? Math.min(PLAYBACK_SPEEDS.length - 1, safeIdx + 1)
            : Math.max(0, safeIdx - 1);
        applyPlaybackRate(PLAYBACK_SPEEDS[nextIdx], true);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('keydown', onKey);
      if (osdTimerRef.current) clearTimeout(osdTimerRef.current);
      void reportProgress({ force: true });
    };
  }, [target, stream?.hlsUrl, stream?.directProxyUrl, useDirectProxy, playerError, onClose, reportProgress, showOsd, applyPlaybackRate]);

  const seasons = useMemo(() => {
    if (!ctx?.episodes.length) return [];
    return Array.from(new Set(ctx.episodes.map((e) => e.seasonNumber))).sort((a, b) => a - b);
  }, [ctx]);

  const seasonEpisodes = useMemo(() => {
    if (!ctx?.episodes.length) return [];
    return ctx.episodes.filter((e) => e.seasonNumber === selectedSeason);
  }, [ctx, selectedSeason]);

  const activeSubtitle = useMemo(
    () => selectedEp?.subtitles.find((s) => s.pickCode === selectedSubtitlePc) || null,
    [selectedEp, selectedSubtitlePc]
  );

  // Re-apply subtitle cue timing whenever offset or active subtitle changes
  useEffect(() => {
    if (!activeSubtitle) return;
    applySubtitleOffsetToTracks(subtitleOffsetSec);
  }, [activeSubtitle, subtitleOffsetSec, applySubtitleOffsetToTracks]);

  const handleSelectEpisode = useCallback(
    async (ep: WebPlayEpisodeOption) => {
      setNextCountdown(null);
      await reportProgress({ force: true });
      setSelectedEp(ep);
      setSelectedSeason(ep.seasonNumber);
      setSelectedPickCode(ep.pickCode);
      setSelectedSubtitlePc(ep.subtitles[0]?.pickCode || '');
      setSubtitleOffsetSec(0);
      setSelectedQualityKey('');
      await loadStreamForPickCode(ep.pickCode, ep.id, ep.positionSec || 0);
    },
    [reportProgress, loadStreamForPickCode]
  );

  // 5-second auto-next-episode countdown ticker
  useEffect(() => {
    if (!nextCountdown) return;
    if (nextCountdown.secLeft <= 0) {
      const targetEp = nextCountdown.ep;
      setNextCountdown(null);
      void handleSelectEpisode(targetEp);
      return;
    }
    const timer = setTimeout(() => {
      setNextCountdown((prev) => (prev ? { ...prev, secLeft: prev.secLeft - 1 } : null));
    }, 1000);
    return () => clearTimeout(timer);
  }, [nextCountdown, handleSelectEpisode]);

  if (!target) return null;

  const handleCloseModal = () => {
    setNextCountdown(null);
    void reportProgress({ force: true });
    onClose();
  };

  const handleSwitchVersion = async (verPickCode: string) => {
    if (!selectedEp || verPickCode === selectedPickCode) return;
    const curTime = Math.floor(videoRef.current?.currentTime || 0);
    setSelectedPickCode(verPickCode);
    setSelectedQualityKey('');
    await loadStreamForPickCode(verPickCode, selectedEp.id, curTime);
  };

  const handleSwitchQuality = async (qKey: string) => {
    if (!selectedPickCode || !selectedEp || qKey === selectedQualityKey) return;
    const curTime = Math.floor(videoRef.current?.currentTime || 0);
    setSelectedQualityKey(qKey);
    const chosen = stream?.qualities?.find((q) => q.key === qKey);
    if (chosen && chosen.url) {
      setPlayerError('');
      pendingSeekRef.current = curTime > 1 ? curTime : 0;
      setStream((prev) => (prev ? { ...prev, hlsUrl: chosen.url } : prev));
      return;
    }
    await loadStreamForPickCode(selectedPickCode, selectedEp.id, curTime, qKey);
  };

  const handleCopyDirectUrl = async () => {
    if (!stream?.directPlayUrl) return;
    const res = await copyTextToClipboard(stream.directPlayUrl);
    if (res.ok) {
      setCopiedDirect(true);
      onToast('已复制 115 原画直链，可粘贴至 Infuse / IINA / PotPlayer / VLC 播放');
      setTimeout(() => setCopiedDirect(false), 2000);
    } else {
      onToast('复制失败，请手动选中复制地址', 'error');
    }
  };

  const hasSidebar = Boolean(ctx?.found && ctx.episodes.length > 1);
  const isVideoActive = Boolean(
    !playerError && ((useDirectProxy && stream?.directProxyUrl) || (!useDirectProxy && stream?.hlsUrl))
  );

  const handleStartDirectProxyFallback = () => {
    if (!stream?.directProxyUrl) return;
    setPlayerError('');
    setUseDirectProxy(true);
    showOsd('已切换至浏览器直连原画模式');
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/92 p-3 sm:p-5 backdrop-blur-xs"
      role="dialog"
      aria-modal="true"
      aria-label={`播放 ${target.title}`}
    >
      <div className="flex h-[92vh] w-full max-w-[1380px] flex-col overflow-hidden rounded-xl border border-slate-800 bg-[#090D16] text-slate-100">
        {/* Top Cinema Control Header */}
        <header className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-800/90 bg-slate-950/80 px-4 py-3">
          <div className="flex min-w-0 items-center gap-2.5">
            <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-sky-600/20 text-sky-400">
              {target.mediaType === 'tv' ? <Tv className="h-4 w-4" /> : <Film className="h-4 w-4" />}
            </span>
            <div className="min-w-0">
              <div className="flex items-center gap-2">
                <h2 className="truncate text-sm font-semibold text-white sm:text-base">
                  {ctx?.title || target.title}
                </h2>
                {(ctx?.year || target.year) && (
                  <span className="shrink-0 font-mono text-xs tabular-nums text-slate-400">
                    {ctx?.year || target.year}
                  </span>
                )}
              </div>
              <div className="flex items-center gap-2 text-xs text-slate-400">
                {selectedEp ? (
                  <>
                    <span className="truncate">
                      {ctx?.mediaType === 'tv'
                        ? `S${String(selectedEp.seasonNumber).padStart(2, '0')}E${String(selectedEp.episodeNumber).padStart(2, '0')} · `
                        : ''}
                      {selectedEp.fileName}
                    </span>
                    {selectedEp.sizeBytes > 0 && (
                      <span className="shrink-0 font-mono tabular-nums text-slate-500">
                        {formatFileSize(selectedEp.sizeBytes)}
                      </span>
                    )}
                  </>
                ) : (
                  <span>115 云端直连影院</span>
                )}
              </div>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {/* Playback Speed Selector */}
            {isVideoActive && (
              <div className="flex items-center gap-1 rounded-lg border border-slate-700 bg-slate-900 px-2">
                <Gauge className="h-3.5 w-3.5 text-slate-400" />
                <select
                  value={playbackRate}
                  onChange={(e) => applyPlaybackRate(Number(e.target.value) || 1, true)}
                  aria-label="播放倍速"
                  title="快捷键 [ / ] 调节倍速"
                  className="h-8 bg-transparent pr-1 font-mono text-xs font-medium tabular-nums text-slate-200 focus:outline-none"
                >
                  {PLAYBACK_SPEEDS.map((spd) => (
                    <option key={spd} value={spd} className="bg-slate-900">
                      {spd}x
                    </option>
                  ))}
                </select>
              </div>
            )}

            {/* Quality Selector (115 multi-definition URLs or hls.js master-playlist levels) */}
            {!useDirectProxy && stream?.qualities && stream.qualities.length > 1 ? (
              <select
                value={selectedQualityKey}
                onChange={(e) => void handleSwitchQuality(e.target.value)}
                aria-label="选择清晰度"
                className="h-8 rounded-lg border border-slate-700 bg-slate-900 px-2.5 text-xs font-medium text-slate-200 focus:border-sky-500 focus:outline-none"
              >
                {stream.qualities.map((q) => (
                  <option key={q.key} value={q.key}>
                    {q.label}
                  </option>
                ))}
              </select>
            ) : !useDirectProxy && hlsLevels.length > 1 ? (
              <select
                value={selectedHlsLevel}
                onChange={(e) => {
                  const lvl = Number(e.target.value);
                  setSelectedHlsLevel(lvl);
                  if (hlsRef.current) {
                    hlsRef.current.currentLevel = lvl;
                  }
                  const label = lvl === -1 ? '自动' : hlsLevels.find((x) => x.index === lvl)?.label || '';
                  if (label) showOsd(`清晰度：${label}`);
                }}
                aria-label="选择 HLS 清晰度"
                className="h-8 rounded-lg border border-slate-700 bg-slate-900 px-2.5 text-xs font-medium text-slate-200 focus:border-sky-500 focus:outline-none"
              >
                <option value={-1}>清晰度：自动</option>
                {hlsLevels.map((lvl) => (
                  <option key={lvl.index} value={lvl.index}>
                    {lvl.label}
                  </option>
                ))}
              </select>
            ) : null}

            {/* Multi-version Selector */}
            {selectedEp && selectedEp.versions.length > 1 && (
              <div className="flex items-center gap-1 rounded-lg border border-slate-700 bg-slate-900 px-2">
                <Layers className="h-3.5 w-3.5 text-slate-400" />
                <select
                  value={selectedPickCode}
                  onChange={(e) => void handleSwitchVersion(e.target.value)}
                  aria-label="切换片源版本"
                  className="h-8 bg-transparent pr-1 text-xs font-medium text-slate-200 focus:outline-none"
                >
                  {selectedEp.versions.map((v) => (
                    <option key={v.pickCode} value={v.pickCode} className="bg-slate-900">
                      {v.quality} {formatFileSize(v.sizeBytes) ? `(${formatFileSize(v.sizeBytes)})` : ''}
                    </option>
                  ))}
                </select>
              </div>
            )}

            {/* Subtitle Track Selector + Live Timing Offset (±0.5s) */}
            {selectedEp && selectedEp.subtitles.length > 0 && (
              <div className="flex items-center gap-1 rounded-lg border border-slate-700 bg-slate-900 px-2">
                <Subtitles className="h-3.5 w-3.5 text-slate-400" />
                <select
                  value={selectedSubtitlePc}
                  onChange={(e) => {
                    setSelectedSubtitlePc(e.target.value);
                    setSubtitleOffsetSec(0);
                  }}
                  aria-label="选择外挂字幕"
                  className="h-8 bg-transparent pr-1 text-xs font-medium text-slate-200 focus:outline-none"
                >
                  <option value="" className="bg-slate-900">
                    关闭字幕
                  </option>
                  {selectedEp.subtitles.map((s) => (
                    <option key={s.pickCode} value={s.pickCode} className="bg-slate-900">
                      {s.title} (.{s.ext})
                    </option>
                  ))}
                </select>
                {activeSubtitle && (
                  <div className="ml-1 flex items-center gap-0.5 border-l border-slate-700/80 pl-1.5">
                    <button
                      type="button"
                      onClick={() => nudgeSubtitleOffset(-0.5)}
                      title="字幕提前 0.5 秒"
                      className="rounded px-1.5 py-0.5 font-mono text-[11px] text-slate-300 hover:bg-slate-800 hover:text-white"
                    >
                      -0.5s
                    </button>
                    <button
                      type="button"
                      onClick={() => nudgeSubtitleOffset('reset')}
                      title="点击重置字幕时间偏移"
                      className={`rounded px-1.5 py-0.5 font-mono text-[11px] tabular-nums ${
                        subtitleOffsetSec !== 0
                          ? 'bg-sky-500/20 text-sky-300'
                          : 'text-slate-400 hover:text-slate-200'
                      }`}
                    >
                      {subtitleOffsetSec > 0 ? '+' : ''}
                      {subtitleOffsetSec.toFixed(1)}s
                    </button>
                    <button
                      type="button"
                      onClick={() => nudgeSubtitleOffset(0.5)}
                      title="字幕延后 0.5 秒"
                      className="rounded px-1.5 py-0.5 font-mono text-[11px] text-slate-300 hover:bg-slate-800 hover:text-white"
                    >
                      +0.5s
                    </button>
                  </div>
                )}
              </div>
            )}

            {/* One-Click Native External Player Launcher */}
            {stream?.externalPlayers && (
              <div className="relative">
                <button
                  type="button"
                  onClick={() => setShowExternalMenu((v) => !v)}
                  className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-sky-500/40 bg-sky-600/20 px-3 text-xs font-medium text-sky-200 hover:bg-sky-600/30 whitespace-nowrap shrink-0"
                >
                  <ExternalLink className="h-3.5 w-3.5" />
                  本地播放器原画
                  <ChevronDown className="h-3.5 w-3.5" />
                </button>
                {showExternalMenu && (
                  <div className="absolute right-0 top-10 z-30 w-52 rounded-xl border border-slate-700 bg-slate-900 p-1.5 shadow-xl">
                    <div className="px-2.5 py-1.5 text-[11px] font-medium text-slate-400">
                      原画 302 直连（支持杜比/HDR）
                    </div>
                    {[
                      { label: 'Infuse (iOS / macOS / Apple TV)', href: stream.externalPlayers.infuse },
                      { label: 'IINA (macOS)', href: stream.externalPlayers.iina },
                      { label: 'PotPlayer (Windows)', href: stream.externalPlayers.potplayer },
                      { label: 'VLC Media Player', href: stream.externalPlayers.vlc },
                      { label: 'mpv 播放器', href: stream.externalPlayers.mpv },
                    ].map((item) => (
                      <a
                        key={item.label}
                        href={item.href}
                        onClick={() => setShowExternalMenu(false)}
                        className="flex items-center justify-between rounded-lg px-2.5 py-2 text-xs text-slate-200 hover:bg-slate-800"
                      >
                        <span>{item.label}</span>
                        <ExternalLink className="h-3 w-3 text-slate-400" />
                      </a>
                    ))}
                    <div className="my-1 border-t border-slate-800" />
                    <button
                      type="button"
                      onClick={() => {
                        void handleCopyDirectUrl();
                        setShowExternalMenu(false);
                      }}
                      className="flex w-full items-center justify-between rounded-lg px-2.5 py-2 text-xs text-sky-300 hover:bg-slate-800"
                    >
                      <span>{copiedDirect ? '已复制签名直链' : '复制 115 原画直链'}</span>
                      {copiedDirect ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
                    </button>
                  </div>
                )}
              </div>
            )}

            <button
              type="button"
              onClick={handleCloseModal}
              className="flex h-8 w-8 items-center justify-center rounded-lg border border-slate-700 text-slate-300 hover:bg-slate-800 hover:text-white"
              aria-label="关闭播放器"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </header>

        {/* Main Cinema Stage + Optional Episode Drawer */}
        <div className="flex min-h-0 flex-1 flex-col lg:flex-row">
          <div ref={stageRef} className="relative flex min-h-0 flex-1 flex-col items-center justify-center bg-black">
            {/* Transient keyboard / renewal OSD feedback */}
            {osdText && (
              <div className="pointer-events-none absolute left-1/2 top-1/2 z-30 -translate-x-1/2 -translate-y-1/2 rounded-lg bg-slate-950/80 px-4 py-2 text-xs font-medium text-white ring-1 ring-white/15 backdrop-blur-xs">
                {osdText}
              </div>
            )}

            {/* Resume position quick notice */}
            {resumeBannerSec > 15 && isVideoActive && (
              <div className="absolute left-4 top-4 z-20 flex items-center gap-3 rounded-lg border border-slate-700 bg-slate-900/90 px-3 py-1.5 text-xs text-slate-200">
                <span className="font-mono tabular-nums">
                  已从上次进度 {formatTime(resumeBannerSec)} 续播
                </span>
                <button
                  type="button"
                  onClick={() => {
                    if (videoRef.current) videoRef.current.currentTime = 0;
                    setResumeBannerSec(0);
                  }}
                  className="inline-flex items-center gap-1 text-sky-400 hover:text-sky-300 whitespace-nowrap shrink-0"
                >
                  <RotateCcw className="h-3 w-3" />
                  从头播放
                </button>
                <button
                  type="button"
                  onClick={() => setResumeBannerSec(0)}
                  className="text-slate-500 hover:text-slate-300"
                  aria-label="关闭续播提示"
                >
                  <X className="h-3 w-3" />
                </button>
              </div>
            )}

            {/* Auto-Next-Episode 5s Countdown Overlay */}
            {nextCountdown && (
              <div className="absolute bottom-14 right-4 z-30 w-72 rounded-xl border border-slate-700/90 bg-slate-950/92 p-3.5 shadow-2xl backdrop-blur-xs">
                <div className="flex items-center justify-between text-[11px] font-medium text-sky-400">
                  <span className="inline-flex items-center gap-1.5">
                    <SkipForward className="h-3.5 w-3.5" />
                    即将连播下一集
                  </span>
                  <span className="font-mono tabular-nums text-slate-300">
                    {nextCountdown.secLeft}s
                  </span>
                </div>
                <div className="mt-1.5 truncate text-xs font-semibold text-white">
                  S{String(nextCountdown.ep.seasonNumber).padStart(2, '0')}E
                  {String(nextCountdown.ep.episodeNumber).padStart(2, '0')} · {nextCountdown.ep.title}
                </div>
                <div className="mt-3 flex items-center justify-end gap-2">
                  <button
                    type="button"
                    onClick={() => setNextCountdown(null)}
                    className="rounded-lg border border-slate-700 px-2.5 py-1 text-xs text-slate-300 hover:bg-slate-800 whitespace-nowrap shrink-0"
                  >
                    取消
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      const targetEp = nextCountdown.ep;
                      setNextCountdown(null);
                      void handleSelectEpisode(targetEp);
                    }}
                    className="inline-flex items-center gap-1 rounded-lg bg-sky-600 px-3 py-1 text-xs font-medium text-white hover:bg-sky-500 whitespace-nowrap shrink-0"
                  >
                    <Play className="h-3 w-3" />
                    立即播放
                  </button>
                </div>
              </div>
            )}

            {loadingCtx || loadingStream || trialLoading ? (
              <div className="flex flex-col items-center gap-3 px-6 text-center">
                <Loader2 className="h-8 w-8 animate-spin text-sky-400" />
                <div className="text-sm font-medium text-slate-200">
                  {trialLoading
                    ? trialMsg || '正在秒传资源至 115...'
                    : loadingCtx
                      ? '正在读取 115 云端片库与续播进度...'
                      : '正在解析 115 云端高清视频流...'}
                </div>
              </div>
            ) : playerError ? (
              <div className="max-w-lg rounded-xl border border-rose-900/60 bg-slate-900/90 p-6 text-center">
                <AlertCircle className="mx-auto h-8 w-8 text-rose-400" />
                <p className="mt-3 text-sm font-medium text-slate-100">{playerError}</p>
                <div className="mt-4 flex flex-wrap justify-center gap-2">
                  {selectedPickCode && selectedEp && (
                    <button
                      type="button"
                      onClick={() => void loadStreamForPickCode(selectedPickCode, selectedEp.id, Math.floor(videoRef.current?.currentTime || 0))}
                      className="rounded-lg border border-slate-700 bg-slate-800 px-3 py-1.5 text-xs font-medium text-slate-200 hover:bg-slate-700 whitespace-nowrap shrink-0"
                    >
                      重新加载流
                    </button>
                  )}
                  {stream?.directProxyUrl && !useDirectProxy && (
                    <button
                      type="button"
                      onClick={handleStartDirectProxyFallback}
                      className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-emerald-500 whitespace-nowrap shrink-0"
                    >
                      <Play className="h-3.5 w-3.5" />
                      浏览器直连原画试播
                    </button>
                  )}
                  {stream?.externalPlayers && (
                    <a
                      href={stream.externalPlayers.infuse}
                      className="rounded-lg bg-sky-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-sky-500 whitespace-nowrap shrink-0"
                    >
                      改用 Infuse 原画播放
                    </a>
                  )}
                  {stream?.directPlayUrl && (
                    <button
                      type="button"
                      onClick={() => void handleCopyDirectUrl()}
                      className="rounded-lg border border-slate-700 px-3 py-1.5 text-xs font-medium text-slate-200 hover:bg-slate-800 whitespace-nowrap shrink-0"
                    >
                      复制直链
                    </button>
                  )}
                </div>
              </div>
            ) : isVideoActive ? (
              <video
                ref={videoRef}
                controls
                playsInline
                crossOrigin="anonymous"
                onError={() => {
                  if (useDirectProxy) {
                    setPlayerError(
                      '当前浏览器无法直接解码该原画文件编码（常见于 MKV/HEVC/DTS 原盘），请使用上方「本地播放器原画」唤起 Infuse / IINA / PotPlayer / VLC 满速播放'
                    );
                  }
                }}
                onTimeUpdate={() => {
                  void reportProgress();
                  if (
                    !useDirectProxy &&
                    streamFetchedAtRef.current > 0 &&
                    Date.now() - streamFetchedAtRef.current > HLS_PROACTIVE_RENEW_MS
                  ) {
                    void renewHlsStreamInPlace('proactive');
                  }
                }}
                onSeeking={() => {
                  if (nextCountdown) setNextCountdown(null);
                }}
                onPause={() => void reportProgress({ force: true })}
                onEnded={() => {
                  void reportProgress({ force: true, played: true });
                  if (autoPlayNext && ctx?.episodes && selectedEp) {
                    const idx = ctx.episodes.findIndex((e) => e.id === selectedEp.id);
                    if (idx >= 0 && idx + 1 < ctx.episodes.length) {
                      setNextCountdown({ ep: ctx.episodes[idx + 1], secLeft: 5 });
                    }
                  }
                }}
                className="h-full w-full bg-black object-contain"
              >
                {activeSubtitle && (
                  <track
                    key={activeSubtitle.pickCode}
                    kind="subtitles"
                    src={activeSubtitle.vttUrl}
                    srcLang={activeSubtitle.language || 'zh'}
                    label={activeSubtitle.title}
                    onLoad={() => applySubtitleOffsetToTracks(subtitleOffsetSec)}
                    default
                  />
                )}
              </video>
            ) : stream?.notTranscoded && stream.externalPlayers ? (
              <div className="max-w-lg rounded-xl border border-slate-800 bg-slate-900/90 p-6 text-center">
                <AlertCircle className="mx-auto h-9 w-9 text-amber-400" />
                <h3 className="mt-3 text-base font-semibold text-white">
                  115 云端网页转码尚未完成
                </h3>
                <p className="mt-2 text-xs leading-relaxed text-slate-400">
                  {stream.error ||
                    '该文件可能刚入库或为高码率原盘，115 官方转码流暂未就绪。您可以尝试「浏览器直连原画试播」，或直接唤起本地播放器原画 302 满速秒播。'}
                </p>
                <div className="mt-5 flex flex-wrap items-center justify-center gap-2">
                  {stream.directProxyUrl && (
                    <button
                      type="button"
                      onClick={handleStartDirectProxyFallback}
                      className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 px-3.5 py-2 text-xs font-medium text-white hover:bg-emerald-500 whitespace-nowrap shrink-0"
                    >
                      <Play className="h-3.5 w-3.5" />
                      浏览器直连原画试播
                    </button>
                  )}
                  <a
                    href={stream.externalPlayers.infuse}
                    className="inline-flex items-center gap-1.5 rounded-lg bg-sky-600 px-3.5 py-2 text-xs font-medium text-white hover:bg-sky-500 whitespace-nowrap shrink-0"
                  >
                    <Play className="h-3.5 w-3.5" />
                    Infuse 原画播放
                  </a>
                  <a
                    href={stream.externalPlayers.iina}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-800 px-3.5 py-2 text-xs font-medium text-slate-200 hover:bg-slate-700 whitespace-nowrap shrink-0"
                  >
                    IINA
                  </a>
                  <a
                    href={stream.externalPlayers.potplayer}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-800 px-3.5 py-2 text-xs font-medium text-slate-200 hover:bg-slate-700 whitespace-nowrap shrink-0"
                  >
                    PotPlayer
                  </a>
                  <a
                    href={stream.externalPlayers.vlc}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-800 px-3.5 py-2 text-xs font-medium text-slate-200 hover:bg-slate-700 whitespace-nowrap shrink-0"
                  >
                    VLC
                  </a>
                  <button
                    type="button"
                    onClick={() => void handleCopyDirectUrl()}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-800 px-3.5 py-2 text-xs font-medium text-sky-300 hover:bg-slate-700 whitespace-nowrap shrink-0"
                  >
                    <Copy className="h-3.5 w-3.5" />
                    复制直链
                  </button>
                </div>
              </div>
            ) : ctx && !ctx.found ? (
              <div className="max-w-md rounded-xl border border-slate-800 bg-slate-900/90 p-6 text-center">
                <Sparkles className="mx-auto h-9 w-9 text-sky-400" />
                <h3 className="mt-3 text-base font-semibold text-white">
                  115 云端片库暂未收录《{target.title}》
                </h3>
                <p className="mt-2 text-xs leading-relaxed text-slate-400">
                  {!ctx.has115Cookie
                    ? '请先在「系统设置 → 网盘与分类路径」中登录 115 网盘并扫描云端片库。'
                    : ctx.canTrialPlay
                      ? '您可以直接点击下方「即时秒传并试看」，CloudSub 将自动通过 PanSou 搜源并极速转存到 115 后直接起播。'
                      : '请先在「系统设置 → 独立 Emby」中点击「扫描 115 云端片库」同步索引，或配置 PanSou 后启用即时点播试看。'}
                </p>
                {ctx.canTrialPlay && target.tmdbId && (
                  <div className="mt-5 flex flex-col items-center gap-3">
                    {target.mediaType === 'tv' && (
                      <div className="flex items-center justify-center gap-2 text-xs text-slate-300">
                        <label className="inline-flex items-center gap-1.5">
                          <span className="text-slate-400">第</span>
                          <input
                            type="number"
                            min={1}
                            max={99}
                            value={trialSeason}
                            onChange={(e) => setTrialSeason(Math.max(1, Number(e.target.value) || 1))}
                            aria-label="试看季数"
                            className="w-14 rounded-md border border-slate-700 bg-slate-950 px-2 py-1 text-center font-mono tabular-nums text-slate-100 focus:border-sky-500 focus:outline-none"
                          />
                          <span className="text-slate-400">季</span>
                        </label>
                        <label className="inline-flex items-center gap-1.5">
                          <span className="text-slate-400">第</span>
                          <input
                            type="number"
                            min={1}
                            max={999}
                            value={trialEpisode}
                            onChange={(e) => setTrialEpisode(Math.max(1, Number(e.target.value) || 1))}
                            aria-label="试看集数"
                            className="w-16 rounded-md border border-slate-700 bg-slate-950 px-2 py-1 text-center font-mono tabular-nums text-slate-100 focus:border-sky-500 focus:outline-none"
                          />
                          <span className="text-slate-400">集</span>
                        </label>
                      </div>
                    )}
                    <button
                      type="button"
                      onClick={() =>
                        void handleTriggerTrialPlay(
                          target.tmdbId!,
                          target.mediaType,
                          trialSeason,
                          trialEpisode
                        )
                      }
                      className="inline-flex items-center gap-1.5 rounded-lg bg-sky-600 px-4 py-2 text-xs font-medium text-white hover:bg-sky-500 whitespace-nowrap shrink-0"
                    >
                      <Play className="h-3.5 w-3.5" />
                      {target.mediaType === 'tv'
                        ? `即时秒传 S${String(trialSeason).padStart(2, '0')}E${String(trialEpisode).padStart(2, '0')} 并试看`
                        : '即时秒传并网页试看'}
                    </button>
                  </div>
                )}
              </div>
            ) : null}
          </div>

          {/* Right Episode / Season Drawer */}
          {hasSidebar && ctx && (
            <aside className="flex h-56 shrink-0 flex-col border-t border-slate-800 bg-slate-950/90 lg:h-auto lg:w-80 lg:border-l lg:border-t-0">
              <div className="flex items-center justify-between gap-2 border-b border-slate-800 px-4 py-3">
                <div className="flex items-center gap-2 text-xs font-semibold text-slate-200">
                  <ListVideo className="h-4 w-4 text-sky-400" />
                  选集列表
                  <span className="font-mono tabular-nums text-slate-500">
                    ({ctx.episodes.length})
                  </span>
                </div>
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => setAutoPlayNext((v) => !v)}
                    title={autoPlayNext ? '当前已开启播完自动连播下一集' : '当前已关闭自动连播'}
                    className={`rounded-md border px-2 py-1 text-[11px] font-medium transition whitespace-nowrap shrink-0 ${
                      autoPlayNext
                        ? 'border-sky-500/40 bg-sky-500/15 text-sky-300'
                        : 'border-slate-700 bg-slate-900 text-slate-400 hover:text-slate-200'
                    }`}
                  >
                    连播 {autoPlayNext ? '开' : '关'}
                  </button>
                  {seasons.length > 1 && (
                    <select
                      value={selectedSeason}
                      onChange={(e) => setSelectedSeason(Number(e.target.value))}
                      aria-label="选择季"
                      className="rounded-md border border-slate-700 bg-slate-900 px-2 py-1 text-xs text-slate-200 focus:outline-none"
                    >
                      {seasons.map((s) => (
                        <option key={s} value={s}>
                          {s === 0 ? '特别篇' : `第 ${s} 季`}
                        </option>
                      ))}
                    </select>
                  )}
                </div>
              </div>
              <div className="flex-1 space-y-1.5 overflow-y-auto p-2.5">
                {seasonEpisodes.map((ep) => {
                  const active = selectedEp?.id === ep.id;
                  const pct =
                    ep.runtimeSec > 0 ? Math.min(100, Math.round((ep.positionSec / ep.runtimeSec) * 100)) : 0;
                  return (
                    <button
                      key={ep.id}
                      type="button"
                      onClick={() => void handleSelectEpisode(ep)}
                      className={`w-full rounded-lg border px-2.5 py-2 text-left transition ${
                        active
                          ? 'border-sky-500/60 bg-sky-500/15 text-white'
                          : 'border-transparent bg-slate-900/60 text-slate-300 hover:border-slate-700 hover:bg-slate-900'
                      }`}
                    >
                      <div className="flex items-start gap-2.5">
                        {ep.stillUrl && (
                          <img
                            src={ep.stillUrl}
                            alt={ep.title}
                            loading="lazy"
                            className="mt-0.5 aspect-video w-20 shrink-0 rounded bg-slate-800 object-cover"
                          />
                        )}
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center justify-between gap-1.5">
                            <span className="truncate text-xs font-medium">
                              E{String(ep.episodeNumber).padStart(2, '0')} · {ep.title}
                            </span>
                            <span className="shrink-0 font-mono text-[10px] text-slate-400">
                              {ep.quality}
                            </span>
                          </div>
                          <div className="mt-1 flex items-center justify-between gap-2 text-[11px] text-slate-500">
                            <span className="truncate">{ep.overview || ep.fileName}</span>
                            <span className="shrink-0 font-mono tabular-nums">
                              {ep.played ? '已看完' : ep.positionSec > 10 ? formatTime(ep.positionSec) : ''}
                            </span>
                          </div>
                        </div>
                      </div>
                      {pct > 0 && !ep.played && (
                        <div className="mt-1.5 h-0.5 w-full overflow-hidden rounded-full bg-slate-800">
                          <div className="h-full bg-sky-500" style={{ width: `${pct}%` }} />
                        </div>
                      )}
                    </button>
                  );
                })}
              </div>
            </aside>
          )}
        </div>
      </div>
    </div>
  );
}
