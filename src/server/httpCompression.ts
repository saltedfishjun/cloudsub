import type { NextFunction, Request, Response } from 'express';
import crypto from 'node:crypto';
import fs from 'node:fs';
import type { IncomingMessage, OutgoingHttpHeaders } from 'node:http';
import net from 'node:net';
import path from 'node:path';
import zlib from 'node:zlib';

export type CompressionEncoding = 'br' | 'gzip';
export type CompressionMode = 'auto' | 'always' | 'off';

const COMPRESS_MIN_BYTES = 1024;

const COMPRESSIBLE_CONTENT_TYPE_RE =
  /^(?:text\/(?!event-stream\b)|application\/(?:json|javascript|ecmascript|xml|xhtml\+xml|wasm|manifest\+json|ld\+json)|image\/svg\+xml\b|.*\+json\b|.*\+xml\b)/i;

const SKIP_PATH_PREFIXES = ['/api/strm/play', '/api/strm/hls', '/api/poster'];

const STATIC_MIME_BY_EXT: Record<string, string> = {
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.svg': 'image/svg+xml; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
};

export function getCompressionMode(): CompressionMode {
  if (
    process.env.CLOUDSUB_DISABLE_COMPRESSION === '1' ||
    process.env.CLOUDSUB_DISABLE_COMPRESSION === 'true'
  ) {
    return 'off';
  }
  const raw = String(process.env.CLOUDSUB_COMPRESSION_MODE || 'auto').trim().toLowerCase();
  if (raw === 'off' || raw === '0' || raw === 'false') return 'off';
  if (raw === 'always' || raw === 'on' || raw === 'force') return 'always';
  return 'auto';
}

export function isCompressibleContentType(contentType: string | number | string[] | undefined): boolean {
  if (!contentType) return false;
  const raw = Array.isArray(contentType) ? contentType[0] : String(contentType);
  const mime = raw.split(';')[0]?.trim() || '';
  if (!mime) return false;
  return COMPRESSIBLE_CONTENT_TYPE_RE.test(mime);
}

function normalizeIpLiteral(raw: string): string {
  let ip = String(raw || '').trim();
  if (!ip) return '';
  if (ip.startsWith('[') && ip.includes(']')) {
    ip = ip.slice(1, ip.indexOf(']'));
  }
  if (ip.startsWith('::ffff:')) {
    ip = ip.slice(7);
  }
  const zoneIdx = ip.indexOf('%');
  if (zoneIdx !== -1) ip = ip.slice(0, zoneIdx);
  return ip.trim().toLowerCase();
}

/**
 * Checks whether an IP belongs to local LAN / loopback (RFC1918, loopback, IPv6 ULA/link-local).
 * Explicitly treats CGNAT 100.64.0.0/10 (Tailscale / carrier NAT) as WAN (returns false).
 */
export function isPrivateLanIp(rawIp: string): boolean {
  const ip = normalizeIpLiteral(rawIp);
  if (!ip) return false;

  if (ip === '::1') return true;
  if (ip.startsWith('fe80:') || ip.startsWith('fc') || ip.startsWith('fd')) {
    return net.isIPv6(ip);
  }

  if (!net.isIPv4(ip)) return false;
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return false;
  }
  const [a, b] = parts;
  if (a === 127) return true; // 127.0.0.0/8 loopback
  if (a === 10) return true; // 10.0.0.0/8
  if (a === 192 && b === 168) return true; // 192.168.0.0/16
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
  if (a === 169 && b === 254) return true; // link-local
  // 100.64.0.0/10 (Tailscale / CGNAT) -> explicitly WAN (false)
  return false;
}

function extractHostWithoutPort(rawHost: string | undefined): string {
  const raw = String(rawHost || '').trim().toLowerCase();
  if (!raw) return '';
  if (raw.startsWith('[')) {
    const end = raw.indexOf(']');
    return end > 0 ? raw.slice(1, end) : raw;
  }
  const colonIdx = raw.lastIndexOf(':');
  return colonIdx > 0 ? raw.slice(0, colonIdx) : raw;
}

function isLanHostHeader(rawHost: string | undefined): boolean {
  const host = extractHostWithoutPort(rawHost);
  if (!host) return true;
  if (
    host === 'localhost' ||
    host.endsWith('.local') ||
    host.endsWith('.lan') ||
    host.endsWith('.home') ||
    host.endsWith('.internal')
  ) {
    return true;
  }
  if (net.isIP(host)) {
    return isPrivateLanIp(host);
  }
  // Public domain name (e.g. nas.example.com) -> likely WAN / reverse proxy / DDNS
  return false;
}

/**
 * Best-effort detection of direct gigabit LAN requests so dynamic runtime compression
 * can be skipped on LAN (0 CPU overhead) while staying active on WAN / reverse proxy / DDNS.
 */
export function isLikelyLanDirectRequest(req: IncomingMessage): boolean {
  if (!req) return false;

  // CDN / Cloudflare Tunnel headers always indicate WAN
  if (req.headers['cf-connecting-ip'] || req.headers['true-client-ip']) {
    return false;
  }

  // Cross-check Host header: public domain access (including Docker Bridge + DDNS/reverse proxy) -> WAN
  if (!isLanHostHeader(req.headers.host)) {
    return false;
  }

  // If behind a reverse proxy, inspect the client IP from proxy headers
  const xff = String(req.headers['x-forwarded-for'] || '').trim();
  if (xff) {
    const firstIp = xff.split(',')[0]?.trim() || '';
    return isPrivateLanIp(firstIp);
  }
  const xRealIp = String(req.headers['x-real-ip'] || '').trim();
  if (xRealIp) {
    return isPrivateLanIp(xRealIp);
  }

  // Direct socket connection
  const remoteIp = req.socket?.remoteAddress || '';
  return isPrivateLanIp(remoteIp);
}

function parseAcceptEncodingQualities(req: IncomingMessage): { br: number; gzip: number } {
  const raw = String(req.headers['accept-encoding'] || '').toLowerCase();
  if (!raw) return { br: 0, gzip: 0 };

  let brQ = -1;
  let gzipQ = -1;
  let starQ = -1;

  for (const part of raw.split(',')) {
    const segs = part.trim().split(';');
    const name = segs[0]?.trim();
    if (!name) continue;
    let q = 1;
    for (let i = 1; i < segs.length; i++) {
      const m = segs[i].trim().match(/^q\s*=\s*([0-9.]+)$/);
      if (m) {
        const parsed = Number(m[1]);
        if (Number.isFinite(parsed)) q = parsed;
      }
    }
    if (name === 'br') brQ = q;
    else if (name === 'gzip' || name === 'x-gzip') gzipQ = Math.max(gzipQ, q);
    else if (name === '*') starQ = q;
  }

  return {
    br: brQ >= 0 ? brQ : starQ > 0 ? starQ : 0,
    gzip: gzipQ >= 0 ? gzipQ : starQ > 0 ? starQ : 0,
  };
}

/**
 * Picks encoding for pre-compressed static files (.br / .gz) — 0 runtime CPU so always enabled
 * on both LAN and WAN (preferring pre-compressed Brotli Q11 over Gzip L9).
 */
export function selectPrecompressedEncoding(req: IncomingMessage): CompressionEncoding[] {
  if (!req) return [];
  if (req.headers.range || req.headers['x-no-compression']) return [];
  const { br, gzip } = parseAcceptEncodingQualities(req);
  const order: CompressionEncoding[] = [];
  if (br > 0 && br >= gzip) {
    order.push('br');
    if (gzip > 0) order.push('gzip');
  } else if (gzip > 0) {
    order.push('gzip');
    if (br > 0) order.push('br');
  } else if (br > 0) {
    order.push('br');
  }
  return order;
}

/**
 * Selects runtime dynamic compression encoding for API/JSON responses.
 * - In `auto` mode (default): skips LAN direct requests (0 CPU overhead) and uses ultra-fast
 *   `gzip level 1` on WAN / reverse-proxy / domain requests (~10x faster on NAS CPUs than br/gzip-6).
 * - Falls back to fast `br` (quality 2) only if client explicitly accepts `br` without `gzip`.
 */
export function selectCompressionEncoding(req: IncomingMessage): CompressionEncoding | null {
  if (!req) return null;
  const mode = getCompressionMode();
  if (mode === 'off') return null;

  const method = String(req.method || 'GET').toUpperCase();
  if (method === 'HEAD') return null;
  if (req.headers.range) return null;
  if (req.headers['x-no-compression']) return null;

  if (mode === 'auto' && isLikelyLanDirectRequest(req)) {
    return null;
  }

  const { br, gzip } = parseAcceptEncodingQualities(req);
  if (gzip > 0) return 'gzip';
  if (br > 0) return 'br';
  return null;
}

export function appendVaryAcceptEncoding(
  existing: string | number | string[] | undefined
): string {
  const parts = (Array.isArray(existing) ? existing.join(',') : String(existing || ''))
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (!parts.some((p) => p.toLowerCase() === 'accept-encoding' || p === '*')) {
    parts.push('Accept-Encoding');
  }
  return parts.join(', ');
}

function weakenEtag(etag: string | number | string[] | undefined): string | null {
  if (!etag) return null;
  const raw = Array.isArray(etag) ? etag[0] : String(etag);
  const trimmed = raw.trim();
  if (!trimmed || trimmed.startsWith('W/')) return null;
  return `W/${trimmed}`;
}

export function matchesIfNoneMatch(
  ifNoneMatchHeader: string | string[] | undefined,
  currentEtag: string
): boolean {
  if (!ifNoneMatchHeader || !currentEtag) return false;
  const raw = Array.isArray(ifNoneMatchHeader) ? ifNoneMatchHeader.join(',') : ifNoneMatchHeader;
  const stripWeak = (t: string) => t.trim().replace(/^W\//i, '');
  const target = stripWeak(currentEtag);
  for (const part of raw.split(',')) {
    const token = part.trim();
    if (!token) continue;
    if (token === '*') return true;
    if (stripWeak(token) === target) return true;
  }
  return false;
}

/**
 * Computes a fast weak ETag for JSON API payloads and returns `304 Not Modified` (0 bytes, 0 CPU)
 * when the client already holds the identical snapshot.
 */
export function sendJsonWithEtag(
  req: Request,
  res: Response,
  payload: unknown,
  etagPayload?: unknown
): boolean {
  const hashInput = JSON.stringify(etagPayload !== undefined ? etagPayload : payload);
  const digest = crypto.createHash('md5').update(hashInput).digest('base64url').slice(0, 16);
  const etag = `W/"${digest}"`;

  res.setHeader('Cache-Control', 'private, no-cache');
  res.setHeader('ETag', etag);

  if (matchesIfNoneMatch(req.headers['if-none-match'], etag)) {
    res.status(304).end();
    return true;
  }

  res.json(payload);
  return false;
}

export function compressBufferSync(
  buf: Buffer,
  encoding: CompressionEncoding
): Buffer {
  if (encoding === 'br') {
    return zlib.brotliCompressSync(buf, {
      params: {
        [zlib.constants.BROTLI_PARAM_QUALITY]: 2,
        [zlib.constants.BROTLI_PARAM_SIZE_HINT]: buf.length,
      },
    });
  }
  // Fast gzip level 1: ~200-400 MB/s on NAS CPUs while still shrinking JSON by ~70-80%
  return zlib.gzipSync(buf, { level: 1 });
}

/**
 * Compresses an in-memory Buffer for raw Node `http.ServerResponse` handlers (e.g. Emby Proxy & Standalone).
 * Skips direct LAN requests in `auto` mode and uses ultra-fast `gzip level 1` on WAN.
 */
export function compressBufferForHttp(
  req: IncomingMessage | undefined,
  body: Buffer,
  contentType: string | number | string[] | undefined
): { body: Buffer; encoding: CompressionEncoding | null } {
  if (!req || body.length < COMPRESS_MIN_BYTES) {
    return { body, encoding: null };
  }
  if (!isCompressibleContentType(contentType)) {
    return { body, encoding: null };
  }
  const encoding = selectCompressionEncoding(req);
  if (!encoding) {
    return { body, encoding: null };
  }
  try {
    const compressed = compressBufferSync(body, encoding);
    if (compressed.length < body.length) {
      return { body: compressed, encoding };
    }
  } catch (err) {
    // Fall back to uncompressed body on any zlib failure, but log unexpected compression errors.
    console.warn(`[CloudSub:httpCompression] Buffer compression (${encoding}) failed, falling back to uncompressed body:`, err);
  }
  return { body, encoding: null };
}

/**
 * Applies Vary / Content-Encoding / Content-Length headers to an OutgoingHttpHeaders map
 * for raw Node `http.ServerResponse.writeHead()` calls.
 */
export function applyCompressedResponseHeaders(
  headers: OutgoingHttpHeaders,
  finalBody: Buffer,
  encoding: CompressionEncoding | null
): void {
  let existingVaryKey: string | undefined;
  for (const k of Object.keys(headers)) {
    if (k.toLowerCase() === 'vary') {
      existingVaryKey = k;
      break;
    }
  }
  headers[existingVaryKey || 'vary'] = appendVaryAcceptEncoding(
    existingVaryKey ? headers[existingVaryKey] : undefined
  );

  if (encoding) {
    headers['content-encoding'] = encoding;
    for (const k of Object.keys(headers)) {
      if (k.toLowerCase() === 'etag') {
        const weak = weakenEtag(headers[k]);
        if (weak) headers[k] = weak;
      }
    }
  }
  headers['content-length'] = String(finalBody.length);
}

/**
 * Serves pre-compressed `.br` (Brotli Q11) or `.gz` (Gzip L9) static assets generated during `vite build`.
 * Runs with ZERO runtime compression CPU on both LAN and WAN.
 */
export function createPrecompressedStaticMiddleware(
  rootDir: string,
  opts?: { maxAgeSec?: number; immutable?: boolean }
) {
  const rootResolved = path.resolve(rootDir);

  return function precompressedStaticMiddleware(req: Request, res: Response, next: NextFunction): void {
    const method = String(req.method || 'GET').toUpperCase();
    if (method !== 'GET' && method !== 'HEAD') {
      next();
      return;
    }

    const encodings = selectPrecompressedEncoding(req);
    if (encodings.length === 0) {
      next();
      return;
    }

    let reqPath = req.path || '/';
    try {
      reqPath = decodeURIComponent(reqPath);
    } catch {
      next();
      return;
    }
    if (reqPath.includes('\0')) {
      next();
      return;
    }
    if (reqPath === '/' || reqPath.endsWith('/')) {
      reqPath = `${reqPath}index.html`;
    }

    const ext = path.extname(reqPath).toLowerCase();
    const mime = STATIC_MIME_BY_EXT[ext];
    if (!mime) {
      next();
      return;
    }

    const rel = reqPath.replace(/^\/+/, '');
    const origPath = path.resolve(rootResolved, rel);
    if (!origPath.startsWith(rootResolved + path.sep)) {
      next();
      return;
    }

    for (const enc of encodings) {
      const extSuffix = enc === 'br' ? '.br' : '.gz';
      const candidatePath = `${origPath}${extSuffix}`;
      let stat: fs.Stats;
      try {
        stat = fs.statSync(candidatePath);
        if (!stat.isFile()) continue;
      } catch {
        continue;
      }

      const etag = `W/"${stat.size.toString(16)}-${Math.floor(stat.mtimeMs).toString(16)}-${enc}"`;
      res.setHeader('Content-Type', mime);
      res.setHeader('Content-Encoding', enc);
      res.setHeader('Vary', appendVaryAcceptEncoding(res.getHeader('Vary')));
      res.setHeader('ETag', etag);

      if (ext === '.html') {
        res.setHeader('Cache-Control', 'no-cache');
      } else if (opts?.maxAgeSec && opts.maxAgeSec > 0) {
        res.setHeader(
          'Cache-Control',
          opts.immutable ? `public, max-age=${opts.maxAgeSec}, immutable` : `public, max-age=${opts.maxAgeSec}`
        );
      }

      if (matchesIfNoneMatch(req.headers['if-none-match'], etag)) {
        res.status(304).end();
        return;
      }

      res.setHeader('Content-Length', String(stat.size));
      if (method === 'HEAD') {
        res.status(200).end();
        return;
      }

      const stream = fs.createReadStream(candidatePath);
      stream.on('error', () => {
        if (!res.headersSent) next();
        else res.end();
      });
      res.once('close', () => {
        if (!stream.destroyed) stream.destroy();
      });
      stream.pipe(res);
      return;
    }

    next();
  };
}

function toBuffer(chunk: unknown, encoding?: BufferEncoding): Buffer {
  if (Buffer.isBuffer(chunk)) return chunk;
  if (chunk instanceof Uint8Array) return Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
  if (typeof chunk === 'string') return Buffer.from(chunk, encoding || 'utf8');
  return Buffer.from(String(chunk), 'utf8');
}

/**
 * Dynamic HTTP compression middleware for Express (WAN / reverse-proxy / domain traffic).
 * - Automatically skips direct LAN requests in `auto` mode (0 CPU penalty on gigabit LAN).
 * - Uses ultra-fast `gzip level 1` on WAN/proxy traffic.
 * - Pre-compressed static files served by `createPrecompressedStaticMiddleware` already have
 *   `Content-Encoding` set and pass straight through untouched.
 */
export function createExpressCompressionMiddleware() {
  return function httpCompressionMiddleware(req: Request, res: Response, next: NextFunction): void {
    const pathUrl = req.path || req.url || '';
    if (SKIP_PATH_PREFIXES.some((prefix) => pathUrl.startsWith(prefix))) {
      next();
      return;
    }

    const chosenEncoding = selectCompressionEncoding(req);
    if (!chosenEncoding) {
      next();
      return;
    }

    const origWriteHead = res.writeHead.bind(res);
    const origWrite = res.write.bind(res);
    const origEnd = res.end.bind(res);
    const origFlushHeaders = res.flushHeaders.bind(res);

    let decided = false;
    let compressor: zlib.BrotliCompress | zlib.Gzip | null = null;
    let socketBackpressured = false;
    let deferredWriteHeadArgs: { statusCode: number; statusMessage?: string } | null = null;

    const flushDeferredHead = () => {
      if (!deferredWriteHeadArgs || res.headersSent) return;
      const { statusCode, statusMessage } = deferredWriteHeadArgs;
      deferredWriteHeadArgs = null;
      if (statusMessage !== undefined) {
        origWriteHead(statusCode, statusMessage);
      } else {
        origWriteHead(statusCode);
      }
    };

    const canCompressCurrentResponse = (knownByteLength?: number): boolean => {
      if (res.headersSent) return false;
      const status = deferredWriteHeadArgs?.statusCode ?? res.statusCode ?? 200;
      if (status < 200 || status === 204 || status === 304) return false;
      if (res.getHeader('Content-Encoding')) return false;
      if (res.getHeader('Content-Range')) return false;
      const cacheCtrl = String(res.getHeader('Cache-Control') || '');
      if (/\bno-transform\b/i.test(cacheCtrl)) return false;
      if (!isCompressibleContentType(res.getHeader('Content-Type'))) return false;

      if (knownByteLength !== undefined && knownByteLength < COMPRESS_MIN_BYTES) {
        return false;
      }
      const clHeader = res.getHeader('Content-Length');
      if (clHeader !== undefined) {
        const cl = Number(Array.isArray(clHeader) ? clHeader[0] : clHeader);
        if (Number.isFinite(cl) && cl < COMPRESS_MIN_BYTES) return false;
      }
      return true;
    };

    const markVaryHeader = () => {
      if (!res.headersSent && isCompressibleContentType(res.getHeader('Content-Type'))) {
        res.setHeader('Vary', appendVaryAcceptEncoding(res.getHeader('Vary')));
      }
    };

    const startStreamingCompressor = () => {
      res.setHeader('Vary', appendVaryAcceptEncoding(res.getHeader('Vary')));
      res.setHeader('Content-Encoding', chosenEncoding);
      res.removeHeader('Content-Length');
      const weak = weakenEtag(res.getHeader('ETag'));
      if (weak) res.setHeader('ETag', weak);
      flushDeferredHead();

      const stream =
        chosenEncoding === 'br'
          ? zlib.createBrotliCompress({
              params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 2 },
            })
          : zlib.createGzip({ level: 1 });

      let emittingSyntheticDrain = false;

      const onResDrain = () => {
        if (emittingSyntheticDrain) return;
        socketBackpressured = false;
        if (!stream.destroyed) stream.resume();
      };

      const cleanup = () => {
        res.off('drain', onResDrain);
      };

      res.on('drain', onResDrain);

      stream.on('data', (chunk: Buffer) => {
        if (res.writableEnded || res.destroyed) return;
        const ok = origWrite(chunk);
        if (!ok) {
          socketBackpressured = true;
          stream.pause();
        }
      });

      stream.on('drain', () => {
        if (!socketBackpressured && !res.destroyed && !res.writableEnded) {
          emittingSyntheticDrain = true;
          try {
            res.emit('drain');
          } finally {
            emittingSyntheticDrain = false;
          }
        }
      });

      stream.on('end', () => {
        cleanup();
        if (!res.writableEnded) {
          origEnd();
        }
      });

      stream.on('error', () => {
        cleanup();
        if (!res.writableEnded) {
          origEnd();
        }
      });

      res.once('finish', cleanup);
      res.once('close', () => {
        cleanup();
        if (!stream.destroyed) stream.destroy();
      });

      compressor = stream;
    };

    res.writeHead = function patchedWriteHead(
      statusCode: number,
      arg2?: string | OutgoingHttpHeaders | readonly string[],
      arg3?: OutgoingHttpHeaders | readonly string[]
    ): Response {
      if (decided) {
        return origWriteHead(statusCode, arg2 as never, arg3 as never);
      }

      let statusMessage: string | undefined;
      let headers: OutgoingHttpHeaders | readonly string[] | undefined;
      if (typeof arg2 === 'string') {
        statusMessage = arg2;
        headers = arg3;
      } else {
        headers = arg2;
      }

      if (headers && !Array.isArray(headers)) {
        for (const [k, v] of Object.entries(headers as OutgoingHttpHeaders)) {
          if (v !== undefined) res.setHeader(k, v);
        }
      } else if (Array.isArray(headers)) {
        for (let i = 0; i + 1 < headers.length; i += 2) {
          res.setHeader(String(headers[i]), String(headers[i + 1]));
        }
      }

      res.statusCode = statusCode;
      if (statusMessage !== undefined) res.statusMessage = statusMessage;

      if (
        statusCode < 200 ||
        statusCode === 204 ||
        statusCode === 304 ||
        res.getHeader('Content-Encoding') ||
        !isCompressibleContentType(res.getHeader('Content-Type'))
      ) {
        decided = true;
        if (statusMessage !== undefined) {
          return origWriteHead(statusCode, statusMessage);
        }
        return origWriteHead(statusCode);
      }

      deferredWriteHeadArgs = { statusCode, statusMessage };
      return res;
    } as typeof res.writeHead;

    res.flushHeaders = function patchedFlushHeaders(): void {
      if (!decided) {
        decided = true;
        flushDeferredHead();
      }
      origFlushHeaders();
    };

    res.write = function patchedWrite(
      chunk: unknown,
      encodingOrCb?: BufferEncoding | ((error: Error | null | undefined) => void),
      cb?: (error: Error | null | undefined) => void
    ): boolean {
      const enc = typeof encodingOrCb === 'string' ? encodingOrCb : undefined;
      const callback = typeof encodingOrCb === 'function' ? encodingOrCb : cb;

      if (!decided) {
        decided = true;
        if (canCompressCurrentResponse()) {
          startStreamingCompressor();
        } else {
          markVaryHeader();
          flushDeferredHead();
        }
      }

      if (compressor) {
        const buf = toBuffer(chunk, enc);
        const ok = callback ? compressor.write(buf, callback) : compressor.write(buf);
        return ok && !socketBackpressured;
      }

      if (typeof encodingOrCb === 'function') {
        return origWrite(chunk as never, encodingOrCb);
      }
      if (enc !== undefined && cb !== undefined) {
        return origWrite(chunk as never, enc, cb);
      }
      if (enc !== undefined) {
        return origWrite(chunk as never, enc);
      }
      return origWrite(chunk as never);
    } as typeof res.write;

    res.end = function patchedEnd(
      chunkOrCb?: unknown,
      encodingOrCb?: BufferEncoding | (() => void),
      cb?: () => void
    ): Response {
      const hasChunk = chunkOrCb !== undefined && typeof chunkOrCb !== 'function';
      const enc = typeof encodingOrCb === 'string' ? encodingOrCb : undefined;
      const callback =
        typeof chunkOrCb === 'function'
          ? (chunkOrCb as () => void)
          : typeof encodingOrCb === 'function'
            ? encodingOrCb
            : cb;

      if (!decided) {
        decided = true;
        if (hasChunk) {
          const buf = toBuffer(chunkOrCb, enc);
          if (canCompressCurrentResponse(buf.length)) {
            markVaryHeader();
            try {
              const compressed = compressBufferSync(buf, chosenEncoding);
              if (compressed.length < buf.length) {
                res.setHeader('Content-Encoding', chosenEncoding);
                res.setHeader('Content-Length', String(compressed.length));
                const weak = weakenEtag(res.getHeader('ETag'));
                if (weak) res.setHeader('ETag', weak);
                flushDeferredHead();
                return callback ? origEnd(compressed, callback) : origEnd(compressed);
              }
            } catch (err) {
              // Fall back to uncompressed response, but log unexpected compression or header errors.
              console.warn(`[CloudSub:httpCompression] Response compression (${chosenEncoding}) failed, falling back to uncompressed response:`, err);
            }
          } else {
            markVaryHeader();
          }
          flushDeferredHead();
          return callback ? origEnd(buf, callback) : origEnd(buf);
        }

        markVaryHeader();
        flushDeferredHead();
        return callback ? origEnd(callback) : origEnd();
      }

      if (compressor) {
        if (callback) res.once('finish', callback);
        if (hasChunk) {
          compressor.end(toBuffer(chunkOrCb, enc));
        } else {
          compressor.end();
        }
        return res;
      }

      if (hasChunk) {
        if (enc && callback) return origEnd(chunkOrCb as never, enc, callback);
        if (enc) return origEnd(chunkOrCb as never, enc);
        if (callback) return origEnd(chunkOrCb as never, callback);
        return origEnd(chunkOrCb as never);
      }
      return callback ? origEnd(callback) : origEnd();
    } as typeof res.end;

    next();
  };
}
