/**
 * True Emby 302 Reverse Proxy Server + TMDB Virtual Search & Play Engine (port 8095).
 *
 * Exposes a dedicated port (default 8095) that transparently reverse-proxies
 * the user's entire Emby server (Web UI, API, posters, subtitles, playback progress,
 * and WebSockets `/embywebsocket` / `/socket`), while:
 * 1. Intercepting direct video playback (`/(emby/)?videos/:id/(stream|original).*` and
 *    `Items/:id/Download`) to resolve 115 STRM items via 115 ProAPI with the playing
 *    client's real User-Agent and return HTTP 302 directly to 115 CDN (zero bandwidth).
 * 2. Injecting TMDB virtual Movies & Series directly into normal Emby search responses
 *    (no special prefix needed), serving full virtual details/seasons/episodes/posters,
 *    and on Play either 302-streaming the instant-transferred 115 source or automatically
 *    subscribing the title in CloudSub ("另类订阅") with a clean playable notice MP4.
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
import type { MediaType } from '../types/cloudsub.ts';
import { validateServiceUrl } from './drivers.ts';
import {
  buildEmbyBaseItemDto,
  buildEmbyEpisodeDto,
  buildEmbyPlaybackInfoResponse,
  buildEmbySearchHintDto,
  buildEmbySeasonDtos,
  fetchTmdbRichDetailCached,
  fetchTmdbSeasonEpisodesCached,
  filterNewVirtualCandidates,
  isVirtualItemId,
  parseVirtualItemId,
  searchTmdbForVirtualCached,
  serveNoticeMp4Video,
  serveVirtualTmdbImage,
  type ParsedVirtualItemId,
  type VirtualPlayOutcome,
} from './embyVirtual.ts';
import {
  extractPickCodeFromStrmContent,
  isSafeRedirectCdnUrl,
  resolve115DirectUrlReal,
  resolve115ProDirectUrlReal,
  resolvePickCodeFromEmbyMediaPath,
  sanitizeClientUserAgent,
} from './strm.ts';

export interface EmbyProxyContext {
  embyUrl: string;
  embyApiKey: string;
  cookie115: string;
  strmRoot: string;
  strmCacheMin: number;
  strmRedirectMode: '302' | 'proxy';
  instantEnable?: boolean;
  tmdbBase?: string;
  tmdbApiKey?: string;
  isSubscribed?: (tmdbId: number, mediaType: MediaType) => boolean;
  onVirtualPlay?: (parsed: ParsedVirtualItemId) => Promise<VirtualPlayOutcome>;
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

const EMBY_VIDEO_STREAM_RE = /^\/(?:emby\/)?videos\/([^/?]+)\/(stream|original|master)(?:\.[^/?]+)?$/i;
const EMBY_ITEM_DOWNLOAD_RE = /^\/(?:emby\/)?items\/([^/?]+)\/download$/i;
const EMBY_PLAYBACK_INFO_RE = /^\/(?:emby\/)?items\/([^/?]+)\/playbackinfo$/i;
const EMBY_SEARCH_HINTS_RE = /^\/(?:emby\/)?search\/hints$/i;
const EMBY_ITEMS_LIST_RE = /^\/(?:emby\/)?(?:users\/[^/?]+\/)?items$/i;
const EMBY_ITEM_DETAIL_RE = /^\/(?:emby\/)?users\/[^/?]+\/items\/([^/?]+)$/i;
const EMBY_ITEM_IMAGE_RE = /^\/(?:emby\/)?items\/([^/?]+)\/images\/([^/?]+)(?:\/\d+)?$/i;
const EMBY_SHOW_SEASONS_RE = /^\/(?:emby\/)?shows\/([^/?]+)\/seasons$/i;
const EMBY_SHOW_EPISODES_RE = /^\/(?:emby\/)?shows\/([^/?]+)\/episodes$/i;
const EMBY_SHOW_NEXTUP_RE = /^\/(?:emby\/)?shows\/nextup$/i;
const EMBY_ITEM_AUX_RE =
  /^\/(?:emby\/)?(?:users\/[^/?]+\/)?items\/([^/?]+)\/(similar|thememedia|themesongs|themevideos|specialfeatures|intros|localtrailers|criticreviews)$/i;
const EMBY_PLAYED_ITEM_RE = /^\/(?:emby\/)?users\/[^/?]+\/playeditems\/([^/?]+)$/i;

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
  if (
    urlObj.searchParams.has('TranscodingProtocol') ||
    urlObj.searchParams.has('VideoBitrate') ||
    urlObj.searchParams.has('MaxStreamingBitrate')
  ) {
    return true;
  }
  return false;
}

function sendJson(res: ServerResponse, statusCode: number, data: unknown): void {
  const body = Buffer.from(JSON.stringify(data), 'utf8');
  res.statusCode = statusCode;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Content-Length', String(body.length));
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.end(body);
}

function parseIncludeItemTypesForVirtual(rawParam: string | null): {
  shouldInject: boolean;
  allowedTypes: Set<'movie' | 'tv'>;
  tmdbKind: 'multi' | 'movie' | 'tv';
} {
  const raw = String(rawParam || '').trim();
  if (!raw) {
    return { shouldInject: true, allowedTypes: new Set(['movie', 'tv']), tmdbKind: 'multi' };
  }
  const tokens = raw
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  const allowed = new Set<'movie' | 'tv'>();
  for (const tok of tokens) {
    if (tok === 'movie') allowed.add('movie');
    if (tok === 'series') allowed.add('tv');
  }
  if (allowed.size === 0) {
    return { shouldInject: false, allowedTypes: allowed, tmdbKind: 'multi' };
  }
  const tmdbKind = allowed.size === 2 ? 'multi' : allowed.has('movie') ? 'movie' : 'tv';
  return { shouldInject: true, allowedTypes: allowed, tmdbKind };
}

export class Emby302ProxyManager {
  private server: http.Server | null = null;
  private activeSockets = new Set<net.Socket>();
  private currentPort = 0;
  private enabled = false;
  private listening = false;
  private lastError = '';
  private cachedServerId = '';
  private getContext: (() => EmbyProxyContext) | null = null;
  private mediaSourceCache = new Map<string, MediaSourceCacheEntry>();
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

  async stop(): Promise<void> {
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

  private async ensureServerId(targetUrl: URL): Promise<string> {
    if (this.cachedServerId) return this.cachedServerId;
    try {
      const base = targetUrl.toString().replace(/\/+$/, '');
      const resp = await fetch(`${base}/emby/System/Info/Public`, {
        headers: { Accept: 'application/json' },
        signal: AbortSignal.timeout(3000),
      });
      if (resp.ok) {
        const json = (await resp.json().catch(() => null)) as { Id?: string } | null;
        if (json?.Id) {
          this.cachedServerId = String(json.Id);
          return this.cachedServerId;
        }
      }
    } catch {
      // fallback empty
    }
    return this.cachedServerId;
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

  private async redirectPickCodeTo115(
    req: IncomingMessage,
    res: ServerResponse,
    pickCode: string,
    ctx: EmbyProxyContext
  ): Promise<{ redirected: boolean; error?: string }> {
    const clientUa = sanitizeClientUserAgent(
      typeof req.headers['user-agent'] === 'string' ? req.headers['user-agent'] : ''
    );
    let direct = await resolve115ProDirectUrlReal({
      cookie: ctx.cookie115,
      pickCode,
      userAgent: clientUa,
      cacheMin: ctx.strmCacheMin,
    });
    if (!direct.ok) {
      const smallFallback = await resolve115DirectUrlReal({
        cookie: ctx.cookie115,
        pickCode,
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
      return { redirected: true };
    }
    return { redirected: false, error: direct.error || '115 原画直链解析失败' };
  }

  /**
   * Handles all requests targeting a CloudSub TMDB Virtual Item (`cs_tmdb_*`).
   * Returns `true` if handled, `false` if the request is for a normal upstream Emby item.
   */
  private async tryHandleVirtualItemRequest(
    req: IncomingMessage,
    res: ServerResponse,
    urlObj: URL,
    pathname: string,
    targetUrl: URL,
    ctx: EmbyProxyContext
  ): Promise<boolean> {
    if (!ctx.instantEnable) return false;

    const tmdbBase = ctx.tmdbBase || 'https://api.themoviedb.org/3';
    const tmdbApiKey = ctx.tmdbApiKey || '';
    const clientAuth = extractEmbyAuthToken(req, urlObj, '');

    // A. Virtual Item Image Proxy: GET /(emby/)?Items/cs_tmdb_*/Images/:type
    const imgMatch = pathname.match(EMBY_ITEM_IMAGE_RE);
    if (imgMatch && (req.method === 'GET' || req.method === 'HEAD')) {
      const rawId = decodeURIComponent(imgMatch[1] || '');
      const parsed = parseVirtualItemId(rawId);
      if (parsed) {
        await serveVirtualTmdbImage({
          parsed,
          imageType: decodeURIComponent(imgMatch[2] || 'Primary'),
          tmdbBase,
          tmdbApiKey,
          res,
        });
        return true;
      }
    }

    // B. Virtual Item Stream / Play: GET|HEAD /(emby/)?Videos/cs_tmdb_*/(stream|original|master).* or Items/cs_tmdb_*/Download
    if (req.method === 'GET' || req.method === 'HEAD') {
      const vMatch = pathname.match(EMBY_VIDEO_STREAM_RE);
      const dMatch = !vMatch ? pathname.match(EMBY_ITEM_DOWNLOAD_RE) : null;
      const rawId = decodeURIComponent((vMatch ? vMatch[1] : dMatch ? dMatch[1] : '') || '');
      const parsed = parseVirtualItemId(rawId);
      if (parsed) {
        if (!ctx.onVirtualPlay) {
          await serveNoticeMp4Video(req, res, 'error', 'CloudSub 虚拟点播未就绪');
          return true;
        }
        const outcome = await ctx.onVirtualPlay(parsed);
        if (outcome.outcome === 'stream' && outcome.pickCode && ctx.cookie115.trim()) {
          const redir = await this.redirectPickCodeTo115(req, res, outcome.pickCode, ctx);
          if (redir.redirected) return true;
        }
        const noticeKind =
          outcome.outcome === 'subscribed'
            ? 'subscribed'
            : outcome.outcome === 'processing'
              ? 'processing'
              : 'error';
        await serveNoticeMp4Video(req, res, noticeKind, outcome.message);
        return true;
      }
    }

    // C. Virtual Item PlaybackInfo: POST|GET /(emby/)?Items/cs_tmdb_*/PlaybackInfo
    const pbMatch = pathname.match(EMBY_PLAYBACK_INFO_RE);
    if (pbMatch && (req.method === 'POST' || req.method === 'GET')) {
      const rawId = decodeURIComponent(pbMatch[1] || '');
      const parsed = parseVirtualItemId(rawId);
      if (parsed) {
        // Pre-warm instant transfer / auto-subscribe right when PlaybackInfo fires (gives player 1-2s head start!)
        if (ctx.onVirtualPlay) {
          void ctx.onVirtualPlay(parsed).catch(() => {});
        }
        const detail = await fetchTmdbRichDetailCached({
          base: tmdbBase,
          apiKey: tmdbApiKey,
          mediaType: parsed.mediaType,
          tmdbId: parsed.tmdbId,
        });
        const title = detail?.item.title || `TMDB #${parsed.tmdbId}`;
        const runtimeMin = detail?.item.runtime || (parsed.mediaType === 'movie' ? 110 : 45);
        sendJson(
          res,
          200,
          buildEmbyPlaybackInfoResponse({
            virtualId: parsed.raw,
            title,
            runtimeMin,
            apiKey: clientAuth,
          })
        );
        return true;
      }
    }

    // D. Virtual Item Single Detail: GET /(emby/)?Users/:uid/Items/cs_tmdb_*
    const detailMatch = pathname.match(EMBY_ITEM_DETAIL_RE);
    if (detailMatch && req.method === 'GET') {
      const rawId = decodeURIComponent(detailMatch[1] || '');
      const parsed = parseVirtualItemId(rawId);
      if (parsed) {
        const dto = await this.buildVirtualDtoForParsed(parsed, targetUrl, ctx);
        if (!dto) {
          res.statusCode = 404;
          res.end();
          return true;
        }
        sendJson(res, 200, dto);
        return true;
      }
    }

    // E. Virtual Seasons: GET /(emby/)?Shows/cs_tmdb_tv_*/Seasons
    const seasonsMatch = pathname.match(EMBY_SHOW_SEASONS_RE);
    if (seasonsMatch && req.method === 'GET') {
      const rawId = decodeURIComponent(seasonsMatch[1] || '');
      const parsed = parseVirtualItemId(rawId);
      if (parsed && parsed.mediaType === 'tv') {
        const [detail, serverId] = await Promise.all([
          fetchTmdbRichDetailCached({ base: tmdbBase, apiKey: tmdbApiKey, mediaType: 'tv', tmdbId: parsed.tmdbId }),
          this.ensureServerId(targetUrl),
        ]);
        const items = detail ? buildEmbySeasonDtos({ detail, serverId }) : [];
        sendJson(res, 200, { Items: items, TotalRecordCount: items.length });
        return true;
      }
    }

    // F. Virtual Episodes: GET /(emby/)?Shows/cs_tmdb_tv_*/Episodes
    const episodesMatch = pathname.match(EMBY_SHOW_EPISODES_RE);
    if (episodesMatch && req.method === 'GET') {
      const rawId = decodeURIComponent(episodesMatch[1] || '');
      const parsed = parseVirtualItemId(rawId);
      if (parsed && parsed.mediaType === 'tv') {
        const seasonIdParam = urlObj.searchParams.get('SeasonId') || urlObj.searchParams.get('seasonId') || '';
        const parsedSeasonParam = parseVirtualItemId(seasonIdParam);
        const seasonNum =
          parsedSeasonParam?.season ??
          Number(urlObj.searchParams.get('Season') || urlObj.searchParams.get('season') || 1);
        const items = await this.buildVirtualEpisodesList(parsed.tmdbId, seasonNum, targetUrl, ctx);
        sendJson(res, 200, { Items: items, TotalRecordCount: items.length });
        return true;
      }
    }

    // G. Virtual NextUp: GET /(emby/)?Shows/NextUp?SeriesId=cs_tmdb_tv_*
    if (EMBY_SHOW_NEXTUP_RE.test(pathname) && req.method === 'GET') {
      const seriesIdParam = urlObj.searchParams.get('SeriesId') || urlObj.searchParams.get('seriesId') || '';
      const parsed = parseVirtualItemId(seriesIdParam);
      if (parsed && parsed.mediaType === 'tv') {
        const eps = await this.buildVirtualEpisodesList(parsed.tmdbId, 1, targetUrl, ctx);
        const first = eps.slice(0, 1);
        sendJson(res, 200, { Items: first, TotalRecordCount: first.length });
        return true;
      }
    }

    // H. Items by Ids or ParentId targeting virtual items
    if (EMBY_ITEMS_LIST_RE.test(pathname) && req.method === 'GET') {
      const idsParam = (urlObj.searchParams.get('Ids') || urlObj.searchParams.get('ids') || '').trim();
      if (idsParam && idsParam.split(',').some((id) => isVirtualItemId(id.trim()))) {
        const items: Array<Record<string, unknown>> = [];
        for (const raw of idsParam.split(',')) {
          const parsed = parseVirtualItemId(raw.trim());
          if (!parsed) continue;
          const dto = await this.buildVirtualDtoForParsed(parsed, targetUrl, ctx);
          if (dto) items.push(dto);
        }
        sendJson(res, 200, { Items: items, TotalRecordCount: items.length });
        return true;
      }

      const parentIdParam = (
        urlObj.searchParams.get('ParentId') ||
        urlObj.searchParams.get('parentId') ||
        ''
      ).trim();
      const parsedParent = parseVirtualItemId(parentIdParam);
      if (parsedParent) {
        if (parsedParent.kind === 'tv') {
          const [detail, serverId] = await Promise.all([
            fetchTmdbRichDetailCached({
              base: tmdbBase,
              apiKey: tmdbApiKey,
              mediaType: 'tv',
              tmdbId: parsedParent.tmdbId,
            }),
            this.ensureServerId(targetUrl),
          ]);
          const items = detail ? buildEmbySeasonDtos({ detail, serverId }) : [];
          sendJson(res, 200, { Items: items, TotalRecordCount: items.length });
          return true;
        }
        if (parsedParent.kind === 'season' && parsedParent.season !== undefined) {
          const items = await this.buildVirtualEpisodesList(
            parsedParent.tmdbId,
            parsedParent.season,
            targetUrl,
            ctx
          );
          sendJson(res, 200, { Items: items, TotalRecordCount: items.length });
          return true;
        }
        sendJson(res, 200, { Items: [], TotalRecordCount: 0 });
        return true;
      }
    }

    // I. Auxiliary virtual item endpoints (Similar, ThemeMedia, SpecialFeatures, Intros, etc.)
    const auxMatch = pathname.match(EMBY_ITEM_AUX_RE);
    if (auxMatch) {
      const rawId = decodeURIComponent(auxMatch[1] || '');
      if (isVirtualItemId(rawId)) {
        const sub = (auxMatch[2] || '').toLowerCase();
        if (sub === 'thememedia') {
          sendJson(res, 200, {
            ThemeVideosResult: { Items: [], TotalRecordCount: 0 },
            ThemeSongsResult: { Items: [], TotalRecordCount: 0 },
            SoundtrackSongsResult: { Items: [], TotalRecordCount: 0 },
          });
        } else if (sub === 'specialfeatures' || sub === 'localtrailers') {
          sendJson(res, 200, []);
        } else {
          sendJson(res, 200, { Items: [], TotalRecordCount: 0 });
        }
        return true;
      }
    }

    // J. Played state toggles on virtual items -> acknowledge cleanly without hitting upstream Emby
    const playedMatch = pathname.match(EMBY_PLAYED_ITEM_RE);
    if (playedMatch && isVirtualItemId(decodeURIComponent(playedMatch[1] || ''))) {
      sendJson(res, 200, { Played: false, PlayCount: 0, PlaybackPositionTicks: 0 });
      return true;
    }

    return false;
  }

  private async buildVirtualDtoForParsed(
    parsed: ParsedVirtualItemId,
    targetUrl: URL,
    ctx: EmbyProxyContext
  ): Promise<Record<string, unknown> | null> {
    const tmdbBase = ctx.tmdbBase || 'https://api.themoviedb.org/3';
    const tmdbApiKey = ctx.tmdbApiKey || '';
    const [detail, serverId] = await Promise.all([
      fetchTmdbRichDetailCached({
        base: tmdbBase,
        apiKey: tmdbApiKey,
        mediaType: parsed.mediaType,
        tmdbId: parsed.tmdbId,
      }),
      this.ensureServerId(targetUrl),
    ]);
    if (!detail) return null;
    const alreadySubscribed = Boolean(ctx.isSubscribed?.(parsed.tmdbId, parsed.mediaType));

    if (parsed.kind === 'movie' || parsed.kind === 'tv') {
      return buildEmbyBaseItemDto({
        item: detail.item,
        serverId,
        alreadySubscribed,
        posterPath: detail.posterPath,
        backdropPath: detail.backdropPath,
        includeMediaSources: parsed.kind === 'movie',
      });
    }
    if (parsed.kind === 'season' && parsed.season !== undefined) {
      const seasons = buildEmbySeasonDtos({ detail, serverId });
      return seasons.find((s) => s.IndexNumber === parsed.season) || seasons[0] || null;
    }
    if (parsed.kind === 'episode' && parsed.season !== undefined && parsed.episode !== undefined) {
      const eps = await this.buildVirtualEpisodesList(parsed.tmdbId, parsed.season, targetUrl, ctx, true);
      return eps.find((e) => e.IndexNumber === parsed.episode) || eps[0] || null;
    }
    return null;
  }

  private async buildVirtualEpisodesList(
    tmdbId: number,
    seasonNum: number,
    targetUrl: URL,
    ctx: EmbyProxyContext,
    includeMediaSources = false
  ): Promise<Array<Record<string, unknown>>> {
    const tmdbBase = ctx.tmdbBase || 'https://api.themoviedb.org/3';
    const tmdbApiKey = ctx.tmdbApiKey || '';
    const [detail, serverId] = await Promise.all([
      fetchTmdbRichDetailCached({ base: tmdbBase, apiKey: tmdbApiKey, mediaType: 'tv', tmdbId }),
      this.ensureServerId(targetUrl),
    ]);
    if (!detail) return [];
    const seasonInfo = detail.seasons.find((s) => s.season_number === seasonNum);
    const eps = await fetchTmdbSeasonEpisodesCached({
      base: tmdbBase,
      apiKey: tmdbApiKey,
      tmdbId,
      seasonNumber: seasonNum,
      fallbackCount: seasonInfo?.episode_count || detail.item.episodes || 12,
    });
    const alreadySubscribed = Boolean(ctx.isSubscribed?.(tmdbId, 'tv'));
    return eps.map((ep) =>
      buildEmbyEpisodeDto({
        detail,
        ep,
        serverId,
        alreadySubscribed,
        includeMediaSources,
      })
    );
  }

  /**
   * Transparently proxies an Emby Search request AND merges deduplicated TMDB virtual items
   * directly into the returned `SearchHints` or `Items` list (no search prefix needed!).
   */
  private async proxySearchAndInjectVirtual(
    req: IncomingMessage,
    res: ServerResponse,
    targetUrl: URL,
    urlObj: URL,
    isHintsEndpoint: boolean,
    cleanQuery: string,
    allowedTypes: Set<'movie' | 'tv'>,
    tmdbKind: 'multi' | 'movie' | 'tv',
    ctx: EmbyProxyContext
  ): Promise<void> {
    this.stats.proxied += 1;
    const isHttps = targetUrl.protocol === 'https:';
    const requestMod = isHttps ? https : http;
    const basePath = targetUrl.pathname.replace(/\/+$/, '');
    const upstreamPath = `${basePath}${req.url || '/'}`;
    const headers = this.buildForwardHeaders(req, targetUrl, { forceIdentityEncoding: true });

    const tmdbPromise = searchTmdbForVirtualCached({
      base: ctx.tmdbBase || 'https://api.themoviedb.org/3',
      apiKey: ctx.tmdbApiKey || '',
      kw: cleanQuery,
      kind: tmdbKind,
      timeoutMs: 2800,
    });

    const upstreamPromise = new Promise<{
      ok: boolean;
      statusCode: number;
      headers: http.IncomingHttpHeaders;
      body: Buffer;
      error?: string;
    }>((resolve) => {
      const upstreamReq = requestMod.request(
        {
          protocol: targetUrl.protocol,
          hostname: targetUrl.hostname,
          port: targetUrl.port || (isHttps ? 443 : 80),
          method: req.method,
          path: upstreamPath,
          headers,
          timeout: 15_000,
        },
        (upstreamRes) => {
          const chunks: Buffer[] = [];
          upstreamRes.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
          upstreamRes.on('end', () => {
            resolve({
              ok: true,
              statusCode: upstreamRes.statusCode || 200,
              headers: upstreamRes.headers,
              body: Buffer.concat(chunks),
            });
          });
        }
      );
      upstreamReq.on('error', (err) => {
        resolve({
          ok: false,
          statusCode: 502,
          headers: {},
          body: Buffer.alloc(0),
          error: err.message,
        });
      });
      upstreamReq.end();
    });

    const [upstream, tmdbItems] = await Promise.all([upstreamPromise, tmdbPromise]);
    if (!upstream.ok) {
      if (!res.headersSent) {
        res.statusCode = 502;
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        res.end(JSON.stringify({ ok: false, error: `连接 Emby 失败：${upstream.error}` }));
      }
      return;
    }

    let finalBody = upstream.body;
    const contentType = String(upstream.headers['content-type'] || '');

    if (upstream.statusCode === 200 && /application\/json/i.test(contentType) && tmdbItems.length > 0) {
      try {
        const parsed = JSON.parse(upstream.body.toString('utf8')) as Record<string, unknown>;
        const listKey = isHintsEndpoint ? 'SearchHints' : 'Items';
        const existingArr = Array.isArray(parsed[listKey])
          ? (parsed[listKey] as Array<Record<string, unknown>>)
          : null;

        if (existingArr) {
          // Capture real Emby ServerId from any existing item if available
          if (!this.cachedServerId) {
            const foundSid = existingArr.find((x) => typeof x?.ServerId === 'string' && x.ServerId)?.ServerId;
            if (typeof foundSid === 'string' && foundSid) {
              this.cachedServerId = foundSid;
            }
          }
          const serverId = this.cachedServerId || (await this.ensureServerId(targetUrl));

          const newCandidates = filterNewVirtualCandidates({
            tmdbItems,
            existingEmbyItems: existingArr,
            allowedTypes,
            limit: isHintsEndpoint ? 8 : 6,
          });

          if (newCandidates.length > 0) {
            const injected = newCandidates.map((item) => {
              const subscribed = Boolean(ctx.isSubscribed?.(item.tmdb_id, item.media_type));
              return isHintsEndpoint
                ? buildEmbySearchHintDto(item, serverId, subscribed)
                : buildEmbyBaseItemDto({ item, serverId, alreadySubscribed: subscribed });
            });
            parsed[listKey] = [...existingArr, ...injected];
            const prevTotal = Number(parsed.TotalRecordCount ?? existingArr.length);
            parsed.TotalRecordCount = Math.max(prevTotal + injected.length, existingArr.length + injected.length);
            finalBody = Buffer.from(JSON.stringify(parsed), 'utf8');
          }
        }
      } catch {
        // Keep upstream response untouched if JSON parsing fails
      }
    }

    const outHeaders: http.OutgoingHttpHeaders = {};
    for (const [k, v] of Object.entries(upstream.headers)) {
      if (v === undefined) continue;
      const lower = k.toLowerCase();
      if (HOP_BY_HOP_HEADERS.has(lower) || lower === 'content-length' || lower === 'content-encoding') {
        continue;
      }
      outHeaders[k] = v;
    }
    outHeaders['content-length'] = String(finalBody.length);
    res.writeHead(upstream.statusCode, outHeaders);
    res.end(finalBody);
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

    // 3.5 Handle CloudSub TMDB Virtual Item routes (details, seasons, episodes, images, PlaybackInfo, stream/auto-subscribe)
    const handledVirtual = await this.tryHandleVirtualItemRequest(req, res, urlObj, pathname, targetUrl, ctx);
    if (handledVirtual) {
      return;
    }

    // 4. Intercept real Emby video direct-play endpoints for 115 302 redirection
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
            const redir = await this.redirectPickCodeTo115(req, res, pickInfo.pickCode, ctx);
            if (redir.redirected) return;
            // Fall through transparently to Emby if 115 link lookup failed
            this.stats.fallbacks += 1;
            ctx.onLog?.(
              'WARN',
              'Emby反代',
              `Item ${itemId} (pc=${pickInfo.pickCode}) 115 原画直链解析失败，已回退 Emby 代理：${redir.error || '未知错误'}`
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

    // 5.5 Normal Emby Search -> Inject TMDB Virtual Items directly into Search results (no prefix required!)
    if (
      req.method === 'GET' &&
      ctx.instantEnable &&
      ctx.tmdbApiKey?.trim() &&
      (EMBY_SEARCH_HINTS_RE.test(pathname) || EMBY_ITEMS_LIST_RE.test(pathname))
    ) {
      const searchParamKey = urlObj.searchParams.has('SearchTerm')
        ? 'SearchTerm'
        : urlObj.searchParams.has('searchTerm')
          ? 'searchTerm'
          : '';
      const startIndex = Number(urlObj.searchParams.get('StartIndex') || urlObj.searchParams.get('startIndex') || 0);
      if (searchParamKey && startIndex === 0) {
        const rawTerm = (urlObj.searchParams.get(searchParamKey) || '').trim();
        // Gracefully strip an accidental leading "@" if user typed it out of old habit
        const cleanQuery = rawTerm.replace(/^@+/, '').trim();
        const clientAuth = extractEmbyAuthToken(req, urlObj, '');
        if (clientAuth && cleanQuery.length >= 2 && cleanQuery.length <= 80) {
          if (cleanQuery !== rawTerm) {
            urlObj.searchParams.set(searchParamKey, cleanQuery);
            req.url = `${urlObj.pathname}${urlObj.search}`;
          }
          const includeTypes = parseIncludeItemTypesForVirtual(
            urlObj.searchParams.get('IncludeItemTypes') || urlObj.searchParams.get('includeItemTypes')
          );
          if (includeTypes.shouldInject) {
            await this.proxySearchAndInjectVirtual(
              req,
              res,
              targetUrl,
              urlObj,
              EMBY_SEARCH_HINTS_RE.test(pathname),
              cleanQuery,
              includeTypes.allowedTypes,
              includeTypes.tmdbKind,
              ctx
            );
            return;
          }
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
                      this.cacheMediaPickCode(itemId, msId || '*', resolved.pickCode, String(ms?.Name || ''));
                      this.cacheMediaPickCode(itemId, '*', resolved.pickCode, String(ms?.Name || ''));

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
