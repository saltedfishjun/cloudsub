import type {
  MikanBangumiSearchItem,
  MikanSubgroupOption,
  PanSouItem,
} from '../../types/cloudsub.ts';
import { parseQualityProfile } from '../../lib/qualityProfile.ts';
import { extractFansubGroupFromTitle } from '../matcher.ts';
import { tmdbFetch } from '../tmdbHttp.ts';
import { sleep, UA_WEB } from './common.ts';
import { extractMagnetInfoHash, isValidMagnetUrl } from './share.ts';
import { validateServiceUrl } from './urlSafety.ts';

// ============================================================================
// Mikan Project (蜜柑计划) Anime RSS / HTML Search Driver -> 115 Cloud Download
// ============================================================================

export const MIKAN_DEFAULT_BASE_URL = 'https://mikanani.me';
export const MIKAN_DEFAULT_MAX_RESULTS = 100;
export const MIKAN_MAX_RESULTS_CAP = 200;
export const MIKAN_DEFAULT_HTML_TIMEOUT_SEC = 120;
export const MIKAN_MIN_HTML_TIMEOUT_SEC = 15;
export const MIKAN_MAX_HTML_TIMEOUT_SEC = 300;
export const MIKAN_DISCOVERY_TIMEOUT_MS = MIKAN_DEFAULT_HTML_TIMEOUT_SEC * 1000;

const MIKAN_REQUEST_TIMEOUT_MS = 15_000;
const MIKAN_RETRY_DELAY_MS = 600;
const MIKAN_CACHE_TTL_MS = 5 * 60 * 1000;
const MIKAN_DISCOVERY_CACHE_TTL_MS = 10 * 60 * 1000;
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
const mikanBangumiSearchCache = new Map<string, { items: MikanBangumiSearchItem[]; cachedAt: number }>();
const mikanBangumiSubgroupsCache = new Map<
  string,
  { title: string; subgroups: MikanSubgroupOption[]; cachedAt: number }
>();
const mikanBangumiRssCache = new Map<string, { items: PanSouItem[]; cachedAt: number }>();
const inFlightBangumiSearch = new Map<
  string,
  Promise<{ ok: boolean; items: MikanBangumiSearchItem[]; via?: 'rss' | 'html' | 'cache'; error?: string }>
>();
const inFlightBangumiSubgroups = new Map<
  string,
  Promise<{
    ok: boolean;
    bangumiId: string;
    title: string;
    subgroups: MikanSubgroupOption[];
    fromCache?: boolean;
    error?: string;
  }>
>();

export function clearMikanSearchCache(): void {
  mikanSearchCache.clear();
  mikanBangumiSearchCache.clear();
  mikanBangumiSubgroupsCache.clear();
  mikanBangumiRssCache.clear();
  inFlightBangumiSearch.clear();
  inFlightBangumiSubgroups.clear();
}

/**
 * Extracts a safe numeric Mikan Bangumi ID (`1..8` digits) from either a raw ID (`4059`),
 * a Mikan bangumi page URL (`https://mikanani.me/Home/Bangumi/4059`), or a Mikan RSS URL
 * (`/RSS/Bangumi?bangumiId=4059&subgroupid=611`). Rejects any non-numeric or unsafe input.
 */
export function parseMikanBangumiIdInput(raw: string): string {
  const s = String(raw || '').trim();
  if (!s) return '';
  if (/^\d{1,8}$/.test(s)) return s;
  const pageMatch = s.match(/\/Home\/Bangumi\/(\d{1,8})(?:[/?#]|$)/i);
  if (pageMatch) return pageMatch[1];
  const rssMatch = s.match(/[?&]bangumiId=(\d{1,8})(?:[&#]|$)/i);
  if (rssMatch) return rssMatch[1];
  return '';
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
export function parseMikanRssXml(
  xml: string,
  kw: string,
  limit = MIKAN_DEFAULT_MAX_RESULTS,
  opts?: { subgroupId?: string; subgroupName?: string }
): PanSouItem[] {
  const rawXml = String(xml || '');
  if (!rawXml || !/<item[\s>]/i.test(rawXml)) return [];

  const maxItems = Math.max(1, Math.min(MIKAN_MAX_RESULTS_CAP, Math.floor(limit || MIKAN_DEFAULT_MAX_RESULTS)));
  const items: PanSouItem[] = [];
  const seenHashes = new Set<string>();
  const optSgId = String(opts?.subgroupId || '').trim();
  const optSgName = String(opts?.subgroupName || '').trim();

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
    const subgroup = optSgName || extractFansubGroupFromTitle(note) || undefined;

    items.push({
      id: `mk_${infoHash.slice(0, 12)}`,
      cloud: '115',
      source: 'mikan',
      link_type: 'magnet',
      url: magnet,
      ...(enclosureUrl && /^https?:\/\/.+\.torrent(?:[?#].*)?$/i.test(enclosureUrl)
        ? { torrent_url: enclosureUrl }
        : {}),
      pw: '',
      note,
      datetime,
      valid: 'ok',
      vmsg: 'Mikan 磁力源（115 云下载）',
      score: 0.78,
      size_gb: sizeGb,
      tags,
      subgroup,
      subgroup_id: optSgId || undefined,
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

  const maxItems = Math.max(1, Math.min(MIKAN_MAX_RESULTS_CAP, Math.floor(limit || MIKAN_DEFAULT_MAX_RESULTS)));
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
      subgroup: extractFansubGroupFromTitle(note) || undefined,
    });
  }

  return items;
}

/**
 * Attempts to extract Bangumi entries directly from Mikan `/RSS/Search?searchstr=<kw>` XML.
 * Standard Mikan RSS only contains `/Home/Episode/<sha1>` links (returning `[]`), while
 * feeds/mirrors embedding `/Home/Bangumi/<id>` or `bangumiId=<id>` resolve in 4–8s without
 * touching the slow HTML search page.
 */
export function parseMikanBangumiSearchRss(xml: string): MikanBangumiSearchItem[] {
  const rawXml = String(xml || '');
  if (!rawXml || !/<item[\s>]/i.test(rawXml)) return [];

  const byId = new Map<string, MikanBangumiSearchItem>();
  const itemRegex = /<item\b[^>]*>([\s\S]*?)<\/item>/gi;
  let match: RegExpExecArray | null;
  while ((match = itemRegex.exec(rawXml)) !== null) {
    const block = match[1];
    const link = readXmlTag(block, 'link');
    const guid = readXmlTag(block, 'guid');
    const description = readXmlTag(block, 'description');
    const rawTitle = readXmlTag(block, 'title');

    const bangumiId =
      parseMikanBangumiIdInput(link) ||
      parseMikanBangumiIdInput(guid) ||
      (description.match(/\/Home\/Bangumi\/(\d{1,8})(?:[/?#"'\s<]|$)/i)?.[1] ?? '') ||
      (description.match(/[?&]bangumiId=(\d{1,8})(?:[&#"'\s<]|$)/i)?.[1] ?? '');

    if (!bangumiId || byId.has(bangumiId)) continue;

    const cleanTitle = rawTitle
      .replace(/^\s*(?:\[[^\]]{1,40}\]|【[^】]{1,40}】)\s*/g, '')
      .replace(/\s*(?:[-–—]\s*\d{1,4}(?:\.5)?(?:v\d)?|\[[^\]]{1,40}\]|【[^】]{1,40}】)\s*$/g, '')
      .replace(/\s+/g, ' ')
      .trim();

    const coverMatch = description.match(/\b(?:data-src|src)=["']([^"']+\.(?:jpg|jpeg|png|webp)(?:\?[^"']*)?)["']/i);
    byId.set(bangumiId, {
      bangumiId,
      title: cleanTitle || rawTitle || `番组 #${bangumiId}`,
      coverUrl: coverMatch ? decodeXmlEntities(coverMatch[1]) : undefined,
    });
  }

  return Array.from(byId.values());
}

/**
 * Parses Bangumi search entries from Mikan `/Home/Search?searchstr=<kw>` HTML.
 */
export function parseMikanBangumiSearchHtml(html: string): MikanBangumiSearchItem[] {
  const rawHtml = String(html || '');
  if (!rawHtml || !/\/Home\/Bangumi\/\d+/i.test(rawHtml)) return [];

  const byId = new Map<string, MikanBangumiSearchItem>();
  const linkRe =
    /<a\b([^>]*href=["'](?:https?:\/\/[^"']*)?\/Home\/Bangumi\/(\d{1,8})(?:[?#][^"']*)?["'][^>]*)>([\s\S]*?)<\/a>/gi;
  let match: RegExpExecArray | null;
  while ((match = linkRe.exec(rawHtml)) !== null) {
    const attrs = match[1] || '';
    const bangumiId = match[2];
    const inner = match[3] || '';

    const anTextTitleAttr =
      inner.match(/class=["'][^"']*an-text[^"']*["'][^>]*\btitle=["']([^"']+)["']/i)?.[1] ||
      inner.match(/\btitle=["']([^"']+)["'][^>]*class=["'][^"']*an-text[^"']*["']/i)?.[1];
    const anTextBody = inner.match(/class=["'][^"']*an-text[^"']*["'][^>]*>([\s\S]*?)<\/(?:div|span|p)>/i)?.[1];
    const aTitleAttr = attrs.match(/\btitle=["']([^"']+)["']/i)?.[1];
    const fallbackText = inner.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();

    const title = decodeXmlEntities(
      anTextTitleAttr || (anTextBody ? anTextBody.replace(/<[^>]+>/g, ' ') : '') || aTitleAttr || fallbackText
    )
      .replace(/\s+/g, ' ')
      .trim();

    const coverMatch = inner.match(/\b(?:data-src|src)=["']([^"']+\.(?:jpg|jpeg|png|webp)(?:\?[^"']*)?)["']/i);
    const coverUrl = coverMatch ? decodeXmlEntities(coverMatch[1]) : undefined;

    const existing = byId.get(bangumiId);
    if (!existing) {
      if (title) {
        byId.set(bangumiId, { bangumiId, title, coverUrl });
      }
    } else {
      if (!existing.title && title) existing.title = title;
      if (!existing.coverUrl && coverUrl) existing.coverUrl = coverUrl;
    }
  }

  return Array.from(byId.values());
}

/**
 * Parses Bangumi main title and all available fansub subgroups from Mikan `/Home/Bangumi/<id>` HTML.
 * Supports both sidebar (`leftbar-item` + `data-anchor="#<sgid>"`) and body RSS links
 * (`/RSS/Bangumi?bangumiId=<id>&subgroupid=<sgid>`), deduplicated by subgroup ID.
 */
export function parseMikanBangumiSubgroupsHtml(
  html: string,
  bangumiId: string
): { title: string; subgroups: MikanSubgroupOption[] } {
  const rawHtml = String(html || '');
  if (!rawHtml) return { title: '', subgroups: [] };

  let title = '';
  const pTitleMatch = rawHtml.match(/<p[^>]*class=["'][^"']*bangumi-title[^"']*["'][^>]*>([\s\S]*?)<\/p>/i);
  if (pTitleMatch) {
    title = decodeXmlEntities(
      pTitleMatch[1]
        .replace(/<a\b[^>]*>[\s\S]*?<\/a>/gi, ' ')
        .replace(/<[^>]+>/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
    );
  }
  if (!title) {
    const docTitleMatch = rawHtml.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
    if (docTitleMatch) {
      title = decodeXmlEntities(docTitleMatch[1])
        .replace(/\s*[-–—|]\s*(?:Mikan\s*Project|蜜柑计划).*$/i, '')
        .trim();
    }
  }

  const byId = new Map<string, MikanSubgroupOption>();
  const upsert = (id: string, name: string, updatedAt?: string) => {
    const cleanId = String(id || '').trim();
    if (!/^\d{1,8}$/.test(cleanId)) return;
    const cleanName = decodeXmlEntities(String(name || '').replace(/<[^>]+>/g, ' '))
      .replace(/\s+/g, ' ')
      .trim();
    const cleanDate = updatedAt
      ? decodeXmlEntities(updatedAt.replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim()
      : undefined;
    const prev = byId.get(cleanId);
    if (!prev) {
      byId.set(cleanId, {
        id: cleanId,
        name: cleanName || `字幕组 #${cleanId}`,
        updatedAt: cleanDate || undefined,
      });
    } else {
      if (cleanName && (prev.name.startsWith('字幕组 #') || !prev.name)) {
        prev.name = cleanName;
      }
      if (cleanDate && !prev.updatedAt) {
        prev.updatedAt = cleanDate;
      }
    }
  };

  // 1. Sidebar <li class="leftbar-item"> entries
  const leftItemRe = /<li\b[^>]*class=["'][^"']*leftbar-item[^"']*["'][^>]*>([\s\S]*?)<\/li>/gi;
  let m: RegExpExecArray | null;
  while ((m = leftItemRe.exec(rawHtml)) !== null) {
    const block = m[1];
    const anchorMatch =
      block.match(/data-anchor=["']#(\d{1,8})["'][^>]*>([\s\S]*?)<\/a>/i) ||
      block.match(/<a\b[^>]*class=["'][^"']*subgroup-name[^"']*["'][^>]*data-anchor=["']#(\d{1,8})["'][^>]*>([\s\S]*?)<\/a>/i) ||
      block.match(/<a\b[^>]*data-anchor=["']#(\d{1,8})["'][^>]*class=["'][^"']*subgroup-name[^"']*["'][^>]*>([\s\S]*?)<\/a>/i);
    if (!anchorMatch) continue;
    const dateMatch = block.match(/class=["'][^"']*date[^"']*["'][^>]*>([\s\S]*?)<\/span>/i);
    upsert(anchorMatch[1], anchorMatch[2], dateMatch?.[1]);
  }

  // 2. Main section <div class="subgroup-text" id="<sgid>"> headers
  const headerRe = /<div\b[^>]*class=["'][^"']*subgroup-text[^"']*["'][^>]*\bid=["'](\d{1,8})["'][^>]*>([\s\S]*?)<\/div>/gi;
  while ((m = headerRe.exec(rawHtml)) !== null) {
    const sgId = m[1];
    const body = m[2];
    const pubLink = body.match(/<a\b[^>]*href=["'][^"']*PublishGroup[^"']*["'][^>]*>([\s\S]*?)<\/a>/i);
    const nameText = pubLink
      ? pubLink[1]
      : body
          .replace(/<a\b[^>]*class=["'][^"']*mikan-rss[^"']*["'][^>]*>[\s\S]*?<\/a>/gi, ' ')
          .replace(/<span\b[^>]*class=["'][^"']*subscribed[^"']*["'][^>]*>[\s\S]*?<\/span>/gi, ' ');
    upsert(sgId, nameText);
  }
  // Also support id before class attribute order
  const headerAltRe = /<div\b[^>]*\bid=["'](\d{1,8})["'][^>]*class=["'][^"']*subgroup-text[^"']*["'][^>]*>([\s\S]*?)<\/div>/gi;
  while ((m = headerAltRe.exec(rawHtml)) !== null) {
    const sgId = m[1];
    const body = m[2];
    const pubLink = body.match(/<a\b[^>]*href=["'][^"']*PublishGroup[^"']*["'][^>]*>([\s\S]*?)<\/a>/i);
    const nameText = pubLink
      ? pubLink[1]
      : body.replace(/<a\b[^>]*class=["'][^"']*mikan-rss[^"']*["'][^>]*>[\s\S]*?<\/a>/gi, ' ');
    upsert(sgId, nameText);
  }

  // 3. Fallback: discover any subgroupid from /RSS/Bangumi?bangumiId=<id>&subgroupid=<sgid>
  const escapedId = String(bangumiId || '').replace(/[^\d]/g, '');
  const rssLinkRe = new RegExp(
    `\\/RSS\\/Bangumi\\?bangumiId=${escapedId || '\\d{1,8}'}&(?:amp;)?subgroupid=(\\d{1,8})`,
    'gi'
  );
  while ((m = rssLinkRe.exec(rawHtml)) !== null) {
    upsert(m[1], '');
  }

  return { title, subgroups: Array.from(byId.values()) };
}

function isTimeoutLikeError(errMsg: string): boolean {
  return /(?:timeout|timed\s*out|超时|aborted|aborterror|timeouterror)/i.test(String(errMsg || ''));
}

async function fetchTextWithRetry(params: {
  url: string;
  proxyUrl?: string;
  accept: string;
  timeoutMs?: number;
  maxAttempts?: number;
  retryOnTimeout?: boolean;
  retryDelayMs?: number;
}): Promise<{ ok: boolean; status: number; text: string; attempts: number; error?: string }> {
  const timeoutMs = params.timeoutMs ?? MIKAN_REQUEST_TIMEOUT_MS;
  const maxAttempts = Math.max(1, Math.min(3, Math.floor(params.maxAttempts ?? 2)));
  const retryOnTimeout = params.retryOnTimeout ?? timeoutMs < 30_000;
  const retryDelayMs = params.retryDelayMs ?? MIKAN_RETRY_DELAY_MS;
  const proxy = String(params.proxyUrl || '').trim();
  const headers: Record<string, string> = {
    'User-Agent': UA_WEB,
    Accept: params.accept,
    'Accept-Language': 'zh-CN,zh;q=0.9,ja;q=0.8,en;q=0.7',
  };

  let lastError = '';
  let lastStatus = 0;
  let attempts = 0;

  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    if (attempt > 0 && retryDelayMs > 0) {
      await sleep(retryDelayMs);
    }
    attempts += 1;
    const startedAt = Date.now();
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
        return { ok: true, status: resp.status, text, attempts };
      }
      lastError = `Mikan HTTP ${resp.status}`;
      // Retry only on transient 5xx or 429
      if (resp.status < 500 && resp.status !== 429) {
        return { ok: false, status: resp.status, text: '', attempts, error: lastError };
      }
    } catch (err) {
      const elapsed = Date.now() - startedAt;
      lastError = (err as Error)?.message || String(err);
      // Do not blindly double a long HTML timeout (e.g. 120s -> 240s) when the first attempt already timed out
      if (!retryOnTimeout && (isTimeoutLikeError(lastError) || elapsed >= timeoutMs * 0.85)) {
        return { ok: false, status: lastStatus, text: '', attempts, error: lastError || 'Mikan 请求超时' };
      }
    }
  }

  return { ok: false, status: lastStatus, text: '', attempts, error: lastError || 'Mikan 请求失败' };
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

  const limit = Math.max(1, Math.min(MIKAN_MAX_RESULTS_CAP, Math.floor(params.limit || MIKAN_DEFAULT_MAX_RESULTS)));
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
    const parsedRss = parseMikanRssXml(rssRes.text, kw, MIKAN_MAX_RESULTS_CAP);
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
    const parsedHtml = parseMikanHtmlSearch(rssRes.text, kw, MIKAN_MAX_RESULTS_CAP);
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

/**
 * Searches Mikan Bangumi catalog with RSS-first probe (`/RSS/Search?searchstr=<kw>`) and
 * long-timeout HTML fallback (`/Home/Search?searchstr=<kw>`, default 120s), plus 10m cache
 * and in-flight deduplication. Valid 200 HTML with 0 bangumi links returns `{ ok: true, items: [] }`.
 */
export async function searchMikanBangumiReal(params: {
  baseUrl?: string;
  kw: string;
  proxyUrl?: string;
  timeoutMs?: number;
  rssTimeoutMs?: number;
  forceRefresh?: boolean;
  maxAttempts?: number;
  retryOnTimeout?: boolean;
  skipRssProbe?: boolean;
}): Promise<{ ok: boolean; items: MikanBangumiSearchItem[]; via?: 'rss' | 'html' | 'cache'; error?: string }> {
  const kw = String(params.kw || '').trim();
  if (!kw) {
    return { ok: false, items: [], error: '番组搜索关键词不能为空' };
  }
  const base = (params.baseUrl || MIKAN_DEFAULT_BASE_URL).trim().replace(/\/+$/, '');
  const chk = validateServiceUrl(base, { allowLan: true });
  if (!chk.ok) {
    return { ok: false, items: [], error: `Mikan 地址无效：${chk.reason}` };
  }

  const proxyUrl = String(params.proxyUrl || '').trim();
  const cacheKey = `${base}|${proxyUrl}|${kw.toLowerCase()}`;
  const now = Date.now();
  if (!params.forceRefresh) {
    const cached = mikanBangumiSearchCache.get(cacheKey);
    if (cached && now - cached.cachedAt < MIKAN_DISCOVERY_CACHE_TTL_MS) {
      return { ok: true, items: cached.items, via: 'cache' };
    }
    const pending = inFlightBangumiSearch.get(cacheKey);
    if (pending) return pending;
  }

  const htmlTimeoutMs = Math.max(
    1_000,
    Math.min(MIKAN_MAX_HTML_TIMEOUT_SEC * 1000, params.timeoutMs ?? MIKAN_DISCOVERY_TIMEOUT_MS)
  );
  const rssTimeoutMs = Math.max(
    1_000,
    Math.min(htmlTimeoutMs, params.rssTimeoutMs ?? MIKAN_REQUEST_TIMEOUT_MS)
  );

  const run = async (): Promise<{
    ok: boolean;
    items: MikanBangumiSearchItem[];
    via?: 'rss' | 'html' | 'cache';
    error?: string;
  }> => {
    const cacheAndReturn = (items: MikanBangumiSearchItem[], via: 'rss' | 'html') => {
      if (mikanBangumiSearchCache.size >= MIKAN_CACHE_MAX) {
        const oldestKey = mikanBangumiSearchCache.keys().next().value;
        if (oldestKey) mikanBangumiSearchCache.delete(oldestKey);
      }
      mikanBangumiSearchCache.set(cacheKey, { items, cachedAt: Date.now() });
      return { ok: true, items, via };
    };

    // 1. Fast RSS-first probe (/RSS/Search?searchstr=<kw>, typically 4-8s via proxy)
    if (!params.skipRssProbe) {
      const rssRes = await fetchTextWithRetry({
        url: `${base}/RSS/Search?searchstr=${encodeURIComponent(kw)}`,
        proxyUrl,
        accept: 'application/rss+xml, application/xml, text/xml;q=0.9, */*;q=0.8',
        timeoutMs: rssTimeoutMs,
        maxAttempts: 1,
        retryOnTimeout: false,
      });
      if (rssRes.ok && /<rss[\s>]|<channel[\s>]/i.test(rssRes.text)) {
        const rssItems = parseMikanBangumiSearchRss(rssRes.text);
        if (rssItems.length > 0) {
          return cacheAndReturn(rssItems, 'rss');
        }
      }
    }

    // 2. HTML fallback (/Home/Search?searchstr=<kw>) with long configurable timeout (default 120s)
    const res = await fetchTextWithRetry({
      url: `${base}/Home/Search?searchstr=${encodeURIComponent(kw)}`,
      proxyUrl,
      accept: 'text/html, application/xhtml+xml;q=0.9, */*;q=0.8',
      timeoutMs: htmlTimeoutMs,
      maxAttempts: params.maxAttempts ?? 2,
      retryOnTimeout: params.retryOnTimeout ?? false,
    });
    if (!res.ok) {
      return { ok: false, items: [], error: res.error || 'Mikan 番组搜索失败' };
    }
    const items = parseMikanBangumiSearchHtml(res.text);
    return cacheAndReturn(items, 'html');
  };

  const promise = run().finally(() => {
    if (inFlightBangumiSearch.get(cacheKey) === promise) {
      inFlightBangumiSearch.delete(cacheKey);
    }
  });
  if (!params.forceRefresh) {
    inFlightBangumiSearch.set(cacheKey, promise);
  }
  return promise;
}

/**
 * Fetches available fansub subgroups for a Mikan Bangumi ID via `/Home/Bangumi/<id>`
 * with long configurable timeout (default 120s), smart retry (no double-timeout wait),
 * 10m cache, and in-flight deduplication.
 */
export async function fetchMikanBangumiSubgroupsReal(params: {
  baseUrl?: string;
  bangumiId: string;
  proxyUrl?: string;
  forceRefresh?: boolean;
  timeoutMs?: number;
  maxAttempts?: number;
  retryOnTimeout?: boolean;
}): Promise<{
  ok: boolean;
  bangumiId: string;
  title: string;
  subgroups: MikanSubgroupOption[];
  fromCache?: boolean;
  error?: string;
}> {
  const cleanId = parseMikanBangumiIdInput(params.bangumiId);
  if (!cleanId) {
    return { ok: false, bangumiId: '', title: '', subgroups: [], error: '无效的 Mikan 番组 ID（需为纯数字或 Mikan 番组链接）' };
  }
  const base = (params.baseUrl || MIKAN_DEFAULT_BASE_URL).trim().replace(/\/+$/, '');
  const chk = validateServiceUrl(base, { allowLan: true });
  if (!chk.ok) {
    return { ok: false, bangumiId: cleanId, title: '', subgroups: [], error: `Mikan 地址无效：${chk.reason}` };
  }

  const proxyUrl = String(params.proxyUrl || '').trim();
  const cacheKey = `${base}|${proxyUrl}|${cleanId}`;
  const now = Date.now();
  if (!params.forceRefresh) {
    const cached = mikanBangumiSubgroupsCache.get(cacheKey);
    if (cached && now - cached.cachedAt < MIKAN_DISCOVERY_CACHE_TTL_MS) {
      return { ok: true, bangumiId: cleanId, title: cached.title, subgroups: cached.subgroups, fromCache: true };
    }
    const pending = inFlightBangumiSubgroups.get(cacheKey);
    if (pending) return pending;
  }

  const htmlTimeoutMs = Math.max(
    1_000,
    Math.min(MIKAN_MAX_HTML_TIMEOUT_SEC * 1000, params.timeoutMs ?? MIKAN_DISCOVERY_TIMEOUT_MS)
  );

  const run = async () => {
    const res = await fetchTextWithRetry({
      url: `${base}/Home/Bangumi/${cleanId}`,
      proxyUrl,
      accept: 'text/html, application/xhtml+xml;q=0.9, */*;q=0.8',
      timeoutMs: htmlTimeoutMs,
      maxAttempts: params.maxAttempts ?? 2,
      retryOnTimeout: params.retryOnTimeout ?? false,
    });
    if (!res.ok) {
      return { ok: false, bangumiId: cleanId, title: '', subgroups: [], error: res.error || '拉取 Mikan 番组页面失败' };
    }
    const parsed = parseMikanBangumiSubgroupsHtml(res.text, cleanId);
    if (mikanBangumiSubgroupsCache.size >= MIKAN_CACHE_MAX) {
      const oldestKey = mikanBangumiSubgroupsCache.keys().next().value;
      if (oldestKey) mikanBangumiSubgroupsCache.delete(oldestKey);
    }
    mikanBangumiSubgroupsCache.set(cacheKey, {
      title: parsed.title,
      subgroups: parsed.subgroups,
      cachedAt: Date.now(),
    });
    return { ok: true, bangumiId: cleanId, title: parsed.title, subgroups: parsed.subgroups, fromCache: false };
  };

  const promise = run().finally(() => {
    if (inFlightBangumiSubgroups.get(cacheKey) === promise) {
      inFlightBangumiSubgroups.delete(cacheKey);
    }
  });
  if (!params.forceRefresh) {
    inFlightBangumiSubgroups.set(cacheKey, promise);
  }
  return promise;
}

/**
 * Fetches complete Bangumi RSS (`/RSS/Bangumi?bangumiId=<id>[&subgroupid=<sgid>]`) without the
 * 100-item mixed-search truncation (5m cache).
 */
export async function fetchMikanBangumiRssReal(params: {
  baseUrl?: string;
  bangumiId: string;
  subgroupId?: string;
  subgroupName?: string;
  limit?: number;
  proxyUrl?: string;
  forceRefresh?: boolean;
  timeoutMs?: number;
  maxAttempts?: number;
}): Promise<{ ok: boolean; items: PanSouItem[]; fromCache?: boolean; error?: string }> {
  const cleanId = parseMikanBangumiIdInput(params.bangumiId);
  if (!cleanId) {
    return { ok: false, items: [], error: '无效的 Mikan 番组 ID' };
  }
  const cleanSgId = String(params.subgroupId || '').trim();
  if (cleanSgId && !/^\d{1,8}$/.test(cleanSgId)) {
    return { ok: false, items: [], error: '无效的 Mikan 字幕组 ID' };
  }
  const base = (params.baseUrl || MIKAN_DEFAULT_BASE_URL).trim().replace(/\/+$/, '');
  const chk = validateServiceUrl(base, { allowLan: true });
  if (!chk.ok) {
    return { ok: false, items: [], error: `Mikan 地址无效：${chk.reason}` };
  }

  const limit = Math.max(1, Math.min(MIKAN_MAX_RESULTS_CAP, Math.floor(params.limit || MIKAN_DEFAULT_MAX_RESULTS)));
  const proxyUrl = String(params.proxyUrl || '').trim();
  const cacheKey = `${base}|${proxyUrl}|${cleanId}|${cleanSgId}`;
  const now = Date.now();

  if (!params.forceRefresh) {
    const cached = mikanBangumiRssCache.get(cacheKey);
    if (cached && now - cached.cachedAt < MIKAN_CACHE_TTL_MS) {
      return { ok: true, items: cached.items.slice(0, limit), fromCache: true };
    }
  }

  const rssUrl = cleanSgId
    ? `${base}/RSS/Bangumi?bangumiId=${cleanId}&subgroupid=${cleanSgId}`
    : `${base}/RSS/Bangumi?bangumiId=${cleanId}`;
  const res = await fetchTextWithRetry({
    url: rssUrl,
    proxyUrl,
    accept: 'application/rss+xml, application/xml, text/xml;q=0.9, */*;q=0.8',
    timeoutMs: params.timeoutMs,
    maxAttempts: params.maxAttempts,
  });
  if (!res.ok) {
    return { ok: false, items: [], error: res.error || 'Mikan 番组 RSS 拉取失败' };
  }
  if (!/<rss[\s>]|<channel[\s>]/i.test(res.text)) {
    return { ok: false, items: [], error: 'Mikan 番组 RSS 返回格式异常（可能被拦截或需要代理）' };
  }

  const parsed = parseMikanRssXml(res.text, cleanId, MIKAN_MAX_RESULTS_CAP, {
    subgroupId: cleanSgId || undefined,
    subgroupName: params.subgroupName,
  });
  if (mikanBangumiRssCache.size >= MIKAN_CACHE_MAX) {
    const oldestKey = mikanBangumiRssCache.keys().next().value;
    if (oldestKey) mikanBangumiRssCache.delete(oldestKey);
  }
  mikanBangumiRssCache.set(cacheKey, { items: parsed, cachedAt: now });
  return { ok: true, items: parsed.slice(0, limit) };
}
