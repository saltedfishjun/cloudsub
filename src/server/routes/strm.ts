import type { Express } from 'express';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { normalizeVirtualViewKeys } from '../embyVirtual.ts';
import {
  isAllowed115HlsHost,
  isSafeRedirectCdnUrl,
  resolve115DirectUrlReal,
  resolve115ProDirectUrlReal,
  resolve115VideoPlayReal,
  rewrite115M3u8ToProxy,
  sanitizeClientUserAgent,
  UA_115_PLAY,
  verifyHlsTargetUrl,
  verifyPickCodeSig,
  type P115ResolveErrorKind,
} from '../strm.ts';
import type { BaseRouteDeps, ReconcileEmbyProxyFn } from './types.ts';

export function registerStrmRoutes(
  app: Express,
  deps: BaseRouteDeps
): { reconcileEmbyProxy: ReconcileEmbyProxyFn } {
  const { store, embyProxyManager, port } = deps;

  // =========================================================================
  // Built-in 115 ProAPI Original-Quality 302 Accelerator + Emby 302 Proxy
  // Primary: proapi.115.com/app/chrome/downurl (M115 RSA+XOR) + client UA passthrough -> HTTP 302 (zero bandwidth)
  // Fallback: /files/download (small files) -> /files/video HLS proxy
  // =========================================================================
  const sendRawJson = (res: ServerResponse, statusCode: number, payload: unknown) => {
    res.statusCode = statusCode;
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.end(JSON.stringify(payload));
  };

  const getRawProxyOriginPrefix = (req: IncomingMessage): string => {
    const xfProto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
    const proto = xfProto === 'https' ? 'https' : 'http';
    const xfHost = String(req.headers['x-forwarded-host'] || '').split(',')[0].trim();
    const host = xfHost || String(req.headers.host || '').trim();
    if (host) return `${proto}://${host}`;
    return (store.cfg.strm_base_url || '').trim().replace(/\/+$/, '');
  };
  void getRawProxyOriginPrefix;

  const waitForDrainOrClose = (res: ServerResponse): Promise<boolean> => {
    if (res.destroyed || res.writableEnded) return Promise.resolve(false);
    return new Promise<boolean>((resolve) => {
      const cleanup = () => {
        res.off('drain', onDrain);
        res.off('close', onAbort);
        res.off('error', onAbort);
        res.off('finish', onAbort);
      };
      const onDrain = () => {
        cleanup();
        resolve(!res.destroyed && !res.writableEnded);
      };
      const onAbort = () => {
        cleanup();
        resolve(false);
      };
      res.once('drain', onDrain);
      res.once('close', onAbort);
      res.once('error', onAbort);
      res.once('finish', onAbort);
    });
  };

  const streamDirectUrlToClient = async (
    req: IncomingMessage,
    res: ServerResponse,
    targetUrl: string,
    ua: string,
    attachCookie: boolean
  ) => {
    const controller = new AbortController();
    res.on('close', () => controller.abort());
    try {
      const headers: Record<string, string> = {
        'User-Agent': ua,
        Referer: 'https://115.com/',
      };
      if (attachCookie) {
        headers.Cookie = store.secrets.cookie115;
      }
      if (typeof req.headers.range === 'string' && req.headers.range) {
        headers.Range = req.headers.range;
      }
      const upstream = await fetch(targetUrl, {
        method: req.method === 'HEAD' ? 'HEAD' : 'GET',
        headers,
        redirect: 'follow',
        signal: controller.signal,
      });
      res.statusCode = upstream.status;
      res.setHeader('Access-Control-Allow-Origin', '*');
      for (const h of ['content-type', 'content-length', 'content-range', 'accept-ranges', 'etag']) {
        const val = upstream.headers.get(h);
        if (val) res.setHeader(h, val);
      }
      if (req.method === 'HEAD' || !upstream.body) {
        res.end();
        return;
      }
      const reader = upstream.body.getReader();
      try {
        while (true) {
          if (res.destroyed || res.writableEnded) break;
          const { done, value } = await reader.read();
          if (done) break;
          if (res.destroyed || res.writableEnded) break;
          if (!res.write(Buffer.from(value))) {
            const canContinue = await waitForDrainOrClose(res);
            if (!canContinue) break;
          }
        }
      } finally {
        await reader.cancel().catch(() => {});
      }
      if (!res.destroyed && !res.writableEnded) {
        res.end();
      }
    } catch {
      if (!res.headersSent) {
        res.statusCode = 502;
        res.end();
      } else if (!res.destroyed && !res.writableEnded) {
        res.end();
      }
    }
  };

  const handleStrmPlay = async (req: IncomingMessage, res: ServerResponse) => {
    const urlObj = new URL(req.url || '/', 'http://localhost');
    const pc = String(urlObj.searchParams.get('pc') || '').trim();
    const sig = String(urlObj.searchParams.get('sign') || '').trim();
    const forceHls = urlObj.searchParams.get('hls') === '1';
    const forceProxy = urlObj.searchParams.get('proxy') === '1';

    if (!verifyPickCodeSig(pc, sig, store.secrets.strm_secret)) {
      sendRawJson(res, 403, { ok: false, error: 'STRM 播放签名无效或已失效' });
      return;
    }
    if (!store.secrets.cookie115.trim()) {
      sendRawJson(res, 503, { ok: false, error: '未登录 115 网盘，请先在系统设置完成 115 扫码登录' });
      return;
    }

    const clientUa = sanitizeClientUserAgent(
      typeof req.headers['user-agent'] === 'string' ? req.headers['user-agent'] : ''
    );
    let proError = '';
    let proErrorKind: P115ResolveErrorKind | undefined;
    let directErrorKind: P115ResolveErrorKind | undefined;

    // 1. Primary path: True original-quality 115 ProAPI (/app/chrome/downurl) with client UA passthrough
    //    In 302 mode (default), returns HTTP 302 straight to 115 CDN -> ZERO host video bandwidth!
    //    When proxy=1 is explicitly requested (WebPlayer direct fallback), stream same-origin with Range support.
    if (!forceHls) {
      const proInfo = await resolve115ProDirectUrlReal({
        cookie: store.secrets.cookie115,
        pickCode: pc,
        userAgent: clientUa,
        cacheMin: store.cfg.strm_cache_min,
      });

      if (proInfo.ok && proInfo.url && isSafeRedirectCdnUrl(proInfo.url)) {
        if (store.cfg.strm_redirect_mode === '302' && !forceProxy) {
          res.statusCode = 302;
          res.setHeader('Location', proInfo.url);
          res.setHeader('Cache-Control', 'no-store');
          res.setHeader('Access-Control-Allow-Origin', '*');
          res.setHeader('X-CloudSub-302', proInfo.cached ? '115-proapi-cache' : '115-proapi-live');
          res.end();
          return;
        }
        await streamDirectUrlToClient(req, res, proInfo.url, clientUa, false);
        return;
      }
      proError = proInfo.error || '';
      proErrorKind = proInfo.errorKind;

      // 2. Fallback 1: Legacy /files/download (works for smaller files if ProAPI is temporarily unavailable)
      const directFallback = await resolve115DirectUrlReal({
        cookie: store.secrets.cookie115,
        pickCode: pc,
        userAgent: clientUa,
        cacheMin: store.cfg.strm_cache_min,
      });
      if (directFallback.ok && directFallback.url && isSafeRedirectCdnUrl(directFallback.url)) {
        if (store.cfg.strm_redirect_mode === '302' && !forceProxy) {
          res.statusCode = 302;
          res.setHeader('Location', directFallback.url);
          res.setHeader('Cache-Control', 'no-store');
          res.setHeader('Access-Control-Allow-Origin', '*');
          res.setHeader('X-CloudSub-302', '115-download-fallback');
          res.end();
          return;
        }
        await streamDirectUrlToClient(req, res, directFallback.url, clientUa, true);
        return;
      }
      directErrorKind = directFallback.errorKind;
    }

    // 3. Fallback 2: 115 Online Play API (/files/video -> master m3u8 + authenticated HLS proxy)
    const videoInfo = await resolve115VideoPlayReal({
      cookie: store.secrets.cookie115,
      pickCode: pc,
      cacheMin: store.cfg.strm_cache_min,
    });

    if (videoInfo.ok && videoInfo.videoUrl) {
      if (req.method === 'HEAD') {
        res.statusCode = 200;
        res.setHeader('Content-Type', 'application/vnd.apple.mpegurl; charset=utf-8');
        res.setHeader('Access-Control-Allow-Origin', '*');
        res.setHeader('Cache-Control', 'no-store');
        res.end();
        return;
      }
      try {
        const m3u8Resp = await fetch(videoInfo.videoUrl, {
          headers: {
            Cookie: store.secrets.cookie115,
            'User-Agent': UA_115_PLAY,
            Referer: 'https://115.com/',
            Accept: '*/*',
          },
          redirect: 'follow',
          signal: AbortSignal.timeout(15000),
        });
        if (!m3u8Resp.ok) {
          sendRawJson(res, 502, {
            ok: false,
            error: `拉取 115 HLS 回退播放列表失败 (HTTP ${m3u8Resp.status})`,
          });
          return;
        }
        const m3u8Text = await m3u8Resp.text();
        if (!m3u8Text.includes('#EXTM3U')) {
          sendRawJson(res, 502, {
            ok: false,
            error: '115 回退播放接口未返回有效的 #EXTM3U 列表',
          });
          return;
        }
        const rewritten = rewrite115M3u8ToProxy({
          m3u8Text,
          baseUrl: m3u8Resp.url || videoInfo.videoUrl,
          proxyOriginPrefix: '',
          pickCode: pc,
          pickCodeSig: sig,
          secret: store.secrets.strm_secret,
        });
        res.statusCode = 200;
        res.setHeader('Content-Type', 'application/vnd.apple.mpegurl; charset=utf-8');
        res.setHeader('Access-Control-Allow-Origin', '*');
        res.setHeader('Cache-Control', 'no-store');
        res.end(rewritten);
        return;
      } catch (err) {
        sendRawJson(res, 502, {
          ok: false,
          error: `代理 115 HLS 回退流异常：${(err as Error).message}`,
        });
        return;
      }
    }

    const statusCode = videoInfo.notTranscoded ? 503 : 502;
    const errMsg =
      proError ||
      videoInfo.error ||
      '无法解析 115 播放直链（请确认 115 登录有效且文件未被删除）';
    sendRawJson(res, statusCode, {
      ok: false,
      error: errMsg,
    });

    // Passive 502 dead-link reporting (strictly non-blocking, after HTTP response is ended)
    if (statusCode === 502 && store.cfg.strm_dead_check_enable !== false) {
      const kinds = [proErrorKind, directErrorKind, videoInfo.errorKind];
      const hasBlockingKind = kinds.some(
        (k) => k === 'auth_expired' || k === 'rate_limited' || k === 'not_transcoded'
      );
      const isNotFound = !hasBlockingKind && kinds.includes('not_found');
      if (isNotFound) {
        queueMicrotask(() => {
          store.enqueueDeadStrmVerify(pc, errMsg);
        });
      }
    }
  };

  const handleStrmHls = async (req: IncomingMessage, res: ServerResponse) => {
    const urlObj = new URL(req.url || '/', 'http://localhost');
    const pc = String(urlObj.searchParams.get('pc') || '').trim();
    const sig = String(urlObj.searchParams.get('sign') || '').trim();
    const encodedUrl = String(urlObj.searchParams.get('u') || '').trim();
    const urlSig = String(urlObj.searchParams.get('us') || '').trim();

    if (!verifyPickCodeSig(pc, sig, store.secrets.strm_secret)) {
      sendRawJson(res, 403, { ok: false, error: 'STRM 播放签名无效' });
      return;
    }
    let targetUrl = '';
    try {
      targetUrl = Buffer.from(encodedUrl, 'base64url').toString('utf8');
    } catch {
      sendRawJson(res, 400, { ok: false, error: '无效的 HLS 分片参数' });
      return;
    }
    if (
      !isAllowed115HlsHost(targetUrl) ||
      !verifyHlsTargetUrl(pc, targetUrl, urlSig, store.secrets.strm_secret)
    ) {
      sendRawJson(res, 403, { ok: false, error: 'HLS 代理地址校验失败' });
      return;
    }

    const controller = new AbortController();
    res.on('close', () => controller.abort());

    try {
      const headers: Record<string, string> = {
        Cookie: store.secrets.cookie115,
        'User-Agent': UA_115_PLAY,
        Referer: 'https://115.com/',
        Accept: '*/*',
      };
      if (typeof req.headers.range === 'string' && req.headers.range) {
        headers.Range = req.headers.range;
      }
      const upstream = await fetch(targetUrl, {
        method: req.method === 'HEAD' ? 'HEAD' : 'GET',
        headers,
        redirect: 'follow',
        signal: controller.signal,
      });

      const contentType = String(upstream.headers.get('content-type') || '');
      const pathname = (() => {
        try {
          return new URL(upstream.url || targetUrl).pathname.toLowerCase();
        } catch {
          return '';
        }
      })();
      const isPlaylist =
        pathname.endsWith('.m3u8') || /mpegurl|m3u8/i.test(contentType);

      const sendRewrittenPlaylist = (rawText: string) => {
        const rewritten = rewrite115M3u8ToProxy({
          m3u8Text: rawText,
          baseUrl: upstream.url || targetUrl,
          proxyOriginPrefix: '',
          pickCode: pc,
          pickCodeSig: sig,
          secret: store.secrets.strm_secret,
        });
        res.statusCode = 200;
        res.setHeader('Content-Type', 'application/vnd.apple.mpegurl; charset=utf-8');
        res.setHeader('Access-Control-Allow-Origin', '*');
        res.setHeader('Cache-Control', 'no-store');
        res.end(rewritten);
      };

      if (isPlaylist) {
        if (!upstream.ok) {
          res.statusCode = upstream.status;
          res.setHeader('Access-Control-Allow-Origin', '*');
          res.end();
          return;
        }
        if (req.method === 'HEAD') {
          res.statusCode = 200;
          res.setHeader('Content-Type', 'application/vnd.apple.mpegurl; charset=utf-8');
          res.setHeader('Access-Control-Allow-Origin', '*');
          res.end();
          return;
        }
        const text = await upstream.text();
        sendRewrittenPlaylist(text);
        return;
      }

      if (req.method === 'HEAD' || !upstream.body) {
        res.statusCode = upstream.status;
        res.setHeader('Access-Control-Allow-Origin', '*');
        for (const h of ['content-type', 'content-length', 'content-range', 'accept-ranges', 'etag']) {
          const val = upstream.headers.get(h);
          if (val) res.setHeader(h, val);
        }
        res.end();
        return;
      }

      const reader = upstream.body.getReader();
      const canSniffM3u8 =
        upstream.ok &&
        !/\.(ts|m4s|mp4|mkv|aac|mp3|key)$/i.test(pathname) &&
        !/^(video|audio|image)\//i.test(contentType);
      let firstChunk: Uint8Array | null = null;

      try {
        if (canSniffM3u8) {
          const first = await reader.read();
          if (!first.done && first.value) {
            firstChunk = first.value;
            const headText = Buffer.from(firstChunk.subarray(0, 64)).toString('utf8').replace(/^\uFEFF/, '').trimStart();
            if (headText.startsWith('#EXTM3U')) {
              const chunks: Buffer[] = [Buffer.from(firstChunk)];
              let totalBytes = firstChunk.byteLength;
              while (totalBytes < 2 * 1024 * 1024) {
                const nxt = await reader.read();
                if (nxt.done || !nxt.value) break;
                chunks.push(Buffer.from(nxt.value));
                totalBytes += nxt.value.byteLength;
              }
              sendRewrittenPlaylist(Buffer.concat(chunks).toString('utf8'));
              return;
            }
          } else {
            res.statusCode = upstream.status;
            res.setHeader('Access-Control-Allow-Origin', '*');
            res.end();
            return;
          }
        }

        res.statusCode = upstream.status;
        res.setHeader('Access-Control-Allow-Origin', '*');
        for (const h of ['content-type', 'content-length', 'content-range', 'accept-ranges', 'etag']) {
          const val = upstream.headers.get(h);
          if (val) res.setHeader(h, val);
        }

        if (firstChunk && !res.destroyed && !res.writableEnded) {
          if (!res.write(Buffer.from(firstChunk))) {
            const canContinue = await waitForDrainOrClose(res);
            if (!canContinue) return;
          }
        }

        while (true) {
          if (res.destroyed || res.writableEnded) break;
          const { done, value } = await reader.read();
          if (done) break;
          if (res.destroyed || res.writableEnded) break;
          if (!res.write(Buffer.from(value))) {
            const canContinue = await waitForDrainOrClose(res);
            if (!canContinue) break;
          }
        }
      } finally {
        await reader.cancel().catch(() => {});
      }
      if (!res.destroyed && !res.writableEnded) {
        res.end();
      }
    } catch {
      if (!res.headersSent) {
        res.statusCode = 502;
        res.end();
      } else if (!res.destroyed && !res.writableEnded) {
        res.end();
      }
    }
  };

  const reconcileEmbyProxy = () =>
    embyProxyManager.reconcile({
      enable: Boolean(store.cfg.emby_proxy_enable),
      port: Number(store.cfg.emby_proxy_port || 8095),
      mainPort: port,
      getContext: () => ({
        serverMode: store.cfg.emby_server_mode === 'pure_standalone' ? 'pure_standalone' : 'proxy',
        posterDeliveryMode: store.cfg.poster_delivery_mode === 'proxy_cache' ? 'proxy_cache' : 'smart_302',
        standalone: {
          serverId: store.getStandaloneServerId(),
          serverName: store.cfg.emby_standalone_server_name || 'CloudSub Emby',
          username: store.cfg.emby_standalone_username || 'admin',
          passwordHash: store.secrets.emby_standalone_password_hash || '',
          envPasswordOverride: (process.env.CLOUDSUB_EMBY_PASSWORD || '').trim() || undefined,
          apiKey: store.secrets.emby_api_key || '',
          cookie115: store.secrets.cookie115,
          strmCacheMin: store.cfg.strm_cache_min,
          posterDeliveryMode: store.cfg.poster_delivery_mode === 'proxy_cache' ? 'proxy_cache' : 'smart_302',
          virtualLibsEnable: Boolean(store.cfg.instant_virtual_libs_enable),
          virtualSource: store.cfg.instant_virtual_source || 'douban',
          virtualLibs: normalizeVirtualViewKeys(store.cfg.instant_virtual_libs),
          virtualLibSize: Math.max(60, Math.min(300, Number(store.cfg.instant_virtual_lib_size || 200))),
          virtualRefreshHours: Math.max(1, Math.min(72, Number(store.cfg.instant_virtual_refresh_hours || 6))),
          tmdbBase: store.cfg.tmdb_base,
          tmdbApiKey: store.secrets.tmdb_api_key,
          fallbackRankings: store.rankings,
          getCloudTitles: () => store.getStandaloneCloudTitles(),
          saveCloudTitles: (titles) => store.saveStandaloneCloudTitles(titles),
          getWatchStates: () => store.getStandaloneWatchStates(),
          saveWatchState: (itemId, patch) => store.saveStandaloneWatchState(itemId, patch),
          getSessions: () => store.getStandaloneSessions(),
          saveSessions: (sessions) => store.saveStandaloneSessions(sessions),
          isSubscribed: (tmdbId, mediaType) =>
            store.subs.some((s) => s.tmdb_id === tmdbId && s.media_type === mediaType),
          getSubscriptionInfo: (tmdbId, mediaType) => {
            const found = store.subs.find((s) => s.tmdb_id === tmdbId && s.media_type === mediaType);
            return { subscribed: Boolean(found), subSource: found?.sub_source };
          },
          onLog: (level, stage, msg) => store.addLog(level, stage, msg),
        },
        embyUrl: store.cfg.emby_url,
        embyApiKey: store.secrets.emby_api_key,
        cookie115: store.secrets.cookie115,
        strmRoot: store.cfg.strm_dir,
        strmCacheMin: store.cfg.strm_cache_min,
        strmRedirectMode: store.cfg.strm_redirect_mode,
        instantEnable: Boolean(store.cfg.instant_enable),
        virtualLibsEnable: Boolean(store.cfg.instant_virtual_libs_enable),
        virtualSource: store.cfg.instant_virtual_source || 'douban',
        virtualLibs: normalizeVirtualViewKeys(store.cfg.instant_virtual_libs),
        virtualLibSize: Math.max(60, Math.min(300, Number(store.cfg.instant_virtual_lib_size || 200))),
        virtualRefreshHours: Math.max(1, Math.min(72, Number(store.cfg.instant_virtual_refresh_hours || 6))),
        hideInLibrary: Boolean(store.cfg.instant_hide_in_library),
        unfavProtectManual: store.cfg.instant_unfav_protect_manual !== false,
        watchPromoteMin: Number(store.cfg.instant_watch_promote_min ?? 5),
        watchPromotePct: Number(store.cfg.instant_watch_promote_pct ?? 15),
        noSourceAutoSub: Boolean(store.cfg.instant_no_source_auto_sub),
        tmdbBase: store.cfg.tmdb_base,
        tmdbApiKey: store.secrets.tmdb_api_key,
        fallbackRankings: store.rankings,
        isSubscribed: (tmdbId, mediaType) =>
          store.subs.some((s) => s.tmdb_id === tmdbId && s.media_type === mediaType),
        getSubscriptionInfo: (tmdbId, mediaType) => {
          const found = store.subs.find((s) => s.tmdb_id === tmdbId && s.media_type === mediaType);
          return { subscribed: Boolean(found), subSource: found?.sub_source };
        },
        isInLibrary: (tmdbId, mediaType) =>
          store.library.some((l) => l.tmdb_id === tmdbId && l.media_type === mediaType),
        onVirtualPlay: (parsed) =>
          store.resolveVirtualEmbyPlayReal({
            mediaType: parsed.mediaType,
            tmdbId: parsed.tmdbId,
            season: parsed.season,
            episode: parsed.episode,
          }),
        onVirtualProgress: (info) => store.handleVirtualEmbyProgressReal(info),
        onVirtualFavorite: (parsed, isFavorite) =>
          store.handleVirtualEmbyFavoriteReal({ parsed, isFavorite }),
        onLog: (level, stage, msg) => store.addLog(level, stage, msg),
        handleStrmPlay,
        handleStrmHls,
      }),
    });

  app.get('/api/strm/play', handleStrmPlay);
  app.head('/api/strm/play', handleStrmPlay);
  app.get('/api/strm/hls', handleStrmHls);
  app.head('/api/strm/hls', handleStrmHls);

  // Round 5 Phase 3/4: STRM hygiene endpoint (dry-run by default)
  // Supports cleanOutOfRange (Phase 3) and checkDeadLinks (Phase 4)
  app.post('/api/strm/hygiene', async (req, res) => {
    const body = req.body && typeof req.body === 'object' ? (req.body as Record<string, unknown>) : {};
    const dry = body.dry === false ? false : true;
    const checkDeadLinks = body.checkDeadLinks === true;
    const cleanOutOfRange =
      typeof body.cleanOutOfRange === 'boolean' ? body.cleanOutOfRange : !checkDeadLinks;
    const onlyTmdbIds = Array.isArray(body.onlyTmdbIds)
      ? body.onlyTmdbIds
          .map((n) => Number(n))
          .filter((n) => Number.isFinite(n) && n > 0)
      : undefined;
    const maxProbes =
      typeof body.maxProbes === 'number' && Number.isFinite(body.maxProbes) && body.maxProbes > 0
        ? Math.max(1, Math.min(30, Math.floor(body.maxProbes)))
        : undefined;

    const result = await store.runStrmHygieneReal({
      dry,
      cleanOutOfRange,
      checkDeadLinks,
      onlyTmdbIds,
      maxProbes,
    });
    if (
      !dry &&
      ((result.outOfRange?.deletedStrmCount || 0) > 0 ||
        (result.deadLinks?.deletedStrmCount || 0) > 0)
    ) {
      embyProxyManager.clearMediaCache();
    }
    res.status(result.ok ? 200 : 400).json(result);
  });

  return { reconcileEmbyProxy };
}
