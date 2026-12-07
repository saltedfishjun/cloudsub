import { AsyncLocalStorage } from 'node:async_hooks';
import crypto from 'node:crypto';
import dns from 'node:dns/promises';
import net from 'node:net';
import path from 'node:path';
import type {
  ArchivedWorkReceipt,
  CloudDirItem,
  DiscoveredSeriesCandidate,
  LibraryItem,
  LibraryRectifyItem,
  LibraryRectifyTargetRoot,
  MediaCategory,
  MediaRegion,
  MediaType,
  PanSouItem,
  PendingStagedFileRef,
  RankingItem,
  Subscription,
  TmdbSeasonInfo,
} from '../types/cloudsub.ts';
import {
  analyzeShareVideoOwnership,
  classifyMediaCategory,
  cleanTitleForDiscovery,
  computeQualityRank,
  computeTitleSimilarityFast,
  evaluateMatchAndNaming,
  extractReleaseTags,
  hasShareEntryFormatOrYearConflict,
  inferSmartRegion,
  isAdPollutedFileName,
  normalizeText,
  stripAdPromoSegments,
  type ShareOwnershipSubRef,
} from './matcher.ts';
import { putShallowShareProbeSnapshot } from './shareProbeCache.ts';
import { recordStrmManifestEntry, removeStrmFilesInFolder, writeStrmFile } from './strm.ts';
import { buildTmdbImageUrl, tmdbFetch } from './tmdbHttp.ts';

const UA_115 =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36 115Browser/27.0.6.7';

const UA_WEB =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';

const VIDEO_EXT_RE = /\.(mkv|mp4|avi|ts|m2ts|mov|wmv|flv|webm|iso|rmvb)$/i;
const SUBTITLE_EXT_RE = /\.(ass|srt|ssa|sub|sup|vtt)$/i;
const SCRAPED_JUNK_FILE_RE =
  /\.(nfo|jpg|jpeg|png|webp|bmp|gif|tbn|svg|txt|url|html|htm|md|xml|sfv|md5|sha1|par2|bif|trickplay|edl|db|ini|lnk|torrent|nzb)$/i;
const SCRAPED_JUNK_EXACT_RE =
  /^(poster|fanart|backdrop|banner|clearlogo|clearart|logo|thumb|landscape|disc|discart|keyart|folder|movie|tvshow|season\d+-poster|season-all-poster|season-specials-poster|thumbs\.db|desktop\.ini|\.ds_store)$/i;
const SCRAPED_JUNK_DIR_RE =
  /^(extrafanart|extrathumbs|actors|\.actors|trailers|featurettes|behind the scenes|deleted scenes|interviews|shorts|samples|sample|metadata|@eaDir|\.trickplay|backdrops|theme-music)$/i;
const CS_RX_FOLDER_RE = /^_cs_rx_(\d{13})_[a-z0-9]{4,}$/i;

export function isScrapedJunkFile(name: string): boolean {
  const n = String(name || '').trim();
  if (!n || VIDEO_EXT_RE.test(n) || SUBTITLE_EXT_RE.test(n)) return false;
  if (SCRAPED_JUNK_FILE_RE.test(n)) return true;
  const stem = n.replace(/\.[^.]+$/, '');
  return SCRAPED_JUNK_EXACT_RE.test(n) || SCRAPED_JUNK_EXACT_RE.test(stem);
}

export function isScrapedJunkDir(name: string): boolean {
  const n = String(name || '').trim();
  return Boolean(n && SCRAPED_JUNK_DIR_RE.test(n));
}

let active115ReceiveCount = 0;

export function hasActive115Receive(): boolean {
  return active115ReceiveCount > 0;
}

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

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const LOOPBACK_DNS_SUFFIXES = [
  'localhost',
  'local',
  'internal',
  'localdomain',
  'localtest.me',
  'lvh.me',
  'vcap.me',
  'localho.st',
  'nip.io',
  'sslip.io',
  'xip.io',
];

function stripBracketsAndZone(rawHost: string): string {
  let h = String(rawHost || '').trim().toLowerCase();
  if (h.startsWith('[') && h.endsWith(']')) {
    h = h.slice(1, -1);
  }
  const pct = h.indexOf('%');
  if (pct !== -1) h = h.slice(0, pct);
  return h.replace(/\.+$/, '');
}

function classifyIpv4(octets: [number, number, number, number]): 'metadata' | 'private' | 'public' {
  const [a, b, c, d] = octets;
  if (a === 0) return 'metadata';
  if (a === 169 && b === 254) return 'metadata'; // AWS/GCP/Azure IMDS & link-local
  if (a === 100 && b === 100 && c === 100 && d === 200) return 'metadata'; // Alibaba Cloud IMDS
  if (a === 127) return 'private'; // Loopback
  if (a === 10) return 'private'; // RFC1918
  if (a === 172 && b >= 16 && b <= 31) return 'private'; // RFC1918
  if (a === 192 && b === 168) return 'private'; // RFC1918
  if (a === 100 && b >= 64 && b <= 127) return 'private'; // CGNAT
  if (a === 192 && b === 0 && c === 0) return 'private'; // IETF protocol assignments
  if (a === 198 && (b === 18 || b === 19)) return 'private'; // Benchmark
  if (a >= 224) return 'private'; // Multicast / reserved / broadcast
  return 'public';
}

function parseIpv4Octets(ip: string): [number, number, number, number] | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  const nums = parts.map((p) => (/^\d{1,3}$/.test(p) ? Number(p) : -1));
  if (nums.some((n) => n < 0 || n > 255)) return null;
  return [nums[0], nums[1], nums[2], nums[3]];
}

function expandIpv6Groups(ip: string): number[] | null {
  let addr = ip.toLowerCase();
  // Convert embedded trailing IPv4 (e.g. ::ffff:127.0.0.1) into two 16-bit hex groups
  const lastColon = addr.lastIndexOf(':');
  if (lastColon !== -1 && addr.slice(lastColon + 1).includes('.')) {
    const oct = parseIpv4Octets(addr.slice(lastColon + 1));
    if (!oct) return null;
    const hi = ((oct[0] << 8) | oct[1]).toString(16);
    const lo = ((oct[2] << 8) | oct[3]).toString(16);
    addr = `${addr.slice(0, lastColon)}:${hi}:${lo}`;
  }
  const halves = addr.split('::');
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(':') : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const missing = 8 - (left.length + right.length);
  if (halves.length === 1 && missing !== 0) return null;
  if (halves.length === 2 && missing < 0) return null;
  const full = [...left, ...Array(Math.max(0, missing)).fill('0'), ...right];
  if (full.length !== 8) return null;
  const groups: number[] = [];
  for (const g of full) {
    if (!/^[0-9a-f]{1,4}$/.test(g)) return null;
    groups.push(parseInt(g, 16));
  }
  return groups;
}

export function classifyIpAddress(rawIp: string): 'metadata' | 'private' | 'public' | 'not_ip' {
  const ip = stripBracketsAndZone(rawIp);
  const ver = net.isIP(ip);
  if (ver === 4) {
    const oct = parseIpv4Octets(ip);
    return oct ? classifyIpv4(oct) : 'not_ip';
  }
  if (ver === 6) {
    const g = expandIpv6Groups(ip);
    if (!g) return 'not_ip';
    // AWS IPv6 IMDS fd00:ec2::254
    if (g[0] === 0xfd00 && g[1] === 0x0ec2 && g[7] === 0x0254) return 'metadata';
    // Unspecified ::
    if (g.every((x) => x === 0)) return 'metadata';
    // Loopback ::1
    if (g.slice(0, 7).every((x) => x === 0) && g[7] === 1) return 'private';
    // IPv4-mapped ::ffff:a.b.c.d / ::ffff:XXXX:YYYY and IPv4-compatible ::a.b.c.d
    const isV4Mapped =
      g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && (g[5] === 0xffff || g[5] === 0);
    if (isV4Mapped) {
      const oct: [number, number, number, number] = [
        (g[6] >> 8) & 0xff,
        g[6] & 0xff,
        (g[7] >> 8) & 0xff,
        g[7] & 0xff,
      ];
      return classifyIpv4(oct);
    }
    // NAT64 well-known prefix 64:ff9b::/96
    if (g[0] === 0x0064 && g[1] === 0xff9b && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0) {
      const oct: [number, number, number, number] = [
        (g[6] >> 8) & 0xff,
        g[6] & 0xff,
        (g[7] >> 8) & 0xff,
        g[7] & 0xff,
      ];
      return classifyIpv4(oct);
    }
    // 6to4 2002::/16 embeds IPv4 in groups 1..2
    if (g[0] === 0x2002) {
      const oct: [number, number, number, number] = [
        (g[1] >> 8) & 0xff,
        g[1] & 0xff,
        (g[2] >> 8) & 0xff,
        g[2] & 0xff,
      ];
      return classifyIpv4(oct);
    }
    // Unique local fc00::/7
    if ((g[0] & 0xfe00) === 0xfc00) return 'private';
    // Link-local fe80::/10
    if ((g[0] & 0xffc0) === 0xfe80) return 'metadata';
    // Multicast ff00::/8
    if ((g[0] & 0xff00) === 0xff00) return 'private';
    return 'public';
  }
  return 'not_ip';
}

export function validateServiceUrl(
  rawUrl: string,
  options: { allowLan?: boolean } = {}
): { ok: boolean; reason?: string } {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return { ok: false, reason: '仅允许 http/https 协议' };
    }
    const host = stripBracketsAndZone(parsed.hostname);
    if (!host) {
      return { ok: false, reason: '主机名不能为空' };
    }

    // Always block cloud instance metadata endpoints (both IP and DNS)
    if (host === 'metadata.google.internal' || host === 'metadata.goog') {
      return { ok: false, reason: '拒绝访问云元数据或保留网段地址' };
    }

    const ipClass = classifyIpAddress(host);
    if (ipClass === 'metadata') {
      return { ok: false, reason: '拒绝访问云元数据或保留网段地址' };
    }
    if (!options.allowLan) {
      if (ipClass === 'private') {
        return { ok: false, reason: '拒绝访问内网、回环或保留地址' };
      }
      if (
        host === 'ip6-localhost' ||
        host === 'ip6-loopback' ||
        LOOPBACK_DNS_SUFFIXES.some((sfx) => host === sfx || host.endsWith(`.${sfx}`))
      ) {
        return { ok: false, reason: '拒绝访问内网、回环或本地解析域名' };
      }
    }
    return { ok: true };
  } catch {
    return { ok: false, reason: 'URL 格式无效' };
  }
}

/**
 * Async SSRF guard: runs validateServiceUrl + DNS lookup to ensure hostnames
 * do not resolve to private/loopback/cloud-metadata IPs (prevents DNS rebinding / custom A records).
 */
export async function validateServiceUrlAsync(
  rawUrl: string,
  options: { allowLan?: boolean } = {}
): Promise<{ ok: boolean; reason?: string }> {
  const sync = validateServiceUrl(rawUrl, options);
  if (!sync.ok) return sync;

  try {
    const host = stripBracketsAndZone(new URL(rawUrl).hostname);
    if (net.isIP(host)) return sync;
    const records = await Promise.race([
      dns.lookup(host, { all: true }),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error('dns_timeout')), 2500)),
    ]);
    for (const rec of records) {
      const cls = classifyIpAddress(rec.address);
      if (cls === 'metadata') {
        return { ok: false, reason: `域名解析命中云元数据或保留网段 (${rec.address})` };
      }
      if (!options.allowLan && cls === 'private') {
        return { ok: false, reason: `域名解析指向内网或回环地址 (${rec.address})` };
      }
    }
  } catch {
    // If DNS cannot resolve (e.g. offline test / transient DNS), sync validation still stands
  }
  return { ok: true };
}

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

// ============================================================================
// 2. PanSou Real Search & Link Liveness Check Driver
// ============================================================================
export async function searchPanSouReal(params: {
  pansouUrl: string;
  kw: string;
  checkLinks?: boolean;
}): Promise<{ ok: boolean; items: PanSouItem[]; error?: string }> {
  const base = (params.pansouUrl || '').trim().replace(/\/+$/, '');
  if (!base) {
    return { ok: false, items: [], error: '未配置 PanSou 地址' };
  }
  const chk = validateServiceUrl(base, { allowLan: true });
  if (!chk.ok) {
    return { ok: false, items: [], error: `PanSou 地址无效：${chk.reason}` };
  }

  try {
    const qs = new URLSearchParams({
      kw: params.kw,
      cloud_types: '115,aliyun',
      res: 'all',
    });
    const res = await fetch(`${base}/api/search?${qs.toString()}`, {
      headers: { 'User-Agent': UA_WEB, Accept: 'application/json' },
      signal: AbortSignal.timeout(25000),
    });
    if (!res.ok) {
      return { ok: false, items: [], error: `PanSou HTTP ${res.status}` };
    }
    const json = (await res.json()) as {
      data?: {
        merged_by_type?: Record<
          string,
          Array<{ url?: string; password?: string; note?: string; datetime?: string; source?: string }>
        >;
      };
    };

    const merged = json?.data?.merged_by_type || {};
    const rawList: PanSouItem[] = [];
    for (const cloudKey of ['115', 'aliyun'] as const) {
      const list = merged[cloudKey] || [];
      for (const it of list) {
        const url = String(it.url || '').trim();
        if (!url) continue;
        const id = `ps_${crypto.createHash('md5').update(url).digest('hex').slice(0, 12)}`;
        const note = String(it.note || params.kw).trim();
        const tags: string[] = [];
        if (/4K|2160P/i.test(note)) tags.push('4K');
        else if (/1080P/i.test(note)) tags.push('1080P');
        if (/REMUX/i.test(note)) tags.push('REMUX');
        if (/DV|Dolby|杜比/i.test(note)) tags.push('DOVI');
        if (/HDR/i.test(note)) tags.push('HDR');
        if (/60fps|60帧/i.test(note)) tags.push('60FPS');
        rawList.push({
          id,
          cloud: cloudKey,
          url,
          pw: String(it.password || '').trim(),
          note,
          datetime: String(it.datetime || '').slice(0, 16),
          valid: 'unknown',
          vmsg: '未验活',
          score: 0.78,
          tags,
        });
      }
    }

    // Optional link liveness check for top 30 candidates
    if (params.checkLinks && rawList.length > 0) {
      try {
        const head = rawList.slice(0, 30);
        const checkResp = await fetch(`${base}/api/check/links`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'User-Agent': UA_WEB },
          body: JSON.stringify({
            view_token: 'cloudsub',
            items: head.map((x) => ({ disk_type: x.cloud, url: x.url, password: x.pw })),
          }),
          signal: AbortSignal.timeout(20000),
        });
        if (checkResp.ok) {
          const checkJson = (await checkResp.json()) as {
            results?: Array<{ url?: string; state?: string; summary?: string }>;
          };
          const byUrl = new Map((checkJson.results || []).map((r) => [r.url || '', r]));
          for (const item of head) {
            const hit = byUrl.get(item.url);
            if (!hit) continue;
            const st = String(hit.state || '').toLowerCase();
            if (st === 'valid' || st === 'ok' || st === 'alive') {
              item.valid = 'ok';
              item.vmsg = hit.summary || '链接有效';
            } else if (st === 'invalid' || st === 'dead' || st === 'expired') {
              item.valid = 'dead';
              item.vmsg = hit.summary || '链接已失效';
            } else {
              item.vmsg = hit.summary || '未知状态';
            }
          }
        }
      } catch {
        // Non-fatal: link check optional
      }
    }

    return { ok: true, items: rawList.slice(0, 60) };
  } catch (err) {
    return { ok: false, items: [], error: (err as Error).message };
  }
}

export function isValidCloudShareUrl(url: string): boolean {
  const raw = String(url || '').trim();
  if (!raw) return false;
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return false;
    const host = parsed.hostname.toLowerCase();
    const is115 =
      (host === '115.com' ||
        host.endsWith('.115.com') ||
        host === '115cdn.com' ||
        host.endsWith('.115cdn.com') ||
        host === 'anxia.com' ||
        host.endsWith('.anxia.com')) &&
      /\/(?:s|sw)\/[A-Za-z0-9]+/.test(parsed.pathname);
    const isAli =
      (host === 'alipan.com' ||
        host.endsWith('.alipan.com') ||
        host === 'aliyundrive.com' ||
        host.endsWith('.aliyundrive.com')) &&
      /\/s\/[A-Za-z0-9]+/.test(parsed.pathname);
    return is115 || isAli;
  } catch {
    return false;
  }
}

function parseAliShareMetaFromUrl(url: string): { shareId: string; folderId: string; pwd: string } | null {
  try {
    const parsed = new URL(String(url || '').trim());
    const host = parsed.hostname.toLowerCase();
    if (
      host !== 'alipan.com' &&
      !host.endsWith('.alipan.com') &&
      host !== 'aliyundrive.com' &&
      !host.endsWith('.aliyundrive.com')
    ) {
      return null;
    }
    const m = parsed.pathname.match(/\/s\/([A-Za-z0-9_-]+)/i);
    if (!m) return null;
    const fm = parsed.pathname.match(/\/folder\/([A-Za-z0-9_-]+)/i);
    const pwd =
      parsed.searchParams.get('pwd') ||
      parsed.searchParams.get('password') ||
      parsed.searchParams.get('p') ||
      '';
    return {
      shareId: m[1],
      folderId: fm ? fm[1] : 'root',
      pwd: pwd.trim(),
    };
  } catch {
    const m = String(url || '').match(/(?:aliyundrive\.com|alipan\.com)\/s\/([A-Za-z0-9_-]+)/i);
    return m ? { shareId: m[1], folderId: 'root', pwd: '' } : null;
  }
}

/**
 * Directly checks whether a 115 or Aliyun Drive share link is alive AND has retrievable content.
 * Rejects non-cloud URLs (e.g. themoviedb.org) and empty/shell Aliyun shares (metadata exists but 0 retrievable items) as dead.
 */
export async function verifyShareLinkAliveReal(params: {
  url: string;
  pw?: string;
  cloud?: '115' | 'aliyun';
  cookie115?: string;
  pansouUrl?: string;
}): Promise<{
  status: 'ok' | 'dead' | 'unknown';
  msg: string;
  shareTitle?: string;
}> {
  const rawUrl = String(params.url || '').trim();
  if (!rawUrl || !isValidCloudShareUrl(rawUrl)) {
    return { status: 'dead', msg: '非有效 115/阿里云盘分享链接' };
  }

  const is115 =
    /(?:115\.com|115cdn\.com|anxia\.com)\/(?:s|sw)\//i.test(rawUrl) || params.cloud === '115';
  const aliMeta = parseAliShareMetaFromUrl(rawUrl);

  // 1. Aliyun Drive deep liveness probe: anonymous metadata -> share_token -> list_by_share / get_by_share
  if (aliMeta) {
    const aliShareId = aliMeta.shareId;
    const effectivePwd = (params.pw || aliMeta.pwd || '').trim();
    const aliDeadRe =
      /ShareLink\.(Cancelled|Expired|Forbidden|NotFound)|NotFound\.ShareLink|NotFound\.File|ShareLinkTokenInvalid|cancelled|expired|not\s*found/i;
    const aliHeaders = {
      'Content-Type': 'application/json',
      'User-Agent': UA_WEB,
      Referer: 'https://www.alipan.com/',
      Origin: 'https://www.alipan.com',
    };

    try {
      const resp = await fetch(
        `https://api.alipan.com/adrive/v3/share_link/get_share_by_anonymous?share_id=${encodeURIComponent(aliShareId)}`,
        {
          method: 'POST',
          headers: aliHeaders,
          body: JSON.stringify({ share_id: aliShareId }),
          signal: AbortSignal.timeout(10000),
        }
      );
      const json = (await resp.json().catch(() => null)) as {
        share_name?: string;
        display_name?: string;
        expiration?: string;
        file_count?: number;
        has_pwd?: boolean;
        file_infos?: Array<{ file_id?: string; file_name?: string; name?: string; type?: string }>;
        code?: string;
        message?: string;
      } | null;

      if (!resp.ok || !json || !(json.share_name || json.display_name)) {
        const code = String(json?.code || '');
        const msgText = String(json?.message || '');
        if (resp.status === 404 || aliDeadRe.test(`${code} ${msgText}`)) {
          return {
            status: 'dead',
            msg: msgText ? `阿里云盘链接失效：${msgText}` : '阿里云盘分享已取消或过期',
          };
        }
        return { status: 'unknown', msg: msgText || `阿里云盘验活暂不可达 (HTTP ${resp.status})` };
      }

      const shareTitle = String(json.share_name || json.display_name || '').trim();
      if (json.expiration) {
        const expMs = Date.parse(json.expiration);
        if (Number.isFinite(expMs) && expMs < Date.now()) {
          return { status: 'dead', msg: '阿里云盘分享已过期', shareTitle };
        }
      }

      const fileCount = typeof json.file_count === 'number' ? json.file_count : undefined;
      const fileInfos = Array.isArray(json.file_infos) ? json.file_infos : [];
      if (fileCount === 0 && fileInfos.length === 0) {
        return { status: 'dead', msg: '阿里云盘分享为空（0 个文件）', shareTitle };
      }

      if (json.has_pwd && !effectivePwd) {
        return {
          status: 'unknown',
          msg: '阿里云盘分享需要提取码，无法校验内部内容',
          shareTitle,
        };
      }

      // Step 2: Acquire share_token so we can verify actual retrievable content (catching empty/shell shares like epcsD3hwboz)
      const tokResp = await fetch('https://api.alipan.com/v2/share_link/get_share_token', {
        method: 'POST',
        headers: aliHeaders,
        body: JSON.stringify({
          share_id: aliShareId,
          share_pwd: effectivePwd,
        }),
        signal: AbortSignal.timeout(10000),
      });
      const tokJson = (await tokResp.json().catch(() => null)) as {
        share_token?: string;
        code?: string;
        message?: string;
      } | null;

      if (!tokResp.ok || !tokJson?.share_token) {
        const tCode = String(tokJson?.code || '');
        const tMsg = String(tokJson?.message || '');
        if (tokResp.status === 429 || /TooManyRequests|RateLimit/i.test(`${tCode} ${tMsg}`)) {
          return { status: 'unknown', msg: '阿里云盘验活触发频率限制，稍后重试', shareTitle };
        }
        if (/InvalidParameter\.SharePwd|ShareLink\.Pwd/i.test(`${tCode} ${tMsg}`)) {
          return {
            status: 'unknown',
            msg: effectivePwd ? '阿里云盘提取码错误，无法校验内容' : '阿里云盘分享需要提取码，无法校验内容',
            shareTitle,
          };
        }
        if (tokResp.status === 404 || aliDeadRe.test(`${tCode} ${tMsg}`)) {
          return {
            status: 'dead',
            msg: tMsg ? `阿里云盘分享已失效：${tMsg}` : '阿里云盘分享已取消或失效',
            shareTitle,
          };
        }
        return { status: 'unknown', msg: tMsg || `阿里云盘获取分享令牌失败 (HTTP ${tokResp.status})`, shareTitle };
      }

      const shareToken = tokJson.share_token;
      const listResp = await fetch('https://api.alipan.com/adrive/v2/file/list_by_share', {
        method: 'POST',
        headers: {
          ...aliHeaders,
          'x-share-token': shareToken,
        },
        body: JSON.stringify({
          share_id: aliShareId,
          parent_file_id: aliMeta.folderId || 'root',
          limit: 20,
          order_by: 'name',
          order_direction: 'ASC',
        }),
        signal: AbortSignal.timeout(10000),
      });
      const listJson = (await listResp.json().catch(() => null)) as {
        items?: Array<{
          file_id?: string;
          name?: string;
          type?: string;
          size?: number;
          content_hash?: string;
        }>;
        next_marker?: string;
        code?: string;
        message?: string;
      } | null;

      if (listResp.status === 429 || /TooManyRequests|RateLimit/i.test(`${listJson?.code || ''} ${listJson?.message || ''}`)) {
        return { status: 'unknown', msg: '阿里云盘验活触发频率限制，稍后重试', shareTitle };
      }

      if (listResp.ok && Array.isArray(listJson?.items) && listJson.items.length > 0) {
        const topEntries = listJson.items
          .filter((it) => Boolean(it?.file_id && it?.name))
          .map((it) => ({
            fid: String(it.file_id || ''),
            cid: aliMeta.folderId || 'root',
            name: String(it.name || '').trim(),
            isDir: it.type === 'folder',
            size: Number(it.size || 0),
            sha1: it.content_hash ? String(it.content_hash).toUpperCase() : undefined,
          }));
        putShallowShareProbeSnapshot({
          cloud: 'aliyun',
          url: rawUrl,
          shareTitle,
          topEntries,
          truncated: Boolean(listJson.next_marker),
        });
        return {
          status: 'ok',
          msg: '阿里云盘链接有效（已核验内容可读取）',
          shareTitle,
        };
      }

      // Step 3: Single-file share / direct-file fallback via file_infos or /folder/<id> using get_by_share
      const candidateFileIds = new Set<string>();
      for (const fi of fileInfos) {
        const fid = String(fi?.file_id || '').trim();
        if (fid) candidateFileIds.add(fid);
      }
      if (aliMeta.folderId && aliMeta.folderId !== 'root') {
        candidateFileIds.add(aliMeta.folderId);
      }

      for (const fid of candidateFileIds) {
        const getResp = await fetch('https://api.alipan.com/adrive/v2/file/get_by_share', {
          method: 'POST',
          headers: {
            ...aliHeaders,
            'x-share-token': shareToken,
          },
          body: JSON.stringify({
            share_id: aliShareId,
            file_id: fid,
          }),
          signal: AbortSignal.timeout(10000),
        });
        const getJson = (await getResp.json().catch(() => null)) as {
          file_id?: string;
          name?: string;
          type?: string;
          size?: number;
          content_hash?: string;
          trashed?: boolean;
          status?: string;
        } | null;
        if (getResp.ok && getJson?.file_id && getJson?.name && !getJson.trashed && getJson.status !== 'deleted') {
          // If it's a folder, we already confirmed list_by_share(folderId) was empty, so only accept actual files!
          if (getJson.type === 'file') {
            putShallowShareProbeSnapshot({
              cloud: 'aliyun',
              url: rawUrl,
              shareTitle: shareTitle || getJson.name,
              topEntries: [
                {
                  fid: String(getJson.file_id),
                  cid: aliMeta.folderId || 'root',
                  name: String(getJson.name).trim(),
                  isDir: false,
                  size: Number(getJson.size || 0),
                  sha1: getJson.content_hash ? String(getJson.content_hash).toUpperCase() : undefined,
                },
              ],
              truncated: false,
            });
            return {
              status: 'ok',
              msg: '阿里云盘单文件分享有效（已核验文件可读取）',
              shareTitle: shareTitle || getJson.name,
            };
          }
        }
      }

      if (!listResp.ok && listResp.status >= 500) {
        return { status: 'unknown', msg: `阿里云盘列表接口暂不可达 (HTTP ${listResp.status})`, shareTitle };
      }

      // Metadata exists, share_token works, yet BOTH list_by_share and file_infos/get_by_share yield 0 retrievable items!
      return {
        status: 'dead',
        msg:
          fileCount && fileCount > 0
            ? '阿里云盘空壳/失效分享（元信息存在但内容列表为空，无法转存）'
            : '阿里云盘分享内容为空（无任何可读取文件）',
        shareTitle,
      };
    } catch (err) {
      return { status: 'unknown', msg: `阿里云盘验活超时：${(err as Error).message}` };
    }
  }

  // 2. 115 Share snap read-only probe
  if (is115) {
    const parsed115 = parse115ShareUrl(rawUrl);
    if (!parsed115) {
      return { status: 'dead', msg: '115 分享链接格式无效' };
    }
    const receiveCode = (params.pw || parsed115.pw || '').trim();
    const qs = new URLSearchParams({
      share_code: parsed115.code,
      receive_code: receiveCode,
      offset: '0',
      limit: '25',
      cid: '',
    });
    const headers: Record<string, string> = {
      'User-Agent': UA_115,
      Referer: 'https://115.com/',
      Accept: 'application/json, text/plain, */*',
    };
    if (params.cookie115?.trim()) {
      headers.Cookie = params.cookie115.trim();
    }

    const req = await p115FetchJsonGuarded<{
      state?: boolean;
      errno?: number;
      error?: string;
      data?: {
        count?: number;
        shareinfo?: { share_title?: string; share_state?: number };
        list?: Array<{
          fid?: string | number;
          cid?: string | number;
          n?: string;
          s?: number;
          sha?: string;
        }>;
      };
    }>(
      `https://webapi.115.com/share/snap?${qs.toString()}`,
      {
        method: 'GET',
        headers,
        signal: AbortSignal.timeout(10000),
      },
      { minGapMs: 450 }
    );

    if (!req.ok) {
      return {
        status: 'unknown',
        msg: req.rateLimited ? '115 频率保护冷却中，稍后再验活' : `115 验活暂不可达：${req.error}`,
      };
    }

    const json = req.json;
    if (json?.state === true) {
      const cnt = Number(json.data?.count || 0);
      const title = String(json.data?.shareinfo?.share_title || '');
      const list = Array.isArray(json.data?.list) ? json.data!.list! : [];
      if (list.length > 0) {
        const topEntries = list
          .map((row) => {
            const name = String(row.n || '').trim();
            const fid = String(row.fid || '').trim();
            const rowCid = String(row.cid || '').trim();
            const isDir = !fid || fid === '0';
            return {
              fid: isDir ? rowCid : fid,
              cid: isDir ? rowCid : '0',
              name,
              isDir,
              size: Number(row.s || 0),
              sha1: row.sha ? String(row.sha).toUpperCase() : undefined,
            };
          })
          .filter((e) => Boolean(e.name && e.fid));
        if (topEntries.length > 0) {
          putShallowShareProbeSnapshot({
            cloud: '115',
            url: rawUrl,
            shareTitle: title || (topEntries.length === 1 && topEntries[0].isDir ? topEntries[0].name : ''),
            topEntries,
            truncated: cnt > topEntries.length,
          });
        }
      }
      return {
        status: 'ok',
        msg: cnt > 0 ? `115 分享有效（共 ${cnt} 项）` : '115 分享链接有效',
        shareTitle: title,
      };
    }

    const errText = String(json?.error || '');
    const errno = Number(json?.errno || 0);
    if (
      /已取消|已过期|已删除|违规|不存在|失效|关闭|审核未通过|分享链接无效|访问码错误|提取码/i.test(errText) ||
      errno === 4100012 ||
      errno === 4100013 ||
      errno === 4100014 ||
      errno === 4100018 ||
      errno === 4100020 ||
      errno === 4100024
    ) {
      return { status: 'dead', msg: errText || `115 分享已失效 (errno=${errno})` };
    }
    if (/请输入访问码|访问码/.test(errText) && !receiveCode) {
      return { status: 'unknown', msg: '需要提取码才能验活' };
    }
    return { status: 'unknown', msg: errText || '115 验活状态未知' };
  }

  return { status: 'unknown', msg: '暂不支持该网盘类型验活' };
}

// ============================================================================
// 3. 115 Netdisk Real File / Folder / Share Receive / Rename / Move Driver
// ============================================================================
export function parse115ShareUrl(url: string): { code: string; pw: string } | null {
  const m = String(url || '').match(/\/(?:s|sw)\/([A-Za-z0-9]+)/);
  if (!m) return null;
  const m2 = String(url || '').match(/(?:password|pwd|p)=([A-Za-z0-9]+)/i);
  return { code: m[1], pw: m2 ? m2[1] : '' };
}

/**
 * Read-only recursive inspection of a 115 share link via webapi.115.com/share/snap
 * (no transfer / no cloud write) to discover the real share title and internal folders/videos.
 */
export async function inspect115ShareReal(params: {
  shareUrl: string;
  sharePw?: string;
  cookie115?: string;
  maxFiles?: number;
  maxDepth?: number;
}): Promise<{
  ok: boolean;
  shareTitle: string;
  files: Array<{
    fid: string;
    cid: string;
    name: string;
    size: number;
    sha1?: string;
    relFolders: string[];
    parentHint: string;
  }>;
  rateLimited?: boolean;
  error?: string;
}> {
  const parsed = parse115ShareUrl(params.shareUrl);
  if (!parsed) {
    return { ok: false, shareTitle: '', files: [], error: '115 分享链接格式无效' };
  }
  const receiveCode = (params.sharePw || parsed.pw || '').trim();
  const maxFiles = params.maxFiles ?? 400;
  const maxDepth = params.maxDepth ?? 3;
  const headers: Record<string, string> = {
    'User-Agent': UA_115,
    Referer: 'https://115.com/',
    Accept: 'application/json, text/plain, */*',
  };
  if (params.cookie115?.trim()) {
    headers.Cookie = params.cookie115.trim();
  }

  let shareTitle = '';
  let rateLimited = false;
  let lastError = '';
  const files: Array<{
    fid: string;
    cid: string;
    name: string;
    size: number;
    sha1?: string;
    relFolders: string[];
    parentHint: string;
  }> = [];

  const VIDEO_EXT = /\.(?:mkv|mp4|avi|mov|wmv|flv|ts|m2ts|rmvb|iso|webm)$/i;
  let apiCalls = 0;
  const MAX_SNAP_CALLS = 18;

  const walk = async (cid: string, relFolders: string[], depth: number): Promise<void> => {
    if (depth > maxDepth || files.length >= maxFiles || apiCalls >= MAX_SNAP_CALLS || rateLimited) return;
    apiCalls += 1;
    const qs = new URLSearchParams({
      share_code: parsed.code,
      receive_code: receiveCode,
      offset: '0',
      limit: '120',
      cid,
    });
    const req = await p115FetchJsonGuarded<{
      state?: boolean;
      errno?: number;
      error?: string;
      data?: {
        shareinfo?: { share_title?: string };
        list?: Array<{
          fid?: string | number;
          cid?: string | number;
          n?: string;
          s?: number;
          sha?: string;
          pc?: string;
        }>;
      };
    }>(
      `https://webapi.115.com/share/snap?${qs.toString()}`,
      { method: 'GET', headers, signal: AbortSignal.timeout(12000) },
      { minGapMs: 420 }
    );

    if (!req.ok) {
      if (req.rateLimited) rateLimited = true;
      lastError = req.error || '115 分享目录读取失败';
      return;
    }
    const json = req.json;
    if (!json?.state) {
      lastError = String(json?.error || `115 分享无效 (errno=${json?.errno ?? 'unknown'})`);
      return;
    }
    if (!shareTitle && json.data?.shareinfo?.share_title) {
      shareTitle = String(json.data.shareinfo.share_title).trim();
    }
    const list = Array.isArray(json.data?.list) ? json.data!.list! : [];
    const subDirs: Array<{ cid: string; name: string }> = [];
    for (const row of list) {
      const name = String(row.n || '').trim();
      if (!name) continue;
      const fid = String(row.fid || '').trim();
      const rowCid = String(row.cid || '').trim();
      // In 115 share/snap: folders have no fid (or fid === '') and cid is the folder's own id
      const isDir = !fid || fid === '0';
      if (isDir) {
        if (rowCid && rowCid !== cid) {
          subDirs.push({ cid: rowCid, name });
        }
      } else if (VIDEO_EXT.test(name)) {
        files.push({
          fid,
          cid: cid || '0',
          name,
          size: Number(row.s || 0),
          sha1: row.sha ? String(row.sha).toUpperCase() : undefined,
          relFolders,
          parentHint: relFolders.join(' '),
        });
        if (files.length >= maxFiles) break;
      }
    }
    if (!shareTitle && subDirs.length === 1 && depth === 0) {
      shareTitle = subDirs[0].name;
    }
    for (const dir of subDirs.slice(0, 24)) {
      if (files.length >= maxFiles || apiCalls >= MAX_SNAP_CALLS || rateLimited) break;
      await walk(dir.cid, [...relFolders, dir.name], depth + 1);
    }
  };

  await walk('', [], 0);
  if (files.length === 0 && lastError) {
    return { ok: false, shareTitle, files: [], rateLimited, error: lastError };
  }
  return { ok: true, shareTitle, files };
}

export interface P115FileEntry {
  fid: string;
  cid: string;
  pickCode: string;
  name: string;
  isDir: boolean;
  size: number;
  sha1?: string;
  updatedAt?: number;
}

// In-process serialized lock & short-lived CID/folder-listing caches to prevent concurrent mkdir races & redundant 115 list calls
const dirCidCache = new Map<string, { cid: string; expAt: number }>();
const folderFilesCache = new Map<string, { items: P115FileEntry[]; expAt: number }>();
const FOLDER_FILES_CACHE_TTL_MS = 10 * 60 * 1000;
const FOLDER_FILES_CACHE_MAX = 200;
const dirLockChains = new Map<string, Promise<unknown>>();

// Global 115 API 2-tier priority rate limiter & risk-control exponential backoff
// Interactive user clicks ('high') always jump ahead of background scheduler jobs ('normal').
const P115_MIN_GAP_MS = 850;
const P115_HIGH_GAP_MS = 520;
const P115_JITTER_MS = 200;
const p115PriorityStore = new AsyncLocalStorage<'high' | 'normal'>();

interface P115QueueTicket {
  gap: number;
  priority: 'high' | 'normal';
  resolve: () => void;
}
const p115HighQueue: P115QueueTicket[] = [];
const p115NormalQueue: P115QueueTicket[] = [];
let p115Draining = false;
let p115LastReqAt = 0;
let p115BackoffUntil = 0;
let p115RiskHits = 0;

export function runWith115Priority<T>(priority: 'high' | 'normal', fn: () => Promise<T>): Promise<T> {
  return p115PriorityStore.run(priority, fn);
}

export function get115QueueStats(): {
  highQueued: number;
  normalQueued: number;
  backoffRemainingSec: number;
} {
  return {
    highQueued: p115HighQueue.length,
    normalQueued: p115NormalQueue.length,
    backoffRemainingSec: Math.max(0, Math.ceil((p115BackoffUntil - Date.now()) / 1000)),
  };
}

async function drainP115Queue(): Promise<void> {
  if (p115Draining) return;
  p115Draining = true;
  try {
    while (p115HighQueue.length > 0 || p115NormalQueue.length > 0) {
      const ticket = p115HighQueue.shift() || p115NormalQueue.shift();
      if (!ticket) break;
      const now = Date.now();
      const jitter = Math.floor(
        Math.random() * (ticket.priority === 'high' ? Math.floor(P115_JITTER_MS / 2) : P115_JITTER_MS)
      );
      const waitMs = p115LastReqAt + ticket.gap + jitter - now;
      if (waitMs > 0) {
        await sleep(waitMs);
      }
      p115LastReqAt = Date.now();
      ticket.resolve();
    }
  } finally {
    p115Draining = false;
    if (p115HighQueue.length > 0 || p115NormalQueue.length > 0) {
      void drainP115Queue();
    }
  }
}

const P115_RISK_ERRNOS = new Set([990001, 990002, 50038, 405, 429]);
const P115_RISK_MSG_RE = /频繁|风控|异常访问|人机验证|安全验证|请稍后再试|too\s*many|rate\s*limit/i;
const P115_COOKIE_EXPIRED_RE = /未登录|重新登录|登录已失效|登录过期|请先登录/i;

type P115AlertKind = 'risk_backoff' | 'cookie_expired';
let p115AlertHook: ((kind: P115AlertKind, detail: string) => void) | null = null;

export function set115AlertHook(fn: (kind: P115AlertKind, detail: string) => void): void {
  p115AlertHook = fn;
}

function emit115Alert(kind: P115AlertKind, detail: string): void {
  try {
    p115AlertHook?.(kind, detail);
  } catch {
    // ignore alert listener failure
  }
}

export function get115RateLimitState(): { backoffRemainingSec: number; riskHits: number } {
  const rem = Math.max(0, Math.ceil((p115BackoffUntil - Date.now()) / 1000));
  return { backoffRemainingSec: rem, riskHits: p115RiskHits };
}

export function reset115RateLimitState(): void {
  p115LastReqAt = 0;
  p115BackoffUntil = 0;
  p115RiskHits = 0;
}

function trigger115RiskBackoff(reason: string): { ok: false; rateLimited: true; error: string } {
  p115RiskHits = Math.min(4, p115RiskHits + 1);
  const cooldownSec = p115RiskHits === 1 ? 60 : p115RiskHits === 2 ? 180 : 600;
  p115BackoffUntil = Date.now() + cooldownSec * 1000;
  const msg = `115 触发风控/限流保护（${reason}），已自动暂停 115 请求 ${cooldownSec} 秒以防封禁`;
  emit115Alert('risk_backoff', msg);
  return {
    ok: false,
    rateLimited: true,
    error: msg,
  };
}

export async function p115FetchJsonGuarded<T extends Record<string, unknown>>(
  url: string,
  init: RequestInit,
  opts?: { minGapMs?: number; priority?: 'high' | 'normal' }
): Promise<{ ok: true; status: number; json: T | null } | { ok: false; rateLimited?: boolean; error: string }> {
  const nowCheck = Date.now();
  if (nowCheck < p115BackoffUntil) {
    const remSec = Math.max(1, Math.ceil((p115BackoffUntil - nowCheck) / 1000));
    return {
      ok: false,
      rateLimited: true,
      error: `115 频率保护冷却中（剩余 ${remSec} 秒），已跳过本次请求以防触发风控`,
    };
  }

  const priority = opts?.priority || p115PriorityStore.getStore() || 'normal';
  const defaultGap = priority === 'high' ? P115_HIGH_GAP_MS : P115_MIN_GAP_MS;
  const gap = Math.max(250, opts?.minGapMs ?? defaultGap);

  await new Promise<void>((resolve) => {
    const ticket: P115QueueTicket = { gap, priority, resolve };
    if (priority === 'high') {
      p115HighQueue.push(ticket);
    } else {
      p115NormalQueue.push(ticket);
    }
    void drainP115Queue();
  });

  // Re-check backoff after waiting in queue in case an earlier queued call tripped risk control
  if (Date.now() < p115BackoffUntil) {
    const remSec = Math.max(1, Math.ceil((p115BackoffUntil - Date.now()) / 1000));
    return {
      ok: false,
      rateLimited: true,
      error: `115 频率保护冷却中（剩余 ${remSec} 秒），已自动中止后续请求`,
    };
  }

  try {
    const res = await fetch(url, init);
    if (res.status === 405 || res.status === 429 || res.status === 503) {
      return trigger115RiskBackoff(`HTTP ${res.status}`);
    }
    const json = (await res.json().catch(() => null)) as T | null;
    if (json) {
      const errno = Number(json.errno ?? json.errNo ?? json.code ?? 0);
      const errText = String(json.error ?? json.error_msg ?? json.message ?? '');
      const stateFlag = json.state;
      if (stateFlag === false && (P115_RISK_ERRNOS.has(errno) || P115_RISK_MSG_RE.test(errText))) {
        return trigger115RiskBackoff(errText || `errno=${errno}`);
      }
    }
    if (res.ok) {
      p115RiskHits = 0;
    }
    return { ok: true, status: res.status, json };
  } catch (err) {
    return { ok: false, error: (err as Error).message };
  }
}

function cookieHashKey(cookie: string): string {
  return crypto.createHash('sha1').update(cookie.trim()).digest('hex').slice(0, 12);
}

async function with115DirLock<T>(lockKey: string, fn: () => Promise<T>): Promise<T> {
  const prev = dirLockChains.get(lockKey) || Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const next = prev.then(() => gate);
  dirLockChains.set(lockKey, next);
  await prev;
  try {
    return await fn();
  } finally {
    release();
    if (dirLockChains.get(lockKey) === next) {
      dirLockChains.delete(lockKey);
    }
  }
}

export interface Cloud115IndexBackend {
  ensureCloud115AccountUid(uid: string): void;
  getCloud115FolderSnapshot(cid: string): {
    syncedAt: number;
    items: Array<{
      fid: string;
      cid: string;
      pickCode: string;
      name: string;
      size: number;
      sha1?: string;
      updatedAt?: number;
    }>;
  } | null;
  replaceCloud115FolderSnapshot(
    cid: string,
    items: Array<{
      fid: string;
      cid: string;
      pickCode: string;
      name: string;
      size: number;
      sha1?: string;
      updatedAt?: number;
    }>,
    relPath?: string
  ): void;
  upsertCloud115Files(
    cid: string,
    items: Array<{
      fid: string;
      cid: string;
      pickCode: string;
      name: string;
      size: number;
      sha1?: string;
      updatedAt?: number;
    }>,
    relPath?: string
  ): void;
  deleteCloud115FilesByFids(fids: string[]): void;
  renameCloud115Files(entries: Array<{ fid: string; newName: string }>): void;
  moveCloud115Files(fids: string[], targetCid: string): void;
  invalidateCloud115Folder(cid: string): void;
  clearCloud115Index(): void;
}

let cloud115IndexBackend: Cloud115IndexBackend | null = null;

export function registerCloud115IndexBackend(backend: Cloud115IndexBackend | null): void {
  cloud115IndexBackend = backend;
}

function extract115UidFromCookie(cookie: string): string {
  const m = String(cookie || '').match(/(?:^|;\s*)UID=([^_;\s]+)/i);
  return m ? m[1].trim() : '';
}

export function clear115DirCache(): void {
  dirCidCache.clear();
  folderFilesCache.clear();
}

export function saveCloud115FolderSnapshot(
  cookie: string,
  cid: string,
  items: P115FileEntry[],
  relPath?: string
): void {
  const cleanCid = String(cid || '').trim();
  if (!cleanCid) return;
  const cacheKey = `${cookieHashKey(cookie)}:${cleanCid}`;
  const now = Date.now();
  if (folderFilesCache.size >= FOLDER_FILES_CACHE_MAX) {
    const oldestKey = folderFilesCache.keys().next().value;
    if (oldestKey) folderFilesCache.delete(oldestKey);
  }
  folderFilesCache.set(cacheKey, { items: [...items], expAt: now + FOLDER_FILES_CACHE_TTL_MS });

  if (cloud115IndexBackend) {
    const uid = extract115UidFromCookie(cookie);
    if (uid) cloud115IndexBackend.ensureCloud115AccountUid(uid);
    const filesOnly = items
      .filter((it) => !it.isDir && it.fid)
      .map((it) => ({
        fid: it.fid,
        cid: cleanCid,
        pickCode: it.pickCode || '',
        name: it.name,
        size: it.size || 0,
        sha1: it.sha1,
        updatedAt: it.updatedAt,
      }));
    cloud115IndexBackend.replaceCloud115FolderSnapshot(cleanCid, filesOnly, relPath);
  }
}

export async function list115FolderFilesCachedReal(
  cookie: string,
  cid: string,
  maxItems = 3000
): Promise<{ ok: boolean; items: P115FileEntry[]; fromCache?: boolean; rateLimited?: boolean; error?: string }> {
  const cleanCid = String(cid || '0').trim() || '0';
  const cacheKey = `${cookieHashKey(cookie)}:${cleanCid}`;
  const now = Date.now();

  // Tier 1: In-memory cache (0 DB, 0 115 API)
  const cached = folderFilesCache.get(cacheKey);
  if (cached && cached.expAt > now) {
    return { ok: true, items: cached.items, fromCache: true };
  }

  // Tier 2: Persistent SQLite 115 SHA-1/file index (survives restarts, 0 115 API)
  if (cloud115IndexBackend) {
    const uid = extract115UidFromCookie(cookie);
    if (uid) cloud115IndexBackend.ensureCloud115AccountUid(uid);
    const snap = cloud115IndexBackend.getCloud115FolderSnapshot(cleanCid);
    if (snap) {
      const dbItems: P115FileEntry[] = snap.items.map((r) => ({
        fid: r.fid,
        cid: r.cid || cleanCid,
        pickCode: r.pickCode,
        name: r.name,
        isDir: false,
        size: r.size,
        sha1: r.sha1,
        updatedAt: r.updatedAt,
      }));
      if (folderFilesCache.size >= FOLDER_FILES_CACHE_MAX) {
        const oldestKey = folderFilesCache.keys().next().value;
        if (oldestKey) folderFilesCache.delete(oldestKey);
      }
      folderFilesCache.set(cacheKey, { items: dbItems, expAt: now + FOLDER_FILES_CACHE_TTL_MS });
      return { ok: true, items: dbItems, fromCache: true };
    }
  }

  // Tier 3: First-ever cold miss for this folder -> fetch from 115 once and persist into SQLite
  const listed = await list115AllFilesReal(cookie, cleanCid, maxItems);
  if (listed.ok) {
    saveCloud115FolderSnapshot(cookie, cleanCid, listed.items);
  }
  return listed;
}

export function mutate115FolderCache(
  cookie: string,
  cid: string,
  delta: { added?: P115FileEntry[]; removedFids?: string[]; relPath?: string }
): void {
  const cleanCid = String(cid || '').trim();
  const cacheKey = `${cookieHashKey(cookie)}:${cleanCid}`;
  const cached = folderFilesCache.get(cacheKey);
  if (cached) {
    let next = cached.items;
    if (delta.removedFids && delta.removedFids.length > 0) {
      const rm = new Set(delta.removedFids.filter(Boolean));
      next = next.filter((it) => !rm.has(it.fid));
    }
    if (delta.added && delta.added.length > 0) {
      next = [...next, ...delta.added];
    }
    cached.items = next;
    cached.expAt = Date.now() + FOLDER_FILES_CACHE_TTL_MS;
  }

  if (cloud115IndexBackend) {
    const uid = extract115UidFromCookie(cookie);
    if (uid) cloud115IndexBackend.ensureCloud115AccountUid(uid);
    if (delta.removedFids && delta.removedFids.length > 0) {
      cloud115IndexBackend.deleteCloud115FilesByFids(delta.removedFids);
    }
    if (delta.added && delta.added.length > 0 && cleanCid) {
      const filesOnly = delta.added
        .filter((it) => !it.isDir)
        .map((it) => ({
          fid: it.fid,
          cid: cleanCid,
          pickCode: it.pickCode || '',
          name: it.name,
          size: it.size || 0,
          sha1: it.sha1,
          updatedAt: it.updatedAt,
        }));
      if (filesOnly.length > 0) {
        cloud115IndexBackend.upsertCloud115Files(cleanCid, filesOnly, delta.relPath);
      }
    }
  }
}

export async function list115FilesReal(
  cookie: string,
  cid: string,
  limit = 200,
  offset = 0
): Promise<{ ok: boolean; items: P115FileEntry[]; total?: number; rateLimited?: boolean; error?: string }> {
  if (!cookie.trim()) return { ok: false, items: [], error: '未配置 115 Cookie' };
  const qs = new URLSearchParams({
    aid: '1',
    cid: String(cid || '0'),
    o: 'user_ptime',
    asc: '0',
    show_dir: '1',
    fc_mix: '0',
    limit: String(limit),
    offset: String(offset),
    natsort: '1',
  });
  const req = await p115FetchJsonGuarded<{
    state?: boolean;
    errno?: number;
    errNo?: number;
    cid?: string | number;
    count?: number;
    error?: string;
    data?: Array<{
      fid?: string;
      cid?: string;
      pc?: string;
      n?: string;
      s?: number;
      sha?: string;
      te?: string | number;
      tp?: string | number;
      t?: string | number;
    }>;
  }>(`https://webapi.115.com/files?${qs.toString()}`, {
    headers: { Cookie: cookie, 'User-Agent': UA_115, Referer: 'https://115.com/' },
    signal: AbortSignal.timeout(20000),
  });

  if (!req.ok) {
    return { ok: false, items: [], rateLimited: req.rateLimited, error: req.error };
  }
  const json = req.json;
  if (!json || !json.state) {
    const errText = String(json?.error || '');
    const errno = Number(json?.errno ?? json?.errNo ?? 0);
    if (errno === 99 || P115_COOKIE_EXPIRED_RE.test(errText)) {
      emit115Alert('cookie_expired', `115 Cookie 可能已过期或失效（${errText || `errno=${errno}`}），请重新扫码登录`);
    }
    return { ok: false, items: [], error: errText || '115 列目录失败（请检查 Cookie 是否有效）' };
  }

  // Anti-root-fallback guard: if cid doesn't exist, 115 silently returns cid=0
  const respCid = json.cid !== undefined && json.cid !== null ? String(json.cid) : '';
  if (cid !== '0' && cid !== '' && respCid !== '' && respCid !== String(cid)) {
    return { ok: false, items: [], error: `115 目录 cid=${cid} 不存在或已失效` };
  }

  const parseTs = (raw: string | number | undefined): number | undefined => {
    if (raw === undefined || raw === null || raw === '') return undefined;
    const num = Number(raw);
    if (Number.isFinite(num) && num > 1_000_000_000) return Math.floor(num);
    const parsed = Date.parse(String(raw));
    if (Number.isFinite(parsed) && parsed > 0) return Math.floor(parsed / 1000);
    return undefined;
  };

  const items: P115FileEntry[] = (json.data || []).map((f) => {
    const isDir = !f.fid;
    const rawSha = typeof f.sha === 'string' ? f.sha.trim().toUpperCase() : '';
    return {
      fid: String(f.fid || f.cid || ''),
      cid: String(f.cid || ''),
      pickCode: String(f.pc || ''),
      name: String(f.n || ''),
      isDir,
      size: Number(f.s || 0),
      sha1: rawSha || undefined,
      updatedAt: parseTs(f.te) ?? parseTs(f.tp) ?? parseTs(f.t),
    };
  });
  return { ok: true, items, total: Number(json.count || items.length) };
}

export async function list115AllFilesReal(
  cookie: string,
  cid: string,
  maxItems = 1000
): Promise<{ ok: boolean; items: P115FileEntry[]; rateLimited?: boolean; error?: string }> {
  const all: P115FileEntry[] = [];
  const pageSize = 200;
  let offset = 0;
  while (all.length < maxItems) {
    const page = await list115FilesReal(cookie, cid, pageSize, offset);
    if (!page.ok) {
      if (page.rateLimited) {
        return { ok: false, items: all, rateLimited: true, error: page.error };
      }
      if (all.length > 0) return { ok: true, items: all };
      return { ok: false, items: [], error: page.error };
    }
    all.push(...page.items);
    const total = page.total ?? all.length;
    if (page.items.length < pageSize || all.length >= total) break;
    offset += pageSize;
  }
  return { ok: true, items: all };
}

export async function list115DirsReal(
  cookie: string,
  cid: string
): Promise<{ ok: boolean; dirs: CloudDirItem[]; error?: string }> {
  const listed = await list115AllFilesReal(cookie, cid, 600);
  if (!listed.ok) return { ok: false, dirs: [], error: listed.error };
  const dirs: CloudDirItem[] = listed.items
    .filter((x) => x.isDir)
    .map((x) => ({ cid: x.fid, name: x.name, count: 0 }));
  return { ok: true, dirs };
}

const DUP_SUFFIX_RE = /\s*[（(](\d+)[)）]$/;

export function stripDuplicateSuffix(name: string): { base: string; isDup: boolean } {
  const trimmed = name.trim();
  const m = trimmed.match(DUP_SUFFIX_RE);
  if (!m) return { base: trimmed, isDup: false };
  const idx = Number(m[1]);
  // Do not treat 4-digit years like "(2024)" as duplicate suffixes; only small counters (1..20)
  if (idx < 1 || idx > 20) return { base: trimmed, isDup: false };
  const base = trimmed.slice(0, m.index).trim();
  return base ? { base, isDup: true } : { base: trimmed, isDup: false };
}

function findMatching115Dir(items: P115FileEntry[], targetName: string): P115FileEntry | undefined {
  const dirs = items.filter((x) => x.isDir);
  const normTarget = targetName.trim().toLowerCase();

  // 1. Exact case-insensitive match
  const exact = dirs.find((x) => x.name.trim().toLowerCase() === normTarget);
  if (exact) return exact;

  // 2. Canonical Season folder equivalence (e.g. "Season 01" == "Season 1")
  const seasonTarget = normTarget.match(/^season\s*0?(\d+)$/i);
  if (seasonTarget) {
    const num = Number(seasonTarget[1]);
    const matchSeason = dirs.find((x) => {
      const m = x.name.trim().match(/^season\s*0?(\d+)$/i);
      return m && Number(m[1]) === num;
    });
    if (matchSeason) return matchSeason;
  }

  // 3. Same {tmdb-XXXXX} folder match (preferring canonical folder without "(1)" suffix)
  const tmdbTarget = normTarget.match(/\{tmdb-(\d+)\}/i);
  if (tmdbTarget) {
    const tmdbTag = `{tmdb-${tmdbTarget[1]}}`;
    const sameTmdb = dirs.filter((x) => x.name.toLowerCase().includes(tmdbTag));
    if (sameTmdb.length > 0) {
      return sameTmdb.find((x) => !stripDuplicateSuffix(x.name).isDup) || sameTmdb[0];
    }
  }

  return undefined;
}

export async function mkdir115Real(
  cookie: string,
  parentCid: string,
  folderName: string
): Promise<{ ok: boolean; cid?: string; error?: string }> {
  const name = folderName.trim().replace(/[/\\:*?"<>|]/g, '_');
  if (!cookie.trim() || !name) return { ok: false, error: '参数不足' };

  const cHash = cookieHashKey(cookie);
  const lockKey = `${cHash}:${parentCid}`;
  const cacheKey = `${cHash}:${parentCid}:${name.toLowerCase()}`;

  return with115DirLock(lockKey, async () => {
    const cached = dirCidCache.get(cacheKey);
    if (cached && Date.now() < cached.expAt) {
      return { ok: true, cid: cached.cid };
    }

    // Paginated scan to ensure we never miss existing folders when >200 items exist
    const existing = await list115AllFilesReal(cookie, parentCid, 1000);
    if (!existing.ok && existing.rateLimited) {
      return { ok: false, error: existing.error };
    }
    if (existing.ok) {
      const found = findMatching115Dir(existing.items, name);
      if (found) {
        dirCidCache.set(cacheKey, { cid: found.fid, expAt: Date.now() + 10 * 60 * 1000 });
        return { ok: true, cid: found.fid };
      }
    }

    const req = await p115FetchJsonGuarded<{
      state?: boolean;
      errno?: number;
      cid?: string;
      file_id?: string;
      file_name?: string;
      cname?: string;
      error?: string;
      data?: { cid?: string; file_id?: string; file_name?: string; cname?: string };
    }>('https://webapi.115.com/files/add', {
      method: 'POST',
      headers: {
        Cookie: cookie,
        'User-Agent': UA_115,
        'Content-Type': 'application/x-www-form-urlencoded',
        Referer: `https://115.com/?cid=${parentCid}`,
      },
      body: new URLSearchParams({ cname: name, pid: String(parentCid) }),
      signal: AbortSignal.timeout(20000),
    });

    if (!req.ok) {
      return { ok: false, error: req.error };
    }
    const json = req.json;

    const createdCid = json?.cid || json?.file_id || json?.data?.cid || json?.data?.file_id;
    const createdName = String(
      json?.file_name || json?.cname || json?.data?.file_name || json?.data?.cname || ''
    ).trim();

    // Guard against 115 silently auto-suffixing "(1)" when a race/index-lag duplicate happened
    if (createdCid && createdName && stripDuplicateSuffix(createdName).isDup && !stripDuplicateSuffix(name).isDup) {
      await sleep(700);
      const recheck = await list115AllFilesReal(cookie, parentCid, 1000);
      if (recheck.ok) {
        const canonical = findMatching115Dir(
          recheck.items.filter((x) => x.fid !== String(createdCid)),
          name
        );
        if (canonical) {
          // Remove the newly created empty "(1)" duplicate and reuse canonical folder
          await delete115Real(cookie, [String(createdCid)]);
          dirCidCache.set(cacheKey, { cid: canonical.fid, expAt: Date.now() + 10 * 60 * 1000 });
          return { ok: true, cid: canonical.fid };
        }
      }
    }

    if (createdCid) {
      dirCidCache.set(cacheKey, { cid: String(createdCid), expAt: Date.now() + 10 * 60 * 1000 });
      return { ok: true, cid: String(createdCid) };
    }

    // Race / errno=20004 ("该目录名称已存在") fallback: wait briefly for 115 index & re-list
    await sleep(700);
    const recheck = await list115AllFilesReal(cookie, parentCid, 1000);
    if (recheck.ok) {
      const found = findMatching115Dir(recheck.items, name);
      if (found) {
        dirCidCache.set(cacheKey, { cid: found.fid, expAt: Date.now() + 10 * 60 * 1000 });
        return { ok: true, cid: found.fid };
      }
    }
    return { ok: false, error: json?.error || `创建目录 ${name} 失败` };
  });
}

export async function ensure115PathReal(
  cookie: string,
  rootCid: string,
  segments: string[]
): Promise<{ ok: boolean; cid?: string; error?: string }> {
  let currentCid = rootCid;
  for (const seg of segments.filter((s) => s.trim() !== '')) {
    const mk = await mkdir115Real(cookie, currentCid, seg);
    if (!mk.ok || !mk.cid) {
      return { ok: false, error: mk.error || `无法创建路径段 ${seg}` };
    }
    currentCid = mk.cid;
  }
  return { ok: true, cid: currentCid };
}

export async function batchRename115Real(
  cookie: string,
  entries: Array<{ fid: string; newName: string }>,
  refererCid = '0'
): Promise<{ ok: boolean; count: number; rateLimited?: boolean; error?: string }> {
  if (!cookie.trim() || entries.length === 0) return { ok: true, count: 0 };
  let renamed = 0;
  for (let i = 0; i < entries.length; i += 40) {
    const chunk = entries.slice(i, i + 40);
    const body = new URLSearchParams();
    for (const item of chunk) {
      if (!item.fid || !item.newName.trim()) continue;
      body.set(`files_new_name[${item.fid}]`, item.newName.trim().slice(0, 120));
    }
    const req = await p115FetchJsonGuarded<{ state?: boolean; error?: string }>(
      'https://webapi.115.com/files/batch_rename',
      {
        method: 'POST',
        headers: {
          Cookie: cookie,
          'User-Agent': UA_115,
          'Content-Type': 'application/x-www-form-urlencoded',
          Referer: `https://115.com/?cid=${refererCid}`,
        },
        body,
        signal: AbortSignal.timeout(25000),
      }
    );
    if (!req.ok) {
      return { ok: false, count: renamed, rateLimited: req.rateLimited, error: req.error };
    }
    if (!req.json?.state) {
      return { ok: false, count: renamed, error: req.json?.error || '115 批量重命名失败' };
    }
    renamed += chunk.length;
  }
  if (renamed > 0) {
    // Incrementally update renamed filenames in both SQLite index and in-memory cache
    cloud115IndexBackend?.renameCloud115Files(entries);
    const renameMap = new Map(entries.map((e) => [String(e.fid), e.newName.trim()]));
    for (const cached of folderFilesCache.values()) {
      for (const it of cached.items) {
        const nextName = renameMap.get(it.fid);
        if (nextName) it.name = nextName;
      }
    }
  }
  return { ok: true, count: renamed };
}

export async function rename115Real(
  cookie: string,
  fid: string,
  newName: string,
  refererCid = '0'
): Promise<{ ok: boolean; rateLimited?: boolean; error?: string }> {
  if (!cookie.trim() || !fid || !newName.trim()) return { ok: false, error: '参数不足' };
  const res = await batchRename115Real(cookie, [{ fid, newName }], refererCid);
  return { ok: res.ok, rateLimited: res.rateLimited, error: res.error };
}

export async function move115Real(
  cookie: string,
  fids: string[],
  targetPid: string
): Promise<{ ok: boolean; rateLimited?: boolean; error?: string }> {
  if (!cookie.trim() || fids.length === 0 || !targetPid) return { ok: false, error: '参数不足' };
  for (let i = 0; i < fids.length; i += 40) {
    const chunk = fids.slice(i, i + 40);
    const body = new URLSearchParams({ pid: String(targetPid) });
    chunk.forEach((fid, idx) => body.set(`fid[${idx}]`, String(fid)));
    const req = await p115FetchJsonGuarded<{ state?: boolean; error?: string }>(
      'https://webapi.115.com/files/move',
      {
        method: 'POST',
        headers: {
          Cookie: cookie,
          'User-Agent': UA_115,
          'Content-Type': 'application/x-www-form-urlencoded',
          Referer: `https://115.com/?cid=${targetPid}`,
        },
        body,
        signal: AbortSignal.timeout(30000),
      }
    );
    if (!req.ok) {
      return { ok: false, rateLimited: req.rateLimited, error: req.error };
    }
    if (!req.json?.state) {
      return { ok: false, error: req.json?.error || '115 移动文件失败' };
    }
  }
  // Incrementally update moved file folder IDs in SQLite & remove from old memory folder caches
  cloud115IndexBackend?.moveCloud115Files(fids, targetPid);
  const movedSet = new Set(fids.map(String));
  const targetSuffix = `:${String(targetPid)}`;
  for (const [k, cached] of folderFilesCache.entries()) {
    if (!k.endsWith(targetSuffix)) {
      cached.items = cached.items.filter((it) => !movedSet.has(it.fid));
    }
  }
  return { ok: true };
}

export async function delete115Real(
  cookie: string,
  fids: string[]
): Promise<{ ok: boolean; rateLimited?: boolean; error?: string }> {
  if (!cookie.trim() || fids.length === 0) return { ok: false, error: '参数不足' };
  for (let i = 0; i < fids.length; i += 40) {
    const chunk = fids.slice(i, i + 40);
    const body = new URLSearchParams();
    chunk.forEach((fid, idx) => body.set(`fid[${idx}]`, String(fid)));
    const req = await p115FetchJsonGuarded<{ state?: boolean; error?: string }>(
      'https://webapi.115.com/rb/delete',
      {
        method: 'POST',
        headers: {
          Cookie: cookie,
          'User-Agent': UA_115,
          'Content-Type': 'application/x-www-form-urlencoded',
          Referer: 'https://115.com/',
        },
        body,
        signal: AbortSignal.timeout(30000),
      }
    );
    if (!req.ok) {
      return { ok: false, rateLimited: req.rateLimited, error: req.error };
    }
    if (!req.json?.state) {
      return { ok: false, error: req.json?.error || '115 删除失败' };
    }
  }
  // Incrementally remove deleted fids (and deleted folder cids) from SQLite & memory caches
  cloud115IndexBackend?.deleteCloud115FilesByFids(fids);
  const delSet = new Set(fids.map(String));
  for (const [k, cached] of folderFilesCache.entries()) {
    const cidPart = k.split(':').pop() || '';
    if (delSet.has(cidPart)) {
      folderFilesCache.delete(k);
    } else {
      cached.items = cached.items.filter((it) => !delSet.has(it.fid));
    }
  }
  return { ok: true };
}

export async function cloud115OfflineAddReal(
  cookie: string,
  url: string,
  targetCid: string
): Promise<{ ok: boolean; msg: string }> {
  if (!cookie.trim()) return { ok: false, msg: '未配置 115 Cookie' };
  try {
    const res = await fetch('https://115.com/web/lixian/?ct=lixian&ac=add_task_urls', {
      method: 'POST',
      headers: {
        Cookie: cookie,
        'User-Agent': UA_115,
        'Content-Type': 'application/x-www-form-urlencoded',
        Referer: 'https://115.com/',
      },
      body: new URLSearchParams({ url, wp_path_id: String(targetCid) }),
      signal: AbortSignal.timeout(30000),
    });
    const json = (await res.json().catch(() => null)) as {
      state?: boolean;
      error_msg?: string;
      result?: Array<{ state?: boolean; info_hash?: string; error_msg?: string }>;
    } | null;
    if (json?.state) {
      const r0 = json.result?.[0];
      if (!r0 || r0.state) {
        return { ok: true, msg: `115 云下载任务已添加${r0?.info_hash ? ` (${r0.info_hash.slice(0, 12)})` : ''}` };
      }
      return { ok: false, msg: r0.error_msg || '115 云下载任务添加失败' };
    }
    return { ok: false, msg: json?.error_msg || '115 云下载接口返回失败' };
  } catch (err) {
    return { ok: false, msg: (err as Error).message };
  }
}

/**
 * Full real 115 pipeline:
 * 1) Snapshot cdir_cid before receive
 * 2) POST webapi.115.com/share/receive
 * 3) Wait up to 12s for newly landed items (diff vs before-snapshot)
 * 4) Recursively unpack multi-season/nested wrapper folders so raw folders are never moved to cause "(1)" dupes
 * 5) Rename video files to TMDB canonical names via files/batch_rename
 * 6) Ensure 4-category + region + Show (Year) {tmdb-id} [+ Season XX] under library_root_cid (locked & deduplicated)
 * 7) Move renamed items into the final library directory & write .strm
 */
function extractSubtitleLangAndExt(subFileName: string): { stem: string; suffix: string } {
  const extMatch = subFileName.match(/(\.(?:ass|srt|ssa|sub|sup|vtt))$/i);
  if (!extMatch) return { stem: subFileName, suffix: '.srt' };
  const ext = extMatch[1].toLowerCase();
  const baseNoExt = subFileName.slice(0, subFileName.length - ext.length);
  const langMatch = baseNoExt.match(
    /(\.(?:zh|chs|cht|sc|tc|zh-cn|zh-tw|zh-hans|zh-hant|cn|en|eng|jp|jpn|ja|ko|kor|bi|bilingual|简体|繁体|简繁|双语|特效))$/i
  );
  if (langMatch) {
    return {
      stem: baseNoExt.slice(0, baseNoExt.length - langMatch[1].length),
      suffix: `${langMatch[1]}${ext}`,
    };
  }
  return { stem: baseNoExt, suffix: ext };
}

export function extractEpisodeKeyFromFile(name: string, mediaType: MediaType): string | null {
  if (mediaType === 'movie') return 'movie';
  const m = name.match(/\bS(\d{1,2})E(\d{1,4})\b/i);
  if (m) return `S${Number(m[1])}E${Number(m[2])}`;
  return null;
}

const FILE_DUP_SUFFIX_RE = /\s*[（(](\d{1,2})[)）]$/;

const MEDIA_OR_STRM_EXT_RE = /\.(mkv|mp4|avi|ts|m2ts|mov|wmv|flv|webm|iso|rmvb|strm|ass|srt|ssa|sub|sup|vtt)$/i;

/**
 * Parses a video or .strm filename to detect 115/OS auto-appended "(1)", "(2)" duplicate suffixes
 * right before the file extension (without misclassifying 4-digit years like "(2019)").
 */
export function stripFileDuplicateSuffix(fileName: string): {
  canonicalStem: string;
  ext: string;
  isDup: boolean;
  dupIndex: number;
} {
  const trimmed = String(fileName || '').trim();
  const extMatch = trimmed.match(MEDIA_OR_STRM_EXT_RE);
  const ext = extMatch ? extMatch[0] : '';
  let stem = ext ? trimmed.slice(0, trimmed.length - ext.length) : trimmed;
  let isDup = false;
  let dupIndex = 0;

  // Strip one or more trailing "(1)".."(99)" counters
  for (let i = 0; i < 4; i++) {
    const m = stem.match(FILE_DUP_SUFFIX_RE);
    if (!m) break;
    const idx = Number(m[1]);
    if (idx < 1 || idx > 99) break;
    const nextStem = stem.slice(0, m.index).trim();
    if (!nextStem) break;
    if (!isDup) dupIndex = idx;
    isDup = true;
    stem = nextStem;
  }

  return {
    canonicalStem: stem.toLowerCase(),
    ext: ext.toLowerCase(),
    isDup,
    dupIndex,
  };
}

export interface DuplicateEpisodeDeletion {
  candidate: P115FileEntry;
  best: P115FileEntry;
  epKey: string;
  reason: 'exact_sha1' | 'exact_suffix_copy' | 'lower_quality';
  bestRank: number;
  candRank: number;
}

/**
 * Pure duplicate selector for 115 folder videos:
 * 1) ALWAYS flags exact same-SHA1 duplicates (keeping the clean un-suffixed original filename first).
 * 2) ALWAYS flags "(n)" auto-suffixed exact copies of the same canonical filename & ~identical size.
 * 3) Optionally (when deleteLowerQuality=true) flags strictly lower-quality or <85% size same-episode versions.
 *    When deleteLowerQuality=false, genuine multi-version files (e.g., 4K + 1080P with different SHA-1) are preserved.
 */
export function select115DuplicateEpisodeDeletions(
  videos: P115FileEntry[],
  mediaType: MediaType,
  opts?: { deleteLowerQuality?: boolean }
): DuplicateEpisodeDeletion[] {
  if (videos.length < 2) return [];
  const deleteLowerQuality = opts?.deleteLowerQuality !== false;
  const deletions: DuplicateEpisodeDeletion[] = [];
  const deletedFids = new Set<string>();

  const scoreItem = (f: P115FileEntry) => ({
    file: f,
    rank: computeQualityRank(extractReleaseTags(f.name)),
    dup: stripFileDuplicateSuffix(f.name),
  });

  // Sort comparator for identical-content (same SHA-1) files: ALWAYS keep the clean un-suffixed original first!
  const compareSameContent = (
    a: ReturnType<typeof scoreItem>,
    b: ReturnType<typeof scoreItem>
  ): number => {
    if (a.dup.isDup !== b.dup.isDup) return a.dup.isDup ? 1 : -1;
    if (a.dup.dupIndex !== b.dup.dupIndex) return a.dup.dupIndex - b.dup.dupIndex;
    if (b.rank !== a.rank) return b.rank - a.rank;
    if (a.file.name.length !== b.file.name.length) return a.file.name.length - b.file.name.length;
    const ta = a.file.updatedAt ?? Number.MAX_SAFE_INTEGER;
    const tb = b.file.updatedAt ?? Number.MAX_SAFE_INTEGER;
    if (ta !== tb) return ta - tb;
    return a.file.name.localeCompare(b.file.name);
  };

  // Pass 1: Exact same-SHA1 duplicates anywhere in this folder (even if filename lacks SxxExx)
  const shaGroups = new Map<string, P115FileEntry[]>();
  for (const v of videos) {
    const sha = (v.sha1 || '').trim().toUpperCase();
    if (!sha) continue;
    const arr = shaGroups.get(sha) || [];
    arr.push(v);
    shaGroups.set(sha, arr);
  }
  for (const list of shaGroups.values()) {
    if (list.length < 2) continue;
    const scored = list.map(scoreItem).sort(compareSameContent);
    const best = scored[0];
    const epKey = extractEpisodeKeyFromFile(best.file.name, mediaType) || best.dup.canonicalStem;
    for (const cand of scored.slice(1)) {
      deletedFids.add(cand.file.fid);
      deletions.push({
        candidate: cand.file,
        best: best.file,
        epKey,
        reason: 'exact_sha1',
        bestRank: best.rank,
        candRank: cand.rank,
      });
    }
  }

  // Pass 2: Episode-grouped duplicates on remaining videos (catches missing-SHA1 "(n)" copies + lower-quality upgrades)
  const remaining = videos.filter((v) => !deletedFids.has(v.fid));
  const groups = new Map<string, P115FileEntry[]>();
  for (const v of remaining) {
    const key = extractEpisodeKeyFromFile(v.name, mediaType);
    if (!key) continue;
    const list = groups.get(key) || [];
    list.push(v);
    groups.set(key, list);
  }

  for (const [epKey, list] of groups.entries()) {
    if (list.length < 2) continue;
    const scored = list.map(scoreItem);
    scored.sort((a, b) => {
      if (b.rank !== a.rank) return b.rank - a.rank;
      const maxSize = Math.max(a.file.size, b.file.size);
      const sizeSimilar = maxSize === 0 || Math.abs(a.file.size - b.file.size) <= maxSize * 0.02;
      if (a.dup.canonicalStem === b.dup.canonicalStem && sizeSimilar) {
        return compareSameContent(a, b);
      }
      if (!sizeSimilar) return b.file.size - a.file.size;
      if (a.dup.isDup !== b.dup.isDup) return a.dup.isDup ? 1 : -1;
      if (a.dup.dupIndex !== b.dup.dupIndex) return a.dup.dupIndex - b.dup.dupIndex;
      return b.file.size - a.file.size || a.file.name.length - b.file.name.length;
    });

    const best = scored[0];
    const kept = [best];

    for (const cand of scored.slice(1)) {
      if (deletedFids.has(cand.file.fid)) continue;

      // Exact "(n)" auto-suffixed duplicate of any kept file with same canonical stem & ~identical size
      const sameStemKeeper = kept.find((k) => {
        if (k.dup.canonicalStem !== cand.dup.canonicalStem) return false;
        const maxS = Math.max(k.file.size, cand.file.size);
        return maxS === 0 || Math.abs(k.file.size - cand.file.size) <= maxS * 0.02;
      });
      if (sameStemKeeper && (cand.dup.isDup || !sameStemKeeper.dup.isDup)) {
        deletedFids.add(cand.file.fid);
        deletions.push({
          candidate: cand.file,
          best: sameStemKeeper.file,
          epKey,
          reason: 'exact_suffix_copy',
          bestRank: sameStemKeeper.rank,
          candRank: cand.rank,
        });
        continue;
      }

      // Same-rank "(n)" duplicate with nearly identical size (<= 5% diff)
      const bestMaxS = Math.max(best.file.size, cand.file.size);
      const nearSameSize = bestMaxS === 0 || Math.abs(best.file.size - cand.file.size) <= bestMaxS * 0.05;
      if (cand.dup.isDup && cand.rank === best.rank && nearSameSize) {
        deletedFids.add(cand.file.fid);
        deletions.push({
          candidate: cand.file,
          best: best.file,
          epKey,
          reason: 'exact_suffix_copy',
          bestRank: best.rank,
          candRank: cand.rank,
        });
        continue;
      }

      // Lower-quality or significantly smaller duplicate (only when deleteLowerQuality is enabled)
      if (
        deleteLowerQuality &&
        (cand.rank < best.rank ||
          (cand.rank === best.rank && best.file.size > 0 && cand.file.size < best.file.size * 0.85))
      ) {
        deletedFids.add(cand.file.fid);
        deletions.push({
          candidate: cand.file,
          best: best.file,
          epKey,
          reason: 'lower_quality',
          bestRank: best.rank,
          candRank: cand.rank,
        });
        continue;
      }

      kept.push(cand);
    }
  }

  return deletions;
}

/**
 * Pre-move deduplication gate: compares incoming staged items against live files already
 * sitting in the target 115 folder so already-archived episodes/identical SHA-1 files are
 * never moved in to trigger 115 "(1)" "(2)" filename collisions.
 */
export function classifyIncomingAgainstExisting115Folder<
  T extends { file: P115FileEntry; finalName: string; isVideo: boolean },
>(
  incomingItems: T[],
  existingFiles: P115FileEntry[],
  mediaType: MediaType
): { keepItems: T[]; skipItems: T[]; skippedVideoCount: number } {
  const existingVideos = existingFiles.filter((f) => !f.isDir && VIDEO_EXT_RE.test(f.name));
  const seenSha1 = new Set<string>();
  const seenStemMaxSize = new Map<string, { size: number; sha1: string }>();
  const seenEpBest = new Map<string, { rank: number; size: number; sha1: string }>();

  const registerVideo = (name: string, size: number, sha1Raw?: string) => {
    const sha1 = (sha1Raw || '').trim().toUpperCase();
    if (sha1) seenSha1.add(sha1);
    const stem = stripFileDuplicateSuffix(name).canonicalStem;
    const prevStem = seenStemMaxSize.get(stem);
    if (!prevStem || size > prevStem.size) {
      seenStemMaxSize.set(stem, { size, sha1 });
    }
    const epKey = extractEpisodeKeyFromFile(name, mediaType);
    if (epKey) {
      const rank = computeQualityRank(extractReleaseTags(name));
      const prev = seenEpBest.get(epKey);
      if (!prev || rank > prev.rank || (rank === prev.rank && size > prev.size)) {
        seenEpBest.set(epKey, { rank, size, sha1 });
      }
    }
  };

  for (const ex of existingVideos) {
    registerVideo(ex.name, ex.size, ex.sha1);
  }

  const keepItems: T[] = [];
  const skipItems: T[] = [];
  const skippedVideoStems = new Set<string>();
  const keptVideoStems = new Set<string>();
  let skippedVideoCount = 0;

  // Evaluate videos first so companion subtitles inherit the same keep/skip decision
  for (const item of incomingItems) {
    if (!item.isVideo) continue;
    const sha1 = (item.file.sha1 || '').trim().toUpperCase();
    const stem = stripFileDuplicateSuffix(item.finalName).canonicalStem;
    const epKey = extractEpisodeKeyFromFile(item.finalName, mediaType);
    const rank = computeQualityRank(extractReleaseTags(item.finalName));
    const size = item.file.size || 0;

    let shouldSkip = false;
    // 1. Exact same content SHA-1 already present in target folder (or earlier in this batch)
    if (sha1 && seenSha1.has(sha1)) {
      shouldSkip = true;
    }
    // 2. Exact same target filename stem already present (unless strictly larger >1.15x different-content upgrade)
    if (!shouldSkip) {
      const prevStem = seenStemMaxSize.get(stem);
      if (prevStem) {
        const isSignificantUpgrade =
          prevStem.size > 0 && size > prevStem.size * 1.15 && (!sha1 || sha1 !== prevStem.sha1);
        if (!isSignificantUpgrade) {
          shouldSkip = true;
        }
      }
    }
    // 3. Same episode already present at equal or higher quality (still allows strictly higher quality / >1.15x upgrade)
    if (!shouldSkip && epKey) {
      const prevEp = seenEpBest.get(epKey);
      if (prevEp) {
        if (rank < prevEp.rank) {
          shouldSkip = true;
        } else if (rank === prevEp.rank) {
          const isSignificantUpgrade =
            prevEp.size > 0 && size > prevEp.size * 1.15 && (!sha1 || sha1 !== prevEp.sha1);
          if (!isSignificantUpgrade) {
            shouldSkip = true;
          }
        }
      }
    }

    if (shouldSkip) {
      skipItems.push(item);
      skippedVideoStems.add(stem);
      skippedVideoCount += 1;
    } else {
      keepItems.push(item);
      keptVideoStems.add(stem);
      registerVideo(item.finalName, size, sha1);
    }
  }

  // Evaluate companion subtitles
  const existingSubNames = new Set(
    existingFiles
      .filter((f) => !f.isDir && SUBTITLE_EXT_RE.test(f.name))
      .map((f) => f.name.trim().toLowerCase())
  );
  for (const item of incomingItems) {
    if (item.isVideo) continue;
    const subLower = item.finalName.trim().toLowerCase();
    const { stem: subStemRaw } = extractSubtitleLangAndExt(item.finalName);
    const subStem = stripFileDuplicateSuffix(subStemRaw).canonicalStem;
    if (existingSubNames.has(subLower) || (skippedVideoStems.has(subStem) && !keptVideoStems.has(subStem))) {
      skipItems.push(item);
    } else {
      keepItems.push(item);
      existingSubNames.add(subLower);
    }
  }

  return { keepItems, skipItems, skippedVideoCount };
}

/**
 * Scans a target 115 folder for duplicate episodes (or duplicate movie files):
 * - ALWAYS removes exact same-SHA1 and "(n)" auto-suffixed copies (keeping the clean un-suffixed original).
 * - When deleteLowerQuality is true, ALSO moves older lower-quality duplicates to 115 Recycle Bin.
 * - Optionally cleans matching local .strm files immediately so no dangling duplicate .strm remains.
 */
export async function clean115DuplicateEpisodesInFolderReal(
  cookie: string,
  folderCid: string,
  mediaType: MediaType,
  opts?: {
    deleteLowerQuality?: boolean;
    strmDir?: string;
    relativeSegments?: string[];
    prelistedItems?: P115FileEntry[];
  }
): Promise<{
  ok: boolean;
  removed: number;
  exactRemoved: number;
  lowerQualityRemoved: number;
  removedNames: string[];
  removedFids: string[];
  error?: string;
}> {
  let sourceItems = opts?.prelistedItems;
  if (!sourceItems) {
    const listed = await list115AllFilesReal(cookie, folderCid, 3000);
    if (!listed.ok) {
      return {
        ok: false,
        removed: 0,
        exactRemoved: 0,
        lowerQualityRemoved: 0,
        removedNames: [],
        removedFids: [],
        error: listed.error,
      };
    }
    sourceItems = listed.items;
  }

  let videos = sourceItems.filter((x) => !x.isDir && VIDEO_EXT_RE.test(x.name));
  if (videos.length < 2) {
    return {
      ok: true,
      removed: 0,
      exactRemoved: 0,
      lowerQualityRemoved: 0,
      removedNames: [],
      removedFids: [],
    };
  }

  let deletions = select115DuplicateEpisodeDeletions(videos, mediaType, {
    deleteLowerQuality: opts?.deleteLowerQuality ?? true,
  });
  if (deletions.length === 0) {
    return {
      ok: true,
      removed: 0,
      exactRemoved: 0,
      lowerQualityRemoved: 0,
      removedNames: [],
      removedFids: [],
    };
  }

  // Only fall back to a live 115 list call if a candidate slated for deletion lacks a real numeric fid (e.g. synthetic rapid:... entry)
  if (opts?.prelistedItems && deletions.some((d) => !/^\d+$/.test(d.candidate.fid || ''))) {
    const listed = await list115AllFilesReal(cookie, folderCid, 3000);
    if (!listed.ok) {
      return {
        ok: false,
        removed: 0,
        exactRemoved: 0,
        lowerQualityRemoved: 0,
        removedNames: [],
        removedFids: [],
        error: listed.error,
      };
    }
    saveCloud115FolderSnapshot(cookie, folderCid, listed.items);
    videos = listed.items.filter((x) => !x.isDir && VIDEO_EXT_RE.test(x.name));
    deletions = select115DuplicateEpisodeDeletions(videos, mediaType, {
      deleteLowerQuality: opts?.deleteLowerQuality ?? true,
    });
    if (deletions.length === 0) {
      return {
        ok: true,
        removed: 0,
        exactRemoved: 0,
        lowerQualityRemoved: 0,
        removedNames: [],
        removedFids: [],
      };
    }
  }

  const toDeleteFids = deletions.map((d) => d.candidate.fid).filter((fid) => /^\d+$/.test(fid || ''));
  if (toDeleteFids.length === 0) {
    return {
      ok: true,
      removed: 0,
      exactRemoved: 0,
      lowerQualityRemoved: 0,
      removedNames: [],
      removedFids: [],
    };
  }
  const removedNames = deletions.map((d) => d.candidate.name);
  const exactRemoved = deletions.filter((d) => d.reason !== 'lower_quality').length;
  const lowerQualityRemoved = deletions.length - exactRemoved;

  const del = await delete115Real(cookie, toDeleteFids);
  if (!del.ok) {
    return {
      ok: false,
      removed: 0,
      exactRemoved: 0,
      lowerQualityRemoved: 0,
      removedNames: [],
      removedFids: [],
      error: del.error,
    };
  }

  mutate115FolderCache(cookie, folderCid, { removedFids: toDeleteFids });

  if (opts?.strmDir && opts?.relativeSegments) {
    removeStrmFilesInFolder({
      strmRoot: opts.strmDir,
      relativeSegments: opts.relativeSegments,
      removedFileNames: removedNames,
      removedFids: toDeleteFids,
    });
  }

  return {
    ok: true,
    removed: toDeleteFids.length,
    exactRemoved,
    lowerQualityRemoved,
    removedNames,
    removedFids: toDeleteFids,
  };
}

/**
 * Full real 115 pipeline:
 * 1) Snapshot cdir_cid before receive
 * 2) POST webapi.115.com/share/receive
 * 3) Wait up to 12s for newly landed items (diff vs before-snapshot)
 * 4) Recursively unpack multi-season/nested wrapper folders (videos + companion subtitles)
 * 5) Rename video & subtitle files to TMDB canonical names via files/batch_rename
 * 6) Ensure 4-category + region + Show (Year) {tmdb-id} [+ Season XX] under library_root_cid (locked & deduplicated)
 * 7) Move renamed items into the final library directory, optionally clean lower-quality dupes, & write .strm + manifest
 */
export async function receiveAndArchive115Real(params: {
  cookie: string;
  shareUrl: string;
  sharePw?: string;
  stagingCid: string;
  libraryRootCid: string;
  sourceSubId?: number;
  title: string;
  year: string;
  tmdbId: number;
  mediaType: MediaType;
  genres: string[];
  region: MediaRegion;
  categoryOverride?: MediaCategory | '';
  alias?: string;
  overview?: string;
  seasonMap?: TmdbSeasonInfo[];
  allSubs?: Subscription[];
  customReplaceRules?: Array<[string, string]>;
  shareNote?: string;
  categoryDirs: { movie: string; tv: string; anime: string; documentary: string };
  upgradeDeleteOld?: boolean;
  allowUpgradeDoneSubs?: boolean;
  hasCrossFormatCounterpart?: boolean;
  counterpartYear?: string;
  strmConfig?: {
    enable: boolean;
    dir: string;
    baseUrl: string;
    secret: string;
  };
  trialOnly?: boolean;
  onVideosReady?: (info: {
    showDirName: string;
    archivePath: string;
    tempCloudCid?: string;
    videos: Array<{
      fid: string;
      pickCode: string;
      finalName: string;
      seasonDir?: string;
    }>;
  }) => Promise<void> | void;
}): Promise<{
  ok: boolean;
  receivedCount: number;
  renamedFiles: Array<{ oldName: string; newName: string }>;
  archivedWorks?: ArchivedWorkReceipt[];
  strmGenerated: number;
  upgradedCleaned?: number;
  skippedExistingCount?: number;
  junkCleaned?: number;
  excludedCount?: number;
  routedOtherCount?: number;
  discoveredSeries?: DiscoveredSeriesCandidate[];
  finalCid?: string;
  archivePath?: string;
  archivedFids?: string[];
  formalStrmRelPaths?: string[];
  tempCloudCid?: string;
  tempCloudFids?: string[];
  msg: string;
}> {
  const parsed = parse115ShareUrl(params.shareUrl);
  if (!parsed) {
    return { ok: false, receivedCount: 0, renamedFiles: [], strmGenerated: 0, msg: '无法解析 115 分享码' };
  }
  const pw = params.sharePw?.trim() || parsed.pw || '';

  active115ReceiveCount += 1;
  try {
    // 1. Create an isolated temp subfolder under stagingCid so 115 never blocks re-receiving
    //    previously transferred shares ("你已经转存过该文件") and cleanup stays 100% isolated.
    let rxCid = '';
    let receiveTargetCid = params.stagingCid;
    let beforeFids: Set<string> | null = null;

    const rxPrefix = params.trialOnly ? '_cs_try_' : '_cs_rx_';
    const rxFolderName = `${rxPrefix}${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    const rxMk = await mkdir115Real(params.cookie, params.stagingCid, rxFolderName);
    if (rxMk.ok && rxMk.cid) {
      rxCid = rxMk.cid;
      receiveTargetCid = rxMk.cid;
    } else {
      // Fallback: receive directly into stagingCid with before-snapshot diff
      const beforeRes = await list115AllFilesReal(params.cookie, params.stagingCid, 400);
      if (!beforeRes.ok) {
        return {
          ok: false,
          receivedCount: 0,
          renamedFiles: [],
          strmGenerated: 0,
          msg: `读取 115 暂存目录失败：${beforeRes.error}`,
        };
      }
      beforeFids = new Set(beforeRes.items.map((x) => x.fid));
    }

    // 2. Receive share into receiveTargetCid (guarded by global 115 rate limiter)
    const recvReq = await p115FetchJsonGuarded<{
      state?: boolean;
      error?: string;
      errno?: number;
    }>('https://webapi.115.com/share/receive', {
      method: 'POST',
      headers: {
        Cookie: params.cookie,
        'User-Agent': UA_115,
        'Content-Type': 'application/x-www-form-urlencoded',
        Referer: 'https://115.com/',
      },
      body: new URLSearchParams({
        share_code: parsed.code,
        receive_code: pw,
        cid: String(receiveTargetCid),
      }),
      signal: AbortSignal.timeout(45000),
    });

    if (!recvReq.ok || !recvReq.json?.state) {
      if (rxCid) {
        await delete115Real(params.cookie, [rxCid]);
      }
      return {
        ok: false,
        receivedCount: 0,
        renamedFiles: [],
        strmGenerated: 0,
        msg: `115 转存失败：${!recvReq.ok ? recvReq.error : recvReq.json?.error || `errno=${recvReq.json?.errno ?? 'unknown'}`}`,
      };
    }

    // 3. Wait for newly received files/folders (max 12s)
    let landed: P115FileEntry[] = [];
    for (let i = 0; i < 6; i++) {
      await sleep(2000);
      const afterRes = await list115AllFilesReal(params.cookie, receiveTargetCid, 400);
      if (!afterRes.ok) {
        if (afterRes.rateLimited) {
          return {
            ok: false,
            receivedCount: 0,
            renamedFiles: [],
            strmGenerated: 0,
            msg: afterRes.error || '115 触发频率保护，已暂停',
          };
        }
        continue;
      }
      landed = beforeFids ? afterRes.items.filter((x) => !beforeFids!.has(x.fid)) : afterRes.items;
      if (landed.length > 0) break;
    }

    if (landed.length === 0) {
      return {
        ok: true,
        receivedCount: 0,
        renamedFiles: [],
        strmGenerated: 0,
        msg: '115 已接受转存请求（大包异步落盘中，后台中转自动整理将在落盘后自动接管）',
      };
    }

    // 4. Recursively unpack nested season/wrapper folders (videos + companion subtitles + pre-scraped junk)
    interface UnpackedFile {
      file: P115FileEntry;
      parentHint: string;
      relFolders: string[];
      parentCid: string;
      ancestorCids: string[];
    }
    interface JunkEntry {
      fid: string;
      relFolders: string[];
    }
    const videosToProcess: UnpackedFile[] = [];
    const subtitlesToProcess: UnpackedFile[] = [];
    const junkEntries: JunkEntry[] = [];
    const foldersToClean: string[] = [];
    let rateLimitAborted = '';
    let hitVideoCap = false;

    const collectMedia = async (
      items: P115FileEntry[],
      parentCid: string,
      relFolders: string[],
      ancestorCids: string[],
      depth: number
    ) => {
      for (const item of items) {
        if (rateLimitAborted) break;
        if (videosToProcess.length >= 160) {
          hitVideoCap = true;
          break;
        }
        if (item.isDir) {
          if (isScrapedJunkDir(item.name)) {
            junkEntries.push({ fid: item.fid, relFolders });
            continue;
          }
          if (depth >= 4) continue;
          const inner = await list115AllFilesReal(params.cookie, item.fid, 400);
          if (inner.rateLimited) {
            rateLimitAborted = inner.error || '115 触发频率保护';
            return;
          }
          if (inner.ok) {
            const isAdOnlyDir = isAdPollutedFileName(item.name) && stripAdPromoSegments(item.name).length < 2;
            const nextRel = isAdOnlyDir ? relFolders : [...relFolders, item.name];
            await collectMedia(inner.items, item.fid, nextRel, [...ancestorCids, item.fid], depth + 1);
          }
          foldersToClean.push(item.fid);
        } else if (VIDEO_EXT_RE.test(item.name)) {
          videosToProcess.push({
            file: item,
            parentHint: relFolders.join(' '),
            relFolders,
            parentCid,
            ancestorCids,
          });
        } else if (SUBTITLE_EXT_RE.test(item.name)) {
          subtitlesToProcess.push({
            file: item,
            parentHint: relFolders.join(' '),
            relFolders,
            parentCid,
            ancestorCids,
          });
        } else if (isScrapedJunkFile(item.name)) {
          junkEntries.push({ fid: item.fid, relFolders });
        }
      }
    };

    await collectMedia(landed, receiveTargetCid, [], [], 0);
    if (rateLimitAborted && videosToProcess.length === 0) {
      return {
        ok: false,
        receivedCount: 0,
        renamedFiles: [],
        strmGenerated: 0,
        msg: rateLimitAborted,
      };
    }

    if (videosToProcess.length === 0) {
      return {
        ok: true,
        receivedCount: landed.length,
        renamedFiles: [],
        strmGenerated: 0,
        msg: `115 转存完成，暂存目录中未检出视频文件（已保留 ${landed.length} 项在暂存目录）`,
      };
    }

    const cls = classifyMediaCategory({
      mediaType: params.mediaType,
      genres: params.genres,
      region: params.region,
      categoryDirs: params.categoryDirs,
      categoryOverride: params.categoryOverride,
      title: params.title,
      alias: params.alias,
      overview: params.overview,
    });

    // 4.5 Multi-show & format-conflict share ownership filtering: exclude unsubscribed unrelated shows
    // or anime/live-action conflicts, route other active subscriptions, and hold companion series for confirmation.
    const ownership = analyzeShareVideoOwnership({
      entries: videosToProcess.map((v) => ({
        id: v.file.fid,
        relFolders: v.relFolders,
        fileName: v.file.name,
      })),
      targetSub: {
        id: params.sourceSubId || 0,
        title: params.title,
        alias: params.alias,
        year: params.year,
        status: 'active',
        mediaType: params.mediaType,
        category: cls.category,
        subCategory: cls.subCategory,
        hasCrossFormatCounterpart: params.hasCrossFormatCounterpart,
        counterpartYear: params.counterpartYear,
      },
      allSubs: (params.allSubs || []).map((s) => {
        const sCls = classifyMediaCategory({
          mediaType: s.media_type,
          genres: s.genres,
          region: s.region,
          categoryOverride: s.category_override,
          title: s.official || s.title,
          alias: s.alias,
          overview: s.overview,
        });
        return {
          id: s.id,
          title: s.official || s.title,
          alias: s.alias,
          year: s.year,
          status: s.status,
          mediaType: s.media_type,
          category: sCls.category,
          subCategory: sCls.subCategory,
        };
      }),
      customReplaceRules: params.customReplaceRules,
      shareNote: params.shareNote,
      allowUpgradeDoneSubs: params.allowUpgradeDoneSubs ?? true,
    });

    const discoveredSeries: DiscoveredSeriesCandidate[] = ownership.discoveredGroups.map((g) => {
      const groupVideos = videosToProcess.filter((v) => {
        const d = ownership.decisions.get(v.file.fid);
        return d?.action === 'discover_companion' && d.rawFolderName === g.rawFolderName;
      });
      const groupParentCids = new Set<string>(groupVideos.map((v) => v.parentCid));
      const groupSubtitles = subtitlesToProcess.filter((s) => groupParentCids.has(s.parentCid));

      // Collect ancestor folder CIDs deepest-first for safe targeted bottom-up cleanup after confirmation
      const folderDepthMap = new Map<string, number>();
      for (const v of groupVideos) {
        v.ancestorCids.forEach((cid, idx) => {
          const prevDepth = folderDepthMap.get(cid) ?? -1;
          if (idx > prevDepth) folderDepthMap.set(cid, idx);
        });
      }
      const stagingFolderCids = [...folderDepthMap.entries()]
        .sort((a, b) => b[1] - a[1])
        .map(([cid]) => cid)
        .filter((cid) => cid && cid !== '0' && cid !== params.stagingCid);

      const stagingFiles: PendingStagedFileRef[] = [
        ...groupVideos.map((v) => ({
          fid: v.file.fid,
          cid: v.parentCid,
          pickCode: v.file.pickCode || undefined,
          name: v.file.name,
          size: Number(v.file.size || 0),
          sha1: v.file.sha1 || undefined,
          parentHint: v.parentHint || g.rawFolderName || undefined,
          isSubtitle: false,
        })),
        ...groupSubtitles.map((s) => ({
          fid: s.file.fid,
          cid: s.parentCid,
          pickCode: s.file.pickCode || undefined,
          name: s.file.name,
          size: Number(s.file.size || 0),
          sha1: s.file.sha1 || undefined,
          parentHint: s.parentHint || g.rawFolderName || undefined,
          isSubtitle: true,
        })),
      ];

      return {
        rawFolderName: g.rawFolderName,
        cleanedTitle: g.cleanedTitle,
        year: g.year,
        mediaTypeGuess: g.mediaTypeGuess,
        fileCount: g.fileCount,
        relationReason: g.relationReason,
        sourceSubId: params.sourceSubId || 0,
        sourceSubTitle: params.title,
        cloud: '115',
        shareUrl: params.shareUrl,
        sharePw: pw,
        fromStaging: true,
        stagingRxCid: rxCid || undefined,
        stagingFolderCids: stagingFolderCids.length > 0 ? stagingFolderCids : undefined,
        stagingFiles: stagingFiles.length > 0 ? stagingFiles : undefined,
      };
    });

    // 5 & 6. Group kept/routed videos (+ companion subtitles) by target season path, then batch rename + move
    const catRootName = cls.categoryFolder;
    const showDirName = `${params.title}${params.year ? ` (${params.year})` : ''}${params.tmdbId ? ` {tmdb-${params.tmdbId}}` : ''}`;

    interface PlannedItem {
      file: P115FileEntry;
      finalName: string;
      isVideo: boolean;
    }
    interface PlannedGroup {
      targetSegments: string[];
      parentCid: string;
      mediaType: MediaType;
      effSubId: number;
      effTmdbId: number;
      effTitle: string;
      effYear: string;
      effCategory: MediaCategory;
      effSubCategory: string;
      showFolderPath: string;
      isTargetSub: boolean;
      specialRouted: boolean;
      routedDoneUpgrade: boolean;
      items: PlannedItem[];
    }
    const groupMap = new Map<string, PlannedGroup>();

    interface VideoPlanRef {
      parentCid: string;
      origStem: string;
      epKey: string | null;
      finalStem: string;
      groupKey: string;
    }
    const videoRefs: VideoPlanRef[] = [];
    const excludedVideoFids: string[] = [];
    const excludedParentCids = new Set<string>();
    let excludedUnrelatedCount = 0;
    let skippedDoneSubCount = 0;
    let archivedVideoCount = 0;
    let routedOtherCount = 0;

    for (const { file: f, parentHint, parentCid } of videosToProcess) {
      const decision = ownership.decisions.get(f.fid) || { action: 'keep_target' as const };
      if (decision.action === 'discover_companion') {
        // Keep companion/theatrical folder intact in staging until user confirms subscription
        continue;
      }
      if (decision.action === 'exclude_unrelated') {
        excludedVideoFids.push(f.fid);
        excludedParentCids.add(parentCid);
        if (decision.excludeReason === 'matched_other_done_sub') {
          skippedDoneSubCount += 1;
        } else {
          excludedUnrelatedCount += 1;
        }
        continue;
      }

      const routedSub =
        decision.action === 'route_other_sub'
          ? (params.allSubs || []).find((s) => s.id === decision.matchedSubId)
          : undefined;

      const effTitle = routedSub ? routedSub.official || routedSub.title : params.title;
      const effYear = routedSub ? routedSub.year : params.year;
      const effTmdbId = routedSub ? routedSub.tmdb_id : params.tmdbId;
      const effMediaType: MediaType = routedSub ? routedSub.media_type : params.mediaType;
      const effGenres = routedSub ? routedSub.genres : params.genres;
      const effRegion = routedSub ? routedSub.region : params.region;
      const effCatOverride = routedSub ? routedSub.category_override : params.categoryOverride;
      const effAlias = routedSub ? routedSub.alias : params.alias;
      const effOverview = routedSub ? routedSub.overview : params.overview;
      const effSeasonMap = routedSub ? routedSub.season_map : params.seasonMap;

      const effCls = routedSub
        ? classifyMediaCategory({
            mediaType: effMediaType,
            genres: effGenres,
            region: effRegion,
            categoryDirs: params.categoryDirs,
            categoryOverride: effCatOverride,
            title: effTitle,
            alias: effAlias,
            overview: effOverview,
          })
        : cls;
      const effShowDir = `${effTitle}${effYear ? ` (${effYear})` : ''}${effTmdbId ? ` {tmdb-${effTmdbId}}` : ''}`;

      const ext = f.name.match(/(\.[A-Za-z0-9]{2,5})$/)?.[1] || '.mkv';
      const adPolluted = isAdPollutedFileName(f.name);
      const cleanFileName = adPolluted ? stripAdPromoSegments(f.name) : f.name;
      const cleanParentHint = parentHint && isAdPollutedFileName(parentHint) ? stripAdPromoSegments(parentHint) : parentHint;
      const hasOwnSeason = /\bS\d{1,2}\b|Season\s*\d{1,2}|第\s*[0-9一二三四五六七八九十]+\s*[季部]|年番\s*\d+/i.test(
        cleanFileName
      );
      const fileSim = computeTitleSimilarityFast(
        cleanFileName || f.name,
        effTitle,
        effAlias || '',
        params.customReplaceRules
      );
      const preferParentContext =
        adPolluted ||
        (!hasOwnSeason && Boolean(cleanParentHint)) ||
        (Boolean(cleanParentHint) && fileSim < 0.45);
      const evalNote =
        preferParentContext && cleanParentHint
          ? `${cleanParentHint} ${cleanFileName || ext}`.trim()
          : cleanFileName || f.name;

      const evaluated = evaluateMatchAndNaming({
        subTitle: effTitle,
        subYear: effYear,
        tmdbId: effTmdbId,
        mediaType: effMediaType,
        genres: effGenres,
        region: effRegion,
        categoryOverride: effCatOverride,
        alias: effAlias,
        overview: effOverview,
        categoryDirs: params.categoryDirs,
        note: evalNote,
        fileNameOnly: cleanFileName || f.name,
        seasonMap: effSeasonMap,
        customReplaceRules: params.customReplaceRules,
        ext: ext.replace(/^\./, ''),
      });

      const targetSegments = [effCls.categoryFolder, effCls.subCategory, effShowDir];
      if (evaluated.season_dir) targetSegments.push(evaluated.season_dir);
      const showFolderPath = [effCls.categoryFolder, effCls.subCategory, effShowDir].join('/');
      const key = `${parentCid}::${targetSegments.join('/')}`;
      let grp = groupMap.get(key);
      if (!grp) {
        grp = {
          targetSegments,
          parentCid,
          mediaType: effMediaType,
          effSubId: routedSub ? routedSub.id : params.sourceSubId || 0,
          effTmdbId,
          effTitle,
          effYear,
          effCategory: effCls.category,
          effSubCategory: effCls.subCategory,
          showFolderPath,
          isTargetSub: !routedSub,
          specialRouted: Boolean(evaluated.is_special),
          routedDoneUpgrade: Boolean(decision.action === 'route_other_sub' && decision.routedDoneSub),
          items: [],
        };
        groupMap.set(key, grp);
      } else {
        grp.specialRouted = grp.specialRouted || Boolean(evaluated.is_special);
        grp.routedDoneUpgrade =
          grp.routedDoneUpgrade || Boolean(decision.action === 'route_other_sub' && decision.routedDoneSub);
      }
      grp.items.push({ file: f, finalName: evaluated.formatted_file, isVideo: true });
      archivedVideoCount += 1;
      if (routedSub) routedOtherCount += 1;

      const origStem = f.name.replace(VIDEO_EXT_RE, '').toLowerCase();
      const finalStem = evaluated.formatted_file.replace(/\.[A-Za-z0-9]{2,5}$/, '');
      videoRefs.push({
        parentCid,
        origStem,
        epKey: extractEpisodeKeyFromFile(evaluated.formatted_file, effMediaType),
        finalStem,
        groupKey: key,
      });
    }

    // Move excluded non-subscribed videos (and their sibling subtitles) from this receive to 115 Recycle Bin
    if (excludedVideoFids.length > 0 && (!rxCid || discoveredSeries.length > 0 || hitVideoCap || rateLimitAborted)) {
      const excludedSubFids = subtitlesToProcess
        .filter((s) => excludedParentCids.has(s.parentCid) && !videoRefs.some((v) => v.parentCid === s.parentCid))
        .map((s) => s.file.fid);
      await delete115Real(params.cookie, [...excludedVideoFids, ...excludedSubFids]);
    }

    // Pair companion subtitles to sibling videos (by filename stem or SxxExx)
    let subtitleCount = 0;
    for (const sub of subtitlesToProcess) {
      const { stem: subStemRaw, suffix } = extractSubtitleLangAndExt(sub.file.name);
      const subStem = subStemRaw.toLowerCase();
      const subEpKey = extractEpisodeKeyFromFile(sub.file.name, params.mediaType);
      const siblings = videoRefs.filter((v) => v.parentCid === sub.parentCid);
      const matched =
        siblings.find((v) => v.origStem === subStem || subStem.startsWith(`${v.origStem}.`)) ||
        (subEpKey ? siblings.find((v) => v.epKey === subEpKey) : undefined) ||
        (siblings.length === 1 ? siblings[0] : undefined);
      if (!matched) continue;
      const grp = groupMap.get(matched.groupKey);
      if (!grp) continue;
      grp.items.push({
        file: sub.file,
        finalName: `${matched.finalStem}${suffix}`,
        isVideo: false,
      });
      subtitleCount += 1;
    }

    const renamedFiles: Array<{ oldName: string; newName: string }> = [];
    const archivedFids: string[] = [];
    const formalStrmRelPaths: string[] = [];
    let strmGenerated = 0;
    let upgradedCleaned = 0;
    let lastDestCid = params.libraryRootCid;
    const formalArchivePath = `${catRootName}/${cls.subCategory}/${showDirName}`;

    // Instant-playback hook: fires right after 115 receive + video discovery & naming plan,
    // BEFORE formal rename/move finishes (115 pickCode is immutable across moves, so temp STRM plays seamlessly!)
    const readyVideos: Array<{ fid: string; pickCode: string; finalName: string; seasonDir?: string }> = [];
    if ((params.onVideosReady || params.trialOnly) && groupMap.size > 0) {
      for (const grp of groupMap.values()) {
        const seasonSeg = grp.targetSegments.find((s) => /^Season\s+\d+$/i.test(s));
        for (const item of grp.items) {
          if (item.isVideo && item.file.pickCode) {
            readyVideos.push({
              fid: item.file.fid,
              pickCode: item.file.pickCode,
              finalName: item.finalName,
              seasonDir: seasonSeg,
            });
          }
        }
      }
      if (readyVideos.length > 0 && params.onVideosReady) {
        try {
          await params.onVideosReady({
            showDirName,
            archivePath: formalArchivePath,
            tempCloudCid: rxCid || undefined,
            videos: readyVideos,
          });
        } catch {
          // Non-fatal: continue archiving
        }
      }
    }

    // Try-watch mode: keep files isolated in temp staging folder without moving to formal library
    if (params.trialOnly) {
      return {
        ok: readyVideos.length > 0,
        receivedCount: readyVideos.length,
        renamedFiles: [],
        strmGenerated: 0,
        finalCid: rxCid || receiveTargetCid,
        archivePath: formalArchivePath,
        archivedFids: [],
        formalStrmRelPaths: [],
        tempCloudCid: rxCid || undefined,
        tempCloudFids: readyVideos.map((v) => v.fid),
        msg:
          readyVideos.length > 0
            ? `已临时转存 ${readyVideos.length} 个视频供试看（未进入正式片库）`
            : '115 试看转存未检出可播放视频',
      };
    }

    let skippedExistingCount = skippedDoneSubCount;
    let exactDedupCleaned = 0;
    const workReceiptsMap = new Map<string, ArchivedWorkReceipt>();
    const willWipeRxFolder = Boolean(rxCid && discoveredSeries.length === 0 && !rateLimitAborted && !hitVideoCap);

    for (const grp of groupMap.values()) {
      const ensured = await ensure115PathReal(params.cookie, params.libraryRootCid, grp.targetSegments);
      if (!ensured.ok || !ensured.cid) {
        return {
          ok: false,
          receivedCount: landed.length,
          renamedFiles,
          strmGenerated,
          msg: `已转存，但创建分类目录失败：${ensured.error}`,
        };
      }
      lastDestCid = ensured.cid;

      // Pre-move 115 folder dedup using process-level 10-min TTL cache (avoids redundant 115 list API calls)
      const destListed = await list115FolderFilesCachedReal(params.cookie, ensured.cid, 3000);
      if (destListed.rateLimited) {
        return {
          ok: false,
          receivedCount: videosToProcess.length,
          renamedFiles,
          strmGenerated,
          msg: destListed.error || '115 触发频率保护，已暂停查重',
        };
      }
      const existingInDest = destListed.ok ? [...destListed.items] : [];

      const { keepItems, skipItems, skippedVideoCount } = classifyIncomingAgainstExisting115Folder(
        grp.items,
        existingInDest,
        grp.mediaType
      );
      if (skippedVideoCount > 0) {
        skippedExistingCount += skippedVideoCount;
        archivedVideoCount = Math.max(0, archivedVideoCount - skippedVideoCount);
      }
      // Trash skipped redundant copies from staging when the isolated rxCid folder won't be wiped wholesale
      if (skipItems.length > 0 && !willWipeRxFolder) {
        await delete115Real(
          params.cookie,
          skipItems.map((x) => x.file.fid)
        );
      }
      if (keepItems.length === 0) {
        continue;
      }

      // Batch rename only kept items in chunks of 40 (1 API call per 40 items)
      const toRename = keepItems
        .filter((x) => x.finalName !== x.file.name)
        .map((x) => ({ fid: x.file.fid, newName: x.finalName, oldName: x.file.name }));
      if (toRename.length > 0) {
        const rn = await batchRename115Real(
          params.cookie,
          toRename.map((x) => ({ fid: x.fid, newName: x.newName })),
          grp.parentCid
        );
        if (rn.ok) {
          for (const x of toRename) {
            renamedFiles.push({ oldName: x.oldName, newName: x.newName });
          }
        } else if (rn.rateLimited) {
          return {
            ok: false,
            receivedCount: videosToProcess.length,
            renamedFiles,
            strmGenerated,
            msg: rn.error || '115 触发频率保护，已暂停批量改名',
          };
        }
      }

      // Batch move all kept video + subtitle files in this season group
      const mv = await move115Real(
        params.cookie,
        keepItems.map((x) => x.file.fid),
        ensured.cid
      );
      if (!mv.ok && mv.rateLimited) {
        return {
          ok: false,
          receivedCount: videosToProcess.length,
          renamedFiles,
          strmGenerated,
          msg: mv.error || '115 触发频率保护，已暂停批量移动',
        };
      }

      // Update process-level folder cache in memory so neither post-move dedup nor subsequent transfers re-list 115
      const movedEntries: P115FileEntry[] = keepItems.map((kept) => ({
        ...kept.file,
        cid: ensured.cid!,
        name: kept.finalName,
      }));
      existingInDest.push(...movedEntries);
      mutate115FolderCache(params.cookie, ensured.cid, {
        added: movedEntries,
        relPath: grp.targetSegments.join('/'),
      });

      // Post-move dedup runs purely in memory against existingInDest (0 extra list calls; only calls delete115Real if dupes exist)
      const dedup = await clean115DuplicateEpisodesInFolderReal(params.cookie, ensured.cid, grp.mediaType, {
        deleteLowerQuality: Boolean(params.upgradeDeleteOld),
        strmDir: params.strmConfig?.enable ? params.strmConfig.dir : undefined,
        relativeSegments: grp.targetSegments,
        prelistedItems: existingInDest,
      });
      const removedFidSet = new Set<string>();
      if (dedup.ok && dedup.removed > 0) {
        upgradedCleaned += dedup.lowerQualityRemoved;
        exactDedupCleaned += dedup.exactRemoved;
        for (const rf of dedup.removedFids) removedFidSet.add(rf);
      }

      // 7. Automatically write .strm files + manifest entries pointing to CloudSub 302 accelerator
      let grpStrmCount = 0;
      const survivingVideos: Array<{ oldName: string; newName: string; sizeBytes: number }> = [];
      for (const { file: f, finalName, isVideo } of keepItems) {
        if (isVideo && f.fid && !removedFidSet.has(f.fid)) {
          archivedFids.push(f.fid);
          survivingVideos.push({ oldName: f.name, newName: finalName, sizeBytes: Number(f.size || 0) });
        }
      }
      if (params.strmConfig?.enable) {
        const rootResolved = path.resolve(params.strmConfig.dir);
        for (const { file: f, finalName, isVideo } of keepItems) {
          if (!isVideo || !f.pickCode || removedFidSet.has(f.fid)) continue;
          const wr = writeStrmFile({
            strmRoot: params.strmConfig.dir,
            baseUrl: params.strmConfig.baseUrl,
            secret: params.strmConfig.secret,
            relativeSegments: grp.targetSegments,
            mediaFileName: finalName,
            pickCode: f.pickCode,
          });
          if (wr.ok) {
            strmGenerated += 1;
            grpStrmCount += 1;
            if (wr.strmPath) {
              if (wr.strmPath.startsWith(rootResolved + path.sep)) {
                formalStrmRelPaths.push(path.relative(rootResolved, wr.strmPath).split(path.sep).join('/'));
              }
              recordStrmManifestEntry({
                strmRoot: params.strmConfig.dir,
                strmPath: wr.strmPath,
                fid: f.fid,
                pickCode: f.pickCode,
                fileName: finalName,
              });
            }
          }
        }
      }
      if (survivingVideos.length > 0) {
        const archivePath = grp.targetSegments.join('/');
        const receiptKey = `${grp.effSubId}:${grp.effTmdbId || 0}:${grp.mediaType}:${archivePath}`;
        const addedBytes = survivingVideos.reduce((acc, v) => acc + v.sizeBytes, 0);
        const prevReceipt = workReceiptsMap.get(receiptKey);
        if (prevReceipt) {
          for (const v of survivingVideos) {
            prevReceipt.renamedFiles.push({ oldName: v.oldName, newName: v.newName });
          }
          prevReceipt.specialRouted = prevReceipt.specialRouted || grp.specialRouted;
          prevReceipt.routedDoneUpgrade = prevReceipt.routedDoneUpgrade || grp.routedDoneUpgrade;
          prevReceipt.strmCount += grpStrmCount;
          prevReceipt.sizeBytes += addedBytes;
        } else {
          workReceiptsMap.set(receiptKey, {
            subId: grp.effSubId,
            tmdbId: grp.effTmdbId,
            mediaType: grp.mediaType,
            title: grp.effTitle,
            year: grp.effYear,
            category: grp.effCategory,
            subCategory: grp.effSubCategory,
            archivePath,
            showFolderPath: grp.showFolderPath,
            renamedFiles: survivingVideos.map((v) => ({ oldName: v.oldName, newName: v.newName })),
            specialRouted: grp.specialRouted,
            isTargetSub: grp.isTargetSub,
            routedDoneUpgrade: grp.routedDoneUpgrade,
            strmCount: grpStrmCount,
            sizeBytes: addedBytes,
          });
        }
      }
    }

    // 8. Immediately clean pre-scraped junk (.nfo / .jpg / .png / extrafanart) and wrapper folders
    let junkCleaned = 0;
    if (
      rxCid &&
      discoveredSeries.length === 0 &&
      !rateLimitAborted &&
      !hitVideoCap &&
      (archivedVideoCount > 0 || excludedVideoFids.length > 0 || skippedExistingCount > 0)
    ) {
      // All target/routed videos & subtitles have been moved out (or skipped as already archived); wipe isolated receive folder in 1 call
      const delRx = await delete115Real(params.cookie, [rxCid]);
      if (delRx.ok) {
        junkCleaned = junkEntries.length;
      }
    } else {
      const companionFolders = new Set(discoveredSeries.map((d) => d.rawFolderName));
      const junkToDelete = junkEntries
        .filter((j) => !j.relFolders.some((seg) => companionFolders.has(seg)))
        .map((j) => j.fid);
      if (junkToDelete.length > 0 && !rateLimitAborted) {
        const delJ = await delete115Real(params.cookie, junkToDelete);
        if (delJ.ok) junkCleaned = junkToDelete.length;
      }

      // Clean emptied wrapper folders bottom-up (preserves non-empty companion folders!)
      const emptyWrapperFids: string[] = [];
      const dirsToCheck = rxCid ? [...foldersToClean, rxCid] : foldersToClean;
      for (const dirFid of dirsToCheck) {
        const checkEmpty = await list115FilesReal(params.cookie, dirFid, 5);
        if (checkEmpty.rateLimited) break;
        if (checkEmpty.ok && checkEmpty.items.length === 0) {
          emptyWrapperFids.push(dirFid);
        }
      }
      if (emptyWrapperFids.length > 0) {
        await delete115Real(params.cookie, emptyWrapperFids);
      }
    }

    const archivedWorks = Array.from(workReceiptsMap.values());
    const destPaths = [...new Set(archivedWorks.map((w) => w.archivePath).filter(Boolean))];
    const destLabel =
      destPaths.length === 1
        ? `「${destPaths[0]}」`
        : destPaths.length > 1
          ? `${destPaths
              .slice(0, 3)
              .map((p) => `「${p}」`)
              .join('、')}${destPaths.length > 3 ? ` 等 ${destPaths.length} 个目录` : ''}`
          : `「${catRootName}/${cls.subCategory}/${showDirName}」`;

    const extras: string[] = [];
    if (subtitleCount > 0) extras.push(`附带字幕 ${subtitleCount} 个`);
    if (routedOtherCount > 0) extras.push(`分流至其他已订阅剧集 ${routedOtherCount} 个`);
    if (skippedExistingCount > 0) extras.push(`库内已有跳过重复 ${skippedExistingCount} 个`);
    if (exactDedupCleaned > 0) extras.push(`清理同内容重复 ${exactDedupCleaned} 个`);
    if (excludedUnrelatedCount > 0) {
      extras.push(
        `剔除非订阅无关剧 ${excludedUnrelatedCount} 个${ownership.excludedFolders.length ? `（${ownership.excludedFolders.slice(0, 3).join('、')}）` : ''}`
      );
    }
    if (discoveredSeries.length > 0) {
      extras.push(
        `发现同系列/衍生作品 ${discoveredSeries.map((d) => `《${d.cleanedTitle}》`).join('、')} 已留存暂存区待确认订阅`
      );
    }
    if (junkCleaned > 0) extras.push(`清理残留刮削文件 ${junkCleaned} 项`);
    if (strmGenerated > 0) extras.push(`生成 ${strmGenerated} 个 302 STRM`);
    if (upgradedCleaned > 0) extras.push(`洗版移入回收站旧版 ${upgradedCleaned} 个`);
    const extraStr = extras.length > 0 ? `（${extras.join('，')}）` : '';

    if (archivedVideoCount === 0 && excludedUnrelatedCount > 0 && discoveredSeries.length === 0 && skippedExistingCount === 0) {
      return {
        ok: false,
        receivedCount: 0,
        renamedFiles,
        archivedWorks: [],
        strmGenerated: 0,
        upgradedCleaned: 0,
        skippedExistingCount: 0,
        junkCleaned,
        excludedCount: excludedUnrelatedCount,
        routedOtherCount: 0,
        discoveredSeries,
        msg: `分享内 ${excludedUnrelatedCount} 个视频归属校验未通过：${ownership.excludeReasonSummary || '疑似无关片源'}，已自动移入 115 回收站防止错入库`,
      };
    }

    if (archivedVideoCount === 0 && skippedExistingCount > 0) {
      return {
        ok: true,
        receivedCount: 0,
        renamedFiles: [],
        archivedWorks: [],
        strmGenerated: 0,
        upgradedCleaned,
        skippedExistingCount,
        junkCleaned,
        excludedCount: excludedUnrelatedCount,
        routedOtherCount,
        discoveredSeries,
        finalCid: lastDestCid,
        archivePath: formalArchivePath,
        archivedFids: [],
        formalStrmRelPaths: [],
        msg: `115 分享内 ${skippedExistingCount} 个目标视频均已存在于 115 媒体库且画质不低于当前源，已自动跳过重复归档并清理暂存${extraStr}`,
      };
    }

    return {
      ok: true,
      receivedCount: archivedVideoCount,
      renamedFiles,
      archivedWorks,
      strmGenerated,
      upgradedCleaned,
      skippedExistingCount,
      junkCleaned,
      excludedCount: excludedUnrelatedCount,
      routedOtherCount,
      discoveredSeries,
      finalCid: lastDestCid,
      archivePath: archivedWorks[0]?.archivePath || formalArchivePath,
      archivedFids,
      formalStrmRelPaths,
      msg: `115 真实转存完成：解包并批量归档 ${archivedVideoCount} 个视频（规范改名 ${renamedFiles.length} 个）至${destLabel}${extraStr}`,
    };
  } finally {
    active115ReceiveCount = Math.max(0, active115ReceiveCount - 1);
  }
}

/**
 * Real Staging Area Batch Archive (存量一键归档):
 * Recursively scans stagingCid, matches videos against subscriptions (or TMDB fallback),
 * previews on dry=true, or batch renames, moves, cleans lower-quality dupes, and writes .strm on dry=false.
 */
export async function archive115StagingReal(params: {
  cookie: string;
  stagingCid: string;
  libraryRootCid: string;
  subs: Subscription[];
  categoryDirs: { movie: string; tv: string; anime: string; documentary: string };
  tmdbBase?: string;
  tmdbApiKey?: string;
  customReplaceRules?: Array<[string, string]>;
  upgradeDeleteOld?: boolean;
  protectedFolderNames?: string[];
  skipRecentRxMinutes?: number;
  dry: boolean;
  strmConfig?: {
    enable: boolean;
    dir: string;
    baseUrl: string;
    secret: string;
  };
}): Promise<{
  ok: boolean;
  dry: boolean;
  scannedVideos: number;
  matchedCount: number;
  archivedCount: number;
  unmatchedCount: number;
  strmGenerated: number;
  junkCleaned: number;
  renamedFiles: Array<{ oldName: string; newName: string }>;
  archivedTitles: string[];
  preview: Array<{ fileName: string; targetPath: string; finalName: string; matchedBy: string }>;
  msg: string;
}> {
  if (!params.cookie.trim()) {
    return {
      ok: false,
      dry: params.dry,
      scannedVideos: 0,
      matchedCount: 0,
      archivedCount: 0,
      unmatchedCount: 0,
      strmGenerated: 0,
      junkCleaned: 0,
      renamedFiles: [],
      archivedTitles: [],
      preview: [],
      msg: '未登录 115 网盘，请先在「网盘与分类路径」扫码登录 115',
    };
  }

  const protectedNorms = (params.protectedFolderNames || [])
    .map((n) => normalizeText(n))
    .filter((n) => n.length >= 2);
  const isProtectedTopFolder = (name: string): boolean => {
    if (protectedNorms.length === 0) return false;
    const norm = normalizeText(name);
    if (!norm) return false;
    return protectedNorms.some((pn) => norm.includes(pn) || pn.includes(norm));
  };
  const skipRecentMs = Math.max(0, params.skipRecentRxMinutes || 0) * 60_000;

  interface StagedEntry {
    file: P115FileEntry;
    parentCid: string;
    parentHint: string;
  }
  interface FolderMeta {
    fid: string;
    parentCid: string;
    name: string;
    childDirFids: string[];
    videoFids: string[];
    junkFids: string[];
    otherNonJunkFiles: number;
    hasProtectedChild: boolean;
  }
  const videos: StagedEntry[] = [];
  const subtitles: StagedEntry[] = [];
  const foldersToClean: string[] = [];
  const folderMeta = new Map<string, FolderMeta>();
  const rootJunkFiles: Array<{ fid: string; name: string; stem: string }> = [];
  let rateLimitErr = '';
  const rootStagingCid = String(params.stagingCid || '').trim();
  const libRootCid = String(params.libraryRootCid || '').trim();
  if (!rootStagingCid || rootStagingCid === '0' || (libRootCid && rootStagingCid === libRootCid)) {
    return {
      ok: false,
      dry: params.dry,
      scannedVideos: 0,
      matchedCount: 0,
      archivedCount: 0,
      unmatchedCount: 0,
      strmGenerated: 0,
      junkCleaned: 0,
      renamedFiles: [],
      archivedTitles: [],
      preview: [],
      msg: '未配置独立的 115 中转暂存目录（禁止扫描网盘根目录或媒体库根目录，避免触发 115 风控）',
    };
  }

  const scan = async (cid: string, hint: string, depth: number) => {
    if (rateLimitErr || depth > 4 || videos.length >= 160) return;
    const listed = await list115AllFilesReal(params.cookie, cid, 400);
    if (listed.rateLimited) {
      rateLimitErr = listed.error || '115 触发频率保护';
      return;
    }
    if (!listed.ok) return;

    const currentMeta = folderMeta.get(cid);
    for (const item of listed.items) {
      if (rateLimitErr || videos.length >= 160) break;
      if (item.isDir) {
        if (depth === 0) {
          const rxMatch = item.name.match(CS_RX_FOLDER_RE);
          if (rxMatch && skipRecentMs > 0) {
            const rxTs = Number(rxMatch[1]);
            if (Number.isFinite(rxTs) && Date.now() - rxTs < skipRecentMs) {
              continue;
            }
          }
          if (isProtectedTopFolder(item.name)) {
            continue;
          }
        }
        if (isScrapedJunkDir(item.name)) {
          if (currentMeta) {
            currentMeta.junkFids.push(item.fid);
          } else {
            // Standalone junk dir directly under staging root
            rootJunkFiles.push({ fid: item.fid, name: item.name, stem: item.name.toLowerCase() });
          }
          continue;
        }
        const meta: FolderMeta = {
          fid: item.fid,
          parentCid: cid,
          name: item.name,
          childDirFids: [],
          videoFids: [],
          junkFids: [],
          otherNonJunkFiles: 0,
          hasProtectedChild: false,
        };
        folderMeta.set(item.fid, meta);
        if (currentMeta) currentMeta.childDirFids.push(item.fid);

        const isAdOnlyDir = isAdPollutedFileName(item.name) && stripAdPromoSegments(item.name).length < 2;
        const nextHint =
          CS_RX_FOLDER_RE.test(item.name) || isAdOnlyDir
            ? hint
            : [hint, item.name].filter(Boolean).join(' ');
        await scan(item.fid, nextHint, depth + 1);
        foldersToClean.push(item.fid);
      } else if (VIDEO_EXT_RE.test(item.name)) {
        videos.push({ file: item, parentCid: cid, parentHint: hint });
        if (currentMeta) currentMeta.videoFids.push(item.fid);
      } else if (SUBTITLE_EXT_RE.test(item.name)) {
        subtitles.push({ file: item, parentCid: cid, parentHint: hint });
      } else if (isScrapedJunkFile(item.name)) {
        if (currentMeta) {
          currentMeta.junkFids.push(item.fid);
        } else {
          rootJunkFiles.push({
            fid: item.fid,
            name: item.name,
            stem: item.name.replace(/\.[^.]+$/, '').toLowerCase(),
          });
        }
      } else {
        if (currentMeta) currentMeta.otherNonJunkFiles += 1;
      }
    }
  };

  await scan(rootStagingCid, '', 0);
  if (rateLimitErr && videos.length === 0) {
    return {
      ok: false,
      dry: params.dry,
      scannedVideos: 0,
      matchedCount: 0,
      archivedCount: 0,
      unmatchedCount: 0,
      strmGenerated: 0,
      junkCleaned: 0,
      renamedFiles: [],
      archivedTitles: [],
      preview: [],
      msg: rateLimitErr,
    };
  }

  const cleanStagingJunkAndEmptyDirs = async (
    movedVideoFids: Set<string>,
    movedRootStems: Set<string>
  ): Promise<number> => {
    if (params.dry || rateLimitErr) return 0;

    interface Rollup {
      movedVideos: number;
      unmovedVideos: number;
      otherNonJunk: number;
      junkFids: string[];
      hasProtected: boolean;
    }
    const rollupCache = new Map<string, Rollup>();
    const computeRollup = (fid: string): Rollup => {
      const cached = rollupCache.get(fid);
      if (cached) return cached;
      const meta = folderMeta.get(fid);
      if (!meta) {
        return { movedVideos: 0, unmovedVideos: 0, otherNonJunk: 0, junkFids: [], hasProtected: false };
      }
      let movedVideos = 0;
      let unmovedVideos = 0;
      for (const vf of meta.videoFids) {
        if (movedVideoFids.has(vf)) movedVideos += 1;
        else unmovedVideos += 1;
      }
      let otherNonJunk = meta.otherNonJunkFiles;
      let hasProtected = meta.hasProtectedChild;
      const junkFids = [...meta.junkFids];

      for (const childFid of meta.childDirFids) {
        const cr = computeRollup(childFid);
        movedVideos += cr.movedVideos;
        unmovedVideos += cr.unmovedVideos;
        otherNonJunk += cr.otherNonJunk;
        if (cr.hasProtected) hasProtected = true;
        junkFids.push(...cr.junkFids);
      }
      const res: Rollup = { movedVideos, unmovedVideos, otherNonJunk, junkFids, hasProtected };
      rollupCache.set(fid, res);
      return res;
    };

    const junkFidsToDelete = new Set<string>();
    for (const dirFid of foldersToClean) {
      const r = computeRollup(dirFid);
      if (
        r.unmovedVideos === 0 &&
        r.otherNonJunk === 0 &&
        !r.hasProtected &&
        r.junkFids.length > 0
      ) {
        for (const jf of r.junkFids) junkFidsToDelete.add(jf);
      }
    }

    // Root-level junk files matching moved root videos (or exact scraped artwork when root videos were moved)
    if (movedRootStems.size > 0) {
      for (const rj of rootJunkFiles) {
        const matchesMovedStem = [...movedRootStems].some(
          (st) => st && (rj.stem === st || rj.stem.startsWith(`${st}-`) || rj.stem.startsWith(`${st}.`))
        );
        if (matchesMovedStem || SCRAPED_JUNK_EXACT_RE.test(rj.stem) || SCRAPED_JUNK_DIR_RE.test(rj.name)) {
          junkFidsToDelete.add(rj.fid);
        }
      }
    }

    let cleaned = 0;
    if (junkFidsToDelete.size > 0) {
      const fids = [...junkFidsToDelete];
      const del = await delete115Real(params.cookie, fids);
      if (del.ok) cleaned = fids.length;
    }

    // Clean emptied staging folders bottom-up
    const emptyFids: string[] = [];
    for (const dirFid of foldersToClean) {
      if (rateLimitErr) break;
      const chk = await list115FilesReal(params.cookie, dirFid, 5);
      if (chk.rateLimited) break;
      if (chk.ok && chk.items.length === 0) emptyFids.push(dirFid);
    }
    if (emptyFids.length > 0) {
      await delete115Real(params.cookie, emptyFids);
    }
    return cleaned;
  };

  if (videos.length === 0) {
    const junkCleaned = await cleanStagingJunkAndEmptyDirs(new Set(), new Set());
    return {
      ok: true,
      dry: params.dry,
      scannedVideos: 0,
      matchedCount: 0,
      archivedCount: 0,
      unmatchedCount: 0,
      strmGenerated: 0,
      junkCleaned,
      renamedFiles: [],
      archivedTitles: [],
      preview: [],
      msg:
        junkCleaned > 0
          ? `115 暂存目录无待整理视频，已顺带清理残留刮削文件 ${junkCleaned} 项及空目录`
          : '115 暂存目录中未检出待整理视频文件',
    };
  }

  const tmdbCache = new Map<string, RankingItem | null>();
  const lookupTmdbByQuery = async (rawHint: string, fileName: string): Promise<RankingItem | null> => {
    if (!params.tmdbApiKey?.trim()) return null;
    const cleaned = cleanTitleForDiscovery(rawHint, params.customReplaceRules)
      .replace(/\s+(?:漫改电影|网络大?电影|院线电影|动画电影|动作奇幻|科幻动作|古装仙侠|玄幻动作|悬疑惊悚|喜剧爱情|奇幻冒险|武侠动作|剧情动作|动作科幻|奇幻动作)+$/g, '')
      .trim()
      .slice(0, 32);
    if (!cleaned || cleaned.length < 2) return null;
    const combined = `${rawHint} ${fileName}`;
    const yearMatch = combined.match(/(?:^|[^\d])(19[5-9]\d|20[0-3]\d)(?![\dxXpPkKmMgG])/);
    const hintYear = yearMatch ? yearMatch[1] : '';
    const looksEpisodic = /S\d{1,2}\s*E\d{1,3}|第\s*\d+\s*[集话期]|EP?\s*\d{1,3}\b|Season\s*\d{1,2}/i.test(
      combined
    );
    const cacheKey = `${cleaned}::${hintYear}::${looksEpisodic ? 'tv' : 'any'}`;
    if (tmdbCache.has(cacheKey)) return tmdbCache.get(cacheKey) || null;

    const resolved = await smartResolveTmdbCandidate({
      base: params.tmdbBase || 'https://api.themoviedb.org/3',
      apiKey: params.tmdbApiKey,
      query: cleaned,
      hintYear,
      preferMediaType: looksEpisodic ? 'tv' : 'movie',
      customReplaceRules: params.customReplaceRules,
      minSim: 0.72,
    });
    tmdbCache.set(cacheKey, resolved.item);
    return resolved.item;
  };

  interface PlannedGroup {
    targetSegments: string[];
    parentCid: string;
    mediaType: MediaType;
    displayTitle: string;
    items: Array<{ file: P115FileEntry; finalName: string; isVideo: boolean }>;
  }
  const groupMap = new Map<string, PlannedGroup>();
  const preview: Array<{ fileName: string; targetPath: string; finalName: string; matchedBy: string }> = [];
  const videoRefs: Array<{
    parentCid: string;
    origStem: string;
    epKey: string | null;
    finalStem: string;
    groupKey: string;
  }> = [];

  let matchedCount = 0;
  let unmatchedCount = 0;

  for (const entry of videos) {
    const ext = entry.file.name.match(/(\.[A-Za-z0-9]{2,5})$/)?.[1] || '.mkv';
    const adPolluted = isAdPollutedFileName(entry.file.name);
    const cleanFileName = adPolluted ? stripAdPromoSegments(entry.file.name) : entry.file.name;
    const cleanParentHint =
      entry.parentHint && isAdPollutedFileName(entry.parentHint)
        ? stripAdPromoSegments(entry.parentHint)
        : entry.parentHint;
    const evalNote = cleanParentHint
      ? `${cleanParentHint} ${cleanFileName || ext}`.trim()
      : cleanFileName || entry.file.name;

    let bestSub: Subscription | null = null;
    let bestEval: ReturnType<typeof evaluateMatchAndNaming> | null = null;

    for (const sub of params.subs) {
      const ev = evaluateMatchAndNaming({
        subTitle: sub.official || sub.title,
        alias: sub.alias,
        subYear: sub.year,
        tmdbId: sub.tmdb_id,
        mediaType: sub.media_type,
        genres: sub.genres,
        region: sub.region,
        categoryOverride: sub.category_override,
        overview: sub.overview,
        categoryDirs: params.categoryDirs,
        note: evalNote,
        fileNameOnly: cleanFileName || entry.file.name,
        seasonMap: sub.season_map,
        ext: ext.replace(/^\./, ''),
        customReplaceRules: params.customReplaceRules,
      });
      if (ev.verdict !== 'rejected' && ev.score >= 0.65 && (!bestEval || ev.score > bestEval.score)) {
        bestSub = sub;
        bestEval = ev;
      }
    }

    let matchedBy = '';
    let displayTitle = '';
    let targetMediaType: MediaType = 'tv';
    let targetSegments: string[] = [];
    let finalName = entry.file.name;

    if (bestSub && bestEval) {
      matchedBy = `订阅 #${bestSub.id}`;
      targetMediaType = bestSub.media_type;
      const cls = classifyMediaCategory({
        mediaType: bestSub.media_type,
        genres: bestSub.genres,
        region: bestSub.region,
        categoryDirs: params.categoryDirs,
        categoryOverride: bestSub.category_override,
        title: bestSub.official || bestSub.title,
        alias: bestSub.alias,
        overview: bestSub.overview,
      });
      const title = bestSub.official || bestSub.title;
      displayTitle = title;
      const showDir = `${title}${bestSub.year ? ` (${bestSub.year})` : ''}${bestSub.tmdb_id ? ` {tmdb-${bestSub.tmdb_id}}` : ''}`;
      targetSegments = [cls.categoryFolder, cls.subCategory, showDir];
      if (bestEval.season_dir) targetSegments.push(bestEval.season_dir);
      finalName = bestEval.formatted_file;
    } else {
      const tmdbHit = await lookupTmdbByQuery(
        cleanParentHint || cleanFileName || entry.file.name,
        cleanFileName || entry.file.name
      );
      if (tmdbHit) {
        const ev = evaluateMatchAndNaming({
          subTitle: tmdbHit.title,
          alias: tmdbHit.original_title || '',
          subYear: tmdbHit.year,
          tmdbId: tmdbHit.tmdb_id,
          mediaType: tmdbHit.media_type,
          genres: tmdbHit.genres,
          region: tmdbHit.region,
          overview: tmdbHit.overview,
          categoryDirs: params.categoryDirs,
          note: evalNote,
          fileNameOnly: cleanFileName || entry.file.name,
          seasonMap: tmdbHit.season_map,
          ext: ext.replace(/^\./, ''),
          customReplaceRules: params.customReplaceRules,
        });
        matchedBy = `TMDB #${tmdbHit.tmdb_id}`;
        displayTitle = tmdbHit.title;
        targetMediaType = tmdbHit.media_type;
        const cls = classifyMediaCategory({
          mediaType: tmdbHit.media_type,
          genres: tmdbHit.genres,
          region: tmdbHit.region,
          categoryDirs: params.categoryDirs,
          title: tmdbHit.title,
          alias: tmdbHit.original_title,
          overview: tmdbHit.overview,
        });
        const showDir = `${tmdbHit.title}${tmdbHit.year ? ` (${tmdbHit.year})` : ''} {tmdb-${tmdbHit.tmdb_id}}`;
        targetSegments = [cls.categoryFolder, cls.subCategory, showDir];
        if (ev.season_dir) targetSegments.push(ev.season_dir);
        finalName = ev.formatted_file;
      }
    }

    if (targetSegments.length === 0) {
      unmatchedCount += 1;
      continue;
    }

    matchedCount += 1;
    const key = `${entry.parentCid}::${targetSegments.join('/')}`;
    let grp = groupMap.get(key);
    if (!grp) {
      grp = {
        targetSegments,
        parentCid: entry.parentCid,
        mediaType: targetMediaType,
        displayTitle,
        items: [],
      };
      groupMap.set(key, grp);
    }
    grp.items.push({ file: entry.file, finalName, isVideo: true });
    if (preview.length < 30) {
      preview.push({
        fileName: entry.file.name,
        targetPath: targetSegments.join('/'),
        finalName,
        matchedBy,
      });
    }
    videoRefs.push({
      parentCid: entry.parentCid,
      origStem: entry.file.name.replace(VIDEO_EXT_RE, '').toLowerCase(),
      epKey: extractEpisodeKeyFromFile(finalName, targetMediaType),
      finalStem: finalName.replace(/\.[A-Za-z0-9]{2,5}$/, ''),
      groupKey: key,
    });
  }

  // Pair companion subtitles
  for (const sub of subtitles) {
    const { stem: subStemRaw, suffix } = extractSubtitleLangAndExt(sub.file.name);
    const subStem = subStemRaw.toLowerCase();
    const siblings = videoRefs.filter((v) => v.parentCid === sub.parentCid);
    const matched =
      siblings.find((v) => v.origStem === subStem || subStem.startsWith(`${v.origStem}.`)) ||
      (siblings.length === 1 ? siblings[0] : undefined);
    if (!matched) continue;
    const grp = groupMap.get(matched.groupKey);
    if (!grp) continue;
    grp.items.push({ file: sub.file, finalName: `${matched.finalStem}${suffix}`, isVideo: false });
  }

  if (params.dry) {
    return {
      ok: true,
      dry: true,
      scannedVideos: videos.length,
      matchedCount,
      archivedCount: 0,
      unmatchedCount,
      strmGenerated: 0,
      junkCleaned: 0,
      renamedFiles: [],
      archivedTitles: [],
      preview,
      msg: `演练扫描完成：暂存区共 ${videos.length} 个视频，成功匹配 ${matchedCount} 个（未识别 ${unmatchedCount} 个保留原位）`,
    };
  }

  let archivedCount = 0;
  let strmGenerated = 0;
  let upgradedCleaned = 0;
  let skippedDupCount = 0;
  const movedVideoFids = new Set<string>();
  const movedRootStems = new Set<string>();
  const renamedFiles: Array<{ oldName: string; newName: string }> = [];
  const archivedTitlesSet = new Set<string>();

  for (const grp of groupMap.values()) {
    const ensured = await ensure115PathReal(params.cookie, params.libraryRootCid, grp.targetSegments);
    if (!ensured.ok || !ensured.cid) continue;

    const destListed = await list115FolderFilesCachedReal(params.cookie, ensured.cid, 3000);
    if (destListed.rateLimited) {
      rateLimitErr = destListed.error || '115 触发频率保护';
      break;
    }
    const existingInDest = destListed.ok ? [...destListed.items] : [];

    const { keepItems, skipItems, skippedVideoCount } = classifyIncomingAgainstExisting115Folder(
      grp.items,
      existingInDest,
      grp.mediaType
    );
    if (skipItems.length > 0) {
      const delSkip = await delete115Real(
        params.cookie,
        skipItems.map((x) => x.file.fid)
      );
      if (delSkip.rateLimited) {
        rateLimitErr = delSkip.error || '115 触发频率保护';
        break;
      }
      skippedDupCount += skippedVideoCount;
      for (const sk of skipItems) {
        if (sk.isVideo) {
          movedVideoFids.add(sk.file.fid);
          if (grp.parentCid === rootStagingCid) {
            movedRootStems.add(sk.file.name.replace(VIDEO_EXT_RE, '').toLowerCase());
          }
        }
      }
    }
    if (keepItems.length === 0) continue;

    const toRename = keepItems
      .filter((x) => x.finalName !== x.file.name)
      .map((x) => ({ fid: x.file.fid, newName: x.finalName, oldName: x.file.name }));
    if (toRename.length > 0) {
      const rn = await batchRename115Real(
        params.cookie,
        toRename.map((x) => ({ fid: x.fid, newName: x.newName })),
        grp.parentCid
      );
      if (rn.rateLimited) {
        rateLimitErr = rn.error || '115 触发频率保护';
        break;
      }
      if (rn.ok) {
        for (const x of toRename) {
          renamedFiles.push({ oldName: x.oldName, newName: x.newName });
        }
      }
    }

    const mv = await move115Real(
      params.cookie,
      keepItems.map((x) => x.file.fid),
      ensured.cid
    );
    if (!mv.ok) {
      if (mv.rateLimited) {
        rateLimitErr = mv.error || '115 触发频率保护';
        break;
      }
      continue;
    }

    const movedEntries: P115FileEntry[] = keepItems.map((kept) => ({
      ...kept.file,
      cid: ensured.cid!,
      name: kept.finalName,
    }));
    existingInDest.push(...movedEntries);
    mutate115FolderCache(params.cookie, ensured.cid, {
      added: movedEntries,
      relPath: grp.targetSegments.join('/'),
    });

    const movedVideos = keepItems.filter((x) => x.isVideo);
    archivedCount += movedVideos.length;
    if (grp.displayTitle) archivedTitlesSet.add(grp.displayTitle);
    for (const mvItem of movedVideos) {
      movedVideoFids.add(mvItem.file.fid);
      if (grp.parentCid === rootStagingCid) {
        movedRootStems.add(mvItem.file.name.replace(VIDEO_EXT_RE, '').toLowerCase());
      }
    }

    const dedup = await clean115DuplicateEpisodesInFolderReal(params.cookie, ensured.cid, grp.mediaType, {
      deleteLowerQuality: Boolean(params.upgradeDeleteOld),
      strmDir: params.strmConfig?.enable ? params.strmConfig.dir : undefined,
      relativeSegments: grp.targetSegments,
      prelistedItems: existingInDest,
    });
    const removedFidSet = new Set<string>();
    if (dedup.ok && dedup.removed > 0) {
      upgradedCleaned += dedup.removed;
      for (const rf of dedup.removedFids) removedFidSet.add(rf);
    }

    if (params.strmConfig?.enable) {
      for (const item of movedVideos) {
        if (!item.file.pickCode || removedFidSet.has(item.file.fid)) continue;
        const wr = writeStrmFile({
          strmRoot: params.strmConfig.dir,
          baseUrl: params.strmConfig.baseUrl,
          secret: params.strmConfig.secret,
          relativeSegments: grp.targetSegments,
          mediaFileName: item.finalName,
          pickCode: item.file.pickCode,
        });
        if (wr.ok) {
          strmGenerated += 1;
          if (wr.strmPath) {
            recordStrmManifestEntry({
              strmRoot: params.strmConfig.dir,
              strmPath: wr.strmPath,
              fid: item.file.fid,
              pickCode: item.file.pickCode,
              fileName: item.finalName,
            });
          }
        }
      }
    }
  }

  // Immediately clean scraped junk files (.nfo / .jpg / extrafanart) and emptied staging folders bottom-up
  const junkCleaned = await cleanStagingJunkAndEmptyDirs(movedVideoFids, movedRootStems);

  const extras: string[] = [];
  if (skippedDupCount > 0) extras.push(`跳过库内重复并清理 ${skippedDupCount} 个`);
  if (junkCleaned > 0) extras.push(`清理残留刮削文件 ${junkCleaned} 项`);
  if (strmGenerated > 0) extras.push(`生成 ${strmGenerated} 个 STRM`);
  if (upgradedCleaned > 0) extras.push(`清理重复/旧版 ${upgradedCleaned} 个`);
  if (unmatchedCount > 0) extras.push(`未识别保留 ${unmatchedCount} 个`);
  if (rateLimitErr) extras.push(`中途触发限流保护：${rateLimitErr}`);
  const extraStr = extras.length > 0 ? `（${extras.join('，')}）` : '';

  return {
    ok: !rateLimitErr || archivedCount > 0,
    dry: false,
    scannedVideos: videos.length,
    matchedCount,
    archivedCount,
    unmatchedCount,
    strmGenerated,
    junkCleaned,
    renamedFiles,
    archivedTitles: [...archivedTitlesSet],
    preview,
    msg: `存量归档完成：扫描 ${videos.length} 个视频，成功归档 ${archivedCount} 个${extraStr}`,
  };
}

/**
 * Targeted Single-Item Pending Staging Archive (待确认单条直归档):
 * - Fast path (when `stagingFiles` was captured at discovery time): 0 directory list calls on 115 staging!
 *   Directly renames, deduplicates against destination folder cache, moves recorded FIDs, writes .strm,
 *   and cleans ONLY the touched staging subfolder(s) if empty.
 * - Legacy fallback (for older pending items without `stagingFiles`): NEVER crawls drive root ('0')
 *   or library root; only inspects matching folder(s) inside a dedicated stagingCid, or returns
 *   `stagingMissing: true` so the caller can fall back to the share URL.
 */
export async function archivePendingStagedItem115Real(params: {
  cookie: string;
  stagingCid: string;
  libraryRootCid: string;
  sub: Subscription;
  categoryDirs: { movie: string; tv: string; anime: string; documentary: string };
  customReplaceRules?: Array<[string, string]>;
  upgradeDeleteOld?: boolean;
  strmConfig?: {
    enable: boolean;
    dir: string;
    baseUrl: string;
    secret: string;
  };
  stagingFiles?: PendingStagedFileRef[];
  stagingFolderCids?: string[];
  stagingRxCid?: string;
  rawFolderHint?: string;
}): Promise<{
  ok: boolean;
  archivedCount: number;
  skippedDupCount: number;
  strmGenerated: number;
  upgradedCleaned: number;
  junkCleaned: number;
  stagingMissing?: boolean;
  rateLimited?: boolean;
  usedDirectFileList: boolean;
  archivePath?: string;
  renamedFiles: Array<{ oldName: string; newName: string }>;
  msg: string;
}> {
  if (!params.cookie.trim()) {
    return {
      ok: false,
      archivedCount: 0,
      skippedDupCount: 0,
      strmGenerated: 0,
      upgradedCleaned: 0,
      junkCleaned: 0,
      usedDirectFileList: false,
      renamedFiles: [],
      msg: '未登录 115 网盘，请先在「网盘与分类路径」扫码登录 115',
    };
  }

  interface TargetEntry {
    file: P115FileEntry;
    parentCid: string;
    parentHint: string;
  }

  const rootStagingCid = String(params.stagingCid || '').trim();
  const libRootCid = String(params.libraryRootCid || '').trim();
  const videos: TargetEntry[] = [];
  const subtitles: TargetEntry[] = [];
  const folderCleanOrder: string[] = [];
  const recordedVideos = (params.stagingFiles || []).filter(
    (f) => f && f.fid && !f.isSubtitle && VIDEO_EXT_RE.test(f.name)
  );
  const recordedSubtitles = (params.stagingFiles || []).filter(
    (f) => f && f.fid && (f.isSubtitle || SUBTITLE_EXT_RE.test(f.name))
  );
  const usedDirectFileList = recordedVideos.length > 0;
  let rateLimitErr = '';

  if (usedDirectFileList) {
    // Fast Path: 0 directory list calls on 115 staging!
    for (const sf of recordedVideos) {
      videos.push({
        file: {
          fid: sf.fid,
          cid: sf.cid || rootStagingCid || '0',
          pickCode: sf.pickCode || '',
          name: sf.name,
          isDir: false,
          size: Number(sf.size || 0),
          sha1: sf.sha1 || undefined,
        },
        parentCid: sf.cid || rootStagingCid || '0',
        parentHint: sf.parentHint || params.rawFolderHint || '',
      });
    }
    for (const sf of recordedSubtitles) {
      subtitles.push({
        file: {
          fid: sf.fid,
          cid: sf.cid || rootStagingCid || '0',
          pickCode: sf.pickCode || '',
          name: sf.name,
          isDir: false,
          size: Number(sf.size || 0),
          sha1: sf.sha1 || undefined,
        },
        parentCid: sf.cid || rootStagingCid || '0',
        parentHint: sf.parentHint || params.rawFolderHint || '',
      });
    }
    for (const cid of params.stagingFolderCids || []) {
      if (cid && cid !== '0' && cid !== rootStagingCid && cid !== libRootCid) {
        folderCleanOrder.push(cid);
      }
    }
    if (
      params.stagingRxCid &&
      params.stagingRxCid !== '0' &&
      params.stagingRxCid !== rootStagingCid &&
      params.stagingRxCid !== libRootCid
    ) {
      folderCleanOrder.push(params.stagingRxCid);
    }
  } else {
    // Legacy Fallback for older pending items created before staging_files tracking:
    // Strictly refuse scanning drive root ('0') or library root so we NEVER trigger 115 risk control.
    if (!rootStagingCid || rootStagingCid === '0' || (libRootCid && rootStagingCid === libRootCid)) {
      return {
        ok: false,
        archivedCount: 0,
        skippedDupCount: 0,
        strmGenerated: 0,
        upgradedCleaned: 0,
        junkCleaned: 0,
        stagingMissing: true,
        usedDirectFileList: false,
        renamedFiles: [],
        msg: '该旧版待确认条目未记录暂存文件清单，且未配置独立 115 中转暂存目录（已禁止扫描网盘根目录以防触发风控）',
      };
    }

    const matchNorms = [
      params.rawFolderHint,
      params.sub.official,
      params.sub.title,
      ...(params.sub.alias || '').split(/[\/|,，、;；]+/),
    ]
      .map((s) => normalizeText(String(s || '').trim()))
      .filter((s) => s.length >= 2);
    const matchesTargetName = (name: string): boolean => {
      if (matchNorms.length === 0) return false;
      const norm = normalizeText(name);
      if (!norm || norm.length < 2) return false;
      return matchNorms.some((m) => norm.includes(m) || m.includes(norm));
    };

    const topListed = await list115AllFilesReal(params.cookie, rootStagingCid, 200);
    if (topListed.rateLimited) {
      return {
        ok: false,
        archivedCount: 0,
        skippedDupCount: 0,
        strmGenerated: 0,
        upgradedCleaned: 0,
        junkCleaned: 0,
        rateLimited: true,
        usedDirectFileList: false,
        renamedFiles: [],
        msg: topListed.error || '115 触发频率保护，请稍后重试',
      };
    }
    if (!topListed.ok) {
      return {
        ok: false,
        archivedCount: 0,
        skippedDupCount: 0,
        strmGenerated: 0,
        upgradedCleaned: 0,
        junkCleaned: 0,
        stagingMissing: true,
        usedDirectFileList: false,
        renamedFiles: [],
        msg: topListed.error || '读取 115 暂存目录失败',
      };
    }

    const collectMatchedDir = async (dirFid: string, hint: string, depth: number) => {
      if (rateLimitErr || depth > 2 || videos.length >= 120) return;
      const inner = await list115AllFilesReal(params.cookie, dirFid, 200);
      if (inner.rateLimited) {
        rateLimitErr = inner.error || '115 触发频率保护';
        return;
      }
      if (!inner.ok) return;
      for (const item of inner.items) {
        if (rateLimitErr || videos.length >= 120) break;
        if (item.isDir) {
          if (isScrapedJunkDir(item.name)) continue;
          const nextHint = [hint, item.name].filter(Boolean).join(' ');
          await collectMatchedDir(item.fid, nextHint, depth + 1);
        } else if (VIDEO_EXT_RE.test(item.name)) {
          videos.push({ file: item, parentCid: dirFid, parentHint: hint });
        } else if (SUBTITLE_EXT_RE.test(item.name)) {
          subtitles.push({ file: item, parentCid: dirFid, parentHint: hint });
        }
      }
      folderCleanOrder.push(dirFid);
    };

    // 1) Inspect directly matched top-level folders & videos first (0 scan of unrelated folders)
    const rxFolders: P115FileEntry[] = [];
    for (const item of topListed.items) {
      if (rateLimitErr) break;
      if (item.isDir) {
        if (CS_RX_FOLDER_RE.test(item.name)) {
          rxFolders.push(item);
          continue;
        }
        if (matchesTargetName(item.name)) {
          await collectMatchedDir(item.fid, item.name, 1);
        }
      } else if (VIDEO_EXT_RE.test(item.name) && matchesTargetName(item.name)) {
        videos.push({ file: item, parentCid: rootStagingCid, parentHint: '' });
      } else if (SUBTITLE_EXT_RE.test(item.name) && matchesTargetName(item.name)) {
        subtitles.push({ file: item, parentCid: rootStagingCid, parentHint: '' });
      }
    }

    // 2) Only if not yet found, check inside _cs_rx_* staging batches (max 10 recent batches, stop on first match!)
    if (videos.length === 0 && !rateLimitErr && rxFolders.length > 0) {
      rxFolders.sort((a, b) => b.name.localeCompare(a.name));
      for (const rxDir of rxFolders.slice(0, 10)) {
        if (rateLimitErr || videos.length > 0) break;
        const rxListed = await list115AllFilesReal(params.cookie, rxDir.fid, 100);
        if (rxListed.rateLimited) {
          rateLimitErr = rxListed.error || '115 触发频率保护';
          break;
        }
        if (!rxListed.ok) continue;
        let matchedInRx = false;
        for (const child of rxListed.items) {
          if (rateLimitErr) break;
          if (child.isDir && !isScrapedJunkDir(child.name) && matchesTargetName(child.name)) {
            await collectMatchedDir(child.fid, child.name, 1);
            matchedInRx = true;
          } else if (!child.isDir && VIDEO_EXT_RE.test(child.name) && matchesTargetName(child.name)) {
            videos.push({ file: child, parentCid: rxDir.fid, parentHint: '' });
            matchedInRx = true;
          } else if (!child.isDir && SUBTITLE_EXT_RE.test(child.name) && matchesTargetName(child.name)) {
            subtitles.push({ file: child, parentCid: rxDir.fid, parentHint: '' });
          }
        }
        if (matchedInRx) {
          folderCleanOrder.push(rxDir.fid);
        }
      }
    }

    if (rateLimitErr && videos.length === 0) {
      return {
        ok: false,
        archivedCount: 0,
        skippedDupCount: 0,
        strmGenerated: 0,
        upgradedCleaned: 0,
        junkCleaned: 0,
        rateLimited: true,
        usedDirectFileList: false,
        renamedFiles: [],
        msg: rateLimitErr,
      };
    }

    if (videos.length === 0) {
      return {
        ok: false,
        archivedCount: 0,
        skippedDupCount: 0,
        strmGenerated: 0,
        upgradedCleaned: 0,
        junkCleaned: 0,
        stagingMissing: true,
        usedDirectFileList: false,
        renamedFiles: [],
        msg: `115 暂存目录中未找到《${params.sub.official || params.sub.title}》对应文件（可能已清理或已入库）`,
      };
    }
  }

  // Build target paths & filenames for params.sub
  const sub = params.sub;
  const cls = classifyMediaCategory({
    mediaType: sub.media_type,
    genres: sub.genres,
    region: sub.region,
    categoryDirs: params.categoryDirs,
    categoryOverride: sub.category_override,
    title: sub.official || sub.title,
    alias: sub.alias,
    overview: sub.overview,
  });
  const displayTitle = sub.official || sub.title;
  const showDir = `${displayTitle}${sub.year ? ` (${sub.year})` : ''}${sub.tmdb_id ? ` {tmdb-${sub.tmdb_id}}` : ''}`;

  interface PlannedGroup {
    targetSegments: string[];
    parentCid: string;
    mediaType: MediaType;
    items: Array<{ file: P115FileEntry; finalName: string; isVideo: boolean }>;
  }
  const groupMap = new Map<string, PlannedGroup>();
  const videoRefs: Array<{
    parentCid: string;
    origStem: string;
    finalStem: string;
    groupKey: string;
  }> = [];

  for (const entry of videos) {
    const ext = entry.file.name.match(/(\.[A-Za-z0-9]{2,5})$/)?.[1] || '.mkv';
    const adPolluted = isAdPollutedFileName(entry.file.name);
    const cleanFileName = adPolluted ? stripAdPromoSegments(entry.file.name) : entry.file.name;
    const cleanParentHint =
      entry.parentHint && isAdPollutedFileName(entry.parentHint)
        ? stripAdPromoSegments(entry.parentHint)
        : entry.parentHint;
    const evalNote = cleanParentHint
      ? `${cleanParentHint} ${cleanFileName || ext}`.trim()
      : cleanFileName || entry.file.name;

    const ev = evaluateMatchAndNaming({
      subTitle: displayTitle,
      alias: sub.alias,
      subYear: sub.year,
      tmdbId: sub.tmdb_id,
      mediaType: sub.media_type,
      genres: sub.genres,
      region: sub.region,
      categoryOverride: sub.category_override,
      overview: sub.overview,
      categoryDirs: params.categoryDirs,
      note: evalNote,
      fileNameOnly: cleanFileName || entry.file.name,
      seasonMap: sub.season_map,
      ext: ext.replace(/^\./, ''),
      customReplaceRules: params.customReplaceRules,
    });

    const targetSegments = [cls.categoryFolder, cls.subCategory, showDir];
    if (ev.season_dir) targetSegments.push(ev.season_dir);
    const finalName = ev.formatted_file;

    const key = `${entry.parentCid}::${targetSegments.join('/')}`;
    let grp = groupMap.get(key);
    if (!grp) {
      grp = {
        targetSegments,
        parentCid: entry.parentCid,
        mediaType: sub.media_type,
        items: [],
      };
      groupMap.set(key, grp);
    }
    grp.items.push({ file: entry.file, finalName, isVideo: true });
    videoRefs.push({
      parentCid: entry.parentCid,
      origStem: entry.file.name.replace(VIDEO_EXT_RE, '').toLowerCase(),
      finalStem: finalName.replace(/\.[A-Za-z0-9]{2,5}$/, ''),
      groupKey: key,
    });
  }

  for (const subEntry of subtitles) {
    const { stem: subStemRaw, suffix } = extractSubtitleLangAndExt(subEntry.file.name);
    const subStem = subStemRaw.toLowerCase();
    const siblings = videoRefs.filter((v) => v.parentCid === subEntry.parentCid);
    const matched =
      siblings.find((v) => v.origStem === subStem || subStem.startsWith(`${v.origStem}.`)) ||
      (siblings.length === 1 ? siblings[0] : undefined);
    if (!matched) continue;
    const grp = groupMap.get(matched.groupKey);
    if (!grp) continue;
    grp.items.push({ file: subEntry.file, finalName: `${matched.finalStem}${suffix}`, isVideo: false });
  }

  let archivedCount = 0;
  let skippedDupCount = 0;
  let strmGenerated = 0;
  let upgradedCleaned = 0;
  let moveFailureMsg = '';
  let lastArchivePath = '';
  const renamedFiles: Array<{ oldName: string; newName: string }> = [];

  for (const grp of groupMap.values()) {
    if (rateLimitErr) break;
    const ensured = await ensure115PathReal(params.cookie, params.libraryRootCid, grp.targetSegments);
    if (!ensured.ok || !ensured.cid) {
      if (ensured.error && /频率|限流|风控|频繁|验证码/i.test(ensured.error)) {
        rateLimitErr = ensured.error;
        break;
      }
      moveFailureMsg = ensured.error || '创建目标分类目录失败';
      continue;
    }

    const destListed = await list115FolderFilesCachedReal(params.cookie, ensured.cid, 3000);
    if (destListed.rateLimited) {
      rateLimitErr = destListed.error || '115 触发频率保护';
      break;
    }
    const existingInDest = destListed.ok ? [...destListed.items] : [];

    const { keepItems, skipItems, skippedVideoCount } = classifyIncomingAgainstExisting115Folder(
      grp.items,
      existingInDest,
      grp.mediaType
    );
    if (skipItems.length > 0) {
      const delSkip = await delete115Real(
        params.cookie,
        skipItems.map((x) => x.file.fid)
      );
      if (delSkip.rateLimited) {
        rateLimitErr = delSkip.error || '115 触发频率保护';
        break;
      }
      skippedDupCount += skippedVideoCount;
    }
    if (keepItems.length === 0) {
      lastArchivePath = `/${grp.targetSegments.join('/')}`;
      continue;
    }

    const toRename = keepItems
      .filter((x) => x.finalName !== x.file.name)
      .map((x) => ({ fid: x.file.fid, newName: x.finalName, oldName: x.file.name }));
    if (toRename.length > 0) {
      const rn = await batchRename115Real(
        params.cookie,
        toRename.map((x) => ({ fid: x.fid, newName: x.newName })),
        grp.parentCid
      );
      if (rn.rateLimited) {
        rateLimitErr = rn.error || '115 触发频率保护';
        break;
      }
      if (rn.ok) {
        for (const x of toRename) {
          renamedFiles.push({ oldName: x.oldName, newName: x.newName });
        }
      }
    }

    const mv = await move115Real(
      params.cookie,
      keepItems.map((x) => x.file.fid),
      ensured.cid
    );
    if (!mv.ok) {
      if (mv.rateLimited) {
        rateLimitErr = mv.error || '115 触发频率保护';
        break;
      }
      moveFailureMsg = mv.error || '115 移动文件失败';
      continue;
    }

    lastArchivePath = `/${grp.targetSegments.join('/')}`;
    const movedEntries: P115FileEntry[] = keepItems.map((kept) => ({
      ...kept.file,
      cid: ensured.cid!,
      name: kept.finalName,
    }));
    existingInDest.push(...movedEntries);
    mutate115FolderCache(params.cookie, ensured.cid, {
      added: movedEntries,
      relPath: grp.targetSegments.join('/'),
    });

    const movedVideos = keepItems.filter((x) => x.isVideo);
    archivedCount += movedVideos.length;

    const dedup = await clean115DuplicateEpisodesInFolderReal(params.cookie, ensured.cid, grp.mediaType, {
      deleteLowerQuality: Boolean(params.upgradeDeleteOld),
      strmDir: params.strmConfig?.enable ? params.strmConfig.dir : undefined,
      relativeSegments: grp.targetSegments,
      prelistedItems: existingInDest,
    });
    const removedFidSet = new Set<string>();
    if (dedup.ok && dedup.removed > 0) {
      upgradedCleaned += dedup.removed;
      for (const rf of dedup.removedFids) removedFidSet.add(rf);
    }

    if (params.strmConfig?.enable) {
      for (const item of movedVideos) {
        if (!item.file.pickCode || removedFidSet.has(item.file.fid)) continue;
        const wr = writeStrmFile({
          strmRoot: params.strmConfig.dir,
          baseUrl: params.strmConfig.baseUrl,
          secret: params.strmConfig.secret,
          relativeSegments: grp.targetSegments,
          mediaFileName: item.finalName,
          pickCode: item.file.pickCode,
        });
        if (wr.ok) {
          strmGenerated += 1;
          if (wr.strmPath) {
            recordStrmManifestEntry({
              strmRoot: params.strmConfig.dir,
              strmPath: wr.strmPath,
              fid: item.file.fid,
              pickCode: item.file.pickCode,
              fileName: item.finalName,
            });
          }
        }
      }
    }
  }

  // Clean ONLY the touched staging subfolder(s) bottom-up if empty or containing only scraped junk
  let junkCleaned = 0;
  if (!rateLimitErr && (archivedCount > 0 || skippedDupCount > 0) && folderCleanOrder.length > 0) {
    const visitedClean = new Set<string>();
    for (const dirCid of folderCleanOrder) {
      if (rateLimitErr || !dirCid || visitedClean.has(dirCid)) continue;
      if (dirCid === '0' || dirCid === rootStagingCid || dirCid === libRootCid) continue;
      visitedClean.add(dirCid);
      const chk = await list115FilesReal(params.cookie, dirCid, 25);
      if (chk.rateLimited) break;
      if (!chk.ok) continue;
      if (chk.items.length === 0) {
        await delete115Real(params.cookie, [dirCid]);
        continue;
      }
      const allJunk = chk.items.every((it) => (it.isDir ? isScrapedJunkDir(it.name) : isScrapedJunkFile(it.name)));
      if (allJunk) {
        const delJunk = await delete115Real(
          params.cookie,
          chk.items.map((it) => it.fid)
        );
        if (delJunk.ok) {
          junkCleaned += chk.items.length;
          await delete115Real(params.cookie, [dirCid]);
        }
      }
    }
  }

  if (rateLimitErr && archivedCount === 0 && skippedDupCount === 0) {
    return {
      ok: false,
      archivedCount: 0,
      skippedDupCount: 0,
      strmGenerated: 0,
      upgradedCleaned: 0,
      junkCleaned: 0,
      rateLimited: true,
      usedDirectFileList,
      renamedFiles,
      msg: rateLimitErr,
    };
  }

  if (archivedCount === 0 && skippedDupCount === 0) {
    const looksMissing =
      usedDirectFileList &&
      /不存在|已删除|找不到|not\s*found|missing|无效/i.test(moveFailureMsg || '');
    return {
      ok: false,
      archivedCount: 0,
      skippedDupCount: 0,
      strmGenerated: 0,
      upgradedCleaned: 0,
      junkCleaned: 0,
      stagingMissing: looksMissing || undefined,
      usedDirectFileList,
      renamedFiles,
      msg: moveFailureMsg || '115 暂存文件归档失败（暂存区文件可能已被手动移走或删除）',
    };
  }

  const extras: string[] = [];
  if (usedDirectFileList) extras.push('免扫盘直归档');
  if (skippedDupCount > 0) extras.push(`跳过库内重复 ${skippedDupCount} 个`);
  if (strmGenerated > 0) extras.push(`生成 ${strmGenerated} 个 STRM`);
  if (upgradedCleaned > 0) extras.push(`清理旧版 ${upgradedCleaned} 个`);
  if (junkCleaned > 0) extras.push(`清理残留杂项 ${junkCleaned} 项`);
  if (rateLimitErr) extras.push(`后续触发限流：${rateLimitErr}`);
  const extraStr = extras.length > 0 ? `（${extras.join('，')}）` : '';

  return {
    ok: true,
    archivedCount,
    skippedDupCount,
    strmGenerated,
    upgradedCleaned,
    junkCleaned,
    usedDirectFileList,
    archivePath: lastArchivePath || undefined,
    renamedFiles,
    msg: `已定向归档《${displayTitle}》${archivedCount} 个视频${extraStr}`,
  };
}

/**
 * Recursively merges duplicate "(1)" / "（1）" folders under 115 media library root
 * back into their canonical sibling folder (e.g. "剑来 (2024) {tmdb-...}(1)" -> "剑来 (2024) {tmdb-...}").
 */
export async function merge115DuplicateFoldersReal(
  cookie: string,
  libraryRootCid: string
): Promise<{
  ok: boolean;
  mergedFolders: number;
  movedItems: number;
  renamedOrphans: number;
  msg: string;
}> {
  if (!cookie.trim()) {
    return { ok: false, mergedFolders: 0, movedItems: 0, renamedOrphans: 0, msg: '未登录 115 网盘' };
  }

  let mergedFolders = 0;
  let movedItems = 0;
  let renamedOrphans = 0;
  let rateLimitErr = '';

  const mergeFolderInto = async (srcCid: string, dstCid: string, depth: number): Promise<void> => {
    if (rateLimitErr || depth > 4 || srcCid === dstCid) return;
    const srcList = await list115AllFilesReal(cookie, srcCid, 500);
    if (srcList.rateLimited) {
      rateLimitErr = srcList.error || '115 触发频率保护';
      return;
    }
    const dstList = await list115AllFilesReal(cookie, dstCid, 500);
    if (dstList.rateLimited) {
      rateLimitErr = dstList.error || '115 触发频率保护';
      return;
    }
    if (!srcList.ok || !dstList.ok) return;

    const dstDirs = dstList.items.filter((x) => x.isDir);
    const dstFileNames = new Set(
      dstList.items.filter((x) => !x.isDir).map((x) => x.name.trim().toLowerCase())
    );

    const filesToMove: string[] = [];
    for (const item of srcList.items) {
      if (rateLimitErr) return;
      if (item.isDir) {
        const cleanDirName = stripDuplicateSuffix(item.name).base;
        const matchDstDir = findMatching115Dir(dstDirs, cleanDirName);
        if (matchDstDir) {
          await mergeFolderInto(item.fid, matchDstDir.fid, depth + 1);
          if (rateLimitErr) return;
          const check = await list115FilesReal(cookie, item.fid, 5);
          if (check.rateLimited) {
            rateLimitErr = check.error || '115 触发频率保护';
            return;
          }
          if (check.ok && check.items.length === 0) {
            await delete115Real(cookie, [item.fid]);
          }
        } else {
          if (cleanDirName !== item.name) {
            const rn = await rename115Real(cookie, item.fid, cleanDirName, srcCid);
            if (rn.rateLimited) {
              rateLimitErr = rn.error || '115 触发频率保护';
              return;
            }
          }
          const mv = await move115Real(cookie, [item.fid], dstCid);
          if (mv.rateLimited) {
            rateLimitErr = mv.error || '115 触发频率保护';
            return;
          }
          if (mv.ok) movedItems += 1;
        }
      } else {
        if (!dstFileNames.has(item.name.trim().toLowerCase())) {
          filesToMove.push(item.fid);
        }
      }
    }

    if (filesToMove.length > 0 && !rateLimitErr) {
      const mv = await move115Real(cookie, filesToMove, dstCid);
      if (mv.rateLimited) {
        rateLimitErr = mv.error || '115 触发频率保护';
        return;
      }
      if (mv.ok) movedItems += filesToMove.length;
    }
  };

  const scanLevel = async (parentCid: string, depth: number): Promise<void> => {
    if (rateLimitErr || depth > 3) return;
    const listed = await list115AllFilesReal(cookie, parentCid, 800);
    if (listed.rateLimited) {
      rateLimitErr = listed.error || '115 触发频率保护';
      return;
    }
    if (!listed.ok) return;

    const dirs = listed.items.filter((x) => x.isDir);
    const deletedCids = new Set<string>();

    for (const d of dirs) {
      if (rateLimitErr) return;
      const { base, isDup } = stripDuplicateSuffix(d.name);
      if (!isDup) continue;

      const canonical = findMatching115Dir(
        dirs.filter((x) => x.fid !== d.fid && !deletedCids.has(x.fid) && !stripDuplicateSuffix(x.name).isDup),
        base
      );

      if (canonical) {
        await mergeFolderInto(d.fid, canonical.fid, 0);
        if (rateLimitErr) return;
        const remain = await list115FilesReal(cookie, d.fid, 5);
        if (remain.rateLimited) {
          rateLimitErr = remain.error || '115 触发频率保护';
          return;
        }
        if (remain.ok && remain.items.length === 0) {
          await delete115Real(cookie, [d.fid]);
          deletedCids.add(d.fid);
        }
        mergedFolders += 1;
      } else {
        const rn = await rename115Real(cookie, d.fid, base, parentCid);
        if (rn.rateLimited) {
          rateLimitErr = rn.error || '115 触发频率保护';
          return;
        }
        if (rn.ok) renamedOrphans += 1;
      }
    }

    for (const d of dirs) {
      if (rateLimitErr) return;
      if (deletedCids.has(d.fid)) continue;
      await scanLevel(d.fid, depth + 1);
    }
  };

  await scanLevel(libraryRootCid || '0', 0);
  clear115DirCache();

  if (rateLimitErr) {
    return {
      ok: false,
      mergedFolders,
      movedItems,
      renamedOrphans,
      msg: `${rateLimitErr}（暂停前已合并 ${mergedFolders} 个目录，迁移 ${movedItems} 项）`,
    };
  }
  if (mergedFolders === 0 && renamedOrphans === 0) {
    return {
      ok: true,
      mergedFolders: 0,
      movedItems: 0,
      renamedOrphans: 0,
      msg: '115 媒体库扫描完成，未发现带 (1) 后缀的重复目录',
    };
  }
  return {
    ok: true,
    mergedFolders,
    movedItems,
    renamedOrphans,
    msg: `已合并 ${mergedFolders} 个重复 (1) 目录（迁移 ${movedItems} 项），修正 ${renamedOrphans} 个孤立后缀目录`,
  };
}

export type LibraryRectifyExecPlan =
  | {
      op: 'move_or_merge_dir';
      fid: string;
      parentCid: string;
      currentName: string;
      targetSubCatSegments: [string, string];
      canonicalShowDir: string;
    }
  | {
      op: 'merge_dup_dir';
      srcCid: string;
      parentCid: string;
      dstCid?: string;
      cleanName: string;
    }
  | {
      op: 'route_video_to_sub';
      fids: string[];
      parentCid: string;
      renames: Array<{ fid: string; newName: string }>;
      targetSegments: string[];
    }
  | {
      op: 'trash_files';
      fids: string[];
      parentCid?: string;
      primaryFileName?: string;
    };

const SEASON_FOLDER_RE = /^(season\s*\d+|specials?|sp|ova|第\s*[0-9一二三四五六七八九十]+\s*[季部]|年番\s*\d+)$/i;

const VIRTUAL_ROOT_SEG_RE = /^(?:115\s*)?根目录$/i;

const KNOWN_SUBCAT_DIR_RE =
  /^(?:华语电影|欧美电影|外语电影|日韩电影|动画电影|其他电影|国产剧|欧美剧|日韩剧|海外剧|其他剧集|国产动画|日本动漫|欧美动画|其他动画|华语纪录片|海外纪录片|电影|剧集|电视剧|动漫|动画|纪录片|综艺)$/i;

export function splitCloudPathSegments(p: string): string[] {
  const segs = String(p || '')
    .split('/')
    .map((s) => s.trim())
    .filter(Boolean);
  while (segs.length > 0 && VIRTUAL_ROOT_SEG_RE.test(segs[0])) {
    segs.shift();
  }
  return segs;
}

export interface LibraryRectifySubCorrection {
  subId: number;
  region?: MediaRegion;
  alias?: string;
  genres?: string[];
  tmdbId?: number;
}

/**
 * Read-only multi-path 115 media library audit (媒体库扫描矫正 - 预览阶段):
 * Supports scanning the entire media library root OR any user-selected list of 115 folders.
 * Detects:
 * 1) Misclassified show directories (e.g., 玩具总动员 in 动漫/欧美动画 -> 电影/动画电影)
 * 2) Duplicate "(1)" / "（1）" directories
 * 3) Mixed wrong-format / wrong-year / unrelated videos inside a show directory
 * 4) Duplicate lower-quality episodes in the same folder
 * 5) Loose unorganized videos in manually selected directories
 * 6) Empty directories & leftover pure-scraped-junk folders (nfo/jpg/extrafanart)
 */
export async function scan115LibraryAuditReal(params: {
  cookie: string;
  libraryRootCid: string;
  libraryRootPath?: string;
  stagingCid?: string;
  stagingPath?: string;
  targetRoots?: LibraryRectifyTargetRoot[];
  subs: Subscription[];
  categoryDirs: { movie: string; tv: string; anime: string; documentary: string };
  tmdbBase?: string;
  tmdbApiKey?: string;
  customReplaceRules?: Array<[string, string]>;
  protectedStagingFolders?: string[];
  upgradeDeleteOld?: boolean;
  onProgress?: (p: {
    stage: string;
    currentPath: string;
    scannedDirs: number;
    scannedShows: number;
    scannedVideos: number;
    foundIssues: number;
    event?: string;
  }) => void;
  shouldCancel?: () => boolean;
}): Promise<{
  ok: boolean;
  scannedRoots: LibraryRectifyTargetRoot[];
  scannedDirs: number;
  scannedShows: number;
  scannedVideos: number;
  rateLimited: boolean;
  cancelled?: boolean;
  items: LibraryRectifyItem[];
  plans: Record<string, LibraryRectifyExecPlan>;
  subCorrections: LibraryRectifySubCorrection[];
  msg: string;
}> {
  if (!params.cookie.trim()) {
    return {
      ok: false,
      scannedRoots: [],
      scannedDirs: 0,
      scannedShows: 0,
      scannedVideos: 0,
      rateLimited: false,
      items: [],
      plans: {},
      subCorrections: [],
      msg: '未登录 115 网盘，请先在「网盘与分类路径」扫码登录 115',
    };
  }

  const libRootCid = String(params.libraryRootCid || '0').trim() || '0';
  const libRootSegs = splitCloudPathSegments(params.libraryRootPath || '');
  const normalizedLibRootPath = libRootSegs.length > 0 ? `/${libRootSegs.join('/')}` : '/';
  const requestedRoots = (params.targetRoots || [])
    .filter((r) => r && String(r.cid || '').trim())
    .map((r) => {
      const segs = splitCloudPathSegments(r.path || '');
      return {
        cid: String(r.cid).trim(),
        path: segs.length > 0 ? `/${segs.join('/')}` : '/',
      };
    });

  const effectiveRoots: LibraryRectifyTargetRoot[] =
    requestedRoots.length > 0
      ? requestedRoots
      : [{ cid: libRootCid, path: normalizedLibRootPath }];

  const isDefaultFullScan = requestedRoots.length === 0;
  const items: LibraryRectifyItem[] = [];
  const plans: Record<string, LibraryRectifyExecPlan> = {};
  const subCorrectionMap = new Map<number, LibraryRectifySubCorrection>();
  const visitedCids = new Set<string>();
  let scannedDirs = 0;
  let scannedShows = 0;
  let scannedVideos = 0;
  let seq = 0;
  let rateLimitErr = '';
  let cancelled = false;
  const MAX_DIRS = 800;

  const emitProgress = (stage: string, currentPath: string, event?: string) => {
    try {
      params.onProgress?.({
        stage,
        currentPath,
        scannedDirs,
        scannedShows,
        scannedVideos,
        foundIssues: items.length,
        event,
      });
    } catch {
      // ignore progress hook error
    }
  };

  const isCancelled = (): boolean => {
    if (!cancelled && params.shouldCancel?.()) {
      cancelled = true;
    }
    return cancelled;
  };

  const addIssue = (item: Omit<LibraryRectifyItem, 'id'>, plan: LibraryRectifyExecPlan) => {
    const id = `rect_${++seq}`;
    items.push({ id, ...item });
    plans[id] = plan;
    emitProgress('检出异常待核验', item.currentPath, `检出 [${item.actionLabel}] ${item.title}`);
  };

  interface ResolvedShowMeta {
    title: string;
    alias: string;
    year: string;
    tmdbId: number;
    mediaType: MediaType;
    genres: string[];
    region: MediaRegion;
    categoryOverride?: MediaCategory | '';
    overview: string;
    hasCrossFormatCounterpart?: boolean;
    counterpartYear?: string;
    source: string;
  }

  const tmdbDetailCache = new Map<string, ResolvedShowMeta | null>();
  const tmdbSearchCache = new Map<string, RankingItem | null>();

  const lookupTmdbSearchSmart = async (
    rawQuery: string,
    hintYear: string,
    preferTv: boolean
  ): Promise<{ item: RankingItem; matchedAliases: string[] } | null> => {
    if (!params.tmdbApiKey?.trim()) return null;
    const cleaned = cleanTitleForDiscovery(rawQuery, params.customReplaceRules).slice(0, 36);
    if (!cleaned || cleaned.length < 2) return null;
    const key = `${cleaned}::${hintYear}::${preferTv ? 'tv' : 'movie'}`;
    if (tmdbSearchCache.has(key)) {
      const cached = tmdbSearchCache.get(key);
      return cached ? { item: cached, matchedAliases: [] } : null;
    }

    const resolved = await smartResolveTmdbCandidate({
      base: params.tmdbBase || 'https://api.themoviedb.org/3',
      apiKey: params.tmdbApiKey,
      query: cleaned,
      hintYear,
      preferMediaType: preferTv ? 'tv' : 'movie',
      customReplaceRules: params.customReplaceRules,
      minSim: 0.72,
    });
    tmdbSearchCache.set(key, resolved.item);
    return resolved.item ? { item: resolved.item, matchedAliases: resolved.matchedAliases } : null;
  };

  const resolveShowMeta = async (
    rawFolderName: string,
    hasEpisodicContent: boolean
  ): Promise<ResolvedShowMeta | null> => {
    const tmdbMatch = rawFolderName.match(/\{tmdb-(\d+)\}/i);
    const parsedTmdbId = tmdbMatch ? Number(tmdbMatch[1]) : 0;
    const yearMatch = rawFolderName.match(/[（(](19[5-9]\d|20[0-3]\d)[)）]/);
    const parsedYear = yearMatch ? yearMatch[1] : '';
    const strippedName = rawFolderName
      .replace(/\{tmdb-\d+\}/gi, '')
      .replace(/[（(](19[5-9]\d|20[0-3]\d)[)）]/g, '')
      .trim();
    const normFolder = normalizeText(strippedName);

    const verifySubMetaWithTmdb = async (sub: Subscription): Promise<ResolvedShowMeta> => {
      const baseTitle = sub.official || sub.title;
      let effectiveRegion: MediaRegion = inferSmartRegion({
        region: sub.region || '其他',
        title: baseTitle,
        alias: sub.alias || '',
        overview: sub.overview || '',
      });
      let effectiveGenres = sub.genres || [];
      let effectiveAlias = sub.alias || '';
      let effectiveTmdbId = sub.tmdb_id;
      let sourceLabel = `订阅 #${sub.id}`;

      const hasRealTmdbId = sub.tmdb_id > 0 && sub.tmdb_id < 9000000;
      const needsGenericGenres =
        effectiveGenres.length === 0 ||
        effectiveGenres.every((g) => g === '剧集' || g === '电影' || g === '剧情');

      // Cross-verify region/genres/original_title against authoritative TMDB unless user set an explicit category_override
      if (!sub.category_override && params.tmdbApiKey?.trim()) {
        let tmdbItem: RankingItem | null = null;
        if (hasRealTmdbId) {
          const cacheKey = `${sub.media_type}:${sub.tmdb_id}`;
          if (tmdbDetailCache.has(cacheKey)) {
            const cached = tmdbDetailCache.get(cacheKey);
            if (cached) {
              tmdbItem = {
                tmdb_id: cached.tmdbId,
                media_type: cached.mediaType,
                title: cached.title,
                original_title: cached.alias || undefined,
                year: cached.year,
                poster: '',
                vote: 0,
                popularity: 0,
                overview: cached.overview,
                genres: cached.genres,
                region: cached.region,
                res: { total: 0, by: {} },
              };
            }
          } else {
            const dRes = await fetchTmdbDetail({
              base: params.tmdbBase || 'https://api.themoviedb.org/3',
              apiKey: params.tmdbApiKey,
              tmdbId: sub.tmdb_id,
              mediaType: sub.media_type,
            });
            if (dRes.ok && dRes.item) {
              tmdbItem = dRes.item;
              tmdbDetailCache.set(cacheKey, {
                title: dRes.item.title,
                alias: dRes.item.original_title || '',
                year: dRes.item.year || sub.year || parsedYear,
                tmdbId: dRes.item.tmdb_id,
                mediaType: sub.media_type,
                genres: dRes.item.genres || [],
                region: dRes.item.region || '其他',
                overview: dRes.item.overview || '',
                source: `TMDB ${sub.media_type === 'movie' ? '电影' : '剧集'} #${dRes.item.tmdb_id}`,
              });
            } else {
              tmdbDetailCache.set(cacheKey, null);
            }
          }
        } else {
          // Synthetic Douban/Bangumi ID: search TMDB by title + year to get authoritative region/id
          const hitRes = await lookupTmdbSearchSmart(baseTitle, sub.year || parsedYear, sub.media_type === 'tv');
          if (hitRes?.item) {
            tmdbItem = hitRes.item;
            if (hitRes.item.tmdb_id > 0 && hitRes.item.tmdb_id < 9000000) {
              effectiveTmdbId = hitRes.item.tmdb_id;
            }
          }
        }

        if (tmdbItem) {
          if (tmdbItem.region && tmdbItem.region !== '其他') {
            effectiveRegion = tmdbItem.region;
          }
          if (!effectiveAlias && tmdbItem.original_title) {
            effectiveAlias = tmdbItem.original_title;
          }
          if (needsGenericGenres && tmdbItem.genres && tmdbItem.genres.length > 0) {
            effectiveGenres = tmdbItem.genres;
          }
          if (effectiveRegion !== sub.region) {
            sourceLabel = `TMDB ${sub.media_type === 'movie' ? '电影' : '剧集'} #${effectiveTmdbId}（已纠偏订阅区域：${sub.region || '其他'} → ${effectiveRegion}）`;
          }
        }
      }

      if (effectiveRegion !== sub.region && sourceLabel === `订阅 #${sub.id}`) {
        sourceLabel = `订阅 #${sub.id}（已纠偏区域：${sub.region || '其他'} → ${effectiveRegion}）`;
      }

      const correction: LibraryRectifySubCorrection = { subId: sub.id };
      let hasCorrection = false;
      if (effectiveRegion !== sub.region) {
        correction.region = effectiveRegion;
        hasCorrection = true;
      }
      if (!sub.alias && effectiveAlias) {
        correction.alias = effectiveAlias;
        hasCorrection = true;
      }
      if (needsGenericGenres && effectiveGenres !== sub.genres && effectiveGenres.length > 0) {
        correction.genres = effectiveGenres;
        hasCorrection = true;
      }
      if (!hasRealTmdbId && effectiveTmdbId > 0 && effectiveTmdbId < 9000000) {
        correction.tmdbId = effectiveTmdbId;
        hasCorrection = true;
      }
      if (hasCorrection) {
        subCorrectionMap.set(sub.id, correction);
      }

      return {
        title: baseTitle,
        alias: effectiveAlias,
        year: sub.year || parsedYear,
        tmdbId: effectiveTmdbId,
        mediaType: sub.media_type,
        genres: effectiveGenres,
        region: effectiveRegion,
        categoryOverride: sub.category_override,
        overview: sub.overview || '',
        source: sourceLabel,
      };
    };

    // 1. Check user subscriptions first (with TMDB region cross-verification to catch stale '华语' defaults)
    if (parsedTmdbId > 0) {
      const sameIdSubs = params.subs.filter((s) => s.tmdb_id === parsedTmdbId);
      const exactSub =
        sameIdSubs.find((s) => {
          const sim = computeTitleSimilarityFast(
            strippedName,
            s.official || s.title,
            s.alias || '',
            params.customReplaceRules || []
          );
          return sim >= 0.75;
        }) || (sameIdSubs.length === 1 ? sameIdSubs[0] : undefined);
      if (exactSub) {
        return await verifySubMetaWithTmdb(exactSub);
      }
    } else if (normFolder.length >= 2) {
      let bestSub: Subscription | null = null;
      let bestSim = 0;
      for (const s of params.subs) {
        const sim = computeTitleSimilarityFast(
          strippedName,
          s.official || s.title,
          s.alias || '',
          params.customReplaceRules || []
        );
        const yearOk = !parsedYear || !s.year || parsedYear === s.year;
        if (sim >= 0.85 && yearOk && sim > bestSim) {
          bestSim = sim;
          bestSub = s;
        }
      }
      if (bestSub) {
        return await verifySubMetaWithTmdb(bestSub);
      }
    }

    // 2. Authoritative TMDB detail lookup by {tmdb-id} (with alternative_titles AKA verification so e.g.
    // "海贼王 (1999) {tmdb-37854}" is NEVER rejected against TMDB zh-CN title "航海王"!)
    if (parsedTmdbId > 0 && params.tmdbApiKey?.trim()) {
      const order: MediaType[] = hasEpisodicContent ? ['tv', 'movie'] : ['movie', 'tv'];
      for (const mt of order) {
        const cacheKey = `${mt}:${parsedTmdbId}`;
        let resolved: ResolvedShowMeta | null = null;
        if (tmdbDetailCache.has(cacheKey)) {
          resolved = tmdbDetailCache.get(cacheKey) || null;
        } else {
          const detail = await fetchTmdbDetail({
            base: params.tmdbBase || 'https://api.themoviedb.org/3',
            apiKey: params.tmdbApiKey,
            tmdbId: parsedTmdbId,
            mediaType: mt,
          });
          if (detail.ok && detail.item) {
            const d = detail.item;
            resolved = {
              title: d.title,
              alias: d.original_title || '',
              year: d.year || parsedYear,
              tmdbId: parsedTmdbId,
              mediaType: mt,
              genres: d.genres || [],
              region: d.region || '其他',
              overview: d.overview || '',
              source: `TMDB ${mt === 'movie' ? '电影' : '剧集'} #${parsedTmdbId}`,
            };
            tmdbDetailCache.set(cacheKey, resolved);
          } else {
            tmdbDetailCache.set(cacheKey, null);
          }
        }
        if (!resolved) continue;

        let sim = computeTitleSimilarityFast(
          strippedName,
          resolved.title,
          resolved.alias,
          params.customReplaceRules || []
        );
        if (sim < 0.65 && strippedName) {
          const alts = await fetchTmdbAlternativeTitles({
            base: params.tmdbBase || 'https://api.themoviedb.org/3',
            apiKey: params.tmdbApiKey,
            mediaType: mt,
            tmdbId: parsedTmdbId,
          });
          if (alts.length > 0) {
            const mergedAlias = Array.from(
              new Set([resolved.alias, ...alts].filter(Boolean))
            ).join(', ');
            sim = computeTitleSimilarityFast(
              strippedName,
              resolved.title,
              mergedAlias,
              params.customReplaceRules || []
            );
            if (sim >= 0.65) {
              resolved = { ...resolved, alias: mergedAlias };
              tmdbDetailCache.set(cacheKey, resolved);
            }
          }
        }
        const explicitYearMatch =
          Boolean(parsedYear && resolved.year && Math.abs(Number(parsedYear) - Number(resolved.year)) <= 1);
        if (sim >= 0.65 || !strippedName || explicitYearMatch) {
          if (strippedName && !resolved.alias.includes(strippedName)) {
            resolved = {
              ...resolved,
              alias: [resolved.alias, strippedName].filter(Boolean).join(', '),
            };
          }
          return resolved;
        }
      }
    }

    // 3. Fallback TMDB search by folder name + year
    if (strippedName.length >= 2 && params.tmdbApiKey?.trim()) {
      const hitRes = await lookupTmdbSearchSmart(strippedName, parsedYear, hasEpisodicContent);
      if (hitRes?.item) {
        const hit = hitRes.item;
        const mergedAlias = Array.from(
          new Set([hit.original_title || '', ...hitRes.matchedAliases, strippedName].filter(Boolean))
        ).join(', ');
        return {
          title: hit.title,
          alias: mergedAlias,
          year: hit.year || parsedYear,
          tmdbId: hit.tmdb_id,
          mediaType: hit.media_type,
          genres: hit.genres || [],
          region: hit.region || '其他',
          overview: hit.overview || '',
          source: `TMDB 检索 #${hit.tmdb_id}`,
        };
      }
    }
    return null;
  };

  const getRelSegmentsFromLibrary = (fullPathSegs: string[]): string[] | null => {
    if (libRootSegs.length === 0) return fullPathSegs;
    if (fullPathSegs.length < libRootSegs.length) return null;
    for (let i = 0; i < libRootSegs.length; i++) {
      if (fullPathSegs[i].toLowerCase() !== libRootSegs[i].toLowerCase()) return null;
    }
    return fullPathSegs.slice(libRootSegs.length);
  };

  const auditShowFolder = async (
    showCid: string,
    parentCid: string,
    showName: string,
    fullPathSegs: string[],
    directChildren: P115FileEntry[]
  ) => {
    scannedShows += 1;
    const currentPathStr = '/' + fullPathSegs.join('/');

    // Collect videos + subtitles directly inside show folder and inside Season subfolders
    const folderBatches: Array<{
      folderCid: string;
      folderPath: string;
      isSeasonSubdir: boolean;
      subDirName?: string;
      videos: P115FileEntry[];
      subtitles: P115FileEntry[];
    }> = [];

    const directVideos = directChildren.filter((x) => !x.isDir && VIDEO_EXT_RE.test(x.name));
    const directSubs = directChildren.filter((x) => !x.isDir && SUBTITLE_EXT_RE.test(x.name));
    const subDirs = directChildren.filter((x) => x.isDir);

    if (directVideos.length > 0 || directSubs.length > 0) {
      folderBatches.push({
        folderCid: showCid,
        folderPath: currentPathStr,
        isSeasonSubdir: false,
        videos: directVideos,
        subtitles: directSubs,
      });
    }

    let hasSeasonDirs = false;
    const seasonDupHandled = new Set<string>();

    // Check duplicate (1) Season folders inside show
    for (const sd of subDirs) {
      const { base, isDup } = stripDuplicateSuffix(sd.name);
      if (!isDup) continue;
      const canonical = findMatching115Dir(
        subDirs.filter((x) => x.fid !== sd.fid && !stripDuplicateSuffix(x.name).isDup),
        base
      );
      seasonDupHandled.add(sd.fid);
      addIssue(
        {
          kind: 'duplicate_dir',
          severity: 'high',
          title: `${showName} / ${sd.name}`,
          currentPath: `${currentPathStr}/${sd.name}`,
          targetPath: canonical ? `合并至 ${currentPathStr}/${canonical.name}` : `重命名为 ${base}`,
          actionLabel: canonical ? '合并重复季目录' : '去除 (1) 后缀',
          reason: canonical
            ? `检测到与「${canonical.name}」重复的 (1) 季目录，可安全合并并删除空目录`
            : `检测到孤立的 (1) 后缀目录，可规范改名为「${base}」`,
          selectedByDefault: true,
        },
        {
          op: 'merge_dup_dir',
          srcCid: sd.fid,
          parentCid: showCid,
          dstCid: canonical?.fid,
          cleanName: base,
        }
      );
    }

    for (const sd of subDirs) {
      if (rateLimitErr || scannedDirs >= MAX_DIRS) break;
      if (seasonDupHandled.has(sd.fid)) continue;
      if (isScrapedJunkDir(sd.name)) continue;
      if (SEASON_FOLDER_RE.test(sd.name)) hasSeasonDirs = true;
      if (visitedCids.has(sd.fid)) continue;
      visitedCids.add(sd.fid);
      scannedDirs += 1;

      const sList = await list115AllFilesReal(params.cookie, sd.fid, 3000);
      if (sList.rateLimited) {
        rateLimitErr = sList.error || '115 触发频率保护';
        break;
      }
      if (!sList.ok) continue;
      const sdRelSegs = getRelSegmentsFromLibrary([...fullPathSegs, sd.name]);
      saveCloud115FolderSnapshot(params.cookie, sd.fid, sList.items, sdRelSegs?.join('/') || undefined);

      if (sList.items.length === 0) {
        addIssue(
          {
            kind: 'empty_or_junk',
            severity: 'low',
            title: `${showName} / ${sd.name}`,
            currentPath: `${currentPathStr}/${sd.name}`,
            targetPath: '移入 115 回收站',
            actionLabel: '清理空季目录',
            reason: '该子目录内无任何文件，为空目录残留',
            selectedByDefault: true,
          },
          { op: 'trash_files', fids: [sd.fid] }
        );
        continue;
      }

      const vids = sList.items.filter((x) => !x.isDir && VIDEO_EXT_RE.test(x.name));
      const subsList = sList.items.filter((x) => !x.isDir && SUBTITLE_EXT_RE.test(x.name));
      folderBatches.push({
        folderCid: sd.fid,
        folderPath: `${currentPathStr}/${sd.name}`,
        isSeasonSubdir: SEASON_FOLDER_RE.test(sd.name),
        subDirName: sd.name,
        videos: vids,
        subtitles: subsList,
      });
    }

    const allVideos = folderBatches.flatMap((b) => b.videos);
    scannedVideos += allVideos.length;

    const currentRelPre = getRelSegmentsFromLibrary(fullPathSegs);
    const inMovieCat = Boolean(
      currentRelPre &&
        currentRelPre.length >= 1 &&
        (currentRelPre[0].toLowerCase() === (params.categoryDirs.movie || '电影').toLowerCase() ||
          currentRelPre[0] === '电影')
    );
    const onlySingleSeason00 =
      allVideos.length <= 1 &&
      subDirs.length > 0 &&
      subDirs.every((d) => /^season\s*0*0$/i.test(d.name) || /^specials$/i.test(d.name));
    const hasEpisodicFiles = allVideos.some((v) => /S\d{1,2}\s*E\d{1,4}|第\s*\d+\s*[集话]|EP\s*\d{1,3}/i.test(v.name));
    const hasEpisodicContent =
      (hasSeasonDirs || hasEpisodicFiles) && !(inMovieCat && allVideos.length <= 1) && !onlySingleSeason00;

    const meta = await resolveShowMeta(showName, hasEpisodicContent);
    if (!meta) return;

    const cls = classifyMediaCategory({
      mediaType: meta.mediaType,
      genres: meta.genres,
      region: meta.region,
      categoryDirs: params.categoryDirs,
      categoryOverride: meta.categoryOverride,
      title: meta.title,
      alias: meta.alias,
      overview: meta.overview,
    });

    const canonicalShowDir = `${meta.title}${meta.year ? ` (${meta.year})` : ''}${meta.tmdbId ? ` {tmdb-${meta.tmdbId}}` : ''}`;
    const expectedRel = [cls.categoryFolder, cls.subCategory, canonicalShowDir];
    const currentRel = getRelSegmentsFromLibrary(fullPathSegs);

    // Check 1: Misclassified category / subcategory / outside library root / non-canonical show dir name
    const catSubMatch =
      currentRel &&
      currentRel.length >= 3 &&
      currentRel[0].toLowerCase() === expectedRel[0].toLowerCase() &&
      currentRel[1].toLowerCase() === expectedRel[1].toLowerCase();
    const showNameMatch =
      currentRel &&
      currentRel.length === 3 &&
      currentRel[2].toLowerCase() === expectedRel[2].toLowerCase();

    if (!catSubMatch) {
      const fromCatLabel =
        currentRel && currentRel.length >= 2 ? `「${currentRel[0]}/${currentRel[1]}」` : `库外路径「${currentPathStr}」`;
      addIssue(
        {
          kind: 'misclassified_dir',
          severity: 'high',
          title: `${meta.title}${meta.year ? ` (${meta.year})` : ''}`,
          currentPath: currentPathStr,
          targetPath: `/${[...libRootSegs, ...expectedRel].join('/')}`,
          actionLabel: currentRel ? '迁移至正确分区' : '规整入库',
          reason: `按 ${meta.source} 判定应归属「${cls.categoryFolder}/${cls.subCategory}」，当前位于${fromCatLabel}`,
          selectedByDefault: true,
          fileCount: allVideos.length,
          canManualPick: true,
        },
        {
          op: 'move_or_merge_dir',
          fid: showCid,
          parentCid,
          currentName: showName,
          targetSubCatSegments: [cls.categoryFolder, cls.subCategory],
          canonicalShowDir,
        }
      );
    } else if (!showNameMatch) {
      addIssue(
        {
          kind: 'misclassified_dir',
          severity: 'low',
          title: `${meta.title}${meta.year ? ` (${meta.year})` : ''}`,
          currentPath: currentPathStr,
          targetPath: `/${[...libRootSegs, ...expectedRel].join('/')}`,
          actionLabel: '规范目录命名',
          reason: `分类分区正确，可补全规范目录名「${canonicalShowDir}」便于 Emby 精准识别`,
          selectedByDefault: false,
          fileCount: allVideos.length,
          canManualPick: true,
        },
        {
          op: 'move_or_merge_dir',
          fid: showCid,
          parentCid,
          currentName: showName,
          targetSubCatSegments: [cls.categoryFolder, cls.subCategory],
          canonicalShowDir,
        }
      );
    }

    // Check 2: Mixed wrong-format / wrong-year / unrelated videos inside show folder
    const subRef: ShareOwnershipSubRef = {
      id: 0,
      title: meta.title,
      alias: meta.alias,
      year: meta.year,
      status: 'active',
      mediaType: meta.mediaType,
      category: cls.category,
      subCategory: cls.subCategory,
      hasCrossFormatCounterpart: meta.hasCrossFormatCounterpart,
      counterpartYear: meta.counterpartYear,
    };

    for (const batch of folderBatches) {
      const flaggedFids = new Set<string>();

      for (const vid of batch.videos) {
        let wrongReason = '';
        if (hasShareEntryFormatOrYearConflict(vid.name, subRef)) {
          wrongReason = `文件名包含与当前「${cls.category}/${cls.subCategory}」(${meta.year || '—'}) 冲突的年份或形态标识（疑似真人剧/动漫混包或短剧）`;
        } else if (
          meta.mediaType === 'movie' &&
          /S0?[1-9]\s*E\d{1,3}/i.test(vid.name) &&
          batch.videos.filter((x) => /S0?[1-9]\s*E\d{1,3}/i.test(x.name)).length >= 2
        ) {
          wrongReason = `当前目录为电影「${meta.title}」，但该文件为多集剧集分集文件`;
        } else {
          // Check if video filename prefix clearly names a completely unrelated show
          const stem = vid.name.replace(VIDEO_EXT_RE, '');
          const prefix = stem
            .split(/\s+-\s+S\d{1,2}E\d{1,4}|\bS\d{1,2}E\d{1,4}\b|第\s*\d+\s*[集话]|EP\s*\d{1,3}/i)[0]
            .replace(/[（(](19|20)\d{2}[)）]/g, '')
            .replace(/\{tmdb-\d+\}/gi, '')
            .trim();
          const cleanedPrefix = cleanTitleForDiscovery(prefix, params.customReplaceRules);
          const normPfx = normalizeText(cleanedPrefix);
          if (normPfx.length >= 2 && !/^(e|ep|s\d+)?\d+$/i.test(normPfx)) {
            const sim = computeTitleSimilarityFast(
              cleanedPrefix,
              meta.title,
              meta.alias,
              params.customReplaceRules || []
            );
            if (sim < 0.42) {
              wrongReason = `视频片名「${cleanedPrefix}」与所在目录「${meta.title}」相似度过低（${Math.round(sim * 100)}%），疑似错入库`;
            }
          }
        }

        if (!wrongReason) continue;
        flaggedFids.add(vid.fid);

        // Find matching sibling subtitle if any
        const vidStem = vid.name.replace(VIDEO_EXT_RE, '').toLowerCase();
        const siblingSubs = batch.subtitles.filter((s) => {
          const { stem } = extractSubtitleLangAndExt(s.name);
          const low = stem.toLowerCase();
          return low === vidStem || low.startsWith(`${vidStem}.`);
        });
        const fidsToHandle = [vid.fid, ...siblingSubs.map((s) => s.fid)];

        // Check if this misplaced video matches another subscription cleanly
        const ext = vid.name.match(/(\.[A-Za-z0-9]{2,5})$/)?.[1] || '.mkv';
        let bestOtherSub: Subscription | null = null;
        let bestOtherEval: ReturnType<typeof evaluateMatchAndNaming> | null = null;
        for (const s of params.subs) {
          if (s.tmdb_id === meta.tmdbId && s.media_type === meta.mediaType) continue;
          const ev = evaluateMatchAndNaming({
            subTitle: s.official || s.title,
            alias: s.alias,
            subYear: s.year,
            tmdbId: s.tmdb_id,
            mediaType: s.media_type,
            genres: s.genres,
            region: s.region,
            categoryOverride: s.category_override,
            overview: s.overview,
            categoryDirs: params.categoryDirs,
            note: vid.name,
            fileNameOnly: vid.name,
            seasonMap: s.season_map,
            ext: ext.replace(/^\./, ''),
            customReplaceRules: params.customReplaceRules,
          });
          if (ev.verdict !== 'rejected' && ev.score >= 0.72 && (!bestOtherEval || ev.score > bestOtherEval.score)) {
            bestOtherSub = s;
            bestOtherEval = ev;
          }
        }

        if (bestOtherSub && bestOtherEval) {
          const oCls = classifyMediaCategory({
            mediaType: bestOtherSub.media_type,
            genres: bestOtherSub.genres,
            region: bestOtherSub.region,
            categoryDirs: params.categoryDirs,
            categoryOverride: bestOtherSub.category_override,
            title: bestOtherSub.official || bestOtherSub.title,
            alias: bestOtherSub.alias,
            overview: bestOtherSub.overview,
          });
          const oTitle = bestOtherSub.official || bestOtherSub.title;
          const oShowDir = `${oTitle}${bestOtherSub.year ? ` (${bestOtherSub.year})` : ''}${bestOtherSub.tmdb_id ? ` {tmdb-${bestOtherSub.tmdb_id}}` : ''}`;
          const tSegs = [oCls.categoryFolder, oCls.subCategory, oShowDir];
          if (bestOtherEval.season_dir) tSegs.push(bestOtherEval.season_dir);

          const finalStem = bestOtherEval.formatted_file.replace(/\.[A-Za-z0-9]{2,5}$/, '');
          const renames: Array<{ fid: string; newName: string }> = [];
          if (bestOtherEval.formatted_file !== vid.name) {
            renames.push({ fid: vid.fid, newName: bestOtherEval.formatted_file });
          }
          for (const subFile of siblingSubs) {
            const { suffix } = extractSubtitleLangAndExt(subFile.name);
            const newSubName = `${finalStem}${suffix}`;
            if (newSubName !== subFile.name) renames.push({ fid: subFile.fid, newName: newSubName });
          }

          addIssue(
            {
              kind: 'mixed_wrong_video',
              severity: 'high',
              title: vid.name,
              currentPath: `${batch.folderPath}/${vid.name}`,
              targetPath: `/${[...libRootSegs, ...tSegs, bestOtherEval.formatted_file].join('/')}`,
              actionLabel: '分流至正确订阅',
              reason: `${wrongReason}；已命中订阅「${oTitle}」，可直接规范改名并迁移`,
              selectedByDefault: true,
              canManualPick: true,
            },
            {
              op: 'route_video_to_sub',
              fids: fidsToHandle,
              parentCid: batch.folderCid,
              renames,
              targetSegments: tSegs,
            }
          );
        } else {
          addIssue(
            {
              kind: 'mixed_wrong_video',
              severity: 'high',
              title: vid.name,
              currentPath: `${batch.folderPath}/${vid.name}`,
              targetPath: '移入 115 回收站（可恢复）',
              actionLabel: '移出疑似错剧',
              reason: wrongReason,
              selectedByDefault: true,
              canManualPick: true,
            },
            {
              op: 'trash_files',
              fids: fidsToHandle,
              parentCid: batch.folderCid,
              primaryFileName: vid.name,
            }
          );
        }
      }

      // Check 2.5: Movie files trapped inside an extra Season XX folder or carrying bogus - S00E01 suffixes
      if (meta.mediaType === 'movie') {
        for (const vid of batch.videos) {
          if (flaggedFids.has(vid.fid)) continue;
          const hasBogusSeasonEp = /\s*-\s*S0*\d{1,2}E\d{1,3}\b/i.test(vid.name);
          if (!batch.isSeasonSubdir && !hasBogusSeasonEp) continue;

          const ext = vid.name.match(/(\.[A-Za-z0-9]{2,5})$/)?.[1] || '.mkv';
          const ev = evaluateMatchAndNaming({
            subTitle: meta.title,
            alias: meta.alias,
            subYear: meta.year,
            tmdbId: meta.tmdbId,
            mediaType: 'movie',
            genres: meta.genres,
            region: meta.region,
            categoryOverride: meta.categoryOverride,
            overview: meta.overview,
            categoryDirs: params.categoryDirs,
            note: vid.name,
            fileNameOnly: vid.name,
            ext: ext.replace(/^\./, ''),
            customReplaceRules: params.customReplaceRules,
          });
          const vidStem = vid.name.replace(VIDEO_EXT_RE, '').toLowerCase();
          const siblingSubs = batch.subtitles.filter((s) => {
            const { stem } = extractSubtitleLangAndExt(s.name);
            const low = stem.toLowerCase();
            return low === vidStem || low.startsWith(`${vidStem}.`);
          });
          const finalStem = ev.formatted_file.replace(/\.[A-Za-z0-9]{2,5}$/, '');
          const renames: Array<{ fid: string; newName: string }> = [];
          if (ev.formatted_file !== vid.name) {
            renames.push({ fid: vid.fid, newName: ev.formatted_file });
          }
          for (const subFile of siblingSubs) {
            const { suffix } = extractSubtitleLangAndExt(subFile.name);
            const newSubName = `${finalStem}${suffix}`;
            if (newSubName !== subFile.name) renames.push({ fid: subFile.fid, newName: newSubName });
          }
          flaggedFids.add(vid.fid);
          addIssue(
            {
              kind: 'misclassified_dir',
              severity: 'high',
              title: batch.isSeasonSubdir ? `${meta.title} / ${batch.subDirName}` : `${meta.title} · 电影命名矫正`,
              currentPath: `${batch.folderPath}/${vid.name}`,
              targetPath: `/${[...libRootSegs, ...expectedRel, ev.formatted_file].join('/')}`,
              actionLabel: batch.isSeasonSubdir ? '去除多余季目录' : '去除分集后缀',
              reason: batch.isSeasonSubdir
                ? `电影「${meta.title}」不应包含「${batch.subDirName}」季目录与特别篇编号，将移回电影目录并还原标准电影命名，同时清理空季目录`
                : `电影「${meta.title}」文件名误带特别篇/分集编号，将还原标准电影命名`,
              selectedByDefault: true,
            },
            {
              op: 'route_video_to_sub',
              fids: [vid.fid, ...siblingSubs.map((s) => s.fid)],
              parentCid: batch.folderCid,
              renames,
              targetSegments: expectedRel,
            }
          );
        }
      }

      // Check 3: Duplicate episodes (exact SHA-1 / "(n)" duplicates + lower-quality versions) in same folder
      const remainingVideos = batch.videos.filter((v) => !flaggedFids.has(v.fid));
      if (remainingVideos.length >= 2) {
        const dupCandidates = select115DuplicateEpisodeDeletions(remainingVideos, meta.mediaType, {
          deleteLowerQuality: true,
        });
        for (const dup of dupCandidates) {
          const isExact = dup.reason === 'exact_sha1' || dup.reason === 'exact_suffix_copy';
          addIssue(
            {
              kind: 'duplicate_episode',
              severity: isExact ? 'high' : 'medium',
              title: `${meta.title} · ${dup.epKey}`,
              currentPath: `${batch.folderPath}/${dup.candidate.name}`,
              targetPath: `移入 115 回收站（保留：${dup.best.name}）`,
              actionLabel: isExact ? '清理完全重复副本' : '清理重复旧版',
              reason:
                dup.reason === 'exact_sha1'
                  ? `与保留文件 SHA-1 完全一致（同内容重复副本），将移入 115 回收站并同步清理对应 STRM，不影响多画质版本`
                  : dup.reason === 'exact_suffix_copy'
                    ? `同目录存在同名 (n) 重复副本且体积一致，保留无后缀原文件「${dup.best.name}」`
                    : `同目录存在更高规格/更大体积版本（规格分 ${dup.bestRank} vs ${dup.candRank}）`,
              selectedByDefault: isExact ? true : Boolean(params.upgradeDeleteOld),
            },
            { op: 'trash_files', fids: [dup.candidate.fid] }
          );
        }
      }
    }
  };

  const scanContainer = async (
    cid: string,
    parentCid: string,
    fullPathSegs: string[],
    relDepth: number
  ) => {
    if (rateLimitErr || isCancelled() || relDepth > 4 || scannedDirs >= MAX_DIRS) return;
    if (visitedCids.has(cid)) return;
    visitedCids.add(cid);
    scannedDirs += 1;
    const displayPath = fullPathSegs.length > 0 ? '/' + fullPathSegs.join('/') : '/';
    emitProgress('高优先级扫描 115 目录', displayPath);

    const listed = await list115AllFilesReal(params.cookie, cid, 3000);
    if (listed.rateLimited) {
      rateLimitErr = listed.error || '115 触发频率保护';
      emitProgress('触发 115 频率保护', displayPath, rateLimitErr);
      return;
    }
    if (!listed.ok) return;
    const curRelSegs = getRelSegmentsFromLibrary(fullPathSegs);
    saveCloud115FolderSnapshot(params.cookie, cid, listed.items, curRelSegs?.join('/') || undefined);

    const dirs = listed.items.filter((x) => x.isDir);
    const videos = listed.items.filter((x) => !x.isDir && VIDEO_EXT_RE.test(x.name));
    const subsFiles = listed.items.filter((x) => !x.isDir && SUBTITLE_EXT_RE.test(x.name));
    const otherFiles = listed.items.filter(
      (x) => !x.isDir && !VIDEO_EXT_RE.test(x.name) && !SUBTITLE_EXT_RE.test(x.name)
    );
    const folderName = fullPathSegs[fullPathSegs.length - 1] || '';

    // Empty folder detection (never flag root itself)
    if (relDepth > 0 && listed.items.length === 0) {
      addIssue(
        {
          kind: 'empty_or_junk',
          severity: 'low',
          title: folderName,
          currentPath: '/' + fullPathSegs.join('/'),
          targetPath: '移入 115 回收站',
          actionLabel: '清理空目录',
          reason: '目录内无任何文件或子目录',
          selectedByDefault: true,
        },
        { op: 'trash_files', fids: [cid] }
      );
      return;
    }

    // Pure scraped-junk folder detection (no videos, no subtitles, no non-junk files, only junk files/dirs)
    const allDirsAreJunk = dirs.every((d) => isScrapedJunkDir(d.name));
    const allOtherAreJunk = otherFiles.every((f) => isScrapedJunkFile(f.name));
    if (
      relDepth > 0 &&
      videos.length === 0 &&
      subsFiles.length === 0 &&
      (dirs.length > 0 || otherFiles.length > 0) &&
      allDirsAreJunk &&
      allOtherAreJunk
    ) {
      addIssue(
        {
          kind: 'empty_or_junk',
          severity: 'low',
          title: folderName,
          currentPath: '/' + fullPathSegs.join('/'),
          targetPath: '移入 115 回收站',
          actionLabel: '清理刮削残留目录',
          reason: `该目录仅剩 ${listed.items.length} 个残留刮削文件/图片目录（无视频与字幕）`,
          selectedByDefault: true,
        },
        { op: 'trash_files', fids: [cid] }
      );
      return;
    }

    // Determine if THIS folder itself is a show directory (contains Season subdirs, or {tmdb-id}, or direct videos when not a category/subcategory container)
    const isKnownCategoryRoot =
      cid === libRootCid ||
      [
        params.categoryDirs.movie,
        params.categoryDirs.tv,
        params.categoryDirs.anime,
        params.categoryDirs.documentary,
      ]
        .filter(Boolean)
        .some((c) => c.toLowerCase() === folderName.toLowerCase());
    const isKnownSubCatDir = KNOWN_SUBCAT_DIR_RE.test(folderName);

    const hasSeasonSubdir = dirs.some((d) => SEASON_FOLDER_RE.test(d.name));
    const hasTmdbTag = /\{tmdb-\d+\}/i.test(folderName);
    const nonJunkSubDirs = dirs.filter((d) => !isScrapedJunkDir(d.name));
    const looksLikeShowDir =
      !isKnownCategoryRoot &&
      !isKnownSubCatDir &&
      cid !== libRootCid &&
      cid !== '0' &&
      (hasTmdbTag ||
        hasSeasonSubdir ||
        (videos.length > 0 && nonJunkSubDirs.length === 0));

    if (looksLikeShowDir) {
      await auditShowFolder(cid, parentCid || '0', folderName, fullPathSegs, listed.items);
      return;
    }

    // Handle loose videos dropped directly inside a scanned container (e.g., user picked an unorganized movie folder)
    if (videos.length > 0) {
      scannedVideos += videos.length;
      for (const vid of videos) {
        const ext = vid.name.match(/(\.[A-Za-z0-9]{2,5})$/)?.[1] || '.mkv';
        let bestSub: Subscription | null = null;
        let bestEval: ReturnType<typeof evaluateMatchAndNaming> | null = null;
        for (const s of params.subs) {
          const ev = evaluateMatchAndNaming({
            subTitle: s.official || s.title,
            alias: s.alias,
            subYear: s.year,
            tmdbId: s.tmdb_id,
            mediaType: s.media_type,
            genres: s.genres,
            region: s.region,
            categoryOverride: s.category_override,
            overview: s.overview,
            categoryDirs: params.categoryDirs,
            note: vid.name,
            fileNameOnly: vid.name,
            seasonMap: s.season_map,
            ext: ext.replace(/^\./, ''),
            customReplaceRules: params.customReplaceRules,
          });
          if (ev.verdict !== 'rejected' && ev.score >= 0.68 && (!bestEval || ev.score > bestEval.score)) {
            bestSub = s;
            bestEval = ev;
          }
        }

        let targetSegments: string[] = [];
        let finalName = vid.name;
        let matchedLabel = '';

        if (bestSub && bestEval) {
          const c = classifyMediaCategory({
            mediaType: bestSub.media_type,
            genres: bestSub.genres,
            region: bestSub.region,
            categoryDirs: params.categoryDirs,
            categoryOverride: bestSub.category_override,
            title: bestSub.official || bestSub.title,
            alias: bestSub.alias,
            overview: bestSub.overview,
          });
          const t = bestSub.official || bestSub.title;
          const sd = `${t}${bestSub.year ? ` (${bestSub.year})` : ''}${bestSub.tmdb_id ? ` {tmdb-${bestSub.tmdb_id}}` : ''}`;
          targetSegments = [c.categoryFolder, c.subCategory, sd];
          if (bestEval.season_dir) targetSegments.push(bestEval.season_dir);
          finalName = bestEval.formatted_file;
          matchedLabel = `订阅 #${bestSub.id}`;
        } else {
          const ym = vid.name.match(/(?:^|[^\d])(19[5-9]\d|20[0-3]\d)(?![\dxXpPkKmMgG])/);
          const isEp = /S\d{1,2}\s*E\d{1,3}|第\s*\d+\s*[集话]|EP\s*\d{1,3}/i.test(vid.name);
          const hitRes = await lookupTmdbSearchSmart(vid.name, ym ? ym[1] : '', isEp);
          const hit = hitRes?.item || null;
          if (hit) {
            const ev = evaluateMatchAndNaming({
              subTitle: hit.title,
              alias: [hit.original_title || '', ...(hitRes?.matchedAliases || [])].filter(Boolean).join(', '),
              subYear: hit.year,
              tmdbId: hit.tmdb_id,
              mediaType: hit.media_type,
              genres: hit.genres,
              region: hit.region,
              overview: hit.overview,
              categoryDirs: params.categoryDirs,
              note: vid.name,
              fileNameOnly: vid.name,
              seasonMap: hit.season_map,
              ext: ext.replace(/^\./, ''),
              customReplaceRules: params.customReplaceRules,
            });
            const c = classifyMediaCategory({
              mediaType: hit.media_type,
              genres: hit.genres,
              region: hit.region,
              categoryDirs: params.categoryDirs,
              title: hit.title,
              alias: hit.original_title,
              overview: hit.overview,
            });
            const sd = `${hit.title}${hit.year ? ` (${hit.year})` : ''} {tmdb-${hit.tmdb_id}}`;
            targetSegments = [c.categoryFolder, c.subCategory, sd];
            if (ev.season_dir) targetSegments.push(ev.season_dir);
            finalName = ev.formatted_file;
            matchedLabel = `TMDB #${hit.tmdb_id}`;
          }
        }

        if (targetSegments.length > 0) {
          const vStem = vid.name.replace(VIDEO_EXT_RE, '').toLowerCase();
          const sibSubs = subsFiles.filter((s) => {
            const { stem } = extractSubtitleLangAndExt(s.name);
            return stem.toLowerCase() === vStem || stem.toLowerCase().startsWith(`${vStem}.`);
          });
          const fStem = finalName.replace(/\.[A-Za-z0-9]{2,5}$/, '');
          const renames: Array<{ fid: string; newName: string }> = [];
          if (finalName !== vid.name) renames.push({ fid: vid.fid, newName: finalName });
          for (const sf of sibSubs) {
            const { suffix } = extractSubtitleLangAndExt(sf.name);
            const ns = `${fStem}${suffix}`;
            if (ns !== sf.name) renames.push({ fid: sf.fid, newName: ns });
          }
          addIssue(
            {
              kind: 'loose_video_archive',
              severity: 'medium',
              title: vid.name,
              currentPath: `/${[...fullPathSegs, vid.name].join('/')}`,
              targetPath: `/${[...libRootSegs, ...targetSegments, finalName].join('/')}`,
              actionLabel: '归整入库',
              reason: `目录内散落视频（${matchedLabel}），可规范改名并归档至对应分类目录`,
              selectedByDefault: true,
              canManualPick: true,
            },
            {
              op: 'route_video_to_sub',
              fids: [vid.fid, ...sibSubs.map((s) => s.fid)],
              parentCid: cid,
              renames,
              targetSegments,
            }
          );
        }
      }
    }

    // Check duplicate (1) sibling directories at this level
    const dupSkip = new Set<string>();
    for (const d of dirs) {
      const { base, isDup } = stripDuplicateSuffix(d.name);
      if (!isDup) continue;
      const canonical = findMatching115Dir(
        dirs.filter((x) => x.fid !== d.fid && !stripDuplicateSuffix(x.name).isDup),
        base
      );
      dupSkip.add(d.fid);
      addIssue(
        {
          kind: 'duplicate_dir',
          severity: 'high',
          title: d.name,
          currentPath: `/${[...fullPathSegs, d.name].join('/')}`,
          targetPath: canonical
            ? `合并至 /${[...fullPathSegs, canonical.name].join('/')}`
            : `重命名为 /${[...fullPathSegs, base].join('/')}`,
          actionLabel: canonical ? '合并重复目录' : '去除 (1) 后缀',
          reason: canonical
            ? `检测到与「${canonical.name}」重复的 (1) 目录，可合并内容并清理空目录`
            : `检测到孤立 (1) 后缀目录，可去掉后缀恢复规范目录名`,
          selectedByDefault: true,
          canManualPick: true,
        },
        {
          op: 'merge_dup_dir',
          srcCid: d.fid,
          parentCid: cid,
          dstCid: canonical?.fid,
          cleanName: base,
        }
      );
    }

    // Recurse into non-duplicate child directories
    for (const d of dirs) {
      if (rateLimitErr || isCancelled() || scannedDirs >= MAX_DIRS) break;
      if (dupSkip.has(d.fid) || isScrapedJunkDir(d.name)) continue;
      await scanContainer(d.fid, cid, [...fullPathSegs, d.name], relDepth + 1);
    }
  };

  emitProgress('已启动高优先级扫描', effectiveRoots[0]?.path || '/', `准备扫描 ${effectiveRoots.length} 个入口目录`);
  for (const root of effectiveRoots) {
    if (rateLimitErr || isCancelled() || scannedDirs >= MAX_DIRS) break;
    const rootSegs = root.cid === libRootCid ? [...libRootSegs] : splitCloudPathSegments(root.path);
    await scanContainer(root.cid, '', rootSegs, 0);
  }

  // On default full scan, also check stagingCid for leftover pure-junk folders / empty dirs
  const stgCid = String(params.stagingCid || '').trim();
  if (
    isDefaultFullScan &&
    !rateLimitErr &&
    !isCancelled() &&
    stgCid &&
    stgCid !== '0' &&
    stgCid !== libRootCid &&
    !visitedCids.has(stgCid)
  ) {
    const protNorms = (params.protectedStagingFolders || [])
      .map((n) => normalizeText(n))
      .filter((n) => n.length >= 2);
    const stgList = await list115AllFilesReal(params.cookie, stgCid, 400);
    if (stgList.ok) {
      const stgBase = params.stagingPath || '/中转待整理';
      for (const item of stgList.items) {
        if (rateLimitErr || scannedDirs >= MAX_DIRS) break;
        if (item.isDir) {
          const rxM = item.name.match(CS_RX_FOLDER_RE);
          if (rxM && Date.now() - Number(rxM[1]) < 3 * 60_000) continue;
          const norm = normalizeText(item.name);
          if (protNorms.some((pn) => norm.includes(pn) || pn.includes(norm))) continue;
          if (isScrapedJunkDir(item.name)) {
            addIssue(
              {
                kind: 'empty_or_junk',
                severity: 'low',
                title: item.name,
                currentPath: `${stgBase}/${item.name}`,
                targetPath: '移入 115 回收站',
                actionLabel: '清理中转残留',
                reason: '中转目录内遗留的刮削辅助目录',
                selectedByDefault: true,
              },
              { op: 'trash_files', fids: [item.fid] }
            );
            continue;
          }
          const subL = await list115AllFilesReal(params.cookie, item.fid, 100);
          if (subL.rateLimited) {
            rateLimitErr = subL.error || '115 触发频率保护';
            break;
          }
          if (!subL.ok) continue;
          if (subL.items.length === 0) {
            addIssue(
              {
                kind: 'empty_or_junk',
                severity: 'low',
                title: item.name,
                currentPath: `${stgBase}/${item.name}`,
                targetPath: '移入 115 回收站',
                actionLabel: '清理中转空目录',
                reason: '中转目录内遗留的空文件夹',
                selectedByDefault: true,
              },
              { op: 'trash_files', fids: [item.fid] }
            );
          } else {
            const onlyJunk = subL.items.every((x) =>
              x.isDir ? isScrapedJunkDir(x.name) : isScrapedJunkFile(x.name)
            );
            if (onlyJunk) {
              addIssue(
                {
                  kind: 'empty_or_junk',
                  severity: 'low',
                  title: item.name,
                  currentPath: `${stgBase}/${item.name}`,
                  targetPath: '移入 115 回收站',
                  actionLabel: '清理中转刮削残留',
                  reason: `中转目录内该文件夹仅剩 ${subL.items.length} 项 .nfo/图片等刮削残留（无视频与字幕）`,
                  selectedByDefault: true,
                },
                { op: 'trash_files', fids: [item.fid] }
              );
            }
          }
        } else if (isScrapedJunkFile(item.name)) {
          addIssue(
            {
              kind: 'empty_or_junk',
              severity: 'low',
              title: item.name,
              currentPath: `${stgBase}/${item.name}`,
              targetPath: '移入 115 回收站',
              actionLabel: '清理中转刮削文件',
              reason: '中转根目录遗留的 .nfo/海报/文本等刮削残留文件',
              selectedByDefault: true,
            },
            { op: 'trash_files', fids: [item.fid] }
          );
        }
      }
    }
  }

  const hitDirCapNote =
    scannedDirs >= MAX_DIRS ? `（已达单次 ${MAX_DIRS} 目录上限，如需深扫剩余分区可使用「手动多选路径」）` : '';
  const msg = cancelled
    ? `已按你的要求提前停止扫描（已扫 ${scannedDirs} 个目录 / ${scannedShows} 部作品，保留已检出的 ${items.length} 项供核验）`
    : rateLimitErr
      ? `扫描中途触发 115 频率保护（已扫描 ${scannedDirs} 个目录 / ${scannedShows} 部作品，发现 ${items.length} 项待矫正）：${rateLimitErr}`
      : items.length === 0
        ? `扫描完成：共检查 ${scannedDirs} 个目录、${scannedShows} 部作品、${scannedVideos} 个视频，未发现需要矫正的异常残留${hitDirCapNote}`
        : `扫描完成：检查 ${scannedDirs} 个目录、${scannedShows} 部作品、${scannedVideos} 个视频，共检出 ${items.length} 项待核验矫正条目${hitDirCapNote}`;

  return {
    ok: !rateLimitErr || items.length > 0 || scannedDirs > 0,
    scannedRoots: effectiveRoots,
    scannedDirs,
    scannedShows,
    scannedVideos,
    rateLimited: Boolean(rateLimitErr),
    cancelled,
    items,
    plans,
    subCorrections: Array.from(subCorrectionMap.values()),
    msg,
  };
}

/**
 * Executes user-approved rectification items from a prior scan115LibraryAuditReal preview.
 */
export async function apply115LibraryRectifyReal(params: {
  cookie: string;
  libraryRootCid: string;
  selectedItems: Array<{ id: string; title: string; plan: LibraryRectifyExecPlan }>;
  onProgress?: (p: {
    stage: string;
    currentPath: string;
    done: number;
    total: number;
    succeeded: number;
    failed: number;
    event?: string;
  }) => void;
}): Promise<{
  ok: boolean;
  totalSelected: number;
  succeeded: number;
  failed: number;
  results: Array<{ id: string; ok: boolean; msg: string }>;
  msg: string;
}> {
  if (!params.cookie.trim()) {
    return {
      ok: false,
      totalSelected: params.selectedItems.length,
      succeeded: 0,
      failed: params.selectedItems.length,
      results: [],
      msg: '未登录 115 网盘',
    };
  }

  const libRootCid = String(params.libraryRootCid || '0').trim() || '0';
  const results: Array<{ id: string; ok: boolean; msg: string }> = [];
  const candidateEmptyParents = new Set<string>();
  const batchTrashFids: Array<{ id: string; fids: string[] }> = [];
  let succeeded = 0;
  let failed = 0;
  let rateLimitErr = '';
  const totalSelected = params.selectedItems.length;

  const emitApplyProgress = (stage: string, currentPath: string, event?: string) => {
    try {
      params.onProgress?.({
        stage,
        currentPath,
        done: succeeded + failed,
        total: totalSelected,
        succeeded,
        failed,
        event,
      });
    } catch {
      // ignore
    }
  };

  const mergeFolderRecursive = async (srcCid: string, dstCid: string, depth: number): Promise<{ ok: boolean; error?: string }> => {
    if (depth > 4 || srcCid === dstCid) return { ok: true };
    const srcList = await list115AllFilesReal(params.cookie, srcCid, 3000);
    if (!srcList.ok) return { ok: false, error: srcList.error };
    const dstList = await list115AllFilesReal(params.cookie, dstCid, 3000);
    if (!dstList.ok) return { ok: false, error: dstList.error };

    const dstDirs = dstList.items.filter((x) => x.isDir);
    const dstFiles = new Set(dstList.items.filter((x) => !x.isDir).map((x) => x.name.trim().toLowerCase()));
    const filesToMove: string[] = [];

    for (const item of srcList.items) {
      if (item.isDir) {
        const cleanName = stripDuplicateSuffix(item.name).base;
        const matchDst = findMatching115Dir(dstDirs, cleanName);
        if (matchDst) {
          const subM = await mergeFolderRecursive(item.fid, matchDst.fid, depth + 1);
          if (!subM.ok) return subM;
          const chk = await list115FilesReal(params.cookie, item.fid, 5);
          if (chk.ok && chk.items.length === 0) await delete115Real(params.cookie, [item.fid]);
        } else {
          if (cleanName !== item.name) {
            await rename115Real(params.cookie, item.fid, cleanName, srcCid);
          }
          const mv = await move115Real(params.cookie, [item.fid], dstCid);
          if (!mv.ok) return { ok: false, error: mv.error };
        }
      } else if (!dstFiles.has(item.name.trim().toLowerCase())) {
        filesToMove.push(item.fid);
      }
    }

    if (filesToMove.length > 0) {
      const mv = await move115Real(params.cookie, filesToMove, dstCid);
      if (!mv.ok) return { ok: false, error: mv.error };
    }
    return { ok: true };
  };

  emitApplyProgress('高优先级执行矫正', `共 ${totalSelected} 项`, `开始高优先级执行 ${totalSelected} 项矫正`);

  for (let idx = 0; idx < params.selectedItems.length; idx++) {
    const entry = params.selectedItems[idx];
    emitApplyProgress(`高优先级矫正 (${idx + 1}/${totalSelected})`, entry.title);
    if (rateLimitErr) {
      failed += 1;
      results.push({ id: entry.id, ok: false, msg: `因 115 限流暂停未执行：${rateLimitErr}` });
      continue;
    }

    const plan = entry.plan;
    if (plan.op === 'trash_files') {
      batchTrashFids.push({ id: entry.id, fids: plan.fids });
      continue;
    }

    if (plan.op === 'move_or_merge_dir') {
      const ensured = await ensure115PathReal(params.cookie, libRootCid, plan.targetSubCatSegments);
      if (!ensured.ok || !ensured.cid) {
        if (ensured.error?.includes('频率保护')) rateLimitErr = ensured.error;
        failed += 1;
        results.push({ id: entry.id, ok: false, msg: `创建目标分区失败：${ensured.error}` });
        continue;
      }
      const targetSubCatCid = ensured.cid;
      if (plan.parentCid === targetSubCatCid) {
        const rn = await rename115Real(params.cookie, plan.fid, plan.canonicalShowDir, plan.parentCid);
        if (rn.ok) {
          succeeded += 1;
          results.push({ id: entry.id, ok: true, msg: `已重命名为「${plan.canonicalShowDir}」` });
        } else {
          if (rn.rateLimited) rateLimitErr = rn.error || '115 触发频率保护';
          failed += 1;
          results.push({ id: entry.id, ok: false, msg: rn.error || '重命名失败' });
        }
        continue;
      }

      const dstSubList = await list115AllFilesReal(params.cookie, targetSubCatCid, 500);
      if (!dstSubList.ok) {
        if (dstSubList.rateLimited) rateLimitErr = dstSubList.error || '115 触发频率保护';
        failed += 1;
        results.push({ id: entry.id, ok: false, msg: dstSubList.error || '读取目标分区失败' });
        continue;
      }
      // If user manually picked the show directory directly (parentCid was '0') and it is already inside targetSubCatCid, rename in place
      if (dstSubList.items.some((x) => x.isDir && x.fid === plan.fid)) {
        const rn = await rename115Real(params.cookie, plan.fid, plan.canonicalShowDir, targetSubCatCid);
        if (rn.ok) {
          succeeded += 1;
          results.push({ id: entry.id, ok: true, msg: `已重命名为「${plan.canonicalShowDir}」` });
        } else {
          if (rn.rateLimited) rateLimitErr = rn.error || '115 触发频率保护';
          failed += 1;
          results.push({ id: entry.id, ok: false, msg: rn.error || '重命名失败' });
        }
        continue;
      }
      const existingShowDir = findMatching115Dir(
        dstSubList.items.filter((x) => x.isDir && x.fid !== plan.fid),
        plan.canonicalShowDir
      );

      if (existingShowDir) {
        const merged = await mergeFolderRecursive(plan.fid, existingShowDir.fid, 0);
        if (merged.ok) {
          const chk = await list115FilesReal(params.cookie, plan.fid, 5);
          if (chk.ok && chk.items.length === 0) {
            await delete115Real(params.cookie, [plan.fid]);
          }
          if (plan.parentCid && plan.parentCid !== libRootCid && plan.parentCid !== '0') {
            candidateEmptyParents.add(plan.parentCid);
          }
          succeeded += 1;
          results.push({
            id: entry.id,
            ok: true,
            msg: `目标分区已有同名目录，已安全合并至「${plan.targetSubCatSegments.join('/')}/${existingShowDir.name}」`,
          });
        } else {
          failed += 1;
          results.push({ id: entry.id, ok: false, msg: merged.error || '合并目录失败' });
        }
      } else {
        if (plan.currentName !== plan.canonicalShowDir) {
          const rn = await rename115Real(params.cookie, plan.fid, plan.canonicalShowDir, plan.parentCid);
          if (!rn.ok && rn.rateLimited) {
            rateLimitErr = rn.error || '115 触发频率保护';
            failed += 1;
            results.push({ id: entry.id, ok: false, msg: rateLimitErr });
            continue;
          }
        }
        const mv = await move115Real(params.cookie, [plan.fid], targetSubCatCid);
        if (mv.ok) {
          if (plan.parentCid && plan.parentCid !== libRootCid && plan.parentCid !== '0') {
            candidateEmptyParents.add(plan.parentCid);
          }
          succeeded += 1;
          results.push({
            id: entry.id,
            ok: true,
            msg: `已迁移至「${plan.targetSubCatSegments.join('/')}/${plan.canonicalShowDir}」`,
          });
        } else {
          if (mv.rateLimited) rateLimitErr = mv.error || '115 触发频率保护';
          failed += 1;
          results.push({ id: entry.id, ok: false, msg: mv.error || '迁移目录失败' });
        }
      }
      continue;
    }

    if (plan.op === 'merge_dup_dir') {
      if (plan.dstCid) {
        const merged = await mergeFolderRecursive(plan.srcCid, plan.dstCid, 0);
        if (merged.ok) {
          const chk = await list115FilesReal(params.cookie, plan.srcCid, 5);
          if (chk.ok && chk.items.length === 0) await delete115Real(params.cookie, [plan.srcCid]);
          succeeded += 1;
          results.push({ id: entry.id, ok: true, msg: '已合并重复 (1) 目录并清理空目录' });
        } else {
          failed += 1;
          results.push({ id: entry.id, ok: false, msg: merged.error || '合并重复目录失败' });
        }
      } else {
        const rn = await rename115Real(params.cookie, plan.srcCid, plan.cleanName, plan.parentCid);
        if (rn.ok) {
          succeeded += 1;
          results.push({ id: entry.id, ok: true, msg: `已重命名为「${plan.cleanName}」` });
        } else {
          if (rn.rateLimited) rateLimitErr = rn.error || '115 触发频率保护';
          failed += 1;
          results.push({ id: entry.id, ok: false, msg: rn.error || '重命名失败' });
        }
      }
      continue;
    }

    if (plan.op === 'route_video_to_sub') {
      const ensured = await ensure115PathReal(params.cookie, libRootCid, plan.targetSegments);
      if (!ensured.ok || !ensured.cid) {
        failed += 1;
        results.push({ id: entry.id, ok: false, msg: `创建目标目录失败：${ensured.error}` });
        continue;
      }
      if (plan.renames.length > 0) {
        const rn = await batchRename115Real(params.cookie, plan.renames, plan.parentCid);
        if (!rn.ok && rn.rateLimited) {
          rateLimitErr = rn.error || '115 触发频率保护';
          failed += 1;
          results.push({ id: entry.id, ok: false, msg: rateLimitErr });
          continue;
        }
      }
      if (plan.parentCid === ensured.cid) {
        succeeded += 1;
        results.push({ id: entry.id, ok: true, msg: `已完成规范重命名（位于「${plan.targetSegments.join('/')}」）` });
        continue;
      }
      const mv = await move115Real(params.cookie, plan.fids, ensured.cid);
      if (mv.ok) {
        if (plan.parentCid && plan.parentCid !== ensured.cid && plan.parentCid !== libRootCid && plan.parentCid !== '0') {
          candidateEmptyParents.add(plan.parentCid);
        }
        succeeded += 1;
        results.push({ id: entry.id, ok: true, msg: `已迁移至「${plan.targetSegments.join('/')}」` });
      } else {
        if (mv.rateLimited) rateLimitErr = mv.error || '115 触发频率保护';
        failed += 1;
        results.push({ id: entry.id, ok: false, msg: mv.error || '迁移文件失败' });
      }
    }
  }

  // Batch delete all selected trash_files items in chunks of 40
  if (batchTrashFids.length > 0 && !rateLimitErr) {
    const allFids = [...new Set(batchTrashFids.flatMap((x) => x.fids))];
    const delRes = await delete115Real(params.cookie, allFids);
    for (const item of batchTrashFids) {
      if (delRes.ok) {
        succeeded += 1;
        results.push({ id: item.id, ok: true, msg: '已移入 115 回收站' });
      } else {
        failed += 1;
        results.push({ id: item.id, ok: false, msg: delRes.error || '移入回收站失败' });
      }
    }
  } else if (batchTrashFids.length > 0 && rateLimitErr) {
    for (const item of batchTrashFids) {
      failed += 1;
      results.push({ id: item.id, ok: false, msg: `因 115 限流暂停未执行：${rateLimitErr}` });
    }
  }

  // Clean emptied source subcategory folders if all shows moved out
  if (candidateEmptyParents.size > 0 && !rateLimitErr) {
    const emptyParents: string[] = [];
    for (const pCid of candidateEmptyParents) {
      const chk = await list115FilesReal(params.cookie, pCid, 5);
      if (chk.rateLimited) break;
      if (chk.ok && chk.items.length === 0) emptyParents.push(pCid);
    }
    if (emptyParents.length > 0) {
      await delete115Real(params.cookie, emptyParents);
    }
  }

  clear115DirCache();

  return {
    ok: failed === 0 || succeeded > 0,
    totalSelected: params.selectedItems.length,
    succeeded,
    failed,
    results,
    msg: `媒体库矫正执行完成：成功 ${succeeded} 项${failed > 0 ? `，失败 ${failed} 项` : ''}`,
  };
}

export async function clean115EmptyDirsReal(
  cookie: string,
  stagingCid: string
): Promise<{ ok: boolean; removed: number; msg: string }> {
  const listed = await list115AllFilesReal(cookie, stagingCid, 400);
  if (!listed.ok) return { ok: false, removed: 0, msg: listed.error || '读取目录失败' };
  const emptyFids: string[] = [];
  for (const item of listed.items) {
    if (!item.isDir) continue;
    await sleep(300);
    const sub = await list115FilesReal(cookie, item.fid, 5);
    if (sub.ok && sub.items.length === 0) {
      emptyFids.push(item.fid);
    }
  }
  if (emptyFids.length === 0) {
    return { ok: true, removed: 0, msg: '115 暂存目录干净，未发现空文件夹' };
  }
  const del = await delete115Real(cookie, emptyFids);
  if (!del.ok) {
    return { ok: false, removed: 0, msg: `清理空目录失败：${del.error}` };
  }
  return { ok: true, removed: emptyFids.length, msg: `已清理 115 暂存区 ${emptyFids.length} 个空文件夹` };
}

/**
 * 115 Daily Points Check-in (115 每日积分签到)
 * Uses official 115 app points_sign endpoint:
 *   POST https://proapi.115.com/{app}/2.0/user/points_sign
 *   token = SHA1("${userId}-Points_Sign@#115-${t}")
 */
export async function checkin115Real(
  cookie: string,
  loginApp = ''
): Promise<{
  ok: boolean;
  alreadyChecked?: boolean;
  points?: number;
  continuousDays?: number;
  msg: string;
}> {
  const cleanCookie = cookie.trim();
  if (!cleanCookie) {
    return { ok: false, msg: '尚未登录 115 网盘，请先扫码登录' };
  }

  // Extract userId from UID=<id>_... cookie or fallback to uploadinfo
  let userId = cleanCookie.match(/(?:^|;\s*)UID=(\d+)/i)?.[1] || '';
  if (!userId) {
    try {
      const uRes = await fetch('https://proapi.115.com/app/uploadinfo', {
        headers: { Cookie: cleanCookie, 'User-Agent': UA_115, Referer: 'https://115.com/' },
        signal: AbortSignal.timeout(15000),
      });
      const uJson = (await uRes.json().catch(() => null)) as { user_id?: string | number } | null;
      if (uJson?.user_id) userId = String(uJson.user_id);
    } catch {
      // ignore
    }
  }
  if (!userId) {
    return { ok: false, msg: '无法识别 115 用户 UID，请重新扫码登录 115' };
  }

  // Build ordered app channel list (115 points_sign rejects pure "web" cookies)
  const preferred = loginApp.trim().toLowerCase();
  const appCandidates = Array.from(
    new Set(
      [
        preferred && preferred !== 'web' && preferred !== 'manual' ? preferred : '',
        'android',
        'ios',
        'ipad',
        'alipaymini',
      ].filter(Boolean)
    )
  );

  let lastErr = '签到接口未返回有效结果';

  for (const app of appCandidates) {
    const t = Math.floor(Date.now() / 1000);
    const token = crypto
      .createHash('sha1')
      .update(`${userId}-Points_Sign@#115-${t}`, 'ascii')
      .digest('hex');

    try {
      const res = await fetch(`https://proapi.115.com/${encodeURIComponent(app)}/2.0/user/points_sign`, {
        method: 'POST',
        headers: {
          Cookie: cleanCookie,
          'User-Agent': UA_115,
          'Content-Type': 'application/x-www-form-urlencoded',
          Referer: 'https://115.com/',
        },
        body: new URLSearchParams({ token, token_time: String(t) }),
        signal: AbortSignal.timeout(15000),
      });
      const json = (await res.json().catch(() => null)) as {
        state?: boolean;
        errno?: number;
        code?: number;
        error?: string;
        message?: string;
        data?: {
          points?: number;
          score?: number;
          balance?: number;
          continuous_days?: number;
          sign_days?: number;
          add_points?: number;
          reward?: number;
          is_sign?: number | boolean;
        };
      } | null;

      if (!json) continue;

      const errText = String(json.error || json.message || '');
      const already =
        /已签到|重复签到|signed/i.test(errText) ||
        Boolean(json.data?.is_sign) ||
        Number(json.errno) === 10001;

      if (json.state || already) {
        // Optionally fetch total points balance
        let balance = Number(json.data?.balance ?? json.data?.points ?? json.data?.score ?? 0);
        const continuous = Number(json.data?.continuous_days ?? json.data?.sign_days ?? 0);
        const reward = Number(json.data?.add_points ?? json.data?.reward ?? 0);

        if (!balance) {
          try {
            const balRes = await fetch(
              `https://points.115.com/api/1.0/${encodeURIComponent(app)}/1.0/user/balance`,
              {
                headers: { Cookie: cleanCookie, 'User-Agent': UA_115, Referer: 'https://115.com/' },
                signal: AbortSignal.timeout(10000),
              }
            );
            const balJson = (await balRes.json().catch(() => null)) as {
              data?: { balance?: number; points?: number };
              balance?: number;
            } | null;
            balance = Number(balJson?.data?.balance ?? balJson?.data?.points ?? balJson?.balance ?? 0);
          } catch {
            // Optional balance query
          }
        }

        const parts = [already ? '115 今日已签到' : '115 每日签到成功'];
        if (reward > 0) parts.push(`获得 +${reward} 积分`);
        if (continuous > 0) parts.push(`连续 ${continuous} 天`);
        if (balance > 0) parts.push(`当前总积分 ${balance}`);
        return {
          ok: true,
          alreadyChecked: already,
          points: balance || undefined,
          continuousDays: continuous || undefined,
          msg: parts.join(' · '),
        };
      }

      lastErr = errText || `errno=${json.errno ?? json.code ?? 'unknown'}`;
      // If login/cookie rejected, no need to retry other channels
      if (/登录|cookie|token|990001|990002/i.test(lastErr)) {
        break;
      }
    } catch (err) {
      lastErr = (err as Error).message;
    }
  }

  const webHint =
    preferred === 'web'
      ? '（提示：115 网页端 Cookie 不支持积分签到，建议在扫码登录处改用「支付宝小程序 / 电视端 / 平板 / 手机端」重新扫码）'
      : '';
  return {
    ok: false,
    msg: `115 签到失败：${lastErr}${webHint}`,
  };
}

// ============================================================================
// 4. Aliyunpan Global Rate Limiter, Real Token Refresh & Directory Browser
// ============================================================================
const ALI_MIN_GAP_MS = 450;
const ALI_JITTER_MS = 180;
const ALI_SHARE_SCAN_COOLDOWN_SEC = 5;
let aliQueueChain: Promise<void> = Promise.resolve();
let aliLastReqAt = 0;
let aliBackoffUntil = 0;
let aliRiskHits = 0;
let aliShareScanBackoffUntil = 0;

const ALI_RISK_CODES = new Set([
  'TooManyRequests',
  'TooManyRequest',
  'RateLimitExceeded',
  'RequestLimitExceeded',
  'UserRequestLimitExceeded',
  'ShareLinkTooManyRequests',
  'AccountRateLimit',
  'ExceedRateLimit',
  'ForbiddenFileInTheSameTime',
]);
const ALI_RISK_MSG_RE = /too\s*many|rate\s*limit|频繁|限流|风控|请求过多|操作过于频繁|请稍后再试/i;

type AliAlertKind = 'risk_backoff' | 'auth_expired';
let aliAlertHook: ((kind: AliAlertKind, detail: string) => void) | null = null;

export function setAliAlertHook(fn: (kind: AliAlertKind, detail: string) => void): void {
  aliAlertHook = fn;
}

function emitAliAlert(kind: AliAlertKind, detail: string): void {
  try {
    aliAlertHook?.(kind, detail);
  } catch {
    // ignore alert listener failure
  }
}

export function getAliRateLimitState(): { backoffRemainingSec: number; riskHits: number } {
  const rem = Math.max(0, Math.ceil((aliBackoffUntil - Date.now()) / 1000));
  return { backoffRemainingSec: rem, riskHits: aliRiskHits };
}

export function resetAliRateLimitState(): void {
  aliLastReqAt = 0;
  aliBackoffUntil = 0;
  aliRiskHits = 0;
  aliShareScanBackoffUntil = 0;
}

function triggerAliRiskBackoff(
  reason: string,
  retryAfterSec?: number,
  scope: 'transfer' | 'share_scan' = 'transfer'
): { ok: false; rateLimited: true; error: string } {
  if (scope === 'share_scan') {
    aliShareScanBackoffUntil = Date.now() + ALI_SHARE_SCAN_COOLDOWN_SEC * 1000;
    const msg = `阿里云盘扫分享触发限流（${reason}），已短暂停顿 ${ALI_SHARE_SCAN_COOLDOWN_SEC} 秒后重试（不影响秒传通道）`;
    return {
      ok: false,
      rateLimited: true,
      error: msg,
    };
  }
  aliRiskHits = Math.min(4, aliRiskHits + 1);
  const baseSec = aliRiskHits === 1 ? 60 : aliRiskHits === 2 ? 180 : 600;
  const headerSec =
    retryAfterSec && Number.isFinite(retryAfterSec) && retryAfterSec > 0
      ? Math.min(900, Math.ceil(retryAfterSec))
      : 0;
  const cooldownSec = Math.max(baseSec, headerSec);
  aliBackoffUntil = Date.now() + cooldownSec * 1000;
  const msg = `阿里云盘触发风控/限流保护（${reason}），已自动暂停阿里云盘请求 ${cooldownSec} 秒以防封禁`;
  emitAliAlert('risk_backoff', msg);
  return {
    ok: false,
    rateLimited: true,
    error: msg,
  };
}

export async function aliFetchJsonGuarded<T extends Record<string, unknown>>(
  url: string,
  init: RequestInit,
  opts?: { minGapMs?: number; scope?: 'transfer' | 'share_scan' }
): Promise<{ ok: true; status: number; json: T | null } | { ok: false; rateLimited?: boolean; error: string }> {
  const scope = opts?.scope || 'transfer';
  const getScopeBackoffUntil = () => (scope === 'share_scan' ? aliShareScanBackoffUntil : aliBackoffUntil);

  const nowCheck = Date.now();
  const activeBackoff = getScopeBackoffUntil();
  if (nowCheck < activeBackoff) {
    const remSec = Math.max(1, Math.ceil((activeBackoff - nowCheck) / 1000));
    return {
      ok: false,
      rateLimited: true,
      error:
        scope === 'share_scan'
          ? `阿里云盘扫分享冷却中（剩余 ${remSec} 秒），稍后自动恢复`
          : `阿里云盘频率保护冷却中（剩余 ${remSec} 秒），已跳过本次请求以防触发限流`,
    };
  }

  const gap = Math.max(200, opts?.minGapMs ?? ALI_MIN_GAP_MS);
  const waitSlot = aliQueueChain.then(async () => {
    const now = Date.now();
    const jitter = Math.floor(Math.random() * ALI_JITTER_MS);
    const waitMs = aliLastReqAt + gap + jitter - now;
    if (waitMs > 0) {
      await sleep(waitMs);
    }
    aliLastReqAt = Date.now();
  });
  aliQueueChain = waitSlot.catch(() => {});
  await waitSlot;

  // Re-check backoff after waiting in queue in case an earlier queued call tripped risk control
  const queuedBackoff = getScopeBackoffUntil();
  if (Date.now() < queuedBackoff) {
    const remSec = Math.max(1, Math.ceil((queuedBackoff - Date.now()) / 1000));
    return {
      ok: false,
      rateLimited: true,
      error:
        scope === 'share_scan'
          ? `阿里云盘扫分享冷却中（剩余 ${remSec} 秒），稍后自动恢复`
          : `阿里云盘频率保护冷却中（剩余 ${remSec} 秒），已自动中止后续请求`,
    };
  }

  try {
    const res = await fetch(url, init);
    if (res.status === 429 || res.status === 405 || res.status === 503) {
      const retryAfterRaw = res.headers.get('retry-after');
      const retryAfterNum = retryAfterRaw ? Number(retryAfterRaw) : NaN;
      return triggerAliRiskBackoff(
        `HTTP ${res.status}`,
        Number.isFinite(retryAfterNum) ? retryAfterNum : undefined,
        scope
      );
    }

    const json = res.status === 204 ? null : ((await res.json().catch(() => null)) as T | null);
    if (!res.ok && json) {
      const code = String(json.code ?? '');
      const message = String(json.message ?? json.error ?? '');
      if (ALI_RISK_CODES.has(code) || ALI_RISK_MSG_RE.test(code) || ALI_RISK_MSG_RE.test(message)) {
        return triggerAliRiskBackoff(message || code || `HTTP ${res.status}`, undefined, scope);
      }
    }

    if ((res.ok || res.status === 204 || res.status === 202) && scope === 'transfer') {
      aliRiskHits = 0;
    }
    return { ok: true, status: res.status, json };
  } catch (err) {
    return { ok: false, error: (err as Error).message };
  }
}

const aliTokenCache: {
  rtHash: string;
  accessToken: string;
  driveId: string;
  userId: string;
  deviceId: string;
  nickName: string;
  expAt: number;
} = {
  rtHash: '',
  accessToken: '',
  driveId: '',
  userId: '',
  deviceId: '',
  nickName: '',
  expAt: 0,
};

export async function refreshAliTokenReal(
  refreshToken: string,
  onRotatedToken?: (newRt: string) => void
): Promise<{
  ok: boolean;
  accessToken?: string;
  driveId?: string;
  userId?: string;
  deviceId?: string;
  nickName?: string;
  fatalAuth?: boolean;
  rateLimited?: boolean;
  msg: string;
}> {
  const rt = refreshToken.trim();
  if (!rt) return { ok: false, msg: '未配置阿里云盘 refresh_token' };

  const hash = crypto.createHash('sha1').update(rt).digest('hex');
  if (
    aliTokenCache.rtHash === hash &&
    aliTokenCache.accessToken &&
    aliTokenCache.userId &&
    Date.now() < aliTokenCache.expAt
  ) {
    return {
      ok: true,
      accessToken: aliTokenCache.accessToken,
      driveId: aliTokenCache.driveId,
      userId: aliTokenCache.userId,
      deviceId: aliTokenCache.deviceId,
      nickName: aliTokenCache.nickName,
      msg: `阿里云盘已登录：${aliTokenCache.nickName || '有效会话'}`,
    };
  }

  const req = await aliFetchJsonGuarded<{
    access_token?: string;
    refresh_token?: string;
    default_drive_id?: string;
    resource_drive_id?: string;
    user_id?: string;
    device_id?: string;
    nick_name?: string;
    user_name?: string;
    expires_in?: number;
    code?: string;
    message?: string;
  }>(
    'https://auth.aliyundrive.com/v2/account/token',
    {
      method: 'POST',
      headers: { 'User-Agent': UA_WEB, 'Content-Type': 'application/json' },
      body: JSON.stringify({ grant_type: 'refresh_token', refresh_token: rt }),
      signal: AbortSignal.timeout(15000),
    },
    { minGapMs: 500 }
  );

  if (!req.ok) {
    return {
      ok: false,
      fatalAuth: false,
      rateLimited: req.rateLimited,
      msg: req.error,
    };
  }

  const json = req.json;
  if (req.status < 200 || req.status >= 300 || !json?.access_token) {
    const code = String(json?.code || '');
    const fatal =
      req.status === 400 ||
      req.status === 401 ||
      code.includes('RefreshToken') ||
      code.includes('InvalidToken');
    const msg = json?.message || `阿里云盘刷新令牌失败 (HTTP ${req.status})`;
    if (fatal) {
      emitAliAlert('auth_expired', msg);
    }
    return {
      ok: false,
      fatalAuth: fatal,
      msg,
    };
  }

  const nextRt = json.refresh_token && json.refresh_token !== rt ? json.refresh_token : rt;
  if (nextRt !== rt && onRotatedToken) {
    onRotatedToken(nextRt);
  }

  const userId = String(json.user_id || '');
  const deviceId =
    String(json.device_id || '').trim() ||
    crypto
      .createHash('sha256')
      .update(`cloudsub-ali-dev:${userId || json.default_drive_id || nextRt.slice(0, 12)}`)
      .digest('hex')
      .slice(0, 24);

  aliTokenCache.rtHash = crypto.createHash('sha1').update(nextRt).digest('hex');
  aliTokenCache.accessToken = json.access_token;
  aliTokenCache.driveId = String(json.default_drive_id || json.resource_drive_id || '');
  aliTokenCache.userId = userId;
  aliTokenCache.deviceId = deviceId;
  aliTokenCache.nickName = String(json.nick_name || json.user_name || '');
  aliTokenCache.expAt = Date.now() + Math.max(600, Number(json.expires_in || 7200) - 300) * 1000;

  return {
    ok: true,
    accessToken: aliTokenCache.accessToken,
    driveId: aliTokenCache.driveId,
    userId: aliTokenCache.userId,
    deviceId: aliTokenCache.deviceId,
    nickName: aliTokenCache.nickName,
    msg: `阿里云盘已登录：${aliTokenCache.nickName || '已验证'}`,
  };
}

export async function listAliDirsReal(
  refreshToken: string,
  parentId: string,
  onRotatedToken?: (newRt: string) => void
): Promise<{ ok: boolean; dirs: CloudDirItem[]; rateLimited?: boolean; error?: string }> {
  const auth = await refreshAliTokenReal(refreshToken, onRotatedToken);
  if (!auth.ok || !auth.accessToken || !auth.driveId) {
    return { ok: false, dirs: [], rateLimited: auth.rateLimited, error: auth.msg };
  }

  const req = await aliFetchJsonGuarded<{
    items?: Array<{ file_id?: string; name?: string }>;
    message?: string;
  }>('https://api.alipan.com/adrive/v3/file/list', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${auth.accessToken}`,
      'Content-Type': 'application/json',
      'User-Agent': UA_WEB,
      Referer: 'https://www.alipan.com/',
      Origin: 'https://www.alipan.com',
    },
    body: JSON.stringify({
      drive_id: auth.driveId,
      parent_file_id: parentId || 'root',
      limit: 100,
      type: 'folder',
      order_by: 'name',
      order_direction: 'ASC',
    }),
    signal: AbortSignal.timeout(15000),
  });

  if (!req.ok) {
    return { ok: false, dirs: [], rateLimited: req.rateLimited, error: req.error };
  }
  if (req.status < 200 || req.status >= 300 || !req.json?.items) {
    return { ok: false, dirs: [], error: req.json?.message || `HTTP ${req.status}` };
  }
  return {
    ok: true,
    dirs: req.json.items.map((x) => ({
      cid: String(x.file_id || ''),
      name: String(x.name || ''),
      count: 0,
    })),
  };
}


// ============================================================================
// 5. Emby Real Media Library Reader & Auto Refresh Driver
// ============================================================================
async function getEmbyAdminUid(embyUrl: string, apiKey: string): Promise<string | null> {
  const base = embyUrl.trim().replace(/\/+$/, '');
  const res = await fetch(`${base}/emby/Users?api_key=${encodeURIComponent(apiKey)}`, {
    headers: { Accept: 'application/json', 'User-Agent': UA_WEB },
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) return null;
  const users = (await res.json().catch(() => [])) as Array<{
    Id?: string;
    Policy?: { IsAdministrator?: boolean };
  }>;
  const admin = users.find((u) => u.Policy?.IsAdministrator) || users[0];
  return admin?.Id || null;
}

export async function fetchEmbyLibraryReal(params: {
  embyUrl: string;
  apiKey: string;
}): Promise<{ ok: boolean; items: LibraryItem[]; warning?: string; error?: string }> {
  const base = (params.embyUrl || '').trim().replace(/\/+$/, '');
  const key = (params.apiKey || '').trim();
  if (!base || !key) {
    return { ok: false, items: [], error: '未配置 Emby 地址或 API Key' };
  }
  const chk = validateServiceUrl(base, { allowLan: true });
  if (!chk.ok) return { ok: false, items: [], error: `Emby 地址无效：${chk.reason}` };

  try {
    interface RawEmbyTitle {
      Id?: string;
      Name?: string;
      Type?: string;
      ProductionYear?: number;
      Path?: string;
      Genres?: string[];
      ProviderIds?: Record<string, string>;
      RecursiveItemCount?: number;
      ChildCount?: number;
      DateCreated?: string;
      MediaSources?: Array<{ Size?: number; Name?: string }>;
      ImageTags?: { Primary?: string };
    }

    const warnings: string[] = [];
    const rawItems: RawEmbyTitle[] = [];
    const TITLE_PAGE_SIZE = 500;
    const MAX_TITLES = 20000;
    let titleStart = 0;
    let reportedTitleTotal = 0;
    let titlePagesOk = true;
    while (titleStart < MAX_TITLES) {
      const qs = new URLSearchParams({
        api_key: key,
        Recursive: 'true',
        IncludeItemTypes: 'Movie,Series',
        Fields: 'Path,ProductionYear,ProviderIds,Genres,ChildCount,RecursiveItemCount,DateCreated,MediaSources',
        SortBy: 'DateCreated',
        SortOrder: 'Descending',
        StartIndex: String(titleStart),
        Limit: String(TITLE_PAGE_SIZE),
      });
      const res = await fetch(`${base}/emby/Items?${qs.toString()}`, {
        headers: { Accept: 'application/json', 'User-Agent': UA_WEB },
        signal: AbortSignal.timeout(25000),
      });
      if (!res.ok) {
        if (rawItems.length === 0) {
          return { ok: false, items: [], error: `Emby Items API HTTP ${res.status}` };
        }
        titlePagesOk = false;
        break;
      }
      const json = (await res.json()) as {
        Items?: RawEmbyTitle[];
        TotalRecordCount?: number;
      };
      const page = Array.isArray(json.Items) ? json.Items : [];
      rawItems.push(...page);
      const totalRecords = Number(json.TotalRecordCount || 0);
      if (totalRecords > reportedTitleTotal) reportedTitleTotal = totalRecords;
      titleStart += page.length;
      if (page.length === 0 || (totalRecords > 0 && titleStart >= totalRecords) || page.length < TITLE_PAGE_SIZE) {
        break;
      }
    }
    if (!titlePagesOk || (reportedTitleTotal > 0 && rawItems.length < reportedTitleTotal)) {
      warnings.push(
        `Emby 影视主列表拉取不完整（已获取 ${rawItems.length} / 服务端上报 ${reportedTitleTotal} 部）`
      );
    }

    const hasSeries = rawItems.some((it) => it.Type === 'Series');
    const seriesRegularEps = new Map<string, Set<string>>();
    const seriesSpecialEps = new Map<string, Set<string>>();
    const seriesTotalEpFiles = new Map<string, number>();
    let realEpisodeQueryOk = false;
    let reportedEpisodeTotal = 0;
    let fetchedEpisodeRows = 0;

    if (hasSeries) {
      try {
        const EP_PAGE_SIZE = 2000;
        const MAX_EPISODES = 250000;
        let epStart = 0;
        let allPagesOk = true;
        while (epStart < MAX_EPISODES) {
          const epQs = new URLSearchParams({
            api_key: key,
            Recursive: 'true',
            IncludeItemTypes: 'Episode',
            IsMissing: 'false',
            IsVirtualUnaired: 'false',
            Fields: 'ParentIndexNumber,IndexNumber,SeriesId,Path,LocationType',
            StartIndex: String(epStart),
            Limit: String(EP_PAGE_SIZE),
          });
          // Use global /emby/Items endpoint (avoids Emby /Users/{uid}/Items user-scoped episode truncation)
          const epRes = await fetch(`${base}/emby/Items?${epQs.toString()}`, {
            headers: { Accept: 'application/json', 'User-Agent': UA_WEB },
            signal: AbortSignal.timeout(30000),
          });
          if (!epRes.ok) {
            allPagesOk = false;
            break;
          }
          const epJson = (await epRes.json()) as {
            Items?: Array<{
              Id?: string;
              SeriesId?: string;
              ParentIndexNumber?: number;
              IndexNumber?: number;
              Path?: string;
              LocationType?: string;
            }>;
            TotalRecordCount?: number;
          };
          const epPage = Array.isArray(epJson.Items) ? epJson.Items : [];
          fetchedEpisodeRows += epPage.length;
          for (const ep of epPage) {
            if (String(ep.LocationType || '').toLowerCase() === 'virtual') continue;
            const sid = String(ep.SeriesId || '');
            if (!sid) continue;
            seriesTotalEpFiles.set(sid, (seriesTotalEpFiles.get(sid) || 0) + 1);
            const seasonNum =
              typeof ep.ParentIndexNumber === 'number' && Number.isFinite(ep.ParentIndexNumber)
                ? ep.ParentIndexNumber
                : 1;
            const epNum =
              typeof ep.IndexNumber === 'number' && Number.isFinite(ep.IndexNumber)
                ? ep.IndexNumber
                : null;
            const dedupKey =
              epNum !== null
                ? `S${seasonNum}E${epNum}`
                : `ID:${String(ep.Id || ep.Path || Math.random())}`;
            if (seasonNum === 0) {
              let set = seriesSpecialEps.get(sid);
              if (!set) {
                set = new Set<string>();
                seriesSpecialEps.set(sid, set);
              }
              set.add(dedupKey);
            } else {
              let set = seriesRegularEps.get(sid);
              if (!set) {
                set = new Set<string>();
                seriesRegularEps.set(sid, set);
              }
              set.add(dedupKey);
            }
          }
          const totalEpRecords = Number(epJson.TotalRecordCount || 0);
          if (totalEpRecords > reportedEpisodeTotal) reportedEpisodeTotal = totalEpRecords;
          epStart += epPage.length;
          if (
            epPage.length === 0 ||
            (totalEpRecords > 0 && epStart >= totalEpRecords) ||
            epPage.length < EP_PAGE_SIZE
          ) {
            break;
          }
        }
        realEpisodeQueryOk = allPagesOk;
        if (!allPagesOk || (reportedEpisodeTotal > 0 && fetchedEpisodeRows < reportedEpisodeTotal)) {
          warnings.push(
            `Emby 剧集分集拉取不完整（已获取 ${fetchedEpisodeRows} / 服务端上报 ${reportedEpisodeTotal} 集）`
          );
        }
      } catch {
        realEpisodeQueryOk = false;
        warnings.push('Emby 剧集分集查询超时或中断，已临时回退至剧集汇总计数');
      }
    }

    const out: LibraryItem[] = [];
    for (const raw of rawItems) {
      const id = String(raw.Id || '');
      if (!id) continue;
      const mediaType: MediaType = raw.Type === 'Movie' ? 'movie' : 'tv';
      const title = String(raw.Name || '').trim() || `Emby #${id}`;
      const tmdbId = Number(raw.ProviderIds?.Tmdb || raw.ProviderIds?.tmdb || 0);
      const genres = Array.isArray(raw.Genres) ? raw.Genres : [];
      const libPath = String(raw.Path || '');

      let region: MediaRegion = '其他';
      if (/华语|国产|中国|港台/i.test(libPath)) region = '华语';
      else if (/日韩|日本|韩国|日漫/i.test(libPath)) region = '日韩';
      else if (/欧美|美剧|海外/i.test(libPath)) region = '欧美';

      const cls = classifyMediaCategory({
        mediaType,
        genres,
        region,
        title,
        note: libPath,
      });

      const regularCount =
        mediaType === 'movie'
          ? 1
          : realEpisodeQueryOk
            ? (seriesRegularEps.get(id)?.size ?? 0)
            : Math.max(0, Number(raw.RecursiveItemCount || raw.ChildCount || 0));
      const specialCount =
        mediaType === 'movie'
          ? 0
          : realEpisodeQueryOk
            ? (seriesSpecialEps.get(id)?.size ?? 0)
            : 0;
      const movieSourceCount =
        mediaType === 'movie' && Array.isArray(raw.MediaSources) && raw.MediaSources.length > 0
          ? raw.MediaSources.length
          : 1;
      const fileCount =
        mediaType === 'movie'
          ? movieSourceCount
          : realEpisodeQueryOk
            ? (seriesTotalEpFiles.get(id) ?? regularCount + specialCount)
            : regularCount;
      const sourceName = raw.MediaSources?.[0]?.Name || libPath;
      const qualityParts: string[] = [];
      if (/4K|2160/i.test(sourceName)) qualityParts.push('4K');
      else if (/1080/i.test(sourceName)) qualityParts.push('1080P');
      if (/REMUX/i.test(sourceName)) qualityParts.push('REMUX');
      if (/DV|Dolby|杜比/i.test(sourceName)) qualityParts.push('Dolby Vision');
      else if (/HDR/i.test(sourceName)) qualityParts.push('HDR');
      if (qualityParts.length === 0) qualityParts.push('1080P · WEB-DL');

      const sizeBytes = Number(raw.MediaSources?.[0]?.Size || 0);
      const sizeGb = sizeBytes > 0 ? Number((sizeBytes / 1024 ** 3).toFixed(1)) : 0;
      const updatedAt = raw.DateCreated
        ? Math.floor(new Date(raw.DateCreated).getTime() / 1000) || Math.floor(Date.now() / 1000)
        : Math.floor(Date.now() / 1000);

      out.push({
        id: `emby_${id}`,
        tmdb_id: tmdbId,
        title,
        year: raw.ProductionYear ? String(raw.ProductionYear) : '',
        media_type: mediaType,
        category: cls.category,
        sub_category: cls.subCategory,
        poster: raw.ImageTags?.Primary ? `/api/emby/image/${encodeURIComponent(id)}` : '',
        library_path: libPath || `Emby/${cls.category}/${cls.subCategory}/${title}`,
        quality: qualityParts.join(' · '),
        have_eps: regularCount,
        total_eps: regularCount,
        special_eps: specialCount,
        file_count: fileCount,
        size_gb: sizeGb,
        emby_item_id: id,
        updated_at: updatedAt,
      });
    }

    return {
      ok: true,
      items: out,
      warning: warnings.length > 0 ? warnings.join('；') : undefined,
    };
  } catch (err) {
    return { ok: false, items: [], error: (err as Error).message };
  }
}

export interface EmbyPlayableEpisodeSource {
  embyId: string;
  name: string;
  overview: string;
  seasonNumber: number;
  episodeNumber: number;
  path: string;
  mediaSources: Array<{
    path: string;
    name: string;
    sizeBytes: number;
  }>;
}

/**
 * Queries Emby Server directly for a Movie or Series' playable MediaSources/Episodes.
 * Used as a fallback in Proxy / Emby STRM mode when local STRM directory scanning cannot
 * locate the `.strm` files directly (e.g., Emby mounted on another host or custom folder layout).
 */
export async function fetchEmbyItemPlayableSourcesReal(params: {
  embyUrl: string;
  apiKey: string;
  embyItemId: string;
  mediaType: 'movie' | 'tv';
}): Promise<{ ok: boolean; episodes: EmbyPlayableEpisodeSource[]; error?: string }> {
  const base = (params.embyUrl || '').trim().replace(/\/+$/, '');
  const key = (params.apiKey || '').trim();
  const itemId = (params.embyItemId || '').trim();
  if (!base || !key || !itemId) {
    return { ok: false, episodes: [], error: '缺少 Emby 配置或媒体项 ID' };
  }
  const chk = validateServiceUrl(base, { allowLan: true });
  if (!chk.ok) return { ok: false, episodes: [], error: `Emby 地址无效：${chk.reason}` };

  try {
    const uid = await getEmbyAdminUid(base, key);
    if (!uid) {
      return { ok: false, episodes: [], error: '无法获取 Emby 管理员用户' };
    }

    type RawMediaSource = { Path?: string; Name?: string; Size?: number };
    type RawEmbyItem = {
      Id?: string;
      Name?: string;
      Overview?: string;
      Path?: string;
      LocationType?: string;
      ParentIndexNumber?: number;
      IndexNumber?: number;
      MediaSources?: RawMediaSource[];
    };

    const normalizeSources = (item: RawEmbyItem): Array<{ path: string; name: string; sizeBytes: number }> => {
      const list: Array<{ path: string; name: string; sizeBytes: number }> = [];
      for (const ms of item.MediaSources || []) {
        const p = String(ms.Path || '').trim();
        if (!p) continue;
        list.push({
          path: p,
          name: String(ms.Name || '').trim(),
          sizeBytes: typeof ms.Size === 'number' && Number.isFinite(ms.Size) ? ms.Size : 0,
        });
      }
      if (list.length === 0 && item.Path) {
        list.push({ path: String(item.Path).trim(), name: String(item.Name || '').trim(), sizeBytes: 0 });
      }
      return list;
    };

    if (params.mediaType === 'tv') {
      const qs = new URLSearchParams({
        UserId: uid,
        api_key: key,
        Fields: 'Path,MediaSources,Overview',
        IsMissing: 'false',
        IsVirtualUnaired: 'false',
      });
      const res = await fetch(`${base}/emby/Shows/${encodeURIComponent(itemId)}/Episodes?${qs.toString()}`, {
        headers: { Accept: 'application/json', 'User-Agent': UA_WEB },
        signal: AbortSignal.timeout(20000),
      });
      if (!res.ok) {
        return { ok: false, episodes: [], error: `Emby Episodes API HTTP ${res.status}` };
      }
      const json = (await res.json()) as { Items?: RawEmbyItem[] };
      const out: EmbyPlayableEpisodeSource[] = [];
      for (let i = 0; i < (json.Items || []).length; i += 1) {
        const ep = json.Items![i];
        if (String(ep.LocationType || '').toLowerCase() === 'virtual') continue;
        const seasonNumber =
          typeof ep.ParentIndexNumber === 'number' && Number.isFinite(ep.ParentIndexNumber)
            ? ep.ParentIndexNumber
            : 1;
        const episodeNumber =
          typeof ep.IndexNumber === 'number' && Number.isFinite(ep.IndexNumber)
            ? ep.IndexNumber
            : i + 1;
        const mediaSources = normalizeSources(ep);
        if (mediaSources.length === 0 && !ep.Path) continue;
        out.push({
          embyId: String(ep.Id || `${itemId}_s${seasonNumber}e${episodeNumber}`),
          name: String(ep.Name || `第 ${episodeNumber} 集`),
          overview: String(ep.Overview || ''),
          seasonNumber,
          episodeNumber,
          path: String(ep.Path || ''),
          mediaSources,
        });
      }
      return { ok: true, episodes: out };
    }

    // Movie (or single playable item)
    const qs = new URLSearchParams({
      api_key: key,
      Fields: 'Path,MediaSources,Overview',
    });
    const res = await fetch(
      `${base}/emby/Users/${encodeURIComponent(uid)}/Items/${encodeURIComponent(itemId)}?${qs.toString()}`,
      {
        headers: { Accept: 'application/json', 'User-Agent': UA_WEB },
        signal: AbortSignal.timeout(15000),
      }
    );
    if (!res.ok) {
      return { ok: false, episodes: [], error: `Emby Item API HTTP ${res.status}` };
    }
    const item = (await res.json()) as RawEmbyItem;
    let mediaSources = normalizeSources(item);

    // Some Emby setups only expose expanded .strm URLs on PlaybackInfo
    const hasInlineUrl = mediaSources.some((s) => /^https?:\/\//i.test(s.path));
    if (!hasInlineUrl) {
      try {
        const pbRes = await fetch(
          `${base}/emby/Items/${encodeURIComponent(itemId)}/PlaybackInfo?UserId=${encodeURIComponent(uid)}&api_key=${encodeURIComponent(key)}`,
          {
            headers: { Accept: 'application/json', 'User-Agent': UA_WEB },
            signal: AbortSignal.timeout(10000),
          }
        );
        if (pbRes.ok) {
          const pbJson = (await pbRes.json()) as { MediaSources?: RawMediaSource[] };
          const pbSources = normalizeSources({ MediaSources: pbJson.MediaSources });
          if (pbSources.length > 0) {
            mediaSources = [...pbSources, ...mediaSources];
          }
        }
      } catch {
        // fallback to item.MediaSources
      }
    }

    if (mediaSources.length === 0 && !item.Path) {
      return { ok: true, episodes: [] };
    }
    return {
      ok: true,
      episodes: [
        {
          embyId: String(item.Id || itemId),
          name: String(item.Name || '正片'),
          overview: String(item.Overview || ''),
          seasonNumber: 1,
          episodeNumber: 1,
          path: String(item.Path || ''),
          mediaSources,
        },
      ],
    };
  } catch (err) {
    return { ok: false, episodes: [], error: (err as Error).message };
  }
}

const embyAuthBackoff = {
  keySig: '',
  until: 0,
};

export async function triggerEmbyRefreshReal(params: {
  embyUrl: string;
  apiKey: string;
  paths?: string[];
}): Promise<{ ok: boolean; skipped?: boolean; msg: string }> {
  const base = (params.embyUrl || '').trim().replace(/\/+$/, '');
  const key = (params.apiKey || '').trim();
  if (!base || !key) {
    return { ok: false, msg: '未配置 Emby 地址或 API Key' };
  }
  const chk = validateServiceUrl(base, { allowLan: true });
  if (!chk.ok) return { ok: false, msg: `Emby 地址无效：${chk.reason}` };

  const keySig = crypto.createHash('sha1').update(`${base}|${key}`).digest('hex');
  if (embyAuthBackoff.keySig === keySig && Date.now() < embyAuthBackoff.until) {
    return {
      ok: false,
      skipped: true,
      msg: 'Emby 鉴权冷却中（最近返回 HTTP 401，请更新有效 API Key 后自动恢复）',
    };
  }

  try {
    // Optional fast targeted path notification (Emby Library/Media/Updated) before full incremental scan
    const targetPaths = (params.paths || []).map((p) => String(p || '').trim()).filter(Boolean);
    if (targetPaths.length > 0) {
      try {
        await fetch(`${base}/emby/Library/Media/Updated?api_key=${encodeURIComponent(key)}`, {
          method: 'POST',
          headers: {
            'User-Agent': UA_WEB,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            Updates: targetPaths.map((p) => ({ Path: p, UpdateType: 'Modified' })),
          }),
          signal: AbortSignal.timeout(10000),
        });
      } catch {
        // Fallback to standard Library/Refresh below
      }
    }

    const res = await fetch(`${base}/emby/Library/Refresh?api_key=${encodeURIComponent(key)}`, {
      method: 'POST',
      headers: { 'User-Agent': UA_WEB },
      signal: AbortSignal.timeout(15000),
    });
    if (res.ok || res.status === 204) {
      if (embyAuthBackoff.keySig === keySig) embyAuthBackoff.until = 0;
      return {
        ok: true,
        msg: targetPaths.length > 0 ? '已向 Emby 发送定向路径更新与增量刷新指令' : '已向 Emby 发送全库增量刷新指令',
      };
    }
    if (res.status === 401) {
      embyAuthBackoff.keySig = keySig;
      embyAuthBackoff.until = Date.now() + 3 * 60 * 1000;
      return { ok: false, msg: 'Emby 刷新返回 HTTP 401（API Key 无效或 Emby 尚未初始化）' };
    }
    return { ok: false, msg: `Emby 刷新返回 HTTP ${res.status}` };
  } catch (err) {
    return { ok: false, msg: (err as Error).message };
  }
}

export async function fetchEmbyViewsWithPostersReal(params: {
  embyUrl: string;
  apiKey: string;
  sortBy?: 'random' | 'latest' | 'rating';
}): Promise<{
  ok: boolean;
  views: Array<{
    id: string;
    name: string;
    collectionType: string;
    itemCount: number;
    currentCoverUrl: string;
    posters: Array<{
      id: string;
      title: string;
      year: string;
      posterUrl: string;
      backdropUrl?: string;
    }>;
  }>;
  error?: string;
}> {
  const base = (params.embyUrl || '').trim().replace(/\/+$/, '');
  const key = (params.apiKey || '').trim();
  if (!base || !key) {
    return { ok: false, views: [], error: '未配置 Emby 地址或 API Key' };
  }
  const chk = validateServiceUrl(base, { allowLan: true });
  if (!chk.ok) return { ok: false, views: [], error: `Emby 地址无效：${chk.reason}` };

  try {
    const uid = await getEmbyAdminUid(base, key);
    if (!uid) {
      return { ok: false, views: [], error: '无法获取 Emby 管理员用户（请核对 Emby 地址与 API Key）' };
    }

    const viewsRes = await fetch(
      `${base}/emby/Users/${encodeURIComponent(uid)}/Views?api_key=${encodeURIComponent(key)}`,
      {
        headers: { Accept: 'application/json', 'User-Agent': UA_WEB },
        signal: AbortSignal.timeout(15000),
      }
    );
    if (!viewsRes.ok) {
      return { ok: false, views: [], error: `Emby Views API HTTP ${viewsRes.status}` };
    }
    const viewsJson = (await viewsRes.json().catch(() => null)) as {
      Items?: Array<{
        Id?: string;
        Name?: string;
        CollectionType?: string;
        ImageTags?: { Primary?: string };
      }>;
    } | null;

    const rawViews = (viewsJson?.Items || []).filter((v) => {
      const ct = String(v.CollectionType || '').toLowerCase();
      return Boolean(v.Id && v.Name) && ct !== 'livetv' && ct !== 'playlists' && ct !== 'boxsets';
    });

    const sortParam =
      params.sortBy === 'latest'
        ? 'DateCreated'
        : params.sortBy === 'rating'
          ? 'CommunityRating'
          : 'Random';

    const out: Array<{
      id: string;
      name: string;
      collectionType: string;
      itemCount: number;
      currentCoverUrl: string;
      posters: Array<{
        id: string;
        title: string;
        year: string;
        posterUrl: string;
        backdropUrl?: string;
      }>;
    }> = [];

    for (const view of rawViews.slice(0, 16)) {
      const libId = String(view.Id || '');
      const libName = String(view.Name || '').trim();
      const collectionType = String(view.CollectionType || 'mixed').trim();
      const currentCoverUrl = view.ImageTags?.Primary
        ? `/api/emby/image/${encodeURIComponent(libId)}?type=Primary&maxWidth=720&tag=${encodeURIComponent(view.ImageTags.Primary)}`
        : '';

      const qs = new URLSearchParams({
        api_key: key,
        ParentId: libId,
        Recursive: 'true',
        IncludeItemTypes: 'Movie,Series',
        SortBy: sortParam,
        SortOrder: 'Descending',
        Limit: '14',
        Fields: 'ProductionYear',
        ImageTypes: 'Primary',
      });
      const itemsRes = await fetch(
        `${base}/emby/Users/${encodeURIComponent(uid)}/Items?${qs.toString()}`,
        {
          headers: { Accept: 'application/json', 'User-Agent': UA_WEB },
          signal: AbortSignal.timeout(15000),
        }
      ).catch(() => null);

      const itemsJson = itemsRes?.ok
        ? ((await itemsRes.json().catch(() => null)) as {
            TotalRecordCount?: number;
            Items?: Array<{
              Id?: string;
              Name?: string;
              ProductionYear?: number;
              ImageTags?: { Primary?: string };
              BackdropImageTags?: string[];
            }>;
          } | null)
        : null;

      const posters = (itemsJson?.Items || [])
        .filter((it) => Boolean(it.Id && it.ImageTags?.Primary))
        .slice(0, 12)
        .map((it) => {
          const itemId = String(it.Id || '');
          const hasBackdrop = Array.isArray(it.BackdropImageTags) && it.BackdropImageTags.length > 0;
          return {
            id: itemId,
            title: String(it.Name || '').trim() || '未命名影片',
            year: it.ProductionYear ? String(it.ProductionYear) : '',
            posterUrl: `/api/emby/image/${encodeURIComponent(itemId)}?type=Primary&maxWidth=520`,
            backdropUrl: hasBackdrop
              ? `/api/emby/image/${encodeURIComponent(itemId)}?type=Backdrop&maxWidth=1280`
              : undefined,
          };
        });

      out.push({
        id: libId,
        name: libName,
        collectionType,
        itemCount: Number(itemsJson?.TotalRecordCount ?? posters.length),
        currentCoverUrl,
        posters,
      });
    }

    return { ok: true, views: out };
  } catch (err) {
    return { ok: false, views: [], error: (err as Error).message };
  }
}

export async function uploadEmbyLibraryCoverReal(params: {
  embyUrl: string;
  apiKey: string;
  libraryId: string;
  imageBase64: string;
  mimeType?: string;
}): Promise<{ ok: boolean; msg: string }> {
  const base = (params.embyUrl || '').trim().replace(/\/+$/, '');
  const key = (params.apiKey || '').trim();
  const libId = (params.libraryId || '').trim();
  if (!base || !key) {
    return { ok: false, msg: '未配置 Emby 地址或 API Key，无法上传封面' };
  }
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(libId)) {
    return { ok: false, msg: '无效的 Emby 媒体库 ID' };
  }
  const chk = validateServiceUrl(base, { allowLan: true });
  if (!chk.ok) return { ok: false, msg: `Emby 地址无效：${chk.reason}` };

  const cleanMime = params.mimeType === 'image/jpeg' ? 'image/jpeg' : 'image/png';
  const pureBase64 = params.imageBase64.replace(/^data:image\/[a-zA-Z0-9.+-]+;base64,/, '').replace(/\s+/g, '');
  if (!pureBase64 || !/^[A-Za-z0-9+/=]+$/.test(pureBase64)) {
    return { ok: false, msg: '封面图像 Base64 数据格式无效' };
  }
  if (pureBase64.length > 10 * 1024 * 1024) {
    return { ok: false, msg: '封面图像过大（上限 7.5MB）' };
  }

  try {
    // Emby / Jellyfin image upload endpoint expects raw Base64 text with Content-Type: image/png or image/jpeg
    const res = await fetch(
      `${base}/emby/Items/${encodeURIComponent(libId)}/Images/Primary?api_key=${encodeURIComponent(key)}`,
      {
        method: 'POST',
        headers: {
          'Content-Type': cleanMime,
          'User-Agent': UA_WEB,
        },
        body: pureBase64,
        signal: AbortSignal.timeout(25000),
      }
    );
    if (res.ok || res.status === 204) {
      return { ok: true, msg: '封面已成功上传至 Emby 媒体库并即时生效' };
    }
    const errText = (await res.text().catch(() => '')).slice(0, 160);
    return { ok: false, msg: `Emby 封面上传失败 (HTTP ${res.status}${errText ? `: ${errText}` : ''})` };
  } catch (err) {
    return { ok: false, msg: (err as Error).message };
  }
}

// ============================================================================
// 6. OpenAI-Compatible LLM Driver
// ============================================================================
export async function callLlmReal(params: {
  base: string;
  model: string;
  apiKey: string;
  prompt: string;
}): Promise<{ ok: boolean; reply: string }> {
  const cleanBase = (params.base || '').trim().replace(/\/+$/, '');
  if (!cleanBase) return { ok: false, reply: '未配置 LLM 接口基址' };
  const chk = validateServiceUrl(cleanBase, { allowLan: true });
  if (!chk.ok) return { ok: false, reply: `LLM 地址校验失败：${chk.reason}` };

  const endpoint = cleanBase.endsWith('/chat/completions') ? cleanBase : `${cleanBase}/chat/completions`;
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (params.apiKey.trim()) {
    headers.Authorization = `Bearer ${params.apiKey.trim()}`;
  }

  try {
    const res = await fetch(endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        model: params.model || 'qwen3.5-9b',
        messages: [{ role: 'user', content: params.prompt }],
        temperature: 0,
        max_tokens: 512,
      }),
      signal: AbortSignal.timeout(30000),
    });
    const json = (await res.json().catch(() => null)) as {
      choices?: Array<{ message?: { content?: string; reasoning_content?: string } }>;
      error?: { message?: string };
    } | null;

    if (!res.ok) {
      return { ok: false, reply: json?.error?.message || `LLM HTTP ${res.status}` };
    }
    const msg = json?.choices?.[0]?.message;
    const text = (msg?.content || msg?.reasoning_content || '').trim();
    return { ok: Boolean(text), reply: text || '模型返回内容为空' };
  } catch (err) {
    return { ok: false, reply: (err as Error).message };
  }
}

// ============================================================================
// 7. WeCom (Enterprise WeChat) Real Notification Driver
// ============================================================================
const wecomTokenCache = { key: '', token: '', expAt: 0 };

export async function sendWecomTextReal(params: {
  corpid: string;
  secret: string;
  agentid: string;
  touser: string;
  proxy?: string;
  title: string;
  text: string;
}): Promise<{ ok: boolean; msg: string }> {
  if (!params.corpid.trim() || !params.secret.trim()) {
    return { ok: false, msg: '未配置企业微信 corpid 或 secret' };
  }
  const base = (params.proxy || 'https://qyapi.weixin.qq.com').trim().replace(/\/+$/, '');
  const chk = validateServiceUrl(base, { allowLan: true });
  if (!chk.ok) return { ok: false, msg: `企微接口地址无效：${chk.reason}` };

  try {
    const cacheKey = `${base}|${params.corpid}|${params.secret.slice(0, 6)}`;
    let token = '';
    if (wecomTokenCache.key === cacheKey && wecomTokenCache.token && Date.now() < wecomTokenCache.expAt) {
      token = wecomTokenCache.token;
    } else {
      const qs = new URLSearchParams({ corpid: params.corpid.trim(), corpsecret: params.secret.trim() });
      const tkRes = await fetch(`${base}/cgi-bin/gettoken?${qs.toString()}`, {
        signal: AbortSignal.timeout(15000),
      });
      const tkJson = (await tkRes.json().catch(() => null)) as {
        errcode?: number;
        errmsg?: string;
        access_token?: string;
        expires_in?: number;
      } | null;
      if (!tkJson?.access_token) {
        return { ok: false, msg: `获取企微 token 失败：${tkJson?.errmsg || `errcode=${tkJson?.errcode}`}` };
      }
      token = tkJson.access_token;
      wecomTokenCache.key = cacheKey;
      wecomTokenCache.token = token;
      wecomTokenCache.expAt = Date.now() + Math.max(300, Number(tkJson.expires_in || 7200) - 300) * 1000;
    }

    const sendRes = await fetch(`${base}/cgi-bin/message/send?access_token=${encodeURIComponent(token)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        touser: params.touser.trim() || '@all',
        msgtype: 'text',
        agentid: Number(params.agentid || 0),
        text: { content: `${params.title}\n${params.text}` },
      }),
      signal: AbortSignal.timeout(15000),
    });
    const sendJson = (await sendRes.json().catch(() => null)) as { errcode?: number; errmsg?: string } | null;
    if (sendJson?.errcode === 0) {
      return { ok: true, msg: `企业微信推送成功（接收人：${params.touser || '@all'}）` };
    }
    return { ok: false, msg: `企业微信推送失败：${sendJson?.errmsg || `errcode=${sendJson?.errcode}`}` };
  } catch (err) {
    return { ok: false, msg: (err as Error).message };
  }
}

// ============================================================================
// 8. 115 Expired Staging Cleanup & Emby Lightweight Health Probe
// ============================================================================

/**
 * Moves top-level items in 115 stagingCid older than `keepDays` to 115 Recycle Bin,
 * strictly protecting any folder referenced by waiting companion-series PendingItems.
 */
export async function clean115ExpiredStagingReal(
  cookie: string,
  stagingCid: string,
  keepDays: number,
  protectedNames: string[] = []
): Promise<{ ok: boolean; removed: number; skippedProtected: number; msg: string }> {
  if (!cookie.trim()) {
    return { ok: false, removed: 0, skippedProtected: 0, msg: '未登录 115 网盘' };
  }
  const cleanCid = (stagingCid || '').trim();
  if (!cleanCid || cleanCid === '0') {
    return {
      ok: true,
      removed: 0,
      skippedProtected: 0,
      msg: '115 暂存目录为根目录 0，已跳过自动过期清理以防误删',
    };
  }
  const days = Math.max(1, Math.floor(keepDays || 7));
  const listed = await list115AllFilesReal(cookie, cleanCid, 400);
  if (!listed.ok) {
    return { ok: false, removed: 0, skippedProtected: 0, msg: listed.error || '读取 115 暂存目录失败' };
  }

  const cutoffSec = Math.floor(Date.now() / 1000) - days * 86400;
  const protectedLowers = protectedNames.map((n) => n.trim().toLowerCase()).filter(Boolean);
  const expiredFids: string[] = [];
  let skippedProtected = 0;

  for (const item of listed.items) {
    if (!item.updatedAt || item.updatedAt <= 0 || item.updatedAt >= cutoffSec) continue;
    const itemLower = item.name.trim().toLowerCase();
    const isProtected = protectedLowers.some(
      (p) => itemLower === p || itemLower.includes(p) || p.includes(itemLower)
    );
    if (isProtected) {
      skippedProtected += 1;
      continue;
    }
    expiredFids.push(item.fid);
  }

  if (expiredFids.length === 0) {
    const protNote = skippedProtected > 0 ? `（保留 ${skippedProtected} 个待确认同系列目录）` : '';
    return {
      ok: true,
      removed: 0,
      skippedProtected,
      msg: `115 暂存区无超过 ${days} 天的过期残留${protNote}`,
    };
  }

  const del = await delete115Real(cookie, expiredFids.slice(0, 50));
  if (!del.ok) {
    return {
      ok: false,
      removed: 0,
      skippedProtected,
      msg: `115 过期暂存清理失败：${del.error}`,
    };
  }
  const protNote = skippedProtected > 0 ? `，保护 ${skippedProtected} 个待确认目录` : '';
  return {
    ok: true,
    removed: Math.min(expiredFids.length, 50),
    skippedProtected,
    msg: `已将 115 暂存区 ${Math.min(expiredFids.length, 50)} 个超过 ${days} 天的过期项移入回收站${protNote}`,
  };
}

/**
 * Lightweight probe for Emby /System/Info (used by one-click environment diagnostics).
 */
export async function checkEmbyConnectionReal(params: {
  embyUrl: string;
  apiKey: string;
}): Promise<{ ok: boolean; serverName?: string; version?: string; msg: string }> {
  const base = params.embyUrl.trim().replace(/\/+$/, '');
  const key = params.apiKey.trim();
  if (!base || !key) {
    return { ok: false, msg: '未配置 Emby 地址或 API Key' };
  }
  const chk = validateServiceUrl(base, { allowLan: true });
  if (!chk.ok) return { ok: false, msg: `Emby 地址无效：${chk.reason}` };

  try {
    const res = await fetch(`${base}/emby/System/Info?api_key=${encodeURIComponent(key)}`, {
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) {
      return { ok: false, msg: `Emby 返回 HTTP ${res.status}（请检查 API Key 权限）` };
    }
    const json = (await res.json().catch(() => null)) as {
      ServerName?: string;
      Version?: string;
    } | null;
    const serverName = String(json?.ServerName || 'Emby');
    const version = String(json?.Version || '');
    return {
      ok: true,
      serverName,
      version,
      msg: `已连接 ${serverName}${version ? ` v${version}` : ''}`,
    };
  } catch (err) {
    return { ok: false, msg: `无法连接 Emby：${(err as Error).message}` };
  }
}

