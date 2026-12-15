import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type {
  CategoryDirConfig,
  LibraryRectifyApplyResult,
  LibraryRectifyItem,
  LibraryRectifyScanResult,
  LibraryRectifyTargetRoot,
  LibraryRectifyTargetShow,
  LibraryRectifyTaskState,
  LogLevel,
  MediaCategory,
  MediaRegion,
  MediaType,
  PendingItem,
  RectifyMediaCandidate,
  Subscription,
} from '../types/cloudsub.ts';
import type { CloudSubDatabase } from './db.ts';
import {
  apply115LibraryRectifyReal,
  scan115LibraryAuditReal,
  splitCloudPathSegments,
  type LibraryRectifyExecPlan,
} from './cloud115Rectify.ts';
import {
  fetchTmdbDetail,
  get115QueueStats,
  list115AllFilesReal,
  runWith115Priority,
  searchTmdb,
  triggerEmbyRefreshReal,
} from './drivers.ts';
import { searchDomesticExternal, wrapPosterForWebProxy } from './externalRankings.ts';
import {
  applyLocalStrmRectifyReal,
  scanLocalStrmAuditReal,
  type LocalStrmRectifyExecPlan,
} from './localStrmRectify.ts';
import {
  classifyMediaCategory,
  evaluateMatchAndNaming,
  inferSmartRegion,
  normalizeText,
  parseWordsReplaceText,
} from './matcher.ts';
import type { LibraryRectifySubCorrection } from './rectifyCore.ts';
import {
  resolveSafeStrmPath,
  sanitizeFsSegment,
  syncLocalStrmForRectifiedPlansReal,
} from './strm.ts';

const RECTIFY_SCAN_CACHE_KV_KEY = 'rectify_scan_cache_v1';
const RECTIFY_SCAN_CACHE_TTL_MS = 12 * 3600 * 1000;
const AUDIT_SEASON_DIR_RE =
  /^(?:season\s*\d+|s\d{1,2}|specials?|sp|ova|第\s*[0-9一二三四五六七八九十百]+\s*[季部]|年番\s*\d+)$/i;
const AUDIT_MEDIA_FILE_EXT_RE =
  /\.(?:mkv|mp4|avi|mov|wmv|flv|ts|m2ts|rmvb|webm|iso|strm|ass|srt|ssa|sub|sup|vtt|nfo)$/i;

const nowSec = () => Math.floor(Date.now() / 1000);

export interface LibraryRectifyScanCacheEntry {
  createdAt: number;
  scope: 'cloud_115' | 'local_strm';
  items: LibraryRectifyItem[];
  plans: Record<string, LibraryRectifyExecPlan>;
  localPlans?: Record<string, LocalStrmRectifyExecPlan>;
  scanResult?: LibraryRectifyScanResult;
}

export interface LibraryRectifyServiceCtx {
  db: CloudSubDatabase;
  getConfig: () => {
    library_root_cid: string;
    library_root_path: string;
    cdir_cid: string;
    cdir_path: string;
    category_dirs: CategoryDirConfig;
    tmdb_base: string;
    upgrade_delete_old: boolean;
    strm_dir: string;
    strm_base_url: string;
    strm_enable: boolean;
    instant_temp_subdir: string;
    emby_auto_refresh: boolean;
    emby_url: string;
  };
  getSecrets: () => {
    cookie115: string;
    tmdb_api_key: string;
    strm_secret: string;
    emby_api_key: string;
  };
  getSubs: () => Subscription[];
  getPending: () => PendingItem[];
  getWordsReplaceText: () => string;
  getProtected115Cids: () => Set<string>;
  applyRectifySubCorrections: (
    corrections: LibraryRectifySubCorrection[],
    stage: string
  ) => void | number;
  reconcileAllSubscriptionsRealCounts: (opts?: { silent?: boolean }) => void;
  addLog: (level: LogLevel, stage: string, msg: string) => void;
  persist: (opts?: { immediate?: boolean }) => void;
}

export class LibraryRectifyService {
  private readonly ctx: LibraryRectifyServiceCtx;
  private scanCache = new Map<string, LibraryRectifyScanCacheEntry>();
  private cancelRequested = false;
  private task: LibraryRectifyTaskState = {
    phase: 'idle',
    jobId: '',
    mode: 'full',
    startedAt: 0,
    updatedAt: 0,
    stageLabel: '就绪',
    currentPath: '',
    scannedDirs: 0,
    scannedShows: 0,
    scannedVideos: 0,
    foundIssues: 0,
    appliedDone: 0,
    appliedTotal: 0,
    appliedSucceeded: 0,
    appliedFailed: 0,
    queueWaitHigh: 0,
    queueWaitNormal: 0,
    backoffSec: 0,
    recentEvents: [],
  };

  constructor(ctx: LibraryRectifyServiceCtx) {
    this.ctx = ctx;
  }

  /**
   * Prunes expired scan cache entries (12h TTL) and persists updated cache if pruned.
   * Returns count of pruned entries for low-spec maintenance accounting.
   */
  pruneExpiredScanCache(nowMs = Date.now()): number {
    let pruned = 0;
    for (const [scanId, cached] of this.scanCache.entries()) {
      if (nowMs - cached.createdAt > RECTIFY_SCAN_CACHE_TTL_MS) {
        this.scanCache.delete(scanId);
        pruned += 1;
      }
    }
    if (pruned > 0) {
      this.saveScanCacheToDb();
    }
    return pruned;
  }

  private pruneAndPersistScanCache(): void {
    while (this.scanCache.size > 3) {
      const oldestKey = [...this.scanCache.entries()].sort(
        (a, b) => a[1].createdAt - b[1].createdAt
      )[0]?.[0];
      if (!oldestKey) break;
      this.scanCache.delete(oldestKey);
    }
    this.saveScanCacheToDb();
  }

  saveScanCacheToDb(): void {
    try {
      const now = Date.now();
      const entries = [...this.scanCache.entries()]
        .filter(([, v]) => now - v.createdAt <= RECTIFY_SCAN_CACHE_TTL_MS)
        .sort((a, b) => b[1].createdAt - a[1].createdAt)
        .slice(0, 2)
        .map(([scanId, v]) => ({
          scanId,
          createdAt: v.createdAt,
          scope: v.scope,
          items: v.items,
          plans: v.plans,
          localPlans: v.localPlans,
          scanResult: v.scanResult ? { ...v.scanResult, items: v.items } : undefined,
        }));
      let payload = entries;
      if (payload.length > 0 && JSON.stringify(payload).length > 4 * 1024 * 1024) {
        payload = payload.slice(0, 1);
      }
      if (payload.length > 0 && JSON.stringify(payload).length > 4 * 1024 * 1024) {
        return;
      }
      this.ctx.db.setKv(RECTIFY_SCAN_CACHE_KV_KEY, payload);
    } catch (err) {
      // Non-fatal cache persistence failure, but log DB KV write/serialization errors.
      console.warn('[CloudSub:libraryRectifyService] Failed to persist rectify scan cache to DB:', err);
    }
  }

  loadScanCacheFromDb(): void {
    try {
      const saved = this.ctx.db.getKv<
        Array<{
          scanId: string;
          createdAt: number;
          scope: 'cloud_115' | 'local_strm';
          items: LibraryRectifyItem[];
          plans: Record<string, LibraryRectifyExecPlan>;
          localPlans?: Record<string, LocalStrmRectifyExecPlan>;
          scanResult?: LibraryRectifyScanResult;
        }>
      >(RECTIFY_SCAN_CACHE_KV_KEY);
      if (!Array.isArray(saved) || saved.length === 0) return;

      const now = Date.now();
      let droppedExpired = false;
      let newest: (typeof saved)[number] | null = null;

      for (const entry of saved) {
        if (!entry || typeof entry.scanId !== 'string' || !Array.isArray(entry.items)) {
          droppedExpired = true;
          continue;
        }
        if (now - Number(entry.createdAt || 0) > RECTIFY_SCAN_CACHE_TTL_MS) {
          droppedExpired = true;
          continue;
        }
        this.scanCache.set(entry.scanId, {
          createdAt: entry.createdAt,
          scope: entry.scope === 'local_strm' ? 'local_strm' : 'cloud_115',
          items: entry.items,
          plans: entry.plans || {},
          localPlans: entry.localPlans,
          scanResult: entry.scanResult,
        });
        if (!newest || entry.createdAt > newest.createdAt) {
          newest = entry;
        }
      }

      if (newest && this.task.phase === 'idle') {
        const restoredScanResult: LibraryRectifyScanResult = newest.scanResult
          ? { ...newest.scanResult, items: newest.items }
          : {
              ok: true,
              scanId: newest.scanId,
              scope: newest.scope,
              scannedRoots: [],
              scannedDirs: 0,
              scannedShows: newest.items.length,
              scannedVideos: 0,
              items: newest.items,
              msg: `已恢复上次扫描结果（共 ${newest.items.length} 项待矫正）`,
            };
        const tsSec = Math.floor(newest.createdAt / 1000);
        this.task = {
          ...this.task,
          phase: 'done',
          mode: newest.scope === 'local_strm' ? 'local_strm' : 'full',
          targetShow: restoredScanResult.targetShow,
          startedAt: tsSec,
          updatedAt: tsSec,
          stageLabel: '已恢复上次扫描结果（重启保留）',
          scannedDirs: restoredScanResult.scannedDirs,
          scannedShows: restoredScanResult.scannedShows,
          scannedVideos: restoredScanResult.scannedVideos,
          foundIssues: restoredScanResult.items.length,
          scanResult: restoredScanResult,
          recentEvents: [
            {
              ts: nowSec(),
              text: `服务重启后已自动恢复最近一次扫描缓存（${restoredScanResult.items.length} 项，12 小时内有效）`,
            },
          ],
        };
      }

      if (droppedExpired) {
        this.saveScanCacheToDb();
      }
    } catch (err) {
      // Non-fatal cache load failure, but log DB KV read/restore errors on startup.
      console.warn('[CloudSub:libraryRectifyService] Failed to load rectify scan cache from DB:', err);
    }
  }

  /**
   * Removes succeeded item IDs from both execution plans and item preview arrays,
   * updates task state, and persists the pruned cache so restarts never resurrect done items.
   */
  private markItemsAppliedAndPersist(scanId: string, doneIds: Set<string>): void {
    if (doneIds.size === 0) return;
    const cached = this.scanCache.get(scanId);
    if (!cached) return;
    for (const id of doneIds) {
      delete cached.plans[id];
      if (cached.localPlans) delete cached.localPlans[id];
    }
    cached.items = cached.items.filter((item) => !doneIds.has(item.id));
    if (cached.scanResult) {
      cached.scanResult = {
        ...cached.scanResult,
        items: [...cached.items],
      };
    }
    if (this.task.scanResult && this.task.scanResult.scanId === scanId) {
      this.task.scanResult = {
        ...this.task.scanResult,
        items: [...cached.items],
      };
      this.task.foundIssues = cached.items.length;
    }
    this.saveScanCacheToDb();
  }

  /**
   * Normalizes a cloud_115 or local_strm path into a comparable lowercase show-directory
   * relative path (with root prefixes and trailing Season subfolders stripped).
   * Returns '' for shallow/category-level paths (< 2 segments) to avoid false positives.
   */
  private normalizeShowPathForAuditMatch(
    rawPath: string,
    opts: { libraryRootPath?: string; strmDir?: string; stripFileName?: boolean }
  ): string {
    let norm = String(rawPath || '').replace(/\\/g, '/').trim();
    if (!norm) return '';
    if (opts.strmDir) {
      const strmRoot = path.resolve(opts.strmDir).replace(/\\/g, '/').replace(/\/+$/, '');
      if (strmRoot && norm.toLowerCase().startsWith(strmRoot.toLowerCase() + '/')) {
        norm = norm.slice(strmRoot.length + 1);
      }
    }
    const segs = splitCloudPathSegments(norm);
    if (opts.libraryRootPath) {
      const rootSegs = splitCloudPathSegments(opts.libraryRootPath);
      if (
        rootSegs.length > 0 &&
        segs.length > rootSegs.length &&
        rootSegs.every((rs, idx) => rs.toLowerCase() === segs[idx].toLowerCase())
      ) {
        segs.splice(0, rootSegs.length);
      }
    }
    if (opts.stripFileName && segs.length > 0) {
      segs.pop();
    }
    while (segs.length >= 2 && AUDIT_SEASON_DIR_RE.test(segs[segs.length - 1])) {
      segs.pop();
    }
    if (segs.length < 2) return '';
    return segs.join('/').toLowerCase();
  }

  private clearAuditFindingsForLocalApply(
    succeeded: Array<{
      meta: LibraryRectifyItem;
      plan: LocalStrmRectifyExecPlan;
    }>,
    cfg: { library_root_path: string; strm_dir: string }
  ): { deletedFindings: number; clearedWatermarks: number } {
    if (succeeded.length === 0) return { deletedFindings: 0, clearedWatermarks: 0 };
    const findingIds = new Set<string>();
    const entityKeys = new Set<string>();
    const normalizedShowPaths = new Set<string>();
    const normDir = (p?: string) =>
      this.normalizeShowPathForAuditMatch(p || '', {
        libraryRootPath: cfg.library_root_path,
        strmDir: cfg.strm_dir,
      });
    const normFileParent = (p?: string) =>
      this.normalizeShowPathForAuditMatch(p || '', {
        libraryRootPath: cfg.library_root_path,
        strmDir: cfg.strm_dir,
        stripFileName: true,
      });

    for (const { meta, plan } of succeeded) {
      if (meta.findingId) findingIds.add(meta.findingId);
      if (meta.findingEntityKey) entityKeys.add(meta.findingEntityKey);
      if (plan.op === 'local_move_dir') {
        const p = normDir(plan.srcRelDir);
        if (p) normalizedShowPaths.add(p);
      } else if (plan.op === 'local_merge_dir') {
        const src = normDir(plan.srcRelDir);
        const dst = normDir(plan.dstRelDir);
        if (src) normalizedShowPaths.add(src);
        if (dst) normalizedShowPaths.add(dst);
      } else if (plan.op === 'local_delete_dir') {
        const p = normDir(plan.relDir);
        if (p) normalizedShowPaths.add(p);
      } else if (plan.op === 'local_move_file') {
        const p = normFileParent(plan.srcRelFile);
        if (p) normalizedShowPaths.add(p);
      } else if (plan.op === 'local_move_files_batch') {
        for (const mv of plan.moves) {
          const p = normFileParent(mv.srcRelFile);
          if (p) normalizedShowPaths.add(p);
        }
      } else if (plan.op === 'local_rewrite_strm') {
        for (const f of plan.relFiles) {
          const p = normFileParent(f.relFile);
          if (p) normalizedShowPaths.add(p);
        }
      } else if (plan.op === 'local_delete_files') {
        for (const f of plan.relFiles) {
          const p = normFileParent(f);
          if (p) normalizedShowPaths.add(p);
        }
      }
      const metaNorm = AUDIT_MEDIA_FILE_EXT_RE.test(meta.currentPath)
        ? normFileParent(meta.currentPath)
        : normDir(meta.currentPath);
      if (metaNorm) normalizedShowPaths.add(metaNorm);
    }

    const res = this.ctx.db.clearAuditFindingsByRectifyTargets({
      findingIds,
      entityKeys,
      normalizedShowPaths,
      normalizeFindingPath: (rawPath) => normDir(rawPath),
    });
    return {
      deletedFindings: res.deletedFindings,
      clearedWatermarks: res.clearedWatermarks,
    };
  }

  private clearAuditFindingsForCloudApply(
    succeeded: Array<{
      currentPath: string;
      findingId?: string;
      findingEntityKey?: string;
      plan: LibraryRectifyExecPlan;
    }>,
    cfg: { library_root_path: string; strm_dir: string }
  ): { deletedFindings: number; clearedWatermarks: number } {
    if (succeeded.length === 0) return { deletedFindings: 0, clearedWatermarks: 0 };
    const findingIds = new Set<string>();
    const entityKeys = new Set<string>();
    const normalizedShowPaths = new Set<string>();
    const normDir = (p?: string) =>
      this.normalizeShowPathForAuditMatch(p || '', {
        libraryRootPath: cfg.library_root_path,
        strmDir: cfg.strm_dir,
      });
    const normFileParent = (p?: string) =>
      this.normalizeShowPathForAuditMatch(p || '', {
        libraryRootPath: cfg.library_root_path,
        strmDir: cfg.strm_dir,
        stripFileName: true,
      });

    for (const item of succeeded) {
      if (item.findingId) findingIds.add(item.findingId);
      if (item.findingEntityKey) entityKeys.add(item.findingEntityKey);
      const { plan } = item;
      if (plan.op === 'move_or_merge_dir') {
        if (plan.fid) entityKeys.add(`c115:${plan.fid}`);
        const p = normDir(item.currentPath);
        if (p) normalizedShowPaths.add(p);
      } else if (plan.op === 'merge_dup_dir') {
        if (plan.srcCid) entityKeys.add(`c115:${plan.srcCid}`);
        if (plan.dstCid) entityKeys.add(`c115:${plan.dstCid}`);
        const p = normDir(item.currentPath);
        if (p) normalizedShowPaths.add(p);
      } else if (plan.op === 'route_video_to_sub') {
        if (plan.parentCid) entityKeys.add(`c115:${plan.parentCid}`);
        const p = normFileParent(item.currentPath);
        if (p) normalizedShowPaths.add(p);
      } else if (plan.op === 'trash_files') {
        if (plan.parentCid) {
          entityKeys.add(`c115:${plan.parentCid}`);
        } else if (plan.fids.length === 1 && plan.fids[0]) {
          entityKeys.add(`c115:${plan.fids[0]}`);
        }
        if (plan.folderPath) {
          const p = normDir(plan.folderPath);
          if (p) normalizedShowPaths.add(p);
        }
        const stripFile =
          Boolean(plan.parentCid && plan.primaryFileName && path.posix.basename(item.currentPath) === plan.primaryFileName) ||
          AUDIT_MEDIA_FILE_EXT_RE.test(item.currentPath);
        const curNorm = stripFile ? normFileParent(item.currentPath) : normDir(item.currentPath);
        if (curNorm) normalizedShowPaths.add(curNorm);
      }
    }

    const res = this.ctx.db.clearAuditFindingsByRectifyTargets({
      findingIds,
      entityKeys,
      normalizedShowPaths,
      normalizeFindingPath: (rawPath) => normDir(rawPath),
    });
    return {
      deletedFindings: res.deletedFindings,
      clearedWatermarks: res.clearedWatermarks,
    };
  }

  async scanLibraryRectify115(
    targetRoots?: LibraryRectifyTargetRoot[],
    targetShow?: LibraryRectifyTargetShow
  ): Promise<LibraryRectifyScanResult> {
    const cfg = this.ctx.getConfig();
    const secrets = this.ctx.getSecrets();
    const protectedStagingFolders: string[] = [];
    for (const p of this.ctx.getPending()) {
      if (p.state === 'wait' && p.from_staging) {
        if (p.title) protectedStagingFolders.push(p.title);
        const rawMatch = p.note.match(/【同系列发现】([^（(]+)/);
        if (rawMatch?.[1]) protectedStagingFolders.push(rawMatch[1].trim());
      }
    }

    const parsedRules = parseWordsReplaceText(this.ctx.getWordsReplaceText());
    const res = await runWith115Priority('high', () =>
      scan115LibraryAuditReal({
        cookie: secrets.cookie115,
        libraryRootCid: cfg.library_root_cid || '0',
        libraryRootPath: cfg.library_root_path || '/媒体库',
        stagingCid: cfg.cdir_cid || '',
        stagingPath: cfg.cdir_path || '/中转待整理',
        targetRoots,
        subs: this.ctx.getSubs(),
        categoryDirs: cfg.category_dirs,
        tmdbBase: cfg.tmdb_base,
        tmdbApiKey: secrets.tmdb_api_key,
        customReplaceRules: parsedRules.rows,
        protectedStagingFolders,
        upgradeDeleteOld: Boolean(cfg.upgrade_delete_old),
        shouldCancel: () => this.cancelRequested,
        onProgress: (p) => {
          const q = get115QueueStats();
          this.task.updatedAt = nowSec();
          this.task.stageLabel = p.stage;
          this.task.currentPath = p.currentPath;
          this.task.scannedDirs = p.scannedDirs;
          this.task.scannedShows = p.scannedShows;
          this.task.scannedVideos = p.scannedVideos;
          this.task.foundIssues = p.foundIssues;
          this.task.queueWaitHigh = q.highQueued;
          this.task.queueWaitNormal = q.normalQueued;
          this.task.backoffSec = q.backoffRemainingSec;
          if (p.event) {
            this.task.recentEvents = [
              { ts: nowSec(), text: p.event },
              ...this.task.recentEvents,
            ].slice(0, 8);
          }
        },
      })
    );

    const scanId = `scan_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
    const scanResult: LibraryRectifyScanResult = {
      ok: res.ok,
      scanId,
      scope: 'cloud_115',
      ...(targetShow ? { targetShow } : {}),
      scannedRoots: res.scannedRoots,
      scannedDirs: res.scannedDirs,
      scannedShows: res.scannedShows,
      scannedVideos: res.scannedVideos,
      rateLimited: res.rateLimited,
      items: res.items,
      msg: res.msg,
    };
    if (res.ok) {
      this.ctx.applyRectifySubCorrections(res.subCorrections || [], '扫描矫正');

      this.scanCache.set(scanId, {
        createdAt: Date.now(),
        scope: 'cloud_115',
        items: res.items,
        plans: res.plans,
        scanResult,
      });
      this.pruneAndPersistScanCache();
    }

    this.ctx.addLog(res.ok ? 'INFO' : 'WARN', '媒体库扫描矫正', res.msg);
    this.ctx.persist();
    return scanResult;
  }

  async scanLibraryRectifyLocalStrm(
    onlyShowRelDirs?: string[],
    targetShow?: LibraryRectifyTargetShow
  ): Promise<LibraryRectifyScanResult> {
    const cfg = this.ctx.getConfig();
    const secrets = this.ctx.getSecrets();
    const parsedRules = parseWordsReplaceText(this.ctx.getWordsReplaceText());
    const skipDirs = ['_temp'];
    const customTemp = (cfg.instant_temp_subdir || '').trim();
    if (customTemp && !skipDirs.includes(customTemp)) skipDirs.push(customTemp);

    const res = await scanLocalStrmAuditReal({
      strmRoot: cfg.strm_dir,
      strmBaseUrl: cfg.strm_base_url,
      strmSecret: secrets.strm_secret,
      skipTopDirs: skipDirs,
      onlyShowRelDirs,
      subs: this.ctx.getSubs(),
      categoryDirs: cfg.category_dirs,
      tmdbBase: cfg.tmdb_base,
      tmdbApiKey: secrets.tmdb_api_key,
      customReplaceRules: parsedRules.rows,
      upgradeDeleteOld: Boolean(cfg.upgrade_delete_old),
      shouldCancel: () => this.cancelRequested,
      onProgress: (p) => {
        this.task.updatedAt = nowSec();
        this.task.stageLabel = p.stage;
        this.task.currentPath = p.currentPath;
        this.task.scannedDirs = p.scannedDirs;
        this.task.scannedShows = p.scannedShows;
        this.task.scannedVideos = p.scannedVideos;
        this.task.foundIssues = p.foundIssues;
        if (p.event) {
          this.task.recentEvents = [
            { ts: nowSec(), text: p.event },
            ...this.task.recentEvents,
          ].slice(0, 8);
        }
      },
    });

    const scanId = `lscan_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
    const scanResult: LibraryRectifyScanResult = {
      ok: res.ok,
      scanId,
      scope: 'local_strm',
      ...(targetShow ? { targetShow } : {}),
      scannedRoots: res.scannedRoots,
      scannedDirs: res.scannedDirs,
      scannedShows: res.scannedShows,
      scannedVideos: res.scannedVideos,
      items: res.items,
      msg: res.msg,
    };
    if (res.ok) {
      this.ctx.applyRectifySubCorrections(res.subCorrections || [], '本地 STRM 核验');

      this.scanCache.set(scanId, {
        createdAt: Date.now(),
        scope: 'local_strm',
        items: res.items,
        plans: {},
        localPlans: res.plans,
        scanResult,
      });
      this.pruneAndPersistScanCache();
    }

    this.ctx.addLog(res.ok ? 'INFO' : 'WARN', '本地 STRM 核验', res.msg);
    this.ctx.persist();
    return scanResult;
  }

  getTaskState(): LibraryRectifyTaskState {
    const q = get115QueueStats();
    return {
      ...this.task,
      queueWaitHigh: q.highQueued,
      queueWaitNormal: q.normalQueued,
      backoffSec: q.backoffRemainingSec,
    };
  }

  buildCandidatePrediction(params: {
    tmdbId: number;
    mediaType: MediaType;
    title: string;
    originalTitle?: string;
    year: string;
    genres?: string[];
    region?: MediaRegion;
    overview?: string;
    categoryOverride?: MediaCategory | '';
  }): {
    predictedCategory: MediaCategory;
    predictedCategoryFolder: string;
    predictedSubCategory: string;
    canonicalShowDir: string;
    resolvedRegion: MediaRegion;
  } {
    const cfg = this.ctx.getConfig();
    const resolvedRegion = inferSmartRegion({
      region: params.region || '其他',
      title: params.title,
      alias: params.originalTitle || '',
      overview: params.overview || '',
    });
    const cls = classifyMediaCategory({
      mediaType: params.mediaType,
      genres: params.genres || [],
      region: resolvedRegion,
      categoryDirs: cfg.category_dirs,
      categoryOverride: params.categoryOverride,
      title: params.title,
      alias: params.originalTitle || '',
      overview: params.overview || '',
    });
    const hasRealId = params.tmdbId > 0 && params.tmdbId < 9000000;
    const canonicalShowDir = sanitizeFsSegment(
      `${params.title}${params.year ? ` (${params.year})` : ''}${hasRealId ? ` {tmdb-${params.tmdbId}}` : ''}`.trim()
    );
    return {
      predictedCategory: cls.category,
      predictedCategoryFolder: cls.categoryFolder,
      predictedSubCategory: cls.subCategory,
      canonicalShowDir,
      resolvedRegion,
    };
  }

  async searchMediaCandidates(
    rawQuery: string,
    kind: 'multi' | 'tv' | 'movie' = 'multi'
  ): Promise<{ ok: boolean; items: RectifyMediaCandidate[]; msg?: string }> {
    const cfg = this.ctx.getConfig();
    const secrets = this.ctx.getSecrets();
    const q = String(rawQuery || '').trim();
    const out: RectifyMediaCandidate[] = [];
    const seen = new Set<string>();

    const pushCandidate = (c: RectifyMediaCandidate) => {
      const key = `${c.media_type}:${c.tmdb_id}:${normalizeText(c.title)}:${c.year}`;
      if (seen.has(key)) return;
      seen.add(key);
      out.push(c);
    };

    const normQ = normalizeText(q);
    const idMatch = q.match(/^(?:#|tmdb[-:=]?)?(?:(tv|movie)[:/])?(\d{1,8})$/i);
    const directId = idMatch ? Number(idMatch[2]) : 0;
    const directTypeHint = idMatch?.[1]?.toLowerCase() as MediaType | undefined;

    for (const sub of this.ctx.getSubs()) {
      if (kind !== 'multi' && sub.media_type !== kind) continue;
      const displayTitle = sub.official || sub.title;
      const hay = `${displayTitle} ${sub.title} ${sub.alias || ''} ${sub.year || ''} ${sub.tmdb_id}`.toLowerCase();
      const matched =
        !q ||
        (directId > 0 && sub.tmdb_id === directId) ||
        hay.includes(q.toLowerCase()) ||
        (normQ.length >= 2 && normalizeText(hay).includes(normQ));
      if (!matched) continue;
      const pred = this.buildCandidatePrediction({
        tmdbId: sub.tmdb_id,
        mediaType: sub.media_type,
        title: displayTitle,
        originalTitle: sub.alias,
        year: sub.year || '',
        genres: sub.genres,
        region: sub.region,
        overview: sub.overview,
        categoryOverride: sub.category_override,
      });
      pushCandidate({
        tmdb_id: sub.tmdb_id,
        media_type: sub.media_type,
        title: displayTitle,
        original_title: sub.alias || undefined,
        year: sub.year || '',
        poster: sub.poster ? wrapPosterForWebProxy(sub.poster) : '',
        overview: sub.overview || '',
        genres: sub.genres || [],
        region: pred.resolvedRegion,
        source: 'sub',
        subId: sub.id,
        predictedCategory: pred.predictedCategory,
        predictedCategoryFolder: pred.predictedCategoryFolder,
        predictedSubCategory: pred.predictedSubCategory,
        canonicalShowDir: pred.canonicalShowDir,
      });
      if (!q && out.length >= 16) break;
    }

    if (!q) {
      return { ok: true, items: out };
    }

    const hasTmdb = Boolean(secrets.tmdb_api_key.trim());

    if (directId > 0 && hasTmdb) {
      const typesToCheck: MediaType[] =
        directTypeHint
          ? [directTypeHint]
          : kind === 'multi'
            ? ['tv', 'movie']
            : [kind];
      const details = await Promise.all(
        typesToCheck.map((mt) =>
          fetchTmdbDetail({
            base: cfg.tmdb_base || 'https://api.themoviedb.org/3',
            apiKey: secrets.tmdb_api_key,
            mediaType: mt,
            tmdbId: directId,
          })
        )
      );
      for (const dRes of details) {
        if (!dRes.ok || !dRes.item) continue;
        const d = dRes.item;
        const pred = this.buildCandidatePrediction({
          tmdbId: d.tmdb_id,
          mediaType: d.media_type,
          title: d.title,
          originalTitle: d.original_title,
          year: d.year,
          genres: d.genres,
          region: d.region,
          overview: d.overview,
        });
        pushCandidate({
          tmdb_id: d.tmdb_id,
          media_type: d.media_type,
          title: d.title,
          original_title: d.original_title,
          year: d.year,
          poster: d.poster ? wrapPosterForWebProxy(d.poster) : '',
          overview: d.overview,
          genres: d.genres || [],
          region: pred.resolvedRegion,
          vote: d.vote,
          source: 'tmdb',
          predictedCategory: pred.predictedCategory,
          predictedCategoryFolder: pred.predictedCategoryFolder,
          predictedSubCategory: pred.predictedSubCategory,
          canonicalShowDir: pred.canonicalShowDir,
        });
      }
    }

    if (hasTmdb && !directId) {
      const tmdbRes = await searchTmdb({
        base: cfg.tmdb_base || 'https://api.themoviedb.org/3',
        apiKey: secrets.tmdb_api_key,
        kw: q,
        kind,
      });
      if (tmdbRes.ok) {
        for (const it of tmdbRes.items.slice(0, 15)) {
          const pred = this.buildCandidatePrediction({
            tmdbId: it.tmdb_id,
            mediaType: it.media_type,
            title: it.title,
            originalTitle: it.original_title,
            year: it.year,
            genres: it.genres,
            region: it.region,
            overview: it.overview,
          });
          pushCandidate({
            tmdb_id: it.tmdb_id,
            media_type: it.media_type,
            title: it.title,
            original_title: it.original_title,
            year: it.year,
            poster: it.poster ? wrapPosterForWebProxy(it.poster) : '',
            overview: it.overview,
            genres: it.genres || [],
            region: pred.resolvedRegion,
            vote: it.vote,
            source: 'tmdb',
            predictedCategory: pred.predictedCategory,
            predictedCategoryFolder: pred.predictedCategoryFolder,
            predictedSubCategory: pred.predictedSubCategory,
            canonicalShowDir: pred.canonicalShowDir,
          });
        }
      }
    }

    if (!directId && (!hasTmdb || out.length < 3)) {
      const dom = await searchDomesticExternal({ kw: q, kind });
      if (dom.ok) {
        for (const it of dom.items.slice(0, 10)) {
          const pred = this.buildCandidatePrediction({
            tmdbId: it.tmdb_id,
            mediaType: it.media_type,
            title: it.title,
            originalTitle: it.original_title,
            year: it.year,
            genres: it.genres,
            region: it.region,
            overview: it.overview,
          });
          pushCandidate({
            tmdb_id: it.tmdb_id,
            media_type: it.media_type,
            title: it.title,
            original_title: it.original_title,
            year: it.year,
            poster: it.poster ? wrapPosterForWebProxy(it.poster) : '',
            overview: it.overview,
            genres: it.genres || [],
            region: pred.resolvedRegion,
            vote: it.vote,
            source: 'domestic',
            predictedCategory: pred.predictedCategory,
            predictedCategoryFolder: pred.predictedCategoryFolder,
            predictedSubCategory: pred.predictedSubCategory,
            canonicalShowDir: pred.canonicalShowDir,
          });
        }
      }
    }

    return { ok: true, items: out.slice(0, 24) };
  }

  private async resolveAuthoritativeManualMedia(params: {
    tmdbId: number;
    mediaType: MediaType;
    title?: string;
    originalTitle?: string;
    year?: string;
    genres?: string[];
    region?: MediaRegion;
    poster?: string;
    overview?: string;
  }): Promise<{
    tmdbId: number;
    mediaType: MediaType;
    title: string;
    originalTitle: string;
    year: string;
    genres: string[];
    region: MediaRegion;
    poster: string;
    overview: string;
    categoryOverride?: MediaCategory | '';
    seasonMap?: Subscription['season_map'];
    sourceLabel: string;
  }> {
    const cfg = this.ctx.getConfig();
    const secrets = this.ctx.getSecrets();
    const mediaType: MediaType = params.mediaType === 'movie' ? 'movie' : 'tv';
    const tmdbId = Number(params.tmdbId || 0);
    const matchingSub =
      tmdbId > 0
        ? this.ctx.getSubs().find((s) => s.tmdb_id === tmdbId && s.media_type === mediaType)
        : undefined;

    let title = String(params.title || matchingSub?.official || matchingSub?.title || '').trim();
    let originalTitle = String(params.originalTitle || matchingSub?.alias || '').trim();
    let year = String(params.year || matchingSub?.year || '').trim();
    let genres =
      Array.isArray(params.genres) && params.genres.length > 0
        ? params.genres
        : matchingSub?.genres || [];
    let region: MediaRegion = params.region || matchingSub?.region || '其他';
    let poster = String(params.poster || matchingSub?.poster || '').trim();
    let overview = String(params.overview || matchingSub?.overview || '').trim();
    let seasonMap = matchingSub?.season_map;
    let sourceLabel = matchingSub
      ? `手动选片（订阅 #${matchingSub.id}）`
      : tmdbId > 0 && tmdbId < 9000000
        ? `手动选片（TMDB #${tmdbId}）`
        : '手动选片';

    if (tmdbId > 0 && tmdbId < 9000000 && secrets.tmdb_api_key.trim()) {
      const dRes = await fetchTmdbDetail({
        base: cfg.tmdb_base || 'https://api.themoviedb.org/3',
        apiKey: secrets.tmdb_api_key,
        mediaType,
        tmdbId,
      });
      if (dRes.ok && dRes.item) {
        const d = dRes.item;
        title = d.title || title;
        originalTitle = d.original_title || originalTitle;
        year = d.year || year;
        if (d.genres && d.genres.length > 0) genres = d.genres;
        if (d.region && d.region !== '其他') region = d.region;
        poster = d.poster || poster;
        overview = d.overview || overview;
        if (d.season_map && d.season_map.length > 0) seasonMap = d.season_map;
        sourceLabel = `手动选片（TMDB ${mediaType === 'movie' ? '电影' : '剧集'} #${tmdbId}）`;
      }
    }

    region = inferSmartRegion({ region, title, alias: originalTitle, overview });
    return {
      tmdbId,
      mediaType,
      title,
      originalTitle,
      year,
      genres,
      region,
      poster,
      overview,
      categoryOverride: matchingSub?.category_override,
      seasonMap,
      sourceLabel,
    };
  }

  async overrideItem(params: {
    scanId: string;
    itemId: string;
    tmdbId: number;
    mediaType: MediaType;
    title?: string;
    originalTitle?: string;
    year?: string;
    genres?: string[];
    region?: MediaRegion;
    poster?: string;
    overview?: string;
    seasonNumber?: number;
  }): Promise<{
    ok: boolean;
    item?: LibraryRectifyItem;
    scanResult?: LibraryRectifyScanResult;
    msg: string;
  }> {
    const cfg = this.ctx.getConfig();
    const scanId = String(params.scanId || '').trim();
    const itemId = String(params.itemId || '').trim();
    const cached = this.scanCache.get(scanId);
    if (!cached) {
      return { ok: false, msg: '当前扫描缓存已过期，请重新扫描后再手动选片' };
    }
    const idx = cached.items.findIndex((x) => x.id === itemId);
    if (idx < 0) {
      return { ok: false, msg: '未找到对应的待矫正条目' };
    }

    const item = cached.items[idx];
    const meta = await this.resolveAuthoritativeManualMedia(params);
    if (!meta.title) {
      return { ok: false, msg: '未能确定目标片名，请重新选择有效影片' };
    }

    const pred = this.buildCandidatePrediction({
      tmdbId: meta.tmdbId,
      mediaType: meta.mediaType,
      title: meta.title,
      originalTitle: meta.originalTitle,
      year: meta.year,
      genres: meta.genres,
      region: meta.region,
      overview: meta.overview,
      categoryOverride: meta.categoryOverride,
    });
    const seasonOverride =
      typeof params.seasonNumber === 'number' &&
      Number.isInteger(params.seasonNumber) &&
      params.seasonNumber >= 0 &&
      params.seasonNumber <= 99
        ? params.seasonNumber
        : undefined;

    const customReplaceRules = parseWordsReplaceText(this.ctx.getWordsReplaceText()).rows;
    const libRootSegs = splitCloudPathSegments(cfg.library_root_path || '/媒体库');

    const applySeasonOverrideToNaming = (
      ev: ReturnType<typeof evaluateMatchAndNaming>
    ): { seasonDir: string | null; formattedFile: string } => {
      let seasonDir = ev.season_dir;
      let formattedFile = ev.formatted_file;
      if (meta.mediaType === 'tv' && seasonOverride !== undefined) {
        const sPad = String(seasonOverride).padStart(2, '0');
        seasonDir = `Season ${sPad}`;
        if (/S\d{1,2}E\d{1,4}/i.test(formattedFile)) {
          formattedFile = formattedFile.replace(/S\d{1,2}(E\d{1,4})/i, `S${sPad}$1`);
        }
      }
      return { seasonDir, formattedFile };
    };

    const overrideBadge = {
      tmdbId: meta.tmdbId,
      mediaType: meta.mediaType,
      title: meta.title,
      originalTitle: meta.originalTitle || undefined,
      year: meta.year,
      category: pred.predictedCategory,
      subCategory: pred.predictedSubCategory,
      poster: meta.poster ? wrapPosterForWebProxy(meta.poster) : undefined,
      seasonNumber: seasonOverride,
    };

    if (cached.scope === 'local_strm') {
      const plan = cached.localPlans?.[itemId];
      if (!plan) return { ok: false, msg: '该条目没有可修改的本地执行计划' };
      const targetShowRel = [
        sanitizeFsSegment(pred.predictedCategoryFolder),
        sanitizeFsSegment(pred.predictedSubCategory),
        pred.canonicalShowDir,
      ].join('/');

      if (plan.op === 'local_move_dir' || plan.op === 'local_merge_dir') {
        cached.localPlans![itemId] = {
          op: 'local_move_dir',
          srcRelDir: plan.srcRelDir,
          dstRelDir: targetShowRel,
        };
        const updated: LibraryRectifyItem = {
          ...item,
          kind: 'misclassified_dir',
          title: `${meta.title}${meta.year ? ` (${meta.year})` : ''}`,
          targetPath: `/${targetShowRel}`,
          actionLabel: '手动指定迁移',
          reason: `已由人工指定归属「${meta.title}${meta.year ? ` (${meta.year})` : ''}」（${meta.sourceLabel}）→「${pred.predictedCategoryFolder}/${pred.predictedSubCategory}」`,
          selectedByDefault: true,
          canManualPick: true,
          manualOverride: overrideBadge,
        };
        cached.items[idx] = updated;
      } else if (
        plan.op === 'local_move_file' ||
        (plan.op === 'local_delete_files' && plan.relFiles.length === 1)
      ) {
        const srcRelFile = plan.op === 'local_move_file' ? plan.srcRelFile : plan.relFiles[0];
        const baseName = path.posix.basename(srcRelFile);
        const pseudoVideo = baseName.replace(/\.strm$/i, '.mkv');
        const ev = evaluateMatchAndNaming({
          subTitle: meta.title,
          alias: meta.originalTitle,
          subYear: meta.year,
          tmdbId: meta.tmdbId,
          mediaType: meta.mediaType,
          genres: meta.genres,
          region: meta.region,
          categoryOverride: meta.categoryOverride,
          overview: meta.overview,
          categoryDirs: cfg.category_dirs,
          note: pseudoVideo,
          fileNameOnly: pseudoVideo,
          seasonMap: meta.seasonMap,
          ext: 'mkv',
          customReplaceRules,
        });
        const { seasonDir, formattedFile } = applySeasonOverrideToNaming(ev);
        const dstSegs = [
          sanitizeFsSegment(pred.predictedCategoryFolder),
          sanitizeFsSegment(pred.predictedSubCategory),
          pred.canonicalShowDir,
        ];
        if (seasonDir) dstSegs.push(seasonDir);
        const rootResolved = path.resolve(cfg.strm_dir || path.resolve(process.cwd(), 'data', 'strm'));
        const dstStrmAbs = resolveSafeStrmPath(rootResolved, dstSegs, formattedFile);
        const dstRelFile = path.relative(rootResolved, dstStrmAbs).split(path.sep).join('/');
        cached.localPlans![itemId] = {
          op: 'local_move_file',
          srcRelFile,
          dstRelFile,
        };
        const updated: LibraryRectifyItem = {
          ...item,
          title: baseName,
          targetPath: `/${dstRelFile}`,
          actionLabel: '手动指定归档 STRM',
          reason: `已由人工指定归属「${meta.title}${meta.year ? ` (${meta.year})` : ''}」（${meta.sourceLabel}），将迁移并规范命名`,
          selectedByDefault: true,
          canManualPick: true,
          manualOverride: overrideBadge,
        };
        cached.items[idx] = updated;
      } else {
        return { ok: false, msg: '该类型条目不支持手动选片重定向' };
      }
    } else {
      const plan = cached.plans[itemId];
      if (!plan) return { ok: false, msg: '该条目没有可修改的 115 执行计划' };

      if (plan.op === 'move_or_merge_dir') {
        cached.plans[itemId] = {
          ...plan,
          targetSubCatSegments: [pred.predictedCategoryFolder, pred.predictedSubCategory],
          canonicalShowDir: pred.canonicalShowDir,
        };
        const targetPath = `/${[...libRootSegs, pred.predictedCategoryFolder, pred.predictedSubCategory, pred.canonicalShowDir].join('/')}`;
        cached.items[idx] = {
          ...item,
          kind: 'misclassified_dir',
          title: `${meta.title}${meta.year ? ` (${meta.year})` : ''}`,
          targetPath,
          actionLabel: '手动指定归档',
          reason: `已由人工指定归属「${meta.title}${meta.year ? ` (${meta.year})` : ''}」（${meta.sourceLabel}）→「${pred.predictedCategoryFolder}/${pred.predictedSubCategory}」`,
          selectedByDefault: true,
          canManualPick: true,
          manualOverride: overrideBadge,
        };
      } else if (plan.op === 'merge_dup_dir') {
        cached.plans[itemId] = {
          op: 'move_or_merge_dir',
          fid: plan.srcCid,
          parentCid: plan.parentCid,
          currentName: item.title,
          targetSubCatSegments: [pred.predictedCategoryFolder, pred.predictedSubCategory],
          canonicalShowDir: pred.canonicalShowDir,
        };
        const targetPath = `/${[...libRootSegs, pred.predictedCategoryFolder, pred.predictedSubCategory, pred.canonicalShowDir].join('/')}`;
        cached.items[idx] = {
          ...item,
          kind: 'misclassified_dir',
          title: `${meta.title}${meta.year ? ` (${meta.year})` : ''}`,
          targetPath,
          actionLabel: '手动指定归档',
          reason: `已由人工指定归属「${meta.title}${meta.year ? ` (${meta.year})` : ''}」（${meta.sourceLabel}）→「${pred.predictedCategoryFolder}/${pred.predictedSubCategory}」`,
          selectedByDefault: true,
          canManualPick: true,
          manualOverride: overrideBadge,
        };
      } else if (
        plan.op === 'route_video_to_sub' ||
        (plan.op === 'trash_files' && item.kind === 'mixed_wrong_video' && plan.parentCid)
      ) {
        const primaryFid = plan.fids[0];
        const parentCid = plan.op === 'route_video_to_sub' ? plan.parentCid : plan.parentCid!;
        const origFileName =
          plan.op === 'trash_files' && plan.primaryFileName
            ? plan.primaryFileName
            : path.posix.basename(item.currentPath) || item.title;
        const ext = origFileName.match(/(\.[A-Za-z0-9]{2,5})$/)?.[1] || '.mkv';
        const ev = evaluateMatchAndNaming({
          subTitle: meta.title,
          alias: meta.originalTitle,
          subYear: meta.year,
          tmdbId: meta.tmdbId,
          mediaType: meta.mediaType,
          genres: meta.genres,
          region: meta.region,
          categoryOverride: meta.categoryOverride,
          overview: meta.overview,
          categoryDirs: cfg.category_dirs,
          note: origFileName,
          fileNameOnly: origFileName,
          seasonMap: meta.seasonMap,
          ext: ext.replace(/^\./, ''),
          customReplaceRules,
        });
        const { seasonDir, formattedFile } = applySeasonOverrideToNaming(ev);
        const targetSegments = [
          pred.predictedCategoryFolder,
          pred.predictedSubCategory,
          pred.canonicalShowDir,
        ];
        if (seasonDir) targetSegments.push(seasonDir);

        const renames: Array<{ fid: string; newName: string }> = [];
        if (primaryFid && formattedFile !== origFileName) {
          renames.push({ fid: primaryFid, newName: formattedFile });
        }
        if (plan.op === 'route_video_to_sub' && plan.renames.length > 0) {
          const newStem = formattedFile.replace(/\.[A-Za-z0-9]{2,5}$/, '');
          for (const oldR of plan.renames) {
            if (oldR.fid === primaryFid) continue;
            const subExtMatch = oldR.newName.match(
              /(\.[^.]+(?:\.(?:ass|srt|ssa|sub|sup|vtt))|\.(?:ass|srt|ssa|sub|sup|vtt))$/i
            );
            if (subExtMatch) {
              renames.push({ fid: oldR.fid, newName: `${newStem}${subExtMatch[1]}` });
            }
          }
        }

        cached.plans[itemId] = {
          op: 'route_video_to_sub',
          fids: plan.fids,
          parentCid,
          renames,
          targetSegments,
        };
        const targetPath = `/${[...libRootSegs, ...targetSegments, formattedFile].join('/')}`;
        cached.items[idx] = {
          ...item,
          title: origFileName,
          targetPath,
          actionLabel: '手动指定归档',
          reason: `已由人工指定归属「${meta.title}${meta.year ? ` (${meta.year})` : ''}」（${meta.sourceLabel}），将规范重命名并迁移`,
          selectedByDefault: true,
          canManualPick: true,
          manualOverride: overrideBadge,
        };
      } else {
        return { ok: false, msg: '该类型条目不支持手动选片重定向' };
      }
    }

    if (this.task.scanResult && this.task.scanResult.scanId === scanId) {
      this.task.scanResult = {
        ...this.task.scanResult,
        items: [...cached.items],
      };
      cached.scanResult = this.task.scanResult;
    }
    this.saveScanCacheToDb();

    const updatedItem = cached.items[idx];
    this.ctx.addLog(
      'INFO',
      '手动选片矫正',
      `已将「${item.currentPath}」的目标手动指定为《${meta.title}${meta.year ? ` (${meta.year})` : ''}》→ ${updatedItem.targetPath}`
    );
    return {
      ok: true,
      item: updatedItem,
      scanResult: this.task.scanResult,
      msg: `已将目标指定为《${meta.title}${meta.year ? ` (${meta.year})` : ''}》`,
    };
  }

  async addManualItem(params: {
    scope: 'cloud_115' | 'local_strm';
    scanId?: string;
    folderCid?: string;
    parentCid?: string;
    folderPath: string;
    tmdbId: number;
    mediaType: MediaType;
    title?: string;
    originalTitle?: string;
    year?: string;
    genres?: string[];
    region?: MediaRegion;
    poster?: string;
    overview?: string;
    findingId?: string;
    findingEntityKey?: string;
  }): Promise<{
    ok: boolean;
    scanId?: string;
    item?: LibraryRectifyItem;
    scanResult?: LibraryRectifyScanResult;
    msg: string;
  }> {
    const cfg = this.ctx.getConfig();
    const scope: 'cloud_115' | 'local_strm' = params.scope === 'local_strm' ? 'local_strm' : 'cloud_115';
    const rawFolderPath = String(params.folderPath || '').trim();
    if (!rawFolderPath) {
      return { ok: false, msg: '请先选择需要手动矫正的目录' };
    }

    const meta = await this.resolveAuthoritativeManualMedia(params);
    if (!meta.title) {
      return { ok: false, msg: '请选择有效的目标影片' };
    }

    const pred = this.buildCandidatePrediction({
      tmdbId: meta.tmdbId,
      mediaType: meta.mediaType,
      title: meta.title,
      originalTitle: meta.originalTitle,
      year: meta.year,
      genres: meta.genres,
      region: meta.region,
      overview: meta.overview,
      categoryOverride: meta.categoryOverride,
    });

    const overrideBadge = {
      tmdbId: meta.tmdbId,
      mediaType: meta.mediaType,
      title: meta.title,
      originalTitle: meta.originalTitle || undefined,
      year: meta.year,
      category: pred.predictedCategory,
      subCategory: pred.predictedSubCategory,
      poster: meta.poster ? wrapPosterForWebProxy(meta.poster) : undefined,
    };

    const libRootSegs = splitCloudPathSegments(cfg.library_root_path || '/媒体库');
    const findingId = String(params.findingId || '').trim() || undefined;
    const findingEntityKey = String(params.findingEntityKey || '').trim() || undefined;
    let itemId = `mrect_${Date.now()}_${crypto.randomBytes(2).toString('hex')}`;
    let newItem: LibraryRectifyItem;
    let cloudPlan: LibraryRectifyExecPlan | undefined;
    let localPlan: LocalStrmRectifyExecPlan | undefined;

    if (scope === 'cloud_115') {
      const folderCid = String(params.folderCid || '').trim();
      const parentCid = String(params.parentCid || '0').trim() || '0';
      if (!folderCid || folderCid === '0') {
        return { ok: false, msg: '不能直接移动 115 根目录，请选择具体的影视目录' };
      }
      const protectedCids = this.ctx.getProtected115Cids();
      if (protectedCids.has(folderCid)) {
        return { ok: false, msg: '安全保护：所选目录为媒体库根目录或系统分类目录，禁止直接移动' };
      }
      const segs = splitCloudPathSegments(rawFolderPath);
      const currentName = segs[segs.length - 1] || rawFolderPath;
      const currentPath = segs.length > 0 ? `/${segs.join('/')}` : rawFolderPath;
      const targetPath = `/${[...libRootSegs, pred.predictedCategoryFolder, pred.predictedSubCategory, pred.canonicalShowDir].join('/')}`;
      cloudPlan = {
        op: 'move_or_merge_dir',
        fid: folderCid,
        parentCid,
        currentName,
        targetSubCatSegments: [pred.predictedCategoryFolder, pred.predictedSubCategory],
        canonicalShowDir: pred.canonicalShowDir,
      };
      newItem = {
        id: itemId,
        kind: 'misclassified_dir',
        severity: 'high',
        title: `${meta.title}${meta.year ? ` (${meta.year})` : ''}`,
        currentPath,
        targetPath,
        actionLabel: '手动指定归档',
        reason: `人工手动指定目录「${currentName}」归属《${meta.title}${meta.year ? ` (${meta.year})` : ''}》（${meta.sourceLabel}）→「${pred.predictedCategoryFolder}/${pred.predictedSubCategory}」`,
        selectedByDefault: true,
        canManualPick: true,
        isManualAdded: true,
        manualOverride: overrideBadge,
        ...(findingId ? { findingId } : {}),
        ...(findingEntityKey ? { findingEntityKey } : {}),
      };
    } else {
      const rootResolved = path.resolve(cfg.strm_dir || path.resolve(process.cwd(), 'data', 'strm'));
      const cleanRel = rawFolderPath.replace(/\\/g, '/').replace(/^\/+/, '').replace(/\/+$/, '');
      if (!cleanRel || cleanRel.includes('..')) {
        return { ok: false, msg: '本地 STRM 目录路径非法或存在越界风险' };
      }
      const relParts = cleanRel.split('/').filter(Boolean);
      if (relParts.length < 2) {
        return {
          ok: false,
          msg: '安全保护：不能移动 STRM 根目录或一级分类目录，请填写具体影片目录（如 动漫/日本动漫/海贼王）',
        };
      }
      const absDir = path.resolve(rootResolved, cleanRel);
      if (!absDir.startsWith(rootResolved + path.sep)) {
        return { ok: false, msg: '安全保护：路径越界，已拦截' };
      }
      if (!fs.existsSync(absDir) || !fs.statSync(absDir).isDirectory()) {
        return { ok: false, msg: `本地 STRM 目录不存在：/${cleanRel}` };
      }
      const targetRelDir = [
        sanitizeFsSegment(pred.predictedCategoryFolder),
        sanitizeFsSegment(pred.predictedSubCategory),
        pred.canonicalShowDir,
      ].join('/');
      localPlan = {
        op: 'local_move_dir',
        srcRelDir: cleanRel,
        dstRelDir: targetRelDir,
      };
      newItem = {
        id: itemId,
        kind: 'misclassified_dir',
        severity: 'high',
        title: `${meta.title}${meta.year ? ` (${meta.year})` : ''}`,
        currentPath: `/${cleanRel}`,
        targetPath: `/${targetRelDir}`,
        actionLabel: '手动指定迁移',
        reason: `人工手动指定本地目录「${relParts[relParts.length - 1]}」归属《${meta.title}${meta.year ? ` (${meta.year})` : ''}》（${meta.sourceLabel}）→「${pred.predictedCategoryFolder}/${pred.predictedSubCategory}」`,
        selectedByDefault: true,
        canManualPick: true,
        isManualAdded: true,
        manualOverride: overrideBadge,
        ...(findingId ? { findingId } : {}),
        ...(findingEntityKey ? { findingEntityKey } : {}),
      };
    }

    let targetScanId = String(params.scanId || '').trim();
    let cached = targetScanId ? this.scanCache.get(targetScanId) : undefined;
    if (!cached && !targetScanId && this.task.scanResult?.scanId) {
      const activeCached = this.scanCache.get(this.task.scanResult.scanId);
      if (activeCached && activeCached.scope === scope) {
        targetScanId = this.task.scanResult.scanId;
        cached = activeCached;
      }
    }
    if (!cached || cached.scope !== scope) {
      targetScanId = `mscan_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
      cached = {
        createdAt: Date.now(),
        scope,
        items: [],
        plans: {},
        localPlans: scope === 'local_strm' ? {} : undefined,
      };
      this.scanCache.set(targetScanId, cached);
    }

    const newNormShowPath = this.normalizeShowPathForAuditMatch(newItem.currentPath, {
      libraryRootPath: cfg.library_root_path,
      strmDir: cfg.strm_dir,
    });
    const dupIdx = cached.items.findIndex((x) => {
      if (findingId && x.findingId && x.findingId === findingId) return true;
      if (scope === 'cloud_115' && cloudPlan?.op === 'move_or_merge_dir') {
        const existingPlan = cached!.plans[x.id];
        if (existingPlan?.op === 'move_or_merge_dir' && existingPlan.fid === cloudPlan.fid) {
          return true;
        }
      }
      if (x.currentPath.toLowerCase() === newItem.currentPath.toLowerCase()) return true;
      if (newNormShowPath) {
        const isExistingDirPlan =
          scope === 'cloud_115'
            ? cached!.plans[x.id]?.op === 'move_or_merge_dir'
            : cached!.localPlans?.[x.id]?.op === 'local_move_dir';
        if (isExistingDirPlan) {
          const xNorm = this.normalizeShowPathForAuditMatch(x.currentPath, {
            libraryRootPath: cfg.library_root_path,
            strmDir: cfg.strm_dir,
          });
          if (xNorm && xNorm === newNormShowPath) return true;
        }
      }
      return false;
    });
    if (dupIdx >= 0) {
      const existing = cached.items[dupIdx];
      itemId = existing.id;
      newItem.id = existing.id;
      if (!newItem.findingId && existing.findingId) newItem.findingId = existing.findingId;
      if (!newItem.findingEntityKey && existing.findingEntityKey) {
        newItem.findingEntityKey = existing.findingEntityKey;
      }
      cached.items[dupIdx] = newItem;
    } else {
      cached.items.unshift(newItem);
    }

    if (scope === 'cloud_115' && cloudPlan) {
      cached.plans[itemId] = cloudPlan;
    } else if (scope === 'local_strm' && localPlan) {
      if (!cached.localPlans) cached.localPlans = {};
      cached.localPlans[itemId] = localPlan;
    }

    const baseScanResult: LibraryRectifyScanResult =
      this.task.scanResult && this.task.scanResult.scanId === targetScanId
        ? {
            ...this.task.scanResult,
            items: [...cached.items],
          }
        : {
            ok: true,
            scanId: targetScanId,
            scope,
            scannedRoots: [
              {
                cid: scope === 'cloud_115' ? String(params.folderCid || '0') : 'local_strm',
                path: newItem.currentPath,
              },
            ],
            scannedDirs: 1,
            scannedShows: cached.items.length,
            scannedVideos: 0,
            items: [...cached.items],
            msg: `已手动加入 ${cached.items.length} 项待矫正条目，请核对目标路径后执行矫正`,
          };

    cached.scanResult = baseScanResult;
    this.task.scanResult = baseScanResult;
    this.task.foundIssues = cached.items.length;
    this.task.updatedAt = nowSec();
    if (this.task.phase === 'idle') {
      this.task.phase = 'done';
      this.task.stageLabel = '已就绪（手动选片）';
    }
    this.pruneAndPersistScanCache();

    this.ctx.addLog(
      'INFO',
      '手动选片矫正',
      `已手动添加目录矫正：「${newItem.currentPath}」→「${newItem.targetPath}」`
    );
    return {
      ok: true,
      scanId: targetScanId,
      item: newItem,
      scanResult: baseScanResult,
      msg: `已加入矫正列表：将迁移至《${meta.title}${meta.year ? ` (${meta.year})` : ''}》`,
    };
  }

  cancelTask(): { ok: boolean; msg: string; task: LibraryRectifyTaskState } {
    if (this.task.phase !== 'scanning') {
      return { ok: false, msg: '当前没有正在进行的扫描任务', task: this.getTaskState() };
    }
    this.cancelRequested = true;
    this.task.stageLabel = '正在安全停止扫描并保留已检出结果…';
    this.task.updatedAt = nowSec();
    this.task.recentEvents = [
      { ts: nowSec(), text: '用户请求停止扫描，等待当前目录读取完成后收敛' },
      ...this.task.recentEvents,
    ].slice(0, 8);
    return { ok: true, msg: '已发送停止信号，正在保留已检出的条目…', task: this.getTaskState() };
  }

  startScan(
    targetRoots?: LibraryRectifyTargetRoot[],
    scope: 'cloud_115' | 'local_strm' = 'cloud_115',
    onlyLocalRelDirs?: string[],
    targetShow?: LibraryRectifyTargetShow
  ): {
    ok: boolean;
    started: boolean;
    msg: string;
    task: LibraryRectifyTaskState;
  } {
    if (this.task.phase === 'scanning' || this.task.phase === 'applying') {
      return {
        ok: true,
        started: false,
        msg: '已有高优先级扫描/矫正任务正在执行，已为你同步实时进度',
        task: this.getTaskState(),
      };
    }
    const cfg = this.ctx.getConfig();
    const now = nowSec();
    const jobId = `rjob_${Date.now()}_${crypto.randomBytes(2).toString('hex')}`;
    const isLocal = scope === 'local_strm';
    const mode: 'full' | 'multi' | 'local_strm' = isLocal
      ? 'local_strm'
      : targetRoots && targetRoots.length > 0
        ? 'multi'
        : 'full';
    const q = get115QueueStats();
    this.cancelRequested = false;
    this.task = {
      phase: 'scanning',
      jobId,
      mode,
      targetShow,
      startedAt: now,
      updatedAt: now,
      stageLabel: isLocal
        ? onlyLocalRelDirs && onlyLocalRelDirs.length > 0
          ? '正在扫描单剧本地 STRM 目录…'
          : '正在扫描本地 STRM 磁盘目录…'
        : q.backoffRemainingSec > 0
          ? `115 风控冷却中（剩余 ${q.backoffRemainingSec}s）`
          : '高优先级插队就绪 · 正在连接 115',
      currentPath: isLocal
        ? onlyLocalRelDirs?.[0]
          ? `/${onlyLocalRelDirs[0]}`
          : cfg.strm_dir || '/data/strm'
        : targetRoots?.[0]?.path || cfg.library_root_path || '/媒体库',
      scannedDirs: 0,
      scannedShows: 0,
      scannedVideos: 0,
      foundIssues: 0,
      appliedDone: 0,
      appliedTotal: 0,
      appliedSucceeded: 0,
      appliedFailed: 0,
      queueWaitHigh: q.highQueued,
      queueWaitNormal: q.normalQueued,
      backoffSec: isLocal ? 0 : q.backoffRemainingSec,
      recentEvents: [
        {
          ts: now,
          text: isLocal
            ? onlyLocalRelDirs && onlyLocalRelDirs.length > 0
              ? `已启动单剧本地 STRM 核验（${onlyLocalRelDirs.map((d) => `/${d}`).join('、')}）`
              : `已启动本地 STRM 只读核验（零 115 接口消耗，扫描目录：${cfg.strm_dir || 'data/strm'}）`
            : mode === 'multi'
              ? `已受理高优先级定向扫描（${targetRoots!.length} 个路径），优先于后台轮询执行`
              : '已受理高优先级全库只读扫描，优先于后台轮询执行',
        },
      ],
      scanResult: undefined,
      applyResult: undefined,
      errorMsg: undefined,
    };

    const runPromise = isLocal
      ? this.scanLibraryRectifyLocalStrm(onlyLocalRelDirs, targetShow)
      : this.scanLibraryRectify115(targetRoots, targetShow);

    void runPromise
      .then((scanResult) => {
        const doneAt = nowSec();
        this.task.updatedAt = doneAt;
        this.task.scanResult = scanResult;
        this.task.scannedDirs = scanResult.scannedDirs;
        this.task.scannedShows = scanResult.scannedShows;
        this.task.scannedVideos = scanResult.scannedVideos;
        this.task.foundIssues = scanResult.items.length;
        this.task.phase = this.cancelRequested
          ? 'cancelled'
          : scanResult.ok
            ? 'done'
            : 'error';
        this.task.stageLabel = scanResult.ok ? '扫描完成' : '扫描失败';
        this.task.errorMsg = scanResult.ok ? undefined : scanResult.msg;
        this.task.recentEvents = [
          { ts: doneAt, text: scanResult.msg },
          ...this.task.recentEvents,
        ].slice(0, 8);
      })
      .catch((err) => {
        const doneAt = nowSec();
        this.task.phase = 'error';
        this.task.updatedAt = doneAt;
        this.task.stageLabel = '扫描异常';
        this.task.errorMsg = (err as Error).message || '未知扫描错误';
      });

    return {
      ok: true,
      started: true,
      msg: isLocal
        ? '已启动本地 STRM 磁盘核验，正在逐目录检查…'
        : '已受理高优先级扫描任务，正在实时读取 115 目录…',
      task: this.getTaskState(),
    };
  }

  /**
   * One-click single-show rectification scan triggered directly from a Subscription card,
   * Media Library item, or Detail Modal — auto-locates the show's folder(s) without manual browsing.
   */
  async startShowRectifyScan(params: {
    tmdbId: number;
    mediaType: MediaType;
    title: string;
    year?: string;
    scope?: 'cloud_115' | 'local_strm';
  }): Promise<{
    ok: boolean;
    started: boolean;
    scope: 'cloud_115' | 'local_strm';
    matchedPaths: string[];
    msg: string;
    task: LibraryRectifyTaskState;
  }> {
    if (this.task.phase === 'scanning' || this.task.phase === 'applying') {
      return {
        ok: true,
        started: false,
        scope: this.task.mode === 'local_strm' ? 'local_strm' : 'cloud_115',
        matchedPaths: [],
        msg: '已有扫描或矫正任务正在执行，已切换查看实时进度',
        task: this.getTaskState(),
      };
    }

    const cfg = this.ctx.getConfig();
    const secrets = this.ctx.getSecrets();
    const sub = this.ctx
      .getSubs()
      .find(
        (s) =>
          (params.tmdbId > 0 && s.tmdb_id === params.tmdbId && s.media_type === params.mediaType) ||
          (params.title &&
            normalizeText(s.official || s.title) === normalizeText(params.title) &&
            s.media_type === params.mediaType)
      );
    const title = (sub?.official || sub?.title || params.title || '').trim();
    const normTitle = normalizeText(title);
    const aliasNorms = (sub?.alias || '')
      .split(/[,，/|]+/)
      .map((a) => normalizeText(a))
      .filter((a) => a.length >= 2);
    const tmdbId = params.tmdbId || sub?.tmdb_id || 0;

    const folderMatchesShow = (dirName: string): boolean => {
      if (tmdbId > 0 && tmdbId < 9000000) {
        const m = dirName.match(/[\[{]tmdb(?:id)?[-=](\d+)[\]}]/i);
        if (m && Number(m[1]) === tmdbId) return true;
      }
      const stripped = dirName
        .replace(/[\[{]tmdb(?:id)?[-=]\d+[\]}]/gi, '')
        .replace(/[（(](19[5-9]\d|20[0-3]\d)[)）]/g, '')
        .replace(/(?:\s*[（(]\d{1,2}[)）])+$/g, '')
        .trim();
      const nf = normalizeText(stripped);
      if (!nf) return false;
      if (normTitle && (nf === normTitle || (normTitle.length >= 2 && nf.startsWith(normTitle)))) {
        return true;
      }
      return aliasNorms.some((a) => nf === a);
    };

    const targetShow: LibraryRectifyTargetShow = {
      tmdbId,
      mediaType: params.mediaType,
      title: title || params.title || `TMDB #${tmdbId}`,
      year: sub?.year || params.year || '',
    };

    const hasCookie = Boolean(secrets.cookie115.trim());
    const effectiveScope: 'cloud_115' | 'local_strm' =
      params.scope === 'local_strm' || !hasCookie ? 'local_strm' : 'cloud_115';

    // Branch 1: Local STRM single-show lookup
    if (effectiveScope === 'local_strm') {
      const rootResolved = path.resolve(cfg.strm_dir || path.resolve(process.cwd(), 'data', 'strm'));
      const matchedRelDirs: string[] = [];
      if (fs.existsSync(rootResolved)) {
        const walkFind = (absDir: string, relSegs: string[], depth: number) => {
          if (depth > 3 || matchedRelDirs.length >= 8) return;
          let ents: fs.Dirent[];
          try {
            ents = fs.readdirSync(absDir, { withFileTypes: true });
          } catch {
            return;
          }
          for (const ent of ents) {
            if (!ent.isDirectory() || ent.name.startsWith('.')) continue;
            const nextRel = [...relSegs, ent.name];
            if (depth >= 1 && folderMatchesShow(ent.name)) {
              matchedRelDirs.push(nextRel.join('/'));
              continue;
            }
            if (depth < 3) {
              walkFind(path.join(absDir, ent.name), nextRel, depth + 1);
            }
          }
        };
        walkFind(rootResolved, [], 0);
      }

      if (matchedRelDirs.length === 0) {
        return {
          ok: false,
          started: false,
          scope: 'local_strm',
          matchedPaths: [],
          msg: `在本地 STRM 目录中未找到《${title || `TMDB #${tmdbId}`}》的对应文件夹`,
          task: this.getTaskState(),
        };
      }
      const started = this.startScan(undefined, 'local_strm', matchedRelDirs, targetShow);
      return {
        ok: started.ok,
        started: started.started,
        scope: 'local_strm',
        matchedPaths: matchedRelDirs.map((d) => `/${d}`),
        msg: `已定位《${title}》本地目录（${matchedRelDirs.length} 处）并启动单剧纠错扫描`,
        task: started.task,
      };
    }

    // Branch 2: 115 Cloud single-show lookup (checks predicted partition first, then remaining partitions)
    const libRootCid = cfg.library_root_cid || '0';
    const libRootSegs = splitCloudPathSegments(cfg.library_root_path || '/媒体库');
    const matchedRoots: LibraryRectifyTargetRoot[] = [];
    const seenCids = new Set<string>();

    const pred = this.buildCandidatePrediction({
      tmdbId,
      mediaType: params.mediaType,
      title: title || `TMDB #${tmdbId}`,
      originalTitle: sub?.alias,
      year: sub?.year || params.year || '',
      genres: sub?.genres,
      region: sub?.region,
      overview: sub?.overview,
      categoryOverride: sub?.category_override,
    });

    const addMatch = (cid: string, segs: string[]) => {
      if (seenCids.has(cid)) return;
      seenCids.add(cid);
      matchedRoots.push({ cid, path: '/' + [...libRootSegs, ...segs].join('/') });
    };

    const topList = await runWith115Priority('high', () =>
      list115AllFilesReal(secrets.cookie115, libRootCid, 200)
    );
    if (!topList.ok) {
      return {
        ok: false,
        started: false,
        scope: 'cloud_115',
        matchedPaths: [],
        msg: `读取 115 媒体库根目录失败：${topList.error || '请检查登录态'}`,
        task: this.getTaskState(),
      };
    }

    const catDirs = topList.items
      .filter((x) => x.isDir)
      .sort((a, b) => {
        const aHit = a.name.toLowerCase() === pred.predictedCategoryFolder.toLowerCase() ? 0 : 1;
        const bHit = b.name.toLowerCase() === pred.predictedCategoryFolder.toLowerCase() ? 0 : 1;
        return aHit - bHit;
      });

    for (const cat of catDirs) {
      if (folderMatchesShow(cat.name)) {
        addMatch(cat.fid, [cat.name]);
        continue;
      }
      const subList = await runWith115Priority('high', () =>
        list115AllFilesReal(secrets.cookie115, cat.fid, 300)
      );
      if (!subList.ok) continue;

      const subDirs = subList.items
        .filter((x) => x.isDir)
        .sort((a, b) => {
          const aHit = a.name.toLowerCase() === pred.predictedSubCategory.toLowerCase() ? 0 : 1;
          const bHit = b.name.toLowerCase() === pred.predictedSubCategory.toLowerCase() ? 0 : 1;
          return aHit - bHit;
        });

      for (const sd of subDirs) {
        if (folderMatchesShow(sd.name)) {
          addMatch(sd.fid, [cat.name, sd.name]);
          continue;
        }
        const showList = await runWith115Priority('high', () =>
          list115AllFilesReal(secrets.cookie115, sd.fid, 1000)
        );
        if (!showList.ok) continue;
        for (const sh of showList.items) {
          if (sh.isDir && folderMatchesShow(sh.name)) {
            addMatch(sh.fid, [cat.name, sd.name, sh.name]);
          }
        }
        // Fast path: once we found the show in its predicted category/subCategory, stop scanning other subcats
        if (
          matchedRoots.length > 0 &&
          cat.name.toLowerCase() === pred.predictedCategoryFolder.toLowerCase() &&
          sd.name.toLowerCase() === pred.predictedSubCategory.toLowerCase()
        ) {
          break;
        }
      }
      if (
        matchedRoots.length > 0 &&
        cat.name.toLowerCase() === pred.predictedCategoryFolder.toLowerCase()
      ) {
        break;
      }
    }

    if (matchedRoots.length === 0) {
      return {
        ok: false,
        started: false,
        scope: 'cloud_115',
        matchedPaths: [],
        msg: `在 115 媒体库中未找到《${title || `TMDB #${tmdbId}`}》的对应目录（可能尚未入库或目录名不一致，可前往库矫正手动选择目录）`,
        task: this.getTaskState(),
      };
    }

    const started = this.startScan(matchedRoots, 'cloud_115', undefined, targetShow);
    return {
      ok: started.ok,
      started: started.started,
      scope: 'cloud_115',
      matchedPaths: matchedRoots.map((r) => r.path),
      msg: `已自动定位《${title}》（${matchedRoots.map((r) => r.path).join('、')}）并启动单剧纠错扫描`,
      task: started.task,
    };
  }

  startApply(
    scanId: string,
    itemIds: string[]
  ): {
    ok: boolean;
    started: boolean;
    msg: string;
    task: LibraryRectifyTaskState;
  } {
    if (this.task.phase === 'scanning' || this.task.phase === 'applying') {
      return {
        ok: false,
        started: false,
        msg: '已有扫描或矫正任务正在执行，请等待当前任务完成',
        task: this.getTaskState(),
      };
    }
    const cached = this.scanCache.get(scanId);
    if (!cached) {
      return {
        ok: false,
        started: false,
        msg: '本次扫描缓存已过期，请重新扫描',
        task: this.getTaskState(),
      };
    }
    const uniqIds = [...new Set((itemIds || []).map((x) => String(x || '').trim()).filter(Boolean))];
    if (uniqIds.length === 0) {
      return {
        ok: false,
        started: false,
        msg: '未勾选任何可执行的矫正条目',
        task: this.getTaskState(),
      };
    }

    const now = nowSec();
    const isLocal = cached.scope === 'local_strm';
    this.task = {
      ...this.task,
      phase: 'applying',
      jobId: `ra_${Date.now()}_${crypto.randomBytes(2).toString('hex')}`,
      startedAt: now,
      updatedAt: now,
      stageLabel: isLocal
        ? `正在执行本地 STRM 矫正 (0/${uniqIds.length})`
        : `高优先级执行矫正 (0/${uniqIds.length})`,
      currentPath: `准备执行 ${uniqIds.length} 项矫正`,
      appliedDone: 0,
      appliedTotal: uniqIds.length,
      appliedSucceeded: 0,
      appliedFailed: 0,
      applyResult: undefined,
      errorMsg: undefined,
      recentEvents: [
        {
          ts: now,
          text: isLocal
            ? `已受理本地 STRM 矫正执行（共 ${uniqIds.length} 项，纯本地磁盘操作）`
            : `已受理高优先级矫正执行（共 ${uniqIds.length} 项）`,
        },
        ...this.task.recentEvents,
      ].slice(0, 8),
    };

    void this.applyRectify(scanId, uniqIds)
      .then((applyResult) => {
        const doneAt = nowSec();
        this.task.updatedAt = doneAt;
        this.task.applyResult = applyResult;
        this.task.appliedDone = applyResult.totalSelected;
        this.task.appliedTotal = applyResult.totalSelected;
        this.task.appliedSucceeded = applyResult.succeeded;
        this.task.appliedFailed = applyResult.failed;
        this.task.phase = applyResult.ok || applyResult.succeeded > 0 ? 'done' : 'error';
        this.task.stageLabel = '矫正执行完成';
        this.task.errorMsg = applyResult.ok ? undefined : applyResult.msg;
        this.task.recentEvents = [
          { ts: doneAt, text: applyResult.msg },
          ...this.task.recentEvents,
        ].slice(0, 8);
      })
      .catch((err) => {
        const doneAt = nowSec();
        this.task.phase = 'error';
        this.task.updatedAt = doneAt;
        this.task.stageLabel = '矫正异常';
        this.task.errorMsg = (err as Error).message || '执行矫正时出错';
      });

    return {
      ok: true,
      started: true,
      msg: isLocal
        ? `已启动本地 STRM 矫正任务（${uniqIds.length} 项）…`
        : `已受理高优先级矫正任务（${uniqIds.length} 项），正在实时执行…`,
      task: this.getTaskState(),
    };
  }

  async applyRectify(
    scanId: string,
    itemIds: string[]
  ): Promise<LibraryRectifyApplyResult> {
    const cfg = this.ctx.getConfig();
    const secrets = this.ctx.getSecrets();
    const cached = this.scanCache.get(scanId);
    if (!cached) {
      return {
        ok: false,
        totalSelected: 0,
        succeeded: 0,
        failed: 0,
        strmSynced: false,
        embyRefreshed: false,
        results: [],
        msg: '本次扫描缓存已过期或不存在，请先重新执行一次扫描',
      };
    }

    const uniqIds = [...new Set((itemIds || []).map((x) => String(x || '').trim()).filter(Boolean))];

    // Branch A: Local STRM Rectification (pure local disk operations, zero 115 API calls)
    if (cached.scope === 'local_strm') {
      const selectedLocal: Array<{
        id: string;
        title: string;
        meta: LibraryRectifyItem;
        plan: LocalStrmRectifyExecPlan;
      }> = [];
      for (const id of uniqIds) {
        const plan = cached.localPlans?.[id];
        const meta = cached.items.find((x) => x.id === id);
        if (plan && meta) {
          selectedLocal.push({ id, title: meta.title, meta, plan });
        }
      }
      if (selectedLocal.length === 0) {
        return {
          ok: false,
          totalSelected: 0,
          succeeded: 0,
          failed: 0,
          strmSynced: false,
          embyRefreshed: false,
          results: [],
          msg: '未勾选任何可执行的本地 STRM 矫正条目',
        };
      }

      const localExec = await applyLocalStrmRectifyReal({
        strmRoot: cfg.strm_dir,
        strmBaseUrl: cfg.strm_base_url,
        strmSecret: secrets.strm_secret,
        selectedItems: selectedLocal.map((s) => ({ id: s.id, title: s.title, plan: s.plan })),
        onProgress: (p) => {
          this.task.updatedAt = nowSec();
          this.task.stageLabel = p.stage;
          this.task.currentPath = p.currentPath;
          this.task.appliedDone = p.done;
          this.task.appliedTotal = p.total;
          this.task.appliedSucceeded = p.succeeded;
          this.task.appliedFailed = p.failed;
          if (p.event) {
            this.task.recentEvents = [
              { ts: nowSec(), text: p.event },
              ...this.task.recentEvents,
            ].slice(0, 8);
          }
        },
      });

      const doneIds = new Set(localExec.results.filter((r) => r.ok).map((r) => r.id));
      this.markItemsAppliedAndPersist(scanId, doneIds);

      const localAuditCleared =
        doneIds.size > 0
          ? this.clearAuditFindingsForLocalApply(
              selectedLocal.filter((s) => doneIds.has(s.id)),
              cfg
            )
          : { deletedFindings: 0, clearedWatermarks: 0 };

      let embyRefreshed = false;
      if (localExec.succeeded > 0) {
        this.ctx.reconcileAllSubscriptionsRealCounts({ silent: true });
        if (cfg.emby_auto_refresh && cfg.emby_url && secrets.emby_api_key) {
          this.task.stageLabel = '正在通知 Emby 刷新媒体库…';
          this.task.updatedAt = nowSec();
          const embyRes = await triggerEmbyRefreshReal({
            embyUrl: cfg.emby_url,
            apiKey: secrets.emby_api_key,
          });
          embyRefreshed = Boolean(embyRes.ok);
        }
      }

      const localExtras: string[] = [];
      if (localAuditCleared.deletedFindings > 0) {
        localExtras.push(`已清理 ${localAuditCleared.deletedFindings} 条自检异常`);
      }
      if (embyRefreshed) localExtras.push('已触发 Emby 刷新');
      const finalMsg =
        localExtras.length > 0 ? `${localExec.msg}（${localExtras.join('，')}）` : localExec.msg;
      this.ctx.addLog(localExec.ok ? 'INFO' : 'WARN', '本地 STRM 矫正执行', finalMsg);
      this.ctx.persist();
      return {
        ...localExec,
        embyRefreshed,
        msg: finalMsg,
      };
    }

    // Branch B: 115 Cloud Library Rectification + Targeted Single/Affected-Item STRM Sync
    const selectedItems: Array<{
      id: string;
      title: string;
      kind: string;
      currentPath: string;
      targetPath: string;
      findingId?: string;
      findingEntityKey?: string;
      plan: LibraryRectifyExecPlan;
    }> = [];
    for (const id of uniqIds) {
      const plan = cached.plans[id];
      const meta = cached.items.find((x) => x.id === id);
      if (plan && meta) {
        selectedItems.push({
          id,
          title: meta.title,
          kind: meta.kind,
          currentPath: meta.currentPath,
          targetPath: meta.targetPath,
          findingId: meta.findingId,
          findingEntityKey: meta.findingEntityKey,
          plan,
        });
      }
    }

    if (selectedItems.length === 0) {
      return {
        ok: false,
        totalSelected: 0,
        succeeded: 0,
        failed: 0,
        strmSynced: false,
        embyRefreshed: false,
        results: [],
        msg: '未勾选任何可执行的矫正条目',
      };
    }

    const execRes = await runWith115Priority('high', () =>
      apply115LibraryRectifyReal({
        cookie: secrets.cookie115,
        libraryRootCid: cfg.library_root_cid || '0',
        selectedItems: selectedItems.map((s) => ({ id: s.id, title: s.title, plan: s.plan })),
        onProgress: (p) => {
          const q = get115QueueStats();
          this.task.updatedAt = nowSec();
          this.task.stageLabel = p.stage;
          this.task.currentPath = p.currentPath;
          this.task.appliedDone = p.done;
          this.task.appliedTotal = p.total;
          this.task.appliedSucceeded = p.succeeded;
          this.task.appliedFailed = p.failed;
          this.task.queueWaitHigh = q.highQueued;
          this.task.queueWaitNormal = q.normalQueued;
          this.task.backoffSec = q.backoffRemainingSec;
          if (p.event) {
            this.task.recentEvents = [
              { ts: nowSec(), text: p.event },
              ...this.task.recentEvents,
            ].slice(0, 8);
          }
        },
      })
    );

    const doneIds = new Set(execRes.results.filter((r) => r.ok).map((r) => r.id));
    this.markItemsAppliedAndPersist(scanId, doneIds);

    const executedSucceeded = selectedItems.filter((s) => doneIds.has(s.id));
    const cloudAuditCleared =
      executedSucceeded.length > 0
        ? this.clearAuditFindingsForCloudApply(executedSucceeded, cfg)
        : { deletedFindings: 0, clearedWatermarks: 0 };

    let strmSynced = false;
    let strmSyncNote = '';
    let strmSyncStats: LibraryRectifyApplyResult['strmSyncStats'];
    let embyRefreshed = false;
    if (execRes.succeeded > 0) {
      const hasLocalStrmDir = Boolean(cfg.strm_dir && fs.existsSync(cfg.strm_dir));
      if (cfg.strm_enable || hasLocalStrmDir) {
        this.task.stageLabel = '正在自动联动同步本地 STRM…';
        this.task.updatedAt = nowSec();
        const targetedRes = await runWith115Priority('high', () =>
          syncLocalStrmForRectifiedPlansReal({
            strmRoot: cfg.strm_dir,
            baseUrl: cfg.strm_base_url,
            secret: secrets.strm_secret,
            cookie: secrets.cookie115,
            libraryRootCid: cfg.library_root_cid || '0',
            libraryRootPath: cfg.library_root_path || '/媒体库',
            executed: executedSucceeded,
          })
        );
        strmSynced = Boolean(targetedRes.ok);
        strmSyncNote = targetedRes.msg;
        strmSyncStats = {
          moved: targetedRes.moved,
          createdOrUpdated: targetedRes.createdOrUpdated,
          removed: targetedRes.removed,
          summary: targetedRes.msg,
        };
        this.ctx.reconcileAllSubscriptionsRealCounts({ silent: true });
      }
      if (cfg.emby_auto_refresh && cfg.emby_url && secrets.emby_api_key) {
        this.task.stageLabel = '正在通知 Emby 刷新媒体库…';
        this.task.updatedAt = nowSec();
        const embyRes = await triggerEmbyRefreshReal({
          embyUrl: cfg.emby_url,
          apiKey: secrets.emby_api_key,
        });
        embyRefreshed = Boolean(embyRes.ok);
      }
    }

    const extras: string[] = [];
    if (cloudAuditCleared.deletedFindings > 0) {
      extras.push(`已清理 ${cloudAuditCleared.deletedFindings} 条自检异常`);
    }
    if (strmSynced) extras.push(strmSyncNote || '已定向同步本地 STRM');
    if (embyRefreshed) extras.push('已触发 Emby 刷新');
    const finalMsg = extras.length > 0 ? `${execRes.msg}（${extras.join('，')}）` : execRes.msg;

    this.ctx.addLog(execRes.ok ? 'INFO' : 'WARN', '媒体库矫正执行', finalMsg);
    this.ctx.persist();
    return {
      ok: execRes.ok,
      totalSelected: execRes.totalSelected,
      succeeded: execRes.succeeded,
      failed: execRes.failed,
      strmSynced,
      strmSyncStats,
      embyRefreshed,
      results: execRes.results,
      msg: finalMsg,
    };
  }
}
