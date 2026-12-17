import path from 'node:path';
import type {
  ArchivedWorkReceipt,
  DiscoveredSeriesCandidate,
  MediaCategory,
  MediaRegion,
  MediaType,
  PendingStagedFileRef,
  QualityCeiling,
  Subscription,
  TmdbSeasonInfo,
  TmdbSpecialEpisodeItem,
} from '../../types/cloudsub.ts';
import {
  analyzeShareVideoOwnership,
  checkPerFileIngestSafety,
  classifyMediaCategory,
  computeTitleSimilarityFast,
  detectOverflowingSeasonBatches,
  evaluateMatchAndNaming,
  formatSpecialEpisodeFileName,
  isAdPollutedFileName,
  resolveTheatricalSpecialToTvSub,
  stripAdPromoSegments,
  type SpecialsTvSubCandidate,
} from '../matcher.ts';
import { recordStrmManifestEntry, writeStrmFile } from '../strm.ts';
import { sleep, UA_115 } from './common.ts';
import {
  isAdJunkVideoFile,
  isScrapedJunkDir,
  isScrapedJunkFile,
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
  mkdir115Real,
  move115Real,
  mutate115FolderCache,
  type P115FileEntry,
} from './p115Files.ts';
import { p115FetchJsonGuarded } from './p115Queue.ts';
import { parse115ShareUrl } from './p115Share.ts';

let active115ReceiveCount = 0;

export function hasActive115Receive(): boolean {
  return active115ReceiveCount > 0;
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
  totalEps?: number;
  airedEps?: number;
  tmdbStatus?: string;
  hasEpisodeGroup?: boolean;
  excludeWords?: string;
  noiseWords?: string;
  allSubs?: Subscription[];
  customReplaceRules?: Array<[string, string]>;
  shareNote?: string;
  categoryDirs: { movie: string; tv: string; anime: string; documentary: string };
  upgradeDeleteOld?: boolean;
  allowUpgradeDoneSubs?: boolean;
  qualityCeiling?: QualityCeiling;
  rejectAboveCeilingRemux?: boolean;
  hasCrossFormatCounterpart?: boolean;
  counterpartYear?: string;
  /** Enable Round 5 theatrical special -> main TV Season 00 absorption before discover_companion (default true). */
  specialMergeToTvS00?: boolean;
  /** Optional TMDB Season 0 catalog for target TV show. */
  specialsCatalog?: TmdbSpecialEpisodeItem[];
  /** Optional map of TMDB Season 0 catalogs keyed by TV show tmdb_id (target & allSubs). */
  specialsByTmdbId?: Map<number, TmdbSpecialEpisodeItem[]> | Record<number, TmdbSpecialEpisodeItem[]>;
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
        } else if (isAdJunkVideoFile(item.name)) {
          junkEntries.push({ fid: item.fid, relFolders });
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

    const lookupSpecialsForTmdb = (
      targetTmdbId: number,
      isPrimaryTarget: boolean
    ): TmdbSpecialEpisodeItem[] | undefined => {
      if (isPrimaryTarget && params.specialsCatalog !== undefined) {
        return params.specialsCatalog;
      }
      if (params.specialsByTmdbId instanceof Map) {
        return params.specialsByTmdbId.get(targetTmdbId);
      }
      if (params.specialsByTmdbId && typeof params.specialsByTmdbId === 'object') {
        return params.specialsByTmdbId[targetTmdbId];
      }
      return undefined;
    };

    const targetSpecialsCatalog =
      params.mediaType === 'tv' ? lookupSpecialsForTmdb(params.tmdbId, true) : undefined;
    const specialMergeEnabled = params.specialMergeToTvS00 !== false;
    const absorbedSpecialRoutes = new Map<
      string,
      { episodeStr: string; matchedGroupTitle: string; reason: string }
    >();
    const absorbedVideoFids = new Set<string>();

    const lockedTargetTvSub: SpecialsTvSubCandidate | null =
      specialMergeEnabled && params.mediaType === 'tv' && targetSpecialsCatalog !== undefined
        ? {
            id: params.sourceSubId || 0,
            tmdb_id: params.tmdbId,
            media_type: 'tv',
            title: params.title,
            official: params.title,
            alias: params.alias,
            year: params.year,
            genres: params.genres,
            region: params.region,
            category_override: params.categoryOverride,
            overview: params.overview,
            specials: targetSpecialsCatalog,
          }
        : null;

    const discoveredSeries: DiscoveredSeriesCandidate[] = [];
    for (const g of ownership.discoveredGroups) {
      const groupVideos = videosToProcess.filter((v) => {
        const d = ownership.decisions.get(v.file.fid);
        return d?.action === 'discover_companion' && d.rawFolderName === g.rawFolderName;
      });

      const remainingGroupVideos: typeof groupVideos = [];
      let lowConfidenceS00Reason = '';

      if (lockedTargetTvSub) {
        for (const v of groupVideos) {
          const cleanFn = isAdPollutedFileName(v.file.name)
            ? stripAdPromoSegments(v.file.name) || v.file.name
            : v.file.name;
          const cleanHint = v.parentHint && isAdPollutedFileName(v.parentHint)
            ? stripAdPromoSegments(v.parentHint)
            : v.parentHint || g.rawFolderName;
          const s00Res = resolveTheatricalSpecialToTvSub({
            note: `${g.rawFolderName} ${cleanFn}`.trim(),
            fileNameOnly: cleanFn,
            parentHint: cleanHint || g.rawFolderName,
            subs: [lockedTargetTvSub],
            lockedSub: lockedTargetTvSub,
            trustLockedSubFranchise: true,
            customReplaceRules: params.customReplaceRules,
          });
          if (s00Res.confidence === 'high' && s00Res.episodeStr) {
            absorbedSpecialRoutes.set(v.file.fid, {
              episodeStr: s00Res.episodeStr,
              matchedGroupTitle: s00Res.matchedGroup?.baseTitle || '',
              reason: s00Res.reason,
            });
            absorbedVideoFids.add(v.file.fid);
          } else {
            remainingGroupVideos.push(v);
            if (!lowConfidenceS00Reason && s00Res.reason) {
              lowConfidenceS00Reason = s00Res.reason;
            }
          }
        }
      } else {
        remainingGroupVideos.push(...groupVideos);
      }

      if (remainingGroupVideos.length === 0) {
        continue;
      }

      const remainingParentCids = new Set<string>(remainingGroupVideos.map((v) => v.parentCid));
      const absorbedStemsByParent = new Map<string, Set<string>>();
      for (const v of groupVideos) {
        if (!absorbedVideoFids.has(v.file.fid)) continue;
        const set = absorbedStemsByParent.get(v.parentCid) || new Set<string>();
        set.add(v.file.name.replace(VIDEO_EXT_RE, '').toLowerCase());
        absorbedStemsByParent.set(v.parentCid, set);
      }
      const groupSubtitles = subtitlesToProcess.filter((s) => {
        if (!remainingParentCids.has(s.parentCid)) return false;
        const absStems = absorbedStemsByParent.get(s.parentCid);
        if (!absStems || absStems.size === 0) return true;
        const { stem } = extractSubtitleLangAndExt(s.file.name);
        const low = stem.toLowerCase();
        return ![...absStems].some((as) => low === as || low.startsWith(`${as}.`));
      });

      // Collect ancestor folder CIDs deepest-first for safe targeted bottom-up cleanup after confirmation
      const folderDepthMap = new Map<string, number>();
      for (const v of remainingGroupVideos) {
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
        ...remainingGroupVideos.map((v) => ({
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

      const enrichedRelationReason = lowConfidenceS00Reason
        ? `${g.relationReason}；未能在主剧「${params.title}」TMDB Season 0 唯一匹配：${lowConfidenceS00Reason}`
        : g.relationReason;

      discoveredSeries.push({
        rawFolderName: g.rawFolderName,
        cleanedTitle: g.cleanedTitle,
        year: g.year,
        mediaTypeGuess: g.mediaTypeGuess,
        fileCount: remainingGroupVideos.length,
        relationReason: enrichedRelationReason,
        sourceSubId: params.sourceSubId || 0,
        sourceSubTitle: params.title,
        cloud: '115',
        shareUrl: params.shareUrl,
        sharePw: pw,
        fromStaging: true,
        stagingRxCid: rxCid || undefined,
        stagingFolderCids: stagingFolderCids.length > 0 ? stagingFolderCids : undefined,
        stagingFiles: stagingFiles.length > 0 ? stagingFiles : undefined,
      });
    }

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

    const preparedVideos: Array<{
      f: P115FileEntry;
      parentCid: string;
      decision: ReturnType<typeof analyzeShareVideoOwnership>['decisions'] extends Map<string, infer V> ? V : never;
      routedSub?: Subscription;
      effTitle: string;
      effYear: string;
      effTmdbId: number;
      effMediaType: MediaType;
      effCls: ReturnType<typeof classifyMediaCategory>;
      effShowDir: string;
      effSeasonMap?: TmdbSeasonInfo[];
      effTotalEps?: number;
      effAiredEps?: number;
      effTmdbStatus?: string;
      effHasEpisodeGroup?: boolean;
      effExcludeWords: string;
      cleanFileName: string;
      evaluated: ReturnType<typeof evaluateMatchAndNaming>;
      batchSeasonKey: string;
    }> = [];

    for (const { file: f, parentHint, parentCid } of videosToProcess) {
      const decision = ownership.decisions.get(f.fid) || { action: 'keep_target' as const };
      const absorbedSpecial = absorbedSpecialRoutes.get(f.fid);
      if (decision.action === 'discover_companion' && !absorbedSpecial) {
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

      const effSourceSub = routedSub || (params.allSubs || []).find((s) => s.id === params.sourceSubId);
      const effTotalEps = routedSub ? routedSub.total_eps : (params.totalEps ?? effSourceSub?.total_eps);
      const effAiredEps = routedSub ? routedSub.aired_eps : (params.airedEps ?? effSourceSub?.aired_eps);
      const effTmdbStatus = routedSub ? routedSub.tmdb_status : (params.tmdbStatus ?? effSourceSub?.tmdb_status);
      const effHasEpisodeGroup = routedSub
        ? Boolean((routedSub.tmdb_episode_group_id || '').trim())
        : (params.hasEpisodeGroup ?? Boolean((effSourceSub?.tmdb_episode_group_id || '').trim()));
      const effExcludeWords = [routedSub?.exclude_words, params.excludeWords].filter(Boolean).join(',');

      const effSpecialsCatalog =
        specialMergeEnabled && effMediaType === 'tv'
          ? lookupSpecialsForTmdb(effTmdbId, !routedSub)
          : undefined;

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
        excludeWords: effExcludeWords,
        noiseWords: params.noiseWords,
        note: evalNote,
        fileNameOnly: cleanFileName || f.name,
        seasonMap: effSeasonMap,
        totalEps: effTotalEps,
        airedEps: effAiredEps,
        tmdbStatus: effTmdbStatus,
        hasEpisodeGroup: effHasEpisodeGroup,
        customReplaceRules: params.customReplaceRules,
        ext: ext.replace(/^\./, ''),
        specialsCatalog: effSpecialsCatalog,
      });

      if (absorbedSpecial) {
        evaluated.season = 0;
        evaluated.episode = absorbedSpecial.episodeStr;
        evaluated.is_special = true;
        evaluated.season_dir = 'Season 00';
        evaluated.formatted_file = formatSpecialEpisodeFileName({
          subTitle: effTitle,
          subYear: effYear,
          episodeStr: absorbedSpecial.episodeStr,
          sourceName: cleanFileName || f.name,
          ext,
        });
      }

      const effSubKey = routedSub ? routedSub.id : params.sourceSubId || effTmdbId || 0;
      preparedVideos.push({
        f,
        parentCid,
        decision,
        routedSub,
        effTitle,
        effYear,
        effTmdbId,
        effMediaType,
        effCls,
        effShowDir,
        effSeasonMap,
        effTotalEps,
        effAiredEps,
        effTmdbStatus,
        effHasEpisodeGroup,
        effExcludeWords,
        cleanFileName: cleanFileName || f.name,
        evaluated,
        batchSeasonKey: `${effSubKey}:${evaluated.season}`,
      });
    }

    const batchOverflowMap = detectOverflowingSeasonBatches(
      preparedVideos.map((p) => ({
        key: p.batchSeasonKey,
        season: p.evaluated.season,
        episode: p.evaluated.episode,
        isSpecial: p.evaluated.is_special,
        mediaType: p.effMediaType,
        seasonMap: p.effSeasonMap,
        totalEps: p.effTotalEps,
        airedEps: p.effAiredEps,
        tmdbStatus: p.effTmdbStatus,
        hasEpisodeGroup: p.effHasEpisodeGroup,
      }))
    );

    for (const item of preparedVideos) {
      const {
        f,
        parentCid,
        decision,
        routedSub,
        effTitle,
        effYear,
        effTmdbId,
        effMediaType,
        effCls,
        effShowDir,
        effSeasonMap,
        effTotalEps,
        effAiredEps,
        effTmdbStatus,
        effHasEpisodeGroup,
        effExcludeWords,
        cleanFileName,
        evaluated,
        batchSeasonKey,
      } = item;

      // Unified pre-ingest safety guard: reject out-of-range TV episodes, systematically overflowing season batches,
      // exclude/hard-junk files, movie trailers, and unnumbered non-special TV files inside multi-episode packs.
      const hasNumberedSiblingInBatch =
        effMediaType === 'tv' &&
        videosToProcess.length > 1 &&
        videosToProcess.some(
          (v) =>
            v.file.fid !== f.fid &&
            /(?:S\d{1,2}\s*E\d{1,6}|第\s*\d{1,6}\s*[集话話期回]|(?<![A-Za-z0-9])EP?\s*\d{1,6}(?![A-Za-z0-9])|^\s*[\[\(（【]?\d{1,4}[\]\)）】]?\.[a-z0-9]{2,5}$)/i.test(
              v.file.name
            )
        );
      const safety = checkPerFileIngestSafety({
        fileName: cleanFileName,
        mediaType: effMediaType,
        season: evaluated.season,
        episode: evaluated.episode,
        isSpecial: evaluated.is_special,
        seasonMap: effSeasonMap,
        totalEps: effTotalEps,
        airedEps: effAiredEps,
        tmdbStatus: effTmdbStatus,
        hasEpisodeGroup: effHasEpisodeGroup,
        excludeWords: effExcludeWords,
        hasNumberedSiblingInBatch,
        batchOverflowReason: batchOverflowMap.get(batchSeasonKey),
      });
      if (!safety.ok) {
        excludedVideoFids.push(f.fid);
        excludedParentCids.add(parentCid);
        excludedUnrelatedCount += 1;
        continue;
      }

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
        } catch (err) {
          // Non-fatal so 115 archiving continues, but log because onVideosReady handles standalone indexing, temp STRM, and instant-play wakeup.
          console.warn(`[CloudSub:p115Receive] onVideosReady hook failed (${showDirName}):`, err);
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
        grp.mediaType,
        {
          qualityCeiling: params.qualityCeiling,
          rejectAboveCeilingRemux: params.rejectAboveCeilingRemux,
          category: grp.effCategory,
        }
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
