import { useEffect, useMemo, useState } from 'react';
import {
  Check,
  ChevronRight,
  Crosshair,
  Folder,
  FolderOpen,
  FolderPlus,
  HardDrive,
  Loader2,
  Plus,
  RefreshCw,
  ScanSearch,
  X,
  Zap,
} from 'lucide-react';
import { useRectifyTask } from '../hooks/useRectifyTask';
import { apiRequest } from '../lib/api';
import {
  RectifyProgressCard,
  RectifyReceiptCard,
  RectifyResultWorkbench,
} from './RectifyWorkbench';
import type {
  CloudDirItem,
  EmbyServerMode,
  LibraryRectifyTargetRoot,
} from '../types/cloudsub';

interface LibraryRectifyPanelProps {
  serverMode?: EmbyServerMode;
  externalTriggerNonce?: number;
  onToast: (msg: string, tone?: 'info' | 'error') => void;
  onRefresh?: () => Promise<void>;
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

  const controller = useRectifyTask({
    externalTriggerNonce,
    onToast,
    onRefresh,
  });

  const {
    taskState,
    scanning,
    submitting,
    cancelling,
    isBusy,
    nowMs,
    visibleApplyResult,
    receiptDetailsOpen,
    setReceiptDetailsOpen,
    dismissReceipt,
    setManualModal,
    startLibraryScan,
    handleCancelScan,
  } = controller;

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
    await startLibraryScan({
      scope: scanMode === 'local_strm' ? 'local_strm' : 'cloud_115',
      targetRoots: scanMode === 'multi' ? selectedRoots : undefined,
    });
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
              onClick={() => void runScan()}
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
          <div className="mt-4">
            <RectifyProgressCard
              taskState={taskState}
              nowMs={nowMs}
              cancelling={cancelling}
              onCancel={() => void handleCancelScan()}
            />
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
      {visibleApplyResult && (
        <RectifyReceiptCard
          applyResult={visibleApplyResult}
          detailsOpen={receiptDetailsOpen}
          onToggleDetails={() => setReceiptDetailsOpen((v) => !v)}
          onDismiss={dismissReceipt}
        />
      )}

      {/* Scan Summary, Human Verification Workbench & Manual Pick Modal */}
      <RectifyResultWorkbench
        controller={controller}
        manualAddScope={scanMode === 'local_strm' && !isStandalone ? 'local_strm' : 'cloud_115'}
        onToast={onToast}
      />
    </div>
  );
}
