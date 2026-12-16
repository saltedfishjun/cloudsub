import type { PanSouItem } from '../../types/cloudsub.ts';
import { parseQualityProfile } from '../../lib/qualityProfile.ts';
import { tmdbFetch } from '../tmdbHttp.ts';
import { sleep, UA_WEB } from './common.ts';
import { extractMagnetInfoHash, isValidMagnetUrl } from './share.ts';
import { validateServiceUrl } from './urlSafety.ts';

// ============================================================================
// Mikan Project (蜜柑计划) Anime RSS / HTML Search Driver -> 115 Cloud Download
// ============================================================================

export const MIKAN_DEFAULT_BASE_URL = 'https://mikanani.me';
export const MIKAN_DEFAULT_MAX_RESULTS = 20;

const MIKAN_REQUEST_TIMEOUT_MS = 15_000;
const MIKAN_RETRY_DELAY_MS = 600;
const MIKAN_CACHE_TTL_MS = 5 * 60 * 1000;
const MIKAN_CACHE_MAX = 120;

/**
 * Standard public anime trackers embedded on Mikan episode pages.
 * 115 Cloud Download primarily keys torrents by info_hash (btih), and trackers
 * serve as fallback peer discovery for cold / uncached torrents.
 */
export const MIKAN_DEFAULT_TRACKERS: readonly string[] = [
  'http://t.nyaatracker.com/announce',
  'http://tracker.kamigami.org:2710/announce',
  'http://share.camoe.cn:8080/announce',
  'http://opentracker.acgnx.se/announce',
  'http://anidex.moe:6969/announce',
  'http://t.acg.gg:6699/announce',
  'https://tr.bangumi.moe:9696/announce',
  'udp://tracker.opentrackr.org:1337/announce',
  'udp://open.stealth.si:80/announce',
];

const mikanSearchCache = new Map<string, { items: PanSouItem[]; cachedAt: number }>();

export function clearMikanSearchCache(): void {
  mikanSearchCache.clear();
}

export function decodeXmlEntities(raw: string): string {
  if (!raw) return '';
  let s = String(raw).trim();
  // Strip XML CDATA wrappers if present
  if (s.startsWith('<![CDATA[') && s.endsWith(']]>')) {
    s = s.slice(9, -3);
  }
  return s
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&#x([0-9a-fA-F]+);/g, (_m, hex) => {
      const code = parseInt(hex, 16);
      return Number.isFinite(code) ? String.fromCodePoint(code) : '';
    })
    .replace(/&#(\d+);/g, (_m, dec) => {
      const code = parseInt(dec, 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : '';
    })
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .trim();
}

/**
 * Extracts a 40-char lowercase hex BTIH info_hash from a Mikan episode URL,
 * torrent enclosure URL, raw hash string, or magnet link.
 */
export function extractMikanInfoHash(raw: string): string {
  const s = String(raw || '').trim();
  if (!s) return '';
  if (/^magnet:\?/i.test(s)) {
    return extractMagnetInfoHash(s);
  }
  const epMatch = s.match(/\/Home\/Episode\/([0-9a-fA-F]{40})(?:[/?#]|$)/i);
  if (epMatch) return epMatch[1].toLowerCase();
  const torMatch = s.match(/\/Download\/[^/]+\/([0-9a-fA-F]{40})\.torrent(?:[?#]|$)/i);
  if (torMatch) return torMatch[1].toLowerCase();
  if (/^[0-9a-fA-F]{40}$/.test(s)) return s.toLowerCase();
  return '';
}

/**
 * Constructs a canonical magnet URI from a 40-char hex BTIH info_hash.
 * Single-request RSS construction avoids N+1 Episode HTML fetches while remaining
 * 100% compatible with 115 Cloud Download (which indexes by info_hash).
 */
export function buildMikanMagnet(infoHash: string, displayName?: string): string {
  const hash = extractMikanInfoHash(infoHash);
  if (!hash) return '';
  const parts = [`xt=urn:btih:${hash}`];
  const cleanName = String(displayName || '').trim();
  if (cleanName) {
    parts.push(`dn=${encodeURIComponent(cleanName.slice(0, 180))}`);
  }
  for (const tr of MIKAN_DEFAULT_TRACKERS) {
    parts.push(`tr=${encodeURIComponent(tr)}`);
  }
  return `magnet:?${parts.join('&')}`;
}

/**
 * Parses file size in GB from byte length or text tags such as `[7.6GB]`, `512.4 MB`, `1.2 GiB`.
 */
export function parseMikanSizeGb(rawText?: string, contentLengthBytes?: number): number | undefined {
  if (typeof contentLengthBytes === 'number' && Number.isFinite(contentLengthBytes) && contentLengthBytes > 0) {
    return Math.round((contentLengthBytes / (1024 * 1024 * 1024)) * 100) / 100;
  }
  const text = String(rawText || '');
  if (!text) return undefined;
  const m = text.match(/(\d+(?:\.\d+)?)\s*(TB|TiB|GB|GiB|MB|MiB|KB|KiB)\b/i);
  if (!m) return undefined;
  const val = Number(m[1]);
  if (!Number.isFinite(val) || val <= 0) return undefined;
  const unit = m[2].toUpperCase();
  let gb = 0;
  if (unit === 'TB' || unit === 'TIB') gb = val * 1024;
  else if (unit === 'GB' || unit === 'GIB') gb = val;
  else if (unit === 'MB' || unit === 'MIB') gb = val / 1024;
  else if (unit === 'KB' || unit === 'KIB') gb = val / (1024 * 1024);
  if (gb <= 0) return undefined;
  return Math.round(gb * 100) / 100;
}

/**
 * Extracts normalized quality/source tags compatible with CloudSub's `parseQualityProfile`
 * and candidate UI display.
 */
export function extractMikanQualityTags(title: string): string[] {
  const tags: string[] = ['Mikan'];
  const prof = parseQualityProfile(title);

  if (prof.resolution === '8k') tags.push('8K');
  else if (prof.resolution === '4k') tags.push('4K');
  else if (prof.resolution === '1080p') tags.push('1080P');
  else if (prof.resolution === '720p') tags.push('720P');

  if (prof.source === 'remux') tags.push('REMUX');
  else if (prof.source === 'bdmv') tags.push('BDMV');
  else if (prof.source === 'bluray') tags.push(/bdrip/i.test(title) ? 'BDRip' : 'BluRay');
  else if (prof.source === 'webdl') tags.push('WEB-DL');
  else if (prof.source === 'webrip') tags.push('WebRip');

  if (prof.hasDolbyVision) tags.push('DOVI');
  if (prof.hasHdr) tags.push('HDR');
  if (prof.has60fps) tags.push('60FPS');
  if (/HEVC|H\.?265|x265/i.test(title)) tags.push('HEVC');
  if (/10[\s-]?bit/i.test(title)) tags.push('10bit');

  return tags;
}

function formatMikanDatetime(rawDate?: string): string {
  const s = String(rawDate || '').trim();
  if (!s) return '';
  const ts = Date.parse(s);
  if (Number.isFinite(ts) && ts > 0) {
    const d = new Date(ts);
    const yyyy = d.getFullYear();
    const mm = String(d.getMonth() + 1).padStart(2, '0');
    const dd = String(d.getDate()).padStart(2, '0');
    const hh = String(d.getHours()).padStart(2, '0');
    const mi = String(d.getMinutes()).padStart(2, '0');
    return `${yyyy}-${mm}-${dd} ${hh}:${mi}`;
  }
  return s.slice(0, 16);
}

function readXmlTag(block: string, tagName: string): string {
  const re = new RegExp(`<${tagName}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${tagName}>`, 'i');
  const m = block.match(re);
  return m ? decodeXmlEntities(m[1]) : '';
}

/**
 * Pure zero-dependency RSS 2.0 XML parser for Mikan `/RSS/Search?searchstr=...`.
 * Deduplicates by normalized BTIH info_hash and produces `PanSouItem`-compatible candidates
 * targeting 115 Cloud Download (`cloud: '115'`, `source: 'mikan'`, `url: 'magnet:?...'`).
 */
export function parseMikanRssXml(xml: string, kw: string, limit = MIKAN_DEFAULT_MAX_RESULTS): PanSouItem[] {
  const rawXml = String(xml || '');
  if (!rawXml || !/<item[\s>]/i.test(rawXml)) return [];

  const maxItems = Math.max(1, Math.min(60, Math.floor(limit || MIKAN_DEFAULT_MAX_RESULTS)));
  const items: PanSouItem[] = [];
  const seenHashes = new Set<string>();

  const itemRegex = /<item\b[^>]*>([\s\S]*?)<\/item>/gi;
  let match: RegExpExecArray | null;
  while ((match = itemRegex.exec(rawXml)) !== null) {
    if (items.length >= maxItems) break;
    const block = match[1];

    const title = readXmlTag(block, 'title');
    const description = readXmlTag(block, 'description');
    const link = readXmlTag(block, 'link');
    const guid = readXmlTag(block, 'guid');

    // <enclosure type="application/x-bittorrent" length="..." url="https://mikanani.me/Download/YYYYMMDD/<hash>.torrent"/>
    const encMatch = block.match(/<enclosure\b([^>]*)\/?>/i);
    const encAttrs = encMatch ? encMatch[1] : '';
    const encUrlMatch = encAttrs.match(/\burl=["']([^"']+)["']/i);
    const encLenMatch = encAttrs.match(/\blength=["'](\d+)["']/i);
    const enclosureUrl = encUrlMatch ? decodeXmlEntities(encUrlMatch[1]) : '';

    // <torrent xmlns="..."><contentLength>...</contentLength><pubDate>...</pubDate></torrent>
    const contentLenStr = readXmlTag(block, 'contentLength') || (encLenMatch ? encLenMatch[1] : '');
    const contentLengthBytes = /^\d+$/.test(contentLenStr) ? Number(contentLenStr) : undefined;
    const pubDate = readXmlTag(block, 'pubDate');

    const infoHash =
      extractMikanInfoHash(link) ||
      extractMikanInfoHash(enclosureUrl) ||
      extractMikanInfoHash(guid) ||
      extractMikanInfoHash(description);

    if (!infoHash || seenHashes.has(infoHash)) continue;
    seenHashes.add(infoHash);

    const note = (title || description || kw || '').trim();
    if (!note) continue;

    const magnet = buildMikanMagnet(infoHash, note);
    if (!isValidMagnetUrl(magnet)) continue;

    const sizeGb = parseMikanSizeGb(`${description} ${title}`, contentLengthBytes);
    const datetime = formatMikanDatetime(pubDate);
    const tags = extractMikanQualityTags(note);

    items.push({
      id: `mk_${infoHash.slice(0, 12)}`,
      cloud: '115',
      source: 'mikan',
      link_type: 'magnet',
      url: magnet,
      pw: '',
      note,
      datetime,
      valid: 'ok',
      vmsg: 'Mikan 磁力源（115 云下载）',
      score: 0.78,
      size_gb: sizeGb,
      tags,
    });
  }

  return items;
}

/**
 * Pure zero-dependency HTML fallback parser for Mikan `/Home/Search?searchstr=...`.
 * Extracts magnet links directly from `data-clipboard-text="magnet:..."` rows.
 */
export function parseMikanHtmlSearch(html: string, kw: string, limit = MIKAN_DEFAULT_MAX_RESULTS): PanSouItem[] {
  const rawHtml = String(html || '');
  if (!rawHtml || !/magnet:\?xt=urn:btih:/i.test(rawHtml)) return [];

  const maxItems = Math.max(1, Math.min(60, Math.floor(limit || MIKAN_DEFAULT_MAX_RESULTS)));
  const items: PanSouItem[] = [];
  const seenHashes = new Set<string>();

  const rowRegex = /<tr\b[^>]*>([\s\S]*?)<\/tr>/gi;
  let match: RegExpExecArray | null;
  while ((match = rowRegex.exec(rawHtml)) !== null) {
    if (items.length >= maxItems) break;
    const row = match[1];
    const magnetMatch = row.match(/data-clipboard-text=["'](magnet:\?[^"']+)["']/i);
    if (!magnetMatch) continue;

    const rawMagnet = decodeXmlEntities(magnetMatch[1]);
    const infoHash = extractMagnetInfoHash(rawMagnet);
    if (!infoHash || seenHashes.has(infoHash)) continue;
    seenHashes.add(infoHash);

    const titleLinkMatch =
      row.match(/<a[^>]*class=["'][^"']*magnet-link-wrap[^"']*["'][^>]*>([\s\S]*?)<\/a>/i) ||
      row.match(/<a[^>]*href=["']\/Home\/Episode\/[0-9a-fA-F]{40}["'][^>]*>([\s\S]*?)<\/a>/i);
    const rawTitle = titleLinkMatch ? titleLinkMatch[1].replace(/<[^>]+>/g, '') : '';
    const note = decodeXmlEntities(rawTitle) || kw;
    if (!note) continue;

    const tdMatches = Array.from(row.matchAll(/<td\b[^>]*>([\s\S]*?)<\/td>/gi)).map((m) =>
      decodeXmlEntities(m[1].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim())
    );
    const sizeText = tdMatches.find((t) => /^\d+(?:\.\d+)?\s*(?:TB|TiB|GB|GiB|MB|MiB|KB|KiB)$/i.test(t)) || row;
    const dateText =
      tdMatches.find((t) => /^\d{4}[/-]\d{2}[/-]\d{2}(?:\s+\d{2}:\d{2})?/.test(t)) || '';

    items.push({
      id: `mk_${infoHash.slice(0, 12)}`,
      cloud: '115',
      source: 'mikan',
      link_type: 'magnet',
      url: rawMagnet,
      pw: '',
      note,
      datetime: formatMikanDatetime(dateText),
      valid: 'ok',
      vmsg: 'Mikan 磁力源（115 云下载）',
      score: 0.78,
      size_gb: parseMikanSizeGb(sizeText),
      tags: extractMikanQualityTags(note),
    });
  }

  return items;
}

async function fetchTextWithRetry(params: {
  url: string;
  proxyUrl?: string;
  accept: string;
  timeoutMs?: number;
  maxAttempts?: number;
}): Promise<{ ok: boolean; status: number; text: string; error?: string }> {
  const timeoutMs = params.timeoutMs ?? MIKAN_REQUEST_TIMEOUT_MS;
  const maxAttempts = Math.max(1, Math.min(3, Math.floor(params.maxAttempts ?? 2)));
  const proxy = String(params.proxyUrl || '').trim();
  const headers: Record<string, string> = {
    'User-Agent': UA_WEB,
    Accept: params.accept,
    'Accept-Language': 'zh-CN,zh;q=0.9,ja;q=0.8,en;q=0.7',
  };

  let lastError = '';
  let lastStatus = 0;

  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    if (attempt > 0) {
      await sleep(MIKAN_RETRY_DELAY_MS);
    }
    try {
      const resp = proxy
        ? await tmdbFetch(params.url, { method: 'GET', headers, timeoutMs }, proxy)
        : await fetch(params.url, {
            method: 'GET',
            headers,
            signal: AbortSignal.timeout(timeoutMs),
          });
      lastStatus = resp.status;
      if (resp.ok) {
        const text = await resp.text();
        return { ok: true, status: resp.status, text };
      }
      lastError = `Mikan HTTP ${resp.status}`;
      // Retry only on transient 5xx or 429
      if (resp.status < 500 && resp.status !== 429) {
        return { ok: false, status: resp.status, text: '', error: lastError };
      }
    } catch (err) {
      lastError = (err as Error)?.message || String(err);
    }
  }

  return { ok: false, status: lastStatus, text: '', error: lastError || 'Mikan 请求失败' };
}

/**
 * Searches Mikan Project (蜜柑计划) via `/RSS/Search?searchstr=<kw>` (with optional HTML fallback),
 * featuring 15s timeout, 1 retry, short keyword cache, and optional HTTP proxy support.
 */
export async function searchMikanReal(params: {
  baseUrl?: string;
  kw: string;
  limit?: number;
  proxyUrl?: string;
  forceRefresh?: boolean;
  timeoutMs?: number;
  maxAttempts?: number;
}): Promise<{ ok: boolean; items: PanSouItem[]; fromCache?: boolean; error?: string }> {
  const kw = String(params.kw || '').trim();
  if (!kw) {
    return { ok: false, items: [], error: '搜索关键词不能为空' };
  }
  const base = (params.baseUrl || MIKAN_DEFAULT_BASE_URL).trim().replace(/\/+$/, '');
  const chk = validateServiceUrl(base, { allowLan: true });
  if (!chk.ok) {
    return { ok: false, items: [], error: `Mikan 地址无效：${chk.reason}` };
  }

  const limit = Math.max(1, Math.min(60, Math.floor(params.limit || MIKAN_DEFAULT_MAX_RESULTS)));
  const proxyUrl = String(params.proxyUrl || '').trim();
  const cacheKey = `${base}|${proxyUrl}|${kw.toLowerCase()}`;
  const now = Date.now();

  if (!params.forceRefresh) {
    const cached = mikanSearchCache.get(cacheKey);
    if (cached && now - cached.cachedAt < MIKAN_CACHE_TTL_MS) {
      return { ok: true, items: cached.items.slice(0, limit), fromCache: true };
    }
  }

  const rssUrl = `${base}/RSS/Search?searchstr=${encodeURIComponent(kw)}`;
  const rssRes = await fetchTextWithRetry({
    url: rssUrl,
    proxyUrl,
    accept: 'application/rss+xml, application/xml, text/xml;q=0.9, */*;q=0.8',
    timeoutMs: params.timeoutMs,
    maxAttempts: params.maxAttempts,
  });

  if (rssRes.ok) {
    const parsedRss = parseMikanRssXml(rssRes.text, kw, 60);
    // If endpoint returned valid RSS XML (even with 0 items), trust it and cache briefly
    if (/<rss[\s>]|<channel[\s>]/i.test(rssRes.text)) {
      if (mikanSearchCache.size >= MIKAN_CACHE_MAX) {
        const oldestKey = mikanSearchCache.keys().next().value;
        if (oldestKey) mikanSearchCache.delete(oldestKey);
      }
      mikanSearchCache.set(cacheKey, { items: parsedRss, cachedAt: now });
      return { ok: true, items: parsedRss.slice(0, limit) };
    }
    // Some mirror/proxy endpoints may return HTML directly
    const parsedHtml = parseMikanHtmlSearch(rssRes.text, kw, 60);
    if (parsedHtml.length > 0) {
      if (mikanSearchCache.size >= MIKAN_CACHE_MAX) {
        const oldestKey = mikanSearchCache.keys().next().value;
        if (oldestKey) mikanSearchCache.delete(oldestKey);
      }
      mikanSearchCache.set(cacheKey, { items: parsedHtml, cachedAt: now });
      return { ok: true, items: parsedHtml.slice(0, limit) };
    }
    return { ok: false, items: [], error: 'Mikan RSS 返回内容格式异常（可能被拦截或需要代理）' };
  }

  return { ok: false, items: [], error: rssRes.error || 'Mikan 搜索失败' };
}
