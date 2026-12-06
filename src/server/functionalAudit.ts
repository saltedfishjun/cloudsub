import crypto from 'node:crypto';
import type {
  DiagnosticCheckItem,
  EmbyServerMode,
  FunctionalAuditAiScope,
  FunctionalAuditFinding,
  FunctionalAuditFindingCategory,
  FunctionalAuditMode,
  FunctionalAuditProgress,
  FunctionalAuditRecommendation,
  FunctionalAuditState,
  JobStatusItem,
  LibraryItem,
  LlmEffectiveProfile,
  LlmProfileMode,
  LlmSearchProvider,
  LogEntry,
  MediaCategory,
  MediaType,
  PendingItem,
  SafeConfig,
  Subscription,
  SuspectItem,
} from '../types/cloudsub';
import type { CloudSubDatabase } from './db';
import {
  fetchTmdbAlternativeTitles,
  searchTmdb,
  smartResolveTmdbCandidate,
  validateServiceUrl,
} from './drivers';
import { searchDomesticExternal } from './externalRankings';
import {
  computeTitleSimilarityFast,
  normalizeText,
  stripTitleNoiseForSimilarity,
} from './matcher';

export const FUNCTIONAL_AUDIT_RULES_VERSION = 'v2';

const VIDEO_EXT_RE = /\.(mkv|mp4|avi|mov|wmv|flv|ts|m2ts|rmvb|webm|iso|m4v|mpg|mpeg)$/i;
const EP_MARKER_RE = /\bS\d{1,2}E\d{1,4}\b|\bEP?\s?\d{1,4}\b|第\s*\d{1,4}\s*[集话話期回]/i;
const SEASON_DIR_RE = /^(?:season\s*\d+|s\d{1,2}|specials?|sps?|extras?|ova|oad|剧场版|第\s*[0-9一二三四五六七八九十]+\s*季)$/i;
const TMDB_TAG_RE = /\{tmdb-(\d+)\}|\[tmdb(?:id)?[=-](\d+)\]/i;
const YEAR_TAG_RE = /[（(]((?:19|20)\d{2})[)）]|(?:\s|\.)((?:19|20)\d{2})(?:\s|$|\.)/;

export function resolveEffectiveLlmProfile(
  mode: LlmProfileMode | undefined,
  modelName: string,
  llmBase = ''
): { profile: LlmEffectiveProfile; reason: string; batchSize: number } {
  const m = (mode || 'auto') as LlmProfileMode;
  const cleanModel = String(modelName || '').trim();
  if (m === 'small') {
    return {
      profile: 'small',
      reason: `手动指定 · 小模型精简档（${cleanModel || '未填模型'} · 每批 15 条）`,
      batchSize: 15,
    };
  }
  if (m === 'large') {
    return {
      profile: 'large',
      reason: `手动指定 · 大模型深度档（${cleanModel || '未填模型'} · 每批 30 条）`,
      batchSize: 30,
    };
  }

  // Auto-detect from model name & endpoint
  const smallModelRe =
    /(?:^|[-_.:/\s])(0\.5b|1\.5b|2b|3b|4b|6b|7b|8b|9b|12b|13b|14b|mini|nano|tiny|small|haiku|flash-lite|lite)(?:$|[-_.:/\s])/i;
  const largeModelRe =
    /(deepseek|gpt-4|gpt-5|o1|o3|o4|claude|sonnet|opus|gemini-2\.5|gemini-3|gemini-pro|qwen-max|qwen-plus|qwen3-32b|qwen3-235b|32b|70b|72b|120b|235b|405b|doubao-pro|glm-4-plus|kimi|moonshot|grok)/i;

  if (cleanModel && smallModelRe.test(cleanModel) && !/(32b|70b|72b|235b|405b)/i.test(cleanModel)) {
    return {
      profile: 'small',
      reason: `自动识别（${cleanModel}）→ 小模型精简档（每批 15 条）`,
      batchSize: 15,
    };
  }
  if (cleanModel && largeModelRe.test(cleanModel)) {
    return {
      profile: 'large',
      reason: `自动识别（${cleanModel}）→ 大模型深度档（每批 30 条）`,
      batchSize: 30,
    };
  }
  const isLocalHost = /(?:localhost|127\.0\.0\.1|192\.168\.|10\.|172\.(?:1[6-9]|2\d|3[01])\.|:11434|:8080)/i.test(
    llmBase
  );
  if (isLocalHost) {
    return {
      profile: 'small',
      reason: `自动识别（本地接口 ${cleanModel || '默认'}）→ 小模型精简档（每批 15 条）`,
      batchSize: 15,
    };
  }
  return {
    profile: 'large',
    reason: `自动识别（云端 API ${cleanModel || '默认'}）→ 大模型深度档（每批 30 条）`,
    batchSize: 30,
  };
}

export interface WebSearchResultItem {
  title: string;
  snippet: string;
  url?: string;
}

export async function performWebSearchForAi(params: {
  query: string;
  provider: LlmSearchProvider;
  searchUrl?: string;
  apiKey?: string;
}): Promise<{ ok: boolean; provider: LlmSearchProvider; results: WebSearchResultItem[]; msg: string }> {
  const q = String(params.query || '').trim();
  const provider = (params.provider || 'builtin') as LlmSearchProvider;
  if (!q) return { ok: false, provider, results: [], msg: '搜索关键词为空' };

  try {
    if (provider === 'tavily') {
      const key = String(params.apiKey || '').trim();
      if (!key) return { ok: false, provider, results: [], msg: '未配置 Tavily API Key' };
      const endpoint = (params.searchUrl || 'https://api.tavily.com/search').trim();
      const chk = validateServiceUrl(endpoint, { allowLan: true });
      if (!chk.ok) return { ok: false, provider, results: [], msg: `Tavily 地址无效：${chk.reason}` };
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          api_key: key,
          query: q,
          max_results: 5,
          search_depth: 'basic',
        }),
        signal: AbortSignal.timeout(12000),
      });
      const json = (await res.json().catch(() => null)) as {
        results?: Array<{ title?: string; content?: string; url?: string }>;
        detail?: string;
      } | null;
      if (!res.ok) {
        return { ok: false, provider, results: [], msg: json?.detail || `Tavily HTTP ${res.status}` };
      }
      const results: WebSearchResultItem[] = (json?.results || []).slice(0, 5).map((r) => ({
        title: String(r.title || '').trim(),
        snippet: String(r.content || '').slice(0, 260).trim(),
        url: r.url,
      }));
      return { ok: true, provider, results, msg: `Tavily 返回 ${results.length} 条结果` };
    }

    if (provider === 'serper') {
      const key = String(params.apiKey || '').trim();
      if (!key) return { ok: false, provider, results: [], msg: '未配置 Serper API Key' };
      const endpoint = (params.searchUrl || 'https://google.serper.dev/search').trim();
      const chk = validateServiceUrl(endpoint, { allowLan: true });
      if (!chk.ok) return { ok: false, provider, results: [], msg: `Serper 地址无效：${chk.reason}` };
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-API-KEY': key },
        body: JSON.stringify({ q, gl: 'cn', hl: 'zh-cn', num: 5 }),
        signal: AbortSignal.timeout(12000),
      });
      const json = (await res.json().catch(() => null)) as {
        organic?: Array<{ title?: string; snippet?: string; link?: string }>;
        message?: string;
      } | null;
      if (!res.ok) {
        return { ok: false, provider, results: [], msg: json?.message || `Serper HTTP ${res.status}` };
      }
      const results: WebSearchResultItem[] = (json?.organic || []).slice(0, 5).map((r) => ({
        title: String(r.title || '').trim(),
        snippet: String(r.snippet || '').slice(0, 260).trim(),
        url: r.link,
      }));
      return { ok: true, provider, results, msg: `Serper 返回 ${results.length} 条结果` };
    }

    if (provider === 'bocha') {
      const key = String(params.apiKey || '').trim();
      if (!key) return { ok: false, provider, results: [], msg: '未配置 Bocha API Key' };
      const endpoint = (params.searchUrl || 'https://api.bochaai.com/v1/web-search').trim();
      const chk = validateServiceUrl(endpoint, { allowLan: true });
      if (!chk.ok) return { ok: false, provider, results: [], msg: `Bocha 地址无效：${chk.reason}` };
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
        body: JSON.stringify({ query: q, count: 5, summary: true }),
        signal: AbortSignal.timeout(12000),
      });
      const json = (await res.json().catch(() => null)) as {
        data?: { webPages?: { value?: Array<{ name?: string; snippet?: string; summary?: string; url?: string }> } };
        msg?: string;
      } | null;
      if (!res.ok) {
        return { ok: false, provider, results: [], msg: json?.msg || `Bocha HTTP ${res.status}` };
      }
      const list = json?.data?.webPages?.value || [];
      const results: WebSearchResultItem[] = list.slice(0, 5).map((r) => ({
        title: String(r.name || '').trim(),
        snippet: String(r.summary || r.snippet || '').slice(0, 260).trim(),
        url: r.url,
      }));
      return { ok: true, provider, results, msg: `Bocha 返回 ${results.length} 条结果` };
    }

    if (provider === 'searxng') {
      const base = String(params.searchUrl || '').trim().replace(/\/+$/, '');
      if (!base) return { ok: false, provider, results: [], msg: '未配置 SearXNG 服务地址' };
      const chk = validateServiceUrl(base, { allowLan: true });
      if (!chk.ok) return { ok: false, provider, results: [], msg: `SearXNG 地址无效：${chk.reason}` };
      const endpoint = base.endsWith('/search')
        ? `${base}?format=json&language=zh-CN&q=${encodeURIComponent(q)}`
        : `${base}/search?format=json&language=zh-CN&q=${encodeURIComponent(q)}`;
      const res = await fetch(endpoint, {
        headers: { Accept: 'application/json' },
        signal: AbortSignal.timeout(12000),
      });
      const json = (await res.json().catch(() => null)) as {
        results?: Array<{ title?: string; content?: string; url?: string }>;
      } | null;
      if (!res.ok) {
        return { ok: false, provider, results: [], msg: `SearXNG HTTP ${res.status}` };
      }
      const results: WebSearchResultItem[] = (json?.results || []).slice(0, 5).map((r) => ({
        title: String(r.title || '').trim(),
        snippet: String(r.content || '').slice(0, 260).trim(),
        url: r.url,
      }));
      return { ok: true, provider, results, msg: `SearXNG 返回 ${results.length} 条结果` };
    }

    // Default 'builtin': Zero-key multi-source (Douban/Bangumi + zh.wikipedia + DuckDuckGo Instant)
    const results: WebSearchResultItem[] = [];
    const [domRes, wikiRes] = await Promise.allSettled([
      searchDomesticExternal({ kw: q, kind: 'multi' }),
      fetch(
        `https://zh.wikipedia.org/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(
          q
        )}&utf8=&format=json&srlimit=3`,
        {
          headers: { 'User-Agent': 'CloudSub-Audit/1.0' },
          signal: AbortSignal.timeout(7000),
        }
      ).then((r) => (r.ok ? r.json() : null)),
    ]);

    if (domRes.status === 'fulfilled' && domRes.value.ok) {
      for (const item of domRes.value.items.slice(0, 4)) {
        results.push({
          title: `${item.title}${item.year ? ` (${item.year})` : ''} [${item.media_type === 'movie' ? '电影' : '剧集'}]`,
          snippet: `${item.original_title ? `原名/别名：${item.original_title} · ` : ''}${String(
            item.overview || ''
          ).slice(0, 140)}`,
          url: item.external_url,
        });
      }
    }

    if (wikiRes.status === 'fulfilled' && wikiRes.value) {
      const wSearch = (wikiRes.value as { query?: { search?: Array<{ title?: string; snippet?: string }> } })?.query
        ?.search;
      if (Array.isArray(wSearch)) {
        for (const w of wSearch.slice(0, 3)) {
          const cleanSnippet = String(w.snippet || '')
            .replace(/<[^>]+>/g, '')
            .replace(/&quot;/g, '"')
            .replace(/&amp;/g, '&')
            .trim();
          results.push({
            title: `[维基百科] ${String(w.title || '').trim()}`,
            snippet: cleanSnippet.slice(0, 220),
          });
        }
      }
    }

    if (results.length === 0) {
      const ddgRes = await fetch(
        `https://api.duckduckgo.com/?q=${encodeURIComponent(q)}&format=json&no_html=1&skip_disambig=1`,
        { signal: AbortSignal.timeout(6000) }
      )
        .then((r) => (r.ok ? r.json() : null))
        .catch(() => null);
      const ddg = ddgRes as {
        Heading?: string;
        AbstractText?: string;
        AbstractURL?: string;
        RelatedTopics?: Array<{ Text?: string; FirstURL?: string }>;
      } | null;
      if (ddg?.AbstractText) {
        results.push({
          title: ddg.Heading || q,
          snippet: ddg.AbstractText.slice(0, 240),
          url: ddg.AbstractURL,
        });
      } else if (Array.isArray(ddg?.RelatedTopics)) {
        for (const rt of ddg.RelatedTopics.slice(0, 3)) {
          if (rt.Text) {
            results.push({ title: q, snippet: rt.Text.slice(0, 220), url: rt.FirstURL });
          }
        }
      }
    }

    return {
      ok: results.length > 0,
      provider: 'builtin',
      results: results.slice(0, 6),
      msg: results.length > 0 ? `内置免 Key 检索返回 ${results.length} 条结果` : '内置免 Key 检索未命中结果',
    };
  } catch (err) {
    return {
      ok: false,
      provider,
      results: [],
      msg: `检索请求异常：${(err as Error).message}`,
    };
  }
}

interface RawAuditEntity {
  entityKey: string;
  entityType: 'cloud115_dir' | 'library_item';
  scope: 'cloud_115' | 'local_strm' | 'dual_library';
  folderCid?: string;
  libraryItemId?: string;
  currentPath: string;
  folderName: string;
  cleanFolderTitle: string;
  folderYear?: string;
  folderTmdbId?: number;
  categoryHint?: 'movie' | 'tv';
  boundTmdbId?: number;
  boundMediaType?: MediaType;
  boundTitle?: string;
  boundOriginalTitle?: string;
  boundAlias?: string;
  boundYear?: string;
  videoCount: number;
  sampleFiles: string[];
  fingerprint: string;
  ruleFindings: Array<{
    severity: 'high' | 'medium' | 'low';
    category: FunctionalAuditFindingCategory;
    detail: string;
  }>;
}

function parseFolderPathMeta(relPath: string): {
  showRelPath: string;
  showDirName: string;
  cleanTitle: string;
  year?: string;
  tmdbId?: number;
  categoryHint?: 'movie' | 'tv';
  isShowLevel: boolean;
} {
  const segs = relPath
    .split('/')
    .map((s) => s.trim())
    .filter(Boolean);
  if (segs.length === 0) {
    return { showRelPath: '/', showDirName: '', cleanTitle: '', isShowLevel: false };
  }

  // Collapse trailing season/special folder into its parent show folder
  let showSegs = [...segs];
  while (showSegs.length >= 2 && SEASON_DIR_RE.test(showSegs[showSegs.length - 1])) {
    showSegs = showSegs.slice(0, -1);
  }
  const showDirName = showSegs[showSegs.length - 1] || '';
  const showRelPath = `/${showSegs.join('/')}`;
  const fullJoined = showSegs.join('/');

  let categoryHint: 'movie' | 'tv' | undefined;
  if (/(?:^|\/)(?:电影|华语电影|外语电影|动画电影|剧场版|movies?)(?:\/|$)/i.test(fullJoined)) {
    categoryHint = 'movie';
  } else if (/(?:^|\/)(?:电视剧|剧集|连续剧|动漫|国漫|日漫|番剧|综艺|纪录片|tv|series|anime)(?:\/|$)/i.test(fullJoined)) {
    categoryHint = 'tv';
  }

  const tm = showDirName.match(TMDB_TAG_RE);
  const tmdbId = tm ? Number(tm[1] || tm[2]) || undefined : undefined;
  const ym = showDirName.match(YEAR_TAG_RE);
  const year = ym ? ym[1] || ym[2] : undefined;

  let cleanTitle = showDirName
    .replace(TMDB_TAG_RE, ' ')
    .replace(/[（(](?:19|20)\d{2}[)）]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  cleanTitle = stripTitleNoiseForSimilarity(cleanTitle) || cleanTitle;

  // Consider depth >= 2 or having a tmdb tag/year as a show-level directory (skip top category containers like /电影 or /动漫/日本动漫)
  const isGenericContainer =
    /^(?:媒体库|影视|电影|电视剧|剧集|动漫|综艺|纪录片|华语电影|外语电影|动画电影|国产剧|欧美剧|日韩剧|日漫|日本动漫|国产动漫|国漫|欧美动漫|中转站|待整理|回收站|115|media|movies?|tv|anime)$/i.test(
      showDirName
    );
  const isShowLevel = !isGenericContainer && (showSegs.length >= 2 || Boolean(tmdbId) || Boolean(year));

  return {
    showRelPath,
    showDirName,
    cleanTitle,
    year,
    tmdbId,
    categoryHint,
    isShowLevel,
  };
}

function detectMixedFileStems(sampleFiles: string[]): { mixed: boolean; stems: string[] } {
  const stems = new Set<string>();
  for (const name of sampleFiles) {
    const noExt = name.replace(VIDEO_EXT_RE, '');
    const stripped = stripTitleNoiseForSimilarity(noExt)
      .replace(/S\d{1,2}E\d{1,4}.*$/i, '')
      .replace(/EP?\d{1,4}.*$/i, '')
      .replace(/第\s*\d{1,4}\s*[集话話期回].*$/i, '')
      .trim();
    const norm = normalizeText(stripped);
    if (norm.length >= 2) {
      stems.add(stripped);
    }
  }
  const stemList = [...stems];
  if (stemList.length < 2) return { mixed: false, stems: stemList };

  // Cluster by title similarity >= 0.72 so "航海王" and "海贼王" stay in ONE cluster!
  const clusters: string[] = [];
  for (const st of stemList) {
    const belongs = clusters.some((rep) => computeTitleSimilarityFast(st, rep) >= 0.72);
    if (!belongs) clusters.push(st);
  }
  return { mixed: clusters.length >= 2, stems: clusters.slice(0, 4) };
}

export interface FunctionalAuditRunnerDeps {
  db: CloudSubDatabase;
  getServerMode: () => EmbyServerMode;
  getLibraryItems: () => LibraryItem[];
  getSubs: () => Subscription[];
  getLlmConfig: () => {
    base: string;
    model: string;
    apiKey: string;
    profileMode: LlmProfileMode;
    webSearchEnable: boolean;
    searchProvider: LlmSearchProvider;
    searchUrl: string;
    searchApiKey: string;
  };
  getTmdbConfig: () => {
    base: string;
    apiKey: string;
    proxy?: string;
  };
  predictRectifyTarget: (meta: {
    tmdbId: number;
    mediaType: MediaType;
    title: string;
    year?: string;
    genres?: string[];
    region?: string;
  }) => {
    predictedCategory: MediaCategory;
    predictedCategoryFolder: string;
    predictedSubCategory: string;
    canonicalShowDir: string;
    targetPath: string;
  };
  addLog: (level: 'INFO' | 'WARN' | 'ERROR', stage: string, msg: string) => void;
}

interface AiBatchVerdictItem {
  id: string;
  verdict: 'ok' | 'wrong_match' | 'mixed_files' | 'wrong_category';
  suggested_title?: string;
  suggested_year?: string;
  suggested_type?: 'tv' | 'movie';
  confidence?: number;
  reason?: string;
}

function extractJsonObjectFromLlm(raw: string): Record<string, unknown> | null {
  let cleaned = String(raw || '').trim();
  // Strip <think>...</think> blocks produced by reasoning models
  cleaned = cleaned.replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
  const fenceMatch = cleaned.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenceMatch) cleaned = fenceMatch[1].trim();
  const start = cleaned.indexOf('{');
  const end = cleaned.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try {
    return JSON.parse(cleaned.slice(start, end + 1)) as Record<string, unknown>;
  } catch {
    return null;
  }
}

async function callLlmAuditBatchWithTools(params: {
  base: string;
  model: string;
  apiKey: string;
  profile: LlmEffectiveProfile;
  allowTools: boolean;
  allowWebSearch: boolean;
  searchProvider: LlmSearchProvider;
  searchUrl: string;
  searchApiKey: string;
  tmdbBase: string;
  tmdbApiKey: string;
  tmdbProxy?: string;
  batchItems: Array<{
    id: string;
    path: string;
    boundTitle: string;
    boundYear: string;
    boundTmdbId: number;
    mediaType: string;
    videoCount: number;
    sampleFiles: string[];
    ruleHints: string[];
  }>;
}): Promise<{
  ok: boolean;
  verdicts: AiBatchVerdictItem[];
  toolsUsed: string[];
  toolCallCount: number;
  error?: string;
}> {
  const cleanBase = (params.base || '').trim().replace(/\/+$/, '');
  if (!cleanBase) {
    return { ok: false, verdicts: [], toolsUsed: [], toolCallCount: 0, error: '未配置 LLM 接口基址' };
  }
  const chk = validateServiceUrl(cleanBase, { allowLan: true });
  if (!chk.ok) {
    return { ok: false, verdicts: [], toolsUsed: [], toolCallCount: 0, error: `LLM 地址校验失败：${chk.reason}` };
  }
  const endpoint = cleanBase.endsWith('/chat/completions') ? cleanBase : `${cleanBase}/chat/completions`;
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (params.apiKey.trim()) {
    headers.Authorization = `Bearer ${params.apiKey.trim()}`;
  }

  const systemPrompt =
    params.profile === 'large'
      ? `你是资深中文影视媒体库质检专家，负责核验 115 网盘与 Emby 媒体库中的目录/文件识别是否错位（例如《海贼王》被错认成《海贼王女》、剧场版混入正剧、同名不同年份混淆、电影与剧集分区颠倒、单目录混放多部无关作品）。
重要规则：
1. 必须识别常见的两岸三地官译与别名（如 海贼王=航海王=ONE PIECE，死神=境·界=BLEACH，链锯人=电锯人，进击的巨人=進擊的巨人），同作品不同译名属于正常(ok)，切勿误判。
2. 当遇到不确定的译名、冷门番剧、疑似同名不同年份或前缀相近片名时，若已提供工具，请按需调用 search_tmdb / search_douban_bangumi / web_search 查证后再下结论。
3. 最终只输出严格 JSON（不要附加任何多余文字），格式：
{"results":[{"id":"条目id","verdict":"ok|wrong_match|mixed_files|wrong_category","suggested_title":"仅异常时填最准确官方中文名","suggested_year":"仅异常时填4位年份","suggested_type":"tv|movie","confidence":0.95,"reason":"简明中文原因"}]}`
      : `你是中文影视媒体库自检助手。逐条核验每条影视目录是否存在错片（如海贼王错认海贼王女）、混片或分类错误。注意：同作品译名差异（海贼王=航海王=ONE PIECE）属于正常 ok。只返回严格 JSON：
{"results":[{"id":"条目id","verdict":"ok|wrong_match|mixed_files|wrong_category","suggested_title":"异常时填真实片名","suggested_year":"4位年份","suggested_type":"tv|movie","confidence":0.9,"reason":"简短原因"}]}`;

  const compactPayload = params.batchItems.map((it) => ({
    id: it.id,
    path: it.path,
    bound: it.boundTitle
      ? `${it.boundTitle}${it.boundYear ? ` (${it.boundYear})` : ''}${it.boundTmdbId ? ` [tmdb:${it.boundTmdbId}]` : ''}`
      : '未绑定',
    type: it.mediaType || 'unknown',
    videos: it.videoCount,
    samples: it.sampleFiles.slice(0, params.profile === 'large' ? 5 : 3),
    ...(it.ruleHints.length > 0 ? { hints: it.ruleHints } : {}),
  }));

  const messages: Array<Record<string, unknown>> = [
    { role: 'system', content: systemPrompt },
    {
      role: 'user',
      content: `请核验以下 ${compactPayload.length} 条影视条目，仅输出 JSON：\n${JSON.stringify(compactPayload)}`,
    },
  ];

  const tools = params.allowTools
    ? [
        {
          type: 'function',
          function: {
            name: 'search_tmdb',
            description: '实时检索 TMDB 影视条目及多语言官方别名，用于核实片名、年份、电影/剧集类型。',
            parameters: {
              type: 'object',
              properties: {
                query: { type: 'string', description: '片名关键词（中文或外文原名）' },
                media_type: { type: 'string', enum: ['multi', 'tv', 'movie'], description: '媒体类型，默认 multi' },
              },
              required: ['query'],
            },
          },
        },
        {
          type: 'function',
          function: {
            name: 'search_douban_bangumi',
            description: '检索豆瓣与 Bangumi 中文影视/动漫百科信息，适合核对国漫、日漫译名、剧场版与上映年份。',
            parameters: {
              type: 'object',
              properties: {
                query: { type: 'string', description: '中文片名或别名' },
              },
              required: ['query'],
            },
          },
        },
        ...(params.allowWebSearch
          ? [
              {
                type: 'function',
                function: {
                  name: 'web_search',
                  description: '按需联网搜索冷门译名、字幕组别名、同系列剧场版与正剧区分或上映年份。',
                  parameters: {
                    type: 'object',
                    properties: {
                      query: { type: 'string', description: '搜索关键词' },
                    },
                    required: ['query'],
                  },
                },
              },
            ]
          : []),
      ]
    : [];

  const toolsUsed: string[] = [];
  let toolCallCount = 0;
  let useTools = tools.length > 0;
  const maxRounds = useTools ? (params.profile === 'large' ? 4 : 2) : 1;
  const maxToolCallsPerBatch = params.profile === 'large' ? 6 : 3;

  for (let round = 0; round < maxRounds; round++) {
    const bodyObj: Record<string, unknown> = {
      model: params.model || 'qwen3.5-9b',
      messages,
      temperature: 0,
      max_tokens: params.profile === 'large' ? 2800 : 1400,
    };
    if (useTools && toolCallCount < maxToolCallsPerBatch) {
      bodyObj.tools = tools;
      bodyObj.tool_choice = 'auto';
    }

    let res: Response;
    try {
      res = await fetch(endpoint, {
        method: 'POST',
        headers,
        body: JSON.stringify(bodyObj),
        signal: AbortSignal.timeout(params.profile === 'large' ? 55000 : 35000),
      });
    } catch (err) {
      return {
        ok: false,
        verdicts: [],
        toolsUsed,
        toolCallCount,
        error: `LLM 网络请求失败：${(err as Error).message}`,
      };
    }

    const json = (await res.json().catch(() => null)) as {
      choices?: Array<{
        message?: {
          role?: string;
          content?: string | null;
          reasoning_content?: string | null;
          tool_calls?: Array<{
            id?: string;
            type?: string;
            function?: { name?: string; arguments?: string };
          }>;
        };
      }>;
      error?: { message?: string };
    } | null;

    if (!res.ok) {
      // Graceful downgrade: if upstream rejected 'tools', retry once without tools!
      if (useTools && (res.status === 400 || res.status === 422 || res.status === 501)) {
        useTools = false;
        continue;
      }
      return {
        ok: false,
        verdicts: [],
        toolsUsed,
        toolCallCount,
        error: json?.error?.message || `LLM HTTP ${res.status}`,
      };
    }

    const msg = json?.choices?.[0]?.message;
    const tCalls = Array.isArray(msg?.tool_calls) ? msg.tool_calls : [];

    if (useTools && tCalls.length > 0 && toolCallCount < maxToolCallsPerBatch && round < maxRounds - 1) {
      messages.push({
        role: 'assistant',
        content: msg?.content || '',
        tool_calls: tCalls,
      });

      for (const tc of tCalls) {
        if (toolCallCount >= maxToolCallsPerBatch) break;
        const fnName = String(tc.function?.name || '').trim();
        let fnArgs: Record<string, unknown> = {};
        try {
          fnArgs = JSON.parse(String(tc.function?.arguments || '{}')) as Record<string, unknown>;
        } catch {
          fnArgs = {};
        }
        const query = String(fnArgs.query || '').trim();
        toolCallCount += 1;
        let toolOutput: unknown = { ok: false, msg: '未知工具或关键词为空' };

        if (fnName === 'search_tmdb' && query) {
          toolsUsed.push(`search_tmdb("${query}")`);
          if (params.tmdbApiKey) {
            const mt =
              fnArgs.media_type === 'tv' || fnArgs.media_type === 'movie' ? fnArgs.media_type : 'multi';
            const sr = await searchTmdb({
              base: params.tmdbBase,
              apiKey: params.tmdbApiKey,
              kw: query,
              kind: mt,
            });
            const top = sr.items.slice(0, 4);
            const enriched = await Promise.all(
              top.map(async (c) => {
                const alts = await fetchTmdbAlternativeTitles({
                  base: params.tmdbBase,
                  apiKey: params.tmdbApiKey,
                  tmdbId: c.tmdb_id,
                  mediaType: c.media_type,
                }).catch(() => []);
                return {
                  tmdb_id: c.tmdb_id,
                  media_type: c.media_type,
                  title: c.title,
                  original_title: c.original_title,
                  year: c.year,
                  alt_titles: alts.slice(0, 6),
                };
              })
            );
            toolOutput = { ok: sr.ok, items: enriched };
          } else {
            const dom = await searchDomesticExternal({ kw: query, kind: 'multi' });
            toolOutput = {
              ok: dom.ok,
              note: '未配置 TMDB Key，已自动回退豆瓣/Bangumi',
              items: dom.items.slice(0, 4).map((x) => ({
                title: x.title,
                original_title: x.original_title,
                year: x.year,
                media_type: x.media_type,
              })),
            };
          }
        } else if (fnName === 'search_douban_bangumi' && query) {
          toolsUsed.push(`search_douban_bangumi("${query}")`);
          const dom = await searchDomesticExternal({ kw: query, kind: 'multi' });
          toolOutput = {
            ok: dom.ok,
            items: dom.items.slice(0, 5).map((x) => ({
              title: x.title,
              original_title: x.original_title,
              year: x.year,
              media_type: x.media_type,
              overview: String(x.overview || '').slice(0, 120),
            })),
          };
        } else if (fnName === 'web_search' && query) {
          toolsUsed.push(`web_search("${query}")`);
          const ws = await performWebSearchForAi({
            query,
            provider: params.searchProvider,
            searchUrl: params.searchUrl,
            apiKey: params.searchApiKey,
          });
          toolOutput = {
            ok: ws.ok,
            provider: ws.provider,
            results: ws.results.slice(0, 5),
          };
        }

        messages.push({
          role: 'tool',
          tool_call_id: tc.id || `call_${toolCallCount}`,
          content: JSON.stringify(toolOutput).slice(0, 2600),
        });
      }
      continue;
    }

    const rawText = String(msg?.content || msg?.reasoning_content || '').trim();
    const parsed = extractJsonObjectFromLlm(rawText);
    const list = Array.isArray(parsed?.results) ? parsed.results : [];
    const verdicts: AiBatchVerdictItem[] = [];
    for (const r of list) {
      if (!r || typeof r !== 'object') continue;
      const obj = r as Record<string, unknown>;
      const id = String(obj.id || '').trim();
      const verdictRaw = String(obj.verdict || 'ok').trim();
      if (!id) continue;
      const verdict: AiBatchVerdictItem['verdict'] =
        verdictRaw === 'wrong_match' || verdictRaw === 'mixed_files' || verdictRaw === 'wrong_category'
          ? verdictRaw
          : 'ok';
      verdicts.push({
        id,
        verdict,
        suggested_title: obj.suggested_title ? String(obj.suggested_title).trim() : undefined,
        suggested_year: obj.suggested_year ? String(obj.suggested_year).replace(/[^\d]/g, '').slice(0, 4) : undefined,
        suggested_type: obj.suggested_type === 'movie' || obj.suggested_type === 'tv' ? obj.suggested_type : undefined,
        confidence: typeof obj.confidence === 'number' ? Math.max(0, Math.min(1, obj.confidence)) : undefined,
        reason: obj.reason ? String(obj.reason).trim().slice(0, 200) : undefined,
      });
    }
    return { ok: true, verdicts, toolsUsed: [...new Set(toolsUsed)], toolCallCount };
  }

  return {
    ok: false,
    verdicts: [],
    toolsUsed: [...new Set(toolsUsed)],
    toolCallCount,
    error: 'AI 达到最大工具调用轮次仍未输出最终结果',
  };
}

export class FunctionalAuditManager {
  private deps: FunctionalAuditRunnerDeps;
  private stopRequested = false;
  private runningPromise: Promise<void> | null = null;
  private progress: FunctionalAuditProgress;

  constructor(deps: FunctionalAuditRunnerDeps) {
    this.deps = deps;
    const llmCfg = deps.getLlmConfig();
    const eff = resolveEffectiveLlmProfile(llmCfg.profileMode, llmCfg.model, llmCfg.base);
    this.progress = {
      status: 'idle',
      mode: 'incremental',
      aiEnabled: Boolean(llmCfg.base.trim()),
      aiScope: 'suspects_only',
      effectiveProfile: eff.profile,
      effectiveProfileReason: eff.reason,
      allowTools: llmCfg.webSearchEnable,
      batchSize: eff.batchSize,
      totalEntities: 0,
      skippedByWatermark: 0,
      targetEntities: 0,
      processedEntities: 0,
      currentBatch: 0,
      totalBatches: 0,
      ruleFlaggedCount: 0,
      aiReviewedCount: 0,
      aiToolCallsCount: 0,
      startedAt: 0,
      updatedAt: 0,
      lastMessage: '尚未执行功能性自检（基于 115 信息库与本地媒体库离线巡检，不消耗 115 接口频次）',
    };
  }

  getState(): FunctionalAuditState {
    const llmCfg = this.deps.getLlmConfig();
    const eff = resolveEffectiveLlmProfile(llmCfg.profileMode, llmCfg.model, llmCfg.base);
    const idxStats = this.deps.db.getCloud115IndexStats();
    const wmStats = this.deps.db.getAuditWatermarkStats();
    const findings = this.deps.db.listAuditFindings<FunctionalAuditFinding>();
    const severityOrder = { high: 0, medium: 1, low: 2 };
    const statusOrder = { open: 0, queued_rectify: 1, ignored: 2 };
    findings.sort((a, b) => {
      const sd = (statusOrder[a.status] ?? 9) - (statusOrder[b.status] ?? 9);
      if (sd !== 0) return sd;
      const sv = (severityOrder[a.severity] ?? 9) - (severityOrder[b.severity] ?? 9);
      if (sv !== 0) return sv;
      return (b.updatedAt || 0) - (a.updatedAt || 0);
    });

    const openList = findings.filter((f) => f.status === 'open');
    return {
      progress: {
        ...this.progress,
        ...(this.progress.status === 'idle'
          ? {
              effectiveProfile: eff.profile,
              effectiveProfileReason: eff.reason,
              batchSize: eff.batchSize,
            }
          : {}),
      },
      serverMode: this.deps.getServerMode(),
      effectiveProfile: eff.profile,
      effectiveProfileReason: eff.reason,
      stats: {
        cloud115Folders: idxStats.pathFolderCount,
        cloud115Files: idxStats.fileCount,
        libraryItems: this.deps.getLibraryItems().length,
        watermarkTotal: wmStats.total,
        watermarkIgnored: wmStats.ignored,
        openFindings: openList.length,
        highFindings: openList.filter((f) => f.severity === 'high').length,
        mediumFindings: openList.filter((f) => f.severity === 'medium').length,
        lowFindings: openList.filter((f) => f.severity === 'low').length,
        ignoredFindings: findings.filter((f) => f.status === 'ignored').length,
        queuedFindings: findings.filter((f) => f.status === 'queued_rectify').length,
      },
      findings,
    };
  }

  stop(): { ok: boolean; msg: string } {
    if (this.progress.status !== 'running') {
      return { ok: true, msg: '当前没有运行中的自检任务' };
    }
    this.stopRequested = true;
    this.progress.lastMessage = '正在完成当前批次后暂停，已扫描批次的水印与结果已保留…';
    return { ok: true, msg: '已请求暂停自检，当前批次结束后立即保存进度' };
  }

  ignoreFinding(findingId: string, ignored: boolean): { ok: boolean; msg: string; finding?: FunctionalAuditFinding } {
    const all = this.deps.db.listAuditFindings<FunctionalAuditFinding>();
    const hit = all.find((f) => f.id === findingId);
    if (!hit) return { ok: false, msg: '未找到对应自检条目' };
    hit.status = ignored ? 'ignored' : 'open';
    hit.updatedAt = Math.floor(Date.now() / 1000);
    this.deps.db.upsertAuditFinding(hit);
    this.deps.db.setAuditWatermarkIgnored(hit.entityKey, ignored, hit.fingerprint);
    return {
      ok: true,
      msg: ignored ? `已将「${hit.title}」标记为正常并加入忽略白名单` : `已恢复「${hit.title}」为待处理状态`,
      finding: hit,
    };
  }

  markFindingQueued(findingId: string): void {
    const all = this.deps.db.listAuditFindings<FunctionalAuditFinding>();
    const hit = all.find((f) => f.id === findingId);
    if (!hit) return;
    hit.status = 'queued_rectify';
    hit.updatedAt = Math.floor(Date.now() / 1000);
    this.deps.db.upsertAuditFinding(hit);
  }

  resetWatermarks(): { ok: boolean; msg: string } {
    if (this.progress.status === 'running') {
      return { ok: false, msg: '自检正在运行，请先暂停后再重置水印' };
    }
    this.deps.db.clearAuditWatermarks();
    this.progress = {
      ...this.progress,
      status: 'idle',
      processedEntities: 0,
      skippedByWatermark: 0,
      ruleFlaggedCount: 0,
      aiReviewedCount: 0,
      aiToolCallsCount: 0,
      lastMessage: '已清空全部自检水印与历史报告，下次运行将执行全新全量扫描',
    };
    return { ok: true, msg: '已重置自检水印与历史异常记录' };
  }

  start(opts: {
    mode?: FunctionalAuditMode;
    aiEnabled?: boolean;
    aiScope?: FunctionalAuditAiScope;
    profileOverride?: LlmProfileMode;
    allowTools?: boolean;
  }): { ok: boolean; msg: string; state: FunctionalAuditState } {
    if (this.progress.status === 'running') {
      return { ok: false, msg: '功能性自检已在运行中，请等待当前任务完成或先暂停', state: this.getState() };
    }
    const llmCfg = this.deps.getLlmConfig();
    const chosenProfileMode = opts.profileOverride || llmCfg.profileMode || 'auto';
    const eff = resolveEffectiveLlmProfile(chosenProfileMode, llmCfg.model, llmCfg.base);
    const mode: FunctionalAuditMode = opts.mode === 'full' ? 'full' : 'incremental';
    const aiEnabled = opts.aiEnabled !== undefined ? Boolean(opts.aiEnabled) : Boolean(llmCfg.base.trim());
    const aiScope: FunctionalAuditAiScope = opts.aiScope === 'all_batches' ? 'all_batches' : 'suspects_only';
    const allowTools = opts.allowTools !== undefined ? Boolean(opts.allowTools) : llmCfg.webSearchEnable;

    this.stopRequested = false;
    const nowSec = Math.floor(Date.now() / 1000);
    this.progress = {
      status: 'running',
      mode,
      aiEnabled,
      aiScope,
      effectiveProfile: eff.profile,
      effectiveProfileReason: eff.reason,
      allowTools,
      batchSize: eff.batchSize,
      totalEntities: 0,
      skippedByWatermark: 0,
      targetEntities: 0,
      processedEntities: 0,
      currentBatch: 0,
      totalBatches: 0,
      ruleFlaggedCount: 0,
      aiReviewedCount: 0,
      aiToolCallsCount: 0,
      startedAt: nowSec,
      updatedAt: nowSec,
      lastMessage: '正在从 115 信息库与本地媒体库聚合待检目录…',
    };

    this.runningPromise = this.runLoop({
      mode,
      aiEnabled,
      aiScope,
      effectiveProfile: eff.profile,
      batchSize: eff.batchSize,
      allowTools,
    }).catch((err) => {
      this.progress.status = 'error';
      this.progress.errorMessage = (err as Error).message;
      this.progress.lastMessage = `自检异常中止：${(err as Error).message}`;
      this.progress.updatedAt = Math.floor(Date.now() / 1000);
      this.deps.addLog('ERROR', '功能自检', this.progress.lastMessage);
    });

    return {
      ok: true,
      msg: `已启动${mode === 'full' ? '全量分批' : '增量'}功能性自检（${eff.reason}）`,
      state: this.getState(),
    };
  }

  private collectEntities(): {
    entities: RawAuditEntity[];
    has115Index: boolean;
    hasLibrary: boolean;
  } {
    const folders = this.deps.db.listCloud115FoldersForAudit();
    const libItems = this.deps.getLibraryItems();
    const subs = this.deps.getSubs();
    const serverMode = this.deps.getServerMode();
    const has115Index = folders.length > 0;
    const hasLibrary = libItems.length > 0;

    // Lookup maps for library & subs
    const libByTmdb = new Map<string, LibraryItem[]>();
    const libByNormTitle = new Map<string, LibraryItem[]>();
    const subByTmdb = new Map<string, Subscription>();
    for (const s of subs) {
      if (s.tmdb_id > 0) subByTmdb.set(`${s.media_type}:${s.tmdb_id}`, s);
    }
    for (const li of libItems) {
      if (li.tmdb_id > 0) {
        const k = `${li.media_type}:${li.tmdb_id}`;
        const arr = libByTmdb.get(k) || [];
        arr.push(li);
        libByTmdb.set(k, arr);
        const kAny = `any:${li.tmdb_id}`;
        const arrAny = libByTmdb.get(kAny) || [];
        arrAny.push(li);
        libByTmdb.set(kAny, arrAny);
      }
      const nt = normalizeText(li.title);
      if (nt) {
        const arr = libByNormTitle.get(nt) || [];
        arr.push(li);
        libByNormTitle.set(nt, arr);
      }
    }

    // Group 115 folders into show-level directories (merging Season 1 / S01 subfolders into their parent show)
    const showGroupMap = new Map<
      string,
      {
        cid: string;
        showRelPath: string;
        showDirName: string;
        cleanTitle: string;
        year?: string;
        tmdbId?: number;
        categoryHint?: 'movie' | 'tv';
        files: Array<{ name: string; size: number; updatedAt: number }>;
      }
    >();

    for (const f of folders) {
      const meta = parseFolderPathMeta(f.relPath);
      if (!meta.isShowLevel) continue;
      let grp = showGroupMap.get(meta.showRelPath);
      if (!grp) {
        grp = {
          cid: f.cid,
          showRelPath: meta.showRelPath,
          showDirName: meta.showDirName,
          cleanTitle: meta.cleanTitle,
          year: meta.year,
          tmdbId: meta.tmdbId,
          categoryHint: meta.categoryHint,
          files: [],
        };
        showGroupMap.set(meta.showRelPath, grp);
      } else if (f.relPath === meta.showRelPath) {
        // Prefer the actual show root CID over a season subfolder CID
        grp.cid = f.cid;
      }
      for (const file of f.files) {
        if (VIDEO_EXT_RE.test(file.name)) {
          grp.files.push({ name: file.name, size: file.size, updatedAt: file.updatedAt });
        }
      }
    }

    // Track duplicate TMDB IDs across 115 folders
    const folderTmdbCounts = new Map<number, string[]>();
    for (const grp of showGroupMap.values()) {
      if (grp.tmdbId && grp.tmdbId > 0) {
        const arr = folderTmdbCounts.get(grp.tmdbId) || [];
        arr.push(grp.showRelPath);
        folderTmdbCounts.set(grp.tmdbId, arr);
      }
    }

    const matchedLibIds = new Set<string>();
    const entities: RawAuditEntity[] = [];

    for (const grp of showGroupMap.values()) {
      const entityKey = `c115:${grp.cid}`;
      const videoFiles = grp.files.sort((a, b) => a.name.localeCompare(b.name));
      const videoCount = videoFiles.length;
      const sampleFiles =
        videoCount <= 5
          ? videoFiles.map((f) => f.name)
          : [
              videoFiles[0].name,
              videoFiles[Math.floor(videoCount / 3)].name,
              videoFiles[Math.floor((videoCount * 2) / 3)].name,
              videoFiles[videoCount - 1].name,
            ];

      // Find linked library / sub metadata
      let linkedLib: LibraryItem | undefined;
      if (grp.tmdbId) {
        const hits = libByTmdb.get(`any:${grp.tmdbId}`);
        if (hits && hits.length > 0) linkedLib = hits[0];
      }
      if (!linkedLib && grp.cleanTitle) {
        const hits = libByNormTitle.get(normalizeText(grp.cleanTitle));
        if (hits && hits.length > 0) linkedLib = hits[0];
      }
      if (linkedLib) matchedLibIds.add(linkedLib.id);

      const boundTmdbId = grp.tmdbId || linkedLib?.tmdb_id || undefined;
      const boundMediaType: MediaType | undefined =
        linkedLib?.media_type || (grp.categoryHint === 'movie' ? 'movie' : grp.categoryHint === 'tv' ? 'tv' : undefined);
      const linkedSub = boundTmdbId
        ? subByTmdb.get(`${boundMediaType || 'tv'}:${boundTmdbId}`) ||
          subByTmdb.get(`tv:${boundTmdbId}`) ||
          subByTmdb.get(`movie:${boundTmdbId}`)
        : undefined;

      const boundTitle = linkedLib?.title || linkedSub?.title || undefined;
      const boundOriginalTitle = linkedSub?.official || undefined;
      const boundAlias = linkedSub?.alias || undefined;
      const boundYear = linkedLib?.year || linkedSub?.year || undefined;

      const ruleFindings: RawAuditEntity['ruleFindings'] = [];

      // Rule 1: Empty show directory
      if (videoCount === 0) {
        ruleFindings.push({
          severity: 'low',
          category: 'empty_dir',
          detail: '115 信息库中该影视目录下未检出任何视频文件（可能为空目录或尚未同步子目录）',
        });
      }

      // Rule 2: Duplicate TMDB ID folders
      if (grp.tmdbId && (folderTmdbCounts.get(grp.tmdbId)?.length || 0) > 1) {
        const peers = (folderTmdbCounts.get(grp.tmdbId) || []).filter((p) => p !== grp.showRelPath);
        ruleFindings.push({
          severity: 'medium',
          category: 'duplicate_tmdb',
          detail: `检测到重复的 {tmdb-${grp.tmdbId}} 目录，冲突目录：${peers.slice(0, 2).join('、')}`,
        });
      }

      // Rule 3: Title / Year mismatch against bound Library/Sub metadata
      if (boundTitle && grp.cleanTitle) {
        const combinedAlias = [boundOriginalTitle || '', boundAlias || ''].filter(Boolean).join(', ');
        const sim = computeTitleSimilarityFast(grp.cleanTitle, boundTitle, combinedAlias);
        if (sim < 0.65) {
          ruleFindings.push({
            severity: 'high',
            category: 'title_mismatch',
            detail: `目录名「${grp.cleanTitle}」与当前绑定片名《${boundTitle}》相似度仅 ${Math.round(
              sim * 100
            )}%（疑似错认或前缀碰撞，例如海贼王/海贼王女）`,
          });
        }
      }
      if (grp.year && boundYear) {
        const yDiff = Math.abs(Number(grp.year) - Number(boundYear));
        if (Number.isFinite(yDiff) && yDiff >= 3) {
          ruleFindings.push({
            severity: 'high',
            category: 'title_mismatch',
            detail: `目录年份 (${grp.year}) 与绑定条目年份 (${boundYear}) 相差 ${yDiff} 年，极可能匹配到同名/相近片名条目`,
          });
        }
      }

      // Rule 4: Mixed unrelated video files inside the same folder
      if (videoCount >= 2) {
        const mixedCheck = detectMixedFileStems(sampleFiles);
        if (mixedCheck.mixed) {
          ruleFindings.push({
            severity: 'high',
            category: 'mixed_files',
            detail: `同一目录内检测到多个不相关片名前缀的视频（${mixedCheck.stems.join(' / ')}），疑似混片`,
          });
        }
      }

      // Rule 5: Category / MediaType mismatch
      if (videoCount > 0) {
        const epHits = sampleFiles.filter((fn) => EP_MARKER_RE.test(fn)).length;
        if (grp.categoryHint === 'movie' && videoCount >= 3 && epHits >= 2) {
          ruleFindings.push({
            severity: 'medium',
            category: 'category_mismatch',
            detail: `位于电影分类路径下，但包含 ${videoCount} 个带分集编号的视频文件，疑似剧集/动漫错放电影分区`,
          });
        } else if (grp.categoryHint === 'movie' && linkedLib?.media_type === 'tv') {
          ruleFindings.push({
            severity: 'medium',
            category: 'category_mismatch',
            detail: `目录位于电影分区，但媒体库绑定为剧集《${linkedLib.title}》`,
          });
        } else if (grp.categoryHint === 'tv' && linkedLib?.media_type === 'movie' && videoCount === 1 && epHits === 0) {
          ruleFindings.push({
            severity: 'medium',
            category: 'category_mismatch',
            detail: `目录位于剧集/动漫分区，但仅含单个无集号视频且媒体库绑定为电影《${linkedLib.title}》`,
          });
        }
      }

      // Rule 6: Missing TMDB tag
      if (!grp.tmdbId && !boundTmdbId && videoCount > 0) {
        ruleFindings.push({
          severity: 'medium',
          category: 'missing_tmdb_tag',
          detail: '目录名未携带 {tmdb-id} 标签且在媒体库/订阅中未找到 TMDB 绑定，易触发后续误刮削',
        });
      }

      // Rule 7: Dual-library gap (115 has videos, but local Emby / Standalone library doesn't have it)
      if (hasLibrary && videoCount > 0 && !linkedLib) {
        ruleFindings.push({
          severity: 'medium',
          category: 'dual_lib_gap',
          detail:
            serverMode === 'pure_standalone'
              ? '115 信息库存在该影视目录及视频文件，但独立片库中未收录（可能尚未扫描入库或命名无法识别）'
              : '115 信息库存在该影视目录及视频文件，但 Emby 媒体库缓存中未匹配到该片（可能漏生成 STRM 或刮削失败）',
        });
      }

      const maxMtime = videoFiles.reduce((acc, f) => Math.max(acc, f.updatedAt || 0), 0);
      const fpRaw = JSON.stringify([
        FUNCTIONAL_AUDIT_RULES_VERSION,
        grp.showRelPath,
        grp.tmdbId || 0,
        boundTmdbId || 0,
        boundTitle || '',
        boundYear || '',
        videoCount,
        maxMtime,
        sampleFiles.slice(0, 3),
        Boolean(linkedLib),
      ]);
      const fingerprint = crypto.createHash('sha1').update(fpRaw).digest('hex').slice(0, 16);

      entities.push({
        entityKey,
        entityType: 'cloud115_dir',
        scope: 'cloud_115',
        folderCid: grp.cid,
        libraryItemId: linkedLib?.id,
        currentPath: grp.showRelPath,
        folderName: grp.showDirName,
        cleanFolderTitle: grp.cleanTitle,
        folderYear: grp.year,
        folderTmdbId: grp.tmdbId,
        categoryHint: grp.categoryHint,
        boundTmdbId,
        boundMediaType,
        boundTitle,
        boundOriginalTitle,
        boundAlias,
        boundYear,
        videoCount,
        sampleFiles,
        fingerprint,
        ruleFindings,
      });
    }

    // Also audit local Emby / Standalone library items that weren't matched to any 115 folder (or have issues of their own)
    const libTmdbCounts = new Map<string, number>();
    for (const li of libItems) {
      if (li.tmdb_id > 0) {
        const k = `${li.media_type}:${li.tmdb_id}`;
        libTmdbCounts.set(k, (libTmdbCounts.get(k) || 0) + 1);
      }
    }

    for (const li of libItems) {
      if (matchedLibIds.has(li.id)) continue;
      const entityKey = `lib:${li.id}`;
      const ruleFindings: RawAuditEntity['ruleFindings'] = [];

      if (li.tmdb_id <= 0) {
        ruleFindings.push({
          severity: 'medium',
          category: 'missing_tmdb_tag',
          detail: `本地媒体库条目《${li.title}》缺少 TMDB ID，无法参与精准追更与去重对账`,
        });
      } else if ((libTmdbCounts.get(`${li.media_type}:${li.tmdb_id}`) || 0) > 1) {
        ruleFindings.push({
          severity: 'medium',
          category: 'duplicate_tmdb',
          detail: `本地媒体库中存在多个相同 TMDB 条目（tmdb-${li.tmdb_id} · 《${li.title}》），可能导致重复海报`,
        });
      }

      if (has115Index) {
        ruleFindings.push({
          severity: 'low',
          category: 'dual_lib_gap',
          detail:
            serverMode === 'pure_standalone'
              ? `独立片库中存在《${li.title}》，但在 115 信息库索引中未找到对应目录（可能源文件已移动或删除）`
              : `Emby 媒体库中存在《${li.title}》，但在 115 信息库索引中未找到对应目录（可能为幽灵条目、本地硬盘资源或 115 尚未同步该分区）`,
        });
      }

      const fpRaw = JSON.stringify([
        FUNCTIONAL_AUDIT_RULES_VERSION,
        li.id,
        li.title,
        li.year,
        li.tmdb_id,
        li.media_type,
        li.have_eps,
        has115Index,
      ]);
      const fingerprint = crypto.createHash('sha1').update(fpRaw).digest('hex').slice(0, 16);

      entities.push({
        entityKey,
        entityType: 'library_item',
        scope: serverMode === 'pure_standalone' ? 'dual_library' : 'local_strm',
        libraryItemId: li.id,
        currentPath: li.library_path || `/${li.title}${li.year ? ` (${li.year})` : ''}`,
        folderName: li.title,
        cleanFolderTitle: stripTitleNoiseForSimilarity(li.title) || li.title,
        folderYear: li.year || undefined,
        boundTmdbId: li.tmdb_id > 0 ? li.tmdb_id : undefined,
        boundMediaType: li.media_type,
        boundTitle: li.title,
        boundYear: li.year || undefined,
        videoCount: li.have_eps || 0,
        sampleFiles: [],
        fingerprint,
        ruleFindings,
      });
    }

    return { entities, has115Index, hasLibrary };
  }

  private async verifyRecommendationAgainstTmdb(params: {
    suggestedTitle: string;
    suggestedYear?: string;
    suggestedType?: MediaType;
  }): Promise<FunctionalAuditRecommendation | undefined> {
    const title = String(params.suggestedTitle || '').trim();
    if (!title) return undefined;
    const tmdbCfg = this.deps.getTmdbConfig();
    const preferType: 'tv' | 'movie' | 'any' = params.suggestedType || 'any';

    if (tmdbCfg.apiKey.trim()) {
      const resolved = await smartResolveTmdbCandidate({
        base: tmdbCfg.base,
        apiKey: tmdbCfg.apiKey,
        query: title,
        hintYear: params.suggestedYear,
        preferMediaType: preferType,
      }).catch(() => null);

      if (resolved?.item) {
        const b = resolved.item;
        const pred = this.deps.predictRectifyTarget({
          tmdbId: b.tmdb_id,
          mediaType: b.media_type,
          title: b.title,
          year: b.year,
          genres: b.genres,
        });
        return {
          source: 'tmdb',
          tmdbId: b.tmdb_id,
          mediaType: b.media_type,
          title: b.title,
          originalTitle: b.original_title,
          year: b.year,
          poster: b.poster,
          targetPath: pred.targetPath,
          predictedCategory: pred.predictedCategory,
          predictedSubCategory: pred.predictedSubCategory,
          verifiedByTmdb: true,
        };
      }
    }

    // Fallback: domestic Douban/Bangumi if no TMDB key or TMDB lookup missed
    const dom = await searchDomesticExternal({ kw: title, kind: preferType === 'any' ? 'multi' : preferType }).catch(() => null);
    if (dom?.ok && dom.items.length > 0) {
      const hit = dom.items.find((x) => computeTitleSimilarityFast(title, x.title, x.original_title || '') >= 0.72);
      if (hit) {
        return {
          source: 'domestic',
          tmdbId: 0,
          mediaType: hit.media_type,
          title: hit.title,
          originalTitle: hit.original_title,
          year: hit.year,
          poster: hit.poster,
          verifiedByTmdb: false,
        };
      }
    }
    return undefined;
  }

  private async runLoop(params: {
    mode: FunctionalAuditMode;
    aiEnabled: boolean;
    aiScope: FunctionalAuditAiScope;
    effectiveProfile: LlmEffectiveProfile;
    batchSize: number;
    allowTools: boolean;
  }): Promise<void> {
    const { entities, has115Index, hasLibrary } = this.collectEntities();
    const validKeys = new Set(entities.map((e) => e.entityKey));
    this.deps.db.deleteAuditFindingsNotInKeys(validKeys);

    const watermarks = this.deps.db.getAuditWatermarks();
    const targets: RawAuditEntity[] = [];
    let skippedByWatermark = 0;

    for (const ent of entities) {
      const wm = watermarks.get(ent.entityKey);
      // Always skip items explicitly ignored by user for the exact same fingerprint
      if (wm && wm.ignored && wm.ignoredFp === ent.fingerprint) {
        skippedByWatermark += 1;
        continue;
      }
      if (params.mode === 'incremental' && wm && wm.fingerprint === ent.fingerprint) {
        skippedByWatermark += 1;
        continue;
      }
      targets.push(ent);
    }

    const totalBatches = Math.max(1, Math.ceil(targets.length / params.batchSize));
    this.progress.totalEntities = entities.length;
    this.progress.skippedByWatermark = skippedByWatermark;
    this.progress.targetEntities = targets.length;
    this.progress.totalBatches = targets.length === 0 ? 0 : totalBatches;
    this.progress.updatedAt = Math.floor(Date.now() / 1000);

    if (!has115Index && !hasLibrary) {
      this.progress.status = 'completed';
      this.progress.finishedAt = Math.floor(Date.now() / 1000);
      this.progress.lastMessage =
        '115 信息库与本地媒体库目前均为空，请先执行一次「同步 115 信息库」或「同步 Emby 媒体库」后再运行自检';
      return;
    }

    if (targets.length === 0) {
      this.progress.status = 'completed';
      this.progress.finishedAt = Math.floor(Date.now() / 1000);
      this.progress.lastMessage = `增量自检完成：共 ${entities.length} 条记录均未发生变化（跳过 ${skippedByWatermark} 条未变更/已忽略项）`;
      this.deps.addLog('INFO', '功能自检', this.progress.lastMessage);
      return;
    }

    const llmCfg = this.deps.getLlmConfig();
    const tmdbCfg = this.deps.getTmdbConfig();
    const canRunAi = params.aiEnabled && Boolean(llmCfg.base.trim());

    for (let bIdx = 0; bIdx < totalBatches; bIdx++) {
      if (this.stopRequested) {
        this.progress.status = 'paused';
        this.progress.updatedAt = Math.floor(Date.now() / 1000);
        this.progress.lastMessage = `已暂停在第 ${bIdx}/${totalBatches} 批（已完成 ${this.progress.processedEntities}/${targets.length} 条，下次增量将继续剩余条目）`;
        this.deps.addLog('INFO', '功能自检', this.progress.lastMessage);
        return;
      }

      const batch = targets.slice(bIdx * params.batchSize, (bIdx + 1) * params.batchSize);
      this.progress.currentBatch = bIdx + 1;
      this.progress.lastMessage = `正在执行第 ${bIdx + 1}/${totalBatches} 批（规则体检${canRunAi ? ' + AI 语义复核' : ''}）…`;
      this.progress.updatedAt = Math.floor(Date.now() / 1000);

      // Decide which entities in this batch should be sent to AI
      const aiCandidates = canRunAi
        ? params.aiScope === 'all_batches'
          ? batch.filter((e) => e.videoCount > 0 || e.entityType === 'library_item')
          : batch.filter(
              (e) =>
                e.ruleFindings.some(
                  (rf) =>
                    rf.category === 'title_mismatch' ||
                    rf.category === 'mixed_files' ||
                    rf.category === 'category_mismatch' ||
                    rf.category === 'missing_tmdb_tag'
                ) ||
                (!e.boundTmdbId && e.videoCount > 0)
            )
        : [];

      const aiVerdictMap = new Map<string, AiBatchVerdictItem>();
      let batchToolsUsed: string[] = [];

      if (aiCandidates.length > 0) {
        const aiRes = await callLlmAuditBatchWithTools({
          base: llmCfg.base,
          model: llmCfg.model,
          apiKey: llmCfg.apiKey,
          profile: params.effectiveProfile,
          allowTools: params.allowTools,
          allowWebSearch: params.allowTools && llmCfg.webSearchEnable,
          searchProvider: llmCfg.searchProvider,
          searchUrl: llmCfg.searchUrl,
          searchApiKey: llmCfg.searchApiKey,
          tmdbBase: tmdbCfg.base,
          tmdbApiKey: tmdbCfg.apiKey,
          tmdbProxy: tmdbCfg.proxy,
          batchItems: aiCandidates.map((e) => ({
            id: e.entityKey,
            path: e.currentPath,
            boundTitle: e.boundTitle || '',
            boundYear: e.boundYear || e.folderYear || '',
            boundTmdbId: e.boundTmdbId || 0,
            mediaType: e.boundMediaType || e.categoryHint || 'unknown',
            videoCount: e.videoCount,
            sampleFiles: e.sampleFiles,
            ruleHints: e.ruleFindings.map((rf) => rf.detail),
          })),
        });
        this.progress.aiReviewedCount += aiCandidates.length;
        this.progress.aiToolCallsCount += aiRes.toolCallCount;
        batchToolsUsed = aiRes.toolsUsed;

        if (aiRes.ok) {
          for (const v of aiRes.verdicts) {
            aiVerdictMap.set(v.id, v);
          }
        } else if (aiRes.error) {
          this.deps.addLog('WARN', '功能自检', `第 ${bIdx + 1} 批 AI 复核跳过（回退纯规则）：${aiRes.error}`);
        }
      }

      const nowSec = Math.floor(Date.now() / 1000);
      const batchFindings: FunctionalAuditFinding[] = [];
      const batchWatermarks: Array<{
        entityKey: string;
        entityType: string;
        fingerprint: string;
        status: string;
        checkedAt: number;
        aiCheckedAt?: number;
      }> = [];

      for (const ent of batch) {
        const aiV = aiVerdictMap.get(ent.entityKey);
        const hasRule = ent.ruleFindings.length > 0;
        const aiFlagged = Boolean(aiV && aiV.verdict !== 'ok');

        if (hasRule) this.progress.ruleFlaggedCount += 1;

        if (hasRule || aiFlagged) {
          // Determine primary category & severity
          let primaryCat: FunctionalAuditFindingCategory = ent.ruleFindings[0]?.category || 'ai_semantic_mismatch';
          let severity: 'high' | 'medium' | 'low' = ent.ruleFindings[0]?.severity || 'medium';
          if (aiFlagged && aiV) {
            if (aiV.verdict === 'wrong_match') {
              primaryCat = hasRule ? primaryCat : 'ai_semantic_mismatch';
              severity = 'high';
            } else if (aiV.verdict === 'mixed_files') {
              primaryCat = 'mixed_files';
              severity = 'high';
            } else if (aiV.verdict === 'wrong_category') {
              primaryCat = 'category_mismatch';
              severity = severity === 'high' ? 'high' : 'medium';
            }
          }

          // Secondary TMDB verification to eliminate AI hallucinated IDs
          let recommendation: FunctionalAuditRecommendation | undefined;
          if (aiFlagged && aiV?.suggested_title) {
            recommendation = await this.verifyRecommendationAgainstTmdb({
              suggestedTitle: aiV.suggested_title,
              suggestedYear: aiV.suggested_year,
              suggestedType: aiV.suggested_type,
            });
          } else if (
            !aiFlagged &&
            (primaryCat === 'title_mismatch' || primaryCat === 'missing_tmdb_tag') &&
            ent.cleanFolderTitle
          ) {
            recommendation = await this.verifyRecommendationAgainstTmdb({
              suggestedTitle: ent.cleanFolderTitle,
              suggestedYear: ent.folderYear,
              suggestedType: ent.categoryHint,
            });
          }

          // Avoid recommending the exact same TMDB ID already bound
          if (
            recommendation &&
            recommendation.tmdbId > 0 &&
            ent.boundTmdbId &&
            recommendation.tmdbId === ent.boundTmdbId &&
            primaryCat === 'ai_semantic_mismatch'
          ) {
            recommendation = undefined;
          }

          const ruleSummary = ent.ruleFindings.map((r) => r.detail).join('；');
          const detail = ruleSummary || aiV?.reason || '检测到疑似识别异常';

          batchFindings.push({
            id: `aud_${crypto.createHash('md5').update(ent.entityKey).digest('hex').slice(0, 12)}`,
            entityKey: ent.entityKey,
            entityType: ent.entityType,
            scope: ent.scope,
            severity,
            category: primaryCat,
            title: ent.boundTitle || ent.cleanFolderTitle || ent.folderName || ent.currentPath,
            currentPath: ent.currentPath,
            folderCid: ent.folderCid,
            libraryItemId: ent.libraryItemId,
            boundTmdbId: ent.boundTmdbId,
            boundTitle: ent.boundTitle,
            boundYear: ent.boundYear,
            videoCount: ent.videoCount,
            sampleFiles: ent.sampleFiles.slice(0, 5),
            detail,
            aiReason: aiV?.reason,
            aiConfidence: aiV?.confidence,
            aiToolsUsed: aiFlagged && batchToolsUsed.length > 0 ? batchToolsUsed.slice(0, 4) : undefined,
            recommendation,
            fingerprint: ent.fingerprint,
            status: 'open',
            detectedBy: hasRule && aiFlagged ? 'rule+ai' : aiFlagged ? 'ai' : 'rule',
            updatedAt: nowSec,
          });
        }

        batchWatermarks.push({
          entityKey: ent.entityKey,
          entityType: ent.entityType,
          fingerprint: ent.fingerprint,
          status: hasRule || aiFlagged ? 'issue' : 'ok',
          checkedAt: nowSec,
          aiCheckedAt: aiVerdictMap.has(ent.entityKey) ? nowSec : 0,
        });
      }

      // Persist each batch immediately so pause/restart preserves progress!
      this.deps.db.replaceAuditFindingsForEntities(
        batch.map((e) => e.entityKey),
        batchFindings
      );
      this.deps.db.upsertAuditWatermarks(batchWatermarks);

      this.progress.processedEntities += batch.length;
      this.progress.updatedAt = nowSec;
    }

    const doneAt = Math.floor(Date.now() / 1000);
    this.progress.status = 'completed';
    this.progress.finishedAt = doneAt;
    this.progress.updatedAt = doneAt;
    const latestState = this.getState();
    this.progress.lastMessage = `${params.mode === 'full' ? '全量分批' : '增量'}自检完成：共核验 ${
      this.progress.processedEntities
    } 条（跳过未变更 ${skippedByWatermark} 条），发现 ${latestState.stats.openFindings} 条待处理异常${
      this.progress.aiReviewedCount > 0
        ? ` · AI 复核 ${this.progress.aiReviewedCount} 条${
            this.progress.aiToolCallsCount > 0 ? `（按需工具查询 ${this.progress.aiToolCallsCount} 次）` : ''
          }`
        : ''
    }`;
    this.deps.addLog('INFO', '功能自检', this.progress.lastMessage);
  }
}

export function redactSensitiveText(raw: string): string {
  if (!raw) return '';
  let out = String(raw);
  // Mask user:pass@ in URLs (proxies, emby, etc.)
  out = out.replace(/(https?:\/\/|socks5h?:\/\/)([^:@/\s]+):([^@/\s]+)@/gi, '$1***:***@');
  // Mask Bearer / Basic auth headers
  out = out.replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._\-~+/]+=*/gi, '$1 [REDACTED]');
  // Mask 115 cookie tokens (UID=..., CID=..., SEID=..., KID=...)
  out = out.replace(/\b(UID|CID|SEID|KID|acw_tc)=[^;\s"'&]+/gi, '$1=[REDACTED]');
  // Mask common query/body secret parameters
  out = out.replace(
    /((?:api_?key|token|access_token|refresh_token|secret|password|passwd|cookie|sign|X-Emby-Token|X-API-KEY)\s*[:=]\s*["']?)([^&\s;"',}]+)/gi,
    '$1[REDACTED]'
  );
  // Mask sk-... / ro_... / cs_... API keys
  out = out.replace(/\b(?:sk|ro|cs|tvly)-[A-Za-z0-9_-]{12,}\b/g, '[REDACTED_KEY]');
  return out;
}

function fmtIso(tsSec?: number): string {
  if (!tsSec || !Number.isFinite(tsSec)) return '未记录';
  try {
    return new Date(tsSec * 1000).toISOString().replace('T', ' ').slice(0, 19) + ' UTC';
  } catch {
    return String(tsSec);
  }
}

export interface ReadOnlyReportInput {
  cfg: SafeConfig;
  auditState: FunctionalAuditState;
  diagnostics?: DiagnosticCheckItem[];
  subs: Subscription[];
  library: LibraryItem[];
  pending: PendingItem[];
  suspects: SuspectItem[];
  jobs: JobStatusItem[];
  logs: LogEntry[];
  cloud115Folders: Array<{
    cid: string;
    relPath: string;
    syncedAt: number;
    itemCount: number;
    files: Array<{ fid: string; name: string; size: number; updatedAt: number }>;
  }>;
  wordsReplaceRuleCount: number;
  focusKeyword?: string;
}

export interface ReadOnlySelfCheckReportResult {
  generatedAt: number;
  focusKeyword: string;
  fileNameBase: string;
  markdown: string;
  json: Record<string, unknown>;
}

const AUDIT_CATEGORY_TEXT: Record<FunctionalAuditFindingCategory, string> = {
  title_mismatch: '片名/年份错位',
  ai_semantic_mismatch: 'AI 语义错片',
  mixed_files: '同目录混片',
  category_mismatch: '分类分区错位',
  missing_tmdb_tag: '缺少 TMDB 标识',
  duplicate_tmdb: '重复 TMDB 条目',
  dual_lib_gap: '双库对齐缺失',
  empty_dir: '空目录',
};

export function buildReadOnlySelfCheckReport(input: ReadOnlyReportInput): ReadOnlySelfCheckReportResult {
  const nowSec = Math.floor(Date.now() / 1000);
  const focus = String(input.focusKeyword || '').trim();
  const focusLower = focus.toLowerCase();
  const cfg = input.cfg;
  const st = input.auditState;
  const dateStamp = new Date(nowSec * 1000).toISOString().slice(0, 16).replace(/[-:T]/g, '');

  const safeConfigSnapshot = {
    server_mode: cfg.emby_server_mode === 'pure_standalone' ? 'pure_standalone (独立片库模式)' : 'proxy (Emby 反代模式)',
    library_root_path: cfg.library_root_path,
    cdir_path: cfg.cdir_path,
    category_dirs: cfg.category_dirs,
    min_score: cfg.min_score,
    poll_interval_min: cfg.poll_interval_min,
    auto_transfer: cfg.auto_transfer,
    done_action: cfg.done_action,
    strm_enable: cfg.strm_enable,
    strm_redirect_mode: cfg.strm_redirect_mode,
    strm_count: cfg.strm_count ?? 0,
    emby_proxy_enable: cfg.emby_proxy_enable,
    emby_proxy_port: cfg.emby_proxy_port,
    tmdb_base: redactSensitiveText(cfg.tmdb_base),
    tmdb_proxy_configured: Boolean(cfg.tmdb_proxy),
    pansou_configured: Boolean(cfg.pansou_url),
    llm_model: cfg.llm_model || '(未配置)',
    llm_profile_mode: cfg.llm_profile_mode || 'auto',
    llm_effective_profile: st.effectiveProfileReason,
    llm_web_search_enable: cfg.llm_web_search_enable !== false,
    llm_search_provider: cfg.llm_search_provider || 'builtin',
    words_replace_rules: input.wordsReplaceRuleCount,
    credentials_status: {
      cookie115: cfg.has_115cookie ? `已配置 (UID ${cfg.p115_uid_masked || '已脱敏'})` : '未配置',
      aliyun: cfg.has_ali ? (cfg.ali_auth_circuit_open ? '已配置(认证熔断)' : '已配置') : '未配置',
      tmdb_api_key: cfg.has_tmdb_key ? '已配置' : '未配置',
      emby_api_key: cfg.has_emby_key ? '已配置' : '未配置',
      llm_api_key: cfg.has_llm_key ? '已配置' : '未配置',
      llm_search_api_key: cfg.has_llm_search_key ? '已配置' : '未配置',
      wecom_secret: cfg.has_wecom_secret ? '已配置' : '未配置',
    },
  };

  const openFindings = st.findings.filter((f) => f.status === 'open').slice(0, 80);
  const queuedFindings = st.findings.filter((f) => f.status === 'queued_rectify').slice(0, 20);
  const warnErrLogs = input.logs
    .filter((l) => l.level === 'ERROR' || l.level === 'WARN')
    .slice(0, 40)
    .map((l) => ({
      ts: fmtIso(l.ts),
      level: l.level,
      stage: l.stage,
      msg: redactSensitiveText(l.msg).slice(0, 280),
    }));

  const pendingSummary = input.pending.slice(0, 15).map((p) => ({
    id: p.id,
    title: p.title,
    year: p.year,
    media_type: p.media_type,
    cloud: p.cloud,
    score: p.score,
    reason: redactSensitiveText(p.reason).slice(0, 180),
    ai_verdict: redactSensitiveText(p.ai_verdict || '').slice(0, 160),
    note: redactSensitiveText(p.note || '').slice(0, 140),
  }));

  const suspectsSummary = input.suspects.slice(0, 15).map((s) => ({
    id: s.id,
    title: s.title,
    kind: s.kind,
    rounds: s.rounds,
    reason: redactSensitiveText(s.reason).slice(0, 180),
    last_note: redactSensitiveText(s.last_note || '').slice(0, 140),
  }));

  const jobsSummary = input.jobs.map((j) => ({
    key: j.key,
    name: j.name,
    enabled: j.enabled,
    interval: j.interval_label,
    last_status: j.last_status,
    last_run_at: fmtIso(j.last_run_at),
    last_summary: redactSensitiveText(j.last_summary || '').slice(0, 180),
  }));

  // Optional focused entity trace (e.g. focus="海贼王")
  let focusTrace: Record<string, unknown> | null = null;
  if (focusLower) {
    const matchText = (t?: string) => String(t || '').toLowerCase().includes(focusLower);
    const matchedSubs = input.subs
      .filter((s) => matchText(s.title) || matchText(s.official) || matchText(s.alias) || String(s.tmdb_id) === focus)
      .slice(0, 12)
      .map((s) => ({
        id: s.id,
        tmdb_id: s.tmdb_id,
        media_type: s.media_type,
        title: s.title,
        official: s.official,
        alias: s.alias,
        year: s.year,
        status: s.status,
        state: s.state,
        eps: `${s.have_eps}/${s.total_eps}`,
      }));

    const matchedLib = input.library
      .filter((li) => matchText(li.title) || matchText(li.library_path) || String(li.tmdb_id) === focus)
      .slice(0, 12)
      .map((li) => ({
        id: li.id,
        tmdb_id: li.tmdb_id,
        media_type: li.media_type,
        title: li.title,
        year: li.year,
        category: `${li.category}/${li.sub_category}`,
        library_path: li.library_path,
        have_eps: li.have_eps,
        file_count: li.file_count,
      }));

    const matched115 = input.cloud115Folders
      .filter(
        (d) =>
          matchText(d.relPath) ||
          d.files.some((f) => matchText(f.name))
      )
      .slice(0, 15)
      .map((d) => ({
        cid: d.cid,
        rel_path: d.relPath,
        file_count: d.files.length,
        sample_files: d.files.slice(0, 6).map((f) => f.name),
      }));

    const matchedFindings = st.findings
      .filter(
        (f) =>
          matchText(f.title) ||
          matchText(f.currentPath) ||
          matchText(f.detail) ||
          matchText(f.recommendation?.title)
      )
      .slice(0, 15);

    const matchedPending = input.pending
      .filter((p) => matchText(p.title) || matchText(p.note) || matchText(p.reason))
      .slice(0, 10)
      .map((p) => ({
        id: p.id,
        title: p.title,
        year: p.year,
        score: p.score,
        reason: redactSensitiveText(p.reason).slice(0, 180),
        note: redactSensitiveText(p.note).slice(0, 140),
      }));

    const matchedLogs = input.logs
      .filter((l) => matchText(l.msg) || matchText(l.stage))
      .slice(0, 25)
      .map((l) => ({
        ts: fmtIso(l.ts),
        level: l.level,
        stage: l.stage,
        msg: redactSensitiveText(l.msg).slice(0, 260),
      }));

    focusTrace = {
      keyword: focus,
      subs: matchedSubs,
      library: matchedLib,
      cloud115_folders: matched115,
      audit_findings: matchedFindings,
      pending: matchedPending,
      logs: matchedLogs,
    };
  }

  // Build crisp, structured Markdown report optimized for human + AI debugging
  const md: string[] = [];
  md.push(`# CloudSub 只读功能自检报告`);
  md.push('');
  md.push(`- 生成时间：${fmtIso(nowSec)}`);
  md.push(`- 运行模式：${safeConfigSnapshot.server_mode}`);
  md.push(`- 脱敏声明：本报告为纯只读快照，已自动脱敏 Cookie、API Key、Token 及代理密码`);
  if (focus) {
    md.push(`- 定向排查关键词：**${focus}**`);
  }
  md.push('');

  md.push(`## 1. 系统与数据规模概览`);
  md.push('');
  md.push(`| 指标 | 当前值 |`);
  md.push(`| --- | --- |`);
  md.push(`| 115 信息库索引 | ${st.stats.cloud115Folders} 个目录 / ${st.stats.cloud115Files} 个文件 |`);
  md.push(`| 本地媒体库条目 | ${st.stats.libraryItems} 条 |`);
  md.push(`| 订阅总数 | ${input.subs.length} 条（活跃 ${input.subs.filter((s) => s.status === 'active').length} / 已完结 ${input.subs.filter((s) => s.status === 'done').length}） |`);
  md.push(`| 待确认 / 疑似队列 | 待确认 ${input.pending.length} 条 / 疑似 ${input.suspects.length} 条 |`);
  md.push(`| 本地 STRM 数量 | ${cfg.strm_count ?? 0} 个（${cfg.strm_enable ? `已开启 · ${cfg.strm_redirect_mode}` : '已关闭'}） |`);
  md.push(`| 自检水印与异常 | 已检水印 ${st.stats.watermarkTotal}（忽略 ${st.stats.watermarkIgnored}） · 待处理异常 **${st.stats.openFindings}**（高危 ${st.stats.highFindings} / 中危 ${st.stats.mediumFindings} / 低危 ${st.stats.lowFindings}） |`);
  md.push(`| AI 自检档位 | ${safeConfigSnapshot.llm_effective_profile} · 联网源 \`${safeConfigSnapshot.llm_search_provider}\`（${safeConfigSnapshot.llm_web_search_enable ? '已启用' : '已关闭'}） |`);
  md.push('');

  md.push(`### 脱敏配置与凭据状态`);
  md.push(`- 媒体库根路径：\`${safeConfigSnapshot.library_root_path}\` · 暂存目录：\`${safeConfigSnapshot.cdir_path}\``);
  md.push(`- 分类目录：电影=\`${cfg.category_dirs.movie}\` / 剧集=\`${cfg.category_dirs.tv}\` / 动漫=\`${cfg.category_dirs.anime}\` / 纪录片=\`${cfg.category_dirs.documentary}\``);
  md.push(`- 匹配阈值：\`${cfg.min_score}\` · 标题纠偏规则：${input.wordsReplaceRuleCount} 条 · 轮询间隔：${cfg.poll_interval_min} 分钟`);
  md.push(
    `- 凭据配置：115=${safeConfigSnapshot.credentials_status.cookie115} | 阿里=${safeConfigSnapshot.credentials_status.aliyun} | TMDB=${safeConfigSnapshot.credentials_status.tmdb_api_key} | Emby=${safeConfigSnapshot.credentials_status.emby_api_key} | LLM=${safeConfigSnapshot.credentials_status.llm_api_key} | 搜索=${safeConfigSnapshot.credentials_status.llm_search_api_key}`
  );
  md.push('');

  if (input.diagnostics && input.diagnostics.length > 0) {
    md.push(`## 2. 环境与外部服务连通性`);
    md.push('');
    md.push(`| 检查项 | 状态 | 耗时 | 详情 |`);
    md.push(`| --- | --- | --- | --- |`);
    for (const d of input.diagnostics) {
      const stLabel = d.status === 'ok' ? '正常' : d.status === 'error' ? '异常' : d.status === 'warn' ? '提示' : '未配置';
      md.push(`| ${d.label} | ${stLabel} | ${d.latencyMs ?? 0}ms | ${redactSensitiveText(d.detail).replace(/\|/g, '/')} |`);
    }
    md.push('');
  }

  if (focusTrace) {
    md.push(`## ${input.diagnostics?.length ? '3' : '2'}. 定向排查追踪：「${focus}」`);
    md.push('');
    const fSubs = focusTrace.subs as Array<Record<string, unknown>>;
    const fLib = focusTrace.library as Array<Record<string, unknown>>;
    const f115 = focusTrace.cloud115_folders as Array<Record<string, unknown>>;
    const fAud = focusTrace.audit_findings as FunctionalAuditFinding[];
    const fPend = focusTrace.pending as Array<Record<string, unknown>>;
    const fLogs = focusTrace.logs as Array<Record<string, unknown>>;

    md.push(`- 命中订阅：${fSubs.length} 条 | 命中媒体库：${fLib.length} 条 | 命中 115 目录：${f115.length} 个 | 命中自检异常：${fAud.length} 条 | 命中待确认：${fPend.length} 条 | 命中日志：${fLogs.length} 条`);
    md.push('');
    if (fSubs.length > 0) {
      md.push(`**订阅记录**`);
      for (const s of fSubs) {
        md.push(`- #${s.id} 《${s.title}》(${s.year || '?'}) [${s.media_type} · tmdb-${s.tmdb_id}] 状态=${s.status}/${s.state} 集数=${s.eps}${s.alias ? ` 别名=${s.alias}` : ''}`);
      }
      md.push('');
    }
    if (fLib.length > 0) {
      md.push(`**本地媒体库记录**`);
      for (const li of fLib) {
        md.push(`- 《${li.title}》(${li.year || '?'}) [${li.media_type} · tmdb-${li.tmdb_id}] 分类=${li.category} 路径=\`${li.library_path}\` 集数=${li.have_eps}`);
      }
      md.push('');
    }
    if (f115.length > 0) {
      md.push(`**115 信息库目录与样本文件**`);
      for (const d of f115) {
        const samples = Array.isArray(d.sample_files) ? (d.sample_files as string[]).join('、') : '';
        md.push(`- \`${d.rel_path}\` (cid=${d.cid}, ${d.file_count} 文件)${samples ? ` · 样本：${samples}` : ''}`);
      }
      md.push('');
    }
    if (fAud.length > 0) {
      md.push(`**自检异常命中**`);
      for (const f of fAud) {
        md.push(`- [${f.severity}/${AUDIT_CATEGORY_TEXT[f.category] || f.category}] \`${f.currentPath}\` — ${f.detail}${f.recommendation ? ` → 推荐：${f.recommendation.title} (${f.recommendation.year || ''}) {tmdb-${f.recommendation.tmdbId}}` : ''}`);
      }
      md.push('');
    }
    if (fPend.length > 0) {
      md.push(`**待确认命中**`);
      for (const p of fPend) {
        md.push(`- #${p.id} 《${p.title}》(${p.year || '?'}) score=${p.score} 原因=${p.reason}`);
      }
      md.push('');
    }
    if (fLogs.length > 0) {
      md.push(`**相关运行日志（最近 ${fLogs.length} 条）**`);
      for (const l of fLogs) {
        md.push(`- \`${l.ts}\` [${l.level}][${l.stage}] ${l.msg}`);
      }
      md.push('');
    }
  }

  md.push(`## 功能性自检异常清单（待处理 ${openFindings.length} 条）`);
  md.push('');
  md.push(`- 最近一次自检状态：\`${st.progress.status}\` · ${st.progress.lastMessage}`);
  if (openFindings.length === 0) {
    md.push(`- 当前无待处理异常。`);
  } else {
    for (let i = 0; i < openFindings.length; i++) {
      const f = openFindings[i];
      const sev = f.severity === 'high' ? '高危' : f.severity === 'medium' ? '中危' : '提示';
      md.push(
        `${i + 1}. **[${sev}] ${AUDIT_CATEGORY_TEXT[f.category] || f.category}** · ${f.title} (${f.detectedBy})`
      );
      md.push(`   - 路径：\`${f.currentPath}\`${f.boundTmdbId ? ` · 绑定 tmdb-${f.boundTmdbId}` : ''}${typeof f.videoCount === 'number' ? ` · ${f.videoCount} 视频` : ''}`);
      md.push(`   - 问题：${redactSensitiveText(f.detail)}`);
      if (f.sampleFiles && f.sampleFiles.length > 0) {
        md.push(`   - 样本文件：${f.sampleFiles.slice(0, 3).map((x) => `\`${x}\``).join('、')}`);
      }
      if (f.aiReason && f.aiReason !== f.detail) {
        md.push(`   - AI 判词：${redactSensitiveText(f.aiReason)}${typeof f.aiConfidence === 'number' ? `（置信度 ${Math.round(f.aiConfidence * 100)}%）` : ''}`);
      }
      if (f.aiToolsUsed && f.aiToolsUsed.length > 0) {
        md.push(`   - AI 按需查证：${f.aiToolsUsed.join(' · ')}`);
      }
      if (f.recommendation) {
        md.push(
          `   - 推荐修正：《${f.recommendation.title}${f.recommendation.year ? ` (${f.recommendation.year})` : ''}》${f.recommendation.tmdbId > 0 ? ` {tmdb-${f.recommendation.tmdbId}}` : ''}（${f.recommendation.verifiedByTmdb ? 'TMDB 已二次核验' : '中文库核验'}）${f.recommendation.targetPath ? ` → \`${f.recommendation.targetPath}\`` : ''}`
        );
      }
    }
  }
  md.push('');

  if (pendingSummary.length > 0 || suspectsSummary.length > 0) {
    md.push(`## 待确认与疑似队列摘要`);
    md.push('');
    if (pendingSummary.length > 0) {
      md.push(`### 待确认（展示前 ${pendingSummary.length} / 共 ${input.pending.length} 条）`);
      for (const p of pendingSummary) {
        md.push(`- #${p.id} 《${p.title}》(${p.year || '?'}) [${p.cloud} · score=${p.score}]：${p.reason}${p.ai_verdict ? ` | AI=${p.ai_verdict}` : ''}`);
      }
      md.push('');
    }
    if (suspectsSummary.length > 0) {
      md.push(`### 疑似异常（展示前 ${suspectsSummary.length} / 共 ${input.suspects.length} 条）`);
      for (const s of suspectsSummary) {
        md.push(`- #${s.id} 《${s.title}》[${s.kind} · 第 ${s.rounds} 轮]：${s.reason}`);
      }
      md.push('');
    }
  }

  md.push(`## 定时任务状态`);
  md.push('');
  md.push(`| 任务 | 启用 | 周期 | 上次状态 | 上次运行 | 摘要 |`);
  md.push(`| --- | --- | --- | --- | --- | --- |`);
  for (const j of jobsSummary) {
    md.push(`| ${j.name} | ${j.enabled ? '开' : '关'} | ${j.interval} | ${j.last_status} | ${j.last_run_at} | ${j.last_summary.replace(/\|/g, '/')} |`);
  }
  md.push('');

  md.push(`## 最近 WARN / ERROR 运行日志（最近 ${warnErrLogs.length} 条）`);
  md.push('');
  if (warnErrLogs.length === 0) {
    md.push(`- 近期无 WARN / ERROR 日志。`);
  } else {
    for (const l of warnErrLogs) {
      md.push(`- \`${l.ts}\` [${l.level}][${l.stage}] ${l.msg}`);
    }
  }
  md.push('');

  const markdown = md.join('\n');
  const json: Record<string, unknown> = {
    generated_at: nowSec,
    generated_at_iso: fmtIso(nowSec),
    read_only: true,
    sanitized: true,
    focus_keyword: focus || null,
    config_snapshot: safeConfigSnapshot,
    diagnostics: input.diagnostics || null,
    focus_trace: focusTrace,
    audit_progress: st.progress,
    audit_stats: st.stats,
    open_findings: openFindings,
    queued_findings: queuedFindings,
    pending_summary: pendingSummary,
    suspects_summary: suspectsSummary,
    jobs: jobsSummary,
    recent_warn_error_logs: warnErrLogs,
  };

  return {
    generatedAt: nowSec,
    focusKeyword: focus,
    fileNameBase: `cloudsub-selfcheck-${focus ? `${focus.replace(/[^\w\u4e00-\u9fff-]+/g, '').slice(0, 16)}-` : ''}${dateStamp}`,
    markdown,
    json,
  };
}
