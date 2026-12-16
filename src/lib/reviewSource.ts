import type {
  CandidateChannel,
  CandidateSource,
  FoundRecord,
  PanSouItem,
  PendingItem,
  ResourceChannelFilter,
  ReviewSourceFilter,
  SuspectCandidateSample,
  SuspectItem,
} from '../types/cloudsub.ts';

export interface ReviewSourceCounts {
  all: number;
  pansou: number;
  mikan: number;
}

export interface DetailResourceCounts {
  bySource: ReviewSourceCounts;
  byChannel: {
    all: number;
    '115': number;
    aliyun: number;
    magnet: number;
  };
}

/** Case-insensitive magnet link detection (works in frontend without server drivers). */
export function isMagnetLikeUrl(url?: string): boolean {
  return /^\s*magnet:\?/i.test(String(url || ''));
}

/** Parses external/URL query params; invalid or empty values safely fall back to 'all'. */
export function parseReviewSourceFilter(raw: unknown): ReviewSourceFilter {
  if (typeof raw !== 'string') return 'all';
  const s = raw.trim().toLowerCase();
  if (s === 'pansou' || s === 'mikan') return s;
  return 'all';
}

/**
 * Normalizes a single PendingItem's source:
 * 1. explicit source === 'mikan' -> 'mikan'
 * 2. explicit source === 'pansou' -> 'pansou'
 * 3. legacy fallback: from_staging -> 'pansou'; magnet URL -> 'mikan'; otherwise -> 'pansou'
 */
export function resolvePendingItemSource(
  item: Pick<PendingItem, 'source' | 'url' | 'from_staging'>
): CandidateSource {
  if (item.source === 'mikan') return 'mikan';
  if (item.source === 'pansou') return 'pansou';
  if (item.from_staging) return 'pansou';
  if (isMagnetLikeUrl(item.url)) return 'mikan';
  return 'pansou';
}

/** Normalizes a single SuspectCandidateSample's source. */
export function resolveSuspectSampleSource(
  sample: Pick<SuspectCandidateSample, 'source' | 'url'>
): CandidateSource {
  if (sample.source === 'mikan') return 'mikan';
  if (sample.source === 'pansou') return 'pansou';
  return isMagnetLikeUrl(sample.url) ? 'mikan' : 'pansou';
}

/**
 * Normalizes the source set contained in one SuspectItem (deduped, fixed order ['pansou', 'mikan'] subset):
 * - aggregates all sources from samples
 * - merges last_source / last_url inference
 * - legacy records with neither samples nor last_url/last_source fall back to ['pansou']
 */
export function resolveSuspectItemSources(
  item: Pick<SuspectItem, 'last_source' | 'last_url' | 'samples'>
): CandidateSource[] {
  const set = new Set<CandidateSource>();
  for (const s of item.samples || []) {
    set.add(resolveSuspectSampleSource(s));
  }
  if (item.last_source === 'mikan' || item.last_source === 'pansou') {
    set.add(item.last_source);
  } else if (item.last_url) {
    set.add(isMagnetLikeUrl(item.last_url) ? 'mikan' : 'pansou');
  }
  if (set.size === 0) set.add('pansou');
  const out: CandidateSource[] = [];
  if (set.has('pansou')) out.push('pansou');
  if (set.has('mikan')) out.push('mikan');
  return out;
}

export function matchesPendingSourceFilter(
  item: Pick<PendingItem, 'source' | 'url' | 'from_staging'>,
  filter: ReviewSourceFilter
): boolean {
  if (filter === 'all') return true;
  return resolvePendingItemSource(item) === filter;
}

export function matchesSuspectSourceFilter(
  item: Pick<SuspectItem, 'last_source' | 'last_url' | 'samples'>,
  filter: ReviewSourceFilter
): boolean {
  if (filter === 'all') return true;
  return resolveSuspectItemSources(item).includes(filter);
}

export function filterPendingItemsBySource<T extends Pick<PendingItem, 'source' | 'url' | 'from_staging'>>(
  items: T[],
  filter: ReviewSourceFilter
): T[] {
  if (filter === 'all') return items;
  return items.filter((it) => matchesPendingSourceFilter(it, filter));
}

export function filterSuspectItemsBySource<T extends Pick<SuspectItem, 'last_source' | 'last_url' | 'samples'>>(
  items: T[],
  filter: ReviewSourceFilter
): T[] {
  if (filter === 'all') return items;
  return items.filter((it) => matchesSuspectSourceFilter(it, filter));
}

export function countPendingItemsBySource(
  items: ReadonlyArray<Pick<PendingItem, 'source' | 'url' | 'from_staging'>>
): ReviewSourceCounts {
  let pansou = 0;
  let mikan = 0;
  for (const it of items) {
    if (resolvePendingItemSource(it) === 'mikan') mikan += 1;
    else pansou += 1;
  }
  return { all: pansou + mikan, pansou, mikan };
}

export function countSuspectItemsBySource(
  items: ReadonlyArray<Pick<SuspectItem, 'last_source' | 'last_url' | 'samples'>>
): ReviewSourceCounts {
  let pansou = 0;
  let mikan = 0;
  for (const it of items) {
    const srcs = resolveSuspectItemSources(it);
    if (srcs.includes('pansou')) pansou += 1;
    if (srcs.includes('mikan')) mikan += 1;
  }
  return { all: items.length, pansou, mikan };
}

/** Detects whether a detail/search candidate is a magnet link (prefers explicit link_type, falls back to URL prefix). */
export function isMagnetCandidate(item: Pick<PanSouItem, 'url' | 'link_type'>): boolean {
  if (item.link_type === 'magnet') return true;
  if (item.link_type === 'share') return false;
  return isMagnetLikeUrl(item.url);
}

/**
 * Normalizes a detail/search candidate's source.
 * Explicit `source` always wins (so PanSou magnets stay `'pansou'`); legacy cached entries fall back to `mk_` ID prefix.
 */
export function resolveCandidateSource(
  item: Pick<PanSouItem, 'source' | 'url' | 'id'>
): CandidateSource {
  if (item.source === 'mikan') return 'mikan';
  if (item.source === 'pansou') return 'pansou';
  if (typeof item.id === 'string' && item.id.startsWith('mk_')) return 'mikan';
  return 'pansou';
}

/** Normalizes a detail/search candidate's channel (`115` | `aliyun` | `magnet`). */
export function resolveCandidateChannel(
  item: Pick<PanSouItem, 'cloud' | 'url' | 'link_type'>
): CandidateChannel {
  if (isMagnetCandidate(item)) return 'magnet';
  return item.cloud === 'aliyun' ? 'aliyun' : '115';
}

/** Filters detail resource candidates by source (`all` | `pansou` | `mikan`) and channel (`all` | `115` | `aliyun` | `magnet`). */
export function filterDetailResources<
  T extends Pick<PanSouItem, 'source' | 'cloud' | 'url' | 'id' | 'link_type'>,
>(
  items: T[],
  sourceFilter: ReviewSourceFilter,
  channelFilter: ResourceChannelFilter
): T[] {
  return items.filter((item) => {
    if (sourceFilter !== 'all' && resolveCandidateSource(item) !== sourceFilter) {
      return false;
    }
    if (channelFilter !== 'all' && resolveCandidateChannel(item) !== channelFilter) {
      return false;
    }
    return true;
  });
}

/** Counts detail resource candidates by source (across all items) and by channel (scoped to `activeSourceFilter`). */
export function countDetailResources(
  items: ReadonlyArray<Pick<PanSouItem, 'source' | 'cloud' | 'url' | 'id' | 'link_type'>>,
  activeSourceFilter: ReviewSourceFilter = 'all'
): DetailResourceCounts {
  let pansou = 0;
  let mikan = 0;
  let c115 = 0;
  let cAli = 0;
  let cMag = 0;
  for (const item of items) {
    const src = resolveCandidateSource(item);
    if (src === 'mikan') mikan += 1;
    else pansou += 1;
    if (activeSourceFilter === 'all' || src === activeSourceFilter) {
      const ch = resolveCandidateChannel(item);
      if (ch === 'magnet') cMag += 1;
      else if (ch === 'aliyun') cAli += 1;
      else c115 += 1;
    }
  }
  return {
    bySource: { all: pansou + mikan, pansou, mikan },
    byChannel: { all: c115 + cAli + cMag, '115': c115, aliyun: cAli, magnet: cMag },
  };
}

export type ResolvedFoundRecordSource = 'mikan' | 'pansou' | 'manual' | 'unknown_magnet';

/**
 * Resolves the true display source of a FoundRecord without ever mislabeling unknown
 * historical magnet links as Mikan.
 */
export function resolveFoundRecordSource(
  rec: Pick<FoundRecord, 'source' | 'url' | 'msg'>
): ResolvedFoundRecordSource {
  if (rec.source === 'mikan' || rec.source === 'pansou' || rec.source === 'manual') {
    return rec.source;
  }
  if (!isMagnetLikeUrl(rec.url)) {
    return 'pansou';
  }
  const msg = String(rec.msg || '');
  if (/pansou/i.test(msg)) return 'pansou';
  if (/mikan|蜜柑/i.test(msg)) return 'mikan';
  return 'unknown_magnet';
}
