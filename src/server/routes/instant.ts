import type { Express } from 'express';
import {
  getVirtualLibraryCatalogStatus,
  normalizeVirtualViewKeys,
  refreshVirtualLibraryCatalog,
  VIRTUAL_VIEWS,
} from '../embyVirtual.ts';
import { clearExternalRankingsCache } from '../externalRankings.ts';
import type { BaseRouteDeps } from './types.ts';

export function registerInstantRoutes(app: Express, deps: BaseRouteDeps): void {
  const { store, embyProxyManager } = deps;

  app.get('/api/instant/tasks', (_req, res) => {
    res.json({
      ok: true,
      items: store.instantTasks,
      virtual_catalog: getVirtualLibraryCatalogStatus(),
    });
  });

  app.get('/api/instant/virtual-libs/status', (_req, res) => {
    res.json({ ok: true, catalog: getVirtualLibraryCatalogStatus() });
  });

  app.post('/api/instant/virtual-libs/refresh', async (_req, res) => {
    const enabledViews = normalizeVirtualViewKeys(store.cfg.instant_virtual_libs);
    clearExternalRankingsCache();
    const catalog = await refreshVirtualLibraryCatalog({
      base: store.cfg.tmdb_base,
      apiKey: store.secrets.tmdb_api_key,
      sourceMode: store.cfg.instant_virtual_source || 'douban',
      fallbackItems: store.rankings,
      enabledViews,
      maxPerView: store.cfg.instant_virtual_lib_size || 200,
      refreshHours: store.cfg.instant_virtual_refresh_hours || 6,
    });
    const status = getVirtualLibraryCatalogStatus();
    const summaryParts = VIRTUAL_VIEWS.filter((v) => enabledViews.includes(v.key)).map(
      (v) => `${v.name.replace(/^[^\u4e00-\u9fa5A-Za-z0-9]+/, '').trim()} ${status.counts[v.key] || 0}`
    );
    const summary = summaryParts.join(' · ');
    store.addLog(
      'INFO',
      '虚拟片库',
      `已刷新 Emby 虚拟片库缓存（${summary}，来源：${catalog.source}）`
    );
    res.json({
      ok: true,
      catalog: status,
      msg: `已刷新虚拟片库缓存（${summary}）`,
    });
  });

  app.post('/api/instant/trigger', (req, res) => {
    const query = String(req.body?.query || '').trim();
    const autoSubscribe =
      typeof req.body?.auto_subscribe === 'boolean' ? req.body.auto_subscribe : undefined;
    const result = store.triggerInstantIngestReal({
      query,
      source: 'ui',
      autoSubscribe,
    });
    res.status(result.ok ? (result.deduplicated ? 200 : 202) : 400).json(result);
  });

  app.post('/api/instant/tasks/:id/promote', async (req, res) => {
    const taskId = Number(req.params.id);
    if (!Number.isInteger(taskId) || taskId <= 0) {
      res.status(400).json({ ok: false, msg: '无效的任务 ID' });
      return;
    }
    const result = await store.promoteVirtualTaskToFormalReal({
      taskId,
      reason: 'manual',
    });
    res.status(result.ok ? 200 : 400).json(result);
  });

  app.post('/api/instant/tasks/:id/clean-temp', async (req, res) => {
    const taskId = Number(req.params.id);
    if (!Number.isInteger(taskId) || taskId <= 0) {
      res.status(400).json({ ok: false, msg: '无效的任务 ID' });
      return;
    }
    const result = await store.cleanupExpiredInstantTempReal(taskId);
    res.json(result);
  });

  app.post('/api/instant/tasks/:id/reject', async (req, res) => {
    const taskId = Number(req.params.id);
    if (!Number.isInteger(taskId) || taskId <= 0) {
      res.status(400).json({ ok: false, msg: '无效的任务 ID' });
      return;
    }
    const deleteCloud = req.body?.delete_cloud !== false;
    const removeSub = req.body?.remove_sub !== false;
    const result = await store.rejectInstantTaskReal({ taskId, deleteCloud, removeSub });
    res.status(result.ok ? 200 : 404).json(result);
  });

  app.delete('/api/instant/tasks/:id', (req, res) => {
    const taskId = Number(req.params.id);
    if (!Number.isInteger(taskId) || taskId <= 0) {
      res.status(400).json({ ok: false, msg: '无效的任务 ID' });
      return;
    }
    const result = store.deleteInstantTaskRecord(taskId);
    res.status(result.ok ? 200 : 400).json(result);
  });

  app.post('/api/instant/tasks/clear', (req, res) => {
    const rawScope = String(req.body?.scope || 'finished');
    const scope: 'finished' | 'failed' | 'all' =
      rawScope === 'all' ? 'all' : rawScope === 'failed' ? 'failed' : 'finished';
    const result = store.clearInstantTaskRecords(scope);
    res.json(result);
  });

  app.post('/api/instant/cleanup-expired', async (_req, res) => {
    const result = await store.cleanupExpiredInstantTempReal();
    res.json(result);
  });

  app.post('/api/strm/sync', async (req, res) => {
    const rawMode = String(req.body?.mode || 'cloud').trim();
    const mode = rawMode === 'db' ? 'db' : rawMode === 'auto' ? 'auto' : 'cloud';
    const result = await store.syncStrmLibraryReal({ mode });
    embyProxyManager.clearMediaCache();
    res.status(result.ok ? 200 : 400).json(result);
  });
}
