import { useEffect, useRef, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  ArrowUpRight,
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
import { apiRequest, formatRelative } from '../lib/api';
import type {
  CloudDirItem,
  CloudEnrichJobState,
  CloudLibraryViewSummary,
  CloudScanExtraRoot,
  CloudScanReport,
  DiagnosticCheckItem,
  EmbyServerMode,
  JobStatusItem,
  MediaCategory,
  SafeConfig,
  StandaloneSessionInfo,
} from '../types/cloudsub';
import { CloudQrLoginPanel } from './CloudQrLoginPanel';

interface SettingsViewProps {
  cfg: SafeConfig;
  initialTab?: SettingsTab;
  onOpenInstant?: () => void;
  onRefresh: () => Promise<void>;
  onToast: (msg: string, tone?: 'info' | 'error') => void;
}

type SettingsTab = 'cloud' | 'match' | 'replace' | 'emby' | 'jobs' | 'ai' | 'ext';

export function SettingsView({ cfg, initialTab, onOpenInstant, onRefresh, onToast }: SettingsViewProps) {
  const [tab, setTab] = useState<SettingsTab>(initialTab || 'cloud');
  const [form, setForm] = useState<SafeConfig>(cfg);
  const [saving, setSaving] = useState(false);

  // Write-only secret inputs (never pre-filled from server)
  const [tmdbKey, setTmdbKey] = useState('');
  const [embyKey, setEmbyKey] = useState('');
  const [embyStandalonePassword, setEmbyStandalonePassword] = useState('');
  const [llmKey, setLlmKey] = useState('');
  const [wecomSecret, setWecomSecret] = useState('');
  const [extTokens, setExtTokens] = useState('');
  const [confirmClearDemo, setConfirmClearDemo] = useState(false);
  const [clearingDemo, setClearingDemo] = useState(false);

  // words_replace state
  const [wrText, setWrText] = useState('');
  const [wrBuiltinCount, setWrBuiltinCount] = useState(0);

  // jobs state
  const [jobs, setJobs] = useState<JobStatusItem[]>([]);
  const [runningJob, setRunningJob] = useState<string | null>(null);
  const [testingEmby, setTestingEmby] = useState(false);
  const [testingTmdb, setTestingTmdb] = useState(false);
  const [syncingStrm, setSyncingStrm] = useState(false);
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

  useEffect(() => {
    if (tab === 'replace') {
      apiRequest<{ text: string; builtin: Array<[string, string]> }>('/api/words_replace')
        .then((res) => {
          setWrText(res.text || '');
          setWrBuiltinCount((res.builtin || []).length);
        })
        .catch(() => {});
    }
    if (tab === 'jobs') {
      apiRequest<{ items: JobStatusItem[] }>('/api/jobs')
        .then((res) => setJobs(res.items || []))
        .catch(() => {});
    }
    if (tab === 'emby') {
      void fetchStandaloneStatus();
      apiRequest<{ items: StandaloneSessionInfo[] }>('/api/emby/standalone/sessions')
        .then((res) => setStandaloneSessions(res.items || []))
        .catch(() => {});
    }
  }, [tab]);

  useEffect(() => {
    if (tab !== 'emby' || !standaloneSummary?.enrichJob?.running) return;
    const timer = window.setInterval(() => {
      void fetchStandaloneStatus();
    }, 2000);
    return () => window.clearInterval(timer);
  }, [tab, standaloneSummary?.enrichJob?.running]);

  const handleSaveSettings = async () => {
    setSaving(true);
    try {
      await apiRequest('/api/settings', {
        method: 'POST',
        body: JSON.stringify({
          ...form,
          tmdb_api_key: tmdbKey || undefined,
          emby_api_key: embyKey || undefined,
          emby_standalone_password: embyStandalonePassword || undefined,
          llm_api_key: llmKey || undefined,
          wecom_secret: wecomSecret || undefined,
          ext_tokens: extTokens || undefined,
        }),
      });
      setTmdbKey('');
      setEmbyKey('');
      setEmbyStandalonePassword('');
      setLlmKey('');
      setWecomSecret('');
      setExtTokens('');
      onToast('系统设置已持久化写入本地数据库并立即生效');
      await onRefresh();
    } catch (err) {
      onToast((err as Error).message, 'error');
    } finally {
      setSaving(false);
    }
  };

  const handleScan115CloudLibrary = async () => {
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
      }>('/api/emby/standalone/scan-115', { method: 'POST', body: '{}' });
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

  const handleSyncStrm = async () => {
    setSyncingStrm(true);
    try {
      const res = await apiRequest<{ msg: string }>('/api/strm/sync', {
        method: 'POST',
        body: '{}',
      });
      onToast(res.msg);
      await onRefresh();
    } catch (err) {
      onToast((err as Error).message, 'error');
    } finally {
      setSyncingStrm(false);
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
    try {
      await navigator.clipboard.writeText(tk);
      onToast('已复制 Token 到剪贴板');
    } catch {
      onToast('复制失败，请手动选中复制', 'error');
    }
  };

  const tabs: Array<{ id: SettingsTab; label: string }> = [
    { id: 'cloud', label: '网盘与分类路径' },
    { id: 'match', label: '匹配与清洗' },
    { id: 'replace', label: '标题纠偏表' },
    { id: 'emby', label: 'Emby 与 STRM 加速' },
    { id: 'jobs', label: '定时巡检' },
    { id: 'ai', label: 'AI 与企微' },
    { id: 'ext', label: '对外 API' },
  ];

  return (
    <div className="min-w-0 space-y-6">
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

        {tab !== 'replace' && tab !== 'jobs' && (
          <button
            type="button"
            disabled={saving}
            onClick={handleSaveSettings}
            className="inline-flex items-center justify-center gap-1.5 rounded-lg bg-slate-900 px-4 py-2 text-xs font-medium text-white transition-colors hover:bg-slate-800 disabled:opacity-50 whitespace-nowrap shrink-0 dark:bg-sky-600 dark:hover:bg-sky-500"
          >
            <Save className="h-3.5 w-3.5" />
            {saving ? '保存中…' : '保存全部设置'}
          </button>
        )}
      </div>

      <div className="min-w-0 overflow-hidden rounded-xl border border-slate-200 bg-white p-4 sm:p-6 dark:border-slate-800 dark:bg-slate-900">
        {tab === 'cloud' && (
          <div className="space-y-6">
            <CloudQrLoginPanel cfg={cfg} onRefresh={onRefresh} onToast={onToast} />

            <div className="border-t border-slate-200 pt-6 dark:border-slate-800">
              <h3 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                115 媒体库直连归档路径
              </h3>
              <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
                转存改名后直接落盘至「115 最终媒体库根目录 / 一级大类 / 二级分区 / 剧目目录 / Season XX」。
              </p>
              <div className="mt-4 space-y-3">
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
            </div>

            <div className="border-t border-slate-200 pt-6 dark:border-slate-800">
              <h3 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                四大自动分类目录映射（电影 / 剧集 / 动漫 / 纪录片）
              </h3>
              <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
                自动依据 TMDB 流派与产地建二级分区（如华语电影、国产剧、国产动画、日本动漫、海外纪录片）。
              </p>
              <div className="mt-4 grid gap-4 sm:grid-cols-4">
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
            </div>

            <div className="grid gap-4 border-t border-slate-200 pt-6 sm:grid-cols-3 dark:border-slate-800">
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

            <div className="grid gap-4 border-t border-slate-200 pt-6 sm:grid-cols-3 dark:border-slate-800">
              <label className="space-y-1.5">
                <span className="text-xs font-medium text-slate-700 dark:text-slate-300">115 每日自动签到</span>
                <select
                  value={form.checkin_115_enable ? 'true' : 'false'}
                  onChange={(e) => setForm({ ...form, checkin_115_enable: e.target.value === 'true' })}
                  className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs text-slate-900 dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100"
                >
                  <option value="true">开启（后台每日定时自动打卡）</option>
                  <option value="false">关闭（仅手动点击签到）</option>
                </select>
              </label>
              <label className="space-y-1.5">
                <span className="text-xs font-medium text-slate-700 dark:text-slate-300">每日签到时间（北京时间）</span>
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
                    ? `最近成功日期：${cfg.checkin_115_last_date}`
                    : '使用非网页端通道登录后每日自动领取 115 积分'}
                </span>
              </div>
            </div>

            {/* Real Upstream Services (TMDB / PanSou) & Local SQLite Persistence */}
            <div className="border-t border-slate-200 pt-6 dark:border-slate-800">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div className="min-w-0 flex-1">
                  <h3 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                    上游数据源（TMDB / PanSou）与本地持久化
                  </h3>
                  <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
                    配置后立即启用实时 TMDB 片库检索、虚拟片库缓存与 PanSou 实时搜源；TMDB 专用代理仅作用于 TMDB 接口与海报图床，不影响 115、阿里云盘与 Emby。
                  </p>
                </div>
                <button
                  type="button"
                  disabled={testingTmdb}
                  onClick={() => void handleTestTmdb()}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-100 disabled:opacity-50 whitespace-nowrap shrink-0 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800"
                >
                  <Globe className={`h-3.5 w-3.5 ${testingTmdb ? 'animate-spin' : ''}`} />
                  {testingTmdb ? '探测 TMDB…' : '测试 TMDB 连通'}
                </button>
              </div>
              <div className="mt-4 grid gap-4 sm:grid-cols-3">
                <label className="space-y-1.5">
                  <span className="text-xs font-medium text-slate-700 dark:text-slate-300">
                    TMDB API Key（{cfg.has_tmdb_key ? '服务端已配置，留空不变' : '未配置'}）
                  </span>
                  <input
                    type="password"
                    value={tmdbKey}
                    onChange={(e) => setTmdbKey(e.target.value)}
                    placeholder="支持 v3 Key 或 v4 Bearer Token"
                    className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 font-mono text-xs dark:border-slate-700 dark:bg-slate-950"
                  />
                </label>
                <label className="space-y-1.5">
                  <span className="text-xs font-medium text-slate-700 dark:text-slate-300">TMDB 接口基址（支持反代）</span>
                  <input
                    value={form.tmdb_base || ''}
                    onChange={(e) => setForm({ ...form, tmdb_base: e.target.value })}
                    placeholder="https://api.themoviedb.org/3"
                    className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 font-mono text-xs dark:border-slate-700 dark:bg-slate-950"
                  />
                </label>
                <label className="space-y-1.5">
                  <span className="text-xs font-medium text-slate-700 dark:text-slate-300">PanSou 搜源服务地址</span>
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
                    TMDB 专用代理（可选 · 仅用于 TMDB）
                  </span>
                  <input
                    value={form.tmdb_proxy || ''}
                    onChange={(e) => setForm({ ...form, tmdb_proxy: e.target.value })}
                    placeholder="http://192.168.1.2:7890（留空则直连）"
                    className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 font-mono text-xs dark:border-slate-700 dark:bg-slate-950"
                  />
                </label>
                <label className="space-y-1.5">
                  <span className="text-xs font-medium text-slate-700 dark:text-slate-300">
                    TMDB 海报图床基址（支持自建反代）
                  </span>
                  <input
                    value={form.tmdb_image_base || ''}
                    onChange={(e) => setForm({ ...form, tmdb_image_base: e.target.value })}
                    placeholder="https://image.tmdb.org"
                    className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 font-mono text-xs dark:border-slate-700 dark:bg-slate-950"
                  />
                </label>
              </div>

              <div className="mt-4 flex flex-col gap-3 rounded-lg border border-slate-200 bg-slate-50 px-3.5 py-3 sm:flex-row sm:items-center sm:justify-between sm:px-4 dark:border-slate-800 dark:bg-slate-950">
                <div className="flex min-w-0 items-start gap-2.5 text-xs text-slate-600 sm:items-center dark:text-slate-400">
                  <Database className="mt-0.5 h-4 w-4 shrink-0 text-sky-600 sm:mt-0 dark:text-sky-400" />
                  <span className="min-w-0 break-all">
                    SQLite 持久化路径：
                    <code className="ml-1 font-mono break-all text-slate-800 dark:text-slate-200">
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
                        {clearingDemo ? '清空中…' : '确认清空（保留配置与凭据）'}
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

              {/* One-Click Environment Diagnostics */}
              <div className="mt-5 rounded-xl border border-slate-200 bg-slate-50/60 p-4 dark:border-slate-800 dark:bg-slate-950/60">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <h4 className="flex items-center gap-1.5 text-xs font-semibold text-slate-900 dark:text-slate-100">
                      <Activity className="h-3.5 w-3.5 text-sky-600 dark:text-sky-400" />
                      一键环境体检（连通性与凭据自检）
                    </h4>
                    <p className="mt-0.5 text-[11px] text-slate-500 dark:text-slate-400">
                      并行探测 115、阿里云盘、TMDB、PanSou、Emby、STRM 目录与企业微信配置状态。
                    </p>
                  </div>
                  <button
                    type="button"
                    disabled={runningDiag}
                    onClick={handleRunDiagnostics}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-100 disabled:opacity-50 whitespace-nowrap dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800"
                  >
                    <RefreshCw className={`h-3.5 w-3.5 ${runningDiag ? 'animate-spin' : ''}`} />
                    {runningDiag ? '体检探测中…' : '立即体检'}
                  </button>
                </div>

                {diagItems && (
                  <div className="mt-3 divide-y divide-slate-200 rounded-lg border border-slate-200 bg-white dark:divide-slate-800 dark:border-slate-800 dark:bg-slate-900">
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
                          <div className="flex items-center gap-2.5">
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
          </div>
        )}

        {tab === 'match' && (
          <div className="space-y-5">
            <div className="grid gap-4 sm:grid-cols-3">
              <label className="space-y-1.5">
                <span className="text-xs font-medium text-slate-700 dark:text-slate-300">订阅轮询间隔（分钟）</span>
                <input
                  type="number"
                  value={form.poll_interval_min}
                  onChange={(e) => setForm({ ...form, poll_interval_min: Number(e.target.value) })}
                  className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 font-mono text-xs tabular-nums dark:border-slate-700 dark:bg-slate-950"
                />
              </label>
              <label className="space-y-1.5">
                <span className="text-xs font-medium text-slate-700 dark:text-slate-300">最低自动匹配阈值 (0.50-0.95)</span>
                <input
                  type="number"
                  step="0.02"
                  value={form.min_score}
                  onChange={(e) => setForm({ ...form, min_score: Number(e.target.value) })}
                  className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 font-mono text-xs tabular-nums dark:border-slate-700 dark:bg-slate-950"
                />
              </label>
              <label className="space-y-1.5">
                <span className="text-xs font-medium text-slate-700 dark:text-slate-300">已完成订阅策略</span>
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
            </div>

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

            <div className="border-t border-slate-200 pt-5 dark:border-slate-800">
              <label className="block max-w-md space-y-1.5">
                <span className="text-xs font-medium text-slate-700 dark:text-slate-300">
                  洗版自动清理低画质旧版（同季同集去重）
                </span>
                <select
                  value={form.upgrade_delete_old ? 'true' : 'false'}
                  onChange={(e) => setForm({ ...form, upgrade_delete_old: e.target.value === 'true' })}
                  className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs dark:border-slate-700 dark:bg-slate-950"
                >
                  <option value="false">关闭（保留旧画质与新画质并存）</option>
                  <option value="true">开启（归档高画质后将同集旧版移入 115 回收站）</option>
                </select>
                <span className="block text-[11px] text-slate-500 dark:text-slate-400">
                  开启后，同一目录出现相同集号（如 S01E05 的 1080P 与 4K REMUX）时自动保留高规格版本，低画质旧文件移入 115 回收站可找回。
                </span>
              </label>
            </div>
          </div>
        )}

        {tab === 'replace' && (
          <div className="space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <h3 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                  标题纠偏表（data/words_replace.txt）
                </h3>
                <p className="mt-0.5 text-xs text-slate-500 dark:text-slate-400">
                  已加载内置规则 <span className="font-mono tabular-nums">{wrBuiltinCount}</span> 条。自定义规则格式为{' '}
                  <code className="font-mono">正则 =&gt; 替换结果</code>，保存后立即生效。
                </p>
              </div>
              <button
                type="button"
                onClick={handleSaveWordsReplace}
                className="inline-flex items-center gap-1.5 rounded-lg bg-slate-900 px-4 py-2 text-xs font-medium text-white hover:bg-slate-800 whitespace-nowrap dark:bg-sky-600 dark:hover:bg-sky-500"
              >
                <Save className="h-3.5 w-3.5" />
                保存纠偏表
              </button>
            </div>
            <textarea
              rows={10}
              value={wrText}
              onChange={(e) => setWrText(e.target.value)}
              className="w-full rounded-lg border border-slate-200 bg-slate-50 p-3.5 font-mono text-xs leading-relaxed text-slate-900 focus:border-sky-500 focus:outline-none dark:border-slate-800 dark:bg-slate-950 dark:text-slate-100"
            />
          </div>
        )}

        {tab === 'emby' && (() => {
          const isPureStandalone = form.emby_server_mode === 'pure_standalone';
          const enrichJob = standaloneSummary?.enrichJob;
          const scanReport = standaloneSummary?.scanReport;
          const dynamicViews = standaloneSummary?.dynamicViews || [];
          const extraRoots = form.cloud_scan_extra_roots || [];
          return (
          <div className="space-y-6">
            {/* Dual-Mode Selector Header */}
            <div className="space-y-3">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div className="min-w-0 flex-1">
                  <h3 className="flex items-center gap-1.5 text-sm font-semibold text-slate-900 dark:text-slate-100">
                    <Globe className="h-4 w-4 text-emerald-600 dark:text-emerald-400" />
                    运行模式与 Emby 协议服务
                  </h3>
                  <p className="mt-0.5 text-xs leading-relaxed text-slate-500 dark:text-slate-400">
                    {isPureStandalone
                      ? '纯独立模式彻底免真 Emby、免本地 .strm：直接扫描 115 媒体库并按二级子分区虚拟为独立 Emby 媒体库，供 Infuse / VidHub / SenPlayer / Yamby / Hills 302 直连原画播放，同时支持网页端直播。'
                      : '外部 Emby 反代模式在独立端口完整反代你的现有 Emby 服务，支持 .strm 同步、真实 UA 透传 302 直连 115 原画 CDN 与即搜即看虚拟片库。'}
                  </p>
                </div>
                {cfg.emby_proxy_status && (
                  <div className="flex items-center gap-1.5 font-mono text-[11px] font-medium tabular-nums text-slate-600 dark:text-slate-300">
                    <span
                      className={`h-2 w-2 rounded-full ${
                        cfg.emby_proxy_status.listening
                          ? 'bg-emerald-500'
                          : cfg.emby_proxy_status.lastError
                            ? 'bg-rose-500'
                            : 'bg-slate-400'
                      }`}
                    />
                    {cfg.emby_proxy_status.listening
                      ? `${cfg.emby_proxy_status.mode === 'pure_standalone' ? '纯独立 Emby' : 'Emby 302 反代'} :${cfg.emby_proxy_status.port}`
                      : cfg.emby_proxy_status.lastError
                        ? '启动异常'
                        : '服务未开启'}
                  </div>
                )}
              </div>

              <div className="grid gap-3 sm:grid-cols-2">
                {(
                  [
                    {
                      mode: 'proxy' as EmbyServerMode,
                      title: '外部 Emby 反代模式',
                      desc: '对接已有 Emby 服务器 · 本地 STRM 同步 + 302 原画加速 + 虚拟榜单注入',
                    },
                    {
                      mode: 'pure_standalone' as EmbyServerMode,
                      title: '纯独立模式（兼容三方 Emby 客户端）',
                      desc: '免部署真 Emby · 免 .strm · 按 115 二级子分区虚拟独立媒体库并后台全量补刮',
                    },
                  ] as const
                ).map((opt) => {
                  const active = (form.emby_server_mode || 'proxy') === opt.mode;
                  return (
                    <button
                      key={opt.mode}
                      type="button"
                      onClick={() => setForm({ ...form, emby_server_mode: opt.mode })}
                      className={`flex flex-col items-start gap-1 rounded-xl border px-4 py-3 text-left transition-colors ${
                        active
                          ? 'border-sky-500 bg-sky-50/60 dark:border-sky-500 dark:bg-sky-950/30'
                          : 'border-slate-200 bg-white hover:border-slate-300 dark:border-slate-800 dark:bg-slate-950/50 dark:hover:border-slate-700'
                      }`}
                    >
                      <span
                        className={`text-xs font-semibold ${
                          active
                            ? 'text-sky-900 dark:text-sky-200'
                            : 'text-slate-900 dark:text-slate-100'
                        }`}
                      >
                        {opt.title}
                      </span>
                      <span className="text-[11px] leading-relaxed text-slate-500 dark:text-slate-400">
                        {opt.desc}
                      </span>
                    </button>
                  );
                })}
              </div>

              <div className="grid gap-4 sm:grid-cols-2">
                <label className="space-y-1.5">
                  <span className="text-xs font-medium text-slate-700 dark:text-slate-300">启用 Emby 协议端口</span>
                  <select
                    value={form.emby_proxy_enable ? 'true' : 'false'}
                    onChange={(e) => setForm({ ...form, emby_proxy_enable: e.target.value === 'true' })}
                    className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs dark:border-slate-700 dark:bg-slate-950"
                  >
                    <option value="true">开启（保存后立即监听，无需重启）</option>
                    <option value="false">关闭</option>
                  </select>
                </label>

                <label className="space-y-1.5">
                  <span className="text-xs font-medium text-slate-700 dark:text-slate-300">服务监听端口</span>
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
            </div>

            {!isPureStandalone ? (
              <div className="space-y-4 border-t border-slate-200 pt-5 dark:border-slate-800">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div>
                    <h3 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                      外部 Emby 媒体库直读与自动刷新联动
                    </h3>
                    <p className="mt-0.5 text-xs text-slate-500 dark:text-slate-400">
                      直接读取外部 Emby 现有库存作为查重和补集事实源，归档完成后自动触发 Emby 增量扫描并写入入库记录。
                    </p>
                  </div>
                  <button
                    type="button"
                    disabled={testingEmby}
                    onClick={handleTestEmbyRead}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3.5 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50 whitespace-nowrap shrink-0 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700"
                  >
                    <RefreshCw className={`h-3.5 w-3.5 ${testingEmby ? 'animate-spin' : ''}`} />
                    测试读取并刷新 Emby 库
                  </button>
                </div>

                <div className="grid gap-4 sm:grid-cols-3">
                  <label className="space-y-1.5">
                    <span className="text-xs font-medium text-slate-700 dark:text-slate-300">Emby 库查重拦截</span>
                    <select
                      value={form.lib_check ? 'true' : 'false'}
                      onChange={(e) => setForm({ ...form, lib_check: e.target.value === 'true' })}
                      className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs dark:border-slate-700 dark:bg-slate-950"
                    >
                      <option value="true">开启（按分集查漏补缺）</option>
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
                      <option value="true">开启（库中缺失则自动回补）</option>
                      <option value="false">关闭（仅信转存历史）</option>
                    </select>
                  </label>
                  <label className="space-y-1.5">
                    <span className="text-xs font-medium text-slate-700 dark:text-slate-300">归档后自动通知 Emby 刷新</span>
                    <select
                      value={form.emby_auto_refresh ? 'true' : 'false'}
                      onChange={(e) => setForm({ ...form, emby_auto_refresh: e.target.value === 'true' })}
                      className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs dark:border-slate-700 dark:bg-slate-950"
                    >
                      <option value="true">开启（归档完毕立刻扫库并记入库）</option>
                      <option value="false">关闭（等待 Emby 定时扫描）</option>
                    </select>
                  </label>
                </div>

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
                      Emby API Key（{cfg.has_emby_key ? '服务端已配置，留空保持不变' : '未配置'}）
                    </span>
                    <input
                      type="password"
                      value={embyKey}
                      onChange={(e) => setEmbyKey(e.target.value)}
                      placeholder="输入新的 Emby API Key 以更新"
                      className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 font-mono text-xs dark:border-slate-700 dark:bg-slate-950"
                    />
                  </label>
                </div>
              </div>
            ) : (
              <div className="space-y-5 border-t border-slate-200 pt-5 dark:border-slate-800">
                {/* Account & Server Identity */}
                <div className="grid gap-4 sm:grid-cols-3">
                  <label className="space-y-1.5">
                    <span className="text-xs font-medium text-slate-700 dark:text-slate-300">Emby 服务器显示名称</span>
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
                    <span className="text-xs font-medium text-slate-700 dark:text-slate-300">客户端登录用户名</span>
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
                      客户端登录密码（
                      {cfg.has_emby_standalone_password ? '已设置，留空不变' : '未设置，必填后才可登录'}）
                    </span>
                    <input
                      type="password"
                      value={embyStandalonePassword}
                      onChange={(e) => setEmbyStandalonePassword(e.target.value)}
                      placeholder={
                        cfg.has_emby_standalone_password
                          ? '留空保持现有密码，输入新密码则覆盖'
                          : '请设置 4 位以上客户端登录密码'
                      }
                      className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 font-mono text-xs dark:border-slate-700 dark:bg-slate-950"
                    />
                  </label>
                </div>

                {/* Multi-115 Scan Roots Configuration */}
                <div className="space-y-2.5 border-t border-slate-200/80 pt-4 dark:border-slate-800">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div>
                      <div className="text-xs font-semibold text-slate-900 dark:text-slate-100">
                        115 云端扫描根目录（支持多根目录并发整合）
                      </div>
                      <p className="text-[11px] text-slate-500 dark:text-slate-400">
                        默认扫描「网盘与分类路径」中的主媒体库根目录；如果你的旧电影、动漫或 4K 合集分散在 115 其他目录，可在此追加独立扫描根。
                      </p>
                    </div>
                    <button
                      type="button"
                      onClick={() => void openDirPicker('extra_root')}
                      className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 whitespace-nowrap shrink-0 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800"
                    >
                      <Plus className="h-3.5 w-3.5" />
                      添加额外 115 根目录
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
                      <span className="text-[11px] text-slate-500 dark:text-slate-400 whitespace-nowrap">
                        主根目录 · 自动识别分类
                      </span>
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
                            <option value="">自动识别分类</option>
                            <option value="电影">归入电影</option>
                            <option value="剧集">归入剧集</option>
                            <option value="动漫">归入动漫</option>
                            <option value="纪录片">归入纪录片</option>
                          </select>
                          <button
                            type="button"
                            onClick={() => removeExtraRoot(root.cid)}
                            className="rounded-md p-1 text-slate-400 hover:bg-rose-50 hover:text-rose-600 dark:hover:bg-rose-950/50 dark:hover:text-rose-400"
                            title="移除该扫描根目录"
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                          </button>
                        </div>
                      </div>
                    ))}
                  </div>
                </div>

                {/* Advanced Scanner Options */}
                <div className="grid gap-4 border-t border-slate-200/80 pt-4 sm:grid-cols-2 lg:grid-cols-4 dark:border-slate-800">
                  <label className="space-y-1.5">
                    <span className="text-xs font-medium text-slate-700 dark:text-slate-300">
                      定时巡检间隔（小时）
                    </span>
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
                    <span className="text-xs font-medium text-slate-700 dark:text-slate-300">
                      扫库后自动后台补刮
                    </span>
                    <select
                      value={form.cloud_auto_enrich !== false ? 'true' : 'false'}
                      onChange={(e) =>
                        setForm({ ...form, cloud_auto_enrich: e.target.value === 'true' })
                      }
                      className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs dark:border-slate-700 dark:bg-slate-950"
                    >
                      <option value="true">开启（扫库后后台分批全量补刮）</option>
                      <option value="false">关闭（仅手动点击补刮）</option>
                    </select>
                  </label>

                  <label className="space-y-1.5">
                    <span className="text-xs font-medium text-slate-700 dark:text-slate-300">
                      按需读取 NFO 与本地海报
                    </span>
                    <select
                      value={form.cloud_scan_read_nfo ? 'true' : 'false'}
                      onChange={(e) =>
                        setForm({ ...form, cloud_scan_read_nfo: e.target.value === 'true' })
                      }
                      className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs dark:border-slate-700 dark:bg-slate-950"
                    >
                      <option value="false">关闭（默认 · 跳过无 NFO 额外请求）</option>
                      <option value="true">开启（优先读 115 内 .nfo 与本地海报）</option>
                    </select>
                  </label>

                  <label className="space-y-1.5">
                    <span className="text-xs font-medium text-slate-700 dark:text-slate-300">
                      自定义排除目录名（逗号分隔）
                    </span>
                    <input
                      value={form.cloud_scan_exclude_dirs || ''}
                      onChange={(e) =>
                        setForm({ ...form, cloud_scan_exclude_dirs: e.target.value })
                      }
                      placeholder="待整理, 临时转存, 回收站"
                      className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs dark:border-slate-700 dark:bg-slate-950"
                    />
                  </label>
                </div>

                {/* Scan + Full Background Enrichment Actions & Live Progress */}
                <div className="space-y-3 border-t border-slate-200/80 pt-4 dark:border-slate-800">
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <div className="min-w-0 flex-1 space-y-0.5 text-xs text-slate-600 dark:text-slate-400">
                      <div className="font-semibold text-slate-900 dark:text-slate-100">
                        115 云端片库索引与后台分批补刮
                      </div>
                      <div className="font-mono text-[11px] tabular-nums text-slate-500 dark:text-slate-400">
                        已收录 {standaloneSummary?.titleCount ?? 0} 部影视 ·{' '}
                        {standaloneSummary?.episodeCount ?? 0} 个视频 ·{' '}
                        {dynamicViews.length} 个子分区库 ·{' '}
                        {standaloneSessions.length} 台客户端
                        {standaloneSummary?.lastScanAt
                          ? ` · 上次扫描 ${formatRelative(standaloneSummary.lastScanAt)}`
                          : ' · 尚未扫描'}
                      </div>
                    </div>
                    <div className="flex flex-wrap items-center gap-2">
                      {enrichJob?.running ? (
                        <button
                          type="button"
                          disabled={enrichingCloud}
                          onClick={() => void handleEnrich115CloudLibrary('pause')}
                          className="inline-flex items-center gap-1.5 rounded-lg border border-amber-300 bg-amber-50 px-3 py-2 text-xs font-medium text-amber-800 hover:bg-amber-100 disabled:opacity-50 whitespace-nowrap shrink-0 dark:border-amber-800 dark:bg-amber-950/40 dark:text-amber-300"
                        >
                          <Pause className="h-3.5 w-3.5" />
                          暂停补刮
                        </button>
                      ) : enrichJob?.paused ? (
                        <button
                          type="button"
                          disabled={enrichingCloud}
                          onClick={() => void handleEnrich115CloudLibrary('resume')}
                          className="inline-flex items-center gap-1.5 rounded-lg border border-sky-300 bg-sky-50 px-3 py-2 text-xs font-medium text-sky-800 hover:bg-sky-100 disabled:opacity-50 whitespace-nowrap shrink-0 dark:border-sky-800 dark:bg-sky-950/40 dark:text-sky-300"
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
                            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50 whitespace-nowrap shrink-0 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800"
                          >
                            <Sparkles className="h-3.5 w-3.5" />
                            补刮缺项
                          </button>
                          <button
                            type="button"
                            disabled={enrichingCloud}
                            onClick={() => void handleEnrich115CloudLibrary('start', true)}
                            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50 whitespace-nowrap shrink-0 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800"
                          >
                            全量重刮
                          </button>
                        </>
                      )}
                      <button
                        type="button"
                        disabled={scanning115Cloud}
                        onClick={() => void handleScan115CloudLibrary()}
                        className="inline-flex items-center gap-1.5 rounded-lg bg-slate-900 px-3.5 py-2 text-xs font-medium text-white hover:bg-slate-800 disabled:opacity-50 whitespace-nowrap shrink-0 dark:bg-sky-600 dark:hover:bg-sky-500"
                      >
                        <RefreshCw className={`h-3.5 w-3.5 ${scanning115Cloud ? 'animate-spin' : ''}`} />
                        {scanning115Cloud ? '正在扫描 115 云端…' : '扫描 115 云端片库'}
                      </button>
                    </div>
                  </div>

                  {/* Background Enrichment Live Progress Bar */}
                  {enrichJob && (enrichJob.running || enrichJob.paused || enrichJob.lastSummary) && (
                    <div className="space-y-1.5 rounded-lg border border-slate-200 bg-slate-50/70 px-3.5 py-2.5 dark:border-slate-800 dark:bg-slate-950/60">
                      <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                        <span className="text-slate-700 dark:text-slate-200">
                          {enrichJob.running && enrichJob.currentTitle
                            ? `正在补刮：${enrichJob.currentTitle}`
                            : enrichJob.lastSummary}
                        </span>
                        {enrichJob.total > 0 && (
                          <span className="font-mono text-[11px] tabular-nums text-slate-500 dark:text-slate-400">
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
                              width: `${Math.min(
                                100,
                                Math.round((enrichJob.processed / enrichJob.total) * 100)
                              )}%`,
                            }}
                          />
                        </div>
                      )}
                    </div>
                  )}

                  {/* Dynamic Secondary Subcategory Emby Views Preview */}
                  {dynamicViews.length > 0 && (
                    <div className="space-y-2 pt-1">
                      <div className="text-xs font-medium text-slate-700 dark:text-slate-300">
                        已映射给三方 Emby 客户端的二级子分区媒体库（{dynamicViews.length} 个）
                      </div>
                      <div className="grid gap-2 sm:grid-cols-3 lg:grid-cols-4">
                        {dynamicViews.map((v) => (
                          <div
                            key={v.id}
                            className="flex items-center justify-between gap-2 rounded-lg border border-slate-200/80 bg-white px-3 py-2 text-xs dark:border-slate-800 dark:bg-slate-900/70"
                          >
                            <span className="truncate font-medium text-slate-800 dark:text-slate-200">
                              {v.name}
                            </span>
                            <span className="font-mono text-[11px] tabular-nums text-slate-500 shrink-0 dark:text-slate-400">
                              {v.itemCount} 部
                            </span>
                          </div>
                        ))}
                      </div>
                    </div>
                  )}

                  {/* Scan Diagnostic Report Summary */}
                  {scanReport && (
                    <div className="space-y-2 rounded-lg border border-slate-200/80 bg-slate-50/50 px-3.5 py-2.5 text-[11px] text-slate-600 dark:border-slate-800 dark:bg-slate-950/40 dark:text-slate-400">
                      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 font-mono tabular-nums">
                        <span>根目录 {scanReport.scannedRoots}</span>
                        <span>· 目录 {scanReport.scannedDirs}</span>
                        <span>· 影视 {scanReport.matchedTitles}</span>
                        <span>· 视频 {scanReport.totalVideos}</span>
                        <span>· 过滤花絮/样本 {scanReport.skippedSamples}</span>
                        {scanReport.skippedBdmv > 0 && <span>· 合并 BDMV 碎片 {scanReport.skippedBdmv}</span>}
                        {scanReport.skippedExcludedDirs > 0 && (
                          <span>· 排除目录 {scanReport.skippedExcludedDirs}</span>
                        )}
                        {scanReport.retriedDirs > 0 && <span>· 限流重试 {scanReport.retriedDirs}</span>}
                        {scanReport.nfoReadCount > 0 && <span>· NFO 读取 {scanReport.nfoReadCount}</span>}
                        <span>· 待补 TMDB {scanReport.unmatchedTmdbCount}</span>
                      </div>
                      {scanReport.failedDirs.length > 0 && (
                        <div className="flex items-start gap-1.5 text-amber-700 dark:text-amber-300">
                          <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                          <span>
                            {scanReport.failedDirs.length} 个目录读取失败（重试 3 次仍失败）：
                            {scanReport.failedDirs.slice(0, 5).join('；')}
                          </span>
                        </div>
                      )}
                    </div>
                  )}
                </div>

                {/* Active Emby client sessions management */}
                <div className="space-y-2.5 border-t border-slate-200/80 pt-4 dark:border-slate-800">
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-1.5 text-xs font-medium text-slate-800 dark:text-slate-200">
                      <Laptop className="h-3.5 w-3.5 text-slate-500 dark:text-slate-400" />
                      已登录 Emby 客户端设备
                      <span className="font-mono text-[11px] tabular-nums text-slate-500 dark:text-slate-400">
                        ({standaloneSessions.length})
                      </span>
                    </div>
                    <button
                      type="button"
                      onClick={() => {
                        apiRequest<{ items: StandaloneSessionInfo[] }>('/api/emby/standalone/sessions')
                          .then((res) => setStandaloneSessions(res.items || []))
                          .catch(() => {});
                      }}
                      className="inline-flex items-center gap-1 text-[11px] font-medium text-slate-500 hover:text-slate-800 whitespace-nowrap shrink-0 dark:text-slate-400 dark:hover:text-slate-200"
                    >
                      <RefreshCw className="h-3 w-3" />
                      刷新列表
                    </button>
                  </div>

                  {standaloneSessions.length === 0 ? (
                    <div className="rounded-lg border border-dashed border-slate-200 px-3 py-2.5 text-xs text-slate-500 dark:border-slate-800 dark:text-slate-400">
                      暂无已登录的第三方 Emby 客户端设备（Infuse / VidHub / SenPlayer 等连接登录后将显示于此）
                    </div>
                  ) : (
                    <div className="divide-y divide-slate-200/80 rounded-lg border border-slate-200 bg-white dark:divide-slate-800 dark:border-slate-800 dark:bg-slate-900">
                      {standaloneSessions.map((session) => (
                        <div
                          key={session.id}
                          className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-xs"
                        >
                          <div className="min-w-0 flex-1">
                            <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                              <span className="font-medium text-slate-900 dark:text-slate-100">
                                {session.deviceName || 'Emby 客户端'}
                              </span>
                              <span className="text-[11px] text-slate-500 dark:text-slate-400">
                                {session.clientName || 'Emby'} · 用户 {session.username}
                              </span>
                            </div>
                            <div className="font-mono text-[11px] tabular-nums text-slate-400 dark:text-slate-500">
                              登录于 {formatRelative(session.createdAt)}
                            </div>
                          </div>
                          <button
                            type="button"
                            disabled={revokingSessionId === session.id}
                            onClick={() => void handleRevokeSession(session.id)}
                            className="inline-flex items-center gap-1 rounded-md border border-rose-200 bg-rose-50/70 px-2.5 py-1 text-[11px] font-medium text-rose-700 transition-colors hover:bg-rose-100 disabled:opacity-50 whitespace-nowrap shrink-0 dark:border-rose-900/60 dark:bg-rose-950/40 dark:text-rose-300 dark:hover:bg-rose-950/70"
                          >
                            <UserX className="h-3 w-3" />
                            {revokingSessionId === session.id ? '处理中…' : '踢下线'}
                          </button>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </div>
            )}

            <div className="space-y-3">

              {cfg.emby_proxy_status?.lastError && (
                <div className="rounded-lg border border-rose-200 bg-rose-50 px-3.5 py-2.5 text-xs text-rose-700 dark:border-rose-900/60 dark:bg-rose-950/40 dark:text-rose-300">
                  {cfg.emby_proxy_status.lastError}
                </div>
              )}

              <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-slate-200 bg-slate-50 px-3.5 py-2.5 text-xs text-slate-600 sm:px-4 dark:border-slate-800 dark:bg-slate-950 dark:text-slate-400">
                <div className="min-w-0 break-all font-mono text-[11px]">
                  Emby 客户端连接地址：
                  <strong className="ml-1 text-slate-900 dark:text-slate-100">
                    http://&lt;你的NAS或服务器IP&gt;:{form.emby_proxy_port || 8095}
                  </strong>
                  <span className="ml-2 text-slate-500">
                    （支持 Infuse / VidHub / SenPlayer / Yamby / Hills；Docker 请映射{' '}
                    {form.emby_proxy_port || 8095}:{form.emby_proxy_port || 8095}）
                  </span>
                </div>
                {cfg.emby_proxy_status?.listening && (
                  <div className="flex flex-wrap items-center gap-3 font-mono text-[11px] tabular-nums text-slate-500">
                    <span>
                      302 直连{' '}
                      <strong className="text-emerald-600 dark:text-emerald-400">
                        {cfg.emby_proxy_status.redirects302}
                      </strong>
                    </span>
                    {cfg.emby_proxy_status.mode === 'proxy' && (
                      <>
                        <span>
                          缓存命中{' '}
                          <strong className="text-slate-800 dark:text-slate-200">
                            {cfg.emby_proxy_status.cacheHits}
                          </strong>
                        </span>
                        <span>
                          反代请求{' '}
                          <strong className="text-slate-800 dark:text-slate-200">
                            {cfg.emby_proxy_status.proxied}
                          </strong>
                        </span>
                      </>
                    )}
                  </div>
                )}
              </div>
            </div>

            {/* Poster Wall Acceleration & Persistent Disk Cache */}
            <div className="space-y-3.5 border-t border-slate-200 pt-5 dark:border-slate-800">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div className="min-w-0 flex-1 space-y-0.5">
                  <h3 className="flex items-center gap-1.5 text-sm font-semibold text-slate-900 dark:text-slate-100">
                    <Zap className="h-4 w-4 text-amber-500" />
                    海报墙加载加速与本地磁盘缓存
                  </h3>
                  <p className="text-xs leading-relaxed text-slate-500 dark:text-slate-400">
                    默认启用智能直连 / 302 分发：豆瓣、Bangumi 及直连 TMDB 海报自动降档为轻量缩略图由设备直接拉取 CDN（零服务端上行流量）；当已配置 TMDB 专用代理或直连失败时，自动回退至服务端本地磁盘缓存并支持 ETag / 304 秒开。
                  </p>
                </div>
                <button
                  type="button"
                  disabled={clearingPosterCache}
                  onClick={() => void handleClearPosterCache()}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 transition-colors hover:bg-slate-50 disabled:opacity-50 whitespace-nowrap shrink-0 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                  {clearingPosterCache ? '清空中…' : '清空海报缓存'}
                </button>
              </div>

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
                    <option value="smart_302">智能直连 / 302 加速（推荐 · 零上行带宽）</option>
                    <option value="proxy_cache">服务端磁盘缓存中转（兼容模式 · ETag/304）</option>
                  </select>
                </label>

                <div className="space-y-1.5">
                  <span className="text-xs font-medium text-slate-700 dark:text-slate-300">
                    本地海报磁盘缓存状态（7 天自动淘汰）
                  </span>
                  <div className="flex h-[34px] items-center justify-between rounded-lg border border-slate-200 bg-slate-50 px-3 font-mono text-[11px] tabular-nums text-slate-600 dark:border-slate-800 dark:bg-slate-950 dark:text-slate-400">
                    <span>
                      已缓存 {posterCacheStats?.fileCount ?? 0} 张 ·{' '}
                      {((posterCacheStats?.totalBytes ?? 0) / (1024 * 1024)).toFixed(1)} MB /{' '}
                      {Math.round((posterCacheStats?.maxBytes ?? 200 * 1024 * 1024) / (1024 * 1024))} MB
                    </span>
                    <span className="text-slate-400">
                      热内存 {posterCacheStats?.memoryEntries ?? 0} 张
                    </span>
                  </div>
                </div>
              </div>
            </div>

            {/* Emby Virtual Library & Instant Play — moved to top-level "Emby 点播" */}
            <div className="flex flex-wrap items-center justify-between gap-3 border-t border-slate-200 pt-5 dark:border-slate-800">
              <div className="min-w-0 flex-1 space-y-0.5">
                <h3 className="flex items-center gap-1.5 text-sm font-semibold text-slate-900 dark:text-slate-100">
                  <Search className="h-4 w-4 text-sky-600 dark:text-sky-400" />
                  Emby TMDB 虚拟片库与试看点播（已独立至侧边栏）
                </h3>
                <p className="text-xs text-slate-500 dark:text-slate-400">
                  当前状态：{form.instant_enable ? '已开启' : '已关闭'} · 已启用{' '}
                  <span className="font-mono tabular-nums">
                    {form.instant_virtual_libs_enable !== false ? (form.instant_virtual_libs?.length || 3) : 0}
                  </span>{' '}
                  个虚拟片库（单库{' '}
                  <span className="font-mono tabular-nums">{form.instant_virtual_lib_size || 200}</span> 部）· 试看满{' '}
                  <span className="font-mono tabular-nums">{form.instant_watch_promote_min ?? 5}</span> 分钟自动转正 ·
                  面板订阅防误删：{form.instant_unfav_protect_manual !== false ? '已保护' : '关闭'}。
                </p>
              </div>
              {onOpenInstant && (
                <button
                  type="button"
                  onClick={onOpenInstant}
                  className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 transition-colors hover:bg-slate-50 whitespace-nowrap shrink-0 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800"
                >
                  打开 Emby 点播
                  <ArrowUpRight className="h-3.5 w-3.5" />
                </button>
              )}
            </div>

            {/* Built-in STRM generation + 115 302 Direct-Link Playback Accelerator */}
            {isPureStandalone ? (
              <div className="border-t border-slate-200 pt-5 dark:border-slate-800">
                <div className="rounded-lg border border-slate-200 bg-slate-50 px-3.5 py-2.5 text-xs text-slate-600 dark:border-slate-800 dark:bg-slate-950 dark:text-slate-400">
                  纯独立模式下无需生成本地 <code className="font-mono">.strm</code> 文件，Emby 客户端与网页播放器直接通过 115 云端文件句柄 302 / HLS 播放，STRM 同步配置已自动精简隐藏。
                </div>
              </div>
            ) : (
            <div className="space-y-4 border-t border-slate-200 pt-6 dark:border-slate-800">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="min-w-0 flex-1">
                  <h3 className="flex items-center gap-1.5 text-sm font-semibold text-slate-900 dark:text-slate-100">
                    <Zap className="h-4 w-4 text-sky-600 dark:text-sky-400" />
                    STRM 自动生成与 115 原画 302 加速
                  </h3>
                  <p className="mt-0.5 text-xs leading-relaxed text-slate-500 dark:text-slate-400">
                    每次 115 归档自动写入同名 <code className="font-mono">.strm</code> 文件；默认采用 115 客户端原画直链协议（<code className="font-mono">proapi</code>）并透传播放器真实 UA，直接返回 302 跳转至 115 CDN 满速播放 4K REMUX 原盘，不经过部署机流量。
                  </p>
                </div>
                <button
                  type="button"
                  disabled={syncingStrm}
                  onClick={handleSyncStrm}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-slate-900 px-3.5 py-2 text-xs font-medium text-white hover:bg-slate-800 disabled:opacity-50 whitespace-nowrap dark:bg-sky-600 dark:hover:bg-sky-500"
                >
                  <RefreshCw className={`h-3.5 w-3.5 ${syncingStrm ? 'animate-spin' : ''}`} />
                  {syncingStrm ? '正在扫描 115 生成…' : '全量同步 115 生成 STRM'}
                </button>
              </div>

              <div className="grid gap-4 sm:grid-cols-4">
                <label className="space-y-1.5">
                  <span className="text-xs font-medium text-slate-700 dark:text-slate-300">自动生成 .strm 文件</span>
                  <select
                    value={form.strm_enable ? 'true' : 'false'}
                    onChange={(e) => setForm({ ...form, strm_enable: e.target.value === 'true' })}
                    className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs dark:border-slate-700 dark:bg-slate-950"
                  >
                    <option value="true">开启（115 归档即写入 .strm）</option>
                    <option value="false">关闭</option>
                  </select>
                </label>
                <label className="space-y-1.5">
                  <span className="text-xs font-medium text-slate-700 dark:text-slate-300">STRM 接口播放模式</span>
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
                    <option value="302">302 原画直链重定向（零本机带宽·推荐）</option>
                    <option value="proxy">服务端原画流代理（客户端无法直连 115 时启用）</option>
                  </select>
                </label>
                <label className="space-y-1.5">
                  <span className="text-xs font-medium text-slate-700 dark:text-slate-300">直链缓存时长（分钟）</span>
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
                  <span className="text-xs font-medium text-slate-700 dark:text-slate-300">定时全量同步间隔（小时）</span>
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
                  <span className="text-xs font-medium text-slate-700 dark:text-slate-300">
                    STRM 本地输出目录（挂载给 Emby 扫库）
                  </span>
                  <input
                    value={form.strm_dir || ''}
                    onChange={(e) => setForm({ ...form, strm_dir: e.target.value })}
                    placeholder="./data/strm 或 /data/strm"
                    className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 font-mono text-xs dark:border-slate-700 dark:bg-slate-950"
                  />
                </label>
                <label className="space-y-1.5">
                  <span className="text-xs font-medium text-slate-700 dark:text-slate-300">
                    .strm 内部播放地址前缀
                  </span>
                  <input
                    value={form.strm_base_url || ''}
                    onChange={(e) => setForm({ ...form, strm_base_url: e.target.value })}
                    placeholder="http://192.168.1.10:3000"
                    className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 font-mono text-xs dark:border-slate-700 dark:bg-slate-950"
                  />
                  <span className="block text-[11px] leading-relaxed text-slate-500 dark:text-slate-400">
                    若通过上方 Emby 302 反代端口（如 8095）播放，反代层会自动改写并 302 直连 115，无需暴露 3000 控制端口；若直连 Emby 8096 播放，请填写局域网/公网可达地址（勿填 127.0.0.1）。
                  </span>
                </label>
              </div>

              <div className="grid gap-4 sm:grid-cols-3">
                <label className="space-y-1.5">
                  <span className="text-xs font-medium text-slate-700 dark:text-slate-300">
                    清理云盘已删的孤立 STRM
                  </span>
                  <select
                    value={form.strm_prune_orphans !== false ? 'true' : 'false'}
                    onChange={(e) => setForm({ ...form, strm_prune_orphans: e.target.value === 'true' })}
                    className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs dark:border-slate-700 dark:bg-slate-950"
                  >
                    <option value="true">开启（云盘删文件时同步清理无效 .strm）</option>
                    <option value="false">关闭（仅新增不删本地 .strm）</option>
                  </select>
                </label>

                <label className="space-y-1.5">
                  <span className="text-xs font-medium text-slate-700 dark:text-slate-300">
                    同步外挂字幕（.ass / .srt）
                  </span>
                  <select
                    value={form.strm_sync_subtitles !== false ? 'true' : 'false'}
                    onChange={(e) => setForm({ ...form, strm_sync_subtitles: e.target.value === 'true' })}
                    className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs dark:border-slate-700 dark:bg-slate-950"
                  >
                    <option value="true">开启（归档与同步时一并落盘小体积字幕）</option>
                    <option value="false">关闭（仅生成 .strm）</option>
                  </select>
                </label>

                <label className="space-y-1.5">
                  <span className="text-xs font-medium text-slate-700 dark:text-slate-300">
                    删除本地 STRM 同步删除云盘文件
                  </span>
                  <select
                    value={form.strm_delete_cloud_on_missing ? 'true' : 'false'}
                    onChange={(e) =>
                      setForm({ ...form, strm_delete_cloud_on_missing: e.target.value === 'true' })
                    }
                    className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs dark:border-slate-700 dark:bg-slate-950"
                  >
                    <option value="false">关闭（删除本地 STRM 后下次同步自动补回·默认）</option>
                    <option value="true">开启（同步将对应 115 文件移入回收站）</option>
                  </select>
                </label>
              </div>

              {form.strm_delete_cloud_on_missing && (
                <div className="rounded-lg border border-amber-200 bg-amber-50/80 px-4 py-2.5 text-xs text-amber-800 dark:border-amber-900/60 dark:bg-amber-950/40 dark:text-amber-200">
                  已开启「删本地 STRM 同步删云盘」：删除文件会移入 <strong>115 回收站</strong>（可找回），且内置目录锚点与批量误删熔断保护（单次缺失超过 20 个或 30% 时自动中止，防止挂载盘掉线误删）。
                </div>
              )}

              <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-slate-200 bg-slate-50 px-3.5 py-2.5 text-xs text-slate-600 sm:px-4 dark:border-slate-800 dark:bg-slate-950 dark:text-slate-400">
                <span>
                  当前已生成 STRM 文件：
                  <strong className="ml-1 font-mono tabular-nums text-slate-900 dark:text-slate-100">
                    {cfg.strm_count ?? 0}
                  </strong>{' '}
                  个
                </span>
                <span className="min-w-0 break-all font-mono text-[11px] text-slate-500">
                  播放入口：{(form.strm_base_url || 'http://127.0.0.1:3000').replace(/\/+$/, '')}/api/strm/play?pc=…&amp;sign=…
                </span>
              </div>
            </div>
            )}
          </div>
          );
        })()}

        {tab === 'jobs' && (
          <div className="space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <h3 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                  内置巡检与定时任务
                </h3>
                <p className="mt-0.5 text-xs text-slate-500 dark:text-slate-400">
                  覆盖总巡检、Emby 媒体库定时读取、115 每日自动签到、跳过错漏、空目录与过期暂存清理、STRM 全量同步与 AI 归纳。
                </p>
              </div>
              <span className="font-mono text-xs text-emerald-600 shrink-0 dark:text-emerald-400">
                调度器状态：{cfg.jobs_enable ? '运行中' : '已暂停'}
              </span>
            </div>

            <div className="divide-y divide-slate-200 rounded-lg border border-slate-200 dark:divide-slate-800 dark:border-slate-800">
              {jobs.map((job) => (
                <div
                  key={job.key}
                  className="flex flex-col gap-3 px-4 py-3.5 sm:flex-row sm:items-center sm:justify-between"
                >
                  <div className="min-w-0 space-y-1">
                    <div className="flex flex-wrap items-baseline gap-2">
                      <span className="text-sm font-medium text-slate-900 dark:text-slate-100">
                        {job.name}
                      </span>
                      <span className="font-mono text-xs text-slate-500 dark:text-slate-400">
                        {job.interval_label}
                      </span>
                      <span className="text-xs text-slate-400">· 上次执行 {formatRelative(job.last_run_at)}</span>
                    </div>
                    <p className="text-xs text-slate-600 dark:text-slate-400">{job.last_summary}</p>
                  </div>
                  <button
                    type="button"
                    disabled={runningJob === job.key}
                    onClick={() => handleRunJob(job.key)}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 whitespace-nowrap shrink-0 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700"
                  >
                    {runningJob === job.key ? (
                      <RefreshCw className="h-3.5 w-3.5 animate-spin" />
                    ) : (
                      <Play className="h-3.5 w-3.5" />
                    )}
                    立即执行
                  </button>
                </div>
              ))}
            </div>
          </div>
        )}

        {tab === 'ai' && (
          <div className="space-y-6">
            <div className="space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h3 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                  OpenAI 兼容 LLM（擦边匹配核验 / 巡检归纳）
                </h3>
                <button
                  type="button"
                  onClick={handleTestLlm}
                  className="rounded-lg border border-slate-200 px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 whitespace-nowrap dark:border-slate-700 dark:text-slate-200 dark:hover:bg-slate-800"
                >
                  测试连通
                </button>
              </div>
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
                    LLM API Key（{cfg.has_llm_key ? '已配置' : '留空表示免鉴权'}）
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
            </div>

            <div className="space-y-4 border-t border-slate-200 pt-6 dark:border-slate-800">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h3 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                    企业微信自建应用通知
                  </h3>
                  <p className="mt-0.5 text-xs text-slate-500 dark:text-slate-400">
                    已全部针对微信「企业微信插件」兼容优化，自动展示归档分集区间、画质规格与追更进度
                  </p>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    onClick={() => handleTestWecom('single')}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:text-slate-200 dark:hover:bg-slate-800"
                  >
                    <Send className="h-3.5 w-3.5" />
                    测试当前排版
                  </button>
                  <button
                    type="button"
                    onClick={() => handleTestWecom('all_styles')}
                    className="inline-flex items-center gap-1.5 rounded-lg bg-slate-900 px-3 py-1.5 text-xs font-medium text-white hover:bg-slate-800 dark:bg-sky-600 dark:hover:bg-sky-500"
                  >
                    <Send className="h-3.5 w-3.5" />
                    4 版全发到微信对比
                  </button>
                </div>
              </div>

              <div className="space-y-2">
                <span className="text-xs font-medium text-slate-700 dark:text-slate-300">
                  通知排版风格（点击选择后记得点右上角保存配置，也可直接点测试预览）
                </span>
                <div className="grid gap-2.5 sm:grid-cols-2 lg:grid-cols-4">
                  {(
                    [
                      {
                        id: 'news',
                        name: '海报大图卡片',
                        tag: '推荐 · news',
                        desc: '顶部直接展示 TMDB 海报 + 集数区间、画质与进度，点开直达 Emby/面板',
                      },
                      {
                        id: 'mpnews',
                        name: '海报 + 详情图文页',
                        tag: '最全 · mpnews',
                        desc: '列表看海报摘要，点开看精美详情页（含完整分集重命名对照与洗版记录）',
                      },
                      {
                        id: 'textcard',
                        name: '极简信息卡片',
                        tag: '轻量 · textcard',
                        desc: '无大图占屏，带灰/高亮排版层次与字符进度条，一屏速览多条推送',
                      },
                      {
                        id: 'text',
                        name: '结构化纯文本',
                        tag: '通用 · text',
                        desc: '清爽图标分区 + 集数合并区间 + 进度条，方便在微信直接转发复制',
                      },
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
                          <span className="text-xs font-semibold text-slate-900 dark:text-slate-100">
                            {opt.name}
                          </span>
                          <span
                            className={`rounded px-1.5 py-0.5 font-mono text-[10px] ${
                              active
                                ? 'bg-sky-600 text-white dark:bg-sky-500'
                                : 'bg-slate-100 text-slate-600 dark:bg-slate-800 dark:text-slate-400'
                            }`}
                          >
                            {opt.tag}
                          </span>
                        </div>
                        <p className="mt-1.5 text-[11px] leading-relaxed text-slate-500 dark:text-slate-400">
                          {opt.desc}
                        </p>
                      </button>
                    );
                  })}
                </div>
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
                    应用 Secret（{cfg.has_wecom_secret ? '已配置' : '未配置'}）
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
                  企微接口代理地址（国内直连保持默认 https://qyapi.weixin.qq.com，固定出口 IP 可填自建反代）
                </span>
                <input
                  value={form.wecom_proxy || ''}
                  onChange={(e) => setForm({ ...form, wecom_proxy: e.target.value })}
                  placeholder="https://qyapi.weixin.qq.com"
                  className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 font-mono text-xs dark:border-slate-700 dark:bg-slate-950"
                />
              </label>
            </div>
          </div>
        )}

        {tab === 'ext' && (
          <div className="space-y-4">
            <div className="flex items-start gap-3">
              <KeyRound className="mt-0.5 h-5 w-5 shrink-0 text-slate-500" />
              <div>
                <h3 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                  对外集成 API（v1）与权限隔离
                </h3>
                <p className="mt-1 text-xs leading-relaxed text-slate-600 dark:text-slate-400">
                  当前服务端已加载 <span className="font-mono font-semibold tabular-nums">{cfg.ext_token_count}</span> 个对外 Token
                  {cfg.ext_token_count === 0 ? '（未配置时对外接口默认关闭，保障公网安全）' : ''}。
                  使用 <code className="font-mono">ro_</code> 前缀的 Token 仅允许只读查询，写接口{' '}
                  <code className="font-mono">POST /api/ext/transfer</code> 会直接触发转存、规范改名、分类归档与 Emby 刷新。
                </p>
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                disabled={tokenBusy}
                onClick={() => handleGenerateToken(false)}
                className="inline-flex items-center gap-1.5 rounded-lg bg-slate-900 px-3 py-1.5 text-xs font-medium text-white hover:bg-slate-800 disabled:opacity-50 dark:bg-sky-600 dark:hover:bg-sky-500"
              >
                <Plus className="h-3.5 w-3.5" />
                生成随机读写 Token (cs_)
              </button>
              <button
                type="button"
                disabled={tokenBusy}
                onClick={() => handleGenerateToken(true)}
                className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700"
              >
                <Plus className="h-3.5 w-3.5" />
                生成随机只读 Token (ro_)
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
              <div className="flex flex-col gap-2 rounded-lg border border-emerald-200 bg-emerald-50/80 p-3.5 text-xs text-emerald-900 sm:flex-row sm:items-center sm:justify-between dark:border-emerald-900/60 dark:bg-emerald-950/40 dark:text-emerald-200">
                <div className="min-w-0 space-y-1">
                  <div className="font-semibold">
                    新生成的{generatedToken.perm === 'ro' ? '只读' : '读写'} Token（仅此次显示，关闭后不可再次查看）：
                  </div>
                  <div className="font-mono text-xs break-all select-all">{generatedToken.token}</div>
                </div>
                <button
                  type="button"
                  onClick={() => handleCopyToken(generatedToken.token)}
                  className="inline-flex items-center gap-1 rounded-lg border border-emerald-300 bg-white px-3 py-1.5 text-xs font-medium text-emerald-800 hover:bg-emerald-50 whitespace-nowrap shrink-0 dark:border-emerald-800 dark:bg-slate-900 dark:text-emerald-300"
                >
                  <Copy className="h-3.5 w-3.5" />
                  复制 Token
                </button>
              </div>
            )}

            <label className="block space-y-1.5">
              <span className="text-xs font-medium text-slate-700 dark:text-slate-300">
                手动覆盖对外 API Token 列表（逗号分隔，留空保持当前配置不变）
              </span>
              <input
                type="password"
                value={extTokens}
                onChange={(e) => setExtTokens(e.target.value)}
                placeholder="例如：ro_readonly_key,cs_readwrite_key"
                className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 font-mono text-xs dark:border-slate-700 dark:bg-slate-950"
              />
            </label>

            <div className="space-y-3 rounded-lg bg-slate-50 p-4 font-mono text-xs text-slate-700 dark:bg-slate-950 dark:text-slate-300">
              <div>
                <div className="text-slate-500"># 示例 1：触发 Emby 搜索即时点播（边看边归档 + 自动加入已完成订阅洗版）</div>
                <div className="mt-1.5 break-all">
                  curl -X POST -H &quot;X-CloudSub-Token: &lt;YOUR_RW_TOKEN&gt;&quot; -H &quot;Content-Type: application/json&quot; -d
                  &#39;&#123;&quot;query&quot;:&quot;流浪地球2&quot;,&quot;auto_subscribe&quot;:true&#125;&#39; /api/ext/instant
                </div>
              </div>
              <div>
                <div className="text-slate-500"># 示例 2：触发一次外部链接转存并自动分类归档</div>
                <div className="mt-1.5 break-all">
                  curl -X POST -H &quot;X-CloudSub-Token: &lt;YOUR_RW_TOKEN&gt;&quot; -H &quot;Content-Type: application/json&quot; -d
                  &#39;&#123;&quot;url&quot;:&quot;https://115cdn.com/s/xxxx&quot;,&quot;sub_id&quot;:1&#125;&#39; /api/ext/transfer
                </div>
              </div>
            </div>

            <div className="flex items-start gap-3 border-t border-slate-200 pt-5 dark:border-slate-800">
              <Lock className="mt-0.5 h-4 w-4 shrink-0 text-slate-500" />
              <div className="text-xs leading-relaxed text-slate-600 dark:text-slate-400">
                <div className="font-semibold text-slate-900 dark:text-slate-100">
                  Web 管理面板密码保护：
                  <span
                    className={`ml-1.5 font-mono ${
                      cfg.web_auth_enabled
                        ? 'text-emerald-600 dark:text-emerald-400'
                        : 'text-slate-500 dark:text-slate-400'
                    }`}
                  >
                    {cfg.web_auth_enabled ? '已启用' : '未启用'}
                  </span>
                </div>
                <p className="mt-1">
                  公网反代部署时，在环境变量或 <code className="font-mono">.env</code> 中设置{' '}
                  <code className="font-mono">CLOUDSUB_WEB_PASSWORD</code> 并重启即可开启面板密码登录（不影响 Emby STRM 302 播放与 <code className="font-mono">/api/ext/*</code> Token 接口）。
                </p>
              </div>
            </div>
          </div>
        )}
      </div>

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
