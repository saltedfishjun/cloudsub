import { useEffect, useState } from 'react';
import { ExternalLink, LayoutGrid, List, Palette, Play, RefreshCw, ScanSearch, Search, Sparkles } from 'lucide-react';
import { apiRequest, formatDateTime, formatRelative, formatTime, isSafeHttpHref } from '../lib/api';
import type {
  FoundRecord,
  IngestedItem,
  LibraryItem,
  LogEntry,
  LogLevel,
  MediaCategory,
  MediaType,
  Subscription,
} from '../types/cloudsub';
import { EmbyCoverStudioView } from './EmbyCoverStudioView';
import { LibraryRectifyPanel } from './LibraryRectifyPanel';
import { PosterArtwork } from './PosterArtwork';
import type { WebPlayTarget } from './WebPlayerModal';

interface FoundViewProps {
  subs: Subscription[];
  initialItems: FoundRecord[];
}

export function FoundView({ subs, initialItems }: FoundViewProps) {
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
                    {r.cloud === '115' ? '115' : '阿里云盘'}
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
                      {r.transferred ? '已归档' : r.matched ? '已跳过' : '已拦截'}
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
  ingestedItems: IngestedItem[];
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
  onToast: (msg: string, tone?: 'info' | 'error') => void;
}

export function EmbyLibraryView({
  subs,
  ingestedItems,
  onOpenDetail,
  onPlayMedia,
  onSyncLibrary,
  onRefreshEmby,
  onToast,
}: EmbyLibraryViewProps) {
  const [subTab, setSubTab] = useState<'library' | 'ingested' | 'covers' | 'rectify'>('library');
  const [category, setCategory] = useState<'all' | MediaCategory>('all');
  const [quality, setQuality] = useState<'all' | '4k' | 'dv' | '1080p'>('all');
  const [kw, setKw] = useState('');
  const [libraryItems, setLibraryItems] = useState<LibraryItem[]>([]);
  const [counts, setCounts] = useState<Record<string, number>>({ all: 0, 电影: 0, 剧集: 0, 动漫: 0, 纪录片: 0 });
  const [totalFiles, setTotalFiles] = useState(0);
  const [embyUrl, setEmbyUrl] = useState('');
  const [loading, setLoading] = useState(true);
  const [syncing, setSyncing] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [viewMode, setViewMode] = useState<'poster' | 'table'>('poster');
  const [embyServerMode, setEmbyServerMode] = useState<'proxy' | 'pure_standalone' | 'hybrid'>('proxy');

  const subByTmdb = new Map(subs.map((s) => [s.tmdb_id, s]));

  const loadEmbyLibrary = async () => {
    setLoading(true);
    try {
      const qs = new URLSearchParams();
      if (category !== 'all') qs.set('category', category);
      if (quality !== 'all') qs.set('quality', quality);
      if (kw.trim()) qs.set('q', kw.trim());
      const res = await apiRequest<{
        items: LibraryItem[];
        counts: Record<string, number>;
        total_files: number;
        emby_url: string;
        emby_server_mode?: 'proxy' | 'pure_standalone' | 'hybrid';
      }>(`/api/emby/library?${qs.toString()}`);
      setLibraryItems(res.items || []);
      setCounts(res.counts || {});
      setTotalFiles(res.total_files || 0);
      setEmbyUrl(res.emby_url || '');
      if (res.emby_server_mode) setEmbyServerMode(res.emby_server_mode);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadEmbyLibrary();
  }, [category, quality, ingestedItems.length]);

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

  const filteredIngested = ingestedItems.filter((item) => {
    if (category !== 'all' && item.category !== category) return false;
    if (!kw.trim()) return true;
    const q = kw.trim().toLowerCase();
    return (
      item.title.toLowerCase().includes(q) ||
      item.archive_path.toLowerCase().includes(q) ||
      item.sub_category.toLowerCase().includes(q)
    );
  });

  return (
    <div className="min-w-0 space-y-5">
      {/* Top Sub-Tab Switcher + Emby Connection Actions */}
      <div className="flex flex-col gap-3 rounded-xl border border-slate-200 bg-white p-3.5 sm:p-4 lg:flex-row lg:items-center lg:justify-between dark:border-slate-800 dark:bg-slate-900">
        <div className="flex min-w-0 flex-wrap items-center gap-2.5 sm:gap-3">
          <div className="flex max-w-full flex-wrap items-center gap-1 rounded-lg bg-slate-100 p-1 dark:bg-slate-800">
            <button
              type="button"
              onClick={() => setSubTab('library')}
              className={`rounded-md px-3 py-1.5 text-xs font-medium transition-colors whitespace-nowrap sm:px-3.5 ${
                subTab === 'library'
                  ? 'bg-white text-slate-900 shadow-xs dark:bg-slate-900 dark:text-slate-50'
                  : 'text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-100'
              }`}
            >
              {embyServerMode === 'pure_standalone' ? '115 云端片库' : 'Emby 媒体库'} ({counts.all || 0})
            </button>
            <button
              type="button"
              onClick={() => setSubTab('ingested')}
              className={`rounded-md px-3 py-1.5 text-xs font-medium transition-colors whitespace-nowrap sm:px-3.5 ${
                subTab === 'ingested'
                  ? 'bg-white text-slate-900 shadow-xs dark:bg-slate-900 dark:text-slate-50'
                  : 'text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-100'
              }`}
            >
              入库记录 ({ingestedItems.length})
            </button>
            <button
              type="button"
              onClick={() => setSubTab('covers')}
              className={`inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-medium transition-colors whitespace-nowrap sm:px-3.5 ${
                subTab === 'covers'
                  ? 'bg-white text-slate-900 shadow-xs dark:bg-slate-900 dark:text-slate-50'
                  : 'text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-100'
              }`}
            >
              <Palette className="h-3.5 w-3.5" />
              封面工坊
            </button>
            <button
              type="button"
              onClick={() => setSubTab('rectify')}
              className={`inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-medium transition-colors whitespace-nowrap sm:px-3.5 ${
                subTab === 'rectify'
                  ? 'bg-white text-slate-900 shadow-xs dark:bg-slate-900 dark:text-slate-50'
                  : 'text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-100'
              }`}
            >
              <ScanSearch className="h-3.5 w-3.5" />
              库矫正与核验
            </button>
          </div>
          <div className="min-w-0 break-all text-xs text-slate-500 dark:text-slate-400">
            <span className="font-mono tabular-nums text-slate-800 dark:text-slate-200">
              {totalFiles.toLocaleString()}
            </span>{' '}
            个媒体文件
            {embyServerMode === 'pure_standalone' ? (
              <>
                <span className="mx-1.5" aria-hidden="true">·</span>
                <span>115 云端直连（已自动排除临时点播）</span>
              </>
            ) : embyUrl ? (
              <>
                <span className="mx-1.5" aria-hidden="true">·</span>
                <span className="font-mono break-all">{embyUrl}</span>
              </>
            ) : null}
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2 shrink-0">
          <button
            type="button"
            disabled={syncing}
            onClick={handleSync}
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3.5 py-2 text-xs font-medium text-slate-700 transition-colors hover:bg-slate-50 disabled:opacity-50 whitespace-nowrap shrink-0 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${syncing ? 'animate-spin' : ''}`} />
            {syncing
              ? '同步中…'
              : embyServerMode === 'pure_standalone'
                ? '扫描 115 片库'
                : '读取 Emby 库'}
          </button>
          {embyServerMode !== 'pure_standalone' && (
            <button
              type="button"
              disabled={refreshing}
              onClick={handleEmbyRefresh}
              className="inline-flex items-center gap-1.5 rounded-lg bg-slate-900 px-3.5 py-2 text-xs font-medium text-white transition-colors hover:bg-slate-800 disabled:opacity-50 whitespace-nowrap shrink-0 dark:bg-sky-600 dark:hover:bg-sky-500"
            >
              <Sparkles className="h-3.5 w-3.5" />
              {refreshing ? '通知扫库中…' : '触发 Emby 刷新'}
            </button>
          )}
        </div>
      </div>

      {/* Category Filter + Search Bar (hidden in Cover Studio / Rectify mode) */}
      {subTab !== 'covers' && subTab !== 'rectify' && (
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

          {subTab === 'library' && (
            <select
              value={quality}
              onChange={(e) => setQuality(e.target.value as typeof quality)}
              aria-label="按清晰度筛选"
              className="rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs font-medium text-slate-700 focus:border-sky-500 focus:outline-none dark:border-slate-800 dark:bg-slate-900 dark:text-slate-200"
            >
              <option value="all">全部规格</option>
              <option value="4k">仅看 4K / 2160p</option>
              <option value="dv">仅看杜比视界 / HDR</option>
              <option value="1080p">仅看 1080p（可洗版）</option>
            </select>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <form
            onSubmit={(e) => {
              e.preventDefault();
              if (subTab === 'library') loadEmbyLibrary();
            }}
            className="flex flex-1 items-center gap-2 sm:flex-initial"
          >
            <div className="relative flex-1 sm:w-60">
              <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
              <input
                value={kw}
                onChange={(e) => setKw(e.target.value)}
                placeholder={subTab === 'library' ? '搜片名、TMDB ID 或归档路径…' : '搜入库片名或归档目录…'}
                className="w-full rounded-lg border border-slate-200 bg-white py-2 pl-9 pr-3 text-sm text-slate-900 focus:border-sky-500 focus:outline-none dark:border-slate-800 dark:bg-slate-900 dark:text-slate-100"
              />
            </div>
            {subTab === 'library' && (
              <button
                type="submit"
                className="rounded-lg border border-slate-200 bg-white px-3.5 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50 whitespace-nowrap shrink-0 dark:border-slate-800 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800"
              >
                查询
              </button>
            )}
          </form>

          {subTab === 'library' && (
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
          )}
        </div>
      </div>
      )}

      {/* Tab 3: Modular Emby Cover Studio / Tab 4: 115 Library Rectify */}
      {subTab === 'covers' ? (
        <EmbyCoverStudioView onToast={onToast} />
      ) : subTab === 'rectify' ? (
        <LibraryRectifyPanel onToast={onToast} onRefresh={loadEmbyLibrary} />
      ) : subTab === 'library' && viewMode === 'poster' ? (
        loading && libraryItems.length === 0 ? (
          <div className="grid grid-cols-2 gap-4 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 xl:grid-cols-6">
            {Array.from({ length: 12 }).map((_, idx) => (
              <div key={idx} className="space-y-2">
                <div className="aspect-[2/3] w-full animate-pulse rounded-lg border border-slate-200 bg-slate-200/70 dark:border-slate-800 dark:bg-slate-800/60" />
                <div className="h-3.5 w-3/4 animate-pulse rounded bg-slate-200/70 dark:bg-slate-800/60" />
                <div className="h-3 w-1/2 animate-pulse rounded bg-slate-200/60 dark:bg-slate-800/50" />
              </div>
            ))}
          </div>
        ) : libraryItems.length === 0 ? (
          <div className="rounded-xl border border-slate-200 bg-white px-6 py-14 text-center dark:border-slate-800 dark:bg-slate-900">
            <p className="text-sm font-medium text-slate-700 dark:text-slate-200">
              当前筛选条件下未找到正式媒体库作品
            </p>
            <p className="mt-1.5 text-xs text-slate-500 dark:text-slate-400">
              临时点播缓存已自动隐藏，点击右上角「{embyServerMode === 'pure_standalone' ? '扫描 115 片库' : '读取 Emby 库'}」同步最新片库索引。
            </p>
          </div>
        ) : (
          <div className="grid grid-cols-2 gap-x-4 gap-y-5 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 xl:grid-cols-6">
            {libraryItems.map((item) => {
              const linkedSub = item.tmdb_id ? subByTmdb.get(item.tmdb_id) : undefined;
              const missing = Math.max(0, item.total_eps - item.have_eps);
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
                  onClick={() =>
                    onOpenDetail({
                      tmdb_id: item.tmdb_id,
                      media_type: item.media_type,
                      title: item.title,
                      year: item.year,
                      poster: item.poster,
                    })
                  }
                  className="group flex min-w-0 cursor-pointer flex-col"
                >
                  <div className="relative aspect-[2/3] w-full overflow-hidden rounded-lg border border-slate-200 bg-slate-100 transition-colors group-hover:border-sky-400/80 dark:border-slate-800 dark:bg-slate-900 dark:group-hover:border-sky-500/70">
                    <PosterArtwork
                      src={item.poster}
                      title={item.title}
                      year={item.year}
                      mediaType={item.media_type}
                      className="h-full w-full transition-transform duration-300 group-hover:scale-[1.03]"
                    />

                    {/* Measured bottom scrim for crisp white typography */}
                    <div className="pointer-events-none absolute inset-x-0 bottom-0 h-20 bg-gradient-to-t from-black/85 via-black/40 to-transparent" />

                    {/* Center hover direct-play action */}
                    {onPlayMedia && (
                      <div className="pointer-events-none absolute inset-0 flex items-center justify-center bg-black/0 transition-colors duration-200 group-hover:bg-black/25">
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            onPlayMedia({
                              cloudId: item.id.startsWith('cs_cloud_') ? item.id : undefined,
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
                          missing > 0 ? 'text-amber-300' : 'text-emerald-300'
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
                      {onPlayMedia && (
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            onPlayMedia({
                              cloudId: item.id.startsWith('cs_cloud_') ? item.id : undefined,
                              tmdbId: item.tmdb_id || undefined,
                              mediaType: item.media_type,
                              title: item.title,
                              year: item.year,
                              poster: item.poster,
                            });
                          }}
                          aria-label={`直接播放 ${item.title}`}
                          title="直接播放"
                          className="shrink-0 rounded p-1 text-slate-400 transition-colors hover:bg-sky-50 hover:text-sky-600 dark:hover:bg-sky-950/60 dark:hover:text-sky-400"
                        >
                          <Play className="h-3.5 w-3.5" />
                        </button>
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
                      {missing > 0 ? (
                        <span className="font-medium text-amber-600 dark:text-amber-400">
                          缺 {missing} 集{linkedSub ? ' · 追更中' : ''}
                        </span>
                      ) : linkedSub ? (
                        <span
                          className={
                            linkedSub.status === 'done'
                              ? 'text-emerald-600 dark:text-emerald-400'
                              : 'text-sky-600 dark:text-sky-400'
                          }
                        >
                          {linkedSub.status === 'done' ? '已完结洗版监控' : '追更中'}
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
        )
      ) : subTab === 'library' ? (
        <div className="overflow-x-auto rounded-xl border border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-900">
          <table className="w-full min-w-[820px] border-collapse text-left text-sm">
            <thead>
              <tr className="border-b border-slate-200 text-xs font-medium text-slate-500 dark:border-slate-800 dark:text-slate-400">
                <th className="px-4 py-3">作品</th>
                <th className="px-4 py-3">分类分区</th>
                <th className="px-4 py-3">归档目录路径</th>
                <th className="px-4 py-3">库存集数</th>
                <th className="px-4 py-3">最高规格 / 体积</th>
                <th className="px-4 py-3">订阅联动</th>
                <th className="px-4 py-3 text-right">最近扫描</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-200 dark:divide-slate-800">
              {loading ? (
                <tr>
                  <td colSpan={7} className="px-4 py-10 text-center text-xs text-slate-500">
                    正在读取 Emby 媒体库索引…
                  </td>
                </tr>
              ) : libraryItems.length === 0 ? (
                <tr>
                  <td colSpan={7} className="px-4 py-10 text-center text-xs text-slate-500">
                    当前筛选条件下未找到 Emby 媒体库条目
                  </td>
                </tr>
              ) : (
                libraryItems.map((item) => {
                  const linkedSub = subByTmdb.get(item.tmdb_id);
                  const missing = Math.max(0, item.total_eps - item.have_eps);
                  return (
                    <tr
                      key={item.id}
                      onClick={() =>
                        onOpenDetail({
                          tmdb_id: item.tmdb_id,
                          media_type: item.media_type,
                          title: item.title,
                          year: item.year,
                          poster: item.poster,
                        })
                      }
                      className="cursor-pointer transition-colors hover:bg-slate-50/80 dark:hover:bg-slate-800/40"
                    >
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
                              {item.year} · TMDB #{item.tmdb_id}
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
                            missing > 0
                              ? 'font-medium text-amber-600 dark:text-amber-400'
                              : 'text-emerald-600 dark:text-emerald-400'
                          }
                        >
                          {item.media_type === 'movie'
                            ? '正片已入库'
                            : `${item.have_eps}/${item.total_eps} 集`}
                        </span>
                        {item.special_eps > 0 ? (
                          <span className="ml-1 text-[11px] text-slate-400">
                            +S0({item.special_eps})
                          </span>
                        ) : null}
                      </td>
                      <td className="px-4 py-3 text-xs whitespace-nowrap">
                        <div className="text-slate-800 dark:text-slate-200">{item.quality}</div>
                        <div className="font-mono text-[11px] tabular-nums text-slate-400">
                          {item.size_gb} GB
                        </div>
                      </td>
                      <td className="px-4 py-3 text-xs whitespace-nowrap">
                        {linkedSub ? (
                          <span
                            className={
                              linkedSub.status === 'done'
                                ? 'text-emerald-600 dark:text-emerald-400'
                                : 'text-sky-600 dark:text-sky-400'
                            }
                          >
                            {linkedSub.status === 'done' ? '已完结洗版监控' : '追更中'}
                          </span>
                        ) : (
                          <span className="text-slate-400">未订阅（点击管理）</span>
                        )}
                      </td>
                      <td className="px-4 py-3 text-right whitespace-nowrap">
                        <div className="inline-flex items-center justify-end gap-2">
                          {onPlayMedia && (
                            <button
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation();
                                onPlayMedia({
                                  cloudId: item.id.startsWith('cs_cloud_') ? item.id : undefined,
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
                          <span className="font-mono text-xs tabular-nums text-slate-500 dark:text-slate-400">
                            {formatRelative(item.updated_at)}
                          </span>
                        </div>
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      ) : (
        /* Tab 2: Ingest Records Timeline */
        <div className="overflow-x-auto rounded-xl border border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-900">
          <table className="w-full min-w-[760px] border-collapse text-left text-sm">
            <thead>
              <tr className="border-b border-slate-200 text-xs font-medium text-slate-500 dark:border-slate-800 dark:text-slate-400">
                <th className="px-4 py-3">入库时间</th>
                <th className="px-4 py-3">片名与分集</th>
                <th className="px-4 py-3">归档分区</th>
                <th className="px-4 py-3">115 最终归档路径</th>
                <th className="px-4 py-3">规格</th>
                <th className="px-4 py-3">Emby 刷新状态</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-200 dark:divide-slate-800">
              {filteredIngested.length === 0 ? (
                <tr>
                  <td colSpan={6} className="px-4 py-10 text-center text-xs text-slate-500">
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
                  </tr>
                ))
              )}
            </tbody>
          </table>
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
                    {formatTime(entry.ts)}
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
