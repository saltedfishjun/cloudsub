import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowRight,
  Check,
  Copy,
  Download,
  EyeOff,
  FileText,
  Loader2,
  Pause,
  Play,
  RefreshCw,
  RotateCcw,
  Search,
  Sparkles,
  Wrench,
  X,
} from 'lucide-react';
import { apiRequest, formatDateTime } from '../lib/api';
import { copyTextToClipboard } from '../lib/clipboard';
import type {
  FunctionalAuditAiScope,
  FunctionalAuditFinding,
  FunctionalAuditFindingCategory,
  FunctionalAuditMode,
  FunctionalAuditState,
  LlmProfileMode,
  RectifyMediaCandidate,
  SafeConfig,
} from '../types/cloudsub';

interface FunctionalAuditPanelProps {
  cfg: SafeConfig;
  onToast: (msg: string, tone?: 'info' | 'error') => void;
  onNavigateAiSettings?: () => void;
}

const CATEGORY_LABELS: Record<FunctionalAuditFindingCategory, string> = {
  title_mismatch: '片名/年份错位',
  ai_semantic_mismatch: 'AI 语义错片',
  mixed_files: '同目录混片',
  category_mismatch: '分类分区错位',
  missing_tmdb_tag: '缺少 TMDB 标识',
  duplicate_tmdb: '重复 TMDB 条目',
  dual_lib_gap: '双库对齐缺失',
  empty_dir: '空目录',
};

const SEARCH_PROVIDER_LABELS: Record<string, string> = {
  builtin: '内置免 Key（豆瓣/Bangumi + 维基）',
  tavily: 'Tavily Web Search',
  serper: 'Serper (Google)',
  searxng: '自建 SearXNG',
  bocha: '博查 Bocha AI Search',
};

export function FunctionalAuditPanel({
  cfg,
  onToast,
  onNavigateAiSettings,
}: FunctionalAuditPanelProps) {
  const [state, setState] = useState<FunctionalAuditState | null>(null);
  const [loading, setLoading] = useState(true);
  const [starting, setStarting] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [resetting, setResetting] = useState(false);
  const [busyFindingId, setBusyFindingId] = useState<string | null>(null);

  // Run controls
  const [mode, setMode] = useState<FunctionalAuditMode>('incremental');
  const [aiMode, setAiMode] = useState<'off' | FunctionalAuditAiScope>(
    cfg.llm_base ? 'suspects_only' : 'off'
  );
  const [profileOverride, setProfileOverride] = useState<LlmProfileMode>(
    cfg.llm_profile_mode || 'auto'
  );
  const [allowTools, setAllowTools] = useState<boolean>(cfg.llm_web_search_enable !== false);

  // Filter controls
  const [statusFilter, setStatusFilter] = useState<'open' | 'high' | 'queued_rectify' | 'ignored' | 'all'>('open');
  const [keyword, setKeyword] = useState('');

  // Quick manual pick modal for a specific audit finding
  const [manualFinding, setManualFinding] = useState<FunctionalAuditFinding | null>(null);
  const [pickQuery, setPickQuery] = useState('');
  const [pickSearching, setPickSearching] = useState(false);
  const [pickCandidates, setPickCandidates] = useState<RectifyMediaCandidate[]>([]);
  const [pickSubmitting, setPickSubmitting] = useState(false);

  // Read-only self-check report modal
  const [reportOpen, setReportOpen] = useState(false);
  const [reportFocus, setReportFocus] = useState('');
  const [reportIncludeDiag, setReportIncludeDiag] = useState(true);
  const [reportLoading, setReportLoading] = useState(false);
  const [reportCopied, setReportCopied] = useState(false);
  const [reportData, setReportData] = useState<{
    generatedAt: number;
    focusKeyword: string;
    fileNameBase: string;
    markdown: string;
    json: Record<string, unknown>;
  } | null>(null);

  const pollTimerRef = useRef<number | null>(null);

  useEffect(() => {
    setProfileOverride(cfg.llm_profile_mode || 'auto');
    setAllowTools(cfg.llm_web_search_enable !== false);
  }, [cfg.llm_profile_mode, cfg.llm_web_search_enable]);

  const fetchState = useCallback(async (silent = false) => {
    if (!silent) setLoading(true);
    try {
      const res = await apiRequest<{ ok: boolean } & FunctionalAuditState>('/api/audit/state');
      setState(res);
    } catch (err) {
      if (!silent) onToast(`加载自检状态失败：${(err as Error).message}`, 'error');
    } finally {
      if (!silent) setLoading(false);
    }
  }, [onToast]);

  useEffect(() => {
    void fetchState(false);
  }, [fetchState]);

  const isRunning = state?.progress.status === 'running';

  useEffect(() => {
    if (pollTimerRef.current) {
      window.clearInterval(pollTimerRef.current);
      pollTimerRef.current = null;
    }
    let inFlight = false;
    if (isRunning) {
      pollTimerRef.current = window.setInterval(() => {
        if (document.hidden || inFlight) return;
        inFlight = true;
        void fetchState(true).finally(() => {
          inFlight = false;
        });
      }, 1500);
    }
    return () => {
      if (pollTimerRef.current) {
        window.clearInterval(pollTimerRef.current);
        pollTimerRef.current = null;
      }
    };
  }, [isRunning, fetchState]);

  const handleStart = async () => {
    setStarting(true);
    try {
      const res = await apiRequest<{ ok: boolean; msg: string; state: FunctionalAuditState }>(
        '/api/audit/start',
        {
          method: 'POST',
          body: JSON.stringify({
            mode,
            aiEnabled: aiMode !== 'off',
            aiScope: aiMode === 'all_batches' ? 'all_batches' : 'suspects_only',
            profileOverride,
            allowTools,
          }),
        }
      );
      if (res.state) setState(res.state);
      onToast(res.msg);
    } catch (err) {
      onToast((err as Error).message, 'error');
    } finally {
      setStarting(false);
    }
  };

  const handleStop = async () => {
    setStopping(true);
    try {
      const res = await apiRequest<{ ok: boolean; msg: string }>('/api/audit/stop', {
        method: 'POST',
        body: '{}',
      });
      onToast(res.msg);
      await fetchState(true);
    } catch (err) {
      onToast((err as Error).message, 'error');
    } finally {
      setStopping(false);
    }
  };

  const handleResetWatermarks = async () => {
    setResetting(true);
    try {
      const res = await apiRequest<{ ok: boolean; msg: string }>('/api/audit/watermarks/reset', {
        method: 'POST',
        body: '{}',
      });
      onToast(res.msg);
      await fetchState(true);
    } catch (err) {
      onToast((err as Error).message, 'error');
    } finally {
      setResetting(false);
    }
  };

  const handleIgnoreToggle = async (finding: FunctionalAuditFinding, ignored: boolean) => {
    setBusyFindingId(finding.id);
    try {
      const res = await apiRequest<{ ok: boolean; msg: string }>('/api/audit/finding/ignore', {
        method: 'POST',
        body: JSON.stringify({ findingId: finding.id, ignored }),
      });
      onToast(res.msg);
      await fetchState(true);
    } catch (err) {
      onToast((err as Error).message, 'error');
    } finally {
      setBusyFindingId(null);
    }
  };

  const handleQueueRecommendation = async (finding: FunctionalAuditFinding) => {
    if (!finding.recommendation) {
      openManualPick(finding);
      return;
    }
    setBusyFindingId(finding.id);
    try {
      const res = await apiRequest<{ ok: boolean; msg: string }>('/api/audit/finding/queue-rectify', {
        method: 'POST',
        body: JSON.stringify({
          findingId: finding.id,
          tmdbId: finding.recommendation.tmdbId,
          mediaType: finding.recommendation.mediaType,
          title: finding.recommendation.title,
          year: finding.recommendation.year,
        }),
      });
      onToast(res.msg);
      await fetchState(true);
    } catch (err) {
      onToast((err as Error).message, 'error');
    } finally {
      setBusyFindingId(null);
    }
  };

  const runManualSearch = useCallback(
    async (kw: string) => {
      setPickSearching(true);
      try {
        const res = await apiRequest<{ ok: boolean; items: RectifyMediaCandidate[] }>(
          `/api/library/rectify/search-media?q=${encodeURIComponent(kw.trim())}`
        );
        setPickCandidates(res.items || []);
      } catch (err) {
        onToast(`搜索影片失败：${(err as Error).message}`, 'error');
      } finally {
        setPickSearching(false);
      }
    },
    [onToast]
  );

  const openManualPick = (finding: FunctionalAuditFinding) => {
    setManualFinding(finding);
    const cleanQ = (finding.recommendation?.title || finding.title || '')
      .replace(/\{tmdb-\d+\}/gi, '')
      .replace(/[（(](?:19|20)\d{2}[)）]/g, '')
      .trim();
    setPickQuery(cleanQ);
    setPickCandidates([]);
    void runManualSearch(cleanQ);
  };

  const handleConfirmManualPick = async (cand: RectifyMediaCandidate) => {
    if (!manualFinding) return;
    setPickSubmitting(true);
    try {
      const res = await apiRequest<{ ok: boolean; msg: string }>('/api/audit/finding/queue-rectify', {
        method: 'POST',
        body: JSON.stringify({
          findingId: manualFinding.id,
          tmdbId: cand.tmdb_id,
          mediaType: cand.media_type,
          title: cand.title,
          year: cand.year,
        }),
      });
      onToast(res.msg);
      setManualFinding(null);
      await fetchState(true);
    } catch (err) {
      onToast((err as Error).message, 'error');
    } finally {
      setPickSubmitting(false);
    }
  };

  const generateReadOnlyReport = useCallback(
    async (focusVal: string, includeDiagVal: boolean) => {
      setReportLoading(true);
      setReportCopied(false);
      try {
        const qs = new URLSearchParams();
        if (focusVal.trim()) qs.set('focus', focusVal.trim());
        qs.set('includeDiagnostics', includeDiagVal ? '1' : '0');
        const res = await apiRequest<{
          ok: boolean;
          generatedAt: number;
          focusKeyword: string;
          fileNameBase: string;
          markdown: string;
          json: Record<string, unknown>;
        }>(`/api/audit/report?${qs.toString()}`);
        setReportData(res);
      } catch (err) {
        onToast(`生成只读报告失败：${(err as Error).message}`, 'error');
      } finally {
        setReportLoading(false);
      }
    },
    [onToast]
  );

  const openReadOnlyReport = () => {
    setReportOpen(true);
    void generateReadOnlyReport(reportFocus, reportIncludeDiag);
  };

  const handleCopyReportMarkdown = async () => {
    if (!reportData?.markdown) return;
    const res = await copyTextToClipboard(reportData.markdown);
    if (res.ok) {
      setReportCopied(true);
      onToast('已复制脱敏 Markdown 自检报告，可直接粘贴用于排障');
      window.setTimeout(() => setReportCopied(false), 2000);
    } else {
      onToast('复制失败，请手动选中文本框复制或直接下载 .md 文档', 'error');
    }
  };

  const handleDownloadReportFile = (fmt: 'md' | 'json') => {
    if (!reportData) return;
    const content =
      fmt === 'json' ? JSON.stringify(reportData.json, null, 2) : reportData.markdown;
    const mime =
      fmt === 'json' ? 'application/json;charset=utf-8' : 'text/markdown;charset=utf-8';
    const blob = new Blob([content], { type: mime });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${reportData.fileNameBase}.${fmt}`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
    onToast(`已下载 ${reportData.fileNameBase}.${fmt}`);
  };

  const filteredFindings = useMemo(() => {
    const list = state?.findings || [];
    const kw = keyword.trim().toLowerCase();
    return list.filter((f) => {
      if (statusFilter === 'open' && f.status !== 'open') return false;
      if (statusFilter === 'high' && !(f.status === 'open' && f.severity === 'high')) return false;
      if (statusFilter === 'queued_rectify' && f.status !== 'queued_rectify') return false;
      if (statusFilter === 'ignored' && f.status !== 'ignored') return false;
      if (kw) {
        const hay = `${f.title} ${f.currentPath} ${f.detail} ${f.aiReason || ''} ${
          f.recommendation?.title || ''
        }`.toLowerCase();
        if (!hay.includes(kw)) return false;
      }
      return true;
    });
  }, [state?.findings, statusFilter, keyword]);

  const progress = state?.progress;
  const stats = state?.stats;
  const pct =
    progress && progress.targetEntities > 0
      ? Math.min(100, Math.round((progress.processedEntities / progress.targetEntities) * 100))
      : progress?.status === 'completed'
        ? 100
        : 0;

  return (
    <div className="space-y-4">
      {/* Control surface */}
      <div className="space-y-3 border-b border-slate-200 pb-4 dark:border-slate-800">
        <div className="flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
          <div className="space-y-1">
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-slate-600 dark:text-slate-400">
              <span className="font-medium text-slate-900 dark:text-slate-100">
                离线双库巡检 · 零 115 接口消耗
              </span>
              <span aria-hidden="true">·</span>
              <span>
                当前模式：{state?.serverMode === 'pure_standalone' ? '独立片库模式' : 'Emby 反代模式'}
              </span>
              <span aria-hidden="true">·</span>
              <span className="font-mono text-[11px] text-slate-500 dark:text-slate-400">
                {state?.effectiveProfileReason || '自动识别模型档位'}
              </span>
            </div>
            <p className="text-[11px] text-slate-500 dark:text-slate-400">
              直接对比本地 115 信息库与媒体库索引：首次全量分批建立指纹水印，后续增量仅核验新增或变动目录；AI 发现疑似错片后自动经 TMDB 二次锚定防幻觉。
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2 shrink-0">
            {isRunning ? (
              <button
                type="button"
                disabled={stopping}
                onClick={handleStop}
                className="inline-flex items-center gap-1.5 rounded-lg border border-amber-300 bg-amber-50 px-3.5 py-2 text-xs font-medium text-amber-800 hover:bg-amber-100 disabled:opacity-50 whitespace-nowrap dark:border-amber-700 dark:bg-amber-950/40 dark:text-amber-300"
              >
                <Pause className="h-3.5 w-3.5" />
                {stopping ? '暂停中…' : '暂停（保留已检进度）'}
              </button>
            ) : (
              <button
                type="button"
                disabled={starting || loading}
                onClick={handleStart}
                className="inline-flex items-center gap-1.5 rounded-lg bg-slate-900 px-4 py-2 text-xs font-medium text-white hover:bg-slate-800 disabled:opacity-50 whitespace-nowrap dark:bg-sky-600 dark:hover:bg-sky-500"
              >
                {starting ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Play className="h-3.5 w-3.5" />}
                {mode === 'full' ? '开始全量分批自检' : '开始增量自检'}
              </button>
            )}

            <button
              type="button"
              onClick={openReadOnlyReport}
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50 hover:text-slate-900 whitespace-nowrap dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800"
            >
              <FileText className="h-3.5 w-3.5" />
              导出只读报告
            </button>

            <button
              type="button"
              disabled={isRunning || resetting}
              onClick={handleResetWatermarks}
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs font-medium text-slate-600 hover:bg-slate-50 hover:text-slate-900 disabled:opacity-50 whitespace-nowrap dark:border-slate-700 dark:bg-slate-900 dark:text-slate-300 dark:hover:bg-slate-800"
            >
              <RotateCcw className="h-3.5 w-3.5" />
              重置水印
            </button>
          </div>
        </div>

        {/* Strategy selectors: Scan mode + AI scope + Model Profile + On-demand tools/web search */}
        <div className="grid gap-3 pt-1 md:grid-cols-2 xl:grid-cols-4">
          <div className="space-y-1.5">
            <span className="text-[11px] font-medium text-slate-500 dark:text-slate-400">扫描方式</span>
            <div className="grid grid-cols-2 gap-1 rounded-lg bg-slate-100 p-1 dark:bg-slate-800/80">
              {(
                [
                  { id: 'incremental', label: '增量扫描' },
                  { id: 'full', label: '全量分批' },
                ] as const
              ).map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  disabled={isRunning}
                  onClick={() => setMode(opt.id)}
                  className={`rounded-md px-2.5 py-1.5 text-xs font-medium transition-colors whitespace-nowrap ${
                    mode === opt.id
                      ? 'bg-white text-slate-900 shadow-xs dark:bg-slate-900 dark:text-slate-50'
                      : 'text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-100'
                  }`}
                >
                  {opt.label}
                </button>
              ))}
            </div>
          </div>

          <div className="space-y-1.5">
            <span className="text-[11px] font-medium text-slate-500 dark:text-slate-400">AI 辅助纠错范围</span>
            <div className="grid grid-cols-3 gap-1 rounded-lg bg-slate-100 p-1 dark:bg-slate-800/80">
              {(
                [
                  { id: 'off', label: '纯规则' },
                  { id: 'suspects_only', label: '疑似项' },
                  { id: 'all_batches', label: '全库深度' },
                ] as const
              ).map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  disabled={isRunning}
                  onClick={() => setAiMode(opt.id)}
                  className={`rounded-md px-2 py-1.5 text-xs font-medium transition-colors whitespace-nowrap ${
                    aiMode === opt.id
                      ? 'bg-white text-slate-900 shadow-xs dark:bg-slate-900 dark:text-slate-50'
                      : 'text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-100'
                  }`}
                >
                  {opt.label}
                </button>
              ))}
            </div>
          </div>

          <div className="space-y-1.5">
            <span className="text-[11px] font-medium text-slate-500 dark:text-slate-400">
              模型档位（自动 / 手动切换）
            </span>
            <div className="grid grid-cols-3 gap-1 rounded-lg bg-slate-100 p-1 dark:bg-slate-800/80">
              {(
                [
                  { id: 'auto', label: '自动' },
                  { id: 'small', label: '小模型' },
                  { id: 'large', label: '大模型' },
                ] as const
              ).map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  disabled={isRunning || aiMode === 'off'}
                  onClick={() => setProfileOverride(opt.id)}
                  className={`rounded-md px-2 py-1.5 text-xs font-medium transition-colors whitespace-nowrap disabled:opacity-45 ${
                    profileOverride === opt.id
                      ? 'bg-white text-slate-900 shadow-xs dark:bg-slate-900 dark:text-slate-50'
                      : 'text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-100'
                  }`}
                >
                  {opt.label}
                </button>
              ))}
            </div>
          </div>

          <div className="space-y-1.5">
            <span className="text-[11px] font-medium text-slate-500 dark:text-slate-400">
              按需工具与联网查证
            </span>
            <label className="flex cursor-pointer items-center justify-between gap-2 rounded-lg border border-slate-200 bg-slate-50/70 px-3 py-1.5 text-xs dark:border-slate-800 dark:bg-slate-950/40">
              <span className="truncate text-slate-700 dark:text-slate-300">
                允许调用 TMDB / 联网
              </span>
              <input
                type="checkbox"
                disabled={isRunning || aiMode === 'off'}
                checked={allowTools}
                onChange={(e) => setAllowTools(e.target.checked)}
                className="h-4 w-4 rounded border-slate-300 text-sky-600 focus:ring-sky-500"
              />
            </label>
          </div>
        </div>

        {/* Quiet inline metadata explaining current AI & search setup */}
        <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-slate-500 dark:text-slate-400">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
            <span>
              模型：<strong className="font-mono font-medium text-slate-700 dark:text-slate-300">{cfg.llm_model || '未配置'}</strong>
            </span>
            <span aria-hidden="true">·</span>
            <span>
              联网源：{SEARCH_PROVIDER_LABELS[cfg.llm_search_provider || 'builtin'] || '内置免 Key'}
            </span>
            <span aria-hidden="true">·</span>
            <span>
              小模型每批 15 条省上下文，大模型每批 30 条支持多轮按需检索
            </span>
          </div>
          {onNavigateAiSettings && (
            <button
              type="button"
              onClick={onNavigateAiSettings}
              className="text-sky-600 hover:text-sky-700 hover:underline whitespace-nowrap dark:text-sky-400 dark:hover:text-sky-300"
            >
              配置模型与搜索引擎 →
            </button>
          )}
        </div>
      </div>

      {/* 4-column flat summary strip */}
      <div className="grid grid-cols-2 divide-y divide-slate-200 rounded-lg border border-slate-200 bg-slate-50/50 sm:grid-cols-4 sm:divide-x sm:divide-y-0 dark:divide-slate-800 dark:border-slate-800 dark:bg-slate-950/30">
        <div className="px-3.5 py-2.5">
          <div className="text-[11px] text-slate-500 dark:text-slate-400">115 信息库索引</div>
          <div className="mt-0.5 font-mono text-sm font-semibold tabular-nums text-slate-900 dark:text-slate-100">
            {stats?.cloud115Folders ?? 0} 目录
          </div>
          <div className="font-mono text-[11px] tabular-nums text-slate-500 dark:text-slate-400">
            {stats?.cloud115Files ?? 0} 个文件记录
          </div>
        </div>
        <div className="px-3.5 py-2.5">
          <div className="text-[11px] text-slate-500 dark:text-slate-400">
            {state?.serverMode === 'pure_standalone' ? '独立云端片库' : 'Emby 媒体库缓存'}
          </div>
          <div className="mt-0.5 font-mono text-sm font-semibold tabular-nums text-slate-900 dark:text-slate-100">
            {stats?.libraryItems ?? 0} 条目
          </div>
          <div className="text-[11px] text-slate-500 dark:text-slate-400">参与双库对齐核验</div>
        </div>
        <div className="px-3.5 py-2.5">
          <div className="text-[11px] text-slate-500 dark:text-slate-400">增量指纹水印</div>
          <div className="mt-0.5 font-mono text-sm font-semibold tabular-nums text-slate-900 dark:text-slate-100">
            {stats?.watermarkTotal ?? 0} 已检
          </div>
          <div className="font-mono text-[11px] tabular-nums text-slate-500 dark:text-slate-400">
            白名单忽略 {stats?.watermarkIgnored ?? 0} 项
          </div>
        </div>
        <div className="px-3.5 py-2.5">
          <div className="text-[11px] text-slate-500 dark:text-slate-400">待处理异常</div>
          <div
            className={`mt-0.5 font-mono text-sm font-semibold tabular-nums ${
              (stats?.highFindings ?? 0) > 0
                ? 'text-rose-600 dark:text-rose-400'
                : (stats?.openFindings ?? 0) > 0
                  ? 'text-amber-600 dark:text-amber-400'
                  : 'text-emerald-600 dark:text-emerald-400'
            }`}
          >
            {stats?.openFindings ?? 0} 条
          </div>
          <div className="font-mono text-[11px] tabular-nums text-slate-500 dark:text-slate-400">
            高危 {stats?.highFindings ?? 0} · 已入矫正 {stats?.queuedFindings ?? 0}
          </div>
        </div>
      </div>

      {/* Progress / last run banner */}
      {progress && (
        <div className="space-y-2 rounded-lg border border-slate-200 bg-white px-3.5 py-3 dark:border-slate-800 dark:bg-slate-950/40">
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
            <div className="flex min-w-0 items-center gap-2">
              {isRunning && <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-sky-600 dark:text-sky-400" />}
              <span className="font-medium text-slate-800 dark:text-slate-200">{progress.lastMessage}</span>
            </div>
            {progress.updatedAt > 0 && (
              <span className="font-mono text-[11px] tabular-nums text-slate-400 shrink-0">
                {formatDateTime(progress.updatedAt)}
              </span>
            )}
          </div>
          {(isRunning || progress.targetEntities > 0) && (
            <>
              <div className="h-1.5 w-full overflow-hidden rounded-full bg-slate-100 dark:bg-slate-800">
                <div
                  className={`h-full transition-all duration-300 ${
                    progress.status === 'error'
                      ? 'bg-rose-500'
                      : progress.status === 'paused'
                        ? 'bg-amber-500'
                        : 'bg-sky-600 dark:bg-sky-400'
                  }`}
                  style={{ width: `${pct}%` }}
                />
              </div>
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1 font-mono text-[11px] tabular-nums text-slate-500 dark:text-slate-400">
                <span>
                  批次 {progress.currentBatch}/{progress.totalBatches || 1}
                </span>
                <span aria-hidden="true">·</span>
                <span>
                  已扫 {progress.processedEntities}/{progress.targetEntities}
                </span>
                <span aria-hidden="true">·</span>
                <span>跳过未变 {progress.skippedByWatermark}</span>
                {progress.aiReviewedCount > 0 && (
                  <>
                    <span aria-hidden="true">·</span>
                    <span>AI 复核 {progress.aiReviewedCount}</span>
                  </>
                )}
                {progress.aiToolCallsCount > 0 && (
                  <>
                    <span aria-hidden="true">·</span>
                    <span>工具/联网 {progress.aiToolCallsCount} 次</span>
                  </>
                )}
              </div>
            </>
          )}
        </div>
      )}

      {/* Filter toolbar */}
      <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex flex-wrap items-center gap-1 rounded-lg bg-slate-100 p-1 dark:bg-slate-800/80">
          {(
            [
              { id: 'open', label: `待处理 (${stats?.openFindings ?? 0})` },
              { id: 'high', label: `高危 (${stats?.highFindings ?? 0})` },
              { id: 'queued_rectify', label: `已推入矫正 (${stats?.queuedFindings ?? 0})` },
              { id: 'ignored', label: `已忽略 (${stats?.ignoredFindings ?? 0})` },
              { id: 'all', label: `全部 (${state?.findings.length ?? 0})` },
            ] as const
          ).map((f) => (
            <button
              key={f.id}
              type="button"
              onClick={() => setStatusFilter(f.id)}
              className={`rounded-md px-2.5 py-1 text-xs font-medium transition-colors whitespace-nowrap ${
                statusFilter === f.id
                  ? 'bg-white text-slate-900 shadow-xs dark:bg-slate-900 dark:text-slate-50'
                  : 'text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-100'
              }`}
            >
              {f.label}
            </button>
          ))}
        </div>

        <div className="flex items-center gap-2">
          <div className="relative flex-1 sm:w-56">
            <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-400" />
            <input
              value={keyword}
              onChange={(e) => setKeyword(e.target.value)}
              placeholder="筛选片名、路径或原因…"
              className="w-full rounded-lg border border-slate-200 bg-white py-1.5 pl-8 pr-3 text-xs text-slate-800 placeholder:text-slate-400 focus:border-sky-500 focus:outline-none dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100"
            />
          </div>
          <button
            type="button"
            onClick={() => void fetchState(false)}
            className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-600 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-300"
            title="刷新自检结果"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
          </button>
        </div>
      </div>

      {/* Findings list */}
      {loading && !state ? (
        <div className="space-y-2">
          {[0, 1, 2].map((i) => (
            <div key={i} className="h-16 animate-pulse rounded-lg bg-slate-100 dark:bg-slate-800/60" />
          ))}
        </div>
      ) : filteredFindings.length === 0 ? (
        <div className="rounded-lg border border-dashed border-slate-200 px-4 py-8 text-center dark:border-slate-800">
          <p className="text-xs font-medium text-slate-700 dark:text-slate-300">
            {statusFilter === 'open'
              ? '当前没有待处理的功能性异常'
              : '当前筛选条件下暂无记录'}
          </p>
          <p className="mt-1 text-[11px] text-slate-500 dark:text-slate-400">
            {(stats?.cloud115Folders ?? 0) === 0 && (stats?.libraryItems ?? 0) === 0
              ? '请先在「网盘与分类路径」或「媒体库」中同步 115 信息库 / Emby 媒体库，再运行全量自检。'
              : '可点击上方「开始全量分批自检」或「开始增量自检」刷新核验结果。'}
          </p>
        </div>
      ) : (
        <div className="divide-y divide-slate-200 rounded-lg border border-slate-200 bg-white dark:divide-slate-800 dark:border-slate-800 dark:bg-slate-950/30">
          {filteredFindings.map((f) => {
            const sevColor =
              f.severity === 'high'
                ? 'text-rose-600 dark:text-rose-400'
                : f.severity === 'medium'
                  ? 'text-amber-600 dark:text-amber-400'
                  : 'text-slate-500 dark:text-slate-400';
            const sevLabel = f.severity === 'high' ? '高危' : f.severity === 'medium' ? '中危' : '提示';
            const sourceLabel =
              f.detectedBy === 'rule+ai' ? '规则 + AI 复核' : f.detectedBy === 'ai' ? 'AI 语义发现' : '规则体检';
            const isBusy = busyFindingId === f.id;

            return (
              <div key={f.id} className="space-y-2 px-4 py-3 text-xs">
                <div className="flex flex-col gap-2 lg:flex-row lg:items-start lg:justify-between">
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
                      <span className={`font-semibold ${sevColor}`}>[{sevLabel}]</span>
                      <span className="font-semibold text-slate-900 dark:text-slate-100">{f.title}</span>
                      <span aria-hidden="true" className="text-slate-300 dark:text-slate-700">·</span>
                      <span className="text-slate-600 dark:text-slate-400">
                        {CATEGORY_LABELS[f.category] || f.category}
                      </span>
                      <span aria-hidden="true" className="text-slate-300 dark:text-slate-700">·</span>
                      <span className="text-[11px] text-slate-500 dark:text-slate-400">{sourceLabel}</span>
                      {f.status === 'queued_rectify' && (
                        <>
                          <span aria-hidden="true" className="text-slate-300 dark:text-slate-700">·</span>
                          <span className="font-medium text-emerald-600 dark:text-emerald-400">已推入矫正清单</span>
                        </>
                      )}
                      {f.status === 'ignored' && (
                        <>
                          <span aria-hidden="true" className="text-slate-300 dark:text-slate-700">·</span>
                          <span className="text-slate-400">已加入白名单忽略</span>
                        </>
                      )}
                    </div>

                    <div className="font-mono text-[11px] break-all text-slate-500 dark:text-slate-400">
                      {f.currentPath}
                      {f.boundTmdbId ? ` · 当前绑定 tmdb-${f.boundTmdbId}` : ''}
                      {typeof f.videoCount === 'number' && f.videoCount > 0 ? ` · ${f.videoCount} 个视频` : ''}
                    </div>

                    <p className="leading-relaxed text-slate-700 dark:text-slate-300">{f.detail}</p>

                    {f.aiReason && f.aiReason !== f.detail && (
                      <div className="flex items-start gap-1.5 text-[11px] text-sky-700 dark:text-sky-300">
                        <Sparkles className="mt-0.5 h-3 w-3 shrink-0" />
                        <span>
                          AI 判词：{f.aiReason}
                          {typeof f.aiConfidence === 'number'
                            ? `（置信度 ${Math.round(f.aiConfidence * 100)}%）`
                            : ''}
                        </span>
                      </div>
                    )}

                    {f.aiToolsUsed && f.aiToolsUsed.length > 0 && (
                      <div className="font-mono text-[11px] text-slate-400 dark:text-slate-500">
                        按需查证：{f.aiToolsUsed.join(' · ')}
                      </div>
                    )}

                    {f.recommendation && (
                      <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 pt-0.5 text-[11px] text-emerald-700 dark:text-emerald-400">
                        <ArrowRight className="h-3 w-3 shrink-0" />
                        <span className="font-medium">
                          推荐修正：《{f.recommendation.title}
                          {f.recommendation.year ? ` (${f.recommendation.year})` : ''}》
                          {f.recommendation.tmdbId > 0 ? ` {tmdb-${f.recommendation.tmdbId}}` : ''}
                        </span>
                        <span aria-hidden="true">·</span>
                        <span className="text-slate-500 dark:text-slate-400">
                          {f.recommendation.verifiedByTmdb ? '已通过 TMDB 实时二次核验' : '豆瓣/Bangumi 核验'}
                        </span>
                        {f.recommendation.targetPath && (
                          <>
                            <span aria-hidden="true">·</span>
                            <span className="font-mono text-slate-500 dark:text-slate-400 break-all">
                              {f.recommendation.targetPath}
                            </span>
                          </>
                        )}
                      </div>
                    )}
                  </div>

                  {/* Row actions */}
                  <div className="flex flex-wrap items-center gap-1.5 shrink-0">
                    {f.status === 'open' && f.recommendation && (
                      <button
                        type="button"
                        disabled={isBusy}
                        onClick={() => void handleQueueRecommendation(f)}
                        className="inline-flex items-center gap-1 rounded-lg bg-slate-900 px-2.5 py-1.5 text-xs font-medium text-white hover:bg-slate-800 disabled:opacity-50 whitespace-nowrap dark:bg-sky-600 dark:hover:bg-sky-500"
                      >
                        <Check className="h-3.5 w-3.5" />
                        采纳入矫正
                      </button>
                    )}

                    {f.status !== 'ignored' && (
                      <button
                        type="button"
                        disabled={isBusy}
                        onClick={() => openManualPick(f)}
                        className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50 whitespace-nowrap dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800"
                      >
                        <Wrench className="h-3.5 w-3.5" />
                        手动选片
                      </button>
                    )}

                    {f.status === 'ignored' ? (
                      <button
                        type="button"
                        disabled={isBusy}
                        onClick={() => void handleIgnoreToggle(f, false)}
                        className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-600 hover:bg-slate-50 disabled:opacity-50 whitespace-nowrap dark:border-slate-700 dark:bg-slate-900 dark:text-slate-300"
                      >
                        恢复关注
                      </button>
                    ) : (
                      <button
                        type="button"
                        disabled={isBusy}
                        onClick={() => void handleIgnoreToggle(f, true)}
                        className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-500 hover:bg-slate-50 hover:text-slate-800 disabled:opacity-50 whitespace-nowrap dark:border-slate-700 dark:bg-slate-900 dark:text-slate-400 dark:hover:text-slate-200"
                      >
                        <EyeOff className="h-3.5 w-3.5" />
                        忽略
                      </button>
                    )}
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      )}

      {/* Lightweight manual pick modal bound to this specific finding */}
      {manualFinding && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/60 p-4 backdrop-blur-xs"
          onClick={() => !pickSubmitting && setManualFinding(null)}
        >
          <div
            className="flex max-h-[85vh] w-full max-w-2xl flex-col overflow-hidden rounded-xl border border-slate-200 bg-white shadow-xl dark:border-slate-800 dark:bg-slate-900"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between gap-3 border-b border-slate-200 px-5 py-3.5 dark:border-slate-800">
              <div className="min-w-0">
                <h4 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                  手动指定目标影片并推入矫正
                </h4>
                <p className="mt-0.5 truncate font-mono text-[11px] text-slate-500 dark:text-slate-400">
                  {manualFinding.currentPath}
                </p>
              </div>
              <button
                type="button"
                onClick={() => setManualFinding(null)}
                className="rounded-lg p-1.5 text-slate-400 hover:bg-slate-100 hover:text-slate-700 dark:hover:bg-slate-800 dark:hover:text-slate-200"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="space-y-3 overflow-y-auto p-5">
              <form
                className="flex gap-2"
                onSubmit={(e) => {
                  e.preventDefault();
                  void runManualSearch(pickQuery);
                }}
              >
                <input
                  value={pickQuery}
                  onChange={(e) => setPickQuery(e.target.value)}
                  placeholder="输入片名、原名或直接输入 TMDB ID（如 37854）"
                  className="flex-1 rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs text-slate-900 focus:border-sky-500 focus:outline-none dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100"
                />
                <button
                  type="submit"
                  disabled={pickSearching}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-slate-900 px-4 py-2 text-xs font-medium text-white hover:bg-slate-800 disabled:opacity-50 whitespace-nowrap dark:bg-sky-600 dark:hover:bg-sky-500"
                >
                  {pickSearching ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Search className="h-3.5 w-3.5" />}
                  检索
                </button>
              </form>

              {pickSearching ? (
                <div className="py-8 text-center text-xs text-slate-500">正在检索 TMDB / 订阅 / 中文影视库…</div>
              ) : pickCandidates.length === 0 ? (
                <div className="rounded-lg border border-dashed border-slate-200 py-8 text-center text-xs text-slate-500 dark:border-slate-800">
                  暂无匹配结果，可尝试输入官方译名、英文原名或纯数字 TMDB ID
                </div>
              ) : (
                <div className="divide-y divide-slate-200 rounded-lg border border-slate-200 dark:divide-slate-800 dark:border-slate-800">
                  {pickCandidates.map((c) => (
                    <div
                      key={`${c.source}:${c.media_type}:${c.tmdb_id}:${c.title}`}
                      className="flex items-center justify-between gap-3 px-3.5 py-2.5 text-xs hover:bg-slate-50 dark:hover:bg-slate-800/40"
                    >
                      <div className="min-w-0 flex-1 space-y-0.5">
                        <div className="flex flex-wrap items-baseline gap-x-2">
                          <span className="font-semibold text-slate-900 dark:text-slate-100">
                            {c.title}
                            {c.year ? ` (${c.year})` : ''}
                          </span>
                          <span className="font-mono text-[11px] text-slate-500">
                            {c.media_type === 'movie' ? '电影' : '剧集'}
                            {c.tmdb_id > 0 ? ` · tmdb-${c.tmdb_id}` : ''}
                            {' · '}
                            {c.source === 'sub' ? '已有订阅' : c.source === 'domestic' ? '豆瓣/Bangumi' : 'TMDB'}
                          </span>
                        </div>
                        {c.original_title && (
                          <div className="truncate text-[11px] text-slate-500 dark:text-slate-400">
                            原名/别名：{c.original_title}
                          </div>
                        )}
                        {c.canonicalShowDir && (
                          <div className="truncate font-mono text-[11px] text-emerald-700 dark:text-emerald-400">
                            目标：{c.predictedCategoryFolder}/{c.predictedSubCategory}/{c.canonicalShowDir}
                          </div>
                        )}
                      </div>
                      <button
                        type="button"
                        disabled={pickSubmitting}
                        onClick={() => void handleConfirmManualPick(c)}
                        className="inline-flex items-center gap-1 rounded-lg bg-slate-900 px-3 py-1.5 text-xs font-medium text-white hover:bg-slate-800 disabled:opacity-50 whitespace-nowrap dark:bg-sky-600 dark:hover:bg-sky-500"
                      >
                        选定并入矫正
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </div>

            <div className="flex items-center justify-between border-t border-slate-200 px-5 py-2.5 text-[11px] text-slate-500 dark:border-slate-800 dark:text-slate-400">
              <span className="flex items-center gap-1.5">
                <AlertTriangle className="h-3.5 w-3.5 text-amber-500" />
                仅加入待执行矫正清单，不会立即改动网盘文件
              </span>
              <button
                type="button"
                onClick={() => setManualFinding(null)}
                className="text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-100"
              >
                关闭
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Read-Only Self-Check Report preview / copy / export modal */}
      {reportOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/60 p-4 backdrop-blur-xs"
          onClick={() => setReportOpen(false)}
        >
          <div
            className="flex max-h-[88vh] w-full max-w-3xl flex-col overflow-hidden rounded-xl border border-slate-200 bg-white shadow-xl dark:border-slate-800 dark:bg-slate-900"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between gap-3 border-b border-slate-200 px-5 py-3.5 dark:border-slate-800">
              <div className="min-w-0">
                <h4 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                  只读功能自检与排障报告（已自动脱敏）
                </h4>
                <p className="mt-0.5 text-[11px] text-slate-500 dark:text-slate-400">
                  汇总系统模式、双库索引、异常清单、待确认/定时任务状态与近期告警日志，可直接复制或导出文档发给开发者/AI 排障
                </p>
              </div>
              <button
                type="button"
                onClick={() => setReportOpen(false)}
                className="rounded-lg p-1.5 text-slate-400 hover:bg-slate-100 hover:text-slate-700 dark:hover:bg-slate-800 dark:hover:text-slate-200"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="border-b border-slate-100 px-5 py-3 dark:border-slate-800/80">
              <form
                className="flex flex-col gap-2.5 sm:flex-row sm:items-center"
                onSubmit={(e) => {
                  e.preventDefault();
                  void generateReadOnlyReport(reportFocus, reportIncludeDiag);
                }}
              >
                <input
                  value={reportFocus}
                  onChange={(e) => setReportFocus(e.target.value)}
                  placeholder="定向追踪关键词（可选，如输入「海贼王」可追加该片全链路明细）"
                  className="flex-1 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs text-slate-900 placeholder:text-slate-400 focus:border-sky-500 focus:outline-none dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100"
                />
                <label className="inline-flex cursor-pointer items-center gap-1.5 text-xs text-slate-600 whitespace-nowrap dark:text-slate-300">
                  <input
                    type="checkbox"
                    checked={reportIncludeDiag}
                    onChange={(e) => setReportIncludeDiag(e.target.checked)}
                    className="h-3.5 w-3.5 rounded border-slate-300 text-sky-600"
                  />
                  附带环境连通探测
                </label>
                <button
                  type="submit"
                  disabled={reportLoading}
                  className="inline-flex items-center justify-center gap-1.5 rounded-lg bg-slate-900 px-3.5 py-1.5 text-xs font-medium text-white hover:bg-slate-800 disabled:opacity-50 whitespace-nowrap dark:bg-sky-600 dark:hover:bg-sky-500"
                >
                  {reportLoading ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <RefreshCw className="h-3.5 w-3.5" />}
                  {reportLoading ? '生成中…' : '重新生成'}
                </button>
              </form>
            </div>

            <div className="flex-1 overflow-y-auto bg-slate-50/70 p-4 dark:bg-slate-950/60">
              {reportLoading && !reportData ? (
                <div className="flex items-center justify-center gap-2 py-12 text-xs text-slate-500">
                  <Loader2 className="h-4 w-4 animate-spin" />
                  正在汇总双库索引、异常清单与运行日志…
                </div>
              ) : reportData ? (
                <pre className="whitespace-pre-wrap break-words font-mono text-[11px] leading-relaxed text-slate-800 dark:text-slate-200">
                  {reportData.markdown}
                </pre>
              ) : (
                <div className="py-12 text-center text-xs text-slate-500">点击上方「重新生成」获取最新报告</div>
              )}
            </div>

            <div className="flex flex-col gap-2 border-t border-slate-200 px-5 py-3 sm:flex-row sm:items-center sm:justify-between dark:border-slate-800">
              <div className="font-mono text-[11px] tabular-nums text-slate-500 dark:text-slate-400">
                {reportData
                  ? `纯只读 · 已脱敏凭据 · ${reportData.markdown.length} 字符`
                  : '纯只读快照，不改动任何云端或本地文件'}
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  disabled={!reportData || reportLoading}
                  onClick={() => void handleCopyReportMarkdown()}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-slate-900 px-3.5 py-1.5 text-xs font-medium text-white hover:bg-slate-800 disabled:opacity-50 whitespace-nowrap dark:bg-sky-600 dark:hover:bg-sky-500"
                >
                  {reportCopied ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
                  {reportCopied ? '已复制 Markdown' : '一键复制 Markdown'}
                </button>
                <button
                  type="button"
                  disabled={!reportData || reportLoading}
                  onClick={() => handleDownloadReportFile('md')}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50 whitespace-nowrap dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800"
                >
                  <Download className="h-3.5 w-3.5" />
                  下载 .md
                </button>
                <button
                  type="button"
                  disabled={!reportData || reportLoading}
                  onClick={() => handleDownloadReportFile('json')}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50 whitespace-nowrap dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800"
                >
                  <Download className="h-3.5 w-3.5" />
                  下载 .json
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
