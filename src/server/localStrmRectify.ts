import fs from 'node:fs';
import path from 'node:path';
import type {
  CategoryDirConfig,
  LibraryRectifyApplyResult,
  LibraryRectifyItem,
  LibraryRectifyTargetRoot,
  MediaRegion,
  MediaType,
  RankingItem,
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
  type LibraryRectifySubCorrection,
} from './drivers.ts';
import {
  classifyMediaCategory,
  cleanTitleForDiscovery,
  computeTitleSimilarityFast,
  evaluateMatchAndNaming,
  hasShareEntryFormatOrYearConflict,
  inferSmartRegion,
  normalizeText,
  type ShareOwnershipSubRef,
} from './matcher.ts';
import {
  buildStrmPlayUrl,
  computeSimpleQualityRank,
  extractEpisodeKeyFromMediaName,
  extractPickCodeFromStrmContent,
  isValidPickCode,
  loadStrmManifest,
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

interface ResolvedLocalShowMeta {
  title: string;
  alias: string;
  year: string;
  tmdbId: number;
  mediaType: MediaType;
  genres: string[];
  region: MediaRegion;
  categoryOverride?: Subscription['category_override'];
  overview: string;
  source: string;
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
      // ignore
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
        // ignore invalid configured base url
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
  const tmdbDetailCache = new Map<string, ResolvedLocalShowMeta | null>();
  const tmdbSearchCache = new Map<string, RankingItem | null>();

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

  const lookupTmdbSearchSmart = async (
    rawTitle: string,
    hintYear: string,
    preferTv: boolean
  ): Promise<{ item: RankingItem; matchedAliases: string[] } | null> => {
    if (!params.tmdbApiKey?.trim()) return null;
    const cleaned = rawTitle
      .replace(/\{tmdb-\d+\}/gi, '')
      .replace(/[（(](19[5-9]\d|20[0-3]\d)[)）]/g, '')
      .trim();
    if (!cleaned || cleaned.length < 2) return null;
    const key = `${preferTv ? 'tv' : 'mv'}:${cleaned.toLowerCase()}:${hintYear}`;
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
  ): Promise<ResolvedLocalShowMeta | null> => {
    const tmdbMatch = rawFolderName.match(/[\[{]tmdb(?:id)?[-=](\d+)[\]}]/i);
    const parsedTmdbId = tmdbMatch ? Number(tmdbMatch[1]) : 0;
    const yearMatch = rawFolderName.match(/[（(](19[5-9]\d|20[0-3]\d)[)）]/);
    const parsedYear = yearMatch ? yearMatch[1] : '';
    const strippedName = rawFolderName
      .replace(/[\[{]tmdb(?:id)?[-=]\d+[\]}]/gi, '')
      .replace(/[（(](19[5-9]\d|20[0-3]\d)[)）]/g, '')
      .trim();
    const normFolder = normalizeText(strippedName);

    const verifySubMetaWithTmdb = async (sub: Subscription): Promise<ResolvedLocalShowMeta> => {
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
          const hitRes = await lookupTmdbSearchSmart(baseTitle, sub.year || parsedYear, sub.media_type === 'tv');
          if (hitRes?.item) {
            tmdbItem = hitRes.item;
            if (hitRes.item.tmdb_id > 0 && hitRes.item.tmdb_id < 9000000) effectiveTmdbId = hitRes.item.tmdb_id;
          }
        }

        if (tmdbItem) {
          if (tmdbItem.region && tmdbItem.region !== '其他') effectiveRegion = tmdbItem.region;
          if (!effectiveAlias && tmdbItem.original_title) effectiveAlias = tmdbItem.original_title;
          if (needsGenericGenres && tmdbItem.genres && tmdbItem.genres.length > 0) effectiveGenres = tmdbItem.genres;
          if (effectiveRegion !== sub.region) {
            sourceLabel = `TMDB ${sub.media_type === 'movie' ? '电影' : '剧集'} #${effectiveTmdbId}（已纠偏订阅区域：${sub.region || '其他'} → ${effectiveRegion}）`;
          }
        }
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
      if (hasCorr) subCorrectionMap.set(sub.id, correction);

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

    if (parsedTmdbId > 0 && params.tmdbApiKey?.trim()) {
      const order: MediaType[] = hasEpisodicContent ? ['tv', 'movie'] : ['movie', 'tv'];
      for (const mt of order) {
        const cacheKey = `${mt}:${parsedTmdbId}`;
        let resolved: ResolvedLocalShowMeta | null = null;
        if (tmdbDetailCache.has(cacheKey)) {
          resolved = tmdbDetailCache.get(cacheKey) || null;
        } else {
          const dRes = await fetchTmdbDetail({
            base: params.tmdbBase || 'https://api.themoviedb.org/3',
            apiKey: params.tmdbApiKey,
            tmdbId: parsedTmdbId,
            mediaType: mt,
          });
          if (dRes.ok && dRes.item) {
            resolved = {
              title: dRes.item.title,
              alias: dRes.item.original_title || '',
              year: dRes.item.year || parsedYear,
              tmdbId: dRes.item.tmdb_id,
              mediaType: mt,
              genres: dRes.item.genres || [],
              region: dRes.item.region || '其他',
              overview: dRes.item.overview || '',
              source: `TMDB ${mt === 'movie' ? '电影' : '剧集'} #${dRes.item.tmdb_id}`,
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
            const mergedAlias = Array.from(new Set([resolved.alias, ...alts].filter(Boolean))).join(', ');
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

    if (strippedName.length >= 2) {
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
          source: `TMDB 搜索命中 #${hit.tmdb_id}`,
        };
      }
    }

    return null;
  };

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
            const isExactDup = Boolean(exactStemKeeper) || (loser.dup.isDup && loser.score === winner.score);
            if (!isExactDup && loser.score >= winner.score) {
              kept.push(loser);
              continue;
            }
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
                  ? `同一目录下存在同名 (n) 重复 STRM，保留无后缀原文件「${keepTarget}」（建议同时运行 115 库矫正清理云端副本）`
                  : `同一目录下存在多个 ${displayEp} 的 .strm 文件，保留画质/规格更优版本「${keepTarget}」`,
                selectedByDefault: isExactDup ? true : Boolean(params.upgradeDeleteOld),
                fileCount: 1,
              },
              { op: 'local_delete_files', relFiles: [relFile] }
            );
          }
        }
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

  await scanDir(rootResolved, [], 0);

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
            // ignore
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
      // ignore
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
            // ignore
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
      // ignore
    }
    pruneEmptyLocalAncestors(path.dirname(absDir), rootResolved);
    return deleted;
  };

  for (let i = 0; i < params.selectedItems.length; i++) {
    const entry = params.selectedItems[i];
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
      if (plan.op === 'local_move_dir' || plan.op === 'local_merge_dir') {
        const srcAbs = resolveContainedPath(rootResolved, plan.srcRelDir);
        const dstAbs = resolveContainedPath(rootResolved, plan.dstRelDir);
        if (!srcAbs || !dstAbs) throw new Error('路径越界，已安全拦截');
        if (!fs.existsSync(srcAbs)) throw new Error('源本地目录已不存在');
        const movedFiles = mergeMoveDir(srcAbs, dstAbs);
        succeeded += 1;
        results.push({ id: entry.id, ok: true, msg: `已迁移合并 ${movedFiles} 个本地文件` });
      } else if (plan.op === 'local_move_file') {
        const srcAbs = resolveContainedPath(rootResolved, plan.srcRelFile);
        const dstAbs = resolveContainedPath(rootResolved, plan.dstRelFile);
        if (!srcAbs || !dstAbs) throw new Error('文件路径越界，已安全拦截');
        if (!fs.existsSync(srcAbs)) throw new Error('源 STRM 文件已不存在');
        const oldRel = toRel(srcAbs);
        const newRel = toRel(dstAbs);
        safeMoveLocalFile(srcAbs, dstAbs);
        pruneEmptyLocalAncestors(path.dirname(srcAbs), rootResolved);
        const prev = manifest[oldRel];
        if (prev) {
          delete manifest[oldRel];
          manifest[newRel] = { ...prev, relPath: newRel };
          manifestDirty = true;
        }
        succeeded += 1;
        results.push({ id: entry.id, ok: true, msg: '已迁移本地 STRM 文件' });
      } else if (plan.op === 'local_rewrite_strm') {
        let rewritten = 0;
        const nowSec = Math.floor(Date.now() / 1000);
        for (const f of plan.relFiles) {
          const abs = resolveContainedPath(rootResolved, f.relFile);
          if (!abs || !fs.existsSync(abs)) continue;
          const playUrl = buildStrmPlayUrl({
            baseUrl: params.strmBaseUrl,
            pickCode: f.pickCode,
            secret: params.strmSecret,
            fileName: f.mediaFileName,
          });
          fs.writeFileSync(abs, `${playUrl}\n`, 'utf8');
          rewritten += 1;
          const prev: StrmManifestEntry | undefined = manifest[f.relFile];
          manifest[f.relFile] = {
            relPath: f.relFile,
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
          const abs = resolveContainedPath(rootResolved, rf);
          if (!abs || !fs.existsSync(abs)) continue;
          fs.unlinkSync(abs);
          deleted += 1;
          if (manifest[rf]) {
            delete manifest[rf];
            manifestDirty = true;
          }
          pruneEmptyLocalAncestors(path.dirname(abs), rootResolved);
        }
        succeeded += 1;
        results.push({ id: entry.id, ok: true, msg: `已清理 ${deleted} 个本地文件` });
      } else if (plan.op === 'local_delete_dir') {
        const abs = resolveContainedPath(rootResolved, plan.relDir);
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
