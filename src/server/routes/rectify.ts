import type { Express } from 'express';
import type { MediaRegion } from '../../types/cloudsub.ts';
import type { BaseRouteDeps } from './types.ts';

export function registerRectifyRoutes(app: Express, deps: BaseRouteDeps): void {
  const { store } = deps;

  const parseRectifyRoots = (rawRoots: unknown) =>
    (Array.isArray(rawRoots) ? rawRoots : [])
      .filter((r: unknown) => r && typeof r === 'object')
      .map((r: { cid?: unknown; path?: unknown }) => ({
        cid: String(r.cid || '').trim(),
        path: String(r.path || '/').trim() || '/',
      }))
      .filter((r: { cid: string }) => Boolean(r.cid))
      .slice(0, 20);

  app.get('/api/library/rectify/status', (_req, res) => {
    res.json({ ok: true, task: store.getLibraryRectifyTaskState() });
  });

  app.post('/api/library/rectify/scan/start', (req, res) => {
    const scope = req.body?.scope === 'local_strm' ? 'local_strm' : 'cloud_115';
    const targetRoots = scope === 'local_strm' ? [] : parseRectifyRoots(req.body?.targetRoots);
    const started = store.startLibraryRectifyScan(
      targetRoots.length > 0 ? targetRoots : undefined,
      scope
    );
    res.json(started);
  });

  app.post('/api/library/rectify/scan-show', async (req, res) => {
    const tmdbId = Number(req.body?.tmdbId ?? req.body?.tmdb_id ?? 0);
    const rawType = req.body?.mediaType ?? req.body?.media_type;
    const mediaType: 'movie' | 'tv' = rawType === 'movie' ? 'movie' : 'tv';
    const title = String(req.body?.title || '').trim();
    const year = String(req.body?.year || '').trim();
    const scope =
      req.body?.scope === 'local_strm' || req.body?.scope === 'cloud_115'
        ? req.body.scope
        : undefined;
    if (!title && (!tmdbId || tmdbId <= 0)) {
      res.status(400).json({ ok: false, started: false, msg: '请提供有效的作品名称或 TMDB 编号' });
      return;
    }
    const result = await store.startShowRectifyScan({
      tmdbId,
      mediaType,
      title,
      year,
      scope,
    });
    res.status(result.ok ? 200 : 400).json(result);
  });

  app.post('/api/library/rectify/apply/start', (req, res) => {
    const scanId = String(req.body?.scanId || '').trim();
    const itemIds = Array.isArray(req.body?.itemIds)
      ? req.body.itemIds.map((x: unknown) => String(x || '').trim()).filter(Boolean)
      : [];
    const started = store.startLibraryRectifyApply(scanId, itemIds);
    res.status(started.ok ? 200 : 400).json(started);
  });

  app.post('/api/library/rectify/cancel', (_req, res) => {
    res.json(store.cancelLibraryRectifyTask());
  });

  app.post('/api/library/rectify/scan', async (req, res) => {
    const scope = req.body?.scope === 'local_strm' ? 'local_strm' : 'cloud_115';
    if (scope === 'local_strm') {
      const result = await store.scanLibraryRectifyLocalStrm();
      res.status(result.ok ? 200 : 400).json(result);
      return;
    }
    const targetRoots = parseRectifyRoots(req.body?.targetRoots);
    const result = await store.scanLibraryRectify115(targetRoots.length > 0 ? targetRoots : undefined);
    res.status(result.ok ? 200 : 400).json(result);
  });

  app.post('/api/library/rectify/apply', async (req, res) => {
    const scanId = String(req.body?.scanId || '').trim();
    const itemIds = Array.isArray(req.body?.itemIds)
      ? req.body.itemIds.map((x: unknown) => String(x || '').trim()).filter(Boolean)
      : [];
    const result = await store.applyLibraryRectify115(scanId, itemIds);
    res.status(result.ok ? 200 : 400).json(result);
  });

  app.get('/api/library/rectify/search-media', async (req, res) => {
    const q = String(req.query.q || '').trim().slice(0, 80);
    const kindRaw = String(req.query.kind || 'multi');
    const kind = kindRaw === 'tv' || kindRaw === 'movie' ? kindRaw : 'multi';
    const result = await store.searchRectifyMediaCandidates(q, kind);
    res.json(result);
  });

  app.post('/api/library/rectify/override', async (req, res) => {
    const body = req.body || {};
    const seasonRaw = body.seasonNumber;
    const seasonNumber =
      seasonRaw !== undefined && seasonRaw !== null && String(seasonRaw).trim() !== ''
        ? Number(seasonRaw)
        : undefined;
    const result = await store.overrideLibraryRectifyItem({
      scanId: String(body.scanId || '').trim(),
      itemId: String(body.itemId || '').trim(),
      tmdbId: Number(body.tmdbId || 0),
      mediaType: body.mediaType === 'movie' ? 'movie' : 'tv',
      title: typeof body.title === 'string' ? body.title.trim().slice(0, 120) : undefined,
      originalTitle: typeof body.originalTitle === 'string' ? body.originalTitle.trim().slice(0, 160) : undefined,
      year: typeof body.year === 'string' ? body.year.trim().slice(0, 10) : undefined,
      genres: Array.isArray(body.genres) ? body.genres.map((g: unknown) => String(g || '').trim()).filter(Boolean).slice(0, 8) : undefined,
      region: typeof body.region === 'string' ? (body.region as MediaRegion) : undefined,
      poster: typeof body.poster === 'string' ? body.poster.trim().slice(0, 400) : undefined,
      overview: typeof body.overview === 'string' ? body.overview.trim().slice(0, 800) : undefined,
      seasonNumber: typeof seasonNumber === 'number' && Number.isFinite(seasonNumber) ? seasonNumber : undefined,
    });
    res.status(result.ok ? 200 : 400).json(result);
  });

  app.post('/api/library/rectify/manual-add', async (req, res) => {
    const body = req.body || {};
    const scope = body.scope === 'local_strm' ? 'local_strm' : 'cloud_115';
    const result = await store.addManualLibraryRectifyItem({
      scope,
      scanId: typeof body.scanId === 'string' ? body.scanId.trim() : undefined,
      folderCid: typeof body.folderCid === 'string' ? body.folderCid.trim() : undefined,
      parentCid: typeof body.parentCid === 'string' ? body.parentCid.trim() : undefined,
      folderPath: String(body.folderPath || '').trim().slice(0, 300),
      tmdbId: Number(body.tmdbId || 0),
      mediaType: body.mediaType === 'movie' ? 'movie' : 'tv',
      title: typeof body.title === 'string' ? body.title.trim().slice(0, 120) : undefined,
      originalTitle: typeof body.originalTitle === 'string' ? body.originalTitle.trim().slice(0, 160) : undefined,
      year: typeof body.year === 'string' ? body.year.trim().slice(0, 10) : undefined,
      genres: Array.isArray(body.genres) ? body.genres.map((g: unknown) => String(g || '').trim()).filter(Boolean).slice(0, 8) : undefined,
      region: typeof body.region === 'string' ? (body.region as MediaRegion) : undefined,
      poster: typeof body.poster === 'string' ? body.poster.trim().slice(0, 400) : undefined,
      overview: typeof body.overview === 'string' ? body.overview.trim().slice(0, 800) : undefined,
    });
    res.status(result.ok ? 200 : 400).json(result);
  });

  // Round 5 Phase 2: Stock independent movie/theatrical sub -> main TV Season 00 merge (dry defaults to true)
  app.post('/api/library/specials-merge', async (req, res) => {
    const body = (req.body || {}) as {
      dry?: unknown;
      maxShows?: unknown;
      maxFiles?: unknown;
      sourceSubIds?: unknown;
      triggerEmbyRefresh?: unknown;
    };
    const dry = body.dry !== false;
    const maxShows =
      body.maxShows !== undefined && Number.isFinite(Number(body.maxShows))
        ? Math.max(1, Math.min(200, Math.floor(Number(body.maxShows))))
        : undefined;
    const maxFiles =
      body.maxFiles !== undefined && Number.isFinite(Number(body.maxFiles))
        ? Math.max(1, Math.min(500, Math.floor(Number(body.maxFiles))))
        : undefined;
    const sourceSubIds = Array.isArray(body.sourceSubIds)
      ? body.sourceSubIds.map((x) => Number(x)).filter((n) => Number.isFinite(n) && n > 0)
      : undefined;
    const result = await store.runSpecialsMergeToTvS00Real({
      dry,
      isAuto: false,
      maxShows,
      maxFiles,
      sourceSubIds: sourceSubIds && sourceSubIds.length > 0 ? sourceSubIds : undefined,
      triggerEmbyRefresh: body.triggerEmbyRefresh !== false,
    });
    res.status(result.ok ? 200 : result.circuitBroken ? 409 : 400).json(result);
  });
}
