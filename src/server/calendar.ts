import type {
  CalendarEpisodeItem,
  CalendarItemStatus,
  CategoryDirConfig,
  EpisodeScheduleCacheRow,
  LibraryItem,
  MediaCategory,
  Subscription,
} from '../types/cloudsub.ts';
import {
  addYmdDays,
  diffYmdDays,
  evaluateSubscriptionPollingTier,
  getShanghaiYmd,
  isValidYmd,
} from '../lib/pollingTier.ts';
import { classifyMediaCategory } from './matcher.ts';

export function formatEpisodeCode(seasonNumber: number, episodeNumber: number): string {
  return `S${String(Math.max(0, Math.floor(seasonNumber))).padStart(2, '0')}E${String(
    Math.max(0, Math.floor(episodeNumber))
  ).padStart(2, '0')}`;
}

export function parseEpisodeCode(ep?: string): { season: number; episode: number } | null {
  const m = String(ep || '').trim().match(/^S0*(\d{1,2})E0*(\d{1,4})$/i);
  if (!m) return null;
  return { season: Number(m[1]), episode: Number(m[2]) };
}

export interface BuildCalendarParams {
  subs: Subscription[];
  scheduleRows: EpisodeScheduleCacheRow[];
  library: LibraryItem[];
  categoryDirs: CategoryDirConfig;
  pollIntervalMin: number;
  smartPollingEnabled: boolean;
  fromYmd: string;
  toYmd: string;
  todayYmd?: string;
  nowSec?: number;
  statusFilter?: 'all' | 'unarchived';
  categoryFilter?: MediaCategory | 'all';
  /** Optional resolver returning the set of locally archived episode keys (e.g. `S01E01` or `MOVIE`) for a sub. */
  getLocalArchivedKeys?: (sub: Subscription) => Set<string> | null;
}

export interface BuildCalendarResult {
  today: string;
  from: string;
  to: string;
  items: CalendarEpisodeItem[];
  stats: {
    total: number;
    archived: number;
    aired_missing: number;
    today: number;
    upcoming: number;
  };
}

interface RawCalendarEntry {
  sub: Subscription;
  category: MediaCategory;
  season_number: number;
  episode_number: number;
  air_date: string;
  ep_title: string;
  still_path?: string;
  status: CalendarItemStatus;
  days_diff: number;
  polling_tier?: CalendarEpisodeItem['polling_tier'];
  polling_tier_label?: string;
}

/**
 * Builds the B1 airing calendar from `episode_schedule_cache` + subscription `next_air_date` fallbacks,
 * classifies each item into the four-state badge (`archived` / `aired_missing` / `today` / `upcoming`),
 * and folds same-day contiguous multi-episode releases (e.g. Netflix full-season drops) into `S02E01–E08（共 8 集）`.
 */
export function buildSubscriptionCalendar(params: BuildCalendarParams): BuildCalendarResult {
  const nowSec = params.nowSec ?? Math.floor(Date.now() / 1000);
  const todayYmd =
    params.todayYmd && isValidYmd(params.todayYmd) ? params.todayYmd : getShanghaiYmd(nowSec * 1000);
  const fromYmd = isValidYmd(params.fromYmd) ? params.fromYmd : addYmdDays(todayYmd, -3);
  const toYmd = isValidYmd(params.toYmd) ? params.toYmd : addYmdDays(todayYmd, 10);

  const subByKey = new Map<string, Subscription>();
  const subCategoryMap = new Map<number, MediaCategory>();
  const subArchivedKeysMap = new Map<number, Set<string> | null>();
  const subTierMap = new Map<
    number,
    { tier: CalendarEpisodeItem['polling_tier']; tierLabel: string }
  >();

  for (const sub of params.subs) {
    if (sub.status === 'paused') continue;
    subByKey.set(`${sub.media_type}:${sub.tmdb_id}`, sub);
    const cls = classifyMediaCategory({
      mediaType: sub.media_type,
      genres: sub.genres,
      region: sub.region,
      categoryDirs: params.categoryDirs,
      categoryOverride: sub.category_override,
      title: sub.official || sub.title,
      alias: sub.alias,
      overview: sub.overview,
    });
    subCategoryMap.set(sub.id, cls.category);

    const tierDec = evaluateSubscriptionPollingTier({
      sub,
      pollIntervalMin: params.pollIntervalMin,
      nowSec,
      todayYmd,
      smartPollingEnabled: params.smartPollingEnabled,
    });
    subTierMap.set(sub.id, { tier: tierDec.tier, tierLabel: tierDec.tierLabel });
  }

  const getArchivedKeysLazy = (sub: Subscription): Set<string> | null => {
    if (subArchivedKeysMap.has(sub.id)) {
      return subArchivedKeysMap.get(sub.id) ?? null;
    }
    const resolved = params.getLocalArchivedKeys ? params.getLocalArchivedKeys(sub) : null;
    subArchivedKeysMap.set(sub.id, resolved);
    return resolved;
  };

  const isEpisodeArchived = (sub: Subscription, seasonNumber: number, episodeNumber: number): boolean => {
    const localKeys = getArchivedKeysLazy(sub);
    if (sub.media_type === 'movie') {
      if (localKeys && (localKeys.has('MOVIE') || localKeys.has('__MOVIE__'))) return true;
      if (sub.have_eps >= 1) return true;
      const lib = params.library.find((l) => l.tmdb_id === sub.tmdb_id && l.media_type === 'movie');
      return Boolean(lib && lib.have_eps >= 1);
    }
    const epKey = formatEpisodeCode(seasonNumber, episodeNumber);
    if (localKeys && localKeys.size > 0) {
      return localKeys.has(epKey);
    }
    // Fallback when no local STRM directory exists (e.g. standalone/Emby-only)
    if (sub.missing_eps === 0 && sub.have_eps >= sub.total_eps && sub.total_eps > 0) {
      return true;
    }
    if (seasonNumber === 1 && episodeNumber > 0 && sub.have_eps >= episodeNumber) {
      return true;
    }
    const lib = params.library.find((l) => l.tmdb_id === sub.tmdb_id && l.media_type === 'tv');
    if (lib && seasonNumber === 1 && episodeNumber > 0 && lib.have_eps >= episodeNumber) {
      return true;
    }
    return false;
  };

  const resolveStatus = (airDate: string, archived: boolean): { status: CalendarItemStatus; daysDiff: number } => {
    const daysDiff = diffYmdDays(airDate, todayYmd);
    if (archived) return { status: 'archived', daysDiff };
    if (daysDiff === 0) return { status: 'today', daysDiff };
    if (daysDiff < 0) return { status: 'aired_missing', daysDiff };
    return { status: 'upcoming', daysDiff };
  };

  const rawEntries: RawCalendarEntry[] = [];
  const seenSubEpDate = new Set<string>();

  // 1. Rows from episode_schedule_cache
  for (const row of params.scheduleRows) {
    if (!isValidYmd(row.air_date)) continue;
    if (row.air_date < fromYmd || row.air_date > toYmd) continue;
    const sub = subByKey.get(`${row.media_type}:${row.tmdb_id}`);
    if (!sub) continue;
    const category = subCategoryMap.get(sub.id) || (sub.media_type === 'movie' ? '电影' : '剧集');
    const dedupKey = `${sub.id}:${row.season_number}:${row.episode_number}:${row.air_date}`;
    if (seenSubEpDate.has(dedupKey)) continue;
    seenSubEpDate.add(dedupKey);

    const archived = isEpisodeArchived(sub, row.season_number, row.episode_number);
    const { status, daysDiff } = resolveStatus(row.air_date, archived);
    const tierInfo = subTierMap.get(sub.id);
    rawEntries.push({
      sub,
      category,
      season_number: row.season_number,
      episode_number: row.episode_number,
      air_date: row.air_date,
      ep_title: row.title || '',
      still_path: row.still_path || undefined,
      status,
      days_diff: daysDiff,
      polling_tier: tierInfo?.tier,
      polling_tier_label: tierInfo?.tierLabel,
    });
  }

  // 2. Fallback synthesis from sub.next_air_date (for movies or shows whose season cache isn't hydrated yet)
  for (const sub of params.subs) {
    if (sub.status === 'paused') continue;
    if (!isValidYmd(sub.next_air_date)) continue;
    const airDate = sub.next_air_date.trim();
    if (airDate < fromYmd || airDate > toYmd) continue;

    const parsedEp = parseEpisodeCode(sub.next_air_ep);
    const sn = sub.media_type === 'movie' ? 0 : parsedEp?.season ?? 1;
    const en = sub.media_type === 'movie' ? 1 : parsedEp?.episode ?? 0;

    // Skip if already represented on the same date from episode_schedule_cache
    const alreadyCovered = rawEntries.some(
      (e) =>
        e.sub.id === sub.id &&
        e.air_date === airDate &&
        (sub.media_type === 'movie' || (e.season_number === sn && (en === 0 || e.episode_number === en)))
    );
    if (alreadyCovered) continue;

    const category = subCategoryMap.get(sub.id) || (sub.media_type === 'movie' ? '电影' : '剧集');
    const archived = isEpisodeArchived(sub, sn, en);
    const { status, daysDiff } = resolveStatus(airDate, archived);
    const tierInfo = subTierMap.get(sub.id);
    rawEntries.push({
      sub,
      category,
      season_number: sn,
      episode_number: en,
      air_date: airDate,
      ep_title: sub.media_type === 'movie' ? '流媒体 / 上映日' : '',
      status,
      days_diff: daysDiff,
      polling_tier: tierInfo?.tier,
      polling_tier_label: tierInfo?.tierLabel,
    });
  }

  // Sort raw entries deterministically before folding
  rawEntries.sort((a, b) => {
    if (a.air_date !== b.air_date) return a.air_date.localeCompare(b.air_date);
    if (a.sub.id !== b.sub.id) return a.sub.id - b.sub.id;
    if (a.season_number !== b.season_number) return a.season_number - b.season_number;
    return a.episode_number - b.episode_number;
  });

  // 3. Fold same-day multi-episode releases for the same show & season (e.g. Netflix drop S02E01–E08（共 8 集）)
  const groupedByDayShowSeason = new Map<string, RawCalendarEntry[]>();
  for (const entry of rawEntries) {
    const key = `${entry.air_date}::${entry.sub.id}::${entry.season_number}`;
    const list = groupedByDayShowSeason.get(key) || [];
    list.push(entry);
    groupedByDayShowSeason.set(key, list);
  }

  const foldedItems: CalendarEpisodeItem[] = [];
  for (const group of groupedByDayShowSeason.values()) {
    if (group.length >= 2 && group[0].sub.media_type === 'tv') {
      const first = group[0];
      const last = group[group.length - 1];
      const archivedCount = group.filter((g) => g.status === 'archived').length;
      const allArchived = archivedCount === group.length;
      const { status, daysDiff } = resolveStatus(first.air_date, allArchived);
      const startCode = formatEpisodeCode(first.season_number, first.episode_number);
      const endEp = `E${String(last.episode_number).padStart(2, '0')}`;
      const epLabel = `${startCode}–${endEp}（共 ${group.length} 集）`;
      const epTitle =
        archivedCount > 0 && !allArchived
          ? `同日连播 · 已入库 ${archivedCount}/${group.length} 集`
          : first.ep_title || `同日上线 ${group.length} 集`;

      foldedItems.push({
        id: `${first.sub.id}:${first.air_date}:S${first.season_number}:E${first.episode_number}-${last.episode_number}`,
        sub_id: first.sub.id,
        tmdb_id: first.sub.tmdb_id,
        media_type: first.sub.media_type,
        title: (first.sub.official || first.sub.title || '').trim(),
        poster: first.sub.poster || '',
        category: first.category,
        season_number: first.season_number,
        episode_number: first.episode_number,
        episode_end: last.episode_number,
        episode_count: group.length,
        ep_label: epLabel,
        ep_title: epTitle,
        air_date: first.air_date,
        still_path: first.still_path,
        status,
        days_diff: daysDiff,
        polling_tier: first.polling_tier,
        polling_tier_label: first.polling_tier_label,
      });
    } else {
      for (const e of group) {
        const epLabel =
          e.sub.media_type === 'movie'
            ? '电影上线'
            : e.episode_number > 0
              ? formatEpisodeCode(e.season_number, e.episode_number)
              : e.sub.next_air_ep || '待更新';
        foldedItems.push({
          id: `${e.sub.id}:${e.air_date}:S${e.season_number}:E${e.episode_number}`,
          sub_id: e.sub.id,
          tmdb_id: e.sub.tmdb_id,
          media_type: e.sub.media_type,
          title: (e.sub.official || e.sub.title || '').trim(),
          poster: e.sub.poster || '',
          category: e.category,
          season_number: e.season_number,
          episode_number: e.episode_number,
          episode_count: 1,
          ep_label: epLabel,
          ep_title: e.ep_title,
          air_date: e.air_date,
          still_path: e.still_path,
          status: e.status,
          days_diff: e.days_diff,
          polling_tier: e.polling_tier,
          polling_tier_label: e.polling_tier_label,
        });
      }
    }
  }

  // Compute stats before status/category filters? Better: apply categoryFilter first, then statusFilter
  const categoryFiltered =
    params.categoryFilter && params.categoryFilter !== 'all'
      ? foldedItems.filter((it) => it.category === params.categoryFilter)
      : foldedItems;

  const stats = {
    total: categoryFiltered.length,
    archived: categoryFiltered.filter((i) => i.status === 'archived').length,
    aired_missing: categoryFiltered.filter((i) => i.status === 'aired_missing').length,
    today: categoryFiltered.filter((i) => i.status === 'today').length,
    upcoming: categoryFiltered.filter((i) => i.status === 'upcoming').length,
  };

  const finalItems =
    params.statusFilter === 'unarchived'
      ? categoryFiltered.filter((it) => it.status !== 'archived')
      : categoryFiltered;

  finalItems.sort((a, b) => {
    if (a.air_date !== b.air_date) return a.air_date.localeCompare(b.air_date);
    return a.title.localeCompare(b.title, 'zh-CN');
  });

  return {
    today: todayYmd,
    from: fromYmd,
    to: toYmd,
    items: finalItems,
    stats,
  };
}

function escapeIcsText(raw: string): string {
  return String(raw || '')
    .replace(/\\/g, '\\\\')
    .replace(/;/g, '\\;')
    .replace(/,/g, '\\,')
    .replace(/\r?\n/g, '\\n');
}

function formatIcsDateCompact(ymd: string): string {
  return ymd.replace(/-/g, '');
}

function formatIcsUtcStamp(nowMs = Date.now()): string {
  const d = new Date(nowMs);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}T${pad(
    d.getUTCHours()
  )}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}Z`;
}

/**
 * Generates an RFC 5545 iCalendar (.ics) feed for CloudSub airing schedule items.
 */
export function buildCalendarIcsFeed(
  items: CalendarEpisodeItem[],
  opts?: { calendarName?: string; nowMs?: number }
): string {
  const calName = opts?.calendarName || 'CloudSub 追更日历';
  const dtstamp = formatIcsUtcStamp(opts?.nowMs);
  const statusLabel: Record<CalendarItemStatus, string> = {
    archived: '已入库',
    aired_missing: '已播待抓',
    today: '今日更新',
    upcoming: '即将播出',
  };

  const lines: string[] = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//CloudSub//Airing Calendar//ZH',
    'CALSCALE:GREGORIAN',
    'METHOD:PUBLISH',
    `X-WR-CALNAME:${escapeIcsText(calName)}`,
    'X-WR-TIMEZONE:Asia/Shanghai',
  ];

  for (const item of items) {
    if (!isValidYmd(item.air_date)) continue;
    const dtStart = formatIcsDateCompact(item.air_date);
    const dtEnd = formatIcsDateCompact(addYmdDays(item.air_date, 1));
    const uid = `cloudsub-${item.sub_id}-${item.tmdb_id}-${item.season_number}-${item.episode_number}-${dtStart}@cloudsub.local`;
    const summary = `${item.title} ${item.ep_label}${item.ep_title ? ` · ${item.ep_title}` : ''}`;
    const descParts = [
      `分类：${item.category}`,
      `状态：${statusLabel[item.status]}`,
      `TMDB #${item.tmdb_id}`,
    ];
    if (item.polling_tier_label) {
      descParts.push(`轮询档位：${item.polling_tier_label}`);
    }

    lines.push('BEGIN:VEVENT');
    lines.push(`UID:${uid}`);
    lines.push(`DTSTAMP:${dtstamp}`);
    lines.push(`DTSTART;VALUE=DATE:${dtStart}`);
    lines.push(`DTEND;VALUE=DATE:${dtEnd}`);
    lines.push(`SUMMARY:${escapeIcsText(summary)}`);
    lines.push(`DESCRIPTION:${escapeIcsText(descParts.join('\n'))}`);
    lines.push(`CATEGORIES:${escapeIcsText(item.category)}`);
    lines.push('END:VEVENT');
  }

  lines.push('END:VCALENDAR');
  return `${lines.join('\r\n')}\r\n`;
}
