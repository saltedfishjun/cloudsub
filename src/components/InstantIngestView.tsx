import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  ArrowUpRight,
  ChevronDown,
  Clock,
  Heart,
  Library,
  Play,
  RefreshCw,
  Save,
  Search,
  ShieldCheck,
  Trash2,
  X,
} from 'lucide-react';
import { apiRequest, formatDateTime, formatRelative } from '../lib/api';
import type {
  InstantIngestTask,
  SafeConfig,
  VirtualLibSourceMode,
  VirtualViewKey,
} from '../types/cloudsub';

interface InstantIngestViewProps {
  cfg: SafeConfig;
  onRefresh: () => Promise<void>;
  onToast: (msg: string, tone?: 'info' | 'error') => void;
  onGoToEmbyProxySettings: () => void;
}

interface VirtualCatalogStatus {
  cached: boolean;
  source: 'douban' | 'hybrid' | 'tmdb' | 'fallback' | 'none';
  updatedAt: number;
  expiresAt: number;
  counts: Record<VirtualViewKey, number>;
}

const VIRTUAL_LIBRARY_OPTIONS: Array<{
  key: VirtualViewKey;
  label: string;
  desc: string;
  core?: boolean;
}> = [
  { key: 'movie', label: '🔥 热门电影', desc: '趋势 / 热映 / 热门 / 高分电影', core: true },
  { key: 'tv', label: '📺 热播剧集', desc: '周榜热剧与正在播出剧集', core: true },
  { key: 'anime', label: '✨ 热门动漫', desc: '新番与高分动画剧集', core: true },
  { key: 'chinese', label: '🇨🇳 华语精选', desc: '国产剧与华语热门电影' },
  { key: 'top_rated', label: '🏆 高分口碑', desc: '豆瓣 / 影史高分电影与口碑神剧' },
  { key: 'documentary', label: '📽️ 纪录片', desc: '自然 / 人文 / 历史纪录片' },
  { key: 'upcoming', label: '🆕 即将上映', desc: '近期新片与连载新剧（适合提前收藏）' },
];

type TaskFilter = 'all' | 'active' | 'archived' | 'subscribed' | 'failed';

function formatWatchDuration(sec?: number): string {
  const s = Math.max(0, Math.floor(sec || 0));
  if (s < 60) return `${s}秒`;
  const m = Math.floor(s / 60);
  const rem = s % 60;
  return rem > 0 ? `${m}分${rem}秒` : `${m}分钟`;
}

export function InstantIngestView({
  cfg,
  onRefresh,
  onToast,
  onGoToEmbyProxySettings,
}: InstantIngestViewProps) {
  const [instantEnable, setInstantEnable] = useState<boolean>(Boolean(cfg.instant_enable));
  const [virtualLibsEnable, setVirtualLibsEnable] = useState<boolean>(
    cfg.instant_virtual_libs_enable !== false
  );
  const [virtualSource, setVirtualSource] = useState<VirtualLibSourceMode>(
    cfg.instant_virtual_source || 'douban'
  );
  const [selectedLibs, setSelectedLibs] = useState<VirtualViewKey[]>(
    cfg.instant_virtual_libs && cfg.instant_virtual_libs.length > 0
      ? cfg.instant_virtual_libs
      : ['movie', 'tv', 'anime']
  );
  const [libSize, setLibSize] = useState<number>(cfg.instant_virtual_lib_size || 200);
  const [refreshHours, setRefreshHours] = useState<number>(cfg.instant_virtual_refresh_hours || 6);
  const [hideInLibrary, setHideInLibrary] = useState<boolean>(Boolean(cfg.instant_hide_in_library));
  const [unfavProtectManual, setUnfavProtectManual] = useState<boolean>(
    cfg.instant_unfav_protect_manual !== false
  );
  const [watchPromoteMin, setWatchPromoteMin] = useState<number>(
    cfg.instant_watch_promote_min ?? 5
  );
  const [watchPromotePct, setWatchPromotePct] = useState<number>(
    cfg.instant_watch_promote_pct ?? 15
  );
  const [noSourceAutoSub, setNoSourceAutoSub] = useState<boolean>(
    cfg.instant_no_source_auto_sub !== false
  );
  const [tempSubdir, setTempSubdir] = useState<string>(cfg.instant_temp_subdir || '_temp');
  const [ttlHours, setTtlHours] = useState<number>(cfg.instant_temp_ttl_hours ?? 24);
  const [autoSubscribe, setAutoSubscribe] = useState<boolean>(Boolean(cfg.instant_auto_subscribe));
  const [showSettings, setShowSettings] = useState(false);
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [saving, setSaving] = useState(false);

  const [tasks, setTasks] = useState<InstantIngestTask[]>([]);
  const [catalogStatus, setCatalogStatus] = useState<VirtualCatalogStatus | null>(null);
  const [loadingTasks, setLoadingTasks] = useState(true);
  const [refreshingCatalog, setRefreshingCatalog] = useState(false);
  const [queryInput, setQueryInput] = useState('');
  const [triggering, setTriggering] = useState(false);
  const [cleaningExpired, setCleaningExpired] = useState(false);
  const [clearingRecords, setClearingRecords] = useState(false);
  const [confirmClearAll, setConfirmClearAll] = useState(false);
  const [busyTaskId, setBusyTaskId] = useState<number | null>(null);
  const [confirmRejectId, setConfirmRejectId] = useState<number | null>(null);
  const [filter, setFilter] = useState<TaskFilter>('all');
  const [listFilterKw, setListFilterKw] = useState('');

  useEffect(() => {
    setInstantEnable(Boolean(cfg.instant_enable));
    setVirtualLibsEnable(cfg.instant_virtual_libs_enable !== false);
    setVirtualSource(cfg.instant_virtual_source || 'douban');
    setSelectedLibs(
      cfg.instant_virtual_libs && cfg.instant_virtual_libs.length > 0
        ? cfg.instant_virtual_libs
        : ['movie', 'tv', 'anime']
    );
    setLibSize(cfg.instant_virtual_lib_size || 200);
    setRefreshHours(cfg.instant_virtual_refresh_hours || 6);
    setHideInLibrary(Boolean(cfg.instant_hide_in_library));
    setUnfavProtectManual(cfg.instant_unfav_protect_manual !== false);
    setWatchPromoteMin(cfg.instant_watch_promote_min ?? 5);
    setWatchPromotePct(cfg.instant_watch_promote_pct ?? 15);
    setNoSourceAutoSub(cfg.instant_no_source_auto_sub !== false);
    setTempSubdir(cfg.instant_temp_subdir || '_temp');
    setTtlHours(cfg.instant_temp_ttl_hours ?? 24);
    setAutoSubscribe(Boolean(cfg.instant_auto_subscribe));
  }, [
    cfg.instant_enable,
    cfg.instant_virtual_libs_enable,
    cfg.instant_virtual_source,
    cfg.instant_virtual_libs,
    cfg.instant_virtual_lib_size,
    cfg.instant_virtual_refresh_hours,
    cfg.instant_hide_in_library,
    cfg.instant_unfav_protect_manual,
    cfg.instant_watch_promote_min,
    cfg.instant_watch_promote_pct,
    cfg.instant_no_source_auto_sub,
    cfg.instant_temp_subdir,
    cfg.instant_temp_ttl_hours,
    cfg.instant_auto_subscribe,
  ]);

  const fetchTasks = useCallback(async (silent = false) => {
    if (!silent) setLoadingTasks(true);
    try {
      const res = await apiRequest<{
        items: InstantIngestTask[];
        virtual_catalog?: VirtualCatalogStatus;
      }>('/api/instant/tasks');
      setTasks(res.items || []);
      if (res.virtual_catalog) {
        setCatalogStatus(res.virtual_catalog);
      }
    } catch {
      // Ignore transient poll errors
    } finally {
      if (!silent) setLoadingTasks(false);
    }
  }, []);

  useEffect(() => {
    void fetchTasks(false);
  }, [fetchTasks]);

  const hasActiveTask = useMemo(
    () => tasks.some((t) => t.status === 'searching' || t.status === 'temp_ready'),
    [tasks]
  );

  useEffect(() => {
    if (!hasActiveTask) return;
    const timer = window.setInterval(() => {
      void fetchTasks(true);
    }, 4000);
    return () => window.clearInterval(timer);
  }, [hasActiveTask, fetchTasks]);

  const toggleVirtualLib = (key: VirtualViewKey) => {
    setSelectedLibs((prev) => {
      if (prev.includes(key)) {
        if (prev.length <= 1) {
          onToast('至少保留 1 个虚拟片库；如需全部关闭请切换下方“首页虚拟片库”开关', 'error');
          return prev;
        }
        return prev.filter((k) => k !== key);
      }
      return [...prev, key];
    });
  };

  const handleSaveInstantConfig = async () => {
    setSaving(true);
    try {
      await apiRequest('/api/settings', {
        method: 'POST',
        body: JSON.stringify({
          instant_enable: instantEnable,
          instant_virtual_libs_enable: virtualLibsEnable,
          instant_virtual_source: virtualSource,
          instant_virtual_libs: selectedLibs,
          instant_virtual_lib_size: Math.max(60, Math.min(300, Math.round(Number(libSize) || 200))),
          instant_virtual_refresh_hours: Math.max(1, Math.min(72, Math.round(Number(refreshHours) || 6))),
          instant_hide_in_library: hideInLibrary,
          instant_unfav_protect_manual: unfavProtectManual,
          instant_watch_promote_min: Math.max(0, Math.min(60, Math.round(Number(watchPromoteMin) || 0))),
          instant_watch_promote_pct: Math.max(0, Math.min(90, Math.round(Number(watchPromotePct) || 0))),
          instant_no_source_auto_sub: noSourceAutoSub,
          instant_temp_subdir: tempSubdir.trim() || '_temp',
          instant_temp_ttl_hours: Math.max(1, Math.min(720, Math.round(Number(ttlHours) || 24))),
          instant_auto_subscribe: autoSubscribe,
        }),
      });
      onToast('Emby 虚拟片库与点播设置已保存并立即生效');
      await onRefresh();
    } catch (err) {
      onToast((err as Error).message, 'error');
    } finally {
      setSaving(false);
    }
  };

  const handleRefreshCatalog = async () => {
    setRefreshingCatalog(true);
    try {
      const res = await apiRequest<{ ok: boolean; catalog: VirtualCatalogStatus; msg: string }>(
        '/api/instant/virtual-libs/refresh',
        { method: 'POST', body: '{}' }
      );
      if (res.catalog) setCatalogStatus(res.catalog);
      onToast(res.msg);
    } catch (err) {
      onToast((err as Error).message, 'error');
    } finally {
      setRefreshingCatalog(false);
    }
  };

  const handleTriggerInstant = async () => {
    const q = queryInput.trim();
    if (q.length < 2) {
      onToast('请输入至少 2 个字符的片名', 'error');
      return;
    }
    setTriggering(true);
    try {
      const res = await apiRequest<{ ok: boolean; msg: string }>('/api/instant/trigger', {
        method: 'POST',
        body: JSON.stringify({ query: q }),
      });
      setQueryInput('');
      onToast(res.msg);
      await fetchTasks(true);
    } catch (err) {
      onToast((err as Error).message, 'error');
    } finally {
      setTriggering(false);
    }
  };

  const handleCleanExpired = async () => {
    setCleaningExpired(true);
    try {
      const res = await apiRequest<{ msg: string }>('/api/instant/cleanup-expired', {
        method: 'POST',
        body: '{}',
      });
      onToast(res.msg);
      await fetchTasks(true);
    } catch (err) {
      onToast((err as Error).message, 'error');
    } finally {
      setCleaningExpired(false);
    }
  };

  const handlePromoteTask = async (taskId: number) => {
    setBusyTaskId(taskId);
    try {
      const res = await apiRequest<{ msg: string }>(`/api/instant/tasks/${taskId}/promote`, {
        method: 'POST',
        body: '{}',
      });
      onToast(res.msg);
      await fetchTasks(true);
      await onRefresh();
    } catch (err) {
      onToast((err as Error).message, 'error');
    } finally {
      setBusyTaskId(null);
    }
  };

  const handleCleanTaskTemp = async (taskId: number) => {
    setBusyTaskId(taskId);
    try {
      const res = await apiRequest<{ msg: string }>(`/api/instant/tasks/${taskId}/clean-temp`, {
        method: 'POST',
        body: '{}',
      });
      onToast(res.msg);
      await fetchTasks(true);
    } catch (err) {
      onToast((err as Error).message, 'error');
    } finally {
      setBusyTaskId(null);
    }
  };

  const handleRejectTask = async (taskId: number) => {
    setBusyTaskId(taskId);
    try {
      const res = await apiRequest<{ msg: string }>(`/api/instant/tasks/${taskId}/reject`, {
        method: 'POST',
        body: JSON.stringify({ delete_cloud: true, remove_sub: true }),
      });
      setConfirmRejectId(null);
      onToast(res.msg);
      await fetchTasks(true);
      await onRefresh();
    } catch (err) {
      onToast((err as Error).message, 'error');
    } finally {
      setBusyTaskId(null);
    }
  };

  const handleDeleteRecord = async (taskId: number) => {
    setBusyTaskId(taskId);
    try {
      const res = await apiRequest<{ ok: boolean; msg: string }>(`/api/instant/tasks/${taskId}`, {
        method: 'DELETE',
      });
      setTasks((prev) => prev.filter((t) => t.id !== taskId));
      onToast(res.msg);
    } catch (err) {
      onToast((err as Error).message, 'error');
    } finally {
      setBusyTaskId(null);
    }
  };

  const handleClearRecords = async (scope: 'finished' | 'failed' | 'all') => {
    setClearingRecords(true);
    try {
      const res = await apiRequest<{ ok: boolean; removed: number; msg: string }>(
        '/api/instant/tasks/clear',
        {
          method: 'POST',
          body: JSON.stringify({ scope }),
        }
      );
      setConfirmClearAll(false);
      onToast(res.msg);
      await fetchTasks(true);
    } catch (err) {
      onToast((err as Error).message, 'error');
    } finally {
      setClearingRecords(false);
    }
  };

  const counts = useMemo(() => {
    let active = 0;
    let archived = 0;
    let subscribed = 0;
    let failed = 0;
    for (const t of tasks) {
      if (t.status === 'searching' || t.status === 'temp_ready') active += 1;
      else if (t.status === 'archived') archived += 1;
      else if (t.status === 'subscribed') subscribed += 1;
      else failed += 1;
    }
    return { all: tasks.length, active, archived, subscribed, failed };
  }, [tasks]);

  const filteredTasks = useMemo(() => {
    const kw = listFilterKw.trim().toLowerCase();
    return tasks.filter((t) => {
      if (filter === 'active' && t.status !== 'searching' && t.status !== 'temp_ready') return false;
      if (filter === 'archived' && t.status !== 'archived') return false;
      if (filter === 'subscribed' && t.status !== 'subscribed') return false;
      if (filter === 'failed' && t.status !== 'failed' && t.status !== 'rejected') return false;
      if (!kw) return true;
      const hay = `${t.title} ${t.query} ${t.stage_msg} ${t.formal_archive_path || ''}`.toLowerCase();
      return hay.includes(kw);
    });
  }, [tasks, filter, listFilterKw]);

  const proxyStatus = cfg.emby_proxy_status;
  const tempFullPath = `${(cfg.strm_dir || './data/strm').replace(/\/+$/, '')}/${tempSubdir.trim() || '_temp'}`;
  const totalCachedItems = useMemo(() => {
    if (!catalogStatus?.cached) return 0;
    return selectedLibs.reduce((sum, key) => sum + (catalogStatus.counts?.[key] || 0), 0);
  }, [catalogStatus, selectedLibs]);

  return (
    <div className="space-y-6">
      {/* 1. Primary Instant Search Bar & Virtual TMDB Library Workflow */}
      <section className="rounded-xl border border-slate-200 bg-white p-4 sm:p-6 dark:border-slate-800 dark:bg-slate-900">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0 flex-1 space-y-1">
            <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
              Emby 虚拟片库 · 先试看后订阅
            </h2>
            <p className="text-xs text-slate-500 dark:text-slate-400">
              播放即临时试看，达标自动转正订阅；点 ❤️ 收藏可快速订阅。
            </p>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              disabled={refreshingCatalog}
              onClick={() => void handleRefreshCatalog()}
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 transition-colors hover:bg-slate-50 disabled:opacity-50 whitespace-nowrap dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800"
            >
              <Library className={`h-3.5 w-3.5 ${refreshingCatalog ? 'animate-pulse' : ''}`} />
              {refreshingCatalog ? '刷新片库…' : '刷新虚拟片库'}
            </button>
            <button
              type="button"
              onClick={onGoToEmbyProxySettings}
              className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 transition-colors hover:bg-slate-50 whitespace-nowrap dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800"
            >
              302 反代端口
              <ArrowUpRight className="h-3.5 w-3.5" />
            </button>
          </div>
        </div>

        <div className="mt-4 flex flex-col gap-2.5 sm:flex-row">
          <div className="relative min-w-0 flex-1">
            <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
            <input
              value={queryInput}
              onChange={(e) => setQueryInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  void handleTriggerInstant();
                }
              }}
              placeholder="在此手动输入片名直接搜片入库（如：复仇者联盟、流浪地球2、沙丘 2021）…"
              className="w-full rounded-lg border border-slate-200 bg-white py-2.5 pl-9 pr-3 text-xs text-slate-900 focus:border-sky-500 focus:outline-none dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100"
            />
          </div>
          <button
            type="button"
            disabled={triggering || queryInput.trim().length < 2}
            onClick={handleTriggerInstant}
            className="inline-flex shrink-0 items-center justify-center gap-1.5 rounded-lg bg-slate-900 px-4 py-2.5 text-xs font-medium text-white transition-colors hover:bg-slate-800 disabled:opacity-50 whitespace-nowrap dark:bg-sky-600 dark:hover:bg-sky-500"
          >
            <Play className="h-3.5 w-3.5" />
            {triggering ? '正在触发…' : '立即搜片并临时入库'}
          </button>
        </div>

        <div className="mt-4 flex flex-wrap items-center gap-x-4 gap-y-1.5 border-t border-slate-100 pt-3.5 text-xs text-slate-500 dark:border-slate-800 dark:text-slate-400">
          <span>
            {cfg.emby_server_mode === 'pure_standalone' ? '纯独立 Emby 端口：' : '反代监听：'}
            <strong
              className={
                proxyStatus?.listening
                  ? 'font-mono tabular-nums text-emerald-600 dark:text-emerald-400'
                  : 'text-amber-600 dark:text-amber-400'
              }
            >
              {proxyStatus?.listening
                ? cfg.emby_server_mode === 'pure_standalone'
                  ? `纯独立运行 :${proxyStatus.port}（免 Emby · 免 STRM）`
                  : `已开启 :${proxyStatus.port}`
                : '未开启（仅面板/API可用）'}
            </strong>
          </span>
          <span aria-hidden="true">·</span>
          <span>
            已启用片库：
            <strong className="font-mono tabular-nums text-slate-800 dark:text-slate-200">
              {virtualLibsEnable ? `${selectedLibs.length} 个` : '已关闭'}
              {catalogStatus?.cached && virtualLibsEnable ? `（共缓存 ${totalCachedItems} 部）` : ''}
            </strong>
          </span>
          <span aria-hidden="true">·</span>
          <span>
            海报分发：
            <strong className="text-slate-800 dark:text-slate-200">
              {cfg.poster_delivery_mode === 'proxy_cache' ? '磁盘缓存中转' : '智能 302 直连'}
            </strong>
          </span>
          <span aria-hidden="true">·</span>
          <span className="break-all">
            临时目录：
            <code className="font-mono text-[11px] text-slate-800 dark:text-slate-200">
              {tempFullPath}
            </code>
          </span>
        </div>

        {!proxyStatus?.listening && (
          <div className="mt-3 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-200 bg-amber-50 px-3.5 py-2.5 text-xs text-amber-800 dark:border-amber-900/60 dark:bg-amber-950/40 dark:text-amber-300">
            <span>
              如需在 Emby 客户端展示虚拟片库、独立直连 115 云端片库并使用试看转正与 ❤️ 收藏订阅，请先启用 Emby 服务端口。
            </span>
            <button
              type="button"
              onClick={onGoToEmbyProxySettings}
              className="font-medium underline underline-offset-2 hover:opacity-80 whitespace-nowrap"
            >
              去配置 Emby 端口
            </button>
          </div>
        )}
      </section>

      {/* 2. Collapsible Settings Panel */}
      <section className="overflow-hidden rounded-xl border border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-900">
        <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3.5 sm:px-6">
          <button
            type="button"
            onClick={() => setShowSettings((v) => !v)}
            aria-expanded={showSettings}
            className="flex min-w-0 flex-1 items-center gap-2.5 text-left"
          >
            <ChevronDown
              className={`h-4 w-4 shrink-0 text-slate-400 transition-transform duration-150 ${
                showSettings ? '' : '-rotate-90'
              }`}
            />
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-baseline gap-x-2.5 gap-y-0.5">
                <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                  虚拟片库与试看订阅设置
                </h2>
                <span className="truncate font-mono text-[11px] tabular-nums text-slate-500 dark:text-slate-400">
                  {instantEnable ? '已开启' : '已关闭'} ·{' '}
                  {virtualSource === 'douban' ? '国内热播' : virtualSource === 'hybrid' ? '双源融合' : 'TMDB'} ·{' '}
                  {virtualLibsEnable ? `${selectedLibs.length} 个片库` : '仅搜索注入'} · 试看 {watchPromoteMin} 分钟转正
                </span>
              </div>
            </div>
          </button>

          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              disabled={cleaningExpired}
              onClick={handleCleanExpired}
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 transition-colors hover:bg-slate-50 disabled:opacity-50 whitespace-nowrap dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800"
            >
              <Clock className="h-3.5 w-3.5" />
              {cleaningExpired ? '清理中…' : '清理过期临时'}
            </button>
            {showSettings && (
              <button
                type="button"
                disabled={saving}
                onClick={handleSaveInstantConfig}
                className="inline-flex items-center gap-1.5 rounded-lg bg-slate-900 px-3.5 py-1.5 text-xs font-medium text-white transition-colors hover:bg-slate-800 disabled:opacity-50 whitespace-nowrap dark:bg-sky-600 dark:hover:bg-sky-500"
              >
                <Save className="h-3.5 w-3.5" />
                {saving ? '保存中…' : '保存点播设置'}
              </button>
            )}
          </div>
        </div>

        {showSettings && (
        <div className="border-t border-slate-100 px-4 py-4 sm:px-6 sm:py-5 dark:border-slate-800/80">
        {/* Group A: Virtual Library Display & Catalog Depth */}
        <div className="space-y-4">
          <div className="text-xs font-semibold text-slate-800 dark:text-slate-200">
            一、虚拟片库与展示扩充
          </div>

          <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
            <label className="space-y-1.5">
              <span className="text-xs font-medium text-slate-700 dark:text-slate-300">
                Emby 虚拟点播总开关
              </span>
              <select
                value={instantEnable ? 'true' : 'false'}
                onChange={(e) => setInstantEnable(e.target.value === 'true')}
                className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs text-slate-900 dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100"
              >
                <option value="true">开启（片库 + 搜索注入）</option>
                <option value="false">关闭</option>
              </select>
            </label>

            <label className="space-y-1.5">
              <span className="text-xs font-medium text-slate-700 dark:text-slate-300">
                首页挂载虚拟片库
              </span>
              <select
                value={virtualLibsEnable ? 'true' : 'false'}
                onChange={(e) => setVirtualLibsEnable(e.target.value === 'true')}
                className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs text-slate-900 dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100"
              >
                <option value="true">开启（按下方勾选展示）</option>
                <option value="false">关闭（仅搜索页注入）</option>
              </select>
            </label>

            <label className="space-y-1.5">
              <span className="text-xs font-medium text-slate-700 dark:text-slate-300">
                虚拟片库榜单源（与热门榜单同步）
              </span>
              <select
                value={virtualSource}
                onChange={(e) => setVirtualSource(e.target.value as VirtualLibSourceMode)}
                className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs text-slate-900 dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100"
              >
                <option value="douban">国内热播（豆瓣 / 番剧，免 Key 默认）</option>
                <option value="hybrid">双源融合（国内热播 + TMDB）</option>
                <option value="tmdb">纯 TMDB 全库</option>
              </select>
            </label>

            <label className="space-y-1.5">
              <span className="text-xs font-medium text-slate-700 dark:text-slate-300">
                单库展示容量
              </span>
              <select
                value={String(libSize)}
                onChange={(e) => setLibSize(Number(e.target.value))}
                className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 font-mono text-xs tabular-nums text-slate-900 dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100"
              >
                <option value="100">100 部 / 库（轻量）</option>
                <option value="200">200 部 / 库（推荐）</option>
                <option value="300">300 部 / 库（超长片单）</option>
              </select>
            </label>

            <label className="space-y-1.5">
              <span className="text-xs font-medium text-slate-700 dark:text-slate-300">
                缓存自动刷新周期
              </span>
              <select
                value={String(refreshHours)}
                onChange={(e) => setRefreshHours(Number(e.target.value))}
                className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 font-mono text-xs tabular-nums text-slate-900 dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100"
              >
                <option value="6">每 6 小时（默认）</option>
                <option value="12">每 12 小时</option>
                <option value="24">每 24 小时</option>
              </select>
            </label>

            <label className="space-y-1.5">
              <span className="text-xs font-medium text-slate-700 dark:text-slate-300">
                隐藏 Emby 已有影片
              </span>
              <select
                value={hideInLibrary ? 'true' : 'false'}
                onChange={(e) => setHideInLibrary(e.target.value === 'true')}
                className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs text-slate-900 dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100"
              >
                <option value="false">否（完整展示热榜）</option>
                <option value="true">是（仅展示未入库新片）</option>
              </select>
            </label>
          </div>

          {/* Selectable Virtual Libraries Grid */}
          {virtualLibsEnable && (
            <div className="space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-slate-500 dark:text-slate-400">
                <span>勾选要在 Emby 首页展示的虚拟片库：</span>
                <span className="font-mono tabular-nums">已选 {selectedLibs.length} / {VIRTUAL_LIBRARY_OPTIONS.length}</span>
              </div>
              <div className="grid gap-2.5 sm:grid-cols-2 lg:grid-cols-4">
                {VIRTUAL_LIBRARY_OPTIONS.map((opt) => {
                  const checked = selectedLibs.includes(opt.key);
                  const cachedCount = catalogStatus?.counts?.[opt.key] || 0;
                  return (
                    <label
                      key={opt.key}
                      className={`flex cursor-pointer items-start gap-2.5 rounded-lg border px-3 py-2.5 transition-colors ${
                        checked
                          ? 'border-sky-300 bg-sky-50/50 dark:border-sky-800 dark:bg-sky-950/30'
                          : 'border-slate-200 bg-white hover:bg-slate-50 dark:border-slate-800 dark:bg-slate-950 dark:hover:bg-slate-900'
                      }`}
                    >
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={() => toggleVirtualLib(opt.key)}
                        className="mt-0.5 h-3.5 w-3.5 rounded border-slate-300 text-sky-600 focus:ring-sky-500"
                      />
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-xs font-medium text-slate-900 dark:text-slate-100">
                            {opt.label}
                          </span>
                          {cachedCount > 0 && (
                            <span className="font-mono text-[11px] tabular-nums text-slate-500 dark:text-slate-400">
                              {cachedCount} 部
                            </span>
                          )}
                        </div>
                        <p className="mt-0.5 text-[11px] leading-snug text-slate-500 dark:text-slate-400">
                          {opt.desc}
                        </p>
                      </div>
                    </label>
                  );
                })}
              </div>
            </div>
          )}
        </div>

        {/* Group B: Try-Watch & Subscription Rules (with Favorite vs Panel Direct-Sub Protection) */}
        <div className="mt-6 space-y-4 border-t border-slate-100 pt-5 dark:border-slate-800">
          <div className="flex items-center gap-1.5 text-xs font-semibold text-slate-800 dark:text-slate-200">
            <ShieldCheck className="h-3.5 w-3.5 text-sky-600 dark:text-sky-400" />
            二、试看转正与收藏防误删规则
          </div>

          <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
            <label className="space-y-1.5">
              <span className="text-xs font-medium text-slate-700 dark:text-slate-300">
                试看转正时长（分钟，0 关闭）
              </span>
              <input
                type="number"
                min={0}
                max={60}
                value={watchPromoteMin}
                onChange={(e) => setWatchPromoteMin(Number(e.target.value))}
                className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 font-mono text-xs tabular-nums text-slate-900 dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100"
              />
            </label>

            <label className="space-y-1.5">
              <span className="text-xs font-medium text-slate-700 dark:text-slate-300">
                试看转正进度（%，0 关闭）
              </span>
              <input
                type="number"
                min={0}
                max={90}
                value={watchPromotePct}
                onChange={(e) => setWatchPromotePct(Number(e.target.value))}
                className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 font-mono text-xs tabular-nums text-slate-900 dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100"
              />
            </label>

            <label className="space-y-1.5">
              <span className="text-xs font-medium text-slate-700 dark:text-slate-300">
                无网盘资源时点击播放
              </span>
              <select
                value={noSourceAutoSub ? 'true' : 'false'}
                onChange={(e) => setNoSourceAutoSub(e.target.value === 'true')}
                className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs text-slate-900 dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100"
              >
                <option value="true">自动加入追更订阅并播放提示画面</option>
                <option value="false">仅提示无源（需点 ❤️ 收藏才订阅）</option>
              </select>
            </label>

            <label className="space-y-1.5">
              <span className="text-xs font-medium text-slate-700 dark:text-slate-300">
                面板直接订阅防误删保护
              </span>
              <select
                value={unfavProtectManual ? 'true' : 'false'}
                onChange={(e) => setUnfavProtectManual(e.target.value === 'true')}
                className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs text-slate-900 dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100"
              >
                <option value="true">开启（Emby 取消 ❤️ 仅删 Emby 订阅）</option>
                <option value="false">关闭（Emby 取消 ❤️ 可删所有订阅）</option>
              </select>
            </label>
          </div>

          <p className="text-[11px] text-slate-500 dark:text-slate-400">
            开启保护后，在 Emby 取消 ❤️ 仅退订 Emby 触发的订阅，不影响面板主动添加的订阅。
          </p>
        </div>

        {/* Group C: Collapsible Storage & Advanced Options */}
        <div className="mt-5 border-t border-slate-100 pt-4 dark:border-slate-800">
          <button
            type="button"
            onClick={() => setShowAdvanced((v) => !v)}
            className="inline-flex items-center gap-1.5 text-xs font-medium text-slate-600 transition-colors hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-100"
          >
            <ChevronDown
              className={`h-3.5 w-3.5 transition-transform ${showAdvanced ? 'rotate-180' : ''}`}
            />
            存储与高级设置（临时目录、保留时长、手动点播归档策略）
          </button>

          {showAdvanced && (
            <div className="mt-4 grid gap-4 sm:grid-cols-3">
              <label className="space-y-1.5">
                <span className="text-xs font-medium text-slate-700 dark:text-slate-300">
                  临时点播子目录
                </span>
                <input
                  value={tempSubdir}
                  onChange={(e) => setTempSubdir(e.target.value)}
                  placeholder="_temp"
                  className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 font-mono text-xs text-slate-900 dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100"
                />
              </label>

              <label className="space-y-1.5">
                <span className="text-xs font-medium text-slate-700 dark:text-slate-300">
                  临时试看保留（小时）
                </span>
                <input
                  type="number"
                  min={1}
                  max={720}
                  value={ttlHours}
                  onChange={(e) => setTtlHours(Number(e.target.value))}
                  className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 font-mono text-xs tabular-nums text-slate-900 dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100"
                />
              </label>

              <label className="space-y-1.5">
                <span className="text-xs font-medium text-slate-700 dark:text-slate-300">
                  手动/API 点播归档后自动订阅
                </span>
                <select
                  value={autoSubscribe ? 'true' : 'false'}
                  onChange={(e) => setAutoSubscribe(e.target.value === 'true')}
                  className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs text-slate-900 dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100"
                >
                  <option value="true">开启（入库后持续追更/洗版）</option>
                  <option value="false">关闭（仅单次归档）</option>
                </select>
              </label>
            </div>
          )}
        </div>

        {autoSubscribe && cfg.done_action !== 'keep' && (
          <p className="mt-3 text-xs text-amber-700 dark:text-amber-400">
            提示：建议将完结策略设为「保留并长周期洗版」以启用自动洗版。
          </p>
        )}
        </div>
        )}
      </section>

      {/* 3. Instant Ingest & Virtual Play Task Queue */}
      <section className="rounded-xl border border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-900">
        <div className="flex flex-col gap-3 border-b border-slate-200 px-4 py-3.5 sm:flex-row sm:items-center sm:justify-between sm:px-6 dark:border-slate-800">
          <div className="flex flex-wrap items-center gap-1 rounded-lg bg-slate-100 p-1 dark:bg-slate-950">
            {(
              [
                { key: 'all', label: '全部', count: counts.all },
                { key: 'active', label: '试看/进行中', count: counts.active },
                { key: 'archived', label: '已转正归档', count: counts.archived },
                { key: 'subscribed', label: '已订阅追更', count: counts.subscribed },
                { key: 'failed', label: '未成功/剔除', count: counts.failed },
              ] as const
            ).map((item) => (
              <button
                key={item.key}
                type="button"
                onClick={() => setFilter(item.key)}
                className={`rounded-md px-2.5 py-1 text-xs font-medium transition-colors whitespace-nowrap ${
                  filter === item.key
                    ? 'bg-white text-slate-900 shadow-xs dark:bg-slate-800 dark:text-slate-50'
                    : 'text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-100'
                }`}
              >
                {item.label}
                <span className="ml-1 font-mono text-[11px] tabular-nums opacity-70">
                  {item.count}
                </span>
              </button>
            ))}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <input
              value={listFilterKw}
              onChange={(e) => setListFilterKw(e.target.value)}
              placeholder="筛选片名或路径…"
              className="w-full min-w-0 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs sm:w-44 dark:border-slate-700 dark:bg-slate-950"
            />
            {tasks.length > 0 && (
              <>
                <button
                  type="button"
                  disabled={clearingRecords}
                  onClick={() => void handleClearRecords('finished')}
                  title="清理已完成、已订阅、未成功或已清临时的历史记录（不删云盘文件与订阅）"
                  className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-700 transition-colors hover:bg-slate-50 disabled:opacity-50 whitespace-nowrap shrink-0 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800"
                >
                  清理已结束
                </button>
                {!confirmClearAll ? (
                  <button
                    type="button"
                    disabled={clearingRecords}
                    onClick={() => setConfirmClearAll(true)}
                    title="清空全部非进行中的点播历史记录（不删云盘文件与订阅）"
                    className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-600 transition-colors hover:bg-slate-50 hover:text-rose-600 disabled:opacity-50 whitespace-nowrap shrink-0 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-300 dark:hover:bg-slate-800 dark:hover:text-rose-400"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                    清空记录
                  </button>
                ) : (
                  <div className="flex items-center gap-1.5">
                    <button
                      type="button"
                      disabled={clearingRecords}
                      onClick={() => void handleClearRecords('all')}
                      className="rounded-lg bg-rose-600 px-2.5 py-1.5 text-xs font-medium text-white hover:bg-rose-700 disabled:opacity-50 whitespace-nowrap"
                    >
                      {clearingRecords ? '清空中…' : '确认清空记录'}
                    </button>
                    <button
                      type="button"
                      onClick={() => setConfirmClearAll(false)}
                      className="rounded-lg border border-slate-200 bg-white px-2 py-1.5 text-xs text-slate-600 hover:bg-slate-50 whitespace-nowrap dark:border-slate-700 dark:bg-slate-900 dark:text-slate-300"
                    >
                      取消
                    </button>
                  </div>
                )}
              </>
            )}
            <button
              type="button"
              onClick={() => void fetchTasks(false)}
              className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-700 transition-colors hover:bg-slate-50 whitespace-nowrap shrink-0 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${loadingTasks ? 'animate-spin' : ''}`} />
              刷新
            </button>
          </div>
        </div>

        {loadingTasks && tasks.length === 0 ? (
          <div className="px-6 py-12 text-center text-xs text-slate-500 dark:text-slate-400">
            正在读取点播任务记录…
          </div>
        ) : filteredTasks.length === 0 ? (
          <div className="px-6 py-12 text-center">
            <p className="text-sm font-medium text-slate-700 dark:text-slate-300">
              {tasks.length === 0 ? '暂无点播记录' : '当前筛选条件下无匹配任务'}
            </p>
            <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
              在 Emby 反代端口打开虚拟片库或直接搜索影片，点击播放试看或点 ❤️ 收藏订阅。
            </p>
          </div>
        ) : (
          <div className="divide-y divide-slate-200 dark:divide-slate-800">
            {filteredTasks.map((task) => {
              const isTrialWaiting = Boolean(task.trial_only && !task.promoted_at && task.status === 'temp_ready');
              const statusMeta =
                task.status === 'archived'
                  ? { label: '已转正归档', cls: 'text-emerald-600 dark:text-emerald-400' }
                  : task.status === 'subscribed'
                    ? { label: '已订阅追更', cls: 'text-indigo-600 dark:text-indigo-400' }
                    : isTrialWaiting
                      ? { label: '试看暂存 · 未订阅', cls: 'text-sky-600 dark:text-sky-400' }
                      : task.status === 'temp_ready'
                        ? { label: '临时可播 · 归档中', cls: 'text-sky-600 dark:text-sky-400' }
                        : task.status === 'searching'
                          ? { label: '高优搜片中', cls: 'text-amber-600 dark:text-amber-400' }
                          : task.status === 'rejected'
                            ? { label: '已彻底剔除', cls: 'text-slate-500 dark:text-slate-400' }
                            : { label: '未成功', cls: 'text-rose-600 dark:text-rose-400' };

              const sourceLabel =
                task.source === 'emby_virtual'
                  ? 'Emby 虚拟点播'
                  : task.source === 'emby_search'
                    ? 'Emby 搜索'
                    : task.source === 'api'
                      ? '外部 API'
                      : '面板触发';
              const hasTemp =
                !task.cleaned_at &&
                Boolean(
                  task.temp_dir_rel ||
                    (task.temp_strm_paths && task.temp_strm_paths.length > 0) ||
                    task.temp_cloud_cid
                );
              const isBusy = busyTaskId === task.id;
              const canReject =
                task.status !== 'searching' &&
                task.status !== 'rejected' &&
                (hasTemp ||
                  (task.formal_strm_paths && task.formal_strm_paths.length > 0) ||
                  (task.archived_fids && task.archived_fids.length > 0));

              return (
                <div
                  key={task.id}
                  className="flex flex-col gap-3 px-4 py-3.5 sm:flex-row sm:items-center sm:justify-between sm:px-6"
                >
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
                      <span className="text-sm font-medium text-slate-900 break-words dark:text-slate-100">
                        {task.title || task.query}
                        {task.year ? ` (${task.year})` : ''}
                      </span>
                      <span className={`text-xs font-medium ${statusMeta.cls}`}>
                        {statusMeta.label}
                      </span>
                    </div>

                    <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-slate-500 dark:text-slate-400">
                      <span>{sourceLabel}</span>
                      <span aria-hidden="true">·</span>
                      <span className="font-mono tabular-nums">
                        {formatDateTime(task.created_at)}（{formatRelative(task.created_at)}）
                      </span>
                      {task.watched_sec && task.watched_sec > 0 ? (
                        <>
                          <span aria-hidden="true">·</span>
                          <span className="font-mono tabular-nums text-sky-600 dark:text-sky-400">
                            已试看 {formatWatchDuration(task.watched_sec)}
                          </span>
                        </>
                      ) : null}
                      {task.query && task.title && task.query !== task.title && (
                        <>
                          <span aria-hidden="true">·</span>
                          <span>请求：{task.query}</span>
                        </>
                      )}
                      {task.sub_id ? (
                        <>
                          <span aria-hidden="true">·</span>
                          <span className="font-mono tabular-nums text-indigo-600 dark:text-indigo-400">
                            订阅 #{task.sub_id}
                          </span>
                        </>
                      ) : null}
                      {task.cleaned_at ? (
                        <>
                          <span aria-hidden="true">·</span>
                          <span>临时已清</span>
                        </>
                      ) : null}
                    </div>

                    <p className="text-xs leading-relaxed text-slate-600 break-words dark:text-slate-300">
                      {task.stage_msg}
                    </p>

                    {task.formal_archive_path && !isTrialWaiting && (
                      <div className="font-mono text-[11px] text-slate-400 break-all">
                        正式路径：{task.formal_archive_path}
                      </div>
                    )}
                  </div>

                  <div className="flex flex-wrap items-center gap-2 shrink-0">
                    {isTrialWaiting && task.tmdb_id && (
                      <button
                        type="button"
                        disabled={isBusy}
                        onClick={() => void handlePromoteTask(task.id)}
                        className="inline-flex items-center gap-1 rounded-lg bg-slate-900 px-3 py-1.5 text-xs font-medium text-white transition-colors hover:bg-slate-800 disabled:opacity-50 whitespace-nowrap dark:bg-sky-600 dark:hover:bg-sky-500"
                      >
                        <Heart className="h-3.5 w-3.5" />
                        转正订阅
                      </button>
                    )}

                    {hasTemp && (
                      <button
                        type="button"
                        disabled={isBusy}
                        onClick={() => void handleCleanTaskTemp(task.id)}
                        className="rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 transition-colors hover:bg-slate-50 disabled:opacity-50 whitespace-nowrap dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800"
                      >
                        清临时
                      </button>
                    )}

                    {canReject && confirmRejectId !== task.id && (
                      <button
                        type="button"
                        disabled={isBusy}
                        onClick={() => setConfirmRejectId(task.id)}
                        className="inline-flex items-center gap-1 rounded-lg border border-rose-200 bg-white px-3 py-1.5 text-xs font-medium text-rose-600 transition-colors hover:bg-rose-50 disabled:opacity-50 whitespace-nowrap dark:border-rose-900/60 dark:bg-slate-900 dark:text-rose-400 dark:hover:bg-rose-950/40"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                        彻底剔除
                      </button>
                    )}

                    {canReject && confirmRejectId === task.id && (
                      <>
                        <button
                          type="button"
                          disabled={isBusy}
                          onClick={() => void handleRejectTask(task.id)}
                          className="rounded-lg bg-rose-600 px-3 py-1.5 text-xs font-medium text-white transition-colors hover:bg-rose-700 disabled:opacity-50 whitespace-nowrap"
                        >
                          {isBusy ? '删除中…' : '确认删本地+115'}
                        </button>
                        <button
                          type="button"
                          disabled={isBusy}
                          onClick={() => setConfirmRejectId(null)}
                          className="rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs text-slate-600 hover:bg-slate-50 whitespace-nowrap dark:border-slate-700 dark:bg-slate-900 dark:text-slate-300"
                        >
                          取消
                        </button>
                      </>
                    )}

                    {task.status !== 'searching' && confirmRejectId !== task.id && (
                      <button
                        type="button"
                        disabled={isBusy}
                        onClick={() => void handleDeleteRecord(task.id)}
                        title="仅删除此条点播历史记录（不影响云盘文件与订阅）"
                        className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-500 transition-colors hover:bg-slate-50 hover:text-slate-800 disabled:opacity-50 whitespace-nowrap dark:border-slate-700 dark:bg-slate-900 dark:text-slate-400 dark:hover:bg-slate-800 dark:hover:text-slate-200"
                      >
                        <X className="h-3.5 w-3.5" />
                        删记录
                      </button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </section>
    </div>
  );
}
