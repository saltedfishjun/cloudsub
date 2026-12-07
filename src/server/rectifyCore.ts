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
  computeTitleSimilarityFast,
  evaluateMatchAndNaming,
  inferSmartRegion,
  normalizeText,
} from './matcher.ts';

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
      let sourceLabel = `订阅 #${sub.id}`;

      const hasRealTmdbId = sub.tmdb_id > 0 && sub.tmdb_id < 9000000;
      const needsGenericGenres =
        effectiveGenres.length === 0 ||
        effectiveGenres.every((g) => g === '剧集' || g === '电影' || g === '剧情');
      const needsSeasonMap =
        sub.media_type === 'tv' && (!effectiveSeasonMap || effectiveSeasonMap.length === 0);

      if ((!sub.category_override || needsSeasonMap) && tmdbApiKey) {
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
            if (hit.tmdb_id > 0 && hit.tmdb_id < 9000000) {
              effectiveTmdbId = hit.tmdb_id;
              if (sub.media_type === 'tv' && (!hitSeasonMap || hitSeasonMap.length === 0)) {
                const tvDetail = await fetchDetailCached(effectiveTmdbId, 'tv', hit.year || sub.year || parsedYear);
                if (tvDetail?.seasonMap && tvDetail.seasonMap.length > 0) {
                  hitSeasonMap = tvDetail.seasonMap;
                }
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
          if (sub.media_type === 'tv' && tmdbMeta.seasonMap && tmdbMeta.seasonMap.length > 0) {
            effectiveSeasonMap = tmdbMeta.seasonMap;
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
        if (hit.media_type === 'tv' && hit.tmdb_id > 0 && (!hitSeasonMap || hitSeasonMap.length === 0)) {
          const tvDetail = await fetchDetailCached(hit.tmdb_id, 'tv', parsedYear);
          if (tvDetail?.seasonMap && tvDetail.seasonMap.length > 0) {
            hitSeasonMap = tvDetail.seasonMap;
          }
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
    if (!prev || epCount > prev.episode_count) {
      bySeason.set(seasonNum, {
        season_number: seasonNum,
        episode_count: epCount,
        name: typeof r.name === 'string' && r.name.trim() ? r.name.trim().slice(0, 80) : `Season ${seasonNum}`,
      });
    }
  }
  const cleaned = [...bySeason.values()].sort((a, b) => a.season_number - b.season_number);
  return cleaned.length > 0 ? cleaned : undefined;
}

