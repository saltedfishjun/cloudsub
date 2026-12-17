import { lazy, Suspense, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  Activity,
  AlertTriangle,
  ArrowUpRight,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Copy,
  Database,
  Download,
  Folder,
  Globe,
  KeyRound,
  Laptop,
  Lock,
  Pause,
  Play,
  Plus,
  RefreshCw,
  RotateCcw,
  Save,
  Search,
  Send,
  Sparkles,
  Trash2,
  Upload,
  UserX,
  X,
  Zap,
} from 'lucide-react';
import {
  apiRequest,
  formatDateTime,
  formatNextRelative,
  formatRelative,
  validateSettingsForm,
} from '../lib/api';
import { copyTextToClipboard } from '../lib/clipboard';
import {
  DEFAULT_QUALITY_CEILING_DEFAULTS,
  formatQualityCeilingShortLabel,
  QUALITY_CEILING_OPTIONS,
} from '../lib/qualityProfile';
import type {
  CloudDirItem,
  CloudEnrichJobState,
  CloudLibraryViewSummary,
  CloudScanExtraRoot,
  CloudScanReport,
  DiagnosticCheckItem,
  EmbyCoverPosterSort,
  EmbyServerMode,
  JobStatusItem,
  MediaCategory,
  QualityCeiling,
  SafeConfig,
  StandaloneSessionInfo,
  StrmNfoJobState,
  StrmNfoMode,
  Subscription,
} from '../types/cloudsub';
import { CloudQrLoginPanel } from './CloudQrLoginPanel';
import { FunctionalAuditPanel } from './FunctionalAuditPanel';

const EmbyCoverStudioView = lazy(() =>
  import('./EmbyCoverStudioView').then((m) => ({ default: m.EmbyCoverStudioView }))
);
const MatcherSandboxView = lazy(() =>
  import('./MatcherSandboxView').then((m) => ({ default: m.MatcherSandboxView }))
);

interface SettingsViewProps {
  cfg: SafeConfig;
  subs?: Subscription[];
  initialTab?: SettingsTab;
  onOpenInstant?: () => void;
  onRefresh: () => Promise<void>;
  onToast: (msg: string, tone?: 'info' | 'error') => void;
}

export type SettingsTab = 'cloud' | 'match' | 'sandbox' | 'emby' | 'covers' | 'jobs' | 'ai' | 'diag' | 'ext';

interface SettingsSectionProps {
  title: string;
  summary?: string;
  icon?: ReactNode;
  open: boolean;
  onToggle: () => void;
  headerRight?: ReactNode;
  children: ReactNode;
}

function SettingsSection({
  title,
  summary,
  icon,
  open,
  onToggle,
  headerRight,
  children,
}: SettingsSectionProps) {
  return (
    <section className="overflow-hidden rounded-xl border border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-900">
      <div className="flex items-center justify-between gap-3 px-4 py-3 sm:px-5">
        <button
          type="button"
          onClick={onToggle}
          aria-expanded={open}
          className="flex min-w-0 flex-1 items-center gap-2.5 text-left"
        >
          <ChevronDown
            className={`h-4 w-4 shrink-0 text-slate-400 transition-transform duration-150 ${
              open ? '' : '-rotate-90'
            }`}
          />
          {icon && <span className="shrink-0">{icon}</span>}
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-baseline gap-x-2.5 gap-y-0.5">
              <h3 className="text-sm font-semibold text-slate-900 dark:text-slate-100">{title}</h3>
              {summary && (
                <span className="truncate font-mono text-[11px] tabular-nums text-slate-500 dark:text-slate-400">
                  {summary}
                </span>
              )}
            </div>
          </div>
        </button>
        {headerRight && <div className="shrink-0">{headerRight}</div>}
      </div>
      {open && (
        <div className="border-t border-slate-100 px-4 py-4 sm:px-5 sm:py-5 dark:border-slate-800/80">
          {children}
        </div>
      )}
    </section>
  );
}

const DEFAULT_OPEN_SECTIONS: Record<string, boolean> = {
  cloud_login: true,
  cloud_paths: true,
  cloud_categories: false,
  cloud_transfer: false,
  cloud_upstream: false,
  cloud_maintenance: false,
  match_core: true,
  match_words: false,
  match_replace: false,
  emby_mode: true,
  emby_source: true,
  emby_sessions: false,
  emby_strm: false,
  emby_strm_nfo: true,
  emby_poster: false,
  jobs_config: false,
  ai_llm: true,
  ai_wecom: false,
  diag_functional: true,
  diag_env: true,
  ext_tokens: true,
  ext_examples: false,
};

export function SettingsView({
  cfg,
  subs = [],
  initialTab,
  onOpenInstant,
  onRefresh,
  onToast,
}: SettingsViewProps) {
  const [tab, setTab] = useState<SettingsTab>(initialTab || 'cloud');
  const [form, setForm] = useState<SafeConfig>(cfg);
  const [saving, setSaving] = useState(false);
  const [openSections, setOpenSections] = useState<Record<string, boolean>>(DEFAULT_OPEN_SECTIONS);
  const [, setClockTick] = useState(0);

  // Write-only secret inputs (never pre-filled from server)
  const [tmdbKey, setTmdbKey] = useState('');
  const [embyKey, setEmbyKey] = useState('');
  const [embyStandalonePassword, setEmbyStandalonePassword] = useState('');
  const [llmKey, setLlmKey] = useState('');
  const [llmSearchKey, setLlmSearchKey] = useState('');
  const [testingSearch, setTestingSearch] = useState(false);
  const [wecomSecret, setWecomSecret] = useState('');
  const [extTokens, setExtTokens] = useState('');
  const [confirmClearDemo, setConfirmClearDemo] = useState(false);
  const [clearingDemo, setClearingDemo] = useState(false);

  // words_replace state
  const [wrText, setWrText] = useState('');
  const [wrSavedText, setWrSavedText] = useState('');
  const [wrLoaded, setWrLoaded] = useState(false);
  const [wrBuiltinCount, setWrBuiltinCount] = useState(0);

  // jobs state
  const [jobs, setJobs] = useState<JobStatusItem[]>([]);
  const [refreshingJobs, setRefreshingJobs] = useState(false);
  const [runningJob, setRunningJob] = useState<string | null>(null);
  const [testingEmby, setTestingEmby] = useState(false);
  const [testingTmdb, setTestingTmdb] = useState(false);
  const [testingMikan, setTestingMikan] = useState(false);
  const [syncingStrmMode, setSyncingStrmMode] = useState<null | 'auto' | 'cloud'>(null);
  const [scrapingStrmNfo, setScrapingStrmNfo] = useState(false);
  const [strmNfoSummary, setStrmNfoSummary] = useState<{
    mode: StrmNfoMode;
    strmDir: string;
    totalShows: number;
    episodeGroupShows: number;
    job: StrmNfoJobState;
  } | null>(null);
  const [scanning115Cloud, setScanning115Cloud] = useState(false);
  const [enrichingCloud, setEnrichingCloud] = useState(false);
  const [standaloneSessions, setStandaloneSessions] = useState<StandaloneSessionInfo[]>([]);
  const [revokingSessionId, setRevokingSessionId] = useState<string | null>(null);
  const [clearingPosterCache, setClearingPosterCache] = useState(false);
  const [standaloneSummary, setStandaloneSummary] = useState<{
    serverId: string;
    titleCount: number;
    episodeCount: number;
    sessionCount: number;
    watchStateCount: number;
    lastScanAt: number;
    scanReport?: CloudScanReport | null;
    enrichJob?: CloudEnrichJobState;
    dynamicViews?: CloudLibraryViewSummary[];
  } | null>(null);
  const [posterCacheStats, setPosterCacheStats] = useState<{
    fileCount: number;
    totalBytes: number;
    memoryEntries: number;
    maxBytes: number;
  } | null>(null);
  const [exportingBackup, setExportingBackup] = useState(false);
  const [restoringBackup, setRestoringBackup] = useState(false);
  const [runningDiag, setRunningDiag] = useState(false);
  const [diagItems, setDiagItems] = useState<DiagnosticCheckItem[] | null>(null);
  const [generatedToken, setGeneratedToken] = useState<{ token: string; perm: 'ro' | 'rw' } | null>(null);
  const [tokenBusy, setTokenBusy] = useState(false);
  const backupInputRef = useRef<HTMLInputElement | null>(null);

  // Directory Picker Modal state (no ttd staging/repeat pickers)
  const [dirPicker, setDirPicker] = useState<{
    open: boolean;
    target: 'cdir' | 'library' | 'ali' | 'extra_root';
    title: string;
    stack: Array<{ cid: string; name: string }>;
    dirs: CloudDirItem[];
  }>({
    open: false,
    target: 'library',
    title: '',
    stack: [{ cid: '0', name: '根目录' }],
    dirs: [],
  });

  const toggleSection = (key: string) => {
    setOpenSections((prev) => ({ ...prev, [key]: !prev[key] }));
  };

  const getTabSectionKeys = (currentTab: SettingsTab): string[] => {
    switch (currentTab) {
      case 'cloud':
        return [
          'cloud_login',
          'cloud_paths',
          'cloud_categories',
          'cloud_transfer',
          'cloud_upstream',
          'cloud_maintenance',
        ];
      case 'match':
        return ['match_core', 'match_quality_ceiling', 'match_words', 'match_replace'];
      case 'emby':
        return form.emby_server_mode === 'pure_standalone'
          ? ['emby_mode', 'emby_source', 'emby_sessions', 'emby_poster']
          : ['emby_mode', 'emby_source', 'emby_strm', 'emby_strm_nfo', 'emby_poster'];
      case 'jobs':
        return ['jobs_config'];
      case 'ai':
        return ['ai_llm', 'ai_wecom'];
      case 'diag':
        return ['diag_functional', 'diag_env'];
      case 'ext':
        return ['ext_tokens', 'ext_examples'];
      default:
        return [];
    }
  };

  const tabSectionKeys = getTabSectionKeys(tab);
  const allTabSectionsOpen =
    tabSectionKeys.length > 0 && tabSectionKeys.every((k) => Boolean(openSections[k]));

  const toggleAllTabSections = () => {
    const nextVal = !allTabSectionsOpen;
    setOpenSections((prev) => {
      const next = { ...prev };
      for (const k of tabSectionKeys) next[k] = nextVal;
      return next;
    });
  };

  const fetchJobs = async () => {
    setRefreshingJobs(true);
    try {
      const res = await apiRequest<{ items: JobStatusItem[] }>('/api/jobs');
      setJobs(res.items || []);
    } catch {
      // Ignore transient failure
    } finally {
      setRefreshingJobs(false);
    }
  };

  useEffect(() => {
    setForm(cfg);
  }, [cfg]);

  useEffect(() => {
    if (initialTab) setTab(initialTab);
  }, [initialTab]);

  const fetchStandaloneStatus = async () => {
    try {
      const res = await apiRequest<{
        standalone?: {
          serverId: string;
          titleCount: number;
          episodeCount: number;
          sessionCount: number;
          watchStateCount: number;
          lastScanAt: number;
          scanReport?: CloudScanReport | null;
          enrichJob?: CloudEnrichJobState;
          dynamicViews?: CloudLibraryViewSummary[];
        };
        poster_cache?: {
          fileCount: number;
          totalBytes: number;
          memoryEntries: number;
          maxBytes: number;
        };
      }>('/api/emby-proxy/status');
      if (res.standalone) setStandaloneSummary(res.standalone);
      if (res.poster_cache) setPosterCacheStats(res.poster_cache);
    } catch {
      // Ignore transient status fetch failure
    }
  };

  const fetchStrmNfoStatus = async () => {
    try {
      const res = await apiRequest<{
        ok: boolean;
        mode: StrmNfoMode;
        strmDir: string;
        totalShows: number;
        episodeGroupShows: number;
        job: StrmNfoJobState;
      }>('/api/strm/nfo/status');
      if (res.ok) {
        setStrmNfoSummary({
          mode: res.mode,
          strmDir: res.strmDir,
          totalShows: res.totalShows,
          episodeGroupShows: res.episodeGroupShows,
          job: res.job,
        });
      }
    } catch {
      // Ignore transient failure
    }
  };

  useEffect(() => {
    if (tab === 'match' && !wrLoaded) {
      apiRequest<{ text: string; builtin: Array<[string, string]> }>('/api/words_replace')
        .then((res) => {
          const text = res.text || '';
          setWrText(text);
          setWrSavedText(text);
          setWrBuiltinCount((res.builtin || []).length);
          setWrLoaded(true);
        })
        .catch(() => {});
    }
    if (tab === 'jobs') {
      void fetchJobs();
    }
    if (tab === 'emby') {
      void fetchStandaloneStatus();
      void fetchStrmNfoStatus();
      apiRequest<{ items: StandaloneSessionInfo[] }>('/api/emby/standalone/sessions')
        .then((res) => setStandaloneSessions(res.items || []))
        .catch(() => {});
    }
  }, [tab, wrLoaded]);

  const formDirty = useMemo(() => {
    const hasSecretEdits = Boolean(
      tmdbKey.trim() ||
        embyKey.trim() ||
        embyStandalonePassword.trim() ||
        llmKey.trim() ||
        llmSearchKey.trim() ||
        wecomSecret.trim() ||
        extTokens.trim()
    );
    if (hasSecretEdits) return true;
    try {
      return JSON.stringify(form) !== JSON.stringify(cfg);
    } catch {
      return false;
    }
  }, [
    form,
    cfg,
    tmdbKey,
    embyKey,
    embyStandalonePassword,
    llmKey,
    llmSearchKey,
    wecomSecret,
    extTokens,
  ]);

  const wrDirty = wrLoaded && wrText !== wrSavedText;
  const hasUnsavedChanges = formDirty || wrDirty;

  useEffect(() => {
    if (!hasUnsavedChanges) return;
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = '';
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => window.removeEventListener('beforeunload', onBeforeUnload);
  }, [hasUnsavedChanges]);

  const handleDiscardChanges = () => {
    setForm(cfg);
    setTmdbKey('');
    setEmbyKey('');
    setEmbyStandalonePassword('');
    setLlmKey('');
    setLlmSearchKey('');
    setWecomSecret('');
    setExtTokens('');
    if (wrLoaded) setWrText(wrSavedText);
    onToast('已恢复为当前已保存的配置');
  };

  const hasRunningJob = jobs.some((j) => j.running);
  useEffect(() => {
    if (tab !== 'jobs') return;
    let inFlight = false;
    const intervalMs = hasRunningJob ? 5000 : 15000;
    const timer = window.setInterval(() => {
      if (document.hidden || inFlight) return;
      setClockTick((t) => t + 1);
      inFlight = true;
      void fetchJobs().finally(() => {
        inFlight = false;
      });
    }, intervalMs);
    return () => window.clearInterval(timer);
  }, [tab, hasRunningJob]);

  useEffect(() => {
    if (tab !== 'emby' || !standaloneSummary?.enrichJob?.running) return;
    let inFlight = false;
    const timer = window.setInterval(() => {
      if (document.hidden || inFlight) return;
      inFlight = true;
      void fetchStandaloneStatus().finally(() => {
        inFlight = false;
      });
    }, 2000);
    return () => window.clearInterval(timer);
  }, [tab, standaloneSummary?.enrichJob?.running]);

  useEffect(() => {
    if (tab !== 'emby' || !strmNfoSummary?.job?.running) return;
    let inFlight = false;
    const timer = window.setInterval(() => {
      if (document.hidden || inFlight) return;
      inFlight = true;
      void fetchStrmNfoStatus().finally(() => {
        inFlight = false;
      });
    }, 2000);
    return () => window.clearInterval(timer);
  }, [tab, strmNfoSummary?.job?.running]);

  const handleSaveSettings = async () => {
    if (saving) return;
    if (formDirty || !wrDirty) {
      const validationErr = validateSettingsForm(form);
      if (validationErr) {
        onToast(validationErr, 'error');
        return;
      }
    }
    setSaving(true);
    try {
      if (formDirty || !wrDirty) {
        await apiRequest('/api/settings', {
          method: 'POST',
          body: JSON.stringify({
            ...form,
            tmdb_api_key: tmdbKey || undefined,
            emby_api_key: embyKey || undefined,
            emby_standalone_password: embyStandalonePassword || undefined,
            llm_api_key: llmKey || undefined,
            llm_search_api_key: llmSearchKey || undefined,
            wecom_secret: wecomSecret || undefined,
            ext_tokens: extTokens || undefined,
          }),
        });
        setTmdbKey('');
        setEmbyKey('');
        setEmbyStandalonePassword('');
        setLlmKey('');
        setLlmSearchKey('');
        setWecomSecret('');
        setExtTokens('');
      }
      if (wrDirty) {
        await apiRequest('/api/words_replace', {
          method: 'POST',
          body: JSON.stringify({ text: wrText }),
        });
        setWrSavedText(wrText);
      }
      onToast('系统设置已保存并立即生效');
      await onRefresh();
      if (tab === 'jobs') {
        await fetchJobs();
      }
    } catch (err) {
      onToast((err as Error).message, 'error');
    } finally {
      setSaving(false);
    }
  };

  const handleScan115CloudLibrary = async () => {
    if (scanning115Cloud) return;
    setScanning115Cloud(true);
    try {
      const res = await apiRequest<{
        ok: boolean;
        msg: string;
        standalone?: {
          serverId: string;
          titleCount: number;
          episodeCount: number;
          sessionCount: number;
          watchStateCount: number;
          lastScanAt: number;
          scanReport?: CloudScanReport | null;
          enrichJob?: CloudEnrichJobState;
          dynamicViews?: CloudLibraryViewSummary[];
        };
      }>('/api/emby/standalone/scan-115', { method: 'POST', body: '{}', timeoutMs: 180_000 });
      if (res.standalone) setStandaloneSummary(res.standalone);
      onToast(res.msg, res.ok ? 'info' : 'error');
    } catch (err) {
      onToast((err as Error).message, 'error');
    } finally {
      setScanning115Cloud(false);
    }
  };

  const handleEnrich115CloudLibrary = async (
    action: 'start' | 'pause' | 'resume' = 'start',
    forceAll = false
  ) => {
    if (enrichingCloud) return;
    setEnrichingCloud(true);
    try {
      const res = await apiRequest<{
        ok: boolean;
        msg: string;
        standalone?: {
          serverId: string;
          titleCount: number;
          episodeCount: number;
          sessionCount: number;
          watchStateCount: number;
          lastScanAt: number;
          scanReport?: CloudScanReport | null;
          enrichJob?: CloudEnrichJobState;
          dynamicViews?: CloudLibraryViewSummary[];
        };
      }>('/api/emby/standalone/enrich', {
        method: 'POST',
        body: JSON.stringify({ action, force_all: forceAll }),
      });
      if (res.standalone) setStandaloneSummary(res.standalone);
      onToast(res.msg, res.ok ? 'info' : 'error');
    } catch (err) {
      onToast((err as Error).message, 'error');
    } finally {
      setEnrichingCloud(false);
    }
  };

  const handleStrmNfoAction = async (
    action: 'start' | 'pause' | 'resume',
    scope?: 'episode_group_only' | 'all',
    force?: boolean
  ) => {
    if (scrapingStrmNfo) return;
    setScrapingStrmNfo(true);
    try {
      const res = await apiRequest<{
        ok: boolean;
        msg: string;
        summary?: {
          mode: StrmNfoMode;
          strmDir: string;
          totalShows: number;
          episodeGroupShows: number;
          job: StrmNfoJobState;
        };
      }>('/api/strm/nfo/scrape-all', {
        method: 'POST',
        body: JSON.stringify({ action, scope, force }),
      });
      if (res.summary) setStrmNfoSummary(res.summary);
      onToast(res.msg, res.ok ? 'info' : 'error');
    } catch (err) {
      onToast((err as Error).message, 'error');
    } finally {
      setScrapingStrmNfo(false);
    }
  };

  const handleRevokeSession = async (id: string) => {
    setRevokingSessionId(id);
    try {
      const res = await apiRequest<{
        ok: boolean;
        msg: string;
        items?: StandaloneSessionInfo[];
      }>('/api/emby/standalone/sessions/revoke', {
        method: 'POST',
        body: JSON.stringify({ id }),
      });
      if (Array.isArray(res.items)) {
        setStandaloneSessions(res.items);
        setStandaloneSummary((prev) =>
          prev ? { ...prev, sessionCount: res.items!.length } : prev
        );
      } else {
        setStandaloneSessions((prev) => prev.filter((item) => item.id !== id));
      }
      onToast(res.msg || '已将设备踢下线', res.ok ? 'info' : 'error');
    } catch (err) {
      onToast((err as Error).message, 'error');
    } finally {
      setRevokingSessionId(null);
    }
  };

  const handleClearPosterCache = async () => {
    setClearingPosterCache(true);
    try {
      const res = await apiRequest<{
        ok: boolean;
        removedFiles: number;
        freedBytes: number;
        stats?: {
          fileCount: number;
          totalBytes: number;
          memoryEntries: number;
          maxBytes: number;
        };
      }>('/api/poster-cache/clear', { method: 'POST', body: '{}' });
      if (res.stats) setPosterCacheStats(res.stats);
      const mb = (res.freedBytes / (1024 * 1024)).toFixed(1);
      onToast(`已清空海报磁盘缓存（释放 ${res.removedFiles} 张，${mb} MB）`);
    } catch (err) {
      onToast((err as Error).message, 'error');
    } finally {
      setClearingPosterCache(false);
    }
  };

  const handleClearDemoData = async () => {
    setClearingDemo(true);
    try {
      const res = await apiRequest<{ msg: string }>('/api/system/clear_demo', {
        method: 'POST',
        body: '{}',
      });
      setConfirmClearDemo(false);
      onToast(res.msg);
      await onRefresh();
    } catch (err) {
      onToast((err as Error).message, 'error');
    } finally {
      setClearingDemo(false);
    }
  };

  const handleExportBackup = async () => {
    setExportingBackup(true);
    try {
      const data = await apiRequest<Record<string, unknown>>('/api/system/backup');
      const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `cloudsub-backup-${new Date().toISOString().slice(0, 10)}.json`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
      onToast('已导出脱敏配置与订阅备份（不包含云盘 Cookie 与密钥）');
    } catch (err) {
      onToast((err as Error).message, 'error');
    } finally {
      setExportingBackup(false);
    }
  };

  const handleImportBackupFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    setRestoringBackup(true);
    try {
      const text = await file.text();
      const parsed = JSON.parse(text) as unknown;
      const res = await apiRequest<{ ok: boolean; msg: string }>('/api/system/backup/restore', {
        method: 'POST',
        body: JSON.stringify(parsed),
      });
      onToast(res.msg);
      await onRefresh();
    } catch (err) {
      onToast(`恢复备份失败：${(err as Error).message}`, 'error');
    } finally {
      setRestoringBackup(false);
    }
  };

  const openDirPicker = async (target: 'cdir' | 'library' | 'ali' | 'extra_root') => {
    const isAli = target === 'ali';
    const rootCid = isAli ? 'root' : '0';
    const titleMap = {
      library: '选择 115 最终媒体库根目录（自动分类归档目标）',
      cdir: '选择 115 接收暂存目录（仅用于转存改名瞬间缓冲）',
      ali: '选择阿里云盘秒传暂存目录',
      extra_root: '添加额外的 115 扫描根目录（纯独立片库多根扫描）',
    };
    const res = await apiRequest<{ dirs: CloudDirItem[] }>(
      isAli ? `/api/ali/dirs?parent=${rootCid}` : `/api/115/dirs?cid=${rootCid}`
    );
    setDirPicker({
      open: true,
      target,
      title: titleMap[target],
      stack: [{ cid: rootCid, name: '根目录' }],
      dirs: res.dirs || [],
    });
  };

  const navigateDir = async (cid: string, name: string) => {
    const isAli = dirPicker.target === 'ali';
    const res = await apiRequest<{ dirs: CloudDirItem[] }>(
      isAli ? `/api/ali/dirs?parent=${encodeURIComponent(cid)}` : `/api/115/dirs?cid=${encodeURIComponent(cid)}`
    );
    const idx = dirPicker.stack.findIndex((s) => s.cid === cid);
    const nextStack =
      idx >= 0 ? dirPicker.stack.slice(0, idx + 1) : [...dirPicker.stack, { cid, name }];
    setDirPicker((prev) => ({
      ...prev,
      stack: nextStack,
      dirs: res.dirs || [],
    }));
  };

  const confirmDirPick = async () => {
    const current = dirPicker.stack[dirPicker.stack.length - 1];
    const fullPath = dirPicker.stack.map((s) => s.name).join('/');
    if (dirPicker.target === 'extra_root') {
      const existing = form.cloud_scan_extra_roots || [];
      if (current.cid === (form.library_root_cid || '').trim()) {
        onToast('该目录已经是主媒体库根目录，无需重复添加', 'error');
        setDirPicker((prev) => ({ ...prev, open: false }));
        return;
      }
      if (existing.some((r) => r.cid === current.cid)) {
        onToast('该目录已在额外扫描根目录列表中', 'error');
        setDirPicker((prev) => ({ ...prev, open: false }));
        return;
      }
      const nextRoots: CloudScanExtraRoot[] = [
        ...existing,
        { cid: current.cid, name: current.name === '根目录' ? fullPath : current.name },
      ];
      setForm((prev) => ({ ...prev, cloud_scan_extra_roots: nextRoots }));
      setDirPicker((prev) => ({ ...prev, open: false }));
      await apiRequest('/api/settings', {
        method: 'POST',
        body: JSON.stringify({ cloud_scan_extra_roots: nextRoots }),
      });
      onToast(`已添加额外 115 扫描根目录：${fullPath}`);
      await onRefresh();
      return;
    }

    const patch: Partial<SafeConfig> = {};
    if (dirPicker.target === 'library') {
      patch.library_root_cid = current.cid;
      patch.library_root_path = fullPath;
    } else if (dirPicker.target === 'cdir') {
      patch.cdir_cid = current.cid;
      patch.cdir_path = fullPath;
    } else {
      patch.ali_parent_id = current.cid;
      patch.ali_path = fullPath;
    }
    setForm((prev) => ({ ...prev, ...patch }));
    setDirPicker((prev) => ({ ...prev, open: false }));
    await apiRequest('/api/settings', { method: 'POST', body: JSON.stringify(patch) });
    onToast(`已更新目录：${fullPath}`);
    await onRefresh();
  };

  const updateExtraRootCategory = (cid: string, category: string) => {
    const nextRoots = (form.cloud_scan_extra_roots || []).map((r) =>
      r.cid === cid
        ? {
            ...r,
            category:
              category === '电影' || category === '剧集' || category === '动漫' || category === '纪录片'
                ? (category as MediaCategory)
                : undefined,
          }
        : r
    );
    setForm((prev) => ({ ...prev, cloud_scan_extra_roots: nextRoots }));
  };

  const removeExtraRoot = (cid: string) => {
    const nextRoots = (form.cloud_scan_extra_roots || []).filter((r) => r.cid !== cid);
    setForm((prev) => ({ ...prev, cloud_scan_extra_roots: nextRoots }));
  };

  const handleSaveWordsReplace = async () => {
    try {
      const res = await apiRequest<{ saved: number; invalid: string[] }>('/api/words_replace', {
        method: 'POST',
        body: JSON.stringify({ text: wrText }),
      });
      setWrSavedText(wrText);
      onToast(
        res.invalid.length > 0
          ? `已保存 ${res.saved} 条规则，忽略 ${res.invalid.length} 条格式无效行`
          : `已保存 ${res.saved} 条标题纠偏规则`
      );
    } catch (err) {
      onToast((err as Error).message, 'error');
    }
  };

  const handleTestEmbyRead = async () => {
    setTestingEmby(true);
    try {
      const res = await apiRequest<{ msg: string }>('/api/emby/refresh', {
        method: 'POST',
        body: '{}',
      });
      onToast(res.msg);
      await onRefresh();
    } catch (err) {
      onToast((err as Error).message, 'error');
    } finally {
      setTestingEmby(false);
    }
  };

  const handleTestTmdb = async () => {
    setTestingTmdb(true);
    try {
      const res = await apiRequest<{ ok: boolean; msg: string }>('/api/test/tmdb', {
        method: 'POST',
        body: JSON.stringify({
          tmdb_api_key: tmdbKey || undefined,
          tmdb_base: form.tmdb_base || '',
          tmdb_proxy: form.tmdb_proxy || '',
          tmdb_image_base: form.tmdb_image_base || '',
        }),
      });
      onToast(res.msg, res.ok ? 'info' : 'error');
    } catch (err) {
      onToast((err as Error).message, 'error');
    } finally {
      setTestingTmdb(false);
    }
  };

  const handleTestMikan = async () => {
    setTestingMikan(true);
    try {
      const res = await apiRequest<{ ok: boolean; msg: string }>('/api/test/mikan', {
        method: 'POST',
        body: JSON.stringify({
          mikan_base_url: form.mikan_base_url || '',
          mikan_proxy: form.mikan_proxy || '',
        }),
      });
      onToast(res.msg, res.ok ? 'info' : 'error');
    } catch (err) {
      onToast((err as Error).message, 'error');
    } finally {
      setTestingMikan(false);
    }
  };

  const handleSyncStrm = async (mode: 'auto' | 'cloud' = 'cloud') => {
    setSyncingStrmMode(mode);
    try {
      const res = await apiRequest<{ msg: string }>('/api/strm/sync', {
        method: 'POST',
        body: JSON.stringify({ mode }),
      });
      onToast(res.msg);
      await onRefresh();
    } catch (err) {
      onToast((err as Error).message, 'error');
    } finally {
      setSyncingStrmMode(null);
    }
  };

  const handleRunJob = async (key: string) => {
    setRunningJob(key);
    try {
      const res = await apiRequest<{ job: JobStatusItem }>('/api/jobs/run', {
        method: 'POST',
        body: JSON.stringify({ name: key }),
      });
      setJobs((prev) => prev.map((j) => (j.key === key ? res.job : j)));
      onToast(`任务「${res.job.name}」执行完成`);
      await onRefresh();
    } catch (err) {
      onToast((err as Error).message, 'error');
    } finally {
      setRunningJob(null);
    }
  };

  const handleTestLlm = async () => {
    try {
      const res = await apiRequest<{ reply: string }>('/api/llm/test');
      onToast(res.reply);
    } catch (err) {
      onToast((err as Error).message, 'error');
    }
  };

  const handleTestLlmSearch = async () => {
    setTestingSearch(true);
    try {
      const res = await apiRequest<{ ok: boolean; msg: string; results: Array<{ title: string }> }>(
        '/api/audit/test-search',
        { method: 'POST', body: JSON.stringify({ query: '海贼王 航海王 1999' }) }
      );
      const first = res.results?.[0]?.title ? `（首条：${res.results[0].title}）` : '';
      onToast(`${res.msg}${first}`);
    } catch (err) {
      onToast((err as Error).message, 'error');
    } finally {
      setTestingSearch(false);
    }
  };

  const handleTestWecom = async (mode: 'single' | 'all_styles' = 'single') => {
    try {
      const res = await apiRequest<{ msg: string }>('/api/wecom/notify', {
        method: 'POST',
        body: JSON.stringify({
          mode,
          style: form.wecom_style || 'news',
          sample: true,
        }),
      });
      onToast(res.msg);
    } catch (err) {
      onToast((err as Error).message, 'error');
    }
  };

  const handleRunDiagnostics = async () => {
    setRunningDiag(true);
    try {
      const res = await apiRequest<{ ok: boolean; items: DiagnosticCheckItem[] }>('/api/system/diagnostics');
      setDiagItems(res.items || []);
      const errs = (res.items || []).filter((x) => x.status === 'error').length;
      onToast(errs === 0 ? '环境体检完成：已配置项均正常连通' : `环境体检完成：发现 ${errs} 项异常`, errs > 0 ? 'error' : 'info');
    } catch (err) {
      onToast(`体检请求失败：${(err as Error).message}`, 'error');
    } finally {
      setRunningDiag(false);
    }
  };

  const handleGenerateToken = async (readonly: boolean) => {
    setTokenBusy(true);
    try {
      const res = await apiRequest<{ ok: boolean; token: string; perm: 'ro' | 'rw' }>(
        '/api/settings/ext_tokens/generate',
        { method: 'POST', body: JSON.stringify({ readonly }) }
      );
      setGeneratedToken({ token: res.token, perm: res.perm });
      onToast(`已生成随机${readonly ? '只读' : '读写'} Token，请及时复制保存`);
      await onRefresh();
    } catch (err) {
      onToast((err as Error).message, 'error');
    } finally {
      setTokenBusy(false);
    }
  };

  const handleClearTokens = async () => {
    setTokenBusy(true);
    try {
      const res = await apiRequest<{ ok: boolean; msg: string }>('/api/settings/ext_tokens/clear', {
        method: 'POST',
        body: '{}',
      });
      setGeneratedToken(null);
      onToast(res.msg);
      await onRefresh();
    } catch (err) {
      onToast((err as Error).message, 'error');
    } finally {
      setTokenBusy(false);
    }
  };

  const handleCopyToken = async (tk: string) => {
    const res = await copyTextToClipboard(tk);
    if (res.ok) {
      onToast('已复制 Token 到剪贴板');
    } else {
      onToast('复制失败，请手动选中复制', 'error');
    }
  };

  const isPureStandaloneMode = form.emby_server_mode === 'pure_standalone';
  const modeChangedUnsaved =
    (form.emby_server_mode || 'proxy') !== (cfg.emby_server_mode || 'proxy');

  const tabs: Array<{ id: SettingsTab; label: string }> = [
    { id: 'cloud', label: '网盘与路径' },
    { id: 'match', label: '匹配与纠偏' },
    { id: 'sandbox', label: '规则测试台' },
    { id: 'emby', label: isPureStandaloneMode ? '独立片库服务' : 'Emby 反代与 STRM' },
    ...(!isPureStandaloneMode ? [{ id: 'covers' as SettingsTab, label: '封面工坊' }] : []),
    { id: 'jobs', label: '定时巡检' },
    { id: 'ai', label: 'AI 与企微' },
    { id: 'diag', label: '诊断与自检' },
    { id: 'ext', label: '对外 API' },
  ];

  const readinessItems = useMemo(() => {
    const isStandalone = (cfg.emby_server_mode || 'proxy') === 'pure_standalone';
    const has115 = Boolean(cfg.has_115cookie);
    const hasLibRoot = Boolean((cfg.library_root_cid || '').trim());
    const hasEmby = isStandalone
      ? Boolean(cfg.emby_proxy_status?.listening)
      : Boolean((cfg.emby_url || '').trim() && cfg.has_emby_key);
    const hasTmdb = Boolean(cfg.has_tmdb_key);
    const hasAiOrNotify = Boolean(cfg.has_llm_key || cfg.has_wecom_secret);
    return [
      {
        key: '115',
        label: has115 ? (hasLibRoot ? '115 已登录' : '115 缺根目录') : '115 未登录',
        ready: has115 && hasLibRoot,
        required: true,
        targetTab: 'cloud' as SettingsTab,
        openKey: has115 ? 'cloud_paths' : 'cloud_login',
      },
      {
        key: 'emby',
        label: isStandalone
          ? hasEmby
            ? '独立 Emby 运行中'
            : '独立端口未开'
          : hasEmby
            ? 'Emby 已对接'
            : 'Emby 未配置',
        ready: hasEmby,
        required: true,
        targetTab: 'emby' as SettingsTab,
        openKey: isStandalone ? 'emby_mode' : 'emby_source',
      },
      {
        key: 'tmdb',
        label: hasTmdb ? 'TMDB 已就绪' : 'TMDB 未填 Key',
        ready: hasTmdb,
        required: true,
        targetTab: 'cloud' as SettingsTab,
        openKey: 'cloud_upstream',
      },
      {
        key: 'ai',
        label: hasAiOrNotify ? 'AI / 通知已配' : 'AI / 通知可选',
        ready: hasAiOrNotify,
        required: false,
        targetTab: 'ai' as SettingsTab,
        openKey: 'ai_llm',
      },
    ];
  }, [cfg]);

  const coreReadyCount = readinessItems.filter((x) => x.required && x.ready).length;
  const coreTotalCount = readinessItems.filter((x) => x.required).length;

  const excludeWordCount = (form.exclude_words || '')
    .split(/[,，\n]/)
    .map((s) => s.trim())
    .filter(Boolean).length;
  const noiseWordCount = (form.noise_words || '')
    .split(/[,，\n]/)
    .map((s) => s.trim())
    .filter(Boolean).length;
  const customReplaceCount = wrText
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('#')).length;

  return (
    <div className="min-w-0 space-y-4">
      {/* Compact Configuration Readiness Checklist Bar */}
      <div className="flex flex-col gap-2 rounded-xl border border-slate-200 bg-white px-4 py-2.5 text-xs sm:flex-row sm:items-center sm:justify-between dark:border-slate-800 dark:bg-slate-900">
        <div className="flex items-center gap-2 shrink-0">
          <span
            className={`font-semibold ${
              coreReadyCount === coreTotalCount
                ? 'text-emerald-700 dark:text-emerald-400'
                : 'text-amber-700 dark:text-amber-300'
            }`}
          >
            核心配置就绪 {coreReadyCount}/{coreTotalCount}
          </span>
          <span className="hidden text-slate-300 sm:inline dark:text-slate-700">|</span>
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          {readinessItems.map((item) => (
            <button
              key={item.key}
              type="button"
              onClick={() => {
                setTab(item.targetTab);
                setOpenSections((prev) => ({ ...prev, [item.openKey]: true }));
              }}
              className={`inline-flex items-center gap-1.5 rounded-md border px-2.5 py-1 text-[11px] font-medium transition-colors whitespace-nowrap ${
                item.ready
                  ? 'border-emerald-200 bg-emerald-50/70 text-emerald-700 hover:bg-emerald-100/70 dark:border-emerald-500/30 dark:bg-emerald-500/10 dark:text-emerald-300'
                  : item.required
                    ? 'border-amber-200 bg-amber-50/80 text-amber-800 hover:bg-amber-100 dark:border-amber-500/30 dark:bg-amber-500/15 dark:text-amber-200'
                    : 'border-slate-200 bg-slate-50 text-slate-500 hover:bg-slate-100 dark:border-slate-700 dark:bg-slate-800/70 dark:text-slate-400'
              }`}
            >
              {item.ready ? (
                <CheckCircle2 className="h-3 w-3 shrink-0" />
              ) : (
                <span
                  className={`h-1.5 w-1.5 rounded-full shrink-0 ${
                    item.required ? 'bg-amber-500' : 'bg-slate-400'
                  }`}
                />
              )}
              {item.label}
            </button>
          ))}
        </div>
      </div>

      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex max-w-full flex-wrap items-center gap-1 rounded-lg bg-slate-100 p-1 dark:bg-slate-800/80">
          {tabs.map((t) => (
            <button
              key={t.id}
              type="button"
              onClick={() => setTab(t.id)}
              className={`rounded-md px-3 py-1.5 text-xs font-medium transition-colors whitespace-nowrap shrink-0 ${
                tab === t.id
                  ? 'bg-white text-slate-900 shadow-xs dark:bg-slate-900 dark:text-slate-50'
                  : 'text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-100'
              }`}
            >
              {t.label}
            </button>
          ))}
        </div>

        <div className="flex flex-wrap items-center gap-2 shrink-0">
          {tabSectionKeys.length > 1 && (
            <button
              type="button"
              onClick={toggleAllTabSections}
              className="inline-flex items-center justify-center gap-1 rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs font-medium text-slate-600 transition-colors hover:bg-slate-50 hover:text-slate-900 whitespace-nowrap shrink-0 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-300 dark:hover:bg-slate-800"
            >
              {allTabSectionsOpen ? '全部收起' : '全部展开'}
            </button>
          )}
          {tab !== 'sandbox' && tab !== 'covers' && tab !== 'diag' && (
            <button
              type="button"
              disabled={saving}
              onClick={handleSaveSettings}
              className={`inline-flex items-center justify-center gap-1.5 rounded-lg px-4 py-2 text-xs font-medium text-white transition-colors disabled:opacity-50 whitespace-nowrap shrink-0 ${
                hasUnsavedChanges
                  ? 'bg-amber-600 hover:bg-amber-500'
                  : 'bg-slate-900 hover:bg-slate-800 dark:bg-sky-600 dark:hover:bg-sky-500'
              }`}
            >
              <Save className="h-3.5 w-3.5" />
              {saving ? '保存中…' : hasUnsavedChanges ? '保存改动' : '保存全部设置'}
            </button>
          )}
        </div>
      </div>

      {/* Sticky Unsaved Changes Warning Banner */}
      {hasUnsavedChanges && (
        <div className="sticky top-[68px] z-20 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-amber-300 bg-amber-50/95 px-4 py-2.5 text-xs text-amber-900 shadow-xs backdrop-blur-xs dark:border-amber-500/40 dark:bg-amber-950/90 dark:text-amber-100">
          <div className="flex items-center gap-2 font-medium">
            <AlertTriangle className="h-4 w-4 shrink-0 text-amber-600 dark:text-amber-400" />
            <span>
              检测到未保存的配置改动{wrDirty ? '（含标题纠偏表）' : ''}，离开页面将丢失修改。
            </span>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              disabled={saving}
              onClick={handleDiscardChanges}
              className="inline-flex items-center gap-1 rounded-lg border border-amber-300 bg-white px-3 py-1.5 text-xs font-medium text-amber-800 hover:bg-amber-100 disabled:opacity-50 dark:border-amber-600/40 dark:bg-slate-900 dark:text-amber-200 dark:hover:bg-slate-800"
            >
              <RotateCcw className="h-3 w-3" />
              放弃修改
            </button>
            <button
              type="button"
              disabled={saving}
              onClick={handleSaveSettings}
              className="inline-flex items-center gap-1 rounded-lg bg-amber-600 px-3.5 py-1.5 text-xs font-medium text-white hover:bg-amber-500 disabled:opacity-50"
            >
              <Save className="h-3 w-3" />
              {saving ? '保存中…' : '立即保存'}
            </button>
          </div>
        </div>
      )}

      {tab === 'cloud' && (
        <div className="space-y-3">
          <SettingsSection
            title="网盘扫码登录与凭据"
            summary={`115 ${cfg.has_115cookie ? '已登录' : '未登录'} · 阿里 ${cfg.has_ali ? '已登录' : '未登录'}`}
            open={Boolean(openSections.cloud_login)}
            onToggle={() => toggleSection('cloud_login')}
          >
            <CloudQrLoginPanel cfg={cfg} onRefresh={onRefresh} onToast={onToast} />
          </SettingsSection>

          <SettingsSection
            title="115 归档与暂存目录"
            summary={`${form.library_root_path || '未设置根目录'} · ${form.auto_transfer ? '自动归档' : '仅记录'}`}
            open={Boolean(openSections.cloud_paths)}
            onToggle={() => toggleSection('cloud_paths')}
          >
            <p className="mb-3.5 text-xs text-slate-500 dark:text-slate-400">
              归档路径结构：媒体库根目录 / 一级大类 / 二级分区 / 剧目 / Season XX。
            </p>
            <div className="space-y-3">
              {[
                { label: '115 最终媒体库根目录', value: form.library_root_path, target: 'library' as const },
                { label: '115 接收暂存目录', value: form.cdir_path, target: 'cdir' as const },
                { label: '阿里云盘秒传暂存目录', value: form.ali_path, target: 'ali' as const },
              ].map((row) => (
                <div key={row.label} className="grid items-center gap-2 sm:grid-cols-12">
                  <div className="text-xs font-medium text-slate-700 sm:col-span-3 dark:text-slate-300">
                    {row.label}
                  </div>
                  <div className="flex flex-wrap items-center gap-2 sm:col-span-9">
                    <input
                      readOnly
                      value={row.value}
                      className="min-w-0 flex-1 rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 font-mono text-xs text-slate-700 dark:border-slate-800 dark:bg-slate-950 dark:text-slate-300"
                    />
                    <button
                      type="button"
                      onClick={() => openDirPicker(row.target)}
                      className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50 whitespace-nowrap dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700"
                    >
                      <Folder className="h-3.5 w-3.5" />
                      浏览目录
                    </button>
                  </div>
                </div>
              ))}
            </div>
          </SettingsSection>

          <SettingsSection
            title="四大分类目录映射"
            summary={`${form.category_dirs.movie} / ${form.category_dirs.tv} / ${form.category_dirs.anime} / ${form.category_dirs.documentary}`}
            open={Boolean(openSections.cloud_categories)}
            onToggle={() => toggleSection('cloud_categories')}
          >
            <p className="mb-3.5 text-xs text-slate-500 dark:text-slate-400">
              按 TMDB 类型与产地自动创建二级分区目录。
            </p>
            <div className="grid gap-4 sm:grid-cols-4">
              {[
                { key: 'movie' as const, label: '电影目录名' },
                { key: 'tv' as const, label: '剧集目录名' },
                { key: 'anime' as const, label: '动漫目录名' },
                { key: 'documentary' as const, label: '纪录片目录名' },
              ].map((cat) => (
                <label key={cat.key} className="space-y-1.5">
                  <span className="text-xs font-medium text-slate-700 dark:text-slate-300">
                    {cat.label}
                  </span>
                  <input
                    value={form.category_dirs[cat.key]}
                    onChange={(e) =>
                      setForm({
                        ...form,
                        category_dirs: { ...form.category_dirs, [cat.key]: e.target.value },
                      })
                    }
                    className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs text-slate-900 dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100"
                  />
                </label>
              ))}
            </div>
          </SettingsSection>

          <SettingsSection
            title="转存策略、留存与 115 自动签到"
            summary={`阿里留 ${form.ali_temp_keep_hours}h · 115 留 ${form.clean_115_days}天 · 签到 ${form.checkin_115_enable ? form.checkin_115_at || '08:30' : '关闭'}`}
            open={Boolean(openSections.cloud_transfer)}
            onToggle={() => toggleSection('cloud_transfer')}
          >
            <div className="space-y-4">
              <div className="grid gap-4 sm:grid-cols-3">
                <label className="space-y-1.5">
                  <span className="text-xs font-medium text-slate-700 dark:text-slate-300">自动转存与归档</span>
                  <select
                    value={form.auto_transfer ? 'true' : 'false'}
                    onChange={(e) => setForm({ ...form, auto_transfer: e.target.value === 'true' })}
                    className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs text-slate-900 dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100"
                  >
                    <option value="true">开启（命中即转存分类）</option>
                    <option value="false">关闭（仅记录候选）</option>
                  </select>
                </label>
                <label className="space-y-1.5">
                  <span className="text-xs font-medium text-slate-700 dark:text-slate-300">阿里暂存保留（小时）</span>
                  <input
                    type="number"
                    min={1}
                    value={form.ali_temp_keep_hours}
                    onChange={(e) => setForm({ ...form, ali_temp_keep_hours: Number(e.target.value) })}
                    className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 font-mono text-xs tabular-nums dark:border-slate-700 dark:bg-slate-950"
                  />
                </label>
                <label className="space-y-1.5">
                  <span className="text-xs font-medium text-slate-700 dark:text-slate-300">115 暂存保留（天）</span>
                  <input
                    type="number"
                    min={1}
                    value={form.clean_115_days}
                    onChange={(e) => setForm({ ...form, clean_115_days: Number(e.target.value) })}
                    className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 font-mono text-xs tabular-nums dark:border-slate-700 dark:bg-slate-950"
                  />
                </label>
              </div>

              <div className="grid gap-4 border-t border-slate-100 pt-4 sm:grid-cols-3 dark:border-slate-800">
                <label className="space-y-1.5">
                  <span className="text-xs font-medium text-slate-700 dark:text-slate-300">115 每日自动签到</span>
                  <select
                    value={form.checkin_115_enable ? 'true' : 'false'}
                    onChange={(e) => setForm({ ...form, checkin_115_enable: e.target.value === 'true' })}
                    className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs text-slate-900 dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100"
                  >
                    <option value="true">开启（每日自动打卡）</option>
                    <option value="false">关闭（仅手动签到）</option>
                  </select>
                </label>
                <label className="space-y-1.5">
                  <span className="text-xs font-medium text-slate-700 dark:text-slate-300">签到时间（北京时间）</span>
                  <input
                    type="time"
                    value={form.checkin_115_at || '08:30'}
                    onChange={(e) => setForm({ ...form, checkin_115_at: e.target.value })}
                    className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 font-mono text-xs tabular-nums dark:border-slate-700 dark:bg-slate-950"
                  />
                </label>
                <div className="flex flex-col justify-end pb-1 text-xs text-slate-500 dark:text-slate-400">
                  <span>
                    {cfg.checkin_115_last_date
                      ? `上次签到：${cfg.checkin_115_last_date}`
                      : '需使用非网页端通道登录后生效'}
                  </span>
                </div>
              </div>
            </div>
          </SettingsSection>

          <SettingsSection
            title="上游数据源（TMDB / PanSou / Mikan）"
            summary={`TMDB ${cfg.has_tmdb_key ? '已配' : '未配'} · PanSou ${form.pansou_url ? '已配' : '未配'} · Mikan ${form.mikan_enable ? '开启' : '关闭'}`}
            open={Boolean(openSections.cloud_upstream)}
            onToggle={() => toggleSection('cloud_upstream')}
            headerRight={
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  disabled={testingMikan}
                  onClick={() => void handleTestMikan()}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50 whitespace-nowrap dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800"
                >
                  <Globe className={`h-3.5 w-3.5 ${testingMikan ? 'animate-spin' : ''}`} />
                  {testingMikan ? '探测中…' : '测 Mikan'}
                </button>
                <button
                  type="button"
                  disabled={testingTmdb}
                  onClick={() => void handleTestTmdb()}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50 whitespace-nowrap dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800"
                >
                  <Globe className={`h-3.5 w-3.5 ${testingTmdb ? 'animate-spin' : ''}`} />
                  {testingTmdb ? '探测中…' : '测 TMDB'}
                </button>
              </div>
            }
          >
            <p className="mb-3.5 text-xs text-slate-500 dark:text-slate-400">
              TMDB 代理仅作用于 TMDB 接口与海报图床，不影响 115、阿里与 Emby。
            </p>
            <div className="grid gap-4 sm:grid-cols-3">
              <label className="space-y-1.5">
                <span className="text-xs font-medium text-slate-700 dark:text-slate-300">
                  TMDB API Key（{cfg.has_tmdb_key ? '已配置，留空不变' : '未配置'}）
                </span>
                <input
                  type="password"
                  value={tmdbKey}
                  onChange={(e) => setTmdbKey(e.target.value)}
                  placeholder="v3 Key 或 v4 Bearer Token"
                  className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 font-mono text-xs dark:border-slate-700 dark:bg-slate-950"
                />
              </label>
              <label className="space-y-1.5">
                <span className="text-xs font-medium text-slate-700 dark:text-slate-300">TMDB 接口基址</span>
                <input
                  value={form.tmdb_base || ''}
                  onChange={(e) => setForm({ ...form, tmdb_base: e.target.value })}
                  placeholder="https://api.themoviedb.org/3"
                  className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 font-mono text-xs dark:border-slate-700 dark:bg-slate-950"
                />
              </label>
              <label className="space-y-1.5">
                <span className="text-xs font-medium text-slate-700 dark:text-slate-300">PanSou 搜源地址</span>
                <input
                  value={form.pansou_url || ''}
                  onChange={(e) => setForm({ ...form, pansou_url: e.target.value })}
                  placeholder="http://192.168.1.10:8888"
                  className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 font-mono text-xs dark:border-slate-700 dark:bg-slate-950"
                />
              </label>
            </div>

            <div className="mt-4 grid gap-4 sm:grid-cols-2">
              <label className="space-y-1.5">
                <span className="text-xs font-medium text-slate-700 dark:text-slate-300">
                  TMDB 专用代理（可选）
                </span>
                <input
                  value={form.tmdb_proxy || ''}
                  onChange={(e) => setForm({ ...form, tmdb_proxy: e.target.value })}
                  placeholder="http://192.168.1.2:7890（留空直连）"
                  className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 font-mono text-xs dark:border-slate-700 dark:bg-slate-950"
                />
              </label>
              <label className="space-y-1.5">
                <span className="text-xs font-medium text-slate-700 dark:text-slate-300">
                  TMDB 海报图床基址
                </span>
                <input
                  value={form.tmdb_image_base || ''}
                  onChange={(e) => setForm({ ...form, tmdb_image_base: e.target.value })}
                  placeholder="https://image.tmdb.org"
                  className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 font-mono text-xs dark:border-slate-700 dark:bg-slate-950"
                />
              </label>
            </div>

            <div className="mt-4 rounded-lg border border-slate-200/80 bg-slate-50/70 p-3.5 dark:border-slate-800 dark:bg-slate-950/60">
              <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
                <div>
                  <div className="text-xs font-semibold text-slate-800 dark:text-slate-200">
                    Mikan 蜜柑计划（动漫磁力源 · 走 115 云下载）
                  </div>
                  <p className="mt-0.5 text-[11px] text-slate-500 dark:text-slate-400">
                    开启后，分类为「动漫」的订阅在 PanSou 之外会额外合并 Mikan RSS 磁力候选，命中的磁力任务自动提交至 115 离线下载到「中转暂存目录」，完成后自动归档入库。
                  </p>
                </div>
                <label className="inline-flex shrink-0 cursor-pointer items-center gap-2 text-xs font-medium text-slate-700 dark:text-slate-300">
                  <input
                    type="checkbox"
                    checked={Boolean(form.mikan_enable)}
                    onChange={(e) => setForm({ ...form, mikan_enable: e.target.checked })}
                    className="h-4 w-4 rounded border-slate-300 text-sky-600 focus:ring-sky-500"
                  />
                  启用 Mikan 源
                </label>
              </div>
              <div className="mt-3 grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
                <label className="space-y-1.5">
                  <span className="text-xs font-medium text-slate-700 dark:text-slate-300">
                    Mikan 站点地址
                  </span>
                  <input
                    value={form.mikan_base_url || ''}
                    onChange={(e) => setForm({ ...form, mikan_base_url: e.target.value })}
                    placeholder="https://mikanani.me"
                    className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 font-mono text-xs dark:border-slate-700 dark:bg-slate-950"
                  />
                </label>
                <label className="space-y-1.5">
                  <span className="text-xs font-medium text-slate-700 dark:text-slate-300">
                    Mikan 专用代理（可选）
                  </span>
                  <input
                    value={form.mikan_proxy || ''}
                    onChange={(e) => setForm({ ...form, mikan_proxy: e.target.value })}
                    placeholder="http://127.0.0.1:20170（留空直连）"
                    className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 font-mono text-xs dark:border-slate-700 dark:bg-slate-950"
                  />
                </label>
                <label className="space-y-1.5">
                  <span className="text-xs font-medium text-slate-700 dark:text-slate-300">
                    单次最大候选数（10–200）
                  </span>
                  <input
                    type="number"
                    min={10}
                    max={200}
                    value={form.mikan_max_results ?? 100}
                    onChange={(e) =>
                      setForm({ ...form, mikan_max_results: Number(e.target.value || 100) })
                    }
                    className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 font-mono text-xs dark:border-slate-700 dark:bg-slate-950"
                  />
                </label>
                <label className="space-y-1.5">
                  <span className="text-xs font-medium text-slate-700 dark:text-slate-300">
                    番组页面超时（15–300 秒）
                  </span>
                  <input
                    type="number"
                    min={15}
                    max={300}
                    value={form.mikan_html_timeout_sec ?? 120}
                    onChange={(e) =>
                      setForm({ ...form, mikan_html_timeout_sec: Number(e.target.value || 120) })
                    }
                    className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 font-mono text-xs dark:border-slate-700 dark:bg-slate-950"
                  />
                </label>
              </div>
              <div className="mt-3">
                <label className="space-y-1.5 block">
                  <span className="text-xs font-medium text-slate-700 dark:text-slate-300">
                    全局偏好字幕组（逗号分隔，按优先级加权）
                  </span>
                  <input
                    value={form.mikan_preferred_subgroups || ''}
                    onChange={(e) => setForm({ ...form, mikan_preferred_subgroups: e.target.value })}
                    placeholder="LoliHouse,北宇治字幕组,ANi,喵萌奶茶屋,桜都字幕组"
                    className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs dark:border-slate-700 dark:bg-slate-950"
                  />
                  <p className="text-[11px] text-slate-500 dark:text-slate-400">
                    越靠前的字幕组在同集去重与排序中权重越高；也可在单个动漫订阅的「筛选规则」中单独绑定 Mikan 番组与指定字幕组。
                  </p>
                </label>
              </div>
            </div>
          </SettingsSection>

          <SettingsSection
            title="数据备份与环境体检"
            summary={cfg.db_path || 'data/cloudsub.db'}
            open={Boolean(openSections.cloud_maintenance)}
            onToggle={() => toggleSection('cloud_maintenance')}
          >
            <div className="space-y-4">
              <div className="flex flex-col gap-3 rounded-lg border border-slate-200 bg-slate-50 px-3.5 py-3 sm:flex-row sm:items-center sm:justify-between dark:border-slate-800 dark:bg-slate-950">
                <div className="flex min-w-0 items-center gap-2 text-xs text-slate-600 dark:text-slate-400">
                  <Database className="h-4 w-4 shrink-0 text-sky-600 dark:text-sky-400" />
                  <span className="min-w-0 break-all">
                    SQLite：
                    <code className="ml-1 font-mono text-slate-800 dark:text-slate-200">
                      {cfg.db_path || 'data/cloudsub.db'}
                    </code>
                  </span>
                </div>
                <div className="flex flex-wrap items-center gap-2 shrink-0">
                  <input
                    ref={backupInputRef}
                    type="file"
                    accept=".json,application/json"
                    onChange={handleImportBackupFile}
                    className="hidden"
                  />
                  <button
                    type="button"
                    disabled={exportingBackup}
                    onClick={handleExportBackup}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-100 disabled:opacity-50 whitespace-nowrap dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800"
                  >
                    <Download className="h-3.5 w-3.5" />
                    {exportingBackup ? '导出中…' : '导出备份'}
                  </button>
                  <button
                    type="button"
                    disabled={restoringBackup}
                    onClick={() => backupInputRef.current?.click()}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-100 disabled:opacity-50 whitespace-nowrap dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800"
                  >
                    <Upload className="h-3.5 w-3.5" />
                    {restoringBackup ? '恢复中…' : '导入恢复'}
                  </button>
                  {!confirmClearDemo ? (
                    <button
                      type="button"
                      onClick={() => setConfirmClearDemo(true)}
                      className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-100 whitespace-nowrap dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                      清空示例数据
                    </button>
                  ) : (
                    <>
                      <button
                        type="button"
                        disabled={clearingDemo}
                        onClick={handleClearDemoData}
                        className="inline-flex items-center gap-1.5 rounded-lg bg-rose-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-rose-500 disabled:opacity-50 whitespace-nowrap"
                      >
                        {clearingDemo ? '清空中…' : '确认清空（保留配置）'}
                      </button>
                      <button
                        type="button"
                        onClick={() => setConfirmClearDemo(false)}
                        className="rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-600 hover:bg-slate-100 whitespace-nowrap dark:border-slate-700 dark:bg-slate-900 dark:text-slate-300"
                      >
                        取消
                      </button>
                    </>
                  )}
                </div>
              </div>

              <div className="space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-1.5 text-xs font-medium text-slate-800 dark:text-slate-200">
                    <Activity className="h-3.5 w-3.5 text-sky-600 dark:text-sky-400" />
                    一键环境体检（探测网盘、TMDB、PanSou、Emby、STRM 与企微连通性）
                  </div>
                  <button
                    type="button"
                    disabled={runningDiag}
                    onClick={handleRunDiagnostics}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-100 disabled:opacity-50 whitespace-nowrap dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800"
                  >
                    <RefreshCw className={`h-3.5 w-3.5 ${runningDiag ? 'animate-spin' : ''}`} />
                    {runningDiag ? '探测中…' : '立即体检'}
                  </button>
                </div>

                {diagItems && (
                  <div className="divide-y divide-slate-200 rounded-lg border border-slate-200 bg-white dark:divide-slate-800 dark:border-slate-800 dark:bg-slate-950/40">
                    {diagItems.map((it) => {
                      const badge =
                        it.status === 'ok'
                          ? 'text-emerald-600 dark:text-emerald-400'
                          : it.status === 'error'
                            ? 'text-rose-600 dark:text-rose-400'
                            : it.status === 'warn'
                              ? 'text-amber-600 dark:text-amber-400'
                              : 'text-slate-400 dark:text-slate-500';
                      const label =
                        it.status === 'ok'
                          ? '正常'
                          : it.status === 'error'
                            ? '异常'
                            : it.status === 'warn'
                              ? '提示'
                              : '未配置';
                      return (
                        <div
                          key={it.key}
                          className="flex flex-col gap-1 px-3.5 py-2 text-xs sm:flex-row sm:items-center sm:justify-between"
                        >
                          <div className="flex items-center gap-2">
                            <span className={`font-semibold ${badge}`}>[{label}]</span>
                            <span className="font-medium text-slate-800 dark:text-slate-200">{it.label}</span>
                          </div>
                          <div className="flex min-w-0 items-center gap-2 text-slate-600 dark:text-slate-400">
                            <span className="min-w-0 break-all sm:truncate sm:max-w-md">{it.detail}</span>
                            {it.latencyMs !== undefined && (
                              <span className="font-mono text-[11px] tabular-nums text-slate-400 shrink-0">
                                {it.latencyMs}ms
                              </span>
                            )}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            </div>
          </SettingsSection>
        </div>
      )}

      {tab === 'match' && (
        <div className="space-y-3">
          <SettingsSection
            title="匹配策略预设与核心参数"
            summary={`每 ${form.poll_interval_min} 分钟 · 阈值 ${form.min_score} · 洗版删旧${form.upgrade_delete_old ? '开' : '关'}`}
            open={Boolean(openSections.match_core)}
            onToggle={() => toggleSection('match_core')}
          >
            {/* 1-Click Strategy Presets */}
            <div className="mb-4 flex flex-wrap items-center gap-2 border-b border-slate-100 pb-3.5 dark:border-slate-800/80">
              <span className="text-xs font-medium text-slate-500 dark:text-slate-400">
                快捷策略预设：
              </span>
              {(
                [
                  {
                    id: 'balanced',
                    label: '均衡推荐',
                    desc: '阈值 0.72 · 15分轮询 · 自动洗版删旧',
                    patch: {
                      poll_interval_min: 15,
                      min_score: 0.72,
                      done_action: 'keep' as SafeConfig['done_action'],
                      upgrade_delete_old: true,
                    },
                  },
                  {
                    id: 'strict_4k',
                    label: '严谨防误存',
                    desc: '阈值 0.78 · 15分轮询 · 洗版删低画质',
                    patch: {
                      poll_interval_min: 15,
                      min_score: 0.78,
                      done_action: 'keep' as SafeConfig['done_action'],
                      upgrade_delete_old: true,
                    },
                  },
                  {
                    id: 'fast_catch',
                    label: '追更防漏集',
                    desc: '阈值 0.65 · 10分轮询 · 保留新旧版本',
                    patch: {
                      poll_interval_min: 10,
                      min_score: 0.65,
                      done_action: 'keep' as SafeConfig['done_action'],
                      upgrade_delete_old: false,
                    },
                  },
                ] as const
              ).map((preset) => {
                const isActive =
                  form.poll_interval_min === preset.patch.poll_interval_min &&
                  Math.abs(form.min_score - preset.patch.min_score) < 0.005 &&
                  form.done_action === preset.patch.done_action &&
                  form.upgrade_delete_old === preset.patch.upgrade_delete_old;
                return (
                  <button
                    key={preset.id}
                    type="button"
                    onClick={() => setForm((prev) => ({ ...prev, ...preset.patch }))}
                    title={preset.desc}
                    className={`inline-flex items-center gap-1.5 rounded-lg border px-3 py-1.5 text-xs font-medium transition-colors ${
                      isActive
                        ? 'border-sky-500 bg-sky-50 text-sky-700 dark:border-sky-500/60 dark:bg-sky-500/15 dark:text-sky-300'
                        : 'border-slate-200 bg-white text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-300 dark:hover:bg-slate-800'
                    }`}
                  >
                    <Sparkles className="h-3 w-3 opacity-75" />
                    {preset.label}
                  </button>
                );
              })}
              <button
                type="button"
                onClick={() => setTab('sandbox')}
                className="ml-auto inline-flex items-center gap-1 text-xs font-medium text-sky-600 hover:underline dark:text-sky-400"
              >
                去规则测试台演练
                <ArrowUpRight className="h-3.5 w-3.5" />
              </button>
            </div>

            <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
              <label className="space-y-1.5">
                <span className="text-xs font-medium text-slate-700 dark:text-slate-300">订阅轮询间隔（分钟）</span>
                <input
                  type="number"
                  min={1}
                  value={form.poll_interval_min}
                  onChange={(e) => setForm({ ...form, poll_interval_min: Number(e.target.value) })}
                  className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 font-mono text-xs tabular-nums dark:border-slate-700 dark:bg-slate-950"
                />
                {form.smart_polling_enable !== false && Number(form.poll_interval_min || 0) >= 240 && (
                  <p className="rounded-md border border-amber-200 bg-amber-50 px-2 py-1 text-[11px] leading-snug text-amber-800 dark:border-amber-500/30 dark:bg-amber-500/10 dark:text-amber-200">
                    当前已开启 T1–T5 智能分层，T3/T4 会自动停搜；此处间隔仅影响缺集（T1）与热窗（T2），建议设为 30–60 分钟
                  </p>
                )}
              </label>
              <label className="space-y-1.5">
                <span className="text-xs font-medium text-slate-700 dark:text-slate-300">自动匹配阈值 (0.50-0.95)</span>
                <input
                  type="number"
                  step="0.02"
                  value={form.min_score}
                  onChange={(e) => setForm({ ...form, min_score: Number(e.target.value) })}
                  className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 font-mono text-xs tabular-nums dark:border-slate-700 dark:bg-slate-950"
                />
              </label>
              <label className="space-y-1.5">
                <span className="text-xs font-medium text-slate-700 dark:text-slate-300">完结订阅策略</span>
                <select
                  value={form.done_action}
                  onChange={(e) => setForm({ ...form, done_action: e.target.value as SafeConfig['done_action'] })}
                  className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs dark:border-slate-700 dark:bg-slate-950"
                >
                  <option value="keep">保留并长周期洗版</option>
                  <option value="stop">停止轮询</option>
                  <option value="remove">自动移除订阅</option>
                </select>
              </label>
              <label className="space-y-1.5">
                <span className="text-xs font-medium text-slate-700 dark:text-slate-300">洗版自动删低画质</span>
                <select
                  value={form.upgrade_delete_old ? 'true' : 'false'}
                  onChange={(e) => setForm({ ...form, upgrade_delete_old: e.target.value === 'true' })}
                  className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs dark:border-slate-700 dark:bg-slate-950"
                >
                  <option value="false">关闭（新旧并存）</option>
                  <option value="true">开启（旧版移入 115 回收站）</option>
                </select>
              </label>
            </div>

            {/* Per-channel Poll Limits & Same-Episode Dedup */}
            <div className="mt-4 grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
              <label className="space-y-1.5">
                <span className="text-xs font-medium text-slate-700 dark:text-slate-300">
                  单轮磁力云下载上限（1–30）
                </span>
                <input
                  type="number"
                  min={1}
                  max={30}
                  value={form.poll_max_offline_per_run ?? 12}
                  onChange={(e) =>
                    setForm({ ...form, poll_max_offline_per_run: Number(e.target.value || 12) })
                  }
                  className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 font-mono text-xs tabular-nums dark:border-slate-700 dark:bg-slate-950"
                />
              </label>
              <label className="space-y-1.5">
                <span className="text-xs font-medium text-slate-700 dark:text-slate-300">
                  单轮网盘分享转存上限（1–10）
                </span>
                <input
                  type="number"
                  min={1}
                  max={10}
                  value={form.poll_max_shares_per_run ?? 2}
                  onChange={(e) =>
                    setForm({ ...form, poll_max_shares_per_run: Number(e.target.value || 2) })
                  }
                  className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 font-mono text-xs tabular-nums dark:border-slate-700 dark:bg-slate-950"
                />
              </label>
              <label className="space-y-1.5">
                <span className="text-xs font-medium text-slate-700 dark:text-slate-300">
                  单轮待确认入队上限（1–10）
                </span>
                <input
                  type="number"
                  min={1}
                  max={10}
                  value={form.poll_max_pending_per_run ?? 2}
                  onChange={(e) =>
                    setForm({ ...form, poll_max_pending_per_run: Number(e.target.value || 2) })
                  }
                  className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 font-mono text-xs tabular-nums dark:border-slate-700 dark:bg-slate-950"
                />
              </label>
              <div className="flex flex-col justify-between rounded-lg border border-slate-200 bg-slate-50/70 px-3 py-2 dark:border-slate-800 dark:bg-slate-950/50">
                <span className="text-xs font-medium text-slate-700 dark:text-slate-300">
                  同集多字幕组自动去重
                </span>
                <label className="mt-1.5 inline-flex cursor-pointer items-center gap-2 text-xs text-slate-600 dark:text-slate-300">
                  <input
                    type="checkbox"
                    checked={form.poll_dedup_episode_per_run !== false}
                    onChange={(e) =>
                      setForm({ ...form, poll_dedup_episode_per_run: e.target.checked })
                    }
                    className="rounded border-slate-300 text-sky-600 focus:ring-sky-500"
                  />
                  {form.poll_dedup_episode_per_run !== false ? '仅选最优 1 条（推荐）' : '已关闭（允许同集多组）'}
                </label>
              </div>
            </div>

            {/* B1 Smart Tiered Polling Switch */}
            <div className="mt-4 flex flex-wrap items-center justify-between gap-3 rounded-lg border border-slate-200 bg-slate-50/70 px-3.5 py-2.5 dark:border-slate-800 dark:bg-slate-950/50">
              <div className="min-w-0 flex-1">
                <div className="text-xs font-medium text-slate-800 dark:text-slate-200">
                  按上线时间分层智能轮询（T1–T5）
                </div>
                <p className="mt-0.5 text-[11px] text-slate-500 dark:text-slate-400">
                  缺集（T1）与播出热窗（T2）全速轮询；常规等更期（T3）暂停 PanSou 至播出前 1 天自动唤醒；未开播/停播（T4）仅每日核查 TMDB。关闭则回退全量扁平轮询。
                </p>
              </div>
              <label className="inline-flex cursor-pointer items-center gap-2 text-xs font-medium text-slate-700 dark:text-slate-200">
                <input
                  type="checkbox"
                  checked={form.smart_polling_enable !== false}
                  onChange={(e) => setForm({ ...form, smart_polling_enable: e.target.checked })}
                  className="rounded border-slate-300 text-sky-600 focus:ring-sky-500"
                />
                {form.smart_polling_enable !== false ? '已开启' : '已关闭'}
              </label>
            </div>
          </SettingsSection>

          <SettingsSection
            title="完结洗版画质封顶与毕业机制"
            summary={`电影 ${formatQualityCeilingShortLabel(form.quality_ceiling_defaults?.movie || DEFAULT_QUALITY_CEILING_DEFAULTS.movie)} · 剧集 ${formatQualityCeilingShortLabel(form.quality_ceiling_defaults?.tv || DEFAULT_QUALITY_CEILING_DEFAULTS.tv)} · 动漫 ${formatQualityCeilingShortLabel(form.quality_ceiling_defaults?.anime || DEFAULT_QUALITY_CEILING_DEFAULTS.anime)} · 最长 ${form.done_upgrade_max_days ?? 180} 天`}
            open={openSections.match_quality_ceiling ?? true}
            onToggle={() => toggleSection('match_quality_ceiling')}
          >
            <div className="space-y-4">
              <p className="text-xs text-slate-500 dark:text-slate-400">
                仅在「完结订阅策略 = 保留并长周期洗版」时生效。默认采用<strong>软封顶</strong>：本地达到目标档位后自动毕业停洗（首次入库遇到更高规格不拒绝）；半达标剧集仅替换未达标单集，绝不覆盖已达标集。
              </p>
              <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
                {(
                  [
                    { key: 'movie', label: '电影默认封顶' },
                    { key: 'tv', label: '剧集默认封顶' },
                    { key: 'anime', label: '动漫默认封顶' },
                    { key: 'documentary', label: '纪录片默认封顶' },
                  ] as const
                ).map((item) => {
                  const curDefaults = {
                    ...DEFAULT_QUALITY_CEILING_DEFAULTS,
                    ...(form.quality_ceiling_defaults || {}),
                  };
                  return (
                    <label key={item.key} className="space-y-1.5">
                      <span className="text-xs font-medium text-slate-700 dark:text-slate-300">
                        {item.label}
                      </span>
                      <select
                        value={curDefaults[item.key]}
                        onChange={(e) =>
                          setForm({
                            ...form,
                            quality_ceiling_defaults: {
                              ...curDefaults,
                              [item.key]: e.target.value as QualityCeiling,
                            },
                          })
                        }
                        className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs dark:border-slate-700 dark:bg-slate-950"
                      >
                        {QUALITY_CEILING_OPTIONS.map((opt) => (
                          <option key={opt.value} value={opt.value}>
                            {opt.label}
                          </option>
                        ))}
                      </select>
                    </label>
                  );
                })}
              </div>

              <div className="grid gap-4 sm:grid-cols-2">
                <label className="space-y-1.5">
                  <span className="text-xs font-medium text-slate-700 dark:text-slate-300">
                    完结洗版最长生命周期（天，0 = 不限）
                  </span>
                  <input
                    type="number"
                    min={0}
                    max={3650}
                    value={form.done_upgrade_max_days ?? 180}
                    onChange={(e) =>
                      setForm({ ...form, done_upgrade_max_days: Math.max(0, Number(e.target.value)) })
                    }
                    className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 font-mono text-xs tabular-nums dark:border-slate-700 dark:bg-slate-950"
                  />
                  <span className="block text-[11px] text-slate-500 dark:text-slate-400">
                    完结齐集超过设定天数仍未达画质上限，自动休眠停洗避免僵尸任务（默认 180 天，仍可手动触发）。
                  </span>
                </label>

                <div className="flex flex-col justify-between rounded-lg border border-slate-200 bg-slate-50/70 p-3 dark:border-slate-800 dark:bg-slate-950/50">
                  <div className="flex items-start justify-between gap-3">
                    <div>
                      <div className="text-xs font-medium text-slate-800 dark:text-slate-200">
                        剧集 / 动漫拒收超大原盘（REMUX / BDMV）
                      </div>
                      <p className="mt-0.5 text-[11px] text-slate-500 dark:text-slate-400">
                        独立硬保护开关：当剧集或动漫封顶低于 4K REMUX 时，直接拦截超大 REMUX / BDMV 整季原盘包，保护网盘空间。
                      </p>
                    </div>
                    <input
                      type="checkbox"
                      checked={Boolean(form.upgrade_reject_above_ceiling_remux)}
                      onChange={(e) =>
                        setForm({ ...form, upgrade_reject_above_ceiling_remux: e.target.checked })
                      }
                      className="mt-0.5 rounded border-slate-300 text-sky-600 focus:ring-sky-500"
                    />
                  </div>
                </div>
              </div>
            </div>
          </SettingsSection>

          <SettingsSection
            title="高级：排除词与噪声拦截词库"
            summary={`排除词 ${excludeWordCount} 个 · 噪声词 ${noiseWordCount} 个`}
            open={Boolean(openSections.match_words)}
            onToggle={() => toggleSection('match_words')}
          >
            <div className="space-y-4">
              <label className="block space-y-1.5">
                <span className="text-xs font-medium text-slate-700 dark:text-slate-300">全局排除词（逗号分隔）</span>
                <input
                  value={form.exclude_words}
                  onChange={(e) => setForm({ ...form, exclude_words: e.target.value })}
                  className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs dark:border-slate-700 dark:bg-slate-950"
                />
              </label>
              <label className="block space-y-1.5">
                <span className="text-xs font-medium text-slate-700 dark:text-slate-300">噪声词库（预告 / 枪版 / 解说拦截）</span>
                <input
                  value={form.noise_words}
                  onChange={(e) => setForm({ ...form, noise_words: e.target.value })}
                  className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs dark:border-slate-700 dark:bg-slate-950"
                />
              </label>
            </div>
          </SettingsSection>

          <SettingsSection
            title="高级：标题纠偏表（words_replace.txt）"
            summary={`内置 ${wrBuiltinCount} 条 · 自定义 ${customReplaceCount} 条${wrDirty ? ' · 未保存' : ''}`}
            open={Boolean(openSections.match_replace)}
            onToggle={() => toggleSection('match_replace')}
            headerRight={
              wrDirty ? (
                <button
                  type="button"
                  onClick={handleSaveWordsReplace}
                  className="inline-flex items-center gap-1 rounded-lg bg-amber-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-amber-500 whitespace-nowrap"
                >
                  <Save className="h-3 w-3" />
                  仅存纠偏表
                </button>
              ) : undefined
            }
          >
            <div className="space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <p className="text-xs text-slate-500 dark:text-slate-400">
                  在匹配与重命名前对资源名进行正则纠偏；每行一条，格式{' '}
                  <code className="font-mono">正则 =&gt; 替换结果</code>（以 <code className="font-mono">#</code> 开头为注释）。
                </p>
                <button
                  type="button"
                  onClick={handleSaveWordsReplace}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 whitespace-nowrap dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700"
                >
                  <Save className="h-3.5 w-3.5" />
                  保存纠偏表
                </button>
              </div>
              <textarea
                rows={9}
                value={wrText}
                onChange={(e) => setWrText(e.target.value)}
                className="w-full rounded-lg border border-slate-200 bg-slate-50 p-3.5 font-mono text-xs leading-relaxed text-slate-900 focus:border-sky-500 focus:outline-none dark:border-slate-800 dark:bg-slate-950 dark:text-slate-100"
              />
            </div>
          </SettingsSection>
        </div>
      )}

      {tab === 'emby' && (() => {
        const isPureStandalone = form.emby_server_mode === 'pure_standalone';
        const enrichJob = standaloneSummary?.enrichJob;
        const scanReport = standaloneSummary?.scanReport;
        const dynamicViews = standaloneSummary?.dynamicViews || [];
        const extraRoots = form.cloud_scan_extra_roots || [];
        return (
          <div className="space-y-3">
            <SettingsSection
              title="运行模式与 Emby 协议端口"
              icon={<Globe className="h-4 w-4 text-emerald-600 dark:text-emerald-400" />}
              summary={`${isPureStandalone ? '纯独立模式' : '外部反代'} · ${
                cfg.emby_proxy_status?.listening
                  ? `:${cfg.emby_proxy_status.port} 运行中`
                  : cfg.emby_proxy_status?.lastError
                    ? '启动异常'
                    : '未开启'
              }`}
              open={Boolean(openSections.emby_mode)}
              onToggle={() => toggleSection('emby_mode')}
            >
              <div className="space-y-4">
                <div className="grid gap-3 sm:grid-cols-2">
                  {(
                    [
                      {
                        mode: 'proxy' as EmbyServerMode,
                        title: '外部 Emby 反代模式',
                        desc: '对接已有 Emby · 本地 STRM + 302 直连 + 封面工坊 + 虚拟片库',
                        scope: '专属项：上游 Emby 连接、STRM 输出与同步、封面工坊定时更新',
                      },
                      {
                        mode: 'pure_standalone' as EmbyServerMode,
                        title: '纯独立模式（免真 Emby / 免 STRM）',
                        desc: '直扫 115 生成独立 Emby 片库 · 供 Infuse / VidHub 等客户端直连',
                        scope: '专属项：独立服务器账号、115 多根目录扫描、自动补刮与设备会话',
                      },
                    ] as const
                  ).map((opt) => {
                    const active = (form.emby_server_mode || 'proxy') === opt.mode;
                    const activeClass =
                      opt.mode === 'pure_standalone'
                        ? 'border-violet-500 bg-violet-50/60 dark:border-violet-500 dark:bg-violet-950/30'
                        : 'border-sky-500 bg-sky-50/60 dark:border-sky-500 dark:bg-sky-950/30';
                    const activeTitleClass =
                      opt.mode === 'pure_standalone'
                        ? 'text-violet-900 dark:text-violet-200'
                        : 'text-sky-900 dark:text-sky-200';
                    return (
                      <button
                        key={opt.mode}
                        type="button"
                        onClick={() => setForm({ ...form, emby_server_mode: opt.mode })}
                        className={`flex flex-col items-start gap-1 rounded-xl border px-3.5 py-3 text-left transition-colors ${
                          active
                            ? activeClass
                            : 'border-slate-200 bg-white hover:border-slate-300 dark:border-slate-800 dark:bg-slate-950/50 dark:hover:border-slate-700'
                        }`}
                      >
                        <div className="flex w-full items-center justify-between gap-2">
                          <span
                            className={`text-xs font-semibold ${
                              active ? activeTitleClass : 'text-slate-900 dark:text-slate-100'
                            }`}
                          >
                            {opt.title}
                          </span>
                          {active && (
                            <span className={`font-mono text-[11px] font-medium ${activeTitleClass}`}>
                              当前选择
                            </span>
                          )}
                        </div>
                        <span className="text-[11px] text-slate-600 dark:text-slate-300">
                          {opt.desc}
                        </span>
                        <span className="text-[11px] text-slate-500 dark:text-slate-400">
                          {opt.scope}
                        </span>
                      </button>
                    );
                  })}
                </div>

                {modeChangedUnsaved && (
                  <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-200 bg-amber-50/80 px-3.5 py-2 text-xs text-amber-800 dark:border-amber-900/60 dark:bg-amber-950/40 dark:text-amber-200">
                    <span>
                      已切换至「{isPureStandalone ? '纯独立模式' : '外部 Emby 反代模式'}」，下方已展示该模式专属设置项；点击右上角「保存全部设置」后生效。
                    </span>
                  </div>
                )}

                <div className="grid gap-4 sm:grid-cols-2">
                  <label className="space-y-1.5">
                    <span className="text-xs font-medium text-slate-700 dark:text-slate-300">启用 Emby 服务端口</span>
                    <select
                      value={form.emby_proxy_enable ? 'true' : 'false'}
                      onChange={(e) => setForm({ ...form, emby_proxy_enable: e.target.value === 'true' })}
                      className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs dark:border-slate-700 dark:bg-slate-950"
                    >
                      <option value="true">开启（保存即生效）</option>
                      <option value="false">关闭</option>
                    </select>
                  </label>
                  <label className="space-y-1.5">
                    <span className="text-xs font-medium text-slate-700 dark:text-slate-300">监听端口</span>
                    <input
                      type="number"
                      min={1024}
                      max={65535}
                      value={form.emby_proxy_port ?? 8095}
                      onChange={(e) => setForm({ ...form, emby_proxy_port: Number(e.target.value) })}
                      placeholder="8095"
                      className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 font-mono text-xs tabular-nums dark:border-slate-700 dark:bg-slate-950"
                    />
                  </label>
                </div>

                {cfg.emby_proxy_status?.lastError && (
                  <div className="rounded-lg border border-rose-200 bg-rose-50 px-3.5 py-2 text-xs text-rose-700 dark:border-rose-900/60 dark:bg-rose-950/40 dark:text-rose-300">
                    {cfg.emby_proxy_status.lastError}
                  </div>
                )}

                <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-slate-200 bg-slate-50 px-3.5 py-2 font-mono text-[11px] text-slate-600 dark:border-slate-800 dark:bg-slate-950 dark:text-slate-400">
                  <span className="break-all">
                    客户端连接：
                    <strong className="text-slate-900 dark:text-slate-100">
                      http://&lt;服务器IP&gt;:{form.emby_proxy_port || 8095}
                    </strong>
                  </span>
                  {cfg.emby_proxy_status?.listening && (
                    <span className="tabular-nums text-slate-500">
                      302 直连 <strong className="text-emerald-600 dark:text-emerald-400">{cfg.emby_proxy_status.redirects302}</strong>
                      {cfg.emby_proxy_status.mode === 'proxy' && (
                        <>
                          {' '}· 缓存 {cfg.emby_proxy_status.cacheHits} · 反代 {cfg.emby_proxy_status.proxied}
                        </>
                      )}
                    </span>
                  )}
                </div>
              </div>
            </SettingsSection>

            <div className="flex flex-wrap items-center justify-between gap-2 px-1 pt-1 text-xs text-slate-500 dark:text-slate-400">
              <span className="font-semibold text-slate-700 dark:text-slate-200">
                {isPureStandalone
                  ? '纯独立模式专属配置（115 直连片库 · 免外部 Emby / 免 STRM）'
                  : '外部 Emby 反代模式专属配置（上游 Emby · 本地 STRM · 302 加速）'}
              </span>
              {!isPureStandalone && (
                <button
                  type="button"
                  onClick={() => setTab('covers')}
                  className="inline-flex items-center gap-1 text-xs font-medium text-sky-600 hover:text-sky-700 dark:text-sky-400 dark:hover:text-sky-300"
                >
                  前往封面工坊
                  <ArrowUpRight className="h-3.5 w-3.5" />
                </button>
              )}
            </div>

            {!isPureStandalone ? (
              <SettingsSection
                title="外部 Emby 连接与库存查重"
                summary={`${form.emby_url || '未填地址'} · API Key ${cfg.has_emby_key ? '已配' : '未配'}`}
                open={Boolean(openSections.emby_source)}
                onToggle={() => toggleSection('emby_source')}
                headerRight={
                  <button
                    type="button"
                    disabled={testingEmby}
                    onClick={handleTestEmbyRead}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 whitespace-nowrap dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700"
                  >
                    <RefreshCw className={`h-3.5 w-3.5 ${testingEmby ? 'animate-spin' : ''}`} />
                    测试并刷新库
                  </button>
                }
              >
                <div className="space-y-4">
                  <div className="grid gap-4 sm:grid-cols-2">
                    <label className="space-y-1.5">
                      <span className="text-xs font-medium text-slate-700 dark:text-slate-300">上游 Emby 地址</span>
                      <input
                        value={form.emby_url}
                        onChange={(e) => setForm({ ...form, emby_url: e.target.value })}
                        placeholder="http://192.168.1.10:8096"
                        className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 font-mono text-xs dark:border-slate-700 dark:bg-slate-950"
                      />
                    </label>
                    <label className="space-y-1.5">
                      <span className="text-xs font-medium text-slate-700 dark:text-slate-300">
                        Emby API Key（{cfg.has_emby_key ? '已配置，留空不变' : '未配置'}）
                      </span>
                      <input
                        type="password"
                        value={embyKey}
                        onChange={(e) => setEmbyKey(e.target.value)}
                        placeholder="输入新 API Key 更新"
                        className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 font-mono text-xs dark:border-slate-700 dark:bg-slate-950"
                      />
                    </label>
                  </div>
                  <div className="grid gap-4 sm:grid-cols-3">
                    <label className="space-y-1.5">
                      <span className="text-xs font-medium text-slate-700 dark:text-slate-300">Emby 库查重</span>
                      <select
                        value={form.lib_check ? 'true' : 'false'}
                        onChange={(e) => setForm({ ...form, lib_check: e.target.value === 'true' })}
                        className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs dark:border-slate-700 dark:bg-slate-950"
                      >
                        <option value="true">开启（按集查漏）</option>
                        <option value="false">关闭</option>
                      </select>
                    </label>
                    <label className="space-y-1.5">
                      <span className="text-xs font-medium text-slate-700 dark:text-slate-300">以 Emby 实况为准</span>
                      <select
                        value={form.emby_truth ? 'true' : 'false'}
                        onChange={(e) => setForm({ ...form, emby_truth: e.target.value === 'true' })}
                        className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs dark:border-slate-700 dark:bg-slate-950"
                      >
                        <option value="true">开启（缺集自动回补）</option>
                        <option value="false">关闭（仅信转存记录）</option>
                      </select>
                    </label>
                    <label className="space-y-1.5">
                      <span className="text-xs font-medium text-slate-700 dark:text-slate-300">归档后自动通知扫库</span>
                      <select
                        value={form.emby_auto_refresh ? 'true' : 'false'}
                        onChange={(e) => setForm({ ...form, emby_auto_refresh: e.target.value === 'true' })}
                        className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs dark:border-slate-700 dark:bg-slate-950"
                      >
                        <option value="true">开启</option>
                        <option value="false">关闭</option>
                      </select>
                    </label>
                  </div>
                </div>
              </SettingsSection>
            ) : (
              <>
                <SettingsSection
                  title="独立服务器账号与 115 云端片库"
                  summary={`${standaloneSummary?.titleCount ?? 0} 部 · ${standaloneSummary?.episodeCount ?? 0} 视频 · ${dynamicViews.length} 子库`}
                  open={Boolean(openSections.emby_source)}
                  onToggle={() => toggleSection('emby_source')}
                  headerRight={
                    <button
                      type="button"
                      disabled={scanning115Cloud}
                      onClick={() => void handleScan115CloudLibrary()}
                      className="inline-flex items-center gap-1.5 rounded-lg bg-slate-900 px-3 py-1.5 text-xs font-medium text-white hover:bg-slate-800 disabled:opacity-50 whitespace-nowrap dark:bg-sky-600 dark:hover:bg-sky-500"
                    >
                      <RefreshCw className={`h-3.5 w-3.5 ${scanning115Cloud ? 'animate-spin' : ''}`} />
                      {scanning115Cloud ? '扫描中…' : '扫描 115 片库'}
                    </button>
                  }
                >
                  <div className="space-y-4">
                    <div className="grid gap-4 sm:grid-cols-3">
                      <label className="space-y-1.5">
                        <span className="text-xs font-medium text-slate-700 dark:text-slate-300">服务器显示名称</span>
                        <input
                          value={form.emby_standalone_server_name || 'CloudSub Emby'}
                          onChange={(e) =>
                            setForm({ ...form, emby_standalone_server_name: e.target.value })
                          }
                          placeholder="CloudSub Emby"
                          className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs dark:border-slate-700 dark:bg-slate-950"
                        />
                      </label>
                      <label className="space-y-1.5">
                        <span className="text-xs font-medium text-slate-700 dark:text-slate-300">登录用户名</span>
                        <input
                          value={form.emby_standalone_username || 'admin'}
                          onChange={(e) =>
                            setForm({ ...form, emby_standalone_username: e.target.value })
                          }
                          placeholder="admin"
                          className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 font-mono text-xs dark:border-slate-700 dark:bg-slate-950"
                        />
                      </label>
                      <label className="space-y-1.5">
                        <span className="text-xs font-medium text-slate-700 dark:text-slate-300">
                          登录密码（{cfg.has_emby_standalone_password ? '已设置，留空不变' : '未设置'}）
                        </span>
                        <input
                          type="password"
                          value={embyStandalonePassword}
                          onChange={(e) => setEmbyStandalonePassword(e.target.value)}
                          placeholder={cfg.has_emby_standalone_password ? '留空不变' : '4 位以上密码'}
                          className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 font-mono text-xs dark:border-slate-700 dark:bg-slate-950"
                        />
                      </label>
                    </div>

                    <div className="space-y-2 border-t border-slate-100 pt-4 dark:border-slate-800">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="text-xs font-semibold text-slate-800 dark:text-slate-200">
                          115 扫描根目录（支持多目录整合）
                        </span>
                        <button
                          type="button"
                          onClick={() => void openDirPicker('extra_root')}
                          className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-2.5 py-1 text-xs font-medium text-slate-700 hover:bg-slate-50 whitespace-nowrap dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800"
                        >
                          <Plus className="h-3.5 w-3.5" />
                          添加额外目录
                        </button>
                      </div>
                      <div className="divide-y divide-slate-200/80 rounded-lg border border-slate-200 bg-slate-50/50 dark:divide-slate-800 dark:border-slate-800 dark:bg-slate-950/40">
                        <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-xs">
                          <div className="flex min-w-0 items-center gap-2">
                            <Folder className="h-3.5 w-3.5 shrink-0 text-sky-600 dark:text-sky-400" />
                            <span className="truncate font-medium text-slate-900 dark:text-slate-100">
                              {form.library_root_path || '根目录'}
                            </span>
                            <span className="font-mono text-[11px] text-slate-400">
                              CID {form.library_root_cid || '0'}
                            </span>
                          </div>
                          <span className="text-[11px] text-slate-500">主根目录</span>
                        </div>
                        {extraRoots.map((root) => (
                          <div
                            key={root.cid}
                            className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-xs"
                          >
                            <div className="flex min-w-0 flex-1 items-center gap-2">
                              <Folder className="h-3.5 w-3.5 shrink-0 text-amber-500" />
                              <span className="truncate font-medium text-slate-800 dark:text-slate-200">
                                {root.name}
                              </span>
                              <span className="font-mono text-[11px] text-slate-400">CID {root.cid}</span>
                            </div>
                            <div className="flex items-center gap-2 shrink-0">
                              <select
                                value={root.category || ''}
                                onChange={(e) => updateExtraRootCategory(root.cid, e.target.value)}
                                className="rounded-md border border-slate-200 bg-white px-2 py-1 text-[11px] text-slate-700 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200"
                              >
                                <option value="">自动识别</option>
                                <option value="电影">电影</option>
                                <option value="剧集">剧集</option>
                                <option value="动漫">动漫</option>
                                <option value="纪录片">纪录片</option>
                              </select>
                              <button
                                type="button"
                                onClick={() => removeExtraRoot(root.cid)}
                                className="rounded-md p-1 text-slate-400 hover:bg-rose-50 hover:text-rose-600 dark:hover:bg-rose-950/50 dark:hover:text-rose-400"
                                title="移除目录"
                              >
                                <Trash2 className="h-3.5 w-3.5" />
                              </button>
                            </div>
                          </div>
                        ))}
                      </div>
                    </div>

                    <div className="grid gap-4 border-t border-slate-100 pt-4 sm:grid-cols-2 lg:grid-cols-4 dark:border-slate-800">
                      <label className="space-y-1.5">
                        <span className="text-xs font-medium text-slate-700 dark:text-slate-300">定时扫库（小时）</span>
                        <input
                          type="number"
                          min={1}
                          max={168}
                          value={form.job_cloud_scan_hours ?? 6}
                          onChange={(e) =>
                            setForm({
                              ...form,
                              job_cloud_scan_hours: Math.max(1, Math.min(168, Number(e.target.value) || 6)),
                            })
                          }
                          className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 font-mono text-xs tabular-nums dark:border-slate-700 dark:bg-slate-950"
                        />
                      </label>
                      <label className="space-y-1.5">
                        <span className="text-xs font-medium text-slate-700 dark:text-slate-300">扫库后自动补刮</span>
                        <select
                          value={form.cloud_auto_enrich !== false ? 'true' : 'false'}
                          onChange={(e) =>
                            setForm({ ...form, cloud_auto_enrich: e.target.value === 'true' })
                          }
                          className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs dark:border-slate-700 dark:bg-slate-950"
                        >
                          <option value="true">开启</option>
                          <option value="false">关闭</option>
                        </select>
                      </label>
                      <label className="space-y-1.5">
                        <span className="text-xs font-medium text-slate-700 dark:text-slate-300">读取 NFO 与本地海报</span>
                        <select
                          value={form.cloud_scan_read_nfo ? 'true' : 'false'}
                          onChange={(e) =>
                            setForm({ ...form, cloud_scan_read_nfo: e.target.value === 'true' })
                          }
                          className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs dark:border-slate-700 dark:bg-slate-950"
                        >
                          <option value="false">关闭（默认）</option>
                          <option value="true">开启</option>
                        </select>
                      </label>
                      <label className="space-y-1.5">
                        <span className="text-xs font-medium text-slate-700 dark:text-slate-300">排除目录（逗号分隔）</span>
                        <input
                          value={form.cloud_scan_exclude_dirs || ''}
                          onChange={(e) =>
                            setForm({ ...form, cloud_scan_exclude_dirs: e.target.value })
                          }
                          placeholder="待整理, 临时转存"
                          className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs dark:border-slate-700 dark:bg-slate-950"
                        />
                      </label>
                    </div>

                    <div className="space-y-3 border-t border-slate-100 pt-4 dark:border-slate-800">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="font-mono text-[11px] tabular-nums text-slate-500 dark:text-slate-400">
                          {standaloneSummary?.lastScanAt
                            ? `上次扫描 ${formatDateTime(standaloneSummary.lastScanAt)} (${formatRelative(standaloneSummary.lastScanAt)})`
                            : '尚未扫描 115 云端片库'}
                        </div>
                        <div className="flex flex-wrap items-center gap-2">
                          {enrichJob?.running ? (
                            <button
                              type="button"
                              disabled={enrichingCloud}
                              onClick={() => void handleEnrich115CloudLibrary('pause')}
                              className="inline-flex items-center gap-1.5 rounded-lg border border-amber-300 bg-amber-50 px-3 py-1.5 text-xs font-medium text-amber-800 hover:bg-amber-100 disabled:opacity-50 whitespace-nowrap dark:border-amber-800 dark:bg-amber-950/40 dark:text-amber-300"
                            >
                              <Pause className="h-3.5 w-3.5" />
                              暂停补刮
                            </button>
                          ) : enrichJob?.paused ? (
                            <button
                              type="button"
                              disabled={enrichingCloud}
                              onClick={() => void handleEnrich115CloudLibrary('resume')}
                              className="inline-flex items-center gap-1.5 rounded-lg border border-sky-300 bg-sky-50 px-3 py-1.5 text-xs font-medium text-sky-800 hover:bg-sky-100 disabled:opacity-50 whitespace-nowrap dark:border-sky-800 dark:bg-sky-950/40 dark:text-sky-300"
                            >
                              <Play className="h-3.5 w-3.5" />
                              继续补刮
                            </button>
                          ) : (
                            <>
                              <button
                                type="button"
                                disabled={enrichingCloud}
                                onClick={() => void handleEnrich115CloudLibrary('start', false)}
                                className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50 whitespace-nowrap dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800"
                              >
                                <Sparkles className="h-3.5 w-3.5" />
                                补刮缺项
                              </button>
                              <button
                                type="button"
                                disabled={enrichingCloud}
                                onClick={() => void handleEnrich115CloudLibrary('start', true)}
                                className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50 whitespace-nowrap dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800"
                              >
                                全量重刮
                              </button>
                            </>
                          )}
                        </div>
                      </div>

                      {enrichJob && (enrichJob.running || enrichJob.paused || enrichJob.lastSummary) && (
                        <div className="space-y-1.5 rounded-lg border border-slate-200 bg-slate-50/70 px-3.5 py-2.5 dark:border-slate-800 dark:bg-slate-950/60">
                          <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                            <span className="text-slate-700 dark:text-slate-200">
                              {enrichJob.running && enrichJob.currentTitle
                                ? `正在补刮：${enrichJob.currentTitle}`
                                : enrichJob.lastSummary}
                            </span>
                            {enrichJob.total > 0 && (
                              <span className="font-mono text-[11px] tabular-nums text-slate-500">
                                {enrichJob.processed}/{enrichJob.total} · 成功 {enrichJob.enriched}
                                {enrichJob.failed > 0 ? ` · 未命中 ${enrichJob.failed}` : ''}
                              </span>
                            )}
                          </div>
                          {(enrichJob.running || enrichJob.paused) && enrichJob.total > 0 && (
                            <div className="h-1.5 w-full overflow-hidden rounded-full bg-slate-200 dark:bg-slate-800">
                              <div
                                className={`h-full transition-all duration-300 ${
                                  enrichJob.paused ? 'bg-amber-500' : 'bg-sky-500'
                                }`}
                                style={{
                                  width: `${Math.min(100, Math.round((enrichJob.processed / enrichJob.total) * 100))}%`,
                                }}
                              />
                            </div>
                          )}
                        </div>
                      )}

                      {dynamicViews.length > 0 && (
                        <div className="grid gap-2 sm:grid-cols-3 lg:grid-cols-4">
                          {dynamicViews.map((v) => (
                            <div
                              key={v.id}
                              className="flex items-center justify-between gap-2 rounded-lg border border-slate-200/80 bg-white px-3 py-1.5 text-xs dark:border-slate-800 dark:bg-slate-950/50"
                            >
                              <span className="truncate font-medium text-slate-800 dark:text-slate-200">{v.name}</span>
                              <span className="font-mono text-[11px] tabular-nums text-slate-500 shrink-0">
                                {v.itemCount} 部
                              </span>
                            </div>
                          ))}
                        </div>
                      )}

                      {scanReport && (
                        <div className="space-y-1.5 rounded-lg border border-slate-200/80 bg-slate-50/50 px-3 py-2 font-mono text-[11px] tabular-nums text-slate-500 dark:border-slate-800 dark:bg-slate-950/40 dark:text-slate-400">
                          <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1">
                            <span>根 {scanReport.scannedRoots}</span>
                            <span>· 目录 {scanReport.scannedDirs}</span>
                            <span>· 影视 {scanReport.matchedTitles}</span>
                            <span>· 视频 {scanReport.totalVideos}</span>
                            <span>· 跳过样本 {scanReport.skippedSamples}</span>
                            {scanReport.skippedBdmv > 0 && <span>· BDMV {scanReport.skippedBdmv}</span>}
                            <span>· 待补 TMDB {scanReport.unmatchedTmdbCount}</span>
                          </div>
                          {scanReport.failedDirs.length > 0 && (
                            <div className="flex items-start gap-1.5 font-sans text-amber-700 dark:text-amber-300">
                              <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                              <span>
                                {scanReport.failedDirs.length} 个目录读取失败：{scanReport.failedDirs.slice(0, 5).join('；')}
                              </span>
                            </div>
                          )}
                        </div>
                      )}
                    </div>
                  </div>
                </SettingsSection>

                <SettingsSection
                  title="已登录 Emby 客户端设备"
                  icon={<Laptop className="h-4 w-4 text-slate-500" />}
                  summary={`${standaloneSessions.length} 台设备`}
                  open={Boolean(openSections.emby_sessions)}
                  onToggle={() => toggleSection('emby_sessions')}
                  headerRight={
                    <button
                      type="button"
                      onClick={() => {
                        apiRequest<{ items: StandaloneSessionInfo[] }>('/api/emby/standalone/sessions')
                          .then((res) => setStandaloneSessions(res.items || []))
                          .catch(() => {});
                      }}
                      className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-2.5 py-1 text-[11px] font-medium text-slate-600 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-300"
                    >
                      <RefreshCw className="h-3 w-3" />
                      刷新
                    </button>
                  }
                >
                  {standaloneSessions.length === 0 ? (
                    <div className="rounded-lg border border-dashed border-slate-200 px-3 py-2.5 text-xs text-slate-500 dark:border-slate-800 dark:text-slate-400">
                      暂无已登录的三方客户端设备。
                    </div>
                  ) : (
                    <div className="divide-y divide-slate-200/80 rounded-lg border border-slate-200 dark:divide-slate-800 dark:border-slate-800">
                      {standaloneSessions.map((session) => (
                        <div
                          key={session.id}
                          className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-xs"
                        >
                          <div className="min-w-0 flex-1">
                            <div className="flex flex-wrap items-center gap-x-2">
                              <span className="font-medium text-slate-900 dark:text-slate-100">
                                {session.deviceName || 'Emby 客户端'}
                              </span>
                              <span className="text-[11px] text-slate-500">
                                {session.clientName || 'Emby'} · {session.username}
                              </span>
                            </div>
                            <div className="font-mono text-[11px] tabular-nums text-slate-400">
                              登录于 {formatDateTime(session.createdAt)}（{formatRelative(session.createdAt)}）
                            </div>
                          </div>
                          <button
                            type="button"
                            disabled={revokingSessionId === session.id}
                            onClick={() => void handleRevokeSession(session.id)}
                            className="inline-flex items-center gap-1 rounded-md border border-rose-200 bg-rose-50/70 px-2.5 py-1 text-[11px] font-medium text-rose-700 hover:bg-rose-100 disabled:opacity-50 whitespace-nowrap dark:border-rose-900/60 dark:bg-rose-950/40 dark:text-rose-300"
                          >
                            <UserX className="h-3 w-3" />
                            {revokingSessionId === session.id ? '处理中…' : '踢下线'}
                          </button>
                        </div>
                      ))}
                    </div>
                  )}
                </SettingsSection>
              </>
            )}

            {!isPureStandalone && (
              <SettingsSection
                title="STRM 自动生成与 115 302 加速"
                icon={<Zap className="h-4 w-4 text-sky-600 dark:text-sky-400" />}
                summary={`${form.strm_enable ? '开启' : '关闭'} · ${form.strm_redirect_mode === 'proxy' ? '流代理' : '302 直连'} · ${cfg.strm_count ?? 0} 个 STRM`}
                open={Boolean(openSections.emby_strm)}
                onToggle={() => toggleSection('emby_strm')}
                headerRight={
                  <div className="flex items-center gap-1.5">
                    <button
                      type="button"
                      disabled={syncingStrmMode !== null}
                      onClick={() => void handleSyncStrm('auto')}
                      className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50 whitespace-nowrap dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800"
                    >
                      <RefreshCw className={`h-3.5 w-3.5 ${syncingStrmMode === 'auto' ? 'animate-spin' : ''}`} />
                      {syncingStrmMode === 'auto' ? '核对中…' : '核对补缺'}
                    </button>
                    <button
                      type="button"
                      disabled={syncingStrmMode !== null}
                      onClick={() => void handleSyncStrm('cloud')}
                      className="inline-flex items-center gap-1.5 rounded-lg bg-slate-900 px-3 py-1.5 text-xs font-medium text-white hover:bg-slate-800 disabled:opacity-50 whitespace-nowrap dark:bg-sky-600 dark:hover:bg-sky-500"
                    >
                      <RefreshCw className={`h-3.5 w-3.5 ${syncingStrmMode === 'cloud' ? 'animate-spin' : ''}`} />
                      {syncingStrmMode === 'cloud' ? '同步中…' : '云端全量同步'}
                    </button>
                  </div>
                }
              >
                <div className="space-y-4">
                  <div className="grid gap-4 sm:grid-cols-4">
                    <label className="space-y-1.5">
                      <span className="text-xs font-medium text-slate-700 dark:text-slate-300">自动生成 .strm</span>
                      <select
                        value={form.strm_enable ? 'true' : 'false'}
                        onChange={(e) => setForm({ ...form, strm_enable: e.target.value === 'true' })}
                        className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs dark:border-slate-700 dark:bg-slate-950"
                      >
                        <option value="true">开启</option>
                        <option value="false">关闭</option>
                      </select>
                    </label>
                    <label className="space-y-1.5">
                      <span className="text-xs font-medium text-slate-700 dark:text-slate-300">播放模式</span>
                      <select
                        value={form.strm_redirect_mode || '302'}
                        onChange={(e) =>
                          setForm({
                            ...form,
                            strm_redirect_mode: e.target.value === 'proxy' ? 'proxy' : '302',
                          })
                        }
                        className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs dark:border-slate-700 dark:bg-slate-950"
                      >
                        <option value="302">302 直连（推荐）</option>
                        <option value="proxy">服务端流代理</option>
                      </select>
                    </label>
                    <label className="space-y-1.5">
                      <span className="text-xs font-medium text-slate-700 dark:text-slate-300">直链缓存（分钟）</span>
                      <input
                        type="number"
                        min={5}
                        max={90}
                        value={form.strm_cache_min ?? 50}
                        onChange={(e) => setForm({ ...form, strm_cache_min: Number(e.target.value) })}
                        className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 font-mono text-xs tabular-nums dark:border-slate-700 dark:bg-slate-950"
                      />
                    </label>
                    <label className="space-y-1.5">
                      <span className="text-xs font-medium text-slate-700 dark:text-slate-300">定时核对补缺（小时）</span>
                      <input
                        type="number"
                        min={1}
                        max={168}
                        value={form.job_strm_sync_hours ?? 6}
                        onChange={(e) => setForm({ ...form, job_strm_sync_hours: Number(e.target.value) })}
                        className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 font-mono text-xs tabular-nums dark:border-slate-700 dark:bg-slate-950"
                      />
                    </label>
                  </div>

                  <div className="grid gap-4 sm:grid-cols-2">
                    <label className="space-y-1.5">
                      <span className="text-xs font-medium text-slate-700 dark:text-slate-300">STRM 本地输出目录</span>
                      <input
                        value={form.strm_dir || ''}
                        onChange={(e) => setForm({ ...form, strm_dir: e.target.value })}
                        placeholder="./data/strm"
                        className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 font-mono text-xs dark:border-slate-700 dark:bg-slate-950"
                      />
                    </label>
                    <label className="space-y-1.5">
                      <span className="text-xs font-medium text-slate-700 dark:text-slate-300">.strm 播放地址前缀</span>
                      <input
                        value={form.strm_base_url || ''}
                        onChange={(e) => setForm({ ...form, strm_base_url: e.target.value })}
                        placeholder="http://192.168.1.10:3000"
                        className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 font-mono text-xs dark:border-slate-700 dark:bg-slate-950"
                      />
                    </label>
                  </div>

                  <div className="grid gap-4 sm:grid-cols-3">
                    <label className="space-y-1.5">
                      <span className="text-xs font-medium text-slate-700 dark:text-slate-300">清理孤立 STRM</span>
                      <select
                        value={form.strm_prune_orphans !== false ? 'true' : 'false'}
                        onChange={(e) => setForm({ ...form, strm_prune_orphans: e.target.value === 'true' })}
                        className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs dark:border-slate-700 dark:bg-slate-950"
                      >
                        <option value="true">开启（云盘删则同步清）</option>
                        <option value="false">关闭</option>
                      </select>
                    </label>
                    <label className="space-y-1.5">
                      <span className="text-xs font-medium text-slate-700 dark:text-slate-300">同步外挂字幕</span>
                      <select
                        value={form.strm_sync_subtitles !== false ? 'true' : 'false'}
                        onChange={(e) => setForm({ ...form, strm_sync_subtitles: e.target.value === 'true' })}
                        className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs dark:border-slate-700 dark:bg-slate-950"
                      >
                        <option value="true">开启（.ass / .srt）</option>
                        <option value="false">关闭</option>
                      </select>
                    </label>
                    <label className="space-y-1.5">
                      <span className="text-xs font-medium text-slate-700 dark:text-slate-300">删本地同步删云盘</span>
                      <select
                        value={form.strm_delete_cloud_on_missing ? 'true' : 'false'}
                        onChange={(e) =>
                          setForm({ ...form, strm_delete_cloud_on_missing: e.target.value === 'true' })
                        }
                        className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs dark:border-slate-700 dark:bg-slate-950"
                      >
                        <option value="false">关闭（默认）</option>
                        <option value="true">开启（移入 115 回收站）</option>
                      </select>
                    </label>
                  </div>

                  <p className="text-[11px] text-slate-500 dark:text-slate-400">
                    定时核对优先直读本地 SQLite 索引补齐缺失 .strm（0 次 115 请求）；若曾在 115 网盘手动增删改文件，可点击「云端全量同步」校准。
                  </p>

                  {form.strm_delete_cloud_on_missing && (
                    <div className="rounded-lg border border-amber-200 bg-amber-50/80 px-3.5 py-2 text-xs text-amber-800 dark:border-amber-900/60 dark:bg-amber-950/40 dark:text-amber-200">
                      已启用熔断保护：单次缺失超 20 个或 30% 时自动中止，删除文件移入 115 回收站。
                    </div>
                  )}
                </div>
              </SettingsSection>
            )}

            {form.emby_server_mode !== 'pure_standalone' && (
              <SettingsSection
                title="本地 STRM 旁路刮削（NFO + TMDB 剧集组）"
                icon={<Sparkles className="h-4 w-4 text-indigo-600 dark:text-indigo-400" />}
                summary={`${
                  form.strm_nfo_mode === 'all'
                    ? '全库接管'
                    : form.strm_nfo_mode === 'off'
                      ? '仅手动单部'
                      : '仅剧集组生效'
                } · 本地 ${strmNfoSummary?.totalShows ?? 0} 部（剧集组 ${strmNfoSummary?.episodeGroupShows ?? 0} 部）`}
                open={Boolean(openSections.emby_strm_nfo)}
                onToggle={() => toggleSection('emby_strm_nfo')}
                headerRight={
                  <div className="flex flex-wrap items-center gap-1.5">
                    {strmNfoSummary?.job?.running ? (
                      <button
                        type="button"
                        disabled={scrapingStrmNfo}
                        onClick={() => void handleStrmNfoAction('pause')}
                        className="inline-flex items-center gap-1.5 rounded-lg border border-amber-200 bg-amber-50 px-2.5 py-1.5 text-xs font-medium text-amber-800 hover:bg-amber-100 disabled:opacity-50 whitespace-nowrap dark:border-amber-800/60 dark:bg-amber-950/40 dark:text-amber-200"
                      >
                        <Pause className="h-3.5 w-3.5" />
                        暂停刮削
                      </button>
                    ) : strmNfoSummary?.job?.paused ? (
                      <button
                        type="button"
                        disabled={scrapingStrmNfo}
                        onClick={() => void handleStrmNfoAction('resume')}
                        className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 px-2.5 py-1.5 text-xs font-medium text-white hover:bg-indigo-500 disabled:opacity-50 whitespace-nowrap"
                      >
                        <Play className="h-3.5 w-3.5" />
                        继续刮削
                      </button>
                    ) : (
                      <>
                        <button
                          type="button"
                          disabled={scrapingStrmNfo || !cfg.has_tmdb_key}
                          onClick={() => void handleStrmNfoAction('start', 'episode_group_only', true)}
                          className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50 whitespace-nowrap dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800"
                          title="只刮削已绑定 TMDB 剧集组的剧目（如《灵笼》），覆盖写最新 NFO 与单集剧照"
                        >
                          <Sparkles className="h-3.5 w-3.5 text-indigo-500" />
                          刮削剧集组
                        </button>
                        <button
                          type="button"
                          disabled={scrapingStrmNfo || !cfg.has_tmdb_key}
                          onClick={() => void handleStrmNfoAction('start', 'all', Boolean(form.strm_nfo_overwrite))}
                          className="inline-flex items-center gap-1.5 rounded-lg bg-slate-900 px-3 py-1.5 text-xs font-medium text-white hover:bg-slate-800 disabled:opacity-50 whitespace-nowrap dark:bg-indigo-600 dark:hover:bg-indigo-500"
                          title="对本地 STRM 目录全部影视生成 NFO 与海报/剧照（已绑剧集组的自动走剧集组）"
                        >
                          <RefreshCw className={`h-3.5 w-3.5 ${scrapingStrmNfo ? 'animate-spin' : ''}`} />
                          全库刮削 NFO
                        </button>
                      </>
                    )}
                  </div>
                }
              >
                <div className="space-y-4">
                  <div className="grid gap-4 sm:grid-cols-4">
                    <label className="space-y-1.5">
                      <span className="text-xs font-medium text-slate-700 dark:text-slate-300">自动刮削生效范围</span>
                      <select
                        value={form.strm_nfo_mode || 'episode_group_only'}
                        onChange={(e) =>
                          setForm({
                            ...form,
                            strm_nfo_mode:
                              e.target.value === 'all' || e.target.value === 'off'
                                ? e.target.value
                                : 'episode_group_only',
                          })
                        }
                        className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs dark:border-slate-700 dark:bg-slate-950"
                      >
                        <option value="episode_group_only">仅已绑剧集组的剧（推荐）</option>
                        <option value="all">全库接管刮削</option>
                        <option value="off">关闭自动（仅手动单部触发）</option>
                      </select>
                    </label>
                    <label className="space-y-1.5">
                      <span className="text-xs font-medium text-slate-700 dark:text-slate-300">下载海报与单集剧照</span>
                      <select
                        value={form.strm_nfo_download_images !== false ? 'true' : 'false'}
                        onChange={(e) =>
                          setForm({ ...form, strm_nfo_download_images: e.target.value === 'true' })
                        }
                        className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs dark:border-slate-700 dark:bg-slate-950"
                      >
                        <option value="true">开启（海报/背景/单集缩略图）</option>
                        <option value="false">仅生成 .nfo 文件</option>
                      </select>
                    </label>
                    <label className="space-y-1.5">
                      <span className="text-xs font-medium text-slate-700 dark:text-slate-300">锁定元数据（lockdata）</span>
                      <select
                        value={form.strm_nfo_lockdata !== false ? 'true' : 'false'}
                        onChange={(e) => setForm({ ...form, strm_nfo_lockdata: e.target.value === 'true' })}
                        className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs dark:border-slate-700 dark:bg-slate-950"
                      >
                        <option value="true">开启（防 Emby 覆盖剧集组）</option>
                        <option value="false">关闭（允许 Emby 后续修改）</option>
                      </select>
                    </label>
                    <label className="space-y-1.5">
                      <span className="text-xs font-medium text-slate-700 dark:text-slate-300">全库批量时覆盖旧 NFO</span>
                      <select
                        value={form.strm_nfo_overwrite ? 'true' : 'false'}
                        onChange={(e) => setForm({ ...form, strm_nfo_overwrite: e.target.value === 'true' })}
                        className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs dark:border-slate-700 dark:bg-slate-950"
                      >
                        <option value="false">跳过已有（仅补缺，推荐）</option>
                        <option value="true">强制覆盖重刮</option>
                      </select>
                    </label>
                  </div>

                  {strmNfoSummary?.job && (strmNfoSummary.job.running || strmNfoSummary.job.paused || strmNfoSummary.job.lastSummary) && (
                    <div className="rounded-lg border border-slate-200 bg-slate-50/80 p-3 text-xs dark:border-slate-800 dark:bg-slate-950/60">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="font-medium text-slate-700 dark:text-slate-200">
                          {strmNfoSummary.job.running
                            ? `正在刮削：${strmNfoSummary.job.currentTitle || '准备中…'}`
                            : strmNfoSummary.job.lastSummary}
                        </span>
                        {strmNfoSummary.job.total > 0 && (
                          <span className="font-mono text-[11px] tabular-nums text-slate-500 dark:text-slate-400">
                            {strmNfoSummary.job.processed}/{strmNfoSummary.job.total} 部 · NFO {strmNfoSummary.job.nfoWritten} · 图 {strmNfoSummary.job.imagesDownloaded}
                          </span>
                        )}
                      </div>
                      {strmNfoSummary.job.total > 0 && (strmNfoSummary.job.running || strmNfoSummary.job.paused) && (
                        <div className="mt-2 h-1.5 w-full overflow-hidden rounded-full bg-slate-200 dark:bg-slate-800">
                          <div
                            className="h-full rounded-full bg-indigo-500 transition-all"
                            style={{
                              width: `${Math.min(100, Math.round((strmNfoSummary.job.processed / Math.max(1, strmNfoSummary.job.total)) * 100))}%`,
                            }}
                          />
                        </div>
                      )}
                    </div>
                  )}

                  <p className="text-[11px] text-slate-500 dark:text-slate-400">
                    仅写入本地 STRM 目录（tvshow.nfo / 单集 .nfo / poster.jpg / 单集 -thumb.jpg），绝不改动 115 网盘文件。无论上方范围选什么，均可在「订阅」或作品详情里对任意单部影视一键单独刮削；已绑定 TMDB 剧集组的剧（如《灵笼》）会自动按剧集组顺序生成中文标题、简介与剧照并通知 Emby 刷新。
                  </p>
                </div>
              </SettingsSection>
            )}

            <SettingsSection
              title="海报墙加速与磁盘缓存"
              icon={<Zap className="h-4 w-4 text-amber-500" />}
              summary={`${form.poster_delivery_mode === 'proxy_cache' ? '磁盘中转' : '智能 302'} · 已缓 ${posterCacheStats?.fileCount ?? 0} 张`}
              open={Boolean(openSections.emby_poster)}
              onToggle={() => toggleSection('emby_poster')}
              headerRight={
                <button
                  type="button"
                  disabled={clearingPosterCache}
                  onClick={() => void handleClearPosterCache()}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50 whitespace-nowrap dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                  {clearingPosterCache ? '清空中…' : '清空缓存'}
                </button>
              }
            >
              <div className="grid gap-4 sm:grid-cols-2">
                <label className="space-y-1.5">
                  <span className="text-xs font-medium text-slate-700 dark:text-slate-300">海报分发模式</span>
                  <select
                    value={form.poster_delivery_mode || 'smart_302'}
                    onChange={(e) =>
                      setForm({
                        ...form,
                        poster_delivery_mode:
                          e.target.value === 'proxy_cache' ? 'proxy_cache' : 'smart_302',
                      })
                    }
                    className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs dark:border-slate-700 dark:bg-slate-950"
                  >
                    <option value="smart_302">智能直连 / 302（推荐 · 零带宽）</option>
                    <option value="proxy_cache">服务端磁盘缓存中转（ETag / 304）</option>
                  </select>
                </label>
                <div className="space-y-1.5">
                  <span className="text-xs font-medium text-slate-700 dark:text-slate-300">
                    磁盘缓存（7 天自动淘汰）
                  </span>
                  <div className="flex h-[34px] items-center justify-between rounded-lg border border-slate-200 bg-slate-50 px-3 font-mono text-[11px] tabular-nums text-slate-600 dark:border-slate-800 dark:bg-slate-950 dark:text-slate-400">
                    <span>
                      {posterCacheStats?.fileCount ?? 0} 张 ·{' '}
                      {((posterCacheStats?.totalBytes ?? 0) / (1024 * 1024)).toFixed(1)} /{' '}
                      {Math.round((posterCacheStats?.maxBytes ?? 200 * 1024 * 1024) / (1024 * 1024))} MB
                    </span>
                    <span className="text-slate-400">热内存 {posterCacheStats?.memoryEntries ?? 0}</span>
                  </div>
                </div>
              </div>
            </SettingsSection>

            {onOpenInstant && (
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-slate-200 bg-white px-4 py-3 text-xs sm:px-5 dark:border-slate-800 dark:bg-slate-900">
                <div className="flex min-w-0 flex-wrap items-center gap-x-2 text-slate-600 dark:text-slate-400">
                  <Search className="h-3.5 w-3.5 shrink-0 text-sky-600 dark:text-sky-400" />
                  <span className="font-semibold text-slate-900 dark:text-slate-100">Emby 虚拟片库与试看点播</span>
                  <span>·</span>
                  <span className="font-mono tabular-nums">
                    {form.instant_enable ? '已开启' : '已关闭'} ·{' '}
                    {form.instant_virtual_libs_enable !== false ? (form.instant_virtual_libs?.length || 3) : 0} 个片库 · 试看{' '}
                    {form.instant_watch_promote_min ?? 5} 分钟转正
                  </span>
                </div>
                <button
                  type="button"
                  onClick={onOpenInstant}
                  className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-3 py-1 text-xs font-medium text-slate-700 hover:bg-slate-50 whitespace-nowrap dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800"
                >
                  前往管理
                  <ArrowUpRight className="h-3.5 w-3.5" />
                </button>
              </div>
            )}
          </div>
        );
      })()}

      {tab === 'sandbox' && (
        <Suspense
          fallback={
            <div className="flex items-center justify-center rounded-xl border border-slate-200 bg-white py-14 text-xs text-slate-500 dark:border-slate-800 dark:bg-slate-900 dark:text-slate-400">
              <RefreshCw className="mr-2 h-3.5 w-3.5 animate-spin" />
              正在加载规则测试台…
            </div>
          }
        >
          <MatcherSandboxView subs={subs} onToast={onToast} onRefresh={onRefresh} />
        </Suspense>
      )}

      {tab === 'covers' &&
        (isPureStandaloneMode ? (
          <div className="rounded-xl border border-slate-200 bg-white p-6 text-center space-y-3 dark:border-slate-800 dark:bg-slate-900">
            <h3 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
              封面工坊仅适用于「外部 Emby 反代模式」
            </h3>
            <p className="text-xs text-slate-500 dark:text-slate-400">
              当前处于纯独立模式（免外部 Emby），无需向外部 Emby 推送自定义分区封面。如需使用封面工坊，请先切换为外部 Emby 反代模式。
            </p>
            <div className="flex justify-center gap-2 pt-1">
              <button
                type="button"
                onClick={() => setTab('emby')}
                className="rounded-lg border border-slate-200 bg-white px-3.5 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200"
              >
                返回独立片库服务设置
              </button>
            </div>
          </div>
        ) : (
          <Suspense
            fallback={
              <div className="flex items-center justify-center rounded-xl border border-slate-200 bg-white py-14 text-xs text-slate-500 dark:border-slate-800 dark:bg-slate-900 dark:text-slate-400">
                <RefreshCw className="mr-2 h-3.5 w-3.5 animate-spin" />
                正在加载 Emby 封面拼装工坊…
              </div>
            }
          >
            <EmbyCoverStudioView cfg={cfg} onRefresh={onRefresh} onToast={onToast} />
          </Suspense>
        ))}

      {tab === 'jobs' && (
        <div className="space-y-3">
          <SettingsSection
            title="定时调度开关与周期配置"
            summary={
              isPureStandaloneMode
                ? `${form.jobs_enable ? '调度开启' : '已暂停'} · 巡检 ${form.poll_interval_min}m · 115 扫库 ${form.job_cloud_scan_hours ?? 6}h · 日报 ${form.job_daily_at || '09:00'}`
                : `${form.jobs_enable ? '调度开启' : '已暂停'} · 巡检 ${form.poll_interval_min}m · Emby ${form.job_emby_sync_min}m · 日报 ${form.job_daily_at || '09:00'}`
            }
            open={Boolean(openSections.jobs_config)}
            onToggle={() => toggleSection('jobs_config')}
          >
            <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
              <label className="space-y-1.5">
                <span className="text-xs font-medium text-slate-700 dark:text-slate-300">后台调度总开关</span>
                <select
                  value={form.jobs_enable ? 'true' : 'false'}
                  onChange={(e) => setForm({ ...form, jobs_enable: e.target.value === 'true' })}
                  className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs dark:border-slate-700 dark:bg-slate-950"
                >
                  <option value="true">运行中</option>
                  <option value="false">暂停自动调度</option>
                </select>
              </label>
              <label className="space-y-1.5">
                <span className="text-xs font-medium text-slate-700 dark:text-slate-300">订阅总巡检（分钟，≥5）</span>
                <input
                  type="number"
                  min={5}
                  value={form.poll_interval_min}
                  onChange={(e) => setForm({ ...form, poll_interval_min: Math.max(5, Number(e.target.value) || 30) })}
                  className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 font-mono text-xs tabular-nums dark:border-slate-700 dark:bg-slate-950"
                />
              </label>
              {!isPureStandaloneMode && (
                <label className="space-y-1.5">
                  <span className="text-xs font-medium text-slate-700 dark:text-slate-300">Emby 同步（分钟，≥5）</span>
                  <input
                    type="number"
                    min={5}
                    value={form.job_emby_sync_min}
                    onChange={(e) => setForm({ ...form, job_emby_sync_min: Math.max(5, Number(e.target.value) || 30) })}
                    className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 font-mono text-xs tabular-nums dark:border-slate-700 dark:bg-slate-950"
                  />
                </label>
              )}
              <label className="space-y-1.5">
                <span className="text-xs font-medium text-slate-700 dark:text-slate-300">跳过错漏（分钟，≥15）</span>
                <input
                  type="number"
                  min={15}
                  value={form.job_skipwatch_min}
                  onChange={(e) => setForm({ ...form, job_skipwatch_min: Math.max(15, Number(e.target.value) || 60) })}
                  className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 font-mono text-xs tabular-nums dark:border-slate-700 dark:bg-slate-950"
                />
              </label>
              <label className="space-y-1.5">
                <span className="text-xs font-medium text-slate-700 dark:text-slate-300">空目录清理（分钟，≥15）</span>
                <input
                  type="number"
                  min={15}
                  value={form.job_clean_empty_min}
                  onChange={(e) => setForm({ ...form, job_clean_empty_min: Math.max(15, Number(e.target.value) || 60) })}
                  className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 font-mono text-xs tabular-nums dark:border-slate-700 dark:bg-slate-950"
                />
              </label>
              <label className="space-y-1.5">
                <span className="text-xs font-medium text-slate-700 dark:text-slate-300">
                  {isPureStandaloneMode ? '115 片库扫库（小时）' : 'STRM 定时核对（小时）'}
                </span>
                <input
                  type="number"
                  min={1}
                  max={168}
                  value={
                    isPureStandaloneMode
                      ? (form.job_cloud_scan_hours ?? 6)
                      : (form.job_strm_sync_hours ?? 6)
                  }
                  onChange={(e) => {
                    const v = Math.max(1, Math.min(168, Number(e.target.value) || 6));
                    if (isPureStandaloneMode) {
                      setForm({ ...form, job_cloud_scan_hours: v });
                    } else {
                      setForm({ ...form, job_strm_sync_hours: v });
                    }
                  }}
                  className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 font-mono text-xs tabular-nums dark:border-slate-700 dark:bg-slate-950"
                />
              </label>
              <label className="space-y-1.5">
                <span className="text-xs font-medium text-slate-700 dark:text-slate-300">每日汇总日报（北京时间）</span>
                <input
                  type="time"
                  value={form.job_daily_at || '09:00'}
                  onChange={(e) => setForm({ ...form, job_daily_at: e.target.value })}
                  className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 font-mono text-xs tabular-nums dark:border-slate-700 dark:bg-slate-950"
                />
              </label>
              <label className="space-y-1.5">
                <span className="text-xs font-medium text-slate-700 dark:text-slate-300">AI 巡检归纳（分钟，≥30）</span>
                <input
                  type="number"
                  min={30}
                  value={form.job_ai_review_min}
                  onChange={(e) => setForm({ ...form, job_ai_review_min: Math.max(30, Number(e.target.value) || 180) })}
                  className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 font-mono text-xs tabular-nums dark:border-slate-700 dark:bg-slate-950"
                />
              </label>
              {!isPureStandaloneMode && (
                <>
                  <label className="space-y-1.5">
                    <span className="text-xs font-medium text-slate-700 dark:text-slate-300">封面定时自动更新</span>
                    <select
                      value={form.cover_auto_enable ? 'true' : 'false'}
                      onChange={(e) => setForm({ ...form, cover_auto_enable: e.target.value === 'true' })}
                      className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs dark:border-slate-700 dark:bg-slate-950"
                    >
                      <option value="false">关闭</option>
                      <option value="true">开启自动更新</option>
                    </select>
                  </label>
                  <label className="space-y-1.5">
                    <span className="text-xs font-medium text-slate-700 dark:text-slate-300">封面更新周期（小时）</span>
                    <input
                      type="number"
                      min={1}
                      max={720}
                      value={form.cover_auto_hours ?? 24}
                      onChange={(e) =>
                        setForm({
                          ...form,
                          cover_auto_hours: Math.max(1, Math.min(720, Number(e.target.value) || 24)),
                        })
                      }
                      className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 font-mono text-xs tabular-nums dark:border-slate-700 dark:bg-slate-950"
                    />
                  </label>
                  <label className="space-y-1.5">
                    <span className="text-xs font-medium text-slate-700 dark:text-slate-300">封面自动抽图策略</span>
                    <select
                      value={form.cover_auto_sort || 'random'}
                      onChange={(e) =>
                        setForm({ ...form, cover_auto_sort: e.target.value as EmbyCoverPosterSort })
                      }
                      className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs dark:border-slate-700 dark:bg-slate-950"
                    >
                      <option value="random">随机抽图换新</option>
                      <option value="latest">最新入库优先</option>
                      <option value="rating">高分精选优先</option>
                    </select>
                  </label>
                </>
              )}
            </div>
            <p className="mt-3 text-[11px] text-slate-500 dark:text-slate-400">
              修改周期后点击右上角「保存全部设置」，调度周期与下次计划时间将同步刷新。
            </p>
          </SettingsSection>

          <section className="overflow-hidden rounded-xl border border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-900">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 px-4 py-3 sm:px-5 dark:border-slate-800">
              <div className="flex flex-wrap items-baseline gap-x-2.5 gap-y-0.5">
                <h3 className="text-sm font-semibold text-slate-900 dark:text-slate-100">定时任务状态</h3>
                <span
                  className={`font-mono text-xs ${
                    cfg.jobs_enable
                      ? 'text-emerald-600 dark:text-emerald-400'
                      : 'text-amber-600 dark:text-amber-400'
                  }`}
                >
                  {cfg.jobs_enable ? '调度器运行中' : '调度器已暂停'}
                </span>
                <span className="text-xs text-slate-400 dark:text-slate-500">
                  · {isPureStandaloneMode ? '纯独立模式任务视图' : 'Emby 反代模式任务视图'}
                </span>
              </div>
              <button
                type="button"
                disabled={refreshingJobs}
                onClick={() => void fetchJobs()}
                className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50 whitespace-nowrap dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800"
              >
                <RefreshCw className={`h-3.5 w-3.5 ${refreshingJobs ? 'animate-spin' : ''}`} />
                刷新状态
              </button>
            </div>

            <div className="divide-y divide-slate-200 dark:divide-slate-800">
              {jobs
                .filter((job) =>
                  isPureStandaloneMode
                    ? job.key !== 'emby_sync' && job.key !== 'strm_sync' && job.key !== 'cover_auto'
                    : job.key !== 'cloud_scan'
                )
                .map((job) => {
                const activeSchedule = Boolean(cfg.jobs_enable && job.enabled);
                const isJobActive = Boolean(job.running || runningJob === job.key);
                return (
                  <div
                    key={job.key}
                    className={`flex flex-col gap-2.5 px-4 py-3 sm:flex-row sm:items-center sm:justify-between sm:px-5 ${
                      !activeSchedule ? 'opacity-65' : ''
                    }`}
                  >
                    <div className="min-w-0 space-y-1">
                      <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
                        <span className="text-sm font-medium text-slate-900 dark:text-slate-100">
                          {job.name}
                        </span>
                        <span className="font-mono text-xs text-slate-500 dark:text-slate-400">
                          {job.interval_label}
                        </span>
                        {isJobActive ? (
                          <span className="inline-flex items-center gap-1 text-[11px] font-medium text-sky-600 dark:text-sky-400">
                            <RefreshCw className="h-3 w-3 animate-spin" />
                            正在执行中…
                          </span>
                        ) : !job.enabled ? (
                          <span className="text-[11px] font-medium text-amber-600 dark:text-amber-400">
                            · 未启用
                          </span>
                        ) : null}
                      </div>
                      <div className="flex flex-wrap items-center gap-x-2.5 gap-y-0.5 font-mono text-[11px] tabular-nums text-slate-500 dark:text-slate-400">
                        <span>
                          上次：
                          {job.last_run_at > 0
                            ? `${formatDateTime(job.last_run_at)} (${formatRelative(job.last_run_at)})`
                            : '尚未运行'}
                        </span>
                        {isJobActive ? (
                          <>
                            <span aria-hidden="true">·</span>
                            <span className="text-sky-600 dark:text-sky-400">
                              本次开始：{job.running_since ? formatDateTime(job.running_since) : '刚刚'}
                            </span>
                          </>
                        ) : activeSchedule && job.next_run_at ? (
                          <>
                            <span aria-hidden="true">·</span>
                            <span className="text-sky-600 dark:text-sky-400">
                              下次：{formatDateTime(job.next_run_at)} ({formatNextRelative(job.next_run_at)})
                            </span>
                          </>
                        ) : null}
                      </div>
                      <p className="text-xs text-slate-600 dark:text-slate-400">{job.last_summary}</p>
                    </div>
                    <button
                      type="button"
                      disabled={isJobActive}
                      onClick={() => handleRunJob(job.key)}
                      className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50 whitespace-nowrap shrink-0 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700"
                    >
                      {isJobActive ? (
                        <RefreshCw className="h-3.5 w-3.5 animate-spin" />
                      ) : (
                        <Play className="h-3.5 w-3.5" />
                      )}
                      {isJobActive ? '执行中' : '立即执行'}
                    </button>
                  </div>
                );
              })}
            </div>
          </section>
        </div>
      )}

      {tab === 'ai' && (
        <div className="space-y-3">
          <SettingsSection
            title="OpenAI 兼容 LLM（匹配核验 / 巡检归纳）"
            summary={`${form.llm_model || '未填模型'} · Key ${cfg.has_llm_key ? '已配' : '未配'}`}
            open={Boolean(openSections.ai_llm)}
            onToggle={() => toggleSection('ai_llm')}
            headerRight={
              <button
                type="button"
                onClick={handleTestLlm}
                className="rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 whitespace-nowrap dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800"
              >
                测试连通
              </button>
            }
          >
            <div className="space-y-5">
              <div className="grid gap-4 sm:grid-cols-3">
                <label className="space-y-1.5">
                  <span className="text-xs font-medium text-slate-700 dark:text-slate-300">接口基址</span>
                  <input
                    value={form.llm_base}
                    onChange={(e) => setForm({ ...form, llm_base: e.target.value })}
                    className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 font-mono text-xs dark:border-slate-700 dark:bg-slate-950"
                  />
                </label>
                <label className="space-y-1.5">
                  <span className="text-xs font-medium text-slate-700 dark:text-slate-300">模型名</span>
                  <input
                    value={form.llm_model}
                    onChange={(e) => setForm({ ...form, llm_model: e.target.value })}
                    className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 font-mono text-xs dark:border-slate-700 dark:bg-slate-950"
                  />
                </label>
                <label className="space-y-1.5">
                  <span className="text-xs font-medium text-slate-700 dark:text-slate-300">
                    LLM API Key（{cfg.has_llm_key ? '已配置' : '留空免鉴权'}）
                  </span>
                  <input
                    type="password"
                    value={llmKey}
                    onChange={(e) => setLlmKey(e.target.value)}
                    placeholder="只写不回显"
                    className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 font-mono text-xs dark:border-slate-700 dark:bg-slate-950"
                  />
                </label>
              </div>

              <div className="border-t border-slate-100 pt-4 space-y-4 dark:border-slate-800/80">
                <div className="grid gap-4 lg:grid-cols-2">
                  <div className="space-y-1.5">
                    <span className="text-xs font-medium text-slate-700 dark:text-slate-300">
                      自检与纠错模型档位（小模型 / 大模型切换）
                    </span>
                    <div className="grid grid-cols-3 gap-1 rounded-lg bg-slate-100 p-1 dark:bg-slate-800/80">
                      {(
                        [
                          { id: 'auto', label: '自动识别' },
                          { id: 'small', label: '小模型精简' },
                          { id: 'large', label: '大模型深度' },
                        ] as const
                      ).map((opt) => (
                        <button
                          key={opt.id}
                          type="button"
                          onClick={() => setForm({ ...form, llm_profile_mode: opt.id })}
                          className={`rounded-md px-2.5 py-1.5 text-xs font-medium transition-colors whitespace-nowrap ${
                            (form.llm_profile_mode || 'auto') === opt.id
                              ? 'bg-white text-slate-900 shadow-xs dark:bg-slate-900 dark:text-slate-50'
                              : 'text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-100'
                          }`}
                        >
                          {opt.label}
                        </button>
                      ))}
                    </div>
                    <p className="text-[11px] text-slate-500 dark:text-slate-400">
                      自动模式按模型名与接口判断：本地 7B/9B/14B 走精简档（每批 15 条省上下文），DeepSeek/GPT/Claude/Gemini/Qwen-Max 等云端 API 走深度档（每批 30 条 + 多轮按需工具查证）。
                    </p>
                  </div>

                  <div className="space-y-1.5">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-xs font-medium text-slate-700 dark:text-slate-300">
                        AI 按需联网与外部查询接口
                      </span>
                      <button
                        type="button"
                        disabled={testingSearch}
                        onClick={handleTestLlmSearch}
                        className="rounded-md border border-slate-200 bg-white px-2.5 py-1 text-[11px] font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50 whitespace-nowrap dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200"
                      >
                        {testingSearch ? '检索测试中…' : '测试联网检索'}
                      </button>
                    </div>
                    <label className="flex cursor-pointer items-center justify-between gap-3 rounded-lg border border-slate-200 bg-slate-50/70 px-3 py-2 text-xs dark:border-slate-800 dark:bg-slate-950/40">
                      <span className="text-slate-700 dark:text-slate-300">
                        允许 AI 在存疑时按需调用 TMDB、豆瓣/Bangumi 与联网搜索
                      </span>
                      <input
                        type="checkbox"
                        checked={form.llm_web_search_enable !== false}
                        onChange={(e) => setForm({ ...form, llm_web_search_enable: e.target.checked })}
                        className="h-4 w-4 rounded border-slate-300 text-sky-600 focus:ring-sky-500"
                      />
                    </label>
                  </div>
                </div>

                {form.llm_web_search_enable !== false && (
                  <div className="grid gap-4 sm:grid-cols-3">
                    <label className="space-y-1.5">
                      <span className="text-xs font-medium text-slate-700 dark:text-slate-300">联网搜索引擎</span>
                      <select
                        value={form.llm_search_provider || 'builtin'}
                        onChange={(e) =>
                          setForm({
                            ...form,
                            llm_search_provider: e.target.value as SafeConfig['llm_search_provider'],
                          })
                        }
                        className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs text-slate-800 dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100"
                      >
                        <option value="builtin">内置免 Key（豆瓣/Bangumi + 中文维基）</option>
                        <option value="tavily">Tavily Search API</option>
                        <option value="bocha">博查 Bocha Web Search（中文优化）</option>
                        <option value="serper">Serper (Google Search API)</option>
                        <option value="searxng">自建 SearXNG 实例</option>
                      </select>
                    </label>

                    <label className="space-y-1.5">
                      <span className="text-xs font-medium text-slate-700 dark:text-slate-300">
                        自定义搜索接口地址（SearXNG 必填，其余可留空）
                      </span>
                      <input
                        value={form.llm_search_url || ''}
                        onChange={(e) => setForm({ ...form, llm_search_url: e.target.value })}
                        placeholder={
                          form.llm_search_provider === 'searxng'
                            ? 'http://192.168.1.10:8080'
                            : '留空使用官方默认地址'
                        }
                        className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 font-mono text-xs dark:border-slate-700 dark:bg-slate-950"
                      />
                    </label>

                    <label className="space-y-1.5">
                      <span className="text-xs font-medium text-slate-700 dark:text-slate-300">
                        搜索 API Key（{cfg.has_llm_search_key ? '已配置' : '内置/SearXNG 可留空'}）
                      </span>
                      <input
                        type="password"
                        value={llmSearchKey}
                        onChange={(e) => setLlmSearchKey(e.target.value)}
                        placeholder="只写不回显"
                        className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 font-mono text-xs dark:border-slate-700 dark:bg-slate-950"
                      />
                    </label>
                  </div>
                )}
              </div>
            </div>
          </SettingsSection>

          <SettingsSection
            title="企业微信自建应用通知"
            summary={`${form.wecom_corpid && cfg.has_wecom_secret ? '已配置' : '未配置'} · 样式 ${form.wecom_style || 'news'}`}
            open={Boolean(openSections.ai_wecom)}
            onToggle={() => toggleSection('ai_wecom')}
            headerRight={
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => handleTestWecom('single')}
                  className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 whitespace-nowrap dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800"
                >
                  <Send className="h-3 w-3" />
                  测试
                </button>
                <button
                  type="button"
                  onClick={() => handleTestWecom('all_styles')}
                  className="inline-flex items-center gap-1 rounded-lg bg-slate-900 px-2.5 py-1.5 text-xs font-medium text-white hover:bg-slate-800 whitespace-nowrap dark:bg-sky-600 dark:hover:bg-sky-500"
                >
                  4 版对比
                </button>
              </div>
            }
          >
            <div className="space-y-4">
              <div className="grid gap-2.5 sm:grid-cols-2 lg:grid-cols-4">
                {(
                  [
                    { id: 'news', name: '海报大图卡片', tag: '推荐', desc: 'TMDB 海报 + 分集、画质与进度' },
                    { id: 'mpnews', name: '海报 + 详情图文', tag: '最全', desc: '列表摘要 + 完整重命名与洗版详情' },
                    { id: 'textcard', name: '极简信息卡片', tag: '轻量', desc: '无大图占屏，适合速览多条推送' },
                    { id: 'text', name: '结构化纯文本', tag: '通用', desc: '清爽纯文本，便于直接复制转发' },
                  ] as const
                ).map((opt) => {
                  const active = (form.wecom_style || 'news') === opt.id;
                  return (
                    <button
                      key={opt.id}
                      type="button"
                      onClick={() => setForm({ ...form, wecom_style: opt.id })}
                      className={`rounded-xl border p-3 text-left transition ${
                        active
                          ? 'border-sky-500 bg-sky-50/70 ring-1 ring-sky-500/30 dark:border-sky-400 dark:bg-sky-950/40'
                          : 'border-slate-200 bg-white hover:border-slate-300 dark:border-slate-700 dark:bg-slate-950 dark:hover:border-slate-600'
                      }`}
                    >
                      <div className="flex items-center justify-between gap-1.5">
                        <span className="text-xs font-semibold text-slate-900 dark:text-slate-100">{opt.name}</span>
                        <span className="font-mono text-[10px] text-slate-500 dark:text-slate-400">{opt.tag}</span>
                      </div>
                      <p className="mt-1 text-[11px] text-slate-500 dark:text-slate-400">{opt.desc}</p>
                    </button>
                  );
                })}
              </div>

              <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
                <label className="space-y-1.5">
                  <span className="text-xs font-medium text-slate-700 dark:text-slate-300">企业 ID (corpid)</span>
                  <input
                    value={form.wecom_corpid}
                    onChange={(e) => setForm({ ...form, wecom_corpid: e.target.value })}
                    placeholder="ww..."
                    className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 font-mono text-xs dark:border-slate-700 dark:bg-slate-950"
                  />
                </label>
                <label className="space-y-1.5">
                  <span className="text-xs font-medium text-slate-700 dark:text-slate-300">AgentId</span>
                  <input
                    value={form.wecom_agentid}
                    onChange={(e) => setForm({ ...form, wecom_agentid: e.target.value })}
                    className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 font-mono text-xs dark:border-slate-700 dark:bg-slate-950"
                  />
                </label>
                <label className="space-y-1.5">
                  <span className="text-xs font-medium text-slate-700 dark:text-slate-300">接收人 touser</span>
                  <input
                    value={form.wecom_touser}
                    onChange={(e) => setForm({ ...form, wecom_touser: e.target.value })}
                    className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 font-mono text-xs dark:border-slate-700 dark:bg-slate-950"
                  />
                </label>
                <label className="space-y-1.5">
                  <span className="text-xs font-medium text-slate-700 dark:text-slate-300">
                    Secret（{cfg.has_wecom_secret ? '已配置' : '未配置'}）
                  </span>
                  <input
                    type="password"
                    value={wecomSecret}
                    onChange={(e) => setWecomSecret(e.target.value)}
                    placeholder="只写不回显"
                    className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 font-mono text-xs dark:border-slate-700 dark:bg-slate-950"
                  />
                </label>
              </div>

              <label className="block space-y-1.5">
                <span className="text-xs font-medium text-slate-700 dark:text-slate-300">
                  企微接口代理地址（国内直连保持默认）
                </span>
                <input
                  value={form.wecom_proxy || ''}
                  onChange={(e) => setForm({ ...form, wecom_proxy: e.target.value })}
                  placeholder="https://qyapi.weixin.qq.com"
                  className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 font-mono text-xs dark:border-slate-700 dark:bg-slate-950"
                />
              </label>
            </div>
          </SettingsSection>
        </div>
      )}

      {tab === 'diag' && (
        <div className="space-y-3">
          <SettingsSection
            title="功能性媒体库自检（115 信息库 ↔ 本地媒体库 + AI 辅助纠错）"
            icon={<Sparkles className="h-4 w-4 text-sky-600 dark:text-sky-400" />}
            summary={`全量分批 + 增量指纹 · 模型档位 ${
              cfg.llm_profile_mode === 'small'
                ? '小模型'
                : cfg.llm_profile_mode === 'large'
                  ? '大模型'
                  : '自动'
            } · 按需联网${cfg.llm_web_search_enable !== false ? '开' : '关'}`}
            open={Boolean(openSections.diag_functional)}
            onToggle={() => toggleSection('diag_functional')}
          >
            <FunctionalAuditPanel
              cfg={cfg}
              onToast={onToast}
              onNavigateAiSettings={() => setTab('ai')}
            />
          </SettingsSection>

          <SettingsSection
            title="环境与外部服务连通性诊断"
            icon={<Activity className="h-4 w-4 text-slate-500" />}
            summary={
              diagItems
                ? `最近探测 ${diagItems.length} 项 · 异常 ${
                    diagItems.filter((x) => x.status === 'error').length
                  } 项`
                : '探测 115、阿里云盘、TMDB、PanSou、Emby、STRM 与企微连通性'
            }
            open={Boolean(openSections.diag_env)}
            onToggle={() => toggleSection('diag_env')}
            headerRight={
              <button
                type="button"
                disabled={runningDiag}
                onClick={handleRunDiagnostics}
                className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50 whitespace-nowrap dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800"
              >
                <RefreshCw className={`h-3.5 w-3.5 ${runningDiag ? 'animate-spin' : ''}`} />
                {runningDiag ? '探测中…' : '立即体检'}
              </button>
            }
          >
            {diagItems ? (
              <div className="divide-y divide-slate-200 rounded-lg border border-slate-200 bg-white dark:divide-slate-800 dark:border-slate-800 dark:bg-slate-950/40">
                {diagItems.map((it) => {
                  const badge =
                    it.status === 'ok'
                      ? 'text-emerald-600 dark:text-emerald-400'
                      : it.status === 'error'
                        ? 'text-rose-600 dark:text-rose-400'
                        : it.status === 'warn'
                          ? 'text-amber-600 dark:text-amber-400'
                          : 'text-slate-400 dark:text-slate-500';
                  const label =
                    it.status === 'ok'
                      ? '正常'
                      : it.status === 'error'
                        ? '异常'
                        : it.status === 'warn'
                          ? '提示'
                          : '未配置';
                  return (
                    <div
                      key={it.key}
                      className="flex flex-col gap-1 px-3.5 py-2.5 text-xs sm:flex-row sm:items-center sm:justify-between"
                    >
                      <div className="flex items-center gap-2">
                        <span className={`font-semibold ${badge}`}>[{label}]</span>
                        <span className="font-medium text-slate-800 dark:text-slate-200">{it.label}</span>
                      </div>
                      <div className="flex min-w-0 items-center gap-2 text-slate-600 dark:text-slate-400">
                        <span className="min-w-0 break-all sm:truncate sm:max-w-md">{it.detail}</span>
                        {it.latencyMs !== undefined && (
                          <span className="font-mono text-[11px] tabular-nums text-slate-400 shrink-0">
                            {it.latencyMs}ms
                          </span>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            ) : (
              <p className="text-xs text-slate-500 dark:text-slate-400">
                点击右上角「立即体检」一键验证 115 网盘会话、阿里云盘秒传、TMDB 代理、PanSou、Emby、本地 STRM 目录与企业微信状态。
              </p>
            )}
          </SettingsSection>
        </div>
      )}

      {tab === 'ext' && (
        <div className="space-y-3">
          <SettingsSection
            title="对外集成 API Token 与权限"
            icon={<KeyRound className="h-4 w-4 text-slate-500" />}
            summary={`${cfg.ext_token_count} 个 Token · 面板密码${cfg.web_auth_enabled ? '已启用' : '未启用'}`}
            open={Boolean(openSections.ext_tokens)}
            onToggle={() => toggleSection('ext_tokens')}
          >
            <div className="space-y-4">
              <p className="text-xs text-slate-500 dark:text-slate-400">
                <code className="font-mono">ro_</code> 前缀仅只读，<code className="font-mono">cs_</code> 为读写；未配置 Token 时对外接口默认关闭。
              </p>

              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  disabled={tokenBusy}
                  onClick={() => handleGenerateToken(false)}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-slate-900 px-3 py-1.5 text-xs font-medium text-white hover:bg-slate-800 disabled:opacity-50 dark:bg-sky-600 dark:hover:bg-sky-500"
                >
                  <Plus className="h-3.5 w-3.5" />
                  生成读写 Token (cs_)
                </button>
                <button
                  type="button"
                  disabled={tokenBusy}
                  onClick={() => handleGenerateToken(true)}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700"
                >
                  <Plus className="h-3.5 w-3.5" />
                  生成只读 Token (ro_)
                </button>
                {cfg.ext_token_count > 0 && (
                  <button
                    type="button"
                    disabled={tokenBusy}
                    onClick={handleClearTokens}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-rose-200 bg-rose-50 px-3 py-1.5 text-xs font-medium text-rose-700 hover:bg-rose-100 disabled:opacity-50 dark:border-rose-900/60 dark:bg-rose-950/40 dark:text-rose-300 dark:hover:bg-rose-950"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                    清空全部 Token
                  </button>
                )}
              </div>

              {generatedToken && (
                <div className="flex flex-col gap-2 rounded-lg border border-emerald-200 bg-emerald-50/80 p-3 text-xs text-emerald-900 sm:flex-row sm:items-center sm:justify-between dark:border-emerald-900/60 dark:bg-emerald-950/40 dark:text-emerald-200">
                  <div className="min-w-0 space-y-1">
                    <div className="font-semibold">
                      新{generatedToken.perm === 'ro' ? '只读' : '读写'} Token（仅此次显示）：
                    </div>
                    <div className="font-mono text-xs break-all select-all">{generatedToken.token}</div>
                  </div>
                  <button
                    type="button"
                    onClick={() => handleCopyToken(generatedToken.token)}
                    className="inline-flex items-center gap-1 rounded-lg border border-emerald-300 bg-white px-3 py-1.5 text-xs font-medium text-emerald-800 hover:bg-emerald-50 whitespace-nowrap shrink-0 dark:border-emerald-800 dark:bg-slate-900 dark:text-emerald-300"
                  >
                    <Copy className="h-3.5 w-3.5" />
                    复制
                  </button>
                </div>
              )}

              <label className="block space-y-1.5">
                <span className="text-xs font-medium text-slate-700 dark:text-slate-300">
                  手动覆盖 Token 列表（逗号分隔，留空不变）
                </span>
                <input
                  type="password"
                  value={extTokens}
                  onChange={(e) => setExtTokens(e.target.value)}
                  placeholder="ro_readonly_key,cs_readwrite_key"
                  className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 font-mono text-xs dark:border-slate-700 dark:bg-slate-950"
                />
              </label>
            </div>
          </SettingsSection>

          <SettingsSection
            title="调用示例与面板密码保护"
            icon={<Lock className="h-4 w-4 text-slate-500" />}
            summary="/api/ext/instant · /api/ext/transfer"
            open={Boolean(openSections.ext_examples)}
            onToggle={() => toggleSection('ext_examples')}
          >
            <div className="space-y-4">
              <div className="space-y-3 rounded-lg bg-slate-50 p-3.5 font-mono text-xs text-slate-700 dark:bg-slate-950 dark:text-slate-300">
                <div>
                  <div className="text-slate-500"># 即时点播入库</div>
                  <div className="mt-1 break-all">
                    curl -X POST -H &quot;X-CloudSub-Token: &lt;TOKEN&gt;&quot; -H &quot;Content-Type: application/json&quot; -d
                    &#39;&#123;&quot;query&quot;:&quot;流浪地球2&quot;,&quot;auto_subscribe&quot;:true&#125;&#39; /api/ext/instant
                  </div>
                </div>
                <div>
                  <div className="text-slate-500"># 外部链接转存归档</div>
                  <div className="mt-1 break-all">
                    curl -X POST -H &quot;X-CloudSub-Token: &lt;TOKEN&gt;&quot; -H &quot;Content-Type: application/json&quot; -d
                    &#39;&#123;&quot;url&quot;:&quot;https://115cdn.com/s/xxxx&quot;,&quot;sub_id&quot;:1&#125;&#39; /api/ext/transfer
                  </div>
                </div>
              </div>
              <p className="text-xs text-slate-500 dark:text-slate-400">
                Web 面板密码（当前{cfg.web_auth_enabled ? '已启用' : '未启用'}）：在 <code className="font-mono">.env</code> 中设置{' '}
                <code className="font-mono">CLOUDSUB_WEB_PASSWORD</code> 并重启即可开启，不影响 Emby 302 与 Token 接口。
              </p>
            </div>
          </SettingsSection>
        </div>
      )}

      {/* Directory Tree Picker Modal */}
      {dirPicker.open && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/60 p-4 backdrop-blur-xs"
          onClick={() => setDirPicker((p) => ({ ...p, open: false }))}
        >
          <div
            className="w-full max-w-lg overflow-hidden rounded-xl border border-slate-200 bg-white shadow-xl dark:border-slate-800 dark:bg-slate-900"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between border-b border-slate-200 px-5 py-4 dark:border-slate-800">
              <h3 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                {dirPicker.title}
              </h3>
              <button
                type="button"
                onClick={() => setDirPicker((p) => ({ ...p, open: false }))}
                className="rounded-md p-1 text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="border-b border-slate-200 bg-slate-50 px-5 py-2.5 text-xs dark:border-slate-800 dark:bg-slate-950">
              <div className="flex flex-wrap items-center gap-1">
                {dirPicker.stack.map((node, i) => (
                  <span key={node.cid} className="inline-flex items-center gap-1">
                    {i > 0 && <ChevronRight className="h-3 w-3 text-slate-400" />}
                    <button
                      type="button"
                      onClick={() => navigateDir(node.cid, node.name)}
                      className="font-medium text-sky-600 hover:underline dark:text-sky-400"
                    >
                      {node.name}
                    </button>
                  </span>
                ))}
              </div>
            </div>

            <div className="max-h-72 divide-y divide-slate-200 overflow-y-auto dark:divide-slate-800">
              {dirPicker.dirs.length === 0 ? (
                <div className="px-5 py-10 text-center text-xs text-slate-500">
                  当前目录下无子文件夹，可直接点击下方「选定此目录」
                </div>
              ) : (
                dirPicker.dirs.map((d) => (
                  <button
                    key={d.cid}
                    type="button"
                    onClick={() => navigateDir(d.cid, d.name)}
                    className="flex w-full items-center justify-between px-5 py-3 text-left text-sm transition-colors hover:bg-slate-50 dark:hover:bg-slate-800/60"
                  >
                    <span className="flex items-center gap-2.5 text-slate-800 dark:text-slate-200">
                      <Folder className="h-4 w-4 text-sky-600 dark:text-sky-400" />
                      {d.name}
                    </span>
                    <span className="font-mono text-xs tabular-nums text-slate-400">
                      {d.count} 项
                    </span>
                  </button>
                ))
              )}
            </div>

            <div className="flex items-center justify-between border-t border-slate-200 px-5 py-3.5 dark:border-slate-800">
              <span className="font-mono text-[11px] text-slate-500">
                CID: {dirPicker.stack[dirPicker.stack.length - 1]?.cid}
              </span>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => setDirPicker((p) => ({ ...p, open: false }))}
                  className="rounded-lg border border-slate-200 px-3 py-1.5 text-xs font-medium text-slate-600 hover:bg-slate-50 dark:border-slate-700 dark:text-slate-300 dark:hover:bg-slate-800"
                >
                  取消
                </button>
                <button
                  type="button"
                  onClick={confirmDirPick}
                  className="rounded-lg bg-slate-900 px-4 py-1.5 text-xs font-medium text-white hover:bg-slate-800 dark:bg-sky-600 dark:hover:bg-sky-500"
                >
                  选定此目录
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
