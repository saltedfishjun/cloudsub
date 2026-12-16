import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  AlertTriangle,
  Calendar as CalendarIcon,
  CalendarClock,
  CalendarDays,
  Check,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  Clock,
  Columns3,
  Copy,
  Filter,
  LayoutGrid,
  RefreshCw,
  RotateCcw,
  Rss,
  Sparkles,
  X,
} from 'lucide-react';
import { apiRequest } from '../lib/api';
import { copyTextToClipboard } from '../lib/clipboard';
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
  refresh_queued?: boolean;
  refresh_running?: boolean;
  refresh_reason?: 'queued' | 'already_running' | 'up_to_date' | 'no_tmdb_key';
  last_refresh_at?: number;
  cache_coverage?: {
    cached_shows: number;
    fresh_shows: number;
    eligible_active: number;
    total_active: number;
    missing_or_stale: number;
  };
  ics_token_ready?: boolean;
}

export interface SubscriptionCalendarViewProps {
  subs: Subscription[];
  publicUrl?: string;
  extTokenCount?: number;
  onSelectSub: (sub: Subscription) => void;
  onPollSub: (id: number) => Promise<void>;
  onGoToSubs?: () => void;
  onGoToRankings?: () => void;
  onToast: (msg: string, tone?: 'info' | 'error') => void;
}

const WEEKDAY_CN = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
const MON_FIRST_HEADERS = ['周一', '周二', '周三', '周四', '周五', '周六', '周日'];
const MAX_MONTH_CHIPS = 3;

function parseYmdParts(ymd: string): { y: number; m: number; d: number; weekday: number } {
  const [y, m, d] = ymd.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return { y, m, d, weekday: dt.getUTCDay() };
}

/** Returns the Monday (YYYY-MM-DD) of the ISO week containing `ymd`. */
function getWeekMondayYmd(ymd: string): string {
  const { weekday } = parseYmdParts(ymd);
  const offsetFromMon = (weekday + 6) % 7; // Mon=0..Sun=6
  return addYmdDays(ymd, -offsetFromMon);
}

function getMonthRange(year: number, month: number): {
  fromYmd: string;
  toYmd: string;
  gridDays: Array<{ ymd: string; inMonth: boolean; dayNum: number; monthNum: number; weekday: number }>;
} {
  const firstDay = new Date(Date.UTC(year, month - 1, 1));
  const lastDay = new Date(Date.UTC(year, month, 0));
  const firstDowMon = (firstDay.getUTCDay() + 6) % 7; // 0=Mon..6=Sun
  const totalDays = lastDay.getUTCDate();
  const totalCells = Math.ceil((firstDowMon + totalDays) / 7) * 7;

  const gridDays: Array<{
    ymd: string;
    inMonth: boolean;
    dayNum: number;
    monthNum: number;
    weekday: number;
  }> = [];
  const startDate = new Date(Date.UTC(year, month - 1, 1 - firstDowMon));
  for (let i = 0; i < totalCells; i++) {
    const dt = new Date(startDate.getTime() + i * 86_400_000);
    const yy = dt.getUTCFullYear();
    const mm = dt.getUTCMonth() + 1;
    const dd = dt.getUTCDate();
    const ymd = `${yy}-${String(mm).padStart(2, '0')}-${String(dd).padStart(2, '0')}`;
    gridDays.push({
      ymd,
      inMonth: mm === month && yy === year,
      dayNum: dd,
      monthNum: mm,
      weekday: dt.getUTCDay(),
    });
  }
  return {
    fromYmd: gridDays[0].ymd,
    toYmd: gridDays[gridDays.length - 1].ymd,
    gridDays,
  };
}

function getStatusVisual(item: CalendarEpisodeItem): {
  label: string;
  shortLabel: string;
  badgeCls: string;
  accentBarCls: string;
  cardSurfaceCls: string;
  chipCls: string;
  dotCls: string;
} {
  switch (item.status) {
    case 'archived':
      return {
        label: '已入库',
        shortLabel: '已入库',
        badgeCls:
          'border-emerald-200/90 bg-emerald-50 text-emerald-700 dark:border-emerald-500/35 dark:bg-emerald-500/15 dark:text-emerald-300',
        accentBarCls: 'border-l-emerald-500 dark:border-l-emerald-400',
        cardSurfaceCls:
          'border-emerald-200/75 bg-emerald-50/20 hover:border-emerald-300 hover:bg-emerald-50/45 dark:border-emerald-500/20 dark:bg-emerald-950/15 dark:hover:border-emerald-500/40 dark:hover:bg-emerald-950/30',
        chipCls:
          'border-emerald-200/80 bg-emerald-50/90 text-emerald-800 hover:bg-emerald-100 dark:border-emerald-500/30 dark:bg-emerald-500/15 dark:text-emerald-200 dark:hover:bg-emerald-500/25',
        dotCls: 'bg-emerald-500',
      };
    case 'aired_missing': {
      const daysAgo = Math.abs(item.days_diff);
      return {
        label: daysAgo > 0 ? `已播待抓 · 已过 ${daysAgo} 天` : '已播待抓',
        shortLabel: daysAgo > 0 ? `已播 ${daysAgo} 天` : '已播待抓',
        badgeCls:
          'border-amber-300/90 bg-amber-50 text-amber-800 dark:border-amber-500/40 dark:bg-amber-500/15 dark:text-amber-300',
        accentBarCls: 'border-l-amber-500 dark:border-l-amber-400',
        cardSurfaceCls:
          'border-amber-200/85 bg-amber-50/25 hover:border-amber-300 hover:bg-amber-50/50 dark:border-amber-500/25 dark:bg-amber-950/15 dark:hover:border-amber-500/45 dark:hover:bg-amber-950/30',
        chipCls:
          'border-amber-300/80 bg-amber-50/95 text-amber-900 hover:bg-amber-100 dark:border-amber-500/35 dark:bg-amber-500/15 dark:text-amber-200 dark:hover:bg-amber-500/25',
        dotCls: 'bg-amber-500',
      };
    }
    case 'today':
      return {
        label: '今日更新',
        shortLabel: '今日更新',
        badgeCls:
          'border-sky-300/90 bg-sky-50 text-sky-700 dark:border-sky-500/40 dark:bg-sky-500/15 dark:text-sky-300',
        accentBarCls: 'border-l-sky-500 dark:border-l-sky-400',
        cardSurfaceCls:
          'border-sky-200/90 bg-sky-50/30 hover:border-sky-300 hover:bg-sky-50/55 dark:border-sky-500/30 dark:bg-sky-950/20 dark:hover:border-sky-500/50 dark:hover:bg-sky-950/35',
        chipCls:
          'border-sky-300/80 bg-sky-50/95 text-sky-800 hover:bg-sky-100 dark:border-sky-500/35 dark:bg-sky-500/15 dark:text-sky-200 dark:hover:bg-sky-500/25',
        dotCls: 'bg-sky-500',
      };
    case 'upcoming':
    default: {
      const daysAhead = item.days_diff;
      return {
        label: daysAhead > 0 ? `即将播出 · ${daysAhead} 天后` : '即将播出',
        shortLabel: daysAhead > 0 ? `${daysAhead} 天后` : '即将播出',
        badgeCls:
          'border-slate-200 bg-slate-100/90 text-slate-600 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-300',
        accentBarCls: 'border-l-slate-300 dark:border-l-slate-600',
        cardSurfaceCls:
          'border-slate-200/90 bg-white hover:border-slate-300 hover:bg-slate-50/80 dark:border-slate-800 dark:bg-slate-900 dark:hover:border-slate-700 dark:hover:bg-slate-800/60',
        chipCls:
          'border-slate-200/90 bg-slate-100/80 text-slate-700 hover:bg-slate-200/80 dark:border-slate-700 dark:bg-slate-800/90 dark:text-slate-300 dark:hover:bg-slate-700/80',
        dotCls: 'bg-slate-400 dark:bg-slate-500',
      };
    }
  }
}

function StatusMiniIcon({ status, className = 'h-3 w-3 shrink-0' }: { status: CalendarItemStatus; className?: string }) {
  switch (status) {
    case 'archived':
      return <CheckCircle2 className={className} />;
    case 'aired_missing':
      return <Clock className={className} />;
    case 'today':
      return <Sparkles className={className} />;
    case 'upcoming':
    default:
      return <CalendarClock className={className} />;
  }
}

export function SubscriptionCalendarView({
  subs,
  publicUrl,
  extTokenCount = 0,
  onSelectSub,
  onPollSub,
  onGoToSubs,
  onGoToRankings,
  onToast,
}: SubscriptionCalendarViewProps) {
  const initialToday = useMemo(() => getShanghaiYmd(), []);
  const initialParts = useMemo(() => parseYmdParts(initialToday), [initialToday]);
  const initialMonday = useMemo(() => getWeekMondayYmd(initialToday), [initialToday]);

  const [calMode, setCalMode] = useState<'week' | 'month'>('week');
  const [statusFilter, setStatusFilter] = useState<'all' | 'unarchived'>('all');
  const [categoryFilter, setCategoryFilter] = useState<'all' | MediaCategory>('all');
  const [weekStartYmd, setWeekStartYmd] = useState<string>(initialMonday);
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
  const [bgRefreshing, setBgRefreshing] = useState<boolean>(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [pollingSubIds, setPollingSubIds] = useState<Set<number>>(() => new Set());
  const [icsOpen, setIcsOpen] = useState<boolean>(false);
  const [copiedIcs, setCopiedIcs] = useState<boolean>(false);

  const requestSeqRef = useRef(0);
  const bgPollTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const monthDetailRef = useRef<HTMLDivElement | null>(null);

  const subById = useMemo(() => {
    const map = new Map<number, Subscription>();
    for (const s of subs) map.set(s.id, s);
    return map;
  }, [subs]);

  const weekDates = useMemo(() => {
    const days: string[] = [];
    for (let offset = 0; offset < 7; offset++) {
      days.push(addYmdDays(weekStartYmd, offset));
    }
    return days;
  }, [weekStartYmd]);

  const weekEndYmd = weekDates[6];

  const monthGrid = useMemo(
    () => getMonthRange(monthCursor.year, monthCursor.month),
    [monthCursor.year, monthCursor.month]
  );

  const rangeBounds = useMemo(() => {
    if (calMode === 'week') {
      return {
        fromYmd: weekStartYmd,
        toYmd: weekEndYmd,
      };
    }
    return {
      fromYmd: monthGrid.fromYmd,
      toYmd: monthGrid.toYmd,
    };
  }, [calMode, weekStartYmd, weekEndYmd, monthGrid.fromYmd, monthGrid.toYmd]);

  const clearBgPollTimer = useCallback(() => {
    if (bgPollTimerRef.current !== null) {
      clearTimeout(bgPollTimerRef.current);
      bgPollTimerRef.current = null;
    }
  }, []);

  const loadCalendar = useCallback(
    async (opts?: { forceRefresh?: boolean; silent?: boolean; bgPollAttempt?: number }) => {
      const seq = ++requestSeqRef.current;
      clearBgPollTimer();
      if (opts?.forceRefresh) {
        setRefreshing(true);
      } else if (!opts?.silent) {
        setLoading(true);
      }
      setLoadError(null);
      try {
        const qs = new URLSearchParams({
          from: rangeBounds.fromYmd,
          to: rangeBounds.toYmd,
          status: statusFilter,
          category: categoryFilter,
        });
        if (opts?.forceRefresh) qs.set('refresh', '1');
        const res = await apiRequest<CalendarApiResponse>(`/api/calendar?${qs.toString()}`);
        if (seq !== requestSeqRef.current) return;
        if (res.today) setTodayYmd(res.today);
        setItems(res.items || []);
        if (res.stats) setStats(res.stats);
        if (typeof res.ics_token_ready === 'boolean') setIcsTokenReady(res.ics_token_ready);

        const isBgActive = Boolean(res.refresh_queued || res.refresh_running);
        setBgRefreshing(isBgActive);

        if (opts?.forceRefresh) {
          if (res.refresh_queued) {
            onToast('已触发后台刷新，稍后将自动更新排期');
          } else if (res.refresh_running) {
            onToast('后台排期刷新正在进行中，稍后将自动更新');
          } else if (res.refresh_reason === 'no_tmdb_key') {
            onToast('未配置 TMDB API Key，当前展示本地缓存排期');
          } else {
            onToast('排期缓存已是最新状态');
          }
        }

        // Gently follow up via short silent cache read while background TMDB refresh is running
        const attempt = opts?.bgPollAttempt ?? 0;
        const maxFollowUps = opts?.forceRefresh ? 3 : 2;
        if (isBgActive && attempt < maxFollowUps) {
          bgPollTimerRef.current = setTimeout(() => {
            bgPollTimerRef.current = null;
            if (seq === requestSeqRef.current) {
              void loadCalendar({ silent: true, bgPollAttempt: attempt + 1 });
            }
          }, 3000);
        }
      } catch (err) {
        if (seq !== requestSeqRef.current) return;
        const msg = (err as Error).message || '网络请求异常';
        setLoadError(msg);
        if (!opts?.silent) {
          onToast(`加载追更日历失败：${msg}`, 'error');
        }
      } finally {
        if (seq === requestSeqRef.current) {
          setLoading(false);
          setRefreshing(false);
        }
      }
    },
    [rangeBounds.fromYmd, rangeBounds.toYmd, statusFilter, categoryFilter, onToast, clearBgPollTimer]
  );

  useEffect(() => {
    void loadCalendar();
    return () => {
      clearBgPollTimer();
    };
  }, [loadCalendar, clearBgPollTimer]);

  const itemsByDate = useMemo(() => {
    const map = new Map<string, CalendarEpisodeItem[]>();
    for (const item of items) {
      const list = map.get(item.air_date) || [];
      list.push(item);
      map.set(item.air_date, list);
    }
    return map;
  }, [items]);

  const handleOpenCard = (item: CalendarEpisodeItem) => {
    const matched = subById.get(item.sub_id);
    if (matched) {
      onSelectSub(matched);
    } else {
      onToast(`未在当前订阅列表中找到《${item.title}》，请先刷新页面`, 'error');
    }
  };

  const handlePollItem = async (e: React.MouseEvent, item: CalendarEpisodeItem) => {
    e.stopPropagation();
    if (pollingSubIds.has(item.sub_id)) return;
    setPollingSubIds((prev) => {
      const next = new Set(prev);
      next.add(item.sub_id);
      return next;
    });
    try {
      await onPollSub(item.sub_id);
      await loadCalendar({ silent: true });
    } finally {
      setPollingSubIds((prev) => {
        const next = new Set(prev);
        next.delete(item.sub_id);
        return next;
      });
    }
  };

  const handleSwitchMode = (nextMode: 'week' | 'month') => {
    if (nextMode === calMode) return;
    if (nextMode === 'month') {
      // Align month view to the anchor week (prefer today if inside the week, otherwise Thursday)
      const anchor =
        todayYmd >= weekStartYmd && todayYmd <= weekEndYmd
          ? todayYmd
          : addYmdDays(weekStartYmd, 3);
      const p = parseYmdParts(anchor);
      setMonthCursor({ year: p.y, month: p.m });
      setSelectedMonthDay(anchor);
    } else {
      // Align week view to the selected day in month view
      setWeekStartYmd(getWeekMondayYmd(selectedMonthDay));
    }
    setCalMode(nextMode);
  };

  const stepPeriod = (delta: -1 | 1) => {
    if (calMode === 'week') {
      setWeekStartYmd((prev) => addYmdDays(prev, delta * 7));
      return;
    }
    setMonthCursor((prev) => {
      const next = new Date(Date.UTC(prev.year, prev.month - 1 + delta, 1));
      const ny = next.getUTCFullYear();
      const nm = next.getUTCMonth() + 1;
      const todayParts = parseYmdParts(todayYmd);
      const nextSelected =
        ny === todayParts.y && nm === todayParts.m
          ? todayYmd
          : `${ny}-${String(nm).padStart(2, '0')}-01`;
      setSelectedMonthDay(nextSelected);
      return { year: ny, month: nm };
    });
  };

  const goToToday = () => {
    const p = parseYmdParts(todayYmd);
    setWeekStartYmd(getWeekMondayYmd(todayYmd));
    setMonthCursor({ year: p.y, month: p.m });
    setSelectedMonthDay(todayYmd);
  };

  const handleSelectMonthDay = (ymd: string, opts?: { scrollToDetail?: boolean }) => {
    setSelectedMonthDay(ymd);
    const p = parseYmdParts(ymd);
    if (p.y !== monthCursor.year || p.m !== monthCursor.month) {
      setMonthCursor({ year: p.y, month: p.m });
    }
    if (opts?.scrollToDetail) {
      requestAnimationFrame(() => {
        monthDetailRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      });
    }
  };

  const stepSelectedDay = (delta: -1 | 1) => {
    const nextYmd = addYmdDays(selectedMonthDay, delta);
    handleSelectMonthDay(nextYmd);
  };

  const todayParts = useMemo(() => parseYmdParts(todayYmd), [todayYmd]);
  const isCurrentPeriod =
    calMode === 'week'
      ? todayYmd >= weekStartYmd && todayYmd <= weekEndYmd
      : monthCursor.year === todayParts.y && monthCursor.month === todayParts.m;

  const periodHeading = useMemo(() => {
    if (calMode === 'month') {
      return {
        primary: `${monthCursor.year}年${monthCursor.month}月`,
        yearTag: '',
      };
    }
    const s = parseYmdParts(weekStartYmd);
    const e = parseYmdParts(weekEndYmd);
    if (s.y !== e.y) {
      return {
        primary: `${s.y}年${s.m}月${s.d}日 – ${e.y}年${e.m}月${e.d}日`,
        yearTag: '',
      };
    }
    return {
      primary: `${s.m}月${s.d}日 – ${e.m}月${e.d}日`,
      yearTag: `${s.y}年`,
    };
  }, [calMode, monthCursor.year, monthCursor.month, weekStartYmd, weekEndYmd]);

  const unarchivedCount = stats.aired_missing + stats.today + stats.upcoming;
  const archivedPct = stats.total > 0 ? Math.round((stats.archived / stats.total) * 100) : 0;
  const hasActiveFilters = statusFilter !== 'all' || categoryFilter !== 'all';

  const icsBaseOrigin =
    (publicUrl || '').trim().replace(/\/+$/, '') ||
    (typeof window !== 'undefined' ? window.location.origin : '');
  const icsTemplateUrl = `${icsBaseOrigin}/api/calendar.ics?token=你的只读ro_Token`;

  const handleCopyIcs = async () => {
    const res = await copyTextToClipboard(icsTemplateUrl);
    if (res.ok) {
      setCopiedIcs(true);
      onToast('已复制 .ics 订阅链接模板（请替换其中的只读 Token）');
      setTimeout(() => setCopiedIcs(false), 2000);
    } else {
      onToast('复制失败，请手动选中复制', 'error');
    }
  };

  /** Compact vertical card designed for the 7-column desktop week grid. */
  const renderWeekColumnCard = (item: CalendarEpisodeItem) => {
    const vis = getStatusVisual(item);
    const isPolling = pollingSubIds.has(item.sub_id);
    const showActionPoll = item.status === 'aired_missing' || item.status === 'today';

    return (
      <div
        key={item.id}
        role="button"
        tabIndex={0}
        onClick={() => handleOpenCard(item)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            handleOpenCard(item);
          }
        }}
        className={`group flex min-w-0 cursor-pointer flex-col gap-2 overflow-hidden rounded-xl border border-l-[3px] p-2.5 text-left transition-all focus:outline-none focus:ring-2 focus:ring-sky-500/50 ${vis.accentBarCls} ${vis.cardSurfaceCls}`}
      >
        <div className="flex min-w-0 items-start gap-2.5">
          <PosterArtwork
            src={item.poster}
            title={item.title}
            mediaType={item.media_type}
            compact
            className="aspect-[3/4] w-11 shrink-0 rounded-md border border-slate-200/80 shadow-2xs dark:border-slate-700/80"
          />
          <div className="min-w-0 flex-1 space-y-1">
            <div
              className="line-clamp-2 text-xs font-semibold leading-snug text-slate-900 transition-colors group-hover:text-sky-700 dark:text-slate-100 dark:group-hover:text-sky-300"
              title={item.title}
            >
              {item.title}
            </div>
            <div className="flex min-w-0 items-center gap-1">
              <span
                className="max-w-full truncate rounded bg-slate-100 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-slate-700 dark:bg-slate-800 dark:text-slate-200"
                title={item.ep_label}
              >
                {item.ep_label}
              </span>
            </div>
            {item.ep_title && (
              <div
                className="truncate text-[11px] text-slate-500 dark:text-slate-400"
                title={item.ep_title}
              >
                {item.ep_title}
              </div>
            )}
          </div>
        </div>

        <div className="flex min-w-0 flex-wrap items-center justify-between gap-1 border-t border-slate-200/60 pt-1.5 dark:border-slate-800/70">
          <span
            className={`inline-flex max-w-full items-center gap-1 truncate rounded-md border px-1.5 py-0.5 text-[10px] font-medium ${vis.badgeCls}`}
            title={vis.label}
          >
            <StatusMiniIcon status={item.status} className="h-2.5 w-2.5 shrink-0" />
            <span className="truncate">{vis.shortLabel}</span>
          </span>
          <span className="shrink-0 text-[10px] text-slate-400 dark:text-slate-500">
            {item.category}
          </span>
        </div>

        {showActionPoll && (
          <button
            type="button"
            disabled={isPolling}
            onClick={(e) => void handlePollItem(e, item)}
            className={`flex w-full items-center justify-center gap-1.5 rounded-lg border px-2 py-1 text-[11px] font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-55 ${
              item.status === 'aired_missing'
                ? 'border-amber-300/90 bg-amber-50/95 text-amber-800 hover:bg-amber-100 dark:border-amber-500/40 dark:bg-amber-500/15 dark:text-amber-200 dark:hover:bg-amber-500/25'
                : 'border-sky-300/90 bg-sky-50/95 text-sky-700 hover:bg-sky-100 dark:border-sky-500/40 dark:bg-sky-500/15 dark:text-sky-200 dark:hover:bg-sky-500/25'
            }`}
            title="忽略分层冷却，立即执行 PanSou 巡检"
          >
            <RefreshCw className={`h-3 w-3 shrink-0 ${isPolling ? 'animate-spin' : ''}`} />
            {isPolling ? '轮询中…' : '立即轮询'}
          </button>
        )}
      </div>
    );
  };

  /** Full horizontal detail card used in Month Day Detail Drawer & Mobile Week List. */
  const renderDetailedEpisodeCard = (item: CalendarEpisodeItem) => {
    const vis = getStatusVisual(item);
    const isPolling = pollingSubIds.has(item.sub_id);
    const showQuickPoll =
      item.status === 'aired_missing' || item.status === 'today' || item.status === 'upcoming';
    const isPriorityPoll = item.status === 'aired_missing' || item.status === 'today';

    return (
      <div
        key={item.id}
        role="button"
        tabIndex={0}
        onClick={() => handleOpenCard(item)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            handleOpenCard(item);
          }
        }}
        className={`group flex min-w-0 cursor-pointer items-center gap-3 overflow-hidden rounded-xl border border-l-[3px] p-3 text-left transition-all focus:outline-none focus:ring-2 focus:ring-sky-500/50 ${vis.accentBarCls} ${vis.cardSurfaceCls}`}
      >
        <PosterArtwork
          src={item.poster}
          title={item.title}
          mediaType={item.media_type}
          compact
          className="aspect-[3/4] w-13 shrink-0 rounded-lg border border-slate-200/80 shadow-2xs dark:border-slate-700/80"
        />
        <div className="min-w-0 flex-1 space-y-1.5">
          <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
            <span
              className="truncate text-sm font-semibold text-slate-900 transition-colors group-hover:text-sky-700 dark:text-slate-100 dark:group-hover:text-sky-300"
              title={item.title}
            >
              {item.title}
            </span>
            <span className="shrink-0 rounded bg-slate-100 px-1.5 py-0.5 font-mono text-[11px] font-semibold text-slate-700 dark:bg-slate-800 dark:text-slate-200">
              {item.ep_label}
            </span>
            <span
              className={`inline-flex shrink-0 items-center gap-1 rounded-md border px-1.5 py-0.5 text-[11px] font-medium ${vis.badgeCls}`}
            >
              <StatusMiniIcon status={item.status} />
              {vis.label}
            </span>
          </div>
          {item.ep_title && (
            <div
              className="truncate text-xs text-slate-600 dark:text-slate-300"
              title={item.ep_title}
            >
              {item.ep_title}
            </div>
          )}
          <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-slate-500 dark:text-slate-400">
            <span className="rounded bg-slate-100/90 px-1.5 py-0.5 text-[10px] font-medium text-slate-600 dark:bg-slate-800 dark:text-slate-300">
              {item.category}
            </span>
            <span className="font-mono tabular-nums">{item.air_date}</span>
            {item.status !== 'archived' && item.polling_tier_label && (
              <>
                <span aria-hidden="true">·</span>
                <span className="truncate text-slate-400 dark:text-slate-500">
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
            className={`inline-flex shrink-0 items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-xs font-medium whitespace-nowrap transition-colors disabled:cursor-not-allowed disabled:opacity-55 ${
              item.status === 'aired_missing'
                ? 'border-amber-300 bg-amber-50 text-amber-800 hover:bg-amber-100 dark:border-amber-500/40 dark:bg-amber-500/15 dark:text-amber-200 dark:hover:bg-amber-500/25'
                : isPriorityPoll
                  ? 'border-sky-300 bg-sky-50 text-sky-700 hover:bg-sky-100 dark:border-sky-500/40 dark:bg-sky-500/15 dark:text-sky-200 dark:hover:bg-sky-500/25'
                  : 'border-slate-200 bg-white text-slate-600 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-300 dark:hover:bg-slate-700'
            }`}
            title="忽略分层冷却，立即执行 PanSou 巡检"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${isPolling ? 'animate-spin' : ''}`} />
            {isPolling ? '轮询中…' : '立即轮询'}
          </button>
        )}
      </div>
    );
  };

  const selectedDayParts = useMemo(() => parseYmdParts(selectedMonthDay), [selectedMonthDay]);
  const selectedDayItems = itemsByDate.get(selectedMonthDay) || [];

  return (
    <div className="min-w-0 space-y-4">
      {/* Main Calendar Control Header + Integrated Metrics Bar */}
      <div className="overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-2xs dark:border-slate-800 dark:bg-slate-900">
        {/* Top Row: Date Navigation + View Mode + Filters + Actions */}
        <div className="flex flex-col gap-3 p-3.5 sm:p-4 xl:flex-row xl:items-center xl:justify-between">
          {/* Left: Prev / Today / Next + Period Title */}
          <div className="flex flex-wrap items-center gap-2.5 sm:gap-3">
            <div className="inline-flex items-center overflow-hidden rounded-lg border border-slate-200 bg-white dark:border-slate-700 dark:bg-slate-950">
              <button
                type="button"
                onClick={() => stepPeriod(-1)}
                className="px-2.5 py-1.5 text-slate-600 transition-colors hover:bg-slate-100 hover:text-slate-900 dark:text-slate-300 dark:hover:bg-slate-800 dark:hover:text-slate-100"
                aria-label={calMode === 'week' ? '上一周' : '上个月'}
                title={calMode === 'week' ? '上一周' : '上个月'}
              >
                <ChevronLeft className="h-4 w-4" />
              </button>
              <button
                type="button"
                onClick={goToToday}
                className={`border-x border-slate-200 px-3 py-1.5 text-xs font-medium transition-colors dark:border-slate-700 ${
                  isCurrentPeriod
                    ? 'bg-slate-50 text-slate-600 hover:bg-slate-100 dark:bg-slate-900 dark:text-slate-300 dark:hover:bg-slate-800'
                    : 'bg-sky-50 text-sky-700 hover:bg-sky-100 dark:bg-sky-500/15 dark:text-sky-300 dark:hover:bg-sky-500/25'
                }`}
              >
                回到今天
              </button>
              <button
                type="button"
                onClick={() => stepPeriod(1)}
                className="px-2.5 py-1.5 text-slate-600 transition-colors hover:bg-slate-100 hover:text-slate-900 dark:text-slate-300 dark:hover:bg-slate-800 dark:hover:text-slate-100"
                aria-label={calMode === 'week' ? '下一周' : '下个月'}
                title={calMode === 'week' ? '下一周' : '下个月'}
              >
                <ChevronRight className="h-4 w-4" />
              </button>
            </div>

            <div className="flex items-baseline gap-2">
              {periodHeading.yearTag && (
                <span className="font-mono text-xs font-medium text-slate-400 dark:text-slate-500">
                  {periodHeading.yearTag}
                </span>
              )}
              <h2 className="font-mono text-base font-bold tracking-tight text-slate-900 tabular-nums sm:text-lg dark:text-slate-50">
                {periodHeading.primary}
              </h2>
              {isCurrentPeriod && (
                <span className="rounded-full bg-sky-100 px-2 py-0.5 text-[11px] font-semibold text-sky-700 dark:bg-sky-500/20 dark:text-sky-300">
                  {calMode === 'week' ? '本周' : '本月'}
                </span>
              )}
            </div>
          </div>

          {/* Right: View Switch + Status Filter + Category Filter + Utilities */}
          <div className="flex flex-wrap items-center gap-2">
            {/* Week / Month Toggle */}
            <div className="inline-flex rounded-lg bg-slate-100 p-0.5 dark:bg-slate-800">
              <button
                type="button"
                onClick={() => handleSwitchMode('week')}
                className={`inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-medium transition-all ${
                  calMode === 'week'
                    ? 'bg-white text-slate-900 shadow-xs dark:bg-slate-900 dark:text-slate-50'
                    : 'text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-100'
                }`}
              >
                <Columns3 className="h-3.5 w-3.5" />
                周视图
              </button>
              <button
                type="button"
                onClick={() => handleSwitchMode('month')}
                className={`inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-medium transition-all ${
                  calMode === 'month'
                    ? 'bg-white text-slate-900 shadow-xs dark:bg-slate-900 dark:text-slate-50'
                    : 'text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-100'
                }`}
              >
                <LayoutGrid className="h-3.5 w-3.5" />
                月视图
              </button>
            </div>

            {/* Status Segmented Filter */}
            <div className="inline-flex rounded-lg bg-slate-100 p-0.5 dark:bg-slate-800">
              <button
                type="button"
                onClick={() => setStatusFilter('all')}
                className={`rounded-md px-2.5 py-1.5 text-xs font-medium transition-all ${
                  statusFilter === 'all'
                    ? 'bg-white text-slate-900 shadow-xs dark:bg-slate-900 dark:text-slate-50'
                    : 'text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-100'
                }`}
              >
                全部 <span className="font-mono text-[11px] opacity-75">{stats.total}</span>
              </button>
              <button
                type="button"
                onClick={() => setStatusFilter('unarchived')}
                className={`rounded-md px-2.5 py-1.5 text-xs font-medium transition-all ${
                  statusFilter === 'unarchived'
                    ? 'bg-white text-slate-900 shadow-xs dark:bg-slate-900 dark:text-slate-50'
                    : 'text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-100'
                }`}
              >
                未入库 <span className="font-mono text-[11px] opacity-75">{unarchivedCount}</span>
              </button>
            </div>

            {/* Category Select */}
            <div className="relative inline-flex items-center">
              <Filter className="pointer-events-none absolute left-2.5 h-3.5 w-3.5 text-slate-400" />
              <select
                value={categoryFilter}
                onChange={(e) => setCategoryFilter(e.target.value as 'all' | MediaCategory)}
                aria-label="日历分类筛选"
                className="rounded-lg border border-slate-200 bg-white py-1.5 pl-8 pr-7 text-xs font-medium text-slate-700 transition-colors hover:border-slate-300 focus:border-sky-500 focus:outline-none dark:border-slate-700 dark:bg-slate-950 dark:text-slate-200 dark:hover:border-slate-600"
              >
                <option value="all">全部分类</option>
                <option value="剧集">剧集</option>
                <option value="动漫">动漫</option>
                <option value="电影">电影</option>
                <option value="纪录片">纪录片</option>
              </select>
            </div>

            <div className="hidden h-5 w-px bg-slate-200 sm:block dark:bg-slate-800" aria-hidden="true" />

            <button
              type="button"
              onClick={() => setIcsOpen((v) => !v)}
              className={`inline-flex items-center gap-1.5 rounded-lg border px-3 py-1.5 text-xs font-medium transition-colors ${
                icsOpen
                  ? 'border-sky-300 bg-sky-50 text-sky-700 dark:border-sky-500/40 dark:bg-sky-500/15 dark:text-sky-300'
                  : 'border-slate-200 bg-white text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700'
              }`}
            >
              <Rss className="h-3.5 w-3.5 text-sky-600 dark:text-sky-400" />
              .ics 订阅
            </button>

            <button
              type="button"
              disabled={refreshing}
              onClick={() => void loadCalendar({ forceRefresh: true })}
              title={
                bgRefreshing
                  ? '后台正在同步 TMDB 排期缓存，点击可立即重读本地缓存'
                  : '触发后台异步刷新 TMDB 排期缓存'
              }
              className="inline-flex items-center gap-1.5 rounded-lg bg-slate-900 px-3 py-1.5 text-xs font-medium text-white transition-colors hover:bg-slate-800 disabled:cursor-not-allowed disabled:opacity-55 dark:bg-sky-600 dark:hover:bg-sky-500"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${refreshing || bgRefreshing ? 'animate-spin' : ''}`} />
              {refreshing ? '触发中…' : bgRefreshing ? '后台刷新中…' : '刷新排期'}
            </button>
          </div>
        </div>

        {/* Integrated Stats Bar */}
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-slate-100 bg-slate-50/70 px-3.5 py-2.5 text-xs sm:px-4 dark:border-slate-800/80 dark:bg-slate-950/40">
          <div className="flex flex-wrap items-center gap-2 sm:gap-3">
            <div className="inline-flex items-center gap-1.5 text-slate-600 dark:text-slate-300">
              <CalendarDays className="h-3.5 w-3.5 text-slate-400" />
              <span>{calMode === 'week' ? '本周排期' : '本月排期'}</span>
              <span className="font-mono font-semibold tabular-nums text-slate-900 dark:text-slate-50">
                {stats.total}
              </span>
              <span className="text-slate-400">集</span>
            </div>

            <span className="text-slate-300 dark:text-slate-700" aria-hidden="true">
              |
            </span>

            <button
              type="button"
              onClick={goToToday}
              className="inline-flex items-center gap-1.5 rounded-full border border-sky-200/80 bg-sky-50/90 px-2.5 py-0.5 font-medium text-sky-700 transition-colors hover:bg-sky-100 dark:border-sky-500/30 dark:bg-sky-500/10 dark:text-sky-300 dark:hover:bg-sky-500/20"
              title="定位到今天"
            >
              <span className="h-1.5 w-1.5 rounded-full bg-sky-500" />
              今日更新
              <span className="font-mono font-semibold tabular-nums">{stats.today}</span>
            </button>

            <button
              type="button"
              onClick={() => setStatusFilter((prev) => (prev === 'unarchived' ? 'all' : 'unarchived'))}
              className="inline-flex items-center gap-1.5 rounded-full border border-amber-200/80 bg-amber-50/90 px-2.5 py-0.5 font-medium text-amber-800 transition-colors hover:bg-amber-100 dark:border-amber-500/30 dark:bg-amber-500/10 dark:text-amber-300 dark:hover:bg-amber-500/20"
              title="点击切换仅看未入库"
            >
              <span className="h-1.5 w-1.5 rounded-full bg-amber-500" />
              已播待抓
              <span className="font-mono font-semibold tabular-nums">{stats.aired_missing}</span>
            </button>

            <span className="inline-flex items-center gap-1.5 rounded-full border border-emerald-200/80 bg-emerald-50/90 px-2.5 py-0.5 font-medium text-emerald-700 dark:border-emerald-500/30 dark:bg-emerald-500/10 dark:text-emerald-300">
              <CheckCircle2 className="h-3 w-3" />
              已入库
              <span className="font-mono font-semibold tabular-nums">{stats.archived}</span>
              {stats.total > 0 && (
                <span className="font-mono text-[10px] opacity-75">({archivedPct}%)</span>
              )}
            </span>

            <span className="inline-flex items-center gap-1.5 rounded-full border border-slate-200/90 bg-white px-2.5 py-0.5 font-medium text-slate-600 dark:border-slate-700 dark:bg-slate-800/80 dark:text-slate-300">
              <span className="h-1.5 w-1.5 rounded-full bg-slate-400" />
              即将播出
              <span className="font-mono font-semibold tabular-nums">{stats.upcoming}</span>
            </span>

            {bgRefreshing && (
              <span className="inline-flex items-center gap-1 rounded-full border border-sky-200/80 bg-sky-50/80 px-2.5 py-0.5 text-[11px] font-medium text-sky-700 dark:border-sky-500/30 dark:bg-sky-500/10 dark:text-sky-300">
                <RefreshCw className="h-3 w-3 animate-spin" />
                后台同步排期中
              </span>
            )}
          </div>

          {hasActiveFilters && (
            <button
              type="button"
              onClick={() => {
                setStatusFilter('all');
                setCategoryFilter('all');
              }}
              className="inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-[11px] font-medium text-sky-700 hover:bg-sky-100/70 dark:text-sky-300 dark:hover:bg-sky-500/15"
            >
              <RotateCcw className="h-3 w-3" />
              重置筛选
            </button>
          )}
        </div>
      </div>

      {/* Collapsible .ics Subscription Banner */}
      {icsOpen && (
        <div className="rounded-2xl border border-sky-200/90 bg-sky-50/70 p-4 text-xs dark:border-sky-500/30 dark:bg-sky-950/25">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2">
              <span className="inline-flex h-6 w-6 items-center justify-center rounded-lg bg-sky-600 text-white">
                <Rss className="h-3.5 w-3.5" />
              </span>
              <span className="font-semibold text-slate-900 dark:text-slate-100">
                标准 iCalendar (.ics) 追更订阅地址
              </span>
              <span
                className={`rounded-full px-2 py-0.5 text-[10px] font-medium ${
                  icsTokenReady
                    ? 'bg-emerald-100 text-emerald-700 dark:bg-emerald-500/20 dark:text-emerald-300'
                    : 'bg-amber-100 text-amber-800 dark:bg-amber-500/20 dark:text-amber-300'
                }`}
              >
                {icsTokenReady ? 'Token 已就绪' : '未配置外部 Token'}
              </span>
            </div>
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                onClick={() => void handleCopyIcs()}
                className="inline-flex items-center gap-1.5 rounded-lg bg-slate-900 px-3 py-1.5 text-xs font-medium text-white transition-colors hover:bg-slate-800 dark:bg-sky-600 dark:hover:bg-sky-500"
              >
                {copiedIcs ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
                {copiedIcs ? '已复制' : '复制地址模板'}
              </button>
              <button
                type="button"
                onClick={() => setIcsOpen(false)}
                className="rounded-lg p-1.5 text-slate-500 hover:bg-sky-100 dark:text-slate-400 dark:hover:bg-sky-900/40"
                aria-label="收起 .ics 订阅说明"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
          </div>
          <code className="mt-2.5 block overflow-x-auto rounded-lg border border-sky-200/80 bg-white px-3 py-2 font-mono text-[11px] text-slate-700 dark:border-slate-700 dark:bg-slate-950 dark:text-slate-300">
            {icsTemplateUrl}
          </code>
          <p className="mt-2 text-[11px] leading-relaxed text-slate-600 dark:text-slate-400">
            支持 Apple 日历 / Google 日历 / Outlook 订阅，复用对外只读 Token（<code>ro_</code> 前缀）鉴权。
            {!icsTokenReady
              ? ' 当前尚未生成对外 API Token，请前往「系统设置 → 外部 API」创建只读 Token 后填入 URL 的 token 参数。'
              : ' 将系统设置中已生成的只读 Token 替换到 URL 的 token 参数即可完成订阅。'}
          </p>
        </div>
      )}

      {/* Main Content Area: Loading / Error / Week View / Month View */}
      {loading ? (
        calMode === 'week' ? (
          /* Week Grid Skeleton */
          <div className="overflow-hidden rounded-2xl border border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-900">
            <div className="hidden md:block overflow-x-auto">
              <div className="grid min-w-[980px] grid-cols-7 divide-x divide-slate-200/80 dark:divide-slate-800/80">
                {MON_FIRST_HEADERS.map((h) => (
                  <div key={h} className="flex flex-col">
                    <div className="border-b border-slate-200/80 p-3 dark:border-slate-800/80">
                      <div className="h-3 w-8 animate-pulse rounded bg-slate-200 dark:bg-slate-800" />
                      <div className="mt-2 h-6 w-10 animate-pulse rounded bg-slate-200 dark:bg-slate-800" />
                    </div>
                    <div className="min-h-[300px] space-y-2.5 p-2.5">
                      <div className="h-24 animate-pulse rounded-xl bg-slate-100 dark:bg-slate-800/70" />
                      <div className="h-20 animate-pulse rounded-xl bg-slate-100/70 dark:bg-slate-800/40" />
                    </div>
                  </div>
                ))}
              </div>
            </div>
            <div className="space-y-3 p-4 md:hidden">
              {[0, 1, 2].map((idx) => (
                <div key={idx} className="space-y-2">
                  <div className="h-4 w-28 animate-pulse rounded bg-slate-200 dark:bg-slate-800" />
                  <div className="h-20 animate-pulse rounded-xl bg-slate-100 dark:bg-slate-800/70" />
                </div>
              ))}
            </div>
          </div>
        ) : (
          /* Month Grid Skeleton */
          <div className="space-y-4">
            <div className="overflow-hidden rounded-2xl border border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-900">
              <div className="grid grid-cols-7 border-b border-slate-200 bg-slate-50 py-2.5 text-center text-xs font-semibold text-slate-400 dark:border-slate-800 dark:bg-slate-950/60">
                {MON_FIRST_HEADERS.map((h) => (
                  <div key={h}>{h}</div>
                ))}
              </div>
              <div className="grid grid-cols-7 gap-px bg-slate-200/80 dark:bg-slate-800/80">
                {Array.from({ length: 35 }).map((_, idx) => (
                  <div
                    key={idx}
                    className="min-h-[84px] bg-white p-2 sm:min-h-[116px] dark:bg-slate-900"
                  >
                    <div className="h-4 w-5 animate-pulse rounded bg-slate-200 dark:bg-slate-800" />
                    {idx % 3 === 0 && (
                      <div className="mt-2 h-4 w-full animate-pulse rounded bg-slate-100 dark:bg-slate-800/70" />
                    )}
                  </div>
                ))}
              </div>
            </div>
            <div className="h-32 animate-pulse rounded-2xl border border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-900" />
          </div>
        )
      ) : loadError ? (
        /* Dedicated Error State */
        <div className="flex flex-col items-center justify-center rounded-2xl border border-rose-200 bg-white px-6 py-16 text-center shadow-2xs dark:border-rose-900/60 dark:bg-slate-900">
          <span className="flex h-12 w-12 items-center justify-center rounded-2xl bg-rose-50 text-rose-600 dark:bg-rose-500/15 dark:text-rose-400">
            <AlertTriangle className="h-6 w-6" />
          </span>
          <h3 className="mt-4 text-sm font-semibold text-slate-900 dark:text-slate-100">
            追更日历加载失败
          </h3>
          <p className="mt-1.5 max-w-md text-xs leading-relaxed text-slate-500 dark:text-slate-400">
            {loadError}
          </p>
          <div className="mt-5 flex flex-wrap items-center justify-center gap-2">
            <button
              type="button"
              onClick={() => void loadCalendar()}
              className="inline-flex items-center gap-1.5 rounded-lg bg-slate-900 px-4 py-2 text-xs font-medium text-white transition-colors hover:bg-slate-800 dark:bg-sky-600 dark:hover:bg-sky-500"
            >
              <RefreshCw className="h-3.5 w-3.5" />
              重新加载
            </button>
            <button
              type="button"
              onClick={goToToday}
              className="rounded-lg border border-slate-200 bg-white px-4 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200"
            >
              回到本周
            </button>
          </div>
        </div>
      ) : calMode === 'week' ? (
        /* ==================== WEEK VIEW ==================== */
        items.length === 0 ? (
          /* Rich Empty State for Week View (with compact 7-day header strip) */
          <div className="overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-2xs dark:border-slate-800 dark:bg-slate-900">
            <div className="hidden grid-cols-7 divide-x divide-slate-200/80 border-b border-slate-200/80 bg-slate-50/70 md:grid dark:divide-slate-800/80 dark:border-slate-800/80 dark:bg-slate-950/40">
              {weekDates.map((ymd) => {
                const p = parseYmdParts(ymd);
                const isToday = ymd === todayYmd;
                return (
                  <div
                    key={ymd}
                    className={`flex items-center justify-between px-3 py-2.5 ${
                      isToday ? 'bg-sky-50/70 dark:bg-sky-950/30' : ''
                    }`}
                  >
                    <span className="text-xs font-medium text-slate-500 dark:text-slate-400">
                      {WEEKDAY_CN[p.weekday]}
                    </span>
                    <span
                      className={`inline-flex h-6 min-w-6 items-center justify-center rounded-full px-1.5 font-mono text-xs font-semibold tabular-nums ${
                        isToday
                          ? 'bg-sky-600 text-white'
                          : 'text-slate-700 dark:text-slate-200'
                      }`}
                    >
                      {p.d}
                    </span>
                  </div>
                );
              })}
            </div>

            <div className="flex flex-col items-center justify-center px-6 py-16 text-center">
              <span className="flex h-12 w-12 items-center justify-center rounded-2xl bg-slate-100 text-slate-400 dark:bg-slate-800 dark:text-slate-500">
                <CalendarIcon className="h-6 w-6" />
              </span>
              <h3 className="mt-4 text-sm font-semibold text-slate-900 dark:text-slate-100">
                {hasActiveFilters
                  ? '当前筛选条件下本周暂无排期'
                  : subs.length === 0
                    ? '尚未添加任何追更订阅'
                    : '本周暂无订阅剧集更新排期'}
              </h3>
              <p className="mt-1.5 max-w-md text-xs leading-relaxed text-slate-500 dark:text-slate-400">
                {hasActiveFilters
                  ? '尝试清除状态或分类筛选，或切换前后周查看其它播出排期。'
                  : subs.length === 0
                    ? '先前往热门榜单添加想追的剧集或动漫，系统会自动同步 TMDB 当季播出表。'
                    : '可以点击「刷新排期」触发后台拉取 TMDB 当季播出表，或切换「月视图」浏览更远日期的排期。'}
              </p>
              <div className="mt-5 flex flex-wrap items-center justify-center gap-2">
                {hasActiveFilters ? (
                  <button
                    type="button"
                    onClick={() => {
                      setStatusFilter('all');
                      setCategoryFilter('all');
                    }}
                    className="inline-flex items-center gap-1.5 rounded-lg bg-slate-900 px-4 py-2 text-xs font-medium text-white hover:bg-slate-800 dark:bg-sky-600 dark:hover:bg-sky-500"
                  >
                    <RotateCcw className="h-3.5 w-3.5" />
                    重置筛选
                  </button>
                ) : subs.length === 0 && onGoToRankings ? (
                  <button
                    type="button"
                    onClick={onGoToRankings}
                    className="inline-flex items-center gap-1.5 rounded-lg bg-slate-900 px-4 py-2 text-xs font-medium text-white hover:bg-slate-800 dark:bg-sky-600 dark:hover:bg-sky-500"
                  >
                    前往热门榜单
                  </button>
                ) : (
                  <button
                    type="button"
                    disabled={refreshing}
                    onClick={() => void loadCalendar({ forceRefresh: true })}
                    className="inline-flex items-center gap-1.5 rounded-lg bg-slate-900 px-4 py-2 text-xs font-medium text-white hover:bg-slate-800 disabled:opacity-50 dark:bg-sky-600 dark:hover:bg-sky-500"
                  >
                    <RefreshCw className={`h-3.5 w-3.5 ${refreshing || bgRefreshing ? 'animate-spin' : ''}`} />
                    {refreshing ? '触发中…' : bgRefreshing ? '后台刷新中…' : '触发后台刷新'}
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => stepPeriod(1)}
                  className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-3.5 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700"
                >
                  查看下一周
                  <ChevronRight className="h-3.5 w-3.5" />
                </button>
                <button
                  type="button"
                  onClick={() => handleSwitchMode('month')}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3.5 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700"
                >
                  <LayoutGrid className="h-3.5 w-3.5" />
                  切换月视图
                </button>
                {subs.length > 0 && onGoToSubs && (
                  <button
                    type="button"
                    onClick={onGoToSubs}
                    className="rounded-lg border border-slate-200 bg-white px-3.5 py-2 text-xs font-medium text-slate-600 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-300"
                  >
                    管理订阅
                  </button>
                )}
              </div>
            </div>
          </div>
        ) : (
          <>
            {/* Desktop / Tablet: True 7-Column Calendar Grid (scrolls horizontally on medium viewports, fills full width on xl+) */}
            <div className="hidden overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-2xs md:block dark:border-slate-800 dark:bg-slate-900">
              <div className="overflow-x-auto">
                <div className="grid min-w-[980px] grid-cols-7 divide-x divide-slate-200/80 dark:divide-slate-800/80">
                  {weekDates.map((ymd, colIdx) => {
                    const dayItems = itemsByDate.get(ymd) || [];
                    const parts = parseYmdParts(ymd);
                    const isToday = ymd === todayYmd;
                    const isWeekend = parts.weekday === 0 || parts.weekday === 6;
                    const showMonthLabel = colIdx === 0 || parts.d === 1;

                    return (
                      <div
                        key={ymd}
                        className={`flex min-w-0 flex-col ${
                          isToday
                            ? 'bg-sky-50/35 dark:bg-sky-950/15'
                            : isWeekend
                              ? 'bg-slate-50/45 dark:bg-slate-950/25'
                              : ''
                        }`}
                      >
                        {/* Day Column Header */}
                        <div
                          className={`relative border-b px-3 py-3 ${
                            isToday
                              ? 'border-sky-200/90 bg-sky-50/80 dark:border-sky-500/30 dark:bg-sky-950/35'
                              : 'border-slate-200/80 bg-slate-50/70 dark:border-slate-800/80 dark:bg-slate-950/50'
                          }`}
                        >
                          {isToday && (
                            <div
                              className="absolute inset-x-0 top-0 h-0.5 bg-sky-500 dark:bg-sky-400"
                              aria-hidden="true"
                            />
                          )}
                          <div className="flex items-center justify-between gap-1">
                            <span
                              className={`text-xs font-medium ${
                                isToday
                                  ? 'text-sky-700 dark:text-sky-300'
                                  : isWeekend
                                    ? 'text-slate-500 dark:text-slate-400'
                                    : 'text-slate-600 dark:text-slate-300'
                              }`}
                            >
                              {WEEKDAY_CN[parts.weekday]}
                            </span>
                            {isToday ? (
                              <span className="inline-flex items-center gap-1 rounded-full bg-sky-600 px-2 py-0.5 text-[10px] font-semibold text-white">
                                今天
                              </span>
                            ) : (
                              dayItems.length > 0 && (
                                <span className="rounded-full bg-slate-200/80 px-1.5 py-0.5 font-mono text-[10px] font-semibold tabular-nums text-slate-600 dark:bg-slate-800 dark:text-slate-300">
                                  {dayItems.length}
                                </span>
                              )
                            )}
                          </div>
                          <div className="mt-1.5 flex items-baseline justify-between gap-1">
                            <div className="flex items-baseline gap-1">
                              <span
                                className={`inline-flex h-7 min-w-7 items-center justify-center rounded-full font-mono text-sm font-bold tabular-nums ${
                                  isToday
                                    ? 'bg-sky-600 px-2 text-white shadow-xs'
                                    : 'text-slate-900 dark:text-slate-100'
                                }`}
                              >
                                {parts.d}
                              </span>
                              {showMonthLabel && (
                                <span className="font-mono text-[11px] text-slate-400 dark:text-slate-500">
                                  {parts.m}月
                                </span>
                              )}
                            </div>
                            {isToday && dayItems.length > 0 && (
                              <span className="font-mono text-[11px] font-semibold text-sky-700 dark:text-sky-300">
                                {dayItems.length} 项
                              </span>
                            )}
                          </div>
                        </div>

                        {/* Day Column Card Stack */}
                        <div className="flex min-h-[360px] min-w-0 flex-1 flex-col gap-2.5 p-2.5">
                          {dayItems.length > 0 ? (
                            dayItems.map((it) => renderWeekColumnCard(it))
                          ) : (
                            <div className="flex flex-1 items-center justify-center rounded-xl border border-dashed border-slate-200/75 px-2 py-6 text-center text-[11px] text-slate-400 dark:border-slate-800/80 dark:text-slate-600">
                              {isToday ? '今日暂无排期' : '无排期'}
                            </div>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            </div>

            {/* Mobile (< md): Clean Day-by-Day Sectioned List */}
            <div className="space-y-3 md:hidden">
              {weekDates.map((ymd) => {
                const dayItems = itemsByDate.get(ymd) || [];
                const parts = parseYmdParts(ymd);
                const isToday = ymd === todayYmd;

                if (dayItems.length === 0 && !isToday) {
                  return (
                    <div
                      key={ymd}
                      className="flex items-center justify-between rounded-xl border border-slate-200/80 bg-white/70 px-3.5 py-2 text-xs text-slate-400 dark:border-slate-800/80 dark:bg-slate-900/50 dark:text-slate-500"
                    >
                      <span className="font-mono font-medium text-slate-500 dark:text-slate-400">
                        {parts.m}月{parts.d}日 · {WEEKDAY_CN[parts.weekday]}
                      </span>
                      <span>无排期</span>
                    </div>
                  );
                }

                return (
                  <div
                    key={ymd}
                    className={`overflow-hidden rounded-2xl border ${
                      isToday
                        ? 'border-sky-300 bg-sky-50/40 ring-1 ring-sky-200/80 dark:border-sky-500/45 dark:bg-sky-950/20 dark:ring-sky-500/20'
                        : 'border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-900'
                    }`}
                  >
                    <div className="flex items-center justify-between border-b border-slate-200/70 px-3.5 py-2.5 dark:border-slate-800/80">
                      <div className="flex items-center gap-2">
                        <span className="font-mono text-sm font-bold text-slate-900 tabular-nums dark:text-slate-100">
                          {parts.m}月{parts.d}日
                        </span>
                        <span className="text-xs text-slate-500 dark:text-slate-400">
                          {WEEKDAY_CN[parts.weekday]}
                        </span>
                        {isToday && (
                          <span className="inline-flex items-center gap-1 rounded-full bg-sky-600 px-2 py-0.5 text-[10px] font-semibold text-white">
                            今天
                          </span>
                        )}
                      </div>
                      <span className="font-mono text-[11px] text-slate-500 dark:text-slate-400">
                        {dayItems.length > 0 ? `${dayItems.length} 项更新` : '今日暂无排期'}
                      </span>
                    </div>
                    <div className="space-y-2.5 p-3">
                      {dayItems.length > 0 ? (
                        dayItems.map((it) => renderDetailedEpisodeCard(it))
                      ) : (
                        <div className="rounded-xl border border-dashed border-sky-200/80 bg-white/70 py-5 text-center text-xs text-slate-500 dark:border-sky-800/40 dark:bg-slate-900/40 dark:text-slate-400">
                          今天暂无订阅剧集计划播出
                        </div>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          </>
        )
      ) : (
        /* ==================== MONTH VIEW ==================== */
        <div className="space-y-4">
          {/* Empty-month notice banner (non-blocking, keeps calendar grid interactive) */}
          {items.length === 0 && (
            <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-slate-200 bg-white px-4 py-3 text-xs dark:border-slate-800 dark:bg-slate-900">
              <div className="flex items-center gap-2 text-slate-600 dark:text-slate-300">
                <AlertCircle className="h-4 w-4 shrink-0 text-slate-400" />
                <span>
                  {hasActiveFilters
                    ? '当前筛选条件下本月暂无匹配排期。'
                    : `${monthCursor.year}年${monthCursor.month}月暂无订阅剧集播出排期，可点击「刷新排期」触发后台同步 TMDB 播出表。`}
                </span>
              </div>
              <div className="flex items-center gap-2">
                {hasActiveFilters && (
                  <button
                    type="button"
                    onClick={() => {
                      setStatusFilter('all');
                      setCategoryFilter('all');
                    }}
                    className="rounded-lg border border-slate-200 bg-white px-2.5 py-1 font-medium text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200"
                  >
                    重置筛选
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => stepPeriod(1)}
                  className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-2.5 py-1 font-medium text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200"
                >
                  看下个月
                  <ChevronRight className="h-3.5 w-3.5" />
                </button>
              </div>
            </div>
          )}

          {/* Standard Monday-First 7-Column Month Grid */}
          <div className="overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-2xs dark:border-slate-800 dark:bg-slate-900">
            <div className="grid grid-cols-7 border-b border-slate-200 bg-slate-50/90 text-center text-xs font-semibold dark:border-slate-800 dark:bg-slate-950/70">
              {MON_FIRST_HEADERS.map((h, idx) => (
                <div
                  key={h}
                  className={`py-2.5 ${
                    idx >= 5
                      ? 'text-slate-400 dark:text-slate-500'
                      : 'text-slate-600 dark:text-slate-300'
                  }`}
                >
                  {h}
                </div>
              ))}
            </div>

            <div className="grid grid-cols-7 gap-px bg-slate-200/80 dark:bg-slate-800/80">
              {monthGrid.gridDays.map((cell) => {
                const dayItems = itemsByDate.get(cell.ymd) || [];
                const isToday = cell.ymd === todayYmd;
                const isSelected = cell.ymd === selectedMonthDay;
                const isWeekend = cell.weekday === 0 || cell.weekday === 6;

                return (
                  <div
                    key={cell.ymd}
                    onClick={() => handleSelectMonthDay(cell.ymd)}
                    className={`group relative flex min-h-[76px] min-w-0 cursor-pointer flex-col p-1.5 transition-colors sm:min-h-[118px] sm:p-2 lg:min-h-[130px] ${
                      isSelected
                        ? 'bg-sky-50/75 ring-2 ring-inset ring-sky-500 dark:bg-sky-950/35 dark:ring-sky-400'
                        : !cell.inMonth
                          ? 'bg-slate-50/85 hover:bg-slate-100/75 dark:bg-slate-950/65 dark:hover:bg-slate-900/70'
                          : isToday
                            ? 'bg-sky-50/40 hover:bg-sky-50/70 dark:bg-sky-950/20 dark:hover:bg-sky-950/35'
                            : isWeekend
                              ? 'bg-slate-50/40 hover:bg-slate-100/60 dark:bg-slate-900/80 dark:hover:bg-slate-800/50'
                              : 'bg-white hover:bg-slate-50/80 dark:bg-slate-900 dark:hover:bg-slate-800/40'
                    }`}
                  >
                    {/* Date Number Row */}
                    <div className="mb-1 flex items-center justify-between gap-1">
                      <div className="flex items-center gap-1">
                        <span
                          className={`inline-flex h-6 min-w-6 items-center justify-center rounded-full px-1 font-mono text-xs font-semibold tabular-nums ${
                            isToday
                              ? 'bg-sky-600 text-white shadow-2xs'
                              : cell.inMonth
                                ? 'text-slate-800 dark:text-slate-100'
                                : 'text-slate-400 dark:text-slate-600'
                          }`}
                        >
                          {cell.dayNum === 1 ? `${cell.monthNum}/1` : cell.dayNum}
                        </span>
                        {isToday && (
                          <span className="hidden text-[10px] font-semibold text-sky-600 sm:inline dark:text-sky-400">
                            今
                          </span>
                        )}
                      </div>
                      {dayItems.length > 0 && (
                        <span
                          className={`rounded-full px-1.5 py-0.5 font-mono text-[10px] font-semibold tabular-nums ${
                            isSelected || isToday
                              ? 'bg-sky-100 text-sky-700 dark:bg-sky-500/20 dark:text-sky-300'
                              : 'bg-slate-100 text-slate-500 dark:bg-slate-800 dark:text-slate-400'
                          }`}
                        >
                          {dayItems.length}
                        </span>
                      )}
                    </div>

                    {/* Desktop/Tablet: Compact Chips (max 3 + overflow) */}
                    <div
                      className={`hidden min-w-0 flex-1 flex-col gap-1 sm:flex ${
                        !cell.inMonth ? 'opacity-65' : ''
                      }`}
                    >
                      {dayItems.slice(0, MAX_MONTH_CHIPS).map((it) => {
                        const vis = getStatusVisual(it);
                        return (
                          <button
                            key={it.id}
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              handleOpenCard(it);
                            }}
                            className={`flex w-full min-w-0 items-center gap-1.5 rounded-md border px-1.5 py-0.5 text-left text-[11px] font-medium transition-colors ${vis.chipCls}`}
                            title={`${it.title} ${it.ep_label}${it.ep_title ? ` · ${it.ep_title}` : ''} (${vis.label})`}
                          >
                            <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${vis.dotCls}`} />
                            <span className="min-w-0 flex-1 truncate">{it.title}</span>
                            <span className="hidden shrink-0 font-mono text-[10px] opacity-75 xl:inline">
                              {it.episode_count && it.episode_count > 1
                                ? `×${it.episode_count}`
                                : it.media_type === 'movie'
                                  ? '影'
                                  : it.episode_number > 0
                                    ? `E${String(it.episode_number).padStart(2, '0')}`
                                    : ''}
                            </span>
                          </button>
                        );
                      })}
                      {dayItems.length > MAX_MONTH_CHIPS && (
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            handleSelectMonthDay(cell.ymd, { scrollToDetail: true });
                          }}
                          className="w-fit rounded px-1.5 py-0.5 text-left font-mono text-[10px] font-semibold text-sky-600 hover:bg-sky-100/70 dark:text-sky-400 dark:hover:bg-sky-500/15"
                        >
                          +{dayItems.length - MAX_MONTH_CHIPS} 更多
                        </button>
                      )}
                    </div>

                    {/* Mobile: Compact Status Dots */}
                    {dayItems.length > 0 && (
                      <div className="mt-auto flex flex-wrap items-center gap-1 pt-1 sm:hidden">
                        {dayItems.slice(0, 4).map((it) => {
                          const vis = getStatusVisual(it);
                          return (
                            <span
                              key={it.id}
                              className={`h-1.5 w-1.5 rounded-full ${vis.dotCls}`}
                            />
                          );
                        })}
                        {dayItems.length > 4 && (
                          <span className="font-mono text-[9px] text-slate-400">
                            +{dayItems.length - 4}
                          </span>
                        )}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          </div>

          {/* Selected Month Day Detail Panel */}
          <div
            ref={monthDetailRef}
            className="overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-2xs dark:border-slate-800 dark:bg-slate-900"
          >
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200/80 bg-slate-50/70 px-4 py-3 dark:border-slate-800/80 dark:bg-slate-950/40">
              <div className="flex flex-wrap items-center gap-2">
                <CalendarDays className="h-4 w-4 text-sky-600 dark:text-sky-400" />
                <span className="font-mono text-sm font-bold text-slate-900 tabular-nums dark:text-slate-100">
                  {selectedDayParts.y}年{selectedDayParts.m}月{selectedDayParts.d}日
                </span>
                <span className="text-xs text-slate-500 dark:text-slate-400">
                  {WEEKDAY_CN[selectedDayParts.weekday]}
                </span>
                {selectedMonthDay === todayYmd && (
                  <span className="rounded-full bg-sky-600 px-2 py-0.5 text-[10px] font-semibold text-white">
                    今天
                  </span>
                )}
                <span className="rounded-full bg-slate-200/80 px-2 py-0.5 font-mono text-[11px] font-medium text-slate-600 dark:bg-slate-800 dark:text-slate-300">
                  {selectedDayItems.length} 项排期
                </span>
              </div>

              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => stepSelectedDay(-1)}
                  className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-2.5 py-1 text-xs font-medium text-slate-600 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-300 dark:hover:bg-slate-700"
                >
                  <ChevronLeft className="h-3.5 w-3.5" />
                  上一天
                </button>
                <button
                  type="button"
                  onClick={() => stepSelectedDay(1)}
                  className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-2.5 py-1 text-xs font-medium text-slate-600 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-300 dark:hover:bg-slate-700"
                >
                  下一天
                  <ChevronRight className="h-3.5 w-3.5" />
                </button>
                <button
                  type="button"
                  onClick={() => handleSwitchMode('week')}
                  className="hidden items-center gap-1 rounded-lg border border-sky-200 bg-sky-50 px-2.5 py-1 text-xs font-medium text-sky-700 hover:bg-sky-100 sm:inline-flex dark:border-sky-500/30 dark:bg-sky-500/15 dark:text-sky-300 dark:hover:bg-sky-500/25"
                >
                  <Columns3 className="h-3.5 w-3.5" />
                  看该周视图
                </button>
              </div>
            </div>

            <div className="p-4">
              {selectedDayItems.length === 0 ? (
                <div className="flex flex-col items-center justify-center rounded-xl border border-dashed border-slate-200 py-10 text-center dark:border-slate-800">
                  <CalendarIcon className="h-7 w-7 text-slate-300 dark:text-slate-700" />
                  <p className="mt-2 text-xs font-medium text-slate-600 dark:text-slate-300">
                    {selectedDayParts.m}月{selectedDayParts.d}日暂无订阅更新排期
                  </p>
                  <p className="mt-1 text-[11px] text-slate-400 dark:text-slate-500">
                    点击上方月历中有标记的日期即可切换查看当日更新详情。
                  </p>
                </div>
              ) : (
                <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
                  {selectedDayItems.map((it) => renderDetailedEpisodeCard(it))}
                </div>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
