import type {
  CategoryDirConfig,
  MediaCategory,
  MediaRegion,
  MediaType,
  RankingItem,
  Subscription,
  TmdbSeasonInfo,
} from '../types/cloudsub.ts';
import {
  cleanTitleForDiscovery,
  computeOngoingEpisodeGrace,
  computeTitleSimilarityFast,
  evaluateMatchAndNaming,
  inferSmartRegion,
  mapAbsoluteEpisodeToTmdbSeason,
  normalizeText,
  resolveEffectiveSeriesBounds,
  shouldRemapExplicitSeasonAsAbsolute,
} from './matcher.ts';
import { isOngoingTmdbStatus } from '../lib/subscriptionAnomaly.ts';

export interface LibraryRectifySubCorrection {
  subId: number;
  region?: MediaRegion;
  alias?: string;
  genres?: string[];
  tmdbId?: number;
  seasonMap?: TmdbSeasonInfo[];
}

export interface ResolvedRectifyShowMeta {
  title: string;
  alias: string;
  year: string;
  tmdbId: number;
  mediaType: MediaType;
  genres: string[];
  region: MediaRegion;
  categoryOverride?: MediaCategory | '';
  overview: string;
  seasonMap?: TmdbSeasonInfo[];
  totalEps?: number;
  airedEps?: number;
  tmdbStatus?: string;
  episodeGroupId?: string;
  episodeGroupName?: string;
  hasCrossFormatCounterpart?: boolean;
  counterpartYear?: string;
  source: string;
}

/**
 * Extracts the integer season number from a season folder name such as
 * "Season 01", "S2", "Specials", "第3季", etc. Returns null if unrecognized.
 */
export function parseSeasonFolderNumber(dirName?: string): number | null {
  const s = String(dirName || '').trim();
  if (!s) return null;
  if (/^(?:specials?|sp|ova|oad|season\s*0+|番外|特别篇|特典)$/i.test(s)) return 0;
  const m1 = s.match(/^(?:season\s*|s)(\d{1,2})$/i);
  if (m1) return parseInt(m1[1], 10);
  const m2 = s.match(/^第\s*(\d{1,2})\s*[季部]$/);
  if (m2) return parseInt(m2[1], 10);
  const m3 = s.match(/^年番\s*(\d{1,2})$/);
  if (m3) return parseInt(m3[1], 10);
  const cnMap: Record<string, number> = {
    零: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10,
  };
  const m4 = s.match(/^第\s*([零一二两三四五六七八九十]+)\s*[季部]$/);
  if (m4) {
    const raw = m4[1];
    if (raw.length === 1 && cnMap[raw] !== undefined) return cnMap[raw];
    if (raw.startsWith('十')) return 10 + (cnMap[raw.slice(1)] || 0);
  }
  return null;
}

export interface TmdbLookupDeps {
  fetchTmdbDetail: (params: {
    base: string;
    apiKey: string;
    tmdbId: number;
    mediaType: MediaType;
    includeAiredSeasonCounts?: boolean;
  }) => Promise<{ ok: boolean; item?: RankingItem | null }>;
  fetchTmdbAlternativeTitles: (params: {
    base: string;
    apiKey: string;
    mediaType: MediaType;
    tmdbId: number;
  }) => Promise<string[]>;
  smartResolveTmdbCandidate: (params: {
    base: string;
    apiKey: string;
    query: string;
    hintYear: string;
    preferMediaType: MediaType;
    customReplaceRules?: Array<[string, string]>;
    minSim?: number;
  }) => Promise<{ item: RankingItem | null; matchedAliases: string[] }>;
}

/**
 * Creates a unified, cache-backed show metadata resolver shared by both
 * 115 Cloud Library Rectify and Local STRM Library Rectify.
 *
 * Resolution priority:
 *  1) User subscription match (by {tmdb-id} or folder title similarity),
 *     cross-verified against TMDB to populate/heal region, genres, alias, and season_map.
 *  2) Direct TMDB detail lookup by {tmdb-id} (with alternative_titles AKA fallback).
 *  3) Smart TMDB search by cleaned folder title + year (with TV detail season_map hydration).
 */
export function createRectifyShowResolver(params: {
  subs: Subscription[];
  tmdbBase?: string;
  tmdbApiKey?: string;
  customReplaceRules?: Array<[string, string]>;
  subCorrectionMap: Map<number, LibraryRectifySubCorrection>;
  deps: TmdbLookupDeps;
  searchSourceLabel?: string;
}) {
  const tmdbBase = params.tmdbBase || 'https://api.themoviedb.org/3';
  const tmdbApiKey = params.tmdbApiKey?.trim() || '';
  const searchSourcePrefix = params.searchSourceLabel || 'TMDB 检索';

  const tmdbDetailCache = new Map<string, ResolvedRectifyShowMeta | null>();
  const tmdbSearchCache = new Map<string, { item: RankingItem; matchedAliases: string[] } | null>();

  const lookupTmdbSearchSmart = async (
    rawQuery: string,
    hintYear: string,
    preferTv: boolean
  ): Promise<{ item: RankingItem; matchedAliases: string[] } | null> => {
    if (!tmdbApiKey) return null;
    const cleaned = cleanTitleForDiscovery(
      rawQuery
        .replace(/[\[{]tmdb(?:id)?[-=]\d+[\]}]/gi, '')
        .replace(/[（(](19[5-9]\d|20[0-3]\d)[)）]/g, '')
        .trim(),
      params.customReplaceRules
    ).slice(0, 36);
    if (!cleaned || cleaned.length < 2) return null;
    const key = `${preferTv ? 'tv' : 'mv'}::${cleaned.toLowerCase()}::${hintYear}`;
    if (tmdbSearchCache.has(key)) {
      return tmdbSearchCache.get(key) || null;
    }

    const resolved = await params.deps.smartResolveTmdbCandidate({
      base: tmdbBase,
      apiKey: tmdbApiKey,
      query: cleaned,
      hintYear,
      preferMediaType: preferTv ? 'tv' : 'movie',
      customReplaceRules: params.customReplaceRules,
      minSim: 0.72,
    });
    const out = resolved.item ? { item: resolved.item, matchedAliases: resolved.matchedAliases } : null;
    tmdbSearchCache.set(key, out);
    return out;
  };

  const fetchDetailCached = async (
    tmdbId: number,
    mediaType: MediaType,
    fallbackYear: string
  ): Promise<ResolvedRectifyShowMeta | null> => {
    if (!tmdbApiKey || tmdbId <= 0) return null;
    const cacheKey = `${mediaType}:${tmdbId}`;
    if (tmdbDetailCache.has(cacheKey)) {
      return tmdbDetailCache.get(cacheKey) || null;
    }
    const dRes = await params.deps.fetchTmdbDetail({
      base: tmdbBase,
      apiKey: tmdbApiKey,
      tmdbId,
      mediaType,
      includeAiredSeasonCounts: mediaType === 'tv',
    });
    if (dRes.ok && dRes.item) {
      const d = dRes.item;
      const meta: ResolvedRectifyShowMeta = {
        title: d.title,
        alias: d.original_title || '',
        year: d.year || fallbackYear,
        tmdbId: d.tmdb_id,
        mediaType,
        genres: d.genres || [],
        region: d.region || '其他',
        overview: d.overview || '',
        seasonMap: d.season_map,
        totalEps: d.episodes,
        airedEps: d.aired_episodes,
        tmdbStatus: d.tmdb_status,
        source: `TMDB ${mediaType === 'movie' ? '电影' : '剧集'} #${d.tmdb_id}`,
      };
      tmdbDetailCache.set(cacheKey, meta);
      return meta;
    }
    tmdbDetailCache.set(cacheKey, null);
    return null;
  };

  const resolveShowMeta = async (
    rawFolderName: string,
    hasEpisodicContent: boolean
  ): Promise<ResolvedRectifyShowMeta | null> => {
    const tmdbMatch = rawFolderName.match(/[\[{]tmdb(?:id)?[-=](\d+)[\]}]/i);
    const parsedTmdbId = tmdbMatch ? Number(tmdbMatch[1]) : 0;
    const yearMatch = rawFolderName.match(/[（(](19[5-9]\d|20[0-3]\d)[)）]/);
    const parsedYear = yearMatch ? yearMatch[1] : '';
    const strippedName = rawFolderName
      .replace(/[\[{]tmdb(?:id)?[-=]\d+[\]}]/gi, '')
      .replace(/[（(](19[5-9]\d|20[0-3]\d)[)）]/g, '')
      .trim();
    const normFolder = normalizeText(strippedName);

    const verifySubMetaWithTmdb = async (sub: Subscription): Promise<ResolvedRectifyShowMeta> => {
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
      let effectiveSeasonMap = sub.season_map;
      let effectiveTotalEps = sub.total_eps > 0 ? sub.total_eps : undefined;
      let effectiveAiredEps = sub.aired_eps;
      let effectiveTmdbStatus = sub.tmdb_status;
      const boundEpisodeGroupId = (sub.tmdb_episode_group_id || '').trim();
      const boundEpisodeGroupName = (sub.tmdb_episode_group_name || '').trim();
      let sourceLabel = boundEpisodeGroupId
        ? `订阅 #${sub.id}（TMDB 剧集组${boundEpisodeGroupName ? `·${boundEpisodeGroupName}` : ''}）`
        : `订阅 #${sub.id}`;

      const hasRealTmdbId = sub.tmdb_id > 0 && sub.tmdb_id < 9000000;
      const needsGenericGenres =
        effectiveGenres.length === 0 ||
        effectiveGenres.every((g) => g === '剧集' || g === '电影' || g === '剧情');
      const needsSeasonMap =
        sub.media_type === 'tv' &&
        !boundEpisodeGroupId &&
        (!effectiveSeasonMap || effectiveSeasonMap.length === 0);
      const hasSeasonAiredData = Array.isArray(effectiveSeasonMap)
        ? effectiveSeasonMap.some(
            (s) =>
              s.season_number >= 1 &&
              typeof s.aired_episode_count === 'number' &&
              Number.isFinite(s.aired_episode_count) &&
              s.aired_episode_count >= 0
          )
        : false;
      const needsAiredData =
        sub.media_type === 'tv' &&
        !boundEpisodeGroupId &&
        isOngoingTmdbStatus(effectiveTmdbStatus) &&
        effectiveAiredEps === undefined &&
        !hasSeasonAiredData;

      if ((!sub.category_override || needsSeasonMap || needsAiredData) && tmdbApiKey) {
        let tmdbMeta: ResolvedRectifyShowMeta | null = null;
        if (hasRealTmdbId) {
          tmdbMeta = await fetchDetailCached(sub.tmdb_id, sub.media_type, sub.year || parsedYear);
        } else {
          const hitRes = await lookupTmdbSearchSmart(
            baseTitle,
            sub.year || parsedYear,
            sub.media_type === 'tv'
          );
          if (hitRes?.item) {
            const hit = hitRes.item;
            let hitSeasonMap = hit.season_map;
            let hitTotalEps = hit.episodes;
            let hitAiredEps = hit.aired_episodes;
            let hitStatus = hit.tmdb_status;
            if (hit.tmdb_id > 0 && hit.tmdb_id < 9000000) {
              effectiveTmdbId = hit.tmdb_id;
              if (sub.media_type === 'tv' && (!hitSeasonMap || hitSeasonMap.length === 0)) {
                const tvDetail = await fetchDetailCached(effectiveTmdbId, 'tv', hit.year || sub.year || parsedYear);
                if (tvDetail?.seasonMap && tvDetail.seasonMap.length > 0) {
                  hitSeasonMap = tvDetail.seasonMap;
                }
                if (tvDetail?.totalEps) hitTotalEps = tvDetail.totalEps;
                if (tvDetail?.airedEps !== undefined) hitAiredEps = tvDetail.airedEps;
                if (tvDetail?.tmdbStatus) hitStatus = tvDetail.tmdbStatus;
              }
            }
            tmdbMeta = {
              title: hit.title,
              alias: hit.original_title || '',
              year: hit.year || sub.year || parsedYear,
              tmdbId: effectiveTmdbId,
              mediaType: sub.media_type,
              genres: hit.genres || [],
              region: hit.region || '其他',
              overview: hit.overview || '',
              seasonMap: hitSeasonMap,
              totalEps: hitTotalEps,
              airedEps: hitAiredEps,
              tmdbStatus: hitStatus,
              source: `TMDB ${sub.media_type === 'movie' ? '电影' : '剧集'} #${effectiveTmdbId}`,
            };
          }
        }

        if (tmdbMeta) {
          if (!sub.category_override && tmdbMeta.region && tmdbMeta.region !== '其他') {
            effectiveRegion = tmdbMeta.region;
          }
          if (!effectiveAlias && tmdbMeta.alias) {
            effectiveAlias = tmdbMeta.alias;
          }
          if (needsGenericGenres && tmdbMeta.genres.length > 0) {
            effectiveGenres = tmdbMeta.genres;
          }
          // NEVER overwrite a user-bound TMDB Episode Group's season_map/totalEps with default TMDB seasons!
          if (!boundEpisodeGroupId && sub.media_type === 'tv' && tmdbMeta.seasonMap && tmdbMeta.seasonMap.length > 0) {
            effectiveSeasonMap = tmdbMeta.seasonMap;
          }
          if (!boundEpisodeGroupId && tmdbMeta.totalEps && tmdbMeta.totalEps > 0) {
            effectiveTotalEps = tmdbMeta.totalEps;
          }
          if (!boundEpisodeGroupId && tmdbMeta.airedEps !== undefined) {
            effectiveAiredEps = tmdbMeta.airedEps;
          }
          if (tmdbMeta.tmdbStatus) {
            effectiveTmdbStatus = tmdbMeta.tmdbStatus;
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
      let hasCorr = false;
      if (effectiveRegion !== sub.region) {
        correction.region = effectiveRegion;
        hasCorr = true;
      }
      if (!sub.alias && effectiveAlias) {
        correction.alias = effectiveAlias;
        hasCorr = true;
      }
      if (needsGenericGenres && effectiveGenres !== sub.genres && effectiveGenres.length > 0) {
        correction.genres = effectiveGenres;
        hasCorr = true;
      }
      if (!hasRealTmdbId && effectiveTmdbId > 0 && effectiveTmdbId < 9000000) {
        correction.tmdbId = effectiveTmdbId;
        hasCorr = true;
      }
      if (needsSeasonMap && effectiveSeasonMap && effectiveSeasonMap.length > 0) {
        correction.seasonMap = effectiveSeasonMap;
        hasCorr = true;
      }
      if (hasCorr) {
        params.subCorrectionMap.set(sub.id, correction);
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
        seasonMap: effectiveSeasonMap,
        totalEps: effectiveTotalEps,
        airedEps: boundEpisodeGroupId ? undefined : effectiveAiredEps,
        tmdbStatus: effectiveTmdbStatus,
        episodeGroupId: boundEpisodeGroupId || undefined,
        episodeGroupName: boundEpisodeGroupName || undefined,
        source: sourceLabel,
      };
    };

    // 1. User subscriptions first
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
      if (exactSub) return await verifySubMetaWithTmdb(exactSub);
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
      if (bestSub) return await verifySubMetaWithTmdb(bestSub);
    }

    // 2. Direct TMDB detail lookup by {tmdb-id} with AKA verification
    if (parsedTmdbId > 0 && tmdbApiKey) {
      const order: MediaType[] = hasEpisodicContent ? ['tv', 'movie'] : ['movie', 'tv'];
      for (const mt of order) {
        let resolved = await fetchDetailCached(parsedTmdbId, mt, parsedYear);
        if (!resolved) continue;

        let sim = computeTitleSimilarityFast(
          strippedName,
          resolved.title,
          resolved.alias,
          params.customReplaceRules || []
        );
        if (sim < 0.65 && strippedName) {
          const alts = await params.deps.fetchTmdbAlternativeTitles({
            base: tmdbBase,
            apiKey: tmdbApiKey,
            mediaType: mt,
            tmdbId: parsedTmdbId,
          });
          if (alts.length > 0) {
            const mergedAlias = Array.from(new Set([resolved.alias, ...alts].filter(Boolean))).join(', ');
            sim = computeTitleSimilarityFast(
              strippedName,
              resolved.title,
              mergedAlias,
              params.customReplaceRules || []
            );
            if (sim >= 0.65) {
              resolved = { ...resolved, alias: mergedAlias };
              tmdbDetailCache.set(`${mt}:${parsedTmdbId}`, resolved);
            }
          }
        }
        const explicitYearMatch = Boolean(
          parsedYear && resolved.year && Math.abs(Number(parsedYear) - Number(resolved.year)) <= 1
        );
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
    if (strippedName.length >= 2 && tmdbApiKey) {
      const hitRes = await lookupTmdbSearchSmart(strippedName, parsedYear, hasEpisodicContent);
      if (hitRes?.item) {
        const hit = hitRes.item;
        let hitSeasonMap = hit.season_map;
          let hitTotalEps = hit.episodes;
          let hitAiredEps = hit.aired_episodes;
          let hitStatus = hit.tmdb_status;
          if (hit.media_type === 'tv' && hit.tmdb_id > 0 && (!hitSeasonMap || hitSeasonMap.length === 0)) {
            const tvDetail = await fetchDetailCached(hit.tmdb_id, 'tv', parsedYear);
            if (tvDetail?.seasonMap && tvDetail.seasonMap.length > 0) {
              hitSeasonMap = tvDetail.seasonMap;
            }
            if (tvDetail?.totalEps) hitTotalEps = tvDetail.totalEps;
            if (tvDetail?.airedEps !== undefined) hitAiredEps = tvDetail.airedEps;
            if (tvDetail?.tmdbStatus) hitStatus = tvDetail.tmdbStatus;
          }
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
            seasonMap: hitSeasonMap,
            totalEps: hitTotalEps,
            airedEps: hitAiredEps,
            tmdbStatus: hitStatus,
            source: `${searchSourcePrefix} #${hit.tmdb_id}`,
          };
      }
    }

    return null;
  };

  return {
    lookupTmdbSearchSmart,
    resolveShowMeta,
  };
}

export interface TvSeasonMisalignmentEval {
  misaligned: boolean;
  mappedFromAbs: boolean;
  looseInShowRoot: boolean;
  wrongSeasonFolder: boolean;
  season: number;
  episode: string;
  seasonDir: string;
  formattedFile: string;
  absSample?: string;
}

const HAS_OWN_SEASON_RE =
  /S\d{1,2}\s*E\d|\bS\d{1,2}\b|\bSeason\s*\d{1,2}\b|第\s*[0-9一二三四五六七八九十]+\s*[季部]|年番\s*\d+/i;

const PREVIEW_OR_EXTRA_RE =
  /(?:前瞻|先导片?|超前(?:看|点映)?|预告片?|花絮|特辑|宣传片|定档|终极预告|(?<![A-Za-z0-9])(?:PV|CM|NCOP|NCED)(?:\s*\d{1,2})?(?![A-Za-z0-9]))/i;

const SPECIAL_FILENAME_RE =
  /(?:特别篇|番外篇?|总集篇|(?<![A-Za-z0-9])(?:OVA|OAD|SP)(?:\s*\d{1,2})?(?![A-Za-z0-9]))/i;

export interface TvEpisodeBoundsEval {
  anomaly: 'foreign_episode' | 'episode_overflow' | 'preview_in_season';
  severity: 'high' | 'medium';
  selectedByDefault: boolean;
  parsedSeason: number;
  parsedEpisode: number;
  maxSeasonEp?: number;
  totalRegularEps: number;
  reason: string;
}

/**
 * Checks whether a TV file inside a show directory violates TMDB episode bounds
 * (or is a preview/PV/前瞻 misfiled as a regular season episode):
 * - `foreign_episode` (high, selectedByDefault=true): episode number wildly exceeds
 *   the show's total TMDB episode count (e.g. E1050 inside a 200-ep show) — clearly
 *   mis-archived from another show and MUST be removed rather than blindly renamed.
 * - `episode_overflow` (medium, selectedByDefault=false): episode exceeds TMDB season
 *   or total episode limit and cannot be explained by valid absolute-to-season remapping
 *   (e.g. 29 eps in a 24-ep TMDB default show; prompts user to check or bind a TMDB Episode Group).
 * - `preview_in_season` (medium, selectedByDefault=false): preview/前瞻/PV/花絮 sitting
 *   inside a regular Season 01+ directory instead of Season 00.
 */
/**
 * Collects all normalized `S{season}E{episode}` keys (e.g. `S2E1`) already present across
 * a TV show's folders so `evaluateTvFileEpisodeBounds` knows when an absolute-episode remap
 * target already exists (e.g.《灵笼》has S01E01..16 + S02E01..12, so S01E13 must NOT be
 * mistaken for an absolute-numbered copy of S02E01 under TMDB's default 12+12 layout).
 */
export function collectShowExistingSeasonEps(
  entries: Array<{ fileName: string; folderSeasonNum: number | null }>
): Set<string> {
  const keys = new Set<string>();
  for (const e of entries) {
    const stem = String(e.fileName || '')
      .replace(/\.strm$/i, '')
      .replace(/\.(mkv|mp4|avi|ts|m2ts|mov|wmv|flv|webm|iso|rmvb)$/i, '')
      .replace(/(?:\s*[（(]\d{1,2}[)）]|\s*[-_ ]*副本(?:\s*\d{1,2})?)+$/g, '')
      .trim();
    if (!stem) continue;
    const se = stem.match(/(?:^|[^A-Za-z0-9])S0*(\d{1,2})\s*[._ -]*E(?:P)?0*(\d{1,4})(?!\d)/i);
    if (se) {
      const sn = Number(se[1]);
      const ep = Number(se[2]);
      if (sn >= 1 && ep >= 1) keys.add(`S${sn}E${ep}`);
      continue;
    }
    if (e.folderSeasonNum && e.folderSeasonNum >= 1) {
      const epM =
        stem.match(/(?:^|[\s._\-[（(])E(?:P)?0*(\d{1,4})(?![A-Za-z0-9])/i) ||
        stem.match(/第\s*0*(\d{1,4})\s*[集话話期回]/);
      if (epM) {
        const ep = Number(epM[1]);
        if (ep >= 1) keys.add(`S${e.folderSeasonNum}E${ep}`);
      }
    }
  }
  return keys;
}

export function evaluateTvFileEpisodeBounds(params: {
  meta: ResolvedRectifyShowMeta;
  fileName: string;
  isSeasonSubdir: boolean;
  currentSeasonNum: number | null;
  existingSeasonEps?: ReadonlySet<string>;
}): TvEpisodeBoundsEval | null {
  const { meta, fileName, isSeasonSubdir, currentSeasonNum } = params;
  if (meta.mediaType !== 'tv') return null;
  // Never flag Season 00 / Specials files as episode-bounds errors
  if (isSeasonSubdir && currentSeasonNum === 0) return null;

  // Strip extension and trailing (1) / （1） / 副本 suffixes for accurate parsing
  const rawStem = String(fileName || '')
    .replace(/\.strm$/i, '')
    .replace(/\.(mkv|mp4|avi|ts|m2ts|mov|wmv|flv|webm|iso|rmvb)$/i, '')
    .replace(/(?:\s*[（(]\d{1,2}[)）]|\s*[-_ ]*副本(?:\s*\d{1,2})?)+$/g, '')
    .trim();
  if (!rawStem) return null;

  // Strip the show's own title before testing preview keywords so a title containing "预告" etc. never self-triggers
  let checkText = rawStem;
  if (meta.title && meta.title.length >= 2) {
    checkText = checkText.split(meta.title).join(' ');
  }

  // Parse explicit SxxExx or episode number
  const seMatch = rawStem.match(/(?:^|[^A-Za-z0-9])S0*(\d{1,2})\s*[._ -]*E(?:P)?0*(\d{1,4})(?!\d)/i);
  let parsedSeason = seMatch ? Number(seMatch[1]) : (currentSeasonNum ?? 1);
  let parsedEpisode = seMatch ? Number(seMatch[2]) : 0;
  const hasExplicitSeason = Boolean(seMatch) || HAS_OWN_SEASON_RE.test(rawStem);

  if (parsedSeason === 0) return null;

  if (!parsedEpisode) {
    const strippedForEp = rawStem
      .replace(/\{tmdb-\d+\}/gi, ' ')
      .replace(/[（(](19|20)\d{2}[)）]/g, ' ')
      .replace(/\b(?:Season\s*\d{1,2}|S\d{1,2})\b/gi, ' ')
      .replace(/第\s*[0-9一二三四五六七八九十]+\s*[季部]/g, ' ')
      .replace(/年番\s*\d+/g, ' ');
    const epM =
      strippedForEp.match(/(?:^|[\s._\-[（(])E(?:P)?0*(\d{1,4})(?![A-Za-z0-9])/i) ||
      strippedForEp.match(/第\s*0*(\d{1,4})\s*[集话話期回]/);
    if (epM) {
      parsedEpisode = Number(epM[1]);
    } else {
      const cleanedBare = strippedForEp.replace(
        /\b(?:19\d{2}|20\d{2}|2160|1080|720|480|264|265|4k|60fps)\b/gi,
        ' '
      );
      const bareM = cleanedBare.match(/(?:^|[\s._\-–—\[【(（])0*(\d{1,4})(?:$|[\s._\-–—\]】)）])/);
      if (bareM) {
        const n = Number(bareM[1]);
        if (Number.isFinite(n) && n > 0 && n < 5000) {
          parsedEpisode = n;
        }
      }
    }
  }

  const eff = resolveEffectiveSeriesBounds({
    seasonMap: meta.seasonMap,
    totalEps: meta.totalEps,
    airedEps: meta.airedEps,
    tmdbStatus: meta.tmdbStatus,
    hasEpisodeGroup: Boolean(meta.episodeGroupId),
  });
  const regularSeasons = eff.regularSeasons;
  const plannedRegularEps = eff.plannedFromMap > 0 ? eff.plannedFromMap : (meta.totalEps || 0);
  const totalRegularEps = eff.usedAiredCap ? eff.effectiveTotalEps : plannedRegularEps;

  // 1. Preview / 前瞻 / 先导 / 预告 / PV / 花絮 sitting in a regular Season 01+ directory
  if (
    PREVIEW_OR_EXTRA_RE.test(checkText) &&
    !SPECIAL_FILENAME_RE.test(checkText) &&
    (currentSeasonNum === null || currentSeasonNum >= 1)
  ) {
    return {
      anomaly: 'preview_in_season',
      severity: 'medium',
      selectedByDefault: false,
      parsedSeason,
      parsedEpisode,
      totalRegularEps,
      reason: `文件名含前瞻/预告/先导/PV 等非正片标识，不应放在正片季目录内（容易导致剧集集数超出 TMDB 上限，建议移出或归入 Season 00）`,
    };
  }

  if (!parsedEpisode || parsedEpisode <= 0 || (!eff.usedAiredCap && totalRegularEps <= 0)) return null;
  if (SPECIAL_FILENAME_RE.test(checkText) && !seMatch) return null;

  // If valid in-bounds absolute-episode remapping explains this episode (e.g. One Piece S01E110 -> S04E18),
  // let evaluateTvFileSeasonMisalignment handle it as a legitimate season realignment — UNLESS the mapped
  // target episode ALREADY exists in the show (e.g.《灵笼》S01E13..16 while Season 02 already has S02E01..12)
  // OR exceeds the target season's effective aired cap, in which case this is a genuine overflow!
  if (regularSeasons.length >= 2) {
    const absTarget = mapAbsoluteEpisodeToTmdbSeason(String(parsedEpisode), regularSeasons);
    const absTargetEpNum = absTarget ? Math.floor(Number(absTarget.episode)) : 0;
    const absTargetSeasonCap = absTarget ? (eff.seasonCaps.get(absTarget.season) ?? 0) : 0;
    const absTargetWithinCap = Boolean(absTarget && absTargetEpNum > 0 && absTargetEpNum <= absTargetSeasonCap);
    const absTargetKey = absTarget ? `S${absTarget.season}E${Number(absTarget.episode)}` : '';
    const targetAlreadyExists = Boolean(absTargetKey && params.existingSeasonEps?.has(absTargetKey));
    if (absTargetWithinCap && !targetAlreadyExists) {
      if (shouldRemapExplicitSeasonAsAbsolute(parsedSeason, String(parsedEpisode), regularSeasons)) {
        return null;
      }
      const lastSeasonEpCount = regularSeasons[regularSeasons.length - 1].episode_count;
      const maxOngoingGrace = computeOngoingEpisodeGrace({
        isEnded: false,
        seasonEpCount: lastSeasonEpCount,
        totalRegularEps: plannedRegularEps,
      });
      if (
        !hasExplicitSeason &&
        parsedEpisode > regularSeasons[0].episode_count &&
        parsedEpisode <= plannedRegularEps + maxOngoingGrace
      ) {
        return null;
      }
    }
  }

  const maxSeasonNum =
    regularSeasons.length > 0 ? regularSeasons[regularSeasons.length - 1].season_number : 1;

  // 2. Severe foreign / wildly out-of-range episode (e.g. E1050 inside a 200-ep show like 斗破苍穹)
  const severeBase = Math.max(plannedRegularEps, totalRegularEps);
  const severeThreshold = severeBase + Math.max(30, Math.ceil(severeBase * 0.5));
  const isWildlyForeign =
    (severeBase > 0 && parsedEpisode > severeThreshold) ||
    (severeBase > 0 && parsedEpisode >= 500 && parsedEpisode > severeBase * 2) ||
    (regularSeasons.length > 0 && parsedSeason > maxSeasonNum + 2);

  if (isWildlyForeign) {
    return {
      anomaly: 'foreign_episode',
      severity: 'high',
      selectedByDefault: true,
      parsedSeason,
      parsedEpisode,
      totalRegularEps,
      reason: `集号 S${String(parsedSeason).padStart(2, '0')}E${parsedEpisode} 远超《${meta.title}》全剧总集数（TMDB 共 ${severeBase} 集，${meta.source}），高度疑似误入库的其他剧集文件，不应改名而应移出清理`,
    };
  }

  // 3. Moderate episode overflow past TMDB aired/season/total count (zero grace)
  const isEnded = /^(?:ended|canceled|cancelled)$/i.test(meta.tmdbStatus || '');
  const epGroupHint = meta.episodeGroupId
    ? ''
    : '（若本剧实际按非默认分季，如 TMDB 剧集组，请先在订阅详情中绑定对应剧集组后重扫）';

  if (regularSeasons.length > 0) {
    const seasonInfo = regularSeasons.find((s) => s.season_number === parsedSeason);
    if (!seasonInfo) {
      return {
        anomaly: 'episode_overflow',
        severity: 'medium',
        selectedByDefault: false,
        parsedSeason,
        parsedEpisode,
        totalRegularEps,
        reason: `季号 S${String(parsedSeason).padStart(2, '0')}E${parsedEpisode} 超出《${meta.title}》TMDB 现有分季范围（共 ${maxSeasonNum} 季 / ${totalRegularEps} 集，${meta.source}）${epGroupHint}`,
      };
    }
    const seasonCap = eff.seasonCaps.get(parsedSeason) ?? seasonInfo.episode_count;
    const lastSeasonGrace = computeOngoingEpisodeGrace({
      isEnded,
      seasonEpCount: seasonCap,
      totalRegularEps,
    });
    const seasonLimit = parsedSeason < maxSeasonNum ? seasonCap : seasonCap + lastSeasonGrace;
    if (parsedEpisode > seasonLimit) {
      const capDesc =
        eff.usedAiredCap && seasonCap < seasonInfo.episode_count
          ? `TMDB 第 ${parsedSeason} 季已上线 ${seasonCap} 集 / 计划 ${seasonInfo.episode_count} 集、全剧已上线 ${totalRegularEps} 集`
          : `TMDB 第 ${parsedSeason} 季共 ${seasonCap} 集、全剧共 ${totalRegularEps} 集`;
      return {
        anomaly: 'episode_overflow',
        severity: 'medium',
        selectedByDefault: false,
        parsedSeason,
        parsedEpisode,
        maxSeasonEp: seasonCap,
        totalRegularEps,
        reason: `集号 S${String(parsedSeason).padStart(2, '0')}E${parsedEpisode} 超出该季上限（${capDesc}，${meta.source}）${epGroupHint}`,
      };
    }
  } else {
    const ongoingGrace = computeOngoingEpisodeGrace({
      isEnded,
      totalRegularEps,
    });
    if (parsedEpisode > totalRegularEps + ongoingGrace) {
      const capDesc =
        eff.usedAiredCap && totalRegularEps < plannedRegularEps
          ? `TMDB 实际已上线 ${totalRegularEps} 集 / 计划 ${plannedRegularEps} 集`
          : `TMDB 全剧总集数共 ${totalRegularEps} 集`;
      return {
        anomaly: 'episode_overflow',
        severity: 'medium',
        selectedByDefault: false,
        parsedSeason,
        parsedEpisode,
        totalRegularEps,
        reason: `集号 E${parsedEpisode} 超出《${meta.title}》${capDesc}（${meta.source}）${epGroupHint}`,
      };
    }
  }

  return null;
}

/**
 * Unified TV file season-misalignment evaluator used by both 115 Cloud Rectify
 * and Local STRM Rectify so both engines enforce identical rules.
 */
export function evaluateTvFileSeasonMisalignment(params: {
  meta: ResolvedRectifyShowMeta;
  fileName: string;
  ext: string;
  isSeasonSubdir: boolean;
  currentFolderName?: string;
  currentSeasonNum: number | null;
  categoryDirs?: CategoryDirConfig;
  customReplaceRules?: Array<[string, string]>;
}): TvSeasonMisalignmentEval | null {
  const { meta, fileName, ext, isSeasonSubdir, currentFolderName, currentSeasonNum } = params;
  const hasOwnSeasonInName = HAS_OWN_SEASON_RE.test(fileName);
  const evalNote =
    !hasOwnSeasonInName && isSeasonSubdir && currentFolderName
      ? `${currentFolderName} ${fileName}`
      : fileName;

  const ev = evaluateMatchAndNaming({
    subTitle: meta.title,
    alias: meta.alias,
    subYear: meta.year,
    tmdbId: meta.tmdbId,
    mediaType: 'tv',
    genres: meta.genres,
    region: meta.region,
    categoryOverride: meta.categoryOverride,
    overview: meta.overview,
    categoryDirs: params.categoryDirs,
    note: evalNote,
    fileNameOnly: fileName,
    seasonMap: meta.seasonMap,
    ext: ext.replace(/^\./, ''),
    customReplaceRules: params.customReplaceRules,
  });

  if (!ev.season_dir || !ev.episode) return null;

  const mappedFromAbs = Boolean(ev.mapped_from_absolute);
  const looseInShowRoot = !isSeasonSubdir;
  const wrongSeasonFolder =
    isSeasonSubdir && currentSeasonNum !== null && currentSeasonNum !== ev.season;
  const misaligned = mappedFromAbs || looseInShowRoot || wrongSeasonFolder;

  let absSample: string | undefined;
  if (mappedFromAbs && ev.mapped_from_absolute) {
    const sPad = String(ev.season).padStart(2, '0');
    const ePad = String(ev.episode).padStart(2, '0');
    absSample = `E${ev.mapped_from_absolute}→S${sPad}E${ePad}`;
  }

  return {
    misaligned,
    mappedFromAbs,
    looseInShowRoot,
    wrongSeasonFolder,
    season: ev.season,
    episode: ev.episode,
    seasonDir: ev.season_dir,
    formattedFile: ev.formatted_file,
    absSample,
  };
}

/**
 * Formats consistent, human-readable season-misalignment explanation text
 * across 115 Cloud and Local STRM rectification items.
 */
export function formatSeasonMisalignmentReason(params: {
  scope: 'cloud_115' | 'local_strm';
  totalCount: number;
  absMappedCount: number;
  absSamples: string[];
  looseRootCount: number;
  srcFolderLabel: string;
  targetSeasonDir: string;
  metaSource: string;
}): string {
  const unit = params.scope === 'local_strm' ? '本地 STRM ' : '';
  if (params.absMappedCount > 0) {
    return `依据 TMDB 分季集数映射（${params.metaSource}），检测到 ${params.absMappedCount} 集${unit}绝对集数越界（如 ${params.absSamples.join('、')}），应迁入「${params.targetSeasonDir}」并修正 SxxExx 命名`;
  }
  if (params.looseRootCount === params.totalCount) {
    return `${params.totalCount} 个剧集${params.scope === 'local_strm' ? ' STRM ' : '视频'}直接散落在剧集根目录，应归入「${params.targetSeasonDir}」`;
  }
  return `检测到 ${params.totalCount} 集${unit}错放在「${params.srcFolderLabel}」，依据集号应归入「${params.targetSeasonDir}」`;
}

const RECTIFY_OP_PHASE_PRIORITY: Record<string, number> = {
  // Phase 1: Directory moves & merges first so target show paths stabilize before file-level moves
  move_or_merge_dir: 10,
  merge_dup_dir: 15,
  local_move_dir: 10,
  local_merge_dir: 15,
  // Phase 2: File & season-batch routing (relies on canonical show dirs existing)
  route_video_to_sub: 30,
  local_move_file: 30,
  local_move_files_batch: 30,
  // Phase 3: In-place file content rewrites
  local_rewrite_strm: 40,
  // Phase 4: Deletions last
  trash_files: 50,
  local_delete_files: 50,
  local_delete_dir: 55,
};

/**
 * Stably sorts rectification execution items so directory moves/merges ALWAYS
 * execute before season/file-level moves, rewrites, and deletions.
 */
export function sortRectifyExecItemsByPhase<T extends { plan: { op: string } }>(items: T[]): T[] {
  return items
    .map((item, idx) => ({ item, idx, prio: RECTIFY_OP_PHASE_PRIORITY[item.plan.op] ?? 35 }))
    .sort((a, b) => a.prio - b.prio || a.idx - b.idx)
    .map((x) => x.item);
}

/**
 * Validates and normalizes an untrusted season_map array (e.g. from backup JSON).
 */
export function sanitizeSeasonMap(raw: unknown): TmdbSeasonInfo[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const bySeason = new Map<number, TmdbSeasonInfo>();
  for (const row of raw.slice(0, 60)) {
    if (!row || typeof row !== 'object') continue;
    const r = row as Record<string, unknown>;
    const sn = Number(r.season_number);
    const ec = Number(r.episode_count);
    if (!Number.isFinite(sn) || sn < 0 || sn > 99 || !Number.isFinite(ec) || ec < 1 || ec > 2000) continue;
    const seasonNum = Math.floor(sn);
    const epCount = Math.floor(ec);
    const prev = bySeason.get(seasonNum);
    const rawAired = r.aired_episode_count;
    const airedCount =
      typeof rawAired === 'number' && Number.isFinite(rawAired) && rawAired >= 0
        ? Math.min(epCount, Math.floor(rawAired))
        : undefined;
    const airDate = typeof r.air_date === 'string' && r.air_date.trim() ? r.air_date.trim().slice(0, 16) : undefined;
    if (!prev || epCount > prev.episode_count) {
      bySeason.set(seasonNum, {
        season_number: seasonNum,
        episode_count: epCount,
        ...(airedCount !== undefined ? { aired_episode_count: airedCount } : {}),
        name: typeof r.name === 'string' && r.name.trim() ? r.name.trim().slice(0, 80) : `Season ${seasonNum}`,
        ...(airDate ? { air_date: airDate } : {}),
      });
    }
  }
  const cleaned = [...bySeason.values()].sort((a, b) => a.season_number - b.season_number);
  return cleaned.length > 0 ? cleaned : undefined;
}

