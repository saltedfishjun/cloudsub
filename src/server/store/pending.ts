import type {
  DiscoveredSeriesCandidate,
  ManualShareInspectResult,
  ManualShareWorkPreview,
  MediaRegion,
  MediaType,
  PendingItem,
  PendingStagedFileRef,
  Subscription,
  SuspectCandidateSample,
  SuspectItem,
} from '../../types/cloudsub.ts';
import {
  callLlmReal,
  inspect115ShareReal,
  isValidCloudShareUrl,
  isValidMagnetUrl,
  isValidTransferSourceUrl,
  runWith115Priority,
  searchTmdb,
  smartResolveTmdbCandidate,
  verifyShareLinkAliveReal,
} from '../drivers.ts';
import {
  buildCompanionTmdbQueries,
  classifyMediaCategory,
  extractShareWorkBuckets,
  normalizeText,
  parseWordsReplaceText,
  splitAliasList,
} from '../matcher.ts';
import { discardCachedAliShareVideos, inspectAliShareReal } from '../rapid115.ts';
import {
  discardShareProbeSnapshot,
  getShareProbeSnapshot,
  putFullShareProbeSnapshot,
} from '../shareProbeCache.ts';
import { wrapPosterForWebProxy } from '../externalRankings.ts';
import type { CloudSubStore } from '../store.ts';
import { mountPrototypeMethods, nowSec } from './helpers.ts';
import {
  filterPendingItemsBySource,
  filterSuspectItemsBySource,
  isMagnetLikeUrl,
  resolvePendingItemSource,
  resolveSuspectSampleSource,
} from '../../lib/reviewSource.ts';
import type { ReviewSourceFilter } from '../../types/cloudsub.ts';

export interface PendingStoreMethods {
  markOrphanedReferences(subId: number): void;
  /** @internal */
  upsertSuspect(
    sub: Subscription,
    kind: 'skip' | 'miss',
    rounds: number,
    reason: string,
    lastNote: string,
    samples?: SuspectCandidateSample[]
  ): void;
  getPendingWaitItems(opts?: { source?: ReviewSourceFilter }): PendingItem[];
  getPendingHistoryItems(limit?: number, opts?: { source?: ReviewSourceFilter }): PendingItem[];
  inspectShareContentsReal(params: {
    cloud: '115' | 'aliyun';
    url: string;
    pw?: string;
    note?: string;
    forceRefresh?: boolean;
  }): Promise<{
    ok: boolean;
    shareTitle: string;
    files: PendingStagedFileRef[];
    buckets: ReturnType<typeof extractShareWorkBuckets>['buckets'];
    isMultiWorkBundle: boolean;
    truncatedFolderIds?: string[];
    reusedProbe?: 'full' | 'shallow';
    error?: string;
  }>;
  inspectManualShareReal(params: {
    cloud?: '115' | 'aliyun';
    url: string;
    pw?: string;
    note?: string;
  }): Promise<ManualShareInspectResult>;
  inspectPendingItemReal(
    id: number,
    opts?: { splitCompanions?: boolean; actor?: 'ai' | 'user' }
  ): Promise<{
    ok: boolean;
    item?: PendingItem;
    splitCount: number;
    detectedWorks: string[];
    items: PendingItem[];
    history: PendingItem[];
    msg: string;
  }>;
  checkPendingLinksReal(opts?: {
    id?: number;
    force?: boolean;
    autoPruneDead?: boolean;
  }): Promise<{
    ok: boolean;
    checked: number;
    alive: number;
    dead: number;
    unknown: number;
    pruned: number;
    items: PendingItem[];
    history: PendingItem[];
    msg: string;
  }>;
  pruneDeadPendingReal(): { ok: boolean; pruned: number; items: PendingItem[]; history: PendingItem[]; msg: string };
  getEnrichedSuspects(opts?: { source?: ReviewSourceFilter }): SuspectItem[];
  runSkipWatchReal(): { ok: boolean; count: number; msg: string };
  runAiPendingReview(): Promise<{
    ok: boolean;
    reviewed: number;
    approved: number;
    rejected: number;
    split: number;
    msg: string;
  }>;
}

declare module '../store.ts' {
  interface CloudSubStore extends PendingStoreMethods {}
}

export function applyPendingMethods(Target: typeof CloudSubStore): void {
  class PendingStoreMixin extends Target {
    markOrphanedReferences(subId: number): void {
      const orphanedAt = nowSec();
      for (const item of this.pending) {
        if (item.sub_id === subId) {
          item.orphaned = true;
          item.orphaned_at = orphanedAt;
        }
      }
      for (const task of this.offlineTasks) {
        if (task.sub_id === subId) {
          task.orphaned = true;
          task.orphaned_at = orphanedAt;
        }
      }
      this.persist();
    }

    upsertSuspect(
      sub: Subscription,
      kind: 'skip' | 'miss',
      rounds: number,
      reason: string,
      lastNote: string,
      samples?: SuspectCandidateSample[]
    ): void {
      const existing = this.suspects.find((s) => s.sub_id === sub.id);
      const now = nowSec();
      const topSample = samples && samples.length > 0 ? samples[0] : undefined;
      if (existing) {
        existing.kind = kind;
        existing.rounds = rounds;
        existing.reason = reason;
        existing.last_note = lastNote;
        if (topSample) {
          existing.last_source = resolveSuspectSampleSource(topSample);
          existing.last_url = topSample.url;
          existing.last_pw = topSample.pw;
          existing.last_cloud = topSample.cloud;
          existing.last_score = topSample.score;
          existing.last_gate_detail = topSample.failed_detail || topSample.failed_gate;
        }
        if (samples && samples.length > 0) {
          existing.samples = samples.slice(0, 8);
        }
        existing.updated_at = now;
        return;
      }
      const maxId = this.suspects.reduce((m, x) => (x.id > m ? x.id : m), 10);
      this.suspects.unshift({
        id: maxId + 1,
        sub_id: sub.id,
        title: sub.official || sub.title,
        year: sub.year,
        media_type: sub.media_type,
        poster: sub.poster,
        kind,
        rounds,
        reason,
        last_note: lastNote,
        last_source: topSample ? resolveSuspectSampleSource(topSample) : undefined,
        last_url: topSample?.url,
        last_pw: topSample?.pw,
        last_cloud: topSample?.cloud,
        last_score: topSample?.score,
        last_gate_detail: topSample?.failed_detail || topSample?.failed_gate,
        samples: samples && samples.length > 0 ? samples.slice(0, 8) : undefined,
        updated_at: now,
      });
      if (this.suspects.length > 500) this.suspects.length = 500;
    }

    /**
     * Returns waiting pending items with automatic dead-link hint detection on legacy bad URLs
     * (e.g., non-share URLs like themoviedb.org or items whose reason already says 链接已失效).
     */
    getPendingWaitItems(opts?: { source?: ReviewSourceFilter }): PendingItem[] {
      const mapped = this.pending
        .filter((p) => p.state === 'wait')
        .map((p) => {
          let normalized: PendingItem = p;
          if (!p.link_status) {
            if (p.from_staging) {
              normalized = { ...p, link_status: 'ok' as const, link_check_msg: '已保留在 115 暂存目录' };
            } else if (isValidMagnetUrl(p.url)) {
              const magSrc = resolvePendingItemSource(p);
              normalized = {
                ...p,
                link_status: 'ok' as const,
                link_check_msg:
                  magSrc === 'mikan'
                    ? 'Mikan 磁力链接（确认后走 115 云下载）'
                    : 'PanSou 磁力链接（确认后走 115 云下载）',
              };
            } else if (!isValidTransferSourceUrl(p.url) || /链接已失效|分享已取消|已过期/.test(p.reason || '')) {
              normalized = {
                ...p,
                link_status: 'dead' as const,
                link_check_msg: !isValidTransferSourceUrl(p.url)
                  ? '非有效 115/阿里云盘分享或磁力链接'
                  : '原记录标记链接已失效',
              };
            }
          }
          // Pure read: return a copy with explicit source for legacy rows
          return { ...normalized, source: resolvePendingItemSource(normalized) };
        });
      return filterPendingItemsBySource(mapped, opts?.source || 'all');
    }

    getPendingHistoryItems(limit = 150, opts?: { source?: ReviewSourceFilter }): PendingItem[] {
      const normalized = this.pending
        .filter((p) => p.state !== 'wait')
        .map((p) => ({ ...p, source: resolvePendingItemSource(p) }));
      const filtered = filterPendingItemsBySource(normalized, opts?.source || 'all');
      return filtered
        .sort((a, b) => (b.reviewed_at || b.created_at || 0) - (a.reviewed_at || a.created_at || 0))
        .slice(0, Math.max(10, Math.min(300, limit)));
    }

    /**
     * Read-only inspection of any 115 / Aliyun Drive share link:
     * reads the real share title, lists internal videos (reusing Aliyun cache),
     * and groups them into distinct movie/TV work buckets.
     */
    async inspectShareContentsReal(params: {
      cloud: '115' | 'aliyun';
      url: string;
      pw?: string;
      note?: string;
      forceRefresh?: boolean;
    }): Promise<{
      ok: boolean;
      shareTitle: string;
      files: PendingStagedFileRef[];
      buckets: ReturnType<typeof extractShareWorkBuckets>['buckets'];
      isMultiWorkBundle: boolean;
      truncatedFolderIds?: string[];
      reusedProbe?: 'full' | 'shallow';
      error?: string;
    }> {
      const customRules = parseWordsReplaceText(this.wordsReplaceText).rows;

      // 1. Reuse ephemeral share-probe cache first (populated by liveness probe or recent scan)
      if (!params.forceRefresh) {
        const cached = getShareProbeSnapshot(params.cloud, params.url);
        if (cached) {
          if (cached.depth === 'full' && cached.buckets) {
            return {
              ok: true,
              shareTitle: cached.shareTitle,
              files: cached.files,
              buckets: cached.buckets,
              isMultiWorkBundle: Boolean(cached.isMultiWorkBundle),
              truncatedFolderIds: cached.truncatedFolderIds,
              reusedProbe: 'full',
            };
          }
          // Flat share with no subdirectories and not truncated: liveness probe ALREADY captured every file!
          if (cached.depth === 'shallow' && !cached.hasSubdirs && !cached.truncated && cached.files.length > 0) {
            const grouped = extractShareWorkBuckets({
              entries: cached.files.map((f) => ({
                id: f.fid,
                relFolders: f.relFolders || [],
                fileName: f.name,
              })),
              shareTitle: cached.shareTitle,
              shareNote: params.note,
              customReplaceRules: customRules,
            });
            putFullShareProbeSnapshot({
              cloud: params.cloud,
              url: params.url,
              shareTitle: cached.shareTitle,
              files: cached.files,
              buckets: grouped.buckets,
              isMultiWorkBundle: grouped.isMultiWorkBundle,
            });
            return {
              ok: true,
              shareTitle: cached.shareTitle,
              files: cached.files,
              buckets: grouped.buckets,
              isMultiWorkBundle: grouped.isMultiWorkBundle,
              reusedProbe: 'shallow',
            };
          }
        }
      }

      if (params.cloud === 'aliyun') {
        const aliRes = await inspectAliShareReal({
          shareUrl: params.url,
          sharePw: params.pw,
          maxFiles: 2000,
          maxDepth: 4,
          maxPagesPerDir: 1,
        });
        if (!aliRes.ok) {
          return {
            ok: false,
            shareTitle: aliRes.shareTitle || '',
            files: [],
            buckets: [],
            isMultiWorkBundle: false,
            error: aliRes.error || '读取阿里云盘分享目录失败',
          };
        }
        const stagedFiles: PendingStagedFileRef[] = aliRes.files.map((f) => ({
          fid: f.fileId,
          cid: f.parentFileId || 'root',
          name: f.name,
          size: Number(f.size || 0),
          sha1: f.sha1 || undefined,
          parentHint: f.parentHint || f.relFolders.join(' ') || undefined,
          relFolders: f.relFolders,
          isSubtitle: false,
        }));
        const grouped = extractShareWorkBuckets({
          entries: aliRes.files.map((f) => ({
            id: f.fileId,
            relFolders: f.relFolders,
            fileName: f.name,
          })),
          shareTitle: aliRes.shareTitle,
          shareNote: params.note,
          customReplaceRules: customRules,
        });
        putFullShareProbeSnapshot({
          cloud: 'aliyun',
          url: params.url,
          shareTitle: aliRes.shareTitle,
          files: stagedFiles,
          buckets: grouped.buckets,
          isMultiWorkBundle: grouped.isMultiWorkBundle,
          truncatedFolderIds: aliRes.truncatedFolderIds,
        });
        return {
          ok: true,
          shareTitle: aliRes.shareTitle,
          files: stagedFiles,
          buckets: grouped.buckets,
          isMultiWorkBundle: grouped.isMultiWorkBundle,
          truncatedFolderIds: aliRes.truncatedFolderIds,
        };
      }

      const p115Res = await inspect115ShareReal({
        shareUrl: params.url,
        sharePw: params.pw,
        cookie115: this.secrets.cookie115,
        maxFiles: 400,
        maxDepth: 3,
      });
      if (!p115Res.ok) {
        return {
          ok: false,
          shareTitle: p115Res.shareTitle || '',
          files: [],
          buckets: [],
          isMultiWorkBundle: false,
          error: p115Res.error || '读取 115 分享目录失败',
        };
      }
      const stagedFiles: PendingStagedFileRef[] = p115Res.files.map((f) => ({
        fid: f.fid,
        cid: f.cid || '0',
        name: f.name,
        size: Number(f.size || 0),
        sha1: f.sha1 || undefined,
        parentHint: f.parentHint || undefined,
        relFolders: f.relFolders,
        isSubtitle: false,
      }));
      const grouped = extractShareWorkBuckets({
        entries: p115Res.files.map((f) => ({
          id: f.fid,
          relFolders: f.relFolders,
          fileName: f.name,
        })),
        shareTitle: p115Res.shareTitle,
        shareNote: params.note,
        customReplaceRules: customRules,
      });
      putFullShareProbeSnapshot({
        cloud: '115',
        url: params.url,
        shareTitle: p115Res.shareTitle,
        files: stagedFiles,
        buckets: grouped.buckets,
        isMultiWorkBundle: grouped.isMultiWorkBundle,
      });
      return {
        ok: true,
        shareTitle: p115Res.shareTitle,
        files: stagedFiles,
        buckets: grouped.buckets,
        isMultiWorkBundle: grouped.isMultiWorkBundle,
      };
    }

    /**
     * Inspects a manually-fed share link end-to-end:
     * reads internal files/folders, detects single work vs multi-work bundle,
     * and resolves canonical TMDB metadata (plus existing subscription match) for every work.
     */
    async inspectManualShareReal(params: {
      cloud?: '115' | 'aliyun';
      url: string;
      pw?: string;
      note?: string;
    }): Promise<ManualShareInspectResult> {
      const rawUrl = String(params.url || '').trim();
      const detectedCloud: '115' | 'aliyun' =
        params.cloud === 'aliyun' || /alipan\.com|aliyundrive\.com/i.test(rawUrl) ? 'aliyun' : '115';
      const pw = String(params.pw || '').trim();
      const note = String(params.note || '').trim();

      const inspected = await this.inspectShareContentsReal({
        cloud: detectedCloud,
        url: rawUrl,
        pw,
        note,
      });
      if (!inspected.ok) {
        return {
          ok: false,
          cloud: detectedCloud,
          url: rawUrl,
          pw,
          shareTitle: inspected.shareTitle || '',
          totalVideos: 0,
          totalSize: 0,
          isMultiWorkBundle: false,
          works: [],
          msg: inspected.error || '无法读取该分享链接的目录内容',
        };
      }

      const fileById = new Map(inspected.files.map((f) => [f.fid, f]));
      const customRules = parseWordsReplaceText(this.wordsReplaceText).rows;
      const tmdbKey = this.secrets.tmdb_api_key.trim();
      const works: ManualShareWorkPreview[] = [];

      const bucketsToResolve = inspected.buckets.slice(0, 24);
      for (const bucket of bucketsToResolve) {
        const bucketFiles = bucket.entryIds
          .map((id) => fileById.get(id))
          .filter((f): f is PendingStagedFileRef => Boolean(f));
        const totalSize = bucketFiles.reduce((acc, f) => acc + Number(f.size || 0), 0);

        let tmdbId: number | undefined;
        let tmdbTitle: string | undefined;
        let tmdbYear: string | undefined;
        let tmdbPoster: string | undefined;
        let tmdbGenres: string[] | undefined;
        let tmdbRegion: MediaRegion | undefined;
        let tmdbOverview: string | undefined;
        let resolvedMediaType: MediaType = bucket.mediaTypeGuess;

        if (tmdbKey && bucket.cleanedTitle.length >= 2) {
          const queryPlan = buildCompanionTmdbQueries({
            cleanedTitle: bucket.cleanedTitle,
            sourceSubTitle: inspected.shareTitle || note,
            year: bucket.year || undefined,
          });
          const queryList =
            queryPlan.queries.length > 0
              ? queryPlan.queries
              : [{ kw: bucket.cleanedTitle, year: bucket.year || undefined }];
          for (const qObj of queryList.slice(0, 3)) {
            const hit = await smartResolveTmdbCandidate({
              base: this.cfg.tmdb_base,
              apiKey: tmdbKey,
              query: qObj.kw,
              hintYear: qObj.year || bucket.year || undefined,
              preferMediaType: bucket.mediaTypeGuess,
              customReplaceRules: customRules,
              minSim: 0.62,
            });
            if (hit.item && hit.item.tmdb_id > 0) {
              tmdbId = hit.item.tmdb_id;
              tmdbTitle = hit.item.title;
              tmdbYear = hit.item.year || bucket.year;
              tmdbPoster = hit.item.poster ? wrapPosterForWebProxy(hit.item.poster, this.cfg.poster_delivery_mode) : '';
              tmdbGenres = hit.item.genres;
              tmdbRegion = hit.item.region;
              tmdbOverview = hit.item.overview;
              resolvedMediaType = hit.item.media_type;
              break;
            }
          }
        }

        const normTarget = normalizeText(tmdbTitle || bucket.cleanedTitle);
        const matchedSub = this.subs.find((s) => {
          if (tmdbId && s.tmdb_id === tmdbId && s.media_type === resolvedMediaType) return true;
          const subNorm = normalizeText(s.official || s.title);
          if (normTarget && subNorm && subNorm === normTarget && s.media_type === resolvedMediaType) return true;
          return false;
        });
        if (matchedSub && !tmdbId && matchedSub.tmdb_id > 0) {
          tmdbId = matchedSub.tmdb_id;
          tmdbTitle = matchedSub.official || matchedSub.title;
          tmdbYear = matchedSub.year || bucket.year;
          tmdbPoster = matchedSub.poster;
          tmdbGenres = matchedSub.genres;
          tmdbRegion = matchedSub.region;
          tmdbOverview = matchedSub.overview;
          resolvedMediaType = matchedSub.media_type;
        }

        works.push({
          rawFolderName: bucket.rawFolderName,
          cleanedTitle: bucket.cleanedTitle,
          year: bucket.year,
          mediaType: resolvedMediaType,
          fileCount: bucketFiles.length,
          totalSize,
          sampleFiles: bucket.sampleFiles,
          tmdbId,
          tmdbTitle,
          tmdbYear,
          tmdbPoster,
          tmdbGenres,
          tmdbRegion,
          tmdbOverview,
          matchedSubId: matchedSub?.id,
          matchedSubTitle: matchedSub ? matchedSub.official || matchedSub.title : undefined,
          stagingFiles: bucketFiles.slice(0, 200),
        });
      }

      // For single-work shares, also return top TMDB candidates so the user can manually switch if needed
      let candidates: ManualShareInspectResult['candidates'];
      const primaryWork = works.length === 1 ? works[0] : undefined;
      if (primaryWork && tmdbKey && primaryWork.cleanedTitle.length >= 2) {
        const searchRes = await searchTmdb({
          base: this.cfg.tmdb_base,
          apiKey: tmdbKey,
          kw: primaryWork.cleanedTitle,
          kind: 'multi',
        });
        if (searchRes.ok && searchRes.items.length > 0) {
          candidates = searchRes.items.slice(0, 8).map((c) => ({
            tmdb_id: c.tmdb_id,
            media_type: c.media_type,
            title: c.title,
            original_title: c.original_title,
            year: c.year,
            poster: c.poster ? wrapPosterForWebProxy(c.poster, this.cfg.poster_delivery_mode) : '',
            genres: c.genres,
            region: c.region || '其他',
            overview: c.overview,
          }));
        }
      }

      const totalSize = inspected.files.reduce((acc, f) => acc + Number(f.size || 0), 0);
      const matchedCount = works.filter((w) => Boolean(w.tmdbId)).length;
      const msg = inspected.isMultiWorkBundle
        ? `识别到多作品合集「${inspected.shareTitle || note || '网盘分享'}」：共 ${works.length} 部独立作品（已自动匹配 TMDB ${matchedCount}/${works.length} 部，共 ${inspected.files.length} 个视频）`
        : primaryWork?.tmdbTitle
          ? `已识别为《${primaryWork.tmdbTitle}${primaryWork.tmdbYear ? ` (${primaryWork.tmdbYear})` : ''}》（${primaryWork.mediaType === 'movie' ? '电影' : '剧集'} · TMDB #${primaryWork.tmdbId} · ${inspected.files.length} 个视频）`
          : `已读取 ${inspected.files.length} 个视频（片名线索：${primaryWork?.cleanedTitle || inspected.shareTitle || '未知'}），暂未自动锁定 TMDB 条目，请手动选片或绑定订阅`;

      return {
        ok: true,
        cloud: detectedCloud,
        url: rawUrl,
        pw,
        shareTitle: inspected.shareTitle,
        totalVideos: inspected.files.length,
        totalSize,
        isMultiWorkBundle: inspected.isMultiWorkBundle,
        works,
        primaryWork,
        candidates,
        msg,
      };
    }

    /**
     * Inspects a waiting PendingItem's real share directory tree to list internal videos/works,
     * and optionally splits multi-work / theatrical movie bundles (e.g. 海贼王剧场版合集)
     * into individual TMDB-matched PendingItems with prelisted files.
     */
    async inspectPendingItemReal(
      id: number,
      opts?: { splitCompanions?: boolean; actor?: 'ai' | 'user' }
    ): Promise<{
      ok: boolean;
      item?: PendingItem;
      splitCount: number;
      detectedWorks: string[];
      items: PendingItem[];
      history: PendingItem[];
      msg: string;
    }> {
      const item = this.pending.find((p) => p.id === id);
      if (!item) {
        return {
          ok: false,
          splitCount: 0,
          detectedWorks: [],
          items: this.getPendingWaitItems(),
          history: this.getPendingHistoryItems(),
          msg: '待确认条目不存在',
        };
      }
      if (item.from_staging) {
        return {
          ok: true,
          item,
          splitCount: 0,
          detectedWorks: item.detected_works || [],
          items: this.getPendingWaitItems(),
          history: this.getPendingHistoryItems(),
          msg: '该条目已位于 115 暂存目录',
        };
      }
      if (isValidMagnetUrl(item.url)) {
        return {
          ok: false,
          item,
          splitCount: 0,
          detectedWorks: [],
          items: this.getPendingWaitItems(),
          history: this.getPendingHistoryItems(),
          msg: '磁力链接无法在线预览包内目录；确认后将直接提交 115 云下载并在完成后自动识别归档',
        };
      }
      if (!isValidCloudShareUrl(item.url)) {
        return {
          ok: false,
          item,
          splitCount: 0,
          detectedWorks: [],
          items: this.getPendingWaitItems(),
          history: this.getPendingHistoryItems(),
          msg: '该条目链接不是有效的 115/阿里云盘分享链接',
        };
      }

      // Zero-API-call split reuse: when splitting a bundle that ALREADY persisted its complete (<300, unsampled)
      // staging_files from an earlier scan, split directly without hitting Aliyun/115 again!
      const hasCompleteSavedFiles = Boolean(
        opts?.splitCompanions &&
          item.staging_files &&
          item.staging_files.length > 0 &&
          item.staging_files.length < 300 &&
          !String(item.link_check_msg || '').includes('抽样')
      );

      let inspected: Awaited<ReturnType<CloudSubStore['inspectShareContentsReal']>>;
      if (hasCompleteSavedFiles && item.staging_files) {
        const customRules = parseWordsReplaceText(this.wordsReplaceText).rows;
        const savedFiles = item.staging_files;
        const grouped = extractShareWorkBuckets({
          entries: savedFiles.map((f) => ({
            id: f.fid,
            relFolders: f.relFolders || [],
            fileName: f.name,
          })),
          shareTitle: item.share_title || item.title,
          shareNote: item.note,
          customReplaceRules: customRules,
        });
        inspected = {
          ok: true,
          shareTitle: item.share_title || item.title,
          files: savedFiles,
          buckets: grouped.buckets,
          isMultiWorkBundle: grouped.isMultiWorkBundle,
        };
      } else {
        inspected = await this.inspectShareContentsReal({
          cloud: item.cloud,
          url: item.url,
          pw: item.pw,
          note: item.note,
        });
      }

      if (!inspected.ok) {
        return {
          ok: false,
          item,
          splitCount: 0,
          detectedWorks: [],
          items: this.getPendingWaitItems(),
          history: this.getPendingHistoryItems(),
          msg: inspected.error || '扫描分享包内部目录失败',
        };
      }

      const truncatedSet = new Set(inspected.truncatedFolderIds || []);
      const hasSampledDirs = truncatedSet.size > 0;

      item.share_title = inspected.shareTitle || item.share_title;
      item.staging_files = inspected.files.slice(0, 300);
      item.detected_works = inspected.buckets.map((b) =>
        b.year && !b.rawFolderName.includes(b.year) ? `${b.rawFolderName} (${b.year})` : b.rawFolderName
      );
      item.link_status = 'ok';
      item.link_check_msg = inspected.isMultiWorkBundle
        ? hasSampledDirs
          ? `分享有效 · 包内含 ${inspected.buckets.length} 部作品 / 已抽样 ${inspected.files.length} 个视频（转存时自动拉全集）`
          : `分享有效 · 包内含 ${inspected.buckets.length} 部作品 / ${inspected.files.length} 个视频`
        : hasSampledDirs
          ? `分享有效 · 已抽样 ${inspected.files.length} 个视频（转存时自动拉全集）`
          : `分享有效 · 共 ${inspected.files.length} 个视频`;
      item.link_checked_at = nowSec();

      let splitCount = 0;
      if (opts?.splitCompanions && inspected.buckets.length >= 2) {
        const fileById = new Map(inspected.files.map((f) => [f.fid, f]));
        const discovered: DiscoveredSeriesCandidate[] = inspected.buckets.map((b) => {
          const groupFiles = b.entryIds
            .map((fid) => fileById.get(fid))
            .filter((f): f is PendingStagedFileRef => Boolean(f));
          // If this bucket came from a sampled mega-folder (e.g. 1-1100), omit prelisted stagingFiles so confirming
          // transfer crawls the complete episode set instead of stopping at the 100-item preview sample!
          const bucketIsSampled = groupFiles.some((f) => Boolean(f.cid && truncatedSet.has(f.cid)));
          return {
            rawFolderName: b.rawFolderName,
            cleanedTitle: b.cleanedTitle,
            year: b.year || undefined,
            mediaTypeGuess: b.mediaTypeGuess,
            fileCount: groupFiles.length,
            relationReason: `从合集分享包「${inspected.shareTitle || item.note}」拆分识别（原关联：${item.title}）`,
            sourceSubId: item.sub_id || 0,
            sourceSubTitle: item.title,
            cloud: item.cloud,
            shareUrl: item.url,
            sharePw: item.pw,
            fromStaging: false,
            stagingFiles: bucketIsSampled ? undefined : groupFiles.slice(0, 200),
          };
        });
        splitCount = await this.handleDiscoveredCompanionSeries(discovered, { allowExistingSubs: true });
        if (splitCount > 0) {
          item.state = 'done';
          item.staging_files = undefined;
          item.reviewed_by = opts.actor || 'user';
          item.reviewed_at = nowSec();
          if (opts.actor === 'ai') item.ai_decision = 'split_bundle';
          item.ai_verdict = `${opts.actor === 'ai' ? 'AI' : '人工'}识别为多作品合集，已拆分为 ${splitCount} 个独立待确认条目（共检出 ${inspected.buckets.length} 部）`;
          discardShareProbeSnapshot(item.cloud, item.url);
        }
      }

      const msg =
        splitCount > 0
          ? `已将「${inspected.shareTitle || item.title}」拆分为 ${splitCount} 个独立作品条目进入待确认队列（含已有订阅与洗版候选，均已完成 TMDB 识别与文件清单记录）`
          : opts?.splitCompanions && inspected.buckets.length >= 2
            ? `包内共检出 ${inspected.buckets.length} 部作品，但均已在订阅库中且现有画质不低于当前分享源（或已暂停洗版），无需重复入队`
            : inspected.isMultiWorkBundle
              ? `已扫描包内目录：发现 ${inspected.buckets.length} 部独立作品（${hasSampledDirs ? '已抽样 ' : '共 '}${inspected.files.length} 个视频），可点击「拆分包内作品」逐部确认`
              : `已扫描包内目录：${hasSampledDirs ? '已抽样 ' : '共 '}${inspected.files.length} 个视频`;
      this.addLog('INFO', '待确认扫包', `[#${item.id} ${item.title}] ${msg}`);
      this.persist();
      return {
        ok: true,
        item,
        splitCount,
        detectedWorks: item.detected_works || [],
        items: this.getPendingWaitItems(),
        history: this.getPendingHistoryItems(),
        msg,
      };
    }

    /**
     * Runs high-priority live link verification on waiting pending items (single or batch),
     * optionally pruning confirmed dead links automatically.
     */
    async checkPendingLinksReal(opts?: {
      id?: number;
      force?: boolean;
      autoPruneDead?: boolean;
    }): Promise<{
      ok: boolean;
      checked: number;
      alive: number;
      dead: number;
      unknown: number;
      pruned: number;
      items: PendingItem[];
      history: PendingItem[];
      msg: string;
    }> {
      return runWith115Priority('high', async () => {
        const targets = this.pending.filter((p) => {
          if (p.state !== 'wait') return false;
          if (opts?.id && p.id !== opts.id) return false;
          return true;
        });

        let checked = 0;
        let alive = 0;
        let dead = 0;
        let unknown = 0;
        let pruned = 0;
        const now = nowSec();

        for (const item of targets) {
          // Reuse recent check (< 5 min) unless force=true
          if (
            !opts?.force &&
            item.link_checked_at &&
            now - item.link_checked_at < 300 &&
            item.link_status &&
            item.link_status !== 'unknown'
          ) {
            if (item.link_status === 'ok') alive += 1;
            else if (item.link_status === 'dead') dead += 1;
            continue;
          }

          if (item.from_staging) {
            item.link_status = 'ok';
            item.link_check_msg = '已保留在 115 暂存目录';
            item.link_checked_at = now;
            checked += 1;
            alive += 1;
            continue;
          }

          if (isValidMagnetUrl(item.url)) {
            const magSrc = resolvePendingItemSource(item);
            item.link_status = 'ok';
            item.link_check_msg =
              magSrc === 'mikan'
                ? 'Mikan 磁力链接（确认后走 115 云下载）'
                : 'PanSou 磁力链接（确认后走 115 云下载）';
            item.link_checked_at = now;
            checked += 1;
            alive += 1;
            continue;
          }

          const chk = await verifyShareLinkAliveReal({
            url: item.url,
            pw: item.pw,
            cloud: item.cloud,
            cookie115: this.secrets.cookie115,
            pansouUrl: this.cfg.pansou_url,
          });
          item.link_status = chk.status;
          item.link_check_msg = chk.msg;
          item.link_checked_at = nowSec();
          if (chk.shareTitle) item.share_title = chk.shareTitle;
          checked += 1;
          if (chk.status === 'ok') alive += 1;
          else if (chk.status === 'dead') dead += 1;
          else unknown += 1;
        }

        const autoPruneDead = opts?.autoPruneDead !== false;
        if (autoPruneDead) {
          for (const item of targets) {
            const isBadUrl = !item.from_staging && !isValidTransferSourceUrl(item.url);
            if (item.state === 'wait' && (item.link_status === 'dead' || isBadUrl)) {
              item.state = 'ignored';
              item.reviewed_by = 'dead_link';
              item.reviewed_at = nowSec();
              pruned += 1;
            }
          }
        }

        const msg =
          pruned > 0
            ? `验活完成：共检测 ${checked} 条，有效 ${alive} 条，已自动剔除失效死链 ${pruned} 条`
            : `验活完成：共检测 ${checked} 条，有效 ${alive} 条，已失效 ${dead} 条，未知 ${unknown} 条`;
        this.addLog('INFO', '待确认验活', msg);
        this.persist();
        return {
          ok: true,
          checked,
          alive,
          dead,
          unknown,
          pruned,
          items: this.getPendingWaitItems(),
          history: this.getPendingHistoryItems(),
          msg,
        };
      });
    }

    pruneDeadPendingReal(): { ok: boolean; pruned: number; items: PendingItem[]; history: PendingItem[]; msg: string } {
      let pruned = 0;
      for (const p of this.pending) {
        if (p.state !== 'wait') continue;
        const isBadUrl = !p.from_staging && !isValidTransferSourceUrl(p.url);
        const isDead =
          p.link_status === 'dead' || isBadUrl || /链接已失效|分享已取消|已过期/.test(p.reason || '');
        if (isDead) {
          p.state = 'ignored';
          p.reviewed_by = 'dead_link';
          p.reviewed_at = nowSec();
          pruned += 1;
        }
      }
      const msg = pruned > 0 ? `已清理 ${pruned} 条失效死链/无效来源` : '当前队列没有已确认的死链';
      if (pruned > 0) {
        this.addLog('INFO', '待确认清理死链', msg);
        this.persist();
      }
      return { ok: true, pruned, items: this.getPendingWaitItems(), history: this.getPendingHistoryItems(), msg };
    }

    /**
     * Returns enriched SuspectItems with current subscription rule snapshots and
     * fallback candidate samples recovered from recent FoundRecords for pre-existing suspects.
     */
    getEnrichedSuspects(opts?: { source?: ReviewSourceFilter }): SuspectItem[] {
      const enriched = this.suspects.map((sp) => {
        const sub = this.subs.find((s) => s.id === sp.sub_id);
        const sub_rules = sub
          ? {
              alias: sub.alias || '',
              include_words: sub.include_words || '',
              exclude_words: sub.exclude_words || '',
              year_strict: Boolean(sub.year_strict),
              have_eps: sub.have_eps,
              total_eps: sub.total_eps,
              last_poll_at: sub.last_poll_at,
            }
          : undefined;

        let samples: SuspectCandidateSample[] =
          sp.samples && sp.samples.length > 0
            ? sp.samples.map((sm) => ({ ...sm, source: resolveSuspectSampleSource(sm) }))
            : [];
        if (samples.length === 0) {
          const relatedFound = this.found
            .filter((f) => f.sub_id === sp.sub_id && !f.transferred)
            .slice(0, 6);
          const relatedPending = this.pending
            .filter((p) => p.sub_id === sp.sub_id)
            .slice(0, 4);
          const combined: SuspectCandidateSample[] = [];
          for (const f of relatedFound) {
            combined.push({
              cloud: f.cloud,
              source: isMagnetLikeUrl(f.url) ? 'mikan' : 'pansou',
              url: f.url,
              pw: f.pw,
              note: f.note,
              score: f.score,
              failed_gate: f.matched ? '转存未完成' : '规则跳过',
              failed_detail: f.msg,
            });
          }
          for (const p of relatedPending) {
            if (!combined.some((x) => x.url === p.url)) {
              combined.push({
                cloud: p.cloud,
                source: resolvePendingItemSource(p),
                url: p.url,
                pw: p.pw,
                note: p.note,
                valid: p.link_status,
                score: p.score,
                failed_gate: '待确认擦边',
                failed_detail: p.reason,
              });
            }
          }
          samples = combined;
        }

        const first = samples[0];
        return {
          ...sp,
          last_source:
            sp.last_source ||
            (sp.last_url
              ? isMagnetLikeUrl(sp.last_url)
                ? 'mikan'
                : 'pansou'
              : first
                ? resolveSuspectSampleSource(first)
                : undefined),
          last_url: sp.last_url || first?.url,
          last_pw: sp.last_pw || first?.pw,
          last_cloud: sp.last_cloud || first?.cloud,
          last_score: sp.last_score ?? first?.score,
          last_gate_detail: sp.last_gate_detail || first?.failed_detail,
          samples,
          sub_rules,
        };
      });
      return filterSuspectItemsBySource(enriched, opts?.source || 'all');
    }

    runSkipWatchReal(): { ok: boolean; count: number; msg: string } {
      const activeIds = new Set(this.subs.filter((s) => s.status === 'active').map((s) => s.id));
      // Prune suspects whose subscription was deleted, paused, or completed
      this.suspects = this.suspects.filter((sp) => activeIds.has(sp.sub_id));

      for (const sub of this.subs) {
        if (sub.status !== 'active') {
          if (sub.skip_rounds || sub.miss_rounds) {
            sub.skip_rounds = 0;
            sub.miss_rounds = 0;
          }
          continue;
        }
        if ((sub.skip_rounds || 0) >= 2) {
          this.upsertSuspect(
            sub,
            'skip',
            sub.skip_rounds || 2,
            `连续 ${sub.skip_rounds} 轮因必含词/排除词/年份规则跳过候选资源`,
            sub.alias || sub.official || sub.title
          );
        } else if ((sub.miss_rounds || 0) >= 3) {
          this.upsertSuspect(
            sub,
            'miss',
            sub.miss_rounds || 3,
            `连续 ${sub.miss_rounds} 轮搜源未达到匹配阈值，建议检查别名或标题纠偏表`,
            sub.official || sub.title
          );
        }
      }

      const count = this.suspects.length;
      const msg =
        count > 0
          ? `跳过错漏巡检完成：当前共有 ${count} 条疑似误判订阅待复核`
          : '跳过错漏巡检完成：所有追更中订阅规则命中正常，无疑似误判';
      const job = this.jobs.find((j) => j.key === 'skipwatch');
      if (job) {
        job.last_run_at = nowSec();
        job.last_status = count > 0 ? 'warn' : 'ok';
        job.last_summary = msg;
      }
      this.addLog(count > 0 ? 'WARN' : 'INFO', '跳过错漏', msg);
      this.persist();
      return { ok: true, count, msg };
    }

    async runAiPendingReview(): Promise<{
      ok: boolean;
      reviewed: number;
      approved: number;
      rejected: number;
      split: number;
      msg: string;
    }> {
      const waiting = this.pending.filter((p) => p.state === 'wait').slice(0, 5);
      const job = this.jobs.find((j) => j.key === 'ai');

      if (waiting.length === 0) {
        const msg = '待确认队列为空，无需 AI 核验';
        if (job) {
          job.last_run_at = nowSec();
          job.last_status = 'ok';
          job.last_summary = msg;
        }
        this.persist();
        return { ok: true, reviewed: 0, approved: 0, rejected: 0, split: 0, msg };
      }

      if (!this.cfg.llm_base.trim()) {
        const msg = '未配置 LLM 接口基址，跳过 AI 擦边核验';
        if (job) {
          job.last_run_at = nowSec();
          job.last_status = 'warn';
          job.last_summary = msg;
        }
        this.persist();
        return { ok: false, reviewed: 0, approved: 0, rejected: 0, split: 0, msg };
      }

      let reviewed = 0;
      let approved = 0;
      let rejected = 0;
      let split = 0;

      for (const item of waiting) {
        try {
          // Reuse ephemeral probe snapshot (or crawl once into ephemeral cache) BEFORE asking AI —
          // do NOT persist heavy staging_files onto the item until we know it stays in 'wait'!
          let inspectedFiles: PendingStagedFileRef[] = item.staging_files || [];
          let shareTitle = item.share_title || '';
          let detectedWorks = Array.isArray(item.detected_works) ? item.detected_works : [];
          let reusedProbeTag = '';

          if (!item.from_staging && inspectedFiles.length === 0 && isValidCloudShareUrl(item.url)) {
            const probeRes = await this.inspectShareContentsReal({
              cloud: item.cloud,
              url: item.url,
              pw: item.pw,
              note: item.note,
            });
            if (probeRes.ok) {
              inspectedFiles = probeRes.files.slice(0, 300);
              shareTitle = probeRes.shareTitle || shareTitle;
              detectedWorks = probeRes.buckets.map((b) =>
                b.year && !b.rawFolderName.includes(b.year) ? `${b.rawFolderName} (${b.year})` : b.rawFolderName
              );
              item.share_title = shareTitle || item.share_title;
              item.detected_works = detectedWorks.slice(0, 30);
              item.link_status = 'ok';
              item.link_checked_at = nowSec();
              if (probeRes.reusedProbe) reusedProbeTag = `（复用${probeRes.reusedProbe === 'shallow' ? '探活' : '缓存'}快照）`;
            }
          }

          const sub = this.subs.find((s) => s.id === item.sub_id);
          const sampleFiles = inspectedFiles.slice(0, 8).map((f) => f.name);
          const hasMultiWorks = detectedWorks.length >= 2;
          const subCls = sub
            ? classifyMediaCategory({
                mediaType: sub.media_type,
                genres: sub.genres,
                region: sub.region,
                categoryDirs: this.cfg.category_dirs,
                categoryOverride: sub.category_override,
                title: sub.official || sub.title,
                alias: sub.alias,
                overview: sub.overview,
              })
            : null;
          const subTypeDesc = subCls
            ? `${subCls.categoryFolder}/${subCls.subCategory} (${item.media_type === 'movie' ? '电影' : '剧集'})`
            : item.media_type === 'movie'
              ? '电影'
              : '剧集';
          const seasonSummary =
            sub?.season_map && sub.season_map.length > 0
              ? sub.season_map
                  .filter((s) => s.season_number > 0)
                  .map((s) => `S${String(s.season_number).padStart(2, '0')}:${s.episode_count}集`)
                  .join(' / ')
              : '';
          const epMetaDesc =
            item.media_type === 'tv' && sub
              ? [
                  sub.total_eps > 0 ? `TMDB总集数：${sub.total_eps}集` : '',
                  sub.tmdb_status ? `状态：${sub.tmdb_status}` : '',
                  seasonSummary ? `分季：${seasonSummary}` : '',
                ]
                  .filter(Boolean)
                  .join('，')
              : '';
          const subRuleDesc = sub
            ? [
                sub.include_words ? `必含词：${sub.include_words}` : '',
                sub.exclude_words ? `排除词：${sub.exclude_words}` : '',
              ]
                .filter(Boolean)
                .join('；')
            : '';

          const prompt = [
            '你是影视订阅审核助手。请结合目标作品与分享包实际内部目录，判断候选资源如何处理，仅输出单行严格 JSON：{"verdict":"approve"|"reject"|"split_bundle"|"unsure","reason":"简短中文理由"}',
            `目标作品：${item.title} (${item.year || '未知年份'})，精准分类：${subTypeDesc}，别名：${sub?.alias || '无'}`,
            epMetaDesc ? `剧集信息：${epMetaDesc}` : '',
            subRuleDesc ? `订阅过滤词：${subRuleDesc}` : '',
            `候选标题：${item.note}`,
            shareTitle ? `网盘分享原名：${shareTitle}` : '',
            detectedWorks.length > 0
              ? `包内实际识别到 ${detectedWorks.length} 个作品目录：${detectedWorks.slice(0, 15).join('、')}${detectedWorks.length > 15 ? '…' : ''}`
              : '',
            sampleFiles.length > 0 ? `包内抽样视频文件：${sampleFiles.join(' | ')}` : '',
            `来源：${item.cloud}，规则初评分：${item.score}，待审原因：${item.reason}`,
            '规则（务必严格遵守）：',
            '1. 如果是同作品正片或高质量洗版，输出 approve；',
            '2. 如果该分享是同系列/同IP的「剧场版合集 / 电影合集 / 番外多部合集」（例如订阅TV剧集《航海王》，但分享包内是 14 部海贼王剧场版电影合集），绝对不要输出 reject！若包内有多个独立作品目录则输出 split_bundle（系统会自动拆分为各部独立电影待确认），否则输出 unsure 留给人工决定；',
            '3. 仅当确认为完全无关的不同作品（如《海贼王女》非《航海王》）、动漫与真人剧/短剧错配、电影与剧集错配、集数明显超出目标总集数（如目标仅24集却为80集短剧/他剧）、或枪版/解说/广告/预告/假资源时输出 reject；',
            '4. 拿不准或信息不足时输出 unsure（保留在待确认队列由人工核对）。',
          ]
            .filter(Boolean)
            .join('\n');

          const llmRes = await callLlmReal({
            base: this.cfg.llm_base,
            model: this.cfg.llm_model,
            apiKey: this.secrets.llm_api_key,
            prompt,
          });
          if (!llmRes.ok) {
            item.ai_decision = 'error';
            item.ai_verdict = `AI 调用失败：${llmRes.reply.slice(0, 80)}`;
            if (inspectedFiles.length > 0 && (!item.staging_files || item.staging_files.length === 0)) {
              item.staging_files = inspectedFiles;
            }
            this.addLog('WARN', 'AI核验明细', `[#${item.id} ${item.title}] AI 调用失败：${llmRes.reply.slice(0, 80)}`);
            continue;
          }

          reviewed += 1;
          const jsonMatch = llmRes.reply.match(/\{[\s\S]*\}/);
          let verdict: 'approve' | 'reject' | 'split_bundle' | 'unsure' = 'unsure';
          let reason = llmRes.reply.slice(0, 120);
          if (jsonMatch) {
            try {
              const parsed = JSON.parse(jsonMatch[0]) as { verdict?: string; reason?: string };
              if (
                parsed.verdict === 'approve' ||
                parsed.verdict === 'reject' ||
                parsed.verdict === 'split_bundle' ||
                parsed.verdict === 'unsure'
              ) {
                verdict = parsed.verdict;
              }
              if (parsed.reason) reason = String(parsed.reason).slice(0, 120);
            } catch {
              // Safe to ignore: free-form LLM replies may contain non-JSON braces; fallback keeps verdict='unsure' and surfaces the raw reply snippet in ai_verdict and logs.
            }
          }

          // Guardrail: never let AI silently reject a same-franchise multi-movie / theatrical collection bundle!
          const bundleText = `${item.note} ${shareTitle} ${detectedWorks.slice(0, 6).join(' ')}`;
          const looksTheatricalBundle = /剧场版|大电影|电影合集|合集/i.test(bundleText);
          const franchiseTokens = [item.title, ...splitAliasList(sub?.alias)].filter((t) => t.length >= 2);
          const sharesFranchise = franchiseTokens.some((tok) =>
            normalizeText(bundleText).includes(normalizeText(tok))
          );
          if (verdict === 'reject' && hasMultiWorks && looksTheatricalBundle && sharesFranchise) {
            verdict = 'split_bundle';
            reason = `${reason}（系统防误杀：检测到包内含 ${detectedWorks.length} 部同系列作品，自动转为拆包处理）`;
          }

          item.ai_decision = verdict;
          item.ai_verdict = `${this.cfg.llm_model} 判定 [${verdict}]：${reason}`;
          item.reviewed_by = 'ai';
          item.reviewed_at = nowSec();

          if (verdict === 'split_bundle') {
            if (hasMultiWorks) {
              const splitRes = await this.inspectPendingItemReal(item.id, { splitCompanions: true, actor: 'ai' });
              if (splitRes.splitCount > 0) {
                // Parent bundle is now closed -> immediately drop heavy staging_files from parent record
                item.staging_files = undefined;
                split += 1;
                this.addLog(
                  'INFO',
                  'AI核验明细',
                  `[#${item.id} ${item.title}] AI 判定 [split_bundle]${reusedProbeTag}：已拆分为 ${splitRes.splitCount} 个独立待确认条目（${item.url}）`
                );
              } else {
                // Keep waiting if split produced 0 new items (e.g. all already subscribed/pending)
                item.ai_decision = 'unsure';
                item.ai_verdict = `${this.cfg.llm_model} 判定 [split_bundle→保留]：${reason}（包内作品均已存在或无法继续拆分，已保留供人工核对）`;
                if (inspectedFiles.length > 0) item.staging_files = inspectedFiles;
                this.addLog('INFO', 'AI核验明细', `[#${item.id} ${item.title}] 拆包无可新增条目，保留待确认：${reason}`);
              }
            } else {
              item.ai_decision = 'unsure';
              item.ai_verdict = `${this.cfg.llm_model} 判定 [unsure]：${reason}`;
              if (inspectedFiles.length > 0) item.staging_files = inspectedFiles;
              this.addLog('INFO', 'AI核验明细', `[#${item.id} ${item.title}] 保留待确认：${reason}`);
            }
          } else if (verdict === 'reject') {
            item.state = 'ignored';
            item.staging_files = undefined; // Consume & discard heavy file list immediately on reject
            rejected += 1;
            this.addLog(
              'WARN',
              'AI核验明细',
              `[#${item.id} ${item.title}] AI 判定 [reject]${reusedProbeTag} 已拦截：${reason}｜原候选：${item.note}｜链接：${item.url}`
            );
          } else if (verdict === 'approve' && this.cfg.auto_transfer) {
            const xfer = await this.executeTransferReal({
              subId: item.sub_id || 0,
              tmdbId: item.tmdb_id || sub?.tmdb_id,
              mediaType: item.media_type,
              subTitle: item.title,
              year: item.year,
              genres: sub?.genres,
              region: sub?.region,
              cloud: item.cloud,
              source: resolvePendingItemSource(item),
              url: item.url,
              pw: item.pw,
              note: item.note,
              score: item.score,
            });
            if (xfer.ok) {
              item.state = 'done';
              item.staging_files = undefined; // Consume & discard heavy file list after archive completes
              approved += 1;
              this.addLog(
                'INFO',
                'AI核验明细',
                `[#${item.id} ${item.title}] AI 判定 [approve]${reusedProbeTag} 已放行归档：${reason}｜${xfer.msg}`
              );
            } else {
              if (inspectedFiles.length > 0) item.staging_files = inspectedFiles;
              this.addLog(
                'WARN',
                'AI核验明细',
                `[#${item.id} ${item.title}] AI 判定 [approve] 但转存未成功，仍保留待确认：${xfer.msg}`
              );
            }
          } else {
            // Stays in 'wait' for human confirmation -> keep inspected file list for zero-rescan UI & confirm
            if (inspectedFiles.length > 0 && (!item.staging_files || item.staging_files.length === 0)) {
              item.staging_files = inspectedFiles;
            }
            this.addLog(
              'INFO',
              'AI核验明细',
              `[#${item.id} ${item.title}] AI 判定 [${verdict}]${reusedProbeTag} 保留待确认：${reason}`
            );
          }
        } finally {
          // Consume-and-discard ephemeral probe caches immediately once AI finishes judging this share
          if (!item.from_staging && isValidCloudShareUrl(item.url)) {
            discardShareProbeSnapshot(item.cloud, item.url);
            if (item.cloud === 'aliyun') {
              discardCachedAliShareVideos(item.url);
            }
          }
        }
      }

      // Keep all wait items + up to 200 most recent processed history records (stripping heavy staging_files from history)
      const waitList = this.pending.filter((p) => p.state === 'wait');
      const historyList = this.pending
        .filter((p) => p.state !== 'wait')
        .map((p) => (p.staging_files?.length ? { ...p, staging_files: undefined } : p))
        .sort((a, b) => (b.reviewed_at || b.created_at || 0) - (a.reviewed_at || a.created_at || 0))
        .slice(0, 200);
      this.pending = [...waitList, ...historyList];

      const msg = `AI 核验完成（模型 ${this.cfg.llm_model}）：处理 ${reviewed} 条，自动放行归档 ${approved} 条，合集拆包 ${split} 条，拦截忽略 ${rejected} 条`;
      if (job) {
        job.last_run_at = nowSec();
        job.last_status = 'ok';
        job.last_summary = msg;
      }
      this.addLog('INFO', 'AI擦边核验', msg);
      this.persist();
      return { ok: true, reviewed, approved, rejected, split, msg };
    }
  }
  mountPrototypeMethods(Target, PendingStoreMixin);
}
