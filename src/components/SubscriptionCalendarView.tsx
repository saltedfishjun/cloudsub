import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Calendar as CalendarIcon,
  Check,
  ChevronLeft,
  ChevronRight,
  Copy,
  RefreshCw,
  Rss,
  Sparkles,
} from 'lucide-react';
import { apiRequest } from '../lib/api';
import { addYmdDays, getShanghaiYmd } from '../lib/pollingTier';
import type {
  CalendarEpisodeItem,
  CalendarItemStatus,
  MediaCategory,
  Subscription,
} from '../types/cloudsub';
import { PosterArtwork } from './PosterArtwork';

interface CalendarApiResponse {
  ok: boolean;
  today: string;
  from: string;
  to: string;
  items: CalendarEpisodeItem[];
  stats: {
    total: number;
    archived: number;
    aired_missing: number;
    today: number;
    upcoming: number;
  };
  refreshed_shows?: number;
  ics_token_ready?: boolean;
}

interface SubscriptionCalendarViewProps {
  subs: Subscription[];
  publicUrl?: string;
  extTokenCount?: number;
  onSelectSub: (sub: Subscription) => void;
  onPollSub: (id: number) => Promise<void>;
  onToast: (msg: string, tone?: 'info' | 'error') => void;
}

const WEEKDAY_CN = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
const MON_FIRST_HEADERS = ['周一', '周二', '周三', '周四', '周五', '周六', '周日'];

function parseYmdParts(ymd: string): { y: number; m: number; d: number; weekday: number } {
  const [y, m, d] = ymd.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return { y, m, d, weekday: dt.getUTCDay() };
}

function getMonthRange(year: number, month: number): {
  fromYmd: string;
  toYmd: string;
  gridDays: Array<{ ymd: string; inMonth: boolean; dayNum: number }>;
} {
  const firstDay = new Date(Date.UTC(year, month - 1, 1));
  const lastDay = new Date(Date.UTC(year, month, 0));
  const firstDowMon = (firstDay.getUTCDay() + 6) % 7; // 0=Mon..6=Sun
  const totalDays = lastDay.getUTCDate();
  const totalCells = Math.ceil((firstDowMon + totalDays) / 7) * 7;

  const gridDays: Array<{ ymd: string; inMonth: boolean; dayNum: number }> = [];
  const startDate = new Date(Date.UTC(year, month - 1, 1 - firstDowMon));
  for (let i = 0; i < totalCells; i++) {
    const dt = new Date(startDate.getTime() + i * 86_400_000);
    const yy = dt.getUTCFullYear();
    const mm = dt.getUTCMonth() + 1;
    const dd = dt.getUTCDate();
    const ymd = `${yy}-${String(mm).padStart(2, '0')}-${String(dd).padStart(2, '0')}`;
    gridDays.push({ ymd, inMonth: mm === month && yy === year, dayNum: dd });
  }
  return {
    fromYmd: gridDays[0].ymd,
    toYmd: gridDays[gridDays.length - 1].ymd,
    gridDays,
  };
}

function getStatusBadgeConfig(item: CalendarEpisodeItem): {
  label: string;
  cls: string;
} {
  switch (item.status) {
    case 'archived':
      return {
        label: '已入库',
        cls: 'border-emerald-200 bg-emerald-50 text-emerald-700 dark:border-emerald-500/30 dark:bg-emerald-500/15 dark:text-emerald-300',
      };
    case 'aired_missing': {
      const daysAgo = Math.abs(item.days_diff);
      return {
        label: daysAgo > 0 ? `已播待抓 · ${daysAgo}天前` : '已播待抓',
        cls: 'border-amber-300 bg-amber-50 text-amber-800 dark:border-amber-500/40 dark:bg-amber-500/15 dark:text-amber-300',
      };
    }
    case 'today':
      return {
        label: '今日更新',
        cls: 'border-sky-300 bg-sky-50 text-sky-700 dark:border-sky-500/40 dark:bg-sky-500/15 dark:text-sky-300',
      };
    case 'upcoming':
    default:
      return {
        label: item.days_diff > 0 ? `即将播出 · ${item.days_diff}天后` : '即将播出',
        cls: 'border-slate-200 bg-slate-100 text-slate-600 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-300',
      };
  }
}

export function SubscriptionCalendarView({
  subs,
  publicUrl,
  extTokenCount = 0,
  onSelectSub,
  onPollSub,
  onToast,
}: SubscriptionCalendarViewProps) {
  const initialToday = useMemo(() => getShanghaiYmd(), []);
  const initialParts = useMemo(() => parseYmdParts(initialToday), [initialToday]);

  const [calMode, setCalMode] = useState<'week' | 'month'>('week');
  const [statusFilter, setStatusFilter] = useState<'all' | 'unarchived'>('all');
  const [categoryFilter, setCategoryFilter] = useState<'all' | MediaCategory>('all');
  const [monthCursor, setMonthCursor] = useState<{ year: number; month: number }>({
    year: initialParts.y,
    month: initialParts.m,
  });
  const [selectedMonthDay, setSelectedMonthDay] = useState<string>(initialToday);
  const [todayYmd, setTodayYmd] = useState<string>(initialToday);
  const [items, setItems] = useState<CalendarEpisodeItem[]>([]);
  const [stats, setStats] = useState({
    total: 0,
    archived: 0,
    aired_missing: 0,
    today: 0,
    upcoming: 0,
  });
  const [icsTokenReady, setIcsTokenReady] = useState<boolean>(extTokenCount > 0);
  const [loading, setLoading] = useState<boolean>(true);
  const [refreshing, setRefreshing] = useState<boolean>(false);
  const [pollingSubId, setPollingSubId] = useState<number | null>(null);
  const [icsOpen, setIcsOpen] = useState<boolean>(false);
  const [copiedIcs, setCopiedIcs] = useState<boolean>(false);

  const subById = useMemo(() => {
    const map = new Map<number, Subscription>();
    for (const s of subs) map.set(s.id, s);
    return map;
  }, [subs]);

  const monthGrid = useMemo(
    () => getMonthRange(monthCursor.year, monthCursor.month),
    [monthCursor.year, monthCursor.month]
  );

  const rangeBounds = useMemo(() => {
    if (calMode === 'week') {
      return {
        fromYmd: addYmdDays(todayYmd, -3),
        toYmd: addYmdDays(todayYmd, 10),
      };
    }
    return {
      fromYmd: monthGrid.fromYmd,
      toYmd: monthGrid.toYmd,
    };
  }, [calMode, todayYmd, monthGrid.fromYmd, monthGrid.toYmd]);

  const loadCalendar = useCallback(
    async (opts?: { forceRefresh?: boolean }) => {
      if (opts?.forceRefresh) setRefreshing(true);
      else setLoading(true);
      try {
        const qs = new URLSearchParams({
          from: rangeBounds.fromYmd,
          to: rangeBounds.toYmd,
          status: statusFilter,
          category: categoryFilter,
        });
        if (opts?.forceRefresh) qs.set('refresh', '1');
        const res = await apiRequest<CalendarApiResponse>(`/api/calendar?${qs.toString()}`);
        if (res.today) setTodayYmd(res.today);
        setItems(res.items || []);
        if (res.stats) setStats(res.stats);
        if (typeof res.ics_token_ready === 'boolean') setIcsTokenReady(res.ics_token_ready);
        if (opts?.forceRefresh) {
          onToast(
            res.refreshed_shows
              ? `已刷新 ${res.refreshed_shows} 部剧集的 TMDB 排期缓存`
              : '排期已是最新状态'
          );
        }
      } catch (err) {
        onToast(`加载追更日历失败：${(err as Error).message}`, 'error');
      } finally {
        setLoading(false);
        setRefreshing(false);
      }
    },
    [rangeBounds.fromYmd, rangeBounds.toYmd, statusFilter, categoryFilter, onToast]
  );

  useEffect(() => {
    void loadCalendar();
  }, [loadCalendar]);

  const itemsByDate = useMemo(() => {
    const map = new Map<string, CalendarEpisodeItem[]>();
    for (const item of items) {
      const list = map.get(item.air_date) || [];
      list.push(item);
      map.set(item.air_date, list);
    }
    return map;
  }, [items]);

  const weekDates = useMemo(() => {
    const days: string[] = [];
    for (let offset = -3; offset <= 10; offset++) {
      days.push(addYmdDays(todayYmd, offset));
    }
    return days;
  }, [todayYmd]);

  const handleOpenCard = (item: CalendarEpisodeItem) => {
    const matched = subById.get(item.sub_id);
    if (matched) {
      onSelectSub(matched);
    }
  };

  const handlePollItem = async (e: React.MouseEvent, item: CalendarEpisodeItem) => {
    e.stopPropagation();
    setPollingSubId(item.sub_id);
    try {
      await onPollSub(item.sub_id);
      await loadCalendar();
    } finally {
      setPollingSubId(null);
    }
  };

  const icsBaseOrigin =
    (publicUrl || '').trim().replace(/\/+$/, '') ||
    (typeof window !== 'undefined' ? window.location.origin : '');
  const icsTemplateUrl = `${icsBaseOrigin}/api/calendar.ics?token=你的只读ro_Token`;

  const handleCopyIcs = async () => {
    try {
      await navigator.clipboard.writeText(icsTemplateUrl);
      setCopiedIcs(true);
      onToast('已复制 .ics 订阅链接模板（请替换其中的只读 Token）');
      setTimeout(() => setCopiedIcs(false), 2000);
    } catch {
      onToast('复制失败，请手动选中复制', 'error');
    }
  };

  const stepMonth = (delta: number) => {
    setMonthCursor((prev) => {
      const next = new Date(Date.UTC(prev.year, prev.month - 1 + delta, 1));
      return { year: next.getUTCFullYear(), month: next.getUTCMonth() + 1 };
    });
  };

  const renderEpisodeCard = (item: CalendarEpisodeItem) => {
    const badge = getStatusBadgeConfig(item);
    const isPolling = pollingSubId === item.sub_id;
    const showQuickPoll = item.status === 'aired_missing' || item.status === 'today' || item.status === 'upcoming';
    return (
      <div
        key={item.id}
        onClick={() => handleOpenCard(item)}
        className="group flex cursor-pointer items-center gap-3 rounded-xl border border-slate-200 bg-white p-3 transition-colors hover:border-sky-300 hover:bg-slate-50/70 dark:border-slate-800 dark:bg-slate-900 dark:hover:border-sky-500/40 dark:hover:bg-slate-800/50"
      >
        <PosterArtwork
          src={item.poster}
          title={item.title}
          mediaType={item.media_type}
          compact
          className="aspect-[3/4] w-12 shrink-0 rounded-md border border-slate-200 dark:border-slate-800"
        />
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <span className="truncate text-sm font-semibold text-slate-900 dark:text-slate-100">
              {item.title}
            </span>
            <span className="rounded bg-slate-100 px-1.5 py-0.5 font-mono text-[11px] font-semibold text-slate-700 dark:bg-slate-800 dark:text-slate-200">
              {item.ep_label}
            </span>
            <span className={`rounded border px-1.5 py-0.5 text-[11px] font-medium ${badge.cls}`}>
              {badge.label}
            </span>
          </div>
          <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-slate-500 dark:text-slate-400">
            <span>{item.category}</span>
            <span aria-hidden="true">·</span>
            <span className="font-mono tabular-nums">{item.air_date}</span>
            {item.ep_title && (
              <>
                <span aria-hidden="true">·</span>
                <span className="truncate max-w-xs">{item.ep_title}</span>
              </>
            )}
            {item.status !== 'archived' && item.polling_tier_label && (
              <>
                <span aria-hidden="true">·</span>
                <span className="text-[11px] text-slate-400 dark:text-slate-500">
                  {item.polling_tier_label}
                </span>
              </>
            )}
          </div>
        </div>
        {showQuickPoll && (
          <button
            type="button"
            disabled={isPolling}
            onClick={(e) => void handlePollItem(e, item)}
            className={`inline-flex shrink-0 items-center gap-1 rounded-lg border px-2.5 py-1.5 text-xs font-medium transition-colors whitespace-nowrap disabled:opacity-50 ${
              item.status === 'aired_missing' || item.status === 'today'
                ? 'border-sky-200 bg-sky-50 text-sky-700 hover:bg-sky-100 dark:border-sky-500/30 dark:bg-sky-500/15 dark:text-sky-300 dark:hover:bg-sky-500/25'
                : 'border-slate-200 bg-white text-slate-600 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-300 dark:hover:bg-slate-700'
            }`}
            title="忽略分层冷却，立即执行 PanSou 巡检"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${isPolling ? 'animate-spin' : ''}`} />
            立即轮询
          </button>
        )}
      </div>
    );
  };

  const monthDotCls: Record<CalendarItemStatus, string> = {
    archived: 'bg-emerald-50 text-emerald-700 border-emerald-200 dark:bg-emerald-500/15 dark:text-emerald-300 dark:border-emerald-500/30',
    aired_missing: 'bg-amber-50 text-amber-800 border-amber-300 dark:bg-amber-500/15 dark:text-amber-300 dark:border-amber-500/40',
    today: 'bg-sky-50 text-sky-700 border-sky-300 dark:bg-sky-500/15 dark:text-sky-300 dark:border-sky-500/40',
    upcoming: 'bg-slate-100 text-slate-600 border-slate-200 dark:bg-slate-800 dark:text-slate-300 dark:border-slate-700',
  };

  return (
    <div className="space-y-4">
      {/* Calendar Toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-slate-200 bg-white p-3.5 dark:border-slate-800 dark:bg-slate-900">
        <div className="flex flex-wrap items-center gap-2">
          {/* Week / Month Toggle */}
          <div className="inline-flex rounded-lg bg-slate-100 p-0.5 dark:bg-slate-800">
            <button
              type="button"
              onClick={() => setCalMode('week')}
              className={`rounded-md px-3 py-1.5 text-xs font-medium transition-colors ${
                calMode === 'week'
                  ? 'bg-white text-slate-900 shadow-xs dark:bg-slate-900 dark:text-slate-50'
                  : 'text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-100'
              }`}
            >
              周视图（近 14 天）
            </button>
            <button
              type="button"
              onClick={() => setCalMode('month')}
              className={`rounded-md px-3 py-1.5 text-xs font-medium transition-colors ${
                calMode === 'month'
                  ? 'bg-white text-slate-900 shadow-xs dark:bg-slate-900 dark:text-slate-50'
                  : 'text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-100'
              }`}
            >
              月视图
            </button>
          </div>

          {calMode === 'month' && (
            <div className="flex items-center gap-1">
              <button
                type="button"
                onClick={() => stepMonth(-1)}
                className="rounded-lg border border-slate-200 bg-white p-1.5 text-slate-600 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-300"
                aria-label="上个月"
              >
                <ChevronLeft className="h-4 w-4" />
              </button>
              <span className="min-w-[92px] text-center font-mono text-xs font-semibold text-slate-800 dark:text-slate-100">
                {monthCursor.year}年{String(monthCursor.month).padStart(2, '0')}月
              </span>
              <button
                type="button"
                onClick={() => stepMonth(1)}
                className="rounded-lg border border-slate-200 bg-white p-1.5 text-slate-600 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-300"
                aria-label="下个月"
              >
                <ChevronRight className="h-4 w-4" />
              </button>
              <button
                type="button"
                onClick={() => {
                  const p = parseYmdParts(todayYmd);
                  setMonthCursor({ year: p.y, month: p.m });
                  setSelectedMonthDay(todayYmd);
                }}
                className="ml-1 rounded-lg border border-slate-200 bg-white px-2.5 py-1 text-xs font-medium text-slate-600 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-300"
              >
                今天
              </button>
            </div>
          )}

          {/* Status & Category Filters */}
          <select
            value={statusFilter}
            onChange={(e) => setStatusFilter(e.target.value as 'all' | 'unarchived')}
            aria-label="日历状态筛选"
            className="rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-700 focus:border-sky-500 focus:outline-none dark:border-slate-700 dark:bg-slate-950 dark:text-slate-200"
          >
            <option value="all">全部状态 ({stats.total})</option>
            <option value="unarchived">仅看未入库 ({stats.aired_missing + stats.today + stats.upcoming})</option>
          </select>

          <select
            value={categoryFilter}
            onChange={(e) => setCategoryFilter(e.target.value as 'all' | MediaCategory)}
            aria-label="日历分类筛选"
            className="rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-700 focus:border-sky-500 focus:outline-none dark:border-slate-700 dark:bg-slate-950 dark:text-slate-200"
          >
            <option value="all">全部分类</option>
            <option value="剧集">剧集</option>
            <option value="动漫">动漫</option>
            <option value="电影">电影</option>
            <option value="纪录片">纪录片</option>
          </select>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => setIcsOpen((v) => !v)}
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700"
          >
            <Rss className="h-3.5 w-3.5 text-sky-600 dark:text-sky-400" />
            .ics 订阅
          </button>
          <button
            type="button"
            disabled={refreshing}
            onClick={() => void loadCalendar({ forceRefresh: true })}
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${refreshing ? 'animate-spin' : ''}`} />
            {refreshing ? '正在刷新 TMDB 排期…' : '刷新排期'}
          </button>
        </div>
      </div>

      {/* Summary Pills */}
      <div className="flex flex-wrap items-center gap-2 text-xs">
        <span className="inline-flex items-center gap-1.5 rounded-full border border-sky-200 bg-sky-50 px-2.5 py-1 font-medium text-sky-700 dark:border-sky-500/30 dark:bg-sky-500/10 dark:text-sky-300">
          今日更新 {stats.today}
        </span>
        <span className="inline-flex items-center gap-1.5 rounded-full border border-amber-200 bg-amber-50 px-2.5 py-1 font-medium text-amber-800 dark:border-amber-500/30 dark:bg-amber-500/10 dark:text-amber-300">
          已播待抓 {stats.aired_missing}
        </span>
        <span className="inline-flex items-center gap-1.5 rounded-full border border-emerald-200 bg-emerald-50 px-2.5 py-1 font-medium text-emerald-700 dark:border-emerald-500/30 dark:bg-emerald-500/10 dark:text-emerald-300">
          已入库 {stats.archived}
        </span>
        <span className="inline-flex items-center gap-1.5 rounded-full border border-slate-200 bg-slate-50 px-2.5 py-1 font-medium text-slate-600 dark:border-slate-700 dark:bg-slate-800/80 dark:text-slate-300">
          即将播出 {stats.upcoming}
        </span>
      </div>

      {/* Optional .ics Subscription Banner */}
      {icsOpen && (
        <div className="rounded-xl border border-sky-200 bg-sky-50/60 p-4 text-xs dark:border-sky-500/30 dark:bg-sky-950/30">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="font-semibold text-slate-900 dark:text-slate-100">
              标准 iCalendar (.ics) 追更订阅地址（支持 Apple 日历 / Google 日历 / Outlook）
            </div>
            <button
              type="button"
              onClick={() => void handleCopyIcs()}
              className="inline-flex items-center gap-1 rounded-md bg-slate-900 px-2.5 py-1 text-xs font-medium text-white hover:bg-slate-800 dark:bg-sky-600 dark:hover:bg-sky-500"
            >
              {copiedIcs ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
              {copiedIcs ? '已复制' : '复制地址模板'}
            </button>
          </div>
          <code className="mt-2 block overflow-x-auto rounded-lg border border-sky-200/80 bg-white px-3 py-2 font-mono text-[11px] text-slate-700 dark:border-slate-700 dark:bg-slate-950 dark:text-slate-300">
            {icsTemplateUrl}
          </code>
          <p className="mt-2 text-[11px] text-slate-600 dark:text-slate-400">
            复用对外只读 Token（<code>ro_</code> 前缀）校验权限。
            {!icsTokenReady
              ? ' 当前尚未生成对外 API Token，请前往「系统设置 → 外部 API」生成一枚只读 Token 后填入链接。'
              : ' 当前已配置对外 API Token，将只读 Token 替换到 URL 的 token 参数即可订阅。'}
          </p>
        </div>
      )}

      {/* Body */}
      {loading ? (
        <div className="rounded-xl border border-slate-200 bg-white py-16 text-center text-sm text-slate-500 dark:border-slate-800 dark:bg-slate-900 dark:text-slate-400">
          正在加载追更日历…
        </div>
      ) : calMode === 'week' ? (
        <div className="space-y-3">
          {items.length === 0 ? (
            <div className="rounded-xl border border-slate-200 bg-white py-14 text-center dark:border-slate-800 dark:bg-slate-900">
              <CalendarIcon className="mx-auto h-8 w-8 text-slate-300 dark:text-slate-600" />
              <p className="mt-2 text-sm font-medium text-slate-900 dark:text-slate-100">
                近 14 天暂无匹配的排期更新
              </p>
              <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
                点击右上角「刷新排期」拉取连载中订阅的 TMDB 当季播出表，或切换「月视图」查看更远排期。
              </p>
            </div>
          ) : (
            weekDates.map((ymd) => {
              const dayItems = itemsByDate.get(ymd) || [];
              const isToday = ymd === todayYmd;
              if (dayItems.length === 0 && !isToday) return null;
              const parts = parseYmdParts(ymd);
              const weekdayLabel = WEEKDAY_CN[parts.weekday];
              return (
                <div
                  key={ymd}
                  className={`rounded-xl border p-3.5 ${
                    isToday
                      ? 'border-sky-300 bg-sky-50/40 ring-1 ring-sky-200/80 dark:border-sky-500/50 dark:bg-sky-950/20 dark:ring-sky-500/20'
                      : 'border-slate-200 bg-slate-50/40 dark:border-slate-800 dark:bg-slate-900/40'
                  }`}
                >
                  <div className="mb-2.5 flex items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <span className="font-mono text-xs font-semibold text-slate-900 dark:text-slate-100">
                        {parts.m}月{parts.d}日
                      </span>
                      <span className="text-xs text-slate-500 dark:text-slate-400">
                        {weekdayLabel}
                      </span>
                      {isToday && (
                        <span className="inline-flex items-center gap-1 rounded-full bg-sky-600 px-2 py-0.5 text-[11px] font-medium text-white">
                          <Sparkles className="h-3 w-3" />
                          今天
                        </span>
                      )}
                    </div>
                    <span className="text-[11px] text-slate-500 dark:text-slate-400">
                      {dayItems.length > 0 ? `${dayItems.length} 项更新` : '今日暂无排期'}
                    </span>
                  </div>
                  {dayItems.length > 0 ? (
                    <div className="grid gap-2.5 md:grid-cols-2">
                      {dayItems.map((it) => renderEpisodeCard(it))}
                    </div>
                  ) : (
                    <div className="rounded-lg border border-dashed border-sky-200/80 bg-white/70 px-3 py-4 text-center text-xs text-slate-500 dark:border-sky-800/40 dark:bg-slate-900/40 dark:text-slate-400">
                      今天暂无订阅剧集计划播出
                    </div>
                  )}
                </div>
              );
            })
          )}
        </div>
      ) : (
        /* Month Grid View */
        <div className="space-y-4">
          <div className="overflow-hidden rounded-xl border border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-900">
            <div className="grid grid-cols-7 border-b border-slate-200 bg-slate-50 text-center text-[11px] font-semibold text-slate-500 dark:border-slate-800 dark:bg-slate-950/60 dark:text-slate-400">
              {MON_FIRST_HEADERS.map((h) => (
                <div key={h} className="py-2">
                  {h}
                </div>
              ))}
            </div>
            <div className="grid grid-cols-7 divide-x divide-y divide-slate-200 dark:divide-slate-800">
              {monthGrid.gridDays.map((cell) => {
                const dayItems = itemsByDate.get(cell.ymd) || [];
                const isToday = cell.ymd === todayYmd;
                const isSelected = cell.ymd === selectedMonthDay;
                return (
                  <div
                    key={cell.ymd}
                    onClick={() => setSelectedMonthDay(cell.ymd)}
                    className={`min-h-[88px] cursor-pointer p-1.5 transition-colors ${
                      !cell.inMonth
                        ? 'bg-slate-50/70 text-slate-400 dark:bg-slate-950/40 dark:text-slate-600'
                        : isSelected
                          ? 'bg-sky-50/60 dark:bg-sky-950/30'
                          : 'hover:bg-slate-50/70 dark:hover:bg-slate-800/30'
                    }`}
                  >
                    <div className="mb-1 flex items-center justify-between">
                      <span
                        className={`inline-flex h-5 w-5 items-center justify-center rounded-full font-mono text-[11px] font-semibold ${
                          isToday
                            ? 'bg-sky-600 text-white'
                            : cell.inMonth
                              ? 'text-slate-700 dark:text-slate-200'
                              : 'text-slate-400 dark:text-slate-600'
                        }`}
                      >
                        {cell.dayNum}
                      </span>
                      {dayItems.length > 0 && (
                        <span className="font-mono text-[10px] text-slate-400">
                          {dayItems.length}
                        </span>
                      )}
                    </div>
                    <div className="space-y-1">
                      {dayItems.slice(0, 3).map((it) => (
                        <button
                          key={it.id}
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            handleOpenCard(it);
                          }}
                          className={`block w-full truncate rounded border px-1 py-0.5 text-left text-[10px] font-medium ${monthDotCls[it.status]}`}
                          title={`${it.title} ${it.ep_label}`}
                        >
                          {it.title} {it.ep_label}
                        </button>
                      ))}
                      {dayItems.length > 3 && (
                        <div className="px-1 text-[10px] text-slate-400">
                          +{dayItems.length - 3} 项…
                        </div>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          </div>

          {/* Selected Month Day Detail Drawer */}
          <div className="rounded-xl border border-slate-200 bg-white p-4 dark:border-slate-800 dark:bg-slate-900">
            <div className="mb-3 flex items-center justify-between">
              <div className="text-xs font-semibold text-slate-900 dark:text-slate-100">
                {selectedMonthDay} 排期详情（{(itemsByDate.get(selectedMonthDay) || []).length} 项）
              </div>
            </div>
            {(itemsByDate.get(selectedMonthDay) || []).length === 0 ? (
              <div className="py-6 text-center text-xs text-slate-500 dark:text-slate-400">
                该日期暂无订阅更新排期
              </div>
            ) : (
              <div className="grid gap-2.5 md:grid-cols-2">
                {(itemsByDate.get(selectedMonthDay) || []).map((it) => renderEpisodeCard(it))}
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
