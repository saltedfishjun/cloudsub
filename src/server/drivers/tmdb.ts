import type {
  MediaCategory,
  MediaRegion,
  MediaType,
  RankingItem,
  TmdbEpisodeGroupSummary,
  TmdbSeasonInfo,
} from '../../types/cloudsub.ts';
import {
  computeTitleSimilarityFast,
  inferSmartRegion,
  normalizeText,
} from '../matcher.ts';
import { buildTmdbImageUrl, tmdbFetch } from '../tmdbHttp.ts';
import { UA_WEB } from './common.ts';

const TMDB_GENRE_MAP: Record<number, string> = {
  12: '冒险',
  14: '奇幻',
  16: '动画',
  18: '剧情',
  27: '恐怖',
  28: '动作',
  35: '喜剧',
  36: '历史',
  37: '西部',
  53: '惊悚',
  80: '犯罪',
  99: '纪录',
  878: '科幻',
  9648: '悬疑',
  10402: '音乐',
  10749: '爱情',
  10751: '家庭',
  10752: '战争',
  10759: '动作冒险',
  10762: '儿童',
  10763: '新闻',
  10764: '真人秀',
  10765: '科幻奇幻',
  10766: '肥皂剧',
  10767: '脱口秀',
  10768: '战争政治',
};

function inferRegionFromTmdb(
  countries?: string[],
  lang?: string,
  title?: string,
  originalTitle?: string
): MediaRegion {
  const c = (countries || []).map((x) => x.toUpperCase());
  const l = (lang || '').toLowerCase();

  // 1. Original language is the strongest indicator of a work's cultural/production origin
  //    (prevents English-language Hollywood films with minor CN co-production from becoming 华语电影)
  if (l === 'zh' || l.startsWith('zh-') || l === 'cn' || l === 'cmn' || l === 'yue') {
    return '华语';
  }
  if (l === 'ja' || l === 'ko') {
    return '日韩';
  }
  const westernLangs = new Set([
    'en', 'fr', 'de', 'es', 'it', 'pt', 'nl', 'sv', 'no', 'da', 'fi', 'pl', 'ru', 'cs', 'uk', 'el', 'hu', 'ro', 'is',
  ]);
  if (westernLangs.has(l)) {
    return '欧美';
  }

  // 2. Fall back to primary production/origin country first, then any listed country
  const cnSet = new Set(['CN', 'HK', 'TW', 'SG', 'MO']);
  const jpKrSet = new Set(['JP', 'KR']);
  const westernSet = new Set([
    'US', 'GB', 'CA', 'FR', 'DE', 'AU', 'NZ', 'IE', 'ES', 'IT', 'NL', 'SE', 'NO', 'DK', 'FI', 'BE', 'CH', 'AT', 'PL', 'RU', 'MX', 'BR',
  ]);

  if (c.length > 0) {
    if (cnSet.has(c[0])) return '华语';
    if (jpKrSet.has(c[0])) return '日韩';
    if (westernSet.has(c[0])) return '欧美';
    if (c.some((x) => westernSet.has(x))) return '欧美';
    if (c.some((x) => jpKrSet.has(x))) return '日韩';
    if (c.some((x) => cnSet.has(x))) return '华语';
  }

  return inferSmartRegion({ region: '其他', title, alias: originalTitle });
}

// ============================================================================
// 1. TMDB Real API Driver
// ============================================================================
function buildTmdbRequest(base: string, apiKey: string, endpoint: string, params: Record<string, string>) {
  const cleanBase = (base || 'https://api.themoviedb.org/3').replace(/\/+$/, '');
  const qs = new URLSearchParams({ language: 'zh-CN', ...params });
  const headers: Record<string, string> = {
    Accept: 'application/json',
    'User-Agent': UA_WEB,
  };
  if (apiKey.length > 60 && apiKey.includes('.')) {
    headers.Authorization = `Bearer ${apiKey}`;
  } else {
    qs.set('api_key', apiKey);
  }
  return { url: `${cleanBase}${endpoint}?${qs.toString()}`, headers };
}

function mapTmdbItem(raw: Record<string, unknown>, fallbackType: MediaType): RankingItem {
  const mediaType: MediaType =
    raw.media_type === 'movie' || raw.media_type === 'tv' ? raw.media_type : fallbackType;
  const title =
    String(raw.title || raw.name || raw.original_title || raw.original_name || '').trim() ||
    `TMDB #${raw.id || 0}`;
  const originalTitle = String(raw.original_title || raw.original_name || '').trim();
  const dateStr = String(raw.release_date || raw.first_air_date || '');
  const year = dateStr.slice(0, 4);
  const posterPath = String(raw.poster_path || '');
  const poster = posterPath ? buildTmdbImageUrl('w500', posterPath) : '';

  let genres: string[] = [];
  if (Array.isArray(raw.genres)) {
    genres = raw.genres
      .map((g) => (typeof g === 'object' && g && 'name' in g ? String((g as { name: string }).name) : ''))
      .filter(Boolean);
  } else if (Array.isArray(raw.genre_ids)) {
    genres = raw.genre_ids.map((id) => TMDB_GENRE_MAP[Number(id)]).filter(Boolean);
  }

  const countries = Array.isArray(raw.origin_country)
    ? (raw.origin_country as string[])
    : Array.isArray(raw.production_countries)
      ? (raw.production_countries as Array<{ iso_3166_1?: string }>)
          .map((c) => c.iso_3166_1 || '')
          .filter(Boolean)
      : [];

  const seasonMap: TmdbSeasonInfo[] | undefined = Array.isArray(raw.seasons)
    ? (raw.seasons as Array<Record<string, unknown>>)
        .map((s) => ({
          season_number: Number(s.season_number ?? 0),
          episode_count: Number(s.episode_count ?? 0),
          name: typeof s.name === 'string' ? s.name : undefined,
          air_date: typeof s.air_date === 'string' ? s.air_date : undefined,
        }))
        .filter((s) => s.season_number >= 1 && s.episode_count > 0)
        .sort((a, b) => a.season_number - b.season_number)
    : undefined;

  return {
    tmdb_id: Number(raw.id || 0),
    media_type: mediaType,
    title,
    original_title: originalTitle && originalTitle !== title ? originalTitle : undefined,
    year,
    poster,
    vote: Number(raw.vote_average || 0),
    popularity: Number(raw.popularity || 0),
    overview: String(raw.overview || '').trim() || '暂无中文简介。',
    genres: genres.length > 0 ? genres : [mediaType === 'movie' ? '电影' : '剧集'],
    region: inferRegionFromTmdb(countries, String(raw.original_language || ''), title, originalTitle),
    runtime: typeof raw.runtime === 'number' ? raw.runtime : undefined,
    seasons: typeof raw.number_of_seasons === 'number' ? raw.number_of_seasons : undefined,
    episodes:
      typeof raw.number_of_episodes === 'number'
        ? raw.number_of_episodes
        : mediaType === 'movie'
          ? 1
          : undefined,
    season_map: seasonMap && seasonMap.length > 0 ? seasonMap : undefined,
    tmdb_status: typeof raw.status === 'string' && raw.status.trim() ? raw.status.trim() : undefined,
    res: { total: 0, by: { '115': 0, aliyun: 0 } },
  };
}

export async function fetchTmdbRankings(params: {
  base: string;
  apiKey: string;
  kind: 'all' | 'tv' | 'movie';
  feed: 'trending' | 'popular';
}): Promise<{ ok: boolean; items: RankingItem[]; error?: string }> {
  if (!params.apiKey.trim()) {
    return { ok: false, items: [], error: '未配置 TMDB API Key' };
  }
  try {
    const endpoints: Array<{ ep: string; type: MediaType }> =
      params.kind === 'all'
        ? params.feed === 'popular'
          ? [
              { ep: '/tv/popular', type: 'tv' },
              { ep: '/movie/popular', type: 'movie' },
            ]
          : [{ ep: '/trending/all/week', type: 'tv' }]
        : params.feed === 'popular'
          ? [{ ep: `/${params.kind}/popular`, type: params.kind }]
          : [{ ep: `/trending/${params.kind}/week`, type: params.kind }];

    const collected: RankingItem[] = [];
    for (const target of endpoints) {
      const req = buildTmdbRequest(params.base, params.apiKey.trim(), target.ep, { page: '1' });
      const res = await tmdbFetch(req.url, { headers: req.headers, timeoutMs: 15000 });
      if (!res.ok) {
        return { ok: false, items: [], error: `TMDB HTTP ${res.status}` };
      }
      const json = (await res.json()) as { results?: Array<Record<string, unknown>> };
      for (const r of json.results || []) {
        if (r.media_type === 'person') continue;
        collected.push(mapTmdbItem(r, target.type));
      }
    }

    // Deduplicate by media_type + tmdb_id
    const seen = new Set<string>();
    const items = collected.filter((x) => {
      const key = `${x.media_type}:${x.tmdb_id}`;
      if (seen.has(key) || !x.tmdb_id) return false;
      seen.add(key);
      return true;
    });
    return { ok: true, items: items.slice(0, 24) };
  } catch (err) {
    return { ok: false, items: [], error: (err as Error).message };
  }
}

export async function searchTmdb(params: {
  base: string;
  apiKey: string;
  kw: string;
  kind: 'multi' | 'tv' | 'movie';
  year?: string;
}): Promise<{ ok: boolean; items: RankingItem[]; error?: string }> {
  if (!params.apiKey.trim()) {
    return { ok: false, items: [], error: '未配置 TMDB API Key' };
  }
  try {
    const ep = params.kind === 'movie' ? '/search/movie' : params.kind === 'tv' ? '/search/tv' : '/search/multi';
    const queryParams: Record<string, string> = {
      query: params.kw,
      include_adult: 'false',
      page: '1',
    };
    const cleanYear = String(params.year || '').trim();
    if (/^(?:19|20)\d{2}$/.test(cleanYear)) {
      if (params.kind === 'movie') {
        queryParams.year = cleanYear;
      } else if (params.kind === 'tv') {
        queryParams.first_air_date_year = cleanYear;
      }
    }
    const req = buildTmdbRequest(params.base, params.apiKey.trim(), ep, queryParams);
    const res = await tmdbFetch(req.url, { headers: req.headers, timeoutMs: 15000 });
    if (!res.ok) return { ok: false, items: [], error: `TMDB HTTP ${res.status}` };
    const json = (await res.json()) as { results?: Array<Record<string, unknown>> };
    const items = (json.results || [])
      .filter((r) => r.media_type !== 'person')
      .map((r) => mapTmdbItem(r, params.kind === 'movie' ? 'movie' : 'tv'))
      .filter((x) => x.tmdb_id > 0);
    return { ok: true, items };
  } catch (err) {
    return { ok: false, items: [], error: (err as Error).message };
  }
}

export async function fetchTmdbDetail(params: {
  base: string;
  apiKey: string;
  mediaType: MediaType;
  tmdbId: number;
}): Promise<{ ok: boolean; item?: RankingItem; error?: string }> {
  if (!params.apiKey.trim()) {
    return { ok: false, error: '未配置 TMDB API Key' };
  }
  try {
    const req = buildTmdbRequest(params.base, params.apiKey.trim(), `/${params.mediaType}/${params.tmdbId}`, {});
    const res = await tmdbFetch(req.url, { headers: req.headers, timeoutMs: 15000 });
    if (!res.ok) return { ok: false, error: `TMDB HTTP ${res.status}` };
    const raw = (await res.json()) as Record<string, unknown>;
    return { ok: true, item: mapTmdbItem(raw, params.mediaType) };
  } catch (err) {
    return { ok: false, error: (err as Error).message };
  }
}

/**
 * Extracts a 24-character hex TMDB Episode Group ID from either a raw ID or a full TMDB URL such as:
 * `https://www.themoviedb.org/tv/91097-ling-long/episode_group/613b1e8307faa20086bd38a5/group/...`
 */
export function extractTmdbEpisodeGroupId(raw?: string): string {
  const s = String(raw || '').trim();
  if (!s) return '';
  const urlMatch = s.match(/episode_group\/([0-9a-f]{16,32})/i);
  if (urlMatch) return urlMatch[1].toLowerCase();
  if (/^[0-9a-f]{16,32}$/i.test(s)) return s.toLowerCase();
  return '';
}

export async function fetchTmdbEpisodeGroups(params: {
  base: string;
  apiKey: string;
  tmdbId: number;
}): Promise<{ ok: boolean; groups: TmdbEpisodeGroupSummary[]; error?: string }> {
  const apiKey = String(params.apiKey || '').trim();
  if (!apiKey) return { ok: false, groups: [], error: '未配置 TMDB API Key' };
  const id = Number(params.tmdbId || 0);
  if (!id || id >= 9000000) return { ok: false, groups: [], error: '无效的 TMDB 剧集 ID' };
  try {
    const req = buildTmdbRequest(
      params.base || 'https://api.themoviedb.org/3',
      apiKey,
      `/tv/${id}/episode_groups`,
      {}
    );
    const res = await tmdbFetch(req.url, { headers: req.headers, timeoutMs: 15000 });
    if (!res.ok) return { ok: false, groups: [], error: `TMDB HTTP ${res.status}` };
    const json = (await res.json()) as {
      results?: Array<{
        id?: string;
        name?: string;
        description?: string;
        type?: number;
        episode_count?: number;
        group_count?: number;
      }>;
    };
    const groups: TmdbEpisodeGroupSummary[] = (json.results || [])
      .filter((g) => g && typeof g.id === 'string' && g.id.trim())
      .map((g) => ({
        id: String(g.id).trim(),
        name: String(g.name || g.id).trim(),
        description: typeof g.description === 'string' ? g.description.trim() : undefined,
        type: Number(g.type || 0),
        episode_count: Number(g.episode_count || 0),
        group_count: Number(g.group_count || 0),
      }));
    return { ok: true, groups };
  } catch (err) {
    return { ok: false, groups: [], error: (err as Error).message };
  }
}

export async function fetchTmdbEpisodeGroupDetail(params: {
  base: string;
  apiKey: string;
  groupId: string;
}): Promise<{
  ok: boolean;
  groupId?: string;
  groupName?: string;
  seasonMap?: TmdbSeasonInfo[];
  totalEps?: number;
  error?: string;
}> {
  const apiKey = String(params.apiKey || '').trim();
  if (!apiKey) return { ok: false, error: '未配置 TMDB API Key' };
  const cleanId = extractTmdbEpisodeGroupId(params.groupId);
  if (!cleanId) return { ok: false, error: '无效的 TMDB 剧集组 ID 或链接' };
  try {
    const req = buildTmdbRequest(
      params.base || 'https://api.themoviedb.org/3',
      apiKey,
      `/tv/episode_group/${cleanId}`,
      {}
    );
    const res = await tmdbFetch(req.url, { headers: req.headers, timeoutMs: 15000 });
    if (!res.ok) return { ok: false, error: `TMDB HTTP ${res.status}` };
    const json = (await res.json()) as {
      id?: string;
      name?: string;
      groups?: Array<{
        id?: string;
        name?: string;
        order?: number;
        episodes?: Array<{ air_date?: string }>;
      }>;
    };
    const rawGroups = Array.isArray(json.groups) ? json.groups.slice() : [];
    rawGroups.sort((a, b) => Number(a.order ?? 999) - Number(b.order ?? 999));

    const seasonMap: TmdbSeasonInfo[] = [];
    let nextRegularSeason = 1;
    let totalEps = 0;

    for (const g of rawGroups) {
      const epList = Array.isArray(g.episodes) ? g.episodes : [];
      if (epList.length === 0) continue;
      const gName = String(g.name || '').trim();
      const orderNum = Number(g.order);
      const isSpecialGroup =
        orderNum === 0 ||
        /^(?:specials?|sp|ova|oad|特别篇|番外|特典|前瞻|预告|花絮)$/i.test(gName);
      if (isSpecialGroup) {
        seasonMap.push({
          season_number: 0,
          episode_count: epList.length,
          name: gName || 'Specials',
          air_date: epList[0]?.air_date,
        });
      } else {
        const sn = nextRegularSeason++;
        seasonMap.push({
          season_number: sn,
          episode_count: epList.length,
          name: gName || `Season ${sn}`,
          air_date: epList[0]?.air_date,
        });
        totalEps += epList.length;
      }
    }

    if (seasonMap.length === 0 || totalEps <= 0) {
      return { ok: false, error: '该 TMDB 剧集组内未找到有效分季集数' };
    }

    return {
      ok: true,
      groupId: cleanId,
      groupName: String(json.name || cleanId).trim(),
      seasonMap,
      totalEps,
    };
  } catch (err) {
    return { ok: false, error: (err as Error).message };
  }
}

const TMDB_ALT_TITLES_TTL_MS = 12 * 60 * 60 * 1000;
const tmdbAltTitlesCache = new Map<string, { expiresAt: number; titles: string[] }>();

/**
 * Fetches official TMDB alternative titles (CN/TW/HK/JP/US AKAs) with 12-hour in-memory TTL cache.
 * Solves TMDB zh-CN vs Mainland/HK/TW naming differences universally (e.g. "海贼王" -> #37854 "航海王",
 * "死神" -> #30984 "境·界", "电锯人" -> #114410 "链锯人").
 */
export async function fetchTmdbAlternativeTitles(params: {
  base: string;
  apiKey: string;
  mediaType: MediaType;
  tmdbId: number;
}): Promise<string[]> {
  const apiKey = String(params.apiKey || '').trim();
  const id = Number(params.tmdbId || 0);
  if (!apiKey || !id || id >= 9000000) return [];
  const cacheKey = `${params.mediaType}:${id}`;
  const now = Date.now();
  const cached = tmdbAltTitlesCache.get(cacheKey);
  if (cached && cached.expiresAt > now) {
    return cached.titles;
  }
  try {
    const req = buildTmdbRequest(
      params.base || 'https://api.themoviedb.org/3',
      apiKey,
      `/${params.mediaType}/${id}/alternative_titles`,
      {}
    );
    const res = await tmdbFetch(req.url, { headers: req.headers, timeoutMs: 8000 });
    if (!res.ok) return [];
    const json = (await res.json()) as {
      results?: Array<{ title?: string; iso_3166_1?: string }>;
      titles?: Array<{ title?: string; iso_3166_1?: string }>;
    };
    const rawList = Array.isArray(json.results)
      ? json.results
      : Array.isArray(json.titles)
        ? json.titles
        : [];
    const regionPriority = (iso?: string): number => {
      const code = String(iso || '').toUpperCase();
      if (code === 'CN') return 0;
      if (code === 'HK') return 1;
      if (code === 'TW') return 2;
      if (code === 'SG') return 3;
      if (code === 'US' || code === 'GB') return 4;
      if (code === 'JP' || code === 'KR') return 5;
      return 6;
    };
    const sortedRaw = [...rawList].sort(
      (a, b) => regionPriority(a?.iso_3166_1) - regionPriority(b?.iso_3166_1)
    );
    const titles = Array.from(
      new Set(
        sortedRaw
          .map((x) => String(x?.title || '').trim())
          .filter((t) => t.length >= 2)
      )
    ).slice(0, 48);
    tmdbAltTitlesCache.set(cacheKey, { expiresAt: now + TMDB_ALT_TITLES_TTL_MS, titles });
    if (tmdbAltTitlesCache.size > 500) {
      const oldest = tmdbAltTitlesCache.keys().next().value;
      if (oldest) tmdbAltTitlesCache.delete(oldest);
    }
    return titles;
  } catch {
    return [];
  }
}

/**
 * Pure ranking helper for TMDB search candidates (also unit-testable without network).
 * Prevents compound CJK collisions (海贼王 vs 海贼王女, 死神 vs 死神来了) and year mismatches,
 * while supporting verified TMDB alternative titles & canonical synonyms (海贼王 <-> 航海王).
 */
export function rankTmdbSearchCandidates(params: {
  query: string;
  candidates: RankingItem[];
  hintYear?: string;
  preferMediaType?: 'tv' | 'movie' | 'any';
  originalTitleHint?: string;
  customReplaceRules?: Array<[string, string]>;
  altTitlesByCandidate?: Map<string, string[]>;
  minSim?: number;
}): { best: RankingItem | null; bestSim: number; bestScore: number; matchedAlias?: string } {
  const cleaned = String(params.query || '').trim();
  const minSim = params.minSim ?? 0.72;
  if (!cleaned || params.candidates.length === 0) {
    return { best: null, bestSim: 0, bestScore: -Infinity };
  }
  const normQ = normalizeText(cleaned);
  const hintYearNum = /^(?:19|20)\d{2}$/.test(String(params.hintYear || '').trim())
    ? Number(params.hintYear)
    : 0;
  const origHint = String(params.originalTitleHint || '').trim();
  const normOrigHint = normalizeText(origHint);

  let best: RankingItem | null = null;
  let bestSim = 0;
  let bestScore = -Infinity;
  let matchedAlias: string | undefined;

  const list = params.candidates.slice(0, 10);
  for (let idx = 0; idx < list.length; idx++) {
    const cand = list[idx];
    const candKey = `${cand.media_type}:${cand.tmdb_id}`;
    const extraAlts = params.altTitlesByCandidate?.get(candKey) || [];
    const combinedAlias = [cand.original_title || '', ...extraAlts].filter(Boolean).join(', ');

    let sim = computeTitleSimilarityFast(
      cleaned,
      cand.title,
      combinedAlias,
      params.customReplaceRules || []
    );
    if (origHint) {
      const origSim = computeTitleSimilarityFast(
        origHint,
        cand.title,
        combinedAlias,
        params.customReplaceRules || []
      );
      if (origSim > sim) sim = origSim;
    }

    if (sim < minSim) continue;

    let score = sim * 5.0;
    const nt = normalizeText(cand.title);
    const no = normalizeText(cand.original_title || '');
    const exactPrimary = Boolean(normQ && (nt === normQ || no === normQ));
    const exactOrigHint = Boolean(normOrigHint && (nt === normOrigHint || no === normOrigHint));
    const exactAlt = Boolean(
      normQ && extraAlts.some((a) => normalizeText(a) === normQ)
    );
    if (exactPrimary || exactOrigHint) {
      score += 2.6;
    } else if (exactAlt) {
      score += 2.3;
    }

    const candYearNum = /^(?:19|20)\d{2}$/.test(String(cand.year || '').trim())
      ? Number(cand.year)
      : 0;
    if (hintYearNum > 0 && candYearNum > 0) {
      const diff = Math.abs(candYearNum - hintYearNum);
      if (diff === 0) score += 2.5;
      else if (diff === 1) score += 0.9;
      else if (diff <= 3) score -= 1.5;
      else {
        // Hard guard: a 1999 show must not match a 2021 show unless exact primary title match
        if (!exactPrimary && !exactAlt && sim < 0.96) continue;
        score -= 4.5;
      }
    }

    if (params.preferMediaType === 'tv') {
      score += cand.media_type === 'tv' ? 1.4 : -0.9;
    } else if (params.preferMediaType === 'movie') {
      score += cand.media_type === 'movie' ? 1.2 : -0.9;
    }

    // Popularity & TMDB rank tie-breaker ONLY after passing title similarity gate
    const popBonus = Math.min(1.1, Math.log10(1 + Math.max(0, Number(cand.popularity || 0))) * 0.38);
    const rankBonus = Math.max(0, (8 - idx) * 0.06);
    score += popBonus + rankBonus;

    if (score > bestScore) {
      bestScore = score;
      bestSim = sim;
      best = cand;
      matchedAlias = exactAlt ? extraAlts.find((a) => normalizeText(a) === normQ) : undefined;
    }
  }

  return { best, bestSim, bestScore, matchedAlias };
}

/**
 * Unified, AKA-aware TMDB candidate resolver used across Library Rectification, Local STRM Rectification,
 * Staging Archive, Standalone Cloud Metadata Enrich, and Instant Ingest.
 */
export async function smartResolveTmdbCandidate(params: {
  base?: string;
  apiKey: string;
  query: string;
  hintYear?: string;
  preferMediaType?: 'tv' | 'movie' | 'any';
  originalTitleHint?: string;
  customReplaceRules?: Array<[string, string]>;
  minSim?: number;
}): Promise<{ item: RankingItem | null; matchedAliases: string[] }> {
  const apiKey = String(params.apiKey || '').trim();
  const cleaned = String(params.query || '').trim();
  if (!apiKey || cleaned.length < 2) return { item: null, matchedAliases: [] };

  const tmdbBase = params.base || 'https://api.themoviedb.org/3';
  const kind: 'multi' | 'tv' | 'movie' = 'multi';
  const res = await searchTmdb({
    base: tmdbBase,
    apiKey,
    kw: cleaned,
    kind,
  });

  let candidates = res.ok ? res.items : [];
  if (candidates.length === 0 && params.originalTitleHint?.trim()) {
    const res2 = await searchTmdb({
      base: tmdbBase,
      apiKey,
      kw: params.originalTitleHint.trim(),
      kind,
    });
    if (res2.ok) candidates = res2.items;
  }
  if (candidates.length === 0) return { item: null, matchedAliases: [] };

  const altMap = new Map<string, string[]>();
  const firstPass = rankTmdbSearchCandidates({
    query: cleaned,
    candidates,
    hintYear: params.hintYear,
    preferMediaType: params.preferMediaType,
    originalTitleHint: params.originalTitleHint,
    customReplaceRules: params.customReplaceRules,
    minSim: params.minSim,
  });

  // Universal TMDB AKA Verification:
  // If TMDB returned a top-ranked candidate (rank #0-#2) whose zh-CN title didn't directly match our query
  // (e.g. searching "海贼王" returns #1 "航海王", or searching a TW/HK title returns a different CN title),
  // check its official TMDB /alternative_titles (cached 12h) before settling on a weaker candidate or null!
  const needsAltCheck = candidates.slice(0, 3).filter((c, idx) => {
    const directSim = computeTitleSimilarityFast(
      cleaned,
      c.title,
      c.original_title || '',
      params.customReplaceRules || []
    );
    if (directSim >= 0.92) return false;
    return idx === 0 || (c.popularity || 0) >= 8 || !firstPass.best;
  });

  if (needsAltCheck.length > 0 && (!firstPass.best || firstPass.bestSim < 0.95)) {
    const altResults = await Promise.all(
      needsAltCheck.map(async (c) => ({
        key: `${c.media_type}:${c.tmdb_id}`,
        titles: await fetchTmdbAlternativeTitles({
          base: tmdbBase,
          apiKey,
          mediaType: c.media_type,
          tmdbId: c.tmdb_id,
        }),
      }))
    );
    for (const r of altResults) {
      if (r.titles.length > 0) altMap.set(r.key, r.titles);
    }
    const secondPass = rankTmdbSearchCandidates({
      query: cleaned,
      candidates,
      hintYear: params.hintYear,
      preferMediaType: params.preferMediaType,
      originalTitleHint: params.originalTitleHint,
      customReplaceRules: params.customReplaceRules,
      altTitlesByCandidate: altMap,
      minSim: params.minSim,
    });
    if (secondPass.best) {
      const winnerKey = `${secondPass.best.media_type}:${secondPass.best.tmdb_id}`;
      return {
        item: secondPass.best,
        matchedAliases: altMap.get(winnerKey) || [],
      };
    }
  }

  return {
    item: firstPass.best,
    matchedAliases: firstPass.best
      ? altMap.get(`${firstPass.best.media_type}:${firstPass.best.tmdb_id}`) || []
      : [],
  };
}

export interface TmdbCrossFormatConflictResult {
  hasConflict: boolean;
  conflictTmdbId?: number;
  conflictTitle?: string;
  conflictYear?: string;
  conflictCategory?: MediaCategory;
  source: 'tmdb' | 'cache' | 'none';
}

const CROSS_FORMAT_CONFLICT_TTL_MS = 6 * 60 * 60 * 1000;
const CROSS_FORMAT_ERROR_TTL_MS = 2 * 60 * 1000;
const crossFormatConflictCache = new Map<
  string,
  { expiresAt: number; result: TmdbCrossFormatConflictResult }
>();

function normalizeCoreConflictTitle(raw: string): string {
  const stripped = String(raw || '')
    .replace(/(?:动画版|动漫版|真人版|电视剧版|剧版|电视剧|动漫|动画)\s*$/i, '')
    .trim();
  return normalizeText(stripped || raw);
}

/**
 * Checks TMDB /search/tv (with a 6-hour in-memory TTL cache) to detect whether a same-title
 * cross-format counterpart exists (e.g. 2024 Anime "成何体统" vs 2026 Live-Action TV "成何体统").
 * When true, CloudSub automatically tightens auto-transfer gates for bare/unlabeled candidates.
 */
export async function detectTmdbCrossFormatConflictReal(params: {
  base: string;
  apiKey: string;
  title: string;
  tmdbId: number;
  mediaType: MediaType;
  subCategory: MediaCategory;
  subYear?: string;
}): Promise<TmdbCrossFormatConflictResult> {
  const cleanTitle = String(params.title || '').trim();
  const apiKey = String(params.apiKey || '').trim();
  if (
    !cleanTitle ||
    !apiKey ||
    params.mediaType !== 'tv' ||
    (params.subCategory !== '动漫' && params.subCategory !== '剧集')
  ) {
    return { hasConflict: false, source: 'none' };
  }

  const coreTitle = normalizeCoreConflictTitle(cleanTitle);
  if (!coreTitle || coreTitle.length < 2) {
    return { hasConflict: false, source: 'none' };
  }

  const cacheKey = `${params.tmdbId || 0}|${params.subCategory}|${coreTitle}`;
  const now = Date.now();
  const cached = crossFormatConflictCache.get(cacheKey);
  if (cached && cached.expiresAt > now) {
    return { ...cached.result, source: 'cache' };
  }

  try {
    const req = buildTmdbRequest(params.base, apiKey, '/search/tv', {
      query: cleanTitle,
      include_adult: 'false',
      page: '1',
    });
    const res = await tmdbFetch(req.url, { headers: req.headers, timeoutMs: 8000 });
    if (!res.ok) {
      const errResult: TmdbCrossFormatConflictResult = { hasConflict: false, source: 'none' };
      crossFormatConflictCache.set(cacheKey, { expiresAt: now + CROSS_FORMAT_ERROR_TTL_MS, result: errResult });
      return errResult;
    }

    const json = (await res.json()) as {
      results?: Array<{
        id?: number;
        name?: string;
        original_name?: string;
        first_air_date?: string;
        genre_ids?: number[];
      }>;
    };

    const matches: Array<{
      id: number;
      title: string;
      year: string;
      category: MediaCategory;
    }> = [];

    for (const r of json.results || []) {
      const otherId = Number(r.id || 0);
      if (!otherId || (params.tmdbId && otherId === Number(params.tmdbId))) continue;

      const nameCore = normalizeCoreConflictTitle(String(r.name || ''));
      const origCore = normalizeCoreConflictTitle(String(r.original_name || ''));
      if (nameCore !== coreTitle && origCore !== coreTitle) continue;

      const genreIds = Array.isArray(r.genre_ids) ? r.genre_ids : [];
      const otherIsAnime = genreIds.includes(16);
      const isCounterpart =
        (params.subCategory === '动漫' && !otherIsAnime) ||
        (params.subCategory === '剧集' && otherIsAnime);
      if (!isCounterpart) continue;

      matches.push({
        id: otherId,
        title: String(r.name || r.original_name || cleanTitle).trim(),
        year: String(r.first_air_date || '').slice(0, 4),
        category: otherIsAnime ? '动漫' : '剧集',
      });
    }

    // Prefer a counterpart that has a distinct release year (and most recent if multiple)
    matches.sort((a, b) => {
      const aDiff = a.year && a.year !== params.subYear ? 2 : a.year ? 1 : 0;
      const bDiff = b.year && b.year !== params.subYear ? 2 : b.year ? 1 : 0;
      if (bDiff !== aDiff) return bDiff - aDiff;
      return (parseInt(b.year || '0', 10) || 0) - (parseInt(a.year || '0', 10) || 0);
    });

    const best = matches[0];
    const result: TmdbCrossFormatConflictResult = best
      ? {
          hasConflict: true,
          conflictTmdbId: best.id,
          conflictTitle: best.title,
          conflictYear: best.year || undefined,
          conflictCategory: best.category,
          source: 'tmdb',
        }
      : { hasConflict: false, source: 'tmdb' };

    if (crossFormatConflictCache.size >= 500) {
      const firstKey = crossFormatConflictCache.keys().next().value;
      if (firstKey) crossFormatConflictCache.delete(firstKey);
    }
    crossFormatConflictCache.set(cacheKey, {
      expiresAt: now + CROSS_FORMAT_CONFLICT_TTL_MS,
      result,
    });
    return result;
  } catch {
    const errResult: TmdbCrossFormatConflictResult = { hasConflict: false, source: 'none' };
    crossFormatConflictCache.set(cacheKey, { expiresAt: now + CROSS_FORMAT_ERROR_TTL_MS, result: errResult });
    return errResult;
  }
}
