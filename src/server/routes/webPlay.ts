import type { Express, Request } from 'express';
import { isValidCloudShareUrl } from '../drivers.ts';
import {
  isAllowed115HlsHost,
  isSafeRedirectCdnUrl,
  resolve115DirectUrlReal,
  resolve115ProDirectUrlReal,
  resolve115VideoPlayReal,
  signHlsTargetUrl,
  signPickCode,
  UA_115_PLAY,
  verifyPickCodeSig,
} from '../strm.ts';
import { convertSubtitleToWebVtt, decodeSubtitleBuffer } from '../subtitleVtt.ts';
import type { PanSouItem } from '../../types/cloudsub.ts';
import type { BaseRouteDeps } from './types.ts';

export function registerWebPlayRoutes(app: Express, deps: BaseRouteDeps): void {
  const { store, port } = deps;

  // ============================================================================
  // Web Cinema Direct Playback, Subtitle WebVTT Proxy & External Player Launcher
  // ============================================================================
  const buildExternalBaseOrigin = (req: Request): string => {
    const cfgPub = (store.cfg.public_url || '').trim().replace(/\/+$/, '');
    if (/^https?:\/\//i.test(cfgPub)) return cfgPub;
    const cfgStrm = (store.cfg.strm_base_url || '').trim().replace(/\/+$/, '');
    if (/^https?:\/\//i.test(cfgStrm) && !cfgStrm.includes('127.0.0.1')) return cfgStrm;
    const proto = String(req.headers['x-forwarded-proto'] || req.protocol || 'http').split(',')[0].trim();
    const host = String(req.headers['x-forwarded-host'] || req.headers.host || `127.0.0.1:${port}`).split(',')[0].trim();
    return `${proto}://${host}`;
  };

  app.post('/api/web-play/stream', async (req, res) => {
    const body = (req.body || {}) as { pick_code?: string; quality?: string; force_refresh?: boolean };
    const pickCode = String(body.pick_code || '').trim();
    if (!pickCode) {
      res.status(400).json({ ok: false, error: '缺少 pick_code 参数' });
      return;
    }
    if (!store.secrets.cookie115.trim()) {
      res.status(400).json({ ok: false, error: '尚未登录 115 网盘，无法解析播放地址' });
      return;
    }

    // Security check: only allow pickCodes indexed in Cloud Library or active instant-ingest tasks
    const authz = store.findAuthorizedPlayPickCode(pickCode);
    if (!authz.allowed || authz.kind === 'subtitle') {
      res.status(403).json({ ok: false, error: '该文件不在当前 115 片库索引或即时点播任务中，拒绝访问' });
      return;
    }

    const secret = store.secrets.strm_secret;
    const pcSig = signPickCode(pickCode, secret);
    const origin = buildExternalBaseOrigin(req);
    const directPlayUrl = `${origin}/api/strm/play?pc=${encodeURIComponent(pickCode)}&sign=${encodeURIComponent(pcSig)}`;
    const directProxyUrl = `/api/strm/play?pc=${encodeURIComponent(pickCode)}&sign=${encodeURIComponent(pcSig)}&proxy=1`;

    const externalPlayers = {
      infuse: `infuse://x-callback-url/play?url=${encodeURIComponent(directPlayUrl)}`,
      iina: `iina://weblink?url=${encodeURIComponent(directPlayUrl)}`,
      potplayer: `potplayer://${directPlayUrl}`,
      vlc: `vlc://${directPlayUrl}`,
      mpv: `mpv://${directPlayUrl}`,
    };

    const hlsInfo = await resolve115VideoPlayReal({
      cookie: store.secrets.cookie115,
      pickCode,
      cacheMin: store.cfg.strm_cache_min,
      forceRefresh: Boolean(body.force_refresh),
    });

    const wrapSignedHls = (rawHlsUrl: string): string => {
      const cleaned = String(rawHlsUrl || '').trim();
      if (!/^https?:\/\//i.test(cleaned) || !isAllowed115HlsHost(cleaned)) return '';
      const u = Buffer.from(cleaned, 'utf8').toString('base64url');
      const us = signHlsTargetUrl(pickCode, cleaned, secret);
      return `/api/strm/hls?pc=${encodeURIComponent(pickCode)}&sign=${encodeURIComponent(pcSig)}&u=${encodeURIComponent(u)}&us=${encodeURIComponent(us)}`;
    };

    const defLabels: Record<string, string> = {
      '100': '原画转码',
      '5': '4K 超清',
      '4': '1080P 蓝光',
      '3': '720P 超清',
      '2': '标清',
      '1': '流畅',
    };

    const qualities: Array<{ key: string; label: string; url: string }> = [];
    if (hlsInfo.ok && hlsInfo.definitions) {
      const sortedKeys = Object.keys(hlsInfo.definitions).sort((a, b) => Number(b) - Number(a));
      for (const k of sortedKeys) {
        const rawVal = String(hlsInfo.definitions[k] || '').trim();
        if (!/^https?:\/\//i.test(rawVal)) continue;
        const signed = wrapSignedHls(rawVal);
        if (signed) {
          qualities.push({ key: k, label: defLabels[k] || `清晰度 ${k}`, url: signed });
        }
      }
    }

    let primaryHlsUrl = '';
    if (body.quality && qualities.length > 0) {
      primaryHlsUrl = qualities.find((q) => q.key === body.quality)?.url || '';
    }
    if (!primaryHlsUrl && hlsInfo.ok && hlsInfo.videoUrl) {
      primaryHlsUrl = wrapSignedHls(hlsInfo.videoUrl);
    }
    if (!primaryHlsUrl && qualities.length > 0) {
      primaryHlsUrl = qualities[0].url;
    }

    if (!primaryHlsUrl) {
      let hostHint = '';
      if (hlsInfo.videoUrl) {
        try {
          hostHint = ` (upstream=${new URL(hlsInfo.videoUrl).hostname})`;
        } catch {
          hostHint = ' (invalid url)';
        }
      }
      store.addLog(
        'WARN',
        '网页播放',
        `解析 115 在线转码流失败 [pc=${pickCode}]${hostHint}：${hlsInfo.error || '未返回可用 m3u8 地址'}`
      );
    }

    res.json({
      ok: true,
      pickCode,
      fileName: hlsInfo.fileName || authz.fileName || '',
      fileSize: hlsInfo.fileSize || authz.sizeBytes || 0,
      durationSec: hlsInfo.durationSec,
      width: hlsInfo.width,
      height: hlsInfo.height,
      fetchedAt: Date.now(),
      hlsUrl: primaryHlsUrl || undefined,
      qualities,
      directPlayUrl,
      directProxyUrl,
      externalPlayers,
      notTranscoded: Boolean(hlsInfo.notTranscoded || (!primaryHlsUrl && !hlsInfo.ok)),
      error: !primaryHlsUrl ? hlsInfo.error || '115 云端转码流暂不可用，可点击「浏览器直连原画试播」或唤起本地播放器' : undefined,
    });
  });

  app.get('/api/web-play/subtitle', async (req, res) => {
    const pc = String(req.query.pc || '').trim();
    const sig = String(req.query.sign || '').trim();
    const ext = String(req.query.ext || 'srt').trim().toLowerCase();
    if (!pc || !sig || !verifyPickCodeSig(pc, sig, store.secrets.strm_secret)) {
      res.status(403).send('Forbidden');
      return;
    }
    const authz = store.findAuthorizedPlayPickCode(pc);
    if (!authz.allowed || authz.kind !== 'subtitle') {
      res.status(403).send('Forbidden subtitle');
      return;
    }
    if (!store.secrets.cookie115.trim()) {
      res.status(503).send('115 not configured');
      return;
    }
    try {
      const r = await resolve115ProDirectUrlReal({
        cookie: store.secrets.cookie115,
        pickCode: pc,
        userAgent: UA_115_PLAY,
        cacheMin: store.cfg.strm_cache_min,
      });
      const subUrl =
        r.ok && r.url
          ? r.url
          : (
              await resolve115DirectUrlReal({
                cookie: store.secrets.cookie115,
                pickCode: pc,
                userAgent: UA_115_PLAY,
                cacheMin: store.cfg.strm_cache_min,
              })
            ).url;
      if (!subUrl || !isSafeRedirectCdnUrl(subUrl)) {
        res.status(502).send('Failed to resolve subtitle');
        return;
      }
      const upstream = await fetch(subUrl, {
        headers: { 'User-Agent': UA_115_PLAY },
        signal: AbortSignal.timeout(12_000),
      });
      if (!upstream.ok) {
        res.status(502).send('Upstream subtitle error');
        return;
      }
      const MAX_SUBTITLE_BYTES = 5 * 1024 * 1024;
      const len = Number(upstream.headers.get('content-length') || 0);
      if (len > MAX_SUBTITLE_BYTES) {
        await upstream.body?.cancel().catch(() => {});
        res.status(413).send('Subtitle too large');
        return;
      }
      let buf: Buffer;
      if (upstream.body) {
        const reader = upstream.body.getReader();
        const chunks: Buffer[] = [];
        let total = 0;
        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            if (!value || value.byteLength === 0) continue;
            total += value.byteLength;
            if (total > MAX_SUBTITLE_BYTES) {
              await reader.cancel().catch(() => {});
              res.status(413).send('Subtitle too large');
              return;
            }
            chunks.push(Buffer.from(value));
          }
        } finally {
          reader.releaseLock();
        }
        buf = Buffer.concat(chunks, total);
      } else {
        buf = Buffer.from(await upstream.arrayBuffer());
        if (buf.length > MAX_SUBTITLE_BYTES) {
          res.status(413).send('Subtitle too large');
          return;
        }
      }
      const vtt = convertSubtitleToWebVtt(decodeSubtitleBuffer(buf), ext);
      res.setHeader('Content-Type', 'text/vtt; charset=utf-8');
      res.setHeader('Cache-Control', 'private, max-age=3600');
      res.send(vtt);
    } catch {
      res.status(502).send('Subtitle conversion failed');
    }
  });

  app.post('/api/web-play/progress', (req, res) => {
    const body = (req.body || {}) as {
      item_id?: string;
      position_sec?: number;
      runtime_sec?: number;
      played?: boolean;
    };
    const itemId = String(body.item_id || '').trim();
    if (!itemId || itemId.length > 120) {
      res.status(400).json({ ok: false, error: '无效的 item_id' });
      return;
    }
    const posSec = Math.max(0, Number(body.position_sec || 0));
    const rtSec = Math.max(0, Number(body.runtime_sec || 0));
    const posTicks = Math.round(posSec * 10_000_000);
    const rtTicks = Math.round(rtSec * 10_000_000);
    const isComplete = body.played === true || (rtTicks > 0 && posTicks / rtTicks >= 0.9);
    const prev = store.getStandaloneWatchStates()[itemId];
    const saved = store.saveStandaloneWatchState(itemId, {
      positionTicks: isComplete ? 0 : posTicks,
      runtimeTicks: rtTicks || prev?.runtimeTicks || 0,
      played: isComplete ? true : body.played === false ? false : Boolean(prev?.played),
      playCount: isComplete ? (prev?.playCount || 0) + 1 : prev?.playCount || 0,
      lastPlayedAt: Math.floor(Date.now() / 1000),
    });
    res.json({ ok: true, state: saved });
  });

  app.post('/api/web-play/trial', async (req, res) => {
    const body = (req.body || {}) as {
      tmdb_id?: number;
      media_type?: 'movie' | 'tv';
      season?: number;
      episode?: number;
      prefetched_candidates?: unknown;
    };
    const tmdbId = Number(body.tmdb_id || 0);
    const mediaType = body.media_type === 'tv' ? 'tv' : 'movie';
    if (!tmdbId) {
      res.status(400).json({ ok: false, msg: '缺少影片 TMDB / 豆瓣 ID' });
      return;
    }

    const prefetchedCandidates: PanSouItem[] = [];
    if (Array.isArray(body.prefetched_candidates)) {
      for (const raw of body.prefetched_candidates.slice(0, 30)) {
        if (!raw || typeof raw !== 'object') continue;
        const r = raw as Record<string, unknown>;
        const cloud = r.cloud === '115' || r.cloud === 'aliyun' ? r.cloud : null;
        const url = typeof r.url === 'string' ? r.url.trim().slice(0, 500) : '';
        const valid =
          r.valid === 'ok' || r.valid === 'dead' || r.valid === 'unknown' ? r.valid : 'unknown';
        if (!cloud || !url || valid === 'dead' || !isValidCloudShareUrl(url)) continue;
        prefetchedCandidates.push({
          id: typeof r.id === 'string' && r.id.trim() ? r.id.trim().slice(0, 64) : `pf_${prefetchedCandidates.length}`,
          cloud,
          url,
          pw: typeof r.pw === 'string' ? r.pw.trim().slice(0, 32) : '',
          note: typeof r.note === 'string' ? r.note.trim().slice(0, 300) : '',
          datetime: typeof r.datetime === 'string' ? r.datetime.trim().slice(0, 64) : '',
          valid,
          vmsg: typeof r.vmsg === 'string' ? r.vmsg.trim().slice(0, 120) : '',
          score: Number.isFinite(Number(r.score)) ? Number(r.score) : 0,
          size_gb: Number.isFinite(Number(r.size_gb)) ? Number(r.size_gb) : undefined,
          tags: Array.isArray(r.tags)
            ? r.tags.filter((t): t is string => typeof t === 'string').slice(0, 10)
            : [],
        });
      }
    }

    const outcome = await store.resolveVirtualEmbyPlayReal({
      mediaType,
      tmdbId,
      season: body.season ? Number(body.season) : undefined,
      episode: body.episode ? Number(body.episode) : undefined,
      prefetchedCandidates: prefetchedCandidates.length > 0 ? prefetchedCandidates : undefined,
    });
    if (outcome.outcome === 'stream' && outcome.pickCode) {
      const trialItemId = `cs_tmdb_${mediaType}_${tmdbId}${body.season ? `_s${body.season}` : ''}${body.episode ? `_e${body.episode}` : ''}`;
      store.registerAuthorizedTempPickCode(outcome.pickCode, outcome.fileName || '', trialItemId);
      res.json({
        ok: true,
        status: 'ready',
        itemId: trialItemId,
        pickCode: outcome.pickCode,
        fileName: outcome.fileName || '',
        msg: outcome.message,
      });
      return;
    }
    res.json({
      ok: false,
      status: outcome.outcome,
      msg: outcome.message || '未找到可用网盘片源，已按规则处理',
    });
  });
}
