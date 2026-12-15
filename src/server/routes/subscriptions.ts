import type { Express } from 'express';
import {
  isSyntheticExternalId,
  resolveExternalToTmdb,
  wrapPosterForWebProxy,
} from '../externalRankings.ts';
import type { MediaCategory, MediaRegion } from '../../types/cloudsub.ts';
import type { BaseRouteDeps } from './types.ts';

export function registerSubscriptionRoutes(app: Express, deps: BaseRouteDeps): void {
  const { store } = deps;

  app.post('/api/subscriptions', async (req, res) => {
    const title = String(req.body?.title || req.body?.official || '').trim();
    let tmdb_id = Number(req.body?.tmdb_id || 0);
    let media_type: 'movie' | 'tv' = req.body?.media_type === 'movie' ? 'movie' : 'tv';
    let year = String(req.body?.year || '').trim();
    let poster = String(req.body?.poster || '');
    let overview = String(req.body?.overview || '');
    const alias = String(req.body?.alias || '');
    if (!title || !tmdb_id) {
      res.status(400).json({ ok: false, msg: '缺少片名或条目标识' });
      return;
    }

    // Silently bridge Douban/Bangumi synthetic ID to canonical TMDB ID when TMDB Key is configured
    if (isSyntheticExternalId(tmdb_id) && store.secrets.tmdb_api_key.trim()) {
      const bridged = await resolveExternalToTmdb({
        title,
        originalTitle: alias,
        year,
        mediaType: media_type,
        tmdbBase: store.cfg.tmdb_base,
        tmdbApiKey: store.secrets.tmdb_api_key,
      });
      if (bridged.resolved && bridged.tmdbId) {
        tmdb_id = bridged.tmdbId;
        if (bridged.mediaType) media_type = bridged.mediaType;
        if (!year && bridged.item?.year) year = bridged.item.year;
        if (!poster && bridged.item?.poster) poster = bridged.item.poster;
        if ((!overview || overview.includes('来自豆瓣') || overview.includes('Bangumi')) && bridged.item?.overview) {
          overview = bridged.item.overview;
        }
      }
    }

    const sub = store.addSubscription({
      tmdb_id,
      media_type,
      title,
      year,
      poster: wrapPosterForWebProxy(poster, store.cfg.poster_delivery_mode),
      overview,
      alias,
      genres: Array.isArray(req.body?.genres) && req.body.genres.length > 0 ? req.body.genres : undefined,
      region: req.body?.region as MediaRegion | undefined,
    });
    await store.enrichSubscriptionMetadata(sub);
    res.json({ ok: true, item: sub });
  });

  app.get('/api/tmdb/episode_groups', async (req, res) => {
    const tmdbId = Number(req.query.tmdb_id || 0);
    if (!tmdbId || tmdbId <= 0) {
      res.status(400).json({ ok: false, groups: [], msg: '请提供有效的 TMDB 剧集 ID' });
      return;
    }
    const result = await store.listTmdbEpisodeGroupsReal(tmdbId);
    if (!result.ok) {
      res.status(400).json({ ok: false, groups: [], msg: result.error || '拉取 TMDB 剧集组失败' });
      return;
    }
    res.json({ ok: true, groups: result.groups });
  });

  app.post('/api/subscriptions/update', async (req, res) => {
    const id = Number(req.body?.id || 0);
    const sub = store.subs.find((s) => s.id === id);
    if (!sub) {
      res.status(404).json({ ok: false, msg: '订阅不存在' });
      return;
    }
    if (typeof req.body.title === 'string' && req.body.title.trim()) {
      sub.title = req.body.title.trim();
      sub.official = req.body.title.trim();
    }
    if (typeof req.body.alias === 'string') {
      const nextAlias = req.body.alias.trim();
      if (nextAlias !== (sub.alias || '').trim()) {
        store.markSubscriptionAliasManuallyEdited(sub.id);
      }
      sub.alias = nextAlias;
    }
    if (typeof req.body.include_words === 'string') sub.include_words = req.body.include_words.trim();
    if (typeof req.body.exclude_words === 'string') sub.exclude_words = req.body.exclude_words.trim();
    if (typeof req.body.year === 'string') sub.year = req.body.year.trim();
    if (typeof req.body.year_strict === 'boolean') sub.year_strict = req.body.year_strict;
    if (
      req.body.region === '华语' ||
      req.body.region === '日韩' ||
      req.body.region === '欧美' ||
      req.body.region === '其他'
    ) {
      sub.region = req.body.region;
    }
    if (
      req.body.category_override === '' ||
      req.body.category_override === '电影' ||
      req.body.category_override === '剧集' ||
      req.body.category_override === '动漫' ||
      req.body.category_override === '纪录片'
    ) {
      sub.category_override = req.body.category_override as MediaCategory | '';
    }
    if (req.body.status === 'active' || req.body.status === 'paused' || req.body.status === 'done') {
      sub.status = req.body.status;
      if (sub.status === 'paused') sub.state_detail = '已暂停轮询';
      else if (sub.status === 'active') {
        sub.state_detail = sub.missing_eps > 0 ? `追更中 · 缺 ${sub.missing_eps} 集` : '追更中 · 已追平';
      }
    }
    let epGroupMsg = '';
    if (typeof req.body.tmdb_episode_group_id === 'string' && sub.media_type === 'tv') {
      const rawEg = req.body.tmdb_episode_group_id.trim();
      const prevEg = (sub.tmdb_episode_group_id || '').trim();
      if (rawEg !== prevEg) {
        const bindRes = await store.bindSubscriptionEpisodeGroupReal(sub.id, rawEg);
        if (!bindRes.ok) {
          res.status(400).json({ ok: false, msg: bindRes.msg, item: sub });
          return;
        }
        epGroupMsg = bindRes.msg;
      }
    }
    if (!sub.official && sub.title) sub.official = sub.title;
    store.addLog('INFO', '更新订阅', `[#${sub.id} ${sub.official || sub.title}] ${epGroupMsg || '筛选规则或分区已更新'}`);
    store.persist({ immediate: true });
    res.json({ ok: true, item: sub, msg: epGroupMsg || undefined });
  });

  app.post('/api/subscriptions/delete', (req, res) => {
    const id = Number(req.body?.id || 0);
    const idx = store.subs.findIndex((s) => s.id === id);
    if (idx === -1) {
      res.status(404).json({ ok: false, msg: '订阅不存在' });
      return;
    }
    const [removed] = store.subs.splice(idx, 1);
    store.addLog('INFO', '删除订阅', `已移除订阅《${removed.official || removed.title}》(#${removed.id})`);
    store.persist();
    res.json({ ok: true });
  });
}
