/**
 * Virtual TMDB Library & Item Engine for the CloudSub Emby 302 Reverse Proxy (default 8095, production overrides via STRM_PORT (NAS=9096)).
 *
 * Capabilities:
 * - Exposes 3 cached built-in TMDB Virtual Libraries directly on Emby Home:
 *   `cs_view_movie` (🔥 热门电影), `cs_view_tv` (📺 热播剧集), `cs_view_anime` (✨ 热门动漫).
 * - Injects lightweight TMDB virtual Movies & Series into normal Emby Search responses
 *   (`Search/Hints`, `Users/:uid/Items?SearchTerm=...`, `Items?SearchTerm=...`).
 * - Serves virtual item details, Seasons, Episodes, PlaybackInfo, Genres, and TMDB
 *   poster/backdrop images (with strict SSRF allowlist & bounded memory cache).
 * - Maps native Emby ❤️ Favorite state (`UserData.IsFavorite`) directly to CloudSub
 *   subscription state.
 * - Serves pre-rendered, universally playable H.264/AAC MP4 notice videos (with full
 *   HTTP Range 206 & CORS support) — zero runtime ffmpeg dependency in Docker.
 */

import { execFile } from 'node:child_process';
import fs from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import type {
  MediaType,
  PosterDeliveryMode,
  RankingCategoryKey,
  RankingItem,
  SubSource,
  TmdbSeasonInfo,
  VirtualLibSourceMode,
  VirtualViewKey,
} from '../types/cloudsub.ts';
import { fetchTmdbDetail, searchTmdb } from './drivers.ts';
import {
  fetchDomesticPaginatedRankings,
  isAllowedExternalPosterUrl,
  isSyntheticExternalId,
  normalizeCompareTitle,
  searchDomesticExternal,
} from './externalRankings.ts';
import { serveOptimizedPosterResponse } from './posterCache.ts';
import { buildTmdbImageUrl, extractTmdbImageRelPathSafe, tmdbFetch } from './tmdbHttp.ts';
import { hasFuzzyMinimumQuery, scoreMediaFuzzyMatch } from './fuzzySearch.ts';

const execFileAsync = promisify(execFile);
const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));

export type VirtualItemKind = 'movie' | 'tv' | 'season' | 'episode';
export type { VirtualViewKey };

export interface VirtualViewDef {
  id: string;
  key: VirtualViewKey;
  name: string;
  collectionType: 'movies' | 'tvshows' | 'mixed';
  mediaType: MediaType | 'mixed';
  defaultEnabled: boolean;
  description: string;
}

export const ALL_VIRTUAL_VIEW_KEYS: VirtualViewKey[] = [
  'movie',
  'tv',
  'anime',
  'chinese',
  'top_rated',
  'documentary',
  'upcoming',
];

export const DEFAULT_VIRTUAL_VIEW_KEYS: VirtualViewKey[] = ['movie', 'tv', 'anime'];

export const VIRTUAL_VIEWS: VirtualViewDef[] = [
  {
    id: 'cs_view_movie',
    key: 'movie',
    name: '🔥 热门电影',
    collectionType: 'movies',
    mediaType: 'movie',
    defaultEnabled: true,
    description: 'TMDB 周榜趋势、正在热映、热门与高分电影聚合',
  },
  {
    id: 'cs_view_tv',
    key: 'tv',
    name: '📺 热播剧集',
    collectionType: 'tvshows',
    mediaType: 'tv',
    defaultEnabled: true,
    description: 'TMDB 周榜热剧、正在播出与热门剧集（自动分离动画）',
  },
  {
    id: 'cs_view_anime',
    key: 'anime',
    name: '✨ 热门动漫',
    collectionType: 'tvshows',
    mediaType: 'tv',
    defaultEnabled: true,
    description: 'TMDB 热门番剧、国漫与高分动画剧集',
  },
  {
    id: 'cs_view_chinese',
    key: 'chinese',
    name: '🇨🇳 华语精选',
    collectionType: 'mixed',
    mediaType: 'mixed',
    defaultEnabled: false,
    description: '近期热门国产剧、华语院线电影与港台口碑佳作',
  },
  {
    id: 'cs_view_top_rated',
    key: 'top_rated',
    name: '🏆 高分口碑',
    collectionType: 'mixed',
    mediaType: 'mixed',
    defaultEnabled: false,
    description: 'TMDB 影史高分电影与高分神剧榜单',
  },
  {
    id: 'cs_view_documentary',
    key: 'documentary',
    name: '📽️ 纪录片',
    collectionType: 'mixed',
    mediaType: 'mixed',
    defaultEnabled: false,
    description: '自然、人文、历史与科技热门纪录片及系列',
  },
  {
    id: 'cs_view_upcoming',
    key: 'upcoming',
    name: '🆕 即将上映',
    collectionType: 'mixed',
    mediaType: 'mixed',
    defaultEnabled: false,
    description: '近期新片与即将开播/连载新剧，适合提前点 ❤️ 收藏追更',
  },
];

export function normalizeVirtualViewKeys(raw?: unknown): VirtualViewKey[] {
  if (!Array.isArray(raw)) return [...DEFAULT_VIRTUAL_VIEW_KEYS];
  const validSet = new Set<string>(ALL_VIRTUAL_VIEW_KEYS);
  const out: VirtualViewKey[] = [];
  for (const item of raw) {
    const k = String(item || '').trim() as VirtualViewKey;
    if (validSet.has(k) && !out.includes(k)) {
      out.push(k);
    }
  }
  return out.length > 0 ? out : [...DEFAULT_VIRTUAL_VIEW_KEYS];
}

export interface ParsedVirtualItemId {
  raw: string;
  kind: VirtualItemKind;
  mediaType: MediaType;
  tmdbId: number;
  season?: number;
  episode?: number;
}

export interface VirtualPlayOutcome {
  outcome: 'stream' | 'subscribed' | 'no_source' | 'processing' | 'error';
  pickCode?: string;
  fileName?: string;
  message: string;
  subId?: number;
  taskId?: number;
}

export interface VirtualTmdbEpisodeMeta {
  seasonNumber: number;
  episodeNumber: number;
  name: string;
  overview: string;
  airDate: string;
  runtime: number;
  stillPath: string;
}

export interface VirtualTmdbPersonMeta {
  tmdbPersonId?: number;
  name: string;
  role?: string;
  type: 'Actor' | 'Director';
  profilePath?: string;
}

export interface VirtualTmdbRichDetail {
  item: RankingItem;
  posterPath: string;
  backdropPath: string;
  seasons: TmdbSeasonInfo[];
  people?: VirtualTmdbPersonMeta[];
  fetchedAt: number;
}

export interface VirtualCatalogEntry {
  item: RankingItem;
  posterPath: string;
  backdropPath: string;
  genreIds?: number[];
}

export interface VirtualLibraryCatalog {
  updatedAt: number;
  expiresAt: number;
  source: 'douban' | 'hybrid' | 'tmdb' | 'fallback';
  sourceMode?: VirtualLibSourceMode;
  maxPerView?: number;
  views: Record<VirtualViewKey, VirtualCatalogEntry[]>;
}

const VIRTUAL_MOVIE_RE = /^cs_tmdb_movie_(\d{1,10})$/;
const VIRTUAL_TV_RE = /^cs_tmdb_tv_(\d{1,10})$/;
const VIRTUAL_SEASON_RE = /^cs_tmdb_season_(\d{1,10})_(\d{1,3})$/;
const VIRTUAL_EPISODE_RE = /^cs_tmdb_ep_(\d{1,10})_(\d{1,3})_(\d{1,4})$/;

export function isVirtualViewId(rawId: string): boolean {
  const s = String(rawId || '').trim();
  return VIRTUAL_VIEWS.some((v) => v.id === s);
}

export function parseVirtualViewId(rawId: string): VirtualViewDef | null {
  const s = String(rawId || '').trim();
  return VIRTUAL_VIEWS.find((v) => v.id === s) || null;
}

export function isVirtualItemId(rawId: string): boolean {
  return String(rawId || '').startsWith('cs_tmdb_');
}

export function parseVirtualItemId(rawId: string): ParsedVirtualItemId | null {
  const s = String(rawId || '').trim();
  if (!s.startsWith('cs_tmdb_')) return null;

  let m = s.match(VIRTUAL_MOVIE_RE);
  if (m) {
    const tmdbId = Number(m[1]);
    if (tmdbId > 0) return { raw: s, kind: 'movie', mediaType: 'movie', tmdbId };
  }
  m = s.match(VIRTUAL_TV_RE);
  if (m) {
    const tmdbId = Number(m[1]);
    if (tmdbId > 0) return { raw: s, kind: 'tv', mediaType: 'tv', tmdbId };
  }
  m = s.match(VIRTUAL_SEASON_RE);
  if (m) {
    const tmdbId = Number(m[1]);
    const season = Number(m[2]);
    if (tmdbId > 0 && Number.isFinite(season)) {
      return { raw: s, kind: 'season', mediaType: 'tv', tmdbId, season };
    }
  }
  m = s.match(VIRTUAL_EPISODE_RE);
  if (m) {
    const tmdbId = Number(m[1]);
    const season = Number(m[2]);
    const episode = Number(m[3]);
    if (tmdbId > 0 && Number.isFinite(season) && episode > 0) {
      return { raw: s, kind: 'episode', mediaType: 'tv', tmdbId, season, episode };
    }
  }
  return null;
}

export function buildVirtualMovieId(tmdbId: number): string {
  return `cs_tmdb_movie_${tmdbId}`;
}

export function buildVirtualTvId(tmdbId: number): string {
  return `cs_tmdb_tv_${tmdbId}`;
}

export function buildVirtualSeasonId(tmdbId: number, season: number): string {
  return `cs_tmdb_season_${tmdbId}_${season}`;
}

export function buildVirtualEpisodeId(tmdbId: number, season: number, episode: number): string {
  return `cs_tmdb_ep_${tmdbId}_${season}_${episode}`;
}

// ============================================================================
// Bounded Caches for TMDB Search, Detail, Seasons, Virtual Catalog, and Images
// ============================================================================
const searchCache = new Map<string, { expiresAt: number; items: RankingItem[] }>();
const searchInFlight = new Map<string, Promise<RankingItem[]>>();
const detailCache = new Map<string, { expiresAt: number; detail: VirtualTmdbRichDetail }>();
const seasonEpisodesCache = new Map<string, { expiresAt: number; episodes: VirtualTmdbEpisodeMeta[] }>();
const discoverCache = new Map<string, { expiresAt: number; entries: VirtualCatalogEntry[] }>();
const imageCache = new Map<string, { expiresAt: number; contentType: string; data: Buffer }>();
const noticeVideoCache = new Map<string, Buffer>();

let catalogMemoryCache: VirtualLibraryCatalog | null = null;
let catalogRefreshInFlight: Promise<VirtualLibraryCatalog> | null = null;
const DEFAULT_CATALOG_TTL_HOURS = 6;

const TMDB_GENRE_ZH: Record<number, string> = {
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
  10770: '电视电影',
  53: '惊悚',
  10752: '战争',
  37: '西部',
  10759: '动作冒险',
  10762: '儿童',
  10763: '新闻',
  10764: '真人秀',
  10765: '科幻奇幻',
  10766: '肥皂剧',
  10767: '脱口秀',
  10768: '战争政治',
};

function trimMapOldest<K, V>(map: Map<K, V>, maxEntries: number): void {
  while (map.size > maxEntries) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

/**
 * Low-spec 24/7 maintenance: evicts expired search/detail/season/image entries
 * so in-memory Buffers (imageCache, noticeVideoCache) stay tightly bounded.
 */
export function pruneExpiredVirtualCaches(): number {
  const now = Date.now();
  let removed = 0;
  const sweepExpirable = <T extends { expiresAt: number }>(map: Map<string, T>, maxCap: number) => {
    for (const [k, v] of map.entries()) {
      if (v.expiresAt <= now) {
        map.delete(k);
        removed += 1;
      }
    }
    while (map.size > maxCap) {
      const oldest = map.keys().next().value;
      if (oldest === undefined) break;
      map.delete(oldest);
      removed += 1;
    }
  };
  sweepExpirable(searchCache, 180);
  sweepExpirable(detailCache, 320);
  sweepExpirable(seasonEpisodesCache, 160);
  sweepExpirable(discoverCache, 80);
  sweepExpirable(imageCache, 60);
  while (noticeVideoCache.size > 16) {
    const oldest = noticeVideoCache.keys().next().value;
    if (oldest === undefined) break;
    noticeVideoCache.delete(oldest);
    removed += 1;
  }
  return removed;
}

function getDataDir(): string {
  return process.env.CLOUDSUB_DATA
    ? path.resolve(process.env.CLOUDSUB_DATA)
    : path.resolve(process.cwd(), 'data');
}

function getCatalogCachePath(): string {
  return path.join(getDataDir(), 'tmdb-virtual-catalog.json');
}

function extractTmdbImageRelPath(fullOrRel?: string): string {
  return extractTmdbImageRelPathSafe(fullOrRel);
}

function buildTmdbApiRequest(base: string, apiKey: string, endpoint: string, extra?: Record<string, string>) {
  const cleanBase = (base || 'https://api.themoviedb.org/3').trim().replace(/\/+$/, '');
  const u = new URL(`${cleanBase}${endpoint}`);
  u.searchParams.set('language', 'zh-CN');
  if (extra) {
    for (const [k, v] of Object.entries(extra)) {
      if (v) u.searchParams.set(k, v);
    }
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

function resolveEntryPosterRef(raw?: string): string {
  const s = String(raw || '').trim();
  if (!s) return '';
  if (/^https?:\/\//i.test(s)) {
    const check = isAllowedExternalPosterUrl(s);
    if (check.allowed && check.kind === 'tmdb') {
      return extractTmdbImageRelPath(s);
    }
    if (check.allowed) return s;
    return '';
  }
  return extractTmdbImageRelPath(s);
}

function seedDetailCacheFromEntry(entry: VirtualCatalogEntry): void {
  const dk = `${entry.item.media_type}:${entry.item.tmdb_id}`;
  const existing = detailCache.get(dk);
  if (existing && existing.detail.fetchedAt > 0) return;
  detailCache.set(dk, {
    expiresAt: Date.now() + 60 * 60 * 1000,
    detail: {
      item: entry.item,
      posterPath: entry.posterPath || resolveEntryPosterRef(entry.item.poster),
      backdropPath: entry.backdropPath || '',
      seasons:
        entry.item.season_map && entry.item.season_map.length > 0
          ? entry.item.season_map
          : entry.item.media_type === 'tv'
            ? [{ season_number: 1, episode_count: Math.max(1, entry.item.episodes || 12), name: '第 1 季' }]
            : [],
      fetchedAt: isSyntheticExternalId(entry.item.tmdb_id) ? Date.now() : 0,
    },
  });
  trimMapOldest(detailCache, 800);
}

interface RawTmdbListItem {
  id?: number;
  title?: string;
  name?: string;
  original_title?: string;
  original_name?: string;
  release_date?: string;
  first_air_date?: string;
  poster_path?: string | null;
  backdrop_path?: string | null;
  vote_average?: number;
  popularity?: number;
  overview?: string;
  genre_ids?: number[];
}

function mapRawTmdbToCatalogEntry(raw: RawTmdbListItem, mediaType: MediaType): VirtualCatalogEntry | null {
  const tmdbId = Number(raw.id || 0);
  if (!tmdbId) return null;
  const title = String(mediaType === 'movie' ? raw.title || raw.name || '' : raw.name || raw.title || '').trim();
  if (!title) return null;
  const orig = String(
    mediaType === 'movie'
      ? raw.original_title || raw.original_name || title
      : raw.original_name || raw.original_title || title
  ).trim();
  const dateStr = String(mediaType === 'movie' ? raw.release_date || '' : raw.first_air_date || '').trim();
  const year = dateStr.slice(0, 4);
  const posterPath = typeof raw.poster_path === 'string' ? raw.poster_path : '';
  const backdropPath = typeof raw.backdrop_path === 'string' ? raw.backdrop_path : '';
  const genreIds = Array.isArray(raw.genre_ids)
    ? raw.genre_ids.map((n) => Number(n)).filter((n) => Number.isFinite(n))
    : [];
  const genres = genreIds.map((g) => TMDB_GENRE_ZH[g]).filter(Boolean);

  const item: RankingItem = {
    tmdb_id: tmdbId,
    media_type: mediaType,
    title,
    original_title: orig,
    year,
    poster: posterPath ? buildTmdbImageUrl('w500', posterPath) : '',
    vote: Number(raw.vote_average || 0),
    popularity: Number(raw.popularity || 0),
    overview: String(raw.overview || '').trim(),
    genres,
    res: { total: 0, by: {} },
  };
  return { item, posterPath, backdropPath, genreIds };
}

async function fetchTmdbListEndpoint(
  base: string,
  apiKey: string,
  endpoint: string,
  mediaType: MediaType,
  extra?: Record<string, string>
): Promise<VirtualCatalogEntry[]> {
  try {
    const req = buildTmdbApiRequest(base, apiKey, endpoint, extra);
    const res = await tmdbFetch(req.url, { headers: req.headers, timeoutMs: 10000 });
    if (!res.ok) return [];
    const json = (await res.json().catch(() => null)) as { results?: RawTmdbListItem[] } | null;
    const out: VirtualCatalogEntry[] = [];
    for (const r of json?.results || []) {
      const mapped = mapRawTmdbToCatalogEntry(r, mediaType);
      if (mapped) out.push(mapped);
    }
    return out;
  } catch {
    return [];
  }
}

async function fetchTmdbListPages(
  base: string,
  apiKey: string,
  endpoint: string,
  mediaType: MediaType,
  pages: number[],
  extra?: Record<string, string>
): Promise<VirtualCatalogEntry[]> {
  const results = await Promise.all(
    pages.map((p) =>
      fetchTmdbListEndpoint(base, apiKey, endpoint, mediaType, {
        ...(extra || {}),
        page: String(p),
      })
    )
  );
  return results.flat();
}

function dedupeCatalogEntries(entries: VirtualCatalogEntry[], limit = 200): VirtualCatalogEntry[] {
  const seen = new Set<string>();
  const out: VirtualCatalogEntry[] = [];
  for (const e of entries) {
    const k = `${e.item.media_type}:${e.item.tmdb_id}`;
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(e);
    if (out.length >= limit) break;
  }
  return out;
}

function makeEmptyViewsRecord(): Record<VirtualViewKey, VirtualCatalogEntry[]> {
  return {
    movie: [],
    tv: [],
    anime: [],
    chinese: [],
    top_rated: [],
    documentary: [],
    upcoming: [],
  };
}

function buildFallbackCatalog(fallbackItems?: RankingItem[], maxPerView = 200): VirtualLibraryCatalog {
  const now = Date.now();
  const views = makeEmptyViewsRecord();
  for (const item of fallbackItems || []) {
    const entry: VirtualCatalogEntry = {
      item,
      posterPath: extractTmdbImageRelPath(item.poster),
      backdropPath: '',
    };
    const isAnime = (item.genres || []).some((g) => /动画|动漫|Animation/i.test(g));
    const isDoc = (item.genres || []).some((g) => /纪录|Documentary/i.test(g));
    if (item.media_type === 'movie') {
      views.movie.push(entry);
    } else if (isAnime) {
      views.anime.push(entry);
    } else {
      views.tv.push(entry);
    }
    if (item.region === '华语') views.chinese.push(entry);
    if ((item.vote || 0) >= 8.0) views.top_rated.push(entry);
    if (isDoc) views.documentary.push(entry);
    views.upcoming.push(entry);
    seedDetailCacheFromEntry(entry);
  }
  for (const k of ALL_VIRTUAL_VIEW_KEYS) {
    views[k] = dedupeCatalogEntries(views[k], maxPerView);
  }
  return {
    updatedAt: now,
    expiresAt: now + 30 * 60 * 1000,
    source: 'fallback',
    maxPerView,
    views,
  };
}

function loadCatalogFromDisk(): VirtualLibraryCatalog | null {
  try {
    const fp = getCatalogCachePath();
    if (!fs.existsSync(fp)) return null;
    const raw = JSON.parse(fs.readFileSync(fp, 'utf-8')) as VirtualLibraryCatalog;
    if (!raw || typeof raw !== 'object' || !raw.views) return null;
    const views = makeEmptyViewsRecord();
    for (const key of ALL_VIRTUAL_VIEW_KEYS) {
      views[key] = Array.isArray(raw.views[key]) ? raw.views[key] : [];
      for (const e of views[key]) {
        seedDetailCacheFromEntry(e);
      }
    }
    return { ...raw, views };
  } catch {
    return null;
  }
}

function saveCatalogToDisk(catalog: VirtualLibraryCatalog): void {
  try {
    const dir = getDataDir();
    fs.mkdirSync(dir, { recursive: true });
    const fp = getCatalogCachePath();
    const tmp = `${fp}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(catalog), 'utf-8');
    fs.renameSync(tmp, fp);
  } catch (err) {
    // Non-fatal cache persist failure (in-memory catalog still serves requests), but log disk write/rename errors.
    console.warn('[CloudSub:embyVirtual] Failed to persist virtual library catalog cache to disk:', err);
  }
}

export function getVirtualLibraryCatalogStatus(): {
  cached: boolean;
  source: 'douban' | 'hybrid' | 'tmdb' | 'fallback' | 'none';
  updatedAt: number;
  expiresAt: number;
  counts: Record<VirtualViewKey, number>;
} {
  if (!catalogMemoryCache) {
    catalogMemoryCache = loadCatalogFromDisk();
  }
  const emptyCounts: Record<VirtualViewKey, number> = {
    movie: 0,
    tv: 0,
    anime: 0,
    chinese: 0,
    top_rated: 0,
    documentary: 0,
    upcoming: 0,
  };
  if (!catalogMemoryCache) {
    return {
      cached: false,
      source: 'none',
      updatedAt: 0,
      expiresAt: 0,
      counts: emptyCounts,
    };
  }
  const counts = { ...emptyCounts };
  for (const key of ALL_VIRTUAL_VIEW_KEYS) {
    counts[key] = catalogMemoryCache.views[key]?.length || 0;
  }
  return {
    cached: true,
    source: catalogMemoryCache.source,
    updatedAt: catalogMemoryCache.updatedAt,
    expiresAt: catalogMemoryCache.expiresAt,
    counts,
  };
}

async function fetchDomesticCatalogForView(
  viewKey: VirtualViewKey,
  maxPerView: number
): Promise<VirtualCatalogEntry[]> {
  const pagesToFetch = maxPerView >= 240 ? 4 : maxPerView >= 150 ? 3 : 2;
  const pageSize = 24;
  const category = viewKey as RankingCategoryKey;
  const out: VirtualCatalogEntry[] = [];
  const seen = new Set<string>();

  for (let p = 1; p <= pagesToFetch; p++) {
    const res = await fetchDomesticPaginatedRankings({
      category,
      page: p,
      pageSize,
    });
    if (!res.ok || res.items.length === 0) break;
    for (const item of res.items) {
      const k = `${item.media_type}:${normalizeCompareTitle(item.title)}`;
      if (seen.has(k)) continue;
      seen.add(k);
      const posterRef = resolveEntryPosterRef(item.poster);
      out.push({
        item,
        posterPath: posterRef,
        backdropPath: posterRef,
        genreIds: [],
      });
      if (out.length >= maxPerView) break;
    }
    if (!res.hasMore || out.length >= maxPerView) break;
  }
  return out;
}

function mergeCatalogEntriesByTitle(
  primary: VirtualCatalogEntry[],
  secondary: VirtualCatalogEntry[],
  limit: number
): VirtualCatalogEntry[] {
  const out: VirtualCatalogEntry[] = [];
  const seenId = new Set<string>();
  const seenTitle = new Set<string>();
  for (const e of [...primary, ...secondary]) {
    const idKey = `${e.item.media_type}:${e.item.tmdb_id}`;
    const titleKey = `${e.item.media_type}:${normalizeCompareTitle(e.item.title)}`;
    if (seenId.has(idKey) || (titleKey && seenTitle.has(titleKey))) continue;
    seenId.add(idKey);
    if (titleKey) seenTitle.add(titleKey);
    out.push(e);
    if (out.length >= limit) break;
  }
  return out;
}

export async function refreshVirtualLibraryCatalog(params: {
  base: string;
  apiKey: string;
  sourceMode?: VirtualLibSourceMode;
  fallbackItems?: RankingItem[];
  enabledViews?: VirtualViewKey[];
  maxPerView?: number;
  refreshHours?: number;
}): Promise<VirtualLibraryCatalog> {
  if (catalogRefreshInFlight) return catalogRefreshInFlight;

  const task = (async () => {
    const key = (params.apiKey || '').trim();
    const sourceMode: VirtualLibSourceMode =
      params.sourceMode === 'tmdb' || params.sourceMode === 'hybrid' ? params.sourceMode : 'douban';
    const maxPerView = Math.max(60, Math.min(300, Math.round(params.maxPerView || 200)));
    const refreshHours = Math.max(1, Math.min(72, Math.round(params.refreshHours || DEFAULT_CATALOG_TTL_HOURS)));
    const enabledKeys = normalizeVirtualViewKeys(params.enabledViews);
    const enabledSet = new Set<VirtualViewKey>(enabledKeys);
    const views = makeEmptyViewsRecord();

    // Step 1: Fetch domestic zero-key lists (Douban + Bangumi) when sourceMode is 'douban' or 'hybrid'
    const domesticViews = makeEmptyViewsRecord();
    let domesticTotal = 0;
    if (sourceMode === 'douban' || sourceMode === 'hybrid') {
      await Promise.all(
        enabledKeys.map(async (vKey) => {
          const list = await fetchDomesticCatalogForView(vKey, maxPerView);
          domesticViews[vKey] = list;
          domesticTotal += list.length;
        })
      );
      if (sourceMode === 'douban') {
        for (const vKey of enabledKeys) {
          views[vKey] = domesticViews[vKey];
        }
      }
    }

    // Determine whether we need TMDB fetching:
    // - Always in 'tmdb' or 'hybrid' mode (when key exists)
    // - In 'douban' mode ONLY for views that got 0 items (smooth fallback when Douban rate-limits)
    const tmdbNeededKeys =
      sourceMode === 'tmdb' || sourceMode === 'hybrid'
        ? enabledKeys
        : enabledKeys.filter((k) => views[k].length === 0);
    const tmdbNeededSet = new Set<VirtualViewKey>(tmdbNeededKeys);

    if (!key && domesticTotal === 0) {
      const fb = buildFallbackCatalog(params.fallbackItems, maxPerView);
      catalogMemoryCache = fb;
      return fb;
    }

    const tmdbViews = makeEmptyViewsRecord();
    if (key && tmdbNeededKeys.length > 0) {
    const pagesScale = maxPerView >= 240 ? [1, 2, 3, 4] : maxPerView >= 150 ? [1, 2, 3] : [1, 2];
    const shortPages = maxPerView >= 240 ? [1, 2, 3] : [1, 2];

    const isAnimeEntry = (e: VirtualCatalogEntry) =>
      (e.genreIds || []).includes(16) || (e.item.genres || []).includes('动画');

    // Batch 1: Core movie, tv, anime (always kept warm if enabled)
    let sharedTvPool: VirtualCatalogEntry[] = [];
    if (tmdbNeededSet.has('movie') || tmdbNeededSet.has('tv') || tmdbNeededSet.has('anime')) {
      const [trendMovies, popMovies, nowMovies, topMovies, trendTv, popTv, onAirTv, topTv, animeDisc] =
        await Promise.all([
          tmdbNeededSet.has('movie')
            ? fetchTmdbListPages(params.base, key, '/trending/movie/week', 'movie', pagesScale)
            : Promise.resolve([]),
          tmdbNeededSet.has('movie')
            ? fetchTmdbListPages(params.base, key, '/movie/popular', 'movie', pagesScale)
            : Promise.resolve([]),
          tmdbNeededSet.has('movie')
            ? fetchTmdbListPages(params.base, key, '/movie/now_playing', 'movie', shortPages)
            : Promise.resolve([]),
          tmdbNeededSet.has('movie')
            ? fetchTmdbListPages(params.base, key, '/movie/top_rated', 'movie', shortPages)
            : Promise.resolve([]),
          tmdbNeededSet.has('tv') || tmdbNeededSet.has('anime')
            ? fetchTmdbListPages(params.base, key, '/trending/tv/week', 'tv', pagesScale)
            : Promise.resolve([]),
          tmdbNeededSet.has('tv') || tmdbNeededSet.has('anime')
            ? fetchTmdbListPages(params.base, key, '/tv/popular', 'tv', pagesScale)
            : Promise.resolve([]),
          tmdbNeededSet.has('tv')
            ? fetchTmdbListPages(params.base, key, '/tv/on_the_air', 'tv', shortPages)
            : Promise.resolve([]),
          tmdbNeededSet.has('tv')
            ? fetchTmdbListPages(params.base, key, '/tv/top_rated', 'tv', shortPages)
            : Promise.resolve([]),
          tmdbNeededSet.has('anime')
            ? fetchTmdbListPages(params.base, key, '/discover/tv', 'tv', pagesScale, {
                with_genres: '16',
                sort_by: 'popularity.desc',
              })
            : Promise.resolve([]),
        ]);

      sharedTvPool = [...trendTv, ...popTv, ...onAirTv, ...topTv];

      if (tmdbNeededSet.has('movie')) {
        tmdbViews.movie = dedupeCatalogEntries(
          [...trendMovies, ...nowMovies, ...popMovies, ...topMovies],
          maxPerView
        );
      }
      if (tmdbNeededSet.has('tv')) {
        tmdbViews.tv = dedupeCatalogEntries(
          sharedTvPool.filter((e) => !isAnimeEntry(e)),
          maxPerView
        );
      }
      if (tmdbNeededSet.has('anime')) {
        const animeTop = await fetchTmdbListPages(params.base, key, '/discover/tv', 'tv', shortPages, {
          with_genres: '16',
          sort_by: 'vote_average.desc',
          'vote_count.gte': '80',
        });
        tmdbViews.anime = dedupeCatalogEntries(
          [...sharedTvPool.filter(isAnimeEntry), ...animeDisc, ...animeTop],
          maxPerView
        );
      }
    }

    // Batch 2: Optional extra virtual libraries (fetched only when enabled)
    const extraTasks: Array<Promise<void>> = [];

    if (tmdbNeededSet.has('chinese')) {
      extraTasks.push(
        (async () => {
          const [zhTv, zhMovies] = await Promise.all([
            fetchTmdbListPages(params.base, key, '/discover/tv', 'tv', pagesScale, {
              with_original_language: 'zh',
              sort_by: 'popularity.desc',
            }),
            fetchTmdbListPages(params.base, key, '/discover/movie', 'movie', pagesScale, {
              with_original_language: 'zh',
              sort_by: 'popularity.desc',
            }),
          ]);
          const merged: VirtualCatalogEntry[] = [];
          const maxLen = Math.max(zhTv.length, zhMovies.length);
          for (let i = 0; i < maxLen; i += 1) {
            if (zhTv[i]) merged.push(zhTv[i]);
            if (zhMovies[i]) merged.push(zhMovies[i]);
          }
          tmdbViews.chinese = dedupeCatalogEntries(merged, maxPerView);
        })()
      );
    }

    if (tmdbNeededSet.has('top_rated')) {
      extraTasks.push(
        (async () => {
          const [topM, topT] = await Promise.all([
            fetchTmdbListPages(params.base, key, '/movie/top_rated', 'movie', pagesScale),
            fetchTmdbListPages(params.base, key, '/tv/top_rated', 'tv', pagesScale),
          ]);
          const merged: VirtualCatalogEntry[] = [];
          const maxLen = Math.max(topM.length, topT.length);
          for (let i = 0; i < maxLen; i += 1) {
            if (topM[i]) merged.push(topM[i]);
            if (topT[i]) merged.push(topT[i]);
          }
          tmdbViews.top_rated = dedupeCatalogEntries(merged, maxPerView);
        })()
      );
    }

    if (tmdbNeededSet.has('documentary')) {
      extraTasks.push(
        (async () => {
          const [docM, docT] = await Promise.all([
            fetchTmdbListPages(params.base, key, '/discover/movie', 'movie', pagesScale, {
              with_genres: '99',
              sort_by: 'popularity.desc',
            }),
            fetchTmdbListPages(params.base, key, '/discover/tv', 'tv', pagesScale, {
              with_genres: '99',
              sort_by: 'popularity.desc',
            }),
          ]);
          const merged: VirtualCatalogEntry[] = [];
          const maxLen = Math.max(docM.length, docT.length);
          for (let i = 0; i < maxLen; i += 1) {
            if (docT[i]) merged.push(docT[i]);
            if (docM[i]) merged.push(docM[i]);
          }
          tmdbViews.documentary = dedupeCatalogEntries(merged, maxPerView);
        })()
      );
    }

    if (tmdbNeededSet.has('upcoming')) {
      extraTasks.push(
        (async () => {
          const [upM, onT] = await Promise.all([
            fetchTmdbListPages(params.base, key, '/movie/upcoming', 'movie', pagesScale),
            fetchTmdbListPages(params.base, key, '/tv/on_the_air', 'tv', pagesScale),
          ]);
          const merged: VirtualCatalogEntry[] = [];
          const maxLen = Math.max(upM.length, onT.length);
          for (let i = 0; i < maxLen; i += 1) {
            if (upM[i]) merged.push(upM[i]);
            if (onT[i]) merged.push(onT[i]);
          }
          tmdbViews.upcoming = dedupeCatalogEntries(merged, maxPerView);
        })()
      );
    }

    if (extraTasks.length > 0) {
      await Promise.all(extraTasks);
    }
    }

    // Merge according to sourceMode
    for (const vKey of enabledKeys) {
      if (sourceMode === 'hybrid') {
        views[vKey] = mergeCatalogEntriesByTitle(domesticViews[vKey], tmdbViews[vKey], maxPerView);
      } else if (sourceMode === 'tmdb') {
        views[vKey] = tmdbViews[vKey];
      } else {
        // douban mode: domestic first, TMDB only as fallback if empty
        views[vKey] = views[vKey].length > 0 ? views[vKey] : tmdbViews[vKey];
      }
    }

    const totalFetched = ALL_VIRTUAL_VIEW_KEYS.reduce((acc, k) => acc + views[k].length, 0);
    if (totalFetched === 0) {
      if (catalogMemoryCache) return catalogMemoryCache;
      const fb = buildFallbackCatalog(params.fallbackItems, maxPerView);
      catalogMemoryCache = fb;
      return fb;
    }

    // Preserve previously cached entries for views that weren't enabled in this refresh
    if (catalogMemoryCache) {
      for (const k of ALL_VIRTUAL_VIEW_KEYS) {
        if (!enabledSet.has(k) && views[k].length === 0 && catalogMemoryCache.views[k]?.length) {
          views[k] = catalogMemoryCache.views[k];
        }
      }
    }

    const effectiveSource: VirtualLibraryCatalog['source'] =
      sourceMode === 'tmdb'
        ? 'tmdb'
        : sourceMode === 'hybrid'
          ? domesticTotal > 0 && key
            ? 'hybrid'
            : domesticTotal > 0
              ? 'douban'
              : 'tmdb'
          : domesticTotal > 0
            ? 'douban'
            : 'tmdb';

    const now = Date.now();
    const catalog: VirtualLibraryCatalog = {
      updatedAt: now,
      expiresAt: now + refreshHours * 60 * 60 * 1000,
      source: effectiveSource,
      sourceMode,
      maxPerView,
      views,
    };
    for (const vKey of ALL_VIRTUAL_VIEW_KEYS) {
      for (const e of catalog.views[vKey]) {
        seedDetailCacheFromEntry(e);
      }
    }
    catalogMemoryCache = catalog;
    saveCatalogToDisk(catalog);
    return catalog;
  })().finally(() => {
    catalogRefreshInFlight = null;
  });

  catalogRefreshInFlight = task;
  return task;
}

export async function getVirtualLibraryCatalogCached(params: {
  base: string;
  apiKey: string;
  sourceMode?: VirtualLibSourceMode;
  fallbackItems?: RankingItem[];
  enabledViews?: VirtualViewKey[];
  maxPerView?: number;
  refreshHours?: number;
  forceRefresh?: boolean;
}): Promise<VirtualLibraryCatalog> {
  if (params.forceRefresh) {
    return refreshVirtualLibraryCatalog(params);
  }
  if (!catalogMemoryCache) {
    catalogMemoryCache = loadCatalogFromDisk();
  }
  const desiredMode: VirtualLibSourceMode =
    params.sourceMode === 'tmdb' || params.sourceMode === 'hybrid' ? params.sourceMode : 'douban';
  const enabledKeys = normalizeVirtualViewKeys(params.enabledViews);
  const now = Date.now();
  const modeChanged =
    catalogMemoryCache !== null &&
    catalogMemoryCache.source !== 'fallback' &&
    catalogMemoryCache.sourceMode !== undefined &&
    catalogMemoryCache.sourceMode !== desiredMode;
  const missingEnabledView =
    catalogMemoryCache !== null &&
    enabledKeys.some((k) => (catalogMemoryCache?.views[k]?.length || 0) === 0);

  if (catalogMemoryCache && catalogMemoryCache.expiresAt > now && !missingEnabledView && !modeChanged) {
    // Upgrade fallback cache once either domestic or TMDB source can populate
    if (catalogMemoryCache.source !== 'fallback') {
      return catalogMemoryCache;
    }
  }
  if (missingEnabledView || modeChanged) {
    return refreshVirtualLibraryCatalog(params);
  }
  if (catalogMemoryCache && (catalogMemoryCache.views.movie.length > 0 || catalogMemoryCache.views.tv.length > 0)) {
    void refreshVirtualLibraryCatalog(params).catch(() => {});
    return catalogMemoryCache;
  }
  return refreshVirtualLibraryCatalog(params);
}

const ZH_GENRE_TO_TMDB_ID = new Map<string, number[]>(
  Object.entries(TMDB_GENRE_ZH).reduce<Array<[string, number[]]>>((acc, [idStr, name]) => {
    const key = name.toLowerCase();
    const existing = acc.find(([k]) => k === key);
    if (existing) existing[1].push(Number(idStr));
    else acc.push([key, [Number(idStr)]]);
    return acc;
  }, [])
);

/**
 * Dynamic TMDB `/discover` backfill when browsing a virtual library filtered by Genre or Year
 * and local cached matches are sparse (< 24). Cached for 30 minutes per filter key.
 */
export async function fetchDynamicDiscoverForViewCached(params: {
  view: VirtualViewDef;
  base: string;
  apiKey: string;
  genreFilter: string;
  yearFilter: string;
}): Promise<VirtualCatalogEntry[]> {
  const apiKey = (params.apiKey || '').trim();
  if (!apiKey) return [];
  const genreTokens = params.genreFilter
    .split(/[|,]/)
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  const yearTokens = params.yearFilter
    .split(',')
    .map((s) => s.trim())
    .filter((y) => /^\d{4}$/.test(y));

  if (genreTokens.length === 0 && yearTokens.length === 0) return [];

  const genreIds = new Set<number>();
  for (const tok of genreTokens) {
    const ids = ZH_GENRE_TO_TMDB_ID.get(tok);
    if (ids) ids.forEach((id) => genreIds.add(id));
  }
  if (params.view.key === 'anime') genreIds.add(16);
  if (params.view.key === 'documentary') genreIds.add(99);

  const year = yearTokens[0] || '';
  if (genreIds.size === 0 && !year) return [];

  const cacheKey = `${params.view.key}|g=${Array.from(genreIds).sort().join(',')}|y=${year}`;
  const now = Date.now();
  const hit = discoverCache.get(cacheKey);
  if (hit && hit.expiresAt > now) {
    return hit.entries;
  }

  const extraBase: Record<string, string> = {
    sort_by: params.view.key === 'top_rated' ? 'vote_average.desc' : 'popularity.desc',
  };
  if (params.view.key === 'chinese') extraBase.with_original_language = 'zh';
  if (params.view.key === 'top_rated') extraBase['vote_count.gte'] = '150';
  if (genreIds.size > 0) extraBase.with_genres = Array.from(genreIds).join(',');

  const batches: Array<Promise<VirtualCatalogEntry[]>> = [];
  if (params.view.mediaType === 'movie' || params.view.mediaType === 'mixed') {
    const extraMovie = { ...extraBase };
    if (year) extraMovie.primary_release_year = year;
    batches.push(fetchTmdbListPages(params.base, apiKey, '/discover/movie', 'movie', [1, 2], extraMovie));
  }
  if (params.view.mediaType === 'tv' || params.view.mediaType === 'mixed') {
    const extraTv = { ...extraBase };
    if (year) extraTv.first_air_date_year = year;
    batches.push(fetchTmdbListPages(params.base, apiKey, '/discover/tv', 'tv', [1, 2], extraTv));
  }

  const fetched = dedupeCatalogEntries((await Promise.all(batches)).flat(), 80);
  for (const e of fetched) {
    seedDetailCacheFromEntry(e);
  }
  discoverCache.set(cacheKey, { expiresAt: now + 30 * 60 * 1000, entries: fetched });
  trimMapOldest(discoverCache, 120);
  return fetched;
}

function collectLocalVirtualSearchPool(
  extraItems?: RankingItem[]
): RankingItem[] {
  const pool: RankingItem[] = [];
  const seen = new Set<string>();
  const push = (it: RankingItem) => {
    const key = `${it.media_type}:${it.tmdb_id || normalizeCompareTitle(it.title)}`;
    if (seen.has(key)) return;
    seen.add(key);
    pool.push(it);
  };
  if (extraItems) {
    for (const it of extraItems) push(it);
  }
  if (!catalogMemoryCache) {
    catalogMemoryCache = loadCatalogFromDisk();
  }
  if (catalogMemoryCache) {
    for (const vk of ALL_VIRTUAL_VIEW_KEYS) {
      for (const e of catalogMemoryCache.views[vk] || []) {
        push(e.item);
      }
    }
  }
  return pool;
}

export async function searchTmdbForVirtualCached(params: {
  base: string;
  apiKey: string;
  kw: string;
  kind: 'multi' | 'tv' | 'movie';
  timeoutMs?: number;
  localPool?: RankingItem[];
}): Promise<RankingItem[]> {
  const kw = String(params.kw || '').replace(/^@+/, '').trim();
  if (!hasFuzzyMinimumQuery(kw)) return [];

  const hasTmdb = Boolean(params.apiKey.trim());
  const cacheKey = `u2::${params.kind}::${hasTmdb ? 'all' : 'dom'}::${kw.toLowerCase()}`;
  const now = Date.now();
  const hit = searchCache.get(cacheKey);
  if (hit && hit.expiresAt > now) {
    return hit.items;
  }

  const existing = searchInFlight.get(cacheKey);
  if (existing) return existing;

  const p = (async () => {
    try {
      const timeoutMs = params.timeoutMs ?? 3000;

      // 1. Instant local fuzzy match across cached virtual catalog + fallback rankings (supports pinyin, initials, typos, genres, actors, 1-char CJK)
      const localPool = collectLocalVirtualSearchPool(params.localPool);
      const localScored: Array<{ item: RankingItem; score: number }> = [];
      for (const it of localPool) {
        if (params.kind !== 'multi' && it.media_type !== params.kind) continue;
        const sc = scoreMediaFuzzyMatch(kw, {
          title: it.title,
          originalTitle: it.original_title,
          year: it.year,
          genres: it.genres,
          actors: it.cast,
          overview: it.overview,
        });
        if (sc >= 45) {
          localScored.push({ item: it, score: sc + Math.min(12, (it.vote || 0)) });
        }
      }

      // 2. Concurrent remote sources: Douban Suggest + Bangumi (always, zero-key) + TMDB (when key configured)
      const withTimeout = <T>(prom: Promise<T>, fallback: T): Promise<T> =>
        Promise.race([
          prom.catch(() => fallback),
          new Promise<T>((resolve) => setTimeout(() => resolve(fallback), timeoutMs)),
        ]);

      const domesticPromise = withTimeout(
        searchDomesticExternal({ kw, kind: params.kind }),
        { ok: false, items: [] as RankingItem[], source: 'douban' as const }
      );
      const tmdbPromise = hasTmdb
        ? withTimeout(
            searchTmdb({
              base: params.base,
              apiKey: params.apiKey,
              kw,
              kind: params.kind,
            }),
            { ok: false, items: [] as RankingItem[] }
          )
        : Promise.resolve({ ok: false, items: [] as RankingItem[] });

      const [domesticRes, tmdbRes] = await Promise.all([domesticPromise, tmdbPromise]);

      // 3. Fuse & deduplicate (prefer real TMDB IDs when titles collide, collapse missing-year dupes)
      const fused = new Map<string, { item: RankingItem; score: number }>();

      const ingestCandidate = (it: RankingItem, sourceBonus: number) => {
        if (!it || !it.title) return;
        if (params.kind !== 'multi' && it.media_type !== params.kind) return;
        const normTitle = normalizeCompareTitle(it.title);
        if (!normTitle) return;
        const cleanYear = String(it.year || '').trim();
        let targetKey = `${it.media_type}:${normTitle}:${cleanYear}`;

        const fuzzyScore = scoreMediaFuzzyMatch(kw, {
          title: it.title,
          originalTitle: it.original_title,
          year: cleanYear,
          genres: it.genres,
          actors: it.cast,
          overview: it.overview,
        });
        const totalScore =
          (fuzzyScore > 0 ? fuzzyScore : 42) +
          sourceBonus +
          Math.min(10, Number(it.vote || 0));

        // Collapse duplicates where one source omits year (e.g. Douban/Bangumi suggest) or shares
        // exact normalized title + year (or missing year) with an existing synthetic/real candidate
        if (!fused.has(targetKey)) {
          for (const [k, existing] of fused.entries()) {
            const exTitle = normalizeCompareTitle(existing.item.title);
            if (exTitle !== normTitle) continue;
            const exYear = String(existing.item.year || '').trim();
            const yearsCompatible = !cleanYear || !exYear || cleanYear === exYear;
            const sameType = existing.item.media_type === it.media_type;
            const eitherSynthetic =
              isSyntheticExternalId(existing.item.tmdb_id) || isSyntheticExternalId(it.tmdb_id);
            if ((sameType && yearsCompatible) || (eitherSynthetic && yearsCompatible)) {
              targetKey = k;
              break;
            }
          }
        }

        const prev = fused.get(targetKey);
        if (!prev) {
          fused.set(targetKey, { item: it, score: totalScore });
          return;
        }
        // Prefer real TMDB ID over synthetic Douban/Bangumi ID when titles collide, and merge metadata
        const prevSyn = isSyntheticExternalId(prev.item.tmdb_id);
        const curSyn = isSyntheticExternalId(it.tmdb_id);
        if (prevSyn && !curSyn) {
          fused.set(targetKey, {
            item: {
              ...it,
              year: cleanYear || prev.item.year,
              poster: it.poster || prev.item.poster,
              overview: it.overview || prev.item.overview,
            },
            score: Math.max(prev.score, totalScore) + 4,
          });
        } else if (!prevSyn && curSyn) {
          fused.set(targetKey, {
            item: {
              ...prev.item,
              year: prev.item.year || cleanYear,
              poster: prev.item.poster || it.poster,
              overview: prev.item.overview || it.overview,
            },
            score: Math.max(prev.score, totalScore) + 2,
          });
        } else if (totalScore > prev.score) {
          fused.set(targetKey, {
            item: {
              ...it,
              year: cleanYear || prev.item.year,
              poster: it.poster || prev.item.poster,
              overview: it.overview || prev.item.overview,
            },
            score: totalScore,
          });
        } else if ((!prev.item.year && cleanYear) || (!prev.item.poster && it.poster)) {
          fused.set(targetKey, {
            item: {
              ...prev.item,
              year: prev.item.year || cleanYear,
              poster: prev.item.poster || it.poster,
              overview: prev.item.overview || it.overview,
            },
            score: prev.score,
          });
        }
      };

      // TMDB results get slight metadata completeness bonus; Douban gets strong Chinese fuzzy/suggest bonus
      if (tmdbRes.ok) {
        tmdbRes.items.forEach((it, idx) => ingestCandidate(it, Math.max(2, 16 - idx)));
      }
      if (domesticRes.ok) {
        domesticRes.items.forEach((it, idx) => ingestCandidate(it, Math.max(2, 18 - idx)));
      }
      for (const ls of localScored) {
        ingestCandidate(ls.item, 6);
      }

      const items = Array.from(fused.values())
        .sort((a, b) => b.score - a.score || (b.item.popularity || 0) - (a.item.popularity || 0))
        .map((x) => x.item)
        .slice(0, 16);

      if (items.length > 0) {
        searchCache.set(cacheKey, { expiresAt: Date.now() + 5 * 60 * 1000, items });
        trimMapOldest(searchCache, 300);
        for (const it of items) {
          const dk = `${it.media_type}:${it.tmdb_id}`;
          if (!detailCache.has(dk)) {
            detailCache.set(dk, {
              expiresAt: Date.now() + 5 * 60 * 1000,
              detail: {
                item: it,
                posterPath: resolveEntryPosterRef(it.poster),
                backdropPath: '',
                seasons:
                  it.season_map && it.season_map.length > 0
                    ? it.season_map
                    : it.media_type === 'tv'
                      ? [{ season_number: 1, episode_count: Math.max(1, it.episodes || 12), name: '第 1 季' }]
                      : [],
                fetchedAt: isSyntheticExternalId(it.tmdb_id) ? Date.now() : 0,
              },
            });
            trimMapOldest(detailCache, 800);
          }
        }
      }
      return items;
    } catch {
      return [];
    } finally {
      searchInFlight.delete(cacheKey);
    }
  })();

  searchInFlight.set(cacheKey, p);
  return p;
}

export async function fetchTmdbRichDetailCached(params: {
  base: string;
  apiKey: string;
  mediaType: MediaType;
  tmdbId: number;
}): Promise<VirtualTmdbRichDetail | null> {
  const key = `${params.mediaType}:${params.tmdbId}`;
  const now = Date.now();
  const hit = detailCache.get(key);
  if (hit && hit.expiresAt > now && hit.detail.fetchedAt > 0) {
    return hit.detail;
  }

  // Synthetic Douban / Bangumi item: never call TMDB /{type}/{syntheticId}; resolve from catalog/detail cache
  if (isSyntheticExternalId(params.tmdbId)) {
    if (hit?.detail) return hit.detail;
    if (!catalogMemoryCache) catalogMemoryCache = loadCatalogFromDisk();
    if (catalogMemoryCache) {
      for (const vKey of ALL_VIRTUAL_VIEW_KEYS) {
        const found = (catalogMemoryCache.views[vKey] || []).find(
          (e) => e.item.tmdb_id === params.tmdbId && e.item.media_type === params.mediaType
        );
        if (found) {
          seedDetailCacheFromEntry(found);
          return detailCache.get(key)?.detail || null;
        }
      }
    }
    return null;
  }

  if (!params.apiKey.trim()) {
    return hit?.detail || null;
  }

  try {
    const [detailRes, rawRes] = await Promise.all([
      fetchTmdbDetail({
        base: params.base,
        apiKey: params.apiKey,
        mediaType: params.mediaType,
        tmdbId: params.tmdbId,
      }),
      (async () => {
        const req = buildTmdbApiRequest(params.base, params.apiKey, `/${params.mediaType}/${params.tmdbId}`, {
          append_to_response: 'credits',
        });
        const res = await tmdbFetch(req.url, { headers: req.headers, timeoutMs: 8000 });
        if (!res.ok) return null;
        return (await res.json().catch(() => null)) as Record<string, unknown> | null;
      })(),
    ]);

    const item = detailRes.ok && detailRes.item ? detailRes.item : hit?.detail.item;
    if (!item) return null;

    const posterPath =
      (typeof rawRes?.poster_path === 'string' && rawRes.poster_path) ||
      extractTmdbImageRelPath(item.poster) ||
      hit?.detail.posterPath ||
      '';
    const backdropPath =
      (typeof rawRes?.backdrop_path === 'string' && rawRes.backdrop_path) ||
      hit?.detail.backdropPath ||
      '';

    // Extract top directors + cast with profile photos from TMDB credits (0 extra API calls)
    const people: VirtualTmdbPersonMeta[] = [];
    const seenPersonNames = new Set<string>();
    const rawCredits =
      rawRes?.credits && typeof rawRes.credits === 'object'
        ? (rawRes.credits as {
            cast?: Array<{ id?: number; name?: string; character?: string; profile_path?: string }>;
            crew?: Array<{ id?: number; name?: string; job?: string; profile_path?: string }>;
          })
        : null;
    if (rawCredits) {
      for (const c of (rawCredits.crew || []).filter((x) => x.job === 'Director').slice(0, 2)) {
        const name = String(c.name || '').trim();
        if (!name || seenPersonNames.has(name)) continue;
        seenPersonNames.add(name);
        people.push({
          tmdbPersonId: Number(c.id || 0) || undefined,
          name,
          role: '导演',
          type: 'Director',
          profilePath: typeof c.profile_path === 'string' ? c.profile_path : undefined,
        });
      }
      for (const c of (rawCredits.cast || []).slice(0, 12)) {
        const name = String(c.name || '').trim();
        if (!name || seenPersonNames.has(name)) continue;
        seenPersonNames.add(name);
        people.push({
          tmdbPersonId: Number(c.id || 0) || undefined,
          name,
          role: String(c.character || '').trim() || '演员',
          type: 'Actor',
          profilePath: typeof c.profile_path === 'string' ? c.profile_path : undefined,
        });
      }
    }

    const seasons: TmdbSeasonInfo[] =
      item.season_map && item.season_map.length > 0
        ? item.season_map
        : params.mediaType === 'tv'
          ? [{ season_number: 1, episode_count: Math.max(1, item.episodes || 12), name: '第 1 季' }]
          : [];

    const rich: VirtualTmdbRichDetail = {
      item,
      posterPath,
      backdropPath,
      seasons,
      people: people.length > 0 ? people : hit?.detail.people,
      fetchedAt: now,
    };
    detailCache.set(key, { expiresAt: now + 30 * 60 * 1000, detail: rich });
    trimMapOldest(detailCache, 320);
    return rich;
  } catch {
    return hit?.detail || null;
  }
}

export async function fetchTmdbSeasonEpisodesCached(params: {
  base: string;
  apiKey: string;
  tmdbId: number;
  seasonNumber: number;
  fallbackCount?: number;
}): Promise<VirtualTmdbEpisodeMeta[]> {
  const key = `${params.tmdbId}:S${params.seasonNumber}`;
  const now = Date.now();
  const hit = seasonEpisodesCache.get(key);
  if (hit && hit.expiresAt > now) {
    return hit.episodes;
  }

  const makeFallback = (): VirtualTmdbEpisodeMeta[] => {
    const count = Math.max(1, Math.min(200, params.fallbackCount || 12));
    return Array.from({ length: count }, (_, idx) => ({
      seasonNumber: params.seasonNumber,
      episodeNumber: idx + 1,
      name: `第 ${idx + 1} 集`,
      overview: '',
      airDate: '',
      runtime: 45,
      stillPath: '',
    }));
  };

  if (!params.apiKey.trim() || isSyntheticExternalId(params.tmdbId)) {
    return makeFallback();
  }

  try {
    const req = buildTmdbApiRequest(
      params.base,
      params.apiKey,
      `/tv/${params.tmdbId}/season/${params.seasonNumber}`
    );
    const res = await tmdbFetch(req.url, { headers: req.headers, timeoutMs: 8000 });
    if (!res.ok) return makeFallback();
    const json = (await res.json().catch(() => null)) as {
      episodes?: Array<{
        episode_number?: number;
        name?: string;
        overview?: string;
        air_date?: string;
        runtime?: number;
        still_path?: string;
      }>;
    } | null;

    const eps: VirtualTmdbEpisodeMeta[] = (json?.episodes || [])
      .filter((e) => Number(e.episode_number || 0) > 0)
      .map((e) => ({
        seasonNumber: params.seasonNumber,
        episodeNumber: Number(e.episode_number),
        name: String(e.name || '').trim() || `第 ${e.episode_number} 集`,
        overview: String(e.overview || '').trim(),
        airDate: String(e.air_date || '').trim(),
        runtime: Number(e.runtime || 45),
        stillPath: String(e.still_path || '').trim(),
      }));

    const finalEps = eps.length > 0 ? eps : makeFallback();
    seasonEpisodesCache.set(key, { expiresAt: now + 30 * 60 * 1000, episodes: finalEps });
    trimMapOldest(seasonEpisodesCache, 250);
    return finalEps;
  } catch {
    return makeFallback();
  }
}

// ============================================================================
// Emby Virtual Library View DTO Builders & Filtering
// ============================================================================
export function buildVirtualViewFolderDto(
  view: VirtualViewDef,
  serverId: string,
  childCount = 200
): Record<string, unknown> {
  const dto: Record<string, unknown> = {
    Name: view.name,
    ServerId: serverId || undefined,
    Id: view.id,
    Type: 'CollectionFolder',
    IsFolder: true,
    ChildCount: childCount,
    ImageTags: { Primary: 'v1' },
    BackdropImageTags: ['v1'],
    LocationType: 'Virtual',
    PlayAccess: 'Full',
    CanDelete: false,
    CanDownload: false,
    SupportsSync: false,
    UserData: {
      PlaybackPositionTicks: 0,
      PlayCount: 0,
      IsFavorite: false,
      Played: false,
    },
  };
  if (view.collectionType !== 'mixed') {
    dto.CollectionType = view.collectionType;
  }
  return dto;
}

export function buildVirtualViewDtos(
  serverId: string,
  counts?: Partial<Record<VirtualViewKey, number>>,
  enabledKeys?: VirtualViewKey[]
): Array<Record<string, unknown>> {
  const keys = normalizeVirtualViewKeys(enabledKeys);
  const enabledSet = new Set<VirtualViewKey>(keys);
  return VIRTUAL_VIEWS.filter((v) => enabledSet.has(v.key)).map((v) =>
    buildVirtualViewFolderDto(v, serverId, counts?.[v.key] ?? 200)
  );
}

export function filterAndSortVirtualViewEntries(
  entries: VirtualCatalogEntry[],
  searchParams: URLSearchParams
): { total: number; items: VirtualCatalogEntry[] } {
  let list = [...entries];

  const genreFilter = (searchParams.get('Genres') || '').trim();
  if (genreFilter) {
    const wanted = genreFilter
      .split(/[|,]/)
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean);
    if (wanted.length > 0) {
      list = list.filter((e) =>
        (e.item.genres || []).some((g) => wanted.includes(g.toLowerCase()))
      );
    }
  }

  const yearsFilter = (searchParams.get('Years') || '').trim();
  if (yearsFilter) {
    const years = new Set(yearsFilter.split(',').map((s) => s.trim()));
    list = list.filter((e) => e.item.year && years.has(e.item.year));
  }

  const searchTerm = (searchParams.get('SearchTerm') || '').trim().toLowerCase();
  if (searchTerm) {
    list = list.filter(
      (e) =>
        e.item.title.toLowerCase().includes(searchTerm) ||
        (e.item.original_title || '').toLowerCase().includes(searchTerm)
    );
  }

  const sortBy = (searchParams.get('SortBy') || '').toLowerCase();
  const sortOrder = (searchParams.get('SortOrder') || 'Descending').toLowerCase();
  const asc = sortOrder === 'ascending';

  if (sortBy.includes('communityrating')) {
    list.sort((a, b) => (asc ? a.item.vote - b.item.vote : b.item.vote - a.item.vote));
  } else if (sortBy.includes('premieredate') || sortBy.includes('productionyear')) {
    list.sort((a, b) => {
      const ya = Number(a.item.year) || 0;
      const yb = Number(b.item.year) || 0;
      return asc ? ya - yb : yb - ya;
    });
  } else if (sortBy.includes('sortname') || sortBy.includes('name')) {
    list.sort((a, b) =>
      asc ? a.item.title.localeCompare(b.item.title, 'zh-CN') : b.item.title.localeCompare(a.item.title, 'zh-CN')
    );
  } else if (sortBy.includes('random')) {
    for (let i = list.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [list[i], list[j]] = [list[j], list[i]];
    }
  }

  const total = list.length;
  const startIndex = Math.max(0, Number(searchParams.get('StartIndex') || 0) || 0);
  const limitParam = Number(searchParams.get('Limit') || 0);
  const sliced =
    limitParam > 0 ? list.slice(startIndex, startIndex + Math.min(200, limitParam)) : list.slice(startIndex);
  return { total, items: sliced };
}

export function buildVirtualViewGenreDtos(
  entries: VirtualCatalogEntry[],
  serverId: string
): Array<Record<string, unknown>> {
  const counts = new Map<string, number>();
  for (const e of entries) {
    for (const g of e.item.genres || []) {
      counts.set(g, (counts.get(g) || 0) + 1);
    }
  }
  return Array.from(counts.entries())
    .sort((a, b) => b[1] - a[1])
    .map(([name, count], idx) => ({
      Name: name,
      Id: `cs_genre_${idx + 1}_${encodeURIComponent(name)}`,
      ServerId: serverId || undefined,
      Type: 'Genre',
      ChildCount: count,
    }));
}

// ============================================================================
// Emby DTO Builders (Native Schema Compatibility)
// ============================================================================
function normalizeMatchKey(raw: string): string {
  return String(raw || '')
    .toLowerCase()
    .replace(/^\[(点播|试看|已订阅|cloudsub)\]\s*/i, '')
    .replace(/[\s._\-:：·,，!！?？'"“”‘’()（）\[\]【】]/g, '');
}

export function filterNewVirtualCandidates(params: {
  tmdbItems: RankingItem[];
  existingEmbyItems: Array<Record<string, unknown>>;
  allowedTypes?: Set<'movie' | 'tv'>;
  limit?: number;
}): RankingItem[] {
  const existingTmdbIds = new Set<string>();
  const existingTitleKeys = new Set<string>();

  for (const raw of params.existingEmbyItems) {
    const providerIds = raw?.ProviderIds as Record<string, unknown> | undefined;
    const tmdb = String(providerIds?.Tmdb || providerIds?.tmdb || '').trim();
    if (tmdb) existingTmdbIds.add(tmdb);
    const name = normalizeMatchKey(String(raw?.Name || ''));
    const yr = String(raw?.ProductionYear || '').trim();
    if (name) {
      existingTitleKeys.add(`${name}|${yr}`);
      existingTitleKeys.add(name);
    }
  }

  const out: RankingItem[] = [];
  const seen = new Set<string>();
  const max = params.limit ?? 8;

  for (const item of params.tmdbItems) {
    if (params.allowedTypes && !params.allowedTypes.has(item.media_type)) continue;
    const key = `${item.media_type}:${item.tmdb_id}`;
    if (seen.has(key)) continue;
    seen.add(key);

    if (existingTmdbIds.has(String(item.tmdb_id))) continue;
    const nk = normalizeMatchKey(item.title);
    if (nk && (existingTitleKeys.has(`${nk}|${item.year}`) || existingTitleKeys.has(nk))) {
      continue;
    }

    out.push(item);
    if (out.length >= max) break;
  }
  return out;
}

export function buildVirtualItemOverview(
  baseOverview: string,
  alreadySubscribed: boolean,
  opts?: {
    watchPromoteMin?: number;
    noSourceAutoSub?: boolean;
    subSource?: SubSource;
    protectManualUnfav?: boolean;
  }
): string {
  const min = opts?.watchPromoteMin ?? 5;
  const noSourceHint =
    opts?.noSourceAutoSub === false
      ? '若暂无资源，点击「❤️ 收藏」即可加入追更订阅。'
      : '若暂无资源，点击播放或「❤️ 收藏」可自动加入追更订阅。';
  const isManualProtected =
    alreadySubscribed &&
    opts?.protectManualUnfav !== false &&
    (!opts?.subSource || opts.subSource === 'manual' || opts.subSource === 'instant');
  const banner = alreadySubscribed
    ? isManualProtected
      ? '【CloudSub 面板直接订阅 · 防误删保护】点击「播放」将实时检索网盘并 302 原画播放；该订阅由 CloudSub 面板创建，在 Emby 内取消「❤️ 收藏」不会误删订阅。'
      : '【CloudSub Emby 订阅】点击「播放」将实时检索网盘并 302 原画播放；再次点击取消「❤️ 收藏」可退订。'
    : `【CloudSub 虚拟点播 · 先试看后订阅】点击「播放」先临时试看${min > 0 ? `，观看满 ${min} 分钟自动转正并订阅` : ''}；也可点「❤️ 收藏」立即订阅。${noSourceHint}`;
  return baseOverview ? `${banner}\n\n${baseOverview}` : banner;
}

export function buildEmbySearchHintDto(
  item: RankingItem,
  serverId: string,
  alreadySubscribed: boolean
): Record<string, unknown> {
  const id = item.media_type === 'movie' ? buildVirtualMovieId(item.tmdb_id) : buildVirtualTvId(item.tmdb_id);
  const badge = alreadySubscribed ? '[已订阅]' : '[点播]';
  const yearNum = Number(item.year) || undefined;
  const runtimeTicks = (item.runtime || (item.media_type === 'movie' ? 110 : 45)) * 60 * 10_000_000;
  return {
    ItemId: id,
    Id: id,
    Name: `${badge} ${item.title}`,
    Type: item.media_type === 'movie' ? 'Movie' : 'Series',
    MediaType: item.media_type === 'movie' ? 'Video' : undefined,
    IsFolder: item.media_type === 'tv',
    ProductionYear: yearNum,
    RunTimeTicks: runtimeTicks,
    PrimaryImageTag: item.poster ? 'v1' : undefined,
    BackdropImageTag: item.poster ? 'v1' : undefined,
    BackdropImageItemId: item.poster ? id : undefined,
    ServerId: serverId || undefined,
    ProviderIds: { Tmdb: String(item.tmdb_id) },
  };
}

export function buildEmbyBaseItemDto(params: {
  item: RankingItem;
  serverId: string;
  alreadySubscribed: boolean;
  subSource?: SubSource;
  protectManualUnfav?: boolean;
  posterPath?: string;
  backdropPath?: string;
  parentId?: string;
  hideBadge?: boolean;
  includeMediaSources?: boolean;
  watchPromoteMin?: number;
  noSourceAutoSub?: boolean;
}): Record<string, unknown> {
  const { item, serverId, alreadySubscribed } = params;
  const isMovie = item.media_type === 'movie';
  const id = isMovie ? buildVirtualMovieId(item.tmdb_id) : buildVirtualTvId(item.tmdb_id);
  const badge = alreadySubscribed ? '[已订阅]' : '[点播]';
  const displayName = params.hideBadge
    ? alreadySubscribed
      ? `[已订阅] ${item.title}`
      : item.title
    : `${badge} ${item.title}`;
  const yearNum = Number(item.year) || undefined;
  const runtimeMin = item.runtime || (isMovie ? 110 : 45);
  const runtimeTicks = runtimeMin * 60 * 10_000_000;
  const hasPoster = Boolean(params.posterPath || item.poster);
  const hasBackdrop = Boolean(params.backdropPath || hasPoster);

  const dto: Record<string, unknown> = {
    Name: displayName,
    OriginalTitle: item.original_title || item.title,
    ServerId: serverId || undefined,
    Id: id,
    ParentId: params.parentId || undefined,
    Type: isMovie ? 'Movie' : 'Series',
    IsFolder: !isMovie,
    MediaType: isMovie ? 'Video' : undefined,
    ProductionYear: yearNum,
    PremiereDate: item.year ? `${item.year}-01-01T00:00:00.0000000Z` : undefined,
    CommunityRating: item.vote ? Number(item.vote.toFixed(1)) : undefined,
    Overview: buildVirtualItemOverview(item.overview || '', alreadySubscribed, {
      watchPromoteMin: params.watchPromoteMin,
      noSourceAutoSub: params.noSourceAutoSub,
      subSource: params.subSource,
      protectManualUnfav: params.protectManualUnfav,
    }),
    Genres: item.genres || [],
    RunTimeTicks: runtimeTicks,
    ProviderIds: { Tmdb: String(item.tmdb_id) },
    ImageTags: hasPoster ? { Primary: 'v1' } : {},
    BackdropImageTags: hasBackdrop ? ['v1'] : [],
    LocationType: 'FileSystem',
    PlayAccess: 'Full',
    CanDelete: false,
    CanDownload: false,
    SupportsSync: false,
    UserData: {
      PlaybackPositionTicks: 0,
      PlayCount: 0,
      IsFavorite: alreadySubscribed,
      Played: false,
    },
  };

  if (isMovie && params.includeMediaSources) {
    dto.MediaSources = [buildVirtualMediaSource(id, item.title, runtimeTicks)];
    dto.Container = 'mp4';
  }
  if (!isMovie) {
    dto.ChildCount = Math.max(1, item.seasons || item.season_map?.length || 1);
    dto.RecursiveItemCount = Math.max(1, item.episodes || 12);
    dto.Status = item.tmdb_status === 'Ended' || item.tmdb_status === 'Canceled' ? 'Ended' : 'Continuing';
  }

  return dto;
}

export function buildEmbySeasonDtos(params: {
  detail: VirtualTmdbRichDetail;
  serverId: string;
}): Array<Record<string, unknown>> {
  const { detail, serverId } = params;
  const seriesId = buildVirtualTvId(detail.item.tmdb_id);
  const regularSeasons = detail.seasons.filter((s) => s.season_number > 0);
  const effectiveSeasons =
    regularSeasons.length > 0
      ? regularSeasons
      : detail.seasons.length > 0
        ? detail.seasons
        : [{ season_number: 1, episode_count: Math.max(1, detail.item.episodes || 12), name: '第 1 季' }];

  const hasPoster = Boolean(detail.posterPath || detail.item.poster);

  return effectiveSeasons.map((s) => ({
    Name: s.name || `第 ${s.season_number} 季`,
    ServerId: serverId || undefined,
    Id: buildVirtualSeasonId(detail.item.tmdb_id, s.season_number),
    Type: 'Season',
    IsFolder: true,
    IndexNumber: s.season_number,
    SeriesName: detail.item.title,
    SeriesId: seriesId,
    ParentId: seriesId,
    ProductionYear: s.air_date ? Number(s.air_date.slice(0, 4)) || undefined : Number(detail.item.year) || undefined,
    ChildCount: Math.max(1, s.episode_count || 1),
    ImageTags: hasPoster ? { Primary: 'v1' } : {},
    SeriesPrimaryImageTag: hasPoster ? 'v1' : undefined,
    LocationType: 'FileSystem',
    PlayAccess: 'Full',
    CanDelete: false,
    UserData: {
      PlaybackPositionTicks: 0,
      PlayCount: 0,
      IsFavorite: false,
      Played: false,
    },
  }));
}

export function buildEmbyEpisodeDto(params: {
  detail: VirtualTmdbRichDetail;
  ep: VirtualTmdbEpisodeMeta;
  serverId: string;
  alreadySubscribed: boolean;
  subSource?: SubSource;
  protectManualUnfav?: boolean;
  includeMediaSources?: boolean;
  watchPromoteMin?: number;
  noSourceAutoSub?: boolean;
}): Record<string, unknown> {
  const { detail, ep, serverId, alreadySubscribed } = params;
  const seriesId = buildVirtualTvId(detail.item.tmdb_id);
  const seasonId = buildVirtualSeasonId(detail.item.tmdb_id, ep.seasonNumber);
  const epId = buildVirtualEpisodeId(detail.item.tmdb_id, ep.seasonNumber, ep.episodeNumber);
  const runtimeTicks = Math.max(5, ep.runtime || 45) * 60 * 10_000_000;
  const hasImg = Boolean(ep.stillPath || detail.posterPath || detail.item.poster);

  const dto: Record<string, unknown> = {
    Name: ep.name || `第 ${ep.episodeNumber} 集`,
    ServerId: serverId || undefined,
    Id: epId,
    Type: 'Episode',
    MediaType: 'Video',
    IsFolder: false,
    IndexNumber: ep.episodeNumber,
    ParentIndexNumber: ep.seasonNumber,
    SeasonId: seasonId,
    SeasonName: `第 ${ep.seasonNumber} 季`,
    SeriesId: seriesId,
    SeriesName: detail.item.title,
    ParentId: seasonId,
    Overview: buildVirtualItemOverview(ep.overview || detail.item.overview || '', alreadySubscribed, {
      watchPromoteMin: params.watchPromoteMin,
      noSourceAutoSub: params.noSourceAutoSub,
      subSource: params.subSource,
      protectManualUnfav: params.protectManualUnfav,
    }),
    PremiereDate: ep.airDate ? `${ep.airDate}T00:00:00.0000000Z` : undefined,
    RunTimeTicks: runtimeTicks,
    ImageTags: hasImg ? { Primary: 'v1' } : {},
    SeriesPrimaryImageTag: detail.posterPath || detail.item.poster ? 'v1' : undefined,
    LocationType: 'FileSystem',
    PlayAccess: 'Full',
    CanDelete: false,
    CanDownload: false,
    Container: 'mp4',
    UserData: {
      PlaybackPositionTicks: 0,
      PlayCount: 0,
      IsFavorite: alreadySubscribed,
      Played: false,
    },
  };

  if (params.includeMediaSources) {
    dto.MediaSources = [buildVirtualMediaSource(epId, `${detail.item.title} S${ep.seasonNumber}E${ep.episodeNumber}`, runtimeTicks)];
  }
  return dto;
}

export function buildVirtualMediaSource(
  virtualId: string,
  title: string,
  runtimeTicks: number,
  apiKey?: string
): Record<string, unknown> {
  const qs = new URLSearchParams({
    Static: 'true',
    MediaSourceId: virtualId,
  });
  if (apiKey) qs.set('api_key', apiKey);
  // IMPORTANT: Omit leading `/emby` in DirectStreamUrl because Emby Web's
  // apiclient.getUrl() prepends `/emby` automatically. Our proxy route also
  // accepts `/Videos/...`, `/emby/Videos/...`, and `/emby/emby/Videos/...`.
  const directUrl = `/Videos/${encodeURIComponent(virtualId)}/stream.mp4?${qs.toString()}`;

  return {
    Protocol: 'File',
    Id: virtualId,
    Path: `/virtual/${virtualId}.mp4`,
    Type: 'Default',
    Container: 'mp4',
    Name: `${title} [CloudSub 302 点播]`,
    IsRemote: false,
    RunTimeTicks: runtimeTicks,
    SupportsTranscoding: false,
    SupportsDirectStream: true,
    SupportsDirectPlay: true,
    IsInfiniteStream: false,
    RequiresOpening: false,
    RequiresClosing: false,
    RequiresLooping: false,
    SupportsProbing: false,
    DirectStreamUrl: directUrl,
    Bitrate: 8_000_000,
    MediaStreams: [
      {
        Codec: 'h264',
        Type: 'Video',
        Index: 0,
        Width: 1280,
        Height: 720,
        AspectRatio: '16:9',
        IsDefault: true,
        DisplayTitle: '720p/4K H264 (CloudSub 点播)',
      },
      {
        Codec: 'aac',
        Type: 'Audio',
        Index: 1,
        Channels: 2,
        SampleRate: 48000,
        IsDefault: true,
        DisplayTitle: 'AAC Stereo',
      },
    ],
  };
}

export function buildEmbyPlaybackInfoResponse(params: {
  virtualId: string;
  title: string;
  runtimeMin?: number;
  apiKey?: string;
}): Record<string, unknown> {
  const runtimeTicks = Math.max(5, params.runtimeMin || 90) * 60 * 10_000_000;
  return {
    MediaSources: [buildVirtualMediaSource(params.virtualId, params.title, runtimeTicks, params.apiKey)],
    PlaySessionId: `cs_play_${Date.now().toString(36)}`,
  };
}

// ============================================================================
// TMDB Image Proxy (SSRF-safe, strict image.tmdb.org allowlist + memory cache)
// ============================================================================
async function proxyTmdbImageRelPath(
  imgRel: string,
  sizePreset: 'w342' | 'w500' | 'w780' | 'w1280',
  res: ServerResponse,
  opts?: { deliveryMode?: PosterDeliveryMode; req?: IncomingMessage }
): Promise<void> {
  const raw = String(imgRel || '').trim();
  if (!raw) {
    res.statusCode = 404;
    res.end();
    return;
  }

  const isExternalFullUrl = /^https?:\/\//i.test(raw);
  let targetUrl = '';
  if (isExternalFullUrl) {
    const check = isAllowedExternalPosterUrl(raw);
    if (!check.allowed || !check.parsed) {
      res.statusCode = 403;
      res.end();
      return;
    }
    targetUrl = check.parsed.toString();
  } else {
    if (!/^\/[A-Za-z0-9_.-]+\.(?:jpg|jpeg|png|webp)$/i.test(raw)) {
      res.statusCode = 404;
      res.end();
      return;
    }
    targetUrl = buildTmdbImageUrl(sizePreset, raw);
  }
  if (!targetUrl) {
    res.statusCode = 404;
    res.end();
    return;
  }

  const preset: 'thumb' | 'poster' | 'backdrop' =
    sizePreset === 'w1280' ? 'backdrop' : sizePreset === 'w780' ? 'poster' : 'thumb';

  await serveOptimizedPosterResponse({
    rawUrl: targetUrl,
    preset,
    deliveryMode: opts?.deliveryMode || 'smart_302',
    allow302: true,
    req: opts?.req,
    res,
  });
}

export async function serveVirtualTmdbImage(params: {
  parsed: ParsedVirtualItemId;
  imageType: string;
  tmdbBase: string;
  tmdbApiKey: string;
  deliveryMode?: PosterDeliveryMode;
  req?: IncomingMessage;
  res: ServerResponse;
}): Promise<void> {
  const { parsed, imageType, tmdbBase, tmdbApiKey, res, req, deliveryMode } = params;
  const detail = await fetchTmdbRichDetailCached({
    base: tmdbBase,
    apiKey: tmdbApiKey,
    mediaType: parsed.mediaType,
    tmdbId: parsed.tmdbId,
  });

  let imgRel = '';
  const lowerType = imageType.toLowerCase();
  if (parsed.kind === 'episode' && parsed.season !== undefined && parsed.episode !== undefined) {
    const eps = await fetchTmdbSeasonEpisodesCached({
      base: tmdbBase,
      apiKey: tmdbApiKey,
      tmdbId: parsed.tmdbId,
      seasonNumber: parsed.season,
    });
    const ep = eps.find((e) => e.episodeNumber === parsed.episode);
    if (ep?.stillPath) imgRel = ep.stillPath;
  }

  if (!imgRel) {
    if (lowerType === 'backdrop' || lowerType === 'thumb') {
      imgRel = detail?.backdropPath || detail?.posterPath || '';
    } else {
      imgRel = detail?.posterPath || detail?.backdropPath || '';
    }
  }

  const sizePreset = lowerType === 'backdrop' ? 'w1280' : 'w342';
  await proxyTmdbImageRelPath(imgRel, sizePreset, res, { deliveryMode, req });
}

export async function serveVirtualViewImage(params: {
  view: VirtualViewDef;
  imageType: string;
  catalog: VirtualLibraryCatalog;
  deliveryMode?: PosterDeliveryMode;
  req?: IncomingMessage;
  res: ServerResponse;
}): Promise<void> {
  const entries = params.catalog.views[params.view.key] || [];
  const leadWithBackdrop = entries.find((e) => e.backdropPath) || entries.find((e) => e.posterPath);
  const imgRel = leadWithBackdrop?.backdropPath || leadWithBackdrop?.posterPath || '';
  if (!imgRel) {
    const paletteMap: Record<VirtualViewKey, [string, string, string]> = {
      movie: ['#0f172a', '#1e3a8a', '#38bdf8'],
      tv: ['#0f172a', '#065f46', '#34d399'],
      anime: ['#0f172a', '#581c87', '#c084fc'],
      chinese: ['#1e1b4b', '#991b1b', '#fca5a5'],
      top_rated: ['#1c1917', '#854d0e', '#fde047'],
      documentary: ['#0f172a', '#155e75', '#67e8f9'],
      upcoming: ['#0f172a', '#3730a3', '#a5b4fc'],
    };
    const palette = paletteMap[params.view.key] || paletteMap.movie;
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="800" height="450" viewBox="0 0 800 450"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0%" stop-color="${palette[0]}"/><stop offset="100%" stop-color="${palette[1]}"/></linearGradient></defs><rect width="800" height="450" fill="url(#g)"/><text x="50%" y="46%" dominant-baseline="middle" text-anchor="middle" fill="#ffffff" font-family="sans-serif" font-size="44" font-weight="700">${params.view.name}</text><text x="50%" y="60%" dominant-baseline="middle" text-anchor="middle" fill="${palette[2]}" font-family="sans-serif" font-size="22">CloudSub 虚拟片库</text></svg>`;
    const buf = Buffer.from(svg, 'utf-8');
    params.res.statusCode = 200;
    params.res.setHeader('Content-Type', 'image/svg+xml; charset=utf-8');
    params.res.setHeader('Content-Length', String(buf.length));
    params.res.setHeader('Cache-Control', 'public, max-age=3600');
    params.res.end(buf);
    return;
  }
  const sizePreset = params.imageType.toLowerCase() === 'backdrop' ? 'w1280' : 'w780';
  await proxyTmdbImageRelPath(imgRel, sizePreset, params.res, {
    deliveryMode: params.deliveryMode,
    req: params.req,
  });
}

// ============================================================================
// Playable Status Notice MP4 Loader / Fallback Generator & Range Streamer
// ============================================================================
export type NoticeVideoKind = 'subscribed' | 'no_source' | 'processing' | 'error';

const CANDIDATE_CJK_FONTS = [
  '/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc',
  '/usr/share/fonts/noto-cjk/NotoSansCJK-Regular.ttc',
  '/usr/share/fonts/truetype/wqy/wqy-zenhei.ttc',
  '/usr/share/fonts/truetype/wqy/wqy-microhei.ttc',
  '/usr/share/fonts/opentype/unifont/unifont.otf',
  '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf',
  '/System/Library/Fonts/PingFang.ttc',
];

function findAvailableFont(): { path: string; supportsCjk: boolean } | null {
  for (const fp of CANDIDATE_CJK_FONTS) {
    try {
      if (fs.existsSync(fp)) {
        const supportsCjk = !fp.toLowerCase().includes('dejavu');
        return { path: fp, supportsCjk };
      }
    } catch {
      // Safe to ignore: probing OS-specific candidate font paths; skip unreadable paths and try the next candidate.
    }
  }
  return null;
}

function escapeDrawtext(text: string): string {
  return String(text || '')
    .replace(/\\/g, '\\\\')
    .replace(/:/g, '\\:')
    .replace(/'/g, "\\'")
    .replace(/%/g, '\\%');
}

function loadBundledNoticeMp4(kind: NoticeVideoKind): Buffer | null {
  const candidates = [
    path.resolve(MODULE_DIR, 'assets', 'notice', `notice_${kind}.mp4`),
    path.resolve(process.cwd(), 'src', 'server', 'assets', 'notice', `notice_${kind}.mp4`),
  ];
  for (const fp of candidates) {
    try {
      if (fs.existsSync(fp)) {
        const stat = fs.statSync(fp);
        if (stat.size > 4096) {
          return fs.readFileSync(fp);
        }
      }
    } catch {
      // Safe to ignore: probing candidate bundled asset paths; try the next candidate or fall back to runtime generation.
    }
  }
  return null;
}

export async function ensureNoticeMp4Buffer(kind: NoticeVideoKind): Promise<Buffer | null> {
  const mem = noticeVideoCache.get(kind);
  if (mem && mem.length > 0) return mem;

  // 1. Prefer pre-rendered bundled H.264/AAC MP4 (zero ffmpeg dependency in Docker!)
  const bundled = loadBundledNoticeMp4(kind);
  if (bundled) {
    noticeVideoCache.set(kind, bundled);
    return bundled;
  }

  // 2. Fallback: cached runtime-generated MP4 in data dir
  const cacheDir = path.join(getDataDir(), 'notice-videos');
  const outFile = path.join(cacheDir, `cloudsub_notice_${kind}_v2.mp4`);
  try {
    if (fs.existsSync(outFile)) {
      const stat = fs.statSync(outFile);
      if (stat.size > 1024) {
        const buf = fs.readFileSync(outFile);
        noticeVideoCache.set(kind, buf);
        return buf;
      }
    }
  } catch {
    // Safe to ignore: cached notice MP4 is optional/unreadable and will be regenerated below.
  }

  // 3. Last resort: generate with ffmpeg (no -tune stillimage, standard 1s GOP for Safari/Emby/Infuse)
  try {
    fs.mkdirSync(cacheDir, { recursive: true });
    const font = findAvailableFont();
    const copy =
      kind === 'subscribed'
        ? {
            zhTitle: '暂无可用网盘资源 · 已为您自动加入追更订阅',
            zhSub: 'CloudSub 将持续自动检索并在有资源后即时入库，请稍后关注片库或企微通知',
            enTitle: 'No Cloud Source Yet - Auto-Subscribed in CloudSub',
            enSub: 'CloudSub will automatically archive this title as soon as a source appears',
            accent: '#38bdf8',
          }
        : kind === 'no_source'
          ? {
              zhTitle: '暂未检索到可用网盘资源',
              zhSub: '点击影片页的「❤️ 收藏」按钮可立即加入 CloudSub 追更订阅',
              enTitle: 'No Cloud Source Found Yet',
              enSub: 'Click Favorite (Heart) on this item to subscribe in CloudSub',
              accent: '#fbbf24',
            }
          : kind === 'processing'
            ? {
                zhTitle: '已匹配网盘资源 · 正在后台高速转存中',
                zhSub: '请等待约 15 秒后再次点击播放，完成后将直接 302 原画试看',
                enTitle: 'Cloud Source Found - Transferring in Background',
                enSub: 'Please click Play again in ~15 seconds for direct 302 playback',
                accent: '#34d399',
              }
            : {
                zhTitle: 'CloudSub 点播暂不可用',
                zhSub: '请前往 CloudSub 后台检查 115 登录状态与 PanSou 搜索配置',
                enTitle: 'CloudSub Instant Play Unavailable',
                enSub: 'Please verify 115 Cookie and PanSou settings in CloudSub dashboard',
                accent: '#f87171',
              };

    const vfParts: string[] = [];
    if (font) {
      const titleLine = escapeDrawtext(font.supportsCjk ? copy.zhTitle : copy.enTitle);
      const subLine = escapeDrawtext(font.supportsCjk ? copy.zhSub : copy.enSub);
      const brandLine = escapeDrawtext('CloudSub · Emby 302');
      const fpEsc = escapeDrawtext(font.path);
      vfParts.push(
        `drawtext=fontfile='${fpEsc}':text='${brandLine}':fontcolor=${copy.accent}:fontsize=24:x=(w-text_w)/2:y=(h/2)-92`,
        `drawtext=fontfile='${fpEsc}':text='${titleLine}':fontcolor=white:fontsize=36:x=(w-text_w)/2:y=(h/2)-24`,
        `drawtext=fontfile='${fpEsc}':text='${subLine}':fontcolor=#cbd5e1:fontsize=22:x=(w-text_w)/2:y=(h/2)+42`
      );
    }

    const args = [
      '-y',
      '-f',
      'lavfi',
      '-i',
      'color=c=#0f172a:s=1280x720:r=24:d=8',
      '-f',
      'lavfi',
      '-i',
      'anullsrc=channel_layout=stereo:sample_rate=48000',
      '-t',
      '8',
    ];
    if (vfParts.length > 0) {
      args.push('-vf', vfParts.join(','));
    }
    args.push(
      '-c:v',
      'libx264',
      '-preset',
      'fast',
      '-g',
      '24',
      '-pix_fmt',
      'yuv420p',
      '-profile:v',
      'baseline',
      '-level',
      '3.1',
      '-c:a',
      'aac',
      '-b:a',
      '128k',
      '-movflags',
      '+faststart',
      outFile
    );

    await execFileAsync('ffmpeg', args, { timeout: 20_000 });
    if (fs.existsSync(outFile)) {
      const buf = fs.readFileSync(outFile);
      if (buf.length > 1024) {
        noticeVideoCache.set(kind, buf);
        return buf;
      }
    }
  } catch (err) {
    // Non-fatal fallback to plain-text notice, but log ffmpeg/filesystem failure when generating notice MP4.
    console.warn(`[CloudSub:embyVirtual] Failed to generate notice MP4 via ffmpeg (kind=${kind}):`, err);
  }
  return null;
}

export async function serveNoticeMp4Video(
  req: IncomingMessage,
  res: ServerResponse,
  kind: NoticeVideoKind,
  fallbackText: string
): Promise<void> {
  const buf = await ensureNoticeMp4Buffer(kind);
  if (!buf) {
    res.statusCode = 200;
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.end(fallbackText);
    return;
  }

  const total = buf.length;
  res.setHeader('Content-Type', 'video/mp4');
  res.setHeader('Accept-Ranges', 'bytes');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS');
  res.setHeader(
    'Access-Control-Allow-Headers',
    'Range, Authorization, X-Emby-Authorization, X-Emby-Token, Content-Type'
  );
  res.setHeader('Access-Control-Expose-Headers', 'Content-Range, Content-Length, Accept-Ranges');
  res.setHeader('X-CloudSub-Virtual-Outcome', kind);

  const rangeHeader = String(req.headers.range || '').trim();
  if (rangeHeader) {
    const m = rangeHeader.match(/^bytes=(\d*)-(\d*)$/i);
    if (m) {
      let start = m[1] ? Number(m[1]) : 0;
      let end = m[2] ? Number(m[2]) : total - 1;
      if (!m[1] && m[2]) {
        start = Math.max(0, total - Number(m[2]));
        end = total - 1;
      }
      if (start >= 0 && start < total) {
        end = Math.min(total - 1, Math.max(start, end));
        const chunkLen = end - start + 1;
        res.statusCode = 206;
        res.setHeader('Content-Range', `bytes ${start}-${end}/${total}`);
        res.setHeader('Content-Length', String(chunkLen));
        if (req.method === 'HEAD') {
          res.end();
          return;
        }
        res.end(buf.subarray(start, end + 1));
        return;
      }
    }
  }

  res.statusCode = 200;
  res.setHeader('Content-Length', String(total));
  if (req.method === 'HEAD') {
    res.end();
    return;
  }
  res.end(buf);
}
