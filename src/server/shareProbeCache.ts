import type { CloudKind, PendingStagedFileRef } from '../types/cloudsub.ts';
import type { ShareWorkBucket } from './matcher.ts';

export interface ShallowShareTopEntry {
  fid: string;
  cid?: string;
  name: string;
  isDir: boolean;
  size: number;
  sha1?: string;
}

export interface ShareProbeSnapshot {
  key: string;
  cloud: CloudKind;
  url: string;
  shareTitle: string;
  depth: 'shallow' | 'full';
  /** Top-level directory/file entries captured for free during liveness probe */
  topEntries: ShallowShareTopEntry[];
  /** True if root contains at least one subdirectory (meaning deeper crawl may find nested works) */
  hasSubdirs: boolean;
  /** True if the shallow root page hit the page limit and may have more entries */
  truncated: boolean;
  /** Video files (top-level only for shallow; full recursive list for full) */
  files: PendingStagedFileRef[];
  /** Extracted work buckets (present on full snapshots or flat single-layer shallow snapshots) */
  buckets?: ShareWorkBucket[];
  isMultiWorkBundle?: boolean;
  /** Folder IDs that hit per-folder page sampling cap during read-only inspection */
  truncatedFolderIds?: string[];
  createdAt: number;
  expiresAt: number;
}

const PROBE_VIDEO_EXT_RE = /\.(mkv|mp4|avi|mov|wmv|flv|ts|m2ts|rmvb|webm|m4v|iso)$/i;
export const SHARE_PROBE_TTL_MS = 15 * 60 * 1000; // 15 minutes ephemeral TTL
export const SHARE_PROBE_SWEEP_INTERVAL_MS = 5 * 60 * 1000; // sweep every 5 minutes
export const SHARE_PROBE_MAX_ENTRIES = 64;

const probeCache = new Map<string, ShareProbeSnapshot>();
let sweepTimerStarted = false;

export function isProbeVideoFileName(name: string): boolean {
  return PROBE_VIDEO_EXT_RE.test(String(name || '').trim());
}

/**
 * Computes a stable canonical cache key for any 115 or Aliyun Drive share URL
 * so liveness probes, share inspection, and AI pending review always share the same key.
 */
export function buildShareProbeCacheKey(cloud: CloudKind, url: string): string {
  const raw = String(url || '').trim();
  const aliMatch = raw.match(
    /(?:aliyundrive\.com|alipan\.com)\/s\/([A-Za-z0-9]+)(?:\/folder\/([A-Za-z0-9]+))?/i
  );
  if (aliMatch) {
    const shareId = aliMatch[1];
    const folderId = aliMatch[2] || 'root';
    return `aliyun:${shareId}:${folderId}`;
  }
  const p115Match = raw.match(/(?:115\.com|115cdn\.com|anxia\.com)\/(?:s|sw)\/([A-Za-z0-9]+)/i);
  if (p115Match) {
    return `115:${p115Match[1].toLowerCase()}`;
  }
  return `${cloud}:${raw.split('#')[0].split('?')[0].toLowerCase()}`;
}

export function ensureShareProbeSweeper(): void {
  if (sweepTimerStarted) return;
  sweepTimerStarted = true;
  const timer = setInterval(() => {
    pruneExpiredShareProbeSnapshots();
  }, SHARE_PROBE_SWEEP_INTERVAL_MS);
  if (typeof timer.unref === 'function') {
    timer.unref();
  }
}

export function pruneExpiredShareProbeSnapshots(nowMs = Date.now()): number {
  let removed = 0;
  for (const [k, snap] of probeCache.entries()) {
    if (nowMs >= snap.expiresAt) {
      probeCache.delete(k);
      removed += 1;
    }
  }
  return removed;
}

function enforceCapacityCap(excludeKey?: string): void {
  if (probeCache.size < SHARE_PROBE_MAX_ENTRIES) return;
  pruneExpiredShareProbeSnapshots();
  while (probeCache.size >= SHARE_PROBE_MAX_ENTRIES) {
    let oldestKey: string | undefined;
    let oldestTs = Infinity;
    for (const [k, snap] of probeCache.entries()) {
      if (k === excludeKey) continue;
      if (snap.createdAt < oldestTs) {
        oldestTs = snap.createdAt;
        oldestKey = k;
      }
    }
    if (!oldestKey) break;
    probeCache.delete(oldestKey);
  }
}

export function getShareProbeSnapshot(cloud: CloudKind, url: string): ShareProbeSnapshot | null {
  ensureShareProbeSweeper();
  const key = buildShareProbeCacheKey(cloud, url);
  const hit = probeCache.get(key);
  if (!hit) return null;
  if (Date.now() >= hit.expiresAt) {
    probeCache.delete(key);
    return null;
  }
  return hit;
}

export function putShallowShareProbeSnapshot(params: {
  cloud: CloudKind;
  url: string;
  shareTitle: string;
  topEntries: ShallowShareTopEntry[];
  truncated?: boolean;
  ttlMs?: number;
}): ShareProbeSnapshot {
  ensureShareProbeSweeper();
  const key = buildShareProbeCacheKey(params.cloud, params.url);
  const now = Date.now();
  const existing = probeCache.get(key);
  // Never downgrade a valid full snapshot back to shallow!
  if (existing && existing.depth === 'full' && now < existing.expiresAt) {
    return existing;
  }

  const hasSubdirs = params.topEntries.some((e) => e.isDir);
  const files: PendingStagedFileRef[] = params.topEntries
    .filter((e) => !e.isDir && isProbeVideoFileName(e.name))
    .map((e) => ({
      fid: e.fid,
      cid: e.cid || (params.cloud === 'aliyun' ? 'root' : '0'),
      name: e.name,
      size: Number(e.size || 0),
      sha1: e.sha1 || undefined,
      relFolders: [],
      isSubtitle: false,
    }));

  enforceCapacityCap(key);
  const snap: ShareProbeSnapshot = {
    key,
    cloud: params.cloud,
    url: params.url,
    shareTitle: String(params.shareTitle || '').trim(),
    depth: 'shallow',
    topEntries: params.topEntries.slice(0, 60),
    hasSubdirs,
    truncated: Boolean(params.truncated),
    files,
    createdAt: now,
    expiresAt: now + (params.ttlMs || SHARE_PROBE_TTL_MS),
  };
  probeCache.set(key, snap);
  return snap;
}

export function putFullShareProbeSnapshot(params: {
  cloud: CloudKind;
  url: string;
  shareTitle: string;
  files: PendingStagedFileRef[];
  buckets: ShareWorkBucket[];
  isMultiWorkBundle: boolean;
  truncatedFolderIds?: string[];
  ttlMs?: number;
}): ShareProbeSnapshot {
  ensureShareProbeSweeper();
  const key = buildShareProbeCacheKey(params.cloud, params.url);
  const now = Date.now();
  const existing = probeCache.get(key);

  enforceCapacityCap(key);
  const snap: ShareProbeSnapshot = {
    key,
    cloud: params.cloud,
    url: params.url,
    shareTitle: String(params.shareTitle || existing?.shareTitle || '').trim(),
    depth: 'full',
    topEntries: existing?.topEntries || [],
    hasSubdirs: existing?.hasSubdirs ?? params.files.some((f) => (f.relFolders?.length || 0) > 0),
    truncated: Boolean(params.truncatedFolderIds && params.truncatedFolderIds.length > 0),
    files: params.files,
    buckets: params.buckets,
    isMultiWorkBundle: params.isMultiWorkBundle,
    truncatedFolderIds: params.truncatedFolderIds,
    createdAt: now,
    expiresAt: now + (params.ttlMs || SHARE_PROBE_TTL_MS),
  };
  probeCache.set(key, snap);
  return snap;
}

export function discardShareProbeSnapshot(cloud: CloudKind, url: string): boolean {
  const key = buildShareProbeCacheKey(cloud, url);
  return probeCache.delete(key);
}

export function clearAllShareProbeSnapshots(): number {
  const n = probeCache.size;
  probeCache.clear();
  return n;
}

export function getShareProbeCacheStats(): {
  total: number;
  shallow: number;
  full: number;
  keys: string[];
} {
  pruneExpiredShareProbeSnapshots();
  let shallow = 0;
  let full = 0;
  const keys: string[] = [];
  for (const [k, snap] of probeCache.entries()) {
    keys.push(k);
    if (snap.depth === 'full') full += 1;
    else shallow += 1;
  }
  return { total: probeCache.size, shallow, full, keys };
}
