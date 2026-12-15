import { useEffect, useRef } from 'react';
import {
  Activity,
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  ChevronUp,
  Clock,
  Crosshair,
  HardDrive,
  Loader2,
  Play,
  RefreshCw,
  ScanSearch,
  Search,
  ShieldCheck,
  SlidersHorizontal,
  Square,
  Trash2,
  X,
  XCircle,
} from 'lucide-react';
import { useRectifyTask, type RectifyTaskController } from '../hooks/useRectifyTask';
import { RectifyManualPickModal } from './RectifyManualPickModal';
import type {
  EmbyServerMode,
  LibraryRectifyApplyResult,
  LibraryRectifyItem,
  LibraryRectifyKind,
  LibraryRectifyTargetShow,
  LibraryRectifyTaskState,
} from '../types/cloudsub';

export const RECTIFY_KIND_META: Record<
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

function canItemManualPick(item: LibraryRectifyItem, isDone: boolean): boolean {
  return (
    !isDone &&
    (Boolean(item.canManualPick) ||
      item.kind === 'misclassified_dir' ||
      item.kind === 'mixed_wrong_video' ||
      item.kind === 'loose_video_archive' ||
      item.kind === 'duplicate_dir')
  );
}

interface RectifyProgressCardProps {
  taskState: LibraryRectifyTaskState;
  nowMs: number;
  cancelling: boolean;
  onCancel: () => void;
  foreignNotice?: string;
  compact?: boolean;
}

export function RectifyProgressCard({
  taskState,
  nowMs,
  cancelling,
  onCancel,
  foreignNotice,
  compact = false,
}: RectifyProgressCardProps) {
  if (taskState.phase !== 'scanning' && taskState.phase !== 'applying') return null;

  return (
    <div
      className={`rounded-xl border border-sky-200 bg-sky-50/60 dark:border-sky-500/30 dark:bg-sky-950/25 ${
        compact ? 'p-3' : 'p-4'
      }`}
    >
      {foreignNotice && (
        <div className="mb-2.5 flex items-center gap-1.5 rounded-md border border-amber-200 bg-amber-50 px-2.5 py-1.5 text-[11px] font-medium text-amber-800 dark:border-amber-500/30 dark:bg-amber-500/10 dark:text-amber-200">
          <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
          <span>{foreignNotice}</span>
        </div>
      )}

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
              onClick={onCancel}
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
  );
}

interface RectifyReceiptCardProps {
  applyResult: LibraryRectifyApplyResult;
  detailsOpen: boolean;
  onToggleDetails: () => void;
  onDismiss: () => void;
}

export function RectifyReceiptCard({
  applyResult,
  detailsOpen,
  onToggleDetails,
  onDismiss,
}: RectifyReceiptCardProps) {
  return (
    <div
      className={`rounded-xl border p-4 text-xs ${
        applyResult.failed > 0 && applyResult.succeeded === 0
          ? 'border-rose-200 bg-rose-50/70 dark:border-rose-500/30 dark:bg-rose-500/10'
          : applyResult.failed > 0
            ? 'border-amber-200 bg-amber-50/70 dark:border-amber-500/30 dark:bg-amber-500/10'
            : 'border-emerald-200 bg-emerald-50/70 dark:border-emerald-500/30 dark:bg-emerald-500/10'
      }`}
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 space-y-1">
          <div className="flex flex-wrap items-center gap-2 font-semibold text-slate-900 dark:text-slate-100">
            {applyResult.failed > 0 && applyResult.succeeded === 0 ? (
              <XCircle className="h-4 w-4 shrink-0 text-rose-600 dark:text-rose-400" />
            ) : (
              <CheckCircle2 className="h-4 w-4 shrink-0 text-emerald-600 dark:text-emerald-400" />
            )}
            <span>矫正执行回执</span>
            <span className="font-mono text-[11px] font-medium tabular-nums text-emerald-700 dark:text-emerald-300">
              成功 {applyResult.succeeded}
            </span>
            {applyResult.failed > 0 && (
              <span className="font-mono text-[11px] font-medium tabular-nums text-rose-600 dark:text-rose-400">
                失败 {applyResult.failed}
              </span>
            )}
            {applyResult.embyRefreshed && (
              <span className="rounded border border-sky-200 bg-sky-50 px-1.5 py-0.5 text-[11px] font-medium text-sky-700 dark:border-sky-500/30 dark:bg-sky-500/10 dark:text-sky-300">
                Emby 已触发刷新
              </span>
            )}
          </div>
          <p className="text-slate-700 dark:text-slate-200">{applyResult.msg}</p>
          {applyResult.strmSyncStats && (
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1 pt-1 font-mono text-[11px] text-slate-600 dark:text-slate-300">
              <span className="inline-flex items-center gap-1 font-sans font-medium text-slate-700 dark:text-slate-200">
                <HardDrive className="h-3.5 w-3.5 text-sky-600 dark:text-sky-400" />
                本地 STRM 联动：
              </span>
              <span>迁移 {applyResult.strmSyncStats.moved}</span>
              <span>重建/更新 {applyResult.strmSyncStats.createdOrUpdated}</span>
              <span>清理删除 {applyResult.strmSyncStats.removed}</span>
            </div>
          )}
        </div>
        <div className="flex items-center gap-2 shrink-0">
          {applyResult.results.length > 0 && (
            <button
              type="button"
              onClick={onToggleDetails}
              className="rounded-md border border-slate-200 bg-white px-2.5 py-1 text-[11px] font-medium text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800"
            >
              {detailsOpen ? '收起明细' : `查看明细 (${applyResult.results.length})`}
            </button>
          )}
          <button
            type="button"
            onClick={onDismiss}
            aria-label="关闭执行回执"
            className="rounded-md p-1 text-slate-400 hover:bg-white/70 hover:text-slate-700 dark:hover:bg-slate-800 dark:hover:text-slate-200"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>

      {detailsOpen && applyResult.results.length > 0 && (
        <div className="mt-3 max-h-48 divide-y divide-slate-200/70 overflow-y-auto rounded-lg border border-slate-200/80 bg-white/90 dark:divide-slate-800 dark:border-slate-700/80 dark:bg-slate-900/80">
          {applyResult.results.map((r) => (
            <div key={r.id} className="flex items-start justify-between gap-3 px-3 py-1.5 text-[11px]">
              <span className={r.ok ? 'text-emerald-700 dark:text-emerald-300' : 'text-rose-600 dark:text-rose-400'}>
                {r.ok ? '✓' : '✕'} {r.msg}
              </span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

interface RectifyResultWorkbenchProps {
  controller: RectifyTaskController;
  manualAddScope: 'cloud_115' | 'local_strm';
  compact?: boolean;
  maxListHeightClass?: string;
  onToast: (msg: string, tone?: 'info' | 'error') => void;
}

export function RectifyResultWorkbench({
  controller,
  manualAddScope,
  compact = false,
  maxListHeightClass,
  onToast,
}: RectifyResultWorkbenchProps) {
  const {
    scanResult,
    isBusy,
    applying,
    checkedIds,
    pendingCheckedIds,
    kindFilter,
    setKindFilter,
    kwFilter,
    setKwFilter,
    kindCounts,
    filteredItems,
    applyMap,
    manualModal,
    setManualModal,
    toggleItem,
    selectAllFiltered,
    clearFilteredSelection,
    runApply,
    handleManualPickSuccess,
  } = controller;

  const renderCardRow = (item: LibraryRectifyItem) => {
    const doneState = applyMap[item.id];
    const isDone = Boolean(doneState?.ok);
    const isChecked = checkedIds.has(item.id);
    const meta = RECTIFY_KIND_META[item.kind];
    const canManualPick = canItemManualPick(item, isDone);

    return (
      <div
        key={item.id}
        onClick={() => toggleItem(item.id)}
        className={`cursor-pointer text-xs transition-colors ${maxListHeightClass ? 'p-2.5' : 'p-3.5'} ${
          isDone
            ? 'bg-emerald-50/40 dark:bg-emerald-500/5'
            : isChecked
              ? 'bg-sky-50/40 dark:bg-sky-500/5'
              : 'bg-white hover:bg-slate-50/60 dark:bg-slate-900 dark:hover:bg-slate-800/40'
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
  };

  return (
    <>
      {scanResult && (
        <div className="overflow-hidden rounded-xl border border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-900">
          {/* Metrics Strip */}
          <div className="grid grid-cols-2 divide-y divide-slate-200 border-b border-slate-200 sm:grid-cols-4 sm:divide-x sm:divide-y-0 dark:divide-slate-800 dark:border-slate-800">
            <div className={maxListHeightClass ? 'px-3 py-2' : 'px-4 py-3'}>
              <div className="text-[11px] text-slate-500 dark:text-slate-400">已扫描目录</div>
              <div
                className={`mt-0.5 font-mono font-semibold tabular-nums text-slate-900 dark:text-slate-100 ${
                  maxListHeightClass ? 'text-sm' : 'text-base'
                }`}
              >
                {scanResult.scannedDirs}
              </div>
            </div>
            <div className={maxListHeightClass ? 'px-3 py-2' : 'px-4 py-3'}>
              <div className="text-[11px] text-slate-500 dark:text-slate-400">识别作品 / 视频</div>
              <div
                className={`mt-0.5 font-mono font-semibold tabular-nums text-slate-900 dark:text-slate-100 ${
                  maxListHeightClass ? 'text-sm' : 'text-base'
                }`}
              >
                {scanResult.scannedShows} 部 · {scanResult.scannedVideos} 集
              </div>
            </div>
            <div className={maxListHeightClass ? 'px-3 py-2' : 'px-4 py-3'}>
              <div className="text-[11px] text-slate-500 dark:text-slate-400">检出待核验项</div>
              <div
                className={`mt-0.5 font-mono font-semibold tabular-nums ${
                  maxListHeightClass ? 'text-sm' : 'text-base'
                } ${
                  scanResult.items.length > 0
                    ? 'text-amber-600 dark:text-amber-400'
                    : 'text-emerald-600 dark:text-emerald-400'
                }`}
              >
                {scanResult.items.length} 项
              </div>
            </div>
            <div className={maxListHeightClass ? 'px-3 py-2' : 'px-4 py-3'}>
              <div className="text-[11px] text-slate-500 dark:text-slate-400">本次待执行</div>
              <div
                className={`mt-0.5 font-mono font-semibold tabular-nums text-sky-600 dark:text-sky-400 ${
                  maxListHeightClass ? 'text-sm' : 'text-base'
                }`}
              >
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
              <div
                className={`flex flex-col gap-2.5 border-b border-slate-200 lg:flex-row lg:items-center lg:justify-between dark:border-slate-800 ${
                  maxListHeightClass ? 'px-3 py-2' : 'px-4 py-3'
                }`}
              >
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
                    onClick={() => void runApply()}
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

              {/* Stacked Cards (always in compact modal/inline mode; mobile only in full-page mode) */}
              <div
                className={`divide-y divide-slate-200 dark:divide-slate-800 ${
                  compact ? (maxListHeightClass ? `${maxListHeightClass} overflow-y-auto` : '') : 'md:hidden'
                }`}
              >
                {filteredItems.map(renderCardRow)}
              </div>

              {/* Desktop Issues Table (full-page mode only) */}
              {!compact && (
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
                        const meta = RECTIFY_KIND_META[item.kind];
                        const canManualPick = canItemManualPick(item, isDone);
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
              )}
            </>
          ) : (
            <div
              className={`flex flex-col items-center justify-center text-center ${
                maxListHeightClass ? 'px-4 py-6' : 'px-6 py-10'
              }`}
            >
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
              : manualAddScope
          }
          scanId={scanResult?.scanId}
          targetItem={manualModal.mode === 'override' ? manualModal.item : null}
          onClose={() => setManualModal(null)}
          onToast={onToast}
          onSuccess={handleManualPickSuccess}
        />
      )}
    </>
  );
}

export interface ShowRectifySectionProps {
  target: LibraryRectifyTargetShow;
  serverMode?: EmbyServerMode;
  autoScanNonce?: number;
  inline?: boolean;
  onClose?: () => void;
  onRefresh?: () => Promise<void>;
  onToast: (msg: string, tone?: 'info' | 'error') => void;
}

export function ShowRectifySection({
  target,
  serverMode = 'proxy',
  autoScanNonce = 0,
  inline = false,
  onClose,
  onRefresh,
  onToast,
}: ShowRectifySectionProps) {
  const controller = useRectifyTask({
    targetShow: target,
    onToast,
    onRefresh,
  });

  const {
    taskState,
    foreignTaskRunning,
    scanning,
    applying,
    submitting,
    cancelling,
    isBusy,
    nowMs,
    scanResult,
    scanError,
    visibleApplyResult,
    receiptDetailsOpen,
    setReceiptDetailsOpen,
    dismissReceipt,
    setManualModal,
    startShowScan,
    handleCancelScan,
  } = controller;

  const lastAutoScanNonceRef = useRef(0);
  useEffect(() => {
    if (autoScanNonce > 0 && autoScanNonce !== lastAutoScanNonceRef.current) {
      lastAutoScanNonceRef.current = autoScanNonce;
      void startShowScan(target);
    }
  }, [autoScanNonce, startShowScan, target]);

  const manualAddScope: 'cloud_115' | 'local_strm' =
    serverMode === 'pure_standalone'
      ? 'cloud_115'
      : scanResult?.scope === 'local_strm'
        ? 'local_strm'
        : 'cloud_115';

  const foreignNotice = foreignTaskRunning && taskState
    ? `当前正在执行其他纠错任务（${
        taskState.targetShow?.title
          ? `《${taskState.targetShow.title}》`
          : taskState.mode === 'local_strm'
            ? '本地 STRM 核验'
            : '媒体库全量/多路径扫描'
      }），可等待完成或先停止后再扫描本剧。`
    : undefined;

  return (
    <div className={inline ? 'space-y-2.5' : 'mt-4 space-y-3.5'}>
      {/* Compact Single-Show Rectify Toolbar */}
      <div
        className={`flex flex-col gap-2.5 border border-slate-200 sm:flex-row sm:items-center sm:justify-between dark:border-slate-800 ${
          inline
            ? 'rounded-lg bg-white px-3 py-2.5 dark:bg-slate-900'
            : 'rounded-xl bg-slate-50/70 p-3.5 dark:bg-slate-950/60'
        }`}
      >
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2 text-xs font-semibold text-slate-900 dark:text-slate-100">
            <ScanSearch className="h-3.5 w-3.5 text-amber-600 dark:text-amber-400" />
            <span>单剧纠错核验 · 《{target.title}》</span>
            {scanResult?.scope && (
              <span className="rounded border border-slate-200 bg-white px-1.5 py-0.5 text-[10px] font-medium text-slate-600 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-300">
                {scanResult.scope === 'local_strm' ? '本地 STRM' : '115 云端'}
              </span>
            )}
          </div>
          <p className="mt-0.5 text-[11px] text-slate-500 dark:text-slate-400">
            自动定位该作品目录，检查分类错位、季错位、错剧混放、重复集与空目录；结果直接在此{inline ? '行内' : '弹窗内'}勾选执行。
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2 shrink-0">
          <button
            type="button"
            disabled={isBusy}
            onClick={() => setManualModal({ mode: 'manual_add' })}
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-700 transition-colors hover:bg-slate-50 disabled:opacity-50 whitespace-nowrap dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700"
          >
            <Crosshair className="h-3.5 w-3.5 text-sky-600 dark:text-sky-400" />
            手动指定目录
          </button>
          <button
            type="button"
            disabled={isBusy}
            onClick={() => void startShowScan(target)}
            className="inline-flex items-center gap-1.5 rounded-lg bg-slate-900 px-3 py-1.5 text-xs font-medium text-white transition-colors hover:bg-slate-800 disabled:opacity-50 whitespace-nowrap dark:bg-sky-600 dark:hover:bg-sky-500"
          >
            {scanning || submitting ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : scanResult ? (
              <RefreshCw className="h-3.5 w-3.5" />
            ) : (
              <ScanSearch className="h-3.5 w-3.5" />
            )}
            {scanning
              ? '正在扫描…'
              : submitting
                ? '正在定位目录…'
                : scanResult
                  ? '重新扫描本剧'
                  : '开始单剧扫描'}
          </button>
          {onClose && (
            <button
              type="button"
              onClick={onClose}
              className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-600 transition-colors hover:bg-slate-50 hover:text-slate-900 whitespace-nowrap dark:border-slate-700 dark:bg-slate-800 dark:text-slate-300 dark:hover:bg-slate-700"
              title="收起内联纠错面板"
            >
              <ChevronUp className="h-3.5 w-3.5" />
              收起
            </button>
          )}
        </div>
      </div>

      {/* Live Scan / Apply Progress */}
      {taskState && (taskState.phase === 'scanning' || taskState.phase === 'applying') && (
        <RectifyProgressCard
          taskState={taskState}
          nowMs={nowMs}
          cancelling={cancelling}
          onCancel={() => void handleCancelScan()}
          foreignNotice={foreignNotice}
          compact={inline}
        />
      )}

      {/* Inline Scan Error Banner */}
      {scanError && !scanning && !applying && (
        <div className="flex flex-col gap-2.5 rounded-xl border border-rose-200 bg-rose-50/70 p-3.5 text-xs text-rose-800 sm:flex-row sm:items-center sm:justify-between dark:border-rose-500/30 dark:bg-rose-500/10 dark:text-rose-200">
          <div className="flex items-start gap-2 min-w-0">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-rose-600 dark:text-rose-400" />
            <span className="break-words">{scanError}</span>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              disabled={isBusy}
              onClick={() => setManualModal({ mode: 'manual_add' })}
              className="rounded-md border border-rose-200 bg-white px-2.5 py-1 text-[11px] font-medium text-rose-700 hover:bg-rose-50 disabled:opacity-50 whitespace-nowrap dark:border-rose-500/30 dark:bg-slate-900 dark:text-rose-300"
            >
              手动选目录
            </button>
            <button
              type="button"
              disabled={isBusy}
              onClick={() => void startShowScan(target)}
              className="rounded-md bg-rose-600 px-2.5 py-1 text-[11px] font-medium text-white hover:bg-rose-500 disabled:opacity-50 whitespace-nowrap"
            >
              重试扫描
            </button>
          </div>
        </div>
      )}

      {/* Execution Receipt */}
      {visibleApplyResult && (
        <RectifyReceiptCard
          applyResult={visibleApplyResult}
          detailsOpen={receiptDetailsOpen}
          onToggleDetails={() => setReceiptDetailsOpen((v) => !v)}
          onDismiss={dismissReceipt}
        />
      )}

      {/* Compact Results Workbench + Manual Pick Modal */}
      <RectifyResultWorkbench
        controller={controller}
        manualAddScope={manualAddScope}
        compact
        maxListHeightClass={inline ? 'max-h-72' : undefined}
        onToast={onToast}
      />

      {/* Idle Prompt when no scan has run yet for this show */}
      {!scanResult && !scanning && !applying && !scanError && (
        <div
          className={`flex flex-col items-center justify-center rounded-xl border border-dashed border-slate-300 bg-slate-50/40 text-center dark:border-slate-700 dark:bg-slate-950/40 ${
            inline ? 'px-4 py-5' : 'px-6 py-8'
          }`}
        >
          <ScanSearch className={inline ? 'h-6 w-6 text-amber-500' : 'h-7 w-7 text-amber-500'} />
          <div className="mt-2 text-sm font-medium text-slate-900 dark:text-slate-100">
            尚未对《{target.title}》执行单剧纠错扫描
          </div>
          <p className="mt-1 max-w-md text-xs text-slate-500 dark:text-slate-400">
            点击下方按钮将自动定位该剧目录并只读扫描异常条目，无需离开当前{inline ? '列表' : '详情弹窗'}即可核验并执行矫正。
          </p>
          <button
            type="button"
            disabled={isBusy}
            onClick={() => void startShowScan(target)}
            className="mt-3 inline-flex items-center gap-1.5 rounded-lg bg-slate-900 px-4 py-2 text-xs font-medium text-white transition-colors hover:bg-slate-800 disabled:opacity-50 dark:bg-sky-600 dark:hover:bg-sky-500"
          >
            <ScanSearch className="h-3.5 w-3.5" />
            开始单剧纠错扫描
          </button>
        </div>
      )}
    </div>
  );
}
