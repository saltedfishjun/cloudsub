import crypto from 'node:crypto';
import path from 'node:path';
import type {
  ArchiveLedgerEntry,
  AuditFinding,
  CategoryDirConfig,
  CloudDirItem,
  CloudEnrichJobState,
  CloudMediaTitle,
  CloudScanExtraRoot,
  CloudScanReport,
  DeadMagnetRecord,
  EmbyCoverPosterSort,
  EmbyServerMode,
  FoundRecord,
  IngestedItem,
  InstantIngestTask,
  JobStatusItem,
  LibraryItem,
  LlmProfileMode,
  LlmSearchProvider,
  LogEntry,
  LogLevel,
  OfflineDownloadTask,
  PanSouItem,
  PendingItem,
  PosterDeliveryMode,
  QualityCeilingDefaults,
  RankingItem,
  SafeConfig,
  StandaloneWatchState,
  StrmNfoJobState,
  StrmNfoMode,
  Subscription,
  SuspectItem,
  VirtualLibSourceMode,
  VirtualViewKey,
  WecomMsgStyle,
} from '../types/cloudsub.ts';
import { ROUND5_CONFIG_DEFAULTS, ROUND6_CONFIG_DEFAULTS } from '../types/cloudsub.ts';
import type { DiscoveredLocalStrmShow } from './strmNfoScraper.ts';
import { CloudSubDatabase, type IdCounters } from './db.ts';
import type { FunctionalAuditManager } from './functionalAudit.ts';
import type { StandaloneSessionRecord } from './embyStandalone.ts';
import {
  extractMagnetInfoHash,
  isValidMagnetUrl,
  MIKAN_DEFAULT_BASE_URL,
  MIKAN_DEFAULT_HTML_TIMEOUT_SEC,
  MIKAN_DEFAULT_MAX_RESULTS,
  MIKAN_MAX_HTML_TIMEOUT_SEC,
  MIKAN_MAX_RESULTS_CAP,
  MIKAN_MIN_HTML_TIMEOUT_SEC,
  registerCloud115IndexBackend,
  set115AlertHook,
  setAliAlertHook,
  validateServiceUrl,
  validateServiceUrlAsync,
} from './drivers.ts';
import { inferSmartRegion } from './matcher.ts';
import type { LibraryRectifyService } from './libraryRectifyService.ts';
import { embyProxyManager } from './embyProxy.ts';
import {
  DEFAULT_VIRTUAL_VIEW_KEYS,
  normalizeVirtualViewKeys,
  type VirtualPlayOutcome,
} from './embyVirtual.ts';
import {
  DEFAULT_QUALITY_CEILING_DEFAULTS,
  normalizeQualityCeilingDefaults,
} from '../lib/qualityProfile.ts';
import { countStrmFiles } from './strm.ts';
import { maskProxyUrlForDisplay, setTmdbNetworkConfig } from './tmdbHttp.ts';
import { sendWecomRichReal, type WecomRichNotice } from './wecom.ts';
import { nowSec } from './store/helpers.ts';
import { applySchedulerMethods } from './store/scheduler.ts';
import { applyLibraryMethods } from './store/library.ts';
import { applyBackupAuditMethods } from './store/backupAudit.ts';
import { applyStrmNfoMethods } from './store/strmNfo.ts';
import { applyStandaloneMethods } from './store/standalone.ts';
import { applyInstantMethods } from './store/instant.ts';
import { applyVirtualPlayMethods } from './store/virtualPlay.ts';
import { applyTransferMethods } from './store/transfer.ts';
import { applySubscriptionMethods, type ScheduleWarmBatchResult } from './store/subscription.ts';
import { applyPendingMethods } from './store/pending.ts';
import { applySubscriptionPollMethods } from './store/subscriptionPoll.ts';

interface InternalSecrets {
  tmdb_api_key: string;
  emby_api_key: string;
  llm_api_key: string;
  llm_search_api_key: string;
  wecom_secret: string;
  cookie115: string;
  ali_refresh_token: string;
  ext_tokens: string[];
  strm_secret: string;
  emby_standalone_password_hash: string;
}

export interface InternalConfig {
  poll_interval_min: number;
  smart_polling_enable: boolean;
  poll_max_shares_per_run: number;
  poll_max_offline_per_run: number;
  poll_max_pending_per_run: number;
  poll_dedup_episode_per_run: boolean;
  offline_dead_timeout_sec: number;
  dead_magnet_ttl_days: number;
  min_score: number;
  auto_transfer: boolean;
  done_action: 'stop' | 'remove' | 'keep';
  done_poll_hours: number;
  done_upgrade_max_days: number;
  quality_ceiling_defaults: QualityCeilingDefaults;
  upgrade_reject_above_ceiling_remux: boolean;
  cdir_cid: string;
  cdir_path: string;
  library_root_cid: string;
  library_root_path: string;
  category_dirs: CategoryDirConfig;
  ali_parent_id: string;
  ali_path: string;
  ali_temp_keep_hours: number;
  clean_115_days: number;
  clean_ali_days: number;
  lib_check: boolean;
  emby_truth: boolean;
  emby_auto_refresh: boolean;
  emby_url: string;
  emby_server_mode: EmbyServerMode;
  emby_proxy_enable: boolean;
  emby_proxy_port: number;
  emby_standalone_server_name: string;
  emby_standalone_username: string;
  poster_delivery_mode: PosterDeliveryMode;
  instant_enable: boolean;
  instant_search_prefix: string;
  instant_search_delay_sec: number;
  instant_temp_subdir: string;
  instant_temp_ttl_hours: number;
  instant_auto_subscribe: boolean;
  instant_virtual_libs_enable: boolean;
  instant_virtual_source: VirtualLibSourceMode;
  instant_virtual_libs: VirtualViewKey[];
  instant_virtual_lib_size: number;
  instant_virtual_refresh_hours: number;
  instant_hide_in_library: boolean;
  instant_unfav_protect_manual: boolean;
  instant_watch_promote_min: number;
  instant_watch_promote_pct: number;
  instant_no_source_auto_sub: boolean;
  strm_enable: boolean;
  strm_dir: string;
  strm_base_url: string;
  strm_redirect_mode: '302' | 'proxy';
  strm_cache_min: number;
  strm_prune_orphans: boolean;
  strm_sync_subtitles: boolean;
  strm_delete_cloud_on_missing: boolean;
  strm_nfo_mode: StrmNfoMode;
  strm_nfo_download_images: boolean;
  strm_nfo_lockdata: boolean;
  strm_nfo_overwrite: boolean;
  upgrade_delete_old: boolean;
  tmdb_base: string;
  tmdb_proxy: string;
  tmdb_image_base: string;
  pansou_url: string;
  mikan_enable: boolean;
  mikan_base_url: string;
  mikan_max_results: number;
  mikan_html_timeout_sec: number;
  mikan_proxy: string;
  mikan_preferred_subgroups: string;
  exclude_words: string;
  noise_words: string;
  llm_base: string;
  llm_model: string;
  llm_profile_mode: LlmProfileMode;
  llm_web_search_enable: boolean;
  llm_search_provider: LlmSearchProvider;
  llm_search_url: string;
  wecom_corpid: string;
  wecom_agentid: string;
  wecom_touser: string;
  wecom_proxy: string;
  wecom_style: WecomMsgStyle;
  public_url: string;
  jobs_enable: boolean;
  job_watchdog_min: number;
  job_skipwatch_min: number;
  job_audit_min: number;
  job_clean_empty_min: number;
  job_emby_sync_min: number;
  job_strm_sync_hours: number;
  job_cloud_scan_hours: number;
  cloud_auto_enrich: boolean;
  cloud_scan_extra_roots: CloudScanExtraRoot[];
  cloud_scan_exclude_dirs: string;
  cloud_scan_read_nfo: boolean;
  job_daily_at: string;
  daily_report_last_date: string;
  job_ai_review_min: number;
  job_lookback_min: number;
  cover_auto_enable: boolean;
  cover_auto_hours: number;
  cover_auto_sort: EmbyCoverPosterSort;
  cover_auto_last_at: number;
  cover_auto_last_msg: string;
  p115_login_app: string;
  p115_uid_masked: string;
  checkin_115_enable: boolean;
  checkin_115_at: string;
  checkin_115_last_date: string;
  checkin_115_last_msg: string;
  ali_auth_circuit_open: boolean;
  special_merge_to_tv_s00: boolean;
  strm_auto_clean_out_of_range: boolean;
  strm_dead_check_enable: boolean;
  job_strm_cloud_reconcile_hours: number;
  staging_scan_max_videos: number;
  staging_offline_owner_first: boolean;
  staging_clean_small_ad_videos: boolean;
  staging_reconcile_verify_presence: boolean;
  offline_selective_download: boolean;
}

const POSTER_XIANXIA = '/src/assets/images/poster_xianxia_chronicle_1795964345344.jpg';
const POSTER_SCIFI = '/src/assets/images/poster_scifi_odyssey_1795964345708.jpg';
const POSTER_NOIR = '/src/assets/images/poster_noir_detective_1795964346439.jpg';
const POSTER_DYNASTY = '/src/assets/images/poster_historical_dynasty_1795964349659.jpg';
const POSTER_ALPINE = '/src/assets/images/poster_alpine_thriller_1795964349307.jpg';
const POSTER_FANTASY = '/src/assets/images/poster_fantasy_journey_1795964350079.jpg';

export function isSafeExternalUrl(rawUrl: string): { ok: boolean; reason?: string } {
  return validateServiceUrl(rawUrl, { allowLan: false });
}

export async function isSafeExternalUrlAsync(rawUrl: string): Promise<{ ok: boolean; reason?: string }> {
  return validateServiceUrlAsync(rawUrl, { allowLan: false });
}

export class CloudSubStore {
  cfg: InternalConfig;
  secrets: InternalSecrets;
  rankings: RankingItem[];
  subs: Subscription[];
  pending: PendingItem[];
  suspects: SuspectItem[];
  found: FoundRecord[];
  library: LibraryItem[];
  ingested: IngestedItem[];
  logs: LogEntry[];
  jobs: JobStatusItem[];
  archiveLedger: ArchiveLedgerEntry[];
  instantTasks: InstantIngestTask[] = [];
  offlineTasks: OfflineDownloadTask[] = [];
  stagingScanCursor = '';
  wordsReplaceText: string;
  pushFail: string;
  auditFindings: AuditFinding[];
  readonly db: CloudSubDatabase;

  protected nextSubId = 10;
  protected nextFoundId = 100;
  private nextLogId = 200;
  protected nextLedgerId = 30;
  protected nextIngestId = 40;
  protected nextPendingId = 20;
  protected nextInstantId = 1;
  protected nextOfflineTaskId = 1;

  // Virtual 115 & Aliyun directory trees (no ttd staging/repeat dirs)
  dirs115Map: Record<string, CloudDirItem[]> = {
    '0': [
      { cid: '2901847561928374001', name: '媒体库', count: 4 },
      { cid: '2901847561928374002', name: 'CloudSub接收暂存', count: 1 },
      { cid: '2901847561928374003', name: '离线下载', count: 8 },
    ],
    '2901847561928374001': [
      { cid: '2901847561928374011', name: '电影', count: 1420 },
      { cid: '2901847561928374012', name: '剧集', count: 1860 },
      { cid: '2901847561928374013', name: '动漫', count: 365 },
      { cid: '2901847561928374014', name: '纪录片', count: 106 },
    ],
    '2901847561928374011': [
      { cid: '2901847561928374101', name: '华语电影', count: 520 },
      { cid: '2901847561928374102', name: '欧美电影', count: 690 },
      { cid: '2901847561928374103', name: '日韩电影', count: 210 },
    ],
    '2901847561928374012': [
      { cid: '2901847561928374201', name: '国产剧', count: 810 },
      { cid: '2901847561928374202', name: '欧美剧', count: 670 },
      { cid: '2901847561928374203', name: '日韩剧', count: 380 },
    ],
    '2901847561928374013': [
      { cid: '2901847561928374301', name: '国产动画', count: 145 },
      { cid: '2901847561928374302', name: '日本动漫', count: 220 },
    ],
  };

  dirsAliMap: Record<string, CloudDirItem[]> = {
    root: [
      { cid: 'ali_dir_transfer', name: 'CloudSub秒传中转', count: 2 },
      { cid: 'ali_dir_backup', name: '临时归档', count: 4 },
    ],
    ali_dir_transfer: [
      { cid: 'ali_dir_staging', name: '自动清理暂存区', count: 1 },
    ],
  };

  protected libraryRectifySvc?: LibraryRectifyService;
  protected virtualPlayInFlight = new Map<string, Promise<VirtualPlayOutcome>>();
  protected pansouSearchCache = new Map<
    string,
    { items: PanSouItem[]; checkedLinks: boolean; cachedAt: number }
  >();
  protected tmdbStatusRefreshAt = new Map<number, number>();
  protected tmdbAliasRefreshAt = new Map<number, number>();
  protected scheduleCacheCheckedAt = new Map<string, number>();
  protected scheduleCacheFailedAt = new Map<string, number>();
  protected scheduleRefreshInFlight: Promise<ScheduleWarmBatchResult> | null = null;
  protected scheduleRefreshLastRefreshedShows = 0;
  protected scheduleRefreshLastAt = 0;
  protected manualAliasEditedSubIds = new Set<number>();
  private persistTimer: ReturnType<typeof setTimeout> | null = null;
  private persistDirty = false;
  private persistFirstDirtyAt = 0;
  private persistFlushCount = 0;
  protected promotingVirtualKeys = new Set<string>();
  protected embyPostRefreshTimer: ReturnType<typeof setTimeout> | null = null;
  protected embyPostRefreshInFlight = false;
  protected standaloneServerIdCache = '';
  protected standaloneCloudTitlesCache: CloudMediaTitle[] | null = null;
  protected standaloneWatchStatesCache: Record<string, StandaloneWatchState> | null = null;
  protected standaloneSessionsCache: StandaloneSessionRecord[] | null = null;
  protected standaloneLastScanAt = 0;
  protected standaloneLastScanReport: CloudScanReport | null = null;
  protected standaloneScanReportLoaded = false;
  protected cloudEnrichJob: CloudEnrichJobState = {
    running: false,
    paused: false,
    forceAll: false,
    total: 0,
    processed: 0,
    enriched: 0,
    failed: 0,
    skipped: 0,
    currentTitle: '',
    startedAt: 0,
    finishedAt: 0,
    lastSummary: '',
  };
  protected cloudEnrichQueueIds: string[] = [];
  protected cloudEnrichPauseRequested = false;
  protected cloudEnrichLoopPromise: Promise<void> | null = null;
  protected strmNfoJob: StrmNfoJobState = {
    running: false,
    paused: false,
    scope: 'episode_group_only',
    force: false,
    total: 0,
    processed: 0,
    scrapedShows: 0,
    nfoWritten: 0,
    imagesDownloaded: 0,
    failed: 0,
    skipped: 0,
    currentTitle: '',
    startedAt: 0,
    finishedAt: 0,
    lastSummary: '',
  };
  protected strmNfoQueueShows: DiscoveredLocalStrmShow[] = [];
  protected strmNfoPauseRequested = false;
  protected strmNfoLoopPromise: Promise<void> | null = null;
  protected functionalAuditMgr: FunctionalAuditManager | null = null;
  protected runningJobs = new Map<string, number>();
  protected inFlightTransferUrls = new Set<string>();
  protected nextSchedulerTickAt = 0;
  protected authorizedTempPickCodes = new Map<
    string,
    { expiresAt: number; fileName: string; itemId: string }
  >();
  protected authorizedStrmPickCodes = new Map<
    string,
    { expiresAt: number; fileName: string; itemId: string }
  >();

  constructor() {
    const t = nowSec();
    const envExtTokens = (process.env.CLOUDSUB_EXT_TOKENS || '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);

    this.db = new CloudSubDatabase();
    registerCloud115IndexBackend(this.db);

    this.secrets = {
      tmdb_api_key: process.env.TMDB_API_KEY || '',
      emby_api_key: process.env.EMBY_API_KEY || '',
      llm_api_key: process.env.LLM_API_KEY || '',
      llm_search_api_key: process.env.LLM_SEARCH_API_KEY || '',
      wecom_secret: process.env.WECOM_SECRET || '',
      cookie115: '',
      ali_refresh_token: '',
      ext_tokens: envExtTokens,
      strm_secret: process.env.CLOUDSUB_STRM_SECRET || crypto.randomBytes(24).toString('hex'),
      emby_standalone_password_hash: '',
    };

    const defaultStrmDir = process.env.CLOUDSUB_STRM_DIR || path.join(path.dirname(this.db.dbPath), 'strm');
    const envProxyPort = Number(process.env.EMBY_PROXY_PORT || process.env.STRM_PORT || 0);

    this.cfg = {
      poll_interval_min: 30,
      smart_polling_enable: true,
      poll_max_shares_per_run: 2,
      poll_max_offline_per_run: 12,
      poll_max_pending_per_run: 2,
      poll_dedup_episode_per_run: true,
      offline_dead_timeout_sec: 60,
      dead_magnet_ttl_days: 30,
      min_score: 0.72,
      auto_transfer: true,
      done_action: 'keep',
      done_poll_hours: 480,
      done_upgrade_max_days: 180,
      quality_ceiling_defaults: { ...DEFAULT_QUALITY_CEILING_DEFAULTS },
      upgrade_reject_above_ceiling_remux: false,
      cdir_cid: '2901847561928374002',
      cdir_path: '根目录/CloudSub接收暂存',
      library_root_cid: '2901847561928374001',
      library_root_path: '根目录/媒体库',
      category_dirs: {
        movie: '电影',
        tv: '剧集',
        anime: '动漫',
        documentary: '纪录片',
      },
      ali_parent_id: 'ali_dir_staging',
      ali_path: '根目录/CloudSub秒传中转/自动清理暂存区',
      ali_temp_keep_hours: 2,
      clean_115_days: 7,
      clean_ali_days: 3,
      lib_check: true,
      emby_truth: true,
      emby_auto_refresh: true,
      emby_url: process.env.EMBY_URL || '',
      emby_server_mode: 'proxy',
      emby_proxy_enable: envProxyPort > 0,
      emby_proxy_port: envProxyPort > 0 ? envProxyPort : 8095,
      emby_standalone_server_name: 'CloudSub Emby',
      emby_standalone_username: 'admin',
      poster_delivery_mode: 'smart_302',
      instant_enable: true,
      instant_search_prefix: '@',
      instant_search_delay_sec: 5,
      instant_temp_subdir: '_temp',
      instant_temp_ttl_hours: 24,
      instant_auto_subscribe: true,
      instant_virtual_libs_enable: true,
      instant_virtual_source: 'douban',
      instant_virtual_libs: [...DEFAULT_VIRTUAL_VIEW_KEYS],
      instant_virtual_lib_size: 200,
      instant_virtual_refresh_hours: 6,
      instant_hide_in_library: false,
      instant_unfav_protect_manual: true,
      instant_watch_promote_min: 5,
      instant_watch_promote_pct: 15,
      instant_no_source_auto_sub: true,
      strm_enable: true,
      strm_dir: defaultStrmDir,
      strm_base_url: process.env.CLOUDSUB_STRM_BASE_URL || `http://127.0.0.1:${process.env.PORT || 3000}`,
      strm_redirect_mode: '302',
      strm_cache_min: 50,
      strm_prune_orphans: true,
      strm_sync_subtitles: true,
      strm_delete_cloud_on_missing: false,
      strm_nfo_mode: 'episode_group_only',
      strm_nfo_download_images: true,
      strm_nfo_lockdata: true,
      strm_nfo_overwrite: false,
      upgrade_delete_old: false,
      tmdb_base: process.env.TMDB_BASE || 'https://api.themoviedb.org/3',
      tmdb_proxy: process.env.TMDB_PROXY || '',
      tmdb_image_base: process.env.TMDB_IMAGE_BASE || 'https://image.tmdb.org',
      pansou_url: process.env.PANSOU_URL || '',
      mikan_enable: String(process.env.MIKAN_ENABLE || '').toLowerCase() === 'true',
      mikan_base_url: (process.env.MIKAN_BASE_URL || MIKAN_DEFAULT_BASE_URL).trim().replace(/\/+$/, ''),
      mikan_max_results: MIKAN_DEFAULT_MAX_RESULTS,
      mikan_html_timeout_sec: MIKAN_DEFAULT_HTML_TIMEOUT_SEC,
      mikan_proxy: (process.env.MIKAN_PROXY || '').trim(),
      mikan_preferred_subgroups: '',
      exclude_words: '抢先版,解说,花絮,预告,合集广告',
      noise_words: '预告,花絮,解说,枪版,TC,TS,CAM,宣传片',
      llm_base: process.env.LLM_BASE || 'https://api.deepseek.com/v1',
      llm_model: process.env.LLM_MODEL || 'qwen3.5-9b',
      llm_profile_mode: 'auto',
      llm_web_search_enable: true,
      llm_search_provider: 'builtin',
      llm_search_url: '',
      wecom_corpid: process.env.WECOM_CORPID || '',
      wecom_agentid: process.env.WECOM_AGENTID || '',
      wecom_touser: process.env.WECOM_TOUSER || '@all',
      wecom_proxy: process.env.WECOM_PROXY || 'https://qyapi.weixin.qq.com',
      wecom_style:
        process.env.WECOM_STYLE === 'mpnews' ||
        process.env.WECOM_STYLE === 'textcard' ||
        process.env.WECOM_STYLE === 'text'
          ? process.env.WECOM_STYLE
          : 'news',
      public_url: process.env.APP_URL || '',
      jobs_enable: true,
      job_watchdog_min: 30,
      job_skipwatch_min: 60,
      job_audit_min: 180,
      job_clean_empty_min: 60,
      job_emby_sync_min: 30,
      job_strm_sync_hours: 6,
      job_cloud_scan_hours: 6,
      cloud_auto_enrich: true,
      cloud_scan_extra_roots: [],
      cloud_scan_exclude_dirs: '',
      cloud_scan_read_nfo: false,
      job_daily_at: '09:00',
      daily_report_last_date: '',
      job_ai_review_min: 180,
      job_lookback_min: 35,
      cover_auto_enable: false,
      cover_auto_hours: 24,
      cover_auto_sort: 'random',
      cover_auto_last_at: 0,
      cover_auto_last_msg: '',
      p115_login_app: '',
      p115_uid_masked: '',
      checkin_115_enable: true,
      checkin_115_at: '08:30',
      checkin_115_last_date: '',
      checkin_115_last_msg: '',
      ali_auth_circuit_open: false,
      ...ROUND5_CONFIG_DEFAULTS,
      ...ROUND6_CONFIG_DEFAULTS,
      offline_selective_download: false,
    };

    this.wordsReplaceText = [
      '# 自定义标题纠偏表（格式：正则 => 替换值，保存后立即生效）',
      '凡人修仙传\\s*年番\\d* => 凡人修仙传',
      '唐诡西行 => 唐朝诡事录之西行',
      '三体\\s*腾讯版 => 三体',
      '【高码4K】 => ',
    ].join('\n');

    this.pushFail = '';

    this.rankings = [
      {
        tmdb_id: 106449,
        media_type: 'tv',
        title: '凡人修仙传',
        original_title: 'A Record of a Mortal’s Journey to Immortality',
        year: '2020',
        poster: POSTER_XIANXIA,
        vote: 8.9,
        popularity: 98.4,
        overview: '一个普通山村穷小子韩立，偶然跨入江湖小门派，以平庸资质在仙途之中步步为营、谨慎求生的修仙长卷。',
        genres: ['动画', '奇幻', '冒险'],
        region: '华语',
        runtime: 21,
        seasons: 4,
        episodes: 148,
        cast: ['钱文青', '李诗萌', '杨天翔', '谷江山'],
        res: { total: 19, by: { '115': 12, aliyun: 7 } },
      },
      {
        tmdb_id: 214999,
        media_type: 'tv',
        title: '三体',
        original_title: 'Three-Body',
        year: '2023',
        poster: POSTER_SCIFI,
        vote: 8.7,
        popularity: 92.1,
        overview: '纳米材料学家汪淼与刑警史强联手调查科学界异常自杀事件，逐步揭开来自四光年外三体文明的惊人真相。',
        genres: ['科幻', '悬疑', '剧情'],
        region: '华语',
        runtime: 45,
        seasons: 1,
        episodes: 30,
        cast: ['张鲁一', '于和伟', '陈瑾', '王子文'],
        res: { total: 24, by: { '115': 15, aliyun: 9 } },
      },
      {
        tmdb_id: 224372,
        media_type: 'tv',
        title: '漫长的季节',
        original_title: 'The Long Season',
        year: '2023',
        poster: POSTER_NOIR,
        vote: 9.4,
        popularity: 88.6,
        overview: '东北桦林小城横跨十八年的悬案回响，出租车司机王响在深秋铁道边重新追寻尘封往事与命运转折。',
        genres: ['悬疑', '犯罪', '剧情'],
        region: '华语',
        runtime: 62,
        seasons: 1,
        episodes: 12,
        cast: ['范伟', '秦昊', '陈明昊', '李庚希'],
        res: { total: 16, by: { '115': 11, aliyun: 5 } },
      },
      {
        tmdb_id: 248912,
        media_type: 'tv',
        title: '唐朝诡事录之西行',
        original_title: 'Strange Tales of Tang Dynasty II',
        year: '2024',
        poster: POSTER_DYNASTY,
        vote: 8.6,
        popularity: 94.3,
        overview: '卢凌风与苏无名西行赴任途中屡破奇案，在盛唐夜雨与大漠孤烟之间探寻诡谲奇案背后的世道人心。',
        genres: ['悬疑', '古装', '奇幻'],
        region: '华语',
        runtime: 46,
        seasons: 2,
        episodes: 40,
        cast: ['杨旭文', '杨志刚', '郜思雯', '陈创'],
        res: { total: 22, by: { '115': 14, aliyun: 8 } },
      },
      {
        tmdb_id: 940551,
        media_type: 'movie',
        title: '雪线谜踪',
        original_title: 'Alpine Meridian',
        year: '2025',
        poster: POSTER_ALPINE,
        vote: 8.1,
        popularity: 86.2,
        overview: '大雪封山前夕，一名气象观测员在高山盘山公路目击失踪车队，随后卷入横跨国境线的精密调查。',
        genres: ['惊悚', '悬疑', '剧情'],
        region: '华语',
        runtime: 128,
        cast: ['段奕宏', '万茜', '祖峰'],
        res: { total: 14, by: { '115': 9, aliyun: 5 } },
      },
      {
        tmdb_id: 209867,
        media_type: 'tv',
        title: '葬送的芙莉莲',
        original_title: 'Frieren: Beyond Journey’s End',
        year: '2023',
        poster: POSTER_FANTASY,
        vote: 9.2,
        popularity: 95.8,
        overview: '打倒魔王后的漫长和平岁月里，精灵魔法使芙莉莲踏上重新认识人类生命与记忆重量的静谧旅程。',
        genres: ['动画', '奇幻', '剧情'],
        region: '日韩',
        runtime: 24,
        seasons: 1,
        episodes: 28,
        cast: ['种崎敦美', '市之濑加那', '小林千晃'],
        res: { total: 27, by: { '115': 18, aliyun: 9 } },
      },
      {
        tmdb_id: 693134,
        media_type: 'movie',
        title: '沙丘2',
        original_title: 'Dune: Part Two',
        year: '2024',
        poster: '',
        vote: 8.3,
        popularity: 90.4,
        overview: '保罗·厄崔迪与弗雷曼人携手在厄拉科斯星沙海之中反抗帝国与哈克南家族的统治。',
        genres: ['科幻', '冒险'],
        region: '欧美',
        runtime: 166,
        cast: ['提莫西·查拉梅', '赞达亚', '丽贝卡·弗格森'],
        res: { total: 31, by: { '115': 21, aliyun: 10 } },
      },
      {
        tmdb_id: 872585,
        media_type: 'movie',
        title: '奥本海默',
        original_title: 'Oppenheimer',
        year: '2023',
        poster: '',
        vote: 8.4,
        popularity: 84.5,
        overview: '理论物理学家罗伯特·奥本海默领导曼哈顿计划研制原子弹及其战后听证会风波的史诗传记。',
        genres: ['传记', '历史', '剧情'],
        region: '欧美',
        runtime: 181,
        cast: ['基里安·墨菲', '艾米莉·布朗特', '马特·达蒙'],
        res: { total: 29, by: { '115': 19, aliyun: 10 } },
      },
      {
        tmdb_id: 1396,
        media_type: 'tv',
        title: '绝命毒师',
        original_title: 'Breaking Bad',
        year: '2008',
        poster: '',
        vote: 9.5,
        popularity: 89.2,
        overview: '身患绝症的高中化学教师沃尔特·怀特为给家庭留下保障，与昔日学生合作踏入地下世界。',
        genres: ['犯罪', '剧情'],
        region: '欧美',
        runtime: 47,
        seasons: 5,
        episodes: 62,
        cast: ['布莱恩·科兰斯顿', '亚伦·保尔'],
        res: { total: 25, by: { '115': 17, aliyun: 8 } },
      },
      {
        tmdb_id: 215103,
        media_type: 'tv',
        title: '地球脉动 III',
        original_title: 'Planet Earth III',
        year: '2023',
        poster: '',
        vote: 9.3,
        popularity: 82.4,
        overview: '大卫·爱登堡爵士再度带领摄制组跨越全球极端生态地貌，以 4K HDR 呈现自然界的壮丽演化。',
        genres: ['纪录片', '自然'],
        region: '欧美',
        runtime: 58,
        seasons: 1,
        episodes: 8,
        cast: ['大卫·爱登堡'],
        res: { total: 15, by: { '115': 10, aliyun: 5 } },
      },
    ];

    this.subs = [
      {
        id: 1,
        tmdb_id: 106449,
        media_type: 'tv',
        title: '凡人修仙传',
        official: '凡人修仙传',
        year: '2020',
        poster: POSTER_XIANXIA,
        overview: '一个普通山村穷小子韩立，偶然跨入江湖小门派，以平庸资质在仙途之中步步为营的修仙长卷。',
        genres: ['动画', '奇幻', '冒险'],
        region: '华语',
        status: 'active',
        state: 'tracking',
        state_detail: '追更中 · 缺 2 集',
        alias: '星海飞驰,年番4,外海风云',
        include_words: '4K,2160P',
        exclude_words: '抢先,解说',
        year_strict: false,
        total_eps: 148,
        have_eps: 146,
        missing_eps: 2,
        special_eps: 4,
        extra_list: [],
        py: 'fanrenxiuxianzhuan',
        pyi: 'frxxz',
        created_at: t - 86400 * 14,
        last_poll_at: t - 420,
      },
      {
        id: 2,
        tmdb_id: 248912,
        media_type: 'tv',
        title: '唐朝诡事录之西行',
        official: '唐朝诡事录之西行',
        year: '2024',
        poster: POSTER_DYNASTY,
        overview: '卢凌风与苏无名西行赴任途中屡破奇案，探寻诡谲奇案背后的世道人心。',
        genres: ['悬疑', '古装', '奇幻'],
        region: '华语',
        status: 'active',
        state: 'tracking',
        state_detail: '追更中 · 缺 1 集',
        alias: '唐诡2,唐诡西行',
        include_words: '',
        exclude_words: '花絮,预告',
        year_strict: false,
        total_eps: 40,
        have_eps: 39,
        missing_eps: 1,
        special_eps: 1,
        extra_list: [],
        py: 'tangchaoguishiluzhixixing',
        pyi: 'tcgslzxx',
        created_at: t - 86400 * 9,
        last_poll_at: t - 960,
      },
      {
        id: 3,
        tmdb_id: 940551,
        media_type: 'movie',
        title: '雪线谜踪',
        official: '雪线谜踪',
        year: '2025',
        poster: POSTER_ALPINE,
        overview: '大雪封山前夕，一名气象观测员在高山公路目击失踪车队，卷入横跨国境线的精密调查。',
        genres: ['惊悚', '悬疑', '剧情'],
        region: '华语',
        status: 'active',
        state: 'waiting_upgrade',
        state_detail: '追更中 · 等 4K 洗版',
        alias: 'Alpine Meridian',
        include_words: '4K,REMUX',
        exclude_words: 'TC,枪版',
        year_strict: true,
        total_eps: 1,
        have_eps: 0,
        missing_eps: 1,
        special_eps: 0,
        extra_list: [],
        py: 'xuexianmizong',
        pyi: 'xxmz',
        created_at: t - 86400 * 4,
        last_poll_at: t - 600,
      },
      {
        id: 4,
        tmdb_id: 209867,
        media_type: 'tv',
        title: '葬送的芙莉莲',
        official: '葬送的芙莉莲',
        year: '2023',
        poster: POSTER_FANTASY,
        overview: '打倒魔王后的漫长和平岁月里，精灵魔法使芙莉莲踏上重新认识人类生命与记忆重量的旅程。',
        genres: ['动画', '奇幻', '剧情'],
        region: '日韩',
        status: 'active',
        state: 'need_fix',
        state_detail: '需整改 · 多 1 集',
        alias: 'Frieren,芙莉莲',
        include_words: '',
        exclude_words: '生肉',
        year_strict: false,
        total_eps: 28,
        have_eps: 28,
        missing_eps: 0,
        special_eps: 2,
        extra_list: ['S01E29 (疑似总集篇未归S0)'],
        py: 'zangsongdefulilian',
        pyi: 'zsdfll',
        created_at: t - 86400 * 21,
        last_poll_at: t - 1200,
      },
      {
        id: 5,
        tmdb_id: 214999,
        media_type: 'tv',
        title: '三体',
        official: '三体',
        year: '2023',
        poster: POSTER_SCIFI,
        overview: '纳米材料学家汪淼与刑警史强联手调查科学界异常事件，揭开三体文明的真相。',
        genres: ['科幻', '悬疑', '剧情'],
        region: '华语',
        status: 'done',
        state: 'complete',
        state_detail: '已齐 30/30 集 · 4K HDR',
        alias: 'Three-Body,三体剧版',
        include_words: '',
        exclude_words: 'Netflix',
        year_strict: true,
        total_eps: 30,
        have_eps: 30,
        missing_eps: 0,
        special_eps: 0,
        extra_list: [],
        py: 'santi',
        pyi: 'st',
        created_at: t - 86400 * 45,
        last_poll_at: t - 86400 * 3,
      },
      {
        id: 6,
        tmdb_id: 224372,
        media_type: 'tv',
        title: '漫长的季节',
        official: '漫长的季节',
        year: '2023',
        poster: POSTER_NOIR,
        overview: '东北桦林小城横跨十八年的悬案回响。',
        genres: ['悬疑', '犯罪', '剧情'],
        region: '华语',
        status: 'done',
        state: 'complete',
        state_detail: '已齐 12/12 集 · 杜比视界',
        alias: 'The Long Season',
        include_words: '',
        exclude_words: '',
        year_strict: true,
        total_eps: 12,
        have_eps: 12,
        missing_eps: 0,
        special_eps: 0,
        extra_list: [],
        py: 'manchangdejijie',
        pyi: 'mcdjj',
        created_at: t - 86400 * 60,
        last_poll_at: t - 86400 * 5,
      },
    ];

    // Live Emby Media Library inventory (read directly from Emby)
    this.library = [
      {
        id: 'lib_106449',
        tmdb_id: 106449,
        title: '凡人修仙传',
        year: '2020',
        media_type: 'tv',
        category: '动漫',
        sub_category: '国产动画',
        poster: POSTER_XIANXIA,
        library_path: '根目录/媒体库/动漫/国产动画/凡人修仙传 (2020) {tmdb-106449}',
        quality: '4K · 60fps · HDR10',
        have_eps: 146,
        total_eps: 148,
        special_eps: 4,
        file_count: 150,
        size_gb: 214.6,
        emby_item_id: 'emby_88101',
        updated_at: t - 1200,
      },
      {
        id: 'lib_248912',
        tmdb_id: 248912,
        title: '唐朝诡事录之西行',
        year: '2024',
        media_type: 'tv',
        category: '剧集',
        sub_category: '国产剧',
        poster: POSTER_DYNASTY,
        library_path: '根目录/媒体库/剧集/国产剧/唐朝诡事录之西行 (2024) {tmdb-248912}',
        quality: '2160p · Dolby Vision',
        have_eps: 39,
        total_eps: 40,
        special_eps: 1,
        file_count: 40,
        size_gb: 162.4,
        emby_item_id: 'emby_88102',
        updated_at: t - 3900,
      },
      {
        id: 'lib_209867',
        tmdb_id: 209867,
        title: '葬送的芙莉莲',
        year: '2023',
        media_type: 'tv',
        category: '动漫',
        sub_category: '日本动漫',
        poster: POSTER_FANTASY,
        library_path: '根目录/媒体库/动漫/日本动漫/葬送的芙莉莲 (2023) {tmdb-209867}',
        quality: '1080p · HEVC 10bit',
        have_eps: 28,
        total_eps: 28,
        special_eps: 2,
        file_count: 30,
        size_gb: 48.2,
        emby_item_id: 'emby_88103',
        updated_at: t - 26000,
      },
      {
        id: 'lib_214999',
        tmdb_id: 214999,
        title: '三体',
        year: '2023',
        media_type: 'tv',
        category: '剧集',
        sub_category: '国产剧',
        poster: POSTER_SCIFI,
        library_path: '根目录/媒体库/剧集/国产剧/三体 (2023) {tmdb-214999}',
        quality: '4K · HDR · HEVC',
        have_eps: 30,
        total_eps: 30,
        special_eps: 0,
        file_count: 30,
        size_gb: 118.5,
        emby_item_id: 'emby_88104',
        updated_at: t - 86400 * 2,
      },
      {
        id: 'lib_224372',
        tmdb_id: 224372,
        title: '漫长的季节',
        year: '2023',
        media_type: 'tv',
        category: '剧集',
        sub_category: '国产剧',
        poster: POSTER_NOIR,
        library_path: '根目录/媒体库/剧集/国产剧/漫长的季节 (2023) {tmdb-224372}',
        quality: '4K · Dolby Vision · Atmos',
        have_eps: 12,
        total_eps: 12,
        special_eps: 0,
        file_count: 12,
        size_gb: 74.8,
        emby_item_id: 'emby_88105',
        updated_at: t - 86400 * 4,
      },
      {
        id: 'lib_872585',
        tmdb_id: 872585,
        title: '奥本海默',
        year: '2023',
        media_type: 'movie',
        category: '电影',
        sub_category: '欧美电影',
        poster: '',
        library_path: '根目录/媒体库/电影/欧美电影/奥本海默 (2023) {tmdb-872585}',
        quality: '4K · UHD BluRay REMUX · HDR10',
        have_eps: 1,
        total_eps: 1,
        special_eps: 0,
        file_count: 1,
        size_gb: 82.1,
        emby_item_id: 'emby_88106',
        updated_at: t - 86400 * 7,
      },
      {
        id: 'lib_1396',
        tmdb_id: 1396,
        title: '绝命毒师',
        year: '2008',
        media_type: 'tv',
        category: '剧集',
        sub_category: '欧美剧',
        poster: '',
        library_path: '根目录/媒体库/剧集/欧美剧/绝命毒师 (2008) {tmdb-1396}',
        quality: '4K · BluRay · HEVC',
        have_eps: 62,
        total_eps: 62,
        special_eps: 0,
        file_count: 62,
        size_gb: 286.0,
        emby_item_id: 'emby_88107',
        updated_at: t - 86400 * 12,
      },
      {
        id: 'lib_215103',
        tmdb_id: 215103,
        title: '地球脉动 III',
        year: '2023',
        media_type: 'tv',
        category: '纪录片',
        sub_category: '海外纪录片',
        poster: '',
        library_path: '根目录/媒体库/纪录片/海外纪录片/地球脉动 III (2023) {tmdb-215103}',
        quality: '4K · HDR10+ · Atmos',
        have_eps: 8,
        total_eps: 8,
        special_eps: 0,
        file_count: 8,
        size_gb: 54.4,
        emby_item_id: 'emby_88108',
        updated_at: t - 86400 * 9,
      },
    ];

    this.pending = [
      {
        id: 41,
        sub_id: 1,
        tmdb_id: 106449,
        media_type: 'tv',
        title: '凡人修仙传',
        year: '2020',
        poster: POSTER_XIANXIA,
        cloud: '115',
        url: 'https://115cdn.com/s/sw3k9f8a1m2',
        pw: 'fr99',
        note: '凡人修仙传 重制特别篇 中章 4K 60fps HDR10 国语中字.mkv',
        score: 0.68,
        reason: '分数擦边（0.68 < 0.72）且含「特别篇/中章」，确认后将直接归入 动漫/国产动画/.../Season 00',
        ai_verdict: '9B 核验：包内为正片番外中章，建议转存改名并归档至 Season 00',
        state: 'wait',
        created_at: t - 1800,
      },
      {
        id: 42,
        sub_id: null,
        tmdb_id: 693134,
        media_type: 'movie',
        title: '沙丘2',
        year: '2024',
        poster: '',
        cloud: 'aliyun',
        url: 'https://www.alipan.com/s/9xQ8mKp2Lw1',
        pw: 'dn24',
        note: 'Dune.Part.Two.2024.2160p.UHD.BluRay.REMUX.DV.HDR10+.TrueHD.Atmos.特效字幕',
        score: 0.71,
        reason: '发现独立续作条目（高规格 REMUX 杜比视界），确认后归档至 电影/欧美电影',
        ai_verdict: '9B 核验：确认为独立 TMDB 续集 #693134，规格显著高于普通 WEB-DL',
        state: 'wait',
        created_at: t - 5400,
      },
      {
        id: 43,
        sub_id: 4,
        tmdb_id: 209867,
        media_type: 'tv',
        title: '葬送的芙莉莲',
        year: '2023',
        poster: POSTER_FANTASY,
        cloud: '115',
        url: 'https://115cdn.com/s/sw7n2p4k8q9',
        pw: 'fl01',
        note: 'Sousou no Frieren S01 BDrip 1080p HEVC 10bit FLAC 简繁外挂字幕 [VCB-Studio]',
        score: 0.69,
        reason: '日文罗马音命名 + 全季合集，Emby 库内已有 28 集需确认是否触发 BD 洗版覆盖',
        ai_verdict: '9B 核验：确认同一作品，BDrip 10bit + FLAC 优于现有 WEB-DL',
        state: 'wait',
        created_at: t - 9200,
      },
    ];

    this.suspects = [
      {
        id: 11,
        sub_id: 3,
        title: '雪线谜踪',
        year: '2025',
        media_type: 'movie',
        poster: POSTER_ALPINE,
        kind: 'skip',
        rounds: 3,
        reason: '连续 3 轮因必含词「REMUX」跳过 4K WEB-DL 候选资源',
        last_note: '雪线谜踪.2025.2160p.WEB-DL.H265.DDP5.1.国语中字.mkv',
        updated_at: t - 3600,
      },
      {
        id: 12,
        sub_id: 2,
        title: '唐朝诡事录之西行',
        year: '2024',
        media_type: 'tv',
        poster: POSTER_DYNASTY,
        kind: 'miss',
        rounds: 2,
        reason: '连续 2 轮 PanSou 命中候选但分集号解析为空（标题仅标注「大结局」）',
        last_note: '唐朝诡事录2 大结局 4K 杜比视界 高码版',
        updated_at: t - 7200,
      },
    ];

    this.found = [
      {
        id: 96,
        sub_id: 1,
        sub_title: '凡人修仙传',
        cloud: '115',
        url: 'https://115cdn.com/s/sw9a1c3e5g7',
        pw: 'a4k9',
        note: '凡人修仙传 年番4 第146集 4K 60fps HDR10 国语中字.mp4',
        score: 0.96,
        matched: true,
        transferred: true,
        archive_path: '根目录/媒体库/动漫/国产动画/凡人修仙传 (2020) {tmdb-106449}/Season 04',
        msg: '转存 → 改名 S04E146 → 归档至「动漫/国产动画」→ 已自动触发 Emby 刷新',
        created_at: t - 1500,
        updated_at: t - 1440,
      },
      {
        id: 95,
        sub_id: 2,
        sub_title: '唐朝诡事录之西行',
        cloud: 'aliyun',
        url: 'https://www.alipan.com/s/4mN7pR2xK8',
        pw: 'tg39',
        note: '唐朝诡事录之西行.2024.S02E39.2160p.WEB-DL.HEVC.DolbyVision.DDP5.1.mkv',
        score: 0.94,
        matched: true,
        transferred: true,
        archive_path: '根目录/媒体库/剧集/国产剧/唐朝诡事录之西行 (2024) {tmdb-248912}/Season 02',
        msg: '阿里秒传(1.9s) → 改名 S02E39 → 归档至「剧集/国产剧」→ Emby 已入库',
        created_at: t - 4200,
        updated_at: t - 4120,
      },
      {
        id: 94,
        sub_id: 3,
        sub_title: '雪线谜踪',
        cloud: '115',
        url: 'https://115cdn.com/s/sw2d4f6h8j0',
        pw: '',
        note: '雪线谜踪.2025.1080p.TC.抢先版.国语.mp4',
        score: 0.15,
        matched: false,
        transferred: false,
        msg: '闸口1拦截：命中噪声词「TC / 抢先版」',
        created_at: t - 6800,
        updated_at: t - 6800,
      },
      {
        id: 93,
        sub_id: 5,
        sub_title: '三体',
        cloud: '115',
        url: 'https://115cdn.com/s/sw8b6d4f2a1',
        pw: 'st30',
        note: '三体.2023.全30集.4K.HDR.H265.国语中字',
        score: 0.98,
        matched: true,
        transferred: false,
        msg: 'Emby 库读取查重：已有全部 30 集且规格不更优（跳过重复转存）',
        created_at: t - 14400,
        updated_at: t - 14400,
      },
      {
        id: 92,
        sub_id: 4,
        sub_title: '葬送的芙莉莲',
        cloud: 'aliyun',
        url: 'https://www.alipan.com/s/7kP3mQ9vL2',
        pw: 'fr28',
        note: '葬送的芙莉莲 S01E28 1080p WEB-DL HEVC 简繁内封.mkv',
        score: 0.92,
        matched: true,
        transferred: true,
        archive_path: '根目录/媒体库/动漫/日本动漫/葬送的芙莉莲 (2023) {tmdb-209867}/Season 01',
        msg: '秒传 → 改名 S01E28 → 归档至「动漫/日本动漫」→ 已自动刷新 Emby',
        created_at: t - 28800,
        updated_at: t - 28600,
      },
    ];

    this.ingested = [
      {
        id: 35,
        tmdb_id: 106449,
        title: '凡人修仙传',
        media_type: 'tv',
        category: '动漫',
        sub_category: '国产动画',
        archive_path: '根目录/媒体库/动漫/国产动画/凡人修仙传 (2020) {tmdb-106449}/Season 04',
        quality: '4K · 60fps · HDR10',
        episode_label: 'S04E146',
        emby_refresh_status: '自动刷新成功',
        ts: t - 1200,
      },
      {
        id: 34,
        tmdb_id: 248912,
        title: '唐朝诡事录之西行',
        media_type: 'tv',
        category: '剧集',
        sub_category: '国产剧',
        archive_path: '根目录/媒体库/剧集/国产剧/唐朝诡事录之西行 (2024) {tmdb-248912}/Season 02',
        quality: '2160p · Dolby Vision',
        episode_label: 'S02E39',
        emby_refresh_status: '自动刷新成功',
        ts: t - 3900,
      },
      {
        id: 33,
        tmdb_id: 209867,
        title: '葬送的芙莉莲',
        media_type: 'tv',
        category: '动漫',
        sub_category: '日本动漫',
        archive_path: '根目录/媒体库/动漫/日本动漫/葬送的芙莉莲 (2023) {tmdb-209867}/Season 01',
        quality: '1080p · HEVC 10bit',
        episode_label: 'S01E28',
        emby_refresh_status: '自动刷新成功',
        ts: t - 26000,
      },
      {
        id: 32,
        tmdb_id: 224372,
        title: '漫长的季节',
        media_type: 'tv',
        category: '剧集',
        sub_category: '国产剧',
        archive_path: '根目录/媒体库/剧集/国产剧/漫长的季节 (2023) {tmdb-224372}/Season 01',
        quality: '4K · Dolby Vision · Atmos',
        episode_label: 'S01E01-E12',
        emby_refresh_status: '库读取同步',
        ts: t - 86400,
      },
    ];

    this.archiveLedger = [
      {
        id: 21,
        sub_id: 1,
        sub_title: '凡人修仙传',
        original_name: '【高码4K】凡人修仙传_年番4_第146集_60帧_HDR10_国语中字.mp4',
        renamed_name: '凡人修仙传 (2020) - S04E146.4K.HDR10.60帧.国语.中字.mp4',
        category: '动漫',
        sub_category: '国产动画',
        archive_path: '根目录/媒体库/动漫/国产动画/凡人修仙传 (2020) {tmdb-106449}/Season 04',
        special_routed: false,
        emby_refreshed: true,
        ts: t - 1460,
      },
      {
        id: 22,
        sub_id: 2,
        sub_title: '唐朝诡事录之西行',
        original_name: '唐诡西行.E39.2160p.WEB-DL.HEVC.DoVi.DDP5.1.mkv',
        renamed_name: '唐朝诡事录之西行 (2024) - S02E39.2160P.WEB-DL.HEVC.DOVI.DDP.mkv',
        category: '剧集',
        sub_category: '国产剧',
        archive_path: '根目录/媒体库/剧集/国产剧/唐朝诡事录之西行 (2024) {tmdb-248912}/Season 02',
        special_routed: false,
        emby_refreshed: true,
        ts: t - 4150,
      },
      {
        id: 23,
        sub_id: 1,
        sub_title: '凡人修仙传',
        original_name: '凡人修仙传_特别篇_燕家堡之战_4K_HDR.mkv',
        renamed_name: '凡人修仙传 (2020) - S00E01.4K.HDR.mkv',
        category: '动漫',
        sub_category: '国产动画',
        archive_path: '根目录/媒体库/动漫/国产动画/凡人修仙传 (2020) {tmdb-106449}/Season 00',
        special_routed: true,
        emby_refreshed: true,
        ts: t - 36000,
      },
    ];

    this.jobs = [
      {
        key: 'watchdog',
        name: '总巡检',
        interval_label: '每 30 分钟',
        enabled: true,
        last_run_at: 0,
        last_status: 'idle',
        last_summary: '尚未执行，等待后台调度或手动触发',
      },
      {
        key: 'emby_sync',
        name: 'Emby 媒体库定时读取',
        interval_label: '每 30 分钟',
        enabled: true,
        last_run_at: 0,
        last_status: 'idle',
        last_summary: '定期读取 Emby 媒体库并与订阅缺集进度对齐',
      },
      {
        key: 'skipwatch',
        name: '跳过错漏',
        interval_label: '每 60 分钟',
        enabled: true,
        last_run_at: 0,
        last_status: 'idle',
        last_summary: '检测连续跳过或未命中的订阅并写入疑似误判队列',
      },
      {
        key: 'clean_empty',
        name: '空目录与暂存清理',
        interval_label: '每 60 分钟',
        enabled: true,
        last_run_at: 0,
        last_status: 'idle',
        last_summary: '定期清理 115 空目录、过期暂存与阿里秒传暂存',
      },
      {
        key: 'staging_auto',
        name: '中转暂存自动整理',
        interval_label: '每 10 分钟',
        enabled: true,
        last_run_at: 0,
        last_status: 'idle',
        last_summary: '定时扫描 115 中转暂存目录，自动识别归档影视文件',
      },
      {
        key: 'offline_sync',
        name: '115 云下载状态巡检',
        interval_label: '每 1 分钟',
        enabled: false,
        last_run_at: 0,
        last_status: 'idle',
        last_summary: '跟踪 Mikan / 磁力 115 离线下载进度，超时死链自动移除并换源重试，完成后自动归档',
      },
      {
        key: 'strm_sync',
        name: 'STRM 定时核对补缺',
        interval_label: '每 6 小时',
        enabled: true,
        last_run_at: 0,
        last_status: 'idle',
        last_summary: '直读本地 115 数据库索引核对并补齐缺失 STRM（首次无索引时自动云端全量建库一次）',
      },
      {
        key: 'specials_merge',
        name: '剧场版自动归入主剧S00',
        interval_label: '每 6 小时',
        enabled: true,
        last_run_at: 0,
        last_status: 'idle',
        last_summary: '定期扫描存量独立电影/剧场版订阅与目录，高置信自动并入主剧 Season 00',
      },
      {
        key: 'cloud_scan',
        name: '115 云端片库直连索引',
        interval_label: '每 6 小时',
        enabled: false,
        last_run_at: 0,
        last_status: 'idle',
        last_summary: '纯独立模式下定时扫描 115 媒体库并后台分批补刮元数据',
      },
      {
        key: 'instant_cleanup',
        name: '即时点播临时清理',
        interval_label: '每 15 分钟',
        enabled: true,
        last_run_at: 0,
        last_status: 'idle',
        last_summary: '自动清理超期的临时点播目录，不影响正式片库与订阅',
      },
      {
        key: 'daily',
        name: '每日日报',
        interval_label: '每日 09:00',
        enabled: true,
        last_run_at: 0,
        last_status: 'idle',
        last_summary: '每日汇总归档进度、片库状态与告警并推送企微',
      },
      {
        key: 'checkin_115',
        name: '115 每日自动签到',
        interval_label: '每日 08:30',
        enabled: true,
        last_run_at: 0,
        last_status: 'idle',
        last_summary: '尚未执行签到（登录非网页端 115 后自动每日打卡）',
      },
      {
        key: 'ai',
        name: 'AI 巡检归纳',
        interval_label: '每 180 分钟',
        enabled: false,
        last_run_at: 0,
        last_status: 'idle',
        last_summary: '配置 LLM 后定时核验待确认队列中的擦边候选',
      },
      {
        key: 'cover_auto',
        name: '封面工坊定时自动更新',
        interval_label: '每 24 小时',
        enabled: false,
        last_run_at: 0,
        last_status: 'idle',
        last_summary: '开启后按配方定时重新抽图合成并推送 Emby 媒体库封面',
      },
      {
        key: 'schedule_warm',
        name: '追更日历排期预热',
        interval_label: '每 45 分钟',
        enabled: true,
        last_run_at: 0,
        last_status: 'idle',
        last_summary: '定时错峰预热活跃订阅的 TMDB 排期缓存，加速追更日历加载',
      },
    ];

    this.logs = [
      {
        id: 199,
        ts: t - 120,
        level: 'INFO',
        stage: '流水线升级',
        msg: '已启用一体化自动整理模式：PanSou → 匹配查重 → 转存 → 改名 → 四大分类归档 → 自动刷新 Emby',
      },
      {
        id: 198,
        ts: t - 420,
        level: 'INFO',
        stage: '自动分类归档',
        msg: '[#1 凡人修仙传] S04E146 已规范改名并归档至「媒体库/动漫/国产动画/.../Season 04」，Emby 刷新成功',
      },
      {
        id: 197,
        ts: t - 900,
        level: 'INFO',
        stage: 'Emby库读取',
        msg: '全量读取 Emby 媒体库完成：电影 1 部 / 剧集 4 部 / 动漫 2 部 / 纪录片 1 部（共 333 个媒体文件）',
      },
      {
        id: 196,
        ts: t - 2100,
        level: 'WARN',
        stage: '跳过错漏',
        msg: '[#3 雪线谜踪] 连续 3 轮命中 4K WEB-DL 但因必含词 REMUX 被拦截，已标入疑似误判',
      },
      {
        id: 195,
        ts: t - 4120,
        level: 'INFO',
        stage: '阿里秒传',
        msg: '[#2 唐朝诡事录之西行] 阿里→115 秒传完成（4.8GB / 1.9s），已直接归档至「剧集/国产剧」',
      },
      {
        id: 194,
        ts: t - 6800,
        level: 'DEBUG',
        stage: '闸口拦截',
        msg: '[#3 雪线谜踪] 候选「雪线谜踪.2025.1080p.TC.抢先版」命中噪声词 TC，直接丢弃',
      },
    ];

    this.auditFindings = [
      {
        id: 'AUD-001',
        category: 'security',
        severity: 'critical',
        title: '/api/state 明文泄露所有第三方密钥与 Token',
        original_location: 'web/server.py:127',
        issue_summary:
          '原版 /api/state 仅过滤了 ali_refresh_token，导致 tmdb_api_key、emby_api_key、llm_api_key、wecom_secret、redis_pass 以及对外 ext_tokens 全部随配置明文返回给任意未鉴权访客。',
        remediation:
          '已在服务端实现 getSafeConfig() 严格凭据脱敏：所有密钥仅保留在服务端内存/环境变量中，接口只下发 has_* 布尔状态标记，彻底阻断密钥外泄。',
        status: 'fixed',
      },
      {
        id: 'AUD-002',
        category: 'security',
        severity: 'critical',
        title: '全局通配符 CORS 与 GET 型写操作接口（CSRF 风险）',
        original_location: 'web/server.py:24, 53, 250',
        issue_summary:
          '原版对所有路由返回 Access-Control-Allow-Origin: *，且 /api/ext/transfer 使用 GET 执行写操作，易被跨站请求或链接预加载误触发。',
        remediation:
          '移除管理接口的通配符 CORS；对外 /api/ext/* 改用 crypto.timingSafeEqual 常量时间比对 Token 并严格区分 ro_/rw 权限；转存动作升级为 POST /api/ext/transfer 并校验目标 URL。',
        status: 'fixed',
      },
      {
        id: 'AUD-003',
        category: 'security',
        severity: 'high',
        title: '前端模板字符串 innerHTML 与内联事件注入风险（DOM XSS）',
        original_location: 'static/index.html:419, 514, 567, 808, 927',
        issue_summary:
          '原版单文件前端大量使用 innerHTML 拼接服务端/网盘返回的片名、目录名与报错文本，若网盘目录名含引号或脚本载荷即可触发 XSS。',
        remediation:
          '前端全面重构为 React + TypeScript 声明式组件渲染，彻底消除 innerHTML 与内联 onclick 字符串拼接，所有外部链接统一校验 http/https 协议并附带 noopener noreferrer。',
        status: 'fixed',
      },
      {
        id: 'AUD-004',
        category: 'security',
        severity: 'high',
        title: '外部地址配置缺少内网与云元数据地址拦截（SSRF 防护）',
        original_location: 'core/net.py:16 & web/server.py:846',
        issue_summary:
          '原版 http_req 与 fetch_img 直接请求用户配置的外部 URL，未对回环地址、私有网段或云元数据端点做边界校验。',
        remediation:
          '新增 isSafeExternalUrl() 统一校验器，对用户提交的外部探测地址强制限制 http/https 协议并拒绝内网、回环及链路本地元数据地址。',
        status: 'fixed',
      },
      {
        id: 'AUD-005',
        category: 'reliability',
        severity: 'medium',
        title: 'SQLite 连接与文件句柄未关闭、POST 请求体无大小上限',
        original_location: 'web/server.py:66, 70, 79, 267, 853',
        issue_summary:
          '原版 /api/ext/health 打开 db() 后未关闭连接，多处 open() 未使用上下文管理器，且 POST 请求体无字节数限制。',
        remediation:
          '迁移后采用统一受管存储层，Express 中间件强制限制 JSON 请求体上限为 256KB，所有异步接口具备结构化错误处理与参数校验。',
        status: 'fixed',
      },
      {
        id: 'AUD-006',
        category: 'architecture',
        severity: 'medium',
        title: '简化外挂中转整理链路，升级为一体化改名分类 + Emby 实时库读取',
        original_location: 'pipeline/staging.py & scripts/backlog_recycle.py',
        issue_summary:
          '原版依赖外部工具做二次整理，需维护多层中转与重复堆积目录并定时回收兜底，链路冗长且易出现目录竞态。',
        remediation:
          '改为内置一体化整理引擎，支持 4 大类（电影/剧集/动漫/纪录片）+ 二级分区直连归档与 Emby 实时库读取/自动刷新闭环。',
        status: 'fixed',
      },
    ];

    // Hydrate persisted SQLite state if previously initialized; otherwise support CLOUDSUB_CLEAN_START
    if (this.db.hasInitialized()) {
      const snap = this.db.loadSnapshot();
      if (snap.cfg) {
        const rawSnapCfg = snap.cfg as Partial<InternalConfig>;
        const rawModeStr = String((snap.cfg as Record<string, unknown>).emby_server_mode || '');
        const migratedFromLegacyStandalone = rawModeStr === 'standalone';
        const normalizedMode: EmbyServerMode =
          rawModeStr === 'pure_standalone' || migratedFromLegacyStandalone
            ? 'pure_standalone'
            : 'proxy';
        this.cfg = {
          ...this.cfg,
          ...(snap.cfg as Partial<InternalConfig>),
          emby_server_mode: normalizedMode,
          category_dirs: {
            ...this.cfg.category_dirs,
            ...(((snap.cfg as Partial<InternalConfig>).category_dirs || {}) as CategoryDirConfig),
          },
          instant_virtual_libs: normalizeVirtualViewKeys(
            (snap.cfg as Partial<InternalConfig>).instant_virtual_libs
          ),
          cloud_scan_extra_roots: Array.isArray(rawSnapCfg.cloud_scan_extra_roots)
            ? rawSnapCfg.cloud_scan_extra_roots
                .filter((r) => r && typeof r.cid === 'string' && r.cid.trim())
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
                }))
            : [],
          cloud_scan_exclude_dirs:
            typeof rawSnapCfg.cloud_scan_exclude_dirs === 'string'
              ? rawSnapCfg.cloud_scan_exclude_dirs.trim()
              : '',
          cloud_scan_read_nfo: Boolean(rawSnapCfg.cloud_scan_read_nfo),
          strm_nfo_mode:
            rawSnapCfg.strm_nfo_mode === 'off' ||
            rawSnapCfg.strm_nfo_mode === 'episode_group_only' ||
            rawSnapCfg.strm_nfo_mode === 'all'
              ? rawSnapCfg.strm_nfo_mode
              : 'episode_group_only',
          strm_nfo_download_images: rawSnapCfg.strm_nfo_download_images !== false,
          strm_nfo_lockdata: rawSnapCfg.strm_nfo_lockdata !== false,
          strm_nfo_overwrite: Boolean(rawSnapCfg.strm_nfo_overwrite),
          smart_polling_enable: rawSnapCfg.smart_polling_enable !== false,
          poll_max_shares_per_run:
            typeof rawSnapCfg.poll_max_shares_per_run === 'number' &&
            Number.isFinite(rawSnapCfg.poll_max_shares_per_run) &&
            rawSnapCfg.poll_max_shares_per_run >= 1
              ? Math.max(1, Math.min(10, Math.floor(rawSnapCfg.poll_max_shares_per_run)))
              : 2,
          poll_max_offline_per_run:
            typeof rawSnapCfg.poll_max_offline_per_run === 'number' &&
            Number.isFinite(rawSnapCfg.poll_max_offline_per_run) &&
            rawSnapCfg.poll_max_offline_per_run >= 1
              ? Math.max(1, Math.min(30, Math.floor(rawSnapCfg.poll_max_offline_per_run)))
              : 12,
          poll_max_pending_per_run:
            typeof rawSnapCfg.poll_max_pending_per_run === 'number' &&
            Number.isFinite(rawSnapCfg.poll_max_pending_per_run) &&
            rawSnapCfg.poll_max_pending_per_run >= 1
              ? Math.max(1, Math.min(10, Math.floor(rawSnapCfg.poll_max_pending_per_run)))
              : 2,
          poll_dedup_episode_per_run: rawSnapCfg.poll_dedup_episode_per_run !== false,
          offline_dead_timeout_sec:
            typeof rawSnapCfg.offline_dead_timeout_sec === 'number' &&
            Number.isFinite(rawSnapCfg.offline_dead_timeout_sec) &&
            rawSnapCfg.offline_dead_timeout_sec >= 15
              ? Math.max(15, Math.min(86400, Math.floor(rawSnapCfg.offline_dead_timeout_sec)))
              : 60,
          dead_magnet_ttl_days:
            typeof rawSnapCfg.dead_magnet_ttl_days === 'number' &&
            Number.isFinite(rawSnapCfg.dead_magnet_ttl_days) &&
            rawSnapCfg.dead_magnet_ttl_days >= 1
              ? Math.max(1, Math.min(365, Math.floor(rawSnapCfg.dead_magnet_ttl_days)))
              : 30,
          quality_ceiling_defaults: normalizeQualityCeilingDefaults(rawSnapCfg.quality_ceiling_defaults),
          upgrade_reject_above_ceiling_remux: Boolean(rawSnapCfg.upgrade_reject_above_ceiling_remux),
          done_upgrade_max_days:
            typeof rawSnapCfg.done_upgrade_max_days === 'number' &&
            Number.isFinite(rawSnapCfg.done_upgrade_max_days) &&
            rawSnapCfg.done_upgrade_max_days >= 0
              ? Math.min(3650, Math.floor(rawSnapCfg.done_upgrade_max_days))
              : 180,
          mikan_enable: Boolean(rawSnapCfg.mikan_enable),
          mikan_base_url:
            typeof rawSnapCfg.mikan_base_url === 'string' && rawSnapCfg.mikan_base_url.trim()
              ? rawSnapCfg.mikan_base_url.trim().replace(/\/+$/, '')
              : MIKAN_DEFAULT_BASE_URL,
          mikan_max_results:
            typeof rawSnapCfg.mikan_max_results === 'number' &&
            Number.isFinite(rawSnapCfg.mikan_max_results) &&
            rawSnapCfg.mikan_max_results >= 1
              ? Math.max(10, Math.min(MIKAN_MAX_RESULTS_CAP, Math.floor(rawSnapCfg.mikan_max_results)))
              : MIKAN_DEFAULT_MAX_RESULTS,
          mikan_html_timeout_sec:
            typeof rawSnapCfg.mikan_html_timeout_sec === 'number' &&
            Number.isFinite(rawSnapCfg.mikan_html_timeout_sec) &&
            rawSnapCfg.mikan_html_timeout_sec >= 1
              ? Math.max(
                  MIKAN_MIN_HTML_TIMEOUT_SEC,
                  Math.min(MIKAN_MAX_HTML_TIMEOUT_SEC, Math.floor(rawSnapCfg.mikan_html_timeout_sec))
                )
              : MIKAN_DEFAULT_HTML_TIMEOUT_SEC,
          mikan_proxy: typeof rawSnapCfg.mikan_proxy === 'string' ? rawSnapCfg.mikan_proxy.trim() : '',
          mikan_preferred_subgroups:
            typeof rawSnapCfg.mikan_preferred_subgroups === 'string'
              ? rawSnapCfg.mikan_preferred_subgroups.trim()
              : '',
          special_merge_to_tv_s00:
            typeof rawSnapCfg.special_merge_to_tv_s00 === 'boolean'
              ? rawSnapCfg.special_merge_to_tv_s00
              : ROUND5_CONFIG_DEFAULTS.special_merge_to_tv_s00,
          strm_auto_clean_out_of_range:
            typeof rawSnapCfg.strm_auto_clean_out_of_range === 'boolean'
              ? rawSnapCfg.strm_auto_clean_out_of_range
              : ROUND5_CONFIG_DEFAULTS.strm_auto_clean_out_of_range,
          strm_dead_check_enable:
            typeof rawSnapCfg.strm_dead_check_enable === 'boolean'
              ? rawSnapCfg.strm_dead_check_enable
              : ROUND5_CONFIG_DEFAULTS.strm_dead_check_enable,
          job_strm_cloud_reconcile_hours:
            typeof rawSnapCfg.job_strm_cloud_reconcile_hours === 'number' &&
            Number.isFinite(rawSnapCfg.job_strm_cloud_reconcile_hours) &&
            rawSnapCfg.job_strm_cloud_reconcile_hours >= 1
              ? Math.max(1, Math.min(168, Math.floor(rawSnapCfg.job_strm_cloud_reconcile_hours)))
              : ROUND5_CONFIG_DEFAULTS.job_strm_cloud_reconcile_hours,
          staging_scan_max_videos:
            typeof rawSnapCfg.staging_scan_max_videos === 'number' &&
            Number.isFinite(rawSnapCfg.staging_scan_max_videos) &&
            rawSnapCfg.staging_scan_max_videos >= 1
              ? Math.max(100, Math.min(5000, Math.floor(rawSnapCfg.staging_scan_max_videos)))
              : ROUND6_CONFIG_DEFAULTS.staging_scan_max_videos,
          staging_offline_owner_first:
            typeof rawSnapCfg.staging_offline_owner_first === 'boolean'
              ? rawSnapCfg.staging_offline_owner_first
              : ROUND6_CONFIG_DEFAULTS.staging_offline_owner_first,
          staging_clean_small_ad_videos:
            typeof rawSnapCfg.staging_clean_small_ad_videos === 'boolean'
              ? rawSnapCfg.staging_clean_small_ad_videos
              : ROUND6_CONFIG_DEFAULTS.staging_clean_small_ad_videos,
          staging_reconcile_verify_presence:
            typeof rawSnapCfg.staging_reconcile_verify_presence === 'boolean'
              ? rawSnapCfg.staging_reconcile_verify_presence
              : ROUND6_CONFIG_DEFAULTS.staging_reconcile_verify_presence,
          offline_selective_download:
            typeof rawSnapCfg.offline_selective_download === 'boolean'
              ? rawSnapCfg.offline_selective_download
              : false,
        };
        if (migratedFromLegacyStandalone) {
          this.addLog(
            'INFO',
            '模式迁移',
            '检测到旧版「独立内置 Emby」配置，已自动平滑迁移为「纯独立模式（兼容三方 Emby 客户端）」'
          );
        }
      }
      this.syncTmdbNetworkConfig();
      if (snap.secrets) {
        this.secrets = { ...this.secrets, ...(snap.secrets as Partial<InternalSecrets>) };
        // Auto-strip legacy hardcoded demo external tokens if persisted from an older build
        const legacyDemo = new Set(['ro_cloudsub_demo_readonly', 'cs_cloudsub_demo_rw']);
        if (
          Array.isArray(this.secrets.ext_tokens) &&
          this.secrets.ext_tokens.length > 0 &&
          this.secrets.ext_tokens.every((tk) => legacyDemo.has(tk))
        ) {
          this.secrets.ext_tokens = envExtTokens;
        }
      }
      if (typeof snap.wordsReplaceText === 'string') {
        this.wordsReplaceText = snap.wordsReplaceText;
      }
      if (Array.isArray(snap.jobs) && snap.jobs.length > 0) {
        const defaultJobs = this.jobs;
        // Remove retired dummy 'audit' job and ensure all current jobs exist
        this.jobs = snap.jobs.filter((j) => j.key !== 'audit');
        for (const dj of defaultJobs) {
          if (!this.jobs.some((j) => j.key === dj.key)) {
            this.jobs.push(dj);
          }
        }
      }
      this.syncJobsWithConfig();
      this.subs = (snap.subs || []).map((s) => {
        const display = (s.official || s.title || '').trim() || `TMDB #${s.tmdb_id}`;
        return { ...s, title: (s.title || display).trim(), official: display };
      });
      this.found = snap.found || [];
      // Crash-residual guard: strip heavy staging_files arrays from already-closed pending history items on startup
      this.pending = (snap.pending || []).map((p) =>
        p.state !== 'wait' && p.staging_files?.length ? { ...p, staging_files: undefined } : p
      );
      this.suspects = snap.suspects || [];
      this.library = snap.library || [];
      this.ingested = snap.ingested || [];
      this.archiveLedger = snap.archiveLedger || [];
      this.instantTasks = (snap.instantTasks || []).map((task) =>
        task.status === 'searching'
          ? { ...task, status: 'failed', stage_msg: '服务重启中断了进行中的即时入库任务，可重新触发' }
          : task
      );
      this.offlineTasks = Array.isArray(snap.offlineTasks) ? snap.offlineTasks : [];
      // In-memory backfill for legacy found magnet records missing explicit source using offlineTasks by BTIH
      if (this.found.length > 0 && this.offlineTasks.length > 0) {
        const offlineSourceByHash = new Map<string, 'mikan' | 'pansou' | 'manual'>();
        for (const task of this.offlineTasks) {
          const h = (task.info_hash || extractMagnetInfoHash(task.magnet || '')).toLowerCase();
          if (!h || offlineSourceByHash.has(h)) continue;
          const mapped =
            task.source === 'mikan'
              ? 'mikan'
              : task.source === 'pansou'
                ? 'pansou'
                : 'manual';
          offlineSourceByHash.set(h, mapped);
        }
        for (const rec of this.found) {
          if (!rec.source && isValidMagnetUrl(rec.url)) {
            const h = extractMagnetInfoHash(rec.url).toLowerCase();
            const inferred = h ? offlineSourceByHash.get(h) : undefined;
            if (inferred) {
              rec.source = inferred;
            }
          }
        }
      }
      this.logs = snap.logs || [];
      // Auto-heal any legacy stale '华语' region on unmistakably Western/JP-KR titles (e.g. 蜘蛛侠：崭新之日)
      let healedRegions = 0;
      for (const s of this.subs) {
        if (!s.category_override) {
          const nextReg = inferSmartRegion({
            region: s.region,
            title: s.official || s.title,
            alias: s.alias,
            overview: s.overview,
          });
          if (nextReg !== s.region) {
            s.region = nextReg;
            healedRegions += 1;
          }
        }
      }
      this.syncSequenceCounters(snap.idCounters);
      const activeSubIdsOnBoot = new Set(
        this.subs.filter((s) => s.status === 'active').map((s) => s.id)
      );
      const beforeSuspects = this.suspects.length;
      this.suspects = this.suspects.filter((sp) => activeSubIdsOnBoot.has(sp.sub_id));
      let clearedNonActiveRounds = false;
      for (const s of this.subs) {
        if (s.status !== 'active' && (s.skip_rounds || s.miss_rounds)) {
          s.skip_rounds = 0;
          s.miss_rounds = 0;
          clearedNonActiveRounds = true;
        }
      }
      this.reconcileAllSubscriptionsRealCounts({ silent: false });
      this.recomputeAllDoneGraduations({ silent: true });
      this.refreshAllSubscriptionPollingTiers();
      this.getLibraryRectifyService().loadScanCacheFromDb();
      if (healedRegions > 0 || this.suspects.length !== beforeSuspects || clearedNonActiveRounds) {
        this.persist();
      }
    } else {
      const cleanStart = String(process.env.CLOUDSUB_CLEAN_START || '').toLowerCase() === 'true';
      if (cleanStart) {
        this.subs = [];
        this.found = [];
        this.pending = [];
        this.suspects = [];
        this.library = [];
        this.ingested = [];
        this.archiveLedger = [];
        this.logs = [
          {
            id: 1,
            ts: nowSec(),
            level: 'INFO',
            stage: '系统启动',
            msg: `已以纯净生产模式初始化 SQLite 数据库（${this.db.dbPath}），请在「系统设置」配置 TMDB、PanSou、115 与 Emby。`,
          },
        ];
      }
      this.syncTmdbNetworkConfig();
      this.syncSequenceCounters();
      this.persist();
      this.db.markInitialized();
    }

    // Register 115 cookie-expiry / risk-backoff alert hook (throttled to once per 6h per alert kind)
    const alertCooldown = new Map<string, number>();
    set115AlertHook((kind, detail) => {
      this.addLog('WARN', kind === 'cookie_expired' ? '115凭据告警' : '115风控保护', detail);
      const nowMs = Date.now();
      const lastSent = alertCooldown.get(kind) || 0;
      if (nowMs - lastSent < 6 * 3600 * 1000) return;
      alertCooldown.set(kind, nowMs);
      if (this.cfg.wecom_corpid && this.secrets.wecom_secret) {
        void this.sendWecomNotice({
          kind: 'alert',
          badge: '115 告警',
          title: kind === 'cookie_expired' ? '115 Cookie 已过期' : '115 触发风控限流退避',
          subtitle: detail,
          jumpUrl: this.cfg.public_url,
          btnText: '去处理',
          fields: [
            { label: '告警类型', value: kind === 'cookie_expired' ? '凭据失效' : '风控限流保护', icon: '🚨', highlight: true },
            { label: '建议操作', value: '请检查 115 扫码登录状态，或适当放宽轮询频率', icon: '🛠️' },
          ],
          footer: `${new Date().toLocaleString('zh-CN', { hour12: false })} · CloudSub`,
        });
      }
      this.persist();
    });

    setAliAlertHook((kind, detail) => {
      this.addLog('WARN', kind === 'auth_expired' ? '阿里凭据告警' : '阿里风控保护', detail);
      const nowMs = Date.now();
      const key = `ali_${kind}`;
      const lastSent = alertCooldown.get(key) || 0;
      if (nowMs - lastSent < 6 * 3600 * 1000) return;
      alertCooldown.set(key, nowMs);
      if (this.cfg.wecom_corpid && this.secrets.wecom_secret) {
        void this.sendWecomNotice({
          kind: 'alert',
          badge: '阿里告警',
          title: kind === 'auth_expired' ? '阿里云盘凭据已失效' : '阿里云盘触发风控限流退避',
          subtitle: detail,
          jumpUrl: this.cfg.public_url,
          btnText: '去处理',
          fields: [
            { label: '告警类型', value: kind === 'auth_expired' ? '认证熔断' : '风控限流保护', icon: '🚨', highlight: true },
            { label: '建议操作', value: '请前往面板「网盘与分类路径」重新扫码登录或放宽频率', icon: '🛠️' },
          ],
          footer: `${new Date().toLocaleString('zh-CN', { hour12: false })} · CloudSub`,
        });
      }
      this.persist();
    });
  }

  async sendWecomNotice(
    notice: WecomRichNotice,
    styleOverride?: WecomMsgStyle
  ): Promise<{ ok: boolean; actualStyle: WecomMsgStyle; msg: string }> {
    return sendWecomRichReal(
      {
        corpid: this.cfg.wecom_corpid,
        secret: this.secrets.wecom_secret,
        agentid: this.cfg.wecom_agentid,
        touser: this.cfg.wecom_touser,
        proxy: this.cfg.wecom_proxy,
        style: styleOverride || this.cfg.wecom_style || 'news',
      },
      notice
    );
  }

  protected syncSequenceCounters(persisted?: IdCounters | null): void {
    const maxId = (arr: Array<{ id: number }>, base: number) =>
      arr.reduce((m, x) => (x.id > m ? x.id : m), base);
    this.nextSubId = Math.max(this.nextSubId, persisted?.sub || 0, maxId(this.subs, 10));
    this.nextFoundId = Math.max(this.nextFoundId, persisted?.found || 0, maxId(this.found, 100));
    this.nextLogId = Math.max(this.nextLogId, persisted?.log || 0, maxId(this.logs, 200));
    this.nextLedgerId = Math.max(this.nextLedgerId, persisted?.ledger || 0, maxId(this.archiveLedger, 30));
    this.nextIngestId = Math.max(this.nextIngestId, persisted?.ingest || 0, maxId(this.ingested, 40));
    this.nextPendingId = maxId(this.pending, 20);
    this.nextInstantId = maxId(this.instantTasks, 0);
    this.nextOfflineTaskId = maxId(this.offlineTasks, 0);
  }

  /**
   * Coalesced SQLite persistence: collapses rapid back-to-back mutations (e.g. inside
   * batch loops) into a single SQLite transaction (350ms debounce, 1500ms max-wait ceiling).
   * Pass `{ immediate: true }` for critical settings/backup mutations or call `flushPersist()`
   * during graceful shutdown.
   */
  persist(opts?: { immediate?: boolean }): void {
    this.persistDirty = true;
    const now = Date.now();
    if (!this.persistFirstDirtyAt) this.persistFirstDirtyAt = now;

    if (opts?.immediate || now - this.persistFirstDirtyAt >= 1500) {
      this.flushPersist();
      return;
    }

    if (this.persistTimer) {
      clearTimeout(this.persistTimer);
    }
    const remainingMaxWait = Math.max(20, 1500 - (now - this.persistFirstDirtyAt));
    const delayMs = Math.min(350, remainingMaxWait);
    this.persistTimer = setTimeout(() => {
      this.flushPersist();
    }, delayMs);
    // Do not keep CLI scripts or short-lived processes alive waiting for a flush timer
    if (typeof this.persistTimer.unref === 'function') {
      this.persistTimer.unref();
    }
  }

  /**
   * Immediately flushes any pending dirty state to SQLite synchronously.
   */
  flushPersist(): void {
    if (this.persistTimer) {
      clearTimeout(this.persistTimer);
      this.persistTimer = null;
    }
    if (!this.persistDirty) return;
    this.persistDirty = false;
    this.persistFirstDirtyAt = 0;
    try {
      this.db.saveAll({
        cfg: this.cfg as unknown as Record<string, unknown>,
        secrets: this.secrets as unknown as Record<string, unknown>,
        wordsReplaceText: this.wordsReplaceText,
        subs: this.subs,
        found: this.found,
        pending: this.pending,
        suspects: this.suspects,
        library: this.library,
        ingested: this.ingested,
        archiveLedger: this.archiveLedger,
        instantTasks: this.instantTasks,
        offlineTasks: this.offlineTasks,
        logs: this.logs,
        jobs: this.jobs.map(({ running: _running, running_since: _runningSince, ...persisted }) => persisted),
        idCounters: {
          sub: this.nextSubId,
          found: this.nextFoundId,
          ledger: this.nextLedgerId,
          ingest: this.nextIngestId,
          log: this.nextLogId,
        },
      });
      this.persistFlushCount += 1;
    } catch (err) {
      this.persistDirty = true;
      console.error('[CloudSub] Failed to persist SQLite state:', err);
    }
  }

  /** Diagnostics counter for tests / telemetry */
  getPersistStats(): { dirty: boolean; flushCount: number } {
    return { dirty: this.persistDirty, flushCount: this.persistFlushCount };
  }

  clearDemoData(): void {
    this.subs = [];
    this.found = [];
    this.pending = [];
    this.suspects = [];
    this.library = [];
    this.ingested = [];
    this.archiveLedger = [];
    this.instantTasks = [];
    this.offlineTasks = [];
    this.logs = [];
    for (const job of this.jobs) {
      job.last_run_at = 0;
      job.last_status = 'idle';
      job.last_summary = '尚未执行，等待后台调度或手动触发';
    }
    this.syncJobsWithConfig();
    this.addLog('INFO', '纯净重置', '已清空内置演示数据并保留网盘/服务配置，系统已进入纯净生产状态');
    this.persist();
  }

  addLog(level: LogLevel, stage: string, msg: string): LogEntry {
    const entry: LogEntry = {
      id: ++this.nextLogId,
      ts: nowSec(),
      level,
      stage,
      msg,
    };
    this.logs.unshift(entry);
    if (this.logs.length > 500) {
      this.logs.length = 500;
    }
    return entry;
  }

  set115Cookie(cookie: string, loginApp = ''): string {
    this.secrets.cookie115 = cookie;
    this.cfg.p115_login_app = loginApp;
    const uidMatch = cookie.match(/(?:^|;\s*)UID=([^;]+)/i);
    const rawUid = uidMatch ? uidMatch[1].trim() : '';
    const mainId = rawUid.split('_')[0] || '';
    if (mainId.length >= 6) {
      this.cfg.p115_uid_masked = `${mainId.slice(0, 3)}***${mainId.slice(-2)}`;
    } else if (mainId) {
      this.cfg.p115_uid_masked = `${mainId.slice(0, 2)}***`;
    } else {
      this.cfg.p115_uid_masked = '已写入';
    }
    this.persist();
    return this.cfg.p115_uid_masked;
  }

  syncTmdbNetworkConfig(): void {
    setTmdbNetworkConfig({
      proxyUrl: this.cfg.tmdb_proxy || '',
      imageBase: this.cfg.tmdb_image_base || 'https://image.tmdb.org',
    });
  }

  getSafeConfig(): SafeConfig {
    return {
      ...this.cfg,
      tmdb_proxy: maskProxyUrlForDisplay(this.cfg.tmdb_proxy || ''),
      mikan_proxy: maskProxyUrlForDisplay(this.cfg.mikan_proxy || ''),
      instant_virtual_libs: normalizeVirtualViewKeys(this.cfg.instant_virtual_libs),
      category_dirs: { ...this.cfg.category_dirs },
      quality_ceiling_defaults: normalizeQualityCeilingDefaults(this.cfg.quality_ceiling_defaults),
      cloud_scan_extra_roots: (this.cfg.cloud_scan_extra_roots || []).map((r) => ({ ...r })),
      has_115cookie: Boolean(this.secrets.cookie115),
      p115_login_app: this.cfg.p115_login_app,
      p115_uid_masked: this.cfg.p115_uid_masked,
      has_ali: Boolean(this.secrets.ali_refresh_token),
      has_tmdb_key: Boolean(this.secrets.tmdb_api_key),
      has_emby_key: Boolean(this.secrets.emby_api_key),
      has_emby_standalone_password: Boolean(
        this.secrets.emby_standalone_password_hash || (process.env.CLOUDSUB_EMBY_PASSWORD || '').trim()
      ),
      has_llm_key: Boolean(this.secrets.llm_api_key),
      has_llm_search_key: Boolean(this.secrets.llm_search_api_key),
      has_wecom_secret: Boolean(this.secrets.wecom_secret),
      ext_token_count: this.secrets.ext_tokens.length,
      db_path: this.db.dbPath,
      strm_count: countStrmFiles(this.cfg.strm_dir, [this.cfg.instant_temp_subdir || '_temp']),
      strm_nfo_job: this.getStrmNfoJobState(),
      emby_proxy_status: embyProxyManager.getStatus(),
      web_auth_enabled: Boolean((process.env.CLOUDSUB_WEB_PASSWORD || '').trim()),
    };
  }

  verifyExtToken(rawToken: string): { ok: boolean; perm?: 'ro' | 'rw'; error?: string } {
    if (!rawToken) return { ok: false, error: '缺少 X-CloudSub-Token' };
    if (this.secrets.ext_tokens.length === 0) {
      return { ok: false, error: '未配置对外 API Token' };
    }
    const incoming = Buffer.from(rawToken, 'utf8');
    for (const allowed of this.secrets.ext_tokens) {
      const target = Buffer.from(allowed, 'utf8');
      if (incoming.length === target.length && crypto.timingSafeEqual(incoming, target)) {
        return { ok: true, perm: allowed.startsWith('ro_') ? 'ro' : 'rw' };
      }
    }
    return { ok: false, error: 'Token 无效' };
  }

  generateExtToken(readonly: boolean): { token: string; perm: 'ro' | 'rw'; total: number } {
    const prefix = readonly ? 'ro' : 'cs';
    const token = `${prefix}_${crypto.randomBytes(20).toString('hex')}`;
    this.secrets.ext_tokens = [...this.secrets.ext_tokens, token];
    this.addLog(
      'INFO',
      '对外API令牌',
      `已生成新的${readonly ? '只读 (ro_)' : '读写 (cs_)'}外部访问 Token（当前共 ${this.secrets.ext_tokens.length} 个）`
    );
    this.persist();
    return { token, perm: readonly ? 'ro' : 'rw', total: this.secrets.ext_tokens.length };
  }

  clearExtTokens(): void {
    this.secrets.ext_tokens = [];
    this.addLog('INFO', '对外API令牌', '已清空全部对外 API Token，外部 /api/ext/* 接口已禁用');
    this.persist();
  }

  recordDeadMagnetHash(params: {
    infoHash: string;
    reason: string;
    subId?: number;
    note?: string;
    ttlDays?: number;
    nowEpochSec?: number;
  }): DeadMagnetRecord | null {
    const hash = String(params.infoHash || '').trim().toLowerCase();
    if (!hash) return null;
    const now = params.nowEpochSec ?? nowSec();
    const ttlDays = Math.max(
      1,
      Math.min(365, Math.round(Number(params.ttlDays ?? this.cfg.dead_magnet_ttl_days ?? 30) || 30))
    );
    const rec: DeadMagnetRecord = {
      info_hash: hash,
      reason: String(params.reason || '磁力云下载超时或失败').trim().slice(0, 300),
      sub_id: Math.floor(Number(params.subId || 0)),
      note: String(params.note || '').trim().slice(0, 500),
      created_at: now,
      expires_at: now + ttlDays * 86400,
    };
    this.db.upsertDeadMagnetHash(rec);
    // Also mark any matching waiting pending item as dead_link so it cannot be accidentally re-confirmed
    for (const p of this.pending) {
      if (p.state !== 'wait') continue;
      if (isValidMagnetUrl(p.url) && extractMagnetInfoHash(p.url).toLowerCase() === hash) {
        p.state = 'ignored';
        p.reviewed_by = 'dead_link';
        p.reviewed_at = now;
        p.link_status = 'dead';
        p.link_check_msg = `磁力死链已拉黑：${rec.reason}`;
        p.link_checked_at = now;
      }
    }
    return rec;
  }

  removeDeadMagnetHash(infoHash: string): boolean {
    const hash = String(infoHash || '').trim().toLowerCase();
    if (!hash) return false;
    return this.db.removeDeadMagnetHash(hash);
  }

  isDeadMagnetHash(infoHash: string, nowEpochSec = nowSec()): boolean {
    const hash = String(infoHash || '').trim().toLowerCase();
    if (!hash) return false;
    return Boolean(this.db.getDeadMagnetHash(hash, nowEpochSec));
  }

  getDeadMagnetHashSet(nowEpochSec = nowSec()): Set<string> {
    return this.db.getActiveDeadMagnetHashes(nowEpochSec);
  }

  listDeadMagnetHashes(limit = 200): DeadMagnetRecord[] {
    return this.db.listDeadMagnetHashes({ nowEpochSec: nowSec(), limit });
  }

}

applySchedulerMethods(CloudSubStore);
applyLibraryMethods(CloudSubStore);
applyBackupAuditMethods(CloudSubStore);
applyStrmNfoMethods(CloudSubStore);
applyStandaloneMethods(CloudSubStore);
applyInstantMethods(CloudSubStore);
applyVirtualPlayMethods(CloudSubStore);
applyTransferMethods(CloudSubStore);
applySubscriptionMethods(CloudSubStore);
applyPendingMethods(CloudSubStore);
applySubscriptionPollMethods(CloudSubStore);
export const store = new CloudSubStore();
