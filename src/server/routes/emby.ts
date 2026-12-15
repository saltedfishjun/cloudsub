import type { Express } from 'express';
import {
  fetchEmbyViewsWithPostersReal,
  uploadEmbyLibraryCoverReal,
  validateServiceUrl,
} from '../drivers.ts';
import {
  clearPosterCache,
  getPosterCacheStats,
  serveOptimizedPosterResponse,
} from '../posterCache.ts';
import {
  buildTmdbImageUrl,
  extractTmdbImageRelPathSafe,
  getTmdbNetworkConfig,
} from '../tmdbHttp.ts';
import type { BaseRouteDeps } from './types.ts';

export function registerEmbyRoutes(app: Express, deps: BaseRouteDeps): void {
  const { store } = deps;

  // =========================================================================
  // Emby Media Library Reader + Image Proxy + Auto Refresh + Ingest Records
  // =========================================================================
  app.get('/api/emby/image/:itemId', async (req, res) => {
    const itemId = String(req.params.itemId || '').trim();
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(itemId)) {
      res.status(400).end();
      return;
    }
    const base = store.cfg.emby_url.trim().replace(/\/+$/, '');
    const key = store.secrets.emby_api_key.trim();
    if (!base || !key) {
      res.status(404).end();
      return;
    }
    const chk = validateServiceUrl(base, { allowLan: true });
    if (!chk.ok) {
      res.status(400).end();
      return;
    }
    const imgType = req.query.type === 'Backdrop' ? 'Backdrop' : 'Primary';
    const rawMaxWidth = Number(req.query.maxWidth || 420);
    const maxWidth = Number.isFinite(rawMaxWidth) ? Math.max(120, Math.min(1280, Math.round(rawMaxWidth))) : 420;
    const isFresh = req.query.fresh === '1';
    try {
      const imgRes = await fetch(
        `${base}/emby/Items/${encodeURIComponent(itemId)}/Images/${imgType}?maxWidth=${maxWidth}&quality=90&api_key=${encodeURIComponent(key)}`,
        { signal: AbortSignal.timeout(12000) }
      );
      if (!imgRes.ok) {
        res.status(404).end();
        return;
      }
      const contentType = imgRes.headers.get('content-type') || 'image/jpeg';
      const buf = Buffer.from(await imgRes.arrayBuffer());
      res.setHeader('Content-Type', contentType);
      res.setHeader('Cache-Control', isFresh ? 'no-store' : 'public, max-age=3600');
      res.send(buf);
    } catch {
      res.status(502).end();
    }
  });

  // Strictly allowlisted poster image proxy with persistent disk cache + ETag / 304
  app.get('/api/emby/poster-proxy', async (req, res) => {
    const rawUrl = String(req.query.url || '').trim();
    if (!rawUrl) {
      res.status(400).end();
      return;
    }
    let rewrittenUrl = rawUrl;
    try {
      const parsed = new URL(rawUrl);
      if (parsed.pathname.startsWith('/t/p/')) {
        const relPath = extractTmdbImageRelPathSafe(parsed.pathname);
        const sizeMatch = parsed.pathname.match(/^\/t\/p\/([A-Za-z0-9_]+)\//);
        if (relPath) {
          rewrittenUrl = buildTmdbImageUrl(sizeMatch?.[1] || 'w342', relPath);
        }
      }
    } catch {
      res.status(400).end();
      return;
    }

    const rawPreset = String(req.query.preset || 'thumb').trim().toLowerCase();
    const preset: 'thumb' | 'poster' | 'backdrop' =
      rawPreset === 'backdrop' ? 'backdrop' : rawPreset === 'poster' ? 'poster' : 'thumb';

    await serveOptimizedPosterResponse({
      rawUrl: rewrittenUrl,
      preset,
      deliveryMode: 'proxy_cache',
      allow302: false,
      req,
      res,
    });
  });

  app.get('/api/poster-cache/stats', (_req, res) => {
    res.json({ ok: true, stats: getPosterCacheStats() });
  });

  app.post('/api/poster-cache/clear', (_req, res) => {
    const cleared = clearPosterCache();
    store.addLog(
      'INFO',
      '海报缓存',
      `已清空本地海报磁盘缓存（共释放 ${cleared.removedFiles} 张，${Math.round((cleared.freedBytes / 1024 / 1024) * 10) / 10} MB）`
    );
    store.persist();
    res.json({ ok: true, ...cleared, stats: getPosterCacheStats() });
  });

  app.get('/api/emby/covers/views', async (req, res) => {
    const rawSort = String(req.query.sort || 'random');
    const sortBy: 'random' | 'latest' | 'rating' =
      rawSort === 'latest' || rawSort === 'rating' ? rawSort : 'random';
    const savedRecipes = store.db.getKv<Record<string, unknown>>('emby_cover_recipes') || {};

    const hasEmby = Boolean(store.cfg.emby_url.trim() && store.secrets.emby_api_key.trim());
    if (hasEmby) {
      const real = await fetchEmbyViewsWithPostersReal({
        embyUrl: store.cfg.emby_url,
        apiKey: store.secrets.emby_api_key,
        sortBy,
      });
      if (real.ok && real.views.length > 0) {
        res.json({
          ok: true,
          connected: true,
          views: real.views,
          recipes: savedRecipes,
          msg: `已从 Emby 读取 ${real.views.length} 个媒体库`,
        });
        return;
      }
    }

    // Fallback preview libraries built from local CloudSub library / subscriptions / rankings so users can design & download immediately
    const configuredImgBase = getTmdbNetworkConfig().imageBase;
    const toCanvasSafePoster = (url: string) => {
      if (!url) return '';
      if (url.startsWith('/')) return url;
      if (url.startsWith('https://image.tmdb.org/t/p/') || url.startsWith(`${configuredImgBase}/t/p/`)) {
        return `/api/emby/poster-proxy?url=${encodeURIComponent(url)}`;
      }
      return '';
    };

    const categories: Array<{ id: string; name: string; collectionType: string; cat: string }> = [
      { id: 'demo_movies', name: store.cfg.category_dirs.movie || '电影', collectionType: 'movies', cat: '电影' },
      { id: 'demo_tv', name: store.cfg.category_dirs.tv || '剧集', collectionType: 'tvshows', cat: '剧集' },
      { id: 'demo_anime', name: store.cfg.category_dirs.anime || '动漫', collectionType: 'tvshows', cat: '动漫' },
      { id: 'demo_doc', name: store.cfg.category_dirs.documentary || '纪录片', collectionType: 'movies', cat: '纪录片' },
    ];

    const fallbackViews = categories.map((c) => {
      const pool: Array<{ id: string; title: string; year: string; posterUrl: string }> = [];
      const seen = new Set<string>();
      for (const item of store.library) {
        if (item.category !== c.cat) continue;
        const safeUrl = toCanvasSafePoster(item.poster);
        if (!safeUrl || seen.has(item.id)) continue;
        seen.add(item.id);
        pool.push({ id: item.id, title: item.title, year: item.year, posterUrl: safeUrl });
      }
      for (const sub of store.subs) {
        const subCat =
          sub.category_override ||
          (sub.genres.includes('Documentary')
            ? '纪录片'
            : sub.genres.includes('Animation')
              ? '动漫'
              : sub.media_type === 'movie'
                ? '电影'
                : '剧集');
        if (subCat !== c.cat) continue;
        const safeUrl = toCanvasSafePoster(sub.poster);
        const key = `sub_${sub.tmdb_id}`;
        if (!safeUrl || seen.has(key)) continue;
        seen.add(key);
        pool.push({ id: key, title: sub.official || sub.title, year: sub.year, posterUrl: safeUrl });
      }
      for (const rk of store.rankings) {
        const rkCat =
          rk.genres.includes('Documentary')
            ? '纪录片'
            : rk.genres.includes('Animation')
              ? '动漫'
              : rk.media_type === 'movie'
                ? '电影'
                : '剧集';
        if (rkCat !== c.cat) continue;
        const safeUrl = toCanvasSafePoster(rk.poster);
        const key = `rk_${rk.tmdb_id}`;
        if (!safeUrl || seen.has(key)) continue;
        seen.add(key);
        pool.push({ id: key, title: rk.title, year: rk.year, posterUrl: safeUrl });
      }
      if (pool.length < 6) {
        for (const rk of store.rankings) {
          const safeUrl = toCanvasSafePoster(rk.poster);
          const key = `rk_any_${rk.tmdb_id}`;
          if (!safeUrl || seen.has(key)) continue;
          seen.add(key);
          pool.push({ id: key, title: rk.title, year: rk.year, posterUrl: safeUrl });
          if (pool.length >= 10) break;
        }
      }

      const libCount = store.library.filter((x) => x.category === c.cat).length;
      return {
        id: c.id,
        name: c.name,
        collectionType: c.collectionType,
        itemCount: libCount || pool.length,
        currentCoverUrl: '',
        posters: pool.slice(0, 12),
        isDemo: true,
      };
    });

    res.json({
      ok: true,
      connected: false,
      views: fallbackViews,
      recipes: savedRecipes,
      msg: hasEmby
        ? '暂时未能连上 Emby（已切换为本地片库/榜单海报预览模式，配置就绪后可直接一键推送）'
        : '尚未配置 Emby 连接（当前为本地预览模式，可自由拼接设计并下载 PNG，配置 Emby 后可一键推送）',
    });
  });

  app.post('/api/emby/covers/recipes', (req, res) => {
    const body = (req.body || {}) as {
      libraryId?: string;
      recipe?: Record<string, unknown>;
      recipes?: Record<string, Record<string, unknown>>;
    };
    const existing = store.db.getKv<Record<string, unknown>>('emby_cover_recipes') || {};
    if (body.recipes && typeof body.recipes === 'object') {
      const merged = { ...existing, ...body.recipes };
      store.db.setKv('emby_cover_recipes', merged);
      res.json({ ok: true, count: Object.keys(merged).length, msg: '已保存全部媒体库封面配方' });
      return;
    }
    const libId = String(body.libraryId || '').trim();
    if (!libId || !body.recipe || typeof body.recipe !== 'object') {
      res.status(400).json({ ok: false, msg: '缺少 libraryId 或 recipe 参数' });
      return;
    }
    existing[libId] = body.recipe;
    store.db.setKv('emby_cover_recipes', existing);
    res.json({ ok: true, msg: '封面拼接方案已持久化保存到本地数据库' });
  });

  app.post('/api/emby/covers/upload', async (req, res) => {
    const body = (req.body || {}) as {
      libraryId?: string;
      libraryName?: string;
      imageBase64?: string;
      mimeType?: string;
    };
    const libId = String(body.libraryId || '').trim();
    const libName = String(body.libraryName || libId).trim();
    const imageBase64 = String(body.imageBase64 || '').trim();
    if (!libId || libId.startsWith('demo_')) {
      res.status(400).json({ ok: false, msg: '当前为预览媒体库，请先在「系统设置」配置 Emby 并刷新真实媒体库后再推送' });
      return;
    }
    if (!imageBase64) {
      res.status(400).json({ ok: false, msg: '缺少封面图像数据' });
      return;
    }
    const result = await uploadEmbyLibraryCoverReal({
      embyUrl: store.cfg.emby_url,
      apiKey: store.secrets.emby_api_key,
      libraryId: libId,
      imageBase64,
      mimeType: body.mimeType,
    });
    store.addLog(
      result.ok ? 'INFO' : 'WARN',
      'Emby封面工坊',
      result.ok ? `已为媒体库「${libName}」上传全新自定义封面` : `媒体库「${libName}」封面上传失败：${result.msg}`
    );
    store.persist();
    res.status(result.ok ? 200 : 400).json(result);
  });

  app.post('/api/emby/covers/auto-run', async (req, res) => {
    const body = (req.body || {}) as {
      targetLibraryIds?: unknown;
      sort?: unknown;
    };
    const targetLibraryIds = Array.isArray(body.targetLibraryIds)
      ? body.targetLibraryIds
          .map((x) => String(x || '').trim())
          .filter((x) => /^[A-Za-z0-9_-]{1,64}$/.test(x))
      : undefined;
    const sortOverride =
      body.sort === 'random' || body.sort === 'latest' || body.sort === 'rating'
        ? body.sort
        : undefined;
    const result = await store.runAutoCoverUpdateReal({ targetLibraryIds, sortOverride });
    res.status(result.ok || result.updated > 0 ? 200 : 400).json(result);
  });
}
