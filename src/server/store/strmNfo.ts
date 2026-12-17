import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type {
  FoundRecord,
  FunctionalAuditFinding,
  MediaType,
  StrmNfoJobState,
  StrmNfoMode,
  StrmNfoShowScrapeResult,
  Subscription,
  TmdbSpecialEpisodeItem,
} from '../../types/cloudsub.ts';
import {
  discoverLocalStrmShows,
  scrapeDiscoveredStrmShowReal,
  type DiscoveredLocalStrmShow,
} from '../strmNfoScraper.ts';
import {
  emit115Alert,
  extractMagnetInfoHash,
  get115RateLimitState,
  hasActive115Receive,
  isValidMagnetUrl,
  list115AllFilesReal,
  notify115ExternalRateLimit,
  planAndExecuteSpecialsMergeToTvS00Real,
  runWith115Priority,
  saveCloud115FolderSnapshot,
  triggerEmbyRefreshReal,
  type SpecialsMergeResult,
} from '../drivers.ts';
import { parseCandidateEpisodeRange, parseWordsReplaceText } from '../matcher.ts';
import { parseSeasonFolderNumber } from '../rectifyCore.ts';
import {
  classify115ResolveFailure,
  cleanOutOfRangeStrmsReal,
  countStrmFiles,
  DEAD_STRM_BATCH_FUSE_MIN,
  DEAD_STRM_BATCH_FUSE_RATIO,
  DEAD_STRM_PROBE_MIN_INTERVAL_MS,
  extractPickCodeFromStrmContent,
  getStrmRootResolved,
  isValidPickCode,
  listLocalStrmRelPaths,
  loadStrmManifest,
  normalizeFolderMatchKey,
  probe115CookieHealthReal,
  pruneConfirmedDeadStrmFiles,
  reconcileStrmFromCloud115DbReal,
  resolve115ProDirectUrlReal,
  sync115LibraryToStrmReal,
  verifyAndPruneDeadStrmsReal,
  type CleanOutOfRangeStrmsResult,
  type DeadStrmAbortReason,
  type OutOfRangeStrmFinding,
  type PrunedDeadStrmItem,
  type StrmBlockedForeignEpisodeInfo,
  type VerifyDeadStrmsResult,
} from '../strm.ts';
import type { CloudSubStore } from '../store.ts';
import { mountPrototypeMethods, nowSec } from './helpers.ts';

const HYGIENE_EMBY_REFRESH_DEBOUNCE_MS = 30_000;
const PASSIVE_DEAD_VERIFY_WINDOW_MS = 30_000;
const PASSIVE_DEAD_VERIFY_MAX_BATCH = 20;
const ORPHAN_DEAD_REVERIFY_MIN_GAP_MS = 60_000;
const DEAD_STRM_MAX_WAKE_SUBS_PER_BATCH = 3;
const STRM_LAST_CLOUD_FULL_KV_KEY = 'strm_last_cloud_full_at';

const lastStrmEmbyRefreshAt = new WeakMap<CloudSubStore, number>();

interface PassiveDeadPendingEntry {
  pickCode: string;
  reason: string;
  firstSeenAt: number;
  lastSeenAt: number;
}

interface OrphanFirstSeenEntry {
  pickCode: string;
  relPath: string;
  firstNotFoundAt: number;
  reason: string;
}

interface PassiveDeadVerifyQueueState {
  pending: Map<string, PassiveDeadPendingEntry>;
  orphanFirstSeen: Map<string, OrphanFirstSeenEntry>;
  timer: ReturnType<typeof setTimeout> | null;
  flushing: boolean;
}

const passiveDeadVerifyQueues = new WeakMap<CloudSubStore, PassiveDeadVerifyQueueState>();

function getPassiveDeadVerifyQueue(store: CloudSubStore): PassiveDeadVerifyQueueState {
  let state = passiveDeadVerifyQueues.get(store);
  if (!state) {
    state = {
      pending: new Map(),
      orphanFirstSeen: new Map(),
      timer: null,
      flushing: false,
    };
    passiveDeadVerifyQueues.set(store, state);
  }
  return state;
}

const PERMANENT_DEAD_SHARE_MSG_RE =
  /(链接已过期|分享已取消|涉嫌违规|访问码错误|链接已失效|share_link is cancelled|share_link is forbidden|share_link is not found|ShareLink\.(?:Cancelled|Expired|Forbidden)|115 秒传库暂未收录|未发现可秒传的视频文件|已被违规屏蔽|磁力死链|已入黑名单|已移入黑名单)/i;
const LIBRARY_EXISTS_SKIP_MSG_RE =
  /(?:Emby\s*库已存在|库中已存在|本地已存在|已覆盖本地|跳过重复转存|已有该集|已有更高画质)/i;

interface DeletedEpisodeRef {
  season: number;
  episode: number;
  epKey: string;
}

function extractTmdbIdFromPathSegment(raw: string): number {
  const m = String(raw || '').match(/[\[{]tmdb(?:id)?[-=](\d+)[\]}]/i);
  if (!m) return 0;
  const n = Number(m[1]);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

function isMoviePartitionSegments(dirSegments: string[]): boolean {
  const top = String(dirSegments[0] || '').trim().toLowerCase();
  const sub = String(dirSegments[1] || '').trim().toLowerCase();
  return /^(?:电影|movies?|film)$/i.test(top) || /电影/.test(sub);
}

function extractDeletedEpisodeFromStrm(relPath: string, fileName: string): DeletedEpisodeRef | null {
  const base = String(fileName || path.posix.basename(relPath || '')).trim();
  const seMatch = base.match(/(?<![A-Za-z0-9])S(\d{1,2})\s*E(?:P)?(\d{1,4})(?!\d)/i);
  if (seMatch) {
    const season = parseInt(seMatch[1], 10);
    const episode = parseInt(seMatch[2], 10);
    if (Number.isFinite(season) && Number.isFinite(episode) && episode >= 0) {
      return {
        season,
        episode,
        epKey: `S${String(season).padStart(2, '0')}E${String(episode).padStart(2, '0')}`,
      };
    }
  }
  const parts = String(relPath || '').replace(/\\/g, '/').split('/').filter(Boolean);
  const parentSeg = parts.length >= 2 ? parts[parts.length - 2] : '';
  const folderSeason = parseSeasonFolderNumber(parentSeg);
  const epOnly =
    base.match(/(?<![A-Za-z0-9])E(?:P)?(\d{1,4})(?!\d)/i) ||
    base.match(/第\s*(\d{1,4})\s*[集话期回]/);
  if (epOnly) {
    const season = folderSeason !== null ? folderSeason : 1;
    const episode = parseInt(epOnly[1], 10);
    if (Number.isFinite(episode) && episode > 0) {
      return {
        season,
        episode,
        epKey: `S${String(season).padStart(2, '0')}E${String(episode).padStart(2, '0')}`,
      };
    }
  }
  return null;
}

function matchRemovedStrmToSubscription(
  relPath: string,
  subs: Subscription[]
): Subscription | undefined {
  const parts = String(relPath || '').replace(/\\/g, '/').split('/').filter(Boolean);
  if (parts.length < 2) return undefined;
  const dirSegments = parts.slice(0, -1);
  const isMoviePart = isMoviePartitionSegments(dirSegments);
  const targetMediaType: MediaType = isMoviePart ? 'movie' : 'tv';

  // 1. Primary: explicit {tmdb-ID} tag on show/movie folder or ancestor segment
  let tmdbId = 0;
  for (let i = dirSegments.length - 1; i >= 0; i--) {
    const foundId = extractTmdbIdFromPathSegment(dirSegments[i]);
    if (foundId > 0) {
      tmdbId = foundId;
      break;
    }
  }
  if (tmdbId > 0) {
    const exact = subs.find((s) => s.tmdb_id === tmdbId && s.media_type === targetMediaType);
    if (exact) return exact;
    return subs.find((s) => s.tmdb_id === tmdbId);
  }

  // 2. Secondary: unique normalized folder title match
  const lastDir = dirSegments[dirSegments.length - 1];
  const seasonNum = dirSegments.length >= 2 ? parseSeasonFolderNumber(lastDir) : null;
  const showFolder = seasonNum !== null ? dirSegments[dirSegments.length - 2] : lastDir;
  const normFolder = normalizeFolderMatchKey(showFolder);
  if (!normFolder || normFolder.length < 2) return undefined;

  const matched = subs.filter((s) => {
    if (s.media_type !== targetMediaType) return false;
    const candidates = [s.official, s.title, ...(s.alias ? s.alias.split(/[/|、,，]/) : [])];
    return candidates.some((c) => normalizeFolderMatchKey(c || '') === normFolder);
  });
  return matched.length === 1 ? matched[0] : undefined;
}

function isPermanentDeadFoundRecord(
  f: FoundRecord,
  deadMagnetHashes: ReadonlySet<string>
): boolean {
  if (isValidMagnetUrl(f.url)) {
    const h = extractMagnetInfoHash(f.url);
    if (h && deadMagnetHashes.has(h)) return true;
  }
  if (PERMANENT_DEAD_SHARE_MSG_RE.test(f.msg || '')) {
    return true;
  }
  return false;
}

function foundRecordCoversDeletedEpisodes(
  f: FoundRecord,
  sub: Subscription,
  deletedEps: DeletedEpisodeRef[]
): boolean {
  if (sub.media_type === 'movie') return true;
  if (deletedEps.length === 0) return false;

  const cov = parseCandidateEpisodeRange(f.note, 'tv');
  if (cov.kind === 'single' && cov.episodeNum !== undefined) {
    return deletedEps.some(
      (d) => d.episode === cov.episodeNum && (cov.season === undefined || cov.season === d.season)
    );
  }
  if (cov.kind === 'pack') {
    return deletedEps.some(
      (d) =>
        (cov.season === undefined || cov.season === d.season) &&
        (cov.maxEp === undefined || d.episode <= cov.maxEp)
    );
  }
  const haystack = `${f.note || ''} ${f.archive_path || ''}`;
  for (const d of deletedEps) {
    const epRe = new RegExp(`S0*${d.season}\\s*E(?:P)?0*${d.episode}(?!\\d)`, 'i');
    if (epRe.test(haystack)) return true;
  }
  if (/全集|合集|全季|完整版/.test(f.note || '')) {
    return true;
  }
  return false;
}

/**
 * Unlocks `seenUrls` blocking for a subscription after dead STRM removal WITHOUT deleting audit history:
 * - Marks `found` rows with "Emby 库已存在，跳过重复转存" (and similar library-dup skip messages) as `reseek: true`
 * - Marks transferred/matched `found` rows covering the deleted episode(s) as `reseek: true`
 * - STRICTLY NEVER unlocks `dead_magnet_hashes` or permanently dead/cancelled shares.
 */
function unlockFoundRecordsForReseek(
  store: CloudSubStore,
  sub: Subscription,
  deletedEps: DeletedEpisodeRef[],
  nowSecVal: number
): number {
  const deadMagnetHashes = store.getDeadMagnetHashSet();
  const unlockedUrls = new Set<string>();
  let unlockedCount = 0;

  for (const f of store.found) {
    if (f.sub_id !== sub.id) continue;
    if (isPermanentDeadFoundRecord(f, deadMagnetHashes)) continue;

    const isLibExistSkip = LIBRARY_EXISTS_SKIP_MSG_RE.test(f.msg || '');
    const isDeletedEpTransfer =
      (f.transferred || f.matched) && foundRecordCoversDeletedEpisodes(f, sub, deletedEps);

    if (isLibExistSkip || isDeletedEpTransfer) {
      if (!f.reseek) {
        f.reseek = true;
        f.updated_at = nowSecVal;
        unlockedCount += 1;
      }
      if (f.url) unlockedUrls.add(f.url);
    }
  }

  // Ensure any older duplicate found rows for the same sub & unlocked URL are also marked reseek=true
  if (unlockedUrls.size > 0) {
    for (const f of store.found) {
      if (f.sub_id !== sub.id) continue;
      if (!f.url || !unlockedUrls.has(f.url)) continue;
      if (isPermanentDeadFoundRecord(f, deadMagnetHashes)) continue;
      if (!f.reseek) {
        f.reseek = true;
        f.updated_at = nowSecVal;
        unlockedCount += 1;
      }
    }
  }

  return unlockedCount;
}

async function triggerDebouncedStrmEmbyRefresh(store: CloudSubStore): Promise<boolean> {
  if (
    !store.cfg.emby_auto_refresh ||
    !store.cfg.emby_url ||
    !store.secrets.emby_api_key ||
    store.cfg.emby_server_mode === 'pure_standalone'
  ) {
    return false;
  }
  const now = Date.now();
  const prev = lastStrmEmbyRefreshAt.get(store) || 0;
  if (now - prev < HYGIENE_EMBY_REFRESH_DEBOUNCE_MS) {
    return false;
  }
  lastStrmEmbyRefreshAt.set(store, now);
  try {
    const res = await triggerEmbyRefreshReal({
      embyUrl: store.cfg.emby_url,
      apiKey: store.secrets.emby_api_key,
    });
    return Boolean(res.ok);
  } catch {
    return false;
  }
}

export interface DeadStrmRecoverySummary {
  removedCount: number;
  deletedCloudIndexCount: number;
  affectedSubIds: number[];
  reopenedSubIds: number[];
  wokenSubIds: number[];
  reseekUnlockedCount: number;
  embyRefreshed: boolean;
  summaryMsg: string;
}

export interface PassiveDeadStrmFlushResult {
  ok: boolean;
  processedPickCodes: number;
  parentDirsListed: number;
  orphanDeferredCount: number;
  confirmedDeadCount: number;
  deletedStrmCount: number;
  deletedSidecarCount: number;
  removedManifestCount: number;
  deletedCloudIndexCount: number;
  circuitBroken: boolean;
  abortedReason?: DeadStrmAbortReason;
  recovery?: DeadStrmRecoverySummary;
  msg: string;
}

export interface StrmHygieneResult {
  ok: boolean;
  dry: boolean;
  cleanOutOfRange: boolean;
  checkDeadLinks: boolean;
  outOfRange?: CleanOutOfRangeStrmsResult;
  deadLinks?: VerifyDeadStrmsResult;
  deadRecovery?: DeadStrmRecoverySummary;
  reconciledCounts: boolean;
  embyRefreshed: boolean;
  strmCount: number;
  msg: string;
}

export interface StrmNfoStoreMethods {
  syncStrmLibraryReal(opts?: {
    mode?: 'auto' | 'db' | 'cloud';
    cleanOutOfRange?: boolean;
    nowSecOverride?: number;
  }): Promise<{
    ok: boolean;
    mode?: 'db_reconcile' | 'cloud_full';
    upgradedToCloudFull?: boolean;
    scannedDirs: number;
    scannedVideos: number;
    createdOrUpdated: number;
    skipped: number;
    prunedOrphans: number;
    syncedSubtitles: number;
    deletedCloudFiles: number;
    blockedForeignCount?: number;
    outOfRangeCleaned?: number;
    outOfRangeResult?: CleanOutOfRangeStrmsResult;
    deadRecovery?: DeadStrmRecoverySummary;
    circuitBroken?: boolean;
    strmCount: number;
    msg: string;
  }>;
  runStrmHygieneReal(opts?: {
    dry?: boolean;
    cleanOutOfRange?: boolean;
    checkDeadLinks?: boolean;
    onlyTmdbIds?: number[];
    confirmedDeadPickCodes?: ReadonlySet<string>;
    confirmedDeadRelPaths?: ReadonlySet<string>;
    cloudFullConfirmed?: boolean;
    maxProbes?: number;
    probeIntervalMs?: number;
    sleepFn?: (ms: number) => Promise<void>;
    reconcileCounts?: boolean;
    triggerEmbyRefresh?: boolean;
    nowSecOverride?: number;
  }): Promise<StrmHygieneResult>;
  enqueueDeadStrmVerify(
    pickCode: string,
    reason?: string,
    nowMsOverride?: number
  ): { queued: boolean; size: number };
  getDeadStrmVerifyQueueSize(): number;
  flushDeadStrmVerifyQueueReal(opts?: {
    nowMsOverride?: number;
    nowSecOverride?: number;
    sleepFn?: (ms: number) => Promise<void>;
  }): Promise<PassiveDeadStrmFlushResult>;
  applyDeadStrmRecoveryClosureReal(params: {
    removedItems: PrunedDeadStrmItem[];
    source: 'passive_502' | 'cloud_full' | 'hygiene_probe';
    deletedCloudIndexCount?: number;
    triggerEmbyRefresh?: boolean;
    nowSecOverride?: number;
  }): Promise<DeadStrmRecoverySummary>;
  getStrmNfoJobState(): StrmNfoJobState;
  getStrmNfoSummary(): {
    mode: StrmNfoMode;
    strmDir: string;
    totalShows: number;
    episodeGroupShows: number;
    job: StrmNfoJobState;
  };
  scrapeSingleStrmShowReal(params: {
    subId?: number;
    tmdbId?: number;
    mediaType?: MediaType;
    title?: string;
    year?: string;
    relDir?: string;
    episodeGroupId?: string;
    force?: boolean;
    refreshEmby?: boolean;
  }): Promise<StrmNfoShowScrapeResult>;
  startStrmNfoScrapeBackground(opts?: {
    scope?: 'episode_group_only' | 'all';
    force?: boolean;
    delayMs?: number;
  }): StrmNfoJobState;
  pauseStrmNfoScrapeBackground(): StrmNfoJobState;
  resumeStrmNfoScrapeBackground(delayMs?: number): StrmNfoJobState;
  runSpecialsMergeToTvS00Real(opts?: {
    dry?: boolean;
    isAuto?: boolean;
    maxShows?: number;
    maxFiles?: number;
    circuitBreakShows?: number;
    sourceSubIds?: number[];
    triggerEmbyRefresh?: boolean;
    specialsByTmdbId?: Map<number, TmdbSpecialEpisodeItem[]> | Record<number, TmdbSpecialEpisodeItem[]>;
  }): Promise<SpecialsMergeResult>;
}

declare module '../store.ts' {
  interface CloudSubStore extends StrmNfoStoreMethods {}
}

export function applyStrmNfoMethods(Target: typeof CloudSubStore): void {
  class StrmNfoStoreMixin extends Target {
    async syncStrmLibraryReal(opts?: {
      mode?: 'auto' | 'db' | 'cloud';
      cleanOutOfRange?: boolean;
      nowSecOverride?: number;
    }): Promise<{
      ok: boolean;
      mode?: 'db_reconcile' | 'cloud_full';
      upgradedToCloudFull?: boolean;
      scannedDirs: number;
      scannedVideos: number;
      createdOrUpdated: number;
      skipped: number;
      prunedOrphans: number;
      syncedSubtitles: number;
      deletedCloudFiles: number;
      blockedForeignCount?: number;
      outOfRangeCleaned?: number;
      outOfRangeResult?: CleanOutOfRangeStrmsResult;
      deadRecovery?: DeadStrmRecoverySummary;
      circuitBroken?: boolean;
      strmCount: number;
      msg: string;
    }> {
      const mode = opts?.mode || 'cloud';
      const nowSecVal = opts?.nowSecOverride ?? nowSec();
      const skipTopDirs = [this.cfg.instant_temp_subdir || '_temp'];
      const shouldCleanOutOfRange =
        typeof opts?.cleanOutOfRange === 'boolean'
          ? opts.cleanOutOfRange
          : this.cfg.strm_auto_clean_out_of_range !== false;
      const deadCheckEnabled = this.cfg.strm_dead_check_enable !== false;
      const cloudReconcileHours = Math.max(
        1,
        Math.min(168, Math.floor(Number(this.cfg.job_strm_cloud_reconcile_hours || 24)))
      );

      const blockedSamples: StrmBlockedForeignEpisodeInfo[] = [];
      const handleBlockedForeign = (info: StrmBlockedForeignEpisodeInfo) => {
        if (blockedSamples.length < 5) blockedSamples.push(info);
      };
      const flushBlockedForeignLog = (totalBlocked: number) => {
        if (totalBlocked <= 0) return;
        const preview = blockedSamples
          .map(
            (b) =>
              `${b.subTitle} S${String(b.parsedSeason).padStart(2, '0')}E${b.parsedEpisode} (${b.fileName})`
          )
          .join('、');
        this.addLog(
          'WARN',
          'STRM写门禁',
          `已拦截 ${totalBlocked} 个 Tier 1 假集号 STRM 写回磁盘${preview ? `（示例：${preview}）` : ''}`
        );
      };

      let upgradedToCloudFull = false;
      if (mode === 'auto' || mode === 'db') {
        const indexedFolders = this.db.countCloud115IndexedFoldersWithPath();
        const lastCloudFullAt = Number(this.db.getKv<number>(STRM_LAST_CLOUD_FULL_KV_KEY) || 0);
        const cloudReconcileDue =
          mode === 'auto' &&
          deadCheckEnabled &&
          Boolean(this.secrets.cookie115.trim()) &&
          !hasActive115Receive() &&
          get115RateLimitState().backoffRemainingSec === 0 &&
          nowSecVal - lastCloudFullAt >= cloudReconcileHours * 3600;

        if (indexedFolders > 0 && !cloudReconcileDue) {
          const indexedFiles = this.db.listCloud115FilesWithRelPath();
          const res = reconcileStrmFromCloud115DbReal({
            indexedFiles,
            strmRoot: this.cfg.strm_dir,
            baseUrl: this.cfg.strm_base_url,
            secret: this.secrets.strm_secret,
            skipTopDirs,
            subs: this.subs,
            onBlockedForeignEpisode: handleBlockedForeign,
          });
          flushBlockedForeignLog(res.blockedForeignCount || 0);
          this.addLog('INFO', 'STRM核对', res.msg);

          let outOfRangeResult: CleanOutOfRangeStrmsResult | undefined;
          let outOfRangeCleaned = 0;
          if (res.ok && shouldCleanOutOfRange) {
            const hygiene = await this.runStrmHygieneReal({
              dry: false,
              cleanOutOfRange: true,
              checkDeadLinks: false,
              reconcileCounts: false,
              triggerEmbyRefresh: false,
              nowSecOverride: nowSecVal,
            });
            outOfRangeResult = hygiene.outOfRange;
            outOfRangeCleaned = outOfRangeResult?.deletedStrmCount || 0;
          }

          const anyDiskChanges =
            res.createdOrUpdated > 0 || res.prunedOrphans > 0 || outOfRangeCleaned > 0;
          if (res.ok && anyDiskChanges) {
            this.reconcileAllSubscriptionsRealCounts({ silent: true });
            await triggerDebouncedStrmEmbyRefresh(this);
          }
          if (
            res.ok &&
            res.createdOrUpdated > 0 &&
            this.cfg.strm_nfo_mode !== 'off' &&
            this.cfg.emby_server_mode !== 'pure_standalone' &&
            this.secrets.tmdb_api_key.trim()
          ) {
            this.startStrmNfoScrapeBackground({
              scope: this.cfg.strm_nfo_mode,
              force: false,
            });
          }
          this.persist();
          const finalMsg =
            outOfRangeCleaned > 0
              ? `${res.msg}；自动清理假集号 STRM ${outOfRangeCleaned} 个`
              : res.msg;
          return {
            ...res,
            upgradedToCloudFull: false,
            outOfRangeCleaned,
            outOfRangeResult,
            strmCount: countStrmFiles(this.cfg.strm_dir, skipTopDirs),
            msg: finalMsg,
          };
        }

        if (mode === 'db') {
          const msg = '本地 SQLite 尚未建立 115 目录路径索引，请先执行一次「云端全量同步」建库';
          this.addLog('INFO', 'STRM核对', msg);
          return {
            ok: false,
            mode: 'db_reconcile',
            upgradedToCloudFull: false,
            scannedDirs: 0,
            scannedVideos: 0,
            createdOrUpdated: 0,
            skipped: 0,
            prunedOrphans: 0,
            syncedSubtitles: 0,
            deletedCloudFiles: 0,
            blockedForeignCount: 0,
            outOfRangeCleaned: 0,
            strmCount: countStrmFiles(this.cfg.strm_dir, skipTopDirs),
            msg,
          };
        }

        if (indexedFolders > 0 && cloudReconcileDue) {
          upgradedToCloudFull = true;
          this.addLog(
            'INFO',
            'STRM云端对账',
            `距上次云端目录全量对账已满 ${cloudReconcileHours} 小时，自动升级为 cloud_full 目录级对账（启用死链清理与补集闭环）`
          );
        } else {
          this.addLog(
            'INFO',
            'STRM核对',
            '本地 SQLite 尚无 115 目录路径索引，首次自动执行一次云端全量同步并建立索引（后续定时核对将直读数据库，0 次 115 请求）'
          );
        }
      }

      const res = await sync115LibraryToStrmReal({
        cookie: this.secrets.cookie115,
        libraryRootCid: this.cfg.library_root_cid || '0',
        strmRoot: this.cfg.strm_dir,
        baseUrl: this.cfg.strm_base_url,
        secret: this.secrets.strm_secret,
        pruneOrphans: upgradedToCloudFull ? true : this.cfg.strm_prune_orphans !== false,
        syncSubtitles: this.cfg.strm_sync_subtitles !== false,
        deleteCloudOnMissing: Boolean(this.cfg.strm_delete_cloud_on_missing),
        skipTopDirs,
        subs: this.subs,
        onBlockedForeignEpisode: handleBlockedForeign,
      });
      flushBlockedForeignLog(res.blockedForeignCount || 0);
      if (res.authExpired) {
        this.addLog('ERROR', '死链STRM检测', res.msg);
      } else {
        this.addLog(res.ok && !res.circuitBroken ? 'INFO' : 'WARN', 'STRM同步', res.msg);
      }

      if (res.ok) {
        this.db.setKv(STRM_LAST_CLOUD_FULL_KV_KEY, nowSecVal);
      }

      let deadRecovery: DeadStrmRecoverySummary | undefined;
      if (res.ok && res.prunedOrphanItems && res.prunedOrphanItems.length > 0) {
        deadRecovery = await this.applyDeadStrmRecoveryClosureReal({
          removedItems: res.prunedOrphanItems,
          source: 'cloud_full',
          triggerEmbyRefresh: false,
          nowSecOverride: nowSecVal,
        });
      }

      let outOfRangeResult: CleanOutOfRangeStrmsResult | undefined;
      let outOfRangeCleaned = 0;
      if (res.ok && shouldCleanOutOfRange) {
        const hygiene = await this.runStrmHygieneReal({
          dry: false,
          cleanOutOfRange: true,
          checkDeadLinks: false,
          reconcileCounts: false,
          triggerEmbyRefresh: false,
          nowSecOverride: nowSecVal,
        });
        outOfRangeResult = hygiene.outOfRange;
        outOfRangeCleaned = outOfRangeResult?.deletedStrmCount || 0;
      }

      const anyDiskChanges =
        res.createdOrUpdated > 0 ||
        res.prunedOrphans > 0 ||
        res.deletedCloudFiles > 0 ||
        outOfRangeCleaned > 0;
      if (res.ok && anyDiskChanges) {
        this.reconcileAllSubscriptionsRealCounts({ silent: true });
        await triggerDebouncedStrmEmbyRefresh(this);
      }
      if (
        res.ok &&
        res.createdOrUpdated > 0 &&
        this.cfg.strm_nfo_mode !== 'off' &&
        this.cfg.emby_server_mode !== 'pure_standalone' &&
        this.secrets.tmdb_api_key.trim()
      ) {
        this.startStrmNfoScrapeBackground({
          scope: this.cfg.strm_nfo_mode,
          force: false,
        });
      }
      this.persist();
      const msgParts = [res.msg];
      if (outOfRangeCleaned > 0) msgParts.push(`自动清理假集号 STRM ${outOfRangeCleaned} 个`);
      if (deadRecovery && deadRecovery.wokenSubIds.length > 0) {
        msgParts.push(`已唤醒 ${deadRecovery.wokenSubIds.length} 条订阅待下轮补集`);
      }
      return {
        ...res,
        mode: 'cloud_full',
        upgradedToCloudFull,
        outOfRangeCleaned,
        outOfRangeResult,
        deadRecovery,
        strmCount: countStrmFiles(this.cfg.strm_dir, skipTopDirs),
        msg: msgParts.join('；'),
      };
    }

    async applyDeadStrmRecoveryClosureReal(params: {
      removedItems: PrunedDeadStrmItem[];
      source: 'passive_502' | 'cloud_full' | 'hygiene_probe';
      deletedCloudIndexCount?: number;
      triggerEmbyRefresh?: boolean;
      nowSecOverride?: number;
    }): Promise<DeadStrmRecoverySummary> {
      const nowSecVal = params.nowSecOverride ?? nowSec();
      const removedItems = params.removedItems || [];
      if (removedItems.length === 0) {
        return {
          removedCount: 0,
          deletedCloudIndexCount: params.deletedCloudIndexCount || 0,
          affectedSubIds: [],
          reopenedSubIds: [],
          wokenSubIds: [],
          reseekUnlockedCount: 0,
          embyRefreshed: false,
          summaryMsg: '无死链 STRM 需要恢复闭环',
        };
      }

      // Step 2: Ensure cloud115_files dirty rows are purged (idempotent if already purged by pruner)
      const pickCodes = removedItems.map((i) => i.pickCode || '').filter(Boolean);
      const fids = removedItems.map((i) => i.fid || '').filter(Boolean);
      const extraDeletedIdx = this.db.deleteCloud115FilesByPickCodesOrFids({ pickCodes, fids });
      const totalDeletedCloudIdx = (params.deletedCloudIndexCount || 0) + extraDeletedIdx;

      // Step 3: Map removed dead STRMs to subscriptions + deleted episode refs
      const bySubId = new Map<
        number,
        { sub: Subscription; items: PrunedDeadStrmItem[]; deletedEps: DeletedEpisodeRef[] }
      >();
      for (const item of removedItems) {
        const sub = matchRemovedStrmToSubscription(item.relPath, this.subs);
        if (!sub) continue;
        let bucket = bySubId.get(sub.id);
        if (!bucket) {
          bucket = { sub, items: [], deletedEps: [] };
          bySubId.set(sub.id, bucket);
        }
        bucket.items.push(item);
        const ep = extractDeletedEpisodeFromStrm(item.relPath, item.fileName);
        if (ep && !bucket.deletedEps.some((e) => e.epKey === ep.epKey)) {
          bucket.deletedEps.push(ep);
        }
      }

      // Sort by most affected first so the top-3 wake cap prioritizes highest-impact subs
      const affectedBuckets = [...bySubId.values()].sort((a, b) => b.items.length - a.items.length);
      const affectedSubIds: number[] = [];
      const reopenedSubIds: number[] = [];
      const wokenSubIds: number[] = [];
      let reseekUnlockedCount = 0;

      for (const { sub, deletedEps } of affectedBuckets) {
        affectedSubIds.push(sub.id);
        const prevStatus = sub.status;
        const rec = this.reconcileSubscriptionCountsFromLocalDisk(sub);
        let reopened = rec.reopened;
        if (!rec.localFound) {
          // Entire show directory was pruned because all local STRMs were dead
          const effTotal = sub.media_type === 'movie' ? Math.max(1, sub.total_eps) : Math.max(1, sub.total_eps);
          sub.have_eps = 0;
          sub.special_eps = 0;
          sub.missing_eps = effTotal;
          const pol = this.applyCompletionPolicy(sub);
          reopened = Boolean(pol.reopened) || (prevStatus === 'done' && sub.status === 'active');
        }
        if (reopened || (prevStatus === 'done' && sub.status === 'active')) {
          reopenedSubIds.push(sub.id);
        }

        // Step 4: Reseek unlock (marks eligible found rows reseek=true without deleting audit history)
        reseekUnlockedCount += unlockFoundRecordsForReseek(this, sub, deletedEps, nowSecVal);

        // Step 5: Wake up to 3 affected active subscriptions for next watchdog poll (Option A: no sync search)
        if (sub.status === 'active' && wokenSubIds.length < DEAD_STRM_MAX_WAKE_SUBS_PER_BATCH) {
          sub.next_poll_due_at = nowSecVal;
          sub.skip_rounds = 0;
          sub.miss_rounds = 0;
          this.clearSubscriptionSuspect(sub.id, true);
          wokenSubIds.push(sub.id);
        }
      }

      // Step 6: Debounced Emby refresh + structured log + summary WeCom notification
      let embyRefreshed = false;
      if (params.triggerEmbyRefresh !== false) {
        embyRefreshed = await triggerDebouncedStrmEmbyRefresh(this);
      }

      const sourceLabel =
        params.source === 'passive_502'
          ? '被动502复核'
          : params.source === 'cloud_full'
            ? '云端全量对账'
            : '定向探针巡检';
      const subPreviews = affectedBuckets.slice(0, 5).map((b) => {
        const epList = b.deletedEps
          .slice(0, 4)
          .map((e) => e.epKey)
          .join('/');
        return `《${b.sub.official || b.sub.title}》(${b.items.length}个${epList ? `:${epList}` : ''})`;
      });
      const summaryMsg = `【${sourceLabel}】已清理 ${removedItems.length} 个死链 STRM（清索引 ${totalDeletedCloudIdx} 行），关联订阅 ${affectedSubIds.length} 条（重开追更 ${reopenedSubIds.length} 条，reseek 解锁 ${reseekUnlockedCount} 条，唤醒待补集 ${wokenSubIds.length} 条）${subPreviews.length > 0 ? `：${subPreviews.join('、')}` : ''}`;

      this.addLog('INFO', '死链STRM清理', summaryMsg);

      if (this.cfg.wecom_corpid && this.secrets.wecom_secret) {
        try {
          const wokenNames = wokenSubIds
            .map((id) => {
              const s = this.subs.find((x) => x.id === id);
              return s ? `《${s.official || s.title}》` : `#${id}`;
            })
            .join('、');
          await this.sendWecomNotice({
            kind: 'alert',
            badge: '死链STRM清理',
            title: `清理 ${removedItems.length} 个 502 死链 STRM（${sourceLabel}）`,
            subtitle:
              wokenSubIds.length > 0
                ? `已唤醒 ${wokenSubIds.length} 条订阅，将由下轮 watchdog 自动补集再下`
                : '已完成死链移除与本地计数校准',
            fields: [
              { label: '清理数量', value: `${removedItems.length} 个 STRM（清索引 ${totalDeletedCloudIdx} 行）`, icon: '🧹', highlight: true },
              { label: '受影响订阅', value: subPreviews.join('、') || '无关联订阅', icon: '📺' },
              {
                label: '补集闭环',
                value: `重开 ${reopenedSubIds.length} 条 · 解锁 ${reseekUnlockedCount} 条历史 · 唤醒 ${wokenNames || '0 条'}`,
                icon: '🔄',
              },
            ],
            footer: `${new Date().toLocaleString('zh-CN', { hour12: false })} · CloudSub`,
          });
        } catch {
          // Non-fatal: notification failure never aborts cleanup closure
        }
      }

      this.persist();

      return {
        removedCount: removedItems.length,
        deletedCloudIndexCount: totalDeletedCloudIdx,
        affectedSubIds,
        reopenedSubIds,
        wokenSubIds,
        reseekUnlockedCount,
        embyRefreshed,
        summaryMsg,
      };
    }

    enqueueDeadStrmVerify(
      pickCode: string,
      reason = 'HTTP 502 not_found',
      nowMsOverride?: number
    ): { queued: boolean; size: number } {
      const pc = String(pickCode || '').trim();
      const q = getPassiveDeadVerifyQueue(this);
      if (
        this.cfg.strm_dead_check_enable === false ||
        !this.cfg.strm_enable ||
        !this.secrets.cookie115.trim() ||
        !isValidPickCode(pc)
      ) {
        return { queued: false, size: q.pending.size };
      }

      const nowMs = nowMsOverride ?? Date.now();
      const existing = q.pending.get(pc);
      if (existing) {
        existing.lastSeenAt = nowMs;
        if (reason) existing.reason = reason;
      } else {
        if (q.pending.size >= PASSIVE_DEAD_VERIFY_MAX_BATCH) {
          return { queued: false, size: q.pending.size };
        }
        q.pending.set(pc, {
          pickCode: pc,
          reason,
          firstSeenAt: nowMs,
          lastSeenAt: nowMs,
        });
      }

      if (!q.timer) {
        q.timer = setTimeout(() => {
          q.timer = null;
          void this.flushDeadStrmVerifyQueueReal().catch((err) => {
            console.warn('[CloudSub:strm] 被动502死链队列处理异常:', err);
          });
        }, PASSIVE_DEAD_VERIFY_WINDOW_MS);
        if (typeof q.timer.unref === 'function') {
          q.timer.unref();
        }
      }

      return { queued: true, size: q.pending.size };
    }

    getDeadStrmVerifyQueueSize(): number {
      return getPassiveDeadVerifyQueue(this).pending.size;
    }

    async flushDeadStrmVerifyQueueReal(opts?: {
      nowMsOverride?: number;
      nowSecOverride?: number;
      sleepFn?: (ms: number) => Promise<void>;
    }): Promise<PassiveDeadStrmFlushResult> {
      const q = getPassiveDeadVerifyQueue(this);
      if (q.timer) {
        clearTimeout(q.timer);
        q.timer = null;
      }
      if (q.flushing) {
        return {
          ok: true,
          processedPickCodes: 0,
          parentDirsListed: 0,
          orphanDeferredCount: 0,
          confirmedDeadCount: 0,
          deletedStrmCount: 0,
          deletedSidecarCount: 0,
          removedManifestCount: 0,
          deletedCloudIndexCount: 0,
          circuitBroken: false,
          msg: '被动 502 死链复核正在执行中，跳过重入',
        };
      }

      const nowMs = opts?.nowMsOverride ?? Date.now();
      const nowSecVal = opts?.nowSecOverride ?? Math.floor(nowMs / 1000);
      const batchEntries = [...q.pending.values()].slice(0, PASSIVE_DEAD_VERIFY_MAX_BATCH);
      for (const entry of batchEntries) {
        q.pending.delete(entry.pickCode);
      }

      if (batchEntries.length === 0) {
        return {
          ok: true,
          processedPickCodes: 0,
          parentDirsListed: 0,
          orphanDeferredCount: 0,
          confirmedDeadCount: 0,
          deletedStrmCount: 0,
          deletedSidecarCount: 0,
          removedManifestCount: 0,
          deletedCloudIndexCount: 0,
          circuitBroken: false,
          msg: '被动 502 死链复核队列为空',
        };
      }

      if (this.cfg.strm_dead_check_enable === false) {
        return {
          ok: true,
          processedPickCodes: batchEntries.length,
          parentDirsListed: 0,
          orphanDeferredCount: 0,
          confirmedDeadCount: 0,
          deletedStrmCount: 0,
          deletedSidecarCount: 0,
          removedManifestCount: 0,
          deletedCloudIndexCount: 0,
          circuitBroken: false,
          msg: '已关闭 strm_dead_check_enable，跳过被动 502 死链复核',
        };
      }

      const cookie = this.secrets.cookie115.trim();
      if (!cookie) {
        const msg = '未配置 115 Cookie，被动 502 死链复核触发认证熔断（0 删除）';
        this.addLog('ERROR', '死链STRM检测', msg);
        return {
          ok: false,
          processedPickCodes: batchEntries.length,
          parentDirsListed: 0,
          orphanDeferredCount: 0,
          confirmedDeadCount: 0,
          deletedStrmCount: 0,
          deletedSidecarCount: 0,
          removedManifestCount: 0,
          deletedCloudIndexCount: 0,
          circuitBroken: true,
          abortedReason: 'auth_expired',
          msg,
        };
      }

      if (get115RateLimitState().backoffRemainingSec > 0) {
        const rem = get115RateLimitState().backoffRemainingSec;
        const msg = `115 处于风控冷却中（剩余 ${rem}s），中止本批被动 502 复核（0 删除）`;
        this.addLog('WARN', '死链STRM检测', msg);
        return {
          ok: false,
          processedPickCodes: batchEntries.length,
          parentDirsListed: 0,
          orphanDeferredCount: 0,
          confirmedDeadCount: 0,
          deletedStrmCount: 0,
          deletedSidecarCount: 0,
          removedManifestCount: 0,
          deletedCloudIndexCount: 0,
          circuitBroken: true,
          abortedReason: 'rate_limited',
          msg,
        };
      }

      q.flushing = true;
      try {
        const skipTopDirs = [this.cfg.instant_temp_subdir || '_temp'];
        const rootResolved = getStrmRootResolved(this.cfg.strm_dir);
        const allLocalRels = fs.existsSync(rootResolved)
          ? listLocalStrmRelPaths(rootResolved, skipTopDirs)
          : [];
        const totalStrms = allLocalRels.length;
        const manifest = fs.existsSync(rootResolved) ? loadStrmManifest(rootResolved) : {};
        const manifestByPickCode = new Map<string, { relPath: string; fid?: string; fileName: string }>();
        for (const entry of Object.values(manifest)) {
          if (entry?.pickCode && entry.relPath) {
            manifestByPickCode.set(entry.pickCode, {
              relPath: entry.relPath,
              fid: entry.fid || undefined,
              fileName: entry.fileName || path.posix.basename(entry.relPath),
            });
          }
        }

        const dbRows = this.db.findCloud115FilesByPickCodes(batchEntries.map((e) => e.pickCode));
        const dbRowByPc = new Map<string, (typeof dbRows)[number]>();
        for (const row of dbRows) {
          if (row.pickCode && !dbRowByPc.has(row.pickCode)) {
            dbRowByPc.set(row.pickCode, row);
          }
        }

        const folderCidByNormRel = new Map<string, { cid: string; relPath: string }>();
        for (const f of this.db.listCloud115FolderPaths()) {
          const norm = f.relPath.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '').toLowerCase();
          if (norm) folderCidByNormRel.set(norm, { cid: f.cid, relPath: f.relPath });
        }

        // Lazy fallback map if an orphan .strm is missing from both manifest and DB
        let localStrmByPc: Map<string, string> | null = null;
        const findRelPathOnDisk = (pc: string): string => {
          if (!localStrmByPc) {
            localStrmByPc = new Map<string, string>();
            for (const rel of allLocalRels) {
              const full = path.resolve(rootResolved, rel);
              if (!full.startsWith(rootResolved + path.sep)) continue;
              try {
                const extracted = extractPickCodeFromStrmContent(fs.readFileSync(full, 'utf8'));
                if (extracted && !localStrmByPc.has(extracted)) {
                  localStrmByPc.set(extracted, rel);
                }
              } catch {
                // ignore unreadable
              }
            }
          }
          return localStrmByPc.get(pc) || '';
        };

        interface ResolvedPassiveCandidate {
          entry: PassiveDeadPendingEntry;
          relPath: string;
          fileName: string;
          fid?: string;
          parentCid?: string;
          parentRelPath?: string;
        }

        const byParentCid = new Map<string, ResolvedPassiveCandidate[]>();
        const orphanCandidates: ResolvedPassiveCandidate[] = [];

        for (const entry of batchEntries) {
          const manHit = manifestByPickCode.get(entry.pickCode);
          const dbHit = dbRowByPc.get(entry.pickCode);
          let relPath = manHit?.relPath || '';
          if (!relPath && dbHit?.relPath && dbHit.name) {
            const strmName = `${dbHit.name.replace(/\.[^.]+$/, '')}.strm`;
            relPath = `${dbHit.relPath.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')}/${strmName}`;
          }
          if (!relPath) {
            relPath = findRelPathOnDisk(entry.pickCode);
          }
          if (!relPath) continue;

          const fileName = manHit?.fileName || dbHit?.name || path.posix.basename(relPath);
          const fid = manHit?.fid || dbHit?.fid || undefined;

          let parentCid = dbHit?.cid || '';
          let parentRelPath = dbHit?.relPath || '';
          if (!parentCid) {
            const dirPart = path.posix.dirname(relPath.replace(/\\/g, '/')).replace(/^\.$/, '');
            const folderHit = dirPart ? folderCidByNormRel.get(dirPart.toLowerCase()) : undefined;
            if (folderHit) {
              parentCid = folderHit.cid;
              parentRelPath = folderHit.relPath;
            }
          }

          const resolved: ResolvedPassiveCandidate = {
            entry,
            relPath,
            fileName,
            fid,
            parentCid: parentCid || undefined,
            parentRelPath: parentRelPath || undefined,
          };
          if (parentCid) {
            const list = byParentCid.get(parentCid) || [];
            list.push(resolved);
            byParentCid.set(parentCid, list);
          } else {
            orphanCandidates.push(resolved);
          }
        }

        const confirmedDead: PrunedDeadStrmItem[] = [];
        let parentDirsListed = 0;
        let orphanDeferredCount = 0;
        let abortedReason: DeadStrmAbortReason | undefined;
        let abortMsg = '';
        let cookieHealthResult: { ok: boolean; errorKind?: string; error?: string } | null = null;

        const ensureCookieHealthy = async (): Promise<boolean> => {
          if (cookieHealthResult) return cookieHealthResult.ok;
          cookieHealthResult = await runWith115Priority('normal', () =>
            probe115CookieHealthReal(cookie)
          );
          if (!cookieHealthResult.ok) {
            if (cookieHealthResult.errorKind === 'auth_expired') {
              abortedReason = 'auth_expired';
              abortMsg = `115 Cookie 健康探针失败（${cookieHealthResult.error || 'auth_expired'}），触发全局认证熔断（0 删除）`;
              emit115Alert('cookie_expired', abortMsg);
              this.addLog('ERROR', '死链STRM检测', abortMsg);
            } else if (cookieHealthResult.errorKind === 'rate_limited') {
              abortedReason = 'rate_limited';
              abortMsg = `115 Cookie 健康探针触发风控限流（${cookieHealthResult.error || 'rate_limited'}），中止本批（0 删除）`;
              this.addLog('WARN', '死链STRM检测', abortMsg);
            }
          }
          return cookieHealthResult.ok;
        };

        // Bucket A: Parent directory cid known -> 1 list115AllFilesReal call per parent dir
        for (const [parentCid, cands] of byParentCid.entries()) {
          if (abortedReason) break;
          const listed = await runWith115Priority('normal', () =>
            list115AllFilesReal(cookie, parentCid, 3000)
          );
          parentDirsListed += 1;

          if (!listed.ok) {
            const errKind = listed.rateLimited
              ? 'rate_limited'
              : classify115ResolveFailure({ message: listed.error });
            if (errKind === 'auth_expired') {
              abortedReason = 'auth_expired';
              abortMsg = `被动502父目录实证遭遇 115 认证失效（${listed.error || 'auth_expired'}），全局熔断（0 删除）`;
              emit115Alert('cookie_expired', abortMsg);
              this.addLog('ERROR', '死链STRM检测', abortMsg);
              break;
            }
            if (listed.rateLimited || errKind === 'rate_limited') {
              abortedReason = 'rate_limited';
              abortMsg = `被动502父目录实证遭遇 115 限流风控（${listed.error || 'rate_limited'}），中止本批（0 删除）`;
              this.addLog('WARN', '死链STRM检测', abortMsg);
              break;
            }
            // If parent directory itself no longer exists on 115, confirm cookie is healthy first
            if (/不存在|已失效/.test(listed.error || '')) {
              const healthy = await ensureCookieHealthy();
              if (abortedReason) break;
              if (healthy) {
                for (const c of cands) {
                  confirmedDead.push({
                    relPath: c.relPath,
                    fileName: c.fileName,
                    pickCode: c.entry.pickCode,
                    fid: c.fid,
                  });
                }
              }
            }
            continue;
          }

          // Refresh SQLite folder snapshot with authoritative live directory listing
          const folderRelPath =
            cands[0]?.parentRelPath ||
            path.posix.dirname(cands[0]?.relPath || '').replace(/^\.$/, '');
          saveCloud115FolderSnapshot(cookie, parentCid, listed.items, folderRelPath);

          const livePickCodes = new Set(listed.items.map((it) => it.pickCode).filter(Boolean));
          const liveFids = new Set(listed.items.map((it) => it.fid).filter(Boolean));
          for (const c of cands) {
            const existsByPc = livePickCodes.has(c.entry.pickCode);
            const existsByFid = Boolean(c.fid && liveFids.has(c.fid));
            if (!existsByPc && !existsByFid) {
              confirmedDead.push({
                relPath: c.relPath,
                fileName: c.fileName,
                pickCode: c.entry.pickCode,
                fid: c.fid,
              });
            }
          }
        }

        // Bucket B: Unknown parent cid (orphan STRM) -> require >= 60s second not_found + Cookie health probe
        const sleepFn =
          opts?.sleepFn || ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
        let orphanProbeIdx = 0;

        for (const c of orphanCandidates) {
          if (abortedReason) break;
          const pc = c.entry.pickCode;
          const prevFirst = q.orphanFirstSeen.get(pc);
          const firstNotFoundAt = prevFirst ? prevFirst.firstNotFoundAt : c.entry.firstSeenAt;
          const elapsedMs = nowMs - firstNotFoundAt;

          if (elapsedMs < ORPHAN_DEAD_REVERIFY_MIN_GAP_MS) {
            if (!prevFirst) {
              q.orphanFirstSeen.set(pc, {
                pickCode: pc,
                relPath: c.relPath,
                firstNotFoundAt,
                reason: c.entry.reason,
              });
            }
            orphanDeferredCount += 1;
            continue;
          }

          // >= 60s elapsed since first not_found: first verify 115 Cookie health!
          const healthy = await ensureCookieHealthy();
          if (abortedReason || !healthy) break;

          if (orphanProbeIdx > 0) {
            await sleepFn(DEAD_STRM_PROBE_MIN_INTERVAL_MS);
          }
          orphanProbeIdx += 1;

          const secondProbe = await runWith115Priority('normal', () =>
            resolve115ProDirectUrlReal({
              cookie,
              pickCode: pc,
              forceRefresh: true,
            })
          );
          if (secondProbe.ok) {
            q.orphanFirstSeen.delete(pc);
            continue;
          }
          if (secondProbe.errorKind === 'auth_expired') {
            abortedReason = 'auth_expired';
            abortMsg = `孤立 STRM 二次复核遭遇 115 认证失效（${secondProbe.error || 'auth_expired'}），全局熔断（0 删除）`;
            emit115Alert('cookie_expired', abortMsg);
            this.addLog('ERROR', '死链STRM检测', abortMsg);
            break;
          }
          if (secondProbe.errorKind === 'rate_limited') {
            abortedReason = 'rate_limited';
            abortMsg = `孤立 STRM 二次复核遭遇 115 限流风控（${secondProbe.error || 'rate_limited'}），中止本批（0 删除）`;
            notify115ExternalRateLimit(secondProbe.error || 'orphan probe rate limit');
            this.addLog('WARN', '死链STRM检测', abortMsg);
            break;
          }
          if (secondProbe.errorKind === 'not_found') {
            q.orphanFirstSeen.delete(pc);
            confirmedDead.push({
              relPath: c.relPath,
              fileName: c.fileName,
              pickCode: pc,
              fid: c.fid,
            });
          }
        }

        if (abortedReason === 'auth_expired' || abortedReason === 'rate_limited') {
          return {
            ok: false,
            processedPickCodes: batchEntries.length,
            parentDirsListed,
            orphanDeferredCount,
            confirmedDeadCount: confirmedDead.length,
            deletedStrmCount: 0,
            deletedSidecarCount: 0,
            removedManifestCount: 0,
            deletedCloudIndexCount: 0,
            circuitBroken: true,
            abortedReason,
            msg: abortMsg,
          };
        }

        // Batch circuit breaker (non-cloud_full > max(20, total * 15%))
        const fuseLimit = Math.max(DEAD_STRM_BATCH_FUSE_MIN, totalStrms * DEAD_STRM_BATCH_FUSE_RATIO);
        if (confirmedDead.length > fuseLimit) {
          const fuseMsg = `被动502死链清理触发批量熔断（0 删除）：拟删 ${confirmedDead.length}/${totalStrms} 个超过上限 max(20, total*15%)=${Math.floor(fuseLimit)}`;
          this.addLog('WARN', '死链STRM检测', fuseMsg);
          return {
            ok: true,
            processedPickCodes: batchEntries.length,
            parentDirsListed,
            orphanDeferredCount,
            confirmedDeadCount: confirmedDead.length,
            deletedStrmCount: 0,
            deletedSidecarCount: 0,
            removedManifestCount: 0,
            deletedCloudIndexCount: 0,
            circuitBroken: true,
            abortedReason: 'batch_circuit_breaker',
            msg: fuseMsg,
          };
        }

        if (confirmedDead.length === 0) {
          return {
            ok: true,
            processedPickCodes: batchEntries.length,
            parentDirsListed,
            orphanDeferredCount,
            confirmedDeadCount: 0,
            deletedStrmCount: 0,
            deletedSidecarCount: 0,
            removedManifestCount: 0,
            deletedCloudIndexCount: 0,
            circuitBroken: false,
            msg: `被动 502 复核完成：检查 ${batchEntries.length} 个 pickCode（查父目录 ${parentDirsListed} 次，孤立待二次复核 ${orphanDeferredCount} 个），无需删除`,
          };
        }

        const pruned = pruneConfirmedDeadStrmFiles({
          strmRoot: this.cfg.strm_dir,
          items: confirmedDead,
          onDeleteCloudIndex: ({ pickCodes, fids }) =>
            this.db.deleteCloud115FilesByPickCodesOrFids({ pickCodes, fids }),
          onWarn: (m) => this.addLog('WARN', '死链STRM清理', m),
        });

        const recovery =
          pruned.deletedItems.length > 0
            ? await this.applyDeadStrmRecoveryClosureReal({
                removedItems: pruned.deletedItems,
                source: 'passive_502',
                deletedCloudIndexCount: pruned.deletedCloudIndexCount,
                triggerEmbyRefresh: true,
                nowSecOverride: nowSecVal,
              })
            : undefined;

        return {
          ok: true,
          processedPickCodes: batchEntries.length,
          parentDirsListed,
          orphanDeferredCount,
          confirmedDeadCount: confirmedDead.length,
          deletedStrmCount: pruned.deletedStrmCount,
          deletedSidecarCount: pruned.deletedSidecarCount,
          removedManifestCount: pruned.removedManifestCount,
          deletedCloudIndexCount: recovery?.deletedCloudIndexCount ?? pruned.deletedCloudIndexCount,
          circuitBroken: false,
          recovery,
          msg:
            recovery?.summaryMsg ||
            `被动 502 复核完成：确认并清理死链 ${pruned.deletedStrmCount} 个`,
        };
      } finally {
        q.flushing = false;
      }
    }

    async runStrmHygieneReal(opts?: {
      dry?: boolean;
      cleanOutOfRange?: boolean;
      checkDeadLinks?: boolean;
      onlyTmdbIds?: number[];
      confirmedDeadPickCodes?: ReadonlySet<string>;
      confirmedDeadRelPaths?: ReadonlySet<string>;
      cloudFullConfirmed?: boolean;
      maxProbes?: number;
      probeIntervalMs?: number;
      sleepFn?: (ms: number) => Promise<void>;
      reconcileCounts?: boolean;
      triggerEmbyRefresh?: boolean;
      nowSecOverride?: number;
    }): Promise<StrmHygieneResult> {
      const dry = opts?.dry !== false;
      const checkDeadLinks = opts?.checkDeadLinks === true;
      const cleanOutOfRange =
        typeof opts?.cleanOutOfRange === 'boolean' ? opts.cleanOutOfRange : !checkDeadLinks;
      const skipTopDirs = [this.cfg.instant_temp_subdir || '_temp'];
      const nowSecVal = opts?.nowSecOverride ?? nowSec();

      let outOfRange: CleanOutOfRangeStrmsResult | undefined;
      let deadLinks: VerifyDeadStrmsResult | undefined;
      let deadRecovery: DeadStrmRecoverySummary | undefined;
      let reconciledCounts = false;
      let embyRefreshed = false;

      if (cleanOutOfRange) {
        outOfRange = cleanOutOfRangeStrmsReal({
          strmRoot: this.cfg.strm_dir,
          subs: this.subs,
          dry,
          skipTopDirs,
          onlyTmdbIds: opts?.onlyTmdbIds,
          confirmedDeadPickCodes: opts?.confirmedDeadPickCodes,
          confirmedDeadRelPaths: opts?.confirmedDeadRelPaths,
          onDeleteCloudIndex: ({ pickCodes, fids }) =>
            this.db.deleteCloud115FilesByPickCodesOrFids({ pickCodes, fids }),
          onWarn: (m) => {
            if (!dry) this.addLog('WARN', 'STRM假集号清理', m);
          },
        });

        if (!dry) {
          // Record Tier 3 protected overflow findings to audit_findings + WARN log (never auto-deleted)
          const protectedByShow = new Map<string, OutOfRangeStrmFinding[]>();
          for (const f of outOfRange.protectedFindings) {
            const list = protectedByShow.get(f.showRelDir) || [];
            list.push(f);
            protectedByShow.set(f.showRelDir, list);
          }
          const ts = nowSecVal;
          for (const [showRelDir, list] of protectedByShow.entries()) {
            const first = list[0];
            const eps = list.map((x) => `S${String(x.parsedSeason).padStart(2, '0')}E${x.parsedEpisode}`);
            const fp = crypto
              .createHash('sha1')
              .update(`tier3:${showRelDir}:${list.map((x) => x.relPath).sort().join('|')}`)
              .digest('hex')
              .slice(0, 16);
            const finding: FunctionalAuditFinding = {
              id: `strm_hygiene_tier3:${fp}`,
              entityKey: `local_strm:${showRelDir}`,
              entityType: 'library_item',
              scope: 'local_strm',
              severity: 'medium',
              category: 'mixed_files',
              title: `《${first.showTitle}》温和超集保护（${list.length} 个未删，请检查 TMDB 剧集组）`,
              currentPath: `/${showRelDir}`,
              boundTmdbId: first.tmdbId,
              boundTitle: first.showTitle,
              videoCount: list.length,
              sampleFiles: list.slice(0, 5).map((x) => x.fileName),
              detail: `检测到 ${list.length} 个超出 TMDB 默认分季上限的 STRM（${eps.slice(0, 6).join('、')}${eps.length > 6 ? ' 等' : ''}），因未绑定 TMDB 剧集组或云端文件仍存活，已按 Tier 3 规则保护跳过自动删除；建议在订阅详情中绑定对应 TMDB 剧集组后重扫。`,
              fingerprint: fp,
              status: 'open',
              detectedBy: 'rule',
              updatedAt: ts,
            };
            this.db.upsertAuditFinding(finding);
            this.addLog(
              'WARN',
              'STRM假集号保护',
              `《${first.showTitle}》保留 ${list.length} 个 Tier 3 温和溢出 STRM（${eps.slice(0, 5).join('、')}${eps.length > 5 ? ' 等' : ''}），请检查或绑定 TMDB 剧集组`
            );
          }

          // Record circuit-broken shows to audit_findings
          for (const show of outOfRange.shows) {
            if (!show.circuitBroken || !show.circuitBreakReason) continue;
            const fp = crypto
              .createHash('sha1')
              .update(`fuse:${show.showRelDir}:${show.tier2Count}:${show.totalLocalStrms}`)
              .digest('hex')
              .slice(0, 16);
            const finding: FunctionalAuditFinding = {
              id: `strm_hygiene_fuse:${fp}`,
              entityKey: `local_strm:${show.showRelDir}`,
              entityType: 'library_item',
              scope: 'local_strm',
              severity: 'high',
              category: 'mixed_files',
              title: `《${show.showTitle}》假集号清理触发防误删熔断`,
              currentPath: `/${show.showRelDir}`,
              boundTmdbId: show.tmdbId,
              boundTitle: show.showTitle,
              videoCount: show.tier2Count,
              detail: show.circuitBreakReason,
              fingerprint: fp,
              status: 'open',
              detectedBy: 'rule',
              updatedAt: ts,
            };
            this.db.upsertAuditFinding(finding);
          }

          if (outOfRange.deletedStrmCount > 0 || outOfRange.circuitBrokenShows > 0) {
            this.addLog(
              outOfRange.circuitBrokenShows > 0 ? 'WARN' : 'INFO',
              'STRM假集号清理',
              outOfRange.msg
            );
          }

          if (outOfRange.deletedStrmCount > 0) {
            if (opts?.reconcileCounts !== false) {
              this.reconcileAllSubscriptionsRealCounts({ silent: true });
              reconciledCounts = true;
            }
            if (opts?.triggerEmbyRefresh !== false && !checkDeadLinks) {
              embyRefreshed = await triggerDebouncedStrmEmbyRefresh(this);
            }
            this.persist();
          }
        }
      }

      if (checkDeadLinks) {
        const indexedPickCodes = new Set(
          this.db
            .listCloud115FilesWithRelPath()
            .map((r) => r.pickCode)
            .filter(Boolean)
        );
        deadLinks = await verifyAndPruneDeadStrmsReal({
          cookie: this.secrets.cookie115,
          strmRoot: this.cfg.strm_dir,
          dry,
          skipTopDirs,
          onlyTmdbIds: opts?.onlyTmdbIds,
          indexedPickCodes,
          confirmedDeadPickCodes: opts?.confirmedDeadPickCodes,
          confirmedDeadRelPaths: opts?.confirmedDeadRelPaths,
          cloudFullConfirmed: opts?.cloudFullConfirmed,
          maxProbes: opts?.maxProbes,
          probeIntervalMs: opts?.probeIntervalMs,
          sleepFn: opts?.sleepFn,
          onDeleteCloudIndex: ({ pickCodes, fids }) =>
            this.db.deleteCloud115FilesByPickCodesOrFids({ pickCodes, fids }),
          onWarn: (m) => this.addLog('WARN', '死链STRM检测', m),
          onError: (m) => this.addLog('ERROR', '死链STRM检测', m),
        });

        if (!dry && deadLinks.abortedReason === 'batch_circuit_breaker') {
          const fp = crypto
            .createHash('sha1')
            .update(`dead_fuse:${deadLinks.confirmedDeadCount}:${deadLinks.totalStrms}`)
            .digest('hex')
            .slice(0, 16);
          this.db.upsertAuditFinding({
            id: `strm_dead_fuse:${fp}`,
            entityKey: 'local_strm:dead_link_batch_fuse',
            entityType: 'library_item',
            scope: 'local_strm',
            severity: 'high',
            category: 'mixed_files',
            title: `502 死链 STRM 清理触发批量熔断（${deadLinks.confirmedDeadCount}/${deadLinks.totalStrms}）`,
            currentPath: '/',
            videoCount: deadLinks.confirmedDeadCount,
            sampleFiles: deadLinks.findings.slice(0, 5).map((f) => f.fileName),
            detail: deadLinks.msg,
            fingerprint: fp,
            status: 'open',
            detectedBy: 'rule',
            updatedAt: nowSecVal,
          });
          if (this.cfg.wecom_corpid && this.secrets.wecom_secret) {
            try {
              await this.sendWecomNotice({
                kind: 'alert',
                badge: '死链清理熔断',
                title: `502 死链清理触发批量熔断（0 删除）`,
                subtitle: deadLinks.msg,
                fields: [
                  {
                    label: '拟删数量',
                    value: `${deadLinks.confirmedDeadCount} / ${deadLinks.totalStrms} 个`,
                    icon: '🚨',
                    highlight: true,
                  },
                  { label: '熔断阈值', value: `max(20, total*15%) = ${deadLinks.fuseThreshold}`, icon: '🛡️' },
                ],
                footer: `${new Date().toLocaleString('zh-CN', { hour12: false })} · CloudSub`,
              });
            } catch {
              // non-fatal
            }
          }
        }

        if (!dry && deadLinks.deletedItems.length > 0) {
          deadRecovery = await this.applyDeadStrmRecoveryClosureReal({
            removedItems: deadLinks.deletedItems,
            source: 'hygiene_probe',
            deletedCloudIndexCount: deadLinks.deletedCloudIndexCount,
            triggerEmbyRefresh: opts?.triggerEmbyRefresh !== false,
            nowSecOverride: nowSecVal,
          });
          reconciledCounts = true;
          if (deadRecovery.embyRefreshed) embyRefreshed = true;
        }
      }

      if (!dry && !embyRefreshed && (outOfRange?.deletedStrmCount || 0) > 0 && opts?.triggerEmbyRefresh !== false) {
        embyRefreshed = await triggerDebouncedStrmEmbyRefresh(this);
      }

      const msgParts: string[] = [];
      if (outOfRange) msgParts.push(outOfRange.msg);
      if (deadLinks) msgParts.push(deadLinks.msg);
      if (msgParts.length === 0) {
        msgParts.push('未启用任何 STRM 巡检子项（请指定 cleanOutOfRange 或 checkDeadLinks）');
      }

      const overallOk = (outOfRange ? outOfRange.ok : true) && (deadLinks ? deadLinks.ok : true);

      return {
        ok: overallOk,
        dry,
        cleanOutOfRange,
        checkDeadLinks,
        outOfRange,
        deadLinks,
        deadRecovery,
        reconciledCounts,
        embyRefreshed,
        strmCount: countStrmFiles(this.cfg.strm_dir, skipTopDirs),
        msg: msgParts.join('；'),
      };
    }

    // ============================================================================
    // Local STRM Sidecar NFO & Artwork Scraper (Supports TMDB Episode Groups)
    // ============================================================================

    getStrmNfoJobState(): StrmNfoJobState {
      return { ...this.strmNfoJob };
    }

    getStrmNfoSummary(): {
      mode: StrmNfoMode;
      strmDir: string;
      totalShows: number;
      episodeGroupShows: number;
      job: StrmNfoJobState;
    } {
      const skipTopDirs = [this.cfg.instant_temp_subdir || '_temp'];
      const shows = discoverLocalStrmShows({
        strmRoot: this.cfg.strm_dir,
        skipTopDirs,
        subs: this.subs,
      });
      const episodeGroupShows = shows.filter((s) => Boolean(s.episodeGroupId)).length;
      return {
        mode: this.cfg.strm_nfo_mode || 'episode_group_only',
        strmDir: this.cfg.strm_dir || '',
        totalShows: shows.length,
        episodeGroupShows,
        job: this.getStrmNfoJobState(),
      };
    }

    async scrapeSingleStrmShowReal(params: {
      subId?: number;
      tmdbId?: number;
      mediaType?: MediaType;
      title?: string;
      year?: string;
      relDir?: string;
      episodeGroupId?: string;
      force?: boolean;
      refreshEmby?: boolean;
    }): Promise<StrmNfoShowScrapeResult> {
      const strmRoot = this.cfg.strm_dir;
      if (!strmRoot?.trim()) {
        return {
          ok: false,
          showRelDir: '',
          showTitle: params.title || '',
          tmdbId: Number(params.tmdbId || 0),
          mediaType: params.mediaType || 'tv',
          usedEpisodeGroup: false,
          nfoWritten: 0,
          nfoSkipped: 0,
          imagesDownloaded: 0,
          imagesSkipped: 0,
          episodesMatched: 0,
          episodesUnmatched: 0,
          msg: '尚未配置本地 STRM 输出目录',
        };
      }

      const sub =
        (params.subId ? this.subs.find((s) => s.id === params.subId) : undefined) ||
        (params.tmdbId
          ? this.subs.find(
              (s) =>
                s.tmdb_id === params.tmdbId &&
                (!params.mediaType || s.media_type === params.mediaType)
            )
          : undefined);

      const targetTmdbId = Number(params.tmdbId || sub?.tmdb_id || 0);
      const targetMediaType: MediaType = params.mediaType || sub?.media_type || 'tv';
      const targetTitle = String(params.title || sub?.official || sub?.title || '').trim();
      const targetYear = String(params.year || sub?.year || '').trim();
      const skipTopDirs = [this.cfg.instant_temp_subdir || '_temp'];

      const discovered = discoverLocalStrmShows({
        strmRoot,
        skipTopDirs,
        subs: this.subs,
      });

      let matched: DiscoveredLocalStrmShow | undefined;
      if (params.relDir) {
        const cleanRel = params.relDir.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '').toLowerCase();
        matched = discovered.find((d) => d.relDir.toLowerCase() === cleanRel);
      }
      if (!matched && sub?.id) {
        matched = discovered.find((d) => d.subId === sub.id);
      }
      if (!matched && targetTmdbId > 0) {
        matched =
          discovered.find((d) => d.tmdbId === targetTmdbId && d.mediaType === targetMediaType) ||
          discovered.find((d) => d.tmdbId === targetTmdbId);
      }
      if (!matched && targetTitle) {
        const normTarget = targetTitle.toLowerCase().replace(/[\s:：·\-—_,.，。()（）\[\]【】]/g, '');
        matched = discovered.find((d) => {
          if (d.mediaType !== targetMediaType) return false;
          const normD = d.titleHint.toLowerCase().replace(/[\s:：·\-—_,.，。()（）\[\]【】]/g, '');
          return Boolean(normTarget && (normD === normTarget || normD.includes(normTarget) || normTarget.includes(normD)));
        });
      }

      if (!matched) {
        return {
          ok: false,
          showRelDir: '',
          showTitle: targetTitle || `TMDB #${targetTmdbId}`,
          tmdbId: targetTmdbId,
          mediaType: targetMediaType,
          usedEpisodeGroup: false,
          nfoWritten: 0,
          nfoSkipped: 0,
          imagesDownloaded: 0,
          imagesSkipped: 0,
          episodesMatched: 0,
          episodesUnmatched: 0,
          msg: `本地 STRM 目录中暂未找到《${targetTitle || targetTmdbId}》的 .strm 文件，请先执行一次 STRM 同步或确认该片已入库`,
        };
      }

      const effectiveShow: DiscoveredLocalStrmShow = {
        ...matched,
        tmdbId: targetTmdbId > 0 && targetTmdbId < 900_000_000 ? targetTmdbId : matched.tmdbId,
        mediaType: targetMediaType || matched.mediaType,
        titleHint: targetTitle || matched.titleHint,
        yearHint: targetYear || matched.yearHint,
        episodeGroupId:
          params.episodeGroupId !== undefined
            ? params.episodeGroupId.trim() || undefined
            : sub?.tmdb_episode_group_id || matched.episodeGroupId,
        episodeGroupName: sub?.tmdb_episode_group_name || matched.episodeGroupName,
      };

      const res = await scrapeDiscoveredStrmShowReal({
        show: effectiveShow,
        strmRoot,
        tmdbBase: this.cfg.tmdb_base,
        tmdbApiKey: this.secrets.tmdb_api_key,
        downloadImages: this.cfg.strm_nfo_download_images !== false,
        lockdata: this.cfg.strm_nfo_lockdata !== false,
        force: params.force !== false,
        episodeGroupIdOverride: params.episodeGroupId,
      });

      let embyRefreshed = false;
      const shouldRefresh = params.refreshEmby !== false;
      if (
        res.ok &&
        shouldRefresh &&
        (res.nfoWritten > 0 || res.imagesDownloaded > 0) &&
        this.cfg.emby_url &&
        this.secrets.emby_api_key &&
        this.cfg.emby_server_mode !== 'pure_standalone'
      ) {
        const ref = await triggerEmbyRefreshReal({
          embyUrl: this.cfg.emby_url,
          apiKey: this.secrets.emby_api_key,
        });
        embyRefreshed = Boolean(ref.ok);
      }

      this.addLog(
        res.ok ? 'INFO' : 'WARN',
        'STRM刮削',
        `${res.msg}${embyRefreshed ? '，已通知 Emby 刷新' : ''}`
      );
      this.persist();
      return { ...res, embyRefreshed };
    }

    startStrmNfoScrapeBackground(opts?: {
      scope?: 'episode_group_only' | 'all';
      force?: boolean;
      delayMs?: number;
    }): StrmNfoJobState {
      const scope: 'episode_group_only' | 'all' =
        opts?.scope || (this.cfg.strm_nfo_mode === 'all' ? 'all' : 'episode_group_only');
      const force = opts?.force !== undefined ? Boolean(opts.force) : Boolean(this.cfg.strm_nfo_overwrite);

      if (this.strmNfoJob.running && !this.strmNfoJob.paused) {
        return this.getStrmNfoJobState();
      }

      if (!this.secrets.tmdb_api_key.trim()) {
        this.strmNfoJob = {
          ...this.strmNfoJob,
          running: false,
          paused: false,
          scope,
          force,
          finishedAt: nowSec(),
          lastSummary: '未配置 TMDB API Key，无法启动本地 STRM 刮削',
        };
        return this.getStrmNfoJobState();
      }

      const skipTopDirs = [this.cfg.instant_temp_subdir || '_temp'];
      const allShows = discoverLocalStrmShows({
        strmRoot: this.cfg.strm_dir,
        skipTopDirs,
        subs: this.subs,
      });

      const targets =
        scope === 'episode_group_only'
          ? allShows.filter((s) => Boolean(s.episodeGroupId))
          : allShows;

      if (targets.length === 0) {
        this.strmNfoQueueShows = [];
        this.strmNfoJob = {
          running: false,
          paused: false,
          scope,
          force,
          total: 0,
          processed: 0,
          scrapedShows: 0,
          nfoWritten: 0,
          imagesDownloaded: 0,
          failed: 0,
          skipped: allShows.length,
          currentTitle: '',
          startedAt: nowSec(),
          finishedAt: nowSec(),
          lastSummary:
            scope === 'episode_group_only'
              ? `本地 STRM 库共 ${allShows.length} 部，当前无已绑定 TMDB 剧集组的剧目`
              : '本地 STRM 目录为空，请先执行 STRM 同步',
        };
        return this.getStrmNfoJobState();
      }

      this.strmNfoQueueShows = targets;
      this.strmNfoPauseRequested = false;
      this.strmNfoJob = {
        running: true,
        paused: false,
        scope,
        force,
        total: targets.length,
        processed: 0,
        scrapedShows: 0,
        nfoWritten: 0,
        imagesDownloaded: 0,
        failed: 0,
        skipped: Math.max(0, allShows.length - targets.length),
        currentTitle: '',
        startedAt: nowSec(),
        finishedAt: 0,
        lastSummary: `已启动本地 STRM 刮削（${scope === 'all' ? '全库' : '仅剧集组'} · ${force ? '覆盖重刮' : '仅补缺'}），共 ${targets.length} 部`,
      };
      this.addLog('INFO', 'STRM刮削', this.strmNfoJob.lastSummary);
      this.runStrmNfoScrapeLoop(opts?.delayMs ?? 300);
      return this.getStrmNfoJobState();
    }

    pauseStrmNfoScrapeBackground(): StrmNfoJobState {
      if (!this.strmNfoJob.running) return this.getStrmNfoJobState();
      this.strmNfoPauseRequested = true;
      this.strmNfoJob = {
        ...this.strmNfoJob,
        running: false,
        paused: true,
        lastSummary: `已暂停本地 STRM 刮削（已完成 ${this.strmNfoJob.processed}/${this.strmNfoJob.total}，写入 NFO ${this.strmNfoJob.nfoWritten} 个）`,
      };
      this.addLog('INFO', 'STRM刮削', this.strmNfoJob.lastSummary);
      return this.getStrmNfoJobState();
    }

    resumeStrmNfoScrapeBackground(delayMs = 300): StrmNfoJobState {
      if (this.strmNfoJob.running) return this.getStrmNfoJobState();
      if (!this.strmNfoJob.paused || this.strmNfoQueueShows.length === 0) {
        return this.startStrmNfoScrapeBackground({
          scope: this.strmNfoJob.scope,
          force: this.strmNfoJob.force,
          delayMs,
        });
      }
      this.strmNfoPauseRequested = false;
      this.strmNfoJob = {
        ...this.strmNfoJob,
        running: true,
        paused: false,
        lastSummary: `已恢复本地 STRM 刮削，剩余 ${this.strmNfoQueueShows.length} 部`,
      };
      this.addLog('INFO', 'STRM刮削', this.strmNfoJob.lastSummary);
      this.runStrmNfoScrapeLoop(delayMs);
      return this.getStrmNfoJobState();
    }

    private runStrmNfoScrapeLoop(delayMs: number): void {
      if (this.strmNfoLoopPromise) return;
      const run = async () => {
        try {
          while (this.strmNfoQueueShows.length > 0) {
            if (this.strmNfoPauseRequested) {
              this.strmNfoJob = {
                ...this.strmNfoJob,
                running: false,
                paused: true,
                currentTitle: '',
                lastSummary: `已暂停本地 STRM 刮削（已完成 ${this.strmNfoJob.processed}/${this.strmNfoJob.total}，写入 NFO ${this.strmNfoJob.nfoWritten} 个）`,
              };
              return;
            }

            const target = this.strmNfoQueueShows.shift()!;
            this.strmNfoJob.currentTitle = target.titleHint;

            try {
              const res = await scrapeDiscoveredStrmShowReal({
                show: target,
                strmRoot: this.cfg.strm_dir,
                tmdbBase: this.cfg.tmdb_base,
                tmdbApiKey: this.secrets.tmdb_api_key,
                downloadImages: this.cfg.strm_nfo_download_images !== false,
                lockdata: this.cfg.strm_nfo_lockdata !== false,
                force: this.strmNfoJob.force,
              });
              if (res.ok) {
                this.strmNfoJob.scrapedShows += 1;
                this.strmNfoJob.nfoWritten += res.nfoWritten;
                this.strmNfoJob.imagesDownloaded += res.imagesDownloaded;
              } else {
                this.strmNfoJob.failed += 1;
              }
            } catch {
              this.strmNfoJob.failed += 1;
            }

            this.strmNfoJob.processed += 1;
            this.strmNfoJob.lastSummary = `本地 STRM 刮削中：${this.strmNfoJob.processed}/${this.strmNfoJob.total}（写入 NFO ${this.strmNfoJob.nfoWritten}，图片 ${this.strmNfoJob.imagesDownloaded}）`;

            if (this.strmNfoQueueShows.length > 0 && delayMs > 0 && !this.strmNfoPauseRequested) {
              await new Promise((resolve) => setTimeout(resolve, delayMs));
            }
          }

          let refreshedNote = '';
          if (
            (this.strmNfoJob.nfoWritten > 0 || this.strmNfoJob.imagesDownloaded > 0) &&
            this.cfg.emby_url &&
            this.secrets.emby_api_key &&
            this.cfg.emby_server_mode !== 'pure_standalone'
          ) {
            const ref = await triggerEmbyRefreshReal({
              embyUrl: this.cfg.emby_url,
              apiKey: this.secrets.emby_api_key,
            });
            if (ref.ok) refreshedNote = '，已通知 Emby 刷新';
          }

          const summary = `本地 STRM 刮削完成：处理 ${this.strmNfoJob.processed} 部（成功 ${this.strmNfoJob.scrapedShows}${this.strmNfoJob.failed > 0 ? `，失败 ${this.strmNfoJob.failed}` : ''}），写入 NFO ${this.strmNfoJob.nfoWritten} 个，下载图片 ${this.strmNfoJob.imagesDownloaded} 张${refreshedNote}`;
          this.strmNfoJob = {
            ...this.strmNfoJob,
            running: false,
            paused: false,
            currentTitle: '',
            finishedAt: nowSec(),
            lastSummary: summary,
          };
          this.addLog('INFO', 'STRM刮削', summary);
          this.persist();
        } finally {
          this.strmNfoLoopPromise = null;
        }
      };
      this.strmNfoLoopPromise = run();
    }

    async runSpecialsMergeToTvS00Real(opts?: {
      dry?: boolean;
      isAuto?: boolean;
      maxShows?: number;
      maxFiles?: number;
      circuitBreakShows?: number;
      sourceSubIds?: number[];
      triggerEmbyRefresh?: boolean;
      specialsByTmdbId?: Map<number, TmdbSpecialEpisodeItem[]> | Record<number, TmdbSpecialEpisodeItem[]>;
    }): Promise<SpecialsMergeResult> {
      const dry = opts?.dry !== false;
      const isAuto = Boolean(opts?.isAuto);
      if (isAuto && this.cfg.special_merge_to_tv_s00 === false) {
        return {
          ok: true,
          dry,
          scannedSources: 0,
          eligibleCount: 0,
          skippedLowConfidenceCount: 0,
          mergedShowsCount: 0,
          movedVideosCount: 0,
          skippedExistingVideosCount: 0,
          cleanedSourceDirsCount: 0,
          strmWrittenCount: 0,
          oldStrmRemovedCount: 0,
          oldSidecarsRemovedCount: 0,
          deletedSubsCount: 0,
          reassignedFoundCount: 0,
          reconciledTvSubIds: [],
          plans: [],
          msg: '已关闭 special_merge_to_tv_s00 开关，跳过定时存量剧场版归并',
        };
      }

      const specialsByTmdbId = new Map<number, TmdbSpecialEpisodeItem[]>();
      const tvCandidates = await this.buildSpecialsTvSubCandidates(this.subs, {
        allowFetch: true,
        specialsByTmdbId: opts?.specialsByTmdbId,
      });
      for (const c of tvCandidates) {
        if (c.specials.length > 0) {
          specialsByTmdbId.set(c.tmdb_id, c.specials);
        }
      }

      const customRules = parseWordsReplaceText(this.wordsReplaceText).rows;
      const res = await planAndExecuteSpecialsMergeToTvS00Real({
        cookie: this.secrets.cookie115,
        libraryRootCid: this.cfg.library_root_cid || '0',
        subs: [...this.subs],
        categoryDirs: this.cfg.category_dirs,
        tmdbBase: this.cfg.tmdb_base,
        tmdbApiKey: this.secrets.tmdb_api_key,
        customReplaceRules: customRules,
        specialsByTmdbId,
        db: this.db,
        upgradeDeleteOld: Boolean(this.cfg.upgrade_delete_old),
        dry,
        isAuto,
        maxShows: opts?.maxShows,
        maxFiles: opts?.maxFiles,
        circuitBreakShows: opts?.circuitBreakShows,
        sourceSubIds: opts?.sourceSubIds,
        strmConfig: {
          enable: this.cfg.strm_enable,
          dir: this.cfg.strm_dir,
          baseUrl: this.cfg.strm_base_url,
          secret: this.secrets.strm_secret,
        },
        onPlanApplied: (plan) => {
          let deletedSub = false;
          let reassignedFound = 0;

          // Step ⑥: Delete old independent subscription & re-attach found history to main TV sub
          if (plan.sourceSubId && plan.sourceSubId > 0) {
            for (const rec of this.found) {
              if (rec.sub_id === plan.sourceSubId) {
                rec.sub_id = plan.targetTvSubId;
                rec.sub_title = plan.targetTvTitle;
                reassignedFound += 1;
              }
            }
            for (const task of this.offlineTasks) {
              if (task.sub_id === plan.sourceSubId) {
                task.sub_id = plan.targetTvSubId;
                task.sub_title = plan.targetTvTitle;
              }
            }
            for (const p of this.pending) {
              if (p.sub_id === plan.sourceSubId && p.state === 'wait') {
                p.sub_id = plan.targetTvSubId;
                p.media_type = 'tv';
                p.tmdb_id = plan.targetTvTmdbId;
              }
            }
            this.suspects = this.suspects.filter((s) => s.sub_id !== plan.sourceSubId);
            const idx = this.subs.findIndex((s) => s.id === plan.sourceSubId);
            if (idx >= 0) {
              this.subs.splice(idx, 1);
              deletedSub = true;
            }
          }

          // Remove stale Emby library card for the migrated standalone movie folder
          if (plan.sourceTmdbId && plan.sourceMediaType === 'movie') {
            this.library = this.library.filter(
              (l) => !(l.tmdb_id === plan.sourceTmdbId && l.media_type === 'movie')
            );
          }

          // Reconcile target TV main subscription counts (updates special_eps from Season 00 on disk)
          const targetTvSub = this.subs.find((s) => s.id === plan.targetTvSubId);
          if (targetTvSub) {
            this.reconcileSubscriptionCountsFromLocalDisk(targetTvSub);
          }

          return { deletedSub, reassignedFound };
        },
      });

      // Step ⑦: Scrape Season 00 NFO/images & trigger ONE debounced Emby refresh
      if (!dry && res.ok && res.mergedShowsCount > 0) {
        if (
          this.cfg.strm_nfo_mode !== 'off' &&
          this.cfg.strm_enable &&
          this.secrets.tmdb_api_key.trim()
        ) {
          for (const tvSubId of res.reconciledTvSubIds) {
            try {
              await this.scrapeSingleStrmShowReal({
                subId: tvSubId,
                refreshEmby: false,
              });
            } catch {
              // non-fatal NFO scrape error
            }
          }
        }
        if (
          opts?.triggerEmbyRefresh !== false &&
          this.cfg.emby_auto_refresh &&
          this.cfg.emby_url &&
          this.secrets.emby_api_key &&
          this.cfg.emby_server_mode !== 'pure_standalone'
        ) {
          try {
            await triggerEmbyRefreshReal({
              embyUrl: this.cfg.emby_url,
              apiKey: this.secrets.emby_api_key,
            });
          } catch {
            // non-fatal Emby refresh error
          }
        }
      }

      if (!isAuto || res.mergedShowsCount > 0 || res.circuitBroken) {
        this.addLog(
          res.circuitBroken ? 'WARN' : res.ok ? 'INFO' : 'WARN',
          dry ? '剧场版归并演练' : isAuto ? '定时剧场版归并' : '剧场版归并执行',
          res.msg
        );
      }
      if (!dry && (res.mergedShowsCount > 0 || res.deletedSubsCount > 0)) {
        this.persist();
      }
      return res;
    }
  }
  mountPrototypeMethods(Target, StrmNfoStoreMixin);
}
