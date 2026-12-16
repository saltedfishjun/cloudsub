import type {
  LibraryItem,
  LibraryItemManageDetail,
  LibraryRectifyApplyResult,
  LibraryRectifyItem,
  LibraryRectifyScanResult,
  LibraryRectifyTargetRoot,
  LibraryRectifyTaskState,
  MediaCategory,
  MediaRegion,
  MediaType,
  RectifyMediaCandidate,
  Subscription,
} from '../../types/cloudsub.ts';
import { resolveLibraryItemTotalEps } from '../drivers.ts';
import {
  collectProtected115Cids,
  deleteLibraryResourcesReal,
  inspectLibraryItemFiles,
  regenerateLibraryItemStrmReal,
  type DeleteLibraryResourcesParams,
  type DeleteLibraryResourcesResult,
  type LibraryManageStoreCtx,
} from '../libraryManage.ts';
import { LibraryRectifyService } from '../libraryRectifyService.ts';
import { normalizeText } from '../matcher.ts';
import { sanitizeFsSegment } from '../strm.ts';
import type { CloudSubStore } from '../store.ts';
import { mountPrototypeMethods } from './helpers.ts';

export interface LibraryStoreMethods {
  isInstantTempLibraryItem(item: Pick<LibraryItem, 'library_path'>): boolean;
  getVisibleLibraryItems(): LibraryItem[];
  getLibraryFileTotal(): number;
  inspectLibraryItemFiles(itemId: string): LibraryItemManageDetail | null;
  deleteLibraryResourcesReal(params: DeleteLibraryResourcesParams): Promise<DeleteLibraryResourcesResult>;
  regenerateLibraryItemStrmReal(
    itemIds: string[],
    triggerEmbyRefresh?: boolean
  ): Promise<{ ok: boolean; written: number; unchanged: number; skipped: number; embyRefreshed: boolean; msg: string }>;
  deleteIngestedRecords(ids?: number[]): { removed: number; remaining: number };
  /** @internal */
  getLibraryRectifyService(): LibraryRectifyService;
  scanLibraryRectify115(
    targetRoots?: LibraryRectifyTargetRoot[]
  ): Promise<LibraryRectifyScanResult>;
  scanLibraryRectifyLocalStrm(): Promise<LibraryRectifyScanResult>;
  getLibraryRectifyTaskState(): LibraryRectifyTaskState;
  /** @internal */
  buildRectifyCandidatePrediction(params: {
    tmdbId: number;
    mediaType: MediaType;
    title: string;
    originalTitle?: string;
    year: string;
    genres?: string[];
    region?: MediaRegion;
    overview?: string;
    categoryOverride?: MediaCategory | "";
  }): ReturnType<LibraryRectifyService['buildCandidatePrediction']>;
  searchRectifyMediaCandidates(
    rawQuery: string,
    kind?: "multi" | "tv" | "movie"
  ): Promise<{ ok: boolean; items: RectifyMediaCandidate[]; msg?: string }>;
  overrideLibraryRectifyItem(params: {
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
  }>;
  addManualLibraryRectifyItem(params: {
    scope: "cloud_115" | "local_strm";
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
  }>;
  cancelLibraryRectifyTask(): { ok: boolean; msg: string; task: LibraryRectifyTaskState };
  startLibraryRectifyScan(
    targetRoots?: LibraryRectifyTargetRoot[],
    scope?: "cloud_115" | "local_strm"
  ): {
    ok: boolean;
    started: boolean;
    msg: string;
    task: LibraryRectifyTaskState;
  };
  startShowRectifyScan(params: {
    tmdbId: number;
    mediaType: MediaType;
    title: string;
    year?: string;
    scope?: 'cloud_115' | 'local_strm';
  }): ReturnType<LibraryRectifyService['startShowRectifyScan']>;
  startLibraryRectifyApply(
    scanId: string,
    itemIds: string[]
  ): {
    ok: boolean;
    started: boolean;
    msg: string;
    task: LibraryRectifyTaskState;
  };
  applyLibraryRectify115(
    scanId: string,
    itemIds: string[]
  ): Promise<LibraryRectifyApplyResult>;
}

declare module '../store.ts' {
  interface CloudSubStore extends LibraryStoreMethods {}
}

export function applyLibraryMethods(Target: typeof CloudSubStore): void {
  class LibraryStoreMixin extends Target {
    /**
     * Returns true if a library item originates from an instant-ingest temporary directory
     * (e.g. `_temp`, `cloudsub_temp`, custom `instant_temp_subdir`, or active unarchived temp task paths)
     * so temporary on-demand trial files never pollute the formal Emby media library view or counts.
     */
    isInstantTempLibraryItem(item: Pick<LibraryItem, 'library_path'>): boolean {
      const rawPath = String(item.library_path || '').trim();
      if (!rawPath) return false;
      const tempSub = sanitizeFsSegment(this.cfg.instant_temp_subdir || '_temp').toLowerCase();
      const segments = rawPath
        .replace(/\\/g, '/')
        .split('/')
        .map((s) => s.trim().toLowerCase())
        .filter(Boolean);
      if (
        segments.some(
          (seg) =>
            seg === tempSub ||
            seg === '_temp' ||
            seg === 'cloudsub_temp' ||
            seg.startsWith('_temp')
        )
      ) {
        return true;
      }
      const normPath = rawPath.replace(/\\/g, '/').toLowerCase();
      for (const task of this.instantTasks) {
        if (task.status === 'archived' || task.status === 'subscribed') continue;
        for (const tp of task.temp_strm_paths || []) {
          const normTp = String(tp || '').replace(/\\/g, '/').toLowerCase();
          if (!normTp) continue;
          const parentDir = normTp.includes('/') ? normTp.slice(0, normTp.lastIndexOf('/')) : '';
          if (parentDir && (normPath.endsWith(parentDir) || normPath.includes(`/${parentDir}`))) {
            return true;
          }
        }
      }
      return false;
    }

    getVisibleLibraryItems(): LibraryItem[] {
      const subByTmdbKey = new Map<string, Subscription>();
      const subByTitleKey = new Map<string, Subscription>();
      for (const s of this.subs) {
        if (s.tmdb_id > 0) {
          subByTmdbKey.set(`${s.media_type}:${s.tmdb_id}`, s);
        }
        const nt = normalizeText(s.official || s.title || '');
        if (nt && !subByTitleKey.has(`${s.media_type}:${nt}`)) {
          subByTitleKey.set(`${s.media_type}:${nt}`, s);
        }
      }

      return this.library
        .filter((item) => !this.isInstantTempLibraryItem(item))
        .map((item) => {
          const linkedSub =
            (item.tmdb_id > 0 ? subByTmdbKey.get(`${item.media_type}:${item.tmdb_id}`) : undefined) ||
            (!item.tmdb_id ? subByTitleKey.get(`${item.media_type}:${normalizeText(item.title || '')}`) : undefined);
          const resolvedTotal = resolveLibraryItemTotalEps({
            mediaType: item.media_type,
            haveEps: item.have_eps,
            linkedSub,
            existingTotalEps: item.total_eps,
          });
          return resolvedTotal !== item.total_eps ? { ...item, total_eps: resolvedTotal } : item;
        });
    }

    getLibraryFileTotal(): number {
      return this.getVisibleLibraryItems().reduce((acc, item) => acc + item.file_count, 0);
    }

    private getLibraryManageCtx(): LibraryManageStoreCtx {
      return {
        cfg: this.cfg,
        secrets: {
          cookie115: this.secrets.cookie115,
          emby_api_key: this.secrets.emby_api_key,
          strm_sign_secret: this.secrets.strm_secret,
        },
        library: this.library,
        cloudLibrary: this.getStandaloneCloudTitles(),
        subs: this.subs,
        db: this.db,
        addLog: (level, stage, msg) => this.addLog(level, stage, msg),
        persist: () => {
          if (this.standaloneCloudTitlesCache) {
            this.saveStandaloneCloudTitles(this.standaloneCloudTitlesCache);
          }
          this.persist();
        },
      };
    }

    inspectLibraryItemFiles(itemId: string): LibraryItemManageDetail | null {
      return inspectLibraryItemFiles(this.getLibraryManageCtx(), itemId);
    }

    async deleteLibraryResourcesReal(params: DeleteLibraryResourcesParams): Promise<DeleteLibraryResourcesResult> {
      const targetIdSet = new Set((params.itemIds || []).filter(Boolean));
      const beforeTargets = this.library
        .filter((l) => targetIdSet.has(l.id))
        .map((l) => ({ id: l.id, tmdb_id: l.tmdb_id, media_type: l.media_type, title: l.title }));
      const ctx = this.getLibraryManageCtx();
      const res = await deleteLibraryResourcesReal(ctx, params);
      this.library = ctx.library;
      if (this.standaloneCloudTitlesCache) {
        this.saveStandaloneCloudTitles(ctx.cloudLibrary);
      }
      if (
        res.deletedCloudCount > 0 ||
        res.deletedStrmCount > 0 ||
        res.removedLibraryItems > 0 ||
        res.updatedLibraryItems > 0
      ) {
        for (const target of beforeTargets) {
          const matchedSubs = this.subs.filter(
            (s) =>
              (target.tmdb_id > 0 && s.tmdb_id === target.tmdb_id && s.media_type === target.media_type) ||
              (s.media_type === target.media_type &&
                (s.official || s.title).trim().toLowerCase() === target.title.trim().toLowerCase())
          );
          const remainingLib = this.library.find((l) => l.id === target.id);
          for (const sub of matchedSubs) {
            const diskRes = this.reconcileSubscriptionCountsFromLocalDisk(sub);
            if (diskRes.localFound) continue;
            const effTotal = sub.media_type === 'movie' ? Math.max(1, sub.total_eps) : sub.total_eps;
            if (remainingLib) {
              sub.have_eps = remainingLib.have_eps;
              sub.special_eps = remainingLib.special_eps;
              sub.missing_eps = effTotal > 0 ? Math.max(0, effTotal - sub.have_eps) : 0;
            } else {
              sub.have_eps = 0;
              sub.special_eps = 0;
              sub.missing_eps = effTotal > 0 ? effTotal : 1;
            }
            this.applyCompletionPolicy(sub);
          }
        }
      }
      this.persist();
      return res;
    }

    async regenerateLibraryItemStrmReal(
      itemIds: string[],
      triggerEmbyRefresh = true
    ): Promise<{ ok: boolean; written: number; unchanged: number; skipped: number; embyRefreshed: boolean; msg: string }> {
      return regenerateLibraryItemStrmReal(this.getLibraryManageCtx(), itemIds, triggerEmbyRefresh);
    }

    deleteIngestedRecords(ids?: number[]): { removed: number; remaining: number } {
      const before = this.ingested.length;
      if (!ids || ids.length === 0) {
        this.ingested = [];
      } else {
        const set = new Set(ids.map((n) => Number(n)).filter((n) => Number.isFinite(n)));
        this.ingested = this.ingested.filter((it) => !set.has(it.id));
      }
      const removed = before - this.ingested.length;
      if (removed > 0) {
        this.addLog('INFO', '入库记录', `已清理 ${removed} 条入库记录`);
        this.persist();
      }
      return { removed, remaining: this.ingested.length };
    }

    /**
     * Unified helper to sync authoritative TMDB region/alias/genres/season_map corrections
     * discovered during either 115 Cloud Rectify or Local STRM Rectify back to subscriptions.
     */
    private applyRectifySubCorrections(
      corrections: Array<{
        subId: number;
        region?: Subscription['region'];
        alias?: string;
        genres?: string[];
        tmdbId?: number;
        seasonMap?: Subscription['season_map'];
      }>,
      sourceLabel: string
    ): void {
      for (const corr of corrections) {
        const sub = this.subs.find((s) => s.id === corr.subId);
        if (!sub) continue;
        const prevRegion = sub.region;
        if (corr.region && corr.region !== sub.region) sub.region = corr.region;
        if (corr.alias && !sub.alias) sub.alias = corr.alias;
        if (corr.genres && corr.genres.length > 0) sub.genres = corr.genres;
        if (
          !sub.tmdb_episode_group_id &&
          corr.seasonMap &&
          corr.seasonMap.length > 0 &&
          (!sub.season_map || sub.season_map.length === 0 || corr.seasonMap.length > sub.season_map.length)
        ) {
          sub.season_map = corr.seasonMap;
        }
        if (
          corr.tmdbId &&
          corr.tmdbId > 0 &&
          !this.subs.some((o) => o.id !== sub.id && o.tmdb_id === corr.tmdbId && o.media_type === sub.media_type)
        ) {
          sub.tmdb_id = corr.tmdbId;
        }
        if (corr.region && corr.region !== prevRegion) {
          this.addLog(
            'INFO',
            '订阅分区纠偏',
            `${sourceLabel}已自动修正订阅《${sub.official || sub.title}》区域：${prevRegion} → ${corr.region}`
          );
        }
      }
    }

    getLibraryRectifyService(): LibraryRectifyService {
      if (!this.libraryRectifySvc) {
        this.libraryRectifySvc = new LibraryRectifyService({
          db: this.db,
          getConfig: () => this.cfg,
          getSecrets: () => this.secrets,
          getSubs: () => this.subs,
          getPending: () => this.pending,
          getWordsReplaceText: () => this.wordsReplaceText,
          getProtected115Cids: () => collectProtected115Cids(this.getLibraryManageCtx()),
          applyRectifySubCorrections: (corrs, stage) => this.applyRectifySubCorrections(corrs, stage),
          reconcileAllSubscriptionsRealCounts: (opts) => this.reconcileAllSubscriptionsRealCounts(opts),
          addLog: (level, stage, msg) => this.addLog(level, stage, msg),
          persist: (opts) => this.persist(opts),
        });
      }
      return this.libraryRectifySvc;
    }

    scanLibraryRectify115(
      targetRoots?: LibraryRectifyTargetRoot[]
    ): Promise<LibraryRectifyScanResult> {
      return this.getLibraryRectifyService().scanLibraryRectify115(targetRoots);
    }

    scanLibraryRectifyLocalStrm(): Promise<LibraryRectifyScanResult> {
      return this.getLibraryRectifyService().scanLibraryRectifyLocalStrm();
    }

    getLibraryRectifyTaskState(): LibraryRectifyTaskState {
      return this.getLibraryRectifyService().getTaskState();
    }

    buildRectifyCandidatePrediction(params: {
      tmdbId: number;
      mediaType: MediaType;
      title: string;
      originalTitle?: string;
      year: string;
      genres?: string[];
      region?: MediaRegion;
      overview?: string;
      categoryOverride?: MediaCategory | "";
    }) {
      return this.getLibraryRectifyService().buildCandidatePrediction(params);
    }

    searchRectifyMediaCandidates(
      rawQuery: string,
      kind: "multi" | "tv" | "movie" = "multi"
    ): Promise<{ ok: boolean; items: RectifyMediaCandidate[]; msg?: string }> {
      return this.getLibraryRectifyService().searchMediaCandidates(rawQuery, kind);
    }

    overrideLibraryRectifyItem(params: {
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
      return this.getLibraryRectifyService().overrideItem(params);
    }

    addManualLibraryRectifyItem(params: {
      scope: "cloud_115" | "local_strm";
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
      return this.getLibraryRectifyService().addManualItem(params);
    }

    cancelLibraryRectifyTask(): { ok: boolean; msg: string; task: LibraryRectifyTaskState } {
      return this.getLibraryRectifyService().cancelTask();
    }

    startLibraryRectifyScan(
      targetRoots?: LibraryRectifyTargetRoot[],
      scope: "cloud_115" | "local_strm" = "cloud_115"
    ): {
      ok: boolean;
      started: boolean;
      msg: string;
      task: LibraryRectifyTaskState;
    } {
      return this.getLibraryRectifyService().startScan(targetRoots, scope);
    }

    startShowRectifyScan(params: {
      tmdbId: number;
      mediaType: MediaType;
      title: string;
      year?: string;
      scope?: 'cloud_115' | 'local_strm';
    }) {
      return this.getLibraryRectifyService().startShowRectifyScan(params);
    }

    startLibraryRectifyApply(
      scanId: string,
      itemIds: string[]
    ): {
      ok: boolean;
      started: boolean;
      msg: string;
      task: LibraryRectifyTaskState;
    } {
      return this.getLibraryRectifyService().startApply(scanId, itemIds);
    }

    applyLibraryRectify115(
      scanId: string,
      itemIds: string[]
    ): Promise<LibraryRectifyApplyResult> {
      return this.getLibraryRectifyService().applyRectify(scanId, itemIds);
    }
  }
  mountPrototypeMethods(Target, LibraryStoreMixin);
}
