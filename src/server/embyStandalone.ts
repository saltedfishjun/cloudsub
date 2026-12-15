/**
 * Standalone Emby Protocol Emulator & Zero-STRM 115 Cloud Library Engine.
 *
 * Allows third-party Emby clients (Infuse, VidHub, SenPlayer, Yamby, Hills, AfuseKt,
 * Emby App) to connect directly to CloudSub's Emby port WITHOUT deploying a real Emby
 * Server and WITHOUT generating local `.strm` files:
 *
 * 1. Full Emby handshake & scrypt-verified token auth (`System/Info/Public`,
 *    `Users/AuthenticateByName`, `Users/:uid`, `DisplayPreferences`, `Sessions`).
 * 2. Direct 115 Cloud Library Views (`🎬 115 电影`, `📺 115 剧集`, `✨ 115 动漫`,
 *    `📽️ 115 纪录片`) backed by 115 `pick_code` index in SQLite — playback returns
 *    HTTP 302 straight to 115 CDN with the player's real User-Agent (zero bandwidth).
 * 3. Seamless mounting of CloudSub's Virtual Discovery Libraries (Douban / Bangumi / TMDB)
 *    right next to the user's 115 Cloud Library, plus unified Search (`Search/Hints` &
 *    `Items?SearchTerm=...`), Continue Watching (`Items/Resume`), Played state,
 *    ❤️ Favorite sync, and external 115 subtitle 302 streaming.
 *
 * Security invariants:
 * - Password stored exclusively as `scrypt:<saltHex>:<hashHex>` (constant-time compare).
 * - Never accepts empty passwords; rejects login until password is set in Settings or env.
 * - Per-IP brute-force rate limiting on `Users/AuthenticateByName`.
 * - Every private library/playback/progress endpoint validates the issued session token.
 * - Subtitle & stream routes resolve ONLY indexed `pickCode` values (never arbitrary input).
 */

import crypto from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type net from 'node:net';
import { appendVaryAcceptEncoding, compressBufferForHttp } from './httpCompression.ts';
import type {
  CategoryDirConfig,
  CloudLibraryViewSummary,
  CloudMediaEpisode,
  CloudMediaPerson,
  CloudMediaSubtitle,
  CloudMediaTitle,
  CloudMediaVersion,
  CloudScanExtraRoot,
  CloudScanReport,
  MediaCategory,
  MediaType,
  PosterDeliveryMode,
  RankingItem,
  StandaloneSessionInfo,
  StandaloneWatchState,
  SubSource,
  Subscription,
  VirtualLibSourceMode,
  VirtualViewKey,
} from '../types/cloudsub.ts';
import { list115AllFilesReal, type P115FileEntry } from './drivers.ts';
import {
  buildEmbyBaseItemDto,
  buildEmbySearchHintDto,
  buildVirtualViewDtos,
  fetchTmdbRichDetailCached,
  fetchTmdbSeasonEpisodesCached,
  filterNewVirtualCandidates,
  getVirtualLibraryCatalogCached,
  searchTmdbForVirtualCached,
  type VirtualLibraryCatalog,
} from './embyVirtual.ts';
import {
  isSyntheticExternalId,
  normalizeCompareTitle,
  resolveExternalToTmdb,
  searchDomesticExternal,
} from './externalRankings.ts';
import { hasFuzzyMinimumQuery, scoreMediaFuzzyMatch } from './fuzzySearch.ts';
import { computeTitleSimilarityFast } from './matcher.ts';
import { serveOptimizedPosterResponse } from './posterCache.ts';
import {
  isSafeRedirectCdnUrl,
  resolve115DirectUrlReal,
  resolve115ProDirectUrlReal,
  resolve115VideoPlayReal,
  sanitizeClientUserAgent,
} from './strm.ts';
import { buildTmdbImageUrl } from './tmdbHttp.ts';

export const STANDALONE_ADMIN_USER_ID = '00000000000000000000000000000001';
const VIDEO_EXT_RE = /\.(mkv|mp4|avi|ts|m2ts|mov|wmv|flv|webm|iso|rmvb)$/i;
const SUBTITLE_EXT_RE = /\.(ass|srt|ssa|sub|sup|vtt)$/i;
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_SESSIONS = 100;

export interface StandaloneSessionRecord {
  token: string;
  userId: string;
  username: string;
  deviceName: string;
  clientName: string;
  createdAt: number;
  expiresAt: number;
}

export function computeStandaloneSessionId(token: string): string {
  return `sess_${crypto.createHash('sha256').update(String(token || '')).digest('hex').slice(0, 16)}`;
}

export function toSafeStandaloneSessions(sessions: StandaloneSessionRecord[]): StandaloneSessionInfo[] {
  const now = Date.now();
  return sessions
    .filter((s) => s.expiresAt > now)
    .sort((a, b) => b.createdAt - a.createdAt)
    .map((s) => ({
      id: computeStandaloneSessionId(s.token),
      username: s.username,
      clientName: s.clientName,
      deviceName: s.deviceName,
      createdAt: s.createdAt,
      expiresAt: s.expiresAt,
    }));
}

export interface CloudViewDef {
  id: string;
  category: MediaCategory;
  subCategory?: string;
  name: string;
  collectionType: 'movies' | 'tvshows' | 'mixed';
  palette: [string, string, string];
}

export const CLOUD_LIBRARY_VIEWS: CloudViewDef[] = [
  {
    id: 'cs_clib_movie',
    category: '电影',
    name: '🎬 115 电影',
    collectionType: 'movies',
    palette: ['#0f172a', '#1d4ed8', '#93c5fd'],
  },
  {
    id: 'cs_clib_tv',
    category: '剧集',
    name: '📺 115 剧集',
    collectionType: 'tvshows',
    palette: ['#0f172a', '#047857', '#6ee7b7'],
  },
  {
    id: 'cs_clib_anime',
    category: '动漫',
    name: '✨ 115 动漫',
    collectionType: 'tvshows',
    palette: ['#1e1b4b', '#6d28d9', '#ddd6fe'],
  },
  {
    id: 'cs_clib_documentary',
    category: '纪录片',
    name: '📽️ 115 纪录片',
    collectionType: 'movies',
    palette: ['#0f172a', '#0e7490', '#a5f3fc'],
  },
];

const SUBVIEW_PALETTES: Record<MediaCategory, [string, string, string][]> = {
  电影: [
    ['#0f172a', '#1d4ed8', '#93c5fd'],
    ['#1e1b4b', '#4338ca', '#c7d2fe'],
    ['#0f172a', '#0369a1', '#7dd3fc'],
  ],
  剧集: [
    ['#0f172a', '#047857', '#6ee7b7'],
    ['#064e3b', '#0f766e', '#99f6e4'],
    ['#0f172a', '#15803d', '#86efac'],
  ],
  动漫: [
    ['#1e1b4b', '#6d28d9', '#ddd6fe'],
    ['#3b0764', '#9333ea', '#f3e8ff'],
    ['#312e81', '#4f46e5', '#c7d2fe'],
  ],
  纪录片: [
    ['#0f172a', '#0e7490', '#a5f3fc'],
    ['#1e293b', '#0284c7', '#bae6fd'],
  ],
};

const CATEGORY_SORT_ORDER: Record<MediaCategory, number> = {
  电影: 1,
  剧集: 2,
  动漫: 3,
  纪录片: 4,
};

/**
 * Dynamically projects CloudSub's 115 Cloud Library into independent Emby Media Library Views
 * grouped by secondary sub-category (e.g., 华语电影, 欧美电影, 国产剧, 美剧, 日漫, 综艺, 纪录片).
 */
export function buildDynamicCloudLibraryViews(
  cloudTitles: CloudMediaTitle[]
): Array<CloudViewDef & { itemCount: number }> {
  if (!cloudTitles || cloudTitles.length === 0) {
    return [
      { ...CLOUD_LIBRARY_VIEWS[0], itemCount: 0 },
      { ...CLOUD_LIBRARY_VIEWS[1], itemCount: 0 },
    ];
  }

  const buckets = new Map<
    string,
    {
      category: MediaCategory;
      subCategory: string;
      movieCount: number;
      tvCount: number;
      total: number;
    }
  >();

  for (const t of cloudTitles) {
    const cat = t.category || '电影';
    const sub = String(t.subCategory || '').trim() || cat;
    const key = `${cat}::${sub}`;
    let b = buckets.get(key);
    if (!b) {
      b = { category: cat, subCategory: sub, movieCount: 0, tvCount: 0, total: 0 };
      buckets.set(key, b);
    }
    b.total += 1;
    if (t.mediaType === 'tv') b.tvCount += 1;
    else b.movieCount += 1;
  }

  const sorted = Array.from(buckets.values()).sort((a, b) => {
    const ca = CATEGORY_SORT_ORDER[a.category] || 9;
    const cb = CATEGORY_SORT_ORDER[b.category] || 9;
    if (ca !== cb) return ca - cb;
    if (b.total !== a.total) return b.total - a.total;
    return a.subCategory.localeCompare(b.subCategory, 'zh-CN');
  });

  // Detect duplicate subCategory names across different categories (rare) to disambiguate display name
  const nameCounts = new Map<string, number>();
  for (const b of sorted) {
    nameCounts.set(b.subCategory, (nameCounts.get(b.subCategory) || 0) + 1);
  }

  const catIdx = new Map<MediaCategory, number>();
  return sorted.map((b) => {
    const idx = catIdx.get(b.category) || 0;
    catIdx.set(b.category, idx + 1);
    const palettes = SUBVIEW_PALETTES[b.category] || SUBVIEW_PALETTES['电影'];
    const palette = palettes[idx % palettes.length];
    const collectionType: 'movies' | 'tvshows' | 'mixed' =
      b.movieCount > 0 && b.tvCount === 0
        ? 'movies'
        : b.tvCount > 0 && b.movieCount === 0
          ? 'tvshows'
          : 'mixed';
    const displayName =
      (nameCounts.get(b.subCategory) || 0) > 1 && b.subCategory !== b.category
        ? `${b.category} · ${b.subCategory}`
        : b.subCategory;
    return {
      id: `cs_clib_sub_${stableIdHash(`${b.category}::${b.subCategory}`).slice(0, 12)}`,
      category: b.category,
      subCategory: b.subCategory,
      name: displayName,
      collectionType,
      palette,
      itemCount: b.total,
    };
  });
}

export function toCloudLibraryViewSummaries(
  cloudTitles: CloudMediaTitle[]
): CloudLibraryViewSummary[] {
  return buildDynamicCloudLibraryViews(cloudTitles).map((v) => ({
    id: v.id,
    name: v.name,
    category: v.category,
    subCategory: v.subCategory || v.category,
    collectionType: v.collectionType,
    itemCount: v.itemCount,
  }));
}

export function resolveCloudViewById(
  cloudTitles: CloudMediaTitle[],
  viewId: string
): (CloudViewDef & { itemCount: number }) | undefined {
  if (!viewId) return undefined;
  const dynamic = buildDynamicCloudLibraryViews(cloudTitles);
  const hit = dynamic.find((v) => v.id === viewId);
  if (hit) return hit;
  const legacy = CLOUD_LIBRARY_VIEWS.find((v) => v.id === viewId);
  if (legacy) {
    return {
      ...legacy,
      itemCount: cloudTitles.filter((t) => t.category === legacy.category).length,
    };
  }
  return undefined;
}

export function filterTitlesByCloudView(
  cloudTitles: CloudMediaTitle[],
  view: CloudViewDef
): CloudMediaTitle[] {
  if (view.subCategory) {
    return cloudTitles.filter(
      (t) => t.category === view.category && ((t.subCategory || '').trim() || t.category) === view.subCategory
    );
  }
  return cloudTitles.filter((t) => t.category === view.category);
}

// ============================================================================
// Password Hashing & Login Rate Limiting
// ============================================================================
export function hashStandalonePassword(plain: string): string {
  const pwd = String(plain || '');
  if (!pwd) return '';
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(pwd, salt, 32).toString('hex');
  return `scrypt:${salt}:${hash}`;
}

export function verifyStandalonePassword(plain: string, storedHash: string): boolean {
  const pwd = String(plain || '');
  const stored = String(storedHash || '').trim();
  if (!pwd || !stored) return false;
  const parts = stored.split(':');
  if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
  const [, salt, hexHash] = parts;
  if (!salt || !hexHash || !/^[0-9a-f]{64}$/i.test(hexHash)) return false;
  try {
    const derived = crypto.scryptSync(pwd, salt, 32);
    const expected = Buffer.from(hexHash, 'hex');
    return derived.length === expected.length && crypto.timingSafeEqual(derived, expected);
  } catch {
    return false;
  }
}

const loginFailureBuckets = new Map<string, { count: number; blockedUntil: number; firstAt: number }>();

/**
 * Low-spec 24/7 maintenance: sweeps expired brute-force login buckets so
 * long-running Emby servers never accumulate stale IP keys.
 */
export function pruneStandaloneRuntimeCaches(): number {
  const now = Date.now();
  let removed = 0;
  for (const [ip, rec] of loginFailureBuckets.entries()) {
    if (rec.blockedUntil <= now && now - rec.firstAt > 10 * 60 * 1000) {
      loginFailureBuckets.delete(ip);
      removed += 1;
    }
  }
  while (loginFailureBuckets.size > 200) {
    const first = loginFailureBuckets.keys().next().value;
    if (first === undefined) break;
    loginFailureBuckets.delete(first);
    removed += 1;
  }
  return removed;
}

function checkLoginRateLimit(ip: string): { allowed: boolean; retryAfterSec?: number } {
  const now = Date.now();
  const entry = loginFailureBuckets.get(ip);
  if (!entry) return { allowed: true };
  if (entry.blockedUntil > now) {
    return { allowed: false, retryAfterSec: Math.ceil((entry.blockedUntil - now) / 1000) };
  }
  if (now - entry.firstAt > 10 * 60 * 1000) {
    loginFailureBuckets.delete(ip);
  }
  return { allowed: true };
}

function recordLoginFailure(ip: string): void {
  const now = Date.now();
  const cur = loginFailureBuckets.get(ip);
  if (!cur || now - cur.firstAt > 10 * 60 * 1000) {
    loginFailureBuckets.set(ip, { count: 1, blockedUntil: 0, firstAt: now });
    return;
  }
  cur.count += 1;
  if (cur.count >= 10) {
    cur.blockedUntil = now + 10 * 60 * 1000;
  }
}

function clearLoginFailures(ip: string): void {
  loginFailureBuckets.delete(ip);
}

// ============================================================================
// 115 Cloud Library Scanner & Auto-Indexer (Zero STRM)
// ============================================================================
function stableIdHash(input: string): string {
  return crypto.createHash('sha1').update(input).digest('hex').slice(0, 14);
}

function detectQualityFromName(name: string): string {
  const s = name.toUpperCase();
  if (/2160P|4K|UHD/.test(s)) return '4K';
  if (/1080P|1080I|FHD/.test(s)) return '1080P';
  if (/720P/.test(s)) return '720P';
  return 'HD';
}

function detectSubtitleLanguage(fileName: string): { language: string; title: string } {
  const lower = fileName.toLowerCase();
  if (/chs|zh-cn|sc|简|双语|简英|简繁/.test(lower)) return { language: 'chi', title: '简体中文' };
  if (/cht|zh-tw|tc|繁/.test(lower)) return { language: 'chi', title: '繁体中文' };
  if (/\.zh\.|\.chi\.|中文/.test(lower)) return { language: 'chi', title: '中文' };
  if (/\.en\.|\.eng\.|english/.test(lower)) return { language: 'eng', title: 'English' };
  if (/\.ja\.|\.jpn\.|日/.test(lower)) return { language: 'jpn', title: '日本語' };
  return { language: 'chi', title: '外挂字幕' };
}

/**
 * Matches folder subtitle files to a video filename using a strict delimiter boundary
 * so S01E01 never falsely steals S01E010.zh.srt, while allowing any subtitle when
 * the folder contains only a single video file.
 */
export function matchStandaloneVideoSubtitles(
  videoName: string,
  subtitles: Array<{ name: string; pickCode: string }>,
  allowSingleVideoFallback: boolean
): CloudMediaSubtitle[] {
  const base = String(videoName || '').replace(/\.[^.]+$/, '').toLowerCase();
  const matched: CloudMediaSubtitle[] = [];
  for (const sub of subtitles) {
    const subLower = String(sub.name || '').toLowerCase();
    let isMatch = allowSingleVideoFallback;
    if (!isMatch && base && subLower.startsWith(base) && sub.name.length > base.length) {
      const suffix = sub.name.slice(base.length);
      if (/^[.\-_ ]/.test(suffix)) {
        isMatch = true;
      }
    }
    if (isMatch) {
      const ext = (sub.name.match(/\.([^.]+)$/)?.[1] || 'srt').toLowerCase();
      const lang = detectSubtitleLanguage(sub.name);
      matched.push({
        pickCode: sub.pickCode,
        fileName: sub.name,
        ext,
        language: lang.language,
        title: lang.title,
      });
    }
  }
  return matched;
}

const NFO_EXT_RE = /\.nfo$/i;
const LOCAL_POSTER_NAME_RE = /^(?:poster|folder|cover|movie|show|thumb)\.(?:jpg|jpeg|png|webp)$/i;
const AUX_SKIP_DIR_RE =
  /^(?:certificate|extras?|featurettes?|trailers?|samples?|behind\s*the\s*scenes|deleted\s*scenes|interviews?|shorts?|scenes?|subs?|subtitles?|scans?|cd\s*scans?|menu|fonts?|artwork|metadata|@eadir|#recycle|\$recycle\.bin|lost\+found|system\s+volume\s+information)$/i;
const SAMPLE_VIDEO_RE =
  /(?:^|[\s._\-\[\(])(sample|trailer|teaser|preview|ncop\d*|nced\d*|pv\d*|cm\d*|menu|creditless|opening|ending|宣传片|预告片?|片花|彩蛋)(?:$|[\s._\-\]\)\.])/i;
const MIN_MOVIE_BYTES = 25 * 1024 * 1024; // 25 MB threshold to ignore tiny ads/trailers/samples

const RELEASE_TECH_TOKEN_RE =
  /\b(?:2160p|1080p|1080i|720p|480p|576p|4k|uhd|fhd|hd|blu-?ray|bdrip|bdremux|remux|web-?dl|webrip|hdtv|dvdrip|hdr10\+?|hdr|dovi|dv|dolby[\s._-]*vision|hevc|avc|x265|x264|h\.?265|h\.?264|10bit|8bit|ddp?[\s._-]*[57]\.?1|dts(?:-hd)?(?:\.?ma)?|truehd|atmos|aac|ac3|flac|mp3|opus|dual[\s._-]*audio|multi|repack|proper|extended|unrated|directors?\.cut|imax|hq|60fps|120fps)\b/gi;
const CN_RELEASE_NOISE_RE =
  /(?:国粤双语|国英双语|中英双字|中文字幕|简繁内封|简繁字幕|简英双字|内封字幕|高码版|臻彩视听|臻彩|杜比视界|杜比全景声|无损原盘|蓝光原盘|蓝光|原盘|全集|未删减版?|导演剪辑版?|加长版|重制版|修复版|国语|粤语|英语|日语|韩语|中字)/g;

const SUBCATEGORY_CONTAINER_RE =
  /^(?:电影|剧集|电视剧|动漫|动画|番剧|纪录片|综艺|演唱会|短剧|儿童|少儿|音乐|体育|4k电影|4k原盘|蓝光原盘|高分电影|华语电影|欧美电影|外语电影|日韩电影|港台电影|动画电影|动漫电影|剧场版|经典电影|院线电影|国产剧|大陆剧|内地剧|华语剧|港台剧|港剧|台剧|欧美剧|美剧|英剧|日韩剧|日剧|韩剧|泰剧|海外剧|国漫|国产动漫|日漫|日本动漫|欧美动漫|番剧连载|完结番剧|新番|国产综艺|日韩综艺|欧美综艺|华语|欧美|日韩|港台|海外|其他|综合|movies?|tv\s*shows?|series|anime|documentar(?:y|ies)|variety|concerts?|4k|1080p|remux)$/i;

function parseChineseNumeral(raw: string): number | null {
  const s = String(raw || '').trim();
  if (/^\d+$/.test(s)) return Number(s);
  const digits: Record<string, number> = {
    零: 0,
    〇: 0,
    一: 1,
    二: 2,
    两: 2,
    三: 3,
    四: 4,
    五: 5,
    六: 6,
    七: 7,
    八: 8,
    九: 9,
  };
  if (s === '十') return 10;
  if (s.startsWith('十') && s.length === 2 && digits[s[1]] !== undefined) return 10 + digits[s[1]];
  if (s.endsWith('十') && s.length === 2 && digits[s[0]] !== undefined) return digits[s[0]] * 10;
  if (s.length === 3 && s[1] === '十' && digits[s[0]] !== undefined && digits[s[2]] !== undefined) {
    return digits[s[0]] * 10 + digits[s[2]];
  }
  if (s.length === 1 && digits[s] !== undefined) return digits[s];
  return null;
}

export function parseFolderTitleMeta(rawName: string): {
  title: string;
  year: string;
  tmdbId?: number;
} {
  let s = String(rawName || '').trim();
  let tmdbId: number | undefined;
  const tmdbM = s.match(/[\[{](?:tmdb(?:id)?|tmdbid)[=:\-\s]*(\d{1,10})[\]}]/i);
  if (tmdbM) {
    tmdbId = Number(tmdbM[1]);
    s = s.replace(tmdbM[0], ' ');
  }
  // Strip video extension
  s = s.replace(VIDEO_EXT_RE, '');

  // Strip leading release/subtitle group tags like [VCB-Studio] / [ANi] / 【极影】 when followed by actual title
  const leadingTagRemoved = s.replace(/^(?:\s*(?:\[[^\]]{1,32}\]|【[^】]{1,32}】))+\s*/, '').trim();
  if (leadingTagRemoved.length >= 2) {
    s = leadingTagRemoved;
  }

  let year = '';
  const yrBracket = s.match(/[\[(（](19\d{2}|20\d{2})[\])）]/);
  if (yrBracket) {
    year = yrBracket[1];
    const idx = s.indexOf(yrBracket[0]);
    const before = s.slice(0, idx).trim();
    const after = s.slice(idx + yrBracket[0].length).trim();
    // If technical release tags follow the year (e.g. "Movie (2023) 2160p BluRay"), keep only prefix
    if (before.length >= 2 && (!after || RELEASE_TECH_TOKEN_RE.test(after) || CN_RELEASE_NOISE_RE.test(after))) {
      s = before;
    } else {
      s = s.replace(yrBracket[0], ' ');
    }
    RELEASE_TECH_TOKEN_RE.lastIndex = 0;
    CN_RELEASE_NOISE_RE.lastIndex = 0;
  } else {
    const tailYr = s.match(/(?:^|[\s._-])(19\d{2}|20\d{2})(?:$|[\s._-])/);
    if (tailYr) {
      year = tailYr[1];
      const idx = s.indexOf(tailYr[0]);
      const before = s.slice(0, idx).trim();
      const after = s.slice(idx + tailYr[0].length).trim();
      if (before.length >= 2 && (RELEASE_TECH_TOKEN_RE.test(after) || CN_RELEASE_NOISE_RE.test(after))) {
        s = before;
      } else if (before.length >= 2 && !after) {
        s = before;
      }
      RELEASE_TECH_TOKEN_RE.lastIndex = 0;
      CN_RELEASE_NOISE_RE.lastIndex = 0;
    }
  }

  // Strip season/episode suffix if extracting title from a filename
  s = s.replace(/[\s._-]*(?:S\d{1,2}E\d{1,4}(?:-?E?\d{1,4})?|EP?\d{1,4}|第\s*\d{1,4}\s*[集话話期])[\s\S]*$/i, '');

  // Strip trailing release group like -FGT / -WiKi / -CHD / -HDSky after tech tokens
  const techHit = s.search(RELEASE_TECH_TOKEN_RE);
  RELEASE_TECH_TOKEN_RE.lastIndex = 0;
  if (techHit >= 2) {
    const candidate = s.slice(0, techHit).trim();
    if (candidate.length >= 2) s = candidate;
  }

  s = s
    .replace(RELEASE_TECH_TOKEN_RE, ' ')
    .replace(CN_RELEASE_NOISE_RE, ' ')
    .replace(/-[A-Za-z0-9]{2,16}$/g, ' ')
    .replace(/[\[\]()（）{}【】]+/g, ' ')
    .replace(/[._]+/g, ' ')
    .replace(/\s*[-–—]\s*$/g, '')
    .replace(/\s+/g, ' ')
    .trim();

  return { title: s || rawName.replace(VIDEO_EXT_RE, '').trim(), year, tmdbId };
}

function parseSeasonNumberFromFolder(folderName: string): number | null {
  const s = String(folderName || '').trim();
  if (!s) return null;
  if (/^(?:specials?|season\s*0*0|s0*0|特别篇|特典|番外|ova|oad|sp)$/i.test(s)) return 0;
  const numM = s.match(/^(?:season\s*|s)(\d{1,2})(?:\b|$)/i);
  if (numM) return Number(numM[1]);
  const cnM = s.match(/^第\s*([0-9零〇一二两三四五六七八九十]{1,3})\s*季$/i);
  if (cnM) return parseChineseNumeral(cnM[1]);
  const inlineCn = s.match(/第\s*([0-9零〇一二两三四五六七八九十]{1,3})\s*季/);
  if (inlineCn) return parseChineseNumeral(inlineCn[1]);
  const inlineS = s.match(/(?:^|[\s._-])(?:season\s*|s)(\d{1,2})(?:$|[\s._-])/i);
  if (inlineS) return Number(inlineS[1]);
  return null;
}

function isSeasonFolderName(name: string): boolean {
  const s = String(name || '').trim();
  if (!s) return false;
  return (
    /^(?:season\s*\d{1,2}|s\d{1,2}|specials?|ova|oad|sp|特典|特别篇|番外)$/i.test(s) ||
    /^第\s*[0-9零〇一二两三四五六七八九十]{1,3}\s*季$/i.test(s)
  );
}

export function parseSeasonEpisodeFromFile(
  fileName: string,
  parentFolderName: string,
  allowPureNumeric = false
): { season: number; episode: number } | null {
  const s = String(fileName || '');
  // Standard S01E05 / S1E12 / S01E01-E02 (takes first episode of multi-ep range)
  let m = s.match(/S(\d{1,2})\s*E(\d{1,4})(?:\s*[-~]\s*E?\d{1,4})?/i);
  if (m) return { season: Number(m[1]), episode: Number(m[2]) };

  const parsedFolderSeason = parseSeasonNumberFromFolder(parentFolderName);
  const folderSeason = parsedFolderSeason ?? 1;

  // Specials: SP01 / OVA01 / OAD01
  m = s.match(/(?:^|[\s._\-\[\(])(?:SP|OVA|OAD)\s*0*(\d{1,3})(?:$|[\s._\-\]\)\.])/i);
  if (m) return { season: 0, episode: Number(m[1]) };

  // E05 / EP05 / 第05集 / 第5话 / 第05期
  m = s.match(/(?:^|[\s._\-\[\(])(?:EP?)\s*0*(\d{1,4})(?:$|[\s._\-\]\)\.vV])/i);
  if (m) {
    const ep = Number(m[1]);
    if (ep > 0 && ep < 2500) return { season: folderSeason, episode: ep };
  }
  m = s.match(/第\s*0*(\d{1,4})\s*(?:集|话|話|期)/i);
  if (m) {
    const ep = Number(m[1]);
    if (ep > 0 && ep < 2500) return { season: folderSeason, episode: ep };
  }

  // Anime bracketed [05] / [05v2] or " - 05 "
  m = s.match(/(?:\[\s*|-\s+)0*(\d{1,3})(?:\s*v\d)?(?:\s*\]|\s*(?:END|完|\.|\[|\s|$))/i);
  if (m) {
    const ep = Number(m[1]);
    if (ep > 0 && ep < 1900) return { season: folderSeason, episode: ep };
  }

  // Pure numeric filename inside a confirmed TV/Season folder (e.g. "01.mkv", "12.mp4")
  if (allowPureNumeric || parsedFolderSeason !== null) {
    const stem = s.replace(VIDEO_EXT_RE, '').trim();
    const numOnly = stem.match(/^0*(\d{1,4})$/);
    if (numOnly) {
      const ep = Number(numOnly[1]);
      if (ep > 0 && ep < 1900) return { season: folderSeason, episode: ep };
    }
  }
  return null;
}

function isGenericCategoryOrSubdirName(name: string, categoryDirs: CategoryDirConfig): boolean {
  const cleaned = String(name || '').trim();
  if (!cleaned) return true;
  if (/[\[{](?:tmdb(?:id)?|tmdbid)[=:\-\s]*\d+[\]}]/i.test(cleaned)) return false;
  if (/[\[(（](19\d{2}|20\d{2})[\])）]/.test(cleaned)) return false;
  const lower = cleaned.toLowerCase();
  const cfgNames = [
    categoryDirs.movie,
    categoryDirs.tv,
    categoryDirs.anime,
    categoryDirs.documentary,
  ]
    .map((x) => String(x || '').trim().toLowerCase())
    .filter(Boolean);
  if (cfgNames.includes(lower)) return true;
  return SUBCATEGORY_CONTAINER_RE.test(cleaned);
}

function inferCategoryAndSubFromPath(params: {
  relParts: string[];
  titleFolderParts: string[];
  categoryDirs: CategoryDirConfig;
  rootName?: string;
  rootCategory?: MediaCategory | '';
  isFlatMultiDistinctFolder?: boolean;
}): {
  category: MediaCategory;
  subCategory: string;
  mediaTypeHint?: MediaType;
  isAnimeMovieSubdir: boolean;
} {
  const { relParts, titleFolderParts, categoryDirs, rootName, rootCategory, isFlatMultiDistinctFolder } = params;
  const first = (relParts[0] || '').trim();
  const joined = [rootName || '', ...relParts.slice(0, 2)].filter(Boolean).join('/');

  let category: MediaCategory = rootCategory || '电影';
  let mediaTypeHint: MediaType | undefined;

  if (!rootCategory) {
    if (first === categoryDirs.anime || /动漫|动画|番剧|日漫|国漫|anime/i.test(joined)) {
      category = '动漫';
      mediaTypeHint = 'tv';
    } else if (first === categoryDirs.documentary || /纪录片|documentary/i.test(joined)) {
      category = '纪录片';
    } else if (first === categoryDirs.movie || /电影|movie|film|剧场版/i.test(joined)) {
      category = '电影';
      mediaTypeHint = 'movie';
    } else if (
      first === categoryDirs.tv ||
      /剧集|电视剧|美剧|日剧|韩剧|国产剧|港剧|台剧|英剧|综艺|短剧|tv|series|variety/i.test(joined)
    ) {
      category = '剧集';
      mediaTypeHint = 'tv';
    } else {
      category = '电影';
    }
  } else {
    mediaTypeHint =
      rootCategory === '电影' ? 'movie' : rootCategory === '剧集' || rootCategory === '动漫' ? 'tv' : undefined;
  }

  const isAnimeMovieSubdir = /剧场版|动画电影|动漫电影|movie/i.test(joined);
  if (category === '动漫' && isAnimeMovieSubdir) {
    mediaTypeHint = 'movie';
  }

  // Derive accurate Emby secondary sub-library name (never an individual movie/show folder name!)
  let subCategory = '';
  if (rootName && rootName.trim()) {
    // Extra root configured directly (e.g. rootName = "美剧" or "4K电影")
    if (titleFolderParts.length >= 2 && isGenericCategoryOrSubdirName(titleFolderParts[0], categoryDirs)) {
      subCategory = titleFolderParts[0];
    } else if (
      titleFolderParts.length === 1 &&
      (isFlatMultiDistinctFolder || isGenericCategoryOrSubdirName(titleFolderParts[0], categoryDirs))
    ) {
      subCategory = titleFolderParts[0];
    } else {
      subCategory = rootName.trim();
    }
  } else if (titleFolderParts.length >= 3) {
    // Standard layout: <category>/<subCategory>/<TitleFolder>/(Season 01)/file
    subCategory = titleFolderParts[1];
  } else if (titleFolderParts.length === 2) {
    // Either <category>/<subCategory>/flat_movie.mkv OR <category>/<TitleFolder>/movie.mkv
    if (isFlatMultiDistinctFolder || isGenericCategoryOrSubdirName(titleFolderParts[1], categoryDirs)) {
      subCategory = titleFolderParts[1];
    } else {
      subCategory = titleFolderParts[0];
    }
  } else if (titleFolderParts.length === 1) {
    subCategory = isGenericCategoryOrSubdirName(titleFolderParts[0], categoryDirs)
      ? titleFolderParts[0]
      : category;
  }

  subCategory = String(subCategory || '').trim() || category;
  return { category, subCategory, mediaTypeHint, isAnimeMovieSubdir };
}

function parseNfoXmlText(xml: string): {
  tmdbId?: number;
  title?: string;
  originalTitle?: string;
  year?: string;
  overview?: string;
  vote?: number;
} {
  const text = String(xml || '').slice(0, 65536);
  if (!text) return {};
  const extractTag = (tag: string): string => {
    const m = text.match(new RegExp(`<${tag}[^>]*>\\s*(?:<!\\[CDATA\\[)?([\\s\\S]*?)(?:\\]\\]>)?\\s*</${tag}>`, 'i'));
    return m ? m[1].replace(/<[^>]+>/g, '').trim() : '';
  };
  let tmdbId: number | undefined;
  const uidM = text.match(/<uniqueid[^>]*type=["']tmdb["'][^>]*>\s*(\d{1,10})\s*<\/uniqueid>/i);
  if (uidM) {
    tmdbId = Number(uidM[1]);
  } else {
    const tmdbTag = extractTag('tmdbid');
    if (/^\d{1,10}$/.test(tmdbTag)) tmdbId = Number(tmdbTag);
  }
  const title = extractTag('title') || undefined;
  const originalTitle = extractTag('originaltitle') || undefined;
  const rawYear = extractTag('year') || extractTag('premiered').slice(0, 4);
  const year = /^(19|20)\d{2}$/.test(rawYear) ? rawYear : undefined;
  const overview = extractTag('plot') || extractTag('outline') || undefined;
  const rawRating = extractTag('rating');
  const vote = rawRating && Number.isFinite(Number(rawRating)) ? Number(rawRating) : undefined;
  return { tmdbId, title, originalTitle, year, overview, vote };
}

async function fetch115NfoTextDefault(cookie: string, pickCode: string): Promise<string | null> {
  try {
    const pro = await resolve115ProDirectUrlReal({
      cookie,
      pickCode,
      userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/124.0.0.0 115Browser/27.0.6.7',
      cacheMin: 15,
    });
    let url = pro.ok && pro.url && isSafeRedirectCdnUrl(pro.url) ? pro.url : '';
    let attachCookie = false;
    if (!url) {
      const dl = await resolve115DirectUrlReal({ cookie, pickCode, cacheMin: 15 });
      if (dl.ok && dl.url && isSafeRedirectCdnUrl(dl.url)) {
        url = dl.url;
        attachCookie = true;
      }
    }
    if (!url) return null;
    const headers: Record<string, string> = {
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/124.0.0.0 115Browser/27.0.6.7',
      Range: 'bytes=0-65535',
    };
    if (attachCookie) headers.Cookie = cookie;
    const resp = await fetch(url, { headers, signal: AbortSignal.timeout(8000) });
    if (!resp.ok && resp.status !== 206) return null;
    return (await resp.text()).slice(0, 65536);
  } catch {
    return null;
  }
}

/**
 * Recursively scans one or more 115 media library roots and builds an Emby-grade,
 * zero-STRM cloud library index with rate-limit retries, BDMV/sample filtering,
 * release-tag cleaning, flat-directory & anime-movie accuracy, Chinese season support,
 * optional on-demand NFO/poster reading, and cross-folder TMDB deduplication.
 */
export async function scan115CloudLibraryReal(params: {
  cookie115: string;
  rootCid: string;
  extraRoots?: CloudScanExtraRoot[];
  categoryDirs: CategoryDirConfig;
  subs: Subscription[];
  rankings: RankingItem[];
  existingTitles?: CloudMediaTitle[];
  skipDirs?: string[];
  readNfo?: boolean;
  maxDepth?: number;
  maxFiles?: number;
  listFilesFn?: (
    cookie: string,
    cid: string,
    limit?: number
  ) => Promise<{ ok: boolean; items: P115FileEntry[]; rateLimited?: boolean; error?: string }>;
  fetchNfoTextFn?: (pickCode: string) => Promise<string | null>;
}): Promise<{
  ok: boolean;
  titles: CloudMediaTitle[];
  totalFiles: number;
  report: CloudScanReport;
  msg: string;
}> {
  const cookie = params.cookie115.trim();
  const rootCid = params.rootCid.trim();
  const listFn = params.listFilesFn || list115AllFilesReal;
  const fetchNfoFn =
    params.fetchNfoTextFn || ((pc: string) => fetch115NfoTextDefault(cookie, pc));

  const emptyReport: CloudScanReport = {
    scannedRoots: 0,
    scannedDirs: 0,
    matchedTitles: 0,
    totalVideos: 0,
    skippedSamples: 0,
    skippedBdmv: 0,
    skippedExcludedDirs: 0,
    retriedDirs: 0,
    failedDirs: [],
    nfoReadCount: 0,
    unmatchedTmdbCount: 0,
    finishedAt: Math.floor(Date.now() / 1000),
  };

  if (!params.listFilesFn && (!cookie || !rootCid)) {
    return {
      ok: false,
      titles: [],
      totalFiles: 0,
      report: emptyReport,
      msg: '请先配置 115 登录凭据与 115 媒体库根目录',
    };
  }

  const maxDepth = Math.max(1, Math.min(10, params.maxDepth || 8));
  const maxFiles = Math.max(200, Math.min(50000, params.maxFiles || 50000));
  const readNfo = Boolean(params.readNfo);

  const skipDirSet = new Set(
    ['_temp', 'cloudsub_temp', ...(params.skipDirs || [])]
      .map((s) => String(s || '').trim().toLowerCase())
      .filter(Boolean)
  );

  // Assemble deduplicated list of scan roots (primary root + user-configured extra roots)
  const scanRoots: Array<{ cid: string; name: string; category?: MediaCategory | '' }> = [];
  const seenRootCids = new Set<string>();
  if (rootCid) {
    seenRootCids.add(rootCid);
    scanRoots.push({ cid: rootCid, name: '', category: '' });
  }
  for (const er of params.extraRoots || []) {
    const cid = String(er.cid || '').trim();
    if (!cid || seenRootCids.has(cid)) continue;
    seenRootCids.add(cid);
    scanRoots.push({
      cid,
      name: String(er.name || er.path || '').trim().replace(/^\/+|\/+$/g, '').split('/').pop() || '',
      category: er.category || '',
    });
  }

  interface ScannedFolder {
    rootName: string;
    rootCategory: MediaCategory | '';
    relParts: string[];
    videos: P115FileEntry[];
    subtitles: P115FileEntry[];
    nfoFiles: P115FileEntry[];
    localPoster?: P115FileEntry;
  }

  const folders: ScannedFolder[] = [];
  let totalVideos = 0;
  let scannedDirs = 0;
  let skippedSamples = 0;
  let skippedBdmv = 0;
  let skippedExcludedDirs = 0;
  let retriedDirs = 0;
  let truncated = false;
  const failedDirs: string[] = [];

  const listDirWithRetry = async (
    cid: string,
    labelPath: string
  ): Promise<{ ok: boolean; items: P115FileEntry[] }> => {
    const delays = [0, 600, 1800];
    for (let attempt = 0; attempt < delays.length; attempt += 1) {
      if (attempt > 0) {
        retriedDirs += 1;
        await new Promise((r) => setTimeout(r, delays[attempt]));
      }
      const res = await listFn(cookie, cid, 5000);
      if (res.ok) return { ok: true, items: res.items };
      if (attempt === delays.length - 1) {
        if (failedDirs.length < 50) {
          failedDirs.push(`${labelPath || cid} (${res.error || '拉取失败'})`);
        }
        return { ok: false, items: [] };
      }
    }
    return { ok: false, items: [] };
  };

  // Extract the single largest .m2ts main feature stream from a BDMV/STREAM folder
  const inspectBdmvMainFeature = async (
    bdmvCid: string,
    labelPath: string
  ): Promise<P115FileEntry | null> => {
    const bdmvList = await listDirWithRetry(bdmvCid, `${labelPath}/BDMV`);
    if (!bdmvList.ok) return null;
    const streamDir = bdmvList.items.find(
      (e) => e.isDir && e.name.trim().toUpperCase() === 'STREAM'
    );
    if (!streamDir) return null;
    const streamList = await listDirWithRetry(streamDir.fid, `${labelPath}/BDMV/STREAM`);
    if (!streamList.ok) return null;
    const m2tsFiles = streamList.items.filter(
      (e) => !e.isDir && e.pickCode && /\.(m2ts|ts)$/i.test(e.name)
    );
    if (m2tsFiles.length === 0) return null;
    m2tsFiles.sort((a, b) => Number(b.size || 0) - Number(a.size || 0));
    if (m2tsFiles.length > 1) {
      skippedBdmv += m2tsFiles.length - 1;
    }
    return m2tsFiles[0];
  };

  const walk = async (
    rootMeta: { cid: string; name: string; category?: MediaCategory | '' },
    cid: string,
    relParts: string[],
    depth: number
  ): Promise<void> => {
    if (depth > maxDepth) {
      truncated = true;
      return;
    }
    if (totalVideos >= maxFiles) {
      truncated = true;
      return;
    }
    scannedDirs += 1;
    const labelPath = [rootMeta.name, ...relParts].filter(Boolean).join('/');
    const listed = await listDirWithRetry(cid, labelPath);
    if (!listed.ok) return;

    const videos: P115FileEntry[] = [];
    const subtitles: P115FileEntry[] = [];
    const nfoFiles: P115FileEntry[] = [];
    let localPoster: P115FileEntry | undefined;
    const subDirs: P115FileEntry[] = [];
    let bdmvDir: P115FileEntry | undefined;

    for (const entry of listed.items) {
      if (entry.isDir) {
        const lowerName = entry.name.trim().toLowerCase();
        if (lowerName === 'bdmv') {
          bdmvDir = entry;
          continue;
        }
        if (
          lowerName.startsWith('_temp') ||
          lowerName.startsWith('.') ||
          skipDirSet.has(lowerName) ||
          AUX_SKIP_DIR_RE.test(lowerName)
        ) {
          skippedExcludedDirs += 1;
          continue;
        }
        subDirs.push(entry);
      } else if (VIDEO_EXT_RE.test(entry.name) && entry.pickCode) {
        videos.push(entry);
      } else if (SUBTITLE_EXT_RE.test(entry.name) && entry.pickCode) {
        subtitles.push(entry);
      } else if (readNfo && NFO_EXT_RE.test(entry.name) && entry.pickCode) {
        nfoFiles.push(entry);
      } else if (readNfo && !localPoster && LOCAL_POSTER_NAME_RE.test(entry.name) && entry.pickCode) {
        localPoster = entry;
      }
    }

    // If this folder is a Blu-ray BDMV disc folder, extract ONLY the primary feature .m2ts
    if (bdmvDir) {
      const mainFeature = await inspectBdmvMainFeature(bdmvDir.fid, labelPath);
      if (mainFeature) {
        const folderLabel = relParts[relParts.length - 1] || rootMeta.name || 'BluRay';
        videos.push({
          ...mainFeature,
          name: `${folderLabel}.BDMV.m2ts`,
        });
      }
    }

    // Filter out obvious sample / trailer / promo videos and tiny (< 25MB) non-episodic movie junk
    const lastSeg = relParts[relParts.length - 1] || '';
    const filteredVideos: P115FileEntry[] = [];
    for (const v of videos) {
      const isSampleName = SAMPLE_VIDEO_RE.test(v.name);
      const sz = Number(v.size || 0);
      const hasEp = parseSeasonEpisodeFromFile(v.name, lastSeg, isSeasonFolderName(lastSeg)) !== null;
      const isTinyJunk = sz > 0 && sz < MIN_MOVIE_BYTES && !hasEp && !isSeasonFolderName(lastSeg);
      if (isSampleName || isTinyJunk) {
        skippedSamples += 1;
        continue;
      }
      filteredVideos.push(v);
    }

    if (filteredVideos.length > 0) {
      totalVideos += filteredVideos.length;
      folders.push({
        rootName: rootMeta.name,
        rootCategory: rootMeta.category || '',
        relParts,
        videos: filteredVideos,
        subtitles,
        nfoFiles,
        localPoster,
      });
    }

    for (const dir of subDirs) {
      if (totalVideos >= maxFiles) {
        truncated = true;
        break;
      }
      await walk(rootMeta, dir.fid, [...relParts, dir.name], depth + 1);
    }
  };

  for (const r of scanRoots) {
    await walk(r, r.cid, [], 0);
  }

  // Lookup maps from existing subscriptions, rankings, and previously indexed titles
  const subByTmdb = new Map<number, Subscription>();
  const subByNorm = new Map<string, Subscription>();
  for (const s of params.subs) {
    if (s.tmdb_id > 0) subByTmdb.set(s.tmdb_id, s);
    const n1 = normalizeCompareTitle(s.official || s.title);
    if (n1) subByNorm.set(n1, s);
    const n2 = normalizeCompareTitle(s.title);
    if (n2) subByNorm.set(n2, s);
  }
  const rankByNorm = new Map<string, RankingItem>();
  for (const r of params.rankings) {
    const n = normalizeCompareTitle(r.title);
    if (n && !rankByNorm.has(n)) rankByNorm.set(n, r);
  }
  const prevByKey = new Map<string, CloudMediaTitle>();
  const prevByFolderPath = new Map<string, CloudMediaTitle>();
  const prevByPickCode = new Map<string, CloudMediaTitle>();
  for (const t of params.existingTitles || []) {
    prevByKey.set(t.id, t);
    if (t.folderPath) prevByFolderPath.set(t.folderPath, t);
    for (const ep of t.episodes || []) {
      prevByPickCode.set(ep.pickCode, t);
    }
  }

  const titleMap = new Map<string, CloudMediaTitle>();
  const now = Math.floor(Date.now() / 1000);
  let nfoReadCount = 0;
  const MAX_NFO_READS_PER_SCAN = 250;

  const tryReadFolderNfo = async (
    nfoFiles: P115FileEntry[],
    preferredNames: string[]
  ): Promise<ReturnType<typeof parseNfoXmlText> | null> => {
    if (!readNfo || nfoFiles.length === 0 || nfoReadCount >= MAX_NFO_READS_PER_SCAN) return null;
    const prefLower = preferredNames.map((n) => n.toLowerCase());
    const chosen =
      nfoFiles.find((f) => prefLower.includes(f.name.toLowerCase())) || nfoFiles[0];
    if (!chosen?.pickCode) return null;
    nfoReadCount += 1;
    const xml = await fetchNfoFn(chosen.pickCode);
    return xml ? parseNfoXmlText(xml) : null;
  };

  for (const folder of folders) {
    const { rootName, rootCategory, relParts, videos, subtitles, nfoFiles, localPoster } = folder;
    const lastSeg = relParts[relParts.length - 1] || '';
    const hasSeasonDir = isSeasonFolderName(lastSeg);
    const titleFolderParts = hasSeasonDir ? relParts.slice(0, -1) : relParts;
    const titleFolderName = titleFolderParts[titleFolderParts.length - 1] || '';

    const preliminaryCat = inferCategoryAndSubFromPath({
      relParts,
      titleFolderParts,
      categoryDirs: params.categoryDirs,
      rootName,
      rootCategory,
    });

    const allowPureNum =
      hasSeasonDir ||
      (preliminaryCat.mediaTypeHint === 'tv' && !preliminaryCat.isAnimeMovieSubdir && videos.length > 1);
    const parsedEps = videos.map((v) => ({
      v,
      ep: parseSeasonEpisodeFromFile(v.name, lastSeg, allowPureNum),
    }));
    const hasEpisodicNaming = parsedEps.some((x) => x.ep !== null);

    // Accurate Movie vs TV Series classification:
    // - Anime movies (single file without episode/season markers, or inside 剧场版/动画电影) stay Movie!
    // - Folders with Season subdir, or episodic naming, or multi-video TV folders become Series.
    const isSeries =
      hasSeasonDir ||
      hasEpisodicNaming ||
      (preliminaryCat.mediaTypeHint === 'tv' &&
        !preliminaryCat.isAnimeMovieSubdir &&
        (preliminaryCat.category !== '动漫' || videos.length > 1));

    const matchSubtitles = (videoName: string): CloudMediaSubtitle[] =>
      matchStandaloneVideoSubtitles(videoName, subtitles, videos.length === 1);

    const fullPathPrefix = [rootName, ...relParts].filter(Boolean);

    if (!isSeries) {
      const qualityRank = (q: string) =>
        q === '4K' ? 4 : q === '1080P' ? 3 : q === '720P' ? 2 : 1;

      // Determine whether this folder is a single-movie dedicated folder or a flat container holding distinct movies
      const folderMeta = parseFolderTitleMeta(titleFolderName);
      const isGenericFolder = isGenericCategoryOrSubdirName(titleFolderName, params.categoryDirs);
      const videoMetas = videos.map((v) => ({ v, meta: parseFolderTitleMeta(v.name) }));
      const distinctMovieNorms = new Set(
        videoMetas.map((x) => normalizeCompareTitle(x.meta.title)).filter(Boolean)
      );
      const isFlatMultiDistinct =
        isGenericFolder ||
        (videos.length > 1 &&
          !folderMeta.tmdbId &&
          !folderMeta.year &&
          distinctMovieNorms.size > 1);

      const catInfo = inferCategoryAndSubFromPath({
        relParts,
        titleFolderParts,
        categoryDirs: params.categoryDirs,
        rootName,
        rootCategory,
        isFlatMultiDistinctFolder: isFlatMultiDistinct,
      });

      const shouldMergeAllInFolder =
        !isFlatMultiDistinct &&
        videos.length > 1 &&
        videos.length <= 8 &&
        Boolean(titleFolderName) &&
        titleFolderParts.length >= 1;

      if (shouldMergeAllInFolder) {
        const sortedVersions = [...videos].sort(
          (a, b) =>
            qualityRank(detectQualityFromName(b.name)) - qualityRank(detectQualityFromName(a.name)) ||
            Number(b.size || 0) - Number(a.size || 0)
        );
        const primary = sortedVersions[0];
        const folderPathStr = fullPathPrefix.join('/');
        const id = `cs_cloud_movie_${stableIdHash(folderPathStr)}`;
        const prev = prevByKey.get(id) || prevByFolderPath.get(folderPathStr) || prevByPickCode.get(primary.pickCode);
        const nfoMeta =
          !folderMeta.tmdbId && !prev?.tmdbId
            ? await tryReadFolderNfo(nfoFiles, ['movie.nfo', `${primary.name.replace(VIDEO_EXT_RE, '')}.nfo`])
            : null;
        const effectiveTitle = nfoMeta?.title || folderMeta.title;
        const effectiveTmdb = folderMeta.tmdbId || nfoMeta?.tmdbId;
        const norm = normalizeCompareTitle(effectiveTitle);
        const subMatch = (effectiveTmdb ? subByTmdb.get(effectiveTmdb) : undefined) || subByNorm.get(norm);
        const rankMatch = rankByNorm.get(norm);

        const versions: CloudMediaVersion[] = sortedVersions.map((v) => ({
          pickCode: v.pickCode,
          fid: v.fid,
          fileName: v.name,
          relPath: [...fullPathPrefix, v.name].join('/'),
          sizeBytes: Number(v.size || 0),
          quality: detectQualityFromName(v.name),
          subtitles: matchSubtitles(v.name),
        }));

        const ep: CloudMediaEpisode = {
          id: `cs_cloud_ep_${primary.pickCode}`,
          pickCode: primary.pickCode,
          fid: primary.fid,
          fileName: primary.name,
          relPath: [...fullPathPrefix, primary.name].join('/'),
          sizeBytes: Number(primary.size || 0),
          seasonNumber: 1,
          episodeNumber: 1,
          title: subMatch?.official || subMatch?.title || effectiveTitle,
          quality: detectQualityFromName(primary.name),
          subtitles: matchSubtitles(primary.name),
          versions,
          addedAt: primary.updatedAt || now,
        };

        titleMap.set(id, {
          id,
          mediaType: 'movie',
          category: catInfo.category === '剧集' ? '电影' : catInfo.category,
          subCategory: catInfo.subCategory,
          title: subMatch?.official || subMatch?.title || effectiveTitle,
          year: folderMeta.year || nfoMeta?.year || subMatch?.year || rankMatch?.year || prev?.year || '',
          tmdbId: effectiveTmdb || subMatch?.tmdb_id || rankMatch?.tmdb_id || prev?.tmdbId,
          poster: subMatch?.poster || rankMatch?.poster || prev?.poster || '',
          localPosterPickCode: localPoster?.pickCode || prev?.localPosterPickCode,
          backdrop: prev?.backdrop || '',
          overview: nfoMeta?.overview || subMatch?.overview || rankMatch?.overview || prev?.overview || '',
          genres:
            (subMatch?.genres && subMatch.genres.length > 0 ? subMatch.genres : undefined) ||
            (rankMatch?.genres && rankMatch.genres.length > 0 ? rankMatch.genres : undefined) ||
            prev?.genres ||
            [catInfo.category],
          vote: nfoMeta?.vote || rankMatch?.vote || prev?.vote || 0,
          actors: prev?.actors || rankMatch?.cast,
          people: prev?.people,
          aliases:
            prev?.aliases ||
            (nfoMeta?.originalTitle && nfoMeta.originalTitle !== effectiveTitle
              ? [nfoMeta.originalTitle]
              : subMatch?.alias
                ? subMatch.alias.split(/[,，/|]+/).map((x) => x.trim()).filter(Boolean)
                : undefined),
          enrichedAt: prev?.enrichedAt,
          folderPath: folderPathStr,
          episodes: [ep],
          addedAt: primary.updatedAt || prev?.addedAt || now,
          updatedAt: now,
        });
      } else {
        // Group flat files with identical cleaned movie title + year into multi-version; distinct movies stay separate
        const flatGroups = new Map<string, Array<{ v: P115FileEntry; meta: ReturnType<typeof parseFolderTitleMeta> }>>();
        for (const item of videoMetas) {
          const useFolderMeta =
            videos.length === 1 && !isGenericFolder && Boolean(titleFolderName);
          const effectiveMeta = useFolderMeta ? folderMeta : item.meta;
          const gKey =
            videos.length === 1
              ? item.v.pickCode
              : `${normalizeCompareTitle(effectiveMeta.title) || item.v.pickCode}::${effectiveMeta.year || ''}`;
          const arr = flatGroups.get(gKey) || [];
          arr.push({ v: item.v, meta: effectiveMeta });
          flatGroups.set(gKey, arr);
        }

        for (const group of flatGroups.values()) {
          group.sort(
            (a, b) =>
              qualityRank(detectQualityFromName(b.v.name)) - qualityRank(detectQualityFromName(a.v.name)) ||
              Number(b.v.size || 0) - Number(a.v.size || 0)
          );
          const primary = group[0];
          const folderPathStr = fullPathPrefix.join('/');
          const id = `cs_cloud_movie_${stableIdHash(`${folderPathStr}/${primary.v.pickCode}`)}`;
          const prev = prevByKey.get(id) || prevByPickCode.get(primary.v.pickCode);
          const nfoMeta =
            !primary.meta.tmdbId && !prev?.tmdbId
              ? await tryReadFolderNfo(
                  nfoFiles,
                  videos.length === 1
                    ? ['movie.nfo', `${primary.v.name.replace(VIDEO_EXT_RE, '')}.nfo`]
                    : [`${primary.v.name.replace(VIDEO_EXT_RE, '')}.nfo`]
                )
              : null;
          const effectiveTitle = nfoMeta?.title || primary.meta.title;
          const effectiveTmdb = primary.meta.tmdbId || nfoMeta?.tmdbId;
          const norm = normalizeCompareTitle(effectiveTitle);
          const subMatch = (effectiveTmdb ? subByTmdb.get(effectiveTmdb) : undefined) || subByNorm.get(norm);
          const rankMatch = rankByNorm.get(norm);

          const versions: CloudMediaVersion[] | undefined =
            group.length > 1
              ? group.map((g) => ({
                  pickCode: g.v.pickCode,
                  fid: g.v.fid,
                  fileName: g.v.name,
                  relPath: [...fullPathPrefix, g.v.name].join('/'),
                  sizeBytes: Number(g.v.size || 0),
                  quality: detectQualityFromName(g.v.name),
                  subtitles: matchSubtitles(g.v.name),
                }))
              : undefined;

          const ep: CloudMediaEpisode = {
            id: `cs_cloud_ep_${primary.v.pickCode}`,
            pickCode: primary.v.pickCode,
            fid: primary.v.fid,
            fileName: primary.v.name,
            relPath: [...fullPathPrefix, primary.v.name].join('/'),
            sizeBytes: Number(primary.v.size || 0),
            seasonNumber: 1,
            episodeNumber: 1,
            title: subMatch?.official || subMatch?.title || effectiveTitle,
            quality: detectQualityFromName(primary.v.name),
            subtitles: matchSubtitles(primary.v.name),
            versions,
            addedAt: primary.v.updatedAt || now,
          };

          titleMap.set(id, {
            id,
            mediaType: 'movie',
            category: catInfo.category === '剧集' ? '电影' : catInfo.category,
            subCategory: catInfo.subCategory,
            title: subMatch?.official || subMatch?.title || effectiveTitle,
            year: primary.meta.year || nfoMeta?.year || subMatch?.year || rankMatch?.year || prev?.year || '',
            tmdbId: effectiveTmdb || subMatch?.tmdb_id || rankMatch?.tmdb_id || prev?.tmdbId,
            poster: subMatch?.poster || rankMatch?.poster || prev?.poster || '',
            localPosterPickCode:
              (videos.length === 1 ? localPoster?.pickCode : undefined) || prev?.localPosterPickCode,
            backdrop: prev?.backdrop || '',
            overview: nfoMeta?.overview || subMatch?.overview || rankMatch?.overview || prev?.overview || '',
            genres:
              (subMatch?.genres && subMatch.genres.length > 0 ? subMatch.genres : undefined) ||
              (rankMatch?.genres && rankMatch.genres.length > 0 ? rankMatch.genres : undefined) ||
              prev?.genres ||
              [catInfo.category],
            vote: nfoMeta?.vote || rankMatch?.vote || prev?.vote || 0,
            actors: prev?.actors || rankMatch?.cast,
            people: prev?.people,
            aliases:
              prev?.aliases ||
              (nfoMeta?.originalTitle && nfoMeta.originalTitle !== effectiveTitle
                ? [nfoMeta.originalTitle]
                : subMatch?.alias
                  ? subMatch.alias.split(/[,，/|]+/).map((x) => x.trim()).filter(Boolean)
                  : undefined),
            enrichedAt: prev?.enrichedAt,
            folderPath: folderPathStr,
            episodes: [ep],
            addedAt: primary.v.updatedAt || prev?.addedAt || now,
            updatedAt: now,
          });
        }
      }
    } else {
      // Series / Anime: group all seasons under the show's folder path
      const catInfo = inferCategoryAndSubFromPath({
        relParts,
        titleFolderParts,
        categoryDirs: params.categoryDirs,
        rootName,
        rootCategory,
      });
      const showFolderPartsFull = [rootName, ...titleFolderParts].filter(Boolean);
      const showFolderKey = showFolderPartsFull.join('/') || titleFolderName || videos[0].name;
      const meta = parseFolderTitleMeta(titleFolderName || videos[0].name);
      const id = `cs_cloud_tv_${stableIdHash(showFolderKey)}`;
      const prev = prevByKey.get(id) || prevByFolderPath.get(showFolderKey);

      let existing = titleMap.get(id);
      if (!existing) {
        const nfoMeta =
          !meta.tmdbId && !prev?.tmdbId
            ? await tryReadFolderNfo(nfoFiles, ['tvshow.nfo'])
            : null;
        const effectiveTitle = nfoMeta?.title || meta.title;
        const effectiveTmdb = meta.tmdbId || nfoMeta?.tmdbId;
        const norm = normalizeCompareTitle(effectiveTitle);
        const subMatch = (effectiveTmdb ? subByTmdb.get(effectiveTmdb) : undefined) || subByNorm.get(norm);
        const rankMatch = rankByNorm.get(norm);

        existing = {
          id,
          mediaType: 'tv',
          category: catInfo.category === '电影' ? '剧集' : catInfo.category,
          subCategory: catInfo.subCategory,
          title: subMatch?.official || subMatch?.title || effectiveTitle,
          year: meta.year || nfoMeta?.year || subMatch?.year || rankMatch?.year || prev?.year || '',
          tmdbId: effectiveTmdb || subMatch?.tmdb_id || rankMatch?.tmdb_id || prev?.tmdbId,
          poster: subMatch?.poster || rankMatch?.poster || prev?.poster || '',
          localPosterPickCode: localPoster?.pickCode || prev?.localPosterPickCode,
          backdrop: prev?.backdrop || '',
          overview: nfoMeta?.overview || subMatch?.overview || rankMatch?.overview || prev?.overview || '',
          genres:
            (subMatch?.genres && subMatch.genres.length > 0 ? subMatch.genres : undefined) ||
            (rankMatch?.genres && rankMatch.genres.length > 0 ? rankMatch.genres : undefined) ||
            prev?.genres ||
            [catInfo.category],
          vote: nfoMeta?.vote || rankMatch?.vote || prev?.vote || 0,
          actors: prev?.actors || rankMatch?.cast,
          people: prev?.people,
          aliases:
            prev?.aliases ||
            (nfoMeta?.originalTitle && nfoMeta.originalTitle !== effectiveTitle
              ? [nfoMeta.originalTitle]
              : subMatch?.alias
                ? subMatch.alias.split(/[,，/|]+/).map((x) => x.trim()).filter(Boolean)
                : undefined),
          enrichedAt: prev?.enrichedAt,
          folderPath: showFolderKey,
          episodes: [],
          addedAt: prev?.addedAt || now,
          updatedAt: now,
        };
        titleMap.set(id, existing);
      }

      const tvQualityRank = (q: string) =>
        q === '4K' ? 4 : q === '1080P' ? 3 : q === '720P' ? 2 : 1;
      const prevEpByPick = new Map<string, CloudMediaEpisode>();
      for (const pe of prev?.episodes || []) {
        prevEpByPick.set(pe.pickCode, pe);
      }

      const sorted = [...parsedEps].sort((a, b) => a.v.name.localeCompare(b.v.name, 'zh-CN', { numeric: true }));
      const defaultSeason = parseSeasonNumberFromFolder(lastSeg) ?? 1;
      let fallbackEpNum = existing.episodes.filter((x) => x.seasonNumber === defaultSeason).length + 1;
      for (const { v, ep } of sorted) {
        const sNum = ep ? ep.season : defaultSeason;
        const eNum = ep ? ep.episode : fallbackEpNum++;
        const alreadySamePick = existing.episodes.some(
          (x) => x.pickCode === v.pickCode || Boolean(x.versions?.some((ver) => ver.pickCode === v.pickCode))
        );
        if (alreadySamePick) continue;

        const vQuality = detectQualityFromName(v.name);
        const vSize = Number(v.size || 0);
        const vSubs = matchSubtitles(v.name);
        const prevMeta = prevEpByPick.get(v.pickCode);
        const newVer: CloudMediaVersion = {
          pickCode: v.pickCode,
          fid: v.fid,
          fileName: v.name,
          relPath: [...fullPathPrefix, v.name].join('/'),
          sizeBytes: vSize,
          quality: vQuality,
          durationSec: prevMeta?.durationSec,
          width: prevMeta?.width,
          height: prevMeta?.height,
          subtitles: vSubs,
        };

        const sameSlotIdx = existing.episodes.findIndex(
          (x) => x.seasonNumber === sNum && x.episodeNumber === eNum
        );
        if (sameSlotIdx >= 0) {
          const slot = existing.episodes[sameSlotIdx];
          const verMap = new Map<string, CloudMediaVersion>();
          const prevVers: CloudMediaVersion[] =
            slot.versions && slot.versions.length > 0
              ? slot.versions
              : [
                  {
                    pickCode: slot.pickCode,
                    fid: slot.fid,
                    fileName: slot.fileName,
                    relPath: slot.relPath,
                    sizeBytes: slot.sizeBytes,
                    quality: slot.quality,
                    durationSec: slot.durationSec,
                    width: slot.width,
                    height: slot.height,
                    subtitles: slot.subtitles,
                  },
                ];
          for (const pv of prevVers) verMap.set(pv.pickCode, pv);
          verMap.set(newVer.pickCode, newVer);
          const mergedVers = Array.from(verMap.values()).sort(
            (a, b) =>
              tvQualityRank(b.quality) - tvQualityRank(a.quality) ||
              Number(b.sizeBytes || 0) - Number(a.sizeBytes || 0)
          );
          const best = mergedVers[0];
          const mergedSubsMap = new Map<string, CloudMediaSubtitle>();
          for (const s of [...slot.subtitles, ...vSubs]) mergedSubsMap.set(s.pickCode, s);
          existing.episodes[sameSlotIdx] = {
            ...slot,
            pickCode: best.pickCode,
            fid: best.fid,
            fileName: best.fileName,
            relPath: best.relPath,
            sizeBytes: best.sizeBytes,
            quality: best.quality,
            durationSec: best.durationSec || slot.durationSec,
            width: best.width || slot.width,
            height: best.height || slot.height,
            subtitles: Array.from(mergedSubsMap.values()),
            versions: mergedVers.length > 1 ? mergedVers : undefined,
            addedAt: Math.max(slot.addedAt || 0, v.updatedAt || now),
          };
        } else {
          existing.episodes.push({
            id: `cs_cloud_ep_${v.pickCode}`,
            pickCode: v.pickCode,
            fid: v.fid,
            fileName: v.name,
            relPath: [...fullPathPrefix, v.name].join('/'),
            sizeBytes: vSize,
            seasonNumber: sNum,
            episodeNumber: eNum,
            title: prevMeta?.title || `第 ${eNum} 集`,
            overview: prevMeta?.overview,
            stillPath: prevMeta?.stillPath,
            airDate: prevMeta?.airDate,
            quality: vQuality,
            durationSec: prevMeta?.durationSec,
            width: prevMeta?.width,
            height: prevMeta?.height,
            subtitles: vSubs,
            addedAt: v.updatedAt || now,
          });
        }
        if (v.updatedAt && v.updatedAt > existing.addedAt) existing.addedAt = v.updatedAt;
      }
      existing.episodes.sort((a, b) =>
        a.seasonNumber !== b.seasonNumber ? a.seasonNumber - b.seasonNumber : a.episodeNumber - b.episodeNumber
      );
    }
  }

  // Cross-folder TMDB deduplication & multi-version merging (e.g. 4K and 1080P stored in different directories)
  const dedupedByTmdb = new Map<string, CloudMediaTitle>();
  const finalTitles: CloudMediaTitle[] = [];
  const qRankAll = (q: string) => (q === '4K' ? 4 : q === '1080P' ? 3 : q === '720P' ? 2 : 1);

  for (const item of titleMap.values()) {
    if (!item.tmdbId || item.tmdbId <= 0 || isSyntheticExternalId(item.tmdbId)) {
      finalTitles.push(item);
      continue;
    }
    const key = `${item.mediaType}:${item.tmdbId}`;
    const host = dedupedByTmdb.get(key);
    if (!host) {
      dedupedByTmdb.set(key, item);
      finalTitles.push(item);
      continue;
    }
    // Merge episodes / versions into host
    if (item.mediaType === 'movie' && host.episodes[0] && item.episodes[0]) {
      const verMap = new Map<string, CloudMediaVersion>();
      const pushEpVers = (ep: CloudMediaEpisode) => {
        const list =
          ep.versions && ep.versions.length > 0
            ? ep.versions
            : [
                {
                  pickCode: ep.pickCode,
                  fid: ep.fid,
                  fileName: ep.fileName,
                  relPath: ep.relPath,
                  sizeBytes: ep.sizeBytes,
                  quality: ep.quality,
                  durationSec: ep.durationSec,
                  width: ep.width,
                  height: ep.height,
                  subtitles: ep.subtitles,
                },
              ];
        for (const v of list) verMap.set(v.pickCode, v);
      };
      pushEpVers(host.episodes[0]);
      pushEpVers(item.episodes[0]);
      const mergedVers = Array.from(verMap.values()).sort(
        (a, b) => qRankAll(b.quality) - qRankAll(a.quality) || Number(b.sizeBytes || 0) - Number(a.sizeBytes || 0)
      );
      const best = mergedVers[0];
      host.episodes[0] = {
        ...host.episodes[0],
        pickCode: best.pickCode,
        fid: best.fid,
        fileName: best.fileName,
        relPath: best.relPath,
        sizeBytes: best.sizeBytes,
        quality: best.quality,
        versions: mergedVers.length > 1 ? mergedVers : undefined,
      };
    } else if (item.mediaType === 'tv') {
      for (const ep of item.episodes) {
        const idx = host.episodes.findIndex(
          (x) => x.seasonNumber === ep.seasonNumber && x.episodeNumber === ep.episodeNumber
        );
        if (idx < 0) {
          host.episodes.push(ep);
        } else {
          const slot = host.episodes[idx];
          const verMap = new Map<string, CloudMediaVersion>();
          const pushVers = (e: CloudMediaEpisode) => {
            const list =
              e.versions && e.versions.length > 0
                ? e.versions
                : [
                    {
                      pickCode: e.pickCode,
                      fid: e.fid,
                      fileName: e.fileName,
                      relPath: e.relPath,
                      sizeBytes: e.sizeBytes,
                      quality: e.quality,
                      subtitles: e.subtitles,
                    },
                  ];
            for (const v of list) verMap.set(v.pickCode, v);
          };
          pushVers(slot);
          pushVers(ep);
          const mergedVers = Array.from(verMap.values()).sort(
            (a, b) => qRankAll(b.quality) - qRankAll(a.quality) || Number(b.sizeBytes || 0) - Number(a.sizeBytes || 0)
          );
          const best = mergedVers[0];
          host.episodes[idx] = {
            ...slot,
            pickCode: best.pickCode,
            fid: best.fid,
            fileName: best.fileName,
            relPath: best.relPath,
            sizeBytes: best.sizeBytes,
            quality: best.quality,
            versions: mergedVers.length > 1 ? mergedVers : undefined,
          };
        }
      }
      host.episodes.sort((a, b) =>
        a.seasonNumber !== b.seasonNumber ? a.seasonNumber - b.seasonNumber : a.episodeNumber - b.episodeNumber
      );
    }
    if (!host.poster && item.poster) host.poster = item.poster;
    if (!host.localPosterPickCode && item.localPosterPickCode) host.localPosterPickCode = item.localPosterPickCode;
    if (!host.overview && item.overview) host.overview = item.overview;
    if (item.addedAt > host.addedAt) host.addedAt = item.addedAt;
  }

  const titles = finalTitles.sort((a, b) => b.addedAt - a.addedAt);
  const unmatchedTmdbCount = titles.filter((t) => !t.tmdbId || isSyntheticExternalId(t.tmdbId)).length;
  const report: CloudScanReport = {
    scannedRoots: scanRoots.length,
    scannedDirs,
    matchedTitles: titles.length,
    totalVideos,
    skippedSamples,
    skippedBdmv,
    skippedExcludedDirs,
    retriedDirs,
    failedDirs,
    nfoReadCount,
    unmatchedTmdbCount,
    truncated,
    finishedAt: now,
  };

  const warnParts: string[] = [];
  if (skippedSamples > 0) warnParts.push(`过滤样片 ${skippedSamples} 个`);
  if (skippedBdmv > 0) warnParts.push(`合并 BDMV 原盘流 ${skippedBdmv} 个`);
  if (nfoReadCount > 0) warnParts.push(`读取 NFO ${nfoReadCount} 个`);
  if (failedDirs.length > 0) warnParts.push(`失败目录 ${failedDirs.length} 个`);
  const extraSummary = warnParts.length > 0 ? `（${warnParts.join('，')}）` : '';

  return {
    ok: true,
    titles,
    totalFiles: totalVideos,
    report,
    msg: `已扫描 ${scanRoots.length} 个根目录（${scannedDirs} 个文件夹）：收录 ${titles.length} 部影视、${totalVideos} 个视频${extraSummary}`,
  };
}

/**
 * Incrementally inserts or updates a newly archived 115 item right into the Standalone
 * Emby Cloud Library index so third-party players see it immediately without rescanning.
 */
export function upsertCloudLibraryEntry(
  titles: CloudMediaTitle[],
  params: {
    mediaType: MediaType;
    category: MediaCategory;
    subCategory: string;
    title: string;
    year: string;
    tmdbId?: number;
    poster?: string;
    overview?: string;
    genres?: string[];
    folderPath: string;
    files: Array<{
      pickCode: string;
      fid?: string;
      fileName: string;
      relPath?: string;
      sizeBytes?: number;
      seasonNumber?: number;
      episodeNumber?: number;
    }>;
  }
): CloudMediaTitle[] {
  const validFiles = params.files.filter((f) => f.pickCode && VIDEO_EXT_RE.test(f.fileName));
  if (validFiles.length === 0) return titles;

  const now = Math.floor(Date.now() / 1000);
  const next = [...titles];
  const normTarget = normalizeCompareTitle(params.title);

  if (params.mediaType === 'movie') {
    const f = validFiles[0];
    const existingIdx = next.findIndex(
      (t) =>
        t.mediaType === 'movie' &&
        ((params.tmdbId && t.tmdbId === params.tmdbId) ||
          normalizeCompareTitle(t.title) === normTarget ||
          t.episodes.some(
            (e) =>
              e.pickCode === f.pickCode ||
              Boolean(e.versions?.some((v) => v.pickCode === f.pickCode))
          ))
    );
    const existingTitle = existingIdx >= 0 ? next[existingIdx] : undefined;
    const existingPrimary = existingTitle?.episodes[0];

    const versionMap = new Map<
      string,
      { pickCode: string; fid: string; fileName: string; relPath: string; sizeBytes: number; quality: string }
    >();
    if (existingPrimary) {
      const prevVers =
        existingPrimary.versions && existingPrimary.versions.length > 0
          ? existingPrimary.versions
          : [
              {
                pickCode: existingPrimary.pickCode,
                fid: existingPrimary.fid,
                fileName: existingPrimary.fileName,
                relPath: existingPrimary.relPath,
                sizeBytes: existingPrimary.sizeBytes,
                quality: existingPrimary.quality,
              },
            ];
      for (const pv of prevVers) {
        if (pv.pickCode) versionMap.set(pv.pickCode, pv);
      }
    }
    for (const vf of validFiles) {
      versionMap.set(vf.pickCode, {
        pickCode: vf.pickCode,
        fid: vf.fid || '',
        fileName: vf.fileName,
        relPath: vf.relPath || `${params.folderPath}/${vf.fileName}`,
        sizeBytes: Number(vf.sizeBytes || 0),
        quality: detectQualityFromName(vf.fileName),
      });
    }

    const mergedVersions = Array.from(versionMap.values()).sort(
      (a, b) => (b.sizeBytes || 0) - (a.sizeBytes || 0)
    );
    const best = mergedVersions[0] || {
      pickCode: f.pickCode,
      fid: f.fid || '',
      fileName: f.fileName,
      relPath: f.relPath || `${params.folderPath}/${f.fileName}`,
      sizeBytes: Number(f.sizeBytes || 0),
      quality: detectQualityFromName(f.fileName),
    };

    const ep: CloudMediaEpisode = {
      id: existingPrimary?.id || `cs_cloud_ep_${best.pickCode}`,
      pickCode: best.pickCode,
      fid: best.fid,
      fileName: best.fileName,
      relPath: best.relPath,
      sizeBytes: best.sizeBytes,
      seasonNumber: 1,
      episodeNumber: 1,
      title: params.title,
      quality: best.quality,
      subtitles: existingPrimary?.subtitles || [],
      versions: mergedVersions.length > 1 ? mergedVersions : undefined,
      addedAt: existingPrimary?.addedAt || now,
    };
    const record: CloudMediaTitle = {
      id:
        existingTitle
          ? existingTitle.id
          : `cs_cloud_movie_${stableIdHash(`${params.folderPath}/${best.pickCode}`)}`,
      mediaType: 'movie',
      category: params.category,
      subCategory: params.subCategory,
      title: params.title,
      year: params.year || existingTitle?.year || '',
      tmdbId: params.tmdbId || existingTitle?.tmdbId,
      poster: params.poster || existingTitle?.poster || '',
      backdrop: existingTitle?.backdrop,
      overview: params.overview || existingTitle?.overview || '',
      genres:
        params.genres && params.genres.length > 0
          ? params.genres
          : existingTitle?.genres && existingTitle.genres.length > 0
            ? existingTitle.genres
            : [params.category],
      vote: existingTitle?.vote || 0,
      aliases: existingTitle?.aliases,
      actors: existingTitle?.actors,
      folderPath: params.folderPath || existingTitle?.folderPath || '',
      episodes: [ep],
      addedAt: existingTitle?.addedAt || now,
      updatedAt: now,
    };
    if (existingIdx >= 0) next[existingIdx] = record;
    else next.unshift(record);
    return next;
  }

  // TV / Anime
  const existingIdx = next.findIndex(
    (t) =>
      t.mediaType === 'tv' &&
      ((params.tmdbId && t.tmdbId === params.tmdbId) || normalizeCompareTitle(t.title) === normTarget)
  );
  const target: CloudMediaTitle =
    existingIdx >= 0
      ? { ...next[existingIdx], episodes: [...next[existingIdx].episodes] }
      : {
          id: `cs_cloud_tv_${stableIdHash(params.folderPath || params.title)}`,
          mediaType: 'tv',
          category: params.category,
          subCategory: params.subCategory,
          title: params.title,
          year: params.year,
          tmdbId: params.tmdbId,
          poster: params.poster || '',
          overview: params.overview || '',
          genres: params.genres && params.genres.length > 0 ? params.genres : [params.category],
          vote: 0,
          folderPath: params.folderPath,
          episodes: [],
          addedAt: now,
          updatedAt: now,
        };

  if (params.poster && !target.poster) target.poster = params.poster;
  if (params.overview && !target.overview) target.overview = params.overview;
  if (params.tmdbId && !target.tmdbId) target.tmdbId = params.tmdbId;

  const tvUpsertQualityRank = (q: string) =>
    q === '4K' ? 4 : q === '1080P' ? 3 : q === '720P' ? 2 : 1;

  for (const f of validFiles) {
    const parsed = parseSeasonEpisodeFromFile(f.fileName, params.folderPath);
    const sNum = f.seasonNumber ?? parsed?.season ?? 1;
    const eNum = f.episodeNumber ?? parsed?.episode ?? target.episodes.length + 1;
    const fQuality = detectQualityFromName(f.fileName);
    const fVer: CloudMediaVersion = {
      pickCode: f.pickCode,
      fid: f.fid || '',
      fileName: f.fileName,
      relPath: f.relPath || `${params.folderPath}/${f.fileName}`,
      sizeBytes: Number(f.sizeBytes || 0),
      quality: fQuality,
    };

    const dupIdx = target.episodes.findIndex(
      (e) =>
        e.pickCode === f.pickCode ||
        Boolean(e.versions?.some((v) => v.pickCode === f.pickCode)) ||
        (e.seasonNumber === sNum && e.episodeNumber === eNum)
    );
    if (dupIdx >= 0) {
      const slot = target.episodes[dupIdx];
      const verMap = new Map<string, CloudMediaVersion>();
      const prevVers: CloudMediaVersion[] =
        slot.versions && slot.versions.length > 0
          ? slot.versions
          : [
              {
                pickCode: slot.pickCode,
                fid: slot.fid,
                fileName: slot.fileName,
                relPath: slot.relPath,
                sizeBytes: slot.sizeBytes,
                quality: slot.quality,
                durationSec: slot.durationSec,
                width: slot.width,
                height: slot.height,
                subtitles: slot.subtitles,
              },
            ];
      for (const pv of prevVers) verMap.set(pv.pickCode, pv);
      verMap.set(fVer.pickCode, fVer);
      const mergedVers = Array.from(verMap.values()).sort(
        (a, b) =>
          tvUpsertQualityRank(b.quality) - tvUpsertQualityRank(a.quality) ||
          Number(b.sizeBytes || 0) - Number(a.sizeBytes || 0)
      );
      const best = mergedVers[0];
      target.episodes[dupIdx] = {
        ...slot,
        pickCode: best.pickCode,
        fid: best.fid,
        fileName: best.fileName,
        relPath: best.relPath,
        sizeBytes: best.sizeBytes,
        quality: best.quality,
        versions: mergedVers.length > 1 ? mergedVers : undefined,
        addedAt: now,
      };
    } else {
      target.episodes.push({
        id: `cs_cloud_ep_${f.pickCode}`,
        pickCode: f.pickCode,
        fid: f.fid || '',
        fileName: f.fileName,
        relPath: fVer.relPath,
        sizeBytes: fVer.sizeBytes,
        seasonNumber: sNum,
        episodeNumber: eNum,
        title: `第 ${eNum} 集`,
        quality: fQuality,
        subtitles: [],
        addedAt: now,
      });
    }
  }

  target.episodes.sort((a, b) =>
    a.seasonNumber !== b.seasonNumber ? a.seasonNumber - b.seasonNumber : a.episodeNumber - b.episodeNumber
  );
  target.updatedAt = now;
  target.addedAt = now;

  if (existingIdx >= 0) next[existingIdx] = target;
  else next.unshift(target);
  return next;
}

/**
 * Low-frequency background metadata auto-enricher for unscraped 115 Cloud Library titles.
 * Uses zero-key Douban/Bangumi first, and enriches Backdrop / TMDB ID / actors when TMDB key is configured.
 */
/**
 * Enriches a single CloudMediaTitle via TMDB (if key configured) + Douban/Bangumi fallback.
 * Used both by the pausable background full-enrichment queue and on-demand batch enrichment.
 */
export async function enrichSingleCloudTitleReal(
  sourceTitle: CloudMediaTitle,
  params: {
    tmdbBase: string;
    tmdbApiKey: string;
    force?: boolean;
  }
): Promise<{ title: CloudMediaTitle; updated: boolean; failed: boolean }> {
  const now = Math.floor(Date.now() / 1000);
  const t: CloudMediaTitle = { ...sourceTitle };
  const hasTmdb = Boolean(params.tmdbApiKey.trim());
  let updated = false;
  let failed = false;

  try {
    if (hasTmdb) {
      let resolvedTmdbId = t.tmdbId && !isSyntheticExternalId(t.tmdbId) ? t.tmdbId : 0;
      if (!resolvedTmdbId) {
        const bridge = await resolveExternalToTmdb({
          title: t.title,
          year: t.year,
          mediaType: t.mediaType,
          tmdbBase: params.tmdbBase,
          tmdbApiKey: params.tmdbApiKey,
        });
        if (bridge.resolved && bridge.tmdbId) {
          resolvedTmdbId = bridge.tmdbId;
          t.tmdbId = bridge.tmdbId;
          if (bridge.item) {
            if ((params.force || !t.poster) && bridge.item.poster) t.poster = bridge.item.poster;
            if ((params.force || !t.overview) && bridge.item.overview) t.overview = bridge.item.overview;
            if ((params.force || !t.year) && bridge.item.year) t.year = bridge.item.year;
            if ((params.force || !t.vote) && bridge.item.vote) t.vote = bridge.item.vote;
            if (bridge.item.genres?.length) t.genres = bridge.item.genres;
            if (bridge.item.original_title && bridge.item.original_title !== t.title) {
              t.aliases = Array.from(new Set([...(t.aliases || []), bridge.item.original_title]));
            }
            updated = true;
          }
        }
      }
      if (resolvedTmdbId > 0) {
        const rich = await fetchTmdbRichDetailCached({
          base: params.tmdbBase,
          apiKey: params.tmdbApiKey,
          mediaType: t.mediaType,
          tmdbId: resolvedTmdbId,
        });
        if (rich) {
          if ((params.force || !t.poster) && rich.item.poster) {
            t.poster = rich.item.poster;
            updated = true;
          }
          if ((params.force || !t.backdrop) && rich.backdropPath) {
            t.backdrop = buildTmdbImageUrl(rich.backdropPath, 'w1280');
            updated = true;
          }
          if ((params.force || !t.overview) && rich.item.overview) {
            t.overview = rich.item.overview;
            updated = true;
          }
          if ((params.force || !t.vote) && rich.item.vote) {
            t.vote = rich.item.vote;
            updated = true;
          }
          if (rich.people && rich.people.length > 0) {
            t.people = rich.people.map((p) => ({
              id: buildCloudPersonId(p.name),
              name: p.name,
              role: p.role,
              type: p.type,
              profileUrl: p.profilePath ? buildTmdbImageUrl(p.profilePath, 'w185') : undefined,
            }));
            t.actors = rich.people
              .filter((p) => p.type === 'Actor')
              .map((p) => p.name)
              .slice(0, 10);
            updated = true;
          } else if (rich.item.cast?.length) {
            t.actors = rich.item.cast.slice(0, 8);
            updated = true;
          }
          if (rich.item.genres?.length && (params.force || t.genres.length <= 1)) {
            t.genres = rich.item.genres;
            updated = true;
          }
        }
      }
    }

    // Zero-key Douban / Bangumi fallback for poster, year, genres, overview
    if (!t.poster || !t.overview) {
      const dom = await searchDomesticExternal({
        kw: t.title,
        kind: t.mediaType,
      });
      if (dom.ok && dom.items.length > 0) {
        const normTitle = normalizeCompareTitle(t.title);
        const best =
          dom.items.find((x) => normalizeCompareTitle(x.title) === normTitle) ||
          dom.items.find((x) => {
            const sim = computeTitleSimilarityFast(t.title, x.title, x.original_title || '');
            const yearOk = !t.year || !x.year || Math.abs(Number(t.year) - Number(x.year)) <= 1;
            return sim >= 0.78 && yearOk;
          });
        if (best) {
          if (!t.poster && best.poster) {
            t.poster = best.poster;
            updated = true;
          }
          if (!t.overview && best.overview) {
            t.overview = best.overview;
            updated = true;
          }
          if (!t.year && best.year) {
            t.year = best.year;
            updated = true;
          }
          if (!t.vote && best.vote) {
            t.vote = best.vote;
            updated = true;
          }
          if (best.original_title && best.original_title !== t.title) {
            t.aliases = Array.from(new Set([...(t.aliases || []), best.original_title]));
          }
        }
      }
    }
  } catch {
    failed = true;
  }

  t.enrichedAt = now;
  if (updated) {
    t.updatedAt = now;
  }
  return { title: t, updated, failed };
}

export function needsCloudTitleEnrichment(t: CloudMediaTitle, hasTmdb: boolean, force = false): boolean {
  if (force) return true;
  const now = Math.floor(Date.now() / 1000);
  const needsPoster = !t.poster;
  const needsOverview = !t.overview;
  const needsBackdrop = hasTmdb && !t.backdrop;
  const needsTmdb = hasTmdb && (!t.tmdbId || isSyntheticExternalId(t.tmdbId));
  const stale = !t.enrichedAt || now - t.enrichedAt > 7 * 86400;
  if (!needsPoster && !needsOverview && !needsBackdrop && !needsTmdb) return false;
  return stale || !t.enrichedAt;
}

export async function enrichCloudTitlesMetadataReal(params: {
  titles: CloudMediaTitle[];
  tmdbBase: string;
  tmdbApiKey: string;
  maxCount?: number;
  force?: boolean;
}): Promise<{ titles: CloudMediaTitle[]; enrichedCount: number; attempted: number }> {
  const maxCount = Math.max(1, Math.min(500, params.maxCount ?? 20));
  const next = params.titles.map((t) => ({ ...t }));
  const hasTmdb = Boolean(params.tmdbApiKey.trim());

  let attempted = 0;
  let enrichedCount = 0;

  for (let i = 0; i < next.length; i += 1) {
    if (attempted >= maxCount) break;
    if (!needsCloudTitleEnrichment(next[i], hasTmdb, params.force)) continue;

    attempted += 1;
    const res = await enrichSingleCloudTitleReal(next[i], {
      tmdbBase: params.tmdbBase,
      tmdbApiKey: params.tmdbApiKey,
      force: params.force,
    });
    next[i] = res.title;
    if (res.updated) enrichedCount += 1;

    if (attempted < maxCount) {
      await new Promise((r) => setTimeout(r, 320));
    }
  }

  return { titles: next, enrichedCount, attempted };
}

// ============================================================================
// Standalone Emby Protocol Handler
// ============================================================================
export interface StandaloneEmbyContext {
  serverId: string;
  serverName: string;
  username: string;
  passwordHash: string; // scrypt hash (from secrets) or empty
  envPasswordOverride?: string; // process.env.CLOUDSUB_EMBY_PASSWORD
  apiKey: string; // optional static emby api key
  cookie115: string;
  strmCacheMin: number;
  posterDeliveryMode: PosterDeliveryMode;
  virtualLibsEnable: boolean;
  virtualSource: VirtualLibSourceMode;
  virtualLibs: VirtualViewKey[];
  virtualLibSize: number;
  virtualRefreshHours: number;
  tmdbBase: string;
  tmdbApiKey: string;
  fallbackRankings: RankingItem[];
  getCloudTitles: () => CloudMediaTitle[];
  saveCloudTitles?: (titles: CloudMediaTitle[]) => void;
  getWatchStates: () => Record<string, StandaloneWatchState>;
  saveWatchState: (itemId: string, patch: Partial<StandaloneWatchState>) => StandaloneWatchState;
  getSessions: () => StandaloneSessionRecord[];
  saveSessions: (sessions: StandaloneSessionRecord[]) => void;
  isSubscribed?: (tmdbId: number, mediaType: MediaType) => boolean;
  getSubscriptionInfo?: (tmdbId: number, mediaType: MediaType) => { subscribed: boolean; subSource?: SubSource };
  onLog?: (level: 'INFO' | 'WARN' | 'ERROR', stage: string, msg: string) => void;
}

function sendStandaloneJson(
  req: IncomingMessage,
  res: ServerResponse,
  statusCode: number,
  data: unknown,
  opts?: { allowPublicCors?: boolean }
): void {
  const rawBody = Buffer.from(JSON.stringify(data), 'utf8');
  const { body, encoding } = compressBufferForHttp(req, rawBody, 'application/json; charset=utf-8');
  res.statusCode = statusCode;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  if (encoding) {
    res.setHeader('Content-Encoding', encoding);
  }
  res.setHeader('Content-Length', String(body.length));
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('X-Application-Version', '4.8.10.0');
  const origin = req.headers.origin;
  if (opts?.allowPublicCors) {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Vary', appendVaryAcceptEncoding(res.getHeader('Vary')));
  } else if (origin) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', appendVaryAcceptEncoding('Origin'));
  } else {
    res.setHeader('Vary', appendVaryAcceptEncoding(res.getHeader('Vary')));
  }
  res.end(body);
}

function parseEmbyAuthHeaderToken(req: IncomingMessage, urlObj: URL): string {
  const q =
    urlObj.searchParams.get('api_key') ||
    urlObj.searchParams.get('X-Emby-Token') ||
    urlObj.searchParams.get('x-emby-token') ||
    '';
  if (q.trim()) return q.trim();
  const h1 = req.headers['x-emby-token'] || req.headers['x-mediabrowser-token'];
  if (typeof h1 === 'string' && h1.trim()) return h1.trim();
  const auth = String(req.headers['x-emby-authorization'] || req.headers.authorization || '');
  const m = auth.match(/Token\s*=\s*"?([^",\s]+)"?/i);
  if (m?.[1]) return m[1].trim();
  const bearer = auth.match(/^Bearer\s+([^\s]+)$/i);
  if (bearer?.[1]) return bearer[1].trim();
  return '';
}

function parseClientInfoFromAuthHeader(req: IncomingMessage): { client: string; device: string } {
  const auth = String(req.headers['x-emby-authorization'] || req.headers.authorization || '');
  const clientM = auth.match(/Client\s*=\s*"([^"]+)"/i);
  const deviceM = auth.match(/Device\s*=\s*"([^"]+)"/i);
  return {
    client: clientM?.[1] || 'Emby Client',
    device: deviceM?.[1] || 'Player',
  };
}

function isTokenAuthorized(token: string, ctx: StandaloneEmbyContext): boolean {
  const clean = token.trim();
  if (!clean) return false;
  if (ctx.apiKey.trim()) {
    const a = Buffer.from(clean, 'utf8');
    const b = Buffer.from(ctx.apiKey.trim(), 'utf8');
    if (a.length === b.length && crypto.timingSafeEqual(a, b)) return true;
  }
  const now = Date.now();
  const sessions = ctx.getSessions();
  for (const s of sessions) {
    if (s.expiresAt <= now) continue;
    const a = Buffer.from(clean, 'utf8');
    const b = Buffer.from(s.token, 'utf8');
    if (a.length === b.length && crypto.timingSafeEqual(a, b)) return true;
  }
  return false;
}

export function isStandaloneRequestAuthorized(
  req: IncomingMessage,
  urlObj: URL,
  ctx: StandaloneEmbyContext
): boolean {
  const token = parseEmbyAuthHeaderToken(req, urlObj);
  return isTokenAuthorized(token, ctx);
}

function escapeHtmlBasic(str: string): string {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function buildUserDto(ctx: StandaloneEmbyContext): Record<string, unknown> {
  return {
    Name: ctx.username || 'admin',
    ServerId: ctx.serverId,
    Id: STANDALONE_ADMIN_USER_ID,
    HasPassword: true,
    HasConfiguredPassword: true,
    HasConfiguredEasyPassword: false,
    EnableAutoLogin: false,
    Policy: {
      IsAdministrator: true,
      IsHidden: false,
      IsDisabled: false,
      EnableAllFolders: true,
      EnableMediaPlayback: true,
      EnableAudioPlaybackTranscoding: false,
      EnableVideoPlaybackTranscoding: false,
      EnablePlaybackRemuxing: false,
      EnableContentDownloading: true,
      EnableRemoteAccess: true,
      EnableLiveTvAccess: false,
      EnableAllDevices: true,
      EnableAllChannels: true,
    },
    Configuration: {
      PlayDefaultAudioTrack: true,
      DisplayMissingEpisodes: false,
      SubtitleMode: 'Default',
      EnableLocalPassword: false,
      OrderedViews: [],
      LatestItemsExcludes: [],
      MyMediaExcludes: [],
      HidePlayedInLatest: false,
      RememberAudioSelections: true,
      RememberSubtitleSelections: true,
      EnableNextEpisodeAutoPlay: true,
    },
  };
}

function guessContainerFromFile(fileName: string): string {
  const ext = (fileName.match(/\.([^.]+)$/)?.[1] || 'mkv').toLowerCase();
  if (ext === 'm2ts' || ext === 'ts') return 'mpegts';
  return ext;
}

function buildCloudUserData(state?: StandaloneWatchState): Record<string, unknown> {
  const pos = state?.positionTicks || 0;
  const rt = state?.runtimeTicks || 0;
  const pct = rt > 0 ? Math.min(100, Math.round((pos / rt) * 1000) / 10) : 0;
  return {
    PlaybackPositionTicks: pos,
    PlayedPercentage: pct,
    PlayCount: state?.playCount || 0,
    IsFavorite: Boolean(state?.isFavorite),
    Played: Boolean(state?.played),
    LastPlayedDate: state?.lastPlayedAt ? new Date(state.lastPlayedAt * 1000).toISOString() : undefined,
  };
}

function buildCloudViewFolderDto(
  view: CloudViewDef,
  serverId: string,
  count: number
): Record<string, unknown> {
  const dto: Record<string, unknown> = {
    Name: view.name,
    ServerId: serverId,
    Id: view.id,
    Guid: view.id,
    IsFolder: true,
    Type: 'CollectionFolder',
    ChildCount: count,
    ImageTags: { Primary: `v_${view.id}_1` },
    BackdropImageTags: [],
    UserData: { PlaybackPositionTicks: 0, PlayCount: 0, IsFavorite: false, Played: false },
  };
  if (view.collectionType !== 'mixed') {
    dto.CollectionType = view.collectionType;
  }
  return dto;
}

export function buildCloudPersonId(name: string): string {
  return `cs_person_${stableIdHash(String(name || '').trim().toLowerCase()).slice(0, 12)}`;
}

export function resolveTitlePeople(t: CloudMediaTitle): CloudMediaPerson[] {
  if (t.people && t.people.length > 0) {
    return t.people.map((p) => ({
      ...p,
      id: p.id || buildCloudPersonId(p.name),
    }));
  }
  if (t.actors && t.actors.length > 0) {
    return t.actors
      .map((name) => String(name || '').trim())
      .filter(Boolean)
      .slice(0, 12)
      .map((name) => ({
        id: buildCloudPersonId(name),
        name,
        role: '演员',
        type: 'Actor' as const,
      }));
  }
  return [];
}

function findCloudPersonAcrossTitles(
  titles: CloudMediaTitle[],
  idOrName: string
): CloudMediaPerson | undefined {
  const key = String(idOrName || '').trim();
  const keyLower = key.toLowerCase();
  if (!key) return undefined;
  let fallback: CloudMediaPerson | undefined;
  for (const t of titles) {
    for (const p of resolveTitlePeople(t)) {
      if (p.id === key || p.name.toLowerCase() === keyLower) {
        if (p.profileUrl) return p;
        if (!fallback) fallback = p;
      }
    }
  }
  return fallback;
}

export function findSimilarCloudTitles(
  target: CloudMediaTitle,
  allTitles: CloudMediaTitle[],
  limit = 12
): CloudMediaTitle[] {
  const targetGenres = new Set((target.genres || []).map((g) => g.toLowerCase()));
  const targetPeople = new Set(resolveTitlePeople(target).map((p) => p.name.toLowerCase()));
  const targetYear = Number(target.year) || 0;

  const scored = allTitles
    .filter((t) => t.id !== target.id)
    .map((t) => {
      let score = 0;
      if (t.mediaType === target.mediaType) score += 24;
      if (t.category === target.category) score += 14;
      if (t.subCategory && t.subCategory === target.subCategory) score += 10;
      for (const g of t.genres || []) {
        if (targetGenres.has(g.toLowerCase())) score += 18;
      }
      for (const p of resolveTitlePeople(t)) {
        if (targetPeople.has(p.name.toLowerCase())) score += 24;
      }
      const yr = Number(t.year) || 0;
      if (targetYear > 0 && yr > 0 && Math.abs(targetYear - yr) <= 5) {
        score += 6;
      }
      score += Math.min(5, (t.vote || 0) * 0.5);
      return { title: t, score };
    })
    .sort((a, b) => b.score - a.score || b.title.addedAt - a.title.addedAt);

  return scored.slice(0, Math.max(1, Math.min(30, limit))).map((x) => x.title);
}

/**
 * Lazily hydrates TMDB episode titles, stills, overviews, and air dates for a single season
 * (cached 30 min in embyVirtual + persisted to SQLite so repeat loads cost 0 API calls).
 */
export async function hydrateSeasonEpisodesOnDemand(
  title: CloudMediaTitle,
  seasonNumber: number,
  ctx: Pick<StandaloneEmbyContext, 'tmdbBase' | 'tmdbApiKey' | 'saveCloudTitles'>,
  allTitles: CloudMediaTitle[]
): Promise<boolean> {
  if (
    title.mediaType !== 'tv' ||
    !title.tmdbId ||
    title.tmdbId <= 0 ||
    isSyntheticExternalId(title.tmdbId) ||
    !ctx.tmdbApiKey.trim()
  ) {
    return false;
  }
  const seasonEps = title.episodes.filter((e) => e.seasonNumber === seasonNumber);
  if (seasonEps.length === 0) return false;
  const needsHydration = seasonEps.some(
    (e) => !e.stillPath || !e.overview || /^第\s*\d+\s*集$/.test(String(e.title || '').trim())
  );
  if (!needsHydration) return false;

  try {
    const metas = await Promise.race([
      fetchTmdbSeasonEpisodesCached({
        base: ctx.tmdbBase,
        apiKey: ctx.tmdbApiKey,
        tmdbId: title.tmdbId,
        seasonNumber,
        fallbackCount: seasonEps.length,
      }),
      new Promise<null>((resolve) => setTimeout(() => resolve(null), 2200)),
    ]);
    if (!metas || metas.length === 0) return false;
    const byNum = new Map(metas.map((m) => [m.episodeNumber, m]));
    let changed = false;
    for (const ep of seasonEps) {
      const m = byNum.get(ep.episodeNumber);
      if (!m) continue;
      if (m.name && (!ep.title || /^第\s*\d+\s*集$/.test(ep.title.trim()))) {
        ep.title = m.name;
        changed = true;
      }
      if (m.overview && !ep.overview) {
        ep.overview = m.overview;
        changed = true;
      }
      if (m.stillPath && !ep.stillPath) {
        ep.stillPath = buildTmdbImageUrl(m.stillPath, 'w500');
        changed = true;
      }
      if (m.airDate && !ep.airDate) {
        ep.airDate = m.airDate;
        changed = true;
      }
      if (m.runtime > 0 && (!ep.durationSec || ep.durationSec <= 0)) {
        ep.durationSec = m.runtime * 60;
        changed = true;
      }
    }
    if (changed) {
      title.updatedAt = Math.floor(Date.now() / 1000);
      ctx.saveCloudTitles?.(allTitles);
    }
    return changed;
  } catch {
    return false;
  }
}

async function hydrateTitlePeopleOnDemand(
  title: CloudMediaTitle,
  ctx: Pick<StandaloneEmbyContext, 'tmdbBase' | 'tmdbApiKey' | 'saveCloudTitles'>,
  allTitles: CloudMediaTitle[]
): Promise<boolean> {
  if (
    (title.people && title.people.length > 0) ||
    !title.tmdbId ||
    title.tmdbId <= 0 ||
    isSyntheticExternalId(title.tmdbId) ||
    !ctx.tmdbApiKey.trim()
  ) {
    return false;
  }
  try {
    const rich = await Promise.race([
      fetchTmdbRichDetailCached({
        base: ctx.tmdbBase,
        apiKey: ctx.tmdbApiKey,
        mediaType: title.mediaType,
        tmdbId: title.tmdbId,
      }),
      new Promise<null>((resolve) => setTimeout(() => resolve(null), 2000)),
    ]);
    if (!rich?.people || rich.people.length === 0) return false;
    title.people = rich.people.map((p) => ({
      id: buildCloudPersonId(p.name),
      name: p.name,
      role: p.role,
      type: p.type,
      profileUrl: p.profilePath ? buildTmdbImageUrl(p.profilePath, 'w185') : undefined,
    }));
    if (!title.actors?.length) {
      title.actors = title.people
        .filter((p) => p.type === 'Actor')
        .map((p) => p.name)
        .slice(0, 10);
    }
    title.updatedAt = Math.floor(Date.now() / 1000);
    ctx.saveCloudTitles?.(allTitles);
    return true;
  } catch {
    return false;
  }
}

function buildCloudTitleDto(
  t: CloudMediaTitle,
  serverId: string,
  watchStates: Record<string, StandaloneWatchState>,
  token?: string
): Record<string, unknown> {
  const isMovie = t.mediaType === 'movie';
  const primaryEp = t.episodes[0];
  const state = watchStates[t.id] || (primaryEp ? watchStates[primaryEp.id] : undefined);
  const yearNum = /^\d{4}$/.test(t.year) ? Number(t.year) : undefined;
  const posterKey = t.poster || t.localPosterPickCode || '';
  const imgTag = posterKey ? `c_${stableIdHash(posterKey).slice(0, 8)}` : undefined;
  const runtimeTicks =
    isMovie && primaryEp?.durationSec && primaryEp.durationSec > 0
      ? primaryEp.durationSec * 10_000_000
      : state?.runtimeTicks && state.runtimeTicks > 0
        ? state.runtimeTicks
        : (isMovie ? 115 : 45) * 60 * 10_000_000;
  const seasonsSet = new Set(t.episodes.map((e) => e.seasonNumber));
  const people = resolveTitlePeople(t);
  const dto: Record<string, unknown> = {
    Name: t.title,
    ServerId: serverId,
    Id: t.id,
    Type: isMovie ? 'Movie' : 'Series',
    MediaType: isMovie ? 'Video' : undefined,
    IsFolder: !isMovie,
    ProductionYear: yearNum,
    PremiereDate: yearNum ? `${yearNum}-01-01T00:00:00.0000000Z` : undefined,
    DateCreated: new Date((t.addedAt || Math.floor(Date.now() / 1000)) * 1000).toISOString(),
    Overview: t.overview || `${t.category} · ${t.subCategory} · 115 云端原画直连`,
    Genres: t.genres && t.genres.length > 0 ? t.genres : [t.category],
    People: people.map((p) => ({
      Name: p.name,
      Id: p.id,
      Role: p.role || (p.type === 'Director' ? '导演' : '演员'),
      Type: p.type,
      PrimaryImageTag: p.profileUrl ? `p_${stableIdHash(p.profileUrl).slice(0, 8)}` : undefined,
    })),
    CommunityRating: t.vote > 0 ? Number(t.vote.toFixed(1)) : undefined,
    ProviderIds: t.tmdbId ? { Tmdb: String(t.tmdbId) } : {},
    ImageTags: imgTag ? { Primary: imgTag } : {},
    BackdropImageTags: t.backdrop ? [imgTag || 'bg1'] : [],
    RunTimeTicks: runtimeTicks,
    ChildCount: isMovie ? undefined : seasonsSet.size || 1,
    RecursiveItemCount: isMovie ? undefined : t.episodes.length,
    Path: t.folderPath,
    Container: isMovie && primaryEp ? guessContainerFromFile(primaryEp.fileName) : undefined,
    UserData: buildCloudUserData(state),
  };
  if (isMovie && primaryEp) {
    dto.MediaSources = buildCloudMediaSourcesForItem(t.id, primaryEp, t.title, token, 115);
  }
  return dto;
}

function buildCloudSeasonDtos(
  t: CloudMediaTitle,
  serverId: string
): Array<Record<string, unknown>> {
  const bySeason = new Map<number, CloudMediaEpisode[]>();
  for (const ep of t.episodes) {
    const arr = bySeason.get(ep.seasonNumber) || [];
    arr.push(ep);
    bySeason.set(ep.seasonNumber, arr);
  }
  const imgTag = t.poster ? `c_${stableIdHash(t.poster).slice(0, 8)}` : undefined;
  return Array.from(bySeason.entries())
    .sort((a, b) => a[0] - b[0])
    .map(([sNum, eps]) => ({
      Name: sNum === 0 ? '特别篇' : `第 ${sNum} 季`,
      ServerId: serverId,
      Id: `cs_cloud_season_${t.id}_${sNum}`,
      Type: 'Season',
      IsFolder: true,
      SeriesId: t.id,
      SeriesName: t.title,
      ParentId: t.id,
      IndexNumber: sNum,
      ChildCount: eps.length,
      ImageTags: imgTag ? { Primary: imgTag } : {},
      UserData: {
        PlaybackPositionTicks: 0,
        PlayCount: 0,
        IsFavorite: false,
        Played: false,
        UnplayedItemCount: eps.length,
      },
    }));
}

export function parseMediaTechnicalSpecs(
  ep: Pick<CloudMediaEpisode, 'fileName' | 'quality' | 'durationSec' | 'width' | 'height' | 'sizeBytes'>,
  defaultMinutes = 50
): {
  videoCodec: string;
  width: number;
  height: number;
  videoRange: 'HDR' | 'SDR';
  videoRangeType: string;
  videoDisplayTitle: string;
  audioCodec: string;
  audioChannels: number;
  audioChannelLayout: string;
  audioDisplayTitle: string;
  runtimeTicks: number;
  bitRate: number;
} {
  const raw = String(ep.fileName || '');
  const lower = raw.toLowerCase();

  const is4k = ep.quality === '4K' || /2160p|4k|uhd/.test(lower) || (ep.width || 0) >= 3200;
  const is1080 = !is4k && (ep.quality === '1080P' || /1080[pi]|fhd/.test(lower) || (ep.width || 0) >= 1600);
  const is720 = !is4k && !is1080 && (ep.quality === '720P' || /720p/.test(lower));

  const width = ep.width && ep.width > 0 ? ep.width : is4k ? 3840 : is1080 ? 1920 : is720 ? 1280 : 1920;
  const height = ep.height && ep.height > 0 ? ep.height : is4k ? 2160 : is1080 ? 1080 : is720 ? 720 : 1080;

  const isDv = /(?:^|[\s._\-[\]()])(dv|dovi|dolby[\s._-]*vision)(?:$|[\s._\-[\]()])|杜比视界/i.test(raw);
  const isHdr10Plus = /hdr10\+|hdr10plus/i.test(raw);
  const isHdr = /hdr10|hdr|hlg|10bit|bt2020/i.test(raw);
  const videoRange: 'HDR' | 'SDR' = isDv || isHdr10Plus || isHdr ? 'HDR' : 'SDR';
  const videoRangeType =
    isDv && isHdr
      ? 'DOVIWithHDR10'
      : isDv
        ? 'DOVI'
        : isHdr10Plus
          ? 'HDR10Plus'
          : isHdr
            ? 'HDR10'
            : 'SDR';

  const videoCodec = /av1\b/i.test(lower)
    ? 'av1'
    : /vp9\b/i.test(lower)
      ? 'vp9'
      : /x265|h\.?265|hevc/i.test(lower) || is4k || isDv || isHdr
        ? 'hevc'
        : 'h264';

  let audioCodec = 'aac';
  let audioChannels = 2;
  let audioChannelLayout = 'stereo';
  let audioLabel = 'AAC 2.0';
  if (/truehd/i.test(lower)) {
    audioCodec = 'truehd';
    audioChannels = /7\.1|atmos/i.test(lower) ? 8 : 6;
    audioChannelLayout = audioChannels === 8 ? '7.1' : '5.1';
    audioLabel = /atmos/i.test(lower) ? `TrueHD Atmos ${audioChannelLayout}` : `TrueHD ${audioChannelLayout}`;
  } else if (/dts[\s._-]*hd|dts[\s._-]*x|dts/i.test(lower)) {
    audioCodec = 'dts';
    audioChannels = /7\.1|dts[\s._-]*x/i.test(lower) ? 8 : 6;
    audioChannelLayout = audioChannels === 8 ? '7.1' : '5.1';
    audioLabel = /dts[\s._-]*x/i.test(lower)
      ? `DTS:X ${audioChannelLayout}`
      : /dts[\s._-]*hd/i.test(lower)
        ? `DTS-HD MA ${audioChannelLayout}`
        : `DTS ${audioChannelLayout}`;
  } else if (/ddp|dd\+|e-?ac-?3|eac3/i.test(lower)) {
    audioCodec = 'eac3';
    audioChannels = /7\.1/i.test(lower) ? 8 : 6;
    audioChannelLayout = audioChannels === 8 ? '7.1' : '5.1';
    audioLabel = /atmos/i.test(lower) ? `Dolby Digital+ Atmos ${audioChannelLayout}` : `Dolby Digital+ ${audioChannelLayout}`;
  } else if (/dd5\.?1|ac-?3/i.test(lower)) {
    audioCodec = 'ac3';
    audioChannels = 6;
    audioChannelLayout = '5.1';
    audioLabel = 'Dolby Digital 5.1';
  } else if (/flac/i.test(lower)) {
    audioCodec = 'flac';
    audioChannels = /5\.1/i.test(lower) ? 6 : 2;
    audioChannelLayout = audioChannels === 6 ? '5.1' : 'stereo';
    audioLabel = `FLAC ${audioChannels === 6 ? '5.1' : '2.0'}`;
  }

  const resLabel = height >= 2000 ? '4K' : height >= 1000 ? '1080P' : height >= 700 ? '720P' : ep.quality || 'HD';
  const hdrTag =
    videoRangeType === 'DOVIWithHDR10'
      ? ' Dolby Vision / HDR10'
      : videoRangeType === 'DOVI'
        ? ' Dolby Vision'
        : videoRangeType === 'HDR10Plus'
          ? ' HDR10+'
          : videoRangeType === 'HDR10'
            ? ' HDR10'
            : '';
  const videoDisplayTitle = `${resLabel} ${videoCodec.toUpperCase()}${hdrTag}`;

  const durationSec = ep.durationSec && ep.durationSec > 0 ? ep.durationSec : defaultMinutes * 60;
  const runtimeTicks = durationSec * 10_000_000;
  const bitRate =
    ep.sizeBytes > 0 && durationSec > 0
      ? Math.max(1_000_000, Math.round((ep.sizeBytes * 8) / durationSec))
      : is4k
        ? 25_000_000
        : 8_000_000;

  return {
    videoCodec,
    width,
    height,
    videoRange,
    videoRangeType,
    videoDisplayTitle,
    audioCodec,
    audioChannels,
    audioChannelLayout,
    audioDisplayTitle: audioLabel,
    runtimeTicks,
    bitRate,
  };
}

function buildCloudMediaSource(
  itemId: string,
  ep: CloudMediaEpisode,
  displayName: string,
  token?: string,
  defaultMinutes = 50
): Record<string, unknown> {
  const container = guessContainerFromFile(ep.fileName);
  const specs = parseMediaTechnicalSpecs(ep, defaultMinutes);
  const mediaStreams: Array<Record<string, unknown>> = [
    {
      Codec: specs.videoCodec,
      Type: 'Video',
      Index: 0,
      IsDefault: true,
      Width: specs.width,
      Height: specs.height,
      VideoRange: specs.videoRange,
      VideoRangeType: specs.videoRangeType,
      BitRate: specs.bitRate,
      DisplayTitle: `${specs.videoDisplayTitle} · 115 原画直连`,
    },
    {
      Codec: specs.audioCodec,
      Type: 'Audio',
      Index: 1,
      Channels: specs.audioChannels,
      ChannelLayout: specs.audioChannelLayout,
      IsDefault: true,
      DisplayTitle: specs.audioDisplayTitle,
    },
  ];
  ep.subtitles.forEach((sub, idx) => {
    const streamIdx = 2 + idx;
    const qs = token ? `?api_key=${encodeURIComponent(token)}` : '';
    mediaStreams.push({
      Codec: sub.ext,
      Language: sub.language,
      DisplayTitle: sub.title,
      Title: sub.fileName,
      Type: 'Subtitle',
      Index: streamIdx,
      IsExternal: true,
      IsTextSubtitleStream: sub.ext !== 'sup' && sub.ext !== 'sub',
      SupportsExternalStream: true,
      DeliveryMethod: 'External',
      DeliveryUrl: `/Videos/${encodeURIComponent(itemId)}/${encodeURIComponent(ep.id)}/Subtitles/${streamIdx}/Stream.${encodeURIComponent(sub.ext)}${qs}`,
    });
  });

  const qs = token ? `&api_key=${encodeURIComponent(token)}` : '';
  return {
    Protocol: 'File',
    Id: ep.id,
    Path: ep.relPath || ep.fileName,
    Type: 'Default',
    Container: container,
    Size: ep.sizeBytes || 1_800_000_000,
    Bitrate: specs.bitRate,
    Name: displayName || ep.fileName,
    IsRemote: false,
    RunTimeTicks: specs.runtimeTicks,
    SupportsTranscoding: false,
    SupportsDirectStream: true,
    SupportsDirectPlay: true,
    DirectStreamUrl: `/Videos/${encodeURIComponent(itemId)}/stream.${encodeURIComponent(container)}?static=true&MediaSourceId=${encodeURIComponent(ep.id)}${qs}`,
    MediaStreams: mediaStreams,
    DefaultAudioStreamIndex: 1,
  };
}

function buildCloudMediaSourcesForItem(
  itemId: string,
  ep: CloudMediaEpisode,
  displayName: string,
  token?: string,
  defaultMinutes = 50
): Array<Record<string, unknown>> {
  if (ep.versions && ep.versions.length > 1) {
    return ep.versions.map((v) =>
      buildCloudMediaSource(
        itemId,
        {
          ...ep,
          id: `cs_cloud_ep_${v.pickCode}`,
          pickCode: v.pickCode,
          fid: v.fid,
          fileName: v.fileName,
          relPath: v.relPath,
          sizeBytes: v.sizeBytes,
          quality: v.quality,
          durationSec: v.durationSec || ep.durationSec,
          width: v.width || ep.width,
          height: v.height || ep.height,
          subtitles: v.subtitles && v.subtitles.length > 0 ? v.subtitles : ep.subtitles,
        },
        `${v.quality} · ${v.fileName}`,
        token,
        defaultMinutes
      )
    );
  }
  return [buildCloudMediaSource(itemId, ep, displayName, token, defaultMinutes)];
}

function buildCloudEpisodeDto(
  t: CloudMediaTitle,
  ep: CloudMediaEpisode,
  serverId: string,
  watchStates: Record<string, StandaloneWatchState>,
  token?: string
): Record<string, unknown> {
  const stillOrPoster = ep.stillPath || t.poster;
  const imgTag = stillOrPoster
    ? `${ep.stillPath ? 'st_' : 'c_'}${stableIdHash(stillOrPoster).slice(0, 8)}`
    : undefined;
  const st = watchStates[ep.id];
  const runtimeTicks =
    ep.durationSec && ep.durationSec > 0
      ? ep.durationSec * 10_000_000
      : st?.runtimeTicks && st.runtimeTicks > 0
        ? st.runtimeTicks
        : 45 * 60 * 10_000_000;
  return {
    Name: ep.title || `第 ${ep.episodeNumber} 集`,
    ServerId: serverId,
    Id: ep.id,
    Type: 'Episode',
    MediaType: 'Video',
    IsFolder: false,
    SeriesId: t.id,
    SeriesName: t.title,
    SeasonId: `cs_cloud_season_${t.id}_${ep.seasonNumber}`,
    SeasonName: ep.seasonNumber === 0 ? '特别篇' : `第 ${ep.seasonNumber} 季`,
    ParentIndexNumber: ep.seasonNumber,
    IndexNumber: ep.episodeNumber,
    PremiereDate: ep.airDate ? `${ep.airDate}T00:00:00.0000000Z` : undefined,
    Overview: ep.overview || `${ep.fileName}（${ep.quality} · 115 云端直连）`,
    RunTimeTicks: runtimeTicks,
    DateCreated: new Date((ep.addedAt || t.addedAt) * 1000).toISOString(),
    Container: guessContainerFromFile(ep.fileName),
    Path: ep.relPath,
    ImageTags: imgTag ? { Primary: imgTag } : {},
    MediaSources: buildCloudMediaSourcesForItem(ep.id, ep, ep.fileName, token, 45),
    UserData: buildCloudUserData(st),
  };
}

function findCloudTitleOrEpisode(
  titles: CloudMediaTitle[],
  rawId: string
): { title?: CloudMediaTitle; episode?: CloudMediaEpisode; seasonNumber?: number } {
  const id = String(rawId || '').trim();
  if (!id) return {};

  // Check season id: cs_cloud_season_<titleId>_<sNum>
  if (id.startsWith('cs_cloud_season_')) {
    const rest = id.slice('cs_cloud_season_'.length);
    const lastUnder = rest.lastIndexOf('_');
    if (lastUnder > 0) {
      const titleId = rest.slice(0, lastUnder);
      const sNum = Number(rest.slice(lastUnder + 1));
      const t = titles.find((x) => x.id === titleId);
      if (t) return { title: t, seasonNumber: sNum };
    }
  }

  for (const t of titles) {
    if (t.id === id) {
      return { title: t, episode: t.mediaType === 'movie' ? t.episodes[0] : undefined };
    }
    for (const ep of t.episodes) {
      if (ep.id === id) {
        return { title: t, episode: ep };
      }
    }
  }
  return {};
}

async function readJsonBody(req: IncomingMessage, maxBytes = 128 * 1024): Promise<Record<string, unknown>> {
  if (req.readableEnded) return {};
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const c of req) {
    const b = Buffer.isBuffer(c) ? c : Buffer.from(c);
    chunks.push(b);
    total += b.length;
    if (total >= maxBytes) break;
  }
  try {
    return (JSON.parse(Buffer.concat(chunks).toString('utf8')) || {}) as Record<string, unknown>;
  } catch {
    return {};
  }
}

function escapeSvgXml(raw: string): string {
  return String(raw || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function sendCloudViewSvgCover(view: CloudViewDef, res: ServerResponse): void {
  const safeName = escapeSvgXml(view.name);
  const safeCat = escapeSvgXml(view.subCategory && view.subCategory !== view.category ? `${view.category} · 115 云端原画直连` : 'CloudSub 115 云端原画直连');
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="800" height="450" viewBox="0 0 800 450"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0%" stop-color="${view.palette[0]}"/><stop offset="100%" stop-color="${view.palette[1]}"/></linearGradient></defs><rect width="800" height="450" fill="url(#g)"/><text x="50%" y="46%" dominant-baseline="middle" text-anchor="middle" fill="#ffffff" font-family="sans-serif" font-size="44" font-weight="700">${safeName}</text><text x="50%" y="60%" dominant-baseline="middle" text-anchor="middle" fill="${view.palette[2]}" font-family="sans-serif" font-size="22">${safeCat}</text></svg>`;
  const buf = Buffer.from(svg, 'utf8');
  res.statusCode = 200;
  res.setHeader('Content-Type', 'image/svg+xml; charset=utf-8');
  res.setHeader('Content-Length', String(buf.length));
  res.setHeader('Cache-Control', 'public, max-age=86400');
  res.end(buf);
}

/**
 * Handles all non-virtual Emby API routes when running in Standalone Emby Emulator Mode.
 * (Virtual `cs_tmdb_*` and `cs_view_*` requests are still handled seamlessly by Emby302ProxyManager
 * after token validation.)
 */
export async function handleStandaloneEmbyRequest(params: {
  req: IncomingMessage;
  res: ServerResponse;
  urlObj: URL;
  pathname: string;
  ctx: StandaloneEmbyContext;
  virtualCatalog?: VirtualLibraryCatalog;
  onRedirect302?: () => void;
}): Promise<boolean> {
  const { req, res, urlObj, pathname, ctx } = params;
  const method = (req.method || 'GET').toUpperCase();
  const cleanPath = pathname.replace(/^\/emby(?=\/|$)/i, '') || '/';

  // CORS preflight
  if (method === 'OPTIONS') {
    const origin = req.headers.origin;
    res.statusCode = 204;
    if (origin) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Vary', 'Origin');
    }
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, HEAD, OPTIONS');
    res.setHeader(
      'Access-Control-Allow-Headers',
      'Authorization, Content-Type, X-Emby-Authorization, X-Emby-Token, X-MediaBrowser-Token, Range'
    );
    res.end();
    return true;
  }

  // --------------------------------------------------------------------------
  // 1. Public Discovery & Authentication Endpoints (No Token Required)
  // --------------------------------------------------------------------------
  if (cleanPath === '/' || /^\/web\/?$/i.test(cleanPath)) {
    const safeName = escapeHtmlBasic(ctx.serverName || 'CloudSub Emby');
    const html = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>${safeName}</title><style>body{font-family:system-ui,-apple-system,sans-serif;background:#0f172a;color:#e2e8f0;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0}main{max-width:460px;padding:32px;border-radius:16px;background:#1e293b;border:1px solid #334155}h1{margin:0 0 8px;font-size:20px}p{margin:8px 0;font-size:14px;color:#94a3b8;line-height:1.6}code{background:#0f172a;padding:2px 6px;border-radius:6px;color:#38bdf8}</style></head><body><main><h1>${safeName}</h1><p>CloudSub 独立内置 Emby 协议服务正在运行（免真 Emby / 免 STRM，115 原画 302 直连）。</p><p>请在 <strong>Infuse / VidHub / SenPlayer / Yamby / Hills</strong> 等 Emby 客户端中添加此服务器地址，使用已设置的用户名与密码登录观看。</p></main></body></html>`;
    const buf = Buffer.from(html, 'utf8');
    res.statusCode = 200;
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Content-Length', String(buf.length));
    res.end(buf);
    return true;
  }

  if (/^\/system\/ping$/i.test(cleanPath)) {
    res.statusCode = 200;
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.end('Emby Server');
    return true;
  }

  if (/^\/system\/info\/public$/i.test(cleanPath)) {
    sendStandaloneJson(
      req,
      res,
      200,
      {
        LocalAddress: `http://${req.headers.host || 'localhost'}`,
        ServerName: ctx.serverName || 'CloudSub Emby',
        Version: '4.8.10.0',
        ProductName: 'Emby Server',
        OperatingSystem: 'Linux',
        Id: ctx.serverId,
      },
      { allowPublicCors: true }
    );
    return true;
  }

  if (/^\/branding\/configuration$/i.test(cleanPath)) {
    sendStandaloneJson(req, res, 200, { LoginDisclaimer: '', CustomCss: '' }, { allowPublicCors: true });
    return true;
  }

  if (/^\/users\/public$/i.test(cleanPath)) {
    sendStandaloneJson(req, res, 200, [buildUserDto(ctx)], { allowPublicCors: true });
    return true;
  }

  if (/^\/users\/authenticatebyname$/i.test(cleanPath) && method === 'POST') {
    const ip = String(req.socket.remoteAddress || 'unknown');
    const rl = checkLoginRateLimit(ip);
    if (!rl.allowed) {
      sendStandaloneJson(req, res, 429, {
        error: `登录失败次数过多，请在 ${rl.retryAfterSec || 60} 秒后重试`,
      });
      return true;
    }

    const body = await readJsonBody(req);
    const reqUser = String(body.Username ?? body.username ?? '').trim();
    const reqPw = String(body.Pw ?? body.Password ?? body.pw ?? body.password ?? '');
    const expectedUser = (ctx.username || 'admin').trim();

    const envPw = (ctx.envPasswordOverride || '').trim();
    const hasConfiguredPw = Boolean(envPw || ctx.passwordHash);
    if (!hasConfiguredPw) {
      sendStandaloneJson(req, res, 401, {
        error: '请先在 CloudSub「系统设置 → Emby」中设置独立服务器登录密码',
      });
      return true;
    }

    let passwordOk = false;
    if (envPw) {
      const a = Buffer.from(reqPw, 'utf8');
      const b = Buffer.from(envPw, 'utf8');
      passwordOk = a.length === b.length && crypto.timingSafeEqual(a, b);
    } else {
      passwordOk = verifyStandalonePassword(reqPw, ctx.passwordHash);
    }

    if (reqUser.toLowerCase() !== expectedUser.toLowerCase() || !passwordOk) {
      recordLoginFailure(ip);
      ctx.onLog?.('WARN', '独立Emby', `客户端登录被拒绝（用户：${reqUser || '空'}，来源：${ip}）`);
      sendStandaloneJson(req, res, 401, { error: '用户名或密码错误' });
      return true;
    }

    clearLoginFailures(ip);
    const clientInfo = parseClientInfoFromAuthHeader(req);
    const token = crypto.randomBytes(24).toString('hex');
    const now = Date.now();
    const sessions = ctx.getSessions().filter((s) => s.expiresAt > now);
    sessions.push({
      token,
      userId: STANDALONE_ADMIN_USER_ID,
      username: expectedUser,
      deviceName: clientInfo.device,
      clientName: clientInfo.client,
      createdAt: now,
      expiresAt: now + SESSION_TTL_MS,
    });
    while (sessions.length > MAX_SESSIONS) sessions.shift();
    ctx.saveSessions(sessions);

    ctx.onLog?.('INFO', '独立Emby', `客户端登录成功：${clientInfo.client} (${clientInfo.device})`);
    sendStandaloneJson(req, res, 200, {
      User: buildUserDto(ctx),
      SessionInfo: {
        Id: `sess_${token.slice(0, 12)}`,
        UserId: STANDALONE_ADMIN_USER_ID,
        UserName: expectedUser,
        Client: clientInfo.client,
        DeviceName: clientInfo.device,
        ServerId: ctx.serverId,
      },
      AccessToken: token,
      ServerId: ctx.serverId,
    });
    return true;
  }

  // --------------------------------------------------------------------------
  // 2. Public-Safe Image Requests (Emby clients often fetch images without token header)
  // --------------------------------------------------------------------------
  const imgMatch = cleanPath.match(/^\/items\/([^/?]+)\/images\/([^/?]+)(?:\/\d+)?$/i);
  if (imgMatch && (method === 'GET' || method === 'HEAD')) {
    const rawId = decodeURIComponent(imgMatch[1] || '');
    const imgType = (imgMatch[2] || 'Primary').toLowerCase();
    const allCloudTitles = ctx.getCloudTitles();
    const cloudView = resolveCloudViewById(allCloudTitles, rawId);
    if (cloudView) {
      const catTitles = filterTitlesByCloudView(allCloudTitles, cloudView);
      const lead = catTitles.find((t) => t.backdrop || t.poster);
      if (lead && (lead.backdrop || lead.poster)) {
        await serveOptimizedPosterResponse({
          rawUrl: imgType === 'backdrop' ? lead.backdrop || lead.poster : lead.poster || lead.backdrop || '',
          preset: imgType === 'backdrop' ? 'backdrop' : 'poster',
          deliveryMode: ctx.posterDeliveryMode,
          allow302: true,
          req,
          res,
        });
        return true;
      }
      sendCloudViewSvgCover(cloudView, res);
      return true;
    }

    // Person avatar image (`cs_person_<hash>`)
    if (rawId.startsWith('cs_person_')) {
      const person = findCloudPersonAcrossTitles(allCloudTitles, rawId);
      if (person?.profileUrl) {
        await serveOptimizedPosterResponse({
          rawUrl: person.profileUrl,
          preset: 'thumb',
          deliveryMode: ctx.posterDeliveryMode,
          allow302: true,
          req,
          res,
        });
        return true;
      }
      res.statusCode = 404;
      res.end();
      return true;
    }

    const found = findCloudTitleOrEpisode(allCloudTitles, rawId);
    if (found.title) {
      const isEpisodeReq = Boolean(found.episode && found.title.mediaType === 'tv' && rawId === found.episode.id);
      const epStill = isEpisodeReq ? found.episode?.stillPath || '' : '';
      const imgUrl =
        imgType === 'backdrop'
          ? found.title.backdrop || epStill || found.title.poster
          : epStill || found.title.poster || found.title.backdrop || '';
      if (imgUrl) {
        await serveOptimizedPosterResponse({
          rawUrl: imgUrl,
          preset: imgType === 'backdrop' || Boolean(epStill) ? 'backdrop' : 'thumb',
          deliveryMode: ctx.posterDeliveryMode,
          allow302: true,
          req,
          res,
        });
        return true;
      }
      // On-demand local 115 poster fallback when user opted into local NFO/poster reading
      if (found.title.localPosterPickCode && ctx.cookie115.trim()) {
        const pro = await resolve115ProDirectUrlReal({
          cookie: ctx.cookie115,
          pickCode: found.title.localPosterPickCode,
          userAgent: sanitizeClientUserAgent(typeof req.headers['user-agent'] === 'string' ? req.headers['user-agent'] : ''),
          cacheMin: ctx.strmCacheMin,
        });
        if (pro.ok && pro.url && isSafeRedirectCdnUrl(pro.url)) {
          res.statusCode = 302;
          res.setHeader('Location', pro.url);
          res.setHeader('Cache-Control', 'public, max-age=1800');
          res.end();
          return true;
        }
      }
      res.statusCode = 404;
      res.end();
      return true;
    }
  }

  // --------------------------------------------------------------------------
  // 3. Enforce Token Authentication for All Private Library & Playback Routes
  // --------------------------------------------------------------------------
  const token = parseEmbyAuthHeaderToken(req, urlObj);
  if (!isTokenAuthorized(token, ctx)) {
    sendStandaloneJson(req, res, 401, { error: 'Unauthorized: missing or invalid Emby token' });
    return true;
  }

  // Session logout
  if (/^\/sessions\/logout$/i.test(cleanPath) && method === 'POST') {
    const remaining = ctx.getSessions().filter((s) => s.token !== token);
    ctx.saveSessions(remaining);
    res.statusCode = 204;
    res.end();
    return true;
  }

  // System Info / Users / DisplayPreferences / Capabilities / BitrateTest
  if (/^\/system\/info$/i.test(cleanPath)) {
    sendStandaloneJson(req, res, 200, {
      ServerName: ctx.serverName || 'CloudSub Emby',
      Version: '4.8.10.0',
      ProductName: 'Emby Server',
      OperatingSystem: 'Linux',
      Id: ctx.serverId,
      CanSelfRestart: false,
      SupportsLibraryMonitor: false,
      WebSocketPortNumber: Number(urlObj.port || 8095),
    });
    return true;
  }

  if (/^\/users\/[^/?]+$/i.test(cleanPath) && method === 'GET') {
    sendStandaloneJson(req, res, 200, buildUserDto(ctx));
    return true;
  }
  if (/^\/users$/i.test(cleanPath) && method === 'GET') {
    sendStandaloneJson(req, res, 200, [buildUserDto(ctx)]);
    return true;
  }
  if (/^\/displaypreferences\/[^/?]+$/i.test(cleanPath)) {
    if (method === 'POST') {
      res.statusCode = 204;
      res.end();
      return true;
    }
    sendStandaloneJson(req, res, 200, {
      Id: 'usersettings',
      SortBy: 'SortName',
      SortOrder: 'Ascending',
      CustomPrefs: {},
    });
    return true;
  }
  if (/^\/sessions\/capabilities(?:\/full)?$/i.test(cleanPath) && method === 'POST') {
    res.statusCode = 204;
    res.end();
    return true;
  }
  if (/^\/sessions$/i.test(cleanPath) && method === 'GET') {
    sendStandaloneJson(req, res, 200, []);
    return true;
  }
  if (/^\/playback\/bitratetest$/i.test(cleanPath)) {
    const size = Math.min(2 * 1024 * 1024, Math.max(1024, Number(urlObj.searchParams.get('Size') || 65536)));
    res.statusCode = 200;
    res.setHeader('Content-Type', 'application/octet-stream');
    res.setHeader('Content-Length', String(size));
    res.end(Buffer.alloc(size));
    return true;
  }
  if (/^\/(?:localization|plugins|devices|scheduledtasks)/i.test(cleanPath)) {
    sendStandaloneJson(req, res, 200, []);
    return true;
  }

  const cloudTitles = ctx.getCloudTitles();
  const watchStates = ctx.getWatchStates();

  // --------------------------------------------------------------------------
  // 4. Views (115 Cloud Library Views + Enabled Virtual Discovery Views)
  // --------------------------------------------------------------------------
  if (/^\/users\/[^/?]+\/views$/i.test(cleanPath) && method === 'GET') {
    const items: Array<Record<string, unknown>> = [];
    const dynamicViews = buildDynamicCloudLibraryViews(cloudTitles);
    for (const v of dynamicViews) {
      items.push(buildCloudViewFolderDto(v, ctx.serverId, v.itemCount));
    }
    if (ctx.virtualLibsEnable) {
      const cat =
        params.virtualCatalog ||
        (await getVirtualLibraryCatalogCached({
          base: ctx.tmdbBase,
          apiKey: ctx.tmdbApiKey,
          sourceMode: ctx.virtualSource,
          fallbackItems: ctx.fallbackRankings,
          enabledViews: ctx.virtualLibs,
          maxPerView: ctx.virtualLibSize,
          refreshHours: ctx.virtualRefreshHours,
        }));
      const vCounts: Record<VirtualViewKey, number> = {
        movie: cat.views.movie.length,
        tv: cat.views.tv.length,
        anime: cat.views.anime.length,
        chinese: cat.views.chinese.length,
        top_rated: cat.views.top_rated.length,
        documentary: cat.views.documentary.length,
        upcoming: cat.views.upcoming.length,
      };
      items.push(...buildVirtualViewDtos(ctx.serverId, vCounts, ctx.virtualLibs));
    }
    sendStandaloneJson(req, res, 200, { Items: items, TotalRecordCount: items.length });
    return true;
  }

  // --------------------------------------------------------------------------
  // 5. Continue Watching (`Users/:uid/Items/Resume`)
  // --------------------------------------------------------------------------
  if (/^\/users\/[^/?]+\/items\/resume$/i.test(cleanPath) && method === 'GET') {
    const limit = Math.max(1, Math.min(50, Number(urlObj.searchParams.get('Limit') || 12)));
    const resumable = Object.values(watchStates)
      .filter((s) => !s.played && s.positionTicks > 0)
      .sort((a, b) => b.lastPlayedAt - a.lastPlayedAt);
    const items: Array<Record<string, unknown>> = [];
    for (const st of resumable) {
      const found = findCloudTitleOrEpisode(cloudTitles, st.itemId);
      if (found.title && found.episode) {
        items.push(
          found.title.mediaType === 'movie'
            ? buildCloudTitleDto(found.title, ctx.serverId, watchStates, token)
            : buildCloudEpisodeDto(found.title, found.episode, ctx.serverId, watchStates, token)
        );
      }
      if (items.length >= limit) break;
    }
    sendStandaloneJson(req, res, 200, { Items: items, TotalRecordCount: items.length });
    return true;
  }

  // --------------------------------------------------------------------------
  // 6. Latest Items (`Users/:uid/Items/Latest`) — returns BARE JSON ARRAY
  // --------------------------------------------------------------------------
  if (/^\/users\/[^/?]+\/items\/latest$/i.test(cleanPath) && method === 'GET') {
    const parentId = (urlObj.searchParams.get('ParentId') || '').trim();
    const limit = Math.max(1, Math.min(60, Number(urlObj.searchParams.get('Limit') || 20)));
    const view = resolveCloudViewById(cloudTitles, parentId);
    const list = view
      ? filterTitlesByCloudView(cloudTitles, view)
      : cloudTitles;
    const dtos = list
      .slice()
      .sort((a, b) => b.addedAt - a.addedAt)
      .slice(0, limit)
      .map((t) => buildCloudTitleDto(t, ctx.serverId, watchStates, token));
    sendStandaloneJson(req, res, 200, dtos);
    return true;
  }

  // --------------------------------------------------------------------------
  // 7. Cloud Item Direct Stream / Download (302 -> 115 CDN)
  // --------------------------------------------------------------------------
  const streamMatch = cleanPath.match(/^\/videos\/([^/?]+)\/(stream|original|master|main)(?:\.[^/?]+)?$/i);
  const dlMatch = !streamMatch ? cleanPath.match(/^\/items\/([^/?]+)\/download$/i) : null;
  if ((streamMatch || dlMatch) && (method === 'GET' || method === 'HEAD')) {
    const rawId = decodeURIComponent((streamMatch?.[1] || dlMatch?.[1] || '').trim());
    const mediaSourceId = (
      urlObj.searchParams.get('MediaSourceId') ||
      urlObj.searchParams.get('mediaSourceId') ||
      ''
    ).trim();
    const found = findCloudTitleOrEpisode(cloudTitles, rawId);
    if (found.episode && ctx.cookie115.trim()) {
      // Honor selected multi-version MediaSourceId ONLY if it matches an indexed version of this item
      let targetPickCode = found.episode.pickCode;
      if (mediaSourceId && found.episode.versions?.length) {
        const matchedVer = found.episode.versions.find(
          (v) => `cs_cloud_ep_${v.pickCode}` === mediaSourceId || v.pickCode === mediaSourceId
        );
        if (matchedVer) targetPickCode = matchedVer.pickCode;
      }
      const clientUa = sanitizeClientUserAgent(
        typeof req.headers['user-agent'] === 'string' ? req.headers['user-agent'] : ''
      );
      const pro = await resolve115ProDirectUrlReal({
        cookie: ctx.cookie115,
        pickCode: targetPickCode,
        userAgent: clientUa,
        cacheMin: ctx.strmCacheMin,
      });
      const resolvedUrl =
        pro.ok && pro.url
          ? pro.url
          : (
              await resolve115DirectUrlReal({
                cookie: ctx.cookie115,
                pickCode: targetPickCode,
                userAgent: clientUa,
                cacheMin: ctx.strmCacheMin,
              })
            ).url;
      if (resolvedUrl && isSafeRedirectCdnUrl(resolvedUrl)) {
        params.onRedirect302?.();
        res.statusCode = 302;
        res.setHeader('Location', resolvedUrl);
        res.setHeader('Cache-Control', 'no-store');
        res.end();
        return true;
      }
      sendStandaloneJson(req, res, 502, { error: '获取 115 直链失败，请检查 115 Cookie 是否有效' });
      return true;
    }
  }

  // External Subtitle 302 Stream: GET /Videos/:id/:mediaSourceId/Subtitles/:idx/Stream.:ext
  const subMatch = cleanPath.match(/^\/videos\/([^/?]+)\/([^/?]+)\/subtitles\/(\d+)\/stream\.([a-z0-9]+)$/i);
  if (subMatch && (method === 'GET' || method === 'HEAD')) {
    const rawId = decodeURIComponent(subMatch[1] || '');
    const mediaSourceId = decodeURIComponent(subMatch[2] || '');
    const streamIdx = Number(subMatch[3] || 0);
    const found = findCloudTitleOrEpisode(cloudTitles, rawId);
    let subList = found.episode?.subtitles || [];
    if (found.episode?.versions && found.episode.versions.length > 1 && mediaSourceId) {
      const matchedVer = found.episode.versions.find(
        (v) => `cs_cloud_ep_${v.pickCode}` === mediaSourceId || v.pickCode === mediaSourceId
      );
      if (matchedVer?.subtitles && matchedVer.subtitles.length > 0) {
        subList = matchedVer.subtitles;
      }
    }
    const sub = streamIdx >= 2 ? subList[streamIdx - 2] : undefined;
    if (sub && ctx.cookie115.trim()) {
      const clientUa = sanitizeClientUserAgent(
        typeof req.headers['user-agent'] === 'string' ? req.headers['user-agent'] : ''
      );
      const pro = await resolve115ProDirectUrlReal({
        cookie: ctx.cookie115,
        pickCode: sub.pickCode,
        userAgent: clientUa,
        cacheMin: ctx.strmCacheMin,
      });
      const subUrl =
        pro.ok && pro.url
          ? pro.url
          : (
              await resolve115DirectUrlReal({
                cookie: ctx.cookie115,
                pickCode: sub.pickCode,
                userAgent: clientUa,
                cacheMin: ctx.strmCacheMin,
              })
            ).url;
      if (subUrl && isSafeRedirectCdnUrl(subUrl)) {
        res.statusCode = 302;
        res.setHeader('Location', subUrl);
        res.setHeader('Cache-Control', 'no-store');
        res.end();
        return true;
      }
    }
    res.statusCode = 404;
    res.end();
    return true;
  }

  // --------------------------------------------------------------------------
  // 8. PlaybackInfo for Cloud Items (Multi-Version MediaSources + Real Duration Probe)
  // --------------------------------------------------------------------------
  const pbMatch = cleanPath.match(/^\/items\/([^/?]+)\/playbackinfo$/i);
  if (pbMatch) {
    const rawId = decodeURIComponent(pbMatch[1] || '');
    const found = findCloudTitleOrEpisode(cloudTitles, rawId);
    if (found.title && found.episode) {
      // Fast on-demand real duration/resolution probe from 115 /files/video (bounded at 1.8s, cached)
      if (!found.episode.durationSec && ctx.cookie115.trim()) {
        try {
          const probe = await Promise.race([
            resolve115VideoPlayReal({
              cookie: ctx.cookie115,
              pickCode: found.episode.pickCode,
              cacheMin: ctx.strmCacheMin,
            }),
            new Promise<null>((resolve) => setTimeout(() => resolve(null), 1800)),
          ]);
          if (probe && (probe.durationSec || probe.width || probe.height)) {
            if (probe.durationSec) found.episode.durationSec = probe.durationSec;
            if (probe.width) found.episode.width = probe.width;
            if (probe.height) found.episode.height = probe.height;
            ctx.saveCloudTitles?.(cloudTitles);
          }
        } catch (err) {
          // Non-fatal: filename inference still provides codec/HDR/res, but log 115 probe or cloud title persist failures.
          console.warn(`[CloudSub:embyStandalone] 115 video probe or cloud title save failed (pickCode=${found.episode.pickCode}):`, err);
        }
      }
      const defaultMin = found.title.mediaType === 'movie' ? 115 : 45;
      sendStandaloneJson(req, res, 200, {
        MediaSources: buildCloudMediaSourcesForItem(
          rawId,
          found.episode,
          found.episode.fileName,
          token,
          defaultMin
        ),
        PlaySessionId: `cs_cplay_${Date.now().toString(36)}`,
      });
      return true;
    }
  }

  // --------------------------------------------------------------------------
  // 9. Seasons / Episodes / NextUp for Cloud Series
  // --------------------------------------------------------------------------
  const seasonsMatch = cleanPath.match(/^\/shows\/([^/?]+)\/seasons$/i);
  if (seasonsMatch && method === 'GET') {
    const rawId = decodeURIComponent(seasonsMatch[1] || '');
    const found = findCloudTitleOrEpisode(cloudTitles, rawId);
    if (found.title) {
      const seasons = buildCloudSeasonDtos(found.title, ctx.serverId);
      sendStandaloneJson(req, res, 200, { Items: seasons, TotalRecordCount: seasons.length });
      return true;
    }
  }

  const epsMatch = cleanPath.match(/^\/shows\/([^/?]+)\/episodes$/i);
  if (epsMatch && method === 'GET') {
    const rawId = decodeURIComponent(epsMatch[1] || '');
    const found = findCloudTitleOrEpisode(cloudTitles, rawId);
    if (found.title) {
      const seasonParam = urlObj.searchParams.get('Season');
      const seasonIdParam = urlObj.searchParams.get('SeasonId') || '';
      let filterSeason: number | null = null;
      if (seasonParam !== null && seasonParam !== '') filterSeason = Number(seasonParam);
      else if (seasonIdParam.startsWith('cs_cloud_season_')) {
        const idx = seasonIdParam.lastIndexOf('_');
        if (idx > 0) filterSeason = Number(seasonIdParam.slice(idx + 1));
      }
      const targetSeasons =
        filterSeason !== null
          ? [filterSeason]
          : Array.from(new Set(found.title.episodes.map((e) => e.seasonNumber))).slice(0, 2);
      for (const sNum of targetSeasons) {
        await hydrateSeasonEpisodesOnDemand(found.title, sNum, ctx, cloudTitles);
      }
      const eps = found.title.episodes
        .filter((e) => filterSeason === null || e.seasonNumber === filterSeason)
        .map((e) => buildCloudEpisodeDto(found.title!, e, ctx.serverId, watchStates, token));
      sendStandaloneJson(req, res, 200, { Items: eps, TotalRecordCount: eps.length });
      return true;
    }
  }

  if (/^\/shows\/nextup$/i.test(cleanPath) && method === 'GET') {
    const seriesId = (urlObj.searchParams.get('SeriesId') || '').trim();
    const limit = Math.max(1, Math.min(30, Number(urlObj.searchParams.get('Limit') || 12)));
    const pool = seriesId ? cloudTitles.filter((t) => t.id === seriesId) : cloudTitles.filter((t) => t.mediaType === 'tv');
    const items: Array<Record<string, unknown>> = [];
    for (const t of pool) {
      const nextEp = t.episodes.find((ep) => !watchStates[ep.id]?.played) || t.episodes[0];
      if (nextEp) items.push(buildCloudEpisodeDto(t, nextEp, ctx.serverId, watchStates, token));
      if (items.length >= limit) break;
    }
    sendStandaloneJson(req, res, 200, { Items: items, TotalRecordCount: items.length });
    return true;
  }

  // --------------------------------------------------------------------------
  // 10. Search Hints (Universal Fuzzy: 115 Cloud Library + Virtual Discovery)
  // --------------------------------------------------------------------------
  if (/^\/search\/hints$/i.test(cleanPath) && method === 'GET') {
    const kw = (urlObj.searchParams.get('SearchTerm') || urlObj.searchParams.get('searchTerm') || '')
      .replace(/^@+/, '')
      .trim();
    const limit = Math.max(1, Math.min(50, Number(urlObj.searchParams.get('Limit') || 24)));
    const hints: Array<Record<string, unknown>> = [];
    const existingDtos: Array<Record<string, unknown>> = [];

    if (kw && hasFuzzyMinimumQuery(kw)) {
      const scoredCloud = cloudTitles
        .map((t) => ({
          t,
          score: scoreMediaFuzzyMatch(kw, {
            title: t.title,
            aliases: t.aliases,
            year: t.year,
            genres: t.genres,
            actors: t.actors,
            overview: t.overview,
            folderPath: t.folderPath,
          }),
        }))
        .filter((x) => x.score >= 45)
        .sort((a, b) => b.score - a.score || b.t.addedAt - a.t.addedAt);

      for (const { t } of scoredCloud) {
        existingDtos.push({
          Name: t.title,
          ProductionYear: Number(t.year) || undefined,
          ProviderIds: t.tmdbId ? { Tmdb: String(t.tmdbId) } : {},
        });
        hints.push({
          ItemId: t.id,
          Id: t.id,
          Name: t.title,
          Type: t.mediaType === 'movie' ? 'Movie' : 'Series',
          ProductionYear: /^\d{4}$/.test(t.year) ? Number(t.year) : undefined,
          PrimaryImageTag: t.poster ? `c_${stableIdHash(t.poster).slice(0, 8)}` : undefined,
          MediaType: t.mediaType === 'movie' ? 'Video' : undefined,
          RunTimeTicks: (t.mediaType === 'movie' ? 115 : 45) * 60 * 10_000_000,
        });
      }

      const vResults = await searchTmdbForVirtualCached({
        base: ctx.tmdbBase,
        apiKey: ctx.tmdbApiKey,
        kw,
        kind: 'multi',
        localPool: ctx.fallbackRankings,
      });
      const fresh = filterNewVirtualCandidates({
        tmdbItems: vResults,
        existingEmbyItems: existingDtos,
        limit: Math.max(6, limit - hints.length),
      });
      for (const v of fresh) {
        hints.push(buildEmbySearchHintDto(v, ctx.serverId, Boolean(ctx.isSubscribed?.(v.tmdb_id, v.media_type))));
      }
    }

    const finalHints = hints.slice(0, limit);
    sendStandaloneJson(req, res, 200, { SearchHints: finalHints, TotalRecordCount: finalHints.length });
    return true;
  }

  // --------------------------------------------------------------------------
  // 11. Single Item Detail & Items List Query
  // --------------------------------------------------------------------------
  const detailMatch = cleanPath.match(/^\/users\/[^/?]+\/items\/([^/?]+)$/i);
  if (detailMatch && method === 'GET') {
    const rawId = decodeURIComponent(detailMatch[1] || '');
    const view = resolveCloudViewById(cloudTitles, rawId);
    if (view) {
      sendStandaloneJson(req, res, 200, buildCloudViewFolderDto(view, ctx.serverId, view.itemCount));
      return true;
    }
    if (rawId.startsWith('cs_person_')) {
      const person = findCloudPersonAcrossTitles(cloudTitles, rawId);
      if (person) {
        sendStandaloneJson(req, res, 200, {
          Name: person.name,
          Id: person.id,
          ServerId: ctx.serverId,
          Type: 'Person',
          ImageTags: person.profileUrl
            ? { Primary: `p_${stableIdHash(person.profileUrl).slice(0, 8)}` }
            : {},
        });
        return true;
      }
    }
    const found = findCloudTitleOrEpisode(cloudTitles, rawId);
    if (found.title) {
      if (found.seasonNumber !== undefined) {
        const seasons = buildCloudSeasonDtos(found.title, ctx.serverId);
        const s = seasons.find((x) => x.IndexNumber === found.seasonNumber);
        if (s) {
          sendStandaloneJson(req, res, 200, s);
          return true;
        }
      }
      if (found.episode && found.title.mediaType === 'tv' && rawId === found.episode.id) {
        await hydrateSeasonEpisodesOnDemand(found.title, found.episode.seasonNumber, ctx, cloudTitles);
        sendStandaloneJson(req, res, 200, buildCloudEpisodeDto(found.title, found.episode, ctx.serverId, watchStates, token));
        return true;
      }
      await hydrateTitlePeopleOnDemand(found.title, ctx, cloudTitles);
      sendStandaloneJson(req, res, 200, buildCloudTitleDto(found.title, ctx.serverId, watchStates, token));
      return true;
    }
  }

  if (/^\/(?:users\/[^/?]+\/)?items$/i.test(cleanPath) && method === 'GET') {
    const parentId = (urlObj.searchParams.get('ParentId') || '').trim();
    const idsParam = (urlObj.searchParams.get('Ids') || '').trim();
    const includeTypes = (urlObj.searchParams.get('IncludeItemTypes') || '')
      .split(',')
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean);
    const rawSearchTerm = (
      urlObj.searchParams.get('SearchTerm') ||
      urlObj.searchParams.get('searchTerm') ||
      ''
    )
      .replace(/^@+/, '')
      .trim();
    const filtersSet = new Set(
      (urlObj.searchParams.get('Filters') || '')
        .split(',')
        .map((s) => s.trim().toLowerCase())
        .filter(Boolean)
    );
    const isFav = urlObj.searchParams.get('IsFavorite') === 'true' || filtersSet.has('isfavorite');
    const wantUnplayed = filtersSet.has('isunplayed') || urlObj.searchParams.get('IsPlayed') === 'false';
    const wantPlayed = filtersSet.has('isplayed') || urlObj.searchParams.get('IsPlayed') === 'true';
    const genreFilter = (urlObj.searchParams.get('Genres') || '').trim().toLowerCase();
    const yearsFilter = (urlObj.searchParams.get('Years') || '').trim();
    const sortBy = (urlObj.searchParams.get('SortBy') || '').toLowerCase();
    const asc = (urlObj.searchParams.get('SortOrder') || 'Descending').toLowerCase() === 'ascending';
    const startIndex = Math.max(0, Number(urlObj.searchParams.get('StartIndex') || 0));
    const limit = Math.max(1, Math.min(200, Number(urlObj.searchParams.get('Limit') || 60)));

    if (idsParam) {
      const ids = idsParam.split(',').map((s) => s.trim()).filter(Boolean);
      const out: Array<Record<string, unknown>> = [];
      for (const id of ids) {
        const found = findCloudTitleOrEpisode(cloudTitles, id);
        if (found.title) {
          if (found.episode && found.title.mediaType === 'tv' && id === found.episode.id) {
            out.push(buildCloudEpisodeDto(found.title, found.episode, ctx.serverId, watchStates, token));
          } else {
            out.push(buildCloudTitleDto(found.title, ctx.serverId, watchStates, token));
          }
        }
      }
      sendStandaloneJson(req, res, 200, { Items: out, TotalRecordCount: out.length });
      return true;
    }

    let list = [...cloudTitles];
    const view = resolveCloudViewById(cloudTitles, parentId);
    if (view) {
      list = filterTitlesByCloudView(list, view);
    } else if (parentId) {
      // Check if ParentId is a Series or Season
      const found = findCloudTitleOrEpisode(cloudTitles, parentId);
      if (found.title && found.title.mediaType === 'tv') {
        if (found.seasonNumber !== undefined) {
          await hydrateSeasonEpisodesOnDemand(found.title, found.seasonNumber, ctx, cloudTitles);
          const eps = found.title.episodes
            .filter((e) => e.seasonNumber === found.seasonNumber)
            .map((e) => buildCloudEpisodeDto(found.title!, e, ctx.serverId, watchStates, token));
          sendStandaloneJson(req, res, 200, { Items: eps, TotalRecordCount: eps.length });
          return true;
        }
        const seasons = buildCloudSeasonDtos(found.title, ctx.serverId);
        sendStandaloneJson(req, res, 200, { Items: seasons, TotalRecordCount: seasons.length });
        return true;
      }
    }

    const personIdsParam = (urlObj.searchParams.get('PersonIds') || '').trim();
    const personNameParam = (urlObj.searchParams.get('Person') || '').trim().toLowerCase();
    if (personIdsParam || personNameParam) {
      const wantedIds = new Set(
        personIdsParam
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean)
      );
      list = list.filter((t) => {
        const people = resolveTitlePeople(t);
        if (wantedIds.size > 0 && people.some((p) => wantedIds.has(p.id))) return true;
        if (personNameParam && people.some((p) => p.name.toLowerCase() === personNameParam)) return true;
        return false;
      });
    }

    if (includeTypes.length > 0) {
      list = list.filter((t) => {
        const embyType = t.mediaType === 'movie' ? 'movie' : 'series';
        return includeTypes.includes(embyType);
      });
    }

    let searchScoreMap: Map<string, number> | null = null;
    if (rawSearchTerm) {
      searchScoreMap = new Map<string, number>();
      list = list.filter((t) => {
        const sc = scoreMediaFuzzyMatch(rawSearchTerm, {
          title: t.title,
          aliases: t.aliases,
          year: t.year,
          genres: t.genres,
          actors: t.actors,
          overview: t.overview,
          folderPath: t.folderPath,
        });
        if (sc >= 45) {
          searchScoreMap!.set(t.id, sc);
          return true;
        }
        return false;
      });
    }
    if (isFav) {
      list = list.filter((t) => Boolean(watchStates[t.id]?.isFavorite));
    }
    if (wantUnplayed) {
      list = list.filter((t) => {
        if (t.mediaType === 'movie') {
          const ep = t.episodes[0];
          return !watchStates[t.id]?.played && !(ep && watchStates[ep.id]?.played);
        }
        return t.episodes.some((ep) => !watchStates[ep.id]?.played);
      });
    } else if (wantPlayed) {
      list = list.filter((t) => {
        if (t.mediaType === 'movie') {
          const ep = t.episodes[0];
          return Boolean(watchStates[t.id]?.played || (ep && watchStates[ep.id]?.played));
        }
        return t.episodes.length > 0 && t.episodes.every((ep) => Boolean(watchStates[ep.id]?.played));
      });
    }
    if (genreFilter) {
      const wanted = genreFilter.split(/[|,]/).map((s) => s.trim()).filter(Boolean);
      list = list.filter((t) => t.genres.some((g) => wanted.includes(g.toLowerCase())));
    }
    if (yearsFilter) {
      const yrs = new Set(yearsFilter.split(',').map((s) => s.trim()));
      list = list.filter((t) => t.year && yrs.has(t.year));
    }

    if (searchScoreMap) {
      list.sort((a, b) => (searchScoreMap!.get(b.id) || 0) - (searchScoreMap!.get(a.id) || 0));
    } else if (sortBy.includes('sortname') || sortBy.includes('name')) {
      list.sort((a, b) =>
        asc ? a.title.localeCompare(b.title, 'zh-CN') : b.title.localeCompare(a.title, 'zh-CN')
      );
    } else if (sortBy.includes('communityrating')) {
      list.sort((a, b) => (asc ? a.vote - b.vote : b.vote - a.vote));
    } else if (sortBy.includes('productionyear') || sortBy.includes('premieredate')) {
      list.sort((a, b) => (asc ? (Number(a.year) || 0) - (Number(b.year) || 0) : (Number(b.year) || 0) - (Number(a.year) || 0)));
    } else {
      list.sort((a, b) => (asc ? a.addedAt - b.addedAt : b.addedAt - a.addedAt));
    }

    const cloudDtos = list.map((t) => buildCloudTitleDto(t, ctx.serverId, watchStates, token));

    // When performing a global search via `Items?SearchTerm=...` (used by Infuse/VidHub/SenPlayer/Yamby),
    // merge universal fuzzy virtual discovery candidates right after local 115 Cloud Library matches!
    let mergedDtos = cloudDtos;
    if (rawSearchTerm && !parentId && startIndex === 0 && hasFuzzyMinimumQuery(rawSearchTerm)) {
      const wantMovie = includeTypes.length === 0 || includeTypes.includes('movie');
      const wantSeries = includeTypes.length === 0 || includeTypes.includes('series');
      if (wantMovie || wantSeries) {
        const searchKind: 'multi' | 'movie' | 'tv' =
          wantMovie && wantSeries ? 'multi' : wantMovie ? 'movie' : 'tv';
        const allowedTypes = new Set<MediaType>();
        if (wantMovie) allowedTypes.add('movie');
        if (wantSeries) allowedTypes.add('tv');

        const vResults = await searchTmdbForVirtualCached({
          base: ctx.tmdbBase,
          apiKey: ctx.tmdbApiKey,
          kw: rawSearchTerm,
          kind: searchKind,
          localPool: ctx.fallbackRankings,
        });
        const fresh = filterNewVirtualCandidates({
          tmdbItems: vResults,
          existingEmbyItems: cloudDtos,
          allowedTypes,
          limit: 10,
        });
        const virtualDtos = fresh.map((item) => {
          const subInfo = ctx.getSubscriptionInfo
            ? ctx.getSubscriptionInfo(item.tmdb_id, item.media_type)
            : { subscribed: Boolean(ctx.isSubscribed?.(item.tmdb_id, item.media_type)) };
          return buildEmbyBaseItemDto({
            item,
            serverId: ctx.serverId,
            alreadySubscribed: subInfo.subscribed,
            subSource: subInfo.subSource,
          });
        });
        mergedDtos = [...cloudDtos, ...virtualDtos];
      }
    }

    const total = mergedDtos.length;
    const sliced = mergedDtos.slice(startIndex, startIndex + limit);
    sendStandaloneJson(req, res, 200, { Items: sliced, TotalRecordCount: total });
    return true;
  }

  // Genres & Years for Cloud Views
  if (/^\/genres$/i.test(cleanPath) && method === 'GET') {
    const parentId = (urlObj.searchParams.get('ParentId') || '').trim();
    const view = resolveCloudViewById(cloudTitles, parentId);
    const pool = view ? filterTitlesByCloudView(cloudTitles, view) : cloudTitles;
    const counts = new Map<string, number>();
    for (const t of pool) {
      for (const g of t.genres || []) counts.set(g, (counts.get(g) || 0) + 1);
    }
    const items = Array.from(counts.entries())
      .sort((a, b) => b[1] - a[1])
      .map(([name, count], idx) => ({
        Name: name,
        Id: `cs_cgenre_${idx + 1}_${encodeURIComponent(name)}`,
        ServerId: ctx.serverId,
        Type: 'Genre',
        ChildCount: count,
      }));
    sendStandaloneJson(req, res, 200, { Items: items, TotalRecordCount: items.length });
    return true;
  }

  // Persons listing & single person lookup (supports cast wall click-through in Emby clients)
  const personNameRoute = cleanPath.match(/^\/persons\/([^/?]+)$/i);
  if (personNameRoute && method === 'GET') {
    const rawName = decodeURIComponent(personNameRoute[1] || '').trim();
    const person = findCloudPersonAcrossTitles(cloudTitles, rawName);
    if (person) {
      sendStandaloneJson(req, res, 200, {
        Name: person.name,
        Id: person.id,
        ServerId: ctx.serverId,
        Type: 'Person',
        ImageTags: person.profileUrl
          ? { Primary: `p_${stableIdHash(person.profileUrl).slice(0, 8)}` }
          : {},
      });
      return true;
    }
    sendStandaloneJson(req, res, 404, { error: 'Person not found' });
    return true;
  }

  if (/^\/persons$/i.test(cleanPath) && method === 'GET') {
    const limit = Math.max(1, Math.min(100, Number(urlObj.searchParams.get('Limit') || 40)));
    const searchTerm = (urlObj.searchParams.get('SearchTerm') || '').trim().toLowerCase();
    const personMap = new Map<string, { person: CloudMediaPerson; count: number }>();
    for (const t of cloudTitles) {
      for (const p of resolveTitlePeople(t)) {
        if (searchTerm && !p.name.toLowerCase().includes(searchTerm)) continue;
        const cur = personMap.get(p.id);
        if (!cur) {
          personMap.set(p.id, { person: p, count: 1 });
        } else {
          cur.count += 1;
          if (!cur.person.profileUrl && p.profileUrl) cur.person = p;
        }
      }
    }
    const items = Array.from(personMap.values())
      .sort((a, b) => b.count - a.count)
      .slice(0, limit)
      .map(({ person, count }) => ({
        Name: person.name,
        Id: person.id,
        ServerId: ctx.serverId,
        Type: 'Person',
        ChildCount: count,
        ImageTags: person.profileUrl
          ? { Primary: `p_${stableIdHash(person.profileUrl).slice(0, 8)}` }
          : {},
      }));
    sendStandaloneJson(req, res, 200, { Items: items, TotalRecordCount: items.length });
    return true;
  }

  // --------------------------------------------------------------------------
  // 12. Watch Progress, Played & Favorite Mutations (Persisted in SQLite)
  // --------------------------------------------------------------------------
  const playEvtMatch = cleanPath.match(/^\/sessions\/playing(?:\/(progress|stopped))?$/i);
  if (playEvtMatch && method === 'POST') {
    const body = await readJsonBody(req);
    const itemId = String(body.ItemId || (body.Item as { Id?: string } | undefined)?.Id || '').trim();
    const posTicks = Math.max(0, Number(body.PositionTicks || 0));
    const runtimeTicks = Math.max(
      0,
      Number(body.RunTimeTicks || (body.Item as { RunTimeTicks?: number } | undefined)?.RunTimeTicks || 0)
    );
    if (itemId) {
      const isComplete = runtimeTicks > 0 && posTicks / runtimeTicks >= 0.9;
      const prev = watchStates[itemId];
      ctx.saveWatchState(itemId, {
        positionTicks: isComplete ? 0 : posTicks,
        runtimeTicks: runtimeTicks || prev?.runtimeTicks || 0,
        played: isComplete ? true : Boolean(prev?.played),
        playCount: isComplete ? (prev?.playCount || 0) + 1 : prev?.playCount || 0,
        lastPlayedAt: Math.floor(Date.now() / 1000),
      });
    }
    res.statusCode = 204;
    res.end();
    return true;
  }

  const playedMatch = cleanPath.match(/^\/users\/[^/?]+\/playeditems\/([^/?]+)$/i);
  if (playedMatch && (method === 'POST' || method === 'DELETE')) {
    const itemId = decodeURIComponent(playedMatch[1] || '');
    const wantPlayed = method === 'POST';
    const updated = ctx.saveWatchState(itemId, {
      played: wantPlayed,
      positionTicks: wantPlayed ? 0 : watchStates[itemId]?.positionTicks || 0,
      playCount: wantPlayed ? Math.max(1, (watchStates[itemId]?.playCount || 0) + 1) : 0,
      lastPlayedAt: Math.floor(Date.now() / 1000),
    });
    sendStandaloneJson(req, res, 200, buildCloudUserData(updated));
    return true;
  }

  const favMatch = cleanPath.match(/^\/users\/[^/?]+\/favoriteitems\/([^/?]+)$/i);
  if (favMatch && (method === 'POST' || method === 'DELETE')) {
    const itemId = decodeURIComponent(favMatch[1] || '');
    const wantFav = method === 'POST';
    const updated = ctx.saveWatchState(itemId, { isFavorite: wantFav });
    sendStandaloneJson(req, res, 200, buildCloudUserData(updated));
    return true;
  }

  // Smart Similar ("猜你喜欢") recommendations based on shared genres, people, category & decade
  const similarMatch = cleanPath.match(/^\/(?:users\/[^/?]+\/)?items\/([^/?]+)\/similar$/i);
  if (similarMatch && method === 'GET') {
    const rawId = decodeURIComponent(similarMatch[1] || '');
    const limit = Math.max(1, Math.min(30, Number(urlObj.searchParams.get('Limit') || 12)));
    const found = findCloudTitleOrEpisode(cloudTitles, rawId);
    if (found.title) {
      const recs = findSimilarCloudTitles(found.title, cloudTitles, limit).map((t) =>
        buildCloudTitleDto(t, ctx.serverId, watchStates, token)
      );
      sendStandaloneJson(req, res, 200, { Items: recs, TotalRecordCount: recs.length });
      return true;
    }
    sendStandaloneJson(req, res, 200, { Items: [], TotalRecordCount: 0 });
    return true;
  }

  // Aux endpoints (ThemeMedia, Intros, SpecialFeatures, LocalTrailers, Ancestors)
  if (
    /^\/(?:users\/[^/?]+\/)?items\/[^/?]+\/(thememedia|themesongs|themevideos|specialfeatures|intros|localtrailers|criticreviews|ancestors)$/i.test(
      cleanPath
    )
  ) {
    if (cleanPath.toLowerCase().endsWith('/thememedia')) {
      sendStandaloneJson(req, res, 200, {
        ThemeVideosResult: { Items: [], TotalRecordCount: 0 },
        ThemeSongsResult: { Items: [], TotalRecordCount: 0 },
        SoundtrackSongsResult: { Items: [], TotalRecordCount: 0 },
      });
      return true;
    }
    if (cleanPath.toLowerCase().endsWith('/ancestors')) {
      sendStandaloneJson(req, res, 200, []);
      return true;
    }
    sendStandaloneJson(req, res, 200, { Items: [], TotalRecordCount: 0 });
    return true;
  }

  // Graceful fallback for unimplemented optional Emby client probes
  sendStandaloneJson(req, res, 200, { Items: [], TotalRecordCount: 0 });
  return true;
}

// ============================================================================
// Standalone Emby RFC 6455 WebSocket KeepAlive Heartbeat (`/embywebsocket`, `/socket`)
// ============================================================================
const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

function buildWsFrame(opcode: number, payload: Buffer): Buffer {
  const len = payload.length;
  let header: Buffer;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payload]);
}

function sendWsText(socket: net.Socket, obj: unknown): void {
  if (socket.destroyed || !socket.writable) return;
  try {
    const payload = Buffer.from(JSON.stringify(obj), 'utf8');
    socket.write(buildWsFrame(0x1, payload));
  } catch {
    // Safe to ignore: client WebSocket may close between writability check and socket.write().
  }
}

/**
 * Zero-dependency RFC 6455 WebSocket handler for Standalone Emby clients
 * (Emby Web, Yamby, SenPlayer, Hills, etc.) connecting to `/embywebsocket` or `/socket`.
 * Prevents constant client WebSocket reconnect loops and responds to Ping / KeepAlive frames.
 */
export function handleStandaloneEmbyWebSocketUpgrade(params: {
  req: IncomingMessage;
  socket: net.Socket;
  head: Buffer;
  ctx: StandaloneEmbyContext;
}): boolean {
  const { req, socket, ctx } = params;
  const rawUrl = req.url || '/';
  let urlObj: URL;
  try {
    urlObj = new URL(rawUrl, 'http://127.0.0.1');
  } catch {
    socket.write('HTTP/1.1 400 Bad Request\r\n\r\n');
    socket.destroy();
    return false;
  }

  const wsKey = String(req.headers['sec-websocket-key'] || '').trim();
  const upgradeHdr = String(req.headers.upgrade || '').toLowerCase();
  if (!wsKey || upgradeHdr !== 'websocket') {
    socket.write('HTTP/1.1 400 Bad Request\r\n\r\n');
    socket.destroy();
    return false;
  }

  const authorized = isStandaloneRequestAuthorized(req, urlObj, ctx);
  if (!authorized) {
    socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
    socket.destroy();
    return false;
  }

  const acceptKey = crypto
    .createHash('sha1')
    .update(wsKey + WS_GUID)
    .digest('base64');

  const responseHeaders = [
    'HTTP/1.1 101 Switching Protocols',
    'Upgrade: websocket',
    'Connection: Upgrade',
    `Sec-WebSocket-Accept: ${acceptKey}`,
    '',
    '',
  ].join('\r\n');

  socket.write(responseHeaders);
  socket.setNoDelay(true);
  socket.setKeepAlive(true, 30_000);

  // Inform Emby client of keepalive cadence immediately
  sendWsText(socket, { MessageType: 'ForceKeepAlive', Data: 60 });

  let rxBuf = Buffer.alloc(0);
  const keepAliveTimer = setInterval(() => {
    if (socket.destroyed || !socket.writable) {
      clearInterval(keepAliveTimer);
      return;
    }
    sendWsText(socket, { MessageType: 'KeepAlive' });
  }, 45_000);
  if (typeof keepAliveTimer.unref === 'function') keepAliveTimer.unref();

  const cleanup = () => {
    clearInterval(keepAliveTimer);
    if (!socket.destroyed) socket.destroy();
  };

  socket.on('error', cleanup);
  socket.on('close', () => clearInterval(keepAliveTimer));

  const processFrames = () => {
    while (rxBuf.length >= 2) {
      const b0 = rxBuf[0];
      const b1 = rxBuf[1];
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let payloadLen = b1 & 0x7f;
      let offset = 2;

      if (payloadLen === 126) {
        if (rxBuf.length < 4) return;
        payloadLen = rxBuf.readUInt16BE(2);
        offset = 4;
      } else if (payloadLen === 127) {
        if (rxBuf.length < 10) return;
        const bigLen = rxBuf.readBigUInt64BE(2);
        if (bigLen > BigInt(256 * 1024)) {
          cleanup();
          return;
        }
        payloadLen = Number(bigLen);
        offset = 10;
      }

      if (payloadLen > 256 * 1024) {
        cleanup();
        return;
      }

      const maskLen = masked ? 4 : 0;
      if (rxBuf.length < offset + maskLen + payloadLen) return;

      const maskKey = masked ? rxBuf.subarray(offset, offset + 4) : null;
      offset += maskLen;
      const payload = Buffer.from(rxBuf.subarray(offset, offset + payloadLen));
      rxBuf = rxBuf.subarray(offset + payloadLen);

      if (maskKey) {
        for (let i = 0; i < payload.length; i += 1) {
          payload[i] ^= maskKey[i % 4];
        }
      }

      if (opcode === 0x8) {
        // Close frame
        try {
          socket.write(buildWsFrame(0x8, Buffer.alloc(0)));
        } catch {
          // Safe to ignore: best-effort Close ack frame; socket may already be closed and cleanup() runs immediately below.
        }
        cleanup();
        return;
      } else if (opcode === 0x9) {
        // Ping -> Pong
        try {
          socket.write(buildWsFrame(0xa, payload));
        } catch {
          // Safe to ignore: best-effort Pong response; socket may already be closed or closing.
        }
      } else if (opcode === 0x1) {
        // Text JSON message (e.g., {"MessageType":"KeepAlive"} or {"MessageType":"SessionsStart"})
        try {
          const msg = JSON.parse(payload.toString('utf8')) as { MessageType?: string };
          if (msg?.MessageType === 'KeepAlive') {
            sendWsText(socket, { MessageType: 'KeepAlive' });
          }
        } catch {
          // Safe to ignore: non-JSON text frames are ignored by this lightweight KeepAlive WebSocket handler.
        }
      }
    }
  };

  socket.on('data', (chunk: Buffer) => {
    if (rxBuf.length + chunk.length > 512 * 1024) {
      cleanup();
      return;
    }
    rxBuf = Buffer.concat([rxBuf, chunk]);
    processFrames();
  });

  if (params.head && params.head.length > 0) {
    rxBuf = Buffer.concat([rxBuf, params.head]);
    processFrames();
  }

  return true;
}

