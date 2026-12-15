import fs from 'node:fs';
import path from 'node:path';
import type {
  CloudMediaTitle,
  LibraryItem,
  LibraryItemFileEntry,
  LibraryItemManageDetail,
} from '../types/cloudsub.ts';
import {
  delete115Real,
  runWith115Priority,
  triggerEmbyRefreshReal,
} from './drivers.ts';
import {
  deleteLocalStrmRelPaths,
  loadStrmManifest,
  saveStrmManifest,
  writeStrmFile,
} from './strm.ts';

const VIDEO_EXT_RE = /\.(mkv|mp4|avi|ts|m2ts|mov|wmv|flv|webm|iso|rmvb)$/i;
const FID_RE = /^[0-9A-Za-z_-]{1,64}$/;
const EP_RE = /S(\d{1,2})E(\d{1,3})/i;

export interface LibraryManageStoreCtx {
  cfg: {
    library_root_cid: string;
    library_root_path: string;
    cdir_cid: string;
    category_dirs: {
      movie: string;
      tv: string;
      anime: string;
      documentary: string;
    };
    cloud_scan_extra_roots?: Array<{ cid: string; name: string }>;
    strm_enable: boolean;
    strm_dir: string;
    strm_base_url: string;
    emby_url: string;
    emby_auto_refresh: boolean;
    instant_temp_subdir?: string;
  };
  secrets: {
    cookie115: string;
    emby_api_key: string;
    strm_sign_secret: string;
  };
  library: LibraryItem[];
  cloudLibrary: CloudMediaTitle[];
  subs: Array<{ id: number; tmdb_id: number; title: string; media_type: string; status: string }>;
  db: {
    listCloud115FilesWithRelPath: () => Array<{
      fid: string;
      cid: string;
      pickCode: string;
      name: string;
      size: number;
      sha1?: string;
      relPath: string;
    }>;
    deleteCloud115FilesByFids: (fids: string[]) => void;
    listCloud115FolderPaths?: () => Array<{ cid: string; relPath: string }>;
  };
  addLog: (level: 'DEBUG' | 'INFO' | 'WARN' | 'ERROR', stage: string, msg: string) => unknown;
  persist: () => void;
}

function normSlash(raw: string): string {
  return String(raw || '')
    .replace(/\\/g, '/')
    .replace(/\/+/g, '/')
    .replace(/^\/+|\/+$/g, '')
    .trim();
}

function normKey(raw: string): string {
  return String(raw || '')
    .toLowerCase()
    .replace(/[\s\-_.:：·•,，。!！?？()（）【】[\]'"`]/g, '');
}

function stripExt(name: string): string {
  return String(name || '')
    .replace(/\.strm$/i, '')
    .replace(VIDEO_EXT_RE, '');
}

function parseQualityFromName(name: string): string {
  const s = String(name || '');
  const parts: string[] = [];
  if (/2160p|4k|uhd/i.test(s)) parts.push('4K');
  else if (/1080p/i.test(s)) parts.push('1080p');
  else if (/720p/i.test(s)) parts.push('720p');
  if (/\bdv\b|dolby[\s._-]*vision|杜比视界/i.test(s)) parts.push('DV');
  if (/hdr10\+|hdr/i.test(s)) parts.push('HDR');
  if (/remux/i.test(s)) parts.push('REMUX');
  if (/60fps/i.test(s)) parts.push('60fps');
  return parts.join(' ') || '';
}

function parseSeasonEp(name: string): { seasonNumber?: number; episodeNumber?: number } {
  const m = String(name || '').match(EP_RE);
  if (!m) return {};
  return {
    seasonNumber: Number(m[1]),
    episodeNumber: Number(m[2]),
  };
}

function getStrmRootResolved(strmDir: string): string {
  return path.resolve(strmDir || path.resolve(process.cwd(), 'data', 'strm'));
}

/**
 * Strips leading library root prefix (e.g. "媒体库/电影/..." -> "电影/...") so paths from Emby,
 * 115 cloud index, and local STRM directory align reliably.
 */
function stripLibraryRootPrefix(rawPath: string, libraryRootPath: string): string {
  let p = normSlash(rawPath);
  const rootNorm = normSlash(libraryRootPath);
  if (rootNorm && p.toLowerCase().startsWith(`${rootNorm.toLowerCase()}/`)) {
    p = p.slice(rootNorm.length + 1);
  }
  // Also strip common container mount prefixes like "media/" or "strm/" or "data/strm/"
  const segs = p.split('/').filter(Boolean);
  const catIdx = segs.findIndex((s) =>
    /^(电影|剧集|动漫|纪录片|华语电影|外语电影|国产剧|欧美剧|日韩剧|movies?|tv|tvshows?|anime|documentar)/i.test(s)
  );
  if (catIdx > 0) {
    return segs.slice(catIdx).join('/');
  }
  return p;
}

function buildItemPathMatchers(item: LibraryItem, libraryRootPath: string): {
  exactRelPrefixes: string[];
  tmdbTag: string;
  folderNames: string[];
  titleKey: string;
} {
  const exactRelPrefixes: string[] = [];
  const rawLibPath = normSlash(item.library_path || '');
  if (rawLibPath) {
    exactRelPrefixes.push(rawLibPath.toLowerCase());
    const stripped = stripLibraryRootPrefix(rawLibPath, libraryRootPath);
    if (stripped && stripped.toLowerCase() !== rawLibPath.toLowerCase()) {
      exactRelPrefixes.push(stripped.toLowerCase());
    }
  }
  const tmdbTag = item.tmdb_id > 0 ? `{tmdb-${item.tmdb_id}}` : '';
  const folderNames: string[] = [];
  if (rawLibPath) {
    const lastSeg = rawLibPath.split('/').pop() || '';
    if (lastSeg) folderNames.push(lastSeg.toLowerCase());
  }
  const cleanTitle = String(item.title || '').trim();
  const cleanYear = String(item.year || '').trim();
  if (cleanTitle && cleanYear) {
    folderNames.push(`${cleanTitle} (${cleanYear})`.toLowerCase());
    if (tmdbTag) {
      folderNames.push(`${cleanTitle} (${cleanYear}) ${tmdbTag}`.toLowerCase());
    }
  }
  if (cleanTitle) {
    folderNames.push(cleanTitle.toLowerCase());
  }
  return {
    exactRelPrefixes: Array.from(new Set(exactRelPrefixes)).filter((p) => p.length >= 2),
    tmdbTag: tmdbTag.toLowerCase(),
    folderNames: Array.from(new Set(folderNames)).filter((n) => n.length >= 2),
    titleKey: normKey(cleanTitle),
  };
}

function pathMatchesItem(
  candidateRelPath: string,
  matchers: ReturnType<typeof buildItemPathMatchers>,
  libraryRootPath: string
): boolean {
  const norm = normSlash(candidateRelPath);
  if (!norm) return false;
  const lower = norm.toLowerCase();
  const stripped = stripLibraryRootPrefix(norm, libraryRootPath).toLowerCase();

  for (const prefix of matchers.exactRelPrefixes) {
    if (
      lower === prefix ||
      lower.startsWith(`${prefix}/`) ||
      stripped === prefix ||
      stripped.startsWith(`${prefix}/`)
    ) {
      return true;
    }
  }

  if (matchers.tmdbTag && lower.includes(matchers.tmdbTag)) {
    return true;
  }

  const segs = stripped.split('/').filter(Boolean);
  for (const seg of segs) {
    const segLower = seg.toLowerCase();
    if (matchers.folderNames.includes(segLower)) {
      return true;
    }
    // Match folder like "片名 (2024) {tmdb-123}" against "片名 (2024)"
    const segNoTmdb = segLower.replace(/\s*\{tmdb-\d+\}\s*/gi, '').trim();
    if (segNoTmdb && matchers.folderNames.includes(segNoTmdb)) {
      return true;
    }
    // Exact normalized title match only on folder segments (avoid matching category names like "电影")
    if (matchers.titleKey.length >= 2 && segs.indexOf(seg) >= 1) {
      const segNoYear = segNoTmdb.replace(/\(\d{4}\)/g, '').trim();
      if (normKey(segNoYear) === matchers.titleKey) {
        return true;
      }
    }
  }
  return false;
}

function scanLocalStrmFilesSafe(strmRoot: string, tempSubdir = '_temp'): string[] {
  const rootResolved = getStrmRootResolved(strmRoot);
  if (!fs.existsSync(rootResolved)) return [];
  const skipTop = new Set(['_temp', 'cloudsub_temp', String(tempSubdir || '_temp').toLowerCase()]);
  const out: string[] = [];

  const walk = (dir: string, depth: number) => {
    if (depth > 8 || out.length >= 50000) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (ent.isSymbolicLink()) continue;
      if (depth === 0 && ent.isDirectory() && skipTop.has(ent.name.toLowerCase())) continue;
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        walk(full, depth + 1);
      } else if (ent.isFile() && ent.name.toLowerCase().endsWith('.strm')) {
        const rel = path.relative(rootResolved, full).split(path.sep).join('/');
        out.push(rel);
      }
    }
  };
  walk(rootResolved, 0);
  return out;
}

/**
 * Strictly validates that a relative STRM path is confined inside `strmRoot` without path traversal
 * or symlink escape. Returns resolved absolute path or null if unsafe.
 */
export function resolveSafeLibraryStrmFile(strmRoot: string, relPath: string): string | null {
  const cleanRel = String(relPath || '').replace(/\\/g, '/').trim();
  if (!cleanRel || cleanRel.includes('\0') || cleanRel.startsWith('/') || /^[A-Za-z]:/.test(cleanRel)) {
    return null;
  }
  const segs = cleanRel.split('/');
  if (segs.some((s) => s === '' || s === '.' || s === '..')) {
    return null;
  }
  if (!cleanRel.toLowerCase().endsWith('.strm')) {
    return null;
  }
  const rootResolved = getStrmRootResolved(strmRoot);
  const full = path.resolve(rootResolved, cleanRel);
  if (!full.startsWith(rootResolved + path.sep)) {
    return null;
  }
  try {
    if (fs.existsSync(full)) {
      const lstat = fs.lstatSync(full);
      if (lstat.isSymbolicLink() || !lstat.isFile()) return null;
      const realRoot = fs.realpathSync(rootResolved);
      const realTarget = fs.realpathSync(full);
      if (!realTarget.startsWith(realRoot + path.sep)) return null;
    }
  } catch {
    return null;
  }
  return full;
}

/**
 * Collects CIDs that must NEVER be deleted via 115 API (roots, staging, top-level categories).
 */
export function collectProtected115Cids(store: LibraryManageStoreCtx): Set<string> {
  const set = new Set<string>(['0', '']);
  const add = (cid?: string) => {
    const c = String(cid || '').trim();
    if (c) set.add(c);
  };
  add(store.cfg.library_root_cid);
  add(store.cfg.cdir_cid);
  add(store.cfg.category_dirs?.movie);
  add(store.cfg.category_dirs?.tv);
  add(store.cfg.category_dirs?.anime);
  add(store.cfg.category_dirs?.documentary);
  for (const r of store.cfg.cloud_scan_extra_roots || []) {
    add(r?.cid);
  }
  // Protect actual numeric CIDs of indexed top-level category directories (e.g. 电影/剧集/动漫/纪录片)
  if (typeof store.db?.listCloud115FolderPaths === 'function') {
    const catNames = new Set(
      [
        store.cfg.category_dirs?.movie,
        store.cfg.category_dirs?.tv,
        store.cfg.category_dirs?.anime,
        store.cfg.category_dirs?.documentary,
      ]
        .map((s) => normSlash(String(s || '')).toLowerCase())
        .filter(Boolean)
    );
    try {
      for (const f of store.db.listCloud115FolderPaths()) {
        const stripped = normSlash(stripLibraryRootPrefix(f.relPath, store.cfg.library_root_path));
        if (!stripped) {
          add(f.cid);
          continue;
        }
        const segs = stripped.split('/').filter(Boolean);
        if (segs.length <= 1 || catNames.has(stripped.toLowerCase())) {
          add(f.cid);
        }
      }
    } catch (err) {
      // Non-fatal: still protects configured root/extra CIDs, but log DB read failures for indexed category CIDs.
      console.warn('[CloudSub:libraryManage] Failed to read indexed 115 folder paths for protected CIDs:', err);
    }
  }
  return set;
}

/**
 * Inspects all 115 cloud files and local STRM files associated with a single LibraryItem.
 */
export function inspectLibraryItemFiles(
  store: LibraryManageStoreCtx,
  itemId: string
): LibraryItemManageDetail | null {
  const item = store.library.find((l) => l.id === itemId);
  if (!item) return null;

  const strmRoot = getStrmRootResolved(store.cfg.strm_dir);
  const matchers = buildItemPathMatchers(item, store.cfg.library_root_path);
  const merged = new Map<string, LibraryItemFileEntry>();
  const pickCodeToKey = new Map<string, string>();
  const fidToKey = new Map<string, string>();
  const stemToKey = new Map<string, string>();
  let folderCid: string | undefined;

  const upsertFile = (entry: {
    fileName: string;
    relPath: string;
    seasonNumber?: number;
    episodeNumber?: number;
    quality?: string;
    sizeBytes?: number;
    cloudFid?: string;
    cloudCid?: string;
    pickCode?: string;
    strmRelPath?: string;
    strmExistsOnDisk?: boolean;
  }) => {
    const cleanRel = normSlash(entry.relPath || entry.strmRelPath || entry.fileName);
    const stemKey = normSlash(stripExt(stripLibraryRootPrefix(cleanRel, store.cfg.library_root_path))).toLowerCase();
    const existingKey =
      (entry.pickCode && pickCodeToKey.get(entry.pickCode)) ||
      (entry.cloudFid && fidToKey.get(entry.cloudFid)) ||
      (stemKey && stemToKey.get(stemKey)) ||
      '';

    const se = parseSeasonEp(entry.fileName);
    if (existingKey && merged.has(existingKey)) {
      const cur = merged.get(existingKey)!;
      if (entry.cloudFid) {
        cur.hasCloud = true;
        cur.cloudFid = entry.cloudFid;
        fidToKey.set(entry.cloudFid, existingKey);
      }
      if (entry.cloudCid && !cur.cloudCid) cur.cloudCid = entry.cloudCid;
      if (entry.pickCode && !cur.pickCode) {
        cur.pickCode = entry.pickCode;
        pickCodeToKey.set(entry.pickCode, existingKey);
      }
      if (entry.strmRelPath) {
        cur.hasStrm = true;
        cur.strmRelPath = entry.strmRelPath;
        cur.strmExistsOnDisk = Boolean(entry.strmExistsOnDisk);
      }
      if ((entry.sizeBytes || 0) > cur.sizeBytes) cur.sizeBytes = entry.sizeBytes || cur.sizeBytes;
      if (!cur.quality && entry.quality) cur.quality = entry.quality;
      cur.source =
        cur.hasCloud && cur.hasStrm
          ? 'cloud_and_strm'
          : cur.hasCloud
            ? 'cloud_only'
            : 'strm_only';
      return;
    }

    const key = entry.cloudFid || entry.pickCode || entry.strmRelPath || cleanRel || `${Date.now()}_${merged.size}`;
    const hasCloud = Boolean(entry.cloudFid);
    const hasStrm = Boolean(entry.strmRelPath);
    const rec: LibraryItemFileEntry = {
      key,
      fileName: entry.fileName || path.basename(cleanRel),
      relPath: cleanRel,
      seasonNumber: entry.seasonNumber ?? se.seasonNumber,
      episodeNumber: entry.episodeNumber ?? se.episodeNumber,
      quality: entry.quality || parseQualityFromName(entry.fileName),
      sizeBytes: Math.max(0, Number(entry.sizeBytes || 0)),
      hasCloud,
      cloudFid: entry.cloudFid,
      cloudCid: entry.cloudCid,
      pickCode: entry.pickCode,
      hasStrm,
      strmRelPath: entry.strmRelPath,
      strmExistsOnDisk: entry.strmExistsOnDisk,
      source: hasCloud && hasStrm ? 'cloud_and_strm' : hasCloud ? 'cloud_only' : 'strm_only',
    };
    merged.set(key, rec);
    if (entry.pickCode) pickCodeToKey.set(entry.pickCode, key);
    if (entry.cloudFid) fidToKey.set(entry.cloudFid, key);
    if (stemKey) stemToKey.set(stemKey, key);
  };

  // 1. Pull from store.cloudLibrary (standalone/direct 115 indexed titles)
  for (const ct of store.cloudLibrary) {
    const matchedByTmdb = item.tmdb_id > 0 && ct.tmdbId === item.tmdb_id && ct.mediaType === item.media_type;
    const matchedByPath = Boolean(ct.folderPath && pathMatchesItem(ct.folderPath, matchers, store.cfg.library_root_path));
    const matchedByTitle =
      normKey(ct.title) === matchers.titleKey &&
      ct.mediaType === item.media_type &&
      (!item.year || !ct.year || item.year === ct.year);
    if (!matchedByTmdb && !matchedByPath && !matchedByTitle) continue;

    for (const ep of ct.episodes || []) {
      if (ep.fid) {
        upsertFile({
          fileName: ep.fileName,
          relPath: ep.relPath || `${ct.folderPath}/${ep.fileName}`,
          seasonNumber: ep.seasonNumber,
          episodeNumber: ep.episodeNumber,
          quality: ep.quality,
          sizeBytes: ep.sizeBytes,
          cloudFid: ep.fid,
          pickCode: ep.pickCode,
        });
      }
      for (const ver of ep.versions || []) {
        if (ver.fid && ver.fid !== ep.fid) {
          upsertFile({
            fileName: ver.fileName,
            relPath: ver.relPath || `${ct.folderPath}/${ver.fileName}`,
            seasonNumber: ep.seasonNumber,
            episodeNumber: ep.episodeNumber,
            quality: ver.quality,
            sizeBytes: ver.sizeBytes,
            cloudFid: ver.fid,
            pickCode: ver.pickCode,
          });
        }
      }
    }
  }

  // 2. Pull from SQLite cloud115_files index (covers both proxy/Emby mode and standalone mode)
  const indexedFiles = store.db.listCloud115FilesWithRelPath();
  for (const f of indexedFiles) {
    if (!VIDEO_EXT_RE.test(f.name)) continue;
    const fullRel = `${normSlash(f.relPath)}/${f.name}`;
    if (!pathMatchesItem(f.relPath, matchers, store.cfg.library_root_path)) continue;
    if (!folderCid && f.cid) folderCid = f.cid;
    upsertFile({
      fileName: f.name,
      relPath: fullRel,
      sizeBytes: f.size,
      cloudFid: f.fid,
      cloudCid: f.cid,
      pickCode: f.pickCode,
    });
  }

  // 3. Pull from strm_manifest.json + local STRM disk scan
  const manifest = loadStrmManifest(strmRoot);
  const seenStrmRels = new Set<string>();
  const matchedPickCodes = new Set(Array.from(pickCodeToKey.keys()));
  const matchedFids = new Set(Array.from(fidToKey.keys()));

  for (const [relPath, entry] of Object.entries(manifest)) {
    const normRel = normSlash(relPath);
    if (!normRel) continue;
    const matchesById =
      (entry.pickCode && matchedPickCodes.has(entry.pickCode)) ||
      (entry.fid && matchedFids.has(entry.fid));
    const matchesByPath = pathMatchesItem(normRel, matchers, store.cfg.library_root_path);
    if (!matchesById && !matchesByPath) continue;
    const safeAbs = resolveSafeLibraryStrmFile(strmRoot, normRel);
    const existsOnDisk = Boolean(safeAbs && fs.existsSync(safeAbs));
    seenStrmRels.add(normRel.toLowerCase());
    upsertFile({
      fileName: entry.fileName || path.basename(normRel),
      relPath: normRel,
      cloudFid: entry.fid && FID_RE.test(entry.fid) ? entry.fid : undefined,
      pickCode: entry.pickCode || undefined,
      strmRelPath: normRel,
      strmExistsOnDisk: existsOnDisk,
    });
  }

  // Also scan actual .strm files on disk in case some STRMs exist outside manifest
  const diskStrms = scanLocalStrmFilesSafe(strmRoot, store.cfg.instant_temp_subdir);
  for (const rel of diskStrms) {
    if (seenStrmRels.has(rel.toLowerCase())) continue;
    if (!pathMatchesItem(rel, matchers, store.cfg.library_root_path)) continue;
    seenStrmRels.add(rel.toLowerCase());
    upsertFile({
      fileName: path.basename(rel),
      relPath: rel,
      strmRelPath: rel,
      strmExistsOnDisk: true,
    });
  }

  const files = Array.from(merged.values()).sort((a, b) => {
    const sa = a.seasonNumber ?? 999;
    const sb = b.seasonNumber ?? 999;
    if (sa !== sb) return sa - sb;
    const ea = a.episodeNumber ?? 9999;
    const eb = b.episodeNumber ?? 9999;
    if (ea !== eb) return ea - eb;
    return a.fileName.localeCompare(b.fileName, 'zh-CN');
  });

  const cloudCount = files.filter((f) => f.hasCloud).length;
  const strmCount = files.filter((f) => f.hasStrm && f.strmExistsOnDisk !== false).length;
  const totalSizeBytes = files.reduce((acc, f) => acc + (f.sizeBytes || 0), 0);

  const linkedSub = store.subs.find(
    (s) =>
      (item.tmdb_id > 0 && s.tmdb_id === item.tmdb_id && s.media_type === item.media_type) ||
      (normKey(s.title) === matchers.titleKey && s.media_type === item.media_type)
  );

  return {
    ok: true,
    item,
    files,
    cloudCount,
    strmCount,
    totalSizeBytes,
    folderCid,
    has115Cookie: Boolean(store.secrets.cookie115.trim()),
    strmEnabled: Boolean(store.cfg.strm_enable),
    strmDir: store.cfg.strm_dir || '',
    linkedSubId: linkedSub?.id,
    linkedSubStatus: linkedSub?.status,
  };
}

export interface DeleteLibraryResourcesParams {
  itemIds: string[];
  fids?: string[];
  strmRelPaths?: string[];
  deleteCloud: boolean;
  deleteStrm: boolean;
  removeRecord: boolean;
  triggerEmbyRefresh?: boolean;
}

export interface DeleteLibraryResourcesResult {
  ok: boolean;
  deletedCloudCount: number;
  deletedStrmCount: number;
  removedLibraryItems: number;
  updatedLibraryItems: number;
  embyRefreshed: boolean;
  errors: string[];
  msg: string;
}

/**
 * Deletes 115 cloud files, local STRM files, and/or media library index records
 * for either specific files inside an item or whole selected library items (batch mode).
 */
export async function deleteLibraryResourcesReal(
  store: LibraryManageStoreCtx,
  params: DeleteLibraryResourcesParams
): Promise<DeleteLibraryResourcesResult> {
  const itemIds = Array.from(new Set((params.itemIds || []).map((id) => String(id || '').trim()).filter(Boolean)));
  const explicitFids = new Set((params.fids || []).map((f) => String(f || '').trim()).filter((f) => FID_RE.test(f)));
  const explicitStrms = new Set((params.strmRelPaths || []).map((p) => normSlash(p)).filter(Boolean));
  const granularMode = explicitFids.size > 0 || explicitStrms.size > 0;

  if (itemIds.length === 0 && !granularMode) {
    return {
      ok: false,
      deletedCloudCount: 0,
      deletedStrmCount: 0,
      removedLibraryItems: 0,
      updatedLibraryItems: 0,
      embyRefreshed: false,
      errors: ['请至少选择一个影片或文件'],
      msg: '请至少选择一个影片或文件',
    };
  }

  if (!params.deleteCloud && !params.deleteStrm && !params.removeRecord) {
    return {
      ok: false,
      deletedCloudCount: 0,
      deletedStrmCount: 0,
      removedLibraryItems: 0,
      updatedLibraryItems: 0,
      embyRefreshed: false,
      errors: ['请至少勾选一项清理目标（115 云端 / 本地 STRM / 媒体库记录）'],
      msg: '请至少勾选一项清理目标（115 云端 / 本地 STRM / 媒体库记录）',
    };
  }

  const protectedCids = collectProtected115Cids(store);
  const strmRoot = getStrmRootResolved(store.cfg.strm_dir);
  const fidsToDelete = new Set<string>();
  const strmsToDelete = new Set<string>();
  const errors: string[] = [];

  if (granularMode) {
    if (params.deleteCloud) {
      for (const fid of explicitFids) {
        if (!protectedCids.has(fid)) {
          fidsToDelete.add(fid);
        } else {
          errors.push(`已拦截受保护目录 ID: ${fid}`);
        }
      }
    }
    if (params.deleteStrm) {
      for (const rel of explicitStrms) {
        const safe = resolveSafeLibraryStrmFile(strmRoot, rel);
        if (safe) {
          strmsToDelete.add(rel);
        } else {
          errors.push(`已拦截非法或越界 STRM 路径: ${rel}`);
        }
      }
    }
  } else {
    // Whole-item batch mode: inspect all files belonging to each selected item
    for (const id of itemIds) {
      const detail = inspectLibraryItemFiles(store, id);
      if (!detail) continue;
      for (const f of detail.files) {
        if (params.deleteCloud && f.cloudFid && FID_RE.test(f.cloudFid) && !protectedCids.has(f.cloudFid)) {
          fidsToDelete.add(f.cloudFid);
        }
        if (params.deleteStrm && f.strmRelPath) {
          const safe = resolveSafeLibraryStrmFile(strmRoot, f.strmRelPath);
          if (safe) strmsToDelete.add(f.strmRelPath);
        }
      }
    }
  }

  // 1. Delete 115 cloud files in safe batches of 50
  let deletedCloudCount = 0;
  const deletedFidSet = new Set<string>();
  if (params.deleteCloud && fidsToDelete.size > 0) {
    const cookie = store.secrets.cookie115.trim();
    if (!cookie) {
      errors.push('未配置 115 Cookie，跳过 115 云端文件删除');
    } else {
      const allFids = Array.from(fidsToDelete);
      for (let i = 0; i < allFids.length; i += 50) {
        const batch = allFids.slice(i, i + 50);
        const delRes = await runWith115Priority('high', () => delete115Real(cookie, batch));
        if (delRes.ok) {
          deletedCloudCount += batch.length;
          for (const fid of batch) deletedFidSet.add(fid);
        } else {
          errors.push(`115 云端删除失败：${delRes.error || '请检查 115 Cookie 或稍后重试'}`);
        }
      }
      if (deletedFidSet.size > 0) {
        store.db.deleteCloud115FilesByFids(Array.from(deletedFidSet));
      }
    }
  }

  // 2. Delete local STRM files strictly confined within strmRoot + clean manifest
  let deletedStrmCount = 0;
  const deletedStrmSet = new Set<string>();
  if (params.deleteStrm && strmsToDelete.size > 0) {
    const safeRelList = Array.from(strmsToDelete).filter((rel) => Boolean(resolveSafeLibraryStrmFile(strmRoot, rel)));
    deletedStrmCount = deleteLocalStrmRelPaths(strmRoot, safeRelList);
    for (const rel of safeRelList) deletedStrmSet.add(rel.toLowerCase());

    const manifest = loadStrmManifest(strmRoot);
    let manifestDirty = false;
    for (const [k, v] of Object.entries(manifest)) {
      const kNorm = normSlash(k).toLowerCase();
      if (deletedStrmSet.has(kNorm) || (v?.fid && deletedFidSet.has(v.fid))) {
        delete manifest[k];
        manifestDirty = true;
      }
    }
    if (manifestDirty) {
      saveStrmManifest(strmRoot, manifest);
    }
  } else if (deletedFidSet.size > 0) {
    // Keep manifest clean if cloud files were deleted and user didn't check deleteStrm? No, leave STRM untouched when user only deleted cloud.
  }

  // 3. Reconcile in-memory store.cloudLibrary
  if (deletedFidSet.size > 0) {
    for (let i = store.cloudLibrary.length - 1; i >= 0; i--) {
      const ct = store.cloudLibrary[i];
      ct.episodes = (ct.episodes || [])
        .map((ep) => {
          const remainingVers = (ep.versions || []).filter((v) => !deletedFidSet.has(v.fid));
          if (deletedFidSet.has(ep.fid)) {
            if (remainingVers.length > 0) {
              const primary = remainingVers[0];
              return {
                ...ep,
                fid: primary.fid,
                pickCode: primary.pickCode,
                fileName: primary.fileName,
                relPath: primary.relPath,
                quality: primary.quality,
                sizeBytes: primary.sizeBytes,
                versions: remainingVers,
              };
            }
            return null;
          }
          return { ...ep, versions: remainingVers };
        })
        .filter((e): e is NonNullable<typeof e> => Boolean(e));
      if (ct.episodes.length === 0) {
        store.cloudLibrary.splice(i, 1);
      }
    }
  }

  // 4. Reconcile store.library records
  let removedLibraryItems = 0;
  let updatedLibraryItems = 0;
  const targetIdSet = new Set(itemIds);

  if (params.removeRecord && !granularMode) {
    const before = store.library.length;
    store.library = store.library.filter((l) => !targetIdSet.has(l.id));
    removedLibraryItems = before - store.library.length;
  } else {
    for (const id of itemIds) {
      const idx = store.library.findIndex((l) => l.id === id);
      if (idx === -1) continue;
      const afterDetail = inspectLibraryItemFiles(store, id);
      if (!afterDetail) continue;
      if (afterDetail.files.length === 0 && (params.removeRecord || (deletedCloudCount > 0 && deletedStrmCount >= 0))) {
        store.library.splice(idx, 1);
        removedLibraryItems += 1;
      } else {
        const cur = store.library[idx];
        const nextCount = afterDetail.files.length;
        if (nextCount !== cur.file_count || afterDetail.totalSizeBytes > 0) {
          cur.file_count = nextCount;
          if (afterDetail.totalSizeBytes > 0) {
            cur.size_gb = Math.round((afterDetail.totalSizeBytes / 1024 ** 3) * 100) / 100;
          } else if (nextCount === 0) {
            cur.size_gb = 0;
          }
          const distinctEps = new Set(
            afterDetail.files
              .filter((f) => typeof f.episodeNumber === 'number' && f.episodeNumber > 0)
              .map((f) => `${f.seasonNumber ?? 1}-${f.episodeNumber}`)
          );
          if (cur.media_type === 'tv' && distinctEps.size > 0) {
            cur.have_eps = distinctEps.size;
          } else if (cur.media_type === 'movie') {
            cur.have_eps = nextCount > 0 ? 1 : 0;
          }
          cur.updated_at = Math.floor(Date.now() / 1000);
          updatedLibraryItems += 1;
        }
      }
    }
  }

  // 5. Optional Emby library refresh
  let embyRefreshed = false;
  if (
    params.triggerEmbyRefresh !== false &&
    store.cfg.emby_url.trim() &&
    store.secrets.emby_api_key.trim() &&
    (deletedCloudCount > 0 || deletedStrmCount > 0 || removedLibraryItems > 0)
  ) {
    const ref = await triggerEmbyRefreshReal({
      embyUrl: store.cfg.emby_url,
      apiKey: store.secrets.emby_api_key,
    });
    embyRefreshed = Boolean(ref.ok);
  }

  const summaryParts: string[] = [];
  if (deletedCloudCount > 0) summaryParts.push(`已删 115 云端 ${deletedCloudCount} 个文件`);
  if (deletedStrmCount > 0) summaryParts.push(`已删本地 STRM ${deletedStrmCount} 个文件`);
  if (removedLibraryItems > 0) summaryParts.push(`已移除 ${removedLibraryItems} 条媒体库记录`);
  if (updatedLibraryItems > 0) summaryParts.push(`已更新 ${updatedLibraryItems} 条片库计数`);
  if (embyRefreshed) summaryParts.push('已触发 Emby 刷新');

  const ok = errors.length === 0 || deletedCloudCount > 0 || deletedStrmCount > 0 || removedLibraryItems > 0;
  const msg =
    summaryParts.length > 0
      ? `${summaryParts.join('，')}${errors.length > 0 ? `（部分提示：${errors[0]}）` : ''}`
      : errors[0] || '未找到可删除的匹配文件（请先同步 115 索引或确认本地 STRM 目录）';

  store.addLog(errors.length > 0 && !ok ? 'WARN' : 'INFO', '媒体库管理', msg);
  store.persist();

  return {
    ok,
    deletedCloudCount,
    deletedStrmCount,
    removedLibraryItems,
    updatedLibraryItems,
    embyRefreshed,
    errors,
    msg,
  };
}

/**
 * Regenerates local .strm files for specific library item(s) directly from indexed 115 files.
 */
export async function regenerateLibraryItemStrmReal(
  store: LibraryManageStoreCtx,
  itemIds: string[],
  triggerEmbyRefresh = true
): Promise<{ ok: boolean; written: number; unchanged: number; skipped: number; embyRefreshed: boolean; msg: string }> {
  const ids = Array.from(new Set((itemIds || []).map((s) => String(s || '').trim()).filter(Boolean)));
  if (ids.length === 0) {
    return { ok: false, written: 0, unchanged: 0, skipped: 0, embyRefreshed: false, msg: '请选择需要重建 STRM 的影片' };
  }
  const strmRoot = getStrmRootResolved(store.cfg.strm_dir);
  const baseUrl = (store.cfg.strm_base_url || 'http://127.0.0.1:3000').trim();
  const secret = store.secrets.strm_sign_secret;
  const manifest = loadStrmManifest(strmRoot);
  let written = 0;
  let unchanged = 0;
  let skipped = 0;
  let manifestDirty = false;

  for (const id of ids) {
    const detail = inspectLibraryItemFiles(store, id);
    if (!detail) continue;
    for (const f of detail.files) {
      if (!f.pickCode) {
        skipped += 1;
        continue;
      }
      const strippedRel = stripLibraryRootPrefix(f.relPath, store.cfg.library_root_path);
      const segs = normSlash(strippedRel).split('/').filter(Boolean);
      const mediaFileName = segs.pop() || f.fileName;
      const res = writeStrmFile({
        strmRoot,
        baseUrl,
        secret,
        relativeSegments: segs,
        mediaFileName,
        pickCode: f.pickCode,
      });
      if (res.ok && res.strmPath) {
        if (res.changed) written += 1;
        else unchanged += 1;
        const rel = path.relative(strmRoot, res.strmPath).split(path.sep).join('/');
        manifest[rel] = {
          relPath: rel,
          fid: f.cloudFid || '',
          pickCode: f.pickCode,
          fileName: mediaFileName,
          syncedAt: Math.floor(Date.now() / 1000),
        };
        manifestDirty = true;
      } else {
        skipped += 1;
      }
    }
  }

  if (manifestDirty) {
    saveStrmManifest(strmRoot, manifest);
  }

  let embyRefreshed = false;
  if (triggerEmbyRefresh && written > 0 && store.cfg.emby_url.trim() && store.secrets.emby_api_key.trim()) {
    const ref = await triggerEmbyRefreshReal({
      embyUrl: store.cfg.emby_url,
      apiKey: store.secrets.emby_api_key,
    });
    embyRefreshed = Boolean(ref.ok);
  }

  const msg =
    written > 0 || unchanged > 0
      ? `STRM 重建完成：新增/更新 ${written} 个，已有未变 ${unchanged} 个${skipped > 0 ? `，无 115 pickcode 跳过 ${skipped} 个` : ''}${embyRefreshed ? '，已刷新 Emby' : ''}`
      : '未找到可用的 115 索引文件（请先执行一次 115 片库索引或 STRM 同步）';

  store.addLog('INFO', '媒体库管理', msg);
  return { ok: written > 0 || unchanged > 0, written, unchanged, skipped, embyRefreshed, msg };
}
