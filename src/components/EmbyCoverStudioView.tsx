import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Check,
  Clock,
  Download,
  ImagePlus,
  Layers,
  Palette,
  Pin,
  Play,
  RefreshCw,
  RotateCcw,
  Save,
  Shuffle,
  Sliders,
  Sparkles,
  Trash2,
  Type,
  Upload,
} from 'lucide-react';
import { apiRequest, formatDateTime } from '../lib/api';
import {
  COVER_BACKGROUND_OPTIONS,
  COVER_COLOR_PALETTES,
  COVER_FONT_OPTIONS,
  COVER_HEIGHT,
  COVER_LAYOUT_OPTIONS,
  COVER_PRESETS,
  COVER_TEXTURE_OPTIONS,
  COVER_TITLE_POS_OPTIONS,
  COVER_TITLE_STYLE_OPTIONS,
  COVER_WIDTH,
  createDefaultRecipe,
  createRandomModularRecipe,
  renderEmbyCoverToCanvas,
} from '../lib/embyCoverRenderer';
import type {
  EmbyCoverPosterSort,
  EmbyCoverRecipe,
  EmbyLibraryViewInfo,
  SafeConfig,
} from '../types/cloudsub';

interface EmbyCoverStudioViewProps {
  cfg?: SafeConfig;
  onRefresh?: () => Promise<void>;
  onToast: (msg: string, tone?: 'info' | 'error') => void;
}

type InspectorTab = 'presets' | 'modules' | 'typography' | 'tuning';

export function EmbyCoverStudioView({ cfg, onRefresh, onToast }: EmbyCoverStudioViewProps) {
  const [views, setViews] = useState<EmbyLibraryViewInfo[]>([]);
  const [connected, setConnected] = useState(false);
  const [statusHint, setStatusHint] = useState('');
  const [loading, setLoading] = useState(true);
  const [sortBy, setSortBy] = useState<EmbyCoverPosterSort>('random');

  const [selectedLibId, setSelectedLibId] = useState('');
  const [recipes, setRecipes] = useState<Record<string, EmbyCoverRecipe>>({});
  const [customUploads, setCustomUploads] = useState<Record<string, string[]>>({});
  const [inspectorTab, setInspectorTab] = useState<InspectorTab>('presets');

  const [rendering, setRendering] = useState(false);
  const [saving, setSaving] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [batchProgress, setBatchProgress] = useState<{ current: number; total: number } | null>(null);
  const [coverBustMap, setCoverBustMap] = useState<Record<string, number>>({});

  // Scheduled automatic cover update settings
  const [autoEnable, setAutoEnable] = useState(Boolean(cfg?.cover_auto_enable));
  const [autoHours, setAutoHours] = useState<number>(Math.max(1, Number(cfg?.cover_auto_hours || 24)));
  const [autoSort, setAutoSort] = useState<EmbyCoverPosterSort>(cfg?.cover_auto_sort || 'random');
  const [savingAuto, setSavingAuto] = useState(false);
  const [runningAuto, setRunningAuto] = useState(false);

  useEffect(() => {
    if (!cfg) return;
    setAutoEnable(Boolean(cfg.cover_auto_enable));
    setAutoHours(Math.max(1, Number(cfg.cover_auto_hours || 24)));
    setAutoSort(cfg.cover_auto_sort || 'random');
  }, [cfg?.cover_auto_enable, cfg?.cover_auto_hours, cfg?.cover_auto_sort]);

  const handleSaveAutoSchedule = async () => {
    setSavingAuto(true);
    try {
      const res = await apiRequest<{ ok: boolean; msg: string }>('/api/settings', {
        method: 'POST',
        body: JSON.stringify({
          cover_auto_enable: autoEnable,
          cover_auto_hours: Math.max(1, Math.min(720, Math.round(Number(autoHours) || 24))),
          cover_auto_sort: autoSort,
        }),
      });
      onToast(
        autoEnable
          ? `已开启封面定时自动更新（每 ${Math.max(1, Math.round(Number(autoHours) || 24))} 小时刷新一次）`
          : res.msg || '已关闭封面定时自动更新'
      );
      if (onRefresh) await onRefresh();
    } catch (err) {
      onToast(`保存定时更新配置失败：${(err as Error).message}`, 'error');
    } finally {
      setSavingAuto(false);
    }
  };

  const handleRunAutoCoverNow = async () => {
    setRunningAuto(true);
    try {
      // Save current recipes first so the server-side auto renderer uses latest layout & styles
      if (Object.keys(recipes).length > 0) {
        await apiRequest('/api/emby/covers/recipes', {
          method: 'POST',
          body: JSON.stringify({ recipes }),
        }).catch(() => null);
      }
      const res = await apiRequest<{ ok: boolean; updated: number; totalViews: number; msg: string }>(
        '/api/emby/covers/auto-run',
        {
          method: 'POST',
          body: JSON.stringify({ sort: autoSort }),
        }
      );
      onToast(res.msg, res.ok ? 'info' : 'error');
      const nowTs = Date.now();
      const nextBust: Record<string, number> = {};
      for (const v of views) nextBust[v.id] = nowTs;
      setCoverBustMap((prev) => ({ ...prev, ...nextBust }));
      if (onRefresh) await onRefresh();
    } catch (err) {
      onToast(`后台更新封面失败：${(err as Error).message}`, 'error');
    } finally {
      setRunningAuto(false);
    }
  };

  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const loadViews = useCallback(
    async (sort: EmbyCoverPosterSort, keepSelection = true) => {
      setLoading(true);
      try {
        const res = await apiRequest<{
          ok: boolean;
          connected: boolean;
          views: EmbyLibraryViewInfo[];
          recipes: Record<string, Partial<EmbyCoverRecipe>>;
          msg?: string;
        }>(`/api/emby/covers/views?sort=${encodeURIComponent(sort)}`);

        const list = res.views || [];
        setViews(list);
        setConnected(Boolean(res.connected));
        setStatusHint(res.msg || '');

        setRecipes((prev) => {
          const next: Record<string, EmbyCoverRecipe> = {};
          list.forEach((v, idx) => {
            const base = createDefaultRecipe(v.name, v.collectionType, idx);
            const saved = res.recipes?.[v.id];
            const local = prev[v.id];
            next[v.id] = {
              ...base,
              ...(saved || {}),
              ...(local || {}),
              title: (local?.title ?? saved?.title ?? base.title) || v.name,
            };
          });
          return next;
        });

        setSelectedLibId((prevId) => {
          if (keepSelection && prevId && list.some((v) => v.id === prevId)) return prevId;
          return list[0]?.id || '';
        });
      } catch (err) {
        onToast(`读取 Emby 媒体库失败：${(err as Error).message}`, 'error');
      } finally {
        setLoading(false);
      }
    },
    [onToast]
  );

  useEffect(() => {
    void loadViews(sortBy, true);
  }, [sortBy, loadViews]);

  const activeView = useMemo(
    () => views.find((v) => v.id === selectedLibId) || views[0] || null,
    [views, selectedLibId]
  );

  const activeRecipe = useMemo<EmbyCoverRecipe | null>(() => {
    if (!activeView) return null;
    return recipes[activeView.id] || createDefaultRecipe(activeView.name, activeView.collectionType, 0);
  }, [activeView, recipes]);

  const updateRecipe = useCallback(
    (patch: Partial<EmbyCoverRecipe>) => {
      if (!activeView) return;
      setRecipes((prev) => {
        const cur = prev[activeView.id] || createDefaultRecipe(activeView.name, activeView.collectionType, 0);
        return {
          ...prev,
          [activeView.id]: { ...cur, ...patch },
        };
      });
    },
    [activeView]
  );

  // Live 1920x1080 Canvas render whenever active view, recipe, or custom uploads change
  useEffect(() => {
    if (!activeView || !activeRecipe || !canvasRef.current) return;
    let cancelled = false;
    setRendering(true);
    const canvas = canvasRef.current;
    renderEmbyCoverToCanvas({
      canvas,
      recipe: activeRecipe,
      posters: activeView.posters,
      itemCount: activeView.itemCount,
      customImageUrls: customUploads[activeView.id] || [],
    })
      .catch(() => {
        // Canvas draw errors are non-fatal
      })
      .finally(() => {
        if (!cancelled) setRendering(false);
      });
    return () => {
      cancelled = true;
    };
  }, [activeView, activeRecipe, customUploads]);

  const handleApplyStyleToAll = () => {
    if (!activeRecipe || views.length === 0) return;
    setRecipes((prev) => {
      const next: Record<string, EmbyCoverRecipe> = {};
      views.forEach((v, idx) => {
        const cur = prev[v.id] || createDefaultRecipe(v.name, v.collectionType, idx);
        next[v.id] = {
          ...cur,
          layout: activeRecipe.layout,
          background: activeRecipe.background,
          titlePosition: activeRecipe.titlePosition,
          titleStyle: activeRecipe.titleStyle,
          fontFamily: activeRecipe.fontFamily,
          texture: activeRecipe.texture,
          showCountBadge: activeRecipe.showCountBadge,
          posterRadius: activeRecipe.posterRadius,
          posterTilt: activeRecipe.posterTilt,
          posterShadow: activeRecipe.posterShadow,
          posterScale: activeRecipe.posterScale,
          scrimOpacity: activeRecipe.scrimOpacity,
          blurStrength: activeRecipe.blurStrength,
        };
      });
      return next;
    });
    onToast(`已将当前排版与底板风格套用到全部 ${views.length} 个媒体库（各自保留名称与配色）`);
  };

  const handleSaveRecipes = async (all = false) => {
    if (!activeView || !activeRecipe) return;
    setSaving(true);
    try {
      const payload = all ? { recipes } : { libraryId: activeView.id, recipe: activeRecipe };
      const res = await apiRequest<{ ok: boolean; msg: string }>('/api/emby/covers/recipes', {
        method: 'POST',
        body: JSON.stringify(payload),
      });
      onToast(res.msg || '封面方案已保存');
    } catch (err) {
      onToast(`保存失败：${(err as Error).message}`, 'error');
    } finally {
      setSaving(false);
    }
  };

  const handleDownloadPng = () => {
    if (!canvasRef.current || !activeView) return;
    try {
      const dataUrl = canvasRef.current.toDataURL('image/png');
      const a = document.createElement('a');
      a.href = dataUrl;
      const safeName = (activeRecipe?.title || activeView.name || 'emby-cover').replace(/[\\/:*?"<>|]/g, '_');
      a.download = `${safeName}_cover_1920x1080.png`;
      a.click();
      onToast(`已导出「${safeName}」高清 PNG (1920×1080)`);
    } catch (err) {
      onToast(`导出失败：${(err as Error).message}`, 'error');
    }
  };

  const handleUploadCurrent = async () => {
    if (!canvasRef.current || !activeView || !activeRecipe) return;
    if (activeView.isDemo) {
      onToast('当前为本地预览库，请先在「系统设置」配置 Emby 并读取真实媒体库后再推送', 'error');
      return;
    }
    setUploading(true);
    try {
      const dataUrl = canvasRef.current.toDataURL('image/png');
      const res = await apiRequest<{ ok: boolean; msg: string }>('/api/emby/covers/upload', {
        method: 'POST',
        body: JSON.stringify({
          libraryId: activeView.id,
          libraryName: activeView.name,
          imageBase64: dataUrl,
          mimeType: 'image/png',
        }),
      });
      // Also persist the recipe automatically on successful upload
      await apiRequest('/api/emby/covers/recipes', {
        method: 'POST',
        body: JSON.stringify({ libraryId: activeView.id, recipe: activeRecipe }),
      }).catch(() => {});
      setCoverBustMap((prev) => ({ ...prev, [activeView.id]: Date.now() }));
      onToast(res.msg || `已更新「${activeView.name}」的 Emby 媒体库封面`);
    } catch (err) {
      onToast(`上传失败：${(err as Error).message}`, 'error');
    } finally {
      setUploading(false);
    }
  };

  const handleBatchUploadAll = async () => {
    const realViews = views.filter((v) => !v.isDemo);
    if (realViews.length === 0) {
      onToast('尚未连接真实 Emby 媒体库，无法批量推送（可先下载高清 PNG 本地保存）', 'error');
      return;
    }
    setBatchProgress({ current: 0, total: realViews.length });
    const offscreen = document.createElement('canvas');
    offscreen.width = COVER_WIDTH;
    offscreen.height = COVER_HEIGHT;
    let okCount = 0;
    let lastErr = '';
    try {
      await apiRequest('/api/emby/covers/recipes', {
        method: 'POST',
        body: JSON.stringify({ recipes }),
      }).catch(() => {});

      for (let i = 0; i < realViews.length; i++) {
        const v = realViews[i];
        setBatchProgress({ current: i + 1, total: realViews.length });
        const rec = recipes[v.id] || createDefaultRecipe(v.name, v.collectionType, i);
        await renderEmbyCoverToCanvas({
          canvas: offscreen,
          recipe: rec,
          posters: v.posters,
          itemCount: v.itemCount,
          customImageUrls: customUploads[v.id] || [],
        });
        const dataUrl = offscreen.toDataURL('image/png');
        try {
          await apiRequest('/api/emby/covers/upload', {
            method: 'POST',
            body: JSON.stringify({
              libraryId: v.id,
              libraryName: v.name,
              imageBase64: dataUrl,
              mimeType: 'image/png',
            }),
          });
          okCount += 1;
          setCoverBustMap((prev) => ({ ...prev, [v.id]: Date.now() }));
        } catch (err) {
          lastErr = `${v.name}: ${(err as Error).message}`;
        }
      }
      if (okCount === realViews.length) {
        onToast(`批量推送完成：全部 ${okCount} 个 Emby 媒体库封面已更新`);
      } else {
        onToast(`批量推送完成：成功 ${okCount}/${realViews.length}${lastErr ? `（${lastErr}）` : ''}`, okCount > 0 ? 'info' : 'error');
      }
    } finally {
      setBatchProgress(null);
    }
  };

  const handleTogglePoster = (posterId: string) => {
    if (!activeView || !activeRecipe) return;
    const baseList =
      activeRecipe.selectedPosterIds.length > 0
        ? activeRecipe.selectedPosterIds
        : activeView.posters.slice(0, 9).map((p) => p.id);
    const exists = baseList.includes(posterId);
    let nextIds: string[];
    if (exists) {
      nextIds = baseList.filter((id) => id !== posterId);
      if (nextIds.length === 0) {
        onToast('至少保留 1 张海报用于画面合成', 'error');
        return;
      }
    } else {
      nextIds = [...baseList, posterId].slice(0, 9);
    }
    updateRecipe({ selectedPosterIds: nextIds });
  };

  const handlePinPosterFirst = (posterId: string) => {
    if (!activeView || !activeRecipe) return;
    const baseList =
      activeRecipe.selectedPosterIds.length > 0
        ? activeRecipe.selectedPosterIds
        : activeView.posters.slice(0, 9).map((p) => p.id);
    const nextIds = [posterId, ...baseList.filter((id) => id !== posterId)].slice(0, 9);
    updateRecipe({ selectedPosterIds: nextIds });
  };

  const handleLocalFileUpload = (e: React.ChangeEvent<HTMLInputElement>) => {
    if (!activeView) return;
    const files = Array.from(e.target.files || []).slice(0, 4);
    if (files.length === 0) return;
    files.forEach((file) => {
      if (!file.type.startsWith('image/')) return;
      const reader = new FileReader();
      reader.onload = () => {
        const result = typeof reader.result === 'string' ? reader.result : '';
        if (!result) return;
        setCustomUploads((prev) => ({
          ...prev,
          [activeView.id]: [result, ...(prev[activeView.id] || [])].slice(0, 6),
        }));
      };
      reader.readAsDataURL(file);
    });
    e.target.value = '';
  };

  const activeLayoutLabel =
    COVER_LAYOUT_OPTIONS.find((x) => x.id === activeRecipe?.layout)?.label || '';
  const activeBgLabel =
    COVER_BACKGROUND_OPTIONS.find((x) => x.id === activeRecipe?.background)?.label || '';

  const effectiveSelectedIds = useMemo(() => {
    if (!activeView || !activeRecipe) return [] as string[];
    return activeRecipe.selectedPosterIds.length > 0
      ? activeRecipe.selectedPosterIds
      : activeView.posters.slice(0, 9).map((p) => p.id);
  }, [activeView, activeRecipe]);

  return (
    <div className="space-y-5">
      {/* Top Library Bar */}
      <div className="rounded-xl border border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-900">
        <div className="flex flex-col gap-3 border-b border-slate-200 px-5 py-4 lg:flex-row lg:items-center lg:justify-between dark:border-slate-800">
          <div className="min-w-0">
            <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
              Emby 媒体库封面拼装工坊
            </h2>
            <p className="mt-0.5 text-xs text-slate-500 dark:text-slate-400">
              {statusHint || '自由拆分组合排版、底板、字体、配色与质感模块，实时预览 1920×1080 封面并一键推送到 Emby。'}
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2 shrink-0">
            <button
              type="button"
              disabled={loading}
              onClick={() => void loadViews(sortBy, true)}
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs font-medium text-slate-700 transition-colors hover:bg-slate-50 disabled:opacity-50 whitespace-nowrap dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
              刷新媒体库
            </button>
            <button
              type="button"
              disabled={!activeRecipe}
              onClick={() => activeRecipe && updateRecipe(createRandomModularRecipe(activeRecipe))}
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs font-medium text-slate-700 transition-colors hover:bg-slate-50 disabled:opacity-50 whitespace-nowrap dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700"
            >
              <Shuffle className="h-3.5 w-3.5" />
              随机拼装灵感
            </button>
            <button
              type="button"
              disabled={saving || !activeRecipe}
              onClick={() => void handleSaveRecipes(true)}
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs font-medium text-slate-700 transition-colors hover:bg-slate-50 disabled:opacity-50 whitespace-nowrap dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700"
            >
              <Save className="h-3.5 w-3.5" />
              {saving ? '保存中…' : '保存全部方案'}
            </button>
            <button
              type="button"
              disabled={Boolean(batchProgress) || !connected}
              onClick={() => void handleBatchUploadAll()}
              className="inline-flex items-center gap-1.5 rounded-lg bg-slate-900 px-3.5 py-2 text-xs font-medium text-white transition-colors hover:bg-slate-800 disabled:opacity-50 whitespace-nowrap dark:bg-sky-600 dark:hover:bg-sky-500"
            >
              <Upload className="h-3.5 w-3.5" />
              {batchProgress
                ? `批量推送 ${batchProgress.current}/${batchProgress.total}…`
                : '一键全部推送到 Emby'}
            </button>
          </div>
        </div>

        {/* Scheduled Automatic Cover Update Strip */}
        <div className="flex flex-col gap-3 border-b border-slate-200 bg-slate-50/70 px-5 py-3.5 lg:flex-row lg:items-center lg:justify-between dark:border-slate-800 dark:bg-slate-950/50">
          <div className="min-w-0 space-y-1">
            <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-xs">
              <Clock className="h-3.5 w-3.5 shrink-0 text-sky-600 dark:text-sky-400" />
              <span className="font-semibold text-slate-900 dark:text-slate-100">定时自动更新封面</span>
              <span className="text-slate-400">·</span>
              <span
                className={`font-medium ${
                  autoEnable
                    ? 'text-emerald-600 dark:text-emerald-400'
                    : 'text-slate-500 dark:text-slate-400'
                }`}
              >
                {autoEnable ? `已启用（每 ${autoHours} 小时后台合成并推送）` : '未启用'}
              </span>
            </div>
            <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-slate-500 dark:text-slate-400">
              <span>服务端按已保存的配方自动拉取最新/随机海报并重新合成 1920×1080 封面，无需保持浏览器打开。</span>
              {cfg?.cover_auto_last_at ? (
                <span className="font-mono tabular-nums text-slate-600 dark:text-slate-300">
                  上次更新：{formatDateTime(cfg.cover_auto_last_at)}
                  {cfg.cover_auto_last_msg ? ` · ${cfg.cover_auto_last_msg}` : ''}
                </span>
              ) : null}
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2 shrink-0">
            <select
              aria-label="定时自动更新开关"
              value={autoEnable ? 'on' : 'off'}
              onChange={(e) => setAutoEnable(e.target.value === 'on')}
              className="rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs text-slate-700 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200"
            >
              <option value="off">关闭自动更新</option>
              <option value="on">开启自动更新</option>
            </select>
            <select
              aria-label="更新周期"
              value={String(autoHours)}
              onChange={(e) => setAutoHours(Math.max(1, Number(e.target.value) || 24))}
              className="rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 font-mono text-xs tabular-nums text-slate-700 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200"
            >
              <option value="6">每 6 小时</option>
              <option value="12">每 12 小时</option>
              <option value="24">每 24 小时（每日）</option>
              <option value="72">每 72 小时（3 天）</option>
              <option value="168">每 168 小时（每周）</option>
            </select>
            <select
              aria-label="自动抽图策略"
              value={autoSort}
              onChange={(e) => setAutoSort(e.target.value as EmbyCoverPosterSort)}
              className="rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs text-slate-700 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200"
            >
              <option value="random">随机抽图换新</option>
              <option value="latest">最新入库优先</option>
              <option value="rating">高分精选优先</option>
            </select>
            <button
              type="button"
              disabled={savingAuto}
              onClick={() => void handleSaveAutoSchedule()}
              className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 transition-colors hover:bg-slate-100 disabled:opacity-50 whitespace-nowrap dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800"
            >
              <Save className="h-3.5 w-3.5" />
              {savingAuto ? '保存中…' : '保存计划'}
            </button>
            <button
              type="button"
              disabled={runningAuto || !connected}
              onClick={() => void handleRunAutoCoverNow()}
              className="inline-flex items-center gap-1 rounded-lg border border-sky-200 bg-sky-50 px-3 py-1.5 text-xs font-medium text-sky-700 transition-colors hover:bg-sky-100 disabled:opacity-50 whitespace-nowrap dark:border-sky-800/70 dark:bg-sky-950/50 dark:text-sky-300 dark:hover:bg-sky-900/50"
            >
              {runningAuto ? (
                <RefreshCw className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Play className="h-3.5 w-3.5" />
              )}
              {runningAuto ? '后台更新中…' : '立即后台刷新'}
            </button>
          </div>
        </div>

        {/* Selectable Library Strip */}
        <div className="flex gap-2.5 overflow-x-auto px-5 py-3.5">
          {loading && views.length === 0 ? (
            <div className="py-3 text-xs text-slate-500">正在读取 Emby 媒体库列表与海报素材…</div>
          ) : (
            views.map((v) => {
              const isSelected = v.id === activeView?.id;
              const bust = coverBustMap[v.id];
              const thumbUrl = v.currentCoverUrl
                ? `${v.currentCoverUrl}${bust ? `&fresh=1&_t=${bust}` : ''}`
                : '';
              return (
                <button
                  key={v.id}
                  type="button"
                  onClick={() => setSelectedLibId(v.id)}
                  className={`flex items-center gap-3 rounded-lg border px-3 py-2 text-left transition-colors shrink-0 ${
                    isSelected
                      ? 'border-slate-900 bg-slate-900 text-white dark:border-sky-500 dark:bg-sky-600/20 dark:text-sky-100'
                      : 'border-slate-200 bg-slate-50/70 text-slate-700 hover:bg-slate-100 dark:border-slate-800 dark:bg-slate-950/60 dark:text-slate-300 dark:hover:bg-slate-800'
                  }`}
                >
                  <div className="h-9 w-16 overflow-hidden rounded bg-slate-800 shrink-0">
                    {thumbUrl ? (
                      <img
                        src={thumbUrl}
                        alt={v.name}
                        referrerPolicy="no-referrer"
                        className="h-full w-full object-cover"
                      />
                    ) : (
                      <div className="flex h-full w-full items-center justify-center text-[10px] font-mono text-slate-400">
                        16:9
                      </div>
                    )}
                  </div>
                  <div className="min-w-0">
                    <div className="truncate text-xs font-semibold max-w-[140px]">{v.name}</div>
                    <div
                      className={`mt-0.5 font-mono text-[11px] tabular-nums ${
                        isSelected ? 'text-white/75 dark:text-sky-200/80' : 'text-slate-500 dark:text-slate-400'
                      }`}
                    >
                      {v.itemCount} 部 · {v.posters.length} 图
                    </div>
                  </div>
                </button>
              );
            })
          )}
        </div>
      </div>

      {/* Main 2-Column Cover Studio */}
      {activeView && activeRecipe ? (
        <div className="grid min-w-0 gap-5 lg:grid-cols-[minmax(0,1.35fr)_420px] lg:items-start">
          {/* Left Column: 16:9 HD Preview Canvas + Actions + Poster Pool */}
          <div className="min-w-0 overflow-hidden rounded-xl border border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-900">
            {/* Live 16:9 Canvas Stage */}
            <div className="p-3.5 sm:p-5">
              <div className="flex flex-wrap items-center justify-between gap-2 pb-3 text-xs text-slate-500 dark:text-slate-400">
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="font-semibold text-slate-900 dark:text-slate-100">{activeView.name}</span>
                  <span aria-hidden="true">·</span>
                  <span>{activeLayoutLabel}</span>
                  <span aria-hidden="true">·</span>
                  <span>{activeBgLabel}</span>
                  <span aria-hidden="true">·</span>
                  <span className="font-mono tabular-nums">1920×1080</span>
                </div>
                {rendering ? <span className="text-sky-600 dark:text-sky-400">实时合成中…</span> : null}
              </div>

              <div className="overflow-hidden rounded-lg border border-slate-200 bg-slate-950 dark:border-slate-800">
                <canvas
                  ref={canvasRef}
                  width={COVER_WIDTH}
                  height={COVER_HEIGHT}
                  className="block aspect-video w-full"
                />
              </div>

              {/* Primary Action Row */}
              <div className="mt-4 flex flex-wrap items-center justify-between gap-2.5">
                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    disabled={uploading || activeView.isDemo}
                    onClick={() => void handleUploadCurrent()}
                    className="inline-flex items-center gap-1.5 rounded-lg bg-slate-900 px-4 py-2 text-xs font-medium text-white transition-colors hover:bg-slate-800 disabled:opacity-50 whitespace-nowrap dark:bg-sky-600 dark:hover:bg-sky-500"
                  >
                    <Upload className="h-3.5 w-3.5" />
                    {uploading ? '上传至 Emby 中…' : '推送此封面到 Emby'}
                  </button>
                  <button
                    type="button"
                    onClick={handleDownloadPng}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3.5 py-2 text-xs font-medium text-slate-700 transition-colors hover:bg-slate-50 whitespace-nowrap dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700"
                  >
                    <Download className="h-3.5 w-3.5" />
                    下载高清 PNG
                  </button>
                  <button
                    type="button"
                    disabled={saving}
                    onClick={() => void handleSaveRecipes(false)}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3.5 py-2 text-xs font-medium text-slate-700 transition-colors hover:bg-slate-50 disabled:opacity-50 whitespace-nowrap dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700"
                  >
                    <Save className="h-3.5 w-3.5" />
                    保存本库配方
                  </button>
                </div>

                <button
                  type="button"
                  onClick={() => {
                    const idx = views.findIndex((v) => v.id === activeView.id);
                    updateRecipe(createDefaultRecipe(activeView.name, activeView.collectionType, Math.max(0, idx)));
                  }}
                  className="inline-flex items-center gap-1 text-xs font-medium text-slate-500 transition-colors hover:text-slate-900 whitespace-nowrap dark:text-slate-400 dark:hover:text-slate-100"
                >
                  <RotateCcw className="h-3.5 w-3.5" />
                  重置本库参数
                </button>
              </div>
            </div>

            {/* Poster Material Picker Tray */}
            <div className="border-t border-slate-200 p-3.5 sm:p-5 dark:border-slate-800">
              <div className="flex flex-wrap items-center justify-between gap-2 pb-3">
                <div>
                  <h3 className="text-xs font-semibold text-slate-900 dark:text-slate-100">
                    画面海报素材（已选 <span className="font-mono tabular-nums">{effectiveSelectedIds.length + (customUploads[activeView.id]?.length || 0)}</span> 张）
                  </h3>
                  <p className="mt-0.5 text-[11px] text-slate-500 dark:text-slate-400">
                    点击海报勾选/取消；点右上角图钉可置顶为主海报（决定柔焦底色与焦点位置）。
                  </p>
                </div>

                <div className="flex max-w-full flex-wrap items-center gap-2">
                  <div className="flex max-w-full flex-wrap items-center gap-1 rounded-lg bg-slate-100 p-1 dark:bg-slate-800">
                    {(
                      [
                        { id: 'random', label: '随机换图' },
                        { id: 'latest', label: '最新入库' },
                        { id: 'rating', label: '高分精选' },
                      ] as Array<{ id: EmbyCoverPosterSort; label: string }>
                    ).map((opt) => (
                      <button
                        key={opt.id}
                        type="button"
                        onClick={() => {
                          setSortBy(opt.id);
                          updateRecipe({ posterSort: opt.id, selectedPosterIds: [] });
                          if (opt.id === sortBy) {
                            void loadViews(opt.id, true);
                          }
                        }}
                        className={`rounded-md px-2.5 py-1 text-[11px] font-medium transition-colors whitespace-nowrap ${
                          sortBy === opt.id
                            ? 'bg-white text-slate-900 shadow-xs dark:bg-slate-900 dark:text-slate-50'
                            : 'text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-100'
                        }`}
                      >
                        {opt.label}
                      </button>
                    ))}
                  </div>

                  <input
                    ref={fileInputRef}
                    type="file"
                    accept="image/*"
                    multiple
                    onChange={handleLocalFileUpload}
                    className="hidden"
                  />
                  <button
                    type="button"
                    onClick={() => fileInputRef.current?.click()}
                    className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-[11px] font-medium text-slate-700 hover:bg-slate-50 whitespace-nowrap dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700"
                  >
                    <ImagePlus className="h-3.5 w-3.5" />
                    上传本地图
                  </button>
                </div>
              </div>

              {/* Custom Uploaded Images (if any) */}
              {(customUploads[activeView.id]?.length || 0) > 0 && (
                <div className="mb-3 flex flex-wrap items-center gap-2">
                  {(customUploads[activeView.id] || []).map((dataUrl, idx) => (
                    <div
                      key={idx}
                      className="group relative h-20 w-14 overflow-hidden rounded-md border border-sky-500 bg-slate-900"
                    >
                      <img src={dataUrl} alt={`自定义 ${idx + 1}`} className="h-full w-full object-cover" />
                      <button
                        type="button"
                        onClick={() =>
                          setCustomUploads((prev) => ({
                            ...prev,
                            [activeView.id]: (prev[activeView.id] || []).filter((_, i) => i !== idx),
                          }))
                        }
                        aria-label="移除自定义图"
                        className="absolute right-0.5 top-0.5 rounded bg-black/70 p-0.5 text-white opacity-90 hover:bg-rose-600"
                      >
                        <Trash2 className="h-3 w-3" />
                      </button>
                    </div>
                  ))}
                </div>
              )}

              {activeView.posters.length === 0 ? (
                <div className="rounded-lg border border-dashed border-slate-200 py-8 text-center text-xs text-slate-500 dark:border-slate-800 dark:text-slate-400">
                  该媒体库暂未读取到海报，可点击右上角「上传本地图」或直接使用纯排版/渐变底板。
                </div>
              ) : (
                <div className="grid grid-cols-3 gap-2 sm:grid-cols-4 sm:gap-2.5 md:grid-cols-6">
                  {activeView.posters.map((p) => {
                    const orderIdx = effectiveSelectedIds.indexOf(p.id);
                    const isChecked = orderIdx >= 0;
                    const isLead = orderIdx === 0;
                    return (
                      <div key={p.id} className="group relative">
                        <button
                          type="button"
                          onClick={() => handleTogglePoster(p.id)}
                          className={`block w-full overflow-hidden rounded-lg border text-left transition-all ${
                            isChecked
                              ? 'border-sky-500 ring-2 ring-sky-500/25'
                              : 'border-slate-200 opacity-55 hover:opacity-90 dark:border-slate-800'
                          }`}
                        >
                          <div className="aspect-[2/3] w-full bg-slate-100 dark:bg-slate-800">
                            <img
                              src={p.posterUrl}
                              alt={p.title}
                              referrerPolicy="no-referrer"
                              className="h-full w-full object-cover"
                            />
                          </div>
                          <div className="truncate px-1.5 py-1 text-[10px] text-slate-700 dark:text-slate-300">
                            {p.title}
                          </div>
                        </button>

                        {isChecked && (
                          <span className="pointer-events-none absolute left-1.5 top-1.5 flex h-5 min-w-5 items-center justify-center rounded bg-slate-900/85 px-1 font-mono text-[10px] font-semibold text-white">
                            {isLead ? '主' : orderIdx + 1}
                          </span>
                        )}

                        {!isLead && (
                          <button
                            type="button"
                            title="设为主海报（置顶）"
                            onClick={() => handlePinPosterFirst(p.id)}
                            className="absolute right-1.5 top-1.5 rounded bg-slate-900/75 p-1 text-white opacity-0 transition-opacity hover:bg-sky-600 group-hover:opacity-100"
                          >
                            <Pin className="h-3 w-3" />
                          </button>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          </div>

          {/* Right Column: Modular Mix-and-Match Inspector */}
          <div className="min-w-0 overflow-hidden rounded-xl border border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-900">
            {/* 4-Tab Segmented Switcher */}
            <div className="border-b border-slate-200 p-3 dark:border-slate-800">
              <div className="grid grid-cols-2 gap-1 rounded-lg bg-slate-100 p-1 sm:grid-cols-4 dark:bg-slate-800">
                {(
                  [
                    { id: 'presets', label: '预设', icon: Sparkles },
                    { id: 'modules', label: '排版底板', icon: Layers },
                    { id: 'typography', label: '文字配色', icon: Type },
                    { id: 'tuning', label: '细节微调', icon: Sliders },
                  ] as Array<{ id: InspectorTab; label: string; icon: React.ComponentType<{ className?: string }> }>
                ).map((t) => {
                  const Icon = t.icon;
                  const active = inspectorTab === t.id;
                  return (
                    <button
                      key={t.id}
                      type="button"
                      onClick={() => setInspectorTab(t.id)}
                      className={`inline-flex items-center justify-center gap-1 rounded-md px-2 py-2 text-xs font-medium transition-colors whitespace-nowrap ${
                        active
                          ? 'bg-white text-slate-900 shadow-xs dark:bg-slate-900 dark:text-slate-50'
                          : 'text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-100'
                      }`}
                    >
                      <Icon className="h-3.5 w-3.5 shrink-0" />
                      <span>{t.label}</span>
                    </button>
                  );
                })}
              </div>
            </div>

            <div className="space-y-5 p-3.5 sm:p-5">
              {/* Tab 1: One-Click Presets */}
              {inspectorTab === 'presets' && (
                <div className="space-y-4">
                  <div className="flex items-center justify-between">
                    <span className="text-xs font-semibold text-slate-900 dark:text-slate-100">
                      6 套精选一键预设（套用后仍可零散拆改）
                    </span>
                  </div>

                  <div className="grid gap-2.5">
                    {COVER_PRESETS.map((preset) => {
                      const isMatch =
                        activeRecipe.layout === preset.patch.layout &&
                        activeRecipe.background === preset.patch.background &&
                        activeRecipe.titleStyle === preset.patch.titleStyle;
                      return (
                        <button
                          key={preset.id}
                          type="button"
                          onClick={() => updateRecipe(preset.patch)}
                          className={`flex items-start justify-between gap-3 rounded-lg border p-3 text-left transition-colors ${
                            isMatch
                              ? 'border-slate-900 bg-slate-50 dark:border-sky-500 dark:bg-sky-950/30'
                              : 'border-slate-200 hover:bg-slate-50 dark:border-slate-800 dark:hover:bg-slate-800/50'
                          }`}
                        >
                          <div className="min-w-0">
                            <div className="text-xs font-semibold text-slate-900 dark:text-slate-100">
                              {preset.name}
                            </div>
                            <div className="mt-0.5 text-[11px] leading-relaxed text-slate-500 dark:text-slate-400">
                              {preset.desc}
                            </div>
                          </div>
                          {isMatch && <Check className="mt-0.5 h-4 w-4 shrink-0 text-sky-600 dark:text-sky-400" />}
                        </button>
                      );
                    })}
                  </div>

                  <div className="border-t border-slate-200 pt-4 dark:border-slate-800">
                    <button
                      type="button"
                      onClick={handleApplyStyleToAll}
                      className="w-full rounded-lg border border-slate-200 bg-slate-50 px-3.5 py-2.5 text-xs font-medium text-slate-800 transition-colors hover:bg-slate-100 dark:border-slate-700 dark:bg-slate-800/70 dark:text-slate-200 dark:hover:bg-slate-800"
                    >
                      将当前拼装风格同步套用到全部 {views.length} 个媒体库
                    </button>
                    <p className="mt-1.5 text-[11px] text-slate-500 dark:text-slate-400">
                      会统一所有媒体库的排版、底板、文字框和细节参数，同时保留每个库各自的中英文名称与配色。
                    </p>
                  </div>
                </div>
              )}

              {/* Tab 2: Modular Layout + Background + Texture */}
              {inspectorTab === 'modules' && (
                <div className="space-y-5">
                  <div className="space-y-2">
                    <div className="text-xs font-semibold text-slate-900 dark:text-slate-100">
                      海报排版模块
                    </div>
                    <div className="grid grid-cols-2 gap-2">
                      {COVER_LAYOUT_OPTIONS.map((opt) => {
                        const active = activeRecipe.layout === opt.id;
                        return (
                          <button
                            key={opt.id}
                            type="button"
                            onClick={() => updateRecipe({ layout: opt.id })}
                            className={`rounded-lg border p-2.5 text-left transition-colors ${
                              active
                                ? 'border-slate-900 bg-slate-900 text-white dark:border-sky-500 dark:bg-sky-600/20 dark:text-sky-100'
                                : 'border-slate-200 hover:bg-slate-50 dark:border-slate-800 dark:hover:bg-slate-800/60'
                            }`}
                          >
                            <div className="text-xs font-semibold">{opt.label}</div>
                            <div
                              className={`mt-0.5 text-[10px] leading-snug ${
                                active ? 'text-white/75 dark:text-sky-200/80' : 'text-slate-500 dark:text-slate-400'
                              }`}
                            >
                              {opt.hint}
                            </div>
                          </button>
                        );
                      })}
                    </div>
                  </div>

                  <div className="space-y-2 border-t border-slate-200 pt-4 dark:border-slate-800">
                    <div className="text-xs font-semibold text-slate-900 dark:text-slate-100">
                      背景底板引擎
                    </div>
                    <div className="grid gap-1.5">
                      {COVER_BACKGROUND_OPTIONS.map((opt) => {
                        const active = activeRecipe.background === opt.id;
                        return (
                          <button
                            key={opt.id}
                            type="button"
                            onClick={() => updateRecipe({ background: opt.id })}
                            className={`flex items-center justify-between rounded-lg border px-3 py-2 text-left transition-colors ${
                              active
                                ? 'border-slate-900 bg-slate-50 dark:border-sky-500 dark:bg-sky-950/30'
                                : 'border-slate-200 hover:bg-slate-50 dark:border-slate-800 dark:hover:bg-slate-800/60'
                            }`}
                          >
                            <div>
                              <div className="text-xs font-medium text-slate-900 dark:text-slate-100">
                                {opt.label}
                              </div>
                              <div className="text-[11px] text-slate-500 dark:text-slate-400">{opt.hint}</div>
                            </div>
                            {active && <Check className="h-4 w-4 shrink-0 text-sky-600 dark:text-sky-400" />}
                          </button>
                        );
                      })}
                    </div>
                  </div>

                  <div className="space-y-2 border-t border-slate-200 pt-4 dark:border-slate-800">
                    <div className="text-xs font-semibold text-slate-900 dark:text-slate-100">
                      画面质感叠加
                    </div>
                    <div className="grid grid-cols-2 gap-2">
                      {COVER_TEXTURE_OPTIONS.map((opt) => {
                        const active = activeRecipe.texture === opt.id;
                        return (
                          <button
                            key={opt.id}
                            type="button"
                            onClick={() => updateRecipe({ texture: opt.id })}
                            className={`rounded-lg border px-3 py-2 text-xs font-medium transition-colors ${
                              active
                                ? 'border-slate-900 bg-slate-900 text-white dark:border-sky-500 dark:bg-sky-600 dark:text-white'
                                : 'border-slate-200 text-slate-700 hover:bg-slate-50 dark:border-slate-800 dark:text-slate-300 dark:hover:bg-slate-800'
                            }`}
                          >
                            {opt.label}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                </div>
              )}

              {/* Tab 3: Typography + Color Palette */}
              {inspectorTab === 'typography' && (
                <div className="space-y-4">
                  <div className="grid gap-3">
                    <label className="space-y-1">
                      <span className="text-xs font-medium text-slate-700 dark:text-slate-300">中文主标题</span>
                      <input
                        value={activeRecipe.title}
                        onChange={(e) => updateRecipe({ title: e.target.value })}
                        placeholder="如：电影 / 欧美电影 / 动漫"
                        className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs text-slate-900 focus:border-sky-500 focus:outline-none dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100"
                      />
                    </label>
                    <label className="space-y-1">
                      <span className="text-xs font-medium text-slate-700 dark:text-slate-300">英文副标题</span>
                      <input
                        value={activeRecipe.subtitle}
                        onChange={(e) => updateRecipe({ subtitle: e.target.value })}
                        placeholder="如：MOVIES / ANIME COLLECTION"
                        className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 font-mono text-xs text-slate-900 focus:border-sky-500 focus:outline-none dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100"
                      />
                    </label>
                    <label className="space-y-1">
                      <span className="text-xs font-medium text-slate-700 dark:text-slate-300">
                        附加说明字样（可选）
                      </span>
                      <input
                        value={activeRecipe.badgeText}
                        onChange={(e) => updateRecipe({ badgeText: e.target.value })}
                        placeholder="如：4K · DOLBY VISION（留空则不显示）"
                        className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs text-slate-900 focus:border-sky-500 focus:outline-none dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100"
                      />
                    </label>

                    <label className="flex items-center justify-between pt-1">
                      <span className="text-xs text-slate-700 dark:text-slate-300">自动显示馆藏数量</span>
                      <input
                        type="checkbox"
                        checked={activeRecipe.showCountBadge}
                        onChange={(e) => updateRecipe({ showCountBadge: e.target.checked })}
                        className="h-4 w-4 rounded border-slate-300 accent-sky-600"
                      />
                    </label>
                  </div>

                  <div className="space-y-2 border-t border-slate-200 pt-3.5 dark:border-slate-800">
                    <span className="text-xs font-semibold text-slate-900 dark:text-slate-100">标题位置</span>
                    <div className="grid grid-cols-2 gap-1.5">
                      {COVER_TITLE_POS_OPTIONS.map((opt) => (
                        <button
                          key={opt.id}
                          type="button"
                          onClick={() => updateRecipe({ titlePosition: opt.id })}
                          className={`rounded-lg border px-2.5 py-1.5 text-xs font-medium transition-colors ${
                            activeRecipe.titlePosition === opt.id
                              ? 'border-slate-900 bg-slate-900 text-white dark:border-sky-500 dark:bg-sky-600 dark:text-white'
                              : 'border-slate-200 text-slate-700 hover:bg-slate-50 dark:border-slate-800 dark:text-slate-300 dark:hover:bg-slate-800'
                          }`}
                        >
                          {opt.label}
                        </button>
                      ))}
                    </div>
                  </div>

                  <div className="space-y-2 border-t border-slate-200 pt-3.5 dark:border-slate-800">
                    <span className="text-xs font-semibold text-slate-900 dark:text-slate-100">标题装饰框</span>
                    <div className="grid grid-cols-2 gap-1.5">
                      {COVER_TITLE_STYLE_OPTIONS.map((opt) => (
                        <button
                          key={opt.id}
                          type="button"
                          onClick={() => updateRecipe({ titleStyle: opt.id })}
                          className={`rounded-lg border px-2.5 py-1.5 text-xs font-medium transition-colors ${
                            activeRecipe.titleStyle === opt.id
                              ? 'border-slate-900 bg-slate-900 text-white dark:border-sky-500 dark:bg-sky-600 dark:text-white'
                              : 'border-slate-200 text-slate-700 hover:bg-slate-50 dark:border-slate-800 dark:text-slate-300 dark:hover:bg-slate-800'
                          }`}
                        >
                          {opt.label}
                        </button>
                      ))}
                    </div>
                  </div>

                  <div className="space-y-2 border-t border-slate-200 pt-3.5 dark:border-slate-800">
                    <span className="text-xs font-semibold text-slate-900 dark:text-slate-100">字体气质</span>
                    <div className="grid grid-cols-2 gap-1.5">
                      {COVER_FONT_OPTIONS.map((opt) => (
                        <button
                          key={opt.id}
                          type="button"
                          onClick={() => updateRecipe({ fontFamily: opt.id })}
                          className={`rounded-lg border px-2.5 py-1.5 text-xs font-medium transition-colors ${
                            activeRecipe.fontFamily === opt.id
                              ? 'border-slate-900 bg-slate-900 text-white dark:border-sky-500 dark:bg-sky-600 dark:text-white'
                              : 'border-slate-200 text-slate-700 hover:bg-slate-50 dark:border-slate-800 dark:text-slate-300 dark:hover:bg-slate-800'
                          }`}
                        >
                          {opt.label}
                        </button>
                      ))}
                    </div>
                  </div>

                  <div className="space-y-2.5 border-t border-slate-200 pt-3.5 dark:border-slate-800">
                    <div className="flex items-center gap-1.5 text-xs font-semibold text-slate-900 dark:text-slate-100">
                      <Palette className="h-3.5 w-3.5" />
                      <span>配色与自由拾色</span>
                    </div>
                    <div className="grid grid-cols-4 gap-1.5">
                      {COVER_COLOR_PALETTES.map((pal) => {
                        const selected =
                          activeRecipe.accentColor.toLowerCase() === pal.accent.toLowerCase() &&
                          activeRecipe.secondaryColor.toLowerCase() === pal.secondary.toLowerCase();
                        return (
                          <button
                            key={pal.id}
                            type="button"
                            onClick={() =>
                              updateRecipe({ accentColor: pal.accent, secondaryColor: pal.secondary })
                            }
                            className={`rounded-lg border p-1.5 text-center transition-colors ${
                              selected
                                ? 'border-slate-900 dark:border-sky-400'
                                : 'border-slate-200 hover:border-slate-400 dark:border-slate-800'
                            }`}
                          >
                            <div
                              className="h-4 w-full rounded"
                              style={{
                                background: `linear-gradient(135deg, ${pal.accent}, ${pal.secondary})`,
                              }}
                            />
                            <div className="mt-1 truncate text-[10px] text-slate-600 dark:text-slate-300">
                              {pal.name}
                            </div>
                          </button>
                        );
                      })}
                    </div>

                    <div className="grid grid-cols-2 gap-3 pt-1">
                      <label className="flex items-center justify-between rounded-lg border border-slate-200 px-2.5 py-1.5 dark:border-slate-800">
                        <span className="text-[11px] text-slate-600 dark:text-slate-300">主色调</span>
                        <div className="flex items-center gap-1.5">
                          <span className="font-mono text-[10px] text-slate-500">{activeRecipe.accentColor}</span>
                          <input
                            type="color"
                            value={activeRecipe.accentColor}
                            onChange={(e) => updateRecipe({ accentColor: e.target.value })}
                            className="h-5 w-6 cursor-pointer rounded border-0 bg-transparent p-0"
                          />
                        </div>
                      </label>
                      <label className="flex items-center justify-between rounded-lg border border-slate-200 px-2.5 py-1.5 dark:border-slate-800">
                        <span className="text-[11px] text-slate-600 dark:text-slate-300">辅助色</span>
                        <div className="flex items-center gap-1.5">
                          <span className="font-mono text-[10px] text-slate-500">{activeRecipe.secondaryColor}</span>
                          <input
                            type="color"
                            value={activeRecipe.secondaryColor}
                            onChange={(e) => updateRecipe({ secondaryColor: e.target.value })}
                            className="h-5 w-6 cursor-pointer rounded border-0 bg-transparent p-0"
                          />
                        </div>
                      </label>
                    </div>
                  </div>
                </div>
              )}

              {/* Tab 4: Fine-grained Sliders */}
              {inspectorTab === 'tuning' && (
                <div className="space-y-4">
                  {(
                    [
                      {
                        key: 'posterTilt',
                        label: '海报倾角',
                        min: -24,
                        max: 24,
                        step: 1,
                        unit: '°',
                        value: activeRecipe.posterTilt,
                      },
                      {
                        key: 'posterRadius',
                        label: '海报圆角',
                        min: 0,
                        max: 36,
                        step: 1,
                        unit: 'px',
                        value: activeRecipe.posterRadius,
                      },
                      {
                        key: 'posterScale',
                        label: '海报缩放',
                        min: 78,
                        max: 122,
                        step: 1,
                        unit: '%',
                        value: activeRecipe.posterScale,
                      },
                      {
                        key: 'posterShadow',
                        label: '立体阴影深度',
                        min: 0,
                        max: 100,
                        step: 2,
                        unit: '%',
                        value: activeRecipe.posterShadow,
                      },
                      {
                        key: 'scrimOpacity',
                        label: '暗角 / 遮罩浓度',
                        min: 10,
                        max: 85,
                        step: 1,
                        unit: '%',
                        value: activeRecipe.scrimOpacity,
                      },
                      {
                        key: 'blurStrength',
                        label: '背景柔焦强度',
                        min: 0,
                        max: 48,
                        step: 1,
                        unit: 'px',
                        value: activeRecipe.blurStrength,
                      },
                    ] as const
                  ).map((s) => (
                    <label key={s.key} className="block space-y-1.5">
                      <div className="flex items-center justify-between text-xs">
                        <span className="font-medium text-slate-700 dark:text-slate-300">{s.label}</span>
                        <span className="font-mono text-xs tabular-nums text-slate-500 dark:text-slate-400">
                          {s.value}
                          {s.unit}
                        </span>
                      </div>
                      <input
                        type="range"
                        min={s.min}
                        max={s.max}
                        step={s.step}
                        value={s.value}
                        onChange={(e) => updateRecipe({ [s.key]: Number(e.target.value) })}
                        className="w-full accent-slate-900 dark:accent-sky-500"
                      />
                    </label>
                  ))}
                </div>
              )}
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}
