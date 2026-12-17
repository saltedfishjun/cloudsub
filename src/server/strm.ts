import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  compareQualityProfiles,
  computeUnifiedQualityScore,
  parseQualityProfile,
  type QualityProfile,
} from '../lib/qualityProfile.ts';
import type { Subscription } from '../types/cloudsub.ts';
import {
  delete115Real,
  emit115Alert,
  get115RateLimitState,
  list115AllFilesReal,
  list115FilesReal,
  notify115ExternalRateLimit,
  runWith115Priority,
  saveCloud115FolderSnapshot,
  splitCloudPathSegments,
  type LibraryRectifyExecPlan,
  type P115FileEntry,
} from './drivers.ts';
import { m115Decode, m115Encode, m115GenerateKey } from './m115Crypto.ts';
import {
  collectShowExistingSeasonEps,
  evaluateTvFileEpisodeBounds,
  parseSeasonFolderNumber,
  type ResolvedRectifyShowMeta,
  type TvEpisodeBoundsEval,
} from './rectifyCore.ts';

const UA_115 =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36 115Browser/27.0.6.7';

const VIDEO_EXT_RE = /\.(mkv|mp4|avi|ts|m2ts|mov|wmv|flv|webm|iso|rmvb)$/i;
const SUBTITLE_EXT_RE = /\.(ass|srt|ssa|sub|sup|vtt|idx)$/i;
const THUMB_EXT_RE = /\.(jpg|jpeg|png|webp)$/i;
const PICKCODE_RE = /^[A-Za-z0-9]{6,32}$/;
const STRM_ANCHOR_FILE = '.cloudsub_strm_anchor';
const STRM_MANIFEST_FILE = '.cloudsub_strm_manifest.json';

export interface StrmManifestEntry {
  relPath: string;
  fid: string;
  pickCode: string;
  fileName: string;
  syncedAt: number;
}

export const UA_115_PLAY = UA_115;

let m115ProApiDecoderOverride: ((data: string, key16: Buffer) => string) | null = null;

/**
 * Test-only hook to inject a plaintext decoder for mocked `proapi.115.com/app/chrome/downurl`
 * responses (since 115's RSA private key is server-side). Pass `null` to restore production `m115Decode`.
 */
export function setM115ProApiDecoderForTest(
  fn: ((data: string, key16: Buffer) => string) | null
): void {
  m115ProApiDecoderOverride = fn;
}

interface DirectLinkCacheEntry {
  url: string;
  fileName: string;
  fileSize: number;
  expiresAt: number;
}

interface VideoPlayCacheEntry {
  videoUrl: string;
  fileName: string;
  fileSize: number;
  durationSec?: number;
  width?: number;
  height?: number;
  definitions: Record<string, string>;
  expiresAt: number;
}

const proDirectLinkCache = new Map<string, DirectLinkCacheEntry>();
const directLinkCache = new Map<string, DirectLinkCacheEntry>();
const videoPlayCache = new Map<string, VideoPlayCacheEntry>();

const MAX_PRO_LINK_CACHE = 1200;
const MAX_DIRECT_LINK_CACHE = 800;
const MAX_VIDEO_PLAY_CACHE = 800;

/**
 * Periodically removes expired entries from 115 direct-link and video-play caches
 * so idle memory stays flat during 24/7 low-spec operation.
 */
export function pruneExpiredStreamCaches(): number {
  const now = Date.now();
  let removed = 0;
  const sweep = <T extends { expiresAt: number }>(map: Map<string, T>, cap: number) => {
    for (const [k, v] of map.entries()) {
      if (v.expiresAt <= now) {
        map.delete(k);
        removed += 1;
      }
    }
    while (map.size > cap) {
      const oldest = map.keys().next().value;
      if (oldest === undefined) break;
      map.delete(oldest);
      removed += 1;
    }
  };
  sweep(proDirectLinkCache, MAX_PRO_LINK_CACHE);
  sweep(directLinkCache, MAX_DIRECT_LINK_CACHE);
  sweep(videoPlayCache, MAX_VIDEO_PLAY_CACHE);
  return removed;
}

/**
 * Evicts cached 115 direct/video URLs for removed dead-link pickCodes.
 */
export function clear115DirectLinkCachesForPickCodes(pickCodes: string[]): number {
  const pcSet = new Set(pickCodes.map((p) => String(p || '').trim()).filter(Boolean));
  if (pcSet.size === 0) return 0;
  let removed = 0;
  const evict = <T>(map: Map<string, T>) => {
    for (const key of map.keys()) {
      const prefix = key.split(':')[0];
      if (pcSet.has(prefix)) {
        map.delete(key);
        removed += 1;
      }
    }
  };
  evict(proDirectLinkCache);
  evict(directLinkCache);
  evict(videoPlayCache);
  return removed;
}

let manifestLookupCache: {
  root: string;
  mtimeMs: number;
  checkedAt: number;
  byRelPath: Map<string, string>;
  byBaseName: Map<string, string[]>;
} | null = null;

export function sanitizeClientUserAgent(rawUa?: string): string {
  const cleaned = String(rawUa || '')
    .replace(/[\r\n\x00-\x1f\x7f]/g, ' ')
    .trim()
    .slice(0, 256);
  return cleaned || UA_115;
}

export function isSafeRedirectCdnUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    return (parsed.protocol === 'https:' || parsed.protocol === 'http:') && Boolean(parsed.hostname);
  } catch {
    return false;
  }
}

export function isValidPickCode(pc: string): boolean {
  return PICKCODE_RE.test(pc.trim());
}

export function signPickCode(pickCode: string, secret: string): string {
  return crypto
    .createHmac('sha256', secret)
    .update(`115:${pickCode.trim()}`)
    .digest('hex')
    .slice(0, 24);
}

export function verifyPickCodeSig(pickCode: string, sig: string, secret: string): boolean {
  if (!isValidPickCode(pickCode) || !sig || !secret) return false;
  const expected = signPickCode(pickCode, secret);
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(sig.trim(), 'utf8');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

export function signHlsTargetUrl(pickCode: string, targetUrl: string, secret: string): string {
  return crypto
    .createHmac('sha256', secret)
    .update(`hls:${pickCode.trim()}:${targetUrl}`)
    .digest('hex')
    .slice(0, 24);
}

export function verifyHlsTargetUrl(
  pickCode: string,
  targetUrl: string,
  sig: string,
  secret: string
): boolean {
  if (!isValidPickCode(pickCode) || !targetUrl || !sig || !secret) return false;
  const expected = signHlsTargetUrl(pickCode, targetUrl, secret);
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(sig.trim(), 'utf8');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function isPrivateOrLocalHostname(rawHost: string): boolean {
  const host = String(rawHost || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!host) return true;
  if (
    host === 'localhost' ||
    host === '0.0.0.0' ||
    host === '::1' ||
    host === '::' ||
    host.endsWith('.local') ||
    host.endsWith('.localhost') ||
    host.endsWith('.internal') ||
    host.endsWith('.arpa')
  ) {
    return true;
  }
  // IPv4 private / loopback / link-local / CGNAT / metadata checks
  const ipv4 = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (ipv4) {
    const [a, b] = [Number(ipv4[1]), Number(ipv4[2])];
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    if (a >= 224) return true;
    return false;
  }
  // IPv6 ULA / link-local / loopback checks
  if (host.includes(':')) {
    if (
      host.startsWith('fc') ||
      host.startsWith('fd') ||
      host.startsWith('fe8') ||
      host.startsWith('fe9') ||
      host.startsWith('fea') ||
      host.startsWith('feb') ||
      host.startsWith('::ffff:127.') ||
      host.startsWith('::ffff:10.') ||
      host.startsWith('::ffff:192.168.') ||
      host.startsWith('::ffff:169.254.')
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Validates target URLs for CloudSub's HMAC-signed `/api/strm/hls` proxy.
 * 115's `/files/video` playlists and TS segments frequently reside on `v.anxia.com`,
 * `*.115cdn.net`, `*.115.com`, and domestic multi-CDN edges (Tencent/Aliyun/Volcengine/etc.).
 * Every URL passed to `/api/strm/hls` is already HMAC-signed with `strm_secret` from
 * server-fetched 115 responses, so blocking private/loopback/internal hosts prevents SSRF
 * without breaking real 115 CDN playback.
 */
export function isAllowed115HlsHost(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return false;
    if (!parsed.hostname) return false;
    return !isPrivateOrLocalHostname(parsed.hostname);
  } catch {
    return false;
  }
}

/**
 * Rewrites all stream/segment/key URIs inside a 115 HLS (.m3u8) playlist so browsers / Emby
 * fetch every variant playlist and .ts/.m4s segment through CloudSub's authenticated proxy
 * (which attaches the 115 Cookie + fixed 115Browser UA required by 115's se=u,ua CDN check).
 * Passing `proxyOriginPrefix: ''` emits root-relative `/api/strm/hls?...` URLs which work
 * identically over HTTP and HTTPS reverse proxies with zero Mixed-Content failures.
 */
export function rewrite115M3u8ToProxy(params: {
  m3u8Text: string;
  baseUrl: string;
  proxyOriginPrefix: string;
  pickCode: string;
  pickCodeSig: string;
  secret: string;
}): string {
  const { m3u8Text, baseUrl, proxyOriginPrefix, pickCode, pickCodeSig, secret } = params;
  const prefix = String(proxyOriginPrefix || '').replace(/\/+$/, '');
  const makeProxyUrl = (rawRef: string): string => {
    try {
      const resolved = new URL(rawRef.trim(), baseUrl).toString();
      if (!isAllowed115HlsHost(resolved)) return rawRef;
      const u = Buffer.from(resolved, 'utf8').toString('base64url');
      const us = signHlsTargetUrl(pickCode, resolved, secret);
      const qs = new URLSearchParams({ pc: pickCode, sign: pickCodeSig, u, us });
      return `${prefix}/api/strm/hls?${qs.toString()}`;
    } catch {
      return rawRef;
    }
  };

  return m3u8Text
    .split(/\r?\n/)
    .map((line) => {
      const trimmed = line.trim();
      if (!trimmed) return line;
      if (trimmed.startsWith('#')) {
        // Rewrite URI="..." attributes inside #EXT-X-KEY, #EXT-X-MAP, #EXT-X-MEDIA, etc.
        return line.replace(/URI="([^"]+)"/g, (_m, uri: string) => `URI="${makeProxyUrl(uri)}"`);
      }
      return makeProxyUrl(trimmed);
    })
    .join('\n');
}

export function sanitizeFsSegment(raw: string): string {
  const cleaned = String(raw || '')
    .replace(/[\x00-\x1f]/g, '')
    .replace(/[/\\:*?"<>|]/g, '_')
    .replace(/^\.+$/, '_')
    .trim();
  return cleaned || '_';
}

/**
 * Resolves a safe .strm path confined strictly inside strmRoot.
 * Enforces path.resolve + trailing path.sep boundary check to prevent traversal.
 */
export function resolveSafeStrmPath(
  strmRoot: string,
  relativeSegments: string[],
  mediaFileName: string
): string {
  const rootResolved = path.resolve(strmRoot || path.resolve(process.cwd(), 'data', 'strm'));
  const safeSegments = relativeSegments
    .filter((s) => s.trim() !== '')
    .map(sanitizeFsSegment);
  const baseName = sanitizeFsSegment(mediaFileName.replace(VIDEO_EXT_RE, '')) + '.strm';
  const targetPath = path.resolve(rootResolved, ...safeSegments, baseName);

  if (!targetPath.startsWith(rootResolved + path.sep)) {
    throw new Error('STRM 目标路径越界，已拒绝写入');
  }
  return targetPath;
}

export function buildStrmPlayUrl(params: {
  baseUrl: string;
  pickCode: string;
  secret: string;
  fileName?: string;
}): string {
  const cleanBase = (params.baseUrl || 'http://127.0.0.1:3000').trim().replace(/\/+$/, '');
  const pc = params.pickCode.trim();
  const sign = signPickCode(pc, params.secret);
  const qs = new URLSearchParams({ pc, sign });
  if (params.fileName) {
    qs.set('name', params.fileName.slice(0, 120));
  }
  return `${cleanBase}/api/strm/play?${qs.toString()}`;
}

export function writeStrmFile(params: {
  strmRoot: string;
  baseUrl: string;
  secret: string;
  relativeSegments: string[];
  mediaFileName: string;
  pickCode: string;
}): { ok: boolean; strmPath?: string; changed: boolean; url?: string; error?: string } {
  try {
    if (!isValidPickCode(params.pickCode)) {
      return { ok: false, changed: false, error: '无效的 115 pickcode' };
    }
    const strmPath = resolveSafeStrmPath(
      params.strmRoot,
      params.relativeSegments,
      params.mediaFileName
    );
    const playUrl = buildStrmPlayUrl({
      baseUrl: params.baseUrl,
      pickCode: params.pickCode,
      secret: params.secret,
      fileName: params.mediaFileName,
    });

    const parent = path.dirname(strmPath);
    if (!fs.existsSync(parent)) {
      fs.mkdirSync(parent, { recursive: true });
    }

    if (fs.existsSync(strmPath)) {
      const existing = fs.readFileSync(strmPath, 'utf8').trim();
      if (existing === playUrl) {
        return { ok: true, strmPath, changed: false, url: playUrl };
      }
    }

    fs.writeFileSync(strmPath, `${playUrl}\n`, 'utf8');
    return { ok: true, strmPath, changed: true, url: playUrl };
  } catch (err) {
    return { ok: false, changed: false, error: (err as Error).message };
  }
}

function matchCompanionSidecarSuffix(fileName: string, stem: string): string | null {
  if (!fileName || !stem) return null;
  const lower = fileName.toLowerCase();
  const stemLower = stem.toLowerCase();
  if (!lower.startsWith(stemLower) || fileName.length <= stem.length) return null;
  const suffix = fileName.slice(stem.length);
  const suffixLower = suffix.toLowerCase();
  // Exact episode/movie NFO: <stem>.nfo
  if (suffixLower === '.nfo') return suffix;
  // Exact episode thumb: <stem>-thumb.(jpg|jpeg|png|webp)
  if (suffixLower.startsWith('-thumb.') && THUMB_EXT_RE.test(suffixLower)) return suffix;
  // Sibling subtitle with strict delimiter boundary so E01 never matches E010
  if (SUBTITLE_EXT_RE.test(suffixLower) && /^[.\-_ ]/.test(suffix)) return suffix;
  return null;
}

/**
 * Safely deletes companion sidecar files (<stem>.nfo, <stem>-thumb.*, and delimiter-bounded
 * sibling subtitles) for a deleted .strm file, strictly confined inside strmRoot.
 * Never removes show/season-level metadata (tvshow.nfo, season.nfo, poster.jpg, fanart.jpg).
 */
export function removeCompanionSidecarsForStrm(strmRoot: string, strmAbs: string): number {
  const rootResolved = getStrmRootResolved(strmRoot);
  const resolvedStrm = path.resolve(strmAbs);
  if (!resolvedStrm.startsWith(rootResolved + path.sep)) return 0;
  if (!resolvedStrm.toLowerCase().endsWith('.strm')) return 0;
  const dir = path.dirname(resolvedStrm);
  const stem = path.basename(resolvedStrm).replace(/\.strm$/i, '');
  if (!stem || !fs.existsSync(dir)) return 0;
  let removed = 0;
  let ents: fs.Dirent[];
  try {
    ents = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return 0;
  }
  for (const ent of ents) {
    if (!ent.isFile()) continue;
    if (!matchCompanionSidecarSuffix(ent.name, stem)) continue;
    const targetAbs = path.resolve(dir, ent.name);
    if (!targetAbs.startsWith(rootResolved + path.sep)) continue;
    try {
      fs.unlinkSync(targetAbs);
      removed += 1;
    } catch (err) {
      // Leaves an orphan .nfo/subtitle/thumb next to a deleted .strm; keep going with other sidecars.
      console.warn(`[CloudSub:strm] 删除伴生文件失败 (${targetAbs}):`, err);
    }
  }
  return removed;
}

/**
 * Safely moves/renames companion sidecar files (<stem>.nfo, <stem>-thumb.*, and delimiter-bounded
 * sibling subtitles) alongside a relocated or renamed .strm file, strictly confined inside strmRoot.
 */
export function moveCompanionSidecarsForStrm(
  strmRoot: string,
  srcStrmAbs: string,
  dstStrmAbs: string,
  moveFn: (src: string, dst: string) => void = safeMoveFileSync
): number {
  const rootResolved = getStrmRootResolved(strmRoot);
  const srcResolved = path.resolve(srcStrmAbs);
  const dstResolved = path.resolve(dstStrmAbs);
  if (
    !srcResolved.startsWith(rootResolved + path.sep) ||
    !dstResolved.startsWith(rootResolved + path.sep)
  ) {
    return 0;
  }
  const srcDir = path.dirname(srcResolved);
  const dstDir = path.dirname(dstResolved);
  const srcStem = path.basename(srcResolved).replace(/\.[^.]+$/, '');
  const dstStem = path.basename(dstResolved).replace(/\.[^.]+$/, '');
  if (!srcStem || !dstStem || !fs.existsSync(srcDir)) return 0;
  let moved = 0;
  let ents: fs.Dirent[];
  try {
    ents = fs.readdirSync(srcDir, { withFileTypes: true });
  } catch {
    return 0;
  }
  for (const ent of ents) {
    if (!ent.isFile()) continue;
    const suffix = matchCompanionSidecarSuffix(ent.name, srcStem);
    if (!suffix) continue;
    const subSrc = path.resolve(srcDir, ent.name);
    const subDst = path.resolve(dstDir, `${dstStem}${suffix}`);
    if (
      !subSrc.startsWith(rootResolved + path.sep) ||
      !subDst.startsWith(rootResolved + path.sep) ||
      subSrc === subDst
    ) {
      continue;
    }
    try {
      if (fs.existsSync(subSrc)) {
        moveFn(subSrc, subDst);
        moved += 1;
      }
    } catch (err) {
      // Best-effort per sidecar, but a failed move leaves it orphaned under the old name.
      console.warn(`[CloudSub:strm] 迁移伴生文件失败 (${subSrc} -> ${subDst}):`, err);
    }
  }
  return moved;
}

/**
 * Removes local .strm files (and companion sidecars + manifest entries) for a list of deleted
 * 115 video filenames/fids inside a specific relative folder, without touching any other folder.
 */
export function removeStrmFilesInFolder(params: {
  strmRoot: string;
  relativeSegments: string[];
  removedFileNames: string[];
  removedFids?: string[];
}): number {
  const root = getStrmRootResolved(params.strmRoot);
  if (!fs.existsSync(root)) return 0;
  let removed = 0;
  let manifestDirty = false;
  const manifest = loadStrmManifest(root);
  const fidSet = new Set((params.removedFids || []).filter(Boolean));
  const touchedDirs = new Set<string>();

  for (const name of params.removedFileNames) {
    if (!name) continue;
    try {
      const strmPath = resolveSafeStrmPath(root, params.relativeSegments, name);
      if (fs.existsSync(strmPath)) {
        fs.unlinkSync(strmPath);
        removed += 1;
        removeCompanionSidecarsForStrm(root, strmPath);
        touchedDirs.add(path.dirname(strmPath));
      }
      const rel = path.relative(root, strmPath).split(path.sep).join('/');
      if (manifest[rel]) {
        delete manifest[rel];
        manifestDirty = true;
      }
    } catch (err) {
      // Covers both the path-escape guard and unlink failures; either way this .strm was NOT removed.
      console.warn(`[CloudSub:strm] 删除 115 已删文件对应的 STRM 失败 (${name}):`, err);
    }
  }

  if (fidSet.size > 0) {
    for (const [rel, entry] of Object.entries(manifest)) {
      if (!entry?.fid || !fidSet.has(entry.fid)) continue;
      const abs = path.resolve(root, rel);
      if (abs.startsWith(root + path.sep) && fs.existsSync(abs)) {
        try {
          fs.unlinkSync(abs);
          removed += 1;
          removeCompanionSidecarsForStrm(root, abs);
          touchedDirs.add(path.dirname(abs));
        } catch (err) {
          // The manifest entry is still dropped below, so log the dead .strm left on disk
          // (a later full sync's orphan prune will catch it).
          console.warn(`[CloudSub:strm] 按 fid 删除 STRM 失败 (${rel}):`, err);
        }
      }
      delete manifest[rel];
      manifestDirty = true;
    }
  }

  for (const d of touchedDirs) {
    pruneEmptyAncestorDirs(d, root);
  }
  if (manifestDirty) {
    saveStrmManifest(root, manifest);
  }
  return removed;
}

export function getStrmRootResolved(strmRoot: string): string {
  return path.resolve(strmRoot || path.resolve(process.cwd(), 'data', 'strm'));
}

export function loadStrmManifest(strmRoot: string): Record<string, StrmManifestEntry> {
  const root = getStrmRootResolved(strmRoot);
  const manifestPath = path.join(root, STRM_MANIFEST_FILE);
  if (!fs.existsSync(manifestPath)) return {};
  try {
    const raw = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as Record<string, StrmManifestEntry>;
    return raw && typeof raw === 'object' ? raw : {};
  } catch {
    return {};
  }
}

export function saveStrmManifest(strmRoot: string, manifest: Record<string, StrmManifestEntry>): void {
  const root = getStrmRootResolved(strmRoot);
  if (!fs.existsSync(root)) fs.mkdirSync(root, { recursive: true });
  const anchorPath = path.join(root, STRM_ANCHOR_FILE);
  if (!fs.existsSync(anchorPath)) {
    fs.writeFileSync(anchorPath, `cloudsub_strm_initialized=${new Date().toISOString()}\n`, 'utf8');
  }
  const manifestPath = path.join(root, STRM_MANIFEST_FILE);
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), 'utf8');
}

export function recordStrmManifestEntry(params: {
  strmRoot: string;
  strmPath: string;
  fid: string;
  pickCode: string;
  fileName: string;
}): void {
  try {
    const root = getStrmRootResolved(params.strmRoot);
    if (!params.strmPath.startsWith(root + path.sep)) return;
    const relPath = path.relative(root, params.strmPath).split(path.sep).join('/');
    const manifest = loadStrmManifest(root);
    manifest[relPath] = {
      relPath,
      fid: params.fid,
      pickCode: params.pickCode,
      fileName: params.fileName,
      syncedAt: Math.floor(Date.now() / 1000),
    };
    saveStrmManifest(root, manifest);
  } catch (err) {
    // The .strm itself is already written, but without a manifest entry fid-based cleanup will miss it.
    console.warn(`[CloudSub:strm] 写入 STRM manifest 失败 (${params.strmPath}):`, err);
  }
}

function resolveSafeSubtitlePath(strmRoot: string, relativeSegments: string[], subFileName: string): string {
  const rootResolved = getStrmRootResolved(strmRoot);
  const safeSegments = relativeSegments.filter((s) => s.trim() !== '').map(sanitizeFsSegment);
  const safeName = sanitizeFsSegment(subFileName);
  const targetPath = path.resolve(rootResolved, ...safeSegments, safeName);
  if (!targetPath.startsWith(rootResolved + path.sep)) {
    throw new Error('字幕目标路径越界，已拒绝写入');
  }
  return targetPath;
}

export function listLocalStrmRelPaths(strmRoot: string, skipTopDirs: string[] = ['_temp']): string[] {
  const root = getStrmRootResolved(strmRoot);
  if (!fs.existsSync(root)) return [];
  const skipSet = new Set(skipTopDirs.map((s) => s.toLowerCase()));
  const results: string[] = [];
  const walk = (dir: string, depth: number) => {
    if (depth > 8) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (depth === 0 && ent.isDirectory() && skipSet.has(ent.name.toLowerCase())) {
        continue;
      }
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        walk(full, depth + 1);
      } else if (ent.isFile() && ent.name.toLowerCase().endsWith('.strm')) {
        results.push(path.relative(root, full).split(path.sep).join('/'));
      }
    }
  };
  walk(root, 0);
  return results;
}

function pruneEmptyLocalDirs(dir: string, root: string, depth = 0): void {
  if (depth > 8 || !fs.existsSync(dir)) return;
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const ent of entries) {
    if (ent.isDirectory()) {
      pruneEmptyLocalDirs(path.join(dir, ent.name), root, depth + 1);
    }
  }
  if (dir !== root) {
    try {
      const after = fs.readdirSync(dir);
      if (after.length === 0) fs.rmdirSync(dir);
    } catch {
      // Safe to ignore: pruning empty dirs is cosmetic; a race with a concurrent writer (ENOTEMPTY)
      // or an already-removed dir (ENOENT) is expected, and the next prune pass retries.
    }
  }
}

export function deleteLocalStrmRelPaths(strmRoot: string, relPaths: string[]): number {
  const rootResolved = getStrmRootResolved(strmRoot);
  let removed = 0;
  for (const rel of relPaths) {
    const cleanRel = String(rel || '').replace(/\\/g, '/').replace(/^\/+/, '');
    if (!cleanRel || cleanRel.includes('..')) continue;
    const full = path.resolve(rootResolved, cleanRel);
    if (!full.startsWith(rootResolved + path.sep)) continue;
    try {
      if (fs.existsSync(full) && fs.statSync(full).isFile()) {
        fs.unlinkSync(full);
        removed += 1;
        if (full.toLowerCase().endsWith('.strm')) {
          removeCompanionSidecarsForStrm(rootResolved, full);
        }
      }
    } catch (err) {
      // Requested deletion did not happen; the returned count already excludes it.
      console.warn(`[CloudSub:strm] 删除本地 STRM 失败 (${cleanRel}):`, err);
    }
  }
  if (removed > 0) {
    pruneEmptyLocalDirs(rootResolved, rootResolved);
  }
  return removed;
}

export function cleanupTempStrmSubdir(params: {
  strmRoot: string;
  tempSubdir: string;
  targetDirRel?: string;
  targetFileRels?: string[];
}): { removedFiles: number } {
  const rootResolved = getStrmRootResolved(params.strmRoot);
  const safeSub = sanitizeFsSegment(params.tempSubdir || '_temp');
  const tempRoot = path.resolve(rootResolved, safeSub);
  if (!tempRoot.startsWith(rootResolved + path.sep)) {
    return { removedFiles: 0 };
  }
  let removedFiles = 0;

  if (Array.isArray(params.targetFileRels) && params.targetFileRels.length > 0) {
    for (const rel of params.targetFileRels) {
      const cleanRel = String(rel || '').replace(/\\/g, '/').replace(/^\/+/, '');
      if (!cleanRel || cleanRel.includes('..')) continue;
      const full = path.resolve(rootResolved, cleanRel);
      if (!full.startsWith(tempRoot + path.sep)) continue;
      try {
        if (fs.existsSync(full) && fs.statSync(full).isFile()) {
          fs.unlinkSync(full);
          removedFiles += 1;
        }
      } catch (err) {
        // Leftover temp file would accumulate under the temp subdir.
        console.warn(`[CloudSub:strm] 清理临时 STRM 文件失败 (${cleanRel}):`, err);
      }
    }
  }

  if (params.targetDirRel) {
    const cleanDir = String(params.targetDirRel).replace(/\\/g, '/').replace(/^\/+/, '');
    if (cleanDir && !cleanDir.includes('..')) {
      const fullDir = path.resolve(rootResolved, cleanDir);
      if (fullDir.startsWith(tempRoot + path.sep) && fs.existsSync(fullDir)) {
        const removeTree = (d: string, depth: number) => {
          if (depth > 6) return;
          let ents: fs.Dirent[];
          try {
            ents = fs.readdirSync(d, { withFileTypes: true });
          } catch {
            return;
          }
          for (const ent of ents) {
            const p = path.join(d, ent.name);
            if (ent.isDirectory()) {
              removeTree(p, depth + 1);
              try {
                fs.rmdirSync(p);
              } catch {
                // Safe to ignore: removeTree only deletes .strm files, so dirs that still hold other
                // files (nfo/subtitles) are expected to fail with ENOTEMPTY and are kept on purpose.
              }
            } else if (ent.isFile() && ent.name.toLowerCase().endsWith('.strm')) {
              try {
                fs.unlinkSync(p);
                removedFiles += 1;
              } catch (err) {
                // Leftover temp .strm would accumulate under the temp subdir.
                console.warn(`[CloudSub:strm] 清理临时目录中的 STRM 失败 (${p}):`, err);
              }
            }
          }
        };
        removeTree(fullDir, 0);
        try {
          if (fs.readdirSync(fullDir).length === 0) fs.rmdirSync(fullDir);
        } catch {
          // Safe to ignore: same as above, a non-empty dir is intentionally kept, and
          // pruneEmptyLocalDirs(tempRoot) below performs a final sweep.
        }
      }
    }
  }

  if (fs.existsSync(tempRoot)) {
    pruneEmptyLocalDirs(tempRoot, tempRoot);
  }
  return { removedFiles };
}

export function countStrmFiles(strmRoot: string, skipTopDirs: string[] = ['_temp']): number {
  const rootResolved = path.resolve(strmRoot || path.resolve(process.cwd(), 'data', 'strm'));
  if (!fs.existsSync(rootResolved)) return 0;
  const skipSet = new Set(skipTopDirs.map((s) => s.toLowerCase()));
  let total = 0;
  const walk = (dir: string, depth: number) => {
    if (depth > 8) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (depth === 0 && ent.isDirectory() && skipSet.has(ent.name.toLowerCase())) {
        continue;
      }
      if (ent.isDirectory()) {
        walk(path.join(dir, ent.name), depth + 1);
      } else if (ent.isFile() && ent.name.toLowerCase().endsWith('.strm')) {
        total += 1;
      }
    }
  };
  walk(rootResolved, 0);
  return total;
}

/**
 * Extract 115 pickcode from a .strm file body or CloudSub play URL.
 */
export function extractPickCodeFromStrmContent(rawText: string): string | null {
  const text = String(rawText || '').trim();
  if (!text) return null;
  const firstLine = text.split(/\r?\n/)[0]?.trim() || '';
  if (!firstLine) return null;
  try {
    const parsed = new URL(firstLine);
    const pc = (
      parsed.searchParams.get('pc') ||
      parsed.searchParams.get('pickcode') ||
      parsed.searchParams.get('pick_code') ||
      ''
    ).trim();
    if (isValidPickCode(pc)) return pc;
  } catch {
    const match = firstLine.match(/[?&](?:pc|pickcode|pick_code)=([A-Za-z0-9]{6,32})/i);
    if (match && isValidPickCode(match[1])) return match[1];
  }
  return null;
}

function getCachedManifestLookup(strmRoot: string): {
  byRelPath: Map<string, string>;
  byBaseName: Map<string, string[]>;
} {
  const root = getStrmRootResolved(strmRoot);
  const manifestPath = path.join(root, STRM_MANIFEST_FILE);
  const now = Date.now();
  if (
    manifestLookupCache &&
    manifestLookupCache.root === root &&
    now - manifestLookupCache.checkedAt < 10_000
  ) {
    return manifestLookupCache;
  }
  let mtimeMs = 0;
  try {
    mtimeMs = fs.statSync(manifestPath).mtimeMs;
  } catch {
    return { byRelPath: new Map(), byBaseName: new Map() };
  }
  if (
    manifestLookupCache &&
    manifestLookupCache.root === root &&
    manifestLookupCache.mtimeMs === mtimeMs
  ) {
    manifestLookupCache.checkedAt = now;
    return manifestLookupCache;
  }

  const manifest = loadStrmManifest(root);
  const byRelPath = new Map<string, string>();
  const byBaseName = new Map<string, string[]>();
  for (const entry of Object.values(manifest)) {
    if (!entry || !isValidPickCode(entry.pickCode || '')) continue;
    const normRel = String(entry.relPath || '').replace(/\\/g, '/').replace(/^\/+/, '').toLowerCase();
    if (normRel) {
      byRelPath.set(normRel, entry.pickCode);
      const baseNoExt = path.posix.basename(normRel).replace(/\.strm$/i, '');
      if (baseNoExt) {
        const list = byBaseName.get(baseNoExt) || [];
        if (!list.includes(entry.pickCode)) list.push(entry.pickCode);
        byBaseName.set(baseNoExt, list);
      }
    }
    if (entry.fileName) {
      const fnNoExt = String(entry.fileName).replace(VIDEO_EXT_RE, '').toLowerCase();
      if (fnNoExt) {
        const list = byBaseName.get(fnNoExt) || [];
        if (!list.includes(entry.pickCode)) list.push(entry.pickCode);
        byBaseName.set(fnNoExt, list);
      }
    }
  }
  manifestLookupCache = { root, mtimeMs, checkedAt: now, byRelPath, byBaseName };
  return manifestLookupCache;
}

/**
 * Resolves a 115 pickcode from an Emby MediaSource.Path or Item.Path.
 * Supports:
 * 1. Direct CloudSub URL stored in Emby MediaSource.Path (zero disk I/O)
 * 2. Local .strm file confined strictly inside strmRoot (handles Docker mount prefix differences)
 * 3. .cloudsub_strm_manifest.json lookup by relative path suffix or unique basename
 */
export function resolvePickCodeFromEmbyMediaPath(params: {
  mediaPath: string;
  strmRoot: string;
}): { pickCode: string; source: 'inline_url' | 'local_strm' | 'manifest' } | null {
  const raw = String(params.mediaPath || '').trim();
  if (!raw) return null;

  // 1. Direct URL (Emby commonly puts the .strm content URL directly in MediaSource.Path)
  if (/^https?:\/\//i.test(raw) || raw.includes('/api/strm/play')) {
    const pc = extractPickCodeFromStrmContent(raw);
    if (pc) return { pickCode: pc, source: 'inline_url' };
  }

  const rootResolved = getStrmRootResolved(params.strmRoot);
  const normalized = raw.replace(/\\/g, '/');
  const rawSegments = normalized.split('/').filter((s) => s !== '');
  // Reject any path containing explicit traversal segments
  if (rawSegments.some((s) => s === '..' || s === '.')) {
    return null;
  }

  // Convert media file path to candidate .strm relative suffix segments
  const strmSegments = [...rawSegments];
  if (strmSegments.length > 0) {
    const last = strmSegments[strmSegments.length - 1];
    if (!last.toLowerCase().endsWith('.strm')) {
      strmSegments[strmSegments.length - 1] = last.replace(VIDEO_EXT_RE, '') + '.strm';
    }
  }

  // 2. Local .strm lookup strictly confined inside strmRoot
  if (fs.existsSync(rootResolved)) {
    const candidateFiles: string[] = [];
    // If raw is an absolute path already under rootResolved
    if (path.isAbsolute(raw)) {
      const absCandidate = path.resolve(raw);
      if (absCandidate.startsWith(rootResolved + path.sep) && absCandidate.toLowerCase().endsWith('.strm')) {
        candidateFiles.push(absCandidate);
      }
    }
    // Try suffix slices (e.g. Emby path /media/strm/电影/xxx.strm -> strmRoot/电影/xxx.strm)
    const maxStart = Math.max(0, strmSegments.length - 1);
    for (let i = 0; i <= maxStart; i++) {
      const relSlice = strmSegments.slice(i);
      if (relSlice.length === 0 || relSlice.length > 8) continue;
      const candidate = path.resolve(rootResolved, ...relSlice);
      if (candidate.startsWith(rootResolved + path.sep)) {
        candidateFiles.push(candidate);
      }
    }

    const seen = new Set<string>();
    for (const filePath of candidateFiles) {
      if (seen.has(filePath)) continue;
      seen.add(filePath);
      try {
        if (fs.existsSync(filePath) && fs.statSync(filePath).isFile()) {
          const content = fs.readFileSync(filePath, 'utf8').slice(0, 4096);
          const pc = extractPickCodeFromStrmContent(content);
          if (pc) return { pickCode: pc, source: 'local_strm' };
        }
      } catch {
        // Safe to ignore: this is a read-only probe over several candidate paths on the playback hot
        // path; an unreadable candidate just falls through to the next one / the manifest lookup.
      }
    }
  }

  // 3. Manifest lookup by normalized relative suffix or unique basename
  const lookup = getCachedManifestLookup(rootResolved);
  if (lookup.byRelPath.size > 0) {
    for (let i = 0; i < strmSegments.length; i++) {
      const relKey = strmSegments.slice(i).join('/').toLowerCase();
      const pc = lookup.byRelPath.get(relKey);
      if (pc) return { pickCode: pc, source: 'manifest' };
    }
    const baseName = (strmSegments[strmSegments.length - 1] || '')
      .replace(/\.strm$/i, '')
      .toLowerCase();
    if (baseName) {
      const matches = lookup.byBaseName.get(baseName);
      if (matches && matches.length === 1) {
        return { pickCode: matches[0], source: 'manifest' };
      }
    }
  }

  return null;
}

export type P115ResolveErrorKind =
  | 'not_found'
  | 'auth_expired'
  | 'rate_limited'
  | 'not_transcoded'
  | 'transient';

export interface Classify115ResolveFailureInput {
  httpStatus?: number;
  errno?: number | string | null;
  message?: string | null;
  fileStatus?: number | string | null;
  proApiStateTrueEmptyOrFalseUrl?: boolean;
  invalidPickCode?: boolean;
  emptyCookie?: boolean;
  networkError?: boolean;
}

const P115_AUTH_EXPIRED_ERRNOS = new Set([99, 990001]);
const P115_RATE_LIMITED_ERRNOS = new Set([405, 429, 911, 990002, 50038]);
const P115_NOT_FOUND_ERRNOS = new Set([20001, 20018, 20019, 50003, 50028, 70004]);

const P115_AUTH_EXPIRED_MSG_RE =
  /(?:重新登录|未登录|请先登录|登录已过期|登录失效|登录过期|请登录|cookie|invalid\s*cookie|auth\s*expired|not\s*logged\s*in)/i;
const P115_RATE_LIMITED_MSG_RE =
  /(?:频繁|风控|验证码|限流|操作过于频繁|请求过于频繁|请稍后再试|异常访问|人机验证|安全验证|滑块|频率保护|captcha|too\s*many\s*requests|rate\s*limit)/i;
const P115_NOT_TRANSCODED_MSG_RE =
  /(?:仍在转码|暂未生成在线播放流|未转码|not\s*transcoded|transcoding)/i;
const P115_NOT_FOUND_MSG_RE =
  /(?:文件不存在|已被删除|已删除|移入回收站|在回收站|回收站|无效的?\s*(?:文件\s*)?pick\s*code|pick\s*code.*(?:无效|不存在)|找不到该?文件|目标文件不存在|file\s*not\s*found|file\s*deleted|invalid\s*pick\s*code|no\s*such\s*file)/i;

/**
 * Pure semantic classifier for 115 playback / direct-link resolution failures.
 * Priority is safety-first so auth expiry and risk/rate limits ALWAYS dominate `not_found`:
 *   auth_expired > rate_limited > not_transcoded > not_found > transient
 */
export function classify115ResolveFailure(
  input: Classify115ResolveFailureInput
): P115ResolveErrorKind {
  const msg = String(input.message || '').trim();
  const status = typeof input.httpStatus === 'number' && Number.isFinite(input.httpStatus)
    ? input.httpStatus
    : undefined;
  const rawErrno = input.errno;
  const errnoNum =
    rawErrno !== undefined && rawErrno !== null && String(rawErrno).trim() !== ''
      ? Number(rawErrno)
      : NaN;

  // 1. Auth / cookie expiry -> global circuit break (0 deletions)
  if (
    input.emptyCookie ||
    status === 401 ||
    (Number.isFinite(errnoNum) && P115_AUTH_EXPIRED_ERRNOS.has(errnoNum)) ||
    P115_AUTH_EXPIRED_MSG_RE.test(msg)
  ) {
    return 'auth_expired';
  }

  // 2. Rate limit / risk control -> abort batch + backoff (0 deletions)
  if (
    status === 405 ||
    status === 429 ||
    (Number.isFinite(errnoNum) && P115_RATE_LIMITED_ERRNOS.has(errnoNum)) ||
    P115_RATE_LIMITED_MSG_RE.test(msg)
  ) {
    return 'rate_limited';
  }

  // 3. HLS not transcoded yet (file_status !== 1) -> NOT a dead link
  if (
    (input.fileStatus !== undefined &&
      input.fileStatus !== null &&
      String(input.fileStatus).trim() !== '' &&
      Number(input.fileStatus) !== 1) ||
    P115_NOT_TRANSCODED_MSG_RE.test(msg)
  ) {
    return 'not_transcoded';
  }

  // 4. Explicit not found / deleted / recycled / invalid pickcode / ProAPI state=true with missing or url=false
  if (
    input.invalidPickCode ||
    input.proApiStateTrueEmptyOrFalseUrl ||
    (Number.isFinite(errnoNum) && P115_NOT_FOUND_ERRNOS.has(errnoNum)) ||
    P115_NOT_FOUND_MSG_RE.test(msg)
  ) {
    return 'not_found';
  }

  // 5. Timeout / DNS / 5xx / network jitter / size-limit fallback / unknown -> transient retry only
  return 'transient';
}

/**
 * Lightweight 115 cookie health probe (single root directory listing with limit=1)
 * used before confirming orphan STRMs whose parent cid is unknown.
 */
export async function probe115CookieHealthReal(cookie: string): Promise<{
  ok: boolean;
  errorKind?: P115ResolveErrorKind;
  error?: string;
}> {
  if (!String(cookie || '').trim()) {
    return { ok: false, errorKind: 'auth_expired', error: '未配置 115 Cookie' };
  }
  const res = await list115FilesReal(cookie, '0', 1, 0);
  if (res.ok) return { ok: true };
  if (res.rateLimited) {
    return {
      ok: false,
      errorKind: 'rate_limited',
      error: res.error || '115 触发风控/限流保护',
    };
  }
  const kind = classify115ResolveFailure({ message: res.error });
  return {
    ok: false,
    errorKind: kind === 'not_found' ? 'transient' : kind,
    error: res.error || '115 Cookie 健康探针失败',
  };
}

/**
 * Primary true zero-bandwidth original-quality 115 302 direct-link resolver.
 * Uses `POST https://proapi.115.com/app/chrome/downurl` with M115 RSA+XOR cipher
 * and forwards the REAL playing client's User-Agent (so 115 CDN binds the signed
 * original-file URL to the player's UA, allowing HTTP 302 direct playback of 4K REMUX
 * files of any size with zero server video bandwidth).
 */
export async function resolve115ProDirectUrlReal(params: {
  cookie: string;
  pickCode: string;
  userAgent?: string;
  cacheMin?: number;
  forceRefresh?: boolean;
}): Promise<{
  ok: boolean;
  url?: string;
  fileName?: string;
  fileSize?: number;
  cached?: boolean;
  effectiveUa?: string;
  error?: string;
  errorKind?: P115ResolveErrorKind;
}> {
  const pc = params.pickCode.trim();
  if (!isValidPickCode(pc)) {
    const error = '无效的文件 pickcode';
    return {
      ok: false,
      error,
      errorKind: classify115ResolveFailure({ invalidPickCode: true, message: error }),
    };
  }
  if (!params.cookie.trim()) {
    const error = '未登录 115 网盘，无法获取原画直链';
    return {
      ok: false,
      error,
      errorKind: classify115ResolveFailure({ emptyCookie: true, message: error }),
    };
  }

  const effectiveUa = sanitizeClientUserAgent(params.userAgent);
  const uaHash = crypto.createHash('sha1').update(effectiveUa).digest('hex').slice(0, 16);
  const cookieHash = crypto.createHash('sha1').update(params.cookie.trim()).digest('hex').slice(0, 10);
  const cacheKey = `${pc}::${uaHash}::${cookieHash}`;
  const now = Date.now();

  const hit = !params.forceRefresh ? proDirectLinkCache.get(cacheKey) : undefined;
  if (hit && hit.expiresAt > now) {
    return {
      ok: true,
      url: hit.url,
      fileName: hit.fileName,
      fileSize: hit.fileSize,
      cached: true,
      effectiveUa,
    };
  }

  try {
    const key16 = m115GenerateKey();
    const payloadJson = JSON.stringify({ pickcode: pc });
    const encodedData = m115Encode(Buffer.from(payloadJson, 'utf8'), key16);
    const ts = Math.floor(now / 1000);

    const res = await fetch(`https://proapi.115.com/app/chrome/downurl?t=${ts}`, {
      method: 'POST',
      headers: {
        Cookie: params.cookie,
        'User-Agent': effectiveUa,
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'application/json;charset=UTF-8',
      },
      body: `data=${encodeURIComponent(encodedData)}`,
      signal: AbortSignal.timeout(15000),
    });

    const json = (await res.json().catch(() => null)) as {
      state?: boolean;
      msg?: string;
      error?: string;
      errno?: number;
      errNo?: number;
      data?: string;
    } | null;

    if (!json?.state || typeof json.data !== 'string' || !json.data) {
      const rawMsg = json?.msg || json?.error || '';
      const rawErrno = json?.errno ?? json?.errNo;
      const error =
        rawMsg || `115 ProAPI 直链接口返回失败 (HTTP ${res.status}, errno=${rawErrno ?? 'unknown'})`;
      const errorKind = classify115ResolveFailure({
        httpStatus: res.status,
        errno: rawErrno,
        message: rawMsg || error,
      });
      return {
        ok: false,
        effectiveUa,
        error,
        errorKind,
      };
    }

    let decodedObj: Record<
      string,
      {
        file_name?: string;
        file_size?: number | string;
        pick_code?: string;
        url?: { url?: string; client?: number; oss_id?: string } | false | null;
      }
    >;
    try {
      const plain = m115ProApiDecoderOverride
        ? m115ProApiDecoderOverride(json.data, key16)
        : m115Decode(json.data, key16).toString('utf8');
      decodedObj = JSON.parse(plain);
    } catch (decErr) {
      const error = `115 ProAPI 响应解密失败：${(decErr as Error).message}`;
      return {
        ok: false,
        effectiveUa,
        error,
        errorKind: classify115ResolveFailure({ httpStatus: res.status, message: error }),
      };
    }

    let chosenUrl = '';
    let fileName = '';
    let fileSize = 0;

    if (decodedObj && typeof decodedObj === 'object') {
      for (const item of Object.values(decodedObj)) {
        if (!item || typeof item !== 'object') continue;
        if (item.url && typeof item.url === 'object' && typeof item.url.url === 'string' && item.url.url.trim()) {
          chosenUrl = item.url.url.trim();
          fileName = String(item.file_name || '');
          fileSize = Number(item.file_size || 0);
          break;
        }
      }
    }

    if (!chosenUrl) {
      return {
        ok: false,
        effectiveUa,
        error: '115 ProAPI 返回成功但目标 pickCode 缺失或 url 为空/false（文件可能已被删除或移入回收站）',
        errorKind: classify115ResolveFailure({
          httpStatus: res.status,
          proApiStateTrueEmptyOrFalseUrl: true,
        }),
      };
    }
    if (!isSafeRedirectCdnUrl(chosenUrl)) {
      return {
        ok: false,
        effectiveUa,
        error: '115 ProAPI 返回了不安全的直链地址',
        errorKind: 'transient',
      };
    }

    // Respect 115 signed URL expiry parameter `t=<unixSec>` if present, minus a 120s safety margin
    let ttlMs = Math.max(5, Math.min(90, Number(params.cacheMin || 50))) * 60 * 1000;
    try {
      const parsedCdn = new URL(chosenUrl);
      const expSec = Number(parsedCdn.searchParams.get('t') || 0);
      if (expSec > ts + 180) {
        const safeRemainingMs = (expSec - ts - 120) * 1000;
        ttlMs = Math.min(ttlMs, safeRemainingMs);
      }
    } catch {
      // Safe to ignore: chosenUrl already passed isSafeRedirectCdnUrl(); if the optional `t=` expiry
      // can't be read we simply keep the configured default TTL.
    }

    const entry: DirectLinkCacheEntry = {
      url: chosenUrl,
      fileName,
      fileSize,
      expiresAt: now + Math.max(60_000, ttlMs),
    };
    proDirectLinkCache.set(cacheKey, entry);

    if (proDirectLinkCache.size > 3000) {
      for (const [k, v] of proDirectLinkCache.entries()) {
        if (v.expiresAt <= now) proDirectLinkCache.delete(k);
      }
    }

    return {
      ok: true,
      url: entry.url,
      fileName: entry.fileName,
      fileSize: entry.fileSize,
      cached: false,
      effectiveUa,
    };
  } catch (err) {
    const error = (err as Error).message;
    return {
      ok: false,
      effectiveUa,
      error,
      errorKind: classify115ResolveFailure({ message: error, networkError: true }),
    };
  }
}

/**
 * Legacy fallback: Resolves a 115 CDN direct-download URL via webapi.115.com/files/download (small files only).
 */
export async function resolve115DirectUrlReal(params: {
  cookie: string;
  pickCode: string;
  userAgent?: string;
  cacheMin?: number;
  forceRefresh?: boolean;
}): Promise<{
  ok: boolean;
  url?: string;
  fileName?: string;
  fileSize?: number;
  cached?: boolean;
  error?: string;
  errorKind?: P115ResolveErrorKind;
}> {
  const pc = params.pickCode.trim();
  if (!isValidPickCode(pc)) {
    const error = '无效的文件 pickcode';
    return {
      ok: false,
      error,
      errorKind: classify115ResolveFailure({ invalidPickCode: true, message: error }),
    };
  }
  if (!params.cookie.trim()) {
    const error = '未登录 115 网盘，无法获取 302 直链';
    return {
      ok: false,
      error,
      errorKind: classify115ResolveFailure({ emptyCookie: true, message: error }),
    };
  }

  const ua = sanitizeClientUserAgent(params.userAgent);
  const uaHash = crypto.createHash('sha1').update(ua).digest('hex').slice(0, 16);
  const cookieHash = crypto.createHash('sha1').update(params.cookie.trim()).digest('hex').slice(0, 10);
  const cacheKey = `${pc}:${uaHash}:${cookieHash}`;
  const now = Date.now();

  const hit = !params.forceRefresh ? directLinkCache.get(cacheKey) : undefined;
  if (hit && hit.expiresAt > now) {
    return {
      ok: true,
      url: hit.url,
      fileName: hit.fileName,
      fileSize: hit.fileSize,
      cached: true,
    };
  }

  try {
    const qs = new URLSearchParams({ pickcode: pc });
    const res = await fetch(`https://webapi.115.com/files/download?${qs.toString()}`, {
      headers: {
        Cookie: params.cookie,
        'User-Agent': ua,
        Referer: 'https://115.com/',
        Accept: 'application/json, text/plain, */*',
      },
      signal: AbortSignal.timeout(15000),
    });

    const json = (await res.json().catch(() => null)) as {
      state?: boolean;
      file_url?: string;
      file_name?: string;
      file_size?: number | string;
      errno?: number;
      errNo?: number;
      msg?: string;
      error?: string;
    } | null;

    if (!json?.state || !json.file_url) {
      const rawMsg = json?.msg || json?.error || '';
      const rawErrno = json?.errno ?? json?.errNo;
      const error = rawMsg || `115 直链接口返回失败 (HTTP ${res.status})`;
      const errorKind = classify115ResolveFailure({
        httpStatus: res.status,
        errno: rawErrno,
        message: rawMsg || error,
      });
      return {
        ok: false,
        error,
        errorKind,
      };
    }

    const ttlMs = Math.max(5, Math.min(110, Number(params.cacheMin || 50))) * 60 * 1000;
    const entry: DirectLinkCacheEntry = {
      url: json.file_url,
      fileName: String(json.file_name || ''),
      fileSize: Number(json.file_size || 0),
      expiresAt: now + ttlMs,
    };
    directLinkCache.set(cacheKey, entry);

    // Trim cache if large
    if (directLinkCache.size > 2000) {
      for (const [k, v] of directLinkCache.entries()) {
        if (v.expiresAt <= now) directLinkCache.delete(k);
      }
    }

    return {
      ok: true,
      url: entry.url,
      fileName: entry.fileName,
      fileSize: entry.fileSize,
      cached: false,
    };
  } catch (err) {
    const error = (err as Error).message;
    return {
      ok: false,
      error,
      errorKind: classify115ResolveFailure({ message: error, networkError: true }),
    };
  }
}

/**
 * Resolves a real 115 online video playback playlist URL via webapi.115.com/files/video.
 * Unlike /files/download (which rejects large files with "文件大小超出限制，请使用115电脑端下载"),
 * /files/video returns an HLS master m3u8 (1080P/4K/HDR) for arbitrarily large video files.
 * Always uses fixed UA_115 because 115 CDN validates userid + UA (se=u,ua) on downstream m3u8/ts fetches.
 */
export async function resolve115VideoPlayReal(params: {
  cookie: string;
  pickCode: string;
  cacheMin?: number;
  forceRefresh?: boolean;
}): Promise<{
  ok: boolean;
  videoUrl?: string;
  fileName?: string;
  fileSize?: number;
  durationSec?: number;
  width?: number;
  height?: number;
  definitions?: Record<string, string>;
  cached?: boolean;
  notTranscoded?: boolean;
  error?: string;
  errorKind?: P115ResolveErrorKind;
}> {
  const pc = params.pickCode.trim();
  if (!isValidPickCode(pc)) {
    const error = '无效的文件 pickcode';
    return {
      ok: false,
      error,
      errorKind: classify115ResolveFailure({ invalidPickCode: true, message: error }),
    };
  }
  if (!params.cookie.trim()) {
    const error = '未登录 115 网盘，无法解析播放地址';
    return {
      ok: false,
      error,
      errorKind: classify115ResolveFailure({ emptyCookie: true, message: error }),
    };
  }

  const now = Date.now();
  const cookieHash = crypto.createHash('sha1').update(params.cookie.trim()).digest('hex').slice(0, 10);
  const videoCacheKey = `${pc}::${cookieHash}`;
  const hit = !params.forceRefresh ? videoPlayCache.get(videoCacheKey) : undefined;
  if (hit && hit.expiresAt > now) {
    return {
      ok: true,
      videoUrl: hit.videoUrl,
      fileName: hit.fileName,
      fileSize: hit.fileSize,
      durationSec: hit.durationSec,
      width: hit.width,
      height: hit.height,
      definitions: hit.definitions,
      cached: true,
    };
  }

  try {
    const qs = new URLSearchParams({ pickcode: pc });
    const res = await fetch(`https://webapi.115.com/files/video?${qs.toString()}`, {
      headers: {
        Cookie: params.cookie,
        'User-Agent': UA_115,
        Referer: 'https://115.com/',
        Accept: 'application/json, text/plain, */*',
      },
      signal: AbortSignal.timeout(15000),
    });

    const json = (await res.json().catch(() => null)) as {
      state?: boolean;
      video_url?: string;
      file_name?: string;
      file_size?: number | string;
      file_status?: number | string;
      play_long?: number | string;
      width?: number | string;
      height?: number | string;
      definition_list?: Record<string, string>;
      errno?: number;
      errNo?: number;
      msg?: string;
      error?: string;
    } | null;

    if (!json?.state) {
      const rawMsg = json?.msg || json?.error || '';
      const rawErrno = json?.errno ?? json?.errNo;
      const error = rawMsg || `115 播放接口返回失败 (HTTP ${res.status})`;
      const errorKind = classify115ResolveFailure({
        httpStatus: res.status,
        errno: rawErrno,
        message: rawMsg || error,
      });
      return {
        ok: false,
        error,
        errorKind,
      };
    }

    const durationRaw = Number(json.play_long || 0);
    const durationSec = Number.isFinite(durationRaw) && durationRaw > 0 ? Math.round(durationRaw) : undefined;
    const widthRaw = Number(json.width || 0);
    const heightRaw = Number(json.height || 0);
    const width = Number.isFinite(widthRaw) && widthRaw > 0 ? Math.round(widthRaw) : undefined;
    const height = Number.isFinite(heightRaw) && heightRaw > 0 ? Math.round(heightRaw) : undefined;

    const videoUrl = String(json.video_url || '').trim();
    if (!videoUrl) {
      const statusNum = Number(json.file_status ?? 0);
      const notTranscoded = statusNum !== 1;
      const error = notTranscoded
        ? '115 云端视频仍在转码或暂未生成在线播放流（请稍后重试）'
        : '115 播放接口未返回 m3u8 地址';
      return {
        ok: false,
        durationSec,
        width,
        height,
        notTranscoded,
        error,
        errorKind: classify115ResolveFailure({
          httpStatus: res.status,
          fileStatus: statusNum,
          message: error,
        }),
      };
    }

    const ttlMs = Math.max(5, Math.min(90, Number(params.cacheMin || 30))) * 60 * 1000;
    const entry: VideoPlayCacheEntry = {
      videoUrl,
      fileName: String(json.file_name || ''),
      fileSize: Number(json.file_size || 0),
      durationSec,
      width,
      height,
      definitions: json.definition_list && typeof json.definition_list === 'object' ? json.definition_list : {},
      expiresAt: now + ttlMs,
    };
    videoPlayCache.set(videoCacheKey, entry);

    if (videoPlayCache.size > MAX_VIDEO_PLAY_CACHE) {
      for (const [k, v] of videoPlayCache.entries()) {
        if (v.expiresAt <= now) videoPlayCache.delete(k);
      }
      while (videoPlayCache.size > MAX_VIDEO_PLAY_CACHE) {
        const oldest = videoPlayCache.keys().next().value;
        if (oldest === undefined) break;
        videoPlayCache.delete(oldest);
      }
    }

    return {
      ok: true,
      videoUrl: entry.videoUrl,
      fileName: entry.fileName,
      fileSize: entry.fileSize,
      durationSec: entry.durationSec,
      width: entry.width,
      height: entry.height,
      definitions: entry.definitions,
      cached: false,
    };
  } catch (err) {
    const error = (err as Error).message;
    return {
      ok: false,
      error,
      errorKind: classify115ResolveFailure({ message: error, networkError: true }),
    };
  }
}

export interface PrunedDeadStrmItem {
  relPath: string;
  fileName: string;
  pickCode?: string;
  fid?: string;
}

/**
 * Recursively walks the 115 media library root and generates/updates local .strm files
 * pointing to CloudSub's built-in 302 direct-link accelerator.
 * Supports:
 * - Optional orphan .strm pruning (pruneOrphans, default true)
 * - Optional external subtitle sync (.ass/.srt <= 5MB, syncSubtitles, default true)
 * - Optional delete-cloud-on-missing-STRM (deleteCloudOnMissing, default false) with anchor + mass-delete circuit breaker!
 */
export async function sync115LibraryToStrmReal(params: {
  cookie: string;
  libraryRootCid: string;
  strmRoot: string;
  baseUrl: string;
  secret: string;
  maxDepth?: number;
  pruneOrphans?: boolean;
  syncSubtitles?: boolean;
  deleteCloudOnMissing?: boolean;
  skipTopDirs?: string[];
  subs?: Subscription[];
  blockForeignEpisodes?: boolean;
  onBlockedForeignEpisode?: (info: StrmBlockedForeignEpisodeInfo) => void;
}): Promise<{
  ok: boolean;
  scannedDirs: number;
  scannedVideos: number;
  createdOrUpdated: number;
  skipped: number;
  prunedOrphans: number;
  prunedOrphanItems?: PrunedDeadStrmItem[];
  syncedSubtitles: number;
  deletedCloudFiles: number;
  blockedForeignCount?: number;
  circuitBroken?: boolean;
  authExpired?: boolean;
  rateLimited?: boolean;
  msg: string;
}> {
  if (!params.cookie.trim()) {
    return {
      ok: false,
      scannedDirs: 0,
      scannedVideos: 0,
      createdOrUpdated: 0,
      skipped: 0,
      prunedOrphans: 0,
      syncedSubtitles: 0,
      deletedCloudFiles: 0,
      msg: '未登录 115 网盘，无法扫描生成 STRM 文件',
    };
  }

  const rootResolved = getStrmRootResolved(params.strmRoot);
  if (!fs.existsSync(rootResolved)) {
    fs.mkdirSync(rootResolved, { recursive: true });
  }
  const hasAnchor = fs.existsSync(path.join(rootResolved, STRM_ANCHOR_FILE));
  const prevManifest = loadStrmManifest(rootResolved);
  const nextManifest: Record<string, StrmManifestEntry> = {};

  const maxDepth = params.maxDepth ?? 6;
  const pruneOrphans = params.pruneOrphans !== false;
  const syncSubtitles = params.syncSubtitles !== false;
  const deleteCloudOnMissing = Boolean(params.deleteCloudOnMissing);

  let scannedDirs = 0;
  let scannedVideos = 0;
  let createdOrUpdated = 0;
  let skipped = 0;
  let prunedOrphans = 0;
  let syncedSubtitles = 0;
  let deletedCloudFiles = 0;
  let rateLimitErr = '';
  let authExpiredErr = '';
  let safetyGuardMsg = '';
  let circuitBroken = false;
  const prunedOrphanItems: PrunedDeadStrmItem[] = [];

  interface DiscoveredVideo {
    relPath: string;
    relSegments: string[];
    item: P115FileEntry;
  }
  interface DiscoveredSubtitle {
    relSegments: string[];
    item: P115FileEntry;
  }
  const discoveredVideos: DiscoveredVideo[] = [];
  const discoveredSubs: DiscoveredSubtitle[] = [];

  const walk = async (cid: string, relSegments: string[], depth: number): Promise<string | null> => {
    if (rateLimitErr || authExpiredErr || depth > maxDepth) return null;
    scannedDirs += 1;

    const listed = await list115AllFilesReal(params.cookie, cid, 3000);
    if (!listed.ok) {
      const errKind = listed.rateLimited
        ? 'rate_limited'
        : classify115ResolveFailure({ message: listed.error });
      if (errKind === 'auth_expired') {
        authExpiredErr = listed.error || '115 登录已过期，无法同步';
        return authExpiredErr;
      }
      if (listed.rateLimited || errKind === 'rate_limited') {
        rateLimitErr = listed.error || '115 触发频率保护';
        return rateLimitErr;
      }
      return listed.error || '列目录失败';
    }
    saveCloud115FolderSnapshot(params.cookie, cid, listed.items, relSegments.join('/'));

    const dirs: P115FileEntry[] = [];
    for (const item of listed.items) {
      if (item.isDir) {
        dirs.push(item);
      } else if (VIDEO_EXT_RE.test(item.name) && item.pickCode) {
        scannedVideos += 1;
        try {
          const fullStrm = resolveSafeStrmPath(rootResolved, relSegments, item.name);
          const relPath = path.relative(rootResolved, fullStrm).split(path.sep).join('/');
          discoveredVideos.push({ relPath, relSegments, item });
        } catch {
          // Safe to ignore: sanitizeFsSegment() already neutralizes separators and dot-segments, so
          // resolveSafeStrmPath() throwing is a defensive path-escape guard; skipping is the intent.
        }
      } else if (syncSubtitles && SUBTITLE_EXT_RE.test(item.name) && item.pickCode && item.size <= 5 * 1024 * 1024) {
        discoveredSubs.push({ relSegments, item });
      }
    }

    for (const d of dirs) {
      if (rateLimitErr || authExpiredErr) break;
      const err = await walk(d.fid, [...relSegments, d.name], depth + 1);
      if (authExpiredErr) return authExpiredErr;
      if (rateLimitErr) return rateLimitErr;
      if (err && depth === 0) return err;
    }
    return null;
  };

  const topErr = await walk(params.libraryRootCid || '0', [], 0);
  if (authExpiredErr) {
    return {
      ok: false,
      scannedDirs,
      scannedVideos,
      createdOrUpdated,
      skipped,
      prunedOrphans: 0,
      prunedOrphanItems: [],
      syncedSubtitles,
      deletedCloudFiles,
      circuitBroken: true,
      authExpired: true,
      msg: `115 登录已失效，已熔断中止全量同步（0 删除）：${authExpiredErr}`,
    };
  }
  if (rateLimitErr) {
    return {
      ok: false,
      scannedDirs,
      scannedVideos,
      createdOrUpdated,
      skipped,
      prunedOrphans: 0,
      prunedOrphanItems: [],
      syncedSubtitles,
      deletedCloudFiles,
      circuitBroken: true,
      rateLimited: true,
      msg: `${rateLimitErr}（暂停前已扫描 ${scannedDirs} 个目录，0 删除）`,
    };
  }
  if (topErr && scannedVideos === 0) {
    return {
      ok: false,
      scannedDirs,
      scannedVideos,
      createdOrUpdated,
      skipped,
      prunedOrphans,
      syncedSubtitles,
      deletedCloudFiles,
      msg: `扫描 115 媒体库失败：${topErr}`,
    };
  }

  // Step A: Optional guarded "Delete STRM -> Sync Delete 115 Cloud File"
  const deletedCloudRelSet = new Set<string>();
  const prevKeys = Object.keys(prevManifest);
  if (deleteCloudOnMissing && hasAnchor && prevKeys.length > 0) {
    const cloudByRel = new Map(discoveredVideos.map((v) => [v.relPath, v]));
    const missingCandidates: Array<{ relPath: string; fid: string }> = [];

    for (const relPath of prevKeys) {
      const cloudMatch = cloudByRel.get(relPath);
      if (!cloudMatch) continue;
      const fullPath = path.resolve(rootResolved, relPath);
      if (fullPath.startsWith(rootResolved + path.sep) && !fs.existsSync(fullPath)) {
        missingCandidates.push({ relPath, fid: cloudMatch.item.fid });
      }
    }

    // Mass-delete safety circuit breaker: prevent volume unmount / accidental clear from wiping 115!
    const ratio = prevKeys.length > 0 ? missingCandidates.length / prevKeys.length : 0;
    if (missingCandidates.length > 20 || (prevKeys.length >= 10 && ratio > 0.3)) {
      circuitBroken = true;
      safetyGuardMsg = `；触发防误删熔断（检测到 ${missingCandidates.length}/${prevKeys.length} 个 STRM 同时消失，已跳过云盘删除，请检查目录挂载）`;
    } else if (missingCandidates.length > 0) {
      const delRes = await delete115Real(
        params.cookie,
        missingCandidates.map((m) => m.fid)
      );
      if (delRes.ok) {
        deletedCloudFiles = missingCandidates.length;
        for (const m of missingCandidates) deletedCloudRelSet.add(m.relPath);
      } else {
        safetyGuardMsg = `；同步删除云盘文件失败：${delRes.error || '未知错误'}`;
      }
    }
  }

  // Step B: Write/update active .strm files and build next manifest
  const activeRelSet = new Set<string>();
  const nowSec = Math.floor(Date.now() / 1000);
  const tvSubIndex =
    params.subs && params.subs.length > 0 && params.blockForeignEpisodes !== false
      ? buildTvSubBoundsLookupIndex(params.subs)
      : null;
  let blockedForeignCount = 0;

  for (const v of discoveredVideos) {
    if (deletedCloudRelSet.has(v.relPath)) continue;
    if (tvSubIndex) {
      const gate = checkStrmTier1ForeignEpisodeGate({
        relSegments: v.relSegments,
        fileName: v.item.name,
        tvSubIndex,
      });
      if (gate.blocked && gate.sub && gate.eval) {
        blockedForeignCount += 1;
        const info: StrmBlockedForeignEpisodeInfo = {
          relPath: v.relPath,
          fileName: v.item.name,
          subId: gate.sub.id,
          subTitle: gate.sub.official || gate.sub.title,
          tmdbId: gate.sub.tmdb_id,
          parsedSeason: gate.eval.parsedSeason,
          parsedEpisode: gate.eval.parsedEpisode,
          reason: gate.eval.reason,
        };
        console.warn(
          `[CloudSub:strm] 写门禁拦截 Tier 1 假集号 STRM（跳过写出）: ${v.relPath} (S${String(gate.eval.parsedSeason).padStart(2, '0')}E${gate.eval.parsedEpisode}, tmdb=${gate.sub.tmdb_id})`
        );
        params.onBlockedForeignEpisode?.(info);
        continue;
      }
    }
    activeRelSet.add(v.relPath);
    const wr = writeStrmFile({
      strmRoot: rootResolved,
      baseUrl: params.baseUrl,
      secret: params.secret,
      relativeSegments: v.relSegments,
      mediaFileName: v.item.name,
      pickCode: v.item.pickCode,
    });
    if (wr.ok) {
      if (wr.changed) createdOrUpdated += 1;
      else skipped += 1;
      nextManifest[v.relPath] = {
        relPath: v.relPath,
        fid: v.item.fid,
        pickCode: v.item.pickCode,
        fileName: v.item.name,
        syncedAt: nowSec,
      };
    }
  }

  // Step C: Sync external subtitle files (.ass/.srt) alongside .strm (skip if already downloaded, cap 25/sync to stay gentle)
  if (syncSubtitles && discoveredSubs.length > 0) {
    let downloadedThisRun = 0;
    for (const sub of discoveredSubs) {
      if (downloadedThisRun >= 25) break;
      try {
        const subPath = resolveSafeSubtitlePath(rootResolved, sub.relSegments, sub.item.name);
        if (fs.existsSync(subPath)) continue;
        const link = await resolve115DirectUrlReal({
          cookie: params.cookie,
          pickCode: sub.item.pickCode,
          cacheMin: 20,
        });
        if (!link.ok || !link.url) continue;
        const resp = await fetch(link.url, {
          headers: { 'User-Agent': UA_115 },
          signal: AbortSignal.timeout(15000),
        });
        if (!resp.ok) continue;
        const buf = Buffer.from(await resp.arrayBuffer());
        if (buf.length > 0 && buf.length <= 5 * 1024 * 1024) {
          const parent = path.dirname(subPath);
          if (!fs.existsSync(parent)) fs.mkdirSync(parent, { recursive: true });
          fs.writeFileSync(subPath, buf);
          syncedSubtitles += 1;
          downloadedThisRun += 1;
        }
      } catch (err) {
        // Non-fatal per subtitle (network/CDN or disk write failure); the next sync retries it.
        console.warn(`[CloudSub:strm] 同步外挂字幕失败 (${sub.item.name}):`, err);
      }
    }
  }

  // Step D: Prune orphan local .strm files whose cloud counterpart no longer exists
  if (pruneOrphans) {
    const prevManifestLower = new Map<string, StrmManifestEntry>();
    for (const [k, v] of Object.entries(prevManifest)) {
      prevManifestLower.set(k.toLowerCase(), v);
    }
    const localRels = listLocalStrmRelPaths(rootResolved, params.skipTopDirs || ['_temp']);
    const prunedPickCodes: string[] = [];
    for (const rel of localRels) {
      if (!activeRelSet.has(rel)) {
        const full = path.resolve(rootResolved, rel);
        if (full.startsWith(rootResolved + path.sep)) {
          const prevEntry = prevManifest[rel] || prevManifestLower.get(rel.toLowerCase());
          let pickCode = prevEntry?.pickCode || undefined;
          if (!pickCode) {
            try {
              pickCode = extractPickCodeFromStrmContent(fs.readFileSync(full, 'utf8')) || undefined;
            } catch {
              // non-fatal
            }
          }
          try {
            fs.unlinkSync(full);
            prunedOrphans += 1;
            removeCompanionSidecarsForStrm(rootResolved, full);
            prunedOrphanItems.push({
              relPath: rel,
              fileName: path.posix.basename(rel),
              pickCode,
              fid: prevEntry?.fid || undefined,
            });
            if (pickCode) prunedPickCodes.push(pickCode);
          } catch (err) {
            // Dead-link .strm stays visible in Emby until a later prune succeeds.
            console.warn(`[CloudSub:strm] 清理孤立 STRM 失败 (${rel}):`, err);
          }
        }
      }
    }
    if (prunedPickCodes.length > 0) {
      clear115DirectLinkCachesForPickCodes(prunedPickCodes);
    }
    if (prunedOrphans > 0) {
      pruneEmptyLocalDirs(rootResolved, rootResolved);
    }
  }

  saveStrmManifest(rootResolved, nextManifest);

  const extras: string[] = [];
  if (prunedOrphans > 0) extras.push(`清理孤立死链 ${prunedOrphans} 个`);
  if (blockedForeignCount > 0) extras.push(`写门禁拦截假集号 ${blockedForeignCount} 个`);
  if (syncedSubtitles > 0) extras.push(`同步外挂字幕 ${syncedSubtitles} 个`);
  if (deletedCloudFiles > 0) extras.push(`同步移入 115 回收站 ${deletedCloudFiles} 个`);
  const extraStr = extras.length > 0 ? `，${extras.join('，')}` : '';

  return {
    ok: true,
    scannedDirs,
    scannedVideos,
    createdOrUpdated,
    skipped,
    prunedOrphans,
    prunedOrphanItems,
    syncedSubtitles,
    deletedCloudFiles,
    blockedForeignCount,
    circuitBroken,
    msg: `STRM 同步完成：扫描 ${scannedDirs} 个目录 / ${scannedVideos} 个视频，新增或更新 ${createdOrUpdated} 个，已有跳过 ${skipped} 个${extraStr}${safetyGuardMsg}`,
  };
}

/**
 * Lightweight DB-first STRM reconciliation ("核对补缺"):
 * Reads indexed 115 library videos directly from local SQLite (0 115 API calls),
 * checks local `.strm` files on disk, and ONLY creates/repairs missing or outdated `.strm` files.
 * Strictly non-destructive (never deletes existing local `.strm` files).
 */
export function reconcileStrmFromCloud115DbReal(params: {
  indexedFiles: Array<{
    fid: string;
    cid: string;
    pickCode: string;
    name: string;
    size: number;
    sha1?: string;
    relPath: string;
  }>;
  strmRoot: string;
  baseUrl: string;
  secret: string;
  skipTopDirs?: string[];
  subs?: Subscription[];
  blockForeignEpisodes?: boolean;
  onBlockedForeignEpisode?: (info: StrmBlockedForeignEpisodeInfo) => void;
}): {
  ok: boolean;
  mode: 'db_reconcile';
  scannedDirs: number;
  scannedVideos: number;
  createdOrUpdated: number;
  skipped: number;
  prunedOrphans: number;
  syncedSubtitles: number;
  deletedCloudFiles: number;
  blockedForeignCount?: number;
  circuitBroken?: boolean;
  msg: string;
} {
  const rootResolved = getStrmRootResolved(params.strmRoot);
  if (!fs.existsSync(rootResolved)) {
    fs.mkdirSync(rootResolved, { recursive: true });
  }
  const manifest = loadStrmManifest(rootResolved);
  let manifestDirty = false;
  const skipTopSet = new Set(
    (params.skipTopDirs || ['_temp']).map((s) => String(s || '').trim().toLowerCase()).filter(Boolean)
  );

  const dirCidSet = new Set<string>();
  const dedupByRelStrm = new Map<
    string,
    {
      relStrmPath: string;
      relSegments: string[];
      fid: string;
      pickCode: string;
      name: string;
      size: number;
    }
  >();

  for (const row of params.indexedFiles) {
    if (!row.pickCode || !row.name || !VIDEO_EXT_RE.test(row.name)) continue;
    const relSegments = String(row.relPath || '')
      .replace(/\\/g, '/')
      .split('/')
      .map((s) => s.trim())
      .filter(Boolean);
    if (relSegments.length === 0) continue;
    if (skipTopSet.has(relSegments[0].toLowerCase())) continue;

    if (row.cid) dirCidSet.add(row.cid);
    try {
      const fullStrm = resolveSafeStrmPath(rootResolved, relSegments, row.name);
      const relStrmPath = path.relative(rootResolved, fullStrm).split(path.sep).join('/');
      const prev = dedupByRelStrm.get(relStrmPath);
      if (!prev || row.size > prev.size) {
        dedupByRelStrm.set(relStrmPath, {
          relStrmPath,
          relSegments,
          fid: row.fid,
          pickCode: row.pickCode,
          name: row.name,
          size: row.size,
        });
      }
    } catch {
      // Safe to ignore: sanitizeFsSegment() already neutralizes separators and dot-segments, so
      // resolveSafeStrmPath() throwing is a defensive path-escape guard; skipping is the intent.
    }
  }

  let createdOrUpdated = 0;
  let skipped = 0;
  let blockedForeignCount = 0;
  const nowSec = Math.floor(Date.now() / 1000);
  const tvSubIndex =
    params.subs && params.subs.length > 0 && params.blockForeignEpisodes !== false
      ? buildTvSubBoundsLookupIndex(params.subs)
      : null;

  for (const v of dedupByRelStrm.values()) {
    if (tvSubIndex) {
      const gate = checkStrmTier1ForeignEpisodeGate({
        relSegments: v.relSegments,
        fileName: v.name,
        tvSubIndex,
      });
      if (gate.blocked && gate.sub && gate.eval) {
        blockedForeignCount += 1;
        const info: StrmBlockedForeignEpisodeInfo = {
          relPath: v.relStrmPath,
          fileName: v.name,
          subId: gate.sub.id,
          subTitle: gate.sub.official || gate.sub.title,
          tmdbId: gate.sub.tmdb_id,
          parsedSeason: gate.eval.parsedSeason,
          parsedEpisode: gate.eval.parsedEpisode,
          reason: gate.eval.reason,
        };
        console.warn(
          `[CloudSub:strm] 写门禁拦截 Tier 1 假集号 STRM（db_reconcile 跳过写出）: ${v.relStrmPath} (S${String(gate.eval.parsedSeason).padStart(2, '0')}E${gate.eval.parsedEpisode}, tmdb=${gate.sub.tmdb_id})`
        );
        params.onBlockedForeignEpisode?.(info);
        continue;
      }
    }
    const wr = writeStrmFile({
      strmRoot: rootResolved,
      baseUrl: params.baseUrl,
      secret: params.secret,
      relativeSegments: v.relSegments,
      mediaFileName: v.name,
      pickCode: v.pickCode,
    });
    if (wr.ok) {
      if (wr.changed) createdOrUpdated += 1;
      else skipped += 1;
      const existingMan = manifest[v.relStrmPath];
      if (wr.changed || !existingMan || existingMan.pickCode !== v.pickCode || existingMan.fid !== v.fid) {
        manifest[v.relStrmPath] = {
          relPath: v.relStrmPath,
          fid: v.fid,
          pickCode: v.pickCode,
          fileName: v.name,
          syncedAt: nowSec,
        };
        manifestDirty = true;
      }
    }
  }

  if (manifestDirty) {
    saveStrmManifest(rootResolved, manifest);
  }

  const scannedDirs = dirCidSet.size;
  const scannedVideos = dedupByRelStrm.size;
  const blockedSuffix =
    blockedForeignCount > 0 ? `，写门禁拦截假集号 ${blockedForeignCount} 个` : '';
  const msg =
    createdOrUpdated > 0
      ? `STRM 数据库核对补缺完成（0 次 115 请求）：核对 ${scannedDirs} 个目录 / ${scannedVideos} 个视频，补齐或修复 ${createdOrUpdated} 个缺失 STRM，已有完好 ${skipped} 个${blockedSuffix}`
      : `STRM 数据库核对完成（0 次 115 请求）：核对 ${scannedDirs} 个目录 / ${scannedVideos} 个视频，全部 ${skipped} 个 STRM 完好，无需补缺${blockedSuffix}`;

  return {
    ok: true,
    mode: 'db_reconcile',
    scannedDirs,
    scannedVideos,
    createdOrUpdated,
    skipped,
    prunedOrphans: 0,
    syncedSubtitles: 0,
    deletedCloudFiles: 0,
    blockedForeignCount,
    msg,
  };
}

export interface ParsedLocalEpisodeKey {
  season: number;
  episode: number;
  key: string;
  isSpecial: boolean;
}

/**
 * Extracts a canonical deduplication key (e.g. `S01E05`, `S00E01`) from a media / .strm filename
 * plus optional parent directory hint (e.g. `Season 01`, `Season 00`).
 */
export function extractEpisodeKeyFromMediaName(
  fileName: string,
  parentDirName = ''
): ParsedLocalEpisodeKey | null {
  const base = String(fileName || '')
    .replace(/\.strm$/i, '')
    .replace(VIDEO_EXT_RE, '')
    .trim();
  if (!base) return null;

  // Infer season from parent directory if present (e.g. "Season 00", "Season 02", "Specials")
  let parentSeason: number | null = null;
  if (parentDirName) {
    if (/^(?:specials|ova|oad|sp|特典|特别篇)$/i.test(parentDirName.trim())) {
      parentSeason = 0;
    } else {
      const pm = parentDirName.match(/(?:season|s)\s*0*(\d{1,2})\b/i) || parentDirName.match(/第\s*0*(\d{1,2})\s*季/);
      if (pm) parentSeason = Number(pm[1]);
    }
  }

  // 1. Standard SxxExx (supports 1..4 digit episode numbers for long-running anime)
  const seMatch = base.match(/\bS0*(\d{1,2})\s*[._ -]*E(?:P)?0*(\d{1,4})\b/i);
  if (seMatch) {
    const season = Number(seMatch[1]);
    const episode = Number(seMatch[2]);
    if (Number.isFinite(season) && Number.isFinite(episode)) {
      const key = `S${String(season).padStart(2, '0')}E${String(episode).padStart(2, '0')}`;
      return { season, episode, key, isSpecial: season === 0 };
    }
  }

  // 2. Explicit EPxx / E01 / 第XX集 / 第XX话
  const epMatch =
    base.match(/(?:^|[\s._\-[（(])E(?:P)?0*(\d{1,4})(?:$|[\s._\-\])）])/i) ||
    base.match(/第\s*0*(\d{1,4})\s*[集话話]/);
  if (epMatch) {
    const season = parentSeason !== null ? parentSeason : 1;
    const episode = Number(epMatch[1]);
    if (Number.isFinite(episode) && episode > 0) {
      const key = `S${String(season).padStart(2, '0')}E${String(episode).padStart(2, '0')}`;
      return { season, episode, key, isSpecial: season === 0 };
    }
  }

  // 3. Fallback bracketed/trailing episode number (excluding 4-digit years like 2024 or resolutions like 1080/2160)
  const cleanedForNum = base
    .replace(/\{tmdb-\d+\}/gi, ' ')
    .replace(/\b(?:19\d{2}|20\d{2}|2160|1080|720|480|264|265)\b/gi, ' ');
  const looseMatch = cleanedForNum.match(/(?:^|[\s._\-–—\[【(（])0*(\d{1,4})(?:$|[\s._\-–—\]】)）])/);
  if (looseMatch) {
    const season = parentSeason !== null ? parentSeason : 1;
    const episode = Number(looseMatch[1]);
    if (Number.isFinite(episode) && episode > 0 && episode < 2000) {
      const key = `S${String(season).padStart(2, '0')}E${String(episode).padStart(2, '0')}`;
      return { season, episode, key, isSpecial: season === 0 };
    }
  }

  return null;
}

/**
 * Computes a deterministic media quality score from filename tags so duplicate-skipping
 * never blocks genuine quality upgrades (e.g. 1080P WEB-DL -> 4K HDR REMUX).
 * Delegates to unified `src/lib/qualityProfile.ts`.
 */
export function computeSimpleQualityRank(fileName: string): number {
  return computeUnifiedQualityScore(parseQualityProfile(fileName));
}

/**
 * Lists already-archived episode keys (or `__MOVIE__`) and their best quality rank
 * inside a specific relative target directory under `strmRoot`.
 */
export function listExistingLocalEpisodeRanks(
  strmRoot: string,
  relativeSegments: string[],
  mediaType: 'movie' | 'tv'
): Map<string, number> {
  const map = new Map<string, number>();
  const rootResolved = getStrmRootResolved(strmRoot);
  if (!fs.existsSync(rootResolved)) return map;
  const safeSegments = relativeSegments.filter((s) => s.trim() !== '').map(sanitizeFsSegment);
  const targetDir = path.resolve(rootResolved, ...safeSegments);
  if (!targetDir.startsWith(rootResolved + path.sep) || !fs.existsSync(targetDir)) {
    return map;
  }

  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(targetDir, { withFileTypes: true });
  } catch {
    return map;
  }

  const parentDirName = safeSegments[safeSegments.length - 1] || '';
  for (const ent of entries) {
    if (!ent.isFile()) continue;
    const isMedia = ent.name.toLowerCase().endsWith('.strm') || VIDEO_EXT_RE.test(ent.name);
    if (!isMedia) continue;
    const rank = computeSimpleQualityRank(ent.name);
    if (mediaType === 'movie') {
      const prev = map.get('__MOVIE__');
      if (prev === undefined || rank > prev) map.set('__MOVIE__', rank);
    } else {
      const parsed = extractEpisodeKeyFromMediaName(ent.name, parentDirName);
      const key = parsed
        ? parsed.key
        : `RAW:${ent.name.replace(/\.strm$/i, '').replace(VIDEO_EXT_RE, '').toLowerCase()}`;
      const prev = map.get(key);
      if (prev === undefined || rank > prev) map.set(key, rank);
    }
  }
  return map;
}

export function normalizeFolderMatchKey(raw: string): string {
  return String(raw || '')
    .replace(/\{tmdb-\d+\}/gi, '')
    .replace(/\[tmdb-\d+\]/gi, '')
    .replace(/\(\d{4}\)/g, '')
    .toLowerCase()
    .replace(/[\s._\-:：·,，!！?？'"“”‘’()（）\[\]【】]/g, '');
}

export interface LocalShowArchiveCount {
  foundDir: boolean;
  regularCount: number;
  specialCount: number;
  totalFiles: number;
  regularKeys: string[];
  specialKeys: string[];
  matchedDirs: string[];
  regularProfiles?: Map<string, QualityProfile>;
}

/**
 * Counts real, deduplicated archived episodes (`.strm` or local media files) for a show/movie
 * under `strmRoot`, excluding temporary instant-ingest directories (e.g. `_temp`).
 * Regular seasons (`S01+`) count toward `regularCount`; `Season 00 / S00` count toward `specialCount`.
 */
export function countLocalArchivedEpisodesForShow(params: {
  strmRoot: string;
  tmdbId?: number;
  title: string;
  official?: string;
  alias?: string;
  year?: string;
  mediaType: 'movie' | 'tv';
  skipTopDirs?: string[];
}): LocalShowArchiveCount {
  const empty: LocalShowArchiveCount = {
    foundDir: false,
    regularCount: 0,
    specialCount: 0,
    totalFiles: 0,
    regularKeys: [],
    specialKeys: [],
    matchedDirs: [],
  };

  const rootResolved = getStrmRootResolved(params.strmRoot);
  if (!fs.existsSync(rootResolved)) return empty;

  const skipSet = new Set(
    (params.skipTopDirs && params.skipTopDirs.length > 0 ? params.skipTopDirs : ['_temp']).map((s) =>
      sanitizeFsSegment(s).toLowerCase()
    )
  );
  const tmdbTags =
    params.tmdbId && params.tmdbId > 0
      ? [
          `{tmdb-${params.tmdbId}}`,
          `[tmdb-${params.tmdbId}]`,
          `[tmdbid=${params.tmdbId}]`,
          `{tmdbid=${params.tmdbId}}`,
        ]
      : [];
  const candidateNormNames = new Set<string>();
  const addNorm = (s?: string) => {
    const n = normalizeFolderMatchKey(s || '');
    if (n && n.length >= 2) candidateNormNames.add(n);
  };
  addNorm(params.official);
  addNorm(params.title);
  if (params.alias) {
    for (const part of params.alias.split(/[/|、,，]/)) {
      addNorm(part);
    }
  }

  const tmdbMatchedDirs: string[] = [];
  const nameMatchedDirs: string[] = [];

  const isMoviePartitionDir = (absDir: string): boolean => {
    const rel = path.relative(rootResolved, absDir).split(path.sep);
    const top = (rel[0] || '').toLowerCase();
    const sub = (rel[1] || '').toLowerCase();
    return /^(?:电影|movies?|film)$/i.test(top) || /电影/.test(sub);
  };

  const isTvPartitionDir = (absDir: string): boolean => {
    const rel = path.relative(rootResolved, absDir).split(path.sep);
    const top = (rel[0] || '').toLowerCase();
    return /^(?:剧集|电视剧|tv|series|shows?|动漫|动画|anime|纪录片|documentary|综艺)$/i.test(top);
  };

  const findShowDirs = (dir: string, depth: number) => {
    if (depth > 4) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (!ent.isDirectory()) continue;
      if (depth === 0 && skipSet.has(ent.name.toLowerCase())) continue;
      const full = path.join(dir, ent.name);
      const lower = ent.name.toLowerCase();
      if (tmdbTags.some((tag) => lower.includes(tag))) {
        tmdbMatchedDirs.push(full);
        continue;
      }
      // Fallback name match only on directories that don't carry a different tmdb tag
      const hasOtherTmdb = /[\[{]tmdb(?:id)?[-=]\d+[\]}]/i.test(ent.name);
      if (!hasOtherTmdb && depth >= 1) {
        const normDir = normalizeFolderMatchKey(ent.name);
        if (normDir && candidateNormNames.has(normDir)) {
          nameMatchedDirs.push(full);
          continue;
        }
      }
      findShowDirs(full, depth + 1);
    }
  };

  findShowDirs(rootResolved, 0);
  // Filter TMDB matches against opposite mediaType partition (TMDB Movie IDs and TV IDs share numeric space!)
  const filteredTmdbDirs = tmdbMatchedDirs.filter((d) => {
    if (params.mediaType === 'tv' && isMoviePartitionDir(d)) {
      // Only allow if folder name also matches our show title (e.g. a genuinely misclassified dir before rectify)
      const normDir = normalizeFolderMatchKey(path.basename(d));
      return Boolean(normDir && candidateNormNames.has(normDir));
    }
    if (params.mediaType === 'movie' && isTvPartitionDir(d)) {
      const normDir = normalizeFolderMatchKey(path.basename(d));
      return Boolean(normDir && candidateNormNames.has(normDir));
    }
    return true;
  });
  const matchedDirs = filteredTmdbDirs.length > 0 ? filteredTmdbDirs : nameMatchedDirs;
  if (matchedDirs.length === 0) return empty;

  const regularSet = new Set<string>();
  const specialSet = new Set<string>();
  const regularProfiles = new Map<string, QualityProfile>();
  let totalFiles = 0;

  const recordBestProfile = (key: string, fileName: string) => {
    const prof = parseQualityProfile(fileName);
    const prev = regularProfiles.get(key);
    if (!prev || compareQualityProfiles(prof, prev) > 0) {
      regularProfiles.set(key, prof);
    }
  };

  const walkShowDir = (dir: string, depth: number) => {
    if (depth > 4) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    const parentName = path.basename(dir);
    for (const ent of entries) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        walkShowDir(full, depth + 1);
      } else if (ent.isFile()) {
        const isMedia = ent.name.toLowerCase().endsWith('.strm') || VIDEO_EXT_RE.test(ent.name);
        if (!isMedia) continue;
        totalFiles += 1;
        if (params.mediaType === 'movie') {
          regularSet.add('MOVIE');
          recordBestProfile('__MOVIE__', ent.name);
        } else {
          const parsed = extractEpisodeKeyFromMediaName(ent.name, parentName);
          if (parsed) {
            if (parsed.isSpecial) specialSet.add(parsed.key);
            else {
              regularSet.add(parsed.key);
              recordBestProfile(parsed.key, ent.name);
            }
          } else {
            const isSpecialDir = /^(?:season\s*0*0|specials|ova|oad|sp|特典|特别篇)$/i.test(parentName.trim());
            const stem = ent.name.replace(/\.strm$/i, '').replace(VIDEO_EXT_RE, '').toLowerCase();
            if (isSpecialDir) specialSet.add(`RAW:${stem}`);
            else {
              const rawKey = `RAW:${stem}`;
              regularSet.add(rawKey);
              recordBestProfile(rawKey, ent.name);
            }
          }
        }
      }
    }
  };

  for (const d of matchedDirs) {
    walkShowDir(d, 0);
  }

  return {
    foundDir: true,
    regularCount: regularSet.size,
    specialCount: specialSet.size,
    totalFiles,
    regularKeys: Array.from(regularSet).sort(),
    specialKeys: Array.from(specialSet).sort(),
    matchedDirs: matchedDirs.map((d) => path.relative(rootResolved, d).split(path.sep).join('/')),
    regularProfiles,
  };
}

/**
 * Lists local episode (or `__MOVIE__`) best QualityProfile inside a specific target directory under `strmRoot`.
 */
export function listExistingLocalEpisodeProfiles(
  strmRoot: string,
  relativeSegments: string[],
  mediaType: 'movie' | 'tv'
): Map<string, QualityProfile> {
  const map = new Map<string, QualityProfile>();
  const rootResolved = getStrmRootResolved(strmRoot);
  if (!fs.existsSync(rootResolved)) return map;
  const safeSegments = relativeSegments.filter((s) => s.trim() !== '').map(sanitizeFsSegment);
  const targetDir = path.resolve(rootResolved, ...safeSegments);
  if (!targetDir.startsWith(rootResolved + path.sep) || !fs.existsSync(targetDir)) {
    return map;
  }

  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(targetDir, { withFileTypes: true });
  } catch {
    return map;
  }

  const parentDirName = safeSegments[safeSegments.length - 1] || '';
  for (const ent of entries) {
    if (!ent.isFile()) continue;
    const isMedia = ent.name.toLowerCase().endsWith('.strm') || VIDEO_EXT_RE.test(ent.name);
    if (!isMedia) continue;
    const prof = parseQualityProfile(ent.name);
    if (mediaType === 'movie') {
      const prev = map.get('__MOVIE__');
      if (!prev || compareQualityProfiles(prof, prev) > 0) map.set('__MOVIE__', prof);
    } else {
      const parsed = extractEpisodeKeyFromMediaName(ent.name, parentDirName);
      const key = parsed
        ? parsed.key
        : `RAW:${ent.name.replace(/\.strm$/i, '').replace(VIDEO_EXT_RE, '').toLowerCase()}`;
      const prev = map.get(key);
      if (!prev || compareQualityProfiles(prof, prev) > 0) map.set(key, prof);
    }
  }
  return map;
}

/**
 * Looks up an already-archived (formal or temp) local `.strm` file's 115 pickcode for a given
 * TMDB movie or TV episode so virtual Emby item clicks can 302-stream in 0ms if already on disk.
 */
export function findLocalPickCodeForShowEpisode(params: {
  strmRoot: string;
  tmdbId: number;
  title?: string;
  mediaType: 'movie' | 'tv';
  season?: number;
  episode?: number;
}): { pickCode: string; fileName: string } | null {
  const rootResolved = getStrmRootResolved(params.strmRoot);
  if (!fs.existsSync(rootResolved) || !params.tmdbId) return null;

  const tmdbTags = [
    `{tmdb-${params.tmdbId}}`,
    `[tmdb-${params.tmdbId}]`,
    `[tmdbid=${params.tmdbId}]`,
    `{tmdbid=${params.tmdbId}}`,
  ];
  const targetEpKey =
    params.mediaType === 'tv' && params.season !== undefined && params.episode !== undefined
      ? `S${String(params.season).padStart(2, '0')}E${String(params.episode).padStart(2, '0')}`
      : null;

  const candidateDirs: string[] = [];
  const findDirs = (dir: string, depth: number) => {
    if (depth > 4) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (!ent.isDirectory()) continue;
      const full = path.join(dir, ent.name);
      const lower = ent.name.toLowerCase();
      if (tmdbTags.some((tag) => lower.includes(tag))) {
        candidateDirs.push(full);
        continue;
      }
      findDirs(full, depth + 1);
    }
  };
  findDirs(rootResolved, 0);
  if (candidateDirs.length === 0) return null;

  let bestMatch: { pickCode: string; fileName: string; rank: number } | null = null;
  const walkStrm = (dir: string, depth: number) => {
    if (depth > 4) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    const parentName = path.basename(dir);
    for (const ent of entries) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        walkStrm(full, depth + 1);
      } else if (ent.isFile() && ent.name.toLowerCase().endsWith('.strm')) {
        if (targetEpKey) {
          const parsed = extractEpisodeKeyFromMediaName(ent.name, parentName);
          if (!parsed || parsed.key !== targetEpKey) continue;
        }
        try {
          const content = fs.readFileSync(full, 'utf8').slice(0, 4096);
          const pc = extractPickCodeFromStrmContent(content);
          if (!pc) continue;
          const rank = computeSimpleQualityRank(ent.name);
          if (!bestMatch || rank > bestMatch.rank) {
            bestMatch = { pickCode: pc, fileName: ent.name, rank };
          }
        } catch {
          // Safe to ignore: read-only best-match search; an unreadable .strm is skipped and the
          // remaining candidates are still ranked.
        }
      }
    }
  };

  for (const d of candidateDirs) walkStrm(d, 0);
  const found = bestMatch as { pickCode: string; fileName: string; rank: number } | null;
  return found ? { pickCode: found.pickCode, fileName: found.fileName } : null;
}

export interface LocalStrmPlayEpisode {
  id: string;
  pickCode: string;
  seasonNumber: number;
  episodeNumber: number;
  title: string;
  fileName: string;
  quality: string;
  sizeBytes: number;
  versions: Array<{
    pickCode: string;
    fileName: string;
    quality: string;
    sizeBytes: number;
  }>;
}

function detectStrmQualityLabel(fileName: string): string {
  const n = fileName.toLowerCase();
  const is4k = /2160p|4k|uhd/.test(n);
  const isDv = /\bdv\b|dovi|dolby[\s._-]*vision|杜比视界/.test(n);
  const isHdr = /hdr10|hdr/.test(n);
  const isRemux = /remux/.test(n);
  if (is4k && isDv) return '4K 杜比视界';
  if (is4k && isRemux) return '4K REMUX';
  if (is4k && isHdr) return '4K HDR';
  if (is4k) return '4K';
  if (/1080p|1080i|fhd/.test(n)) return isRemux ? '1080P REMUX' : '1080P';
  if (/720p/.test(n)) return '720P';
  return '原画';
}

function normalizeStrmCompareTitle(raw: string): string {
  return String(raw || '')
    .toLowerCase()
    .replace(/[\[(（【{][^\]\)）】}]*[\]\)）】}]/g, ' ')
    .replace(/(19|20)\d{2}/g, ' ')
    .replace(/[\s._\-:：·•/\\!！?？,，'"`~]+/g, '')
    .trim();
}

/**
 * Lists playable `.strm` files on local disk (excluding instant-ingest temp directories)
 * for a given movie/show so Proxy Mode users can directly Web-Play items already in their
 * Emby/STRM library even without running a Standalone 115 Cloud Library scan.
 */
export function listLocalStrmEpisodesForMedia(params: {
  strmRoot: string;
  tmdbId?: number;
  title?: string;
  aliases?: string[];
  year?: string;
  mediaType?: 'movie' | 'tv' | '';
  libraryPath?: string;
  skipTopDirs?: string[];
}): { found: boolean; episodes: LocalStrmPlayEpisode[]; folderPath: string } {
  const empty = { found: false, episodes: [], folderPath: '' };
  const rootResolved = getStrmRootResolved(params.strmRoot);
  if (!fs.existsSync(rootResolved)) return empty;

  const skipSet = new Set(
    ['_temp', 'cloudsub_temp', ...(params.skipTopDirs || [])]
      .map((s) => sanitizeFsSegment(s).toLowerCase())
      .filter(Boolean)
  );

  const tmdbTags =
    params.tmdbId && params.tmdbId > 0
      ? [
          `{tmdb-${params.tmdbId}}`,
          `[tmdb-${params.tmdbId}]`,
          `[tmdbid=${params.tmdbId}]`,
          `{tmdbid=${params.tmdbId}}`,
        ]
      : [];

  const targetNorms = Array.from(
    new Set(
      [params.title || '', ...(params.aliases || [])]
        .map((t) => normalizeStrmCompareTitle(t))
        .filter((n) => n.length >= 2)
    )
  );

  const pathDirs: string[] = [];
  const tmdbDirs: string[] = [];
  const exactNameDirs: string[] = [];
  const fuzzyNameDirs: string[] = [];
  const directStrmFiles: string[] = [];

  // 0. If Emby library_path was provided, try resolving matching relative suffix under strmRoot
  const rawLibPath = String(params.libraryPath || '').trim().replace(/\\/g, '/');
  if (rawLibPath) {
    const segs = rawLibPath.split('/').filter((s) => s && s !== '.' && s !== '..');
    const isFileLike = /\.(strm|mkv|mp4|avi|ts|m2ts|mov|wmv|iso)$/i.test(segs[segs.length - 1] || '');
    const dirSegs = isFileLike ? segs.slice(0, -1) : segs;
    for (let i = 0; i < dirSegs.length; i += 1) {
      const slice = dirSegs.slice(i);
      if (slice.length === 0 || slice.length > 6) continue;
      const cand = path.resolve(rootResolved, ...slice);
      if (cand.startsWith(rootResolved + path.sep) && fs.existsSync(cand)) {
        try {
          if (fs.statSync(cand).isDirectory()) {
            pathDirs.push(cand);
            break;
          }
        } catch {
          // Safe to ignore: existsSync/statSync race on a lookup probe; the next suffix slice or the
          // directory scan fallback below is tried instead.
        }
      }
    }
  }

  const matchesTargetName = (rawName: string): 'exact' | 'fuzzy' | null => {
    if (targetNorms.length === 0) return null;
    const norm = normalizeStrmCompareTitle(rawName);
    if (!norm || norm.length < 2) return null;
    if (targetNorms.includes(norm)) return 'exact';
    for (const tn of targetNorms) {
      if (tn.length >= 2 && (norm.startsWith(tn) || norm.includes(tn))) {
        return 'fuzzy';
      }
    }
    return null;
  };

  const findDirs = (dir: string, depth: number) => {
    if (depth > 4) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      const lower = ent.name.toLowerCase();
      if (ent.isDirectory()) {
        if (lower.startsWith('.') || lower.startsWith('_temp') || skipSet.has(lower)) continue;
        const full = path.join(dir, ent.name);
        if (tmdbTags.length > 0 && tmdbTags.some((tag) => lower.includes(tag))) {
          tmdbDirs.push(full);
          continue;
        }
        const m = matchesTargetName(ent.name);
        if (m === 'exact') {
          exactNameDirs.push(full);
          continue;
        }
        if (m === 'fuzzy') {
          fuzzyNameDirs.push(full);
        }
        findDirs(full, depth + 1);
      } else if (ent.isFile() && lower.endsWith('.strm')) {
        // Also support flat movie `.strm` files placed directly under a category directory
        const base = ent.name.replace(/\.strm$/i, '');
        if (
          (tmdbTags.length > 0 && tmdbTags.some((tag) => lower.includes(tag))) ||
          matchesTargetName(base) !== null
        ) {
          directStrmFiles.push(path.join(dir, ent.name));
        }
      }
    }
  };

  if (pathDirs.length === 0) {
    findDirs(rootResolved, 0);
  }
  const matchedDirs =
    pathDirs.length > 0
      ? pathDirs
      : tmdbDirs.length > 0
        ? tmdbDirs
        : exactNameDirs.length > 0
          ? exactNameDirs
          : fuzzyNameDirs;

  type RawItem = {
    pickCode: string;
    fileName: string;
    seasonNumber: number;
    episodeNumber: number;
    quality: string;
    rank: number;
    epKey: string;
  };
  const collected: RawItem[] = [];
  const seenPickCodes = new Set<string>();

  const collectSingleStrmFile = (full: string, fileName: string, parentName: string) => {
    try {
      const content = fs.readFileSync(full, 'utf8').slice(0, 4096);
      const pc = extractPickCodeFromStrmContent(content);
      if (!pc || seenPickCodes.has(pc)) return;
      seenPickCodes.add(pc);
      const displayFileName = fileName.replace(/\.strm$/i, '');
      const parsed = extractEpisodeKeyFromMediaName(fileName, parentName);
      const seasonNumber = params.mediaType === 'movie' ? 1 : (parsed?.season ?? 1);
      const episodeNumber = params.mediaType === 'movie' ? 1 : (parsed?.episode ?? collected.length + 1);
      const epKey =
        params.mediaType === 'movie'
          ? 'MOVIE'
          : parsed?.key || `S${String(seasonNumber).padStart(2, '0')}E${String(episodeNumber).padStart(2, '0')}`;
      collected.push({
        pickCode: pc,
        fileName: displayFileName,
        seasonNumber,
        episodeNumber,
        quality: detectStrmQualityLabel(displayFileName),
        rank: computeSimpleQualityRank(displayFileName),
        epKey,
      });
    } catch {
      // Safe to ignore: read-only episode listing; an unreadable .strm is omitted from this
      // response only, nothing is persisted.
    }
  };

  const walkStrm = (dir: string, depth: number) => {
    if (depth > 4) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    const parentName = path.basename(dir);
    for (const ent of entries) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        const lower = ent.name.toLowerCase();
        if (lower.startsWith('.') || lower.startsWith('_temp') || skipSet.has(lower)) continue;
        walkStrm(full, depth + 1);
      } else if (ent.isFile() && ent.name.toLowerCase().endsWith('.strm')) {
        collectSingleStrmFile(full, ent.name, parentName);
      }
    }
  };

  for (const d of matchedDirs) walkStrm(d, 0);
  if (collected.length === 0 && directStrmFiles.length > 0) {
    for (const f of directStrmFiles) {
      collectSingleStrmFile(f, path.basename(f), path.basename(path.dirname(f)));
    }
  }

  // Fallback to `.cloudsub_strm_manifest.json` if disk directory names differ from Emby titles
  if (collected.length === 0) {
    const manifest = loadStrmManifest(rootResolved);
    for (const entry of Object.values(manifest)) {
      if (!entry || !isValidPickCode(entry.pickCode || '')) continue;
      const rel = String(entry.relPath || '').replace(/\\/g, '/');
      const topDir = rel.split('/')[0]?.toLowerCase() || '';
      if (!rel || topDir.startsWith('_temp') || skipSet.has(topDir)) continue;
      const relLower = rel.toLowerCase();
      const fnClean = String(entry.fileName || '')
        .replace(VIDEO_EXT_RE, '')
        .replace(/\.strm$/i, '');
      const matchedManifest =
        (tmdbTags.length > 0 && tmdbTags.some((tag) => relLower.includes(tag))) ||
        rel.split('/').some((seg) => matchesTargetName(seg.replace(/\.strm$/i, '')) !== null) ||
        (fnClean ? matchesTargetName(fnClean) !== null : false);
      if (!matchedManifest || seenPickCodes.has(entry.pickCode)) continue;
      seenPickCodes.add(entry.pickCode);
      const displayFileName = String(entry.fileName || path.posix.basename(rel)).replace(/\.strm$/i, '');
      const parentName = path.posix.basename(path.posix.dirname(rel));
      const parsed = extractEpisodeKeyFromMediaName(displayFileName, parentName);
      const seasonNumber = params.mediaType === 'movie' ? 1 : (parsed?.season ?? 1);
      const episodeNumber = params.mediaType === 'movie' ? 1 : (parsed?.episode ?? collected.length + 1);
      const epKey =
        params.mediaType === 'movie'
          ? 'MOVIE'
          : parsed?.key || `S${String(seasonNumber).padStart(2, '0')}E${String(episodeNumber).padStart(2, '0')}`;
      collected.push({
        pickCode: entry.pickCode,
        fileName: displayFileName,
        seasonNumber,
        episodeNumber,
        quality: detectStrmQualityLabel(displayFileName),
        rank: computeSimpleQualityRank(displayFileName),
        epKey,
      });
    }
  }

  if (collected.length === 0) return empty;

  const grouped = new Map<string, RawItem[]>();
  for (const item of collected) {
    const arr = grouped.get(item.epKey) || [];
    arr.push(item);
    grouped.set(item.epKey, arr);
  }

  const episodes: LocalStrmPlayEpisode[] = [];
  for (const [, group] of grouped.entries()) {
    group.sort((a, b) => b.rank - a.rank);
    const primary = group[0];
    const epTitle =
      params.mediaType === 'movie'
        ? params.title || primary.fileName
        : `第 ${primary.episodeNumber} 集`;
    episodes.push({
      id: `cs_strm_ep_${primary.pickCode}`,
      pickCode: primary.pickCode,
      seasonNumber: primary.seasonNumber,
      episodeNumber: primary.episodeNumber,
      title: epTitle,
      fileName: primary.fileName,
      quality: primary.quality,
      sizeBytes: 0,
      versions: group.map((g) => ({
        pickCode: g.pickCode,
        fileName: g.fileName,
        quality: g.quality,
        sizeBytes: 0,
      })),
    });
  }

  episodes.sort((a, b) => a.seasonNumber - b.seasonNumber || a.episodeNumber - b.episodeNumber);
  const resolvedFolder =
    matchedDirs.length > 0
      ? path.relative(rootResolved, matchedDirs[0]).split(path.sep).join('/')
      : directStrmFiles.length > 0
        ? path.relative(rootResolved, path.dirname(directStrmFiles[0])).split(path.sep).join('/')
        : '';
  return {
    found: episodes.length > 0,
    episodes,
    folderPath: resolvedFolder,
  };
}

function safeMoveFileSync(srcPath: string, dstPath: string): void {
  const parent = path.dirname(dstPath);
  if (!fs.existsSync(parent)) {
    fs.mkdirSync(parent, { recursive: true });
  }
  if (fs.existsSync(dstPath) && path.resolve(srcPath) !== path.resolve(dstPath)) {
    try {
      fs.unlinkSync(dstPath);
    } catch {
      // Safe to ignore: renameSync/copyFileSync below overwrite dstPath anyway, and if dstPath truly
      // blocks the move, renameSync throws and that error propagates to the caller.
    }
  }
  try {
    fs.renameSync(srcPath, dstPath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'EXDEV') {
      fs.copyFileSync(srcPath, dstPath);
      fs.unlinkSync(srcPath);
    } else {
      throw err;
    }
  }
}

function pruneEmptyAncestorDirs(startDir: string, rootResolved: string): void {
  let cur = path.resolve(startDir);
  while (cur.startsWith(rootResolved + path.sep) && cur !== rootResolved) {
    try {
      const ents = fs.readdirSync(cur);
      if (ents.length === 0) {
        fs.rmdirSync(cur);
        cur = path.dirname(cur);
      } else {
        break;
      }
    } catch {
      break;
    }
  }
}

function cloudPathToLocalStrmRelSegments(cloudPath: string, libraryRootPath: string): string[] | null {
  const cloudSegs = splitCloudPathSegments(cloudPath);
  const rootSegs = splitCloudPathSegments(libraryRootPath);
  if (rootSegs.length === 0) return cloudSegs;
  if (cloudSegs.length < rootSegs.length) return null;
  for (let i = 0; i < rootSegs.length; i++) {
    if (cloudSegs[i].toLowerCase() !== rootSegs[i].toLowerCase()) {
      return null;
    }
  }
  return cloudSegs.slice(rootSegs.length);
}

function resolveSafeLocalDir(rootResolved: string, rawSegments: string[]): string | null {
  const safeSegs = rawSegments.filter((s) => s.trim() !== '').map(sanitizeFsSegment);
  if (safeSegs.length === 0) return null;
  const full = path.resolve(rootResolved, ...safeSegs);
  if (!full.startsWith(rootResolved + path.sep)) return null;
  return full;
}

/**
 * Targeted local STRM synchronization for ONLY the items executed during 115 Library Rectification.
 * Avoids full-library 115 traversal when rectifying 1 or a few items:
 * - Moves/merges/renames/deletes matching local `.strm` (and companion subtitles) directly on disk
 * - Keeps `.cloudsub_strm_manifest.json` in sync
 * - Only queries 115 for a specific target show folder if the item had no local `.strm` yet (e.g. archived from outside library)
 */
export async function syncLocalStrmForRectifiedPlansReal(params: {
  strmRoot: string;
  baseUrl: string;
  secret: string;
  cookie?: string;
  libraryRootCid?: string;
  libraryRootPath: string;
  executed: Array<{
    id: string;
    kind: string;
    currentPath: string;
    targetPath: string;
    plan: LibraryRectifyExecPlan;
  }>;
}): Promise<{
  ok: boolean;
  moved: number;
  createdOrUpdated: number;
  removed: number;
  msg: string;
}> {
  const rootResolved = getStrmRootResolved(params.strmRoot);
  if (!fs.existsSync(rootResolved)) {
    fs.mkdirSync(rootResolved, { recursive: true });
  }
  const manifest = loadStrmManifest(rootResolved);
  let manifestDirty = false;
  let moved = 0;
  let createdOrUpdated = 0;
  let removed = 0;

  const toRel = (absPath: string) => path.relative(rootResolved, absPath).split(path.sep).join('/');

  const moveOrMergeLocalDir = (srcAbs: string, dstAbs: string): number => {
    if (path.resolve(srcAbs) === path.resolve(dstAbs)) return 0;
    if (!srcAbs.startsWith(rootResolved + path.sep) || !dstAbs.startsWith(rootResolved + path.sep)) return 0;
    if (!fs.existsSync(srcAbs)) return 0;

    let count = 0;
    const walkMove = (curSrc: string, curDst: string, depth: number) => {
      if (depth > 6) return;
      if (!fs.existsSync(curDst)) fs.mkdirSync(curDst, { recursive: true });
      let ents: fs.Dirent[];
      try {
        ents = fs.readdirSync(curSrc, { withFileTypes: true });
      } catch {
        return;
      }
      for (const ent of ents) {
        const sPath = path.join(curSrc, ent.name);
        const dPath = path.join(curDst, ent.name);
        if (ent.isDirectory()) {
          walkMove(sPath, dPath, depth + 1);
          try {
            if (fs.readdirSync(sPath).length === 0) fs.rmdirSync(sPath);
          } catch {
            // Safe to ignore: removing the emptied source dir is cosmetic; leftovers are swept by
            // pruneEmptyAncestorDirs() after the walk.
          }
        } else if (ent.isFile()) {
          const oldRel = toRel(sPath);
          const newRel = toRel(dPath);
          safeMoveFileSync(sPath, dPath);
          if (ent.name.toLowerCase().endsWith('.strm')) {
            count += 1;
            const prevEntry = manifest[oldRel];
            if (prevEntry) {
              delete manifest[oldRel];
              manifest[newRel] = { ...prevEntry, relPath: newRel };
              manifestDirty = true;
            }
          }
        }
      }
    };

    walkMove(srcAbs, dstAbs, 0);
    try {
      if (fs.existsSync(srcAbs) && fs.readdirSync(srcAbs).length === 0) {
        fs.rmdirSync(srcAbs);
      }
    } catch {
      // Safe to ignore: removing the emptied source dir is cosmetic; pruneEmptyAncestorDirs()
      // below retries the cleanup.
    }
    pruneEmptyAncestorDirs(path.dirname(srcAbs), rootResolved);
    return count;
  };

  const resolve115FolderCidBySegs = async (segs: string[]): Promise<string | null> => {
    if (!params.cookie?.trim()) return null;
    let curCid = params.libraryRootCid || '0';
    for (const seg of segs) {
      const listed = await list115AllFilesReal(params.cookie, curCid, 500);
      if (!listed.ok) return null;
      const found = listed.items.find(
        (it) => it.isDir && it.name.trim().toLowerCase() === seg.trim().toLowerCase()
      );
      if (!found) return null;
      curCid = found.fid;
    }
    return curCid;
  };

  const syncSingle115Folder = async (
    folderCid: string,
    relSegs: string[],
    onlyFids?: Set<string>,
    depth = 0
  ): Promise<void> => {
    if (!params.cookie?.trim() || depth > 3) return;
    const listed = await list115AllFilesReal(params.cookie, folderCid, 3000);
    if (!listed.ok) return;
    saveCloud115FolderSnapshot(params.cookie, folderCid, listed.items, relSegs.join('/'));
    const nowSec = Math.floor(Date.now() / 1000);
    for (const item of listed.items) {
      if (item.isDir) {
        if (!onlyFids) {
          await syncSingle115Folder(item.fid, [...relSegs, item.name], undefined, depth + 1);
        }
      } else if (VIDEO_EXT_RE.test(item.name) && item.pickCode) {
        if (onlyFids && !onlyFids.has(item.fid)) continue;
        const wr = writeStrmFile({
          strmRoot: rootResolved,
          baseUrl: params.baseUrl,
          secret: params.secret,
          relativeSegments: relSegs,
          mediaFileName: item.name,
          pickCode: item.pickCode,
        });
        if (wr.ok && wr.strmPath) {
          if (wr.changed) createdOrUpdated += 1;
          const relPath = toRel(wr.strmPath);
          manifest[relPath] = {
            relPath,
            fid: item.fid,
            pickCode: item.pickCode,
            fileName: item.name,
            syncedAt: nowSec,
          };
          manifestDirty = true;
        }
      }
    }
  };

  const findManifestEntryByFid = (fid: string): StrmManifestEntry | undefined => {
    for (const entry of Object.values(manifest)) {
      if (entry.fid === fid) return entry;
    }
    return undefined;
  };

  const moveCompanionSubtitles = (oldStrmPath: string, newStrmPath: string) => {
    moveCompanionSidecarsForStrm(rootResolved, oldStrmPath, newStrmPath, safeMoveFileSync);
  };

  const removeDirRecursiveSafe = (absDir: string): number => {
    if (!absDir.startsWith(rootResolved + path.sep) || !fs.existsSync(absDir)) return 0;
    let count = 0;
    const walkDel = (d: string, depth: number) => {
      if (depth > 6) return;
      let ents: fs.Dirent[];
      try {
        ents = fs.readdirSync(d, { withFileTypes: true });
      } catch {
        return;
      }
      for (const ent of ents) {
        const p = path.join(d, ent.name);
        if (ent.isDirectory()) {
          walkDel(p, depth + 1);
          try {
            fs.rmdirSync(p);
          } catch {
            // Safe to ignore: walkDel removes every file first, so rmdir only fails if a file unlink
            // failed (already logged below) or on a benign race.
          }
        } else if (ent.isFile()) {
          const rel = toRel(p);
          try {
            fs.unlinkSync(p);
            if (ent.name.toLowerCase().endsWith('.strm')) count += 1;
            if (manifest[rel]) {
              delete manifest[rel];
              manifestDirty = true;
            }
          } catch (err) {
            // File stays on disk and its manifest entry is kept (delete happens after unlink).
            console.warn(`[CloudSub:strm] 整理时删除本地文件失败 (${rel}):`, err);
          }
        }
      }
    };
    walkDel(absDir, 0);
    try {
      if (fs.existsSync(absDir) && fs.readdirSync(absDir).length === 0) {
        fs.rmdirSync(absDir);
      }
    } catch {
      // Safe to ignore: only fails when a file unlink above failed (already logged) or on a benign
      // race; pruneEmptyAncestorDirs() below retries.
    }
    pruneEmptyAncestorDirs(path.dirname(absDir), rootResolved);
    return count;
  };

  for (const item of params.executed) {
    const plan = item.plan;
    if (plan.op === 'move_or_merge_dir') {
      const srcSegs = cloudPathToLocalStrmRelSegments(item.currentPath, params.libraryRootPath);
      const dstSegs = [...plan.targetSubCatSegments, plan.canonicalShowDir];
      const dstAbs = resolveSafeLocalDir(rootResolved, dstSegs);
      const srcAbs = srcSegs ? resolveSafeLocalDir(rootResolved, srcSegs) : null;
      if (srcAbs && dstAbs && fs.existsSync(srcAbs)) {
        moved += moveOrMergeLocalDir(srcAbs, dstAbs);
      } else if (dstAbs && params.cookie?.trim()) {
        // Source had no local STRM yet (e.g. came from outside library) -> sync ONLY this single target show dir
        const targetCid = (await resolve115FolderCidBySegs(dstSegs)) || plan.fid;
        if (targetCid) {
          await syncSingle115Folder(targetCid, dstSegs);
        }
      }
    } else if (plan.op === 'merge_dup_dir') {
      const srcSegs = cloudPathToLocalStrmRelSegments(item.currentPath, params.libraryRootPath);
      const dstSegs =
        srcSegs && srcSegs.length > 0
          ? [...srcSegs.slice(0, -1), plan.cleanName]
          : cloudPathToLocalStrmRelSegments(item.targetPath, params.libraryRootPath);
      const srcAbs = srcSegs ? resolveSafeLocalDir(rootResolved, srcSegs) : null;
      const dstAbs = dstSegs ? resolveSafeLocalDir(rootResolved, dstSegs) : null;
      if (srcAbs && dstAbs && fs.existsSync(srcAbs)) {
        moved += moveOrMergeLocalDir(srcAbs, dstAbs);
      } else if (dstSegs && params.cookie?.trim()) {
        const targetCid = plan.dstCid || (await resolve115FolderCidBySegs(dstSegs));
        if (targetCid) {
          await syncSingle115Folder(targetCid, dstSegs);
        }
      }
    } else if (plan.op === 'route_video_to_sub') {
      const renameMap = new Map(plan.renames.map((r) => [r.fid, r.newName]));
      const missingFids = new Set<string>();
      const curSegs = cloudPathToLocalStrmRelSegments(item.currentPath, params.libraryRootPath);

      for (const fid of plan.fids) {
        const mfEntry = findManifestEntryByFid(fid);
        let srcStrmAbs: string | null = null;
        let origFileName = '';

        if (mfEntry) {
          const cand = path.resolve(rootResolved, mfEntry.relPath);
          if (cand.startsWith(rootResolved + path.sep) && fs.existsSync(cand)) {
            srcStrmAbs = cand;
            origFileName = mfEntry.fileName || path.basename(cand, '.strm');
          }
        }
        // Fallback: derive local .strm path directly from item.currentPath if it points to the video file
        if (!srcStrmAbs && curSegs && curSegs.length >= 2) {
          const rawFile = curSegs[curSegs.length - 1];
          if (VIDEO_EXT_RE.test(rawFile)) {
            try {
              const cand = resolveSafeStrmPath(rootResolved, curSegs.slice(0, -1), rawFile);
              if (fs.existsSync(cand)) {
                srcStrmAbs = cand;
                origFileName = rawFile;
              }
            } catch {
              // Safe to ignore: defensive path-escape guard on a fallback probe; the fid then goes to
              // missingFids and is re-synced from 115 below.
            }
          }
        }

        const targetName = renameMap.get(fid) || origFileName;
        if (srcStrmAbs && targetName) {
          // Only move video .strm (subtitles in plan.fids are handled via companion move or skipped if not in manifest)
          if (SUBTITLE_EXT_RE.test(targetName)) continue;
          try {
            const dstStrmAbs = resolveSafeStrmPath(rootResolved, plan.targetSegments, targetName);
            const oldRel = toRel(srcStrmAbs);
            const newRel = toRel(dstStrmAbs);
            safeMoveFileSync(srcStrmAbs, dstStrmAbs);
            moveCompanionSubtitles(srcStrmAbs, dstStrmAbs);
            pruneEmptyAncestorDirs(path.dirname(srcStrmAbs), rootResolved);
            moved += 1;
            const prev = manifest[oldRel];
            if (prev) {
              delete manifest[oldRel];
              manifest[newRel] = {
                ...prev,
                relPath: newRel,
                fileName: targetName,
                syncedAt: Math.floor(Date.now() / 1000),
              };
              manifestDirty = true;
            }
          } catch {
            missingFids.add(fid);
          }
        } else {
          missingFids.add(fid);
        }
      }

      if (missingFids.size > 0 && params.cookie?.trim()) {
        const targetCid = await resolve115FolderCidBySegs(plan.targetSegments);
        if (targetCid) {
          await syncSingle115Folder(targetCid, plan.targetSegments, missingFids);
        }
      }
    } else if (plan.op === 'trash_files') {
      const removedPaths = new Set<string>();
      const unlinkStrmAndCompanionSubs = (strmAbs: string) => {
        if (!strmAbs.startsWith(rootResolved + path.sep) || removedPaths.has(strmAbs)) return;
        const dir = path.dirname(strmAbs);
        if (fs.existsSync(strmAbs)) {
          try {
            fs.unlinkSync(strmAbs);
            removed += 1;
            removedPaths.add(strmAbs);
          } catch (err) {
            // The manifest entry is still dropped below, so log the dead .strm left on disk
            // (pointing at a file already trashed on 115).
            console.warn(`[CloudSub:strm] 删除已入回收站文件对应的 STRM 失败 (${strmAbs}):`, err);
          }
        }
        const rel = toRel(strmAbs);
        if (manifest[rel]) {
          delete manifest[rel];
          manifestDirty = true;
        }
        // Also remove companion NFO, episode thumb, and delimiter-bounded sibling subtitles
        removeCompanionSidecarsForStrm(rootResolved, strmAbs);
        pruneEmptyAncestorDirs(dir, rootResolved);
      };

      for (const fid of plan.fids) {
        for (const [rel, entry] of Object.entries(manifest)) {
          if (entry.fid === fid) {
            const abs = path.resolve(rootResolved, rel);
            unlinkStrmAndCompanionSubs(abs);
          }
        }
      }

      // Direct folderPath + fileNames fallback: ensures batch deletions (e.g. 91 foreign episodes or (1) dupes)
      // ALWAYS remove their local STRMs even when manifest lacks an old fid entry!
      if (plan.folderPath && Array.isArray(plan.fileNames) && plan.fileNames.length > 0) {
        const folderSegs = cloudPathToLocalStrmRelSegments(plan.folderPath, params.libraryRootPath);
        if (folderSegs && folderSegs.length > 0) {
          for (const fn of plan.fileNames) {
            if (!VIDEO_EXT_RE.test(fn)) continue;
            try {
              const strmAbs = resolveSafeStrmPath(rootResolved, folderSegs, fn);
              unlinkStrmAndCompanionSubs(strmAbs);
            } catch {
              // Safe to ignore: unlinkStrmAndCompanionSubs() handles/logs its own I/O errors, so only
              // the defensive path-escape guard of resolveSafeStrmPath() can land here.
            }
          }
        }
      }

      const curSegs = cloudPathToLocalStrmRelSegments(item.currentPath, params.libraryRootPath);
      if (curSegs && curSegs.length > 0) {
        const last = curSegs[curSegs.length - 1];
        if (VIDEO_EXT_RE.test(last)) {
          try {
            const strmAbs = resolveSafeStrmPath(rootResolved, curSegs.slice(0, -1), last);
            unlinkStrmAndCompanionSubs(strmAbs);
          } catch {
            // Safe to ignore: unlinkStrmAndCompanionSubs() handles/logs its own I/O errors, so only
            // the defensive path-escape guard of resolveSafeStrmPath() can land here.
          }
        } else {
          const dirOrFileAbs = resolveSafeLocalDir(rootResolved, curSegs);
          if (dirOrFileAbs && fs.existsSync(dirOrFileAbs)) {
            try {
              const st = fs.statSync(dirOrFileAbs);
              if (st.isDirectory() && item.kind === 'empty_or_junk') {
                removed += removeDirRecursiveSafe(dirOrFileAbs);
              } else if (st.isFile()) {
                fs.unlinkSync(dirOrFileAbs);
                const rel = toRel(dirOrFileAbs);
                if (manifest[rel]) {
                  delete manifest[rel];
                  manifestDirty = true;
                }
                pruneEmptyAncestorDirs(path.dirname(dirOrFileAbs), rootResolved);
              }
            } catch (err) {
              // Rectify plan already trashed this on 115; the local file/dir was NOT removed.
              console.warn(`[CloudSub:strm] 整理时清理本地路径失败 (${dirOrFileAbs}):`, err);
            }
          }
        }
      }
    }
  }

  if (manifestDirty) {
    saveStrmManifest(rootResolved, manifest);
  }

  const parts: string[] = [];
  if (moved > 0) parts.push(`移动/更新 ${moved} 个`);
  if (createdOrUpdated > 0) parts.push(`新增 ${createdOrUpdated} 个`);
  if (removed > 0) parts.push(`清理 ${removed} 个`);
  const summary = parts.length > 0 ? `已定向同步本地 STRM（${parts.join('，')}）` : '本地 STRM 无需变动';

  return {
    ok: true,
    moved,
    createdOrUpdated,
    removed,
    msg: summary,
  };
}

// ============================================================================
// Round 5 Phase 3: Out-of-Range / Fake-Episode STRM Cleanup & Tier 1 Write Gate
// ============================================================================

export interface StrmBlockedForeignEpisodeInfo {
  relPath: string;
  fileName: string;
  subId: number;
  subTitle: string;
  tmdbId: number;
  parsedSeason: number;
  parsedEpisode: number;
  reason: string;
}

interface TvSubBoundsEntry {
  sub: Subscription;
  meta: ResolvedRectifyShowMeta;
}

interface TvSubBoundsLookupIndex {
  byTmdbId: Map<number, TvSubBoundsEntry>;
  byNormTitle: Map<string, TvSubBoundsEntry[]>;
}

function extractTmdbIdFromSegment(raw: string): number {
  const m = String(raw || '').match(/[\[{]tmdb(?:id)?[-=](\d+)[\]}]/i);
  if (!m) return 0;
  const n = Number(m[1]);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

function isMoviePartitionRelSegments(relSegments: string[]): boolean {
  const top = String(relSegments[0] || '').trim().toLowerCase();
  const sub = String(relSegments[1] || '').trim().toLowerCase();
  return /^(?:电影|movies?|film)$/i.test(top) || /电影/.test(sub);
}

function buildTvBoundsMetaFromSubscription(sub: Subscription): ResolvedRectifyShowMeta | null {
  if (!sub || sub.media_type !== 'tv') return null;
  if (!sub.tmdb_id || sub.tmdb_id <= 0) return null;
  const hasRegularSeasons =
    Array.isArray(sub.season_map) &&
    sub.season_map.some((s) => s.season_number >= 1 && s.episode_count > 0);
  if ((!sub.total_eps || sub.total_eps <= 0) && !hasRegularSeasons) {
    return null;
  }
  return {
    title: sub.official || sub.title,
    alias: sub.alias || '',
    year: sub.year || '',
    tmdbId: sub.tmdb_id,
    mediaType: 'tv',
    genres: Array.isArray(sub.genres) ? sub.genres : [],
    region: sub.region || '其他',
    categoryOverride: sub.category_override,
    overview: sub.overview || '',
    seasonMap: sub.season_map,
    totalEps: sub.total_eps,
    airedEps: sub.aired_eps,
    tmdbStatus: sub.tmdb_status,
    episodeGroupId: sub.tmdb_episode_group_id,
    episodeGroupName: sub.tmdb_episode_group_name,
    source: sub.tmdb_episode_group_id
      ? `订阅剧集组(${sub.tmdb_episode_group_name || sub.tmdb_episode_group_id})`
      : '订阅元数据',
  };
}

function buildTvSubBoundsLookupIndex(subs: Subscription[]): TvSubBoundsLookupIndex {
  const byTmdbId = new Map<number, TvSubBoundsEntry>();
  const byNormTitle = new Map<string, TvSubBoundsEntry[]>();

  for (const sub of subs) {
    const meta = buildTvBoundsMetaFromSubscription(sub);
    if (!meta) continue;
    const entry: TvSubBoundsEntry = { sub, meta };
    if (!byTmdbId.has(sub.tmdb_id)) {
      byTmdbId.set(sub.tmdb_id, entry);
    }

    const keys = new Set<string>();
    const addKey = (raw?: string) => {
      const k = normalizeFolderMatchKey(raw || '');
      if (k && k.length >= 2) keys.add(k);
    };
    addKey(sub.official);
    addKey(sub.title);
    if (sub.alias) {
      for (const part of sub.alias.split(/[/|、,，]/)) {
        addKey(part);
      }
    }
    for (const k of keys) {
      const list = byNormTitle.get(k) || [];
      if (!list.some((x) => x.sub.tmdb_id === sub.tmdb_id)) {
        list.push(entry);
        byNormTitle.set(k, list);
      }
    }
  }

  return { byTmdbId, byNormTitle };
}

function resolveTvSubBoundsFromRelSegments(
  relSegments: string[],
  index: TvSubBoundsLookupIndex
): {
  sub: Subscription;
  meta: ResolvedRectifyShowMeta;
  showRelDir: string;
  isSeasonSubdir: boolean;
  currentSeasonNum: number | null;
} | null {
  const cleanSegs = relSegments.map((s) => String(s || '').trim()).filter(Boolean);
  if (cleanSegs.length === 0) return null;
  if (isMoviePartitionRelSegments(cleanSegs)) return null;

  const lastSeasonNum =
    cleanSegs.length >= 2 ? parseSeasonFolderNumber(cleanSegs[cleanSegs.length - 1]) : null;
  const isSeasonSubdir = lastSeasonNum !== null;
  const showSegments = isSeasonSubdir ? cleanSegs.slice(0, -1) : cleanSegs;
  if (showSegments.length === 0) return null;

  const showFolderName = showSegments[showSegments.length - 1];
  const showRelDir = showSegments.join('/');

  // 1. Primary: explicit {tmdb-ID} tag on show folder (or ancestor segment)
  let tmdbId = extractTmdbIdFromSegment(showFolderName);
  if (tmdbId <= 0) {
    for (let i = showSegments.length - 2; i >= 0; i--) {
      const ancestorId = extractTmdbIdFromSegment(showSegments[i]);
      if (ancestorId > 0) {
        tmdbId = ancestorId;
        break;
      }
    }
  }
  if (tmdbId > 0) {
    const hit = index.byTmdbId.get(tmdbId);
    if (!hit) return null;
    return {
      sub: hit.sub,
      meta: hit.meta,
      showRelDir,
      isSeasonSubdir,
      currentSeasonNum: lastSeasonNum,
    };
  }

  // 2. Secondary (only when no explicit tmdb tag is present): exact unique title match
  const normFolder = normalizeFolderMatchKey(showFolderName);
  if (!normFolder || normFolder.length < 2) return null;
  const hits = index.byNormTitle.get(normFolder);
  if (!hits || hits.length !== 1) return null;
  return {
    sub: hits[0].sub,
    meta: hits[0].meta,
    showRelDir,
    isSeasonSubdir,
    currentSeasonNum: lastSeasonNum,
  };
}

/**
 * Write-gate helper shared by `reconcileStrmFromCloud115DbReal` and `sync115LibraryToStrmReal`.
 * Blocks writing `.strm` files that hit Tier 1 `foreign_episode` (`parsedSeason >= 1`)
 * according to the single source of truth `evaluateTvFileEpisodeBounds`.
 */
export function checkStrmTier1ForeignEpisodeGate(params: {
  relSegments: string[];
  fileName: string;
  subs?: Subscription[];
  tvSubIndex?: TvSubBoundsLookupIndex;
}): {
  blocked: boolean;
  sub?: Subscription;
  eval?: TvEpisodeBoundsEval;
} {
  const index =
    params.tvSubIndex ||
    (params.subs && params.subs.length > 0 ? buildTvSubBoundsLookupIndex(params.subs) : null);
  if (!index) return { blocked: false };

  const resolved = resolveTvSubBoundsFromRelSegments(params.relSegments, index);
  if (!resolved) return { blocked: false };
  // Season 00 / Specials is always immune
  if (resolved.isSeasonSubdir && resolved.currentSeasonNum === 0) {
    return { blocked: false };
  }

  const ev = evaluateTvFileEpisodeBounds({
    meta: resolved.meta,
    fileName: params.fileName,
    isSeasonSubdir: resolved.isSeasonSubdir,
    currentSeasonNum: resolved.currentSeasonNum,
  });
  if (ev && ev.anomaly === 'foreign_episode' && ev.parsedSeason >= 1) {
    return { blocked: true, sub: resolved.sub, eval: ev };
  }
  return { blocked: false };
}

export type OutOfRangeStrmTier = 'tier1_foreign' | 'tier2_overflow' | 'tier3_protected';

export interface OutOfRangeStrmFinding {
  relPath: string;
  showRelDir: string;
  showTitle: string;
  tmdbId: number;
  subId: number;
  fileName: string;
  pickCode?: string;
  fid?: string;
  tier: OutOfRangeStrmTier;
  anomaly: 'foreign_episode' | 'episode_overflow';
  parsedSeason: number;
  parsedEpisode: number;
  maxSeasonEp?: number;
  totalRegularEps: number;
  cloudMissingConfirmed: boolean;
  action: 'delete' | 'deleted' | 'protected' | 'circuit_broken';
  reason: string;
}

export interface OutOfRangeShowSummary {
  showRelDir: string;
  showTitle: string;
  tmdbId: number;
  subId: number;
  totalLocalStrms: number;
  tier1Count: number;
  tier2Count: number;
  tier3Count: number;
  deletedCount: number;
  circuitBroken: boolean;
  circuitBreakReason?: string;
}

export interface CleanOutOfRangeStrmsResult {
  ok: boolean;
  dry: boolean;
  scannedShows: number;
  scannedFiles: number;
  tier1ForeignCount: number;
  tier2OverflowCount: number;
  tier3ProtectedCount: number;
  plannedDeleteCount: number;
  deletedStrmCount: number;
  deletedSidecarCount: number;
  removedManifestCount: number;
  deletedCloudIndexCount: number;
  circuitBrokenShows: number;
  affectedSubIds: number[];
  shows: OutOfRangeShowSummary[];
  findings: OutOfRangeStrmFinding[];
  protectedFindings: OutOfRangeStrmFinding[];
  deletedRelPaths: string[];
  deletedPickCodes: string[];
  deletedFids: string[];
  msg: string;
}

/**
 * Scans local STRM TV show folders and classifies/cleans out-of-range episode STRMs
 * using `rectifyCore.ts#evaluateTvFileEpisodeBounds` as the sole source of truth:
 * - Tier 1 (`foreign_episode`, parsedSeason >= 1, Season 00 immune): auto-delete `.strm` + sidecars + manifest entry
 * - Tier 2 (`episode_overflow` AND (confirmed missing on 115 OR (bound episode group AND (ended OR non-latest season)))):
 *   allowed to auto-delete, guarded by per-show circuit breaker (>50% of show's local STRMs AND >=10 live files)
 * - Tier 3 (mild overflow without episode group / still alive on cloud): NEVER auto-deleted; reported for audit/log
 */
export function cleanOutOfRangeStrmsReal(params: {
  strmRoot: string;
  subs: Subscription[];
  dry?: boolean;
  skipTopDirs?: string[];
  onlyTmdbIds?: number[];
  confirmedDeadPickCodes?: ReadonlySet<string>;
  confirmedDeadRelPaths?: ReadonlySet<string>;
  onDeleteCloudIndex?: (info: { pickCodes: string[]; fids: string[] }) => number;
  onWarn?: (msg: string) => void;
}): CleanOutOfRangeStrmsResult {
  const dry = params.dry !== false;
  const rootResolved = getStrmRootResolved(params.strmRoot);
  if (!fs.existsSync(rootResolved)) {
    return {
      ok: true,
      dry,
      scannedShows: 0,
      scannedFiles: 0,
      tier1ForeignCount: 0,
      tier2OverflowCount: 0,
      tier3ProtectedCount: 0,
      plannedDeleteCount: 0,
      deletedStrmCount: 0,
      deletedSidecarCount: 0,
      removedManifestCount: 0,
      deletedCloudIndexCount: 0,
      circuitBrokenShows: 0,
      affectedSubIds: [],
      shows: [],
      findings: [],
      protectedFindings: [],
      deletedRelPaths: [],
      deletedPickCodes: [],
      deletedFids: [],
      msg: `本地 STRM 目录不存在，跳过假集号清理：${rootResolved}`,
    };
  }

  const tvSubIndex = buildTvSubBoundsLookupIndex(params.subs || []);
  const onlyTmdbSet =
    params.onlyTmdbIds && params.onlyTmdbIds.length > 0 ? new Set(params.onlyTmdbIds) : null;
  const skipTopDirs = params.skipTopDirs && params.skipTopDirs.length > 0 ? params.skipTopDirs : ['_temp'];
  const allLocalRels = listLocalStrmRelPaths(rootResolved, skipTopDirs);
  const manifest = loadStrmManifest(rootResolved);
  const manifestLowerKeyMap = new Map<string, string>();
  for (const key of Object.keys(manifest)) {
    manifestLowerKeyMap.set(key.toLowerCase(), key);
  }

  interface ShowFileEntry {
    relPath: string;
    fileName: string;
    isSeasonSubdir: boolean;
    currentSeasonNum: number | null;
    manifestKey?: string;
    pickCode?: string;
    fid?: string;
  }

  interface ShowGroup {
    showRelDir: string;
    sub: Subscription;
    meta: ResolvedRectifyShowMeta;
    files: ShowFileEntry[];
  }

  const showGroups = new Map<string, ShowGroup>();
  const hasDeadPickCodeSet = Boolean(params.confirmedDeadPickCodes && params.confirmedDeadPickCodes.size > 0);

  for (const relPath of allLocalRels) {
    const parts = relPath.split('/').filter(Boolean);
    if (parts.length < 2) continue;
    const fileName = parts[parts.length - 1];
    const dirSegments = parts.slice(0, -1);

    const resolved = resolveTvSubBoundsFromRelSegments(dirSegments, tvSubIndex);
    if (!resolved) continue;
    if (onlyTmdbSet && !onlyTmdbSet.has(resolved.sub.tmdb_id)) continue;

    const manifestKey = manifest[relPath] ? relPath : manifestLowerKeyMap.get(relPath.toLowerCase());
    const manEntry = manifestKey ? manifest[manifestKey] : undefined;
    let pickCode = manEntry?.pickCode || undefined;
    if (!pickCode && hasDeadPickCodeSet) {
      try {
        const fullAbs = path.resolve(rootResolved, relPath);
        if (fullAbs.startsWith(rootResolved + path.sep)) {
          pickCode = extractPickCodeFromStrmContent(fs.readFileSync(fullAbs, 'utf8')) || undefined;
        }
      } catch {
        // non-fatal read failure
      }
    }

    let grp = showGroups.get(resolved.showRelDir);
    if (!grp) {
      grp = {
        showRelDir: resolved.showRelDir,
        sub: resolved.sub,
        meta: resolved.meta,
        files: [],
      };
      showGroups.set(resolved.showRelDir, grp);
    }
    grp.files.push({
      relPath,
      fileName,
      isSeasonSubdir: resolved.isSeasonSubdir,
      currentSeasonNum: resolved.currentSeasonNum,
      manifestKey,
      pickCode,
      fid: manEntry?.fid || undefined,
    });
  }

  let scannedShows = 0;
  let scannedFiles = 0;
  let tier1ForeignCount = 0;
  let tier2OverflowCount = 0;
  let tier3ProtectedCount = 0;
  let plannedDeleteCount = 0;
  let deletedStrmCount = 0;
  let deletedSidecarCount = 0;
  let removedManifestCount = 0;
  let deletedCloudIndexCount = 0;
  let circuitBrokenShows = 0;

  const affectedSubIdSet = new Set<number>();
  const shows: OutOfRangeShowSummary[] = [];
  const findings: OutOfRangeStrmFinding[] = [];
  const protectedFindings: OutOfRangeStrmFinding[] = [];
  const deletedRelPaths: string[] = [];
  const deletedPickCodes: string[] = [];
  const deletedFids: string[] = [];
  const deadIndexPickCodes: string[] = [];
  const deadIndexFids: string[] = [];
  let manifestDirty = false;

  for (const grp of showGroups.values()) {
    scannedShows += 1;
    const totalLocalStrms = grp.files.length;
    scannedFiles += totalLocalStrms;

    const existingSeasonEps = collectShowExistingSeasonEps(
      grp.files.map((f) => ({
        fileName: f.fileName,
        folderSeasonNum: f.isSeasonSubdir ? f.currentSeasonNum : null,
      }))
    );
    const regularSeasons = (grp.meta.seasonMap || [])
      .filter((s) => s.season_number >= 1 && s.episode_count > 0)
      .sort((a, b) => a.season_number - b.season_number);
    const maxSeasonNum =
      regularSeasons.length > 0 ? regularSeasons[regularSeasons.length - 1].season_number : 1;
    const isEnded = /^(?:ended|canceled|cancelled)$/i.test(grp.meta.tmdbStatus || '');
    const hasEpisodeGroup = Boolean((grp.meta.episodeGroupId || '').trim());

    const showTier1: Array<{ file: ShowFileEntry; finding: OutOfRangeStrmFinding }> = [];
    const showTier2: Array<{ file: ShowFileEntry; finding: OutOfRangeStrmFinding }> = [];
    const showTier3: OutOfRangeStrmFinding[] = [];

    for (const file of grp.files) {
      // Redline: Season 00 / Specials is always immune
      if (file.isSeasonSubdir && file.currentSeasonNum === 0) continue;

      const ev = evaluateTvFileEpisodeBounds({
        meta: grp.meta,
        fileName: file.fileName,
        isSeasonSubdir: file.isSeasonSubdir,
        currentSeasonNum: file.currentSeasonNum,
        existingSeasonEps,
      });
      if (!ev) continue;
      if (ev.parsedSeason < 1) continue;
      if (ev.anomaly === 'preview_in_season') continue;

      const cloudMissingConfirmed = Boolean(
        (file.pickCode && params.confirmedDeadPickCodes?.has(file.pickCode)) ||
          params.confirmedDeadRelPaths?.has(file.relPath)
      );

      if (ev.anomaly === 'foreign_episode') {
        const finding: OutOfRangeStrmFinding = {
          relPath: file.relPath,
          showRelDir: grp.showRelDir,
          showTitle: grp.meta.title,
          tmdbId: grp.meta.tmdbId,
          subId: grp.sub.id,
          fileName: file.fileName,
          pickCode: file.pickCode,
          fid: file.fid,
          tier: 'tier1_foreign',
          anomaly: 'foreign_episode',
          parsedSeason: ev.parsedSeason,
          parsedEpisode: ev.parsedEpisode,
          maxSeasonEp: ev.maxSeasonEp,
          totalRegularEps: ev.totalRegularEps,
          cloudMissingConfirmed,
          action: 'delete',
          reason: ev.reason,
        };
        showTier1.push({ file, finding });
        continue;
      }

      // anomaly === 'episode_overflow'
      const isNonLatestSeason = regularSeasons.length > 0 && ev.parsedSeason < maxSeasonNum;
      const tier2Eligible =
        cloudMissingConfirmed || (hasEpisodeGroup && (isEnded || isNonLatestSeason));

      if (tier2Eligible) {
        const tier2Why = cloudMissingConfirmed
          ? '（已确认 115 云端不存在）'
          : isEnded
            ? '（已绑定 TMDB 剧集组且剧集已完结）'
            : '（已绑定 TMDB 剧集组且非最新季）';
        const finding: OutOfRangeStrmFinding = {
          relPath: file.relPath,
          showRelDir: grp.showRelDir,
          showTitle: grp.meta.title,
          tmdbId: grp.meta.tmdbId,
          subId: grp.sub.id,
          fileName: file.fileName,
          pickCode: file.pickCode,
          fid: file.fid,
          tier: 'tier2_overflow',
          anomaly: 'episode_overflow',
          parsedSeason: ev.parsedSeason,
          parsedEpisode: ev.parsedEpisode,
          maxSeasonEp: ev.maxSeasonEp,
          totalRegularEps: ev.totalRegularEps,
          cloudMissingConfirmed,
          action: 'delete',
          reason: `${ev.reason}${tier2Why}`,
        };
        showTier2.push({ file, finding });
      } else {
        const finding: OutOfRangeStrmFinding = {
          relPath: file.relPath,
          showRelDir: grp.showRelDir,
          showTitle: grp.meta.title,
          tmdbId: grp.meta.tmdbId,
          subId: grp.sub.id,
          fileName: file.fileName,
          pickCode: file.pickCode,
          fid: file.fid,
          tier: 'tier3_protected',
          anomaly: 'episode_overflow',
          parsedSeason: ev.parsedSeason,
          parsedEpisode: ev.parsedEpisode,
          maxSeasonEp: ev.maxSeasonEp,
          totalRegularEps: ev.totalRegularEps,
          cloudMissingConfirmed: false,
          action: 'protected',
          reason: `${ev.reason}（Tier 3 温和溢出保护：未绑定 TMDB 剧集组或云端文件仍存活，绝不自动删除）`,
        };
        showTier3.push(finding);
      }
    }

    // Per-show circuit breaker (non-Tier-1 live files > 50% of show's local STRM total AND >= 10)
    const liveTier2 = showTier2.filter((x) => !x.finding.cloudMissingConfirmed);
    let showCircuitBroken = false;
    let circuitBreakReason: string | undefined;
    if (liveTier2.length >= 10 && liveTier2.length > totalLocalStrms * 0.5) {
      showCircuitBroken = true;
      circuitBrokenShows += 1;
      circuitBreakReason = `《${grp.meta.title}》拟自动清理 ${liveTier2.length}/${totalLocalStrms} 个存活溢出 STRM（超过 50% 且 ≥10，非 Tier 1），触发单剧防误删熔断，本次仅记录不删除`;
      params.onWarn?.(circuitBreakReason);
      for (const item of liveTier2) {
        item.finding.action = 'circuit_broken';
        item.finding.reason = `${item.finding.reason}（触发熔断跳过删除）`;
      }
    }

    tier1ForeignCount += showTier1.length;
    tier2OverflowCount += showTier2.length;
    tier3ProtectedCount += showTier3.length;

    const toDelete = [...showTier1, ...showTier2].filter((x) => x.finding.action === 'delete');
    plannedDeleteCount += toDelete.length;

    let showDeleted = 0;
    if (!dry && toDelete.length > 0) {
      for (const { file, finding } of toDelete) {
        const fullAbs = path.resolve(rootResolved, file.relPath);
        if (!fullAbs.startsWith(rootResolved + path.sep)) continue;
        let pc = file.pickCode;
        if (!pc) {
          try {
            pc = extractPickCodeFromStrmContent(fs.readFileSync(fullAbs, 'utf8')) || undefined;
          } catch {
            // ignore
          }
        }
        try {
          if (fs.existsSync(fullAbs) && fs.statSync(fullAbs).isFile()) {
            fs.unlinkSync(fullAbs);
            deletedStrmCount += 1;
            showDeleted += 1;
            deletedSidecarCount += removeCompanionSidecarsForStrm(rootResolved, fullAbs);
          }
          if (file.manifestKey && manifest[file.manifestKey]) {
            delete manifest[file.manifestKey];
            manifestDirty = true;
            removedManifestCount += 1;
          }
          finding.action = 'deleted';
          finding.pickCode = pc;
          deletedRelPaths.push(file.relPath);
          if (pc) deletedPickCodes.push(pc);
          if (file.fid) deletedFids.push(file.fid);
          if (finding.cloudMissingConfirmed) {
            if (pc) deadIndexPickCodes.push(pc);
            if (file.fid) deadIndexFids.push(file.fid);
          }
          affectedSubIdSet.add(grp.sub.id);
        } catch (err) {
          const errMsg = `清理假集号 STRM 失败 (${file.relPath}): ${(err as Error).message}`;
          console.warn(`[CloudSub:strm] ${errMsg}`);
          params.onWarn?.(errMsg);
        }
      }
    }

    for (const item of showTier1) findings.push(item.finding);
    for (const item of showTier2) findings.push(item.finding);
    for (const f of showTier3) {
      findings.push(f);
      protectedFindings.push(f);
    }

    if (showTier1.length > 0 || showTier2.length > 0 || showTier3.length > 0) {
      shows.push({
        showRelDir: grp.showRelDir,
        showTitle: grp.meta.title,
        tmdbId: grp.meta.tmdbId,
        subId: grp.sub.id,
        totalLocalStrms,
        tier1Count: showTier1.length,
        tier2Count: showTier2.length,
        tier3Count: showTier3.length,
        deletedCount: showDeleted,
        circuitBroken: showCircuitBroken,
        circuitBreakReason,
      });
    }
  }

  if (!dry) {
    if (manifestDirty) {
      saveStrmManifest(rootResolved, manifest);
    }
    if (deletedStrmCount > 0) {
      pruneEmptyLocalDirs(rootResolved, rootResolved);
    }
    if ((deadIndexPickCodes.length > 0 || deadIndexFids.length > 0) && params.onDeleteCloudIndex) {
      deletedCloudIndexCount = params.onDeleteCloudIndex({
        pickCodes: deadIndexPickCodes,
        fids: deadIndexFids,
      });
    }
  }

  const affectedSubIds = [...affectedSubIdSet];
  const detailParts: string[] = [];
  if (tier1ForeignCount > 0) detailParts.push(`Tier 1 假集号 ${tier1ForeignCount} 个`);
  if (tier2OverflowCount > 0) detailParts.push(`Tier 2 可清溢出 ${tier2OverflowCount} 个`);
  if (tier3ProtectedCount > 0) detailParts.push(`Tier 3 保护跳过 ${tier3ProtectedCount} 个`);
  if (circuitBrokenShows > 0) detailParts.push(`触发单剧熔断 ${circuitBrokenShows} 部`);

  const msg = dry
    ? `假集号 STRM 演练扫描完成（0 删除）：检查 ${scannedShows} 部剧 / ${scannedFiles} 个 STRM，拟清理 ${plannedDeleteCount} 个${detailParts.length > 0 ? `（${detailParts.join('，')}）` : ''}`
    : deletedStrmCount > 0
      ? `假集号 STRM 自动清理完成：检查 ${scannedShows} 部剧 / ${scannedFiles} 个 STRM，删除 ${deletedStrmCount} 个 STRM + ${deletedSidecarCount} 个伴生文件（摘除 manifest ${removedManifestCount} 条${deletedCloudIndexCount > 0 ? `，清理云端脏索引 ${deletedCloudIndexCount} 条` : ''}）${detailParts.length > 0 ? `；明细：${detailParts.join('，')}` : ''}`
      : `假集号 STRM 巡检完成：检查 ${scannedShows} 部剧 / ${scannedFiles} 个 STRM，无需自动删除${detailParts.length > 0 ? `（${detailParts.join('，')}）` : ''}`;

  return {
    ok: true,
    dry,
    scannedShows,
    scannedFiles,
    tier1ForeignCount,
    tier2OverflowCount,
    tier3ProtectedCount,
    plannedDeleteCount,
    deletedStrmCount,
    deletedSidecarCount,
    removedManifestCount,
    deletedCloudIndexCount,
    circuitBrokenShows,
    affectedSubIds,
    shows,
    findings,
    protectedFindings,
    deletedRelPaths,
    deletedPickCodes,
    deletedFids,
    msg,
  };
}

// ============================================================================
// Round 5 Phase 4: Dead-Link (502) STRM Verification, Pruning & Batch Fuse
// ============================================================================

export const DEAD_STRM_PROBE_MAX_BATCH = 30;
export const DEAD_STRM_PROBE_MIN_INTERVAL_MS = 800;
export const DEAD_STRM_BATCH_FUSE_MIN = 20;
export const DEAD_STRM_BATCH_FUSE_RATIO = 0.15;

export type DeadStrmAbortReason = 'auth_expired' | 'rate_limited' | 'batch_circuit_breaker';

export interface DeadStrmProbeFinding {
  relPath: string;
  fileName: string;
  pickCode: string;
  fid?: string;
  errorKind: P115ResolveErrorKind;
  confirmedBy: 'proapi_probe' | 'preconfirmed' | 'parent_dir_listing' | 'orphan_double_probe' | 'cloud_full';
  action: 'delete' | 'deleted' | 'circuit_broken';
  reason: string;
}

export interface PruneConfirmedDeadStrmsResult {
  deletedStrmCount: number;
  deletedSidecarCount: number;
  removedManifestCount: number;
  deletedCloudIndexCount: number;
  deletedItems: PrunedDeadStrmItem[];
  deletedRelPaths: string[];
  deletedPickCodes: string[];
  deletedFids: string[];
}

export interface VerifyDeadStrmsResult {
  ok: boolean;
  dry: boolean;
  totalStrms: number;
  scannedCandidates: number;
  probedCount: number;
  aliveCount: number;
  transientSkippedCount: number;
  notTranscodedCount: number;
  confirmedDeadCount: number;
  deletedStrmCount: number;
  deletedSidecarCount: number;
  removedManifestCount: number;
  deletedCloudIndexCount: number;
  circuitBroken: boolean;
  abortedReason?: DeadStrmAbortReason;
  fuseThreshold: number;
  findings: DeadStrmProbeFinding[];
  deletedItems: PrunedDeadStrmItem[];
  deletedRelPaths: string[];
  deletedPickCodes: string[];
  deletedFids: string[];
  msg: string;
}

/**
 * Atomically removes confirmed dead-link `.strm` files, companion sidecars (`.nfo`/`-thumb.*`/subtitles),
 * `.cloudsub_strm_manifest.json` entries, direct-link caches, empty directories, and `cloud115_files` DB rows.
 * Idempotent: re-running with already-deleted files is a safe 0-delete no-op.
 */
export function pruneConfirmedDeadStrmFiles(params: {
  strmRoot: string;
  items: PrunedDeadStrmItem[];
  onDeleteCloudIndex?: (info: { pickCodes: string[]; fids: string[] }) => number;
  onWarn?: (msg: string) => void;
}): PruneConfirmedDeadStrmsResult {
  const rootResolved = getStrmRootResolved(params.strmRoot);
  if (!fs.existsSync(rootResolved) || params.items.length === 0) {
    return {
      deletedStrmCount: 0,
      deletedSidecarCount: 0,
      removedManifestCount: 0,
      deletedCloudIndexCount: 0,
      deletedItems: [],
      deletedRelPaths: [],
      deletedPickCodes: [],
      deletedFids: [],
    };
  }

  const manifest = loadStrmManifest(rootResolved);
  const manifestLowerMap = new Map<string, string>();
  const manifestByPickCode = new Map<string, string[]>();
  for (const [k, v] of Object.entries(manifest)) {
    manifestLowerMap.set(k.toLowerCase(), k);
    const pc = String(v?.pickCode || '').trim();
    if (pc) {
      const list = manifestByPickCode.get(pc) || [];
      list.push(k);
      manifestByPickCode.set(pc, list);
    }
  }

  let deletedStrmCount = 0;
  let deletedSidecarCount = 0;
  let removedManifestCount = 0;
  let manifestDirty = false;
  const deletedItems: PrunedDeadStrmItem[] = [];
  const deletedRelPaths: string[] = [];
  const deletedPickCodes: string[] = [];
  const deletedFids: string[] = [];
  const seenRelSet = new Set<string>();

  for (const rawItem of params.items) {
    const cleanRel = String(rawItem.relPath || '').replace(/\\/g, '/').replace(/^\/+/, '');
    if (!cleanRel || seenRelSet.has(cleanRel.toLowerCase())) continue;
    seenRelSet.add(cleanRel.toLowerCase());

    const fullAbs = path.resolve(rootResolved, cleanRel);
    if (!fullAbs.startsWith(rootResolved + path.sep)) continue;

    const manifestKey = manifest[cleanRel] ? cleanRel : manifestLowerMap.get(cleanRel.toLowerCase());
    const manEntry = manifestKey ? manifest[manifestKey] : undefined;

    let pc = String(rawItem.pickCode || manEntry?.pickCode || '').trim();
    const fid = String(rawItem.fid || manEntry?.fid || '').trim();
    const fileExists = fs.existsSync(fullAbs) && fs.statSync(fullAbs).isFile();

    if (!pc && fileExists) {
      try {
        pc = extractPickCodeFromStrmContent(fs.readFileSync(fullAbs, 'utf8')) || '';
      } catch {
        // non-fatal read error
      }
    }

    let removedThis = false;
    if (fileExists) {
      try {
        fs.unlinkSync(fullAbs);
        deletedStrmCount += 1;
        removedThis = true;
        deletedSidecarCount += removeCompanionSidecarsForStrm(rootResolved, fullAbs);
      } catch (err) {
        const msg = `删除死链 STRM 失败 (${cleanRel}): ${(err as Error).message}`;
        console.warn(`[CloudSub:strm] ${msg}`);
        params.onWarn?.(msg);
        continue;
      }
    }

    if (manifestKey && manifest[manifestKey]) {
      delete manifest[manifestKey];
      manifestDirty = true;
      removedManifestCount += 1;
    } else if (pc) {
      const pcKeys = manifestByPickCode.get(pc) || [];
      for (const mk of pcKeys) {
        if (manifest[mk] && mk.toLowerCase() === cleanRel.toLowerCase()) {
          delete manifest[mk];
          manifestDirty = true;
          removedManifestCount += 1;
        }
      }
    }

    if (removedThis || manifestKey || pc || fid) {
      if (removedThis) {
        deletedItems.push({
          relPath: cleanRel,
          fileName: rawItem.fileName || path.posix.basename(cleanRel),
          pickCode: pc || undefined,
          fid: fid || undefined,
        });
        deletedRelPaths.push(cleanRel);
      }
      if (pc) deletedPickCodes.push(pc);
      if (fid) deletedFids.push(fid);
    }
  }

  if (manifestDirty) {
    saveStrmManifest(rootResolved, manifest);
  }
  if (deletedPickCodes.length > 0) {
    clear115DirectLinkCachesForPickCodes(deletedPickCodes);
  }
  if (deletedStrmCount > 0) {
    pruneEmptyLocalDirs(rootResolved, rootResolved);
  }

  let deletedCloudIndexCount = 0;
  if ((deletedPickCodes.length > 0 || deletedFids.length > 0) && params.onDeleteCloudIndex) {
    deletedCloudIndexCount = params.onDeleteCloudIndex({
      pickCodes: deletedPickCodes,
      fids: deletedFids,
    });
  }

  return {
    deletedStrmCount,
    deletedSidecarCount,
    removedManifestCount,
    deletedCloudIndexCount,
    deletedItems,
    deletedRelPaths,
    deletedPickCodes,
    deletedFids,
  };
}

/**
 * Targeted dead-link (502) STRM verifier & pruner for `POST /api/strm/hygiene` (`checkDeadLinks: true`).
 * Safety guarantees:
 * - Default `dry: true` (0 deletions)
 * - Strictly caps targeted ProAPI probes to <= 30 per batch with >= 800ms interval
 * - Immediate global abort (0 deletions) on `auth_expired` (ERROR) or `rate_limited` (WARN + backoff)
 * - Batch circuit breaker: non-`cloud_full` confirmed deletions > max(20, total * 15%) -> 0 deletions + alert
 */
export async function verifyAndPruneDeadStrmsReal(params: {
  cookie: string;
  strmRoot: string;
  dry?: boolean;
  skipTopDirs?: string[];
  onlyTmdbIds?: number[];
  indexedPickCodes?: ReadonlySet<string>;
  confirmedDeadPickCodes?: ReadonlySet<string>;
  confirmedDeadRelPaths?: ReadonlySet<string>;
  cloudFullConfirmed?: boolean;
  maxProbes?: number;
  probeIntervalMs?: number;
  sleepFn?: (ms: number) => Promise<void>;
  onDeleteCloudIndex?: (info: { pickCodes: string[]; fids: string[] }) => number;
  onWarn?: (msg: string) => void;
  onError?: (msg: string) => void;
}): Promise<VerifyDeadStrmsResult> {
  const dry = params.dry !== false;
  const rootResolved = getStrmRootResolved(params.strmRoot);
  const skipTopDirs =
    params.skipTopDirs && params.skipTopDirs.length > 0 ? params.skipTopDirs : ['_temp'];

  if (!fs.existsSync(rootResolved)) {
    return {
      ok: true,
      dry,
      totalStrms: 0,
      scannedCandidates: 0,
      probedCount: 0,
      aliveCount: 0,
      transientSkippedCount: 0,
      notTranscodedCount: 0,
      confirmedDeadCount: 0,
      deletedStrmCount: 0,
      deletedSidecarCount: 0,
      removedManifestCount: 0,
      deletedCloudIndexCount: 0,
      circuitBroken: false,
      fuseThreshold: DEAD_STRM_BATCH_FUSE_MIN,
      findings: [],
      deletedItems: [],
      deletedRelPaths: [],
      deletedPickCodes: [],
      deletedFids: [],
      msg: `本地 STRM 目录不存在，跳过死链检测：${rootResolved}`,
    };
  }

  const allLocalRels = listLocalStrmRelPaths(rootResolved, skipTopDirs);
  const totalStrms = allLocalRels.length;
  const fuseThreshold = Math.max(DEAD_STRM_BATCH_FUSE_MIN, Math.floor(totalStrms * DEAD_STRM_BATCH_FUSE_RATIO));
  const fuseLimitExact = Math.max(DEAD_STRM_BATCH_FUSE_MIN, totalStrms * DEAD_STRM_BATCH_FUSE_RATIO);

  if (totalStrms === 0) {
    return {
      ok: true,
      dry,
      totalStrms: 0,
      scannedCandidates: 0,
      probedCount: 0,
      aliveCount: 0,
      transientSkippedCount: 0,
      notTranscodedCount: 0,
      confirmedDeadCount: 0,
      deletedStrmCount: 0,
      deletedSidecarCount: 0,
      removedManifestCount: 0,
      deletedCloudIndexCount: 0,
      circuitBroken: false,
      fuseThreshold,
      findings: [],
      deletedItems: [],
      deletedRelPaths: [],
      deletedPickCodes: [],
      deletedFids: [],
      msg: '本地暂无 STRM 文件，无需死链检测',
    };
  }

  const manifest = loadStrmManifest(rootResolved);
  const manifestLowerMap = new Map<string, StrmManifestEntry>();
  for (const [k, v] of Object.entries(manifest)) {
    manifestLowerMap.set(k.toLowerCase(), v);
  }

  const onlyTmdbSet =
    params.onlyTmdbIds && params.onlyTmdbIds.length > 0 ? new Set(params.onlyTmdbIds) : null;

  interface CandidateStrm {
    relPath: string;
    fileName: string;
    pickCode: string;
    fid?: string;
    syncedAt: number;
    inDbIndex: boolean;
    preConfirmed: boolean;
  }

  const candidates: CandidateStrm[] = [];
  for (const relPath of allLocalRels) {
    const parts = relPath.split('/').filter(Boolean);
    if (onlyTmdbSet) {
      let matchedTmdb = 0;
      for (let i = parts.length - 2; i >= 0; i--) {
        const id = extractTmdbIdFromSegment(parts[i]);
        if (id > 0) {
          matchedTmdb = id;
          break;
        }
      }
      if (!matchedTmdb || !onlyTmdbSet.has(matchedTmdb)) continue;
    }

    const man = manifest[relPath] || manifestLowerMap.get(relPath.toLowerCase());
    let pc = String(man?.pickCode || '').trim();
    if (!pc) {
      const fullAbs = path.resolve(rootResolved, relPath);
      if (fullAbs.startsWith(rootResolved + path.sep)) {
        try {
          pc = extractPickCodeFromStrmContent(fs.readFileSync(fullAbs, 'utf8')) || '';
        } catch {
          // non-fatal
        }
      }
    }
    if (!pc) continue;

    const preConfirmed = Boolean(
      params.confirmedDeadPickCodes?.has(pc) || params.confirmedDeadRelPaths?.has(relPath)
    );
    candidates.push({
      relPath,
      fileName: parts[parts.length - 1] || path.posix.basename(relPath),
      pickCode: pc,
      fid: man?.fid || undefined,
      syncedAt: Number(man?.syncedAt || 0),
      inDbIndex: params.indexedPickCodes ? params.indexedPickCodes.has(pc) : false,
      preConfirmed,
    });
  }

  const preConfirmedList = candidates.filter((c) => c.preConfirmed);
  const toProbePool = candidates.filter((c) => !c.preConfirmed);
  // Prioritize orphan STRMs (not present in cloud115_files index), then oldest syncedAt
  toProbePool.sort((a, b) => {
    if (a.inDbIndex !== b.inDbIndex) return a.inDbIndex ? 1 : -1;
    if (a.syncedAt !== b.syncedAt) return a.syncedAt - b.syncedAt;
    return a.relPath.localeCompare(b.relPath);
  });

  const effectiveMaxProbes = Math.max(
    1,
    Math.min(DEAD_STRM_PROBE_MAX_BATCH, Math.floor(params.maxProbes ?? DEAD_STRM_PROBE_MAX_BATCH))
  );
  const effectiveIntervalMs = Math.max(
    DEAD_STRM_PROBE_MIN_INTERVAL_MS,
    Math.floor(params.probeIntervalMs ?? DEAD_STRM_PROBE_MIN_INTERVAL_MS)
  );
  const probeBatch = toProbePool.slice(0, effectiveMaxProbes);
  const sleepFn =
    params.sleepFn || ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));

  const findings: DeadStrmProbeFinding[] = [];
  for (const c of preConfirmedList) {
    findings.push({
      relPath: c.relPath,
      fileName: c.fileName,
      pickCode: c.pickCode,
      fid: c.fid,
      errorKind: 'not_found',
      confirmedBy: params.cloudFullConfirmed ? 'cloud_full' : 'preconfirmed',
      action: 'delete',
      reason: params.cloudFullConfirmed ? '云端全量目录对账确认不存在' : '已实证确认 115 文件不存在',
    });
  }

  let probedCount = 0;
  let aliveCount = 0;
  let transientSkippedCount = 0;
  let notTranscodedCount = 0;
  let abortedReason: DeadStrmAbortReason | undefined;
  let abortMessage = '';

  if (probeBatch.length > 0) {
    if (!String(params.cookie || '').trim()) {
      abortedReason = 'auth_expired';
      abortMessage = '未配置 115 Cookie，死链检测触发全局认证熔断（0 删除）';
      params.onError?.(abortMessage);
    } else if (get115RateLimitState().backoffRemainingSec > 0) {
      const rem = get115RateLimitState().backoffRemainingSec;
      abortedReason = 'rate_limited';
      abortMessage = `115 处于风控退避冷却中（剩余 ${rem}s），中止本批死链探针（0 删除）`;
      params.onWarn?.(abortMessage);
    } else {
      for (let i = 0; i < probeBatch.length; i++) {
        if (i > 0) {
          await sleepFn(effectiveIntervalMs);
        }
        const cand = probeBatch[i];
        const res = await runWith115Priority('normal', () =>
          resolve115ProDirectUrlReal({
            cookie: params.cookie,
            pickCode: cand.pickCode,
            forceRefresh: true,
          })
        );
        probedCount += 1;

        if (res.ok) {
          aliveCount += 1;
          continue;
        }

        const kind: P115ResolveErrorKind = res.errorKind || 'transient';
        if (kind === 'auth_expired') {
          abortedReason = 'auth_expired';
          abortMessage = `死链检测遭遇 115 认证失效（${res.error || 'auth_expired'}），触发全局熔断中止（0 删除）`;
          emit115Alert('cookie_expired', abortMessage);
          params.onError?.(abortMessage);
          break;
        }
        if (kind === 'rate_limited') {
          abortedReason = 'rate_limited';
          abortMessage = `死链检测遭遇 115 风控/限流（${res.error || 'rate_limited'}），立即中止本批并触发退避（0 删除）`;
          notify115ExternalRateLimit(res.error || 'ProAPI 405/429');
          params.onWarn?.(abortMessage);
          break;
        }
        if (kind === 'not_transcoded') {
          notTranscodedCount += 1;
          continue;
        }
        if (kind === 'not_found') {
          findings.push({
            relPath: cand.relPath,
            fileName: cand.fileName,
            pickCode: cand.pickCode,
            fid: cand.fid,
            errorKind: 'not_found',
            confirmedBy: 'proapi_probe',
            action: 'delete',
            reason: res.error || '115 ProAPI 确认目标文件不存在',
          });
          continue;
        }
        transientSkippedCount += 1;
      }
    }
  }

  // Safety redline: auth_expired or rate_limited ALWAYS aborts with 0 deletions!
  if (abortedReason === 'auth_expired' || abortedReason === 'rate_limited') {
    for (const f of findings) {
      f.action = 'circuit_broken';
    }
    return {
      ok: false,
      dry,
      totalStrms,
      scannedCandidates: candidates.length,
      probedCount,
      aliveCount,
      transientSkippedCount,
      notTranscodedCount,
      confirmedDeadCount: findings.length,
      deletedStrmCount: 0,
      deletedSidecarCount: 0,
      removedManifestCount: 0,
      deletedCloudIndexCount: 0,
      circuitBroken: true,
      abortedReason,
      fuseThreshold,
      findings,
      deletedItems: [],
      deletedRelPaths: [],
      deletedPickCodes: [],
      deletedFids: [],
      msg: abortMessage,
    };
  }

  // Batch circuit breaker: non-cloud_full confirmed deletions > max(20, total * 15%) -> 0 deletions + alert
  const confirmedDeadCount = findings.length;
  if (!params.cloudFullConfirmed && confirmedDeadCount > fuseLimitExact) {
    abortedReason = 'batch_circuit_breaker';
    abortMessage = `死链清理触发批量熔断（0 删除）：拟删 ${confirmedDeadCount}/${totalStrms} 个 STRM，超过非全量目录实证上限 max(20, total*15%)=${Math.floor(fuseLimitExact)}，请先核查 115 状态或执行云端目录全量对账`;
    params.onWarn?.(abortMessage);
    for (const f of findings) {
      f.action = 'circuit_broken';
    }
    return {
      ok: true,
      dry,
      totalStrms,
      scannedCandidates: candidates.length,
      probedCount,
      aliveCount,
      transientSkippedCount,
      notTranscodedCount,
      confirmedDeadCount,
      deletedStrmCount: 0,
      deletedSidecarCount: 0,
      removedManifestCount: 0,
      deletedCloudIndexCount: 0,
      circuitBroken: true,
      abortedReason,
      fuseThreshold,
      findings,
      deletedItems: [],
      deletedRelPaths: [],
      deletedPickCodes: [],
      deletedFids: [],
      msg: abortMessage,
    };
  }

  let deletedStrmCount = 0;
  let deletedSidecarCount = 0;
  let removedManifestCount = 0;
  let deletedCloudIndexCount = 0;
  let deletedItems: PrunedDeadStrmItem[] = [];
  let deletedRelPaths: string[] = [];
  let deletedPickCodes: string[] = [];
  let deletedFids: string[] = [];

  if (!dry && confirmedDeadCount > 0) {
    const pruned = pruneConfirmedDeadStrmFiles({
      strmRoot: rootResolved,
      items: findings.map((f) => ({
        relPath: f.relPath,
        fileName: f.fileName,
        pickCode: f.pickCode,
        fid: f.fid,
      })),
      onDeleteCloudIndex: params.onDeleteCloudIndex,
      onWarn: params.onWarn,
    });
    deletedStrmCount = pruned.deletedStrmCount;
    deletedSidecarCount = pruned.deletedSidecarCount;
    removedManifestCount = pruned.removedManifestCount;
    deletedCloudIndexCount = pruned.deletedCloudIndexCount;
    deletedItems = pruned.deletedItems;
    deletedRelPaths = pruned.deletedRelPaths;
    deletedPickCodes = pruned.deletedPickCodes;
    deletedFids = pruned.deletedFids;
    const deletedRelSet = new Set(deletedRelPaths.map((r) => r.toLowerCase()));
    for (const f of findings) {
      if (deletedRelSet.has(f.relPath.toLowerCase())) {
        f.action = 'deleted';
      }
    }
  }

  const msg = dry
    ? `502 死链 STRM 演练检测完成（0 删除）：探针 ${probedCount} 个（存活 ${aliveCount}，暂态跳过 ${transientSkippedCount}），确认死链 ${confirmedDeadCount} 个`
    : deletedStrmCount > 0
      ? `502 死链 STRM 清理完成：探针 ${probedCount} 个，删除死链 ${deletedStrmCount} 个 + 伴生文件 ${deletedSidecarCount} 个（摘除 manifest ${removedManifestCount} 条，清 cloud115_files ${deletedCloudIndexCount} 条）`
      : `502 死链 STRM 巡检完成：探针 ${probedCount} 个（存活 ${aliveCount}），无需删除`;

  return {
    ok: true,
    dry,
    totalStrms,
    scannedCandidates: candidates.length,
    probedCount,
    aliveCount,
    transientSkippedCount,
    notTranscodedCount,
    confirmedDeadCount,
    deletedStrmCount,
    deletedSidecarCount,
    removedManifestCount,
    deletedCloudIndexCount,
    circuitBroken: false,
    fuseThreshold,
    findings,
    deletedItems,
    deletedRelPaths,
    deletedPickCodes,
    deletedFids,
    msg,
  };
}





