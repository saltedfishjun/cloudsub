import { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  Award,
  Calendar as CalendarIcon,
  CheckCircle2,
  ChevronUp,
  FolderSearch,
  Layers,
  Link2,
  List,
  Loader2,
  Pause,
  Play,
  RefreshCw,
  ScanSearch,
  Search,
  Send,
  SlidersHorizontal,
  Sparkles,
  X,
} from 'lucide-react';
import { apiRequest, formatRelative } from '../lib/api';
import { formatPollingTierBadge } from '../lib/pollingTier';
import { evaluateSubscriptionOverflow, isSubscriptionAnomaly } from '../lib/subscriptionAnomaly';
import type {
  EmbyServerMode,
  ManualShareInspectResult,
  RankingItem,
  SafeConfig,
  Subscription,
} from '../types/cloudsub';
import { PosterArtwork } from './PosterArtwork';
import { ShowRectifySection } from './RectifyWorkbench';
import { SubscriptionCalendarView } from './SubscriptionCalendarView';

interface SubscriptionsViewProps {
  mode?: 'active' | 'done' | 'all';
  anomalyJumpNonce?: number;
  serverMode?: EmbyServerMode;
  doneAction?: SafeConfig['done_action'];
  pollIntervalMin?: number;
  publicUrl?: string;
  extTokenCount?: number;
  subs: Subscription[];
  suspectSubIds?: Set<number>;
  onSelectSub: (sub: Subscription) => void;
  onSelectSubRules?: (sub: Subscription) => void;
  onScrapeStrmSub?: (sub: Subscription) => Promise<void> | void;
  onPlaySub?: (sub: Subscription) => void;
  onPollSub: (id: number) => Promise<void>;
  onTogglePause: (sub: Subscription) => Promise<void>;
  onSyncLibrary: () => Promise<void>;
  onGoToRankings: () => void;
  onRefresh: () => Promise<void>;
  onToast: (msg: string, tone?: 'info' | 'error') => void;
}

function parseSharePaste(raw: string): {
  url: string;
  pw: string;
  cloud: '115' | 'aliyun';
} {
  const urlMatch = raw.match(/https?:\/\/[^\s"'<>，。；）)\]]+/i);
  const url = urlMatch ? urlMatch[0].trim() : raw.trim();
  const cloud: '115' | 'aliyun' = /alipan|aliyundrive/i.test(url) ? 'aliyun' : '115';

  let pw = '';
  const qPw = url.match(/[?&](?:password|pwd|code)=([A-Za-z0-9]{4,8})/i);
  if (qPw?.[1]) {
    pw = qPw[1];
  } else {
    const txtPw = raw.match(/(?:提取码|访问码|密码|pwd|code)\s*[:：=]?\s*([A-Za-z0-9]{4,8})/i);
    if (txtPw?.[1]) pw = txtPw[1];
  }

  return { url, pw, cloud };
}

export function SubscriptionsView({
  mode = 'active',
  anomalyJumpNonce = 0,
  serverMode = 'proxy',
  doneAction = 'keep',
  pollIntervalMin = 30,
  publicUrl = '',
  extTokenCount = 0,
  subs,
  suspectSubIds,
  onSelectSub,
  onSelectSubRules,
  onScrapeStrmSub,
  onPlaySub,
  onPollSub,
  onTogglePause,
  onSyncLibrary,
  onGoToRankings,
  onRefresh,
  onToast,
}: SubscriptionsViewProps) {
  const [viewMode, setViewMode] = useState<'list' | 'calendar'>('list');
  const [statusTab, setStatusTab] = useState<'active' | 'done' | 'all'>(mode);
  const [kw, setKw] = useState('');
  const [sourceFilter, setSourceFilter] = useState<'all' | 'panel' | 'emby_favorite' | 'emby_watch' | 'emby_no_source'>('all');
  const [onlyAnomaly, setOnlyAnomaly] = useState(false);
  const [sortBy, setSortBy] = useState<'time_desc' | 'missing_desc' | 'title_asc'>('time_desc');
  const [pollingId, setPollingId] = useState<number | null>(null);
  const [expandedRectifySubId, setExpandedRectifySubId] = useState<number | null>(null);
  const [rectifyAutoScanNonce, setRectifyAutoScanNonce] = useState(0);
  const [scrapingNfoId, setScrapingNfoId] = useState<number | null>(null);
  const [syncing, setSyncing] = useState(false);

  useEffect(() => {
    if (anomalyJumpNonce > 0) {
      setViewMode('list');
      setStatusTab('all');
      setOnlyAnomaly(true);
    }
  }, [anomalyJumpNonce]);

  // Manual share-link feed modal state
  const [feedOpen, setFeedOpen] = useState(false);
  const [feedSubId, setFeedSubId] = useState<number>(0);
  const [feedRaw, setFeedRaw] = useState('');
  const [feedUrl, setFeedUrl] = useState('');
  const [feedPw, setFeedPw] = useState('');
  const [feedCloud, setFeedCloud] = useState<'115' | 'aliyun'>('115');
  const [feedNote, setFeedNote] = useState('');
  const [feeding, setFeeding] = useState(false);
  const [inspectingFeed, setInspectingFeed] = useState(false);
  const [feedInspect, setFeedInspect] = useState<ManualShareInspectResult | null>(null);
  const [feedBundleMode, setFeedBundleMode] = useState<'split_pending' | 'archive_all'>('split_pending');
  const [feedAutoSubscribe, setFeedAutoSubscribe] = useState(false);
  const [manualTmdbPick, setManualTmdbPick] = useState<{
    tmdb_id: number;
    media_type: 'movie' | 'tv';
    title: string;
    year: string;
    poster?: string;
    genres?: string[];
    region?: Subscription['region'];
    overview?: string;
  } | null>(null);
  const [tmdbSearchKw, setTmdbSearchKw] = useState('');
  const [tmdbSearchLoading, setTmdbSearchLoading] = useState(false);
  const [tmdbSearchResults, setTmdbSearchResults] = useState<RankingItem[]>([]);

  const openFeedModal = (sub?: Subscription) => {
    setFeedSubId(sub?.id || 0);
    setFeedRaw('');
    setFeedUrl('');
    setFeedPw('');
    setFeedCloud('115');
    setFeedNote('');
    setFeedInspect(null);
    setFeedBundleMode('split_pending');
    setFeedAutoSubscribe(false);
    setManualTmdbPick(null);
    setTmdbSearchKw('');
    setTmdbSearchResults([]);
    setFeedOpen(true);
  };

  const handlePasteChange = (val: string) => {
    setFeedRaw(val);
    const parsed = parseSharePaste(val);
    setFeedUrl(parsed.url);
    setFeedCloud(parsed.cloud);
    if (parsed.pw) setFeedPw(parsed.pw);
    setFeedInspect(null);
    setManualTmdbPick(null);
  };

  const handleInspectFeedLink = async () => {
    const cleanUrl = feedUrl.trim();
    if (!cleanUrl) {
      onToast('请先粘贴有效的 115 或阿里云盘分享链接', 'error');
      return;
    }
    setInspectingFeed(true);
    setManualTmdbPick(null);
    try {
      const res = await apiRequest<ManualShareInspectResult>('/api/transfer/inspect', {
        method: 'POST',
        body: JSON.stringify({
          cloud: feedCloud,
          url: cleanUrl,
          pw: feedPw.trim(),
          note: feedNote.trim(),
        }),
      });
      setFeedInspect(res);
      if (res.primaryWork?.matchedSubId && feedSubId === 0) {
        setFeedSubId(res.primaryWork.matchedSubId);
      }
      if (res.primaryWork && !res.primaryWork.tmdbId) {
        setTmdbSearchKw(res.primaryWork.cleanedTitle || res.shareTitle || '');
      }
      onToast(res.msg);
    } catch (err) {
      onToast((err as Error).message, 'error');
    } finally {
      setInspectingFeed(false);
    }
  };

  const handleManualTmdbSearch = async () => {
    const q = tmdbSearchKw.trim();
    if (!q) return;
    setTmdbSearchLoading(true);
    try {
      const res = await apiRequest<{ items?: RankingItem[] }>(
        `/api/search?kw=${encodeURIComponent(q)}&kind=multi`
      );
      setTmdbSearchResults((res.items || []).slice(0, 8));
    } catch (err) {
      onToast((err as Error).message, 'error');
    } finally {
      setTmdbSearchLoading(false);
    }
  };

  const handleFeedSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleanUrl = feedUrl.trim();
    if (!cleanUrl) {
      onToast('请粘贴有效的 115 或阿里云盘分享链接', 'error');
      return;
    }
    const targetSub = subs.find((s) => s.id === feedSubId);
    const pickedTmdb = manualTmdbPick || (feedInspect?.primaryWork?.tmdbId
      ? {
          tmdb_id: feedInspect.primaryWork.tmdbId,
          media_type: feedInspect.primaryWork.mediaType,
          title: feedInspect.primaryWork.tmdbTitle || feedInspect.primaryWork.cleanedTitle,
          year: feedInspect.primaryWork.tmdbYear || feedInspect.primaryWork.year || '',
          poster: feedInspect.primaryWork.tmdbPoster,
          genres: feedInspect.primaryWork.tmdbGenres,
          region: feedInspect.primaryWork.tmdbRegion,
          overview: feedInspect.primaryWork.tmdbOverview,
        }
      : null);

    setFeeding(true);
    try {
      const res = await apiRequest<{ ok: boolean; msg: string }>('/api/transfer', {
        method: 'POST',
        body: JSON.stringify({
          sub_id: targetSub?.id || 0,
          tmdb_id: targetSub?.tmdb_id || pickedTmdb?.tmdb_id,
          media_type: targetSub?.media_type || pickedTmdb?.media_type,
          title: targetSub ? targetSub.official || targetSub.title : pickedTmdb?.title || '',
          year: targetSub?.year || pickedTmdb?.year || '',
          genres: targetSub?.genres || pickedTmdb?.genres,
          region: targetSub?.region || pickedTmdb?.region,
          poster: targetSub?.poster || pickedTmdb?.poster,
          overview: targetSub?.overview || pickedTmdb?.overview,
          cloud: feedCloud,
          url: cleanUrl,
          pw: feedPw.trim(),
          note: feedNote.trim() || (targetSub ? `${targetSub.official || targetSub.title} 手动喂链` : feedInspect?.shareTitle || ''),
          auto_subscribe: !targetSub && feedAutoSubscribe,
          bundle_mode: !targetSub && feedInspect?.isMultiWorkBundle ? feedBundleMode : '',
          score: 0.96,
        }),
      });
      onToast(res.msg || '手动喂链全流程处理完成');
      setFeedOpen(false);
      await onRefresh();
    } catch (err) {
      const msg = (err as Error).message;
      onToast(msg, 'error');
      // If server reports TMDB could not be auto-locked, auto-trigger inspect to show the TMDB picker
      if (/手动选定|未能自动锁定|缺少真实片名/.test(msg) && !feedInspect) {
        void handleInspectFeedLink();
      }
    } finally {
      setFeeding(false);
    }
  };

  const activeCount = useMemo(() => subs.filter((s) => s.status === 'active').length, [subs]);
  const doneCount = useMemo(() => subs.filter((s) => s.status !== 'active').length, [subs]);

  const isSubAnomaly = (s: Subscription): boolean => isSubscriptionAnomaly(s, suspectSubIds);

  const anomalyCount = useMemo(() => {
    return subs.filter((s) => {
      if (statusTab === 'active' && s.status !== 'active') return false;
      if (statusTab === 'done' && s.status === 'active') return false;
      return isSubAnomaly(s);
    }).length;
  }, [subs, statusTab, suspectSubIds]);

  const filtered = useMemo(() => {
    const base = subs.filter((s) => {
      if (statusTab === 'active' && s.status !== 'active') return false;
      if (statusTab === 'done' && s.status === 'active') return false;
      if (onlyAnomaly && !isSubAnomaly(s)) return false;
      const src = s.sub_source || 'manual';
      if (sourceFilter === 'panel') return src === 'manual' || src === 'instant';
      if (sourceFilter !== 'all') return src === sourceFilter;
      return true;
    });
    const q = kw.trim().toLowerCase();
    const matched = q
      ? base.filter((s) => {
          const hay = [s.title, s.official, s.year, s.tmdb_id, s.alias, s.state_detail, s.py, s.pyi]
            .filter(Boolean)
            .join(' ')
            .toLowerCase();
          return q.split(/\s+/).every((part) => hay.includes(part));
        })
      : base;

    return matched.slice().sort((a, b) => {
      if (sortBy === 'missing_desc') return b.missing_eps - a.missing_eps;
      if (sortBy === 'title_asc') {
        const ta = a.official || a.title || `TMDB #${a.tmdb_id}`;
        const tb = b.official || b.title || `TMDB #${b.tmdb_id}`;
        return ta.localeCompare(tb, 'zh-CN');
      }
      return b.created_at - a.created_at;
    });
  }, [subs, statusTab, kw, sourceFilter, onlyAnomaly, sortBy, suspectSubIds]);

  const handleToggleInlineRectify = (e: React.MouseEvent, sub: Subscription) => {
    e.stopPropagation();
    if (expandedRectifySubId === sub.id) {
      setExpandedRectifySubId(null);
      return;
    }
    setExpandedRectifySubId(sub.id);
    setRectifyAutoScanNonce((n) => n + 1);
  };

  const handlePoll = async (e: React.MouseEvent, id: number) => {
    e.stopPropagation();
    setPollingId(id);
    try {
      await onPollSub(id);
    } finally {
      setPollingId(null);
    }
  };

  const handleSync = async () => {
    setSyncing(true);
    try {
      await onSyncLibrary();
    } finally {
      setSyncing(false);
    }
  };

  return (
    <div className="min-w-0 space-y-5">
      {/* Top Bar: List / Calendar Dual-View Switch + Status Tabs + Actions */}
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex flex-wrap items-center gap-2">
          {/* B1: List / Calendar Switch */}
          <div className="inline-flex items-center gap-1 rounded-lg bg-slate-100 p-1 dark:bg-slate-800/80">
            <button
              type="button"
              onClick={() => setViewMode('list')}
              className={`inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-medium transition-colors whitespace-nowrap ${
                viewMode === 'list'
                  ? 'bg-white text-slate-900 shadow-xs dark:bg-slate-900 dark:text-slate-50'
                  : 'text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-100'
              }`}
            >
              <List className="h-3.5 w-3.5" />
              列表
            </button>
            <button
              type="button"
              onClick={() => setViewMode('calendar')}
              className={`inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-medium transition-colors whitespace-nowrap ${
                viewMode === 'calendar'
                  ? 'bg-white text-slate-900 shadow-xs dark:bg-slate-900 dark:text-slate-50'
                  : 'text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-100'
              }`}
            >
              <CalendarIcon className="h-3.5 w-3.5" />
              追更日历
            </button>
          </div>

          {viewMode === 'list' && (
            <div className="flex w-fit max-w-full flex-wrap items-center gap-1 rounded-lg bg-slate-100 p-1 dark:bg-slate-800/80">
              {(
                [
                  { key: 'active', label: `追更中 (${activeCount})` },
                  { key: 'done', label: `已完结 / 暂停 (${doneCount})` },
                  { key: 'all', label: `全部 (${subs.length})` },
                ] as const
              ).map((item) => (
                <button
                  key={item.key}
                  type="button"
                  onClick={() => setStatusTab(item.key)}
                  className={`rounded-md px-3.5 py-1.5 text-xs font-medium transition-colors whitespace-nowrap ${
                    statusTab === item.key
                      ? 'bg-white text-slate-900 shadow-xs dark:bg-slate-900 dark:text-slate-50'
                      : 'text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-100'
                  }`}
                >
                  {item.label}
                </button>
              ))}
            </div>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={() => openFeedModal()}
            className="inline-flex items-center gap-1.5 rounded-lg bg-slate-900 px-3.5 py-2 text-xs font-medium text-white transition-colors hover:bg-slate-800 whitespace-nowrap shrink-0 dark:bg-sky-600 dark:hover:bg-sky-500"
          >
            <Link2 className="h-3.5 w-3.5" />
            手动喂链转存
          </button>
          <button
            type="button"
            disabled={syncing}
            onClick={handleSync}
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3.5 py-2 text-xs font-medium text-slate-700 transition-colors hover:bg-slate-50 disabled:opacity-50 whitespace-nowrap shrink-0 dark:border-slate-800 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${syncing ? 'animate-spin' : ''}`} />
            {syncing ? '正在对账 Emby…' : '刷新 Emby 库索引'}
          </button>
        </div>
      </div>

      {viewMode === 'calendar' ? (
        <SubscriptionCalendarView
          subs={subs}
          publicUrl={publicUrl}
          extTokenCount={extTokenCount}
          onSelectSub={onSelectSub}
          onPollSub={onPollSub}
          onToast={onToast}
        />
      ) : (
      <>
      {/* Filter & Search Toolbar */}
      <div className="flex min-w-0 flex-wrap items-center gap-2 sm:flex-nowrap">
        <div className="relative min-w-0 flex-1 sm:max-w-sm">
          <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
          <input
            value={kw}
            onChange={(e) => setKw(e.target.value)}
            placeholder="按片名、别名、年份或 TMDB ID 筛选…"
            className="w-full rounded-lg border border-slate-200 bg-white py-2 pl-9 pr-3 text-sm text-slate-900 placeholder:text-slate-400 focus:border-sky-500 focus:outline-none dark:border-slate-800 dark:bg-slate-900 dark:text-slate-100"
          />
        </div>
        <select
          value={sourceFilter}
          onChange={(e) => setSourceFilter(e.target.value as typeof sourceFilter)}
          aria-label="订阅来源筛选"
          className="shrink-0 rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs font-medium text-slate-700 focus:border-sky-500 focus:outline-none dark:border-slate-800 dark:bg-slate-900 dark:text-slate-200"
        >
          <option value="all">全部来源</option>
          <option value="panel">面板直接订阅</option>
          <option value="emby_favorite">Emby ❤️ 收藏</option>
          <option value="emby_watch">Emby 试看转正</option>
          <option value="emby_no_source">Emby 无源点播</option>
        </select>
        <select
          value={sortBy}
          onChange={(e) => setSortBy(e.target.value as typeof sortBy)}
          aria-label="排序方式"
          className="shrink-0 rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs font-medium text-slate-700 focus:border-sky-500 focus:outline-none dark:border-slate-800 dark:bg-slate-900 dark:text-slate-200"
        >
          <option value="time_desc">最近加入</option>
          <option value="missing_desc">缺集优先</option>
          <option value="title_asc">片名 A-Z</option>
        </select>
        <button
          type="button"
          onClick={() => setOnlyAnomaly((v) => !v)}
          className={`inline-flex items-center gap-1.5 rounded-lg border px-3 py-2 text-xs font-medium transition-colors whitespace-nowrap shrink-0 ${
            onlyAnomaly
              ? 'border-amber-400 bg-amber-50 text-amber-800 dark:border-amber-500/60 dark:bg-amber-500/15 dark:text-amber-200'
              : anomalyCount > 0
                ? 'border-amber-200 bg-white text-amber-700 hover:bg-amber-50/70 dark:border-amber-500/30 dark:bg-slate-900 dark:text-amber-300 dark:hover:bg-amber-500/10'
                : 'border-slate-200 bg-white text-slate-600 hover:bg-slate-50 dark:border-slate-800 dark:bg-slate-900 dark:text-slate-300 dark:hover:bg-slate-800'
          }`}
          title="筛选超集异常、待整改、疑似误判或无源的订阅"
        >
          <AlertTriangle className="h-3.5 w-3.5" />
          仅看异常{anomalyCount > 0 ? ` (${anomalyCount})` : ''}
        </button>
      </div>

      {/* Content */}
      {filtered.length === 0 ? (
        <div className="rounded-xl border border-slate-200 bg-white py-16 text-center dark:border-slate-800 dark:bg-slate-900">
          <p className="text-sm font-medium text-slate-900 dark:text-slate-100">
            {kw || onlyAnomaly
              ? '没有匹配的订阅条目'
              : statusTab === 'active'
                ? '当前没有追更中的订阅'
                : statusTab === 'done'
                  ? '暂无已完结或暂停的订阅'
                  : '暂无任何订阅'}
          </p>
          <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
            {onlyAnomaly
              ? '当前分组下没有检测到超集、待整改或疑似误判的异常订阅。'
              : statusTab === 'done'
                ? '当剧集全部入库齐集后会自动归入此处，并按长周期洗版检索。'
                : '前往热门榜单或检索 TMDB 一键添加订阅。'}
          </p>
          {onlyAnomaly ? (
            <button
              type="button"
              onClick={() => setOnlyAnomaly(false)}
              className="mt-4 rounded-lg border border-slate-200 bg-white px-4 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200"
            >
              显示全部订阅
            </button>
          ) : (
            statusTab !== 'done' && !kw && (
              <button
                type="button"
                onClick={onGoToRankings}
                className="mt-4 rounded-lg bg-slate-900 px-4 py-2 text-xs font-medium text-white hover:bg-slate-800 dark:bg-sky-600 dark:hover:bg-sky-500"
              >
                前往热门榜单
              </button>
            )
          )}
        </div>
      ) : (
        <div className="overflow-hidden rounded-xl border border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-900">
          <div className="divide-y divide-slate-200 dark:divide-slate-800">
            {filtered.map((sub) => {
              const displayTitle = (sub.official || sub.title || '').trim() || `TMDB #${sub.tmdb_id}`;
              const pct = sub.total_eps > 0 ? Math.min(100, Math.round((sub.have_eps / sub.total_eps) * 100)) : 0;
              const overflowEval = evaluateSubscriptionOverflow(sub);
              const isOverflow = overflowEval.isOverflow;
              const needsFix = (sub.state_detail || '').includes('整改') || isOverflow;
              const isRectifyOpen = expandedRectifySubId === sub.id;
              return (
                <div key={sub.id}>
                  <div
                    onClick={() => onSelectSub(sub)}
                    className={`group flex cursor-pointer flex-col gap-4 p-4 transition-colors sm:flex-row sm:items-center ${
                      isRectifyOpen
                        ? 'bg-amber-50/40 dark:bg-amber-500/5'
                        : 'hover:bg-slate-50/80 dark:hover:bg-slate-800/40'
                    }`}
                  >
                  <PosterArtwork
                    src={sub.poster}
                    title={displayTitle}
                    year={sub.year}
                    mediaType={sub.media_type}
                    compact
                    className="aspect-[3/4] w-14 shrink-0 rounded-md border border-slate-200 dark:border-slate-800"
                  />

                  <div className="min-w-0 flex-1 space-y-1.5">
                    <div className="flex flex-wrap items-baseline gap-x-2.5 gap-y-1">
                      <h3 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                        {displayTitle}
                      </h3>
                      <span className="font-mono text-xs tabular-nums text-slate-500 dark:text-slate-400">
                        {sub.year || '—'} · TMDB #{sub.tmdb_id}
                      </span>
                      <span className="text-xs text-slate-400 dark:text-slate-500">
                        ·{' '}
                        {sub.sub_source === 'emby_favorite'
                          ? 'Emby 收藏'
                          : sub.sub_source === 'emby_watch'
                            ? 'Emby 试看转正'
                            : sub.sub_source === 'emby_no_source'
                              ? 'Emby 无源点播'
                              : sub.sub_source === 'instant'
                                ? '点播订阅'
                                : '面板订阅'}
                      </span>
                      <span
                        className={`text-xs font-medium ${
                          needsFix
                            ? 'text-amber-600 dark:text-amber-400'
                            : sub.status === 'done'
                              ? 'text-emerald-600 dark:text-emerald-400'
                              : sub.status === 'paused'
                                ? 'text-slate-500 dark:text-slate-400'
                                : 'text-sky-600 dark:text-sky-400'
                        }`}
                      >
                        {sub.state_detail}
                      </span>
                      {sub.tmdb_episode_group_id && (
                        <span className="rounded border border-sky-200 bg-sky-50 px-1.5 py-0.5 text-[11px] font-medium text-sky-700 dark:border-sky-500/30 dark:bg-sky-500/10 dark:text-sky-300">
                          已绑剧集组
                        </span>
                      )}
                      {sub.status === 'active' && sub.polling_tier && (
                        <span
                          className={`rounded border px-1.5 py-0.5 text-[11px] font-medium ${
                            sub.polling_tier === 'T1' || sub.polling_tier === 'T2'
                              ? 'border-sky-200 bg-sky-50 text-sky-700 dark:border-sky-500/30 dark:bg-sky-500/10 dark:text-sky-300'
                              : sub.polling_tier === 'T3' || sub.polling_tier === 'T4'
                                ? 'border-slate-200 bg-slate-100 text-slate-600 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-300'
                                : 'border-amber-200 bg-amber-50 text-amber-700 dark:border-amber-500/30 dark:bg-amber-500/10 dark:text-amber-300'
                          }`}
                          title={
                            sub.next_air_date
                              ? `下集排期：${sub.next_air_ep ? `${sub.next_air_ep} · ` : ''}${sub.next_air_date}`
                              : undefined
                          }
                        >
                          {formatPollingTierBadge(sub.polling_tier, pollIntervalMin)}
                        </span>
                      )}
                      {sub.status === 'done' && doneAction === 'keep' && (
                        sub.upgrade_graduated ? (
                          <span
                            className="inline-flex items-center gap-1 rounded border border-emerald-200 bg-emerald-50 px-1.5 py-0.5 text-[11px] font-medium text-emerald-700 dark:border-emerald-500/30 dark:bg-emerald-500/15 dark:text-emerald-300"
                            title={sub.upgrade_graduated_reason || '已达到洗版画质上限，停止自动洗版轮询'}
                          >
                            <Award className="h-3 w-3" />
                            已毕业
                          </span>
                        ) : typeof sub.upgrade_total_eps === 'number' && sub.upgrade_total_eps > 0 ? (
                          <span
                            className="rounded border border-indigo-200 bg-indigo-50 px-1.5 py-0.5 font-mono text-[11px] font-medium text-indigo-700 dark:border-indigo-500/30 dark:bg-indigo-500/10 dark:text-indigo-300"
                            title="当前已达到目标画质上限的集数进度"
                          >
                            洗版进度 {sub.upgrade_reached_eps ?? 0}/{sub.upgrade_total_eps} 集达标
                          </span>
                        ) : null
                      )}
                      {isOverflow && (
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            if (onSelectSubRules) {
                              onSelectSubRules(sub);
                            } else {
                              onSelectSub(sub);
                            }
                          }}
                          title={
                            overflowEval.usedAiredCap
                              ? `库内已有 ${sub.have_eps} 集，超过 TMDB 实际已上线集数上限（已上线 ${overflowEval.allowedMaxEps} 集 / 计划 ${sub.total_eps} 集），点击排查多出集数或绑定剧集组`
                              : '库内集数超过 TMDB 标准季集数，点击前往规则页绑定 TMDB 剧集组或排查多出集数'
                          }
                          className="inline-flex items-center gap-1 rounded border border-amber-300 bg-amber-50 px-1.5 py-0.5 text-[11px] font-medium text-amber-800 hover:bg-amber-100 dark:border-amber-500/40 dark:bg-amber-500/15 dark:text-amber-200 dark:hover:bg-amber-500/25"
                        >
                          <AlertTriangle className="h-3 w-3" />
                          超集 {sub.have_eps}/{overflowEval.allowedMaxEps}
                          {overflowEval.usedAiredCap && overflowEval.allowedMaxEps !== sub.total_eps ? '（已上线）' : ''} · 绑剧集组
                        </button>
                      )}
                    </div>

                    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-slate-500 dark:text-slate-400">
                      <span>{sub.media_type === 'movie' ? '电影' : '剧集'}</span>
                      {sub.alias ? (
                        <>
                          <span aria-hidden="true">·</span>
                          <span className="truncate max-w-xs">别名: {sub.alias}</span>
                        </>
                      ) : null}
                      {sub.include_words ? (
                        <>
                          <span aria-hidden="true">·</span>
                          <span>必含: {sub.include_words}</span>
                        </>
                      ) : null}
                      <span aria-hidden="true">·</span>
                      <span className="tabular-nums">上次轮询 {formatRelative(sub.last_poll_at)}</span>
                      {sub.status === 'active' && sub.next_air_date && (
                        <>
                          <span aria-hidden="true">·</span>
                          <span className="font-mono tabular-nums text-sky-600 dark:text-sky-400">
                            下集 {sub.next_air_ep ? `${sub.next_air_ep} · ` : ''}
                            {sub.next_air_date.slice(5)}
                          </span>
                        </>
                      )}
                    </div>

                    {/* Slim Episode Coverage Bar */}
                    <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 pt-0.5">
                      <div className="h-1.5 w-28 overflow-hidden rounded-full bg-slate-100 sm:w-40 dark:bg-slate-800">
                        <div
                          className={`h-full rounded-full transition-all ${
                            pct === 100
                              ? 'bg-emerald-500'
                              : needsFix
                                ? 'bg-amber-500'
                                : 'bg-sky-600'
                          }`}
                          style={{ width: `${pct}%` }}
                        />
                      </div>
                      <span className="font-mono text-xs tabular-nums text-slate-600 dark:text-slate-400">
                        {sub.have_eps}/{sub.total_eps} 集 ({pct}%)
                        {sub.special_eps > 0 ? ` · S0 ${sub.special_eps} 集` : ''}
                      </span>
                    </div>
                  </div>

                  {/* Row Actions */}
                  <div className="flex flex-wrap items-center gap-2 shrink-0">
                    {onPlaySub && sub.have_eps > 0 && (
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          onPlaySub(sub);
                        }}
                        className="inline-flex items-center gap-1 rounded-lg border border-sky-200 bg-sky-50 px-3 py-1.5 text-xs font-medium text-sky-700 transition-colors hover:bg-sky-100 whitespace-nowrap shrink-0 dark:border-sky-800/60 dark:bg-sky-950/50 dark:text-sky-300 dark:hover:bg-sky-900/60"
                      >
                        <Play className="h-3.5 w-3.5" />
                        播放
                      </button>
                    )}
                    <button
                      type="button"
                      disabled={pollingId === sub.id}
                      onClick={(e) => handlePoll(e, sub.id)}
                      className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 transition-colors hover:bg-slate-50 whitespace-nowrap dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700"
                    >
                      <RefreshCw className={`h-3.5 w-3.5 ${pollingId === sub.id ? 'animate-spin' : ''}`} />
                      轮询
                    </button>
                    {onScrapeStrmSub && sub.have_eps > 0 && (
                      <button
                        type="button"
                        disabled={scrapingNfoId === sub.id}
                        onClick={async (e) => {
                          e.stopPropagation();
                          setScrapingNfoId(sub.id);
                          try {
                            await onScrapeStrmSub(sub);
                          } finally {
                            setScrapingNfoId(null);
                          }
                        }}
                        className="inline-flex items-center gap-1 rounded-lg border border-indigo-200 bg-indigo-50/70 px-2.5 py-1.5 text-xs font-medium text-indigo-700 transition-colors hover:bg-indigo-100 disabled:opacity-50 whitespace-nowrap dark:border-indigo-500/30 dark:bg-indigo-500/10 dark:text-indigo-300 dark:hover:bg-indigo-500/20"
                        title={
                          sub.tmdb_episode_group_id
                            ? '按已绑定的 TMDB 剧集组单独刮削该剧本地 STRM NFO 与剧照并刷新 Emby'
                            : '单独刮削该剧本地 STRM NFO 与海报/剧照并刷新 Emby'
                        }
                      >
                        {scrapingNfoId === sub.id ? (
                          <Loader2 className="h-3.5 w-3.5 animate-spin" />
                        ) : (
                          <Sparkles className="h-3.5 w-3.5" />
                        )}
                        刮削
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={(e) => handleToggleInlineRectify(e, sub)}
                      aria-expanded={isRectifyOpen}
                      className={`inline-flex items-center gap-1 rounded-lg border px-2.5 py-1.5 text-xs font-medium transition-colors whitespace-nowrap ${
                        isRectifyOpen
                          ? 'border-amber-400 bg-amber-100 text-amber-800 dark:border-amber-500/60 dark:bg-amber-500/20 dark:text-amber-200'
                          : 'border-amber-200 bg-amber-50/70 text-amber-700 hover:bg-amber-100 dark:border-amber-500/30 dark:bg-amber-500/10 dark:text-amber-300 dark:hover:bg-amber-500/20'
                      }`}
                      title={
                        isRectifyOpen
                          ? '收起内联单剧纠错面板'
                          : '在当前行展开单剧纠错扫描（自动定位目录并检测错集、重复集、季错位）'
                      }
                    >
                      {isRectifyOpen ? (
                        <ChevronUp className="h-3.5 w-3.5" />
                      ) : (
                        <ScanSearch className="h-3.5 w-3.5" />
                      )}
                      {isRectifyOpen ? '收起纠错' : '纠错'}
                    </button>
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        openFeedModal(sub);
                      }}
                      className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-600 transition-colors hover:bg-slate-50 whitespace-nowrap dark:border-slate-700 dark:bg-slate-800 dark:text-slate-300 dark:hover:bg-slate-700"
                      title="手动喂入 115 / 阿里分享链接"
                    >
                      <Link2 className="h-3.5 w-3.5" />
                    </button>
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        onTogglePause(sub);
                      }}
                      className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-600 transition-colors hover:bg-slate-50 whitespace-nowrap dark:border-slate-700 dark:bg-slate-800 dark:text-slate-300 dark:hover:bg-slate-700"
                      title={sub.status === 'paused' ? '恢复追更' : '暂停轮询'}
                    >
                      {sub.status === 'paused' ? (
                        <Play className="h-3.5 w-3.5" />
                      ) : (
                        <Pause className="h-3.5 w-3.5" />
                      )}
                    </button>
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        onSelectSub(sub);
                      }}
                      className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-600 transition-colors hover:bg-slate-50 whitespace-nowrap dark:border-slate-700 dark:bg-slate-800 dark:text-slate-300 dark:hover:bg-slate-700"
                      title="详情与筛选规则"
                    >
                      <SlidersHorizontal className="h-3.5 w-3.5" />
                    </button>
                  </div>
                  </div>
                  {isRectifyOpen && (
                    <div
                      onClick={(e) => e.stopPropagation()}
                      className="border-t border-slate-200/80 bg-slate-50/70 px-4 py-3 dark:border-slate-800 dark:bg-slate-950/50"
                    >
                      <ShowRectifySection
                        key={`sub-rectify-${sub.id}`}
                        target={{
                          tmdbId: sub.tmdb_id,
                          mediaType: sub.media_type,
                          title: displayTitle,
                          year: sub.year,
                        }}
                        serverMode={serverMode}
                        autoScanNonce={rectifyAutoScanNonce}
                        inline
                        onClose={() => setExpandedRectifySubId(null)}
                        onRefresh={onRefresh}
                        onToast={onToast}
                      />
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      )}
      </>
      )}

      {/* Manual Share-Link Feed Modal */}
      {feedOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/60 p-4 backdrop-blur-xs"
          onClick={() => !feeding && setFeedOpen(false)}
        >
          <form
            onSubmit={handleFeedSubmit}
            onClick={(e) => e.stopPropagation()}
            className="flex max-h-[90vh] w-full max-w-2xl flex-col overflow-hidden rounded-xl border border-slate-200 bg-white shadow-xl dark:border-slate-800 dark:bg-slate-900"
          >
            <div className="flex items-center justify-between border-b border-slate-200 px-5 py-4 dark:border-slate-800">
              <div>
                <h3 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                  手动喂链转存（全流程 TMDB 识别与归档）
                </h3>
                <p className="mt-0.5 text-xs text-slate-500 dark:text-slate-400">
                  自动读取分享目录并匹配 TMDB（支持多片合集自动拆包），走规范改名、四分类归档、STRM 与 Emby 刷新全流程，绝不裸存。
                </p>
              </div>
              <button
                type="button"
                disabled={feeding}
                onClick={() => setFeedOpen(false)}
                className="rounded-md p-1 text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="flex-1 space-y-4 overflow-y-auto p-5">
              <label className="block space-y-1.5">
                <span className="text-xs font-medium text-slate-700 dark:text-slate-300">关联目标订阅</span>
                <select
                  value={feedSubId}
                  onChange={(e) => setFeedSubId(Number(e.target.value))}
                  className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs text-slate-900 dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100"
                >
                  <option value={0}>不绑定已有订阅（自动扫描包内目录并走 TMDB 全流程识别）</option>
                  {subs.map((s) => (
                    <option key={s.id} value={s.id}>
                      #{s.id} {s.official || s.title} ({s.year || '—'}) · {s.media_type === 'movie' ? '电影' : '剧集'}
                    </option>
                  ))}
                </select>
              </label>

              <label className="block space-y-1.5">
                <span className="text-xs font-medium text-slate-700 dark:text-slate-300">
                  分享链接或完整分享文案（支持自动提取链接与提取码）
                </span>
                <textarea
                  rows={3}
                  value={feedRaw}
                  onChange={(e) => handlePasteChange(e.target.value)}
                  placeholder="例如：https://www.aliyundrive.com/s/xxxx 或 https://115cdn.com/s/swxxxx?password=abcd"
                  className="w-full rounded-lg border border-slate-200 bg-white p-3 font-mono text-xs text-slate-900 placeholder:text-slate-400 focus:border-sky-500 focus:outline-none dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100"
                />
              </label>

              <div className="grid gap-3 sm:grid-cols-3">
                <label className="space-y-1.5">
                  <span className="text-xs font-medium text-slate-700 dark:text-slate-300">网盘类型</span>
                  <select
                    value={feedCloud}
                    onChange={(e) => setFeedCloud(e.target.value === 'aliyun' ? 'aliyun' : '115')}
                    className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs dark:border-slate-700 dark:bg-slate-950"
                  >
                    <option value="115">115 网盘</option>
                    <option value="aliyun">阿里云盘（秒传至 115）</option>
                  </select>
                </label>

                <label className="space-y-1.5">
                  <span className="text-xs font-medium text-slate-700 dark:text-slate-300">提取码（选填）</span>
                  <input
                    value={feedPw}
                    onChange={(e) => setFeedPw(e.target.value)}
                    placeholder="自动解析或手填"
                    className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 font-mono text-xs dark:border-slate-700 dark:bg-slate-950"
                  />
                </label>

                <label className="space-y-1.5">
                  <span className="text-xs font-medium text-slate-700 dark:text-slate-300">备注标签（选填）</span>
                  <input
                    value={feedNote}
                    onChange={(e) => setFeedNote(e.target.value)}
                    placeholder="如 4K 杜比视界 全集"
                    className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs dark:border-slate-700 dark:bg-slate-950"
                  />
                </label>
              </div>

              {feedUrl && (
                <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 dark:border-slate-800 dark:bg-slate-950">
                  <span className="min-w-0 flex-1 font-mono text-[11px] text-slate-600 break-all dark:text-slate-400">
                    识别链接：{feedUrl}
                  </span>
                  <button
                    type="button"
                    disabled={inspectingFeed || feeding}
                    onClick={() => void handleInspectFeedLink()}
                    className="inline-flex shrink-0 items-center gap-1.5 rounded-md border border-sky-200 bg-sky-50 px-2.5 py-1 text-xs font-medium text-sky-700 hover:bg-sky-100 disabled:opacity-50 dark:border-sky-500/30 dark:bg-sky-500/10 dark:text-sky-300"
                  >
                    {inspectingFeed ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    ) : (
                      <FolderSearch className="h-3.5 w-3.5" />
                    )}
                    {inspectingFeed ? '正在扫描识别…' : '扫描包内作品与 TMDB'}
                  </button>
                </div>
              )}

              {/* Live Share Inspection & TMDB Recognition Preview */}
              {feedInspect && feedSubId === 0 && (
                <div className="space-y-3 rounded-lg border border-sky-200/80 bg-sky-50/50 p-3.5 dark:border-sky-500/30 dark:bg-sky-950/20">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-1.5 text-xs font-semibold text-sky-900 dark:text-sky-200">
                      {feedInspect.isMultiWorkBundle ? (
                        <Layers className="h-4 w-4 shrink-0" />
                      ) : (
                        <CheckCircle2 className="h-4 w-4 shrink-0" />
                      )}
                      <span>{feedInspect.msg}</span>
                    </div>
                  </div>

                  {feedInspect.isMultiWorkBundle ? (
                    <div className="space-y-2.5">
                      <div className="max-h-40 space-y-1 overflow-y-auto rounded-md border border-slate-200/80 bg-white/80 p-2 text-xs dark:border-slate-700/80 dark:bg-slate-900/70">
                        {feedInspect.works.map((w, idx) => (
                          <div key={`${w.rawFolderName}-${idx}`} className="flex items-center justify-between gap-2 py-0.5">
                            <span className="min-w-0 truncate text-slate-800 dark:text-slate-200">
                              {w.tmdbTitle ? (
                                <>
                                  <strong>{w.tmdbTitle}</strong>
                                  {w.tmdbYear ? ` (${w.tmdbYear})` : ''}
                                  <span className="ml-1.5 text-[11px] text-slate-400">← {w.rawFolderName}</span>
                                </>
                              ) : (
                                <>
                                  {w.rawFolderName}
                                  <span className="ml-1.5 text-[11px] text-amber-600 dark:text-amber-400">未自动匹配 TMDB</span>
                                </>
                              )}
                            </span>
                            <span className="shrink-0 font-mono text-[11px] text-slate-500">
                              {w.mediaType === 'movie' ? '电影' : '剧集'} · {w.fileCount} 文件
                            </span>
                          </div>
                        ))}
                      </div>

                      <div className="grid gap-2 sm:grid-cols-2">
                        <label className="flex cursor-pointer items-start gap-2 rounded-lg border border-slate-200 bg-white p-2.5 text-xs dark:border-slate-700 dark:bg-slate-900">
                          <input
                            type="radio"
                            name="bundle_mode"
                            checked={feedBundleMode === 'split_pending'}
                            onChange={() => setFeedBundleMode('split_pending')}
                            className="mt-0.5"
                          />
                          <span>
                            <strong className="block text-slate-900 dark:text-slate-100">拆分入待确认（推荐）</strong>
                            <span className="text-[11px] text-slate-500">每部作品独立入待确认并附文件清单，逐部决定是否入库</span>
                          </span>
                        </label>
                        <label className="flex cursor-pointer items-start gap-2 rounded-lg border border-slate-200 bg-white p-2.5 text-xs dark:border-slate-700 dark:bg-slate-900">
                          <input
                            type="radio"
                            name="bundle_mode"
                            checked={feedBundleMode === 'archive_all'}
                            onChange={() => setFeedBundleMode('archive_all')}
                            className="mt-0.5"
                          />
                          <span>
                            <strong className="block text-slate-900 dark:text-slate-100">全部按 TMDB 全流程入库</strong>
                            <span className="text-[11px] text-slate-500">每部已识别作品分别走改名、分类、STRM 与 Emby 刷新</span>
                          </span>
                        </label>
                      </div>
                    </div>
                  ) : (
                    <div className="space-y-2.5">
                      {(manualTmdbPick || feedInspect.primaryWork?.tmdbId) && (
                        <div className="flex items-center justify-between gap-2 rounded-md border border-emerald-200 bg-emerald-50/80 px-3 py-2 text-xs text-emerald-900 dark:border-emerald-500/30 dark:bg-emerald-500/10 dark:text-emerald-200">
                          <span>
                            已锁定 TMDB：
                            <strong>
                              {manualTmdbPick?.title || feedInspect.primaryWork?.tmdbTitle}
                            </strong>
                            {(manualTmdbPick?.year || feedInspect.primaryWork?.tmdbYear) &&
                              ` (${manualTmdbPick?.year || feedInspect.primaryWork?.tmdbYear})`}
                            {' · '}
                            {(manualTmdbPick?.media_type || feedInspect.primaryWork?.mediaType) === 'movie'
                              ? '电影'
                              : '剧集'}
                            {' · '}TMDB #{manualTmdbPick?.tmdb_id || feedInspect.primaryWork?.tmdbId}
                          </span>
                        </div>
                      )}

                      {/* Manual TMDB override search for single work */}
                      <div className="space-y-1.5">
                        <div className="flex items-center gap-2">
                          <input
                            value={tmdbSearchKw}
                            onChange={(e) => setTmdbSearchKw(e.target.value)}
                            placeholder="识别不对？输入片名搜索并手动指定 TMDB 条目…"
                            className="flex-1 rounded-md border border-slate-200 bg-white px-2.5 py-1.5 text-xs dark:border-slate-700 dark:bg-slate-900"
                          />
                          <button
                            type="button"
                            disabled={tmdbSearchLoading || !tmdbSearchKw.trim()}
                            onClick={() => void handleManualTmdbSearch()}
                            className="inline-flex items-center gap-1 rounded-md border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200"
                          >
                            <Search className="h-3.5 w-3.5" />
                            {tmdbSearchLoading ? '搜索中…' : '手动搜片'}
                          </button>
                        </div>
                        {(tmdbSearchResults.length > 0 || (feedInspect.candidates && feedInspect.candidates.length > 0)) && (
                          <div className="max-h-36 space-y-1 overflow-y-auto rounded-md border border-slate-200 bg-white p-1.5 dark:border-slate-700 dark:bg-slate-900">
                            {(tmdbSearchResults.length > 0 ? tmdbSearchResults : feedInspect.candidates || []).map((c) => {
                              const selected = manualTmdbPick?.tmdb_id === c.tmdb_id && manualTmdbPick?.media_type === c.media_type;
                              return (
                                <button
                                  key={`${c.media_type}-${c.tmdb_id}`}
                                  type="button"
                                  onClick={() =>
                                    setManualTmdbPick({
                                      tmdb_id: c.tmdb_id,
                                      media_type: c.media_type,
                                      title: c.title,
                                      year: c.year || '',
                                      poster: c.poster,
                                      genres: c.genres,
                                      region: c.region,
                                      overview: c.overview,
                                    })
                                  }
                                  className={`flex w-full items-center justify-between gap-2 rounded px-2 py-1 text-left text-xs transition-colors ${
                                    selected
                                      ? 'bg-sky-100 text-sky-900 dark:bg-sky-500/20 dark:text-sky-200'
                                      : 'hover:bg-slate-100 dark:hover:bg-slate-800'
                                  }`}
                                >
                                  <span className="truncate font-medium">
                                    {c.title} {c.year ? `(${c.year})` : ''}
                                  </span>
                                  <span className="shrink-0 font-mono text-[11px] text-slate-500">
                                    {c.media_type === 'movie' ? '电影' : '剧集'} · #{c.tmdb_id}
                                  </span>
                                </button>
                              );
                            })}
                          </div>
                        )}
                      </div>
                    </div>
                  )}

                  <label className="flex cursor-pointer items-center gap-2 text-xs text-slate-700 dark:text-slate-300">
                    <input
                      type="checkbox"
                      checked={feedAutoSubscribe}
                      onChange={(e) => setFeedAutoSubscribe(e.target.checked)}
                      className="rounded border-slate-300 text-sky-600 focus:ring-sky-500"
                    />
                    同时将识别到的作品加入追更订阅列表
                  </label>
                </div>
              )}
            </div>

            <div className="flex items-center justify-end gap-2 border-t border-slate-200 px-5 py-3.5 dark:border-slate-800">
              <button
                type="button"
                disabled={feeding}
                onClick={() => setFeedOpen(false)}
                className="rounded-lg border border-slate-200 px-3.5 py-2 text-xs font-medium text-slate-600 hover:bg-slate-50 dark:border-slate-700 dark:text-slate-300 dark:hover:bg-slate-800"
              >
                取消
              </button>
              <button
                type="submit"
                disabled={feeding || inspectingFeed || !feedUrl.trim()}
                className="inline-flex items-center gap-1.5 rounded-lg bg-slate-900 px-4 py-2 text-xs font-medium text-white hover:bg-slate-800 disabled:opacity-50 dark:bg-sky-600 dark:hover:bg-sky-500"
              >
                {feeding ? (
                  <RefreshCw className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Send className="h-3.5 w-3.5" />
                )}
                {feeding
                  ? '全流程处理中…'
                  : feedSubId === 0 && feedInspect?.isMultiWorkBundle
                    ? feedBundleMode === 'split_pending'
                      ? `拆分 ${feedInspect.works.length} 部入待确认`
                      : `全部 ${feedInspect.works.length} 部走全流程入库`
                    : '执行全流程转存归档'}
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
}

