import type { Express, Request } from 'express';
import { fetchTmdbRankings, isValidCloudShareUrl } from '../drivers.ts';
import { isSafeExternalUrlAsync } from '../store.ts';
import type { BaseRouteDeps } from './types.ts';

export function registerExtRoutes(app: Express, deps: BaseRouteDeps): void {
  const { store } = deps;

  // =========================================================================
  // External API v1 (/api/ext/*) — constant-time token auth, ro_/rw scopes
  // =========================================================================
  const extCorsAllowlist = new Set(
    String(process.env.CLOUDSUB_EXT_CORS_ORIGINS || '')
      .split(',')
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean)
  );
  const isAllowedExtOrigin = (req: Request, origin: string): boolean => {
    try {
      const parsed = new URL(origin);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
      if (extCorsAllowlist.has(parsed.origin.toLowerCase())) return true;
      const reqHost = String(req.headers['x-forwarded-host'] || req.headers.host || '')
        .split(',')[0]
        .trim()
        .toLowerCase();
      return Boolean(reqHost && parsed.host.toLowerCase() === reqHost);
    } catch {
      return false;
    }
  };

  app.use('/api/ext', (req, res, next) => {
    const origin = typeof req.headers.origin === 'string' ? req.headers.origin.trim() : '';
    if (origin && isAllowedExtOrigin(req, origin)) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Vary', 'Origin');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-CloudSub-Token');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    }
    if (req.method === 'OPTIONS') {
      res.status(204).end();
      return;
    }
    const token = String(req.headers['x-cloudsub-token'] || req.query.token || '');
    const verdict = store.verifyExtToken(token);
    if (!verdict.ok) {
      res.status(401).json({ error: verdict.error || 'unauthorized' });
      return;
    }
    res.locals.extPerm = verdict.perm;
    next();
  });

  app.get('/api/ext/health', (_req, res) => {
    res.json({
      ok: true,
      service: 'cloudsub',
      subs: store.subs.length,
      pending: store.pending.filter((p) => p.state === 'wait').length,
      library_titles: store.library.length,
      library_files: store.getLibraryFileTotal(),
      db_ready: true,
      perm: res.locals.extPerm,
    });
  });

  app.get('/api/ext/rankings', async (req, res) => {
    const kindRaw = String(req.query.kind || 'tv');
    const kind = kindRaw === 'movie' || kindRaw === 'tv' ? kindRaw : 'all';
    if (store.secrets.tmdb_api_key.trim()) {
      const live = await fetchTmdbRankings({
        base: store.cfg.tmdb_base,
        apiKey: store.secrets.tmdb_api_key,
        kind,
        feed: 'trending',
      });
      if (live.ok && live.items.length > 0) {
        res.json({ items: live.items, count: live.items.length, source: 'tmdb' });
        return;
      }
    }
    const items = store.rankings.filter((r) => (kind === 'all' ? true : r.media_type === kind));
    res.json({ items, count: items.length, source: 'cache' });
  });

  app.get('/api/ext/search', async (req, res) => {
    const kw = String(req.query.kw || '').trim();
    if (!kw) {
      res.status(400).json({ error: 'kw required' });
      return;
    }
    if (store.cfg.pansou_url.trim()) {
      const live = await store.searchPanSouMultiKeywords({
        primaryTitle: kw,
        checkLinks: false,
        maxKeywords: 2,
      });
      if (live.ok) {
        const items = live.items.map((x) => ({
          cloud: x.cloud,
          url: x.url,
          pw: x.pw,
          note: x.note,
          datetime: x.datetime,
          state: x.valid,
        }));
        res.json({ items, source: 'pansou', searched_keywords: live.keywords });
        return;
      }
    }
    const items = store.getPanSouCandidates(kw).map((x) => ({
      cloud: x.cloud,
      url: x.url,
      pw: x.pw,
      note: x.note,
      datetime: x.datetime,
      state: x.valid,
    }));
    res.json({ items, source: 'cloudsub' });
  });

  app.get('/api/ext/subscriptions', (_req, res) => {
    res.json({ items: store.subs, count: store.subs.length });
  });

  app.get('/api/ext/pending', (_req, res) => {
    const items = store.pending.filter((p) => p.state === 'wait');
    res.json({ items, count: items.length });
  });

  app.post('/api/ext/transfer', async (req, res) => {
    if (res.locals.extPerm !== 'rw') {
      res.status(403).json({ error: 'read-only token cannot trigger transfers' });
      return;
    }
    const url = String(req.body?.url || '').trim();
    const pw = String(req.body?.pw || '').trim();
    const note = String(req.body?.note || '外部 API 转存任务').trim();
    const subId = Number(req.body?.sub_id || 0);
    const urlCheck = await isSafeExternalUrlAsync(url);
    if (!url || !urlCheck.ok || !isValidCloudShareUrl(url)) {
      res.status(400).json({ error: urlCheck.reason || '仅支持合法的 115 / 阿里云盘分享链接' });
      return;
    }
    let cloud: '115' | 'aliyun' = 'aliyun';
    try {
      const parsedHost = new URL(url).hostname.toLowerCase();
      if (/(?:^|\.)(?:115\.com|115cdn\.com|anxia\.com)$/i.test(parsedHost)) {
        cloud = '115';
      }
    } catch {
      cloud = 'aliyun';
    }
    const sub = store.subs.find((s) => s.id === subId);
    const result = await store.executeTransferReal({
      subId: sub?.id || 0,
      tmdbId: sub?.tmdb_id,
      mediaType: sub?.media_type,
      subTitle: sub?.official || sub?.title || '外部单次转存',
      year: sub?.year,
      genres: sub?.genres,
      region: sub?.region,
      cloud,
      url,
      pw,
      note,
      score: 0.92,
    });
    if (!result.ok) {
      res.status(502).json({ ok: false, error: result.msg });
      return;
    }
    res.json({
      ok: true,
      msg: result.msg,
      record_id: result.record?.id,
      archive_path: result.record?.archive_path,
    });
  });

  app.get('/api/ext/instant', (_req, res) => {
    const items = store.instantTasks.slice(0, 50);
    res.json({ ok: true, items, count: items.length });
  });

  app.post('/api/ext/instant', (req, res) => {
    if (res.locals.extPerm !== 'rw') {
      res.status(403).json({ error: 'read-only token cannot trigger instant ingest' });
      return;
    }
    const query = String(req.body?.query || '').trim();
    const autoSubscribe =
      typeof req.body?.auto_subscribe === 'boolean' ? req.body.auto_subscribe : undefined;
    const result = store.triggerInstantIngestReal({
      query,
      source: 'api',
      autoSubscribe,
    });
    if (!result.ok) {
      res.status(400).json(result);
      return;
    }
    res.status(result.deduplicated ? 200 : 202).json(result);
  });
}
