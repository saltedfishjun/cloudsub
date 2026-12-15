import crypto from 'node:crypto';
import type {
  MediaCategory,
  MediaRegion,
  PanSouItem,
  TmdbEpisodeGroupSummary,
  SubSource,
  Subscription,
} from '../../types/cloudsub.ts';
import {
  extractTmdbEpisodeGroupId,
  fetchTmdbAlternativeTitles,
  fetchTmdbDetail,
  fetchTmdbEpisodeGroupDetail,
  fetchTmdbEpisodeGroups,
  searchPanSouReal,
} from '../drivers.ts';
import {
  buildPanSouSearchKeywords,
  extractSafeTmdbAliases,
  inferSmartRegion,
  mergeAliasStrings,
  splitAliasList,
} from '../matcher.ts';
import { isSyntheticExternalId, resolveExternalToTmdb } from '../externalRankings.ts';
import { isOngoingTmdbStatus } from '../../lib/subscriptionAnomaly.ts';
import { countLocalArchivedEpisodesForShow } from '../strm.ts';
import type { CloudSubStore } from '../store.ts';
import { mountPrototypeMethods, nowSec } from './helpers.ts';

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
  }): Promise<{
    ok: boolean;
    items: PanSouItem[];
    error?: string;
    keywords: string[];
    hitKeywords: string[];
    tmdbAltTitles: string[];
  }>;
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
  applyCompletionPolicy(sub: Subscription): { removed: boolean; reopened?: boolean };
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
            }
          }
          if (nextStatus) {
            sub.tmdb_status = nextStatus;
          }
          if (
            sub.total_eps !== prevTotalEps ||
            sub.missing_eps !== prevMissingEps ||
            (sub.tmdb_status || '').trim() !== prevTmdbStatus
          ) {
            this.applyCompletionPolicy(sub);
          }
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
          });
          return { kw, res };
        })
      );

      const byUrl = new Map<string, PanSouItem>();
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
          const existing = byUrl.get(item.url);
          if (!existing) {
            byUrl.set(item.url, item);
          } else if (existing.valid !== 'ok' && item.valid === 'ok') {
            byUrl.set(item.url, item);
          }
        }
      }

      return {
        ok: anyOk,
        items: Array.from(byUrl.values()),
        error: anyOk ? undefined : firstError || 'PanSou 搜索失败',
        keywords,
        hitKeywords,
        tmdbAltTitles,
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
        sub.state_detail =
          sub.media_type === 'movie'
            ? this.cfg.done_action === 'keep'
              ? '已入库 · 长周期洗版'
              : '已入库 · 电影齐集'
            : `已齐 ${sub.have_eps}/${sub.total_eps} 集`;
        return { removed: false };
      }

      if (this.cfg.done_action === 'remove') {
        const idx = this.subs.findIndex((s) => s.id === sub.id);
        if (idx >= 0) {
          this.subs.splice(idx, 1);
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
        sub.state_detail =
          sub.media_type === 'movie'
            ? '已入库 · 长周期洗版'
            : `已齐 ${sub.have_eps}/${sub.total_eps} 集`;
      }
      return { removed: false };
    }
  }
  mountPrototypeMethods(Target, SubscriptionStoreMixin);
}
