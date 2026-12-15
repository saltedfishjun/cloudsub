import type { Subscription, TmdbSeasonInfo } from '../types/cloudsub.ts';

export const SUBSCRIPTION_ANOMALY_STATE_RE = /整改|无源|异常|疑似误判|超集/;

/**
 * Returns true if TMDB status indicates a TV series is still ongoing/airing.
 * Ended/Canceled/empty statuses return false.
 */
export function isOngoingTmdbStatus(tmdbStatus?: string): boolean {
  const st = String(tmdbStatus || '').trim().toLowerCase();
  return st === 'returning series' || st === 'in production' || st === 'planned';
}

/**
 * Unified ongoing-episode lag grace shared by candidate screening (`matcher.ts`),
 * per-file pre-ingest safety, library rectification (`rectifyCore.ts`), and
 * subscription/library overflow anomaly detection (frontend & backend).
 * - Ended/Canceled series get 0 grace (TMDB episode count is final).
 * - Ongoing long-running single seasons (>=100 eps, e.g. 年番 S05=140) get +12 eps grace.
 * - Ongoing regular seasons (<100 eps, e.g. 12/24/38 eps) scale modestly (+2..+6 eps) by THAT season's
 *   count rather than the multi-season cumulative total, preventing a 24-ep Season 6 from getting +12 grace.
 */
export function computeOngoingEpisodeGrace(params: {
  isEnded: boolean;
  seasonEpCount?: number;
  totalRegularEps: number;
}): number {
  if (params.isEnded) return 0;
  const seasonCount = Number(params.seasonEpCount || 0);
  if (seasonCount > 0) {
    if (seasonCount >= 100) return 12;
    return Math.max(2, Math.min(6, Math.ceil(seasonCount * 0.1)));
  }
  return params.totalRegularEps >= 100 ? 12 : 2;
}

export interface SubscriptionOverflowEval {
  /** True only when have_eps exceeds TMDB total_eps + allowed ongoing grace (genuine overflow anomaly) */
  isOverflow: boolean;
  /** True whenever have_eps > total_eps on a TV show with total_eps > 0 */
  isRawOverflow: boolean;
  /** True when total_eps < have_eps <= total_eps + ongoingGrace on an ongoing TV series */
  withinOngoingGrace: boolean;
  /** Ongoing episode grace applied (0 for movies, ended shows, or unknown TMDB status) */
  ongoingGrace: number;
  /** Allowed upper bound before flagging overflow: total_eps + ongoingGrace */
  allowedMaxEps: number;
  /** Number of episodes exceeding total_eps (0 when have_eps <= total_eps) */
  extraEps: number;
}

/**
 * Evaluates whether a TV subscription (or library item linked to a subscription) has a genuine
 * episode overflow anomaly, aligned with `matcher.ts` / `rectifyCore.ts` ongoing grace rules:
 * - Movies or shows without known `total_eps > 0`: never overflow.
 * - Ended/Canceled or un-enriched (`tmdb_status` empty) TV shows: strict +0 grace (`have_eps > total_eps`).
 * - Ongoing TV shows (`Returning Series` / `In Production` / `Planned`): last regular season gets
 *   `computeOngoingEpisodeGrace`; only `have_eps > total_eps + ongoingGrace` is flagged as overflow.
 */
export function evaluateSubscriptionOverflow(params: {
  media_type: 'movie' | 'tv';
  have_eps: number;
  total_eps: number;
  season_map?: TmdbSeasonInfo[];
  tmdb_status?: string;
}): SubscriptionOverflowEval {
  const totalEps = Math.max(0, Number(params.total_eps || 0));
  const haveEps = Math.max(0, Number(params.have_eps || 0));
  if (params.media_type !== 'tv' || totalEps <= 0 || haveEps <= totalEps) {
    return {
      isOverflow: false,
      isRawOverflow: false,
      withinOngoingGrace: false,
      ongoingGrace: 0,
      allowedMaxEps: totalEps,
      extraEps: 0,
    };
  }

  const isOngoing = isOngoingTmdbStatus(params.tmdb_status);
  let ongoingGrace = 0;
  if (isOngoing) {
    const regularSeasons = (params.season_map || [])
      .filter((s) => s.season_number >= 1 && s.episode_count > 0)
      .sort((a, b) => a.season_number - b.season_number);
    const totalFromMap = regularSeasons.reduce((sum, s) => sum + s.episode_count, 0);
    const lastSeasonEpCount =
      regularSeasons.length > 0 ? regularSeasons[regularSeasons.length - 1].episode_count : undefined;
    ongoingGrace = computeOngoingEpisodeGrace({
      isEnded: false,
      seasonEpCount: lastSeasonEpCount,
      totalRegularEps: Math.max(totalEps, totalFromMap),
    });
  }

  const allowedMaxEps = totalEps + ongoingGrace;
  const extraEps = haveEps - totalEps;
  const isOverflow = haveEps > allowedMaxEps;
  const withinOngoingGrace = !isOverflow && extraEps > 0;

  return {
    isOverflow,
    isRawOverflow: true,
    withinOngoingGrace,
    ongoingGrace,
    allowedMaxEps,
    extraEps,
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
  >,
  suspectSubIds?: ReadonlySet<number>
): boolean {
  const overflow = evaluateSubscriptionOverflow(sub);
  const isSuspect = Boolean(suspectSubIds?.has(sub.id));
  const hasAnomalyState = SUBSCRIPTION_ANOMALY_STATE_RE.test(sub.state_detail || '');
  return overflow.isOverflow || isSuspect || hasAnomalyState;
}
