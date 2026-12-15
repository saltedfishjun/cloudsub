import { isOngoingTmdbStatus } from './subscriptionAnomaly.ts';

export type PollingTier = 'T1' | 'T2' | 'T3' | 'T4' | 'T5';

export interface PollingTierSubject {
  media_type: 'movie' | 'tv';
  status: 'active' | 'done' | 'paused';
  total_eps: number;
  aired_eps?: number;
  have_eps: number;
  missing_eps: number;
  tmdb_status?: string;
  next_air_date?: string;
  next_air_ep?: string;
  last_air_date?: string;
  air_cadence_days?: number;
  last_poll_at?: number;
}

export interface PollingTierDecision {
  tier: PollingTier;
  tierLabel: string;
  shouldPollPanSou: boolean;
  shouldRefreshTmdb: boolean;
  panSouIntervalSec: number | null;
  tmdbIntervalSec: number;
  nextPollDueAt: number;
  reason: string;
}

const YMD_RE = /^\d{4}-\d{2}-\d{2}$/;
const SHANGHAI_OFFSET_SEC = 8 * 3600;

export function isValidYmd(s?: string | null): s is string {
  return typeof s === 'string' && YMD_RE.test(s.trim());
}

/** Returns YYYY-MM-DD in Asia/Shanghai (UTC+8, no DST). */
export function getShanghaiYmd(nowMs = Date.now()): string {
  const d = new Date(nowMs + SHANGHAI_OFFSET_SEC * 1000);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

/** Parses YYYY-MM-DD into UTC epoch day index (exact integer days). */
function ymdToEpochDay(ymd: string): number {
  const [y, m, d] = ymd.trim().split('-').map(Number);
  return Math.floor(Date.UTC(y, m - 1, d) / 86_400_000);
}

/** Integer day difference: `targetYmd - baseYmd` (>0 means future, <0 means past, 0 means today). */
export function diffYmdDays(targetYmd: string, baseYmd: string): number {
  return ymdToEpochDay(targetYmd) - ymdToEpochDay(baseYmd);
}

/** Adds `deltaDays` to a `YYYY-MM-DD` date string. */
export function addYmdDays(ymd: string, deltaDays: number): string {
  const [y, m, d] = ymd.trim().split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + deltaDays));
  const yy = dt.getUTCFullYear();
  const mm = String(dt.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(dt.getUTCDate()).padStart(2, '0');
  return `${yy}-${mm}-${dd}`;
}

/** Unix timestamp (seconds) for 00:00:00 Asia/Shanghai on `ymd`. */
export function shanghaiMidnightUnixSec(ymd: string): number {
  const [y, m, d] = ymd.trim().split('-').map(Number);
  return Math.floor(Date.UTC(y, m - 1, d, 0, 0, 0) / 1000) - SHANGHAI_OFFSET_SEC;
}

/**
 * Infers median update cadence in days from a list of episode air dates (e.g. 7 for weekly, 1 for daily).
 */
export function inferAirCadenceDays(airDates: string[]): number | undefined {
  const validUnique = Array.from(
    new Set(airDates.map((d) => String(d || '').trim()).filter((d) => YMD_RE.test(d)))
  ).sort();
  if (validUnique.length < 2) return undefined;
  const gaps: number[] = [];
  for (let i = 1; i < validUnique.length; i++) {
    const gap = diffYmdDays(validUnique[i], validUnique[i - 1]);
    if (gap > 0 && gap <= 60) {
      gaps.push(gap);
    }
  }
  if (gaps.length === 0) return undefined;
  gaps.sort((a, b) => a - b);
  return gaps[Math.floor(gaps.length / 2)];
}

export function formatPollingTierBadge(tier: PollingTier, pollIntervalMin = 30): string {
  const min = Math.max(5, Math.round(pollIntervalMin || 30));
  switch (tier) {
    case 'T1':
      return `T1 · ${min}m 缺集追更`;
    case 'T2':
      return `T2 · ${min}m 播出热窗`;
    case 'T3':
      return 'T3 · 等更停搜';
    case 'T4':
      return 'T4 · 休眠等待';
    case 'T5':
      return 'T5 · 排期兜底';
  }
}

/**
 * Evaluates a subscription's B1 smart-polling tier (T1–T5) and whether PanSou / TMDB refresh is due.
 *
 * Confirmed policy:
 * - T1 (缺集追更): `have_eps < aired_eps` (or movie past release / no future release date and not archived) -> full speed `poll_interval_min`
 * - T2 (播出热窗): `next_air_date` in `[today - 2d, today + 1d]` -> full speed `poll_interval_min`
 * - T3 (常规等更): `next_air_date` in `[today + 2d, today + 14d]` -> **stop PanSou completely** until `air_date - 1d` (TMDB refresh 12h)
 * - T4 (休眠等待): `In Production`/`Planned` with `aired_eps === 0` and > 1d to premiere, OR `next_air_date > today + 14d` -> skip PanSou, TMDB daily (24h)
 * - T5 (排期缺失兜底): ongoing without `next_air_date` -> `last_air_date` within 14d => 2~6h (2h daily / 4h default), else 24h
 */
export function evaluateSubscriptionPollingTier(params: {
  sub: PollingTierSubject;
  pollIntervalMin: number;
  nowSec: number;
  todayYmd?: string;
  lastTmdbRefreshSec?: number;
  smartPollingEnabled?: boolean;
}): PollingTierDecision {
  const { sub, nowSec } = params;
  const pollMin = Math.max(5, Math.round(params.pollIntervalMin || 30));
  const pollSec = pollMin * 60;
  const lastPoll = Math.max(0, Number(sub.last_poll_at || 0));
  const lastTmdb = Math.max(0, Number(params.lastTmdbRefreshSec || 0));
  const todayYmd = params.todayYmd && isValidYmd(params.todayYmd) ? params.todayYmd : getShanghaiYmd(nowSec * 1000);

  // Global fallback switch: old flat polling
  if (params.smartPollingEnabled === false) {
    const nextDue = lastPoll > 0 ? lastPoll + pollSec : nowSec;
    return {
      tier: 'T1',
      tierLabel: `扁平轮询 · ${pollMin}m`,
      shouldPollPanSou: nowSec >= nextDue,
      shouldRefreshTmdb: nowSec - lastTmdb >= 6 * 3600,
      panSouIntervalSec: pollSec,
      tmdbIntervalSec: 6 * 3600,
      nextPollDueAt: nextDue,
      reason: '已关闭智能分层轮询，使用旧扁平间隔',
    };
  }

  const nextAir = isValidYmd(sub.next_air_date) ? sub.next_air_date.trim() : '';
  const lastAir = isValidYmd(sub.last_air_date) ? sub.last_air_date.trim() : '';
  const nextDiff = nextAir ? diffYmdDays(nextAir, todayYmd) : null;
  const tmdbStatus = String(sub.tmdb_status || '').trim();
  const isOngoing = sub.media_type === 'tv' && isOngoingTmdbStatus(tmdbStatus);
  const isUnairedStatus = /^(?:in production|planned|rumored|post production)$/i.test(tmdbStatus);

  // 1. Check T1 · 缺集追更
  if (sub.media_type === 'movie') {
    if (sub.have_eps <= 0) {
      // Movie with known future release/digital date > today+1d sleeps in T3/T4 until release - 1d
      if (nextDiff === null || nextDiff <= 1) {
        const nextDue = lastPoll > 0 ? lastPoll + pollSec : nowSec;
        return {
          tier: 'T1',
          tierLabel: formatPollingTierBadge('T1', pollMin),
          shouldPollPanSou: nowSec >= nextDue,
          shouldRefreshTmdb: nowSec - lastTmdb >= 6 * 3600,
          panSouIntervalSec: pollSec,
          tmdbIntervalSec: 6 * 3600,
          nextPollDueAt: nextDue,
          reason: nextAir ? `电影已到上线窗口（${nextAir}），全速追更` : '电影尚未入库，全速追更',
        };
      }
    }
  } else {
    // TV series
    const hasConfirmedAired = typeof sub.aired_eps === 'number' && Number.isFinite(sub.aired_eps) && sub.aired_eps >= 0;
    const missingAired = hasConfirmedAired
      ? sub.have_eps < sub.aired_eps!
      : sub.missing_eps > 0 && !(isUnairedStatus && (nextDiff === null || nextDiff > 1));

    if (missingAired) {
      const nextDue = lastPoll > 0 ? lastPoll + pollSec : nowSec;
      const gap = hasConfirmedAired ? sub.aired_eps! - sub.have_eps : sub.missing_eps;
      return {
        tier: 'T1',
        tierLabel: formatPollingTierBadge('T1', pollMin),
        shouldPollPanSou: nowSec >= nextDue,
        shouldRefreshTmdb: nowSec - lastTmdb >= 6 * 3600,
        panSouIntervalSec: pollSec,
        tmdbIntervalSec: 6 * 3600,
        nextPollDueAt: nextDue,
        reason: `尚缺 ${gap} 集已播剧集，全速轮询`,
      };
    }
  }

  // 2. Check T4 · 休眠等待 (unaired In Production/Planned with aired_eps === 0 and > 1d away, OR next_air_date > 14d)
  const unairedZeroEps =
    sub.media_type === 'tv' &&
    isUnairedStatus &&
    (sub.aired_eps === 0 || (sub.aired_eps === undefined && sub.have_eps === 0)) &&
    (nextDiff === null || nextDiff > 1);
  if (unairedZeroEps || (nextDiff !== null && nextDiff > 14)) {
    const wakeAt = nextAir
      ? shanghaiMidnightUnixSec(addYmdDays(nextAir, -1))
      : nowSec + 24 * 3600;
    const tmdbIntervalSec = 24 * 3600;
    return {
      tier: 'T4',
      tierLabel: formatPollingTierBadge('T4', pollMin),
      shouldPollPanSou: false,
      shouldRefreshTmdb: nowSec - lastTmdb >= tmdbIntervalSec,
      panSouIntervalSec: null,
      tmdbIntervalSec,
      nextPollDueAt: wakeAt,
      reason: nextAir
        ? `距下次播出 ${nextAir}（${nextDiff} 天后）超过 14 天或尚未开播，跳过 PanSou 仅每日查 TMDB`
        : `${tmdbStatus || '未开播'} 且暂无已播集数，跳过 PanSou 仅每日查 TMDB`,
    };
  }

  // 3. Check T2 · 播出热窗 (`next_air_date` in `[today - 2d, today + 1d]`)
  if (nextDiff !== null && nextDiff >= -2 && nextDiff <= 1) {
    const nextDue = lastPoll > 0 ? lastPoll + pollSec : nowSec;
    const tmdbIntervalSec = 3 * 3600;
    return {
      tier: 'T2',
      tierLabel: formatPollingTierBadge('T2', pollMin),
      shouldPollPanSou: nowSec >= nextDue,
      shouldRefreshTmdb: nowSec - lastTmdb >= tmdbIntervalSec,
      panSouIntervalSec: pollSec,
      tmdbIntervalSec,
      nextPollDueAt: nextDue,
      reason: `处于播出热窗（${sub.next_air_ep ? `${sub.next_air_ep} · ` : ''}${nextAir}），全速轮询`,
    };
  }

  // 4. Check T3 · 常规等更 (`next_air_date` in `[today + 2d, today + 14d]`) -> STOP PanSou completely until `air_date - 1d`
  if (nextDiff !== null && nextDiff >= 2 && nextDiff <= 14) {
    const wakeYmd = addYmdDays(nextAir, -1);
    const wakeAt = shanghaiMidnightUnixSec(wakeYmd);
    const tmdbIntervalSec = 12 * 3600;
    return {
      tier: 'T3',
      tierLabel: formatPollingTierBadge('T3', pollMin),
      shouldPollPanSou: false,
      shouldRefreshTmdb: nowSec - lastTmdb >= tmdbIntervalSec,
      panSouIntervalSec: null,
      tmdbIntervalSec,
      nextPollDueAt: wakeAt,
      reason: `常规等更期（下集 ${sub.next_air_ep || ''} ${nextAir}，${nextDiff} 天后），已停 PanSou，${wakeYmd} 自动唤醒`,
    };
  }

  // 5. T5 · 排期缺失兜底 (ongoing/active without upcoming `next_air_date`)
  const daysSinceLastAir = lastAir ? diffYmdDays(todayYmd, lastAir) : null;
  const recentlyAired = daysSinceLastAir !== null && daysSinceLastAir >= 0 && daysSinceLastAir <= 14;
  const cadence = Number(sub.air_cadence_days || 0);
  const t5IntervalSec = recentlyAired
    ? cadence > 0 && cadence <= 2
      ? 2 * 3600
      : 4 * 3600
    : 24 * 3600;
  const nextDue = lastPoll > 0 ? lastPoll + t5IntervalSec : nowSec;
  const tmdbIntervalSec = 12 * 3600;
  return {
    tier: 'T5',
    tierLabel: formatPollingTierBadge('T5', pollMin),
    shouldPollPanSou: nowSec >= nextDue,
    shouldRefreshTmdb: nowSec - lastTmdb >= tmdbIntervalSec,
    panSouIntervalSec: t5IntervalSec,
    tmdbIntervalSec,
    nextPollDueAt: nextDue,
    reason: recentlyAired
      ? `${isOngoing ? '连载中' : '追更中'}缺少下集排期，但近 14 天内有播出（${lastAir}），按每 ${Math.round(t5IntervalSec / 3600)}h 保底轮询`
      : `${isOngoing ? '连载中' : '追更中'}缺少排期信息，按每 24h 兜底轮询`,
  };
}
