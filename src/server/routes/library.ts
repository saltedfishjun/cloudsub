import type { Express } from 'express';
import { triggerEmbyRefreshReal } from '../drivers.ts';
import { sendJsonWithEtag } from '../httpCompression.ts';
import type { BaseRouteDeps } from './types.ts';

export function registerLibraryRoutes(app: Express, deps: BaseRouteDeps): void {
  const { store } = deps;

  app.get('/api/emby/library', (req, res) => {
    const category = String(req.query.category || 'all');
    const quality = String(req.query.quality || 'all');
    const kw = String(req.query.q || '').trim().toLowerCase();

    const visibleLibrary = store.getVisibleLibraryItems();
    let items = visibleLibrary.slice();
    if (category !== 'all') {
      items = items.filter((item) => item.category === category);
    }
    if (quality === '4k') {
      items = items.filter((item) => /4K|2160/i.test(item.quality));
    } else if (quality === 'dv') {
      items = items.filter((item) => /Dolby|DV|HDR/i.test(item.quality));
    } else if (quality === '1080p') {
      items = items.filter((item) => /1080/i.test(item.quality));
    }
    if (kw) {
      items = items.filter((item) => {
        const hay = `${item.title} ${item.year} ${item.tmdb_id} ${item.category} ${item.sub_category} ${item.library_path}`.toLowerCase();
        return hay.includes(kw);
      });
    }

    const counts: Record<string, number> = {
      all: visibleLibrary.length,
      电影: 0,
      剧集: 0,
      动漫: 0,
      纪录片: 0,
    };
    for (const item of visibleLibrary) {
      counts[item.category] = (counts[item.category] || 0) + 1;
    }

    const standaloneSummary =
      store.cfg.emby_server_mode === 'pure_standalone' ? store.getStandaloneStatusSummary() : null;

    res.json({
      items,
      counts,
      total_files: visibleLibrary.reduce((acc, item) => acc + item.file_count, 0),
      emby_url: store.cfg.emby_url,
      emby_server_mode: store.cfg.emby_server_mode,
      enrich_job: standaloneSummary?.enrichJob || null,
      scan_report: standaloneSummary?.scanReport || null,
      dynamic_views: standaloneSummary?.dynamicViews || [],
    });
  });

  app.get('/api/emby/library/files', (req, res) => {
    const id = String(req.query.id || '').trim();
    if (!id) {
      res.status(400).json({ ok: false, msg: '缺少影片 id 参数' });
      return;
    }
    const detail = store.inspectLibraryItemFiles(id);
    if (!detail) {
      res.status(404).json({ ok: false, msg: '未找到对应的媒体库条目' });
      return;
    }
    res.json(detail);
  });

  app.post('/api/emby/library/delete', async (req, res) => {
    const body = (req.body || {}) as {
      itemIds?: unknown;
      fids?: unknown;
      strmRelPaths?: unknown;
      deleteCloud?: unknown;
      deleteStrm?: unknown;
      removeRecord?: unknown;
      triggerEmbyRefresh?: unknown;
    };
    const itemIds = Array.isArray(body.itemIds)
      ? body.itemIds.map((x) => String(x || '').trim()).filter(Boolean).slice(0, 200)
      : [];
    const fids = Array.isArray(body.fids)
      ? body.fids.map((x) => String(x || '').trim()).filter(Boolean).slice(0, 500)
      : undefined;
    const strmRelPaths = Array.isArray(body.strmRelPaths)
      ? body.strmRelPaths.map((x) => String(x || '').trim()).filter(Boolean).slice(0, 500)
      : undefined;

    const result = await store.deleteLibraryResourcesReal({
      itemIds,
      fids,
      strmRelPaths,
      deleteCloud: Boolean(body.deleteCloud),
      deleteStrm: Boolean(body.deleteStrm),
      removeRecord: Boolean(body.removeRecord),
      triggerEmbyRefresh: body.triggerEmbyRefresh !== false,
    });
    res.status(result.ok ? 200 : 400).json(result);
  });

  app.post('/api/emby/library/regenerate-strm', async (req, res) => {
    const body = (req.body || {}) as {
      itemIds?: unknown;
      triggerEmbyRefresh?: unknown;
    };
    const itemIds = Array.isArray(body.itemIds)
      ? body.itemIds.map((x) => String(x || '').trim()).filter(Boolean).slice(0, 100)
      : [];
    const result = await store.regenerateLibraryItemStrmReal(
      itemIds,
      body.triggerEmbyRefresh !== false
    );
    res.status(result.ok ? 200 : 400).json(result);
  });

  app.get('/api/ingested', (req, res) => {
    sendJsonWithEtag(req, res, {
      items: store.ingested,
      library_titles: store.library.length,
      library_count: store.getLibraryFileTotal(),
    });
  });

  app.post('/api/ingested/delete', (req, res) => {
    const body = (req.body || {}) as { ids?: unknown; clearAll?: unknown };
    if (body.clearAll === true) {
      const out = store.deleteIngestedRecords();
      res.json({ ok: true, ...out, msg: `已清空 ${out.removed} 条入库记录` });
      return;
    }
    const ids = Array.isArray(body.ids)
      ? body.ids.map((x) => Number(x)).filter((n) => Number.isFinite(n))
      : [];
    if (ids.length === 0) {
      res.status(400).json({ ok: false, msg: '请选择需要删除的入库记录' });
      return;
    }
    const out = store.deleteIngestedRecords(ids);
    res.json({ ok: true, ...out, msg: `已删除 ${out.removed} 条入库记录` });
  });

  app.post('/api/lib/sync', async (_req, res) => {
    const result = await store.syncEmbyLibraryReal();
    res.json({ ok: true, titles: result.items, count: result.files, live: result.live, msg: result.msg });
  });

  app.post('/api/emby/refresh', async (_req, res) => {
    let refreshMsg = '';
    if (store.cfg.emby_url.trim() && store.secrets.emby_api_key.trim()) {
      const ref = await triggerEmbyRefreshReal({
        embyUrl: store.cfg.emby_url,
        apiKey: store.secrets.emby_api_key,
      });
      refreshMsg = ref.msg;
      store.addLog(ref.ok ? 'INFO' : 'WARN', 'Emby主动刷新', ref.msg);
    } else {
      refreshMsg = '未配置 Emby 地址或 API Key，仅执行本地索引对账';
      store.addLog('INFO', 'Emby主动刷新', refreshMsg);
    }
    const result = await store.syncEmbyLibraryReal();
    res.json({
      ok: true,
      msg: `${refreshMsg}；${result.msg}`,
      titles: result.items,
      count: result.files,
      live: result.live,
    });
  });
}
