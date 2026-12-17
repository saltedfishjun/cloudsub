import { Fragment, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Check,
  CheckSquare,
  ChevronUp,
  Cloud,
  CloudDownload,
  Copy,
  ExternalLink,
  FolderCog,
  HardDrive,
  LayoutGrid,
  List,
  Palette,
  Pause,
  Play,
  RefreshCw,
  RotateCcw,
  ScanSearch,
  Search,
  Settings,
  Sparkles,
  Trash2,
  Wrench,
  X,
} from 'lucide-react';
import {
  apiRequest,
  formatDateTime,
  formatDateTimeWithSec,
  formatRelative,
  isSafeHttpHref,
} from '../lib/api';
import { copyTextToClipboard } from '../lib/clipboard';
import { isMagnetLikeUrl, resolveFoundRecordSource } from '../lib/reviewSource';
import { evaluateSubscriptionOverflow } from '../lib/subscriptionAnomaly';
import type {
  CloudEnrichJobState,
  CloudLibraryViewSummary,
  CloudScanReport,
  EmbyServerMode,
  FoundRecord,
  IngestedItem,
  LibraryItem,
  LogEntry,
  LogLevel,
  MediaCategory,
  MediaType,
  OfflineDownloadTask,
  Subscription,
} from '../types/cloudsub';
import { LibraryManageModal } from './LibraryManageModal';
import { LibraryRectifyPanel } from './LibraryRectifyPanel';
import { PosterArtwork } from './PosterArtwork';
import { ShowRectifySection } from './RectifyWorkbench';
import type { WebPlayTarget } from './WebPlayerModal';

interface FoundViewProps {
  subs: Subscription[];
  initialItems: FoundRecord[];
  onToast?: (msg: string, tone?: 'info' | 'error') => void;
}

export function FoundView({ subs, initialItems, onToast }: FoundViewProps) {
  const [items, setItems] = useState<FoundRecord[]>(initialItems);
  const [total, setTotal] = useState(initialItems.length);
  const [only, setOnly] = useState<'all' | 'transferred' | 'failed' | 'skipped'>('all');
  const [subId, setSubId] = useState('');
  const [kw, setKw] = useState('');
  const [loading, setLoading] = useState(false);

  const loadFound = async () => {
    setLoading(true);
    try {
      const qs = new URLSearchParams();
      if (only !== 'all') qs.set('only', only);
      if (subId) qs.set('sub_id', subId);
      if (kw.trim()) qs.set('q', kw.trim());
      qs.set('limit', '100');
      const res = await apiRequest<{ items: FoundRecord[]; total: number }>(
        `/api/found?${qs.toString()}`
      );
      setItems(res.items || []);
      setTotal(res.total || 0);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadFound();
  }, [only, subId]);

  return (
    <div className="min-w-0 space-y-4">
      <div className="flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <div className="flex max-w-full flex-wrap items-center gap-1 rounded-lg bg-slate-100 p-1 dark:bg-slate-800/80">
            {[
              { id: 'all', label: '全部记录' },
              { id: 'transferred', label: '转存归档' },
              { id: 'failed', label: '匹配未转' },
              { id: 'skipped', label: '闸口跳过' },
            ].map((tab) => (
              <button
                key={tab.id}
                type="button"
                onClick={() => setOnly(tab.id as typeof only)}
                className={`rounded-md px-3 py-1.5 text-xs font-medium transition-colors whitespace-nowrap shrink-0 ${
                  only === tab.id
                    ? 'bg-white text-slate-900 shadow-xs dark:bg-slate-900 dark:text-slate-50'
                    : 'text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-100'
                }`}
              >
                {tab.label}
              </button>
            ))}
          </div>

          <select
            value={subId}
            onChange={(e) => setSubId(e.target.value)}
            aria-label="按订阅筛选"
            className="rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs font-medium text-slate-700 focus:border-sky-500 focus:outline-none dark:border-slate-800 dark:bg-slate-900 dark:text-slate-200"
          >
            <option value="">全部订阅</option>
            {subs.map((s) => (
              <option key={s.id} value={String(s.id)}>
                {s.official || s.title || `TMDB #${s.tmdb_id}`}
              </option>
            ))}
          </select>
        </div>

        <form
          onSubmit={(e) => {
            e.preventDefault();
            loadFound();
          }}
          className="flex items-center gap-2"
        >
          <div className="relative flex-1 sm:w-64">
            <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
            <input
              value={kw}
              onChange={(e) => setKw(e.target.value)}
              placeholder="搜资源名或归档结果…"
              className="w-full rounded-lg border border-slate-200 bg-white py-2 pl-9 pr-3 text-sm text-slate-900 focus:border-sky-500 focus:outline-none dark:border-slate-800 dark:bg-slate-900 dark:text-slate-100"
            />
          </div>
          <button
            type="submit"
            className="rounded-lg border border-slate-200 bg-white px-3.5 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50 whitespace-nowrap dark:border-slate-800 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800"
          >
            筛选 ({total})
          </button>
        </form>
      </div>

      <div className="overflow-x-auto rounded-xl border border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-900">
        <table className="w-full min-w-[780px] border-collapse text-left text-sm">
          <thead>
            <tr className="border-b border-slate-200 text-xs font-medium text-slate-500 dark:border-slate-800 dark:text-slate-400">
              <th className="px-4 py-3">更新时间</th>
              <th className="px-4 py-3">订阅</th>
              <th className="px-4 py-3">网盘</th>
              <th className="px-4 py-3">候选资源名称</th>
              <th className="px-4 py-3 text-right">得分</th>
              <th className="px-4 py-3">状态与归档流水</th>
              <th className="px-4 py-3 text-right">链接</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-200 dark:divide-slate-800">
            {loading ? (
              <tr>
                <td colSpan={7} className="px-4 py-10 text-center text-xs text-slate-500">
                  正在加载转存记录…
                </td>
              </tr>
            ) : items.length === 0 ? (
              <tr>
                <td colSpan={7} className="px-4 py-10 text-center text-xs text-slate-500">
                  暂无符合条件的转存记录
                </td>
              </tr>
            ) : (
              items.map((r) => (
                <tr
                  key={r.id}
                  className="transition-colors hover:bg-slate-50/70 dark:hover:bg-slate-800/40"
                >
                  <td className="px-4 py-3 font-mono text-xs tabular-nums text-slate-500 whitespace-nowrap dark:text-slate-400">
                    {formatDateTime(r.updated_at || r.created_at)}
                  </td>
                  <td className="px-4 py-3 text-xs font-medium text-slate-900 whitespace-nowrap dark:text-slate-100">
                    {r.sub_title}
                  </td>
                  <td className="px-4 py-3 text-xs text-slate-600 whitespace-nowrap dark:text-slate-300">
                    {isMagnetLikeUrl(r.url) ? (
                      (() => {
                        const src = resolveFoundRecordSource(r);
                        if (src === 'mikan') {
                          return (
                            <span className="inline-flex items-center gap-1 rounded border border-violet-200 bg-violet-50 px-1.5 py-0.5 text-[11px] font-medium text-violet-700 dark:border-violet-500/30 dark:bg-violet-500/10 dark:text-violet-300">
                              Mikan · 115云下载
                            </span>
                          );
                        }
                        if (src === 'pansou') {
                          return (
                            <span className="inline-flex items-center gap-1 rounded border border-sky-200 bg-sky-50 px-1.5 py-0.5 text-[11px] font-medium text-sky-700 dark:border-sky-500/30 dark:bg-sky-500/10 dark:text-sky-300">
                              PanSou 磁力 · 115云下载
                            </span>
                          );
                        }
                        if (src === 'manual') {
                          return (
                            <span className="inline-flex items-center gap-1 rounded border border-amber-200 bg-amber-50 px-1.5 py-0.5 text-[11px] font-medium text-amber-700 dark:border-amber-500/30 dark:bg-amber-500/10 dark:text-amber-300">
                              手动磁力 · 115云下载
                            </span>
                          );
                        }
                        return (
                          <span className="inline-flex items-center gap-1 rounded border border-slate-200 bg-slate-100 px-1.5 py-0.5 text-[11px] font-medium text-slate-600 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-300">
                            磁力 · 115云下载
                          </span>
                        );
                      })()
                    ) : r.cloud === '115' ? (
                      '115'
                    ) : (
                      '阿里云盘'
                    )}
                  </td>
                  <td
                    className="max-w-xs truncate px-4 py-3 font-mono text-xs text-slate-700 dark:text-slate-300"
                    title={r.note}
                  >
                    {r.note}
                  </td>
                  <td className="px-4 py-3 text-right font-mono text-xs tabular-nums text-slate-700 dark:text-slate-300">
                    {(r.score * 100).toFixed(0)}%
                  </td>
                  <td className="px-4 py-3 text-xs">
                    <span
                      className={`font-medium ${
                        r.transferred
                          ? 'text-emerald-600 dark:text-emerald-400'
                          : r.matched
                            ? 'text-amber-600 dark:text-amber-400'
                            : 'text-slate-500 dark:text-slate-400'
                      }`}
                    >
                      {r.transferred
                        ? '已归档'
                        : r.url.startsWith('magnet:') && r.matched
                          ? '云下载中'
                          : r.matched
                            ? '已跳过'
                            : '已拦截'}
                    </span>
                    <span className="mx-1.5 text-slate-300 dark:text-slate-700">·</span>
                    <span className="text-slate-600 dark:text-slate-400">{r.msg}</span>
                  </td>
                  <td className="px-4 py-3 text-right">
                    {isSafeHttpHref(r.url) ? (
                      <a
                        href={r.url}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="inline-flex items-center gap-1 text-xs font-medium text-sky-600 hover:underline dark:text-sky-400"
                      >
                        打开
                        <ExternalLink className="h-3 w-3" />
                      </a>
                    ) : r.url.startsWith('magnet:') ? (
                      <button
                        type="button"
                        onClick={async () => {
                          const res = await copyTextToClipboard(r.url);
                          if (res.ok) {
                            onToast?.('已复制磁力链接');
                          } else {
                            onToast?.('复制失败，请手动选中复制', 'error');
                          }
                        }}
                        title="复制磁力链接"
                        className="inline-flex items-center gap-1 text-xs font-medium text-violet-600 hover:underline dark:text-violet-400"
                      >
                        <Copy className="h-3 w-3" />
                        磁力
                      </button>
                    ) : (
                      <span className="text-xs text-slate-400">—</span>
                    )}
                  </td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
}

interface EmbyLibraryViewProps {
  subs: Subscription[];
  has115Cookie?: boolean;
  initialServerMode?: EmbyServerMode;
  onOpenDetail: (media: {
    tmdb_id: number;
    media_type: MediaType;
    title: string;
    year: string;
    poster?: string;
  }) => void;
  onPlayMedia?: (target: WebPlayTarget) => void;
  onSyncLibrary: () => Promise<void>;
  onRefreshEmby: () => Promise<void>;
  onOpenModeSettings?: () => void;
  onOpenCoverStudio?: () => void;
  onOpenIngestRectify?: () => void;
  onOpenRules?: (media: {
    tmdb_id: number;
    media_type: MediaType;
    title: string;
    year: string;
    poster?: string;
    overview?: string;
  }) => void;
  onRefresh?: () => Promise<void>;
  onToast: (msg: string, tone?: 'info' | 'error') => void;
}

type LibrarySortMode = 'updated' | 'size' | 'files' | 'title';

export function EmbyLibraryView({
  subs,
  has115Cookie = false,
  initialServerMode = 'proxy',
  onOpenDetail,
  onPlayMedia,
  onSyncLibrary,
  onRefreshEmby,
  onOpenModeSettings,
  onOpenCoverStudio,
  onOpenIngestRectify,
  onOpenRules,
  onRefresh,
  onToast,
}: EmbyLibraryViewProps) {
  const [category, setCategory] = useState<'all' | MediaCategory>('all');
  const [quality, setQuality] = useState<'all' | '4k' | 'dv' | '1080p' | 'missing'>('all');
  const [sortMode, setSortMode] = useState<LibrarySortMode>('updated');
  const [kw, setKw] = useState('');
  const [libraryItems, setLibraryItems] = useState<LibraryItem[]>([]);
  const [counts, setCounts] = useState<Record<string, number>>({ all: 0, 电影: 0, 剧集: 0, 动漫: 0, 纪录片: 0 });
  const [totalFiles, setTotalFiles] = useState(0);
  const [embyUrl, setEmbyUrl] = useState('');
  const [loading, setLoading] = useState(true);
  const [syncing, setSyncing] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [viewMode, setViewMode] = useState<'poster' | 'table'>('poster');
  const [embyServerMode, setEmbyServerMode] = useState<EmbyServerMode>(initialServerMode);
  const [enrichJob, setEnrichJob] = useState<CloudEnrichJobState | null>(null);
  const [scanReport, setScanReport] = useState<CloudScanReport | null>(null);
  const [dynamicViews, setDynamicViews] = useState<CloudLibraryViewSummary[]>([]);
  const [enrichBusy, setEnrichBusy] = useState(false);
  const lastReloadProcessedRef = useRef(0);

  const isStandalone = embyServerMode === 'pure_standalone';

  // Direct file manager modal & batch selection state
  const [manageTarget, setManageTarget] = useState<LibraryItem | null>(null);
  const [batchMode, setBatchMode] = useState(false);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [batchDeleteOpen, setBatchDeleteOpen] = useState(false);
  const [batchDelStrm, setBatchDelStrm] = useState(!isStandalone);
  const [batchDelCloud, setBatchDelCloud] = useState(isStandalone && has115Cookie);
  const [batchDelRecord, setBatchDelRecord] = useState(true);
  const [batchRefreshEmby, setBatchRefreshEmby] = useState(!isStandalone);
  const [batchBusy, setBatchBusy] = useState<null | 'delete' | 'regen'>(null);
  const [expandedRectifyItemId, setExpandedRectifyItemId] = useState<string | null>(null);
  const [rectifyAutoScanNonce, setRectifyAutoScanNonce] = useState(0);
  const posterRectifyPanelRef = useRef<HTMLDivElement | null>(null);

  const handleToggleRectifyItem = (e: React.MouseEvent, item: LibraryItem) => {
    e.stopPropagation();
    if (expandedRectifyItemId === item.id) {
      setExpandedRectifyItemId(null);
      return;
    }
    setExpandedRectifyItemId(item.id);
    setRectifyAutoScanNonce((n) => n + 1);
    // Single-show rectify lives inline under the clicked row; switch the grid view to the
    // list view so the panel renders directly beneath its own item instead of above the grid.
    if (viewMode === 'poster') {
      setViewMode('table');
      window.requestAnimationFrame(() => {
        posterRectifyPanelRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      });
    }
  };

  useEffect(() => {
    setEmbyServerMode(initialServerMode);
  }, [initialServerMode]);

  useEffect(() => {
    if (isStandalone) {
      setBatchDelStrm(false);
      setBatchRefreshEmby(false);
    } else {
      setBatchDelStrm(true);
      setBatchRefreshEmby(true);
    }
  }, [isStandalone]);

  const subByTmdb = useMemo(() => new Map(subs.map((s) => [s.tmdb_id, s])), [subs]);

  const loadEmbyLibrary = async (silent = false) => {
    if (!silent) setLoading(true);
    try {
      const qs = new URLSearchParams();
      if (category !== 'all') qs.set('category', category);
      if (quality !== 'all' && quality !== 'missing') qs.set('quality', quality);
      if (kw.trim()) qs.set('q', kw.trim());
      const res = await apiRequest<{
        items: LibraryItem[];
        counts: Record<string, number>;
        total_files: number;
        emby_url: string;
        emby_server_mode?: EmbyServerMode;
        enrich_job?: CloudEnrichJobState | null;
        scan_report?: CloudScanReport | null;
        dynamic_views?: CloudLibraryViewSummary[];
      }>(`/api/emby/library?${qs.toString()}`);
      setLibraryItems(res.items || []);
      setCounts(res.counts || {});
      setTotalFiles(res.total_files || 0);
      setEmbyUrl(res.emby_url || '');
      if (res.emby_server_mode) setEmbyServerMode(res.emby_server_mode);
      if (res.enrich_job !== undefined) setEnrichJob(res.enrich_job || null);
      if (res.scan_report !== undefined) setScanReport(res.scan_report || null);
      if (Array.isArray(res.dynamic_views)) setDynamicViews(res.dynamic_views);
    } finally {
      if (!silent) setLoading(false);
    }
  };

  useEffect(() => {
    void loadEmbyLibrary();
  }, [category, quality]);

  useEffect(() => {
    if (embyServerMode !== 'pure_standalone' || !enrichJob?.running) return;
    let cancelled = false;
    let inFlight = false;
    const timer = window.setInterval(async () => {
      if (cancelled || document.hidden || inFlight) return;
      inFlight = true;
      try {
        const st = await apiRequest<{
          standalone?: {
            enrichJob?: CloudEnrichJobState;
            scanReport?: CloudScanReport | null;
            dynamicViews?: CloudLibraryViewSummary[];
          };
        }>('/api/emby/standalone/status');
        if (cancelled) return;
        const nextJob = st.standalone?.enrichJob || null;
        if (nextJob) {
          setEnrichJob(nextJob);
          const advanced = nextJob.processed - lastReloadProcessedRef.current;
          if (!nextJob.running || advanced >= 5) {
            lastReloadProcessedRef.current = nextJob.processed;
            void loadEmbyLibrary(true);
          }
        }
        if (st.standalone?.scanReport !== undefined) {
          setScanReport(st.standalone.scanReport || null);
        }
        if (Array.isArray(st.standalone?.dynamicViews)) {
          setDynamicViews(st.standalone.dynamicViews);
        }
      } catch {
        // Ignore transient poll errors
      } finally {
        inFlight = false;
      }
    }, 2500);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [embyServerMode, enrichJob?.running]);

  const displayedItems = useMemo(() => {
    let list = libraryItems.slice();
    if (quality === 'missing') {
      list = list.filter((it) => it.media_type === 'tv' && it.total_eps > it.have_eps);
    }
    if (sortMode === 'size') {
      list.sort((a, b) => (b.size_gb || 0) - (a.size_gb || 0));
    } else if (sortMode === 'files') {
      list.sort((a, b) => (b.file_count || 0) - (a.file_count || 0));
    } else if (sortMode === 'title') {
      list.sort((a, b) => a.title.localeCompare(b.title, 'zh-CN'));
    } else {
      list.sort((a, b) => (b.updated_at || 0) - (a.updated_at || 0));
    }
    return list;
  }, [libraryItems, quality, sortMode]);

  const expandedRectifyItem = useMemo(
    () =>
      expandedRectifyItemId
        ? displayedItems.find((it) => it.id === expandedRectifyItemId) ||
          libraryItems.find((it) => it.id === expandedRectifyItemId) ||
          null
        : null,
    [displayedItems, libraryItems, expandedRectifyItemId]
  );

  const allDisplayedSelected =
    displayedItems.length > 0 && displayedItems.every((it) => selectedIds.has(it.id));

  const toggleSelectItem = (id: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const toggleSelectAllDisplayed = () => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (allDisplayedSelected) {
        for (const it of displayedItems) next.delete(it.id);
      } else {
        for (const it of displayedItems) next.add(it.id);
      }
      return next;
    });
  };

  const handleEnrichControl = async (action: 'start' | 'pause' | 'resume', forceAll = false) => {
    setEnrichBusy(true);
    try {
      const res = await apiRequest<{ ok: boolean; enrichJob?: CloudEnrichJobState; msg: string }>(
        '/api/emby/standalone/enrich',
        {
          method: 'POST',
          body: JSON.stringify({ action, force_all: forceAll }),
        }
      );
      if (res.enrichJob) {
        setEnrichJob(res.enrichJob);
        if (action === 'start') lastReloadProcessedRef.current = 0;
      }
      onToast(res.msg);
    } catch (err) {
      onToast((err as Error).message, 'error');
    } finally {
      setEnrichBusy(false);
    }
  };

  const handleSync = async () => {
    setSyncing(true);
    try {
      await onSyncLibrary();
      await loadEmbyLibrary();
    } finally {
      setSyncing(false);
    }
  };

  const handleEmbyRefresh = async () => {
    setRefreshing(true);
    try {
      await onRefreshEmby();
      await loadEmbyLibrary();
    } finally {
      setRefreshing(false);
    }
  };

  const handleBatchRegenStrm = async () => {
    const ids = Array.from(selectedIds);
    if (ids.length === 0) return;
    setBatchBusy('regen');
    try {
      const res = await apiRequest<{ ok: boolean; msg: string }>(
        '/api/emby/library/regenerate-strm',
        {
          method: 'POST',
          body: JSON.stringify({ itemIds: ids, triggerEmbyRefresh: true }),
        }
      );
      onToast(res.msg, res.ok ? 'info' : 'error');
      await loadEmbyLibrary(true);
      if (onRefresh) await onRefresh();
    } catch (err) {
      onToast((err as Error).message, 'error');
    } finally {
      setBatchBusy(null);
    }
  };

  const handleBatchDelete = async () => {
    const ids = Array.from(selectedIds);
    if (ids.length === 0) return;
    const effectiveDelStrm = isStandalone ? false : batchDelStrm;
    const effectiveRefreshEmby = isStandalone ? false : batchRefreshEmby;
    if (!batchDelCloud && !effectiveDelStrm && !batchDelRecord) {
      onToast('请至少勾选一项清理目标', 'error');
      return;
    }
    setBatchBusy('delete');
    try {
      const res = await apiRequest<{ ok: boolean; msg: string }>('/api/emby/library/delete', {
        method: 'POST',
        body: JSON.stringify({
          itemIds: ids,
          deleteCloud: batchDelCloud,
          deleteStrm: effectiveDelStrm,
          removeRecord: batchDelRecord,
          triggerEmbyRefresh: effectiveRefreshEmby,
        }),
      });
      onToast(res.msg, res.ok ? 'info' : 'error');
      setSelectedIds(new Set());
      setBatchDeleteOpen(false);
      await loadEmbyLibrary();
      if (onRefresh) await onRefresh();
    } catch (err) {
      onToast((err as Error).message, 'error');
    } finally {
      setBatchBusy(null);
    }
  };

  return (
    <div className="min-w-0 space-y-5">
      {/* Top Mode-Differentiated Library Header & Actions */}
      <div className="flex flex-col gap-3 rounded-xl border border-slate-200 bg-white p-3.5 sm:p-4 lg:flex-row lg:items-center lg:justify-between dark:border-slate-800 dark:bg-slate-900">
        <div className="min-w-0 space-y-1">
          <div className="flex flex-wrap items-baseline gap-x-2.5 gap-y-0.5">
            <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
              {isStandalone ? '115 独立片库' : 'Emby 媒体库'}
            </h2>
            <span
              className={`text-xs font-medium ${
                isStandalone
                  ? 'text-violet-600 dark:text-violet-400'
                  : 'text-sky-600 dark:text-sky-400'
              }`}
            >
              {isStandalone ? '纯独立模式' : '外部 Emby 反代模式'}
            </span>
            <span className="text-slate-300 dark:text-slate-700" aria-hidden="true">·</span>
            <span className="font-mono text-xs tabular-nums text-slate-600 dark:text-slate-300">
              {(counts.all || 0).toLocaleString()} 部作品 · {totalFiles.toLocaleString()}{' '}
              {isStandalone ? '个 115 云端文件' : '个文件'}
            </span>
          </div>
          <div className="truncate text-xs text-slate-500 dark:text-slate-400">
            {isStandalone
              ? '免外部 Emby 与本地 STRM · 直连 115 扫描并供 Infuse / VidHub 播放，支持单集或批量清理云端源文件'
              : embyUrl
                ? `${embyUrl} · 支持本地 STRM 重建、115 云端与本地 STRM 协同清理及 Emby 增量刷新`
                : '对接外部 Emby 服务 · 支持 115 云端与本地 STRM 协同管理、定向重建与封面工坊'}
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={() => {
              const next = !batchMode;
              setBatchMode(next);
              if (!next) {
                setSelectedIds(new Set());
                setBatchDeleteOpen(false);
              }
            }}
            className={`inline-flex items-center gap-1.5 rounded-lg border px-3 py-2 text-xs font-medium transition-colors whitespace-nowrap shrink-0 ${
              batchMode
                ? 'border-slate-900 bg-slate-900 text-white dark:border-sky-500 dark:bg-sky-600'
                : 'border-slate-200 bg-white text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700'
            }`}
          >
            <CheckSquare className="h-3.5 w-3.5" />
            {batchMode ? '退出批量' : '批量管理'}
          </button>
          <button
            type="button"
            disabled={syncing}
            onClick={handleSync}
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs font-medium text-slate-700 transition-colors hover:bg-slate-50 disabled:opacity-50 whitespace-nowrap shrink-0 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${syncing ? 'animate-spin' : ''}`} />
            {syncing ? '同步中…' : isStandalone ? '扫描 115 片库' : '读取 Emby 库'}
          </button>
          {isStandalone ? (
            <button
              type="button"
              disabled={enrichBusy || enrichJob?.running}
              onClick={() => void handleEnrichControl('start', false)}
              className="inline-flex items-center gap-1.5 rounded-lg bg-slate-900 px-3 py-2 text-xs font-medium text-white transition-colors hover:bg-slate-800 disabled:opacity-50 whitespace-nowrap shrink-0 dark:bg-violet-600 dark:hover:bg-violet-500"
            >
              <Sparkles className={`h-3.5 w-3.5 ${enrichJob?.running ? 'animate-pulse' : ''}`} />
              {enrichJob?.running ? '后台补刮中…' : '补刮缺项海报'}
            </button>
          ) : (
            <button
              type="button"
              disabled={refreshing}
              onClick={handleEmbyRefresh}
              className="inline-flex items-center gap-1.5 rounded-lg bg-slate-900 px-3 py-2 text-xs font-medium text-white transition-colors hover:bg-slate-800 disabled:opacity-50 whitespace-nowrap shrink-0 dark:bg-sky-600 dark:hover:bg-sky-500"
            >
              <Sparkles className="h-3.5 w-3.5" />
              {refreshing ? '刷新中…' : '触发 Emby 刷新'}
            </button>
          )}
          {onOpenIngestRectify && (
            <button
              type="button"
              onClick={onOpenIngestRectify}
              className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-2.5 py-2 text-xs font-medium text-slate-600 transition-colors hover:bg-slate-50 hover:text-slate-900 whitespace-nowrap shrink-0 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-300 dark:hover:bg-slate-700"
            >
              <ScanSearch className="h-3.5 w-3.5" />
              入库与矫正
            </button>
          )}
          {!isStandalone && onOpenCoverStudio && (
            <button
              type="button"
              onClick={onOpenCoverStudio}
              className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-2.5 py-2 text-xs font-medium text-slate-600 transition-colors hover:bg-slate-50 hover:text-slate-900 whitespace-nowrap shrink-0 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-300 dark:hover:bg-slate-700"
            >
              <Palette className="h-3.5 w-3.5" />
              封面工坊
            </button>
          )}
          {onOpenModeSettings && (
            <button
              type="button"
              onClick={onOpenModeSettings}
              className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-2.5 py-2 text-xs font-medium text-slate-600 transition-colors hover:bg-slate-50 hover:text-slate-900 whitespace-nowrap shrink-0 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-300 dark:hover:bg-slate-700"
            >
              <Settings className="h-3.5 w-3.5" />
              {isStandalone ? '独立服务设置' : '反代/STRM 设置'}
            </button>
          )}
        </div>
      </div>

      {/* Batch Action Bar (Mode-differentiated) */}
      {batchMode && (
        <div
          className={`space-y-3 rounded-xl border px-4 py-3 ${
            isStandalone
              ? 'border-violet-200 bg-violet-50/70 dark:border-violet-900/60 dark:bg-violet-950/30'
              : 'border-sky-200 bg-sky-50/70 dark:border-sky-900/60 dark:bg-sky-950/30'
          }`}
        >
          <div className="flex flex-col gap-2.5 sm:flex-row sm:items-center sm:justify-between">
            <div className="flex flex-wrap items-center gap-3 text-xs">
              <button
                type="button"
                onClick={toggleSelectAllDisplayed}
                className="inline-flex items-center gap-1.5 font-medium text-slate-800 hover:text-sky-700 whitespace-nowrap dark:text-slate-100 dark:hover:text-sky-300"
              >
                <span
                  className={`flex h-4 w-4 items-center justify-center rounded border ${
                    allDisplayedSelected
                      ? 'border-slate-900 bg-slate-900 text-white dark:border-sky-500 dark:bg-sky-600'
                      : 'border-slate-400 bg-white dark:border-slate-600 dark:bg-slate-900'
                  }`}
                >
                  {allDisplayedSelected && <Check className="h-3 w-3" />}
                </span>
                {allDisplayedSelected ? '取消全选' : `全选当前 (${displayedItems.length})`}
              </button>
              <span className="font-mono tabular-nums text-slate-600 dark:text-slate-300">
                已选择 <strong>{selectedIds.size}</strong> 部影片
              </span>
            </div>

            <div className="flex flex-wrap items-center gap-2 shrink-0">
              {!isStandalone && (
                <button
                  type="button"
                  disabled={selectedIds.size === 0 || batchBusy !== null}
                  onClick={() => void handleBatchRegenStrm()}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-45 whitespace-nowrap dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200"
                >
                  <Wrench className={`h-3.5 w-3.5 ${batchBusy === 'regen' ? 'animate-spin' : ''}`} />
                  批量重建 STRM
                </button>
              )}
              <button
                type="button"
                disabled={selectedIds.size === 0 || batchBusy !== null}
                onClick={() => setBatchDeleteOpen((v) => !v)}
                className="inline-flex items-center gap-1.5 rounded-lg bg-rose-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-rose-700 disabled:opacity-45 whitespace-nowrap"
              >
                <Trash2 className="h-3.5 w-3.5" />
                {isStandalone ? '批量清理（115 云端 / 索引）' : '批量删除（云端 / STRM）'}
              </button>
            </div>
          </div>

          {batchDeleteOpen && selectedIds.size > 0 && (
            <div className="space-y-3 rounded-lg border border-rose-200 bg-white p-3.5 dark:border-rose-900/60 dark:bg-slate-900">
              <div className="flex items-start gap-2 text-xs text-rose-800 dark:text-rose-200">
                <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-rose-600 dark:text-rose-400" />
                <span>
                  将对已勾选的 <strong className="font-mono tabular-nums">{selectedIds.size}</strong> 部影片执行以下清理操作（115 根目录与分类文件夹已受安全锁保护）：
                </span>
              </div>
              <div className="flex flex-wrap items-center gap-x-5 gap-y-2 text-xs text-slate-700 dark:text-slate-200">
                {!isStandalone && (
                  <label className="inline-flex items-center gap-1.5 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={batchDelStrm}
                      onChange={(e) => setBatchDelStrm(e.target.checked)}
                      className="rounded border-slate-300"
                    />
                    <HardDrive className="h-3.5 w-3.5 text-amber-600 dark:text-amber-400" />
                    <span>删除本地 .strm 文件</span>
                  </label>
                )}
                <label className="inline-flex items-center gap-1.5 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={batchDelCloud}
                    disabled={!has115Cookie}
                    onChange={(e) => setBatchDelCloud(e.target.checked)}
                    className="rounded border-slate-300"
                  />
                  <Cloud className="h-3.5 w-3.5 text-rose-600 dark:text-rose-400" />
                  <span>删除 115 云端源文件{!has115Cookie ? '（未登录 115）' : ''}</span>
                </label>
                <label className="inline-flex items-center gap-1.5 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={batchDelRecord}
                    onChange={(e) => setBatchDelRecord(e.target.checked)}
                    className="rounded border-slate-300"
                  />
                  <span>{isStandalone ? '移除独立片库索引记录' : '移除媒体库列表记录'}</span>
                </label>
                {!isStandalone && (
                  <label className="inline-flex items-center gap-1.5 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={batchRefreshEmby}
                      onChange={(e) => setBatchRefreshEmby(e.target.checked)}
                      className="rounded border-slate-300"
                    />
                    <span>完成后刷新 Emby</span>
                  </label>
                )}
              </div>
              <div className="flex items-center justify-end gap-2">
                <button
                  type="button"
                  disabled={batchBusy === 'delete'}
                  onClick={() => setBatchDeleteOpen(false)}
                  className="rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-600 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-300"
                >
                  取消
                </button>
                <button
                  type="button"
                  disabled={
                    batchBusy === 'delete' ||
                    (!batchDelCloud && (isStandalone || !batchDelStrm) && !batchDelRecord)
                  }
                  onClick={() => void handleBatchDelete()}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-rose-600 px-3.5 py-1.5 text-xs font-medium text-white hover:bg-rose-700 disabled:opacity-50 whitespace-nowrap"
                >
                  {batchBusy === 'delete' ? (
                    <RefreshCw className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <Trash2 className="h-3.5 w-3.5" />
                  )}
                  {batchBusy === 'delete' ? '正在执行…' : `确认清理 ${selectedIds.size} 部影片`}
                </button>
              </div>
            </div>
          )}
        </div>
      )}

      {/* Pure Standalone Live Background Enrichment Progress + Mapped Client Sub-Libraries Strip */}
      {isStandalone &&
        (enrichJob?.running ||
          enrichJob?.paused ||
          dynamicViews.length > 0 ||
          (scanReport && scanReport.failedDirs.length > 0)) && (
          <div className="space-y-2.5 rounded-xl border border-slate-200 bg-white px-4 py-3 dark:border-slate-800 dark:bg-slate-900">
            {(enrichJob?.running || enrichJob?.paused) && (
              <div className="space-y-2">
                <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                  <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5">
                    <span className="font-medium text-slate-900 dark:text-slate-100">
                      {enrichJob.paused ? '后台补刮已暂停' : '后台自动补刮海报与元数据'}
                    </span>
                    <span className="font-mono tabular-nums text-slate-600 dark:text-slate-300">
                      {enrichJob.processed}/{enrichJob.total}
                    </span>
                    <span className="text-slate-400" aria-hidden="true">·</span>
                    <span className="font-mono tabular-nums text-emerald-600 dark:text-emerald-400">
                      成功 {enrichJob.enriched}
                    </span>
                    {enrichJob.failed > 0 && (
                      <>
                        <span className="text-slate-400" aria-hidden="true">·</span>
                        <span className="font-mono tabular-nums text-amber-600 dark:text-amber-400">
                          未命中 {enrichJob.failed}
                        </span>
                      </>
                    )}
                    {enrichJob.currentTitle && (
                      <>
                        <span className="text-slate-400" aria-hidden="true">·</span>
                        <span className="truncate text-slate-500 dark:text-slate-400">
                          正在处理：{enrichJob.currentTitle}
                        </span>
                      </>
                    )}
                  </div>
                  <div className="flex items-center gap-1.5 shrink-0">
                    {enrichJob.running ? (
                      <button
                        type="button"
                        disabled={enrichBusy}
                        onClick={() => void handleEnrichControl('pause')}
                        className="inline-flex items-center gap-1 rounded-md border border-slate-200 bg-white px-2.5 py-1 text-[11px] font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50 whitespace-nowrap dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700"
                      >
                        <Pause className="h-3 w-3" />
                        暂停
                      </button>
                    ) : (
                      <button
                        type="button"
                        disabled={enrichBusy}
                        onClick={() => void handleEnrichControl('resume')}
                        className="inline-flex items-center gap-1 rounded-md bg-slate-900 px-2.5 py-1 text-[11px] font-medium text-white hover:bg-slate-800 disabled:opacity-50 whitespace-nowrap dark:bg-sky-600 dark:hover:bg-sky-500"
                      >
                        <Play className="h-3 w-3" />
                        继续补刮
                      </button>
                    )}
                  </div>
                </div>
                <div className="h-1.5 w-full overflow-hidden rounded-full bg-slate-100 dark:bg-slate-800">
                  <div
                    className={`h-full transition-all duration-300 ${
                      enrichJob.paused ? 'bg-amber-500' : 'bg-sky-500'
                    }`}
                    style={{
                      width: `${
                        enrichJob.total > 0
                          ? Math.min(100, Math.round((enrichJob.processed / enrichJob.total) * 100))
                          : 0
                      }%`,
                    }}
                  />
                </div>
              </div>
            )}

            {scanReport && scanReport.failedDirs.length > 0 && (
              <div className="flex flex-wrap items-center gap-2 text-xs text-amber-700 dark:text-amber-300">
                <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
                <span>
                  上次扫描有{' '}
                  <strong className="font-mono tabular-nums">{scanReport.failedDirs.length}</strong>{' '}
                  个 115 目录因限流或超时未能读取（
                  {scanReport.failedDirs.slice(0, 3).join('、')}
                  {scanReport.failedDirs.length > 3 ? ' 等' : ''}），可稍后重新扫描补齐。
                </span>
              </div>
            )}

            {dynamicViews.length > 0 && !enrichJob?.running && !enrichJob?.paused && (
              <div className="text-[11px] text-slate-500 dark:text-slate-400">
                三方 Emby 客户端已映射 {dynamicViews.length} 个独立分区库：
                {dynamicViews.map((v) => `${v.name}(${v.itemCount})`).join(' · ')}
              </div>
            )}
          </div>
        )}

      {/* Category Filter + Quality + Sort + Search Bar */}
      <div className="flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <div className="flex max-w-full flex-wrap items-center gap-1 rounded-lg bg-slate-100 p-1 dark:bg-slate-800/80">
            {(['all', '电影', '剧集', '动漫', '纪录片'] as const).map((cat) => (
              <button
                key={cat}
                type="button"
                onClick={() => setCategory(cat)}
                className={`rounded-md px-2.5 py-1.5 text-xs font-medium transition-colors whitespace-nowrap sm:px-3 ${
                  category === cat
                    ? 'bg-white text-slate-900 shadow-xs dark:bg-slate-900 dark:text-slate-50'
                    : 'text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-100'
                }`}
              >
                {cat === 'all' ? '全部分区' : cat}
                <span className="ml-1 font-mono text-[11px] tabular-nums opacity-70">
                  {counts[cat] ?? 0}
                </span>
              </button>
            ))}
          </div>

          <select
            value={quality}
            onChange={(e) => setQuality(e.target.value as typeof quality)}
            aria-label="按清晰度或状态筛选"
            className="rounded-lg border border-slate-200 bg-white px-2.5 py-2 text-xs font-medium text-slate-700 focus:border-sky-500 focus:outline-none dark:border-slate-800 dark:bg-slate-900 dark:text-slate-200"
          >
            <option value="all">全部规格</option>
            <option value="4k">仅看 4K / 2160p</option>
            <option value="dv">仅看杜比视界 / HDR</option>
            <option value="1080p">仅看 1080p（可洗版）</option>
            <option value="missing">仅看缺集剧集</option>
          </select>

          <select
            value={sortMode}
            onChange={(e) => setSortMode(e.target.value as LibrarySortMode)}
            aria-label="排序方式"
            className="rounded-lg border border-slate-200 bg-white px-2.5 py-2 text-xs font-medium text-slate-700 focus:border-sky-500 focus:outline-none dark:border-slate-800 dark:bg-slate-900 dark:text-slate-200"
          >
            <option value="updated">按最近更新</option>
            <option value="size">按体积降序</option>
            <option value="files">按文件数降序</option>
            <option value="title">按片名排序</option>
          </select>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void loadEmbyLibrary();
            }}
            className="flex flex-1 items-center gap-2 sm:flex-initial"
          >
            <div className="relative flex-1 sm:w-56">
              <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
              <input
                value={kw}
                onChange={(e) => setKw(e.target.value)}
                placeholder="搜片名、TMDB ID 或路径…"
                className="w-full rounded-lg border border-slate-200 bg-white py-2 pl-9 pr-3 text-xs text-slate-900 focus:border-sky-500 focus:outline-none dark:border-slate-800 dark:bg-slate-900 dark:text-slate-100"
              />
            </div>
            <button
              type="submit"
              className="rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50 whitespace-nowrap shrink-0 dark:border-slate-800 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800"
            >
              查询
            </button>
          </form>

          <div
            className="inline-flex items-center rounded-lg bg-slate-100 p-1 shrink-0 dark:bg-slate-800/80"
            role="group"
            aria-label="视图切换"
          >
            <button
              type="button"
              onClick={() => setViewMode('poster')}
              className={`inline-flex items-center gap-1 rounded-md px-2.5 py-1.5 text-xs font-medium transition-colors whitespace-nowrap shrink-0 ${
                viewMode === 'poster'
                  ? 'bg-white text-slate-900 shadow-xs dark:bg-slate-900 dark:text-slate-50'
                  : 'text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-100'
              }`}
            >
              <LayoutGrid className="h-3.5 w-3.5" />
              海报墙
            </button>
            <button
              type="button"
              onClick={() => setViewMode('table')}
              className={`inline-flex items-center gap-1 rounded-md px-2.5 py-1.5 text-xs font-medium transition-colors whitespace-nowrap shrink-0 ${
                viewMode === 'table'
                  ? 'bg-white text-slate-900 shadow-xs dark:bg-slate-900 dark:text-slate-50'
                  : 'text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-100'
              }`}
            >
              <List className="h-3.5 w-3.5" />
              列表
            </button>
          </div>
        </div>
      </div>

      {/* Poster Wall or Table View */}
      {viewMode === 'poster' ? (
        loading && displayedItems.length === 0 ? (
          <div className="grid grid-cols-2 gap-4 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 xl:grid-cols-6">
            {Array.from({ length: 12 }).map((_, idx) => (
              <div key={idx} className="space-y-2">
                <div className="aspect-[2/3] w-full animate-pulse rounded-lg border border-slate-200 bg-slate-200/70 dark:border-slate-800 dark:bg-slate-800/60" />
                <div className="h-3.5 w-3/4 animate-pulse rounded bg-slate-200/70 dark:bg-slate-800/60" />
                <div className="h-3 w-1/2 animate-pulse rounded bg-slate-200/60 dark:bg-slate-800/50" />
              </div>
            ))}
          </div>
        ) : displayedItems.length === 0 ? (
          <div className="rounded-xl border border-slate-200 bg-white px-6 py-14 text-center dark:border-slate-800 dark:bg-slate-900">
            <p className="text-sm font-medium text-slate-700 dark:text-slate-200">
              当前筛选条件下未找到正式媒体库作品
            </p>
            <p className="mt-1.5 text-xs text-slate-500 dark:text-slate-400">
              临时点播缓存已自动隐藏，点击右上角「{embyServerMode === 'pure_standalone' ? '扫描 115 片库' : '读取 Emby 库'}」同步最新片库索引。
            </p>
          </div>
        ) : (
          <div className="space-y-4">
            {expandedRectifyItem && (
              <div
                ref={posterRectifyPanelRef}
                className="rounded-xl border border-amber-200/80 bg-slate-50/70 p-3 dark:border-amber-500/30 dark:bg-slate-950/50"
              >
                <ShowRectifySection
                  key={`emby-poster-rectify-${expandedRectifyItem.id}`}
                  target={{
                    tmdbId: expandedRectifyItem.tmdb_id,
                    mediaType: expandedRectifyItem.media_type,
                    title: expandedRectifyItem.title,
                    year: expandedRectifyItem.year,
                  }}
                  serverMode={embyServerMode}
                  autoScanNonce={rectifyAutoScanNonce}
                  inline
                  onClose={() => setExpandedRectifyItemId(null)}
                  onRefresh={async () => {
                    await loadEmbyLibrary(true);
                    if (onRefresh) await onRefresh();
                  }}
                  onToast={onToast}
                />
              </div>
            )}
            <div className="grid grid-cols-2 gap-x-4 gap-y-5 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 xl:grid-cols-6">
            {displayedItems.map((item) => {
              const linkedSub = item.tmdb_id ? subByTmdb.get(item.tmdb_id) : undefined;
              const missing = Math.max(0, item.total_eps - item.have_eps);
              const overflow = evaluateSubscriptionOverflow({
                media_type: item.media_type,
                have_eps: item.have_eps,
                total_eps: item.total_eps,
                aired_eps: linkedSub?.aired_eps,
                season_map: linkedSub?.season_map,
                tmdb_status: linkedSub?.tmdb_status,
                tmdb_episode_group_id: linkedSub?.tmdb_episode_group_id,
              }).isOverflow;
              const isSelected = selectedIds.has(item.id);
              const isRectifyOpen = expandedRectifyItemId === item.id;
              const compactQuality = /4K|2160/i.test(item.quality)
                ? /Dolby|DV/i.test(item.quality)
                  ? '4K DV'
                  : /HDR/i.test(item.quality)
                    ? '4K HDR'
                    : '4K'
                : /1080/i.test(item.quality)
                  ? '1080P'
                  : item.quality || '';
              return (
                <article
                  key={item.id}
                  onClick={() => {
                    if (batchMode) {
                      toggleSelectItem(item.id);
                    } else {
                      onOpenDetail({
                        tmdb_id: item.tmdb_id,
                        media_type: item.media_type,
                        title: item.title,
                        year: item.year,
                        poster: item.poster,
                      });
                    }
                  }}
                  className="group flex min-w-0 cursor-pointer flex-col"
                >
                  <div
                    className={`relative aspect-[2/3] w-full overflow-hidden rounded-lg border bg-slate-100 transition-colors dark:bg-slate-900 ${
                      isSelected
                        ? 'border-sky-500 ring-2 ring-sky-500/40'
                        : isRectifyOpen
                          ? 'border-amber-400 ring-2 ring-amber-400/40'
                          : 'border-slate-200 group-hover:border-sky-400/80 dark:border-slate-800 dark:group-hover:border-sky-500/70'
                    }`}
                  >
                    <PosterArtwork
                      src={item.poster}
                      title={item.title}
                      year={item.year}
                      mediaType={item.media_type}
                      className="h-full w-full transition-transform duration-300 group-hover:scale-[1.03]"
                    />

                    {/* Selection Checkbox in Batch Mode */}
                    {batchMode && (
                      <div className="absolute left-2 top-2 z-10">
                        <span
                          className={`flex h-5 w-5 items-center justify-center rounded-md border shadow-xs transition-colors ${
                            isSelected
                              ? 'border-sky-600 bg-sky-600 text-white'
                              : 'border-white/80 bg-slate-950/60 text-transparent'
                          }`}
                        >
                          <Check className="h-3.5 w-3.5" />
                        </span>
                      </div>
                    )}

                    {/* Quick Manage Files Action (top-right on hover) */}
                    {!batchMode && (
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          setManageTarget(item);
                        }}
                        aria-label={isStandalone ? `管理 ${item.title} 的 115 云端文件` : `管理 ${item.title} 的云端与 STRM 文件`}
                        title={isStandalone ? '管理 115 云端源文件' : '管理云端与本地 STRM 文件'}
                        className="absolute right-2 top-2 z-10 inline-flex items-center gap-1 rounded-md bg-slate-950/75 px-2 py-1 text-[11px] font-medium text-white opacity-0 ring-1 ring-white/20 backdrop-blur-xs transition-opacity duration-150 hover:bg-sky-600 focus-visible:opacity-100 group-hover:opacity-100"
                      >
                        <FolderCog className="h-3 w-3" />
                        管理
                      </button>
                    )}

                    {/* Measured bottom scrim for crisp white typography */}
                    <div className="pointer-events-none absolute inset-x-0 bottom-0 h-20 bg-gradient-to-t from-black/85 via-black/40 to-transparent" />

                    {/* Center hover direct-play action */}
                    {!batchMode && onPlayMedia && (
                      <div className="pointer-events-none absolute inset-0 flex items-center justify-center bg-black/0 transition-colors duration-200 group-hover:bg-black/25">
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            onPlayMedia({
                              cloudId: item.id.startsWith('cs_cloud_') ? item.id : undefined,
                              embyItemId: item.emby_item_id || undefined,
                              tmdbId: item.tmdb_id || undefined,
                              mediaType: item.media_type,
                              title: item.title,
                              year: item.year,
                              poster: item.poster,
                            });
                          }}
                          aria-label={`播放 ${item.title}`}
                          title="网页内嵌播放 / 唤起本地原画"
                          className="pointer-events-auto flex h-11 w-11 items-center justify-center rounded-full bg-slate-950/75 text-white opacity-0 ring-1 ring-white/25 backdrop-blur-xs transition-all duration-200 hover:scale-105 hover:bg-sky-600 focus-visible:opacity-100 group-hover:opacity-100"
                        >
                          <Play className="ml-0.5 h-4 w-4 fill-current" />
                        </button>
                      </div>
                    )}

                    {/* Clean unboxed bottom caption row */}
                    <div className="pointer-events-none absolute inset-x-2.5 bottom-2 flex items-end justify-between gap-2 text-[11px] leading-tight">
                      <span
                        className={`font-mono font-medium tabular-nums ${
                          overflow
                            ? 'text-amber-300'
                            : missing > 0
                              ? 'text-amber-300'
                              : 'text-emerald-300'
                        }`}
                      >
                        {item.media_type === 'movie'
                          ? '正片'
                          : `${item.have_eps}/${item.total_eps} 集`}
                        {item.special_eps > 0 ? ` +S0` : ''}
                      </span>
                      {compactQuality && (
                        <span className="font-mono text-[10px] font-medium tracking-wide text-white/90">
                          {compactQuality}
                        </span>
                      )}
                    </div>
                  </div>

                  {/* Flat typographic metadata below poster */}
                  <div className="mt-2 min-w-0 space-y-0.5 px-0.5">
                    <div className="flex items-center justify-between gap-1">
                      <h3
                        className="truncate text-[13px] font-semibold leading-snug text-slate-900 transition-colors group-hover:text-sky-600 dark:text-slate-100 dark:group-hover:text-sky-400"
                        title={item.title}
                      >
                        {item.title}
                      </h3>
                      {!batchMode && (
                        <div className="flex items-center gap-0.5 shrink-0">
                          <button
                            type="button"
                            onClick={(e) => handleToggleRectifyItem(e, item)}
                            aria-expanded={isRectifyOpen}
                            aria-label={isRectifyOpen ? `收起 ${item.title} 纠错` : `纠错扫描 ${item.title}`}
                            title={isRectifyOpen ? '收起内联单剧纠错面板' : '单剧内联纠错扫描（查错集/重集/分类）'}
                            className={`rounded p-1 transition-colors ${
                              isRectifyOpen
                                ? 'bg-amber-100 text-amber-700 dark:bg-amber-500/20 dark:text-amber-300'
                                : 'text-slate-400 hover:bg-amber-50 hover:text-amber-600 dark:hover:bg-amber-950/60 dark:hover:text-amber-400'
                            }`}
                          >
                            {isRectifyOpen ? (
                              <ChevronUp className="h-3.5 w-3.5" />
                            ) : (
                              <ScanSearch className="h-3.5 w-3.5" />
                            )}
                          </button>
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              setManageTarget(item);
                            }}
                            aria-label={`管理 ${item.title} 文件`}
                            title={isStandalone ? '管理 115 云端源文件' : '管理云端 / 本地 STRM 文件'}
                            className="rounded p-1 text-slate-400 transition-colors hover:bg-slate-100 hover:text-slate-700 dark:hover:bg-slate-800 dark:hover:text-slate-200"
                          >
                            <FolderCog className="h-3.5 w-3.5" />
                          </button>
                          {onPlayMedia && (
                            <button
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation();
                                onPlayMedia({
                                  cloudId: item.id.startsWith('cs_cloud_') ? item.id : undefined,
                                  embyItemId: item.emby_item_id || undefined,
                                  tmdbId: item.tmdb_id || undefined,
                                  mediaType: item.media_type,
                                  title: item.title,
                                  year: item.year,
                                  poster: item.poster,
                                });
                              }}
                              aria-label={`直接播放 ${item.title}`}
                              title="直接播放"
                              className="rounded p-1 text-slate-400 transition-colors hover:bg-sky-50 hover:text-sky-600 dark:hover:bg-sky-950/60 dark:hover:text-sky-400"
                            >
                              <Play className="h-3.5 w-3.5" />
                            </button>
                          )}
                        </div>
                      )}
                    </div>
                    <div className="flex items-center gap-1 truncate text-[11px] text-slate-500 dark:text-slate-400">
                      <span className="font-mono tabular-nums">{item.year || '—'}</span>
                      <span aria-hidden="true">·</span>
                      <span className="truncate">
                        {item.category}
                        {item.sub_category ? `/${item.sub_category}` : ''}
                      </span>
                      {item.size_gb > 0 && (
                        <>
                          <span aria-hidden="true">·</span>
                          <span className="font-mono tabular-nums shrink-0">{item.size_gb}G</span>
                        </>
                      )}
                    </div>
                    <div className="truncate text-[11px]">
                      {overflow ? (
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            if (linkedSub && onOpenRules) {
                              onOpenRules({
                                tmdb_id: item.tmdb_id,
                                media_type: item.media_type,
                                title: item.title,
                                year: item.year,
                                poster: item.poster,
                              });
                            } else {
                              handleToggleRectifyItem(e, item);
                            }
                          }}
                          className="font-medium text-amber-600 hover:underline dark:text-amber-400"
                        >
                          超集异常 ({item.have_eps}/{item.total_eps}) · {linkedSub ? '绑剧集组' : '纠错'}
                        </button>
                      ) : missing > 0 ? (
                        <span className="font-medium text-amber-600 dark:text-amber-400">
                          缺 {missing} 集{linkedSub ? ' · 追更中' : ''}
                        </span>
                      ) : linkedSub ? (
                        <span
                          className={
                            linkedSub.status === 'done'
                              ? 'text-emerald-600 dark:text-emerald-400'
                              : linkedSub.status === 'paused'
                                ? 'text-slate-500 dark:text-slate-400'
                                : 'text-sky-600 dark:text-sky-400'
                          }
                        >
                          {linkedSub.status === 'done'
                            ? '已完结洗版监控'
                            : linkedSub.status === 'paused'
                              ? '已暂停'
                              : '追更中'}
                        </span>
                      ) : (
                        <span className="text-slate-400 dark:text-slate-500">
                          已入库 · {formatRelative(item.updated_at)}
                        </span>
                      )}
                    </div>
                  </div>
                </article>
              );
            })}
            </div>
          </div>
        )
      ) : (
        <div className="overflow-x-auto rounded-xl border border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-900">
          <table className="w-full min-w-[880px] border-collapse text-left text-sm">
            <thead>
              <tr className="border-b border-slate-200 text-xs font-medium text-slate-500 dark:border-slate-800 dark:text-slate-400">
                {batchMode && (
                  <th className="w-10 px-4 py-3">
                    <button
                      type="button"
                      onClick={toggleSelectAllDisplayed}
                      aria-label="全选列表"
                      className={`flex h-4 w-4 items-center justify-center rounded border ${
                        allDisplayedSelected
                          ? 'border-slate-900 bg-slate-900 text-white dark:border-sky-500 dark:bg-sky-600'
                          : 'border-slate-300 bg-white dark:border-slate-600 dark:bg-slate-900'
                      }`}
                    >
                      {allDisplayedSelected && <Check className="h-3 w-3" />}
                    </button>
                  </th>
                )}
                <th className="px-4 py-3">作品</th>
                <th className="px-4 py-3">分类分区</th>
                <th className="px-4 py-3">归档目录路径</th>
                <th className="px-4 py-3">库存集数</th>
                <th className="px-4 py-3">规格 / 体积</th>
                <th className="px-4 py-3">订阅联动</th>
                <th className="px-4 py-3 text-right">管理操作</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-200 dark:divide-slate-800">
              {loading ? (
                <tr>
                  <td colSpan={batchMode ? 8 : 7} className="px-4 py-10 text-center text-xs text-slate-500">
                    正在读取媒体库索引…
                  </td>
                </tr>
              ) : displayedItems.length === 0 ? (
                <tr>
                  <td colSpan={batchMode ? 8 : 7} className="px-4 py-10 text-center text-xs text-slate-500">
                    当前筛选条件下未找到媒体库条目
                  </td>
                </tr>
              ) : (
                displayedItems.map((item) => {
                  const linkedSub = subByTmdb.get(item.tmdb_id);
                  const missing = Math.max(0, item.total_eps - item.have_eps);
                  const overflow = evaluateSubscriptionOverflow({
                    media_type: item.media_type,
                    have_eps: item.have_eps,
                    total_eps: item.total_eps,
                    aired_eps: linkedSub?.aired_eps,
                    season_map: linkedSub?.season_map,
                    tmdb_status: linkedSub?.tmdb_status,
                    tmdb_episode_group_id: linkedSub?.tmdb_episode_group_id,
                  }).isOverflow;
                  const isSelected = selectedIds.has(item.id);
                  const isRectifyOpen = expandedRectifyItemId === item.id;
                  return (
                    <Fragment key={item.id}>
                    <tr
                      onClick={() => {
                        if (batchMode) {
                          toggleSelectItem(item.id);
                        } else {
                          onOpenDetail({
                            tmdb_id: item.tmdb_id,
                            media_type: item.media_type,
                            title: item.title,
                            year: item.year,
                            poster: item.poster,
                          });
                        }
                      }}
                      className={`cursor-pointer transition-colors ${
                        isSelected
                          ? 'bg-sky-50/70 dark:bg-sky-950/30'
                          : isRectifyOpen
                            ? 'bg-amber-50/40 dark:bg-amber-500/5'
                            : 'hover:bg-slate-50/80 dark:hover:bg-slate-800/40'
                      }`}
                    >
                      {batchMode && (
                        <td className="px-4 py-3">
                          <span
                            className={`flex h-4 w-4 items-center justify-center rounded border ${
                              isSelected
                                ? 'border-slate-900 bg-slate-900 text-white dark:border-sky-500 dark:bg-sky-600'
                                : 'border-slate-300 bg-white dark:border-slate-600 dark:bg-slate-900'
                            }`}
                          >
                            {isSelected && <Check className="h-3 w-3" />}
                          </span>
                        </td>
                      )}
                      <td className="px-4 py-3">
                        <div className="flex items-center gap-3">
                          <PosterArtwork
                            src={item.poster}
                            title={item.title}
                            year={item.year}
                            mediaType={item.media_type}
                            compact
                            className="aspect-[3/4] w-9 shrink-0 rounded border border-slate-200 dark:border-slate-800"
                          />
                          <div className="min-w-0">
                            <div className="truncate text-xs font-semibold text-slate-900 dark:text-slate-100">
                              {item.title}
                            </div>
                            <div className="font-mono text-[11px] tabular-nums text-slate-500 dark:text-slate-400">
                              {item.year || '—'} · TMDB #{item.tmdb_id || '—'}
                            </div>
                          </div>
                        </div>
                      </td>
                      <td className="px-4 py-3 text-xs whitespace-nowrap">
                        <span className="font-medium text-slate-800 dark:text-slate-200">
                          {item.category}
                        </span>
                        <span className="mx-1 text-slate-300 dark:text-slate-700">/</span>
                        <span className="text-slate-500 dark:text-slate-400">{item.sub_category}</span>
                      </td>
                      <td
                        className="max-w-xs truncate px-4 py-3 font-mono text-[11px] text-slate-600 dark:text-slate-400"
                        title={item.library_path}
                      >
                        {item.library_path}
                      </td>
                      <td className="px-4 py-3 font-mono text-xs tabular-nums whitespace-nowrap">
                        <span
                          className={
                            overflow
                              ? 'font-semibold text-amber-600 dark:text-amber-400'
                              : missing > 0
                                ? 'font-medium text-amber-600 dark:text-amber-400'
                                : 'text-emerald-600 dark:text-emerald-400'
                          }
                        >
                          {item.media_type === 'movie'
                            ? '正片已入库'
                            : `${item.have_eps}/${item.total_eps} 集`}
                        </span>
                        {overflow && (
                          <span className="ml-1.5 rounded border border-amber-200 bg-amber-50 px-1.5 py-0.5 font-sans text-[10px] font-medium text-amber-700 dark:border-amber-500/30 dark:bg-amber-500/10 dark:text-amber-300">
                            超集
                          </span>
                        )}
                        {item.special_eps > 0 ? (
                          <span className="ml-1 text-[11px] text-slate-400">
                            +S0({item.special_eps})
                          </span>
                        ) : null}
                      </td>
                      <td className="px-4 py-3 text-xs whitespace-nowrap">
                        <div className="text-slate-800 dark:text-slate-200">{item.quality || '常规'}</div>
                        <div className="font-mono text-[11px] tabular-nums text-slate-400">
                          {item.size_gb} GB · {item.file_count} 文件
                        </div>
                      </td>
                      <td className="px-4 py-3 text-xs whitespace-nowrap">
                        {linkedSub ? (
                          <span
                            className={
                              linkedSub.status === 'done'
                                ? 'text-emerald-600 dark:text-emerald-400'
                                : linkedSub.status === 'paused'
                                  ? 'text-slate-500 dark:text-slate-400'
                                  : 'text-sky-600 dark:text-sky-400'
                            }
                          >
                            {linkedSub.status === 'done'
                              ? '已完结洗版监控'
                              : linkedSub.status === 'paused'
                                ? '已暂停'
                                : '追更中'}
                          </span>
                        ) : (
                          <span className="text-slate-400">未订阅</span>
                        )}
                      </td>
                      <td className="px-4 py-3 text-right whitespace-nowrap">
                        <div className="inline-flex items-center justify-end gap-1.5">
                          <button
                            type="button"
                            onClick={(e) => handleToggleRectifyItem(e, item)}
                            aria-expanded={isRectifyOpen}
                            className={`inline-flex items-center gap-1 rounded-md border px-2.5 py-1 text-xs font-medium transition-colors whitespace-nowrap shrink-0 ${
                              isRectifyOpen
                                ? 'border-amber-400 bg-amber-100 text-amber-800 dark:border-amber-500/60 dark:bg-amber-500/20 dark:text-amber-200'
                                : 'border-amber-200 bg-amber-50/80 text-amber-700 hover:bg-amber-100 dark:border-amber-500/30 dark:bg-amber-500/10 dark:text-amber-300 dark:hover:bg-amber-500/20'
                            }`}
                          >
                            {isRectifyOpen ? (
                              <ChevronUp className="h-3 w-3" />
                            ) : (
                              <ScanSearch className="h-3 w-3" />
                            )}
                            {isRectifyOpen ? '收起纠错' : '纠错'}
                          </button>
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              setManageTarget(item);
                            }}
                            className="inline-flex items-center gap-1 rounded-md border border-slate-200 bg-white px-2.5 py-1 text-xs font-medium text-slate-700 transition-colors hover:bg-slate-50 whitespace-nowrap shrink-0 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700"
                          >
                            <FolderCog className="h-3 w-3" />
                            管理文件
                          </button>
                          {onPlayMedia && (
                            <button
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation();
                                onPlayMedia({
                                  cloudId: item.id.startsWith('cs_cloud_') ? item.id : undefined,
                                  embyItemId: item.emby_item_id || undefined,
                                  tmdbId: item.tmdb_id || undefined,
                                  mediaType: item.media_type,
                                  title: item.title,
                                  year: item.year,
                                  poster: item.poster,
                                });
                              }}
                              className="inline-flex items-center gap-1 rounded-md border border-sky-200 bg-sky-50 px-2.5 py-1 text-xs font-medium text-sky-700 transition-colors hover:bg-sky-100 whitespace-nowrap shrink-0 dark:border-sky-800/60 dark:bg-sky-950/50 dark:text-sky-300 dark:hover:bg-sky-900/60"
                            >
                              <Play className="h-3 w-3" />
                              播放
                            </button>
                          )}
                        </div>
                      </td>
                    </tr>
                    {isRectifyOpen && (
                      <tr className="bg-slate-50/70 dark:bg-slate-950/50">
                        <td
                          colSpan={batchMode ? 8 : 7}
                          onClick={(e) => e.stopPropagation()}
                          className="p-3 whitespace-normal"
                        >
                          <ShowRectifySection
                            key={`emby-table-rectify-${item.id}`}
                            target={{
                              tmdbId: item.tmdb_id,
                              mediaType: item.media_type,
                              title: item.title,
                              year: item.year,
                            }}
                            serverMode={embyServerMode}
                            autoScanNonce={rectifyAutoScanNonce}
                            inline
                            onClose={() => setExpandedRectifyItemId(null)}
                            onRefresh={async () => {
                              await loadEmbyLibrary(true);
                              if (onRefresh) await onRefresh();
                            }}
                            onToast={onToast}
                          />
                        </td>
                      </tr>
                    )}
                    </Fragment>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      )}

      {/* Direct Item File Manager Modal (Mode-aware) */}
      {manageTarget && (
        <LibraryManageModal
          item={manageTarget}
          serverMode={embyServerMode}
          onClose={() => setManageTarget(null)}
          onChanged={async () => {
            await loadEmbyLibrary(true);
            if (onRefresh) await onRefresh();
          }}
          onOpenDetail={onOpenDetail}
          onPlayMedia={
            onPlayMedia
              ? (t) =>
                  onPlayMedia({
                    tmdbId: t.tmdbId,
                    mediaType: t.mediaType,
                    title: t.title,
                    year: t.year,
                    poster: t.poster,
                  })
              : undefined
          }
          onToast={onToast}
        />
      )}
    </div>
  );
}

interface OfflineDownloadsPanelProps {
  onRefresh: () => Promise<void>;
  onToast: (msg: string, tone?: 'info' | 'error') => void;
}

function formatOfflineBytes(bytes?: number): string {
  if (!bytes || !Number.isFinite(bytes) || bytes <= 0) return '—';
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(2)} GB`;
  if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
  return `${Math.round(bytes / 1024)} KB`;
}

function OfflineDownloadsPanel({ onRefresh, onToast }: OfflineDownloadsPanelProps) {
  const [tasks, setTasks] = useState<OfflineDownloadTask[]>([]);
  const [loading, setLoading] = useState(true);
  const [syncing, setSyncing] = useState(false);
  const [busyId, setBusyId] = useState<number | 'clear' | null>(null);
  const [statusFilter, setStatusFilter] = useState<'all' | 'active' | 'archived' | 'failed'>('all');

  const loadTasks = async () => {
    setLoading(true);
    try {
      const res = await apiRequest<{ ok: boolean; items: OfflineDownloadTask[] }>('/api/offline/tasks');
      setTasks(res.items || []);
    } catch (err) {
      onToast(`加载云下载任务失败：${(err as Error).message}`, 'error');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void loadTasks();
  }, []);

  const handleSync = async () => {
    setSyncing(true);
    try {
      const res = await apiRequest<{ ok: boolean; items: OfflineDownloadTask[]; msg: string }>(
        '/api/offline/sync',
        { method: 'POST', body: JSON.stringify({ triggerArchive: true }) }
      );
      setTasks(res.items || []);
      onToast(res.msg, res.ok ? 'info' : 'error');
      await onRefresh();
    } catch (err) {
      onToast((err as Error).message, 'error');
    } finally {
      setSyncing(false);
    }
  };

  const handleRetry = async (id: number) => {
    setBusyId(id);
    try {
      const res = await apiRequest<{ ok: boolean; items: OfflineDownloadTask[]; msg: string }>(
        '/api/offline/retry',
        { method: 'POST', body: JSON.stringify({ id }) }
      );
      setTasks(res.items || []);
      onToast(res.msg, res.ok ? 'info' : 'error');
      await onRefresh();
    } catch (err) {
      onToast((err as Error).message, 'error');
    } finally {
      setBusyId(null);
    }
  };

  const handleDelete = async (opts: { id?: number; clearFinished?: boolean }) => {
    setBusyId(opts.clearFinished ? 'clear' : (opts.id ?? null));
    try {
      const res = await apiRequest<{ ok: boolean; items: OfflineDownloadTask[]; msg: string }>(
        '/api/offline/delete',
        { method: 'POST', body: JSON.stringify(opts) }
      );
      setTasks(res.items || []);
      onToast(res.msg);
      await onRefresh();
    } catch (err) {
      onToast((err as Error).message, 'error');
    } finally {
      setBusyId(null);
    }
  };

  const filtered = useMemo(() => {
    return tasks.filter((t) => {
      if (statusFilter === 'active') {
        return t.status === 'submitted' || t.status === 'downloading' || t.status === 'completed';
      }
      if (statusFilter === 'archived') return t.status === 'archived';
      if (statusFilter === 'failed') return t.status === 'failed';
      return true;
    });
  }, [tasks, statusFilter]);

  const counts = useMemo(() => {
    const active = tasks.filter(
      (t) => t.status === 'submitted' || t.status === 'downloading' || t.status === 'completed'
    ).length;
    const archived = tasks.filter((t) => t.status === 'archived').length;
    const failed = tasks.filter((t) => t.status === 'failed').length;
    return { all: tasks.length, active, archived, failed };
  }, [tasks]);

  const renderStatusBadge = (task: OfflineDownloadTask) => {
    if (task.status === 'archived') {
      return (
        <span className="inline-flex items-center rounded border border-emerald-200 bg-emerald-50 px-2 py-0.5 text-[11px] font-medium text-emerald-700 dark:border-emerald-500/30 dark:bg-emerald-500/10 dark:text-emerald-300">
          已归档入库
        </span>
      );
    }
    if (task.status === 'completed') {
      return (
        <span className="inline-flex items-center rounded border border-sky-200 bg-sky-50 px-2 py-0.5 text-[11px] font-medium text-sky-700 dark:border-sky-500/30 dark:bg-sky-500/10 dark:text-sky-300">
          已下载 · 待归档
        </span>
      );
    }
    if (task.status === 'failed') {
      return (
        <span className="inline-flex items-center rounded border border-rose-200 bg-rose-50 px-2 py-0.5 text-[11px] font-medium text-rose-700 dark:border-rose-500/30 dark:bg-rose-500/10 dark:text-rose-300">
          下载失败
        </span>
      );
    }
    return (
      <span className="inline-flex items-center rounded border border-violet-200 bg-violet-50 px-2 py-0.5 text-[11px] font-medium text-violet-700 dark:border-violet-500/30 dark:bg-violet-500/10 dark:text-violet-300">
        {task.status === 'downloading' ? `下载中 ${task.percent}%` : '已提交排队'}
      </span>
    );
  };

  return (
    <div className="space-y-4">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex flex-wrap items-center gap-1 rounded-lg bg-slate-100 p-1 dark:bg-slate-800/80">
          {(
            [
              { id: 'all', label: `全部 (${counts.all})` },
              { id: 'active', label: `进行中/待归档 (${counts.active})` },
              { id: 'archived', label: `已归档 (${counts.archived})` },
              { id: 'failed', label: `失败 (${counts.failed})` },
            ] as const
          ).map((t) => (
            <button
              key={t.id}
              type="button"
              onClick={() => setStatusFilter(t.id)}
              className={`rounded-md px-3 py-1.5 text-xs font-medium transition-colors whitespace-nowrap ${
                statusFilter === t.id
                  ? 'bg-white text-slate-900 shadow-xs dark:bg-slate-900 dark:text-slate-50'
                  : 'text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-100'
              }`}
            >
              {t.label}
            </button>
          ))}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            disabled={syncing}
            onClick={() => void handleSync()}
            className="inline-flex items-center gap-1.5 rounded-lg border border-sky-200 bg-sky-50 px-3 py-1.5 text-xs font-medium text-sky-700 hover:bg-sky-100 disabled:opacity-50 whitespace-nowrap dark:border-sky-500/30 dark:bg-sky-500/10 dark:text-sky-300"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${syncing ? 'animate-spin' : ''}`} />
            {syncing ? '巡检同步中…' : '立即同步状态并归档'}
          </button>
          {(counts.archived > 0 || counts.failed > 0) && (
            <button
              type="button"
              disabled={busyId === 'clear'}
              onClick={() => void handleDelete({ clearFinished: true })}
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-600 hover:bg-slate-50 disabled:opacity-50 whitespace-nowrap dark:border-slate-700 dark:bg-slate-900 dark:text-slate-300"
            >
              <Trash2 className="h-3.5 w-3.5" />
              清理已结束记录
            </button>
          )}
        </div>
      </div>

      <div className="overflow-x-auto rounded-xl border border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-900">
        <table className="w-full min-w-[820px] border-collapse text-left text-sm">
          <thead>
            <tr className="border-b border-slate-200 text-xs font-medium text-slate-500 dark:border-slate-800 dark:text-slate-400">
              <th className="px-4 py-3">提交 / 更新时间</th>
              <th className="px-4 py-3">订阅作品</th>
              <th className="px-4 py-3">资源标题与 InfoHash</th>
              <th className="px-4 py-3">大小</th>
              <th className="px-4 py-3">状态与进度</th>
              <th className="px-4 py-3 text-right">操作</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-200 dark:divide-slate-800">
            {loading ? (
              <tr>
                <td colSpan={6} className="px-4 py-10 text-center text-xs text-slate-500">
                  正在加载 115 云下载任务…
                </td>
              </tr>
            ) : filtered.length === 0 ? (
              <tr>
                <td colSpan={6} className="px-4 py-12 text-center text-xs text-slate-500">
                  暂无 115 云下载跟踪任务（Mikan 动漫源、PanSou 磁力源或手动提交的磁力离线任务会在此实时跟踪）
                </td>
              </tr>
            ) : (
              filtered.map((task) => (
                <tr key={task.id} className="hover:bg-slate-50/70 dark:hover:bg-slate-800/40">
                  <td className="px-4 py-3 font-mono text-xs tabular-nums text-slate-500 whitespace-nowrap dark:text-slate-400">
                    <div>{formatDateTime(task.created_at)}</div>
                    <div className="text-[11px] text-slate-400">
                      检查：{task.last_checked_at ? formatRelative(task.last_checked_at) : '待巡检'}
                    </div>
                  </td>
                  <td className="px-4 py-3 text-xs whitespace-nowrap">
                    <div className="font-medium text-slate-900 dark:text-slate-100">{task.sub_title}</div>
                    <div className="mt-0.5 text-[11px] text-slate-500">
                      {task.source === 'mikan'
                        ? 'Mikan 蜜柑'
                        : task.source === 'pansou'
                          ? 'PanSou 磁力'
                          : '手动磁力'}
                    </div>
                  </td>
                  <td className="max-w-sm px-4 py-3 text-xs">
                    <div className="truncate font-mono text-slate-700 dark:text-slate-300" title={task.note}>
                      {task.p115_name || task.note}
                    </div>
                    <div className="mt-0.5 flex items-center gap-2 font-mono text-[11px] text-slate-400">
                      <span>btih:{task.info_hash.slice(0, 12)}</span>
                      <button
                        type="button"
                        onClick={async () => {
                          const res = await copyTextToClipboard(task.magnet);
                          if (res.ok) {
                            onToast('已复制磁力链接');
                          } else {
                            onToast('复制失败，请手动选中复制', 'error');
                          }
                        }}
                        className="inline-flex items-center gap-0.5 text-sky-600 hover:underline dark:text-sky-400"
                      >
                        <Copy className="h-3 w-3" />
                        复制
                      </button>
                    </div>
                  </td>
                  <td className="px-4 py-3 font-mono text-xs tabular-nums text-slate-600 whitespace-nowrap dark:text-slate-300">
                    {formatOfflineBytes(task.size_bytes)}
                  </td>
                  <td className="px-4 py-3 text-xs">
                    <div className="flex items-center gap-2">
                      {renderStatusBadge(task)}
                      {(task.status === 'submitted' || task.status === 'downloading') && (
                        <div className="h-1.5 w-20 overflow-hidden rounded-full bg-slate-200 dark:bg-slate-700">
                          <div
                            className="h-full rounded-full bg-violet-500 transition-all"
                            style={{ width: `${Math.max(4, Math.min(100, task.percent || 0))}%` }}
                          />
                        </div>
                      )}
                    </div>
                    <div className="mt-1 text-[11px] text-slate-500 dark:text-slate-400">{task.msg}</div>
                  </td>
                  <td className="px-4 py-3 text-right whitespace-nowrap">
                    <div className="inline-flex items-center gap-1">
                      {task.status === 'failed' && (
                        <button
                          type="button"
                          disabled={busyId === task.id}
                          onClick={() => void handleRetry(task.id)}
                          className="inline-flex items-center gap-1 rounded border border-sky-200 bg-sky-50 px-2 py-1 text-[11px] font-medium text-sky-700 hover:bg-sky-100 disabled:opacity-50 dark:border-sky-500/30 dark:bg-sky-500/10 dark:text-sky-300"
                        >
                          <RotateCcw className="h-3 w-3" />
                          重试
                        </button>
                      )}
                      <button
                        type="button"
                        disabled={busyId === task.id}
                        onClick={() => void handleDelete({ id: task.id })}
                        aria-label="移除云下载跟踪记录"
                        className="inline-flex items-center gap-1 rounded px-2 py-1 text-xs text-slate-400 transition-colors hover:bg-rose-50 hover:text-rose-600 disabled:opacity-40 dark:hover:bg-rose-950/40 dark:hover:text-rose-400"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  </td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
}

interface IngestAndRectifyViewProps {
  ingestedItems: IngestedItem[];
  subs?: Subscription[];
  foundItems?: FoundRecord[];
  offlineActiveCount?: number;
  serverMode?: EmbyServerMode;
  initialSubTab?: 'ingested' | 'rectify' | 'found' | 'offline';
  rectifyTriggerNonce?: number;
  onRefresh: () => Promise<void>;
  onToast: (msg: string, tone?: 'info' | 'error') => void;
}

export function IngestAndRectifyView({
  ingestedItems,
  subs = [],
  foundItems = [],
  offlineActiveCount = 0,
  serverMode = 'proxy',
  initialSubTab = 'ingested',
  rectifyTriggerNonce = 0,
  onRefresh,
  onToast,
}: IngestAndRectifyViewProps) {
  const isStandalone = serverMode === 'pure_standalone';
  const [subTab, setSubTab] = useState<'ingested' | 'rectify' | 'found' | 'offline'>(initialSubTab);
  const [category, setCategory] = useState<'all' | MediaCategory>('all');
  const [kw, setKw] = useState('');
  const [confirmClearAll, setConfirmClearAll] = useState(false);
  const [busyId, setBusyId] = useState<number | 'all' | null>(null);

  useEffect(() => {
    if (rectifyTriggerNonce > 0) {
      setSubTab('rectify');
    } else if (initialSubTab) {
      setSubTab(initialSubTab);
    }
  }, [initialSubTab, rectifyTriggerNonce]);

  const filteredIngested = useMemo(() => {
    const q = kw.trim().toLowerCase();
    return ingestedItems.filter((item) => {
      if (category !== 'all' && item.category !== category) return false;
      if (!q) return true;
      return (
        item.title.toLowerCase().includes(q) ||
        item.archive_path.toLowerCase().includes(q) ||
        item.sub_category.toLowerCase().includes(q)
      );
    });
  }, [ingestedItems, category, kw]);

  const handleDeleteRecord = async (id: number) => {
    setBusyId(id);
    try {
      const res = await apiRequest<{ ok: boolean; msg: string }>('/api/ingested/delete', {
        method: 'POST',
        body: JSON.stringify({ ids: [id] }),
      });
      onToast(res.msg);
      await onRefresh();
    } catch (err) {
      onToast((err as Error).message, 'error');
    } finally {
      setBusyId(null);
    }
  };

  const handleClearAll = async () => {
    setBusyId('all');
    try {
      const res = await apiRequest<{ ok: boolean; msg: string }>('/api/ingested/delete', {
        method: 'POST',
        body: JSON.stringify({ clearAll: true }),
      });
      onToast(res.msg);
      setConfirmClearAll(false);
      await onRefresh();
    } catch (err) {
      onToast((err as Error).message, 'error');
    } finally {
      setBusyId(null);
    }
  };

  return (
    <div className="min-w-0 space-y-5">
      {/* Dedicated 2-Tab Header for Ingest Records + Library Rectification */}
      <div className="flex flex-col gap-3 rounded-xl border border-slate-200 bg-white p-3.5 sm:flex-row sm:items-center sm:justify-between sm:p-4 dark:border-slate-800 dark:bg-slate-900">
        <div className="flex flex-wrap items-center gap-3">
          <div className="flex items-center gap-1 rounded-lg bg-slate-100 p-1 dark:bg-slate-800">
            <button
              type="button"
              onClick={() => setSubTab('ingested')}
              className={`rounded-md px-3.5 py-1.5 text-xs font-medium transition-colors whitespace-nowrap ${
                subTab === 'ingested'
                  ? 'bg-white text-slate-900 shadow-xs dark:bg-slate-900 dark:text-slate-50'
                  : 'text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-100'
              }`}
            >
              入库记录 ({ingestedItems.length})
            </button>
            <button
              type="button"
              onClick={() => setSubTab('rectify')}
              className={`inline-flex items-center gap-1.5 rounded-md px-3.5 py-1.5 text-xs font-medium transition-colors whitespace-nowrap ${
                subTab === 'rectify'
                  ? 'bg-white text-slate-900 shadow-xs dark:bg-slate-900 dark:text-slate-50'
                  : 'text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-100'
              }`}
            >
              <ScanSearch className="h-3.5 w-3.5" />
              库矫正与核验
            </button>
            <button
              type="button"
              onClick={() => setSubTab('found')}
              className={`rounded-md px-3.5 py-1.5 text-xs font-medium transition-colors whitespace-nowrap ${
                subTab === 'found'
                  ? 'bg-white text-slate-900 shadow-xs dark:bg-slate-900 dark:text-slate-50'
                  : 'text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-100'
              }`}
            >
              转存命中历史 ({foundItems.length})
            </button>
            <button
              type="button"
              onClick={() => setSubTab('offline')}
              className={`inline-flex items-center gap-1.5 rounded-md px-3.5 py-1.5 text-xs font-medium transition-colors whitespace-nowrap ${
                subTab === 'offline'
                  ? 'bg-white text-slate-900 shadow-xs dark:bg-slate-900 dark:text-slate-50'
                  : 'text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-100'
              }`}
            >
              <CloudDownload className="h-3.5 w-3.5" />
              115 云下载{offlineActiveCount > 0 ? ` (${offlineActiveCount})` : ''}
            </button>
          </div>
          <span className="text-xs text-slate-500 dark:text-slate-400">
            {subTab === 'ingested'
              ? isStandalone
                ? '追踪每一次 115 自动分类归档与独立片库同步结果'
                : '追踪每一次自动归档入库与 Emby 刷新结果'
              : subTab === 'found'
                ? '追溯每条候选的匹配得分、闸口放行/拦截原因及 115/阿里转存结果'
                : subTab === 'offline'
                  ? '实时跟踪 Mikan 磁力等 115 离线下载任务，完成后自动由中转暂存区归档入库'
                  : isStandalone
                    ? '纯独立模式 · 扫描并修复 115 云端错位目录、混放错集、重复集与空目录'
                    : '外部 Emby 反代模式 · 扫描并修复 115 媒体库错位目录、混放错集、重复集与失效 STRM'}
          </span>
        </div>

        {subTab === 'ingested' && ingestedItems.length > 0 && (
          <div className="flex items-center gap-2 shrink-0">
            {confirmClearAll ? (
              <>
                <span className="text-xs text-rose-600 dark:text-rose-400">确认清空全部入库记录？</span>
                <button
                  type="button"
                  disabled={busyId === 'all'}
                  onClick={() => void handleClearAll()}
                  className="rounded-lg bg-rose-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-rose-700 disabled:opacity-50 whitespace-nowrap"
                >
                  确认清空
                </button>
                <button
                  type="button"
                  onClick={() => setConfirmClearAll(false)}
                  className="rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs text-slate-600 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-300"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              </>
            ) : (
              <button
                type="button"
                onClick={() => setConfirmClearAll(true)}
                className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-600 hover:border-rose-300 hover:text-rose-600 whitespace-nowrap dark:border-slate-700 dark:bg-slate-800 dark:text-slate-300 dark:hover:border-rose-800 dark:hover:text-rose-400"
              >
                <Trash2 className="h-3.5 w-3.5" />
                清空记录
              </button>
            )}
          </div>
        )}
      </div>

      {subTab === 'rectify' ? (
        <LibraryRectifyPanel
          serverMode={serverMode}
          externalTriggerNonce={rectifyTriggerNonce}
          onToast={onToast}
          onRefresh={onRefresh}
        />
      ) : subTab === 'found' ? (
        <FoundView subs={subs} initialItems={foundItems} onToast={onToast} />
      ) : subTab === 'offline' ? (
        <OfflineDownloadsPanel onRefresh={onRefresh} onToast={onToast} />
      ) : (
        <div className="space-y-4">
          <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
            <div className="flex max-w-full flex-wrap items-center gap-1 rounded-lg bg-slate-100 p-1 dark:bg-slate-800/80">
              {(['all', '电影', '剧集', '动漫', '纪录片'] as const).map((cat) => (
                <button
                  key={cat}
                  type="button"
                  onClick={() => setCategory(cat)}
                  className={`rounded-md px-3 py-1.5 text-xs font-medium transition-colors whitespace-nowrap ${
                    category === cat
                      ? 'bg-white text-slate-900 shadow-xs dark:bg-slate-900 dark:text-slate-50'
                      : 'text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-100'
                  }`}
                >
                  {cat === 'all' ? '全部分区' : cat}
                </button>
              ))}
            </div>

            <div className="relative w-full sm:w-64">
              <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
              <input
                value={kw}
                onChange={(e) => setKw(e.target.value)}
                placeholder="搜入库片名或归档目录…"
                className="w-full rounded-lg border border-slate-200 bg-white py-2 pl-9 pr-3 text-xs text-slate-900 focus:border-sky-500 focus:outline-none dark:border-slate-800 dark:bg-slate-900 dark:text-slate-100"
              />
            </div>
          </div>

          <div className="overflow-x-auto rounded-xl border border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-900">
            <table className="w-full min-w-[780px] border-collapse text-left text-sm">
              <thead>
                <tr className="border-b border-slate-200 text-xs font-medium text-slate-500 dark:border-slate-800 dark:text-slate-400">
                  <th className="px-4 py-3">入库时间</th>
                  <th className="px-4 py-3">片名与分集</th>
                  <th className="px-4 py-3">归档分区</th>
                  <th className="px-4 py-3">115 最终归档路径</th>
                  <th className="px-4 py-3">规格</th>
                  <th className="px-4 py-3">Emby 刷新状态</th>
                  <th className="px-4 py-3 text-right">操作</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-200 dark:divide-slate-800">
                {filteredIngested.length === 0 ? (
                  <tr>
                    <td colSpan={7} className="px-4 py-12 text-center text-xs text-slate-500">
                      暂无匹配的入库记录
                    </td>
                  </tr>
                ) : (
                  filteredIngested.map((item) => (
                    <tr key={item.id} className="hover:bg-slate-50/70 dark:hover:bg-slate-800/40">
                      <td className="px-4 py-3 font-mono text-xs tabular-nums text-slate-500 whitespace-nowrap dark:text-slate-400">
                        {formatDateTime(item.ts)}
                      </td>
                      <td className="px-4 py-3 text-xs whitespace-nowrap">
                        <span className="font-medium text-slate-900 dark:text-slate-100">
                          {item.title}
                        </span>
                        <span className="mx-1.5 text-slate-300 dark:text-slate-700">·</span>
                        <span className="font-mono tabular-nums text-slate-600 dark:text-slate-300">
                          {item.episode_label || '正片'}
                        </span>
                      </td>
                      <td className="px-4 py-3 text-xs whitespace-nowrap text-slate-600 dark:text-slate-300">
                        {item.category} / {item.sub_category}
                      </td>
                      <td
                        className="max-w-xs truncate px-4 py-3 font-mono text-[11px] text-slate-600 dark:text-slate-400"
                        title={item.archive_path}
                      >
                        {item.archive_path}
                      </td>
                      <td className="px-4 py-3 text-xs text-slate-600 whitespace-nowrap dark:text-slate-400">
                        {item.quality}
                      </td>
                      <td className="px-4 py-3 text-xs whitespace-nowrap">
                        <span
                          className={
                            item.emby_refresh_status === '自动刷新成功'
                              ? 'font-medium text-emerald-600 dark:text-emerald-400'
                              : item.emby_refresh_status === '库读取同步'
                                ? 'text-sky-600 dark:text-sky-400'
                                : 'text-amber-600 dark:text-amber-400'
                          }
                        >
                          {item.emby_refresh_status}
                        </span>
                      </td>
                      <td className="px-4 py-3 text-right whitespace-nowrap">
                        <button
                          type="button"
                          disabled={busyId === item.id}
                          onClick={() => void handleDeleteRecord(item.id)}
                          aria-label={`删除 ${item.title} 入库记录`}
                          className="inline-flex items-center gap-1 rounded px-2 py-1 text-xs text-slate-400 transition-colors hover:bg-rose-50 hover:text-rose-600 disabled:opacity-40 dark:hover:bg-rose-950/40 dark:hover:text-rose-400"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </button>
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </div>
  );
}

interface LogsViewProps {
  initialLogs: LogEntry[];
}

export function LogsView({ initialLogs }: LogsViewProps) {
  const [level, setLevel] = useState<LogLevel>('INFO');
  const [kw, setKw] = useState('');
  const [logs, setLogs] = useState<LogEntry[]>(initialLogs);
  const [loading, setLoading] = useState(false);

  const fetchLogs = async (lv = level) => {
    setLoading(true);
    try {
      const res = await apiRequest<{ items: LogEntry[] }>(`/api/logs?level=${lv}&limit=300`);
      setLogs(res.items || []);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    fetchLogs(level);
  }, [level]);

  const visible = kw.trim()
    ? logs.filter(
        (l) =>
          l.msg.toLowerCase().includes(kw.trim().toLowerCase()) ||
          l.stage.toLowerCase().includes(kw.trim().toLowerCase())
      )
    : logs;

  return (
    <div className="min-w-0 space-y-4">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex w-fit max-w-full flex-wrap items-center gap-1 rounded-lg bg-slate-100 p-1 dark:bg-slate-800/80">
          {(['DEBUG', 'INFO', 'WARN', 'ERROR'] as LogLevel[]).map((lv) => (
            <button
              key={lv}
              type="button"
              onClick={() => setLevel(lv)}
              className={`rounded-md px-3 py-1.5 font-mono text-xs font-medium transition-colors whitespace-nowrap shrink-0 ${
                level === lv
                  ? 'bg-white text-slate-900 shadow-xs dark:bg-slate-900 dark:text-slate-50'
                  : 'text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-100'
              }`}
            >
              {lv}
            </button>
          ))}
        </div>

        <div className="flex items-center gap-2">
          <div className="relative flex-1 sm:w-64">
            <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
            <input
              value={kw}
              onChange={(e) => setKw(e.target.value)}
              placeholder="过滤日志阶段或正文…"
              className="w-full rounded-lg border border-slate-200 bg-white py-2 pl-9 pr-3 text-sm text-slate-900 focus:border-sky-500 focus:outline-none dark:border-slate-800 dark:bg-slate-900 dark:text-slate-100"
            />
          </div>
          <button
            type="button"
            onClick={() => fetchLogs(level)}
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3.5 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50 whitespace-nowrap dark:border-slate-800 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
            刷新 ({visible.length})
          </button>
        </div>
      </div>

      <div className="overflow-hidden rounded-xl border border-slate-200 bg-slate-950 text-slate-200 dark:border-slate-800">
        <div className="max-h-[620px] overflow-y-auto divide-y divide-slate-900 font-mono text-xs">
          {visible.length === 0 ? (
            <div className="px-4 py-12 text-center text-slate-500">暂无该等级日志记录</div>
          ) : (
            visible.map((entry) => {
              const color =
                entry.level === 'ERROR'
                  ? 'text-rose-400'
                  : entry.level === 'WARN'
                    ? 'text-amber-400'
                    : entry.level === 'DEBUG'
                      ? 'text-slate-500'
                      : 'text-sky-400';
              return (
                <div
                  key={entry.id}
                  className="flex flex-col gap-1 px-4 py-2.5 sm:flex-row sm:items-baseline sm:gap-3"
                >
                  <span className="shrink-0 tabular-nums text-slate-500">
                    {formatDateTimeWithSec(entry.ts)}
                  </span>
                  <span className={`w-12 shrink-0 font-semibold ${color}`}>{entry.level}</span>
                  <span className="shrink-0 text-slate-400">[{entry.stage}]</span>
                  <span className="min-w-0 flex-1 break-all text-slate-200">{entry.msg}</span>
                </div>
              );
            })
          )}
        </div>
      </div>
    </div>
  );
}
