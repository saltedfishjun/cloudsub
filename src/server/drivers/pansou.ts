import crypto from 'node:crypto';
import type { PanSouItem } from '../../types/cloudsub.ts';
import { extractFansubGroupFromTitle } from '../matcher.ts';
import { UA_WEB } from './common.ts';
import { parseMikanSizeGb } from './mikan.ts';
import { extractMagnetInfoHash, isValidMagnetUrl } from './share.ts';
import { validateServiceUrl } from './urlSafety.ts';

function extractPanSouTags(note: string): string[] {
  const tags: string[] = [];
  if (/4K|2160P/i.test(note)) tags.push('4K');
  else if (/1080P/i.test(note)) tags.push('1080P');
  if (/REMUX/i.test(note)) tags.push('REMUX');
  if (/DV|Dolby|杜比/i.test(note)) tags.push('DOVI');
  if (/HDR/i.test(note)) tags.push('HDR');
  if (/60fps|60帧/i.test(note)) tags.push('60FPS');
  if (/HEVC|H\.?265|x265/i.test(note)) tags.push('HEVC');
  return tags;
}

function extractMagnetDisplayName(url: string): string {
  const m = String(url || '').match(/[?&]dn=([^&]+)/i);
  if (!m) return '';
  try {
    return decodeURIComponent(m[1].replace(/\+/g, ' ')).trim();
  } catch {
    return m[1].trim();
  }
}

// ============================================================================
// 2. PanSou Real Search & Link Liveness Check Driver
// ============================================================================
export async function searchPanSouReal(params: {
  pansouUrl: string;
  kw: string;
  checkLinks?: boolean;
  includeMagnet?: boolean;
  magnetLimit?: number;
}): Promise<{ ok: boolean; items: PanSouItem[]; error?: string }> {
  const base = (params.pansouUrl || '').trim().replace(/\/+$/, '');
  if (!base) {
    return { ok: false, items: [], error: '未配置 PanSou 地址' };
  }
  const chk = validateServiceUrl(base, { allowLan: true });
  if (!chk.ok) {
    return { ok: false, items: [], error: `PanSou 地址无效：${chk.reason}` };
  }

  const includeMagnet = Boolean(params.includeMagnet);
  const magnetLimit = Math.max(1, Math.min(100, Math.floor(params.magnetLimit ?? 30)));

  try {
    const qs = new URLSearchParams({
      kw: params.kw,
      cloud_types: includeMagnet ? '115,aliyun,magnet' : '115,aliyun',
      res: 'all',
    });
    const res = await fetch(`${base}/api/search?${qs.toString()}`, {
      headers: { 'User-Agent': UA_WEB, Accept: 'application/json' },
      signal: AbortSignal.timeout(25000),
    });
    if (!res.ok) {
      return { ok: false, items: [], error: `PanSou HTTP ${res.status}` };
    }
    const json = (await res.json()) as {
      data?: {
        merged_by_type?: Record<
          string,
          Array<{ url?: string; password?: string; note?: string; datetime?: string; source?: string }>
        >;
      };
    };

    const merged = json?.data?.merged_by_type || {};
    const shareList: PanSouItem[] = [];
    const seenShareUrls = new Set<string>();
    const has115 = Array.isArray(merged['115']) && merged['115'].length > 0;
    const hasAli = Array.isArray(merged['aliyun']) && merged['aliyun'].length > 0;
    const perCloudCap = has115 && hasAli ? 35 : 60;

    for (const cloudKey of ['115', 'aliyun'] as const) {
      const list = merged[cloudKey] || [];
      let cloudCount = 0;
      for (const it of list) {
        if (cloudCount >= perCloudCap || shareList.length >= 60) break;
        const url = String(it.url || '').trim();
        if (!url || isValidMagnetUrl(url) || seenShareUrls.has(url)) continue;
        seenShareUrls.add(url);
        const id = `ps_${crypto.createHash('md5').update(url).digest('hex').slice(0, 12)}`;
        const note = String(it.note || params.kw).trim();
        shareList.push({
          id,
          cloud: cloudKey,
          source: 'pansou',
          link_type: 'share',
          url,
          pw: String(it.password || '').trim(),
          note,
          datetime: String(it.datetime || '').slice(0, 16),
          valid: 'unknown',
          vmsg: '未验活',
          score: 0.78,
          size_gb: parseMikanSizeGb(note),
          tags: extractPanSouTags(note),
          subgroup: extractFansubGroupFromTitle(note) || undefined,
        });
        cloudCount += 1;
      }
    }

    const magnetList: PanSouItem[] = [];
    if (includeMagnet) {
      const seenMagnetHashes = new Set<string>();
      for (const it of merged['magnet'] || []) {
        if (magnetList.length >= magnetLimit) break;
        const url = String(it.url || '').trim();
        if (!url || !isValidMagnetUrl(url)) continue;
        const infoHash = extractMagnetInfoHash(url);
        if (!infoHash || seenMagnetHashes.has(infoHash)) continue;
        seenMagnetHashes.add(infoHash);
        const note =
          String(it.note || '').trim() || extractMagnetDisplayName(url) || String(params.kw || '').trim();
        magnetList.push({
          id: `ps_mag_${infoHash.slice(0, 12)}`,
          cloud: '115',
          source: 'pansou',
          link_type: 'magnet',
          url,
          pw: '',
          note,
          datetime: String(it.datetime || '').slice(0, 16),
          valid: 'ok',
          vmsg: 'PanSou 磁力源（115 云下载）',
          score: 0.78,
          size_gb: parseMikanSizeGb(note),
          tags: extractPanSouTags(note),
          subgroup: extractFansubGroupFromTitle(note) || undefined,
        });
      }
    }

    // Optional link liveness check for top 30 share candidates ONLY (never send magnets to /api/check/links)
    if (params.checkLinks && shareList.length > 0) {
      try {
        const head = shareList.slice(0, 30);
        const checkResp = await fetch(`${base}/api/check/links`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'User-Agent': UA_WEB },
          body: JSON.stringify({
            view_token: 'cloudsub',
            items: head.map((x) => ({ disk_type: x.cloud, url: x.url, password: x.pw })),
          }),
          signal: AbortSignal.timeout(20000),
        });
        if (checkResp.ok) {
          const checkJson = (await checkResp.json()) as {
            results?: Array<{ url?: string; state?: string; summary?: string }>;
          };
          const byUrl = new Map((checkJson.results || []).map((r) => [r.url || '', r]));
          for (const item of head) {
            const hit = byUrl.get(item.url);
            if (!hit) continue;
            const st = String(hit.state || '').toLowerCase();
            if (st === 'valid' || st === 'ok' || st === 'alive') {
              item.valid = 'ok';
              item.vmsg = hit.summary || '链接有效';
            } else if (st === 'invalid' || st === 'dead' || st === 'expired') {
              item.valid = 'dead';
              item.vmsg = hit.summary || '链接已失效';
            } else {
              item.vmsg = hit.summary || '未知状态';
            }
          }
        }
      } catch (err) {
        // Non-fatal: return unchecked search results, but log the PanSou link liveness check failure.
        console.warn('[CloudSub:pansou] Link liveness check failed:', err);
      }
    }

    return { ok: true, items: [...shareList.slice(0, 60), ...magnetList.slice(0, magnetLimit)] };
  } catch (err) {
    return { ok: false, items: [], error: (err as Error).message };
  }
}
