import type { Express } from 'express';
import {
  fetchMikanBangumiSubgroupsReal,
  MIKAN_DEFAULT_BASE_URL,
  MIKAN_DEFAULT_HTML_TIMEOUT_SEC,
  MIKAN_MAX_HTML_TIMEOUT_SEC,
  MIKAN_MIN_HTML_TIMEOUT_SEC,
  parseMikanBangumiIdInput,
  searchMikanBangumiReal,
} from '../drivers.ts';
import {
  isSyntheticExternalId,
  resolveExternalToTmdb,
  wrapPosterForWebProxy,
} from '../externalRankings.ts';
import { isValidSubscriptionQualityCeiling } from '../../lib/qualityProfile.ts';
import type { MediaCategory, MediaRegion, MikanSubgroupMode } from '../../types/cloudsub.ts';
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

    const created = await store.resolveOrCreateSubscriptionWithSpecialMerge({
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
    if (created.mergedToMainTv) {
      const epStr = created.specialResolution?.episodeStr
        ? `S00E${created.specialResolution.episodeStr}`
        : 'Season 00';
      res.json({
        ok: true,
        item: created.sub,
        merged_to_main_tv: true,
        special_episode: epStr,
        msg: `「${title}」高置信归属已有主剧《${created.sub.official || created.sub.title}》${epStr}，已直接绑定主剧（未新建独立订阅）`,
      });
      return;
    }
    await store.enrichSubscriptionMetadata(created.sub);
    res.json({ ok: true, item: created.sub });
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

  app.get('/api/mikan/bangumi/search', async (req, res) => {
    const kw = String(req.query.kw || '').trim();
    if (!kw) {
      res.status(400).json({ ok: false, items: [], msg: '请提供 Mikan 番组检索关键词' });
      return;
    }
    const forceRefresh = req.query.refresh === '1' || req.query.refresh === 'true';
    const mikanBase = (store.cfg.mikan_base_url || MIKAN_DEFAULT_BASE_URL).trim();
    const htmlTimeoutMs =
      Math.max(
        MIKAN_MIN_HTML_TIMEOUT_SEC,
        Math.min(
          MIKAN_MAX_HTML_TIMEOUT_SEC,
          Math.round(Number(store.cfg.mikan_html_timeout_sec || MIKAN_DEFAULT_HTML_TIMEOUT_SEC))
        )
      ) * 1000;
    const result = await searchMikanBangumiReal({
      baseUrl: mikanBase,
      kw,
      proxyUrl: store.cfg.mikan_proxy,
      forceRefresh,
      timeoutMs: htmlTimeoutMs,
    });
    if (!result.ok) {
      res.status(502).json({ ok: false, items: [], msg: result.error || '检索 Mikan 番组失败' });
      return;
    }
    res.json({ ok: true, items: result.items, via: result.via });
  });

  app.get('/api/mikan/bangumi/:bangumiId/subgroups', async (req, res) => {
    const rawId = String(req.params.bangumiId || '').trim();
    if (!/^\d{1,8}$/.test(rawId)) {
      res.status(400).json({ ok: false, bangumiId: '', title: '', subgroups: [], msg: 'Mikan 番组 ID 无效（必须为 1–8 位纯数字）' });
      return;
    }
    const forceRefresh = req.query.refresh === '1' || req.query.refresh === 'true';
    const mikanBase = (store.cfg.mikan_base_url || MIKAN_DEFAULT_BASE_URL).trim();
    const htmlTimeoutMs =
      Math.max(
        MIKAN_MIN_HTML_TIMEOUT_SEC,
        Math.min(
          MIKAN_MAX_HTML_TIMEOUT_SEC,
          Math.round(Number(store.cfg.mikan_html_timeout_sec || MIKAN_DEFAULT_HTML_TIMEOUT_SEC))
        )
      ) * 1000;
    const result = await fetchMikanBangumiSubgroupsReal({
      baseUrl: mikanBase,
      bangumiId: rawId,
      proxyUrl: store.cfg.mikan_proxy,
      forceRefresh,
      timeoutMs: htmlTimeoutMs,
    });
    if (!result.ok) {
      res.status(502).json({
        ok: false,
        bangumiId: rawId,
        title: '',
        subgroups: [],
        msg: result.error || '拉取 Mikan 番组字幕组列表失败',
      });
      return;
    }
    res.json({
      ok: true,
      bangumiId: result.bangumiId,
      title: result.title,
      subgroups: result.subgroups,
      fromCache: Boolean(result.fromCache),
    });
  });

  app.post('/api/subscriptions/update', async (req, res) => {
    const id = Number(req.body?.id || 0);
    const sub = store.subs.find((s) => s.id === id);
    if (!sub) {
      res.status(404).json({ ok: false, msg: '订阅不存在' });
      return;
    }
    let matchingRulesChanged = false;
    if (typeof req.body.title === 'string' && req.body.title.trim()) {
      const nextTitle = req.body.title.trim();
      if (nextTitle !== (sub.official || sub.title)) matchingRulesChanged = true;
      sub.title = nextTitle;
      sub.official = nextTitle;
    }
    if (typeof req.body.alias === 'string') {
      const nextAlias = req.body.alias.trim();
      if (nextAlias !== (sub.alias || '').trim()) {
        store.markSubscriptionAliasManuallyEdited(sub.id);
        matchingRulesChanged = true;
      }
      sub.alias = nextAlias;
    }
    if (typeof req.body.include_words === 'string') {
      const nextInc = req.body.include_words.trim();
      if (nextInc !== (sub.include_words || '').trim()) matchingRulesChanged = true;
      sub.include_words = nextInc;
    }
    if (typeof req.body.exclude_words === 'string') {
      const nextExc = req.body.exclude_words.trim();
      if (nextExc !== (sub.exclude_words || '').trim()) matchingRulesChanged = true;
      sub.exclude_words = nextExc;
    }
    if (typeof req.body.year === 'string') {
      const nextYear = req.body.year.trim();
      if (nextYear !== (sub.year || '').trim()) matchingRulesChanged = true;
      sub.year = nextYear;
    }
    if (typeof req.body.year_strict === 'boolean') {
      if (req.body.year_strict !== Boolean(sub.year_strict)) matchingRulesChanged = true;
      sub.year_strict = req.body.year_strict;
    }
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
    let graduationChanged = false;
    if (isValidSubscriptionQualityCeiling(req.body.quality_ceiling)) {
      if (req.body.quality_ceiling !== (sub.quality_ceiling || 'inherit')) {
        sub.quality_ceiling = req.body.quality_ceiling;
        graduationChanged = true;
      }
    }
    if (typeof req.body.upgrade_graduated === 'boolean') {
      if (req.body.upgrade_graduated) {
        sub.upgrade_graduated = true;
        sub.upgrade_graduated_reason = '用户手动标记画质毕业';
        if (sub.status === 'done') {
          sub.state_detail =
            sub.media_type === 'movie'
              ? '已入库 · 画质已毕业'
              : `已齐 ${sub.have_eps}/${sub.total_eps} 集 · 已毕业`;
        }
      } else {
        sub.upgrade_graduated = false;
        sub.upgrade_graduated_reason = undefined;
        // Reset TTL clock when user explicitly wakes up a graduated/timed-out subscription
        if (sub.status === 'done') {
          sub.completed_at = Math.floor(Date.now() / 1000);
          sub.state_detail =
            sub.media_type === 'movie'
              ? store.cfg.done_action === 'keep'
                ? '已入库 · 长周期洗版'
                : '已入库 · 电影齐集'
              : `已齐 ${sub.have_eps}/${sub.total_eps} 集`;
        }
      }
      graduationChanged = false;
    }
    if (req.body.status === 'active' || req.body.status === 'paused' || req.body.status === 'done') {
      const prevStatus = sub.status;
      sub.status = req.body.status;
      const isOngoing = store.isOngoingSeries(sub);
      if (sub.status === 'paused') {
        sub.state = sub.missing_eps > 0 || isOngoing ? 'tracking' : 'complete';
        sub.state_detail =
          sub.missing_eps > 0
            ? sub.media_type === 'movie'
              ? '已暂停 · 待入库'
              : `已暂停 · 缺 ${sub.missing_eps} 集`
            : isOngoing
              ? `已暂停 · 连载已追平 (${sub.have_eps}/${sub.total_eps})`
              : sub.media_type === 'movie'
                ? '已暂停 · 已入库'
                : `已暂停 · 已齐 ${sub.have_eps}/${sub.total_eps} 集`;
        store.clearSubscriptionSuspect(sub.id, true);
      } else if (sub.status === 'done') {
        sub.state = 'complete';
        sub.state_detail =
          sub.media_type === 'movie'
            ? store.cfg.done_action === 'keep'
              ? '已入库 · 长周期洗版'
              : '已入库 · 电影齐集'
            : sub.missing_eps > 0
              ? `已标记完结 (${sub.have_eps}/${sub.total_eps})`
              : `已齐 ${sub.have_eps}/${sub.total_eps} 集`;
        store.clearSubscriptionSuspect(sub.id, true);
      } else if (sub.status === 'active') {
        sub.state = sub.missing_eps > 0 || isOngoing ? 'tracking' : 'complete';
        sub.state_detail =
          sub.missing_eps > 0
            ? sub.media_type === 'movie'
              ? '追更中 · 待入库'
              : `追更中 · 缺 ${sub.missing_eps} 集`
            : isOngoing
              ? `连载中 · 已追平 (${sub.have_eps}/${sub.total_eps})`
              : `追更中 · 已追平 (${sub.have_eps}/${sub.total_eps})`;
        if (prevStatus !== 'active') {
          store.clearSubscriptionSuspect(sub.id, true);
        }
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
        matchingRulesChanged = true;
        epGroupMsg = bindRes.msg;
      }
    }
    if (typeof req.body.mikan_bangumi_id === 'string') {
      const rawMikanId = req.body.mikan_bangumi_id.trim();
      if (!rawMikanId) {
        if (sub.mikan_bangumi_id) matchingRulesChanged = true;
        sub.mikan_bangumi_id = undefined;
        sub.mikan_bangumi_title = undefined;
        sub.mikan_subgroup_ids = undefined;
      } else {
        const parsedId = parseMikanBangumiIdInput(rawMikanId);
        if (!parsedId) {
          res.status(400).json({
            ok: false,
            msg: 'Mikan 番组 ID 格式无效，请填写纯数字 ID 或粘贴 Mikan 番组链接（如 https://mikanani.me/Home/Bangumi/4059）',
            item: sub,
          });
          return;
        }
        if (parsedId !== (sub.mikan_bangumi_id || '')) matchingRulesChanged = true;
        sub.mikan_bangumi_id = parsedId;
      }
    }
    if (typeof req.body.mikan_bangumi_title === 'string') {
      const nextTitle = req.body.mikan_bangumi_title.trim().slice(0, 120);
      sub.mikan_bangumi_title = sub.mikan_bangumi_id ? nextTitle || undefined : undefined;
    }
    if (typeof req.body.mikan_subgroup_ids === 'string') {
      const cleanIds = Array.from(
        new Set(
          req.body.mikan_subgroup_ids
            .split(/[,，\s]+/)
            .map((s: string) => s.trim())
            .filter((s: string) => /^\d{1,8}$/.test(s))
        )
      )
        .slice(0, 8)
        .join(',');
      if (cleanIds !== (sub.mikan_subgroup_ids || '')) matchingRulesChanged = true;
      sub.mikan_subgroup_ids = cleanIds || undefined;
    }
    if (typeof req.body.mikan_subgroup_names === 'string') {
      const cleanNames = req.body.mikan_subgroup_names.trim().slice(0, 240);
      if (cleanNames !== (sub.mikan_subgroup_names || '')) matchingRulesChanged = true;
      sub.mikan_subgroup_names = cleanNames || undefined;
    }
    if (req.body.mikan_subgroup_mode === 'prefer' || req.body.mikan_subgroup_mode === 'only') {
      const nextMode: MikanSubgroupMode = req.body.mikan_subgroup_mode;
      if (nextMode !== (sub.mikan_subgroup_mode || 'prefer')) matchingRulesChanged = true;
      sub.mikan_subgroup_mode = nextMode;
    }
    if (graduationChanged && sub.status === 'done') {
      const gradRes = store.evaluateAndApplySubscriptionGraduation(sub, { preserveManual: false });
      sub.state_detail =
        sub.media_type === 'movie'
          ? store.cfg.done_action === 'keep'
            ? gradRes.graduated
              ? '已入库 · 画质已毕业'
              : '已入库 · 长周期洗版'
            : '已入库 · 电影齐集'
          : gradRes.graduated && store.cfg.done_action === 'keep'
            ? `已齐 ${sub.have_eps}/${sub.total_eps} 集 · 已毕业`
            : `已齐 ${sub.have_eps}/${sub.total_eps} 集`;
    }
    if (matchingRulesChanged) {
      store.clearSubscriptionSuspect(sub.id, true);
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
    store.markOrphanedReferences(removed.id);
    store.clearSubscriptionSuspect(removed.id, false);
    store.addLog('INFO', '删除订阅', `已移除订阅《${removed.official || removed.title}》(#${removed.id})`);
    store.persist();
    res.json({ ok: true });
  });

  // =========================================================================
  // B1: Airing Calendar API + RFC 5545 .ics Subscription Endpoint
  // =========================================================================
  app.get('/api/calendar', (req, res) => {
    const fromYmd = typeof req.query.from === 'string' ? req.query.from.trim() : undefined;
    const toYmd = typeof req.query.to === 'string' ? req.query.to.trim() : undefined;
    const statusFilter = req.query.status === 'unarchived' ? 'unarchived' : 'all';
    const rawCat = String(req.query.category || 'all').trim();
    const categoryFilter: MediaCategory | 'all' =
      rawCat === '电影' || rawCat === '剧集' || rawCat === '动漫' || rawCat === '纪录片'
        ? rawCat
        : 'all';
    const forceRefresh = req.query.refresh === '1' || req.query.refresh === 'true';

    // Always read local SQLite cache synchronously (non-blocking, target <200ms)
    const payload = store.buildCalendarPayload({
      fromYmd,
      toYmd,
      statusFilter,
      categoryFilter,
    });

    // Trigger single-flight background TMDB refresh when requested or cache has missing/stale shows
    const trigger = store.triggerBackgroundScheduleRefresh({
      force: forceRefresh,
      maxSubs: forceRefresh ? 12 : 6,
    });
    const refreshState = store.getScheduleRefreshState();
    const coverage = store.getScheduleCacheCoverage();

    res.json({
      ok: true,
      ...payload,
      refreshed_shows: refreshState.lastRefreshedShows,
      refresh_queued: trigger.queued,
      refresh_running: trigger.running,
      refresh_reason: trigger.reason,
      last_refresh_at: refreshState.lastRefreshAt,
      cache_coverage: {
        cached_shows: coverage.cachedShows,
        fresh_shows: coverage.freshShows,
        eligible_active: coverage.eligibleActive,
        total_active: coverage.totalActive,
        missing_or_stale: coverage.missingOrStaleShows,
      },
      ics_token_ready: store.secrets.ext_tokens.length > 0,
    });
  });

  app.get('/api/calendar.ics', (req, res) => {
    const token = String(req.query.token || req.headers['x-cloudsub-token'] || '').trim();
    const verdict = store.verifyExtToken(token);
    if (!verdict.ok) {
      res.status(401).type('text/plain; charset=utf-8').send(verdict.error || 'unauthorized');
      return;
    }
    const fromYmd = typeof req.query.from === 'string' ? req.query.from.trim() : undefined;
    const toYmd = typeof req.query.to === 'string' ? req.query.to.trim() : undefined;
    const ics = store.buildCalendarIcs({ fromYmd, toYmd });
    res.setHeader('Content-Type', 'text/calendar; charset=utf-8');
    res.setHeader('Content-Disposition', 'inline; filename="cloudsub-calendar.ics"');
    res.setHeader('Cache-Control', 'private, max-age=900');
    res.send(ics);
  });
}
