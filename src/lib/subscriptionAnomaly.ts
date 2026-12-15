import type { Subscription, TmdbSeasonInfo } from '../types/cloudsub.ts';

export const SUBSCRIPTION_ANOMALY_STATE_RE = /整改|无源|异常|疑似误判|超集/;

/**
 * Returns true if TMDB status indicates a TV series is still ongoing/airing/upcoming.
 * Ended/Canceled/empty statuses return false.
 */
export function isOngoingTmdbStatus(tmdbStatus?: string): boolean {
  const st = String(tmdbStatus || '').trim().toLowerCase();
  return st === 'returning series' || st === 'in production' || st === 'planned';
}

/**
 * Ongoing-episode grace is strictly 0 across candidate screening (`matcher.ts`),
 * per-file pre-ingest safety, library rectification (`rectifyCore.ts`), and
 * subscription/library overflow anomaly detection (frontend & backend).
 * Network releases lag official broadcasts, so ongoing series are strictly capped
 * against TMDB actually-aired episodes (falling back to planned counts only when aired data is unavailable).
 */
export function computeOngoingEpisodeGrace(_params?: {
  isEnded?: boolean;
  seasonEpCount?: number;
  totalRegularEps?: number;
}): number {
  return 0;
}

export interface EffectiveSeriesBounds {
  /** Regular seasons (season_number >= 1, episode_count > 0) sorted ascending */
  regularSeasons: TmdbSeasonInfo[];
  /** Planned total regular episodes from season_map */
  plannedFromMap: number;
  /** Effective planned total (max of plannedFromMap and totalEps hint) */
  plannedTotalEps: number;
  /** Whether TMDB aired episode counts are actively used as the upper bound (ongoing TV without episode group) */
  usedAiredCap: boolean;
  /** Confirmed aired episode total when known (undefined if unavailable or not applicable) */
  airedTotalEps?: number;
  /** Effective upper bound for total episodes (airedTotalEps when usedAiredCap, otherwise plannedTotalEps) */
  effectiveTotalEps: number;
  /** Per-season effective upper bound map (season_number -> cap; aired_episode_count when usedAiredCap, else episode_count) */
  seasonCaps: Map<number, number>;
}

/**
 * Resolves the authoritative episode upper bounds for a TV series across matcher, rectifyCore, and UI:
 * - Bound Episode Group (`hasEpisodeGroup = true`): always uses episode-group `episode_count` / `totalEps` (+0).
 * - Ended / Canceled / empty `tmdbStatus`: always uses TMDB planned/final `episode_count` / `totalEps` (+0).
 * - Ongoing (`Returning Series` / `In Production` / `Planned`) without an episode group:
 *   uses TMDB actually-aired episode counts (`season_map[].aired_episode_count` and/or `airedEps`),
 *   falling back to planned counts only when aired counts are unknown.
 */
export function resolveEffectiveSeriesBounds(params: {
  seasonMap?: TmdbSeasonInfo[];
  totalEps?: number;
  airedEps?: number;
  tmdbStatus?: string;
  hasEpisodeGroup?: boolean;
}): EffectiveSeriesBounds {
  const regularSeasons = (params.seasonMap || [])
    .filter((s) => s.season_number >= 1 && s.episode_count > 0)
    .sort((a, b) => a.season_number - b.season_number);
  const plannedFromMap = regularSeasons.reduce((sum, s) => sum + s.episode_count, 0);
  const hintTotal = Math.max(0, Number(params.totalEps || 0));
  const plannedTotalEps = Math.max(plannedFromMap, hintTotal);

  const seasonCaps = new Map<number, number>();
  const isOngoing = isOngoingTmdbStatus(params.tmdbStatus);
  const useAiredPolicy = isOngoing && !params.hasEpisodeGroup;

  if (!useAiredPolicy) {
    for (const s of regularSeasons) {
      seasonCaps.set(s.season_number, s.episode_count);
    }
    return {
      regularSeasons,
      plannedFromMap,
      plannedTotalEps,
      usedAiredCap: false,
      airedTotalEps: undefined,
      effectiveTotalEps: plannedTotalEps,
      seasonCaps,
    };
  }

  const hasAnySeasonAired = regularSeasons.some(
    (s) => typeof s.aired_episode_count === 'number' && Number.isFinite(s.aired_episode_count) && s.aired_episode_count >= 0
  );
  const explicitAired =
    typeof params.airedEps === 'number' && Number.isFinite(params.airedEps) && params.airedEps >= 0
      ? Math.floor(params.airedEps)
      : undefined;

  if (hasAnySeasonAired) {
    let airedSum = 0;
    for (const s of regularSeasons) {
      const cap =
        typeof s.aired_episode_count === 'number' && Number.isFinite(s.aired_episode_count) && s.aired_episode_count >= 0
          ? Math.max(0, Math.min(s.episode_count, Math.floor(s.aired_episode_count)))
          : s.episode_count;
      seasonCaps.set(s.season_number, cap);
      airedSum += cap;
    }
    return {
      regularSeasons,
      plannedFromMap,
      plannedTotalEps,
      usedAiredCap: true,
      airedTotalEps: airedSum,
      effectiveTotalEps: airedSum,
      seasonCaps,
    };
  }

  if (explicitAired !== undefined) {
    const cappedAired = plannedTotalEps > 0 ? Math.min(plannedTotalEps, explicitAired) : explicitAired;
    let remainingAired = cappedAired;
    for (const s of regularSeasons) {
      const cap = Math.max(0, Math.min(s.episode_count, remainingAired));
      seasonCaps.set(s.season_number, cap);
      remainingAired -= cap;
    }
    return {
      regularSeasons,
      plannedFromMap,
      plannedTotalEps,
      usedAiredCap: true,
      airedTotalEps: cappedAired,
      effectiveTotalEps: cappedAired,
      seasonCaps,
    };
  }

  // Fallback: aired data not yet fetched -> fall back to TMDB planned total (+0 grace)
  for (const s of regularSeasons) {
    seasonCaps.set(s.season_number, s.episode_count);
  }
  return {
    regularSeasons,
    plannedFromMap,
    plannedTotalEps,
    usedAiredCap: false,
    airedTotalEps: undefined,
    effectiveTotalEps: plannedTotalEps,
    seasonCaps,
  };
}

export interface SubscriptionOverflowEval {
  /** True when have_eps exceeds the effective upper bound (aired cap for ongoing TV, total_eps for ended/episode-group). */
  isOverflow: boolean;
  /** Same as isOverflow now that ongoing grace is 0. */
  isRawOverflow: boolean;
  /** Always false now that ongoing grace is 0 (retained for API compatibility). */
  withinOngoingGrace: boolean;
  /** Always 0 now that ongoing grace is 0 (retained for API compatibility). */
  ongoingGrace: number;
  /** Allowed upper bound before flagging overflow: aired episodes for ongoing TV (when known), else total_eps. */
  allowedMaxEps: number;
  /** Number of episodes exceeding allowedMaxEps (0 when have_eps <= allowedMaxEps). */
  extraEps: number;
  /** True when allowedMaxEps came from TMDB actually-aired episodes rather than planned total_eps. */
  usedAiredCap: boolean;
  /** Confirmed TMDB aired episode total when known (undefined if unknown or not applicable). */
  airedEps?: number;
}

/**
 * Evaluates whether a TV subscription (or library item linked to a subscription) has an
 * episode overflow anomaly, strictly aligned with `matcher.ts` / `rectifyCore.ts` (zero grace):
 * - Movies or subscriptions with `have_eps <= 0` (including unreleased `In Production` / `Planned`
 *   shows with 0 aired episodes and 0 archived files): never overflow.
 * - Bound Episode Groups (`tmdb_episode_group_id`): strict +0 against episode-group `total_eps`.
 * - Ended/Canceled or un-enriched (`tmdb_status` empty) TV shows: strict +0 against `total_eps`.
 * - Ongoing TV shows (`Returning Series` / `In Production` / `Planned`): strict +0 against TMDB
 *   actually-aired episode total (falling back to planned `total_eps` when aired data is unknown).
 */
export function evaluateSubscriptionOverflow(params: {
  media_type: 'movie' | 'tv';
  have_eps: number;
  total_eps: number;
  aired_eps?: number;
  season_map?: TmdbSeasonInfo[];
  tmdb_status?: string;
  tmdb_episode_group_id?: string;
}): SubscriptionOverflowEval {
  const totalEps = Math.max(0, Number(params.total_eps || 0));
  const haveEps = Math.max(0, Number(params.have_eps || 0));

  if (params.media_type !== 'tv') {
    return {
      isOverflow: false,
      isRawOverflow: false,
      withinOngoingGrace: false,
      ongoingGrace: 0,
      allowedMaxEps: totalEps,
      extraEps: 0,
      usedAiredCap: false,
      airedEps: undefined,
    };
  }

  const bounds = resolveEffectiveSeriesBounds({
    seasonMap: params.season_map,
    totalEps,
    airedEps: params.aired_eps,
    tmdbStatus: params.tmdb_status,
    hasEpisodeGroup: Boolean((params.tmdb_episode_group_id || '').trim()),
  });

  const allowedMaxEps = bounds.usedAiredCap
    ? bounds.effectiveTotalEps
    : totalEps > 0
      ? totalEps
      : bounds.plannedFromMap;

  // Never flag overflow when nothing is archived yet (protects newly subscribed In Production / Planned shows
  // where aired_eps === 0 and have_eps === 0) or when planned total is unknown (0) without aired data.
  if (haveEps <= 0 || (!bounds.usedAiredCap && allowedMaxEps <= 0) || haveEps <= allowedMaxEps) {
    return {
      isOverflow: false,
      isRawOverflow: false,
      withinOngoingGrace: false,
      ongoingGrace: 0,
      allowedMaxEps,
      extraEps: 0,
      usedAiredCap: bounds.usedAiredCap,
      airedEps: bounds.airedTotalEps,
    };
  }

  const extraEps = haveEps - allowedMaxEps;
  return {
    isOverflow: true,
    isRawOverflow: true,
    withinOngoingGrace: false,
    ongoingGrace: 0,
    allowedMaxEps,
    extraEps,
    usedAiredCap: bounds.usedAiredCap,
    airedEps: bounds.airedTotalEps,
  };
}

/**
 * Unified subscription anomaly predicate shared across header badge (`App.tsx`)
 * and Subscriptions list filter (`SubscriptionsView.tsx`).
 */
export function isSubscriptionAnomaly(
  sub: Pick<
    Subscription,
    'id' | 'media_type' | 'have_eps' | 'total_eps' | 'season_map' | 'tmdb_status' | 'state_detail'
  > &
    Partial<Pick<Subscription, 'aired_eps' | 'tmdb_episode_group_id'>>,
  suspectSubIds?: ReadonlySet<number>
): boolean {
  const overflow = evaluateSubscriptionOverflow(sub);
  const isSuspect = Boolean(suspectSubIds?.has(sub.id));
  const hasAnomalyState = SUBSCRIPTION_ANOMALY_STATE_RE.test(sub.state_detail || '');
  return overflow.isOverflow || isSuspect || hasAnomalyState;
}
