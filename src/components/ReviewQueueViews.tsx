import { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Copy,
  Download,
  ExternalLink,
  FolderSearch,
  HelpCircle,
  History,
  Layers,
  Loader2,
  Plus,
  RefreshCw,
  RotateCcw,
  ShieldCheck,
  Trash2,
  X,
  XCircle,
} from 'lucide-react';
import { apiRequest, formatRelative, isSafeHttpHref } from '../lib/api';
import { copyTextToClipboard } from '../lib/clipboard';
import {
  countPendingItemsBySource,
  countSuspectItemsBySource,
  filterPendingItemsBySource,
  filterSuspectItemsBySource,
  isMagnetLikeUrl,
  resolvePendingItemSource,
  resolveSuspectItemSources,
  resolveSuspectSampleSource,
  type ReviewSourceCounts,
} from '../lib/reviewSource';
import type {
  PendingItem,
  ReviewSourceFilter,
  SuspectCandidateSample,
  SuspectItem,
} from '../types/cloudsub';
import { PosterArtwork } from './PosterArtwork';

interface PendingViewProps {
  items: PendingItem[];
  history?: PendingItem[];
  sourceFilter?: ReviewSourceFilter;
  onSourceFilterChange?: (next: ReviewSourceFilter) => void;
  onRefresh: () => Promise<void>;
  onToast: (msg: string, tone?: 'info' | 'error') => void;
}

interface SourceFilterBarProps {
  value: ReviewSourceFilter;
  counts: ReviewSourceCounts;
  onChange: (next: ReviewSourceFilter) => void;
  className?: string;
}

function SourceFilterBar({ value, counts, onChange, className = '' }: SourceFilterBarProps) {
  const options: Array<{ key: ReviewSourceFilter; label: string; count: number; activeCls: string }> = [
    { key: 'all', label: '全部', count: counts.all, activeCls: 'bg-white text-slate-900 shadow-xs dark:bg-slate-900 dark:text-slate-50' },
    { key: 'pansou', label: 'PanSou', count: counts.pansou, activeCls: 'bg-sky-600 text-white shadow-xs' },
    { key: 'mikan', label: 'Mikan', count: counts.mikan, activeCls: 'bg-violet-600 text-white shadow-xs' },
  ];
  return (
    <div className={`flex flex-wrap items-center gap-2 ${className}`}>
      <span className="text-[11px] font-medium text-slate-500 dark:text-slate-400">来源</span>
      <div className="inline-flex flex-wrap items-center gap-1 rounded-lg bg-slate-100 p-1 dark:bg-slate-800">
        {options.map((opt) => (
          <button
            key={opt.key}
            type="button"
            onClick={() => onChange(opt.key)}
            className={`inline-flex items-center gap-1 rounded-md px-2.5 py-1 text-[11px] font-medium transition-colors whitespace-nowrap ${
              value === opt.key
                ? opt.activeCls
                : 'text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-100'
            }`}
          >
            {opt.label}
            <span className="font-mono tabular-nums text-[10px] opacity-80">{opt.count}</span>
          </button>
        ))}
      </div>
    </div>
  );
}

function formatBytesShort(bytes: number): string {
  const n = Number(bytes || 0);
  if (!Number.isFinite(n) || n <= 0) return '-';
  if (n >= 1024 ** 3) return `${(n / 1024 ** 3).toFixed(2)} GB`;
  if (n >= 1024 ** 2) return `${(n / 1024 ** 2).toFixed(1)} MB`;
  if (n >= 1024) return `${(n / 1024).toFixed(0)} KB`;
  return `${n} B`;
}

export function PendingView({
  items,
  history = [],
  sourceFilter,
  onSourceFilterChange,
  onRefresh,
  onToast,
}: PendingViewProps) {
  const [localSourceFilter, setLocalSourceFilter] = useState<ReviewSourceFilter>('all');
  const activeSourceFilter = sourceFilter ?? localSourceFilter;
  const setActiveSourceFilter = (next: ReviewSourceFilter) => {
    if (sourceFilter === undefined) setLocalSourceFilter(next);
    onSourceFilterChange?.(next);
  };
  const [localItems, setLocalItems] = useState<PendingItem[]>(items);
  const [localHistory, setLocalHistory] = useState<PendingItem[]>(history);
  const [activeTab, setActiveTab] = useState<'wait' | 'history'>('wait');
  const [historyFilter, setHistoryFilter] = useState<'all' | 'ai_reject' | 'ai_approve' | 'split' | 'user' | 'dead'>('all');
  const [dismissedIds, setDismissedIds] = useState<Set<number>>(new Set());
  const [expandedFileIds, setExpandedFileIds] = useState<Set<number>>(new Set());
  const [processingMap, setProcessingMap] = useState<Record<number, { action: string; label: string }>>({});
  const [inspectingId, setInspectingId] = useState<number | null>(null);
  const [splittingId, setSplittingId] = useState<number | null>(null);
  const [restoringId, setRestoringId] = useState<number | null>(null);
  const [checkingAll, setCheckingAll] = useState(false);
  const [checkingId, setCheckingId] = useState<number | null>(null);
  const [pruningDead, setPruningDead] = useState(false);

  // Sync incoming server items while preserving optimistic dismissals until server confirms
  useEffect(() => {
    setLocalItems(items);
    const serverIds = new Set(items.map((x) => x.id));
    setDismissedIds((prev) => {
      if (prev.size === 0) return prev;
      const next = new Set<number>();
      for (const id of prev) {
        if (serverIds.has(id)) next.add(id);
      }
      return next.size === prev.size ? prev : next;
    });
  }, [items]);

  useEffect(() => {
    setLocalHistory(history);
  }, [history]);

  const visibleItems = useMemo(
    () => localItems.filter((item) => !dismissedIds.has(item.id)),
    [localItems, dismissedIds]
  );

  const waitSourceCounts = useMemo(() => countPendingItemsBySource(visibleItems), [visibleItems]);
  const historySourceCounts = useMemo(() => countPendingItemsBySource(localHistory), [localHistory]);

  const filteredWaitItems = useMemo(
    () => filterPendingItemsBySource(visibleItems, activeSourceFilter),
    [visibleItems, activeSourceFilter]
  );

  const sourceFilteredHistory = useMemo(
    () => filterPendingItemsBySource(localHistory, activeSourceFilter),
    [localHistory, activeSourceFilter]
  );

  const filteredHistory = useMemo(() => {
    return sourceFilteredHistory.filter((it) => {
      if (historyFilter === 'all') return true;
      if (historyFilter === 'ai_reject') return it.reviewed_by === 'ai' && (it.ai_decision === 'reject' || it.state === 'ignored');
      if (historyFilter === 'ai_approve') return it.reviewed_by === 'ai' && it.ai_decision === 'approve';
      if (historyFilter === 'split') return it.ai_decision === 'split_bundle' || /拆分为/.test(it.ai_verdict || '');
      if (historyFilter === 'user') return it.reviewed_by === 'user' || (!it.reviewed_by && it.state !== 'wait');
      if (historyFilter === 'dead') return it.reviewed_by === 'dead_link' || it.link_status === 'dead';
      return true;
    });
  }, [sourceFilteredHistory, historyFilter]);

  const stats = useMemo(() => {
    let alive = 0;
    let dead = 0;
    let unknown = 0;
    for (const it of filteredWaitItems) {
      if (it.link_status === 'ok') alive += 1;
      else if (it.link_status === 'dead') dead += 1;
      else unknown += 1;
    }
    return { total: filteredWaitItems.length, alive, dead, unknown };
  }, [filteredWaitItems]);

  const copyText = async (text: string, label = '分享链接') => {
    const res = await copyTextToClipboard(text);
    if (res.ok) {
      onToast(`已复制${label}`);
    } else {
      onToast('复制失败，请手动选中复制', 'error');
    }
  };

  const handleCheckAll = async (autoPruneDead = true) => {
    setCheckingAll(true);
    try {
      const res = await apiRequest<{
        ok: boolean;
        pruned?: number;
        items: PendingItem[];
        history?: PendingItem[];
        msg: string;
      }>('/api/pending/check', {
        method: 'POST',
        body: JSON.stringify({ force: true, autoPruneDead }),
      });
      if (Array.isArray(res.items)) {
        setLocalItems(res.items);
      }
      if (Array.isArray(res.history)) {
        setLocalHistory(res.history);
      }
      onToast(res.msg || '批量验活完成');
      void onRefresh();
    } catch (err) {
      onToast((err as Error).message, 'error');
    } finally {
      setCheckingAll(false);
    }
  };

  const handleCheckSingle = async (id: number) => {
    setCheckingId(id);
    try {
      const res = await apiRequest<{
        ok: boolean;
        pruned?: number;
        items: PendingItem[];
        history?: PendingItem[];
        msg: string;
      }>('/api/pending/check', {
        method: 'POST',
        body: JSON.stringify({ id, force: true, autoPruneDead: true }),
      });
      if (Array.isArray(res.items)) {
        setLocalItems(res.items);
      }
      if (Array.isArray(res.history)) {
        setLocalHistory(res.history);
      }
      const updated = (res.items || []).find((x) => x.id === id);
      if (updated) {
        onToast(
          updated.link_status === 'dead'
            ? `验活结果：链接已失效（${updated.link_check_msg || '已取消/过期'}）`
            : `验活结果：${updated.link_check_msg || '链接状态已更新'}`,
          updated.link_status === 'dead' ? 'error' : 'info'
        );
      } else if ((res.pruned || 0) > 0) {
        setDismissedIds((prev) => new Set(prev).add(id));
        onToast('验活结果：该分享链接已失效，已自动从待确认队列剔除', 'error');
        void onRefresh();
      } else {
        onToast(res.msg);
      }
    } catch (err) {
      onToast((err as Error).message, 'error');
    } finally {
      setCheckingId(null);
    }
  };

  const handlePruneDead = async () => {
    setPruningDead(true);
    // Optimistically hide known dead items right away
    const deadIds = visibleItems.filter((x) => x.link_status === 'dead').map((x) => x.id);
    if (deadIds.length > 0) {
      setDismissedIds((prev) => {
        const next = new Set(prev);
        for (const id of deadIds) next.add(id);
        return next;
      });
    }
    try {
      const res = await apiRequest<{
        ok: boolean;
        pruned: number;
        items: PendingItem[];
        history?: PendingItem[];
        msg: string;
      }>('/api/pending/prune_dead', { method: 'POST', body: '{}' });
      if (Array.isArray(res.items)) setLocalItems(res.items);
      if (Array.isArray(res.history)) setLocalHistory(res.history);
      onToast(res.msg);
      void onRefresh();
    } catch (err) {
      // Roll back optimistic hide on failure
      if (deadIds.length > 0) {
        setDismissedIds((prev) => {
          const next = new Set(prev);
          for (const id of deadIds) next.delete(id);
          return next;
        });
      }
      onToast((err as Error).message, 'error');
    } finally {
      setPruningDead(false);
    }
  };

  const act = async (item: PendingItem, action: 'go' | 'sub' | 'ignore') => {
    const id = item.id;
    // Optimistic instant removal for ignore!
    if (action === 'ignore') {
      setDismissedIds((prev) => new Set(prev).add(id));
      onToast(`已移除待确认条目《${item.title}》`);
      try {
        await apiRequest<{ msg?: string }>('/api/pending/act', {
          method: 'POST',
          body: JSON.stringify({ id, act: 'ignore' }),
        });
        void onRefresh();
      } catch (err) {
        setDismissedIds((prev) => {
          const next = new Set(prev);
          next.delete(id);
          return next;
        });
        onToast(`移除失败：${(err as Error).message}`, 'error');
      }
      return;
    }

    const hasFreshVerifiedOk =
      item.link_status === 'ok' &&
      Boolean(item.link_checked_at) &&
      Math.floor(Date.now() / 1000) - Number(item.link_checked_at || 0) < 24 * 3600;

    const hasDirectStagedFiles = Boolean(item.staging_files && item.staging_files.length > 0);
    const label =
      action === 'sub'
        ? item.from_staging
          ? hasDirectStagedFiles
            ? '高优先级处理中：正在新增订阅并按已记录文件清单直接归档（免扫盘）…'
            : '高优先级处理中：正在新增订阅并定向查找该剧暂存文件归档…'
          : item.cloud === 'aliyun' && hasDirectStagedFiles
            ? '高优先级处理中：正在新增订阅并按已记录阿里文件清单直接秒传（免扫目录）…'
            : hasFreshVerifiedOk
              ? '高优先级处理中：链接已验活，正在新增订阅并直接转存归档…'
              : '高优先级处理中：正在验活分享链接、新增订阅并转存归档…'
        : item.from_staging
          ? hasDirectStagedFiles
            ? '高优先级处理中：正在按已记录文件清单直接归档（免扫盘）…'
            : '高优先级处理中：正在定向查找该剧暂存文件归档…'
          : item.cloud === 'aliyun' && hasDirectStagedFiles
            ? '高优先级处理中：正在按已记录阿里文件清单直接秒传（免扫目录）…'
            : hasFreshVerifiedOk
              ? '高优先级处理中：链接已验活，正在直接执行转存归档…'
              : '高优先级处理中：正在验活分享链接并执行转存归档…';

    setProcessingMap((prev) => ({ ...prev, [id]: { action, label } }));
    onToast(`已受理《${item.title}》高优先级处理…`);

    try {
      const res = await apiRequest<{ ok?: boolean; msg?: string }>('/api/pending/act', {
        method: 'POST',
        body: JSON.stringify({ id, act: action }),
      });
      // Immediately disappear on success (don't wait for global refreshAll!)
      setDismissedIds((prev) => new Set(prev).add(id));
      onToast(res.msg || `《${item.title}》处理完成`);
      void onRefresh();
    } catch (err) {
      const errMsg = (err as Error).message || '处理失败';
      const status = (err as Error & { status?: number }).status;
      if (status === 410 || /链接已失效|已取消|已过期|无效/.test(errMsg)) {
        setDismissedIds((prev) => new Set(prev).add(id));
        void onRefresh();
      }
      onToast(errMsg, 'error');
    } finally {
      setProcessingMap((prev) => {
        const next = { ...prev };
        delete next[id];
        return next;
      });
    }
  };

  const handleInspectShare = async (id: number, splitCompanions = false) => {
    if (splitCompanions) setSplittingId(id);
    else setInspectingId(id);
    try {
      const res = await apiRequest<{
        ok: boolean;
        items?: PendingItem[];
        history?: PendingItem[];
        msg: string;
      }>('/api/pending/inspect', {
        method: 'POST',
        body: JSON.stringify({ id, splitCompanions }),
      });
      if (Array.isArray(res.items)) setLocalItems(res.items);
      if (Array.isArray(res.history)) setLocalHistory(res.history);
      onToast(res.msg || '扫包完成');
      void onRefresh();
    } catch (err) {
      onToast((err as Error).message, 'error');
    } finally {
      if (splitCompanions) setSplittingId(null);
      else setInspectingId(null);
    }
  };

  const handleRestoreHistory = async (item: PendingItem) => {
    setRestoringId(item.id);
    try {
      const res = await apiRequest<{
        ok: boolean;
        items?: PendingItem[];
        history?: PendingItem[];
        msg?: string;
      }>('/api/pending/act', {
        method: 'POST',
        body: JSON.stringify({ id: item.id, act: 'restore' }),
      });
      if (Array.isArray(res.items)) setLocalItems(res.items);
      if (Array.isArray(res.history)) setLocalHistory(res.history);
      onToast(res.msg || `已将《${item.title}》恢复至待确认队列`);
      setActiveTab('wait');
      void onRefresh();
    } catch (err) {
      onToast((err as Error).message, 'error');
    } finally {
      setRestoringId(null);
    }
  };

  const aiRejectedCount = useMemo(
    () => sourceFilteredHistory.filter((it) => it.reviewed_by === 'ai' && (it.ai_decision === 'reject' || it.state === 'ignored')).length,
    [sourceFilteredHistory]
  );

  return (
    <div className="space-y-4">
      {/* Top Mode Tabs + Liveness Verification Toolbar */}
      <div className="flex flex-col gap-3 rounded-xl border border-slate-200 bg-white px-4 py-3 dark:border-slate-800 dark:bg-slate-900">
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex flex-wrap items-center gap-2 text-xs">
          <div className="inline-flex rounded-lg bg-slate-100 p-1 dark:bg-slate-800">
            <button
              type="button"
              onClick={() => setActiveTab('wait')}
              className={`inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 text-xs font-medium transition-colors whitespace-nowrap ${
                activeTab === 'wait'
                  ? 'bg-white text-slate-900 shadow-xs dark:bg-slate-900 dark:text-slate-50'
                  : 'text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-100'
              }`}
            >
              待处理
              <span className="font-mono tabular-nums text-[11px] opacity-80">{visibleItems.length}</span>
            </button>
            <button
              type="button"
              onClick={() => setActiveTab('history')}
              className={`inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 text-xs font-medium transition-colors whitespace-nowrap ${
                activeTab === 'history'
                  ? 'bg-white text-slate-900 shadow-xs dark:bg-slate-900 dark:text-slate-50'
                  : 'text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-100'
              }`}
            >
              <History className="h-3.5 w-3.5" />
              处理与 AI 核验记录
              <span className="font-mono tabular-nums text-[11px] opacity-80">{localHistory.length}</span>
            </button>
          </div>

          {activeTab === 'wait' && (
            <>
              <span className="inline-flex items-center gap-1 rounded border border-emerald-200 bg-emerald-50 px-2 py-0.5 text-[11px] font-medium text-emerald-700 dark:border-emerald-500/30 dark:bg-emerald-500/10 dark:text-emerald-300">
                <CheckCircle2 className="h-3 w-3" />
                有效 {stats.alive}
              </span>
              {stats.dead > 0 && (
                <span className="inline-flex items-center gap-1 rounded border border-rose-200 bg-rose-50 px-2 py-0.5 text-[11px] font-medium text-rose-700 dark:border-rose-500/30 dark:bg-rose-500/10 dark:text-rose-300">
                  <XCircle className="h-3 w-3" />
                  已失效 {stats.dead}
                </span>
              )}
              {stats.unknown > 0 && (
                <span className="inline-flex items-center gap-1 rounded border border-slate-200 bg-slate-100 px-2 py-0.5 text-[11px] font-medium text-slate-600 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-300">
                  <HelpCircle className="h-3 w-3" />
                  未验活 {stats.unknown}
                </span>
              )}
            </>
          )}
          {activeTab === 'history' && aiRejectedCount > 0 && (
            <span className="inline-flex items-center gap-1 rounded border border-amber-200 bg-amber-50 px-2 py-0.5 text-[11px] font-medium text-amber-800 dark:border-amber-500/30 dark:bg-amber-500/10 dark:text-amber-300">
              AI 拦截 {aiRejectedCount} 条（可随时核查并恢复）
            </span>
          )}
        </div>

        {activeTab === 'wait' ? (
          <div className="flex flex-wrap items-center gap-2">
            {activeSourceFilter === 'mikan' ? (
              <span className="text-[11px] text-violet-600 dark:text-violet-300">
                Mikan 磁力链接无需网盘验活，确认后直接提交 115 云下载
              </span>
            ) : (
              <>
            <button
              type="button"
              disabled={
                checkingAll ||
                pruningDead ||
                filteredWaitItems.filter((x) => !x.from_staging && !isMagnetLikeUrl(x.url)).length === 0
              }
              onClick={() => void handleCheckAll(true)}
              className="inline-flex items-center gap-1.5 rounded-lg border border-sky-200 bg-sky-50 px-3 py-1.5 text-xs font-medium text-sky-700 transition-colors hover:bg-sky-100 disabled:opacity-50 whitespace-nowrap dark:border-sky-500/30 dark:bg-sky-500/10 dark:text-sky-300"
            >
              {checkingAll ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <ShieldCheck className="h-3.5 w-3.5 text-sky-600 dark:text-sky-400" />
              )}
              {checkingAll ? '正在逐条验活并剔除死链…' : '一键验活并自动清死链'}
            </button>

            {stats.dead > 0 && (
              <button
                type="button"
                disabled={pruningDead || checkingAll}
                onClick={handlePruneDead}
                className="inline-flex items-center gap-1.5 rounded-lg bg-rose-600 px-3 py-1.5 text-xs font-medium text-white transition-colors hover:bg-rose-500 disabled:opacity-50 whitespace-nowrap"
              >
                <Trash2 className="h-3.5 w-3.5" />
                一键清理死链 ({stats.dead})
              </button>
            )}
              </>
            )}
          </div>
        ) : (
          <div className="flex flex-wrap items-center gap-1.5 text-xs">
            {(
              [
                { key: 'all', label: '全部' },
                { key: 'ai_reject', label: 'AI 拦截' },
                { key: 'ai_approve', label: 'AI 放行' },
                { key: 'split', label: '合集拆包' },
                { key: 'user', label: '人工处理' },
                { key: 'dead', label: '死链剔除' },
              ] as const
            ).map((f) => (
              <button
                key={f.key}
                type="button"
                onClick={() => setHistoryFilter(f.key)}
                className={`rounded-md px-2.5 py-1 text-xs font-medium transition-colors whitespace-nowrap ${
                  historyFilter === f.key
                    ? 'bg-slate-900 text-white dark:bg-sky-600'
                    : 'border border-slate-200 text-slate-600 hover:bg-slate-50 dark:border-slate-700 dark:text-slate-300 dark:hover:bg-slate-800'
                }`}
              >
                {f.label}
              </button>
            ))}
          </div>
        )}
        </div>
        <SourceFilterBar
          value={activeSourceFilter}
          counts={activeTab === 'wait' ? waitSourceCounts : historySourceCounts}
          onChange={setActiveSourceFilter}
        />
      </div>

      {activeTab === 'history' ? (
        localHistory.length === 0 ? (
          <div className="rounded-xl border border-slate-200 bg-white py-16 text-center dark:border-slate-800 dark:bg-slate-900">
            <p className="text-sm font-medium text-slate-900 dark:text-slate-100">暂无处理与 AI 核验记录</p>
            <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
              AI 自动拦截、自动放行、合集拆包、人工忽略与死链剔除的明细均会持久化保留于此，随时可核查与恢复。
            </p>
          </div>
        ) : filteredHistory.length === 0 ? (
          <div className="rounded-xl border border-slate-200 bg-white py-16 text-center dark:border-slate-800 dark:bg-slate-900">
            <p className="text-sm font-medium text-slate-900 dark:text-slate-100">
              当前筛选条件下暂无匹配的处理与 AI 核验记录
            </p>
            <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
              共有 {localHistory.length} 条历史记录，可重置来源与核验类型筛选查看全部。
            </p>
            <button
              type="button"
              onClick={() => {
                setActiveSourceFilter('all');
                setHistoryFilter('all');
              }}
              className="mt-3 inline-flex items-center gap-1.5 rounded-lg border border-slate-200 px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:text-slate-200 dark:hover:bg-slate-800"
            >
              重置筛选
            </button>
          </div>
        ) : (
          <div className="overflow-hidden rounded-xl border border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-900">
            <div className="divide-y divide-slate-200 dark:divide-slate-800">
              {filteredHistory.map((item) => {
                const isAiReject = item.reviewed_by === 'ai' && (item.ai_decision === 'reject' || item.state === 'ignored');
                const isAiApprove = item.reviewed_by === 'ai' && item.ai_decision === 'approve';
                const isSplit = item.ai_decision === 'split_bundle' || /拆分为/.test(item.ai_verdict || '');
                const isDeadPrune = item.reviewed_by === 'dead_link' || item.link_status === 'dead';
                const badgeLabel = isSplit
                  ? '合集已拆包'
                  : isAiReject
                    ? 'AI 拦截忽略'
                    : isAiApprove
                      ? 'AI 自动放行'
                      : isDeadPrune
                        ? '死链自动剔除'
                        : item.state === 'done'
                          ? '人工确认归档'
                          : '人工忽略';
                const badgeCls = isSplit
                  ? 'border-sky-200 bg-sky-50 text-sky-700 dark:border-sky-500/30 dark:bg-sky-500/10 dark:text-sky-300'
                  : isAiReject
                    ? 'border-rose-200 bg-rose-50 text-rose-700 dark:border-rose-500/30 dark:bg-rose-500/10 dark:text-rose-300'
                    : isAiApprove || item.state === 'done'
                      ? 'border-emerald-200 bg-emerald-50 text-emerald-700 dark:border-emerald-500/30 dark:bg-emerald-500/10 dark:text-emerald-300'
                      : isDeadPrune
                        ? 'border-amber-200 bg-amber-50 text-amber-800 dark:border-amber-500/30 dark:bg-amber-500/10 dark:text-amber-300'
                        : 'border-slate-200 bg-slate-100 text-slate-600 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-300';

                const histSource = resolvePendingItemSource(item);
                const histIsMagnet = isMagnetLikeUrl(item.url);

                return (
                  <div key={item.id} className="flex flex-col gap-3 p-4 sm:flex-row sm:items-start sm:justify-between">
                    <div className="min-w-0 flex-1 space-y-1.5">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className={`inline-flex items-center rounded border px-2 py-0.5 text-[11px] font-medium ${badgeCls}`}>
                          {badgeLabel}
                        </span>
                        {histSource === 'mikan' ? (
                          <span className="inline-flex items-center rounded border border-violet-200 bg-violet-50 px-2 py-0.5 text-[11px] font-medium text-violet-700 dark:border-violet-500/30 dark:bg-violet-500/10 dark:text-violet-300">
                            Mikan · 115 云下载
                          </span>
                        ) : histIsMagnet ? (
                          <span className="inline-flex items-center rounded border border-sky-200 bg-sky-50 px-2 py-0.5 text-[11px] font-medium text-sky-700 dark:border-sky-500/30 dark:bg-sky-500/10 dark:text-sky-300">
                            PanSou · 磁力离线
                          </span>
                        ) : (
                          <span className="inline-flex items-center rounded border border-sky-200 bg-sky-50 px-2 py-0.5 text-[11px] font-medium text-sky-700 dark:border-sky-500/30 dark:bg-sky-500/10 dark:text-sky-300">
                            PanSou
                          </span>
                        )}
                        <span className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                          {item.title}
                        </span>
                        <span className="font-mono text-xs tabular-nums text-slate-500 dark:text-slate-400">
                          {item.year || '—'} ·{' '}
                          {histIsMagnet
                            ? '磁力离线'
                            : item.cloud === '115'
                              ? '115 网盘'
                              : '阿里云盘'}{' '}
                          · 评分 {(item.score * 100).toFixed(0)}%
                        </span>
                        <span className="font-mono text-[11px] tabular-nums text-slate-400">
                          #{item.id} · {formatRelative(item.reviewed_at || item.created_at)}
                        </span>
                      </div>
                      <div className="font-mono text-xs text-slate-700 break-all dark:text-slate-300">
                        {item.note}
                        {item.pw ? `  (提取码: ${item.pw})` : ''}
                      </div>
                      {item.url && (
                        <div className="flex flex-wrap items-center gap-2 text-[11px] text-slate-500 dark:text-slate-400">
                          <span className="break-all font-mono">{item.url}</span>
                          <button
                            type="button"
                            onClick={() =>
                              void copyText(
                                item.pw ? `${item.url} 提取码: ${item.pw}` : item.url,
                                isMagnetLikeUrl(item.url) ? '磁力链接' : '分享链接'
                              )
                            }
                            className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-sky-600 hover:bg-sky-50 dark:text-sky-400 dark:hover:bg-sky-500/10"
                          >
                            <Copy className="h-3 w-3" />
                            复制
                          </button>
                        </div>
                      )}
                      <div className="space-y-0.5 text-xs text-slate-600 dark:text-slate-400">
                        <div>
                          <span className="font-medium text-slate-700 dark:text-slate-200">进入原因：</span>
                          {item.reason}
                        </div>
                        <div>
                          <span className="font-medium text-slate-700 dark:text-slate-200">核验结论：</span>
                          {item.ai_verdict || '—'}
                        </div>
                      </div>
                    </div>
                    <div className="flex shrink-0 flex-wrap items-center gap-2">
                      {item.state !== 'done' && (
                        <button
                          type="button"
                          disabled={restoringId === item.id}
                          onClick={() => void handleRestoreHistory(item)}
                          className="inline-flex items-center gap-1.5 rounded-lg border border-sky-200 bg-sky-50 px-3 py-1.5 text-xs font-medium text-sky-700 transition-colors hover:bg-sky-100 disabled:opacity-50 whitespace-nowrap dark:border-sky-500/30 dark:bg-sky-500/10 dark:text-sky-300"
                        >
                          {restoringId === item.id ? (
                            <Loader2 className="h-3.5 w-3.5 animate-spin" />
                          ) : (
                            <RotateCcw className="h-3.5 w-3.5" />
                          )}
                          恢复至待确认
                        </button>
                      )}
                      {isSafeHttpHref(item.url) && (
                        <a
                          href={item.url}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="inline-flex items-center gap-1 rounded-lg border border-slate-200 px-3 py-1.5 text-xs font-medium text-slate-600 transition-colors hover:bg-slate-50 whitespace-nowrap dark:border-slate-700 dark:text-slate-300 dark:hover:bg-slate-800"
                        >
                          <ExternalLink className="h-3.5 w-3.5" />
                          查看分享页
                        </a>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        )
      ) : visibleItems.length === 0 ? (
        <div className="rounded-xl border border-slate-200 bg-white py-16 text-center dark:border-slate-800 dark:bg-slate-900">
          <p className="text-sm font-medium text-slate-900 dark:text-slate-100">待确认队列已清空</p>
          <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
            入队前已自动执行网盘分享验活并拦截死链；可切换到「处理与 AI 核验记录」查看历史拦截与放行明细。
          </p>
        </div>
      ) : filteredWaitItems.length === 0 ? (
        <div className="rounded-xl border border-slate-200 bg-white py-16 text-center dark:border-slate-800 dark:bg-slate-900">
          <p className="text-sm font-medium text-slate-900 dark:text-slate-100">
            当前来源（{activeSourceFilter === 'mikan' ? 'Mikan' : 'PanSou'}）暂无待确认候选
          </p>
          <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
            队列中仍有 {visibleItems.length} 条来自其他来源的候选。
          </p>
          <button
            type="button"
            onClick={() => setActiveSourceFilter('all')}
            className="mt-3 inline-flex items-center gap-1.5 rounded-lg border border-slate-200 px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:text-slate-200 dark:hover:bg-slate-800"
          >
            查看全部来源
          </button>
        </div>
      ) : (
      /* Pending Items List */
      <div className="overflow-hidden rounded-xl border border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-900">
        <div className="divide-y divide-slate-200 dark:divide-slate-800">
          {filteredWaitItems.map((item) => {
            const proc = processingMap[item.id];
            const isDead = item.link_status === 'dead';
            const isAlive = item.link_status === 'ok';
            const isCheckingThis = checkingId === item.id;
            const isInspectingThis = inspectingId === item.id;
            const isSplittingThis = splittingId === item.id;
            const itemSource = resolvePendingItemSource(item);
            const isMagnetItem = isMagnetLikeUrl(item.url);
            const detectedWorks = Array.isArray(item.detected_works) ? item.detected_works : [];

            return (
              <div
                key={item.id}
                className={`flex flex-col gap-4 p-3.5 transition-colors sm:gap-5 sm:p-5 lg:flex-row lg:items-start ${
                  isDead ? 'bg-rose-50/30 dark:bg-rose-950/10' : ''
                }`}
              >
                <PosterArtwork
                  src={item.poster}
                  title={item.title}
                  year={item.year}
                  mediaType={item.media_type}
                  compact
                  className="aspect-[3/4] w-20 shrink-0 rounded-lg border border-slate-200 dark:border-slate-800"
                />

                <div className="min-w-0 flex-1 space-y-2.5">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex min-w-0 flex-wrap items-center gap-2">
                      <h3 className="text-base font-semibold text-slate-900 dark:text-slate-100">
                        {item.title}
                      </h3>
                      {itemSource === 'mikan' ? (
                        <span className="inline-flex items-center rounded border border-violet-200 bg-violet-50 px-2 py-0.5 text-[11px] font-medium text-violet-700 dark:border-violet-500/30 dark:bg-violet-500/10 dark:text-violet-300">
                          Mikan · 115 云下载
                        </span>
                      ) : isMagnetItem ? (
                        <span className="inline-flex items-center rounded border border-sky-200 bg-sky-50 px-2 py-0.5 text-[11px] font-medium text-sky-700 dark:border-sky-500/30 dark:bg-sky-500/10 dark:text-sky-300">
                          PanSou · 磁力离线
                        </span>
                      ) : (
                        <span className="inline-flex items-center rounded border border-sky-200 bg-sky-50 px-2 py-0.5 text-[11px] font-medium text-sky-700 dark:border-sky-500/30 dark:bg-sky-500/10 dark:text-sky-300">
                          PanSou
                        </span>
                      )}
                      <span className="font-mono text-xs tabular-nums text-slate-500 dark:text-slate-400">
                        {item.year || '—'} · {isMagnetItem ? '磁力离线' : item.cloud === '115' ? '115 网盘' : '阿里云盘'} · 匹配度{' '}
                        {(item.score * 100).toFixed(0)}%
                      </span>
                      {isAlive ? (
                        <span className="inline-flex max-w-full items-center gap-1 rounded border border-emerald-200 bg-emerald-50 px-2 py-0.5 text-[11px] font-medium text-emerald-700 break-words dark:border-emerald-500/30 dark:bg-emerald-500/10 dark:text-emerald-300">
                          <CheckCircle2 className="h-3 w-3 shrink-0" />
                          <span className="break-words">{item.link_check_msg || '链接有效'}</span>
                        </span>
                      ) : isDead ? (
                        <span className="inline-flex max-w-full items-center gap-1 rounded border border-rose-200 bg-rose-50 px-2 py-0.5 text-[11px] font-medium text-rose-700 break-words dark:border-rose-500/30 dark:bg-rose-500/10 dark:text-rose-300">
                          <XCircle className="h-3 w-3 shrink-0" />
                          <span className="break-words">
                            已失效{item.link_check_msg ? `：${item.link_check_msg}` : ''}
                          </span>
                        </span>
                      ) : (
                        <span className="inline-flex max-w-full items-center gap-1 rounded border border-slate-200 bg-slate-100 px-2 py-0.5 text-[11px] font-medium text-slate-600 break-words dark:border-slate-700 dark:bg-slate-800 dark:text-slate-300">
                          <HelpCircle className="h-3 w-3 shrink-0" />
                          <span className="break-words">{item.link_check_msg || '尚未验活'}</span>
                        </span>
                      )}
                    </div>
                    <span className="font-mono text-xs tabular-nums text-slate-400">
                      #{item.id} · {formatRelative(item.created_at)}
                    </span>
                  </div>

                  <div className="font-mono text-xs text-slate-700 break-all dark:text-slate-300">
                    {item.note}
                    {item.pw ? `  (提取码: ${item.pw})` : ''}
                  </div>

                  {item.url && (
                    <div className="flex flex-wrap items-center gap-2 text-[11px] text-slate-500 dark:text-slate-400">
                      <span className="break-all font-mono">{item.url}</span>
                      <button
                        type="button"
                        onClick={() =>
                              void copyText(
                                item.pw ? `${item.url} 提取码: ${item.pw}` : item.url,
                                isMagnetLikeUrl(item.url) ? '磁力链接' : '分享链接'
                              )
                            }
                        className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-sky-600 hover:bg-sky-50 dark:text-sky-400 dark:hover:bg-sky-500/10"
                      >
                        <Copy className="h-3 w-3" />
                        复制
                      </button>
                    </div>
                  )}

                  <div className="space-y-1 text-xs text-slate-600 dark:text-slate-400">
                    <div>
                      <span className="font-medium text-slate-700 dark:text-slate-200">进入原因：</span>
                      {item.reason}
                    </div>
                    <div>
                      <span className="font-medium text-slate-700 dark:text-slate-200">核验说明：</span>
                      {item.ai_verdict}
                    </div>
                    {item.share_title && item.share_title !== item.note && (
                      <div>
                        <span className="font-medium text-slate-700 dark:text-slate-200">分享原名：</span>
                        {item.share_title}
                      </div>
                    )}
                  </div>

                  {detectedWorks.length >= 2 && (
                    <div className="rounded-lg border border-sky-200/80 bg-sky-50/70 px-3 py-2 text-xs dark:border-sky-500/30 dark:bg-sky-500/10">
                      <div className="font-medium text-sky-900 dark:text-sky-200">
                        包内检出 {detectedWorks.length} 部独立作品/剧场版：
                      </div>
                      <div className="mt-1 flex flex-wrap gap-1.5">
                        {detectedWorks.slice(0, 18).map((w, idx) => (
                          <span
                            key={`${w}-${idx}`}
                            className="rounded border border-sky-200 bg-white/80 px-1.5 py-0.5 text-[11px] text-slate-700 dark:border-sky-500/30 dark:bg-slate-900/70 dark:text-slate-200"
                          >
                            {w}
                          </span>
                        ))}
                        {detectedWorks.length > 18 && (
                          <span className="text-[11px] text-slate-500">等共 {detectedWorks.length} 部</span>
                        )}
                      </div>
                    </div>
                  )}

                  {item.staging_files && item.staging_files.length > 0 ? (() => {
                    const stagedFiles = item.staging_files;
                    const videoFiles = stagedFiles.filter((f) => !f.isSubtitle);
                    const subFiles = stagedFiles.filter((f) => f.isSubtitle);
                    const totalSize = stagedFiles.reduce((acc, f) => acc + Number(f.size || 0), 0);
                    const isExpanded = expandedFileIds.has(item.id);
                    const toggleFiles = () => {
                      setExpandedFileIds((prev) => {
                        const next = new Set(prev);
                        if (next.has(item.id)) next.delete(item.id);
                        else next.add(item.id);
                        return next;
                      });
                    };
                    const isAliShare = !item.from_staging && item.cloud === 'aliyun';
                    return (
                      <div className="rounded-lg border border-slate-200/80 bg-slate-50/70 px-3 py-2 text-xs dark:border-slate-700/80 dark:bg-slate-800/50">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <span className="text-slate-700 dark:text-slate-200">
                            {isAliShare ? '已记录阿里分享明细：' : '已记录 115 暂存明细：'}
                            <strong className="font-mono tabular-nums">{videoFiles.length}</strong> 个视频
                            {subFiles.length > 0 ? ` + ${subFiles.length} 个字幕` : ''}
                            {totalSize > 0 ? ` · 共 ${formatBytesShort(totalSize)}` : ''}
                            <span className="ml-1.5 text-emerald-700 dark:text-emerald-400">
                              {isAliShare ? '（确认时免扫目录直秒传）' : '（确认时免扫盘直归档）'}
                            </span>
                          </span>
                          <button
                            type="button"
                            onClick={toggleFiles}
                            className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] font-medium text-sky-600 hover:bg-sky-50 dark:text-sky-400 dark:hover:bg-sky-500/10"
                          >
                            {isExpanded ? (
                              <>
                                <ChevronUp className="h-3.5 w-3.5" />
                                收起文件列表
                              </>
                            ) : (
                              <>
                                <ChevronDown className="h-3.5 w-3.5" />
                                展开文件列表
                              </>
                            )}
                          </button>
                        </div>
                        {isExpanded && (
                          <div className="mt-2 max-h-44 space-y-1 overflow-y-auto border-t border-slate-200/70 pt-2 font-mono text-[11px] dark:border-slate-700/70">
                            {stagedFiles.map((f) => (
                              <div
                                key={f.fid}
                                className="flex items-start justify-between gap-3 text-slate-600 dark:text-slate-300"
                              >
                                <span className="min-w-0 break-all">
                                  {f.isSubtitle ? '[字幕] ' : ''}
                                  {f.name}
                                </span>
                                <span className="shrink-0 tabular-nums text-slate-400">
                                  {formatBytesShort(f.size)}
                                </span>
                              </div>
                            ))}
                          </div>
                        )}
                      </div>
                    );
                  })() : item.from_staging ? (
                    <div className="rounded-lg border border-amber-200/80 bg-amber-50/60 px-3 py-1.5 text-[11px] text-amber-800 dark:border-amber-500/30 dark:bg-amber-500/10 dark:text-amber-300">
                      历史 115 暂存条目（创建时未记录文件清单）：确认时将仅定向查找该剧目录或回退至原分享链接，不会触发全盘扫描。
                    </div>
                  ) : item.cloud === 'aliyun' && item.note.includes('【同系列发现】') ? (
                    <div className="rounded-lg border border-amber-200/80 bg-amber-50/60 px-3 py-1.5 text-[11px] text-amber-800 dark:border-amber-500/30 dark:bg-amber-500/10 dark:text-amber-300">
                      历史阿里同系列条目（创建时未记录文件清单）：确认时将定向查找目标目录并复用分享缓存，避免重复全量扫盘。
                    </div>
                  ) : null}

                  {proc && (
                    <div className="flex items-center gap-2 rounded-lg border border-sky-200 bg-sky-50 px-3 py-2 text-xs font-medium text-sky-800 dark:border-sky-500/30 dark:bg-sky-500/10 dark:text-sky-200">
                      <Loader2 className="h-3.5 w-3.5 animate-spin shrink-0" />
                      <span>{proc.label}</span>
                    </div>
                  )}

                  <div className="flex flex-wrap items-center gap-2 pt-1">
                    {isDead ? (
                      <button
                        type="button"
                        disabled={Boolean(proc)}
                        onClick={() => void act(item, 'ignore')}
                        className="inline-flex items-center gap-1.5 rounded-lg bg-rose-600 px-3.5 py-2 text-xs font-medium text-white transition-colors hover:bg-rose-500 disabled:opacity-50 whitespace-nowrap"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                        立即移除死链
                      </button>
                    ) : item.sub_id === null ? (
                      <button
                        type="button"
                        disabled={Boolean(proc)}
                        onClick={() => void act(item, 'sub')}
                        className="inline-flex items-center gap-1.5 rounded-lg bg-slate-900 px-3.5 py-2 text-xs font-medium text-white transition-colors hover:bg-slate-800 disabled:opacity-50 whitespace-nowrap dark:bg-sky-600 dark:hover:bg-sky-500"
                      >
                        {proc?.action === 'sub' ? (
                          <Loader2 className="h-3.5 w-3.5 animate-spin" />
                        ) : (
                          <Plus className="h-3.5 w-3.5" />
                        )}
                        {proc?.action === 'sub'
                          ? '正在处理…'
                          : item.from_staging
                            ? '新增订阅并归档暂存'
                            : isMagnetItem
                              ? '新增订阅并云下载'
                              : '新增订阅并转存'}
                      </button>
                    ) : (
                      <button
                        type="button"
                        disabled={Boolean(proc)}
                        onClick={() => void act(item, 'go')}
                        className="inline-flex items-center gap-1.5 rounded-lg bg-slate-900 px-3.5 py-2 text-xs font-medium text-white transition-colors hover:bg-slate-800 disabled:opacity-50 whitespace-nowrap dark:bg-sky-600 dark:hover:bg-sky-500"
                      >
                        {proc?.action === 'go' ? (
                          <Loader2 className="h-3.5 w-3.5 animate-spin" />
                        ) : (
                          <Check className="h-3.5 w-3.5" />
                        )}
                        {proc?.action === 'go'
                          ? isMagnetItem
                            ? '正在提交云下载…'
                            : '正在转存…'
                          : isMagnetItem
                            ? '确认并提交云下载'
                            : '确认转存'}
                      </button>
                    )}

                    {!isDead && (
                      <button
                        type="button"
                        disabled={Boolean(proc)}
                        onClick={() => void act(item, 'ignore')}
                        className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3.5 py-2 text-xs font-medium text-slate-700 transition-colors hover:bg-slate-50 disabled:opacity-50 whitespace-nowrap dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700"
                      >
                        <X className="h-3.5 w-3.5" />
                        忽略候选
                      </button>
                    )}

                    {!item.from_staging && !isDead && !isMagnetItem && (
                      <>
                        <button
                          type="button"
                          disabled={Boolean(proc) || isInspectingThis || isSplittingThis}
                          onClick={() => void handleInspectShare(item.id, false)}
                          className="inline-flex items-center gap-1 rounded-lg border border-slate-200 px-3 py-2 text-xs font-medium text-slate-600 transition-colors hover:bg-slate-50 disabled:opacity-50 whitespace-nowrap dark:border-slate-700 dark:text-slate-300 dark:hover:bg-slate-800"
                        >
                          {isInspectingThis ? (
                            <Loader2 className="h-3.5 w-3.5 animate-spin" />
                          ) : (
                            <FolderSearch className="h-3.5 w-3.5" />
                          )}
                          {isInspectingThis ? '扫描中…' : '扫描包内目录'}
                        </button>

                        {detectedWorks.length >= 2 && (
                          <button
                            type="button"
                            disabled={Boolean(proc) || isInspectingThis || isSplittingThis}
                            onClick={() => void handleInspectShare(item.id, true)}
                            className="inline-flex items-center gap-1 rounded-lg border border-sky-200 bg-sky-50 px-3 py-2 text-xs font-medium text-sky-700 transition-colors hover:bg-sky-100 disabled:opacity-50 whitespace-nowrap dark:border-sky-500/30 dark:bg-sky-500/10 dark:text-sky-300"
                          >
                            {isSplittingThis ? (
                              <Loader2 className="h-3.5 w-3.5 animate-spin" />
                            ) : (
                              <Layers className="h-3.5 w-3.5" />
                            )}
                            {isSplittingThis ? '正在拆包识别 TMDB…' : `拆分为 ${detectedWorks.length} 条独立待确认`}
                          </button>
                        )}

                        <button
                          type="button"
                          disabled={Boolean(proc) || isCheckingThis}
                          onClick={() => void handleCheckSingle(item.id)}
                          className="inline-flex items-center gap-1 rounded-lg border border-slate-200 px-3 py-2 text-xs font-medium text-slate-600 transition-colors hover:bg-slate-50 disabled:opacity-50 whitespace-nowrap dark:border-slate-700 dark:text-slate-300 dark:hover:bg-slate-800"
                        >
                          {isCheckingThis ? (
                            <Loader2 className="h-3.5 w-3.5 animate-spin" />
                          ) : (
                            <ShieldCheck className="h-3.5 w-3.5" />
                          )}
                          {isCheckingThis ? '验活中…' : '单条验活'}
                        </button>
                      </>
                    )}

                    {isSafeHttpHref(item.url) && (
                      <a
                        href={item.url}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="inline-flex items-center gap-1 rounded-lg border border-slate-200 px-3 py-2 text-xs font-medium text-slate-600 transition-colors hover:bg-slate-50 whitespace-nowrap dark:border-slate-700 dark:text-slate-300 dark:hover:bg-slate-800"
                      >
                        <ExternalLink className="h-3.5 w-3.5" />
                        查看分享页
                      </a>
                    )}
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      </div>
      )}
    </div>
  );
}

interface SuspectViewProps {
  items: SuspectItem[];
  sourceFilter?: ReviewSourceFilter;
  onSourceFilterChange?: (next: ReviewSourceFilter) => void;
  onRefresh: () => Promise<void>;
  onOpenSubById: (subId: number) => void;
  onToast: (msg: string, tone?: 'info' | 'error') => void;
}

export function SuspectView({
  items,
  sourceFilter,
  onSourceFilterChange,
  onRefresh,
  onOpenSubById,
  onToast,
}: SuspectViewProps) {
  const [localSourceFilter, setLocalSourceFilter] = useState<ReviewSourceFilter>('all');
  const activeSourceFilter = sourceFilter ?? localSourceFilter;
  const setActiveSourceFilter = (next: ReviewSourceFilter) => {
    if (sourceFilter === undefined) setLocalSourceFilter(next);
    onSourceFilterChange?.(next);
  };
  const [dismissedIds, setDismissedIds] = useState<Set<number>>(new Set());
  const [expandedIds, setExpandedIds] = useState<Set<number>>(new Set());
  const [pollingSubId, setPollingSubId] = useState<number | null>(null);
  const [forcingKey, setForcingKey] = useState<string | null>(null);

  useEffect(() => {
    const serverIds = new Set(items.map((x) => x.id));
    setDismissedIds((prev) => {
      if (prev.size === 0) return prev;
      const next = new Set<number>();
      for (const id of prev) {
        if (serverIds.has(id)) next.add(id);
      }
      return next.size === prev.size ? prev : next;
    });
  }, [items]);

  const visibleItems = useMemo(
    () => items.filter((x) => !dismissedIds.has(x.id)),
    [items, dismissedIds]
  );

  const sourceCounts = useMemo(() => countSuspectItemsBySource(visibleItems), [visibleItems]);
  const filteredItems = useMemo(
    () => filterSuspectItemsBySource(visibleItems, activeSourceFilter),
    [visibleItems, activeSourceFilter]
  );

  const toggleExpand = (id: number) => {
    setExpandedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const copyLink = async (url: string, pw?: string) => {
    const res = await copyTextToClipboard(pw ? `${url} 提取码: ${pw}` : url);
    if (res.ok) {
      onToast(isMagnetLikeUrl(url) ? '已复制磁力链接' : '已复制原分享链接');
    } else {
      onToast('复制失败，请手动选中复制', 'error');
    }
  };

  const handleClear = async (item: SuspectItem) => {
    // Immediate optimistic removal + toast
    setDismissedIds((prev) => new Set(prev).add(item.id));
    onToast(`已清除《${item.title}》疑似误判标记，下轮轮询将重新核验`);
    try {
      await apiRequest('/api/suspect/clear', {
        method: 'POST',
        body: JSON.stringify({ id: item.id }),
      });
      void onRefresh();
    } catch (err) {
      setDismissedIds((prev) => {
        const next = new Set(prev);
        next.delete(item.id);
        return next;
      });
      onToast((err as Error).message, 'error');
    }
  };

  const handlePollNow = async (item: SuspectItem) => {
    setPollingSubId(item.sub_id);
    onToast(`正在高优先级重新搜源《${item.title}》…`);
    try {
      const res = await apiRequest<{ ok: boolean; msg: string }>('/api/run', {
        method: 'POST',
        body: JSON.stringify({ id: item.sub_id }),
      });
      onToast(res.msg || '重新轮询完成');
      await onRefresh();
    } catch (err) {
      onToast((err as Error).message, 'error');
    } finally {
      setPollingSubId(null);
    }
  };

  const handleForceTransferSample = async (item: SuspectItem, sample: SuspectCandidateSample) => {
    const key = `${item.id}:${sample.url}`;
    const isMag = isMagnetLikeUrl(sample.url);
    setForcingKey(key);
    onToast(
      isMag
        ? `正在提交该条磁力至 115 云下载（《${item.title}》）…`
        : `正在高优先级强制转存该条候选至《${item.title}》…`
    );
    try {
      const res = await apiRequest<{ ok: boolean; msg: string }>('/api/transfer', {
        method: 'POST',
        body: JSON.stringify({
          sub_id: item.sub_id,
          title: item.title,
          year: item.year,
          media_type: item.media_type,
          cloud: isMag ? '115' : sample.cloud,
          source: resolveSuspectSampleSource(sample),
          url: sample.url,
          pw: isMag ? '' : sample.pw,
          note: sample.note,
          score: sample.score,
        }),
      });
      onToast(res.msg || (isMag ? '已提交 115 云下载' : '强制转存完成'));
      await onRefresh();
    } catch (err) {
      onToast((err as Error).message, 'error');
    } finally {
      setForcingKey(null);
    }
  };

  return (
    <div className="space-y-4">
      <div className="rounded-xl border border-slate-200 bg-white px-4 py-3 dark:border-slate-800 dark:bg-slate-900">
        <SourceFilterBar
          value={activeSourceFilter}
          counts={sourceCounts}
          onChange={setActiveSourceFilter}
          className="text-xs"
        />
      </div>
      {visibleItems.length === 0 ? (
        <div className="rounded-xl border border-slate-200 bg-white py-16 text-center dark:border-slate-800 dark:bg-slate-900">
          <p className="text-sm font-medium text-slate-900 dark:text-slate-100">暂无疑似误判记录</p>
          <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
            当某订阅连续 ≥2 轮被跳过或命中候选却未达到匹配阈值时，跳过错漏巡检会汇总原链接与拦截依据供人工核验。
          </p>
        </div>
      ) : filteredItems.length === 0 ? (
        <div className="rounded-xl border border-slate-200 bg-white py-16 text-center dark:border-slate-800 dark:bg-slate-900">
          <p className="text-sm font-medium text-slate-900 dark:text-slate-100">
            当前来源（{activeSourceFilter === 'mikan' ? 'Mikan' : 'PanSou'}）暂无疑似误判记录
          </p>
          <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
            队列中仍有 {visibleItems.length} 条来自其他来源的记录。
          </p>
          <button
            type="button"
            onClick={() => setActiveSourceFilter('all')}
            className="mt-3 inline-flex items-center gap-1.5 rounded-lg border border-slate-200 px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:text-slate-200 dark:hover:bg-slate-800"
          >
            查看全部来源
          </button>
        </div>
      ) : filteredItems.map((item) => {
        const samples = item.samples || [];
        const itemSources = resolveSuspectItemSources(item);
        const visibleSamples =
          activeSourceFilter === 'all'
            ? samples
            : samples.filter((sm) => resolveSuspectSampleSource(sm) === activeSourceFilter);
        const isExpanded = expandedIds.has(item.id);
        const preferredSample =
          activeSourceFilter !== 'all' && visibleSamples.length > 0 ? visibleSamples[0] : undefined;
        const primaryUrl = preferredSample?.url || item.last_url || samples[0]?.url || '';
        const primaryPw = preferredSample ? preferredSample.pw || '' : item.last_pw || samples[0]?.pw || '';
        const primaryCloud = preferredSample?.cloud || item.last_cloud || samples[0]?.cloud;
        const primaryScore = preferredSample?.score ?? item.last_score ?? samples[0]?.score;
        const primaryNote = preferredSample?.note || item.last_note;
        const primaryGateDetail = preferredSample?.failed_detail || preferredSample?.failed_gate || item.last_gate_detail;
        const primaryIsMagnet = isMagnetLikeUrl(primaryUrl);

        return (
          <div
            key={item.id}
            className="overflow-hidden rounded-xl border border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-900"
          >
            <div className="flex flex-col gap-4 p-3.5 sm:p-5 lg:flex-row lg:items-start">
              <PosterArtwork
                src={item.poster}
                title={item.title}
                year={item.year}
                mediaType={item.media_type}
                compact
                className="aspect-[3/4] w-20 shrink-0 rounded-lg border border-slate-200 dark:border-slate-800"
              />

              <div className="min-w-0 flex-1 space-y-2.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <h3 className="text-base font-semibold text-slate-900 dark:text-slate-100">
                      {item.title}
                    </h3>
                    {itemSources.map((src) => (
                      <span
                        key={src}
                        className={`inline-flex items-center rounded border px-2 py-0.5 text-[11px] font-medium ${
                          src === 'mikan'
                            ? 'border-violet-200 bg-violet-50 text-violet-700 dark:border-violet-500/30 dark:bg-violet-500/10 dark:text-violet-300'
                            : 'border-sky-200 bg-sky-50 text-sky-700 dark:border-sky-500/30 dark:bg-sky-500/10 dark:text-sky-300'
                        }`}
                      >
                        {src === 'mikan' ? 'Mikan' : 'PanSou'}
                      </span>
                    ))}
                    <span className="inline-flex items-center gap-1 rounded border border-amber-200 bg-amber-50 px-2 py-0.5 text-[11px] font-medium text-amber-700 dark:border-amber-500/30 dark:bg-amber-500/10 dark:text-amber-300">
                      <AlertTriangle className="h-3 w-3" />
                      {item.kind === 'skip' ? '连续规则跳过' : '连续未达阈值'} · {item.rounds} 轮
                    </span>
                    {(primaryCloud || primaryIsMagnet) && (
                      <span className="font-mono text-xs text-slate-500 dark:text-slate-400">
                        {primaryIsMagnet
                          ? '115 云下载 · 磁力离线'
                          : primaryCloud === '115'
                            ? '115 网盘'
                            : '阿里云盘'}
                        {typeof primaryScore === 'number'
                          ? ` · 得分 ${(primaryScore * 100).toFixed(0)}%`
                          : ''}
                      </span>
                    )}
                  </div>
                  <span className="font-mono text-xs tabular-nums text-slate-400">
                    订阅 #{item.sub_id} · {formatRelative(item.updated_at)}
                  </span>
                </div>

                {/* Rejection reason */}
                <div className="text-xs text-slate-700 dark:text-slate-300">
                  <span className="font-medium text-slate-900 dark:text-slate-100">判定依据：</span>
                  {item.reason}
                </div>

                {/* Full last candidate note + direct link */}
                <div className="rounded-lg border border-slate-200/80 bg-slate-50/70 p-3 space-y-1.5 dark:border-slate-800 dark:bg-slate-950/60">
                  <div className="text-[11px] font-medium text-slate-500 dark:text-slate-400">
                    最近被拦截候选（完整标题与原分享链接）
                  </div>
                  <div className="break-all font-mono text-xs text-slate-800 dark:text-slate-200">
                    {primaryNote}
                    {primaryPw ? `  (提取码: ${primaryPw})` : ''}
                  </div>
                  {primaryGateDetail && (
                    <div className="text-[11px] text-amber-700 dark:text-amber-300">
                      闸口拦截详情：{primaryGateDetail}
                    </div>
                  )}
                  {primaryUrl ? (
                    <div className="flex flex-wrap items-center gap-2 pt-0.5 text-[11px]">
                      <span className="break-all font-mono text-sky-700 dark:text-sky-300">
                        {primaryUrl}
                      </span>
                      <button
                        type="button"
                        onClick={() => void copyLink(primaryUrl, primaryPw)}
                        className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 font-medium text-slate-600 hover:bg-slate-200/70 dark:text-slate-300 dark:hover:bg-slate-800"
                      >
                        <Copy className="h-3 w-3" />
                        复制链接
                      </button>
                      {isSafeHttpHref(primaryUrl) && (
                        <a
                          href={primaryUrl}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 font-medium text-sky-600 hover:bg-sky-50 dark:text-sky-400 dark:hover:bg-sky-500/10"
                        >
                          <ExternalLink className="h-3 w-3" />
                          打开原分享页
                        </a>
                      )}
                    </div>
                  ) : (
                    <div className="text-[11px] text-slate-400">
                      历史记录未保存原链接；点击下方「立即重扫」将自动采集最新候选取样与原链接。
                    </div>
                  )}
                </div>

                {/* Current Subscription Rules Snapshot */}
                {item.sub_rules && (
                  <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-slate-500 dark:text-slate-400">
                    <span className="rounded bg-slate-100 px-2 py-0.5 dark:bg-slate-800">
                      进度：{item.sub_rules.have_eps}/{item.sub_rules.total_eps || '?'} 集
                    </span>
                    {item.sub_rules.alias && (
                      <span className="rounded bg-slate-100 px-2 py-0.5 dark:bg-slate-800">
                        别名：{item.sub_rules.alias}
                      </span>
                    )}
                    {item.sub_rules.include_words && (
                      <span className="rounded bg-sky-50 px-2 py-0.5 text-sky-700 dark:bg-sky-500/10 dark:text-sky-300">
                        必含词：{item.sub_rules.include_words}
                      </span>
                    )}
                    {item.sub_rules.exclude_words && (
                      <span className="rounded bg-rose-50 px-2 py-0.5 text-rose-700 dark:bg-rose-500/10 dark:text-rose-300">
                        排除词：{item.sub_rules.exclude_words}
                      </span>
                    )}
                    {item.sub_rules.year_strict && (
                      <span className="rounded bg-amber-50 px-2 py-0.5 text-amber-700 dark:bg-amber-500/10 dark:text-amber-300">
                        严格年份校验已开启
                      </span>
                    )}
                  </div>
                )}

                {/* Action Buttons */}
                <div className="flex flex-wrap items-center gap-2 pt-1">
                  <button
                    type="button"
                    onClick={() => toggleExpand(item.id)}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-sky-200 bg-sky-50 px-3 py-1.5 text-xs font-medium text-sky-700 transition-colors hover:bg-sky-100 whitespace-nowrap dark:border-sky-500/30 dark:bg-sky-500/10 dark:text-sky-300"
                  >
                    {isExpanded ? (
                      <ChevronUp className="h-3.5 w-3.5" />
                    ) : (
                      <ChevronDown className="h-3.5 w-3.5" />
                    )}
                    {isExpanded
                      ? '收起拦截详情'
                      : activeSourceFilter !== 'all'
                        ? `查看核验详情 (${visibleSamples.length}/${samples.length} 条原链接)`
                        : `查看核验详情 (${samples.length} 条原链接)`}
                  </button>

                  <button
                    type="button"
                    onClick={() => onOpenSubById(item.sub_id)}
                    className="rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 transition-colors hover:bg-slate-50 whitespace-nowrap dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700"
                  >
                    调整筛选词
                  </button>

                  <button
                    type="button"
                    disabled={pollingSubId === item.sub_id}
                    onClick={() => void handlePollNow(item)}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 transition-colors hover:bg-slate-50 disabled:opacity-50 whitespace-nowrap dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700"
                  >
                    {pollingSubId === item.sub_id ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    ) : (
                      <RefreshCw className="h-3.5 w-3.5" />
                    )}
                    {pollingSubId === item.sub_id ? '正在重扫…' : '立即重扫'}
                  </button>

                  <button
                    type="button"
                    onClick={() => void handleClear(item)}
                    className="inline-flex items-center gap-1.5 rounded-lg bg-slate-900 px-3 py-1.5 text-xs font-medium text-white transition-colors hover:bg-slate-800 whitespace-nowrap dark:bg-sky-600 dark:hover:bg-sky-500"
                  >
                    <RotateCcw className="h-3.5 w-3.5" />
                    清除标记
                  </button>
                </div>
              </div>
            </div>

            {/* Expandable Candidate Samples & Gate-by-Gate Inspection Panel */}
            {isExpanded && (
              <div className="border-t border-slate-200 bg-slate-50/60 px-3.5 py-3.5 sm:px-5 sm:py-4 dark:border-slate-800 dark:bg-slate-950/60">
                <div className="mb-3 flex items-center justify-between">
                  <div className="text-xs font-semibold text-slate-800 dark:text-slate-200">
                    被拦截 / 未命中候选取样（可直接查看原分享页、逐项核对闸口或人工强制转存）
                  </div>
                  {activeSourceFilter !== 'all' && (
                    <span className="text-[11px] text-slate-500 dark:text-slate-400">
                      按来源筛选展示 {visibleSamples.length} / {samples.length} 条样本
                    </span>
                  )}
                </div>

                {visibleSamples.length === 0 ? (
                  <div className="rounded-lg border border-dashed border-slate-300 bg-white px-4 py-5 text-center text-xs text-slate-500 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-400">
                    {samples.length > 0 && activeSourceFilter !== 'all'
                      ? '当前来源筛选下无对应样本，可切回「全部」来源查看完整记录。'
                      : '暂无历史候选取样；点击上方「立即重扫」后会记录本轮所有被拦截候选的原链接与各闸口打分明细。'}
                  </div>
                ) : (
                  <div className="space-y-2.5">
                    {visibleSamples.map((sample, idx) => {
                      const sampleSource = resolveSuspectSampleSource(sample);
                      const sampleIsMagnet = isMagnetLikeUrl(sample.url);
                      const forceKey = `${item.id}:${sample.url}`;
                      const isForcing = forcingKey === forceKey;
                      return (
                        <div
                          key={`${sample.url}-${idx}`}
                          className="rounded-lg border border-slate-200 bg-white p-3.5 text-xs dark:border-slate-800 dark:bg-slate-900"
                        >
                          <div className="flex flex-wrap items-start justify-between gap-2">
                            <div className="min-w-0 flex-1 space-y-1">
                              <div className="flex flex-wrap items-center gap-2">
                                <span className="rounded bg-slate-100 px-1.5 py-0.5 font-mono text-[11px] font-medium text-slate-700 dark:bg-slate-800 dark:text-slate-300">
                                  {sampleIsMagnet ? '磁力' : sample.cloud === '115' ? '115' : '阿里'}
                                </span>
                                <span
                                  className={`rounded border px-1.5 py-0.5 text-[10px] font-medium ${
                                    sampleSource === 'mikan'
                                      ? 'border-violet-200 bg-violet-50 text-violet-700 dark:border-violet-500/30 dark:bg-violet-500/10 dark:text-violet-300'
                                      : 'border-sky-200 bg-sky-50 text-sky-700 dark:border-sky-500/30 dark:bg-sky-500/10 dark:text-sky-300'
                                  }`}
                                >
                                  {sampleSource === 'mikan' ? 'Mikan' : 'PanSou'}
                                </span>
                                <span className="font-mono text-[11px] text-slate-500">
                                  得分 {(sample.score * 100).toFixed(0)}%
                                </span>
                                {sample.failed_gate && (
                                  <span className="rounded border border-rose-200 bg-rose-50 px-1.5 py-0.5 text-[11px] font-medium text-rose-700 dark:border-rose-500/30 dark:bg-rose-500/10 dark:text-rose-300">
                                    拦截闸口：{sample.failed_gate}
                                  </span>
                                )}
                                {sample.datetime && (
                                  <span className="font-mono text-[11px] text-slate-400">
                                    {sample.datetime}
                                  </span>
                                )}
                              </div>

                              <div className="break-all font-mono text-xs text-slate-800 dark:text-slate-200">
                                {sample.note}
                                {sample.pw ? `  (提取码: ${sample.pw})` : ''}
                              </div>

                              {sample.failed_detail && (
                                <div className="text-[11px] text-amber-700 dark:text-amber-300">
                                  原因：{sample.failed_detail}
                                </div>
                              )}

                              {sample.url && (
                                <div className="break-all font-mono text-[11px] text-sky-700 dark:text-sky-300">
                                  {sample.url}
                                </div>
                              )}

                              {sample.gates && sample.gates.length > 0 && (
                                <div className="flex flex-wrap gap-1.5 pt-1">
                                  {sample.gates.map((g, gi) => (
                                    <span
                                      key={`${g.name}-${gi}`}
                                      title={g.detail}
                                      className={`inline-flex max-w-full items-start gap-1 rounded border px-1.5 py-0.5 text-[10px] break-all ${
                                        g.passed
                                          ? 'border-emerald-200 bg-emerald-50 text-emerald-700 dark:border-emerald-500/30 dark:bg-emerald-500/10 dark:text-emerald-300'
                                          : 'border-rose-200 bg-rose-50 text-rose-700 dark:border-rose-500/30 dark:bg-rose-500/10 dark:text-rose-300'
                                      }`}
                                    >
                                      {g.passed ? '✓' : '✗'} {g.name}：{g.detail}
                                    </span>
                                  ))}
                                </div>
                              )}
                            </div>

                            <div className="flex flex-wrap items-center gap-1.5 shrink-0">
                              {sample.url && (
                                <button
                                  type="button"
                                  onClick={() => void copyLink(sample.url, sample.pw)}
                                  className="inline-flex items-center gap-1 rounded-md border border-slate-200 px-2.5 py-1 text-[11px] font-medium text-slate-600 hover:bg-slate-50 dark:border-slate-700 dark:text-slate-300 dark:hover:bg-slate-800"
                                >
                                  <Copy className="h-3 w-3" />
                                  复制
                                </button>
                              )}
                              {isSafeHttpHref(sample.url) && (
                                <a
                                  href={sample.url}
                                  target="_blank"
                                  rel="noopener noreferrer"
                                  className="inline-flex items-center gap-1 rounded-md border border-slate-200 px-2.5 py-1 text-[11px] font-medium text-slate-600 hover:bg-slate-50 dark:border-slate-700 dark:text-slate-300 dark:hover:bg-slate-800"
                                >
                                  <ExternalLink className="h-3 w-3" />
                                  原链接
                                </a>
                              )}
                              {(isSafeHttpHref(sample.url) || sampleIsMagnet) && (
                                <button
                                  type="button"
                                  disabled={isForcing}
                                  onClick={() => void handleForceTransferSample(item, sample)}
                                  className="inline-flex items-center gap-1 rounded-md bg-emerald-600 px-2.5 py-1 text-[11px] font-medium text-white hover:bg-emerald-500 disabled:opacity-50"
                                >
                                  {isForcing ? (
                                    <Loader2 className="h-3 w-3 animate-spin" />
                                  ) : (
                                    <Download className="h-3 w-3" />
                                  )}
                                  {isForcing
                                    ? sampleIsMagnet
                                      ? '提交中…'
                                      : '转存中…'
                                    : sampleIsMagnet
                                      ? '确认无误 · 提交云下载'
                                      : '确认无误 · 强制转存'}
                                </button>
                              )}
                            </div>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}

interface ReviewCenterViewProps {
  pendingItems: PendingItem[];
  pendingHistory?: PendingItem[];
  suspectItems: SuspectItem[];
  initialSubTab?: 'pending' | 'suspect';
  initialSourceFilter?: ReviewSourceFilter;
  subTabNonce?: number;
  onRefresh: () => Promise<void>;
  onOpenSubById: (subId: number) => void;
  onToast: (msg: string, tone?: 'info' | 'error') => void;
}

export function ReviewCenterView({
  pendingItems,
  pendingHistory = [],
  suspectItems,
  initialSubTab = 'pending',
  initialSourceFilter = 'all',
  subTabNonce = 0,
  onRefresh,
  onOpenSubById,
  onToast,
}: ReviewCenterViewProps) {
  const [subTab, setSubTab] = useState<'pending' | 'suspect'>(initialSubTab);
  const [sourceFilter, setSourceFilter] = useState<ReviewSourceFilter>(initialSourceFilter);

  useEffect(() => {
    setSubTab(initialSubTab);
  }, [initialSubTab, subTabNonce]);

  return (
    <div className="min-w-0 space-y-5">
      <div className="flex flex-col gap-3 rounded-xl border border-slate-200 bg-white p-3.5 sm:flex-row sm:items-center sm:justify-between sm:p-4 dark:border-slate-800 dark:bg-slate-900">
        <div className="flex flex-wrap items-center gap-3">
          <div className="flex items-center gap-1 rounded-lg bg-slate-100 p-1 dark:bg-slate-800">
            <button
              type="button"
              onClick={() => setSubTab('pending')}
              className={`inline-flex items-center gap-1.5 rounded-md px-3.5 py-1.5 text-xs font-medium transition-colors whitespace-nowrap ${
                subTab === 'pending'
                  ? 'bg-white text-slate-900 shadow-xs dark:bg-slate-900 dark:text-slate-50'
                  : 'text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-100'
              }`}
            >
              <ShieldCheck className="h-3.5 w-3.5" />
              待确认候选 ({pendingItems.length})
            </button>
            <button
              type="button"
              onClick={() => setSubTab('suspect')}
              className={`inline-flex items-center gap-1.5 rounded-md px-3.5 py-1.5 text-xs font-medium transition-colors whitespace-nowrap ${
                subTab === 'suspect'
                  ? 'bg-white text-slate-900 shadow-xs dark:bg-slate-900 dark:text-slate-50'
                  : 'text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-100'
              }`}
            >
              <AlertTriangle className="h-3.5 w-3.5" />
              疑似误判复核 ({suspectItems.length})
            </button>
          </div>
          <span className="text-xs text-slate-500 dark:text-slate-400">
            {subTab === 'pending'
              ? '分数擦边、AI 存疑或发现独立续作的高价值候选，确认后自动转存归档'
              : '连续多轮被必含/排除词跳过或未解析到集号的订阅，可一键放宽规则或强制转存'}
          </span>
        </div>
      </div>

      {subTab === 'pending' ? (
        <PendingView
          items={pendingItems}
          history={pendingHistory}
          sourceFilter={sourceFilter}
          onSourceFilterChange={setSourceFilter}
          onRefresh={onRefresh}
          onToast={onToast}
        />
      ) : (
        <SuspectView
          items={suspectItems}
          sourceFilter={sourceFilter}
          onSourceFilterChange={setSourceFilter}
          onRefresh={onRefresh}
          onOpenSubById={onOpenSubById}
          onToast={onToast}
        />
      )}
    </div>
  );
}

