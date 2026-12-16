import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  CalendarDays,
  CheckCircle2,
  ClipboardCheck,
  Database,
  Film,
  Flame,
  Lock,
  LogOut,
  Menu,
  Moon,
  RefreshCw,
  ScanSearch,
  ScrollText,
  Search,
  Settings,
  Sun,
  Tv,
  X,
} from 'lucide-react';
import { RankingsView } from './components/RankingsView';
import type { SettingsTab } from './components/SettingsView';
import type { WebPlayTarget } from './components/WebPlayerModal';
import { apiRequest, setAuthToken } from './lib/api';
import {
  clearStoredFallbackToken,
  finalizeLoginCarrier,
  resolveInitialAuthState,
  type AuthStatusPayload,
} from './lib/authStorage';
import { isSubscriptionAnomaly } from './lib/subscriptionAnomaly';

const InstantIngestView = lazy(() =>
  import('./components/InstantIngestView').then((m) => ({ default: m.InstantIngestView }))
);
const MediaDetailModal = lazy(() =>
  import('./components/MediaDetailModal').then((m) => ({ default: m.MediaDetailModal }))
);
const EmbyLibraryView = lazy(() =>
  import('./components/RecordsAndLogsViews').then((m) => ({ default: m.EmbyLibraryView }))
);
const IngestAndRectifyView = lazy(() =>
  import('./components/RecordsAndLogsViews').then((m) => ({ default: m.IngestAndRectifyView }))
);
const LogsView = lazy(() =>
  import('./components/RecordsAndLogsViews').then((m) => ({ default: m.LogsView }))
);
const ReviewCenterView = lazy(() =>
  import('./components/ReviewQueueViews').then((m) => ({ default: m.ReviewCenterView }))
);
const SettingsView = lazy(() =>
  import('./components/SettingsView').then((m) => ({ default: m.SettingsView }))
);
const SubscriptionsView = lazy(() =>
  import('./components/SubscriptionsView').then((m) => ({ default: m.SubscriptionsView }))
);
const SubscriptionCalendarView = lazy(() =>
  import('./components/SubscriptionCalendarView').then((m) => ({
    default: m.SubscriptionCalendarView,
  }))
);
const WebPlayerModal = lazy(() =>
  import('./components/WebPlayerModal').then((m) => ({ default: m.WebPlayerModal }))
);
import type {
  AppStatePayload,
  IngestedItem,
  MediaType,
  PendingItem,
  RankingItem,
  Subscription,
  SuspectItem,
} from './types/cloudsub';

type TabKey =
  | 'rank'
  | 'instant'
  | 'subs'
  | 'calendar'
  | 'review'
  | 'emby'
  | 'ingest_rectify'
  | 'settings'
  | 'logs';

interface ToastItem {
  id: number;
  msg: string;
  tone: 'info' | 'error';
}

const TAB_META: Record<TabKey, { group: string; title: string; subtitle: string }> = {
  rank: {
    group: '发现与追更',
    title: '热门榜单',
    subtitle: '接入豆瓣、Bangumi 与 TMDB 实时热播榜单，支持一键直连订阅或立即试看。',
  },
  instant: {
    group: '发现与追更',
    title: 'Emby 虚拟点播',
    subtitle: '在 Emby 反代端口展示豆瓣 / 番剧 / TMDB 虚拟片库并注入搜索，先临时试看、看满阈值自动转正订阅。',
  },
  subs: {
    group: '发现与追更',
    title: '订阅管理',
    subtitle: '统一管理追更中与已完结/暂停订阅，支持异常筛选、单剧纠错、手动喂链与自动洗版。',
  },
  calendar: {
    group: '发现与追更',
    title: '追更日历',
    subtitle: '按周与按月查看订阅剧集播出排期与入库状态，支持一键立即轮询与 .ics 日历订阅。',
  },
  review: {
    group: '审核与维护',
    title: '待审中心',
    subtitle: '集中处理高价值待确认候选与疑似误判订阅，减少漏更与错存风险。',
  },
  emby: {
    group: '审核与维护',
    title: '媒体库',
    subtitle: '浏览并管理媒体库作品，支持查看明细、单剧纠错、封面工坊与批量维护。',
  },
  ingest_rectify: {
    group: '审核与维护',
    title: '入库与矫正',
    subtitle: '汇总归档入库时间线、媒体库纠错核验与转存命中历史。',
  },
  settings: {
    group: '系统设置',
    title: '系统设置',
    subtitle: '配置 115 媒体库、匹配与纠偏规则、规则测试台、Emby/STRM、封面工坊与定时巡检。',
  },
  logs: {
    group: '系统设置',
    title: '运行日志',
    subtitle: '全链路分级结构化日志（DEBUG / INFO / WARN / ERROR），支持按阶段与关键字过滤。',
  },
};

export default function App() {
  const [tab, setTab] = useState<TabKey>('rank');
  const [settingsInitialTab, setSettingsInitialTab] = useState<SettingsTab>('cloud');
  const [mobileNavOpen, setMobileNavOpen] = useState(false);
  const [dark, setDark] = useState<boolean>(() => {
    if (typeof window === 'undefined') return false;
    return localStorage.getItem('cloudsub_theme') === 'dark';
  });

  const [state, setState] = useState<AppStatePayload | null>(null);
  const [pendingItems, setPendingItems] = useState<PendingItem[]>([]);
  const [pendingHistory, setPendingHistory] = useState<PendingItem[]>([]);
  const [suspectItems, setSuspectItems] = useState<SuspectItem[]>([]);
  const [ingestedItems, setIngestedItems] = useState<IngestedItem[]>([]);
  const [syncing, setSyncing] = useState(false);

  // Optional Web Panel Password Protection state (active only when CLOUDSUB_WEB_PASSWORD is set)
  const [authChecked, setAuthChecked] = useState(false);
  const [authRequired, setAuthRequired] = useState(false);
  const [authenticated, setAuthenticated] = useState(false);
  const [loginPwd, setLoginPwd] = useState('');
  const [rememberDevice, setRememberDevice] = useState(true);
  const [loginErr, setLoginErr] = useState('');
  const [loggingIn, setLoggingIn] = useState(false);

  const [detailTarget, setDetailTarget] = useState<{
    tmdb_id: number;
    media_type: MediaType;
    title: string;
    year: string;
    poster?: string;
    overview?: string;
  } | null>(null);
  const [detailInitialPanel, setDetailInitialPanel] = useState<'resources' | 'rules' | 'rectify'>('resources');
  const [detailAutoRectifyNonce, setDetailAutoRectifyNonce] = useState(0);
  const [ingestInitialSubTab, setIngestInitialSubTab] = useState<'ingested' | 'rectify' | 'found' | 'offline'>('ingested');
  const [reviewInitialSubTab, setReviewInitialSubTab] = useState<'pending' | 'suspect'>('pending');
  const [reviewTabNonce, setReviewTabNonce] = useState(0);
  const [subAnomalyNonce, setSubAnomalyNonce] = useState(0);
  const [playTarget, setPlayTarget] = useState<WebPlayTarget | null>(null);

  const [toasts, setToasts] = useState<ToastItem[]>([]);

  useEffect(() => {
    document.documentElement.classList.toggle('dark', dark);
    try {
      localStorage.setItem('cloudsub_theme', dark ? 'dark' : 'light');
    } catch {
      // Ignore storage failures inside sandboxed iframes
    }
  }, [dark]);

  const pushToast = useCallback((msg: string, tone: 'info' | 'error' = 'info') => {
    const id = Date.now() + Math.random();
    setToasts((prev) => [...prev.slice(-3), { id, msg, tone }]);
    setTimeout(() => {
      setToasts((prev) => prev.filter((t) => t.id !== id));
    }, 3600);
  }, []);

  const refreshInFlightRef = useRef<Promise<void> | null>(null);
  const inFlightSubKeysRef = useRef<Set<string>>(new Set());
  const inFlightPollIdsRef = useRef<Set<number>>(new Set());
  const syncingRef = useRef(false);
  const refreshingEmbyRef = useRef(false);

  const refreshAll = useCallback(async () => {
    if (refreshInFlightRef.current) {
      return refreshInFlightRef.current;
    }
    const task = (async () => {
      try {
        const [st, pend, susp, ing] = await Promise.all([
          apiRequest<AppStatePayload>('/api/state?slim=1'),
          apiRequest<{ items: PendingItem[]; history?: PendingItem[] }>('/api/pending'),
          apiRequest<{ items: SuspectItem[] }>('/api/suspect'),
          apiRequest<{ items: IngestedItem[] }>('/api/ingested'),
        ]);
        setState(st);
        setPendingItems(pend.items || []);
        setPendingHistory(pend.history || []);
        setSuspectItems(susp.items || []);
        setIngestedItems(ing.items || []);
      } catch (err) {
        const status = (err as Error & { status?: number }).status;
        if (status === 401) {
          clearStoredFallbackToken();
          setAuthToken('');
          setAuthRequired(true);
          setAuthenticated(false);
          return;
        }
        pushToast(`数据加载失败：${(err as Error).message}`, 'error');
      } finally {
        refreshInFlightRef.current = null;
      }
    })();
    refreshInFlightRef.current = task;
    return task;
  }, [pushToast]);

  const fetchAuthStatus = useCallback((bearerToken?: string): Promise<AuthStatusPayload> => {
    if (bearerToken) {
      return apiRequest<AuthStatusPayload>('/api/auth/status', {
        skipAuthHeader: true,
        headers: { Authorization: `Bearer ${bearerToken}` },
      });
    }
    return apiRequest<AuthStatusPayload>('/api/auth/status', { skipAuthHeader: true });
  }, []);

  useEffect(() => {
    let cancelled = false;
    resolveInitialAuthState({
      checkStatus: fetchAuthStatus,
      setBearerToken: setAuthToken,
    })
      .then((res) => {
        if (cancelled) return;
        setAuthRequired(Boolean(res.authRequired));
        setAuthenticated(Boolean(res.authenticated));
        setAuthChecked(true);
        if (!res.authRequired || res.authenticated) {
          void refreshAll();
        }
      })
      .catch(() => {
        if (cancelled) return;
        setAuthChecked(true);
        setAuthenticated(true);
        void refreshAll();
      });
    return () => {
      cancelled = true;
    };
  }, [fetchAuthStatus, refreshAll]);

  const handleWebLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!loginPwd.trim()) {
      setLoginErr('请输入管理密码');
      return;
    }
    setLoggingIn(true);
    setLoginErr('');
    try {
      const loginRes = await apiRequest<{ ok: boolean; token: string }>('/api/auth/login', {
        method: 'POST',
        skipAuthHeader: true,
        body: JSON.stringify({ password: loginPwd, remember: rememberDevice }),
      });
      const carrier = await finalizeLoginCarrier({
        token: loginRes.token || '',
        remember: rememberDevice,
        checkStatus: fetchAuthStatus,
        setBearerToken: setAuthToken,
      });
      if (!carrier.authenticated) {
        setLoginErr('登录校验未通过，请确认浏览器允许 Cookie 或本地存储');
        return;
      }
      setLoginPwd('');
      setAuthenticated(true);
      await refreshAll();
    } catch (err) {
      setLoginErr((err as Error).message || '登录失败');
    } finally {
      setLoggingIn(false);
    }
  };

  const handleWebLogout = async () => {
    try {
      await apiRequest('/api/auth/logout', { method: 'POST', body: '{}' });
    } catch {
      // ignore
    }
    clearStoredFallbackToken();
    setAuthToken('');
    setAuthenticated(false);
    setState(null);
  };

  const subs = state?.subs || [];
  const activeSubsCount = useMemo(
    () => subs.filter((s) => s.status === 'active').length,
    [subs]
  );
  const doneSubsCount = useMemo(
    () => subs.filter((s) => s.status !== 'active').length,
    [subs]
  );
  const transferredCount = useMemo(
    () =>
      typeof state?.transferred_count === 'number'
        ? state.transferred_count
        : (state?.found || []).filter((f) => f.transferred).length,
    [state]
  );

  const suspectSubIds = useMemo(() => {
    const ids = new Set<number>();
    for (const item of suspectItems) {
      if (item.sub_id > 0) ids.add(item.sub_id);
    }
    return ids;
  }, [suspectItems]);

  const anomalySubsCount = useMemo(() => {
    return subs.filter((s) => isSubscriptionAnomaly(s, suspectSubIds)).length;
  }, [subs, suspectSubIds]);

  const reviewTodoCount = pendingItems.length + suspectItems.length;

  const selectedSubscription = useMemo(() => {
    if (!detailTarget) return undefined;
    const direct = subs.find(
      (s) => s.tmdb_id === detailTarget.tmdb_id && s.media_type === detailTarget.media_type
    );
    if (direct) return direct;
    const norm = (str: string) =>
      String(str || '')
        .toLowerCase()
        .replace(/[\s\-_:：·•.,!！?？'"“”‘’()（）[\]【】]/g, '');
    const targetNorm = norm(detailTarget.title);
    if (!targetNorm) return undefined;
    return subs.find(
      (s) =>
        s.media_type === detailTarget.media_type &&
        (norm(s.official || s.title) === targetNorm || norm(s.title) === targetNorm)
    );
  }, [detailTarget, subs]);

  const handleQuickSubscribe = async (item: RankingItem) => {
    const key = `${item.media_type}:${item.tmdb_id || item.title}`;
    if (inFlightSubKeysRef.current.has(key)) return;
    inFlightSubKeysRef.current.add(key);
    try {
      await apiRequest('/api/subscriptions', {
        method: 'POST',
        body: JSON.stringify({
          tmdb_id: item.tmdb_id,
          media_type: item.media_type,
          title: item.title,
          year: item.year,
          poster: item.poster,
          overview: item.overview,
          alias: item.original_title || '',
          genres: item.genres,
          region: item.region,
        }),
      });
      pushToast(`已加入订阅《${item.title}》并对齐 Emby 媒体库库存`);
      await refreshAll();
    } catch (err) {
      pushToast((err as Error).message, 'error');
    } finally {
      inFlightSubKeysRef.current.delete(key);
    }
  };

  const handlePollSub = async (id: number) => {
    if (inFlightPollIdsRef.current.has(id)) return;
    inFlightPollIdsRef.current.add(id);
    try {
      const res = await apiRequest<{ msg: string }>('/api/run', {
        method: 'POST',
        body: JSON.stringify({ id }),
      });
      pushToast(res.msg);
      await refreshAll();
    } catch (err) {
      pushToast((err as Error).message, 'error');
    } finally {
      inFlightPollIdsRef.current.delete(id);
    }
  };

  const handleTogglePause = async (sub: Subscription) => {
    const nextStatus = sub.status === 'paused' ? 'active' : 'paused';
    try {
      await apiRequest('/api/subscriptions/update', {
        method: 'POST',
        body: JSON.stringify({ id: sub.id, status: nextStatus }),
      });
      const displayName = sub.official || sub.title || `TMDB #${sub.tmdb_id}`;
      pushToast(nextStatus === 'paused' ? `已暂停《${displayName}》` : `已恢复《${displayName}》追更`);
      await refreshAll();
    } catch (err) {
      pushToast((err as Error).message, 'error');
    }
  };

  const handleSyncLibrary = async () => {
    if (syncingRef.current) return;
    syncingRef.current = true;
    setSyncing(true);
    try {
      const res = await apiRequest<{ titles: number; count: number }>('/api/lib/sync', {
        method: 'POST',
        body: '{}',
      });
      pushToast(`已读取 Emby 媒体库：${res.titles} 部作品（${res.count.toLocaleString()} 个文件）`);
      await refreshAll();
    } catch (err) {
      pushToast((err as Error).message, 'error');
    } finally {
      syncingRef.current = false;
      setSyncing(false);
    }
  };

  const handleRefreshEmby = async () => {
    if (refreshingEmbyRef.current) return;
    refreshingEmbyRef.current = true;
    try {
      const res = await apiRequest<{ msg: string }>('/api/emby/refresh', {
        method: 'POST',
        body: '{}',
      });
      pushToast(res.msg);
      await refreshAll();
    } catch (err) {
      pushToast((err as Error).message, 'error');
    } finally {
      refreshingEmbyRef.current = false;
    }
  };

  const handleOpenSubById = (subId: number) => {
    const target = subs.find((s) => s.id === subId);
    if (target) {
      setDetailInitialPanel('resources');
      setDetailAutoRectifyNonce(0);
      setDetailTarget({
        tmdb_id: target.tmdb_id,
        media_type: target.media_type,
        title: target.official || target.title || `TMDB #${target.tmdb_id}`,
        year: target.year,
        poster: target.poster,
        overview: target.overview,
      });
    }
  };

  const isPureStandalone = state?.cfg?.emby_server_mode === 'pure_standalone';

  const navGroups: Array<{
    label: string;
    items: Array<{
      key: TabKey;
      label: string;
      icon: React.ComponentType<{ className?: string }>;
      count?: number;
      alert?: boolean;
    }>;
  }> = [
    {
      label: '发现与追更',
      items: [
        { key: 'rank', label: '热门榜单', icon: Flame },
        { key: 'instant', label: isPureStandalone ? '云端虚拟点播' : 'Emby 点播', icon: Search },
        { key: 'subs', label: '订阅管理', icon: Tv, count: activeSubsCount },
        { key: 'calendar', label: '追更日历', icon: CalendarDays },
      ],
    },
    {
      label: '审核与维护',
      items: [
        {
          key: 'review',
          label: '待审中心',
          icon: ClipboardCheck,
          count: reviewTodoCount,
          alert: reviewTodoCount > 0,
        },
        { key: 'emby', label: '媒体库', icon: Database },
        { key: 'ingest_rectify', label: '入库与矫正', icon: ScanSearch, count: ingestedItems.length },
      ],
    },
    {
      label: '配置',
      items: [{ key: 'settings', label: '系统设置', icon: Settings }],
    },
  ];

  const baseMeta = TAB_META[tab];
  const meta =
    tab === 'emby'
      ? {
          ...baseMeta,
          subtitle: isPureStandalone
            ? '纯独立模式 · 直连 115 云端片库（免外部 Emby / 免 STRM），支持单集与批量管理 115 云端文件及后台海报补刮。'
            : '外部 Emby 反代模式 · 同步展示 Emby 媒体库，支持查看与清理 115 云端源文件、本地 STRM 及批量重建。',
        }
      : tab === 'instant'
        ? {
            ...baseMeta,
            title: isPureStandalone ? '云端虚拟点播' : 'Emby 虚拟点播',
            subtitle: isPureStandalone
              ? '在独立 Emby 端口提供豆瓣 / 番剧 / TMDB 虚拟片库与搜索注入，试看达标自动转正订阅。'
              : baseMeta.subtitle,
          }
        : tab === 'settings'
          ? {
              ...baseMeta,
              subtitle: isPureStandalone
                ? '当前为纯独立模式：配置 115 片库目录、独立 Emby 协议服务、客户端会话与后台定时扫库。'
                : '当前为外部 Emby 反代模式：配置 115 目录、外部 Emby 与 STRM 302 加速、封面工坊及定时巡检。',
            }
          : baseMeta;

  const renderSidebarContent = () => (
    <div className="flex h-full flex-col">
      <div className="flex h-16 items-center justify-between border-b border-slate-200 px-5 dark:border-slate-800">
        <button
          type="button"
          onClick={() => {
            setTab('rank');
            setMobileNavOpen(false);
          }}
          className="flex items-center gap-2.5 text-left whitespace-nowrap shrink-0"
        >
          <span className="flex h-8 w-8 items-center justify-center rounded-lg bg-slate-900 text-white dark:bg-sky-600">
            <Film className="h-4 w-4" />
          </span>
          <span className="text-sm font-bold tracking-tight text-slate-900 dark:text-slate-50">
            云影订阅 CloudSub
          </span>
        </button>
        <button
          type="button"
          onClick={() => setMobileNavOpen(false)}
          className="rounded-lg p-1.5 text-slate-500 hover:bg-slate-100 lg:hidden dark:text-slate-400 dark:hover:bg-slate-800"
          aria-label="关闭侧边栏"
        >
          <X className="h-4 w-4" />
        </button>
      </div>

      <nav className="flex-1 space-y-6 overflow-y-auto px-3 py-5" aria-label="主导航">
        {navGroups.map((group) => (
          <div key={group.label} className="space-y-1">
            <div className="px-3 pb-1 text-[11px] font-medium text-slate-400 dark:text-slate-500">
              {group.label}
            </div>
            {group.items.map((item) => {
              const Icon = item.icon;
              const active = tab === item.key;
              return (
                <button
                  key={item.key}
                  type="button"
                  onClick={() => {
                    setTab(item.key);
                    setMobileNavOpen(false);
                  }}
                  className={`flex w-full items-center justify-between rounded-lg px-3 py-2 text-left text-xs font-medium transition-colors whitespace-nowrap ${
                    active
                      ? 'bg-slate-900 text-white dark:bg-slate-800 dark:text-slate-50'
                      : 'text-slate-600 hover:bg-slate-100 hover:text-slate-900 dark:text-slate-400 dark:hover:bg-slate-800/60 dark:hover:text-slate-100'
                  }`}
                >
                  <span className="flex items-center gap-2.5 truncate">
                    <Icon className="h-4 w-4 shrink-0 opacity-85" />
                    <span className="truncate">{item.label}</span>
                  </span>
                  {item.count !== undefined && item.count > 0 && (
                    <span
                      className={`font-mono text-[11px] tabular-nums ${
                        active
                          ? 'text-white/80'
                          : item.alert
                            ? 'rounded bg-amber-100 px-1.5 py-0.5 font-semibold text-amber-700 dark:bg-amber-500/20 dark:text-amber-300'
                            : 'text-slate-400 dark:text-slate-500'
                      }`}
                    >
                      {item.count}
                    </span>
                  )}
                </button>
              );
            })}
          </div>
        ))}
      </nav>

      <div className="border-t border-slate-200 px-3 py-3 text-xs text-slate-500 dark:border-slate-800 dark:text-slate-400">
        <button
          type="button"
          onClick={() => {
            setTab('logs');
            setMobileNavOpen(false);
          }}
          className={`mb-2.5 flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-left text-xs font-medium transition-colors ${
            tab === 'logs'
              ? 'bg-slate-900 text-white dark:bg-slate-800 dark:text-slate-50'
              : 'text-slate-600 hover:bg-slate-100 hover:text-slate-900 dark:text-slate-400 dark:hover:bg-slate-800/60 dark:hover:text-slate-100'
          }`}
        >
          <span className="flex items-center gap-2">
            <ScrollText className="h-3.5 w-3.5 opacity-80" />
            运行日志
          </span>
          <span className="font-mono text-[10px] opacity-60">LIVE</span>
        </button>

        <div className="space-y-1.5 px-2">
          <button
            type="button"
            onClick={() => {
              setSettingsInitialTab('emby');
              setTab('settings');
              setMobileNavOpen(false);
            }}
            className="flex w-full items-center justify-between text-left transition-colors hover:text-slate-900 dark:hover:text-slate-100"
            title="点击前往切换或配置运行模式"
          >
            <span>运行模式</span>
            <span
              className={`font-medium ${
                isPureStandalone
                  ? 'text-violet-600 dark:text-violet-400'
                  : 'text-sky-600 dark:text-sky-400'
              }`}
            >
              {isPureStandalone ? '纯独立模式' : 'Emby 反代'}
            </span>
          </button>
          <div className="flex items-center justify-between">
            <span>直连归档</span>
            <span
              className={
                state?.cfg.auto_transfer
                  ? 'font-medium text-emerald-600 dark:text-emerald-400'
                  : 'text-slate-400'
              }
            >
              {state?.cfg.auto_transfer ? '自动分类入库' : '仅记录'}
            </span>
          </div>
        </div>
      </div>
    </div>
  );

  if (!authChecked) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-slate-50 text-xs text-slate-500 dark:bg-slate-950 dark:text-slate-400">
        正在加载 CloudSub…
      </div>
    );
  }

  if (authRequired && !authenticated) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-slate-50 p-4 text-slate-900 dark:bg-slate-950 dark:text-slate-100">
        <form
          onSubmit={handleWebLogin}
          className="w-full max-w-sm space-y-5 rounded-2xl border border-slate-200 bg-white p-7 shadow-sm dark:border-slate-800 dark:bg-slate-900"
        >
          <div className="flex items-center gap-3">
            <span className="flex h-10 w-10 items-center justify-center rounded-xl bg-slate-900 text-white dark:bg-sky-600">
              <Lock className="h-5 w-5" />
            </span>
            <div>
              <h1 className="text-base font-bold tracking-tight">云影订阅 CloudSub</h1>
              <p className="text-xs text-slate-500 dark:text-slate-400">已开启 Web 管理密码保护</p>
            </div>
          </div>

          <label className="block space-y-1.5">
            <span className="text-xs font-medium text-slate-700 dark:text-slate-300">管理密码</span>
            <input
              type="password"
              autoComplete="current-password"
              autoFocus
              value={loginPwd}
              onChange={(e) => setLoginPwd(e.target.value)}
              placeholder="请输入 CLOUDSUB_WEB_PASSWORD"
              className="w-full rounded-lg border border-slate-200 bg-white px-3.5 py-2.5 text-sm text-slate-900 focus:border-sky-500 focus:outline-none dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100"
            />
          </label>
          <label className="flex cursor-pointer select-none items-center gap-2 text-xs text-slate-700 dark:text-slate-300">
            <input
              type="checkbox"
              checked={rememberDevice}
              onChange={(e) => setRememberDevice(e.target.checked)}
              className="h-4 w-4 rounded border-slate-300 text-sky-600 focus:ring-sky-500 dark:border-slate-600 dark:bg-slate-950"
            />
            <span>记住此设备（30 天免登录）</span>
          </label>
          <p className="text-[11px] leading-relaxed text-slate-400 dark:text-slate-500">
            {rememberDevice
              ? '登录态优先通过 HttpOnly Cookie 在本设备保持 30 天（跨域 Cookie 受限时自动回退本地令牌），浏览器不保存明文密码。'
              : '仅本次浏览器会话有效（最长 12 小时，关闭浏览器即失效），适合公用或临时设备。'}
          </p>

          {loginErr && (
            <div className="rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-700 dark:border-rose-900 dark:bg-rose-950/60 dark:text-rose-300">
              {loginErr}
            </div>
          )}

          <button
            type="submit"
            disabled={loggingIn}
            className="w-full rounded-lg bg-slate-900 py-2.5 text-xs font-semibold text-white transition-colors hover:bg-slate-800 disabled:opacity-50 dark:bg-sky-600 dark:hover:bg-sky-500"
          >
            {loggingIn ? '验证中…' : '解锁进入控制台'}
          </button>
        </form>
      </div>
    );
  }

  return (
    <div className="flex min-h-screen w-full overflow-x-clip bg-slate-50 text-slate-900 dark:bg-slate-950 dark:text-slate-100">
      <aside className="hidden w-64 shrink-0 border-r border-slate-200 bg-white lg:block dark:border-slate-800 dark:bg-slate-900">
        <div className="sticky top-0 h-screen">{renderSidebarContent()}</div>
      </aside>

      {mobileNavOpen && (
        <div
          className="fixed inset-0 z-50 flex bg-slate-950/50 lg:hidden"
          onClick={() => setMobileNavOpen(false)}
        >
          <aside
            className="h-full w-64 bg-white shadow-2xl dark:bg-slate-900"
            onClick={(e) => e.stopPropagation()}
          >
            {renderSidebarContent()}
          </aside>
        </div>
      )}

      <div className="flex min-w-0 flex-1 flex-col">
        <header className="sticky top-0 z-30 flex h-16 items-center justify-between gap-2 border-b border-slate-200 bg-white/95 px-3 backdrop-blur-xs sm:gap-4 sm:px-8 dark:border-slate-800 dark:bg-slate-900/95">
          <div className="flex min-w-0 items-center gap-2 sm:gap-3">
            <button
              type="button"
              onClick={() => setMobileNavOpen(true)}
              className="rounded-lg p-2 text-slate-600 hover:bg-slate-100 lg:hidden dark:text-slate-300 dark:hover:bg-slate-800"
              aria-label="打开导航菜单"
            >
              <Menu className="h-5 w-5" />
            </button>
            <div className="flex items-center gap-2 truncate text-sm">
              <span className="hidden text-slate-400 sm:inline dark:text-slate-500">
                {meta.group}
              </span>
              <span className="hidden text-slate-300 sm:inline dark:text-slate-700" aria-hidden="true">
                /
              </span>
              <h1 className="truncate font-semibold text-slate-900 dark:text-slate-50">
                {meta.title}
              </h1>
            </div>
          </div>

          <div className="flex items-center gap-1.5 sm:gap-2.5 shrink-0">
            {authRequired && authenticated && (
              <button
                type="button"
                onClick={handleWebLogout}
                title="锁定退出面板"
                aria-label="锁定退出面板"
                className="rounded-lg border border-slate-200 bg-white p-2 text-slate-600 transition-colors hover:bg-slate-50 hover:text-slate-900 dark:border-slate-800 dark:bg-slate-900 dark:text-slate-300 dark:hover:bg-slate-800 dark:hover:text-slate-100"
              >
                <LogOut className="h-4 w-4" />
              </button>
            )}
            <button
              type="button"
              onClick={() => setDark((d) => !d)}
              aria-label={dark ? '切换为浅色主题' : '切换为深色主题'}
              className="rounded-lg border border-slate-200 bg-white p-2 text-slate-600 transition-colors hover:bg-slate-50 hover:text-slate-900 dark:border-slate-800 dark:bg-slate-900 dark:text-slate-300 dark:hover:bg-slate-800 dark:hover:text-slate-100"
            >
              {dark ? <Sun className="h-4 w-4" /> : <Moon className="h-4 w-4" />}
            </button>
            <button
              type="button"
              disabled={syncing}
              onClick={handleSyncLibrary}
              className="inline-flex items-center gap-1.5 rounded-lg bg-slate-900 px-3 py-2 text-xs font-medium text-white transition-colors hover:bg-slate-800 disabled:opacity-50 whitespace-nowrap shrink-0 sm:px-4 dark:bg-sky-600 dark:hover:bg-sky-500"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${syncing ? 'animate-spin' : ''}`} />
              {syncing
                ? isPureStandalone
                  ? '扫描中…'
                  : '读取中…'
                : isPureStandalone
                  ? '扫描 115 片库'
                  : '读取 Emby 库'}
            </button>
          </div>
        </header>

        <main
          className={`mx-auto w-full min-w-0 flex-1 space-y-5 px-3.5 py-4 sm:px-8 sm:py-5 ${
            tab === 'calendar' ? 'max-w-none' : 'max-w-7xl'
          }`}
        >
          {/* Compact Top System Health & Actionable Todo Strip */}
          {(() => {
            const cfg = state?.cfg;
            const missingSetup: string[] = [];
            if (cfg && !cfg.has_115cookie) missingSetup.push('115 登录');
            if (cfg && !isPureStandalone && (!cfg.emby_url || !cfg.has_emby_key)) missingSetup.push('Emby');
            const hasTodos =
              pendingItems.length > 0 ||
              suspectItems.length > 0 ||
              anomalySubsCount > 0 ||
              missingSetup.length > 0;

            return (
              <div className="flex flex-col gap-2.5 rounded-xl border border-slate-200 bg-white px-3.5 py-2.5 text-xs sm:flex-row sm:items-center sm:justify-between sm:px-4 dark:border-slate-800 dark:bg-slate-900">
                <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 text-slate-600 dark:text-slate-300">
                  {missingSetup.length > 0 ? (
                    <button
                      type="button"
                      onClick={() => {
                        setSettingsInitialTab(missingSetup.includes('115 登录') ? 'cloud' : 'emby');
                        setTab('settings');
                      }}
                      className="inline-flex items-center gap-1.5 font-medium text-amber-700 hover:underline dark:text-amber-300"
                    >
                      <span className="h-2 w-2 rounded-full bg-amber-500" />
                      待配置：{missingSetup.join(' / ')}
                    </button>
                  ) : (
                    <span className="inline-flex items-center gap-1.5 font-medium text-emerald-700 dark:text-emerald-400">
                      <span className="h-2 w-2 rounded-full bg-emerald-500" />
                      {isPureStandalone ? '115 独立库就绪' : '115 / Emby 就绪'}
                    </span>
                  )}

                  <span className="text-slate-300 dark:text-slate-700" aria-hidden="true">
                    |
                  </span>

                  <button
                    type="button"
                    onClick={() => setTab('subs')}
                    className="inline-flex items-center gap-1 hover:text-slate-900 dark:hover:text-slate-100"
                  >
                    <span>追更</span>
                    <span className="font-mono font-semibold tabular-nums text-slate-900 dark:text-slate-100">
                      {activeSubsCount}
                    </span>
                    <span className="text-slate-400">· 完结 {doneSubsCount}</span>
                  </button>

                  <span className="text-slate-300 dark:text-slate-700" aria-hidden="true">
                    ·
                  </span>

                  <button
                    type="button"
                    onClick={() => setTab('emby')}
                    className="inline-flex items-center gap-1 hover:text-slate-900 dark:hover:text-slate-100"
                  >
                    <span>{isPureStandalone ? '115 片库' : 'Emby 片库'}</span>
                    <span className="font-mono font-semibold tabular-nums text-emerald-600 dark:text-emerald-400">
                      {(state?.library_count || 0).toLocaleString()}
                    </span>
                    <span className="text-slate-400">文件</span>
                  </button>

                  <span className="hidden text-slate-300 md:inline dark:text-slate-700" aria-hidden="true">
                    ·
                  </span>

                  <button
                    type="button"
                    onClick={() => {
                      setIngestInitialSubTab('found');
                      setTab('ingest_rectify');
                    }}
                    className="hidden items-center gap-1 hover:text-slate-900 md:inline-flex dark:hover:text-slate-100"
                  >
                    <span>累计入库</span>
                    <span className="font-mono font-semibold tabular-nums text-sky-600 dark:text-sky-400">
                      {transferredCount}
                    </span>
                  </button>
                </div>

                <div className="flex flex-wrap items-center gap-2 shrink-0">
                  {pendingItems.length > 0 && (
                    <button
                      type="button"
                      onClick={() => {
                        setReviewInitialSubTab('pending');
                        setReviewTabNonce((n) => n + 1);
                        setTab('review');
                      }}
                      className="inline-flex items-center gap-1 rounded-md border border-amber-200 bg-amber-50 px-2 py-1 text-[11px] font-medium text-amber-800 transition-colors hover:bg-amber-100 dark:border-amber-500/30 dark:bg-amber-500/15 dark:text-amber-200 dark:hover:bg-amber-500/25"
                    >
                      <ClipboardCheck className="h-3 w-3" />
                      待确认 {pendingItems.length}
                    </button>
                  )}
                  {suspectItems.length > 0 && (
                    <button
                      type="button"
                      onClick={() => {
                        setReviewInitialSubTab('suspect');
                        setReviewTabNonce((n) => n + 1);
                        setTab('review');
                      }}
                      className="inline-flex items-center gap-1 rounded-md border border-rose-200 bg-rose-50 px-2 py-1 text-[11px] font-medium text-rose-700 transition-colors hover:bg-rose-100 dark:border-rose-500/30 dark:bg-rose-500/15 dark:text-rose-200 dark:hover:bg-rose-500/25"
                    >
                      <AlertTriangle className="h-3 w-3" />
                      疑似误判 {suspectItems.length}
                    </button>
                  )}
                  {anomalySubsCount > 0 && (
                    <button
                      type="button"
                      onClick={() => {
                        setSubAnomalyNonce((n) => n + 1);
                        setTab('subs');
                      }}
                      className="inline-flex items-center gap-1 rounded-md border border-amber-200 bg-amber-50 px-2 py-1 text-[11px] font-medium text-amber-800 transition-colors hover:bg-amber-100 dark:border-amber-500/30 dark:bg-amber-500/15 dark:text-amber-200 dark:hover:bg-amber-500/25"
                    >
                      <AlertTriangle className="h-3 w-3" />
                      异常订阅 {anomalySubsCount}
                    </button>
                  )}
                  {!hasTodos && (
                    <span className="text-[11px] text-slate-400 dark:text-slate-500">
                      暂无待处理异常
                    </span>
                  )}
                </div>
              </div>
            );
          })()}

          <p className="text-xs text-slate-500 dark:text-slate-400">{meta.subtitle}</p>

          {tab === 'rank' && (
            <RankingsView
              subs={subs}
              onOpenDetail={(item) => {
                setDetailInitialPanel('resources');
                setDetailAutoRectifyNonce(0);
                setDetailTarget({
                  tmdb_id: item.tmdb_id,
                  media_type: item.media_type,
                  title: item.title,
                  year: item.year,
                  poster: item.poster,
                  overview: item.overview,
                });
              }}
              onQuickSubscribe={handleQuickSubscribe}
            />
          )}

          <Suspense
            fallback={
              <div className="flex items-center justify-center rounded-xl border border-slate-200 bg-white py-14 text-xs text-slate-500 dark:border-slate-800 dark:bg-slate-900 dark:text-slate-400">
                <RefreshCw className="mr-2 h-3.5 w-3.5 animate-spin" />
                正在加载模块…
              </div>
            }
          >
            {tab === 'instant' && state?.cfg && (
              <InstantIngestView
                cfg={state.cfg}
                onRefresh={refreshAll}
                onToast={pushToast}
                onGoToEmbyProxySettings={() => {
                  setSettingsInitialTab('emby');
                  setTab('settings');
                }}
              />
            )}

            {tab === 'subs' && (
              <SubscriptionsView
                mode="active"
                anomalyJumpNonce={subAnomalyNonce}
                serverMode={state?.cfg?.emby_server_mode || 'proxy'}
                doneAction={state?.cfg?.done_action || 'keep'}
                pollIntervalMin={state?.cfg?.poll_interval_min || 30}
                subs={subs}
                suspectSubIds={suspectSubIds}
                onSelectSub={(sub) => {
                  setDetailInitialPanel('resources');
                  setDetailAutoRectifyNonce(0);
                  setDetailTarget({
                    tmdb_id: sub.tmdb_id,
                    media_type: sub.media_type,
                    title: sub.official || sub.title || `TMDB #${sub.tmdb_id}`,
                    year: sub.year,
                    poster: sub.poster,
                    overview: sub.overview,
                  });
                }}
                onSelectSubRules={(sub) => {
                  setDetailInitialPanel('rules');
                  setDetailAutoRectifyNonce(0);
                  setDetailTarget({
                    tmdb_id: sub.tmdb_id,
                    media_type: sub.media_type,
                    title: sub.official || sub.title || `TMDB #${sub.tmdb_id}`,
                    year: sub.year,
                    poster: sub.poster,
                    overview: sub.overview,
                  });
                }}
                onScrapeStrmSub={
                  state?.cfg?.emby_server_mode !== 'pure_standalone' && state?.cfg?.strm_enable
                    ? async (sub) => {
                        try {
                          const res = await apiRequest<{ ok: boolean; msg: string }>(
                            '/api/strm/nfo/scrape-show',
                            {
                              method: 'POST',
                              body: JSON.stringify({
                                sub_id: sub.id,
                                tmdb_id: sub.tmdb_id,
                                media_type: sub.media_type,
                                title: sub.official || sub.title,
                                year: sub.year,
                                force: true,
                                refresh_emby: true,
                              }),
                            }
                          );
                          pushToast(res.msg, res.ok ? 'info' : 'error');
                        } catch (err) {
                          pushToast((err as Error).message, 'error');
                        }
                      }
                    : undefined
                }
                onPlaySub={(sub) =>
                  setPlayTarget({
                    tmdbId: sub.tmdb_id,
                    mediaType: sub.media_type,
                    title: sub.official || sub.title || `TMDB #${sub.tmdb_id}`,
                    year: sub.year,
                    poster: sub.poster,
                  })
                }
                onPollSub={handlePollSub}
                onTogglePause={handleTogglePause}
                onSyncLibrary={handleSyncLibrary}
                onGoToRankings={() => setTab('rank')}
                onRefresh={refreshAll}
                onToast={pushToast}
              />
            )}

            {tab === 'calendar' && (
              <SubscriptionCalendarView
                subs={subs}
                publicUrl={state?.cfg?.public_url || ''}
                extTokenCount={state?.cfg?.ext_token_count || 0}
                onSelectSub={(sub) => {
                  setDetailInitialPanel('resources');
                  setDetailAutoRectifyNonce(0);
                  setDetailTarget({
                    tmdb_id: sub.tmdb_id,
                    media_type: sub.media_type,
                    title: sub.official || sub.title || `TMDB #${sub.tmdb_id}`,
                    year: sub.year,
                    poster: sub.poster,
                    overview: sub.overview,
                  });
                }}
                onPollSub={handlePollSub}
                onGoToSubs={() => setTab('subs')}
                onGoToRankings={() => setTab('rank')}
                onToast={pushToast}
              />
            )}

            {tab === 'review' && (
              <ReviewCenterView
                pendingItems={pendingItems}
                pendingHistory={pendingHistory}
                suspectItems={suspectItems}
                initialSubTab={reviewInitialSubTab}
                subTabNonce={reviewTabNonce}
                onRefresh={refreshAll}
                onOpenSubById={handleOpenSubById}
                onToast={pushToast}
              />
            )}

            {tab === 'emby' && (
              <EmbyLibraryView
                subs={subs}
                has115Cookie={Boolean(state?.cfg?.has_115cookie)}
                initialServerMode={state?.cfg?.emby_server_mode || 'proxy'}
                onOpenDetail={(media) => {
                  setDetailInitialPanel('resources');
                  setDetailAutoRectifyNonce(0);
                  setDetailTarget(media);
                }}
                onOpenRules={(media) => {
                  setDetailInitialPanel('rules');
                  setDetailAutoRectifyNonce(0);
                  setDetailTarget(media);
                }}
                onPlayMedia={(item) => setPlayTarget(item)}
                onSyncLibrary={handleSyncLibrary}
                onRefreshEmby={handleRefreshEmby}
                onOpenModeSettings={() => {
                  setSettingsInitialTab('emby');
                  setTab('settings');
                }}
                onOpenCoverStudio={() => {
                  setSettingsInitialTab('covers');
                  setTab('settings');
                }}
                onOpenIngestRectify={() => {
                  setIngestInitialSubTab('rectify');
                  setTab('ingest_rectify');
                }}
                onRefresh={refreshAll}
                onToast={pushToast}
              />
            )}

            {tab === 'ingest_rectify' && (
              <IngestAndRectifyView
                ingestedItems={ingestedItems}
                subs={subs}
                foundItems={state?.found || []}
                offlineActiveCount={state?.offline_active_count || 0}
                serverMode={state?.cfg?.emby_server_mode || 'proxy'}
                initialSubTab={ingestInitialSubTab}
                onRefresh={refreshAll}
                onToast={pushToast}
              />
            )}

            {tab === 'logs' && <LogsView initialLogs={state?.logs || []} />}

            {tab === 'settings' && state?.cfg && (
              <SettingsView
                cfg={state.cfg}
                subs={subs}
                initialTab={settingsInitialTab}
                onOpenInstant={() => setTab('instant')}
                onRefresh={refreshAll}
                onToast={pushToast}
              />
            )}
          </Suspense>
        </main>
      </div>

      {detailTarget && (
        <Suspense fallback={null}>
          <MediaDetailModal
            media={detailTarget}
            subscription={selectedSubscription}
            initialPanel={detailInitialPanel}
            autoRectifyNonce={detailAutoRectifyNonce}
            serverMode={state?.cfg?.emby_server_mode || 'proxy'}
            showStrmScrape={
              state?.cfg?.emby_server_mode !== 'pure_standalone' && Boolean(state?.cfg?.strm_enable)
            }
            mikanEnabled={Boolean(state?.cfg?.mikan_enable)}
            onClose={() => {
              setDetailTarget(null);
              setDetailAutoRectifyNonce(0);
            }}
            onPlayMedia={(target) => {
              setDetailTarget(null);
              setDetailAutoRectifyNonce(0);
              setPlayTarget(target);
            }}
            onRefresh={refreshAll}
            onToast={pushToast}
          />
        </Suspense>
      )}

      {playTarget && (
        <Suspense fallback={null}>
          <WebPlayerModal
            target={playTarget}
            onClose={() => setPlayTarget(null)}
            onToast={pushToast}
          />
        </Suspense>
      )}

      <div className="pointer-events-none fixed inset-x-3 bottom-4 z-50 flex flex-col gap-2 sm:inset-x-auto sm:bottom-5 sm:right-5 sm:max-w-sm">
        {toasts.map((t) => (
          <div
            key={t.id}
            className={`pointer-events-auto flex items-center gap-2 rounded-lg border px-3.5 py-2.5 text-xs font-medium shadow-lg break-words sm:px-4 sm:py-3 ${
              t.tone === 'error'
                ? 'border-rose-200 bg-rose-50 text-rose-800 dark:border-rose-900 dark:bg-rose-950 dark:text-rose-200'
                : 'border-slate-200 bg-white text-slate-800 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100'
            }`}
          >
            <CheckCircle2
              className={`h-4 w-4 shrink-0 ${
                t.tone === 'error'
                  ? 'text-rose-600 dark:text-rose-400'
                  : 'text-emerald-600 dark:text-emerald-400'
              }`}
            />
            <span>{t.msg}</span>
          </div>
        ))}
      </div>
    </div>
  );
}
