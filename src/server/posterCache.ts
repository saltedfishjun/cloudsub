/**
 * High-speed Poster Delivery Engine:
 * 1. Smart 302 Direct Redirect (zero server bandwidth for Douban, Bangumi, and direct TMDB).
 * 2. Lightweight Poster Wall Thumbnails (TMDB w342, Douban s_ratio_poster, Bangumi /m/).
 * 3. Persistent Disk Cache + Hot Memory LRU + In-Flight Deduplication + ETag / 304.
 *
 * Security invariants:
 * - Strictly validates every external URL via `isAllowedExternalPosterUrl` BEFORE either
 *   302 redirecting (blocks open redirects) or server-side fetching (blocks SSRF).
 * - Disk cache filenames are strictly SHA-256 hex digests confined inside `<data>/poster_cache/`.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { PosterDeliveryMode } from '../types/cloudsub.ts';
import {
  fetchAllowlistedPosterImage,
  isAllowedExternalPosterUrl,
} from './externalRankings.ts';
import { getTmdbNetworkConfig } from './tmdbHttp.ts';

const MAX_DISK_BYTES = 180 * 1024 * 1024; // 180 MB disk cap
const DISK_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days
const HOT_MEM_MAX = 64; // Low-spec friendly hot-RAM image cap
const HOT_MEM_TTL_MS = 15 * 60 * 1000;
const PRUNE_INTERVAL_MS = 5 * 60 * 1000;

interface CachedPosterData {
  data: Buffer;
  contentType: string;
  etag: string;
}

interface HotMemEntry extends CachedPosterData {
  expiresAt: number;
}

const hotMemCache = new Map<string, HotMemEntry>();
const inFlightFetches = new Map<string, Promise<CachedPosterData | null>>();
let lastPruneAt = 0;

export function prunePosterHotMemCache(): number {
  const now = Date.now();
  let removed = 0;
  for (const [k, v] of hotMemCache.entries()) {
    if (v.expiresAt <= now) {
      hotMemCache.delete(k);
      removed += 1;
    }
  }
  while (hotMemCache.size > HOT_MEM_MAX) {
    const first = hotMemCache.keys().next().value;
    if (first === undefined) break;
    hotMemCache.delete(first);
    removed += 1;
  }
  return removed;
}

function getPosterCacheDir(): string {
  const baseDataDir = path.resolve(process.env.CLOUDSUB_DATA || './data');
  return path.resolve(baseDataDir, 'poster_cache');
}

function ensurePosterCacheDir(): string {
  const dir = getPosterCacheDir();
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  return dir;
}

function hashUrlKey(canonicalUrl: string): string {
  return crypto.createHash('sha256').update(canonicalUrl).digest('hex');
}

function safeCachePaths(hashHex: string): { binPath: string; metaPath: string } | null {
  if (!/^[0-9a-f]{64}$/.test(hashHex)) return null;
  const dir = ensurePosterCacheDir();
  const binPath = path.resolve(dir, `${hashHex}.bin`);
  const metaPath = path.resolve(dir, `${hashHex}.json`);
  const prefix = dir.endsWith(path.sep) ? dir : `${dir}${path.sep}`;
  if (!binPath.startsWith(prefix) || !metaPath.startsWith(prefix)) {
    return null;
  }
  return { binPath, metaPath };
}

function trimHotMem(): void {
  while (hotMemCache.size > HOT_MEM_MAX) {
    const first = hotMemCache.keys().next().value;
    if (first === undefined) break;
    hotMemCache.delete(first);
  }
}

/**
 * Downscales poster wall URLs to lightweight crisp thumbnails (cuts bytes by 50–70%).
 * Backdrops / banners keep high resolution.
 */
export function optimizePosterUrlForPreset(
  rawUrl: string,
  preset: 'thumb' | 'poster' | 'backdrop' = 'poster'
): string {
  const s = String(rawUrl || '').trim();
  if (!s) return '';
  if (preset === 'backdrop') return s;

  const check = isAllowedExternalPosterUrl(s);
  if (!check.allowed || !check.parsed || !check.kind) return s;

  if (check.kind === 'tmdb') {
    const targetSize = preset === 'thumb' ? 'w342' : 'w500';
    const nextPath = check.parsed.pathname.replace(
      /^\/t\/p\/(?:original|w780|w500|w342)\//i,
      `/t/p/${targetSize}/`
    );
    if (nextPath !== check.parsed.pathname) {
      return `${check.parsed.origin}${nextPath}${check.parsed.search}`;
    }
    return s;
  }

  if (check.kind === 'douban' && preset === 'thumb') {
    // Convert large Douban posters to crisp medium ratio poster (~30-60KB instead of 200KB+)
    const nextPath = check.parsed.pathname
      .replace(/^\/view\/photo\/(?:l_ratio_poster|m_ratio_poster|l|m|raw)\/public\//i, '/view/photo/s_ratio_poster/public/')
      .replace(/^\/view\/subject\/l\/public\//i, '/view/subject/m/public/');
    if (nextPath !== check.parsed.pathname) {
      return `${check.parsed.origin}${nextPath}`;
    }
    return s;
  }

  if (check.kind === 'bangumi' && preset === 'thumb') {
    // Bangumi /pic/cover/l/ -> /pic/cover/m/ (medium cover, crisp & fast)
    const nextPath = check.parsed.pathname.replace(/^\/pic\/cover\/l\//i, '/pic/cover/m/');
    if (nextPath !== check.parsed.pathname) {
      return `${check.parsed.origin}${nextPath}`;
    }
    return s;
  }

  return s;
}

/**
 * Decides whether the Emby / Web client should receive an HTTP 302 redirect directly to the
 * allowlisted CDN (zero server bandwidth) instead of server-side buffering.
 */
export function shouldRedirectPoster302(
  rawUrl: string,
  mode: PosterDeliveryMode = 'smart_302'
): { redirect: boolean; targetUrl?: string; kind?: 'tmdb' | 'douban' | 'bangumi' } {
  const check = isAllowedExternalPosterUrl(rawUrl);
  if (!check.allowed || !check.parsed || !check.kind) {
    return { redirect: false };
  }
  if (mode !== 'smart_302') {
    return { redirect: false, targetUrl: check.parsed.toString(), kind: check.kind };
  }

  // Bangumi & Douban can always 302 directly to CDN for Emby/native clients (zero server upload)
  if (check.kind === 'bangumi' || check.kind === 'douban') {
    return { redirect: true, targetUrl: check.parsed.toString(), kind: check.kind };
  }

  // TMDB: 302 direct if no TMDB-only proxy is configured OR a custom TMDB image mirror is set.
  // If user configured `tmdb_proxy` with default `image.tmdb.org`, proxy & disk-cache on server
  // so clients without local proxy still load TMDB posters reliably.
  const tmdbNet = getTmdbNetworkConfig();
  const hasProxy = Boolean(tmdbNet.proxyUrl.trim());
  const hasCustomImageMirror =
    Boolean(tmdbNet.imageBase.trim()) &&
    tmdbNet.imageBase.replace(/\/+$/, '').toLowerCase() !== 'https://image.tmdb.org';
  if (!hasProxy || hasCustomImageMirror) {
    return { redirect: true, targetUrl: check.parsed.toString(), kind: 'tmdb' };
  }

  return { redirect: false, targetUrl: check.parsed.toString(), kind: 'tmdb' };
}

function readFromDiskCache(hashHex: string): CachedPosterData | null {
  const paths = safeCachePaths(hashHex);
  if (!paths) return null;
  try {
    if (!fs.existsSync(paths.binPath) || !fs.existsSync(paths.metaPath)) return null;
    const stat = fs.statSync(paths.binPath);
    if (Date.now() - stat.mtimeMs > DISK_TTL_MS) {
      fs.rmSync(paths.binPath, { force: true });
      fs.rmSync(paths.metaPath, { force: true });
      return null;
    }
    const meta = JSON.parse(fs.readFileSync(paths.metaPath, 'utf8')) as {
      contentType?: string;
      etag?: string;
    };
    const data = fs.readFileSync(paths.binPath);
    if (data.length === 0) return null;
    return {
      data,
      contentType: meta.contentType || 'image/jpeg',
      etag: meta.etag || `"cs-${hashHex.slice(0, 16)}"`,
    };
  } catch {
    return null;
  }
}

function writeToDiskCache(hashHex: string, entry: CachedPosterData): void {
  const paths = safeCachePaths(hashHex);
  if (!paths) return;
  try {
    fs.writeFileSync(paths.binPath, entry.data);
    fs.writeFileSync(
      paths.metaPath,
      JSON.stringify({ contentType: entry.contentType, etag: entry.etag, cachedAt: Date.now() }),
      'utf8'
    );
    maybePruneDiskCache();
  } catch (err) {
    // Non-fatal if disk is read-only or full, but log poster cache write failures.
    console.warn(`[CloudSub:posterCache] Failed to write poster disk cache (${hashHex.slice(0, 12)}):`, err);
  }
}

function maybePruneDiskCache(): void {
  const now = Date.now();
  if (now - lastPruneAt < PRUNE_INTERVAL_MS) return;
  lastPruneAt = now;
  try {
    const dir = getPosterCacheDir();
    if (!fs.existsSync(dir)) return;
    const files = fs.readdirSync(dir).filter((f) => f.endsWith('.bin'));
    const entries: Array<{ hash: string; size: number; mtimeMs: number }> = [];
    let totalBytes = 0;

    for (const f of files) {
      const hash = f.slice(0, -4);
      const binPath = path.resolve(dir, f);
      try {
        const st = fs.statSync(binPath);
        if (now - st.mtimeMs > DISK_TTL_MS) {
          fs.rmSync(binPath, { force: true });
          fs.rmSync(path.resolve(dir, `${hash}.json`), { force: true });
          continue;
        }
        totalBytes += st.size;
        entries.push({ hash, size: st.size, mtimeMs: st.mtimeMs });
      } catch {
        // Safe to ignore: cache file may be concurrently evicted/cleared between readdirSync and statSync; skip entry.
      }
    }

    if (totalBytes > MAX_DISK_BYTES) {
      entries.sort((a, b) => a.mtimeMs - b.mtimeMs);
      for (const e of entries) {
        if (totalBytes <= MAX_DISK_BYTES * 0.8) break;
        fs.rmSync(path.resolve(dir, `${e.hash}.bin`), { force: true });
        fs.rmSync(path.resolve(dir, `${e.hash}.json`), { force: true });
        totalBytes -= e.size;
      }
    }
  } catch (err) {
    // Non-fatal background prune failure, but log so unbounded disk cache growth or directory I/O errors are visible.
    console.warn('[CloudSub:posterCache] Background poster disk cache prune failed:', err);
  }
}

/**
 * Fetches an allowlisted poster with hot-memory -> disk -> in-flight coalesced upstream lookup.
 */
export async function getCachedPosterImage(rawUrl: string): Promise<{
  ok: boolean;
  status: number;
  cached?: boolean;
  data?: Buffer;
  contentType?: string;
  etag?: string;
}> {
  const check = isAllowedExternalPosterUrl(rawUrl);
  if (!check.allowed || !check.parsed) {
    return { ok: false, status: 403 };
  }
  const canonicalUrl = check.parsed.toString();
  const hashHex = hashUrlKey(canonicalUrl);
  const now = Date.now();

  // 1. Hot memory cache
  const memHit = hotMemCache.get(hashHex);
  if (memHit && memHit.expiresAt > now) {
    return {
      ok: true,
      status: 200,
      cached: true,
      data: memHit.data,
      contentType: memHit.contentType,
      etag: memHit.etag,
    };
  }

  // 2. Persistent disk cache
  const diskHit = readFromDiskCache(hashHex);
  if (diskHit) {
    hotMemCache.set(hashHex, { ...diskHit, expiresAt: now + HOT_MEM_TTL_MS });
    trimHotMem();
    return {
      ok: true,
      status: 200,
      cached: true,
      data: diskHit.data,
      contentType: diskHit.contentType,
      etag: diskHit.etag,
    };
  }

  // 3. In-flight deduplication
  let pending = inFlightFetches.get(hashHex);
  if (!pending) {
    pending = (async () => {
      const fetched = await fetchAllowlistedPosterImage(canonicalUrl);
      if (!fetched.ok || !fetched.data) return null;
      const entry: CachedPosterData = {
        data: fetched.data,
        contentType: fetched.contentType || 'image/jpeg',
        etag: `"cs-${hashHex.slice(0, 16)}"`,
      };
      hotMemCache.set(hashHex, { ...entry, expiresAt: Date.now() + HOT_MEM_TTL_MS });
      trimHotMem();
      writeToDiskCache(hashHex, entry);
      return entry;
    })().finally(() => {
      inFlightFetches.delete(hashHex);
    });
    inFlightFetches.set(hashHex, pending);
  }

  const resolved = await pending;
  if (!resolved) {
    return { ok: false, status: 502 };
  }
  return {
    ok: true,
    status: 200,
    cached: false,
    data: resolved.data,
    contentType: resolved.contentType,
    etag: resolved.etag,
  };
}

/**
 * Unified HTTP responder for Emby & Web poster requests:
 * supports smart 302 redirect, ETag / 304 revalidation, and disk-cached fallback.
 */
export async function serveOptimizedPosterResponse(params: {
  rawUrl: string;
  preset?: 'thumb' | 'poster' | 'backdrop';
  deliveryMode?: PosterDeliveryMode;
  allow302?: boolean;
  req?: IncomingMessage;
  res: ServerResponse;
}): Promise<void> {
  const { res } = params;
  const optimizedUrl = optimizePosterUrlForPreset(params.rawUrl, params.preset || 'thumb');
  const check = isAllowedExternalPosterUrl(optimizedUrl);
  if (!check.allowed || !check.parsed) {
    res.statusCode = 403;
    res.end();
    return;
  }

  if (params.allow302) {
    const decision = shouldRedirectPoster302(optimizedUrl, params.deliveryMode || 'smart_302');
    if (decision.redirect && decision.targetUrl) {
      res.statusCode = 302;
      res.setHeader('Location', decision.targetUrl);
      res.setHeader('Cache-Control', 'public, max-age=86400');
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.end();
      return;
    }
  }

  const hashHex = hashUrlKey(check.parsed.toString());
  const expectedEtag = `"cs-${hashHex.slice(0, 16)}"`;
  const ifNoneMatch = String(params.req?.headers['if-none-match'] || '').trim();
  if (ifNoneMatch && ifNoneMatch === expectedEtag) {
    res.statusCode = 304;
    res.setHeader('ETag', expectedEtag);
    res.setHeader('Cache-Control', 'public, max-age=604800, immutable');
    res.end();
    return;
  }

  const fetched = await getCachedPosterImage(optimizedUrl);
  if (!fetched.ok || !fetched.data) {
    res.statusCode = fetched.status || 404;
    res.end();
    return;
  }

  res.statusCode = 200;
  res.setHeader('Content-Type', fetched.contentType || 'image/jpeg');
  res.setHeader('Content-Length', String(fetched.data.length));
  res.setHeader('ETag', fetched.etag || expectedEtag);
  res.setHeader('Cache-Control', 'public, max-age=604800, immutable');
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.end(fetched.data);
}

export function getPosterCacheStats(): {
  fileCount: number;
  totalBytes: number;
  memCount: number;
  maxBytes: number;
} {
  let fileCount = 0;
  let totalBytes = 0;
  try {
    const dir = getPosterCacheDir();
    if (fs.existsSync(dir)) {
      for (const f of fs.readdirSync(dir)) {
        if (!f.endsWith('.bin')) continue;
        try {
          const st = fs.statSync(path.resolve(dir, f));
          fileCount += 1;
          totalBytes += st.size;
        } catch {
          // Safe to ignore: cache file may be concurrently pruned/cleared between readdirSync and statSync.
        }
      }
    }
  } catch (err) {
    // Non-fatal: return partial/zero disk stats, but log cache directory read failures.
    console.warn('[CloudSub:posterCache] Failed to read poster cache directory for stats:', err);
  }
  return {
    fileCount,
    totalBytes,
    memCount: hotMemCache.size,
    maxBytes: MAX_DISK_BYTES,
  };
}

export function clearPosterCache(): { removedFiles: number; freedBytes: number } {
  hotMemCache.clear();
  let removedFiles = 0;
  let freedBytes = 0;
  try {
    const dir = getPosterCacheDir();
    if (fs.existsSync(dir)) {
      for (const f of fs.readdirSync(dir)) {
        const full = path.resolve(dir, f);
        try {
          const st = fs.statSync(full);
          if (f.endsWith('.bin')) {
            removedFiles += 1;
            freedBytes += st.size;
          }
          fs.rmSync(full, { force: true });
        } catch (err) {
          // Ignore benign ENOENT race from concurrent eviction, but log real permission/IO deletion failures.
          if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
            console.warn(`[CloudSub:posterCache] Failed to remove poster cache file (${f}):`, err);
          }
        }
      }
    }
  } catch (err) {
    // Non-fatal: return partial clear counts, but log cache directory read failures.
    console.warn('[CloudSub:posterCache] Failed to clear poster cache directory:', err);
  }
  return { removedFiles, freedBytes };
}
