import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { apiRequest } from '../lib/api';
import type {
  LibraryRectifyItem,
  LibraryRectifyKind,
  LibraryRectifyScanResult,
  LibraryRectifyTargetRoot,
  LibraryRectifyTargetShow,
  LibraryRectifyTaskState,
} from '../types/cloudsub';

function normalizeShowTitle(str: string): string {
  return String(str || '')
    .toLowerCase()
    .replace(/[\s\-_:：·•.,!！?？'"“”‘’()（）[\]【】]/g, '');
}

export function matchesRectifyTargetShow(
  taskTarget: LibraryRectifyTargetShow | undefined,
  expected: LibraryRectifyTargetShow | undefined
): boolean {
  if (!expected) return true;
  if (!taskTarget) return false;
  if (expected.tmdbId > 0 && taskTarget.tmdbId > 0) {
    return expected.tmdbId === taskTarget.tmdbId && expected.mediaType === taskTarget.mediaType;
  }
  const a = normalizeShowTitle(taskTarget.title);
  const b = normalizeShowTitle(expected.title);
  return Boolean(a && b && a === b && taskTarget.mediaType === expected.mediaType);
}

export interface UseRectifyTaskOptions {
  /**
   * When set, scopes hydrated results and receipts to this specific show so unrelated
   * full-library or other-show scans do not bleed into a single-show detail modal.
   */
  targetShow?: LibraryRectifyTargetShow;
  externalTriggerNonce?: number;
  onToast: (msg: string, tone?: 'info' | 'error') => void;
  onRefresh?: () => Promise<void>;
}

export type RectifyManualModalState =
  | null
  | { mode: 'override'; item: LibraryRectifyItem }
  | { mode: 'manual_add' };

export function useRectifyTask({
  targetShow,
  externalTriggerNonce = 0,
  onToast,
  onRefresh,
}: UseRectifyTaskOptions) {
  const [taskState, setTaskState] = useState<LibraryRectifyTaskState | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [scanResult, setScanResult] = useState<LibraryRectifyScanResult | null>(null);
  const [scanError, setScanError] = useState<string | null>(null);
  const [checkedIds, setCheckedIds] = useState<Set<string>>(new Set());
  const [kindFilter, setKindFilter] = useState<'all' | LibraryRectifyKind>('all');
  const [kwFilter, setKwFilter] = useState('');
  const [applyMap, setApplyMap] = useState<Record<string, { ok: boolean; msg: string }>>({});
  const [receiptDismissed, setReceiptDismissed] = useState(false);
  const [receiptDetailsOpen, setReceiptDetailsOpen] = useState(false);
  const [manualModal, setManualModal] = useState<RectifyManualModalState>(null);

  const lastHandledScanIdRef = useRef<string>('');
  const lastHandledApplyJobRef = useRef<string>('');
  const prevPhaseRef = useRef<string>('idle');
  const ownedScanIdsRef = useRef<Set<string>>(new Set());
  const ownedJobIdsRef = useRef<Set<string>>(new Set());

  const targetShowKey = targetShow
    ? `${targetShow.mediaType}:${targetShow.tmdbId}:${normalizeShowTitle(targetShow.title)}`
    : '';
  const targetShowRef = useRef<LibraryRectifyTargetShow | undefined>(targetShow);
  targetShowRef.current = targetShow;

  const isTaskRelevant = useCallback((task: LibraryRectifyTaskState): boolean => {
    const expected = targetShowRef.current;
    if (!expected) return true;
    if (matchesRectifyTargetShow(task.targetShow, expected)) return true;
    if (task.scanResult?.targetShow && matchesRectifyTargetShow(task.scanResult.targetShow, expected)) {
      return true;
    }
    if (task.scanResult?.scanId && ownedScanIdsRef.current.has(task.scanResult.scanId)) return true;
    if (task.jobId && ownedJobIdsRef.current.has(task.jobId)) return true;
    return false;
  }, []);

  const scanning = taskState?.phase === 'scanning';
  const applying = taskState?.phase === 'applying';
  const isBusy = scanning || applying || submitting;
  const relevantTask = taskState ? isTaskRelevant(taskState) : false;
  const foreignTaskRunning = Boolean(
    targetShow && taskState && (scanning || applying) && !relevantTask
  );

  const hydrateFromTask = useCallback(
    (task: LibraryRectifyTaskState, notifyCompletion: boolean) => {
      const prevPhase = prevPhaseRef.current;
      prevPhaseRef.current = task.phase;
      setTaskState(task);

      const relevant = isTaskRelevant(task);
      if (!relevant) {
        return;
      }

      if (task.scanResult && task.scanResult.scanId !== lastHandledScanIdRef.current) {
        lastHandledScanIdRef.current = task.scanResult.scanId;
        ownedScanIdsRef.current.add(task.scanResult.scanId);
        setScanResult(task.scanResult);
        setScanError(null);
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
        setScanError(task.errorMsg);
        onToast(task.errorMsg, 'error');
      }
    },
    [isTaskRelevant, onRefresh, onToast]
  );

  // Hydrate live task or last scan result on mount / target change / external trigger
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
  }, [hydrateFromTask, externalTriggerNonce, targetShowKey]);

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

  const startLibraryScan = useCallback(
    async (opts: { scope: 'cloud_115' | 'local_strm'; targetRoots?: LibraryRectifyTargetRoot[] }) => {
      setSubmitting(true);
      setCancelling(false);
      setScanError(null);
      try {
        const payload =
          opts.scope === 'local_strm'
            ? { scope: 'local_strm' }
            : opts.targetRoots && opts.targetRoots.length > 0
              ? { scope: 'cloud_115', targetRoots: opts.targetRoots }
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
          if (res.task.jobId) ownedJobIdsRef.current.add(res.task.jobId);
          setTaskState(res.task);
        }
        onToast(res.msg);
      } catch (err) {
        const msg = (err as Error).message;
        setScanError(msg);
        onToast(msg, 'error');
      } finally {
        setSubmitting(false);
      }
    },
    [onToast]
  );

  const startShowScan = useCallback(
    async (overrideTarget?: LibraryRectifyTargetShow) => {
      const target = overrideTarget || targetShowRef.current;
      if (!target) return false;
      setSubmitting(true);
      setCancelling(false);
      setScanError(null);
      try {
        const res = await apiRequest<{
          ok: boolean;
          started?: boolean;
          msg: string;
          task?: LibraryRectifyTaskState;
        }>('/api/library/rectify/scan-show', {
          method: 'POST',
          body: JSON.stringify({
            tmdbId: target.tmdbId,
            mediaType: target.mediaType,
            title: target.title,
            year: target.year || '',
          }),
        });
        setNowMs(Date.now());
        if (res.task) {
          prevPhaseRef.current = res.task.phase;
          if (res.started && res.task.jobId) {
            ownedJobIdsRef.current.add(res.task.jobId);
            setScanResult(null);
            setApplyMap({});
            setCheckedIds(new Set());
            setReceiptDismissed(true);
          }
          setTaskState(res.task);
        }
        onToast(res.msg || `已启动《${target.title}》单剧纠错扫描`);
        return Boolean(res.ok);
      } catch (err) {
        const msg = (err as Error).message || '单剧纠错扫描启动失败';
        setScanError(msg);
        onToast(msg, 'error');
        return false;
      } finally {
        setSubmitting(false);
      }
    },
    [onToast]
  );

  const handleCancelScan = useCallback(async () => {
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
  }, [onToast]);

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

  const toggleItem = useCallback(
    (id: string) => {
      if (applyMap[id]?.ok) return;
      setCheckedIds((prev) => {
        const next = new Set(prev);
        if (next.has(id)) next.delete(id);
        else next.add(id);
        return next;
      });
    },
    [applyMap]
  );

  const selectAllFiltered = useCallback(() => {
    setCheckedIds((prev) => {
      const next = new Set(prev);
      for (const item of filteredItems) {
        if (!applyMap[item.id]?.ok) next.add(item.id);
      }
      return next;
    });
  }, [filteredItems, applyMap]);

  const clearFilteredSelection = useCallback(() => {
    setCheckedIds((prev) => {
      const next = new Set(prev);
      for (const item of filteredItems) {
        next.delete(item.id);
      }
      return next;
    });
  }, [filteredItems]);

  const runApply = useCallback(async () => {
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
        if (res.task.jobId) ownedJobIdsRef.current.add(res.task.jobId);
        setTaskState(res.task);
      }
      onToast(res.msg);
    } catch (err) {
      onToast((err as Error).message, 'error');
    } finally {
      setSubmitting(false);
    }
  }, [scanResult?.scanId, pendingCheckedIds, onToast]);

  const handleManualPickSuccess = useCallback(
    ({
      scanId: nextScanId,
      item,
      scanResult: nextScanResult,
      msg,
    }: {
      scanId: string;
      item: LibraryRectifyItem;
      scanResult?: LibraryRectifyScanResult;
      msg: string;
    }) => {
      lastHandledScanIdRef.current = nextScanId;
      ownedScanIdsRef.current.add(nextScanId);
      setScanError(null);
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
    },
    [onToast]
  );

  const visibleApplyResult =
    relevantTask && taskState?.applyResult && !applying && !receiptDismissed
      ? taskState.applyResult
      : null;

  return {
    taskState,
    relevantTask,
    foreignTaskRunning,
    scanning,
    applying,
    submitting,
    cancelling,
    isBusy,
    nowMs,
    scanResult,
    scanError,
    checkedIds,
    pendingCheckedIds,
    kindFilter,
    setKindFilter,
    kwFilter,
    setKwFilter,
    kindCounts,
    filteredItems,
    applyMap,
    visibleApplyResult,
    receiptDetailsOpen,
    setReceiptDetailsOpen,
    dismissReceipt: () => setReceiptDismissed(true),
    manualModal,
    setManualModal,
    startLibraryScan,
    startShowScan,
    handleCancelScan,
    toggleItem,
    selectAllFiltered,
    clearFilteredSelection,
    runApply,
    handleManualPickSuccess,
  };
}

export type RectifyTaskController = ReturnType<typeof useRectifyTask>;
