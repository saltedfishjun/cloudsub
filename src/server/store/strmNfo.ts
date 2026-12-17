import crypto from 'node:crypto';
import type {
  FunctionalAuditFinding,
  MediaType,
  StrmNfoJobState,
  StrmNfoMode,
  StrmNfoShowScrapeResult,
  TmdbSpecialEpisodeItem,
} from '../../types/cloudsub.ts';
import {
  discoverLocalStrmShows,
  scrapeDiscoveredStrmShowReal,
  type DiscoveredLocalStrmShow,
} from '../strmNfoScraper.ts';
import {
  planAndExecuteSpecialsMergeToTvS00Real,
  triggerEmbyRefreshReal,
  type SpecialsMergeResult,
} from '../drivers.ts';
import { parseWordsReplaceText } from '../matcher.ts';
import {
  cleanOutOfRangeStrmsReal,
  countStrmFiles,
  reconcileStrmFromCloud115DbReal,
  sync115LibraryToStrmReal,
  type CleanOutOfRangeStrmsResult,
  type OutOfRangeStrmFinding,
  type StrmBlockedForeignEpisodeInfo,
} from '../strm.ts';
import type { CloudSubStore } from '../store.ts';
import { mountPrototypeMethods, nowSec } from './helpers.ts';

const HYGIENE_EMBY_REFRESH_DEBOUNCE_MS = 30_000;
const lastStrmEmbyRefreshAt = new WeakMap<CloudSubStore, number>();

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

export interface StrmHygieneDeadLinksPlaceholder {
  ok: boolean;
  notImplemented: boolean;
  dry: boolean;
  msg: string;
}

export interface StrmHygieneResult {
  ok: boolean;
  dry: boolean;
  cleanOutOfRange: boolean;
  checkDeadLinks: boolean;
  outOfRange?: CleanOutOfRangeStrmsResult;
  deadLinks?: StrmHygieneDeadLinksPlaceholder;
  reconciledCounts: boolean;
  embyRefreshed: boolean;
  strmCount: number;
  msg: string;
}

export interface StrmNfoStoreMethods {
  syncStrmLibraryReal(opts?: {
    mode?: 'auto' | 'db' | 'cloud';
    cleanOutOfRange?: boolean;
  }): Promise<{
    ok: boolean;
    mode?: 'db_reconcile' | 'cloud_full';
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
    reconcileCounts?: boolean;
    triggerEmbyRefresh?: boolean;
  }): Promise<StrmHygieneResult>;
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
    }): Promise<{
      ok: boolean;
      mode?: 'db_reconcile' | 'cloud_full';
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
      circuitBroken?: boolean;
      strmCount: number;
      msg: string;
    }> {
      const mode = opts?.mode || 'cloud';
      const skipTopDirs = [this.cfg.instant_temp_subdir || '_temp'];
      const shouldCleanOutOfRange =
        typeof opts?.cleanOutOfRange === 'boolean'
          ? opts.cleanOutOfRange
          : this.cfg.strm_auto_clean_out_of_range !== false;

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

      if (mode === 'auto' || mode === 'db') {
        const indexedFolders = this.db.countCloud115IndexedFoldersWithPath();
        if (indexedFolders > 0) {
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

        this.addLog(
          'INFO',
          'STRM核对',
          '本地 SQLite 尚无 115 目录路径索引，首次自动执行一次云端全量同步并建立索引（后续定时核对将直读数据库，0 次 115 请求）'
        );
      }

      const res = await sync115LibraryToStrmReal({
        cookie: this.secrets.cookie115,
        libraryRootCid: this.cfg.library_root_cid || '0',
        strmRoot: this.cfg.strm_dir,
        baseUrl: this.cfg.strm_base_url,
        secret: this.secrets.strm_secret,
        pruneOrphans: this.cfg.strm_prune_orphans !== false,
        syncSubtitles: this.cfg.strm_sync_subtitles !== false,
        deleteCloudOnMissing: Boolean(this.cfg.strm_delete_cloud_on_missing),
        skipTopDirs,
        subs: this.subs,
        onBlockedForeignEpisode: handleBlockedForeign,
      });
      flushBlockedForeignLog(res.blockedForeignCount || 0);
      this.addLog(res.ok && !res.circuitBroken ? 'INFO' : 'WARN', 'STRM同步', res.msg);

      let outOfRangeResult: CleanOutOfRangeStrmsResult | undefined;
      let outOfRangeCleaned = 0;
      if (res.ok && shouldCleanOutOfRange) {
        const hygiene = await this.runStrmHygieneReal({
          dry: false,
          cleanOutOfRange: true,
          checkDeadLinks: false,
          reconcileCounts: false,
          triggerEmbyRefresh: false,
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
      const finalMsg =
        outOfRangeCleaned > 0
          ? `${res.msg}；自动清理假集号 STRM ${outOfRangeCleaned} 个`
          : res.msg;
      return {
        ...res,
        mode: 'cloud_full',
        outOfRangeCleaned,
        outOfRangeResult,
        strmCount: countStrmFiles(this.cfg.strm_dir, skipTopDirs),
        msg: finalMsg,
      };
    }

    async runStrmHygieneReal(opts?: {
      dry?: boolean;
      cleanOutOfRange?: boolean;
      checkDeadLinks?: boolean;
      onlyTmdbIds?: number[];
      confirmedDeadPickCodes?: ReadonlySet<string>;
      confirmedDeadRelPaths?: ReadonlySet<string>;
      reconcileCounts?: boolean;
      triggerEmbyRefresh?: boolean;
    }): Promise<StrmHygieneResult> {
      const dry = opts?.dry !== false;
      const checkDeadLinks = opts?.checkDeadLinks === true;
      const cleanOutOfRange =
        typeof opts?.cleanOutOfRange === 'boolean' ? opts.cleanOutOfRange : !checkDeadLinks;
      const skipTopDirs = [this.cfg.instant_temp_subdir || '_temp'];

      let outOfRange: CleanOutOfRangeStrmsResult | undefined;
      let deadLinks: StrmHygieneDeadLinksPlaceholder | undefined;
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
          const ts = nowSec();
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
            if (opts?.triggerEmbyRefresh !== false) {
              embyRefreshed = await triggerDebouncedStrmEmbyRefresh(this);
            }
            this.persist();
          }
        }
      }

      if (checkDeadLinks) {
        deadLinks = {
          ok: true,
          notImplemented: true,
          dry,
          msg: '502 死链 STRM 自动检测尚未启用（将于 Phase 4 实现，当前为占位返回）',
        };
      }

      const msgParts: string[] = [];
      if (outOfRange) msgParts.push(outOfRange.msg);
      if (deadLinks) msgParts.push(deadLinks.msg);
      if (msgParts.length === 0) {
        msgParts.push('未启用任何 STRM 巡检子项（请指定 cleanOutOfRange 或 checkDeadLinks）');
      }

      return {
        ok: outOfRange ? outOfRange.ok : true,
        dry,
        cleanOutOfRange,
        checkDeadLinks,
        outOfRange,
        deadLinks,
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
