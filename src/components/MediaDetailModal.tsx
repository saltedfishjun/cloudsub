import { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Check,
  Copy,
  Download,
  ExternalLink,
  Magnet,
  Pause,
  Play,
  RefreshCw,
  ScanSearch,
  Search,
  SlidersHorizontal,
  Sparkles,
  Trash2,
  X,
} from 'lucide-react';
import { apiRequest, isSafeHttpHref } from '../lib/api';
import { copyTextToClipboard } from '../lib/clipboard';
import {
  formatQualityCeilingLabel,
  QUALITY_CEILING_OPTIONS,
} from '../lib/qualityProfile';
import {
  countDetailResources,
  filterDetailResources,
  isMagnetCandidate,
  resolveCandidateSource,
} from '../lib/reviewSource';
import { evaluateSubscriptionOverflow } from '../lib/subscriptionAnomaly';
import type {
  DetailResourceSearchResponse,
  DetailResourceSourceMeta,
  EmbyServerMode,
  LibraryRectifyTargetShow,
  MediaCategory,
  MediaRegion,
  MediaType,
  MikanBangumiSearchItem,
  MikanSubgroupMode,
  MikanSubgroupOption,
  PanSouItem,
  RankingItem,
  ResourceChannelFilter,
  ReviewSourceFilter,
  Subscription,
  SubscriptionQualityCeiling,
  TmdbEpisodeGroupSummary,
  WebPlaybackContextPayload,
} from '../types/cloudsub';
import { PosterArtwork } from './PosterArtwork';
import { ShowRectifySection } from './RectifyWorkbench';
import type { WebPlayTarget } from './WebPlayerModal';

interface MediaDetailModalProps {
  media: {
    tmdb_id: number;
    media_type: MediaType;
    title: string;
    year: string;
    poster?: string;
    overview?: string;
  } | null;
  subscription?: Subscription;
  initialPanel?: 'resources' | 'rules' | 'rectify';
  autoRectifyNonce?: number;
  serverMode?: EmbyServerMode;
  showStrmScrape?: boolean;
  mikanEnabled?: boolean;
  onClose: () => void;
  onPlayMedia?: (target: WebPlayTarget) => void;
  onRefresh: () => Promise<void>;
  onToast: (msg: string, tone?: 'info' | 'error') => void;
}

export function MediaDetailModal({
  media,
  subscription,
  initialPanel = 'resources',
  autoRectifyNonce = 0,
  serverMode = 'proxy',
  showStrmScrape = false,
  mikanEnabled = false,
  onClose,
  onPlayMedia,
  onRefresh,
  onToast,
}: MediaDetailModalProps) {
  const [detail, setDetail] = useState<RankingItem | null>(null);
  const [playCtx, setPlayCtx] = useState<WebPlaybackContextPayload | null>(null);
  const [pansouCandidates, setPansouCandidates] = useState<PanSouItem[]>([]);
  const [mikanCandidates, setMikanCandidates] = useState<PanSouItem[]>([]);
  const [searchedKeywords, setSearchedKeywords] = useState<string[]>([]);
  const [pansouMeta, setPansouMeta] = useState<DetailResourceSourceMeta | null>(null);
  const [mikanMeta, setMikanMeta] = useState<DetailResourceSourceMeta | null>(null);
  const [loadingPansou, setLoadingPansou] = useState(false);
  const [loadingMikan, setLoadingMikan] = useState(false);
  const [showAllPs, setShowAllPs] = useState(false);
  const [sourceView, setSourceView] = useState<ReviewSourceFilter>('all');
  const [pansouChannelFilter, setPansouChannelFilter] = useState<ResourceChannelFilter>('all');
  const [forceMikan, setForceMikan] = useState(false);
  const [pansouRefreshNonce, setPansouRefreshNonce] = useState(0);
  const [mikanRefreshNonce, setMikanRefreshNonce] = useState(0);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [activePanel, setActivePanel] = useState<'resources' | 'rules' | 'rectify'>(initialPanel);
  const [rectifyScanNonce, setRectifyScanNonce] = useState<number>(autoRectifyNonce);
  const subPanelAnchorRef = useRef<HTMLDivElement | null>(null);

  // Filter form state for existing subscription
  const [alias, setAlias] = useState('');
  const [includeWords, setIncludeWords] = useState('');
  const [excludeWords, setExcludeWords] = useState('');
  const [year, setYear] = useState('');
  const [yearStrict, setYearStrict] = useState(false);
  const [categoryOverride, setCategoryOverride] = useState<MediaCategory | ''>('');
  const [region, setRegion] = useState<MediaRegion>('华语');
  const [qualityCeiling, setQualityCeiling] = useState<SubscriptionQualityCeiling>('inherit');
  const [episodeGroupInput, setEpisodeGroupInput] = useState('');
  const [availableEpGroups, setAvailableEpGroups] = useState<TmdbEpisodeGroupSummary[]>([]);
  const [loadingEpGroups, setLoadingEpGroups] = useState(false);
  const [mikanBangumiInput, setMikanBangumiInput] = useState('');
  const [mikanBangumiTitle, setMikanBangumiTitle] = useState('');
  const [mikanSubgroupIds, setMikanSubgroupIds] = useState<string[]>([]);
  const [mikanSubgroupNames, setMikanSubgroupNames] = useState<string[]>([]);
  const [mikanSubgroupMode, setMikanSubgroupMode] = useState<MikanSubgroupMode>('prefer');
  const [mikanBangumiResults, setMikanBangumiResults] = useState<MikanBangumiSearchItem[]>([]);
  const [mikanSubgroupOptions, setMikanSubgroupOptions] = useState<MikanSubgroupOption[]>([]);
  const [loadingMikanSearch, setLoadingMikanSearch] = useState(false);
  const [loadingMikanSubgroups, setLoadingMikanSubgroups] = useState(false);

  useEffect(() => {
    if (!media) return;
    setDetail(null);
    setPlayCtx(null);
    apiRequest<{ item: RankingItem }>(`/api/tmdb?type=${media.media_type}&id=${media.tmdb_id}`)
      .then((res) => setDetail(res.item))
      .catch(() => setDetail(null));
    const qs = new URLSearchParams({
      tmdb_id: String(media.tmdb_id || 0),
      media_type: media.media_type,
      title: media.title || '',
      year: media.year || '',
    });
    apiRequest<WebPlaybackContextPayload>(`/api/web-play/context?${qs.toString()}`)
      .then((res) => setPlayCtx(res))
      .catch(() => setPlayCtx(null));
  }, [media]);

  useEffect(() => {
    if (!media) return;
    setActivePanel(initialPanel || 'resources');
    setRectifyScanNonce(autoRectifyNonce || 0);
    setSourceView('all');
    setPansouChannelFilter('all');
    setForceMikan(false);
    setPansouRefreshNonce(0);
    setMikanRefreshNonce(0);
    setPansouCandidates([]);
    setMikanCandidates([]);
    setPansouMeta(null);
    setMikanMeta(null);
  }, [media, initialPanel, autoRectifyNonce]);

  const rectifyTarget = useMemo<LibraryRectifyTargetShow | null>(() => {
    if (!media) return null;
    const resolvedTitle =
      detail?.title || subscription?.official || subscription?.title || media.title || `TMDB #${media.tmdb_id}`;
    return {
      tmdbId: media.tmdb_id,
      mediaType: media.media_type,
      title: resolvedTitle,
      year: detail?.year || media.year || '',
    };
  }, [media, detail?.title, detail?.year, subscription?.official, subscription?.title]);

  const effectivePanSouKw =
    detail?.title || subscription?.official || subscription?.title || media?.title || '';

  // Independent PanSou fetch (115 / Aliyun shares + PanSou magnets) — never blocked by Mikan latency
  useEffect(() => {
    if (!media || !effectivePanSouKw) return;
    let cancelled = false;
    setLoadingPansou(true);
    const qs = new URLSearchParams({
      kw: effectivePanSouKw,
      all: showAllPs ? '1' : '0',
      tmdb_id: String(media.tmdb_id || 0),
      media_type: media.media_type,
      include_pansou: '1',
      include_magnet: '1',
      include_mikan: '0',
    });
    if (subscription?.alias?.trim()) {
      qs.set('alias', subscription.alias.trim());
    }
    if (pansouRefreshNonce > 0) {
      qs.set('refresh', '1');
    }
    apiRequest<DetailResourceSearchResponse>(`/api/pansou?${qs.toString()}`)
      .then((res) => {
        if (!cancelled) {
          setPansouCandidates(res.items || []);
          setSearchedKeywords(Array.isArray(res.searched_keywords) ? res.searched_keywords : []);
          setPansouMeta(res.sources?.pansou || null);
        }
      })
      .catch((err) => {
        if (!cancelled) {
          setPansouCandidates([]);
          setSearchedKeywords([]);
          setPansouMeta({
            enabled: true,
            queried: true,
            ok: false,
            count: 0,
            error: (err as Error)?.message || 'PanSou 检索请求失败',
          });
        }
      })
      .finally(() => {
        if (!cancelled) setLoadingPansou(false);
      });
    return () => {
      cancelled = true;
    };
  }, [media, effectivePanSouKw, showAllPs, subscription?.alias, pansouRefreshNonce]);

  // Independent Mikan fetch (auto for anime when mikan_enable=true; manual trigger via forceMikan)
  useEffect(() => {
    if (!media || !effectivePanSouKw) return;
    let cancelled = false;
    setLoadingMikan(true);
    const qs = new URLSearchParams({
      kw: effectivePanSouKw,
      all: showAllPs ? '1' : '0',
      tmdb_id: String(media.tmdb_id || 0),
      media_type: media.media_type,
      include_pansou: '0',
      include_magnet: '0',
      include_mikan: forceMikan ? '1' : 'auto',
    });
    if (subscription?.alias?.trim()) {
      qs.set('alias', subscription.alias.trim());
    }
    if (mikanRefreshNonce > 0) {
      qs.set('refresh', '1');
    }
    apiRequest<DetailResourceSearchResponse>(`/api/pansou?${qs.toString()}`)
      .then((res) => {
        if (!cancelled) {
          setMikanCandidates(res.items || []);
          setMikanMeta(res.sources?.mikan || null);
        }
      })
      .catch((err) => {
        if (!cancelled) {
          setMikanCandidates([]);
          setMikanMeta({
            enabled: mikanEnabled,
            queried: true,
            ok: false,
            count: 0,
            error: (err as Error)?.message || 'Mikan 检索请求失败',
          });
        }
      })
      .finally(() => {
        if (!cancelled) setLoadingMikan(false);
      });
    return () => {
      cancelled = true;
    };
  }, [media, effectivePanSouKw, showAllPs, subscription?.alias, forceMikan, mikanRefreshNonce, mikanEnabled]);

  const pansouCounts = useMemo(
    () => countDetailResources(pansouCandidates, 'all').byChannel,
    [pansouCandidates]
  );

  const filteredPansouItems = useMemo(
    () => filterDetailResources(pansouCandidates, 'all', pansouChannelFilter),
    [pansouCandidates, pansouChannelFilter]
  );

  const sharePrefetchCandidates = useMemo(
    () => pansouCandidates.filter((c) => c.valid !== 'dead' && !isMagnetCandidate(c)).slice(0, 30),
    [pansouCandidates]
  );

  const totalResourceCount = pansouCandidates.length + mikanCandidates.length;

  useEffect(() => {
    if (subscription) {
      setAlias(subscription.alias || '');
      setIncludeWords(subscription.include_words || '');
      setExcludeWords(subscription.exclude_words || '');
      setYear(subscription.year || '');
      setYearStrict(Boolean(subscription.year_strict));
      setCategoryOverride(subscription.category_override || '');
      setRegion(subscription.region || '华语');
      setQualityCeiling(subscription.quality_ceiling || 'inherit');
      setEpisodeGroupInput(subscription.tmdb_episode_group_id || '');
      setAvailableEpGroups([]);
      setMikanBangumiInput(subscription.mikan_bangumi_id || '');
      setMikanBangumiTitle(subscription.mikan_bangumi_title || '');
      setMikanSubgroupIds(
        String(subscription.mikan_subgroup_ids || '')
          .split(/[,，\s]+/)
          .map((s) => s.trim())
          .filter((s) => /^\d{1,8}$/.test(s))
      );
      setMikanSubgroupNames(
        String(subscription.mikan_subgroup_names || '')
          .split(/[,，]+/)
          .map((s) => s.trim())
          .filter(Boolean)
      );
      setMikanSubgroupMode(subscription.mikan_subgroup_mode === 'only' ? 'only' : 'prefer');
      setMikanBangumiResults([]);
      setMikanSubgroupOptions([]);
    }
  }, [subscription]);

  if (!media) return null;

  const isDoubanSynthetic = media.tmdb_id >= 900_000_000;
  const isBangumiSynthetic = media.tmdb_id >= 800_000_000 && media.tmdb_id < 900_000_000;
  const isSyntheticId = isDoubanSynthetic || isBangumiSynthetic;
  const sourceHeaderTag = isDoubanSynthetic
    ? '豆瓣热播'
    : isBangumiSynthetic
      ? 'Bangumi 番剧'
      : `TMDB #${media.tmdb_id}`;
  const scoreLabelPrefix = isDoubanSynthetic ? '豆瓣' : isBangumiSynthetic ? 'BGM' : 'TMDB';

  const title = detail?.title || subscription?.official || subscription?.title || media.title || sourceHeaderTag;
  const poster = detail?.poster || subscription?.poster || media.poster || '';
  const overview = detail?.overview || subscription?.overview || media.overview || '暂无剧情简介。';

  const handleSubscribe = async () => {
    setBusyAction('sub');
    try {
      await apiRequest('/api/subscriptions', {
        method: 'POST',
        body: JSON.stringify({
          tmdb_id: media.tmdb_id,
          media_type: media.media_type,
          title,
          year: detail?.year || media.year,
          poster,
          overview,
          alias: detail?.original_title || '',
          genres: detail?.genres && detail.genres.length > 0 ? detail.genres : undefined,
          region: detail?.region,
        }),
      });
      onToast(`已订阅《${title}》并启动首次轮询`);
      await onRefresh();
    } catch (err) {
      onToast((err as Error).message, 'error');
    } finally {
      setBusyAction(null);
    }
  };

  const handlePollNow = async () => {
    if (!subscription) return;
    setBusyAction('poll');
    try {
      const res = await apiRequest<{ msg: string }>('/api/run', {
        method: 'POST',
        body: JSON.stringify({ id: subscription.id }),
      });
      onToast(res.msg);
      await onRefresh();
    } catch (err) {
      onToast((err as Error).message, 'error');
    } finally {
      setBusyAction(null);
    }
  };

  const handleTogglePause = async () => {
    if (!subscription) return;
    const nextStatus = subscription.status === 'paused' ? 'active' : 'paused';
    setBusyAction('pause');
    try {
      await apiRequest('/api/subscriptions/update', {
        method: 'POST',
        body: JSON.stringify({ id: subscription.id, status: nextStatus }),
      });
      onToast(nextStatus === 'paused' ? '已暂停轮询' : '已恢复追更');
      await onRefresh();
    } catch (err) {
      onToast((err as Error).message, 'error');
    } finally {
      setBusyAction(null);
    }
  };

  const handleDelete = async () => {
    if (!subscription) return;
    setBusyAction('delete');
    try {
      await apiRequest('/api/subscriptions/delete', {
        method: 'POST',
        body: JSON.stringify({ id: subscription.id }),
      });
      onToast(`已删除订阅《${title}》`);
      await onRefresh();
      onClose();
    } catch (err) {
      onToast((err as Error).message, 'error');
    } finally {
      setBusyAction(null);
    }
  };

  const handleFetchEpisodeGroups = async () => {
    if (!media || media.media_type !== 'tv') return;
    setLoadingEpGroups(true);
    try {
      const res = await apiRequest<{ ok: boolean; groups: TmdbEpisodeGroupSummary[]; msg?: string }>(
        `/api/tmdb/episode_groups?tmdb_id=${media.tmdb_id}`
      );
      const groups = Array.isArray(res.groups) ? res.groups : [];
      setAvailableEpGroups(groups);
      if (groups.length === 0) {
        onToast('TMDB 未返回该剧的剧集组，也可直接粘贴 TMDB 剧集组链接');
      }
    } catch (err) {
      onToast((err as Error).message, 'error');
    } finally {
      setLoadingEpGroups(false);
    }
  };

  const extractMikanBangumiIdClient = (raw: string): string => {
    const s = String(raw || '').trim();
    if (!s) return '';
    if (/^\d{1,8}$/.test(s)) return s;
    const m1 = s.match(/\/Home\/Bangumi\/(\d{1,8})(?:[/?#]|$)/i);
    if (m1) return m1[1];
    const m2 = s.match(/[?&]bangumiId=(\d{1,8})(?:[&#]|$)/i);
    if (m2) return m2[1];
    return '';
  };

  const handleSearchMikanBangumi = async () => {
    const kw = (effectivePanSouKw || title || '').trim();
    if (!kw) return;
    setLoadingMikanSearch(true);
    try {
      const res = await apiRequest<{ ok: boolean; items: MikanBangumiSearchItem[]; msg?: string }>(
        `/api/mikan/bangumi/search?kw=${encodeURIComponent(kw)}`,
        { timeoutMs: 135_000 }
      );
      const list = Array.isArray(res.items) ? res.items : [];
      setMikanBangumiResults(list);
      if (list.length === 0) {
        onToast('Mikan 未检索到对应番组，可手动粘贴 Mikan 番组链接或数字 ID');
      }
    } catch (err) {
      onToast((err as Error).message, 'error');
    } finally {
      setLoadingMikanSearch(false);
    }
  };

  const handleFetchMikanSubgroups = async (explicitId?: string) => {
    const cleanId = extractMikanBangumiIdClient(explicitId ?? mikanBangumiInput);
    if (!cleanId) {
      onToast('请先输入有效的 Mikan 番组数字 ID 或粘贴番组链接', 'error');
      return;
    }
    setLoadingMikanSubgroups(true);
    try {
      const res = await apiRequest<{
        ok: boolean;
        bangumiId: string;
        title: string;
        subgroups: MikanSubgroupOption[];
        msg?: string;
      }>(`/api/mikan/bangumi/${encodeURIComponent(cleanId)}/subgroups`, { timeoutMs: 135_000 });
      setMikanBangumiInput(res.bangumiId || cleanId);
      if (res.title) setMikanBangumiTitle(res.title);
      const list = Array.isArray(res.subgroups) ? res.subgroups : [];
      setMikanSubgroupOptions(list);
      if (list.length === 0) {
        onToast('未从该番组页面解析到字幕组列表');
      }
    } catch (err) {
      onToast((err as Error).message, 'error');
    } finally {
      setLoadingMikanSubgroups(false);
    }
  };

  const handleToggleMikanSubgroup = (sg: MikanSubgroupOption) => {
    const idx = mikanSubgroupIds.indexOf(sg.id);
    if (idx >= 0) {
      const nextIds = mikanSubgroupIds.filter((id) => id !== sg.id);
      const nextNames = mikanSubgroupNames.filter((n) => n !== sg.name);
      setMikanSubgroupIds(nextIds);
      setMikanSubgroupNames(nextNames);
    } else {
      const nextIds = [...mikanSubgroupIds, sg.id];
      const nextNames = mikanSubgroupNames.includes(sg.name)
        ? mikanSubgroupNames
        : [...mikanSubgroupNames, sg.name];
      setMikanSubgroupIds(nextIds);
      setMikanSubgroupNames(nextNames);
    }
  };

  const isAnimeForMikan =
    media.media_type === 'tv' &&
    (categoryOverride === '动漫' ||
      subscription?.category_override === '动漫' ||
      isBangumiSynthetic ||
      (subscription?.genres || detail?.genres || []).some((g) => /动画|动漫|番剧|animation|anime/i.test(g)));

  const handleSaveRules = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!subscription) return;
    setBusyAction('rules');
    try {
      const payload: Record<string, unknown> = {
        id: subscription.id,
        alias,
        include_words: includeWords,
        exclude_words: excludeWords,
        year,
        year_strict: yearStrict,
        category_override: categoryOverride,
        region,
        quality_ceiling: qualityCeiling,
      };
      if (media.media_type === 'tv' && !isSyntheticId) {
        payload.tmdb_episode_group_id = episodeGroupInput.trim();
      }
      if (isAnimeForMikan && mikanEnabled) {
        payload.mikan_bangumi_id = mikanBangumiInput.trim();
        payload.mikan_bangumi_title = mikanBangumiTitle.trim();
        payload.mikan_subgroup_ids = mikanSubgroupIds.join(',');
        payload.mikan_subgroup_names = mikanSubgroupNames.join(',');
        payload.mikan_subgroup_mode = mikanSubgroupMode;
      }
      const res = await apiRequest<{ ok: boolean; msg?: string }>('/api/subscriptions/update', {
        method: 'POST',
        body: JSON.stringify(payload),
      });
      onToast(res?.msg || '订阅筛选规则与归档分区已保存');
      await onRefresh();
    } catch (err) {
      onToast((err as Error).message, 'error');
    } finally {
      setBusyAction(null);
    }
  };

  const handleScrapeStrmNfo = async () => {
    if (!media) return;
    setBusyAction('strm_nfo');
    try {
      const res = await apiRequest<{ ok: boolean; msg: string }>('/api/strm/nfo/scrape-show', {
        method: 'POST',
        body: JSON.stringify({
          sub_id: subscription?.id || undefined,
          tmdb_id: media.tmdb_id,
          media_type: media.media_type,
          title,
          year: detail?.year || media.year,
          episode_group_id:
            media.media_type === 'tv'
              ? episodeGroupInput.trim() || subscription?.tmdb_episode_group_id || undefined
              : undefined,
          force: true,
          refresh_emby: true,
        }),
      });
      onToast(res.msg, res.ok ? 'info' : 'error');
    } catch (err) {
      onToast((err as Error).message, 'error');
    } finally {
      setBusyAction(null);
    }
  };

  const handleCopyMagnet = async (url: string) => {
    const res = await copyTextToClipboard(url);
    if (res.ok) {
      onToast('已复制磁力链接');
    } else {
      onToast('复制失败，请手动选中复制', 'error');
    }
  };

  const handleTransfer = async (item: PanSouItem) => {
    const isMagnet = isMagnetCandidate(item);
    const itemSource = resolveCandidateSource(item);
    setBusyAction(item.id);
    try {
      const res = await apiRequest<{ msg: string }>('/api/transfer', {
        method: 'POST',
        body: JSON.stringify({
          sub_id: subscription?.id || 0,
          tmdb_id: media.tmdb_id,
          media_type: media.media_type,
          title,
          year: detail?.year || media.year,
          genres:
            detail?.genres && detail.genres.length > 0 ? detail.genres : subscription?.genres || undefined,
          region: detail?.region || subscription?.region,
          cloud: isMagnet ? '115' : item.cloud,
          source: itemSource,
          url: item.url,
          pw: isMagnet ? '' : item.pw,
          note: item.note,
          score: item.score,
        }),
      });
      onToast(res.msg);
      await onRefresh();
    } catch (err) {
      onToast((err as Error).message, 'error');
    } finally {
      setBusyAction(null);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/60 p-4 backdrop-blur-xs"
      onClick={onClose}
      role="dialog"
      aria-modal="true"
      aria-label={title}
    >
      <div
        className="flex max-h-[90vh] w-full max-w-4xl flex-col overflow-hidden rounded-xl border border-slate-200 bg-white shadow-2xl dark:border-slate-800 dark:bg-slate-900"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Top bar */}
        <div className="flex items-center justify-between border-b border-slate-200 px-4 py-3 sm:px-6 sm:py-4 dark:border-slate-800">
          <div className="flex items-center gap-2 text-sm text-slate-500 dark:text-slate-400">
            <span>{media.media_type === 'movie' ? '电影详情' : '剧集详情'}</span>
            <span aria-hidden="true">/</span>
            <span className="font-mono tabular-nums">{sourceHeaderTag}</span>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg p-2 text-slate-500 transition-colors hover:bg-slate-100 hover:text-slate-900 dark:text-slate-400 dark:hover:bg-slate-800 dark:hover:text-slate-100"
            aria-label="关闭窗口"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Body */}
        <div className="flex-1 overflow-y-auto p-4 sm:p-6">
          <div className="flex flex-col gap-6 sm:flex-row">
            <PosterArtwork
              src={poster}
              title={title}
              year={detail?.year || media.year}
              mediaType={media.media_type}
              className="aspect-[3/4] w-36 shrink-0 rounded-lg border border-slate-200 dark:border-slate-800"
            />
            <div className="min-w-0 flex-1 space-y-4">
              <div>
                <h2 className="text-xl font-semibold tracking-tight text-slate-900 dark:text-slate-50">
                  {title}
                </h2>
                <div className="mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-slate-500 dark:text-slate-400">
                  <span className="font-mono tabular-nums">{detail?.year || media.year || '—'}</span>
                  <span aria-hidden="true">·</span>
                  <span>{media.media_type === 'movie' ? '电影' : '剧集'}</span>
                  {detail?.vote ? (
                    <>
                      <span aria-hidden="true">·</span>
                      <span className="font-mono tabular-nums">
                        {scoreLabelPrefix} {detail.vote.toFixed(1)}
                      </span>
                    </>
                  ) : null}
                  {detail?.genres && detail.genres.length > 0 ? (
                    <>
                      <span aria-hidden="true">·</span>
                      <span>{detail.genres.join(' / ')}</span>
                    </>
                  ) : null}
                  {detail?.runtime ? (
                    <>
                      <span aria-hidden="true">·</span>
                      <span className="font-mono tabular-nums">{detail.runtime} 分钟</span>
                    </>
                  ) : null}
                </div>
              </div>

              <p className="text-sm leading-relaxed text-slate-600 dark:text-slate-300">
                {overview}
              </p>

              {/* Episode Coverage Strip for Subscriptions */}
              {subscription && (() => {
                const subOverflow = evaluateSubscriptionOverflow(subscription);
                return (
                <div className="grid grid-cols-2 gap-4 border-y border-slate-200 py-3 sm:grid-cols-4 dark:border-slate-800">
                  <div>
                    <div className="text-xs text-slate-500 dark:text-slate-400">当前状态</div>
                    <div className="mt-0.5 text-sm font-medium text-slate-900 dark:text-slate-100">
                      {subscription.state_detail}
                    </div>
                  </div>
                  <div>
                    <div className="text-xs text-slate-500 dark:text-slate-400">库中已有 / 应有</div>
                    <div
                      className={`mt-0.5 flex flex-wrap items-center gap-1.5 font-mono text-sm font-medium tabular-nums ${
                        subOverflow.isOverflow
                          ? 'text-amber-600 dark:text-amber-400'
                          : 'text-slate-900 dark:text-slate-100'
                      }`}
                    >
                      <span>
                        {subscription.have_eps} / {subscription.total_eps} 集
                        {subOverflow.usedAiredCap &&
                        subOverflow.airedEps !== undefined &&
                        subOverflow.airedEps !== subscription.total_eps
                          ? `（已上线 ${subOverflow.airedEps} 集）`
                          : ''}
                      </span>
                      {subOverflow.isOverflow && (
                          <button
                            type="button"
                            onClick={() => setActivePanel('rules')}
                            className="rounded border border-amber-300 bg-amber-50 px-1.5 py-0.5 font-sans text-[11px] font-medium text-amber-800 hover:bg-amber-100 dark:border-amber-500/40 dark:bg-amber-500/15 dark:text-amber-200"
                          >
                            超集 +{subOverflow.extraEps} · 去绑剧集组
                          </button>
                        )}
                    </div>
                  </div>
                  <div>
                    <div className="text-xs text-slate-500 dark:text-slate-400">待补缺集</div>
                    <div
                      className={`mt-0.5 font-mono text-sm font-medium tabular-nums ${
                        subscription.missing_eps > 0
                          ? 'text-amber-600 dark:text-amber-400'
                          : 'text-emerald-600 dark:text-emerald-400'
                      }`}
                    >
                      {subscription.missing_eps} 集
                    </div>
                  </div>
                  <div>
                    <div className="text-xs text-slate-500 dark:text-slate-400">特别篇 (S0)</div>
                    <div className="mt-0.5 font-mono text-sm font-medium tabular-nums text-slate-900 dark:text-slate-100">
                      {subscription.special_eps} 集
                    </div>
                  </div>
                </div>
                );
              })()}

              {/* Action Controls */}
              <div className="flex flex-wrap items-center gap-2 pt-1">
                {onPlayMedia && (playCtx?.found || playCtx?.canTrialPlay) && (
                  <button
                    type="button"
                    onClick={() =>
                      onPlayMedia({
                        cloudId: playCtx?.titleId,
                        tmdbId: media.tmdb_id,
                        mediaType: media.media_type,
                        title,
                        year: detail?.year || media.year,
                        poster,
                        autoTrial: !playCtx?.found,
                        prefetchedCandidates:
                          !playCtx?.found && sharePrefetchCandidates.length > 0
                            ? sharePrefetchCandidates
                            : undefined,
                      })
                    }
                    className="inline-flex items-center gap-1.5 rounded-lg bg-sky-600 px-4 py-2 text-xs font-medium text-white transition-colors hover:bg-sky-500 whitespace-nowrap shrink-0"
                  >
                    <Play className="h-3.5 w-3.5" />
                    {playCtx?.found
                      ? playCtx.resumePositionSec && playCtx.resumePositionSec > 15
                        ? `继续播放 ${Math.floor(playCtx.resumePositionSec / 60)}:${String(playCtx.resumePositionSec % 60).padStart(2, '0')}`
                        : '立即播放'
                      : '网页试看点播'}
                  </button>
                )}
                {!subscription ? (
                  <button
                    type="button"
                    disabled={busyAction === 'sub'}
                    onClick={handleSubscribe}
                    className="inline-flex items-center gap-1.5 rounded-lg bg-slate-900 px-4 py-2 text-xs font-medium text-white transition-colors hover:bg-slate-800 disabled:opacity-50 whitespace-nowrap shrink-0 dark:bg-slate-800 dark:hover:bg-slate-700"
                  >
                    <Check className="h-3.5 w-3.5" />
                    {busyAction === 'sub' ? '订阅中…' : '一键订阅'}
                  </button>
                ) : (
                  <>
                    <button
                      type="button"
                      disabled={busyAction === 'poll'}
                      onClick={handlePollNow}
                      className="inline-flex items-center gap-1.5 rounded-lg bg-slate-900 px-4 py-2 text-xs font-medium text-white transition-colors hover:bg-slate-800 disabled:opacity-50 whitespace-nowrap shrink-0 dark:bg-sky-600 dark:hover:bg-sky-500"
                    >
                      <RefreshCw className={`h-3.5 w-3.5 ${busyAction === 'poll' ? 'animate-spin' : ''}`} />
                      立即轮询
                    </button>
                    <button
                      type="button"
                      disabled={busyAction === 'pause'}
                      onClick={handleTogglePause}
                      className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3.5 py-2 text-xs font-medium text-slate-700 transition-colors hover:bg-slate-50 whitespace-nowrap shrink-0 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700"
                    >
                      {subscription.status === 'paused' ? (
                        <>
                          <Play className="h-3.5 w-3.5" />
                          恢复追更
                        </>
                      ) : (
                        <>
                          <Pause className="h-3.5 w-3.5" />
                          暂停轮询
                        </>
                      )}
                    </button>
                    <button
                      type="button"
                      disabled={busyAction === 'delete'}
                      onClick={handleDelete}
                      className="inline-flex items-center gap-1.5 rounded-lg border border-rose-200 bg-white px-3.5 py-2 text-xs font-medium text-rose-600 transition-colors hover:bg-rose-50 whitespace-nowrap shrink-0 dark:border-rose-900/60 dark:bg-slate-900 dark:text-rose-400 dark:hover:bg-rose-950/50"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                      移除订阅
                    </button>
                  </>
                )}
                {showStrmScrape && (
                  <button
                    type="button"
                    disabled={busyAction === 'strm_nfo'}
                    onClick={() => void handleScrapeStrmNfo()}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-indigo-200 bg-indigo-50 px-3.5 py-2 text-xs font-medium text-indigo-700 transition-colors hover:bg-indigo-100 disabled:opacity-50 whitespace-nowrap shrink-0 dark:border-indigo-500/40 dark:bg-indigo-500/15 dark:text-indigo-200 dark:hover:bg-indigo-500/25"
                    title="对该片本地 STRM 目录生成标准 NFO 与海报/单集剧照（已绑剧集组自动按剧集组顺序刮削并通知 Emby 刷新）"
                  >
                    <Sparkles className={`h-3.5 w-3.5 ${busyAction === 'strm_nfo' ? 'animate-pulse' : ''}`} />
                    {busyAction === 'strm_nfo' ? '刮削中…' : 'STRM 刮削 NFO'}
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => {
                    setActivePanel('rectify');
                    setRectifyScanNonce((n) => n + 1);
                    requestAnimationFrame(() => {
                      subPanelAnchorRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
                    });
                  }}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-amber-200 bg-amber-50/70 px-3.5 py-2 text-xs font-medium text-amber-700 transition-colors hover:bg-amber-100 whitespace-nowrap shrink-0 dark:border-amber-500/30 dark:bg-amber-500/10 dark:text-amber-300 dark:hover:bg-amber-500/20"
                >
                  <ScanSearch className="h-3.5 w-3.5" />
                  单剧纠错扫描
                </button>
              </div>
            </div>
          </div>

          {/* Sub-navigation inside modal */}
          <div
            ref={subPanelAnchorRef}
            className="mt-6 flex flex-wrap items-center justify-between gap-2.5 border-b border-slate-200 pb-3 dark:border-slate-800"
          >
            <div className="flex max-w-full flex-wrap items-center gap-1 rounded-lg bg-slate-100 p-1 dark:bg-slate-800">
              <button
                type="button"
                onClick={() => setActivePanel('resources')}
                className={`inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-medium transition-colors whitespace-nowrap shrink-0 ${
                  activePanel === 'resources'
                    ? 'bg-white text-slate-900 shadow-xs dark:bg-slate-900 dark:text-slate-50'
                    : 'text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-100'
                }`}
              >
                <Search className="h-3.5 w-3.5" />
                网盘与磁力资源
                {totalResourceCount > 0 && (
                  <span className="font-mono text-[11px] tabular-nums opacity-75">
                    ({totalResourceCount})
                  </span>
                )}
              </button>
              {subscription && (
                <button
                  type="button"
                  onClick={() => setActivePanel('rules')}
                  className={`inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-medium transition-colors whitespace-nowrap shrink-0 ${
                    activePanel === 'rules'
                      ? 'bg-white text-slate-900 shadow-xs dark:bg-slate-900 dark:text-slate-50'
                      : 'text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-100'
                  }`}
                >
                  <SlidersHorizontal className="h-3.5 w-3.5" />
                  订阅筛选规则
                </button>
              )}
              <button
                type="button"
                onClick={() => setActivePanel('rectify')}
                className={`inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-medium transition-colors whitespace-nowrap shrink-0 ${
                  activePanel === 'rectify'
                    ? 'bg-white text-slate-900 shadow-xs dark:bg-slate-900 dark:text-slate-50'
                    : 'text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-100'
                }`}
              >
                <ScanSearch className="h-3.5 w-3.5" />
                单剧纠错
              </button>
            </div>

            {activePanel === 'resources' && (
              <div className="flex flex-wrap items-center gap-3 text-xs text-slate-600 dark:text-slate-400">
                {searchedKeywords.length > 1 && (
                  <span className="text-slate-500 dark:text-slate-400">
                    已同步检索：{searchedKeywords.join(' / ')}
                  </span>
                )}
                <label className="flex cursor-pointer items-center gap-2">
                  <input
                    type="checkbox"
                    checked={showAllPs}
                    onChange={(e) => setShowAllPs(e.target.checked)}
                    className="rounded border-slate-300 text-sky-600 focus:ring-sky-500"
                  />
                  显示已过滤噪声项
                </label>
                <button
                  type="button"
                  disabled={loadingPansou && loadingMikan}
                  onClick={() => {
                    setPansouRefreshNonce((n) => n + 1);
                    setMikanRefreshNonce((n) => n + 1);
                  }}
                  className="inline-flex items-center gap-1 rounded-md border border-slate-200 px-2.5 py-1 text-xs font-medium text-slate-600 transition-colors hover:bg-slate-50 hover:text-slate-900 disabled:opacity-50 dark:border-slate-700 dark:text-slate-300 dark:hover:bg-slate-800"
                >
                  <RefreshCw className={`h-3 w-3 ${loadingPansou || loadingMikan ? 'animate-spin' : ''}`} />
                  刷新
                </button>
              </div>
            )}
          </div>

          {activePanel === 'resources' ? (
            <div className="mt-4 space-y-4">
              {/* Source sub-view switcher: separated PanSou and Mikan views */}
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="inline-flex flex-wrap items-center gap-1 rounded-lg bg-slate-100 p-1 text-xs dark:bg-slate-800">
                  <button
                    type="button"
                    onClick={() => setSourceView('all')}
                    className={`rounded-md px-2.5 py-1 font-medium transition-colors whitespace-nowrap ${
                      sourceView === 'all'
                        ? 'bg-white text-slate-900 shadow-xs dark:bg-slate-900 dark:text-slate-50'
                        : 'text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-100'
                    }`}
                  >
                    全部来源 ({totalResourceCount})
                  </button>
                  <button
                    type="button"
                    onClick={() => setSourceView('pansou')}
                    className={`rounded-md px-2.5 py-1 font-medium transition-colors whitespace-nowrap ${
                      sourceView === 'pansou'
                        ? 'bg-sky-600 text-white shadow-xs'
                        : 'text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-100'
                    }`}
                  >
                    PanSou ({pansouCandidates.length})
                  </button>
                  <button
                    type="button"
                    onClick={() => setSourceView('mikan')}
                    className={`rounded-md px-2.5 py-1 font-medium transition-colors whitespace-nowrap ${
                      sourceView === 'mikan'
                        ? 'bg-violet-600 text-white shadow-xs'
                        : 'text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-100'
                    }`}
                  >
                    Mikan 蜜柑 ({mikanCandidates.length})
                  </button>
                </div>

                {Boolean(mikanMeta?.enabled ?? mikanEnabled) &&
                  !forceMikan &&
                  mikanMeta &&
                  !mikanMeta.queried && (
                    <button
                      type="button"
                      onClick={() => setForceMikan(true)}
                      className="inline-flex items-center gap-1.5 rounded-lg border border-violet-200 bg-violet-50 px-3 py-1.5 text-xs font-medium text-violet-700 transition-colors hover:bg-violet-100 whitespace-nowrap dark:border-violet-500/30 dark:bg-violet-500/10 dark:text-violet-300 dark:hover:bg-violet-500/20"
                    >
                      <Magnet className="h-3.5 w-3.5" />
                      手动检索 Mikan
                    </button>
                  )}
              </div>

              {/* Section 1: PanSou (115 / Aliyun / Magnet categorized) */}
              {(sourceView === 'all' || sourceView === 'pansou') && (
                <div className="overflow-hidden rounded-xl border border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-900/60">
                  <div className="flex flex-wrap items-center justify-between gap-2.5 border-b border-slate-200 bg-slate-50/70 px-4 py-2.5 dark:border-slate-800 dark:bg-slate-800/40">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="inline-flex items-center rounded border border-sky-200 bg-sky-50 px-2 py-0.5 text-[11px] font-semibold text-sky-700 dark:border-sky-500/30 dark:bg-sky-500/15 dark:text-sky-300">
                        PanSou
                      </span>
                      <span className="text-xs font-medium text-slate-700 dark:text-slate-200">
                        网盘与磁力资源
                      </span>
                      <span className="font-mono text-[11px] tabular-nums text-slate-500 dark:text-slate-400">
                        共 {pansouCounts.all} 条
                      </span>
                    </div>

                    {/* PanSou internal category tabs: 115 / Aliyun / Magnet */}
                    <div className="flex flex-wrap items-center gap-1 text-[11px]">
                      {(
                        [
                          { key: 'all', label: '全部', count: pansouCounts.all },
                          { key: '115', label: '115 网盘', count: pansouCounts['115'] },
                          { key: 'aliyun', label: '阿里云盘', count: pansouCounts.aliyun },
                          { key: 'magnet', label: '磁力链', count: pansouCounts.magnet },
                        ] as const
                      ).map((tab) => (
                        <button
                          key={tab.key}
                          type="button"
                          onClick={() => setPansouChannelFilter(tab.key)}
                          className={`rounded-md px-2 py-1 font-medium transition-colors whitespace-nowrap ${
                            pansouChannelFilter === tab.key
                              ? tab.key === 'magnet'
                                ? 'bg-violet-600 text-white'
                                : 'bg-slate-900 text-white dark:bg-sky-600'
                              : 'border border-slate-200 bg-white text-slate-600 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-300 dark:hover:bg-slate-800'
                          }`}
                        >
                          {tab.label} ({tab.count})
                        </button>
                      ))}
                    </div>
                  </div>

                  {pansouMeta?.error && (
                    <div className="flex flex-wrap items-center justify-between gap-2 border-b border-amber-200 bg-amber-50/80 px-4 py-2 text-xs text-amber-800 dark:border-amber-500/30 dark:bg-amber-500/10 dark:text-amber-200">
                      <span className="inline-flex items-center gap-1.5">
                        <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
                        PanSou 检索异常：{pansouMeta.error}
                      </span>
                      <button
                        type="button"
                        onClick={() => setPansouRefreshNonce((n) => n + 1)}
                        className="rounded border border-amber-300 bg-white px-2 py-0.5 text-[11px] font-medium text-amber-800 hover:bg-amber-100 dark:border-amber-500/40 dark:bg-slate-900 dark:text-amber-200"
                      >
                        重试 PanSou
                      </button>
                    </div>
                  )}

                  <div className="divide-y divide-slate-200 px-4 dark:divide-slate-800">
                    {loadingPansou ? (
                      <div className="py-8 text-center text-xs text-slate-500 dark:text-slate-400">
                        正在检索 PanSou（115 网盘、阿里云盘与磁力链）并核验分享链接有效性…
                      </div>
                    ) : pansouCandidates.length === 0 ? (
                      <div className="py-8 text-center text-xs text-slate-500 dark:text-slate-400">
                        {pansouMeta && !pansouMeta.enabled
                          ? '未配置 PanSou 地址，可在「系统设置 → 搜源」配置。'
                          : 'PanSou 暂无匹配资源，可勾选「显示已过滤噪声项」查看全部结果。'}
                      </div>
                    ) : filteredPansouItems.length === 0 ? (
                      <div className="py-8 text-center text-xs text-slate-500 dark:text-slate-400">
                        <div>
                          PanSou 当前分类（
                          {pansouChannelFilter === '115'
                            ? '115 网盘'
                            : pansouChannelFilter === 'aliyun'
                              ? '阿里云盘'
                              : '磁力链'}
                          ）暂无结果。
                        </div>
                        <button
                          type="button"
                          onClick={() => setPansouChannelFilter('all')}
                          className="mt-2.5 inline-flex items-center rounded-md border border-slate-200 px-2.5 py-1 text-xs font-medium text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:text-slate-200 dark:hover:bg-slate-800"
                        >
                          查看全部 PanSou 类型 ({pansouCounts.all})
                        </button>
                      </div>
                    ) : (
                      filteredPansouItems.map((item) => {
                        const isMagnet = isMagnetCandidate(item);
                        return (
                          <div
                            key={item.id}
                            className="flex flex-col justify-between gap-3 py-3.5 sm:flex-row sm:items-center"
                          >
                            <div className="min-w-0 flex-1 space-y-1">
                              <div
                                className="truncate text-sm font-medium text-slate-900 dark:text-slate-100"
                                title={item.note}
                              >
                                {item.note}
                              </div>
                              <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-slate-500 dark:text-slate-400">
                                <span
                                  className={`inline-flex items-center rounded border px-1.5 py-0.5 text-[10px] font-medium ${
                                    isMagnet
                                      ? 'border-violet-200 bg-violet-50 text-violet-700 dark:border-violet-500/30 dark:bg-violet-500/10 dark:text-violet-300'
                                      : item.cloud === '115'
                                        ? 'border-sky-200 bg-sky-50 text-sky-700 dark:border-sky-500/30 dark:bg-sky-500/10 dark:text-sky-300'
                                        : 'border-amber-200 bg-amber-50 text-amber-700 dark:border-amber-500/30 dark:bg-amber-500/10 dark:text-amber-300'
                                  }`}
                                >
                                  {isMagnet
                                    ? '磁力 · 115 云下载'
                                    : item.cloud === '115'
                                      ? '115 网盘'
                                      : '阿里云盘'}
                                </span>
                                {isMagnet ? (
                                  <span className="text-violet-600 dark:text-violet-300">磁力就绪</span>
                                ) : (
                                  <span
                                    className={
                                      item.valid === 'ok'
                                        ? 'text-emerald-600 dark:text-emerald-400'
                                        : item.valid === 'dead'
                                          ? 'text-rose-600 dark:text-rose-400'
                                          : 'text-amber-600 dark:text-amber-400'
                                    }
                                  >
                                    {item.valid === 'ok'
                                      ? '链接有效'
                                      : item.valid === 'dead'
                                        ? '链接失效'
                                        : '未验活'}
                                  </span>
                                )}
                                <span aria-hidden="true">·</span>
                                <span className="font-mono tabular-nums">
                                  匹配 {(item.score * 100).toFixed(0)}%
                                </span>
                                {item.size_gb ? (
                                  <>
                                    <span aria-hidden="true">·</span>
                                    <span className="font-mono tabular-nums">{item.size_gb} GB</span>
                                  </>
                                ) : null}
                                {item.datetime ? (
                                  <>
                                    <span aria-hidden="true">·</span>
                                    <span className="font-mono tabular-nums">{item.datetime}</span>
                                  </>
                                ) : null}
                                {!isMagnet && item.pw ? (
                                  <>
                                    <span aria-hidden="true">·</span>
                                    <span className="font-mono">提取码 {item.pw}</span>
                                  </>
                                ) : null}
                              </div>
                            </div>

                            <div className="flex items-center gap-2 shrink-0">
                              {isMagnet ? (
                                <>
                                  <button
                                    type="button"
                                    onClick={() => void handleCopyMagnet(item.url)}
                                    className="inline-flex items-center gap-1 rounded-lg border border-slate-200 px-3 py-1.5 text-xs font-medium text-slate-600 transition-colors hover:bg-slate-50 hover:text-slate-900 whitespace-nowrap dark:border-slate-700 dark:text-slate-300 dark:hover:bg-slate-800"
                                  >
                                    <Copy className="h-3.5 w-3.5" />
                                    复制磁力
                                  </button>
                                  <button
                                    type="button"
                                    disabled={busyAction === item.id}
                                    onClick={() => void handleTransfer(item)}
                                    className="inline-flex items-center gap-1 rounded-lg bg-violet-600 px-3.5 py-1.5 text-xs font-medium text-white transition-colors hover:bg-violet-500 disabled:cursor-not-allowed disabled:opacity-40 whitespace-nowrap"
                                  >
                                    <Download className="h-3.5 w-3.5" />
                                    {busyAction === item.id ? '提交中…' : '提交云下载'}
                                  </button>
                                </>
                              ) : (
                                <>
                                  {isSafeHttpHref(item.url) && (
                                    <a
                                      href={item.url}
                                      target="_blank"
                                      rel="noopener noreferrer"
                                      className="inline-flex items-center gap-1 rounded-lg border border-slate-200 px-3 py-1.5 text-xs font-medium text-slate-600 transition-colors hover:bg-slate-50 hover:text-slate-900 whitespace-nowrap dark:border-slate-700 dark:text-slate-300 dark:hover:bg-slate-800"
                                    >
                                      <ExternalLink className="h-3.5 w-3.5" />
                                      原链
                                    </a>
                                  )}
                                  <button
                                    type="button"
                                    disabled={item.valid === 'dead' || busyAction === item.id}
                                    onClick={() => void handleTransfer(item)}
                                    className="rounded-lg bg-slate-900 px-3.5 py-1.5 text-xs font-medium text-white transition-colors hover:bg-slate-800 disabled:cursor-not-allowed disabled:opacity-40 whitespace-nowrap dark:bg-sky-600 dark:hover:bg-sky-500"
                                  >
                                    {busyAction === item.id
                                      ? '转存中…'
                                      : item.cloud === 'aliyun'
                                        ? '秒传至 115'
                                        : '转存到 115'}
                                  </button>
                                </>
                              )}
                            </div>
                          </div>
                        );
                      })
                    )}
                  </div>
                </div>
              )}

              {/* Section 2: Mikan (Anime Magnet -> 115 Cloud Download) */}
              {(sourceView === 'all' || sourceView === 'mikan') && (
                <div className="overflow-hidden rounded-xl border border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-900/60">
                  <div className="flex flex-wrap items-center justify-between gap-2.5 border-b border-slate-200 bg-violet-50/40 px-4 py-2.5 dark:border-slate-800 dark:bg-violet-950/20">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="inline-flex items-center rounded border border-violet-200 bg-violet-50 px-2 py-0.5 text-[11px] font-semibold text-violet-700 dark:border-violet-500/30 dark:bg-violet-500/15 dark:text-violet-300">
                        Mikan 蜜柑
                      </span>
                      <span className="text-xs font-medium text-slate-700 dark:text-slate-200">
                        磁力资源 · 115 云下载
                      </span>
                      <span className="font-mono text-[11px] tabular-nums text-slate-500 dark:text-slate-400">
                        共 {mikanCandidates.length} 条
                      </span>
                    </div>

                    <div className="flex items-center gap-2">
                      {Boolean(mikanMeta?.enabled ?? mikanEnabled) &&
                        !forceMikan &&
                        mikanMeta &&
                        !mikanMeta.queried && (
                          <button
                            type="button"
                            onClick={() => setForceMikan(true)}
                            className="inline-flex items-center gap-1 rounded-md bg-violet-600 px-2.5 py-1 text-[11px] font-medium text-white transition-colors hover:bg-violet-500 whitespace-nowrap"
                          >
                            <Magnet className="h-3 w-3" />
                            手动检索 Mikan
                          </button>
                        )}
                      {Boolean(mikanMeta?.enabled ?? mikanEnabled) && mikanMeta?.queried && (
                        <button
                          type="button"
                          disabled={loadingMikan}
                          onClick={() => setMikanRefreshNonce((n) => n + 1)}
                          className="inline-flex items-center gap-1 rounded-md border border-violet-200 bg-white px-2.5 py-1 text-[11px] font-medium text-violet-700 transition-colors hover:bg-violet-50 disabled:opacity-50 dark:border-violet-500/30 dark:bg-slate-900 dark:text-violet-300"
                        >
                          <RefreshCw className={`h-3 w-3 ${loadingMikan ? 'animate-spin' : ''}`} />
                          刷新 Mikan
                        </button>
                      )}
                    </div>
                  </div>

                  {mikanMeta?.error && (
                    <div className="flex flex-wrap items-center justify-between gap-2 border-b border-amber-200 bg-amber-50/80 px-4 py-2 text-xs text-amber-800 dark:border-amber-500/30 dark:bg-amber-500/10 dark:text-amber-200">
                      <span className="inline-flex items-center gap-1.5">
                        <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
                        Mikan 检索异常：{mikanMeta.error}
                      </span>
                      <button
                        type="button"
                        onClick={() => setMikanRefreshNonce((n) => n + 1)}
                        className="rounded border border-amber-300 bg-white px-2 py-0.5 text-[11px] font-medium text-amber-800 hover:bg-amber-100 dark:border-amber-500/40 dark:bg-slate-900 dark:text-amber-200"
                      >
                        重试 Mikan
                      </button>
                    </div>
                  )}

                  <div className="divide-y divide-slate-200 px-4 dark:divide-slate-800">
                    {loadingMikan ? (
                      <div className="py-8 text-center text-xs text-slate-500 dark:text-slate-400">
                        正在检索 Mikan 蜜柑磁力源…
                      </div>
                    ) : !(mikanMeta?.enabled ?? mikanEnabled) ? (
                      <div className="py-6 text-center text-xs text-slate-500 dark:text-slate-400">
                        未开启 Mikan 搜源，请前往「系统设置 → 搜源」启用 Mikan 后即可直接检索动漫磁力。
                      </div>
                    ) : mikanMeta && !mikanMeta.queried ? (
                      <div className="py-6 text-center text-xs text-slate-500 dark:text-slate-400">
                        <div>
                          {mikanMeta.skipped_reason || '非动漫条目默认跳过 Mikan 自动检索，如需搜索可点击手动检索。'}
                        </div>
                        <button
                          type="button"
                          onClick={() => setForceMikan(true)}
                          className="mt-2.5 inline-flex items-center gap-1.5 rounded-lg border border-violet-200 bg-violet-50 px-3 py-1.5 text-xs font-medium text-violet-700 hover:bg-violet-100 dark:border-violet-500/30 dark:bg-violet-500/10 dark:text-violet-300"
                        >
                          <Magnet className="h-3.5 w-3.5" />
                          手动检索 Mikan
                        </button>
                      </div>
                    ) : mikanCandidates.length === 0 ? (
                      <div className="py-6 text-center text-xs text-slate-500 dark:text-slate-400">
                        Mikan 暂无匹配磁力资源{!showAllPs ? '，可勾选「显示已过滤噪声项」查看全部结果' : ''}。
                      </div>
                    ) : (
                      mikanCandidates.map((item) => (
                        <div
                          key={item.id}
                          className="flex flex-col justify-between gap-3 py-3.5 sm:flex-row sm:items-center"
                        >
                          <div className="min-w-0 flex-1 space-y-1">
                            <div
                              className="truncate text-sm font-medium text-slate-900 dark:text-slate-100"
                              title={item.note}
                            >
                              {item.note}
                            </div>
                            <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-slate-500 dark:text-slate-400">
                              <span className="inline-flex items-center rounded border border-violet-200 bg-violet-50 px-1.5 py-0.5 text-[10px] font-medium text-violet-700 dark:border-violet-500/30 dark:bg-violet-500/10 dark:text-violet-300">
                                磁力 · 115 云下载
                              </span>
                              <span className="text-violet-600 dark:text-violet-300">磁力就绪</span>
                              <span aria-hidden="true">·</span>
                              <span className="font-mono tabular-nums">
                                匹配 {(item.score * 100).toFixed(0)}%
                              </span>
                              {item.size_gb ? (
                                <>
                                  <span aria-hidden="true">·</span>
                                  <span className="font-mono tabular-nums">{item.size_gb} GB</span>
                                </>
                              ) : null}
                              {item.datetime ? (
                                <>
                                  <span aria-hidden="true">·</span>
                                  <span className="font-mono tabular-nums">{item.datetime}</span>
                                </>
                              ) : null}
                              {Array.isArray(item.tags) &&
                                item.tags
                                  .filter((t) => t !== 'Mikan')
                                  .slice(0, 4)
                                  .map((t) => (
                                    <span
                                      key={t}
                                      className="rounded bg-slate-100 px-1.5 py-0.5 font-mono text-[10px] text-slate-600 dark:bg-slate-800 dark:text-slate-300"
                                    >
                                      {t}
                                    </span>
                                  ))}
                            </div>
                          </div>

                          <div className="flex items-center gap-2 shrink-0">
                            <button
                              type="button"
                              onClick={() => void handleCopyMagnet(item.url)}
                              className="inline-flex items-center gap-1 rounded-lg border border-slate-200 px-3 py-1.5 text-xs font-medium text-slate-600 transition-colors hover:bg-slate-50 hover:text-slate-900 whitespace-nowrap dark:border-slate-700 dark:text-slate-300 dark:hover:bg-slate-800"
                            >
                              <Copy className="h-3.5 w-3.5" />
                              复制磁力
                            </button>
                            <button
                              type="button"
                              disabled={busyAction === item.id}
                              onClick={() => void handleTransfer(item)}
                              className="inline-flex items-center gap-1 rounded-lg bg-violet-600 px-3.5 py-1.5 text-xs font-medium text-white transition-colors hover:bg-violet-500 disabled:cursor-not-allowed disabled:opacity-40 whitespace-nowrap"
                            >
                              <Download className="h-3.5 w-3.5" />
                              {busyAction === item.id ? '提交中…' : '提交云下载'}
                            </button>
                          </div>
                        </div>
                      ))
                    )}
                  </div>
                </div>
              )}
            </div>
          ) : activePanel === 'rectify' && rectifyTarget ? (
            <ShowRectifySection
              key={`${media.media_type}:${media.tmdb_id}`}
              target={rectifyTarget}
              serverMode={serverMode}
              autoScanNonce={rectifyScanNonce}
              onRefresh={onRefresh}
              onToast={onToast}
            />
          ) : (
            <form onSubmit={handleSaveRules} className="mt-4 space-y-4">
              <div className="grid gap-4 sm:grid-cols-2">
                <label className="block space-y-1.5">
                  <span className="text-xs font-medium text-slate-700 dark:text-slate-300">
                    别名 / 副标题（逗号分隔）
                  </span>
                  <input
                    value={alias}
                    onChange={(e) => setAlias(e.target.value)}
                    placeholder="如：星海飞驰,年番4"
                    className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm text-slate-900 focus:border-sky-500 focus:outline-none dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100"
                  />
                </label>
                <label className="block space-y-1.5">
                  <span className="text-xs font-medium text-slate-700 dark:text-slate-300">
                    年份与年份核验
                  </span>
                  <div className="flex items-center gap-2">
                    <input
                      value={year}
                      onChange={(e) => setYear(e.target.value)}
                      placeholder="2024"
                      className="w-28 rounded-lg border border-slate-200 bg-white px-3 py-2 font-mono text-sm tabular-nums text-slate-900 focus:border-sky-500 focus:outline-none dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100"
                    />
                    <label className="flex cursor-pointer items-center gap-2 text-xs text-slate-600 dark:text-slate-300">
                      <input
                        type="checkbox"
                        checked={yearStrict}
                        onChange={(e) => setYearStrict(e.target.checked)}
                        className="rounded border-slate-300 text-sky-600 focus:ring-sky-500"
                      />
                      严格核对年份
                    </label>
                  </div>
                </label>
                <label className="block space-y-1.5">
                  <span className="text-xs font-medium text-slate-700 dark:text-slate-300">
                    必须包含词（留空不限）
                  </span>
                  <input
                    value={includeWords}
                    onChange={(e) => setIncludeWords(e.target.value)}
                    placeholder="如：4K,2160P"
                    className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm text-slate-900 focus:border-sky-500 focus:outline-none dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100"
                  />
                </label>
                <label className="block space-y-1.5">
                  <span className="text-xs font-medium text-slate-700 dark:text-slate-300">
                    本订阅排除词
                  </span>
                  <input
                    value={excludeWords}
                    onChange={(e) => setExcludeWords(e.target.value)}
                    placeholder="如：预告,解说,枪版"
                    className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm text-slate-900 focus:border-sky-500 focus:outline-none dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100"
                  />
                </label>
                <label className="block space-y-1.5">
                  <span className="text-xs font-medium text-slate-700 dark:text-slate-300">
                    归档一级分类（国漫/动画可手动锁定）
                  </span>
                  <select
                    value={categoryOverride}
                    onChange={(e) => setCategoryOverride(e.target.value as MediaCategory | '')}
                    className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm text-slate-900 focus:border-sky-500 focus:outline-none dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100"
                  >
                    <option value="">自动识别（TMDB 流派 + 国漫特征）</option>
                    <option value="动漫">动漫</option>
                    <option value="剧集">剧集</option>
                    <option value="电影">电影</option>
                    <option value="纪录片">纪录片</option>
                  </select>
                </label>
                <label className="block space-y-1.5">
                  <span className="text-xs font-medium text-slate-700 dark:text-slate-300">
                    产地二级分区（决定国产动画 / 日漫 / 国产剧等）
                  </span>
                  <select
                    value={region}
                    onChange={(e) => setRegion(e.target.value as MediaRegion)}
                    className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm text-slate-900 focus:border-sky-500 focus:outline-none dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100"
                  >
                    <option value="华语">华语（国产动画 / 国产剧 / 华语电影）</option>
                    <option value="日韩">日韩（日本动漫 / 日韩剧 / 日韩电影）</option>
                    <option value="欧美">欧美（欧美动画 / 欧美剧 / 欧美电影）</option>
                    <option value="其他">其他</option>
                  </select>
                </label>

                <label className="block space-y-1.5 sm:col-span-2">
                  <span className="text-xs font-medium text-slate-700 dark:text-slate-300">
                    画质洗版封顶档位（达标即毕业停止洗版）
                  </span>
                  <div className="flex flex-wrap items-center gap-2">
                    <select
                      value={qualityCeiling}
                      onChange={(e) => setQualityCeiling(e.target.value as SubscriptionQualityCeiling)}
                      className="min-w-[220px] flex-1 rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm text-slate-900 focus:border-sky-500 focus:outline-none dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100"
                    >
                      <option value="inherit">继承全局分类默认（推荐）</option>
                      {QUALITY_CEILING_OPTIONS.map((opt) => (
                        <option key={opt.value} value={opt.value}>
                          {opt.label}
                        </option>
                      ))}
                    </select>
                    {subscription?.status === 'done' && (
                      <button
                        type="button"
                        disabled={busyAction === 'graduate'}
                        onClick={async () => {
                          if (!subscription) return;
                          setBusyAction('graduate');
                          try {
                            const nextVal = !subscription.upgrade_graduated;
                            await apiRequest('/api/subscriptions/update', {
                              method: 'POST',
                              body: JSON.stringify({
                                id: subscription.id,
                                upgrade_graduated: nextVal,
                              }),
                            });
                            onToast(
                              nextVal
                                ? `已手动标记《${title}》画质毕业（停止洗版轮询）`
                                : `已重置《${title}》毕业状态，恢复洗版追踪`
                            );
                            await onRefresh();
                          } catch (err) {
                            onToast((err as Error).message, 'error');
                          } finally {
                            setBusyAction(null);
                          }
                        }}
                        className="rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800"
                      >
                        {subscription.upgrade_graduated ? '重置毕业（重新洗版）' : '手动标记毕业'}
                      </button>
                    )}
                  </div>
                  {subscription?.status === 'done' && (
                    <p className="text-[11px] text-slate-500 dark:text-slate-400">
                      当前状态：
                      {subscription.upgrade_graduated
                        ? `已毕业（${subscription.upgrade_graduated_reason || formatQualityCeilingLabel(subscription.quality_ceiling)}）`
                        : typeof subscription.upgrade_total_eps === 'number' && subscription.upgrade_total_eps > 0
                          ? `洗版追踪中（${subscription.upgrade_reached_eps ?? 0}/${subscription.upgrade_total_eps} 集已达标）`
                          : '洗版追踪中'}
                    </p>
                  )}
                </label>

                {media.media_type === 'tv' && !isSyntheticId && (
                  <div className="space-y-2 rounded-lg border border-slate-200 bg-slate-50/70 p-3 sm:col-span-2 dark:border-slate-800 dark:bg-slate-950/60">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div>
                        <div className="text-xs font-medium text-slate-800 dark:text-slate-200">
                          TMDB 剧集组分季（覆盖默认分季与总集数）
                        </div>
                        <p className="mt-0.5 text-[11px] text-slate-500 dark:text-slate-400">
                          当 TMDB 默认分季与实际播出版不符（如《灵笼》默认 24 集、按剧集组应为 S01 16 集 + S02 12 集 = 28 集）时，可粘贴剧集组链接或一键拉取绑定。
                        </p>
                      </div>
                      <div className="flex items-center gap-1.5">
                        <button
                          type="button"
                          disabled={loadingEpGroups}
                          onClick={handleFetchEpisodeGroups}
                          className="inline-flex items-center gap-1 rounded-md border border-slate-200 bg-white px-2.5 py-1 text-xs font-medium text-slate-700 transition-colors hover:bg-slate-100 disabled:opacity-50 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800"
                        >
                          <RefreshCw className={`h-3 w-3 ${loadingEpGroups ? 'animate-spin' : ''}`} />
                          {loadingEpGroups ? '拉取中…' : '拉取剧集组'}
                        </button>
                        {(episodeGroupInput.trim() || subscription?.tmdb_episode_group_id) && (
                          <button
                            type="button"
                            onClick={() => setEpisodeGroupInput('')}
                            className="rounded-md border border-slate-200 bg-white px-2.5 py-1 text-xs font-medium text-slate-600 transition-colors hover:bg-slate-100 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-300 dark:hover:bg-slate-800"
                          >
                            恢复默认分季
                          </button>
                        )}
                        {showStrmScrape && (
                          <button
                            type="button"
                            disabled={busyAction === 'strm_nfo'}
                            onClick={() => void handleScrapeStrmNfo()}
                            className="inline-flex items-center gap-1 rounded-md border border-indigo-200 bg-indigo-50 px-2.5 py-1 text-xs font-medium text-indigo-700 transition-colors hover:bg-indigo-100 disabled:opacity-50 dark:border-indigo-500/40 dark:bg-indigo-500/15 dark:text-indigo-200 dark:hover:bg-indigo-500/25"
                            title="立即按当前剧集组生成本地 STRM NFO 与单集剧照，并通知 Emby 刷新"
                          >
                            <Sparkles className="h-3 w-3" />
                            {busyAction === 'strm_nfo' ? '刮削中…' : '按此刮削 NFO'}
                          </button>
                        )}
                      </div>
                    </div>

                    <input
                      value={episodeGroupInput}
                      onChange={(e) => setEpisodeGroupInput(e.target.value)}
                      placeholder="粘贴 TMDB 剧集组链接或 24 位 ID，如 https://www.themoviedb.org/tv/.../episode_group/613b1e83..."
                      className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 font-mono text-xs text-slate-900 focus:border-sky-500 focus:outline-none dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100"
                    />

                    {availableEpGroups.length > 0 && (
                      <div className="flex flex-wrap gap-1.5 pt-0.5">
                        {availableEpGroups.map((g) => {
                          const selected = episodeGroupInput.trim().includes(g.id);
                          return (
                            <button
                              key={g.id}
                              type="button"
                              onClick={() => setEpisodeGroupInput(g.id)}
                              className={`rounded-md border px-2.5 py-1 text-left text-xs transition-colors ${
                                selected
                                  ? 'border-sky-500 bg-sky-50 text-sky-800 dark:border-sky-500 dark:bg-sky-950/60 dark:text-sky-200'
                                  : 'border-slate-200 bg-white text-slate-700 hover:border-slate-300 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-300 dark:hover:bg-slate-800'
                              }`}
                            >
                              <span className="font-medium">{g.name}</span>
                              <span className="ml-1.5 font-mono text-[11px] opacity-75">
                                {g.group_count} 组 / {g.episode_count} 集
                              </span>
                            </button>
                          );
                        })}
                      </div>
                    )}

                    {subscription && (
                      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[11px] text-slate-600 dark:text-slate-400">
                        <span>
                          当前生效：
                          {subscription.tmdb_episode_group_id
                            ? `剧集组「${subscription.tmdb_episode_group_name || subscription.tmdb_episode_group_id}」`
                            : 'TMDB 默认分季'}
                        </span>
                        {subscription.season_map && subscription.season_map.length > 0 && (
                          <span className="font-mono tabular-nums text-slate-500 dark:text-slate-400">
                            {subscription.season_map
                              .filter((s) => s.season_number > 0)
                              .map((s) => `S${String(s.season_number).padStart(2, '0')}:${s.episode_count}集`)
                              .join(' · ')}{' '}
                            （共 {subscription.total_eps} 集）
                          </span>
                        )}
                      </div>
                    )}
                  </div>
                )}

                {isAnimeForMikan && mikanEnabled && (
                  <div className="space-y-2.5 rounded-lg border border-violet-200/80 bg-violet-50/40 p-3 sm:col-span-2 dark:border-violet-500/30 dark:bg-violet-950/20">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div>
                        <div className="text-xs font-medium text-slate-800 dark:text-slate-200">
                          Mikan 番组与字幕组分组（精准全季 RSS）
                        </div>
                        <p className="mt-0.5 text-[11px] text-slate-500 dark:text-slate-400">
                          绑定 Mikan 番组 ID 与偏好字幕组后，轮询与资源页将直连单组全季 RSS，不受关键词搜索条数截断与同名异番干扰。
                        </p>
                      </div>
                      <div className="flex flex-wrap items-center gap-1.5">
                        <button
                          type="button"
                          disabled={loadingMikanSearch}
                          onClick={() => void handleSearchMikanBangumi()}
                          className="inline-flex items-center gap-1 rounded-md border border-violet-200 bg-white px-2.5 py-1 text-xs font-medium text-violet-700 transition-colors hover:bg-violet-50 disabled:opacity-50 dark:border-violet-500/40 dark:bg-slate-900 dark:text-violet-300 dark:hover:bg-violet-950/40"
                        >
                          <Search className={`h-3 w-3 ${loadingMikanSearch ? 'animate-pulse' : ''}`} />
                          {loadingMikanSearch ? '检索中…' : '检索 Mikan 番组'}
                        </button>
                        <button
                          type="button"
                          disabled={loadingMikanSubgroups || !mikanBangumiInput.trim()}
                          onClick={() => void handleFetchMikanSubgroups()}
                          className="inline-flex items-center gap-1 rounded-md border border-slate-200 bg-white px-2.5 py-1 text-xs font-medium text-slate-700 transition-colors hover:bg-slate-100 disabled:opacity-50 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800"
                        >
                          <RefreshCw className={`h-3 w-3 ${loadingMikanSubgroups ? 'animate-spin' : ''}`} />
                          {loadingMikanSubgroups ? '拉取中…' : '拉取字幕组'}
                        </button>
                        {(mikanBangumiInput.trim() ||
                          mikanSubgroupIds.length > 0 ||
                          mikanSubgroupNames.length > 0 ||
                          subscription?.mikan_bangumi_id) && (
                          <button
                            type="button"
                            onClick={() => {
                              setMikanBangumiInput('');
                              setMikanBangumiTitle('');
                              setMikanSubgroupIds([]);
                              setMikanSubgroupNames([]);
                              setMikanSubgroupOptions([]);
                            }}
                            className="rounded-md border border-slate-200 bg-white px-2.5 py-1 text-xs font-medium text-slate-600 transition-colors hover:bg-slate-100 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-300 dark:hover:bg-slate-800"
                          >
                            清除绑定
                          </button>
                        )}
                      </div>
                    </div>

                    <input
                      value={mikanBangumiInput}
                      onChange={(e) => setMikanBangumiInput(e.target.value)}
                      placeholder="粘贴 Mikan 番组链接或数字 ID，如 4059 或 https://mikanani.me/Home/Bangumi/4059"
                      className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 font-mono text-xs text-slate-900 focus:border-violet-500 focus:outline-none dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100"
                    />

                    {mikanBangumiResults.length > 0 && (
                      <div className="space-y-1">
                        <div className="text-[11px] font-medium text-slate-600 dark:text-slate-400">
                          点击选定番组并自动拉取字幕组：
                        </div>
                        <div className="flex flex-wrap gap-1.5">
                          {mikanBangumiResults.map((b) => {
                            const selected = extractMikanBangumiIdClient(mikanBangumiInput) === b.bangumiId;
                            return (
                              <button
                                key={b.bangumiId}
                                type="button"
                                onClick={() => {
                                  setMikanBangumiInput(b.bangumiId);
                                  setMikanBangumiTitle(b.title);
                                  setMikanSubgroupIds([]);
                                  setMikanSubgroupNames([]);
                                  void handleFetchMikanSubgroups(b.bangumiId);
                                }}
                                className={`rounded-md border px-2.5 py-1 text-left text-xs transition-colors ${
                                  selected
                                    ? 'border-violet-500 bg-violet-100 text-violet-900 dark:border-violet-400 dark:bg-violet-500/25 dark:text-violet-100'
                                    : 'border-slate-200 bg-white text-slate-700 hover:border-violet-300 hover:bg-violet-50/60 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-300 dark:hover:bg-slate-800'
                                }`}
                              >
                                <span className="font-medium">{b.title}</span>
                                <span className="ml-1.5 font-mono text-[11px] opacity-70">#{b.bangumiId}</span>
                              </button>
                            );
                          })}
                        </div>
                      </div>
                    )}

                    {mikanSubgroupOptions.length > 0 && (
                      <div className="space-y-1">
                        <div className="text-[11px] font-medium text-slate-600 dark:text-slate-400">
                          可选字幕组（支持多选，按点击顺序优先）：
                        </div>
                        <div className="flex flex-wrap gap-1.5">
                          {mikanSubgroupOptions.map((sg) => {
                            const selected = mikanSubgroupIds.includes(sg.id);
                            return (
                              <button
                                key={sg.id}
                                type="button"
                                onClick={() => handleToggleMikanSubgroup(sg)}
                                className={`inline-flex items-center gap-1 rounded-md border px-2.5 py-1 text-xs transition-colors ${
                                  selected
                                    ? 'border-violet-500 bg-violet-100 font-medium text-violet-900 dark:border-violet-400 dark:bg-violet-500/25 dark:text-violet-100'
                                    : 'border-slate-200 bg-white text-slate-700 hover:border-violet-300 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-300'
                                }`}
                              >
                                {selected && <Check className="h-3 w-3" />}
                                <span>{sg.name}</span>
                                {sg.updatedAt && (
                                  <span className="font-mono text-[10px] opacity-65">{sg.updatedAt}</span>
                                )}
                              </button>
                            );
                          })}
                        </div>
                      </div>
                    )}

                    <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
                      <div className="flex flex-wrap items-center gap-2 text-xs">
                        <span className="text-[11px] font-medium text-slate-600 dark:text-slate-400">
                          字幕组策略：
                        </span>
                        <label className="inline-flex cursor-pointer items-center gap-1 text-xs text-slate-700 dark:text-slate-200">
                          <input
                            type="radio"
                            name={`mikan-sg-mode-${subscription?.id ?? media.tmdb_id}`}
                            checked={mikanSubgroupMode === 'prefer'}
                            onChange={() => setMikanSubgroupMode('prefer')}
                            className="text-violet-600 focus:ring-violet-500"
                          />
                          偏好优先（推荐，缺集自动兜底）
                        </label>
                        <label className="inline-flex cursor-pointer items-center gap-1 text-xs text-slate-700 dark:text-slate-200">
                          <input
                            type="radio"
                            name={`mikan-sg-mode-${subscription?.id ?? media.tmdb_id}`}
                            checked={mikanSubgroupMode === 'only'}
                            onChange={() => setMikanSubgroupMode('only')}
                            className="text-violet-600 focus:ring-violet-500"
                          />
                          仅限所选字幕组
                        </label>
                      </div>
                      {(mikanSubgroupNames.length > 0 || mikanBangumiTitle || subscription?.mikan_bangumi_id) && (
                        <div className="text-[11px] text-slate-600 dark:text-slate-400">
                          {mikanBangumiInput.trim()
                            ? `番组 #${extractMikanBangumiIdClient(mikanBangumiInput) || mikanBangumiInput.trim()}${mikanBangumiTitle ? `「${mikanBangumiTitle}」` : ''}`
                            : '未绑定番组'}
                          {mikanSubgroupNames.length > 0 && ` · 已选：${mikanSubgroupNames.join('、')}`}
                        </div>
                      )}
                    </div>
                  </div>
                )}
              </div>
              <div className="flex flex-wrap items-center justify-between gap-3 pt-2">
                <p className="text-xs text-slate-500 dark:text-slate-400">
                  {isSyntheticId
                    ? '若已配置 TMDB API Key，加入订阅时会自动桥接并补齐标准分集与 TMDB 编号。'
                    : (
                      <>
                        资源标题包含 <code className="font-mono">tmdb={media.tmdb_id}</code> 时将直接命中最高优先级。
                      </>
                    )}
                </p>
                <button
                  type="submit"
                  disabled={busyAction === 'rules'}
                  className="rounded-lg bg-slate-900 px-4 py-2 text-xs font-medium text-white transition-colors hover:bg-slate-800 disabled:opacity-50 whitespace-nowrap dark:bg-sky-600 dark:hover:bg-sky-500"
                >
                  {busyAction === 'rules' ? '保存中…' : '保存筛选规则'}
                </button>
              </div>
            </form>
          )}
        </div>
      </div>
    </div>
  );
}
