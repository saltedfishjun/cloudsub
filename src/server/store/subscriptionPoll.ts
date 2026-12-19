import type {
  CandidateSource,
  DiscoveredSeriesCandidate,
  OfflineFallbackCandidate,
  PanSouItem,
  PendingItem,
  PendingStagedFileRef,
  RankingItem,
  Subscription,
  SuspectCandidateSample,
  TmdbSpecialEpisodeItem,
} from '../../types/cloudsub.ts';
import {
  detectTmdbCrossFormatConflictReal,
  extractMagnetInfoHash,
  fetchMikanBangumiRssReal,
  get115RateLimitState,
  getAliRateLimitState,
  isValidCloudShareUrl,
  isValidMagnetUrl,
  isValidTransferSourceUrl,
  MIKAN_DEFAULT_BASE_URL,
  MIKAN_DEFAULT_MAX_RESULTS,
  MIKAN_MAX_RESULTS_CAP,
  parseMikanBangumiIdInput,
  searchMikanReal,
  searchPanSouReal,
  searchTmdb,
  verifyShareLinkAliveReal,
} from '../drivers.ts';
import {
  buildCompanionTmdbQueries,
  classifyMediaCategory,
  detectNonVideoResource,
  evaluateCandidatePriorityAndDedup,
  evaluateMatchAndNaming,
  extractFansubGroupFromTitle,
  extractSafeTmdbAliases,
  isGenericCompanionContainerFolder,
  isNoiseOrEpisodeRangeTitle,
  matchPreferredSubgroup,
  mergeAliasStrings,
  normalizeText,
  parseCandidateEpisodeRange,
  parseWordsReplaceText,
  resolveTheatricalSpecialToTvSub,
  scoreCompanionTmdbCandidate,
  splitAliasList,
  type SpecialsTvSubCandidate,
} from '../matcher.ts';
import {
  formatQualityCeilingLabel,
  parseQualityProfile,
  shouldRejectRemuxAboveCeiling,
} from '../../lib/qualityProfile.ts';
import { resolvePendingItemSource } from '../../lib/reviewSource.ts';
import { computeSimpleQualityRank, listExistingLocalEpisodeRanks, loadStrmManifest } from '../strm.ts';
import type { CloudSubStore } from '../store.ts';
import { mountPrototypeMethods, nowSec, trimPendingItems } from './helpers.ts';

export function extractPendingEpisodeKey(note: string, mediaType: 'movie' | 'tv'): string {
  if (mediaType !== 'tv') return '';
  const cov = parseCandidateEpisodeRange(note, 'tv');
  if (cov.kind === 'single' && cov.episodeNum !== undefined) {
    return `S${String(cov.season || 1).padStart(2, '0')}E${String(cov.episodeNum).padStart(2, '0')}`;
  }
  return '';
}

/**
 * Checks whether a candidate about to enter the `pending` queue duplicates an existing
 * pending record by URL, normalized BTIH hash, normalized note (same sub + cloud/source or
 * active/done), or same TV single episode (keeping the highest-priority candidate).
 *
 * Dead-link auto-pruned rows (`state === 'ignored' && reviewed_by === 'dead_link'`) only
 * block their own exact URL/hash, never preventing a different alive URL/hash for the same episode.
 */
export function findDuplicatePendingForCandidate(params: {
  pendingList: PendingItem[];
  subId: number;
  mediaType: 'movie' | 'tv';
  cloud: '115' | 'aliyun';
  source: CandidateSource;
  url: string;
  note: string;
  isUpgrade?: boolean;
}): {
  duplicate: boolean;
  reason?: 'url' | 'magnet_hash' | 'same_note' | 'same_episode';
  matchedItem?: PendingItem;
} {
  const { pendingList, subId, mediaType, cloud, source, url, note, isUpgrade } = params;
  const isMagnet = isValidMagnetUrl(url);
  const magnetHash = isMagnet ? extractMagnetInfoHash(url).toLowerCase() : '';
  const normNote = normalizeText(note);
  const epKey = extractPendingEpisodeKey(note, mediaType);
  const candGroup = normalizeText(extractFansubGroupFromTitle(note));

  for (const p of pendingList) {
    if (p.url === url) {
      return { duplicate: true, reason: 'url', matchedItem: p };
    }
    if (magnetHash && isValidMagnetUrl(p.url) && extractMagnetInfoHash(p.url).toLowerCase() === magnetHash) {
      return { duplicate: true, reason: 'magnet_hash', matchedItem: p };
    }

    if (p.sub_id !== subId) continue;
    if (p.state === 'failed') continue;
    if (p.state === 'ignored' && p.reviewed_by === 'dead_link') continue;

    const pSource = resolvePendingItemSource(p);
    const sameChannelSource = p.cloud === cloud && pSource === source;
    const pNormNote = normalizeText(p.note);

    // 1) Same normalized note under the same subscription (blocks duplicate hashes for identical release note)
    if (normNote && pNormNote && pNormNote === normNote) {
      if (sameChannelSource || p.state === 'wait' || p.state === 'done') {
        return { duplicate: true, reason: 'same_note', matchedItem: p };
      }
    }

    // 2) Same TV single episode under the same subscription
    if (epKey) {
      const pEpKey = extractPendingEpisodeKey(p.note, mediaType);
      if (pEpKey && pEpKey === epKey) {
        // Only keep one waiting entry per episode (pendingCandidates is sorted best-first)
        if (p.state === 'wait') {
          return { duplicate: true, reason: 'same_episode', matchedItem: p };
        }
        // Already confirmed/transferred by user or AI -> don't re-queue unless wash-upgrade
        if (p.state === 'done' && !isUpgrade) {
          return { duplicate: true, reason: 'same_episode', matchedItem: p };
        }
        // User/AI explicitly ignored this episode from the same cloud/source & subgroup -> avoid re-entry via alternate hash
        if (p.state === 'ignored' && sameChannelSource) {
          const pGroup = normalizeText(extractFansubGroupFromTitle(p.note));
          if ((candGroup && pGroup && candGroup === pGroup) || (!candGroup && !pGroup)) {
            return { duplicate: true, reason: 'same_episode', matchedItem: p };
          }
        }
      }
    }
  }

  return { duplicate: false };
}

export interface SubscriptionPollStoreMethods {
  handleDiscoveredCompanionSeries(
    discovered: DiscoveredSeriesCandidate[],
    opts?: {
      allowExistingSubs?: boolean;
      specialsByTmdbId?: Map<number, TmdbSpecialEpisodeItem[]> | Record<number, TmdbSpecialEpisodeItem[]>;
    }
  ): Promise<number>;
  pollSubscriptionReal(subId: number): Promise<{ ok: boolean; msg: string }>;
}

declare module '../store.ts' {
  interface CloudSubStore extends SubscriptionPollStoreMethods {}
}

export function applySubscriptionPollMethods(Target: typeof CloudSubStore): void {
  class SubscriptionPollStoreMixin extends Target {
    /**
     * Registers newly discovered companion/franchise/theatrical series found inside a share
     * into the Pending queue (sub_id: null) with optional TMDB lookup + WeCom prompt.
     */
    async handleDiscoveredCompanionSeries(
      discovered: DiscoveredSeriesCandidate[],
      opts?: {
        allowExistingSubs?: boolean;
        specialsByTmdbId?: Map<number, TmdbSpecialEpisodeItem[]> | Record<number, TmdbSpecialEpisodeItem[]>;
      }
    ): Promise<number> {
      if (!discovered.length) return 0;
      let added = 0;
      const allowExistingSubs = Boolean(opts?.allowExistingSubs);
      const allowUpgradeDoneSubs = this.cfg.done_action === 'keep';
      const customRules = parseWordsReplaceText(this.wordsReplaceText).rows;
      const specialMergeToTvS00 = this.cfg.special_merge_to_tv_s00 !== false;
      const specialTvCandidates: SpecialsTvSubCandidate[] = specialMergeToTvS00
        ? await this.buildSpecialsTvSubCandidates(this.subs, {
            allowFetch: true,
            specialsByTmdbId: opts?.specialsByTmdbId,
          })
        : [];
      const linkCheckCache = new Map<
        string,
        { status: 'ok' | 'dead' | 'unknown'; msg: string; checkedAt: number }
      >();
      const archivedDiscoveryLoggedTitles = new Set<string>();
      const archivedLibraryTitleNorms = new Set(
        this.library.map((item) => normalizeText(item.title)).filter(Boolean)
      );
      const archivedManifestTitleNorms = new Set<string>();
      if (this.cfg.strm_dir) {
        const manifest = loadStrmManifest(this.cfg.strm_dir);
        for (const [manifestKey, entry] of Object.entries(manifest)) {
          const segments = String(entry.relPath || manifestKey).split('/').filter(Boolean);
          segments.pop();
          if (segments.length === 0) continue;
          let showDir = segments[segments.length - 1];
          if (/^Season\s+\d+$/i.test(showDir) && segments.length >= 2) {
            showDir = segments[segments.length - 2];
          }
          const showTitle = showDir
            .replace(/\s*\{tmdb-[^}]+\}\s*$/i, '')
            .replace(/\s*\((?:19|20)\d{2}\)\s*$/, '')
            .trim();
          const normShowTitle = normalizeText(showTitle);
          if (normShowTitle) archivedManifestTitleNorms.add(normShowTitle);
        }
      }
      const ingestedSourceUrls = new Set<string>();
      for (const row of this.ingested) {
        // Current IngestedItem has no source URL; accept optional legacy/future fields when present.
        const withSource = row as typeof row & {
          url?: unknown;
          source_url?: unknown;
          share_url?: unknown;
        };
        for (const url of [withSource.url, withSource.source_url, withSource.share_url]) {
          if (typeof url === 'string' && url) ingestedSourceUrls.add(url);
        }
      }

      const mergeStagedFilesIntoPending = (
        existing: PendingItem,
        incoming?: PendingStagedFileRef[]
      ): boolean => {
        if (!incoming || incoming.length === 0) return false;
        const cur = existing.staging_files ? [...existing.staging_files] : [];
        const seenFid = new Set(cur.map((f) => f.fid));
        let addedFiles = 0;
        for (const f of incoming) {
          if (!f.fid || seenFid.has(f.fid)) continue;
          seenFid.add(f.fid);
          cur.push(f);
          addedFiles += 1;
        }
        if (addedFiles > 0) {
          existing.staging_files = cur;
          const videoCount = cur.filter((f) => !f.isSubtitle).length || cur.length;
          existing.note = existing.note.replace(/共\s*\d+\s*个视频/, `共 ${videoCount} 个视频`);
          return true;
        }
        return false;
      };

      for (const cand of discovered) {
        const normSourceTitle = normalizeText(cand.sourceSubTitle || '');
        const sourceSub = this.subs.find(
          (s) =>
            normalizeText(s.official || s.title) === normSourceTitle ||
            normalizeText(s.title) === normSourceTitle
        );
        const sourceAliases: string[] = [];
        if (sourceSub) {
          if (sourceSub.official && sourceSub.official !== cand.sourceSubTitle) {
            sourceAliases.push(sourceSub.official);
          }
          if (sourceSub.title && sourceSub.title !== cand.sourceSubTitle) {
            sourceAliases.push(sourceSub.title);
          }
          if (sourceSub.alias) {
            for (const part of sourceSub.alias.split(/[,，/｜|;\n]+/)) {
              const p = part.trim();
              if (p) sourceAliases.push(p);
            }
          }
        }
        const franchiseHints = [cand.sourceSubTitle, ...sourceAliases].filter(Boolean);

        // Guard 1: Reject pure episode-range / quality / noise / generic movie container folder names
        // (e.g. "1-80", "1-110", "！电影+最新2023大电影", "剧场版", "ONE PIECE 剧场版-内嵌字幕")
        if (
          isNoiseOrEpisodeRangeTitle(cand.cleanedTitle) ||
          isGenericCompanionContainerFolder(cand.cleanedTitle, franchiseHints) ||
          (!cand.rawFolderName.includes(' / ') &&
            (isNoiseOrEpisodeRangeTitle(cand.rawFolderName) ||
              isGenericCompanionContainerFolder(cand.rawFolderName, franchiseHints)))
        ) {
          continue;
        }

        const normClean = normalizeText(cand.cleanedTitle);
        if (!normClean || normClean.length < 2) continue;

        // Guard 2: Must have a valid cloud share URL (never themoviedb.org or dead links) unless held in 115 staging
        let linkStatus: 'ok' | 'dead' | 'unknown' = 'unknown';
        let linkCheckMsg = '';
        let linkCheckedAt: number | undefined;
        if (!cand.fromStaging) {
          if (!isValidCloudShareUrl(cand.shareUrl)) {
            this.addLog(
              'DEBUG',
              '发现同系列拦截',
              `忽略「${cand.rawFolderName}」：来源链接非有效网盘分享地址`
            );
            continue;
          }
          const cacheKey = `${cand.cloud}:${cand.shareUrl}:${cand.sharePw || ''}`;
          let cached = linkCheckCache.get(cacheKey);
          if (!cached) {
            const chk = await verifyShareLinkAliveReal({
              url: cand.shareUrl,
              pw: cand.sharePw,
              cloud: cand.cloud,
              cookie115: this.secrets.cookie115,
              pansouUrl: this.cfg.pansou_url,
            });
            cached = { status: chk.status, msg: chk.msg, checkedAt: nowSec() };
            linkCheckCache.set(cacheKey, cached);
          }
          linkStatus = cached.status;
          linkCheckMsg = cached.msg;
          linkCheckedAt = cached.checkedAt;
          if (cached.status === 'dead') {
            this.addLog(
              'DEBUG',
              '发现同系列验活',
              `跳过已失效链接「${cand.rawFolderName}」：${cached.msg}`
            );
            continue;
          }
        } else {
          linkStatus = 'ok';
          linkCheckMsg = '已安全保留在 115 暂存目录';
          linkCheckedAt = nowSec();
        }

        // Skip if already subscribed or already waiting in pending queue (pre-TMDB check)
        const queryPlan = buildCompanionTmdbQueries({
          cleanedTitle: cand.cleanedTitle,
          sourceSubTitle: cand.sourceSubTitle,
          sourceAliases,
          year: cand.year,
        });
        const normSource = normalizeText(cand.sourceSubTitle || '');
        const needsFranchisePrefix = queryPlan.needsFranchisePrefix;

        const findMatchingExistingSub = (normName: string, tmdbId?: number): Subscription | undefined =>
          this.subs.find((s) => {
            if (tmdbId && s.tmdb_id === tmdbId) return true;
            const normSub = normalizeText(s.official || s.title);
            if (normSub === normName) return true;
            if (
              needsFranchisePrefix &&
              normSub.includes(normSource) &&
              normSub.includes(normClean) &&
              normClean.length >= 3
            ) {
              return true;
            }
            return normalizeText(s.alias).includes(normName);
          });

        const canRouteExistingSubForSplit = (
          sub: Subscription,
          candFiles?: PendingStagedFileRef[]
        ): { allow: boolean; isWashUpgrade: boolean } => {
          if (!allowExistingSubs) return { allow: false, isWashUpgrade: false };
          if (sub.status === 'active') return { allow: true, isWashUpgrade: false };
          if (sub.status === 'done' && allowUpgradeDoneSubs) {
            if (sub.upgrade_graduated) {
              return { allow: false, isWashUpgrade: false };
            }
            const sampleTexts = [
              cand.rawFolderName,
              cand.relationReason,
              ...(candFiles || []).map((f) => `${f.parentHint || ''} ${f.name}`),
            ];
            let incomingRank = 0;
            for (const txt of sampleTexts) {
              const r = computeSimpleQualityRank(txt);
              if (r > incomingRank) incomingRank = r;
            }
            let existingRank: number | undefined;
            if (this.cfg.strm_enable && this.cfg.strm_dir) {
              const subCls = classifyMediaCategory({
                mediaType: sub.media_type,
                genres: sub.genres,
                region: sub.region,
                categoryDirs: this.cfg.category_dirs,
                categoryOverride: sub.category_override,
                title: sub.official || sub.title,
                alias: sub.alias,
                overview: sub.overview,
              });
              const showDir = `${sub.official || sub.title}${sub.year ? ` (${sub.year})` : ''}${sub.tmdb_id ? ` {tmdb-${sub.tmdb_id}}` : ''}`;
              const localRanks = listExistingLocalEpisodeRanks(
                this.cfg.strm_dir,
                [subCls.categoryFolder, subCls.subCategory, showDir],
                sub.media_type
              );
              if (sub.media_type === 'movie') {
                const mr = localRanks.get('__MOVIE__');
                if (mr !== undefined) existingRank = mr;
              } else if (localRanks.size > 0) {
                existingRank = Math.min(...Array.from(localRanks.values()));
              }
            }
            if (existingRank === undefined) {
              const lib = this.library.find(
                (l) => l.tmdb_id === sub.tmdb_id && l.media_type === sub.media_type
              );
              if (lib?.quality) {
                const lr = computeSimpleQualityRank(lib.quality);
                if (lr > 0) existingRank = lr;
              }
            }
            if (existingRank !== undefined && existingRank >= incomingRank) {
              return { allow: false, isWashUpgrade: false };
            }
            return { allow: true, isWashUpgrade: true };
          }
          return { allow: false, isWashUpgrade: false };
        };

        let matchedExistingSub = findMatchingExistingSub(normClean);
        let matchedRouteCheck = matchedExistingSub
          ? canRouteExistingSubForSplit(matchedExistingSub, cand.stagingFiles)
          : { allow: true, isWashUpgrade: false };
        if (matchedExistingSub && !matchedRouteCheck.allow) continue;

        const existingPendingPre = this.pending.find(
          (p) =>
            p.state === 'wait' &&
            ((matchedExistingSub && p.sub_id === matchedExistingSub.id && p.url === cand.shareUrl) ||
              normalizeText(p.title) === normClean ||
              (p.sub_id === null && p.note.includes(cand.rawFolderName)))
        );
        if (existingPendingPre) {
          mergeStagedFilesIntoPending(existingPendingPre, cand.stagingFiles);
          continue;
        }

        let resolvedTitle = matchedExistingSub ? matchedExistingSub.official || matchedExistingSub.title : cand.cleanedTitle;
        let resolvedYear = matchedExistingSub?.year || cand.year || '';
        let resolvedPoster = matchedExistingSub?.poster || '';
        let resolvedTmdbId: number | undefined = matchedExistingSub?.tmdb_id || undefined;
        let resolvedMediaType = matchedExistingSub?.media_type || cand.mediaTypeGuess;
        let tmdbMatched = Boolean(matchedExistingSub && matchedExistingSub.tmdb_id > 0);
        let s00PendingNote = '';

        // Round 5: First check whether this companion folder high-confidence matches an existing TV
        // subscription's Season 00; otherwise fall through to normal TMDB movie search & pending flow.
        if (!matchedExistingSub && specialMergeToTvS00 && specialTvCandidates.length > 0) {
          const firstVideoName = cand.stagingFiles?.find((f) => !f.isSubtitle)?.name;
          const lockedSourceCand = sourceSub
            ? specialTvCandidates.find((c) => c.id === sourceSub.id)
            : undefined;
          let s00Res = resolveTheatricalSpecialToTvSub({
            note: cand.rawFolderName || cand.cleanedTitle,
            fileNameOnly: firstVideoName,
            parentHint: cand.rawFolderName || cand.sourceSubTitle || undefined,
            subs: specialTvCandidates,
            customReplaceRules: customRules,
          });
          if (
            s00Res.confidence !== 'high' &&
            !s00Res.matchedSub &&
            !(s00Res.candidateSubs && s00Res.candidateSubs.length > 0) &&
            lockedSourceCand
          ) {
            s00Res = resolveTheatricalSpecialToTvSub({
              note: cand.rawFolderName || cand.cleanedTitle,
              fileNameOnly: firstVideoName,
              parentHint: cand.rawFolderName || cand.sourceSubTitle || undefined,
              subs: [lockedSourceCand],
              lockedSub: lockedSourceCand,
              trustLockedSubFranchise: true,
              customReplaceRules: customRules,
            });
          }

          if (s00Res.confidence === 'high' && s00Res.matchedSub && s00Res.episodeStr) {
            const mainTvSub = this.subs.find((s) => s.id === s00Res.matchedSub!.id);
            if (mainTvSub) {
              // If already in 115 staging with valid cookie, directly archive into main TV Season 00 now
              if (cand.fromStaging && cand.stagingFiles && cand.stagingFiles.length > 0 && this.secrets.cookie115.trim()) {
                const transientPending: PendingItem = {
                  id: 0,
                  sub_id: mainTvSub.id,
                  tmdb_id: mainTvSub.tmdb_id,
                  media_type: 'tv',
                  title: mainTvSub.official || mainTvSub.title,
                  year: mainTvSub.year,
                  poster: mainTvSub.poster,
                  cloud: cand.cloud,
                  source: 'pansou',
                  url: cand.shareUrl,
                  pw: cand.sharePw,
                  note: `【同系列发现】${cand.rawFolderName}`,
                  score: s00Res.score,
                  reason: s00Res.reason,
                  ai_verdict: '',
                  state: 'wait',
                  from_staging: true,
                  source_sub_title: cand.sourceSubTitle,
                  staging_rx_cid: cand.stagingRxCid,
                  staging_folder_cids: cand.stagingFolderCids,
                  staging_files: cand.stagingFiles,
                  created_at: nowSec(),
                };
                const stgArchive = await this.archivePendingStagingItem115(transientPending, mainTvSub);
                if (stgArchive.ok) {
                  this.addLog(
                    'INFO',
                    '同系列直归主剧S00',
                    `「${cand.rawFolderName}」高置信命中主剧《${mainTvSub.official || mainTvSub.title}》Season 00（S00E${s00Res.episodeStr}），已直接归档至主剧 Season 00`
                  );
                  continue;
                }
              }
              // Otherwise bind pending directly to the main TV subscription
              matchedExistingSub = mainTvSub;
              matchedRouteCheck = { allow: true, isWashUpgrade: false };
              resolvedTitle = mainTvSub.official || mainTvSub.title;
              resolvedYear = mainTvSub.year || resolvedYear;
              resolvedPoster = mainTvSub.poster || resolvedPoster;
              resolvedTmdbId = mainTvSub.tmdb_id;
              resolvedMediaType = 'tv';
              tmdbMatched = true;
              s00PendingNote = `高置信命中主剧《${resolvedTitle}》Season 00（S00E${s00Res.episodeStr}），确认后直接归入主剧 Season 00`;
            }
          }
          // Non-high confidence / not found in S00 -> fall through to normal TMDB movie search below.
        }

        if (!tmdbMatched && this.secrets.tmdb_api_key.trim()) {
          const searchKind = cand.mediaTypeGuess === 'movie' ? 'movie' : 'multi';
          const seenTmdb = new Set<string>();
          let bestHit: RankingItem | null = null;
          let bestSim = 0;

          for (const qObj of queryPlan.queries) {
            let sr = await searchTmdb({
              base: this.cfg.tmdb_base,
              apiKey: this.secrets.tmdb_api_key,
              kw: qObj.kw,
              kind: searchKind,
              year: qObj.year,
            });
            if ((!sr.ok || sr.items.length === 0) && qObj.year) {
              sr = await searchTmdb({
                base: this.cfg.tmdb_base,
                apiKey: this.secrets.tmdb_api_key,
                kw: qObj.kw,
                kind: searchKind,
              });
            }
            if ((!sr.ok || sr.items.length === 0) && searchKind !== 'multi') {
              sr = await searchTmdb({
                base: this.cfg.tmdb_base,
                apiKey: this.secrets.tmdb_api_key,
                kw: qObj.kw,
                kind: 'multi',
              });
            }
            if (sr.ok && sr.items.length > 0) {
              for (const item of sr.items.slice(0, 8)) {
                const dedupKey = `${item.media_type}:${item.tmdb_id}`;
                if (!seenTmdb.has(dedupKey)) {
                  seenTmdb.add(dedupKey);
                  const sim = scoreCompanionTmdbCandidate({
                    cleanedTitle: cand.cleanedTitle,
                    year: cand.year,
                    sourceSubTitle: cand.sourceSubTitle,
                    plan: queryPlan,
                    candidate: item,
                    customRules,
                  });
                  if (sim > bestSim) {
                    bestSim = sim;
                    bestHit = item;
                  }
                }
              }
            }
            // Stop querying early once we have a high-confidence match
            if (bestHit && bestSim >= 0.85) {
              break;
            }
          }

          if (bestHit && bestSim >= 0.58) {
            resolvedTitle = bestHit.title;
            resolvedYear = bestHit.year || resolvedYear;
            resolvedPoster = bestHit.poster;
            resolvedTmdbId = bestHit.tmdb_id;
            resolvedMediaType = bestHit.media_type;
            tmdbMatched = true;
          }
        }

        // Guard 3: Never push unmatched multi-file movie folders (e.g. "ONE PIECE 剧场版-内嵌字幕" with 14 files)
        // into Pending — without a real TMDB movie match, subscribing them creates bogus 700000+ entries.
        if (!tmdbMatched && resolvedMediaType === 'movie' && cand.fileCount >= 3) {
          this.addLog(
            'WARN',
            '发现同系列拦截',
            `跳过未命中 TMDB 的多文件电影目录「${cand.rawFolderName}」（${cand.fileCount} 个视频，疑似合集容器），防止创建无效订阅`
          );
          continue;
        }

        // Post-TMDB dedup check: merge staging_files when two variants (e.g. 黄金岛大冒险 & 黄金岛冒险) resolve to the same TMDB movie
        const normResolved = normalizeText(resolvedTitle);
        if (!matchedExistingSub) {
          matchedExistingSub = findMatchingExistingSub(normResolved, resolvedTmdbId);
          if (matchedExistingSub) {
            matchedRouteCheck = canRouteExistingSubForSplit(matchedExistingSub, cand.stagingFiles);
            if (!matchedRouteCheck.allow) continue;
            resolvedTitle = matchedExistingSub.official || matchedExistingSub.title;
            resolvedYear = matchedExistingSub.year || resolvedYear;
            resolvedPoster = matchedExistingSub.poster || resolvedPoster;
            resolvedTmdbId = matchedExistingSub.tmdb_id || resolvedTmdbId;
            resolvedMediaType = matchedExistingSub.media_type;
            tmdbMatched = Boolean(resolvedTmdbId);
          }
        }
        const existingPendingPost = this.pending.find(
          (p) =>
            p.state === 'wait' &&
            ((matchedExistingSub && p.sub_id === matchedExistingSub.id && p.url === cand.shareUrl) ||
              (resolvedTmdbId && p.tmdb_id === resolvedTmdbId && p.url === cand.shareUrl) ||
              normalizeText(p.title) === normResolved)
        );
        if (existingPendingPost) {
          mergeStagedFilesIntoPending(existingPendingPost, cand.stagingFiles);
          continue;
        }

        // Guard 4: an archived standalone movie need not have a subscription. Skip only on
        // exact TMDB/media-type, normalized title/manifest directory, or source-URL equality.
        const normArchivedResolved = normalizeText(resolvedTitle);
        const alreadyArchived =
          !matchedExistingSub &&
          (Boolean(
            resolvedTmdbId &&
              this.library.some(
                (item) => item.tmdb_id === resolvedTmdbId && item.media_type === resolvedMediaType
              )
          ) ||
            Boolean(
              normArchivedResolved &&
                (archivedLibraryTitleNorms.has(normArchivedResolved) ||
                  archivedManifestTitleNorms.has(normArchivedResolved))
            ) ||
            Boolean(cand.shareUrl && ingestedSourceUrls.has(cand.shareUrl)));
        if (alreadyArchived) {
          if (!archivedDiscoveryLoggedTitles.has(normArchivedResolved)) {
            archivedDiscoveryLoggedTitles.add(normArchivedResolved);
            this.addLog('INFO', '同系列发现', `《${resolvedTitle}》已在库，跳过重复发现`);
          }
          continue;
        }

        const isBoundExisting = Boolean(matchedExistingSub);
        const isWashUpgrade = isBoundExisting && matchedRouteCheck.isWashUpgrade;
        const item: PendingItem = {
          id: ++this.nextPendingId,
          sub_id: matchedExistingSub ? matchedExistingSub.id : null,
          tmdb_id: resolvedTmdbId,
          media_type: resolvedMediaType,
          title: resolvedTitle,
          year: resolvedYear,
          poster: resolvedPoster,
          cloud: cand.cloud,
          source: 'pansou',
          url: cand.shareUrl,
          pw: cand.sharePw,
          note: `【同系列发现】${cand.rawFolderName}（共 ${cand.fileCount} 个视频，来自《${cand.sourceSubTitle}》分享包）`,
          score: tmdbMatched ? 0.88 : 0.72,
          reason: s00PendingNote
            ? s00PendingNote
            : isWashUpgrade
              ? `${cand.relationReason} · 命中已完成订阅（洗版升级候选）`
              : isBoundExisting
                ? `${cand.relationReason} · 命中已有追更订阅`
                : cand.relationReason,
          ai_verdict: s00PendingNote
            ? s00PendingNote
            : isWashUpgrade
              ? '已绑定已完成订阅，确认后将按洗版策略比对画质并升级入库'
              : isBoundExisting
                ? '已绑定现有订阅并记录包内文件清单，确认后直接归档入库'
                : cand.fromStaging
                  ? tmdbMatched
                    ? '已保留在 115 暂存目录，确认后可一键新增订阅并直接归档入库'
                    : '已保留在 115 暂存目录（TMDB 未高置信匹配，请人工核对原目录名后决定）'
                  : cand.stagingFiles && cand.stagingFiles.length > 0
                    ? tmdbMatched
                      ? '已记录阿里分享文件清单（含 SHA1），确认后免扫目录直接秒传入库'
                      : '已记录阿里分享文件清单（TMDB 未高置信匹配，请人工核对原目录名后决定）'
                    : tmdbMatched
                      ? '来自同分享包且链接验活通过，确认后可新增订阅并归档入库'
                      : '链接验活通过，但 TMDB 未高置信匹配，请核对原目录名后再决定',
          state: 'wait',
          from_staging: cand.fromStaging,
          source_sub_title: cand.sourceSubTitle,
          staging_rx_cid: cand.stagingRxCid,
          staging_folder_cids: cand.stagingFolderCids,
          staging_files: cand.stagingFiles,
          link_status: linkStatus,
          link_check_msg: linkCheckMsg,
          link_checked_at: linkCheckedAt,
          created_at: nowSec(),
        };
        this.pending.unshift(item);
        trimPendingItems(this.pending);
        added += 1;

        this.addLog(
          'INFO',
          isWashUpgrade ? '合集拆分洗版' : '发现同系列剧',
          isWashUpgrade
            ? `从《${cand.sourceSubTitle}》资源包拆分出已完成订阅《${resolvedTitle}${resolvedYear ? ` (${resolvedYear})` : ''}》的洗版候选，已加入待确认队列`
            : isBoundExisting
              ? `从《${cand.sourceSubTitle}》资源包拆分出已有订阅《${resolvedTitle}${resolvedYear ? ` (${resolvedYear})` : ''}》，已加入待确认队列`
              : `在《${cand.sourceSubTitle}》资源包中发现未订阅的同系列/剧场版「${cand.rawFolderName}」→ 识别为《${resolvedTitle}${resolvedYear ? ` (${resolvedYear})` : ''}》，已加入待确认队列`
        );

        if (this.cfg.wecom_corpid && this.secrets.wecom_secret) {
          await this.sendWecomNotice({
            kind: 'companion',
            badge: '发现同系列',
            title: `${resolvedTitle}${resolvedYear ? ` (${resolvedYear})` : ''}`,
            subtitle: `是否添加到订阅并自动归档？（来自《${cand.sourceSubTitle}》资源包）`,
            posterUrl: resolvedPoster,
            jumpUrl:
              this.cfg.public_url ||
              (resolvedTmdbId ? `https://www.themoviedb.org/${resolvedMediaType}/${resolvedTmdbId}` : ''),
            btnText: '去确认',
            fields: [
              { label: '原目录名', value: cand.rawFolderName, icon: '📁', highlight: true },
              { label: '视频数量', value: `${cand.fileCount} 个视频`, icon: '🎬' },
              {
                label: '当前状态',
                value: cand.fromStaging
                  ? '已安全保留在 115 暂存区，前往「待确认」可一键订阅归档'
                  : '已加入「待确认」队列，可一键决定是否订阅',
                icon: '⏳',
              },
            ],
            overview: cand.relationReason,
            footer: `${new Date().toLocaleString('zh-CN', { hour12: false })} · CloudSub`,
          });
        }
      }

      if (added > 0) this.persist();
      return added;
    }

    async pollSubscriptionReal(subId: number): Promise<{ ok: boolean; msg: string }> {
      const sub = this.subs.find((s) => s.id === subId);
      if (!sub) return { ok: false, msg: '订阅不存在' };
      const displayTitle = (sub.official || sub.title || '').trim();
      sub.last_poll_at = nowSec();

      const hasPansou = Boolean(this.cfg.pansou_url.trim());
      const hasMikan = Boolean(this.cfg.mikan_enable && (this.cfg.mikan_base_url || MIKAN_DEFAULT_BASE_URL).trim());

      if (!hasPansou && !hasMikan) {
        const msg = `已记录《${displayTitle}》轮询时间（未配置 PanSou 地址且未开启 Mikan，请在「系统设置」配置搜源地址以启用实时搜源）`;
        this.addLog('INFO', '单条轮询', msg);
        this.persist();
        return { ok: true, msg };
      }

      // Enrich metadata & official TMDB alternative_titles BEFORE search so alternate uploader names (e.g. 航海王 <-> 海贼王) are queried on the very first poll
      await this.enrichSubscriptionMetadata(sub);
      if (!this.subs.some((s) => s.id === sub.id)) {
        const msg = `《${displayTitle}》已完结齐集并按策略自动移出订阅列表`;
        this.persist();
        return { ok: true, msg };
      }

      const preCls = classifyMediaCategory({
        mediaType: sub.media_type,
        genres: sub.genres,
        region: sub.region,
        categoryOverride: sub.category_override,
        title: displayTitle,
        alias: sub.alias,
        overview: sub.overview,
      });
      const willUseMikan = hasMikan && preCls.category === '动漫';

      if (!hasPansou && !willUseMikan) {
        const msg = `已记录《${displayTitle}》轮询时间（未配置 PanSou 地址；Mikan 仅用于动漫订阅）`;
        this.addLog('INFO', '单条轮询', msg);
        this.persist();
        return { ok: true, msg };
      }

      let multiPs: Awaited<ReturnType<CloudSubStore['searchPanSouMultiKeywords']>> = {
        ok: true,
        items: [],
        keywords: [],
        hitKeywords: [],
        tmdbAltTitles: [],
      };
      let pansouFailedErr = '';
      if (hasPansou) {
        multiPs = await this.searchPanSouMultiKeywords({
          primaryTitle: displayTitle,
          alias: sub.alias,
          tmdbId: sub.tmdb_id,
          mediaType: sub.media_type,
          region: sub.region,
          checkLinks: true,
          maxKeywords: 3,
          includeMagnet: true,
          magnetLimit: 50,
        });
        if (!multiPs.ok) {
          pansouFailedErr = multiPs.error || 'PanSou 搜索失败';
          this.addLog('WARN', 'PanSou搜源', `《${displayTitle}》PanSou 搜索失败：${pansouFailedErr}`);
          if (!willUseMikan) {
            const msg = `《${displayTitle}》PanSou 搜索失败：${pansouFailedErr}`;
            this.persist();
            return { ok: false, msg };
          }
          multiPs = { ok: true, items: [], keywords: [], hitKeywords: [], tmdbAltTitles: [] };
        }
      }

      const customRules = parseWordsReplaceText(this.wordsReplaceText).rows;
      const deadMagnetHashes = this.getDeadMagnetHashSet();
      const reseekUrlsForSub = new Set(
        this.found
          .filter((f) => f.sub_id === sub.id && f.reseek === true)
          .map((f) => f.url)
      );
      const reseekMagnetHashesForSub = new Set<string>();
      for (const u of reseekUrlsForSub) {
        if (isValidMagnetUrl(u)) {
          const h = extractMagnetInfoHash(u);
          if (h && !deadMagnetHashes.has(h)) reseekMagnetHashesForSub.add(h);
        }
      }
      const seenUrls = new Set([
        ...this.found
          .filter((f) => !(f.sub_id === sub.id && f.reseek === true))
          .map((f) => f.url),
        ...this.pending
          .filter(
            (p) =>
              p.sub_id === sub.id &&
              (p.state === 'ignored' || (p.state === 'done' && !reseekUrlsForSub.has(p.url)))
          )
          .map((p) => p.url),
      ]);
      const seenMagnetHashes = new Set<string>(deadMagnetHashes);
      for (const u of seenUrls) {
        if (isValidMagnetUrl(u)) {
          const h = extractMagnetInfoHash(u);
          if (h) seenMagnetHashes.add(h);
        }
      }
      for (const task of this.offlineTasks) {
        if (task.info_hash) {
          const h = task.info_hash.toLowerCase();
          const isInFlight = task.status === 'submitted' || task.status === 'downloading';
          const isUnlockedForReseek =
            task.sub_id === sub.id &&
            !isInFlight &&
            reseekMagnetHashesForSub.has(h) &&
            !deadMagnetHashes.has(h);
          if (!isUnlockedForReseek) {
            seenMagnetHashes.add(h);
          }
        }
      }

      const isSeenCandidate = (url: string): boolean => {
        if (seenUrls.has(url)) return true;
        if (isValidMagnetUrl(url)) {
          const h = extractMagnetInfoHash(url);
          if (h && seenMagnetHashes.has(h)) return true;
        }
        return false;
      };
      const markCandidateSeen = (url: string): void => {
        seenUrls.add(url);
        if (isValidMagnetUrl(url)) {
          const h = extractMagnetInfoHash(url);
          if (h) seenMagnetHashes.add(h);
        }
      };

      // Merge primary + Chinese/alias PanSou results (already deduplicated by URL / magnet BTIH)
      const mergedItems: PanSouItem[] = [...multiPs.items];
      const existingUrlSet = new Set(mergedItems.map((m) => m.url));
      const existingMagnetHashIndex = new Map<string, number>();
      mergedItems.forEach((m, idx) => {
        if (isValidMagnetUrl(m.url)) {
          const h = extractMagnetInfoHash(m.url);
          if (h) existingMagnetHashIndex.set(h, idx);
        }
      });
      const appendPansouItems = (items: PanSouItem[]): void => {
        for (const item of items) {
          const h = isValidMagnetUrl(item.url) ? extractMagnetInfoHash(item.url) : '';
          if (existingUrlSet.has(item.url) || (h && existingMagnetHashIndex.has(h))) continue;
          existingUrlSet.add(item.url);
          const nextIdx = mergedItems.length;
          mergedItems.push(item);
          if (h) existingMagnetHashIndex.set(h, nextIdx);
        }
      };
      const queriedKeywords: string[] = [...multiPs.keywords];
      const effectiveAlias = mergeAliasStrings(
        sub.alias,
        extractSafeTmdbAliases({
          primaryTitle: displayTitle,
          tmdbAltTitles: multiPs.tmdbAltTitles,
          existingAlias: sub.alias,
          maxAutoAliases: 6,
        }),
        10
      );

      // Secondary English/Latin alias fallback ONLY if primary + Chinese alias queries returned very few usable unseen items
      const usableUnseenCount = mergedItems.filter(
        (c) => c.valid !== 'dead' && !isSeenCandidate(c.url)
      ).length;
      if (hasPansou && !pansouFailedErr && usableUnseenCount < 3 && sub.region !== '华语') {
        const queriedNorms = new Set(queriedKeywords.map((k) => normalizeText(k)));
        const englishFallback = splitAliasList(effectiveAlias).find(
          (a) =>
            !/[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]/.test(a) &&
            (a.match(/[A-Za-z]/g) || []).length >= 5 &&
            !queriedNorms.has(normalizeText(a))
        );
        if (englishFallback) {
          const engPs = await searchPanSouReal({
            pansouUrl: this.cfg.pansou_url,
            kw: englishFallback,
            checkLinks: true,
            includeMagnet: true,
            magnetLimit: 30,
          });
          queriedKeywords.push(englishFallback);
          if (engPs.ok && engPs.items.length > 0) {
            appendPansouItems(engPs.items);
          }
        }
      }

      const subCls = classifyMediaCategory({
        mediaType: sub.media_type,
        genres: sub.genres,
        region: sub.region,
        categoryOverride: sub.category_override,
        title: displayTitle,
        alias: effectiveAlias,
        overview: sub.overview,
      });

      const crossConflict = await detectTmdbCrossFormatConflictReal({
        base: this.cfg.tmdb_base,
        apiKey: this.secrets.tmdb_api_key,
        title: displayTitle,
        tmdbId: sub.tmdb_id,
        mediaType: sub.media_type,
        subCategory: subCls.category,
        subYear: sub.year,
      });
      if (crossConflict.hasConflict) {
        this.addLog(
          'INFO',
          '跨类型冲突防护',
          `[#${sub.id} ${displayTitle}] 检测到 TMDB 同名${crossConflict.conflictCategory || '异类'}条目「${crossConflict.conflictTitle || displayTitle}${crossConflict.conflictYear ? ` (${crossConflict.conflictYear})` : ''}」(TMDB:${crossConflict.conflictTmdbId})，已自动启用跨类型严格防混入闸口`
        );
      }

      // For anime subscriptions, also query "<title> 动漫" when there is a same-name live-action drama conflict or sparse candidates
      const preferredCjkKw =
        queriedKeywords.find((k) => k !== displayTitle && /[\u4e00-\u9fff]/.test(k)) || displayTitle;
      if (
        hasPansou &&
        !pansouFailedErr &&
        subCls.category === '动漫' &&
        !/动漫|动画|国漫|番剧/.test(preferredCjkKw) &&
        (crossConflict.hasConflict || mergedItems.length < 15)
      ) {
        const animeSuffixKw = crossConflict.hasConflict ? `${displayTitle} 动漫` : `${preferredCjkKw} 动漫`;
        const animePs = await searchPanSouReal({
          pansouUrl: this.cfg.pansou_url,
          kw: animeSuffixKw,
          checkLinks: true,
          includeMagnet: true,
          magnetLimit: 30,
        });
        if (animePs.ok && animePs.items.length > 0) {
          appendPansouItems(animePs.items);
        }
      } else if (
        hasPansou &&
        !pansouFailedErr &&
        subCls.category === '剧集' &&
        crossConflict.hasConflict &&
        !/电视剧|真人/.test(displayTitle)
      ) {
        const dramaPs = await searchPanSouReal({
          pansouUrl: this.cfg.pansou_url,
          kw: `${displayTitle} 电视剧`,
          checkLinks: true,
          includeMagnet: true,
          magnetLimit: 30,
        });
        if (dramaPs.ok && dramaPs.items.length > 0) {
          appendPansouItems(dramaPs.items);
        }
      }

      const boundMikanBangumiId = parseMikanBangumiIdInput(sub.mikan_bangumi_id || '');
      const selectedSubgroupIds = String(sub.mikan_subgroup_ids || '')
        .split(/[,，\s]+/)
        .map((s) => s.trim())
        .filter((s) => /^\d{1,8}$/.test(s))
        .slice(0, 5);
      const selectedSubgroupNames = splitAliasList(sub.mikan_subgroup_names || '');
      const mikanSubgroupMode = sub.mikan_subgroup_mode === 'only' ? 'only' : 'prefer';
      const globalPreferredSubgroups = splitAliasList(this.cfg.mikan_preferred_subgroups || '');

      // Mikan (蜜柑计划) anime source merge: runs alongside PanSou for anime subscriptions (category === '动漫')
      let mikanFoundCount = 0;
      if (hasMikan && subCls.category === '动漫') {
        const mikanBase = (this.cfg.mikan_base_url || MIKAN_DEFAULT_BASE_URL).trim();
        const mikanLimit = Math.max(
          10,
          Math.min(MIKAN_MAX_RESULTS_CAP, Number(this.cfg.mikan_max_results || MIKAN_DEFAULT_MAX_RESULTS))
        );

        const mergeMikanItems = (items: PanSouItem[]): void => {
          for (const item of items) {
            const hash = extractMagnetInfoHash(item.url);
            const prevIdx = hash ? existingMagnetHashIndex.get(hash) : undefined;
            if (prevIdx !== undefined) {
              // Upgrade PanSou magnet to Mikan (richer metadata & priority),
              // but preserve already-merged subgroup_id Mikan entries when merging all-group fallback RSS.
              const prev = mergedItems[prevIdx];
              if (prev?.source !== 'mikan') {
                mergedItems[prevIdx] = item;
                existingUrlSet.add(item.url);
                mikanFoundCount += 1;
              } else if (!prev.subgroup_id && item.subgroup_id) {
                mergedItems[prevIdx] = item;
              }
              continue;
            }
            if (existingUrlSet.has(item.url)) continue;
            existingUrlSet.add(item.url);
            const nextIdx = mergedItems.length;
            mergedItems.push(item);
            if (hash) existingMagnetHashIndex.set(hash, nextIdx);
            mikanFoundCount += 1;
          }
        };

        let mikanAnyOk = false;
        let mikanLastErr = '';

        const runMikanKeywordSearch = async (): Promise<void> => {
          const mikanKws: string[] = [displayTitle];
          const cjkAlias = splitAliasList(effectiveAlias).find(
            (a) =>
              normalizeText(a) !== normalizeText(displayTitle) &&
              /[\u4e00-\u9fff\u3040-\u30ff]/.test(a) &&
              a.length >= 2
          );
          for (let idx = 0; idx < 2; idx += 1) {
            const kw = idx === 0 ? mikanKws[0] : cjkAlias;
            if (!kw) break;
            // Only query alias on Mikan if primary title returned very few hits (< 5)
            if (idx === 1 && mikanFoundCount >= 5) break;
            const mkRes = await searchMikanReal({
              baseUrl: mikanBase,
              kw,
              limit: mikanLimit,
              proxyUrl: this.cfg.mikan_proxy,
            });
            if (!mkRes.ok) {
              mikanLastErr = mkRes.error || 'Mikan 搜索失败';
              continue;
            }
            mikanAnyOk = true;
            const filteredItems =
              mikanSubgroupMode === 'only' && selectedSubgroupNames.length > 0
                ? mkRes.items.filter((it) => {
                    const g = it.subgroup || extractFansubGroupFromTitle(it.note);
                    return matchPreferredSubgroup(g, it.note, selectedSubgroupNames).matched;
                  })
                : mkRes.items;
            mergeMikanItems(filteredItems);
          }
        };

        if (boundMikanBangumiId) {
          if (selectedSubgroupIds.length > 0) {
            for (let i = 0; i < selectedSubgroupIds.length; i += 1) {
              const sgId = selectedSubgroupIds[i];
              const sgName = selectedSubgroupNames[i] || undefined;
              const rssRes = await fetchMikanBangumiRssReal({
                baseUrl: mikanBase,
                bangumiId: boundMikanBangumiId,
                subgroupId: sgId,
                subgroupName: sgName,
                limit: mikanLimit,
                proxyUrl: this.cfg.mikan_proxy,
              });
              if (!rssRes.ok) {
                mikanLastErr = rssRes.error || `Mikan 字幕组 #${sgId} RSS 拉取失败`;
                continue;
              }
              mikanAnyOk = true;
              mergeMikanItems(rssRes.items);
            }
            if (mikanSubgroupMode === 'prefer') {
              const allRssRes = await fetchMikanBangumiRssReal({
                baseUrl: mikanBase,
                bangumiId: boundMikanBangumiId,
                limit: mikanLimit,
                proxyUrl: this.cfg.mikan_proxy,
              });
              if (allRssRes.ok) {
                mikanAnyOk = true;
                mergeMikanItems(allRssRes.items);
              } else if (!mikanLastErr) {
                mikanLastErr = allRssRes.error || 'Mikan 番组全组 RSS 拉取失败';
              }
            }
          } else {
            const allRssRes = await fetchMikanBangumiRssReal({
              baseUrl: mikanBase,
              bangumiId: boundMikanBangumiId,
              limit: mikanLimit,
              proxyUrl: this.cfg.mikan_proxy,
            });
            if (allRssRes.ok) {
              mikanAnyOk = true;
              const filteredItems =
                mikanSubgroupMode === 'only' && selectedSubgroupNames.length > 0
                  ? allRssRes.items.filter((it) => {
                      const g = it.subgroup || extractFansubGroupFromTitle(it.note);
                      return matchPreferredSubgroup(g, it.note, selectedSubgroupNames).matched;
                    })
                  : allRssRes.items;
              mergeMikanItems(filteredItems);
            } else {
              mikanLastErr = allRssRes.error || 'Mikan 番组 RSS 拉取失败';
            }
          }

          if (!mikanAnyOk && mikanSubgroupMode === 'prefer') {
            this.addLog(
              'WARN',
              'Mikan搜源',
              `《${displayTitle}》Mikan 番组 #${boundMikanBangumiId} RSS 不可用（${mikanLastErr || '请求失败'}），自动降级至关键词搜索`
            );
            await runMikanKeywordSearch();
          }
        } else {
          await runMikanKeywordSearch();
        }

        if (!mikanAnyOk && mikanLastErr) {
          this.addLog('WARN', 'Mikan搜源', `《${displayTitle}》Mikan 搜索失败：${mikanLastErr}`);
          if (pansouFailedErr || !hasPansou) {
            const msg = `《${displayTitle}》搜源失败：${pansouFailedErr ? `PanSou(${pansouFailedErr}) / ` : ''}Mikan(${mikanLastErr})`;
            this.persist();
            return { ok: false, msg };
          }
        }
      }

      // Match existing Emby library entry for episode dedup & quality upgrade (洗版) checks
      // Never cross-match two different works sharing the same title (e.g. anime vs live-action TV drama)
      // Reconcile local STRM disk counts BEFORE candidate dedup so recently archived episodes
      // are immediately reflected even before Emby finishes scanning (prevents double-transfer races).
      this.reconcileSubscriptionCountsFromLocalDisk(sub);

      // Build exact existing episode key set (SxxExx) from local STRM or standalone cloud library
      const existingEpisodeKeys = new Set<string>();
      const localCounts = this.getRealLocalArchivedCounts(sub);
      if (localCounts?.regularKeys?.length) {
        for (const k of localCounts.regularKeys) {
          if (/^S\d{2}E\d{2,}$/i.test(k)) {
            existingEpisodeKeys.add(k.toUpperCase());
          }
        }
      }
      if (localCounts?.specialKeys?.length) {
        for (const k of localCounts.specialKeys) {
          if (/^S00E\d{2,}$/i.test(k)) {
            existingEpisodeKeys.add(k.toUpperCase());
          }
        }
      }
      const subSpecialsCatalog =
        sub.media_type === 'tv' && this.cfg.special_merge_to_tv_s00 !== false
          ? await this.getSpecialsCatalogForTvSub(sub, { allowFetch: true })
          : undefined;
      if (existingEpisodeKeys.size === 0 && sub.media_type === 'tv') {
        const cloudTitles = this.getStandaloneCloudTitles();
        const cloudMatch =
          cloudTitles.find((t) => t.mediaType === 'tv' && sub.tmdb_id && t.tmdbId === sub.tmdb_id) ||
          cloudTitles.find(
            (t) =>
              t.mediaType === 'tv' &&
              t.title.trim().toLowerCase() === displayTitle.toLowerCase()
          );
        if (cloudMatch?.episodes?.length) {
          for (const ep of cloudMatch.episodes) {
            if (ep.seasonNumber >= 1 && ep.episodeNumber >= 1) {
              existingEpisodeKeys.add(
                `S${String(ep.seasonNumber).padStart(2, '0')}E${String(ep.episodeNumber).padStart(2, '0')}`
              );
            }
          }
        }
      }

      // Build exact in-flight episode key set (SxxExx) from active 115 offline tasks for this subscription
      const inFlightEpisodeKeys = new Set<string>();
      if (sub.media_type === 'tv') {
        for (const task of this.offlineTasks) {
          if (
            task.sub_id !== sub.id ||
            (task.status !== 'submitted' && task.status !== 'downloading' && task.status !== 'completed')
          ) {
            continue;
          }
          const primaryCov = task.p115_name
            ? parseCandidateEpisodeRange(task.p115_name, 'tv')
            : { kind: 'unknown' as const };
          const cov =
            primaryCov.kind === 'single' && primaryCov.episodeNum !== undefined
              ? primaryCov
              : parseCandidateEpisodeRange(task.note, 'tv');
          if (cov.kind === 'single' && cov.episodeNum !== undefined) {
            inFlightEpisodeKeys.add(
              `S${String(cov.season || 1).padStart(2, '0')}E${String(cov.episodeNum).padStart(2, '0')}`
            );
          }
        }
      }

      const existingLib =
        this.library.find((l) => l.tmdb_id && sub.tmdb_id && l.tmdb_id === sub.tmdb_id) ||
        this.library.find(
          (l) =>
            (!l.tmdb_id || !sub.tmdb_id) &&
            l.media_type === sub.media_type &&
            l.category === subCls.category &&
            l.title.trim().toLowerCase() === displayTitle.toLowerCase()
        );
      const effectiveHaveEps = existingLib
        ? Math.max(sub.have_eps, existingLib.have_eps, existingEpisodeKeys.size)
        : Math.max(sub.have_eps, existingEpisodeKeys.size);
      const effectiveMissingEps =
        sub.total_eps > 0 ? Math.max(0, sub.total_eps - effectiveHaveEps) : sub.missing_eps;
      const { ceiling: effectiveCeiling } = this.getEffectiveQualityCeilingForSub(sub);
      const rejectRemuxGuard = Boolean(this.cfg.upgrade_reject_above_ceiling_remux);

      const computeSubgroupPriorityBoost = (cand: PanSouItem): number => {
        if (cand.subgroup_id && selectedSubgroupIds.length > 0) {
          const idx = selectedSubgroupIds.indexOf(cand.subgroup_id);
          if (idx >= 0) {
            return Math.max(16, 28 - idx * 2);
          }
        }
        const candGroup = cand.subgroup || extractFansubGroupFromTitle(cand.note);
        if (selectedSubgroupNames.length > 0) {
          const subHit = matchPreferredSubgroup(candGroup, cand.note, selectedSubgroupNames);
          if (subHit.matched) {
            return Math.max(16, 28 - subHit.rank * 2);
          }
        }
        if (globalPreferredSubgroups.length > 0) {
          const globalHit = matchPreferredSubgroup(candGroup, cand.note, globalPreferredSubgroups);
          if (globalHit.matched) {
            return Math.max(8, 18 - globalHit.rank * 2);
          }
        }
        return 0;
      };

      interface RankedCandidate {
        cand: PanSouItem;
        evalRes: ReturnType<typeof evaluateMatchAndNaming>;
        priorityScore: number;
        isUpgrade: boolean;
      }

      const autoCandidates: RankedCandidate[] = [];
      const pendingCandidates: RankedCandidate[] = [];
      let skippedByLib = 0;
      let skippedNonVideoCount = 0;
      let skippedByRuleCount = 0;
      let lastRuleSkipNote = '';
      let lastRuleSkipReason = '';
      let lastMissNote = '';
      const ruleSkipSamples: SuspectCandidateSample[] = [];
      const missSamples: SuspectCandidateSample[] = [];

      for (const cand of mergedItems) {
        if (cand.valid === 'dead' || isSeenCandidate(cand.url)) continue;
        // Resource-type guard: skip music/OST/OP&ED/FLAC-only, comics/AVIF/CBZ, books, drama CDs,
        // artbooks & subtitle/font packs BEFORE matcher/115/pending so they never waste 115 quota or pending slots.
        const nonVideoCheck = detectNonVideoResource(cand.note, {
          subTitle: displayTitle,
          tags: cand.tags,
        });
        if (nonVideoCheck.isNonVideo) {
          skippedNonVideoCount += 1;
          markCandidateSeen(cand.url);
          continue;
        }
        // B2 Hard protection switch: reject REMUX/BDMV for TV/Anime when above effective ceiling
        if (
          rejectRemuxGuard &&
          shouldRejectRemuxAboveCeiling({
            profile: parseQualityProfile(cand.note),
            ceiling: effectiveCeiling,
            category: subCls.category,
            rejectAboveCeilingRemux: true,
          })
        ) {
          skippedByLib += 1;
          markCandidateSeen(cand.url);
          this.found.unshift({
            id: ++this.nextFoundId,
            sub_id: sub.id,
            sub_title: displayTitle,
            cloud: cand.cloud,
            source: cand.source || (isValidMagnetUrl(cand.url) ? 'mikan' : 'pansou'),
            url: cand.url,
            pw: cand.pw,
            note: cand.note,
            score: cand.score || 0,
            matched: false,
            transferred: false,
            msg: `已开启剧集/动漫拒收超大原盘保护（候选含 REMUX/BDMV，高于封顶 ${formatQualityCeilingLabel(effectiveCeiling)}）`,
            created_at: nowSec(),
            updated_at: nowSec(),
          });
          if (this.found.length > 300) this.found.length = 300;
          continue;
        }
        const evalRes = evaluateMatchAndNaming({
          subTitle: displayTitle,
          alias: effectiveAlias,
          subYear: sub.year,
          yearStrict: sub.year_strict,
          tmdbId: sub.tmdb_id,
          mediaType: sub.media_type,
          genres: sub.genres,
          region: sub.region,
          categoryOverride: sub.category_override,
          overview: sub.overview,
          includeWords: sub.include_words,
          excludeWords: [sub.exclude_words, this.cfg.exclude_words].filter(Boolean).join(','),
          noiseWords: this.cfg.noise_words,
          minScore: this.cfg.min_score,
          note: cand.note,
          seasonMap: sub.season_map,
          totalEps: sub.total_eps,
          airedEps: sub.aired_eps,
          tmdbStatus: sub.tmdb_status,
          hasEpisodeGroup: Boolean((sub.tmdb_episode_group_id || '').trim()),
          customReplaceRules: customRules,
          libraryRootPath: this.cfg.library_root_path,
          categoryDirs: this.cfg.category_dirs,
          hasCrossFormatCounterpart: crossConflict.hasConflict,
          counterpartYear: crossConflict.conflictYear,
          specialsCatalog: subSpecialsCatalog,
        });

        const subgroupPriorityBoost = computeSubgroupPriorityBoost(cand);
        const decision = evaluateCandidatePriorityAndDedup({
          cloud: cand.cloud,
          source: cand.source,
          linkType: cand.link_type || (isValidMagnetUrl(cand.url) ? 'magnet' : 'share'),
          valid: cand.valid,
          note: cand.note,
          mediaType: sub.media_type,
          evalRes,
          libCheck: Boolean(this.cfg.lib_check),
          haveEps: effectiveHaveEps,
          missingEps: effectiveMissingEps,
          existingQualityText: existingLib?.quality,
          existingEpisodeKeys: existingEpisodeKeys.size > 0 ? existingEpisodeKeys : undefined,
          inFlightEpisodeKeys: inFlightEpisodeKeys.size > 0 ? inFlightEpisodeKeys : undefined,
          subgroupPriorityBoost,
        });

        if (evalRes.verdict === 'auto_transfer') {
          if (!decision.allow) {
            skippedByLib += 1;
            markCandidateSeen(cand.url);
            this.found.unshift({
              id: ++this.nextFoundId,
              sub_id: sub.id,
              sub_title: displayTitle,
              cloud: cand.cloud,
              source: cand.source || (isValidMagnetUrl(cand.url) ? 'mikan' : 'pansou'),
              url: cand.url,
              pw: cand.pw,
              note: cand.note,
              score: evalRes.score,
              matched: false,
              transferred: false,
              msg: decision.skipReason || 'Emby 库已存在，跳过重复转存',
              created_at: nowSec(),
              updated_at: nowSec(),
            });
            if (this.found.length > 300) this.found.length = 300;
            continue;
          }
          autoCandidates.push({
            cand,
            evalRes,
            priorityScore: decision.priorityScore,
            isUpgrade: decision.isUpgrade,
          });
        } else if (evalRes.verdict === 'pending_review') {
          if (!decision.allow) {
            skippedByLib += 1;
            continue;
          }
          pendingCandidates.push({
            cand,
            evalRes,
            priorityScore: decision.priorityScore,
            isUpgrade: decision.isUpgrade,
          });
        } else if (evalRes.verdict === 'rejected') {
          const failedGate = evalRes.gates.find((g) => !g.passed);
          const failDetail = failedGate ? `${failedGate.name}：${failedGate.detail}` : '';
          const sample: SuspectCandidateSample = {
            cloud: cand.cloud,
            source: cand.source || (isValidMagnetUrl(cand.url) ? 'mikan' : 'pansou'),
            url: cand.url,
            pw: cand.pw,
            note: cand.note,
            datetime: cand.datetime,
            valid: cand.valid,
            score: evalRes.score,
            failed_gate: failedGate?.name || '规则未命中',
            failed_detail: failedGate?.detail || failDetail,
            gates: evalRes.gates,
          };
          if (/必含词|排除词|噪声|年份|跨类型|冲突|总集数|单季上限|短剧|真人|动漫|电影|剧集/.test(failDetail)) {
            skippedByRuleCount += 1;
            lastRuleSkipNote = cand.note;
            lastRuleSkipReason = failDetail;
            if (ruleSkipSamples.length < 8 && !ruleSkipSamples.some((x) => x.url === sample.url)) {
              ruleSkipSamples.push(sample);
            }
          } else {
            if (!lastMissNote) lastMissNote = cand.note;
            if (missSamples.length < 8 && !missSamples.some((x) => x.url === sample.url)) {
              missSamples.push(sample);
            }
          }
        }
      }

      // Sort by composite priority (quality_rank + 115 bonus + alive bonus + new-ep bonus + subgroup boost + match score), then newest datetime
      const sortByPriority = (a: RankedCandidate, b: RankedCandidate) => {
        if (b.priorityScore !== a.priorityScore) return b.priorityScore - a.priorityScore;
        return String(b.cand.datetime || '').localeCompare(String(a.cand.datetime || ''));
      };
      autoCandidates.sort(sortByPriority);
      pendingCandidates.sort(sortByPriority);

      // Same-episode multi-subgroup best-only deduplication (suboptimal groups stay un-seen as failure fallbacks)
      const dedupEpisodePerRun = this.cfg.poll_dedup_episode_per_run !== false;
      const selectedEpisodeKeys = new Set<string>();
      const primaryAutoCandidates: Array<{ item: RankedCandidate; epKey?: string }> = [];
      const sameEpFallbacks = new Map<string, RankedCandidate[]>();
      let dedupedSameEpCount = 0;

      for (const item of autoCandidates) {
        if (dedupEpisodePerRun && sub.media_type === 'tv' && !item.evalRes.is_special) {
          const cov = parseCandidateEpisodeRange(item.cand.note, 'tv');
          if (cov.kind === 'single' && cov.episodeNum !== undefined) {
            const epKey = `S${String(cov.season || 1).padStart(2, '0')}E${String(cov.episodeNum).padStart(2, '0')}`;
            if (selectedEpisodeKeys.has(epKey)) {
              dedupedSameEpCount += 1;
              const list = sameEpFallbacks.get(epKey) || [];
              list.push(item);
              sameEpFallbacks.set(epKey, list);
              continue;
            }
            selectedEpisodeKeys.add(epKey);
            primaryAutoCandidates.push({ item, epKey });
            continue;
          }
        }
        primaryAutoCandidates.push({ item });
      }

      const maxSharesPerRun = Math.max(1, Math.min(10, Number(this.cfg.poll_max_shares_per_run || 2)));
      const maxOfflinePerRun = Math.max(1, Math.min(30, Number(this.cfg.poll_max_offline_per_run || 12)));
      const maxPendingPerRun = Math.max(1, Math.min(10, Number(this.cfg.poll_max_pending_per_run || 2)));
      const GLOBAL_INFLIGHT_OFFLINE_SOFT_CAP = 40;

      let activeGlobalOfflineCount = this.offlineTasks.filter(
        (t) => t.status === 'submitted' || t.status === 'downloading'
      ).length;
      let globalOfflineCapHit = false;
      const queuedSingleEpKeys = new Set<string>();
      const targetAiredCap =
        sub.media_type === 'tv'
          ? typeof sub.aired_eps === 'number' && sub.aired_eps > 0
            ? sub.aired_eps
            : sub.total_eps > 0
              ? sub.total_eps
              : 0
          : 0;

      let transferred = 0;
      let offlineQueued = 0;
      let upgradedCount = 0;
      let queuedPending = 0;

      if (this.cfg.auto_transfer) {
        let failedAttempts = 0;
        const MAX_FAILED_ATTEMPTS_PER_POLL = 6;

        const tryExecuteAutoItem = async (
          item: RankedCandidate,
          epKey?: string,
          fallbackCandidates?: OfflineFallbackCandidate[]
        ): Promise<'ok' | 'dup' | 'failed' | 'skip_channel' | 'break_all'> => {
          const isMagnet = isValidMagnetUrl(item.cand.url);
          if (isMagnet) {
            if (offlineQueued >= maxOfflinePerRun) return 'skip_channel';
            if (activeGlobalOfflineCount >= GLOBAL_INFLIGHT_OFFLINE_SOFT_CAP) {
              if (!globalOfflineCapHit) {
                globalOfflineCapHit = true;
                this.addLog(
                  'WARN',
                  '115云下载防洪',
                  `[#${sub.id} ${displayTitle}] 全局在途 115 云下载任务已达软上限（${activeGlobalOfflineCount}/${GLOBAL_INFLIGHT_OFFLINE_SOFT_CAP}），暂停本轮新增磁力提交`
                );
              }
              return 'skip_channel';
            }
            if (!item.isUpgrade && epKey && targetAiredCap > 0) {
              const coveredCount =
                existingEpisodeKeys.size > 0
                  ? new Set([...existingEpisodeKeys, ...inFlightEpisodeKeys, ...queuedSingleEpKeys]).size
                  : effectiveHaveEps + inFlightEpisodeKeys.size + offlineQueued;
              if (coveredCount >= targetAiredCap) {
                return 'skip_channel';
              }
            }
          } else {
            if (transferred >= maxSharesPerRun) return 'skip_channel';
          }

          const p115BackedOff = get115RateLimitState().backoffRemainingSec > 0;
          const aliBlocked = this.cfg.ali_auth_circuit_open || getAliRateLimitState().backoffRemainingSec > 0;
          if (p115BackedOff) return 'break_all';
          if (item.cand.cloud === 'aliyun' && aliBlocked) return 'skip_channel';

          const xfer = await this.executeTransferReal({
            subId: sub.id,
            tmdbId: sub.tmdb_id,
            mediaType: sub.media_type,
            subTitle: displayTitle,
            year: sub.year,
            genres: sub.genres,
            region: sub.region,
            cloud: item.cand.cloud,
            source: item.cand.source || (isMagnet ? 'mikan' : 'pansou'),
            url: item.cand.url,
            torrentUrl: isMagnet ? item.cand.torrent_url : undefined,
            pw: item.cand.pw,
            note: item.cand.note,
            score: item.evalRes.score,
            fallbackCandidates: isMagnet ? fallbackCandidates : undefined,
            existingEpisodeKeys:
              isMagnet && sub.media_type === 'tv' ? Array.from(existingEpisodeKeys) : undefined,
            inFlightEpisodeKeys:
              isMagnet && sub.media_type === 'tv'
                ? Array.from(new Set([...inFlightEpisodeKeys, ...queuedSingleEpKeys]))
                : undefined,
            upgradeEpisodeKeys:
              isMagnet && item.isUpgrade && sub.media_type === 'tv'
                ? epKey
                  ? [epKey]
                  : existingEpisodeKeys.size > 0
                    ? Array.from(existingEpisodeKeys)
                    : undefined
                : undefined,
          });
          markCandidateSeen(item.cand.url);
          if (xfer.ok) {
            if (xfer.skippedDuplicate) {
              skippedByLib += 1;
              return 'dup';
            }
            if (xfer.offlineQueued) {
              offlineQueued += 1;
              activeGlobalOfflineCount += 1;
              if (epKey) queuedSingleEpKeys.add(epKey);
              return 'ok';
            }
            transferred += 1;
            if (item.isUpgrade) upgradedCount += 1;
            this.reconcileSubscriptionCountsFromLocalDisk(sub);
            if (sub.media_type === 'movie' || (sub.total_eps > 0 && sub.have_eps >= sub.total_eps)) {
              return 'break_all';
            }
            return 'ok';
          }
          failedAttempts += 1;
          return 'failed';
        };

        const toOfflineFallbackList = (list: RankedCandidate[]): OfflineFallbackCandidate[] =>
          list
            .filter((x) => isValidMagnetUrl(x.cand.url))
            .slice(0, 6)
            .map((x) => ({
              cloud: x.cand.cloud,
              source: x.cand.source || 'mikan',
              url: x.cand.url,
              pw: x.cand.pw,
              note: x.cand.note,
              score: x.evalRes.score,
            }));

        for (const entry of primaryAutoCandidates) {
          const shareFull = transferred >= maxSharesPerRun;
          const offlineFull = offlineQueued >= maxOfflinePerRun || globalOfflineCapHit;
          if ((shareFull && offlineFull) || failedAttempts >= MAX_FAILED_ATTEMPTS_PER_POLL) break;

          const backups = entry.epKey ? sameEpFallbacks.get(entry.epKey) || [] : [];
          const outcome = await tryExecuteAutoItem(
            entry.item,
            entry.epKey,
            backups.length > 0 ? toOfflineFallbackList(backups) : undefined
          );
          if (outcome === 'break_all') break;

          // If the winning subgroup for an episode failed to submit (e.g. 115 offline error),
          // immediately try suboptimal fallback subgroup(s) for that episode while leaving un-tried ones unseen.
          if (outcome === 'failed' && entry.epKey) {
            for (let bIdx = 0; bIdx < backups.length; bIdx += 1) {
              if (failedAttempts >= MAX_FAILED_ATTEMPTS_PER_POLL) break;
              if (get115RateLimitState().backoffRemainingSec > 0) break;
              const backup = backups[bIdx];
              const remaining = backups.slice(bIdx + 1);
              const fbOutcome = await tryExecuteAutoItem(
                backup,
                entry.epKey,
                remaining.length > 0 ? toOfflineFallbackList(remaining) : undefined
              );
              if (fbOutcome === 'ok' || fbOutcome === 'dup' || fbOutcome === 'break_all' || fbOutcome === 'skip_channel') {
                if (fbOutcome === 'break_all') {
                  failedAttempts = MAX_FAILED_ATTEMPTS_PER_POLL;
                }
                break;
              }
            }
          }
        }
      }

      let droppedDeadPending = 0;
      for (const item of pendingCandidates) {
        if (queuedPending >= maxPendingPerRun) break;
        const isMagnet = isValidMagnetUrl(item.cand.url);
        const magnetHash = isMagnet ? extractMagnetInfoHash(item.cand.url) : '';
        if (magnetHash && deadMagnetHashes.has(magnetHash)) {
          continue;
        }
        const resolvedCandSource = item.cand.source || (isMagnet ? 'mikan' : 'pansou');
        const dupPending = findDuplicatePendingForCandidate({
          pendingList: this.pending,
          subId: sub.id,
          mediaType: sub.media_type,
          cloud: item.cand.cloud,
          source: resolvedCandSource,
          url: item.cand.url,
          note: item.cand.note,
          isUpgrade: item.isUpgrade,
        });
        if (dupPending.duplicate) {
          continue;
        }
        if (!isValidTransferSourceUrl(item.cand.url)) {
          droppedDeadPending += 1;
          continue;
        }

        // Live verify share link before enqueueing into 待确认 so dead links never pollute the queue
        // Magnet links cannot be verified via cloud share APIs; mark valid as 115 offline source.
        let linkStatus: 'ok' | 'dead' | 'unknown' = isMagnet ? 'ok' : item.cand.valid || 'unknown';
        let linkCheckMsg = isMagnet
          ? resolvedCandSource === 'mikan'
            ? 'Mikan 磁力链接（确认后提交 115 云下载）'
            : 'PanSou 磁力链接（确认后提交 115 云下载）'
          : item.cand.vmsg || '';
        let linkCheckedAt: number | undefined;
        if (!isMagnet && linkStatus !== 'ok') {
          const chk = await verifyShareLinkAliveReal({
            url: item.cand.url,
            pw: item.cand.pw,
            cloud: item.cand.cloud,
            cookie115: this.secrets.cookie115,
            pansouUrl: this.cfg.pansou_url,
          });
          linkStatus = chk.status;
          linkCheckMsg = chk.msg;
          linkCheckedAt = nowSec();
          if (chk.status === 'dead') {
            droppedDeadPending += 1;
            markCandidateSeen(item.cand.url);
            continue;
          }
        } else {
          linkCheckedAt = nowSec();
        }

        this.pending.unshift({
          id: ++this.nextPendingId,
          sub_id: sub.id,
          tmdb_id: sub.tmdb_id,
          media_type: sub.media_type,
          title: displayTitle,
          year: sub.year,
          poster: sub.poster,
          cloud: item.cand.cloud,
          source: resolvedCandSource,
          url: item.cand.url,
          pw: item.cand.pw,
          note: item.cand.note,
          score: item.evalRes.score,
          reason: item.isUpgrade
            ? `高画质洗版候选（规格分 ${item.evalRes.quality_rank}）· 待人工核验`
            : `分数擦边（规格分 ${item.evalRes.quality_rank}）· 待人工核验`,
          ai_verdict: '待核验',
          state: 'wait',
          link_status: linkStatus,
          link_check_msg: linkCheckMsg || (linkStatus === 'ok' ? '入队验活有效' : '待验活'),
          link_checked_at: linkCheckedAt,
          created_at: nowSec(),
        });
        trimPendingItems(this.pending);
        queuedPending += 1;
      }

      const pansouFoundCount = mergedItems.filter((m) => m.source !== 'mikan').length;
      const pansouMagnetCount = mergedItems.filter(
        (m) => m.source !== 'mikan' && (m.link_type === 'magnet' || isValidMagnetUrl(m.url))
      ).length;

      // Dynamic skipwatch / suspects tracking (with full original URLs & gate samples)
      const matchedAnyCandidate =
        transferred > 0 ||
        offlineQueued > 0 ||
        autoCandidates.length > 0 ||
        pendingCandidates.length > 0 ||
        skippedByLib > 0;
      if (sub.status !== 'active' || matchedAnyCandidate) {
        this.clearSubscriptionSuspect(sub.id, true);
      } else if (skippedByRuleCount > 0) {
        sub.skip_rounds = (sub.skip_rounds || 0) + 1;
        sub.miss_rounds = 0;
        if (sub.skip_rounds >= 2) {
          this.upsertSuspect(
            sub,
            'skip',
            sub.skip_rounds,
            `连续 ${sub.skip_rounds} 轮因筛选规则跳过候选（${lastRuleSkipReason || '必含词/排除词偏严'}）`,
            lastRuleSkipNote || displayTitle,
            ruleSkipSamples
          );
        }
      } else if (mergedItems.length > skippedNonVideoCount) {
        sub.miss_rounds = (sub.miss_rounds || 0) + 1;
        sub.skip_rounds = 0;
        if (sub.miss_rounds >= 3) {
          const hasPansouMiss = missSamples.some((s) => s.source !== 'mikan') || pansouFoundCount > 0;
          const hasMikanMiss = missSamples.some((s) => s.source === 'mikan') || mikanFoundCount > 0;
          const missSourceLabel =
            hasPansouMiss && hasMikanMiss ? 'PanSou / Mikan' : hasMikanMiss ? 'Mikan' : 'PanSou';
          this.upsertSuspect(
            sub,
            'miss',
            sub.miss_rounds,
            `连续 ${sub.miss_rounds} 轮 ${missSourceLabel} 检出资源但均未达到匹配阈值（建议补充别名或标题纠偏）`,
            lastMissNote || mergedItems[0]?.note || displayTitle,
            missSamples
          );
        }
      }

      const extraNotes: string[] = [];
      if (queriedKeywords.length > 1) extraNotes.push(`多译名搜源「${queriedKeywords.join(' / ')}」`);
      if (pansouMagnetCount > 0) extraNotes.push(`含 PanSou 磁力 ${pansouMagnetCount} 条`);
      if (mikanFoundCount > 0) extraNotes.push(`含 Mikan ${mikanFoundCount} 条`);
      if (offlineQueued > 0) extraNotes.push(`提交 115 云下载 ${offlineQueued} 条`);
      if (dedupedSameEpCount > 0) extraNotes.push(`同集去重跳过 ${dedupedSameEpCount} 条`);
      if (globalOfflineCapHit) extraNotes.push(`触及全局在途云下载软上限(${GLOBAL_INFLIGHT_OFFLINE_SOFT_CAP})`);
      if (upgradedCount > 0) extraNotes.push(`含洗版 ${upgradedCount} 条`);
      if (skippedNonVideoCount > 0) extraNotes.push(`拦截非视频 ${skippedNonVideoCount} 条`);
      if (skippedByLib > 0) extraNotes.push(`Emby 去重跳过 ${skippedByLib} 条`);
      if (droppedDeadPending > 0) extraNotes.push(`验活拦截死链 ${droppedDeadPending} 条`);
      const suffix = extraNotes.length > 0 ? `（${extraNotes.join('，')}）` : '';
      const sourceLabel =
        pansouFoundCount > 0 && mikanFoundCount > 0
          ? 'PanSou + Mikan'
          : mikanFoundCount > 0
            ? 'Mikan'
            : 'PanSou';
      const msg = `《${displayTitle}》${sourceLabel} 检出 ${mergedItems.length} 条，按画质/115 优选后自动归档 ${transferred} 条${offlineQueued > 0 ? `、云下载 ${offlineQueued} 条` : ''}，待确认 ${queuedPending} 条${suffix}`;
      if (sub.status === 'done') {
        this.evaluateAndApplySubscriptionGraduation(sub, { preserveManual: true });
      }
      this.refreshSubscriptionPollingTier(sub);
      this.addLog('INFO', '单条轮询', msg);
      this.persist();
      return { ok: true, msg };
    }
  }
  mountPrototypeMethods(Target, SubscriptionPollStoreMixin);
}
