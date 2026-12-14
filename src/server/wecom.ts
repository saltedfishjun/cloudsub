import type { MediaType, WecomMsgStyle } from '../types/cloudsub.ts';
import { validateServiceUrl } from './drivers.ts';

export type WecomNoticeKind = 'archive' | 'companion' | 'daily' | 'checkin' | 'alert' | 'test';

export interface WecomNoticeField {
  label: string;
  value: string;
  icon?: string;
  highlight?: boolean;
}

export interface WecomEpisodeDetailItem {
  label: string;
  oldName?: string;
  newName: string;
}

export interface WecomRichNotice {
  kind: WecomNoticeKind;
  badge: string;
  title: string;
  subtitle?: string;
  posterUrl?: string;
  jumpUrl?: string;
  btnText?: string;
  fields: WecomNoticeField[];
  progress?: { have: number; total: number; label?: string };
  detailItems?: WecomEpisodeDetailItem[];
  overview?: string;
  footer?: string;
}

export interface WecomSendConfig {
  corpid: string;
  secret: string;
  agentid: string;
  touser: string;
  proxy?: string;
  style?: WecomMsgStyle;
}

export interface EpisodeSummaryResult {
  summary: string;
  shortLabel: string;
  count: number;
  items: WecomEpisodeDetailItem[];
}

const SUBTITLE_EXT_RE = /\.(ass|srt|ssa|sub|sup|vtt)$/i;

function escapeHtml(raw: string): string {
  return String(raw || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function truncateUtf8Bytes(str: string, maxBytes: number): string {
  const input = String(str || '');
  if (Buffer.byteLength(input, 'utf8') <= maxBytes) return input;
  const suffix = '…';
  const budget = Math.max(0, maxBytes - Buffer.byteLength(suffix, 'utf8'));
  let out = '';
  let used = 0;
  for (const ch of input) {
    const len = Buffer.byteLength(ch, 'utf8');
    if (used + len > budget) break;
    out += ch;
    used += len;
  }
  return out + suffix;
}

function padEp(n: number, isHalf = false): string {
  const base = String(n).padStart(2, '0');
  return isHalf ? `${base}.5` : base;
}

function formatSeasonRange(season: number, eps: Array<{ num: number; isHalf: boolean }>): string {
  const sTag = `S${String(season).padStart(2, '0')}`;
  const dedup = new Map<string, { num: number; isHalf: boolean }>();
  for (const ep of eps) {
    dedup.set(`${ep.num}${ep.isHalf ? '.5' : ''}`, ep);
  }
  const sorted = Array.from(dedup.values()).sort((a, b) =>
    a.num !== b.num ? a.num - b.num : Number(a.isHalf) - Number(b.isHalf)
  );
  if (sorted.length === 0) return sTag;

  const segments: string[] = [];
  let i = 0;
  while (i < sorted.length) {
    const start = sorted[i];
    if (start.isHalf) {
      segments.push(`E${padEp(start.num, true)}`);
      i += 1;
      continue;
    }
    let end = start;
    while (
      i + 1 < sorted.length &&
      !sorted[i + 1].isHalf &&
      sorted[i + 1].num === end.num + 1
    ) {
      end = sorted[i + 1];
      i += 1;
    }
    if (end.num > start.num) {
      segments.push(`E${padEp(start.num)}–E${padEp(end.num)}`);
    } else {
      segments.push(`E${padEp(start.num)}`);
    }
    i += 1;
  }

  const body = segments.map((seg, idx) => (idx === 0 ? `${sTag}${seg}` : seg)).join('、');
  return season === 0 ? `${body}(特别篇)` : body;
}

/**
 * Extracts exact archived episodes from renamed file pairs and compresses contiguous runs
 * into compact labels such as "S02E01–E12（共 12 集）" or "S01E24、S02E01–E03（共 4 集）".
 */
export function summarizeArchivedEpisodes(params: {
  mediaType: MediaType;
  renamedFiles?: Array<{ oldName: string; newName: string }>;
  fallbackNote?: string;
  fallbackSeason?: number;
  fallbackEpisode?: string | null;
}): EpisodeSummaryResult {
  const videoPairs = (params.renamedFiles || []).filter(
    (f) => f && f.newName && !SUBTITLE_EXT_RE.test(f.newName)
  );

  if (params.mediaType === 'movie') {
    const specialEps: Array<{ num: number; isHalf: boolean }> = [];
    const items: WecomEpisodeDetailItem[] = [];
    let mainCount = 0;
    for (const pair of videoPairs) {
      const m = pair.newName.match(/S00E(\d{1,4})(\.5)?/i);
      if (m) {
        specialEps.push({ num: parseInt(m[1], 10), isHalf: Boolean(m[2]) });
        items.push({
          label: `S00E${padEp(parseInt(m[1], 10), Boolean(m[2]))}`,
          oldName: pair.oldName,
          newName: pair.newName,
        });
      } else {
        mainCount += 1;
        items.push({ label: '正片', oldName: pair.oldName, newName: pair.newName });
      }
    }
    if (videoPairs.length === 0) {
      return { summary: '正片（1 部）', shortLabel: '正片', count: 1, items: [] };
    }
    if (mainCount > 0 && specialEps.length > 0) {
      const spRange = formatSeasonRange(0, specialEps);
      return {
        summary: `正片 + ${spRange}（共 ${videoPairs.length} 个文件）`,
        shortLabel: `正片 + ${spRange}`,
        count: videoPairs.length,
        items,
      };
    }
    if (mainCount === 0 && specialEps.length > 0) {
      const spRange = formatSeasonRange(0, specialEps);
      return {
        summary: `${spRange}（共 ${specialEps.length} 集）`,
        shortLabel: spRange,
        count: specialEps.length,
        items,
      };
    }
    return {
      summary: mainCount > 1 ? `正片（共 ${mainCount} 个版本/分卷）` : '正片（1 部）',
      shortLabel: '正片',
      count: mainCount,
      items,
    };
  }

  // TV / Anime / Documentary series
  const bySeason = new Map<number, Array<{ num: number; isHalf: boolean }>>();
  const items: WecomEpisodeDetailItem[] = [];

  for (const pair of videoPairs) {
    const m = pair.newName.match(/S(\d{1,2})E(\d{1,4})(\.5)?/i);
    if (m) {
      const season = parseInt(m[1], 10);
      const num = parseInt(m[2], 10);
      const isHalf = Boolean(m[3]);
      const list = bySeason.get(season) || [];
      list.push({ num, isHalf });
      bySeason.set(season, list);
      items.push({
        label: `S${String(season).padStart(2, '0')}E${padEp(num, isHalf)}`,
        oldName: pair.oldName,
        newName: pair.newName,
      });
    } else {
      items.push({
        label: '视频',
        oldName: pair.oldName,
        newName: pair.newName,
      });
    }
  }

  if (bySeason.size > 0) {
    const seasons = Array.from(bySeason.keys()).sort((a, b) => {
      if (a === 0 && b !== 0) return 1;
      if (b === 0 && a !== 0) return -1;
      return a - b;
    });
    const parts = seasons.map((s) => formatSeasonRange(s, bySeason.get(s) || []));
    let uniqueEpCount = 0;
    for (const s of seasons) {
      const uniq = new Set((bySeason.get(s) || []).map((e) => `${e.num}${e.isHalf ? '.5' : ''}`));
      uniqueEpCount += uniq.size;
    }
    const shortLabel = parts.join('、');
    const summary =
      uniqueEpCount > 1 ? `${shortLabel}（共 ${uniqueEpCount} 集）` : `${shortLabel}（1 集）`;
    items.sort((a, b) => a.label.localeCompare(b.label));
    return { summary, shortLabel, count: uniqueEpCount, items };
  }

  if (videoPairs.length > 0) {
    return {
      summary: `已归档 ${videoPairs.length} 个视频文件`,
      shortLabel: `${videoPairs.length} 个视频`,
      count: videoPairs.length,
      items,
    };
  }

  // Fallback when files landed asynchronously or in simulation mode
  const note = String(params.fallbackNote || '');
  const rangeMatch = note.match(/(?:EP?|第)?\s*(\d{1,4})\s*[-~至到]\s*(?:EP?)?\s*(\d{1,4})\s*[集话]?/i);
  if (rangeMatch) {
    const s = String(params.fallbackSeason || 1).padStart(2, '0');
    const a = parseInt(rangeMatch[1], 10);
    const b = parseInt(rangeMatch[2], 10);
    if (Number.isFinite(a) && Number.isFinite(b) && b >= a) {
      const cnt = b - a + 1;
      const shortLabel = `S${s}E${padEp(a)}–E${padEp(b)}`;
      return { summary: `${shortLabel}（约 ${cnt} 集）`, shortLabel, count: cnt, items: [] };
    }
  }
  const fullMatch = note.match(/(?:全|更新至|更至)\s*第?\s*(\d{1,4})\s*[集话]/i);
  if (fullMatch) {
    const maxEp = parseInt(fullMatch[1], 10);
    const prefix = note.includes('全') ? '全' : '更新至';
    return {
      summary: `${prefix} ${maxEp} 集（按资源包入库）`,
      shortLabel: `${prefix}${maxEp}集`,
      count: 1,
      items: [],
    };
  }
  if (params.fallbackEpisode) {
    const s = String(params.fallbackSeason ?? 1).padStart(2, '0');
    const e = String(params.fallbackEpisode).padStart(2, '0');
    return { summary: `S${s}E${e}`, shortLabel: `S${s}E${e}`, count: 1, items: [] };
  }
  return { summary: '批次归档完成', shortLabel: '已归档', count: 1, items: [] };
}

export function renderProgressBar(have: number, total: number, width = 10): string {
  const safeHave = Math.max(0, Math.floor(have || 0));
  const safeTotal = Math.max(0, Math.floor(total || 0));
  if (safeTotal <= 0) {
    return safeHave > 0 ? `已收录 ${safeHave} 集（连载中）` : '连载追更中';
  }
  const ratio = Math.min(1, safeHave / safeTotal);
  const filled = Math.round(ratio * width);
  const bar = '█'.repeat(filled) + '░'.repeat(Math.max(0, width - filled));
  const pct = Math.round(ratio * 100);
  return `${bar} ${safeHave}/${safeTotal} 集 (${pct}%)`;
}

function getKindEmoji(kind: WecomNoticeKind): string {
  switch (kind) {
    case 'archive':
      return '✅';
    case 'companion':
      return '🧭';
    case 'daily':
      return '📊';
    case 'checkin':
      return '🎁';
    case 'alert':
      return '⚠️';
    case 'test':
      return '🎬';
    default:
      return '📌';
  }
}

function resolveSafeJumpUrl(raw?: string): string {
  const u = String(raw || '').trim();
  if (/^https?:\/\/\S+/i.test(u)) return u;
  return 'https://www.themoviedb.org/';
}

function buildNewsPayload(notice: WecomRichNotice): {
  title: string;
  description: string;
  url: string;
  picurl?: string;
} {
  const emoji = getKindEmoji(notice.kind);
  const rawTitle = notice.badge ? `${emoji} ${notice.badge} · ${notice.title}` : `${emoji} ${notice.title}`;
  const lines: string[] = [];
  if (notice.subtitle) lines.push(notice.subtitle);
  for (const f of notice.fields) {
    if (!f.value) continue;
    lines.push(`${f.icon ? `${f.icon} ` : ''}${f.label}：${f.value}`);
  }
  if (notice.progress && (notice.progress.total > 0 || notice.progress.have > 0)) {
    const pText =
      notice.progress.total > 0
        ? `${notice.progress.have}/${notice.progress.total} 集 (${Math.min(100, Math.round((notice.progress.have / notice.progress.total) * 100))}%)`
        : `已收 ${notice.progress.have} 集`;
    lines.push(`📊 ${notice.progress.label || '追更进度'}：${pText}`);
  }
  const payload: { title: string; description: string; url: string; picurl?: string } = {
    title: truncateUtf8Bytes(rawTitle, 120),
    description: truncateUtf8Bytes(lines.join('\n'), 480),
    url: resolveSafeJumpUrl(notice.jumpUrl),
  };
  if (notice.posterUrl && /^https?:\/\/\S+/i.test(notice.posterUrl.trim())) {
    payload.picurl = notice.posterUrl.trim();
  }
  return payload;
}

function buildTextcardPayload(notice: WecomRichNotice): {
  title: string;
  description: string;
  url: string;
  btntxt: string;
} {
  const emoji = getKindEmoji(notice.kind);
  const rawTitle = notice.badge ? `${emoji} ${notice.badge}｜${notice.title}` : `${emoji} ${notice.title}`;
  const blocks: string[] = [];
  if (notice.subtitle) {
    blocks.push(`<div class="highlight">${escapeHtml(notice.subtitle)}</div>`);
  }
  for (const f of notice.fields) {
    if (!f.value) continue;
    const cls = f.highlight ? 'highlight' : 'normal';
    const text = `${f.label}：${f.value}`;
    blocks.push(`<div class="${cls}">${escapeHtml(text)}</div>`);
  }
  if (notice.progress && (notice.progress.total > 0 || notice.progress.have > 0)) {
    const bar = renderProgressBar(notice.progress.have, notice.progress.total, 8);
    blocks.push(`<div class="gray">${escapeHtml(`${notice.progress.label || '追更进度'}：${bar}`)}</div>`);
  }
  if (notice.footer) {
    blocks.push(`<div class="gray">${escapeHtml(notice.footer)}</div>`);
  }

  // Respect WeCom 512-byte limit on textcard description without breaking HTML tags
  let desc = '';
  for (const block of blocks) {
    const candidate = desc ? `${desc}${block}` : block;
    if (Buffer.byteLength(candidate, 'utf8') > 495) break;
    desc = candidate;
  }
  if (!desc) {
    desc = `<div class="normal">${escapeHtml(truncateUtf8Bytes(notice.subtitle || notice.title, 200))}</div>`;
  }

  return {
    title: truncateUtf8Bytes(rawTitle, 120),
    description: desc,
    url: resolveSafeJumpUrl(notice.jumpUrl),
    btntxt: (notice.btnText || '查看').slice(0, 4),
  };
}

function buildTextContent(notice: WecomRichNotice): string {
  const emoji = getKindEmoji(notice.kind);
  const header = notice.badge ? `${emoji}【${notice.badge}】${notice.title}` : `${emoji} ${notice.title}`;
  const lines: string[] = [header];
  if (notice.subtitle) {
    lines.push(notice.subtitle);
  }
  lines.push('────────────────');
  for (const f of notice.fields) {
    if (!f.value) continue;
    lines.push(`${f.icon ? `${f.icon} ` : '• '}${f.label}：${f.value}`);
  }
  if (notice.progress && (notice.progress.total > 0 || notice.progress.have > 0)) {
    lines.push(
      `📊 ${notice.progress.label || '追更进度'}：${renderProgressBar(notice.progress.have, notice.progress.total, 10)}`
    );
  }
  if (notice.detailItems && notice.detailItems.length > 0) {
    const preview = notice.detailItems.slice(0, 6);
    lines.push('────────────────');
    lines.push(`📂 本次文件明细（${notice.detailItems.length} 项）：`);
    for (const item of preview) {
      lines.push(`  · [${item.label}] ${item.newName}`);
    }
    if (notice.detailItems.length > preview.length) {
      lines.push(`  · … 其余 ${notice.detailItems.length - preview.length} 项已省略`);
    }
  }
  if (notice.footer) {
    lines.push('────────────────');
    lines.push(notice.footer);
  }
  return truncateUtf8Bytes(lines.join('\n'), 1950);
}

function buildMpnewsArticle(notice: WecomRichNotice, thumbMediaId: string): {
  title: string;
  thumb_media_id: string;
  author: string;
  content_source_url: string;
  content: string;
  digest: string;
} {
  const emoji = getKindEmoji(notice.kind);
  const rawTitle = notice.badge ? `${emoji} ${notice.badge}：${notice.title}` : `${emoji} ${notice.title}`;

  const digestParts: string[] = [];
  if (notice.subtitle) digestParts.push(notice.subtitle);
  for (const f of notice.fields.slice(0, 4)) {
    if (f.value) digestParts.push(`${f.label}：${f.value}`);
  }
  if (notice.progress && notice.progress.total > 0) {
    const pct = Math.min(100, Math.round((notice.progress.have / notice.progress.total) * 100));
    digestParts.push(`进度：${notice.progress.have}/${notice.progress.total} 集 (${pct}%)`);
  }

  const badgeColor =
    notice.kind === 'alert'
      ? '#dc2626'
      : notice.kind === 'companion'
        ? '#d97706'
        : notice.kind === 'daily'
          ? '#2563eb'
          : '#059669';

  const rowsHtml = notice.fields
    .filter((f) => Boolean(f.value))
    .map(
      (f) => `
      <tr>
        <td style="padding:8px 10px;color:#64748b;font-size:13px;white-space:nowrap;border-bottom:1px solid #f1f5f9;width:88px;">${escapeHtml(f.label)}</td>
        <td style="padding:8px 10px;color:${f.highlight ? '#0f172a' : '#334155'};font-weight:${f.highlight ? '600' : '400'};font-size:13px;word-break:break-all;border-bottom:1px solid #f1f5f9;">${escapeHtml(f.value)}</td>
      </tr>`
    )
    .join('');

  let progressHtml = '';
  if (notice.progress && (notice.progress.total > 0 || notice.progress.have > 0)) {
    const pct =
      notice.progress.total > 0
        ? Math.min(100, Math.round((notice.progress.have / notice.progress.total) * 100))
        : 100;
    const text =
      notice.progress.total > 0
        ? `${notice.progress.have} / ${notice.progress.total} 集（${pct}%）`
        : `已收录 ${notice.progress.have} 集（连载中）`;
    progressHtml = `
      <div style="margin:14px 0;padding:12px 14px;background:#f8fafc;border-radius:10px;border:1px solid #e2e8f0;">
        <div style="display:flex;justify-content:space-between;font-size:12px;color:#475569;margin-bottom:6px;">
          <span>${escapeHtml(notice.progress.label || '追更进度')}</span>
          <strong style="color:#0f172a;">${escapeHtml(text)}</strong>
        </div>
        <div style="height:8px;background:#e2e8f0;border-radius:999px;overflow:hidden;">
          <div style="width:${pct}%;height:100%;background:linear-gradient(90deg,#10b981,#0284c7);border-radius:999px;"></div>
        </div>
      </div>`;
  }

  let detailsHtml = '';
  if (notice.detailItems && notice.detailItems.length > 0) {
    const shown = notice.detailItems.slice(0, 40);
    const listHtml = shown
      .map(
        (it) => `
        <div style="padding:7px 10px;border-bottom:1px dashed #e2e8f0;font-size:12px;line-height:1.5;">
          <span style="display:inline-block;padding:1px 6px;border-radius:4px;background:#ecfdf5;color:#047857;font-weight:600;margin-right:6px;font-family:monospace;">${escapeHtml(it.label)}</span>
          <span style="color:#0f172a;word-break:break-all;">${escapeHtml(it.newName)}</span>
          ${
            it.oldName && it.oldName !== it.newName
              ? `<div style="color:#94a3b8;font-size:11px;margin-top:2px;word-break:break-all;">原文件：${escapeHtml(it.oldName)}</div>`
              : ''
          }
        </div>`
      )
      .join('');
    const moreNote =
      notice.detailItems.length > shown.length
        ? `<div style="padding:8px 10px;font-size:12px;color:#64748b;text-align:center;">其余 ${notice.detailItems.length - shown.length} 个文件请在 CloudSub 归档台账中查看</div>`
        : '';
    detailsHtml = `
      <div style="margin-top:16px;">
        <div style="font-size:13px;font-weight:600;color:#0f172a;margin-bottom:8px;">本次归档明细（共 ${notice.detailItems.length} 项）</div>
        <div style="border:1px solid #e2e8f0;border-radius:10px;background:#ffffff;overflow:hidden;">
          ${listHtml}
          ${moreNote}
        </div>
      </div>`;
  }

  const overviewHtml = notice.overview
    ? `<div style="margin-top:16px;padding:12px 14px;background:#f8fafc;border-left:3px solid #94a3b8;border-radius:6px;font-size:12px;line-height:1.65;color:#475569;">${escapeHtml(notice.overview.slice(0, 260))}</div>`
    : '';

  const html = `
    <div style="font-family:-apple-system,BlinkMacSystemFont,'PingFang SC','Microsoft YaHei',sans-serif;color:#1e293b;padding:4px 2px;">
      <div style="margin-bottom:12px;">
        <span style="display:inline-block;padding:2px 8px;border-radius:4px;background:${badgeColor};color:#ffffff;font-size:11px;font-weight:600;">${escapeHtml(notice.badge || 'CloudSub')}</span>
        <h2 style="margin:8px 0 4px;font-size:18px;line-height:1.35;color:#0f172a;">${escapeHtml(notice.title)}</h2>
        ${notice.subtitle ? `<p style="margin:0;font-size:13px;color:#0369a1;font-weight:500;">${escapeHtml(notice.subtitle)}</p>` : ''}
      </div>
      ${progressHtml}
      <table style="width:100%;border-collapse:collapse;background:#ffffff;border:1px solid #e2e8f0;border-radius:10px;overflow:hidden;">
        ${rowsHtml}
      </table>
      ${detailsHtml}
      ${overviewHtml}
      ${notice.footer ? `<div style="margin-top:16px;font-size:11px;color:#94a3b8;text-align:right;">${escapeHtml(notice.footer)}</div>` : ''}
    </div>`.trim();

  return {
    title: truncateUtf8Bytes(rawTitle, 120),
    thumb_media_id: thumbMediaId,
    author: 'CloudSub',
    content_source_url: resolveSafeJumpUrl(notice.jumpUrl),
    content: html,
    digest: truncateUtf8Bytes(digestParts.join('\n'), 480),
  };
}

// ============================================================================
// Token & Temporary Media Upload Cache
// ============================================================================
const wecomTokenCache = { key: '', token: '', expAt: 0 };
const wecomMediaCache = new Map<string, { mediaId: string; expAt: number }>();

async function getWecomAccessToken(
  base: string,
  corpid: string,
  secret: string
): Promise<{ ok: boolean; token?: string; error?: string }> {
  const cacheKey = `${base}|${corpid}|${secret.slice(0, 6)}`;
  if (wecomTokenCache.key === cacheKey && wecomTokenCache.token && Date.now() < wecomTokenCache.expAt) {
    return { ok: true, token: wecomTokenCache.token };
  }
  const qs = new URLSearchParams({ corpid: corpid.trim(), corpsecret: secret.trim() });
  const tkRes = await fetch(`${base}/cgi-bin/gettoken?${qs.toString()}`, {
    signal: AbortSignal.timeout(15000),
  });
  const tkJson = (await tkRes.json().catch(() => null)) as {
    errcode?: number;
    errmsg?: string;
    access_token?: string;
    expires_in?: number;
  } | null;
  if (!tkJson?.access_token) {
    return { ok: false, error: tkJson?.errmsg || `errcode=${tkJson?.errcode}` };
  }
  wecomTokenCache.key = cacheKey;
  wecomTokenCache.token = tkJson.access_token;
  wecomTokenCache.expAt = Date.now() + Math.max(300, Number(tkJson.expires_in || 7200) - 300) * 1000;
  return { ok: true, token: tkJson.access_token };
}

async function uploadWecomThumbImage(params: {
  base: string;
  corpid: string;
  token: string;
  imageUrl: string;
}): Promise<{ ok: boolean; mediaId?: string; error?: string }> {
  const cleanUrl = String(params.imageUrl || '').trim();
  if (!/^https?:\/\/\S+/i.test(cleanUrl)) {
    return { ok: false, error: '无有效封面图地址' };
  }
  const urlCheck = validateServiceUrl(cleanUrl, { allowLan: false });
  if (!urlCheck.ok) {
    return { ok: false, error: `封面图地址被拦截：${urlCheck.reason}` };
  }

  const cacheKey = `${params.corpid}|${cleanUrl}`;
  const cached = wecomMediaCache.get(cacheKey);
  if (cached && cached.expAt > Date.now()) {
    return { ok: true, mediaId: cached.mediaId };
  }

  try {
    const imgRes = await fetch(cleanUrl, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/124.0.0.0 Safari/537.36',
      },
      signal: AbortSignal.timeout(12000),
    });
    if (!imgRes.ok) {
      return { ok: false, error: `拉取封面图 HTTP ${imgRes.status}` };
    }
    const contentType = imgRes.headers.get('content-type') || 'image/jpeg';
    const arrBuf = await imgRes.arrayBuffer();
    if (arrBuf.byteLength < 100 || arrBuf.byteLength > 2 * 1024 * 1024) {
      return { ok: false, error: `封面图体积异常 (${arrBuf.byteLength} bytes)` };
    }
    const ext = contentType.includes('png') ? 'png' : 'jpg';
    const form = new FormData();
    form.append('media', new Blob([arrBuf], { type: contentType }), `cover.${ext}`);

    const upRes = await fetch(
      `${params.base}/cgi-bin/media/upload?access_token=${encodeURIComponent(params.token)}&type=image`,
      {
        method: 'POST',
        body: form,
        signal: AbortSignal.timeout(15000),
      }
    );
    const upJson = (await upRes.json().catch(() => null)) as {
      errcode?: number;
      errmsg?: string;
      media_id?: string;
    } | null;
    if (!upJson?.media_id) {
      return { ok: false, error: upJson?.errmsg || `media/upload errcode=${upJson?.errcode}` };
    }

    if (wecomMediaCache.size >= 200) {
      const oldest = wecomMediaCache.keys().next().value;
      if (oldest) wecomMediaCache.delete(oldest);
    }
    // WeCom temp media_id lasts 3 days; cache for 2.5 days safely
    wecomMediaCache.set(cacheKey, {
      mediaId: upJson.media_id,
      expAt: Date.now() + 60 * 3600 * 1000,
    });
    return { ok: true, mediaId: upJson.media_id };
  } catch (err) {
    return { ok: false, error: (err as Error).message };
  }
}

export const WECOM_STYLE_LABELS: Record<WecomMsgStyle, string> = {
  news: '海报大图卡片 (news)',
  mpnews: '海报 + 详情图文页 (mpnews)',
  textcard: '极简信息卡片 (textcard)',
  text: '结构化纯文本 (text)',
};

export function previewWecomPayload(
  notice: WecomRichNotice,
  style: WecomMsgStyle
): Record<string, unknown> {
  if (style === 'news') {
    return { msgtype: 'news', news: { articles: [buildNewsPayload(notice)] } };
  }
  if (style === 'mpnews') {
    return { msgtype: 'mpnews', mpnews: { articles: [buildMpnewsArticle(notice, 'PREVIEW_MEDIA_ID')] } };
  }
  if (style === 'textcard') {
    return { msgtype: 'textcard', textcard: buildTextcardPayload(notice) };
  }
  return { msgtype: 'text', text: { content: buildTextContent(notice) } };
}

/**
 * Sends a richly formatted WeCom notification compatible with both WeCom App
 * and WeChat's built-in "WeCom Plugin" (微信插件).
 * Supports 4 user-selectable styles: news | mpnews | textcard | text.
 */
export async function sendWecomRichReal(
  cfg: WecomSendConfig,
  notice: WecomRichNotice
): Promise<{ ok: boolean; actualStyle: WecomMsgStyle; msg: string }> {
  const requestedStyle: WecomMsgStyle =
    cfg.style === 'news' || cfg.style === 'mpnews' || cfg.style === 'textcard' || cfg.style === 'text'
      ? cfg.style
      : 'news';

  if (!cfg.corpid.trim() || !cfg.secret.trim()) {
    return { ok: false, actualStyle: requestedStyle, msg: '未配置企业微信 corpid 或 secret' };
  }
  const base = (cfg.proxy || 'https://qyapi.weixin.qq.com').trim().replace(/\/+$/, '');
  const chk = validateServiceUrl(base, { allowLan: true });
  if (!chk.ok) {
    return { ok: false, actualStyle: requestedStyle, msg: `企微接口地址无效：${chk.reason}` };
  }

  try {
    const tk = await getWecomAccessToken(base, cfg.corpid, cfg.secret);
    if (!tk.ok || !tk.token) {
      return { ok: false, actualStyle: requestedStyle, msg: `获取企微 token 失败：${tk.error}` };
    }

    const touser = cfg.touser.trim() || '@all';
    const agentid = Number(cfg.agentid || 0);
    let actualStyle: WecomMsgStyle = requestedStyle;
    let fallbackNote = '';
    let bodyPayload: Record<string, unknown>;

    if (requestedStyle === 'mpnews') {
      if (notice.posterUrl && /^https?:\/\/\S+/i.test(notice.posterUrl.trim())) {
        const up = await uploadWecomThumbImage({
          base,
          corpid: cfg.corpid.trim(),
          token: tk.token,
          imageUrl: notice.posterUrl,
        });
        if (up.ok && up.mediaId) {
          bodyPayload = {
            touser,
            msgtype: 'mpnews',
            agentid,
            mpnews: { articles: [buildMpnewsArticle(notice, up.mediaId)] },
          };
        } else {
          // Graceful fallback to textcard when TMDB poster cannot be fetched from this server
          actualStyle = 'textcard';
          fallbackNote = `（封面图上传失败已自动降级为极简卡片：${up.error}）`;
          bodyPayload = {
            touser,
            msgtype: 'textcard',
            agentid,
            textcard: buildTextcardPayload(notice),
          };
        }
      } else {
        // System notices without a poster (daily report / cookie alert / checkin) look cleaner as textcard
        actualStyle = 'textcard';
        bodyPayload = {
          touser,
          msgtype: 'textcard',
          agentid,
          textcard: buildTextcardPayload(notice),
        };
      }
    } else if (requestedStyle === 'news') {
      if (notice.posterUrl || notice.kind === 'archive' || notice.kind === 'companion' || notice.kind === 'test') {
        bodyPayload = {
          touser,
          msgtype: 'news',
          agentid,
          news: { articles: [buildNewsPayload(notice)] },
        };
      } else {
        // System notices without posters render crisply as textcard
        actualStyle = 'textcard';
        bodyPayload = {
          touser,
          msgtype: 'textcard',
          agentid,
          textcard: buildTextcardPayload(notice),
        };
      }
    } else if (requestedStyle === 'textcard') {
      bodyPayload = {
        touser,
        msgtype: 'textcard',
        agentid,
        textcard: buildTextcardPayload(notice),
      };
    } else {
      bodyPayload = {
        touser,
        msgtype: 'text',
        agentid,
        text: { content: buildTextContent(notice) },
      };
    }

    const sendRes = await fetch(`${base}/cgi-bin/message/send?access_token=${encodeURIComponent(tk.token)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(bodyPayload),
      signal: AbortSignal.timeout(15000),
    });
    const sendJson = (await sendRes.json().catch(() => null)) as { errcode?: number; errmsg?: string } | null;
    if (sendJson?.errcode === 0) {
      return {
        ok: true,
        actualStyle,
        msg: `企业微信推送成功 [${WECOM_STYLE_LABELS[actualStyle]}]（接收人：${touser}）${fallbackNote}`,
      };
    }
    if (sendJson?.errcode === 40001 || sendJson?.errcode === 40014 || sendJson?.errcode === 42001) {
      wecomTokenCache.token = '';
      wecomTokenCache.expAt = 0;
    }
    return {
      ok: false,
      actualStyle,
      msg: `企业微信推送失败 [${actualStyle}]：${sendJson?.errmsg || `errcode=${sendJson?.errcode}`}`,
    };
  } catch (err) {
    return { ok: false, actualStyle: requestedStyle, msg: (err as Error).message };
  }
}

export function buildSampleArchiveNotice(opts: {
  embyUrl?: string;
  publicUrl?: string;
  styleLabel?: string;
  posterUrl?: string;
}): WecomRichNotice {
  const nowStr = new Date().toLocaleString('zh-CN', { hour12: false });
  const jump = opts.embyUrl || opts.publicUrl || 'https://www.themoviedb.org/tv/256783';
  const defaultPoster =
    opts.posterUrl ||
    'https://image.tmdb.org/t/p/w500/8fYluTtB3b3HSZ7K8r8o7f3p5oG.jpg';
  return {
    kind: 'archive',
    badge: opts.styleLabel ? `样式预览 · ${opts.styleLabel}` : '已入库',
    title: '成何体统 (2024)',
    subtitle: '本次归档：S02E01–E12（共 12 集）',
    posterUrl: defaultPoster,
    jumpUrl: jump,
    btnText: '打开Emby',
    fields: [
      { label: '画质规格', value: '4K · HEVC · 60FPS · 国语', icon: '🎞️', highlight: true },
      { label: '归档分类', value: '动漫 / 国产动画', icon: '📁' },
      { label: '来源通道', value: '115 原链 · 生成 12 个 STRM', icon: '☁️' },
      { label: '媒体库状态', value: 'Emby 已触发自动刷新', icon: '🔄' },
      { label: '归档路径', value: '根目录/媒体库/动漫/国产动画/成何体统 (2024) {tmdb-256783}/Season 02', icon: '📂' },
    ],
    progress: { have: 36, total: 48, label: '追更进度' },
    detailItems: [
      {
        label: 'S02E01',
        oldName: '成何体统.第2季.01.2160p.60fps.mkv',
        newName: '成何体统 (2024) - S02E01.4K.HEVC.60FPS.mkv',
      },
      {
        label: 'S02E02',
        oldName: '成何体统.第2季.02.2160p.60fps.mkv',
        newName: '成何体统 (2024) - S02E02.4K.HEVC.60FPS.mkv',
      },
      {
        label: 'S02E03',
        oldName: '成何体统.第2季.03.2160p.60fps.mkv',
        newName: '成何体统 (2024) - S02E03.4K.HEVC.60FPS.mkv',
      },
      {
        label: 'S02E12',
        oldName: '成何体统.第2季.12.2160p.60fps.mkv',
        newName: '成何体统 (2024) - S02E12.4K.HEVC.60FPS.mkv',
      },
    ],
    overview: '这是一条 CloudSub 排版样式测试消息。实际入库时将自动展示对应影片的 TMDB 封面、本次归档的准确分集区间、画质标签、洗版清理及 Emby 同步状态。',
    footer: `${nowStr} · 云影订阅 CloudSub`,
  };
}
