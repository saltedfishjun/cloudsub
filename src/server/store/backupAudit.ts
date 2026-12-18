import fs from 'node:fs';
import type {
  DiagnosticCheckItem,
  FunctionalAuditAiScope,
  FunctionalAuditFinding,
  FunctionalAuditMode,
  FunctionalAuditState,
  LlmProfileMode,
  LlmSearchProvider,
  LibraryRectifyItem,
  MediaCategory,
  MediaRegion,
  MediaType,
  Subscription,
} from '../../types/cloudsub.ts';
import {
  buildReadOnlySelfCheckReport,
  FunctionalAuditManager,
  performWebSearchForAi,
  type ReadOnlySelfCheckReportResult,
} from '../functionalAudit.ts';
import {
  checkEmbyConnectionReal,
  extractTmdbEpisodeGroupId,
  get115RateLimitState,
  getAliRateLimitState,
  list115FilesReal,
  parseMikanBangumiIdInput,
  refreshAliTokenReal,
  searchTmdb,
  validateServiceUrl,
} from '../drivers.ts';
import { sanitizeSeasonMap } from '../rectifyCore.ts';
import { normalizeVirtualViewKeys } from '../embyVirtual.ts';
import { normalizeQualityCeilingDefaults } from '../../lib/qualityProfile.ts';
import { countStrmFiles } from '../strm.ts';
import {
  maskProxyUrlForDisplay,
  validateTmdbImageBase,
  validateTmdbProxyUrl,
} from '../tmdbHttp.ts';
import type { InternalConfig } from '../store.ts';
import type { CloudSubStore } from '../store.ts';
import { mountPrototypeMethods, nowSec } from './helpers.ts';

export interface BackupAuditStoreMethods {
  runSystemDiagnosticsReal(): Promise<{
    ok: boolean;
    checked_at: number;
    items: DiagnosticCheckItem[];
  }>;
  exportBackup(): {
    version: number;
    exported_at: string;
    cfg: InternalConfig;
    subs: Subscription[];
    wordsReplaceText: string;
  };
  restoreBackup(raw: unknown): { ok: boolean; restoredSubs: number; msg: string };
  getFunctionalAuditState(): FunctionalAuditState;
  startFunctionalAudit(opts: {
    mode?: FunctionalAuditMode;
    aiEnabled?: boolean;
    aiScope?: FunctionalAuditAiScope;
    profileOverride?: LlmProfileMode;
    allowTools?: boolean;
  }): { ok: boolean; msg: string; state: FunctionalAuditState };
  stopFunctionalAudit(): { ok: boolean; msg: string };
  ignoreFunctionalAuditFinding(
    findingId: string,
    ignored: boolean
  ): { ok: boolean; msg: string; finding?: FunctionalAuditFinding };
  resetFunctionalAuditWatermarks(): { ok: boolean; msg: string };
  queueFunctionalAuditFindingToRectify(params: {
    findingId: string;
    tmdbId?: number;
    mediaType?: MediaType;
    title?: string;
    year?: string;
  }): Promise<{ ok: boolean; msg: string; scanId?: string; item?: LibraryRectifyItem }>;
  testLlmWebSearchReal(query?: string): Promise<{
    ok: boolean;
    provider: LlmSearchProvider;
    msg: string;
    results: Array<{ title: string; snippet: string; url?: string }>;
  }>;
  buildReadOnlySelfCheckReportReal(opts: {
    focusKeyword?: string;
    includeDiagnostics?: boolean;
  }): Promise<ReadOnlySelfCheckReportResult>;
}

declare module '../store.ts' {
  interface CloudSubStore extends BackupAuditStoreMethods {}
}

export function applyBackupAuditMethods(Target: typeof CloudSubStore): void {
  class BackupAuditStoreMixin extends Target {
    async runSystemDiagnosticsReal(): Promise<{
      ok: boolean;
      checked_at: number;
      items: DiagnosticCheckItem[];
    }> {
      const timed = async (
        key: string,
        label: string,
        fn: () => Promise<{ status: DiagnosticCheckItem['status']; detail: string }>
      ): Promise<DiagnosticCheckItem> => {
        const t0 = Date.now();
        try {
          const r = await fn();
          return { key, label, status: r.status, detail: r.detail, latencyMs: Date.now() - t0 };
        } catch (err) {
          return {
            key,
            label,
            status: 'error',
            detail: (err as Error).message || '探测异常',
            latencyMs: Date.now() - t0,
          };
        }
      };

      const items = await Promise.all([
        timed('p115', '115 网盘凭据与接口', async () => {
          if (!this.secrets.cookie115.trim()) {
            return { status: 'unconfigured', detail: '尚未登录 115 网盘（请扫码或导入 Cookie）' };
          }
          const rl = get115RateLimitState();
          if (rl.backoffRemainingSec > 0) {
            return {
              status: 'warn',
              detail: `UID ${this.cfg.p115_uid_masked || '已登录'} · 当前处于风控退避窗口（剩余 ${rl.backoffRemainingSec}s）`,
            };
          }
          const probe = await list115FilesReal(this.secrets.cookie115, this.cfg.library_root_cid || '0', 1);
          if (!probe.ok) {
            return { status: 'error', detail: probe.error || '115 接口访问失败，请检查 Cookie 有效性' };
          }
          return {
            status: 'ok',
            detail: `会话有效（UID ${this.cfg.p115_uid_masked || '已验证'} · 通道 ${this.cfg.p115_login_app || 'manual'}）`,
          };
        }),

        timed('aliyun', '阿里云盘秒传通道', async () => {
          if (!this.secrets.ali_refresh_token.trim()) {
            return { status: 'unconfigured', detail: '未配置阿里云盘（可选，用于阿里→115 真秒传）' };
          }
          if (this.cfg.ali_auth_circuit_open) {
            return { status: 'error', detail: '认证熔断已开启，请重新扫码登录或点击重连阿里云盘' };
          }
          const aliRl = getAliRateLimitState();
          if (aliRl.backoffRemainingSec > 0) {
            return {
              status: 'warn',
              detail: `当前处于阿里云盘风控限流退避窗口（剩余 ${aliRl.backoffRemainingSec}s）`,
            };
          }
          const auth = await refreshAliTokenReal(this.secrets.ali_refresh_token, (newRt) => {
            this.secrets.ali_refresh_token = newRt;
            this.persist();
          });
          if (!auth.ok) {
            return { status: 'error', detail: auth.msg };
          }
          return { status: 'ok', detail: auth.msg };
        }),

        timed('tmdb', 'TMDB 元数据服务', async () => {
          if (!this.secrets.tmdb_api_key.trim()) {
            return { status: 'unconfigured', detail: '未配置 TMDB API Key（榜单/搜索将仅使用本地缓存）' };
          }
          const base = (this.cfg.tmdb_base || 'https://api.themoviedb.org/3').trim().replace(/\/+$/, '');
          const chk = validateServiceUrl(base, { allowLan: true });
          if (!chk.ok) return { status: 'error', detail: `TMDB 基址无效：${chk.reason}` };
          const sr = await searchTmdb({ base, apiKey: this.secrets.tmdb_api_key, kw: '三体', kind: 'tv' });
          const viaProxy = this.cfg.tmdb_proxy
            ? `（经专用代理 ${maskProxyUrlForDisplay(this.cfg.tmdb_proxy)}）`
            : '';
          if (!sr.ok) return { status: 'error', detail: `TMDB 请求失败${viaProxy}：${sr.error || '网络异常'}` };
          return { status: 'ok', detail: `TMDB 接口连通正常${viaProxy}（命中 ${sr.items.length} 条测试结果）` };
        }),

        timed('pansou', 'PanSou 搜源引擎', async () => {
          const base = (this.cfg.pansou_url || '').trim().replace(/\/+$/, '');
          if (!base) {
            return { status: 'unconfigured', detail: '未配置 PanSou 地址（自动搜源追更尚未启用）' };
          }
          const chk = validateServiceUrl(base, { allowLan: true });
          if (!chk.ok) return { status: 'error', detail: `PanSou 地址无效：${chk.reason}` };
          const res = await fetch(base, { method: 'GET', signal: AbortSignal.timeout(6000) });
          if (res.status >= 500) {
            return { status: 'warn', detail: `PanSou 服务响应 HTTP ${res.status}` };
          }
          return { status: 'ok', detail: `PanSou 服务可达（HTTP ${res.status}）` };
        }),

        timed('emby', 'Emby 媒体库直读', async () => {
          if (!this.cfg.emby_url.trim() || !this.secrets.emby_api_key.trim()) {
            return { status: 'unconfigured', detail: '未配置 Emby 地址或 API Key' };
          }
          const probe = await checkEmbyConnectionReal({
            embyUrl: this.cfg.emby_url,
            apiKey: this.secrets.emby_api_key,
          });
          return { status: probe.ok ? 'ok' : 'error', detail: probe.msg };
        }),

        timed('strm', 'STRM 本地目录与 302', async () => {
          if (!this.cfg.strm_enable) {
            return { status: 'warn', detail: 'STRM 自动生成已关闭' };
          }
          const dir = (this.cfg.strm_dir || '').trim();
          if (!dir) return { status: 'error', detail: 'STRM 输出目录为空' };
          fs.mkdirSync(dir, { recursive: true });
          fs.accessSync(dir, fs.constants.W_OK);
          const cnt = countStrmFiles(dir);
          return {
            status: 'ok',
            detail: `目录可写（当前 ${cnt} 个 .strm · 模式 ${this.cfg.strm_redirect_mode || '302'}）`,
          };
        }),

        timed('wecom', '企业微信告警推送', async () => {
          if (!this.cfg.wecom_corpid.trim() || !this.secrets.wecom_secret.trim()) {
            return { status: 'unconfigured', detail: '未配置企业微信通知（可选）' };
          }
          const chk = validateServiceUrl(this.cfg.wecom_proxy || 'https://qyapi.weixin.qq.com', {
            allowLan: true,
          });
          if (!chk.ok) return { status: 'error', detail: `企微代理地址无效：${chk.reason}` };
          return {
            status: 'ok',
            detail: `已配置（AgentId ${this.cfg.wecom_agentid || '—'} · 接收人 ${this.cfg.wecom_touser || '@all'}）`,
          };
        }),
      ]);

      const ok = items.every((it) => it.status !== 'error');
      return { ok, checked_at: nowSec(), items };
    }

    exportBackup(): {
      version: number;
      exported_at: string;
      cfg: InternalConfig;
      subs: Subscription[];
      wordsReplaceText: string;
    } {
      // Strictly sanitized backup: NEVER exports secrets, cookies, API keys, or tokens,
      // and ALWAYS forces destructive cloud deletion off for safe cross-machine restore.
      return {
        version: 1,
        exported_at: new Date().toISOString(),
        cfg: {
          ...this.cfg,
          strm_delete_cloud_on_missing: false,
          category_dirs: { ...this.cfg.category_dirs },
        },
        subs: this.subs.map((s) => ({
          ...s,
          genres: [...s.genres],
          extra_list: [...s.extra_list],
          season_map: s.season_map ? s.season_map.map((m) => ({ ...m })) : undefined,
        })),
        wordsReplaceText: this.wordsReplaceText,
      };
    }

    restoreBackup(raw: unknown): { ok: boolean; restoredSubs: number; msg: string } {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        return { ok: false, restoredSubs: 0, msg: '备份文件格式无效：根节点必须是 JSON 对象' };
      }
      const payload = raw as Record<string, unknown>;
      if (payload.version !== 1) {
        return { ok: false, restoredSubs: 0, msg: '不支持的备份版本号（仅支持 version=1）' };
      }

      // Validate URLs in cfg before applying anything
      const incomingCfg =
        payload.cfg && typeof payload.cfg === 'object' && !Array.isArray(payload.cfg)
          ? (payload.cfg as Record<string, unknown>)
          : null;

      if (incomingCfg) {
        for (const lanUrlField of [
          'emby_url',
          'tmdb_base',
          'pansou_url',
          'mikan_base_url',
          'llm_base',
          'wecom_proxy',
          'strm_base_url',
        ] as const) {
          const val = incomingCfg[lanUrlField];
          if (typeof val === 'string' && val.trim() !== '') {
            const chk = validateServiceUrl(val.trim(), { allowLan: true });
            if (!chk.ok) {
              return { ok: false, restoredSubs: 0, msg: `备份中 ${lanUrlField} 无效：${chk.reason}` };
            }
          }
        }
        if (typeof incomingCfg.public_url === 'string' && incomingCfg.public_url.trim() !== '') {
          const chk = validateServiceUrl(incomingCfg.public_url.trim(), { allowLan: false });
          if (!chk.ok) {
            return { ok: false, restoredSubs: 0, msg: `备份中 public_url 无效：${chk.reason}` };
          }
        }

        if (typeof incomingCfg.tmdb_proxy === 'string' && incomingCfg.tmdb_proxy.trim() !== '') {
          const chk = validateTmdbProxyUrl(incomingCfg.tmdb_proxy.trim());
          if (!chk.ok) {
            return { ok: false, restoredSubs: 0, msg: `备份中 tmdb_proxy 无效：${chk.reason}` };
          }
        }
        if (typeof incomingCfg.mikan_proxy === 'string' && incomingCfg.mikan_proxy.trim() !== '') {
          const chk = validateTmdbProxyUrl(incomingCfg.mikan_proxy.trim());
          if (!chk.ok) {
            return { ok: false, restoredSubs: 0, msg: `备份中 mikan_proxy 无效：${chk.reason}` };
          }
        }
        if (typeof incomingCfg.tmdb_image_base === 'string' && incomingCfg.tmdb_image_base.trim() !== '') {
          const chk = validateTmdbImageBase(incomingCfg.tmdb_image_base.trim());
          if (!chk.ok) {
            return { ok: false, restoredSubs: 0, msg: `备份中 tmdb_image_base 无效：${chk.reason}` };
          }
        }

        const numKeys = [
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
          'job_cloud_scan_hours',
          'job_ai_review_min',
          'job_lookback_min',
          'cover_auto_hours',
          'mikan_max_results',
          'mikan_html_timeout_sec',
        ] as const;
        for (const k of numKeys) {
          if (incomingCfg[k] !== undefined && Number.isFinite(Number(incomingCfg[k]))) {
            (this.cfg as unknown as Record<string, unknown>)[k] = Number(incomingCfg[k]);
          }
        }

        const boolKeys = [
          'auto_transfer',
          'smart_polling_enable',
          'poll_dedup_episode_per_run',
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
          'llm_web_search_enable',
          'mikan_enable',
        ] as const;
        for (const k of boolKeys) {
          if (typeof incomingCfg[k] === 'boolean') {
            (this.cfg as unknown as Record<string, unknown>)[k] = incomingCfg[k];
          }
        }
        if (
          incomingCfg.cover_auto_sort === 'random' ||
          incomingCfg.cover_auto_sort === 'latest' ||
          incomingCfg.cover_auto_sort === 'rating'
        ) {
          this.cfg.cover_auto_sort = incomingCfg.cover_auto_sort;
        }
        // Safety guardrail: restoring a backup NEVER enables destructive cloud deletion automatically
        this.cfg.strm_delete_cloud_on_missing = false;

        if (incomingCfg.quality_ceiling_defaults && typeof incomingCfg.quality_ceiling_defaults === 'object') {
          this.cfg.quality_ceiling_defaults = normalizeQualityCeilingDefaults(incomingCfg.quality_ceiling_defaults);
        }
        if (Array.isArray(incomingCfg.instant_virtual_libs)) {
          this.cfg.instant_virtual_libs = normalizeVirtualViewKeys(incomingCfg.instant_virtual_libs);
        }
        if (Array.isArray(incomingCfg.cloud_scan_extra_roots)) {
          this.cfg.cloud_scan_extra_roots = incomingCfg.cloud_scan_extra_roots
            .filter((r) => r && typeof r.cid === 'string' && r.cid.trim())
            .slice(0, 20)
            .map((r) => ({
              cid: r.cid.trim(),
              name: String(r.name || r.cid).trim().slice(0, 80),
              category:
                r.category === '电影' ||
                r.category === '剧集' ||
                r.category === '动漫' ||
                r.category === '纪录片'
                  ? r.category
                  : undefined,
            }));
        }
        if (
          incomingCfg.instant_virtual_source === 'douban' ||
          incomingCfg.instant_virtual_source === 'hybrid' ||
          incomingCfg.instant_virtual_source === 'tmdb'
        ) {
          this.cfg.instant_virtual_source = incomingCfg.instant_virtual_source;
        }
        const rawIncomingMode = String((incomingCfg as { emby_server_mode?: string }).emby_server_mode || '');
        if (rawIncomingMode === 'proxy' || rawIncomingMode === 'standalone' || rawIncomingMode === 'pure_standalone') {
          this.cfg.emby_server_mode = rawIncomingMode === 'proxy' ? 'proxy' : 'pure_standalone';
        }
        if (incomingCfg.poster_delivery_mode === 'smart_302' || incomingCfg.poster_delivery_mode === 'proxy_cache') {
          this.cfg.poster_delivery_mode = incomingCfg.poster_delivery_mode;
        }
        if (
          incomingCfg.strm_nfo_mode === 'off' ||
          incomingCfg.strm_nfo_mode === 'episode_group_only' ||
          incomingCfg.strm_nfo_mode === 'all'
        ) {
          this.cfg.strm_nfo_mode = incomingCfg.strm_nfo_mode;
        }

        const strKeys = [
          'cdir_cid',
          'cdir_path',
          'library_root_cid',
          'library_root_path',
          'ali_parent_id',
          'ali_path',
          'emby_url',
          'emby_standalone_server_name',
          'emby_standalone_username',
          'instant_search_prefix',
          'instant_temp_subdir',
          'strm_dir',
          'strm_base_url',
          'tmdb_base',
          'tmdb_proxy',
          'tmdb_image_base',
          'pansou_url',
          'mikan_base_url',
          'mikan_proxy',
          'mikan_preferred_subgroups',
          'exclude_words',
          'noise_words',
          'cloud_scan_exclude_dirs',
          'llm_base',
          'llm_model',
          'llm_search_url',
          'wecom_corpid',
          'wecom_agentid',
          'wecom_touser',
          'wecom_proxy',
          'public_url',
          'job_daily_at',
          'checkin_115_at',
        ] as const;
        for (const k of strKeys) {
          if (typeof incomingCfg[k] === 'string') {
            (this.cfg as unknown as Record<string, unknown>)[k] = incomingCfg[k].trim();
          }
        }
        this.syncTmdbNetworkConfig();

        if (
          incomingCfg.done_action === 'keep' ||
          incomingCfg.done_action === 'stop' ||
          incomingCfg.done_action === 'remove'
        ) {
          this.cfg.done_action = incomingCfg.done_action;
        }
        if (incomingCfg.strm_redirect_mode === '302' || incomingCfg.strm_redirect_mode === 'proxy') {
          this.cfg.strm_redirect_mode = incomingCfg.strm_redirect_mode;
        }
        if (
          incomingCfg.wecom_style === 'news' ||
          incomingCfg.wecom_style === 'mpnews' ||
          incomingCfg.wecom_style === 'textcard' ||
          incomingCfg.wecom_style === 'text'
        ) {
          this.cfg.wecom_style = incomingCfg.wecom_style;
        }
        if (
          incomingCfg.category_dirs &&
          typeof incomingCfg.category_dirs === 'object' &&
          !Array.isArray(incomingCfg.category_dirs)
        ) {
          const cd = incomingCfg.category_dirs as Record<string, unknown>;
          this.cfg.category_dirs = {
            movie: String(cd.movie || this.cfg.category_dirs.movie).trim(),
            tv: String(cd.tv || this.cfg.category_dirs.tv).trim(),
            anime: String(cd.anime || this.cfg.category_dirs.anime).trim(),
            documentary: String(cd.documentary || this.cfg.category_dirs.documentary).trim(),
          };
        }
      }

      let restoredSubs = 0;
      if (Array.isArray(payload.subs)) {
        if (payload.subs.length > 500) {
          return { ok: false, restoredSubs: 0, msg: '订阅数量超过上限（最多 500 条）' };
        }
        const sanitizedSubs: Subscription[] = [];
        const usedIds = new Set<number>();
        let maxSeen = 0;
        for (const rawSub of payload.subs) {
          if (!rawSub || typeof rawSub !== 'object') continue;
          const s = rawSub as Record<string, unknown>;
          const tmdbId = Number(s.tmdb_id || 0);
          const title = String(s.official || s.title || '').trim();
          if (!tmdbId || !title) continue;
          const mediaType = s.media_type === 'movie' ? 'movie' : 'tv';
          const status =
            s.status === 'paused' || s.status === 'done' || s.status === 'active' ? s.status : 'active';
          const region =
            s.region === '华语' || s.region === '日韩' || s.region === '欧美' || s.region === '其他'
              ? s.region
              : '其他';
          const categoryOverride =
            s.category_override === '' ||
            s.category_override === '电影' ||
            s.category_override === '剧集' ||
            s.category_override === '动漫' ||
            s.category_override === '纪录片'
              ? (s.category_override as MediaCategory | '')
              : '';

          const candidateId = Number(s.id);
          const id =
            Number.isSafeInteger(candidateId) && candidateId > 0 && !usedIds.has(candidateId)
              ? candidateId
              : maxSeen + 1;
          usedIds.add(id);
          maxSeen = Math.max(maxSeen, id);

          sanitizedSubs.push({
            id,
            tmdb_id: tmdbId,
            media_type: mediaType,
            title,
            official: title,
            year: String(s.year || '').slice(0, 8),
            poster: typeof s.poster === 'string' && /^(\/|https?:\/\/)/.test(s.poster) ? s.poster : '',
            overview: String(s.overview || '').slice(0, 600),
            genres: Array.isArray(s.genres) ? s.genres.map(String).slice(0, 8) : [],
            region,
            category_override: categoryOverride,
            status,
            state:
              s.state === 'complete' ||
              s.state === 'waiting_upgrade' ||
              s.state === 'need_fix' ||
              s.state === 'tracking'
                ? s.state
                : status === 'done'
                  ? 'complete'
                  : 'tracking',
            state_detail: String(s.state_detail || '').slice(0, 100),
            alias: String(s.alias || '').slice(0, 200),
            include_words: String(s.include_words || '').slice(0, 200),
            exclude_words: String(s.exclude_words || '').slice(0, 200),
            year_strict: Boolean(s.year_strict),
            total_eps: Math.max(0, Number(s.total_eps || (mediaType === 'movie' ? 1 : 0))),
            aired_eps:
              typeof s.aired_eps === 'number' && Number.isFinite(s.aired_eps) && s.aired_eps >= 0
                ? Math.floor(s.aired_eps)
                : undefined,
            have_eps: Math.max(0, Number(s.have_eps || 0)),
            missing_eps: Math.max(0, Number(s.missing_eps || 0)),
            special_eps: Math.max(0, Number(s.special_eps || 0)),
            extra_list: Array.isArray(s.extra_list) ? s.extra_list.map(String).slice(0, 20) : [],
            season_map: sanitizeSeasonMap(s.season_map),
            tmdb_episode_group_id:
              typeof s.tmdb_episode_group_id === 'string' && s.tmdb_episode_group_id.trim()
                ? extractTmdbEpisodeGroupId(s.tmdb_episode_group_id) || undefined
                : undefined,
            tmdb_episode_group_name:
              typeof s.tmdb_episode_group_name === 'string' && s.tmdb_episode_group_name.trim()
                ? s.tmdb_episode_group_name.trim().slice(0, 120)
                : undefined,
            mikan_bangumi_id:
              typeof s.mikan_bangumi_id === 'string' && s.mikan_bangumi_id.trim()
                ? parseMikanBangumiIdInput(s.mikan_bangumi_id) || undefined
                : undefined,
            mikan_bangumi_title:
              typeof s.mikan_bangumi_title === 'string' && s.mikan_bangumi_title.trim()
                ? s.mikan_bangumi_title.trim().slice(0, 120)
                : undefined,
            mikan_subgroup_ids:
              typeof s.mikan_subgroup_ids === 'string' && s.mikan_subgroup_ids.trim()
                ? s.mikan_subgroup_ids
                    .split(/[,，\s]+/)
                    .map((x) => x.trim())
                    .filter((x) => /^\d{1,8}$/.test(x))
                    .join(',') || undefined
                : undefined,
            mikan_subgroup_names:
              typeof s.mikan_subgroup_names === 'string' && s.mikan_subgroup_names.trim()
                ? s.mikan_subgroup_names.trim().slice(0, 240)
                : undefined,
            mikan_subgroup_mode:
              s.mikan_subgroup_mode === 'only'
                ? 'only'
                : s.mikan_subgroup_mode === 'prefer'
                  ? 'prefer'
                  : undefined,
            tmdb_status: typeof s.tmdb_status === 'string' ? s.tmdb_status.slice(0, 40) : undefined,
            skip_rounds: Math.max(0, Number(s.skip_rounds || 0)),
            miss_rounds: Math.max(0, Number(s.miss_rounds || 0)),
            py: String(s.py || title.toLowerCase()),
            pyi: String(s.pyi || title.slice(0, 4).toLowerCase()),
            created_at: Number(s.created_at) || nowSec(),
            last_poll_at: Number(s.last_poll_at) || nowSec(),
          });
        }
        this.subs = sanitizedSubs;
        const activeRestoredIds = new Set(
          this.subs.filter((s) => s.status === 'active').map((s) => s.id)
        );
        this.suspects = this.suspects.filter((sp) => activeRestoredIds.has(sp.sub_id));
        restoredSubs = sanitizedSubs.length;
      }

      if (typeof payload.wordsReplaceText === 'string') {
        this.wordsReplaceText = payload.wordsReplaceText.slice(0, 64_000);
      }

      this.syncSequenceCounters();
      const msg = `备份恢复成功：已导入配置、纠偏表及 ${restoredSubs} 条订阅（云盘 Cookie 与密钥保持现状未覆盖）`;
      this.addLog('INFO', '恢复备份', msg);
      this.persist({ immediate: true });
      return { ok: true, restoredSubs, msg };
    }

    private getFunctionalAuditManager(): FunctionalAuditManager {
      if (!this.functionalAuditMgr) {
        this.functionalAuditMgr = new FunctionalAuditManager({
          db: this.db,
          getServerMode: () => (this.cfg.emby_server_mode === 'pure_standalone' ? 'pure_standalone' : 'proxy'),
          getLibraryItems: () => this.library,
          getSubs: () => this.subs,
          getLlmConfig: () => ({
            base: this.cfg.llm_base || '',
            model: this.cfg.llm_model || '',
            apiKey: this.secrets.llm_api_key || '',
            profileMode: this.cfg.llm_profile_mode || 'auto',
            webSearchEnable: this.cfg.llm_web_search_enable !== false,
            searchProvider: this.cfg.llm_search_provider || 'builtin',
            searchUrl: this.cfg.llm_search_url || '',
            searchApiKey: this.secrets.llm_search_api_key || '',
          }),
          getTmdbConfig: () => ({
            base: this.cfg.tmdb_base || 'https://api.themoviedb.org/3',
            apiKey: this.secrets.tmdb_api_key || '',
            proxy: this.cfg.tmdb_proxy || '',
          }),
          predictRectifyTarget: (meta) => {
            const pred = this.buildRectifyCandidatePrediction({
              tmdbId: meta.tmdbId,
              mediaType: meta.mediaType,
              title: meta.title,
              year: meta.year || '',
              genres: meta.genres,
              region: (meta.region as MediaRegion | undefined) || '其他',
            });
            const libRootSegs = (this.cfg.library_root_path || '/媒体库')
              .split('/')
              .map((s) => s.trim())
              .filter(Boolean);
            return {
              predictedCategory: pred.predictedCategory,
              predictedCategoryFolder: pred.predictedCategoryFolder,
              predictedSubCategory: pred.predictedSubCategory,
              canonicalShowDir: pred.canonicalShowDir,
              targetPath: `/${[
                ...libRootSegs,
                pred.predictedCategoryFolder,
                pred.predictedSubCategory,
                pred.canonicalShowDir,
              ].join('/')}`,
            };
          },
          addLog: (level, stage, msg) => {
            this.addLog(level, stage, msg);
            this.persist();
          },
        });
      }
      return this.functionalAuditMgr;
    }

    getFunctionalAuditState(): FunctionalAuditState {
      return this.getFunctionalAuditManager().getState();
    }

    startFunctionalAudit(opts: {
      mode?: FunctionalAuditMode;
      aiEnabled?: boolean;
      aiScope?: FunctionalAuditAiScope;
      profileOverride?: LlmProfileMode;
      allowTools?: boolean;
    }): { ok: boolean; msg: string; state: FunctionalAuditState } {
      return this.getFunctionalAuditManager().start(opts);
    }

    stopFunctionalAudit(): { ok: boolean; msg: string } {
      return this.getFunctionalAuditManager().stop();
    }

    ignoreFunctionalAuditFinding(
      findingId: string,
      ignored: boolean
    ): { ok: boolean; msg: string; finding?: FunctionalAuditFinding } {
      return this.getFunctionalAuditManager().ignoreFinding(findingId, ignored);
    }

    resetFunctionalAuditWatermarks(): { ok: boolean; msg: string } {
      return this.getFunctionalAuditManager().resetWatermarks();
    }

    async queueFunctionalAuditFindingToRectify(params: {
      findingId: string;
      tmdbId?: number;
      mediaType?: MediaType;
      title?: string;
      year?: string;
    }): Promise<{ ok: boolean; msg: string; scanId?: string; item?: LibraryRectifyItem }> {
      const mgr = this.getFunctionalAuditManager();
      const state = mgr.getState();
      const hit = state.findings.find((f) => f.id === params.findingId);
      if (!hit) return { ok: false, msg: '未找到对应自检异常记录' };

      const tmdbId = Number(params.tmdbId || hit.recommendation?.tmdbId || 0);
      const mediaType: MediaType =
        params.mediaType === 'movie' || params.mediaType === 'tv'
          ? params.mediaType
          : hit.recommendation?.mediaType || 'tv';
      const title = String(params.title || hit.recommendation?.title || '').trim();
      const year = String(params.year || hit.recommendation?.year || '').trim();

      if (!tmdbId && !title) {
        return { ok: false, msg: '该条异常暂无已核验的推荐片名，请点击「手动选片」指定目标影视' };
      }

      const scope: 'cloud_115' | 'local_strm' = hit.folderCid ? 'cloud_115' : 'local_strm';
      const folderPath =
        scope === 'cloud_115'
          ? hit.currentPath
          : hit.currentPath.replace(/^\/+/, '');

      const res = await this.addManualLibraryRectifyItem({
        scope,
        folderCid: hit.folderCid,
        folderPath,
        tmdbId,
        mediaType,
        title,
        year,
        findingId: hit.id,
        findingEntityKey: hit.entityKey,
      });
      if (!res.ok) {
        return { ok: false, msg: res.msg };
      }
      mgr.markFindingQueued(hit.id);
      return {
        ok: true,
        msg: `已将「${hit.title}」推入${scope === 'cloud_115' ? ' 115 云端' : '本地 STRM '}矫正清单，请前往「入库与矫正」核对后执行`,
        scanId: res.scanId,
        item: res.item,
      };
    }

    async testLlmWebSearchReal(query?: string): Promise<{
      ok: boolean;
      provider: LlmSearchProvider;
      msg: string;
      results: Array<{ title: string; snippet: string; url?: string }>;
    }> {
      const q = String(query || '海贼王 航海王 1999').trim();
      const res = await performWebSearchForAi({
        query: q,
        provider: this.cfg.llm_search_provider || 'builtin',
        searchUrl: this.cfg.llm_search_url || '',
        apiKey: this.secrets.llm_search_api_key || '',
      });
      this.addLog(res.ok ? 'INFO' : 'WARN', 'AI 联网自检', `[${res.provider}] ${res.msg}`);
      this.persist();
      return res;
    }

    async buildReadOnlySelfCheckReportReal(opts: {
      focusKeyword?: string;
      includeDiagnostics?: boolean;
    }): Promise<ReadOnlySelfCheckReportResult> {
      const diagnostics = opts.includeDiagnostics
        ? (await this.runSystemDiagnosticsReal().catch(() => ({ ok: false, checked_at: 0, items: [] }))).items
        : undefined;
      const ruleLines = (this.wordsReplaceText || '')
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter((l) => l && !l.startsWith('#') && (l.includes('=>') || l.includes('='))).length;

      return buildReadOnlySelfCheckReport({
        cfg: this.getSafeConfig(),
        auditState: this.getFunctionalAuditState(),
        diagnostics,
        subs: this.subs,
        library: this.library,
        pending: this.pending,
        suspects: this.suspects,
        jobs: this.jobs,
        logs: this.logs,
        cloud115Folders: this.db.listCloud115FoldersForAudit(),
        wordsReplaceRuleCount: ruleLines,
        focusKeyword: opts.focusKeyword,
      });
    }
  }
  mountPrototypeMethods(Target, BackupAuditStoreMixin);
}
