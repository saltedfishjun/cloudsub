import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  ArrowUpRight,
  Clock,
  Play,
  RefreshCw,
  Save,
  Search,
  Trash2,
} from 'lucide-react';
import { apiRequest, formatRelative } from '../lib/api';
import type { InstantIngestTask, SafeConfig } from '../types/cloudsub';

interface InstantIngestViewProps {
  cfg: SafeConfig;
  onRefresh: () => Promise<void>;
  onToast: (msg: string, tone?: 'info' | 'error') => void;
  onGoToEmbyProxySettings: () => void;
}

type TaskFilter = 'all' | 'active' | 'archived' | 'subscribed' | 'failed';

export function InstantIngestView({
  cfg,
  onRefresh,
  onToast,
  onGoToEmbyProxySettings,
}: InstantIngestViewProps) {
  const [instantEnable, setInstantEnable] = useState<boolean>(Boolean(cfg.instant_enable));
  const [tempSubdir, setTempSubdir] = useState<string>(cfg.instant_temp_subdir || '_temp');
  const [ttlHours, setTtlHours] = useState<number>(cfg.instant_temp_ttl_hours ?? 24);
  const [autoSubscribe, setAutoSubscribe] = useState<boolean>(Boolean(cfg.instant_auto_subscribe));
  const [saving, setSaving] = useState(false);

  const [tasks, setTasks] = useState<InstantIngestTask[]>([]);
  const [loadingTasks, setLoadingTasks] = useState(true);
  const [queryInput, setQueryInput] = useState('');
  const [triggering, setTriggering] = useState(false);
  const [cleaningExpired, setCleaningExpired] = useState(false);
  const [busyTaskId, setBusyTaskId] = useState<number | null>(null);
  const [confirmRejectId, setConfirmRejectId] = useState<number | null>(null);
  const [filter, setFilter] = useState<TaskFilter>('all');
  const [listFilterKw, setListFilterKw] = useState('');

  useEffect(() => {
    setInstantEnable(Boolean(cfg.instant_enable));
    setTempSubdir(cfg.instant_temp_subdir || '_temp');
    setTtlHours(cfg.instant_temp_ttl_hours ?? 24);
    setAutoSubscribe(Boolean(cfg.instant_auto_subscribe));
  }, [
    cfg.instant_enable,
    cfg.instant_temp_subdir,
    cfg.instant_temp_ttl_hours,
    cfg.instant_auto_subscribe,
  ]);

  const fetchTasks = useCallback(async (silent = false) => {
    if (!silent) setLoadingTasks(true);
    try {
      const res = await apiRequest<{ items: InstantIngestTask[] }>('/api/instant/tasks');
      setTasks(res.items || []);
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

  const handleSaveInstantConfig = async () => {
    setSaving(true);
    try {
      await apiRequest('/api/settings', {
        method: 'POST',
        body: JSON.stringify({
          instant_enable: instantEnable,
          instant_temp_subdir: tempSubdir.trim() || '_temp',
          instant_temp_ttl_hours: Math.max(1, Math.min(720, Math.round(Number(ttlHours) || 24))),
          instant_auto_subscribe: autoSubscribe,
        }),
      });
      onToast('Emby 虚拟点播设置已保存并立即生效');
      await onRefresh();
    } catch (err) {
      onToast((err as Error).message, 'error');
    } finally {
      setSaving(false);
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

  return (
    <div className="space-y-6">
      {/* 1. Primary Instant Search Bar & Virtual TMDB Workflow Guide */}
      <section className="rounded-xl border border-slate-200 bg-white p-4 sm:p-6 dark:border-slate-800 dark:bg-slate-900">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0 flex-1 space-y-1">
            <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
              Emby 虚拟搜索点播与另类订阅
            </h2>
            <p className="text-xs leading-relaxed text-slate-500 dark:text-slate-400">
              在 Emby 反代端口直接正常搜索片名（无需任何前缀），搜索结果会自动追加带海报的 TMDB 虚拟条目。打开虚拟条目点击「播放」：有网盘资源则即时转存并 302 原画起播（同时后台自动归档）；若暂无网盘资源，则自动加入 CloudSub 追更订阅并在播放器展示提示画面。
            </p>
          </div>

          <button
            type="button"
            onClick={onGoToEmbyProxySettings}
            className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 transition-colors hover:bg-slate-50 whitespace-nowrap shrink-0 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800"
          >
            302 反代端口
            <ArrowUpRight className="h-3.5 w-3.5" />
          </button>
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
            反代监听：
            <strong
              className={
                proxyStatus?.listening
                  ? 'font-mono tabular-nums text-emerald-600 dark:text-emerald-400'
                  : 'text-amber-600 dark:text-amber-400'
              }
            >
              {proxyStatus?.listening ? `已开启 :${proxyStatus.port}` : '未开启（仅面板/API可用）'}
            </strong>
          </span>
          <span aria-hidden="true">·</span>
          <span className="break-all">
            临时点播库路径：
            <code className="font-mono text-[11px] text-slate-800 dark:text-slate-200">
              {tempFullPath}
            </code>
          </span>
          <span aria-hidden="true">·</span>
          <span>
            外部接口：
            <code className="font-mono text-[11px] text-slate-700 dark:text-slate-300">
              POST /api/ext/instant
            </code>
          </span>
        </div>

        {!proxyStatus?.listening && (
          <div className="mt-3 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-200 bg-amber-50 px-3.5 py-2.5 text-xs text-amber-800 dark:border-amber-900/60 dark:bg-amber-950/40 dark:text-amber-300">
            <span>
              如需在 Emby 正常搜索页直接看到 TMDB 虚拟条目并点播放即刻看片 / 自动订阅，请先启用 Emby 302 反代端口。
            </span>
            <button
              type="button"
              onClick={onGoToEmbyProxySettings}
              className="font-medium underline underline-offset-2 hover:opacity-80 whitespace-nowrap"
            >
              去开启反代端口
            </button>
          </div>
        )}
      </section>

      {/* 2. Direct Instant Settings Panel */}
      <section className="rounded-xl border border-slate-200 bg-white p-4 sm:p-6 dark:border-slate-800 dark:bg-slate-900">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0 flex-1 space-y-1">
            <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
              虚拟点播与临时目录设置
            </h2>
            <p className="text-xs text-slate-500 dark:text-slate-400">
              已彻底取消搜索前缀机制：普通搜索自动注入 TMDB 虚拟结果，仅在你点开虚拟条目并点击「播放」后才执行转存或加入追更，杜绝打字中途误触发。
            </p>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              disabled={cleaningExpired}
              onClick={handleCleanExpired}
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs font-medium text-slate-700 transition-colors hover:bg-slate-50 disabled:opacity-50 whitespace-nowrap dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800"
            >
              <Clock className="h-3.5 w-3.5" />
              {cleaningExpired ? '清理中…' : '清理过期临时'}
            </button>
            <button
              type="button"
              disabled={saving}
              onClick={handleSaveInstantConfig}
              className="inline-flex items-center gap-1.5 rounded-lg bg-slate-900 px-3.5 py-2 text-xs font-medium text-white transition-colors hover:bg-slate-800 disabled:opacity-50 whitespace-nowrap dark:bg-sky-600 dark:hover:bg-sky-500"
            >
              <Save className="h-3.5 w-3.5" />
              {saving ? '保存中…' : '保存点播设置'}
            </button>
          </div>
        </div>

        <div className="mt-5 grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
          <label className="space-y-1.5">
            <span className="text-xs font-medium text-slate-700 dark:text-slate-300">
              Emby 搜索注入 TMDB 虚拟条目
            </span>
            <select
              value={instantEnable ? 'true' : 'false'}
              onChange={(e) => setInstantEnable(e.target.value === 'true')}
              className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs text-slate-900 dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100"
            >
              <option value="true">开启（普通搜索自动追加）</option>
              <option value="false">关闭</option>
            </select>
          </label>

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
              临时目录保留（小时）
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
              有源归档后加入洗版订阅
            </span>
            <select
              value={autoSubscribe ? 'true' : 'false'}
              onChange={(e) => setAutoSubscribe(e.target.value === 'true')}
              className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs text-slate-900 dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100"
            >
              <option value="true">开启（入库后持续追更/洗版）</option>
              <option value="false">关闭（仅单次归档，无源仍自动订阅）</option>
            </select>
          </label>
        </div>

        {autoSubscribe && cfg.done_action !== 'keep' && (
          <p className="mt-3 text-xs text-amber-700 dark:text-amber-400">
            提示：当前系统设置中的完结策略不是「完结后保留低频洗版」，建议在「系统设置 → 匹配与命名」改回「保留低频洗版」以启用自动洗版。
          </p>
        )}
      </section>

      {/* 3. Instant Ingest & Virtual Play Task Queue */}
      <section className="rounded-xl border border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-900">
        <div className="flex flex-col gap-3 border-b border-slate-200 px-4 py-3.5 sm:flex-row sm:items-center sm:justify-between sm:px-6 dark:border-slate-800">
          <div className="flex flex-wrap items-center gap-1 rounded-lg bg-slate-100 p-1 dark:bg-slate-950">
            {(
              [
                { key: 'all', label: '全部', count: counts.all },
                { key: 'active', label: '进行中', count: counts.active },
                { key: 'archived', label: '已归档', count: counts.archived },
                { key: 'subscribed', label: '无源已订阅', count: counts.subscribed },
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

          <div className="flex items-center gap-2">
            <input
              value={listFilterKw}
              onChange={(e) => setListFilterKw(e.target.value)}
              placeholder="筛选片名或路径…"
              className="w-full min-w-0 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs sm:w-48 dark:border-slate-700 dark:bg-slate-950"
            />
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
              在 Emby 反代端口直接搜索片名、点开带有「[点播]」标记的虚拟条目并点击播放，或在上方直接输入片名触发。
            </p>
          </div>
        ) : (
          <div className="divide-y divide-slate-200 dark:divide-slate-800">
            {filteredTasks.map((task) => {
              const statusMeta =
                task.status === 'archived'
                  ? { label: '已归档', cls: 'text-emerald-600 dark:text-emerald-400' }
                  : task.status === 'subscribed'
                    ? { label: '无源 · 已自动订阅', cls: 'text-indigo-600 dark:text-indigo-400' }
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
                Boolean(task.temp_dir_rel || (task.temp_strm_paths && task.temp_strm_paths.length > 0));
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
                        触发 {formatRelative(task.created_at)}
                      </span>
                      {task.query && task.title && task.query !== task.title && (
                        <>
                          <span aria-hidden="true">·</span>
                          <span>请求：{task.query}</span>
                        </>
                      )}
                      {task.sub_id ? (
                        <>
                          <span aria-hidden="true">·</span>
                          <span className="font-mono tabular-nums text-sky-600 dark:text-sky-400">
                            {task.status === 'subscribed' ? `追更订阅 #${task.sub_id}` : `关联订阅 #${task.sub_id}`}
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

                    {task.formal_archive_path && (
                      <div className="font-mono text-[11px] text-slate-400 break-all">
                        正式路径：{task.formal_archive_path}
                      </div>
                    )}
                  </div>

                  <div className="flex flex-wrap items-center gap-2 shrink-0">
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
