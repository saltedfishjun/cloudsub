/**
 * True Emby 302 Reverse Proxy Server (like go-emby2alist / emby2Alist).
 *
 * Exposes a dedicated port (default 8095) that transparently reverse-proxies
 * the user's entire Emby server (Web UI, API, posters, subtitles, playback progress,
 * and WebSockets `/embywebsocket` / `/socket`), while intercepting direct video
 * playback endpoints (`/(emby/)?videos/:id/(stream|original).*` and `Items/:id/Download`)
 * to resolve 115 STRM items via 115 ProAPI (`proapi.115.com/app/chrome/downurl`) with
 * the playing client's real User-Agent and return HTTP 302 directly to 115 CDN.
 *
 * Security boundaries:
 * - Strictly locked to the configured & validated `emby_url` (never proxies arbitrary hosts).
 * - Never exposes CloudSub admin UI or management API routes on this port.
 * - Only mounts `/api/health`, `/api/strm/play`, `/api/strm/hls` alongside Emby proxy routes.
 * - Strips CRLF from forwarded User-Agent and validates returned 115 CDN redirect URLs.
 */

import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import https from 'node:https';
import net from 'node:net';
import tls from 'node:tls';
import {
  extractPickCodeFromStrmContent,
  isSafeRedirectCdnUrl,
  resolve115DirectUrlReal,
  resolve115ProDirectUrlReal,
  resolvePickCodeFromEmbyMediaPath,
  sanitizeClientUserAgent,
} from './strm.ts';
import { validateServiceUrl } from './drivers.ts';

export interface EmbyProxyContext {
  embyUrl: string;
  embyApiKey: string;
  cookie115: string;
  strmRoot: string;
  strmCacheMin: number;
  strmRedirectMode: '302' | 'proxy';
  instantEnable?: boolean;
  instantSearchPrefix?: string;
  instantSearchDelaySec?: number;
  onInstantSearch?: (query: string) => void;
  onLog?: (level: 'INFO' | 'WARN' | 'ERROR', stage: string, msg: string) => void;
  handleStrmPlay?: (req: IncomingMessage, res: ServerResponse) => Promise<void> | void;
  handleStrmHls?: (req: IncomingMessage, res: ServerResponse) => Promise<void> | void;
}

export interface EmbyProxyStatusSnapshot {
  enabled: boolean;
  listening: boolean;
  port: number;
  target: string;
  redirects302: number;
  proxied: number;
  cacheHits: number;
  fallbacks: number;
  wsConnections: number;
  lastError: string;
}

interface MediaSourceCacheEntry {
  pickCode: string | null; // null caches negative lookups for local non-115 files
  fileName?: string;
  expiresAt: number;
}

const EMBY_VIDEO_STREAM_RE = /^\/(?:emby\/)?videos\/([^/?]+)\/(stream|original)(?:\.[^/?]+)?$/i;
const EMBY_ITEM_DOWNLOAD_RE = /^\/(?:emby\/)?items\/([^/?]+)\/download$/i;
const EMBY_PLAYBACK_INFO_RE = /^\/(?:emby\/)?items\/([^/?]+)\/playbackinfo$/i;
const EMBY_SEARCH_ROUTE_RE = /^\/(?:emby\/)?(?:search\/hints|users\/[^/?]+\/items|items)$/i;

const HOP_BY_HOP_HEADERS = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
]);

function extractEmbyAuthToken(req: IncomingMessage, urlObj: URL, fallbackApiKey: string): string {
  const fromQuery =
    urlObj.searchParams.get('api_key') ||
    urlObj.searchParams.get('X-Emby-Token') ||
    urlObj.searchParams.get('x-emby-token') ||
    '';
  if (fromQuery.trim()) return fromQuery.trim();

  const headerToken =
    (typeof req.headers['x-emby-token'] === 'string' && req.headers['x-emby-token']) ||
    (typeof req.headers['x-mediabrowser-token'] === 'string' && req.headers['x-mediabrowser-token']) ||
    '';
  if (headerToken.trim()) return headerToken.trim();

  const authHeader = String(req.headers['x-emby-authorization'] || req.headers.authorization || '');
  const m = authHeader.match(/Token="([^"]+)"/i);
  if (m && m[1]?.trim()) return m[1].trim();

  return fallbackApiKey.trim();
}

function getIncomingOrigin(req: IncomingMessage): string {
  const xfProto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
  const proto = xfProto === 'https' ? 'https' : 'http';
  const xfHost = String(req.headers['x-forwarded-host'] || '').split(',')[0].trim();
  const host = xfHost || String(req.headers.host || '127.0.0.1');
  return `${proto}://${host}`;
}

function isExplicitTranscodeRequest(urlObj: URL, kind: 'stream' | 'original' | 'download'): boolean {
  if (kind === 'original' || kind === 'download') return false;
  const staticParam = (urlObj.searchParams.get('Static') || urlObj.searchParams.get('static') || '').toLowerCase();
  if (staticParam === 'true' || staticParam === '1') return false;
  if (staticParam === 'false' || staticParam === '0') return true;
  // If client explicitly requests video transcoding parameters without Static=true
  if (
    urlObj.searchParams.has('TranscodingProtocol') ||
    urlObj.searchParams.has('VideoBitrate') ||
    urlObj.searchParams.has('MaxStreamingBitrate')
  ) {
    return true;
  }
  return false;
}

export class Emby302ProxyManager {
  private server: http.Server | null = null;
  private activeSockets = new Set<net.Socket>();
  private currentPort = 0;
  private enabled = false;
  private listening = false;
  private lastError = '';
  private getContext: (() => EmbyProxyContext) | null = null;
  private mediaSourceCache = new Map<string, MediaSourceCacheEntry>();
  private instantSearchDedup = new Map<string, number>();
  private instantSearchTimers = new Map<
    string,
    { timer: ReturnType<typeof setTimeout>; query: string }
  >();
  private stats = {
    redirects302: 0,
    proxied: 0,
    cacheHits: 0,
    fallbacks: 0,
    wsConnections: 0,
  };

  getStatus(): EmbyProxyStatusSnapshot {
    const target = this.getContext ? this.getContext().embyUrl.trim() : '';
    return {
      enabled: this.enabled,
      listening: this.listening,
      port: this.currentPort,
      target,
      redirects302: this.stats.redirects302,
      proxied: this.stats.proxied,
      cacheHits: this.stats.cacheHits,
      fallbacks: this.stats.fallbacks,
      wsConnections: this.stats.wsConnections,
      lastError: this.lastError,
    };
  }

  clearMediaCache(): void {
    this.mediaSourceCache.clear();
  }

  cancelPendingInstantSearch(clientKey: string): void {
    const existing = this.instantSearchTimers.get(clientKey);
    if (existing) {
      clearTimeout(existing.timer);
      this.instantSearchTimers.delete(clientKey);
    }
  }

  scheduleDebouncedInstantSearch(
    clientKey: string,
    cleanQuery: string,
    delaySec: number,
    ctx: Pick<EmbyProxyContext, 'onInstantSearch' | 'onLog'>
  ): void {
    if (!ctx.onInstantSearch) return;
    const fire = () => {
      this.instantSearchTimers.delete(clientKey);
      const normKey = cleanQuery.toLowerCase().replace(/\s+/g, ' ');
      const nowMs = Date.now();
      const lastAt = this.instantSearchDedup.get(normKey) || 0;
      if (nowMs - lastAt > 120_000) {
        this.instantSearchDedup.set(normKey, nowMs);
        if (this.instantSearchDedup.size > 300) {
          for (const [k, ts] of this.instantSearchDedup.entries()) {
            if (nowMs - ts > 180_000) this.instantSearchDedup.delete(k);
          }
        }
        if (delaySec > 0) {
          ctx.onLog?.(
            'INFO',
            'Emby反代',
            `Emby 搜索输入已稳定（延时 ${delaySec}s），触发即时点播：「${cleanQuery}」`
          );
        }
        try {
          ctx.onInstantSearch?.(cleanQuery);
        } catch {
          // Non-fatal
        }
      }
    };

    // Cancel any previous in-flight debounce timer for this client (e.g. "@复仇者" superseded by "@复仇者联盟")
    this.cancelPendingInstantSearch(clientKey);

    if (delaySec <= 0) {
      fire();
      return;
    }

    const timer = setTimeout(fire, Math.round(delaySec * 1000));
    this.instantSearchTimers.set(clientKey, { timer, query: cleanQuery });
    if (this.instantSearchTimers.size > 200) {
      // Bound map size safely
      const firstKey = this.instantSearchTimers.keys().next().value;
      if (firstKey && firstKey !== clientKey) {
        this.cancelPendingInstantSearch(firstKey);
      }
    }
  }

  async stop(): Promise<void> {
    for (const entry of this.instantSearchTimers.values()) {
      clearTimeout(entry.timer);
    }
    this.instantSearchTimers.clear();
    if (!this.server) {
      this.listening = false;
      return;
    }
    const srv = this.server;
    this.server = null;
    this.listening = false;
    for (const sock of this.activeSockets) {
      try {
        sock.destroy();
      } catch {
        // ignore
      }
    }
    this.activeSockets.clear();
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, 1000);
      try {
        srv.close(() => {
          clearTimeout(timer);
          resolve();
        });
        if (typeof srv.closeAllConnections === 'function') {
          srv.closeAllConnections();
        }
      } catch {
        clearTimeout(timer);
        resolve();
      }
    });
  }

  async reconcile(params: {
    enable: boolean;
    port: number;
    mainPort: number;
    getContext: () => EmbyProxyContext;
  }): Promise<EmbyProxyStatusSnapshot> {
    this.getContext = params.getContext;
    this.enabled = Boolean(params.enable);
    const desiredPort = Number(params.port || 0);

    if (!this.enabled) {
      this.lastError = '';
      this.currentPort = desiredPort;
      await this.stop();
      return this.getStatus();
    }

    if (!Number.isInteger(desiredPort) || desiredPort < 1024 || desiredPort > 65535) {
      await this.stop();
      this.currentPort = desiredPort;
      this.lastError = '代理端口无效（请使用 1024-65535 之间的端口）';
      return this.getStatus();
    }

    if (desiredPort === params.mainPort) {
      await this.stop();
      this.currentPort = desiredPort;
      this.lastError = `代理端口不能与 CloudSub 主端口 (${params.mainPort}) 相同`;
      return this.getStatus();
    }

    // Already listening on the same port
    if (this.server && this.listening && this.currentPort === desiredPort) {
      this.lastError = '';
      return this.getStatus();
    }

    await this.stop();
    this.currentPort = desiredPort;
    this.lastError = '';

    const srv = http.createServer((req, res) => {
      this.handleHttpRequest(req, res).catch((err) => {
        if (!res.headersSent) {
          res.statusCode = 502;
          res.setHeader('Content-Type', 'application/json; charset=utf-8');
          res.end(JSON.stringify({ ok: false, error: `Emby 302 代理异常：${(err as Error).message}` }));
        } else {
          res.end();
        }
      });
    });

    srv.on('connection', (sock) => {
      this.activeSockets.add(sock);
      sock.once('close', () => this.activeSockets.delete(sock));
    });

    srv.on('upgrade', (req, socket, head) => {
      this.activeSockets.add(socket as net.Socket);
      socket.once('close', () => this.activeSockets.delete(socket as net.Socket));
      this.handleWebSocketUpgrade(req, socket as net.Socket, head);
    });

    await new Promise<void>((resolve) => {
      const onError = (err: NodeJS.ErrnoException) => {
        this.listening = false;
        this.server = null;
        this.lastError =
          err.code === 'EADDRINUSE'
            ? `端口 ${desiredPort} 已被其他程序占用，请更换端口后保存`
            : `端口 ${desiredPort} 启动失败：${err.message}`;
        const ctx = this.getContext?.();
        ctx?.onLog?.('ERROR', 'Emby反代', this.lastError);
        resolve();
      };
      srv.once('error', onError);
      srv.listen(desiredPort, '0.0.0.0', () => {
        srv.removeListener('error', onError);
        this.server = srv;
        this.listening = true;
        this.lastError = '';
        const ctx = this.getContext?.();
        console.log(
          `[CloudSub] Emby 302 Reverse Proxy listening on http://0.0.0.0:${desiredPort} -> ${ctx?.embyUrl || '(Emby URL not set)'}`
        );
        ctx?.onLog?.(
          'INFO',
          'Emby反代',
          `Emby 302 反代入口已启动：0.0.0.0:${desiredPort} → ${ctx?.embyUrl || '待配置 Emby 地址'}`
        );
        resolve();
      });
    });

    return this.getStatus();
  }

  private getValidatedTargetUrl(ctx: EmbyProxyContext): URL | null {
    const raw = (ctx.embyUrl || '').trim();
    if (!raw) return null;
    const chk = validateServiceUrl(raw, { allowLan: true });
    if (!chk.ok) return null;
    try {
      return new URL(raw.replace(/\/+$/, ''));
    } catch {
      return null;
    }
  }

  private cacheMediaPickCode(itemId: string, mediaSourceId: string, pickCode: string | null, fileName?: string): void {
    const key = `${itemId}::${mediaSourceId || '*'}`;
    const ttlMs = pickCode ? 10 * 60 * 1000 : 2 * 60 * 1000;
    this.mediaSourceCache.set(key, {
      pickCode,
      fileName,
      expiresAt: Date.now() + ttlMs,
    });
    if (this.mediaSourceCache.size > 4000) {
      const now = Date.now();
      for (const [k, v] of this.mediaSourceCache.entries()) {
        if (v.expiresAt <= now) this.mediaSourceCache.delete(k);
      }
    }
  }

  private async lookupItemPickCode(params: {
    targetUrl: URL;
    itemId: string;
    mediaSourceId: string;
    embyToken: string;
    strmRoot: string;
  }): Promise<{ pickCode: string; fileName?: string } | null> {
    const now = Date.now();
    const specificKey = `${params.itemId}::${params.mediaSourceId || '*'}`;
    const wildcardKey = `${params.itemId}::*`;

    const cachedSpecific = this.mediaSourceCache.get(specificKey);
    if (cachedSpecific && cachedSpecific.expiresAt > now) {
      return cachedSpecific.pickCode
        ? { pickCode: cachedSpecific.pickCode, fileName: cachedSpecific.fileName }
        : null;
    }
    if (params.mediaSourceId) {
      const cachedWildcard = this.mediaSourceCache.get(wildcardKey);
      if (cachedWildcard && cachedWildcard.expiresAt > now && cachedWildcard.pickCode) {
        return { pickCode: cachedWildcard.pickCode, fileName: cachedWildcard.fileName };
      }
    }

    if (!params.embyToken) {
      return null;
    }

    // Query Emby Items/{itemId}/PlaybackInfo (GET) and fallback to /emby/Items?Ids={itemId}&Fields=Path,MediaSources
    const base = params.targetUrl.toString().replace(/\/+$/, '');
    const headers: Record<string, string> = {
      'X-Emby-Token': params.embyToken,
      Accept: 'application/json',
    };

    const inspectSources = (sources: Array<Record<string, unknown>>, fallbackItemPath?: string) => {
      if (!Array.isArray(sources)) return null;
      const ordered = params.mediaSourceId
        ? [
            ...sources.filter((s) => String(s?.Id || '') === params.mediaSourceId),
            ...sources.filter((s) => String(s?.Id || '') !== params.mediaSourceId),
          ]
        : sources;

      for (const src of ordered) {
        const srcPath = String(src?.Path || '');
        const resolved = resolvePickCodeFromEmbyMediaPath({
          mediaPath: srcPath,
          strmRoot: params.strmRoot,
        });
        if (resolved?.pickCode) {
          const fileName = String(src?.Name || '');
          this.cacheMediaPickCode(params.itemId, String(src?.Id || params.mediaSourceId || '*'), resolved.pickCode, fileName);
          if (params.mediaSourceId) {
            this.cacheMediaPickCode(params.itemId, params.mediaSourceId, resolved.pickCode, fileName);
          }
          return { pickCode: resolved.pickCode, fileName };
        }
      }

      if (fallbackItemPath) {
        const resolved = resolvePickCodeFromEmbyMediaPath({
          mediaPath: fallbackItemPath,
          strmRoot: params.strmRoot,
        });
        if (resolved?.pickCode) {
          this.cacheMediaPickCode(params.itemId, params.mediaSourceId || '*', resolved.pickCode);
          return { pickCode: resolved.pickCode };
        }
      }
      return null;
    };

    try {
      const pbResp = await fetch(
        `${base}/emby/Items/${encodeURIComponent(params.itemId)}/PlaybackInfo`,
        { headers, signal: AbortSignal.timeout(5000) }
      );
      if (pbResp.ok) {
        const data = (await pbResp.json().catch(() => null)) as {
          MediaSources?: Array<Record<string, unknown>>;
        } | null;
        if (data?.MediaSources?.length) {
          const found = inspectSources(data.MediaSources);
          if (found) return found;
        }
      }
    } catch {
      // fallback to Items query
    }

    try {
      const itemsResp = await fetch(
        `${base}/emby/Items?Ids=${encodeURIComponent(params.itemId)}&Fields=Path,MediaSources`,
        { headers, signal: AbortSignal.timeout(5000) }
      );
      if (itemsResp.ok) {
        const data = (await itemsResp.json().catch(() => null)) as {
          Items?: Array<{ Path?: string; MediaSources?: Array<Record<string, unknown>> }>;
        } | null;
        const first = data?.Items?.[0];
        if (first) {
          const found = inspectSources(first.MediaSources || [], first.Path);
          if (found) return found;
        }
      }
    } catch {
      // ignore
    }

    this.cacheMediaPickCode(params.itemId, params.mediaSourceId || '*', null);
    return null;
  }

  private async handleHttpRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const ctx = this.getContext?.();
    if (!ctx) {
      res.statusCode = 503;
      res.end('Proxy not initialized');
      return;
    }

    const rawUrl = req.url || '/';
    let urlObj: URL;
    try {
      urlObj = new URL(rawUrl, 'http://localhost');
    } catch {
      res.statusCode = 400;
      res.end('Bad Request');
      return;
    }

    const pathname = urlObj.pathname;

    // 1. Dedicated health check
    if (pathname === '/api/health') {
      res.statusCode = 200;
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.end(JSON.stringify({ ok: true, service: 'cloudsub-emby-302-proxy', ...this.getStatus() }));
      return;
    }

    // 2. Direct signed STRM endpoints (allows .strm files to also point directly to the proxy port)
    if (pathname === '/api/strm/play' && ctx.handleStrmPlay && (req.method === 'GET' || req.method === 'HEAD')) {
      await ctx.handleStrmPlay(req, res);
      return;
    }
    if (pathname === '/api/strm/hls' && ctx.handleStrmHls && (req.method === 'GET' || req.method === 'HEAD')) {
      await ctx.handleStrmHls(req, res);
      return;
    }

    // 3. Validate configured upstream Emby target (strict target lock)
    const targetUrl = this.getValidatedTargetUrl(ctx);
    if (!targetUrl) {
      res.statusCode = 503;
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.end(
        '<!doctype html><html><body style="font-family:sans-serif;padding:32px;max-width:600px;margin:auto">' +
          '<h2>CloudSub Emby 302 反代入口尚未绑定 Emby 地址</h2>' +
          '<p>请先打开 CloudSub 管理后台 → 系统设置 →「Emby 与 STRM 加速」填写有效的 <code>Emby 地址</code>（如 <code>http://192.168.1.10:8096</code>）并保存。</p>' +
          '</body></html>'
      );
      return;
    }

    // 4. Intercept Emby video direct-play endpoints for 115 302 redirection
    if (req.method === 'GET' || req.method === 'HEAD') {
      const videoMatch = pathname.match(EMBY_VIDEO_STREAM_RE);
      const downloadMatch = !videoMatch ? pathname.match(EMBY_ITEM_DOWNLOAD_RE) : null;
      if (videoMatch || downloadMatch) {
        const itemId = decodeURIComponent((videoMatch ? videoMatch[1] : downloadMatch![1]) || '');
        const kind = videoMatch
          ? (videoMatch[2].toLowerCase() === 'original' ? 'original' : 'stream')
          : 'download';

        if (itemId && !isExplicitTranscodeRequest(urlObj, kind) && ctx.cookie115.trim()) {
          const mediaSourceId = (
            urlObj.searchParams.get('MediaSourceId') ||
            urlObj.searchParams.get('mediaSourceId') ||
            ''
          ).trim();
          const embyToken = extractEmbyAuthToken(req, urlObj, ctx.embyApiKey);
          const pickInfo = await this.lookupItemPickCode({
            targetUrl,
            itemId,
            mediaSourceId,
            embyToken,
            strmRoot: ctx.strmRoot,
          });

          if (pickInfo?.pickCode) {
            const clientUa = sanitizeClientUserAgent(
              typeof req.headers['user-agent'] === 'string' ? req.headers['user-agent'] : ''
            );
            let direct = await resolve115ProDirectUrlReal({
              cookie: ctx.cookie115,
              pickCode: pickInfo.pickCode,
              userAgent: clientUa,
              cacheMin: ctx.strmCacheMin,
            });
            if (!direct.ok) {
              const smallFallback = await resolve115DirectUrlReal({
                cookie: ctx.cookie115,
                pickCode: pickInfo.pickCode,
                userAgent: clientUa,
                cacheMin: ctx.strmCacheMin,
              });
              if (smallFallback.ok && smallFallback.url) {
                direct = { ...smallFallback, effectiveUa: clientUa };
              }
            }

            if (direct.ok && direct.url && isSafeRedirectCdnUrl(direct.url)) {
              this.stats.redirects302 += 1;
              if (direct.cached) this.stats.cacheHits += 1;
              res.statusCode = 302;
              res.setHeader('Location', direct.url);
              res.setHeader('Cache-Control', 'no-store');
              res.setHeader('Access-Control-Allow-Origin', '*');
              res.setHeader('X-CloudSub-302', direct.cached ? '115-proapi-cache' : '115-proapi-live');
              res.end();
              return;
            }
            // Fall through transparently to Emby if 115 link lookup failed
            this.stats.fallbacks += 1;
            ctx.onLog?.(
              'WARN',
              'Emby反代',
              `Item ${itemId} (pc=${pickInfo.pickCode}) 115 原画直链解析失败，已回退 Emby 代理：${direct.error || '未知错误'}`
            );
          }
        }
      }
    }

    // 5. Inspect & warm cache / rewrite internal CloudSub URLs on PlaybackInfo responses
    const pbMatch = pathname.match(EMBY_PLAYBACK_INFO_RE);
    if (pbMatch && (req.method === 'POST' || req.method === 'GET')) {
      const itemId = decodeURIComponent(pbMatch[1] || '');
      await this.proxyPlaybackInfoAndInspect(req, res, targetUrl, itemId, ctx);
      return;
    }

    // 5.5 Emby Search Instant-Ingest Hook (e.g. searching "@流浪地球" in Emby)
    //     Requires an Emby auth token on the request (never triggered by unauthenticated scans),
    //     debounces per-client typing (default 5s) so multi-segment IME input like "@复仇者" -> "@复仇者联盟"
    //     only triggers the final completed title, deduplicates for 120s, and strips the prefix before forwarding.
    if (
      req.method === 'GET' &&
      ctx.instantEnable &&
      ctx.onInstantSearch &&
      EMBY_SEARCH_ROUTE_RE.test(pathname)
    ) {
      const prefix = (ctx.instantSearchPrefix || '@').trim();
      const searchParamKey = urlObj.searchParams.has('SearchTerm')
        ? 'SearchTerm'
        : urlObj.searchParams.has('searchTerm')
          ? 'searchTerm'
          : '';
      if (prefix && searchParamKey) {
        const rawTerm = (urlObj.searchParams.get(searchParamKey) || '').trim();
        const clientAuth = extractEmbyAuthToken(req, urlObj, '');
        const clientIp = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
        const clientKey = `${clientAuth || 'anon'}::${clientIp}`;

        if (rawTerm.startsWith(prefix)) {
          const cleanQuery = rawTerm.slice(prefix.length).trim();
          if (clientAuth && cleanQuery.length >= 2 && cleanQuery.length <= 80) {
            const delaySec = Math.max(0, Math.min(30, Number(ctx.instantSearchDelaySec ?? 5)));
            this.scheduleDebouncedInstantSearch(clientKey, cleanQuery, delaySec, ctx);
            // Strip prefix when forwarding to Emby so Emby displays matching items normally
            urlObj.searchParams.set(searchParamKey, cleanQuery);
            req.url = `${urlObj.pathname}${urlObj.search}`;
          } else if (clientAuth) {
            // Too short (e.g. just "@" or "@复") — cancel any earlier pending search for this client
            this.cancelPendingInstantSearch(clientKey);
          }
        } else if (clientAuth) {
          // User cleared search box or switched to normal non-prefixed search — cancel pending debounced trigger
          this.cancelPendingInstantSearch(clientKey);
        }
      }
    }

    // 6. Transparent HTTP reverse proxy for all Emby Web UI, API, images, subtitles, etc.
    this.proxyHttpTransparent(req, res, targetUrl);
  }

  private buildForwardHeaders(
    req: IncomingMessage,
    targetUrl: URL,
    opts?: { forceIdentityEncoding?: boolean }
  ): http.OutgoingHttpHeaders {
    const out: http.OutgoingHttpHeaders = {};
    for (const [key, val] of Object.entries(req.headers)) {
      if (val === undefined) continue;
      const lower = key.toLowerCase();
      if (HOP_BY_HOP_HEADERS.has(lower) || lower === 'host') continue;
      if (opts?.forceIdentityEncoding && lower === 'accept-encoding') continue;
      out[key] = val;
    }
    out.host = targetUrl.host;
    if (opts?.forceIdentityEncoding) {
      out['accept-encoding'] = 'identity';
    }
    const remoteIp = req.socket?.remoteAddress || '';
    if (remoteIp) {
      const existingXff = typeof req.headers['x-forwarded-for'] === 'string' ? req.headers['x-forwarded-for'] : '';
      out['x-forwarded-for'] = existingXff ? `${existingXff}, ${remoteIp}` : remoteIp;
    }
    out['x-forwarded-host'] = String(req.headers['x-forwarded-host'] || req.headers.host || '');
    out['x-forwarded-proto'] = String(req.headers['x-forwarded-proto'] || 'http');
    return out;
  }

  private rewriteUpstreamLocation(loc: string, targetUrl: URL): string {
    try {
      const parsed = new URL(loc);
      if (parsed.origin === targetUrl.origin) {
        return `${parsed.pathname}${parsed.search}${parsed.hash}`;
      }
    } catch {
      // already relative
    }
    return loc;
  }

  private async proxyPlaybackInfoAndInspect(
    req: IncomingMessage,
    res: ServerResponse,
    targetUrl: URL,
    itemId: string,
    ctx: EmbyProxyContext
  ): Promise<void> {
    this.stats.proxied += 1;
    const isHttps = targetUrl.protocol === 'https:';
    const requestMod = isHttps ? https : http;
    const basePath = targetUrl.pathname.replace(/\/+$/, '');
    const upstreamPath = `${basePath}${req.url || '/'}`;

    const reqBodyChunks: Buffer[] = [];
    if (req.method !== 'GET' && req.method !== 'HEAD' && !req.readableEnded) {
      for await (const chunk of req) {
        reqBodyChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        if (reqBodyChunks.reduce((sum, c) => sum + c.length, 0) > 2 * 1024 * 1024) {
          break;
        }
      }
    }
    const reqBody = Buffer.concat(reqBodyChunks);
    const headers = this.buildForwardHeaders(req, targetUrl, { forceIdentityEncoding: true });
    if (reqBody.length > 0) {
      headers['content-length'] = String(reqBody.length);
    }

    await new Promise<void>((resolve) => {
      const upstreamReq = requestMod.request(
        {
          protocol: targetUrl.protocol,
          hostname: targetUrl.hostname,
          port: targetUrl.port || (isHttps ? 443 : 80),
          method: req.method,
          path: upstreamPath,
          headers,
          timeout: 20_000,
        },
        (upstreamRes) => {
          const respChunks: Buffer[] = [];
          upstreamRes.on('data', (c) => respChunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
          upstreamRes.on('end', () => {
            let bodyBuf = Buffer.concat(respChunks);
            const contentType = String(upstreamRes.headers['content-type'] || '');

            if (upstreamRes.statusCode === 200 && /application\/json/i.test(contentType)) {
              try {
                const parsed = JSON.parse(bodyBuf.toString('utf8')) as {
                  MediaSources?: Array<Record<string, unknown>>;
                };
                if (Array.isArray(parsed?.MediaSources) && parsed.MediaSources.length > 0) {
                  let modified = false;
                  const proxyOrigin = getIncomingOrigin(req);

                  for (const ms of parsed.MediaSources) {
                    const msId = String(ms?.Id || '');
                    const msPath = String(ms?.Path || '');
                    const resolved = resolvePickCodeFromEmbyMediaPath({
                      mediaPath: msPath,
                      strmRoot: ctx.strmRoot,
                    });
                    if (resolved?.pickCode) {
                      // Pre-warm cache so the immediate next /videos/:id/stream hits 302 with 0ms Emby lookup!
                      this.cacheMediaPickCode(itemId, msId || '*', resolved.pickCode, String(ms?.Name || ''));
                      this.cacheMediaPickCode(itemId, '*', resolved.pickCode, String(ms?.Name || ''));

                      // If MediaSource.Path points to CloudSub's /api/strm/play (e.g. http://127.0.0.1:3000/api/strm/play?...),
                      // rewrite its origin to the client's reachable proxy origin so external players never hit 127.0.0.1!
                      if (/\/api\/strm\/play\?/i.test(msPath) && extractPickCodeFromStrmContent(msPath)) {
                        try {
                          const oldUrl = new URL(msPath);
                          const rewritten = `${proxyOrigin}${oldUrl.pathname}${oldUrl.search}`;
                          if (rewritten !== msPath) {
                            ms.Path = rewritten;
                            modified = true;
                          }
                        } catch {
                          // keep original
                        }
                      }
                    }
                  }

                  if (modified) {
                    bodyBuf = Buffer.from(JSON.stringify(parsed), 'utf8');
                  }
                }
              } catch {
                // Keep untouched response if JSON parsing fails
              }
            }

            const outHeaders: http.OutgoingHttpHeaders = {};
            for (const [k, v] of Object.entries(upstreamRes.headers)) {
              if (v === undefined) continue;
              const lower = k.toLowerCase();
              if (HOP_BY_HOP_HEADERS.has(lower) || lower === 'content-length' || lower === 'content-encoding') {
                continue;
              }
              outHeaders[k] = v;
            }
            outHeaders['content-length'] = String(bodyBuf.length);
            res.writeHead(upstreamRes.statusCode || 200, outHeaders);
            res.end(bodyBuf);
            resolve();
          });
        }
      );

      upstreamReq.on('error', (err) => {
        if (!res.headersSent) {
          res.statusCode = 502;
          res.setHeader('Content-Type', 'application/json; charset=utf-8');
          res.end(JSON.stringify({ ok: false, error: `连接 Emby 失败：${err.message}` }));
        } else {
          res.end();
        }
        resolve();
      });

      if (reqBody.length > 0) upstreamReq.write(reqBody);
      upstreamReq.end();
    });
  }

  private proxyHttpTransparent(req: IncomingMessage, res: ServerResponse, targetUrl: URL): void {
    this.stats.proxied += 1;
    const isHttps = targetUrl.protocol === 'https:';
    const requestMod = isHttps ? https : http;
    const basePath = targetUrl.pathname.replace(/\/+$/, '');
    const upstreamPath = `${basePath}${req.url || '/'}`;

    const upstreamReq = requestMod.request(
      {
        protocol: targetUrl.protocol,
        hostname: targetUrl.hostname,
        port: targetUrl.port || (isHttps ? 443 : 80),
        method: req.method,
        path: upstreamPath,
        headers: this.buildForwardHeaders(req, targetUrl),
      },
      (upstreamRes) => {
        const outHeaders: http.OutgoingHttpHeaders = {};
        for (const [k, v] of Object.entries(upstreamRes.headers)) {
          if (v === undefined) continue;
          const lower = k.toLowerCase();
          if (HOP_BY_HOP_HEADERS.has(lower)) continue;
          if (lower === 'location' && typeof v === 'string') {
            outHeaders[k] = this.rewriteUpstreamLocation(v, targetUrl);
          } else {
            outHeaders[k] = v;
          }
        }
        res.writeHead(upstreamRes.statusCode || 200, outHeaders);
        upstreamRes.pipe(res);
      }
    );

    upstreamReq.on('error', (err) => {
      if (!res.headersSent) {
        res.statusCode = 502;
        res.setHeader('Content-Type', 'text/plain; charset=utf-8');
        res.end(`Emby Upstream Unavailable: ${err.message}`);
      } else {
        res.end();
      }
    });

    res.on('close', () => {
      if (!res.writableEnded) {
        upstreamReq.destroy();
      }
    });

    if (req.method === 'GET' || req.method === 'HEAD' || req.readableEnded) {
      upstreamReq.end();
    } else {
      req.pipe(upstreamReq);
    }
  }

  private handleWebSocketUpgrade(req: IncomingMessage, clientSocket: net.Socket, head: Buffer): void {
    const ctx = this.getContext?.();
    const targetUrl = ctx ? this.getValidatedTargetUrl(ctx) : null;
    if (!targetUrl) {
      clientSocket.write('HTTP/1.1 503 Service Unavailable\r\n\r\n');
      clientSocket.destroy();
      return;
    }

    this.stats.wsConnections += 1;
    const isHttps = targetUrl.protocol === 'https:';
    const port = Number(targetUrl.port || (isHttps ? 443 : 80));
    const basePath = targetUrl.pathname.replace(/\/+$/, '');
    const upstreamPath = `${basePath}${req.url || '/'}`;

    const upstreamSocket: net.Socket = isHttps
      ? tls.connect({ host: targetUrl.hostname, port, servername: targetUrl.hostname })
      : net.connect({ host: targetUrl.hostname, port });

    const cleanup = () => {
      if (!clientSocket.destroyed) clientSocket.destroy();
      if (!upstreamSocket.destroyed) upstreamSocket.destroy();
    };

    upstreamSocket.on('error', cleanup);
    clientSocket.on('error', cleanup);
    upstreamSocket.on('close', () => {
      if (!clientSocket.destroyed) clientSocket.end();
    });
    clientSocket.on('close', () => {
      if (!upstreamSocket.destroyed) upstreamSocket.end();
    });

    const onConnect = () => {
      const lines: string[] = [`${req.method || 'GET'} ${upstreamPath} HTTP/1.1`];
      for (let i = 0; i < req.rawHeaders.length; i += 2) {
        const name = req.rawHeaders[i];
        const value = req.rawHeaders[i + 1];
        if (!name || value === undefined) continue;
        if (name.toLowerCase() === 'host') {
          lines.push(`Host: ${targetUrl.host}`);
        } else {
          lines.push(`${name}: ${value}`);
        }
      }
      if (!req.headers.host) {
        lines.push(`Host: ${targetUrl.host}`);
      }
      lines.push('', '');
      upstreamSocket.write(lines.join('\r\n'));
      if (head && head.length > 0) {
        upstreamSocket.write(head);
      }
      upstreamSocket.pipe(clientSocket);
      clientSocket.pipe(upstreamSocket);
    };

    if (isHttps) {
      upstreamSocket.once('secureConnect', onConnect);
    } else {
      upstreamSocket.once('connect', onConnect);
    }
  }
}

export const embyProxyManager = new Emby302ProxyManager();
