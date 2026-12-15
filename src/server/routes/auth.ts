import type { Express, Request, RequestHandler } from 'express';
import crypto from 'node:crypto';

export function registerAuthRoutes(app: Express): { webAuthMiddleware: RequestHandler } {
  // =========================================================================
  // Optional Web Panel Password Protection (CLOUDSUB_WEB_PASSWORD)
  // Uses server-verified HMAC Bearer tokens held only in client JS memory.
  // =========================================================================
  const sessionSignKey = crypto.randomBytes(32);
  const revokedSessions = new Set<string>();
  const loginFailures = new Map<string, { count: number; resetAt: number }>();

  const isWebAuthRequired = () => Boolean((process.env.CLOUDSUB_WEB_PASSWORD || '').trim());

  const verifyWebPassword = (candidate: string): boolean => {
    const expected = (process.env.CLOUDSUB_WEB_PASSWORD || '').trim();
    if (!expected) return true;
    const a = crypto.createHash('sha256').update(candidate, 'utf8').digest();
    const b = crypto.createHash('sha256').update(expected, 'utf8').digest();
    return crypto.timingSafeEqual(a, b);
  };

  const issueWebSessionToken = (): string => {
    const payload = Buffer.from(
      JSON.stringify({
        jti: crypto.randomBytes(12).toString('hex'),
        exp: Math.floor(Date.now() / 1000) + 7 * 86400,
      }),
      'utf8'
    ).toString('base64url');
    const sig = crypto.createHmac('sha256', sessionSignKey).update(payload).digest('base64url');
    return `${payload}.${sig}`;
  };

  const extractBearerToken = (req: Request): string => {
    const auth = String(req.headers.authorization || '').trim();
    if (/^Bearer\s+/i.test(auth)) {
      return auth.replace(/^Bearer\s+/i, '').trim();
    }
    return '';
  };

  const verifyWebSessionToken = (token: string): { ok: boolean; jti?: string } => {
    if (!token || !token.includes('.')) return { ok: false };
    const [payload, sig] = token.split('.');
    if (!payload || !sig) return { ok: false };
    const expected = crypto.createHmac('sha256', sessionSignKey).update(payload).digest('base64url');
    const a = Buffer.from(sig, 'utf8');
    const b = Buffer.from(expected, 'utf8');
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return { ok: false };
    try {
      const parsed = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as {
        jti?: string;
        exp?: number;
      };
      if (!parsed.jti || !parsed.exp || parsed.exp < Math.floor(Date.now() / 1000)) {
        return { ok: false };
      }
      if (revokedSessions.has(parsed.jti)) return { ok: false };
      return { ok: true, jti: parsed.jti };
    } catch {
      return { ok: false };
    }
  };

  app.get('/api/auth/status', (req, res) => {
    const authRequired = isWebAuthRequired();
    if (!authRequired) {
      res.json({ authRequired: false, authenticated: true });
      return;
    }
    const token = extractBearerToken(req);
    const verified = verifyWebSessionToken(token);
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
    const token = issueWebSessionToken();
    res.json({ ok: true, token });
  });

  app.post('/api/auth/logout', (req, res) => {
    const token = extractBearerToken(req);
    const verified = verifyWebSessionToken(token);
    if (verified.ok && verified.jti) {
      revokedSessions.add(verified.jti);
      while (revokedSessions.size > 500) {
        const oldest = revokedSessions.values().next().value;
        if (!oldest) break;
        revokedSessions.delete(oldest);
      }
    }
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
    const p = req.path || '';
    if (
      p === '/health' ||
      p.startsWith('/auth/') ||
      p.startsWith('/ext') ||
      p === '/strm/play' ||
      p === '/strm/hls' ||
      p === '/web-play/subtitle' ||
      (req.method === 'GET' && (p.startsWith('/emby/image/') || p === '/emby/poster-proxy'))
    ) {
      next();
      return;
    }
    const token = extractBearerToken(req);
    if (!verifyWebSessionToken(token).ok) {
      res.status(401).json({ ok: false, error: '需要输入管理密码登录后访问' });
      return;
    }
    next();
  };

  return { webAuthMiddleware };
}
