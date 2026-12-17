import fs from 'node:fs';
import path from 'node:path';
import type {
  CategoryDirConfig,
  LibraryRectifyApplyResult,
  LibraryRectifyItem,
  LibraryRectifyTargetRoot,
  Subscription,
} from '../types/cloudsub.ts';
import {
  fetchTmdbAlternativeTitles,
  fetchTmdbDetail,
  isScrapedJunkDir,
  isScrapedJunkFile,
  smartResolveTmdbCandidate,
  stripDuplicateSuffix,
  stripFileDuplicateSuffix,
} from './drivers.ts';
import {
  classifyMediaCategory,
  cleanTitleForDiscovery,
  computeTitleSimilarityFast,
  evaluateMatchAndNaming,
  hasShareEntryFormatOrYearConflict,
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
  type TvEpisodeBoundsEval,
} from './rectifyCore.ts';
import {
  buildStrmPlayUrl,
  computeSimpleQualityRank,
  extractEpisodeKeyFromMediaName,
  extractPickCodeFromStrmContent,
  isValidPickCode,
  loadStrmManifest,
  moveCompanionSidecarsForStrm,
  removeCompanionSidecarsForStrm,
  resolveSafeStrmPath,
  sanitizeFsSegment,
  saveStrmManifest,
  verifyPickCodeSig,
  type StrmManifestEntry,
} from './strm.ts';

const SUBTITLE_EXT_RE = /\.(ass|srt|ssa|sub|sup|vtt)$/i;
const SEASON_FOLDER_RE = /^(season\s*\d+|specials?|sp|ova|第\s*[0-9一二三四五六七八九十]+\s*[季部]|年番\s*\d+)$/i;
const KNOWN_SUBCAT_DIR_RE =
  /^(?:华语电影|欧美电影|外语电影|日韩电影|动画电影|其他电影|国产剧|欧美剧|日韩剧|海外剧|其他剧集|国产动画|日本动漫|欧美动画|其他动画|华语纪录片|海外纪录片|电影|剧集|电视剧|动漫|动画|纪录片|综艺)$/i;
const INTERNAL_STRM_META_FILES = new Set(['.cloudsub_strm_manifest.json', '.cloudsub_strm_anchor']);

export type LocalStrmRectifyExecPlan =
  | {
      op: 'local_move_dir';
      srcRelDir: string;
      dstRelDir: string;
    }
  | {
      op: 'local_merge_dir';
      srcRelDir: string;
      dstRelDir: string;
    }
  | {
      op: 'local_move_file';
      srcRelFile: string;
      dstRelFile: string;
    }
  | {
      op: 'local_move_files_batch';
      moves: Array<{ srcRelFile: string; dstRelFile: string }>;
    }
  | {
      op: 'local_rewrite_strm';
      relFiles: Array<{ relFile: string; pickCode: string; mediaFileName: string }>;
    }
  | {
      op: 'local_delete_files';
      relFiles: string[];
    }
  | {
      op: 'local_delete_dir';
      relDir: string;
    };

export interface LocalStrmAuditResult {
  ok: boolean;
  scannedRoots: LibraryRectifyTargetRoot[];
  scannedDirs: number;
  scannedShows: number;
  scannedVideos: number;
  items: LibraryRectifyItem[];
  plans: Record<string, LocalStrmRectifyExecPlan>;
  subCorrections: LibraryRectifySubCorrection[];
  msg: string;
}



function resolveContainedPath(rootResolved: string, relPath: string): string | null {
  const cleanRel = String(relPath || '').replace(/\\/g, '/').replace(/^\/+/, '');
  if (!cleanRel || cleanRel.includes('..')) return null;
  const full = path.resolve(rootResolved, cleanRel);
  if (!full.startsWith(rootResolved + path.sep)) return null;
  return full;
}

function safeMoveLocalFile(srcAbs: string, dstAbs: string): void {
  const parent = path.dirname(dstAbs);
  if (!fs.existsSync(parent)) fs.mkdirSync(parent, { recursive: true });
  if (fs.existsSync(dstAbs) && path.resolve(srcAbs) !== path.resolve(dstAbs)) {
    try {
      fs.unlinkSync(dstAbs);
    } catch {
      // Safe to ignore: destination may vanish concurrently; if it truly blocks replacement, renameSync below will throw.
    }
  }
  try {
    fs.renameSync(srcAbs, dstAbs);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'EXDEV') {
      fs.copyFileSync(srcAbs, dstAbs);
      fs.unlinkSync(srcAbs);
    } else {
      throw err;
    }
  }
}

function pruneEmptyLocalAncestors(startDir: string, rootResolved: string): void {
  let cur = path.resolve(startDir);
  while (cur.startsWith(rootResolved + path.sep) && cur !== rootResolved) {
    try {
      const ents = fs.readdirSync(cur);
      if (ents.length === 0) {
        fs.rmdirSync(cur);
        cur = path.dirname(cur);
      } else {
        break;
      }
    } catch {
      break;
    }
  }
}

function inspectStrmContentHealth(params: {
  content: string;
  strmBaseUrl: string;
  strmSecret: string;
}): {
  status: 'ok' | 'unparseable' | 'stale_sig_or_base';
  pickCode?: string;
  reason?: string;
} {
  const trimmed = String(params.content || '').trim();
  if (!trimmed) {
    return { status: 'unparseable', reason: 'STRM 文件内容为空，无法播放' };
  }
  const firstLine = trimmed.split(/\r?\n/)[0]?.trim() || '';
  const pickCode = extractPickCodeFromStrmContent(firstLine);
  if (!pickCode || !isValidPickCode(pickCode)) {
    return { status: 'unparseable', reason: 'STRM 内容缺少有效的 115 pickcode (pc=) 参数' };
  }

  // Only validate CloudSub proxy URLs (leave custom third-party/external STRM URLs untouched if they have pc)
  if (!/\/api\/strm\/play/i.test(firstLine)) {
    return { status: 'ok', pickCode };
  }

  try {
    const parsed = new URL(firstLine);
    const sig = parsed.searchParams.get('sign') || parsed.searchParams.get('sig') || '';
    const sigValid = Boolean(sig) && verifyPickCodeSig(pickCode, sig, params.strmSecret);
    const expectedBase = (params.strmBaseUrl || '').trim().replace(/\/+$/, '');
    const actualOrigin = `${parsed.protocol}//${parsed.host}`;
    let baseMismatch = false;
    if (expectedBase) {
      try {
        const expUrl = new URL(expectedBase);
        const expOrigin = `${expUrl.protocol}//${expUrl.host}`;
        const expPathPrefix = expUrl.pathname.replace(/\/+$/, '');
        if (actualOrigin.toLowerCase() !== expOrigin.toLowerCase()) {
          baseMismatch = true;
        } else if (expPathPrefix && !parsed.pathname.startsWith(`${expPathPrefix}/api/strm/play`)) {
          baseMismatch = true;
        }
      } catch {
        // Safe to ignore: invalid configured strmBaseUrl skips base-origin comparison while still validating the HMAC signature.
      }
    }

    if (!sigValid && baseMismatch) {
      return {
        status: 'stale_sig_or_base',
        pickCode,
        reason: 'STRM 播放基址已过期且 HMAC 签名失效（可一键无损重写）',
      };
    }
    if (!sigValid) {
      return {
        status: 'stale_sig_or_base',
        pickCode,
        reason: 'STRM 的 HMAC 播放签名与当前密钥不匹配（可一键无损重签）',
      };
    }
    if (baseMismatch) {
      return {
        status: 'stale_sig_or_base',
        pickCode,
        reason: `STRM 基址（${actualOrigin}）与当前配置的访问地址（${expectedBase}）不一致`,
      };
    }
    return { status: 'ok', pickCode };
  } catch {
    return {
      status: 'stale_sig_or_base',
      pickCode,
      reason: 'STRM 链接格式异常但包含有效 pickcode（可一键重建标准链接）',
    };
  }
}

/**
 * Read-only Local STRM Library Audit (本地 STRM 媒体库扫描矫正与核验):
 * Runs purely against `strmRoot` on local disk (zero 115 API calls!) to catch:
 * 1) Misclassified / legacy wrong-region local STRM show folders (e.g. 电影/华语电影/蜘蛛侠)
 * 2) Duplicate `(1)` / `（1）` local directories
 * 3) Mixed wrong-format / wrong-year / unrelated `.strm` files inside a show folder
 * 4) Duplicate lower-quality `.strm` files for the same episode
 * 5) Broken / empty / stale-signature / outdated-base-URL `.strm` files
 * 6) Empty directories & pure scraped-junk folders (`.nfo`/`.jpg`/`extrafanart` with no `.strm`)
 */
export async function scanLocalStrmAuditReal(params: {
  strmRoot: string;
  strmBaseUrl: string;
  strmSecret: string;
  skipTopDirs?: string[];
  onlyShowRelDirs?: string[];
  subs: Subscription[];
  categoryDirs: CategoryDirConfig;
  tmdbBase?: string;
  tmdbApiKey?: string;
  customReplaceRules?: Array<[string, string]>;
  upgradeDeleteOld?: boolean;
  shouldCancel?: () => boolean;
  onProgress?: (p: {
    stage: string;
    currentPath: string;
    scannedDirs: number;
    scannedShows: number;
    scannedVideos: number;
    foundIssues: number;
    event?: string;
  }) => void;
}): Promise<LocalStrmAuditResult> {
  const rootResolved = path.resolve(params.strmRoot || path.resolve(process.cwd(), 'data', 'strm'));
  const scannedRoots: LibraryRectifyTargetRoot[] = [{ cid: 'local_strm', path: rootResolved }];

  if (!fs.existsSync(rootResolved)) {
    return {
      ok: false,
      scannedRoots,
      scannedDirs: 0,
      scannedShows: 0,
      scannedVideos: 0,
      items: [],
      plans: {},
      subCorrections: [],
      msg: `本地 STRM 目录不存在：${rootResolved}`,
    };
  }

  const skipTopSet = new Set(
    (params.skipTopDirs && params.skipTopDirs.length > 0 ? params.skipTopDirs : ['_temp']).map((s) =>
      sanitizeFsSegment(s).toLowerCase()
    )
  );
  const manifest = loadStrmManifest(rootResolved);

  const items: LibraryRectifyItem[] = [];
  const plans: Record<string, LocalStrmRectifyExecPlan> = {};
  const subCorrectionMap = new Map<number, LibraryRectifySubCorrection>();

  let issueSeq = 0;
  let scannedDirs = 0;
  let scannedShows = 0;
  let scannedVideos = 0;
  let cancelled = false;
  const MAX_DIRS = 5000;

  const isCancelled = () => {
    if (params.shouldCancel?.()) {
      cancelled = true;
      return true;
    }
    return false;
  };

  const emitProgress = (stage: string, currentPath: string, event?: string) => {
    params.onProgress?.({
      stage,
      currentPath,
      scannedDirs,
      scannedShows,
      scannedVideos,
      foundIssues: items.length,
      event,
    });
  };

  const addIssue = (item: Omit<LibraryRectifyItem, 'id'>, plan: LocalStrmRectifyExecPlan) => {
    const id = `lrec_${++issueSeq}`;
    items.push({ id, ...item });
    plans[id] = plan;
    emitProgress('正在核验本地 STRM…', item.currentPath, `检出【${item.actionLabel}】${item.title}`);
  };

  const { resolveShowMeta } = createRectifyShowResolver({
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
    searchSourceLabel: 'TMDB 搜索命中',
  });

  const inspectShowDir = async (relSegs: string[], absDir: string, entries: fs.Dirent[]) => {
    if (isCancelled()) return;
    scannedShows += 1;
    const showName = relSegs[relSegs.length - 1] || '';
    const currentRelDir = relSegs.join('/');

    const subDirs = entries.filter((e) => e.isDirectory());
    const directStrms = entries.filter((e) => e.isFile() && e.name.toLowerCase().endsWith('.strm'));
    const seasonDirs = subDirs.filter((d) => SEASON_FOLDER_RE.test(d.name.trim()));
    const hasEpisodicContent =
      seasonDirs.length > 0 ||
      directStrms.some((f) => /\bS\d{1,2}E\d{1,3}\b|第\s*\d+\s*[集话話]|\bEP?\d{1,3}\b/i.test(f.name));

    const batches: Array<{
      folderRel: string;
      folderAbs: string;
      folderName: string;
      isSeasonSubdir: boolean;
      strms: string[];
    }> = [];

    if (directStrms.length > 0) {
      batches.push({
        folderRel: currentRelDir,
        folderAbs: absDir,
        folderName: showName,
        isSeasonSubdir: false,
        strms: directStrms.map((f) => f.name),
      });
    }

    for (const sd of seasonDirs) {
      if (isCancelled() || scannedDirs >= MAX_DIRS) break;
      const sdAbs = path.join(absDir, sd.name);
      const sdRel = `${currentRelDir}/${sd.name}`;
      scannedDirs += 1;
      let sdEnts: fs.Dirent[];
      try {
        sdEnts = fs.readdirSync(sdAbs, { withFileTypes: true });
      } catch {
        continue;
      }
      const sdStrms = sdEnts.filter((e) => e.isFile() && e.name.toLowerCase().endsWith('.strm'));
      const sdSubs = sdEnts.filter((e) => e.isFile() && SUBTITLE_EXT_RE.test(e.name));
      const sdOther = sdEnts.filter(
        (e) =>
          !e.isDirectory() &&
          !e.name.toLowerCase().endsWith('.strm') &&
          !SUBTITLE_EXT_RE.test(e.name) &&
          !INTERNAL_STRM_META_FILES.has(e.name)
      );
      const sdChildDirs = sdEnts.filter((e) => e.isDirectory());
      if (sdStrms.length === 0 && sdSubs.length === 0 && sdChildDirs.length === 0 && sdOther.length === 0) {
        addIssue(
          {
            kind: 'empty_or_junk',
            severity: 'low',
            title: `${showName}/${sd.name}`,
            currentPath: `/${sdRel}`,
            targetPath: '删除本地空季目录',
            actionLabel: '清理空目录',
            reason: '本地 STRM 季目录为空，不含任何 .strm 或字幕文件',
            selectedByDefault: true,
          },
          { op: 'local_delete_dir', relDir: sdRel }
        );
        continue;
      }
      if (
        sdStrms.length === 0 &&
        sdSubs.length === 0 &&
        sdChildDirs.every((d) => isScrapedJunkDir(d.name)) &&
        sdOther.every((f) => isScrapedJunkFile(f.name))
      ) {
        addIssue(
          {
            kind: 'empty_or_junk',
            severity: 'low',
            title: `${showName}/${sd.name}`,
            currentPath: `/${sdRel}`,
            targetPath: '删除本地残留季目录',
            actionLabel: '清理刮削残留',
            reason: '季目录内无 .strm 文件，仅残留 .nfo/海报/文本等刮削垃圾文件',
            selectedByDefault: true,
          },
          { op: 'local_delete_dir', relDir: sdRel }
        );
        continue;
      }
      if (sdStrms.length > 0) {
        batches.push({
          folderRel: sdRel,
          folderAbs: sdAbs,
          folderName: sd.name,
          isSeasonSubdir: true,
          strms: sdStrms.map((f) => f.name),
        });
      }
    }

    const totalStrmCount = batches.reduce((s, b) => s + b.strms.length, 0);
    scannedVideos += totalStrmCount;

    // Check A: STRM health (broken/empty vs stale signature / outdated baseUrl)
    const staleRewrites: Array<{ relFile: string; pickCode: string; mediaFileName: string }> = [];
    let staleSampleReason = '';
    const brokenFiles: string[] = [];
    for (const batch of batches) {
      for (const strmName of batch.strms) {
        const absFile = path.join(batch.folderAbs, strmName);
        const relFile = `${batch.folderRel}/${strmName}`;
        let content = '';
        try {
          content = fs.readFileSync(absFile, 'utf8').slice(0, 4096);
        } catch {
          content = '';
        }
        const health = inspectStrmContentHealth({
          content,
          strmBaseUrl: params.strmBaseUrl,
          strmSecret: params.strmSecret,
        });
        if (health.status === 'unparseable') {
          brokenFiles.push(relFile);
        } else if (health.status === 'stale_sig_or_base' && health.pickCode) {
          const mf = manifest[relFile];
          const mediaFileName = mf?.fileName || strmName.replace(/\.strm$/i, '.mkv');
          staleRewrites.push({ relFile, pickCode: health.pickCode, mediaFileName });
          if (!staleSampleReason && health.reason) staleSampleReason = health.reason;
        }
      }
    }

    if (staleRewrites.length > 0) {
      addIssue(
        {
          kind: 'broken_strm',
          severity: 'medium',
          title: `${showName}（${staleRewrites.length} 个 STRM 需更新签名/基址）`,
          currentPath: `/${currentRelDir}`,
          targetPath: `无损重写为 ${params.strmBaseUrl || '当前配置地址'}`,
          actionLabel: '修复 STRM 签名/基址',
          reason: staleSampleReason || 'STRM 播放链接基址或 HMAC 签名已过期，一键重写后即可恢复播放',
          selectedByDefault: true,
          fileCount: staleRewrites.length,
        },
        { op: 'local_rewrite_strm', relFiles: staleRewrites }
      );
    }

    if (brokenFiles.length > 0) {
      addIssue(
        {
          kind: 'broken_strm',
          severity: 'high',
          title: `${showName}（${brokenFiles.length} 个损坏 STRM）`,
          currentPath: brokenFiles.length === 1 ? `/${brokenFiles[0]}` : `/${currentRelDir}`,
          targetPath: '清理本地无效 STRM 文件',
          actionLabel: '删除损坏 STRM',
          reason: `检测到 ${brokenFiles.length} 个内容为空或缺少有效 pickcode 的损坏 .strm 文件（如：${path.posix.basename(brokenFiles[0])}）`,
          selectedByDefault: true,
          fileCount: brokenFiles.length,
        },
        { op: 'local_delete_files', relFiles: brokenFiles }
      );
    }

    const meta = await resolveShowMeta(showName, hasEpisodicContent);
    if (!meta) return;

    const cls = classifyMediaCategory({
      mediaType: meta.mediaType,
      genres: meta.genres,
      region: meta.region,
      categoryOverride: meta.categoryOverride,
      title: meta.title,
      alias: meta.alias,
      overview: meta.overview,
      categoryDirs: params.categoryDirs,
    });

    const canonicalShowDir = sanitizeFsSegment(
      `${meta.title}${meta.year ? ` (${meta.year})` : ''}${meta.tmdbId > 0 ? ` {tmdb-${meta.tmdbId}}` : ''}`.trim()
    );
    const targetRelDir = [
      sanitizeFsSegment(cls.categoryFolder),
      sanitizeFsSegment(cls.subCategory),
      canonicalShowDir,
    ].join('/');

    const curCat = relSegs.length >= 3 ? relSegs[0] : '';
    const curSub = relSegs.length >= 3 ? relSegs[1] : '';
    const partitionMatch =
      relSegs.length === 3 &&
      curCat.toLowerCase() === sanitizeFsSegment(cls.categoryFolder).toLowerCase() &&
      curSub.toLowerCase() === sanitizeFsSegment(cls.subCategory).toLowerCase();
    const nameMatch = showName.trim().toLowerCase() === canonicalShowDir.toLowerCase();

    if (!partitionMatch) {
      const fromLabel = relSegs.length >= 3 ? `${curCat}/${curSub}` : '根目录/非标准层级';
      addIssue(
        {
          kind: 'misclassified_dir',
          severity: 'high',
          title: `${meta.title}${meta.year ? ` (${meta.year})` : ''}`,
          currentPath: `/${currentRelDir}`,
          targetPath: `/${targetRelDir}`,
          actionLabel: '迁移本地 STRM 分区',
          reason: `本地 STRM 目录位于「${fromLabel}」，依据 ${meta.source} 应归入「${cls.categoryFolder}/${cls.subCategory}」（含遗留错分区目录修复）`,
          selectedByDefault: true,
          fileCount: totalStrmCount,
          canManualPick: true,
        },
        { op: 'local_move_dir', srcRelDir: currentRelDir, dstRelDir: targetRelDir }
      );
    } else if (!nameMatch) {
      addIssue(
        {
          kind: 'misclassified_dir',
          severity: 'low',
          title: `${meta.title}${meta.year ? ` (${meta.year})` : ''}`,
          currentPath: `/${currentRelDir}`,
          targetPath: `/${targetRelDir}`,
          actionLabel: '规范化本地目录名',
          reason: `本地 STRM 目录名「${showName}」与标准命名「${canonicalShowDir}」不一致（${meta.source}）`,
          selectedByDefault: false,
          fileCount: totalStrmCount,
          canManualPick: true,
        },
        { op: 'local_move_dir', srcRelDir: currentRelDir, dstRelDir: targetRelDir }
      );
    }

    // Check B: Mixed wrong-format / wrong-year / unrelated .strm files + movie-in-season + duplicate episodes
    const subRef: ShareOwnershipSubRef = {
      id: 0,
      title: meta.title,
      alias: meta.alias,
      year: meta.year,
      status: 'active',
      mediaType: meta.mediaType,
      category: cls.category,
      subCategory: cls.subCategory,
    };

    const showExistingSeasonEps =
      meta.mediaType === 'tv'
        ? collectShowExistingSeasonEps(
            batches.flatMap((b) => {
              const sn = b.isSeasonSubdir ? parseSeasonFolderNumber(b.folderName) : null;
              return b.strms.map((fileName) => ({ fileName, folderSeasonNum: sn }));
            })
          )
        : undefined;

    for (const batch of batches) {
      const flaggedNames = new Set<string>();
      for (const strmName of batch.strms) {
        const relFile = `${batch.folderRel}/${strmName}`;
        if (brokenFiles.includes(relFile)) {
          flaggedNames.add(strmName);
          continue;
        }
        const pseudoVideoName = strmName.replace(/\.strm$/i, '.mkv');
        let wrongReason = '';
        if (hasShareEntryFormatOrYearConflict(pseudoVideoName, subRef)) {
          wrongReason = `文件名包含与当前「${cls.category}/${cls.subCategory}」(${meta.year || '—'}) 冲突的年份或形态标识（疑似真人剧/动漫混包或短剧）`;
        } else if (
          meta.mediaType === 'movie' &&
          /S0?[1-9]\s*E\d{1,3}/i.test(strmName) &&
          batch.strms.filter((x) => /S0?[1-9]\s*E\d{1,3}/i.test(x)).length >= 2
        ) {
          wrongReason = `当前目录为电影「${meta.title}」，但该 STRM 为多集剧集分集文件`;
        } else {
          const stem = strmName.replace(/\.strm$/i, '');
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
              wrongReason = `STRM 片名「${cleanedPrefix}」与所在目录「${meta.title}」相似度过低（${Math.round(sim * 100)}%），疑似错入库`;
            }
          }
        }

        if (wrongReason) {
          flaggedNames.add(strmName);
          // Try routing to another matching subscription on local disk
          let matchedOther: Subscription | null = null;
          let matchedOtherEv: ReturnType<typeof evaluateMatchAndNaming> | null = null;
          for (const otherSub of params.subs) {
            if (otherSub.tmdb_id === meta.tmdbId && otherSub.media_type === meta.mediaType) continue;
            const ev = evaluateMatchAndNaming({
              subTitle: otherSub.official || otherSub.title,
              alias: otherSub.alias,
              subYear: otherSub.year,
              tmdbId: otherSub.tmdb_id,
              mediaType: otherSub.media_type,
              genres: otherSub.genres,
              region: otherSub.region,
              categoryOverride: otherSub.category_override,
              overview: otherSub.overview,
              categoryDirs: params.categoryDirs,
              note: pseudoVideoName,
              fileNameOnly: pseudoVideoName,
              seasonMap: otherSub.season_map,
              ext: 'mkv',
              customReplaceRules: params.customReplaceRules,
            });
            if (ev.verdict !== 'rejected' && ev.score >= 0.72 && (!matchedOtherEv || ev.score > matchedOtherEv.score)) {
              matchedOther = otherSub;
              matchedOtherEv = ev;
            }
          }

          if (matchedOther && matchedOtherEv) {
            const oCls = classifyMediaCategory({
              mediaType: matchedOther.media_type,
              genres: matchedOther.genres,
              region: matchedOther.region,
              categoryDirs: params.categoryDirs,
              categoryOverride: matchedOther.category_override,
              title: matchedOther.official || matchedOther.title,
              alias: matchedOther.alias,
              overview: matchedOther.overview,
            });
            const oTitle = matchedOther.official || matchedOther.title;
            const oShowDir = `${oTitle}${matchedOther.year ? ` (${matchedOther.year})` : ''}${matchedOther.tmdb_id > 0 ? ` {tmdb-${matchedOther.tmdb_id}}` : ''}`;
            const targetSegs =
              matchedOther.media_type === 'tv' && matchedOtherEv.season_dir
                ? [oCls.categoryFolder, oCls.subCategory, oShowDir, matchedOtherEv.season_dir]
                : [oCls.categoryFolder, oCls.subCategory, oShowDir];
            const dstStrmAbs = resolveSafeStrmPath(
              rootResolved,
              targetSegs,
              matchedOtherEv.formatted_file
            );
            const dstRelFile = path.relative(rootResolved, dstStrmAbs).split(path.sep).join('/');
            addIssue(
              {
                kind: 'mixed_wrong_video',
                severity: 'high',
                title: strmName,
                currentPath: `/${relFile}`,
                targetPath: `/${dstRelFile}`,
                actionLabel: '迁移错剧 STRM',
                reason: `${wrongReason}；已匹配订阅《${oTitle}》`,
                selectedByDefault: true,
                fileCount: 1,
                canManualPick: true,
              },
              { op: 'local_move_file', srcRelFile: relFile, dstRelFile }
            );
          } else {
            addIssue(
              {
                kind: 'mixed_wrong_video',
                severity: 'high',
                title: strmName,
                currentPath: `/${relFile}`,
                targetPath: '删除本地错剧 STRM',
                actionLabel: '清理疑似错剧 STRM',
                reason: `${wrongReason}（本地核验检出，请人工确认后勾选清理）`,
                selectedByDefault: false,
                fileCount: 1,
                canManualPick: true,
              },
              { op: 'local_delete_files', relFiles: [relFile] }
            );
          }
          continue;
        }

        // Movie trapped inside Season XX or carrying bogus - S00E01
        if (meta.mediaType === 'movie') {
          const hasBogusSeasonEp = /\s*-\s*S0*\d{1,2}E\d{1,3}\b/i.test(strmName);
          if (batch.isSeasonSubdir || hasBogusSeasonEp) {
            flaggedNames.add(strmName);
            const cleanPseudo = pseudoVideoName.replace(/\s*-\s*S0*\d{1,2}E\d{1,3}\b/gi, '');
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
              note: cleanPseudo,
              fileNameOnly: cleanPseudo,
              ext: 'mkv',
              customReplaceRules: params.customReplaceRules,
            });
            const dstStrmAbs = resolveSafeStrmPath(
              rootResolved,
              [cls.categoryFolder, cls.subCategory, canonicalShowDir],
              ev.formatted_file
            );
            const dstRelFile = path.relative(rootResolved, dstStrmAbs).split(path.sep).join('/');
            if (dstRelFile.toLowerCase() !== relFile.toLowerCase()) {
              addIssue(
                {
                  kind: 'misclassified_dir',
                  severity: 'high',
                  title: strmName,
                  currentPath: `/${relFile}`,
                  targetPath: `/${dstRelFile}`,
                  actionLabel: '修复电影 STRM 层级',
                  reason: batch.isSeasonSubdir
                    ? '电影 STRM 不应放在 Season 子目录下，迁移回电影根目录后可正常刮削'
                    : '电影 STRM 文件名携带了剧集季集后缀，修正命名后即可正常识别',
                  selectedByDefault: true,
                  fileCount: 1,
                },
                { op: 'local_move_file', srcRelFile: relFile, dstRelFile }
              );
            }
          }
        }
      }

      // Check B.2: Exact "(1)" / "（1）" / "副本" duplicate STRMs BEFORE bounds/season checks
      // so duplicate copies are deleted instead of moved/renamed alongside their original
      const unflaggedForDup = batch.strms.filter((n) => !flaggedNames.has(n));
      if (unflaggedForDup.length >= 2) {
        const stemGroups = new Map<string, string[]>();
        for (const fn of unflaggedForDup) {
          const dup = stripFileDuplicateSuffix(fn);
          if (!dup.canonicalStem) continue;
          const arr = stemGroups.get(dup.canonicalStem) || [];
          arr.push(fn);
          stemGroups.set(dup.canonicalStem, arr);
        }
        for (const files of stemGroups.values()) {
          if (files.length < 2) continue;
          const ranked = files
            .map((fn) => ({ fn, dup: stripFileDuplicateSuffix(fn) }))
            .sort((a, b) => {
              if (a.dup.isDup !== b.dup.isDup) return a.dup.isDup ? 1 : -1;
              if (a.dup.dupIndex !== b.dup.dupIndex) return a.dup.dupIndex - b.dup.dupIndex;
              return a.fn.length - b.fn.length || a.fn.localeCompare(b.fn);
            });
          const keeper = ranked[0];
          for (const loser of ranked.slice(1)) {
            if (!loser.dup.isDup && !keeper.dup.isDup) continue;
            flaggedNames.add(loser.fn);
            const relFile = `${batch.folderRel}/${loser.fn}`;
            const epKey =
              meta.mediaType === 'movie'
                ? '电影'
                : extractEpisodeKeyFromMediaName(keeper.fn, batch.folderName)?.key || keeper.dup.canonicalStem;
            addIssue(
              {
                kind: 'duplicate_episode',
                severity: 'high',
                title: `${meta.title} ${epKey} 重复副本`,
                currentPath: `/${relFile}`,
                targetPath: `保留：${keeper.fn}`,
                actionLabel: '清理重复 (n) STRM',
                reason: `同一目录下存在同名 (n)/（n）重复 STRM，保留原文件「${keeper.fn}」（建议同时运行 115 库矫正清理云端副本）`,
                selectedByDefault: true,
                fileCount: 1,
              },
              { op: 'local_delete_files', relFiles: [relFile] }
            );
          }
        }
      }

      // Check B.4: TV episode-bounds / foreign out-of-range / preview-in-season detection BEFORE season_misaligned
      if (meta.mediaType === 'tv') {
        const currentSeasonNum = batch.isSeasonSubdir ? parseSeasonFolderNumber(batch.folderName) : null;
        const foreignEntries: Array<{ strmName: string; relFile: string; ev: TvEpisodeBoundsEval }> = [];
        const overflowEntries: Array<{ strmName: string; relFile: string; ev: TvEpisodeBoundsEval }> = [];
        const previewEntries: Array<{ strmName: string; relFile: string; ev: TvEpisodeBoundsEval }> = [];

        for (const strmName of batch.strms) {
          if (flaggedNames.has(strmName)) continue;
          const bEv = evaluateTvFileEpisodeBounds({
            meta,
            fileName: strmName,
            isSeasonSubdir: batch.isSeasonSubdir,
            currentSeasonNum,
            existingSeasonEps: showExistingSeasonEps,
          });
          if (!bEv) continue;

          flaggedNames.add(strmName);
          const relFile = `${batch.folderRel}/${strmName}`;
          if (bEv.anomaly === 'foreign_episode') {
            foreignEntries.push({ strmName, relFile, ev: bEv });
          } else if (bEv.anomaly === 'preview_in_season') {
            previewEntries.push({ strmName, relFile, ev: bEv });
          } else {
            overflowEntries.push({ strmName, relFile, ev: bEv });
          }
        }

        const emitLocalBoundsGroup = (
          entries: Array<{ strmName: string; relFile: string; ev: TvEpisodeBoundsEval }>,
          isForeign: boolean
        ) => {
          if (entries.length === 0) return;
          if (entries.length <= 3) {
            for (const entry of entries) {
              addIssue(
                {
                  kind: 'mixed_wrong_video',
                  severity: entry.ev.severity,
                  title: entry.strmName,
                  currentPath: `/${entry.relFile}`,
                  targetPath: '删除本地超集异常 STRM',
                  actionLabel: isForeign ? '清理超集错剧 STRM' : '清理超集异常 STRM',
                  reason: entry.ev.reason,
                  selectedByDefault: entry.ev.selectedByDefault,
                  fileCount: 1,
                  canManualPick: true,
                },
                { op: 'local_delete_files', relFiles: [entry.relFile] }
              );
            }
          } else {
            const eps = entries.map((e) => e.ev.parsedEpisode).filter((n) => n > 0);
            const minEp = eps.length > 0 ? Math.min(...eps) : 0;
            const maxEp = eps.length > 0 ? Math.max(...eps) : 0;
            const epSpan = minEp > 0 ? `E${minEp}${maxEp > minEp ? `~E${maxEp}` : ''}` : `${entries.length} 个文件`;
            const samples = entries
              .slice(0, 3)
              .map((e) => e.strmName)
              .join('、');
            const firstEv = entries[0].ev;
            addIssue(
              {
                kind: 'mixed_wrong_video',
                severity: firstEv.severity,
                title: isForeign
                  ? `${meta.title} · 超集疑似错剧 STRM（${entries.length} 个，${epSpan}）`
                  : `${meta.title} · 超集数异常 STRM（${entries.length} 个，${epSpan}）`,
                currentPath: `/${batch.folderRel}（含 ${samples} 等 ${entries.length} 个）`,
                targetPath: `批量删除 ${entries.length} 个本地超集 STRM`,
                actionLabel: isForeign ? '批量清理超集错剧 STRM' : '批量清理超集异常 STRM',
                reason: `${firstEv.reason}（同目录共检出 ${entries.length} 个同类越界文件：${epSpan}）`,
                selectedByDefault: firstEv.selectedByDefault,
                fileCount: entries.length,
                canManualPick: false,
              },
              { op: 'local_delete_files', relFiles: entries.map((e) => e.relFile) }
            );
          }
        };

        emitLocalBoundsGroup(foreignEntries, true);
        emitLocalBoundsGroup(overflowEntries, false);

        for (const entry of previewEntries) {
          const dstStrmAbs = resolveSafeStrmPath(
            rootResolved,
            [cls.categoryFolder, cls.subCategory, canonicalShowDir, 'Season 00'],
            entry.strmName.replace(/\.strm$/i, '.mkv')
          );
          const dstRelFile = path.relative(rootResolved, dstStrmAbs).split(path.sep).join('/');
          addIssue(
            {
              kind: 'season_misaligned',
              severity: 'medium',
              title: `${meta.title} · 非正片前瞻/预告 → Season 00`,
              currentPath: `/${entry.relFile}`,
              targetPath: `/${dstRelFile}`,
              actionLabel: '移入 Season 00',
              reason: entry.ev.reason,
              selectedByDefault: false,
              fileCount: 1,
              canManualPick: false,
            },
            { op: 'local_move_file', srcRelFile: entry.relFile, dstRelFile }
          );
        }
      }

      // Check B.6: TV season misalignment & TMDB absolute-episode-to-season mapping (via shared rectifyCore)
      if (meta.mediaType === 'tv') {
        const currentSeasonNum = batch.isSeasonSubdir ? parseSeasonFolderNumber(batch.folderName) : null;
        const seasonMoveGroups = new Map<
          string,
          {
            targetSeasonDir: string;
            moves: Array<{ srcRelFile: string; dstRelFile: string }>;
            absSamples: string[];
            absMappedCount: number;
            looseRootCount: number;
          }
        >();

        for (const strmName of batch.strms) {
          if (flaggedNames.has(strmName)) continue;
          const relFile = `${batch.folderRel}/${strmName}`;
          const pseudoVideoName = strmName.replace(/\.strm$/i, '.mkv');
          const ev = evaluateTvFileSeasonMisalignment({
            meta,
            fileName: pseudoVideoName,
            ext: 'mkv',
            isSeasonSubdir: batch.isSeasonSubdir,
            currentFolderName: batch.folderName,
            currentSeasonNum,
            categoryDirs: params.categoryDirs,
            customReplaceRules: params.customReplaceRules,
          });
          if (!ev || !ev.misaligned) continue;

          const targetSeasonDir = ev.seasonDir;
          const dstStrmAbs = resolveSafeStrmPath(
            rootResolved,
            [cls.categoryFolder, cls.subCategory, canonicalShowDir, targetSeasonDir],
            ev.formattedFile
          );
          const dstRelFile = path.relative(rootResolved, dstStrmAbs).split(path.sep).join('/');
          if (dstRelFile.toLowerCase() === relFile.toLowerCase()) continue;

          flaggedNames.add(strmName);
          let grp = seasonMoveGroups.get(targetSeasonDir);
          if (!grp) {
            grp = {
              targetSeasonDir,
              moves: [],
              absSamples: [],
              absMappedCount: 0,
              looseRootCount: 0,
            };
            seasonMoveGroups.set(targetSeasonDir, grp);
          }
          grp.moves.push({ srcRelFile: relFile, dstRelFile });
          if (ev.mappedFromAbs) {
            grp.absMappedCount += 1;
            if (ev.absSample && grp.absSamples.length < 3) grp.absSamples.push(ev.absSample);
          }
          if (ev.looseInShowRoot) grp.looseRootCount += 1;
        }

        for (const grp of seasonMoveGroups.values()) {
          const srcLabel = batch.isSeasonSubdir ? batch.folderName : '剧集根目录';
          const single = grp.moves.length === 1 ? grp.moves[0] : null;

          addIssue(
            {
              kind: 'season_misaligned',
              severity: 'high',
              title: `${meta.title} · ${srcLabel} → ${grp.targetSeasonDir}${grp.moves.length > 1 ? `（${grp.moves.length} 集）` : ''}`,
              currentPath: single ? `/${single.srcRelFile}` : `/${batch.folderRel}（共 ${grp.moves.length} 集错位）`,
              targetPath: single ? `/${single.dstRelFile}` : `/${targetRelDir}/${grp.targetSeasonDir}`,
              actionLabel: grp.absMappedCount > 0 ? '绝对集数季矫正' : '修正季目录归属',
              reason: formatSeasonMisalignmentReason({
                scope: 'local_strm',
                totalCount: grp.moves.length,
                absMappedCount: grp.absMappedCount,
                absSamples: grp.absSamples,
                looseRootCount: grp.looseRootCount,
                srcFolderLabel: srcLabel,
                targetSeasonDir: grp.targetSeasonDir,
                metaSource: meta.source,
              }),
              selectedByDefault: true,
              fileCount: grp.moves.length,
              canManualPick: false,
            },
            { op: 'local_move_files_batch', moves: grp.moves }
          );
        }
      }

      // Check C: Duplicate exact "(n)" and lower-quality .strm files in the same local folder
      const remaining = batch.strms.filter((n) => !flaggedNames.has(n));
      if (remaining.length >= 2) {
        const epGroups = new Map<string, string[]>();
        for (const fn of remaining) {
          const epKey =
            meta.mediaType === 'movie'
              ? '__MOVIE__'
              : extractEpisodeKeyFromMediaName(fn, batch.folderName)?.key ||
                stripFileDuplicateSuffix(fn).canonicalStem;
          if (!epKey) continue;
          const arr = epGroups.get(epKey) || [];
          arr.push(fn);
          epGroups.set(epKey, arr);
        }
        for (const [epKey, files] of epGroups.entries()) {
          if (files.length < 2) continue;
          const ranked = files
            .map((fn) => ({
              fn,
              score: computeSimpleQualityRank(fn),
              dup: stripFileDuplicateSuffix(fn),
            }))
            .sort((a, b) => {
              if (b.score !== a.score) return b.score - a.score;
              if (a.dup.isDup !== b.dup.isDup) return a.dup.isDup ? 1 : -1;
              if (a.dup.dupIndex !== b.dup.dupIndex) return a.dup.dupIndex - b.dup.dupIndex;
              if (a.fn.length !== b.fn.length) return a.fn.length - b.fn.length;
              return a.fn.localeCompare(b.fn);
            });
          const winner = ranked[0];
          const kept = [winner];
          for (const loser of ranked.slice(1)) {
            const relFile = `${batch.folderRel}/${loser.fn}`;
            const exactStemKeeper = kept.find((k) => k.dup.canonicalStem === loser.dup.canonicalStem);
            const isExactDup = Boolean(exactStemKeeper) || (loser.dup.isDup && loser.score <= winner.score);
            if (!isExactDup && loser.score >= winner.score) {
              kept.push(loser);
              continue;
            }
            flaggedNames.add(loser.fn);
            const displayEp = epKey === '__MOVIE__' ? '电影' : epKey;
            const keepTarget = exactStemKeeper ? exactStemKeeper.fn : winner.fn;
            addIssue(
              {
                kind: 'duplicate_episode',
                severity: isExactDup ? 'high' : 'medium',
                title: isExactDup
                  ? `${meta.title} ${displayEp} 重复副本`
                  : `${meta.title} ${displayEp} 冗余版本`,
                currentPath: `/${relFile}`,
                targetPath: `保留：${keepTarget}`,
                actionLabel: isExactDup ? '清理重复 (n) STRM' : '清理本地同集低版 STRM',
                reason: isExactDup
                  ? `同一目录下存在同名 (n)/（n）重复 STRM，保留原文件「${keepTarget}」（建议同时运行 115 库矫正清理云端副本）`
                  : `同一目录下存在多个 ${displayEp} 的 .strm 文件，保留画质/规格更优版本「${keepTarget}」`,
                selectedByDefault: isExactDup ? true : Boolean(params.upgradeDeleteOld),
                fileCount: 1,
              },
              { op: 'local_delete_files', relFiles: [relFile] }
            );
          }
        }
      }

      // Check C.5: Orphan solo "(1)" / "（1）" STRM cleanup (when no clean original exists in the same folder)
      const activeLocalNamesLower = new Set(
        batch.strms.filter((n) => !flaggedNames.has(n)).map((n) => n.toLowerCase())
      );
      for (const strmName of batch.strms) {
        if (flaggedNames.has(strmName)) continue;
        const dupInfo = stripFileDuplicateSuffix(strmName);
        if (!dupInfo.isDup || !dupInfo.cleanFileName || dupInfo.cleanFileName === strmName) continue;
        if (activeLocalNamesLower.has(dupInfo.cleanFileName.toLowerCase())) continue;
        activeLocalNamesLower.add(dupInfo.cleanFileName.toLowerCase());
        flaggedNames.add(strmName);
        const srcRelFile = `${batch.folderRel}/${strmName}`;
        const dstRelFile = `${batch.folderRel}/${dupInfo.cleanFileName}`;
        addIssue(
          {
            kind: 'duplicate_episode',
            severity: 'low',
            title: `${meta.title} · 去除多余 (${dupInfo.dupIndex}) 后缀`,
            currentPath: `/${srcRelFile}`,
            targetPath: `/${dstRelFile}`,
            actionLabel: '规范去除 (n) 后缀',
            reason: `该 STRM 是目录内唯一版本但残留重名后缀「(${dupInfo.dupIndex})」，原地改名为规范文件名`,
            selectedByDefault: true,
            fileCount: 1,
          },
          { op: 'local_move_file', srcRelFile, dstRelFile }
        );
      }
    }
  };

  const scanDir = async (absDir: string, relSegs: string[], depth: number) => {
    if (isCancelled() || scannedDirs >= MAX_DIRS || depth > 5) return;
    scannedDirs += 1;
    const relPathStr = relSegs.length > 0 ? `/${relSegs.join('/')}` : '/';
    emitProgress('正在扫描本地 STRM 目录…', relPathStr);

    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(absDir, { withFileTypes: true });
    } catch {
      return;
    }

    const dirs = entries.filter((e) => {
      if (!e.isDirectory()) return false;
      if (depth === 0 && skipTopSet.has(e.name.toLowerCase())) return false;
      return true;
    });
    const strms = entries.filter((e) => e.isFile() && e.name.toLowerCase().endsWith('.strm'));
    const subsFiles = entries.filter((e) => e.isFile() && SUBTITLE_EXT_RE.test(e.name));
    const otherFiles = entries.filter(
      (e) =>
        e.isFile() &&
        !e.name.toLowerCase().endsWith('.strm') &&
        !SUBTITLE_EXT_RE.test(e.name) &&
        !INTERNAL_STRM_META_FILES.has(e.name)
    );

    if (depth > 0 && dirs.length === 0 && strms.length === 0 && subsFiles.length === 0 && otherFiles.length === 0) {
      addIssue(
        {
          kind: 'empty_or_junk',
          severity: 'low',
          title: relSegs[relSegs.length - 1] || '空目录',
          currentPath: relPathStr,
          targetPath: '删除本地空目录',
          actionLabel: '清理空目录',
          reason: '本地 STRM 空文件夹，不含任何文件或子目录',
          selectedByDefault: true,
        },
        { op: 'local_delete_dir', relDir: relSegs.join('/') }
      );
      return;
    }

    if (
      depth > 0 &&
      strms.length === 0 &&
      subsFiles.length === 0 &&
      (dirs.length > 0 || otherFiles.length > 0) &&
      dirs.every((d) => isScrapedJunkDir(d.name)) &&
      otherFiles.every((f) => isScrapedJunkFile(f.name))
    ) {
      addIssue(
        {
          kind: 'empty_or_junk',
          severity: 'low',
          title: relSegs[relSegs.length - 1] || '残留目录',
          currentPath: relPathStr,
          targetPath: '删除本地刮削残留目录',
          actionLabel: '清理刮削残留',
          reason: '本地目录内不含任何 .strm 或字幕，仅残留 .nfo/图片/extrafanart 等刮削垃圾',
          selectedByDefault: true,
        },
        { op: 'local_delete_dir', relDir: relSegs.join('/') }
      );
      return;
    }

    const curName = relSegs[relSegs.length - 1] || '';
    const isKnownCategoryRoot =
      depth === 0 ||
      [
        params.categoryDirs.movie,
        params.categoryDirs.tv,
        params.categoryDirs.anime,
        params.categoryDirs.documentary,
      ]
        .filter(Boolean)
        .some((c) => c.toLowerCase() === curName.toLowerCase());
    const isKnownSubCatDir = depth <= 2 && KNOWN_SUBCAT_DIR_RE.test(curName);
    const hasTmdbTag = /[\[{]tmdb(?:id)?[-=]\d+[\]}]/i.test(curName);
    const hasSeasonSubdirs = dirs.some((d) => SEASON_FOLDER_RE.test(d.name.trim()));

    const isShowFolder =
      depth > 0 &&
      !isKnownCategoryRoot &&
      !isKnownSubCatDir &&
      (hasTmdbTag || hasSeasonSubdirs || (strms.length > 0 && dirs.length === 0));

    if (isShowFolder) {
      await inspectShowDir(relSegs, absDir, entries);
      return;
    }

    // Check duplicate (1) / （1） sibling directories at this container level
    const dupSkip = new Set<string>();
    for (const d of dirs) {
      const { base, isDup } = stripDuplicateSuffix(d.name);
      if (!isDup || !base) continue;
      const canonical = dirs.find((x) => x.name !== d.name && x.name.toLowerCase() === base.toLowerCase());
      dupSkip.add(d.name);
      const srcRelDir = [...relSegs, d.name].join('/');
      const dstRelDir = [...relSegs, canonical ? canonical.name : base].join('/');
      addIssue(
        {
          kind: 'duplicate_dir',
          severity: 'high',
          title: d.name,
          currentPath: `/${srcRelDir}`,
          targetPath: `/${dstRelDir}`,
          actionLabel: canonical ? '合并本地重复目录' : '去除 (1) 后缀',
          reason: canonical
            ? `本地存在重名副本目录「${d.name}」，将合并其 .strm 至「${canonical.name}」并清理副本`
            : `本地目录名携带重复序号后缀「${d.name}」，重命名为规范名称「${base}」`,
          selectedByDefault: true,
          canManualPick: true,
        },
        { op: 'local_merge_dir', srcRelDir, dstRelDir }
      );
    }

    for (const d of dirs) {
      if (isCancelled() || scannedDirs >= MAX_DIRS) break;
      if (dupSkip.has(d.name) || isScrapedJunkDir(d.name)) continue;
      await scanDir(path.join(absDir, d.name), [...relSegs, d.name], depth + 1);
    }
  };

  const targetedRelDirs = (params.onlyShowRelDirs || [])
    .map((d) => String(d || '').replace(/^\/+|\/+$/g, '').trim())
    .filter(Boolean);

  if (targetedRelDirs.length > 0) {
    scannedRoots.length = 0;
    for (const relDir of targetedRelDirs) {
      const segs = relDir.split('/').filter(Boolean);
      const absDir = path.resolve(rootResolved, ...segs);
      if (!absDir.startsWith(rootResolved + path.sep) || !fs.existsSync(absDir)) continue;
      scannedRoots.push({ cid: 'local_strm', path: `/${segs.join('/')}` });
      scannedDirs += 1;
      let ents: fs.Dirent[];
      try {
        ents = fs.readdirSync(absDir, { withFileTypes: true });
      } catch {
        continue;
      }
      await inspectShowDir(segs, absDir, ents);
    }
  } else {
    await scanDir(rootResolved, [], 0);
  }

  const msg = cancelled
    ? `已停止本地 STRM 核验（已扫 ${scannedDirs} 个目录 / ${scannedShows} 部作品，保留已检出的 ${items.length} 项）`
    : items.length === 0
      ? `本地 STRM 核验完成：共检查 ${scannedDirs} 个目录、${scannedShows} 部作品、${scannedVideos} 个 STRM，全部规范无异常`
      : `本地 STRM 核验完成：共检查 ${scannedDirs} 个目录、${scannedShows} 部作品、${scannedVideos} 个 STRM，发现 ${items.length} 项待核验矫正`;

  return {
    ok: true,
    scannedRoots,
    scannedDirs,
    scannedShows,
    scannedVideos,
    items,
    plans,
    subCorrections: [...subCorrectionMap.values()],
    msg,
  };
}

/**
 * Safely executes human-approved Local STRM Rectify plans strictly inside `strmRoot`,
 * updating `.cloudsub_strm_manifest.json` and pruning empty ancestor directories.
 */
export async function applyLocalStrmRectifyReal(params: {
  strmRoot: string;
  strmBaseUrl: string;
  strmSecret: string;
  selectedItems: Array<{ id: string; title: string; plan: LocalStrmRectifyExecPlan }>;
  onProgress?: (p: {
    stage: string;
    currentPath: string;
    done: number;
    total: number;
    succeeded: number;
    failed: number;
    event?: string;
  }) => void;
}): Promise<Omit<LibraryRectifyApplyResult, 'embyRefreshed'>> {
  const rootResolved = path.resolve(params.strmRoot || path.resolve(process.cwd(), 'data', 'strm'));
  const manifest = loadStrmManifest(rootResolved);
  let manifestDirty = false;
  const toRel = (absPath: string) => path.relative(rootResolved, absPath).split(path.sep).join('/');

  const results: Array<{ id: string; ok: boolean; msg: string }> = [];
  let succeeded = 0;
  let failed = 0;
  const total = params.selectedItems.length;

  const mergeMoveDir = (srcAbs: string, dstAbs: string): number => {
    let movedCount = 0;
    const walk = (curSrc: string, curDst: string, depth: number) => {
      if (depth > 6) return;
      if (!fs.existsSync(curDst)) fs.mkdirSync(curDst, { recursive: true });
      const ents = fs.readdirSync(curSrc, { withFileTypes: true });
      for (const ent of ents) {
        const sPath = path.join(curSrc, ent.name);
        const dPath = path.join(curDst, ent.name);
        if (ent.isDirectory()) {
          walk(sPath, dPath, depth + 1);
          try {
            if (fs.readdirSync(sPath).length === 0) fs.rmdirSync(sPath);
          } catch {
            // Safe to ignore: removing an emptied source subdir after moving files is cosmetic best-effort cleanup.
          }
        } else if (ent.isFile()) {
          const oldRel = toRel(sPath);
          const newRel = toRel(dPath);
          safeMoveLocalFile(sPath, dPath);
          movedCount += 1;
          const prev = manifest[oldRel];
          if (prev) {
            delete manifest[oldRel];
            manifest[newRel] = { ...prev, relPath: newRel };
            manifestDirty = true;
          }
        }
      }
    };
    walk(srcAbs, dstAbs, 0);
    try {
      if (fs.existsSync(srcAbs) && fs.readdirSync(srcAbs).length === 0) fs.rmdirSync(srcAbs);
    } catch {
      // Safe to ignore: removing the emptied source root after moving files is cosmetic best-effort cleanup.
    }
    pruneEmptyLocalAncestors(path.dirname(srcAbs), rootResolved);
    return movedCount;
  };

  const deleteDirTree = (absDir: string): number => {
    let deleted = 0;
    const walk = (d: string, depth: number) => {
      if (depth > 6) return;
      const ents = fs.readdirSync(d, { withFileTypes: true });
      for (const ent of ents) {
        const p = path.join(d, ent.name);
        if (ent.isDirectory()) {
          walk(p, depth + 1);
          try {
            fs.rmdirSync(p);
          } catch {
            // Safe to ignore: walk stops at depth > 6 and only unlinks regular files (file errors throw); ENOTEMPTY/ENOENT is expected.
          }
        } else if (ent.isFile()) {
          const rel = toRel(p);
          fs.unlinkSync(p);
          deleted += 1;
          if (manifest[rel]) {
            delete manifest[rel];
            manifestDirty = true;
          }
        }
      }
    };
    walk(absDir, 0);
    try {
      if (fs.existsSync(absDir) && fs.readdirSync(absDir).length === 0) fs.rmdirSync(absDir);
    } catch {
      // Safe to ignore: removing the emptied target dir is best-effort cleanup after files are unlinked (file errors already throw).
    }
    pruneEmptyLocalAncestors(path.dirname(absDir), rootResolved);
    return deleted;
  };

  const movedDirMappings: Array<{ src: string; dst: string }> = [];
  const movedFileMappings = new Map<string, string>();
  const remapMovedSrcRel = (relPath: string): string => {
    const clean = relPath.replace(/\/+$/, '');
    const direct = movedFileMappings.get(clean);
    if (direct) return direct;
    let cur = clean;
    for (const m of movedDirMappings) {
      if (cur === m.src) {
        cur = m.dst;
      } else if (cur.startsWith(`${m.src}/`)) {
        cur = `${m.dst}${cur.slice(m.src.length)}`;
      }
    }
    return movedFileMappings.get(cur) || cur;
  };

  const orderedItems = sortRectifyExecItemsByPhase(params.selectedItems);
  for (let i = 0; i < orderedItems.length; i++) {
    const entry = orderedItems[i];
    const plan = entry.plan;
    params.onProgress?.({
      stage: `正在执行本地 STRM 矫正 (${i + 1}/${total})`,
      currentPath: entry.title,
      done: i,
      total,
      succeeded,
      failed,
    });

    try {
      const moveSiblingSidecars = (srcFileAbs: string, dstFileAbs: string) => {
        moveCompanionSidecarsForStrm(rootResolved, srcFileAbs, dstFileAbs, safeMoveLocalFile);
      };

      if (plan.op === 'local_move_dir' || plan.op === 'local_merge_dir') {
        const srcAbs = resolveContainedPath(rootResolved, plan.srcRelDir);
        const dstAbs = resolveContainedPath(rootResolved, plan.dstRelDir);
        if (!srcAbs || !dstAbs) throw new Error('路径越界，已安全拦截');
        if (!fs.existsSync(srcAbs)) throw new Error('源本地目录已不存在');
        const movedFiles = mergeMoveDir(srcAbs, dstAbs);
        movedDirMappings.push({ src: plan.srcRelDir.replace(/\/+$/, ''), dst: plan.dstRelDir.replace(/\/+$/, '') });
        succeeded += 1;
        results.push({ id: entry.id, ok: true, msg: `已迁移合并 ${movedFiles} 个本地文件` });
      } else if (plan.op === 'local_move_file') {
        const effSrcRel = remapMovedSrcRel(plan.srcRelFile);
        const srcAbs = resolveContainedPath(rootResolved, effSrcRel);
        const dstAbs = resolveContainedPath(rootResolved, plan.dstRelFile);
        if (!srcAbs || !dstAbs) throw new Error('文件路径越界，已安全拦截');
        if (!fs.existsSync(srcAbs)) throw new Error('源 STRM 文件已不存在');
        const oldRel = toRel(srcAbs);
        const newRel = toRel(dstAbs);
        safeMoveLocalFile(srcAbs, dstAbs);
        moveSiblingSidecars(srcAbs, dstAbs);
        pruneEmptyLocalAncestors(path.dirname(srcAbs), rootResolved);
        movedFileMappings.set(plan.srcRelFile, newRel);
        movedFileMappings.set(oldRel, newRel);
        const prev = manifest[oldRel];
        if (prev) {
          delete manifest[oldRel];
          manifest[newRel] = { ...prev, relPath: newRel };
          manifestDirty = true;
        }
        succeeded += 1;
        results.push({ id: entry.id, ok: true, msg: '已迁移本地 STRM 文件' });
      } else if (plan.op === 'local_move_files_batch') {
        let movedCount = 0;
        const touchedSrcDirs = new Set<string>();
        for (const mv of plan.moves) {
          const effSrcRel = remapMovedSrcRel(mv.srcRelFile);
          const srcAbs = resolveContainedPath(rootResolved, effSrcRel);
          const dstAbs = resolveContainedPath(rootResolved, mv.dstRelFile);
          if (!srcAbs || !dstAbs) continue;
          if (!fs.existsSync(srcAbs)) continue;
          const oldRel = toRel(srcAbs);
          const newRel = toRel(dstAbs);
          if (oldRel === newRel) continue;
          safeMoveLocalFile(srcAbs, dstAbs);
          moveSiblingSidecars(srcAbs, dstAbs);
          touchedSrcDirs.add(path.dirname(srcAbs));
          movedCount += 1;
          movedFileMappings.set(mv.srcRelFile, newRel);
          movedFileMappings.set(oldRel, newRel);
          const prev = manifest[oldRel];
          if (prev) {
            delete manifest[oldRel];
            manifest[newRel] = { ...prev, relPath: newRel };
            manifestDirty = true;
          }
        }
        for (const d of touchedSrcDirs) {
          pruneEmptyLocalAncestors(d, rootResolved);
        }
        if (movedCount === 0) throw new Error('目标源 STRM 文件已不存在或已在正确位置');
        succeeded += 1;
        results.push({ id: entry.id, ok: true, msg: `已批量矫正迁移 ${movedCount} 个本地 STRM 文件` });
      } else if (plan.op === 'local_rewrite_strm') {
        let rewritten = 0;
        const nowSec = Math.floor(Date.now() / 1000);
        for (const f of plan.relFiles) {
          const effRel = remapMovedSrcRel(f.relFile);
          const abs = resolveContainedPath(rootResolved, effRel);
          if (!abs || !fs.existsSync(abs)) continue;
          const playUrl = buildStrmPlayUrl({
            baseUrl: params.strmBaseUrl,
            pickCode: f.pickCode,
            secret: params.strmSecret,
            fileName: f.mediaFileName,
          });
          fs.writeFileSync(abs, `${playUrl}\n`, 'utf8');
          rewritten += 1;
          const prev: StrmManifestEntry | undefined = manifest[effRel] || manifest[f.relFile];
          if (effRel !== f.relFile && manifest[f.relFile]) {
            delete manifest[f.relFile];
          }
          manifest[effRel] = {
            relPath: effRel,
            fid: prev?.fid || '',
            pickCode: f.pickCode,
            fileName: f.mediaFileName,
            syncedAt: nowSec,
          };
          manifestDirty = true;
        }
        succeeded += 1;
        results.push({ id: entry.id, ok: true, msg: `已无损重写 ${rewritten} 个 STRM 链接` });
      } else if (plan.op === 'local_delete_files') {
        let deleted = 0;
        for (const rf of plan.relFiles) {
          const effRel = remapMovedSrcRel(rf);
          const abs = resolveContainedPath(rootResolved, effRel);
          if (!abs || !fs.existsSync(abs)) continue;
          fs.unlinkSync(abs);
          deleted += 1;
          if (abs.toLowerCase().endsWith('.strm')) {
            removeCompanionSidecarsForStrm(rootResolved, abs);
          }
          if (manifest[effRel]) {
            delete manifest[effRel];
            manifestDirty = true;
          }
          if (effRel !== rf && manifest[rf]) {
            delete manifest[rf];
            manifestDirty = true;
          }
          pruneEmptyLocalAncestors(path.dirname(abs), rootResolved);
        }
        succeeded += 1;
        results.push({ id: entry.id, ok: true, msg: `已清理 ${deleted} 个本地文件` });
      } else if (plan.op === 'local_delete_dir') {
        const effRelDir = remapMovedSrcRel(plan.relDir);
        const abs = resolveContainedPath(rootResolved, effRelDir);
        if (!abs) throw new Error('目录路径越界，已安全拦截');
        if (fs.existsSync(abs)) {
          deleteDirTree(abs);
        }
        succeeded += 1;
        results.push({ id: entry.id, ok: true, msg: '已清理本地空/残留目录' });
      }
      params.onProgress?.({
        stage: `正在执行本地 STRM 矫正 (${i + 1}/${total})`,
        currentPath: entry.title,
        done: i + 1,
        total,
        succeeded,
        failed,
        event: `✅ 已完成：${entry.title}`,
      });
    } catch (err) {
      failed += 1;
      const errMsg = (err as Error).message || '本地操作失败';
      results.push({ id: entry.id, ok: false, msg: errMsg });
      params.onProgress?.({
        stage: `正在执行本地 STRM 矫正 (${i + 1}/${total})`,
        currentPath: entry.title,
        done: i + 1,
        total,
        succeeded,
        failed,
        event: `⚠️ 失败：${entry.title}（${errMsg}）`,
      });
    }
  }

  if (manifestDirty) {
    saveStrmManifest(rootResolved, manifest);
  }

  return {
    ok: failed === 0 && succeeded > 0,
    totalSelected: total,
    succeeded,
    failed,
    strmSynced: succeeded > 0,
    results,
    msg:
      failed === 0
        ? `本地 STRM 矫正完成：成功执行 ${succeeded} 项`
        : `本地 STRM 矫正完成：成功 ${succeeded} 项，失败 ${failed} 项`,
  };
}

const MIGRATED_MOVIE_SIDECAR_FILE_RE =
  /^(?:movie\.nfo|tvshow\.nfo|season\.nfo|poster\.(?:jpg|jpeg|png|webp)|fanart\.(?:jpg|jpeg|png|webp)|backdrop\.(?:jpg|jpeg|png|webp)|clearlogo\.(?:png|jpg|webp)|landscape\.(?:jpg|jpeg|png|webp)|banner\.(?:jpg|jpeg|png|webp)|thumb\.(?:jpg|jpeg|png|webp)|folder\.(?:jpg|jpeg|png|webp)|season-?[a-z0-9_-]*\.(?:jpg|jpeg|png|webp)|.+\.(?:nfo|bif)|.+-thumb\.(?:jpg|jpeg|png|webp))$/i;

/**
 * Round 5 Step ⑤ helper: removes old movie/theatrical .strm files, sidecar NFO/artwork
 * (movie.nfo / poster.jpg / fanart.jpg / etc.), manifest entries, and emptied parent folders
 * after the source files have been migrated into the main TV show's Season 00.
 */
export function cleanMigratedMovieStrmFolder(params: {
  strmRoot: string;
  sourceRelSegments: string[];
  movedOrSkippedFids?: string[];
}): {
  removedStrm: number;
  removedSidecars: number;
  removedDirs: number;
  manifestUpdated: boolean;
} {
  const result = {
    removedStrm: 0,
    removedSidecars: 0,
    removedDirs: 0,
    manifestUpdated: false,
  };
  if (!params.strmRoot?.trim() || params.sourceRelSegments.length === 0) {
    return result;
  }
  const rootResolved = path.resolve(params.strmRoot);
  if (!fs.existsSync(rootResolved)) return result;

  const safeSegments = params.sourceRelSegments.map((s) => sanitizeFsSegment(s)).filter(Boolean);
  if (safeSegments.length === 0) return result;
  const relDirPrefix = safeSegments.join('/');
  const sourceAbs = resolveContainedPath(rootResolved, relDirPrefix);
  if (!sourceAbs) return result;

  const manifest = loadStrmManifest(rootResolved);
  let manifestDirty = false;
  const fidSet = new Set((params.movedOrSkippedFids || []).filter(Boolean));

  const walkAndClean = (dirAbs: string, depth: number): void => {
    if (depth > 4 || !fs.existsSync(dirAbs)) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dirAbs, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      const full = path.join(dirAbs, ent.name);
      if (ent.isDirectory()) {
        walkAndClean(full, depth + 1);
        try {
          if (fs.existsSync(full) && fs.readdirSync(full).length === 0) {
            fs.rmdirSync(full);
            result.removedDirs += 1;
          }
        } catch {
          // ignore
        }
        continue;
      }
      if (!ent.isFile()) continue;
      if (INTERNAL_STRM_META_FILES.has(ent.name)) continue;

      const lower = ent.name.toLowerCase();
      if (lower.endsWith('.strm')) {
        try {
          fs.unlinkSync(full);
          result.removedStrm += 1;
        } catch {
          // ignore
        }
        result.removedSidecars += removeCompanionSidecarsForStrm(rootResolved, full);
        const relPath = path.relative(rootResolved, full).split(path.sep).join('/');
        if (manifest[relPath]) {
          delete manifest[relPath];
          manifestDirty = true;
        }
      } else if (
        MIGRATED_MOVIE_SIDECAR_FILE_RE.test(ent.name) ||
        SUBTITLE_EXT_RE.test(ent.name) ||
        isScrapedJunkFile(ent.name)
      ) {
        try {
          fs.unlinkSync(full);
          result.removedSidecars += 1;
        } catch {
          // ignore
        }
      }
    }
  };

  if (fs.existsSync(sourceAbs)) {
    walkAndClean(sourceAbs, 0);
    try {
      if (fs.existsSync(sourceAbs) && fs.readdirSync(sourceAbs).length === 0) {
        fs.rmdirSync(sourceAbs);
        result.removedDirs += 1;
      }
    } catch {
      // ignore
    }
    pruneEmptyLocalAncestors(path.dirname(sourceAbs), rootResolved);
  }

  // Also scrub any stale manifest entries under the old movie folder (or matching migrated FIDs under old dir)
  const normPrefix = `${relDirPrefix.toLowerCase()}/`;
  for (const [relKey, entry] of Object.entries(manifest)) {
    const lowRel = relKey.toLowerCase();
    if (lowRel.startsWith(normPrefix)) {
      delete manifest[relKey];
      manifestDirty = true;
    } else if (fidSet.size > 0 && entry?.fid && fidSet.has(entry.fid) && lowRel.includes(safeSegments[safeSegments.length - 1].toLowerCase())) {
      delete manifest[relKey];
      manifestDirty = true;
    }
  }

  if (manifestDirty) {
    saveStrmManifest(rootResolved, manifest);
    result.manifestUpdated = true;
  }
  return result;
}
