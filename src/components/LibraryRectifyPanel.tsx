import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  ArrowRight,
  Check,
  CheckCircle2,
  ChevronRight,
  Clock,
  Crosshair,
  Folder,
  FolderOpen,
  FolderPlus,
  HardDrive,
  Loader2,
  Play,
  Plus,
  RefreshCw,
  ScanSearch,
  Search,
  ShieldCheck,
  SlidersHorizontal,
  Square,
  Trash2,
  X,
  XCircle,
  Zap,
} from 'lucide-react';
import { apiRequest } from '../lib/api';
import { RectifyManualPickModal } from './RectifyManualPickModal';
import type {
  CloudDirItem,
  EmbyServerMode,
  LibraryRectifyItem,
  LibraryRectifyKind,
  LibraryRectifyScanResult,
  LibraryRectifyTargetRoot,
  LibraryRectifyTaskState,
} from '../types/cloudsub';

interface LibraryRectifyPanelProps {
  serverMode?: EmbyServerMode;
  externalTriggerNonce?: number;
  onToast: (msg: string, tone?: 'info' | 'error') => void;
  onRefresh?: () => Promise<void>;
}

const KIND_META: Record<
  LibraryRectifyKind,
  { label: string; badgeClass: string }
> = {
  misclassified_dir: {
    label: '分类错位',
    badgeClass:
      'border-rose-200 bg-rose-50 text-rose-700 dark:border-rose-500/30 dark:bg-rose-500/10 dark:text-rose-300',
  },
  season_misaligned: {
    label: '季错位',
    badgeClass:
      'border-indigo-200 bg-indigo-50 text-indigo-700 dark:border-indigo-500/30 dark:bg-indigo-500/10 dark:text-indigo-300',
  },
  mixed_wrong_video: {
    label: '疑似错剧',
    badgeClass:
      'border-rose-200 bg-rose-50 text-rose-700 dark:border-rose-500/30 dark:bg-rose-500/10 dark:text-rose-300',
  },
  duplicate_dir: {
    label: '重复目录',
    badgeClass:
      'border-amber-200 bg-amber-50 text-amber-700 dark:border-amber-500/30 dark:bg-amber-500/10 dark:text-amber-300',
  },
  duplicate_episode: {
    label: '同集多版',
    badgeClass:
      'border-amber-200 bg-amber-50 text-amber-700 dark:border-amber-500/30 dark:bg-amber-500/10 dark:text-amber-300',
  },
  loose_video_archive: {
    label: '散落归档',
    badgeClass:
      'border-sky-200 bg-sky-50 text-sky-700 dark:border-sky-500/30 dark:bg-sky-500/10 dark:text-sky-300',
  },
  broken_strm: {
    label: '失效 STRM',
    badgeClass:
      'border-violet-200 bg-violet-50 text-violet-700 dark:border-violet-500/30 dark:bg-violet-500/10 dark:text-violet-300',
  },
  empty_or_junk: {
    label: '空目录/残留',
    badgeClass:
      'border-slate-200 bg-slate-100 text-slate-700 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-300',
  },
};

function formatElapsed(startedAtSec: number, nowMs: number): string {
  if (!startedAtSec) return '00:00';
  const diff = Math.max(0, Math.floor(nowMs / 1000) - startedAtSec);
  const mins = Math.floor(diff / 60);
  const secs = diff % 60;
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

export function LibraryRectifyPanel({
  serverMode = 'proxy',
  externalTriggerNonce = 0,
  onToast,
  onRefresh,
}: LibraryRectifyPanelProps) {
  const isStandalone = serverMode === 'pure_standalone';
  const [scanMode, setScanMode] = useState<'full' | 'multi' | 'local_strm'>('full');
  const [selectedRoots, setSelectedRoots] = useState<LibraryRectifyTargetRoot[]>([]);

  useEffect(() => {
    if (isStandalone && scanMode === 'local_strm') {
      setScanMode('full');
    }
  }, [isStandalone, scanMode]);

  // 115 multi-path directory browser state
  const [pickerOpen, setPickerOpen] = useState(false);
  const [pickerLoading, setPickerLoading] = useState(false);
  const [pickerStack, setPickerStack] = useState<Array<{ cid: string; name: string }>>([
    { cid: '0', name: '115 根目录' },
  ]);
  const [pickerDirs, setPickerDirs] = useState<CloudDirItem[]>([]);

  // Live async task + scan/apply state
  const [taskState, setTaskState] = useState<LibraryRectifyTaskState | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [scanResult, setScanResult] = useState<LibraryRectifyScanResult | null>(null);
  const [checkedIds, setCheckedIds] = useState<Set<string>>(new Set());
  const [kindFilter, setKindFilter] = useState<'all' | LibraryRectifyKind>('all');
  const [kwFilter, setKwFilter] = useState('');
  const [applyMap, setApplyMap] = useState<Record<string, { ok: boolean; msg: string }>>({});
  const [receiptDismissed, setReceiptDismissed] = useState(false);
  const [receiptDetailsOpen, setReceiptDetailsOpen] = useState(false);
  const [manualModal, setManualModal] = useState<
    | null
    | { mode: 'override'; item: LibraryRectifyItem }
    | { mode: 'manual_add' }
  >(null);

  const lastHandledScanIdRef = useRef<string>('');
  const lastHandledApplyJobRef = useRef<string>('');
  const prevPhaseRef = useRef<string>('idle');

  const scanning = taskState?.phase === 'scanning';
  const applying = taskState?.phase === 'applying';
  const isBusy = scanning || applying || submitting;

  const hydrateFromTask = useCallback(
    (task: LibraryRectifyTaskState, notifyCompletion: boolean) => {
      const prevPhase = prevPhaseRef.current;
      prevPhaseRef.current = task.phase;
      setTaskState(task);

      if (task.scanResult && task.scanResult.scanId !== lastHandledScanIdRef.current) {
        lastHandledScanIdRef.current = task.scanResult.scanId;
        setScanResult(task.scanResult);
        setApplyMap({});
        setKindFilter('all');
        setKwFilter('');
        setCheckedIds(
          new Set(task.scanResult.items.filter((x) => x.selectedByDefault).map((x) => x.id))
        );
        if (notifyCompletion && prevPhase === 'scanning') {
          onToast(task.scanResult.msg, task.scanResult.ok ? 'info' : 'error');
        }
      }

      if (task.applyResult && task.jobId !== lastHandledApplyJobRef.current && task.phase !== 'applying') {
        lastHandledApplyJobRef.current = task.jobId;
        const applyRes = task.applyResult;
        setApplyMap((prev) => {
          const next = { ...prev };
          for (const r of applyRes.results || []) {
            next[r.id] = { ok: r.ok, msg: r.msg };
          }
          return next;
        });
        setCheckedIds((prev) => {
          const next = new Set(prev);
          for (const r of applyRes.results || []) {
            if (r.ok) next.delete(r.id);
          }
          return next;
        });
        if (notifyCompletion && prevPhase === 'applying') {
          setReceiptDismissed(false);
          setReceiptDetailsOpen(applyRes.failed > 0);
          onToast(
            applyRes.msg,
            applyRes.failed > 0 && applyRes.succeeded === 0 ? 'error' : 'info'
          );
          if (onRefresh) void onRefresh();
        }
      } else if (notifyCompletion && task.phase === 'error' && prevPhase !== 'error' && task.errorMsg) {
        onToast(task.errorMsg, 'error');
      }
    },
    [onRefresh, onToast]
  );

  // Hydrate live task or last scan result on mount and whenever an external single-show rectify trigger fires
  useEffect(() => {
    let active = true;
    apiRequest<{ ok: boolean; task: LibraryRectifyTaskState }>('/api/library/rectify/status')
      .then((res) => {
        if (active && res.task) {
          hydrateFromTask(res.task, false);
        }
      })
      .catch(() => {
        // ignore initial status fetch error
      });
    return () => {
      active = false;
    };
  }, [hydrateFromTask, externalTriggerNonce]);

  // Poll live progress every 900ms while scanning or applying
  useEffect(() => {
    if (!scanning && !applying) return;
    const pollTimer = setInterval(() => {
      void apiRequest<{ ok: boolean; task: LibraryRectifyTaskState }>('/api/library/rectify/status')
        .then((res) => {
          if (res.task) hydrateFromTask(res.task, true);
        })
        .catch(() => {
          // transient poll failure ignored
        });
    }, 900);
    const tickTimer = setInterval(() => setNowMs(Date.now()), 1000);
    return () => {
      clearInterval(pollTimer);
      clearInterval(tickTimer);
    };
  }, [scanning, applying, hydrateFromTask]);

  const currentBrowserPath = useMemo(() => {
    const segs = pickerStack.slice(1).map((x) => x.name);
    return segs.length > 0 ? `/${segs.join('/')}` : '/';
  }, [pickerStack]);

  const currentBrowserCid = pickerStack[pickerStack.length - 1]?.cid || '0';

  const load115Dirs = async (cid: string, nextStack: Array<{ cid: string; name: string }>) => {
    setPickerLoading(true);
    try {
      const res = await apiRequest<{ ok: boolean; dirs: CloudDirItem[]; msg?: string }>(
        `/api/115/dirs?cid=${encodeURIComponent(cid)}`
      );
      setPickerStack(nextStack);
      setPickerDirs(res.dirs || []);
    } catch (err) {
      onToast((err as Error).message, 'error');
    } finally {
      setPickerLoading(false);
    }
  };

  const openPicker = async () => {
    setPickerOpen(true);
    await load115Dirs('0', [{ cid: '0', name: '115 根目录' }]);
  };

  const toggleRootSelection = (root: LibraryRectifyTargetRoot) => {
    setSelectedRoots((prev) => {
      const exists = prev.some((x) => x.cid === root.cid);
      if (exists) return prev.filter((x) => x.cid !== root.cid);
      if (prev.length >= 20) {
        onToast('单次最多同时选择 20 个扫描路径', 'error');
        return prev;
      }
      return [...prev, root];
    });
  };

  const runScan = async () => {
    if (scanMode === 'multi' && selectedRoots.length === 0) {
      onToast('请先添加至少一个需要扫描规整的 115 目录', 'error');
      return;
    }
    setSubmitting(true);
    setCancelling(false);
    try {
      const payload =
        scanMode === 'local_strm'
          ? { scope: 'local_strm' }
          : scanMode === 'multi'
            ? { scope: 'cloud_115', targetRoots: selectedRoots }
            : { scope: 'cloud_115' };
      const res = await apiRequest<{
        ok: boolean;
        started: boolean;
        msg: string;
        task: LibraryRectifyTaskState;
      }>('/api/library/rectify/scan/start', {
        method: 'POST',
        body: JSON.stringify(payload),
      });
      setNowMs(Date.now());
      if (res.task) {
        prevPhaseRef.current = res.task.phase;
        setTaskState(res.task);
      }
      onToast(res.msg);
    } catch (err) {
      onToast((err as Error).message, 'error');
    } finally {
      setSubmitting(false);
    }
  };

  const handleCancelScan = async () => {
    setCancelling(true);
    try {
      const res = await apiRequest<{ ok: boolean; msg: string; task: LibraryRectifyTaskState }>(
        '/api/library/rectify/cancel',
        { method: 'POST', body: '{}' }
      );
      if (res.task) setTaskState(res.task);
      onToast(res.msg);
    } catch (err) {
      onToast((err as Error).message, 'error');
    } finally {
      setCancelling(false);
    }
  };

  const kindCounts = useMemo(() => {
    const map: Record<string, number> = { all: scanResult?.items.length || 0 };
    for (const item of scanResult?.items || []) {
      map[item.kind] = (map[item.kind] || 0) + 1;
    }
    return map;
  }, [scanResult]);

  const filteredItems = useMemo(() => {
    const items = scanResult?.items || [];
    const q = kwFilter.trim().toLowerCase();
    return items.filter((item) => {
      if (kindFilter !== 'all' && item.kind !== kindFilter) return false;
      if (!q) return true;
      return (
        item.title.toLowerCase().includes(q) ||
        item.currentPath.toLowerCase().includes(q) ||
        item.targetPath.toLowerCase().includes(q) ||
        item.reason.toLowerCase().includes(q)
      );
    });
  }, [scanResult, kindFilter, kwFilter]);

  const pendingCheckedIds = useMemo(() => {
    return [...checkedIds].filter((id) => !applyMap[id]?.ok);
  }, [checkedIds, applyMap]);

  const toggleItem = (id: string) => {
    if (applyMap[id]?.ok) return;
    setCheckedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const selectAllFiltered = () => {
    setCheckedIds((prev) => {
      const next = new Set(prev);
      for (const item of filteredItems) {
        if (!applyMap[item.id]?.ok) next.add(item.id);
      }
      return next;
    });
  };

  const clearFilteredSelection = () => {
    setCheckedIds((prev) => {
      const next = new Set(prev);
      for (const item of filteredItems) {
        next.delete(item.id);
      }
      return next;
    });
  };

  const runApply = async () => {
    if (!scanResult?.scanId || pendingCheckedIds.length === 0) return;
    setSubmitting(true);
    try {
      const res = await apiRequest<{
        ok: boolean;
        started: boolean;
        msg: string;
        task: LibraryRectifyTaskState;
      }>('/api/library/rectify/apply/start', {
        method: 'POST',
        body: JSON.stringify({
          scanId: scanResult.scanId,
          itemIds: pendingCheckedIds,
        }),
      });
      setNowMs(Date.now());
      if (res.task) {
        prevPhaseRef.current = res.task.phase;
        setTaskState(res.task);
      }
      onToast(res.msg);
    } catch (err) {
      onToast((err as Error).message, 'error');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="min-w-0 space-y-4">
      {/* Control Card: Full Library vs Multi-Path Manual Verification */}
      <div className="min-w-0 overflow-hidden rounded-xl border border-slate-200 bg-white p-3.5 sm:p-5 dark:border-slate-800 dark:bg-slate-900">
        <div className="flex flex-col gap-3 lg:flex-row lg:items-start lg:justify-between">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="text-base font-semibold text-slate-900 dark:text-slate-100">
                媒体库扫描矫正与人工核验
              </h2>
              <span className="inline-flex items-center gap-1 rounded border border-sky-200 bg-sky-50 px-2 py-0.5 text-[11px] font-medium text-sky-700 dark:border-sky-500/30 dark:bg-sky-500/10 dark:text-sky-300">
                <Zap className="h-3 w-3" />
                高优先级通道
              </span>
            </div>
            <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
              {isStandalone
                ? '纯独立模式：支持 115 云端全库与手动多路径扫描核验，修复错位目录、混放错剧、重复目录与空目录（免本地 STRM）。'
                : '外部 Emby 反代模式：支持 115 云端全库/多路径核验与本地 STRM 磁盘核验；云端矫正后仅定向同步受影响项的本地 STRM。'}
            </p>
          </div>

          <div className="flex w-full flex-wrap items-center gap-2 lg:w-auto lg:shrink-0">
            <div className="flex max-w-full flex-wrap items-center gap-1 rounded-lg bg-slate-100 p-1 dark:bg-slate-800">
              <button
                type="button"
                disabled={isBusy}
                onClick={() => setScanMode('full')}
                className={`rounded-md px-3 py-1.5 text-xs font-medium transition-colors whitespace-nowrap disabled:opacity-50 ${
                  scanMode === 'full'
                    ? 'bg-white text-slate-900 shadow-xs dark:bg-slate-900 dark:text-slate-50'
                    : 'text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-100'
                }`}
              >
                115 全库扫描
              </button>
              <button
                type="button"
                disabled={isBusy}
                onClick={() => {
                  setScanMode('multi');
                  if (selectedRoots.length === 0 && !pickerOpen) {
                    void openPicker();
                  }
                }}
                className={`rounded-md px-3 py-1.5 text-xs font-medium transition-colors whitespace-nowrap disabled:opacity-50 ${
                  scanMode === 'multi'
                    ? 'bg-white text-slate-900 shadow-xs dark:bg-slate-900 dark:text-slate-50'
                    : 'text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-100'
                }`}
              >
                115 手动多选 ({selectedRoots.length})
              </button>
              {!isStandalone && (
                <button
                  type="button"
                  disabled={isBusy}
                  onClick={() => setScanMode('local_strm')}
                  className={`inline-flex items-center gap-1 rounded-md px-3 py-1.5 text-xs font-medium transition-colors whitespace-nowrap disabled:opacity-50 ${
                    scanMode === 'local_strm'
                      ? 'bg-white text-slate-900 shadow-xs dark:bg-slate-900 dark:text-slate-50'
                      : 'text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-100'
                  }`}
                >
                  <HardDrive className="h-3.5 w-3.5" />
                  本地 STRM 核验
                </button>
              )}
            </div>

            <button
              type="button"
              disabled={isBusy}
              onClick={() => setManualModal({ mode: 'manual_add' })}
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3.5 py-2 text-xs font-medium text-slate-700 transition-colors hover:bg-slate-50 disabled:opacity-50 whitespace-nowrap dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700"
            >
              <Crosshair className="h-3.5 w-3.5 text-sky-600 dark:text-sky-400" />
              手动指定目录矫正
            </button>

            <button
              type="button"
              disabled={isBusy}
              onClick={runScan}
              className="inline-flex items-center gap-1.5 rounded-lg bg-slate-900 px-4 py-2 text-xs font-medium text-white transition-colors hover:bg-slate-800 disabled:opacity-50 whitespace-nowrap dark:bg-sky-600 dark:hover:bg-sky-500"
            >
              {scanning || submitting ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : scanMode === 'local_strm' ? (
                <HardDrive className="h-3.5 w-3.5" />
              ) : (
                <ScanSearch className="h-3.5 w-3.5" />
              )}
              {scanning
                ? '正在实时扫描…'
                : submitting
                  ? '正在提交…'
                  : scanMode === 'local_strm'
                    ? '扫描本地 STRM'
                    : scanMode === 'multi'
                      ? '扫描已选路径'
                      : '一键扫描全库'}
            </button>
          </div>
        </div>

        {scanMode === 'local_strm' && (
          <div className="mt-3 space-y-1.5 rounded-lg border border-violet-200/80 bg-violet-50/50 px-3.5 py-2.5 text-xs text-violet-900 dark:border-violet-500/30 dark:bg-violet-500/10 dark:text-violet-200">
            <div>
              纯本地磁盘核验（零 115 接口消耗）：自动排查本地 STRM 目录中的历史错分区目录、剧集季错位（含绝对集数越界）、重复 <span className="font-mono">(1)</span> 目录、同集多版冗余 STRM、签名或基址失效的 STRM、错剧混入及空目录/刮削残留，勾选后原地安全修复并自动刷新 Emby。
            </div>
            <div className="text-[11px] text-amber-800 dark:text-amber-300">
              提示：若检测到「分类错位 / 季错位」，本地矫正仅修改本地 STRM；请先在「115 云端全库/多路径」完成云端矫正，否则下次全量 STRM 同步仍会按 115 云端旧目录结构覆盖还原。
            </div>
          </div>
        )}

        {/* Live Progress Panel (shown immediately upon starting scan/apply) */}
        {taskState && (taskState.phase === 'scanning' || taskState.phase === 'applying') && (
          <div className="mt-4 rounded-xl border border-sky-200 bg-sky-50/60 p-4 dark:border-sky-500/30 dark:bg-sky-950/25">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2 text-xs font-semibold text-sky-900 dark:text-sky-100">
                <Activity className="h-4 w-4 animate-pulse text-sky-600 dark:text-sky-400" />
                <span>{taskState.stageLabel}</span>
                {taskState.backoffSec > 0 && (
                  <span className="rounded bg-amber-100 px-2 py-0.5 text-[11px] font-medium text-amber-800 dark:bg-amber-500/20 dark:text-amber-300">
                    115 冷却中 · 剩余 {taskState.backoffSec}s
                  </span>
                )}
              </div>

              <div className="flex items-center gap-3 text-xs">
                <span className="inline-flex items-center gap-1 font-mono tabular-nums text-sky-700 dark:text-sky-300">
                  <Clock className="h-3.5 w-3.5" />
                  {formatElapsed(taskState.startedAt, nowMs)}
                </span>
                {taskState.phase === 'scanning' && (
                  <button
                    type="button"
                    disabled={cancelling}
                    onClick={handleCancelScan}
                    className="inline-flex items-center gap-1 rounded-md border border-rose-200 bg-white px-2.5 py-1 text-[11px] font-medium text-rose-700 hover:bg-rose-50 disabled:opacity-50 dark:border-rose-500/30 dark:bg-slate-900 dark:text-rose-300 dark:hover:bg-rose-500/10"
                  >
                    <Square className="h-3 w-3 fill-current" />
                    {cancelling ? '正在停止…' : '停止并保留已检出'}
                  </button>
                )}
              </div>
            </div>

            <div className="mt-2 break-all font-mono text-[11px] text-slate-700 dark:text-slate-300">
              当前位置：{taskState.currentPath || '/'}
            </div>

            {taskState.phase === 'scanning' ? (
              <div className="mt-3 grid grid-cols-2 gap-2 sm:grid-cols-4">
                <div className="rounded-lg bg-white/80 px-3 py-2 dark:bg-slate-900/70">
                  <div className="text-[11px] text-slate-500 dark:text-slate-400">已扫目录</div>
                  <div className="font-mono text-sm font-semibold tabular-nums text-slate-900 dark:text-slate-100">
                    {taskState.scannedDirs}
                  </div>
                </div>
                <div className="rounded-lg bg-white/80 px-3 py-2 dark:bg-slate-900/70">
                  <div className="text-[11px] text-slate-500 dark:text-slate-400">识别作品</div>
                  <div className="font-mono text-sm font-semibold tabular-nums text-slate-900 dark:text-slate-100">
                    {taskState.scannedShows}
                  </div>
                </div>
                <div className="rounded-lg bg-white/80 px-3 py-2 dark:bg-slate-900/70">
                  <div className="text-[11px] text-slate-500 dark:text-slate-400">检查视频</div>
                  <div className="font-mono text-sm font-semibold tabular-nums text-slate-900 dark:text-slate-100">
                    {taskState.scannedVideos}
                  </div>
                </div>
                <div className="rounded-lg bg-white/80 px-3 py-2 dark:bg-slate-900/70">
                  <div className="text-[11px] text-slate-500 dark:text-slate-400">已检出问题</div>
                  <div className="font-mono text-sm font-semibold tabular-nums text-amber-600 dark:text-amber-400">
                    {taskState.foundIssues} 项
                  </div>
                </div>
              </div>
            ) : (
              <div className="mt-3 space-y-1.5">
                <div className="flex items-center justify-between text-[11px] text-slate-600 dark:text-slate-300">
                  <span>
                    执行进度：{taskState.appliedDone} / {taskState.appliedTotal}（成功{' '}
                    {taskState.appliedSucceeded}，失败 {taskState.appliedFailed}）
                  </span>
                  <span className="font-mono tabular-nums">
                    {taskState.appliedTotal > 0
                      ? `${Math.round((taskState.appliedDone / taskState.appliedTotal) * 100)}%`
                      : '0%'}
                  </span>
                </div>
                <div className="h-2 w-full overflow-hidden rounded-full bg-slate-200 dark:bg-slate-800">
                  <div
                    className="h-full bg-emerald-500 transition-all duration-300"
                    style={{
                      width: `${
                        taskState.appliedTotal > 0
                          ? Math.min(100, Math.round((taskState.appliedDone / taskState.appliedTotal) * 100))
                          : 8
                      }%`,
                    }}
                  />
                </div>
              </div>
            )}

            {taskState.recentEvents.length > 0 && (
              <div className="mt-3 space-y-1 border-t border-sky-200/70 pt-2.5 dark:border-sky-500/20">
                {taskState.recentEvents.slice(0, 4).map((ev, i) => (
                  <div
                    key={`${ev.ts}-${i}`}
                    className="break-all text-[11px] text-slate-600 sm:truncate dark:text-slate-300"
                  >
                    <span className="mr-2 font-mono text-slate-400">
                      {new Date(ev.ts * 1000).toLocaleTimeString('zh-CN', { hour12: false })}
                    </span>
                    {ev.text}
                  </div>
                ))}
              </div>
            )}
          </div>
        )}

        {/* Multi-path selector drawer */}
        {scanMode === 'multi' && (
          <div className="mt-4 space-y-3 border-t border-slate-200 pt-4 dark:border-slate-800">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="text-xs font-medium text-slate-700 dark:text-slate-300">
                已选待规整路径（可跨分区、跨目录同时勾选多个，包含库外旧目录）
              </div>
              <div className="flex items-center gap-2">
                {selectedRoots.length > 0 && (
                  <button
                    type="button"
                    onClick={() => setSelectedRoots([])}
                    className="text-xs text-slate-500 hover:text-rose-600 dark:text-slate-400 dark:hover:text-rose-400"
                  >
                    清空已选
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => (pickerOpen ? setPickerOpen(false) : void openPicker())}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 whitespace-nowrap dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700"
                >
                  <FolderPlus className="h-3.5 w-3.5" />
                  {pickerOpen ? '收起目录浏览器' : '浏览并添加 115 目录'}
                </button>
              </div>
            </div>

            {selectedRoots.length === 0 ? (
              <div className="rounded-lg border border-dashed border-slate-300 bg-slate-50/60 px-4 py-3 text-xs text-slate-500 dark:border-slate-700 dark:bg-slate-950/60 dark:text-slate-400">
                尚未选择路径。点击「浏览并添加 115 目录」，可自由勾选多个分区目录（如 <span className="font-mono">/媒体库/动漫/欧美动画</span>、<span className="font-mono">/旧下载</span>）一次扫描核验。
              </div>
            ) : (
              <div className="flex flex-wrap gap-2">
                {selectedRoots.map((root) => (
                  <div
                    key={root.cid}
                    className="inline-flex max-w-full items-start gap-2 rounded-lg border border-sky-200 bg-sky-50/70 px-2.5 py-1.5 text-xs text-sky-900 dark:border-sky-500/30 dark:bg-sky-500/10 dark:text-sky-200"
                  >
                    <FolderOpen className="mt-0.5 h-3.5 w-3.5 shrink-0 text-sky-600 dark:text-sky-400" />
                    <span className="min-w-0 break-all font-mono">{root.path}</span>
                    <button
                      type="button"
                      onClick={() => toggleRootSelection(root)}
                      aria-label={`移除 ${root.path}`}
                      className="shrink-0 rounded p-0.5 text-sky-600 hover:bg-sky-200/60 dark:text-sky-300 dark:hover:bg-sky-500/20"
                    >
                      <X className="h-3 w-3" />
                    </button>
                  </div>
                ))}
              </div>
            )}

            {/* Inline 115 Cloud Directory Picker */}
            {pickerOpen && (
              <div className="overflow-hidden rounded-lg border border-slate-200 bg-slate-50/60 dark:border-slate-800 dark:bg-slate-950/60">
                <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 bg-white px-3.5 py-2.5 dark:border-slate-800 dark:bg-slate-900">
                  <div className="flex flex-wrap items-center gap-1 text-xs">
                    {pickerStack.map((crumb, idx) => (
                      <div key={crumb.cid} className="flex items-center gap-1">
                        {idx > 0 && <ChevronRight className="h-3 w-3 text-slate-400" />}
                        <button
                          type="button"
                          onClick={() =>
                            void load115Dirs(crumb.cid, pickerStack.slice(0, idx + 1))
                          }
                          className={`rounded px-1.5 py-0.5 font-medium transition-colors ${
                            idx === pickerStack.length - 1
                              ? 'text-slate-900 dark:text-slate-100'
                              : 'text-sky-600 hover:bg-sky-50 dark:text-sky-400 dark:hover:bg-sky-500/10'
                          }`}
                        >
                          {crumb.name}
                        </button>
                      </div>
                    ))}
                  </div>

                  <div className="flex items-center gap-2">
                    {currentBrowserCid !== '0' && (
                      <button
                        type="button"
                        onClick={() =>
                          toggleRootSelection({ cid: currentBrowserCid, path: currentBrowserPath })
                        }
                        className="inline-flex items-center gap-1 rounded-md border border-sky-200 bg-sky-50 px-2.5 py-1 text-xs font-medium text-sky-700 hover:bg-sky-100 dark:border-sky-500/30 dark:bg-sky-500/10 dark:text-sky-300"
                      >
                        {selectedRoots.some((x) => x.cid === currentBrowserCid) ? (
                          <>
                            <Check className="h-3 w-3" />
                            当前目录已加入
                          </>
                        ) : (
                          <>
                            <Plus className="h-3 w-3" />
                            加入当前目录
                          </>
                        )}
                      </button>
                    )}
                    <button
                      type="button"
                      disabled={pickerLoading}
                      onClick={() => void load115Dirs(currentBrowserCid, pickerStack)}
                      className="rounded-md p-1 text-slate-500 hover:bg-slate-100 dark:text-slate-400 dark:hover:bg-slate-800"
                      title="刷新目录列表"
                    >
                      <RefreshCw className={`h-3.5 w-3.5 ${pickerLoading ? 'animate-spin' : ''}`} />
                    </button>
                  </div>
                </div>

                <div className="max-h-60 overflow-y-auto divide-y divide-slate-200/80 dark:divide-slate-800/80">
                  {pickerLoading ? (
                    <div className="px-4 py-8 text-center text-xs text-slate-500">
                      正在高优先级读取 115 目录树…
                    </div>
                  ) : pickerDirs.length === 0 ? (
                    <div className="px-4 py-8 text-center text-xs text-slate-500">
                      该目录下无子文件夹（可点击右上角「加入当前目录」直接扫描此文件夹）
                    </div>
                  ) : (
                    pickerDirs.map((dir) => {
                      const fullPath =
                        currentBrowserPath === '/'
                          ? `/${dir.name}`
                          : `${currentBrowserPath}/${dir.name}`;
                      const isPicked = selectedRoots.some((x) => x.cid === dir.cid);
                      return (
                        <div
                          key={dir.cid}
                          className="flex items-center justify-between gap-3 px-3.5 py-2 text-xs hover:bg-white dark:hover:bg-slate-900"
                        >
                          <button
                            type="button"
                            onClick={() =>
                              void load115Dirs(dir.cid, [
                                ...pickerStack,
                                { cid: dir.cid, name: dir.name },
                              ])
                            }
                            className="flex min-w-0 flex-1 items-center gap-2 text-left text-slate-800 hover:text-sky-600 dark:text-slate-200 dark:hover:text-sky-400"
                          >
                            <Folder className="h-4 w-4 shrink-0 text-amber-500" />
                            <span className="truncate font-medium">{dir.name}</span>
                            <span className="font-mono text-[11px] text-slate-400 shrink-0">
                              进入 ›
                            </span>
                          </button>

                          <button
                            type="button"
                            onClick={() => toggleRootSelection({ cid: dir.cid, path: fullPath })}
                            className={`inline-flex items-center gap-1 rounded-md border px-2.5 py-1 text-[11px] font-medium whitespace-nowrap transition-colors ${
                              isPicked
                                ? 'border-emerald-200 bg-emerald-50 text-emerald-700 dark:border-emerald-500/30 dark:bg-emerald-500/10 dark:text-emerald-300'
                                : 'border-slate-200 bg-white text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700'
                            }`}
                          >
                            {isPicked ? (
                              <>
                                <Check className="h-3 w-3" />
                                已选
                              </>
                            ) : (
                              <>
                                <Plus className="h-3 w-3" />
                                选中
                              </>
                            )}
                          </button>
                        </div>
                      );
                    })
                  )}
                </div>
              </div>
            )}
          </div>
        )}
      </div>

      {/* Execution Receipt Summary Card (after batch apply completes) */}
      {taskState?.applyResult && !applying && !receiptDismissed && (
        <div
          className={`rounded-xl border p-4 text-xs ${
            taskState.applyResult.failed > 0 && taskState.applyResult.succeeded === 0
              ? 'border-rose-200 bg-rose-50/70 dark:border-rose-500/30 dark:bg-rose-500/10'
              : taskState.applyResult.failed > 0
                ? 'border-amber-200 bg-amber-50/70 dark:border-amber-500/30 dark:bg-amber-500/10'
                : 'border-emerald-200 bg-emerald-50/70 dark:border-emerald-500/30 dark:bg-emerald-500/10'
          }`}
        >
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="min-w-0 space-y-1">
              <div className="flex flex-wrap items-center gap-2 font-semibold text-slate-900 dark:text-slate-100">
                {taskState.applyResult.failed > 0 && taskState.applyResult.succeeded === 0 ? (
                  <XCircle className="h-4 w-4 shrink-0 text-rose-600 dark:text-rose-400" />
                ) : (
                  <CheckCircle2 className="h-4 w-4 shrink-0 text-emerald-600 dark:text-emerald-400" />
                )}
                <span>矫正执行回执</span>
                <span className="font-mono text-[11px] font-medium tabular-nums text-emerald-700 dark:text-emerald-300">
                  成功 {taskState.applyResult.succeeded}
                </span>
                {taskState.applyResult.failed > 0 && (
                  <span className="font-mono text-[11px] font-medium tabular-nums text-rose-600 dark:text-rose-400">
                    失败 {taskState.applyResult.failed}
                  </span>
                )}
                {taskState.applyResult.embyRefreshed && (
                  <span className="rounded border border-sky-200 bg-sky-50 px-1.5 py-0.5 text-[11px] font-medium text-sky-700 dark:border-sky-500/30 dark:bg-sky-500/10 dark:text-sky-300">
                    Emby 已触发刷新
                  </span>
                )}
              </div>
              <p className="text-slate-700 dark:text-slate-200">{taskState.applyResult.msg}</p>
              {taskState.applyResult.strmSyncStats && (
                <div className="flex flex-wrap items-center gap-x-3 gap-y-1 pt-1 font-mono text-[11px] text-slate-600 dark:text-slate-300">
                  <span className="inline-flex items-center gap-1 font-sans font-medium text-slate-700 dark:text-slate-200">
                    <HardDrive className="h-3.5 w-3.5 text-sky-600 dark:text-sky-400" />
                    本地 STRM 联动：
                  </span>
                  <span>迁移 {taskState.applyResult.strmSyncStats.moved}</span>
                  <span>重建/更新 {taskState.applyResult.strmSyncStats.createdOrUpdated}</span>
                  <span>清理删除 {taskState.applyResult.strmSyncStats.removed}</span>
                </div>
              )}
            </div>
            <div className="flex items-center gap-2 shrink-0">
              {taskState.applyResult.results.length > 0 && (
                <button
                  type="button"
                  onClick={() => setReceiptDetailsOpen((v) => !v)}
                  className="rounded-md border border-slate-200 bg-white px-2.5 py-1 text-[11px] font-medium text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800"
                >
                  {receiptDetailsOpen ? '收起明细' : `查看明细 (${taskState.applyResult.results.length})`}
                </button>
              )}
              <button
                type="button"
                onClick={() => setReceiptDismissed(true)}
                aria-label="关闭执行回执"
                className="rounded-md p-1 text-slate-400 hover:bg-white/70 hover:text-slate-700 dark:hover:bg-slate-800 dark:hover:text-slate-200"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          </div>

          {receiptDetailsOpen && taskState.applyResult.results.length > 0 && (
            <div className="mt-3 max-h-48 divide-y divide-slate-200/70 overflow-y-auto rounded-lg border border-slate-200/80 bg-white/90 dark:divide-slate-800 dark:border-slate-700/80 dark:bg-slate-900/80">
              {taskState.applyResult.results.map((r) => (
                <div key={r.id} className="flex items-start justify-between gap-3 px-3 py-1.5 text-[11px]">
                  <span className={r.ok ? 'text-emerald-700 dark:text-emerald-300' : 'text-rose-600 dark:text-rose-400'}>
                    {r.ok ? '✓' : '✕'} {r.msg}
                  </span>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {/* Scan Summary & Human Verification Workbench */}
      {scanResult && (
        <div className="overflow-hidden rounded-xl border border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-900">
          {/* Metrics Strip */}
          <div className="grid grid-cols-2 divide-y divide-slate-200 border-b border-slate-200 sm:grid-cols-4 sm:divide-x sm:divide-y-0 dark:divide-slate-800 dark:border-slate-800">
            <div className="px-4 py-3">
              <div className="text-[11px] text-slate-500 dark:text-slate-400">已扫描目录</div>
              <div className="mt-0.5 font-mono text-base font-semibold tabular-nums text-slate-900 dark:text-slate-100">
                {scanResult.scannedDirs}
              </div>
            </div>
            <div className="px-4 py-3">
              <div className="text-[11px] text-slate-500 dark:text-slate-400">识别作品 / 视频</div>
              <div className="mt-0.5 font-mono text-base font-semibold tabular-nums text-slate-900 dark:text-slate-100">
                {scanResult.scannedShows} 部 · {scanResult.scannedVideos} 集
              </div>
            </div>
            <div className="px-4 py-3">
              <div className="text-[11px] text-slate-500 dark:text-slate-400">检出待核验项</div>
              <div
                className={`mt-0.5 font-mono text-base font-semibold tabular-nums ${
                  scanResult.items.length > 0
                    ? 'text-amber-600 dark:text-amber-400'
                    : 'text-emerald-600 dark:text-emerald-400'
                }`}
              >
                {scanResult.items.length} 项
              </div>
            </div>
            <div className="px-4 py-3">
              <div className="text-[11px] text-slate-500 dark:text-slate-400">本次待执行</div>
              <div className="mt-0.5 font-mono text-base font-semibold tabular-nums text-sky-600 dark:text-sky-400">
                {pendingCheckedIds.length} 项已勾选
              </div>
            </div>
          </div>

          {scanResult.rateLimited && (
            <div className="flex items-center gap-2 border-b border-amber-200 bg-amber-50 px-4 py-2.5 text-xs text-amber-800 dark:border-amber-500/30 dark:bg-amber-500/10 dark:text-amber-300">
              <AlertTriangle className="h-4 w-4 shrink-0" />
              <span>
                扫描中途触发 115 频率保护，当前展示已扫完部分结果；建议改用「手动多选路径」分批核验特定分区。
              </span>
            </div>
          )}

          {/* Filter & Execute Action Bar */}
          {scanResult.items.length > 0 ? (
            <>
              <div className="flex flex-col gap-3 border-b border-slate-200 px-4 py-3 lg:flex-row lg:items-center lg:justify-between dark:border-slate-800">
                <div className="flex flex-wrap items-center gap-1.5">
                  {(
                    [
                      ['all', '全部'],
                      ['misclassified_dir', '分类错位'],
                      ['season_misaligned', '季错位'],
                      ['broken_strm', '失效 STRM'],
                      ['mixed_wrong_video', '疑似错剧'],
                      ['duplicate_dir', '重复目录'],
                      ['duplicate_episode', '同集多版'],
                      ['loose_video_archive', '散落归档'],
                      ['empty_or_junk', '空目录/残留'],
                    ] as const
                  ).map(([k, label]) => {
                    const cnt = kindCounts[k] || 0;
                    if (k !== 'all' && cnt === 0) return null;
                    return (
                      <button
                        key={k}
                        type="button"
                        onClick={() => setKindFilter(k)}
                        className={`rounded-md px-2.5 py-1 text-xs font-medium transition-colors whitespace-nowrap ${
                          kindFilter === k
                            ? 'bg-slate-900 text-white dark:bg-sky-600'
                            : 'bg-slate-100 text-slate-600 hover:text-slate-900 dark:bg-slate-800 dark:text-slate-300 dark:hover:text-slate-100'
                        }`}
                      >
                        {label} ({cnt})
                      </button>
                    );
                  })}
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  <div className="relative w-full sm:w-44">
                    <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-400" />
                    <input
                      value={kwFilter}
                      onChange={(e) => setKwFilter(e.target.value)}
                      placeholder="筛选片名或路径…"
                      className="w-full rounded-lg border border-slate-200 bg-white py-1.5 pl-8 pr-2.5 text-xs text-slate-900 focus:border-sky-500 focus:outline-none dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100"
                    />
                  </div>
                  <button
                    type="button"
                    onClick={selectAllFiltered}
                    className="rounded-lg border border-slate-200 px-2.5 py-1.5 text-xs font-medium text-slate-600 hover:bg-slate-50 whitespace-nowrap dark:border-slate-700 dark:text-slate-300 dark:hover:bg-slate-800"
                  >
                    全选当前
                  </button>
                  <button
                    type="button"
                    onClick={clearFilteredSelection}
                    className="rounded-lg border border-slate-200 px-2.5 py-1.5 text-xs font-medium text-slate-600 hover:bg-slate-50 whitespace-nowrap dark:border-slate-700 dark:text-slate-300 dark:hover:bg-slate-800"
                  >
                    取消全选
                  </button>
                  <button
                    type="button"
                    disabled={isBusy || pendingCheckedIds.length === 0}
                    onClick={runApply}
                    className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 px-3.5 py-1.5 text-xs font-medium text-white transition-colors hover:bg-emerald-500 disabled:opacity-50 whitespace-nowrap"
                  >
                    {applying ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    ) : (
                      <Play className="h-3.5 w-3.5" />
                    )}
                    {applying ? '正在执行矫正…' : `执行选中矫正 (${pendingCheckedIds.length})`}
                  </button>
                </div>
              </div>

              {/* Mobile Stacked Cards (md:hidden) */}
              <div className="divide-y divide-slate-200 md:hidden dark:divide-slate-800">
                {filteredItems.map((item: LibraryRectifyItem) => {
                  const doneState = applyMap[item.id];
                  const isDone = Boolean(doneState?.ok);
                  const isChecked = checkedIds.has(item.id);
                  const meta = KIND_META[item.kind];
                  const canManualPick =
                    !isDone &&
                    (item.canManualPick ||
                      item.kind === 'misclassified_dir' ||
                      item.kind === 'mixed_wrong_video' ||
                      item.kind === 'loose_video_archive' ||
                      item.kind === 'duplicate_dir');
                  return (
                    <div
                      key={item.id}
                      onClick={() => toggleItem(item.id)}
                      className={`cursor-pointer p-3.5 text-xs transition-colors ${
                        isDone
                          ? 'bg-emerald-50/40 dark:bg-emerald-500/5'
                          : isChecked
                            ? 'bg-sky-50/40 dark:bg-sky-500/5'
                            : 'bg-white dark:bg-slate-900'
                      }`}
                    >
                      <div className="flex items-start gap-2.5">
                        <div className="pt-0.5 shrink-0" onClick={(e) => e.stopPropagation()}>
                          {isDone ? (
                            <CheckCircle2 className="h-4 w-4 text-emerald-600 dark:text-emerald-400" />
                          ) : (
                            <input
                              type="checkbox"
                              checked={isChecked}
                              onChange={() => toggleItem(item.id)}
                              className="h-4 w-4 rounded border-slate-300 text-sky-600 focus:ring-sky-500"
                            />
                          )}
                        </div>
                        <div className="min-w-0 flex-1 space-y-1.5">
                          <div className="flex flex-wrap items-center justify-between gap-1.5">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <span
                                className={`inline-block rounded border px-2 py-0.5 text-[11px] font-medium ${meta.badgeClass}`}
                              >
                                {meta.label}
                              </span>
                              <span className="font-medium text-slate-800 dark:text-slate-200">
                                {item.actionLabel}
                              </span>
                            </div>
                            <div
                              className="flex shrink-0 items-center gap-2"
                              onClick={(e) => e.stopPropagation()}
                            >
                              {canManualPick && (
                                <button
                                  type="button"
                                  disabled={isBusy}
                                  onClick={() => setManualModal({ mode: 'override', item })}
                                  className="inline-flex items-center gap-1 rounded-md border border-sky-200 bg-sky-50 px-2 py-0.5 text-[11px] font-medium text-sky-700 hover:bg-sky-100 disabled:opacity-50 whitespace-nowrap dark:border-sky-500/30 dark:bg-sky-500/10 dark:text-sky-300"
                                >
                                  <SlidersHorizontal className="h-3 w-3" />
                                  手动选片
                                </button>
                              )}
                              <span>
                                {doneState ? (
                                  doneState.ok ? (
                                    <span className="inline-flex items-center gap-1 font-medium text-emerald-600 dark:text-emerald-400">
                                      <CheckCircle2 className="h-3.5 w-3.5" />
                                      已矫正
                                    </span>
                                  ) : (
                                    <span
                                      className="inline-flex items-center gap-1 font-medium text-rose-600 dark:text-rose-400"
                                      title={doneState.msg}
                                    >
                                      <XCircle className="h-3.5 w-3.5" />
                                      失败
                                    </span>
                                  )
                                ) : (
                                  <span className="text-slate-400">待核验</span>
                                )}
                              </span>
                            </div>
                          </div>

                          <div className="font-medium text-slate-900 break-words dark:text-slate-100">
                            {item.title}
                            {typeof item.fileCount === 'number' && item.fileCount > 0 ? (
                              <span className="ml-1.5 font-mono text-[11px] font-normal text-slate-400">
                                ({item.fileCount} 个视频)
                              </span>
                            ) : null}
                          </div>
                          {item.manualOverride && (
                            <div className="text-[11px] font-medium text-sky-700 dark:text-sky-300">
                              已手动指定 · {item.manualOverride.title}
                              {item.manualOverride.year ? ` (${item.manualOverride.year})` : ''}
                              {item.manualOverride.tmdbId > 0 && item.manualOverride.tmdbId < 9000000
                                ? ` · TMDB #${item.manualOverride.tmdbId}`
                                : ''}
                            </div>
                          )}

                          <div className="rounded-lg bg-slate-50 px-2.5 py-2 space-y-1 dark:bg-slate-950/70">
                            <div className="break-all font-mono text-[11px] text-slate-500 dark:text-slate-400">
                              {item.currentPath}
                            </div>
                            <div className="flex items-start gap-1 break-all font-mono text-[11px] text-sky-700 dark:text-sky-300">
                              <ArrowRight className="mt-0.5 h-3 w-3 shrink-0" />
                              <span className="min-w-0">{item.targetPath}</span>
                            </div>
                          </div>

                          <div className="text-[11px] leading-relaxed text-slate-600 break-words dark:text-slate-300">
                            {item.reason}
                          </div>
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>

              {/* Desktop Issues Table */}
              <div className="hidden overflow-x-auto md:block">
                <table className="w-full min-w-[880px] border-collapse text-left text-xs">
                  <thead>
                    <tr className="border-b border-slate-200 text-slate-500 dark:border-slate-800 dark:text-slate-400">
                      <th className="w-10 px-4 py-2.5 text-center">选</th>
                      <th className="px-3 py-2.5 font-medium">类型与动作</th>
                      <th className="px-3 py-2.5 font-medium">当前路径 → 矫正目标</th>
                      <th className="px-3 py-2.5 font-medium">核验依据</th>
                      <th className="px-4 py-2.5 text-right font-medium">操作与状态</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-200 dark:divide-slate-800">
                    {filteredItems.map((item: LibraryRectifyItem) => {
                      const doneState = applyMap[item.id];
                      const isDone = Boolean(doneState?.ok);
                      const isChecked = checkedIds.has(item.id);
                      const meta = KIND_META[item.kind];
                      const canManualPick =
                        !isDone &&
                        (item.canManualPick ||
                          item.kind === 'misclassified_dir' ||
                          item.kind === 'mixed_wrong_video' ||
                          item.kind === 'loose_video_archive' ||
                          item.kind === 'duplicate_dir');
                      return (
                        <tr
                          key={item.id}
                          onClick={() => toggleItem(item.id)}
                          className={`cursor-pointer transition-colors ${
                            isDone
                              ? 'bg-emerald-50/40 dark:bg-emerald-500/5'
                              : isChecked
                                ? 'bg-sky-50/40 hover:bg-sky-50/70 dark:bg-sky-500/5 dark:hover:bg-sky-500/10'
                                : 'hover:bg-slate-50/70 dark:hover:bg-slate-800/40'
                          }`}
                        >
                          <td
                            className="px-4 py-3 text-center"
                            onClick={(e) => e.stopPropagation()}
                          >
                            {isDone ? (
                              <CheckCircle2 className="mx-auto h-4 w-4 text-emerald-600 dark:text-emerald-400" />
                            ) : (
                              <input
                                type="checkbox"
                                checked={isChecked}
                                onChange={() => toggleItem(item.id)}
                                className="h-4 w-4 rounded border-slate-300 text-sky-600 focus:ring-sky-500"
                              />
                            )}
                          </td>
                          <td className="px-3 py-3 whitespace-nowrap">
                            <span
                              className={`inline-block rounded border px-2 py-0.5 text-[11px] font-medium ${meta.badgeClass}`}
                            >
                              {meta.label}
                            </span>
                            <div className="mt-1 font-medium text-slate-800 dark:text-slate-200">
                              {item.actionLabel}
                            </div>
                          </td>
                          <td className="max-w-md px-3 py-3">
                            <div className="font-medium text-slate-900 dark:text-slate-100">
                              {item.title}
                              {typeof item.fileCount === 'number' && item.fileCount > 0 ? (
                                <span className="ml-1.5 font-mono text-[11px] font-normal text-slate-400">
                                  ({item.fileCount} 个视频)
                                </span>
                              ) : null}
                            </div>
                            {item.manualOverride && (
                              <div className="mt-0.5 text-[11px] font-medium text-sky-700 dark:text-sky-300">
                                已手动指定 · {item.manualOverride.title}
                                {item.manualOverride.year ? ` (${item.manualOverride.year})` : ''}
                                {item.manualOverride.tmdbId > 0 && item.manualOverride.tmdbId < 9000000
                                  ? ` · TMDB #${item.manualOverride.tmdbId}`
                                  : ''}
                              </div>
                            )}
                            <div className="mt-1 break-all font-mono text-[11px] text-slate-500 dark:text-slate-400">
                              {item.currentPath}
                            </div>
                            <div className="mt-0.5 flex items-start gap-1 break-all font-mono text-[11px] text-sky-700 dark:text-sky-300">
                              <ArrowRight className="mt-0.5 h-3 w-3 shrink-0" />
                              <span>{item.targetPath}</span>
                            </div>
                          </td>
                          <td className="max-w-xs px-3 py-3 text-slate-600 dark:text-slate-300">
                            {item.reason}
                          </td>
                          <td
                            className="px-4 py-3 text-right whitespace-nowrap"
                            onClick={(e) => e.stopPropagation()}
                          >
                            <div className="inline-flex items-center justify-end gap-2">
                              {canManualPick && (
                                <button
                                  type="button"
                                  disabled={isBusy}
                                  onClick={() => setManualModal({ mode: 'override', item })}
                                  className="inline-flex items-center gap-1 rounded-md border border-sky-200 bg-sky-50 px-2.5 py-1 text-[11px] font-medium text-sky-700 transition-colors hover:bg-sky-100 disabled:opacity-50 whitespace-nowrap dark:border-sky-500/30 dark:bg-sky-500/10 dark:text-sky-300 dark:hover:bg-sky-500/20"
                                >
                                  <SlidersHorizontal className="h-3 w-3" />
                                  手动选片
                                </button>
                              )}
                              {doneState ? (
                                doneState.ok ? (
                                  <span className="inline-flex items-center gap-1 font-medium text-emerald-600 dark:text-emerald-400">
                                    <CheckCircle2 className="h-3.5 w-3.5" />
                                    已矫正
                                  </span>
                                ) : (
                                  <span
                                    className="inline-flex items-center gap-1 font-medium text-rose-600 dark:text-rose-400"
                                    title={doneState.msg}
                                  >
                                    <XCircle className="h-3.5 w-3.5" />
                                    失败
                                  </span>
                                )
                              ) : (
                                <span className="text-slate-400">待核验</span>
                              )}
                            </div>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </>
          ) : (
            <div className="flex flex-col items-center justify-center px-6 py-10 text-center">
              <CheckCircle2 className="h-8 w-8 text-emerald-500" />
              <div className="mt-2 text-sm font-medium text-slate-900 dark:text-slate-100">
                当前扫描范围内目录与文件规整无误
              </div>
              <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
                {scanResult.msg}
              </p>
              <button
                type="button"
                onClick={() => setManualModal({ mode: 'manual_add' })}
                className="mt-3 inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700"
              >
                <Crosshair className="h-3.5 w-3.5 text-sky-600 dark:text-sky-400" />
                仍有识别错误的目录？点此手动指定矫正
              </button>
            </div>
          )}

          {/* Safety Footer */}
          <div className="flex flex-wrap items-start justify-between gap-2 border-t border-slate-200 bg-slate-50/70 px-3.5 py-2.5 text-[11px] text-slate-500 sm:items-center sm:px-4 dark:border-slate-800 dark:bg-slate-950/60 dark:text-slate-400">
            <div className="flex min-w-0 items-start gap-1.5 sm:items-center">
              <ShieldCheck className="mt-0.5 h-3.5 w-3.5 shrink-0 text-emerald-600 sm:mt-0 dark:text-emerald-400" />
              <span>
                扫描完全只读；所有移出/清理操作均移入 115 回收站（可恢复），矫正完成后自动同步 STRM 并刷新 Emby。
              </span>
            </div>
            <div className="flex min-w-0 max-w-full items-start gap-1 font-mono sm:items-center">
              <Trash2 className="mt-0.5 h-3 w-3 shrink-0 sm:mt-0" />
              <span className="break-all">范围：{scanResult.scannedRoots.map((r) => r.path).join(' , ')}</span>
            </div>
          </div>
        </div>
      )}

      {manualModal && (
        <RectifyManualPickModal
          mode={manualModal.mode}
          scope={
            manualModal.mode === 'override'
              ? scanResult?.scope === 'local_strm'
                ? 'local_strm'
                : 'cloud_115'
              : scanMode === 'local_strm' && !isStandalone
                ? 'local_strm'
                : 'cloud_115'
          }
          scanId={scanResult?.scanId}
          targetItem={manualModal.mode === 'override' ? manualModal.item : null}
          onClose={() => setManualModal(null)}
          onToast={onToast}
          onSuccess={({ scanId: nextScanId, item, scanResult: nextScanResult, msg }) => {
            lastHandledScanIdRef.current = nextScanId;
            if (nextScanResult) {
              setScanResult(nextScanResult);
            } else {
              setScanResult((prev) =>
                prev
                  ? {
                      ...prev,
                      items: prev.items.map((x) => (x.id === item.id ? item : x)),
                    }
                  : prev
              );
            }
            setCheckedIds((prev) => {
              const next = new Set(prev);
              next.add(item.id);
              return next;
            });
            setApplyMap((prev) => {
              if (!prev[item.id]) return prev;
              const next = { ...prev };
              delete next[item.id];
              return next;
            });
            setManualModal(null);
            onToast(msg);
          }}
        />
      )}
    </div>
  );
}
