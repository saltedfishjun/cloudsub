/**
 * True Emby 302 Reverse Proxy Server + TMDB Virtual Search & Play Engine (default 8095, production overrides via STRM_PORT (NAS=9096)).
 *
 * Exposes a dedicated port (default 8095, production overrides via STRM_PORT (NAS=9096)) that transparently reverse-proxies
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
import type {
  EmbyServerMode,
  MediaType,
  PosterDeliveryMode,
  RankingItem,
  SubSource,
  VirtualLibSourceMode,
  VirtualViewKey,
} from '../types/cloudsub.ts';
import { validateServiceUrl } from './drivers.ts';
import {
  appendVaryAcceptEncoding,
  applyCompressedResponseHeaders,
  compressBufferForHttp,
} from './httpCompression.ts';
import {
  handleStandaloneEmbyRequest,
  handleStandaloneEmbyWebSocketUpgrade,
  isStandaloneRequestAuthorized,
  type StandaloneEmbyContext,
} from './embyStandalone.ts';
import {
  buildEmbyBaseItemDto,
  buildEmbyEpisodeDto,
  buildEmbyPlaybackInfoResponse,
  buildEmbySearchHintDto,
  buildEmbySeasonDtos,
  buildVirtualViewDtos,
  buildVirtualViewFolderDto,
  buildVirtualViewGenreDtos,
  fetchDynamicDiscoverForViewCached,
  fetchTmdbRichDetailCached,
  fetchTmdbSeasonEpisodesCached,
  filterAndSortVirtualViewEntries,
  filterNewVirtualCandidates,
  getVirtualLibraryCatalogCached,
  isVirtualItemId,
  isVirtualViewId,
  parseVirtualItemId,
  parseVirtualViewId,
  searchTmdbForVirtualCached,
  serveNoticeMp4Video,
  serveVirtualTmdbImage,
  serveVirtualViewImage,
  type ParsedVirtualItemId,
  type VirtualCatalogEntry,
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
import { hasFuzzyMinimumQuery } from './fuzzySearch.ts';

export function isStandaloneEmbyMode(mode?: string): boolean {
  return mode === 'pure_standalone' || mode === 'standalone';
}

export interface EmbyProxyContext {
  serverMode?: EmbyServerMode;
  posterDeliveryMode?: PosterDeliveryMode;
  standalone?: StandaloneEmbyContext;
  embyUrl: string;
  embyApiKey: string;
  cookie115: string;
  strmRoot: string;
  strmCacheMin: number;
  strmRedirectMode: '302' | 'proxy';
  instantEnable?: boolean;
  virtualLibsEnable?: boolean;
  virtualSource?: VirtualLibSourceMode;
  virtualLibs?: VirtualViewKey[];
  virtualLibSize?: number;
  virtualRefreshHours?: number;
  hideInLibrary?: boolean;
  unfavProtectManual?: boolean;
  watchPromoteMin?: number;
  watchPromotePct?: number;
  noSourceAutoSub?: boolean;
  tmdbBase?: string;
  tmdbApiKey?: string;
  fallbackRankings?: RankingItem[];
  isSubscribed?: (tmdbId: number, mediaType: MediaType) => boolean;
  getSubscriptionInfo?: (tmdbId: number, mediaType: MediaType) => { subscribed: boolean; subSource?: SubSource };
  isInLibrary?: (tmdbId: number, mediaType: MediaType) => boolean;
  onVirtualPlay?: (parsed: ParsedVirtualItemId) => Promise<VirtualPlayOutcome>;
  onVirtualProgress?: (info: {
    parsed: ParsedVirtualItemId;
    positionSec: number;
    runtimeSec?: number;
    event: 'start' | 'progress' | 'stop';
  }) => Promise<unknown> | void;
  onVirtualFavorite?: (
    parsed: ParsedVirtualItemId,
    isFavorite: boolean
  ) => Promise<{ ok: boolean; isFavorite: boolean; protected?: boolean; subId?: number; msg: string }>;
  onLog?: (level: 'INFO' | 'WARN' | 'ERROR', stage: string, msg: string) => void;
  handleStrmPlay?: (req: IncomingMessage, res: ServerResponse) => Promise<void> | void;
  handleStrmHls?: (req: IncomingMessage, res: ServerResponse) => Promise<void> | void;
}

export interface EmbyProxyStatusSnapshot {
  enabled: boolean;
  listening: boolean;
  mode: EmbyServerMode;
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

const EMBY_VIDEO_STREAM_RE = /^\/(?:emby\/){0,2}videos\/([^/?]+)\/(stream|original|master|main)(?:\.[^/?]+)?$/i;
const EMBY_ITEM_DOWNLOAD_RE = /^\/(?:emby\/){0,2}items\/([^/?]+)\/download$/i;
const EMBY_PLAYBACK_INFO_RE = /^\/(?:emby\/)?items\/([^/?]+)\/playbackinfo$/i;
const EMBY_SEARCH_HINTS_RE = /^\/(?:emby\/)?search\/hints$/i;
const EMBY_USERS_VIEWS_RE = /^\/(?:emby\/)?users\/[^/?]+\/views$/i;
const EMBY_ITEMS_LATEST_RE = /^\/(?:emby\/)?users\/[^/?]+\/items\/latest$/i;
const EMBY_GENRES_RE = /^\/(?:emby\/)?genres$/i;
const EMBY_ITEMS_LIST_RE = /^\/(?:emby\/)?(?:users\/[^/?]+\/)?items$/i;
const EMBY_ITEM_DETAIL_RE = /^\/(?:emby\/)?users\/[^/?]+\/items\/([^/?]+)$/i;
const EMBY_ITEM_IMAGE_RE = /^\/(?:emby\/)?items\/([^/?]+)\/images\/([^/?]+)(?:\/\d+)?$/i;
const EMBY_SHOW_SEASONS_RE = /^\/(?:emby\/)?shows\/([^/?]+)\/seasons$/i;
const EMBY_SHOW_EPISODES_RE = /^\/(?:emby\/)?shows\/([^/?]+)\/episodes$/i;
const EMBY_SHOW_NEXTUP_RE = /^\/(?:emby\/)?shows\/nextup$/i;
const EMBY_ITEM_AUX_RE =
  /^\/(?:emby\/)?(?:users\/[^/?]+\/)?items\/([^/?]+)\/(similar|thememedia|themesongs|themevideos|specialfeatures|intros|localtrailers|criticreviews)$/i;
const EMBY_PLAYED_ITEM_RE = /^\/(?:emby\/)?users\/[^/?]+\/playeditems\/([^/?]+)$/i;
const EMBY_FAVORITE_ITEM_RE = /^\/(?:emby\/)?users\/[^/?]+\/favoriteitems\/([^/?]+)$/i;
const EMBY_SESSIONS_PLAYING_RE = /^\/(?:emby\/)?sessions\/playing(?:\/(progress|stopped))?$/i;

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

function safeDecodeUriSegment(raw: string): string {
  try {
    return decodeURIComponent(raw || '');
  } catch {
    return String(raw || '');
  }
}

const MAX_PROXY_JSON_BYTES = 10 * 1024 * 1024;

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

const proxyResReqMap = new WeakMap<ServerResponse, IncomingMessage>();

function sendJson(res: ServerResponse, statusCode: number, data: unknown): void {
  const rawBody = Buffer.from(JSON.stringify(data), 'utf8');
  const req = proxyResReqMap.get(res);
  const { body, encoding } = compressBufferForHttp(req, rawBody, 'application/json; charset=utf-8');
  res.statusCode = statusCode;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Vary', appendVaryAcceptEncoding(res.getHeader('Vary')));
  if (encoding) {
    res.setHeader('Content-Encoding', encoding);
  }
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
    const ctx = this.getContext?.();
    const mode: EmbyServerMode = isStandaloneEmbyMode(ctx?.serverMode)
      ? 'pure_standalone'
      : 'proxy';
    const target = isStandaloneEmbyMode(mode) ? 'standalone://115-cloud' : ctx?.embyUrl.trim() || '';
    return {
      enabled: this.enabled,
      listening: this.listening,
      mode,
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
        // Safe to ignore: socket may already be closed or errored during server shutdown.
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
        const isStandalone = isStandaloneEmbyMode(ctx?.serverMode);
        const modeLabel = '纯独立 Emby 模式';
        console.log(
          isStandalone
            ? `[CloudSub] Pure Standalone Emby Server listening on http://0.0.0.0:${desiredPort} (115 Direct 302 + Subcategory Views + Virtual Discovery)`
            : `[CloudSub] Emby 302 Reverse Proxy listening on http://0.0.0.0:${desiredPort} -> ${ctx?.embyUrl || '(Emby URL not set)'}`
        );
        ctx?.onLog?.(
          'INFO',
          isStandalone ? '独立Emby' : 'Emby反代',
          isStandalone
            ? `${modeLabel}已启动：0.0.0.0:${desiredPort}（免真 Emby / 免 STRM，115 原画 302 直连）`
            : `Emby 302 反代入口已启动：0.0.0.0:${desiredPort} → ${ctx?.embyUrl || '待配置 Emby 地址'}`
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
    const ctx = this.getContext?.();
    if (isStandaloneEmbyMode(ctx?.serverMode) && ctx?.standalone?.serverId) {
      return ctx.standalone.serverId;
    }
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
    } catch (err) {
      // Fallback to cached/empty serverId, but log upstream Emby System/Info/Public failure.
      console.warn('[CloudSub:embyProxy] Failed to fetch upstream Emby ServerId:', err);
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
    } catch (err) {
      // Fallback to Items query below, but log upstream Emby PlaybackInfo lookup failure.
      console.warn(`[CloudSub:embyProxy] PlaybackInfo lookup failed (itemId=${params.itemId}), falling back to Items query:`, err);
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
    } catch (err) {
      // Returns null (and negative-caches for 2m) so playback falls back to upstream proxy; log the Emby Items API failure.
      console.warn(`[CloudSub:embyProxy] Items lookup failed (itemId=${params.itemId}):`, err);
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
   * Handles all requests targeting CloudSub TMDB Virtual Libraries (`cs_view_*`) and
   * Virtual Items (`cs_tmdb_*`), plus native Emby ❤️ Favorite and playback progress hooks.
   * Returns `true` if handled, `false` if the request should continue to upstream Emby.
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

    // 0. CORS preflight for virtual endpoints & video streams
    if (
      req.method === 'OPTIONS' &&
      (pathname.includes('cs_tmdb_') ||
        pathname.includes('cs_view_') ||
        EMBY_VIDEO_STREAM_RE.test(pathname) ||
        EMBY_FAVORITE_ITEM_RE.test(pathname))
    ) {
      res.statusCode = 204;
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, POST, DELETE, OPTIONS');
      res.setHeader(
        'Access-Control-Allow-Headers',
        'Range, Authorization, X-Emby-Authorization, X-Emby-Token, Content-Type'
      );
      res.setHeader('Access-Control-Expose-Headers', 'Content-Range, Content-Length, Accept-Ranges');
      res.end();
      return true;
    }

    const getSubInfo = (tmdbId: number, mediaType: MediaType) => {
      if (ctx.getSubscriptionInfo) return ctx.getSubscriptionInfo(tmdbId, mediaType);
      return { subscribed: Boolean(ctx.isSubscribed?.(tmdbId, mediaType)) };
    };
    const filterOwnedIfNeeded = (list: VirtualCatalogEntry[]) => {
      if (!ctx.hideInLibrary || !ctx.isInLibrary) return list;
      return list.filter((e) => !ctx.isInLibrary!(e.item.tmdb_id, e.item.media_type));
    };
    const catalogOpts = {
      base: tmdbBase,
      apiKey: tmdbApiKey,
      sourceMode: ctx.virtualSource,
      fallbackItems: ctx.fallbackRankings,
      enabledViews: ctx.virtualLibs,
      maxPerView: ctx.virtualLibSize,
      refreshHours: ctx.virtualRefreshHours,
    };

    // A. Virtual Library View / Virtual Item Image Proxy: GET /(emby/)?Items/(cs_view_*|cs_tmdb_*)/Images/:type
    const imgMatch = pathname.match(EMBY_ITEM_IMAGE_RE);
    if (imgMatch && (req.method === 'GET' || req.method === 'HEAD')) {
      const rawId = safeDecodeUriSegment(imgMatch[1] || '');
      const imageType = safeDecodeUriSegment(imgMatch[2] || 'Primary');
      const viewDef = parseVirtualViewId(rawId);
      if (viewDef) {
        const catalog = await getVirtualLibraryCatalogCached(catalogOpts);
        await serveVirtualViewImage({
          view: viewDef,
          imageType,
          catalog,
          deliveryMode: ctx.posterDeliveryMode,
          req,
          res,
        });
        return true;
      }
      const parsed = parseVirtualItemId(rawId);
      if (parsed) {
        await serveVirtualTmdbImage({
          parsed,
          imageType,
          tmdbBase,
          tmdbApiKey,
          deliveryMode: ctx.posterDeliveryMode,
          req,
          res,
        });
        return true;
      }
    }

    // B. Virtual Item Stream / Play: GET|HEAD /(emby/)?(emby/)?Videos/cs_tmdb_*/(stream|original|master|main).* or Items/cs_tmdb_*/Download
    if (req.method === 'GET' || req.method === 'HEAD') {
      const vMatch = pathname.match(EMBY_VIDEO_STREAM_RE);
      const dMatch = !vMatch ? pathname.match(EMBY_ITEM_DOWNLOAD_RE) : null;
      const rawId = safeDecodeUriSegment((vMatch ? vMatch[1] : dMatch ? dMatch[1] : '') || '');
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
            : outcome.outcome === 'no_source'
              ? 'no_source'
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
      const rawId = safeDecodeUriSegment(pbMatch[1] || '');
      const parsed = parseVirtualItemId(rawId);
      if (parsed) {
        // Pre-warm instant transfer / lookup right when PlaybackInfo fires (gives player 1-2s head start!)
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

    // D. Virtual Library Home Row Latest: GET /(emby/)?Users/:uid/Items/Latest?ParentId=cs_view_*
    // IMPORTANT: Emby /Items/Latest returns a bare JSON array [...], NOT { Items: [...] }!
    if (EMBY_ITEMS_LATEST_RE.test(pathname) && req.method === 'GET') {
      const parentIdParam = (
        urlObj.searchParams.get('ParentId') ||
        urlObj.searchParams.get('parentId') ||
        ''
      ).trim();
      const viewDef = parseVirtualViewId(parentIdParam);
      if (viewDef) {
        const [catalog, serverId] = await Promise.all([
          getVirtualLibraryCatalogCached(catalogOpts),
          this.ensureServerId(targetUrl),
        ]);
        const limit = Math.max(1, Math.min(40, Number(urlObj.searchParams.get('Limit') || 16) || 16));
        const entries = filterOwnedIfNeeded(catalog.views[viewDef.key] || []).slice(0, limit);
        const dtos = entries.map((e) => {
          const subInfo = getSubInfo(e.item.tmdb_id, e.item.media_type);
          return buildEmbyBaseItemDto({
            item: e.item,
            serverId,
            alreadySubscribed: subInfo.subscribed,
            subSource: subInfo.subSource,
            protectManualUnfav: ctx.unfavProtectManual,
            posterPath: e.posterPath,
            backdropPath: e.backdropPath,
            parentId: viewDef.id,
            hideBadge: true,
            watchPromoteMin: ctx.watchPromoteMin,
            noSourceAutoSub: ctx.noSourceAutoSub,
          });
        });
        sendJson(res, 200, dtos);
        return true;
      }
    }

    // D2. Virtual Library Genres: GET /(emby/)?Genres?ParentId=cs_view_*
    if (EMBY_GENRES_RE.test(pathname) && req.method === 'GET') {
      const parentIdParam = (
        urlObj.searchParams.get('ParentId') ||
        urlObj.searchParams.get('parentId') ||
        ''
      ).trim();
      const viewDef = parseVirtualViewId(parentIdParam);
      if (viewDef) {
        const [catalog, serverId] = await Promise.all([
          getVirtualLibraryCatalogCached(catalogOpts),
          this.ensureServerId(targetUrl),
        ]);
        const items = buildVirtualViewGenreDtos(
          filterOwnedIfNeeded(catalog.views[viewDef.key] || []),
          serverId
        );
        sendJson(res, 200, { Items: items, TotalRecordCount: items.length });
        return true;
      }
    }

    // D3. Virtual Item or Virtual View Single Detail: GET /(emby/)?Users/:uid/Items/(cs_view_*|cs_tmdb_*)
    const detailMatch = pathname.match(EMBY_ITEM_DETAIL_RE);
    if (detailMatch && req.method === 'GET') {
      const rawId = safeDecodeUriSegment(detailMatch[1] || '');
      const viewDef = parseVirtualViewId(rawId);
      if (viewDef) {
        const [catalog, serverId] = await Promise.all([
          getVirtualLibraryCatalogCached(catalogOpts),
          this.ensureServerId(targetUrl),
        ]);
        const count = filterOwnedIfNeeded(catalog.views[viewDef.key] || []).length;
        sendJson(res, 200, buildVirtualViewFolderDto(viewDef, serverId, count));
        return true;
      }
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
      const rawId = safeDecodeUriSegment(seasonsMatch[1] || '');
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
      const rawId = safeDecodeUriSegment(episodesMatch[1] || '');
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

    // H. Items by Ids or ParentId targeting virtual views (`cs_view_*`) or virtual items (`cs_tmdb_*`)
    if (EMBY_ITEMS_LIST_RE.test(pathname) && req.method === 'GET') {
      const idsParam = (urlObj.searchParams.get('Ids') || urlObj.searchParams.get('ids') || '').trim();
      if (
        idsParam &&
        idsParam.split(',').some((id) => isVirtualItemId(id.trim()) || isVirtualViewId(id.trim()))
      ) {
        const items: Array<Record<string, unknown>> = [];
        const serverId = await this.ensureServerId(targetUrl);
        for (const raw of idsParam.split(',')) {
          const trimmed = raw.trim();
          const viewDef = parseVirtualViewId(trimmed);
          if (viewDef) {
            items.push(buildVirtualViewFolderDto(viewDef, serverId));
            continue;
          }
          const parsed = parseVirtualItemId(trimmed);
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

      const viewDef = parseVirtualViewId(parentIdParam);
      if (viewDef) {
        const [catalog, serverId] = await Promise.all([
          getVirtualLibraryCatalogCached(catalogOpts),
          this.ensureServerId(targetUrl),
        ]);
        let pool = filterOwnedIfNeeded(catalog.views[viewDef.key] || []);
        const genreFilter = (urlObj.searchParams.get('Genres') || '').trim();
        const yearFilter = (urlObj.searchParams.get('Years') || '').trim();

        // Dynamic TMDB /discover backfill when browsing by Genre or Year yields sparse cached matches
        if ((genreFilter || yearFilter) && tmdbApiKey.trim()) {
          const initialMatch = filterAndSortVirtualViewEntries(pool, urlObj.searchParams);
          if (initialMatch.total < 24) {
            const extraEntries = await fetchDynamicDiscoverForViewCached({
              view: viewDef,
              base: tmdbBase,
              apiKey: tmdbApiKey,
              genreFilter,
              yearFilter,
            });
            if (extraEntries.length > 0) {
              const seen = new Set(pool.map((e) => `${e.item.media_type}:${e.item.tmdb_id}`));
              const merged = [...pool];
              for (const ex of filterOwnedIfNeeded(extraEntries)) {
                const k = `${ex.item.media_type}:${ex.item.tmdb_id}`;
                if (!seen.has(k)) {
                  seen.add(k);
                  merged.push(ex);
                }
              }
              pool = merged;
            }
          }
        }

        const { total, items: entries } = filterAndSortVirtualViewEntries(pool, urlObj.searchParams);
        const dtos = entries.map((e) => {
          const subInfo = getSubInfo(e.item.tmdb_id, e.item.media_type);
          return buildEmbyBaseItemDto({
            item: e.item,
            serverId,
            alreadySubscribed: subInfo.subscribed,
            subSource: subInfo.subSource,
            protectManualUnfav: ctx.unfavProtectManual,
            posterPath: e.posterPath,
            backdropPath: e.backdropPath,
            parentId: viewDef.id,
            hideBadge: true,
            watchPromoteMin: ctx.watchPromoteMin,
            noSourceAutoSub: ctx.noSourceAutoSub,
          });
        });
        sendJson(res, 200, { Items: dtos, TotalRecordCount: total });
        return true;
      }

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
      const rawId = safeDecodeUriSegment(auxMatch[1] || '');
      if (isVirtualItemId(rawId) || isVirtualViewId(rawId)) {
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

    // J. Native Emby ❤️ Favorite Button -> Subscribe / Unsubscribe in CloudSub!
    const favMatch = pathname.match(EMBY_FAVORITE_ITEM_RE);
    if (favMatch && (req.method === 'POST' || req.method === 'DELETE')) {
      const rawId = safeDecodeUriSegment(favMatch[1] || '');
      const parsed = parseVirtualItemId(rawId);
      if (parsed) {
        const wantFavorite = req.method === 'POST';
        let finalFav = wantFavorite;
        if (ctx.onVirtualFavorite) {
          const r = await ctx.onVirtualFavorite(parsed, wantFavorite);
          finalFav = r.isFavorite;
        }
        sendJson(res, 200, {
          IsFavorite: finalFav,
          Played: false,
          PlayCount: 0,
          PlaybackPositionTicks: 0,
        });
        return true;
      }
    }

    // K. Played state toggles on virtual items -> acknowledge cleanly without hitting upstream Emby
    const playedMatch = pathname.match(EMBY_PLAYED_ITEM_RE);
    if (playedMatch && isVirtualItemId(safeDecodeUriSegment(playedMatch[1] || ''))) {
      sendJson(res, 200, { Played: false, PlayCount: 0, PlaybackPositionTicks: 0 });
      return true;
    }

    // L. Playback progress / stopped reporting -> watch-threshold auto-promote & subscribe
    const playEvtMatch = pathname.match(EMBY_SESSIONS_PLAYING_RE);
    if (playEvtMatch && req.method === 'POST') {
      const rawBody = await this.readSmallRequestBody(req, 128 * 1024);
      let itemId = '';
      let positionSec = 0;
      let runtimeSec = 0;
      try {
        const json = JSON.parse(rawBody.toString('utf8')) as {
          ItemId?: string;
          Item?: { Id?: string; RunTimeTicks?: number };
          PositionTicks?: number;
          RunTimeTicks?: number;
        };
        itemId = String(json?.ItemId || json?.Item?.Id || '').trim();
        positionSec = Math.max(0, Number(json?.PositionTicks || 0) / 10_000_000);
        runtimeSec = Math.max(0, Number(json?.RunTimeTicks || json?.Item?.RunTimeTicks || 0) / 10_000_000);
      } catch {
        // Safe to ignore: some Emby clients send empty or non-JSON bodies; forward rawBody upstream untouched.
      }

      const parsed = parseVirtualItemId(itemId);
      if (parsed) {
        const subEvt = (playEvtMatch[1] || '').toLowerCase();
        const event: 'start' | 'progress' | 'stop' =
          subEvt === 'progress' ? 'progress' : subEvt === 'stopped' ? 'stop' : 'start';
        if (ctx.onVirtualProgress) {
          await ctx.onVirtualProgress({ parsed, positionSec, runtimeSec, event });
        }
        res.statusCode = 204;
        res.setHeader('Access-Control-Allow-Origin', '*');
        res.end();
        return true;
      }

      // Not a virtual item:
      if (isStandaloneEmbyMode(ctx.serverMode) && ctx.standalone) {
        // Persist Cloud Library watch progress directly in SQLite (body was already read)
        if (itemId) {
          const posTicks = Math.round(positionSec * 10_000_000);
          const rtTicks = Math.round(runtimeSec * 10_000_000);
          const isComplete = rtTicks > 0 && posTicks / rtTicks >= 0.9;
          const prev = ctx.standalone.getWatchStates()[itemId];
          ctx.standalone.saveWatchState(itemId, {
            positionTicks: isComplete ? 0 : posTicks,
            runtimeTicks: rtTicks || prev?.runtimeTicks || 0,
            played: isComplete ? true : Boolean(prev?.played),
            playCount: isComplete ? (prev?.playCount || 0) + 1 : prev?.playCount || 0,
            lastPlayedAt: Math.floor(Date.now() / 1000),
          });
        }
        res.statusCode = 204;
        res.end();
        return true;
      }

      // Proxy mode: forward buffered body transparently to upstream Emby
      this.forwardBufferedHttpRequest(req, res, targetUrl, rawBody);
      return true;
    }

    return false;
  }

  private async readSmallRequestBody(req: IncomingMessage, maxBytes: number): Promise<Buffer> {
    if (req.readableEnded) return Buffer.alloc(0);
    const chunks: Buffer[] = [];
    let total = 0;
    for await (const chunk of req) {
      const b = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      chunks.push(b);
      total += b.length;
      if (total >= maxBytes) break;
    }
    return Buffer.concat(chunks);
  }

  private forwardBufferedHttpRequest(
    req: IncomingMessage,
    res: ServerResponse,
    targetUrl: URL,
    body: Buffer
  ): void {
    this.stats.proxied += 1;
    const isHttps = targetUrl.protocol === 'https:';
    const requestMod = isHttps ? https : http;
    const basePath = targetUrl.pathname.replace(/\/+$/, '');
    const upstreamPath = `${basePath}${req.url || '/'}`;
    const headers = this.buildForwardHeaders(req, targetUrl);
    headers['content-length'] = String(body.length);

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
        const outHeaders: http.OutgoingHttpHeaders = {};
        for (const [k, v] of Object.entries(upstreamRes.headers)) {
          if (v === undefined) continue;
          if (HOP_BY_HOP_HEADERS.has(k.toLowerCase())) continue;
          outHeaders[k] = v;
        }
        upstreamRes.on('error', () => {
          if (!res.writableEnded) res.end();
        });
        res.writeHead(upstreamRes.statusCode || 200, outHeaders);
        upstreamRes.pipe(res);
      }
    );
    upstreamReq.on('timeout', () => {
      upstreamReq.destroy(new Error('Emby 上游响应超时'));
    });
    upstreamReq.on('error', (err) => {
      if (!res.headersSent) {
        res.statusCode = 502;
        res.end(`Upstream Emby error: ${err.message}`);
      } else if (!res.writableEnded) {
        res.end();
      }
    });
    res.once('close', () => {
      if (!res.writableEnded) upstreamReq.destroy();
    });
    upstreamReq.end(body);
  }

  /**
   * Transparently proxies `GET /(emby/)?Users/:uid/Views` and appends the 3 built-in
   * CloudSub TMDB Virtual Libraries (`🔥 热门电影`, `📺 热播剧集`, `✨ 热门动漫`).
   */
  private async proxyViewsAndInjectVirtual(
    req: IncomingMessage,
    res: ServerResponse,
    targetUrl: URL,
    ctx: EmbyProxyContext
  ): Promise<void> {
    this.stats.proxied += 1;
    const isHttps = targetUrl.protocol === 'https:';
    const requestMod = isHttps ? https : http;
    const basePath = targetUrl.pathname.replace(/\/+$/, '');
    const upstreamPath = `${basePath}${req.url || '/'}`;
    const headers = this.buildForwardHeaders(req, targetUrl, { forceIdentityEncoding: true });

    const upstream = await new Promise<{
      ok: boolean;
      statusCode: number;
      headers: http.IncomingHttpHeaders;
      body: Buffer;
      error?: string;
    }>((resolve) => {
      let settled = false;
      const done = (payload: {
        ok: boolean;
        statusCode: number;
        headers: http.IncomingHttpHeaders;
        body: Buffer;
        error?: string;
      }) => {
        if (settled) return;
        settled = true;
        resolve(payload);
      };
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
          let totalBytes = 0;
          upstreamRes.on('data', (c) => {
            const buf = Buffer.isBuffer(c) ? c : Buffer.from(c);
            totalBytes += buf.length;
            if (totalBytes > MAX_PROXY_JSON_BYTES) {
              upstreamReq.destroy(new Error('Emby 响应体积超限'));
              return;
            }
            chunks.push(buf);
          });
          upstreamRes.on('error', (err) => {
            done({ ok: false, statusCode: 502, headers: {}, body: Buffer.alloc(0), error: err.message });
          });
          upstreamRes.on('end', () => {
            done({
              ok: true,
              statusCode: upstreamRes.statusCode || 200,
              headers: upstreamRes.headers,
              body: Buffer.concat(chunks, totalBytes),
            });
          });
        }
      );
      upstreamReq.on('timeout', () => {
        upstreamReq.destroy(new Error('Emby 上游响应超时'));
      });
      upstreamReq.on('error', (err) => {
        done({
          ok: false,
          statusCode: 502,
          headers: {},
          body: Buffer.alloc(0),
          error: err.message,
        });
      });
      res.once('close', () => {
        if (!res.writableEnded && !settled) {
          upstreamReq.destroy();
          done({ ok: false, statusCode: 499, headers: {}, body: Buffer.alloc(0), error: 'client closed' });
        }
      });
      upstreamReq.end();
    });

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
    if (upstream.statusCode === 200 && /application\/json/i.test(contentType)) {
      try {
        const parsed = JSON.parse(upstream.body.toString('utf8')) as Record<string, unknown>;
        if (Array.isArray(parsed.Items)) {
          const existing = parsed.Items as Array<Record<string, unknown>>;
          if (!this.cachedServerId) {
            const sid = existing.find((x) => typeof x?.ServerId === 'string' && x.ServerId)?.ServerId;
            if (typeof sid === 'string' && sid) this.cachedServerId = sid;
          }
          const serverId = this.cachedServerId || (await this.ensureServerId(targetUrl));
          // Kick off background cache warm if not yet populated
          void getVirtualLibraryCatalogCached({
            base: ctx.tmdbBase || 'https://api.themoviedb.org/3',
            apiKey: ctx.tmdbApiKey || '',
            sourceMode: ctx.virtualSource,
            fallbackItems: ctx.fallbackRankings,
            enabledViews: ctx.virtualLibs,
            maxPerView: ctx.virtualLibSize,
            refreshHours: ctx.virtualRefreshHours,
          }).catch(() => {});

          const existingIds = new Set(existing.map((x) => String(x?.Id || '')));
          const virtualViews = buildVirtualViewDtos(serverId, undefined, ctx.virtualLibs).filter(
            (v) => !existingIds.has(String(v.Id))
          );
          parsed.Items = [...existing, ...virtualViews];
          parsed.TotalRecordCount = (parsed.Items as unknown[]).length;
          finalBody = Buffer.from(JSON.stringify(parsed), 'utf8');
        }
      } catch (err) {
        // Keep upstream response untouched, but log so broken virtual-view injection or malformed Emby JSON is visible.
        console.warn('[CloudSub:embyProxy] Failed to parse/inject virtual views into upstream Emby JSON:', err);
      }
    }

    const outHeaders: http.OutgoingHttpHeaders = {};
    for (const [k, v] of Object.entries(upstream.headers)) {
      if (v === undefined) continue;
      const lower = k.toLowerCase();
      if (HOP_BY_HOP_HEADERS.has(lower) || lower === 'content-length' || lower === 'content-encoding') continue;
      outHeaders[k] = v;
    }
    const compressed = compressBufferForHttp(req, finalBody, contentType);
    applyCompressedResponseHeaders(outHeaders, compressed.body, compressed.encoding);
    res.writeHead(upstream.statusCode, outHeaders);
    res.end(compressed.body);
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
    const subInfo = ctx.getSubscriptionInfo
      ? ctx.getSubscriptionInfo(parsed.tmdbId, parsed.mediaType)
      : { subscribed: Boolean(ctx.isSubscribed?.(parsed.tmdbId, parsed.mediaType)) };

    if (parsed.kind === 'movie' || parsed.kind === 'tv') {
      return buildEmbyBaseItemDto({
        item: detail.item,
        serverId,
        alreadySubscribed: subInfo.subscribed,
        subSource: subInfo.subSource,
        protectManualUnfav: ctx.unfavProtectManual,
        posterPath: detail.posterPath,
        backdropPath: detail.backdropPath,
        includeMediaSources: parsed.kind === 'movie',
        watchPromoteMin: ctx.watchPromoteMin,
        noSourceAutoSub: ctx.noSourceAutoSub,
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
    const subInfo = ctx.getSubscriptionInfo
      ? ctx.getSubscriptionInfo(tmdbId, 'tv')
      : { subscribed: Boolean(ctx.isSubscribed?.(tmdbId, 'tv')) };
    return eps.map((ep) =>
      buildEmbyEpisodeDto({
        detail,
        ep,
        serverId,
        alreadySubscribed: subInfo.subscribed,
        subSource: subInfo.subSource,
        protectManualUnfav: ctx.unfavProtectManual,
        includeMediaSources,
        watchPromoteMin: ctx.watchPromoteMin,
        noSourceAutoSub: ctx.noSourceAutoSub,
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
      timeoutMs: 3000,
      localPool: ctx.fallbackRankings,
    });

    const upstreamPromise = new Promise<{
      ok: boolean;
      statusCode: number;
      headers: http.IncomingHttpHeaders;
      body: Buffer;
      error?: string;
    }>((resolve) => {
      let settled = false;
      const done = (payload: {
        ok: boolean;
        statusCode: number;
        headers: http.IncomingHttpHeaders;
        body: Buffer;
        error?: string;
      }) => {
        if (settled) return;
        settled = true;
        resolve(payload);
      };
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
          let totalBytes = 0;
          upstreamRes.on('data', (c) => {
            const buf = Buffer.isBuffer(c) ? c : Buffer.from(c);
            totalBytes += buf.length;
            if (totalBytes > MAX_PROXY_JSON_BYTES) {
              upstreamReq.destroy(new Error('Emby 搜索响应体积超限'));
              return;
            }
            chunks.push(buf);
          });
          upstreamRes.on('error', (err) => {
            done({ ok: false, statusCode: 502, headers: {}, body: Buffer.alloc(0), error: err.message });
          });
          upstreamRes.on('end', () => {
            done({
              ok: true,
              statusCode: upstreamRes.statusCode || 200,
              headers: upstreamRes.headers,
              body: Buffer.concat(chunks, totalBytes),
            });
          });
        }
      );
      upstreamReq.on('timeout', () => {
        upstreamReq.destroy(new Error('Emby 上游搜索响应超时'));
      });
      upstreamReq.on('error', (err) => {
        done({
          ok: false,
          statusCode: 502,
          headers: {},
          body: Buffer.alloc(0),
          error: err.message,
        });
      });
      res.once('close', () => {
        if (!res.writableEnded && !settled) {
          upstreamReq.destroy();
          done({ ok: false, statusCode: 499, headers: {}, body: Buffer.alloc(0), error: 'client closed' });
        }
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
            limit: isHintsEndpoint ? 10 : 8,
          });

          if (newCandidates.length > 0) {
            const injected = newCandidates.map((item) => {
              const subInfo = ctx.getSubscriptionInfo
                ? ctx.getSubscriptionInfo(item.tmdb_id, item.media_type)
                : { subscribed: Boolean(ctx.isSubscribed?.(item.tmdb_id, item.media_type)) };
              return isHintsEndpoint
                ? buildEmbySearchHintDto(item, serverId, subInfo.subscribed)
                : buildEmbyBaseItemDto({
                    item,
                    serverId,
                    alreadySubscribed: subInfo.subscribed,
                    subSource: subInfo.subSource,
                    protectManualUnfav: ctx.unfavProtectManual,
                    watchPromoteMin: ctx.watchPromoteMin,
                    noSourceAutoSub: ctx.noSourceAutoSub,
                  });
            });
            parsed[listKey] = [...existingArr, ...injected];
            const prevTotal = Number(parsed.TotalRecordCount ?? existingArr.length);
            parsed.TotalRecordCount = Math.max(prevTotal + injected.length, existingArr.length + injected.length);
            finalBody = Buffer.from(JSON.stringify(parsed), 'utf8');
          }
        }
      } catch (err) {
        // Keep upstream response untouched, but log so broken search injection or malformed Emby JSON is visible.
        console.warn('[CloudSub:embyProxy] Failed to parse/inject search results into upstream Emby JSON:', err);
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
    const compressed = compressBufferForHttp(req, finalBody, contentType);
    applyCompressedResponseHeaders(outHeaders, compressed.body, compressed.encoding);
    res.writeHead(upstream.statusCode, outHeaders);
    res.end(compressed.body);
  }

  private async handleHttpRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    proxyResReqMap.set(res, req);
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

    // 2.5 Standalone / Pure Standalone Emby Protocol Server Mode (No upstream Emby server required!)
    if (isStandaloneEmbyMode(ctx.serverMode) && ctx.standalone) {
      const dummyTarget = new URL('http://127.0.0.1');
      const imgMatch = pathname.match(EMBY_ITEM_IMAGE_RE);
      const isVirtualImgReq =
        Boolean(imgMatch) &&
        (isVirtualItemId(safeDecodeUriSegment(imgMatch![1] || '')) ||
          isVirtualViewId(safeDecodeUriSegment(imgMatch![1] || '')));

      const hasVirtualTarget =
        pathname.includes('cs_tmdb_') ||
        pathname.includes('cs_view_') ||
        isVirtualItemId(urlObj.searchParams.get('ParentId') || urlObj.searchParams.get('parentId') || '') ||
        isVirtualViewId(urlObj.searchParams.get('ParentId') || urlObj.searchParams.get('parentId') || '') ||
        isVirtualItemId(urlObj.searchParams.get('SeriesId') || urlObj.searchParams.get('seriesId') || '') ||
        (urlObj.searchParams.get('Ids') || urlObj.searchParams.get('ids') || '')
          .split(',')
          .some((id) => isVirtualItemId(id.trim()) || isVirtualViewId(id.trim())) ||
        (EMBY_SESSIONS_PLAYING_RE.test(pathname) && req.method === 'POST');

      if (isVirtualImgReq) {
        const handledImg = await this.tryHandleVirtualItemRequest(req, res, urlObj, pathname, dummyTarget, ctx);
        if (handledImg) return;
      } else if (hasVirtualTarget && req.method !== 'OPTIONS') {
        if (!isStandaloneRequestAuthorized(req, urlObj, ctx.standalone)) {
          sendJson(res, 401, { error: 'Unauthorized: missing or invalid Emby session token' });
          return;
        }
        const handledVirtual = await this.tryHandleVirtualItemRequest(req, res, urlObj, pathname, dummyTarget, ctx);
        if (handledVirtual) return;
      }

      await handleStandaloneEmbyRequest({
        req,
        res,
        urlObj,
        pathname,
        ctx: ctx.standalone,
        onRedirect302: () => {
          this.stats.redirects302 += 1;
        },
      });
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
          '<p>请先打开 CloudSub 管理后台 → 系统设置 →「Emby 与 STRM 加速」填写有效的 <code>Emby 地址</code>（如 <code>http://192.168.1.10:8096</code>），或切换为「独立内置 Emby 服务器」模式。</p>' +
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
        const itemId = safeDecodeUriSegment((videoMatch ? videoMatch[1] : downloadMatch![1]) || '');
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
      const itemId = safeDecodeUriSegment(pbMatch[1] || '');
      await this.proxyPlaybackInfoAndInspect(req, res, targetUrl, itemId, ctx);
      return;
    }

    // 5.2 Inject 3 Built-in TMDB Virtual Libraries into Emby Home `Users/:uid/Views`
    if (
      req.method === 'GET' &&
      ctx.instantEnable &&
      ctx.virtualLibsEnable !== false &&
      EMBY_USERS_VIEWS_RE.test(pathname)
    ) {
      await this.proxyViewsAndInjectVirtual(req, res, targetUrl, ctx);
      return;
    }

    // 5.5 Normal Emby Search -> Inject Universal Fuzzy Virtual Items directly into Search results (works even without TMDB key!)
    if (
      req.method === 'GET' &&
      ctx.instantEnable &&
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
        if (clientAuth && hasFuzzyMinimumQuery(cleanQuery)) {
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
      // Safe to ignore: relative Location headers fail new URL() and need no origin rewriting.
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
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        resolve();
      };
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
          let totalBytes = 0;
          upstreamRes.on('data', (c) => {
            const buf = Buffer.isBuffer(c) ? c : Buffer.from(c);
            totalBytes += buf.length;
            if (totalBytes > MAX_PROXY_JSON_BYTES) {
              upstreamReq.destroy(new Error('PlaybackInfo 响应体积超限'));
              return;
            }
            respChunks.push(buf);
          });
          upstreamRes.on('error', (err) => {
            if (!res.headersSent) {
              res.statusCode = 502;
              res.setHeader('Content-Type', 'application/json; charset=utf-8');
              res.end(JSON.stringify({ ok: false, error: `读取 Emby 响应失败：${err.message}` }));
            } else if (!res.writableEnded) {
              res.end();
            }
            done();
          });
          upstreamRes.on('end', () => {
            let bodyBuf = Buffer.concat(respChunks, totalBytes);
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
                          // Safe to ignore: msPath may already be a relative URL without an origin; keep original.
                        }
                      }
                    }
                  }

                  if (modified) {
                    bodyBuf = Buffer.from(JSON.stringify(parsed), 'utf8');
                  }
                }
              } catch (err) {
                // Keep upstream response untouched, but log so failed PlaybackInfo inspection / STRM URL rewriting is visible.
                console.warn(`[CloudSub:embyProxy] Failed to parse/rewrite PlaybackInfo JSON (itemId=${itemId}):`, err);
              }
            }

            if (!res.destroyed && !res.writableEnded) {
              const outHeaders: http.OutgoingHttpHeaders = {};
              for (const [k, v] of Object.entries(upstreamRes.headers)) {
                if (v === undefined) continue;
                const lower = k.toLowerCase();
                if (HOP_BY_HOP_HEADERS.has(lower) || lower === 'content-length' || lower === 'content-encoding') {
                  continue;
                }
                outHeaders[k] = v;
              }
              const compressed = compressBufferForHttp(req, bodyBuf, upstreamRes.headers['content-type']);
              applyCompressedResponseHeaders(outHeaders, compressed.body, compressed.encoding);
              res.writeHead(upstreamRes.statusCode || 200, outHeaders);
              res.end(compressed.body);
            }
            done();
          });
        }
      );

      upstreamReq.on('timeout', () => {
        upstreamReq.destroy(new Error('Emby PlaybackInfo 响应超时'));
      });
      upstreamReq.on('error', (err) => {
        if (!res.headersSent) {
          res.statusCode = 502;
          res.setHeader('Content-Type', 'application/json; charset=utf-8');
          res.end(JSON.stringify({ ok: false, error: `连接 Emby 失败：${err.message}` }));
        } else if (!res.writableEnded) {
          res.end();
        }
        done();
      });
      res.once('close', () => {
        if (!res.writableEnded && !settled) {
          upstreamReq.destroy();
          done();
        }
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
        upstreamRes.on('error', () => {
          if (!res.writableEnded) res.end();
        });
        res.writeHead(upstreamRes.statusCode || 200, outHeaders);
        upstreamRes.pipe(res);
      }
    );

    upstreamReq.on('error', (err) => {
      if (!res.headersSent) {
        res.statusCode = 502;
        res.setHeader('Content-Type', 'text/plain; charset=utf-8');
        res.end(`Emby Upstream Unavailable: ${err.message}`);
      } else if (!res.writableEnded) {
        res.end();
      }
    });

    req.on('error', () => {
      upstreamReq.destroy();
    });

    res.once('close', () => {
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
    if (isStandaloneEmbyMode(ctx?.serverMode)) {
      if (ctx?.standalone) {
        const ok = handleStandaloneEmbyWebSocketUpgrade({
          req,
          socket: clientSocket,
          head,
          ctx: ctx.standalone,
        });
        if (ok) this.stats.wsConnections += 1;
        return;
      }
      clientSocket.write('HTTP/1.1 503 Service Unavailable\r\n\r\n');
      clientSocket.destroy();
      return;
    }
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
    this.activeSockets.add(upstreamSocket);
    upstreamSocket.once('close', () => this.activeSockets.delete(upstreamSocket));

    let connected = false;
    const cleanup = () => {
      if (!connected && !clientSocket.destroyed && clientSocket.writable) {
        try {
          clientSocket.write('HTTP/1.1 502 Bad Gateway\r\n\r\n');
        } catch {
          // Safe to ignore: best-effort 502 during error/timeout teardown; sockets are destroyed immediately below.
        }
      }
      if (!clientSocket.destroyed) clientSocket.destroy();
      if (!upstreamSocket.destroyed) upstreamSocket.destroy();
    };

    upstreamSocket.setTimeout(15_000, cleanup);
    upstreamSocket.on('error', cleanup);
    clientSocket.on('error', cleanup);
    upstreamSocket.on('close', () => {
      if (!clientSocket.destroyed) clientSocket.end();
    });
    clientSocket.on('close', () => {
      if (!upstreamSocket.destroyed) upstreamSocket.end();
    });

    const onConnect = () => {
      connected = true;
      upstreamSocket.setTimeout(0);
      clientSocket.setKeepAlive(true, 30_000);
      upstreamSocket.setKeepAlive(true, 30_000);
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
