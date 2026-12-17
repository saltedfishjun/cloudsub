import type { Express } from 'express';
import {
  clearExternalRankingsCache,
  fetchUnifiedRankingsPage,
  wrapPosterForWebProxy,
} from '../externalRankings.ts';
import { sendJsonWithEtag } from '../httpCompression.ts';
import type {
  RankingCategoryKey,
  RankingItem,
  RankingSourceMode,
} from '../../types/cloudsub.ts';
import type { BaseRouteDeps, RankingHelpers } from './types.ts';

export function registerStateRoutes(app: Express, deps: BaseRouteDeps): RankingHelpers {
  const { store } = deps;

  // =========================================================================
  // Internal Panel API (/api/*)
  // =========================================================================
  app.get('/api/state', (req, res) => {
    const slim = String(req.query.slim || '') === '1' || String(req.query.slim || '').toLowerCase() === 'true';
    const transferredCount = store.found.filter((f) => f.transferred).length;
    const offlineActiveCount = store.offlineTasks.filter(
      (t) => t.status === 'submitted' || t.status === 'downloading' || t.status === 'completed'
    ).length;
    const stablePayload = {
      cfg: store.getSafeConfig(),
      subs: store.subs,
      found: slim ? [] : store.found.slice(0, 50),
      logs: slim ? [] : store.logs.filter((l) => l.level !== 'DEBUG').slice(0, 120),
      pending_count: store.pending.filter((p) => p.state === 'wait').length,
      suspect_count: store.suspects.length,
      library_count: store.getLibraryFileTotal(),
      transferred_count: transferredCount,
      offline_active_count: offlineActiveCount,
      push_fail: store.pushFail,
    };
    sendJsonWithEtag(
      req,
      res,
      {
        ...stablePayload,
        now: Math.floor(Date.now() / 1000),
      },
      stablePayload
    );
  });

  const VALID_RANK_CATEGORIES = new Set<RankingCategoryKey>([
    'all',
    'movie',
    'tv',
    'anime',
    'chinese',
    'variety',
    'top_rated',
    'documentary',
    'upcoming',
  ]);

  const cacheRankingsInStore = (items: RankingItem[]) => {
    for (const item of items) {
      const idx = store.rankings.findIndex(
        (r) => r.tmdb_id === item.tmdb_id && r.media_type === item.media_type
      );
      if (idx < 0) {
        store.rankings.push(item);
      } else if (!store.rankings[idx].poster && item.poster) {
        store.rankings[idx] = item;
      }
    }
    if (store.rankings.length > 600) {
      store.rankings.splice(0, store.rankings.length - 600);
    }
  };

  const prepareForWebRanking = (item: RankingItem): RankingItem => ({
    ...item,
    poster: wrapPosterForWebProxy(item.poster, store.cfg.poster_delivery_mode),
  });

  app.get('/api/rankings', async (req, res) => {
    const sourceRaw = String(req.query.source || 'domestic').trim().toLowerCase();
    const sourceMode: RankingSourceMode = sourceRaw === 'tmdb' ? 'tmdb' : 'domestic';

    const catRaw = String(req.query.category || req.query.kind || 'all').trim().toLowerCase() as RankingCategoryKey;
    const category: RankingCategoryKey = VALID_RANK_CATEGORIES.has(catRaw) ? catRaw : 'all';

    const sortRaw = String(req.query.sort || req.query.feed || 'trending').trim().toLowerCase();
    const sort: 'trending' | 'popular' | 'rating' | 'latest' =
      sortRaw === 'rating' || sortRaw === 'popular'
        ? sortRaw === 'popular'
          ? 'popular'
          : 'rating'
        : sortRaw === 'latest'
          ? 'latest'
          : 'trending';

    const page = Math.max(1, Math.min(50, Math.floor(Number(req.query.page || 1) || 1)));
    const pageSize = Math.max(12, Math.min(30, Math.floor(Number(req.query.page_size || 20) || 20)));
    const genre = String(req.query.genre || '').trim();
    const year = String(req.query.year || '').trim();
    const forceRefresh = req.query.refresh === '1' || req.query.refresh === 'true';

    if (forceRefresh) {
      clearExternalRankingsCache();
    }

    const result = await fetchUnifiedRankingsPage({
      sourceMode,
      category,
      page,
      pageSize,
      genre,
      year,
      sort,
      tmdbBase: store.cfg.tmdb_base,
      tmdbApiKey: store.secrets.tmdb_api_key,
      fallbackCacheItems: store.rankings,
      forceRefresh,
    });

    const webItems = result.items.map(prepareForWebRanking);
    cacheRankingsInStore(webItems);

    res.json({
      items: webItems,
      page: result.page,
      page_size: result.pageSize,
      total_pages: result.totalPages,
      has_more: result.hasMore,
      source: result.source,
      source_mode: sourceMode,
      source_label: result.sourceLabel,
      fallback_used: Boolean(result.fallbackUsed),
    });
  });

  return { cacheRankingsInStore, prepareForWebRanking };
}
