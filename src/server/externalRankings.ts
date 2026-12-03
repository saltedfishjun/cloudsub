/**
 * Multi-source real-time paginated rankings & search engine for CloudSub & Emby Virtual Libraries.
 *
 * Default zero-key domestic sources:
 * - Douban public subject collections & subject tags (Movies, TV, Chinese Drama, Variety, Top Rated, Documentary, Upcoming)
 * - Bangumi (bgm.tv) official open API (Seasonal Anime Calendar & Hot Anime paginated search)
 *
 * Optional full-catalog source:
 * - TMDB v3 paginated rankings & /discover filtering (routed exclusively through tmdbFetch / tmdb_proxy)
 *
 * Includes bounded server-side TTL caching (15 min) to prevent upstream rate-limiting,
 * strict image host allowlist helpers, and lazy Douban/Bangumi -> TMDB ID resolution.
 */

import type {
  MediaRegion,
  MediaType,
  PosterDeliveryMode,
  RankingCategoryKey,
  RankingItem,
  RankingSource,
  RankingSourceMode,
} from '../types/cloudsub.ts';
import { searchTmdb } from './drivers.ts';
import { inferSmartRegion } from './matcher.ts';
import { buildTmdbImageUrl, getTmdbNetworkConfig, tmdbFetch } from './tmdbHttp.ts';

export const BANGUMI_SYNTHETIC_OFFSET = 800_000_000;
export const DOUBAN_SYNTHETIC_OFFSET = 900_000_000;

export function isSyntheticExternalId(id: number): boolean {
  return Number.isFinite(id) && id >= BANGUMI_SYNTHETIC_OFFSET;
}

export function makeDoubanSyntheticId(rawId: string | number): number {
  const num = Number(String(rawId || '').replace(/\D+/g, ''));
  if (Number.isFinite(num) && num > 0 && num < 99_999_999) {
    return DOUBAN_SYNTHETIC_OFFSET + num;
  }
  let h = 0;
  const s = String(rawId || '0');
  for (let i = 0; i < s.length; i++) {
    h = (h * 31 + s.charCodeAt(i)) % 80_000_000;
  }
  return DOUBAN_SYNTHETIC_OFFSET + 10_000_000 + Math.abs(h);
}

export function makeBangumiSyntheticId(rawId: string | number): number {
  const num = Number(String(rawId || '').replace(/\D+/g, ''));
  if (Number.isFinite(num) && num > 0 && num < 90_000_000) {
    return BANGUMI_SYNTHETIC_OFFSET + num;
  }
  return BANGUMI_SYNTHETIC_OFFSET + 1;
}

export function isAllowedExternalPosterUrl(rawUrl: string): {
  allowed: boolean;
  kind: 'tmdb' | 'douban' | 'bangumi' | null;
  parsed?: URL;
} {
  let parsed: URL;
  try {
    parsed = new URL(String(rawUrl || '').trim());
  } catch {
    return { allowed: false, kind: null };
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    return { allowed: false, kind: null };
  }
  const host = parsed.hostname.toLowerCase();

  // 1. TMDB image host or user-configured TMDB image mirror
  const tmdbHosts = new Set<string>(['image.tmdb.org']);
  try {
    const cfgImg = new URL(getTmdbNetworkConfig().imageBase);
    if (cfgImg.hostname) tmdbHosts.add(cfgImg.hostname.toLowerCase());
  } catch {
    // ignore
  }
  if (tmdbHosts.has(host) && parsed.pathname.startsWith('/t/p/')) {
    return { allowed: true, kind: 'tmdb', parsed };
  }

  // 2. Douban image CDN (strict subdomain allowlist, HTTPS only)
  if (
    parsed.protocol === 'https:' &&
    /^img\d+\.doubanio\.com$/.test(host) &&
    parsed.pathname.startsWith('/view/')
  ) {
    return { allowed: true, kind: 'douban', parsed };
  }

  // 3. Bangumi image CDN (strict allowlist, HTTPS only)
  if (
    parsed.protocol === 'https:' &&
    (host === 'lain.bgm.tv' || host === 'image.bgm.tv') &&
    (parsed.pathname.startsWith('/pic/') || parsed.pathname.startsWith('/r/'))
  ) {
    return { allowed: true, kind: 'bangumi', parsed };
  }

  return { allowed: false, kind: null };
}

export function normalizeDoubanPosterUrl(raw?: string): string {
  const s = String(raw || '').trim();
  if (!s) return '';
  if (s.startsWith('http://')) {
    return `https://${s.slice(7)}`;
  }
  return s;
}

export function toLightweightThumbUrl(rawUrl: string): string {
  const clean = normalizeDoubanPosterUrl(rawUrl);
  if (!clean) return '';
  const check = isAllowedExternalPosterUrl(clean);
  if (!check.allowed || !check.parsed || !check.kind) return clean;
  if (check.kind === 'tmdb') {
    const nextPath = check.parsed.pathname.replace(
      /^\/t\/p\/(?:original|w780|w500)\//i,
      '/t/p/w342/'
    );
    return nextPath !== check.parsed.pathname
      ? `${check.parsed.origin}${nextPath}${check.parsed.search}`
      : clean;
  }
  if (check.kind === 'douban') {
    const nextPath = check.parsed.pathname
      .replace(/^\/view\/photo\/(?:l_ratio_poster|m_ratio_poster|l|m|raw)\/public\//i, '/view/photo/s_ratio_poster/public/')
      .replace(/^\/view\/subject\/l\/public\//i, '/view/subject/m/public/');
    return nextPath !== check.parsed.pathname ? `${check.parsed.origin}${nextPath}` : clean;
  }
  if (check.kind === 'bangumi') {
    const nextPath = check.parsed.pathname.replace(/^\/pic\/cover\/l\//i, '/pic/cover/m/');
    return nextPath !== check.parsed.pathname ? `${check.parsed.origin}${nextPath}` : clean;
  }
  return clean;
}

export function wrapPosterForWebProxy(
  rawUrl: string,
  deliveryMode: PosterDeliveryMode = 'smart_302'
): string {
  const clean = toLightweightThumbUrl(rawUrl);
  if (!clean) return '';
  const check = isAllowedExternalPosterUrl(clean);
  if (!check.allowed || !check.kind) return clean;

  if (deliveryMode === 'proxy_cache') {
    return `/api/emby/poster-proxy?url=${encodeURIComponent(clean)}`;
  }

  // In smart_302 mode:
  // - Douban & Bangumi load directly in browser (with referrerPolicy="no-referrer" and PosterArtwork error fallback to /api/emby/poster-proxy)
  // - TMDB loads directly unless a TMDB-only proxy is configured without a custom image mirror
  if (check.kind === 'tmdb') {
    const tmdbNet = getTmdbNetworkConfig();
    const hasProxy = Boolean(tmdbNet.proxyUrl.trim());
    const hasCustomMirror =
      Boolean(tmdbNet.imageBase.trim()) &&
      tmdbNet.imageBase.replace(/\/+$/, '').toLowerCase() !== 'https://image.tmdb.org';
    if (hasProxy && !hasCustomMirror) {
      return `/api/emby/poster-proxy?url=${encodeURIComponent(clean)}`;
    }
  }
  return clean;
}

// ============================================================================
// Bounded TTL Cache & Title Normalization Helpers
// ============================================================================
const CACHE_TTL_MS = 15 * 60 * 1000;
const pageCache = new Map<
  string,
  { expiresAt: number; payload: PaginatedRankingResult }
>();
const tmdbResolveCache = new Map<
  string,
  { expiresAt: number; tmdbId: number; mediaType: MediaType; item?: RankingItem }
>();

function trimMap<K, V>(m: Map<K, V>, max: number): void {
  while (m.size > max) {
    const first = m.keys().next().value;
    if (first === undefined) break;
    m.delete(first);
  }
}

export function clearExternalRankingsCache(): void {
  pageCache.clear();
}

export function normalizeCompareTitle(title: string): string {
  return String(title || '')
    .toLowerCase()
    .replace(/[\s·:：\-—–_'"`()（）[\]【】《》!?！？,，.。]/g, '')
    .replace(/第[一二三四五六七八九十\d]+季/g, '')
    .trim();
}

function guessRegionFromText(text: string): MediaRegion {
  const s = String(text || '');
  if (/中国大陆|中国香港|中国台湾|华语|国产|大陆|内地|香港|台湾/.test(s)) return '华语';
  if (/日本|韩国|日剧|韩剧|日漫|番剧/.test(s)) return '日韩';
  if (/美国|英国|法国|德国|加拿大|澳大利亚|欧美|美剧|英剧/.test(s)) return '欧美';
  return '其他';
}

function extractYearFromAny(text?: string): string {
  const m = String(text || '').match(/(19\d{2}|20\d{2})/);
  return m ? m[1] : '';
}

export interface PaginatedRankingResult {
  ok: boolean;
  items: RankingItem[];
  page: number;
  pageSize: number;
  totalPages: number;
  hasMore: boolean;
  source: RankingSource;
  sourceLabel: string;
  fallbackUsed?: boolean;
  error?: string;
}

// ============================================================================
// Douban Public API Fetchers (Rexxar Collections + Classic Search Subjects)
// ============================================================================
const DOUBAN_MOBILE_UA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 17_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.2 Mobile/15E148 Safari/604.1';
const DOUBAN_DESKTOP_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';

interface DoubanRexxarItem {
  id?: string | number;
  title?: string;
  type?: string;
  year?: string;
  card_subtitle?: string;
  info?: string;
  rating?: { value?: number };
  pic?: { large?: string; normal?: string };
  cover?: { url?: string };
  url?: string;
  uri?: string;
  null_rating_reason?: string;
}

async function fetchDoubanRexxarCollection(params: {
  slug: string;
  defaultMediaType: MediaType;
  start: number;
  count: number;
  defaultGenres?: string[];
  defaultRegion?: MediaRegion;
}): Promise<{ ok: boolean; items: RankingItem[]; total: number; error?: string }> {
  const url = `https://m.douban.com/rexxar/api/v2/subject_collection/${encodeURIComponent(
    params.slug
  )}/items?os=ios&start=${Math.max(0, params.start)}&count=${Math.max(1, Math.min(50, params.count))}&loc_id=0`;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 9000);
  try {
    const res = await fetch(url, {
      headers: {
        'User-Agent': DOUBAN_MOBILE_UA,
        Referer: `https://m.douban.com/subject_collection/${encodeURIComponent(params.slug)}/`,
        Accept: 'application/json, text/plain, */*',
        'Accept-Language': 'zh-CN,zh;q=0.9',
      },
      signal: controller.signal,
    });
    if (!res.ok) {
      return { ok: false, items: [], total: 0, error: `豆瓣榜单 HTTP ${res.status}` };
    }
    const json = (await res.json().catch(() => null)) as {
      total?: number;
      subject_collection_items?: DoubanRexxarItem[];
    } | null;
    const rawList = Array.isArray(json?.subject_collection_items) ? json!.subject_collection_items : [];
    const items: RankingItem[] = [];
    for (const r of rawList) {
      const title = String(r.title || '').trim();
      if (!title) continue;
      const rawId = String(r.id || '').trim();
      const subtitle = String(r.card_subtitle || r.info || '').trim();
      const mediaType: MediaType =
        r.type === 'movie'
          ? 'movie'
          : r.type === 'tv'
            ? 'tv'
            : params.defaultMediaType;
      const year = String(r.year || '').trim() || extractYearFromAny(subtitle);
      const rawPoster = normalizeDoubanPosterUrl(r.pic?.large || r.pic?.normal || r.cover?.url || '');
      const vote = Number(r.rating?.value || 0);

      // Parse genres from Douban card_subtitle (e.g. "2024 / 中国大陆 / 剧情 悬疑 / 导演 ...")
      const segs = subtitle.split('/').map((x) => x.trim()).filter(Boolean);
      const parsedGenres: string[] = [];
      if (segs.length >= 3) {
        for (const g of segs[2].split(/\s+/).filter(Boolean)) {
          if (g.length <= 6 && !parsedGenres.includes(g)) parsedGenres.push(g);
        }
      }
      if (parsedGenres.length === 0 && params.defaultGenres) {
        parsedGenres.push(...params.defaultGenres);
      }
      const region = params.defaultRegion || guessRegionFromText(subtitle);

      items.push({
        tmdb_id: makeDoubanSyntheticId(rawId || title),
        media_type: mediaType,
        title,
        year,
        poster: rawPoster,
        vote: Number.isFinite(vote) ? Math.round(vote * 10) / 10 : 0,
        popularity: Math.max(10, 1000 - params.start - items.length * 3),
        overview: subtitle || '来自豆瓣实时热播榜单（点击详情或订阅时将自动匹配 TMDB 信息）。',
        genres: parsedGenres,
        region,
        source: 'douban',
        external_id: rawId ? `douban:${rawId}` : undefined,
        external_url: rawId ? `https://movie.douban.com/subject/${rawId}/` : r.url,
        res: { total: 0, by: {} },
      });
    }
    return {
      ok: items.length > 0,
      items,
      total: Number(json?.total || items.length),
    };
  } catch (err) {
    return { ok: false, items: [], total: 0, error: (err as Error).message };
  } finally {
    clearTimeout(timer);
  }
}

async function fetchDoubanSearchSubjects(params: {
  type: 'movie' | 'tv';
  tag: string;
  sort?: 'recommend' | 'time' | 'rank';
  start: number;
  limit: number;
  defaultGenres?: string[];
  defaultRegion?: MediaRegion;
}): Promise<{ ok: boolean; items: RankingItem[]; hasMore: boolean; error?: string }> {
  const u = new URL('https://movie.douban.com/j/search_subjects');
  u.searchParams.set('type', params.type);
  u.searchParams.set('tag', params.tag);
  u.searchParams.set('sort', params.sort || 'recommend');
  u.searchParams.set('page_limit', String(Math.max(1, Math.min(50, params.limit))));
  u.searchParams.set('page_start', String(Math.max(0, params.start)));

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 9000);
  try {
    const res = await fetch(u.toString(), {
      headers: {
        'User-Agent': DOUBAN_DESKTOP_UA,
        Referer: 'https://movie.douban.com/explore',
        Accept: 'application/json, text/plain, */*',
        'Accept-Language': 'zh-CN,zh;q=0.9',
      },
      signal: controller.signal,
    });
    if (!res.ok) {
      return { ok: false, items: [], hasMore: false, error: `豆瓣探索 HTTP ${res.status}` };
    }
    const json = (await res.json().catch(() => null)) as {
      subjects?: Array<{
        id?: string;
        title?: string;
        rate?: string;
        cover?: string;
        url?: string;
        is_new?: boolean;
      }>;
    } | null;
    const subjects = Array.isArray(json?.subjects) ? json!.subjects : [];
    const items: RankingItem[] = [];
    for (const s of subjects) {
      const title = String(s.title || '').trim();
      if (!title) continue;
      const rawId = String(s.id || '').trim();
      const vote = Number(s.rate || 0);
      items.push({
        tmdb_id: makeDoubanSyntheticId(rawId || title),
        media_type: params.type,
        title,
        year: '',
        poster: normalizeDoubanPosterUrl(s.cover || ''),
        vote: Number.isFinite(vote) ? Math.round(vote * 10) / 10 : 0,
        popularity: Math.max(10, 950 - params.start - items.length * 3),
        overview: `豆瓣「${params.tag}」实时推荐${s.is_new ? ' · 近期新作' : ''}。`,
        genres: params.defaultGenres || [params.tag],
        region: params.defaultRegion || (params.tag.includes('华语') || params.tag.includes('国产') ? '华语' : '其他'),
        source: 'douban',
        external_id: rawId ? `douban:${rawId}` : undefined,
        external_url: s.url || (rawId ? `https://movie.douban.com/subject/${rawId}/` : undefined),
        res: { total: 0, by: {} },
      });
    }
    return {
      ok: items.length > 0,
      items,
      hasMore: subjects.length >= Math.min(params.limit, 15),
    };
  } catch (err) {
    return { ok: false, items: [], hasMore: false, error: (err as Error).message };
  } finally {
    clearTimeout(timer);
  }
}

// ============================================================================
// Bangumi (bgm.tv) Official Open API (Zero Key Required)
// ============================================================================
const BANGUMI_UA = 'CloudSub/2.0 (https://github.com/cloudsub/cloudsub)';

interface BangumiSubjectRaw {
  id?: number;
  name?: string;
  name_cn?: string;
  date?: string;
  air_date?: string;
  summary?: string;
  score?: number;
  rating?: { score?: number; total?: number };
  images?: { large?: string; common?: string; medium?: string };
  image?: string;
  tags?: Array<{ name?: string }>;
  eps?: number;
}

function mapBangumiSubject(s: BangumiSubjectRaw, idx: number, offset = 0): RankingItem | null {
  const id = Number(s.id || 0);
  if (!id) return null;
  const title = String(s.name_cn || s.name || '').trim();
  if (!title) return null;
  const orig = String(s.name || title).trim();
  const dateStr = String(s.date || s.air_date || '').trim();
  const year = extractYearFromAny(dateStr);
  const rawPoster = normalizeDoubanPosterUrl(
    s.images?.large || s.images?.common || s.images?.medium || s.image || ''
  );
  const vote = Number(s.rating?.score ?? s.score ?? 0);
  const tags = Array.isArray(s.tags)
    ? s.tags
        .map((t) => String(t?.name || '').trim())
        .filter((t) => t && t.length <= 6 && !/^\d{4}/.test(t))
        .slice(0, 3)
    : [];
  const genres = Array.from(new Set(['动画', ...tags]));
  const isChineseAnime = tags.some((t) => /国产|国漫|中国/.test(t));

  return {
    tmdb_id: makeBangumiSyntheticId(id),
    media_type: 'tv',
    title,
    original_title: orig !== title ? orig : undefined,
    year,
    poster: rawPoster,
    vote: Number.isFinite(vote) ? Math.round(vote * 10) / 10 : 0,
    popularity: Math.max(10, 1000 - offset - idx * 3),
    overview: String(s.summary || '').trim() || `Bangumi 热门新番（${dateStr || '连载中'}）。`,
    genres,
    region: isChineseAnime ? '华语' : '日韩',
    episodes: Number(s.eps || 0) > 0 ? Number(s.eps) : undefined,
    source: 'bangumi',
    external_id: `bgm:${id}`,
    external_url: `https://bgm.tv/subject/${id}`,
    res: { total: 0, by: {} },
  };
}

async function fetchBangumiHotAnime(params: {
  page: number;
  pageSize: number;
}): Promise<{ ok: boolean; items: RankingItem[]; total: number; hasMore: boolean; error?: string }> {
  const limit = Math.max(1, Math.min(40, params.pageSize));
  const offset = Math.max(0, (params.page - 1) * limit);

  // Page 1: combine Bangumi official /calendar (currently airing seasonal anime) with v0 hot search
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 9000);
  try {
    const searchRes = await fetch(
      `https://api.bgm.tv/v0/search/subjects?limit=${limit}&offset=${offset}`,
      {
        method: 'POST',
        headers: {
          'User-Agent': BANGUMI_UA,
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify({
          sort: 'heat',
          filter: {
            type: [2], // 2 = Anime
            nsfw: false,
          },
        }),
        signal: controller.signal,
      }
    );
    if (searchRes.ok) {
      const json = (await searchRes.json().catch(() => null)) as {
        total?: number;
        data?: BangumiSubjectRaw[];
      } | null;
      const list = Array.isArray(json?.data) ? json!.data : [];
      const items = list
        .map((s, idx) => mapBangumiSubject(s, idx, offset))
        .filter((x): x is RankingItem => Boolean(x));
      if (items.length > 0) {
        const total = Number(json?.total || offset + items.length);
        return {
          ok: true,
          items,
          total,
          hasMore: offset + items.length < Math.min(total, 400),
        };
      }
    }

    // Fallback to official /calendar endpoint (always open, very fast)
    const calRes = await fetch('https://api.bgm.tv/calendar', {
      headers: { 'User-Agent': BANGUMI_UA, Accept: 'application/json' },
      signal: controller.signal,
    });
    if (!calRes.ok) {
      return { ok: false, items: [], total: 0, hasMore: false, error: `Bangumi HTTP ${calRes.status}` };
    }
    const days = (await calRes.json().catch(() => [])) as Array<{ items?: BangumiSubjectRaw[] }>;
    const flat: RankingItem[] = [];
    const seen = new Set<number>();
    for (const day of Array.isArray(days) ? days : []) {
      for (const s of day.items || []) {
        const mapped = mapBangumiSubject(s, flat.length, 0);
        if (mapped && !seen.has(mapped.tmdb_id)) {
          seen.add(mapped.tmdb_id);
          flat.push(mapped);
        }
      }
    }
    flat.sort((a, b) => b.vote - a.vote);
    const sliced = flat.slice(offset, offset + limit);
    return {
      ok: sliced.length > 0,
      items: sliced,
      total: flat.length,
      hasMore: offset + sliced.length < flat.length,
    };
  } catch (err) {
    return { ok: false, items: [], total: 0, hasMore: false, error: (err as Error).message };
  } finally {
    clearTimeout(timer);
  }
}

// ============================================================================
// TMDB Live Paginated Rankings & Discover (Routed via tmdbFetch / tmdb_proxy)
// ============================================================================
const TMDB_GENRE_NAME_TO_ID: Record<string, { movie?: number; tv?: number }> = {
  动作: { movie: 28, tv: 10759 },
  冒险: { movie: 12, tv: 10759 },
  动画: { movie: 16, tv: 16 },
  喜剧: { movie: 35, tv: 35 },
  犯罪: { movie: 80, tv: 80 },
  纪录: { movie: 99, tv: 99 },
  剧情: { movie: 18, tv: 18 },
  家庭: { movie: 10751, tv: 10751 },
  奇幻: { movie: 14, tv: 10765 },
  历史: { movie: 36, tv: 18 },
  恐怖: { movie: 27, tv: 9648 },
  悬疑: { movie: 9648, tv: 9648 },
  爱情: { movie: 10749, tv: 10749 },
  科幻: { movie: 878, tv: 10765 },
  惊悚: { movie: 53, tv: 9648 },
  战争: { movie: 10752, tv: 10768 },
};

const TMDB_GENRE_ID_TO_ZH: Record<number, string> = {
  28: '动作',
  12: '冒险',
  16: '动画',
  35: '喜剧',
  80: '犯罪',
  99: '纪录',
  18: '剧情',
  10751: '家庭',
  14: '奇幻',
  36: '历史',
  27: '恐怖',
  10402: '音乐',
  9648: '悬疑',
  10749: '爱情',
  878: '科幻',
  53: '惊悚',
  10752: '战争',
  37: '西部',
  10759: '动作冒险',
  10762: '儿童',
  10764: '真人秀',
  10765: '科幻奇幻',
  10768: '战争政治',
};

function buildTmdbApiUrl(
  base: string,
  apiKey: string,
  endpoint: string,
  params: Record<string, string>
): { url: string; headers: Record<string, string> } {
  const cleanBase = (base || 'https://api.themoviedb.org/3').trim().replace(/\/+$/, '');
  const u = new URL(`${cleanBase}${endpoint}`);
  u.searchParams.set('language', 'zh-CN');
  for (const [k, v] of Object.entries(params)) {
    if (v) u.searchParams.set(k, v);
  }
  const headers: Record<string, string> = { Accept: 'application/json' };
  const key = apiKey.trim();
  if (key.startsWith('eyJ') && key.length > 60) {
    headers.Authorization = `Bearer ${key}`;
  } else {
    u.searchParams.set('api_key', key);
  }
  return { url: u.toString(), headers };
}

function mapRawTmdbItem(raw: Record<string, unknown>, fallbackType: MediaType): RankingItem | null {
  const tmdbId = Number(raw.id || 0);
  if (!tmdbId || raw.media_type === 'person') return null;
  const mediaType: MediaType =
    raw.media_type === 'movie'
      ? 'movie'
      : raw.media_type === 'tv'
        ? 'tv'
        : fallbackType;
  const title = String(
    mediaType === 'movie' ? raw.title || raw.name || '' : raw.name || raw.title || ''
  ).trim();
  if (!title) return null;
  const orig = String(
    mediaType === 'movie'
      ? raw.original_title || raw.original_name || title
      : raw.original_name || raw.original_title || title
  ).trim();
  const dateStr = String(
    mediaType === 'movie' ? raw.release_date || '' : raw.first_air_date || ''
  ).trim();
  const posterPath = typeof raw.poster_path === 'string' ? raw.poster_path : '';
  const genreIds = Array.isArray(raw.genre_ids)
    ? raw.genre_ids.map((n) => Number(n)).filter((n) => Number.isFinite(n))
    : [];
  const genres = genreIds.map((g) => TMDB_GENRE_ID_TO_ZH[g]).filter(Boolean);
  const origLang = String(raw.original_language || '').toLowerCase();
  const region: MediaRegion =
    origLang === 'zh' || origLang === 'cn'
      ? '华语'
      : origLang === 'ja' || origLang === 'ko'
        ? '日韩'
        : origLang === 'en' || origLang === 'fr' || origLang === 'de' || origLang === 'es'
          ? '欧美'
          : '其他';

  return {
    tmdb_id: tmdbId,
    media_type: mediaType,
    title,
    original_title: orig !== title ? orig : undefined,
    year: dateStr.slice(0, 4),
    poster: posterPath ? buildTmdbImageUrl('w500', posterPath) : '',
    vote: Math.round(Number(raw.vote_average || 0) * 10) / 10,
    popularity: Number(raw.popularity || 0),
    overview: String(raw.overview || '').trim(),
    genres,
    region,
    source: 'tmdb',
    res: { total: 0, by: {} },
  };
}

async function fetchTmdbEndpointPage(
  base: string,
  apiKey: string,
  endpoint: string,
  fallbackType: MediaType,
  extra: Record<string, string>
): Promise<{ ok: boolean; items: RankingItem[]; totalPages: number; error?: string }> {
  try {
    const req = buildTmdbApiUrl(base, apiKey, endpoint, extra);
    const res = await tmdbFetch(req.url, { headers: req.headers, timeoutMs: 12000 });
    if (!res.ok) return { ok: false, items: [], totalPages: 1, error: `TMDB HTTP ${res.status}` };
    const json = (await res.json().catch(() => null)) as {
      total_pages?: number;
      results?: Array<Record<string, unknown>>;
    } | null;
    const items = (json?.results || [])
      .map((r) => mapRawTmdbItem(r, fallbackType))
      .filter((x): x is RankingItem => Boolean(x));
    return {
      ok: true,
      items,
      totalPages: Math.max(1, Math.min(50, Number(json?.total_pages || 1))),
    };
  } catch (err) {
    return { ok: false, items: [], totalPages: 1, error: (err as Error).message };
  }
}

export async function fetchTmdbPaginatedRankings(params: {
  base: string;
  apiKey: string;
  category: RankingCategoryKey;
  page: number;
  genre?: string;
  year?: string;
  sort?: 'trending' | 'popular' | 'rating' | 'latest';
}): Promise<PaginatedRankingResult> {
  const page = Math.max(1, Math.min(50, Math.floor(params.page || 1)));
  if (!params.apiKey.trim()) {
    return {
      ok: false,
      items: [],
      page,
      pageSize: 20,
      totalPages: 1,
      hasMore: false,
      source: 'tmdb',
      sourceLabel: 'TMDB 全库',
      error: '未配置 TMDB API Key',
    };
  }

  const genre = String(params.genre || '').trim();
  const year = String(params.year || '').trim();
  const genreIds = genre ? TMDB_GENRE_NAME_TO_ID[genre] : undefined;
  const sortBy =
    params.sort === 'rating'
      ? 'vote_average.desc'
      : params.sort === 'latest'
        ? 'primary_release_date.desc'
        : 'popularity.desc';
  const tvSortBy =
    params.sort === 'rating'
      ? 'vote_average.desc'
      : params.sort === 'latest'
        ? 'first_air_date.desc'
        : 'popularity.desc';

  const hasFilter = Boolean(genre || /^\d{4}$/.test(year));

  type Target = { ep: string; type: MediaType; extra: Record<string, string> };
  const targets: Target[] = [];

  if (hasFilter) {
    const wantMovie =
      params.category === 'movie' ||
      params.category === 'all' ||
      params.category === 'chinese' ||
      params.category === 'top_rated' ||
      params.category === 'documentary' ||
      params.category === 'upcoming';
    const wantTv =
      params.category === 'tv' ||
      params.category === 'anime' ||
      params.category === 'variety' ||
      params.category === 'all' ||
      params.category === 'chinese' ||
      params.category === 'top_rated' ||
      params.category === 'documentary';

    if (wantMovie) {
      const extra: Record<string, string> = { page: String(page), sort_by: sortBy };
      const gList: number[] = [];
      if (genreIds?.movie) gList.push(genreIds.movie);
      if (params.category === 'documentary' && !gList.includes(99)) gList.push(99);
      if (gList.length > 0) extra.with_genres = gList.join(',');
      if (/^\d{4}$/.test(year)) extra.primary_release_year = year;
      if (params.category === 'chinese') extra.with_original_language = 'zh';
      if (params.category === 'top_rated' || params.sort === 'rating') {
        extra.sort_by = 'vote_average.desc';
        extra['vote_count.gte'] = '150';
      }
      targets.push({ ep: '/discover/movie', type: 'movie', extra });
    }
    if (wantTv) {
      const extra: Record<string, string> = { page: String(page), sort_by: tvSortBy };
      const gList: number[] = [];
      if (genreIds?.tv) gList.push(genreIds.tv);
      if (params.category === 'anime' && !gList.includes(16)) gList.push(16);
      if (params.category === 'documentary' && !gList.includes(99)) gList.push(99);
      if (params.category === 'variety' && !gList.includes(10764)) gList.push(10764);
      if (gList.length > 0) extra.with_genres = gList.join(',');
      if (/^\d{4}$/.test(year)) extra.first_air_date_year = year;
      if (params.category === 'chinese') extra.with_original_language = 'zh';
      if (params.category === 'top_rated' || params.sort === 'rating') {
        extra.sort_by = 'vote_average.desc';
        extra['vote_count.gte'] = '100';
      }
      targets.push({ ep: '/discover/tv', type: 'tv', extra });
    }
  } else {
    switch (params.category) {
      case 'movie':
        targets.push({
          ep: params.sort === 'rating' ? '/movie/top_rated' : params.sort === 'popular' ? '/movie/popular' : '/trending/movie/week',
          type: 'movie',
          extra: { page: String(page) },
        });
        break;
      case 'tv':
        targets.push({
          ep: params.sort === 'rating' ? '/tv/top_rated' : params.sort === 'popular' ? '/tv/popular' : '/trending/tv/week',
          type: 'tv',
          extra: { page: String(page) },
        });
        break;
      case 'anime':
        targets.push({
          ep: '/discover/tv',
          type: 'tv',
          extra: {
            page: String(page),
            with_genres: '16',
            sort_by: params.sort === 'rating' ? 'vote_average.desc' : 'popularity.desc',
            ...(params.sort === 'rating' ? { 'vote_count.gte': '80' } : {}),
          },
        });
        break;
      case 'chinese':
        targets.push(
          {
            ep: '/discover/tv',
            type: 'tv',
            extra: { page: String(page), with_original_language: 'zh', sort_by: 'popularity.desc' },
          },
          {
            ep: '/discover/movie',
            type: 'movie',
            extra: { page: String(page), with_original_language: 'zh', sort_by: 'popularity.desc' },
          }
        );
        break;
      case 'variety':
        targets.push({
          ep: '/discover/tv',
          type: 'tv',
          extra: { page: String(page), with_genres: '10764', sort_by: 'popularity.desc' },
        });
        break;
      case 'top_rated':
        targets.push(
          { ep: '/movie/top_rated', type: 'movie', extra: { page: String(page) } },
          { ep: '/tv/top_rated', type: 'tv', extra: { page: String(page) } }
        );
        break;
      case 'documentary':
        targets.push(
          { ep: '/discover/movie', type: 'movie', extra: { page: String(page), with_genres: '99', sort_by: 'popularity.desc' } },
          { ep: '/discover/tv', type: 'tv', extra: { page: String(page), with_genres: '99', sort_by: 'popularity.desc' } }
        );
        break;
      case 'upcoming':
        targets.push(
          { ep: '/movie/upcoming', type: 'movie', extra: { page: String(page) } },
          { ep: '/tv/on_the_air', type: 'tv', extra: { page: String(page) } }
        );
        break;
      case 'all':
      default:
        targets.push({
          ep: params.sort === 'rating' ? '/movie/top_rated' : '/trending/all/week',
          type: 'tv',
          extra: { page: String(page) },
        });
        break;
    }
  }

  const responses = await Promise.all(
    targets.map((t) => fetchTmdbEndpointPage(params.base, params.apiKey, t.ep, t.type, t.extra))
  );

  // Interleave multi-target results nicely & deduplicate
  const merged: RankingItem[] = [];
  const seen = new Set<string>();
  const maxLen = Math.max(0, ...responses.map((r) => r.items.length));
  for (let i = 0; i < maxLen; i++) {
    for (const r of responses) {
      const it = r.items[i];
      if (!it) continue;
      const key = `${it.media_type}:${it.tmdb_id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      merged.push(it);
    }
  }

  const anyOk = responses.some((r) => r.ok);
  const totalPages = Math.max(1, ...responses.map((r) => r.totalPages));
  return {
    ok: anyOk && merged.length > 0,
    items: merged,
    page,
    pageSize: merged.length || 20,
    totalPages,
    hasMore: page < totalPages && merged.length > 0,
    source: 'tmdb',
    sourceLabel: 'TMDB 全库',
    error: anyOk ? undefined : responses.find((r) => r.error)?.error,
  };
}

// ============================================================================
// Unified Domestic (Douban + Bangumi) Paginated Rankings with Graceful Fallback
// ============================================================================
export async function fetchDomesticPaginatedRankings(params: {
  category: RankingCategoryKey;
  page: number;
  pageSize?: number;
  sort?: 'trending' | 'popular' | 'rating' | 'latest';
  year?: string;
}): Promise<PaginatedRankingResult> {
  const page = Math.max(1, Math.min(20, Math.floor(params.page || 1)));
  const pageSize = Math.max(12, Math.min(30, Math.floor(params.pageSize || 20)));
  const start = (page - 1) * pageSize;
  const sortMode = params.sort === 'rating' ? 'rank' : params.sort === 'latest' ? 'time' : 'recommend';
  const filterYear = String(params.year || '').trim();

  // Anime category: Bangumi Official Open API first, Douban Anime fallback
  if (params.category === 'anime') {
    const bgm = await fetchBangumiHotAnime({ page, pageSize });
    if (bgm.ok && bgm.items.length > 0) {
      const items = /^\d{4}$/.test(filterYear)
        ? bgm.items.filter((x) => !x.year || x.year === filterYear)
        : bgm.items;
      return {
        ok: true,
        items,
        page,
        pageSize,
        totalPages: Math.max(page, Math.ceil(Math.min(bgm.total, 400) / pageSize)),
        hasMore: bgm.hasMore,
        source: 'bangumi',
        sourceLabel: 'Bangumi 番剧',
      };
    }
    const dbAnime = await fetchDoubanSearchSubjects({
      type: 'tv',
      tag: '日本动画',
      sort: sortMode,
      start,
      limit: pageSize,
      defaultGenres: ['动画'],
      defaultRegion: '日韩',
    });
    return {
      ok: dbAnime.ok,
      items: dbAnime.items,
      page,
      pageSize,
      totalPages: dbAnime.hasMore ? page + 1 : page,
      hasMore: dbAnime.hasMore,
      source: 'douban',
      sourceLabel: '豆瓣动漫',
      error: dbAnime.error,
    };
  }

  // All category: interleave Douban Hot TV + Douban Hot Movies (10 + 10 per page)
  if (params.category === 'all') {
    const half = Math.ceil(pageSize / 2);
    const halfStart = (page - 1) * half;
    const [tvRes, movieRes] = await Promise.all([
      fetchDoubanRexxarCollection({
        slug: 'tv_real_time_hotest',
        defaultMediaType: 'tv',
        start: halfStart,
        count: half,
      }).then((r) =>
        r.ok
          ? r
          : fetchDoubanSearchSubjects({
              type: 'tv',
              tag: '热门',
              sort: sortMode,
              start: halfStart,
              limit: half,
            }).then((f) => ({ ok: f.ok, items: f.items, total: f.hasMore ? halfStart + half * 3 : halfStart + f.items.length, error: f.error }))
      ),
      fetchDoubanRexxarCollection({
        slug: 'movie_real_time_hotest',
        defaultMediaType: 'movie',
        start: halfStart,
        count: half,
      }).then((r) =>
        r.ok
          ? r
          : fetchDoubanSearchSubjects({
              type: 'movie',
              tag: '热门',
              sort: sortMode,
              start: halfStart,
              limit: half,
            }).then((f) => ({ ok: f.ok, items: f.items, total: f.hasMore ? halfStart + half * 3 : halfStart + f.items.length, error: f.error }))
      ),
    ]);

    const merged: RankingItem[] = [];
    const seen = new Set<string>();
    const maxLen = Math.max(tvRes.items.length, movieRes.items.length);
    for (let i = 0; i < maxLen; i++) {
      for (const candidate of [tvRes.items[i], movieRes.items[i]]) {
        if (!candidate) continue;
        const k = `${candidate.media_type}:${normalizeCompareTitle(candidate.title)}`;
        if (seen.has(k)) continue;
        seen.add(k);
        if (/^\d{4}$/.test(filterYear) && candidate.year && candidate.year !== filterYear) continue;
        merged.push(candidate);
      }
    }
    const maxTotal = Math.max(tvRes.total, movieRes.total);
    const hasMore = halfStart + half < Math.min(maxTotal, 200) && merged.length > 0;
    return {
      ok: merged.length > 0,
      items: merged,
      page,
      pageSize,
      totalPages: hasMore ? page + 1 : page,
      hasMore,
      source: 'douban',
      sourceLabel: '豆瓣热播',
      error: merged.length > 0 ? undefined : tvRes.error || movieRes.error,
    };
  }

  // Category-specific mapping: Rexxar collection + Search Subjects fallback
  const categorySpec: Record<
    Exclude<RankingCategoryKey, 'all' | 'anime'>,
    {
      rexxarSlug?: string;
      fallbackType: MediaType;
      fallbackTag: string;
      defaultGenres?: string[];
      defaultRegion?: MediaRegion;
      label: string;
    }
  > = {
    movie: {
      rexxarSlug: params.sort === 'rating' ? 'movie_weekly_best' : 'movie_real_time_hotest',
      fallbackType: 'movie',
      fallbackTag: '热门',
      label: '豆瓣热门电影',
    },
    tv: {
      rexxarSlug: 'tv_real_time_hotest',
      fallbackType: 'tv',
      fallbackTag: '热门',
      label: '豆瓣热播剧集',
    },
    chinese: {
      rexxarSlug: 'tv_domestic',
      fallbackType: 'tv',
      fallbackTag: '国产剧',
      defaultRegion: '华语',
      label: '豆瓣华语热播',
    },
    variety: {
      rexxarSlug: 'tv_variety_show',
      fallbackType: 'tv',
      fallbackTag: '综艺',
      defaultGenres: ['综艺', '真人秀'],
      label: '豆瓣热门综艺',
    },
    top_rated: {
      rexxarSlug: 'movie_weekly_best',
      fallbackType: 'movie',
      fallbackTag: '豆瓣高分',
      label: '豆瓣一周口碑',
    },
    documentary: {
      rexxarSlug: undefined,
      fallbackType: 'tv',
      fallbackTag: '纪录片',
      defaultGenres: ['纪录'],
      label: '豆瓣纪录片',
    },
    upcoming: {
      rexxarSlug: 'movie_showing',
      fallbackType: 'movie',
      fallbackTag: '最新',
      label: '豆瓣院线新片',
    },
  };

  const spec = categorySpec[params.category];
  // For 'rating' or 'latest' sort on movie/tv/chinese, search_subjects supports direct sort parameter cleanly
  const preferSearchSubjects =
    !spec.rexxarSlug || params.sort === 'latest' || (params.sort === 'rating' && params.category !== 'top_rated');

  if (!preferSearchSubjects && spec.rexxarSlug) {
    const rex = await fetchDoubanRexxarCollection({
      slug: spec.rexxarSlug,
      defaultMediaType: spec.fallbackType,
      start,
      count: pageSize,
      defaultGenres: spec.defaultGenres,
      defaultRegion: spec.defaultRegion,
    });
    if (rex.ok && rex.items.length > 0) {
      const items = /^\d{4}$/.test(filterYear)
        ? rex.items.filter((x) => !x.year || x.year === filterYear)
        : rex.items;
      const totalPages = Math.max(page, Math.ceil(Math.min(rex.total, 200) / pageSize));
      return {
        ok: true,
        items,
        page,
        pageSize,
        totalPages,
        hasMore: start + rex.items.length < Math.min(rex.total, 200),
        source: 'douban',
        sourceLabel: spec.label,
      };
    }
  }

  const sub = await fetchDoubanSearchSubjects({
    type: spec.fallbackType,
    tag: spec.fallbackTag,
    sort: sortMode,
    start,
    limit: pageSize,
    defaultGenres: spec.defaultGenres,
    defaultRegion: spec.defaultRegion,
  });
  if (sub.ok && sub.items.length > 0) {
    const items = /^\d{4}$/.test(filterYear)
      ? sub.items.filter((x) => !x.year || x.year === filterYear)
      : sub.items;
    return {
      ok: true,
      items,
      page,
      pageSize,
      totalPages: sub.hasMore ? page + 1 : page,
      hasMore: sub.hasMore,
      source: 'douban',
      sourceLabel: spec.label,
    };
  }

  return {
    ok: false,
    items: [],
    page,
    pageSize,
    totalPages: page,
    hasMore: false,
    source: 'douban',
    sourceLabel: spec.label,
    error: sub.error || '豆瓣暂不可用',
  };
}

// ============================================================================
// Main Paginated Rankings Entry Point (With 15-Min Cache & Automatic Fallback)
// ============================================================================
export async function fetchUnifiedRankingsPage(params: {
  sourceMode: RankingSourceMode;
  category: RankingCategoryKey;
  page: number;
  pageSize?: number;
  genre?: string;
  year?: string;
  sort?: 'trending' | 'popular' | 'rating' | 'latest';
  tmdbBase: string;
  tmdbApiKey: string;
  fallbackCacheItems: RankingItem[];
  forceRefresh?: boolean;
}): Promise<PaginatedRankingResult> {
  const page = Math.max(1, Math.floor(params.page || 1));
  const pageSize = Math.max(12, Math.min(30, Math.floor(params.pageSize || 20)));
  const cacheKey = [
    params.sourceMode,
    params.category,
    page,
    pageSize,
    params.genre || '',
    params.year || '',
    params.sort || 'trending',
  ].join('|');

  if (!params.forceRefresh) {
    const hit = pageCache.get(cacheKey);
    if (hit && hit.expiresAt > Date.now()) {
      return hit.payload;
    }
  }

  let result: PaginatedRankingResult;

  if (params.sourceMode === 'tmdb') {
    result = await fetchTmdbPaginatedRankings({
      base: params.tmdbBase,
      apiKey: params.tmdbApiKey,
      category: params.category,
      page,
      genre: params.genre,
      year: params.year,
      sort: params.sort,
    });
    if (!result.ok) {
      // Smoothly fall back to domestic zero-key source if TMDB key missing or unreachable
      const dom = await fetchDomesticPaginatedRankings({
        category: params.category,
        page,
        pageSize,
        sort: params.sort,
        year: params.year,
      });
      if (dom.ok && dom.items.length > 0) {
        result = {
          ...dom,
          fallbackUsed: true,
          sourceLabel: `${dom.sourceLabel}（TMDB 不可用已自动回退）`,
        };
      }
    }
  } else {
    result = await fetchDomesticPaginatedRankings({
      category: params.category,
      page,
      pageSize,
      sort: params.sort,
      year: params.year,
    });
    if (!result.ok && params.tmdbApiKey.trim()) {
      const tmdbFb = await fetchTmdbPaginatedRankings({
        base: params.tmdbBase,
        apiKey: params.tmdbApiKey,
        category: params.category,
        page,
        genre: params.genre,
        year: params.year,
        sort: params.sort,
      });
      if (tmdbFb.ok && tmdbFb.items.length > 0) {
        result = {
          ...tmdbFb,
          fallbackUsed: true,
          sourceLabel: 'TMDB 全库（国内榜限流已自动回退）',
        };
      }
    }
  }

  // Final safety fallback to local cache items (page 1 only)
  if (!result.ok && page === 1 && params.fallbackCacheItems.length > 0) {
    let items = params.fallbackCacheItems.slice();
    if (params.category === 'movie') items = items.filter((r) => r.media_type === 'movie');
    else if (params.category === 'tv' || params.category === 'anime' || params.category === 'variety') {
      items = items.filter((r) => r.media_type === 'tv');
    }
    result = {
      ok: true,
      items: items.slice(0, pageSize),
      page: 1,
      pageSize,
      totalPages: 1,
      hasMore: false,
      source: 'cache',
      sourceLabel: '本地缓存',
      fallbackUsed: true,
    };
  }

  if (result.ok && result.items.length > 0) {
    pageCache.set(cacheKey, {
      expiresAt: Date.now() + CACHE_TTL_MS,
      payload: result,
    });
    trimMap(pageCache, 240);
  }

  return result;
}

// ============================================================================
// Zero-Key Domestic Search (Douban Suggest + Bangumi Search)
// ============================================================================
export async function searchDomesticExternal(params: {
  kw: string;
  kind: 'multi' | 'tv' | 'movie';
}): Promise<{ ok: boolean; items: RankingItem[]; source: RankingSource }> {
  const kw = String(params.kw || '').trim();
  if (!kw) return { ok: false, items: [], source: 'douban' };

  const out: RankingItem[] = [];
  const seen = new Set<string>();

  // 1. Douban public suggest API (fast, returns title, year, poster, id, type)
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 7000);
    const res = await fetch(
      `https://movie.douban.com/j/subject_suggest?q=${encodeURIComponent(kw)}`,
      {
        headers: {
          'User-Agent': DOUBAN_DESKTOP_UA,
          Referer: 'https://movie.douban.com/',
          Accept: 'application/json',
        },
        signal: controller.signal,
      }
    );
    clearTimeout(timer);
    if (res.ok) {
      const list = (await res.json().catch(() => [])) as Array<{
        id?: string;
        title?: string;
        sub_title?: string;
        year?: string;
        img?: string;
        type?: string;
        url?: string;
        episode?: string;
      }>;
      for (const s of Array.isArray(list) ? list : []) {
        if (s.type === 'celebrity') continue;
        const title = String(s.title || '').trim();
        if (!title) continue;
        const hasEps = Boolean(s.episode && Number(s.episode) > 1);
        const mediaType: MediaType =
          s.type === 'tv' || hasEps
            ? 'tv'
            : s.type === 'movie'
              ? 'movie'
              : params.kind === 'movie'
                ? 'movie'
                : 'tv';
        if (params.kind !== 'multi' && mediaType !== params.kind) continue;
        const rawId = String(s.id || '').trim();
        const key = `${mediaType}:${rawId || title}`;
        if (seen.has(key)) continue;
        seen.add(key);
        out.push({
          tmdb_id: makeDoubanSyntheticId(rawId || title),
          media_type: mediaType,
          title,
          original_title: s.sub_title && s.sub_title !== title ? s.sub_title : undefined,
          year: extractYearFromAny(s.year),
          poster: normalizeDoubanPosterUrl(s.img || ''),
          vote: 0,
          popularity: 500 - out.length * 10,
          overview: `豆瓣实时检索结果${s.sub_title ? `（${s.sub_title}）` : ''}。`,
          genres: [mediaType === 'movie' ? '电影' : '剧集'],
          region: inferSmartRegion({
            region: guessRegionFromText(`${title} ${s.sub_title || ''}`),
            title,
            alias: s.sub_title && s.sub_title !== title ? s.sub_title : undefined,
          }),
          episodes: hasEps ? Number(s.episode) : undefined,
          source: 'douban',
          external_id: rawId ? `douban:${rawId}` : undefined,
          external_url: s.url || (rawId ? `https://movie.douban.com/subject/${rawId}/` : undefined),
          res: { total: 0, by: {} },
        });
      }
    }
  } catch {
    // non-fatal
  }

  // 2. Bangumi search supplement (great for anime keywords)
  if (params.kind !== 'movie' && out.length < 8) {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 7000);
      const res = await fetch(
        `https://api.bgm.tv/search/subject/${encodeURIComponent(kw)}?type=2&responseGroup=small&max_results=8`,
        {
          headers: { 'User-Agent': BANGUMI_UA, Accept: 'application/json' },
          signal: controller.signal,
        }
      );
      clearTimeout(timer);
      if (res.ok) {
        const json = (await res.json().catch(() => null)) as { list?: BangumiSubjectRaw[] } | null;
        for (const s of json?.list || []) {
          const mapped = mapBangumiSubject(s, out.length, 0);
          if (!mapped) continue;
          const normKey = `tv:${normalizeCompareTitle(mapped.title)}`;
          if (seen.has(normKey)) continue;
          seen.add(normKey);
          out.push(mapped);
        }
      }
    } catch {
      // non-fatal
    }
  }

  return {
    ok: out.length > 0,
    items: out,
    source: out[0]?.source || 'douban',
  };
}

// ============================================================================
// On-Demand Douban/Bangumi -> TMDB ID Bridge (Silent, Cached)
// ============================================================================
export async function resolveExternalToTmdb(params: {
  title: string;
  originalTitle?: string;
  year?: string;
  mediaType: MediaType;
  tmdbBase: string;
  tmdbApiKey: string;
}): Promise<{ resolved: boolean; tmdbId?: number; mediaType?: MediaType; item?: RankingItem }> {
  const apiKey = String(params.tmdbApiKey || '').trim();
  const title = String(params.title || '').trim();
  if (!apiKey || !title) return { resolved: false };

  const cacheKey = `${params.mediaType}:${normalizeCompareTitle(title)}:${params.year || ''}`;
  const cached = tmdbResolveCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) {
    return {
      resolved: cached.tmdbId > 0,
      tmdbId: cached.tmdbId || undefined,
      mediaType: cached.mediaType,
      item: cached.item,
    };
  }

  const queries = Array.from(
    new Set([title, String(params.originalTitle || '').trim()].filter(Boolean))
  );

  let bestItem: RankingItem | null = null;
  let bestScore = -1;
  const targetNorm = normalizeCompareTitle(title);
  const targetOrigNorm = normalizeCompareTitle(params.originalTitle || '');

  for (const q of queries) {
    const res = await searchTmdb({
      base: params.tmdbBase,
      apiKey,
      kw: q,
      kind: 'multi',
    });
    if (!res.ok || res.items.length === 0) continue;

    for (const cand of res.items.slice(0, 8)) {
      let score = 0;
      const candNorm = normalizeCompareTitle(cand.title);
      const candOrigNorm = normalizeCompareTitle(cand.original_title || '');
      if (candNorm === targetNorm || (targetOrigNorm && candOrigNorm === targetOrigNorm)) {
        score += 100;
      } else if (candNorm.includes(targetNorm) || targetNorm.includes(candNorm)) {
        score += 55;
      } else if (targetOrigNorm && (candOrigNorm.includes(targetOrigNorm) || targetOrigNorm.includes(candOrigNorm))) {
        score += 50;
      }
      if (cand.media_type === params.mediaType) score += 25;
      if (params.year && cand.year) {
        const diff = Math.abs(Number(params.year) - Number(cand.year));
        if (diff === 0) score += 30;
        else if (diff === 1) score += 15;
        else if (diff >= 3) score -= 20;
      }
      score += Math.min(10, (cand.popularity || 0) / 50);

      if (score > bestScore) {
        bestScore = score;
        bestItem = cand;
      }
    }
    if (bestScore >= 120) break;
  }

  if (bestItem && bestScore >= 60) {
    tmdbResolveCache.set(cacheKey, {
      expiresAt: Date.now() + 24 * 60 * 60 * 1000,
      tmdbId: bestItem.tmdb_id,
      mediaType: bestItem.media_type,
      item: bestItem,
    });
    trimMap(tmdbResolveCache, 600);
    return {
      resolved: true,
      tmdbId: bestItem.tmdb_id,
      mediaType: bestItem.media_type,
      item: bestItem,
    };
  }

  // Negative cache briefly (10 min)
  tmdbResolveCache.set(cacheKey, {
    expiresAt: Date.now() + 10 * 60 * 1000,
    tmdbId: 0,
    mediaType: params.mediaType,
  });
  return { resolved: false };
}

/**
 * Fetch an allowlisted external poster (Douban / Bangumi / TMDB) safely with proper Referer.
 * Strictly validates host/scheme and enforces image content-type + 5MB size limit.
 */
export async function fetchAllowlistedPosterImage(rawUrl: string): Promise<{
  ok: boolean;
  status: number;
  contentType?: string;
  data?: Buffer;
}> {
  const check = isAllowedExternalPosterUrl(rawUrl);
  if (!check.allowed || !check.parsed || !check.kind) {
    return { ok: false, status: 403 };
  }

  const MAX_BYTES = 5 * 1024 * 1024;
  try {
    let res: {
      ok: boolean;
      status: number;
      headers: { get(name: string): string | null };
      arrayBuffer(): Promise<ArrayBuffer>;
    };
    if (check.kind === 'tmdb') {
      res = await tmdbFetch(check.parsed.toString(), {
        headers: { Accept: 'image/*' },
        timeoutMs: 12000,
      });
    } else {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 10000);
      const headers: Record<string, string> = {
        Accept: 'image/avif,image/webp,image/apng,image/*,*/*;q=0.8',
        'User-Agent': DOUBAN_DESKTOP_UA,
      };
      if (check.kind === 'douban') {
        headers.Referer = 'https://movie.douban.com/';
      } else if (check.kind === 'bangumi') {
        headers['User-Agent'] = BANGUMI_UA;
      }
      try {
        res = await fetch(check.parsed.toString(), {
          headers,
          redirect: 'follow',
          signal: controller.signal,
        });
      } finally {
        clearTimeout(timer);
      }
    }

    if (!res.ok) {
      return { ok: false, status: res.status === 404 ? 404 : 502 };
    }
    const contentType = (res.headers.get('content-type') || 'image/jpeg').toLowerCase();
    if (!contentType.startsWith('image/')) {
      return { ok: false, status: 502 };
    }
    const lenHeader = Number(res.headers.get('content-length') || 0);
    if (lenHeader > MAX_BYTES) {
      return { ok: false, status: 502 };
    }
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length === 0 || buf.length > MAX_BYTES) {
      return { ok: false, status: 502 };
    }
    return { ok: true, status: 200, contentType, data: buf };
  } catch {
    return { ok: false, status: 502 };
  }
}
