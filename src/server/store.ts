import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type {
  ArchivedWorkReceipt,
  ArchiveLedgerEntry,
  AuditFinding,
  CategoryDirConfig,
  CloudDirItem,
  CloudEnrichJobState,
  CloudKind,
  CloudLibraryViewSummary,
  CloudMediaTitle,
  CloudScanExtraRoot,
  CloudScanReport,
  DiagnosticCheckItem,
  DiscoveredSeriesCandidate,
  EmbyCoverPosterSort,
  EmbyCoverRecipe,
  EmbyServerMode,
  FoundRecord,
  FunctionalAuditAiScope,
  FunctionalAuditFinding,
  FunctionalAuditMode,
  FunctionalAuditState,
  IngestedItem,
  InstantIngestTask,
  JobStatusItem,
  LibraryItem,
  LlmProfileMode,
  LlmSearchProvider,
  LibraryItemManageDetail,
  LibraryRectifyApplyResult,
  LibraryRectifyItem,
  LibraryRectifyScanResult,
  LibraryRectifyTargetRoot,
  LibraryRectifyTaskState,
  LogEntry,
  LogLevel,
  ManualShareInspectResult,
  ManualShareWorkPreview,
  MediaCategory,
  MediaRegion,
  MediaType,
  PanSouItem,
  PendingItem,
  PendingStagedFileRef,
  PosterDeliveryMode,
  RankingItem,
  RectifyMediaCandidate,
  SafeConfig,
  StandaloneSessionInfo,
  StandaloneWatchState,
  SubSource,
  Subscription,
  SuspectCandidateSample,
  SuspectItem,
  VirtualLibSourceMode,
  VirtualViewKey,
  WecomMsgStyle,
} from '../types/cloudsub.ts';
import { CloudSubDatabase } from './db.ts';
import { runAutoUpdateEmbyCoversReal, type AutoCoverUpdateResult } from './embyCoverAuto.ts';
import {
  buildReadOnlySelfCheckReport,
  FunctionalAuditManager,
  performWebSearchForAi,
  type ReadOnlySelfCheckReportResult,
} from './functionalAudit.ts';
import {
  collectProtected115Cids,
  deleteLibraryResourcesReal,
  inspectLibraryItemFiles,
  regenerateLibraryItemStrmReal,
  type DeleteLibraryResourcesParams,
  type DeleteLibraryResourcesResult,
  type LibraryManageStoreCtx,
} from './libraryManage.ts';
import {
  computeStandaloneSessionId,
  enrichCloudTitlesMetadataReal,
  enrichSingleCloudTitleReal,
  needsCloudTitleEnrichment,
  pruneStandaloneRuntimeCaches,
  scan115CloudLibraryReal,
  toCloudLibraryViewSummaries,
  toSafeStandaloneSessions,
  upsertCloudLibraryEntry,
  type StandaloneSessionRecord,
} from './embyStandalone.ts';
import {
  apply115LibraryRectifyReal,
  archive115StagingReal,
  archivePendingStagedItem115Real,
  callLlmReal,
  checkEmbyConnectionReal,
  checkin115Real,
  clean115ExpiredStagingReal,
  delete115Real,
  detectTmdbCrossFormatConflictReal,
  fetchEmbyItemPlayableSourcesReal,
  fetchEmbyLibraryReal,
  fetchTmdbAlternativeTitles,
  fetchTmdbDetail,
  get115QueueStats,
  get115RateLimitState,
  getAliRateLimitState,
  hasActive115Receive,
  inspect115ShareReal,
  isValidCloudShareUrl,
  list115FilesReal,
  merge115DuplicateFoldersReal,
  receiveAndArchive115Real,
  refreshAliTokenReal,
  registerCloud115IndexBackend,
  runWith115Priority,
  scan115LibraryAuditReal,
  searchPanSouReal,
  searchTmdb,
  set115AlertHook,
  setAliAlertHook,
  smartResolveTmdbCandidate,
  splitCloudPathSegments,
  triggerEmbyRefreshReal,
  validateServiceUrl,
  validateServiceUrlAsync,
  verifyShareLinkAliveReal,
  type LibraryRectifyExecPlan,
} from './drivers.ts';
import {
  buildCompanionTmdbQueries,
  buildPanSouSearchKeywords,
  classifyMediaCategory,
  evaluateCandidatePriorityAndDedup,
  evaluateMatchAndNaming,
  extractSafeTmdbAliases,
  extractShareWorkBuckets,
  inferSmartRegion,
  isGenericCompanionContainerFolder,
  isNoiseOrEpisodeRangeTitle,
  mergeAliasStrings,
  normalizeText,
  parseWordsReplaceText,
  scoreCompanionTmdbCandidate,
  splitAliasList,
} from './matcher.ts';
import {
  aliShareRapidTransferTo115Real,
  cleanAliTempDirReal,
  discardCachedAliShareVideos,
  inspectAliShareReal,
  pruneExpiredAliShareVideosCache,
  pruneRapid115Caches,
} from './rapid115.ts';
import {
  discardShareProbeSnapshot,
  getShareProbeSnapshot,
  pruneExpiredShareProbeSnapshots,
  putFullShareProbeSnapshot,
} from './shareProbeCache.ts';
import { sanitizeSeasonMap } from './rectifyCore.ts';
import { sanitizeSeasonMap } from './rectifyCore.ts';
import { embyProxyManager } from './embyProxy.ts';
import {
  DEFAULT_VIRTUAL_VIEW_KEYS,
  fetchTmdbRichDetailCached,
  normalizeVirtualViewKeys,
  pruneExpiredVirtualCaches,
  type ParsedVirtualItemId,
  type VirtualPlayOutcome,
} from './embyVirtual.ts';
import {
  isSyntheticExternalId,
  resolveExternalToTmdb,
  searchDomesticExternal,
  wrapPosterForWebProxy,
} from './externalRankings.ts';
import { prunePosterHotMemCache } from './posterCache.ts';
import {
  cleanupTempStrmSubdir,
  computeSimpleQualityRank,
  countLocalArchivedEpisodesForShow,
  countStrmFiles,
  deleteLocalStrmRelPaths,
  extractEpisodeKeyFromMediaName,
  findLocalPickCodeForShowEpisode,
  listExistingLocalEpisodeRanks,
  listLocalStrmEpisodesForMedia,
  pruneExpiredStreamCaches,
  reconcileStrmFromCloud115DbReal,
  resolvePickCodeFromEmbyMediaPath,
  resolveSafeStrmPath,
  sanitizeFsSegment,
  sync115LibraryToStrmReal,
  syncLocalStrmForRectifiedPlansReal,
  writeStrmFile,
  type LocalStrmPlayEpisode,
} from './strm.ts';
import {
  applyLocalStrmRectifyReal,
  scanLocalStrmAuditReal,
  type LocalStrmRectifyExecPlan,
} from './localStrmRectify.ts';
import {
  maskProxyUrlForDisplay,
  setTmdbNetworkConfig,
  validateTmdbImageBase,
  validateTmdbProxyUrl,
} from './tmdbHttp.ts';
import { sendWecomRichReal, summarizeArchivedEpisodes, type WecomRichNotice } from './wecom.ts';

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
  min_score: number;
  auto_transfer: boolean;
  done_action: 'stop' | 'remove' | 'keep';
  done_poll_hours: number;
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
  upgrade_delete_old: boolean;
  tmdb_base: string;
  tmdb_proxy: string;
  tmdb_image_base: string;
  pansou_url: string;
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
}

const POSTER_XIANXIA = '/src/assets/images/poster_xianxia_chronicle_1795964345344.jpg';
const POSTER_SCIFI = '/src/assets/images/poster_scifi_odyssey_1795964345708.jpg';
const POSTER_NOIR = '/src/assets/images/poster_noir_detective_1795964346439.jpg';
const POSTER_DYNASTY = '/src/assets/images/poster_historical_dynasty_1795964349659.jpg';
const POSTER_ALPINE = '/src/assets/images/poster_alpine_thriller_1795964349307.jpg';
const POSTER_FANTASY = '/src/assets/images/poster_fantasy_journey_1795964350079.jpg';

const nowSec = () => Math.floor(Date.now() / 1000);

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
  wordsReplaceText: string;
  pushFail: string;
  auditFindings: AuditFinding[];
  readonly db: CloudSubDatabase;

  private nextSubId = 10;
  private nextFoundId = 100;
  private nextLogId = 200;
  private nextLedgerId = 30;
  private nextIngestId = 40;
  private nextPendingId = 20;
  private nextInstantId = 1;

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

  private rectifyScanCache = new Map<
    string,
    {
      createdAt: number;
      scope: 'cloud_115' | 'local_strm';
      items: LibraryRectifyItem[];
      plans: Record<string, LibraryRectifyExecPlan>;
      localPlans?: Record<string, LocalStrmRectifyExecPlan>;
      scanResult?: LibraryRectifyScanResult;
    }
  >();

  private rectifyTask: LibraryRectifyTaskState = {
    phase: 'idle',
    jobId: '',
    mode: 'full',
    startedAt: 0,
    updatedAt: 0,
    stageLabel: '就绪',
    currentPath: '',
    scannedDirs: 0,
    scannedShows: 0,
    scannedVideos: 0,
    foundIssues: 0,
    appliedDone: 0,
    appliedTotal: 0,
    appliedSucceeded: 0,
    appliedFailed: 0,
    queueWaitHigh: 0,
    queueWaitNormal: 0,
    backoffSec: 0,
    recentEvents: [],
  };
  private rectifyCancelRequested = false;
  private virtualPlayInFlight = new Map<string, Promise<VirtualPlayOutcome>>();
  private pansouSearchCache = new Map<
    string,
    { items: PanSouItem[]; checkedLinks: boolean; cachedAt: number }
  >();
  private tmdbStatusRefreshAt = new Map<number, number>();
  private tmdbAliasRefreshAt = new Map<number, number>();
  private manualAliasEditedSubIds = new Set<number>();
  private persistTimer: ReturnType<typeof setTimeout> | null = null;
  private persistDirty = false;
  private persistFirstDirtyAt = 0;
  private persistFlushCount = 0;
  private promotingVirtualKeys = new Set<string>();
  private embyPostRefreshTimer: ReturnType<typeof setTimeout> | null = null;
  private embyPostRefreshInFlight = false;
  private standaloneServerIdCache = '';
  private standaloneCloudTitlesCache: CloudMediaTitle[] | null = null;
  private standaloneWatchStatesCache: Record<string, StandaloneWatchState> | null = null;
  private standaloneSessionsCache: StandaloneSessionRecord[] | null = null;
  private standaloneLastScanAt = 0;
  private standaloneLastScanReport: CloudScanReport | null = null;
  private standaloneScanReportLoaded = false;
  private cloudEnrichJob: CloudEnrichJobState = {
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
  private cloudEnrichQueueIds: string[] = [];
  private cloudEnrichPauseRequested = false;
  private cloudEnrichLoopPromise: Promise<void> | null = null;
  private functionalAuditMgr: FunctionalAuditManager | null = null;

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
      min_score: 0.72,
      auto_transfer: true,
      done_action: 'keep',
      done_poll_hours: 480,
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
      upgrade_delete_old: false,
      tmdb_base: process.env.TMDB_BASE || 'https://api.themoviedb.org/3',
      tmdb_proxy: process.env.TMDB_PROXY || '',
      tmdb_image_base: process.env.TMDB_IMAGE_BASE || 'https://image.tmdb.org',
      pansou_url: process.env.PANSOU_URL || '',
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
        key: 'strm_sync',
        name: 'STRM 定时核对补缺',
        interval_label: '每 6 小时',
        enabled: true,
        last_run_at: 0,
        last_status: 'idle',
        last_summary: '直读本地 115 数据库索引核对并补齐缺失 STRM（首次无索引时自动云端全量建库一次）',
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
      this.syncSequenceCounters();
      this.reconcileAllSubscriptionsRealCounts({ silent: false });
      this.loadRectifyScanCacheFromDb();
      if (healedRegions > 0) this.persist();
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

  private syncSequenceCounters(): void {
    const maxId = (arr: Array<{ id: number }>, base: number) =>
      arr.reduce((m, x) => (x.id > m ? x.id : m), base);
    this.nextSubId = maxId(this.subs, 10);
    this.nextFoundId = maxId(this.found, 100);
    this.nextLogId = maxId(this.logs, 200);
    this.nextLedgerId = maxId(this.archiveLedger, 30);
    this.nextIngestId = maxId(this.ingested, 40);
    this.nextPendingId = maxId(this.pending, 20);
    this.nextInstantId = maxId(this.instantTasks, 0);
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
        logs: this.logs,
        jobs: this.jobs,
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

  /**
   * Unified helper to sync authoritative TMDB region/alias/genres/season_map corrections
   * discovered during either 115 Cloud Rectify or Local STRM Rectify back to subscriptions.
   */
  private applyRectifySubCorrections(
    corrections: Array<{
      subId: number;
      region?: Subscription['region'];
      alias?: string;
      genres?: string[];
      tmdbId?: number;
      seasonMap?: Subscription['season_map'];
    }>,
    sourceLabel: string
  ): void {
    for (const corr of corrections) {
      const sub = this.subs.find((s) => s.id === corr.subId);
      if (!sub) continue;
      const prevRegion = sub.region;
      if (corr.region && corr.region !== sub.region) sub.region = corr.region;
      if (corr.alias && !sub.alias) sub.alias = corr.alias;
      if (corr.genres && corr.genres.length > 0) sub.genres = corr.genres;
      if (
        corr.seasonMap &&
        corr.seasonMap.length > 0 &&
        (!sub.season_map || sub.season_map.length === 0 || corr.seasonMap.length > sub.season_map.length)
      ) {
        sub.season_map = corr.seasonMap;
      }
      if (
        corr.tmdbId &&
        corr.tmdbId > 0 &&
        !this.subs.some((o) => o.id !== sub.id && o.tmdb_id === corr.tmdbId && o.media_type === sub.media_type)
      ) {
        sub.tmdb_id = corr.tmdbId;
      }
      if (corr.region && corr.region !== prevRegion) {
        this.addLog(
          'INFO',
          '订阅分区纠偏',
          `${sourceLabel}已自动修正订阅《${sub.official || sub.title}》区域：${prevRegion} → ${corr.region}`
        );
      }
    }
  }

  private computeNextDailyShanghaiEpoch(targetHm: string, lastDateYmd?: string): number {
    const safeHm = /^([01]\d|2[0-3]):[0-5]\d$/.test(targetHm) ? targetHm : '09:00';
    const [hh, mm] = safeHm.split(':').map((n) => Number(n));
    const nowMs = Date.now();
    // Asia/Shanghai is fixed UTC+8 (no DST)
    const shOffsetMs = 8 * 3600 * 1000;
    const shNow = new Date(nowMs + shOffsetMs);
    const y = shNow.getUTCFullYear();
    const m = shNow.getUTCMonth();
    const d = shNow.getUTCDate();
    const todayYmd = `${y}-${String(m + 1).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
    let targetUtcMs = Date.UTC(y, m, d, hh, mm, 0) - shOffsetMs;
    if (lastDateYmd === todayYmd || targetUtcMs <= nowMs) {
      targetUtcMs += 24 * 3600 * 1000;
    }
    return Math.floor(targetUtcMs / 1000);
  }

  /**
   * Keeps every scheduled job's interval_label, enabled state, and next_run_at
   * strictly aligned with `this.cfg` and `this.secrets`.
   */
  syncJobsWithConfig(): void {
    const isPureStandalone = this.cfg.emby_server_mode === 'pure_standalone';
    const pollMin = Math.max(5, Number(this.cfg.poll_interval_min || 30));
    const embyMin = Math.max(5, Number(this.cfg.job_emby_sync_min || 30));
    const skipMin = Math.max(15, Number(this.cfg.job_skipwatch_min || 60));
    const cleanMin = Math.max(15, Number(this.cfg.job_clean_empty_min || 60));
    const strmHours = Math.max(1, Number(this.cfg.job_strm_sync_hours || 6));
    const cloudScanHours = Math.max(1, Number(this.cfg.job_cloud_scan_hours || 6));
    const aiMin = Math.max(30, Number(this.cfg.job_ai_review_min || 180));
    const dailyAt = /^([01]\d|2[0-3]):[0-5]\d$/.test(this.cfg.job_daily_at || '')
      ? this.cfg.job_daily_at
      : '09:00';
    const checkinAt = /^([01]\d|2[0-3]):[0-5]\d$/.test(this.cfg.checkin_115_at || '')
      ? this.cfg.checkin_115_at
      : '08:30';
    const stagingCid = String(this.cfg.cdir_cid || '').trim();
    const libRootCid = String(this.cfg.library_root_cid || '').trim();
    const now = nowSec();
    const schedOn = Boolean(this.cfg.jobs_enable);

    const nextInterval = (lastRun: number, intervalSec: number, enabled: boolean): number | undefined => {
      if (!schedOn || !enabled) return undefined;
      if (!lastRun || lastRun <= 0) return now + 60;
      const target = lastRun + intervalSec;
      return target > now ? target : now + 60;
    };

    for (const job of this.jobs) {
      switch (job.key) {
        case 'watchdog': {
          job.interval_label = `每 ${pollMin} 分钟`;
          job.enabled = Boolean(this.cfg.pansou_url.trim());
          job.next_run_at = nextInterval(job.last_run_at, pollMin * 60, job.enabled);
          break;
        }
        case 'emby_sync': {
          job.interval_label = `每 ${embyMin} 分钟`;
          job.enabled =
            !isPureStandalone && Boolean(this.cfg.emby_url.trim() && this.secrets.emby_api_key.trim());
          job.next_run_at = nextInterval(job.last_run_at, embyMin * 60, job.enabled);
          break;
        }
        case 'skipwatch': {
          job.interval_label = `每 ${skipMin} 分钟`;
          job.enabled = true;
          job.next_run_at = nextInterval(job.last_run_at, skipMin * 60, job.enabled);
          break;
        }
        case 'clean_empty': {
          job.interval_label = `每 ${cleanMin} 分钟`;
          job.enabled = Boolean(this.secrets.cookie115.trim() || this.secrets.ali_refresh_token.trim());
          job.next_run_at = nextInterval(job.last_run_at, cleanMin * 60, job.enabled);
          break;
        }
        case 'staging_auto': {
          job.interval_label = '每 10 分钟';
          job.enabled = Boolean(
            this.secrets.cookie115.trim() && stagingCid && stagingCid !== '0' && stagingCid !== libRootCid
          );
          job.next_run_at = nextInterval(job.last_run_at, 600, job.enabled);
          break;
        }
        case 'strm_sync': {
          job.name = 'STRM 定时核对补缺';
          job.interval_label = `每 ${strmHours} 小时`;
          job.enabled =
            !isPureStandalone && Boolean(this.cfg.strm_enable && this.secrets.cookie115.trim());
          job.next_run_at = nextInterval(job.last_run_at, strmHours * 3600, job.enabled);
          break;
        }
        case 'cloud_scan': {
          job.interval_label = `每 ${cloudScanHours} 小时`;
          job.enabled = isPureStandalone && Boolean(this.secrets.cookie115.trim());
          job.next_run_at = nextInterval(job.last_run_at, cloudScanHours * 3600, job.enabled);
          break;
        }
        case 'instant_cleanup': {
          job.interval_label = '每 15 分钟';
          job.enabled = Boolean(this.cfg.instant_enable);
          job.next_run_at = nextInterval(job.last_run_at, 900, job.enabled);
          break;
        }
        case 'daily': {
          job.interval_label = `每日 ${dailyAt}`;
          job.enabled = true;
          job.next_run_at = schedOn
            ? this.computeNextDailyShanghaiEpoch(dailyAt, this.cfg.daily_report_last_date)
            : undefined;
          break;
        }
        case 'checkin_115': {
          job.interval_label = `每日 ${checkinAt}`;
          job.enabled = Boolean(this.cfg.checkin_115_enable && this.secrets.cookie115.trim());
          job.next_run_at =
            schedOn && job.enabled
              ? this.computeNextDailyShanghaiEpoch(checkinAt, this.cfg.checkin_115_last_date)
              : undefined;
          break;
        }
        case 'ai': {
          job.interval_label = `每 ${aiMin} 分钟`;
          job.enabled = Boolean(this.cfg.llm_base.trim());
          job.next_run_at = nextInterval(job.last_run_at, aiMin * 60, job.enabled);
          break;
        }
        case 'cover_auto': {
          const coverHours = Math.max(1, Math.min(720, Number(this.cfg.cover_auto_hours || 24)));
          job.interval_label = `每 ${coverHours} 小时`;
          job.enabled = Boolean(
            this.cfg.cover_auto_enable &&
              this.cfg.emby_url.trim() &&
              this.secrets.emby_api_key.trim()
          );
          job.next_run_at = nextInterval(job.last_run_at, coverHours * 3600, job.enabled);
          break;
        }
        default:
          break;
      }
    }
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

  /**
   * Returns true if a library item originates from an instant-ingest temporary directory
   * (e.g. `_temp`, `cloudsub_temp`, custom `instant_temp_subdir`, or active unarchived temp task paths)
   * so temporary on-demand trial files never pollute the formal Emby media library view or counts.
   */
  isInstantTempLibraryItem(item: Pick<LibraryItem, 'library_path'>): boolean {
    const rawPath = String(item.library_path || '').trim();
    if (!rawPath) return false;
    const tempSub = sanitizeFsSegment(this.cfg.instant_temp_subdir || '_temp').toLowerCase();
    const segments = rawPath
      .replace(/\\/g, '/')
      .split('/')
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean);
    if (
      segments.some(
        (seg) =>
          seg === tempSub ||
          seg === '_temp' ||
          seg === 'cloudsub_temp' ||
          seg.startsWith('_temp')
      )
    ) {
      return true;
    }
    const normPath = rawPath.replace(/\\/g, '/').toLowerCase();
    for (const task of this.instantTasks) {
      if (task.status === 'archived' || task.status === 'subscribed') continue;
      for (const tp of task.temp_strm_paths || []) {
        const normTp = String(tp || '').replace(/\\/g, '/').toLowerCase();
        if (!normTp) continue;
        const parentDir = normTp.includes('/') ? normTp.slice(0, normTp.lastIndexOf('/')) : '';
        if (parentDir && (normPath.endsWith(parentDir) || normPath.includes(`/${parentDir}`))) {
          return true;
        }
      }
    }
    return false;
  }

  getVisibleLibraryItems(): LibraryItem[] {
    return this.library.filter((item) => !this.isInstantTempLibraryItem(item));
  }

  getLibraryFileTotal(): number {
    return this.getVisibleLibraryItems().reduce((acc, item) => acc + item.file_count, 0);
  }

  private getLibraryManageCtx(): LibraryManageStoreCtx {
    return {
      cfg: this.cfg,
      secrets: {
        cookie115: this.secrets.cookie115,
        emby_api_key: this.secrets.emby_api_key,
        strm_sign_secret: this.secrets.strm_secret,
      },
      library: this.library,
      cloudLibrary: this.getStandaloneCloudTitles(),
      subs: this.subs,
      db: this.db,
      addLog: (level, stage, msg) => this.addLog(level, stage, msg),
      persist: () => {
        if (this.standaloneCloudTitlesCache) {
          this.saveStandaloneCloudTitles(this.standaloneCloudTitlesCache);
        }
        this.persist();
      },
    };
  }

  inspectLibraryItemFiles(itemId: string): LibraryItemManageDetail | null {
    return inspectLibraryItemFiles(this.getLibraryManageCtx(), itemId);
  }

  async deleteLibraryResourcesReal(params: DeleteLibraryResourcesParams): Promise<DeleteLibraryResourcesResult> {
    const ctx = this.getLibraryManageCtx();
    const res = await deleteLibraryResourcesReal(ctx, params);
    this.library = ctx.library;
    if (this.standaloneCloudTitlesCache) {
      this.saveStandaloneCloudTitles(ctx.cloudLibrary);
    }
    this.persist();
    return res;
  }

  async regenerateLibraryItemStrmReal(
    itemIds: string[],
    triggerEmbyRefresh = true
  ): Promise<{ ok: boolean; written: number; unchanged: number; skipped: number; embyRefreshed: boolean; msg: string }> {
    return regenerateLibraryItemStrmReal(this.getLibraryManageCtx(), itemIds, triggerEmbyRefresh);
  }

  deleteIngestedRecords(ids?: number[]): { removed: number; remaining: number } {
    const before = this.ingested.length;
    if (!ids || ids.length === 0) {
      this.ingested = [];
    } else {
      const set = new Set(ids.map((n) => Number(n)).filter((n) => Number.isFinite(n)));
      this.ingested = this.ingested.filter((it) => !set.has(it.id));
    }
    const removed = before - this.ingested.length;
    if (removed > 0) {
      this.addLog('INFO', '入库记录', `已清理 ${removed} 条入库记录`);
      this.persist();
    }
    return { removed, remaining: this.ingested.length };
  }

  async runAutoCoverUpdateReal(opts?: {
    targetLibraryIds?: string[];
    sortOverride?: EmbyCoverPosterSort;
  }): Promise<AutoCoverUpdateResult> {
    const savedRecipes =
      this.db.getKv<Record<string, EmbyCoverRecipe>>('emby_cover_recipes') || {};
    const sort: EmbyCoverPosterSort =
      opts?.sortOverride ||
      (this.cfg.cover_auto_sort === 'latest' || this.cfg.cover_auto_sort === 'rating'
        ? this.cfg.cover_auto_sort
        : 'random');

    const res = await runAutoUpdateEmbyCoversReal({
      embyUrl: this.cfg.emby_url,
      apiKey: this.secrets.emby_api_key,
      savedRecipes,
      sort,
      targetLibraryIds: opts?.targetLibraryIds,
    });

    const doneAt = nowSec();
    this.cfg.cover_auto_last_at = doneAt;
    this.cfg.cover_auto_last_msg = res.msg;
    const job = this.jobs.find((j) => j.key === 'cover_auto');
    if (job) {
      job.last_run_at = doneAt;
      job.last_status = res.ok ? 'ok' : 'warn';
      job.last_summary = res.msg;
    }
    this.syncJobsWithConfig();
    this.addLog(res.ok ? 'INFO' : 'WARN', '封面工坊', res.msg);
    this.persist();
    return res;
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
      instant_virtual_libs: normalizeVirtualViewKeys(this.cfg.instant_virtual_libs),
      category_dirs: { ...this.cfg.category_dirs },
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
      emby_proxy_status: embyProxyManager.getStatus(),
      web_auth_enabled: Boolean((process.env.CLOUDSUB_WEB_PASSWORD || '').trim()),
    };
  }

  getStandaloneServerId(): string {
    if (this.standaloneServerIdCache) return this.standaloneServerIdCache;
    const saved = this.db.getKv<string>('standalone_emby_server_id');
    if (typeof saved === 'string' && /^[a-f0-9]{16,64}$/i.test(saved)) {
      this.standaloneServerIdCache = saved;
      return saved;
    }
    const created = crypto.randomBytes(16).toString('hex');
    this.standaloneServerIdCache = created;
    this.db.setKv('standalone_emby_server_id', created);
    return created;
  }

  getStandaloneCloudTitles(): CloudMediaTitle[] {
    if (this.standaloneCloudTitlesCache) return this.standaloneCloudTitlesCache;
    const saved = this.db.getKv<CloudMediaTitle[]>('standalone_cloud_library');
    this.standaloneCloudTitlesCache = Array.isArray(saved) ? saved : [];
    const lastScan = this.db.getKv<number>('standalone_cloud_last_scan_at');
    if (typeof lastScan === 'number' && Number.isFinite(lastScan)) {
      this.standaloneLastScanAt = lastScan;
    }
    return this.standaloneCloudTitlesCache;
  }

  saveStandaloneCloudTitles(titles: CloudMediaTitle[]): void {
    this.standaloneCloudTitlesCache = titles;
    this.db.setKv('standalone_cloud_library', titles);
  }

  getStandaloneWatchStates(): Record<string, StandaloneWatchState> {
    if (this.standaloneWatchStatesCache) return this.standaloneWatchStatesCache;
    const saved = this.db.getKv<Record<string, StandaloneWatchState>>('standalone_watch_states');
    this.standaloneWatchStatesCache = saved && typeof saved === 'object' ? saved : {};
    return this.standaloneWatchStatesCache;
  }

  saveStandaloneWatchState(itemId: string, patch: Partial<StandaloneWatchState>): StandaloneWatchState {
    const map = this.getStandaloneWatchStates();
    const prev: StandaloneWatchState = map[itemId] || {
      itemId,
      positionTicks: 0,
      runtimeTicks: 0,
      played: false,
      playCount: 0,
      isFavorite: false,
      lastPlayedAt: 0,
    };
    const next: StandaloneWatchState = {
      ...prev,
      ...patch,
      itemId,
    };
    map[itemId] = next;
    this.standaloneWatchStatesCache = map;
    this.db.setKv('standalone_watch_states', map);
    return next;
  }

  getStandaloneSessions(): StandaloneSessionRecord[] {
    if (this.standaloneSessionsCache) return this.standaloneSessionsCache;
    const saved = this.db.getKv<StandaloneSessionRecord[]>('standalone_emby_sessions');
    this.standaloneSessionsCache = Array.isArray(saved) ? saved : [];
    return this.standaloneSessionsCache;
  }

  saveStandaloneSessions(sessions: StandaloneSessionRecord[]): void {
    this.standaloneSessionsCache = sessions;
    this.db.setKv('standalone_emby_sessions', sessions);
  }

  listStandaloneSessionsSafe(): StandaloneSessionInfo[] {
    return toSafeStandaloneSessions(this.getStandaloneSessions());
  }

  revokeStandaloneSession(sessionId: string): { ok: boolean; removed: number; msg: string } {
    const cleanId = String(sessionId || '').trim();
    if (!cleanId) return { ok: false, removed: 0, msg: '缺少会话 ID' };
    const before = this.getStandaloneSessions();
    const after = before.filter((s) => computeStandaloneSessionId(s.token) !== cleanId);
    const removed = before.length - after.length;
    if (removed > 0) {
      this.saveStandaloneSessions(after);
      this.addLog('INFO', '独立Emby', `已踢下线 1 台 Emby 客户端设备会话 (${cleanId})`);
      this.persist();
      return { ok: true, removed, msg: '已强制下线该设备，其原有访问令牌已立即失效' };
    }
    return { ok: false, removed: 0, msg: '未找到对应的活跃设备会话' };
  }

  private authorizedTempPickCodes = new Map<
    string,
    { expiresAt: number; fileName: string; itemId: string }
  >();

  private authorizedStrmPickCodes = new Map<
    string,
    { expiresAt: number; fileName: string; itemId: string }
  >();

  registerAuthorizedTempPickCode(pickCode: string, fileName: string, itemId: string, ttlMs = 6 * 3600 * 1000): void {
    const pc = String(pickCode || '').trim();
    if (!pc || !/^[a-zA-Z0-9_-]{4,64}$/.test(pc)) return;
    this.authorizedTempPickCodes.set(pc, {
      expiresAt: Date.now() + ttlMs,
      fileName: fileName || '',
      itemId: itemId || `cs_trial_${pc}`,
    });
    if (this.authorizedTempPickCodes.size > 300) {
      const oldest = this.authorizedTempPickCodes.keys().next().value;
      if (oldest) this.authorizedTempPickCodes.delete(oldest);
    }
  }

  /**
   * Discovers playable local `.strm` files on disk (excluding instant-ingest temp directories)
   * for Proxy Mode Web Playback, and registers their pickCodes in the allowlist.
   */
  findLocalStrmPlaybackForMedia(params: {
    tmdbId?: number;
    title?: string;
    aliases?: string[];
    year?: string;
    mediaType?: 'movie' | 'tv' | '';
    libraryPath?: string;
  }): { found: boolean; episodes: LocalStrmPlayEpisode[]; folderPath: string } {
    const tempSub = sanitizeFsSegment(this.cfg.instant_temp_subdir || '_temp');
    const res = listLocalStrmEpisodesForMedia({
      strmRoot: this.cfg.strm_dir,
      tmdbId: params.tmdbId,
      title: params.title,
      aliases: params.aliases,
      year: params.year,
      mediaType: params.mediaType,
      libraryPath: params.libraryPath,
      skipTopDirs: [tempSub, '_temp', 'cloudsub_temp'],
    });
    if (res.found) {
      this.registerAuthorizedStrmEpisodes(res.episodes);
    }
    return res;
  }

  private registerAuthorizedStrmEpisodes(episodes: LocalStrmPlayEpisode[]): void {
    const expiresAt = Date.now() + 12 * 3600 * 1000;
    for (const ep of episodes) {
      this.authorizedStrmPickCodes.set(ep.pickCode, {
        expiresAt,
        fileName: ep.fileName,
        itemId: ep.id,
      });
      for (const ver of ep.versions) {
        this.authorizedStrmPickCodes.set(ver.pickCode, {
          expiresAt,
          fileName: ver.fileName,
          itemId: ep.id,
        });
      }
    }
    while (this.authorizedStrmPickCodes.size > 2000) {
      const oldest = this.authorizedStrmPickCodes.keys().next().value;
      if (!oldest) break;
      this.authorizedStrmPickCodes.delete(oldest);
    }
  }

  /**
   * Queries Emby Server directly for a Movie or Series' MediaSources/Episodes,
   * extracts 115 pickCodes from inline `.strm` URLs or local `.strm`/manifest paths,
   * and registers them in the playback allowlist.
   */
  async findEmbyStrmPlaybackForMedia(params: {
    embyItemId: string;
    mediaType: 'movie' | 'tv';
    title?: string;
  }): Promise<{
    found: boolean;
    episodes: Array<LocalStrmPlayEpisode & { overview?: string }>;
  }> {
    const embyItemId = String(params.embyItemId || '').trim();
    if (!embyItemId || !this.cfg.emby_url.trim() || !this.secrets.emby_api_key.trim()) {
      return { found: false, episodes: [] };
    }
    const embyRes = await fetchEmbyItemPlayableSourcesReal({
      embyUrl: this.cfg.emby_url,
      apiKey: this.secrets.emby_api_key,
      embyItemId,
      mediaType: params.mediaType,
    });
    if (!embyRes.ok || embyRes.episodes.length === 0) {
      return { found: false, episodes: [] };
    }

    const detectQuality = (label: string): string => {
      const n = label.toLowerCase();
      const is4k = /2160p|4k|uhd/.test(n);
      const isDv = /\bdv\b|dovi|dolby[\s._-]*vision|杜比视界/.test(n);
      const isHdr = /hdr10|hdr/.test(n);
      const isRemux = /remux/.test(n);
      if (is4k && isDv) return '4K 杜比视界';
      if (is4k && isRemux) return '4K REMUX';
      if (is4k && isHdr) return '4K HDR';
      if (is4k) return '4K';
      if (/1080p|1080i|fhd/.test(n)) return isRemux ? '1080P REMUX' : '1080P';
      if (/720p/.test(n)) return '720P';
      return '原画';
    };

    const grouped = new Map<
      string,
      {
        embyId: string;
        seasonNumber: number;
        episodeNumber: number;
        title: string;
        overview: string;
        versions: Array<{
          pickCode: string;
          fileName: string;
          quality: string;
          sizeBytes: number;
        }>;
      }
    >();

    for (const ep of embyRes.episodes) {
      const candidateSources = [
        ...ep.mediaSources,
        ...(ep.path ? [{ path: ep.path, name: ep.name, sizeBytes: 0 }] : []),
      ];
      const key =
        params.mediaType === 'movie'
          ? 'MOVIE'
          : `S${String(ep.seasonNumber).padStart(2, '0')}E${String(ep.episodeNumber).padStart(3, '0')}`;

      for (const src of candidateSources) {
        const resolved = resolvePickCodeFromEmbyMediaPath({
          mediaPath: src.path,
          strmRoot: this.cfg.strm_dir,
        });
        if (!resolved?.pickCode) continue;
        const baseName = src.name || path.posix.basename(src.path.replace(/\\/g, '/')) || ep.name;
        const cleanFileName = baseName.replace(/\.strm$/i, '');
        let bucket = grouped.get(key);
        if (!bucket) {
          bucket = {
            embyId: ep.embyId,
            seasonNumber: ep.seasonNumber,
            episodeNumber: ep.episodeNumber,
            title:
              params.mediaType === 'movie'
                ? params.title || ep.name || '正片'
                : ep.name || `第 ${ep.episodeNumber} 集`,
            overview: ep.overview || '',
            versions: [],
          };
          grouped.set(key, bucket);
        }
        if (!bucket.versions.some((v) => v.pickCode === resolved.pickCode)) {
          bucket.versions.push({
            pickCode: resolved.pickCode,
            fileName: cleanFileName,
            quality: detectQuality(`${cleanFileName} ${src.path}`),
            sizeBytes: src.sizeBytes || 0,
          });
        }
      }
    }

    const episodes: Array<LocalStrmPlayEpisode & { overview?: string }> = [];
    for (const bucket of grouped.values()) {
      if (bucket.versions.length === 0) continue;
      const primary = bucket.versions[0];
      episodes.push({
        id: `cs_strm_${primary.pickCode}`,
        pickCode: primary.pickCode,
        seasonNumber: bucket.seasonNumber,
        episodeNumber: bucket.episodeNumber,
        title: bucket.title,
        overview: bucket.overview || undefined,
        fileName: primary.fileName,
        quality: primary.quality,
        sizeBytes: primary.sizeBytes,
        versions: bucket.versions,
      });
    }

    episodes.sort((a, b) =>
      a.seasonNumber !== b.seasonNumber
        ? a.seasonNumber - b.seasonNumber
        : a.episodeNumber - b.episodeNumber
    );

    if (episodes.length > 0) {
      this.registerAuthorizedStrmEpisodes(episodes);
    }
    return { found: episodes.length > 0, episodes };
  }

  /**
   * Hourly low-spec 24/7 housekeeping: purges expired entries from all in-memory
   * caches (115 links, virtual TMDB/image buffers, poster hot RAM, auth buckets,
   * temp/STRM pickCode maps, stale rectify scans) and runs a passive SQLite WAL checkpoint.
   */
  runLowSpecMaintenance(): { prunedEntries: number; walCheckpointed: boolean } {
    const now = Date.now();
    let prunedEntries = 0;

    for (const [k, v] of this.authorizedTempPickCodes.entries()) {
      if (v.expiresAt <= now) {
        this.authorizedTempPickCodes.delete(k);
        prunedEntries += 1;
      }
    }
    for (const [k, v] of this.authorizedStrmPickCodes.entries()) {
      if (v.expiresAt <= now) {
        this.authorizedStrmPickCodes.delete(k);
        prunedEntries += 1;
      }
    }
    let prunedRectifyCache = false;
    for (const [scanId, cached] of this.rectifyScanCache.entries()) {
      if (now - cached.createdAt > 12 * 3600 * 1000) {
        this.rectifyScanCache.delete(scanId);
        prunedEntries += 1;
        prunedRectifyCache = true;
      }
    }
    if (prunedRectifyCache) {
      this.saveRectifyScanCacheToDb();
    }

    prunedEntries += pruneExpiredStreamCaches();
    prunedEntries += pruneExpiredVirtualCaches();
    prunedEntries += pruneStandaloneRuntimeCaches();
    prunedEntries += pruneRapid115Caches();
    prunedEntries += pruneExpiredShareProbeSnapshots();
    prunedEntries += pruneExpiredAliShareVideosCache();
    prunedEntries += prunePosterHotMemCache();

    // Crash-residual cleanup: strip heavy file lists from any already-closed pending history items
    let strippedHistoryFiles = 0;
    for (const p of this.pending) {
      if (p.state !== 'wait' && p.staging_files && p.staging_files.length > 0) {
        p.staging_files = undefined;
        strippedHistoryFiles += 1;
      }
    }
    if (strippedHistoryFiles > 0) {
      prunedEntries += strippedHistoryFiles;
      this.persist();
    }

    const dbMaint = this.db.runMaintenance();
    return {
      prunedEntries,
      walCheckpointed: dbMaint.walCheckpointed,
    };
  }

  /**
   * Verify that a requested pickCode belongs to an indexed 115 Cloud Library item
   * (video, multi-version, or subtitle), an indexed local `.strm` file, OR an active instant-ingest temporary playback item.
   * Never resolves arbitrary unindexed pickCodes from user input.
   */
  findAuthorizedPlayPickCode(pickCode: string): {
    allowed: boolean;
    kind?: 'video' | 'subtitle' | 'instant_temp';
    itemId?: string;
    fileName?: string;
    sizeBytes?: number;
  } {
    const pc = String(pickCode || '').trim();
    if (!pc || !/^[a-zA-Z0-9_-]{4,64}$/.test(pc)) return { allowed: false };
    const tempReg = this.authorizedTempPickCodes.get(pc);
    if (tempReg && tempReg.expiresAt > Date.now()) {
      return { allowed: true, kind: 'instant_temp', itemId: tempReg.itemId, fileName: tempReg.fileName };
    }
    const strmReg = this.authorizedStrmPickCodes.get(pc);
    if (strmReg && strmReg.expiresAt > Date.now()) {
      return { allowed: true, kind: 'video', itemId: strmReg.itemId, fileName: strmReg.fileName };
    }
    const titles = this.getStandaloneCloudTitles();
    for (const t of titles) {
      for (const ep of t.episodes) {
        if (ep.pickCode === pc) {
          return { allowed: true, kind: 'video', itemId: t.mediaType === 'movie' ? t.id : ep.id, fileName: ep.fileName, sizeBytes: ep.sizeBytes };
        }
        if (ep.versions?.length) {
          const ver = ep.versions.find((v) => v.pickCode === pc);
          if (ver) {
            return { allowed: true, kind: 'video', itemId: t.mediaType === 'movie' ? t.id : ep.id, fileName: ver.fileName, sizeBytes: ver.sizeBytes };
          }
        }
        if (ep.subtitles?.length) {
          const sub = ep.subtitles.find((s) => s.pickCode === pc);
          if (sub) {
            return { allowed: true, kind: 'subtitle', itemId: ep.id, fileName: sub.fileName };
          }
        }
      }
    }
    // Check active instant-ingest temp tasks (pickCode embedded in temp_strm_paths or temp_cloud_fids)
    for (const task of this.instantTasks) {
      if (task.status !== 'temp_ready' && task.status !== 'archived' && task.status !== 'subscribed') continue;
      if (task.temp_cloud_fids?.includes(pc)) {
        return { allowed: true, kind: 'instant_temp', itemId: `cs_instant_${task.id}`, fileName: task.title };
      }
      if (task.temp_strm_paths?.some((p) => p.includes(pc))) {
        return { allowed: true, kind: 'instant_temp', itemId: `cs_instant_${task.id}`, fileName: task.title };
      }
    }
    return { allowed: false };
  }

  /**
   * Synchronize `this.library` directly from the 115 Cloud Library index (Pure Standalone truth source)
   * and reconcile subscription have_eps / missing_eps / completion state without needing external Emby.
   */
  syncCloudLibraryAsTruthSource(): { items: number; files: number; reopened: number; msg: string } {
    const cloudTitles = this.getStandaloneCloudTitles().filter(
      (ct) => !this.isInstantTempLibraryItem({ library_path: ct.folderPath })
    );
    const t = nowSec();
    const mapped: LibraryItem[] = cloudTitles.map((ct) => {
      const regularEps = ct.episodes.filter((e) => e.seasonNumber > 0);
      const specialEps = ct.episodes.filter((e) => e.seasonNumber === 0);
      const totalBytes = ct.episodes.reduce((acc, e) => acc + Number(e.sizeBytes || 0), 0);
      const primaryQuality = ct.episodes[0]?.quality || '1080P';
      return {
        id: ct.id,
        tmdb_id: ct.tmdbId || 0,
        title: ct.title,
        year: ct.year,
        media_type: ct.mediaType,
        category: ct.category,
        sub_category: ct.subCategory,
        poster: ct.poster,
        library_path: ct.folderPath,
        quality: primaryQuality,
        have_eps: ct.mediaType === 'movie' ? (ct.episodes.length > 0 ? 1 : 0) : regularEps.length,
        total_eps: ct.mediaType === 'movie' ? 1 : Math.max(regularEps.length, 1),
        special_eps: specialEps.length,
        file_count: ct.episodes.reduce((acc, e) => acc + Math.max(1, e.versions?.length || 1), 0),
        size_gb: Math.round((totalBytes / (1024 * 1024 * 1024)) * 100) / 100,
        emby_item_id: ct.id,
        updated_at: ct.updatedAt || t,
      };
    });

    this.library = mapped;

    let reopenedCount = 0;
    const subsSnapshot = this.subs.slice();
    for (const sub of subsSnapshot) {
      const subTitleLower = (sub.official || sub.title).toLowerCase();
      const lib =
        this.library.find((l) => l.tmdb_id && sub.tmdb_id && l.tmdb_id === sub.tmdb_id) ||
        this.library.find(
          (l) => l.media_type === sub.media_type && l.title.toLowerCase() === subTitleLower
        );
      const effTotal = sub.media_type === 'movie' ? Math.max(1, sub.total_eps) : sub.total_eps;
      if (lib) {
        sub.have_eps = lib.have_eps;
        sub.special_eps = lib.special_eps;
        sub.missing_eps = effTotal > 0 ? Math.max(0, effTotal - lib.have_eps) : 0;
        lib.total_eps = Math.max(lib.total_eps, effTotal);
      } else {
        sub.have_eps = 0;
        sub.special_eps = 0;
        sub.missing_eps = effTotal > 0 ? effTotal : 1;
      }
      const pol = this.applyCompletionPolicy(sub);
      if (pol.reopened) reopenedCount += 1;
    }

    const files = this.getLibraryFileTotal();
    const reopenNote =
      reopenedCount > 0 ? `，已将 ${reopenedCount} 个库内缺失的已完成订阅恢复为追更中` : '';
    const msg = `已基于 115 云端片库完成纯独立查重对账：${this.library.length} 部影视（${files} 个视频）${reopenNote}`;
    this.addLog('INFO', '115片库对账', msg);
    this.persist();
    return { items: this.library.length, files, reopened: reopenedCount, msg };
  }

  getStandaloneLastScanReport(): CloudScanReport | null {
    if (!this.standaloneScanReportLoaded) {
      this.standaloneScanReportLoaded = true;
      const saved = this.db.getKv<CloudScanReport>('standalone_cloud_scan_report');
      if (saved && typeof saved === 'object') {
        this.standaloneLastScanReport = saved;
      }
    }
    return this.standaloneLastScanReport;
  }

  getCloudEnrichJobState(): CloudEnrichJobState {
    return { ...this.cloudEnrichJob };
  }

  /**
   * Starts (or restarts) the non-blocking background full-library metadata enrichment queue.
   * Processes titles sequentially with gentle throttling, persisting batches of 5 to SQLite
   * and syncing the Media Library poster wall as each batch completes.
   */
  startCloudEnrichBackground(opts?: {
    forceAll?: boolean;
    delayMs?: number;
    enrichFn?: typeof enrichSingleCloudTitleReal;
  }): CloudEnrichJobState {
    const forceAll = Boolean(opts?.forceAll);
    if (this.cloudEnrichJob.running && !this.cloudEnrichJob.paused) {
      return this.getCloudEnrichJobState();
    }
    const titles = this.getStandaloneCloudTitles();
    if (titles.length === 0) {
      this.cloudEnrichJob = {
        ...this.cloudEnrichJob,
        running: false,
        paused: false,
        forceAll,
        total: 0,
        processed: 0,
        enriched: 0,
        failed: 0,
        skipped: 0,
        currentTitle: '',
        finishedAt: nowSec(),
        lastSummary: '当前 115 云端片库为空，请先扫描云端片库',
      };
      return this.getCloudEnrichJobState();
    }

    const hasTmdb = Boolean(this.secrets.tmdb_api_key.trim());
    const targetIds: string[] = [];
    for (const t of titles) {
      if (needsCloudTitleEnrichment(t, hasTmdb, forceAll)) {
        targetIds.push(t.id);
      }
    }

    if (targetIds.length === 0) {
      this.cloudEnrichQueueIds = [];
      this.cloudEnrichJob = {
        running: false,
        paused: false,
        forceAll,
        total: 0,
        processed: 0,
        enriched: 0,
        failed: 0,
        skipped: titles.length,
        currentTitle: '',
        startedAt: nowSec(),
        finishedAt: nowSec(),
        lastSummary: '云端片库海报、背景图与简介均已完整，无需补刮',
      };
      return this.getCloudEnrichJobState();
    }

    this.cloudEnrichQueueIds = targetIds;
    this.cloudEnrichPauseRequested = false;
    this.cloudEnrichJob = {
      running: true,
      paused: false,
      forceAll,
      total: targetIds.length,
      processed: 0,
      enriched: 0,
      failed: 0,
      skipped: Math.max(0, titles.length - targetIds.length),
      currentTitle: '',
      startedAt: nowSec(),
      finishedAt: 0,
      lastSummary: `已启动后台全量补刮，待处理 ${targetIds.length} 部影视`,
    };
    this.addLog(
      'INFO',
      '独立Emby',
      `启动后台分批补刮队列：共 ${targetIds.length} 部待补全（${forceAll ? '全量重刮' : '仅缺项补刮'}）`
    );
    this.runCloudEnrichLoop(opts?.delayMs ?? 380, opts?.enrichFn);
    return this.getCloudEnrichJobState();
  }

  pauseCloudEnrichBackground(): CloudEnrichJobState {
    if (!this.cloudEnrichJob.running) {
      return this.getCloudEnrichJobState();
    }
    this.cloudEnrichPauseRequested = true;
    this.cloudEnrichJob = {
      ...this.cloudEnrichJob,
      paused: true,
      running: false,
      lastSummary: `已暂停后台补刮（已完成 ${this.cloudEnrichJob.processed}/${this.cloudEnrichJob.total}，成功 ${this.cloudEnrichJob.enriched} 部）`,
    };
    this.addLog('INFO', '独立Emby', this.cloudEnrichJob.lastSummary);
    return this.getCloudEnrichJobState();
  }

  resumeCloudEnrichBackground(opts?: {
    delayMs?: number;
    enrichFn?: typeof enrichSingleCloudTitleReal;
  }): CloudEnrichJobState {
    if (this.cloudEnrichJob.running) {
      return this.getCloudEnrichJobState();
    }
    if (!this.cloudEnrichJob.paused || this.cloudEnrichQueueIds.length === 0) {
      return this.startCloudEnrichBackground({
        forceAll: this.cloudEnrichJob.forceAll,
        delayMs: opts?.delayMs,
        enrichFn: opts?.enrichFn,
      });
    }
    this.cloudEnrichPauseRequested = false;
    this.cloudEnrichJob = {
      ...this.cloudEnrichJob,
      running: true,
      paused: false,
      lastSummary: `已恢复后台补刮，剩余 ${this.cloudEnrichQueueIds.length} 部`,
    };
    this.addLog('INFO', '独立Emby', this.cloudEnrichJob.lastSummary);
    this.runCloudEnrichLoop(opts?.delayMs ?? 380, opts?.enrichFn);
    return this.getCloudEnrichJobState();
  }

  private runCloudEnrichLoop(delayMs: number, enrichFn?: typeof enrichSingleCloudTitleReal): void {
    if (this.cloudEnrichLoopPromise) return;
    const worker = enrichFn || enrichSingleCloudTitleReal;
    const run = async () => {
      let dirtyCount = 0;
      const flushBatch = () => {
        if (dirtyCount <= 0) return;
        const latest = this.getStandaloneCloudTitles();
        this.saveStandaloneCloudTitles(latest);
        if (this.cfg.emby_server_mode === 'pure_standalone') {
          this.syncCloudLibraryAsTruthSource();
        }
        dirtyCount = 0;
      };

      try {
        while (this.cloudEnrichQueueIds.length > 0) {
          if (this.cloudEnrichPauseRequested) {
            flushBatch();
            this.cloudEnrichJob = {
              ...this.cloudEnrichJob,
              running: false,
              paused: true,
              currentTitle: '',
              lastSummary: `已暂停后台补刮（已完成 ${this.cloudEnrichJob.processed}/${this.cloudEnrichJob.total}，成功 ${this.cloudEnrichJob.enriched} 部）`,
            };
            return;
          }

          const targetId = this.cloudEnrichQueueIds.shift()!;
          const titles = this.getStandaloneCloudTitles();
          const idx = titles.findIndex((item) => item.id === targetId);
          if (idx < 0) {
            this.cloudEnrichJob.processed += 1;
            continue;
          }

          const target = titles[idx];
          this.cloudEnrichJob.currentTitle = target.title;

          try {
            const res = await worker(target, {
              tmdbBase: this.cfg.tmdb_base,
              tmdbApiKey: this.secrets.tmdb_api_key,
              force: this.cloudEnrichJob.forceAll,
            });
            // Re-read in case scan/archive touched array while awaiting network
            const currentTitles = this.getStandaloneCloudTitles();
            const curIdx = currentTitles.findIndex((item) => item.id === targetId);
            if (curIdx >= 0) {
              currentTitles[curIdx] = res.title;
              this.standaloneCloudTitlesCache = currentTitles;
              dirtyCount += 1;
            }
            if (res.updated) {
              this.cloudEnrichJob.enriched += 1;
            } else if (res.failed) {
              this.cloudEnrichJob.failed += 1;
            }
          } catch {
            this.cloudEnrichJob.failed += 1;
          }

          this.cloudEnrichJob.processed += 1;
          this.cloudEnrichJob.lastSummary = `后台补刮进行中：${this.cloudEnrichJob.processed}/${this.cloudEnrichJob.total}（成功 ${this.cloudEnrichJob.enriched}，失败 ${this.cloudEnrichJob.failed}）`;

          if (dirtyCount >= 5) {
            flushBatch();
          }

          if (this.cloudEnrichQueueIds.length > 0 && delayMs > 0 && !this.cloudEnrichPauseRequested) {
            await new Promise((resolve) => setTimeout(resolve, delayMs));
          }
        }

        flushBatch();
        const summary = `后台全量补刮完成：共处理 ${this.cloudEnrichJob.processed} 部，成功补全 ${this.cloudEnrichJob.enriched} 部${this.cloudEnrichJob.failed > 0 ? `，未命中 ${this.cloudEnrichJob.failed} 部` : ''}`;
        this.cloudEnrichJob = {
          ...this.cloudEnrichJob,
          running: false,
          paused: false,
          currentTitle: '',
          finishedAt: nowSec(),
          lastSummary: summary,
        };
        this.addLog('INFO', '独立Emby', summary);
        this.persist();
      } finally {
        this.cloudEnrichLoopPromise = null;
      }
    };
    this.cloudEnrichLoopPromise = run();
  }

  async enrichStandaloneCloudTitles(limit = 10): Promise<{
    ok: boolean;
    attempted: number;
    enriched: number;
    msg: string;
  }> {
    const current = this.getStandaloneCloudTitles();
    if (current.length === 0) {
      return { ok: true, attempted: 0, enriched: 0, msg: '当前 115 云端片库为空，请先扫描云端片库' };
    }
    const res = await enrichCloudTitlesMetadataReal({
      titles: current,
      tmdbBase: this.cfg.tmdb_base,
      tmdbApiKey: this.secrets.tmdb_api_key,
      maxCount: limit,
    });
    if (res.attempted > 0) {
      this.saveStandaloneCloudTitles(res.titles);
      if (this.cfg.emby_server_mode === 'pure_standalone') {
        this.syncCloudLibraryAsTruthSource();
      }
    }
    const msg =
      res.attempted === 0
        ? '云端片库海报与简介均已完整，无需补刮'
        : `云端片库元数据补刮完成：本轮检测 ${res.attempted} 部，成功补全 ${res.enrichedCount} 部海报/背景图与简介`;
    if (res.enrichedCount > 0) {
      this.addLog('INFO', '独立Emby', msg);
      this.persist();
    }
    return { ok: true, attempted: res.attempted, enriched: res.enrichedCount, msg };
  }

  getStandaloneStatusSummary(): {
    serverId: string;
    titleCount: number;
    episodeCount: number;
    sessionCount: number;
    watchStateCount: number;
    lastScanAt: number;
    scanReport: CloudScanReport | null;
    enrichJob: CloudEnrichJobState;
    dynamicViews: CloudLibraryViewSummary[];
  } {
    const titles = this.getStandaloneCloudTitles();
    const now = Date.now();
    const sessions = this.getStandaloneSessions().filter((s) => s.expiresAt > now);
    const watchStates = this.getStandaloneWatchStates();
    let episodeCount = 0;
    for (const t of titles) episodeCount += t.episodes.length;
    return {
      serverId: this.getStandaloneServerId(),
      titleCount: titles.length,
      episodeCount,
      sessionCount: sessions.length,
      watchStateCount: Object.keys(watchStates).length,
      lastScanAt: this.standaloneLastScanAt,
      scanReport: this.getStandaloneLastScanReport(),
      enrichJob: this.getCloudEnrichJobState(),
      dynamicViews: toCloudLibraryViewSummaries(titles),
    };
  }

  recordStandaloneArchivedFiles(params: {
    title: string;
    year: string;
    tmdbId?: number;
    mediaType: MediaType;
    category: MediaCategory;
    subCategory?: string;
    poster?: string;
    overview?: string;
    genres?: string[];
    folderPath: string;
    files: Array<{
      pickCode: string;
      fid?: string;
      fileName: string;
      relPath?: string;
      sizeBytes?: number;
    }>;
  }): void {
    if (!params.files.length) return;
    const current = this.getStandaloneCloudTitles();
    const updated = upsertCloudLibraryEntry(current, {
      ...params,
      subCategory: params.subCategory || '',
    });
    this.saveStandaloneCloudTitles(updated);
    if (this.cfg.emby_server_mode === 'pure_standalone') {
      this.syncCloudLibraryAsTruthSource();
    }
  }

  async scanStandaloneCloudLibrary(opts?: { autoStartEnrich?: boolean }): Promise<{
    ok: boolean;
    titleCount: number;
    episodeCount: number;
    totalFiles: number;
    report?: CloudScanReport;
    dynamicViews?: CloudLibraryViewSummary[];
    enrichJob?: CloudEnrichJobState;
    msg: string;
  }> {
    if (!this.secrets.cookie115.trim()) {
      return {
        ok: false,
        titleCount: 0,
        episodeCount: 0,
        totalFiles: 0,
        msg: '请先在「网盘与分类路径」中登录 115 网盘后再扫描云端片库',
      };
    }
    const rootCid = (this.cfg.library_root_cid || '0').trim() || '0';
    const tempSub = sanitizeFsSegment(this.cfg.instant_temp_subdir || '_temp');
    const customSkips = (this.cfg.cloud_scan_exclude_dirs || '')
      .split(/[,，\n]/)
      .map((s) => s.trim())
      .filter(Boolean);
    const res = await scan115CloudLibraryReal({
      cookie115: this.secrets.cookie115,
      rootCid,
      extraRoots: this.cfg.cloud_scan_extra_roots || [],
      categoryDirs: this.cfg.category_dirs,
      subs: this.subs,
      rankings: this.rankings,
      existingTitles: this.getStandaloneCloudTitles(),
      skipDirs: Array.from(new Set([tempSub, '_temp', 'cloudsub_temp', ...customSkips])),
      readNfo: Boolean(this.cfg.cloud_scan_read_nfo),
    });
    if (!res.ok) {
      this.addLog('WARN', '独立Emby', `115 云端片库扫描失败：${res.msg || '未知错误'}`);
      return {
        ok: false,
        titleCount: this.getStandaloneCloudTitles().length,
        episodeCount: 0,
        totalFiles: 0,
        report: res.report,
        msg: res.msg || '扫描失败',
      };
    }
    this.saveStandaloneCloudTitles(res.titles);
    this.standaloneLastScanAt = nowSec();
    this.standaloneLastScanReport = res.report;
    this.standaloneScanReportLoaded = true;
    this.db.setKv('standalone_cloud_last_scan_at', this.standaloneLastScanAt);
    this.db.setKv('standalone_cloud_scan_report', res.report);
    if (this.cfg.emby_server_mode === 'pure_standalone') {
      this.syncCloudLibraryAsTruthSource();
    }
    let episodeCount = 0;
    for (const t of res.titles) episodeCount += t.episodes.length;
    const dynamicViews = toCloudLibraryViewSummaries(res.titles);
    const shouldAutoEnrich =
      opts?.autoStartEnrich !== undefined ? opts.autoStartEnrich : Boolean(this.cfg.cloud_auto_enrich);
    let enrichJob = this.getCloudEnrichJobState();
    if (shouldAutoEnrich && res.titles.length > 0) {
      enrichJob = this.startCloudEnrichBackground({ forceAll: false });
    }
    const failNote =
      res.report.failedDirs.length > 0
        ? `（注意：${res.report.failedDirs.length} 个目录因限流/超时未能读取，可在诊断报告中查看）`
        : '';
    const enrichNote =
      enrichJob.running && enrichJob.total > 0
        ? `；已自动启动后台补刮（待补 ${enrichJob.total} 部）`
        : '';
    const msg = `115 云端片库索引完成：扫描 ${res.report.scannedRoots} 个根目录 / ${res.report.scannedDirs} 个文件夹，共收录 ${res.titles.length} 部影视（${episodeCount} 个视频，划分 ${dynamicViews.length} 个子分区库）${failNote}${enrichNote}`;
    this.addLog(res.report.failedDirs.length > 0 ? 'WARN' : 'INFO', '独立Emby', msg);
    this.persist();
    return {
      ok: true,
      titleCount: res.titles.length,
      episodeCount,
      totalFiles: res.totalFiles,
      report: res.report,
      dynamicViews,
      enrichJob,
      msg,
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

  getPanSouCandidates(kw: string): PanSouItem[] {
    const q = kw.trim();
    const base = q || '热门影视';
    const hash = crypto.createHash('md5').update(base).digest('hex');
    const t = new Date().toISOString().slice(0, 16);
    return [
      {
        id: `ps_${hash.slice(0, 8)}_1`,
        cloud: '115',
        url: `https://115cdn.com/s/sw${hash.slice(0, 9)}`,
        pw: hash.slice(0, 4),
        note: `${base} S01E01 2160p 4K WEB-DL HEVC 10bit DolbyVision DDP5.1 国语中字`,
        datetime: t,
        valid: 'ok',
        vmsg: '链接有效 · 115 原生可秒接',
        score: 0.95,
        size_gb: 38.4,
        tags: ['4K', 'WEB-DL', 'HEVC', 'DOVI', '国语中字'],
      },
      {
        id: `ps_${hash.slice(0, 8)}_2`,
        cloud: 'aliyun',
        url: `https://www.alipan.com/s/${hash.slice(4, 15)}`,
        pw: hash.slice(5, 9),
        note: `${base} 4K BluRay REMUX HDR10+ TrueHD Atmos 简繁特效字幕`,
        datetime: t,
        valid: 'ok',
        vmsg: '链接有效 · 支持阿里→115 真秒传',
        score: 0.93,
        size_gb: 64.2,
        tags: ['4K', 'REMUX', 'HDR10+', 'ATMOS', '特效字幕'],
      },
      {
        id: `ps_${hash.slice(0, 8)}_3`,
        cloud: '115',
        url: `https://115cdn.com/s/sw${hash.slice(8, 17)}`,
        pw: '',
        note: `${base} 1080p HEVC 简繁内封 官种`,
        datetime: t,
        valid: 'ok',
        vmsg: '链接有效',
        score: 0.87,
        size_gb: 14.6,
        tags: ['1080P', 'HEVC', '简繁内封'],
      },
      {
        id: `ps_${hash.slice(0, 8)}_4`,
        cloud: 'aliyun',
        url: `https://www.alipan.com/s/${hash.slice(10, 21)}`,
        pw: 'dead',
        note: `${base} 1080p TC 抢先版 解说合集`,
        datetime: t,
        valid: 'dead',
        vmsg: '分享已失效（且命中噪声词）',
        score: 0.15,
        size_gb: 2.1,
        tags: ['1080P', 'TC'],
      },
    ];
  }

  addSubscription(input: {
    tmdb_id: number;
    media_type: 'movie' | 'tv';
    title: string;
    year: string;
    poster?: string;
    overview?: string;
    alias?: string;
    genres?: string[];
    region?: MediaRegion;
    category_override?: MediaCategory | '';
    sub_source?: SubSource;
  }): Subscription {
    const existing = this.subs.find((s) => s.tmdb_id === input.tmdb_id);
    if (existing) {
      if (!existing.official && existing.title) existing.official = existing.title;
      if (existing.status === 'paused') {
        existing.status = 'active';
        existing.state_detail = '追更中 · 已恢复';
      }
      this.persist();
      return existing;
    }
    const rankMatch = this.rankings.find((r) => r.tmdb_id === input.tmdb_id);
    const libMatch = this.library.find((l) => l.tmdb_id === input.tmdb_id);
    const displayTitle =
      String(input.title || rankMatch?.title || libMatch?.title || '').trim() || `TMDB #${input.tmdb_id}`;
    const totalEps = input.media_type === 'movie' ? 1 : (rankMatch?.episodes || libMatch?.total_eps || 24);
    const haveEps = libMatch?.have_eps || 0;
    const missingEps = Math.max(0, totalEps - haveEps);
    const resolvedGenres =
      Array.isArray(input.genres) && input.genres.length > 0
        ? input.genres
        : rankMatch?.genres && rankMatch.genres.length > 0
          ? rankMatch.genres
          : [input.media_type === 'movie' ? '剧情' : '剧集'];
    const resolvedRegion = inferSmartRegion({
      region: input.region || rankMatch?.region,
      title: displayTitle,
      alias: input.alias || rankMatch?.original_title || '',
      overview: input.overview || rankMatch?.overview || '',
    });
    const sub: Subscription = {
      id: ++this.nextSubId,
      tmdb_id: input.tmdb_id,
      media_type: input.media_type,
      title: displayTitle,
      official: displayTitle,
      year: input.year || rankMatch?.year || '',
      poster: input.poster || rankMatch?.poster || libMatch?.poster || '',
      overview: input.overview || rankMatch?.overview || '已加入 CloudSub 自动追更队列，命中后将自动转存、改名、分类归档并刷新 Emby。',
      genres: resolvedGenres,
      region: resolvedRegion,
      category_override: input.category_override || '',
      status: missingEps === 0 ? 'done' : 'active',
      state: missingEps === 0 ? 'complete' : 'tracking',
      state_detail:
        missingEps === 0
          ? `已齐 ${haveEps}/${totalEps} 集`
          : input.media_type === 'movie'
            ? '追更中 · 待转存归档'
            : `追更中 · 缺 ${missingEps} 集`,
      alias: input.alias || rankMatch?.original_title || '',
      include_words: '',
      exclude_words: '',
      year_strict: input.media_type === 'movie',
      total_eps: totalEps,
      have_eps: haveEps,
      missing_eps: missingEps,
      special_eps: libMatch?.special_eps || 0,
      extra_list: [],
      py: displayTitle.toLowerCase(),
      pyi: displayTitle.slice(0, 4).toLowerCase(),
      sub_source: input.sub_source || 'manual',
      created_at: nowSec(),
      last_poll_at: nowSec(),
    };
    this.subs.unshift(sub);
    this.addLog('INFO', '新增订阅', `已订阅《${sub.official} (${sub.year || '—'})》[TMDB #${sub.tmdb_id}]，已对齐 Emby 库存（${haveEps}/${totalEps}）`);
    this.persist();
    return sub;
  }

  /**
   * Automatically enriches a subscription's genres/region/season_map from TMDB detail API
   * when genres are generic/empty, region is '其他', or a TV show lacks its per-season episode map
   * (used for mapping absolute episode numbers like One Piece E1100 -> S21E14).
   */
  async enrichSubscriptionMetadata(
    sub: Subscription,
    opts?: { forceRefreshStatus?: boolean }
  ): Promise<void> {
    const needsGenres =
      !Array.isArray(sub.genres) ||
      sub.genres.length === 0 ||
      sub.genres.every((g) => g === '剧集' || g === '电影' || g === '剧情');
    const aliasTrim = (sub.alias || '').trim();
    const aliasLooksWestern =
      aliasTrim.length >= 4 &&
      (aliasTrim.match(/[A-Za-z]/g) || []).length >= 4 &&
      !/[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]/.test(aliasTrim);
    const smartRegionCheck = inferSmartRegion({
      region: sub.region,
      title: sub.official || sub.title,
      alias: sub.alias,
      overview: sub.overview,
    });
    const needsRegion =
      !sub.region ||
      sub.region === '其他' ||
      (sub.region === '华语' && (aliasLooksWestern || smartRegionCheck !== '华语'));
    const needsSeasonMap = sub.media_type === 'tv' && (!Array.isArray(sub.season_map) || sub.season_map.length === 0);
    const lastStatusRefresh = this.tmdbStatusRefreshAt.get(sub.id) || 0;
    const statusRefreshCooldownMs = 6 * 60 * 60 * 1000;
    const statusRefreshEligible =
      Boolean(opts?.forceRefreshStatus) || Date.now() - lastStatusRefresh > statusRefreshCooldownMs;
    const needsStatus =
      !sub.tmdb_status ||
      (this.isOngoingSeries(sub) &&
        statusRefreshEligible &&
        (Boolean(opts?.forceRefreshStatus) || (sub.total_eps > 0 && sub.have_eps >= sub.total_eps)));
    const lastAliasRefresh = this.tmdbAliasRefreshAt.get(sub.id) || 0;
    const aliasRefreshCooldownMs = 12 * 60 * 60 * 1000;
    const aliasManuallyEdited = this.manualAliasEditedSubIds.has(sub.id);
    const hasChineseAliasAlready = splitAliasList(sub.alias).some((a) => /[\u4e00-\u9fff]/.test(a));
    const needsAliases =
      !aliasManuallyEdited &&
      (!hasChineseAliasAlready || Date.now() - lastAliasRefresh > aliasRefreshCooldownMs) &&
      (lastAliasRefresh === 0 || Date.now() - lastAliasRefresh > aliasRefreshCooldownMs);

    if (!needsGenres && !needsRegion && !needsSeasonMap && !needsStatus && !needsAliases) return;

    // Bridge synthetic Douban/Bangumi ID to canonical TMDB ID when TMDB API Key is available
    if (this.secrets.tmdb_api_key.trim() && isSyntheticExternalId(sub.tmdb_id)) {
      const bridged = await resolveExternalToTmdb({
        title: sub.official || sub.title,
        originalTitle: sub.alias,
        year: sub.year,
        mediaType: sub.media_type,
        tmdbBase: this.cfg.tmdb_base,
        tmdbApiKey: this.secrets.tmdb_api_key,
      });
      if (bridged.resolved && bridged.tmdbId && bridged.tmdbId > 0) {
        const collision = this.subs.some(
          (other) => other.id !== sub.id && other.tmdb_id === bridged.tmdbId && other.media_type === sub.media_type
        );
        if (!collision) {
          sub.tmdb_id = bridged.tmdbId;
          if (!sub.year && bridged.item?.year) sub.year = bridged.item.year;
          if (!sub.poster && bridged.item?.poster) sub.poster = bridged.item.poster;
        }
      }
    }

    let detailOriginalTitle = '';
    const needsDetailCall = needsGenres || needsRegion || needsSeasonMap || needsStatus;
    if (
      needsDetailCall &&
      this.secrets.tmdb_api_key.trim() &&
      sub.tmdb_id > 0 &&
      !isSyntheticExternalId(sub.tmdb_id) &&
      sub.tmdb_id < 9000000
    ) {
      const detail = await fetchTmdbDetail({
        base: this.cfg.tmdb_base,
        apiKey: this.secrets.tmdb_api_key,
        mediaType: sub.media_type,
        tmdbId: sub.tmdb_id,
      });
      if (detail.ok && detail.item) {
        this.tmdbStatusRefreshAt.set(sub.id, Date.now());
        detailOriginalTitle = detail.item.original_title || '';
        if (detail.item.genres.length > 0 && needsGenres) {
          sub.genres = detail.item.genres;
        }
        if (detail.item.region && detail.item.region !== '其他') {
          sub.region = detail.item.region;
        }
        if (!sub.alias && detail.item.original_title) {
          sub.alias = detail.item.original_title;
        }
        const nextStatus = (detail.item.tmdb_status || '').trim();
        const isNowEnded = /^(?:ended|canceled|cancelled)$/i.test(nextStatus);
        if (detail.item.episodes && detail.item.episodes > 0) {
          if (
            detail.item.episodes > sub.total_eps ||
            (isNowEnded && sub.total_eps > detail.item.episodes && sub.have_eps >= detail.item.episodes)
          ) {
            sub.total_eps = detail.item.episodes;
            sub.missing_eps = Math.max(0, sub.total_eps - sub.have_eps);
          }
        }
        if (detail.item.season_map && detail.item.season_map.length > 0) {
          sub.season_map = detail.item.season_map;
        }
        if (nextStatus) {
          sub.tmdb_status = nextStatus;
        }
        if (!sub.poster && detail.item.poster) {
          sub.poster = detail.item.poster;
        }
        if ((!sub.overview || sub.overview.includes('已加入 CloudSub')) && detail.item.overview) {
          sub.overview = detail.item.overview;
        }
      }
    }

    // Automatically enrich safe Chinese & common aliases from built-in synonym groups + TMDB alternative_titles
    if (needsAliases) {
      this.tmdbAliasRefreshAt.set(sub.id, Date.now());
      let tmdbAltTitles: string[] = [];
      if (
        this.secrets.tmdb_api_key.trim() &&
        sub.tmdb_id > 0 &&
        !isSyntheticExternalId(sub.tmdb_id) &&
        sub.tmdb_id < 9000000
      ) {
        tmdbAltTitles = await fetchTmdbAlternativeTitles({
          base: this.cfg.tmdb_base,
          apiKey: this.secrets.tmdb_api_key,
          mediaType: sub.media_type,
          tmdbId: sub.tmdb_id,
        });
      }
      const discoveredAliases = extractSafeTmdbAliases({
        primaryTitle: sub.official || sub.title,
        originalTitle: detailOriginalTitle,
        tmdbAltTitles,
        existingAlias: sub.alias,
        maxAutoAliases: 5,
      });
      if (discoveredAliases.length > 0) {
        sub.alias = mergeAliasStrings(sub.alias, discoveredAliases, 8);
      }
    }

    // Apply safe smart region fallback only when still '其他'
    sub.region = inferSmartRegion({
      region: sub.region,
      title: sub.official || sub.title,
      alias: sub.alias,
      overview: sub.overview,
    });
    this.persist();
  }

  markSubscriptionAliasManuallyEdited(subId: number): void {
    this.manualAliasEditedSubIds.add(subId);
    this.tmdbAliasRefreshAt.set(subId, Date.now());
  }

  /**
   * Executes parallel PanSou queries across the primary TMDB title and high-signal Chinese/common aliases
   * (e.g. "航海王" + "海贼王"), merging and deduplicating candidates by share URL.
   */
  async searchPanSouMultiKeywords(params: {
    primaryTitle: string;
    alias?: string;
    tmdbId?: number;
    mediaType?: 'movie' | 'tv';
    region?: MediaRegion | string;
    checkLinks?: boolean;
    maxKeywords?: number;
    tmdbAltTitles?: string[];
  }): Promise<{
    ok: boolean;
    items: PanSouItem[];
    error?: string;
    keywords: string[];
    hitKeywords: string[];
    tmdbAltTitles: string[];
  }> {
    const primaryTitle = String(params.primaryTitle || '').trim();
    if (!primaryTitle || !this.cfg.pansou_url.trim()) {
      return { ok: false, items: [], error: '未配置 PanSou 搜索地址', keywords: [], hitKeywords: [], tmdbAltTitles: [] };
    }

    let tmdbAltTitles = Array.isArray(params.tmdbAltTitles) ? params.tmdbAltTitles : [];
    const tmdbId = Number(params.tmdbId || 0);
    if (
      tmdbAltTitles.length === 0 &&
      tmdbId > 0 &&
      !isSyntheticExternalId(tmdbId) &&
      tmdbId < 9000000 &&
      this.secrets.tmdb_api_key.trim()
    ) {
      tmdbAltTitles = await fetchTmdbAlternativeTitles({
        base: this.cfg.tmdb_base,
        apiKey: this.secrets.tmdb_api_key,
        mediaType: params.mediaType === 'movie' ? 'movie' : 'tv',
        tmdbId,
      });
    }

    const keywords = buildPanSouSearchKeywords({
      primaryTitle,
      alias: params.alias,
      tmdbAltTitles,
      region: params.region,
      maxKeywords: params.maxKeywords ?? 3,
    });
    if (keywords.length === 0) {
      return { ok: false, items: [], error: '搜索关键词为空', keywords: [], hitKeywords: [], tmdbAltTitles };
    }

    const results = await Promise.all(
      keywords.map(async (kw) => {
        const res = await searchPanSouReal({
          pansouUrl: this.cfg.pansou_url,
          kw,
          checkLinks: params.checkLinks,
        });
        return { kw, res };
      })
    );

    const byUrl = new Map<string, PanSouItem>();
    const hitKeywords: string[] = [];
    let anyOk = false;
    let firstError = '';

    for (const { kw, res } of results) {
      if (!res.ok) {
        if (!firstError && res.error) firstError = res.error;
        continue;
      }
      anyOk = true;
      if (res.items.length > 0) hitKeywords.push(kw);
      for (const item of res.items) {
        const existing = byUrl.get(item.url);
        if (!existing) {
          byUrl.set(item.url, item);
        } else if (existing.valid !== 'ok' && item.valid === 'ok') {
          byUrl.set(item.url, item);
        }
      }
    }

    return {
      ok: anyOk,
      items: Array.from(byUrl.values()),
      error: anyOk ? undefined : firstError || 'PanSou 搜索失败',
      keywords,
      hitKeywords,
      tmdbAltTitles,
    };
  }

  /**
   * Returns true if a TV subscription is still airing/ongoing according to TMDB status.
   * Ongoing shows must stay `active` even when `missing_eps === 0` so future episodes are tracked.
   */
  isOngoingSeries(sub: Subscription): boolean {
    if (sub.media_type !== 'tv') return false;
    const st = (sub.tmdb_status || '').trim().toLowerCase();
    return st === 'returning series' || st === 'in production' || st === 'planned';
  }

  /**
   * Computes the authoritative real deduplicated episode count for a subscription from the
   * local STRM archive directory (excluding temporary instant-ingest folders like `_temp`).
   */
  getRealLocalArchivedCounts(
    sub: Pick<Subscription, 'tmdb_id' | 'title' | 'official' | 'alias' | 'year' | 'media_type'>
  ) {
    if (!this.cfg.strm_enable || !this.cfg.strm_dir?.trim()) {
      return null;
    }
    const skipDirs = ['_temp'];
    const customTemp = (this.cfg.instant_temp_subdir || '').trim();
    if (customTemp && !skipDirs.includes(customTemp)) skipDirs.push(customTemp);
    const local = countLocalArchivedEpisodesForShow({
      strmRoot: this.cfg.strm_dir,
      tmdbId: sub.tmdb_id,
      title: sub.title,
      official: sub.official,
      alias: sub.alias,
      year: sub.year,
      mediaType: sub.media_type,
      skipTopDirs: skipDirs,
    });
    return local.foundDir ? local : null;
  }

  /**
   * Reconciles a single subscription's `have_eps`, `special_eps`, `missing_eps`, and completion state
   * against real deduplicated local archive files on disk.
   */
  reconcileSubscriptionCountsFromLocalDisk(sub: Subscription): {
    updated: boolean;
    reopened: boolean;
    localFound: boolean;
  } {
    const local = this.getRealLocalArchivedCounts(sub);
    if (!local) return { updated: false, reopened: false, localFound: false };

    const effTotal = sub.media_type === 'movie' ? Math.max(1, sub.total_eps) : sub.total_eps;
    const nextHave = local.regularCount;
    const nextSpecial = local.specialCount;
    const nextMissing = effTotal > 0 ? Math.max(0, effTotal - nextHave) : 0;

    const changed =
      sub.have_eps !== nextHave ||
      sub.special_eps !== nextSpecial ||
      sub.missing_eps !== nextMissing ||
      (nextMissing > 0 && (sub.status === 'done' || sub.state === 'complete'));

    sub.have_eps = nextHave;
    sub.special_eps = nextSpecial;
    sub.missing_eps = nextMissing;
    const pol = this.applyCompletionPolicy(sub);
    return { updated: changed || Boolean(pol.reopened), reopened: Boolean(pol.reopened), localFound: true };
  }

  /**
   * Self-heals stock subscriptions on startup or manual sync when persisted `have_eps`
   * was inflated above the real deduplicated files on disk (e.g. 40 STRM files marked 60/60 done).
   */
  reconcileAllSubscriptionsRealCounts(opts?: { silent?: boolean }): { corrected: number; reopened: number } {
    if (!this.cfg.strm_enable || !this.cfg.strm_dir?.trim()) {
      return { corrected: 0, reopened: 0 };
    }
    let corrected = 0;
    let reopened = 0;
    const correctedTitles: string[] = [];
    for (const sub of this.subs.slice()) {
      const prevHave = sub.have_eps;
      const prevStatus = sub.status;
      const res = this.reconcileSubscriptionCountsFromLocalDisk(sub);
      if (res.updated) {
        corrected += 1;
        if (res.reopened) reopened += 1;
        if (prevHave !== sub.have_eps || prevStatus !== sub.status) {
          correctedTitles.push(
            `《${sub.official || sub.title}》(${prevHave}→${sub.have_eps}/${sub.total_eps}${res.reopened ? '，已恢复追更' : ''})`
          );
        }
      }
    }
    if (corrected > 0) {
      if (!opts?.silent && correctedTitles.length > 0) {
        this.addLog(
          'INFO',
          '真实集数校准',
          `已按本地去重 STRM 实盘校准 ${corrected} 条订阅（恢复追更 ${reopened} 条）：${correctedTitles.slice(0, 6).join('、')}`
        );
      }
      this.persist();
    }
    return { corrected, reopened };
  }

  /**
   * Applies completion & `done_action` policy when a subscription reaches `missing_eps === 0`.
   */
  applyCompletionPolicy(sub: Subscription): { removed: boolean; reopened?: boolean } {
    if (sub.missing_eps > 0) {
      let reopened = false;
      const wasAutoStoppedOnComplete =
        sub.status === 'paused' &&
        sub.state === 'complete' &&
        (sub.state_detail || '').includes('已完结');
      if (sub.status === 'done' || wasAutoStoppedOnComplete) {
        sub.status = 'active';
        reopened = true;
      }
      if (sub.status === 'active') {
        sub.state = 'tracking';
        sub.state_detail =
          sub.media_type === 'movie'
            ? '追更中 · 待入库'
            : `追更中 · 缺 ${sub.missing_eps} 集`;
      } else {
        sub.state = 'tracking';
      }
      return { removed: false, reopened };
    }

    if (this.isOngoingSeries(sub)) {
      if (sub.status !== 'paused') {
        sub.status = 'active';
        sub.state = 'tracking';
        sub.state_detail = `连载中 · 已追平 (${sub.have_eps}/${sub.total_eps})`;
      }
      return { removed: false };
    }

    sub.state = 'complete';
    if (sub.status !== 'active') {
      sub.state_detail =
        sub.media_type === 'movie'
          ? '已入库 · 电影齐集'
          : `已齐 ${sub.have_eps}/${sub.total_eps} 集`;
      return { removed: false };
    }

    if (this.cfg.done_action === 'remove') {
      const idx = this.subs.findIndex((s) => s.id === sub.id);
      if (idx >= 0) {
        this.subs.splice(idx, 1);
        this.addLog(
          'INFO',
          '完结自动移除',
          `《${sub.official || sub.title}》已完结齐集（${sub.have_eps}/${sub.total_eps}），按策略自动移出订阅列表`
        );
        return { removed: true };
      }
    } else if (this.cfg.done_action === 'stop') {
      sub.status = 'paused';
      sub.state_detail = '已完结 · 停止轮询';
    } else {
      sub.status = 'done';
      sub.state_detail =
        sub.media_type === 'movie'
          ? '已入库 · 长周期洗版'
          : `已齐 ${sub.have_eps}/${sub.total_eps} 集`;
    }
    return { removed: false };
  }

  /**
   * Registers newly discovered companion/franchise/theatrical series found inside a share
   * into the Pending queue (sub_id: null) with optional TMDB lookup + WeCom prompt.
   */
  async handleDiscoveredCompanionSeries(
    discovered: DiscoveredSeriesCandidate[],
    opts?: { allowExistingSubs?: boolean }
  ): Promise<number> {
    if (!discovered.length) return 0;
    let added = 0;
    const allowExistingSubs = Boolean(opts?.allowExistingSubs);
    const allowUpgradeDoneSubs = this.cfg.done_action === 'keep';
    const customRules = parseWordsReplaceText(this.wordsReplaceText).rows;
    const linkCheckCache = new Map<
      string,
      { status: 'ok' | 'dead' | 'unknown'; msg: string; checkedAt: number }
    >();

    const mergeStagedFilesIntoPending = (
      existing: PendingItem,
      incoming?: PendingStagedFileRef[]
    ): boolean => {
      if (!incoming || incoming.length === 0) return false;
      const cur = existing.staging_files ? [...existing.staging_files] : [];
      const seenFid = new Set(cur.map((f) => f.fid));
      let addedFiles = 0;
      for (const f of incoming) {
        if (!f.fid || seenFid.has(f.fid)) continue;
        seenFid.add(f.fid);
        cur.push(f);
        addedFiles += 1;
      }
      if (addedFiles > 0) {
        existing.staging_files = cur;
        const videoCount = cur.filter((f) => !f.isSubtitle).length || cur.length;
        existing.note = existing.note.replace(/共\s*\d+\s*个视频/, `共 ${videoCount} 个视频`);
        return true;
      }
      return false;
    };

    for (const cand of discovered) {
      const normSourceTitle = normalizeText(cand.sourceSubTitle || '');
      const sourceSub = this.subs.find(
        (s) =>
          normalizeText(s.official || s.title) === normSourceTitle ||
          normalizeText(s.title) === normSourceTitle
      );
      const sourceAliases: string[] = [];
      if (sourceSub) {
        if (sourceSub.official && sourceSub.official !== cand.sourceSubTitle) {
          sourceAliases.push(sourceSub.official);
        }
        if (sourceSub.title && sourceSub.title !== cand.sourceSubTitle) {
          sourceAliases.push(sourceSub.title);
        }
        if (sourceSub.alias) {
          for (const part of sourceSub.alias.split(/[,，/｜|;\n]+/)) {
            const p = part.trim();
            if (p) sourceAliases.push(p);
          }
        }
      }
      const franchiseHints = [cand.sourceSubTitle, ...sourceAliases].filter(Boolean);

      // Guard 1: Reject pure episode-range / quality / noise / generic movie container folder names
      // (e.g. "1-80", "1-110", "！电影+最新2023大电影", "剧场版", "ONE PIECE 剧场版-内嵌字幕")
      if (
        isNoiseOrEpisodeRangeTitle(cand.cleanedTitle) ||
        isGenericCompanionContainerFolder(cand.cleanedTitle, franchiseHints) ||
        (!cand.rawFolderName.includes(' / ') &&
          (isNoiseOrEpisodeRangeTitle(cand.rawFolderName) ||
            isGenericCompanionContainerFolder(cand.rawFolderName, franchiseHints)))
      ) {
        continue;
      }

      const normClean = normalizeText(cand.cleanedTitle);
      if (!normClean || normClean.length < 2) continue;

      // Guard 2: Must have a valid cloud share URL (never themoviedb.org or dead links) unless held in 115 staging
      let linkStatus: 'ok' | 'dead' | 'unknown' = 'unknown';
      let linkCheckMsg = '';
      let linkCheckedAt: number | undefined;
      if (!cand.fromStaging) {
        if (!isValidCloudShareUrl(cand.shareUrl)) {
          this.addLog(
            'DEBUG',
            '发现同系列拦截',
            `忽略「${cand.rawFolderName}」：来源链接非有效网盘分享地址`
          );
          continue;
        }
        const cacheKey = `${cand.cloud}:${cand.shareUrl}:${cand.sharePw || ''}`;
        let cached = linkCheckCache.get(cacheKey);
        if (!cached) {
          const chk = await verifyShareLinkAliveReal({
            url: cand.shareUrl,
            pw: cand.sharePw,
            cloud: cand.cloud,
            cookie115: this.secrets.cookie115,
            pansouUrl: this.cfg.pansou_url,
          });
          cached = { status: chk.status, msg: chk.msg, checkedAt: nowSec() };
          linkCheckCache.set(cacheKey, cached);
        }
        linkStatus = cached.status;
        linkCheckMsg = cached.msg;
        linkCheckedAt = cached.checkedAt;
        if (cached.status === 'dead') {
          this.addLog(
            'DEBUG',
            '发现同系列验活',
            `跳过已失效链接「${cand.rawFolderName}」：${cached.msg}`
          );
          continue;
        }
      } else {
        linkStatus = 'ok';
        linkCheckMsg = '已安全保留在 115 暂存目录';
        linkCheckedAt = nowSec();
      }

      // Skip if already subscribed or already waiting in pending queue (pre-TMDB check)
      const queryPlan = buildCompanionTmdbQueries({
        cleanedTitle: cand.cleanedTitle,
        sourceSubTitle: cand.sourceSubTitle,
        sourceAliases,
        year: cand.year,
      });
      const normSource = normalizeText(cand.sourceSubTitle || '');
      const needsFranchisePrefix = queryPlan.needsFranchisePrefix;

      const findMatchingExistingSub = (normName: string, tmdbId?: number): Subscription | undefined =>
        this.subs.find((s) => {
          if (tmdbId && s.tmdb_id === tmdbId) return true;
          const normSub = normalizeText(s.official || s.title);
          if (normSub === normName) return true;
          if (
            needsFranchisePrefix &&
            normSub.includes(normSource) &&
            normSub.includes(normClean) &&
            normClean.length >= 3
          ) {
            return true;
          }
          return normalizeText(s.alias).includes(normName);
        });

      const canRouteExistingSubForSplit = (
        sub: Subscription,
        candFiles?: PendingStagedFileRef[]
      ): { allow: boolean; isWashUpgrade: boolean } => {
        if (!allowExistingSubs) return { allow: false, isWashUpgrade: false };
        if (sub.status === 'active') return { allow: true, isWashUpgrade: false };
        if (sub.status === 'done' && allowUpgradeDoneSubs) {
          const sampleTexts = [
            cand.rawFolderName,
            cand.relationReason,
            ...(candFiles || []).map((f) => `${f.parentHint || ''} ${f.name}`),
          ];
          let incomingRank = 0;
          for (const txt of sampleTexts) {
            const r = computeSimpleQualityRank(txt);
            if (r > incomingRank) incomingRank = r;
          }
          let existingRank: number | undefined;
          if (this.cfg.strm_enable && this.cfg.strm_dir) {
            const subCls = classifyMediaCategory({
              mediaType: sub.media_type,
              genres: sub.genres,
              region: sub.region,
              categoryDirs: this.cfg.category_dirs,
              categoryOverride: sub.category_override,
              title: sub.official || sub.title,
              alias: sub.alias,
              overview: sub.overview,
            });
            const showDir = `${sub.official || sub.title}${sub.year ? ` (${sub.year})` : ''}${sub.tmdb_id ? ` {tmdb-${sub.tmdb_id}}` : ''}`;
            const localRanks = listExistingLocalEpisodeRanks(
              this.cfg.strm_dir,
              [subCls.categoryFolder, subCls.subCategory, showDir],
              sub.media_type
            );
            if (sub.media_type === 'movie') {
              const mr = localRanks.get('__MOVIE__');
              if (mr !== undefined) existingRank = mr;
            } else if (localRanks.size > 0) {
              existingRank = Math.min(...Array.from(localRanks.values()));
            }
          }
          if (existingRank === undefined) {
            const lib = this.library.find(
              (l) => l.tmdb_id === sub.tmdb_id && l.media_type === sub.media_type
            );
            if (lib?.quality) {
              const lr = computeSimpleQualityRank(lib.quality);
              if (lr > 0) existingRank = lr;
            }
          }
          if (existingRank !== undefined && existingRank >= incomingRank) {
            return { allow: false, isWashUpgrade: false };
          }
          return { allow: true, isWashUpgrade: true };
        }
        return { allow: false, isWashUpgrade: false };
      };

      let matchedExistingSub = findMatchingExistingSub(normClean);
      let matchedRouteCheck = matchedExistingSub
        ? canRouteExistingSubForSplit(matchedExistingSub, cand.stagingFiles)
        : { allow: true, isWashUpgrade: false };
      if (matchedExistingSub && !matchedRouteCheck.allow) continue;

      const existingPendingPre = this.pending.find(
        (p) =>
          p.state === 'wait' &&
          ((matchedExistingSub && p.sub_id === matchedExistingSub.id && p.url === cand.shareUrl) ||
            normalizeText(p.title) === normClean ||
            (p.sub_id === null && p.note.includes(cand.rawFolderName)))
      );
      if (existingPendingPre) {
        mergeStagedFilesIntoPending(existingPendingPre, cand.stagingFiles);
        continue;
      }

      let resolvedTitle = matchedExistingSub ? matchedExistingSub.official || matchedExistingSub.title : cand.cleanedTitle;
      let resolvedYear = matchedExistingSub?.year || cand.year || '';
      let resolvedPoster = matchedExistingSub?.poster || '';
      let resolvedTmdbId: number | undefined = matchedExistingSub?.tmdb_id || undefined;
      let resolvedMediaType = matchedExistingSub?.media_type || cand.mediaTypeGuess;
      let tmdbMatched = Boolean(matchedExistingSub && matchedExistingSub.tmdb_id > 0);

      if (!tmdbMatched && this.secrets.tmdb_api_key.trim()) {
        const searchKind = cand.mediaTypeGuess === 'movie' ? 'movie' : 'multi';
        const seenTmdb = new Set<string>();
        let bestHit: RankingItem | null = null;
        let bestSim = 0;

        for (const qObj of queryPlan.queries) {
          let sr = await searchTmdb({
            base: this.cfg.tmdb_base,
            apiKey: this.secrets.tmdb_api_key,
            kw: qObj.kw,
            kind: searchKind,
            year: qObj.year,
          });
          if ((!sr.ok || sr.items.length === 0) && qObj.year) {
            sr = await searchTmdb({
              base: this.cfg.tmdb_base,
              apiKey: this.secrets.tmdb_api_key,
              kw: qObj.kw,
              kind: searchKind,
            });
          }
          if ((!sr.ok || sr.items.length === 0) && searchKind !== 'multi') {
            sr = await searchTmdb({
              base: this.cfg.tmdb_base,
              apiKey: this.secrets.tmdb_api_key,
              kw: qObj.kw,
              kind: 'multi',
            });
          }
          if (sr.ok && sr.items.length > 0) {
            for (const item of sr.items.slice(0, 8)) {
              const dedupKey = `${item.media_type}:${item.tmdb_id}`;
              if (!seenTmdb.has(dedupKey)) {
                seenTmdb.add(dedupKey);
                const sim = scoreCompanionTmdbCandidate({
                  cleanedTitle: cand.cleanedTitle,
                  year: cand.year,
                  sourceSubTitle: cand.sourceSubTitle,
                  plan: queryPlan,
                  candidate: item,
                  customRules,
                });
                if (sim > bestSim) {
                  bestSim = sim;
                  bestHit = item;
                }
              }
            }
          }
          // Stop querying early once we have a high-confidence match
          if (bestHit && bestSim >= 0.85) {
            break;
          }
        }

        if (bestHit && bestSim >= 0.58) {
          resolvedTitle = bestHit.title;
          resolvedYear = bestHit.year || resolvedYear;
          resolvedPoster = bestHit.poster;
          resolvedTmdbId = bestHit.tmdb_id;
          resolvedMediaType = bestHit.media_type;
          tmdbMatched = true;
        }
      }

      // Guard 3: Never push unmatched multi-file movie folders (e.g. "ONE PIECE 剧场版-内嵌字幕" with 14 files)
      // into Pending — without a real TMDB movie match, subscribing them creates bogus 700000+ entries.
      if (!tmdbMatched && resolvedMediaType === 'movie' && cand.fileCount >= 3) {
        this.addLog(
          'WARN',
          '发现同系列拦截',
          `跳过未命中 TMDB 的多文件电影目录「${cand.rawFolderName}」（${cand.fileCount} 个视频，疑似合集容器），防止创建无效订阅`
        );
        continue;
      }

      // Post-TMDB dedup check: merge staging_files when two variants (e.g. 黄金岛大冒险 & 黄金岛冒险) resolve to the same TMDB movie
      const normResolved = normalizeText(resolvedTitle);
      if (!matchedExistingSub) {
        matchedExistingSub = findMatchingExistingSub(normResolved, resolvedTmdbId);
        if (matchedExistingSub) {
          matchedRouteCheck = canRouteExistingSubForSplit(matchedExistingSub, cand.stagingFiles);
          if (!matchedRouteCheck.allow) continue;
          resolvedTitle = matchedExistingSub.official || matchedExistingSub.title;
          resolvedYear = matchedExistingSub.year || resolvedYear;
          resolvedPoster = matchedExistingSub.poster || resolvedPoster;
          resolvedTmdbId = matchedExistingSub.tmdb_id || resolvedTmdbId;
          resolvedMediaType = matchedExistingSub.media_type;
          tmdbMatched = Boolean(resolvedTmdbId);
        }
      }
      const existingPendingPost = this.pending.find(
        (p) =>
          p.state === 'wait' &&
          ((matchedExistingSub && p.sub_id === matchedExistingSub.id && p.url === cand.shareUrl) ||
            (resolvedTmdbId && p.tmdb_id === resolvedTmdbId && p.url === cand.shareUrl) ||
            normalizeText(p.title) === normResolved)
      );
      if (existingPendingPost) {
        mergeStagedFilesIntoPending(existingPendingPost, cand.stagingFiles);
        continue;
      }

      const isBoundExisting = Boolean(matchedExistingSub);
      const isWashUpgrade = isBoundExisting && matchedRouteCheck.isWashUpgrade;
      const item: PendingItem = {
        id: ++this.nextPendingId,
        sub_id: matchedExistingSub ? matchedExistingSub.id : null,
        tmdb_id: resolvedTmdbId,
        media_type: resolvedMediaType,
        title: resolvedTitle,
        year: resolvedYear,
        poster: resolvedPoster,
        cloud: cand.cloud,
        url: cand.shareUrl,
        pw: cand.sharePw,
        note: `【同系列发现】${cand.rawFolderName}（共 ${cand.fileCount} 个视频，来自《${cand.sourceSubTitle}》分享包）`,
        score: tmdbMatched ? 0.88 : 0.72,
        reason: isWashUpgrade
          ? `${cand.relationReason} · 命中已完成订阅（洗版升级候选）`
          : isBoundExisting
            ? `${cand.relationReason} · 命中已有追更订阅`
            : cand.relationReason,
        ai_verdict: isWashUpgrade
          ? '已绑定已完成订阅，确认后将按洗版策略比对画质并升级入库'
          : isBoundExisting
            ? '已绑定现有订阅并记录包内文件清单，确认后直接归档入库'
            : cand.fromStaging
              ? tmdbMatched
                ? '已保留在 115 暂存目录，确认后可一键新增订阅并直接归档入库'
                : '已保留在 115 暂存目录（TMDB 未高置信匹配，请人工核对原目录名后决定）'
              : cand.stagingFiles && cand.stagingFiles.length > 0
                ? tmdbMatched
                  ? '已记录阿里分享文件清单（含 SHA1），确认后免扫目录直接秒传入库'
                  : '已记录阿里分享文件清单（TMDB 未高置信匹配，请人工核对原目录名后决定）'
                : tmdbMatched
                  ? '来自同分享包且链接验活通过，确认后可新增订阅并归档入库'
                  : '链接验活通过，但 TMDB 未高置信匹配，请核对原目录名后再决定',
        state: 'wait',
        from_staging: cand.fromStaging,
        source_sub_title: cand.sourceSubTitle,
        staging_rx_cid: cand.stagingRxCid,
        staging_folder_cids: cand.stagingFolderCids,
        staging_files: cand.stagingFiles,
        link_status: linkStatus,
        link_check_msg: linkCheckMsg,
        link_checked_at: linkCheckedAt,
        created_at: nowSec(),
      };
      this.pending.unshift(item);
      added += 1;

      this.addLog(
        'INFO',
        isWashUpgrade ? '合集拆分洗版' : '发现同系列剧',
        isWashUpgrade
          ? `从《${cand.sourceSubTitle}》资源包拆分出已完成订阅《${resolvedTitle}${resolvedYear ? ` (${resolvedYear})` : ''}》的洗版候选，已加入待确认队列`
          : isBoundExisting
            ? `从《${cand.sourceSubTitle}》资源包拆分出已有订阅《${resolvedTitle}${resolvedYear ? ` (${resolvedYear})` : ''}》，已加入待确认队列`
            : `在《${cand.sourceSubTitle}》资源包中发现未订阅的同系列/剧场版「${cand.rawFolderName}」→ 识别为《${resolvedTitle}${resolvedYear ? ` (${resolvedYear})` : ''}》，已加入待确认队列`
      );

      if (this.cfg.wecom_corpid && this.secrets.wecom_secret) {
        await this.sendWecomNotice({
          kind: 'companion',
          badge: '发现同系列',
          title: `${resolvedTitle}${resolvedYear ? ` (${resolvedYear})` : ''}`,
          subtitle: `是否添加到订阅并自动归档？（来自《${cand.sourceSubTitle}》资源包）`,
          posterUrl: resolvedPoster,
          jumpUrl:
            this.cfg.public_url ||
            (resolvedTmdbId ? `https://www.themoviedb.org/${resolvedMediaType}/${resolvedTmdbId}` : ''),
          btnText: '去确认',
          fields: [
            { label: '原目录名', value: cand.rawFolderName, icon: '📁', highlight: true },
            { label: '视频数量', value: `${cand.fileCount} 个视频`, icon: '🎬' },
            {
              label: '当前状态',
              value: cand.fromStaging
                ? '已安全保留在 115 暂存区，前往「待确认」可一键订阅归档'
                : '已加入「待确认」队列，可一键决定是否订阅',
              icon: '⏳',
            },
          ],
          overview: cand.relationReason,
          footer: `${new Date().toLocaleString('zh-CN', { hour12: false })} · CloudSub`,
        });
      }
    }

    if (added > 0) this.persist();
    return added;
  }

  /**
   * Executes the full ttd-free pipeline:
   * Transfer (115/Aliyun) -> Canonical Rename -> Automatic Category Archive -> STRM -> Auto Emby Refresh + Ingest Log
   */
  recordTransfer(params: {
    subId: number;
    subTitle: string;
    cloud: '115' | 'aliyun';
    url: string;
    pw: string;
    note: string;
    score?: number;
    archivedEpisodeCount?: number;
    archivedEpisodeLabel?: string;
    tmdbIdOverride?: number;
    mediaTypeOverride?: MediaType;
    yearOverride?: string;
    categoryOverride?: MediaCategory;
    subCategoryOverride?: string;
    actualArchivePath?: string;
    actualShowFolderPath?: string;
    actualRenamedName?: string;
    actualOriginalName?: string;
    specialRoutedOverride?: boolean;
    actualSizeBytes?: number;
  }): FoundRecord {
    const t = nowSec();
    const sub =
      (params.subId ? this.subs.find((s) => s.id === params.subId) : undefined) ||
      (params.tmdbIdOverride
        ? this.subs.find(
            (s) =>
              s.tmdb_id === params.tmdbIdOverride &&
              (!params.mediaTypeOverride || s.media_type === params.mediaTypeOverride)
          )
        : undefined);
    const rank = this.rankings.find(
      (r) =>
        (params.tmdbIdOverride && r.tmdb_id === params.tmdbIdOverride) ||
        (sub && r.tmdb_id === sub.tmdb_id) ||
        r.title === params.subTitle
    );
    const mediaType = params.mediaTypeOverride || sub?.media_type || rank?.media_type || 'tv';
    const genres = sub?.genres || rank?.genres || [];
    const region = inferSmartRegion({
      region: sub?.region || rank?.region,
      title: params.subTitle,
      alias: sub?.alias,
      overview: sub?.overview || rank?.overview,
    });
    const tmdbId = params.tmdbIdOverride || sub?.tmdb_id || rank?.tmdb_id || 9000000 + this.nextFoundId;
    const year = params.yearOverride || sub?.year || rank?.year || '2025';
    const parsedRules = parseWordsReplaceText(this.wordsReplaceText);

    const evalRes = evaluateMatchAndNaming({
      subTitle: params.subTitle,
      subYear: year,
      tmdbId,
      mediaType,
      genres,
      region,
      categoryOverride: params.categoryOverride || sub?.category_override,
      alias: sub?.alias,
      overview: sub?.overview || rank?.overview,
      libraryRootPath: this.cfg.library_root_path,
      categoryDirs: this.cfg.category_dirs,
      note: params.actualRenamedName || params.note,
      seasonMap: sub?.season_map,
      customReplaceRules: parsedRules.rows,
    });

    const libRoot = this.cfg.library_root_path.replace(/\/+$/, '');
    const joinLibPath = (rel: string) => {
      const cleaned = rel.trim();
      if (!cleaned) return '';
      if (cleaned.startsWith('/')) return cleaned;
      return libRoot ? `${libRoot}/${cleaned.replace(/^\/+/, '')}` : cleaned;
    };

    const effCategory: MediaCategory = params.categoryOverride || evalRes.category;
    const effSubCategory: string = params.subCategoryOverride || evalRes.sub_category;
    const effRenamedName = params.actualRenamedName || evalRes.formatted_file;
    const effOriginalName = (params.actualOriginalName || params.note).slice(0, 76);
    const effSpecialRouted = params.specialRoutedOverride ?? evalRes.is_special;
    const parentArchiveDir = params.actualArchivePath
      ? joinLibPath(params.actualArchivePath)
      : evalRes.archive_path.slice(0, evalRes.archive_path.lastIndexOf('/'));
    const refreshStatus = this.cfg.emby_auto_refresh ? '自动刷新成功' : '等待下次扫描';
    const msg =
      params.cloud === '115'
        ? `115 转存 → 规范改名 → 归档至「${effCategory}/${effSubCategory}」→ Emby ${refreshStatus}`
        : `阿里秒传 → 规范改名 → 归档至「${effCategory}/${effSubCategory}」→ Emby ${refreshStatus}`;

    const rec: FoundRecord = {
      id: ++this.nextFoundId,
      sub_id: sub?.id ?? params.subId,
      sub_title: params.subTitle,
      cloud: params.cloud,
      url: params.url,
      pw: params.pw,
      note: params.note,
      score: params.score ?? evalRes.score,
      matched: true,
      transferred: true,
      archive_path: parentArchiveDir,
      msg,
      created_at: t,
      updated_at: t,
    };
    this.found.unshift(rec);

    const deltaEps = Math.max(0, params.archivedEpisodeCount ?? 1);

    // Update subscription episode coverage using real deduplicated local archive files whenever available
    // (NEVER blindly stack `have_eps + deltaEps` across repeated transfers!)
    if (sub) {
      const localReal = this.getRealLocalArchivedCounts(sub);
      const effTotal = sub.media_type === 'movie' ? Math.max(1, sub.total_eps) : sub.total_eps;
      if (localReal) {
        sub.have_eps = localReal.regularCount;
        sub.special_eps = localReal.specialCount;
        sub.missing_eps = effTotal > 0 ? Math.max(0, effTotal - sub.have_eps) : 0;
      } else {
        // Fallback when local STRM directory does not exist (e.g. STRM disabled):
        // avoid stacking whole-batch duplicate counts blindly on top of existing have_eps
        if (sub.media_type === 'movie') {
          sub.have_eps = deltaEps > 0 ? 1 : sub.have_eps;
          sub.missing_eps = Math.max(0, effTotal - sub.have_eps);
        } else if (deltaEps > 0) {
          const nextHave = deltaEps === 1 ? sub.have_eps + 1 : Math.max(sub.have_eps, deltaEps);
          sub.have_eps = effTotal > 0 ? Math.min(effTotal, nextHave) : nextHave;
          sub.missing_eps = effTotal > 0 ? Math.max(0, effTotal - sub.have_eps) : 0;
        }
        if (effSpecialRouted) sub.special_eps += 1;
      }
      sub.skip_rounds = 0;
      sub.miss_rounds = 0;
      sub.last_poll_at = t;
      this.suspects = this.suspects.filter((sp) => sp.sub_id !== sub.id);
      this.applyCompletionPolicy(sub);
    }

    // Record in Archive Ledger
    this.archiveLedger.unshift({
      id: ++this.nextLedgerId,
      sub_id: sub?.id ?? params.subId,
      sub_title: params.subTitle,
      original_name: effOriginalName,
      renamed_name: effRenamedName,
      category: effCategory,
      sub_category: effSubCategory,
      archive_path: parentArchiveDir,
      special_routed: effSpecialRouted,
      emby_refreshed: this.cfg.emby_auto_refresh,
      ts: t,
    });

    // Upsert Emby Media Library inventory
    const qualityLabel = evalRes.tag_string ? evalRes.tag_string.split('.').slice(0, 3).join(' · ') : '4K · HEVC';
    const existingLib = this.library.find((l) => l.tmdb_id === tmdbId && l.media_type === mediaType);
    const libFolder = params.actualShowFolderPath
      ? joinLibPath(params.actualShowFolderPath)
      : params.actualArchivePath
        ? joinLibPath(params.actualArchivePath)
        : [
            libRoot,
            classifyMediaCategory({
              mediaType,
              genres,
              region,
              categoryOverride: params.categoryOverride || sub?.category_override,
              title: params.subTitle,
              alias: sub?.alias,
              note: params.note,
              overview: sub?.overview || rank?.overview,
              categoryDirs: this.cfg.category_dirs,
            }).categoryFolder,
            effSubCategory,
            evalRes.formatted_dir,
          ].join('/');

    const realSizeGb =
      params.actualSizeBytes && params.actualSizeBytes > 0
        ? Math.round((params.actualSizeBytes / (1024 * 1024 * 1024)) * 10) / 10
        : null;

    if (existingLib) {
      existingLib.have_eps = sub
        ? sub.have_eps
        : Math.min(existingLib.total_eps || existingLib.have_eps + deltaEps, existingLib.have_eps + deltaEps);
      if (effSpecialRouted) existingLib.special_eps += 1;
      existingLib.file_count = Math.max(existingLib.file_count, existingLib.have_eps || deltaEps);
      if (realSizeGb !== null) {
        existingLib.size_gb =
          mediaType === 'movie'
            ? realSizeGb
            : Math.round((existingLib.size_gb + realSizeGb) * 10) / 10;
      } else {
        existingLib.size_gb = Math.round((existingLib.size_gb + 4.2 * deltaEps) * 10) / 10;
      }
      if (params.actualShowFolderPath || params.actualArchivePath) {
        existingLib.library_path = libFolder;
      }
      existingLib.quality = qualityLabel;
      existingLib.updated_at = t;
    } else {
      const totalEps = sub?.total_eps || rank?.episodes || (mediaType === 'movie' ? 1 : 24);
      this.library.unshift({
        id: `lib_${tmdbId}`,
        tmdb_id: tmdbId,
        title: params.subTitle,
        year,
        media_type: mediaType,
        category: effCategory,
        sub_category: effSubCategory,
        poster: sub?.poster || rank?.poster || '',
        library_path: libFolder,
        quality: qualityLabel,
        have_eps: sub ? sub.have_eps : Math.min(totalEps, deltaEps),
        total_eps: totalEps,
        special_eps: mediaType === 'tv' && effSpecialRouted ? 1 : 0,
        file_count: deltaEps,
        size_gb: realSizeGb !== null ? realSizeGb : mediaType === 'movie' ? 28.4 : Math.round(4.6 * deltaEps * 10) / 10,
        emby_item_id: `emby_${88200 + this.library.length}`,
        updated_at: t,
      });
    }

    // Append Ingest Record
    const epLabel =
      params.archivedEpisodeLabel ||
      (mediaType === 'movie'
        ? '正片'
        : `S${String(evalRes.season).padStart(2, '0')}E${(evalRes.episode || String(sub?.have_eps || 1)).padStart(2, '0')}`);

    this.ingested.unshift({
      id: ++this.nextIngestId,
      tmdb_id: tmdbId,
      title: params.subTitle,
      media_type: mediaType,
      category: effCategory,
      sub_category: effSubCategory,
      archive_path: parentArchiveDir,
      quality: qualityLabel,
      episode_label: epLabel,
      emby_refresh_status: refreshStatus,
      ts: t,
    });

    this.addLog('INFO', '自动归档入库', `[#${sub?.id ?? params.subId} ${params.subTitle}] ${msg}`);
    this.persist();
    return rec;
  }

  /**
   * Schedules a debounced, single-flight Emby library re-sync right after an archive triggers
   * Emby refresh so CloudSub's local `library` table picks up the newly indexed item within seconds
   * instead of waiting for the 30-minute periodic `emby_sync` cron.
   */
  private schedulePostTransferEmbySync(label: string) {
    if (this.cfg.emby_server_mode !== 'pure_standalone' && !(this.cfg.emby_url && this.secrets.emby_api_key)) {
      return;
    }
    if (this.embyPostRefreshTimer) {
      clearTimeout(this.embyPostRefreshTimer);
      this.embyPostRefreshTimer = null;
    }
    this.embyPostRefreshTimer = setTimeout(() => {
      this.embyPostRefreshTimer = null;
      if (this.embyPostRefreshInFlight) return;
      this.embyPostRefreshInFlight = true;
      void this.syncEmbyLibraryReal()
        .then((res) => {
          if (res.live) {
            this.addLog('INFO', 'Emby库即时对账', `[${label}] 归档后已自动同步 Emby 片库（${res.items} 部 / ${res.files} 文件）`);
            this.persist();
          }
        })
        .catch(() => {
          // Non-fatal: periodic emby_sync job will retry
        })
        .finally(() => {
          this.embyPostRefreshInFlight = false;
        });
    }, 4500);
    if (typeof this.embyPostRefreshTimer.unref === 'function') {
      this.embyPostRefreshTimer.unref();
    }
  }

  /**
   * Executes a real cloud transfer when 115 Cookie is configured, then renames,
   * creates 4-category target path, moves files, triggers Emby refresh & WeCom notify,
   * and persists everything into SQLite.
   */
  async executeTransferReal(params: {
    subId: number;
    tmdbId?: number;
    mediaType?: 'movie' | 'tv';
    subTitle: string;
    year?: string;
    genres?: string[];
    region?: MediaRegion;
    cloud: '115' | 'aliyun';
    url: string;
    pw: string;
    note: string;
    score: number;
    prelistedAliFiles?: PendingStagedFileRef[];
    targetFolderHint?: string;
  }): Promise<{ ok: boolean; skippedDuplicate?: boolean; record?: FoundRecord; msg: string }> {
    const sub = this.subs.find((s) => s.id === params.subId) || this.subs.find((s) => s.tmdb_id === params.tmdbId);
    if (sub) {
      await this.enrichSubscriptionMetadata(sub);
    }
    const rank = this.rankings.find((r) => r.tmdb_id === (sub?.tmdb_id || params.tmdbId));
    const mediaType = params.mediaType || sub?.media_type || rank?.media_type || 'tv';
    const year = params.year || sub?.year || rank?.year || '';
    const genres =
      params.genres && params.genres.length > 0
        ? params.genres
        : sub?.genres?.length
          ? sub.genres
          : rank?.genres || [];
    const region = inferSmartRegion({
      region: params.region || sub?.region || rank?.region,
      title: params.subTitle,
      alias: sub?.alias,
      overview: sub?.overview || rank?.overview,
    });
    const tmdbId = params.tmdbId || sub?.tmdb_id || 0;

    const customRules = parseWordsReplaceText(this.wordsReplaceText).rows;
    const transferCls = classifyMediaCategory({
      mediaType,
      genres,
      region,
      categoryOverride: sub?.category_override,
      title: params.subTitle,
      alias: sub?.alias,
      overview: sub?.overview || rank?.overview,
    });
    const crossConflict = await detectTmdbCrossFormatConflictReal({
      base: this.cfg.tmdb_base,
      apiKey: this.secrets.tmdb_api_key,
      title: params.subTitle,
      tmdbId,
      mediaType,
      subCategory: transferCls.category,
      subYear: year,
    });

    const isPermanentShareFailure = (errMsg: string): boolean =>
      /(链接已过期|分享已取消|涉嫌违规|访问码错误|链接已失效|你已经转存过该文件|share_link is cancelled|share_link is forbidden|share_link is not found|ShareLink\.(Cancelled|Expired|Forbidden)|115 秒传库暂未收录|未发现可秒传的视频文件|已被违规屏蔽)/i.test(
        errMsg
      );

    const recordDeadOrDuplicateLink = (errMsg: string, alreadyExists = false) => {
      if (!params.url || this.found.some((f) => f.url === params.url)) return;
      const t = nowSec();
      this.found.unshift({
        id: ++this.nextFoundId,
        sub_id: params.subId,
        sub_title: params.subTitle,
        cloud: params.cloud,
        url: params.url,
        pw: params.pw,
        note: params.note,
        score: params.score,
        matched: alreadyExists,
        transferred: alreadyExists,
        msg: errMsg,
        created_at: t,
        updated_at: t,
      });
    };

    // Track real transfer outputs for accurate episode counts & rich WeCom notifications
    let transferredFiles: Array<{ oldName: string; newName: string }> = [];
    let archivedWorks: ArchivedWorkReceipt[] = [];
    let strmGenerated = 0;
    let upgradedCleaned = 0;
    let routedOtherCount = 0;
    let excludedCount = 0;
    const allowUpgradeDoneSubs = this.cfg.done_action === 'keep';

    // If real 115 cookie is present, execute real 115 API transfer/rename/archive + STRM!
    if (this.secrets.cookie115.trim()) {
      if (params.cloud === '115') {
        const realRes = await receiveAndArchive115Real({
          cookie: this.secrets.cookie115,
          shareUrl: params.url,
          sharePw: params.pw,
          stagingCid: this.cfg.cdir_cid || '0',
          libraryRootCid: this.cfg.library_root_cid || '0',
          sourceSubId: sub?.id || params.subId,
          title: params.subTitle,
          year,
          tmdbId,
          mediaType,
          genres,
          region,
          categoryOverride: sub?.category_override,
          alias: [sub?.alias, rank?.original_title].filter(Boolean).join(', ') || undefined,
          shareNote: params.note,
          overview: sub?.overview || rank?.overview,
          seasonMap: sub?.season_map,
          allSubs: this.subs,
          customReplaceRules: customRules,
          categoryDirs: this.cfg.category_dirs,
          upgradeDeleteOld: Boolean(this.cfg.upgrade_delete_old),
          allowUpgradeDoneSubs,
          hasCrossFormatCounterpart: crossConflict.hasConflict,
          counterpartYear: crossConflict.conflictYear,
          strmConfig: {
            enable: this.cfg.strm_enable,
            dir: this.cfg.strm_dir,
            baseUrl: this.cfg.strm_base_url,
            secret: this.secrets.strm_secret,
          },
          onVideosReady: ({ archivePath, videos }) => {
            if (!videos.length) return;
            const cat: MediaCategory =
              sub?.category_override ||
              (genres.some((g) => /纪录|documentary/i.test(g))
                ? '纪录片'
                : genres.some((g) => /动画|动漫|animation/i.test(g))
                  ? '动漫'
                  : mediaType === 'movie'
                    ? '电影'
                    : '剧集');
            this.recordStandaloneArchivedFiles({
              title: params.subTitle,
              year,
              tmdbId: tmdbId || undefined,
              mediaType,
              category: cat,
              poster: sub?.poster || rank?.poster || '',
              overview: sub?.overview || rank?.overview || '',
              genres,
              folderPath: archivePath || params.subTitle,
              files: videos.map((v) => ({
                pickCode: v.pickCode,
                fid: v.fid,
                fileName: v.finalName,
                relPath: v.seasonDir ? `${archivePath}/${v.seasonDir}/${v.finalName}` : `${archivePath}/${v.finalName}`,
              })),
            });
          },
        });
        if (!realRes.ok) {
          const alreadyExists = realRes.msg.includes('你已经转存过该文件');
          if (alreadyExists) {
            recordDeadOrDuplicateLink(realRes.msg, true);
            this.addLog('INFO', '115已存在跳过', `[${params.subTitle}] ${realRes.msg}（已记入去重列表，不再重复转存）`);
          } else {
            if (isPermanentShareFailure(realRes.msg)) {
              recordDeadOrDuplicateLink(realRes.msg, false);
            }
            this.addLog('WARN', '115真实转存失败', `[${params.subTitle}] ${realRes.msg}`);
          }
          this.persist();
          return { ok: false, msg: realRes.msg };
        }
        transferredFiles = realRes.renamedFiles || [];
        archivedWorks = realRes.archivedWorks || [];
        strmGenerated = realRes.strmGenerated || 0;
        upgradedCleaned = realRes.upgradedCleaned || 0;
        routedOtherCount = realRes.routedOtherCount || 0;
        excludedCount = realRes.excludedCount || 0;
        this.addLog('INFO', '115真实转存', `[${params.subTitle}] ${realRes.msg}`);
        if (realRes.discoveredSeries && realRes.discoveredSeries.length > 0) {
          await this.handleDiscoveredCompanionSeries(realRes.discoveredSeries);
        }
        // If every target episode in this share already existed on 115 at >= quality,
        // record URL as seen/deduped and do NOT inflate have_eps or send duplicate notifications!
        if (realRes.receivedCount === 0 && (realRes.skippedExistingCount || 0) > 0) {
          recordDeadOrDuplicateLink(realRes.msg, true);
          if (sub) this.reconcileSubscriptionCountsFromLocalDisk(sub);
          this.persist();
          return { ok: true, skippedDuplicate: true, msg: realRes.msg };
        }
      } else {
        if (this.cfg.ali_auth_circuit_open) {
          const msg = '阿里云盘认证熔断已触发，请先在「网盘与分类路径」重新扫码登录或点击重连阿里云盘';
          this.addLog('WARN', '阿里→115秒传拦截', `[${params.subTitle}] ${msg}`);
          this.persist();
          return { ok: false, msg };
        }
        const aliRl = getAliRateLimitState();
        if (aliRl.backoffRemainingSec > 0) {
          const msg = `阿里云盘频率保护冷却中（剩余 ${aliRl.backoffRemainingSec} 秒），已跳过本次阿里→115 秒传`;
          this.addLog('WARN', '阿里风控保护', `[${params.subTitle}] ${msg}`);
          this.persist();
          return { ok: false, msg };
        }
        const rapid = await aliShareRapidTransferTo115Real({
          cookie115: this.secrets.cookie115,
          aliRefreshToken: this.secrets.ali_refresh_token,
          onRotatedAliToken: (newRt) => {
            this.secrets.ali_refresh_token = newRt;
            this.persist();
          },
          onAliFatalAuth: () => {
            this.cfg.ali_auth_circuit_open = true;
            this.persist();
          },
          aliParentId: this.cfg.ali_parent_id || 'root',
          shareUrl: params.url,
          sharePw: params.pw,
          libraryRootCid: this.cfg.library_root_cid || '0',
          sourceSubId: sub?.id || params.subId,
          title: params.subTitle,
          year,
          tmdbId,
          mediaType,
          genres,
          region,
          categoryOverride: sub?.category_override,
          alias: [sub?.alias, rank?.original_title].filter(Boolean).join(', ') || undefined,
          shareNote: params.note,
          overview: sub?.overview || rank?.overview,
          seasonMap: sub?.season_map,
          allSubs: this.subs,
          customReplaceRules: customRules,
          categoryDirs: this.cfg.category_dirs,
          upgradeDeleteOld: Boolean(this.cfg.upgrade_delete_old),
          allowUpgradeDoneSubs,
          hasCrossFormatCounterpart: crossConflict.hasConflict,
          counterpartYear: crossConflict.conflictYear,
          strmConfig: {
            enable: this.cfg.strm_enable,
            dir: this.cfg.strm_dir,
            baseUrl: this.cfg.strm_base_url,
            secret: this.secrets.strm_secret,
          },
          prelistedFiles: params.prelistedAliFiles,
          targetFolderHint: params.targetFolderHint,
        });
        if (!rapid.ok) {
          if (isPermanentShareFailure(rapid.msg)) {
            recordDeadOrDuplicateLink(rapid.msg, false);
          }
          this.addLog('WARN', '阿里→115秒传失败', `[${params.subTitle}] ${rapid.msg}`);
          this.persist();
          return { ok: false, msg: rapid.msg };
        }
        transferredFiles = rapid.renamedFiles || [];
        archivedWorks = rapid.archivedWorks || [];
        strmGenerated = rapid.strmGenerated || 0;
        upgradedCleaned = rapid.upgradedCleaned || 0;
        routedOtherCount = rapid.routedOtherCount || 0;
        excludedCount = rapid.excludedCount || 0;
        this.addLog('INFO', '阿里→115秒传', `[${params.subTitle}] ${rapid.msg}`);
        if (rapid.discoveredSeries && rapid.discoveredSeries.length > 0) {
          await this.handleDiscoveredCompanionSeries(rapid.discoveredSeries);
        }
        // If every target episode in this share was already archived locally at >= quality,
        // do NOT record a duplicate transfer or inflate have_eps — just reconcile from disk!
        if (rapid.rapidCount === 0 && (rapid.skippedExistingCount || 0) > 0) {
          recordDeadOrDuplicateLink(rapid.msg, true);
          if (sub) this.reconcileSubscriptionCountsFromLocalDisk(sub);
          this.persist();
          return { ok: true, skippedDuplicate: true, msg: rapid.msg };
        }
      }
    }

    // Record transfer(s), archive ledger, library update, and ingest record per ACTUAL archived work.
    // When files were cross-routed to other subscriptions (e.g. a movie bundle confirmed from a TV sub),
    // credit ONLY the subscriptions whose files actually landed — never inflate the target sub or write phantom paths!
    let rec: FoundRecord;
    let notifyTitle = params.subTitle;
    let notifyYear = year;
    let notifyTmdbId = tmdbId;
    let notifyMediaType: MediaType = mediaType;
    let notifySub: Subscription | undefined = sub;
    let notifyCategory: MediaCategory = transferCls.category;
    let notifySubCategory = transferCls.subCategory;
    let notifyEvalNote = transferredFiles[0]?.newName || params.note;
    let epSummary: ReturnType<typeof summarizeArchivedEpisodes>;

    if (archivedWorks.length > 0) {
      const recorded: Array<{ work: ArchivedWorkReceipt; workSub?: Subscription; rec: FoundRecord; epSummary: ReturnType<typeof summarizeArchivedEpisodes> }> = [];
      for (const work of archivedWorks) {
        const workSub =
          (work.subId ? this.subs.find((s) => s.id === work.subId) : undefined) ||
          (work.tmdbId
            ? this.subs.find((s) => s.tmdb_id === work.tmdbId && s.media_type === work.mediaType)
            : undefined);
        const workTitle = workSub?.official || workSub?.title || work.title;
        const workTmdbId = workSub?.tmdb_id || work.tmdbId;
        const workYear = workSub?.year || work.year;
        const workEpSummary = summarizeArchivedEpisodes({
          mediaType: work.mediaType,
          renamedFiles: work.renamedFiles,
          fallbackNote: work.renamedFiles[0]?.newName || params.note,
        });
        const workRec = this.recordTransfer({
          ...params,
          subId: workSub?.id ?? work.subId,
          subTitle: workTitle,
          note: work.renamedFiles[0]?.newName || params.note,
          archivedEpisodeCount: workEpSummary.count,
          archivedEpisodeLabel: workEpSummary.shortLabel,
          tmdbIdOverride: workTmdbId,
          mediaTypeOverride: work.mediaType,
          yearOverride: workYear,
          categoryOverride: work.category,
          subCategoryOverride: work.subCategory,
          actualArchivePath: work.archivePath,
          actualShowFolderPath: work.showFolderPath,
          actualRenamedName: work.renamedFiles[0]?.newName,
          actualOriginalName: work.renamedFiles[0]?.oldName || params.note,
          specialRoutedOverride: work.specialRouted,
          actualSizeBytes: work.sizeBytes,
        });
        recorded.push({ work, workSub, rec: workRec, epSummary: workEpSummary });
      }
      const primary = recorded[0];
      rec = primary.rec;
      notifyTitle =
        recorded.length > 1
          ? `${primary.work.title} 等 ${recorded.length} 部作品`
          : primary.workSub?.official || primary.workSub?.title || primary.work.title;
      notifyYear = recorded.length > 1 ? '' : primary.workSub?.year || primary.work.year;
      notifyTmdbId = primary.workSub?.tmdb_id || primary.work.tmdbId;
      notifyMediaType = primary.work.mediaType;
      notifySub = primary.workSub;
      notifyCategory = primary.work.category;
      notifySubCategory = primary.work.subCategory;
      notifyEvalNote = primary.work.renamedFiles[0]?.newName || params.note;
      epSummary =
        recorded.length > 1
          ? {
              count: recorded.reduce((acc, r) => acc + r.epSummary.count, 0),
              shortLabel: `共 ${recorded.length} 部`,
              summary: recorded.map((r) => `${r.work.title}（${r.epSummary.shortLabel}）`).slice(0, 4).join('、'),
              items: recorded.flatMap((r) => r.epSummary.items).slice(0, 10),
            }
          : primary.epSummary;
    } else {
      const previewEval = evaluateMatchAndNaming({
        subTitle: params.subTitle,
        subYear: year,
        tmdbId,
        mediaType,
        genres,
        region,
        categoryOverride: sub?.category_override,
        alias: sub?.alias,
        overview: sub?.overview || rank?.overview,
        libraryRootPath: this.cfg.library_root_path,
        categoryDirs: this.cfg.category_dirs,
        note: transferredFiles[0]?.newName || params.note,
        seasonMap: sub?.season_map,
        customReplaceRules: customRules,
      });
      epSummary = summarizeArchivedEpisodes({
        mediaType,
        renamedFiles: transferredFiles,
        fallbackNote: params.note,
        fallbackSeason: previewEval.season,
        fallbackEpisode: previewEval.episode,
      });
      rec = this.recordTransfer({
        ...params,
        archivedEpisodeCount: epSummary.count,
        archivedEpisodeLabel: epSummary.shortLabel,
      });
    }

    const previewEval = evaluateMatchAndNaming({
      subTitle: notifyTitle,
      subYear: notifyYear,
      tmdbId: notifyTmdbId,
      mediaType: notifyMediaType,
      genres: notifySub?.genres || genres,
      region: notifySub?.region || region,
      categoryOverride: notifyCategory,
      alias: notifySub?.alias,
      overview: notifySub?.overview || rank?.overview,
      libraryRootPath: this.cfg.library_root_path,
      categoryDirs: this.cfg.category_dirs,
      note: notifyEvalNote,
      seasonMap: notifySub?.season_map,
      customReplaceRules: customRules,
    });

    // Trigger real Emby library refresh if Emby is configured, then schedule a short debounced sync
    // so CloudSub's library index picks up Emby's real item ID without waiting 30 minutes.
    let embyStatusText = this.cfg.emby_auto_refresh ? '等待 Emby 配置' : '未开启自动刷新';
    if (this.cfg.emby_auto_refresh && this.cfg.emby_url && this.secrets.emby_api_key) {
      const ref = await triggerEmbyRefreshReal({
        embyUrl: this.cfg.emby_url,
        apiKey: this.secrets.emby_api_key,
      });
      if (!ref.skipped) {
        this.addLog(ref.ok ? 'INFO' : 'WARN', 'Emby自动刷新', `[${notifyTitle}] ${ref.msg}`);
        embyStatusText = ref.ok ? 'Emby 已触发自动刷新' : `刷新异常（${ref.msg}）`;
      } else {
        embyStatusText = 'Emby 刚刚已刷新（防抖跳过）';
      }
      if (ref.ok || ref.skipped) {
        this.schedulePostTransferEmbySync(notifyTitle);
      }
    }

    // Send rich WeChat-compatible WeCom notification if configured
    if (this.cfg.wecom_corpid && this.secrets.wecom_secret) {
      const qualityText = previewEval.tag_string
        ? previewEval.tag_string.split('.').slice(0, 4).join(' · ')
        : '标准高清';
      const sourceParts = [params.cloud === '115' ? '115 原链' : '阿里→115 秒传'];
      if (strmGenerated > 0) sourceParts.push(`STRM +${strmGenerated}`);
      if (upgradedCleaned > 0) sourceParts.push(`洗版清理 ${upgradedCleaned} 个旧版`);
      if (routedOtherCount > 0) sourceParts.push(`分流其他订阅 ${routedOtherCount} 个`);
      if (excludedCount > 0) sourceParts.push(`过滤异类 ${excludedCount} 个`);

      const latestLib = this.library.find((l) => l.tmdb_id === notifyTmdbId && l.media_type === notifyMediaType);
      const haveEps = notifySub?.have_eps ?? latestLib?.have_eps ?? epSummary.count;
      const totalEps = notifySub?.total_eps ?? latestLib?.total_eps ?? 0;
      const jumpUrl =
        this.cfg.emby_url ||
        this.cfg.public_url ||
        (notifyTmdbId ? `https://www.themoviedb.org/${notifyMediaType}/${notifyTmdbId}` : '');

      await this.sendWecomNotice({
        kind: 'archive',
        badge: upgradedCleaned > 0 || archivedWorks.some((w) => w.routedDoneUpgrade) ? '洗版升级' : '已入库',
        title: `${notifyTitle}${notifyYear ? ` (${notifyYear})` : ''}`,
        subtitle: `本次归档：${epSummary.summary}`,
        posterUrl: notifySub?.poster || rank?.poster || latestLib?.poster || '',
        jumpUrl,
        btnText: this.cfg.emby_url ? '打开Emby' : '查看详情',
        fields: [
          { label: '画质规格', value: qualityText, icon: '🎞️', highlight: true },
          { label: '归档分类', value: `${notifyCategory} / ${notifySubCategory}`, icon: '📁' },
          { label: '来源通道', value: sourceParts.join(' · '), icon: '☁️' },
          { label: '媒体库', value: embyStatusText, icon: '🔄' },
          { label: '归档路径', value: rec.archive_path || '', icon: '📂' },
        ],
        progress:
          notifyMediaType === 'tv' && archivedWorks.length <= 1
            ? { have: haveEps, total: totalEps, label: '追更进度' }
            : undefined,
        detailItems: epSummary.items,
        overview: notifySub?.overview || rank?.overview || '',
        footer: `${new Date().toLocaleString('zh-CN', { hour12: false })} · 云影订阅 CloudSub`,
      });
    }

    this.persist();
    return { ok: true, record: rec, msg: rec.msg };
  }

  async syncStrmLibraryReal(opts?: { mode?: 'auto' | 'db' | 'cloud' }): Promise<{
    ok: boolean;
    mode?: 'db_reconcile' | 'cloud_full';
    scannedDirs: number;
    scannedVideos: number;
    createdOrUpdated: number;
    skipped: number;
    prunedOrphans: number;
    syncedSubtitles: number;
    deletedCloudFiles: number;
    circuitBroken?: boolean;
    strmCount: number;
    msg: string;
  }> {
    const mode = opts?.mode || 'cloud';
    const skipTopDirs = [this.cfg.instant_temp_subdir || '_temp'];

    if (mode === 'auto' || mode === 'db') {
      const indexedFolders = this.db.countCloud115IndexedFoldersWithPath();
      if (indexedFolders > 0) {
        const indexedFiles = this.db.listCloud115FilesWithRelPath();
        const res = reconcileStrmFromCloud115DbReal({
          indexedFiles,
          strmRoot: this.cfg.strm_dir,
          baseUrl: this.cfg.strm_base_url,
          secret: this.secrets.strm_secret,
          skipTopDirs,
        });
        this.addLog('INFO', 'STRM核对', res.msg);
        if (
          res.ok &&
          res.createdOrUpdated > 0 &&
          this.cfg.emby_auto_refresh &&
          this.cfg.emby_url &&
          this.secrets.emby_api_key
        ) {
          await triggerEmbyRefreshReal({
            embyUrl: this.cfg.emby_url,
            apiKey: this.secrets.emby_api_key,
          });
        }
        this.persist();
        return {
          ...res,
          strmCount: countStrmFiles(this.cfg.strm_dir, skipTopDirs),
        };
      }

      if (mode === 'db') {
        const msg = '本地 SQLite 尚未建立 115 目录路径索引，请先执行一次「云端全量同步」建库';
        this.addLog('INFO', 'STRM核对', msg);
        return {
          ok: false,
          mode: 'db_reconcile',
          scannedDirs: 0,
          scannedVideos: 0,
          createdOrUpdated: 0,
          skipped: 0,
          prunedOrphans: 0,
          syncedSubtitles: 0,
          deletedCloudFiles: 0,
          strmCount: countStrmFiles(this.cfg.strm_dir, skipTopDirs),
          msg,
        };
      }

      this.addLog(
        'INFO',
        'STRM核对',
        '本地 SQLite 尚无 115 目录路径索引，首次自动执行一次云端全量同步并建立索引（后续定时核对将直读数据库，0 次 115 请求）'
      );
    }

    const res = await sync115LibraryToStrmReal({
      cookie: this.secrets.cookie115,
      libraryRootCid: this.cfg.library_root_cid || '0',
      strmRoot: this.cfg.strm_dir,
      baseUrl: this.cfg.strm_base_url,
      secret: this.secrets.strm_secret,
      pruneOrphans: this.cfg.strm_prune_orphans !== false,
      syncSubtitles: this.cfg.strm_sync_subtitles !== false,
      deleteCloudOnMissing: Boolean(this.cfg.strm_delete_cloud_on_missing),
      skipTopDirs,
    });
    this.addLog(res.ok && !res.circuitBroken ? 'INFO' : 'WARN', 'STRM同步', res.msg);
    if (
      res.ok &&
      (res.createdOrUpdated > 0 || res.prunedOrphans > 0 || res.deletedCloudFiles > 0) &&
      this.cfg.emby_auto_refresh &&
      this.cfg.emby_url &&
      this.secrets.emby_api_key
    ) {
      await triggerEmbyRefreshReal({
        embyUrl: this.cfg.emby_url,
        apiKey: this.secrets.emby_api_key,
      });
    }
    this.persist();
    return {
      ...res,
      mode: 'cloud_full',
      strmCount: countStrmFiles(this.cfg.strm_dir, skipTopDirs),
    };
  }

  /**
   * Emby Instant Ingest ("搜索即时入库 + 边看边归档 + 自动加入已完成订阅洗版 + 定时清理临时目录"):
   * Starts immediately (non-blocking), writes temporary STRM into <strm_dir>/_temp right after 115 receive
   * so Emby can play in seconds, then completes formal rename/move/STRM archiving seamlessly in background.
   */
  triggerInstantIngestReal(params: {
    query: string;
    source: 'emby_search' | 'api' | 'ui';
    autoSubscribe?: boolean;
  }): { ok: boolean; deduplicated?: boolean; task?: InstantIngestTask; msg: string } {
    const cleanQuery = String(params.query || '')
      .replace(/[\r\n\t]+/g, ' ')
      .trim()
      .slice(0, 80);
    if (cleanQuery.length < 2) {
      return { ok: false, msg: '搜索片名至少需要 2 个字符' };
    }
    if (!this.secrets.cookie115.trim()) {
      return { ok: false, msg: '未登录 115 网盘，无法执行即时点播入库' };
    }
    if (!this.cfg.pansou_url.trim()) {
      return { ok: false, msg: '未配置 PanSou 搜索地址，无法自动检索网盘资源' };
    }

    const now = nowSec();
    const normQ = cleanQuery.toLowerCase().replace(/\s+/g, ' ');
    const inFlight = this.instantTasks.find(
      (t) =>
        t.query.toLowerCase().replace(/\s+/g, ' ') === normQ &&
        (t.status === 'searching' || t.status === 'temp_ready') &&
        now - t.created_at < 300
    );
    if (inFlight) {
      return {
        ok: true,
        deduplicated: true,
        task: inFlight,
        msg: `「${cleanQuery}」正在处理中（${inFlight.stage_msg}）`,
      };
    }

    const ttlHours = Math.max(1, Math.min(720, Number(this.cfg.instant_temp_ttl_hours || 24)));
    const task: InstantIngestTask = {
      id: ++this.nextInstantId,
      query: cleanQuery,
      source: params.source,
      title: cleanQuery,
      year: '',
      poster: '',
      status: 'searching',
      stage_msg: '正在检索 TMDB 与 PanSou 网盘资源…',
      file_count: 0,
      expires_at: now + ttlHours * 3600,
      created_at: now,
      updated_at: now,
    };

    this.instantTasks.unshift(task);
    if (this.instantTasks.length > 120) this.instantTasks.length = 120;
    const srcLabel =
      params.source === 'emby_search' ? 'Emby搜索' : params.source === 'api' ? '外部API' : '面板触发';
    this.addLog('INFO', '即时点播', `[${srcLabel}] 收到即时入库请求：「${cleanQuery}」`);
    this.persist();

    void this.executeInstantIngestTask(task.id, params.autoSubscribe);

    return {
      ok: true,
      task,
      msg: `已启动「${cleanQuery}」即时入库（约 10–25 秒出现在 Emby 临时点播库，并自动边看边归档）`,
    };
  }

  /**
   * Resolves a user clicking Play on a TMDB virtual item injected into Emby (port 8095).
   * - If the target movie/episode already has a local `.strm` (formal or temp), returns its 115 pickCode in 0ms.
   * - Otherwise searches PanSou & live-verifies candidates:
   *   - Resource found -> starts high-priority transfer & returns `stream` as soon as target pickCode is ready (<=22s),
   *     or `processing` if still transferring in background.
   *   - No resource found -> automatically adds the TMDB item to CloudSub subscriptions ("另类订阅") and returns `subscribed`.
   */
  private normalizePanSouCacheKey(kw: string): string {
    return String(kw || '')
      .trim()
      .toLowerCase()
      .replace(/\s+/g, ' ');
  }

  setPanSouSearchCache(kw: string, items: PanSouItem[], checkedLinks = false): void {
    const key = this.normalizePanSouCacheKey(kw);
    if (!key) return;
    const cloned = items.slice(0, 60).map((it) => ({ ...it }));
    this.pansouSearchCache.set(key, {
      items: cloned,
      checkedLinks,
      cachedAt: Date.now(),
    });
    if (this.pansouSearchCache.size > 80) {
      const oldestKey = this.pansouSearchCache.keys().next().value;
      if (oldestKey) this.pansouSearchCache.delete(oldestKey);
    }
  }

  getPanSouSearchCache(
    kw: string,
    maxAgeMs = 10 * 60 * 1000
  ): { items: PanSouItem[]; checkedLinks: boolean; cachedAt: number } | null {
    const key = this.normalizePanSouCacheKey(kw);
    if (!key) return null;
    const hit = this.pansouSearchCache.get(key);
    if (!hit) return null;
    if (Date.now() - hit.cachedAt > maxAgeMs) {
      this.pansouSearchCache.delete(key);
      return null;
    }
    return {
      items: hit.items.map((it) => ({ ...it })),
      checkedLinks: hit.checkedLinks,
      cachedAt: hit.cachedAt,
    };
  }

  resolveVirtualEmbyPlayReal(params: {
    mediaType: MediaType;
    tmdbId: number;
    season?: number;
    episode?: number;
    prefetchedCandidates?: PanSouItem[];
  }): Promise<VirtualPlayOutcome> {
    const key = `${params.mediaType}:${params.tmdbId}:${params.season ?? 0}:${params.episode ?? 0}`;
    const existing = this.virtualPlayInFlight.get(key);
    if (existing) return existing;

    const promise = this.runVirtualEmbyPlayInternal(params).finally(() => {
      // Keep result briefly (10s) for back-to-back PlaybackInfo + /stream or retry probes, then clear
      setTimeout(() => {
        if (this.virtualPlayInFlight.get(key) === promise) {
          this.virtualPlayInFlight.delete(key);
        }
      }, 10_000);
    });

    this.virtualPlayInFlight.set(key, promise);
    return promise;
  }

  private async runVirtualEmbyPlayInternal(params: {
    mediaType: MediaType;
    tmdbId: number;
    season?: number;
    episode?: number;
    prefetchedCandidates?: PanSouItem[];
  }): Promise<VirtualPlayOutcome> {
    // 1. Instant 0ms hit if this movie or episode already exists on disk (formal archive or _temp)
    if (this.cfg.strm_dir?.trim()) {
      const localHit = findLocalPickCodeForShowEpisode({
        strmRoot: this.cfg.strm_dir,
        tmdbId: params.tmdbId,
        mediaType: params.mediaType,
        season: params.season,
        episode: params.episode,
      });
      if (localHit?.pickCode) {
        return {
          outcome: 'stream',
          pickCode: localHit.pickCode,
          fileName: localHit.fileName,
          message: `命中本地已入库文件：${localHit.fileName}`,
        };
      }
    }

    if (!this.secrets.cookie115.trim()) {
      return {
        outcome: 'error',
        message: '未登录 115 网盘，无法执行虚拟点播',
      };
    }

    // 2. Fetch canonical detail from Virtual cache (supports Douban/Bangumi without TMDB Key) or TMDB API
    let title = `TMDB #${params.tmdbId}`;
    let year = '';
    let poster = '';
    const cachedRich = await fetchTmdbRichDetailCached({
      base: this.cfg.tmdb_base,
      apiKey: this.secrets.tmdb_api_key,
      mediaType: params.mediaType,
      tmdbId: params.tmdbId,
    });
    if (cachedRich?.item) {
      title = cachedRich.item.title || title;
      year = cachedRich.item.year || '';
      poster = wrapPosterForWebProxy(cachedRich.item.poster || '');
    } else if (this.secrets.tmdb_api_key.trim() && !isSyntheticExternalId(params.tmdbId)) {
      const d = await fetchTmdbDetail({
        base: this.cfg.tmdb_base,
        apiKey: this.secrets.tmdb_api_key,
        mediaType: params.mediaType,
        tmdbId: params.tmdbId,
      });
      if (d.ok && d.item) {
        title = d.item.title || title;
        year = d.item.year || '';
        poster = d.item.poster || '';
      }
    }

    const now = nowSec();
    const ttlHours = Math.max(1, Math.min(720, Number(this.cfg.instant_temp_ttl_hours || 24)));
    const epTag =
      params.mediaType === 'tv' && params.season !== undefined && params.episode !== undefined
        ? ` S${String(params.season).padStart(2, '0')}E${String(params.episode).padStart(2, '0')}`
        : '';
    const alreadySubscribed = this.subs.some(
      (s) => s.tmdb_id === params.tmdbId && s.media_type === params.mediaType
    );
    const trialOnly = !alreadySubscribed;

    const task: InstantIngestTask = {
      id: ++this.nextInstantId,
      query: `${title}${epTag}`.trim(),
      source: 'emby_virtual',
      tmdb_id: params.tmdbId,
      media_type: params.mediaType,
      title,
      year,
      poster,
      status: 'searching',
      stage_msg: trialOnly
        ? `Emby 虚拟点播触发试看《${title}${epTag}》，正在检索网盘资源…`
        : `Emby 虚拟点播触发《${title}${epTag}》（已订阅），正在检索网盘资源…`,
      file_count: 0,
      trial_only: trialOnly,
      watched_sec: 0,
      expires_at: now + ttlHours * 3600,
      created_at: now,
      updated_at: now,
    };
    this.instantTasks.unshift(task);
    if (this.instantTasks.length > 120) this.instantTasks.length = 120;
    this.addLog(
      'INFO',
      'Emby虚拟点播',
      `用户点击播放虚拟条目《${title}${epTag}》(TMDB:${params.tmdbId}，${trialOnly ? '临时试看模式' : '已订阅直入库'})，开始检索网盘资源`
    );
    this.persist();

    // 3. Race early outcome (stream ready or no-source/auto-subscribed) against 22s player wait budget
    return await new Promise<VirtualPlayOutcome>((resolve) => {
      let settled = false;
      const finish = (outcome: VirtualPlayOutcome) => {
        if (settled) return;
        settled = true;
        clearTimeout(waitTimer);
        resolve(outcome);
      };

      const waitTimer = setTimeout(() => {
        finish({
          outcome: 'processing',
          taskId: task.id,
          message: `《${title}》已匹配资源并正在后台高速转存，请 15 秒后再次点击播放`,
        });
      }, 22_000);

      void this.executeInstantIngestTask(task.id, alreadySubscribed ? false : undefined, {
        tmdbId: params.tmdbId,
        mediaType: params.mediaType,
        targetSeason: params.season,
        targetEpisode: params.episode,
        trialOnly,
        isVirtualPlay: true,
        autoSubscribeOnNoResource: Boolean(this.cfg.instant_no_source_auto_sub),
        prefetchedCandidates: params.prefetchedCandidates,
        onEarlyOutcome: (out) => finish({ ...out, taskId: task.id }),
      }).then(() => {
        if (!settled) {
          const finalTask = this.instantTasks.find((t) => t.id === task.id);
          if (finalTask?.status === 'subscribed') {
            finish({
              outcome: 'subscribed',
              subId: finalTask.sub_id,
              taskId: task.id,
              message: finalTask.stage_msg,
            });
          } else if (finalTask?.status === 'failed' && !this.cfg.instant_no_source_auto_sub) {
            finish({
              outcome: 'no_source',
              taskId: task.id,
              message: finalTask.stage_msg || '暂未找到可用网盘资源，可点击收藏加入订阅',
            });
          } else {
            finish({
              outcome: 'error',
              taskId: task.id,
              message: finalTask?.stage_msg || '虚拟点播处理未完成',
            });
          }
        }
      });
    });
  }

  /**
   * Handles Emby playback progress / stop callbacks for virtual items (`cs_tmdb_*`).
   * Once watched time >= `instant_watch_promote_min` minutes OR progress >= `instant_watch_promote_pct`%,
   * automatically adds the CloudSub subscription and promotes the trial task into the formal library.
   */
  async handleVirtualEmbyProgressReal(params: {
    parsed: ParsedVirtualItemId;
    positionSec: number;
    runtimeSec?: number;
    event: 'start' | 'progress' | 'stop';
  }): Promise<{ promoted: boolean; watchedSec: number; msg: string }> {
    const posSec = Math.max(0, Math.floor(Number(params.positionSec || 0)));
    const runtimeSec = Math.max(0, Math.floor(Number(params.runtimeSec || 0)));
    const { tmdbId, mediaType } = params.parsed;

    // Ignore very short ticks (such as our 8-second status notice videos)
    if (posSec < 15) {
      return { promoted: false, watchedSec: posSec, msg: '播放时长过短，暂不计入试看进度' };
    }

    const trialTask = this.instantTasks.find(
      (t) =>
        t.tmdb_id === tmdbId &&
        t.media_type === mediaType &&
        t.trial_only &&
        !t.promoted_at &&
        (t.status === 'temp_ready' || t.status === 'searching')
    );

    if (trialTask && posSec > (trialTask.watched_sec || 0)) {
      trialTask.watched_sec = posSec;
      trialTask.updated_at = nowSec();
      this.persist();
    }

    const alreadySubscribed = this.subs.some((s) => s.tmdb_id === tmdbId && s.media_type === mediaType);
    if (alreadySubscribed && !trialTask) {
      return { promoted: false, watchedSec: posSec, msg: '该片已订阅且无待转正试看任务' };
    }

    const minMin = Math.max(0, Number(this.cfg.instant_watch_promote_min ?? 5));
    const minPct = Math.max(0, Number(this.cfg.instant_watch_promote_pct ?? 15));
    if (minMin === 0 && minPct === 0) {
      return { promoted: false, watchedSec: posSec, msg: '已关闭观看进度自动转正订阅' };
    }

    const hitTime = minMin > 0 && posSec >= minMin * 60;
    const hitPct = minPct > 0 && runtimeSec > 60 && (posSec / runtimeSec) * 100 >= minPct;
    if (!hitTime && !hitPct) {
      return { promoted: false, watchedSec: posSec, msg: `试看进度 ${posSec}s，未达转正阈值` };
    }

    const res = await this.promoteVirtualTaskToFormalReal({
      taskId: trialTask?.id,
      tmdbId,
      mediaType,
      reason: 'watch_progress',
      watchedSec: posSec,
    });
    return { promoted: res.ok, watchedSec: posSec, msg: res.msg };
  }

  /**
   * Handles native Emby ❤️ Favorite button on virtual TMDB items (`POST|DELETE /Users/:uid/FavoriteItems/cs_tmdb_*`).
   * - Favorite (true): immediately subscribes in CloudSub (tagged `emby_favorite`) and promotes any trial task.
   * - Unfavorite (false): protects CloudSub panel direct subscriptions (`manual` / `instant`) from accidental deletion
   *   when `instant_unfav_protect_manual` is enabled; cleanly deletes Emby-originated subscriptions (`emby_favorite`,
   *   `emby_watch`, `emby_no_source`).
   */
  async handleVirtualEmbyFavoriteReal(params: {
    parsed: ParsedVirtualItemId;
    isFavorite: boolean;
  }): Promise<{ ok: boolean; isFavorite: boolean; protected?: boolean; subId?: number; msg: string }> {
    const { tmdbId, mediaType } = params.parsed;

    if (!params.isFavorite) {
      const idx = this.subs.findIndex((s) => s.tmdb_id === tmdbId && s.media_type === mediaType);
      if (idx >= 0) {
        const target = this.subs[idx];
        const isDirectManualSub =
          !target.sub_source || target.sub_source === 'manual' || target.sub_source === 'instant';
        if (this.cfg.instant_unfav_protect_manual !== false && isDirectManualSub) {
          this.addLog(
            'INFO',
            'Emby收藏防误删',
            `已拦截 Emby 取消收藏《${target.title}》(TMDB:${tmdbId})：该条目为 CloudSub 面板直接订阅，已受防误删保护，如需删除请前往 CloudSub 订阅页`
          );
          return {
            ok: true,
            isFavorite: true,
            protected: true,
            subId: target.id,
            msg: `《${target.title}》为 CloudSub 面板直接订阅，已防误删保护`,
          };
        }
        const removed = this.subs.splice(idx, 1)[0];
        this.addLog(
          'INFO',
          'Emby收藏取消订阅',
          `用户在 Emby 取消收藏《${removed.title}》(TMDB:${tmdbId}，来源：${removed.sub_source || 'emby'})，已移除 CloudSub 订阅`
        );
        this.persist();
        return { ok: true, isFavorite: false, msg: `已取消订阅《${removed.title}》` };
      }
      return { ok: true, isFavorite: false, msg: '未找到对应订阅' };
    }

    const trialTask = this.instantTasks.find(
      (t) => t.tmdb_id === tmdbId && t.media_type === mediaType && t.trial_only && !t.promoted_at
    );
    const promoted = await this.promoteVirtualTaskToFormalReal({
      taskId: trialTask?.id,
      tmdbId,
      mediaType,
      reason: 'favorite',
    });
    return {
      ok: promoted.ok,
      isFavorite: true,
      subId: promoted.subId,
      msg: promoted.msg,
    };
  }

  /**
   * Promotes a virtual try-watch item (or any TMDB virtual item) into a formal CloudSub subscription,
   * and if a trial transfer exists, kicks off background formal archiving + cleans up the temp 115 folder.
   */
  async promoteVirtualTaskToFormalReal(params: {
    taskId?: number;
    tmdbId?: number;
    mediaType?: MediaType;
    reason: 'watch_progress' | 'favorite' | 'manual';
    watchedSec?: number;
  }): Promise<{ ok: boolean; subId?: number; created?: boolean; msg: string }> {
    const task =
      params.taskId !== undefined
        ? this.instantTasks.find((t) => t.id === params.taskId)
        : params.tmdbId && params.mediaType
          ? this.instantTasks.find(
              (t) => t.tmdb_id === params.tmdbId && t.media_type === params.mediaType && t.trial_only && !t.promoted_at
            )
          : undefined;

    const tmdbId = params.tmdbId || task?.tmdb_id || 0;
    const mediaType: MediaType = params.mediaType || task?.media_type || 'movie';
    if (!tmdbId) {
      return { ok: false, msg: '缺少 TMDB ID，无法转正订阅' };
    }

    const lockKey = `${mediaType}:${tmdbId}`;
    if (this.promotingVirtualKeys.has(lockKey)) {
      const existing = this.subs.find((s) => s.tmdb_id === tmdbId && s.media_type === mediaType);
      return { ok: true, subId: existing?.id, msg: '该片正在转正处理中' };
    }
    this.promotingVirtualKeys.add(lockKey);

    try {
      let existingSub = this.subs.find((s) => s.tmdb_id === tmdbId && s.media_type === mediaType);
      let subCreated = false;

      if (!existingSub) {
        let title = task?.title || `TMDB #${tmdbId}`;
        let year = task?.year || '';
        let poster = task?.poster || '';
        let overview = '';
        let originalTitle = '';
        let genres: string[] = [];
        let region: MediaRegion = '其他';
        let totalEps = mediaType === 'movie' ? 1 : 0;
        let seasonMap: Subscription['season_map'] = undefined;
        let tmdbStatus = '';

        const cachedRich = await fetchTmdbRichDetailCached({
          base: this.cfg.tmdb_base,
          apiKey: this.secrets.tmdb_api_key,
          mediaType,
          tmdbId,
        });
        if (cachedRich?.item) {
          title = cachedRich.item.title || title;
          year = cachedRich.item.year || year;
          poster = wrapPosterForWebProxy(cachedRich.item.poster || poster);
          overview = cachedRich.item.overview || overview;
          originalTitle = cachedRich.item.original_title || originalTitle;
          genres = cachedRich.item.genres || genres;
          region = cachedRich.item.region || inferSmartRegion({ title, alias: originalTitle, overview });
          totalEps = cachedRich.item.episodes || totalEps;
          seasonMap = cachedRich.item.season_map;
          tmdbStatus = cachedRich.item.tmdb_status || '';
        }

        let effectiveTmdbId = tmdbId;
        if (this.secrets.tmdb_api_key.trim() && isSyntheticExternalId(tmdbId) && title && !title.startsWith('TMDB #')) {
          const bridged = await resolveExternalToTmdb({
            title,
            originalTitle,
            year,
            mediaType,
            tmdbBase: this.cfg.tmdb_base,
            tmdbApiKey: this.secrets.tmdb_api_key,
          });
          if (bridged.resolved && bridged.tmdbId) {
            const alreadyByReal = this.subs.find(
              (s) => s.tmdb_id === bridged.tmdbId && s.media_type === mediaType
            );
            if (alreadyByReal) {
              existingSub = alreadyByReal;
            } else {
              effectiveTmdbId = bridged.tmdbId;
            }
          }
        }

        if (!existingSub && this.secrets.tmdb_api_key.trim() && !isSyntheticExternalId(effectiveTmdbId)) {
          const d = await fetchTmdbDetail({
            base: this.cfg.tmdb_base,
            apiKey: this.secrets.tmdb_api_key,
            mediaType,
            tmdbId: effectiveTmdbId,
          });
          if (d.ok && d.item) {
            title = d.item.title || title;
            year = d.item.year || year;
            poster = d.item.poster || poster;
            overview = d.item.overview || overview;
            originalTitle = d.item.original_title || originalTitle;
            genres = d.item.genres || genres;
            region = d.item.region || inferSmartRegion({ title, alias: originalTitle, overview });
            totalEps = d.item.episodes || totalEps;
            seasonMap = d.item.season_map;
            tmdbStatus = d.item.tmdb_status || '';
          }
        }

        if (!existingSub) {
          const promotedSource: SubSource =
            params.reason === 'favorite'
              ? 'emby_favorite'
              : params.reason === 'watch_progress'
                ? 'emby_watch'
                : 'instant';
          existingSub = this.addSubscription({
            tmdb_id: effectiveTmdbId,
            media_type: mediaType,
            title,
            year,
            poster,
            overview,
            alias: originalTitle,
            genres,
            region,
            sub_source: promotedSource,
          });
          if (totalEps > 0) {
            existingSub.total_eps = Math.max(existingSub.total_eps, totalEps);
            existingSub.missing_eps = Math.max(0, existingSub.total_eps - existingSub.have_eps);
          }
          if (seasonMap && seasonMap.length > 0) existingSub.season_map = seasonMap;
          if (tmdbStatus) existingSub.tmdb_status = tmdbStatus;
          existingSub.status = 'active';
          existingSub.state = 'tracking';
          existingSub.state_detail =
            params.reason === 'watch_progress'
              ? `Emby 试看满 ${Math.max(1, Math.round((params.watchedSec || 0) / 60))} 分钟 · 自动转正追更`
              : params.reason === 'favorite'
                ? 'Emby 收藏加入追更'
                : '点播记录手动转正追更';
          subCreated = true;
        }
      }

      const reasonLabel =
        params.reason === 'watch_progress'
          ? `试看满 ${Math.max(1, Math.round((params.watchedSec || 0) / 60))} 分钟自动转正`
          : params.reason === 'favorite'
            ? 'Emby ❤️ 收藏订阅'
            : '手动转正订阅';

      const now = nowSec();
      if (task) {
        const oldTempCloudCid = task.temp_cloud_cid;
        const oldTempCloudFids = task.temp_cloud_fids;
        task.trial_only = false;
        task.promoted_at = now;
        task.sub_id = existingSub.id;
        task.sub_created = subCreated;
        task.updated_at = now;

        if (task.share_url && this.secrets.cookie115.trim()) {
          task.stage_msg = `${reasonLabel}（订阅 #${existingSub.id}），正在后台正式归档全片至媒体库…`;
          this.persist();
          void this.executeInstantIngestTask(task.id, false, {
            tmdbId,
            mediaType,
            trialOnly: false,
            existingShare: {
              cloud: task.cloud || '115',
              url: task.share_url,
              pw: task.share_pw,
              note: task.share_note,
            },
          }).then(async () => {
            // Once formal archiving finishes, clean up old temp 115 folder so no duplicate remains in staging
            const cur = this.instantTasks.find((x) => x.id === task.id);
            if (cur?.status === 'archived' && this.secrets.cookie115.trim()) {
              const toDel = oldTempCloudCid ? [oldTempCloudCid] : oldTempCloudFids || [];
              if (toDel.length > 0) {
                await runWith115Priority('normal', () => delete115Real(this.secrets.cookie115, toDel));
                cur.temp_cloud_cid = undefined;
                cur.temp_cloud_fids = undefined;
                this.persist();
              }
            }
          });
        } else {
          task.status = 'subscribed';
          task.stage_msg = `${reasonLabel}，已加入订阅 #${existingSub.id}，后台将自动检索并入库`;
          this.persist();
        }
      } else {
        this.persist();
      }

      this.addLog('INFO', 'Emby虚拟订阅', `《${existingSub.title}》${reasonLabel} → 订阅 #${existingSub.id}`);

      if (subCreated && this.cfg.wecom_corpid && this.secrets.wecom_secret) {
        void this.sendWecomNotice({
          kind: 'companion',
          badge: reasonLabel,
          title: `${existingSub.title}${existingSub.year ? ` (${existingSub.year})` : ''}`,
          subtitle: '已自动加入 CloudSub 追更订阅并开始正式归档',
          posterUrl: existingSub.poster,
          jumpUrl: this.cfg.public_url || `https://www.themoviedb.org/${mediaType}/${tmdbId}`,
          btnText: '查看订阅',
          fields: [
            { label: '触发方式', value: reasonLabel, icon: '❤️', highlight: true },
            { label: '订阅编号', value: `#${existingSub.id}`, icon: '📌' },
          ],
          overview: (existingSub.overview || '').slice(0, 140),
          footer: `${new Date().toLocaleString('zh-CN', { hour12: false })} · CloudSub`,
        });
      }

      return {
        ok: true,
        subId: existingSub.id,
        created: subCreated,
        msg: `《${existingSub.title}》${reasonLabel}成功（订阅 #${existingSub.id}）`,
      };
    } finally {
      this.promotingVirtualKeys.delete(lockKey);
    }
  }

  private async executeInstantIngestTask(
    taskId: number,
    autoSubscribeOverride?: boolean,
    opts?: {
      tmdbId?: number;
      mediaType?: MediaType;
      targetSeason?: number;
      targetEpisode?: number;
      trialOnly?: boolean;
      isVirtualPlay?: boolean;
      autoSubscribeOnNoResource?: boolean;
      existingShare?: {
        cloud: CloudKind;
        url: string;
        pw?: string;
        note?: string;
      };
      prefetchedCandidates?: PanSouItem[];
      onEarlyOutcome?: (outcome: VirtualPlayOutcome) => void;
    }
  ): Promise<void> {
    const getTask = () => this.instantTasks.find((t) => t.id === taskId);
    const updateTask = (patch: Partial<InstantIngestTask>) => {
      const t = getTask();
      if (!t) return;
      Object.assign(t, patch, { updated_at: nowSec() });
      this.persist();
    };

    const task = getTask();
    if (!task) return;

    try {
      // 1. Resolve canonical TMDB metadata (exact by tmdbId when invoked via virtual item, else search)
      const yearHintMatch = task.query.match(/\b((?:19|20)\d{2})\b/);
      const hintYear = yearHintMatch ? yearHintMatch[1] : '';
      const searchTitle = task.query.replace(/\b(?:19|20)\d{2}\b/g, '').trim() || task.query;

      let tmdbId = opts?.tmdbId || 0;
      let mediaType: MediaType = opts?.mediaType || 'movie';
      let title = searchTitle;
      let year = hintYear;
      let poster = '';
      let overview = '';
      let originalTitle = '';
      let genres: string[] = [];
      let region: MediaRegion = '其他';
      let totalEps = mediaType === 'movie' ? 1 : 0;
      let seasonMap: Subscription['season_map'] = undefined;
      let tmdbStatus = '';

      if (this.secrets.tmdb_api_key.trim()) {
        if (tmdbId > 0) {
          const detailRes = await fetchTmdbDetail({
            tmdbId,
            mediaType,
            apiKey: this.secrets.tmdb_api_key,
            base: this.cfg.tmdb_base,
          });
          const detail = detailRes.ok ? detailRes.item : undefined;
          if (detail) {
            title = detail.title || title;
            year = detail.year || year;
            poster = detail.poster || poster;
            overview = detail.overview || overview;
            originalTitle = detail.original_title || originalTitle;
            genres = detail.genres?.length ? detail.genres : genres;
            region = detail.region || inferSmartRegion({ title, alias: originalTitle, overview });
            totalEps = detail.episodes || totalEps;
            seasonMap = detail.season_map;
            tmdbStatus = detail.tmdb_status || '';
          }
        } else {
          const resolvedTmdb = await smartResolveTmdbCandidate({
            query: searchTitle,
            hintYear,
            preferMediaType: mediaType === 'tv' || mediaType === 'movie' ? mediaType : 'any',
            apiKey: this.secrets.tmdb_api_key,
            base: this.cfg.tmdb_base,
            minSim: 0.72,
          });
          const best = resolvedTmdb.item;
          if (best) {
            tmdbId = best.tmdb_id;
            mediaType = best.media_type;
            title = best.title || searchTitle;
            year = best.year || hintYear;
            poster = best.poster || '';
            overview = best.overview || '';
            originalTitle = best.original_title || '';
            genres = best.genres || [];
            region = best.region || inferSmartRegion({ title, alias: originalTitle, overview });
            totalEps = best.episodes || 1;

            const detailRes = await fetchTmdbDetail({
              tmdbId,
              mediaType,
              apiKey: this.secrets.tmdb_api_key,
              base: this.cfg.tmdb_base,
            });
            const detail = detailRes.ok ? detailRes.item : undefined;
            if (detail) {
              title = detail.title || title;
              year = detail.year || year;
              poster = detail.poster || poster;
              overview = detail.overview || overview;
              originalTitle = detail.original_title || originalTitle;
              genres = detail.genres?.length ? detail.genres : genres;
              region = detail.region || region;
              totalEps = detail.episodes || totalEps;
              seasonMap = detail.season_map;
              tmdbStatus = detail.tmdb_status || '';
            }
          }
        }
      }

      const handleNoResource = async (reason: string) => {
        if (opts?.autoSubscribeOnNoResource && tmdbId > 0) {
          const existingSub = this.subs.find((s) => s.tmdb_id === tmdbId && s.media_type === mediaType);
          let linkedSub = existingSub;
          let created = false;
          if (!linkedSub) {
            linkedSub = this.addSubscription({
              tmdb_id: tmdbId,
              media_type: mediaType,
              title,
              year,
              poster,
              overview,
              alias: originalTitle,
              genres,
              region,
              sub_source: 'emby_no_source',
            });
            if (totalEps > 0) {
              linkedSub.total_eps = Math.max(linkedSub.total_eps, totalEps);
              linkedSub.missing_eps = Math.max(0, linkedSub.total_eps - linkedSub.have_eps);
            }
            if (seasonMap && seasonMap.length > 0) linkedSub.season_map = seasonMap;
            if (tmdbStatus) linkedSub.tmdb_status = tmdbStatus;
            linkedSub.status = 'active';
            linkedSub.state = 'tracking';
            linkedSub.state_detail = 'Emby 点播无源 · 已自动加入追更';
            created = true;
          }
          const subMsg = created
            ? `${reason}，已自动加入 CloudSub 追更订阅 (#${linkedSub.id})`
            : `${reason}，该片已在 CloudSub 追更订阅中 (#${linkedSub.id})`;
          updateTask({
            status: 'subscribed',
            sub_id: linkedSub.id,
            sub_created: created,
            stage_msg: subMsg,
          });
          this.addLog('INFO', 'Emby虚拟订阅', `《${title}${year ? ` (${year})` : ''}》${subMsg}`);
          if (created && this.cfg.wecom_corpid && this.secrets.wecom_secret) {
            void this.sendWecomNotice({
              kind: 'companion',
              badge: 'Emby 点播自动订阅',
              title: `${title}${year ? ` (${year})` : ''}`,
              subtitle: '当前暂无可用网盘资源，已为您自动加入追更队列',
              posterUrl: poster,
              jumpUrl: this.cfg.public_url || `https://www.themoviedb.org/${mediaType}/${tmdbId}`,
              btnText: '查看订阅',
              fields: [
                { label: '触发来源', value: 'Emby 虚拟条目点击播放', icon: '🎬', highlight: true },
                { label: '原因说明', value: reason, icon: '🔎' },
                { label: '追更状态', value: `已加入订阅 #${linkedSub.id}，后续有源将自动入库`, icon: '📌' },
              ],
              overview: overview.slice(0, 140),
              footer: `${new Date().toLocaleString('zh-CN', { hour12: false })} · CloudSub`,
            });
          }
          opts.onEarlyOutcome?.({
            outcome: 'subscribed',
            subId: linkedSub.id,
            message: subMsg,
          });
          return;
        }
        if (opts?.isVirtualPlay) {
          const hintMsg = `${reason}（未开启无源自动订阅，可在 Emby 点 ❤️ 收藏加入追更）`;
          updateTask({ status: 'failed', stage_msg: hintMsg });
          this.addLog('INFO', 'Emby虚拟点播', `《${title}》${hintMsg}`);
          opts.onEarlyOutcome?.({ outcome: 'no_source', message: hintMsg });
          return;
        }
        updateTask({ status: 'failed', stage_msg: reason });
        this.addLog('WARN', '即时点播', `《${title}》${reason}`);
        opts?.onEarlyOutcome?.({ outcome: 'error', message: reason });
      };

      updateTask({
        tmdb_id: tmdbId || undefined,
        media_type: mediaType,
        title,
        year,
        poster,
        stage_msg: `已识别《${title}${year ? ` (${year})` : ''}》，正在搜索并验活网盘资源…`,
      });

      // 2. Search PanSou & score + live-verify top candidates (or reuse existingShare during promotion)
      const customRules = parseWordsReplaceText(this.wordsReplaceText).rows;
      let chosenCloud: CloudKind = '115';
      let chosenUrl = '';
      let chosenPw = '';
      let chosenNote = '';
      let chosenScore = 0.9;
      let chosenTagString = '原画直连';

      if (opts?.existingShare?.url) {
        chosenCloud = opts.existingShare.cloud;
        chosenUrl = opts.existingShare.url;
        chosenPw = opts.existingShare.pw || '';
        chosenNote = opts.existingShare.note || title;
      } else {
        const canAli = Boolean(this.secrets.ali_refresh_token.trim() && !this.cfg.ali_auth_circuit_open);
        const matchedSubForAlias = this.subs.find(
          (s) => (tmdbId > 0 && s.tmdb_id === tmdbId && s.media_type === mediaType) || (s.official || s.title) === title
        );
        const instantTmdbAltTitles =
          tmdbId > 0 && !isSyntheticExternalId(tmdbId) && tmdbId < 9000000 && this.secrets.tmdb_api_key.trim()
            ? await fetchTmdbAlternativeTitles({
                base: this.cfg.tmdb_base,
                apiKey: this.secrets.tmdb_api_key,
                mediaType,
                tmdbId,
              })
            : [];
        const instantAlias = mergeAliasStrings(
          matchedSubForAlias?.alias,
          extractSafeTmdbAliases({
            primaryTitle: title,
            tmdbAltTitles: instantTmdbAltTitles,
            existingAlias: matchedSubForAlias?.alias,
          }),
          8
        );

        const scoreAndPick = async (rawItems: PanSouItem[], skipVerifiedOkCheck: boolean) => {
          const scored = rawItems
            .filter(
              (it) =>
                it.valid !== 'dead' &&
                (it.cloud === '115' || (it.cloud === 'aliyun' && canAli)) &&
                isValidCloudShareUrl(it.url)
            )
            .map((it) => {
              const m = evaluateMatchAndNaming({
                subTitle: title,
                alias: instantAlias,
                subYear: year,
                tmdbId,
                mediaType,
                genres,
                region,
                overview,
                note: it.note,
                excludeWords: this.cfg.exclude_words,
                noiseWords: this.cfg.noise_words,
                minScore: Math.max(0.55, this.cfg.min_score - 0.1),
                categoryDirs: this.cfg.category_dirs,
                customReplaceRules: customRules,
                seasonMap,
              });
              // Prefer 115 slightly over Aliyun for faster instant playback, and prefer already-verified live links
              const rankScore =
                m.score +
                (it.cloud === '115' ? 0.06 : 0) +
                (m.quality_rank >= 40 ? 0.04 : 0) +
                (it.valid === 'ok' ? 0.03 : 0);
              return { item: it, match: m, rankScore };
            })
            .filter((x) => x.match.score >= Math.max(0.55, this.cfg.min_score - 0.12) && x.match.verdict !== 'rejected')
            .sort((a, b) => b.rankScore - a.rankScore);

          if (scored.length === 0) {
            return { scoredCount: 0, chosen: null as (typeof scored)[number] | null };
          }

          let picked: (typeof scored)[number] | null = null;
          let fallbackUnknown: (typeof scored)[number] | null = null;
          for (const cand of scored.slice(0, 6)) {
            // Reuse fresh liveness result from /api/pansou (checkLinks: true) or prefetched detail modal
            if (skipVerifiedOkCheck && cand.item.valid === 'ok') {
              picked = cand;
              break;
            }
            const v = await verifyShareLinkAliveReal({
              cloud: cand.item.cloud,
              url: cand.item.url,
              pw: cand.item.pw,
              cookie115: this.secrets.cookie115,
            });
            if (v.status === 'ok') {
              cand.item.valid = 'ok';
              picked = cand;
              break;
            }
            if (v.status === 'dead') {
              cand.item.valid = 'dead';
            }
            if (v.status === 'unknown' && !fallbackUnknown) {
              fallbackUnknown = cand;
            }
          }
          return { scoredCount: scored.length, chosen: picked || fallbackUnknown };
        };

        const prefetched = (opts?.prefetchedCandidates || []).filter(
          (it) => it && isValidCloudShareUrl(it.url) && it.valid !== 'dead'
        );
        const cachedHit =
          prefetched.length === 0
            ? this.getPanSouSearchCache(title, 10 * 60 * 1000) ||
              (searchTitle && searchTitle !== title
                ? this.getPanSouSearchCache(searchTitle, 10 * 60 * 1000)
                : null)
            : null;

        let chosenResult: Awaited<ReturnType<typeof scoreAndPick>> | null = null;
        let reusedCandidates = false;

        if (prefetched.length > 0) {
          reusedCandidates = true;
          updateTask({
            stage_msg: `已复用刚检索到的 ${prefetched.length} 条网盘候选，正在锁定最佳片源…`,
          });
          this.addLog(
            'INFO',
            '即时点播',
            `《${title}》直接复用详情页已搜到的 ${prefetched.length} 条网盘候选，跳过重复 PanSou 搜索`
          );
          chosenResult = await scoreAndPick(prefetched, true);
        } else if (cachedHit && cachedHit.items.length > 0) {
          reusedCandidates = true;
          updateTask({
            stage_msg: `命中近期 PanSou 搜源缓存（${cachedHit.items.length} 条），正在锁定最佳片源…`,
          });
          this.addLog(
            'INFO',
            '即时点播',
            `《${title}》命中近期 PanSou 搜源缓存（${cachedHit.items.length} 条），跳过重复搜索`
          );
          chosenResult = await scoreAndPick(cachedHit.items, cachedHit.checkedLinks);
        }

        // Fall back to live PanSou multi-alias search only when no prefetched/cached candidates yielded a usable share
        if (!chosenResult?.chosen) {
          if (!this.cfg.pansou_url.trim()) {
            await handleNoResource('未配置 PanSou 搜索地址');
            return;
          }
          if (reusedCandidates) {
            updateTask({
              stage_msg: `缓存候选中未命中可用片源，正在重新检索《${title}》网盘资源…`,
            });
          }
          const psRes = await this.searchPanSouMultiKeywords({
            primaryTitle: title,
            alias: instantAlias,
            tmdbId,
            mediaType,
            region,
            checkLinks: false,
            maxKeywords: 2,
            tmdbAltTitles: instantTmdbAltTitles,
          });
          if (!psRes.ok || psRes.items.length === 0) {
            await handleNoResource(psRes.error || `PanSou 暂未搜到《${title}》的网盘资源`);
            return;
          }
          this.setPanSouSearchCache(title, psRes.items, false);
          chosenResult = await scoreAndPick(psRes.items, false);
          if (chosenResult.scoredCount === 0) {
            await handleNoResource(`搜到 ${psRes.items.length} 条结果，但暂未匹配到符合要求的 115/阿里资源`);
            return;
          }
        }

        const chosen = chosenResult.chosen;
        if (!chosen) {
          await handleNoResource('候选网盘分享链接验活均已失效');
          return;
        }

        chosenCloud = chosen.item.cloud;
        chosenUrl = chosen.item.url;
        chosenPw = chosen.item.pw || '';
        chosenNote = chosen.item.note;
        chosenScore = Number(chosen.match.score.toFixed(2));
        chosenTagString = chosen.match.tag_string || '原画直连';
      }

      updateTask({
        cloud: chosenCloud,
        share_url: chosenUrl,
        share_pw: chosenPw,
        share_note: chosenNote,
        score: chosenScore,
        stage_msg: opts?.trialOnly
          ? `已锁定${chosenCloud === '115' ? ' 115 ' : '阿里云盘'}有效资源，正在临时转存供试看…`
          : `已锁定${chosenCloud === '115' ? ' 115 ' : '阿里云盘'}有效资源，正在高优先级转存并归档…`,
      });

      const targetEpKey =
        mediaType === 'tv' && opts?.targetSeason !== undefined && opts?.targetEpisode !== undefined
          ? `S${String(opts.targetSeason).padStart(2, '0')}E${String(opts.targetEpisode).padStart(2, '0')}`
          : null;
      let streamSignaled = false;
      const emitStreamIfMatched = (pickCode: string, fileName: string, seasonDir?: string, allowFallback = false) => {
        if (streamSignaled || !pickCode || !opts?.onEarlyOutcome) return;
        if (targetEpKey && !allowFallback) {
          const parsed = extractEpisodeKeyFromMediaName(fileName, seasonDir || '');
          if (!parsed || parsed.key !== targetEpKey) return;
        }
        streamSignaled = true;
        opts.onEarlyOutcome({
          outcome: 'stream',
          pickCode,
          fileName,
          message: `已获取 115 原画直链：${fileName}`,
        });
      };

      const tempSub = sanitizeFsSegment(this.cfg.instant_temp_subdir || '_temp');
      const strmRoot = path.resolve(this.cfg.strm_dir || path.resolve(process.cwd(), 'data', 'strm'));
      const tempRootFull = path.resolve(strmRoot, tempSub);
      const cls = classifyMediaCategory({
        mediaType,
        genres,
        region,
        categoryDirs: this.cfg.category_dirs,
        title,
        overview,
      });

      // 3. High-priority transfer + instant temp STRM generation + seamless background formal archiving
      let formalArchivePath = '';
      let archivedFids: string[] = [];
      let formalStrmPaths: string[] = [];
      let receivedCount = 0;

      const promoteMinLabel = Math.max(0, Number(this.cfg.instant_watch_promote_min ?? 5));
      const trialHintSuffix =
        promoteMinLabel > 0
          ? `仅临时试看（未加入订阅），看满 ${promoteMinLabel} 分钟或点 ❤️ 收藏自动转正入库`
          : '仅临时试看（未加入订阅），点 ❤️ 收藏可立即转正入库';

      if (chosenCloud === '115') {
        const recv = await runWith115Priority('high', () =>
          receiveAndArchive115Real({
            cookie: this.secrets.cookie115,
            shareUrl: chosenUrl,
            sharePw: chosenPw,
            stagingCid: this.cfg.cdir_cid || '0',
            libraryRootCid: this.cfg.library_root_cid || '0',
            title,
            year,
            tmdbId,
            mediaType,
            genres,
            region,
            alias: originalTitle || undefined,
            shareNote: chosenNote,
            overview,
            seasonMap,
            allSubs: this.subs,
            customReplaceRules: customRules,
            categoryDirs: this.cfg.category_dirs,
            upgradeDeleteOld: this.cfg.upgrade_delete_old,
            trialOnly: Boolean(opts?.trialOnly),
            strmConfig: {
              enable: true,
              dir: this.cfg.strm_dir,
              baseUrl: this.cfg.strm_base_url,
              secret: this.secrets.strm_secret,
            },
            onVideosReady: async ({ showDirName, archivePath, tempCloudCid, videos }) => {
              // Immediately unblock waiting Emby virtual Play request with the matching 115 pickCode!
              if (videos.length > 0 && opts?.onEarlyOutcome) {
                for (const v of videos) {
                  emitStreamIfMatched(v.pickCode, v.finalName, v.seasonDir, false);
                }
                if (!streamSignaled) {
                  emitStreamIfMatched(videos[0].pickCode, videos[0].finalName, videos[0].seasonDir, true);
                }
              }

              // Auto-index into Standalone 115 Cloud Library when archiving formally
              if (videos.length > 0 && !opts?.trialOnly) {
                const cat: MediaCategory = genres.some((g) => /纪录|documentary/i.test(g))
                  ? '纪录片'
                  : genres.some((g) => /动画|动漫|animation/i.test(g))
                    ? '动漫'
                    : mediaType === 'movie'
                      ? '电影'
                      : '剧集';
                this.recordStandaloneArchivedFiles({
                  title,
                  year,
                  tmdbId: tmdbId || undefined,
                  mediaType,
                  category: cat,
                  poster,
                  overview,
                  genres,
                  folderPath: archivePath || showDirName,
                  files: videos.map((v) => ({
                    pickCode: v.pickCode,
                    fid: v.fid,
                    fileName: v.finalName,
                    relPath: v.seasonDir ? `${archivePath}/${v.seasonDir}/${v.finalName}` : `${archivePath}/${v.finalName}`,
                  })),
                });
              }

              const safeShowDir = sanitizeFsSegment(showDirName);
              const writtenTempRels: string[] = [];
              for (const v of videos) {
                const relSegs = [tempSub, safeShowDir, ...(v.seasonDir ? [v.seasonDir] : [])];
                const wr = writeStrmFile({
                  strmRoot: this.cfg.strm_dir,
                  baseUrl: this.cfg.strm_base_url,
                  secret: this.secrets.strm_secret,
                  relativeSegments: relSegs,
                  mediaFileName: v.finalName,
                  pickCode: v.pickCode,
                });
                if (wr.ok && wr.strmPath && wr.strmPath.startsWith(strmRoot + path.sep)) {
                  writtenTempRels.push(path.relative(strmRoot, wr.strmPath).split(path.sep).join('/'));
                }
              }
              updateTask({
                status: 'temp_ready',
                trial_only: Boolean(opts?.trialOnly),
                temp_dir_rel: `${tempSub}/${safeShowDir}`,
                temp_strm_paths: writtenTempRels,
                temp_cloud_cid: tempCloudCid,
                temp_cloud_fids: videos.map((v) => v.fid),
                formal_archive_path: archivePath,
                file_count: videos.length,
                stage_msg: opts?.trialOnly
                  ? `试看已就绪（${writtenTempRels.length} 个视频）· ${trialHintSuffix}`
                  : `临时点播已就绪（${writtenTempRels.length} 个 STRM），Emby 可立即观看；后台正在边看边归档至正式库…`,
              });
              this.addLog(
                'INFO',
                opts?.trialOnly ? 'Emby试看点播' : '即时点播',
                opts?.trialOnly
                  ? `《${title}》已临时转存 ${writtenTempRels.length} 个视频供试看（未进入正式库）`
                  : `《${title}》已写入 ${writtenTempRels.length} 个临时点播 STRM（${tempSub}/${safeShowDir}），正在刷新 Emby 并异步归档正式库`
              );
              if (this.cfg.emby_url && this.secrets.emby_api_key) {
                await triggerEmbyRefreshReal({
                  embyUrl: this.cfg.emby_url,
                  apiKey: this.secrets.emby_api_key,
                  paths: [path.resolve(tempRootFull, safeShowDir), tempRootFull],
                });
              }
            },
          })
        );

        if (!recv.ok) {
          await handleNoResource(`115 转存失败：${recv.msg}`);
          return;
        }
        if (opts?.trialOnly) {
          updateTask({
            status: 'temp_ready',
            trial_only: true,
            temp_cloud_cid: recv.tempCloudCid,
            temp_cloud_fids: recv.tempCloudFids,
            file_count: Math.max(getTask()?.file_count || 0, recv.receivedCount),
            stage_msg: `试看已就绪（${recv.receivedCount} 个视频）· ${trialHintSuffix}`,
          });
          return;
        }
        receivedCount = recv.receivedCount;
        formalArchivePath = recv.archivePath || `${cls.categoryFolder}/${cls.subCategory}/${title}`;
        archivedFids = recv.archivedFids || [];
        formalStrmPaths = recv.formalStrmRelPaths || [];
      } else {
        // Aliyun rapid transfer -> 115 (isolated single-episode temp in trialOnly, full archive otherwise)
        let firstRapidPick: { pickCode: string; fileName: string; seasonDir?: string } | null = null;
        const rapid = await runWith115Priority('high', () =>
          aliShareRapidTransferTo115Real({
            cookie115: this.secrets.cookie115,
            aliRefreshToken: this.secrets.ali_refresh_token,
            onRotatedAliToken: (newRt: string) => {
              this.secrets.ali_refresh_token = newRt;
              this.persist();
            },
            onAliFatalAuth: () => {
              this.cfg.ali_auth_circuit_open = true;
              this.persist();
            },
            aliParentId: this.cfg.ali_parent_id || 'root',
            libraryRootCid: this.cfg.library_root_cid || '0',
            shareUrl: chosenUrl,
            sharePw: chosenPw,
            title,
            year,
            tmdbId,
            mediaType,
            genres,
            region,
            alias: originalTitle || undefined,
            shareNote: chosenNote,
            overview,
            seasonMap,
            allSubs: this.subs,
            customReplaceRules: customRules,
            categoryDirs: this.cfg.category_dirs,
            upgradeDeleteOld: this.cfg.upgrade_delete_old,
            trialMode: opts?.trialOnly
              ? {
                  temp115Cid: this.cfg.cdir_cid || '0',
                  tempSubdir: tempSub,
                  targetSeason: opts.targetSeason,
                  targetEpisode: opts.targetEpisode,
                }
              : undefined,
            strmConfig: {
              enable: true,
              dir: this.cfg.strm_dir,
              baseUrl: this.cfg.strm_base_url,
              secret: this.secrets.strm_secret,
            },
            onFileRapidReady: (info) => {
              if (!firstRapidPick) firstRapidPick = info;
              emitStreamIfMatched(info.pickCode, info.fileName, info.seasonDir, false);
            },
          })
        );
        if (!rapid.ok) {
          await handleNoResource(`阿里秒传失败：${rapid.msg}`);
          return;
        }
        if (!streamSignaled && firstRapidPick) {
          const p = firstRapidPick as { pickCode: string; fileName: string; seasonDir?: string };
          emitStreamIfMatched(p.pickCode, p.fileName, p.seasonDir, true);
        }
        if (opts?.trialOnly) {
          updateTask({
            status: 'temp_ready',
            trial_only: true,
            temp_cloud_cid: rapid.tempCloudCid,
            temp_dir_rel: rapid.tempDirRel,
            temp_strm_paths: rapid.tempStrmRelPaths,
            file_count: Math.max(1, rapid.rapidCount),
            stage_msg: `试看已就绪（阿里秒传 ${rapid.rapidCount} 集）· ${trialHintSuffix}`,
          });
          this.addLog('INFO', 'Emby试看点播', `《${title}》阿里→115 单集试看秒传完成（未进入正式库）`);
          if (this.cfg.emby_url && this.secrets.emby_api_key) {
            await triggerEmbyRefreshReal({
              embyUrl: this.cfg.emby_url,
              apiKey: this.secrets.emby_api_key,
              paths: [tempRootFull],
            });
          }
          return;
        }
        receivedCount = rapid.rapidCount || 1;
        formalArchivePath = `${cls.categoryFolder}/${cls.subCategory}/${title}${year ? ` (${year})` : ''}`;
      }

      // 4. Refresh Emby formal library & record Ingested ledger
      embyProxyManager.clearMediaCache();
      let embyRefreshed = false;
      if (this.cfg.emby_url && this.secrets.emby_api_key) {
        const rf = await triggerEmbyRefreshReal({
          embyUrl: this.cfg.emby_url,
          apiKey: this.secrets.emby_api_key,
        });
        embyRefreshed = rf.ok;
      }

      const doneAt = nowSec();
      this.ingested.unshift({
        id: ++this.nextIngestId,
        tmdb_id: tmdbId || undefined,
        title,
        media_type: mediaType,
        category: cls.category,
        sub_category: cls.subCategory,
        archive_path: `${this.cfg.library_root_path}/${formalArchivePath}`,
        quality: chosenTagString,
        emby_refresh_status: embyRefreshed ? '自动刷新成功' : '等待下次扫描',
        ts: doneAt,
      });
      if (this.ingested.length > 500) this.ingested.length = 500;

      // 5. Optional: Auto-add as Completed Subscription for future 4K/REMUX upgrading
      const shouldAutoSub =
        autoSubscribeOverride !== undefined ? autoSubscribeOverride : Boolean(this.cfg.instant_auto_subscribe);
      let linkedSubId: number | undefined;
      let subCreated = false;
      if (shouldAutoSub && tmdbId > 0) {
        const existingSub = this.subs.find((s) => s.tmdb_id === tmdbId && s.media_type === mediaType);
        if (existingSub) {
          linkedSubId = existingSub.id;
        } else {
          const added = this.addSubscription({
            tmdb_id: tmdbId,
            media_type: mediaType,
            title,
            year,
            poster,
            overview,
            alias: originalTitle,
            genres,
            region,
            sub_source: 'instant',
          });
          if (seasonMap && seasonMap.length > 0) added.season_map = seasonMap;
          if (tmdbStatus) added.tmdb_status = tmdbStatus;
          if (totalEps > 0) added.total_eps = Math.max(added.total_eps, totalEps);
          const localReal = this.getRealLocalArchivedCounts(added);
          const effTotal = added.media_type === 'movie' ? Math.max(1, added.total_eps) : added.total_eps;
          if (localReal) {
            added.have_eps = localReal.regularCount;
            added.special_eps = localReal.specialCount;
          } else {
            added.have_eps =
              added.media_type === 'movie'
                ? receivedCount > 0
                  ? 1
                  : 0
                : effTotal > 0
                  ? Math.min(effTotal, Math.max(0, receivedCount))
                  : Math.max(0, receivedCount);
          }
          added.missing_eps = effTotal > 0 ? Math.max(0, effTotal - added.have_eps) : 0;
          added.last_poll_at = doneAt;
          this.applyCompletionPolicy(added);
          if (added.missing_eps === 0 && added.status === 'done') {
            added.state_detail =
              this.cfg.done_action === 'keep'
                ? `即时入库·已完成（每 ${Math.max(24, this.cfg.done_poll_hours || 480)} 小时巡检洗版）`
                : '即时入库·已完成（如需自动洗版请在设置开启「完结后保留低频洗版」）';
          }
          linkedSubId = added.id;
          subCreated = true;
        }
      }

      const subNote = subCreated
        ? '，已自动加入「已完成订阅」供后续洗版'
        : linkedSubId
          ? '，已关联现有订阅'
          : '';
      const ttlHours = Math.max(1, Math.min(720, Number(this.cfg.instant_temp_ttl_hours || 24)));
      updateTask({
        status: 'archived',
        formal_archive_path: formalArchivePath,
        archived_fids: archivedFids,
        formal_strm_paths: formalStrmPaths,
        file_count: Math.max(getTask()?.file_count || 0, receivedCount),
        sub_id: linkedSubId,
        sub_created: subCreated,
        archived_at: doneAt,
        stage_msg: `已完成正式归档（${formalArchivePath}，共 ${Math.max(receivedCount, 1)} 个视频）${subNote}；临时目录将于 ${ttlHours}h 后自动清理`,
      });
      this.addLog(
        'INFO',
        '即时点播',
        `《${title}》边看边归档完成 → 「${formalArchivePath}」（${receivedCount} 个视频${subNote}）`
      );
      this.persist();
    } catch (err) {
      updateTask({
        status: 'failed',
        stage_msg: `即时入库异常：${(err as Error).message}`,
      });
      this.addLog('ERROR', '即时点播', `《${task.title}》即时入库异常：${(err as Error).message}`);
    }
  }

  /**
   * Cleans expired temporary STRM files under <strm_dir>/_temp (never touches formal library or 115 formal files).
   * When forceTaskId is provided, cleans that task's temp STRMs immediately regardless of TTL.
   */
  async cleanupExpiredInstantTempReal(forceTaskId?: number): Promise<{
    ok: boolean;
    cleanedTasks: number;
    removedFiles: number;
    msg: string;
  }> {
    const now = nowSec();
    const tempSub = sanitizeFsSegment(this.cfg.instant_temp_subdir || '_temp');
    let cleanedTasks = 0;
    let removedFiles = 0;

    let cloudCleaned = 0;

    for (const task of this.instantTasks) {
      if (task.cleaned_at) continue;
      const hasLocalTemp = Boolean(task.temp_dir_rel || (task.temp_strm_paths && task.temp_strm_paths.length > 0));
      const hasCloudTemp = Boolean(
        task.trial_only && !task.promoted_at && (task.temp_cloud_cid || (task.temp_cloud_fids && task.temp_cloud_fids.length > 0))
      );
      if (!hasLocalTemp && !hasCloudTemp) continue;
      const isForced = forceTaskId !== undefined && task.id === forceTaskId;
      const isExpired = forceTaskId === undefined && task.expires_at > 0 && task.expires_at <= now;
      if (!isForced && !isExpired) continue;

      if (hasLocalTemp) {
        const res = cleanupTempStrmSubdir({
          strmRoot: this.cfg.strm_dir,
          tempSubdir: tempSub,
          targetDirRel: task.temp_dir_rel,
          targetFileRels: task.temp_strm_paths,
        });
        removedFiles += res.removedFiles;
      }

      // Unpromoted try-watch task: also move its isolated temp 115 staging folder to 115 Recycle Bin
      if (hasCloudTemp && this.secrets.cookie115.trim()) {
        const toDel = task.temp_cloud_cid ? [task.temp_cloud_cid] : task.temp_cloud_fids || [];
        if (toDel.length > 0) {
          const del = await runWith115Priority('normal', () => delete115Real(this.secrets.cookie115, toDel));
          if (del.ok) {
            cloudCleaned += toDel.length;
            task.temp_cloud_cid = undefined;
            task.temp_cloud_fids = undefined;
          }
        }
      }

      cleanedTasks += 1;
      task.cleaned_at = now;
      task.updated_at = now;
    }

    if (cleanedTasks > 0) {
      if (this.cfg.emby_url && this.secrets.emby_api_key) {
        const tempRootFull = path.resolve(this.cfg.strm_dir, tempSub);
        await triggerEmbyRefreshReal({
          embyUrl: this.cfg.emby_url,
          apiKey: this.secrets.emby_api_key,
          paths: [tempRootFull],
        });
      }
      const cloudNote = cloudCleaned > 0 ? `，清理未转正 115 试看暂存 ${cloudCleaned} 项` : '';
      const msg = `已清理 ${cleanedTasks} 项过期临时点播（移除 ${removedFiles} 个临时 STRM${cloudNote}），正式媒体库文件已保留`;
      this.addLog('INFO', '临时点播清理', msg);
      this.persist();
      return { ok: true, cleanedTasks, removedFiles, msg };
    }

    return { ok: true, cleanedTasks: 0, removedFiles: 0, msg: '当前没有需要清理的过期临时点播目录' };
  }

  /**
   * One-click reject for an unsatisfactory instant-ingested title:
   * Removes temp STRMs + formal STRMs, optionally moves archived/trial 115 files to 115 Recycle Bin
   * and removes the auto-created subscription.
   */
  async rejectInstantTaskReal(params: {
    taskId: number;
    deleteCloud?: boolean;
    removeSub?: boolean;
  }): Promise<{ ok: boolean; msg: string }> {
    const task = this.instantTasks.find((t) => t.id === params.taskId);
    if (!task) return { ok: false, msg: '未找到该即时点播记录' };

    const tempSub = sanitizeFsSegment(this.cfg.instant_temp_subdir || '_temp');
    const tempRemoved = cleanupTempStrmSubdir({
      strmRoot: this.cfg.strm_dir,
      tempSubdir: tempSub,
      targetDirRel: task.temp_dir_rel,
      targetFileRels: task.temp_strm_paths,
    }).removedFiles;

    const formalRemoved =
      task.formal_strm_paths && task.formal_strm_paths.length > 0
        ? deleteLocalStrmRelPaths(this.cfg.strm_dir, task.formal_strm_paths)
        : 0;

    let cloudRemoved = 0;
    let cloudErr = '';
    const cloudFidsToDelete = Array.from(
      new Set([
        ...(task.archived_fids || []),
        ...(task.temp_cloud_cid ? [task.temp_cloud_cid] : task.temp_cloud_fids || []),
      ])
    );
    if (params.deleteCloud !== false && cloudFidsToDelete.length > 0 && this.secrets.cookie115.trim()) {
      const del = await runWith115Priority('high', () =>
        delete115Real(this.secrets.cookie115, cloudFidsToDelete)
      );
      if (del.ok) {
        cloudRemoved = cloudFidsToDelete.length;
        task.temp_cloud_cid = undefined;
        task.temp_cloud_fids = undefined;
      } else {
        cloudErr = del.error || '115 删除失败';
      }
    }

    let subRemoved = false;
    if (params.removeSub !== false && task.sub_created && task.sub_id) {
      const idx = this.subs.findIndex((s) => s.id === task.sub_id);
      if (idx >= 0 && this.subs[idx].sub_source !== 'manual') {
        this.subs.splice(idx, 1);
        subRemoved = true;
      }
    }

    const now = nowSec();
    task.status = 'rejected';
    task.cleaned_at = now;
    task.updated_at = now;
    const parts: string[] = [];
    if (tempRemoved > 0) parts.push(`删除临时 STRM ${tempRemoved} 个`);
    if (formalRemoved > 0) parts.push(`删除正式 STRM ${formalRemoved} 个`);
    if (cloudRemoved > 0) parts.push(`115 文件移入回收站 ${cloudRemoved} 个`);
    if (subRemoved) parts.push('移除自动创建的已完成订阅');
    if (cloudErr) parts.push(`云盘删除提示：${cloudErr}`);
    task.stage_msg = `已剔除不满意资源（${parts.join('，') || '已清理记录'}）`;

    embyProxyManager.clearMediaCache();
    if (this.cfg.emby_url && this.secrets.emby_api_key) {
      await triggerEmbyRefreshReal({
        embyUrl: this.cfg.emby_url,
        apiKey: this.secrets.emby_api_key,
      });
    }

    this.addLog('INFO', '即时点播剔除', `《${task.title}》${task.stage_msg}`);
    this.persist();
    return { ok: true, msg: task.stage_msg };
  }

  /**
   * Deletes a single on-demand playback task history record without touching formal 115 media files or subscriptions.
   */
  deleteInstantTaskRecord(taskId: number): { ok: boolean; msg: string } {
    const idx = this.instantTasks.findIndex((t) => t.id === taskId);
    if (idx === -1) {
      return { ok: false, msg: '未找到对应的点播记录' };
    }
    const task = this.instantTasks[idx];
    if (task.status === 'searching') {
      return { ok: false, msg: '该任务正在搜片处理中，请稍候完成后再删除记录' };
    }
    this.instantTasks.splice(idx, 1);
    this.persist();
    return { ok: true, msg: `已删除点播记录《${task.title || task.query}》` };
  }

  /**
   * Batch clears non-running on-demand playback task records (leaves cloud files & subscriptions untouched).
   */
  clearInstantTaskRecords(scope: 'finished' | 'failed' | 'all' = 'finished'): {
    ok: boolean;
    removed: number;
    msg: string;
  } {
    const before = this.instantTasks.length;
    this.instantTasks = this.instantTasks.filter((t) => {
      if (t.status === 'searching') return true;
      if (scope === 'all') return false;
      if (scope === 'failed') {
        return t.status !== 'failed' && t.status !== 'rejected';
      }
      // scope === 'finished': remove archived, subscribed, failed, rejected, or already-cleaned temp_ready
      if (t.status === 'temp_ready' && !t.cleaned_at) return true;
      return false;
    });
    const removed = before - this.instantTasks.length;
    if (removed > 0) {
      this.persist();
    }
    const label =
      scope === 'all' ? '全部可清理' : scope === 'failed' ? '未成功/已剔除' : '已完成/失效';
    return {
      ok: true,
      removed,
      msg: removed > 0 ? `已清理 ${removed} 条${label}点播记录` : `没有可清理的${label}点播记录`,
    };
  }

  async syncEmbyLibraryReal(): Promise<{ items: number; files: number; live: boolean; msg: string }> {
    // Pure Standalone Mode: 115 Cloud Library is the authoritative truth source (no external Emby required)
    if (this.cfg.emby_server_mode === 'pure_standalone') {
      if (this.secrets.cookie115.trim()) {
        const scanned = await this.scanStandaloneCloudLibrary();
        if (scanned.ok) {
          return {
            items: this.library.length,
            files: this.getLibraryFileTotal(),
            live: true,
            msg: `纯独立模式：已同步 115 云端片库（${this.library.length} 部影视，${this.getLibraryFileTotal()} 个视频），订阅缺集对账完成`,
          };
        }
      }
      const synced = this.syncCloudLibraryAsTruthSource();
      return { items: synced.items, files: synced.files, live: this.getStandaloneCloudTitles().length > 0, msg: synced.msg };
    }

    // Proxy / Hybrid Mode: external Emby library remains the authoritative truth source!
    if (this.cfg.emby_url && this.secrets.emby_api_key) {
      const real = await fetchEmbyLibraryReal({
        embyUrl: this.cfg.emby_url,
        apiKey: this.secrets.emby_api_key,
      });
      if (real.ok) {
        if (real.warning) {
          this.addLog('WARN', 'Emby完整性告警', real.warning);
        }
        const filteredItems = real.items.filter((item) => !this.isInstantTempLibraryItem(item));
        const excludedTempCount = real.items.length - filteredItems.length;
        this.library = filteredItems;
        const t = nowSec();
        const subsSnapshot = this.subs.slice();
        let reopenedCount = 0;
        let tmdbStatusChecked = 0;
        for (const sub of subsSnapshot) {
          const subCat = classifyMediaCategory({
            mediaType: sub.media_type,
            genres: sub.genres,
            region: sub.region,
            categoryOverride: sub.category_override,
            title: sub.official || sub.title,
            alias: sub.alias,
            overview: sub.overview,
          }).category;
          const subNormNames = new Set(
            [sub.official, sub.title, ...(sub.alias || '').split(/[/|、,，]/)]
              .map((s) => normalizeText(s || ''))
              .filter((s) => s.length >= 2)
          );
          const lib =
            this.library.find(
              (l) =>
                l.media_type === sub.media_type &&
                l.tmdb_id > 0 &&
                sub.tmdb_id > 0 &&
                l.tmdb_id === sub.tmdb_id
            ) ||
            this.library.find((l) => {
              if (l.media_type !== sub.media_type) return false;
              const nt = normalizeText(l.title || '');
              if (!nt || !subNormNames.has(nt)) return false;
              if (l.year && sub.year && Math.abs(Number(l.year) - Number(sub.year)) > 1) return false;
              return l.category === subCat || !sub.year || l.year === sub.year;
            });
          const effTotal = sub.media_type === 'movie' ? Math.max(1, sub.total_eps) : sub.total_eps;
          const localReal = this.getRealLocalArchivedCounts(sub);
          const useLocalReal = Boolean(localReal && (localReal.totalFiles > 0 || !lib || lib.have_eps === 0));
          if (useLocalReal && localReal) {
            // Local deduplicated STRM files on disk are the authoritative truth (prevents Emby metadata inflation)
            sub.have_eps = localReal.regularCount;
            sub.special_eps = localReal.specialCount;
            sub.missing_eps = effTotal > 0 ? Math.max(0, effTotal - sub.have_eps) : 0;
            if (lib) {
              lib.have_eps = localReal.regularCount;
              lib.special_eps = localReal.specialCount;
              lib.updated_at = t;
            }
          } else if (lib) {
            sub.have_eps = lib.have_eps;
            sub.missing_eps = effTotal > 0 ? Math.max(0, effTotal - lib.have_eps) : 0;
            sub.special_eps = lib.special_eps;
            lib.updated_at = t;
          } else {
            // Item is absent from both local STRM archive and Emby -> reset library progress so completed subs reopen
            sub.have_eps = 0;
            sub.special_eps = 0;
            sub.missing_eps = effTotal > 0 ? effTotal : 1;
          }
          // Refresh stale 'Returning Series' TMDB status when a TV show has caught up so ended shows can actually mark done
          if (
            sub.missing_eps === 0 &&
            this.isOngoingSeries(sub) &&
            this.secrets.tmdb_api_key.trim() &&
            tmdbStatusChecked < 15
          ) {
            tmdbStatusChecked += 1;
            await this.enrichSubscriptionMetadata(sub);
            const updatedEffTotal = sub.media_type === 'movie' ? Math.max(1, sub.total_eps) : sub.total_eps;
            sub.missing_eps = updatedEffTotal > 0 ? Math.max(0, updatedEffTotal - sub.have_eps) : 0;
          }
          const pol = this.applyCompletionPolicy(sub);
          if (pol.reopened) reopenedCount += 1;
        }
        const files = this.getLibraryFileTotal();
        const tempNote = excludedTempCount > 0 ? `（已自动过滤 ${excludedTempCount} 条临时点播项）` : '';
        const reopenNote =
          reopenedCount > 0 ? `，已将 ${reopenedCount} 个库内缺失的已完成订阅恢复为追更中` : '';
        const msg = `已实时读取 Emby 媒体库：${this.library.length} 部影视（${files} 个文件）${tempNote}，订阅缺集对账完成${reopenNote}`;
        this.addLog('INFO', 'Emby库读取', msg);
        this.persist();
        return { items: this.library.length, files, live: true, msg };
      }
      this.addLog('WARN', 'Emby库读取失败', real.error || '无法连接 Emby');
      this.persist();
      return { items: this.library.length, files: this.getLibraryFileTotal(), live: false, msg: real.error || '连接失败' };
    }

    const fallback = this.syncEmbyLibrary();
    return { ...fallback, live: false, msg: `本地索引对账完成（未配置 Emby API Key，当前展示本地缓存 ${fallback.items} 部）` };
  }

  async pollSubscriptionReal(subId: number): Promise<{ ok: boolean; msg: string }> {
    const sub = this.subs.find((s) => s.id === subId);
    if (!sub) return { ok: false, msg: '订阅不存在' };
    const displayTitle = (sub.official || sub.title || '').trim();
    sub.last_poll_at = nowSec();

    if (!this.cfg.pansou_url.trim()) {
      const msg = `已记录《${displayTitle}》轮询时间（未配置 PanSou 地址，请在「系统设置」填写 PanSou 服务地址以启用实时搜源）`;
      this.addLog('INFO', '单条轮询', msg);
      this.persist();
      return { ok: true, msg };
    }

    // Enrich metadata & official TMDB alternative_titles BEFORE PanSou search so alternate uploader names (e.g. 航海王 <-> 海贼王) are queried on the very first poll
    await this.enrichSubscriptionMetadata(sub);

    const multiPs = await this.searchPanSouMultiKeywords({
      primaryTitle: displayTitle,
      alias: sub.alias,
      tmdbId: sub.tmdb_id,
      mediaType: sub.media_type,
      region: sub.region,
      checkLinks: true,
      maxKeywords: 3,
    });
    if (!multiPs.ok) {
      const msg = `《${displayTitle}》PanSou 搜索失败：${multiPs.error}`;
      this.addLog('WARN', 'PanSou搜源', msg);
      this.persist();
      return { ok: false, msg };
    }

    const customRules = parseWordsReplaceText(this.wordsReplaceText).rows;
    const seenUrls = new Set(this.found.map((f) => f.url));

    // Merge primary + Chinese/alias PanSou results (already deduplicated by URL)
    const mergedItems: PanSouItem[] = [...multiPs.items];
    const queriedKeywords: string[] = [...multiPs.keywords];
    const effectiveAlias = mergeAliasStrings(
      sub.alias,
      extractSafeTmdbAliases({
        primaryTitle: displayTitle,
        tmdbAltTitles: multiPs.tmdbAltTitles,
        existingAlias: sub.alias,
        maxAutoAliases: 6,
      }),
      10
    );

    // Secondary English/Latin alias fallback ONLY if primary + Chinese alias queries returned very few usable unseen items
    const usableUnseenCount = mergedItems.filter(
      (c) => c.valid !== 'dead' && !seenUrls.has(c.url)
    ).length;
    if (usableUnseenCount < 3 && sub.region !== '华语') {
      const queriedNorms = new Set(queriedKeywords.map((k) => normalizeText(k)));
      const englishFallback = splitAliasList(effectiveAlias).find(
        (a) =>
          !/[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]/.test(a) &&
          (a.match(/[A-Za-z]/g) || []).length >= 5 &&
          !queriedNorms.has(normalizeText(a))
      );
      if (englishFallback) {
        const engPs = await searchPanSouReal({
          pansouUrl: this.cfg.pansou_url,
          kw: englishFallback,
          checkLinks: true,
        });
        queriedKeywords.push(englishFallback);
        if (engPs.ok && engPs.items.length > 0) {
          const existingUrlSet = new Set(mergedItems.map((m) => m.url));
          for (const item of engPs.items) {
            if (!existingUrlSet.has(item.url)) {
              existingUrlSet.add(item.url);
              mergedItems.push(item);
            }
          }
        }
      }
    }

    const subCls = classifyMediaCategory({
      mediaType: sub.media_type,
      genres: sub.genres,
      region: sub.region,
      categoryOverride: sub.category_override,
      title: displayTitle,
      alias: effectiveAlias,
      overview: sub.overview,
    });

    const crossConflict = await detectTmdbCrossFormatConflictReal({
      base: this.cfg.tmdb_base,
      apiKey: this.secrets.tmdb_api_key,
      title: displayTitle,
      tmdbId: sub.tmdb_id,
      mediaType: sub.media_type,
      subCategory: subCls.category,
      subYear: sub.year,
    });
    if (crossConflict.hasConflict) {
      this.addLog(
        'INFO',
        '跨类型冲突防护',
        `[#${sub.id} ${displayTitle}] 检测到 TMDB 同名${crossConflict.conflictCategory || '异类'}条目「${crossConflict.conflictTitle || displayTitle}${crossConflict.conflictYear ? ` (${crossConflict.conflictYear})` : ''}」(TMDB:${crossConflict.conflictTmdbId})，已自动启用跨类型严格防混入闸口`
      );
    }

    // For anime subscriptions, also query "<title> 动漫" when there is a same-name live-action drama conflict or sparse candidates
    const preferredCjkKw =
      queriedKeywords.find((k) => k !== displayTitle && /[\u4e00-\u9fff]/.test(k)) || displayTitle;
    if (
      subCls.category === '动漫' &&
      !/动漫|动画|国漫|番剧/.test(preferredCjkKw) &&
      (crossConflict.hasConflict || mergedItems.length < 15)
    ) {
      const animeSuffixKw = crossConflict.hasConflict ? `${displayTitle} 动漫` : `${preferredCjkKw} 动漫`;
      const animePs = await searchPanSouReal({
        pansouUrl: this.cfg.pansou_url,
        kw: animeSuffixKw,
        checkLinks: true,
      });
      if (animePs.ok && animePs.items.length > 0) {
        const existingUrlSet = new Set(mergedItems.map((m) => m.url));
        for (const item of animePs.items) {
          if (!existingUrlSet.has(item.url)) {
            existingUrlSet.add(item.url);
            mergedItems.push(item);
          }
        }
      }
    } else if (subCls.category === '剧集' && crossConflict.hasConflict && !/电视剧|真人/.test(displayTitle)) {
      const dramaPs = await searchPanSouReal({
        pansouUrl: this.cfg.pansou_url,
        kw: `${displayTitle} 电视剧`,
        checkLinks: true,
      });
      if (dramaPs.ok && dramaPs.items.length > 0) {
        const existingUrlSet = new Set(mergedItems.map((m) => m.url));
        for (const item of dramaPs.items) {
          if (!existingUrlSet.has(item.url)) {
            existingUrlSet.add(item.url);
            mergedItems.push(item);
          }
        }
      }
    }

    // Match existing Emby library entry for episode dedup & quality upgrade (洗版) checks
    // Never cross-match two different works sharing the same title (e.g. anime vs live-action TV drama)
    // Reconcile local STRM disk counts BEFORE candidate dedup so recently archived episodes
    // are immediately reflected even before Emby finishes scanning (prevents double-transfer races).
    this.reconcileSubscriptionCountsFromLocalDisk(sub);

    const existingLib =
      this.library.find((l) => l.tmdb_id && sub.tmdb_id && l.tmdb_id === sub.tmdb_id) ||
      this.library.find(
        (l) =>
          (!l.tmdb_id || !sub.tmdb_id) &&
          l.media_type === sub.media_type &&
          l.category === subCls.category &&
          l.title.trim().toLowerCase() === displayTitle.toLowerCase()
      );
    const effectiveHaveEps = existingLib ? Math.max(sub.have_eps, existingLib.have_eps) : sub.have_eps;
    const effectiveMissingEps =
      sub.total_eps > 0 ? Math.max(0, sub.total_eps - effectiveHaveEps) : sub.missing_eps;

    interface RankedCandidate {
      cand: PanSouItem;
      evalRes: ReturnType<typeof evaluateMatchAndNaming>;
      priorityScore: number;
      isUpgrade: boolean;
    }

    const autoCandidates: RankedCandidate[] = [];
    const pendingCandidates: RankedCandidate[] = [];
    let skippedByLib = 0;
    let skippedByRuleCount = 0;
    let lastRuleSkipNote = '';
    let lastRuleSkipReason = '';
    let lastMissNote = '';
    const ruleSkipSamples: SuspectCandidateSample[] = [];
    const missSamples: SuspectCandidateSample[] = [];

    for (const cand of mergedItems) {
      if (cand.valid === 'dead' || seenUrls.has(cand.url)) continue;
      const evalRes = evaluateMatchAndNaming({
        subTitle: displayTitle,
        alias: effectiveAlias,
        subYear: sub.year,
        yearStrict: sub.year_strict,
        tmdbId: sub.tmdb_id,
        mediaType: sub.media_type,
        genres: sub.genres,
        region: sub.region,
        categoryOverride: sub.category_override,
        overview: sub.overview,
        includeWords: sub.include_words,
        excludeWords: [sub.exclude_words, this.cfg.exclude_words].filter(Boolean).join(','),
        noiseWords: this.cfg.noise_words,
        minScore: this.cfg.min_score,
        note: cand.note,
        seasonMap: sub.season_map,
        customReplaceRules: customRules,
        libraryRootPath: this.cfg.library_root_path,
        categoryDirs: this.cfg.category_dirs,
        hasCrossFormatCounterpart: crossConflict.hasConflict,
        counterpartYear: crossConflict.conflictYear,
      });

      const decision = evaluateCandidatePriorityAndDedup({
        cloud: cand.cloud,
        valid: cand.valid,
        note: cand.note,
        mediaType: sub.media_type,
        evalRes,
        libCheck: Boolean(this.cfg.lib_check),
        haveEps: effectiveHaveEps,
        missingEps: effectiveMissingEps,
        existingQualityText: existingLib?.quality,
      });

      if (evalRes.verdict === 'auto_transfer') {
        if (!decision.allow) {
          skippedByLib += 1;
          seenUrls.add(cand.url);
          this.found.unshift({
            id: ++this.nextFoundId,
            sub_id: sub.id,
            sub_title: displayTitle,
            cloud: cand.cloud,
            url: cand.url,
            pw: cand.pw,
            note: cand.note,
            score: evalRes.score,
            matched: false,
            transferred: false,
            msg: decision.skipReason || 'Emby 库已存在，跳过重复转存',
            created_at: nowSec(),
            updated_at: nowSec(),
          });
          if (this.found.length > 300) this.found.length = 300;
          continue;
        }
        autoCandidates.push({
          cand,
          evalRes,
          priorityScore: decision.priorityScore,
          isUpgrade: decision.isUpgrade,
        });
      } else if (evalRes.verdict === 'pending_review') {
        if (!decision.allow) {
          skippedByLib += 1;
          continue;
        }
        pendingCandidates.push({
          cand,
          evalRes,
          priorityScore: decision.priorityScore,
          isUpgrade: decision.isUpgrade,
        });
      } else if (evalRes.verdict === 'rejected') {
        const failedGate = evalRes.gates.find((g) => !g.passed);
        const failDetail = failedGate ? `${failedGate.name}：${failedGate.detail}` : '';
        const sample: SuspectCandidateSample = {
          cloud: cand.cloud,
          url: cand.url,
          pw: cand.pw,
          note: cand.note,
          datetime: cand.datetime,
          valid: cand.valid,
          score: evalRes.score,
          failed_gate: failedGate?.name || '规则未命中',
          failed_detail: failedGate?.detail || failDetail,
          gates: evalRes.gates,
        };
        if (/必含词|排除词|年份|跨类型/.test(failDetail)) {
          skippedByRuleCount += 1;
          lastRuleSkipNote = cand.note;
          lastRuleSkipReason = failDetail;
          if (ruleSkipSamples.length < 8 && !ruleSkipSamples.some((x) => x.url === sample.url)) {
            ruleSkipSamples.push(sample);
          }
        } else {
          if (!lastMissNote) lastMissNote = cand.note;
          if (missSamples.length < 8 && !missSamples.some((x) => x.url === sample.url)) {
            missSamples.push(sample);
          }
        }
      }
    }

    // Sort by composite priority (quality_rank + 115 bonus + alive bonus + new-ep bonus + match score), then newest datetime
    const sortByPriority = (a: RankedCandidate, b: RankedCandidate) => {
      if (b.priorityScore !== a.priorityScore) return b.priorityScore - a.priorityScore;
      return String(b.cand.datetime || '').localeCompare(String(a.cand.datetime || ''));
    };
    autoCandidates.sort(sortByPriority);
    pendingCandidates.sort(sortByPriority);

    let transferred = 0;
    let upgradedCount = 0;
    let queuedPending = 0;

    if (this.cfg.auto_transfer) {
      let failedAttempts = 0;
      const MAX_FAILED_ATTEMPTS_PER_POLL = 6;
      for (const item of autoCandidates) {
        if (transferred >= 2 || failedAttempts >= MAX_FAILED_ATTEMPTS_PER_POLL) break;
        const xfer = await this.executeTransferReal({
          subId: sub.id,
          tmdbId: sub.tmdb_id,
          mediaType: sub.media_type,
          subTitle: displayTitle,
          year: sub.year,
          genres: sub.genres,
          region: sub.region,
          cloud: item.cand.cloud,
          url: item.cand.url,
          pw: item.cand.pw,
          note: item.cand.note,
          score: item.evalRes.score,
        });
        seenUrls.add(item.cand.url);
        if (xfer.ok) {
          if (xfer.skippedDuplicate) {
            skippedByLib += 1;
            continue;
          }
          transferred += 1;
          if (item.isUpgrade) upgradedCount += 1;
          this.reconcileSubscriptionCountsFromLocalDisk(sub);
          // Once a movie is archived or a TV series reaches total_eps, stop immediately instead of pulling a 2nd share in the same poll
          if (sub.media_type === 'movie' || (sub.total_eps > 0 && sub.have_eps >= sub.total_eps)) {
            break;
          }
        } else {
          failedAttempts += 1;
        }
      }
    }

    let droppedDeadPending = 0;
    for (const item of pendingCandidates) {
      if (queuedPending >= 2) break;
      if (this.pending.some((p) => p.url === item.cand.url)) continue;
      if (!isValidCloudShareUrl(item.cand.url)) {
        droppedDeadPending += 1;
        continue;
      }

      // Live verify share link before enqueueing into 待确认 so dead links never pollute the queue
      let linkStatus: 'ok' | 'dead' | 'unknown' = item.cand.valid || 'unknown';
      let linkCheckMsg = item.cand.vmsg || '';
      let linkCheckedAt: number | undefined;
      if (linkStatus !== 'ok') {
        const chk = await verifyShareLinkAliveReal({
          url: item.cand.url,
          pw: item.cand.pw,
          cloud: item.cand.cloud,
          cookie115: this.secrets.cookie115,
          pansouUrl: this.cfg.pansou_url,
        });
        linkStatus = chk.status;
        linkCheckMsg = chk.msg;
        linkCheckedAt = nowSec();
        if (chk.status === 'dead') {
          droppedDeadPending += 1;
          seenUrls.add(item.cand.url);
          continue;
        }
      } else {
        linkCheckedAt = nowSec();
      }

      this.pending.unshift({
        id: ++this.nextPendingId,
        sub_id: sub.id,
        tmdb_id: sub.tmdb_id,
        media_type: sub.media_type,
        title: displayTitle,
        year: sub.year,
        poster: sub.poster,
        cloud: item.cand.cloud,
        url: item.cand.url,
        pw: item.cand.pw,
        note: item.cand.note,
        score: item.evalRes.score,
        reason: item.isUpgrade
          ? `高画质洗版候选（规格分 ${item.evalRes.quality_rank}）· 待人工核验`
          : `分数擦边（规格分 ${item.evalRes.quality_rank}）· 待人工核验`,
        ai_verdict: '待核验',
        state: 'wait',
        link_status: linkStatus,
        link_check_msg: linkCheckMsg || (linkStatus === 'ok' ? '入队验活有效' : '待验活'),
        link_checked_at: linkCheckedAt,
        created_at: nowSec(),
      });
      queuedPending += 1;
    }

    // Dynamic skipwatch / suspects tracking (with full original URLs & gate samples)
    if (transferred > 0) {
      sub.skip_rounds = 0;
      sub.miss_rounds = 0;
      this.suspects = this.suspects.filter((sp) => sp.sub_id !== sub.id);
    } else if (sub.status === 'active') {
      if (skippedByRuleCount > 0 && autoCandidates.length === 0) {
        sub.skip_rounds = (sub.skip_rounds || 0) + 1;
        if (sub.skip_rounds >= 2) {
          this.upsertSuspect(
            sub,
            'skip',
            sub.skip_rounds,
            `连续 ${sub.skip_rounds} 轮因筛选规则跳过候选（${lastRuleSkipReason || '必含词/排除词偏严'}）`,
            lastRuleSkipNote || displayTitle,
            ruleSkipSamples
          );
        }
      } else if (
        mergedItems.length > 0 &&
        autoCandidates.length === 0 &&
        pendingCandidates.length === 0 &&
        skippedByLib === 0
      ) {
        sub.miss_rounds = (sub.miss_rounds || 0) + 1;
        if (sub.miss_rounds >= 3) {
          this.upsertSuspect(
            sub,
            'miss',
            sub.miss_rounds,
            `连续 ${sub.miss_rounds} 轮 PanSou 检出资源但均未达到匹配阈值（建议补充别名或标题纠偏）`,
            lastMissNote || mergedItems[0]?.note || displayTitle,
            missSamples
          );
        }
      }
    }

    const extraNotes: string[] = [];
    if (queriedKeywords.length > 1) extraNotes.push(`多译名搜源「${queriedKeywords.join(' / ')}」`);
    if (upgradedCount > 0) extraNotes.push(`含洗版 ${upgradedCount} 条`);
    if (skippedByLib > 0) extraNotes.push(`Emby 去重跳过 ${skippedByLib} 条`);
    if (droppedDeadPending > 0) extraNotes.push(`验活拦截死链 ${droppedDeadPending} 条`);
    const suffix = extraNotes.length > 0 ? `（${extraNotes.join('，')}）` : '';
    const msg = `《${displayTitle}》PanSou 检出 ${mergedItems.length} 条，按画质/115 优选后自动归档 ${transferred} 条，待确认 ${queuedPending} 条${suffix}`;
    this.addLog('INFO', '单条轮询', msg);
    this.persist();
    return { ok: true, msg };
  }

  private upsertSuspect(
    sub: Subscription,
    kind: 'skip' | 'miss',
    rounds: number,
    reason: string,
    lastNote: string,
    samples?: SuspectCandidateSample[]
  ): void {
    const existing = this.suspects.find((s) => s.sub_id === sub.id);
    const now = nowSec();
    const topSample = samples && samples.length > 0 ? samples[0] : undefined;
    if (existing) {
      existing.kind = kind;
      existing.rounds = rounds;
      existing.reason = reason;
      existing.last_note = lastNote;
      if (topSample) {
        existing.last_url = topSample.url;
        existing.last_pw = topSample.pw;
        existing.last_cloud = topSample.cloud;
        existing.last_score = topSample.score;
        existing.last_gate_detail = topSample.failed_detail || topSample.failed_gate;
      }
      if (samples && samples.length > 0) {
        existing.samples = samples.slice(0, 8);
      }
      existing.updated_at = now;
      return;
    }
    const maxId = this.suspects.reduce((m, x) => (x.id > m ? x.id : m), 10);
    this.suspects.unshift({
      id: maxId + 1,
      sub_id: sub.id,
      title: sub.official || sub.title,
      year: sub.year,
      media_type: sub.media_type,
      poster: sub.poster,
      kind,
      rounds,
      reason,
      last_note: lastNote,
      last_url: topSample?.url,
      last_pw: topSample?.pw,
      last_cloud: topSample?.cloud,
      last_score: topSample?.score,
      last_gate_detail: topSample?.failed_detail || topSample?.failed_gate,
      samples: samples && samples.length > 0 ? samples.slice(0, 8) : undefined,
      updated_at: now,
    });
  }

  /**
   * Returns waiting pending items with automatic dead-link hint detection on legacy bad URLs
   * (e.g., non-share URLs like themoviedb.org or items whose reason already says 链接已失效).
   */
  getPendingWaitItems(): PendingItem[] {
    return this.pending
      .filter((p) => p.state === 'wait')
      .map((p) => {
        if (!p.link_status) {
          if (p.from_staging) {
            return { ...p, link_status: 'ok' as const, link_check_msg: '已保留在 115 暂存目录' };
          }
          if (!isValidCloudShareUrl(p.url) || /链接已失效|分享已取消|已过期/.test(p.reason || '')) {
            return {
              ...p,
              link_status: 'dead' as const,
              link_check_msg: !isValidCloudShareUrl(p.url)
                ? '非有效 115/阿里云盘分享链接'
                : '原记录标记链接已失效',
            };
          }
        }
        return p;
      });
  }

  getPendingHistoryItems(limit = 150): PendingItem[] {
    return this.pending
      .filter((p) => p.state !== 'wait')
      .sort((a, b) => (b.reviewed_at || b.created_at || 0) - (a.reviewed_at || a.created_at || 0))
      .slice(0, Math.max(10, Math.min(300, limit)));
  }

  /**
   * Read-only inspection of any 115 / Aliyun Drive share link:
   * reads the real share title, lists internal videos (reusing Aliyun cache),
   * and groups them into distinct movie/TV work buckets.
   */
  async inspectShareContentsReal(params: {
    cloud: '115' | 'aliyun';
    url: string;
    pw?: string;
    note?: string;
    forceRefresh?: boolean;
  }): Promise<{
    ok: boolean;
    shareTitle: string;
    files: PendingStagedFileRef[];
    buckets: ReturnType<typeof extractShareWorkBuckets>['buckets'];
    isMultiWorkBundle: boolean;
    truncatedFolderIds?: string[];
    reusedProbe?: 'full' | 'shallow';
    error?: string;
  }> {
    const customRules = parseWordsReplaceText(this.wordsReplaceText).rows;

    // 1. Reuse ephemeral share-probe cache first (populated by liveness probe or recent scan)
    if (!params.forceRefresh) {
      const cached = getShareProbeSnapshot(params.cloud, params.url);
      if (cached) {
        if (cached.depth === 'full' && cached.buckets) {
          return {
            ok: true,
            shareTitle: cached.shareTitle,
            files: cached.files,
            buckets: cached.buckets,
            isMultiWorkBundle: Boolean(cached.isMultiWorkBundle),
            truncatedFolderIds: cached.truncatedFolderIds,
            reusedProbe: 'full',
          };
        }
        // Flat share with no subdirectories and not truncated: liveness probe ALREADY captured every file!
        if (cached.depth === 'shallow' && !cached.hasSubdirs && !cached.truncated && cached.files.length > 0) {
          const grouped = extractShareWorkBuckets({
            entries: cached.files.map((f) => ({
              id: f.fid,
              relFolders: f.relFolders || [],
              fileName: f.name,
            })),
            shareTitle: cached.shareTitle,
            shareNote: params.note,
            customReplaceRules: customRules,
          });
          putFullShareProbeSnapshot({
            cloud: params.cloud,
            url: params.url,
            shareTitle: cached.shareTitle,
            files: cached.files,
            buckets: grouped.buckets,
            isMultiWorkBundle: grouped.isMultiWorkBundle,
          });
          return {
            ok: true,
            shareTitle: cached.shareTitle,
            files: cached.files,
            buckets: grouped.buckets,
            isMultiWorkBundle: grouped.isMultiWorkBundle,
            reusedProbe: 'shallow',
          };
        }
      }
    }

    if (params.cloud === 'aliyun') {
      const aliRes = await inspectAliShareReal({
        shareUrl: params.url,
        sharePw: params.pw,
        maxFiles: 2000,
        maxDepth: 4,
        maxPagesPerDir: 1,
      });
      if (!aliRes.ok) {
        return {
          ok: false,
          shareTitle: aliRes.shareTitle || '',
          files: [],
          buckets: [],
          isMultiWorkBundle: false,
          error: aliRes.error || '读取阿里云盘分享目录失败',
        };
      }
      const stagedFiles: PendingStagedFileRef[] = aliRes.files.map((f) => ({
        fid: f.fileId,
        cid: f.parentFileId || 'root',
        name: f.name,
        size: Number(f.size || 0),
        sha1: f.sha1 || undefined,
        parentHint: f.parentHint || f.relFolders.join(' ') || undefined,
        relFolders: f.relFolders,
        isSubtitle: false,
      }));
      const grouped = extractShareWorkBuckets({
        entries: aliRes.files.map((f) => ({
          id: f.fileId,
          relFolders: f.relFolders,
          fileName: f.name,
        })),
        shareTitle: aliRes.shareTitle,
        shareNote: params.note,
        customReplaceRules: customRules,
      });
      putFullShareProbeSnapshot({
        cloud: 'aliyun',
        url: params.url,
        shareTitle: aliRes.shareTitle,
        files: stagedFiles,
        buckets: grouped.buckets,
        isMultiWorkBundle: grouped.isMultiWorkBundle,
        truncatedFolderIds: aliRes.truncatedFolderIds,
      });
      return {
        ok: true,
        shareTitle: aliRes.shareTitle,
        files: stagedFiles,
        buckets: grouped.buckets,
        isMultiWorkBundle: grouped.isMultiWorkBundle,
        truncatedFolderIds: aliRes.truncatedFolderIds,
      };
    }

    const p115Res = await inspect115ShareReal({
      shareUrl: params.url,
      sharePw: params.pw,
      cookie115: this.secrets.cookie115,
      maxFiles: 400,
      maxDepth: 3,
    });
    if (!p115Res.ok) {
      return {
        ok: false,
        shareTitle: p115Res.shareTitle || '',
        files: [],
        buckets: [],
        isMultiWorkBundle: false,
        error: p115Res.error || '读取 115 分享目录失败',
      };
    }
    const stagedFiles: PendingStagedFileRef[] = p115Res.files.map((f) => ({
      fid: f.fid,
      cid: f.cid || '0',
      name: f.name,
      size: Number(f.size || 0),
      sha1: f.sha1 || undefined,
      parentHint: f.parentHint || undefined,
      relFolders: f.relFolders,
      isSubtitle: false,
    }));
    const grouped = extractShareWorkBuckets({
      entries: p115Res.files.map((f) => ({
        id: f.fid,
        relFolders: f.relFolders,
        fileName: f.name,
      })),
      shareTitle: p115Res.shareTitle,
      shareNote: params.note,
      customReplaceRules: customRules,
    });
    putFullShareProbeSnapshot({
      cloud: '115',
      url: params.url,
      shareTitle: p115Res.shareTitle,
      files: stagedFiles,
      buckets: grouped.buckets,
      isMultiWorkBundle: grouped.isMultiWorkBundle,
    });
    return {
      ok: true,
      shareTitle: p115Res.shareTitle,
      files: stagedFiles,
      buckets: grouped.buckets,
      isMultiWorkBundle: grouped.isMultiWorkBundle,
    };
  }

  /**
   * Inspects a manually-fed share link end-to-end:
   * reads internal files/folders, detects single work vs multi-work bundle,
   * and resolves canonical TMDB metadata (plus existing subscription match) for every work.
   */
  async inspectManualShareReal(params: {
    cloud?: '115' | 'aliyun';
    url: string;
    pw?: string;
    note?: string;
  }): Promise<ManualShareInspectResult> {
    const rawUrl = String(params.url || '').trim();
    const detectedCloud: '115' | 'aliyun' =
      params.cloud === 'aliyun' || /alipan\.com|aliyundrive\.com/i.test(rawUrl) ? 'aliyun' : '115';
    const pw = String(params.pw || '').trim();
    const note = String(params.note || '').trim();

    const inspected = await this.inspectShareContentsReal({
      cloud: detectedCloud,
      url: rawUrl,
      pw,
      note,
    });
    if (!inspected.ok) {
      return {
        ok: false,
        cloud: detectedCloud,
        url: rawUrl,
        pw,
        shareTitle: inspected.shareTitle || '',
        totalVideos: 0,
        totalSize: 0,
        isMultiWorkBundle: false,
        works: [],
        msg: inspected.error || '无法读取该分享链接的目录内容',
      };
    }

    const fileById = new Map(inspected.files.map((f) => [f.fid, f]));
    const customRules = parseWordsReplaceText(this.wordsReplaceText).rows;
    const tmdbKey = this.secrets.tmdb_api_key.trim();
    const works: ManualShareWorkPreview[] = [];

    const bucketsToResolve = inspected.buckets.slice(0, 24);
    for (const bucket of bucketsToResolve) {
      const bucketFiles = bucket.entryIds
        .map((id) => fileById.get(id))
        .filter((f): f is PendingStagedFileRef => Boolean(f));
      const totalSize = bucketFiles.reduce((acc, f) => acc + Number(f.size || 0), 0);

      let tmdbId: number | undefined;
      let tmdbTitle: string | undefined;
      let tmdbYear: string | undefined;
      let tmdbPoster: string | undefined;
      let tmdbGenres: string[] | undefined;
      let tmdbRegion: MediaRegion | undefined;
      let tmdbOverview: string | undefined;
      let resolvedMediaType: MediaType = bucket.mediaTypeGuess;

      if (tmdbKey && bucket.cleanedTitle.length >= 2) {
        const queryPlan = buildCompanionTmdbQueries({
          cleanedTitle: bucket.cleanedTitle,
          sourceSubTitle: inspected.shareTitle || note,
          year: bucket.year || undefined,
        });
        const queryList =
          queryPlan.queries.length > 0
            ? queryPlan.queries
            : [{ kw: bucket.cleanedTitle, year: bucket.year || undefined }];
        for (const qObj of queryList.slice(0, 3)) {
          const hit = await smartResolveTmdbCandidate({
            base: this.cfg.tmdb_base,
            apiKey: tmdbKey,
            query: qObj.kw,
            hintYear: qObj.year || bucket.year || undefined,
            preferMediaType: bucket.mediaTypeGuess,
            customReplaceRules: customRules,
            minSim: 0.62,
          });
          if (hit.item && hit.item.tmdb_id > 0) {
            tmdbId = hit.item.tmdb_id;
            tmdbTitle = hit.item.title;
            tmdbYear = hit.item.year || bucket.year;
            tmdbPoster = hit.item.poster ? wrapPosterForWebProxy(hit.item.poster, this.cfg.poster_delivery_mode) : '';
            tmdbGenres = hit.item.genres;
            tmdbRegion = hit.item.region;
            tmdbOverview = hit.item.overview;
            resolvedMediaType = hit.item.media_type;
            break;
          }
        }
      }

      const normTarget = normalizeText(tmdbTitle || bucket.cleanedTitle);
      const matchedSub = this.subs.find((s) => {
        if (tmdbId && s.tmdb_id === tmdbId && s.media_type === resolvedMediaType) return true;
        const subNorm = normalizeText(s.official || s.title);
        if (normTarget && subNorm && subNorm === normTarget && s.media_type === resolvedMediaType) return true;
        return false;
      });
      if (matchedSub && !tmdbId && matchedSub.tmdb_id > 0) {
        tmdbId = matchedSub.tmdb_id;
        tmdbTitle = matchedSub.official || matchedSub.title;
        tmdbYear = matchedSub.year || bucket.year;
        tmdbPoster = matchedSub.poster;
        tmdbGenres = matchedSub.genres;
        tmdbRegion = matchedSub.region;
        tmdbOverview = matchedSub.overview;
        resolvedMediaType = matchedSub.media_type;
      }

      works.push({
        rawFolderName: bucket.rawFolderName,
        cleanedTitle: bucket.cleanedTitle,
        year: bucket.year,
        mediaType: resolvedMediaType,
        fileCount: bucketFiles.length,
        totalSize,
        sampleFiles: bucket.sampleFiles,
        tmdbId,
        tmdbTitle,
        tmdbYear,
        tmdbPoster,
        tmdbGenres,
        tmdbRegion,
        tmdbOverview,
        matchedSubId: matchedSub?.id,
        matchedSubTitle: matchedSub ? matchedSub.official || matchedSub.title : undefined,
        stagingFiles: bucketFiles.slice(0, 200),
      });
    }

    // For single-work shares, also return top TMDB candidates so the user can manually switch if needed
    let candidates: ManualShareInspectResult['candidates'];
    const primaryWork = works.length === 1 ? works[0] : undefined;
    if (primaryWork && tmdbKey && primaryWork.cleanedTitle.length >= 2) {
      const searchRes = await searchTmdb({
        base: this.cfg.tmdb_base,
        apiKey: tmdbKey,
        kw: primaryWork.cleanedTitle,
        kind: 'multi',
      });
      if (searchRes.ok && searchRes.items.length > 0) {
        candidates = searchRes.items.slice(0, 8).map((c) => ({
          tmdb_id: c.tmdb_id,
          media_type: c.media_type,
          title: c.title,
          original_title: c.original_title,
          year: c.year,
          poster: c.poster ? wrapPosterForWebProxy(c.poster, this.cfg.poster_delivery_mode) : '',
          genres: c.genres,
          region: c.region || '其他',
          overview: c.overview,
        }));
      }
    }

    const totalSize = inspected.files.reduce((acc, f) => acc + Number(f.size || 0), 0);
    const matchedCount = works.filter((w) => Boolean(w.tmdbId)).length;
    const msg = inspected.isMultiWorkBundle
      ? `识别到多作品合集「${inspected.shareTitle || note || '网盘分享'}」：共 ${works.length} 部独立作品（已自动匹配 TMDB ${matchedCount}/${works.length} 部，共 ${inspected.files.length} 个视频）`
      : primaryWork?.tmdbTitle
        ? `已识别为《${primaryWork.tmdbTitle}${primaryWork.tmdbYear ? ` (${primaryWork.tmdbYear})` : ''}》（${primaryWork.mediaType === 'movie' ? '电影' : '剧集'} · TMDB #${primaryWork.tmdbId} · ${inspected.files.length} 个视频）`
        : `已读取 ${inspected.files.length} 个视频（片名线索：${primaryWork?.cleanedTitle || inspected.shareTitle || '未知'}），暂未自动锁定 TMDB 条目，请手动选片或绑定订阅`;

    return {
      ok: true,
      cloud: detectedCloud,
      url: rawUrl,
      pw,
      shareTitle: inspected.shareTitle,
      totalVideos: inspected.files.length,
      totalSize,
      isMultiWorkBundle: inspected.isMultiWorkBundle,
      works,
      primaryWork,
      candidates,
      msg,
    };
  }

  /**
   * Inspects a waiting PendingItem's real share directory tree to list internal videos/works,
   * and optionally splits multi-work / theatrical movie bundles (e.g. 海贼王剧场版合集)
   * into individual TMDB-matched PendingItems with prelisted files.
   */
  async inspectPendingItemReal(
    id: number,
    opts?: { splitCompanions?: boolean; actor?: 'ai' | 'user' }
  ): Promise<{
    ok: boolean;
    item?: PendingItem;
    splitCount: number;
    detectedWorks: string[];
    items: PendingItem[];
    history: PendingItem[];
    msg: string;
  }> {
    const item = this.pending.find((p) => p.id === id);
    if (!item) {
      return {
        ok: false,
        splitCount: 0,
        detectedWorks: [],
        items: this.getPendingWaitItems(),
        history: this.getPendingHistoryItems(),
        msg: '待确认条目不存在',
      };
    }
    if (item.from_staging) {
      return {
        ok: true,
        item,
        splitCount: 0,
        detectedWorks: item.detected_works || [],
        items: this.getPendingWaitItems(),
        history: this.getPendingHistoryItems(),
        msg: '该条目已位于 115 暂存目录',
      };
    }
    if (!isValidCloudShareUrl(item.url)) {
      return {
        ok: false,
        item,
        splitCount: 0,
        detectedWorks: [],
        items: this.getPendingWaitItems(),
        history: this.getPendingHistoryItems(),
        msg: '该条目链接不是有效的 115/阿里云盘分享链接',
      };
    }

    // Zero-API-call split reuse: when splitting a bundle that ALREADY persisted its complete (<300, unsampled)
    // staging_files from an earlier scan, split directly without hitting Aliyun/115 again!
    const hasCompleteSavedFiles = Boolean(
      opts?.splitCompanions &&
        item.staging_files &&
        item.staging_files.length > 0 &&
        item.staging_files.length < 300 &&
        !String(item.link_check_msg || '').includes('抽样')
    );

    let inspected: Awaited<ReturnType<CloudSubStore['inspectShareContentsReal']>>;
    if (hasCompleteSavedFiles && item.staging_files) {
      const customRules = parseWordsReplaceText(this.wordsReplaceText).rows;
      const savedFiles = item.staging_files;
      const grouped = extractShareWorkBuckets({
        entries: savedFiles.map((f) => ({
          id: f.fid,
          relFolders: f.relFolders || [],
          fileName: f.name,
        })),
        shareTitle: item.share_title || item.title,
        shareNote: item.note,
        customReplaceRules: customRules,
      });
      inspected = {
        ok: true,
        shareTitle: item.share_title || item.title,
        files: savedFiles,
        buckets: grouped.buckets,
        isMultiWorkBundle: grouped.isMultiWorkBundle,
      };
    } else {
      inspected = await this.inspectShareContentsReal({
        cloud: item.cloud,
        url: item.url,
        pw: item.pw,
        note: item.note,
      });
    }

    if (!inspected.ok) {
      return {
        ok: false,
        item,
        splitCount: 0,
        detectedWorks: [],
        items: this.getPendingWaitItems(),
        history: this.getPendingHistoryItems(),
        msg: inspected.error || '扫描分享包内部目录失败',
      };
    }

    const truncatedSet = new Set(inspected.truncatedFolderIds || []);
    const hasSampledDirs = truncatedSet.size > 0;

    item.share_title = inspected.shareTitle || item.share_title;
    item.staging_files = inspected.files.slice(0, 300);
    item.detected_works = inspected.buckets.map((b) =>
      b.year && !b.rawFolderName.includes(b.year) ? `${b.rawFolderName} (${b.year})` : b.rawFolderName
    );
    item.link_status = 'ok';
    item.link_check_msg = inspected.isMultiWorkBundle
      ? hasSampledDirs
        ? `分享有效 · 包内含 ${inspected.buckets.length} 部作品 / 已抽样 ${inspected.files.length} 个视频（转存时自动拉全集）`
        : `分享有效 · 包内含 ${inspected.buckets.length} 部作品 / ${inspected.files.length} 个视频`
      : hasSampledDirs
        ? `分享有效 · 已抽样 ${inspected.files.length} 个视频（转存时自动拉全集）`
        : `分享有效 · 共 ${inspected.files.length} 个视频`;
    item.link_checked_at = nowSec();

    let splitCount = 0;
    if (opts?.splitCompanions && inspected.buckets.length >= 2) {
      const fileById = new Map(inspected.files.map((f) => [f.fid, f]));
      const discovered: DiscoveredSeriesCandidate[] = inspected.buckets.map((b) => {
        const groupFiles = b.entryIds
          .map((fid) => fileById.get(fid))
          .filter((f): f is PendingStagedFileRef => Boolean(f));
        // If this bucket came from a sampled mega-folder (e.g. 1-1100), omit prelisted stagingFiles so confirming
        // transfer crawls the complete episode set instead of stopping at the 100-item preview sample!
        const bucketIsSampled = groupFiles.some((f) => Boolean(f.cid && truncatedSet.has(f.cid)));
        return {
          rawFolderName: b.rawFolderName,
          cleanedTitle: b.cleanedTitle,
          year: b.year || undefined,
          mediaTypeGuess: b.mediaTypeGuess,
          fileCount: groupFiles.length,
          relationReason: `从合集分享包「${inspected.shareTitle || item.note}」拆分识别（原关联：${item.title}）`,
          sourceSubId: item.sub_id || 0,
          sourceSubTitle: item.title,
          cloud: item.cloud,
          shareUrl: item.url,
          sharePw: item.pw,
          fromStaging: false,
          stagingFiles: bucketIsSampled ? undefined : groupFiles.slice(0, 200),
        };
      });
      splitCount = await this.handleDiscoveredCompanionSeries(discovered, { allowExistingSubs: true });
      if (splitCount > 0) {
        item.state = 'done';
        item.staging_files = undefined;
        item.reviewed_by = opts.actor || 'user';
        item.reviewed_at = nowSec();
        if (opts.actor === 'ai') item.ai_decision = 'split_bundle';
        item.ai_verdict = `${opts.actor === 'ai' ? 'AI' : '人工'}识别为多作品合集，已拆分为 ${splitCount} 个独立待确认条目（共检出 ${inspected.buckets.length} 部）`;
        discardShareProbeSnapshot(item.cloud, item.url);
      }
    }

    const msg =
      splitCount > 0
        ? `已将「${inspected.shareTitle || item.title}」拆分为 ${splitCount} 个独立作品条目进入待确认队列（含已有订阅与洗版候选，均已完成 TMDB 识别与文件清单记录）`
        : opts?.splitCompanions && inspected.buckets.length >= 2
          ? `包内共检出 ${inspected.buckets.length} 部作品，但均已在订阅库中且现有画质不低于当前分享源（或已暂停洗版），无需重复入队`
          : inspected.isMultiWorkBundle
            ? `已扫描包内目录：发现 ${inspected.buckets.length} 部独立作品（${hasSampledDirs ? '已抽样 ' : '共 '}${inspected.files.length} 个视频），可点击「拆分包内作品」逐部确认`
            : `已扫描包内目录：${hasSampledDirs ? '已抽样 ' : '共 '}${inspected.files.length} 个视频`;
    this.addLog('INFO', '待确认扫包', `[#${item.id} ${item.title}] ${msg}`);
    this.persist();
    return {
      ok: true,
      item,
      splitCount,
      detectedWorks: item.detected_works || [],
      items: this.getPendingWaitItems(),
      history: this.getPendingHistoryItems(),
      msg,
    };
  }

  /**
   * Runs high-priority live link verification on waiting pending items (single or batch),
   * optionally pruning confirmed dead links automatically.
   */
  async checkPendingLinksReal(opts?: {
    id?: number;
    force?: boolean;
    autoPruneDead?: boolean;
  }): Promise<{
    ok: boolean;
    checked: number;
    alive: number;
    dead: number;
    unknown: number;
    pruned: number;
    items: PendingItem[];
    history: PendingItem[];
    msg: string;
  }> {
    return runWith115Priority('high', async () => {
      const targets = this.pending.filter((p) => {
        if (p.state !== 'wait') return false;
        if (opts?.id && p.id !== opts.id) return false;
        return true;
      });

      let checked = 0;
      let alive = 0;
      let dead = 0;
      let unknown = 0;
      let pruned = 0;
      const now = nowSec();

      for (const item of targets) {
        // Reuse recent check (< 5 min) unless force=true
        if (
          !opts?.force &&
          item.link_checked_at &&
          now - item.link_checked_at < 300 &&
          item.link_status &&
          item.link_status !== 'unknown'
        ) {
          if (item.link_status === 'ok') alive += 1;
          else if (item.link_status === 'dead') dead += 1;
          continue;
        }

        if (item.from_staging) {
          item.link_status = 'ok';
          item.link_check_msg = '已保留在 115 暂存目录';
          item.link_checked_at = now;
          checked += 1;
          alive += 1;
          continue;
        }

        const chk = await verifyShareLinkAliveReal({
          url: item.url,
          pw: item.pw,
          cloud: item.cloud,
          cookie115: this.secrets.cookie115,
          pansouUrl: this.cfg.pansou_url,
        });
        item.link_status = chk.status;
        item.link_check_msg = chk.msg;
        item.link_checked_at = nowSec();
        if (chk.shareTitle) item.share_title = chk.shareTitle;
        checked += 1;
        if (chk.status === 'ok') alive += 1;
        else if (chk.status === 'dead') dead += 1;
        else unknown += 1;
      }

      const autoPruneDead = opts?.autoPruneDead !== false;
      if (autoPruneDead) {
        for (const item of targets) {
          const isBadUrl = !item.from_staging && !isValidCloudShareUrl(item.url);
          if (item.state === 'wait' && (item.link_status === 'dead' || isBadUrl)) {
            item.state = 'ignored';
            item.reviewed_by = 'dead_link';
            item.reviewed_at = nowSec();
            pruned += 1;
          }
        }
      }

      const msg =
        pruned > 0
          ? `验活完成：共检测 ${checked} 条，有效 ${alive} 条，已自动剔除失效死链 ${pruned} 条`
          : `验活完成：共检测 ${checked} 条，有效 ${alive} 条，已失效 ${dead} 条，未知 ${unknown} 条`;
      this.addLog('INFO', '待确认验活', msg);
      this.persist();
      return {
        ok: true,
        checked,
        alive,
        dead,
        unknown,
        pruned,
        items: this.getPendingWaitItems(),
        history: this.getPendingHistoryItems(),
        msg,
      };
    });
  }

  pruneDeadPendingReal(): { ok: boolean; pruned: number; items: PendingItem[]; history: PendingItem[]; msg: string } {
    let pruned = 0;
    for (const p of this.pending) {
      if (p.state !== 'wait') continue;
      const isBadUrl = !p.from_staging && !isValidCloudShareUrl(p.url);
      const isDead =
        p.link_status === 'dead' || isBadUrl || /链接已失效|分享已取消|已过期/.test(p.reason || '');
      if (isDead) {
        p.state = 'ignored';
        p.reviewed_by = 'dead_link';
        p.reviewed_at = nowSec();
        pruned += 1;
      }
    }
    const msg = pruned > 0 ? `已清理 ${pruned} 条失效死链/无效来源` : '当前队列没有已确认的死链';
    if (pruned > 0) {
      this.addLog('INFO', '待确认清理死链', msg);
      this.persist();
    }
    return { ok: true, pruned, items: this.getPendingWaitItems(), history: this.getPendingHistoryItems(), msg };
  }

  /**
   * Returns enriched SuspectItems with current subscription rule snapshots and
   * fallback candidate samples recovered from recent FoundRecords for pre-existing suspects.
   */
  getEnrichedSuspects(): SuspectItem[] {
    return this.suspects.map((sp) => {
      const sub = this.subs.find((s) => s.id === sp.sub_id);
      const sub_rules = sub
        ? {
            alias: sub.alias || '',
            include_words: sub.include_words || '',
            exclude_words: sub.exclude_words || '',
            year_strict: Boolean(sub.year_strict),
            have_eps: sub.have_eps,
            total_eps: sub.total_eps,
            last_poll_at: sub.last_poll_at,
          }
        : undefined;

      let samples = sp.samples && sp.samples.length > 0 ? sp.samples : [];
      if (samples.length === 0) {
        const relatedFound = this.found
          .filter((f) => f.sub_id === sp.sub_id && !f.transferred)
          .slice(0, 6);
        const relatedPending = this.pending
          .filter((p) => p.sub_id === sp.sub_id)
          .slice(0, 4);
        const combined: SuspectCandidateSample[] = [];
        for (const f of relatedFound) {
          combined.push({
            cloud: f.cloud,
            url: f.url,
            pw: f.pw,
            note: f.note,
            score: f.score,
            failed_gate: f.matched ? '转存未完成' : '规则跳过',
            failed_detail: f.msg,
          });
        }
        for (const p of relatedPending) {
          if (!combined.some((x) => x.url === p.url)) {
            combined.push({
              cloud: p.cloud,
              url: p.url,
              pw: p.pw,
              note: p.note,
              valid: p.link_status,
              score: p.score,
              failed_gate: '待确认擦边',
              failed_detail: p.reason,
            });
          }
        }
        samples = combined;
      }

      const first = samples[0];
      return {
        ...sp,
        last_url: sp.last_url || first?.url,
        last_pw: sp.last_pw || first?.pw,
        last_cloud: sp.last_cloud || first?.cloud,
        last_score: sp.last_score ?? first?.score,
        last_gate_detail: sp.last_gate_detail || first?.failed_detail,
        samples,
        sub_rules,
      };
    });
  }

  runSkipWatchReal(): { ok: boolean; count: number; msg: string } {
    const activeIds = new Set(this.subs.filter((s) => s.status === 'active').map((s) => s.id));
    // Prune suspects whose subscription was deleted, paused, or completed
    this.suspects = this.suspects.filter((sp) => activeIds.has(sp.sub_id));

    for (const sub of this.subs) {
      if (sub.status !== 'active') continue;
      if ((sub.skip_rounds || 0) >= 2) {
        this.upsertSuspect(
          sub,
          'skip',
          sub.skip_rounds || 2,
          `连续 ${sub.skip_rounds} 轮因必含词/排除词/年份规则跳过候选资源`,
          sub.alias || sub.official || sub.title
        );
      } else if ((sub.miss_rounds || 0) >= 3) {
        this.upsertSuspect(
          sub,
          'miss',
          sub.miss_rounds || 3,
          `连续 ${sub.miss_rounds} 轮搜源未达到匹配阈值，建议检查别名或标题纠偏表`,
          sub.official || sub.title
        );
      }
    }

    const count = this.suspects.length;
    const msg =
      count > 0
        ? `跳过错漏巡检完成：当前共有 ${count} 条疑似误判订阅待复核`
        : '跳过错漏巡检完成：所有追更中订阅规则命中正常，无疑似误判';
    const job = this.jobs.find((j) => j.key === 'skipwatch');
    if (job) {
      job.last_run_at = nowSec();
      job.last_status = count > 0 ? 'warn' : 'ok';
      job.last_summary = msg;
    }
    this.addLog(count > 0 ? 'WARN' : 'INFO', '跳过错漏', msg);
    this.persist();
    return { ok: true, count, msg };
  }

  async clean115ExpiredStagingNow(): Promise<{
    ok: boolean;
    removed: number;
    skippedProtected: number;
    msg: string;
  }> {
    if (!this.secrets.cookie115.trim()) {
      return { ok: true, removed: 0, skippedProtected: 0, msg: '未登录 115 网盘，跳过暂存过期清理' };
    }
    const protectedNames: string[] = [];
    for (const p of this.pending) {
      if (p.state === 'wait' && p.from_staging) {
        if (p.title) protectedNames.push(p.title);
        const rawMatch = p.note.match(/【同系列发现】([^（(]+)/);
        if (rawMatch?.[1]) protectedNames.push(rawMatch[1].trim());
      }
    }
    const res = await clean115ExpiredStagingReal(
      this.secrets.cookie115,
      this.cfg.cdir_cid || '0',
      this.cfg.clean_115_days || 7,
      protectedNames
    );
    this.addLog(res.ok ? 'INFO' : 'WARN', '115暂存过期清理', res.msg);
    this.persist();
    return res;
  }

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

  syncEmbyLibrary(): { items: number; files: number } {
    const t = nowSec();
    const subsSnapshot = this.subs.slice();
    let reopenedCount = 0;
    for (const sub of subsSnapshot) {
      const lib =
        this.library.find((l) => l.tmdb_id && l.tmdb_id === sub.tmdb_id) ||
        this.library.find((l) => l.title.toLowerCase() === (sub.official || sub.title).toLowerCase());
      const effTotal = sub.media_type === 'movie' ? Math.max(1, sub.total_eps) : sub.total_eps;
      const localReal = this.getRealLocalArchivedCounts(sub);
      if (localReal) {
        sub.have_eps = localReal.regularCount;
        sub.special_eps = localReal.specialCount;
        sub.missing_eps = effTotal > 0 ? Math.max(0, effTotal - sub.have_eps) : 0;
        if (lib) {
          lib.have_eps = localReal.regularCount;
          lib.special_eps = localReal.specialCount;
          lib.updated_at = t;
        }
      } else if (lib) {
        sub.have_eps = lib.have_eps;
        sub.missing_eps = effTotal > 0 ? Math.max(0, effTotal - lib.have_eps) : 0;
        sub.special_eps = lib.special_eps;
        lib.updated_at = t;
      } else {
        sub.have_eps = 0;
        sub.special_eps = 0;
        sub.missing_eps = effTotal > 0 ? effTotal : 1;
      }
      const pol = this.applyCompletionPolicy(sub);
      if (pol.reopened) reopenedCount += 1;
    }
    const files = this.getLibraryFileTotal();
    const reopenNote =
      reopenedCount > 0 ? `（其中 ${reopenedCount} 个已完成订阅已恢复为追更中）` : '';
    this.addLog(
      'INFO',
      'Emby库读取',
      `已对齐媒体库索引：${this.library.length} 部影视作品（${files} 个媒体文件）${reopenNote}`
    );
    this.persist();
    return { items: this.library.length, files };
  }

  private getShanghaiDateYmd(): string {
    try {
      const parts = new Intl.DateTimeFormat('en-CA', {
        timeZone: 'Asia/Shanghai',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
      }).formatToParts(new Date());
      const y = parts.find((p) => p.type === 'year')?.value || '';
      const m = parts.find((p) => p.type === 'month')?.value || '';
      const d = parts.find((p) => p.type === 'day')?.value || '';
      if (y && m && d) return `${y}-${m}-${d}`;
    } catch {
      // fallback
    }
    return new Date().toISOString().slice(0, 10);
  }

  async checkin115Now(): Promise<{
    ok: boolean;
    alreadyChecked?: boolean;
    points?: number;
    continuousDays?: number;
    msg: string;
  }> {
    const res = await checkin115Real(this.secrets.cookie115, this.cfg.p115_login_app);
    const today = this.getShanghaiDateYmd();
    this.cfg.checkin_115_last_msg = res.msg;
    if (res.ok) {
      this.cfg.checkin_115_last_date = today;
    }

    const job = this.jobs.find((j) => j.key === 'checkin_115');
    if (job) {
      job.last_run_at = nowSec();
      job.last_status = res.ok ? 'ok' : 'warn';
      job.last_summary = res.msg;
      job.interval_label = `每日 ${this.cfg.checkin_115_at || '08:30'}`;
      job.enabled = Boolean(this.cfg.checkin_115_enable);
    }

    this.addLog(res.ok ? 'INFO' : 'WARN', '115每日签到', res.msg);

    if (
      res.ok &&
      !res.alreadyChecked &&
      this.cfg.wecom_corpid &&
      this.secrets.wecom_secret
    ) {
      await this.sendWecomNotice({
        kind: 'checkin',
        badge: '115 签到',
        title: `115 每日签到成功 (${today})`,
        subtitle: res.msg,
        jumpUrl: this.cfg.public_url,
        btnText: '看面板',
        fields: [
          { label: '签到结果', value: res.msg, icon: '✅', highlight: true },
          ...(res.continuousDays
            ? [{ label: '连续签到', value: `已连续 ${res.continuousDays} 天`, icon: '🔥' }]
            : []),
        ],
        footer: `${new Date().toLocaleString('zh-CN', { hour12: false })} · CloudSub`,
      });
    }

    this.persist();
    return res;
  }

  async merge115DuplicateFolders(): Promise<{
    ok: boolean;
    mergedFolders: number;
    movedItems: number;
    renamedOrphans: number;
    msg: string;
  }> {
    if (!this.secrets.cookie115.trim()) {
      const msg = '未登录 115 网盘，请先在「网盘与分类路径」扫码登录后再执行重复目录合并';
      this.addLog('WARN', '合并重复目录', msg);
      this.persist();
      return { ok: false, mergedFolders: 0, movedItems: 0, renamedOrphans: 0, msg };
    }

    const res = await merge115DuplicateFoldersReal(
      this.secrets.cookie115,
      this.cfg.library_root_cid || '0'
    );
    this.addLog(res.ok ? 'INFO' : 'WARN', '合并重复目录', res.msg);

    if (res.ok && (res.mergedFolders > 0 || res.renamedOrphans > 0)) {
      if (this.cfg.strm_enable) {
        await this.syncStrmLibraryReal({ mode: 'cloud' });
      } else if (this.cfg.emby_auto_refresh && this.cfg.emby_url && this.secrets.emby_api_key) {
        await triggerEmbyRefreshReal({
          embyUrl: this.cfg.emby_url,
          apiKey: this.secrets.emby_api_key,
        });
      }
    }

    this.persist();
    return res;
  }

  async archiveStaging115(dry: boolean, opts?: { auto?: boolean }) {
    const isAuto = Boolean(opts?.auto);
    const stagingCid = String(this.cfg.cdir_cid || '').trim();
    const libRootCid = String(this.cfg.library_root_cid || '').trim();

    if (isAuto) {
      if (!this.secrets.cookie115.trim()) {
        return {
          ok: true,
          dry,
          scannedVideos: 0,
          matchedCount: 0,
          archivedCount: 0,
          unmatchedCount: 0,
          strmGenerated: 0,
          junkCleaned: 0,
          renamedFiles: [] as Array<{ oldName: string; newName: string }>,
          archivedTitles: [] as string[],
          preview: [] as Array<{ fileName: string; targetPath: string; finalName: string; matchedBy: string }>,
          msg: '未登录 115 网盘，跳过中转自动整理',
        };
      }
      if (!stagingCid || stagingCid === '0' || (libRootCid && stagingCid === libRootCid)) {
        return {
          ok: true,
          dry,
          scannedVideos: 0,
          matchedCount: 0,
          archivedCount: 0,
          unmatchedCount: 0,
          strmGenerated: 0,
          junkCleaned: 0,
          renamedFiles: [] as Array<{ oldName: string; newName: string }>,
          archivedTitles: [] as string[],
          preview: [] as Array<{ fileName: string; targetPath: string; finalName: string; matchedBy: string }>,
          msg: '未配置独立 115 中转暂存目录（不可为根目录或与媒体库根目录相同），已跳过自动整理',
        };
      }
      if (hasActive115Receive()) {
        return {
          ok: true,
          dry,
          scannedVideos: 0,
          matchedCount: 0,
          archivedCount: 0,
          unmatchedCount: 0,
          strmGenerated: 0,
          junkCleaned: 0,
          renamedFiles: [] as Array<{ oldName: string; newName: string }>,
          archivedTitles: [] as string[],
          preview: [] as Array<{ fileName: string; targetPath: string; finalName: string; matchedBy: string }>,
          msg: '115 正在执行分享转存，已礼让跳过本次中转自动整理',
        };
      }
    }

    const protectedFolderNames: string[] = [];
    for (const p of this.pending) {
      if (p.state === 'wait' && p.from_staging) {
        if (p.title) protectedFolderNames.push(p.title);
        const rawMatch = p.note.match(/【同系列发现】([^（(]+)/);
        if (rawMatch?.[1]) protectedFolderNames.push(rawMatch[1].trim());
      }
    }

    const parsedRules = parseWordsReplaceText(this.wordsReplaceText);
    const res = await archive115StagingReal({
      cookie: this.secrets.cookie115,
      stagingCid: stagingCid || '0',
      libraryRootCid: libRootCid || '0',
      subs: this.subs,
      categoryDirs: this.cfg.category_dirs,
      tmdbBase: this.cfg.tmdb_base,
      tmdbApiKey: this.secrets.tmdb_api_key,
      customReplaceRules: parsedRules.rows,
      upgradeDeleteOld: Boolean(this.cfg.upgrade_delete_old),
      protectedFolderNames,
      skipRecentRxMinutes: isAuto ? 3 : 0,
      dry,
      strmConfig: {
        enable: this.cfg.strm_enable,
        dir: this.cfg.strm_dir,
        baseUrl: this.cfg.strm_base_url,
        secret: this.secrets.strm_secret,
      },
    });

    const quietEmptyAuto = isAuto && res.ok && res.scannedVideos === 0 && (res.junkCleaned || 0) === 0;
    if (!quietEmptyAuto) {
      this.addLog(
        res.ok ? 'INFO' : 'WARN',
        dry ? '存量归档演练' : isAuto ? '中转自动整理' : '存量分类归档',
        res.msg
      );
    }

    if (!dry && res.ok && res.archivedCount > 0) {
      let embyRefreshed = false;
      if (this.cfg.emby_auto_refresh && this.cfg.emby_url && this.secrets.emby_api_key) {
        const embyRes = await triggerEmbyRefreshReal({
          embyUrl: this.cfg.emby_url,
          apiKey: this.secrets.emby_api_key,
        });
        embyRefreshed = Boolean(embyRes.ok);
      }

      if (this.cfg.wecom_corpid && this.secrets.wecom_secret) {
        const titleList = (res.archivedTitles || []).slice(0, 4);
        const titleLabel =
          titleList.length > 0
            ? titleList.map((t) => `《${t}》`).join('、') +
              ((res.archivedTitles || []).length > 4 ? ` 等 ${res.archivedTitles.length} 部` : '')
            : `${res.archivedCount} 个视频`;
        const hasSeriesPattern = (res.renamedFiles || []).some((f) => /S\d{2}E\d{2,4}/i.test(f.newName));
        const epInfo = summarizeArchivedEpisodes({
          mediaType: hasSeriesPattern ? 'tv' : 'movie',
          renamedFiles: res.renamedFiles || [],
        });
        const epLabel = epInfo.count > 0 ? epInfo.summary : `共 ${res.archivedCount} 个视频`;
        const fields: Array<{ label: string; value: string; icon?: string; highlight?: boolean }> = [
          { label: '归档作品', value: titleLabel, icon: '🎬', highlight: true },
          { label: '本次入库', value: epLabel, icon: '🎞️', highlight: true },
        ];
        if (res.strmGenerated > 0) {
          fields.push({ label: 'STRM 生成', value: `${res.strmGenerated} 个 302 播放入口`, icon: '⚡' });
        }
        if ((res.junkCleaned || 0) > 0) {
          fields.push({ label: '顺带清理', value: `移出残留刮削文件 ${res.junkCleaned} 项`, icon: '🧹' });
        }
        if (embyRefreshed) {
          fields.push({ label: 'Emby 刷新', value: '已触发媒体库刷新', icon: '📺' });
        }
        void this.sendWecomNotice({
          kind: 'archive',
          badge: isAuto ? '中转自动整理' : '存量归档',
          title: `中转目录自动归档 ${res.archivedCount} 个视频`,
          subtitle: `${titleLabel} · ${epLabel}`,
          jumpUrl: this.cfg.public_url,
          btnText: '查看入库记录',
          fields,
          detailItems: epInfo.items,
          footer: `${new Date().toLocaleString('zh-CN', { hour12: false })} · CloudSub`,
        });
      }
    }

    this.persist();
    return res;
  }

  async archivePendingStagingItem115(item: PendingItem, sub: Subscription) {
    const stagingCid = String(this.cfg.cdir_cid || '').trim();
    const libRootCid = String(this.cfg.library_root_cid || '').trim();
    const parsedRules = parseWordsReplaceText(this.wordsReplaceText);
    const rawMatch = item.note.match(/【同系列发现】([^（(]+)/);
    const rawFolderHint = rawMatch?.[1]?.trim() || item.title;

    const res = await archivePendingStagedItem115Real({
      cookie: this.secrets.cookie115,
      stagingCid,
      libraryRootCid: libRootCid || '0',
      sub,
      categoryDirs: this.cfg.category_dirs,
      customReplaceRules: parsedRules.rows,
      upgradeDeleteOld: Boolean(this.cfg.upgrade_delete_old),
      stagingFiles: item.staging_files,
      stagingFolderCids: item.staging_folder_cids,
      stagingRxCid: item.staging_rx_cid,
      rawFolderHint,
      strmConfig: {
        enable: this.cfg.strm_enable,
        dir: this.cfg.strm_dir,
        baseUrl: this.cfg.strm_base_url,
        secret: this.secrets.strm_secret,
      },
    });

    this.addLog(
      res.ok ? 'INFO' : 'WARN',
      res.usedDirectFileList ? '待确认直归档' : '待确认定向归档',
      `《${sub.official || sub.title}》：${res.msg}`
    );

    if (res.ok && res.archivedCount > 0) {
      let embyRefreshed = false;
      if (this.cfg.emby_auto_refresh && this.cfg.emby_url && this.secrets.emby_api_key) {
        const embyRes = await triggerEmbyRefreshReal({
          embyUrl: this.cfg.emby_url,
          apiKey: this.secrets.emby_api_key,
        });
        embyRefreshed = Boolean(embyRes.ok);
      }

      if (this.cfg.wecom_corpid && this.secrets.wecom_secret) {
        const title = sub.official || sub.title;
        const epInfo = summarizeArchivedEpisodes({
          mediaType: sub.media_type,
          renamedFiles: res.renamedFiles || [],
        });
        const epLabel = epInfo.count > 0 ? epInfo.summary : `共 ${res.archivedCount} 个视频`;
        const fields: Array<{ label: string; value: string; icon?: string; highlight?: boolean }> = [
          { label: '归档作品', value: `《${title}》`, icon: '🎬', highlight: true },
          { label: '本次入库', value: epLabel, icon: '🎞️', highlight: true },
        ];
        if (res.archivePath) {
          fields.push({ label: '入库路径', value: res.archivePath, icon: '📁' });
        }
        if (res.strmGenerated > 0) {
          fields.push({ label: 'STRM 生成', value: `${res.strmGenerated} 个 302 播放入口`, icon: '⚡' });
        }
        if (embyRefreshed) {
          fields.push({ label: 'Emby 刷新', value: '已触发媒体库刷新', icon: '📺' });
        }
        void this.sendWecomNotice({
          kind: 'archive',
          badge: '待确认归档',
          title: `《${title}》定向归档 ${res.archivedCount} 个视频`,
          subtitle: epLabel,
          posterUrl: sub.poster || item.poster,
          jumpUrl: this.cfg.public_url,
          btnText: '查看入库记录',
          fields,
          detailItems: epInfo.items,
          footer: `${new Date().toLocaleString('zh-CN', { hour12: false })} · CloudSub`,
        });
      }
    }

    this.persist();
    return res;
  }

  async scanLibraryRectify115(
    targetRoots?: LibraryRectifyTargetRoot[]
  ): Promise<LibraryRectifyScanResult> {
    const protectedStagingFolders: string[] = [];
    for (const p of this.pending) {
      if (p.state === 'wait' && p.from_staging) {
        if (p.title) protectedStagingFolders.push(p.title);
        const rawMatch = p.note.match(/【同系列发现】([^（(]+)/);
        if (rawMatch?.[1]) protectedStagingFolders.push(rawMatch[1].trim());
      }
    }

    const parsedRules = parseWordsReplaceText(this.wordsReplaceText);
    const res = await runWith115Priority('high', () =>
      scan115LibraryAuditReal({
        cookie: this.secrets.cookie115,
        libraryRootCid: this.cfg.library_root_cid || '0',
        libraryRootPath: this.cfg.library_root_path || '/媒体库',
        stagingCid: this.cfg.cdir_cid || '',
        stagingPath: this.cfg.cdir_path || '/中转待整理',
        targetRoots,
        subs: this.subs,
        categoryDirs: this.cfg.category_dirs,
        tmdbBase: this.cfg.tmdb_base,
        tmdbApiKey: this.secrets.tmdb_api_key,
        customReplaceRules: parsedRules.rows,
        protectedStagingFolders,
        upgradeDeleteOld: Boolean(this.cfg.upgrade_delete_old),
        shouldCancel: () => this.rectifyCancelRequested,
        onProgress: (p) => {
          const q = get115QueueStats();
          this.rectifyTask.updatedAt = nowSec();
          this.rectifyTask.stageLabel = p.stage;
          this.rectifyTask.currentPath = p.currentPath;
          this.rectifyTask.scannedDirs = p.scannedDirs;
          this.rectifyTask.scannedShows = p.scannedShows;
          this.rectifyTask.scannedVideos = p.scannedVideos;
          this.rectifyTask.foundIssues = p.foundIssues;
          this.rectifyTask.queueWaitHigh = q.highQueued;
          this.rectifyTask.queueWaitNormal = q.normalQueued;
          this.rectifyTask.backoffSec = q.backoffRemainingSec;
          if (p.event) {
            this.rectifyTask.recentEvents = [
              { ts: nowSec(), text: p.event },
              ...this.rectifyTask.recentEvents,
            ].slice(0, 8);
          }
        },
      })
    );

    const scanId = `scan_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
    const scanResult: LibraryRectifyScanResult = {
      ok: res.ok,
      scanId,
      scope: 'cloud_115',
      scannedRoots: res.scannedRoots,
      scannedDirs: res.scannedDirs,
      scannedShows: res.scannedShows,
      scannedVideos: res.scannedVideos,
      rateLimited: res.rateLimited,
      items: res.items,
      msg: res.msg,
    };
    if (res.ok) {
      this.applyRectifySubCorrections(res.subCorrections || [], '扫描矫正');

      this.rectifyScanCache.set(scanId, {
        createdAt: Date.now(),
        scope: 'cloud_115',
        items: res.items,
        plans: res.plans,
        scanResult,
      });
      this.pruneAndPersistRectifyScanCache();
    }

    this.addLog(res.ok ? 'INFO' : 'WARN', '媒体库扫描矫正', res.msg);
    this.persist();
    return scanResult;
  }

  async scanLibraryRectifyLocalStrm(): Promise<LibraryRectifyScanResult> {
    const parsedRules = parseWordsReplaceText(this.wordsReplaceText);
    const skipDirs = ['_temp'];
    const customTemp = (this.cfg.instant_temp_subdir || '').trim();
    if (customTemp && !skipDirs.includes(customTemp)) skipDirs.push(customTemp);

    const res = await scanLocalStrmAuditReal({
      strmRoot: this.cfg.strm_dir,
      strmBaseUrl: this.cfg.strm_base_url,
      strmSecret: this.secrets.strm_secret,
      skipTopDirs: skipDirs,
      subs: this.subs,
      categoryDirs: this.cfg.category_dirs,
      tmdbBase: this.cfg.tmdb_base,
      tmdbApiKey: this.secrets.tmdb_api_key,
      customReplaceRules: parsedRules.rows,
      upgradeDeleteOld: Boolean(this.cfg.upgrade_delete_old),
      shouldCancel: () => this.rectifyCancelRequested,
      onProgress: (p) => {
        this.rectifyTask.updatedAt = nowSec();
        this.rectifyTask.stageLabel = p.stage;
        this.rectifyTask.currentPath = p.currentPath;
        this.rectifyTask.scannedDirs = p.scannedDirs;
        this.rectifyTask.scannedShows = p.scannedShows;
        this.rectifyTask.scannedVideos = p.scannedVideos;
        this.rectifyTask.foundIssues = p.foundIssues;
        if (p.event) {
          this.rectifyTask.recentEvents = [
            { ts: nowSec(), text: p.event },
            ...this.rectifyTask.recentEvents,
          ].slice(0, 8);
        }
      },
    });

    const scanId = `lscan_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
    const scanResult: LibraryRectifyScanResult = {
      ok: res.ok,
      scanId,
      scope: 'local_strm',
      scannedRoots: res.scannedRoots,
      scannedDirs: res.scannedDirs,
      scannedShows: res.scannedShows,
      scannedVideos: res.scannedVideos,
      items: res.items,
      msg: res.msg,
    };
    if (res.ok) {
      this.applyRectifySubCorrections(res.subCorrections || [], '本地 STRM 核验');

      this.rectifyScanCache.set(scanId, {
        createdAt: Date.now(),
        scope: 'local_strm',
        items: res.items,
        plans: {},
        localPlans: res.plans,
        scanResult,
      });
      this.pruneAndPersistRectifyScanCache();
    }

    this.addLog(res.ok ? 'INFO' : 'WARN', '本地 STRM 核验', res.msg);
    this.persist();
    return scanResult;
  }

  private pruneAndPersistRectifyScanCache(): void {
    while (this.rectifyScanCache.size > 3) {
      const oldestKey = [...this.rectifyScanCache.entries()].sort(
        (a, b) => a[1].createdAt - b[1].createdAt
      )[0]?.[0];
      if (!oldestKey) break;
      this.rectifyScanCache.delete(oldestKey);
    }
    this.saveRectifyScanCacheToDb();
  }

  private saveRectifyScanCacheToDb(): void {
    try {
      const now = Date.now();
      const ttlMs = 12 * 3600 * 1000;
      const entries = [...this.rectifyScanCache.entries()]
        .filter(([, v]) => now - v.createdAt <= ttlMs)
        .sort((a, b) => b[1].createdAt - a[1].createdAt)
        .slice(0, 2)
        .map(([scanId, v]) => ({
          scanId,
          createdAt: v.createdAt,
          scope: v.scope,
          items: v.items,
          plans: v.plans,
          localPlans: v.localPlans,
          scanResult: v.scanResult
            ? { ...v.scanResult, items: v.items }
            : undefined,
        }));
      // Guard against oversized payloads (cap at ~4MB serialized JSON)
      let payload = entries;
      if (payload.length > 0 && JSON.stringify(payload).length > 4 * 1024 * 1024) {
        payload = payload.slice(0, 1);
      }
      if (payload.length > 0 && JSON.stringify(payload).length > 4 * 1024 * 1024) {
        return;
      }
      this.db.setKv('rectify_scan_cache_v1', payload);
    } catch {
      // non-fatal cache persistence failure
    }
  }

  private loadRectifyScanCacheFromDb(): void {
    try {
      const saved = this.db.getKv<
        Array<{
          scanId: string;
          createdAt: number;
          scope: 'cloud_115' | 'local_strm';
          items: LibraryRectifyItem[];
          plans: Record<string, LibraryRectifyExecPlan>;
          localPlans?: Record<string, LocalStrmRectifyExecPlan>;
          scanResult?: LibraryRectifyScanResult;
        }>
      >('rectify_scan_cache_v1');
      if (!Array.isArray(saved) || saved.length === 0) return;

      const now = Date.now();
      const ttlMs = 12 * 3600 * 1000;
      let droppedExpired = false;
      let newest: (typeof saved)[number] | null = null;

      for (const entry of saved) {
        if (!entry || typeof entry.scanId !== 'string' || !Array.isArray(entry.items)) {
          droppedExpired = true;
          continue;
        }
        if (now - Number(entry.createdAt || 0) > ttlMs) {
          droppedExpired = true;
          continue;
        }
        this.rectifyScanCache.set(entry.scanId, {
          createdAt: entry.createdAt,
          scope: entry.scope === 'local_strm' ? 'local_strm' : 'cloud_115',
          items: entry.items,
          plans: entry.plans || {},
          localPlans: entry.localPlans,
          scanResult: entry.scanResult,
        });
        if (!newest || entry.createdAt > newest.createdAt) {
          newest = entry;
        }
      }

      if (newest && this.rectifyTask.phase === 'idle') {
        const restoredScanResult: LibraryRectifyScanResult = newest.scanResult
          ? { ...newest.scanResult, items: newest.items }
          : {
              ok: true,
              scanId: newest.scanId,
              scope: newest.scope,
              scannedRoots: [],
              scannedDirs: 0,
              scannedShows: newest.items.length,
              scannedVideos: 0,
              items: newest.items,
              msg: `已恢复上次扫描结果（共 ${newest.items.length} 项待矫正）`,
            };
        const tsSec = Math.floor(newest.createdAt / 1000);
        this.rectifyTask = {
          ...this.rectifyTask,
          phase: 'done',
          mode: newest.scope === 'local_strm' ? 'local_strm' : 'full',
          startedAt: tsSec,
          updatedAt: tsSec,
          stageLabel: '已恢复上次扫描结果（重启保留）',
          scannedDirs: restoredScanResult.scannedDirs,
          scannedShows: restoredScanResult.scannedShows,
          scannedVideos: restoredScanResult.scannedVideos,
          foundIssues: restoredScanResult.items.length,
          scanResult: restoredScanResult,
          recentEvents: [
            {
              ts: nowSec(),
              text: `服务重启后已自动恢复最近一次扫描缓存（${restoredScanResult.items.length} 项，12 小时内有效）`,
            },
          ],
        };
      }

      if (droppedExpired) {
        this.saveRectifyScanCacheToDb();
      }
    } catch {
      // non-fatal cache load failure
    }
  }

  getLibraryRectifyTaskState(): LibraryRectifyTaskState {
    const q = get115QueueStats();
    return {
      ...this.rectifyTask,
      queueWaitHigh: q.highQueued,
      queueWaitNormal: q.normalQueued,
      backoffSec: q.backoffRemainingSec,
    };
  }

  private buildRectifyCandidatePrediction(params: {
    tmdbId: number;
    mediaType: MediaType;
    title: string;
    originalTitle?: string;
    year: string;
    genres?: string[];
    region?: MediaRegion;
    overview?: string;
    categoryOverride?: MediaCategory | '';
  }): {
    predictedCategory: MediaCategory;
    predictedCategoryFolder: string;
    predictedSubCategory: string;
    canonicalShowDir: string;
    resolvedRegion: MediaRegion;
  } {
    const resolvedRegion = inferSmartRegion({
      region: params.region || '其他',
      title: params.title,
      alias: params.originalTitle || '',
      overview: params.overview || '',
    });
    const cls = classifyMediaCategory({
      mediaType: params.mediaType,
      genres: params.genres || [],
      region: resolvedRegion,
      categoryDirs: this.cfg.category_dirs,
      categoryOverride: params.categoryOverride,
      title: params.title,
      alias: params.originalTitle || '',
      overview: params.overview || '',
    });
    const hasRealId = params.tmdbId > 0 && params.tmdbId < 9000000;
    const canonicalShowDir = sanitizeFsSegment(
      `${params.title}${params.year ? ` (${params.year})` : ''}${hasRealId ? ` {tmdb-${params.tmdbId}}` : ''}`.trim()
    );
    return {
      predictedCategory: cls.category,
      predictedCategoryFolder: cls.categoryFolder,
      predictedSubCategory: cls.subCategory,
      canonicalShowDir,
      resolvedRegion,
    };
  }

  async searchRectifyMediaCandidates(
    rawQuery: string,
    kind: 'multi' | 'tv' | 'movie' = 'multi'
  ): Promise<{ ok: boolean; items: RectifyMediaCandidate[]; msg?: string }> {
    const q = String(rawQuery || '').trim();
    const out: RectifyMediaCandidate[] = [];
    const seen = new Set<string>();

    const pushCandidate = (c: RectifyMediaCandidate) => {
      const key = `${c.media_type}:${c.tmdb_id}:${normalizeText(c.title)}:${c.year}`;
      if (seen.has(key)) return;
      seen.add(key);
      out.push(c);
    };

    // 1. Local Subscriptions first (instant, zero API cost; if empty query, return top subscriptions)
    const normQ = normalizeText(q);
    const idMatch = q.match(/^(?:#|tmdb[-:=]?)?(?:(tv|movie)[:/])?(\d{1,8})$/i);
    const directId = idMatch ? Number(idMatch[2]) : 0;
    const directTypeHint = idMatch?.[1]?.toLowerCase() as MediaType | undefined;

    for (const sub of this.subs) {
      if (kind !== 'multi' && sub.media_type !== kind) continue;
      const displayTitle = sub.official || sub.title;
      const hay = `${displayTitle} ${sub.title} ${sub.alias || ''} ${sub.year || ''} ${sub.tmdb_id}`.toLowerCase();
      const matched =
        !q ||
        (directId > 0 && sub.tmdb_id === directId) ||
        hay.includes(q.toLowerCase()) ||
        (normQ.length >= 2 && normalizeText(hay).includes(normQ));
      if (!matched) continue;
      const pred = this.buildRectifyCandidatePrediction({
        tmdbId: sub.tmdb_id,
        mediaType: sub.media_type,
        title: displayTitle,
        originalTitle: sub.alias,
        year: sub.year || '',
        genres: sub.genres,
        region: sub.region,
        overview: sub.overview,
        categoryOverride: sub.category_override,
      });
      pushCandidate({
        tmdb_id: sub.tmdb_id,
        media_type: sub.media_type,
        title: displayTitle,
        original_title: sub.alias || undefined,
        year: sub.year || '',
        poster: sub.poster ? wrapPosterForWebProxy(sub.poster) : '',
        overview: sub.overview || '',
        genres: sub.genres || [],
        region: pred.resolvedRegion,
        source: 'sub',
        subId: sub.id,
        predictedCategory: pred.predictedCategory,
        predictedCategoryFolder: pred.predictedCategoryFolder,
        predictedSubCategory: pred.predictedSubCategory,
        canonicalShowDir: pred.canonicalShowDir,
      });
      if (!q && out.length >= 16) break;
    }

    if (!q) {
      return { ok: true, items: out };
    }

    const hasTmdb = Boolean(this.secrets.tmdb_api_key.trim());

    // 2. Direct TMDB ID lookup (e.g. user types "37854" or "#37854" or "tv:37854")
    if (directId > 0 && hasTmdb) {
      const typesToCheck: MediaType[] =
        directTypeHint
          ? [directTypeHint]
          : kind === 'multi'
            ? ['tv', 'movie']
            : [kind];
      const details = await Promise.all(
        typesToCheck.map((mt) =>
          fetchTmdbDetail({
            base: this.cfg.tmdb_base || 'https://api.themoviedb.org/3',
            apiKey: this.secrets.tmdb_api_key,
            mediaType: mt,
            tmdbId: directId,
          })
        )
      );
      for (const dRes of details) {
        if (!dRes.ok || !dRes.item) continue;
        const d = dRes.item;
        const pred = this.buildRectifyCandidatePrediction({
          tmdbId: d.tmdb_id,
          mediaType: d.media_type,
          title: d.title,
          originalTitle: d.original_title,
          year: d.year,
          genres: d.genres,
          region: d.region,
          overview: d.overview,
        });
        pushCandidate({
          tmdb_id: d.tmdb_id,
          media_type: d.media_type,
          title: d.title,
          original_title: d.original_title,
          year: d.year,
          poster: d.poster ? wrapPosterForWebProxy(d.poster) : '',
          overview: d.overview,
          genres: d.genres || [],
          region: pred.resolvedRegion,
          vote: d.vote,
          source: 'tmdb',
          predictedCategory: pred.predictedCategory,
          predictedCategoryFolder: pred.predictedCategoryFolder,
          predictedSubCategory: pred.predictedSubCategory,
          canonicalShowDir: pred.canonicalShowDir,
        });
      }
    }

    // 3. Live TMDB search (authoritative IDs, genres & regions)
    if (hasTmdb && !directId) {
      const tmdbRes = await searchTmdb({
        base: this.cfg.tmdb_base || 'https://api.themoviedb.org/3',
        apiKey: this.secrets.tmdb_api_key,
        kw: q,
        kind,
      });
      if (tmdbRes.ok) {
        for (const it of tmdbRes.items.slice(0, 15)) {
          const pred = this.buildRectifyCandidatePrediction({
            tmdbId: it.tmdb_id,
            mediaType: it.media_type,
            title: it.title,
            originalTitle: it.original_title,
            year: it.year,
            genres: it.genres,
            region: it.region,
            overview: it.overview,
          });
          pushCandidate({
            tmdb_id: it.tmdb_id,
            media_type: it.media_type,
            title: it.title,
            original_title: it.original_title,
            year: it.year,
            poster: it.poster ? wrapPosterForWebProxy(it.poster) : '',
            overview: it.overview,
            genres: it.genres || [],
            region: pred.resolvedRegion,
            vote: it.vote,
            source: 'tmdb',
            predictedCategory: pred.predictedCategory,
            predictedCategoryFolder: pred.predictedCategoryFolder,
            predictedSubCategory: pred.predictedSubCategory,
            canonicalShowDir: pred.canonicalShowDir,
          });
        }
      }
    }

    // 4. Zero-key Domestic fallback (Douban / Bangumi) when TMDB key isn't configured or returned nothing
    if (!directId && (!hasTmdb || out.length < 3)) {
      const dom = await searchDomesticExternal({ kw: q, kind });
      if (dom.ok) {
        for (const it of dom.items.slice(0, 10)) {
          const pred = this.buildRectifyCandidatePrediction({
            tmdbId: it.tmdb_id,
            mediaType: it.media_type,
            title: it.title,
            originalTitle: it.original_title,
            year: it.year,
            genres: it.genres,
            region: it.region,
            overview: it.overview,
          });
          pushCandidate({
            tmdb_id: it.tmdb_id,
            media_type: it.media_type,
            title: it.title,
            original_title: it.original_title,
            year: it.year,
            poster: it.poster ? wrapPosterForWebProxy(it.poster) : '',
            overview: it.overview,
            genres: it.genres || [],
            region: pred.resolvedRegion,
            vote: it.vote,
            source: 'domestic',
            predictedCategory: pred.predictedCategory,
            predictedCategoryFolder: pred.predictedCategoryFolder,
            predictedSubCategory: pred.predictedSubCategory,
            canonicalShowDir: pred.canonicalShowDir,
          });
        }
      }
    }

    return { ok: true, items: out.slice(0, 24) };
  }

  private async resolveAuthoritativeManualMedia(params: {
    tmdbId: number;
    mediaType: MediaType;
    title?: string;
    originalTitle?: string;
    year?: string;
    genres?: string[];
    region?: MediaRegion;
    poster?: string;
    overview?: string;
  }): Promise<{
    tmdbId: number;
    mediaType: MediaType;
    title: string;
    originalTitle: string;
    year: string;
    genres: string[];
    region: MediaRegion;
    poster: string;
    overview: string;
    categoryOverride?: MediaCategory | '';
    seasonMap?: Subscription['season_map'];
    sourceLabel: string;
  }> {
    const mediaType: MediaType = params.mediaType === 'movie' ? 'movie' : 'tv';
    const tmdbId = Number(params.tmdbId || 0);
    const matchingSub =
      tmdbId > 0
        ? this.subs.find((s) => s.tmdb_id === tmdbId && s.media_type === mediaType)
        : undefined;

    let title = String(params.title || matchingSub?.official || matchingSub?.title || '').trim();
    let originalTitle = String(params.originalTitle || matchingSub?.alias || '').trim();
    let year = String(params.year || matchingSub?.year || '').trim();
    let genres =
      Array.isArray(params.genres) && params.genres.length > 0
        ? params.genres
        : matchingSub?.genres || [];
    let region: MediaRegion = params.region || matchingSub?.region || '其他';
    let poster = String(params.poster || matchingSub?.poster || '').trim();
    let overview = String(params.overview || matchingSub?.overview || '').trim();
    let seasonMap = matchingSub?.season_map;
    let sourceLabel = matchingSub
      ? `手动选片（订阅 #${matchingSub.id}）`
      : tmdbId > 0 && tmdbId < 9000000
        ? `手动选片（TMDB #${tmdbId}）`
        : '手动选片';

    if (tmdbId > 0 && tmdbId < 9000000 && this.secrets.tmdb_api_key.trim()) {
      const dRes = await fetchTmdbDetail({
        base: this.cfg.tmdb_base || 'https://api.themoviedb.org/3',
        apiKey: this.secrets.tmdb_api_key,
        mediaType,
        tmdbId,
      });
      if (dRes.ok && dRes.item) {
        const d = dRes.item;
        title = d.title || title;
        originalTitle = d.original_title || originalTitle;
        year = d.year || year;
        if (d.genres && d.genres.length > 0) genres = d.genres;
        if (d.region && d.region !== '其他') region = d.region;
        poster = d.poster || poster;
        overview = d.overview || overview;
        if (d.season_map && d.season_map.length > 0) seasonMap = d.season_map;
        sourceLabel = `手动选片（TMDB ${mediaType === 'movie' ? '电影' : '剧集'} #${tmdbId}）`;
      }
    }

    region = inferSmartRegion({ region, title, alias: originalTitle, overview });
    return {
      tmdbId,
      mediaType,
      title,
      originalTitle,
      year,
      genres,
      region,
      poster,
      overview,
      categoryOverride: matchingSub?.category_override,
      seasonMap,
      sourceLabel,
    };
  }

  async overrideLibraryRectifyItem(params: {
    scanId: string;
    itemId: string;
    tmdbId: number;
    mediaType: MediaType;
    title?: string;
    originalTitle?: string;
    year?: string;
    genres?: string[];
    region?: MediaRegion;
    poster?: string;
    overview?: string;
    seasonNumber?: number;
  }): Promise<{
    ok: boolean;
    item?: LibraryRectifyItem;
    scanResult?: LibraryRectifyScanResult;
    msg: string;
  }> {
    const scanId = String(params.scanId || '').trim();
    const itemId = String(params.itemId || '').trim();
    const cached = this.rectifyScanCache.get(scanId);
    if (!cached) {
      return { ok: false, msg: '当前扫描缓存已过期，请重新扫描后再手动选片' };
    }
    const idx = cached.items.findIndex((x) => x.id === itemId);
    if (idx < 0) {
      return { ok: false, msg: '未找到对应的待矫正条目' };
    }

    const item = cached.items[idx];
    const meta = await this.resolveAuthoritativeManualMedia(params);
    if (!meta.title) {
      return { ok: false, msg: '未能确定目标片名，请重新选择有效影片' };
    }

    const pred = this.buildRectifyCandidatePrediction({
      tmdbId: meta.tmdbId,
      mediaType: meta.mediaType,
      title: meta.title,
      originalTitle: meta.originalTitle,
      year: meta.year,
      genres: meta.genres,
      region: meta.region,
      overview: meta.overview,
      categoryOverride: meta.categoryOverride,
    });
    const seasonOverride =
      typeof params.seasonNumber === 'number' &&
      Number.isInteger(params.seasonNumber) &&
      params.seasonNumber >= 0 &&
      params.seasonNumber <= 99
        ? params.seasonNumber
        : undefined;

    const customReplaceRules = parseWordsReplaceText(this.wordsReplaceText).rows;
    const libRootSegs = splitCloudPathSegments(this.cfg.library_root_path || '/媒体库');

    const applySeasonOverrideToNaming = (
      ev: ReturnType<typeof evaluateMatchAndNaming>
    ): { seasonDir: string | null; formattedFile: string } => {
      let seasonDir = ev.season_dir;
      let formattedFile = ev.formatted_file;
      if (meta.mediaType === 'tv' && seasonOverride !== undefined) {
        const sPad = String(seasonOverride).padStart(2, '0');
        seasonDir = `Season ${sPad}`;
        if (/S\d{1,2}E\d{1,4}/i.test(formattedFile)) {
          formattedFile = formattedFile.replace(/S\d{1,2}(E\d{1,4})/i, `S${sPad}$1`);
        }
      }
      return { seasonDir, formattedFile };
    };

    const overrideBadge = {
      tmdbId: meta.tmdbId,
      mediaType: meta.mediaType,
      title: meta.title,
      originalTitle: meta.originalTitle || undefined,
      year: meta.year,
      category: pred.predictedCategory,
      subCategory: pred.predictedSubCategory,
      poster: meta.poster ? wrapPosterForWebProxy(meta.poster) : undefined,
      seasonNumber: seasonOverride,
    };

    if (cached.scope === 'local_strm') {
      const plan = cached.localPlans?.[itemId];
      if (!plan) return { ok: false, msg: '该条目没有可修改的本地执行计划' };
      const targetShowRel = [
        sanitizeFsSegment(pred.predictedCategoryFolder),
        sanitizeFsSegment(pred.predictedSubCategory),
        pred.canonicalShowDir,
      ].join('/');

      if (plan.op === 'local_move_dir' || plan.op === 'local_merge_dir') {
        cached.localPlans![itemId] = {
          op: 'local_move_dir',
          srcRelDir: plan.srcRelDir,
          dstRelDir: targetShowRel,
        };
        const updated: LibraryRectifyItem = {
          ...item,
          kind: 'misclassified_dir',
          title: `${meta.title}${meta.year ? ` (${meta.year})` : ''}`,
          targetPath: `/${targetShowRel}`,
          actionLabel: '手动指定迁移',
          reason: `已由人工指定归属「${meta.title}${meta.year ? ` (${meta.year})` : ''}」（${meta.sourceLabel}）→「${pred.predictedCategoryFolder}/${pred.predictedSubCategory}」`,
          selectedByDefault: true,
          canManualPick: true,
          manualOverride: overrideBadge,
        };
        cached.items[idx] = updated;
      } else if (
        plan.op === 'local_move_file' ||
        (plan.op === 'local_delete_files' && plan.relFiles.length === 1)
      ) {
        const srcRelFile = plan.op === 'local_move_file' ? plan.srcRelFile : plan.relFiles[0];
        const baseName = path.posix.basename(srcRelFile);
        const pseudoVideo = baseName.replace(/\.strm$/i, '.mkv');
        const ev = evaluateMatchAndNaming({
          subTitle: meta.title,
          alias: meta.originalTitle,
          subYear: meta.year,
          tmdbId: meta.tmdbId,
          mediaType: meta.mediaType,
          genres: meta.genres,
          region: meta.region,
          categoryOverride: meta.categoryOverride,
          overview: meta.overview,
          categoryDirs: this.cfg.category_dirs,
          note: pseudoVideo,
          fileNameOnly: pseudoVideo,
          seasonMap: meta.seasonMap,
          ext: 'mkv',
          customReplaceRules,
        });
        const { seasonDir, formattedFile } = applySeasonOverrideToNaming(ev);
        const dstSegs = [
          sanitizeFsSegment(pred.predictedCategoryFolder),
          sanitizeFsSegment(pred.predictedSubCategory),
          pred.canonicalShowDir,
        ];
        if (seasonDir) dstSegs.push(seasonDir);
        const rootResolved = path.resolve(this.cfg.strm_dir || path.resolve(process.cwd(), 'data', 'strm'));
        const dstStrmAbs = resolveSafeStrmPath(rootResolved, dstSegs, formattedFile);
        const dstRelFile = path.relative(rootResolved, dstStrmAbs).split(path.sep).join('/');
        cached.localPlans![itemId] = {
          op: 'local_move_file',
          srcRelFile,
          dstRelFile,
        };
        const updated: LibraryRectifyItem = {
          ...item,
          title: baseName,
          targetPath: `/${dstRelFile}`,
          actionLabel: '手动指定归档 STRM',
          reason: `已由人工指定归属「${meta.title}${meta.year ? ` (${meta.year})` : ''}」（${meta.sourceLabel}），将迁移并规范命名`,
          selectedByDefault: true,
          canManualPick: true,
          manualOverride: overrideBadge,
        };
        cached.items[idx] = updated;
      } else {
        return { ok: false, msg: '该类型条目不支持手动选片重定向' };
      }
    } else {
      const plan = cached.plans[itemId];
      if (!plan) return { ok: false, msg: '该条目没有可修改的 115 执行计划' };

      if (plan.op === 'move_or_merge_dir') {
        cached.plans[itemId] = {
          ...plan,
          targetSubCatSegments: [pred.predictedCategoryFolder, pred.predictedSubCategory],
          canonicalShowDir: pred.canonicalShowDir,
        };
        const targetPath = `/${[...libRootSegs, pred.predictedCategoryFolder, pred.predictedSubCategory, pred.canonicalShowDir].join('/')}`;
        cached.items[idx] = {
          ...item,
          kind: 'misclassified_dir',
          title: `${meta.title}${meta.year ? ` (${meta.year})` : ''}`,
          targetPath,
          actionLabel: '手动指定归档',
          reason: `已由人工指定归属「${meta.title}${meta.year ? ` (${meta.year})` : ''}」（${meta.sourceLabel}）→「${pred.predictedCategoryFolder}/${pred.predictedSubCategory}」`,
          selectedByDefault: true,
          canManualPick: true,
          manualOverride: overrideBadge,
        };
      } else if (plan.op === 'merge_dup_dir') {
        cached.plans[itemId] = {
          op: 'move_or_merge_dir',
          fid: plan.srcCid,
          parentCid: plan.parentCid,
          currentName: item.title,
          targetSubCatSegments: [pred.predictedCategoryFolder, pred.predictedSubCategory],
          canonicalShowDir: pred.canonicalShowDir,
        };
        const targetPath = `/${[...libRootSegs, pred.predictedCategoryFolder, pred.predictedSubCategory, pred.canonicalShowDir].join('/')}`;
        cached.items[idx] = {
          ...item,
          kind: 'misclassified_dir',
          title: `${meta.title}${meta.year ? ` (${meta.year})` : ''}`,
          targetPath,
          actionLabel: '手动指定归档',
          reason: `已由人工指定归属「${meta.title}${meta.year ? ` (${meta.year})` : ''}」（${meta.sourceLabel}）→「${pred.predictedCategoryFolder}/${pred.predictedSubCategory}」`,
          selectedByDefault: true,
          canManualPick: true,
          manualOverride: overrideBadge,
        };
      } else if (
        plan.op === 'route_video_to_sub' ||
        (plan.op === 'trash_files' && item.kind === 'mixed_wrong_video' && plan.parentCid)
      ) {
        const primaryFid = plan.fids[0];
        const parentCid = plan.op === 'route_video_to_sub' ? plan.parentCid : plan.parentCid!;
        const origFileName =
          plan.op === 'trash_files' && plan.primaryFileName
            ? plan.primaryFileName
            : path.posix.basename(item.currentPath) || item.title;
        const ext = origFileName.match(/(\.[A-Za-z0-9]{2,5})$/)?.[1] || '.mkv';
        const ev = evaluateMatchAndNaming({
          subTitle: meta.title,
          alias: meta.originalTitle,
          subYear: meta.year,
          tmdbId: meta.tmdbId,
          mediaType: meta.mediaType,
          genres: meta.genres,
          region: meta.region,
          categoryOverride: meta.categoryOverride,
          overview: meta.overview,
          categoryDirs: this.cfg.category_dirs,
          note: origFileName,
          fileNameOnly: origFileName,
          seasonMap: meta.seasonMap,
          ext: ext.replace(/^\./, ''),
          customReplaceRules,
        });
        const { seasonDir, formattedFile } = applySeasonOverrideToNaming(ev);
        const targetSegments = [
          pred.predictedCategoryFolder,
          pred.predictedSubCategory,
          pred.canonicalShowDir,
        ];
        if (seasonDir) targetSegments.push(seasonDir);

        const renames: Array<{ fid: string; newName: string }> = [];
        if (primaryFid && formattedFile !== origFileName) {
          renames.push({ fid: primaryFid, newName: formattedFile });
        }
        // Preserve any sibling subtitle renames when updating an existing route plan
        if (plan.op === 'route_video_to_sub' && plan.renames.length > 0) {
          const newStem = formattedFile.replace(/\.[A-Za-z0-9]{2,5}$/, '');
          for (const oldR of plan.renames) {
            if (oldR.fid === primaryFid) continue;
            const subExtMatch = oldR.newName.match(/(\.[^.]+(?:\.(?:ass|srt|ssa|sub|sup|vtt))|\.(?:ass|srt|ssa|sub|sup|vtt))$/i);
            if (subExtMatch) {
              renames.push({ fid: oldR.fid, newName: `${newStem}${subExtMatch[1]}` });
            }
          }
        }

        cached.plans[itemId] = {
          op: 'route_video_to_sub',
          fids: plan.fids,
          parentCid,
          renames,
          targetSegments,
        };
        const targetPath = `/${[...libRootSegs, ...targetSegments, formattedFile].join('/')}`;
        cached.items[idx] = {
          ...item,
          title: origFileName,
          targetPath,
          actionLabel: '手动指定归档',
          reason: `已由人工指定归属「${meta.title}${meta.year ? ` (${meta.year})` : ''}」（${meta.sourceLabel}），将规范重命名并迁移`,
          selectedByDefault: true,
          canManualPick: true,
          manualOverride: overrideBadge,
        };
      } else {
        return { ok: false, msg: '该类型条目不支持手动选片重定向' };
      }
    }

    if (this.rectifyTask.scanResult && this.rectifyTask.scanResult.scanId === scanId) {
      this.rectifyTask.scanResult = {
        ...this.rectifyTask.scanResult,
        items: [...cached.items],
      };
      cached.scanResult = this.rectifyTask.scanResult;
    }
    this.saveRectifyScanCacheToDb();

    const updatedItem = cached.items[idx];
    this.addLog(
      'INFO',
      '手动选片矫正',
      `已将「${item.currentPath}」的目标手动指定为《${meta.title}${meta.year ? ` (${meta.year})` : ''}》→ ${updatedItem.targetPath}`
    );
    return {
      ok: true,
      item: updatedItem,
      scanResult: this.rectifyTask.scanResult,
      msg: `已将目标指定为《${meta.title}${meta.year ? ` (${meta.year})` : ''}》`,
    };
  }

  async addManualLibraryRectifyItem(params: {
    scope: 'cloud_115' | 'local_strm';
    scanId?: string;
    folderCid?: string;
    parentCid?: string;
    folderPath: string;
    tmdbId: number;
    mediaType: MediaType;
    title?: string;
    originalTitle?: string;
    year?: string;
    genres?: string[];
    region?: MediaRegion;
    poster?: string;
    overview?: string;
  }): Promise<{
    ok: boolean;
    scanId?: string;
    item?: LibraryRectifyItem;
    scanResult?: LibraryRectifyScanResult;
    msg: string;
  }> {
    const scope: 'cloud_115' | 'local_strm' = params.scope === 'local_strm' ? 'local_strm' : 'cloud_115';
    const rawFolderPath = String(params.folderPath || '').trim();
    if (!rawFolderPath) {
      return { ok: false, msg: '请先选择需要手动矫正的目录' };
    }

    const meta = await this.resolveAuthoritativeManualMedia(params);
    if (!meta.title) {
      return { ok: false, msg: '请选择有效的目标影片' };
    }

    const pred = this.buildRectifyCandidatePrediction({
      tmdbId: meta.tmdbId,
      mediaType: meta.mediaType,
      title: meta.title,
      originalTitle: meta.originalTitle,
      year: meta.year,
      genres: meta.genres,
      region: meta.region,
      overview: meta.overview,
      categoryOverride: meta.categoryOverride,
    });

    const overrideBadge = {
      tmdbId: meta.tmdbId,
      mediaType: meta.mediaType,
      title: meta.title,
      originalTitle: meta.originalTitle || undefined,
      year: meta.year,
      category: pred.predictedCategory,
      subCategory: pred.predictedSubCategory,
      poster: meta.poster ? wrapPosterForWebProxy(meta.poster) : undefined,
    };

    const libRootSegs = splitCloudPathSegments(this.cfg.library_root_path || '/媒体库');
    let itemId = `mrect_${Date.now()}_${crypto.randomBytes(2).toString('hex')}`;
    let newItem: LibraryRectifyItem;
    let cloudPlan: LibraryRectifyExecPlan | undefined;
    let localPlan: LocalStrmRectifyExecPlan | undefined;

    if (scope === 'cloud_115') {
      const folderCid = String(params.folderCid || '').trim();
      const parentCid = String(params.parentCid || '0').trim() || '0';
      if (!folderCid || folderCid === '0') {
        return { ok: false, msg: '不能直接移动 115 根目录，请选择具体的影视目录' };
      }
      const protectedCids = collectProtected115Cids(this.getLibraryManageCtx());
      if (protectedCids.has(folderCid)) {
        return { ok: false, msg: '安全保护：所选目录为媒体库根目录或系统分类目录，禁止直接移动' };
      }
      const segs = splitCloudPathSegments(rawFolderPath);
      const currentName = segs[segs.length - 1] || rawFolderPath;
      const currentPath = segs.length > 0 ? `/${segs.join('/')}` : rawFolderPath;
      const targetPath = `/${[...libRootSegs, pred.predictedCategoryFolder, pred.predictedSubCategory, pred.canonicalShowDir].join('/')}`;
      cloudPlan = {
        op: 'move_or_merge_dir',
        fid: folderCid,
        parentCid,
        currentName,
        targetSubCatSegments: [pred.predictedCategoryFolder, pred.predictedSubCategory],
        canonicalShowDir: pred.canonicalShowDir,
      };
      newItem = {
        id: itemId,
        kind: 'misclassified_dir',
        severity: 'high',
        title: `${meta.title}${meta.year ? ` (${meta.year})` : ''}`,
        currentPath,
        targetPath,
        actionLabel: '手动指定归档',
        reason: `人工手动指定目录「${currentName}」归属《${meta.title}${meta.year ? ` (${meta.year})` : ''}》（${meta.sourceLabel}）→「${pred.predictedCategoryFolder}/${pred.predictedSubCategory}」`,
        selectedByDefault: true,
        canManualPick: true,
        isManualAdded: true,
        manualOverride: overrideBadge,
      };
    } else {
      const rootResolved = path.resolve(this.cfg.strm_dir || path.resolve(process.cwd(), 'data', 'strm'));
      const cleanRel = rawFolderPath.replace(/\\/g, '/').replace(/^\/+/, '').replace(/\/+$/, '');
      if (!cleanRel || cleanRel.includes('..')) {
        return { ok: false, msg: '本地 STRM 目录路径非法或存在越界风险' };
      }
      const relParts = cleanRel.split('/').filter(Boolean);
      if (relParts.length < 2) {
        return { ok: false, msg: '安全保护：不能移动 STRM 根目录或一级分类目录，请填写具体影片目录（如 动漫/日本动漫/海贼王）' };
      }
      const absDir = path.resolve(rootResolved, cleanRel);
      if (!absDir.startsWith(rootResolved + path.sep)) {
        return { ok: false, msg: '安全保护：路径越界，已拦截' };
      }
      if (!fs.existsSync(absDir) || !fs.statSync(absDir).isDirectory()) {
        return { ok: false, msg: `本地 STRM 目录不存在：/${cleanRel}` };
      }
      const targetRelDir = [
        sanitizeFsSegment(pred.predictedCategoryFolder),
        sanitizeFsSegment(pred.predictedSubCategory),
        pred.canonicalShowDir,
      ].join('/');
      localPlan = {
        op: 'local_move_dir',
        srcRelDir: cleanRel,
        dstRelDir: targetRelDir,
      };
      newItem = {
        id: itemId,
        kind: 'misclassified_dir',
        severity: 'high',
        title: `${meta.title}${meta.year ? ` (${meta.year})` : ''}`,
        currentPath: `/${cleanRel}`,
        targetPath: `/${targetRelDir}`,
        actionLabel: '手动指定迁移',
        reason: `人工手动指定本地目录「${relParts[relParts.length - 1]}」归属《${meta.title}${meta.year ? ` (${meta.year})` : ''}》（${meta.sourceLabel}）→「${pred.predictedCategoryFolder}/${pred.predictedSubCategory}」`,
        selectedByDefault: true,
        canManualPick: true,
        isManualAdded: true,
        manualOverride: overrideBadge,
      };
    }

    let targetScanId = String(params.scanId || '').trim();
    let cached = targetScanId ? this.rectifyScanCache.get(targetScanId) : undefined;
    if (!cached || cached.scope !== scope) {
      targetScanId = `mscan_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
      cached = {
        createdAt: Date.now(),
        scope,
        items: [],
        plans: {},
        localPlans: scope === 'local_strm' ? {} : undefined,
      };
      this.rectifyScanCache.set(targetScanId, cached);
    }

    // Deduplicate if user manually added the exact same currentPath before
    const dupIdx = cached.items.findIndex(
      (x) => x.currentPath.toLowerCase() === newItem.currentPath.toLowerCase()
    );
    if (dupIdx >= 0) {
      const existingId = cached.items[dupIdx].id;
      itemId = existingId;
      newItem.id = existingId;
      cached.items[dupIdx] = newItem;
    } else {
      cached.items.unshift(newItem);
    }

    if (scope === 'cloud_115' && cloudPlan) {
      cached.plans[itemId] = cloudPlan;
    } else if (scope === 'local_strm' && localPlan) {
      if (!cached.localPlans) cached.localPlans = {};
      cached.localPlans[itemId] = localPlan;
    }

    const baseScanResult: LibraryRectifyScanResult =
      this.rectifyTask.scanResult && this.rectifyTask.scanResult.scanId === targetScanId
        ? {
            ...this.rectifyTask.scanResult,
            items: [...cached.items],
          }
        : {
            ok: true,
            scanId: targetScanId,
            scope,
            scannedRoots: [
              {
                cid: scope === 'cloud_115' ? String(params.folderCid || '0') : 'local_strm',
                path: newItem.currentPath,
              },
            ],
            scannedDirs: 1,
            scannedShows: cached.items.length,
            scannedVideos: 0,
            items: [...cached.items],
            msg: `已手动加入 ${cached.items.length} 项待矫正条目，请核对目标路径后执行矫正`,
          };

    cached.scanResult = baseScanResult;
    cached.scanResult = baseScanResult;
    this.rectifyTask.scanResult = baseScanResult;
    this.rectifyTask.foundIssues = cached.items.length;
    this.rectifyTask.updatedAt = nowSec();
    if (this.rectifyTask.phase === 'idle') {
      this.rectifyTask.phase = 'done';
      this.rectifyTask.stageLabel = '已就绪（手动选片）';
    }
    this.pruneAndPersistRectifyScanCache();
    this.pruneAndPersistRectifyScanCache();

    this.addLog(
      'INFO',
      '手动选片矫正',
      `已手动添加目录矫正：「${newItem.currentPath}」→「${newItem.targetPath}」`
    );
    return {
      ok: true,
      scanId: targetScanId,
      item: newItem,
      scanResult: baseScanResult,
      msg: `已加入矫正列表：将迁移至《${meta.title}${meta.year ? ` (${meta.year})` : ''}》`,
    };
  }

  cancelLibraryRectifyTask(): { ok: boolean; msg: string; task: LibraryRectifyTaskState } {
    if (this.rectifyTask.phase !== 'scanning') {
      return { ok: false, msg: '当前没有正在进行的扫描任务', task: this.getLibraryRectifyTaskState() };
    }
    this.rectifyCancelRequested = true;
    this.rectifyTask.stageLabel = '正在安全停止扫描并保留已检出结果…';
    this.rectifyTask.updatedAt = nowSec();
    this.rectifyTask.recentEvents = [
      { ts: nowSec(), text: '用户请求停止扫描，等待当前目录读取完成后收敛' },
      ...this.rectifyTask.recentEvents,
    ].slice(0, 8);
    return { ok: true, msg: '已发送停止信号，正在保留已检出的条目…', task: this.getLibraryRectifyTaskState() };
  }

  startLibraryRectifyScan(
    targetRoots?: LibraryRectifyTargetRoot[],
    scope: 'cloud_115' | 'local_strm' = 'cloud_115'
  ): {
    ok: boolean;
    started: boolean;
    msg: string;
    task: LibraryRectifyTaskState;
  } {
    if (this.rectifyTask.phase === 'scanning' || this.rectifyTask.phase === 'applying') {
      return {
        ok: true,
        started: false,
        msg: '已有高优先级扫描/矫正任务正在执行，已为你同步实时进度',
        task: this.getLibraryRectifyTaskState(),
      };
    }
    const now = nowSec();
    const jobId = `rjob_${Date.now()}_${crypto.randomBytes(2).toString('hex')}`;
    const isLocal = scope === 'local_strm';
    const mode: 'full' | 'multi' | 'local_strm' = isLocal
      ? 'local_strm'
      : targetRoots && targetRoots.length > 0
        ? 'multi'
        : 'full';
    const q = get115QueueStats();
    this.rectifyCancelRequested = false;
    this.rectifyTask = {
      phase: 'scanning',
      jobId,
      mode,
      startedAt: now,
      updatedAt: now,
      stageLabel: isLocal
        ? '正在扫描本地 STRM 磁盘目录…'
        : q.backoffRemainingSec > 0
          ? `115 风控冷却中（剩余 ${q.backoffRemainingSec}s）`
          : '高优先级插队就绪 · 正在连接 115',
      currentPath: isLocal
        ? this.cfg.strm_dir || '/data/strm'
        : targetRoots?.[0]?.path || this.cfg.library_root_path || '/媒体库',
      scannedDirs: 0,
      scannedShows: 0,
      scannedVideos: 0,
      foundIssues: 0,
      appliedDone: 0,
      appliedTotal: 0,
      appliedSucceeded: 0,
      appliedFailed: 0,
      queueWaitHigh: q.highQueued,
      queueWaitNormal: q.normalQueued,
      backoffSec: isLocal ? 0 : q.backoffRemainingSec,
      recentEvents: [
        {
          ts: now,
          text: isLocal
            ? `已启动本地 STRM 只读核验（零 115 接口消耗，扫描目录：${this.cfg.strm_dir || 'data/strm'}）`
            : mode === 'multi'
              ? `已受理高优先级多路径扫描（${targetRoots!.length} 个路径），优先于后台轮询执行`
              : '已受理高优先级全库只读扫描，优先于后台轮询执行',
        },
      ],
      scanResult: undefined,
      applyResult: undefined,
      errorMsg: undefined,
    };

    const runPromise = isLocal
      ? this.scanLibraryRectifyLocalStrm()
      : this.scanLibraryRectify115(targetRoots);

    void runPromise
      .then((scanResult) => {
        const doneAt = nowSec();
        this.rectifyTask.updatedAt = doneAt;
        this.rectifyTask.scanResult = scanResult;
        this.rectifyTask.scannedDirs = scanResult.scannedDirs;
        this.rectifyTask.scannedShows = scanResult.scannedShows;
        this.rectifyTask.scannedVideos = scanResult.scannedVideos;
        this.rectifyTask.foundIssues = scanResult.items.length;
        this.rectifyTask.phase = this.rectifyCancelRequested
          ? 'cancelled'
          : scanResult.ok
            ? 'done'
            : 'error';
        this.rectifyTask.stageLabel = scanResult.ok ? '扫描完成' : '扫描失败';
        this.rectifyTask.errorMsg = scanResult.ok ? undefined : scanResult.msg;
        this.rectifyTask.recentEvents = [
          { ts: doneAt, text: scanResult.msg },
          ...this.rectifyTask.recentEvents,
        ].slice(0, 8);
      })
      .catch((err) => {
        const doneAt = nowSec();
        this.rectifyTask.phase = 'error';
        this.rectifyTask.updatedAt = doneAt;
        this.rectifyTask.stageLabel = '扫描异常';
        this.rectifyTask.errorMsg = (err as Error).message || '未知扫描错误';
      });

    return {
      ok: true,
      started: true,
      msg: isLocal
        ? '已启动本地 STRM 磁盘核验，正在逐目录检查…'
        : '已受理高优先级扫描任务，正在实时读取 115 目录…',
      task: this.getLibraryRectifyTaskState(),
    };
  }

  startLibraryRectifyApply(
    scanId: string,
    itemIds: string[]
  ): {
    ok: boolean;
    started: boolean;
    msg: string;
    task: LibraryRectifyTaskState;
  } {
    if (this.rectifyTask.phase === 'scanning' || this.rectifyTask.phase === 'applying') {
      return {
        ok: false,
        started: false,
        msg: '已有扫描或矫正任务正在执行，请等待当前任务完成',
        task: this.getLibraryRectifyTaskState(),
      };
    }
    const cached = this.rectifyScanCache.get(scanId);
    if (!cached) {
      return {
        ok: false,
        started: false,
        msg: '本次扫描缓存已过期，请重新扫描',
        task: this.getLibraryRectifyTaskState(),
      };
    }
    const uniqIds = [...new Set((itemIds || []).map((x) => String(x || '').trim()).filter(Boolean))];
    if (uniqIds.length === 0) {
      return {
        ok: false,
        started: false,
        msg: '未勾选任何可执行的矫正条目',
        task: this.getLibraryRectifyTaskState(),
      };
    }

    const now = nowSec();
    const isLocal = cached.scope === 'local_strm';
    this.rectifyTask = {
      ...this.rectifyTask,
      phase: 'applying',
      jobId: `ra_${Date.now()}_${crypto.randomBytes(2).toString('hex')}`,
      startedAt: now,
      updatedAt: now,
      stageLabel: isLocal
        ? `正在执行本地 STRM 矫正 (0/${uniqIds.length})`
        : `高优先级执行矫正 (0/${uniqIds.length})`,
      currentPath: `准备执行 ${uniqIds.length} 项矫正`,
      appliedDone: 0,
      appliedTotal: uniqIds.length,
      appliedSucceeded: 0,
      appliedFailed: 0,
      applyResult: undefined,
      errorMsg: undefined,
      recentEvents: [
        {
          ts: now,
          text: isLocal
            ? `已受理本地 STRM 矫正执行（共 ${uniqIds.length} 项，纯本地磁盘操作）`
            : `已受理高优先级矫正执行（共 ${uniqIds.length} 项）`,
        },
        ...this.rectifyTask.recentEvents,
      ].slice(0, 8),
    };

    void this.applyLibraryRectify115(scanId, uniqIds)
      .then((applyResult) => {
        const doneAt = nowSec();
        this.rectifyTask.updatedAt = doneAt;
        this.rectifyTask.applyResult = applyResult;
        this.rectifyTask.appliedDone = applyResult.totalSelected;
        this.rectifyTask.appliedTotal = applyResult.totalSelected;
        this.rectifyTask.appliedSucceeded = applyResult.succeeded;
        this.rectifyTask.appliedFailed = applyResult.failed;
        this.rectifyTask.phase = applyResult.ok || applyResult.succeeded > 0 ? 'done' : 'error';
        this.rectifyTask.stageLabel = '矫正执行完成';
        this.rectifyTask.errorMsg = applyResult.ok ? undefined : applyResult.msg;
        this.rectifyTask.recentEvents = [
          { ts: doneAt, text: applyResult.msg },
          ...this.rectifyTask.recentEvents,
        ].slice(0, 8);
      })
      .catch((err) => {
        const doneAt = nowSec();
        this.rectifyTask.phase = 'error';
        this.rectifyTask.updatedAt = doneAt;
        this.rectifyTask.stageLabel = '矫正异常';
        this.rectifyTask.errorMsg = (err as Error).message || '执行矫正时出错';
      });

    return {
      ok: true,
      started: true,
      msg: isLocal
        ? `已启动本地 STRM 矫正任务（${uniqIds.length} 项）…`
        : `已受理高优先级矫正任务（${uniqIds.length} 项），正在实时执行…`,
      task: this.getLibraryRectifyTaskState(),
    };
  }

  async applyLibraryRectify115(
    scanId: string,
    itemIds: string[]
  ): Promise<LibraryRectifyApplyResult> {
    const cached = this.rectifyScanCache.get(scanId);
    if (!cached) {
      return {
        ok: false,
        totalSelected: 0,
        succeeded: 0,
        failed: 0,
        strmSynced: false,
        embyRefreshed: false,
        results: [],
        msg: '本次扫描缓存已过期或不存在，请先重新执行一次扫描',
      };
    }

    const uniqIds = [...new Set((itemIds || []).map((x) => String(x || '').trim()).filter(Boolean))];

    // Branch A: Local STRM Rectification (pure local disk operations, zero 115 API calls)
    if (cached.scope === 'local_strm') {
      const selectedLocal: Array<{ id: string; title: string; plan: LocalStrmRectifyExecPlan }> = [];
      for (const id of uniqIds) {
        const plan = cached.localPlans?.[id];
        const meta = cached.items.find((x) => x.id === id);
        if (plan && meta) {
          selectedLocal.push({ id, title: meta.title, plan });
        }
      }
      if (selectedLocal.length === 0) {
        return {
          ok: false,
          totalSelected: 0,
          succeeded: 0,
          failed: 0,
          strmSynced: false,
          embyRefreshed: false,
          results: [],
          msg: '未勾选任何可执行的本地 STRM 矫正条目',
        };
      }

      const localExec = await applyLocalStrmRectifyReal({
        strmRoot: this.cfg.strm_dir,
        strmBaseUrl: this.cfg.strm_base_url,
        strmSecret: this.secrets.strm_secret,
        selectedItems: selectedLocal,
        onProgress: (p) => {
          this.rectifyTask.updatedAt = nowSec();
          this.rectifyTask.stageLabel = p.stage;
          this.rectifyTask.currentPath = p.currentPath;
          this.rectifyTask.appliedDone = p.done;
          this.rectifyTask.appliedTotal = p.total;
          this.rectifyTask.appliedSucceeded = p.succeeded;
          this.rectifyTask.appliedFailed = p.failed;
          if (p.event) {
            this.rectifyTask.recentEvents = [
              { ts: nowSec(), text: p.event },
              ...this.rectifyTask.recentEvents,
            ].slice(0, 8);
          }
        },
      });

      const doneIds = new Set(localExec.results.filter((r) => r.ok).map((r) => r.id));
      for (const id of doneIds) {
        if (cached.localPlans) delete cached.localPlans[id];
      }

      let embyRefreshed = false;
      if (localExec.succeeded > 0) {
        this.reconcileAllSubscriptionsRealCounts({ silent: true });
        if (this.cfg.emby_auto_refresh && this.cfg.emby_url && this.secrets.emby_api_key) {
          this.rectifyTask.stageLabel = '正在通知 Emby 刷新媒体库…';
          this.rectifyTask.updatedAt = nowSec();
          const embyRes = await triggerEmbyRefreshReal({
            embyUrl: this.cfg.emby_url,
            apiKey: this.secrets.emby_api_key,
          });
          embyRefreshed = Boolean(embyRes.ok);
        }
      }

      const finalMsg = embyRefreshed ? `${localExec.msg}（已触发 Emby 刷新）` : localExec.msg;
      this.addLog(localExec.ok ? 'INFO' : 'WARN', '本地 STRM 矫正执行', finalMsg);
      this.persist();
      return {
        ...localExec,
        embyRefreshed,
        msg: finalMsg,
      };
    }

    // Branch B: 115 Cloud Library Rectification + Targeted Single/Affected-Item STRM Sync
    const selectedItems: Array<{
      id: string;
      title: string;
      kind: string;
      currentPath: string;
      targetPath: string;
      plan: LibraryRectifyExecPlan;
    }> = [];
    for (const id of uniqIds) {
      const plan = cached.plans[id];
      const meta = cached.items.find((x) => x.id === id);
      if (plan && meta) {
        selectedItems.push({
          id,
          title: meta.title,
          kind: meta.kind,
          currentPath: meta.currentPath,
          targetPath: meta.targetPath,
          plan,
        });
      }
    }

    if (selectedItems.length === 0) {
      return {
        ok: false,
        totalSelected: 0,
        succeeded: 0,
        failed: 0,
        strmSynced: false,
        embyRefreshed: false,
        results: [],
        msg: '未勾选任何可执行的矫正条目',
      };
    }

    const execRes = await runWith115Priority('high', () =>
      apply115LibraryRectifyReal({
        cookie: this.secrets.cookie115,
        libraryRootCid: this.cfg.library_root_cid || '0',
        selectedItems: selectedItems.map((s) => ({ id: s.id, title: s.title, plan: s.plan })),
        onProgress: (p) => {
          const q = get115QueueStats();
          this.rectifyTask.updatedAt = nowSec();
          this.rectifyTask.stageLabel = p.stage;
          this.rectifyTask.currentPath = p.currentPath;
          this.rectifyTask.appliedDone = p.done;
          this.rectifyTask.appliedTotal = p.total;
          this.rectifyTask.appliedSucceeded = p.succeeded;
          this.rectifyTask.appliedFailed = p.failed;
          this.rectifyTask.queueWaitHigh = q.highQueued;
          this.rectifyTask.queueWaitNormal = q.normalQueued;
          this.rectifyTask.backoffSec = q.backoffRemainingSec;
          if (p.event) {
            this.rectifyTask.recentEvents = [
              { ts: nowSec(), text: p.event },
              ...this.rectifyTask.recentEvents,
            ].slice(0, 8);
          }
        },
      })
    );

    // Remove succeeded items from cache so they cannot be double-executed
    const doneIds = new Set(execRes.results.filter((r) => r.ok).map((r) => r.id));
    for (const id of doneIds) {
      delete cached.plans[id];
    }

    let strmSynced = false;
    let strmSyncNote = '';
    let embyRefreshed = false;
    if (execRes.succeeded > 0) {
      if (this.cfg.strm_enable) {
        this.rectifyTask.stageLabel = '正在定向同步已矫正项的本地 STRM…';
        this.rectifyTask.updatedAt = nowSec();
        const executedSucceeded = selectedItems.filter((s) => doneIds.has(s.id));
        const targetedRes = await runWith115Priority('high', () =>
          syncLocalStrmForRectifiedPlansReal({
            strmRoot: this.cfg.strm_dir,
            baseUrl: this.cfg.strm_base_url,
            secret: this.secrets.strm_secret,
            cookie: this.secrets.cookie115,
            libraryRootCid: this.cfg.library_root_cid || '0',
            libraryRootPath: this.cfg.library_root_path || '/媒体库',
            executed: executedSucceeded,
          })
        );
        strmSynced = Boolean(targetedRes.ok);
        strmSyncNote = targetedRes.msg;
        this.reconcileAllSubscriptionsRealCounts({ silent: true });
      }
      if (this.cfg.emby_auto_refresh && this.cfg.emby_url && this.secrets.emby_api_key) {
        this.rectifyTask.stageLabel = '正在通知 Emby 刷新媒体库…';
        this.rectifyTask.updatedAt = nowSec();
        const embyRes = await triggerEmbyRefreshReal({
          embyUrl: this.cfg.emby_url,
          apiKey: this.secrets.emby_api_key,
        });
        embyRefreshed = Boolean(embyRes.ok);
      }
    }

    const extras: string[] = [];
    if (strmSynced) extras.push(strmSyncNote || '已定向同步本地 STRM');
    if (embyRefreshed) extras.push('已触发 Emby 刷新');
    const finalMsg = extras.length > 0 ? `${execRes.msg}（${extras.join('，')}）` : execRes.msg;

    this.addLog(execRes.ok ? 'INFO' : 'WARN', '媒体库矫正执行', finalMsg);
    this.persist();
    return {
      ok: execRes.ok,
      totalSelected: execRes.totalSelected,
      succeeded: execRes.succeeded,
      failed: execRes.failed,
      strmSynced,
      embyRefreshed,
      results: execRes.results,
      msg: finalMsg,
    };
  }

  async cleanAliTempNow(): Promise<{ ok: boolean; removed: number; msg: string }> {
    if (!this.secrets.ali_refresh_token.trim()) {
      return { ok: true, removed: 0, msg: '未登录阿里云盘，跳过阿里暂存清理' };
    }
    if (this.cfg.ali_auth_circuit_open) {
      return { ok: false, removed: 0, msg: '阿里云盘认证熔断中，已跳过暂存清理' };
    }
    const aliRl = getAliRateLimitState();
    if (aliRl.backoffRemainingSec > 0) {
      return {
        ok: false,
        removed: 0,
        msg: `阿里云盘频率保护冷却中（剩余 ${aliRl.backoffRemainingSec} 秒），已跳过本次暂存清理`,
      };
    }
    const res = await cleanAliTempDirReal(
      this.secrets.ali_refresh_token,
      this.cfg.ali_parent_id,
      this.cfg.ali_temp_keep_hours || 2,
      (newRt) => {
        this.secrets.ali_refresh_token = newRt;
        this.persist();
      }
    );
    this.addLog(res.ok ? 'INFO' : 'WARN', '阿里暂存清理', res.msg);
    this.persist();
    return res;
  }

  async runAiPendingReview(): Promise<{
    ok: boolean;
    reviewed: number;
    approved: number;
    rejected: number;
    split: number;
    msg: string;
  }> {
    const waiting = this.pending.filter((p) => p.state === 'wait').slice(0, 5);
    const job = this.jobs.find((j) => j.key === 'ai');

    if (waiting.length === 0) {
      const msg = '待确认队列为空，无需 AI 核验';
      if (job) {
        job.last_run_at = nowSec();
        job.last_status = 'ok';
        job.last_summary = msg;
      }
      this.persist();
      return { ok: true, reviewed: 0, approved: 0, rejected: 0, split: 0, msg };
    }

    if (!this.cfg.llm_base.trim()) {
      const msg = '未配置 LLM 接口基址，跳过 AI 擦边核验';
      if (job) {
        job.last_run_at = nowSec();
        job.last_status = 'warn';
        job.last_summary = msg;
      }
      this.persist();
      return { ok: false, reviewed: 0, approved: 0, rejected: 0, split: 0, msg };
    }

    let reviewed = 0;
    let approved = 0;
    let rejected = 0;
    let split = 0;

    for (const item of waiting) {
      try {
        // Reuse ephemeral probe snapshot (or crawl once into ephemeral cache) BEFORE asking AI —
        // do NOT persist heavy staging_files onto the item until we know it stays in 'wait'!
        let inspectedFiles: PendingStagedFileRef[] = item.staging_files || [];
        let shareTitle = item.share_title || '';
        let detectedWorks = Array.isArray(item.detected_works) ? item.detected_works : [];
        let reusedProbeTag = '';

        if (!item.from_staging && inspectedFiles.length === 0 && isValidCloudShareUrl(item.url)) {
          const probeRes = await this.inspectShareContentsReal({
            cloud: item.cloud,
            url: item.url,
            pw: item.pw,
            note: item.note,
          });
          if (probeRes.ok) {
            inspectedFiles = probeRes.files.slice(0, 300);
            shareTitle = probeRes.shareTitle || shareTitle;
            detectedWorks = probeRes.buckets.map((b) =>
              b.year && !b.rawFolderName.includes(b.year) ? `${b.rawFolderName} (${b.year})` : b.rawFolderName
            );
            item.share_title = shareTitle || item.share_title;
            item.detected_works = detectedWorks.slice(0, 30);
            item.link_status = 'ok';
            item.link_checked_at = nowSec();
            if (probeRes.reusedProbe) reusedProbeTag = `（复用${probeRes.reusedProbe === 'shallow' ? '探活' : '缓存'}快照）`;
          }
        }

        const sub = this.subs.find((s) => s.id === item.sub_id);
        const sampleFiles = inspectedFiles.slice(0, 8).map((f) => f.name);
        const hasMultiWorks = detectedWorks.length >= 2;

        const prompt = [
          '你是影视订阅审核助手。请结合目标作品与分享包实际内部目录，判断候选资源如何处理，仅输出单行严格 JSON：{"verdict":"approve"|"reject"|"split_bundle"|"unsure","reason":"简短中文理由"}',
          `目标作品：${item.title} (${item.year || '未知年份'})，类型：${item.media_type === 'movie' ? '电影' : '剧集'}，别名：${sub?.alias || '无'}`,
          `候选标题：${item.note}`,
          shareTitle ? `网盘分享原名：${shareTitle}` : '',
          detectedWorks.length > 0
            ? `包内实际识别到 ${detectedWorks.length} 个作品目录：${detectedWorks.slice(0, 15).join('、')}${detectedWorks.length > 15 ? '…' : ''}`
            : '',
          sampleFiles.length > 0 ? `包内抽样视频文件：${sampleFiles.join(' | ')}` : '',
          `来源：${item.cloud}，规则初评分：${item.score}，待审原因：${item.reason}`,
          '规则（务必严格遵守）：',
          '1. 如果是同作品正片或高质量洗版，输出 approve；',
          '2. 如果该分享是同系列/同IP的「剧场版合集 / 电影合集 / 番外多部合集」（例如订阅TV剧集《航海王》，但分享包内是 14 部海贼王剧场版电影合集），绝对不要输出 reject！若包内有多个独立作品目录则输出 split_bundle（系统会自动拆分为各部独立电影待确认），否则输出 unsure 留给人工决定；',
          '3. 仅当确认为完全无关的不同作品（如《海贼王女》非《航海王》）、或枪版/解说/广告/预告/假资源时才输出 reject；',
          '4. 拿不准或信息不足时输出 unsure（保留在待确认队列由人工核对）。',
        ]
          .filter(Boolean)
          .join('\n');

        const llmRes = await callLlmReal({
          base: this.cfg.llm_base,
          model: this.cfg.llm_model,
          apiKey: this.secrets.llm_api_key,
          prompt,
        });
        if (!llmRes.ok) {
          item.ai_decision = 'error';
          item.ai_verdict = `AI 调用失败：${llmRes.reply.slice(0, 80)}`;
          if (inspectedFiles.length > 0 && (!item.staging_files || item.staging_files.length === 0)) {
            item.staging_files = inspectedFiles;
          }
          this.addLog('WARN', 'AI核验明细', `[#${item.id} ${item.title}] AI 调用失败：${llmRes.reply.slice(0, 80)}`);
          continue;
        }

        reviewed += 1;
        const jsonMatch = llmRes.reply.match(/\{[\s\S]*\}/);
        let verdict: 'approve' | 'reject' | 'split_bundle' | 'unsure' = 'unsure';
        let reason = llmRes.reply.slice(0, 120);
        if (jsonMatch) {
          try {
            const parsed = JSON.parse(jsonMatch[0]) as { verdict?: string; reason?: string };
            if (
              parsed.verdict === 'approve' ||
              parsed.verdict === 'reject' ||
              parsed.verdict === 'split_bundle' ||
              parsed.verdict === 'unsure'
            ) {
              verdict = parsed.verdict;
            }
            if (parsed.reason) reason = String(parsed.reason).slice(0, 120);
          } catch {
            // keep fallback
          }
        }

        // Guardrail: never let AI silently reject a same-franchise multi-movie / theatrical collection bundle!
        const bundleText = `${item.note} ${shareTitle} ${detectedWorks.slice(0, 6).join(' ')}`;
        const looksTheatricalBundle = /剧场版|大电影|电影合集|合集/i.test(bundleText);
        const franchiseTokens = [item.title, ...splitAliasList(sub?.alias)].filter((t) => t.length >= 2);
        const sharesFranchise = franchiseTokens.some((tok) =>
          normalizeText(bundleText).includes(normalizeText(tok))
        );
        if (verdict === 'reject' && hasMultiWorks && looksTheatricalBundle && sharesFranchise) {
          verdict = 'split_bundle';
          reason = `${reason}（系统防误杀：检测到包内含 ${detectedWorks.length} 部同系列作品，自动转为拆包处理）`;
        }

        item.ai_decision = verdict;
        item.ai_verdict = `${this.cfg.llm_model} 判定 [${verdict}]：${reason}`;
        item.reviewed_by = 'ai';
        item.reviewed_at = nowSec();

        if (verdict === 'split_bundle') {
          if (hasMultiWorks) {
            const splitRes = await this.inspectPendingItemReal(item.id, { splitCompanions: true, actor: 'ai' });
            if (splitRes.splitCount > 0) {
              // Parent bundle is now closed -> immediately drop heavy staging_files from parent record
              item.staging_files = undefined;
              split += 1;
              this.addLog(
                'INFO',
                'AI核验明细',
                `[#${item.id} ${item.title}] AI 判定 [split_bundle]${reusedProbeTag}：已拆分为 ${splitRes.splitCount} 个独立待确认条目（${item.url}）`
              );
            } else {
              // Keep waiting if split produced 0 new items (e.g. all already subscribed/pending)
              item.ai_decision = 'unsure';
              item.ai_verdict = `${this.cfg.llm_model} 判定 [split_bundle→保留]：${reason}（包内作品均已存在或无法继续拆分，已保留供人工核对）`;
              if (inspectedFiles.length > 0) item.staging_files = inspectedFiles;
              this.addLog('INFO', 'AI核验明细', `[#${item.id} ${item.title}] 拆包无可新增条目，保留待确认：${reason}`);
            }
          } else {
            item.ai_decision = 'unsure';
            item.ai_verdict = `${this.cfg.llm_model} 判定 [unsure]：${reason}`;
            if (inspectedFiles.length > 0) item.staging_files = inspectedFiles;
            this.addLog('INFO', 'AI核验明细', `[#${item.id} ${item.title}] 保留待确认：${reason}`);
          }
        } else if (verdict === 'reject') {
          item.state = 'ignored';
          item.staging_files = undefined; // Consume & discard heavy file list immediately on reject
          rejected += 1;
          this.addLog(
            'WARN',
            'AI核验明细',
            `[#${item.id} ${item.title}] AI 判定 [reject]${reusedProbeTag} 已拦截：${reason}｜原候选：${item.note}｜链接：${item.url}`
          );
        } else if (verdict === 'approve' && this.cfg.auto_transfer) {
          const xfer = await this.executeTransferReal({
            subId: item.sub_id || 0,
            tmdbId: item.tmdb_id || sub?.tmdb_id,
            mediaType: item.media_type,
            subTitle: item.title,
            year: item.year,
            genres: sub?.genres,
            region: sub?.region,
            cloud: item.cloud,
            url: item.url,
            pw: item.pw,
            note: item.note,
            score: item.score,
          });
          if (xfer.ok) {
            item.state = 'done';
            item.staging_files = undefined; // Consume & discard heavy file list after archive completes
            approved += 1;
            this.addLog(
              'INFO',
              'AI核验明细',
              `[#${item.id} ${item.title}] AI 判定 [approve]${reusedProbeTag} 已放行归档：${reason}｜${xfer.msg}`
            );
          } else {
            if (inspectedFiles.length > 0) item.staging_files = inspectedFiles;
            this.addLog(
              'WARN',
              'AI核验明细',
              `[#${item.id} ${item.title}] AI 判定 [approve] 但转存未成功，仍保留待确认：${xfer.msg}`
            );
          }
        } else {
          // Stays in 'wait' for human confirmation -> keep inspected file list for zero-rescan UI & confirm
          if (inspectedFiles.length > 0 && (!item.staging_files || item.staging_files.length === 0)) {
            item.staging_files = inspectedFiles;
          }
          this.addLog(
            'INFO',
            'AI核验明细',
            `[#${item.id} ${item.title}] AI 判定 [${verdict}]${reusedProbeTag} 保留待确认：${reason}`
          );
        }
      } finally {
        // Consume-and-discard ephemeral probe caches immediately once AI finishes judging this share
        if (!item.from_staging && isValidCloudShareUrl(item.url)) {
          discardShareProbeSnapshot(item.cloud, item.url);
          if (item.cloud === 'aliyun') {
            discardCachedAliShareVideos(item.url);
          }
        }
      }
    }

    // Keep all wait items + up to 200 most recent processed history records (stripping heavy staging_files from history)
    const waitList = this.pending.filter((p) => p.state === 'wait');
    const historyList = this.pending
      .filter((p) => p.state !== 'wait')
      .map((p) => (p.staging_files?.length ? { ...p, staging_files: undefined } : p))
      .sort((a, b) => (b.reviewed_at || b.created_at || 0) - (a.reviewed_at || a.created_at || 0))
      .slice(0, 200);
    this.pending = [...waitList, ...historyList];

    const msg = `AI 核验完成（模型 ${this.cfg.llm_model}）：处理 ${reviewed} 条，自动放行归档 ${approved} 条，合集拆包 ${split} 条，拦截忽略 ${rejected} 条`;
    if (job) {
      job.last_run_at = nowSec();
      job.last_status = 'ok';
      job.last_summary = msg;
    }
    this.addLog('INFO', 'AI擦边核验', msg);
    this.persist();
    return { ok: true, reviewed, approved, rejected, split, msg };
  }

  async runDailyReport(): Promise<{ ok: boolean; pushed: boolean; msg: string; report: string }> {
    const now = nowSec();
    const since = now - 86400;
    const today = this.getShanghaiDateYmd();

    const archived24h = this.archiveLedger.filter((a) => a.ts >= since).length;
    const transferred24h = this.found.filter((f) => f.transferred && f.created_at >= since).length;
    const warnErr24h = this.logs.filter(
      (l) => l.ts >= since && (l.level === 'WARN' || l.level === 'ERROR')
    ).length;
    const activeCount = this.subs.filter((s) => s.status === 'active').length;
    const doneCount = this.subs.filter((s) => s.status === 'done').length;
    const waitPending = this.pending.filter((p) => p.state === 'wait').length;
    const strmCount = countStrmFiles(this.cfg.strm_dir);
    const rl = get115RateLimitState();
    const aliRl = getAliRateLimitState();

    const rlNotes: string[] = [];
    if (rl.backoffRemainingSec > 0) rlNotes.push(`115 限流退避剩余 ${rl.backoffRemainingSec}s`);
    if (aliRl.backoffRemainingSec > 0) rlNotes.push(`阿里限流退避剩余 ${aliRl.backoffRemainingSec}s`);

    const visibleLibCount = this.getVisibleLibraryItems().length;
    const lines = [
      `统计日期：${today}`,
      `近 24h 自动归档：${Math.max(archived24h, transferred24h)} 次`,
      `追更中订阅：${activeCount} 条 · 已完结：${doneCount} 条 · 待确认：${waitPending} 条`,
      `Emby 片库：${visibleLibCount} 部（${this.getLibraryFileTotal()} 文件）· 本地 STRM：${strmCount} 个`,
      `115 签到状态：${this.cfg.checkin_115_last_date === today ? `今日已签（${this.cfg.checkin_115_last_msg || '成功'}）` : this.cfg.checkin_115_last_msg || '今日未签'}`,
      `近 24h 告警/错误日志：${warnErr24h} 条${rlNotes.length > 0 ? ` · ${rlNotes.join(' · ')}` : ''}`,
    ];
    const report = lines.join('\n');

    let pushed = false;
    let pushNote = '（未配置企微，仅写入本地日志）';
    if (this.cfg.wecom_corpid && this.secrets.wecom_secret) {
      const sendRes = await this.sendWecomNotice({
        kind: 'daily',
        badge: '每日简报',
        title: `云影订阅运营日报 (${today})`,
        subtitle: `近 24h 自动归档 ${Math.max(archived24h, transferred24h)} 次 · 待确认 ${waitPending} 条`,
        jumpUrl: this.cfg.public_url || this.cfg.emby_url,
        btnText: '进面板',
        fields: [
          { label: '订阅状态', value: `追更中 ${activeCount} · 已完结 ${doneCount} · 待确认 ${waitPending}`, icon: '📌', highlight: true },
          { label: '媒体片库', value: `Emby ${visibleLibCount} 部（${this.getLibraryFileTotal()} 文件）· STRM ${strmCount} 个`, icon: '🎬' },
          {
            label: '115 签到',
            value:
              this.cfg.checkin_115_last_date === today
                ? `今日已签（${this.cfg.checkin_115_last_msg || '成功'}）`
                : this.cfg.checkin_115_last_msg || '今日未签',
            icon: '🎁',
          },
          {
            label: '健康状态',
            value: `24h 告警 ${warnErr24h} 条${rlNotes.length > 0 ? ` · ${rlNotes.join(' · ')}` : ' · 一切正常'}`,
            icon: warnErr24h > 0 || rlNotes.length > 0 ? '⚠️' : '✅',
          },
        ],
        footer: `${new Date().toLocaleString('zh-CN', { hour12: false })} · 云影订阅 CloudSub`,
      });
      pushed = sendRes.ok;
      pushNote = sendRes.ok ? '（已推送至企业微信）' : `（企微推送失败：${sendRes.msg}）`;
    }

    this.cfg.daily_report_last_date = today;
    const msg = `每日日报已生成：近 24h 归档 ${Math.max(archived24h, transferred24h)} 次，STRM ${strmCount} 个，告警 ${warnErr24h} 条${pushNote}`;
    const job = this.jobs.find((j) => j.key === 'daily');
    if (job) {
      job.last_run_at = now;
      job.last_status = 'ok';
      job.last_summary = msg;
    }
    this.addLog('INFO', '每日日报', msg);
    this.persist();
    return { ok: true, pushed, msg, report };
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
      subs: this.subs.map((s) => ({ ...s, genres: [...s.genres], extra_list: [...s.extra_list] })),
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
      if (typeof incomingCfg.tmdb_image_base === 'string' && incomingCfg.tmdb_image_base.trim() !== '') {
        const chk = validateTmdbImageBase(incomingCfg.tmdb_image_base.trim());
        if (!chk.ok) {
          return { ok: false, restoredSubs: 0, msg: `备份中 tmdb_image_base 无效：${chk.reason}` };
        }
      }

      const numKeys = [
        'poll_interval_min',
        'min_score',
        'done_poll_hours',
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
      ] as const;
      for (const k of numKeys) {
        if (incomingCfg[k] !== undefined && Number.isFinite(Number(incomingCfg[k]))) {
          (this.cfg as unknown as Record<string, unknown>)[k] = Number(incomingCfg[k]);
        }
      }

      const boolKeys = [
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
        'cloud_auto_enrich',
        'cloud_scan_read_nfo',
        'upgrade_delete_old',
        'checkin_115_enable',
        'jobs_enable',
        'cover_auto_enable',
        'llm_web_search_enable',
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

        sanitizedSubs.push({
          id: Number(s.id) || sanitizedSubs.length + 1,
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
          have_eps: Math.max(0, Number(s.have_eps || 0)),
          missing_eps: Math.max(0, Number(s.missing_eps || 0)),
          special_eps: Math.max(0, Number(s.special_eps || 0)),
          extra_list: Array.isArray(s.extra_list) ? s.extra_list.map(String).slice(0, 20) : [],
          season_map: sanitizeSeasonMap(s.season_map),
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

export const store = new CloudSubStore();
