import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  Check,
  Cloud,
  ExternalLink,
  FileVideo,
  HardDrive,
  Play,
  RefreshCw,
  Search,
  Trash2,
  Wrench,
  X,
} from 'lucide-react';
import { apiRequest } from '../lib/api';
import type {
  EmbyServerMode,
  LibraryItem,
  LibraryItemFileEntry,
  LibraryItemManageDetail,
  MediaType,
} from '../types/cloudsub';

interface LibraryManageModalProps {
  item: LibraryItem;
  serverMode?: EmbyServerMode;
  onClose: () => void;
  onChanged: () => Promise<void>;
  onOpenDetail: (media: {
    tmdb_id: number;
    media_type: MediaType;
    title: string;
    year: string;
    poster?: string;
  }) => void;
  onPlayMedia?: (target: {
    tmdbId?: number;
    mediaType: MediaType;
    title: string;
    year: string;
    poster?: string;
  }) => void;
  onToast: (msg: string, tone?: 'info' | 'error') => void;
}

type SourceFilter = 'all' | 'cloud_and_strm' | 'cloud_only' | 'strm_only';

function formatBytes(bytes: number): string {
  if (!bytes || bytes <= 0) return '—';
  const gb = bytes / 1024 ** 3;
  if (gb >= 1) return `${gb.toFixed(2)} GB`;
  const mb = bytes / 1024 ** 2;
  if (mb >= 1) return `${mb.toFixed(1)} MB`;
  return `${Math.round(bytes / 1024)} KB`;
}

export function LibraryManageModal({
  item,
  serverMode = 'proxy',
  onClose,
  onChanged,
  onOpenDetail,
  onPlayMedia,
  onToast,
}: LibraryManageModalProps) {
  const isStandalone = serverMode === 'pure_standalone';
  const [detail, setDetail] = useState<LibraryItemManageDetail | null>(null);
  const [loading, setLoading] = useState(true);
  const [sourceFilter, setSourceFilter] = useState<SourceFilter>('all');
  const [searchKw, setSearchKw] = useState('');
  const [selectedKeys, setSelectedKeys] = useState<Set<string>>(new Set());

  // Deletion options & inline confirmation
  const [delCloud, setDelCloud] = useState(isStandalone);
  const [delStrm, setDelStrm] = useState(!isStandalone);
  const [delRecord, setDelRecord] = useState(false);
  const [refreshEmby, setRefreshEmby] = useState(!isStandalone);
  const [confirmMode, setConfirmMode] = useState<null | 'selected' | 'whole'>(null);
  const [busyAction, setBusyAction] = useState<null | 'delete' | 'regen'>(null);

  const loadFiles = useCallback(async () => {
    setLoading(true);
    try {
      const res = await apiRequest<LibraryItemManageDetail>(
        `/api/emby/library/files?id=${encodeURIComponent(item.id)}`
      );
      setDetail(res);
      setSelectedKeys(new Set());
      setConfirmMode(null);
    } catch (err) {
      onToast(`读取文件明细失败：${(err as Error).message}`, 'error');
    } finally {
      setLoading(false);
    }
  }, [item.id, onToast]);

  useEffect(() => {
    void loadFiles();
  }, [loadFiles]);

  const files = useMemo(() => {
    const raw = detail?.files || [];
    if (isStandalone) {
      return raw.filter((f) => Boolean(f.cloudFid) || f.source !== 'strm_only');
    }
    return raw;
  }, [detail?.files, isStandalone]);

  const filteredFiles = useMemo(() => {
    const q = searchKw.trim().toLowerCase();
    return files.filter((f) => {
      if (!isStandalone && sourceFilter !== 'all' && f.source !== sourceFilter) return false;
      if (q && !`${f.fileName} ${f.relPath} ${f.quality || ''}`.toLowerCase().includes(q)) {
        return false;
      }
      return true;
    });
  }, [files, isStandalone, sourceFilter, searchKw]);

  const selectedFiles = useMemo(
    () => files.filter((f) => selectedKeys.has(f.key)),
    [files, selectedKeys]
  );

  const selectedCloudFids = useMemo(
    () => selectedFiles.map((f) => f.cloudFid).filter((x): x is string => Boolean(x)),
    [selectedFiles]
  );

  const selectedStrmPaths = useMemo(
    () => selectedFiles.map((f) => f.strmRelPath).filter((x): x is string => Boolean(x)),
    [selectedFiles]
  );

  const allFilteredSelected =
    filteredFiles.length > 0 && filteredFiles.every((f) => selectedKeys.has(f.key));

  const toggleSelectAllFiltered = () => {
    setSelectedKeys((prev) => {
      const next = new Set(prev);
      if (allFilteredSelected) {
        for (const f of filteredFiles) next.delete(f.key);
      } else {
        for (const f of filteredFiles) next.add(f.key);
      }
      return next;
    });
  };

  const toggleKey = (key: string) => {
    setSelectedKeys((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const handleRegenerateStrm = async () => {
    setBusyAction('regen');
    try {
      const res = await apiRequest<{ ok: boolean; msg: string }>(
        '/api/emby/library/regenerate-strm',
        {
          method: 'POST',
          body: JSON.stringify({ itemIds: [item.id], triggerEmbyRefresh: true }),
        }
      );
      onToast(res.msg, res.ok ? 'info' : 'error');
      await loadFiles();
      await onChanged();
    } catch (err) {
      onToast((err as Error).message, 'error');
    } finally {
      setBusyAction(null);
    }
  };

  const handleExecuteDelete = async () => {
    if (!confirmMode) return;
    if (!delCloud && !delStrm && !delRecord) {
      onToast('请至少勾选一项清理目标', 'error');
      return;
    }
    setBusyAction('delete');
    try {
      const effectiveDelStrm = isStandalone ? false : delStrm;
      const effectiveRefreshEmby = isStandalone ? false : refreshEmby;
      const isWhole = confirmMode === 'whole';
      const payload = isWhole
        ? {
            itemIds: [item.id],
            deleteCloud: delCloud,
            deleteStrm: effectiveDelStrm,
            removeRecord: delRecord,
            triggerEmbyRefresh: effectiveRefreshEmby,
          }
        : {
            itemIds: [item.id],
            fids: delCloud ? selectedCloudFids : [],
            strmRelPaths: effectiveDelStrm ? selectedStrmPaths : [],
            deleteCloud: delCloud,
            deleteStrm: effectiveDelStrm,
            removeRecord: false,
            triggerEmbyRefresh: effectiveRefreshEmby,
          };

      const res = await apiRequest<{
        ok: boolean;
        removedLibraryItems: number;
        msg: string;
      }>('/api/emby/library/delete', {
        method: 'POST',
        body: JSON.stringify(payload),
      });
      onToast(res.msg, res.ok ? 'info' : 'error');
      await onChanged();
      if (res.removedLibraryItems > 0) {
        onClose();
      } else {
        await loadFiles();
      }
    } catch (err) {
      onToast((err as Error).message, 'error');
    } finally {
      setBusyAction(null);
      setConfirmMode(null);
    }
  };

  const openSelectedConfirm = () => {
    if (selectedFiles.length === 0) {
      onToast('请先勾选至少一个文件', 'error');
      return;
    }
    setDelRecord(false);
    if (isStandalone) {
      setDelStrm(false);
      setDelCloud(Boolean(detail?.has115Cookie) && selectedCloudFids.length > 0);
    } else {
      setDelStrm(selectedStrmPaths.length > 0);
      setDelCloud(selectedStrmPaths.length === 0 && selectedCloudFids.length > 0);
    }
    setConfirmMode('selected');
  };

  const openWholeConfirm = () => {
    setDelRecord(true);
    if (isStandalone) {
      setDelStrm(false);
      setDelCloud(false);
    } else {
      setDelStrm((detail?.strmCount || 0) > 0);
      setDelCloud(false);
    }
    setConfirmMode('whole');
  };

  const sourceLabel = (f: LibraryItemFileEntry) => {
    if (f.source === 'cloud_and_strm') {
      return (
        <span className="font-mono text-[11px] text-emerald-700 dark:text-emerald-400">
          115 云端 · 本地 STRM
        </span>
      );
    }
    if (f.source === 'cloud_only') {
      return (
        <span className="font-mono text-[11px] text-sky-700 dark:text-sky-400">
          仅 115 云端
        </span>
      );
    }
    return (
      <span className="font-mono text-[11px] text-amber-700 dark:text-amber-400">
        仅本地 STRM
      </span>
    );
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/60 p-3 backdrop-blur-xs sm:p-6"
      onClick={onClose}
    >
      <div
        className="flex max-h-[90vh] w-full max-w-4xl flex-col overflow-hidden rounded-xl border border-slate-200 bg-white shadow-2xl dark:border-slate-800 dark:bg-slate-900"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Modal Header */}
        <div className="flex flex-col gap-3 border-b border-slate-200 px-5 py-4 sm:flex-row sm:items-start sm:justify-between dark:border-slate-800">
          <div className="flex min-w-0 items-start gap-3.5">
            {item.poster ? (
              <img
                src={item.poster}
                alt={item.title}
                className="h-16 w-11 shrink-0 rounded-md object-cover bg-slate-200 dark:bg-slate-800"
              />
            ) : (
              <div className="flex h-16 w-11 shrink-0 items-center justify-center rounded-md bg-slate-200 text-slate-400 dark:bg-slate-800">
                <FileVideo className="h-5 w-5" />
              </div>
            )}
            <div className="min-w-0 space-y-1">
              <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
                <h2 className="truncate text-base font-semibold text-slate-900 dark:text-slate-100">
                  {item.title}
                </h2>
                {item.year && (
                  <span className="font-mono text-xs tabular-nums text-slate-500 dark:text-slate-400">
                    {item.year}
                  </span>
                )}
              </div>
              <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-slate-500 dark:text-slate-400">
                <span className={isStandalone ? 'font-medium text-violet-600 dark:text-violet-400' : 'font-medium text-sky-600 dark:text-sky-400'}>
                  {isStandalone ? '纯独立模式' : 'Emby 反代模式'}
                </span>
                <span>·</span>
                <span>{item.category}</span>
                <span>·</span>
                <span className="font-mono tabular-nums">{item.quality || '常规'}</span>
                <span>·</span>
                <span className="font-mono tabular-nums">
                  {detail ? detail.cloudCount : '—'} 个 115 云端文件
                </span>
                {!isStandalone && (
                  <>
                    <span>·</span>
                    <span className="font-mono tabular-nums">
                      {detail ? detail.strmCount : '—'} 个本地 STRM
                    </span>
                  </>
                )}
                {detail && detail.totalSizeBytes > 0 && (
                  <>
                    <span>·</span>
                    <span className="font-mono tabular-nums">{formatBytes(detail.totalSizeBytes)}</span>
                  </>
                )}
              </div>
              {item.library_path && (
                <div className="truncate font-mono text-[11px] text-slate-400 dark:text-slate-500">
                  {item.library_path}
                </div>
              )}
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-1.5 shrink-0">
            {onPlayMedia && (
              <button
                type="button"
                onClick={() => {
                  onClose();
                  onPlayMedia({
                    tmdbId: item.tmdb_id > 0 ? item.tmdb_id : undefined,
                    mediaType: item.media_type,
                    title: item.title,
                    year: item.year,
                    poster: item.poster,
                  });
                }}
                className="inline-flex items-center gap-1 rounded-lg bg-slate-900 px-2.5 py-1.5 text-xs font-medium text-white hover:bg-slate-800 whitespace-nowrap dark:bg-sky-600 dark:hover:bg-sky-500"
              >
                <Play className="h-3.5 w-3.5" />
                播放
              </button>
            )}
            <button
              type="button"
              onClick={() => {
                onClose();
                onOpenDetail({
                  tmdb_id: item.tmdb_id,
                  media_type: item.media_type,
                  title: item.title,
                  year: item.year,
                  poster: item.poster,
                });
              }}
              className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 whitespace-nowrap dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700"
            >
              <ExternalLink className="h-3.5 w-3.5" />
              {detail?.linkedSubId ? '订阅详情' : '影片详情'}
            </button>
            {!isStandalone && (
              <button
                type="button"
                disabled={busyAction !== null || (detail?.cloudCount || 0) === 0}
                onClick={() => void handleRegenerateStrm()}
                className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-45 whitespace-nowrap dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700"
              >
                <Wrench className={`h-3.5 w-3.5 ${busyAction === 'regen' ? 'animate-spin' : ''}`} />
                重建 STRM
              </button>
            )}
            <button
              type="button"
              onClick={onClose}
              aria-label="关闭"
              className="rounded-lg p-1.5 text-slate-400 hover:bg-slate-100 hover:text-slate-700 dark:hover:bg-slate-800 dark:hover:text-slate-200"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>

        {/* Filter & Selection Toolbar */}
        <div className="flex flex-col gap-2.5 border-b border-slate-200 bg-slate-50/70 px-5 py-3 sm:flex-row sm:items-center sm:justify-between dark:border-slate-800 dark:bg-slate-950/50">
          {isStandalone ? (
            <div className="text-xs text-slate-600 dark:text-slate-300">
              115 云端源文件清单（共 <span className="font-mono tabular-nums font-medium">{files.length}</span> 个，免本地 STRM）
            </div>
          ) : (
            <div className="flex flex-wrap items-center gap-1.5">
              {(
                [
                  ['all', `全部 (${files.length})`],
                  ['cloud_and_strm', '云端 + STRM'],
                  ['cloud_only', '仅 115 云端'],
                  ['strm_only', '仅本地 STRM'],
                ] as Array<[SourceFilter, string]>
              ).map(([k, label]) => (
                <button
                  key={k}
                  type="button"
                  onClick={() => setSourceFilter(k)}
                  className={`rounded-md px-2.5 py-1 text-xs font-medium transition-colors whitespace-nowrap ${
                    sourceFilter === k
                      ? 'bg-slate-900 text-white dark:bg-sky-600'
                      : 'text-slate-600 hover:bg-slate-200/70 dark:text-slate-400 dark:hover:bg-slate-800'
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>
          )}

          <div className="flex items-center gap-2">
            <div className="relative flex-1 sm:w-52">
              <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-400" />
              <input
                type="text"
                value={searchKw}
                onChange={(e) => setSearchKw(e.target.value)}
                placeholder="筛选集号或文件名…"
                className="w-full rounded-lg border border-slate-200 bg-white py-1.5 pl-8 pr-2.5 text-xs outline-none focus:border-sky-500 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100"
              />
            </div>
            <button
              type="button"
              disabled={loading}
              onClick={() => void loadFiles()}
              className="rounded-lg border border-slate-200 bg-white p-1.5 text-slate-600 hover:bg-slate-50 disabled:opacity-50 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-300"
              title="重新扫描文件明细"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
            </button>
          </div>
        </div>

        {/* File Table Body */}
        <div className="flex-1 overflow-y-auto">
          {loading ? (
            <div className="flex items-center justify-center py-16 text-xs text-slate-500">
              <RefreshCw className="mr-2 h-4 w-4 animate-spin" />
              {isStandalone ? '正在索引 115 云端源文件明细…' : '正在索引 115 云端与本地 STRM 文件明细…'}
            </div>
          ) : filteredFiles.length === 0 ? (
            <div className="px-6 py-14 text-center space-y-2">
              <p className="text-sm font-medium text-slate-700 dark:text-slate-300">
                {isStandalone ? '未匹配到具体的 115 云端源文件' : '未匹配到具体的 115 云端或本地 STRM 文件'}
              </p>
              <p className="text-xs text-slate-500 dark:text-slate-400">
                {isStandalone
                  ? '请先执行一次「扫描 115 片库」建立云端文件索引；仍可直接移除此条片库记录。'
                  : '若 115 本地索引尚未建立，请先在设置中执行一次 STRM 同步或 115 片库索引；仍可直接移除此条媒体库记录。'}
              </p>
            </div>
          ) : (
            <table className="w-full text-left text-xs">
              <thead className="sticky top-0 z-10 border-b border-slate-200 bg-slate-50 text-[11px] font-medium text-slate-500 dark:border-slate-800 dark:bg-slate-950 dark:text-slate-400">
                <tr>
                  <th className="w-10 px-4 py-2.5">
                    <button
                      type="button"
                      onClick={toggleSelectAllFiltered}
                      aria-label="全选当前文件"
                      className={`flex h-4 w-4 items-center justify-center rounded border transition-colors ${
                        allFilteredSelected
                          ? 'border-slate-900 bg-slate-900 text-white dark:border-sky-500 dark:bg-sky-600'
                          : 'border-slate-300 bg-white dark:border-slate-600 dark:bg-slate-900'
                      }`}
                    >
                      {allFilteredSelected && <Check className="h-3 w-3" />}
                    </button>
                  </th>
                  <th className="px-3 py-2.5">文件名与路径</th>
                  <th className="px-3 py-2.5 whitespace-nowrap">存储位置</th>
                  <th className="px-3 py-2.5 text-right whitespace-nowrap">体积</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 dark:divide-slate-800/80">
                {filteredFiles.map((f) => {
                  const checked = selectedKeys.has(f.key);
                  return (
                    <tr
                      key={f.key}
                      onClick={() => toggleKey(f.key)}
                      className={`cursor-pointer transition-colors ${
                        checked
                          ? 'bg-sky-50/70 dark:bg-sky-950/30'
                          : 'hover:bg-slate-50/80 dark:hover:bg-slate-800/40'
                      }`}
                    >
                      <td className="px-4 py-2.5 align-top">
                        <span
                          className={`mt-0.5 flex h-4 w-4 items-center justify-center rounded border transition-colors ${
                            checked
                              ? 'border-slate-900 bg-slate-900 text-white dark:border-sky-500 dark:bg-sky-600'
                              : 'border-slate-300 bg-white dark:border-slate-600 dark:bg-slate-900'
                          }`}
                        >
                          {checked && <Check className="h-3 w-3" />}
                        </span>
                      </td>
                      <td className="max-w-md px-3 py-2.5">
                        <div className="flex items-center gap-2">
                          {typeof f.seasonNumber === 'number' && typeof f.episodeNumber === 'number' && (
                            <span className="font-mono text-[11px] font-semibold tabular-nums text-sky-700 dark:text-sky-400">
                              S{String(f.seasonNumber).padStart(2, '0')}E{String(f.episodeNumber).padStart(2, '0')}
                            </span>
                          )}
                          <span className="truncate font-medium text-slate-900 dark:text-slate-100">
                            {f.fileName}
                          </span>
                          {f.quality && (
                            <span className="font-mono text-[11px] text-slate-500 dark:text-slate-400">
                              {f.quality}
                            </span>
                          )}
                        </div>
                        <div className="mt-0.5 truncate font-mono text-[11px] text-slate-400 dark:text-slate-500">
                          {f.strmRelPath || f.relPath}
                        </div>
                      </td>
                      <td className="px-3 py-2.5 whitespace-nowrap align-middle">
                        {isStandalone ? (
                          <span className="font-mono text-[11px] text-violet-700 dark:text-violet-400">
                            115 云端直连
                          </span>
                        ) : (
                          sourceLabel(f)
                        )}
                      </td>
                      <td className="px-3 py-2.5 text-right font-mono tabular-nums text-slate-600 whitespace-nowrap align-middle dark:text-slate-300">
                        {formatBytes(f.sizeBytes)}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}
        </div>

        {/* Inline Safe Deletion Confirmation Drawer */}
        {confirmMode && (
          <div className="border-t border-rose-200 bg-rose-50/80 px-5 py-4 space-y-3 dark:border-rose-900/60 dark:bg-rose-950/30">
            <div className="flex items-start gap-2.5 text-xs text-rose-900 dark:text-rose-200">
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-rose-600 dark:text-rose-400" />
              <div className="space-y-1">
                <div className="font-semibold">
                  {confirmMode === 'whole'
                    ? `确认清理整部影片「${item.title}」？`
                    : `确认删除已勾选的 ${selectedFiles.length} 个文件？`}
                </div>
                <p className="text-[11px] text-rose-700 dark:text-rose-300">
                  {isStandalone
                    ? '勾选下方需要执行的清理范围；115 云端删除将直接移至回收站/删除，网盘根目录与分类目录已受保护。'
                    : '勾选下方需要执行的清理范围；115 云端删除将直接移至回收站/删除，本地 STRM 删除仅作用于 STRM 根目录内。'}
                </p>
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-x-5 gap-y-2 text-xs text-slate-800 dark:text-slate-200">
              {!isStandalone && (
                <label className="inline-flex items-center gap-1.5 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={delStrm}
                    disabled={
                      confirmMode === 'selected'
                        ? selectedStrmPaths.length === 0
                        : (detail?.strmCount || 0) === 0
                    }
                    onChange={(e) => setDelStrm(e.target.checked)}
                    className="rounded border-slate-300"
                  />
                  <HardDrive className="h-3.5 w-3.5 text-amber-600 dark:text-amber-400" />
                  <span>
                    删除本地 STRM（
                    {confirmMode === 'selected' ? selectedStrmPaths.length : detail?.strmCount || 0}）
                  </span>
                </label>
              )}

              <label className="inline-flex items-center gap-1.5 cursor-pointer">
                <input
                  type="checkbox"
                  checked={delCloud}
                  disabled={
                    !detail?.has115Cookie ||
                    (confirmMode === 'selected'
                      ? selectedCloudFids.length === 0
                      : (detail?.cloudCount || 0) === 0)
                  }
                  onChange={(e) => setDelCloud(e.target.checked)}
                  className="rounded border-slate-300"
                />
                <Cloud className="h-3.5 w-3.5 text-rose-600 dark:text-rose-400" />
                <span>
                  删除 115 云端文件（
                  {confirmMode === 'selected' ? selectedCloudFids.length : detail?.cloudCount || 0}）
                </span>
              </label>

              {confirmMode === 'whole' && (
                <label className="inline-flex items-center gap-1.5 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={delRecord}
                    onChange={(e) => setDelRecord(e.target.checked)}
                    className="rounded border-slate-300"
                  />
                  <span>{isStandalone ? '移除独立片库索引记录' : '移除媒体库索引记录'}</span>
                </label>
              )}

              {!isStandalone && (
                <label className="inline-flex items-center gap-1.5 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={refreshEmby}
                    onChange={(e) => setRefreshEmby(e.target.checked)}
                    className="rounded border-slate-300"
                  />
                  <span>完成后刷新 Emby</span>
                </label>
              )}
            </div>

            <div className="flex flex-wrap items-center justify-end gap-2">
              <button
                type="button"
                disabled={busyAction === 'delete'}
                onClick={() => setConfirmMode(null)}
                className="rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 whitespace-nowrap dark:border-slate-700 dark:bg-slate-900 dark:text-slate-300"
              >
                取消
              </button>
              <button
                type="button"
                disabled={busyAction === 'delete' || (!delCloud && !delStrm && !delRecord)}
                onClick={() => void handleExecuteDelete()}
                className="inline-flex items-center gap-1.5 rounded-lg bg-rose-600 px-3.5 py-1.5 text-xs font-medium text-white hover:bg-rose-700 disabled:opacity-50 whitespace-nowrap"
              >
                {busyAction === 'delete' ? (
                  <RefreshCw className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Trash2 className="h-3.5 w-3.5" />
                )}
                {busyAction === 'delete' ? '正在执行删除…' : '确认永久执行'}
              </button>
            </div>
          </div>
        )}

        {/* Footer Action Bar */}
        <div className="flex flex-col gap-2.5 border-t border-slate-200 px-5 py-3.5 sm:flex-row sm:items-center sm:justify-between dark:border-slate-800">
          <div className="text-xs text-slate-500 dark:text-slate-400">
            {selectedKeys.size > 0 ? (
              <span className="font-mono tabular-nums text-slate-900 dark:text-slate-100">
                {isStandalone
                  ? `已勾选 ${selectedKeys.size} 个 115 云端文件`
                  : `已勾选 ${selectedKeys.size} 个文件（云端 ${selectedCloudFids.length} · STRM ${selectedStrmPaths.length}）`}
              </span>
            ) : (
              <span>
                {isStandalone
                  ? '勾选文件可精准删除单集 115 云端源文件，或直接清理整部影片'
                  : '勾选文件可精准删除单集云端/本地 STRM，或直接清理整部影片'}
              </span>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-2 shrink-0">
            <button
              type="button"
              disabled={selectedKeys.size === 0 || busyAction !== null}
              onClick={openSelectedConfirm}
              className="inline-flex items-center gap-1.5 rounded-lg border border-rose-200 bg-white px-3 py-1.5 text-xs font-medium text-rose-700 hover:bg-rose-50 disabled:opacity-45 whitespace-nowrap dark:border-rose-900/70 dark:bg-slate-900 dark:text-rose-400 dark:hover:bg-rose-950/40"
            >
              <Trash2 className="h-3.5 w-3.5" />
              {isStandalone ? '删除选中云端文件' : '删除选中文件'}
            </button>
            <button
              type="button"
              disabled={busyAction !== null}
              onClick={openWholeConfirm}
              className="inline-flex items-center gap-1.5 rounded-lg bg-rose-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-rose-700 disabled:opacity-45 whitespace-nowrap"
            >
              <Trash2 className="h-3.5 w-3.5" />
              {isStandalone ? '整片删除（115 云端）' : '整片删除（云端/STRM）'}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
