import { UA_115 } from './common.ts';
import { p115FetchJsonGuarded } from './p115Queue.ts';

// ============================================================================
// 3. 115 Netdisk Real File / Folder / Share Receive / Rename / Move Driver
// ============================================================================
export function parse115ShareUrl(url: string): { code: string; pw: string } | null {
  const m = String(url || '').match(/\/(?:s|sw)\/([A-Za-z0-9]+)/);
  if (!m) return null;
  const m2 = String(url || '').match(/(?:password|pwd|p)=([A-Za-z0-9]+)/i);
  return { code: m[1], pw: m2 ? m2[1] : '' };
}

/**
 * Read-only recursive inspection of a 115 share link via webapi.115.com/share/snap
 * (no transfer / no cloud write) to discover the real share title and internal folders/videos.
 */
export async function inspect115ShareReal(params: {
  shareUrl: string;
  sharePw?: string;
  cookie115?: string;
  maxFiles?: number;
  maxDepth?: number;
}): Promise<{
  ok: boolean;
  shareTitle: string;
  files: Array<{
    fid: string;
    cid: string;
    name: string;
    size: number;
    sha1?: string;
    relFolders: string[];
    parentHint: string;
  }>;
  rateLimited?: boolean;
  error?: string;
}> {
  const parsed = parse115ShareUrl(params.shareUrl);
  if (!parsed) {
    return { ok: false, shareTitle: '', files: [], error: '115 分享链接格式无效' };
  }
  const receiveCode = (params.sharePw || parsed.pw || '').trim();
  const maxFiles = params.maxFiles ?? 400;
  const maxDepth = params.maxDepth ?? 3;
  const headers: Record<string, string> = {
    'User-Agent': UA_115,
    Referer: 'https://115.com/',
    Accept: 'application/json, text/plain, */*',
  };
  if (params.cookie115?.trim()) {
    headers.Cookie = params.cookie115.trim();
  }

  let shareTitle = '';
  let rateLimited = false;
  let lastError = '';
  const files: Array<{
    fid: string;
    cid: string;
    name: string;
    size: number;
    sha1?: string;
    relFolders: string[];
    parentHint: string;
  }> = [];

  const VIDEO_EXT = /\.(?:mkv|mp4|avi|mov|wmv|flv|ts|m2ts|rmvb|iso|webm)$/i;
  let apiCalls = 0;
  const MAX_SNAP_CALLS = 18;

  const walk = async (cid: string, relFolders: string[], depth: number): Promise<void> => {
    if (depth > maxDepth || files.length >= maxFiles || apiCalls >= MAX_SNAP_CALLS || rateLimited) return;
    apiCalls += 1;
    const qs = new URLSearchParams({
      share_code: parsed.code,
      receive_code: receiveCode,
      offset: '0',
      limit: '120',
      cid,
    });
    const req = await p115FetchJsonGuarded<{
      state?: boolean;
      errno?: number;
      error?: string;
      data?: {
        shareinfo?: { share_title?: string };
        list?: Array<{
          fid?: string | number;
          cid?: string | number;
          n?: string;
          s?: number;
          sha?: string;
          pc?: string;
        }>;
      };
    }>(
      `https://webapi.115.com/share/snap?${qs.toString()}`,
      { method: 'GET', headers, signal: AbortSignal.timeout(12000) },
      { minGapMs: 420 }
    );

    if (!req.ok) {
      if (req.rateLimited) rateLimited = true;
      lastError = req.error || '115 分享目录读取失败';
      return;
    }
    const json = req.json;
    if (!json?.state) {
      lastError = String(json?.error || `115 分享无效 (errno=${json?.errno ?? 'unknown'})`);
      return;
    }
    if (!shareTitle && json.data?.shareinfo?.share_title) {
      shareTitle = String(json.data.shareinfo.share_title).trim();
    }
    const list = Array.isArray(json.data?.list) ? json.data!.list! : [];
    const subDirs: Array<{ cid: string; name: string }> = [];
    for (const row of list) {
      const name = String(row.n || '').trim();
      if (!name) continue;
      const fid = String(row.fid || '').trim();
      const rowCid = String(row.cid || '').trim();
      // In 115 share/snap: folders have no fid (or fid === '') and cid is the folder's own id
      const isDir = !fid || fid === '0';
      if (isDir) {
        if (rowCid && rowCid !== cid) {
          subDirs.push({ cid: rowCid, name });
        }
      } else if (VIDEO_EXT.test(name)) {
        files.push({
          fid,
          cid: cid || '0',
          name,
          size: Number(row.s || 0),
          sha1: row.sha ? String(row.sha).toUpperCase() : undefined,
          relFolders,
          parentHint: relFolders.join(' '),
        });
        if (files.length >= maxFiles) break;
      }
    }
    if (!shareTitle && subDirs.length === 1 && depth === 0) {
      shareTitle = subDirs[0].name;
    }
    for (const dir of subDirs.slice(0, 24)) {
      if (files.length >= maxFiles || apiCalls >= MAX_SNAP_CALLS || rateLimited) break;
      await walk(dir.cid, [...relFolders, dir.name], depth + 1);
    }
  };

  await walk('', [], 0);
  if (files.length === 0 && lastError) {
    return { ok: false, shareTitle, files: [], rateLimited, error: lastError };
  }
  return { ok: true, shareTitle, files };
}
