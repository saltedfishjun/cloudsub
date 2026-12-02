import { useMemo, useState } from 'react';
import { Link2, Pause, Play, RefreshCw, Search, Send, SlidersHorizontal, X } from 'lucide-react';
import { apiRequest, formatRelative } from '../lib/api';
import type { Subscription } from '../types/cloudsub';
import { PosterArtwork } from './PosterArtwork';

interface SubscriptionsViewProps {
  mode: 'active' | 'done';
  subs: Subscription[];
  onSelectSub: (sub: Subscription) => void;
  onPlaySub?: (sub: Subscription) => void;
  onPollSub: (id: number) => Promise<void>;
  onTogglePause: (sub: Subscription) => Promise<void>;
  onSyncLibrary: () => Promise<void>;
  onGoToRankings: () => void;
  onRefresh: () => Promise<void>;
  onToast: (msg: string, tone?: 'info' | 'error') => void;
}

function parseSharePaste(raw: string): {
  url: string;
  pw: string;
  cloud: '115' | 'aliyun';
} {
  const urlMatch = raw.match(/https?:\/\/[^\s"'<>，。；）)\]]+/i);
  const url = urlMatch ? urlMatch[0].trim() : raw.trim();
  const cloud: '115' | 'aliyun' = /alipan|aliyundrive/i.test(url) ? 'aliyun' : '115';

  let pw = '';
  const qPw = url.match(/[?&](?:password|pwd|code)=([A-Za-z0-9]{4,8})/i);
  if (qPw?.[1]) {
    pw = qPw[1];
  } else {
    const txtPw = raw.match(/(?:提取码|访问码|密码|pwd|code)\s*[:：=]?\s*([A-Za-z0-9]{4,8})/i);
    if (txtPw?.[1]) pw = txtPw[1];
  }

  return { url, pw, cloud };
}

export function SubscriptionsView({
  mode,
  subs,
  onSelectSub,
  onPlaySub,
  onPollSub,
  onTogglePause,
  onSyncLibrary,
  onGoToRankings,
  onRefresh,
  onToast,
}: SubscriptionsViewProps) {
  const [kw, setKw] = useState('');
  const [sourceFilter, setSourceFilter] = useState<'all' | 'panel' | 'emby_favorite' | 'emby_watch' | 'emby_no_source'>('all');
  const [sortBy, setSortBy] = useState<'time_desc' | 'missing_desc' | 'title_asc'>('time_desc');
  const [pollingId, setPollingId] = useState<number | null>(null);
  const [syncing, setSyncing] = useState(false);

  // Manual share-link feed modal state
  const [feedOpen, setFeedOpen] = useState(false);
  const [feedSubId, setFeedSubId] = useState<number>(0);
  const [feedRaw, setFeedRaw] = useState('');
  const [feedUrl, setFeedUrl] = useState('');
  const [feedPw, setFeedPw] = useState('');
  const [feedCloud, setFeedCloud] = useState<'115' | 'aliyun'>('115');
  const [feedNote, setFeedNote] = useState('');
  const [feeding, setFeeding] = useState(false);

  const openFeedModal = (sub?: Subscription) => {
    setFeedSubId(sub?.id || subs[0]?.id || 0);
    setFeedRaw('');
    setFeedUrl('');
    setFeedPw('');
    setFeedCloud('115');
    setFeedNote('');
    setFeedOpen(true);
  };

  const handlePasteChange = (val: string) => {
    setFeedRaw(val);
    const parsed = parseSharePaste(val);
    setFeedUrl(parsed.url);
    setFeedCloud(parsed.cloud);
    if (parsed.pw) setFeedPw(parsed.pw);
  };

  const handleFeedSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleanUrl = feedUrl.trim();
    if (!cleanUrl) {
      onToast('请粘贴有效的 115 或阿里云盘分享链接', 'error');
      return;
    }
    const targetSub = subs.find((s) => s.id === feedSubId);
    setFeeding(true);
    try {
      const res = await apiRequest<{ ok: boolean; msg: string }>('/api/transfer', {
        method: 'POST',
        body: JSON.stringify({
          sub_id: targetSub?.id || 0,
          tmdb_id: targetSub?.tmdb_id,
          media_type: targetSub?.media_type,
          title: targetSub ? targetSub.official || targetSub.title : '手动喂链转存',
          year: targetSub?.year,
          genres: targetSub?.genres,
          region: targetSub?.region,
          cloud: feedCloud,
          url: cleanUrl,
          pw: feedPw.trim(),
          note: feedNote.trim() || (targetSub ? `${targetSub.official || targetSub.title} 手动喂链` : cleanUrl),
          score: 0.96,
        }),
      });
      onToast(res.msg || '手动喂链转存并归档成功');
      setFeedOpen(false);
      await onRefresh();
    } catch (err) {
      onToast((err as Error).message, 'error');
    } finally {
      setFeeding(false);
    }
  };

  const filtered = useMemo(() => {
    const base = subs.filter((s) => {
      if (mode === 'active' ? s.status !== 'active' : s.status === 'active') return false;
      const src = s.sub_source || 'manual';
      if (sourceFilter === 'panel') return src === 'manual' || src === 'instant';
      if (sourceFilter !== 'all') return src === sourceFilter;
      return true;
    });
    const q = kw.trim().toLowerCase();
    const matched = q
      ? base.filter((s) => {
          const hay = [s.title, s.official, s.year, s.tmdb_id, s.alias, s.state_detail, s.py, s.pyi]
            .filter(Boolean)
            .join(' ')
            .toLowerCase();
          return q.split(/\s+/).every((part) => hay.includes(part));
        })
      : base;

    return matched.slice().sort((a, b) => {
      if (sortBy === 'missing_desc') return b.missing_eps - a.missing_eps;
      if (sortBy === 'title_asc') {
        const ta = a.official || a.title || `TMDB #${a.tmdb_id}`;
        const tb = b.official || b.title || `TMDB #${b.tmdb_id}`;
        return ta.localeCompare(tb, 'zh-CN');
      }
      return b.created_at - a.created_at;
    });
  }, [subs, mode, kw, sourceFilter, sortBy]);

  const handlePoll = async (e: React.MouseEvent, id: number) => {
    e.stopPropagation();
    setPollingId(id);
    try {
      await onPollSub(id);
    } finally {
      setPollingId(null);
    }
  };

  const handleSync = async () => {
    setSyncing(true);
    try {
      await onSyncLibrary();
    } finally {
      setSyncing(false);
    }
  };

  return (
    <div className="min-w-0 space-y-6">
      {/* Toolbar */}
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2 sm:flex-nowrap">
          <div className="relative min-w-0 flex-1 sm:max-w-sm">
            <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
            <input
              value={kw}
              onChange={(e) => setKw(e.target.value)}
              placeholder="按片名、别名、年份或 TMDB ID 筛选…"
              className="w-full rounded-lg border border-slate-200 bg-white py-2 pl-9 pr-3 text-sm text-slate-900 placeholder:text-slate-400 focus:border-sky-500 focus:outline-none dark:border-slate-800 dark:bg-slate-900 dark:text-slate-100"
            />
          </div>
          <select
            value={sourceFilter}
            onChange={(e) => setSourceFilter(e.target.value as typeof sourceFilter)}
            aria-label="订阅来源筛选"
            className="shrink-0 rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs font-medium text-slate-700 focus:border-sky-500 focus:outline-none dark:border-slate-800 dark:bg-slate-900 dark:text-slate-200"
          >
            <option value="all">全部来源</option>
            <option value="panel">面板直接订阅</option>
            <option value="emby_favorite">Emby ❤️ 收藏</option>
            <option value="emby_watch">Emby 试看转正</option>
            <option value="emby_no_source">Emby 无源点播</option>
          </select>
          <select
            value={sortBy}
            onChange={(e) => setSortBy(e.target.value as typeof sortBy)}
            aria-label="排序方式"
            className="shrink-0 rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs font-medium text-slate-700 focus:border-sky-500 focus:outline-none dark:border-slate-800 dark:bg-slate-900 dark:text-slate-200"
          >
            <option value="time_desc">最近加入</option>
            <option value="missing_desc">缺集优先</option>
            <option value="title_asc">片名 A-Z</option>
          </select>
        </div>

        <div className="flex flex-wrap items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={() => openFeedModal()}
            className="inline-flex items-center gap-1.5 rounded-lg bg-slate-900 px-3.5 py-2 text-xs font-medium text-white transition-colors hover:bg-slate-800 whitespace-nowrap shrink-0 dark:bg-sky-600 dark:hover:bg-sky-500"
          >
            <Link2 className="h-3.5 w-3.5" />
            手动喂链转存
          </button>
          <button
            type="button"
            disabled={syncing}
            onClick={handleSync}
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3.5 py-2 text-xs font-medium text-slate-700 transition-colors hover:bg-slate-50 disabled:opacity-50 whitespace-nowrap shrink-0 dark:border-slate-800 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${syncing ? 'animate-spin' : ''}`} />
            {syncing ? '正在对账 Emby…' : '刷新 Emby 库索引'}
          </button>
        </div>
      </div>

      {/* Content */}
      {filtered.length === 0 ? (
        <div className="rounded-xl border border-slate-200 bg-white py-16 text-center dark:border-slate-800 dark:bg-slate-900">
          <p className="text-sm font-medium text-slate-900 dark:text-slate-100">
            {kw
              ? '没有匹配的订阅条目'
              : mode === 'active'
                ? '当前没有追更中的订阅'
                : '暂无已完结或暂停的订阅'}
          </p>
          <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
            {mode === 'active'
              ? '前往热门榜单或检索 TMDB 一键添加订阅。'
              : '当剧集全部入库齐集后会自动归入此处，并按长周期洗版检索。'}
          </p>
          {mode === 'active' && !kw && (
            <button
              type="button"
              onClick={onGoToRankings}
              className="mt-4 rounded-lg bg-slate-900 px-4 py-2 text-xs font-medium text-white hover:bg-slate-800 dark:bg-sky-600 dark:hover:bg-sky-500"
            >
              前往热门榜单
            </button>
          )}
        </div>
      ) : (
        <div className="overflow-hidden rounded-xl border border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-900">
          <div className="divide-y divide-slate-200 dark:divide-slate-800">
            {filtered.map((sub) => {
              const displayTitle = (sub.official || sub.title || '').trim() || `TMDB #${sub.tmdb_id}`;
              const pct = sub.total_eps > 0 ? Math.min(100, Math.round((sub.have_eps / sub.total_eps) * 100)) : 0;
              const needsFix = (sub.state_detail || '').includes('整改');
              return (
                <div
                  key={sub.id}
                  onClick={() => onSelectSub(sub)}
                  className="group flex cursor-pointer flex-col gap-4 p-4 transition-colors hover:bg-slate-50/80 sm:flex-row sm:items-center dark:hover:bg-slate-800/40"
                >
                  <PosterArtwork
                    src={sub.poster}
                    title={displayTitle}
                    year={sub.year}
                    mediaType={sub.media_type}
                    compact
                    className="aspect-[3/4] w-14 shrink-0 rounded-md border border-slate-200 dark:border-slate-800"
                  />

                  <div className="min-w-0 flex-1 space-y-1.5">
                    <div className="flex flex-wrap items-baseline gap-x-2.5 gap-y-0.5">
                      <h3 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                        {displayTitle}
                      </h3>
                      <span className="font-mono text-xs tabular-nums text-slate-500 dark:text-slate-400">
                        {sub.year || '—'} · TMDB #{sub.tmdb_id}
                      </span>
                      <span className="text-xs text-slate-400 dark:text-slate-500">
                        ·{' '}
                        {sub.sub_source === 'emby_favorite'
                          ? 'Emby 收藏'
                          : sub.sub_source === 'emby_watch'
                            ? 'Emby 试看转正'
                            : sub.sub_source === 'emby_no_source'
                              ? 'Emby 无源点播'
                              : sub.sub_source === 'instant'
                                ? '点播订阅'
                                : '面板订阅'}
                      </span>
                      <span
                        className={`text-xs font-medium ${
                          needsFix
                            ? 'text-amber-600 dark:text-amber-400'
                            : sub.status === 'done'
                              ? 'text-emerald-600 dark:text-emerald-400'
                              : sub.status === 'paused'
                                ? 'text-slate-500 dark:text-slate-400'
                                : 'text-sky-600 dark:text-sky-400'
                        }`}
                      >
                        {sub.state_detail}
                      </span>
                    </div>

                    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-slate-500 dark:text-slate-400">
                      <span>{sub.media_type === 'movie' ? '电影' : '剧集'}</span>
                      {sub.alias ? (
                        <>
                          <span aria-hidden="true">·</span>
                          <span className="truncate max-w-xs">别名: {sub.alias}</span>
                        </>
                      ) : null}
                      {sub.include_words ? (
                        <>
                          <span aria-hidden="true">·</span>
                          <span>必含: {sub.include_words}</span>
                        </>
                      ) : null}
                      <span aria-hidden="true">·</span>
                      <span className="tabular-nums">上次轮询 {formatRelative(sub.last_poll_at)}</span>
                    </div>

                    {/* Slim Episode Coverage Bar */}
                    <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 pt-0.5">
                      <div className="h-1.5 w-28 overflow-hidden rounded-full bg-slate-100 sm:w-40 dark:bg-slate-800">
                        <div
                          className={`h-full rounded-full transition-all ${
                            pct === 100
                              ? 'bg-emerald-500'
                              : needsFix
                                ? 'bg-amber-500'
                                : 'bg-sky-600'
                          }`}
                          style={{ width: `${pct}%` }}
                        />
                      </div>
                      <span className="font-mono text-xs tabular-nums text-slate-600 dark:text-slate-400">
                        {sub.have_eps}/{sub.total_eps} 集 ({pct}%)
                        {sub.special_eps > 0 ? ` · S0 ${sub.special_eps} 集` : ''}
                      </span>
                    </div>
                  </div>

                  {/* Row Actions */}
                  <div className="flex flex-wrap items-center gap-2 shrink-0">
                    {onPlaySub && sub.have_eps > 0 && (
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          onPlaySub(sub);
                        }}
                        className="inline-flex items-center gap-1 rounded-lg border border-sky-200 bg-sky-50 px-3 py-1.5 text-xs font-medium text-sky-700 transition-colors hover:bg-sky-100 whitespace-nowrap shrink-0 dark:border-sky-800/60 dark:bg-sky-950/50 dark:text-sky-300 dark:hover:bg-sky-900/60"
                      >
                        <Play className="h-3.5 w-3.5" />
                        播放
                      </button>
                    )}
                    <button
                      type="button"
                      disabled={pollingId === sub.id}
                      onClick={(e) => handlePoll(e, sub.id)}
                      className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 transition-colors hover:bg-slate-50 whitespace-nowrap dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700"
                    >
                      <RefreshCw className={`h-3.5 w-3.5 ${pollingId === sub.id ? 'animate-spin' : ''}`} />
                      轮询
                    </button>
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        openFeedModal(sub);
                      }}
                      className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-600 transition-colors hover:bg-slate-50 whitespace-nowrap dark:border-slate-700 dark:bg-slate-800 dark:text-slate-300 dark:hover:bg-slate-700"
                      title="手动喂入 115 / 阿里分享链接"
                    >
                      <Link2 className="h-3.5 w-3.5" />
                    </button>
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        onTogglePause(sub);
                      }}
                      className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-600 transition-colors hover:bg-slate-50 whitespace-nowrap dark:border-slate-700 dark:bg-slate-800 dark:text-slate-300 dark:hover:bg-slate-700"
                      title={sub.status === 'paused' ? '恢复追更' : '暂停轮询'}
                    >
                      {sub.status === 'paused' ? (
                        <Play className="h-3.5 w-3.5" />
                      ) : (
                        <Pause className="h-3.5 w-3.5" />
                      )}
                    </button>
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        onSelectSub(sub);
                      }}
                      className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-600 transition-colors hover:bg-slate-50 whitespace-nowrap dark:border-slate-700 dark:bg-slate-800 dark:text-slate-300 dark:hover:bg-slate-700"
                      title="详情与筛选规则"
                    >
                      <SlidersHorizontal className="h-3.5 w-3.5" />
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* Manual Share-Link Feed Modal */}
      {feedOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/60 p-4 backdrop-blur-xs"
          onClick={() => !feeding && setFeedOpen(false)}
        >
          <form
            onSubmit={handleFeedSubmit}
            onClick={(e) => e.stopPropagation()}
            className="w-full max-w-lg overflow-hidden rounded-xl border border-slate-200 bg-white shadow-xl dark:border-slate-800 dark:bg-slate-900"
          >
            <div className="flex items-center justify-between border-b border-slate-200 px-5 py-4 dark:border-slate-800">
              <div>
                <h3 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                  手动喂链转存与自动分类归档
                </h3>
                <p className="mt-0.5 text-xs text-slate-500 dark:text-slate-400">
                  粘贴群组或网盘分享文案，自动识别 115 / 阿里云盘链接与提取码并走全链路归档与 STRM 生成。
                </p>
              </div>
              <button
                type="button"
                disabled={feeding}
                onClick={() => setFeedOpen(false)}
                className="rounded-md p-1 text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="space-y-4 p-5">
              <label className="block space-y-1.5">
                <span className="text-xs font-medium text-slate-700 dark:text-slate-300">关联目标订阅</span>
                <select
                  value={feedSubId}
                  onChange={(e) => setFeedSubId(Number(e.target.value))}
                  className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs text-slate-900 dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100"
                >
                  <option value={0}>不关联订阅（仅单次转存归档）</option>
                  {subs.map((s) => (
                    <option key={s.id} value={s.id}>
                      #{s.id} {s.official || s.title} ({s.year || '—'}) · {s.media_type === 'movie' ? '电影' : '剧集'}
                    </option>
                  ))}
                </select>
              </label>

              <label className="block space-y-1.5">
                <span className="text-xs font-medium text-slate-700 dark:text-slate-300">
                  分享链接或完整分享文案（支持自动提取链接与提取码）
                </span>
                <textarea
                  rows={3}
                  value={feedRaw}
                  onChange={(e) => handlePasteChange(e.target.value)}
                  placeholder="例如：https://115cdn.com/s/swxxxx?password=abcd 或包含「提取码：abcd」的整段文案"
                  className="w-full rounded-lg border border-slate-200 bg-white p-3 font-mono text-xs text-slate-900 placeholder:text-slate-400 focus:border-sky-500 focus:outline-none dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100"
                />
              </label>

              <div className="grid gap-3 sm:grid-cols-3">
                <label className="space-y-1.5">
                  <span className="text-xs font-medium text-slate-700 dark:text-slate-300">网盘类型</span>
                  <select
                    value={feedCloud}
                    onChange={(e) => setFeedCloud(e.target.value === 'aliyun' ? 'aliyun' : '115')}
                    className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs dark:border-slate-700 dark:bg-slate-950"
                  >
                    <option value="115">115 网盘</option>
                    <option value="aliyun">阿里云盘（秒传至 115）</option>
                  </select>
                </label>

                <label className="space-y-1.5">
                  <span className="text-xs font-medium text-slate-700 dark:text-slate-300">提取码（选填）</span>
                  <input
                    value={feedPw}
                    onChange={(e) => setFeedPw(e.target.value)}
                    placeholder="自动解析或手填"
                    className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 font-mono text-xs dark:border-slate-700 dark:bg-slate-950"
                  />
                </label>

                <label className="space-y-1.5">
                  <span className="text-xs font-medium text-slate-700 dark:text-slate-300">备注标签（选填）</span>
                  <input
                    value={feedNote}
                    onChange={(e) => setFeedNote(e.target.value)}
                    placeholder="如 4K 杜比视界 全集"
                    className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs dark:border-slate-700 dark:bg-slate-950"
                  />
                </label>
              </div>

              {feedUrl && (
                <div className="rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 font-mono text-[11px] text-slate-600 break-all dark:border-slate-800 dark:bg-slate-950 dark:text-slate-400">
                  识别链接：{feedUrl}
                </div>
              )}
            </div>

            <div className="flex items-center justify-end gap-2 border-t border-slate-200 px-5 py-3.5 dark:border-slate-800">
              <button
                type="button"
                disabled={feeding}
                onClick={() => setFeedOpen(false)}
                className="rounded-lg border border-slate-200 px-3.5 py-2 text-xs font-medium text-slate-600 hover:bg-slate-50 dark:border-slate-700 dark:text-slate-300 dark:hover:bg-slate-800"
              >
                取消
              </button>
              <button
                type="submit"
                disabled={feeding || !feedUrl.trim()}
                className="inline-flex items-center gap-1.5 rounded-lg bg-slate-900 px-4 py-2 text-xs font-medium text-white hover:bg-slate-800 disabled:opacity-50 dark:bg-sky-600 dark:hover:bg-sky-500"
              >
                {feeding ? (
                  <RefreshCw className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Send className="h-3.5 w-3.5" />
                )}
                {feeding ? '转存归档中…' : '立即转存并归档'}
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
}

