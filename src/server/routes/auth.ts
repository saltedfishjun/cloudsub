import type { Express, Request, RequestHandler, Response } from 'express';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { CloudSubDatabase } from '../db.ts';

export const SESSION_COOKIE_NAME = 'cloudsub_session';
export const DEFAULT_SESSION_TTL_SEC = 7 * 86400; // 7 days (default when remember is omitted)
export const REMEMBER_SESSION_TTL_SEC = 30 * 86400; // 30 days (when remember === true)
export const SHORT_SESSION_TTL_SEC = 12 * 3600; // 12 hours (when remember === false, session cookie)
export const SIGN_SECRET_KV_KEY = 'web_auth_sign_secret_v1';
export const REVOKED_SESSIONS_KV_KEY = 'web_auth_revoked_v1';
export const WEB_AUTH_KEY_FILENAME = '.web_auth_key';
const MAX_REVOKED_ENTRIES = 1000;

export interface AuthRouteDeps {
  db?: Pick<CloudSubDatabase, 'getKv' | 'setKv'> & {
    deleteKv?: (key: string) => void;
    dbPath?: string;
  };
  dataDir?: string;
  keyFilePath?: string;
}

export interface LoginSessionPolicy {
  mode: 'remember' | 'session' | 'default';
  ttlSec: number;
  cookieMaxAgeSec: number | null;
}

export function resolveLoginSessionPolicy(remember: unknown): LoginSessionPolicy {
  if (remember === true) {
    return {
      mode: 'remember',
      ttlSec: REMEMBER_SESSION_TTL_SEC,
      cookieMaxAgeSec: REMEMBER_SESSION_TTL_SEC,
    };
  }
  if (remember === false) {
    return {
      mode: 'session',
      ttlSec: SHORT_SESSION_TTL_SEC,
      cookieMaxAgeSec: null,
    };
  }
  return {
    mode: 'default',
    ttlSec: DEFAULT_SESSION_TTL_SEC,
    cookieMaxAgeSec: DEFAULT_SESSION_TTL_SEC,
  };
}

export function resolveWebAuthKeyPath(opts?: {
  keyFilePath?: string;
  dataDir?: string;
  dbPath?: string;
}): string {
  if (opts?.keyFilePath && opts.keyFilePath.trim()) {
    return path.resolve(opts.keyFilePath.trim());
  }
  if (opts?.dataDir && opts.dataDir.trim()) {
    return path.join(path.resolve(opts.dataDir.trim()), WEB_AUTH_KEY_FILENAME);
  }
  const envDataDir = String(process.env.CLOUDSUB_DATA || '').trim();
  if (envDataDir) {
    return path.join(path.resolve(envDataDir), WEB_AUTH_KEY_FILENAME);
  }
  if (opts?.dbPath && opts.dbPath.trim()) {
    return path.join(path.dirname(path.resolve(opts.dbPath.trim())), WEB_AUTH_KEY_FILENAME);
  }
  return path.resolve(process.cwd(), 'data', WEB_AUTH_KEY_FILENAME);
}

function writeSecretFileAtomic(filePath: string, hexSecret: string): boolean {
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const tmpPath = `${filePath}.tmp.${process.pid}.${crypto.randomBytes(4).toString('hex')}`;
    fs.writeFileSync(tmpPath, `${hexSecret}\n`, { encoding: 'utf8', mode: 0o600 });
    try {
      fs.chmodSync(tmpPath, 0o600);
    } catch {
      // Non-POSIX filesystems may ignore chmod
    }
    fs.renameSync(tmpPath, filePath);
    try {
      fs.chmodSync(filePath, 0o600);
    } catch {
      // Non-POSIX filesystems may ignore chmod
    }
    return true;
  } catch {
    return false;
  }
}

export function loadOrCreateWebAuthSecret(opts?: {
  db?: AuthRouteDeps['db'];
  keyFilePath?: string;
  dataDir?: string;
}): {
  secret: Buffer;
  keyPath: string;
  source: 'file' | 'migrated_kv' | 'generated' | 'ephemeral';
} {
  const keyPath = resolveWebAuthKeyPath({
    keyFilePath: opts?.keyFilePath,
    dataDir: opts?.dataDir,
    dbPath: opts?.db?.dbPath,
  });

  // 1. Primary source: standalone 0600 key file under CLOUDSUB_DATA/.web_auth_key
  try {
    if (fs.existsSync(keyPath)) {
      const raw = fs.readFileSync(keyPath, 'utf8').trim();
      if (/^[0-9a-f]{64}$/i.test(raw)) {
        try {
          fs.chmodSync(keyPath, 0o600);
        } catch {
          // Non-POSIX filesystems may ignore chmod
        }
        return { secret: Buffer.from(raw, 'hex'), keyPath, source: 'file' };
      }
    }
  } catch {
    // Fall through to legacy kv migration or fresh secret generation
  }

  // 2. Seamless upgrade migration: import legacy secret from SQLite kv so existing sessions stay valid
  let legacyHex = '';
  try {
    const saved = opts?.db?.getKv<string>(SIGN_SECRET_KV_KEY);
    if (typeof saved === 'string' && /^[0-9a-f]{64}$/i.test(saved.trim())) {
      legacyHex = saved.trim().toLowerCase();
    }
  } catch {
    // Ignore kv read failure
  }

  if (legacyHex) {
    if (writeSecretFileAtomic(keyPath, legacyHex)) {
      try {
        opts?.db?.deleteKv?.(SIGN_SECRET_KV_KEY);
      } catch {
        // Ignore cleanup failure; key file is already authoritative
      }
    }
    return { secret: Buffer.from(legacyHex, 'hex'), keyPath, source: 'migrated_kv' };
  }

  // 3. First boot: generate 32-byte random secret and write to key file (mode 0600)
  const fresh = crypto.randomBytes(32);
  const written = writeSecretFileAtomic(keyPath, fresh.toString('hex'));
  return {
    secret: fresh,
    keyPath,
    source: written ? 'generated' : 'ephemeral',
  };
}

function parseCookieValue(req: Request, name: string): string {
  const raw = String(req.headers.cookie || '');
  if (!raw) return '';
  for (const part of raw.split(';')) {
    const eq = part.indexOf('=');
    if (eq <= 0) continue;
    const k = part.slice(0, eq).trim();
    if (k === name) {
      const v = part.slice(eq + 1).trim();
      try {
        return decodeURIComponent(v);
      } catch {
        return v;
      }
    }
  }
  return '';
}

function isSecureRequest(req: Request): boolean {
  if (req.secure) return true;
  const xfProto = String(req.headers['x-forwarded-proto'] || '')
    .split(',')[0]
    .trim()
    .toLowerCase();
  return xfProto === 'https';
}

export function buildSessionCookieHeader(
  value: string,
  maxAgeSec: number | null,
  secure: boolean
): string {
  const parts = [
    `${SESSION_COOKIE_NAME}=${encodeURIComponent(value)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
  ];
  if (maxAgeSec !== null) {
    parts.push(`Max-Age=${Math.max(0, Math.floor(maxAgeSec))}`);
  }
  if (secure) {
    parts.push('Secure');
  }
  return parts.join('; ');
}

function getAllowedWebCorsOrigin(req: Request): string {
  const rawList = String(process.env.CLOUDSUB_WEB_CORS_ORIGINS || '').trim();
  if (!rawList) return '';
  const origin = typeof req.headers.origin === 'string' ? req.headers.origin.trim() : '';
  if (!origin) return '';
  try {
    const parsed = new URL(origin);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
    const allowlist = new Set(
      rawList
        .split(',')
        .map((s) => s.trim().toLowerCase())
        .filter(Boolean)
    );
    return allowlist.has(parsed.origin.toLowerCase()) ? parsed.origin : '';
  } catch {
    return '';
  }
}

export function registerAuthRoutes(
  app: Express,
  deps?: AuthRouteDeps
): { webAuthMiddleware: RequestHandler } {
  // =========================================================================
  // Optional Web Panel Password Protection (CLOUDSUB_WEB_PASSWORD)
  // Supports both HttpOnly SameSite=Lax session cookies (for browser persistence
  // across refreshes/restarts) and Authorization: Bearer tokens (for scripts/API
  // and cross-origin localStorage fallback).
  // Signing secret is stored in standalone 0600 file (data/.web_auth_key) with
  // automatic migration from legacy SQLite kv (web_auth_sign_secret_v1);
  // revoked session JTIs remain in SQLite kv (web_auth_revoked_v1) for WAL
  // durability across process/container restarts.
  // =========================================================================
  const db = deps?.db;

  const { secret: baseSecret } = loadOrCreateWebAuthSecret({
    db,
    dataDir: deps?.dataDir,
    keyFilePath: deps?.keyFilePath,
  });

  // Optional opt-in CORS allowlist (CLOUDSUB_WEB_CORS_ORIGINS) for cross-origin
  // frontends using Bearer fallback mode. Intentionally omits
  // Access-Control-Allow-Credentials so cross-site requests never send cookies
  // and naturally use the Authorization: Bearer fallback without CSRF exposure.
  if (typeof app.use === 'function') {
    app.use('/api', (req, res, next) => {
      const allowedOrigin = getAllowedWebCorsOrigin(req);
      if (allowedOrigin) {
        res.setHeader('Access-Control-Allow-Origin', allowedOrigin);
        res.setHeader('Vary', 'Origin');
        res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
        res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
        if (req.method === 'OPTIONS') {
          res.status(204).end();
          return;
        }
      }
      next();
    });
  }

  // Map of jti -> exp (epoch seconds) so expired revocations can be pruned automatically
  const revokedSessions = new Map<string, number>();
  const loadRevokedSessions = () => {
    try {
      const saved = db?.getKv<Record<string, number>>(REVOKED_SESSIONS_KV_KEY);
      if (!saved || typeof saved !== 'object') return;
      const nowSec = Math.floor(Date.now() / 1000);
      for (const [jti, exp] of Object.entries(saved)) {
        if (typeof jti === 'string' && jti && typeof exp === 'number' && exp > nowSec) {
          revokedSessions.set(jti, exp);
        }
      }
    } catch {
      // Ignore corrupt/unavailable kv on boot
    }
  };
  loadRevokedSessions();

  const persistRevokedSessions = () => {
    if (!db) return;
    try {
      db.setKv(REVOKED_SESSIONS_KV_KEY, Object.fromEntries(revokedSessions.entries()));
    } catch {
      // Non-fatal persistence error
    }
  };

  const revokeSession = (jti: string, expSec: number) => {
    const nowSec = Math.floor(Date.now() / 1000);
    for (const [k, exp] of revokedSessions.entries()) {
      if (exp <= nowSec) revokedSessions.delete(k);
    }
    revokedSessions.set(jti, Math.max(expSec, nowSec + 60));
    if (revokedSessions.size > MAX_REVOKED_ENTRIES) {
      const sorted = [...revokedSessions.entries()].sort((a, b) => a[1] - b[1]);
      const dropCount = revokedSessions.size - MAX_REVOKED_ENTRIES;
      for (let i = 0; i < dropCount; i++) {
        revokedSessions.delete(sorted[i][0]);
      }
    }
    persistRevokedSessions();
  };

  const loginFailures = new Map<string, { count: number; resetAt: number }>();

  const getExpectedPassword = () => (process.env.CLOUDSUB_WEB_PASSWORD || '').trim();
  const isWebAuthRequired = () => Boolean(getExpectedPassword());

  // Derive signing key from persisted baseSecret + current password so:
  // 1) Same password across container restarts keeps valid sessions alive
  // 2) Changing CLOUDSUB_WEB_PASSWORD automatically invalidates old sessions
  const getEffectiveSignKey = (): Buffer => {
    const expected = getExpectedPassword();
    return crypto.createHmac('sha256', baseSecret).update(`pwd:${expected}`, 'utf8').digest();
  };

  const verifyWebPassword = (candidate: string): boolean => {
    const expected = getExpectedPassword();
    if (!expected) return true;
    const a = crypto.createHash('sha256').update(candidate, 'utf8').digest();
    const b = crypto.createHash('sha256').update(expected, 'utf8').digest();
    return crypto.timingSafeEqual(a, b);
  };

  const issueWebSessionToken = (ttlSec: number): { token: string; exp: number } => {
    const exp = Math.floor(Date.now() / 1000) + ttlSec;
    const payload = Buffer.from(
      JSON.stringify({
        jti: crypto.randomBytes(12).toString('hex'),
        exp,
      }),
      'utf8'
    ).toString('base64url');
    const sig = crypto.createHmac('sha256', getEffectiveSignKey()).update(payload).digest('base64url');
    return { token: `${payload}.${sig}`, exp };
  };

  const extractBearerToken = (req: Request): string => {
    const auth = String(req.headers.authorization || '').trim();
    if (/^Bearer\s+/i.test(auth)) {
      return auth.replace(/^Bearer\s+/i, '').trim();
    }
    return '';
  };

  const extractSessionToken = (req: Request): string => {
    const bearer = extractBearerToken(req);
    if (bearer) return bearer;
    return parseCookieValue(req, SESSION_COOKIE_NAME);
  };

  const verifyWebSessionToken = (token: string): { ok: boolean; jti?: string; exp?: number } => {
    if (!token || !token.includes('.')) return { ok: false };
    const [payload, sig] = token.split('.');
    if (!payload || !sig) return { ok: false };
    const expected = crypto.createHmac('sha256', getEffectiveSignKey()).update(payload).digest('base64url');
    const a = Buffer.from(sig, 'utf8');
    const b = Buffer.from(expected, 'utf8');
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return { ok: false };
    try {
      const parsed = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as {
        jti?: string;
        exp?: number;
      };
      const nowSec = Math.floor(Date.now() / 1000);
      if (!parsed.jti || !parsed.exp || parsed.exp < nowSec) {
        return { ok: false };
      }
      if (revokedSessions.has(parsed.jti)) return { ok: false };
      return { ok: true, jti: parsed.jti, exp: parsed.exp };
    } catch {
      return { ok: false };
    }
  };

  const setSessionCookie = (req: Request, res: Response, token: string, maxAgeSec: number | null) => {
    res.append('Set-Cookie', buildSessionCookieHeader(token, maxAgeSec, isSecureRequest(req)));
  };

  const clearSessionCookie = (req: Request, res: Response) => {
    res.append('Set-Cookie', buildSessionCookieHeader('', 0, isSecureRequest(req)));
  };

  app.get('/api/auth/status', (req, res) => {
    const authRequired = isWebAuthRequired();
    if (!authRequired) {
      res.json({ authRequired: false, authenticated: true });
      return;
    }
    const token = extractSessionToken(req);
    const verified = verifyWebSessionToken(token);
    if (!verified.ok && parseCookieValue(req, SESSION_COOKIE_NAME)) {
      clearSessionCookie(req, res);
    }
    res.json({ authRequired: true, authenticated: verified.ok });
  });

  app.post('/api/auth/login', (req, res) => {
    if (!isWebAuthRequired()) {
      res.json({ ok: true, token: '' });
      return;
    }
    const ip = String(req.ip || req.socket.remoteAddress || 'unknown');
    const nowMs = Date.now();
    const rec = loginFailures.get(ip);
    if (rec && nowMs < rec.resetAt && rec.count >= 8) {
      res.status(429).json({ ok: false, error: '密码错误次数过多，请 10 分钟后再试' });
      return;
    }
    const password = String(req.body?.password || '');
    if (!verifyWebPassword(password)) {
      const nextCount = rec && nowMs < rec.resetAt ? rec.count + 1 : 1;
      loginFailures.set(ip, { count: nextCount, resetAt: nowMs + 10 * 60 * 1000 });
      if (loginFailures.size > 120) {
        for (const [k, v] of loginFailures.entries()) {
          if (v.resetAt <= nowMs) loginFailures.delete(k);
        }
      }
      res.status(401).json({ ok: false, error: '管理密码错误' });
      return;
    }
    loginFailures.delete(ip);
    const policy = resolveLoginSessionPolicy(req.body?.remember);
    const { token, exp } = issueWebSessionToken(policy.ttlSec);
    setSessionCookie(req, res, token, policy.cookieMaxAgeSec);
    res.json({
      ok: true,
      token,
      expiresAt: exp,
      ttlSec: policy.ttlSec,
      remember: policy.mode === 'remember',
    });
  });

  app.post('/api/auth/logout', (req, res) => {
    const candidates = new Set<string>();
    const bearer = extractBearerToken(req);
    const cookieTok = parseCookieValue(req, SESSION_COOKIE_NAME);
    if (bearer) candidates.add(bearer);
    if (cookieTok) candidates.add(cookieTok);

    for (const tok of candidates) {
      const verified = verifyWebSessionToken(tok);
      if (verified.ok && verified.jti && verified.exp) {
        revokeSession(verified.jti, verified.exp);
      }
    }
    clearSessionCookie(req, res);
    res.json({ ok: true });
  });

  app.get('/api/health', (_req, res) => {
    res.json({
      ok: true,
      status: 'healthy',
      uptime_sec: Math.floor(process.uptime()),
    });
  });

  const webAuthMiddleware: RequestHandler = (req, res, next) => {
    if (!isWebAuthRequired()) {
      next();
      return;
    }
    if (req.method === 'OPTIONS' && getAllowedWebCorsOrigin(req)) {
      next();
      return;
    }
    const p = req.path || '';
    if (
      p === '/health' ||
      p.startsWith('/auth/') ||
      p.startsWith('/ext') ||
      p === '/calendar.ics' ||
      p === '/strm/play' ||
      p === '/strm/hls' ||
      p === '/web-play/subtitle' ||
      (req.method === 'GET' && (p.startsWith('/emby/image/') || p === '/emby/poster-proxy'))
    ) {
      next();
      return;
    }
    const token = extractSessionToken(req);
    if (!verifyWebSessionToken(token).ok) {
      res.status(401).json({ ok: false, error: '需要输入管理密码登录后访问' });
      return;
    }
    next();
  };

  return { webAuthMiddleware };
}
