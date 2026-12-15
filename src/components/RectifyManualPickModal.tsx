import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  ArrowRight,
  Check,
  ChevronRight,
  Film,
  Folder,
  FolderOpen,
  Loader2,
  RefreshCw,
  Search,
  Tv,
  X,
} from 'lucide-react';
import { apiRequest } from '../lib/api';
import type {
  CloudDirItem,
  LibraryRectifyItem,
  LibraryRectifyScanResult,
  RectifyMediaCandidate,
} from '../types/cloudsub';

interface RectifyManualPickModalProps {
  mode: 'override' | 'manual_add';
  scope: 'cloud_115' | 'local_strm';
  scanId?: string;
  targetItem?: LibraryRectifyItem | null;
  onClose: () => void;
  onSuccess: (payload: {
    scanId: string;
    item: LibraryRectifyItem;
    scanResult?: LibraryRectifyScanResult;
    msg: string;
  }) => void;
  onToast: (msg: string, tone?: 'info' | 'error') => void;
}

function extractCleanInitialQuery(raw: string): string {
  const base = String(raw || '').trim();
  if (!base) return '';
  // Take last path segment if it looks like a path
  const seg = base.includes('/') ? base.split('/').filter(Boolean).pop() || base : base;
  return seg
    .replace(/\.(?:mkv|mp4|avi|mov|wmv|ts|m2ts|strm|iso|webm|rmvb)$/i, '')
    .replace(/[\[{]tmdb(?:id)?[-=]\d+[\]}]/gi, '')
    .replace(/[（(](?:19|20)\d{2}[)）]/g, '')
    .replace(/\s*-\s*S\d{1,2}E\d{1,4}.*$/i, '')
    .replace(/\bS\d{1,2}E\d{1,4}.*$/i, '')
    .replace(/\(\d+\)\s*$/, '')
    .replace(/\s+/g, ' ')
    .trim();
}

export function RectifyManualPickModal({
  mode,
  scope,
  scanId,
  targetItem,
  onClose,
  onSuccess,
  onToast,
}: RectifyManualPickModalProps) {
  const initialQuery = useMemo(() => {
    if (mode !== 'override' || !targetItem) return '';
    return extractCleanInitialQuery(targetItem.currentPath || targetItem.title);
  }, [mode, targetItem]);

  // Step 1 (manual_add): folder selection state
  const [selectedFolder, setSelectedFolder] = useState<{
    cid: string;
    parentCid: string;
    path: string;
  } | null>(null);
  const [localRelPath, setLocalRelPath] = useState('');
  const [dirLoading, setDirLoading] = useState(false);
  const [dirStack, setDirStack] = useState<Array<{ cid: string; name: string }>>([
    { cid: '0', name: '115 根目录' },
  ]);
  const [dirItems, setDirItems] = useState<CloudDirItem[]>([]);

  // Step 2 (shared): media search & candidate selection state
  const [query, setQuery] = useState(initialQuery);
  const [kind, setKind] = useState<'multi' | 'tv' | 'movie'>('multi');
  const [searching, setSearching] = useState(false);
  const [candidates, setCandidates] = useState<RectifyMediaCandidate[]>([]);
  const [selectedCandidate, setSelectedCandidate] = useState<RectifyMediaCandidate | null>(null);
  const [seasonOverride, setSeasonOverride] = useState('');
  const [submitting, setSubmitting] = useState(false);

  const isVideoLevelOverride =
    mode === 'override' &&
    Boolean(
      targetItem &&
        (targetItem.kind === 'mixed_wrong_video' || targetItem.kind === 'loose_video_archive')
    );

  const runMediaSearch = useCallback(
    async (kw: string, searchKind: 'multi' | 'tv' | 'movie') => {
      setSearching(true);
      try {
        const res = await apiRequest<{ ok: boolean; items: RectifyMediaCandidate[] }>(
          `/api/library/rectify/search-media?q=${encodeURIComponent(kw.trim())}&kind=${encodeURIComponent(searchKind)}`
        );
        const list = res.items || [];
        setCandidates(list);
        setSelectedCandidate((prev) => {
          if (
            prev &&
            list.some((x) => x.tmdb_id === prev.tmdb_id && x.media_type === prev.media_type)
          ) {
            return prev;
          }
          return list[0] || null;
        });
      } catch (err) {
        onToast((err as Error).message, 'error');
      } finally {
        setSearching(false);
      }
    },
    [onToast]
  );

  const load115Dirs = useCallback(
    async (cid: string, nextStack: Array<{ cid: string; name: string }>) => {
      setDirLoading(true);
      try {
        const res = await apiRequest<{ ok: boolean; dirs: CloudDirItem[] }>(
          `/api/115/dirs?cid=${encodeURIComponent(cid)}`
        );
        setDirStack(nextStack);
        setDirItems(res.dirs || []);
      } catch (err) {
        onToast((err as Error).message, 'error');
      } finally {
        setDirLoading(false);
      }
    },
    [onToast]
  );

  useEffect(() => {
    void runMediaSearch(initialQuery, 'multi');
    if (mode === 'manual_add' && scope === 'cloud_115') {
      void load115Dirs('0', [{ cid: '0', name: '115 根目录' }]);
    }
  }, [initialQuery, load115Dirs, mode, runMediaSearch, scope]);

  const currentBrowserPath = useMemo(() => {
    const segs = dirStack.slice(1).map((x) => x.name);
    return segs.length > 0 ? `/${segs.join('/')}` : '/';
  }, [dirStack]);

  const currentBrowserCid = dirStack[dirStack.length - 1]?.cid || '0';
  const currentParentCid = dirStack.length >= 2 ? dirStack[dirStack.length - 2].cid : '0';

  const pickCloudFolder = (folder: { cid: string; parentCid: string; path: string }) => {
    setSelectedFolder(folder);
    const cleaned = extractCleanInitialQuery(folder.path);
    if (cleaned) {
      setQuery(cleaned);
      void runMediaSearch(cleaned, kind);
    }
  };

  const handleConfirm = async () => {
    if (!selectedCandidate) {
      onToast('请先在右侧搜索并选中正确的目标影片', 'error');
      return;
    }

    setSubmitting(true);
    try {
      if (mode === 'override') {
        if (!scanId || !targetItem) {
          onToast('扫描会话信息缺失，请重新扫描', 'error');
          return;
        }
        const trimmedSeason = seasonOverride.trim();
        const parsedSeason =
          isVideoLevelOverride && selectedCandidate.media_type === 'tv' && trimmedSeason !== ''
            ? Number(trimmedSeason)
            : undefined;
        if (
          parsedSeason !== undefined &&
          (!Number.isInteger(parsedSeason) || parsedSeason < 0 || parsedSeason > 99)
        ) {
          onToast('季号必须为 0–99 之间的整数（0 表示 Season 00 特别篇）', 'error');
          return;
        }

        const res = await apiRequest<{
          ok: boolean;
          item: LibraryRectifyItem;
          scanResult?: LibraryRectifyScanResult;
          msg: string;
        }>('/api/library/rectify/override', {
          method: 'POST',
          body: JSON.stringify({
            scanId,
            itemId: targetItem.id,
            tmdbId: selectedCandidate.tmdb_id,
            mediaType: selectedCandidate.media_type,
            title: selectedCandidate.title,
            originalTitle: selectedCandidate.original_title,
            year: selectedCandidate.year,
            genres: selectedCandidate.genres,
            region: selectedCandidate.region,
            poster: selectedCandidate.poster,
            overview: selectedCandidate.overview,
            seasonNumber: parsedSeason,
          }),
        });
        onSuccess({
          scanId,
          item: res.item,
          scanResult: res.scanResult,
          msg: res.msg,
        });
      } else {
        const folderPath = scope === 'cloud_115' ? selectedFolder?.path || '' : localRelPath.trim();
        if (!folderPath || (scope === 'cloud_115' && !selectedFolder?.cid)) {
          onToast(
            scope === 'cloud_115' ? '请先选择一个需要矫正的 115 目录' : '请先输入需要矫正的本地 STRM 相对目录',
            'error'
          );
          return;
        }
        const res = await apiRequest<{
          ok: boolean;
          scanId: string;
          item: LibraryRectifyItem;
          scanResult?: LibraryRectifyScanResult;
          msg: string;
        }>('/api/library/rectify/manual-add', {
          method: 'POST',
          body: JSON.stringify({
            scope,
            scanId,
            folderCid: scope === 'cloud_115' ? selectedFolder?.cid : undefined,
            parentCid: scope === 'cloud_115' ? selectedFolder?.parentCid : undefined,
            folderPath,
            tmdbId: selectedCandidate.tmdb_id,
            mediaType: selectedCandidate.media_type,
            title: selectedCandidate.title,
            originalTitle: selectedCandidate.original_title,
            year: selectedCandidate.year,
            genres: selectedCandidate.genres,
            region: selectedCandidate.region,
            poster: selectedCandidate.poster,
            overview: selectedCandidate.overview,
          }),
        });
        onSuccess({
          scanId: res.scanId,
          item: res.item,
          scanResult: res.scanResult,
          msg: res.msg,
        });
      }
    } catch (err) {
      onToast((err as Error).message, 'error');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-[60] flex items-center justify-center bg-slate-950/60 p-3 backdrop-blur-xs sm:p-5"
      onClick={(e) => {
        e.stopPropagation();
        onClose();
      }}
    >
      <div
        className={`flex max-h-[90vh] w-full flex-col overflow-hidden rounded-xl border border-slate-200 bg-white shadow-2xl dark:border-slate-800 dark:bg-slate-900 ${
          mode === 'manual_add' ? 'max-w-4xl' : 'max-w-2xl'
        }`}
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="flex items-start justify-between gap-3 border-b border-slate-200 px-4 py-3.5 sm:px-5 dark:border-slate-800">
          <div className="min-w-0">
            <h3 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
              {mode === 'override' ? '手动指定所属影片' : '手动指定目录矫正'}
            </h3>
            <p className="mt-0.5 text-xs text-slate-500 dark:text-slate-400">
              {mode === 'override'
                ? '自动识别有误时，可按片名或 TMDB ID（如 37854）手动指定正确影片，系统将重新计算目标分区与规范命名。'
                : '即使自动扫描未检出异常，也可直接选中任意云端/本地影片目录并指定真实所属影片加入矫正列表。'}
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="关闭弹窗"
            className="rounded-lg p-1.5 text-slate-400 transition-colors hover:bg-slate-100 hover:text-slate-700 dark:hover:bg-slate-800 dark:hover:text-slate-200"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Current Target Context (override mode) */}
        {mode === 'override' && targetItem && (
          <div className="border-b border-slate-200 bg-slate-50/70 px-4 py-2.5 text-xs sm:px-5 dark:border-slate-800 dark:bg-slate-950/60">
            <div className="text-[11px] text-slate-500 dark:text-slate-400">当前待矫正路径</div>
            <div className="mt-0.5 break-all font-mono text-[11px] font-medium text-slate-800 dark:text-slate-200">
              {targetItem.currentPath}
            </div>
          </div>
        )}

        {/* Main Body */}
        <div
          className={`min-h-0 flex-1 overflow-y-auto ${
            mode === 'manual_add'
              ? 'grid grid-cols-1 divide-y divide-slate-200 lg:grid-cols-12 lg:divide-x lg:divide-y-0 dark:divide-slate-800'
              : ''
          }`}
        >
          {/* Left Column (manual_add only): Folder Browser */}
          {mode === 'manual_add' && (
            <div className="flex flex-col p-4 lg:col-span-5">
              <div className="text-xs font-semibold text-slate-800 dark:text-slate-200">
                1. 选择待矫正的{scope === 'cloud_115' ? ' 115 目录' : '本地 STRM 目录'}
              </div>

              {scope === 'cloud_115' ? (
                <div className="mt-2.5 flex min-h-0 flex-1 flex-col overflow-hidden rounded-lg border border-slate-200 bg-slate-50/50 dark:border-slate-800 dark:bg-slate-950/50">
                  <div className="flex flex-wrap items-center justify-between gap-1.5 border-b border-slate-200 bg-white px-2.5 py-2 dark:border-slate-800 dark:bg-slate-900">
                    <div className="flex min-w-0 flex-wrap items-center gap-0.5 text-[11px]">
                      {dirStack.map((crumb, idx) => (
                        <div key={crumb.cid} className="flex items-center gap-0.5">
                          {idx > 0 && <ChevronRight className="h-3 w-3 text-slate-400" />}
                          <button
                            type="button"
                            onClick={() => void load115Dirs(crumb.cid, dirStack.slice(0, idx + 1))}
                            className={`rounded px-1 py-0.5 font-medium ${
                              idx === dirStack.length - 1
                                ? 'text-slate-900 dark:text-slate-100'
                                : 'text-sky-600 hover:bg-sky-50 dark:text-sky-400 dark:hover:bg-sky-500/10'
                            }`}
                          >
                            {crumb.name}
                          </button>
                        </div>
                      ))}
                    </div>
                    <div className="flex items-center gap-1">
                      {currentBrowserCid !== '0' && (
                        <button
                          type="button"
                          onClick={() =>
                            pickCloudFolder({
                              cid: currentBrowserCid,
                              parentCid: currentParentCid,
                              path: currentBrowserPath,
                            })
                          }
                          className="rounded border border-sky-200 bg-sky-50 px-2 py-0.5 text-[11px] font-medium text-sky-700 hover:bg-sky-100 whitespace-nowrap dark:border-sky-500/30 dark:bg-sky-500/10 dark:text-sky-300"
                        >
                          选当前目录
                        </button>
                      )}
                      <button
                        type="button"
                        disabled={dirLoading}
                        onClick={() => void load115Dirs(currentBrowserCid, dirStack)}
                        className="rounded p-1 text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800"
                        title="刷新"
                      >
                        <RefreshCw className={`h-3 w-3 ${dirLoading ? 'animate-spin' : ''}`} />
                      </button>
                    </div>
                  </div>

                  <div className="max-h-64 flex-1 overflow-y-auto divide-y divide-slate-200/70 dark:divide-slate-800/70">
                    {dirLoading ? (
                      <div className="flex items-center justify-center gap-1.5 py-8 text-xs text-slate-500">
                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                        读取目录中…
                      </div>
                    ) : dirItems.length === 0 ? (
                      <div className="px-3 py-8 text-center text-xs text-slate-500">
                        无子文件夹（可点击上方「选当前目录」）
                      </div>
                    ) : (
                      dirItems.map((dir) => {
                        const fullPath =
                          currentBrowserPath === '/'
                            ? `/${dir.name}`
                            : `${currentBrowserPath}/${dir.name}`;
                        const isPicked = selectedFolder?.cid === dir.cid;
                        return (
                          <div
                            key={dir.cid}
                            className={`flex items-center justify-between gap-2 px-2.5 py-2 text-xs ${
                              isPicked
                                ? 'bg-sky-50/80 dark:bg-sky-500/10'
                                : 'hover:bg-white dark:hover:bg-slate-900'
                            }`}
                          >
                            <button
                              type="button"
                              onClick={() =>
                                void load115Dirs(dir.cid, [
                                  ...dirStack,
                                  { cid: dir.cid, name: dir.name },
                                ])
                              }
                              className="flex min-w-0 flex-1 items-center gap-1.5 text-left text-slate-800 hover:text-sky-600 dark:text-slate-200 dark:hover:text-sky-400"
                            >
                              <Folder className="h-3.5 w-3.5 shrink-0 text-amber-500" />
                              <span className="truncate">{dir.name}</span>
                            </button>
                            <button
                              type="button"
                              onClick={() =>
                                pickCloudFolder({
                                  cid: dir.cid,
                                  parentCid: currentBrowserCid,
                                  path: fullPath,
                                })
                              }
                              className={`rounded border px-2 py-0.5 text-[11px] font-medium whitespace-nowrap ${
                                isPicked
                                  ? 'border-emerald-200 bg-emerald-50 text-emerald-700 dark:border-emerald-500/30 dark:bg-emerald-500/10 dark:text-emerald-300'
                                  : 'border-slate-200 bg-white text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200'
                              }`}
                            >
                              {isPicked ? '已选' : '选择'}
                            </button>
                          </div>
                        );
                      })
                    )}
                  </div>

                  {selectedFolder && (
                    <div className="border-t border-slate-200 bg-white px-2.5 py-2 dark:border-slate-800 dark:bg-slate-900">
                      <div className="flex items-center gap-1 text-[11px] text-slate-500 dark:text-slate-400">
                        <FolderOpen className="h-3 w-3 text-sky-600 dark:text-sky-400" />
                        <span>已选目录</span>
                      </div>
                      <div className="mt-0.5 break-all font-mono text-[11px] font-medium text-sky-700 dark:text-sky-300">
                        {selectedFolder.path}
                      </div>
                    </div>
                  )}
                </div>
              ) : (
                <div className="mt-2.5 space-y-2">
                  <input
                    value={localRelPath}
                    onChange={(e) => {
                      const val = e.target.value;
                      setLocalRelPath(val);
                    }}
                    onBlur={() => {
                      const cleaned = extractCleanInitialQuery(localRelPath);
                      if (cleaned && !query.trim()) {
                        setQuery(cleaned);
                        void runMediaSearch(cleaned, kind);
                      }
                    }}
                    placeholder="例如：动漫/日本动漫/海贼王女 (2021) {tmdb-127700}"
                    className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 font-mono text-xs text-slate-900 focus:border-sky-500 focus:outline-none dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100"
                  />
                  <p className="text-[11px] leading-relaxed text-slate-500 dark:text-slate-400">
                    填写相对于本地 STRM 根目录的具体影片文件夹路径（至少包含分区与片名两级，系统会自动拦截根目录及越界路径）。
                  </p>
                </div>
              )}
            </div>
          )}

          {/* Right Column (or Full Body for override): Media Search & Candidate Selection */}
          <div className={`flex flex-col p-4 sm:p-5 ${mode === 'manual_add' ? 'lg:col-span-7' : ''}`}>
            {mode === 'manual_add' && (
              <div className="mb-2.5 text-xs font-semibold text-slate-800 dark:text-slate-200">
                2. 搜索并指定正确所属影片
              </div>
            )}

            {/* Search Controls */}
            <form
              onSubmit={(e) => {
                e.preventDefault();
                void runMediaSearch(query, kind);
              }}
              className="flex flex-wrap items-center gap-2"
            >
              <div className="relative min-w-0 flex-1">
                <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-400" />
                <input
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  placeholder="输入片名、别名或直接输入 TMDB ID（如 37854）…"
                  className="w-full rounded-lg border border-slate-200 bg-white py-2 pl-8 pr-3 text-xs text-slate-900 focus:border-sky-500 focus:outline-none dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100"
                />
              </div>

              <div className="flex items-center rounded-lg bg-slate-100 p-0.5 dark:bg-slate-800">
                {(
                  [
                    ['multi', '全部'],
                    ['tv', '剧集'],
                    ['movie', '电影'],
                  ] as const
                ).map(([k, label]) => (
                  <button
                    key={k}
                    type="button"
                    onClick={() => {
                      setKind(k);
                      void runMediaSearch(query, k);
                    }}
                    className={`rounded-md px-2.5 py-1.5 text-xs font-medium whitespace-nowrap transition-colors ${
                      kind === k
                        ? 'bg-white text-slate-900 shadow-xs dark:bg-slate-900 dark:text-slate-50'
                        : 'text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-100'
                    }`}
                  >
                    {label}
                  </button>
                ))}
              </div>

              <button
                type="submit"
                disabled={searching}
                className="inline-flex items-center gap-1.5 rounded-lg bg-slate-900 px-3.5 py-2 text-xs font-medium text-white hover:bg-slate-800 disabled:opacity-50 whitespace-nowrap dark:bg-sky-600 dark:hover:bg-sky-500"
              >
                {searching ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Search className="h-3.5 w-3.5" />
                )}
                搜索
              </button>
            </form>

            {/* Optional Season Override (single video TV override only) */}
            {isVideoLevelOverride && selectedCandidate?.media_type === 'tv' && (
              <div className="mt-2.5 flex flex-wrap items-center gap-2 rounded-lg border border-slate-200 bg-slate-50/70 px-3 py-2 text-xs dark:border-slate-800 dark:bg-slate-950/60">
                <label className="text-slate-600 dark:text-slate-300" htmlFor="rectify-season-input">
                  可选指定季号：
                </label>
                <input
                  id="rectify-season-input"
                  type="number"
                  min={0}
                  max={99}
                  value={seasonOverride}
                  onChange={(e) => setSeasonOverride(e.target.value)}
                  placeholder="留空自动识别"
                  className="w-28 rounded-md border border-slate-200 bg-white px-2.5 py-1 font-mono text-xs text-slate-900 focus:border-sky-500 focus:outline-none dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100"
                />
                <span className="text-[11px] text-slate-400">
                  填 0 归入 Season 00（特别篇），填 1 归入 Season 01
                </span>
              </div>
            )}

            {/* Candidate Results List */}
            <div className="mt-3 max-h-80 space-y-2 overflow-y-auto pr-0.5">
              {searching ? (
                <div className="flex items-center justify-center gap-2 py-12 text-xs text-slate-500">
                  <Loader2 className="h-4 w-4 animate-spin text-sky-500" />
                  正在检索订阅与 TMDB 片库…
                </div>
              ) : candidates.length === 0 ? (
                <div className="rounded-lg border border-dashed border-slate-200 px-4 py-10 text-center text-xs text-slate-500 dark:border-slate-800 dark:text-slate-400">
                  未检索到匹配结果。可尝试更换中文官方译名（如「航海王」）、原名（如「ONE PIECE」）或直接输入 TMDB 数字 ID（如「37854」）。
                </div>
              ) : (
                candidates.map((cand) => {
                  const isSel =
                    selectedCandidate?.tmdb_id === cand.tmdb_id &&
                    selectedCandidate?.media_type === cand.media_type &&
                    selectedCandidate?.title === cand.title;
                  const metaParts = [
                    cand.media_type === 'movie' ? '电影' : '剧集',
                    cand.year || '年份未知',
                    cand.region,
                    cand.tmdb_id > 0 && cand.tmdb_id < 9000000
                      ? `TMDB #${cand.tmdb_id}`
                      : '本地/豆瓣条目',
                    cand.source === 'sub' ? '已有订阅' : '',
                  ].filter(Boolean);

                  return (
                    <button
                      key={`${cand.source}:${cand.media_type}:${cand.tmdb_id}:${cand.title}`}
                      type="button"
                      onClick={() => setSelectedCandidate(cand)}
                      className={`flex w-full items-start gap-3 rounded-lg border p-2.5 text-left transition-colors ${
                        isSel
                          ? 'border-sky-500 bg-sky-50/70 dark:border-sky-500/70 dark:bg-sky-500/10'
                          : 'border-slate-200 bg-white hover:border-slate-300 hover:bg-slate-50/70 dark:border-slate-800 dark:bg-slate-900 dark:hover:border-slate-700 dark:hover:bg-slate-800/50'
                      }`}
                    >
                      <div className="flex h-16 w-11 shrink-0 items-center justify-center overflow-hidden rounded bg-slate-100 dark:bg-slate-800">
                        {cand.poster ? (
                          <img
                            src={cand.poster}
                            alt={cand.title}
                            className="h-full w-full object-cover"
                            loading="lazy"
                          />
                        ) : cand.media_type === 'movie' ? (
                          <Film className="h-4 w-4 text-slate-400" />
                        ) : (
                          <Tv className="h-4 w-4 text-slate-400" />
                        )}
                      </div>

                      <div className="min-w-0 flex-1">
                        <div className="flex items-start justify-between gap-2">
                          <div className="min-w-0">
                            <div className="truncate text-xs font-semibold text-slate-900 dark:text-slate-100">
                              {cand.title}
                              {cand.original_title &&
                              cand.original_title.toLowerCase() !== cand.title.toLowerCase() ? (
                                <span className="ml-1.5 font-normal text-slate-400">
                                  {cand.original_title}
                                </span>
                              ) : null}
                            </div>
                            <div className="mt-0.5 text-[11px] text-slate-500 dark:text-slate-400">
                              {metaParts.join(' · ')}
                            </div>
                          </div>
                          {isSel && (
                            <span className="mt-0.5 inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-sky-600 text-white">
                              <Check className="h-3 w-3" />
                            </span>
                          )}
                        </div>

                        <div className="mt-1.5 flex items-center gap-1 truncate font-mono text-[11px] text-sky-700 dark:text-sky-300">
                          <ArrowRight className="h-3 w-3 shrink-0" />
                          <span className="truncate">
                            {cand.predictedCategoryFolder}/{cand.predictedSubCategory}/
                            {cand.canonicalShowDir}
                          </span>
                        </div>
                      </div>
                    </button>
                  );
                })
              )}
            </div>
          </div>
        </div>

        {/* Footer Preview & Submit */}
        <div className="flex flex-col gap-2.5 border-t border-slate-200 bg-slate-50/70 px-4 py-3 sm:flex-row sm:items-center sm:justify-between sm:px-5 dark:border-slate-800 dark:bg-slate-950/60">
          <div className="min-w-0 text-[11px] text-slate-600 dark:text-slate-300">
            {selectedCandidate ? (
              <div className="truncate font-mono">
                目标分区：{selectedCandidate.predictedCategoryFolder}/
                {selectedCandidate.predictedSubCategory}/{selectedCandidate.canonicalShowDir}
              </div>
            ) : (
              <span>请先选择一部目标影片</span>
            )}
          </div>
          <div className="flex shrink-0 items-center justify-end gap-2">
            <button
              type="button"
              onClick={onClose}
              className="rounded-lg border border-slate-200 bg-white px-3.5 py-1.5 text-xs font-medium text-slate-600 hover:bg-slate-50 whitespace-nowrap dark:border-slate-700 dark:bg-slate-800 dark:text-slate-300 dark:hover:bg-slate-700"
            >
              取消
            </button>
            <button
              type="button"
              disabled={submitting || !selectedCandidate}
              onClick={() => void handleConfirm()}
              className="inline-flex items-center gap-1.5 rounded-lg bg-sky-600 px-4 py-1.5 text-xs font-medium text-white hover:bg-sky-500 disabled:opacity-50 whitespace-nowrap"
            >
              {submitting ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Check className="h-3.5 w-3.5" />
              )}
              {mode === 'override' ? '确认指定此片' : '加入矫正列表'}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
