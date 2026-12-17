import { putShallowShareProbeSnapshot } from '../shareProbeCache.ts';
import { UA_115, UA_WEB } from './common.ts';
import { p115FetchJsonGuarded } from './p115Queue.ts';
import { parse115ShareUrl } from './p115Share.ts';

export function isValidCloudShareUrl(url: string): boolean {
  const raw = String(url || '').trim();
  if (!raw) return false;
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return false;
    const host = parsed.hostname.toLowerCase();
    const is115 =
      (host === '115.com' ||
        host.endsWith('.115.com') ||
        host === '115cdn.com' ||
        host.endsWith('.115cdn.com') ||
        host === 'anxia.com' ||
        host.endsWith('.anxia.com')) &&
      /\/(?:s|sw)\/[A-Za-z0-9]+/.test(parsed.pathname);
    const isAli =
      (host === 'alipan.com' ||
        host.endsWith('.alipan.com') ||
        host === 'aliyundrive.com' ||
        host.endsWith('.aliyundrive.com')) &&
      /\/s\/[A-Za-z0-9]+/.test(parsed.pathname);
    return is115 || isAli;
  } catch {
    return false;
  }
}

const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

function decodeBase32ToHex(b32: string): string {
  const clean = b32.toUpperCase().replace(/=+$/, '');
  if (clean.length !== 32) return '';
  let bits = 0;
  let value = 0;
  const bytes: number[] = [];
  for (let i = 0; i < clean.length; i += 1) {
    const idx = BASE32_ALPHABET.indexOf(clean[i]);
    if (idx < 0) return '';
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  if (bytes.length !== 20) return '';
  return bytes.map((b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * Extracts and normalizes the 40-char lowercase hex BTIH info_hash from a magnet URI.
 * Supports both 40-char hex and 32-char RFC4648 Base32 btih encodings.
 */
export function extractMagnetInfoHash(url: string): string {
  const raw = String(url || '').trim();
  if (!/^magnet:\?/i.test(raw)) return '';
  const m = raw.match(/(?:[?&]|^)xt=urn:btih:([a-zA-Z0-9]{32,40})(?:&|$)/i);
  if (!m) return '';
  const token = m[1];
  if (/^[0-9a-fA-F]{40}$/.test(token)) {
    return token.toLowerCase();
  }
  if (/^[A-Za-z2-7]{32}$/.test(token)) {
    return decodeBase32ToHex(token);
  }
  return '';
}

export function isValidMagnetUrl(url: string): boolean {
  return extractMagnetInfoHash(url).length === 40;
}

export function isValidTransferSourceUrl(url: string): boolean {
  return isValidCloudShareUrl(url) || isValidMagnetUrl(url);
}

function parseAliShareMetaFromUrl(url: string): { shareId: string; folderId: string; pwd: string } | null {
  try {
    const parsed = new URL(String(url || '').trim());
    const host = parsed.hostname.toLowerCase();
    if (
      host !== 'alipan.com' &&
      !host.endsWith('.alipan.com') &&
      host !== 'aliyundrive.com' &&
      !host.endsWith('.aliyundrive.com')
    ) {
      return null;
    }
    const m = parsed.pathname.match(/\/s\/([A-Za-z0-9_-]+)/i);
    if (!m) return null;
    const fm = parsed.pathname.match(/\/folder\/([A-Za-z0-9_-]+)/i);
    const pwd =
      parsed.searchParams.get('pwd') ||
      parsed.searchParams.get('password') ||
      parsed.searchParams.get('p') ||
      '';
    return {
      shareId: m[1],
      folderId: fm ? fm[1] : 'root',
      pwd: pwd.trim(),
    };
  } catch {
    const m = String(url || '').match(/(?:aliyundrive\.com|alipan\.com)\/s\/([A-Za-z0-9_-]+)/i);
    return m ? { shareId: m[1], folderId: 'root', pwd: '' } : null;
  }
}

/**
 * Directly checks whether a 115 or Aliyun Drive share link is alive AND has retrievable content.
 * Rejects non-cloud URLs (e.g. themoviedb.org) and empty/shell Aliyun shares (metadata exists but 0 retrievable items) as dead.
 */
export async function verifyShareLinkAliveReal(params: {
  url: string;
  pw?: string;
  cloud?: '115' | 'aliyun';
  cookie115?: string;
  pansouUrl?: string;
}): Promise<{
  status: 'ok' | 'dead' | 'unknown';
  msg: string;
  shareTitle?: string;
}> {
  const rawUrl = String(params.url || '').trim();
  if (!rawUrl || !isValidCloudShareUrl(rawUrl)) {
    return { status: 'dead', msg: '非有效 115/阿里云盘分享链接' };
  }

  const is115 =
    /(?:115\.com|115cdn\.com|anxia\.com)\/(?:s|sw)\//i.test(rawUrl) || params.cloud === '115';
  const aliMeta = parseAliShareMetaFromUrl(rawUrl);

  // 1. Aliyun Drive deep liveness probe: anonymous metadata -> share_token -> list_by_share / get_by_share
  if (aliMeta) {
    const aliShareId = aliMeta.shareId;
    const effectivePwd = (params.pw || aliMeta.pwd || '').trim();
    const aliDeadRe =
      /ShareLink\.(Cancelled|Expired|Forbidden|NotFound)|NotFound\.ShareLink|NotFound\.File|ShareLinkTokenInvalid|cancelled|expired|not\s*found/i;
    const aliHeaders = {
      'Content-Type': 'application/json',
      'User-Agent': UA_WEB,
      Referer: 'https://www.alipan.com/',
      Origin: 'https://www.alipan.com',
    };

    try {
      const resp = await fetch(
        `https://api.alipan.com/adrive/v3/share_link/get_share_by_anonymous?share_id=${encodeURIComponent(aliShareId)}`,
        {
          method: 'POST',
          headers: aliHeaders,
          body: JSON.stringify({ share_id: aliShareId }),
          signal: AbortSignal.timeout(10000),
        }
      );
      const json = (await resp.json().catch(() => null)) as {
        share_name?: string;
        display_name?: string;
        expiration?: string;
        file_count?: number;
        has_pwd?: boolean;
        file_infos?: Array<{ file_id?: string; file_name?: string; name?: string; type?: string }>;
        code?: string;
        message?: string;
      } | null;

      if (!resp.ok || !json || !(json.share_name || json.display_name)) {
        const code = String(json?.code || '');
        const msgText = String(json?.message || '');
        if (resp.status === 404 || aliDeadRe.test(`${code} ${msgText}`)) {
          return {
            status: 'dead',
            msg: msgText ? `阿里云盘链接失效：${msgText}` : '阿里云盘分享已取消或过期',
          };
        }
        return { status: 'unknown', msg: msgText || `阿里云盘验活暂不可达 (HTTP ${resp.status})` };
      }

      const shareTitle = String(json.share_name || json.display_name || '').trim();
      if (json.expiration) {
        const expMs = Date.parse(json.expiration);
        if (Number.isFinite(expMs) && expMs < Date.now()) {
          return { status: 'dead', msg: '阿里云盘分享已过期', shareTitle };
        }
      }

      const fileCount = typeof json.file_count === 'number' ? json.file_count : undefined;
      const fileInfos = Array.isArray(json.file_infos) ? json.file_infos : [];
      if (fileCount === 0 && fileInfos.length === 0) {
        return { status: 'dead', msg: '阿里云盘分享为空（0 个文件）', shareTitle };
      }

      if (json.has_pwd && !effectivePwd) {
        return {
          status: 'unknown',
          msg: '阿里云盘分享需要提取码，无法校验内部内容',
          shareTitle,
        };
      }

      // Step 2: Acquire share_token so we can verify actual retrievable content (catching empty/shell shares like epcsD3hwboz)
      const tokResp = await fetch('https://api.alipan.com/v2/share_link/get_share_token', {
        method: 'POST',
        headers: aliHeaders,
        body: JSON.stringify({
          share_id: aliShareId,
          share_pwd: effectivePwd,
        }),
        signal: AbortSignal.timeout(10000),
      });
      const tokJson = (await tokResp.json().catch(() => null)) as {
        share_token?: string;
        code?: string;
        message?: string;
      } | null;

      if (!tokResp.ok || !tokJson?.share_token) {
        const tCode = String(tokJson?.code || '');
        const tMsg = String(tokJson?.message || '');
        if (tokResp.status === 429 || /TooManyRequests|RateLimit/i.test(`${tCode} ${tMsg}`)) {
          return { status: 'unknown', msg: '阿里云盘验活触发频率限制，稍后重试', shareTitle };
        }
        if (/InvalidParameter\.SharePwd|ShareLink\.Pwd/i.test(`${tCode} ${tMsg}`)) {
          return {
            status: 'unknown',
            msg: effectivePwd ? '阿里云盘提取码错误，无法校验内容' : '阿里云盘分享需要提取码，无法校验内容',
            shareTitle,
          };
        }
        if (tokResp.status === 404 || aliDeadRe.test(`${tCode} ${tMsg}`)) {
          return {
            status: 'dead',
            msg: tMsg ? `阿里云盘分享已失效：${tMsg}` : '阿里云盘分享已取消或失效',
            shareTitle,
          };
        }
        return { status: 'unknown', msg: tMsg || `阿里云盘获取分享令牌失败 (HTTP ${tokResp.status})`, shareTitle };
      }

      const shareToken = tokJson.share_token;
      const listResp = await fetch('https://api.alipan.com/adrive/v2/file/list_by_share', {
        method: 'POST',
        headers: {
          ...aliHeaders,
          'x-share-token': shareToken,
        },
        body: JSON.stringify({
          share_id: aliShareId,
          parent_file_id: aliMeta.folderId || 'root',
          limit: 20,
          order_by: 'name',
          order_direction: 'ASC',
        }),
        signal: AbortSignal.timeout(10000),
      });
      const listJson = (await listResp.json().catch(() => null)) as {
        items?: Array<{
          file_id?: string;
          name?: string;
          type?: string;
          size?: number;
          content_hash?: string;
        }>;
        next_marker?: string;
        code?: string;
        message?: string;
      } | null;

      if (listResp.status === 429 || /TooManyRequests|RateLimit/i.test(`${listJson?.code || ''} ${listJson?.message || ''}`)) {
        return { status: 'unknown', msg: '阿里云盘验活触发频率限制，稍后重试', shareTitle };
      }

      if (listResp.ok && Array.isArray(listJson?.items) && listJson.items.length > 0) {
        const topEntries = listJson.items
          .filter((it) => Boolean(it?.file_id && it?.name))
          .map((it) => ({
            fid: String(it.file_id || ''),
            cid: aliMeta.folderId || 'root',
            name: String(it.name || '').trim(),
            isDir: it.type === 'folder',
            size: Number(it.size || 0),
            sha1: it.content_hash ? String(it.content_hash).toUpperCase() : undefined,
          }));
        putShallowShareProbeSnapshot({
          cloud: 'aliyun',
          url: rawUrl,
          shareTitle,
          topEntries,
          truncated: Boolean(listJson.next_marker),
        });
        return {
          status: 'ok',
          msg: '阿里云盘链接有效（已核验内容可读取）',
          shareTitle,
        };
      }

      // Step 3: Single-file share / direct-file fallback via file_infos or /folder/<id> using get_by_share
      const candidateFileIds = new Set<string>();
      for (const fi of fileInfos) {
        const fid = String(fi?.file_id || '').trim();
        if (fid) candidateFileIds.add(fid);
      }
      if (aliMeta.folderId && aliMeta.folderId !== 'root') {
        candidateFileIds.add(aliMeta.folderId);
      }

      for (const fid of candidateFileIds) {
        const getResp = await fetch('https://api.alipan.com/adrive/v2/file/get_by_share', {
          method: 'POST',
          headers: {
            ...aliHeaders,
            'x-share-token': shareToken,
          },
          body: JSON.stringify({
            share_id: aliShareId,
            file_id: fid,
          }),
          signal: AbortSignal.timeout(10000),
        });
        const getJson = (await getResp.json().catch(() => null)) as {
          file_id?: string;
          name?: string;
          type?: string;
          size?: number;
          content_hash?: string;
          trashed?: boolean;
          status?: string;
        } | null;
        if (getResp.ok && getJson?.file_id && getJson?.name && !getJson.trashed && getJson.status !== 'deleted') {
          // If it's a folder, we already confirmed list_by_share(folderId) was empty, so only accept actual files!
          if (getJson.type === 'file') {
            putShallowShareProbeSnapshot({
              cloud: 'aliyun',
              url: rawUrl,
              shareTitle: shareTitle || getJson.name,
              topEntries: [
                {
                  fid: String(getJson.file_id),
                  cid: aliMeta.folderId || 'root',
                  name: String(getJson.name).trim(),
                  isDir: false,
                  size: Number(getJson.size || 0),
                  sha1: getJson.content_hash ? String(getJson.content_hash).toUpperCase() : undefined,
                },
              ],
              truncated: false,
            });
            return {
              status: 'ok',
              msg: '阿里云盘单文件分享有效（已核验文件可读取）',
              shareTitle: shareTitle || getJson.name,
            };
          }
        }
      }

      if (!listResp.ok && listResp.status >= 500) {
        return { status: 'unknown', msg: `阿里云盘列表接口暂不可达 (HTTP ${listResp.status})`, shareTitle };
      }

      // Metadata exists, share_token works, yet BOTH list_by_share and file_infos/get_by_share yield 0 retrievable items!
      return {
        status: 'dead',
        msg:
          fileCount && fileCount > 0
            ? '阿里云盘空壳/失效分享（元信息存在但内容列表为空，无法转存）'
            : '阿里云盘分享内容为空（无任何可读取文件）',
        shareTitle,
      };
    } catch (err) {
      return { status: 'unknown', msg: `阿里云盘验活超时：${(err as Error).message}` };
    }
  }

  // 2. 115 Share snap read-only probe
  if (is115) {
    const parsed115 = parse115ShareUrl(rawUrl);
    if (!parsed115) {
      return { status: 'dead', msg: '115 分享链接格式无效' };
    }
    const receiveCode = (params.pw || parsed115.pw || '').trim();
    const qs = new URLSearchParams({
      share_code: parsed115.code,
      receive_code: receiveCode,
      offset: '0',
      limit: '25',
      cid: '',
    });
    const headers: Record<string, string> = {
      'User-Agent': UA_115,
      Referer: 'https://115.com/',
      Accept: 'application/json, text/plain, */*',
    };
    if (params.cookie115?.trim()) {
      headers.Cookie = params.cookie115.trim();
    }

    const req = await p115FetchJsonGuarded<{
      state?: boolean;
      errno?: number;
      error?: string;
      data?: {
        count?: number;
        shareinfo?: { share_title?: string; share_state?: number };
        list?: Array<{
          fid?: string | number;
          cid?: string | number;
          n?: string;
          s?: number;
          sha?: string;
        }>;
      };
    }>(
      `https://webapi.115.com/share/snap?${qs.toString()}`,
      {
        method: 'GET',
        headers,
        signal: AbortSignal.timeout(10000),
      },
      { minGapMs: 450 }
    );

    if (!req.ok) {
      return {
        status: 'unknown',
        msg: req.rateLimited ? '115 频率保护冷却中，稍后再验活' : `115 验活暂不可达：${req.error}`,
      };
    }

    const json = req.json;
    if (json?.state === true) {
      const cnt = Number(json.data?.count || 0);
      const title = String(json.data?.shareinfo?.share_title || '');
      const list = Array.isArray(json.data?.list) ? json.data!.list! : [];
      if (list.length > 0) {
        const topEntries = list
          .map((row) => {
            const name = String(row.n || '').trim();
            const fid = String(row.fid || '').trim();
            const rowCid = String(row.cid || '').trim();
            const isDir = !fid || fid === '0';
            return {
              fid: isDir ? rowCid : fid,
              cid: isDir ? rowCid : '0',
              name,
              isDir,
              size: Number(row.s || 0),
              sha1: row.sha ? String(row.sha).toUpperCase() : undefined,
            };
          })
          .filter((e) => Boolean(e.name && e.fid));
        if (topEntries.length > 0) {
          putShallowShareProbeSnapshot({
            cloud: '115',
            url: rawUrl,
            shareTitle: title || (topEntries.length === 1 && topEntries[0].isDir ? topEntries[0].name : ''),
            topEntries,
            truncated: cnt > topEntries.length,
          });
        }
      }
      return {
        status: 'ok',
        msg: cnt > 0 ? `115 分享有效（共 ${cnt} 项）` : '115 分享链接有效',
        shareTitle: title,
      };
    }

    const errText = String(json?.error || '');
    const errno = Number(json?.errno || 0);
    if (
      /已取消|已过期|已删除|违规|不存在|失效|关闭|审核未通过|分享链接无效|访问码错误|提取码/i.test(errText) ||
      errno === 4100012 ||
      errno === 4100013 ||
      errno === 4100014 ||
      errno === 4100018 ||
      errno === 4100020 ||
      errno === 4100024
    ) {
      return { status: 'dead', msg: errText || `115 分享已失效 (errno=${errno})` };
    }
    if (/请输入访问码|访问码/.test(errText) && !receiveCode) {
      return { status: 'unknown', msg: '需要提取码才能验活' };
    }
    return { status: 'unknown', msg: errText || '115 验活状态未知' };
  }

  return { status: 'unknown', msg: '暂不支持该网盘类型验活' };
}
