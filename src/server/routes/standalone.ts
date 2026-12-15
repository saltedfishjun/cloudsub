import type { Express } from 'express';
import { getPosterCacheStats } from '../posterCache.ts';
import type { BaseRouteDeps } from './types.ts';

export function registerStandaloneRoutes(app: Express, deps: BaseRouteDeps): void {
  const { store, embyProxyManager } = deps;

  app.get('/api/emby-proxy/status', (_req, res) => {
    res.json({
      ok: true,
      status: embyProxyManager.getStatus(),
      standalone: store.getStandaloneStatusSummary(),
      poster_cache: getPosterCacheStats(),
    });
  });

  app.get('/api/emby/standalone/status', (_req, res) => {
    res.json({
      ok: true,
      mode: store.cfg.emby_server_mode,
      proxy_status: embyProxyManager.getStatus(),
      standalone: store.getStandaloneStatusSummary(),
    });
  });

  app.post('/api/emby/standalone/scan-115', async (req, res) => {
    const body = (req.body || {}) as { auto_enrich?: boolean };
    const r = await store.scanStandaloneCloudLibrary(
      typeof body.auto_enrich === 'boolean' ? { autoStartEnrich: body.auto_enrich } : undefined
    );
    res.json({
      ...r,
      standalone: store.getStandaloneStatusSummary(),
    });
  });

  app.post('/api/emby/standalone/enrich', async (req, res) => {
    const body = (req.body || {}) as {
      action?: 'start' | 'pause' | 'resume';
      force_all?: boolean;
    };
    const action = body.action || 'start';
    let job;
    if (action === 'pause') {
      job = store.pauseCloudEnrichBackground();
    } else if (action === 'resume') {
      job = store.resumeCloudEnrichBackground();
    } else {
      job = store.startCloudEnrichBackground({ forceAll: Boolean(body.force_all) });
    }
    res.json({
      ok: true,
      enrichJob: job,
      msg: job.lastSummary || '后台补刮任务状态已更新',
      standalone: store.getStandaloneStatusSummary(),
    });
  });

  app.get('/api/strm/nfo/status', (_req, res) => {
    res.json({
      ok: true,
      ...store.getStrmNfoSummary(),
    });
  });

  app.post('/api/strm/nfo/scrape-all', (req, res) => {
    const body = (req.body || {}) as {
      action?: 'start' | 'pause' | 'resume';
      scope?: 'episode_group_only' | 'all';
      force?: boolean;
    };
    const action = body.action || 'start';
    let job;
    if (action === 'pause') {
      job = store.pauseStrmNfoScrapeBackground();
    } else if (action === 'resume') {
      job = store.resumeStrmNfoScrapeBackground();
    } else {
      const scope =
        body.scope === 'all' || body.scope === 'episode_group_only'
          ? body.scope
          : store.cfg.strm_nfo_mode === 'all'
            ? 'all'
            : 'episode_group_only';
      job = store.startStrmNfoScrapeBackground({
        scope,
        force: typeof body.force === 'boolean' ? body.force : undefined,
      });
    }
    res.json({
      ok: true,
      job,
      msg: job.lastSummary || '本地 STRM 刮削任务已更新',
      summary: store.getStrmNfoSummary(),
    });
  });

  app.post('/api/strm/nfo/scrape-show', async (req, res) => {
    const body = (req.body || {}) as {
      sub_id?: number;
      tmdb_id?: number;
      media_type?: 'movie' | 'tv';
      title?: string;
      year?: string;
      rel_dir?: string;
      episode_group_id?: string;
      force?: boolean;
      refresh_emby?: boolean;
    };
    const r = await store.scrapeSingleStrmShowReal({
      subId: body.sub_id ? Number(body.sub_id) : undefined,
      tmdbId: body.tmdb_id ? Number(body.tmdb_id) : undefined,
      mediaType: body.media_type === 'movie' || body.media_type === 'tv' ? body.media_type : undefined,
      title: typeof body.title === 'string' ? body.title : undefined,
      year: typeof body.year === 'string' ? body.year : undefined,
      relDir: typeof body.rel_dir === 'string' ? body.rel_dir : undefined,
      episodeGroupId: typeof body.episode_group_id === 'string' ? body.episode_group_id : undefined,
      force: body.force !== false,
      refreshEmby: body.refresh_emby !== false,
    });
    res.json(r);
  });

  app.get('/api/emby/standalone/sessions', (_req, res) => {
    res.json({
      ok: true,
      sessions: store.listStandaloneSessionsSafe(),
    });
  });

  app.post('/api/emby/standalone/sessions/revoke', (req, res) => {
    const sessionId = String((req.body as { session_id?: string })?.session_id || '').trim();
    const r = store.revokeStandaloneSession(sessionId);
    res.status(r.ok ? 200 : 404).json({
      ...r,
      sessions: store.listStandaloneSessionsSafe(),
    });
  });
}
