import path from 'node:path';
import type {
  ArchivedWorkReceipt,
  FoundRecord,
  MediaCategory,
  MediaRegion,
  MediaType,
  PendingItem,
  PendingStagedFileRef,
  Subscription,
} from '../../types/cloudsub.ts';
import {
  archive115StagingReal,
  archivePendingStagedItem115Real,
  detectTmdbCrossFormatConflictReal,
  getAliRateLimitState,
  hasActive115Receive,
  receiveAndArchive115Real,
  triggerEmbyRefreshReal,
} from '../drivers.ts';
import {
  classifyMediaCategory,
  evaluateMatchAndNaming,
  inferSmartRegion,
  parseWordsReplaceText,
} from '../matcher.ts';
import { aliShareRapidTransferTo115Real } from '../rapid115.ts';
import { summarizeArchivedEpisodes } from '../wecom.ts';
import type { CloudSubStore } from '../store.ts';
import { mountPrototypeMethods, nowSec } from './helpers.ts';

export interface TransferStoreMethods {
  recordTransfer(params: {
    subId: number;
    subTitle: string;
    cloud: '115' | 'aliyun';
    url: string;
    pw: string;
    note: string;
    score?: number;
    archivedEpisodeCount?: number;
    archivedEpisodeLabel?: string;
    tmdbIdOverride?: number;
    mediaTypeOverride?: MediaType;
    yearOverride?: string;
    categoryOverride?: MediaCategory;
    subCategoryOverride?: string;
    actualArchivePath?: string;
    actualShowFolderPath?: string;
    actualRenamedName?: string;
    actualOriginalName?: string;
    specialRoutedOverride?: boolean;
    actualSizeBytes?: number;
  }): FoundRecord;
  executeTransferReal(params: {
    subId: number;
    tmdbId?: number;
    mediaType?: 'movie' | 'tv';
    subTitle: string;
    year?: string;
    genres?: string[];
    region?: MediaRegion;
    cloud: '115' | 'aliyun';
    url: string;
    pw: string;
    note: string;
    score: number;
    prelistedAliFiles?: PendingStagedFileRef[];
    targetFolderHint?: string;
  }): Promise<{ ok: boolean; skippedDuplicate?: boolean; record?: FoundRecord; msg: string }>;
  archiveStaging115(dry: boolean, opts?: { auto?: boolean }): ReturnType<typeof archive115StagingReal>;
  archivePendingStagingItem115(item: PendingItem, sub: Subscription): ReturnType<typeof archivePendingStagedItem115Real>;
}

declare module '../store.ts' {
  interface CloudSubStore extends TransferStoreMethods {}
}

export function applyTransferMethods(Target: typeof CloudSubStore): void {
  class TransferStoreMixin extends Target {
    /**
     * Executes the full ttd-free pipeline:
     * Transfer (115/Aliyun) -> Canonical Rename -> Automatic Category Archive -> STRM -> Auto Emby Refresh + Ingest Log
     */
    recordTransfer(params: {
      subId: number;
      subTitle: string;
      cloud: '115' | 'aliyun';
      url: string;
      pw: string;
      note: string;
      score?: number;
      archivedEpisodeCount?: number;
      archivedEpisodeLabel?: string;
      tmdbIdOverride?: number;
      mediaTypeOverride?: MediaType;
      yearOverride?: string;
      categoryOverride?: MediaCategory;
      subCategoryOverride?: string;
      actualArchivePath?: string;
      actualShowFolderPath?: string;
      actualRenamedName?: string;
      actualOriginalName?: string;
      specialRoutedOverride?: boolean;
      actualSizeBytes?: number;
    }): FoundRecord {
      const t = nowSec();
      const sub =
        (params.subId ? this.subs.find((s) => s.id === params.subId) : undefined) ||
        (params.tmdbIdOverride
          ? this.subs.find(
              (s) =>
                s.tmdb_id === params.tmdbIdOverride &&
                (!params.mediaTypeOverride || s.media_type === params.mediaTypeOverride)
            )
          : undefined);
      const rank = this.rankings.find(
        (r) =>
          (params.tmdbIdOverride && r.tmdb_id === params.tmdbIdOverride) ||
          (sub && r.tmdb_id === sub.tmdb_id) ||
          r.title === params.subTitle
      );
      const mediaType = params.mediaTypeOverride || sub?.media_type || rank?.media_type || 'tv';
      const genres = sub?.genres || rank?.genres || [];
      const region = inferSmartRegion({
        region: sub?.region || rank?.region,
        title: params.subTitle,
        alias: sub?.alias,
        overview: sub?.overview || rank?.overview,
      });
      const tmdbId = params.tmdbIdOverride || sub?.tmdb_id || rank?.tmdb_id || 9000000 + this.nextFoundId;
      const year = params.yearOverride || sub?.year || rank?.year || '2025';
      const parsedRules = parseWordsReplaceText(this.wordsReplaceText);

      const evalRes = evaluateMatchAndNaming({
        subTitle: params.subTitle,
        subYear: year,
        tmdbId,
        mediaType,
        genres,
        region,
        categoryOverride: params.categoryOverride || sub?.category_override,
        alias: sub?.alias,
        overview: sub?.overview || rank?.overview,
        libraryRootPath: this.cfg.library_root_path,
        categoryDirs: this.cfg.category_dirs,
        note: params.actualRenamedName || params.note,
        seasonMap: sub?.season_map,
        customReplaceRules: parsedRules.rows,
      });

      const libRoot = this.cfg.library_root_path.replace(/\/+$/, '');
      const joinLibPath = (rel: string) => {
        const cleaned = rel.trim();
        if (!cleaned) return '';
        if (cleaned.startsWith('/')) return cleaned;
        return libRoot ? `${libRoot}/${cleaned.replace(/^\/+/, '')}` : cleaned;
      };

      const effCategory: MediaCategory = params.categoryOverride || evalRes.category;
      const effSubCategory: string = params.subCategoryOverride || evalRes.sub_category;
      const effRenamedName = params.actualRenamedName || evalRes.formatted_file;
      const effOriginalName = (params.actualOriginalName || params.note).slice(0, 76);
      const effSpecialRouted = params.specialRoutedOverride ?? evalRes.is_special;
      const parentArchiveDir = params.actualArchivePath
        ? joinLibPath(params.actualArchivePath)
        : evalRes.archive_path.slice(0, evalRes.archive_path.lastIndexOf('/'));
      const refreshStatus = this.cfg.emby_auto_refresh ? '自动刷新成功' : '等待下次扫描';
      const msg =
        params.cloud === '115'
          ? `115 转存 → 规范改名 → 归档至「${effCategory}/${effSubCategory}」→ Emby ${refreshStatus}`
          : `阿里秒传 → 规范改名 → 归档至「${effCategory}/${effSubCategory}」→ Emby ${refreshStatus}`;

      const rec: FoundRecord = {
        id: ++this.nextFoundId,
        sub_id: sub?.id ?? params.subId,
        sub_title: params.subTitle,
        cloud: params.cloud,
        url: params.url,
        pw: params.pw,
        note: params.note,
        score: params.score ?? evalRes.score,
        matched: true,
        transferred: true,
        archive_path: parentArchiveDir,
        msg,
        created_at: t,
        updated_at: t,
      };
      this.found.unshift(rec);

      const deltaEps = Math.max(0, params.archivedEpisodeCount ?? 1);

      // Update subscription episode coverage using real deduplicated local archive files whenever available
      // (NEVER blindly stack `have_eps + deltaEps` across repeated transfers!)
      if (sub) {
        const localReal = this.getRealLocalArchivedCounts(sub);
        const effTotal = sub.media_type === 'movie' ? Math.max(1, sub.total_eps) : sub.total_eps;
        if (localReal) {
          sub.have_eps = localReal.regularCount;
          sub.special_eps = localReal.specialCount;
          sub.missing_eps = effTotal > 0 ? Math.max(0, effTotal - sub.have_eps) : 0;
        } else {
          // Fallback when local STRM directory does not exist (e.g. STRM disabled):
          // avoid stacking whole-batch duplicate counts blindly on top of existing have_eps
          if (sub.media_type === 'movie') {
            sub.have_eps = deltaEps > 0 ? 1 : sub.have_eps;
            sub.missing_eps = Math.max(0, effTotal - sub.have_eps);
          } else if (deltaEps > 0) {
            const nextHave = deltaEps === 1 ? sub.have_eps + 1 : Math.max(sub.have_eps, deltaEps);
            sub.have_eps = effTotal > 0 ? Math.min(effTotal, nextHave) : nextHave;
            sub.missing_eps = effTotal > 0 ? Math.max(0, effTotal - sub.have_eps) : 0;
          }
          if (effSpecialRouted) sub.special_eps += 1;
        }
        sub.skip_rounds = 0;
        sub.miss_rounds = 0;
        sub.last_poll_at = t;
        this.suspects = this.suspects.filter((sp) => sp.sub_id !== sub.id);
        this.applyCompletionPolicy(sub);
      }

      // Record in Archive Ledger
      this.archiveLedger.unshift({
        id: ++this.nextLedgerId,
        sub_id: sub?.id ?? params.subId,
        sub_title: params.subTitle,
        original_name: effOriginalName,
        renamed_name: effRenamedName,
        category: effCategory,
        sub_category: effSubCategory,
        archive_path: parentArchiveDir,
        special_routed: effSpecialRouted,
        emby_refreshed: this.cfg.emby_auto_refresh,
        ts: t,
      });

      // Upsert Emby Media Library inventory
      const qualityLabel = evalRes.tag_string ? evalRes.tag_string.split('.').slice(0, 3).join(' · ') : '4K · HEVC';
      const existingLib = this.library.find((l) => l.tmdb_id === tmdbId && l.media_type === mediaType);
      const libFolder = params.actualShowFolderPath
        ? joinLibPath(params.actualShowFolderPath)
        : params.actualArchivePath
          ? joinLibPath(params.actualArchivePath)
          : [
              libRoot,
              classifyMediaCategory({
                mediaType,
                genres,
                region,
                categoryOverride: params.categoryOverride || sub?.category_override,
                title: params.subTitle,
                alias: sub?.alias,
                note: params.note,
                overview: sub?.overview || rank?.overview,
                categoryDirs: this.cfg.category_dirs,
              }).categoryFolder,
              effSubCategory,
              evalRes.formatted_dir,
            ].join('/');

      const realSizeGb =
        params.actualSizeBytes && params.actualSizeBytes > 0
          ? Math.round((params.actualSizeBytes / (1024 * 1024 * 1024)) * 10) / 10
          : null;

      if (existingLib) {
        existingLib.have_eps = sub
          ? sub.have_eps
          : Math.min(existingLib.total_eps || existingLib.have_eps + deltaEps, existingLib.have_eps + deltaEps);
        if (effSpecialRouted) existingLib.special_eps += 1;
        existingLib.file_count = Math.max(existingLib.file_count, existingLib.have_eps || deltaEps);
        if (realSizeGb !== null) {
          existingLib.size_gb =
            mediaType === 'movie'
              ? realSizeGb
              : Math.round((existingLib.size_gb + realSizeGb) * 10) / 10;
        } else {
          existingLib.size_gb = Math.round((existingLib.size_gb + 4.2 * deltaEps) * 10) / 10;
        }
        if (params.actualShowFolderPath || params.actualArchivePath) {
          existingLib.library_path = libFolder;
        }
        existingLib.quality = qualityLabel;
        existingLib.updated_at = t;
      } else {
        const totalEps = sub?.total_eps || rank?.episodes || (mediaType === 'movie' ? 1 : 24);
        this.library.unshift({
          id: `lib_${tmdbId}`,
          tmdb_id: tmdbId,
          title: params.subTitle,
          year,
          media_type: mediaType,
          category: effCategory,
          sub_category: effSubCategory,
          poster: sub?.poster || rank?.poster || '',
          library_path: libFolder,
          quality: qualityLabel,
          have_eps: sub ? sub.have_eps : Math.min(totalEps, deltaEps),
          total_eps: totalEps,
          special_eps: mediaType === 'tv' && effSpecialRouted ? 1 : 0,
          file_count: deltaEps,
          size_gb: realSizeGb !== null ? realSizeGb : mediaType === 'movie' ? 28.4 : Math.round(4.6 * deltaEps * 10) / 10,
          emby_item_id: `emby_${88200 + this.library.length}`,
          updated_at: t,
        });
      }

      // Append Ingest Record
      const epLabel =
        params.archivedEpisodeLabel ||
        (mediaType === 'movie'
          ? '正片'
          : `S${String(evalRes.season).padStart(2, '0')}E${(evalRes.episode || String(sub?.have_eps || 1)).padStart(2, '0')}`);

      this.ingested.unshift({
        id: ++this.nextIngestId,
        tmdb_id: tmdbId,
        title: params.subTitle,
        media_type: mediaType,
        category: effCategory,
        sub_category: effSubCategory,
        archive_path: parentArchiveDir,
        quality: qualityLabel,
        episode_label: epLabel,
        emby_refresh_status: refreshStatus,
        ts: t,
      });

      this.addLog('INFO', '自动归档入库', `[#${sub?.id ?? params.subId} ${params.subTitle}] ${msg}`);
      this.persist();
      return rec;
    }

    /**
     * Schedules a debounced, single-flight Emby library re-sync right after an archive triggers
     * Emby refresh so CloudSub's local `library` table picks up the newly indexed item within seconds
     * instead of waiting for the 30-minute periodic `emby_sync` cron.
     */
    private schedulePostTransferEmbySync(label: string) {
      if (this.cfg.emby_server_mode !== 'pure_standalone' && !(this.cfg.emby_url && this.secrets.emby_api_key)) {
        return;
      }
      if (this.embyPostRefreshTimer) {
        clearTimeout(this.embyPostRefreshTimer);
        this.embyPostRefreshTimer = null;
      }
      this.embyPostRefreshTimer = setTimeout(() => {
        this.embyPostRefreshTimer = null;
        if (this.embyPostRefreshInFlight) return;
        this.embyPostRefreshInFlight = true;
        void this.syncEmbyLibraryReal()
          .then((res) => {
            if (res.live) {
              this.addLog('INFO', 'Emby库即时对账', `[${label}] 归档后已自动同步 Emby 片库（${res.items} 部 / ${res.files} 文件）`);
              this.persist();
            }
          })
          .catch(() => {
            // Non-fatal: periodic emby_sync job will retry
          })
          .finally(() => {
            this.embyPostRefreshInFlight = false;
          });
      }, 4500);
      if (typeof this.embyPostRefreshTimer.unref === 'function') {
        this.embyPostRefreshTimer.unref();
      }
    }

    /**
     * Executes a real cloud transfer when 115 Cookie is configured, then renames,
     * creates 4-category target path, moves files, triggers Emby refresh & WeCom notify,
     * and persists everything into SQLite.
     */
    private normalizeTransferUrlKey(rawUrl: string): string {
      const trimmed = String(rawUrl || '').trim();
      if (!trimmed) return '';
      try {
        const u = new URL(trimmed);
        return `${u.hostname.toLowerCase()}${u.pathname.replace(/\/+$/, '')}`;
      } catch {
        return trimmed.toLowerCase();
      }
    }

    async executeTransferReal(params: {
      subId: number;
      tmdbId?: number;
      mediaType?: 'movie' | 'tv';
      subTitle: string;
      year?: string;
      genres?: string[];
      region?: MediaRegion;
      cloud: '115' | 'aliyun';
      url: string;
      pw: string;
      note: string;
      score: number;
      prelistedAliFiles?: PendingStagedFileRef[];
      targetFolderHint?: string;
    }): Promise<{ ok: boolean; skippedDuplicate?: boolean; record?: FoundRecord; msg: string }> {
      const urlLockKey = this.normalizeTransferUrlKey(params.url);
      if (urlLockKey && this.inFlightTransferUrls.has(urlLockKey)) {
        return {
          ok: false,
          skippedDuplicate: true,
          msg: '该分享链接正在转存处理中，已自动拦截重复并发任务',
        };
      }
      if (urlLockKey) this.inFlightTransferUrls.add(urlLockKey);
      try {
        return await this.executeTransferRealUnlocked(params);
      } finally {
        if (urlLockKey) this.inFlightTransferUrls.delete(urlLockKey);
      }
    }

    private async executeTransferRealUnlocked(params: {
      subId: number;
      tmdbId?: number;
      mediaType?: 'movie' | 'tv';
      subTitle: string;
      year?: string;
      genres?: string[];
      region?: MediaRegion;
      cloud: '115' | 'aliyun';
      url: string;
      pw: string;
      note: string;
      score: number;
      prelistedAliFiles?: PendingStagedFileRef[];
      targetFolderHint?: string;
    }): Promise<{ ok: boolean; skippedDuplicate?: boolean; record?: FoundRecord; msg: string }> {
      const sub = this.subs.find((s) => s.id === params.subId) || this.subs.find((s) => s.tmdb_id === params.tmdbId);
      if (sub) {
        await this.enrichSubscriptionMetadata(sub);
      }
      const rank = this.rankings.find((r) => r.tmdb_id === (sub?.tmdb_id || params.tmdbId));
      const mediaType = params.mediaType || sub?.media_type || rank?.media_type || 'tv';
      const year = params.year || sub?.year || rank?.year || '';
      const genres =
        params.genres && params.genres.length > 0
          ? params.genres
          : sub?.genres?.length
            ? sub.genres
            : rank?.genres || [];
      const region = inferSmartRegion({
        region: params.region || sub?.region || rank?.region,
        title: params.subTitle,
        alias: sub?.alias,
        overview: sub?.overview || rank?.overview,
      });
      const tmdbId = params.tmdbId || sub?.tmdb_id || 0;

      const customRules = parseWordsReplaceText(this.wordsReplaceText).rows;
      const transferCls = classifyMediaCategory({
        mediaType,
        genres,
        region,
        categoryOverride: sub?.category_override,
        title: params.subTitle,
        alias: sub?.alias,
        overview: sub?.overview || rank?.overview,
      });
      const crossConflict = await detectTmdbCrossFormatConflictReal({
        base: this.cfg.tmdb_base,
        apiKey: this.secrets.tmdb_api_key,
        title: params.subTitle,
        tmdbId,
        mediaType,
        subCategory: transferCls.category,
        subYear: year,
      });

      const isPermanentShareFailure = (errMsg: string): boolean =>
        /(链接已过期|分享已取消|涉嫌违规|访问码错误|链接已失效|你已经转存过该文件|share_link is cancelled|share_link is forbidden|share_link is not found|ShareLink\.(Cancelled|Expired|Forbidden)|115 秒传库暂未收录|未发现可秒传的视频文件|已被违规屏蔽)/i.test(
          errMsg
        );

      const recordDeadOrDuplicateLink = (errMsg: string, alreadyExists = false) => {
        if (!params.url || this.found.some((f) => f.url === params.url)) return;
        const t = nowSec();
        this.found.unshift({
          id: ++this.nextFoundId,
          sub_id: params.subId,
          sub_title: params.subTitle,
          cloud: params.cloud,
          url: params.url,
          pw: params.pw,
          note: params.note,
          score: params.score,
          matched: alreadyExists,
          transferred: alreadyExists,
          msg: errMsg,
          created_at: t,
          updated_at: t,
        });
      };

      // Track real transfer outputs for accurate episode counts & rich WeCom notifications
      let transferredFiles: Array<{ oldName: string; newName: string }> = [];
      let archivedWorks: ArchivedWorkReceipt[] = [];
      let strmGenerated = 0;
      let upgradedCleaned = 0;
      let routedOtherCount = 0;
      let excludedCount = 0;
      const allowUpgradeDoneSubs = this.cfg.done_action === 'keep';
      const subCeilingInfo =
        sub && this.cfg.done_action === 'keep' ? this.getEffectiveQualityCeilingForSub(sub) : undefined;
      const effectiveQualityCeiling = subCeilingInfo?.ceiling;
      const rejectAboveCeilingRemux = Boolean(this.cfg.upgrade_reject_above_ceiling_remux);

      // If real 115 cookie is present, execute real 115 API transfer/rename/archive + STRM!
      if (this.secrets.cookie115.trim()) {
        if (params.cloud === '115') {
          const realRes = await receiveAndArchive115Real({
            cookie: this.secrets.cookie115,
            shareUrl: params.url,
            sharePw: params.pw,
            stagingCid: this.cfg.cdir_cid || '0',
            libraryRootCid: this.cfg.library_root_cid || '0',
            sourceSubId: sub?.id || params.subId,
            title: params.subTitle,
            year,
            tmdbId,
            mediaType,
            genres,
            region,
            categoryOverride: sub?.category_override,
            alias: [sub?.alias, rank?.original_title].filter(Boolean).join(', ') || undefined,
            shareNote: params.note,
            overview: sub?.overview || rank?.overview,
            seasonMap: sub?.season_map,
            totalEps: sub?.total_eps,
            airedEps: sub?.aired_eps,
            tmdbStatus: sub?.tmdb_status,
            hasEpisodeGroup: Boolean((sub?.tmdb_episode_group_id || '').trim()),
            excludeWords: [sub?.exclude_words, this.cfg.exclude_words].filter(Boolean).join(','),
            noiseWords: this.cfg.noise_words,
            allSubs: this.subs,
            customReplaceRules: customRules,
            categoryDirs: this.cfg.category_dirs,
            upgradeDeleteOld: Boolean(this.cfg.upgrade_delete_old),
            allowUpgradeDoneSubs,
            qualityCeiling: effectiveQualityCeiling,
            rejectAboveCeilingRemux,
            hasCrossFormatCounterpart: crossConflict.hasConflict,
            counterpartYear: crossConflict.conflictYear,
            strmConfig: {
              enable: this.cfg.strm_enable,
              dir: this.cfg.strm_dir,
              baseUrl: this.cfg.strm_base_url,
              secret: this.secrets.strm_secret,
            },
            onVideosReady: ({ archivePath, videos }) => {
              if (!videos.length) return;
              const cat: MediaCategory =
                sub?.category_override ||
                (genres.some((g) => /纪录|documentary/i.test(g))
                  ? '纪录片'
                  : genres.some((g) => /动画|动漫|animation/i.test(g))
                    ? '动漫'
                    : mediaType === 'movie'
                      ? '电影'
                      : '剧集');
              this.recordStandaloneArchivedFiles({
                title: params.subTitle,
                year,
                tmdbId: tmdbId || undefined,
                mediaType,
                category: cat,
                poster: sub?.poster || rank?.poster || '',
                overview: sub?.overview || rank?.overview || '',
                genres,
                folderPath: archivePath || params.subTitle,
                files: videos.map((v) => ({
                  pickCode: v.pickCode,
                  fid: v.fid,
                  fileName: v.finalName,
                  relPath: v.seasonDir ? `${archivePath}/${v.seasonDir}/${v.finalName}` : `${archivePath}/${v.finalName}`,
                })),
              });
            },
          });
          if (!realRes.ok) {
            const alreadyExists = realRes.msg.includes('你已经转存过该文件');
            if (alreadyExists) {
              recordDeadOrDuplicateLink(realRes.msg, true);
              this.addLog('INFO', '115已存在跳过', `[${params.subTitle}] ${realRes.msg}（已记入去重列表，不再重复转存）`);
            } else {
              if (isPermanentShareFailure(realRes.msg)) {
                recordDeadOrDuplicateLink(realRes.msg, false);
              }
              this.addLog('WARN', '115真实转存失败', `[${params.subTitle}] ${realRes.msg}`);
            }
            this.persist();
            return { ok: false, msg: realRes.msg };
          }
          transferredFiles = realRes.renamedFiles || [];
          archivedWorks = realRes.archivedWorks || [];
          strmGenerated = realRes.strmGenerated || 0;
          upgradedCleaned = realRes.upgradedCleaned || 0;
          routedOtherCount = realRes.routedOtherCount || 0;
          excludedCount = realRes.excludedCount || 0;
          this.addLog('INFO', '115真实转存', `[${params.subTitle}] ${realRes.msg}`);
          if (realRes.discoveredSeries && realRes.discoveredSeries.length > 0) {
            await this.handleDiscoveredCompanionSeries(realRes.discoveredSeries);
          }
          // If every target episode in this share already existed on 115 at >= quality,
          // record URL as seen/deduped and do NOT inflate have_eps or send duplicate notifications!
          if (realRes.receivedCount === 0 && (realRes.skippedExistingCount || 0) > 0) {
            recordDeadOrDuplicateLink(realRes.msg, true);
            if (sub) {
              this.clearSubscriptionSuspect(sub.id, true);
              this.reconcileSubscriptionCountsFromLocalDisk(sub);
            }
            this.persist();
            return { ok: true, skippedDuplicate: true, msg: realRes.msg };
          }
        } else {
          if (this.cfg.ali_auth_circuit_open) {
            const msg = '阿里云盘认证熔断已触发，请先在「网盘与分类路径」重新扫码登录或点击重连阿里云盘';
            this.addLog('WARN', '阿里→115秒传拦截', `[${params.subTitle}] ${msg}`);
            this.persist();
            return { ok: false, msg };
          }
          const aliRl = getAliRateLimitState();
          if (aliRl.backoffRemainingSec > 0) {
            const msg = `阿里云盘频率保护冷却中（剩余 ${aliRl.backoffRemainingSec} 秒），已跳过本次阿里→115 秒传`;
            this.addLog('WARN', '阿里风控保护', `[${params.subTitle}] ${msg}`);
            this.persist();
            return { ok: false, msg };
          }
          const rapid = await aliShareRapidTransferTo115Real({
            cookie115: this.secrets.cookie115,
            aliRefreshToken: this.secrets.ali_refresh_token,
            onRotatedAliToken: (newRt) => {
              this.secrets.ali_refresh_token = newRt;
              this.persist();
            },
            onAliFatalAuth: () => {
              this.cfg.ali_auth_circuit_open = true;
              this.persist();
            },
            aliParentId: this.cfg.ali_parent_id || 'root',
            shareUrl: params.url,
            sharePw: params.pw,
            libraryRootCid: this.cfg.library_root_cid || '0',
            sourceSubId: sub?.id || params.subId,
            title: params.subTitle,
            year,
            tmdbId,
            mediaType,
            genres,
            region,
            categoryOverride: sub?.category_override,
            alias: [sub?.alias, rank?.original_title].filter(Boolean).join(', ') || undefined,
            shareNote: params.note,
            overview: sub?.overview || rank?.overview,
            seasonMap: sub?.season_map,
            totalEps: sub?.total_eps,
            airedEps: sub?.aired_eps,
            tmdbStatus: sub?.tmdb_status,
            hasEpisodeGroup: Boolean((sub?.tmdb_episode_group_id || '').trim()),
            excludeWords: [sub?.exclude_words, this.cfg.exclude_words].filter(Boolean).join(','),
            noiseWords: this.cfg.noise_words,
            allSubs: this.subs,
            customReplaceRules: customRules,
            categoryDirs: this.cfg.category_dirs,
            upgradeDeleteOld: Boolean(this.cfg.upgrade_delete_old),
            allowUpgradeDoneSubs,
            qualityCeiling: effectiveQualityCeiling,
            rejectAboveCeilingRemux,
            hasCrossFormatCounterpart: crossConflict.hasConflict,
            counterpartYear: crossConflict.conflictYear,
            strmConfig: {
              enable: this.cfg.strm_enable,
              dir: this.cfg.strm_dir,
              baseUrl: this.cfg.strm_base_url,
              secret: this.secrets.strm_secret,
            },
            prelistedFiles: params.prelistedAliFiles,
            targetFolderHint: params.targetFolderHint,
          });
          if (!rapid.ok) {
            if (isPermanentShareFailure(rapid.msg)) {
              recordDeadOrDuplicateLink(rapid.msg, false);
            }
            this.addLog('WARN', '阿里→115秒传失败', `[${params.subTitle}] ${rapid.msg}`);
            this.persist();
            return { ok: false, msg: rapid.msg };
          }
          transferredFiles = rapid.renamedFiles || [];
          archivedWorks = rapid.archivedWorks || [];
          strmGenerated = rapid.strmGenerated || 0;
          upgradedCleaned = rapid.upgradedCleaned || 0;
          routedOtherCount = rapid.routedOtherCount || 0;
          excludedCount = rapid.excludedCount || 0;
          this.addLog('INFO', '阿里→115秒传', `[${params.subTitle}] ${rapid.msg}`);
          if (rapid.discoveredSeries && rapid.discoveredSeries.length > 0) {
            await this.handleDiscoveredCompanionSeries(rapid.discoveredSeries);
          }
          // If every target episode in this share was already archived locally at >= quality,
          // do NOT record a duplicate transfer or inflate have_eps — just reconcile from disk!
          if (rapid.rapidCount === 0 && (rapid.skippedExistingCount || 0) > 0) {
            recordDeadOrDuplicateLink(rapid.msg, true);
            if (sub) {
              this.clearSubscriptionSuspect(sub.id, true);
              this.reconcileSubscriptionCountsFromLocalDisk(sub);
            }
            this.persist();
            return { ok: true, skippedDuplicate: true, msg: rapid.msg };
          }
        }
      }

      // Record transfer(s), archive ledger, library update, and ingest record per ACTUAL archived work.
      // When files were cross-routed to other subscriptions (e.g. a movie bundle confirmed from a TV sub),
      // credit ONLY the subscriptions whose files actually landed — never inflate the target sub or write phantom paths!
      let rec: FoundRecord;
      let notifyTitle = params.subTitle;
      let notifyYear = year;
      let notifyTmdbId = tmdbId;
      let notifyMediaType: MediaType = mediaType;
      let notifySub: Subscription | undefined = sub;
      let notifyCategory: MediaCategory = transferCls.category;
      let notifySubCategory = transferCls.subCategory;
      let notifyEvalNote = transferredFiles[0]?.newName || params.note;
      let epSummary: ReturnType<typeof summarizeArchivedEpisodes>;

      if (archivedWorks.length > 0) {
        const recorded: Array<{ work: ArchivedWorkReceipt; workSub?: Subscription; rec: FoundRecord; epSummary: ReturnType<typeof summarizeArchivedEpisodes> }> = [];
        for (const work of archivedWorks) {
          const workSub =
            (work.subId ? this.subs.find((s) => s.id === work.subId) : undefined) ||
            (work.tmdbId
              ? this.subs.find((s) => s.tmdb_id === work.tmdbId && s.media_type === work.mediaType)
              : undefined);
          const workTitle = workSub?.official || workSub?.title || work.title;
          const workTmdbId = workSub?.tmdb_id || work.tmdbId;
          const workYear = workSub?.year || work.year;
          const workEpSummary = summarizeArchivedEpisodes({
            mediaType: work.mediaType,
            renamedFiles: work.renamedFiles,
            fallbackNote: work.renamedFiles[0]?.newName || params.note,
          });
          const workRec = this.recordTransfer({
            ...params,
            subId: workSub?.id ?? work.subId,
            subTitle: workTitle,
            note: work.renamedFiles[0]?.newName || params.note,
            archivedEpisodeCount: workEpSummary.count,
            archivedEpisodeLabel: workEpSummary.shortLabel,
            tmdbIdOverride: workTmdbId,
            mediaTypeOverride: work.mediaType,
            yearOverride: workYear,
            categoryOverride: work.category,
            subCategoryOverride: work.subCategory,
            actualArchivePath: work.archivePath,
            actualShowFolderPath: work.showFolderPath,
            actualRenamedName: work.renamedFiles[0]?.newName,
            actualOriginalName: work.renamedFiles[0]?.oldName || params.note,
            specialRoutedOverride: work.specialRouted,
            actualSizeBytes: work.sizeBytes,
          });
          recorded.push({ work, workSub, rec: workRec, epSummary: workEpSummary });
        }
        const primary = recorded[0];
        rec = primary.rec;
        notifyTitle =
          recorded.length > 1
            ? `${primary.work.title} 等 ${recorded.length} 部作品`
            : primary.workSub?.official || primary.workSub?.title || primary.work.title;
        notifyYear = recorded.length > 1 ? '' : primary.workSub?.year || primary.work.year;
        notifyTmdbId = primary.workSub?.tmdb_id || primary.work.tmdbId;
        notifyMediaType = primary.work.mediaType;
        notifySub = primary.workSub;
        notifyCategory = primary.work.category;
        notifySubCategory = primary.work.subCategory;
        notifyEvalNote = primary.work.renamedFiles[0]?.newName || params.note;
        epSummary =
          recorded.length > 1
            ? {
                count: recorded.reduce((acc, r) => acc + r.epSummary.count, 0),
                shortLabel: `共 ${recorded.length} 部`,
                summary: recorded.map((r) => `${r.work.title}（${r.epSummary.shortLabel}）`).slice(0, 4).join('、'),
                items: recorded.flatMap((r) => r.epSummary.items).slice(0, 10),
              }
            : primary.epSummary;
      } else {
        const previewEval = evaluateMatchAndNaming({
          subTitle: params.subTitle,
          subYear: year,
          tmdbId,
          mediaType,
          genres,
          region,
          categoryOverride: sub?.category_override,
          alias: sub?.alias,
          overview: sub?.overview || rank?.overview,
          libraryRootPath: this.cfg.library_root_path,
          categoryDirs: this.cfg.category_dirs,
          note: transferredFiles[0]?.newName || params.note,
          seasonMap: sub?.season_map,
          customReplaceRules: customRules,
        });
        epSummary = summarizeArchivedEpisodes({
          mediaType,
          renamedFiles: transferredFiles,
          fallbackNote: params.note,
          fallbackSeason: previewEval.season,
          fallbackEpisode: previewEval.episode,
        });
        rec = this.recordTransfer({
          ...params,
          archivedEpisodeCount: epSummary.count,
          archivedEpisodeLabel: epSummary.shortLabel,
        });
      }

      const previewEval = evaluateMatchAndNaming({
        subTitle: notifyTitle,
        subYear: notifyYear,
        tmdbId: notifyTmdbId,
        mediaType: notifyMediaType,
        genres: notifySub?.genres || genres,
        region: notifySub?.region || region,
        categoryOverride: notifyCategory,
        alias: notifySub?.alias,
        overview: notifySub?.overview || rank?.overview,
        libraryRootPath: this.cfg.library_root_path,
        categoryDirs: this.cfg.category_dirs,
        note: notifyEvalNote,
        seasonMap: notifySub?.season_map,
        customReplaceRules: customRules,
      });

      // Optional local STRM sidecar NFO + artwork scraping right BEFORE Emby refresh so Emby reads
      // episode-group NFO & stills in a single scan pass (never modifies 115 cloud files)
      if (
        strmGenerated > 0 &&
        this.cfg.strm_enable &&
        this.cfg.strm_nfo_mode !== 'off' &&
        this.cfg.emby_server_mode !== 'pure_standalone' &&
        this.secrets.tmdb_api_key.trim() &&
        (this.cfg.strm_nfo_mode === 'all' || Boolean(notifySub?.tmdb_episode_group_id))
      ) {
        try {
          await this.scrapeSingleStrmShowReal({
            subId: notifySub?.id,
            tmdbId: notifyTmdbId,
            mediaType: notifyMediaType,
            title: notifyTitle,
            year: notifyYear,
            force: false,
            refreshEmby: false,
          });
        } catch (err) {
          // Non-fatal: continue to Emby refresh, but log the pre-refresh STRM NFO/artwork scrape failure.
          console.warn(`[CloudSub:transfer] Pre-refresh STRM NFO scrape failed (${notifyTitle}):`, err);
        }
      }

      // Trigger real Emby library refresh if Emby is configured, then schedule a short debounced sync
      // so CloudSub's library index picks up Emby's real item ID without waiting 30 minutes.
      let embyStatusText = this.cfg.emby_auto_refresh ? '等待 Emby 配置' : '未开启自动刷新';
      if (this.cfg.emby_auto_refresh && this.cfg.emby_url && this.secrets.emby_api_key) {
        const ref = await triggerEmbyRefreshReal({
          embyUrl: this.cfg.emby_url,
          apiKey: this.secrets.emby_api_key,
        });
        if (!ref.skipped) {
          this.addLog(ref.ok ? 'INFO' : 'WARN', 'Emby自动刷新', `[${notifyTitle}] ${ref.msg}`);
          embyStatusText = ref.ok ? 'Emby 已触发自动刷新' : `刷新异常（${ref.msg}）`;
        } else {
          embyStatusText = 'Emby 刚刚已刷新（防抖跳过）';
        }
        if (ref.ok || ref.skipped) {
          this.schedulePostTransferEmbySync(notifyTitle);
        }
      }

      // Send rich WeChat-compatible WeCom notification if configured
      if (this.cfg.wecom_corpid && this.secrets.wecom_secret) {
        const qualityText = previewEval.tag_string
          ? previewEval.tag_string.split('.').slice(0, 4).join(' · ')
          : '标准高清';
        const sourceParts = [params.cloud === '115' ? '115 原链' : '阿里→115 秒传'];
        if (strmGenerated > 0) sourceParts.push(`STRM +${strmGenerated}`);
        if (upgradedCleaned > 0) sourceParts.push(`洗版清理 ${upgradedCleaned} 个旧版`);
        if (routedOtherCount > 0) sourceParts.push(`分流其他订阅 ${routedOtherCount} 个`);
        if (excludedCount > 0) sourceParts.push(`过滤异类 ${excludedCount} 个`);

        const latestLib = this.library.find((l) => l.tmdb_id === notifyTmdbId && l.media_type === notifyMediaType);
        if (notifySub && notifySub.status === 'done') {
          this.evaluateAndApplySubscriptionGraduation(notifySub, { preserveManual: true });
        }
        const haveEps = notifySub?.have_eps ?? latestLib?.have_eps ?? epSummary.count;
        const totalEps = notifySub?.total_eps ?? latestLib?.total_eps ?? 0;
        const jumpUrl =
          this.cfg.emby_url ||
          this.cfg.public_url ||
          (notifyTmdbId ? `https://www.themoviedb.org/${notifyMediaType}/${notifyTmdbId}` : '');

        await this.sendWecomNotice({
          kind: 'archive',
          badge: upgradedCleaned > 0 || archivedWorks.some((w) => w.routedDoneUpgrade) ? '洗版升级' : '已入库',
          title: `${notifyTitle}${notifyYear ? ` (${notifyYear})` : ''}`,
          subtitle: `本次归档：${epSummary.summary}`,
          posterUrl: notifySub?.poster || rank?.poster || latestLib?.poster || '',
          jumpUrl,
          btnText: this.cfg.emby_url ? '打开Emby' : '查看详情',
          fields: [
            { label: '画质规格', value: qualityText, icon: '🎞️', highlight: true },
            { label: '归档分类', value: `${notifyCategory} / ${notifySubCategory}`, icon: '📁' },
            { label: '来源通道', value: sourceParts.join(' · '), icon: '☁️' },
            { label: '媒体库', value: embyStatusText, icon: '🔄' },
            { label: '归档路径', value: rec.archive_path || '', icon: '📂' },
          ],
          progress:
            notifyMediaType === 'tv' && archivedWorks.length <= 1
              ? { have: haveEps, total: totalEps, label: '追更进度' }
              : undefined,
          detailItems: epSummary.items,
          overview: notifySub?.overview || rank?.overview || '',
          footer: `${new Date().toLocaleString('zh-CN', { hour12: false })} · 云影订阅 CloudSub`,
        });
      }

      this.persist();
      return { ok: true, record: rec, msg: rec.msg };
    }

    async archiveStaging115(dry: boolean, opts?: { auto?: boolean }) {
      const isAuto = Boolean(opts?.auto);
      const stagingCid = String(this.cfg.cdir_cid || '').trim();
      const libRootCid = String(this.cfg.library_root_cid || '').trim();

      if (isAuto) {
        if (!this.secrets.cookie115.trim()) {
          return {
            ok: true,
            dry,
            scannedVideos: 0,
            matchedCount: 0,
            archivedCount: 0,
            unmatchedCount: 0,
            strmGenerated: 0,
            junkCleaned: 0,
            renamedFiles: [] as Array<{ oldName: string; newName: string }>,
            archivedTitles: [] as string[],
            preview: [] as Array<{ fileName: string; targetPath: string; finalName: string; matchedBy: string }>,
            msg: '未登录 115 网盘，跳过中转自动整理',
          };
        }
        if (!stagingCid || stagingCid === '0' || (libRootCid && stagingCid === libRootCid)) {
          return {
            ok: true,
            dry,
            scannedVideos: 0,
            matchedCount: 0,
            archivedCount: 0,
            unmatchedCount: 0,
            strmGenerated: 0,
            junkCleaned: 0,
            renamedFiles: [] as Array<{ oldName: string; newName: string }>,
            archivedTitles: [] as string[],
            preview: [] as Array<{ fileName: string; targetPath: string; finalName: string; matchedBy: string }>,
            msg: '未配置独立 115 中转暂存目录（不可为根目录或与媒体库根目录相同），已跳过自动整理',
          };
        }
        if (hasActive115Receive()) {
          return {
            ok: true,
            dry,
            scannedVideos: 0,
            matchedCount: 0,
            archivedCount: 0,
            unmatchedCount: 0,
            strmGenerated: 0,
            junkCleaned: 0,
            renamedFiles: [] as Array<{ oldName: string; newName: string }>,
            archivedTitles: [] as string[],
            preview: [] as Array<{ fileName: string; targetPath: string; finalName: string; matchedBy: string }>,
            msg: '115 正在执行分享转存，已礼让跳过本次中转自动整理',
          };
        }
      }

      const protectedFolderNames: string[] = [];
      for (const p of this.pending) {
        if (p.state === 'wait' && p.from_staging) {
          if (p.title) protectedFolderNames.push(p.title);
          const rawMatch = p.note.match(/【同系列发现】([^（(]+)/);
          if (rawMatch?.[1]) protectedFolderNames.push(rawMatch[1].trim());
        }
      }

      const parsedRules = parseWordsReplaceText(this.wordsReplaceText);
      const res = await archive115StagingReal({
        cookie: this.secrets.cookie115,
        stagingCid: stagingCid || '0',
        libraryRootCid: libRootCid || '0',
        subs: this.subs,
        categoryDirs: this.cfg.category_dirs,
        tmdbBase: this.cfg.tmdb_base,
        tmdbApiKey: this.secrets.tmdb_api_key,
        customReplaceRules: parsedRules.rows,
        excludeWords: this.cfg.exclude_words,
        noiseWords: this.cfg.noise_words,
        minScore: this.cfg.min_score,
        upgradeDeleteOld: Boolean(this.cfg.upgrade_delete_old),
        protectedFolderNames,
        skipRecentRxMinutes: isAuto ? 3 : 0,
        dry,
        strmConfig: {
          enable: this.cfg.strm_enable,
          dir: this.cfg.strm_dir,
          baseUrl: this.cfg.strm_base_url,
          secret: this.secrets.strm_secret,
        },
      });

      const quietEmptyAuto = isAuto && res.ok && res.scannedVideos === 0 && (res.junkCleaned || 0) === 0;
      if (!quietEmptyAuto) {
        this.addLog(
          res.ok ? 'INFO' : 'WARN',
          dry ? '存量归档演练' : isAuto ? '中转自动整理' : '存量分类归档',
          res.msg
        );
      }

      if (!dry && res.ok && res.archivedCount > 0) {
        let embyRefreshed = false;
        if (this.cfg.emby_auto_refresh && this.cfg.emby_url && this.secrets.emby_api_key) {
          const embyRes = await triggerEmbyRefreshReal({
            embyUrl: this.cfg.emby_url,
            apiKey: this.secrets.emby_api_key,
          });
          embyRefreshed = Boolean(embyRes.ok);
        }

        if (this.cfg.wecom_corpid && this.secrets.wecom_secret) {
          const titleList = (res.archivedTitles || []).slice(0, 4);
          const titleLabel =
            titleList.length > 0
              ? titleList.map((t) => `《${t}》`).join('、') +
                ((res.archivedTitles || []).length > 4 ? ` 等 ${res.archivedTitles.length} 部` : '')
              : `${res.archivedCount} 个视频`;
          const hasSeriesPattern = (res.renamedFiles || []).some((f) => /S\d{2}E\d{2,4}/i.test(f.newName));
          const epInfo = summarizeArchivedEpisodes({
            mediaType: hasSeriesPattern ? 'tv' : 'movie',
            renamedFiles: res.renamedFiles || [],
          });
          const epLabel = epInfo.count > 0 ? epInfo.summary : `共 ${res.archivedCount} 个视频`;
          const fields: Array<{ label: string; value: string; icon?: string; highlight?: boolean }> = [
            { label: '归档作品', value: titleLabel, icon: '🎬', highlight: true },
            { label: '本次入库', value: epLabel, icon: '🎞️', highlight: true },
          ];
          if (res.strmGenerated > 0) {
            fields.push({ label: 'STRM 生成', value: `${res.strmGenerated} 个 302 播放入口`, icon: '⚡' });
          }
          if ((res.junkCleaned || 0) > 0) {
            fields.push({ label: '顺带清理', value: `移出残留刮削文件 ${res.junkCleaned} 项`, icon: '🧹' });
          }
          if (embyRefreshed) {
            fields.push({ label: 'Emby 刷新', value: '已触发媒体库刷新', icon: '📺' });
          }
          void this.sendWecomNotice({
            kind: 'archive',
            badge: isAuto ? '中转自动整理' : '存量归档',
            title: `中转目录自动归档 ${res.archivedCount} 个视频`,
            subtitle: `${titleLabel} · ${epLabel}`,
            jumpUrl: this.cfg.public_url,
            btnText: '查看入库记录',
            fields,
            detailItems: epInfo.items,
            footer: `${new Date().toLocaleString('zh-CN', { hour12: false })} · CloudSub`,
          });
        }
      }

      this.persist();
      return res;
    }

    async archivePendingStagingItem115(item: PendingItem, sub: Subscription) {
      const stagingCid = String(this.cfg.cdir_cid || '').trim();
      const libRootCid = String(this.cfg.library_root_cid || '').trim();
      const parsedRules = parseWordsReplaceText(this.wordsReplaceText);
      const rawMatch = item.note.match(/【同系列发现】([^（(]+)/);
      const rawFolderHint = rawMatch?.[1]?.trim() || item.title;

      const res = await archivePendingStagedItem115Real({
        cookie: this.secrets.cookie115,
        stagingCid,
        libraryRootCid: libRootCid || '0',
        sub,
        categoryDirs: this.cfg.category_dirs,
        customReplaceRules: parsedRules.rows,
        excludeWords: this.cfg.exclude_words,
        noiseWords: this.cfg.noise_words,
        upgradeDeleteOld: Boolean(this.cfg.upgrade_delete_old),
        stagingFiles: item.staging_files,
        stagingFolderCids: item.staging_folder_cids,
        stagingRxCid: item.staging_rx_cid,
        rawFolderHint,
        strmConfig: {
          enable: this.cfg.strm_enable,
          dir: this.cfg.strm_dir,
          baseUrl: this.cfg.strm_base_url,
          secret: this.secrets.strm_secret,
        },
      });

      this.addLog(
        res.ok ? 'INFO' : 'WARN',
        res.usedDirectFileList ? '待确认直归档' : '待确认定向归档',
        `《${sub.official || sub.title}》：${res.msg}`
      );

      if (res.ok && res.archivedCount > 0) {
        let embyRefreshed = false;
        if (this.cfg.emby_auto_refresh && this.cfg.emby_url && this.secrets.emby_api_key) {
          const embyRes = await triggerEmbyRefreshReal({
            embyUrl: this.cfg.emby_url,
            apiKey: this.secrets.emby_api_key,
          });
          embyRefreshed = Boolean(embyRes.ok);
        }

        if (this.cfg.wecom_corpid && this.secrets.wecom_secret) {
          const title = sub.official || sub.title;
          const epInfo = summarizeArchivedEpisodes({
            mediaType: sub.media_type,
            renamedFiles: res.renamedFiles || [],
          });
          const epLabel = epInfo.count > 0 ? epInfo.summary : `共 ${res.archivedCount} 个视频`;
          const fields: Array<{ label: string; value: string; icon?: string; highlight?: boolean }> = [
            { label: '归档作品', value: `《${title}》`, icon: '🎬', highlight: true },
            { label: '本次入库', value: epLabel, icon: '🎞️', highlight: true },
          ];
          if (res.archivePath) {
            fields.push({ label: '入库路径', value: res.archivePath, icon: '📁' });
          }
          if (res.strmGenerated > 0) {
            fields.push({ label: 'STRM 生成', value: `${res.strmGenerated} 个 302 播放入口`, icon: '⚡' });
          }
          if (embyRefreshed) {
            fields.push({ label: 'Emby 刷新', value: '已触发媒体库刷新', icon: '📺' });
          }
          void this.sendWecomNotice({
            kind: 'archive',
            badge: '待确认归档',
            title: `《${title}》定向归档 ${res.archivedCount} 个视频`,
            subtitle: epLabel,
            posterUrl: sub.poster || item.poster,
            jumpUrl: this.cfg.public_url,
            btnText: '查看入库记录',
            fields,
            detailItems: epInfo.items,
            footer: `${new Date().toLocaleString('zh-CN', { hour12: false })} · CloudSub`,
          });
        }
      }

      this.persist();
      return res;
    }
  }
  mountPrototypeMethods(Target, TransferStoreMixin);
}
