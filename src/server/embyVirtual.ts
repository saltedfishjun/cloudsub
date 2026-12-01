/**
 * Virtual TMDB Item Engine for the CloudSub Emby 302 Reverse Proxy (port 8095).
 *
 * Capabilities:
 * - Injects lightweight TMDB virtual Movies & Series directly into normal Emby Search
 *   responses (`Search/Hints`, `Users/:uid/Items?SearchTerm=...`, `Items?SearchTerm=...`)
 *   without requiring any special search prefix.
 * - Serves virtual item details, Seasons, Episodes, PlaybackInfo, and TMDB poster/backdrop
 *   images (with strict SSRF allowlist & bounded memory cache) so Emby Web, official Emby apps,
 *   Yamby, Hills, and Direct-mode Infuse/VidHub render full native cards.
 * - Generates & streams crisp playable H.264 MP4 status notice videos (with full HTTP Range
 *   206 support) when clicking Play on a virtual item triggers auto-subscription (no source
 *   available) or background transfer (>22s), preventing ugly client playback errors.
 */

import { execFile } from 'node:child_process';
import fs from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import path from 'node:path';
import { promisify } from 'node:util';
import type { MediaType, RankingItem, TmdbSeasonInfo } from '../types/cloudsub.ts';
import { fetchTmdbDetail, searchTmdb } from './drivers.ts';

const execFileAsync = promisify(execFile);

export type VirtualItemKind = 'movie' | 'tv' | 'season' | 'episode';

export interface ParsedVirtualItemId {
  raw: string;
  kind: VirtualItemKind;
  mediaType: MediaType;
  tmdbId: number;
  season?: number;
  episode?: number;
}

export interface VirtualPlayOutcome {
  outcome: 'stream' | 'subscribed' | 'processing' | 'error';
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

export interface VirtualTmdbRichDetail {
  item: RankingItem;
  posterPath: string;
  backdropPath: string;
  seasons: TmdbSeasonInfo[];
  fetchedAt: number;
}

const VIRTUAL_MOVIE_RE = /^cs_tmdb_movie_(\d{1,10})$/;
const VIRTUAL_TV_RE = /^cs_tmdb_tv_(\d{1,10})$/;
const VIRTUAL_SEASON_RE = /^cs_tmdb_season_(\d{1,10})_(\d{1,3})$/;
const VIRTUAL_EPISODE_RE = /^cs_tmdb_ep_(\d{1,10})_(\d{1,3})_(\d{1,4})$/;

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
// Bounded Caches for TMDB Search, Detail, Seasons, and Proxied Poster Images
// ============================================================================
const searchCache = new Map<string, { expiresAt: number; items: RankingItem[] }>();
const searchInFlight = new Map<string, Promise<RankingItem[]>>();
const detailCache = new Map<string, { expiresAt: number; detail: VirtualTmdbRichDetail }>();
const seasonEpisodesCache = new Map<string, { expiresAt: number; episodes: VirtualTmdbEpisodeMeta[] }>();
const imageCache = new Map<string, { expiresAt: number; contentType: string; data: Buffer }>();
const noticeVideoCache = new Map<string, Buffer>();

function trimMapOldest<K, V>(map: Map<K, V>, maxEntries: number): void {
  while (map.size > maxEntries) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

function extractTmdbImageRelPath(fullOrRel?: string): string {
  const s = String(fullOrRel || '').trim();
  if (!s) return '';
  if (s.startsWith('/')) return s;
  const m = s.match(/https?:\/\/image\.tmdb\.org\/t\/p\/[^/]+(\/[^\s?]+)/i);
  return m ? m[1] : '';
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

export async function searchTmdbForVirtualCached(params: {
  base: string;
  apiKey: string;
  kw: string;
  kind: 'multi' | 'tv' | 'movie';
  timeoutMs?: number;
}): Promise<RankingItem[]> {
  const kw = String(params.kw || '').trim();
  if (!params.apiKey.trim() || kw.length < 2) return [];

  const cacheKey = `${params.kind}::${kw.toLowerCase()}`;
  const now = Date.now();
  const hit = searchCache.get(cacheKey);
  if (hit && hit.expiresAt > now) {
    return hit.items;
  }

  const existing = searchInFlight.get(cacheKey);
  if (existing) return existing;

  const p = (async () => {
    try {
      const timeoutMs = params.timeoutMs ?? 2800;
      const race = await Promise.race([
        searchTmdb({
          base: params.base,
          apiKey: params.apiKey,
          kw,
          kind: params.kind,
        }),
        new Promise<{ ok: false; items: RankingItem[] }>((resolve) =>
          setTimeout(() => resolve({ ok: false, items: [] }), timeoutMs)
        ),
      ]);
      const items = race.ok ? race.items.slice(0, 12) : [];
      if (race.ok) {
        searchCache.set(cacheKey, { expiresAt: Date.now() + 5 * 60 * 1000, items });
        trimMapOldest(searchCache, 300);
        // Pre-seed lightweight detail cache for posters & fast clicks
        for (const it of items) {
          const dk = `${it.media_type}:${it.tmdb_id}`;
          if (!detailCache.has(dk)) {
            detailCache.set(dk, {
              expiresAt: Date.now() + 5 * 60 * 1000,
              detail: {
                item: it,
                posterPath: extractTmdbImageRelPath(it.poster),
                backdropPath: '',
                seasons: it.season_map || [],
                fetchedAt: 0, // marks partial/search-seeded
              },
            });
            trimMapOldest(detailCache, 400);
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
        const req = buildTmdbApiRequest(params.base, params.apiKey, `/${params.mediaType}/${params.tmdbId}`);
        const res = await fetch(req.url, { headers: req.headers, signal: AbortSignal.timeout(8000) });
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
      fetchedAt: now,
    };
    detailCache.set(key, { expiresAt: now + 30 * 60 * 1000, detail: rich });
    trimMapOldest(detailCache, 400);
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

  if (!params.apiKey.trim()) {
    return makeFallback();
  }

  try {
    const req = buildTmdbApiRequest(
      params.base,
      params.apiKey,
      `/tv/${params.tmdbId}/season/${params.seasonNumber}`
    );
    const res = await fetch(req.url, { headers: req.headers, signal: AbortSignal.timeout(8000) });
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
// Emby DTO Builders (Native Schema Compatibility)
// ============================================================================
function normalizeMatchKey(raw: string): string {
  return String(raw || '')
    .toLowerCase()
    .replace(/^\[(点播|已订阅|cloudsub)\]\s*/i, '')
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

export function buildVirtualItemOverview(baseOverview: string, alreadySubscribed: boolean): string {
  const banner = alreadySubscribed
    ? '【CloudSub 已订阅 · 虚拟点播】点击「播放」将实时检索网盘资源并 302 原画播放；如当前暂无可用源，后台将持续为您自动追更。'
    : '【CloudSub 点播 / 另类订阅】点击「播放」将实时检索网盘资源并 302 原画播放；若暂无可用网盘资源，将自动加入 CloudSub 追更订阅。';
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
  posterPath?: string;
  backdropPath?: string;
  includeMediaSources?: boolean;
}): Record<string, unknown> {
  const { item, serverId, alreadySubscribed } = params;
  const isMovie = item.media_type === 'movie';
  const id = isMovie ? buildVirtualMovieId(item.tmdb_id) : buildVirtualTvId(item.tmdb_id);
  const badge = alreadySubscribed ? '[已订阅]' : '[点播]';
  const yearNum = Number(item.year) || undefined;
  const runtimeMin = item.runtime || (isMovie ? 110 : 45);
  const runtimeTicks = runtimeMin * 60 * 10_000_000;
  const hasPoster = Boolean(params.posterPath || item.poster);
  const hasBackdrop = Boolean(params.backdropPath || hasPoster);

  const dto: Record<string, unknown> = {
    Name: `${badge} ${item.title}`,
    OriginalTitle: item.original_title || item.title,
    ServerId: serverId || undefined,
    Id: id,
    Type: isMovie ? 'Movie' : 'Series',
    IsFolder: !isMovie,
    MediaType: isMovie ? 'Video' : undefined,
    ProductionYear: yearNum,
    PremiereDate: item.year ? `${item.year}-01-01T00:00:00.0000000Z` : undefined,
    CommunityRating: item.vote ? Number(item.vote.toFixed(1)) : undefined,
    Overview: buildVirtualItemOverview(item.overview || '', alreadySubscribed),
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
      IsFavorite: false,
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
  includeMediaSources?: boolean;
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
    Overview: buildVirtualItemOverview(ep.overview || detail.item.overview || '', alreadySubscribed),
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
      IsFavorite: false,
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
  const directUrl = `/emby/Videos/${encodeURIComponent(virtualId)}/stream.mp4?${qs.toString()}`;

  return {
    Protocol: 'Http',
    Id: virtualId,
    Path: directUrl,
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
        Width: 1920,
        Height: 1080,
        AspectRatio: '16:9',
        IsDefault: true,
        DisplayTitle: '1080p H264 (CloudSub 点播)',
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
export async function serveVirtualTmdbImage(params: {
  parsed: ParsedVirtualItemId;
  imageType: string;
  tmdbBase: string;
  tmdbApiKey: string;
  res: ServerResponse;
}): Promise<void> {
  const { parsed, imageType, tmdbBase, tmdbApiKey, res } = params;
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

  // Strictly validate TMDB relative image path (e.g. "/abc123.jpg")
  if (!imgRel || !/^\/[A-Za-z0-9_.-]+\.(?:jpg|jpeg|png|webp)$/i.test(imgRel)) {
    res.statusCode = 404;
    res.end();
    return;
  }

  const sizePreset = lowerType === 'backdrop' ? 'w1280' : 'w500';
  const targetUrl = `https://image.tmdb.org/t/p/${sizePreset}${imgRel}`;
  const now = Date.now();
  const cached = imageCache.get(targetUrl);
  if (cached && cached.expiresAt > now) {
    res.statusCode = 200;
    res.setHeader('Content-Type', cached.contentType);
    res.setHeader('Content-Length', String(cached.data.length));
    res.setHeader('Cache-Control', 'public, max-age=86400');
    res.end(cached.data);
    return;
  }

  try {
    const resp = await fetch(targetUrl, {
      headers: { Accept: 'image/*' },
      signal: AbortSignal.timeout(8000),
    });
    if (!resp.ok) {
      res.statusCode = 404;
      res.end();
      return;
    }
    const buf = Buffer.from(await resp.arrayBuffer());
    const contentType = resp.headers.get('content-type') || 'image/jpeg';
    if (buf.length > 0 && buf.length <= 4 * 1024 * 1024) {
      imageCache.set(targetUrl, { expiresAt: now + 30 * 60 * 1000, contentType, data: buf });
      trimMapOldest(imageCache, 150);
    }
    res.statusCode = 200;
    res.setHeader('Content-Type', contentType);
    res.setHeader('Content-Length', String(buf.length));
    res.setHeader('Cache-Control', 'public, max-age=86400');
    res.end(buf);
  } catch {
    res.statusCode = 502;
    res.end();
  }
}

// ============================================================================
// Playable Status Notice MP4 Generator & HTTP Range Streamer
// ============================================================================
export type NoticeVideoKind = 'subscribed' | 'processing' | 'error';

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
      // continue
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

async function ensureNoticeMp4Buffer(kind: NoticeVideoKind): Promise<Buffer | null> {
  const mem = noticeVideoCache.get(kind);
  if (mem && mem.length > 0) return mem;

  const cacheDir = path.resolve(process.cwd(), 'data', 'notice-videos');
  const outFile = path.join(cacheDir, `cloudsub_notice_${kind}_v1.mp4`);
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
    // regenerate below
  }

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
        : kind === 'processing'
          ? {
              zhTitle: '已匹配网盘资源 · 正在后台高速转存中',
              zhSub: '请等待约 15 秒后再次点击播放，完成后将直接 302 原画起播并自动归档',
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
      'color=c=#0f172a:s=1280x720:r=24:d=6',
      '-f',
      'lavfi',
      '-i',
      'anullsrc=channel_layout=stereo:sample_rate=48000',
      '-t',
      '6',
    ];
    if (vfParts.length > 0) {
      args.push('-vf', vfParts.join(','));
    }
    args.push(
      '-c:v',
      'libx264',
      '-preset',
      'ultrafast',
      '-tune',
      'stillimage',
      '-pix_fmt',
      'yuv420p',
      '-profile:v',
      'baseline',
      '-level',
      '3.1',
      '-c:a',
      'aac',
      '-b:a',
      '64k',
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
  } catch {
    // ffmpeg unavailable on host — return null and handle gracefully in caller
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
