import type { NextFunction, Request, Response } from 'express';
import type { IncomingMessage, OutgoingHttpHeaders, ServerResponse } from 'node:http';
import zlib from 'node:zlib';

export type CompressionEncoding = 'br' | 'gzip';

const COMPRESS_MIN_BYTES = 1024;

const COMPRESSIBLE_CONTENT_TYPE_RE =
  /^(?:text\/(?!event-stream\b)|application\/(?:json|javascript|ecmascript|xml|xhtml\+xml|wasm|manifest\+json|ld\+json)|image\/svg\+xml\b|.*\+json\b|.*\+xml\b)/i;

const SKIP_PATH_PREFIXES = ['/api/strm/play', '/api/strm/hls', '/api/poster'];

export function isCompressibleContentType(contentType: string | number | string[] | undefined): boolean {
  if (!contentType) return false;
  const raw = Array.isArray(contentType) ? contentType[0] : String(contentType);
  const mime = raw.split(';')[0]?.trim() || '';
  if (!mime) return false;
  return COMPRESSIBLE_CONTENT_TYPE_RE.test(mime);
}

/**
 * Parses HTTP Accept-Encoding header and picks the best supported encoding (`br` preferred over `gzip`),
 * respecting q=0 exclusions.
 */
export function selectCompressionEncoding(req: IncomingMessage): CompressionEncoding | null {
  if (!req) return null;
  if (
    process.env.CLOUDSUB_DISABLE_COMPRESSION === '1' ||
    process.env.CLOUDSUB_DISABLE_COMPRESSION === 'true'
  ) {
    return null;
  }
  const method = String(req.method || 'GET').toUpperCase();
  if (method === 'HEAD') return null;
  if (req.headers.range) return null;
  if (req.headers['x-no-compression']) return null;

  const raw = String(req.headers['accept-encoding'] || '').toLowerCase();
  if (!raw) return null;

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

  const effBr = brQ >= 0 ? brQ : starQ > 0 ? starQ : 0;
  const effGzip = gzipQ >= 0 ? gzipQ : starQ > 0 ? starQ : 0;

  if (effBr <= 0 && effGzip <= 0) return null;
  if (effBr > 0 && effBr >= effGzip) return 'br';
  if (effGzip > 0) return 'gzip';
  return effBr > 0 ? 'br' : null;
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

export function compressBufferSync(
  buf: Buffer,
  encoding: CompressionEncoding
): Buffer {
  if (encoding === 'br') {
    return zlib.brotliCompressSync(buf, {
      params: {
        [zlib.constants.BROTLI_PARAM_QUALITY]: 4,
        [zlib.constants.BROTLI_PARAM_SIZE_HINT]: buf.length,
      },
    });
  }
  return zlib.gzipSync(buf, { level: 6 });
}

/**
 * Compresses an in-memory Buffer for raw Node `http.ServerResponse` handlers (e.g. Emby Proxy & Standalone).
 * Returns original buffer if client doesn't accept compression, content-type is non-compressible,
 * payload is below threshold, or compressed size isn't smaller.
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
  } catch {
    // Fall back to uncompressed body on any zlib failure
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
  // Always advertise Vary: Accept-Encoding for compressible responses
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

function toBuffer(chunk: unknown, encoding?: BufferEncoding): Buffer {
  if (Buffer.isBuffer(chunk)) return chunk;
  if (chunk instanceof Uint8Array) return Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
  if (typeof chunk === 'string') return Buffer.from(chunk, encoding || 'utf8');
  return Buffer.from(String(chunk), 'utf8');
}

/**
 * Zero-dependency Brotli + Gzip compression middleware for Express.
 * - Single-shot fast sync compression for buffered `res.json()` / `res.send()` responses (exact Content-Length).
 * - Streaming `zlib` transform for piped static files (`express.static` / `res.sendFile`).
 * - Automatically skips media streams, images, SSE, Range requests, already-encoded bodies, and payloads < 1 KB.
 */
export function createExpressCompressionMiddleware() {
  const disabled = process.env.CLOUDSUB_DISABLE_COMPRESSION === '1' || process.env.CLOUDSUB_DISABLE_COMPRESSION === 'true';

  return function httpCompressionMiddleware(req: Request, res: Response, next: NextFunction): void {
    if (disabled) {
      next();
      return;
    }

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
              params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 4 },
            })
          : zlib.createGzip({ level: 6 });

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
        // Bridge compressor drain back to res so upstream stream.pipe(res) resumes
        // instead of deadlocking when res itself never experienced socket backpressure.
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

      // Immediately pass through non-compressible / streaming / redirect headers without deferral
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
            } catch {
              // Fall back to uncompressed response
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
