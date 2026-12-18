import crypto from 'node:crypto';
import type {
  DetailResourceSearchResponse,
  DetailResourceSourceMeta,
  MediaCategory,
  MediaRegion,
  MediaType,
  PanSouItem,
  QualityCeiling,
  TmdbEpisodeGroupSummary,
  TmdbSpecialEpisodeItem,
  SubSource,
  Subscription,
} from '../../types/cloudsub.ts';
import {
  extractMagnetInfoHash,
  extractTmdbEpisodeGroupId,
  fetchMikanBangumiRssReal,
  fetchTmdbAlternativeTitles,
  fetchTmdbDetail,
  fetchTmdbEpisodeGroupDetail,
  fetchTmdbEpisodeGroups,
  fetchTmdbMovieDigitalReleaseDate,
  fetchTmdbSeasonEpisodes,
  fetchTmdbSpecialsCatalogReal,
  isValidMagnetUrl,
  MIKAN_DEFAULT_BASE_URL,
  MIKAN_DEFAULT_MAX_RESULTS,
  MIKAN_MAX_RESULTS_CAP,
  parseMikanBangumiIdInput,
  searchMikanReal,
  searchPanSouReal,
} from '../drivers.ts';
import {
  buildPanSouSearchKeywords,
  classifyMediaCategory,
  extractFansubGroupFromTitle,
  extractSafeTmdbAliases,
  inferSmartRegion,
  matchPreferredSubgroup,
  mergeAliasStrings,
  normalizeText,
  parseWordsReplaceText,
  resolveTheatricalSpecialToTvSub,
  splitAliasList,
  type ResolveTheatricalSpecialResult,
  type SpecialsTvSubCandidate,
} from '../matcher.ts';
import { isMagnetCandidate, resolveCandidateSource } from '../../lib/reviewSource.ts';
import { isSyntheticExternalId, resolveExternalToTmdb } from '../externalRankings.ts';
import { isOngoingTmdbStatus } from '../../lib/subscriptionAnomaly.ts';
import {
  addYmdDays,
  evaluateSubscriptionPollingTier,
  getShanghaiYmd,
  inferAirCadenceDays,
  isValidYmd,
  type PollingTier,
  type PollingTierDecision,
} from '../../lib/pollingTier.ts';
import {
  evaluateSubscriptionGraduation,
  resolveEffectiveQualityCeiling,
  type GraduationEvalResult,
} from '../../lib/qualityProfile.ts';
import {
  buildCalendarIcsFeed,
  buildSubscriptionCalendar,
  formatEpisodeCode,
  type BuildCalendarResult,
} from '../calendar.ts';
import { countLocalArchivedEpisodesForShow } from '../strm.ts';
import type { CloudSubStore } from '../store.ts';
import { mountPrototypeMethods, nowSec } from './helpers.ts';

export const SCHEDULE_CACHE_TTL_SEC = 6 * 3600;
export const SCHEDULE_CACHE_FAIL_COOLDOWN_SEC = 30 * 60;
export const SCHEDULE_WARM_DEFAULT_MAX_SUBS = 10;

export interface ScheduleCacheCoverage {
  totalActive: number;
  eligibleActive: number;
  cachedShows: number;
  freshShows: number;
  missingOrStaleShows: number;
  dueShows: number;
}

export interface ScheduleWarmBatchResult {
  attempted: number;
  refreshed: number;
  failed: number;
  coverage: ScheduleCacheCoverage;
}

export type ScheduleRefreshTriggerReason =
  | 'queued'
  | 'already_running'
  | 'up_to_date'
  | 'no_tmdb_key';

export interface ScheduleRefreshTriggerResult {
  queued: boolean;
  running: boolean;
  reason: ScheduleRefreshTriggerReason;
}

export function formatScheduleWarmSummary(res: ScheduleWarmBatchResult): string {
  const { coverage } = res;
  if (coverage.eligibleActive === 0) {
    return '暂无可预热的活跃订阅，跳过排期缓存刷新';
  }
  if (res.attempted === 0) {
    return `活跃订阅排期缓存均在 6h 有效期内（缓存覆盖 ${coverage.cachedShows}/${coverage.eligibleActive} 部，有效 ${coverage.freshShows} 部）`;
  }
  const failNote = res.failed > 0 ? `，失败 ${res.failed} 部` : '';
  return `本次预热刷新 ${res.refreshed} 部（请求 ${res.attempted} 部${failNote}），缓存覆盖 ${coverage.cachedShows}/${coverage.eligibleActive} 部（6h 有效 ${coverage.freshShows} 部，待补刷 ${coverage.missingOrStaleShows} 部）`;
}

const TIER_PRIORITY_RANK: Record<PollingTier, number> = {
  T1: 0,
  T2: 1,
  T3: 2,
  T5: 3,
  T4: 4,
};

function isScheduleCacheEligibleSub(sub: Subscription): boolean {
  return (
    sub.status === 'active' &&
    Boolean(
      sub.tmdb_id &&
        sub.tmdb_id > 0 &&
        !isSyntheticExternalId(sub.tmdb_id) &&
        sub.tmdb_id < 9000000
    )
  );
}

function resolveTargetSeasonForSchedule(sub: Subscription, nowSecVal: number): number | undefined {
  if (sub.media_type === 'movie') return 0;
  if ((sub.tmdb_episode_group_id || '').trim()) return undefined;
  const regularSeasons = (sub.season_map || [])
    .filter((s) => s.season_number >= 1 && s.episode_count > 0)
    .sort((a, b) => a.season_number - b.season_number);
  const parsedNext = sub.next_air_ep?.match(/^S0*(\d{1,2})E/i);
  let targetSeason = parsedNext ? Number(parsedNext[1]) : 0;
  if (!targetSeason && regularSeasons.length > 0) {
    const todayYmd = getShanghaiYmd(nowSecVal * 1000);
    const started = regularSeasons.filter((s) => !s.air_date || s.air_date <= todayYmd);
    targetSeason =
      started.length > 0
        ? started[started.length - 1].season_number
        : regularSeasons[regularSeasons.length - 1].season_number;
  }
  if (!targetSeason) targetSeason = 1;
  return targetSeason;
}

function getScheduleCacheKey(sub: Subscription, targetSeason?: number): string {
  return `${sub.media_type}:${sub.tmdb_id}:${targetSeason === undefined ? 'eg' : targetSeason}`;
}

export interface SubscriptionStoreMethods {
  getPanSouCandidates(kw: string): PanSouItem[];
  addSubscription(input: {
    tmdb_id: number;
    media_type: 'movie' | 'tv';
    title: string;
    year: string;
    poster?: string;
    overview?: string;
    alias?: string;
    genres?: string[];
    region?: MediaRegion;
    category_override?: MediaCategory | '';
    sub_source?: SubSource;
  }): Subscription;
  enrichSubscriptionMetadata(
    sub: Subscription,
    opts?: { forceRefreshStatus?: boolean }
  ): Promise<void>;
  markSubscriptionAliasManuallyEdited(subId: number): void;
  listTmdbEpisodeGroupsReal(tmdbId: number): Promise<{
    ok: boolean;
    groups: TmdbEpisodeGroupSummary[];
    error?: string;
  }>;
  bindSubscriptionEpisodeGroupReal(
    subId: number,
    rawGroupIdOrUrl: string
  ): Promise<{ ok: boolean; msg: string; sub?: Subscription }>;
  searchPanSouMultiKeywords(params: {
    primaryTitle: string;
    alias?: string;
    tmdbId?: number;
    mediaType?: 'movie' | 'tv';
    region?: MediaRegion | string;
    checkLinks?: boolean;
    maxKeywords?: number;
    tmdbAltTitles?: string[];
    includeMagnet?: boolean;
    magnetLimit?: number;
  }): Promise<{
    ok: boolean;
    items: PanSouItem[];
    error?: string;
    keywords: string[];
    hitKeywords: string[];
    tmdbAltTitles: string[];
  }>;
  searchDetailResourcesReal(params: {
    kw: string;
    tmdbId?: number;
    mediaType?: MediaType;
    alias?: string;
    includePansou?: boolean;
    includeMagnet?: boolean;
    includeMikan?: 'auto' | '1' | '0';
    forceRefresh?: boolean;
    showAll?: boolean;
  }): Promise<DetailResourceSearchResponse>;
  isOngoingSeries(sub: Subscription): boolean;
  clearSubscriptionSuspect(subId: number, resetRounds?: boolean): void;
  getRealLocalArchivedCounts(
    sub: Pick<Subscription, 'tmdb_id' | 'title' | 'official' | 'alias' | 'year' | 'media_type'>
  ): ReturnType<typeof countLocalArchivedEpisodesForShow> | null;
  reconcileSubscriptionCountsFromLocalDisk(sub: Subscription): {
    updated: boolean;
    reopened: boolean;
    localFound: boolean;
  };
  reconcileAllSubscriptionsRealCounts(opts?: { silent?: boolean }): { corrected: number; reopened: number };
  getSpecialsCatalogForTvSub(
    sub: Subscription,
    opts?: { allowFetch?: boolean; forceRefresh?: boolean }
  ): Promise<TmdbSpecialEpisodeItem[]>;
  buildSpecialsTvSubCandidates(
    subs?: Subscription[],
    opts?: {
      allowFetch?: boolean;
      onlySubId?: number;
      excludeSubIds?: Set<number>;
      specialsByTmdbId?: Map<number, TmdbSpecialEpisodeItem[]> | Record<number, TmdbSpecialEpisodeItem[]>;
    }
  ): Promise<SpecialsTvSubCandidate[]>;
  resolveOrCreateSubscriptionWithSpecialMerge(input: {
    tmdb_id: number;
    media_type: 'movie' | 'tv';
    title: string;
    year: string;
    poster?: string;
    overview?: string;
    alias?: string;
    genres?: string[];
    region?: MediaRegion;
    category_override?: MediaCategory | '';
    sub_source?: SubSource;
    fileNameOnly?: string;
    parentHint?: string;
    allowFetch?: boolean;
    specialsByTmdbId?: Map<number, TmdbSpecialEpisodeItem[]> | Record<number, TmdbSpecialEpisodeItem[]>;
  }): Promise<{
    sub: Subscription;
    mergedToMainTv: boolean;
    specialResolution?: ResolveTheatricalSpecialResult;
  }>;
  applyCompletionPolicy(sub: Subscription): { removed: boolean; reopened?: boolean };
  getLastTmdbRefreshSec(subId: number): number;
  refreshSubscriptionPollingTier(sub: Subscription, nowSecOverride?: number): PollingTierDecision;
  refreshAllSubscriptionPollingTiers(nowSecOverride?: number): void;
  refreshSubscriptionScheduleCacheReal(
    sub: Subscription,
    opts?: { force?: boolean; nowSecOverride?: number }
  ): Promise<{ ok: boolean; updated: boolean; cachedCount: number; attempted?: boolean }>;
  getScheduleCacheCoverage(nowSecOverride?: number): ScheduleCacheCoverage;
  isScheduleRefreshRunning(): boolean;
  getScheduleRefreshState(): {
    running: boolean;
    lastRefreshedShows: number;
    lastRefreshAt: number;
  };
  runScheduleWarmBatch(opts?: {
    force?: boolean;
    maxSubs?: number;
    nowSecOverride?: number;
  }): Promise<ScheduleWarmBatchResult>;
  triggerBackgroundScheduleRefresh(opts?: {
    force?: boolean;
    maxSubs?: number;
    nowSecOverride?: number;
  }): ScheduleRefreshTriggerResult;
  resetScheduleRefreshStateForTest(): void;
  refreshStaleScheduleCachesReal(opts?: {
    force?: boolean;
    maxSubs?: number;
    nowSecOverride?: number;
  }): Promise<number>;
  buildCalendarPayload(params?: {
    fromYmd?: string;
    toYmd?: string;
    statusFilter?: 'all' | 'unarchived';
    categoryFilter?: MediaCategory | 'all';
    nowSecOverride?: number;
  }): BuildCalendarResult;
  buildCalendarIcs(params?: { fromYmd?: string; toYmd?: string; nowSecOverride?: number }): string;
  getEffectiveQualityCeilingForSub(sub: Subscription): {
    category: MediaCategory;
    ceiling: QualityCeiling;
  };
  evaluateAndApplySubscriptionGraduation(
    sub: Subscription,
    opts?: { nowSec?: number; preserveManual?: boolean }
  ): GraduationEvalResult;
  recomputeAllDoneGraduations(opts?: { silent?: boolean; nowSec?: number }): {
    checked: number;
    graduated: number;
    reopened: number;
  };
}

declare module '../store.ts' {
  interface CloudSubStore extends SubscriptionStoreMethods {}
}

export function applySubscriptionMethods(Target: typeof CloudSubStore): void {
  class SubscriptionStoreMixin extends Target {
    getPanSouCandidates(kw: string): PanSouItem[] {
      const q = kw.trim();
      const base = q || '热门影视';
      const hash = crypto.createHash('md5').update(base).digest('hex');
      const t = new Date().toISOString().slice(0, 16);
      return [
        {
          id: `ps_${hash.slice(0, 8)}_1`,
          cloud: '115',
          source: 'pansou',
          link_type: 'share',
          url: `https://115cdn.com/s/sw${hash.slice(0, 9)}`,
          pw: hash.slice(0, 4),
          note: `${base} S01E01 2160p 4K WEB-DL HEVC 10bit DolbyVision DDP5.1 国语中字`,
          datetime: t,
          valid: 'ok',
          vmsg: '链接有效 · 115 原生可秒接',
          score: 0.95,
          size_gb: 38.4,
          tags: ['4K', 'WEB-DL', 'HEVC', 'DOVI', '国语中字'],
        },
        {
          id: `ps_${hash.slice(0, 8)}_2`,
          cloud: 'aliyun',
          source: 'pansou',
          link_type: 'share',
          url: `https://www.alipan.com/s/${hash.slice(4, 15)}`,
          pw: hash.slice(5, 9),
          note: `${base} 4K BluRay REMUX HDR10+ TrueHD Atmos 简繁特效字幕`,
          datetime: t,
          valid: 'ok',
          vmsg: '链接有效 · 支持阿里→115 真秒传',
          score: 0.93,
          size_gb: 64.2,
          tags: ['4K', 'REMUX', 'HDR10+', 'ATMOS', '特效字幕'],
        },
        {
          id: `ps_${hash.slice(0, 8)}_3`,
          cloud: '115',
          source: 'pansou',
          link_type: 'share',
          url: `https://115cdn.com/s/sw${hash.slice(8, 17)}`,
          pw: '',
          note: `${base} 1080p HEVC 简繁内封 官种`,
          datetime: t,
          valid: 'ok',
          vmsg: '链接有效',
          score: 0.87,
          size_gb: 14.6,
          tags: ['1080P', 'HEVC', '简繁内封'],
        },
        {
          id: `ps_${hash.slice(0, 8)}_4`,
          cloud: 'aliyun',
          source: 'pansou',
          link_type: 'share',
          url: `https://www.alipan.com/s/${hash.slice(10, 21)}`,
          pw: 'dead',
          note: `${base} 1080p TC 抢先版 解说合集`,
          datetime: t,
          valid: 'dead',
          vmsg: '分享已失效（且命中噪声词）',
          score: 0.15,
          size_gb: 2.1,
          tags: ['1080P', 'TC'],
        },
      ];
    }

    addSubscription(input: {
      tmdb_id: number;
      media_type: 'movie' | 'tv';
      title: string;
      year: string;
      poster?: string;
      overview?: string;
      alias?: string;
      genres?: string[];
      region?: MediaRegion;
      category_override?: MediaCategory | '';
      sub_source?: SubSource;
    }): Subscription {
      const existing = this.subs.find(
        (s) => s.tmdb_id === input.tmdb_id && s.media_type === input.media_type
      );
      if (existing) {
        if (!existing.official && existing.title) existing.official = existing.title;
        if (existing.status === 'paused') {
          existing.status = 'active';
          existing.state =
            existing.missing_eps > 0 || this.isOngoingSeries(existing) ? 'tracking' : 'complete';
          existing.state_detail =
            existing.missing_eps > 0
              ? existing.media_type === 'movie'
                ? '追更中 · 待入库'
                : `追更中 · 缺 ${existing.missing_eps} 集`
              : this.isOngoingSeries(existing)
                ? `连载中 · 已追平 (${existing.have_eps}/${existing.total_eps})`
                : '追更中 · 已恢复';
          this.clearSubscriptionSuspect(existing.id, true);
        }
        this.persist();
        return existing;
      }
      const rankMatch = this.rankings.find((r) => r.tmdb_id === input.tmdb_id);
      const libMatch = this.library.find((l) => l.tmdb_id === input.tmdb_id);
      const displayTitle =
        String(input.title || rankMatch?.title || libMatch?.title || '').trim() || `TMDB #${input.tmdb_id}`;
      const totalEps = input.media_type === 'movie' ? 1 : (rankMatch?.episodes || libMatch?.total_eps || 24);
      const haveEps = libMatch?.have_eps || 0;
      const missingEps = Math.max(0, totalEps - haveEps);
      const resolvedGenres =
        Array.isArray(input.genres) && input.genres.length > 0
          ? input.genres
          : rankMatch?.genres && rankMatch.genres.length > 0
            ? rankMatch.genres
            : [input.media_type === 'movie' ? '剧情' : '剧集'];
      const resolvedRegion = inferSmartRegion({
        region: input.region || rankMatch?.region,
        title: displayTitle,
        alias: input.alias || rankMatch?.original_title || '',
        overview: input.overview || rankMatch?.overview || '',
      });
      const sub: Subscription = {
        id: ++this.nextSubId,
        tmdb_id: input.tmdb_id,
        media_type: input.media_type,
        title: displayTitle,
        official: displayTitle,
        year: input.year || rankMatch?.year || '',
        poster: input.poster || rankMatch?.poster || libMatch?.poster || '',
        overview: input.overview || rankMatch?.overview || '已加入 CloudSub 自动追更队列，命中后将自动转存、改名、分类归档并刷新 Emby。',
        genres: resolvedGenres,
        region: resolvedRegion,
        category_override: input.category_override || '',
        status: missingEps === 0 ? 'done' : 'active',
        state: missingEps === 0 ? 'complete' : 'tracking',
        state_detail:
          missingEps === 0
            ? `已齐 ${haveEps}/${totalEps} 集`
            : input.media_type === 'movie'
              ? '追更中 · 待转存归档'
              : `追更中 · 缺 ${missingEps} 集`,
        alias: input.alias || rankMatch?.original_title || '',
        include_words: '',
        exclude_words: '',
        year_strict: input.media_type === 'movie',
        total_eps: totalEps,
        have_eps: haveEps,
        missing_eps: missingEps,
        special_eps: libMatch?.special_eps || 0,
        extra_list: [],
        py: displayTitle.toLowerCase(),
        pyi: displayTitle.slice(0, 4).toLowerCase(),
        sub_source: input.sub_source || 'manual',
        created_at: nowSec(),
        last_poll_at: nowSec(),
      };
      this.subs.unshift(sub);
      this.addLog('INFO', '新增订阅', `已订阅《${sub.official} (${sub.year || '—'})》[TMDB #${sub.tmdb_id}]，已对齐 Emby 库存（${haveEps}/${totalEps}）`);
      this.persist();
      return sub;
    }

    /**
     * Automatically enriches a subscription's genres/region/season_map from TMDB detail API
     * when genres are generic/empty, region is '其他', or a TV show lacks its per-season episode map
     * (used for mapping absolute episode numbers like One Piece E1100 -> S21E14).
     */
    async enrichSubscriptionMetadata(
      sub: Subscription,
      opts?: { forceRefreshStatus?: boolean }
    ): Promise<void> {
      const needsGenres =
        !Array.isArray(sub.genres) ||
        sub.genres.length === 0 ||
        sub.genres.every((g) => g === '剧集' || g === '电影' || g === '剧情');
      const aliasTrim = (sub.alias || '').trim();
      const aliasLooksWestern =
        aliasTrim.length >= 4 &&
        (aliasTrim.match(/[A-Za-z]/g) || []).length >= 4 &&
        !/[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]/.test(aliasTrim);
      const smartRegionCheck = inferSmartRegion({
        region: sub.region,
        title: sub.official || sub.title,
        alias: sub.alias,
        overview: sub.overview,
      });
      const needsRegion =
        !sub.region ||
        sub.region === '其他' ||
        (sub.region === '华语' && (aliasLooksWestern || smartRegionCheck !== '华语'));
      const lastStatusRefresh = this.tmdbStatusRefreshAt.get(sub.id) || 0;
      const statusRefreshCooldownMs = 6 * 60 * 60 * 1000;
      const ongoingSeasonRefreshCooldownMs = 24 * 60 * 60 * 1000;
      const statusRefreshEligible =
        Boolean(opts?.forceRefreshStatus) || Date.now() - lastStatusRefresh > statusRefreshCooldownMs;
      const hasBoundEpisodeGroup = Boolean((sub.tmdb_episode_group_id || '').trim());
      const seasonMapSum = Array.isArray(sub.season_map)
        ? sub.season_map
            .filter((s) => s.season_number >= 1 && s.episode_count > 0)
            .reduce((acc, s) => acc + s.episode_count, 0)
        : 0;
      const hasAiredSeasonData =
        Array.isArray(sub.season_map) &&
        sub.season_map.some(
          (s) =>
            s.season_number >= 1 &&
            typeof s.aired_episode_count === 'number' &&
            Number.isFinite(s.aired_episode_count) &&
            s.aired_episode_count >= 0
        );
      const needsSeasonMap =
        sub.media_type === 'tv' &&
        (!Array.isArray(sub.season_map) ||
          sub.season_map.length === 0 ||
          (!hasBoundEpisodeGroup && sub.total_eps > seasonMapSum && statusRefreshEligible) ||
          (!hasBoundEpisodeGroup &&
            this.isOngoingSeries(sub) &&
            statusRefreshEligible &&
            (!hasAiredSeasonData || sub.aired_eps === undefined || Date.now() - lastStatusRefresh > ongoingSeasonRefreshCooldownMs)));
      const needsStatus =
        !sub.tmdb_status ||
        (this.isOngoingSeries(sub) && statusRefreshEligible);
      const lastAliasRefresh = this.tmdbAliasRefreshAt.get(sub.id) || 0;
      const aliasRefreshCooldownMs = 12 * 60 * 60 * 1000;
      const aliasManuallyEdited = this.manualAliasEditedSubIds.has(sub.id);
      const hasChineseAliasAlready = splitAliasList(sub.alias).some((a) => /[\u4e00-\u9fff]/.test(a));
      const needsAliases =
        !aliasManuallyEdited &&
        (!hasChineseAliasAlready || Date.now() - lastAliasRefresh > aliasRefreshCooldownMs) &&
        (lastAliasRefresh === 0 || Date.now() - lastAliasRefresh > aliasRefreshCooldownMs);

      if (!needsGenres && !needsRegion && !needsSeasonMap && !needsStatus && !needsAliases) return;

      // Bridge synthetic Douban/Bangumi ID to canonical TMDB ID when TMDB API Key is available
      if (this.secrets.tmdb_api_key.trim() && isSyntheticExternalId(sub.tmdb_id)) {
        const bridged = await resolveExternalToTmdb({
          title: sub.official || sub.title,
          originalTitle: sub.alias,
          year: sub.year,
          mediaType: sub.media_type,
          tmdbBase: this.cfg.tmdb_base,
          tmdbApiKey: this.secrets.tmdb_api_key,
        });
        if (bridged.resolved && bridged.tmdbId && bridged.tmdbId > 0) {
          const collision = this.subs.some(
            (other) => other.id !== sub.id && other.tmdb_id === bridged.tmdbId && other.media_type === sub.media_type
          );
          if (!collision) {
            sub.tmdb_id = bridged.tmdbId;
            if (!sub.year && bridged.item?.year) sub.year = bridged.item.year;
            if (!sub.poster && bridged.item?.poster) sub.poster = bridged.item.poster;
          }
        }
      }

      let detailOriginalTitle = '';
      const needsDetailCall = needsGenres || needsRegion || needsSeasonMap || needsStatus;
      if (
        needsDetailCall &&
        this.secrets.tmdb_api_key.trim() &&
        sub.tmdb_id > 0 &&
        !isSyntheticExternalId(sub.tmdb_id) &&
        sub.tmdb_id < 9000000
      ) {
        const detail = await fetchTmdbDetail({
          base: this.cfg.tmdb_base,
          apiKey: this.secrets.tmdb_api_key,
          mediaType: sub.media_type,
          tmdbId: sub.tmdb_id,
          includeAiredSeasonCounts: sub.media_type === 'tv' && !hasBoundEpisodeGroup,
        });
        if (detail.ok && detail.item) {
          this.tmdbStatusRefreshAt.set(sub.id, Date.now());
          detailOriginalTitle = detail.item.original_title || '';
          if (detail.item.genres.length > 0 && needsGenres) {
            sub.genres = detail.item.genres;
          }
          if (detail.item.region && detail.item.region !== '其他') {
            sub.region = detail.item.region;
          }
          if (!sub.alias && detail.item.original_title) {
            sub.alias = detail.item.original_title;
          }
          const prevTotalEps = sub.total_eps;
          const prevMissingEps = sub.missing_eps;
          const prevTmdbStatus = (sub.tmdb_status || '').trim();
          const nextStatus = (detail.item.tmdb_status || '').trim();
          const isNowEnded = /^(?:ended|canceled|cancelled)$/i.test(nextStatus);
          const hasBoundEpisodeGroup = Boolean((sub.tmdb_episode_group_id || '').trim());
          if (!hasBoundEpisodeGroup && detail.item.episodes && detail.item.episodes > 0) {
            if (
              detail.item.episodes > sub.total_eps ||
              (isNowEnded && sub.total_eps > detail.item.episodes && sub.have_eps >= detail.item.episodes)
            ) {
              sub.total_eps = detail.item.episodes;
              sub.missing_eps = Math.max(0, sub.total_eps - sub.have_eps);
            }
          }
          if (!hasBoundEpisodeGroup && detail.item.season_map && detail.item.season_map.length > 0) {
            sub.season_map = detail.item.season_map;
          }
          if (!hasBoundEpisodeGroup && sub.media_type === 'tv') {
            if (isNowEnded) {
              sub.aired_eps = undefined;
            } else if (
              typeof detail.item.aired_episodes === 'number' &&
              Number.isFinite(detail.item.aired_episodes) &&
              detail.item.aired_episodes >= 0
            ) {
              sub.aired_eps = Math.floor(detail.item.aired_episodes);
            }
            if (detail.item.last_episode_to_air?.air_date && isValidYmd(detail.item.last_episode_to_air.air_date)) {
              sub.last_air_date = detail.item.last_episode_to_air.air_date;
            }
            if (
              detail.item.next_episode_to_air?.air_date &&
              isValidYmd(detail.item.next_episode_to_air.air_date)
            ) {
              sub.next_air_date = detail.item.next_episode_to_air.air_date;
              sub.next_air_ep = formatEpisodeCode(
                detail.item.next_episode_to_air.season_number,
                detail.item.next_episode_to_air.episode_number
              );
            } else if (isNowEnded) {
              sub.next_air_date = undefined;
              sub.next_air_ep = undefined;
            }
          }
          if (sub.media_type === 'movie') {
            const todayYmd = getShanghaiYmd();
            const relDate = detail.item.release_date;
            if (relDate && isValidYmd(relDate)) {
              if (relDate > todayYmd || sub.have_eps === 0) {
                const dig = await fetchTmdbMovieDigitalReleaseDate({
                  base: this.cfg.tmdb_base,
                  apiKey: this.secrets.tmdb_api_key,
                  tmdbId: sub.tmdb_id,
                  fallbackReleaseDate: relDate,
                });
                const chosenDate = dig.releaseDate || relDate;
                if (chosenDate && isValidYmd(chosenDate)) {
                  sub.next_air_date = chosenDate;
                  sub.next_air_ep = dig.isDigital ? '流媒体上线' : '电影上映';
                  this.db.upsertEpisodeScheduleRows(sub.tmdb_id, 'movie', 0, [
                    {
                      episode_number: 1,
                      air_date: chosenDate,
                      title: dig.isDigital ? '流媒体上线' : '院线上映',
                    },
                  ]);
                }
              } else {
                sub.last_air_date = relDate;
              }
            }
          }
          if (hasBoundEpisodeGroup && sub.media_type === 'tv') {
            sub.aired_eps = undefined;
            const eg = await fetchTmdbEpisodeGroupDetail({
              base: this.cfg.tmdb_base,
              apiKey: this.secrets.tmdb_api_key,
              groupId: sub.tmdb_episode_group_id!,
            });
            if (eg.ok && eg.seasonMap && eg.seasonMap.length > 0 && eg.totalEps && eg.totalEps > 0) {
              sub.season_map = eg.seasonMap;
              sub.total_eps = eg.totalEps;
              sub.missing_eps = Math.max(0, sub.total_eps - sub.have_eps);
              if (eg.groupName) sub.tmdb_episode_group_name = eg.groupName;
              if (eg.episodes && eg.episodes.length > 0) {
                this.applyEpisodeScheduleSummary(sub, eg.episodes, true);
              }
            }
          }
          if (nextStatus) {
            sub.tmdb_status = nextStatus;
          }
          // Refresh current season episode_schedule_cache for active TV series (6h TTL)
          if (sub.media_type === 'tv' && typeof detail.item.special_season_count === 'number') {
            sub.special_season_count = detail.item.special_season_count;
          }
          if (sub.media_type === 'tv' && sub.status === 'active' && !hasBoundEpisodeGroup) {
            await this.refreshSubscriptionScheduleCacheReal(sub, { force: Boolean(opts?.forceRefreshStatus) });
          }
          // Lazily warm TMDB Season 0 (Specials) catalog into episode_schedule_cache (12h TTL) when show has specials
          if (
            sub.media_type === 'tv' &&
            (sub.special_season_count || 0) > 0 &&
            this.cfg.special_merge_to_tv_s00 !== false
          ) {
            await this.getSpecialsCatalogForTvSub(sub, {
              allowFetch: true,
              forceRefresh: Boolean(opts?.forceRefreshStatus),
            });
          }
          if (
            sub.total_eps !== prevTotalEps ||
            sub.missing_eps !== prevMissingEps ||
            (sub.tmdb_status || '').trim() !== prevTmdbStatus
          ) {
            this.applyCompletionPolicy(sub);
          }
          this.refreshSubscriptionPollingTier(sub);
          if (!sub.poster && detail.item.poster) {
            sub.poster = detail.item.poster;
          }
          if ((!sub.overview || sub.overview.includes('已加入 CloudSub')) && detail.item.overview) {
            sub.overview = detail.item.overview;
          }
        }
      }

      // Automatically enrich safe Chinese & common aliases from built-in synonym groups + TMDB alternative_titles
      if (needsAliases) {
        this.tmdbAliasRefreshAt.set(sub.id, Date.now());
        let tmdbAltTitles: string[] = [];
        if (
          this.secrets.tmdb_api_key.trim() &&
          sub.tmdb_id > 0 &&
          !isSyntheticExternalId(sub.tmdb_id) &&
          sub.tmdb_id < 9000000
        ) {
          tmdbAltTitles = await fetchTmdbAlternativeTitles({
            base: this.cfg.tmdb_base,
            apiKey: this.secrets.tmdb_api_key,
            mediaType: sub.media_type,
            tmdbId: sub.tmdb_id,
          });
        }
        const discoveredAliases = extractSafeTmdbAliases({
          primaryTitle: sub.official || sub.title,
          originalTitle: detailOriginalTitle,
          tmdbAltTitles,
          existingAlias: sub.alias,
          maxAutoAliases: 5,
        });
        if (discoveredAliases.length > 0) {
          sub.alias = mergeAliasStrings(sub.alias, discoveredAliases, 8);
        }
      }

      // Apply safe smart region fallback only when still '其他'
      sub.region = inferSmartRegion({
        region: sub.region,
        title: sub.official || sub.title,
        alias: sub.alias,
        overview: sub.overview,
      });
      this.persist();
    }

    markSubscriptionAliasManuallyEdited(subId: number): void {
      this.manualAliasEditedSubIds.add(subId);
      this.tmdbAliasRefreshAt.set(subId, Date.now());
    }

    /**
     * Lists available TMDB Episode Groups for a given TV TMDB ID so users can pick alternate season groupings
     * (e.g.《灵笼》TMDB 91097 -> S01:16 + S02:12 = 28 eps instead of default 24 eps).
     */
    async listTmdbEpisodeGroupsReal(tmdbId: number): Promise<{
      ok: boolean;
      groups: TmdbEpisodeGroupSummary[];
      error?: string;
    }> {
      if (!this.secrets.tmdb_api_key.trim()) {
        return { ok: false, groups: [], error: '未配置 TMDB API Key，无法拉取剧集组' };
      }
      if (!tmdbId || tmdbId <= 0 || isSyntheticExternalId(tmdbId)) {
        return { ok: false, groups: [], error: '当前条目尚未关联标准 TMDB 剧集编号' };
      }
      return fetchTmdbEpisodeGroups({
        base: this.cfg.tmdb_base,
        apiKey: this.secrets.tmdb_api_key,
        tmdbId,
      });
    }

    /**
     * Binds (or clears when empty) a TMDB Episode Group URL/ID on a TV subscription, immediately updating
     * `season_map`, `total_eps`, `missing_eps`, and matching library `total_eps`.
     */
    async bindSubscriptionEpisodeGroupReal(
      subId: number,
      rawGroupIdOrUrl: string
    ): Promise<{ ok: boolean; msg: string; sub?: Subscription }> {
      const sub = this.subs.find((s) => s.id === subId);
      if (!sub) return { ok: false, msg: '订阅不存在' };
      if (sub.media_type !== 'tv') {
        return { ok: false, msg: '仅剧集/动漫订阅支持绑定 TMDB 剧集组分季' };
      }
      const trimmed = String(rawGroupIdOrUrl || '').trim();
      const showLabel = sub.official || sub.title;

      // Clear binding and restore default TMDB seasons
      if (!trimmed) {
        sub.tmdb_episode_group_id = undefined;
        sub.tmdb_episode_group_name = undefined;
        let restoredDetail = '';
        if (this.secrets.tmdb_api_key.trim() && sub.tmdb_id > 0 && !isSyntheticExternalId(sub.tmdb_id)) {
          const detail = await fetchTmdbDetail({
            base: this.cfg.tmdb_base,
            apiKey: this.secrets.tmdb_api_key,
            mediaType: 'tv',
            tmdbId: sub.tmdb_id,
            includeAiredSeasonCounts: true,
          });
          if (detail.ok && detail.item) {
            if (detail.item.season_map && detail.item.season_map.length > 0) {
              sub.season_map = detail.item.season_map;
            }
            if (detail.item.episodes && detail.item.episodes > 0) {
              sub.total_eps = detail.item.episodes;
            }
            if (detail.item.tmdb_status) {
              sub.tmdb_status = detail.item.tmdb_status;
            }
            sub.aired_eps =
              typeof detail.item.aired_episodes === 'number' &&
              Number.isFinite(detail.item.aired_episodes) &&
              detail.item.aired_episodes >= 0
                ? Math.floor(detail.item.aired_episodes)
                : undefined;
            restoredDetail = `（已恢复 TMDB 默认全集 ${sub.total_eps} 集）`;
          }
        }
        sub.missing_eps = Math.max(0, sub.total_eps - sub.have_eps);
        this.applyCompletionPolicy(sub);
        const libMatch = this.library.find((l) => l.tmdb_id === sub.tmdb_id && l.media_type === 'tv');
        if (libMatch && sub.total_eps > 0) {
          libMatch.total_eps = sub.total_eps;
        }
        this.persist();
        const msg = `已清除《${showLabel}》的 TMDB 剧集组绑定${restoredDetail}`;
        this.addLog('INFO', '剧集组', msg);
        if (this.cfg.strm_enable && this.cfg.strm_nfo_mode !== 'off' && this.cfg.emby_server_mode !== 'pure_standalone') {
          void this.scrapeSingleStrmShowReal({ subId: sub.id, force: true, refreshEmby: true }).catch(() => {});
        }
        return { ok: true, msg, sub };
      }

      const groupId = extractTmdbEpisodeGroupId(trimmed);
      if (!groupId) {
        return {
          ok: false,
          msg: '无法识别 TMDB 剧集组 ID：请粘贴完整 TMDB episode_group 链接或 24 位剧集组 ID',
        };
      }
      if (!this.secrets.tmdb_api_key.trim()) {
        return { ok: false, msg: '未配置 TMDB API Key，无法拉取该剧集组的分季详情' };
      }

      const eg = await fetchTmdbEpisodeGroupDetail({
        base: this.cfg.tmdb_base,
        apiKey: this.secrets.tmdb_api_key,
        groupId,
      });
      if (!eg.ok || !eg.seasonMap || eg.seasonMap.length === 0 || !eg.totalEps) {
        return { ok: false, msg: eg.error || `拉取 TMDB 剧集组 ${groupId} 失败` };
      }

      sub.tmdb_episode_group_id = eg.groupId || groupId;
      sub.tmdb_episode_group_name = eg.groupName || groupId;
      sub.season_map = eg.seasonMap;
      sub.aired_eps = undefined;
      sub.total_eps = eg.totalEps;
      sub.missing_eps = Math.max(0, sub.total_eps - sub.have_eps);
      this.applyCompletionPolicy(sub);
      const libMatch = this.library.find((l) => l.tmdb_id === sub.tmdb_id && l.media_type === 'tv');
      if (libMatch && sub.total_eps > 0) {
        libMatch.total_eps = sub.total_eps;
      }
      this.persist();

      const seasonBrief = eg.seasonMap
        .filter((s) => s.season_number > 0)
        .map((s) => `S${String(s.season_number).padStart(2, '0')}:${s.episode_count}集`)
        .join(' / ');
      const msg = `已为《${showLabel}》绑定 TMDB 剧集组「${sub.tmdb_episode_group_name}」（${seasonBrief || '默认'}，共 ${sub.total_eps} 集）`;
      this.addLog('INFO', '剧集组', msg);
      if (this.cfg.strm_enable && this.cfg.strm_nfo_mode !== 'off' && this.cfg.emby_server_mode !== 'pure_standalone') {
        void this.scrapeSingleStrmShowReal({ subId: sub.id, force: true, refreshEmby: true }).catch(() => {});
      }
      return { ok: true, msg, sub };
    }

    /**
     * Executes parallel PanSou queries across the primary TMDB title and high-signal Chinese/common aliases
     * (e.g. "航海王" + "海贼王"), merging and deduplicating candidates by share URL.
     */
    async searchPanSouMultiKeywords(params: {
      primaryTitle: string;
      alias?: string;
      tmdbId?: number;
      mediaType?: 'movie' | 'tv';
      region?: MediaRegion | string;
      checkLinks?: boolean;
      maxKeywords?: number;
      tmdbAltTitles?: string[];
      includeMagnet?: boolean;
      magnetLimit?: number;
    }): Promise<{
      ok: boolean;
      items: PanSouItem[];
      error?: string;
      keywords: string[];
      hitKeywords: string[];
      tmdbAltTitles: string[];
    }> {
      const primaryTitle = String(params.primaryTitle || '').trim();
      if (!primaryTitle || !this.cfg.pansou_url.trim()) {
        return { ok: false, items: [], error: '未配置 PanSou 搜索地址', keywords: [], hitKeywords: [], tmdbAltTitles: [] };
      }

      let tmdbAltTitles = Array.isArray(params.tmdbAltTitles) ? params.tmdbAltTitles : [];
      const tmdbId = Number(params.tmdbId || 0);
      if (
        tmdbAltTitles.length === 0 &&
        tmdbId > 0 &&
        !isSyntheticExternalId(tmdbId) &&
        tmdbId < 9000000 &&
        this.secrets.tmdb_api_key.trim()
      ) {
        tmdbAltTitles = await fetchTmdbAlternativeTitles({
          base: this.cfg.tmdb_base,
          apiKey: this.secrets.tmdb_api_key,
          mediaType: params.mediaType === 'movie' ? 'movie' : 'tv',
          tmdbId,
        });
      }

      const keywords = buildPanSouSearchKeywords({
        primaryTitle,
        alias: params.alias,
        tmdbAltTitles,
        region: params.region,
        maxKeywords: params.maxKeywords ?? 3,
      });
      if (keywords.length === 0) {
        return { ok: false, items: [], error: '搜索关键词为空', keywords: [], hitKeywords: [], tmdbAltTitles };
      }

      const results = await Promise.all(
        keywords.map(async (kw) => {
          const res = await searchPanSouReal({
            pansouUrl: this.cfg.pansou_url,
            kw,
            checkLinks: params.checkLinks,
            includeMagnet: params.includeMagnet,
            magnetLimit: params.magnetLimit,
          });
          return { kw, res };
        })
      );

      const byKey = new Map<string, PanSouItem>();
      const hitKeywords: string[] = [];
      let anyOk = false;
      let firstError = '';

      for (const { kw, res } of results) {
        if (!res.ok) {
          if (!firstError && res.error) firstError = res.error;
          continue;
        }
        anyOk = true;
        if (res.items.length > 0) hitKeywords.push(kw);
        for (const item of res.items) {
          const magHash = isValidMagnetUrl(item.url) ? extractMagnetInfoHash(item.url) : '';
          const dedupKey = magHash ? `mag:${magHash}` : item.url;
          const existing = byKey.get(dedupKey);
          if (!existing) {
            byKey.set(dedupKey, item);
          } else if (existing.valid !== 'ok' && item.valid === 'ok') {
            byKey.set(dedupKey, item);
          }
        }
      }

      return {
        ok: anyOk,
        items: Array.from(byKey.values()),
        error: anyOk ? undefined : firstError || 'PanSou 搜索失败',
        keywords,
        hitKeywords,
        tmdbAltTitles,
      };
    }

    /**
     * Multi-source resource search for MediaDetailModal & `/api/pansou`:
     * queries PanSou (115 / Aliyun shares + optional magnet) and Mikan (anime magnets)
     * in parallel with isolated timeouts, cross-source BTIH dedup, noise filtering, and share-cache isolation.
     */
    async searchDetailResourcesReal(params: {
      kw: string;
      tmdbId?: number;
      mediaType?: MediaType;
      alias?: string;
      includePansou?: boolean;
      includeMagnet?: boolean;
      includeMikan?: 'auto' | '1' | '0';
      forceRefresh?: boolean;
      showAll?: boolean;
    }): Promise<DetailResourceSearchResponse> {
      const kw = String(params.kw || '').trim();
      const tmdbId = Number(params.tmdbId || 0);
      const reqMediaType: MediaType = params.mediaType === 'movie' ? 'movie' : 'tv';
      const reqAlias = String(params.alias || '').trim();
      const includePansou = params.includePansou !== false;
      const includeMagnet = params.includeMagnet !== false;
      const includeMikan: 'auto' | '1' | '0' =
        params.includeMikan === '1' || params.includeMikan === '0' ? params.includeMikan : 'auto';
      const forceRefresh = Boolean(params.forceRefresh);
      const showAll = Boolean(params.showAll);

      const kwLower = kw.toLowerCase();
      const matchedSub = this.subs.find(
        (s) =>
          (tmdbId > 0 && s.tmdb_id === tmdbId && s.media_type === reqMediaType) ||
          (kwLower && (s.official || s.title).trim().toLowerCase() === kwLower)
      );
      const matchedRank = this.rankings.find(
        (r) =>
          (tmdbId > 0 && r.tmdb_id === tmdbId && r.media_type === reqMediaType) ||
          (kwLower && r.title.trim().toLowerCase() === kwLower)
      );
      const matchedLib = this.library.find(
        (l) =>
          (tmdbId > 0 && l.tmdb_id === tmdbId && l.media_type === reqMediaType) ||
          (kwLower && l.title.trim().toLowerCase() === kwLower)
      );

      const effectiveTmdbId = tmdbId > 0 ? tmdbId : matchedSub?.tmdb_id || matchedRank?.tmdb_id || matchedLib?.tmdb_id || 0;
      const effectiveMediaType: MediaType =
        tmdbId > 0 ? reqMediaType : matchedSub?.media_type || matchedRank?.media_type || matchedLib?.media_type || reqMediaType;
      const effectiveAlias = [reqAlias, matchedSub?.alias || '', matchedRank?.original_title || '']
        .filter(Boolean)
        .join(', ');
      const isBangumiSynthetic = effectiveTmdbId >= 800_000_000 && effectiveTmdbId < 900_000_000;

      const cls = classifyMediaCategory({
        mediaType: effectiveMediaType,
        genres: matchedSub?.genres || matchedRank?.genres,
        region: matchedSub?.region || matchedRank?.region,
        categoryOverride: matchedSub?.category_override,
        title: kw || matchedSub?.official || matchedSub?.title || matchedRank?.title || '',
        alias: effectiveAlias,
        overview: matchedSub?.overview || matchedRank?.overview,
      });
      const category: MediaCategory = isBangumiSynthetic
        ? '动漫'
        : matchedSub?.category_override || matchedLib?.category || cls.category;

      const hasPansou = Boolean(this.cfg.pansou_url.trim());
      const mikanBase = (this.cfg.mikan_base_url || MIKAN_DEFAULT_BASE_URL).trim();
      const hasMikan = Boolean(this.cfg.mikan_enable && mikanBase);

      const applyNoiseFilter = (list: PanSouItem[]): PanSouItem[] => {
        if (showAll) return list;
        const noise = `${this.cfg.exclude_words},${this.cfg.noise_words}`
          .split(/[,，]/)
          .map((w) => w.trim().toLowerCase())
          .filter(Boolean);
        if (noise.length === 0) return list;
        return list.filter((x) => !noise.some((w) => x.note.toLowerCase().includes(w)));
      };

      // Demo fallback ONLY when neither PanSou nor Mikan is configured
      if (!hasPansou && !hasMikan) {
        const demoItems = includePansou ? applyNoiseFilter(this.getPanSouCandidates(kw)) : [];
        return {
          items: demoItems,
          source: includePansou ? 'demo' : 'mikan',
          searched_keywords: kw ? [kw] : [],
          sources: {
            pansou: {
              enabled: false,
              queried: false,
              ok: true,
              count: demoItems.length,
              share_count: demoItems.length,
              magnet_count: 0,
              skipped_reason: includePansou ? '未配置 PanSou 地址（展示示例数据）' : '本次未请求 PanSou',
            },
            mikan: {
              enabled: false,
              queried: false,
              ok: true,
              count: 0,
              magnet_count: 0,
              skipped_reason: '未开启 Mikan 源',
            },
          },
          category,
        };
      }

      const shouldQueryPansou = includePansou && hasPansou && Boolean(kw);
      let shouldQueryMikan = false;
      let mikanSkippedReason: string | undefined;
      if (!kw) {
        mikanSkippedReason = '搜索关键词为空';
      } else if (includeMikan === '0') {
        mikanSkippedReason = '已关闭 Mikan 检索';
      } else if (!hasMikan) {
        mikanSkippedReason = '未开启 Mikan 源';
      } else if (includeMikan === '1') {
        shouldQueryMikan = true;
      } else if (category === '动漫') {
        shouldQueryMikan = true;
      } else {
        mikanSkippedReason = '非动漫条目（可点击手动检索 Mikan）';
      }

      const pansouMeta: DetailResourceSourceMeta = {
        enabled: hasPansou,
        queried: shouldQueryPansou,
        ok: true,
        count: 0,
        share_count: 0,
        magnet_count: 0,
        skipped_reason: shouldQueryPansou
          ? undefined
          : !includePansou
            ? '本次未请求 PanSou'
            : !hasPansou
              ? '未配置 PanSou 地址'
              : '搜索关键词为空',
      };

      const mikanMeta: DetailResourceSourceMeta = {
        enabled: hasMikan,
        queried: shouldQueryMikan,
        ok: true,
        count: 0,
        magnet_count: 0,
        skipped_reason: mikanSkippedReason,
      };

      const runPansou = async (): Promise<{ items: PanSouItem[]; keywords: string[] }> => {
        if (!shouldQueryPansou) return { items: [], keywords: [] };
        const cacheKey = `${kw}|${effectiveTmdbId}|${effectiveAlias}|mag=${includeMagnet ? 1 : 0}`;
        const cached = !forceRefresh ? this.getPanSouSearchCache(cacheKey, 5 * 60 * 1000) : null;
        if (cached && cached.checkedLinks) {
          pansouMeta.keywords = [kw];
          return { items: cached.items, keywords: [kw] };
        }
        const live = await this.searchPanSouMultiKeywords({
          primaryTitle: kw,
          alias: effectiveAlias,
          tmdbId: effectiveTmdbId,
          mediaType: effectiveMediaType,
          region: matchedSub?.region || matchedRank?.region,
          checkLinks: true,
          maxKeywords: 3,
          includeMagnet,
          magnetLimit: 30,
        });
        if (!live.ok) {
          pansouMeta.ok = false;
          pansouMeta.error = live.error || 'PanSou 搜索失败';
          return { items: [], keywords: live.keywords };
        }
        pansouMeta.keywords = live.keywords;
        this.setPanSouSearchCache(cacheKey, live.items, true, 120);
        // Write share-only subset to bare `kw` key so instant.ts / web-trial never gets polluted by magnets
        const shareOnly = live.items.filter((it) => !isMagnetCandidate(it));
        if (shareOnly.length > 0) {
          this.setPanSouSearchCache(kw, shareOnly, true, 60);
        }
        return { items: live.items, keywords: live.keywords };
      };

      const runMikan = async (): Promise<{ items: PanSouItem[]; keywords: string[] }> => {
        if (!shouldQueryMikan) return { items: [], keywords: [] };
        const mikanLimit = Math.max(
          10,
          Math.min(MIKAN_MAX_RESULTS_CAP, Number(this.cfg.mikan_max_results || MIKAN_DEFAULT_MAX_RESULTS))
        );
        const usedKws: string[] = [];
        const out: PanSouItem[] = [];
        const seenHashes = new Set<string>();
        const seenUrls = new Set<string>();
        let anyOk = false;
        let lastErr = '';

        const appendMikan = (items: PanSouItem[]) => {
          for (const item of items) {
            const hash = extractMagnetInfoHash(item.url);
            if (seenUrls.has(item.url) || (hash && seenHashes.has(hash))) continue;
            seenUrls.add(item.url);
            if (hash) seenHashes.add(hash);
            out.push({ ...item, source: 'mikan', link_type: 'magnet' });
          }
        };

        const boundBangumiId = matchedSub?.mikan_bangumi_id
          ? parseMikanBangumiIdInput(matchedSub.mikan_bangumi_id)
          : '';
        const selectedSgIds = String(matchedSub?.mikan_subgroup_ids || '')
          .split(/[,，\s]+/)
          .map((s) => s.trim())
          .filter((s) => /^\d{1,8}$/.test(s))
          .slice(0, 5);
        const selectedSgNames = splitAliasList(matchedSub?.mikan_subgroup_names || '');
        const sgMode = matchedSub?.mikan_subgroup_mode === 'only' ? 'only' : 'prefer';

        const runKeywordFallback = async () => {
          const cjkAlias = splitAliasList(effectiveAlias).find(
            (a) =>
              normalizeText(a) !== normalizeText(kw) &&
              /[\u4e00-\u9fff\u3040-\u30ff]/.test(a) &&
              a.length >= 2
          );
          for (let idx = 0; idx < 2; idx += 1) {
            const curKw = idx === 0 ? kw : cjkAlias;
            if (!curKw) break;
            if (idx === 1 && out.length >= 5) break;
            usedKws.push(curKw);
            const mkRes = await searchMikanReal({
              baseUrl: mikanBase,
              kw: curKw,
              limit: mikanLimit,
              proxyUrl: this.cfg.mikan_proxy,
              forceRefresh,
              timeoutMs: 8000,
              maxAttempts: 1,
            });
            if (!mkRes.ok) {
              lastErr = mkRes.error || 'Mikan 搜索失败';
              continue;
            }
            anyOk = true;
            const filteredItems =
              sgMode === 'only' && selectedSgNames.length > 0
                ? mkRes.items.filter((it) => {
                    const g = it.subgroup || extractFansubGroupFromTitle(it.note);
                    return matchPreferredSubgroup(g, it.note, selectedSgNames).matched;
                  })
                : mkRes.items;
            appendMikan(filteredItems);
          }
        };

        if (boundBangumiId) {
          if (selectedSgIds.length > 0) {
            for (let i = 0; i < selectedSgIds.length; i += 1) {
              const sgId = selectedSgIds[i];
              const sgName = selectedSgNames[i] || undefined;
              usedKws.push(`番组 #${boundBangumiId}${sgName ? ` (${sgName})` : ` (组#${sgId})`}`);
              const rssRes = await fetchMikanBangumiRssReal({
                baseUrl: mikanBase,
                bangumiId: boundBangumiId,
                subgroupId: sgId,
                subgroupName: sgName,
                limit: mikanLimit,
                proxyUrl: this.cfg.mikan_proxy,
                forceRefresh,
                timeoutMs: 8000,
                maxAttempts: 1,
              });
              if (!rssRes.ok) {
                lastErr = rssRes.error || 'Mikan 番组字幕组 RSS 失败';
                continue;
              }
              anyOk = true;
              appendMikan(rssRes.items);
            }
            if (sgMode === 'prefer') {
              const allRes = await fetchMikanBangumiRssReal({
                baseUrl: mikanBase,
                bangumiId: boundBangumiId,
                limit: mikanLimit,
                proxyUrl: this.cfg.mikan_proxy,
                forceRefresh,
                timeoutMs: 8000,
                maxAttempts: 1,
              });
              if (allRes.ok) {
                anyOk = true;
                appendMikan(allRes.items);
              }
            }
          } else {
            usedKws.push(`番组 #${boundBangumiId}`);
            const allRes = await fetchMikanBangumiRssReal({
              baseUrl: mikanBase,
              bangumiId: boundBangumiId,
              limit: mikanLimit,
              proxyUrl: this.cfg.mikan_proxy,
              forceRefresh,
              timeoutMs: 8000,
              maxAttempts: 1,
            });
            if (allRes.ok) {
              anyOk = true;
              const filteredItems =
                sgMode === 'only' && selectedSgNames.length > 0
                  ? allRes.items.filter((it) => {
                      const g = it.subgroup || extractFansubGroupFromTitle(it.note);
                      return matchPreferredSubgroup(g, it.note, selectedSgNames).matched;
                    })
                  : allRes.items;
              appendMikan(filteredItems);
            } else {
              lastErr = allRes.error || 'Mikan 番组 RSS 失败';
            }
          }
          if (!anyOk && sgMode === 'prefer') {
            await runKeywordFallback();
          }
        } else {
          await runKeywordFallback();
        }

        mikanMeta.keywords = usedKws;
        if (!anyOk && lastErr) {
          mikanMeta.ok = false;
          mikanMeta.error = lastErr;
        }
        return { items: out, keywords: usedKws };
      };

      const [psResult, mkResult] = await Promise.all([runPansou(), runMikan()]);

      // Cross-source merge & BTIH dedup: keep Mikan entry when PanSou magnet shares exact 40-char BTIH
      const mikanHashes = new Set<string>();
      for (const mk of mkResult.items) {
        const h = extractMagnetInfoHash(mk.url);
        if (h) mikanHashes.add(h);
      }

      const dedupedPansou: PanSouItem[] = [];
      for (const ps of psResult.items) {
        if (isMagnetCandidate(ps)) {
          const h = extractMagnetInfoHash(ps.url);
          if (h && mikanHashes.has(h)) continue;
        }
        dedupedPansou.push(ps);
      }

      const bucketOrder = (it: PanSouItem): number => {
        const isMag = isMagnetCandidate(it);
        if (!isMag) {
          if (it.valid === 'dead') return 5;
          if (it.valid === 'ok') return it.cloud === '115' ? 0 : 1;
          return it.cloud === '115' ? 2 : 3;
        }
        return resolveCandidateSource(it) === 'mikan' ? 4 : 4.5;
      };

      const mergedRaw = [...dedupedPansou, ...mkResult.items];
      mergedRaw.sort((a, b) => bucketOrder(a) - bucketOrder(b));

      const filtered = applyNoiseFilter(mergedRaw);

      let psShareCount = 0;
      let psMagCount = 0;
      let mkMagCount = 0;
      for (const it of filtered) {
        if (resolveCandidateSource(it) === 'mikan') {
          mkMagCount += 1;
        } else if (isMagnetCandidate(it)) {
          psMagCount += 1;
        } else {
          psShareCount += 1;
        }
      }

      pansouMeta.share_count = psShareCount;
      pansouMeta.magnet_count = psMagCount;
      pansouMeta.count = psShareCount + psMagCount;
      mikanMeta.magnet_count = mkMagCount;
      mikanMeta.count = mkMagCount;

      const searchedKeywords: string[] = [];
      for (const k of [...psResult.keywords, ...mkResult.keywords]) {
        if (k && !searchedKeywords.includes(k)) searchedKeywords.push(k);
      }
      if (searchedKeywords.length === 0 && kw) searchedKeywords.push(kw);

      const responseSource: DetailResourceSearchResponse['source'] =
        shouldQueryPansou && shouldQueryMikan
          ? 'mixed'
          : shouldQueryMikan
            ? 'mikan'
            : 'pansou';

      return {
        items: filtered,
        source: responseSource,
        searched_keywords: searchedKeywords,
        sources: {
          pansou: pansouMeta,
          mikan: mikanMeta,
        },
        category,
      };
    }

    /**
     * Returns true if a TV subscription is still airing/ongoing according to TMDB status.
     * Ongoing shows must stay `active` even when `missing_eps === 0` so future episodes are tracked.
     */
    isOngoingSeries(sub: Subscription): boolean {
      if (sub.media_type !== 'tv') return false;
      return isOngoingTmdbStatus(sub.tmdb_status);
    }

    /**
     * Removes any active suspect record for `subId` and optionally resets `skip_rounds` / `miss_rounds`
     * on the linked subscription so scheduled `runSkipWatchReal` does not resurrect a cleared suspect.
     */
    clearSubscriptionSuspect(subId: number, resetRounds = true): void {
      if (!subId) return;
      this.suspects = this.suspects.filter((sp) => sp.sub_id !== subId);
      if (resetRounds) {
        const target = this.subs.find((s) => s.id === subId);
        if (target) {
          target.skip_rounds = 0;
          target.miss_rounds = 0;
        }
      }
    }

    /**
     * Computes the authoritative real deduplicated episode count for a subscription from the
     * local STRM archive directory (excluding temporary instant-ingest folders like `_temp`).
     */
    getRealLocalArchivedCounts(
      sub: Pick<Subscription, 'tmdb_id' | 'title' | 'official' | 'alias' | 'year' | 'media_type'>
    ) {
      if (!this.cfg.strm_enable || !this.cfg.strm_dir?.trim()) {
        return null;
      }
      const skipDirs = ['_temp'];
      const customTemp = (this.cfg.instant_temp_subdir || '').trim();
      if (customTemp && !skipDirs.includes(customTemp)) skipDirs.push(customTemp);
      const local = countLocalArchivedEpisodesForShow({
        strmRoot: this.cfg.strm_dir,
        tmdbId: sub.tmdb_id,
        title: sub.title,
        official: sub.official,
        alias: sub.alias,
        year: sub.year,
        mediaType: sub.media_type,
        skipTopDirs: skipDirs,
      });
      return local.foundDir ? local : null;
    }

    /**
     * Reconciles a single subscription's `have_eps`, `special_eps`, `missing_eps`, and completion state
     * against real deduplicated local archive files on disk.
     */
    reconcileSubscriptionCountsFromLocalDisk(sub: Subscription): {
      updated: boolean;
      reopened: boolean;
      localFound: boolean;
    } {
      const local = this.getRealLocalArchivedCounts(sub);
      if (!local) return { updated: false, reopened: false, localFound: false };

      const effTotal = sub.media_type === 'movie' ? Math.max(1, sub.total_eps) : sub.total_eps;
      const nextHave = local.regularCount;
      const nextSpecial = local.specialCount;
      const nextMissing = effTotal > 0 ? Math.max(0, effTotal - nextHave) : 0;

      const prevStatus = sub.status;
      const prevState = sub.state;
      const prevStateDetail = sub.state_detail;

      const changed =
        sub.have_eps !== nextHave ||
        sub.special_eps !== nextSpecial ||
        sub.missing_eps !== nextMissing ||
        (nextMissing > 0 && (sub.status === 'done' || sub.state === 'complete'));

      sub.have_eps = nextHave;
      sub.special_eps = nextSpecial;
      sub.missing_eps = nextMissing;
      const pol = this.applyCompletionPolicy(sub);
      const stateChanged =
        prevStatus !== sub.status ||
        prevState !== sub.state ||
        prevStateDetail !== sub.state_detail ||
        Boolean(pol.removed);
      return {
        updated: changed || stateChanged || Boolean(pol.reopened),
        reopened: Boolean(pol.reopened),
        localFound: true,
      };
    }

    /**
     * Self-heals stock subscriptions on startup or manual sync when persisted `have_eps`
     * was inflated above the real deduplicated files on disk (e.g. 40 STRM files marked 60/60 done).
     */
    reconcileAllSubscriptionsRealCounts(opts?: { silent?: boolean }): { corrected: number; reopened: number } {
      if (!this.cfg.strm_enable || !this.cfg.strm_dir?.trim()) {
        return { corrected: 0, reopened: 0 };
      }
      let corrected = 0;
      let reopened = 0;
      const correctedTitles: string[] = [];
      for (const sub of this.subs.slice()) {
        const prevHave = sub.have_eps;
        const prevStatus = sub.status;
        const res = this.reconcileSubscriptionCountsFromLocalDisk(sub);
        if (res.updated) {
          corrected += 1;
          if (res.reopened) reopened += 1;
          if (prevHave !== sub.have_eps || prevStatus !== sub.status) {
            correctedTitles.push(
              `《${sub.official || sub.title}》(${prevHave}→${sub.have_eps}/${sub.total_eps}${res.reopened ? '，已恢复追更' : ''})`
            );
          }
        }
      }
      if (corrected > 0) {
        if (!opts?.silent && correctedTitles.length > 0) {
          this.addLog(
            'INFO',
            '真实集数校准',
            `已按本地去重 STRM 实盘校准 ${corrected} 条订阅（恢复追更 ${reopened} 条）：${correctedTitles.slice(0, 6).join('、')}`
          );
        }
        this.persist();
      }
      return { corrected, reopened };
    }

    /**
     * Applies completion & `done_action` policy when a subscription reaches `missing_eps === 0`.
     */
    applyCompletionPolicy(sub: Subscription): { removed: boolean; reopened?: boolean } {
      if (sub.missing_eps > 0) {
        let reopened = false;
        const wasAutoStoppedOnComplete =
          sub.status === 'paused' &&
          sub.state === 'complete' &&
          (sub.state_detail || '').includes('已完结');
        if (sub.status === 'done' || wasAutoStoppedOnComplete) {
          sub.status = 'active';
          reopened = true;
        }
        sub.upgrade_graduated = false;
        sub.upgrade_graduated_reason = undefined;
        sub.completed_at = undefined;
        sub.state = 'tracking';
        if (sub.status === 'active') {
          sub.state_detail =
            sub.media_type === 'movie'
              ? '追更中 · 待入库'
              : `追更中 · 缺 ${sub.missing_eps} 集`;
        } else {
          sub.state_detail =
            sub.media_type === 'movie'
              ? '已暂停 · 待入库'
              : `已暂停 · 缺 ${sub.missing_eps} 集`;
          this.clearSubscriptionSuspect(sub.id, true);
        }
        return { removed: false, reopened };
      }

      if (this.isOngoingSeries(sub)) {
        sub.upgrade_graduated = false;
        sub.upgrade_graduated_reason = undefined;
        sub.completed_at = undefined;
        sub.state = 'tracking';
        if (sub.status === 'paused') {
          sub.state_detail = `已暂停 · 连载已追平 (${sub.have_eps}/${sub.total_eps})`;
          this.clearSubscriptionSuspect(sub.id, true);
        } else {
          sub.status = 'active';
          sub.state_detail = `连载中 · 已追平 (${sub.have_eps}/${sub.total_eps})`;
        }
        return { removed: false };
      }

      sub.state = 'complete';
      this.clearSubscriptionSuspect(sub.id, true);
      if (sub.status === 'paused') {
        if ((sub.state_detail || '').includes('已完结')) {
          sub.state_detail =
            sub.media_type === 'movie'
              ? '已完结 · 停止轮询'
              : `已完结 · 停止轮询 (${sub.have_eps}/${sub.total_eps})`;
        } else {
          sub.state_detail =
            sub.media_type === 'movie'
              ? '已暂停 · 已入库'
              : `已暂停 · 已齐 ${sub.have_eps}/${sub.total_eps} 集`;
        }
        return { removed: false };
      }
      if (sub.status !== 'active') {
        if (sub.status === 'done' && this.cfg.done_action === 'keep') {
          if (!sub.completed_at || sub.completed_at <= 0) {
            sub.completed_at = nowSec();
          }
          this.evaluateAndApplySubscriptionGraduation(sub);
        }
        sub.state_detail =
          sub.media_type === 'movie'
            ? this.cfg.done_action === 'keep'
              ? sub.upgrade_graduated
                ? '已入库 · 画质已毕业'
                : '已入库 · 长周期洗版'
              : '已入库 · 电影齐集'
            : sub.upgrade_graduated && this.cfg.done_action === 'keep'
              ? `已齐 ${sub.have_eps}/${sub.total_eps} 集 · 已毕业`
              : `已齐 ${sub.have_eps}/${sub.total_eps} 集`;
        return { removed: false };
      }

      if (this.cfg.done_action === 'remove') {
        const idx = this.subs.findIndex((s) => s.id === sub.id);
        if (idx >= 0) {
          this.subs.splice(idx, 1);
          this.markOrphanedReferences(sub.id);
          this.addLog(
            'INFO',
            '完结自动移除',
            `《${sub.official || sub.title}》已完结齐集（${sub.have_eps}/${sub.total_eps}），按策略自动移出订阅列表`
          );
          return { removed: true };
        }
      } else if (this.cfg.done_action === 'stop') {
        sub.status = 'paused';
        sub.state_detail =
          sub.media_type === 'movie'
            ? '已完结 · 停止轮询'
            : `已完结 · 停止轮询 (${sub.have_eps}/${sub.total_eps})`;
      } else {
        sub.status = 'done';
        if (!sub.completed_at || sub.completed_at <= 0) {
          sub.completed_at = nowSec();
        }
        this.evaluateAndApplySubscriptionGraduation(sub);
        sub.state_detail =
          sub.media_type === 'movie'
            ? sub.upgrade_graduated
              ? '已入库 · 画质已毕业'
              : '已入库 · 长周期洗版'
            : sub.upgrade_graduated
              ? `已齐 ${sub.have_eps}/${sub.total_eps} 集 · 已毕业`
              : `已齐 ${sub.have_eps}/${sub.total_eps} 集`;
      }
      return { removed: false };
    }

    private applyEpisodeScheduleSummary(
      sub: Subscription,
      episodes: Array<{
        season_number: number;
        episode_number: number;
        air_date: string;
        name?: string;
        still_path?: string;
      }>,
      replaceAllSeasons: boolean
    ): void {
      const todayYmd = getShanghaiYmd();
      const windowFrom = addYmdDays(todayYmd, -30);
      const windowTo = addYmdDays(todayYmd, 90);
      const validEps = episodes.filter((e) => isValidYmd(e.air_date));
      const cachedRows = validEps.filter((e) => e.air_date >= windowFrom && e.air_date <= windowTo);

      if (replaceAllSeasons) {
        this.db.replaceAllEpisodeScheduleForShow(
          sub.tmdb_id,
          sub.media_type,
          cachedRows.map((e) => ({
            season_number: e.season_number,
            episode_number: e.episode_number,
            air_date: e.air_date,
            title: e.name || '',
            still_path: e.still_path || '',
          }))
        );
      } else if (cachedRows.length > 0) {
        const bySeason = new Map<number, typeof cachedRows>();
        for (const r of cachedRows) {
          const list = bySeason.get(r.season_number) || [];
          list.push(r);
          bySeason.set(r.season_number, list);
        }
        for (const [sn, rows] of bySeason.entries()) {
          this.db.upsertEpisodeScheduleRows(
            sub.tmdb_id,
            sub.media_type,
            sn,
            rows.map((e) => ({
              episode_number: e.episode_number,
              air_date: e.air_date,
              title: e.name || '',
              still_path: e.still_path || '',
            }))
          );
        }
      }

      const cadence = inferAirCadenceDays(validEps.map((e) => e.air_date));
      if (cadence && cadence > 0) {
        sub.air_cadence_days = cadence;
      }

      // Fill last_air_date / next_air_date from episode schedule if missing or more accurate
      const sorted = validEps.slice().sort((a, b) => {
        if (a.air_date !== b.air_date) return a.air_date.localeCompare(b.air_date);
        if (a.season_number !== b.season_number) return a.season_number - b.season_number;
        return a.episode_number - b.episode_number;
      });
      const aired = sorted.filter((e) => e.air_date <= todayYmd);
      const upcoming = sorted.filter((e) => e.air_date > todayYmd);
      if (aired.length > 0) {
        const latestAired = aired[aired.length - 1];
        if (!sub.last_air_date || latestAired.air_date >= sub.last_air_date) {
          sub.last_air_date = latestAired.air_date;
        }
      }
      if (!sub.next_air_date && upcoming.length > 0) {
        const nextEp = upcoming[0];
        sub.next_air_date = nextEp.air_date;
        sub.next_air_ep = formatEpisodeCode(nextEp.season_number, nextEp.episode_number);
      }
    }

    getLastTmdbRefreshSec(subId: number): number {
      const ms = this.tmdbStatusRefreshAt.get(subId) || 0;
      return ms > 0 ? Math.floor(ms / 1000) : 0;
    }

    refreshSubscriptionPollingTier(sub: Subscription, nowSecOverride?: number): PollingTierDecision {
      const now = nowSecOverride ?? nowSec();
      const decision = evaluateSubscriptionPollingTier({
        sub,
        pollIntervalMin: this.cfg.poll_interval_min || 30,
        nowSec: now,
        lastTmdbRefreshSec: this.getLastTmdbRefreshSec(sub.id),
        smartPollingEnabled: this.cfg.smart_polling_enable !== false,
      });
      sub.polling_tier = decision.tier;
      sub.next_poll_due_at = decision.nextPollDueAt;
      return decision;
    }

    refreshAllSubscriptionPollingTiers(nowSecOverride?: number): void {
      const now = nowSecOverride ?? nowSec();
      for (const sub of this.subs) {
        if (sub.status === 'active') {
          this.refreshSubscriptionPollingTier(sub, now);
        } else {
          sub.polling_tier = undefined;
        }
      }
    }

    async refreshSubscriptionScheduleCacheReal(
      sub: Subscription,
      opts?: { force?: boolean; nowSecOverride?: number }
    ): Promise<{ ok: boolean; updated: boolean; cachedCount: number; attempted?: boolean }> {
      if (
        !this.secrets.tmdb_api_key.trim() ||
        !sub.tmdb_id ||
        sub.tmdb_id <= 0 ||
        isSyntheticExternalId(sub.tmdb_id) ||
        sub.tmdb_id >= 9000000
      ) {
        return { ok: false, updated: false, cachedCount: 0, attempted: false };
      }

      const now = opts?.nowSecOverride ?? nowSec();
      const targetSeason = resolveTargetSeasonForSchedule(sub, now);
      const cacheKey = getScheduleCacheKey(sub, targetSeason);
      const dbUpdatedAt =
        targetSeason === undefined
          ? this.db.getEpisodeScheduleUpdatedAt(sub.tmdb_id, sub.media_type)
          : this.db.getEpisodeScheduleUpdatedAt(sub.tmdb_id, sub.media_type, targetSeason);
      const memCheckedAt = this.scheduleCacheCheckedAt.get(cacheKey) || 0;
      const lastChecked = Math.max(dbUpdatedAt, memCheckedAt);
      if (!opts?.force && lastChecked > 0 && now - lastChecked < SCHEDULE_CACHE_TTL_SEC) {
        return { ok: true, updated: false, cachedCount: 0, attempted: false };
      }
      const lastFailed = this.scheduleCacheFailedAt.get(cacheKey) || 0;
      if (!opts?.force && lastFailed > 0 && now - lastFailed < SCHEDULE_CACHE_FAIL_COOLDOWN_SEC) {
        return { ok: false, updated: false, cachedCount: 0, attempted: false };
      }

      if (sub.media_type === 'movie') {
        const dig = await fetchTmdbMovieDigitalReleaseDate({
          base: this.cfg.tmdb_base,
          apiKey: this.secrets.tmdb_api_key,
          tmdbId: sub.tmdb_id,
          fallbackReleaseDate: sub.next_air_date || sub.last_air_date,
        });
        if (dig.ok && dig.releaseDate && isValidYmd(dig.releaseDate)) {
          sub.next_air_date = dig.releaseDate;
          sub.next_air_ep = dig.isDigital ? '流媒体上线' : '电影上映';
          this.db.upsertEpisodeScheduleRows(
            sub.tmdb_id,
            'movie',
            0,
            [
              {
                episode_number: 1,
                air_date: dig.releaseDate,
                title: dig.isDigital ? '流媒体上线' : '院线上映',
              },
            ],
            now
          );
          this.scheduleCacheCheckedAt.set(cacheKey, now);
          this.scheduleCacheFailedAt.delete(cacheKey);
          return { ok: true, updated: true, cachedCount: 1, attempted: true };
        }
        if (dig.ok) {
          this.scheduleCacheCheckedAt.set(cacheKey, now);
          this.scheduleCacheFailedAt.delete(cacheKey);
          return { ok: true, updated: false, cachedCount: 0, attempted: true };
        }
        this.scheduleCacheFailedAt.set(cacheKey, now);
        return { ok: false, updated: false, cachedCount: 0, attempted: true };
      }

      // TV series with bound Episode Group -> map directly from episode group detail
      if ((sub.tmdb_episode_group_id || '').trim()) {
        const eg = await fetchTmdbEpisodeGroupDetail({
          base: this.cfg.tmdb_base,
          apiKey: this.secrets.tmdb_api_key,
          groupId: sub.tmdb_episode_group_id!,
        });
        if (eg.ok && eg.episodes && eg.episodes.length > 0) {
          this.applyEpisodeScheduleSummary(sub, eg.episodes, true);
          this.scheduleCacheCheckedAt.set(cacheKey, now);
          this.scheduleCacheFailedAt.delete(cacheKey);
          return { ok: true, updated: true, cachedCount: eg.episodes.length, attempted: true };
        }
        if (eg.ok) {
          this.scheduleCacheCheckedAt.set(cacheKey, now);
          this.scheduleCacheFailedAt.delete(cacheKey);
          return { ok: true, updated: false, cachedCount: 0, attempted: true };
        }
        this.scheduleCacheFailedAt.set(cacheKey, now);
        return { ok: false, updated: false, cachedCount: 0, attempted: true };
      }

      const seasonRes = await fetchTmdbSeasonEpisodes({
        base: this.cfg.tmdb_base,
        apiKey: this.secrets.tmdb_api_key,
        tmdbId: sub.tmdb_id,
        seasonNumber: targetSeason ?? 1,
      });
      if (!seasonRes.ok) {
        this.scheduleCacheFailedAt.set(cacheKey, now);
        return { ok: false, updated: false, cachedCount: 0, attempted: true };
      }
      this.applyEpisodeScheduleSummary(sub, seasonRes.episodes, false);
      this.scheduleCacheCheckedAt.set(cacheKey, now);
      this.scheduleCacheFailedAt.delete(cacheKey);
      return { ok: true, updated: true, cachedCount: seasonRes.episodes.length, attempted: true };
    }

    getScheduleCacheCoverage(nowSecOverride?: number): ScheduleCacheCoverage {
      const now = nowSecOverride ?? nowSec();
      const { bySeason, byShow } = this.db.getEpisodeScheduleUpdatedAtMap();
      let totalActive = 0;
      let eligibleActive = 0;
      let cachedShows = 0;
      let freshShows = 0;
      let dueShows = 0;

      for (const sub of this.subs) {
        if (sub.status !== 'active') continue;
        totalActive += 1;
        if (!isScheduleCacheEligibleSub(sub)) continue;
        eligibleActive += 1;

        const targetSeason = resolveTargetSeasonForSchedule(sub, now);
        const cacheKey = getScheduleCacheKey(sub, targetSeason);
        const dbTs =
          targetSeason === undefined
            ? byShow.get(`${sub.media_type}:${sub.tmdb_id}`) || 0
            : bySeason.get(`${sub.media_type}:${sub.tmdb_id}:${targetSeason}`) || 0;
        if (dbTs > 0) cachedShows += 1;

        const checkedAt = Math.max(dbTs, this.scheduleCacheCheckedAt.get(cacheKey) || 0);
        const isFresh = checkedAt > 0 && now - checkedAt < SCHEDULE_CACHE_TTL_SEC;
        if (isFresh) {
          freshShows += 1;
        } else {
          const failedAt = this.scheduleCacheFailedAt.get(cacheKey) || 0;
          const inFailCooldown = failedAt > 0 && now - failedAt < SCHEDULE_CACHE_FAIL_COOLDOWN_SEC;
          if (!inFailCooldown) {
            dueShows += 1;
          }
        }
      }

      return {
        totalActive,
        eligibleActive,
        cachedShows,
        freshShows,
        missingOrStaleShows: Math.max(0, eligibleActive - freshShows),
        dueShows,
      };
    }

    isScheduleRefreshRunning(): boolean {
      return this.scheduleRefreshInFlight !== null;
    }

    getScheduleRefreshState(): {
      running: boolean;
      lastRefreshedShows: number;
      lastRefreshAt: number;
    } {
      return {
        running: this.scheduleRefreshInFlight !== null,
        lastRefreshedShows: this.scheduleRefreshLastRefreshedShows,
        lastRefreshAt: this.scheduleRefreshLastAt,
      };
    }

    resetScheduleRefreshStateForTest(): void {
      this.scheduleCacheCheckedAt.clear();
      this.scheduleCacheFailedAt.clear();
      this.scheduleRefreshInFlight = null;
      this.scheduleRefreshLastRefreshedShows = 0;
      this.scheduleRefreshLastAt = 0;
    }

    runScheduleWarmBatch(opts?: {
      force?: boolean;
      maxSubs?: number;
      nowSecOverride?: number;
    }): Promise<ScheduleWarmBatchResult> {
      if (this.scheduleRefreshInFlight) {
        return this.scheduleRefreshInFlight;
      }

      const force = Boolean(opts?.force);
      const maxSubs = Math.max(1, Math.min(30, opts?.maxSubs ?? SCHEDULE_WARM_DEFAULT_MAX_SUBS));
      const now = opts?.nowSecOverride ?? nowSec();

      const task = (async (): Promise<ScheduleWarmBatchResult> => {
        // Yield once so non-blocking callers (e.g. GET /api/calendar) return immediately
        await Promise.resolve();
        if (!this.secrets.tmdb_api_key.trim()) {
          return {
            attempted: 0,
            refreshed: 0,
            failed: 0,
            coverage: this.getScheduleCacheCoverage(opts?.nowSecOverride),
          };
        }

        const { bySeason, byShow } = this.db.getEpisodeScheduleUpdatedAtMap();
        const todayYmd = getShanghaiYmd(now * 1000);
        const smartEnabled = this.cfg.smart_polling_enable !== false;
        const pollMin = this.cfg.poll_interval_min || 30;

        interface Candidate {
          sub: Subscription;
          bucket: number;
          tierRank: number;
          checkedAt: number;
          lastPollAt: number;
        }
        const candidates: Candidate[] = [];

        for (const sub of this.subs) {
          if (!isScheduleCacheEligibleSub(sub)) continue;
          const targetSeason = resolveTargetSeasonForSchedule(sub, now);
          const cacheKey = getScheduleCacheKey(sub, targetSeason);
          const dbTs =
            targetSeason === undefined
              ? byShow.get(`${sub.media_type}:${sub.tmdb_id}`) || 0
              : bySeason.get(`${sub.media_type}:${sub.tmdb_id}:${targetSeason}`) || 0;
          const checkedAt = Math.max(dbTs, this.scheduleCacheCheckedAt.get(cacheKey) || 0);
          const isFresh = checkedAt > 0 && now - checkedAt < SCHEDULE_CACHE_TTL_SEC;
          const failedAt = this.scheduleCacheFailedAt.get(cacheKey) || 0;
          const inFailCooldown = failedAt > 0 && now - failedAt < SCHEDULE_CACHE_FAIL_COOLDOWN_SEC;

          if (!force && (isFresh || inFailCooldown)) continue;

          const tierDec = evaluateSubscriptionPollingTier({
            sub,
            pollIntervalMin: pollMin,
            nowSec: now,
            todayYmd,
            lastTmdbRefreshSec: this.getLastTmdbRefreshSec(sub.id),
            smartPollingEnabled: smartEnabled,
          });
          sub.polling_tier = tierDec.tier;
          sub.next_poll_due_at = tierDec.nextPollDueAt;

          const isHot = tierDec.tier === 'T1' || tierDec.tier === 'T2';
          const isMissing = checkedAt <= 0;
          // Prioritize T1/T2 uncached -> other uncached (prevents cold-start starvation) -> T1/T2 stale -> other stale
          const bucket = isMissing ? (isHot ? 0 : 1) : isHot ? 2 : 3;

          candidates.push({
            sub,
            bucket,
            tierRank: TIER_PRIORITY_RANK[tierDec.tier] ?? 9,
            checkedAt,
            lastPollAt: Number(sub.last_poll_at || 0),
          });
        }

        candidates.sort((a, b) => {
          if (a.bucket !== b.bucket) return a.bucket - b.bucket;
          if (a.tierRank !== b.tierRank) return a.tierRank - b.tierRank;
          if (a.checkedAt !== b.checkedAt) return a.checkedAt - b.checkedAt;
          if (a.lastPollAt !== b.lastPollAt) return a.lastPollAt - b.lastPollAt;
          return a.sub.id - b.sub.id;
        });

        let attempted = 0;
        let refreshed = 0;
        let failed = 0;

        for (const item of candidates) {
          if (attempted >= maxSubs) break;
          try {
            const res = await this.refreshSubscriptionScheduleCacheReal(item.sub, {
              force,
              nowSecOverride: opts?.nowSecOverride,
            });
            const didAttempt = res.attempted ?? (res.updated || !res.ok);
            if (didAttempt) attempted += 1;
            if (res.updated) {
              this.refreshSubscriptionPollingTier(item.sub, opts?.nowSecOverride);
              refreshed += 1;
            } else if (!res.ok && didAttempt) {
              failed += 1;
            }
          } catch (err) {
            attempted += 1;
            failed += 1;
            console.warn(
              `[CloudSub:calendar] 预热订阅 #${item.sub.id} (${item.sub.official || item.sub.title}) 排期异常:`,
              err
            );
          }
        }

        if (refreshed > 0) {
          // Prune very old cache entries (> 60 days old)
          this.db.pruneOldEpisodeScheduleRows(addYmdDays(getShanghaiYmd(now * 1000), -60));
          this.persist();
        }
        if (attempted > 0 || force) {
          this.scheduleRefreshLastRefreshedShows = refreshed;
          this.scheduleRefreshLastAt = now;
        }

        return {
          attempted,
          refreshed,
          failed,
          coverage: this.getScheduleCacheCoverage(opts?.nowSecOverride),
        };
      })();

      this.scheduleRefreshInFlight = task;
      task.finally(() => {
        if (this.scheduleRefreshInFlight === task) {
          this.scheduleRefreshInFlight = null;
        }
      });
      return task;
    }

    triggerBackgroundScheduleRefresh(opts?: {
      force?: boolean;
      maxSubs?: number;
      nowSecOverride?: number;
    }): ScheduleRefreshTriggerResult {
      if (!this.secrets.tmdb_api_key.trim()) {
        return { queued: false, running: false, reason: 'no_tmdb_key' };
      }
      if (this.scheduleRefreshInFlight !== null) {
        return { queued: false, running: true, reason: 'already_running' };
      }
      if (!opts?.force) {
        const cov = this.getScheduleCacheCoverage(opts?.nowSecOverride);
        if (cov.dueShows <= 0) {
          return { queued: false, running: false, reason: 'up_to_date' };
        }
      }
      const task = this.runScheduleWarmBatch(opts);
      task.catch((err) => {
        console.warn('[CloudSub:calendar] 后台排期刷新异常:', err);
      });
      return { queued: true, running: true, reason: 'queued' };
    }

    async refreshStaleScheduleCachesReal(opts?: {
      force?: boolean;
      maxSubs?: number;
      nowSecOverride?: number;
    }): Promise<number> {
      const res = await this.runScheduleWarmBatch(opts);
      return res.refreshed;
    }

    buildCalendarPayload(params?: {
      fromYmd?: string;
      toYmd?: string;
      statusFilter?: 'all' | 'unarchived';
      categoryFilter?: MediaCategory | 'all';
      nowSecOverride?: number;
    }): BuildCalendarResult {
      const now = params?.nowSecOverride ?? nowSec();
      const todayYmd = getShanghaiYmd(now * 1000);
      const fromYmd =
        params?.fromYmd && isValidYmd(params.fromYmd) ? params.fromYmd : addYmdDays(todayYmd, -3);
      const toYmd =
        params?.toYmd && isValidYmd(params.toYmd) ? params.toYmd : addYmdDays(todayYmd, 10);

      const rows = this.db.listEpisodeScheduleRows({ fromYmd, toYmd });
      return buildSubscriptionCalendar({
        subs: this.subs,
        scheduleRows: rows,
        library: this.library,
        categoryDirs: this.cfg.category_dirs,
        pollIntervalMin: this.cfg.poll_interval_min || 30,
        smartPollingEnabled: this.cfg.smart_polling_enable !== false,
        fromYmd,
        toYmd,
        todayYmd,
        nowSec: now,
        statusFilter: params?.statusFilter || 'all',
        categoryFilter: params?.categoryFilter || 'all',
        getLocalArchivedKeys: (sub) => {
          const local = this.getRealLocalArchivedCounts(sub);
          return local ? new Set(local.regularKeys) : null;
        },
      });
    }

    buildCalendarIcs(params?: { fromYmd?: string; toYmd?: string; nowSecOverride?: number }): string {
      const now = params?.nowSecOverride ?? nowSec();
      const todayYmd = getShanghaiYmd(now * 1000);
      const fromYmd =
        params?.fromYmd && isValidYmd(params.fromYmd) ? params.fromYmd : addYmdDays(todayYmd, -14);
      const toYmd =
        params?.toYmd && isValidYmd(params.toYmd) ? params.toYmd : addYmdDays(todayYmd, 60);
      const payload = this.buildCalendarPayload({ fromYmd, toYmd, nowSecOverride: now });
      return buildCalendarIcsFeed(payload.items, { nowMs: now * 1000 });
    }

    // =========================================================================
    // B2: Quality Ceiling & Graduation Evaluation
    // =========================================================================

    getEffectiveQualityCeilingForSub(sub: Subscription): {
      category: MediaCategory;
      ceiling: QualityCeiling;
    } {
      const cls = classifyMediaCategory({
        mediaType: sub.media_type,
        genres: sub.genres,
        region: sub.region,
        categoryDirs: this.cfg.category_dirs,
        categoryOverride: sub.category_override,
        title: sub.official || sub.title,
        alias: sub.alias,
        overview: sub.overview,
      });
      const ceiling = resolveEffectiveQualityCeiling({
        subCeiling: sub.quality_ceiling,
        category: cls.category,
        defaults: this.cfg.quality_ceiling_defaults,
      });
      return { category: cls.category, ceiling };
    }

    evaluateAndApplySubscriptionGraduation(
      sub: Subscription,
      opts?: { nowSec?: number; preserveManual?: boolean }
    ): GraduationEvalResult {
      const now = opts?.nowSec ?? nowSec();
      const { ceiling } = this.getEffectiveQualityCeilingForSub(sub);
      const local = this.getRealLocalArchivedCounts(sub);
      const libMatch = this.library.find(
        (l) => l.tmdb_id === sub.tmdb_id && l.media_type === sub.media_type
      );

      if (sub.status === 'done' && sub.missing_eps === 0 && !sub.completed_at) {
        sub.completed_at = now;
      }

      const evalRes = evaluateSubscriptionGraduation({
        mediaType: sub.media_type,
        status: sub.status,
        isOngoing: this.isOngoingSeries(sub),
        haveEps: sub.have_eps,
        totalEps: sub.total_eps,
        missingEps: sub.missing_eps,
        subCeiling: sub.quality_ceiling,
        effectiveCeiling: ceiling,
        doneAction: this.cfg.done_action,
        doneUpgradeMaxDays: Number(this.cfg.done_upgrade_max_days ?? 180),
        completedAt: sub.completed_at,
        nowSec: now,
        localEpisodeProfiles: local?.regularProfiles,
        libraryQualityText: libMatch?.quality,
      });

      sub.upgrade_reached_eps = evalRes.reachedCount;
      sub.upgrade_total_eps = evalRes.totalCount;

      const isManualGraduated =
        Boolean(opts?.preserveManual) &&
        Boolean(sub.upgrade_graduated) &&
        Boolean(sub.upgrade_graduated_reason?.includes('手动标记'));

      if (!evalRes.eligible) {
        if (!isManualGraduated) {
          sub.upgrade_graduated = false;
          sub.upgrade_graduated_reason = undefined;
        }
        return evalRes;
      }

      if (isManualGraduated) {
        return { ...evalRes, graduated: true, graduatedReason: sub.upgrade_graduated_reason || '用户手动标记画质毕业' };
      }

      sub.upgrade_graduated = evalRes.graduated;
      sub.upgrade_graduated_reason = evalRes.graduated ? evalRes.graduatedReason : undefined;
      return evalRes;
    }

    recomputeAllDoneGraduations(opts?: { silent?: boolean; nowSec?: number }): {
      checked: number;
      graduated: number;
      reopened: number;
    } {
      const now = opts?.nowSec ?? nowSec();
      let checked = 0;
      let graduated = 0;
      let reopened = 0;

      for (const sub of this.subs) {
        if (sub.status !== 'done') continue;
        checked += 1;
        const wasGraduated = Boolean(sub.upgrade_graduated);
        const res = this.evaluateAndApplySubscriptionGraduation(sub, {
          nowSec: now,
          preserveManual: false,
        });
        if (res.graduated) {
          graduated += 1;
          if (!wasGraduated) {
            sub.state_detail =
              sub.media_type === 'movie'
                ? '已入库 · 画质已毕业'
                : `已齐 ${sub.have_eps}/${sub.total_eps} 集 · 已毕业`;
          }
        } else if (wasGraduated) {
          reopened += 1;
          sub.state_detail =
            sub.media_type === 'movie'
              ? '已入库 · 长周期洗版'
              : `已齐 ${sub.have_eps}/${sub.total_eps} 集`;
        }
      }

      if (!opts?.silent && (graduated > 0 || reopened > 0)) {
        this.addLog(
          'INFO',
          '画质毕业重算',
          `已本地重算 ${checked} 条完结订阅画质档位：已毕业 ${graduated} 条${
            reopened > 0 ? `，重新唤醒洗版 ${reopened} 条` : ''
          }`
        );
      }
      return { checked, graduated, reopened };
    }

    async getSpecialsCatalogForTvSub(
      sub: Subscription,
      opts?: { allowFetch?: boolean; forceRefresh?: boolean }
    ): Promise<TmdbSpecialEpisodeItem[]> {
      if (!sub || sub.media_type !== 'tv') return [];
      const tmdbId = Math.floor(Number(sub.tmdb_id || 0));
      if (!tmdbId || tmdbId <= 0 || tmdbId >= 9000000 || isSyntheticExternalId(tmdbId)) return [];

      const ttlSec = 12 * 3600;
      const now = nowSec();
      const cachedRows = this.db.listEpisodeScheduleRows({
        tmdbId,
        mediaType: 'tv',
        seasonNumber: 0,
      });
      const cachedItems: TmdbSpecialEpisodeItem[] = cachedRows
        .filter((r) => r.episode_number >= 1)
        .map((r) => ({
          season_number: 0,
          episode_number: r.episode_number,
          name: r.title || '',
          air_date: r.air_date || '',
          still_path: r.still_path || '',
        }));
      const lastUpdated = this.db.getEpisodeScheduleUpdatedAt(tmdbId, 'tv', 0);
      const isFresh = lastUpdated > 0 && now - lastUpdated < ttlSec;

      if (!opts?.forceRefresh && isFresh && cachedItems.length > 0) {
        return cachedItems;
      }

      if (opts?.allowFetch !== false && this.secrets.tmdb_api_key.trim()) {
        // Avoid redundant TMDB requests for TV shows explicitly known to have 0 specials unless forceRefresh
        if (opts?.forceRefresh || sub.special_season_count === undefined || sub.special_season_count > 0) {
          const res = await fetchTmdbSpecialsCatalogReal({
            base: this.cfg.tmdb_base,
            apiKey: this.secrets.tmdb_api_key,
            tmdbId,
            forceRefresh: opts?.forceRefresh,
            db: this.db,
          });
          if (res.ok) {
            if (typeof sub.special_season_count !== 'number' || res.episodes.length > 0) {
              sub.special_season_count = res.episodes.length;
            }
            return res.episodes;
          }
        }
      }

      return cachedItems;
    }

    async buildSpecialsTvSubCandidates(
      subs?: Subscription[],
      opts?: {
        allowFetch?: boolean;
        onlySubId?: number;
        excludeSubIds?: Set<number>;
        specialsByTmdbId?: Map<number, TmdbSpecialEpisodeItem[]> | Record<number, TmdbSpecialEpisodeItem[]>;
      }
    ): Promise<SpecialsTvSubCandidate[]> {
      const sourceSubs = subs || this.subs;
      const out: SpecialsTvSubCandidate[] = [];
      const readOverride = (tmdbId: number): TmdbSpecialEpisodeItem[] | undefined => {
        if (!opts?.specialsByTmdbId) return undefined;
        if (opts.specialsByTmdbId instanceof Map) {
          return opts.specialsByTmdbId.get(tmdbId);
        }
        return opts.specialsByTmdbId[tmdbId];
      };

      for (const s of sourceSubs) {
        if (s.media_type !== 'tv' || s.status === 'paused') continue;
        if (opts?.onlySubId && s.id !== opts.onlySubId) continue;
        if (opts?.excludeSubIds?.has(s.id)) continue;
        const override = readOverride(s.tmdb_id);
        const specials =
          override !== undefined
            ? override
            : await this.getSpecialsCatalogForTvSub(s, { allowFetch: opts?.allowFetch !== false });
        out.push({
          id: s.id,
          tmdb_id: s.tmdb_id,
          media_type: 'tv',
          title: s.title,
          official: s.official || s.title,
          alias: s.alias,
          year: s.year,
          status: s.status,
          genres: s.genres,
          region: s.region,
          category_override: s.category_override,
          overview: s.overview,
          specials,
        });
      }
      return out;
    }

    async resolveOrCreateSubscriptionWithSpecialMerge(input: {
      tmdb_id: number;
      media_type: 'movie' | 'tv';
      title: string;
      year: string;
      poster?: string;
      overview?: string;
      alias?: string;
      genres?: string[];
      region?: MediaRegion;
      category_override?: MediaCategory | '';
      sub_source?: SubSource;
      fileNameOnly?: string;
      parentHint?: string;
      allowFetch?: boolean;
      specialsByTmdbId?: Map<number, TmdbSpecialEpisodeItem[]> | Record<number, TmdbSpecialEpisodeItem[]>;
    }): Promise<{
      sub: Subscription;
      mergedToMainTv: boolean;
      specialResolution?: ResolveTheatricalSpecialResult;
    }> {
      const shouldCheckS00 =
        this.cfg.special_merge_to_tv_s00 !== false &&
        (input.media_type === 'movie' ||
          /(?:剧场版|大电影|电影版|动画电影|特别篇|番外篇?|SP\d*|OVA\d*|OAD\d*|THE\s*MOVIE)/i.test(input.title));

      if (shouldCheckS00) {
        const excludeIds = new Set<number>();
        for (const existing of this.subs) {
          if (existing.tmdb_id === input.tmdb_id && existing.media_type === input.media_type) {
            excludeIds.add(existing.id);
          }
        }
        const tvCandidates = await this.buildSpecialsTvSubCandidates(undefined, {
          allowFetch: input.allowFetch !== false,
          excludeSubIds: excludeIds,
          specialsByTmdbId: input.specialsByTmdbId,
        });
        if (tvCandidates.length > 0) {
          const customRules = parseWordsReplaceText(this.wordsReplaceText).rows;
          const noteText = [input.title, input.alias, input.year].filter(Boolean).join(' ');
          const s00Res = resolveTheatricalSpecialToTvSub({
            note: noteText,
            fileNameOnly: input.fileNameOnly,
            parentHint: input.parentHint,
            subs: tvCandidates,
            customReplaceRules: customRules,
          });
          if (s00Res.confidence === 'high' && s00Res.matchedSub && s00Res.episodeStr) {
            const mainTvSub = this.subs.find((s) => s.id === s00Res.matchedSub!.id);
            if (mainTvSub) {
              this.addLog(
                'INFO',
                '剧场版归并主剧',
                `「${input.title}」高置信命中已订阅主剧《${mainTvSub.official || mainTvSub.title}》Season 00（S00E${s00Res.episodeStr}），已跳过独立订阅创建并直接绑定主剧 #${mainTvSub.id}`
              );
              return { sub: mainTvSub, mergedToMainTv: true, specialResolution: s00Res };
            }
          }
        }
      }

      const sub = this.addSubscription({
        tmdb_id: input.tmdb_id,
        media_type: input.media_type,
        title: input.title,
        year: input.year,
        poster: input.poster,
        overview: input.overview,
        alias: input.alias,
        genres: input.genres,
        region: input.region,
        category_override: input.category_override,
        sub_source: input.sub_source,
      });
      return { sub, mergedToMainTv: false };
    }
  }
  mountPrototypeMethods(Target, SubscriptionStoreMixin);
}
