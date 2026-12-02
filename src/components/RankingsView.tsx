import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Check, ChevronDown, Loader2, Plus, RefreshCw, Search } from 'lucide-react';
import { apiRequest } from '../lib/api';
import type {
  RankingCategoryKey,
  RankingItem,
  RankingSourceMode,
  Subscription,
} from '../types/cloudsub';
import { PosterArtwork } from './PosterArtwork';

interface RankingsViewProps {
  subs: Subscription[];
  onOpenDetail: (item: RankingItem) => void;
  onQuickSubscribe: (item: RankingItem) => Promise<void>;
}

interface RankingsResponse {
  items: RankingItem[];
  page: number;
  page_size: number;
  total_pages: number;
  has_more: boolean;
  source: string;
  source_mode: RankingSourceMode;
  source_label: string;
  fallback_used?: boolean;
}

const CATEGORY_OPTIONS: Array<{
  id: RankingCategoryKey;
  label: string;
  domesticOnly?: boolean;
}> = [
  { id: 'all', label: '全部热门' },
  { id: 'movie', label: '热门电影' },
  { id: 'tv', label: '热播剧集' },
  { id: 'anime', label: '热门动漫' },
  { id: 'chinese', label: '华语精选' },
  { id: 'variety', label: '热门综艺', domesticOnly: true },
  { id: 'top_rated', label: '高分口碑' },
  { id: 'documentary', label: '纪录片' },
  { id: 'upcoming', label: '即将上映' },
];

const SORT_OPTIONS: Array<{ id: 'trending' | 'popular' | 'latest'; label: string }> = [
  { id: 'trending', label: '热门趋势' },
  { id: 'popular', label: '高分口碑' },
  { id: 'latest', label: '最新上线' },
];

const YEAR_OPTIONS = [
  { value: '', label: '全部年份' },
  { value: '2026', label: '2026' },
  { value: '2025', label: '2025' },
  { value: '2024', label: '2024' },
  { value: '2023', label: '2023' },
  { value: '2022', label: '2022' },
  { value: '2021', label: '2021' },
  { value: '2020', label: '2020' },
];

const TMDB_GENRE_OPTIONS = [
  { value: '', label: '全部题材' },
  { value: '动作', label: '动作' },
  { value: '科幻', label: '科幻' },
  { value: '悬疑', label: '悬疑' },
  { value: '喜剧', label: '喜剧' },
  { value: '剧情', label: '剧情' },
  { value: '犯罪', label: '犯罪' },
  { value: '爱情', label: '爱情' },
  { value: '奇幻', label: '奇幻' },
  { value: '惊悚', label: '惊悚' },
  { value: '战争', label: '战争' },
];

function normalizeMatchTitle(raw: string): string {
  return String(raw || '')
    .toLowerCase()
    .replace(/[\s\-_:：·•.,!！?？'"“”‘’()（）[\]【】]/g, '');
}

function formatScorePrefix(item: RankingItem): string {
  if (item.source === 'douban' || item.tmdb_id >= 900_000_000) return '豆瓣';
  if (item.source === 'bangumi' || item.tmdb_id >= 800_000_000) return 'BGM';
  return 'TMDB';
}

function itemUniqueKey(item: RankingItem): string {
  return `${item.media_type}:${item.tmdb_id}`;
}

export function RankingsView({
  subs,
  onOpenDetail,
  onQuickSubscribe,
}: RankingsViewProps) {
  const [sourceMode, setSourceMode] = useState<RankingSourceMode>('domestic');
  const [category, setCategory] = useState<RankingCategoryKey>('all');
  const [sort, setSort] = useState<'trending' | 'popular' | 'latest'>('trending');
  const [year, setYear] = useState('');
  const [genre, setGenre] = useState('');

  const [searchInput, setSearchInput] = useState('');
  const [activeQuery, setActiveQuery] = useState('');

  const [items, setItems] = useState<RankingItem[]>([]);
  const [page, setPage] = useState(1);
  const [totalPages, setTotalPages] = useState(1);
  const [hasMore, setHasMore] = useState(false);
  const [sourceLabel, setSourceLabel] = useState('豆瓣 / Bangumi 实时热播');
  const [fallbackUsed, setFallbackUsed] = useState(false);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [subscribingKey, setSubscribingKey] = useState<string | null>(null);

  const requestSeqRef = useRef(0);
  const sentinelRef = useRef<HTMLDivElement | null>(null);

  const visibleCategories = useMemo(
    () => CATEGORY_OPTIONS.filter((opt) => !opt.domesticOnly || sourceMode === 'domestic'),
    [sourceMode]
  );

  // If user switches to TMDB while on domestic-only "variety", reset to "tv"
  useEffect(() => {
    if (sourceMode === 'tmdb' && category === 'variety') {
      setCategory('tv');
    }
  }, [sourceMode, category]);

  const { subByKey, subByNormTitle } = useMemo(() => {
    const byKey = new Map<string, Subscription>();
    const byNorm = new Map<string, Subscription>();
    for (const s of subs) {
      byKey.set(`${s.media_type}:${s.tmdb_id}`, s);
      const t1 = normalizeMatchTitle(s.official || s.title);
      if (t1) byNorm.set(`${s.media_type}:${t1}`, s);
      const t2 = normalizeMatchTitle(s.title);
      if (t2) byNorm.set(`${s.media_type}:${t2}`, s);
    }
    return { subByKey: byKey, subByNormTitle: byNorm };
  }, [subs]);

  const findMatchedSub = useCallback(
    (item: RankingItem): Subscription | undefined => {
      const direct = subByKey.get(itemUniqueKey(item));
      if (direct) return direct;
      const norm = normalizeMatchTitle(item.title);
      if (!norm) return undefined;
      return subByNormTitle.get(`${item.media_type}:${norm}`);
    },
    [subByKey, subByNormTitle]
  );

  const fetchPage = useCallback(
    async (targetPage: number, opts?: { append?: boolean; forceRefresh?: boolean }) => {
      const append = Boolean(opts?.append);
      const forceRefresh = Boolean(opts?.forceRefresh);
      const seq = ++requestSeqRef.current;

      if (append) {
        setLoadingMore(true);
      } else {
        setLoading(true);
      }

      try {
        if (activeQuery.trim()) {
          const searchKind =
            category === 'movie'
              ? 'movie'
              : category === 'tv' || category === 'anime' || category === 'variety'
                ? 'tv'
                : 'multi';
          const res = await apiRequest<{
            items: RankingItem[];
            source?: string;
          }>(
            `/api/search?kw=${encodeURIComponent(activeQuery.trim())}&kind=${searchKind}&source=${sourceMode}`
          );
          if (seq !== requestSeqRef.current) return;
          setItems(res.items || []);
          setPage(1);
          setTotalPages(1);
          setHasMore(false);
          setFallbackUsed(false);
          setSourceLabel(
            res.source === 'domestic'
              ? '豆瓣 / Bangumi 实时检索'
              : res.source === 'tmdb'
                ? 'TMDB 全库检索'
                : '本地缓存检索'
          );
          return;
        }

        const qs = new URLSearchParams({
          source: sourceMode,
          category,
          sort,
          page: String(targetPage),
          page_size: '24',
        });
        if (year) qs.set('year', year);
        if (genre && sourceMode === 'tmdb') qs.set('genre', genre);
        if (forceRefresh) qs.set('refresh', '1');

        const res = await apiRequest<RankingsResponse>(`/api/rankings?${qs.toString()}`);
        if (seq !== requestSeqRef.current) return;

        const incoming = res.items || [];
        setItems((prev) => {
          if (!append) return incoming;
          const seen = new Set(prev.map(itemUniqueKey));
          const merged = [...prev];
          for (const it of incoming) {
            const k = itemUniqueKey(it);
            if (!seen.has(k)) {
              seen.add(k);
              merged.push(it);
            }
          }
          return merged;
        });
        setPage(res.page || targetPage);
        setTotalPages(res.total_pages || targetPage);
        setHasMore(Boolean(res.has_more));
        setSourceLabel(res.source_label || (sourceMode === 'domestic' ? '豆瓣 / Bangumi 实时热播' : 'TMDB 实时片库'));
        setFallbackUsed(Boolean(res.fallback_used));
      } catch {
        if (seq !== requestSeqRef.current) return;
        if (!append) {
          setItems([]);
          setHasMore(false);
        }
      } finally {
        if (seq === requestSeqRef.current) {
          setLoading(false);
          setLoadingMore(false);
        }
      }
    },
    [activeQuery, sourceMode, category, sort, year, genre]
  );

  // Reload page 1 whenever filters or active search query change
  useEffect(() => {
    void fetchPage(1, { append: false, forceRefresh: false });
  }, [fetchPage]);

  // Real-time infinite scroll sentinel
  useEffect(() => {
    const el = sentinelRef.current;
    if (!el || !hasMore || loading || loadingMore || activeQuery.trim()) return;
    if (typeof IntersectionObserver === 'undefined') return;

    const observer = new IntersectionObserver(
      (entries) => {
        if (entries[0]?.isIntersecting) {
          void fetchPage(page + 1, { append: true });
        }
      },
      { rootMargin: '280px 0px' }
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, [hasMore, loading, loadingMore, activeQuery, page, fetchPage]);

  const handleSearchSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    setActiveQuery(searchInput.trim());
  };

  const handleSubClick = async (e: React.MouseEvent, item: RankingItem) => {
    e.stopPropagation();
    const key = itemUniqueKey(item);
    setSubscribingKey(key);
    try {
      await onQuickSubscribe(item);
    } finally {
      setSubscribingKey(null);
    }
  };

  return (
    <div className="min-w-0 space-y-5">
      {/* Row 1: Source Switcher + Search + Refresh */}
      <div className="flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <div className="flex max-w-full items-center gap-1 rounded-lg bg-slate-100 p-1 dark:bg-slate-800/80">
            <button
              type="button"
              onClick={() => setSourceMode('domestic')}
              className={`rounded-md px-3 py-1.5 text-xs font-medium transition-colors whitespace-nowrap shrink-0 ${
                sourceMode === 'domestic'
                  ? 'bg-white text-slate-900 shadow-xs dark:bg-slate-900 dark:text-slate-50'
                  : 'text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-100'
              }`}
            >
              国内热播（免 Key）
            </button>
            <button
              type="button"
              onClick={() => setSourceMode('tmdb')}
              className={`rounded-md px-3 py-1.5 text-xs font-medium transition-colors whitespace-nowrap shrink-0 ${
                sourceMode === 'tmdb'
                  ? 'bg-white text-slate-900 shadow-xs dark:bg-slate-900 dark:text-slate-50'
                  : 'text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-100'
              }`}
            >
              TMDB 全库
            </button>
          </div>

          {!activeQuery && (
            <div className="flex flex-wrap items-center gap-2">
              <select
                value={sort}
                onChange={(e) => setSort(e.target.value as 'trending' | 'popular' | 'latest')}
                aria-label="排序方式"
                className="rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-700 focus:border-sky-500 focus:outline-none dark:border-slate-800 dark:bg-slate-900 dark:text-slate-200"
              >
                {SORT_OPTIONS.map((opt) => (
                  <option key={opt.id} value={opt.id}>
                    {opt.label}
                  </option>
                ))}
              </select>

              <select
                value={year}
                onChange={(e) => setYear(e.target.value)}
                aria-label="筛选年份"
                className="rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 font-mono text-xs tabular-nums text-slate-700 focus:border-sky-500 focus:outline-none dark:border-slate-800 dark:bg-slate-900 dark:text-slate-200"
              >
                {YEAR_OPTIONS.map((opt) => (
                  <option key={opt.value || 'all'} value={opt.value}>
                    {opt.label}
                  </option>
                ))}
              </select>

              {sourceMode === 'tmdb' && (
                <select
                  value={genre}
                  onChange={(e) => setGenre(e.target.value)}
                  aria-label="筛选题材"
                  className="rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-700 focus:border-sky-500 focus:outline-none dark:border-slate-800 dark:bg-slate-900 dark:text-slate-200"
                >
                  {TMDB_GENRE_OPTIONS.map((opt) => (
                    <option key={opt.value || 'all'} value={opt.value}>
                      {opt.label}
                    </option>
                  ))}
                </select>
              )}
            </div>
          )}
        </div>

        <form onSubmit={handleSearchSubmit} className="flex items-center gap-2">
          <div className="relative flex-1 sm:w-72">
            <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
            <input
              value={searchInput}
              onChange={(e) => {
                setSearchInput(e.target.value);
                if (!e.target.value.trim() && activeQuery) setActiveQuery('');
              }}
              placeholder={
                sourceMode === 'domestic'
                  ? '搜豆瓣 / 番剧片名、原名或年份…'
                  : '搜 TMDB 片名、原名或年份…'
              }
              className="w-full rounded-lg border border-slate-200 bg-white py-2 pl-9 pr-3 text-sm text-slate-900 placeholder:text-slate-400 focus:border-sky-500 focus:outline-none dark:border-slate-800 dark:bg-slate-900 dark:text-slate-100"
            />
          </div>
          <button
            type="submit"
            className="rounded-lg bg-slate-900 px-4 py-2 text-xs font-medium text-white transition-colors hover:bg-slate-800 whitespace-nowrap shrink-0 dark:bg-sky-600 dark:hover:bg-sky-500"
          >
            检索
          </button>
          <button
            type="button"
            onClick={() => void fetchPage(1, { append: false, forceRefresh: true })}
            aria-label="强制刷新榜单"
            title="忽略短期缓存，重新拉取最新榜单"
            className="rounded-lg border border-slate-200 bg-white p-2 text-slate-600 transition-colors hover:bg-slate-50 hover:text-slate-900 dark:border-slate-800 dark:bg-slate-900 dark:text-slate-400 dark:hover:bg-slate-800 dark:hover:text-slate-100"
          >
            <RefreshCw className={`h-4 w-4 ${loading ? 'animate-spin' : ''}`} />
          </button>
        </form>
      </div>

      {/* Row 2: Expanded Category Tabs (synced with Emby virtual libraries) */}
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-200 pb-3 dark:border-slate-800">
        <div className="flex max-w-full flex-wrap items-center gap-1">
          {visibleCategories.map((opt) => (
            <button
              key={opt.id}
              type="button"
              onClick={() => {
                setCategory(opt.id);
                if (activeQuery) {
                  setSearchInput('');
                  setActiveQuery('');
                }
              }}
              className={`rounded-md px-3 py-1.5 text-xs font-medium transition-colors whitespace-nowrap shrink-0 ${
                category === opt.id && !activeQuery
                  ? 'bg-slate-900 text-white dark:bg-sky-600 dark:text-white'
                  : 'text-slate-600 hover:bg-slate-100 hover:text-slate-900 dark:text-slate-400 dark:hover:bg-slate-800/80 dark:hover:text-slate-100'
              }`}
            >
              {opt.label}
            </button>
          ))}
        </div>

        <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-xs text-slate-500 dark:text-slate-400">
          <span>{sourceLabel}</span>
          <span aria-hidden="true">·</span>
          <span className="font-mono tabular-nums">
            已加载 {items.length} 部
            {!activeQuery && totalPages > 1 ? `（第 ${page}/${totalPages} 页）` : ''}
          </span>
          {fallbackUsed && (
            <>
              <span aria-hidden="true">·</span>
              <span className="text-amber-600 dark:text-amber-400">已自动切换备用源</span>
            </>
          )}
        </div>
      </div>

      {activeQuery && (
        <div className="flex items-center justify-between border-b border-slate-200 pb-3 text-xs text-slate-500 dark:border-slate-800 dark:text-slate-400">
          <span>
            关键词「<strong className="font-medium text-slate-900 dark:text-slate-100">{activeQuery}</strong>」共找到{' '}
            <span className="font-mono tabular-nums">{items.length}</span> 个条目
          </span>
          <button
            type="button"
            onClick={() => {
              setSearchInput('');
              setActiveQuery('');
            }}
            className="font-medium text-sky-600 hover:underline dark:text-sky-400"
          >
            返回热门榜单
          </button>
        </div>
      )}

      {/* Poster Grid */}
      {loading ? (
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 sm:gap-5 lg:grid-cols-4 xl:grid-cols-5">
          {Array.from({ length: 10 }).map((_, i) => (
            <div
              key={i}
              className="overflow-hidden rounded-xl border border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-900"
            >
              <div className="aspect-[3/4] animate-pulse bg-slate-200 dark:bg-slate-800" />
              <div className="space-y-2 p-3.5">
                <div className="h-4 w-3/4 animate-pulse rounded bg-slate-200 dark:bg-slate-800" />
                <div className="h-3 w-1/2 animate-pulse rounded bg-slate-100 dark:bg-slate-800/70" />
              </div>
            </div>
          ))}
        </div>
      ) : items.length === 0 ? (
        <div className="rounded-xl border border-slate-200 bg-white py-16 text-center dark:border-slate-800 dark:bg-slate-900">
          <p className="text-sm text-slate-500 dark:text-slate-400">
            {sourceMode === 'tmdb'
              ? '暂无匹配条目，若尚未配置 TMDB API Key 可切换至「国内热播（免 Key）」实时浏览。'
              : '暂无匹配榜单条目，请尝试切换分类、放宽年份筛选或点击右上角刷新。'}
          </p>
          {sourceMode === 'tmdb' && (
            <button
              type="button"
              onClick={() => setSourceMode('domestic')}
              className="mt-3 rounded-lg bg-slate-900 px-4 py-2 text-xs font-medium text-white transition-colors hover:bg-slate-800 dark:bg-sky-600 dark:hover:bg-sky-500"
            >
              切换至国内热播（免 Key）
            </button>
          )}
        </div>
      ) : (
        <>
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 sm:gap-5 lg:grid-cols-4 xl:grid-cols-5">
            {items.map((item) => {
              const key = itemUniqueKey(item);
              const existingSub = findMatchedSub(item);
              const scorePrefix = formatScorePrefix(item);
              const hasPanSouCount = (item.res?.total || 0) > 0;
              return (
                <article
                  key={key}
                  onClick={() => onOpenDetail(item)}
                  className="group flex cursor-pointer flex-col overflow-hidden rounded-xl border border-slate-200 bg-white transition-colors hover:border-slate-300 dark:border-slate-800 dark:bg-slate-900 dark:hover:border-slate-700"
                >
                  <div className="relative aspect-[3/4] w-full overflow-hidden">
                    <PosterArtwork
                      src={item.poster}
                      title={item.title}
                      year={item.year}
                      mediaType={item.media_type}
                      className="h-full w-full"
                    />
                    <div className="pointer-events-none absolute inset-x-0 bottom-0 bg-gradient-to-t from-slate-950/85 via-slate-950/35 to-transparent px-3 pb-2.5 pt-8">
                      <div className="flex items-center justify-between text-[11px] font-medium text-white/95">
                        <span className="font-mono tabular-nums">
                          {item.vote > 0 ? `${scorePrefix} ${item.vote.toFixed(1)}` : scorePrefix}
                        </span>
                        <span className="font-mono tabular-nums text-white/85">
                          {hasPanSouCount ? `${item.res.total} 条网盘源` : '点击查源'}
                        </span>
                      </div>
                    </div>
                  </div>

                  <div className="flex flex-1 flex-col justify-between gap-3 p-3.5">
                    <div>
                      <h3 className="truncate text-sm font-semibold text-slate-900 dark:text-slate-100">
                        {item.title}
                      </h3>
                      <div className="mt-1 flex items-center gap-1.5 text-xs text-slate-500 dark:text-slate-400">
                        <span className="font-mono tabular-nums">{item.year || '—'}</span>
                        <span aria-hidden="true">·</span>
                        <span>{item.media_type === 'movie' ? '电影' : '剧集'}</span>
                        {item.genres && item.genres.length > 0 ? (
                          <>
                            <span aria-hidden="true">·</span>
                            <span className="truncate">{item.genres.slice(0, 2).join('/')}</span>
                          </>
                        ) : hasPanSouCount ? (
                          <>
                            <span aria-hidden="true">·</span>
                            <span className="truncate font-mono tabular-nums">
                              115:{item.res.by['115'] || 0} / 阿里:{item.res.by.aliyun || 0}
                            </span>
                          </>
                        ) : null}
                      </div>
                    </div>

                    <button
                      type="button"
                      disabled={Boolean(existingSub) || subscribingKey === key}
                      onClick={(e) => handleSubClick(e, item)}
                      className={`inline-flex w-full items-center justify-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium transition-colors whitespace-nowrap ${
                        existingSub
                          ? 'bg-slate-100 text-slate-600 dark:bg-slate-800 dark:text-slate-300'
                          : 'bg-slate-900 text-white hover:bg-slate-800 dark:bg-sky-600 dark:hover:bg-sky-500'
                      }`}
                    >
                      {existingSub ? (
                        <>
                          <Check className="h-3.5 w-3.5 text-emerald-600 dark:text-emerald-400" />
                          {existingSub.status === 'done' ? '已入库完结' : '追更中'}
                        </>
                      ) : subscribingKey === key ? (
                        '订阅中…'
                      ) : (
                        <>
                          <Plus className="h-3.5 w-3.5" />
                          加入订阅
                        </>
                      )}
                    </button>
                  </div>
                </article>
              );
            })}
          </div>

          {/* Real-time infinite scroll sentinel & explicit Load More control */}
          {!activeQuery && (
            <div ref={sentinelRef} className="flex flex-col items-center justify-center gap-2 py-4">
              {loadingMore ? (
                <div className="inline-flex items-center gap-2 text-xs text-slate-500 dark:text-slate-400">
                  <Loader2 className="h-4 w-4 animate-spin" />
                  <span>正在实时加载第 {page + 1} 页…</span>
                </div>
              ) : hasMore ? (
                <button
                  type="button"
                  onClick={() => void fetchPage(page + 1, { append: true })}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-4 py-2 text-xs font-medium text-slate-700 transition-colors hover:bg-slate-50 whitespace-nowrap dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800"
                >
                  <ChevronDown className="h-3.5 w-3.5" />
                  加载更多（第 {page + 1} 页）
                </button>
              ) : (
                <span className="font-mono text-xs tabular-nums text-slate-400 dark:text-slate-500">
                  已加载当前分类全部 {items.length} 部条目
                </span>
              )}
            </div>
          )}
        </>
      )}
    </div>
  );
}
