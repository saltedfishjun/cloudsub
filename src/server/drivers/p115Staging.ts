import type {
  MediaType,
  PendingStagedFileRef,
  RankingItem,
  Subscription,
  TmdbSpecialEpisodeItem,
} from '../../types/cloudsub.ts';
import {
  checkPerFileIngestSafety,
  classifyMediaCategory,
  cleanTitleForDiscovery,
  compareSubscriptionMatchCandidates,
  computeQualityRank,
  detectOverflowingSeasonBatches,
  evaluateMatchAndNaming,
  extractReleaseTags,
  formatSpecialEpisodeFileName,
  isAdPollutedFileName,
  normalizeText,
  resolveTheatricalSpecialToTvSub,
  stripAdPromoSegments,
  type ResolveSpecialReasonCode,
  type SpecialsTvSubCandidate,
} from '../matcher.ts';
import { recordStrmManifestEntry, writeStrmFile } from '../strm.ts';
import {
  CS_RX_FOLDER_RE,
  isAdJunkDir,
  isAdJunkFile,
  isAdJunkVideoFile,
  isScrapedJunkDir,
  isScrapedJunkFile,
  SCRAPED_JUNK_DIR_RE,
  SCRAPED_JUNK_EXACT_RE,
  SUBTITLE_EXT_RE,
  VIDEO_EXT_RE,
} from './fsUtils.ts';
import {
  classifyIncomingAgainstExisting115Folder,
  clean115DuplicateEpisodesInFolderReal,
  extractEpisodeKeyFromFile,
  extractSubtitleLangAndExt,
} from './p115Dedup.ts';
import {
  batchRename115Real,
  delete115Real,
  ensure115PathReal,
  list115AllFilesReal,
  list115FilesReal,
  list115FolderFilesCachedReal,
  move115Real,
  mutate115FolderCache,
  type P115FileEntry,
} from './p115Files.ts';
import {
  fetchTmdbSpecialsCatalogReal,
  smartResolveTmdbCandidate,
  type SpecialsScheduleCacheWriter,
} from './tmdb.ts';

export interface StagingPendingSpecialReview {
  fid: string;
  cid: string;
  pickCode?: string;
  fileName: string;
  parentHint: string;
  size: number;
  sha1?: string;
  matchedSubId?: number;
  matchedSubTitle?: string;
  matchedSubTmdbId?: number;
  candidateSubs?: Array<{ subId: number; tmdbId: number; title: string; score: number }>;
  reasonCode: ResolveSpecialReasonCode;
  reason: string;
}

/**
 * Combines parentHint + fileName for matcher evaluation without duplicating the filename
 * when 115 offline/share creates a wrapper directory identical to the video filename (with or without extension).
 */
function buildStagingEvalNote(
  cleanParentHint: string,
  cleanFileName: string,
  rawFileName: string,
  ext: string
): string {
  const filePart = cleanFileName || rawFileName || ext;
  const parent = String(cleanParentHint || '').trim();
  if (!parent) return filePart;
  const fileStem = filePart.replace(VIDEO_EXT_RE, '').trim();
  const parentNoExt = parent.replace(VIDEO_EXT_RE, '').trim();
  const normParent = normalizeText(parentNoExt);
  const normFileStem = normalizeText(fileStem);
  if (normParent && normFileStem && normParent === normFileStem) {
    return filePart;
  }
  if (fileStem.length >= 8 && parentNoExt.endsWith(fileStem)) {
    const trimmedPrefix = parentNoExt.slice(0, parentNoExt.length - fileStem.length).trim();
    return trimmedPrefix ? `${trimmedPrefix} ${filePart}`.trim() : filePart;
  }
  return `${parent} ${filePart}`.trim();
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
  excludeWords?: string;
  noiseWords?: string;
  minScore?: number;
  upgradeDeleteOld?: boolean;
  protectedFolderNames?: string[];
  skipRecentRxMinutes?: number;
  /** Enable Round 5 theatrical special -> main TV Season 00 routing before TMDB movie fallback (default true). */
  specialMergeToTvS00?: boolean;
  /** Optional pre-loaded TMDB Season 0 catalogs keyed by TV show tmdb_id (enables offline/cached S00 resolution). */
  specialsByTmdbId?: Map<number, TmdbSpecialEpisodeItem[]> | Record<number, TmdbSpecialEpisodeItem[]>;
  /** Optional DB writer for persisting lazily fetched Season 0 catalogs into episode_schedule_cache. */
  db?: SpecialsScheduleCacheWriter;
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
  matchedSubIds?: number[];
  pendingSpecialReviews?: StagingPendingSpecialReview[];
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
  const rootJunkFiles: Array<{ fid: string; name: string; stem: string; isExplicitAdJunk: boolean }> = [];
  const explicitAdJunkFids = new Set<string>();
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
          const isExplicitAd = isAdJunkDir(item.name);
          if (isExplicitAd) explicitAdJunkFids.add(item.fid);
          if (currentMeta) {
            currentMeta.junkFids.push(item.fid);
          } else {
            // Standalone junk dir directly under staging root
            rootJunkFiles.push({
              fid: item.fid,
              name: item.name,
              stem: item.name.toLowerCase(),
              isExplicitAdJunk: isExplicitAd,
            });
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
      } else if (isAdJunkVideoFile(item.name)) {
        explicitAdJunkFids.add(item.fid);
        if (currentMeta) {
          currentMeta.junkFids.push(item.fid);
        } else {
          rootJunkFiles.push({
            fid: item.fid,
            name: item.name,
            stem: item.name.replace(/\.[^.]+$/, '').toLowerCase(),
            isExplicitAdJunk: true,
          });
        }
      } else if (VIDEO_EXT_RE.test(item.name)) {
        videos.push({ file: item, parentCid: cid, parentHint: hint });
        if (currentMeta) currentMeta.videoFids.push(item.fid);
      } else if (SUBTITLE_EXT_RE.test(item.name)) {
        subtitles.push({ file: item, parentCid: cid, parentHint: hint });
      } else if (isScrapedJunkFile(item.name)) {
        const isExplicitAd = isAdJunkFile(item.name);
        if (isExplicitAd) explicitAdJunkFids.add(item.fid);
        if (currentMeta) {
          currentMeta.junkFids.push(item.fid);
        } else {
          rootJunkFiles.push({
            fid: item.fid,
            name: item.name,
            stem: item.name.replace(/\.[^.]+$/, '').toLowerCase(),
            isExplicitAdJunk: isExplicitAd,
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

    // Explicit ad/spam files & ad videos (e.g. 嫂子直播-uuf36.com.mp4, 蜂窝加速器.html, 台湾UU聊天室)
    // are ALWAYS safe to clean even if an unmoved normal video remains in the same folder or at staging root.
    for (const adFid of explicitAdJunkFids) {
      junkFidsToDelete.add(adFid);
    }

    // Root-level junk files matching moved root videos (or exact scraped artwork when root videos were moved, or explicit ad junk)
    for (const rj of rootJunkFiles) {
      if (rj.isExplicitAdJunk) {
        junkFidsToDelete.add(rj.fid);
        continue;
      }
      if (movedRootStems.size > 0) {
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

    // Clean emptied staging folders bottom-up (including nested folders whose only children were already emptied)
    const emptyFids: string[] = [];
    const emptyFidSet = new Set<string>();
    for (const dirFid of foldersToClean) {
      if (rateLimitErr) break;
      const chk = await list115FilesReal(params.cookie, dirFid, 5);
      if (chk.rateLimited) break;
      if (chk.ok && chk.items.every((it) => emptyFidSet.has(it.fid))) {
        emptyFidSet.add(dirFid);
        emptyFids.push(dirFid);
      }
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
    // Boss Decision 1: Episodic TV files must NEVER auto-fallback to an independent movie entry.
    const safeItem = looksEpisodic && resolved.item?.media_type === 'movie' ? null : resolved.item;
    tmdbCache.set(cacheKey, safeItem);
    return safeItem;
  };

  const specialMergeEnabled = params.specialMergeToTvS00 !== false;
  let cachedSpecialsTvCandidates: SpecialsTvSubCandidate[] | null = null;
  const loadSpecialsTvCandidates = async (): Promise<SpecialsTvSubCandidate[]> => {
    if (cachedSpecialsTvCandidates) return cachedSpecialsTvCandidates;
    const tvSubs = params.subs.filter((s) => s.media_type === 'tv' && s.status !== 'paused');
    const out: SpecialsTvSubCandidate[] = [];
    for (const s of tvSubs) {
      let specials: TmdbSpecialEpisodeItem[] | undefined;
      if (params.specialsByTmdbId instanceof Map) {
        specials = params.specialsByTmdbId.get(s.tmdb_id);
      } else if (params.specialsByTmdbId && typeof params.specialsByTmdbId === 'object') {
        specials = params.specialsByTmdbId[s.tmdb_id];
      }
      if (
        specials === undefined &&
        params.tmdbApiKey?.trim() &&
        s.tmdb_id > 0 &&
        s.tmdb_id < 9000000 &&
        s.special_season_count !== 0
      ) {
        const fetched = await fetchTmdbSpecialsCatalogReal({
          base: params.tmdbBase || 'https://api.themoviedb.org/3',
          apiKey: params.tmdbApiKey,
          tmdbId: s.tmdb_id,
          db: params.db,
        });
        if (fetched.ok) {
          specials = fetched.episodes;
        }
      }
      out.push({
        id: s.id,
        tmdb_id: s.tmdb_id,
        media_type: 'tv',
        title: s.title,
        official: s.official || s.title,
        alias: s.alias,
        year: s.year,
        status: s.status,
        genres: s.genres,
        region: s.region,
        category_override: s.category_override,
        overview: s.overview,
        specials: specials || [],
      });
    }
    cachedSpecialsTvCandidates = out;
    return out;
  };

  interface PlannedGroup {
    targetSegments: string[];
    parentCid: string;
    mediaType: MediaType;
    displayTitle: string;
    items: Array<{ file: P115FileEntry; finalName: string; isVideo: boolean }>;
  }
  const groupMap = new Map<string, PlannedGroup>();
  const previewCandidates: Array<{ fid: string; fileName: string; targetPath: string; finalName: string; matchedBy: string }> = [];
  const videoRefs: Array<{
    parentCid: string;
    origStem: string;
    epKey: string | null;
    finalStem: string;
    groupKey: string;
  }> = [];

  let matchedCount = 0;
  let unmatchedCount = 0;
  const safetyBlockedReasons: string[] = [];
  const pendingSpecialReviews: StagingPendingSpecialReview[] = [];
  const matchedSubIdsSet = new Set<number>();

  for (const entry of videos) {
    const ext = entry.file.name.match(/(\.[A-Za-z0-9]{2,5})$/)?.[1] || '.mkv';
    const adPolluted = isAdPollutedFileName(entry.file.name);
    const cleanFileName = adPolluted ? stripAdPromoSegments(entry.file.name) : entry.file.name;
    const cleanParentHint =
      entry.parentHint && isAdPollutedFileName(entry.parentHint)
        ? stripAdPromoSegments(entry.parentHint)
        : entry.parentHint;
    const evalNote = buildStagingEvalNote(cleanParentHint, cleanFileName, entry.file.name, ext);

    let bestSub: Subscription | null = null;
    let bestEval: ReturnType<typeof evaluateMatchAndNaming> | null = null;
    let blockedReason = '';

    for (const sub of params.subs) {
      const subExclude = [sub.exclude_words, params.excludeWords].filter(Boolean).join(',');
      const ev = evaluateMatchAndNaming({
        subTitle: sub.official || sub.title,
        alias: sub.alias,
        subYear: sub.year,
        yearStrict: sub.year_strict,
        tmdbId: sub.tmdb_id,
        mediaType: sub.media_type,
        genres: sub.genres,
        region: sub.region,
        categoryOverride: sub.category_override,
        overview: sub.overview,
        includeWords: sub.include_words,
        excludeWords: subExclude,
        noiseWords: params.noiseWords,
        minScore: params.minScore,
        categoryDirs: params.categoryDirs,
        note: evalNote,
        fileNameOnly: cleanFileName || entry.file.name,
        seasonMap: sub.season_map,
        totalEps: sub.total_eps,
        airedEps: sub.aired_eps,
        tmdbStatus: sub.tmdb_status,
        hasEpisodeGroup: Boolean((sub.tmdb_episode_group_id || '').trim()),
        ext: ext.replace(/^\./, ''),
        customReplaceRules: params.customReplaceRules,
      });
      const hasNumberedSibling =
        sub.media_type === 'tv' &&
        videos.some(
          (v) =>
            v.parentCid === entry.parentCid &&
            v.file.fid !== entry.file.fid &&
            /(?:S\d{1,2}\s*E\d{1,6}|第\s*\d{1,6}\s*[集话話期回]|(?<![A-Za-z0-9])EP?\s*\d{1,6}(?![A-Za-z0-9])|[\[\【]\s*\d{1,4}(?:\.5)?(?:v\d)?\s*[\]\】]|(?:^|[\s._])[-–—]\s*\d{1,4}(?:\.5)?(?=$|[\s._\[\(（【]))/i.test(
              v.file.name
            )
        );
      const safety = checkPerFileIngestSafety({
        fileName: cleanFileName || entry.file.name,
        mediaType: sub.media_type,
        season: ev.season,
        episode: ev.episode,
        isSpecial: ev.is_special,
        seasonMap: sub.season_map,
        totalEps: sub.total_eps,
        airedEps: sub.aired_eps,
        tmdbStatus: sub.tmdb_status,
        hasEpisodeGroup: Boolean((sub.tmdb_episode_group_id || '').trim()),
        excludeWords: subExclude,
        hasNumberedSiblingInBatch: hasNumberedSibling,
      });
      if (
        safety.ok &&
        ev.verdict === 'auto_transfer' &&
        (!bestSub ||
          !bestEval ||
          compareSubscriptionMatchCandidates(
            { sub, ev, fileName: cleanFileName || entry.file.name },
            { sub: bestSub, ev: bestEval, fileName: cleanFileName || entry.file.name }
          ) > 0)
      ) {
        bestSub = sub;
        bestEval = ev;
      } else if (!safety.ok && ev.verdict === 'auto_transfer' && !blockedReason) {
        blockedReason = `[#${sub.id} ${sub.official || sub.title}] ${safety.reason || '安全闸口拦截'}`;
      }
    }

    let matchedBy = '';
    let displayTitle = '';
    let targetMediaType: MediaType = 'tv';
    let targetSegments: string[] = [];
    let finalName = entry.file.name;

    if (bestSub && bestEval) {
      matchedSubIdsSet.add(bestSub.id);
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
      // Round 5 (Boss Decision 1): Before falling back to TMDB movie lookup, check if this candidate
      // belongs to an existing TV subscription's TMDB Season 0 (Specials).
      let s00BlockedMovieFallback = false;
      if (specialMergeEnabled) {
        const specialsCandidates = await loadSpecialsTvCandidates();
        if (specialsCandidates.length > 0) {
          const s00Res = resolveTheatricalSpecialToTvSub({
            note: evalNote,
            fileNameOnly: cleanFileName || entry.file.name,
            parentHint: cleanParentHint || undefined,
            subs: specialsCandidates,
            customReplaceRules: params.customReplaceRules,
          });
          if (s00Res.confidence === 'high' && s00Res.matchedSub && s00Res.episodeStr) {
            const tvSub = params.subs.find((s) => s.id === s00Res.matchedSub!.id);
            if (tvSub) {
              const subExclude = [tvSub.exclude_words, params.excludeWords].filter(Boolean).join(',');
              const s00Safety = checkPerFileIngestSafety({
                fileName: cleanFileName || entry.file.name,
                mediaType: 'tv',
                season: 0,
                episode: s00Res.episodeStr,
                isSpecial: true,
                seasonMap: tvSub.season_map,
                totalEps: tvSub.total_eps,
                airedEps: tvSub.aired_eps,
                tmdbStatus: tvSub.tmdb_status,
                hasEpisodeGroup: Boolean((tvSub.tmdb_episode_group_id || '').trim()),
                excludeWords: subExclude,
              });
              if (s00Safety.ok) {
                matchedSubIdsSet.add(tvSub.id);
                matchedBy = `主剧 #${tvSub.id} Season 00 (S00E${s00Res.episodeStr})`;
                targetMediaType = 'tv';
                const cls = classifyMediaCategory({
                  mediaType: 'tv',
                  genres: tvSub.genres,
                  region: tvSub.region,
                  categoryDirs: params.categoryDirs,
                  categoryOverride: tvSub.category_override,
                  title: tvSub.official || tvSub.title,
                  alias: tvSub.alias,
                  overview: tvSub.overview,
                });
                const title = tvSub.official || tvSub.title;
                displayTitle = title;
                const showDir = `${title}${tvSub.year ? ` (${tvSub.year})` : ''}${tvSub.tmdb_id ? ` {tmdb-${tvSub.tmdb_id}}` : ''}`;
                targetSegments = [cls.categoryFolder, cls.subCategory, showDir, 'Season 00'];
                finalName = formatSpecialEpisodeFileName({
                  subTitle: title,
                  subYear: tvSub.year,
                  episodeStr: s00Res.episodeStr,
                  sourceName: cleanFileName || entry.file.name,
                  ext,
                });
              } else {
                s00BlockedMovieFallback = true;
                blockedReason = `[主剧 #${tvSub.id} ${tvSub.official || tvSub.title} S00] ${s00Safety.reason || '安全闸口拦截'}`;
              }
            }
          } else if (s00Res.blockMovieFallback) {
            // Matched a subscribed TV franchise, but S00 could not uniquely identify the episode:
            // NEVER fallback to independent movie and NEVER guess S00E0N; hold for pending_review.
            s00BlockedMovieFallback = true;
            const mainLabel = s00Res.matchedSub
              ? `#${s00Res.matchedSub.id} ${s00Res.matchedSub.official || s00Res.matchedSub.title}`
              : s00Res.candidateSubs?.map((c) => `#${c.subId} ${c.title}`).join(' / ') || '候选主剧';
            blockedReason = `[S00待确认 · ${mainLabel}] ${s00Res.reason}`;
            pendingSpecialReviews.push({
              fid: entry.file.fid,
              cid: entry.parentCid,
              pickCode: entry.file.pickCode || undefined,
              fileName: entry.file.name,
              parentHint: entry.parentHint || '',
              size: Number(entry.file.size || 0),
              sha1: entry.file.sha1 || undefined,
              matchedSubId: s00Res.matchedSub?.id,
              matchedSubTitle: s00Res.matchedSub ? s00Res.matchedSub.official || s00Res.matchedSub.title : undefined,
              matchedSubTmdbId: s00Res.matchedSub?.tmdb_id,
              candidateSubs: s00Res.candidateSubs,
              reasonCode: s00Res.reasonCode,
              reason: s00Res.reason,
            });
          }
        }
      }

      if (targetSegments.length === 0 && !s00BlockedMovieFallback) {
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
            excludeWords: params.excludeWords,
            noiseWords: params.noiseWords,
            minScore: params.minScore,
            categoryDirs: params.categoryDirs,
            note: evalNote,
            fileNameOnly: cleanFileName || entry.file.name,
            seasonMap: tmdbHit.season_map,
            totalEps: tmdbHit.episodes,
            airedEps: tmdbHit.aired_episodes,
            tmdbStatus: tmdbHit.tmdb_status,
            ext: ext.replace(/^\./, ''),
            customReplaceRules: params.customReplaceRules,
          });
          const tmdbSafety = checkPerFileIngestSafety({
            fileName: cleanFileName || entry.file.name,
            mediaType: tmdbHit.media_type,
            season: ev.season,
            episode: ev.episode,
            isSpecial: ev.is_special,
            seasonMap: tmdbHit.season_map,
            totalEps: tmdbHit.episodes,
            airedEps: tmdbHit.aired_episodes,
            tmdbStatus: tmdbHit.tmdb_status,
            excludeWords: params.excludeWords,
          });
          if (tmdbSafety.ok && ev.verdict === 'auto_transfer') {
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
          } else if (!tmdbSafety.ok && ev.verdict === 'auto_transfer' && !blockedReason) {
            blockedReason = `[TMDB #${tmdbHit.tmdb_id} ${tmdbHit.title}] ${tmdbSafety.reason || '安全闸口拦截'}`;
          }
        }
      }
    }

    if (targetSegments.length === 0) {
      unmatchedCount += 1;
      if (blockedReason) {
        console.warn(`[CloudSub:staging] 暂存文件留置（安全拦截）：${blockedReason}`);
        if (safetyBlockedReasons.length < 10) {
          safetyBlockedReasons.push(blockedReason);
        }
      }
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
    previewCandidates.push({
      fid: entry.file.fid,
      fileName: entry.file.name,
      targetPath: targetSegments.join('/'),
      finalName,
      matchedBy,
    });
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

  // Cross-folder & same-folder same-episode quality dedup across the entire staging batch:
  // When both 2160p and 1080p copies of the same episode sit in staging simultaneously (e.g.
  // "完美世界剧场版.2160p" + "完美世界剧场版"), always keep the highest-quality copy and skip/clean
  // lower-quality duplicates regardless of scan order or upgradeDeleteOld setting.
  const epCandidatesByTarget = new Map<
    string,
    Array<{
      groupKey: string;
      grp: PlannedGroup;
      item: PlannedGroup['items'][number];
      rank: number;
      size: number;
      order: number;
    }>
  >();
  let candOrder = 0;
  for (const [groupKey, grp] of groupMap.entries()) {
    const targetPath = grp.targetSegments.join('/');
    for (const item of grp.items) {
      if (!item.isVideo) continue;
      const epKey = extractEpisodeKeyFromFile(item.finalName, grp.mediaType);
      if (!epKey) continue;
      const bucketKey = `${targetPath}::${epKey}`;
      const list = epCandidatesByTarget.get(bucketKey) || [];
      list.push({
        groupKey,
        grp,
        item,
        rank: computeQualityRank(extractReleaseTags(`${item.finalName} ${item.file.name}`)),
        size: item.file.size || 0,
        order: candOrder++,
      });
      epCandidatesByTarget.set(bucketKey, list);
    }
  }

  const stagingDupDroppedFids = new Set<string>();
  const stagingDupSkipItems: Array<{ file: P115FileEntry; parentCid: string; isVideo: boolean }> = [];
  for (const bucket of epCandidatesByTarget.values()) {
    if (bucket.length < 2) continue;
    bucket.sort((a, b) => b.rank - a.rank || b.size - a.size || a.order - b.order);
    for (const loser of bucket.slice(1)) {
      stagingDupDroppedFids.add(loser.item.file.fid);
      stagingDupSkipItems.push({
        file: loser.item.file,
        parentCid: loser.grp.parentCid,
        isVideo: true,
      });
    }
  }

  if (stagingDupDroppedFids.size > 0) {
    for (const [groupKey, grp] of groupMap.entries()) {
      const keptVideoStems = new Set<string>();
      const droppedVideoStems = new Set<string>();
      for (const it of grp.items) {
        if (!it.isVideo) continue;
        const stem = it.finalName.replace(/\.[A-Za-z0-9]{2,5}$/, '').toLowerCase();
        if (stagingDupDroppedFids.has(it.file.fid)) droppedVideoStems.add(stem);
        else keptVideoStems.add(stem);
      }
      grp.items = grp.items.filter((it) => {
        if (it.isVideo) return !stagingDupDroppedFids.has(it.file.fid);
        const { stem: subStemRaw } = extractSubtitleLangAndExt(it.finalName);
        const subStem = subStemRaw.toLowerCase();
        if (droppedVideoStems.has(subStem) && !keptVideoStems.has(subStem)) {
          stagingDupSkipItems.push({ file: it.file, parentCid: grp.parentCid, isVideo: false });
          return false;
        }
        return true;
      });
      if (grp.items.length === 0) {
        groupMap.delete(groupKey);
      }
    }
  }

  const preview = previewCandidates
    .filter((p) => !stagingDupDroppedFids.has(p.fid))
    .slice(0, 30)
    .map(({ fileName, targetPath, finalName, matchedBy }) => ({ fileName, targetPath, finalName, matchedBy }));

  if (params.dry) {
    const dupNote =
      stagingDupDroppedFids.size > 0 ? `，同批次低画质去重跳过 ${stagingDupDroppedFids.size} 个` : '';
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
      matchedSubIds: [...matchedSubIdsSet],
      pendingSpecialReviews: pendingSpecialReviews.length > 0 ? pendingSpecialReviews : undefined,
      preview,
      msg: `演练扫描完成：暂存区共 ${videos.length} 个视频，成功匹配 ${matchedCount} 个（未识别 ${unmatchedCount} 个保留原位${dupNote}${
        pendingSpecialReviews.length > 0 ? `，S00 待确认留置 ${pendingSpecialReviews.length} 个` : ''
      }）`,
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

  if (stagingDupSkipItems.length > 0) {
    const delBatchDup = await delete115Real(
      params.cookie,
      stagingDupSkipItems.map((x) => x.file.fid)
    );
    if (delBatchDup.rateLimited) {
      rateLimitErr = delBatchDup.error || '115 触发频率保护';
    } else if (delBatchDup.ok) {
      for (const sk of stagingDupSkipItems) {
        if (sk.isVideo) {
          skippedDupCount += 1;
          movedVideoFids.add(sk.file.fid);
          if (sk.parentCid === rootStagingCid) {
            movedRootStems.add(sk.file.name.replace(VIDEO_EXT_RE, '').toLowerCase());
          }
        }
      }
    }
  }

  for (const grp of groupMap.values()) {
    if (rateLimitErr) break;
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
  if (safetyBlockedReasons.length > 0) {
    extras.push(`安全闸口拦截留置 ${safetyBlockedReasons.length} 个（如：${safetyBlockedReasons[0]}）`);
  }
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
    matchedSubIds: [...matchedSubIdsSet],
    pendingSpecialReviews: pendingSpecialReviews.length > 0 ? pendingSpecialReviews : undefined,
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
  excludeWords?: string;
  noiseWords?: string;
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
  specialsCatalog?: TmdbSpecialEpisodeItem[];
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
        } else if (isAdJunkVideoFile(item.name)) {
          continue;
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

  const subExclude = [sub.exclude_words, params.excludeWords].filter(Boolean).join(',');
  const preparedStaged = videos.map((entry) => {
    const ext = entry.file.name.match(/(\.[A-Za-z0-9]{2,5})$/)?.[1] || '.mkv';
    const adPolluted = isAdPollutedFileName(entry.file.name);
    const cleanFileName = adPolluted ? stripAdPromoSegments(entry.file.name) : entry.file.name;
    const cleanParentHint =
      entry.parentHint && isAdPollutedFileName(entry.parentHint)
        ? stripAdPromoSegments(entry.parentHint)
        : entry.parentHint;
    const evalNote = buildStagingEvalNote(cleanParentHint, cleanFileName, entry.file.name, ext);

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
      excludeWords: subExclude,
      noiseWords: params.noiseWords,
      categoryDirs: params.categoryDirs,
      note: evalNote,
      fileNameOnly: cleanFileName || entry.file.name,
      seasonMap: sub.season_map,
      totalEps: sub.total_eps,
      airedEps: sub.aired_eps,
      tmdbStatus: sub.tmdb_status,
      hasEpisodeGroup: Boolean((sub.tmdb_episode_group_id || '').trim()),
      ext: ext.replace(/^\./, ''),
      customReplaceRules: params.customReplaceRules,
      specialsCatalog: params.specialsCatalog,
    });
    return {
      entry,
      cleanFileName: cleanFileName || entry.file.name,
      ev,
      batchSeasonKey: `${sub.id}:${ev.season}`,
    };
  });

  const batchOverflowMap = detectOverflowingSeasonBatches(
    preparedStaged.map((p) => ({
      key: p.batchSeasonKey,
      season: p.ev.season,
      episode: p.ev.episode,
      isSpecial: p.ev.is_special,
      mediaType: sub.media_type,
      seasonMap: sub.season_map,
      totalEps: sub.total_eps,
      airedEps: sub.aired_eps,
      tmdbStatus: sub.tmdb_status,
      hasEpisodeGroup: Boolean((sub.tmdb_episode_group_id || '').trim()),
    }))
  );

  for (const { entry, cleanFileName, ev, batchSeasonKey } of preparedStaged) {
    const hasNumberedSibling =
      sub.media_type === 'tv' &&
      videos.length > 1 &&
      videos.some(
        (v) =>
          v.file.fid !== entry.file.fid &&
          /(?:S\d{1,2}\s*E\d{1,6}|第\s*\d{1,6}\s*[集话話期回]|(?<![A-Za-z0-9])EP?\s*\d{1,6}(?![A-Za-z0-9]))/i.test(
            v.file.name
          )
      );
    const safety = checkPerFileIngestSafety({
      fileName: cleanFileName,
      mediaType: sub.media_type,
      season: ev.season,
      episode: ev.episode,
      isSpecial: ev.is_special,
      seasonMap: sub.season_map,
      totalEps: sub.total_eps,
      airedEps: sub.aired_eps,
      tmdbStatus: sub.tmdb_status,
      hasEpisodeGroup: Boolean((sub.tmdb_episode_group_id || '').trim()),
      excludeWords: subExclude,
      hasNumberedSiblingInBatch: hasNumberedSibling,
      batchOverflowReason: batchOverflowMap.get(batchSeasonKey),
    });
    if (!safety.ok) {
      continue;
    }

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
