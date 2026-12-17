import crypto from 'node:crypto';
import path from 'node:path';
import type {
  CloudEnrichJobState,
  CloudLibraryViewSummary,
  CloudMediaTitle,
  CloudScanReport,
  EmbyCoverPosterSort,
  EmbyCoverRecipe,
  LibraryItem,
  MediaCategory,
  MediaType,
  StandaloneSessionInfo,
  StandaloneWatchState,
} from '../../types/cloudsub.ts';
import { runAutoUpdateEmbyCoversReal, type AutoCoverUpdateResult } from '../embyCoverAuto.ts';
import {
  computeStandaloneSessionId,
  enrichCloudTitlesMetadataReal,
  enrichSingleCloudTitleReal,
  needsCloudTitleEnrichment,
  scan115CloudLibraryReal,
  toCloudLibraryViewSummaries,
  toSafeStandaloneSessions,
  upsertCloudLibraryEntry,
  type StandaloneSessionRecord,
} from '../embyStandalone.ts';
import {
  fetchEmbyItemPlayableSourcesReal,
  fetchEmbyLibraryReal,
  resolveLibraryItemTotalEps,
} from '../drivers.ts';
import { classifyMediaCategory, normalizeText } from '../matcher.ts';
import {
  listLocalStrmEpisodesForMedia,
  resolvePickCodeFromEmbyMediaPath,
  sanitizeFsSegment,
  type LocalStrmPlayEpisode,
} from '../strm.ts';
import type { CloudSubStore } from '../store.ts';
import { mountPrototypeMethods, nowSec } from './helpers.ts';

export interface StandaloneStoreMethods {
  runAutoCoverUpdateReal(opts?: {
    targetLibraryIds?: string[];
    sortOverride?: EmbyCoverPosterSort;
  }): Promise<AutoCoverUpdateResult>;
  getStandaloneServerId(): string;
  getStandaloneCloudTitles(): CloudMediaTitle[];
  saveStandaloneCloudTitles(titles: CloudMediaTitle[]): void;
  getStandaloneWatchStates(): Record<string, StandaloneWatchState>;
  saveStandaloneWatchState(itemId: string, patch: Partial<StandaloneWatchState>): StandaloneWatchState;
  getStandaloneSessions(): StandaloneSessionRecord[];
  saveStandaloneSessions(sessions: StandaloneSessionRecord[]): void;
  listStandaloneSessionsSafe(): StandaloneSessionInfo[];
  revokeStandaloneSession(sessionId: string): { ok: boolean; removed: number; msg: string };
  registerAuthorizedTempPickCode(pickCode: string, fileName: string, itemId: string, ttlMs?: number): void;
  findLocalStrmPlaybackForMedia(params: {
    tmdbId?: number;
    title?: string;
    aliases?: string[];
    year?: string;
    mediaType?: 'movie' | 'tv' | '';
    libraryPath?: string;
  }): { found: boolean; episodes: LocalStrmPlayEpisode[]; folderPath: string };
  findEmbyStrmPlaybackForMedia(params: {
    embyItemId: string;
    mediaType: 'movie' | 'tv';
    title?: string;
  }): Promise<{
    found: boolean;
    episodes: Array<LocalStrmPlayEpisode & { overview?: string }>;
  }>;
  findAuthorizedPlayPickCode(pickCode: string): {
    allowed: boolean;
    kind?: 'video' | 'subtitle' | 'instant_temp';
    itemId?: string;
    fileName?: string;
    sizeBytes?: number;
  };
  syncCloudLibraryAsTruthSource(): { items: number; files: number; reopened: number; msg: string };
  getStandaloneLastScanReport(): CloudScanReport | null;
  getCloudEnrichJobState(): CloudEnrichJobState;
  startCloudEnrichBackground(opts?: {
    forceAll?: boolean;
    delayMs?: number;
    enrichFn?: typeof enrichSingleCloudTitleReal;
  }): CloudEnrichJobState;
  pauseCloudEnrichBackground(): CloudEnrichJobState;
  resumeCloudEnrichBackground(opts?: {
    delayMs?: number;
    enrichFn?: typeof enrichSingleCloudTitleReal;
  }): CloudEnrichJobState;
  enrichStandaloneCloudTitles(limit?: number): Promise<{
    ok: boolean;
    attempted: number;
    enriched: number;
    msg: string;
  }>;
  getStandaloneStatusSummary(): {
    serverId: string;
    titleCount: number;
    episodeCount: number;
    sessionCount: number;
    watchStateCount: number;
    lastScanAt: number;
    scanReport: CloudScanReport | null;
    enrichJob: CloudEnrichJobState;
    dynamicViews: CloudLibraryViewSummary[];
  };
  recordStandaloneArchivedFiles(params: {
    title: string;
    year: string;
    tmdbId?: number;
    mediaType: MediaType;
    category: MediaCategory;
    subCategory?: string;
    poster?: string;
    overview?: string;
    genres?: string[];
    folderPath: string;
    files: Array<{
      pickCode: string;
      fid?: string;
      fileName: string;
      relPath?: string;
      sizeBytes?: number;
    }>;
  }): void;
  scanStandaloneCloudLibrary(opts?: { autoStartEnrich?: boolean }): Promise<{
    ok: boolean;
    titleCount: number;
    episodeCount: number;
    totalFiles: number;
    report?: CloudScanReport;
    dynamicViews?: CloudLibraryViewSummary[];
    enrichJob?: CloudEnrichJobState;
    msg: string;
  }>;
  syncEmbyLibraryReal(): Promise<{ items: number; files: number; live: boolean; msg: string }>;
  syncEmbyLibrary(): { items: number; files: number };
}

declare module '../store.ts' {
  interface CloudSubStore extends StandaloneStoreMethods {}
}

export function applyStandaloneMethods(Target: typeof CloudSubStore): void {
  class StandaloneStoreMixin extends Target {
    async runAutoCoverUpdateReal(opts?: {
      targetLibraryIds?: string[];
      sortOverride?: EmbyCoverPosterSort;
    }): Promise<AutoCoverUpdateResult> {
      const savedRecipes =
        this.db.getKv<Record<string, EmbyCoverRecipe>>('emby_cover_recipes') || {};
      const sort: EmbyCoverPosterSort =
        opts?.sortOverride ||
        (this.cfg.cover_auto_sort === 'latest' || this.cfg.cover_auto_sort === 'rating'
          ? this.cfg.cover_auto_sort
          : 'random');

      const res = await runAutoUpdateEmbyCoversReal({
        embyUrl: this.cfg.emby_url,
        apiKey: this.secrets.emby_api_key,
        savedRecipes,
        sort,
        targetLibraryIds: opts?.targetLibraryIds,
      });

      const doneAt = nowSec();
      this.cfg.cover_auto_last_at = doneAt;
      this.cfg.cover_auto_last_msg = res.msg;
      const job = this.jobs.find((j) => j.key === 'cover_auto');
      if (job) {
        job.last_run_at = doneAt;
        job.last_status = res.ok ? 'ok' : 'warn';
        job.last_summary = res.msg;
      }
      this.syncJobsWithConfig();
      this.addLog(res.ok ? 'INFO' : 'WARN', '封面工坊', res.msg);
      this.persist();
      return res;
    }

    getStandaloneServerId(): string {
      if (this.standaloneServerIdCache) return this.standaloneServerIdCache;
      const saved = this.db.getKv<string>('standalone_emby_server_id');
      if (typeof saved === 'string' && /^[a-f0-9]{16,64}$/i.test(saved)) {
        this.standaloneServerIdCache = saved;
        return saved;
      }
      const created = crypto.randomBytes(16).toString('hex');
      this.standaloneServerIdCache = created;
      this.db.setKv('standalone_emby_server_id', created);
      return created;
    }

    getStandaloneCloudTitles(): CloudMediaTitle[] {
      if (this.standaloneCloudTitlesCache) return this.standaloneCloudTitlesCache;
      const saved = this.db.getKv<CloudMediaTitle[]>('standalone_cloud_library');
      this.standaloneCloudTitlesCache = Array.isArray(saved) ? saved : [];
      const lastScan = this.db.getKv<number>('standalone_cloud_last_scan_at');
      if (typeof lastScan === 'number' && Number.isFinite(lastScan)) {
        this.standaloneLastScanAt = lastScan;
      }
      return this.standaloneCloudTitlesCache;
    }

    saveStandaloneCloudTitles(titles: CloudMediaTitle[]): void {
      this.standaloneCloudTitlesCache = titles;
      this.db.setKv('standalone_cloud_library', titles);
    }

    getStandaloneWatchStates(): Record<string, StandaloneWatchState> {
      if (this.standaloneWatchStatesCache) return this.standaloneWatchStatesCache;
      const saved = this.db.getKv<Record<string, StandaloneWatchState>>('standalone_watch_states');
      this.standaloneWatchStatesCache = saved && typeof saved === 'object' ? saved : {};
      return this.standaloneWatchStatesCache;
    }

    saveStandaloneWatchState(itemId: string, patch: Partial<StandaloneWatchState>): StandaloneWatchState {
      const map = this.getStandaloneWatchStates();
      const prev: StandaloneWatchState = map[itemId] || {
        itemId,
        positionTicks: 0,
        runtimeTicks: 0,
        played: false,
        playCount: 0,
        isFavorite: false,
        lastPlayedAt: 0,
      };
      const next: StandaloneWatchState = {
        ...prev,
        ...patch,
        itemId,
      };
      map[itemId] = next;
      this.standaloneWatchStatesCache = map;
      this.db.setKv('standalone_watch_states', map);
      return next;
    }

    getStandaloneSessions(): StandaloneSessionRecord[] {
      if (this.standaloneSessionsCache) return this.standaloneSessionsCache;
      const saved = this.db.getKv<StandaloneSessionRecord[]>('standalone_emby_sessions');
      this.standaloneSessionsCache = Array.isArray(saved) ? saved : [];
      return this.standaloneSessionsCache;
    }

    saveStandaloneSessions(sessions: StandaloneSessionRecord[]): void {
      this.standaloneSessionsCache = sessions;
      this.db.setKv('standalone_emby_sessions', sessions);
    }

    listStandaloneSessionsSafe(): StandaloneSessionInfo[] {
      return toSafeStandaloneSessions(this.getStandaloneSessions());
    }

    revokeStandaloneSession(sessionId: string): { ok: boolean; removed: number; msg: string } {
      const cleanId = String(sessionId || '').trim();
      if (!cleanId) return { ok: false, removed: 0, msg: '缺少会话 ID' };
      const before = this.getStandaloneSessions();
      const after = before.filter((s) => computeStandaloneSessionId(s.token) !== cleanId);
      const removed = before.length - after.length;
      if (removed > 0) {
        this.saveStandaloneSessions(after);
        this.addLog('INFO', '独立Emby', `已踢下线 1 台 Emby 客户端设备会话 (${cleanId})`);
        this.persist();
        return { ok: true, removed, msg: '已强制下线该设备，其原有访问令牌已立即失效' };
      }
      return { ok: false, removed: 0, msg: '未找到对应的活跃设备会话' };
    }

    registerAuthorizedTempPickCode(pickCode: string, fileName: string, itemId: string, ttlMs = 6 * 3600 * 1000): void {
      const pc = String(pickCode || '').trim();
      if (!pc || !/^[a-zA-Z0-9_-]{4,64}$/.test(pc)) return;
      this.authorizedTempPickCodes.set(pc, {
        expiresAt: Date.now() + ttlMs,
        fileName: fileName || '',
        itemId: itemId || `cs_trial_${pc}`,
      });
      if (this.authorizedTempPickCodes.size > 300) {
        const oldest = this.authorizedTempPickCodes.keys().next().value;
        if (oldest) this.authorizedTempPickCodes.delete(oldest);
      }
    }

    /**
     * Discovers playable local `.strm` files on disk (excluding instant-ingest temp directories)
     * for Proxy Mode Web Playback, and registers their pickCodes in the allowlist.
     */
    findLocalStrmPlaybackForMedia(params: {
      tmdbId?: number;
      title?: string;
      aliases?: string[];
      year?: string;
      mediaType?: 'movie' | 'tv' | '';
      libraryPath?: string;
    }): { found: boolean; episodes: LocalStrmPlayEpisode[]; folderPath: string } {
      const tempSub = sanitizeFsSegment(this.cfg.instant_temp_subdir || '_temp');
      const res = listLocalStrmEpisodesForMedia({
        strmRoot: this.cfg.strm_dir,
        tmdbId: params.tmdbId,
        title: params.title,
        aliases: params.aliases,
        year: params.year,
        mediaType: params.mediaType,
        libraryPath: params.libraryPath,
        skipTopDirs: [tempSub, '_temp', 'cloudsub_temp'],
      });
      if (res.found) {
        this.registerAuthorizedStrmEpisodes(res.episodes);
      }
      return res;
    }

    private registerAuthorizedStrmEpisodes(episodes: LocalStrmPlayEpisode[]): void {
      const expiresAt = Date.now() + 12 * 3600 * 1000;
      for (const ep of episodes) {
        this.authorizedStrmPickCodes.set(ep.pickCode, {
          expiresAt,
          fileName: ep.fileName,
          itemId: ep.id,
        });
        for (const ver of ep.versions) {
          this.authorizedStrmPickCodes.set(ver.pickCode, {
            expiresAt,
            fileName: ver.fileName,
            itemId: ep.id,
          });
        }
      }
      while (this.authorizedStrmPickCodes.size > 2000) {
        const oldest = this.authorizedStrmPickCodes.keys().next().value;
        if (!oldest) break;
        this.authorizedStrmPickCodes.delete(oldest);
      }
    }

    /**
     * Queries Emby Server directly for a Movie or Series' MediaSources/Episodes,
     * extracts 115 pickCodes from inline `.strm` URLs or local `.strm`/manifest paths,
     * and registers them in the playback allowlist.
     */
    async findEmbyStrmPlaybackForMedia(params: {
      embyItemId: string;
      mediaType: 'movie' | 'tv';
      title?: string;
    }): Promise<{
      found: boolean;
      episodes: Array<LocalStrmPlayEpisode & { overview?: string }>;
    }> {
      const embyItemId = String(params.embyItemId || '').trim();
      if (!embyItemId || !this.cfg.emby_url.trim() || !this.secrets.emby_api_key.trim()) {
        return { found: false, episodes: [] };
      }
      const embyRes = await fetchEmbyItemPlayableSourcesReal({
        embyUrl: this.cfg.emby_url,
        apiKey: this.secrets.emby_api_key,
        embyItemId,
        mediaType: params.mediaType,
      });
      if (!embyRes.ok || embyRes.episodes.length === 0) {
        return { found: false, episodes: [] };
      }

      const detectQuality = (label: string): string => {
        const n = label.toLowerCase();
        const is4k = /2160p|4k|uhd/.test(n);
        const isDv = /\bdv\b|dovi|dolby[\s._-]*vision|杜比视界/.test(n);
        const isHdr = /hdr10|hdr/.test(n);
        const isRemux = /remux/.test(n);
        if (is4k && isDv) return '4K 杜比视界';
        if (is4k && isRemux) return '4K REMUX';
        if (is4k && isHdr) return '4K HDR';
        if (is4k) return '4K';
        if (/1080p|1080i|fhd/.test(n)) return isRemux ? '1080P REMUX' : '1080P';
        if (/720p/.test(n)) return '720P';
        return '原画';
      };

      const grouped = new Map<
        string,
        {
          embyId: string;
          seasonNumber: number;
          episodeNumber: number;
          title: string;
          overview: string;
          versions: Array<{
            pickCode: string;
            fileName: string;
            quality: string;
            sizeBytes: number;
          }>;
        }
      >();

      for (const ep of embyRes.episodes) {
        const candidateSources = [
          ...ep.mediaSources,
          ...(ep.path ? [{ path: ep.path, name: ep.name, sizeBytes: 0 }] : []),
        ];
        const key =
          params.mediaType === 'movie'
            ? 'MOVIE'
            : `S${String(ep.seasonNumber).padStart(2, '0')}E${String(ep.episodeNumber).padStart(3, '0')}`;

        for (const src of candidateSources) {
          const resolved = resolvePickCodeFromEmbyMediaPath({
            mediaPath: src.path,
            strmRoot: this.cfg.strm_dir,
          });
          if (!resolved?.pickCode) continue;
          const baseName = src.name || path.posix.basename(src.path.replace(/\\/g, '/')) || ep.name;
          const cleanFileName = baseName.replace(/\.strm$/i, '');
          let bucket = grouped.get(key);
          if (!bucket) {
            bucket = {
              embyId: ep.embyId,
              seasonNumber: ep.seasonNumber,
              episodeNumber: ep.episodeNumber,
              title:
                params.mediaType === 'movie'
                  ? params.title || ep.name || '正片'
                  : ep.name || `第 ${ep.episodeNumber} 集`,
              overview: ep.overview || '',
              versions: [],
            };
            grouped.set(key, bucket);
          }
          if (!bucket.versions.some((v) => v.pickCode === resolved.pickCode)) {
            bucket.versions.push({
              pickCode: resolved.pickCode,
              fileName: cleanFileName,
              quality: detectQuality(`${cleanFileName} ${src.path}`),
              sizeBytes: src.sizeBytes || 0,
            });
          }
        }
      }

      const episodes: Array<LocalStrmPlayEpisode & { overview?: string }> = [];
      for (const bucket of grouped.values()) {
        if (bucket.versions.length === 0) continue;
        const primary = bucket.versions[0];
        episodes.push({
          id: `cs_strm_${primary.pickCode}`,
          pickCode: primary.pickCode,
          seasonNumber: bucket.seasonNumber,
          episodeNumber: bucket.episodeNumber,
          title: bucket.title,
          overview: bucket.overview || undefined,
          fileName: primary.fileName,
          quality: primary.quality,
          sizeBytes: primary.sizeBytes,
          versions: bucket.versions,
        });
      }

      episodes.sort((a, b) =>
        a.seasonNumber !== b.seasonNumber
          ? a.seasonNumber - b.seasonNumber
          : a.episodeNumber - b.episodeNumber
      );

      if (episodes.length > 0) {
        this.registerAuthorizedStrmEpisodes(episodes);
      }
      return { found: episodes.length > 0, episodes };
    }

    /**
     * Verify that a requested pickCode belongs to an indexed 115 Cloud Library item
     * (video, multi-version, or subtitle), an indexed local `.strm` file, OR an active instant-ingest temporary playback item.
     * Never resolves arbitrary unindexed pickCodes from user input.
     */
    findAuthorizedPlayPickCode(pickCode: string): {
      allowed: boolean;
      kind?: 'video' | 'subtitle' | 'instant_temp';
      itemId?: string;
      fileName?: string;
      sizeBytes?: number;
    } {
      const pc = String(pickCode || '').trim();
      if (!pc || !/^[a-zA-Z0-9_-]{4,64}$/.test(pc)) return { allowed: false };
      const tempReg = this.authorizedTempPickCodes.get(pc);
      if (tempReg && tempReg.expiresAt > Date.now()) {
        return { allowed: true, kind: 'instant_temp', itemId: tempReg.itemId, fileName: tempReg.fileName };
      }
      const strmReg = this.authorizedStrmPickCodes.get(pc);
      if (strmReg && strmReg.expiresAt > Date.now()) {
        return { allowed: true, kind: 'video', itemId: strmReg.itemId, fileName: strmReg.fileName };
      }
      const titles = this.getStandaloneCloudTitles();
      for (const t of titles) {
        for (const ep of t.episodes) {
          if (ep.pickCode === pc) {
            return { allowed: true, kind: 'video', itemId: t.mediaType === 'movie' ? t.id : ep.id, fileName: ep.fileName, sizeBytes: ep.sizeBytes };
          }
          if (ep.versions?.length) {
            const ver = ep.versions.find((v) => v.pickCode === pc);
            if (ver) {
              return { allowed: true, kind: 'video', itemId: t.mediaType === 'movie' ? t.id : ep.id, fileName: ver.fileName, sizeBytes: ver.sizeBytes };
            }
          }
          if (ep.subtitles?.length) {
            const sub = ep.subtitles.find((s) => s.pickCode === pc);
            if (sub) {
              return { allowed: true, kind: 'subtitle', itemId: ep.id, fileName: sub.fileName };
            }
          }
        }
      }
      // Check active instant-ingest temp tasks (pickCode embedded in temp_strm_paths or temp_cloud_fids)
      for (const task of this.instantTasks) {
        if (task.status !== 'temp_ready' && task.status !== 'archived' && task.status !== 'subscribed') continue;
        if (task.temp_cloud_fids?.includes(pc)) {
          return { allowed: true, kind: 'instant_temp', itemId: `cs_instant_${task.id}`, fileName: task.title };
        }
        if (task.temp_strm_paths?.some((p) => p.includes(pc))) {
          return { allowed: true, kind: 'instant_temp', itemId: `cs_instant_${task.id}`, fileName: task.title };
        }
      }
      return { allowed: false };
    }

    /**
     * Synchronize `this.library` directly from the 115 Cloud Library index (Pure Standalone truth source)
     * and reconcile subscription have_eps / missing_eps / completion state without needing external Emby.
     */
    syncCloudLibraryAsTruthSource(): { items: number; files: number; reopened: number; msg: string } {
      const cloudTitles = this.getStandaloneCloudTitles().filter(
        (ct) => !this.isInstantTempLibraryItem({ library_path: ct.folderPath })
      );
      const t = nowSec();
      const mapped: LibraryItem[] = cloudTitles.map((ct) => {
        const regularEps = ct.episodes.filter((e) => e.seasonNumber > 0);
        const specialEps = ct.episodes.filter((e) => e.seasonNumber === 0);
        const totalBytes = ct.episodes.reduce((acc, e) => acc + Number(e.sizeBytes || 0), 0);
        const primaryQuality = ct.episodes[0]?.quality || '1080P';
        const haveEps = ct.mediaType === 'movie' ? (ct.episodes.length > 0 ? 1 : 0) : regularEps.length;
        const linkedSub =
          ct.tmdbId && ct.tmdbId > 0
            ? this.subs.find((s) => s.media_type === ct.mediaType && s.tmdb_id === ct.tmdbId)
            : this.subs.find(
                (s) =>
                  s.media_type === ct.mediaType &&
                  normalizeText(s.official || s.title) === normalizeText(ct.title)
              );
        return {
          id: ct.id,
          tmdb_id: ct.tmdbId || 0,
          title: ct.title,
          year: ct.year,
          media_type: ct.mediaType,
          category: ct.category,
          sub_category: ct.subCategory,
          poster: ct.poster,
          library_path: ct.folderPath,
          quality: primaryQuality,
          have_eps: haveEps,
          total_eps: resolveLibraryItemTotalEps({
            mediaType: ct.mediaType,
            haveEps,
            linkedSub,
          }),
          special_eps: specialEps.length,
          file_count: ct.episodes.reduce((acc, e) => acc + Math.max(1, e.versions?.length || 1), 0),
          size_gb: Math.round((totalBytes / (1024 * 1024 * 1024)) * 100) / 100,
          emby_item_id: ct.id,
          updated_at: ct.updatedAt || t,
        };
      });

      this.library = mapped;

      let reopenedCount = 0;
      const subsSnapshot = this.subs.slice();
      for (const sub of subsSnapshot) {
        const subTitleLower = (sub.official || sub.title).toLowerCase();
        const lib =
          this.library.find((l) => l.tmdb_id && sub.tmdb_id && l.tmdb_id === sub.tmdb_id) ||
          this.library.find(
            (l) => l.media_type === sub.media_type && l.title.toLowerCase() === subTitleLower
          );
        const effTotal = sub.media_type === 'movie' ? Math.max(1, sub.total_eps) : sub.total_eps;
        if (lib) {
          sub.have_eps = lib.have_eps;
          sub.special_eps = lib.special_eps;
          sub.missing_eps = effTotal > 0 ? Math.max(0, effTotal - lib.have_eps) : 0;
          lib.total_eps = resolveLibraryItemTotalEps({
            mediaType: lib.media_type,
            haveEps: lib.have_eps,
            linkedSub: sub,
            existingTotalEps: lib.total_eps,
          });
        } else {
          sub.have_eps = 0;
          sub.special_eps = 0;
          sub.missing_eps = effTotal > 0 ? effTotal : 1;
        }
        const pol = this.applyCompletionPolicy(sub);
        if (pol.reopened) reopenedCount += 1;
      }

      const files = this.getLibraryFileTotal();
      const reopenNote =
        reopenedCount > 0 ? `，已将 ${reopenedCount} 个库内缺失的已完成订阅恢复为追更中` : '';
      const msg = `已基于 115 云端片库完成纯独立查重对账：${this.library.length} 部影视（${files} 个视频）${reopenNote}`;
      this.addLog('INFO', '115片库对账', msg);
      this.persist();
      return { items: this.library.length, files, reopened: reopenedCount, msg };
    }

    getStandaloneLastScanReport(): CloudScanReport | null {
      if (!this.standaloneScanReportLoaded) {
        this.standaloneScanReportLoaded = true;
        const saved = this.db.getKv<CloudScanReport>('standalone_cloud_scan_report');
        if (saved && typeof saved === 'object') {
          this.standaloneLastScanReport = saved;
        }
      }
      return this.standaloneLastScanReport;
    }

    getCloudEnrichJobState(): CloudEnrichJobState {
      return { ...this.cloudEnrichJob };
    }

    /**
     * Starts (or restarts) the non-blocking background full-library metadata enrichment queue.
     * Processes titles sequentially with gentle throttling, persisting batches of 5 to SQLite
     * and syncing the Media Library poster wall as each batch completes.
     */
    startCloudEnrichBackground(opts?: {
      forceAll?: boolean;
      delayMs?: number;
      enrichFn?: typeof enrichSingleCloudTitleReal;
    }): CloudEnrichJobState {
      const forceAll = Boolean(opts?.forceAll);
      if (this.cloudEnrichJob.running && !this.cloudEnrichJob.paused) {
        return this.getCloudEnrichJobState();
      }
      const titles = this.getStandaloneCloudTitles();
      if (titles.length === 0) {
        this.cloudEnrichJob = {
          ...this.cloudEnrichJob,
          running: false,
          paused: false,
          forceAll,
          total: 0,
          processed: 0,
          enriched: 0,
          failed: 0,
          skipped: 0,
          currentTitle: '',
          finishedAt: nowSec(),
          lastSummary: '当前 115 云端片库为空，请先扫描云端片库',
        };
        return this.getCloudEnrichJobState();
      }

      const hasTmdb = Boolean(this.secrets.tmdb_api_key.trim());
      const targetIds: string[] = [];
      for (const t of titles) {
        if (needsCloudTitleEnrichment(t, hasTmdb, forceAll)) {
          targetIds.push(t.id);
        }
      }

      if (targetIds.length === 0) {
        this.cloudEnrichQueueIds = [];
        this.cloudEnrichJob = {
          running: false,
          paused: false,
          forceAll,
          total: 0,
          processed: 0,
          enriched: 0,
          failed: 0,
          skipped: titles.length,
          currentTitle: '',
          startedAt: nowSec(),
          finishedAt: nowSec(),
          lastSummary: '云端片库海报、背景图与简介均已完整，无需补刮',
        };
        return this.getCloudEnrichJobState();
      }

      this.cloudEnrichQueueIds = targetIds;
      this.cloudEnrichPauseRequested = false;
      this.cloudEnrichJob = {
        running: true,
        paused: false,
        forceAll,
        total: targetIds.length,
        processed: 0,
        enriched: 0,
        failed: 0,
        skipped: Math.max(0, titles.length - targetIds.length),
        currentTitle: '',
        startedAt: nowSec(),
        finishedAt: 0,
        lastSummary: `已启动后台全量补刮，待处理 ${targetIds.length} 部影视`,
      };
      this.addLog(
        'INFO',
        '独立Emby',
        `启动后台分批补刮队列：共 ${targetIds.length} 部待补全（${forceAll ? '全量重刮' : '仅缺项补刮'}）`
      );
      this.runCloudEnrichLoop(opts?.delayMs ?? 380, opts?.enrichFn);
      return this.getCloudEnrichJobState();
    }

    pauseCloudEnrichBackground(): CloudEnrichJobState {
      if (!this.cloudEnrichJob.running) {
        return this.getCloudEnrichJobState();
      }
      this.cloudEnrichPauseRequested = true;
      this.cloudEnrichJob = {
        ...this.cloudEnrichJob,
        paused: true,
        running: false,
        lastSummary: `已暂停后台补刮（已完成 ${this.cloudEnrichJob.processed}/${this.cloudEnrichJob.total}，成功 ${this.cloudEnrichJob.enriched} 部）`,
      };
      this.addLog('INFO', '独立Emby', this.cloudEnrichJob.lastSummary);
      return this.getCloudEnrichJobState();
    }

    resumeCloudEnrichBackground(opts?: {
      delayMs?: number;
      enrichFn?: typeof enrichSingleCloudTitleReal;
    }): CloudEnrichJobState {
      if (this.cloudEnrichJob.running) {
        return this.getCloudEnrichJobState();
      }
      if (!this.cloudEnrichJob.paused || this.cloudEnrichQueueIds.length === 0) {
        return this.startCloudEnrichBackground({
          forceAll: this.cloudEnrichJob.forceAll,
          delayMs: opts?.delayMs,
          enrichFn: opts?.enrichFn,
        });
      }
      this.cloudEnrichPauseRequested = false;
      this.cloudEnrichJob = {
        ...this.cloudEnrichJob,
        running: true,
        paused: false,
        lastSummary: `已恢复后台补刮，剩余 ${this.cloudEnrichQueueIds.length} 部`,
      };
      this.addLog('INFO', '独立Emby', this.cloudEnrichJob.lastSummary);
      this.runCloudEnrichLoop(opts?.delayMs ?? 380, opts?.enrichFn);
      return this.getCloudEnrichJobState();
    }

    private runCloudEnrichLoop(delayMs: number, enrichFn?: typeof enrichSingleCloudTitleReal): void {
      if (this.cloudEnrichLoopPromise) return;
      const worker = enrichFn || enrichSingleCloudTitleReal;
      const run = async () => {
        let dirtyCount = 0;
        const flushBatch = () => {
          if (dirtyCount <= 0) return;
          const latest = this.getStandaloneCloudTitles();
          this.saveStandaloneCloudTitles(latest);
          if (this.cfg.emby_server_mode === 'pure_standalone') {
            this.syncCloudLibraryAsTruthSource();
          }
          dirtyCount = 0;
        };

        try {
          while (this.cloudEnrichQueueIds.length > 0) {
            if (this.cloudEnrichPauseRequested) {
              flushBatch();
              this.cloudEnrichJob = {
                ...this.cloudEnrichJob,
                running: false,
                paused: true,
                currentTitle: '',
                lastSummary: `已暂停后台补刮（已完成 ${this.cloudEnrichJob.processed}/${this.cloudEnrichJob.total}，成功 ${this.cloudEnrichJob.enriched} 部）`,
              };
              return;
            }

            const targetId = this.cloudEnrichQueueIds.shift()!;
            const titles = this.getStandaloneCloudTitles();
            const idx = titles.findIndex((item) => item.id === targetId);
            if (idx < 0) {
              this.cloudEnrichJob.processed += 1;
              continue;
            }

            const target = titles[idx];
            this.cloudEnrichJob.currentTitle = target.title;

            try {
              const res = await worker(target, {
                tmdbBase: this.cfg.tmdb_base,
                tmdbApiKey: this.secrets.tmdb_api_key,
                force: this.cloudEnrichJob.forceAll,
              });
              // Re-read in case scan/archive touched array while awaiting network
              const currentTitles = this.getStandaloneCloudTitles();
              const curIdx = currentTitles.findIndex((item) => item.id === targetId);
              if (curIdx >= 0) {
                currentTitles[curIdx] = res.title;
                this.standaloneCloudTitlesCache = currentTitles;
                dirtyCount += 1;
              }
              if (res.updated) {
                this.cloudEnrichJob.enriched += 1;
              } else if (res.failed) {
                this.cloudEnrichJob.failed += 1;
              }
            } catch {
              this.cloudEnrichJob.failed += 1;
            }

            this.cloudEnrichJob.processed += 1;
            this.cloudEnrichJob.lastSummary = `后台补刮进行中：${this.cloudEnrichJob.processed}/${this.cloudEnrichJob.total}（成功 ${this.cloudEnrichJob.enriched}，失败 ${this.cloudEnrichJob.failed}）`;

            if (dirtyCount >= 5) {
              flushBatch();
            }

            if (this.cloudEnrichQueueIds.length > 0 && delayMs > 0 && !this.cloudEnrichPauseRequested) {
              await new Promise((resolve) => setTimeout(resolve, delayMs));
            }
          }

          flushBatch();
          const summary = `后台全量补刮完成：共处理 ${this.cloudEnrichJob.processed} 部，成功补全 ${this.cloudEnrichJob.enriched} 部${this.cloudEnrichJob.failed > 0 ? `，未命中 ${this.cloudEnrichJob.failed} 部` : ''}`;
          this.cloudEnrichJob = {
            ...this.cloudEnrichJob,
            running: false,
            paused: false,
            currentTitle: '',
            finishedAt: nowSec(),
            lastSummary: summary,
          };
          this.addLog('INFO', '独立Emby', summary);
          this.persist();
        } finally {
          this.cloudEnrichLoopPromise = null;
        }
      };
      this.cloudEnrichLoopPromise = run();
    }

    async enrichStandaloneCloudTitles(limit = 10): Promise<{
      ok: boolean;
      attempted: number;
      enriched: number;
      msg: string;
    }> {
      const current = this.getStandaloneCloudTitles();
      if (current.length === 0) {
        return { ok: true, attempted: 0, enriched: 0, msg: '当前 115 云端片库为空，请先扫描云端片库' };
      }
      const res = await enrichCloudTitlesMetadataReal({
        titles: current,
        tmdbBase: this.cfg.tmdb_base,
        tmdbApiKey: this.secrets.tmdb_api_key,
        maxCount: limit,
      });
      if (res.attempted > 0) {
        this.saveStandaloneCloudTitles(res.titles);
        if (this.cfg.emby_server_mode === 'pure_standalone') {
          this.syncCloudLibraryAsTruthSource();
        }
      }
      const msg =
        res.attempted === 0
          ? '云端片库海报与简介均已完整，无需补刮'
          : `云端片库元数据补刮完成：本轮检测 ${res.attempted} 部，成功补全 ${res.enrichedCount} 部海报/背景图与简介`;
      if (res.enrichedCount > 0) {
        this.addLog('INFO', '独立Emby', msg);
        this.persist();
      }
      return { ok: true, attempted: res.attempted, enriched: res.enrichedCount, msg };
    }

    getStandaloneStatusSummary(): {
      serverId: string;
      titleCount: number;
      episodeCount: number;
      sessionCount: number;
      watchStateCount: number;
      lastScanAt: number;
      scanReport: CloudScanReport | null;
      enrichJob: CloudEnrichJobState;
      dynamicViews: CloudLibraryViewSummary[];
    } {
      const titles = this.getStandaloneCloudTitles();
      const now = Date.now();
      const sessions = this.getStandaloneSessions().filter((s) => s.expiresAt > now);
      const watchStates = this.getStandaloneWatchStates();
      let episodeCount = 0;
      for (const t of titles) episodeCount += t.episodes.length;
      return {
        serverId: this.getStandaloneServerId(),
        titleCount: titles.length,
        episodeCount,
        sessionCount: sessions.length,
        watchStateCount: Object.keys(watchStates).length,
        lastScanAt: this.standaloneLastScanAt,
        scanReport: this.getStandaloneLastScanReport(),
        enrichJob: this.getCloudEnrichJobState(),
        dynamicViews: toCloudLibraryViewSummaries(titles),
      };
    }

    recordStandaloneArchivedFiles(params: {
      title: string;
      year: string;
      tmdbId?: number;
      mediaType: MediaType;
      category: MediaCategory;
      subCategory?: string;
      poster?: string;
      overview?: string;
      genres?: string[];
      folderPath: string;
      files: Array<{
        pickCode: string;
        fid?: string;
        fileName: string;
        relPath?: string;
        sizeBytes?: number;
      }>;
    }): void {
      if (!params.files.length) return;
      const current = this.getStandaloneCloudTitles();
      const updated = upsertCloudLibraryEntry(current, {
        ...params,
        subCategory: params.subCategory || '',
      });
      this.saveStandaloneCloudTitles(updated);
      if (this.cfg.emby_server_mode === 'pure_standalone') {
        this.syncCloudLibraryAsTruthSource();
      }
    }

    async scanStandaloneCloudLibrary(opts?: { autoStartEnrich?: boolean }): Promise<{
      ok: boolean;
      titleCount: number;
      episodeCount: number;
      totalFiles: number;
      report?: CloudScanReport;
      dynamicViews?: CloudLibraryViewSummary[];
      enrichJob?: CloudEnrichJobState;
      msg: string;
    }> {
      if (!this.secrets.cookie115.trim()) {
        return {
          ok: false,
          titleCount: 0,
          episodeCount: 0,
          totalFiles: 0,
          msg: '请先在「网盘与分类路径」中登录 115 网盘后再扫描云端片库',
        };
      }
      const rootCid = (this.cfg.library_root_cid || '0').trim() || '0';
      const tempSub = sanitizeFsSegment(this.cfg.instant_temp_subdir || '_temp');
      const customSkips = (this.cfg.cloud_scan_exclude_dirs || '')
        .split(/[,，\n]/)
        .map((s) => s.trim())
        .filter(Boolean);
      const res = await scan115CloudLibraryReal({
        cookie115: this.secrets.cookie115,
        rootCid,
        extraRoots: this.cfg.cloud_scan_extra_roots || [],
        categoryDirs: this.cfg.category_dirs,
        subs: this.subs,
        rankings: this.rankings,
        existingTitles: this.getStandaloneCloudTitles(),
        skipDirs: Array.from(new Set([tempSub, '_temp', 'cloudsub_temp', ...customSkips])),
        readNfo: Boolean(this.cfg.cloud_scan_read_nfo),
      });
      if (!res.ok) {
        this.addLog('WARN', '独立Emby', `115 云端片库扫描失败：${res.msg || '未知错误'}`);
        return {
          ok: false,
          titleCount: this.getStandaloneCloudTitles().length,
          episodeCount: 0,
          totalFiles: 0,
          report: res.report,
          msg: res.msg || '扫描失败',
        };
      }
      this.saveStandaloneCloudTitles(res.titles);
      this.standaloneLastScanAt = nowSec();
      this.standaloneLastScanReport = res.report;
      this.standaloneScanReportLoaded = true;
      this.db.setKv('standalone_cloud_last_scan_at', this.standaloneLastScanAt);
      this.db.setKv('standalone_cloud_scan_report', res.report);
      if (this.cfg.emby_server_mode === 'pure_standalone') {
        this.syncCloudLibraryAsTruthSource();
      }
      let episodeCount = 0;
      for (const t of res.titles) episodeCount += t.episodes.length;
      const dynamicViews = toCloudLibraryViewSummaries(res.titles);
      const shouldAutoEnrich =
        opts?.autoStartEnrich !== undefined ? opts.autoStartEnrich : Boolean(this.cfg.cloud_auto_enrich);
      let enrichJob = this.getCloudEnrichJobState();
      if (shouldAutoEnrich && res.titles.length > 0) {
        enrichJob = this.startCloudEnrichBackground({ forceAll: false });
      }
      const failNote =
        res.report.failedDirs.length > 0
          ? `（注意：${res.report.failedDirs.length} 个目录因限流/超时未能读取，可在诊断报告中查看）`
          : '';
      const enrichNote =
        enrichJob.running && enrichJob.total > 0
          ? `；已自动启动后台补刮（待补 ${enrichJob.total} 部）`
          : '';
      const msg = `115 云端片库索引完成：扫描 ${res.report.scannedRoots} 个根目录 / ${res.report.scannedDirs} 个文件夹，共收录 ${res.titles.length} 部影视（${episodeCount} 个视频，划分 ${dynamicViews.length} 个子分区库）${failNote}${enrichNote}`;
      this.addLog(res.report.failedDirs.length > 0 ? 'WARN' : 'INFO', '独立Emby', msg);
      this.persist();
      return {
        ok: true,
        titleCount: res.titles.length,
        episodeCount,
        totalFiles: res.totalFiles,
        report: res.report,
        dynamicViews,
        enrichJob,
        msg,
      };
    }

    async syncEmbyLibraryReal(): Promise<{ items: number; files: number; live: boolean; msg: string }> {
      // Pure Standalone Mode: 115 Cloud Library is the authoritative truth source (no external Emby required)
      if (this.cfg.emby_server_mode === 'pure_standalone') {
        if (this.secrets.cookie115.trim()) {
          const scanned = await this.scanStandaloneCloudLibrary();
          if (scanned.ok) {
            return {
              items: this.library.length,
              files: this.getLibraryFileTotal(),
              live: true,
              msg: `纯独立模式：已同步 115 云端片库（${this.library.length} 部影视，${this.getLibraryFileTotal()} 个视频），订阅缺集对账完成`,
            };
          }
        }
        const synced = this.syncCloudLibraryAsTruthSource();
        return { items: synced.items, files: synced.files, live: this.getStandaloneCloudTitles().length > 0, msg: synced.msg };
      }

      // Proxy / Hybrid Mode: external Emby library remains the authoritative truth source!
      if (this.cfg.emby_url && this.secrets.emby_api_key) {
        const real = await fetchEmbyLibraryReal({
          embyUrl: this.cfg.emby_url,
          apiKey: this.secrets.emby_api_key,
          subs: this.subs,
        });
        if (real.ok) {
          if (real.warning) {
            this.addLog('WARN', 'Emby完整性告警', real.warning);
          }
          const filteredItems = real.items.filter((item) => !this.isInstantTempLibraryItem(item));
          const excludedTempCount = real.items.length - filteredItems.length;
          this.library = filteredItems;
          const t = nowSec();
          const subsSnapshot = this.subs.slice();
          let reopenedCount = 0;
          let tmdbStatusChecked = 0;
          for (const sub of subsSnapshot) {
            const subCat = classifyMediaCategory({
              mediaType: sub.media_type,
              genres: sub.genres,
              region: sub.region,
              categoryOverride: sub.category_override,
              title: sub.official || sub.title,
              alias: sub.alias,
              overview: sub.overview,
            }).category;
            const subNormNames = new Set(
              [sub.official, sub.title, ...(sub.alias || '').split(/[/|、,，]/)]
                .map((s) => normalizeText(s || ''))
                .filter((s) => s.length >= 2)
            );
            const lib =
              this.library.find(
                (l) =>
                  l.media_type === sub.media_type &&
                  l.tmdb_id > 0 &&
                  sub.tmdb_id > 0 &&
                  l.tmdb_id === sub.tmdb_id
              ) ||
              this.library.find((l) => {
                if (l.media_type !== sub.media_type) return false;
                const nt = normalizeText(l.title || '');
                if (!nt || !subNormNames.has(nt)) return false;
                if (l.year && sub.year && Math.abs(Number(l.year) - Number(sub.year)) > 1) return false;
                return l.category === subCat || !sub.year || l.year === sub.year;
              });
            const effTotal = sub.media_type === 'movie' ? Math.max(1, sub.total_eps) : sub.total_eps;
            const localReal = this.getRealLocalArchivedCounts(sub);
            const useLocalReal = Boolean(localReal && (localReal.totalFiles > 0 || !lib || lib.have_eps === 0));
            if (useLocalReal && localReal) {
              // Local deduplicated STRM files on disk are the authoritative truth (prevents Emby metadata inflation)
              sub.have_eps = localReal.regularCount;
              sub.special_eps = localReal.specialCount;
              sub.missing_eps = effTotal > 0 ? Math.max(0, effTotal - sub.have_eps) : 0;
              if (lib) {
                lib.have_eps = localReal.regularCount;
                lib.special_eps = localReal.specialCount;
                lib.total_eps = resolveLibraryItemTotalEps({
                  mediaType: lib.media_type,
                  haveEps: lib.have_eps,
                  linkedSub: sub,
                  existingTotalEps: lib.total_eps,
                });
                lib.updated_at = t;
              }
            } else if (lib) {
              sub.have_eps = lib.have_eps;
              sub.missing_eps = effTotal > 0 ? Math.max(0, effTotal - lib.have_eps) : 0;
              sub.special_eps = lib.special_eps;
              lib.total_eps = resolveLibraryItemTotalEps({
                mediaType: lib.media_type,
                haveEps: lib.have_eps,
                linkedSub: sub,
                existingTotalEps: lib.total_eps,
              });
              lib.updated_at = t;
            } else {
              // Item is absent from both local STRM archive and Emby -> reset library progress so completed subs reopen
              sub.have_eps = 0;
              sub.special_eps = 0;
              sub.missing_eps = effTotal > 0 ? effTotal : 1;
            }
            // Refresh stale 'Returning Series' TMDB status when a TV show has caught up so ended shows can actually mark done
            if (
              sub.missing_eps === 0 &&
              this.isOngoingSeries(sub) &&
              this.secrets.tmdb_api_key.trim() &&
              tmdbStatusChecked < 15
            ) {
              tmdbStatusChecked += 1;
              await this.enrichSubscriptionMetadata(sub);
              const updatedEffTotal = sub.media_type === 'movie' ? Math.max(1, sub.total_eps) : sub.total_eps;
              sub.missing_eps = updatedEffTotal > 0 ? Math.max(0, updatedEffTotal - sub.have_eps) : 0;
              if (lib) {
                lib.total_eps = resolveLibraryItemTotalEps({
                  mediaType: lib.media_type,
                  haveEps: lib.have_eps,
                  linkedSub: sub,
                  existingTotalEps: lib.total_eps,
                });
              }
            }
            const pol = this.applyCompletionPolicy(sub);
            if (pol.reopened) reopenedCount += 1;
          }
          const files = this.getLibraryFileTotal();
          const tempNote = excludedTempCount > 0 ? `（已自动过滤 ${excludedTempCount} 条临时点播项）` : '';
          const reopenNote =
            reopenedCount > 0 ? `，已将 ${reopenedCount} 个库内缺失的已完成订阅恢复为追更中` : '';
          const msg = `已实时读取 Emby 媒体库：${this.library.length} 部影视（${files} 个文件）${tempNote}，订阅缺集对账完成${reopenNote}`;
          this.addLog('INFO', 'Emby库读取', msg);
          this.persist();
          return { items: this.library.length, files, live: true, msg };
        }
        this.addLog('WARN', 'Emby库读取失败', real.error || '无法连接 Emby');
        this.persist();
        return { items: this.library.length, files: this.getLibraryFileTotal(), live: false, msg: real.error || '连接失败' };
      }

      const fallback = this.syncEmbyLibrary();
      return { ...fallback, live: false, msg: `本地索引对账完成（未配置 Emby API Key，当前展示本地缓存 ${fallback.items} 部）` };
    }

    syncEmbyLibrary(): { items: number; files: number } {
      const t = nowSec();
      const subsSnapshot = this.subs.slice();
      let reopenedCount = 0;
      for (const sub of subsSnapshot) {
        const lib =
          this.library.find((l) => l.tmdb_id && l.tmdb_id === sub.tmdb_id) ||
          this.library.find((l) => l.title.toLowerCase() === (sub.official || sub.title).toLowerCase());
        const effTotal = sub.media_type === 'movie' ? Math.max(1, sub.total_eps) : sub.total_eps;
        const localReal = this.getRealLocalArchivedCounts(sub);
        if (localReal) {
          sub.have_eps = localReal.regularCount;
          sub.special_eps = localReal.specialCount;
          sub.missing_eps = effTotal > 0 ? Math.max(0, effTotal - sub.have_eps) : 0;
          if (lib) {
            lib.have_eps = localReal.regularCount;
            lib.special_eps = localReal.specialCount;
            lib.total_eps = resolveLibraryItemTotalEps({
              mediaType: lib.media_type,
              haveEps: lib.have_eps,
              linkedSub: sub,
              existingTotalEps: lib.total_eps,
            });
            lib.updated_at = t;
          }
        } else if (lib) {
          sub.have_eps = lib.have_eps;
          sub.missing_eps = effTotal > 0 ? Math.max(0, effTotal - lib.have_eps) : 0;
          sub.special_eps = lib.special_eps;
          lib.total_eps = resolveLibraryItemTotalEps({
            mediaType: lib.media_type,
            haveEps: lib.have_eps,
            linkedSub: sub,
            existingTotalEps: lib.total_eps,
          });
          lib.updated_at = t;
        } else {
          sub.have_eps = 0;
          sub.special_eps = 0;
          sub.missing_eps = effTotal > 0 ? effTotal : 1;
        }
        const pol = this.applyCompletionPolicy(sub);
        if (pol.reopened) reopenedCount += 1;
      }
      const files = this.getLibraryFileTotal();
      const reopenNote =
        reopenedCount > 0 ? `（其中 ${reopenedCount} 个已完成订阅已恢复为追更中）` : '';
      this.addLog(
        'INFO',
        'Emby库读取',
        `已对齐媒体库索引：${this.library.length} 部影视作品（${files} 个媒体文件）${reopenNote}`
      );
      this.persist();
      return { items: this.library.length, files };
    }
  }
  mountPrototypeMethods(Target, StandaloneStoreMixin);
}
