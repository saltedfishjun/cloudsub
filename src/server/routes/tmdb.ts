import type { Express } from 'express';
import { fetchTmdbDetail, searchTmdb } from '../drivers.ts';
import { fetchTmdbRichDetailCached } from '../embyVirtual.ts';
import {
  isSyntheticExternalId,
  searchDomesticExternal,
  wrapPosterForWebProxy,
} from '../externalRankings.ts';
import type { TmdbRouteDeps } from './types.ts';

export function registerTmdbRoutes(app: Express, deps: TmdbRouteDeps): void {
  const { store, cacheRankingsInStore, prepareForWebRanking } = deps;

  app.get('/api/tmdb', async (req, res) => {
    const tid = Number(req.query.id || 0);
    const reqType = req.query.type === 'movie' ? 'movie' : req.query.type === 'tv' ? 'tv' : null;
    const rank = store.rankings.find((r) => r.tmdb_id === tid && (!reqType || r.media_type === reqType));
    const sub = store.subs.find((s) => s.tmdb_id === tid && (!reqType || s.media_type === reqType));
    const lib = store.library.find((l) => l.tmdb_id === tid && (!reqType || l.media_type === reqType));

    // Handle synthetic Douban/Bangumi entries gracefully without querying TMDB /{type}/{syntheticId}
    if (isSyntheticExternalId(tid)) {
      if (rank) {
        res.json({ item: prepareForWebRanking(rank), source: rank.source || 'douban' });
        return;
      }
      const rich = await fetchTmdbRichDetailCached({
        base: store.cfg.tmdb_base,
        apiKey: store.secrets.tmdb_api_key,
        mediaType: reqType || 'tv',
        tmdbId: tid,
      });
      if (rich?.item) {
        const prepared = prepareForWebRanking(rich.item);
        cacheRankingsInStore([prepared]);
        res.json({ item: prepared, source: prepared.source || 'douban' });
        return;
      }
    }

    if (store.secrets.tmdb_api_key.trim() && tid > 0 && !isSyntheticExternalId(tid) && !rank) {
      const tryTypes: Array<'tv' | 'movie'> = reqType ? [reqType] : [sub?.media_type || 'tv', 'movie'];
      for (const mediaType of Array.from(new Set(tryTypes))) {
        const detail = await fetchTmdbDetail({
          base: store.cfg.tmdb_base,
          apiKey: store.secrets.tmdb_api_key,
          mediaType,
          tmdbId: tid,
        });
        if (detail.ok && detail.item) {
          cacheRankingsInStore([detail.item]);
          res.json({ item: detail.item, source: 'tmdb' });
          return;
        }
      }
    }

    if (rank) {
      res.json({ item: prepareForWebRanking(rank) });
      return;
    }
    if (sub || lib) {
      const ref = sub || lib!;
      res.json({
        item: {
          tmdb_id: ref.tmdb_id,
          media_type: ref.media_type,
          title: (sub?.official || ref.title || '').trim() || `TMDB #${ref.tmdb_id}`,
          year: ref.year,
          poster: wrapPosterForWebProxy(ref.poster, store.cfg.poster_delivery_mode),
          vote: 8.5,
          popularity: 75,
          overview: sub?.overview || `Emby 媒体库已收录条目（归档目录：${lib?.library_path || '—'}）。`,
          genres: sub?.genres || [lib?.category || '剧集'],
          region: sub?.region || '华语',
          episodes: ref.total_eps,
          res: { total: 10, by: { '115': 6, aliyun: 4 } },
        },
      });
      return;
    }
    res.status(404).json({ error: '未找到该影视条目' });
  });

  app.get('/api/search', async (req, res) => {
    const rawKw = String(req.query.kw || '').trim();
    const kw = rawKw.toLowerCase();
    const kindRaw = String(req.query.kind || 'multi');
    const kind = kindRaw === 'movie' || kindRaw === 'tv' ? kindRaw : 'multi';
    const sourceRaw = String(req.query.source || 'domestic').trim().toLowerCase();

    if (!rawKw) {
      res.json({ items: store.rankings.slice(0, 30).map(prepareForWebRanking) });
      return;
    }

    // If explicitly TMDB mode and TMDB Key is configured, search TMDB first
    if (sourceRaw === 'tmdb' && store.secrets.tmdb_api_key.trim()) {
      const live = await searchTmdb({
        base: store.cfg.tmdb_base,
        apiKey: store.secrets.tmdb_api_key,
        kw: rawKw,
        kind,
      });
      if (live.ok) {
        cacheRankingsInStore(live.items);
        res.json({ items: live.items, source: 'tmdb', source_label: 'TMDB 全库检索' });
        return;
      }
    }

    // Domestic zero-key search (Douban + Bangumi)
    const dom = await searchDomesticExternal({ kw: rawKw, kind });
    if (dom.ok && dom.items.length > 0) {
      const webItems = dom.items.map(prepareForWebRanking);
      cacheRankingsInStore(webItems);
      res.json({
        items: webItems,
        source: dom.source,
        source_label: dom.source === 'bangumi' ? 'Bangumi 检索' : '豆瓣 / 番剧检索',
      });
      return;
    }

    // Fallback to TMDB if key configured
    if (store.secrets.tmdb_api_key.trim()) {
      const live = await searchTmdb({
        base: store.cfg.tmdb_base,
        apiKey: store.secrets.tmdb_api_key,
        kw: rawKw,
        kind,
      });
      if (live.ok) {
        cacheRankingsInStore(live.items);
        res.json({ items: live.items, source: 'tmdb', source_label: 'TMDB 全库检索' });
        return;
      }
    }

    let items = store.rankings.filter((r) => {
      const hay = `${r.title} ${r.original_title || ''} ${r.year} ${r.tmdb_id} ${r.genres.join(' ')}`.toLowerCase();
      return hay.includes(kw);
    });
    if (kind === 'movie' || kind === 'tv') {
      items = items.filter((r) => r.media_type === kind);
    }
    if (items.length === 0) {
      const syntheticId = 800000000 + 50000000 + (kw.split('').reduce((acc, c) => acc + c.charCodeAt(0), 0) % 900000);
      items = [
        {
          tmdb_id: syntheticId,
          media_type: kind === 'movie' ? 'movie' : 'tv',
          title: rawKw,
          year: String(new Date().getFullYear()),
          poster: '',
          vote: 0,
          popularity: 60,
          overview: '通过关键字快速创建的自定义影视条目，可直接检索 PanSou 网盘资源并订阅追更。',
          genres: [kind === 'movie' ? '电影' : '剧集'],
          region: '华语',
          episodes: kind === 'movie' ? 1 : 24,
          source: 'cache',
          res: { total: 0, by: {} },
        },
      ];
    }
    res.json({ items: items.map(prepareForWebRanking), source: 'cache', source_label: '本地缓存' });
  });

  app.get('/api/pansou', async (req, res) => {
    const kw = String(req.query.kw || '').trim();
    const showAll = req.query.all === '1';
    const forceRefresh = req.query.refresh === '1';
    const tmdbId = Number(req.query.tmdb_id || 0);
    const mediaType: 'movie' | 'tv' = req.query.media_type === 'movie' ? 'movie' : 'tv';
    const reqAlias = String(req.query.alias || '').trim();

    const matchedSub = store.subs.find(
      (s) =>
        (tmdbId > 0 && s.tmdb_id === tmdbId && s.media_type === mediaType) ||
        (kw && (s.official || s.title).trim().toLowerCase() === kw.toLowerCase())
    );
    const effectiveTmdbId = tmdbId > 0 ? tmdbId : matchedSub?.tmdb_id || 0;
    const effectiveMediaType = tmdbId > 0 ? mediaType : matchedSub?.media_type || mediaType;
    const effectiveAlias = [reqAlias, matchedSub?.alias || ''].filter(Boolean).join(', ');
    const cacheKey = `${kw}|${effectiveTmdbId}|${effectiveAlias}`;

    let items = store.getPanSouCandidates(kw);
    let source = 'demo';
    let searchedKeywords: string[] = kw ? [kw] : [];

    if (store.cfg.pansou_url.trim() && kw) {
      const cached = !forceRefresh ? store.getPanSouSearchCache(cacheKey, 5 * 60 * 1000) : null;
      if (cached && cached.checkedLinks) {
        items = cached.items;
        source = 'pansou';
      } else {
        const live = await store.searchPanSouMultiKeywords({
          primaryTitle: kw,
          alias: effectiveAlias,
          tmdbId: effectiveTmdbId,
          mediaType: effectiveMediaType,
          region: matchedSub?.region,
          checkLinks: true,
          maxKeywords: 3,
        });
        if (live.ok) {
          items = live.items;
          source = 'pansou';
          searchedKeywords = live.keywords;
          store.setPanSouSearchCache(cacheKey, live.items, true);
          store.setPanSouSearchCache(kw, live.items, true);
        } else {
          store.addLog('WARN', 'PanSou搜源', `实时搜源「${kw}」失败：${live.error}`);
        }
      }
    }

    if (!showAll) {
      const noise = `${store.cfg.exclude_words},${store.cfg.noise_words}`
        .split(/[,，]/)
        .map((w) => w.trim().toLowerCase())
        .filter(Boolean);
      items = items.filter((x) => !noise.some((w) => x.note.toLowerCase().includes(w)));
    }
    res.json({ items, source, searched_keywords: searchedKeywords });
  });
}
