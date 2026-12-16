import type {
  LibraryRectifyItem,
  LibraryRectifyTargetRoot,
  MediaType,
  Subscription,
} from '../types/cloudsub.ts';
import {
  batchRename115Real,
  clear115DirCache,
  CS_RX_FOLDER_RE,
  delete115Real,
  ensure115PathReal,
  extractEpisodeKeyFromFile,
  extractSubtitleLangAndExt,
  fetchTmdbAlternativeTitles,
  fetchTmdbDetail,
  findMatching115Dir,
  isScrapedJunkDir,
  isScrapedJunkFile,
  list115AllFilesReal,
  list115FilesReal,
  move115Real,
  rename115Real,
  saveCloud115FolderSnapshot,
  select115DuplicateEpisodeDeletions,
  smartResolveTmdbCandidate,
  stripDuplicateSuffix,
  stripFileDuplicateSuffix,
  SUBTITLE_EXT_RE,
  VIDEO_EXT_RE,
  type P115FileEntry,
} from './drivers.ts';
import {
  classifyMediaCategory,
  cleanTitleForDiscovery,
  compareSubscriptionMatchCandidates,
  computeTitleSimilarityFast,
  evaluateMatchAndNaming,
  hasShareEntryFormatOrYearConflict,
  inferSmartRegion,
  normalizeText,
  type ShareOwnershipSubRef,
} from './matcher.ts';
import {
  collectShowExistingSeasonEps,
  createRectifyShowResolver,
  evaluateTvFileEpisodeBounds,
  evaluateTvFileSeasonMisalignment,
  formatSeasonMisalignmentReason,
  parseSeasonFolderNumber,
  sortRectifyExecItemsByPhase,
  type LibraryRectifySubCorrection,
  type ResolvedRectifyShowMeta,
  type TvEpisodeBoundsEval,
} from './rectifyCore.ts';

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
      folderPath?: string;
      fileNames?: string[];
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

export type { LibraryRectifySubCorrection };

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
      // Safe to ignore: progress hook is non-critical UI telemetry and must not abort the rectify scan.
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

  const { lookupTmdbSearchSmart, resolveShowMeta } = createRectifyShowResolver({
    subs: params.subs,
    tmdbBase: params.tmdbBase,
    tmdbApiKey: params.tmdbApiKey,
    customReplaceRules: params.customReplaceRules,
    subCorrectionMap,
    deps: {
      fetchTmdbDetail,
      fetchTmdbAlternativeTitles,
      smartResolveTmdbCandidate,
    },
    searchSourceLabel: 'TMDB 检索',
  });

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

    const showExistingSeasonEps =
      meta.mediaType === 'tv'
        ? collectShowExistingSeasonEps(
            folderBatches.flatMap((b) => {
              const sn = b.isSeasonSubdir ? parseSeasonFolderNumber(b.subDirName) : null;
              return b.videos.map((v) => ({ fileName: v.name, folderSeasonNum: sn }));
            })
          )
        : undefined;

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

      // Check 2.2: Exact SHA-1 & "(1)" / "（1）" / "副本" duplicate cleanup BEFORE bounds/season checks
      // so duplicate copies are ALWAYS flagged for deletion instead of being moved/renamed alongside originals
      const unflaggedForExactDup = batch.videos.filter((v) => !flaggedFids.has(v.fid));
      if (unflaggedForExactDup.length >= 2) {
        const exactDupCandidates = select115DuplicateEpisodeDeletions(unflaggedForExactDup, meta.mediaType, {
          deleteLowerQuality: false,
        });
        for (const dup of exactDupCandidates) {
          flaggedFids.add(dup.candidate.fid);
          addIssue(
            {
              kind: 'duplicate_episode',
              severity: 'high',
              title: `${meta.title} · ${dup.epKey}`,
              currentPath: `${batch.folderPath}/${dup.candidate.name}`,
              targetPath: `移入 115 回收站（保留：${dup.best.name}）`,
              actionLabel: '清理重复副本',
              reason:
                dup.reason === 'exact_sha1'
                  ? `与保留文件 SHA-1 完全一致（同内容重复副本），将移入 115 回收站并同步清理对应 STRM，不影响多画质版本`
                  : `同目录存在同名 (n)/（n）重复副本，保留原文件「${dup.best.name}」`,
              selectedByDefault: true,
            },
            {
              op: 'trash_files',
              fids: [dup.candidate.fid],
              parentCid: batch.folderCid,
              primaryFileName: dup.candidate.name,
              folderPath: batch.folderPath,
              fileNames: [dup.candidate.name],
            }
          );
        }
      }

      // Check 2.4: TV episode-bounds / foreign out-of-range / preview-in-season detection BEFORE season_misaligned
      // Prevents wildly out-of-range mis-archived files (e.g. E1000+ inside a 200-ep show) from being blindly renamed!
      if (meta.mediaType === 'tv') {
        const currentSeasonNum = batch.isSeasonSubdir ? parseSeasonFolderNumber(batch.subDirName) : null;
        const foreignEntries: Array<{ vid: P115FileEntry; fids: string[]; ev: TvEpisodeBoundsEval }> = [];
        const overflowEntries: Array<{ vid: P115FileEntry; fids: string[]; ev: TvEpisodeBoundsEval }> = [];
        const previewEntries: Array<{ vid: P115FileEntry; fids: string[]; ev: TvEpisodeBoundsEval }> = [];

        for (const vid of batch.videos) {
          if (flaggedFids.has(vid.fid)) continue;
          const bEv = evaluateTvFileEpisodeBounds({
            meta: meta as ResolvedRectifyShowMeta,
            fileName: vid.name,
            isSeasonSubdir: batch.isSeasonSubdir,
            currentSeasonNum,
            existingSeasonEps: showExistingSeasonEps,
          });
          if (!bEv) continue;

          flaggedFids.add(vid.fid);
          const vidStem = vid.name.replace(VIDEO_EXT_RE, '').toLowerCase();
          const siblingSubs = batch.subtitles.filter((s) => {
            const { stem } = extractSubtitleLangAndExt(s.name);
            const low = stem.toLowerCase();
            return low === vidStem || low.startsWith(`${vidStem}.`);
          });
          const fidsToHandle = [vid.fid, ...siblingSubs.map((s) => s.fid)];

          if (bEv.anomaly === 'foreign_episode') {
            foreignEntries.push({ vid, fids: fidsToHandle, ev: bEv });
          } else if (bEv.anomaly === 'preview_in_season') {
            previewEntries.push({ vid, fids: fidsToHandle, ev: bEv });
          } else {
            overflowEntries.push({ vid, fids: fidsToHandle, ev: bEv });
          }
        }

        const emitBoundsTrashGroup = (
          entries: Array<{ vid: P115FileEntry; fids: string[]; ev: TvEpisodeBoundsEval }>,
          isForeign: boolean
        ) => {
          if (entries.length === 0) return;
          if (entries.length <= 3) {
            for (const entry of entries) {
              addIssue(
                {
                  kind: 'mixed_wrong_video',
                  severity: entry.ev.severity,
                  title: entry.vid.name,
                  currentPath: `${batch.folderPath}/${entry.vid.name}`,
                  targetPath: '移入 115 回收站（可恢复）',
                  actionLabel: isForeign ? '移出超集错剧' : '移出超集异常文件',
                  reason: entry.ev.reason,
                  selectedByDefault: entry.ev.selectedByDefault,
                  canManualPick: true,
                },
                {
                  op: 'trash_files',
                  fids: entry.fids,
                  parentCid: batch.folderCid,
                  primaryFileName: entry.vid.name,
                  folderPath: batch.folderPath,
                  fileNames: [entry.vid.name],
                }
              );
            }
          } else {
            const eps = entries.map((e) => e.ev.parsedEpisode).filter((n) => n > 0);
            const minEp = eps.length > 0 ? Math.min(...eps) : 0;
            const maxEp = eps.length > 0 ? Math.max(...eps) : 0;
            const epSpan = minEp > 0 ? `E${minEp}${maxEp > minEp ? `~E${maxEp}` : ''}` : `${entries.length} 个文件`;
            const samples = entries
              .slice(0, 3)
              .map((e) => e.vid.name)
              .join('、');
            const allFids = [...new Set(entries.flatMap((e) => e.fids))];
            const allNames = entries.map((e) => e.vid.name);
            const firstEv = entries[0].ev;
            addIssue(
              {
                kind: 'mixed_wrong_video',
                severity: firstEv.severity,
                title: isForeign
                  ? `${meta.title} · 超集疑似错剧（${entries.length} 个，${epSpan}）`
                  : `${meta.title} · 超集数异常（${entries.length} 个，${epSpan}）`,
                currentPath: `${batch.folderPath}（含 ${samples} 等 ${entries.length} 个文件）`,
                targetPath: '批量移入 115 回收站（可恢复）',
                actionLabel: isForeign ? '批量移出超集错剧' : '批量移出超集异常',
                reason: `${firstEv.reason}（同目录共检出 ${entries.length} 个同类越界文件：${epSpan}）`,
                selectedByDefault: firstEv.selectedByDefault,
                fileCount: entries.length,
                canManualPick: false,
              },
              {
                op: 'trash_files',
                fids: allFids,
                parentCid: batch.folderCid,
                primaryFileName: entries[0].vid.name,
                folderPath: batch.folderPath,
                fileNames: allNames,
              }
            );
          }
        };

        emitBoundsTrashGroup(foreignEntries, true);
        emitBoundsTrashGroup(overflowEntries, false);

        for (const entry of previewEntries) {
          addIssue(
            {
              kind: 'season_misaligned',
              severity: 'medium',
              title: `${meta.title} · 非正片前瞻/预告 → Season 00`,
              currentPath: `${batch.folderPath}/${entry.vid.name}`,
              targetPath: `/${[...libRootSegs, ...expectedRel, 'Season 00', entry.vid.name].join('/')}`,
              actionLabel: '移入 Season 00',
              reason: entry.ev.reason,
              selectedByDefault: false,
              fileCount: 1,
              canManualPick: false,
            },
            {
              op: 'route_video_to_sub',
              fids: entry.fids,
              parentCid: batch.folderCid,
              renames: [],
              targetSegments: [...expectedRel, 'Season 00'],
            }
          );
        }
      }

      // Check 2.6: TV season misalignment & TMDB absolute-episode-to-season overflow rectification (via shared rectifyCore)
      if (meta.mediaType === 'tv') {
        const currentSeasonNum = batch.isSeasonSubdir ? parseSeasonFolderNumber(batch.subDirName) : null;
        const seasonMoveGroups = new Map<
          string,
          {
            targetSeasonDir: string;
            videos: P115FileEntry[];
            fids: string[];
            renames: Array<{ fid: string; newName: string }>;
            absSamples: string[];
            absMappedCount: number;
            looseRootCount: number;
          }
        >();

        for (const vid of batch.videos) {
          if (flaggedFids.has(vid.fid)) continue;
          const ext = vid.name.match(/(\.[A-Za-z0-9]{2,5})$/)?.[1] || '.mkv';
          const ev = evaluateTvFileSeasonMisalignment({
            meta: meta as ResolvedRectifyShowMeta,
            fileName: vid.name,
            ext,
            isSeasonSubdir: batch.isSeasonSubdir,
            currentFolderName: batch.subDirName,
            currentSeasonNum,
            categoryDirs: params.categoryDirs,
            customReplaceRules: params.customReplaceRules,
          });
          if (!ev || !ev.misaligned) continue;

          flaggedFids.add(vid.fid);
          const vidStem = vid.name.replace(VIDEO_EXT_RE, '').toLowerCase();
          const siblingSubs = batch.subtitles.filter((s) => {
            const { stem } = extractSubtitleLangAndExt(s.name);
            const low = stem.toLowerCase();
            return low === vidStem || low.startsWith(`${vidStem}.`);
          });

          const targetSeasonDir = ev.seasonDir;
          let grp = seasonMoveGroups.get(targetSeasonDir);
          if (!grp) {
            grp = {
              targetSeasonDir,
              videos: [],
              fids: [],
              renames: [],
              absSamples: [],
              absMappedCount: 0,
              looseRootCount: 0,
            };
            seasonMoveGroups.set(targetSeasonDir, grp);
          }

          grp.videos.push(vid);
          grp.fids.push(vid.fid, ...siblingSubs.map((s) => s.fid));
          if (ev.formattedFile !== vid.name) {
            grp.renames.push({ fid: vid.fid, newName: ev.formattedFile });
          }
          const finalStem = ev.formattedFile.replace(/\.[A-Za-z0-9]{2,5}$/, '');
          for (const subFile of siblingSubs) {
            const { suffix } = extractSubtitleLangAndExt(subFile.name);
            const newSubName = `${finalStem}${suffix}`;
            if (newSubName !== subFile.name) {
              grp.renames.push({ fid: subFile.fid, newName: newSubName });
            }
          }
          if (ev.mappedFromAbs) {
            grp.absMappedCount += 1;
            if (ev.absSample && grp.absSamples.length < 3) grp.absSamples.push(ev.absSample);
          }
          if (ev.looseInShowRoot) grp.looseRootCount += 1;
        }

        for (const grp of seasonMoveGroups.values()) {
          const srcLabel = batch.isSeasonSubdir && batch.subDirName ? batch.subDirName : '剧集根目录';
          const singleVid = grp.videos.length === 1 ? grp.videos[0] : null;
          const singleNewName = singleVid
            ? grp.renames.find((r) => r.fid === singleVid.fid)?.newName || singleVid.name
            : '';

          addIssue(
            {
              kind: 'season_misaligned',
              severity: 'high',
              title: `${meta.title} · ${srcLabel} → ${grp.targetSeasonDir}${grp.videos.length > 1 ? `（${grp.videos.length} 集）` : ''}`,
              currentPath: singleVid
                ? `${batch.folderPath}/${singleVid.name}`
                : `${batch.folderPath}（共 ${grp.videos.length} 集错位）`,
              targetPath: `/${[...libRootSegs, ...expectedRel, grp.targetSeasonDir].join('/')}${singleNewName ? `/${singleNewName}` : ''}`,
              actionLabel: grp.absMappedCount > 0 ? '绝对集数季矫正' : '修正季目录归属',
              reason: formatSeasonMisalignmentReason({
                scope: 'cloud_115',
                totalCount: grp.videos.length,
                absMappedCount: grp.absMappedCount,
                absSamples: grp.absSamples,
                looseRootCount: grp.looseRootCount,
                srcFolderLabel: srcLabel,
                targetSeasonDir: grp.targetSeasonDir,
                metaSource: meta.source,
              }),
              selectedByDefault: true,
              fileCount: grp.videos.length,
              canManualPick: false,
            },
            {
              op: 'route_video_to_sub',
              fids: [...new Set(grp.fids)],
              parentCid: batch.folderCid,
              renames: grp.renames,
              targetSegments: [...expectedRel, grp.targetSeasonDir],
            }
          );
        }
      }

      // Check 3: Remaining lower-quality same-episode duplicates + orphan solo "(1)" / "（1）" suffix cleanup
      const remainingVideos = batch.videos.filter((v) => !flaggedFids.has(v.fid));
      if (remainingVideos.length >= 2) {
        const dupCandidates = select115DuplicateEpisodeDeletions(remainingVideos, meta.mediaType, {
          deleteLowerQuality: true,
        });
        for (const dup of dupCandidates) {
          flaggedFids.add(dup.candidate.fid);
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
                    ? `同目录存在同名 (n)/（n）重复副本，保留原文件「${dup.best.name}」`
                    : `同目录存在更高规格/更大体积版本（规格分 ${dup.bestRank} vs ${dup.candRank}）`,
              selectedByDefault: isExact ? true : Boolean(params.upgradeDeleteOld),
            },
            {
              op: 'trash_files',
              fids: [dup.candidate.fid],
              parentCid: batch.folderCid,
              primaryFileName: dup.candidate.name,
              folderPath: batch.folderPath,
              fileNames: [dup.candidate.name],
            }
          );
        }
      }

      // Check 3.5: Orphan solo "(1)" / "（1）" filename suffix cleanup (when no un-suffixed original exists in folder)
      const allFolderNamesLower = new Set(
        batch.videos.filter((v) => !flaggedFids.has(v.fid)).map((v) => v.name.toLowerCase())
      );
      const batchTargetSegs =
        batch.isSeasonSubdir && batch.subDirName ? [...expectedRel, batch.subDirName] : expectedRel;
      for (const vid of batch.videos) {
        if (flaggedFids.has(vid.fid)) continue;
        const dupInfo = stripFileDuplicateSuffix(vid.name);
        if (!dupInfo.isDup || !dupInfo.cleanFileName || dupInfo.cleanFileName === vid.name) continue;
        if (allFolderNamesLower.has(dupInfo.cleanFileName.toLowerCase())) continue;
        allFolderNamesLower.add(dupInfo.cleanFileName.toLowerCase());
        flaggedFids.add(vid.fid);
        addIssue(
          {
            kind: 'duplicate_episode',
            severity: 'low',
            title: `${meta.title} · 去除多余 (${dupInfo.dupIndex}) 后缀`,
            currentPath: `${batch.folderPath}/${vid.name}`,
            targetPath: `${batch.folderPath}/${dupInfo.cleanFileName}`,
            actionLabel: '规范去除 (n) 后缀',
            reason: `该文件是目录内唯一版本但残留 115 重名后缀「(${dupInfo.dupIndex})」，原地改名为规范文件名不影响播放`,
            selectedByDefault: true,
          },
          {
            op: 'route_video_to_sub',
            fids: [vid.fid],
            parentCid: batch.folderCid,
            renames: [{ fid: vid.fid, newName: dupInfo.cleanFileName }],
            targetSegments: batchTargetSegs,
          }
        );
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
          if (
            ev.verdict !== 'rejected' &&
            ev.score >= 0.68 &&
            (!bestSub ||
              !bestEval ||
              compareSubscriptionMatchCandidates(
                { sub: s, ev, fileName: vid.name },
                { sub: bestSub, ev: bestEval, fileName: vid.name }
              ) > 0)
          ) {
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
      // Safe to ignore: progress hook is non-critical UI telemetry and must not abort the rectify apply loop.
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

  // Execute directory moves/merges before file/season moves and deletions so target show folders exist first
  const orderedItems = sortRectifyExecItemsByPhase(params.selectedItems);
  let dirTreeMutated = false;

  for (let idx = 0; idx < orderedItems.length; idx++) {
    const entry = orderedItems[idx];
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
          dirTreeMutated = true;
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
          dirTreeMutated = true;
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
          dirTreeMutated = true;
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
          dirTreeMutated = true;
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
          dirTreeMutated = true;
          results.push({ id: entry.id, ok: true, msg: '已合并重复 (1) 目录并清理空目录' });
        } else {
          failed += 1;
          results.push({ id: entry.id, ok: false, msg: merged.error || '合并重复目录失败' });
        }
      } else {
        const rn = await rename115Real(params.cookie, plan.srcCid, plan.cleanName, plan.parentCid);
        if (rn.ok) {
          succeeded += 1;
          dirTreeMutated = true;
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
      // Flush stale 115 directory cache if an earlier Phase-1 move_or_merge_dir relocated a show dir
      if (dirTreeMutated) {
        clear115DirCache();
        dirTreeMutated = false;
      }
      const ensured = await ensure115PathReal(params.cookie, libRootCid, plan.targetSegments);
      if (!ensured.ok || !ensured.cid) {
        if (ensured.error?.includes('频率保护')) rateLimitErr = ensured.error;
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

