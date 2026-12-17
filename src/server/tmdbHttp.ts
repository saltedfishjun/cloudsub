/**
 * Dedicated TMDB-Only HTTP & Image Client (`tmdb_proxy` + `tmdb_image_base`).
 *
 * Guarantees that any configured proxy applies EXCLUSIVELY to TMDB API and TMDB
 * poster/backdrop requests, leaving 115, Aliyun, Emby, PanSou, WeCom, and LLM
 * connections completely untouched.
 *
 * Zero external dependencies: implements standard HTTP proxy forwarding and
 * HTTPS CONNECT tunneling directly on Node's built-in `http`, `https`, and `tls`.
 */

import http from 'node:http';
import https from 'node:https';
import tls from 'node:tls';

export interface TmdbNetworkConfig {
  proxyUrl: string;
  imageBase: string;
}

export interface TmdbFetchInit {
  method?: string;
  headers?: Record<string, string>;
  timeoutMs?: number;
}

export interface TmdbFetchResponse {
  ok: boolean;
  status: number;
  headers: Headers;
  text: () => Promise<string>;
  json: () => Promise<unknown>;
  arrayBuffer: () => Promise<ArrayBuffer>;
}

const DEFAULT_TMDB_IMAGE_BASE = 'https://image.tmdb.org';
const BLOCKED_METADATA_HOSTS = new Set([
  '169.254.169.254',
  '169.254.170.2',
  'metadata.google.internal',
  'metadata.goog',
  'fd00:ec2::254',
]);

let runtimeConfig: TmdbNetworkConfig = {
  proxyUrl: (process.env.TMDB_PROXY || '').trim(),
  imageBase: (process.env.TMDB_IMAGE_BASE || DEFAULT_TMDB_IMAGE_BASE).trim().replace(/\/+$/, ''),
};

export function setTmdbNetworkConfig(next: Partial<TmdbNetworkConfig>): void {
  if (typeof next.proxyUrl === 'string') {
    runtimeConfig.proxyUrl = next.proxyUrl.trim();
  }
  if (typeof next.imageBase === 'string') {
    const cleaned = next.imageBase.trim().replace(/\/+$/, '');
    runtimeConfig.imageBase = cleaned || DEFAULT_TMDB_IMAGE_BASE;
  }
}

export function getTmdbNetworkConfig(): TmdbNetworkConfig {
  return {
    proxyUrl: runtimeConfig.proxyUrl,
    imageBase: runtimeConfig.imageBase || DEFAULT_TMDB_IMAGE_BASE,
  };
}

export function maskProxyUrlForDisplay(raw: string): string {
  const s = String(raw || '').trim();
  if (!s) return '';
  try {
    const u = new URL(s);
    if (u.username || u.password) {
      u.username = u.username ? '***' : '';
      u.password = u.password ? '***' : '';
    }
    return u.toString().replace(/\/$/, '');
  } catch {
    return '***';
  }
}

export function validateTmdbProxyUrl(raw: string): { ok: boolean; normalized: string; reason?: string } {
  const s = String(raw || '').trim();
  if (!s) return { ok: true, normalized: '' };
  if (/[\r\n\0]/.test(s)) {
    return { ok: false, normalized: '', reason: '代理地址包含非法控制字符' };
  }
  let parsed: URL;
  try {
    parsed = new URL(s);
  } catch {
    return { ok: false, normalized: '', reason: '代理地址格式无效，请使用如 http://192.168.1.2:7890' };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, normalized: '', reason: '仅支持 http:// 或 https:// 代理协议（Clash/Mihomo HTTP 端口）' };
  }
  const host = parsed.hostname.toLowerCase();
  if (!host || BLOCKED_METADATA_HOSTS.has(host)) {
    return { ok: false, normalized: '', reason: '不允许使用云元数据地址作为代理' };
  }
  if (parsed.port) {
    const p = Number(parsed.port);
    if (!Number.isInteger(p) || p < 1 || p > 65535) {
      return { ok: false, normalized: '', reason: '代理端口无效' };
    }
  }
  return { ok: true, normalized: parsed.toString().replace(/\/+$/, '') };
}

export function validateTmdbImageBase(raw: string): { ok: boolean; normalized: string; reason?: string } {
  const s = String(raw || '').trim();
  if (!s) return { ok: true, normalized: DEFAULT_TMDB_IMAGE_BASE };
  if (/[\r\n\0]/.test(s)) {
    return { ok: false, normalized: '', reason: '图片基址包含非法控制字符' };
  }
  let parsed: URL;
  try {
    parsed = new URL(s);
  } catch {
    return { ok: false, normalized: '', reason: '图片基址格式无效，请使用如 https://image.tmdb.org' };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, normalized: '', reason: '仅支持 http:// 或 https:// 协议' };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, normalized: '', reason: '图片基址不支持内嵌账号密码' };
  }
  const host = parsed.hostname.toLowerCase();
  if (!host || BLOCKED_METADATA_HOSTS.has(host)) {
    return { ok: false, normalized: '', reason: '不允许使用云元数据地址' };
  }
  return { ok: true, normalized: parsed.toString().replace(/\/+$/, '') };
}

export function buildTmdbImageUrl(sizePreset: string, relPath: string, imageBaseOverride?: string): string {
  const rel = String(relPath || '').trim();
  if (!rel || !/^\/[A-Za-z0-9_.-]+\.(?:jpg|jpeg|png|webp)$/i.test(rel)) return '';
  const base = (imageBaseOverride || runtimeConfig.imageBase || DEFAULT_TMDB_IMAGE_BASE)
    .trim()
    .replace(/\/+$/, '');
  const cleanSize = String(sizePreset || 'w500').replace(/[^A-Za-z0-9_]/g, '') || 'w500';
  return `${base}/t/p/${cleanSize}${rel}`;
}

export function extractTmdbImageRelPathSafe(fullOrRel?: string): string {
  const s = String(fullOrRel || '').trim();
  if (!s) return '';
  if (/^\/[A-Za-z0-9_.-]+\.(?:jpg|jpeg|png|webp)$/i.test(s)) return s;
  const m = s.match(/\/t\/p\/[^/]+(\/[A-Za-z0-9_.-]+\.(?:jpg|jpeg|png|webp))(?:\?.*)?$/i);
  return m ? m[1] : '';
}

function buildProxyAuthHeader(proxyUrl: URL): string | undefined {
  if (!proxyUrl.username && !proxyUrl.password) return undefined;
  const user = decodeURIComponent(proxyUrl.username || '');
  const pass = decodeURIComponent(proxyUrl.password || '');
  return `Basic ${Buffer.from(`${user}:${pass}`, 'utf8').toString('base64')}`;
}

function makeResponseFromBuffer(
  status: number,
  rawHeaders: http.IncomingHttpHeaders,
  bodyBuf: Buffer
): TmdbFetchResponse {
  const headers = new Headers();
  for (const [k, v] of Object.entries(rawHeaders)) {
    if (v === undefined) continue;
    if (Array.isArray(v)) {
      for (const item of v) headers.append(k, item);
    } else {
      headers.set(k, v);
    }
  }
  return {
    ok: status >= 200 && status < 300,
    status,
    headers,
    text: async () => bodyBuf.toString('utf8'),
    json: async () => JSON.parse(bodyBuf.toString('utf8')),
    arrayBuffer: async () =>
      bodyBuf.buffer.slice(bodyBuf.byteOffset, bodyBuf.byteOffset + bodyBuf.byteLength) as ArrayBuffer,
  };
}

function requestViaHttpProxyOnce(
  target: URL,
  proxy: URL,
  init: TmdbFetchInit
): Promise<TmdbFetchResponse> {
  const timeoutMs = Math.max(1000, Math.min(300000, init.timeoutMs ?? 12000));
  const method = (init.method || 'GET').toUpperCase();
  const proxyAuth = buildProxyAuthHeader(proxy);
  const proxyIsHttps = proxy.protocol === 'https:';
  const proxyMod = proxyIsHttps ? https : http;
  const proxyPort = Number(proxy.port || (proxyIsHttps ? 443 : 80));

  const reqHeaders: Record<string, string> = {
    'Accept-Encoding': 'identity',
    ...(init.headers || {}),
  };

  // Case 1: Target is plain HTTP -> send absolute-URI request directly to proxy
  if (target.protocol === 'http:') {
    return new Promise<TmdbFetchResponse>((resolve, reject) => {
      let settled = false;
      const done = (fn: () => void) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        fn();
      };

      const headers: Record<string, string> = {
        ...reqHeaders,
        Host: target.host,
      };
      if (proxyAuth) headers['Proxy-Authorization'] = proxyAuth;

      const req = proxyMod.request(
        {
          hostname: proxy.hostname,
          port: proxyPort,
          method,
          path: target.toString(),
          headers,
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
          res.on('end', () => {
            done(() => resolve(makeResponseFromBuffer(res.statusCode || 0, res.headers, Buffer.concat(chunks))));
          });
          res.on('error', (err) => done(() => reject(err)));
        }
      );

      const timer = setTimeout(() => {
        req.destroy(new Error(`TMDB 代理请求超时 (${timeoutMs}ms)`));
      }, timeoutMs);

      req.on('error', (err) => done(() => reject(err)));
      req.end();
    });
  }

  // Case 2: Target is HTTPS -> establish HTTP CONNECT tunnel then run TLS over tunnel
  return new Promise<TmdbFetchResponse>((resolve, reject) => {
    let settled = false;
    let connectReq: http.ClientRequest | null = null;
    let tlsSocket: tls.TLSSocket | null = null;
    let innerReq: http.ClientRequest | null = null;

    const cleanup = () => {
      try {
        innerReq?.destroy();
      } catch {
        // Safe to ignore: best-effort cleanup of inner HTTPS request that may already be closed or destroyed on error/timeout.
      }
      try {
        tlsSocket?.destroy();
      } catch {
        // Safe to ignore: best-effort cleanup of TLS tunnel socket that may already be closed or destroyed on error/timeout.
      }
      try {
        connectReq?.destroy();
      } catch {
        // Safe to ignore: best-effort cleanup of proxy CONNECT request that may already be closed or destroyed on error/timeout.
      }
    };

    const done = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn();
    };

    const timer = setTimeout(() => {
      cleanup();
      done(() => reject(new Error(`TMDB 代理连接超时 (${timeoutMs}ms)`)));
    }, timeoutMs);

    const targetPort = Number(target.port || 443);
    const authority = `${target.hostname}:${targetPort}`;
    const connectHeaders: Record<string, string> = {
      Host: authority,
    };
    if (proxyAuth) connectHeaders['Proxy-Authorization'] = proxyAuth;

    connectReq = proxyMod.request({
      hostname: proxy.hostname,
      port: proxyPort,
      method: 'CONNECT',
      path: authority,
      headers: connectHeaders,
    });

    connectReq.on('connect', (connectRes, socket) => {
      if ((connectRes.statusCode || 0) !== 200) {
        socket.destroy();
        done(() => reject(new Error(`TMDB 代理 CONNECT 握手失败 (HTTP ${connectRes.statusCode})`)));
        return;
      }

      tlsSocket = tls.connect({
        socket,
        servername: target.hostname,
      });

      tlsSocket.on('error', (err) => {
        cleanup();
        done(() => reject(err));
      });

      innerReq = https.request(
        {
          hostname: target.hostname,
          port: targetPort,
          method,
          path: `${target.pathname}${target.search}`,
          headers: {
            ...reqHeaders,
            Host: target.host,
            Connection: 'close',
          },
          createConnection: () => tlsSocket!,
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
          res.on('end', () => {
            done(() => resolve(makeResponseFromBuffer(res.statusCode || 0, res.headers, Buffer.concat(chunks))));
          });
          res.on('error', (err) => {
            cleanup();
            done(() => reject(err));
          });
        }
      );

      innerReq.on('error', (err) => {
        cleanup();
        done(() => reject(err));
      });
      innerReq.end();
    });

    connectReq.on('error', (err) => {
      cleanup();
      done(() => reject(err));
    });
    connectReq.end();
  });
}

/**
 * Fetches a TMDB API or TMDB image URL, transparently routing through `tmdb_proxy`
 * if configured (and NEVER affecting non-TMDB traffic in CloudSub).
 */
export async function tmdbFetch(
  url: string,
  init: TmdbFetchInit = {},
  proxyOverride?: string
): Promise<TmdbFetchResponse> {
  const timeoutMs = Math.max(1000, Math.min(300000, init.timeoutMs ?? 12000));
  const effectiveProxy = (proxyOverride !== undefined ? proxyOverride : runtimeConfig.proxyUrl).trim();

  if (!effectiveProxy) {
    const res = await fetch(url, {
      method: init.method || 'GET',
      headers: init.headers,
      signal: AbortSignal.timeout(timeoutMs),
    });
    return {
      ok: res.ok,
      status: res.status,
      headers: res.headers,
      text: () => res.text(),
      json: () => res.json(),
      arrayBuffer: () => res.arrayBuffer(),
    };
  }

  const chk = validateTmdbProxyUrl(effectiveProxy);
  if (!chk.ok || !chk.normalized) {
    throw new Error(chk.reason || 'TMDB 专用代理地址无效');
  }

  const proxyUrl = new URL(chk.normalized);
  let currentUrl = new URL(url);
  for (let hop = 0; hop < 3; hop += 1) {
    const resp = await requestViaHttpProxyOnce(currentUrl, proxyUrl, {
      ...init,
      timeoutMs,
    });
    const loc = resp.headers.get('location');
    if (loc && resp.status >= 300 && resp.status < 400) {
      currentUrl = new URL(loc, currentUrl);
      continue;
    }
    return resp;
  }

  return requestViaHttpProxyOnce(currentUrl, proxyUrl, { ...init, timeoutMs });
}
