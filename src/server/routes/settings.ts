import type { Express } from 'express';
import {
  MIKAN_DEFAULT_BASE_URL,
  MIKAN_DEFAULT_HTML_TIMEOUT_SEC,
  MIKAN_DEFAULT_MAX_RESULTS,
  MIKAN_MAX_HTML_TIMEOUT_SEC,
  MIKAN_MAX_RESULTS_CAP,
  MIKAN_MIN_HTML_TIMEOUT_SEC,
  searchMikanReal,
  validateServiceUrl,
} from '../drivers.ts';
import { hashStandalonePassword } from '../embyStandalone.ts';
import { normalizeVirtualViewKeys } from '../embyVirtual.ts';
import { normalizeQualityCeilingDefaults } from '../../lib/qualityProfile.ts';
import { sanitizeFsSegment } from '../strm.ts';
import {
  buildTmdbImageUrl,
  maskProxyUrlForDisplay,
  tmdbFetch,
  validateTmdbImageBase,
  validateTmdbProxyUrl,
} from '../tmdbHttp.ts';
import type { SettingsRouteDeps } from './types.ts';

export function registerSettingsRoutes(app: Express, deps: SettingsRouteDeps): void {
  const { store, embyProxyManager, reconcileEmbyProxy } = deps;

  app.post('/api/settings', async (req, res) => {
    const body = req.body || {};

    // Self-hosted / NAS services allow LAN/Docker hosts while still blocking cloud metadata
    for (const lanUrlField of [
      'emby_url',
      'tmdb_base',
      'pansou_url',
      'mikan_base_url',
      'llm_base',
      'llm_search_url',
      'wecom_proxy',
      'strm_base_url',
    ] as const) {
      if (typeof body[lanUrlField] === 'string' && body[lanUrlField].trim() !== '') {
        const chk = validateServiceUrl(body[lanUrlField].trim(), { allowLan: true });
        if (!chk.ok) {
          res.status(400).json({ ok: false, msg: `${lanUrlField} 校验失败：${chk.reason}` });
          return;
        }
      }
    }

    // public_url must be a public http/https URL
    if (typeof body.public_url === 'string' && body.public_url.trim() !== '') {
      const chk = validateServiceUrl(body.public_url.trim(), { allowLan: false });
      if (!chk.ok) {
        res.status(400).json({ ok: false, msg: `public_url 校验失败：${chk.reason}` });
        return;
      }
    }

    // Validate dedicated TMDB-only proxy & image base
    if (typeof body.tmdb_proxy === 'string') {
      const rawProxy = body.tmdb_proxy.trim();
      const maskedCurrent = maskProxyUrlForDisplay(store.cfg.tmdb_proxy || '');
      if (rawProxy !== '' && rawProxy !== maskedCurrent) {
        const chk = validateTmdbProxyUrl(rawProxy);
        if (!chk.ok) {
          res.status(400).json({ ok: false, msg: `TMDB 专用代理校验失败：${chk.reason}` });
          return;
        }
      }
    }
    if (typeof body.mikan_proxy === 'string') {
      const rawProxy = body.mikan_proxy.trim();
      const maskedCurrent = maskProxyUrlForDisplay(store.cfg.mikan_proxy || '');
      if (rawProxy !== '' && rawProxy !== maskedCurrent) {
        const chk = validateTmdbProxyUrl(rawProxy);
        if (!chk.ok) {
          res.status(400).json({ ok: false, msg: `Mikan 专用代理校验失败：${chk.reason}` });
          return;
        }
      }
    }
    if (typeof body.tmdb_image_base === 'string' && body.tmdb_image_base.trim() !== '') {
      const chk = validateTmdbImageBase(body.tmdb_image_base.trim());
      if (!chk.ok) {
        res.status(400).json({ ok: false, msg: `TMDB 图片基址校验失败：${chk.reason}` });
        return;
      }
    }

    const prevDoneAction = store.cfg.done_action;
    const prevDoneUpgradeMaxDays = store.cfg.done_upgrade_max_days;
    const prevCeilingsJson = JSON.stringify(store.cfg.quality_ceiling_defaults);
    const prevSmartPolling = store.cfg.smart_polling_enable;

    const numericFields = [
      'poll_interval_min',
      'poll_max_shares_per_run',
      'poll_max_offline_per_run',
      'poll_max_pending_per_run',
      'offline_dead_timeout_sec',
      'dead_magnet_ttl_days',
      'min_score',
      'done_poll_hours',
      'done_upgrade_max_days',
      'ali_temp_keep_hours',
      'clean_115_days',
      'clean_ali_days',
      'emby_proxy_port',
      'instant_search_delay_sec',
      'instant_temp_ttl_hours',
      'instant_watch_promote_min',
      'instant_watch_promote_pct',
      'instant_virtual_lib_size',
      'instant_virtual_refresh_hours',
      'strm_cache_min',
      'job_watchdog_min',
      'job_skipwatch_min',
      'job_audit_min',
      'job_clean_empty_min',
      'job_emby_sync_min',
      'job_strm_sync_hours',
      'job_strm_cloud_reconcile_hours',
      'job_cloud_scan_hours',
      'job_ai_review_min',
      'job_lookback_min',
      'cover_auto_hours',
      'mikan_max_results',
      'mikan_html_timeout_sec',
      'staging_scan_max_videos',
    ] as const;

    for (const k of numericFields) {
      if (body[k] !== undefined && Number.isFinite(Number(body[k]))) {
        (store.cfg as unknown as Record<string, unknown>)[k] = Number(body[k]);
      }
    }
    store.cfg.instant_search_delay_sec = Math.max(
      0,
      Math.min(30, Math.round(Number(store.cfg.instant_search_delay_sec ?? 5)))
    );
    store.cfg.instant_temp_ttl_hours = Math.max(
      1,
      Math.min(720, Math.round(Number(store.cfg.instant_temp_ttl_hours || 24)))
    );
    store.cfg.instant_watch_promote_min = Math.max(
      0,
      Math.min(60, Math.round(Number(store.cfg.instant_watch_promote_min ?? 5)))
    );
    store.cfg.instant_watch_promote_pct = Math.max(
      0,
      Math.min(90, Math.round(Number(store.cfg.instant_watch_promote_pct ?? 15)))
    );
    store.cfg.instant_virtual_lib_size = Math.max(
      60,
      Math.min(300, Math.round(Number(store.cfg.instant_virtual_lib_size || 200)))
    );
    store.cfg.instant_virtual_refresh_hours = Math.max(
      1,
      Math.min(72, Math.round(Number(store.cfg.instant_virtual_refresh_hours || 6)))
    );
    store.cfg.job_cloud_scan_hours = Math.max(
      1,
      Math.min(168, Math.round(Number(store.cfg.job_cloud_scan_hours || 6)))
    );
    store.cfg.job_strm_cloud_reconcile_hours = Math.max(
      1,
      Math.min(168, Math.round(Number(store.cfg.job_strm_cloud_reconcile_hours || 24)))
    );
    store.cfg.cover_auto_hours = Math.max(
      1,
      Math.min(720, Math.round(Number(store.cfg.cover_auto_hours || 24)))
    );
    store.cfg.done_upgrade_max_days = Math.max(
      0,
      Math.min(3650, Math.round(Number(store.cfg.done_upgrade_max_days ?? 180)))
    );
    store.cfg.poll_max_shares_per_run = Math.max(
      1,
      Math.min(10, Math.round(Number(store.cfg.poll_max_shares_per_run || 2)))
    );
    store.cfg.poll_max_offline_per_run = Math.max(
      1,
      Math.min(30, Math.round(Number(store.cfg.poll_max_offline_per_run || 12)))
    );
    store.cfg.poll_max_pending_per_run = Math.max(
      1,
      Math.min(10, Math.round(Number(store.cfg.poll_max_pending_per_run || 2)))
    );
    store.cfg.offline_dead_timeout_sec = Math.max(
      15,
      Math.min(86400, Math.round(Number(store.cfg.offline_dead_timeout_sec || 60)))
    );
    store.cfg.dead_magnet_ttl_days = Math.max(
      1,
      Math.min(365, Math.round(Number(store.cfg.dead_magnet_ttl_days || 30)))
    );
    store.cfg.mikan_max_results = Math.max(
      10,
      Math.min(MIKAN_MAX_RESULTS_CAP, Math.round(Number(store.cfg.mikan_max_results || MIKAN_DEFAULT_MAX_RESULTS)))
    );
    store.cfg.mikan_html_timeout_sec = Math.max(
      MIKAN_MIN_HTML_TIMEOUT_SEC,
      Math.min(
        MIKAN_MAX_HTML_TIMEOUT_SEC,
        Math.round(Number(store.cfg.mikan_html_timeout_sec || MIKAN_DEFAULT_HTML_TIMEOUT_SEC))
      )
    );
    store.cfg.staging_scan_max_videos = Math.max(
      100,
      Math.min(5000, Math.round(Number(store.cfg.staging_scan_max_videos || 800)))
    );

    const boolFields = [
      'smart_polling_enable',
      'poll_dedup_episode_per_run',
      'auto_transfer',
      'lib_check',
      'emby_truth',
      'emby_auto_refresh',
      'emby_proxy_enable',
      'instant_enable',
      'instant_auto_subscribe',
      'instant_virtual_libs_enable',
      'instant_no_source_auto_sub',
      'instant_hide_in_library',
      'instant_unfav_protect_manual',
      'strm_enable',
      'strm_prune_orphans',
      'strm_sync_subtitles',
      'strm_delete_cloud_on_missing',
      'strm_nfo_download_images',
      'strm_nfo_lockdata',
      'strm_nfo_overwrite',
      'cloud_auto_enrich',
      'cloud_scan_read_nfo',
      'upgrade_delete_old',
      'upgrade_reject_above_ceiling_remux',
      'checkin_115_enable',
      'jobs_enable',
      'cover_auto_enable',
      'mikan_enable',
      'special_merge_to_tv_s00',
      'strm_auto_clean_out_of_range',
      'strm_dead_check_enable',
      'staging_offline_owner_first',
      'staging_clean_small_ad_videos',
      'staging_reconcile_verify_presence',
      'offline_selective_download',
    ] as const;
    for (const k of boolFields) {
      if (typeof body[k] === 'boolean') {
        (store.cfg as unknown as Record<string, unknown>)[k] = body[k];
      }
    }
    if (
      body.cover_auto_sort === 'random' ||
      body.cover_auto_sort === 'latest' ||
      body.cover_auto_sort === 'rating'
    ) {
      store.cfg.cover_auto_sort = body.cover_auto_sort;
    }

    if (Array.isArray(body.instant_virtual_libs)) {
      store.cfg.instant_virtual_libs = normalizeVirtualViewKeys(body.instant_virtual_libs);
    }
    if (Array.isArray(body.cloud_scan_extra_roots)) {
      const seenCids = new Set<string>();
      const cleanedRoots: Array<{
        cid: string;
        name: string;
        category?: '电影' | '剧集' | '动漫' | '纪录片';
      }> = [];
      for (const item of body.cloud_scan_extra_roots) {
        if (!item || typeof item !== 'object') continue;
        const cid = String((item as { cid?: unknown }).cid || '').trim();
        if (!cid || !/^[0-9A-Za-z_-]{1,64}$/.test(cid) || seenCids.has(cid)) continue;
        seenCids.add(cid);
        const name = String((item as { name?: unknown }).name || cid).trim().slice(0, 80);
        const rawCat = String((item as { category?: unknown }).category || '').trim();
        const category =
          rawCat === '电影' || rawCat === '剧集' || rawCat === '动漫' || rawCat === '纪录片'
            ? rawCat
            : undefined;
        cleanedRoots.push({ cid, name, category });
        if (cleanedRoots.length >= 20) break;
      }
      store.cfg.cloud_scan_extra_roots = cleanedRoots;
    }
    if (
      body.instant_virtual_source === 'douban' ||
      body.instant_virtual_source === 'hybrid' ||
      body.instant_virtual_source === 'tmdb'
    ) {
      store.cfg.instant_virtual_source = body.instant_virtual_source;
    }
    if (
      body.emby_server_mode === 'proxy' ||
      body.emby_server_mode === 'standalone' ||
      body.emby_server_mode === 'pure_standalone'
    ) {
      const normalizedMode = body.emby_server_mode === 'proxy' ? 'proxy' : 'pure_standalone';
      store.cfg.emby_server_mode = normalizedMode;
      if (normalizedMode === 'pure_standalone' && store.getStandaloneCloudTitles().length > 0) {
        store.syncCloudLibraryAsTruthSource();
      }
    }
    if (body.poster_delivery_mode === 'smart_302' || body.poster_delivery_mode === 'proxy_cache') {
      store.cfg.poster_delivery_mode = body.poster_delivery_mode;
    }
    if (
      body.strm_nfo_mode === 'off' ||
      body.strm_nfo_mode === 'episode_group_only' ||
      body.strm_nfo_mode === 'all'
    ) {
      store.cfg.strm_nfo_mode = body.strm_nfo_mode;
    }
    if (typeof body.emby_standalone_server_name === 'string' && body.emby_standalone_server_name.trim()) {
      store.cfg.emby_standalone_server_name = body.emby_standalone_server_name.trim().slice(0, 60);
    }
    if (typeof body.emby_standalone_username === 'string' && body.emby_standalone_username.trim()) {
      const uname = body.emby_standalone_username.trim();
      if (!/^[A-Za-z0-9._-]{2,32}$/.test(uname)) {
        res.status(400).json({ ok: false, msg: '独立 Emby 用户名需为 2-32 位字母、数字或 ._- 字符' });
        return;
      }
      store.cfg.emby_standalone_username = uname;
    }

    if (typeof body.checkin_115_at === 'string' && body.checkin_115_at.trim() !== '') {
      const hm = body.checkin_115_at.trim();
      if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(hm)) {
        res.status(400).json({ ok: false, msg: '115 每日签到时间格式无效，请使用 HH:MM（如 08:30）' });
        return;
      }
      store.cfg.checkin_115_at = hm;
    }

    const requiredStringFields = [
      'done_action',
      'cdir_cid',
      'cdir_path',
      'library_root_cid',
      'library_root_path',
      'ali_parent_id',
      'ali_path',
      'tmdb_base',
      'mikan_base_url',
      'llm_base',
      'llm_model',
      'wecom_touser',
      'wecom_proxy',
      'strm_dir',
      'strm_base_url',
      'job_daily_at',
    ] as const;

    for (const k of requiredStringFields) {
      if (typeof body[k] === 'string' && body[k].trim() !== '') {
        (store.cfg as unknown as Record<string, unknown>)[k] = body[k].trim();
      }
    }

    store.syncJobsWithConfig();

    if (typeof body.tmdb_proxy === 'string') {
      const rawProxy = body.tmdb_proxy.trim();
      const maskedCurrent = maskProxyUrlForDisplay(store.cfg.tmdb_proxy || '');
      if (rawProxy === '') {
        store.cfg.tmdb_proxy = '';
      } else if (rawProxy !== maskedCurrent) {
        const chk = validateTmdbProxyUrl(rawProxy);
        if (chk.ok) store.cfg.tmdb_proxy = chk.normalized;
      }
    }
    if (typeof body.mikan_proxy === 'string') {
      const rawProxy = body.mikan_proxy.trim();
      const maskedCurrent = maskProxyUrlForDisplay(store.cfg.mikan_proxy || '');
      if (rawProxy === '') {
        store.cfg.mikan_proxy = '';
      } else if (rawProxy !== maskedCurrent) {
        const chk = validateTmdbProxyUrl(rawProxy);
        if (chk.ok) store.cfg.mikan_proxy = chk.normalized;
      }
    }
    if (typeof body.tmdb_image_base === 'string') {
      const chk = validateTmdbImageBase(body.tmdb_image_base.trim());
      if (chk.ok) store.cfg.tmdb_image_base = chk.normalized;
    }

    if (typeof body.instant_search_prefix === 'string' && body.instant_search_prefix.trim() !== '') {
      const prefix = body.instant_search_prefix.trim();
      if (prefix.length > 8 || /\s/.test(prefix)) {
        res.status(400).json({ ok: false, msg: '搜索触发前缀不能包含空格且不超过 8 个字符（推荐 @ 或 搜:）' });
        return;
      }
      store.cfg.instant_search_prefix = prefix;
    }

    if (typeof body.instant_temp_subdir === 'string' && body.instant_temp_subdir.trim() !== '') {
      const safeSub = sanitizeFsSegment(body.instant_temp_subdir.trim());
      if (!safeSub || safeSub === '.' || safeSub === '..') {
        res.status(400).json({ ok: false, msg: '临时点播子目录名无效（推荐 _temp）' });
        return;
      }
      store.cfg.instant_temp_subdir = safeSub;
    }

    if (body.strm_redirect_mode === '302' || body.strm_redirect_mode === 'proxy') {
      store.cfg.strm_redirect_mode = body.strm_redirect_mode;
    }
    if (
      body.wecom_style === 'news' ||
      body.wecom_style === 'mpnews' ||
      body.wecom_style === 'textcard' ||
      body.wecom_style === 'text'
    ) {
      store.cfg.wecom_style = body.wecom_style;
    }

    if (body.llm_profile_mode === 'auto' || body.llm_profile_mode === 'small' || body.llm_profile_mode === 'large') {
      store.cfg.llm_profile_mode = body.llm_profile_mode;
    }
    if (typeof body.llm_web_search_enable === 'boolean') {
      store.cfg.llm_web_search_enable = body.llm_web_search_enable;
    }
    if (
      body.llm_search_provider === 'builtin' ||
      body.llm_search_provider === 'tavily' ||
      body.llm_search_provider === 'serper' ||
      body.llm_search_provider === 'searxng' ||
      body.llm_search_provider === 'bocha'
    ) {
      store.cfg.llm_search_provider = body.llm_search_provider;
    }

    // Optional fields that users can explicitly clear
    const optionalStringFields = [
      'emby_url',
      'pansou_url',
      'mikan_preferred_subgroups',
      'exclude_words',
      'noise_words',
      'cloud_scan_exclude_dirs',
      'llm_search_url',
      'wecom_corpid',
      'wecom_agentid',
      'public_url',
    ] as const;

    for (const k of optionalStringFields) {
      if (typeof body[k] === 'string') {
        (store.cfg as unknown as Record<string, unknown>)[k] = body[k].trim();
      }
    }

    if (body.category_dirs && typeof body.category_dirs === 'object') {
      const cd = body.category_dirs;
      store.cfg.category_dirs = {
        movie: String(cd.movie || store.cfg.category_dirs.movie).trim(),
        tv: String(cd.tv || store.cfg.category_dirs.tv).trim(),
        anime: String(cd.anime || store.cfg.category_dirs.anime).trim(),
        documentary: String(cd.documentary || store.cfg.category_dirs.documentary).trim(),
      };
    }
    if (body.quality_ceiling_defaults && typeof body.quality_ceiling_defaults === 'object') {
      store.cfg.quality_ceiling_defaults = normalizeQualityCeilingDefaults({
        ...store.cfg.quality_ceiling_defaults,
        ...body.quality_ceiling_defaults,
      });
    }
    const ceilingsChanged =
      JSON.stringify(store.cfg.quality_ceiling_defaults) !== prevCeilingsJson ||
      store.cfg.done_upgrade_max_days !== prevDoneUpgradeMaxDays ||
      store.cfg.done_action !== prevDoneAction;
    if (ceilingsChanged) {
      store.recomputeAllDoneGraduations({ silent: false });
    }
    if (store.cfg.smart_polling_enable !== prevSmartPolling) {
      store.refreshAllSubscriptionPollingTiers();
    }

    if (typeof body.tmdb_api_key === 'string' && body.tmdb_api_key.trim()) {
      store.secrets.tmdb_api_key = body.tmdb_api_key.trim();
    }
    if (typeof body.emby_api_key === 'string' && body.emby_api_key.trim()) {
      store.secrets.emby_api_key = body.emby_api_key.trim();
    }
    if (typeof body.emby_standalone_password === 'string' && body.emby_standalone_password.trim()) {
      const rawPwd = body.emby_standalone_password.trim();
      if (rawPwd.length < 4 || rawPwd.length > 128) {
        res.status(400).json({ ok: false, msg: '独立 Emby 登录密码长度需在 4-128 位之间' });
        return;
      }
      store.secrets.emby_standalone_password_hash = hashStandalonePassword(rawPwd);
      // Invalidate old sessions when password changes
      store.saveStandaloneSessions([]);
    }
    if (typeof body.llm_api_key === 'string' && body.llm_api_key.trim()) {
      store.secrets.llm_api_key = body.llm_api_key.trim();
    }
    if (typeof body.llm_search_api_key === 'string' && body.llm_search_api_key.trim()) {
      store.secrets.llm_search_api_key = body.llm_search_api_key.trim();
    }
    if (typeof body.wecom_secret === 'string' && body.wecom_secret.trim()) {
      store.secrets.wecom_secret = body.wecom_secret.trim();
    }
    if (typeof body.ext_tokens === 'string' && body.ext_tokens.trim()) {
      store.secrets.ext_tokens = body.ext_tokens
        .split(',')
        .map((s: string) => s.trim())
        .filter(Boolean);
    }

    store.syncTmdbNetworkConfig();
    embyProxyManager.clearMediaCache();
    await reconcileEmbyProxy();
    store.addLog('INFO', '保存配置', '系统配置已持久化写入本地 SQLite 数据库');
    store.persist({ immediate: true });
    res.json({ ok: true, cfg: store.getSafeConfig() });
  });

  // Dedicated TMDB connectivity test (verifies API + poster reachability through optional TMDB-only proxy)
  app.post('/api/test/tmdb', async (req, res) => {
    const body = req.body || {};
    const apiKey =
      typeof body.tmdb_api_key === 'string' && body.tmdb_api_key.trim()
        ? body.tmdb_api_key.trim()
        : store.secrets.tmdb_api_key.trim();
    if (!apiKey) {
      res.status(400).json({ ok: false, msg: '请先填写或保存 TMDB API Key' });
      return;
    }

    const base = (typeof body.tmdb_base === 'string' && body.tmdb_base.trim()
      ? body.tmdb_base.trim()
      : store.cfg.tmdb_base || 'https://api.themoviedb.org/3'
    ).replace(/\/+$/, '');
    const baseChk = validateServiceUrl(base, { allowLan: true });
    if (!baseChk.ok) {
      res.status(400).json({ ok: false, msg: `TMDB 接口基址无效：${baseChk.reason}` });
      return;
    }

    let proxyUrl = store.cfg.tmdb_proxy || '';
    if (typeof body.tmdb_proxy === 'string') {
      const rawP = body.tmdb_proxy.trim();
      const maskedCur = maskProxyUrlForDisplay(store.cfg.tmdb_proxy || '');
      if (rawP === '') {
        proxyUrl = '';
      } else if (rawP !== maskedCur) {
        const pChk = validateTmdbProxyUrl(rawP);
        if (!pChk.ok) {
          res.status(400).json({ ok: false, msg: `TMDB 专用代理无效：${pChk.reason}` });
          return;
        }
        proxyUrl = pChk.normalized;
      }
    }

    const imgBaseRaw =
      typeof body.tmdb_image_base === 'string' && body.tmdb_image_base.trim()
        ? body.tmdb_image_base.trim()
        : store.cfg.tmdb_image_base || 'https://image.tmdb.org';
    const imgChk = validateTmdbImageBase(imgBaseRaw);
    if (!imgChk.ok) {
      res.status(400).json({ ok: false, msg: `TMDB 图片基址无效：${imgChk.reason}` });
      return;
    }

    const t0 = Date.now();
    try {
      const u = new URL(`${base}/search/tv`);
      u.searchParams.set('language', 'zh-CN');
      u.searchParams.set('query', '三体');
      u.searchParams.set('page', '1');
      const headers: Record<string, string> = { Accept: 'application/json' };
      if (apiKey.length > 60 && apiKey.includes('.')) {
        headers.Authorization = `Bearer ${apiKey}`;
      } else {
        u.searchParams.set('api_key', apiKey);
      }

      const apiResp = await tmdbFetch(u.toString(), { headers, timeoutMs: 10000 }, proxyUrl);
      const apiMs = Date.now() - t0;
      if (!apiResp.ok) {
        res.json({
          ok: false,
          latencyMs: apiMs,
          msg: `TMDB 接口返回 HTTP ${apiResp.status}${proxyUrl ? `（经代理 ${maskProxyUrlForDisplay(proxyUrl)}）` : ''}`,
        });
        return;
      }
      const json = (await apiResp.json().catch(() => null)) as {
        results?: Array<{ poster_path?: string }>;
      } | null;
      const results = json?.results || [];
      const samplePoster = results.find((r) => typeof r.poster_path === 'string' && r.poster_path)?.poster_path || '';

      let imgNote = '';
      if (samplePoster) {
        const imgUrl = buildTmdbImageUrl('w500', samplePoster, imgChk.normalized);
        try {
          const imgRes = await tmdbFetch(imgUrl, { method: 'HEAD', timeoutMs: 8000 }, proxyUrl);
          imgNote = imgRes.ok ? ' · 海报图床连通正常' : ` · 海报图床 HTTP ${imgRes.status}`;
        } catch (imgErr) {
          imgNote = ` · 海报图床不可达（${(imgErr as Error).message}）`;
        }
      }

      const proxyTag = proxyUrl ? `（仅 TMDB 走代理 ${maskProxyUrlForDisplay(proxyUrl)}）` : '（直连）';
      res.json({
        ok: true,
        latencyMs: apiMs,
        msg: `TMDB 接口连通成功 ${proxyTag} · 延迟 ${apiMs}ms · 命中 ${results.length} 条${imgNote}`,
      });
    } catch (err) {
      res.json({
        ok: false,
        latencyMs: Date.now() - t0,
        msg: `TMDB 连通失败：${(err as Error).message}`,
      });
    }
  });

  // Dedicated Mikan (蜜柑计划) connectivity test
  app.post('/api/test/mikan', async (req, res) => {
    const body = req.body || {};
    const baseUrl = (
      typeof body.mikan_base_url === 'string' && body.mikan_base_url.trim()
        ? body.mikan_base_url.trim()
        : store.cfg.mikan_base_url || MIKAN_DEFAULT_BASE_URL
    ).replace(/\/+$/, '');
    const baseChk = validateServiceUrl(baseUrl, { allowLan: true });
    if (!baseChk.ok) {
      res.status(400).json({ ok: false, msg: `Mikan 地址无效：${baseChk.reason}` });
      return;
    }

    let proxyUrl = store.cfg.mikan_proxy || '';
    if (typeof body.mikan_proxy === 'string') {
      const rawP = body.mikan_proxy.trim();
      const maskedCur = maskProxyUrlForDisplay(store.cfg.mikan_proxy || '');
      if (rawP === '') {
        proxyUrl = '';
      } else if (rawP !== maskedCur) {
        const pChk = validateTmdbProxyUrl(rawP);
        if (!pChk.ok) {
          res.status(400).json({ ok: false, msg: `Mikan 专用代理无效：${pChk.reason}` });
          return;
        }
        proxyUrl = pChk.normalized;
      }
    }

    const kw = typeof body.kw === 'string' && body.kw.trim() ? body.kw.trim() : '芙莉莲';
    const t0 = Date.now();
    const sr = await searchMikanReal({
      baseUrl,
      kw,
      limit: 10,
      proxyUrl,
      forceRefresh: true,
    });
    const ms = Date.now() - t0;
    const proxyTag = proxyUrl ? `（经代理 ${maskProxyUrlForDisplay(proxyUrl)}）` : '（直连）';
    if (!sr.ok) {
      res.json({
        ok: false,
        latencyMs: ms,
        msg: `Mikan 连通失败 ${proxyTag}：${sr.error}`,
      });
      return;
    }
    res.json({
      ok: true,
      latencyMs: ms,
      count: sr.items.length,
      msg: `Mikan RSS 连通成功 ${proxyTag} · 延迟 ${ms}ms · 搜索「${kw}」命中 ${sr.items.length} 条磁力`,
    });
  });
}
