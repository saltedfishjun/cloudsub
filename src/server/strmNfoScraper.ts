/**
 * Local STRM Sidecar Metadata & Artwork Scraper (Emby / Kodi NFO Compatible).
 *
 * Designed specifically for Emby Reverse Proxy (`proxy_302`) + Local STRM workflows:
 * - Writes standard `tvshow.nfo`, `season.nfo`, `<episode>.nfo`, `<movie>.nfo` and
 *   artwork (`poster.jpg`, `fanart.jpg`, `seasonXX-poster.jpg`, `<episode>-thumb.jpg`)
 *   exclusively inside the local STRM directory (NEVER modifies 115 cloud storage).
 * - Full support for TMDB Episode Groups (`/tv/episode_group/{id}`) with automatic
 *   `zh-CN` episode title/overview backfill from original seasons — solving shows like
 *   《灵笼》 where Emby's built-in TMDB scraper cannot follow Episode Group ordering.
 * - Supports both full-library scraping and per-show targeted scraping with optional
 *   `<lockdata>true</lockdata>` so Emby does not overwrite episode-group metadata.
 */

import fs from 'node:fs';
import path from 'node:path';
import type { MediaType, Subscription } from '../types/cloudsub.ts';
import { extractTmdbEpisodeGroupId, smartResolveTmdbCandidate } from './drivers.ts';
import { cleanTitleForDiscovery, computeTitleSimilarityFast, normalizeText } from './matcher.ts';
import { extractEpisodeKeyFromMediaName } from './strm.ts';
import { buildTmdbImageUrl, tmdbFetch } from './tmdbHttp.ts';

const SEASON_FOLDER_RE =
  /^(?:season\s*\d+|s\s*\d{1,2}|specials?|sp|ova|oad|第\s*[0-9一二三四五六七八九十]+\s*[季部]|年番\s*\d+)$/i;

const KNOWN_CATEGORY_DIR_RE =
  /^(?:华语电影|欧美电影|外语电影|日韩电影|动画电影|其他电影|国产剧|欧美剧|日韩剧|海外剧|其他剧集|国产动画|日本动漫|欧美动画|其他动画|华语纪录片|海外纪录片|电影|剧集|电视剧|动漫|动画|纪录片|综艺|tv|movies?|anime|shows?)$/i;

const SPECIAL_GROUP_NAME_RE = /^(?:specials?|sp|ova|oad|特别篇|番外|特典|前瞻|预告|花絮)$/i;
const CJK_CHAR_RE = /[\u4e00-\u9fff]/;

export type StrmNfoMode = 'off' | 'episode_group_only' | 'all';

export interface NfoActor {
  name: string;
  role?: string;
  order?: number;
  thumb?: string;
}

export interface NfoSeasonMeta {
  seasonNumber: number;
  name: string;
  overview: string;
  aired: string;
  posterPath: string;
}

export interface NfoEpisodeMeta {
  tmdbEpisodeId?: number;
  seasonNumber: number;
  episodeNumber: number;
  title: string;
  overview: string;
  aired: string;
  rating: number;
  runtime: number;
  stillPath: string;
  origSeason?: number;
  origEpisode?: number;
}

export interface NfoTvShowMeta {
  tmdbId: number;
  imdbId: string;
  tvdbId: string;
  title: string;
  originalTitle: string;
  overview: string;
  premiered: string;
  year: string;
  rating: number;
  genres: string[];
  studios: string[];
  actors: NfoActor[];
  posterPath: string;
  backdropPath: string;
  episodeGroupId?: string;
  episodeGroupName?: string;
  seasons: Map<number, NfoSeasonMeta>;
  episodes: Map<string, NfoEpisodeMeta>; // key: S01E01
}

export interface NfoMovieMeta {
  tmdbId: number;
  imdbId: string;
  title: string;
  originalTitle: string;
  overview: string;
  premiered: string;
  year: string;
  rating: number;
  runtime: number;
  genres: string[];
  studios: string[];
  directors: string[];
  actors: NfoActor[];
  posterPath: string;
  backdropPath: string;
}

export interface DiscoveredLocalStrmFile {
  relPath: string;
  absPath: string;
  fileName: string;
  baseName: string;
  parentRelDir: string;
  parentDirName: string;
  season: number | null;
  episode: number | null;
  epKey: string | null;
}

export interface DiscoveredLocalStrmShow {
  key: string;
  relDir: string;
  absDir: string;
  dirName: string;
  mediaType: MediaType;
  isFlatMovieDir: boolean;
  tmdbId: number;
  titleHint: string;
  yearHint: string;
  subId?: number;
  episodeGroupId?: string;
  episodeGroupName?: string;
  files: DiscoveredLocalStrmFile[];
}

export interface StrmNfoShowScrapeResult {
  ok: boolean;
  showRelDir: string;
  showTitle: string;
  tmdbId: number;
  mediaType: MediaType;
  usedEpisodeGroup: boolean;
  episodeGroupName?: string;
  nfoWritten: number;
  nfoSkipped: number;
  imagesDownloaded: number;
  imagesSkipped: number;
  episodesMatched: number;
  episodesUnmatched: number;
  msg: string;
}

export interface StrmNfoJobState {
  running: boolean;
  paused: boolean;
  scope: 'episode_group_only' | 'all';
  force: boolean;
  total: number;
  processed: number;
  scrapedShows: number;
  nfoWritten: number;
  imagesDownloaded: number;
  failed: number;
  skipped: number;
  currentTitle: string;
  startedAt: number;
  finishedAt: number;
  lastSummary: string;
}

// ============================================================================
// XML Escaping & Standard Emby/Kodi NFO Builders
// ============================================================================

export function escapeXmlText(raw: unknown): string {
  const s = String(raw ?? '').replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, '');
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

export function buildTvShowNfoXml(
  show: NfoTvShowMeta,
  opts: { lockdata?: boolean } = {}
): string {
  const lines: string[] = [
    '<?xml version="1.0" encoding="utf-8" standalone="yes"?>',
    '<tvshow>',
  ];
  if (show.episodeGroupId) {
    lines.push(
      `  <!-- Generated by CloudSub Sidecar Scraper (TMDB Episode Group: ${escapeXmlText(show.episodeGroupName || show.episodeGroupId)} [${escapeXmlText(show.episodeGroupId)}]) -->`
    );
  }
  lines.push(`  <title>${escapeXmlText(show.title)}</title>`);
  if (show.originalTitle) {
    lines.push(`  <originaltitle>${escapeXmlText(show.originalTitle)}</originaltitle>`);
  }
  if (show.year) lines.push(`  <year>${escapeXmlText(show.year)}</year>`);
  if (show.premiered) lines.push(`  <premiered>${escapeXmlText(show.premiered)}</premiered>`);
  if (show.overview) lines.push(`  <plot>${escapeXmlText(show.overview)}</plot>`);
  if (show.rating > 0) lines.push(`  <rating>${show.rating.toFixed(1)}</rating>`);
  if (show.tmdbId > 0) {
    lines.push(`  <tmdbid>${show.tmdbId}</tmdbid>`);
    lines.push(`  <uniqueid type="tmdb" default="true">${show.tmdbId}</uniqueid>`);
  }
  if (show.imdbId) {
    lines.push(`  <imdbid>${escapeXmlText(show.imdbId)}</imdbid>`);
    lines.push(`  <uniqueid type="imdb">${escapeXmlText(show.imdbId)}</uniqueid>`);
  }
  if (show.tvdbId) {
    lines.push(`  <tvdbid>${escapeXmlText(show.tvdbId)}</tvdbid>`);
    lines.push(`  <uniqueid type="tvdb">${escapeXmlText(show.tvdbId)}</uniqueid>`);
  }
  for (const g of show.genres) {
    if (g.trim()) lines.push(`  <genre>${escapeXmlText(g.trim())}</genre>`);
  }
  for (const st of show.studios) {
    if (st.trim()) lines.push(`  <studio>${escapeXmlText(st.trim())}</studio>`);
  }
  for (const a of show.actors.slice(0, 15)) {
    if (!a.name.trim()) continue;
    lines.push('  <actor>');
    lines.push(`    <name>${escapeXmlText(a.name.trim())}</name>`);
    if (a.role) lines.push(`    <role>${escapeXmlText(a.role)}</role>`);
    if (typeof a.order === 'number') lines.push(`    <order>${a.order}</order>`);
    if (a.thumb) lines.push(`    <thumb>${escapeXmlText(a.thumb)}</thumb>`);
    lines.push('  </actor>');
  }
  lines.push(`  <lockdata>${opts.lockdata !== false ? 'true' : 'false'}</lockdata>`);
  lines.push('</tvshow>');
  return `${lines.join('\n')}\n`;
}

export function buildSeasonNfoXml(
  season: NfoSeasonMeta,
  opts: { lockdata?: boolean } = {}
): string {
  const lines: string[] = [
    '<?xml version="1.0" encoding="utf-8" standalone="yes"?>',
    '<season>',
    `  <seasonnumber>${season.seasonNumber}</seasonnumber>`,
  ];
  if (season.name) lines.push(`  <title>${escapeXmlText(season.name)}</title>`);
  if (season.aired) lines.push(`  <premiered>${escapeXmlText(season.aired)}</premiered>`);
  if (season.overview) lines.push(`  <plot>${escapeXmlText(season.overview)}</plot>`);
  lines.push(`  <lockdata>${opts.lockdata !== false ? 'true' : 'false'}</lockdata>`);
  lines.push('</season>');
  return `${lines.join('\n')}\n`;
}

export function buildEpisodeNfoXml(
  ep: NfoEpisodeMeta,
  showTitle: string,
  opts: { lockdata?: boolean } = {}
): string {
  const lines: string[] = [
    '<?xml version="1.0" encoding="utf-8" standalone="yes"?>',
    '<episodedetails>',
    `  <title>${escapeXmlText(ep.title || `第 ${ep.episodeNumber} 集`)}</title>`,
    `  <showtitle>${escapeXmlText(showTitle)}</showtitle>`,
    `  <season>${ep.seasonNumber}</season>`,
    `  <episode>${ep.episodeNumber}</episode>`,
  ];
  if (ep.aired) lines.push(`  <aired>${escapeXmlText(ep.aired)}</aired>`);
  if (ep.overview) lines.push(`  <plot>${escapeXmlText(ep.overview)}</plot>`);
  if (ep.rating > 0) lines.push(`  <rating>${ep.rating.toFixed(1)}</rating>`);
  if (ep.runtime > 0) lines.push(`  <runtime>${Math.round(ep.runtime)}</runtime>`);
  if (ep.tmdbEpisodeId && ep.tmdbEpisodeId > 0) {
    lines.push(`  <uniqueid type="tmdb" default="true">${ep.tmdbEpisodeId}</uniqueid>`);
  }
  lines.push(`  <lockdata>${opts.lockdata !== false ? 'true' : 'false'}</lockdata>`);
  lines.push('</episodedetails>');
  return `${lines.join('\n')}\n`;
}

export function buildMovieNfoXml(
  movie: NfoMovieMeta,
  opts: { lockdata?: boolean } = {}
): string {
  const lines: string[] = [
    '<?xml version="1.0" encoding="utf-8" standalone="yes"?>',
    '<movie>',
    `  <title>${escapeXmlText(movie.title)}</title>`,
  ];
  if (movie.originalTitle) {
    lines.push(`  <originaltitle>${escapeXmlText(movie.originalTitle)}</originaltitle>`);
  }
  if (movie.year) lines.push(`  <year>${escapeXmlText(movie.year)}</year>`);
  if (movie.premiered) lines.push(`  <premiered>${escapeXmlText(movie.premiered)}</premiered>`);
  if (movie.overview) lines.push(`  <plot>${escapeXmlText(movie.overview)}</plot>`);
  if (movie.rating > 0) lines.push(`  <rating>${movie.rating.toFixed(1)}</rating>`);
  if (movie.runtime > 0) lines.push(`  <runtime>${Math.round(movie.runtime)}</runtime>`);
  if (movie.tmdbId > 0) {
    lines.push(`  <tmdbid>${movie.tmdbId}</tmdbid>`);
    lines.push(`  <uniqueid type="tmdb" default="true">${movie.tmdbId}</uniqueid>`);
  }
  if (movie.imdbId) {
    lines.push(`  <imdbid>${escapeXmlText(movie.imdbId)}</imdbid>`);
    lines.push(`  <uniqueid type="imdb">${escapeXmlText(movie.imdbId)}</uniqueid>`);
  }
  for (const g of movie.genres) {
    if (g.trim()) lines.push(`  <genre>${escapeXmlText(g.trim())}</genre>`);
  }
  for (const st of movie.studios) {
    if (st.trim()) lines.push(`  <studio>${escapeXmlText(st.trim())}</studio>`);
  }
  for (const d of movie.directors) {
    if (d.trim()) lines.push(`  <director>${escapeXmlText(d.trim())}</director>`);
  }
  for (const a of movie.actors.slice(0, 15)) {
    if (!a.name.trim()) continue;
    lines.push('  <actor>');
    lines.push(`    <name>${escapeXmlText(a.name.trim())}</name>`);
    if (a.role) lines.push(`    <role>${escapeXmlText(a.role)}</role>`);
    if (typeof a.order === 'number') lines.push(`    <order>${a.order}</order>`);
    if (a.thumb) lines.push(`    <thumb>${escapeXmlText(a.thumb)}</thumb>`);
    lines.push('  </actor>');
  }
  lines.push(`  <lockdata>${opts.lockdata !== false ? 'true' : 'false'}</lockdata>`);
  lines.push('</movie>');
  return `${lines.join('\n')}\n`;
}

// ============================================================================
// TMDB API Fetchers (Episode Group + Regular Season + Movie)
// ============================================================================

function buildTmdbApiRequest(
  base: string,
  apiKey: string,
  endpoint: string,
  params: Record<string, string>
): { url: string; headers: Record<string, string> } {
  const cleanBase = (base || 'https://api.themoviedb.org/3').trim().replace(/\/+$/, '');
  const cleanKey = apiKey.trim();
  const isV4Bearer = cleanKey.length > 40 && cleanKey.includes('.');
  const qs = new URLSearchParams(params);
  if (!isV4Bearer) {
    qs.set('api_key', cleanKey);
  }
  const headers: Record<string, string> = {
    Accept: 'application/json',
  };
  if (isV4Bearer) {
    headers.Authorization = `Bearer ${cleanKey}`;
  }
  return {
    url: `${cleanBase}${endpoint}?${qs.toString()}`,
    headers,
  };
}

interface RawTmdbEpisodeGroupPayload {
  id?: string;
  name?: string;
  groups?: Array<{
    id?: string;
    name?: string;
    order?: number;
    episodes?: Array<{
      id?: number;
      name?: string;
      overview?: string;
      air_date?: string;
      still_path?: string | null;
      vote_average?: number;
      runtime?: number;
      season_number?: number;
      episode_number?: number;
      order?: number;
    }>;
  }>;
}

export function formatEpisodeMapKey(season: number, episode: number): string {
  return `S${String(season).padStart(2, '0')}E${String(episode).padStart(2, '0')}`;
}

/**
 * Pure parser turning TMDB `/tv/episode_group/{id}` JSON into mapped seasons & episodes.
 * Mirrors `fetchTmdbEpisodeGroupDetail` ordering rules so subscription episode counts
 * and local STRM NFO numbering stay 100% identical (e.g. 《灵笼》 S01 16 eps + S02 12 eps).
 */
export function parseTmdbEpisodeGroupToSeasonEpisodes(json: RawTmdbEpisodeGroupPayload): {
  groupName: string;
  seasons: Map<number, NfoSeasonMeta>;
  episodes: Map<string, NfoEpisodeMeta>;
  referencedOrigSeasons: Set<number>;
} {
  const seasons = new Map<number, NfoSeasonMeta>();
  const episodes = new Map<string, NfoEpisodeMeta>();
  const referencedOrigSeasons = new Set<number>();

  const rawGroups = Array.isArray(json.groups) ? json.groups.slice() : [];
  rawGroups.sort((a, b) => Number(a.order ?? 999) - Number(b.order ?? 999));

  let nextRegularSeason = 1;
  let specialEpCursor = 1;

  for (const g of rawGroups) {
    const epList = Array.isArray(g.episodes) ? g.episodes.slice() : [];
    if (epList.length === 0) continue;
    epList.sort((a, b) => Number(a.order ?? 9999) - Number(b.order ?? 9999));

    const gName = String(g.name || '').trim();
    const orderNum = Number(g.order);
    const isSpecialGroup = orderNum === 0 || SPECIAL_GROUP_NAME_RE.test(gName);

    const mappedSeason = isSpecialGroup ? 0 : nextRegularSeason++;
    if (!seasons.has(mappedSeason)) {
      seasons.set(mappedSeason, {
        seasonNumber: mappedSeason,
        name: gName || (mappedSeason === 0 ? 'Specials' : `第 ${mappedSeason} 季`),
        overview: '',
        aired: String(epList[0]?.air_date || ''),
        posterPath: '',
      });
    }

    for (let i = 0; i < epList.length; i += 1) {
      const ep = epList[i];
      const mappedEpNum = isSpecialGroup ? specialEpCursor++ : i + 1;
      const origSeason = typeof ep.season_number === 'number' ? ep.season_number : undefined;
      const origEpisode = typeof ep.episode_number === 'number' ? ep.episode_number : undefined;
      if (origSeason !== undefined) referencedOrigSeasons.add(origSeason);

      const key = formatEpisodeMapKey(mappedSeason, mappedEpNum);
      episodes.set(key, {
        tmdbEpisodeId: typeof ep.id === 'number' ? ep.id : undefined,
        seasonNumber: mappedSeason,
        episodeNumber: mappedEpNum,
        title: String(ep.name || '').trim(),
        overview: String(ep.overview || '').trim(),
        aired: String(ep.air_date || '').trim(),
        rating: Number(ep.vote_average || 0) || 0,
        runtime: Number(ep.runtime || 0) || 0,
        stillPath: String(ep.still_path || '').trim(),
        origSeason,
        origEpisode,
      });
    }
  }

  return {
    groupName: String(json.name || json.id || '').trim(),
    seasons,
    episodes,
    referencedOrigSeasons,
  };
}

interface RawTmdbSeasonDetail {
  season_number?: number;
  name?: string;
  overview?: string;
  air_date?: string;
  poster_path?: string | null;
  episodes?: Array<{
    id?: number;
    name?: string;
    overview?: string;
    air_date?: string;
    still_path?: string | null;
    vote_average?: number;
    runtime?: number;
    season_number?: number;
    episode_number?: number;
  }>;
}

const seasonDetailCache = new Map<string, { expiresAt: number; data: RawTmdbSeasonDetail }>();

export function clearNfoSeasonDetailCache(tmdbId?: number): void {
  if (typeof tmdbId === 'number') {
    for (const k of seasonDetailCache.keys()) {
      if (k.startsWith(`${tmdbId}:`)) seasonDetailCache.delete(k);
    }
  } else {
    seasonDetailCache.clear();
  }
}

async function fetchTmdbSeasonDetailCached(params: {
  base: string;
  apiKey: string;
  tmdbId: number;
  seasonNumber: number;
}): Promise<RawTmdbSeasonDetail | null> {
  const key = `${params.tmdbId}:S${params.seasonNumber}`;
  const now = Date.now();
  const hit = seasonDetailCache.get(key);
  if (hit && hit.expiresAt > now) return hit.data;

  try {
    const req = buildTmdbApiRequest(
      params.base,
      params.apiKey,
      `/tv/${params.tmdbId}/season/${params.seasonNumber}`,
      { language: 'zh-CN' }
    );
    const res = await tmdbFetch(req.url, { headers: req.headers, timeoutMs: 15000 });
    if (!res.ok) return null;
    const data = (await res.json()) as RawTmdbSeasonDetail;
    seasonDetailCache.set(key, { expiresAt: now + 30 * 60 * 1000, data });
    if (seasonDetailCache.size > 400) {
      const oldest = seasonDetailCache.keys().next().value;
      if (oldest) seasonDetailCache.delete(oldest);
    }
    return data;
  } catch {
    return null;
  }
}

export async function fetchTmdbTvShowForNfo(params: {
  base: string;
  apiKey: string;
  tmdbId: number;
  episodeGroupId?: string;
  neededSeasons: number[];
}): Promise<{ ok: boolean; show?: NfoTvShowMeta; error?: string }> {
  const apiKey = params.apiKey.trim();
  if (!apiKey) return { ok: false, error: '未配置 TMDB API Key' };
  if (!params.tmdbId || params.tmdbId <= 0) return { ok: false, error: '无效的 TMDB ID' };

  try {
    const req = buildTmdbApiRequest(params.base, apiKey, `/tv/${params.tmdbId}`, {
      language: 'zh-CN',
      append_to_response: 'credits,external_ids',
    });
    const res = await tmdbFetch(req.url, { headers: req.headers, timeoutMs: 15000 });
    if (!res.ok) return { ok: false, error: `TMDB TV 详情请求失败 (HTTP ${res.status})` };

    const raw = (await res.json()) as {
      id?: number;
      name?: string;
      original_name?: string;
      overview?: string;
      first_air_date?: string;
      vote_average?: number;
      poster_path?: string | null;
      backdrop_path?: string | null;
      genres?: Array<{ name?: string }>;
      networks?: Array<{ name?: string }>;
      production_companies?: Array<{ name?: string }>;
      external_ids?: { imdb_id?: string | null; tvdb_id?: number | string | null };
      credits?: {
        cast?: Array<{ name?: string; character?: string; order?: number; profile_path?: string | null }>;
      };
      seasons?: Array<{
        season_number?: number;
        name?: string;
        overview?: string;
        air_date?: string;
        poster_path?: string | null;
      }>;
    };

    const premiered = String(raw.first_air_date || '').trim();
    const year = premiered.slice(0, 4);
    const studios = Array.from(
      new Set([
        ...(raw.networks || []).map((n) => String(n.name || '').trim()).filter(Boolean),
        ...(raw.production_companies || []).map((c) => String(c.name || '').trim()).filter(Boolean),
      ])
    ).slice(0, 5);

    const actors: NfoActor[] = (raw.credits?.cast || []).slice(0, 15).map((c, idx) => ({
      name: String(c.name || '').trim(),
      role: String(c.character || '').trim() || undefined,
      order: typeof c.order === 'number' ? c.order : idx,
      thumb: c.profile_path ? buildTmdbImageUrl('w300', c.profile_path) : undefined,
    }));

    const baseSeasons = new Map<number, NfoSeasonMeta>();
    for (const s of raw.seasons || []) {
      if (typeof s.season_number !== 'number') continue;
      baseSeasons.set(s.season_number, {
        seasonNumber: s.season_number,
        name: String(s.name || '').trim() || (s.season_number === 0 ? 'Specials' : `第 ${s.season_number} 季`),
        overview: String(s.overview || '').trim(),
        aired: String(s.air_date || '').trim(),
        posterPath: String(s.poster_path || '').trim(),
      });
    }

    const show: NfoTvShowMeta = {
      tmdbId: params.tmdbId,
      imdbId: String(raw.external_ids?.imdb_id || '').trim(),
      tvdbId: raw.external_ids?.tvdb_id ? String(raw.external_ids.tvdb_id) : '',
      title: String(raw.name || raw.original_name || '').trim(),
      originalTitle: String(raw.original_name || '').trim(),
      overview: String(raw.overview || '').trim(),
      premiered,
      year,
      rating: Number(raw.vote_average || 0) || 0,
      genres: (raw.genres || []).map((g) => String(g.name || '').trim()).filter(Boolean),
      studios,
      actors,
      posterPath: String(raw.poster_path || '').trim(),
      backdropPath: String(raw.backdrop_path || '').trim(),
      seasons: new Map(baseSeasons),
      episodes: new Map(),
    };

    const cleanGroupId = params.episodeGroupId ? extractTmdbEpisodeGroupId(params.episodeGroupId) : '';
    if (cleanGroupId) {
      const egReq = buildTmdbApiRequest(params.base, apiKey, `/tv/episode_group/${cleanGroupId}`, {
        language: 'zh-CN',
      });
      const egRes = await tmdbFetch(egReq.url, { headers: egReq.headers, timeoutMs: 15000 });
      if (!egRes.ok) {
        return { ok: false, error: `TMDB 剧集组 ${cleanGroupId} 拉取失败 (HTTP ${egRes.status})` };
      }
      const egJson = (await egRes.json()) as RawTmdbEpisodeGroupPayload;
      const parsed = parseTmdbEpisodeGroupToSeasonEpisodes(egJson);
      show.episodeGroupId = cleanGroupId;
      show.episodeGroupName = parsed.groupName || cleanGroupId;

      // Merge season posters from regular TV seasons where season numbers align
      for (const [sn, sm] of parsed.seasons.entries()) {
        const regularMeta = baseSeasons.get(sn);
        if (regularMeta?.posterPath && !sm.posterPath) {
          sm.posterPath = regularMeta.posterPath;
        }
        if (regularMeta?.overview && !sm.overview) {
          sm.overview = regularMeta.overview;
        }
      }
      show.seasons = parsed.seasons;
      show.episodes = parsed.episodes;

      // Backfill zh-CN titles/overviews/stills from original TMDB seasons when TMDB's episode_group
      // endpoint omits Chinese localization (common TMDB API quirk on /tv/episode_group/{id})
      const origSeasonsNeedingZh = new Set<number>();
      for (const ep of show.episodes.values()) {
        if (ep.origSeason === undefined) continue;
        const missingZhTitle = !ep.title || !CJK_CHAR_RE.test(ep.title);
        const missingOverview = !ep.overview || !CJK_CHAR_RE.test(ep.overview);
        const missingStill = !ep.stillPath;
        if (missingZhTitle || missingOverview || missingStill) {
          origSeasonsNeedingZh.add(ep.origSeason);
        }
      }

      if (origSeasonsNeedingZh.size > 0) {
        const origLookup = new Map<string, NonNullable<RawTmdbSeasonDetail['episodes']>[number]>();
        const origById = new Map<number, NonNullable<RawTmdbSeasonDetail['episodes']>[number]>();
        for (const origSn of Array.from(origSeasonsNeedingZh).slice(0, 12)) {
          const sDetail = await fetchTmdbSeasonDetailCached({
            base: params.base,
            apiKey,
            tmdbId: params.tmdbId,
            seasonNumber: origSn,
          });
          if (!sDetail?.episodes) continue;
          for (const rawEp of sDetail.episodes) {
            if (typeof rawEp.season_number === 'number' && typeof rawEp.episode_number === 'number') {
              origLookup.set(`${rawEp.season_number}:${rawEp.episode_number}`, rawEp);
            }
            if (typeof rawEp.id === 'number') {
              origById.set(rawEp.id, rawEp);
            }
          }
        }
        for (const ep of show.episodes.values()) {
          const hit =
            (ep.tmdbEpisodeId ? origById.get(ep.tmdbEpisodeId) : undefined) ||
            (ep.origSeason !== undefined && ep.origEpisode !== undefined
              ? origLookup.get(`${ep.origSeason}:${ep.origEpisode}`)
              : undefined);
          if (!hit) continue;
          const zhName = String(hit.name || '').trim();
          const zhOverview = String(hit.overview || '').trim();
          if (zhName && (CJK_CHAR_RE.test(zhName) || !ep.title)) {
            ep.title = zhName;
          }
          if (zhOverview && (CJK_CHAR_RE.test(zhOverview) || !ep.overview)) {
            ep.overview = zhOverview;
          }
          if (!ep.stillPath && hit.still_path) ep.stillPath = String(hit.still_path).trim();
          if (!ep.aired && hit.air_date) ep.aired = String(hit.air_date).trim();
          if (!ep.rating && hit.vote_average) ep.rating = Number(hit.vote_average) || 0;
          if (!ep.runtime && hit.runtime) ep.runtime = Number(hit.runtime) || 0;
        }
      }

      // Round 5: When a show is bound to an Episode Group that omits Specials (Season 0),
      // but local STRM directory has Season 00 files, fall back to `/tv/{id}/season/0` and merge.
      if (params.neededSeasons.includes(0) && !show.seasons.has(0)) {
        const s0Detail = await fetchTmdbSeasonDetailCached({
          base: params.base,
          apiKey,
          tmdbId: params.tmdbId,
          seasonNumber: 0,
        });
        const baseS0 = baseSeasons.get(0);
        if (s0Detail) {
          show.seasons.set(0, {
            seasonNumber: 0,
            name: String(s0Detail.name || baseS0?.name || 'Specials').trim(),
            overview: String(s0Detail.overview || baseS0?.overview || '').trim(),
            aired: String(s0Detail.air_date || baseS0?.aired || '').trim(),
            posterPath: String(s0Detail.poster_path || baseS0?.posterPath || '').trim(),
          });
          for (const rawEp of s0Detail.episodes || []) {
            const epNum = Number(rawEp.episode_number || 0);
            if (!epNum) continue;
            const key = formatEpisodeMapKey(0, epNum);
            if (!show.episodes.has(key)) {
              show.episodes.set(key, {
                tmdbEpisodeId: typeof rawEp.id === 'number' ? rawEp.id : undefined,
                seasonNumber: 0,
                episodeNumber: epNum,
                title: String(rawEp.name || '').trim(),
                overview: String(rawEp.overview || '').trim(),
                aired: String(rawEp.air_date || '').trim(),
                rating: Number(rawEp.vote_average || 0) || 0,
                runtime: Number(rawEp.runtime || 0) || 0,
                stillPath: String(rawEp.still_path || '').trim(),
              });
            }
          }
        } else if (baseS0) {
          show.seasons.set(0, baseS0);
        }
      }
    } else {
      // Standard TMDB TV scraping: fetch only seasons actually present in local STRM directory
      const targetSeasons = Array.from(new Set(params.neededSeasons.filter((n) => Number.isInteger(n) && n >= 0)));
      for (const sn of targetSeasons) {
        const sDetail = await fetchTmdbSeasonDetailCached({
          base: params.base,
          apiKey,
          tmdbId: params.tmdbId,
          seasonNumber: sn,
        });
        if (!sDetail) continue;
        const prevSeason = show.seasons.get(sn);
        show.seasons.set(sn, {
          seasonNumber: sn,
          name: String(sDetail.name || prevSeason?.name || (sn === 0 ? 'Specials' : `第 ${sn} 季`)).trim(),
          overview: String(sDetail.overview || prevSeason?.overview || '').trim(),
          aired: String(sDetail.air_date || prevSeason?.aired || '').trim(),
          posterPath: String(sDetail.poster_path || prevSeason?.posterPath || '').trim(),
        });
        for (const rawEp of sDetail.episodes || []) {
          const epNum = Number(rawEp.episode_number || 0);
          if (!epNum) continue;
          const key = formatEpisodeMapKey(sn, epNum);
          show.episodes.set(key, {
            tmdbEpisodeId: typeof rawEp.id === 'number' ? rawEp.id : undefined,
            seasonNumber: sn,
            episodeNumber: epNum,
            title: String(rawEp.name || '').trim(),
            overview: String(rawEp.overview || '').trim(),
            aired: String(rawEp.air_date || '').trim(),
            rating: Number(rawEp.vote_average || 0) || 0,
            runtime: Number(rawEp.runtime || 0) || 0,
            stillPath: String(rawEp.still_path || '').trim(),
          });
        }
      }
    }

    return { ok: true, show };
  } catch (err) {
    return { ok: false, error: (err as Error).message };
  }
}

export async function fetchTmdbMovieForNfo(params: {
  base: string;
  apiKey: string;
  tmdbId: number;
}): Promise<{ ok: boolean; movie?: NfoMovieMeta; error?: string }> {
  const apiKey = params.apiKey.trim();
  if (!apiKey) return { ok: false, error: '未配置 TMDB API Key' };
  if (!params.tmdbId || params.tmdbId <= 0) return { ok: false, error: '无效的 TMDB ID' };

  try {
    const req = buildTmdbApiRequest(params.base, apiKey, `/movie/${params.tmdbId}`, {
      language: 'zh-CN',
      append_to_response: 'credits,external_ids',
    });
    const res = await tmdbFetch(req.url, { headers: req.headers, timeoutMs: 15000 });
    if (!res.ok) return { ok: false, error: `TMDB 电影详情请求失败 (HTTP ${res.status})` };

    const raw = (await res.json()) as {
      id?: number;
      title?: string;
      original_title?: string;
      overview?: string;
      release_date?: string;
      vote_average?: number;
      runtime?: number;
      poster_path?: string | null;
      backdrop_path?: string | null;
      genres?: Array<{ name?: string }>;
      production_companies?: Array<{ name?: string }>;
      external_ids?: { imdb_id?: string | null };
      credits?: {
        cast?: Array<{ name?: string; character?: string; order?: number; profile_path?: string | null }>;
        crew?: Array<{ name?: string; job?: string }>;
      };
    };

    const premiered = String(raw.release_date || '').trim();
    const year = premiered.slice(0, 4);
    const directors = Array.from(
      new Set(
        (raw.credits?.crew || [])
          .filter((c) => String(c.job || '').toLowerCase() === 'director')
          .map((c) => String(c.name || '').trim())
          .filter(Boolean)
      )
    ).slice(0, 4);

    const actors: NfoActor[] = (raw.credits?.cast || []).slice(0, 15).map((c, idx) => ({
      name: String(c.name || '').trim(),
      role: String(c.character || '').trim() || undefined,
      order: typeof c.order === 'number' ? c.order : idx,
      thumb: c.profile_path ? buildTmdbImageUrl('w300', c.profile_path) : undefined,
    }));

    return {
      ok: true,
      movie: {
        tmdbId: params.tmdbId,
        imdbId: String(raw.external_ids?.imdb_id || '').trim(),
        title: String(raw.title || raw.original_title || '').trim(),
        originalTitle: String(raw.original_title || '').trim(),
        overview: String(raw.overview || '').trim(),
        premiered,
        year,
        rating: Number(raw.vote_average || 0) || 0,
        runtime: Number(raw.runtime || 0) || 0,
        genres: (raw.genres || []).map((g) => String(g.name || '').trim()).filter(Boolean),
        studios: (raw.production_companies || [])
          .map((c) => String(c.name || '').trim())
          .filter(Boolean)
          .slice(0, 5),
        directors,
        actors,
        posterPath: String(raw.poster_path || '').trim(),
        backdropPath: String(raw.backdrop_path || '').trim(),
      },
    };
  } catch (err) {
    return { ok: false, error: (err as Error).message };
  }
}

// ============================================================================
// Safe Local File & Artwork Writers
// ============================================================================

function writeTextFileAtomic(targetAbs: string, rootResolved: string, content: string): void {
  const resolved = path.resolve(targetAbs);
  if (!resolved.startsWith(rootResolved + path.sep)) {
    throw new Error('目标 NFO 路径越界，已拒绝写入');
  }
  const dir = path.dirname(resolved);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  const tmp = `${resolved}.cloudsub.tmp`;
  fs.writeFileSync(tmp, content, 'utf8');
  fs.renameSync(tmp, resolved);
}

async function downloadTmdbImageToLocal(params: {
  relImagePath: string;
  sizePreset: string;
  targetAbs: string;
  rootResolved: string;
  force: boolean;
}): Promise<'downloaded' | 'skipped' | 'failed'> {
  if (!params.relImagePath) return 'skipped';
  const resolved = path.resolve(params.targetAbs);
  if (!resolved.startsWith(params.rootResolved + path.sep)) return 'failed';

  if (!params.force && fs.existsSync(resolved)) {
    try {
      const st = fs.statSync(resolved);
      if (st.isFile() && st.size > 1024) return 'skipped';
    } catch {
      // Safe to ignore: file may have disappeared between existsSync and statSync (TOCTOU) or be unreadable; fall through to re-download and overwrite.
    }
  }

  const url = buildTmdbImageUrl(params.sizePreset, params.relImagePath);
  if (!url) return 'skipped';

  try {
    const res = await tmdbFetch(url, { timeoutMs: 15000 });
    if (!res.ok) return 'failed';
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length < 512) return 'failed';
    const dir = path.dirname(resolved);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    const tmp = `${resolved}.cloudsub.tmp`;
    fs.writeFileSync(tmp, buf);
    fs.renameSync(tmp, resolved);
    return 'downloaded';
  } catch {
    return 'failed';
  }
}

// ============================================================================
// Local STRM Directory Discovery & Show/Subscription Matching
// ============================================================================

function extractTmdbIdFromText(text: string): number {
  const m = String(text || '').match(/[\[{(\s._-]tmdb(?:id)?[=:\-_ ]*(\d{2,9})[\]})]?/i);
  if (!m) return 0;
  const n = Number(m[1]);
  return Number.isInteger(n) && n > 0 ? n : 0;
}

function extractYearFromText(text: string): string {
  const m = String(text || '').match(/[(\[（\s._-]((?:19|20)\d{2})(?:[)\]）\s._-]|$)/);
  return m ? m[1] : '';
}

function extractTmdbIdFromExistingNfo(absPath: string): number {
  try {
    if (!fs.existsSync(absPath)) return 0;
    const content = fs.readFileSync(absPath, 'utf8').slice(0, 8192);
    const m =
      content.match(/<tmdbid>\s*(\d{2,9})\s*<\/tmdbid>/i) ||
      content.match(/<uniqueid[^>]+type=["']tmdb["'][^>]*>\s*(\d{2,9})\s*<\/uniqueid>/i);
    return m ? Number(m[1]) || 0 : 0;
  } catch {
    return 0;
  }
}

function cleanFolderTitle(dirName: string): string {
  return cleanTitleForDiscovery(
    String(dirName || '')
      .replace(/[\[{（(]\s*tmdb(?:id)?[=:\-_ ]*\d+\s*[\]}）)]/gi, ' ')
      .replace(/[(\[（]\s*(?:19|20)\d{2}\s*[)\]）]/g, ' ')
  );
}

export function discoverLocalStrmShows(params: {
  strmRoot: string;
  skipTopDirs?: string[];
  subs?: Subscription[];
}): DiscoveredLocalStrmShow[] {
  const rootResolved = path.resolve(params.strmRoot || path.resolve(process.cwd(), 'data', 'strm'));
  if (!fs.existsSync(rootResolved)) return [];

  const skipSet = new Set((params.skipTopDirs || ['_temp']).map((s) => s.trim().toLowerCase()).filter(Boolean));
  const allFiles: DiscoveredLocalStrmFile[] = [];

  const walk = (dir: string, depth: number) => {
    if (depth > 8) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (ent.name.startsWith('.')) continue;
      if (depth === 0 && ent.isDirectory() && skipSet.has(ent.name.toLowerCase())) continue;
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        walk(full, depth + 1);
      } else if (ent.isFile() && ent.name.toLowerCase().endsWith('.strm')) {
        const relPath = path.relative(rootResolved, full).split(path.sep).join('/');
        const parentAbs = path.dirname(full);
        const parentRelDir = path.relative(rootResolved, parentAbs).split(path.sep).join('/');
        const parentDirName = parentRelDir ? path.basename(parentAbs) : '';
        const baseName = ent.name.replace(/\.strm$/i, '');
        const parsedEp = extractEpisodeKeyFromMediaName(ent.name, parentDirName);
        allFiles.push({
          relPath,
          absPath: full,
          fileName: ent.name,
          baseName,
          parentRelDir,
          parentDirName,
          season: parsedEp ? parsedEp.season : null,
          episode: parsedEp ? parsedEp.episode : null,
          epKey: parsedEp ? parsedEp.key : null,
        });
      }
    }
  };
  walk(rootResolved, 0);

  if (allFiles.length === 0) return [];

  // Group files into logical shows/movies
  const groups = new Map<
    string,
    {
      relDir: string;
      absDir: string;
      dirName: string;
      hasSeasonSubdir: boolean;
      isFlatMovieDir: boolean;
      files: DiscoveredLocalStrmFile[];
    }
  >();

  for (const f of allFiles) {
    const parts = f.parentRelDir ? f.parentRelDir.split('/').filter(Boolean) : [];
    const lastDir = parts[parts.length - 1] || '';
    const isInsideSeasonDir = parts.length >= 2 && SEASON_FOLDER_RE.test(lastDir);

    let showRelDir = f.parentRelDir;
    if (isInsideSeasonDir) {
      showRelDir = parts.slice(0, -1).join('/');
    }

    const showDirName = showRelDir ? showRelDir.split('/').pop() || '' : '';
    const isFlatMovie =
      !isInsideSeasonDir &&
      f.epKey === null &&
      (!showRelDir || KNOWN_CATEGORY_DIR_RE.test(showDirName));

    const groupKey = isFlatMovie ? `flat:${f.relPath}` : `dir:${showRelDir}`;
    let grp = groups.get(groupKey);
    if (!grp) {
      const absDir = showRelDir ? path.resolve(rootResolved, showRelDir) : rootResolved;
      grp = {
        key: groupKey,
        relDir: showRelDir,
        absDir,
        dirName: isFlatMovie ? f.baseName : showDirName || f.baseName,
        hasSeasonSubdir: isInsideSeasonDir,
        isFlatMovieDir: isFlatMovie,
        files: [],
      } as typeof grp & { key: string };
      groups.set(groupKey, grp);
    }
    if (isInsideSeasonDir) grp.hasSeasonSubdir = true;
    grp.files.push(f);
  }

  const subs = params.subs || [];
  const shows: DiscoveredLocalStrmShow[] = [];

  for (const [key, grp] of groups.entries()) {
    const episodicCount = grp.files.filter((f) => f.epKey !== null).length;
    const pathLower = grp.relDir.toLowerCase();
    const isMovieByPath = /(?:^|\/)(?:电影|华语电影|欧美电影|外语电影|日韩电影|动画电影|其他电影|movies?)(?:\/|$)/i.test(
      pathLower
    );
    const isTvByPath = /(?:^|\/)(?:剧集|电视剧|国产剧|欧美剧|日韩剧|海外剧|其他剧集|动漫|动画|国产动画|日本动漫|欧美动画|其他动画|综艺|纪录片|tv|anime|shows?)(?:\/|$)/i.test(
      pathLower
    );

    const mediaType: MediaType = grp.isFlatMovieDir
      ? 'movie'
      : grp.hasSeasonSubdir || episodicCount >= 2 || (episodicCount >= 1 && !isMovieByPath)
        ? 'tv'
        : isMovieByPath
          ? 'movie'
          : isTvByPath
            ? 'tv'
            : 'movie';

    let tmdbId =
      extractTmdbIdFromText(grp.dirName) ||
      extractTmdbIdFromText(grp.files[0]?.baseName || '') ||
      (mediaType === 'tv'
        ? extractTmdbIdFromExistingNfo(path.join(grp.absDir, 'tvshow.nfo'))
        : extractTmdbIdFromExistingNfo(path.join(path.dirname(grp.files[0].absPath), `${grp.files[0].baseName}.nfo`)));

    const titleHint = cleanFolderTitle(grp.dirName) || grp.dirName;
    const yearHint = extractYearFromText(grp.dirName) || extractYearFromText(grp.files[0]?.baseName || '');

    // Match subscription (prefer TMDB ID -> archive_path -> title+year similarity)
    let matchedSub: Subscription | undefined;
    if (tmdbId > 0) {
      matchedSub =
        subs.find((s) => s.tmdb_id === tmdbId && s.media_type === mediaType) ||
        subs.find((s) => s.tmdb_id === tmdbId);
    }
    if (!matchedSub && titleHint) {
      const normHint = normalizeText(titleHint);
      let bestScore = 0;
      for (const s of subs) {
        if (s.media_type !== mediaType) continue;
        if (yearHint && s.year && Math.abs(Number(yearHint) - Number(s.year)) > 1) continue;
        const candidates = [s.official, s.title, ...(s.alias ? s.alias.split(/[|/、,，]/) : [])].filter(Boolean);
        let sim = 0;
        for (const c of candidates) {
          if (normalizeText(c) === normHint) {
            sim = 1;
            break;
          }
          sim = Math.max(sim, computeTitleSimilarityFast(titleHint, c));
        }
        if (sim >= 0.88 && sim > bestScore) {
          bestScore = sim;
          matchedSub = s;
        }
      }
    }

    if (matchedSub && !tmdbId && matchedSub.tmdb_id > 0 && matchedSub.tmdb_id < 900_000_000) {
      tmdbId = matchedSub.tmdb_id;
    }

    shows.push({
      key,
      relDir: grp.relDir,
      absDir: grp.absDir,
      dirName: grp.dirName,
      mediaType: matchedSub?.media_type || mediaType,
      isFlatMovieDir: grp.isFlatMovieDir,
      tmdbId,
      titleHint: matchedSub?.official || matchedSub?.title || titleHint,
      yearHint: matchedSub?.year || yearHint,
      subId: matchedSub?.id,
      episodeGroupId: matchedSub?.tmdb_episode_group_id || undefined,
      episodeGroupName: matchedSub?.tmdb_episode_group_name || undefined,
      files: grp.files,
    });
  }

  return shows;
}

// ============================================================================
// Core Scraper Execution for a Single Discovered Local STRM Show
// ============================================================================

export async function scrapeDiscoveredStrmShowReal(params: {
  show: DiscoveredLocalStrmShow;
  strmRoot: string;
  tmdbBase: string;
  tmdbApiKey: string;
  downloadImages: boolean;
  lockdata: boolean;
  force: boolean;
  episodeGroupIdOverride?: string;
}): Promise<StrmNfoShowScrapeResult> {
  const rootResolved = path.resolve(params.strmRoot || path.resolve(process.cwd(), 'data', 'strm'));
  const show = params.show;
  const apiKey = params.tmdbApiKey.trim();

  if (!apiKey) {
    return {
      ok: false,
      showRelDir: show.relDir,
      showTitle: show.titleHint,
      tmdbId: show.tmdbId,
      mediaType: show.mediaType,
      usedEpisodeGroup: false,
      nfoWritten: 0,
      nfoSkipped: 0,
      imagesDownloaded: 0,
      imagesSkipped: 0,
      episodesMatched: 0,
      episodesUnmatched: 0,
      msg: '未配置 TMDB API Key，无法执行本地 STRM 刮削',
    };
  }

  // Resolve TMDB ID if missing
  let tmdbId = show.tmdbId;
  if (!tmdbId || tmdbId <= 0 || tmdbId >= 900_000_000) {
    const resolved = await smartResolveTmdbCandidate({
      base: params.tmdbBase,
      apiKey,
      query: show.titleHint,
      hintYear: show.yearHint || undefined,
      preferMediaType: show.mediaType,
    });
    if (resolved.item && resolved.item.tmdb_id > 0 && resolved.item.tmdb_id < 900_000_000) {
      tmdbId = resolved.item.tmdb_id;
    }
  }

  if (!tmdbId || tmdbId <= 0) {
    return {
      ok: false,
      showRelDir: show.relDir,
      showTitle: show.titleHint,
      tmdbId: 0,
      mediaType: show.mediaType,
      usedEpisodeGroup: false,
      nfoWritten: 0,
      nfoSkipped: 0,
      imagesDownloaded: 0,
      imagesSkipped: 0,
      episodesMatched: 0,
      episodesUnmatched: 0,
      msg: `无法为《${show.titleHint}》解析到有效的 TMDB ID`,
    };
  }

  let nfoWritten = 0;
  let nfoSkipped = 0;
  let imagesDownloaded = 0;
  let imagesSkipped = 0;

  const writeNfoIfNeeded = (absPath: string, xml: string) => {
    if (!params.force && fs.existsSync(absPath)) {
      nfoSkipped += 1;
      return;
    }
    writeTextFileAtomic(absPath, rootResolved, xml);
    nfoWritten += 1;
  };

  const maybeDownloadImg = async (relImg: string, size: string, targetAbs: string) => {
    if (!params.downloadImages || !relImg) return;
    const r = await downloadTmdbImageToLocal({
      relImagePath: relImg,
      sizePreset: size,
      targetAbs,
      rootResolved,
      force: params.force,
    });
    if (r === 'downloaded') imagesDownloaded += 1;
    else if (r === 'skipped') imagesSkipped += 1;
  };

  // ---------------- MOVIE ----------------
  if (show.mediaType === 'movie') {
    const mvRes = await fetchTmdbMovieForNfo({
      base: params.tmdbBase,
      apiKey,
      tmdbId,
    });
    if (!mvRes.ok || !mvRes.movie) {
      return {
        ok: false,
        showRelDir: show.relDir,
        showTitle: show.titleHint,
        tmdbId,
        mediaType: 'movie',
        usedEpisodeGroup: false,
        nfoWritten: 0,
        nfoSkipped: 0,
        imagesDownloaded: 0,
        imagesSkipped: 0,
        episodesMatched: 0,
        episodesUnmatched: 0,
        msg: mvRes.error || `拉取电影《${show.titleHint}》TMDB 详情失败`,
      };
    }

    const movie = mvRes.movie;
    const xml = buildMovieNfoXml(movie, { lockdata: params.lockdata });

    for (const f of show.files) {
      const nfoAbs = path.join(path.dirname(f.absPath), `${f.baseName}.nfo`);
      writeNfoIfNeeded(nfoAbs, xml);
      if (show.isFlatMovieDir) {
        await maybeDownloadImg(movie.posterPath, 'w780', path.join(path.dirname(f.absPath), `${f.baseName}-poster.jpg`));
        await maybeDownloadImg(movie.backdropPath, 'w1280', path.join(path.dirname(f.absPath), `${f.baseName}-fanart.jpg`));
      }
    }
    if (!show.isFlatMovieDir) {
      await maybeDownloadImg(movie.posterPath, 'w780', path.join(show.absDir, 'poster.jpg'));
      await maybeDownloadImg(movie.backdropPath, 'w1280', path.join(show.absDir, 'fanart.jpg'));
    }

    return {
      ok: true,
      showRelDir: show.relDir,
      showTitle: movie.title || show.titleHint,
      tmdbId,
      mediaType: 'movie',
      usedEpisodeGroup: false,
      nfoWritten,
      nfoSkipped,
      imagesDownloaded,
      imagesSkipped,
      episodesMatched: show.files.length,
      episodesUnmatched: 0,
      msg: `电影《${movie.title || show.titleHint}》刮削完成：写入 NFO ${nfoWritten} 个（跳过 ${nfoSkipped}），下载图片 ${imagesDownloaded} 张`,
    };
  }

  // ---------------- TV SHOW ----------------
  const effectiveEpGroup =
    params.episodeGroupIdOverride !== undefined
      ? params.episodeGroupIdOverride.trim()
      : (show.episodeGroupId || '').trim();

  const neededSeasons = Array.from(
    new Set(show.files.map((f) => f.season).filter((s): s is number => s !== null && s >= 0))
  );
  if (neededSeasons.length === 0) neededSeasons.push(1);

  const tvRes = await fetchTmdbTvShowForNfo({
    base: params.tmdbBase,
    apiKey,
    tmdbId,
    episodeGroupId: effectiveEpGroup || undefined,
    neededSeasons,
  });

  if (!tvRes.ok || !tvRes.show) {
    return {
      ok: false,
      showRelDir: show.relDir,
      showTitle: show.titleHint,
      tmdbId,
      mediaType: 'tv',
      usedEpisodeGroup: Boolean(effectiveEpGroup),
      nfoWritten: 0,
      nfoSkipped: 0,
      imagesDownloaded: 0,
      imagesSkipped: 0,
      episodesMatched: 0,
      episodesUnmatched: show.files.length,
      msg: tvRes.error || `拉取剧集《${show.titleHint}》TMDB 详情失败`,
    };
  }

  const tv = tvRes.show;
  const tvshowNfoAbs = path.join(show.absDir, 'tvshow.nfo');
  writeNfoIfNeeded(tvshowNfoAbs, buildTvShowNfoXml(tv, { lockdata: params.lockdata }));

  await maybeDownloadImg(tv.posterPath, 'w780', path.join(show.absDir, 'poster.jpg'));
  await maybeDownloadImg(tv.backdropPath, 'w1280', path.join(show.absDir, 'fanart.jpg'));

  // Write season.nfo + seasonXX-poster.jpg for seasons present on disk
  const writtenSeasonDirs = new Set<string>();
  const writtenSeasonPosters = new Set<number>();
  let episodesMatched = 0;
  let episodesUnmatched = 0;

  for (const f of show.files) {
    const seasonDirAbs = path.dirname(f.absPath);
    if (f.season !== null) {
      const seasonMeta = tv.seasons.get(f.season);
      if (seasonMeta) {
        if (seasonDirAbs !== show.absDir && !writtenSeasonDirs.has(seasonDirAbs)) {
          writtenSeasonDirs.add(seasonDirAbs);
          writeNfoIfNeeded(
            path.join(seasonDirAbs, 'season.nfo'),
            buildSeasonNfoXml(seasonMeta, { lockdata: params.lockdata })
          );
        }
        if (!writtenSeasonPosters.has(f.season) && seasonMeta.posterPath) {
          writtenSeasonPosters.add(f.season);
          const seasonPosterName =
            f.season === 0
              ? 'season-specials-poster.jpg'
              : `season${String(f.season).padStart(2, '0')}-poster.jpg`;
          await maybeDownloadImg(seasonMeta.posterPath, 'w780', path.join(show.absDir, seasonPosterName));
        }
      }
    }

    if (f.epKey) {
      const epMeta = tv.episodes.get(f.epKey);
      if (epMeta) {
        episodesMatched += 1;
        const epNfoAbs = path.join(seasonDirAbs, `${f.baseName}.nfo`);
        writeNfoIfNeeded(epNfoAbs, buildEpisodeNfoXml(epMeta, tv.title || show.titleHint, { lockdata: params.lockdata }));
        if (epMeta.stillPath) {
          const thumbAbs = path.join(seasonDirAbs, `${f.baseName}-thumb.jpg`);
          await maybeDownloadImg(epMeta.stillPath, 'w780', thumbAbs);
        }
      } else {
        episodesUnmatched += 1;
      }
    } else {
      episodesUnmatched += 1;
    }
  }

  const groupNote = tv.episodeGroupId
    ? `（按剧集组「${tv.episodeGroupName || tv.episodeGroupId}」）`
    : '（TMDB 标准分季）';

  return {
    ok: true,
    showRelDir: show.relDir,
    showTitle: tv.title || show.titleHint,
    tmdbId,
    mediaType: 'tv',
    usedEpisodeGroup: Boolean(tv.episodeGroupId),
    episodeGroupName: tv.episodeGroupName,
    nfoWritten,
    nfoSkipped,
    imagesDownloaded,
    imagesSkipped,
    episodesMatched,
    episodesUnmatched,
    msg: `《${tv.title || show.titleHint}》${groupNote}刮削完成：命中 ${episodesMatched} 集${episodesUnmatched > 0 ? `（未命中 ${episodesUnmatched} 集）` : ''}，写入 NFO ${nfoWritten} 个${nfoSkipped > 0 ? `（跳过 ${nfoSkipped}）` : ''}，下载图片 ${imagesDownloaded} 张`,
  };
}
