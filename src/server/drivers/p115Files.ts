import crypto from 'node:crypto';
import type { CloudDirItem, MediaType, TmdbSeasonInfo } from '../../types/cloudsub.ts';
import { parseSeasonAndEpisode } from '../matcher.ts';
import { sleep, UA_115 } from './common.ts';
import { isAdJunkFile, isAdJunkVideoFile, SUBTITLE_EXT_RE, VIDEO_EXT_RE } from './fsUtils.ts';
import { extractEpisodeKeyFromFile } from './p115Dedup.ts';
import { emit115Alert, P115_COOKIE_EXPIRED_RE, p115FetchJsonGuarded } from './p115Queue.ts';
import { extractMagnetInfoHash } from './share.ts';

export interface P115FileEntry {
  fid: string;
  cid: string;
  pickCode: string;
  name: string;
  isDir: boolean;
  size: number;
  sha1?: string;
  updatedAt?: number;
}

// In-process serialized lock & short-lived CID/folder-listing caches to prevent concurrent mkdir races & redundant 115 list calls
const dirCidCache = new Map<string, { cid: string; expAt: number }>();
const folderFilesCache = new Map<string, { items: P115FileEntry[]; expAt: number }>();
const FOLDER_FILES_CACHE_TTL_MS = 10 * 60 * 1000;
const FOLDER_FILES_CACHE_MAX = 200;
const dirLockChains = new Map<string, Promise<unknown>>();

function cookieHashKey(cookie: string): string {
  return crypto.createHash('sha1').update(cookie.trim()).digest('hex').slice(0, 12);
}

async function with115DirLock<T>(lockKey: string, fn: () => Promise<T>): Promise<T> {
  const prev = dirLockChains.get(lockKey) || Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const next = prev.then(() => gate);
  dirLockChains.set(lockKey, next);
  await prev;
  try {
    return await fn();
  } finally {
    release();
    if (dirLockChains.get(lockKey) === next) {
      dirLockChains.delete(lockKey);
    }
  }
}

export interface Cloud115IndexBackend {
  ensureCloud115AccountUid(uid: string): void;
  getCloud115FolderSnapshot(cid: string): {
    syncedAt: number;
    items: Array<{
      fid: string;
      cid: string;
      pickCode: string;
      name: string;
      size: number;
      sha1?: string;
      updatedAt?: number;
    }>;
  } | null;
  replaceCloud115FolderSnapshot(
    cid: string,
    items: Array<{
      fid: string;
      cid: string;
      pickCode: string;
      name: string;
      size: number;
      sha1?: string;
      updatedAt?: number;
    }>,
    relPath?: string
  ): void;
  upsertCloud115Files(
    cid: string,
    items: Array<{
      fid: string;
      cid: string;
      pickCode: string;
      name: string;
      size: number;
      sha1?: string;
      updatedAt?: number;
    }>,
    relPath?: string
  ): void;
  deleteCloud115FilesByFids(fids: string[]): void;
  renameCloud115Files(entries: Array<{ fid: string; newName: string }>): void;
  moveCloud115Files(fids: string[], targetCid: string): void;
  invalidateCloud115Folder(cid: string): void;
  clearCloud115Index(): void;
}

let cloud115IndexBackend: Cloud115IndexBackend | null = null;

export function registerCloud115IndexBackend(backend: Cloud115IndexBackend | null): void {
  cloud115IndexBackend = backend;
}

function extract115UidFromCookie(cookie: string): string {
  const m = String(cookie || '').match(/(?:^|;\s*)UID=([^_;\s]+)/i);
  return m ? m[1].trim() : '';
}

export function clear115DirCache(): void {
  dirCidCache.clear();
  folderFilesCache.clear();
}

export function saveCloud115FolderSnapshot(
  cookie: string,
  cid: string,
  items: P115FileEntry[],
  relPath?: string
): void {
  const cleanCid = String(cid || '').trim();
  if (!cleanCid) return;
  const cacheKey = `${cookieHashKey(cookie)}:${cleanCid}`;
  const now = Date.now();
  if (folderFilesCache.size >= FOLDER_FILES_CACHE_MAX) {
    const oldestKey = folderFilesCache.keys().next().value;
    if (oldestKey) folderFilesCache.delete(oldestKey);
  }
  folderFilesCache.set(cacheKey, { items: [...items], expAt: now + FOLDER_FILES_CACHE_TTL_MS });

  if (cloud115IndexBackend) {
    const uid = extract115UidFromCookie(cookie);
    if (uid) cloud115IndexBackend.ensureCloud115AccountUid(uid);
    const filesOnly = items
      .filter((it) => !it.isDir && it.fid)
      .map((it) => ({
        fid: it.fid,
        cid: cleanCid,
        pickCode: it.pickCode || '',
        name: it.name,
        size: it.size || 0,
        sha1: it.sha1,
        updatedAt: it.updatedAt,
      }));
    cloud115IndexBackend.replaceCloud115FolderSnapshot(cleanCid, filesOnly, relPath);
  }
}

export async function list115FolderFilesCachedReal(
  cookie: string,
  cid: string,
  maxItems = 3000
): Promise<{ ok: boolean; items: P115FileEntry[]; fromCache?: boolean; rateLimited?: boolean; error?: string }> {
  const cleanCid = String(cid || '0').trim() || '0';
  const cacheKey = `${cookieHashKey(cookie)}:${cleanCid}`;
  const now = Date.now();

  // Tier 1: In-memory cache (0 DB, 0 115 API)
  const cached = folderFilesCache.get(cacheKey);
  if (cached && cached.expAt > now) {
    return { ok: true, items: cached.items, fromCache: true };
  }

  // Tier 2: Persistent SQLite 115 SHA-1/file index (survives restarts, 0 115 API)
  if (cloud115IndexBackend) {
    const uid = extract115UidFromCookie(cookie);
    if (uid) cloud115IndexBackend.ensureCloud115AccountUid(uid);
    const snap = cloud115IndexBackend.getCloud115FolderSnapshot(cleanCid);
    if (snap) {
      const dbItems: P115FileEntry[] = snap.items.map((r) => ({
        fid: r.fid,
        cid: r.cid || cleanCid,
        pickCode: r.pickCode,
        name: r.name,
        isDir: false,
        size: r.size,
        sha1: r.sha1,
        updatedAt: r.updatedAt,
      }));
      if (folderFilesCache.size >= FOLDER_FILES_CACHE_MAX) {
        const oldestKey = folderFilesCache.keys().next().value;
        if (oldestKey) folderFilesCache.delete(oldestKey);
      }
      folderFilesCache.set(cacheKey, { items: dbItems, expAt: now + FOLDER_FILES_CACHE_TTL_MS });
      return { ok: true, items: dbItems, fromCache: true };
    }
  }

  // Tier 3: First-ever cold miss for this folder -> fetch from 115 once and persist into SQLite
  const listed = await list115AllFilesReal(cookie, cleanCid, maxItems);
  if (listed.ok) {
    saveCloud115FolderSnapshot(cookie, cleanCid, listed.items);
  }
  return listed;
}

export function mutate115FolderCache(
  cookie: string,
  cid: string,
  delta: { added?: P115FileEntry[]; removedFids?: string[]; relPath?: string }
): void {
  const cleanCid = String(cid || '').trim();
  const cacheKey = `${cookieHashKey(cookie)}:${cleanCid}`;
  const cached = folderFilesCache.get(cacheKey);
  if (cached) {
    let next = cached.items;
    if (delta.removedFids && delta.removedFids.length > 0) {
      const rm = new Set(delta.removedFids.filter(Boolean));
      next = next.filter((it) => !rm.has(it.fid));
    }
    if (delta.added && delta.added.length > 0) {
      next = [...next, ...delta.added];
    }
    cached.items = next;
    cached.expAt = Date.now() + FOLDER_FILES_CACHE_TTL_MS;
  }

  if (cloud115IndexBackend) {
    const uid = extract115UidFromCookie(cookie);
    if (uid) cloud115IndexBackend.ensureCloud115AccountUid(uid);
    if (delta.removedFids && delta.removedFids.length > 0) {
      cloud115IndexBackend.deleteCloud115FilesByFids(delta.removedFids);
    }
    if (delta.added && delta.added.length > 0 && cleanCid) {
      const filesOnly = delta.added
        .filter((it) => !it.isDir)
        .map((it) => ({
          fid: it.fid,
          cid: cleanCid,
          pickCode: it.pickCode || '',
          name: it.name,
          size: it.size || 0,
          sha1: it.sha1,
          updatedAt: it.updatedAt,
        }));
      if (filesOnly.length > 0) {
        cloud115IndexBackend.upsertCloud115Files(cleanCid, filesOnly, delta.relPath);
      }
    }
  }
}

export async function list115FilesReal(
  cookie: string,
  cid: string,
  limit = 200,
  offset = 0
): Promise<{ ok: boolean; items: P115FileEntry[]; total?: number; rateLimited?: boolean; error?: string }> {
  if (!cookie.trim()) return { ok: false, items: [], error: '未配置 115 Cookie' };
  const qs = new URLSearchParams({
    aid: '1',
    cid: String(cid || '0'),
    o: 'user_ptime',
    asc: '0',
    show_dir: '1',
    fc_mix: '0',
    limit: String(limit),
    offset: String(offset),
    natsort: '1',
  });
  const req = await p115FetchJsonGuarded<{
    state?: boolean;
    errno?: number;
    errNo?: number;
    cid?: string | number;
    count?: number;
    error?: string;
    data?: Array<{
      fid?: string;
      cid?: string;
      pc?: string;
      n?: string;
      s?: number;
      sha?: string;
      te?: string | number;
      tp?: string | number;
      t?: string | number;
    }>;
  }>(`https://webapi.115.com/files?${qs.toString()}`, {
    headers: { Cookie: cookie, 'User-Agent': UA_115, Referer: 'https://115.com/' },
    signal: AbortSignal.timeout(20000),
  });

  if (!req.ok) {
    return { ok: false, items: [], rateLimited: req.rateLimited, error: req.error };
  }
  const json = req.json;
  if (!json || !json.state) {
    const errText = String(json?.error || '');
    const errno = Number(json?.errno ?? json?.errNo ?? 0);
    if (errno === 99 || P115_COOKIE_EXPIRED_RE.test(errText)) {
      emit115Alert('cookie_expired', `115 Cookie 可能已过期或失效（${errText || `errno=${errno}`}），请重新扫码登录`);
    }
    return { ok: false, items: [], error: errText || '115 列目录失败（请检查 Cookie 是否有效）' };
  }

  // Anti-root-fallback guard: if cid doesn't exist, 115 silently returns cid=0
  const respCid = json.cid !== undefined && json.cid !== null ? String(json.cid) : '';
  if (cid !== '0' && cid !== '' && respCid !== '' && respCid !== String(cid)) {
    cloud115IndexBackend?.invalidateCloud115Folder(cid);
    return { ok: false, items: [], error: `115 目录 cid=${cid} 不存在或已失效` };
  }

  const parseTs = (raw: string | number | undefined): number | undefined => {
    if (raw === undefined || raw === null || raw === '') return undefined;
    const num = Number(raw);
    if (Number.isFinite(num) && num > 1_000_000_000) return Math.floor(num);
    const parsed = Date.parse(String(raw));
    if (Number.isFinite(parsed) && parsed > 0) return Math.floor(parsed / 1000);
    return undefined;
  };

  const items: P115FileEntry[] = (json.data || []).map((f) => {
    const isDir = !f.fid;
    const rawSha = typeof f.sha === 'string' ? f.sha.trim().toUpperCase() : '';
    return {
      fid: String(f.fid || f.cid || ''),
      cid: String(f.cid || ''),
      pickCode: String(f.pc || ''),
      name: String(f.n || ''),
      isDir,
      size: Number(f.s || 0),
      sha1: rawSha || undefined,
      updatedAt: parseTs(f.te) ?? parseTs(f.tp) ?? parseTs(f.t),
    };
  });
  return { ok: true, items, total: Number(json.count || items.length) };
}

export async function list115AllFilesReal(
  cookie: string,
  cid: string,
  maxItems = 1000
): Promise<{ ok: boolean; items: P115FileEntry[]; rateLimited?: boolean; error?: string }> {
  const all: P115FileEntry[] = [];
  const pageSize = 200;
  let offset = 0;
  while (all.length < maxItems) {
    const page = await list115FilesReal(cookie, cid, pageSize, offset);
    if (!page.ok) {
      if (page.rateLimited) {
        return { ok: false, items: all, rateLimited: true, error: page.error };
      }
      if (all.length > 0) return { ok: true, items: all };
      return { ok: false, items: [], error: page.error };
    }
    all.push(...page.items);
    const total = page.total ?? all.length;
    if (page.items.length < pageSize || all.length >= total) break;
    offset += pageSize;
  }
  return { ok: true, items: all };
}

export async function list115DirsReal(
  cookie: string,
  cid: string
): Promise<{ ok: boolean; dirs: CloudDirItem[]; error?: string }> {
  const listed = await list115AllFilesReal(cookie, cid, 600);
  if (!listed.ok) return { ok: false, dirs: [], error: listed.error };
  const dirs: CloudDirItem[] = listed.items
    .filter((x) => x.isDir)
    .map((x) => ({ cid: x.fid, name: x.name, count: 0 }));
  return { ok: true, dirs };
}

const DUP_SUFFIX_RE = /\s*[（(](\d+)[)）]$/;

export function stripDuplicateSuffix(name: string): { base: string; isDup: boolean } {
  const trimmed = name.trim();
  const m = trimmed.match(DUP_SUFFIX_RE);
  if (!m) return { base: trimmed, isDup: false };
  const idx = Number(m[1]);
  // Do not treat 4-digit years like "(2024)" as duplicate suffixes; only small counters (1..20)
  if (idx < 1 || idx > 20) return { base: trimmed, isDup: false };
  const base = trimmed.slice(0, m.index).trim();
  return base ? { base, isDup: true } : { base: trimmed, isDup: false };
}

export function findMatching115Dir(items: P115FileEntry[], targetName: string): P115FileEntry | undefined {
  const dirs = items.filter((x) => x.isDir);
  const normTarget = targetName.trim().toLowerCase();

  // 1. Exact case-insensitive match
  const exact = dirs.find((x) => x.name.trim().toLowerCase() === normTarget);
  if (exact) return exact;

  // 2. Canonical Season folder equivalence (e.g. "Season 01" == "Season 1")
  const seasonTarget = normTarget.match(/^season\s*0?(\d+)$/i);
  if (seasonTarget) {
    const num = Number(seasonTarget[1]);
    const matchSeason = dirs.find((x) => {
      const m = x.name.trim().match(/^season\s*0?(\d+)$/i);
      return m && Number(m[1]) === num;
    });
    if (matchSeason) return matchSeason;
  }

  // 3. Same {tmdb-XXXXX} folder match (preferring canonical folder without "(1)" suffix)
  const tmdbTarget = normTarget.match(/\{tmdb-(\d+)\}/i);
  if (tmdbTarget) {
    const tmdbTag = `{tmdb-${tmdbTarget[1]}}`;
    const sameTmdb = dirs.filter((x) => x.name.toLowerCase().includes(tmdbTag));
    if (sameTmdb.length > 0) {
      return sameTmdb.find((x) => !stripDuplicateSuffix(x.name).isDup) || sameTmdb[0];
    }
  }

  return undefined;
}

export async function mkdir115Real(
  cookie: string,
  parentCid: string,
  folderName: string
): Promise<{ ok: boolean; cid?: string; error?: string }> {
  const name = folderName.trim().replace(/[/\\:*?"<>|]/g, '_');
  if (!cookie.trim() || !name) return { ok: false, error: '参数不足' };

  const cHash = cookieHashKey(cookie);
  const lockKey = `${cHash}:${parentCid}`;
  const cacheKey = `${cHash}:${parentCid}:${name.toLowerCase()}`;

  return with115DirLock(lockKey, async () => {
    const cached = dirCidCache.get(cacheKey);
    if (cached && Date.now() < cached.expAt) {
      return { ok: true, cid: cached.cid };
    }

    // Paginated scan to ensure we never miss existing folders when >200 items exist
    const existing = await list115AllFilesReal(cookie, parentCid, 1000);
    if (!existing.ok && existing.rateLimited) {
      return { ok: false, error: existing.error };
    }
    if (existing.ok) {
      const found = findMatching115Dir(existing.items, name);
      if (found) {
        dirCidCache.set(cacheKey, { cid: found.fid, expAt: Date.now() + 10 * 60 * 1000 });
        return { ok: true, cid: found.fid };
      }
    }

    const req = await p115FetchJsonGuarded<{
      state?: boolean;
      errno?: number;
      cid?: string;
      file_id?: string;
      file_name?: string;
      cname?: string;
      error?: string;
      data?: { cid?: string; file_id?: string; file_name?: string; cname?: string };
    }>('https://webapi.115.com/files/add', {
      method: 'POST',
      headers: {
        Cookie: cookie,
        'User-Agent': UA_115,
        'Content-Type': 'application/x-www-form-urlencoded',
        Referer: `https://115.com/?cid=${parentCid}`,
      },
      body: new URLSearchParams({ cname: name, pid: String(parentCid) }),
      signal: AbortSignal.timeout(20000),
    });

    if (!req.ok) {
      return { ok: false, error: req.error };
    }
    const json = req.json;

    const createdCid = json?.cid || json?.file_id || json?.data?.cid || json?.data?.file_id;
    const createdName = String(
      json?.file_name || json?.cname || json?.data?.file_name || json?.data?.cname || ''
    ).trim();

    // Guard against 115 silently auto-suffixing "(1)" when a race/index-lag duplicate happened
    if (createdCid && createdName && stripDuplicateSuffix(createdName).isDup && !stripDuplicateSuffix(name).isDup) {
      await sleep(700);
      const recheck = await list115AllFilesReal(cookie, parentCid, 1000);
      if (recheck.ok) {
        const canonical = findMatching115Dir(
          recheck.items.filter((x) => x.fid !== String(createdCid)),
          name
        );
        if (canonical) {
          // Remove the newly created empty "(1)" duplicate and reuse canonical folder
          await delete115Real(cookie, [String(createdCid)]);
          dirCidCache.set(cacheKey, { cid: canonical.fid, expAt: Date.now() + 10 * 60 * 1000 });
          return { ok: true, cid: canonical.fid };
        }
      }
    }

    if (createdCid) {
      dirCidCache.set(cacheKey, { cid: String(createdCid), expAt: Date.now() + 10 * 60 * 1000 });
      return { ok: true, cid: String(createdCid) };
    }

    // Race / errno=20004 ("该目录名称已存在") fallback: wait briefly for 115 index & re-list
    await sleep(700);
    const recheck = await list115AllFilesReal(cookie, parentCid, 1000);
    if (recheck.ok) {
      const found = findMatching115Dir(recheck.items, name);
      if (found) {
        dirCidCache.set(cacheKey, { cid: found.fid, expAt: Date.now() + 10 * 60 * 1000 });
        return { ok: true, cid: found.fid };
      }
    }
    return { ok: false, error: json?.error || `创建目录 ${name} 失败` };
  });
}

export async function ensure115PathReal(
  cookie: string,
  rootCid: string,
  segments: string[]
): Promise<{ ok: boolean; cid?: string; error?: string }> {
  let currentCid = rootCid;
  for (const seg of segments.filter((s) => s.trim() !== '')) {
    const mk = await mkdir115Real(cookie, currentCid, seg);
    if (!mk.ok || !mk.cid) {
      return { ok: false, error: mk.error || `无法创建路径段 ${seg}` };
    }
    currentCid = mk.cid;
  }
  return { ok: true, cid: currentCid };
}

export async function batchRename115Real(
  cookie: string,
  entries: Array<{ fid: string; newName: string }>,
  refererCid = '0'
): Promise<{ ok: boolean; count: number; rateLimited?: boolean; error?: string }> {
  if (!cookie.trim() || entries.length === 0) return { ok: true, count: 0 };
  let renamed = 0;
  for (let i = 0; i < entries.length; i += 40) {
    const chunk = entries.slice(i, i + 40);
    const body = new URLSearchParams();
    for (const item of chunk) {
      if (!item.fid || !item.newName.trim()) continue;
      body.set(`files_new_name[${item.fid}]`, item.newName.trim().slice(0, 120));
    }
    const req = await p115FetchJsonGuarded<{ state?: boolean; error?: string }>(
      'https://webapi.115.com/files/batch_rename',
      {
        method: 'POST',
        headers: {
          Cookie: cookie,
          'User-Agent': UA_115,
          'Content-Type': 'application/x-www-form-urlencoded',
          Referer: `https://115.com/?cid=${refererCid}`,
        },
        body,
        signal: AbortSignal.timeout(25000),
      }
    );
    if (!req.ok) {
      return { ok: false, count: renamed, rateLimited: req.rateLimited, error: req.error };
    }
    if (!req.json?.state) {
      return { ok: false, count: renamed, error: req.json?.error || '115 批量重命名失败' };
    }
    renamed += chunk.length;
  }
  if (renamed > 0) {
    // Incrementally update renamed filenames in both SQLite index and in-memory cache
    cloud115IndexBackend?.renameCloud115Files(entries);
    const renameMap = new Map(entries.map((e) => [String(e.fid), e.newName.trim()]));
    for (const cached of folderFilesCache.values()) {
      for (const it of cached.items) {
        const nextName = renameMap.get(it.fid);
        if (nextName) it.name = nextName;
      }
    }
  }
  return { ok: true, count: renamed };
}

export async function rename115Real(
  cookie: string,
  fid: string,
  newName: string,
  refererCid = '0'
): Promise<{ ok: boolean; rateLimited?: boolean; error?: string }> {
  if (!cookie.trim() || !fid || !newName.trim()) return { ok: false, error: '参数不足' };
  const res = await batchRename115Real(cookie, [{ fid, newName }], refererCid);
  return { ok: res.ok, rateLimited: res.rateLimited, error: res.error };
}

export async function move115Real(
  cookie: string,
  fids: string[],
  targetPid: string
): Promise<{ ok: boolean; rateLimited?: boolean; error?: string }> {
  if (!cookie.trim() || fids.length === 0 || !targetPid) return { ok: false, error: '参数不足' };
  for (let i = 0; i < fids.length; i += 40) {
    const chunk = fids.slice(i, i + 40);
    const body = new URLSearchParams({ pid: String(targetPid) });
    chunk.forEach((fid, idx) => body.set(`fid[${idx}]`, String(fid)));
    const req = await p115FetchJsonGuarded<{ state?: boolean; error?: string }>(
      'https://webapi.115.com/files/move',
      {
        method: 'POST',
        headers: {
          Cookie: cookie,
          'User-Agent': UA_115,
          'Content-Type': 'application/x-www-form-urlencoded',
          Referer: `https://115.com/?cid=${targetPid}`,
        },
        body,
        signal: AbortSignal.timeout(30000),
      }
    );
    if (!req.ok) {
      return { ok: false, rateLimited: req.rateLimited, error: req.error };
    }
    if (!req.json?.state) {
      return { ok: false, error: req.json?.error || '115 移动文件失败' };
    }
  }
  // Incrementally update moved file folder IDs in SQLite & remove from old memory folder caches
  cloud115IndexBackend?.moveCloud115Files(fids, targetPid);
  const movedSet = new Set(fids.map(String));
  const targetSuffix = `:${String(targetPid)}`;
  for (const [k, cached] of folderFilesCache.entries()) {
    if (!k.endsWith(targetSuffix)) {
      cached.items = cached.items.filter((it) => !movedSet.has(it.fid));
    }
  }
  return { ok: true };
}

export async function delete115Real(
  cookie: string,
  fids: string[]
): Promise<{ ok: boolean; rateLimited?: boolean; error?: string }> {
  if (!cookie.trim() || fids.length === 0) return { ok: false, error: '参数不足' };
  for (let i = 0; i < fids.length; i += 40) {
    const chunk = fids.slice(i, i + 40);
    const body = new URLSearchParams();
    chunk.forEach((fid, idx) => body.set(`fid[${idx}]`, String(fid)));
    const req = await p115FetchJsonGuarded<{ state?: boolean; error?: string }>(
      'https://webapi.115.com/rb/delete',
      {
        method: 'POST',
        headers: {
          Cookie: cookie,
          'User-Agent': UA_115,
          'Content-Type': 'application/x-www-form-urlencoded',
          Referer: 'https://115.com/',
        },
        body,
        signal: AbortSignal.timeout(30000),
      }
    );
    if (!req.ok) {
      return { ok: false, rateLimited: req.rateLimited, error: req.error };
    }
    if (!req.json?.state) {
      return { ok: false, error: req.json?.error || '115 删除失败' };
    }
  }
  // Incrementally remove deleted fids (and deleted folder cids) from SQLite & memory caches
  cloud115IndexBackend?.deleteCloud115FilesByFids(fids);
  // 115 unified ID space: an id is either a file or a folder, never both.
  // invalidateCloud115Folder removes the folder row + its child file rows when the
  // deleted id is a folder; it is a no-op for file ids. This restores folder-index
  // cleanup that Fix1 (c8969ee) inadvertently removed from deleteCloud115FilesByFids.
  for (const id of fids) cloud115IndexBackend?.invalidateCloud115Folder(String(id));
  const delSet = new Set(fids.map(String));
  for (const [k, cached] of folderFilesCache.entries()) {
    const cidPart = k.split(':').pop() || '';
    if (delSet.has(cidPart)) {
      folderFilesCache.delete(k);
    } else {
      cached.items = cached.items.filter((it) => !delSet.has(it.fid));
    }
  }
  return { ok: true };
}

export interface P115OfflineSignInfo {
  ok: boolean;
  uid: string;
  sign: string;
  time: string;
  rateLimited?: boolean;
  error?: string;
}

export interface P115OfflineTaskItem {
  infoHash: string;
  name: string;
  size: number;
  /** 115 raw status: -1=failed, 0=stopped/waiting, 1=downloading, 2=completed, 4=searching */
  status: number;
  percentDone: number;
  fileId: string;
  deleteFileId: string;
  wpPathId: string;
  addTime: number;
  lastUpdate: number;
  url: string;
}

/**
 * Fetches short-lived `sign` and `time` tokens from 115 offline space API,
 * required by `add_task_url` / `add_task_urls` / `task_lists`.
 */
export async function fetch115OfflineSignReal(cookie: string): Promise<P115OfflineSignInfo> {
  if (!cookie.trim()) {
    return { ok: false, uid: '', sign: '', time: '', error: '未配置 115 Cookie' };
  }
  const fallbackUid = extract115UidFromCookie(cookie);
  const req = await p115FetchJsonGuarded<{
    state?: boolean;
    sign?: string;
    time?: string | number;
    uid?: string | number;
    errno?: number;
    errNo?: number;
    error?: string;
    error_msg?: string;
  }>(
    `https://115.com/?ct=offline&ac=space&_=${Date.now()}`,
    {
      method: 'GET',
      headers: {
        Cookie: cookie,
        'User-Agent': UA_115,
        Referer: 'https://115.com/',
        Accept: 'application/json, text/plain, */*',
      },
      signal: AbortSignal.timeout(15000),
    },
    { minGapMs: 300 }
  );

  if (!req.ok) {
    return {
      ok: false,
      uid: fallbackUid,
      sign: '',
      time: '',
      rateLimited: req.rateLimited,
      error: req.error || '获取 115 离线签名失败',
    };
  }
  const json = req.json;
  const errText = String(json?.error_msg || json?.error || '');
  const errno = Number(json?.errno ?? json?.errNo ?? 0);
  if (errno === 99 || P115_COOKIE_EXPIRED_RE.test(errText)) {
    emit115Alert('cookie_expired', `115 Cookie 可能已过期或失效（${errText || `errno=${errno}`}），请重新扫码登录`);
    return { ok: false, uid: fallbackUid, sign: '', time: '', error: errText || '115 Cookie 已过期' };
  }
  const sign = String(json?.sign || '').trim();
  const time = json?.time !== undefined && json?.time !== null ? String(json.time).trim() : '';
  const uid = String(json?.uid || fallbackUid || '').trim();
  if (!sign && json?.state === false) {
    return { ok: false, uid, sign: '', time: '', error: errText || '获取 115 离线签名失败' };
  }
  return { ok: true, uid, sign, time };
}

export function parse115OfflineAddResponse(
  json: {
    state?: boolean;
    errno?: number;
    errcode?: number;
    error_msg?: string;
    error?: string;
    info_hash?: string;
    name?: string;
    result?: Array<{
      state?: boolean;
      info_hash?: string;
      name?: string;
      errcode?: number;
      errno?: number;
      error_msg?: string;
    }>;
  } | null,
  fallbackUrl?: string
): {
  ok: boolean;
  msg: string;
  infoHash?: string;
  name?: string;
  alreadyExists?: boolean;
  errcode?: number;
} {
  const fallbackHash = fallbackUrl ? extractMagnetInfoHash(fallbackUrl) : '';
  if (!json) {
    return { ok: false, msg: '115 云下载接口返回空响应', infoHash: fallbackHash || undefined };
  }
  const r0 = Array.isArray(json.result) && json.result.length > 0 ? json.result[0] : undefined;
  const rawHash = String(r0?.info_hash || json.info_hash || fallbackHash || '').trim().toLowerCase();
  const name = String(r0?.name || json.name || '').trim() || undefined;
  const errcode = Number(r0?.errcode ?? r0?.errno ?? json.errcode ?? json.errno ?? 0) || undefined;
  const errMsg = String(r0?.error_msg || json.error_msg || json.error || '').trim();

  const isAlreadyExists =
    errcode === 10008 || /任务已存在|已存在|请勿输入重复|already\s*exists/i.test(errMsg);
  if (isAlreadyExists) {
    return {
      ok: true,
      alreadyExists: true,
      infoHash: rawHash || undefined,
      name,
      errcode,
      msg: `115 云下载任务已存在，已接入进度跟踪${rawHash ? ` (${rawHash.slice(0, 12)})` : ''}`,
    };
  }

  if (json.state && (!r0 || r0.state !== false)) {
    return {
      ok: true,
      infoHash: rawHash || undefined,
      name,
      msg: `115 云下载任务已添加${rawHash ? ` (${rawHash.slice(0, 12)})` : ''}`,
    };
  }

  return {
    ok: false,
    infoHash: rawHash || undefined,
    name,
    errcode,
    msg: errMsg || (errcode ? `115 云下载添加失败 (errcode=${errcode})` : '115 云下载任务添加失败'),
  };
}

export interface P115OfflineAddOptions {
  /** 0-based file indices to selectively download via `ac=add_task_bt` (`wanted=0,2,...`). Omit or empty for legacy full-package `ac=add_task_url`. */
  wantedIndices?: number[];
  /** Optional relative savepath passed to `add_task_bt` (defaults to empty string). */
  savepath?: string;
  /** Optional 115-uploaded `.torrent` file SHA-1 (not required for `add_task_bt`, passed if present). */
  torrentSha1?: string;
}

export interface P115OfflineTorrentFile {
  /** 0-based file index matching 115 `add_task_bt` `wanted` parameter. */
  index: number;
  /** Basename of the file (e.g. `Show - 03.mkv`). */
  name: string;
  /** Relative path inside the torrent (POSIX `/`-separated). */
  path: string;
  /** File size in bytes. */
  size: number;
  /** 1 = selectable/default wanted, 0 = optional, -1 = padding/unselectable. */
  wanted?: number;
}

export interface P115OfflineFileListResult {
  ok: boolean;
  infoHash: string;
  torrentName: string;
  totalSize: number;
  files: P115OfflineTorrentFile[];
  source?: '115_torrent' | 'torrent_url' | 'torrent_cache';
  torrentSha1?: string;
  rateLimited?: boolean;
  error?: string;
}

export interface OfflineTorrentSelectionPlan {
  mode: 'selective' | 'fallback_full' | 'skip_all_owned';
  wantedIndices: number[];
  selectedEpisodes: string[];
  skippedOwnedEpisodes: string[];
  totalFiles: number;
  selectedBytes: number;
  totalBytes: number;
  reason: string;
}

type BencodeValue = number | Buffer | BencodeValue[] | { [key: string]: BencodeValue };

function decodeBencodeAt(
  buf: Buffer,
  offset: number,
  depth = 0,
  infoSliceOut?: { start: number; end: number }
): { value: BencodeValue; next: number } {
  if (depth > 32) throw new Error('bencode nesting too deep');
  if (offset >= buf.length) throw new Error('unexpected end of bencode buffer');
  const ch = buf[offset];
  if (ch === 0x69) {
    // 'i' <int> 'e'
    const end = buf.indexOf(0x65, offset + 1);
    if (end === -1) throw new Error('unterminated bencode integer');
    const raw = buf.subarray(offset + 1, end).toString('ascii');
    if (!/^-?\d+$/.test(raw)) throw new Error('invalid bencode integer');
    return { value: Number(raw), next: end + 1 };
  }
  if (ch === 0x6c) {
    // 'l' <items...> 'e'
    const list: BencodeValue[] = [];
    let pos = offset + 1;
    while (pos < buf.length && buf[pos] !== 0x65) {
      const item = decodeBencodeAt(buf, pos, depth + 1);
      list.push(item.value);
      pos = item.next;
    }
    if (pos >= buf.length) throw new Error('unterminated bencode list');
    return { value: list, next: pos + 1 };
  }
  if (ch === 0x64) {
    // 'd' (<key><val>...) 'e'
    const dict: Record<string, BencodeValue> = {};
    let pos = offset + 1;
    while (pos < buf.length && buf[pos] !== 0x65) {
      const k = decodeBencodeAt(buf, pos, depth + 1);
      if (!Buffer.isBuffer(k.value)) throw new Error('non-string bencode dict key');
      const keyStr = k.value.toString('utf8');
      const valStart = k.next;
      const v = decodeBencodeAt(buf, valStart, depth + 1);
      if (depth === 0 && keyStr === 'info' && infoSliceOut) {
        infoSliceOut.start = valStart;
        infoSliceOut.end = v.next;
      }
      dict[keyStr] = v.value;
      pos = v.next;
    }
    if (pos >= buf.length) throw new Error('unterminated bencode dict');
    return { value: dict, next: pos + 1 };
  }
  if (ch >= 0x30 && ch <= 0x39) {
    const colon = buf.indexOf(0x3a, offset);
    if (colon === -1) throw new Error('missing colon in bencode byte string');
    const lenStr = buf.subarray(offset, colon).toString('ascii');
    if (!/^\d+$/.test(lenStr)) throw new Error('invalid bencode string length');
    const len = Number(lenStr);
    const start = colon + 1;
    const end = start + len;
    if (end > buf.length) throw new Error('bencode string exceeds buffer');
    return { value: buf.subarray(start, end), next: end };
  }
  throw new Error(`unexpected bencode token 0x${ch.toString(16)} at ${offset}`);
}

/**
 * Pure zero-dependency `.torrent` bencode parser producing 0-based file entries
 * strictly aligned with 115 `add_task_bt` `wanted` indices.
 */
export function parseTorrentBufferFileList(
  buf: Buffer,
  expectedInfoHash?: string
): P115OfflineFileListResult {
  const expected = String(expectedInfoHash || '').trim().toLowerCase();
  if (!buf || buf.length < 16 || buf[0] !== 0x64) {
    return {
      ok: false,
      infoHash: expected,
      torrentName: '',
      totalSize: 0,
      files: [],
      error: '无效的 .torrent 种子内容（非 bencode 字典）',
    };
  }
  try {
    const infoSlice = { start: -1, end: -1 };
    const { value } = decodeBencodeAt(buf, 0, 0, infoSlice);
    if (!value || typeof value !== 'object' || Buffer.isBuffer(value) || Array.isArray(value)) {
      return { ok: false, infoHash: expected, torrentName: '', totalSize: 0, files: [], error: '种子根节点无效' };
    }
    if (infoSlice.start < 0 || infoSlice.end <= infoSlice.start) {
      return { ok: false, infoHash: expected, torrentName: '', totalSize: 0, files: [], error: '种子缺少 info 字典' };
    }
    const computedHash = crypto
      .createHash('sha1')
      .update(buf.subarray(infoSlice.start, infoSlice.end))
      .digest('hex')
      .toLowerCase();
    if (expected && /^[0-9a-f]{40}$/i.test(expected) && computedHash !== expected) {
      return {
        ok: false,
        infoHash: computedHash,
        torrentName: '',
        totalSize: 0,
        files: [],
        error: `种子 info_hash 不匹配（期望 ${expected.slice(0, 12)}，实际 ${computedHash.slice(0, 12)}）`,
      };
    }

    const info = value.info;
    if (!info || typeof info !== 'object' || Buffer.isBuffer(info) || Array.isArray(info)) {
      return { ok: false, infoHash: computedHash, torrentName: '', totalSize: 0, files: [], error: '种子 info 字段无效' };
    }
    const rawName = (Buffer.isBuffer(info['name.utf-8']) ? info['name.utf-8'] : info.name) as Buffer | undefined;
    const torrentName = Buffer.isBuffer(rawName) ? rawName.toString('utf8').trim() : '';

    const files: P115OfflineTorrentFile[] = [];
    let totalSize = 0;

    if (Array.isArray(info.files)) {
      for (let idx = 0; idx < info.files.length; idx++) {
        const entry = info.files[idx];
        if (!entry || typeof entry !== 'object' || Buffer.isBuffer(entry) || Array.isArray(entry)) continue;
        const size = typeof entry.length === 'number' && Number.isFinite(entry.length) ? Math.max(0, entry.length) : 0;
        const rawPathParts = Array.isArray(entry['path.utf-8'])
          ? entry['path.utf-8']
          : Array.isArray(entry.path)
            ? entry.path
            : [];
        const parts = rawPathParts
          .map((p) => (Buffer.isBuffer(p) ? p.toString('utf8') : String(p || '')))
          .filter(Boolean);
        const relPath = parts.join('/') || `file_${idx}`;
        const baseName = parts.length > 0 ? parts[parts.length - 1] : relPath;
        const attrStr = Buffer.isBuffer(entry.attr) ? entry.attr.toString('ascii') : '';
        const isPadding =
          attrStr.includes('p') || parts.some((seg) => /^_____padding_file_/i.test(seg));
        if (!isPadding) totalSize += size;
        files.push({
          index: idx,
          name: baseName,
          path: relPath,
          size,
          wanted: isPadding ? -1 : 1,
        });
      }
    } else if (typeof info.length === 'number' && Number.isFinite(info.length)) {
      const size = Math.max(0, info.length);
      totalSize = size;
      const singleName = torrentName || `${computedHash.slice(0, 12)}.bin`;
      files.push({
        index: 0,
        name: singleName,
        path: singleName,
        size,
        wanted: 1,
      });
    }

    if (files.length === 0) {
      return {
        ok: false,
        infoHash: computedHash,
        torrentName,
        totalSize: 0,
        files: [],
        error: '种子内未解析到任何文件条目',
      };
    }

    return {
      ok: true,
      infoHash: computedHash,
      torrentName,
      totalSize,
      files,
    };
  } catch (err) {
    return {
      ok: false,
      infoHash: expected,
      torrentName: '',
      totalSize: 0,
      files: [],
      error: `解析 .torrent 失败: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

/**
 * Parses 115 official `POST https://clouddownload.115.com/web/?ac=torrent` response.
 */
export function parse115OfflineTorrentResponse(
  json: unknown,
  fallbackHash?: string
): P115OfflineFileListResult {
  const fbHash = String(fallbackHash || '').trim().toLowerCase();
  if (!json || typeof json !== 'object') {
    return {
      ok: false,
      infoHash: fbHash,
      torrentName: '',
      totalSize: 0,
      files: [],
      error: '115 种子解析接口返回空响应',
    };
  }
  const obj = json as {
    state?: boolean;
    errno?: number;
    errcode?: number;
    error_msg?: string;
    error?: string;
    info_hash?: string;
    torrent_name?: string;
    file_size?: number | string;
    torrent_filelist_web?: Array<{
      path?: string;
      size?: number | string;
      wanted?: number | string;
    }> | null;
  };
  if (obj.state !== true || !Array.isArray(obj.torrent_filelist_web)) {
    const errMsg = String(obj.error_msg || obj.error || '').trim();
    const code = Number(obj.errcode ?? obj.errno ?? 0) || 0;
    return {
      ok: false,
      infoHash: String(obj.info_hash || fbHash).trim().toLowerCase(),
      torrentName: String(obj.torrent_name || '').trim(),
      totalSize: 0,
      files: [],
      error: errMsg || (code ? `115 种子解析失败 (errcode=${code})` : '115 种子解析失败'),
    };
  }
  const files: P115OfflineTorrentFile[] = [];
  let sumSize = 0;
  for (let i = 0; i < obj.torrent_filelist_web.length; i++) {
    const row = obj.torrent_filelist_web[i];
    if (!row || typeof row !== 'object') continue;
    const rawPath = String(row.path || '').replace(/\\/g, '/').trim();
    const baseName = rawPath.split('/').filter(Boolean).pop() || rawPath || `file_${i}`;
    const size = Math.max(0, Number(row.size || 0) || 0);
    const wanted = row.wanted !== undefined && row.wanted !== null ? Number(row.wanted) : 1;
    if (wanted !== -1) sumSize += size;
    files.push({
      index: i,
      name: baseName,
      path: rawPath || baseName,
      size,
      wanted: Number.isFinite(wanted) ? wanted : 1,
    });
  }
  const totalSize = Math.max(sumSize, Number(obj.file_size || 0) || 0);
  return {
    ok: files.length > 0,
    infoHash: String(obj.info_hash || fbHash).trim().toLowerCase(),
    torrentName: String(obj.torrent_name || '').trim(),
    totalSize,
    files,
    source: '115_torrent',
    ...(files.length === 0 ? { error: '115 种子文件列表为空' } : {}),
  };
}

/**
 * Read-only query of torrent file list (`{ name, path, size, index }`) for 115 selective BT download (0 quota).
 *
 * Resolution order:
 * 1. If `options.torrentSha1` (a `.torrent` already in 115 drive) is given:
 *    calls official `POST https://clouddownload.115.com/web/?ac=torrent`.
 * 2. Otherwise fetches `.torrent` bytes from `options.torrentUrl` (e.g. Mikan RSS enclosure)
 *    and falls back to public torrent cache (`https://itorrents.org/torrent/<INFO_HASH>.torrent`),
 *    then bencode-parses `info.files` locally with SHA-1 `info_hash` verification.
 */
export async function cloud115OfflineFileListReal(
  cookie: string,
  infoHash: string,
  options?: {
    torrentUrl?: string;
    torrentSha1?: string;
    pickCode?: string;
    fetchTimeoutMs?: number;
  }
): Promise<P115OfflineFileListResult> {
  const cleanHash = (() => {
    const raw = String(infoHash || '').trim();
    if (/^[0-9a-f]{40}$/i.test(raw)) return raw.toLowerCase();
    return extractMagnetInfoHash(raw).toLowerCase();
  })();
  const torrentSha1 = String(options?.torrentSha1 || '').trim();
  const timeoutMs = Math.max(3000, Math.min(30000, Number(options?.fetchTimeoutMs || 12000)));

  // Path 1: Official 115 `ac=torrent` when 115-uploaded `.torrent` SHA-1 is provided
  if (torrentSha1) {
    if (!cookie.trim()) {
      return { ok: false, infoHash: cleanHash, torrentName: '', totalSize: 0, files: [], error: '未配置 115 Cookie' };
    }
    const body = new URLSearchParams({ sha1: torrentSha1 });
    if (options?.pickCode) body.set('pickcode', String(options.pickCode).trim());
    const req = await p115FetchJsonGuarded<Record<string, unknown>>(
      'https://clouddownload.115.com/web/?ac=torrent',
      {
        method: 'POST',
        headers: {
          Cookie: cookie,
          'User-Agent': UA_115,
          'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
          Referer: 'https://115.com/',
        },
        body,
        signal: AbortSignal.timeout(timeoutMs),
      },
      { minGapMs: 350 }
    );
    if (!req.ok) {
      return {
        ok: false,
        infoHash: cleanHash,
        torrentName: '',
        totalSize: 0,
        files: [],
        rateLimited: req.rateLimited,
        error: req.error || '115 种子解析请求失败',
      };
    }
    const parsed = parse115OfflineTorrentResponse(req.json, cleanHash);
    if (!parsed.ok && P115_COOKIE_EXPIRED_RE.test(parsed.error || '')) {
      emit115Alert('cookie_expired', `115 Cookie 可能已过期或失效（${parsed.error}），请重新扫码登录`);
    }
    return { ...parsed, torrentSha1 };
  }

  if (!cleanHash || !/^[0-9a-f]{40}$/i.test(cleanHash)) {
    return {
      ok: false,
      infoHash: cleanHash,
      torrentName: '',
      totalSize: 0,
      files: [],
      error: '缺少有效的 40 位 info_hash',
    };
  }

  // Path 2: Fetch `.torrent` metadata from explicit torrentUrl or public torrent cache (0 quota, no 115 upload needed)
  const sources: Array<{ url: string; source: 'torrent_url' | 'torrent_cache' }> = [];
  const cleanTorrentUrl = String(options?.torrentUrl || '').trim();
  if (cleanTorrentUrl && /^https?:\/\//i.test(cleanTorrentUrl)) {
    sources.push({ url: cleanTorrentUrl, source: 'torrent_url' });
  }
  sources.push({
    url: `https://itorrents.org/torrent/${cleanHash.toUpperCase()}.torrent`,
    source: 'torrent_cache',
  });

  let lastError = '无法获取种子文件清单';
  for (const cand of sources) {
    try {
      const res = await fetch(cand.url, {
        method: 'GET',
        headers: {
          'User-Agent': UA_115,
          Accept: 'application/x-bittorrent, application/octet-stream, */*',
        },
        redirect: 'follow',
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) {
        lastError = `种子获取失败 (HTTP ${res.status})`;
        continue;
      }
      const arrBuf = await res.arrayBuffer();
      const buf = Buffer.from(arrBuf);
      // Guard against HTML error pages / oversized payloads (>20MB)
      if (buf.length < 16 || buf.length > 20 * 1024 * 1024 || buf[0] !== 0x64) {
        lastError = '种子响应非有效 .torrent bencode 格式';
        continue;
      }
      const parsed = parseTorrentBufferFileList(buf, cleanHash);
      if (parsed.ok) {
        return { ...parsed, source: cand.source };
      }
      lastError = parsed.error || lastError;
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
    }
  }

  return {
    ok: false,
    infoHash: cleanHash,
    torrentName: '',
    totalSize: 0,
    files: [],
    error: lastError,
  };
}

function normalizeEpisodeKeyFromParts(season: number, episodeRaw: string | null): string | null {
  if (!episodeRaw) return null;
  const cleanEp = String(episodeRaw).trim();
  const m = cleanEp.match(/^0*(\d{1,4})(\.5)?$/);
  if (!m) return null;
  const sNum = Math.max(0, Math.floor(Number(season) || 0));
  const eNum = Number(m[1]);
  if (!Number.isFinite(eNum) || eNum < 0) return null;
  const sPad = String(sNum).padStart(2, '0');
  const ePad = String(eNum).padStart(2, '0') + (m[2] || '');
  return `S${sPad}E${ePad}`;
}

function normalizeExternalEpisodeKey(rawKey: string, defaultSeason = 1): string | null {
  const s = String(rawKey || '').trim().toUpperCase();
  if (!s) return null;
  const se = s.match(/^S0*(\d{1,2})E0*(\d{1,4})(\.5)?$/);
  if (se) {
    return `S${String(Number(se[1])).padStart(2, '0')}E${String(Number(se[2])).padStart(2, '0')}${se[3] || ''}`;
  }
  const ep = s.match(/^E0*(\d{1,4})(\.5)?$/);
  if (ep) {
    return `S${String(Math.max(1, defaultSeason)).padStart(2, '0')}E${String(Number(ep[1])).padStart(2, '0')}${ep[2] || ''}`;
  }
  return null;
}

/**
 * Maps torrent files to normalized `SxxEyy` episode keys via `parseSeasonAndEpisode` /
 * `extractEpisodeKeyFromFile` and intersects with missing or upgrade target episodes
 * to produce exact 0-based `wantedIndices` for 115 `add_task_bt`.
 */
export function selectOfflineTorrentFilesForSubscription(
  files: P115OfflineTorrentFile[],
  params: {
    mediaType: MediaType;
    subTitle?: string;
    seasonMap?: TmdbSeasonInfo[];
    totalEps?: number;
    airedEps?: number;
    existingEpisodeKeys?: Iterable<string>;
    inFlightEpisodeKeys?: Iterable<string>;
    upgradeEpisodeKeys?: Iterable<string>;
    wantedEpisodeKeys?: Iterable<string>;
    includeSubtitles?: boolean;
  }
): OfflineTorrentSelectionPlan {
  const validFiles = (files || []).filter((f) => f && Number.isInteger(f.index) && f.index >= 0);
  const totalBytes = validFiles.reduce((acc, f) => acc + (f.wanted === -1 ? 0 : Math.max(0, f.size || 0)), 0);

  if (validFiles.length === 0 || params.mediaType === 'movie') {
    return {
      mode: 'fallback_full',
      wantedIndices: [],
      selectedEpisodes: [],
      skippedOwnedEpisodes: [],
      totalFiles: validFiles.length,
      selectedBytes: totalBytes,
      totalBytes,
      reason: params.mediaType === 'movie' ? '电影类型走整包下载' : '种子文件列表为空，回退整包下载',
    };
  }

  const defaultRegularSeason = (() => {
    const regs = (params.seasonMap || []).filter((s) => s.season_number >= 1 && s.episode_count > 0);
    return regs.length === 1 ? regs[0].season_number : 1;
  })();

  const toKeySet = (iter?: Iterable<string>): Set<string> => {
    const set = new Set<string>();
    if (!iter) return set;
    for (const raw of iter) {
      const k = normalizeExternalEpisodeKey(raw, defaultRegularSeason);
      if (k) set.add(k);
    }
    return set;
  };

  const existingSet = toKeySet(params.existingEpisodeKeys);
  const inFlightSet = toKeySet(params.inFlightEpisodeKeys);
  const upgradeSet = toKeySet(params.upgradeEpisodeKeys);
  const explicitWantedSet = toKeySet(params.wantedEpisodeKeys);
  const includeSubtitles = params.includeSubtitles !== false;

  // Compute allowed regular episode bounds from seasonMap / airedEps / totalEps when available
  const seasonCapBySeason = new Map<number, number>();
  if (params.seasonMap && params.seasonMap.length > 0) {
    for (const s of params.seasonMap) {
      if (s.season_number >= 1) {
        const cap =
          typeof s.aired_episode_count === 'number' && s.aired_episode_count > 0
            ? s.aired_episode_count
            : s.episode_count;
        if (cap > 0) seasonCapBySeason.set(s.season_number, cap);
      }
    }
  }
  const singleSeasonCap =
    seasonCapBySeason.size === 0
      ? typeof params.airedEps === 'number' && params.airedEps > 0
        ? params.airedEps
        : typeof params.totalEps === 'number' && params.totalEps > 0
          ? params.totalEps
          : 0
      : 0;

  const isEpisodeInBounds = (epKey: string): boolean => {
    const m = epKey.match(/^S(\d{2})E(\d{2,4})(\.5)?$/);
    if (!m) return false;
    const sNum = Number(m[1]);
    const eNum = Number(m[2]);
    if (sNum === 0) return false; // Regular selection skips specials unless explicitly wanted/upgraded
    if (seasonCapBySeason.size > 0) {
      const cap = seasonCapBySeason.get(sNum);
      if (cap === undefined) return false;
      return eNum >= 1 && eNum <= cap;
    }
    if (singleSeasonCap > 0) {
      return eNum >= 1 && eNum <= singleSeasonCap;
    }
    return eNum >= 1;
  };

  const parseFileEpisodeKey = (f: P115OfflineTorrentFile): string | null => {
    const parsed = parseSeasonAndEpisode(f.path || f.name, params.mediaType, {
      fileNameOnly: f.name,
      seasonMap: params.seasonMap,
      subTitle: params.subTitle,
    });
    if (parsed.episode) {
      const k = normalizeEpisodeKeyFromParts(parsed.season, parsed.episode);
      if (k) return k;
    }
    const fb = extractEpisodeKeyFromFile(f.name, params.mediaType);
    if (fb) return normalizeExternalEpisodeKey(fb, defaultRegularSeason);
    return null;
  };

  const videoByEpisode = new Map<string, P115OfflineTorrentFile>();
  const subsByEpisode = new Map<string, P115OfflineTorrentFile[]>();
  let parsedVideoCount = 0;

  for (const f of validFiles) {
    if (f.wanted === -1) continue;
    if (isAdJunkFile(f.name) || isAdJunkVideoFile(f.name, f.size)) continue;
    const isVideo = VIDEO_EXT_RE.test(f.name);
    const isSub = !isVideo && SUBTITLE_EXT_RE.test(f.name);
    if (!isVideo && !isSub) continue;

    const epKey = parseFileEpisodeKey(f);
    if (!epKey) continue;

    if (isVideo) {
      parsedVideoCount += 1;
      const prev = videoByEpisode.get(epKey);
      // Prefer larger video file if duplicate versions of the same episode exist in one torrent
      if (!prev || f.size > prev.size) {
        videoByEpisode.set(epKey, f);
      }
    } else if (isSub && includeSubtitles) {
      const list = subsByEpisode.get(epKey) || [];
      list.push(f);
      subsByEpisode.set(epKey, list);
    }
  }

  if (parsedVideoCount === 0 || videoByEpisode.size === 0) {
    return {
      mode: 'fallback_full',
      wantedIndices: [],
      selectedEpisodes: [],
      skippedOwnedEpisodes: [],
      totalFiles: validFiles.length,
      selectedBytes: totalBytes,
      totalBytes,
      reason: '种子内未识别出带集号的视频文件，回退整包下载',
    };
  }

  const hasExplicitTargets = explicitWantedSet.size > 0 || upgradeSet.size > 0;
  const selectedEpisodes: string[] = [];
  const skippedOwnedEpisodes: string[] = [];
  const selectedFileList: P115OfflineTorrentFile[] = [];

  const sortedEpKeys = Array.from(videoByEpisode.keys()).sort();
  for (const epKey of sortedEpKeys) {
    const vid = videoByEpisode.get(epKey)!;
    let shouldSelect = false;

    if (hasExplicitTargets) {
      if (upgradeSet.has(epKey)) {
        shouldSelect = true;
      } else if (explicitWantedSet.has(epKey) && !existingSet.has(epKey) && !inFlightSet.has(epKey)) {
        shouldSelect = true;
      } else if (existingSet.has(epKey) || inFlightSet.has(epKey)) {
        skippedOwnedEpisodes.push(epKey);
      }
    } else {
      if (existingSet.has(epKey) || inFlightSet.has(epKey)) {
        skippedOwnedEpisodes.push(epKey);
      } else if (isEpisodeInBounds(epKey)) {
        shouldSelect = true;
      }
    }

    if (shouldSelect) {
      selectedEpisodes.push(epKey);
      selectedFileList.push(vid);
      if (includeSubtitles) {
        const subs = subsByEpisode.get(epKey);
        if (subs) selectedFileList.push(...subs);
      }
    }
  }

  if (selectedFileList.length === 0) {
    if (skippedOwnedEpisodes.length > 0 && !hasExplicitTargets) {
      return {
        mode: 'skip_all_owned',
        wantedIndices: [],
        selectedEpisodes: [],
        skippedOwnedEpisodes,
        totalFiles: validFiles.length,
        selectedBytes: 0,
        totalBytes,
        reason: `种子内识别到的 ${skippedOwnedEpisodes.length} 集均已入库或在途，跳过重复下载`,
      };
    }
    if (skippedOwnedEpisodes.length > 0 && explicitWantedSet.size > 0 && upgradeSet.size === 0) {
      return {
        mode: 'skip_all_owned',
        wantedIndices: [],
        selectedEpisodes: [],
        skippedOwnedEpisodes,
        totalFiles: validFiles.length,
        selectedBytes: 0,
        totalBytes,
        reason: `目标缺集均已入库或在途，跳过重复下载`,
      };
    }
    return {
      mode: 'fallback_full',
      wantedIndices: [],
      selectedEpisodes: [],
      skippedOwnedEpisodes,
      totalFiles: validFiles.length,
      selectedBytes: totalBytes,
      totalBytes,
      reason: '种子文件与目标缺集/洗版集无交集，回退整包兜底',
    };
  }

  const wantedIndices = Array.from(new Set(selectedFileList.map((f) => f.index))).sort((a, b) => a - b);
  const selectedBytes = selectedFileList.reduce((acc, f) => acc + Math.max(0, f.size || 0), 0);

  return {
    mode: 'selective',
    wantedIndices,
    selectedEpisodes,
    skippedOwnedEpisodes,
    totalFiles: validFiles.length,
    selectedBytes,
    totalBytes,
    reason: `精确选集 ${selectedEpisodes.length} 集（${wantedIndices.length}/${validFiles.length} 个文件）`,
  };
}

export async function cloud115OfflineAddReal(
  cookie: string,
  url: string,
  targetCid: string,
  options?: P115OfflineAddOptions
): Promise<{
  ok: boolean;
  msg: string;
  infoHash?: string;
  name?: string;
  alreadyExists?: boolean;
  errcode?: number;
  rateLimited?: boolean;
  selective?: boolean;
  wantedIndices?: number[];
}> {
  if (!cookie.trim()) return { ok: false, msg: '未配置 115 Cookie' };
  const cleanUrl = String(url || '').trim();
  if (!cleanUrl) return { ok: false, msg: '云下载链接不能为空' };

  const cleanWanted = Array.isArray(options?.wantedIndices)
    ? Array.from(
        new Set(
          options.wantedIndices.filter((n) => typeof n === 'number' && Number.isInteger(n) && n >= 0)
        )
      ).sort((a, b) => a - b)
    : [];

  // Selective BT download path: POST https://clouddownload.115.com/web/?ac=add_task_bt
  if (cleanWanted.length > 0) {
    const infoHash = /^[0-9a-f]{40}$/i.test(cleanUrl)
      ? cleanUrl.toLowerCase()
      : extractMagnetInfoHash(cleanUrl).toLowerCase();
    if (!infoHash || !/^[0-9a-f]{40}$/i.test(infoHash)) {
      return { ok: false, msg: '选集下载缺少有效的 40 位 info_hash' };
    }

    const body = new URLSearchParams({
      info_hash: infoHash,
      wanted: cleanWanted.join(','),
      savepath: String(options?.savepath || ''),
      wp_path_id: String(targetCid || '0'),
    });
    const torrentSha1 = String(options?.torrentSha1 || '').trim();
    if (torrentSha1) body.set('sha1', torrentSha1);

    const req = await p115FetchJsonGuarded<{
      state?: boolean;
      errno?: number;
      errcode?: number;
      error_msg?: string;
      error?: string;
      info_hash?: string;
      name?: string;
      start_torrent?: number;
    }>(
      'https://clouddownload.115.com/web/?ac=add_task_bt',
      {
        method: 'POST',
        headers: {
          Cookie: cookie,
          'User-Agent': UA_115,
          'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
          Referer: 'https://115.com/',
        },
        body,
        signal: AbortSignal.timeout(30000),
      },
      { minGapMs: 500 }
    );

    if (!req.ok) {
      return {
        ok: false,
        rateLimited: req.rateLimited,
        msg: req.error || '115 选集云下载请求失败',
      };
    }

    const parsed = parse115OfflineAddResponse(req.json, `magnet:?xt=urn:btih:${infoHash}`);
    if (!parsed.ok && (parsed.errcode === 99 || P115_COOKIE_EXPIRED_RE.test(parsed.msg))) {
      emit115Alert('cookie_expired', `115 Cookie 可能已过期或失效（${parsed.msg}），请重新扫码登录`);
    }
    return {
      ...parsed,
      selective: true,
      wantedIndices: cleanWanted,
    };
  }

  const signInfo = await fetch115OfflineSignReal(cookie);
  if (!signInfo.ok && (signInfo.rateLimited || P115_COOKIE_EXPIRED_RE.test(signInfo.error || ''))) {
    return {
      ok: false,
      rateLimited: signInfo.rateLimited,
      msg: signInfo.error || '115 离线签名获取失败',
    };
  }

  const body = new URLSearchParams({
    url: cleanUrl,
    wp_path_id: String(targetCid || '0'),
  });
  if (signInfo.uid) body.set('uid', signInfo.uid);
  if (signInfo.sign) body.set('sign', signInfo.sign);
  if (signInfo.time) body.set('time', signInfo.time);

  const req = await p115FetchJsonGuarded<{
    state?: boolean;
    errno?: number;
    errcode?: number;
    error_msg?: string;
    error?: string;
    info_hash?: string;
    name?: string;
    result?: Array<{
      state?: boolean;
      info_hash?: string;
      name?: string;
      errcode?: number;
      errno?: number;
      error_msg?: string;
    }>;
  }>(
    'https://115.com/web/lixian/?ct=lixian&ac=add_task_url',
    {
      method: 'POST',
      headers: {
        Cookie: cookie,
        'User-Agent': UA_115,
        'Content-Type': 'application/x-www-form-urlencoded',
        Referer: 'https://115.com/',
      },
      body,
      signal: AbortSignal.timeout(30000),
    },
    { minGapMs: 500 }
  );

  if (!req.ok) {
    return {
      ok: false,
      rateLimited: req.rateLimited,
      msg: req.error || '115 云下载请求失败',
    };
  }

  const parsed = parse115OfflineAddResponse(req.json, cleanUrl);
  if (!parsed.ok && (parsed.errcode === 99 || P115_COOKIE_EXPIRED_RE.test(parsed.msg))) {
    emit115Alert('cookie_expired', `115 Cookie 可能已过期或失效（${parsed.msg}），请重新扫码登录`);
  }
  return parsed;
}

export function parse115OfflineTaskListResponse(json: unknown): {
  ok: boolean;
  tasks: P115OfflineTaskItem[];
  pageCount: number;
  count: number;
  error?: string;
} {
  if (!json || typeof json !== 'object') {
    return { ok: false, tasks: [], pageCount: 0, count: 0, error: '115 云下载任务列表响应为空' };
  }
  const obj = json as {
    state?: boolean;
    errno?: number;
    errcode?: number;
    error_msg?: string;
    error?: string;
    count?: number;
    page_count?: number;
    tasks?: Array<{
      info_hash?: string;
      name?: string;
      size?: number | string;
      status?: number | string;
      percentDone?: number | string;
      file_id?: string | number;
      delete_file_id?: string | number;
      wp_path_id?: string | number;
      add_time?: number | string;
      last_update?: number | string;
      url?: string;
    }>;
  };
  if (obj.state === false) {
    return {
      ok: false,
      tasks: [],
      pageCount: 0,
      count: 0,
      error: String(obj.error_msg || obj.error || `115 任务列表返回失败 (errno=${obj.errno ?? obj.errcode ?? 0})`),
    };
  }

  const rawTasks = Array.isArray(obj.tasks) ? obj.tasks : [];
  const tasks: P115OfflineTaskItem[] = [];
  for (const row of rawTasks) {
    const infoHash = String(row.info_hash || '').trim().toLowerCase();
    if (!infoHash) continue;
    const pct = Number(row.percentDone ?? 0);
    tasks.push({
      infoHash,
      name: String(row.name || '').trim(),
      size: Number(row.size || 0) || 0,
      status: Number(row.status ?? 0),
      percentDone: Number.isFinite(pct) ? Math.max(0, Math.min(100, pct)) : 0,
      fileId: String(row.file_id || '').trim(),
      deleteFileId: String(row.delete_file_id || '').trim(),
      wpPathId: String(row.wp_path_id || '').trim(),
      addTime: Number(row.add_time || 0) || 0,
      lastUpdate: Number(row.last_update || 0) || 0,
      url: String(row.url || '').trim(),
    });
  }

  return {
    ok: true,
    tasks,
    pageCount: Math.max(1, Number(obj.page_count || 1) || 1),
    count: Number(obj.count || tasks.length) || tasks.length,
  };
}

/**
 * Read-only query of 115 cloud download (lixian) task list.
 */
export async function cloud115OfflineTaskListReal(
  cookie: string,
  page = 1
): Promise<{
  ok: boolean;
  tasks: P115OfflineTaskItem[];
  pageCount: number;
  count: number;
  rateLimited?: boolean;
  error?: string;
}> {
  if (!cookie.trim()) {
    return { ok: false, tasks: [], pageCount: 0, count: 0, error: '未配置 115 Cookie' };
  }
  const signInfo = await fetch115OfflineSignReal(cookie);
  if (!signInfo.ok && (signInfo.rateLimited || P115_COOKIE_EXPIRED_RE.test(signInfo.error || ''))) {
    return {
      ok: false,
      tasks: [],
      pageCount: 0,
      count: 0,
      rateLimited: signInfo.rateLimited,
      error: signInfo.error || '115 离线签名获取失败',
    };
  }

  const body = new URLSearchParams({
    page: String(Math.max(1, Math.floor(page || 1))),
  });
  if (signInfo.uid) body.set('uid', signInfo.uid);
  if (signInfo.sign) body.set('sign', signInfo.sign);
  if (signInfo.time) body.set('time', signInfo.time);

  const req = await p115FetchJsonGuarded<Record<string, unknown>>(
    'https://115.com/web/lixian/?ct=lixian&ac=task_lists',
    {
      method: 'POST',
      headers: {
        Cookie: cookie,
        'User-Agent': UA_115,
        'Content-Type': 'application/x-www-form-urlencoded',
        Referer: 'https://115.com/',
      },
      body,
      signal: AbortSignal.timeout(20000),
    },
    { minGapMs: 450 }
  );

  if (!req.ok) {
    return {
      ok: false,
      tasks: [],
      pageCount: 0,
      count: 0,
      rateLimited: req.rateLimited,
      error: req.error || '获取 115 云下载任务列表失败',
    };
  }

  const parsed = parse115OfflineTaskListResponse(req.json);
  if (!parsed.ok && P115_COOKIE_EXPIRED_RE.test(parsed.error || '')) {
    emit115Alert('cookie_expired', `115 Cookie 可能已过期或失效（${parsed.error}），请重新扫码登录`);
  }
  return parsed;
}

export function parse115OfflineDeleteResponse(json: unknown): {
  ok: boolean;
  errcode?: number;
  msg: string;
} {
  if (!json || typeof json !== 'object') {
    return { ok: false, msg: '115 删除云下载任务接口返回空响应' };
  }
  const obj = json as {
    state?: boolean;
    errtype?: string;
    errcode?: number;
    errno?: number;
    error_msg?: string;
    error?: string;
  };
  const errcode = Number(obj.errcode ?? obj.errno ?? 0) || 0;
  if (obj.state === true) {
    return {
      ok: true,
      errcode,
      msg: '已从 115 云下载任务列表删除',
    };
  }
  const errMsg = String(obj.error_msg || obj.error || '').trim();
  return {
    ok: false,
    errcode: errcode || undefined,
    msg: errMsg || (errcode ? `115 删除云下载任务失败 (errcode=${errcode})` : '115 删除云下载任务失败'),
  };
}

/**
 * Deletes one or more 115 cloud download (lixian) tasks by `info_hash`.
 * Verified endpoint: POST https://115.com/web/lixian/?ct=lixian&ac=task_del
 * with x-www-form-urlencoded body `hash[0]=<info_hash>`.
 */
export async function cloud115OfflineDeleteTasksReal(
  cookie: string,
  hashes: string[]
): Promise<{
  ok: boolean;
  deletedHashes: string[];
  errcode?: number;
  rateLimited?: boolean;
  msg: string;
}> {
  if (!cookie.trim()) {
    return { ok: false, deletedHashes: [], msg: '未配置 115 Cookie' };
  }
  const cleanHashes = Array.from(
    new Set(
      (hashes || [])
        .map((h) => String(h || '').trim().toLowerCase())
        .filter((h) => /^[0-9a-f]{16,64}$/i.test(h))
    )
  );
  if (cleanHashes.length === 0) {
    return { ok: true, deletedHashes: [], msg: '无有效 info_hash 需要删除' };
  }

  const body = new URLSearchParams();
  cleanHashes.forEach((h, idx) => {
    body.set(`hash[${idx}]`, h);
  });

  const req = await p115FetchJsonGuarded<Record<string, unknown>>(
    'https://115.com/web/lixian/?ct=lixian&ac=task_del',
    {
      method: 'POST',
      headers: {
        Cookie: cookie,
        'User-Agent': UA_115,
        'Content-Type': 'application/x-www-form-urlencoded',
        Referer: 'https://115.com/',
      },
      body,
      signal: AbortSignal.timeout(20000),
    },
    { minGapMs: 400 }
  );

  if (!req.ok) {
    return {
      ok: false,
      deletedHashes: [],
      rateLimited: req.rateLimited,
      msg: req.error || '115 删除云下载任务请求失败',
    };
  }

  const parsed = parse115OfflineDeleteResponse(req.json);
  if (!parsed.ok && (parsed.errcode === 99 || P115_COOKIE_EXPIRED_RE.test(parsed.msg))) {
    emit115Alert('cookie_expired', `115 Cookie 可能已过期或失效（${parsed.msg}），请重新扫码登录`);
  }
  return {
    ok: parsed.ok,
    deletedHashes: parsed.ok ? cleanHashes : [],
    errcode: parsed.errcode,
    msg: parsed.msg,
  };
}
