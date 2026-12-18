export type MediaType = 'movie' | 'tv';
export type MediaCategory = '电影' | '剧集' | '动漫' | '纪录片';
export type MediaRegion = '华语' | '欧美' | '日韩' | '其他';
export type SubStatus = 'active' | 'done' | 'paused';
export type CloudKind = '115' | 'aliyun';
export type LogLevel = 'DEBUG' | 'INFO' | 'WARN' | 'ERROR';
export type WecomMsgStyle = 'news' | 'mpnews' | 'textcard' | 'text';
export type SubSource = 'manual' | 'emby_favorite' | 'emby_watch' | 'emby_no_source' | 'instant';
export type VirtualViewKey =
  | 'movie'
  | 'tv'
  | 'anime'
  | 'chinese'
  | 'top_rated'
  | 'documentary'
  | 'upcoming';
export type RankingSource = 'douban' | 'bangumi' | 'tmdb' | 'cache';
export type RankingSourceMode = 'domestic' | 'tmdb';
export type RankingCategoryKey =
  | 'all'
  | 'movie'
  | 'tv'
  | 'anime'
  | 'chinese'
  | 'variety'
  | 'top_rated'
  | 'documentary'
  | 'upcoming';
export type VirtualLibSourceMode = 'douban' | 'hybrid' | 'tmdb';
export type PosterDeliveryMode = 'smart_302' | 'proxy_cache';
export type EmbyServerMode = 'proxy' | 'pure_standalone';
export type StrmNfoMode = 'off' | 'episode_group_only' | 'all';
export type PollingTier = 'T1' | 'T2' | 'T3' | 'T4' | 'T5';
export type QualityCeiling =
  | 'none'
  | '1080p_web'
  | '1080p_bluray'
  | '4k_web'
  | '4k_hdr_dv'
  | '4k_bluray'
  | '4k_remux'
  | 'unlimited';
export type SubscriptionQualityCeiling = QualityCeiling | 'inherit';

export interface QualityCeilingDefaults {
  movie: QualityCeiling;
  tv: QualityCeiling;
  anime: QualityCeiling;
  documentary: QualityCeiling;
}

export interface EpisodeScheduleCacheRow {
  tmdb_id: number;
  media_type: MediaType;
  season_number: number;
  episode_number: number;
  air_date: string;
  title: string;
  still_path: string;
  updated_at: number;
}

export type CalendarItemStatus = 'archived' | 'aired_missing' | 'today' | 'upcoming';

export interface CalendarEpisodeItem {
  id: string;
  sub_id: number;
  tmdb_id: number;
  media_type: MediaType;
  title: string;
  poster: string;
  category: MediaCategory;
  season_number: number;
  episode_number: number;
  episode_end?: number;
  episode_count?: number;
  ep_label: string;
  ep_title: string;
  air_date: string;
  still_path?: string;
  status: CalendarItemStatus;
  days_diff: number;
  polling_tier?: PollingTier;
  polling_tier_label?: string;
}

export interface StrmNfoJobState {
  running: boolean;
  paused: boolean;
  scope: 'episode_group_only' | 'all';
  force: boolean;
  total: number;
  processed: number;
  scrapedShows: number;
  nfoWritten: number;
  imagesDownloaded: number;
  failed: number;
  skipped: number;
  currentTitle: string;
  startedAt: number;
  finishedAt: number;
  lastSummary: string;
}

export interface StrmNfoShowScrapeResult {
  ok: boolean;
  showRelDir: string;
  showTitle: string;
  tmdbId: number;
  mediaType: MediaType;
  usedEpisodeGroup: boolean;
  episodeGroupName?: string;
  nfoWritten: number;
  nfoSkipped: number;
  imagesDownloaded: number;
  imagesSkipped: number;
  episodesMatched: number;
  episodesUnmatched: number;
  embyRefreshed?: boolean;
  msg: string;
}

export interface CloudScanExtraRoot {
  cid: string;
  name: string;
  path?: string;
  category?: MediaCategory | '';
}

export interface CloudScanReport {
  scannedRoots: number;
  scannedDirs: number;
  matchedTitles: number;
  totalVideos: number;
  skippedSamples: number;
  skippedBdmv: number;
  skippedExcludedDirs: number;
  retriedDirs: number;
  failedDirs: string[];
  nfoReadCount: number;
  unmatchedTmdbCount: number;
  truncated?: boolean;
  finishedAt: number;
}

export interface CloudEnrichJobState {
  running: boolean;
  paused: boolean;
  forceAll?: boolean;
  total: number;
  processed: number;
  enriched: number;
  failed: number;
  skipped?: number;
  currentTitle: string;
  startedAt: number;
  updatedAt?: number;
  finishedAt?: number;
  lastSummary: string;
}

export interface CloudLibraryViewSummary {
  id: string;
  name: string;
  category: MediaCategory;
  subCategory: string;
  collectionType: 'movies' | 'tvshows' | 'mixed';
  itemCount: number;
}

export interface CloudMediaSubtitle {
  pickCode: string;
  fileName: string;
  ext: string;
  language: string;
  title: string;
}

export interface CloudMediaVersion {
  pickCode: string;
  fid: string;
  fileName: string;
  relPath: string;
  sizeBytes: number;
  quality: string;
  durationSec?: number;
  width?: number;
  height?: number;
  subtitles?: CloudMediaSubtitle[];
}

export interface CloudMediaPerson {
  id: string; // e.g. cs_person_<hash>
  name: string;
  role?: string;
  type: 'Actor' | 'Director';
  profileUrl?: string;
}

export interface CloudMediaEpisode {
  id: string; // e.g. cs_cloud_ep_<pickCode>
  pickCode: string;
  fid: string;
  fileName: string;
  relPath: string;
  sizeBytes: number;
  seasonNumber: number;
  episodeNumber: number;
  title: string;
  overview?: string;
  stillPath?: string;
  airDate?: string;
  quality: string;
  durationSec?: number;
  width?: number;
  height?: number;
  subtitles: CloudMediaSubtitle[];
  versions?: CloudMediaVersion[];
  addedAt: number;
}

export interface CloudMediaTitle {
  id: string; // e.g. cs_cloud_movie_<hash> or cs_cloud_tv_<hash>
  mediaType: MediaType;
  category: MediaCategory;
  subCategory: string;
  title: string;
  year: string;
  tmdbId?: number;
  poster: string;
  localPosterPickCode?: string;
  backdrop?: string;
  overview: string;
  genres: string[];
  vote: number;
  actors?: string[];
  people?: CloudMediaPerson[];
  aliases?: string[];
  enrichedAt?: number;
  folderPath: string;
  // For movies: single primary episode entry (episodes[0]) holds the pickCode (plus optional multi-version list)
  episodes: CloudMediaEpisode[];
  addedAt: number;
  updatedAt: number;
}

export interface StandaloneSessionInfo {
  id: string;
  username: string;
  clientName: string;
  deviceName: string;
  createdAt: number;
  expiresAt: number;
}

export interface WebPlaySubtitleOption {
  pickCode: string;
  fileName: string;
  ext: string;
  language: string;
  title: string;
  vttUrl: string;
}

export interface WebPlayEpisodeOption {
  id: string;
  pickCode: string;
  seasonNumber: number;
  episodeNumber: number;
  title: string;
  overview?: string;
  stillUrl?: string;
  fileName: string;
  quality: string;
  sizeBytes: number;
  positionSec: number;
  runtimeSec: number;
  played: boolean;
  subtitles: WebPlaySubtitleOption[];
  versions: Array<{
    pickCode: string;
    fileName: string;
    quality: string;
    sizeBytes: number;
  }>;
}

export interface WebPlaybackContextPayload {
  ok: boolean;
  found: boolean;
  source: 'cloud_library' | 'strm_library' | 'instant_temp' | 'none';
  titleId?: string;
  title: string;
  year: string;
  mediaType: MediaType;
  poster: string;
  backdrop?: string;
  overview?: string;
  tmdbId?: number;
  episodes: WebPlayEpisodeOption[];
  resumeEpisodeId?: string;
  resumePositionSec?: number;
  canTrialPlay: boolean;
  has115Cookie: boolean;
  error?: string;
}

export interface WebPlayStreamPayload {
  ok: boolean;
  pickCode?: string;
  fileName?: string;
  fileSize?: number;
  hlsUrl?: string;
  qualities?: Array<{ key: string; label: string; url: string }>;
  directPlayUrl?: string;
  directProxyUrl?: string;
  externalPlayers?: {
    infuse: string;
    iina: string;
    potplayer: string;
    vlc: string;
    mpv: string;
  };
  notTranscoded?: boolean;
  durationSec?: number;
  width?: number;
  height?: number;
  fetchedAt?: number;
  error?: string;
}

export interface StandaloneWatchState {
  itemId: string;
  positionTicks: number;
  runtimeTicks: number;
  played: boolean;
  playCount: number;
  isFavorite: boolean;
  lastPlayedAt: number;
}

export interface PanCounts {
  total: number;
  by: Record<string, number>;
}

export interface TmdbEpisodeAirRef {
  season_number: number;
  episode_number: number;
  air_date?: string;
  name?: string;
}

export interface TmdbSeasonInfo {
  season_number: number;
  episode_count: number;
  /** Number of regular episodes in this season already aired on TMDB (air_date <= today). */
  aired_episode_count?: number;
  name?: string;
  air_date?: string;
}

export interface TmdbSpecialEpisodeItem {
  season_number?: number;
  episode_number: number;
  name: string;
  air_date?: string;
  still_path?: string;
}

export const ROUND5_CONFIG_DEFAULTS = {
  special_merge_to_tv_s00: true,
  strm_auto_clean_out_of_range: true,
  strm_dead_check_enable: true,
  job_strm_cloud_reconcile_hours: 24,
} as const;

export const ROUND6_CONFIG_DEFAULTS = {
  /** Round 6: Max videos scanned per staging archive pass (replaces hardcoded 160 cap; range 100..5000). */
  staging_scan_max_videos: 800,
  /** Round 6: Prioritize offline_tasks (p115_file_id -> sub_id) ownership & dir ordering during staging archive. */
  staging_offline_owner_first: true,
  /** Round 6: Clean <1MB ad/promo placeholder videos in staging while preserving real compilations. */
  staging_clean_small_ad_videos: true,
  /** Round 6: Verify p115_file_id presence in staging before marking offline tasks archived (revert phantom archived -> completed). */
  staging_reconcile_verify_presence: true,
} as const;

export interface RankingItem {
  tmdb_id: number;
  media_type: MediaType;
  title: string;
  original_title?: string;
  year: string;
  poster: string;
  vote: number;
  popularity: number;
  overview: string;
  genres: string[];
  region?: MediaRegion;
  runtime?: number;
  seasons?: number;
  episodes?: number;
  aired_episodes?: number;
  season_map?: TmdbSeasonInfo[];
  /** TMDB Season 0 (Specials) episode count; season_map remains regular seasons (>= 1) only. */
  special_season_count?: number;
  tmdb_status?: string;
  release_date?: string;
  last_episode_to_air?: TmdbEpisodeAirRef;
  next_episode_to_air?: TmdbEpisodeAirRef;
  cast?: string[];
  source?: RankingSource;
  external_id?: string;
  external_url?: string;
  res: PanCounts;
}

export type MikanSubgroupMode = 'prefer' | 'only';

export interface MikanBangumiSearchItem {
  bangumiId: string;
  title: string;
  coverUrl?: string;
}

export interface MikanSubgroupOption {
  id: string;
  name: string;
  updatedAt?: string;
}

export interface Subscription {
  id: number;
  tmdb_id: number;
  media_type: MediaType;
  title: string;
  official: string;
  year: string;
  poster: string;
  overview: string;
  genres: string[];
  region: MediaRegion;
  category_override?: MediaCategory | '';
  status: SubStatus;
  state: string;
  state_detail: string;
  alias: string;
  include_words: string;
  exclude_words: string;
  year_strict: boolean;
  total_eps: number;
  /** Confirmed TMDB aired regular episode total for ongoing TV series (undefined = unknown / not yet fetched). */
  aired_eps?: number;
  have_eps: number;
  missing_eps: number;
  special_eps: number;
  season_map?: TmdbSeasonInfo[];
  /** TMDB Season 0 (Specials) episode count, used for lazy-loading specials catalog. */
  special_season_count?: number;
  tmdb_episode_group_id?: string;
  tmdb_episode_group_name?: string;
  mikan_bangumi_id?: string;
  mikan_bangumi_title?: string;
  mikan_subgroup_ids?: string;
  mikan_subgroup_names?: string;
  mikan_subgroup_mode?: MikanSubgroupMode;
  tmdb_status?: string;
  /** B1: Smart polling schedule summary fields */
  next_air_date?: string;
  next_air_ep?: string;
  last_air_date?: string;
  air_cadence_days?: number;
  next_poll_due_at?: number;
  polling_tier?: PollingTier;
  /** B2: Quality ceiling & graduation fields */
  quality_ceiling?: SubscriptionQualityCeiling;
  upgrade_graduated?: boolean;
  upgrade_graduated_reason?: string;
  completed_at?: number;
  upgrade_reached_eps?: number;
  upgrade_total_eps?: number;
  skip_rounds?: number;
  miss_rounds?: number;
  extra_list: string[];
  py: string;
  pyi: string;
  sub_source?: SubSource;
  created_at: number;
  last_poll_at: number;
}

export interface TmdbEpisodeGroupSummary {
  id: string;
  name: string;
  description?: string;
  type: number;
  episode_count: number;
  group_count: number;
}

export type CandidateSource = 'pansou' | 'mikan';

export type ReviewSourceFilter = 'all' | CandidateSource;

export type OfflineTaskStatus =
  | 'submitted'
  | 'downloading'
  | 'completed'
  | 'archived'
  | 'failed';

export interface OfflineFallbackCandidate {
  cloud: CloudKind;
  source?: CandidateSource;
  url: string;
  /** Optional direct `.torrent` download URL (e.g. Mikan RSS enclosure) used for selective BT file listing. */
  torrent_url?: string;
  pw: string;
  note: string;
  score: number;
}

export interface OfflineDownloadTask {
  id: number;
  sub_id: number;
  tmdb_id?: number;
  media_type?: MediaType;
  sub_title: string;
  source: 'mikan' | 'pansou' | 'manual' | 'other';
  magnet: string;
  info_hash: string;
  note: string;
  target_cid: string;
  status: OfflineTaskStatus;
  percent: number;
  p115_status?: number;
  p115_name?: string;
  p115_file_id?: string;
  size_bytes?: number;
  msg: string;
  created_at: number;
  updated_at: number;
  last_checked_at: number;
  completed_at?: number;
  archived_at?: number;
  dead_removed_at?: number;
  retry_count?: number;
  /** Selective BT download: comma-separated 0-based file indices passed to `add_task_bt` (`wanted`). */
  selective_wanted?: string;
  /** Selective BT download: normalized episode keys selected for this task (e.g. `['S01E03', 'S01E04']`). */
  selective_episodes?: string[];
  /** Same-episode backup magnet candidates from other subgroups, tried automatically if this task is removed as dead. */
  fallback_candidates?: OfflineFallbackCandidate[];
  /** Set when its subscription was deleted; retained for historical audit. */
  orphaned?: boolean;
  orphaned_at?: number;
}

export interface DeadMagnetRecord {
  info_hash: string;
  reason: string;
  sub_id: number;
  note: string;
  created_at: number;
  expires_at: number;
}

export type CandidateLinkType = 'share' | 'magnet';

export type CandidateChannel = '115' | 'aliyun' | 'magnet';

export type ResourceChannelFilter = 'all' | CandidateChannel;

export interface PanSouItem {
  id: string;
  cloud: CloudKind;
  source?: CandidateSource;
  link_type?: CandidateLinkType;
  url: string;
  /** Optional direct `.torrent` download URL (e.g. Mikan RSS enclosure) used for selective BT file listing. */
  torrent_url?: string;
  pw: string;
  note: string;
  datetime: string;
  valid: 'ok' | 'dead' | 'unknown';
  vmsg: string;
  score: number;
  size_gb?: number;
  tags: string[];
  subgroup?: string;
  subgroup_id?: string;
}

export interface DetailResourceSourceMeta {
  enabled: boolean;
  queried: boolean;
  ok: boolean;
  count: number;
  share_count?: number;
  magnet_count?: number;
  skipped_reason?: string;
  error?: string;
  keywords?: string[];
}

export interface DetailResourceSearchResponse {
  items: PanSouItem[];
  source: 'mixed' | 'pansou' | 'mikan' | 'demo';
  searched_keywords: string[];
  sources: {
    pansou: DetailResourceSourceMeta;
    mikan: DetailResourceSourceMeta;
  };
  category?: MediaCategory;
}

export interface PendingStagedFileRef {
  fid: string;
  cid: string;
  pickCode?: string;
  name: string;
  size: number;
  sha1?: string;
  parentHint?: string;
  relFolders?: string[];
  isSubtitle?: boolean;
}

export interface PendingItem {
  id: number;
  sub_id: number | null;
  tmdb_id?: number;
  media_type: MediaType;
  title: string;
  year: string;
  poster: string;
  cloud: CloudKind;
  source?: CandidateSource;
  url: string;
  /** Optional direct `.torrent` download URL (e.g. Mikan RSS enclosure) used for selective BT file listing. */
  torrent_url?: string;
  pw: string;
  note: string;
  score: number;
  reason: string;
  ai_verdict: string;
  state: 'wait' | 'done' | 'ignored' | 'failed';
  ai_decision?: 'approve' | 'reject' | 'unsure' | 'split_bundle' | 'error';
  reviewed_by?: 'ai' | 'user' | 'dead_link' | 'system';
  reviewed_at?: number;
  detected_works?: string[];
  share_title?: string;
  from_staging?: boolean;
  source_sub_title?: string;
  staging_rx_cid?: string;
  staging_folder_cids?: string[];
  staging_files?: PendingStagedFileRef[];
  link_status?: 'ok' | 'dead' | 'unknown';
  link_check_msg?: string;
  link_checked_at?: number;
  created_at: number;
  /** Set when its subscription was deleted; retained for historical audit. */
  orphaned?: boolean;
  orphaned_at?: number;
}

export interface ManualShareWorkPreview {
  rawFolderName: string;
  cleanedTitle: string;
  year: string;
  mediaType: MediaType;
  fileCount: number;
  totalSize: number;
  sampleFiles: string[];
  tmdbId?: number;
  tmdbTitle?: string;
  tmdbYear?: string;
  tmdbPoster?: string;
  tmdbGenres?: string[];
  tmdbRegion?: MediaRegion;
  tmdbOverview?: string;
  matchedSubId?: number;
  matchedSubTitle?: string;
  stagingFiles?: PendingStagedFileRef[];
}

export interface ManualShareInspectResult {
  ok: boolean;
  cloud: CloudKind;
  url: string;
  /** Optional direct `.torrent` download URL (e.g. Mikan RSS enclosure) used for selective BT file listing. */
  torrent_url?: string;
  pw: string;
  shareTitle: string;
  totalVideos: number;
  totalSize: number;
  isMultiWorkBundle: boolean;
  works: ManualShareWorkPreview[];
  primaryWork?: ManualShareWorkPreview;
  candidates?: Array<{
    tmdb_id: number;
    media_type: MediaType;
    title: string;
    original_title?: string;
    year: string;
    poster: string;
    genres: string[];
    region: MediaRegion;
    overview: string;
  }>;
  msg: string;
}

export interface DiscoveredSeriesCandidate {
  rawFolderName: string;
  cleanedTitle: string;
  year?: string;
  mediaTypeGuess: MediaType;
  fileCount: number;
  relationReason: string;
  sourceSubId: number;
  sourceSubTitle: string;
  cloud: CloudKind;
  shareUrl: string;
  sharePw: string;
  fromStaging: boolean;
  stagingRxCid?: string;
  stagingFolderCids?: string[];
  stagingFiles?: PendingStagedFileRef[];
}

export interface SuspectCandidateSample {
  cloud: CloudKind;
  /** Review source of this candidate sample ('pansou' | 'mikan'), optional for legacy rows */
  source?: CandidateSource;
  url: string;
  /** Optional direct `.torrent` download URL (e.g. Mikan RSS enclosure) used for selective BT file listing. */
  torrent_url?: string;
  pw: string;
  note: string;
  datetime?: string;
  valid?: 'ok' | 'dead' | 'unknown';
  score: number;
  failed_gate?: string;
  failed_detail?: string;
  gates?: MatcherGate[];
}

export interface SuspectItem {
  id: number;
  sub_id: number;
  title: string;
  year: string;
  media_type: MediaType;
  poster: string;
  kind: 'miss' | 'skip';
  rounds: number;
  reason: string;
  last_note: string;
  last_source?: CandidateSource;
  last_url?: string;
  last_pw?: string;
  last_cloud?: CloudKind;
  last_score?: number;
  last_gate_detail?: string;
  samples?: SuspectCandidateSample[];
  sub_rules?: {
    alias: string;
    include_words: string;
    exclude_words: string;
    year_strict: boolean;
    have_eps: number;
    total_eps: number;
    last_poll_at: number;
  };
  updated_at: number;
}

export type FoundRecordSource = 'pansou' | 'mikan' | 'manual';

export interface FoundRecord {
  id: number;
  sub_id: number;
  sub_title: string;
  cloud: CloudKind;
  source?: FoundRecordSource;
  url: string;
  /** Optional direct `.torrent` download URL (e.g. Mikan RSS enclosure) used for selective BT file listing. */
  torrent_url?: string;
  pw: string;
  note: string;
  score: number;
  matched: boolean;
  transferred: boolean;
  reseek?: boolean;
  msg: string;
  archive_path?: string;
  created_at: number;
  updated_at: number;
}

export interface LibraryItem {
  id: string;
  tmdb_id: number;
  title: string;
  year: string;
  media_type: MediaType;
  category: MediaCategory;
  sub_category: string;
  poster: string;
  library_path: string;
  quality: string;
  have_eps: number;
  total_eps: number;
  special_eps: number;
  file_count: number;
  size_gb: number;
  emby_item_id: string;
  updated_at: number;
}

export interface LibraryItemFileEntry {
  key: string;
  fileName: string;
  relPath: string;
  seasonNumber?: number;
  episodeNumber?: number;
  quality?: string;
  sizeBytes: number;
  hasCloud: boolean;
  cloudFid?: string;
  cloudCid?: string;
  pickCode?: string;
  hasStrm: boolean;
  strmRelPath?: string;
  strmExistsOnDisk?: boolean;
  source: 'cloud_and_strm' | 'cloud_only' | 'strm_only';
}

export interface LibraryItemManageDetail {
  ok: boolean;
  item: LibraryItem;
  files: LibraryItemFileEntry[];
  cloudCount: number;
  strmCount: number;
  totalSizeBytes: number;
  folderCid?: string;
  has115Cookie: boolean;
  strmEnabled: boolean;
  strmDir: string;
  linkedSubId?: number;
  linkedSubStatus?: string;
  msg?: string;
}

export interface IngestedItem {
  id: number;
  tmdb_id?: number;
  title: string;
  media_type: MediaType;
  category: MediaCategory;
  sub_category: string;
  archive_path: string;
  quality: string;
  episode_label?: string;
  emby_refresh_status: '自动刷新成功' | '库读取同步' | '等待下次扫描';
  ts: number;
}

export interface LogEntry {
  id: number;
  ts: number;
  level: LogLevel;
  stage: string;
  msg: string;
}

export interface JobStatusItem {
  key: string;
  name: string;
  interval_label: string;
  enabled: boolean;
  last_run_at: number;
  next_run_at?: number;
  running?: boolean;
  running_since?: number;
  last_status: 'ok' | 'warn' | 'idle';
  last_summary: string;
}

export interface ArchiveLedgerEntry {
  id: number;
  sub_id: number;
  sub_title: string;
  original_name: string;
  renamed_name: string;
  category: MediaCategory;
  sub_category: string;
  archive_path: string;
  special_routed: boolean;
  emby_refreshed: boolean;
  ts: number;
}

export interface InstantIngestTask {
  id: number;
  query: string;
  source: 'emby_search' | 'emby_virtual' | 'api' | 'ui';
  tmdb_id?: number;
  media_type?: MediaType;
  title: string;
  year: string;
  poster: string;
  status: 'searching' | 'temp_ready' | 'archived' | 'subscribed' | 'rejected' | 'failed';
  stage_msg: string;
  cloud?: CloudKind;
  share_url?: string;
  share_pw?: string;
  share_note?: string;
  score?: number;
  temp_dir_rel?: string;
  temp_strm_paths?: string[];
  formal_strm_paths?: string[];
  archived_fids?: string[];
  formal_archive_path?: string;
  file_count: number;
  sub_id?: number;
  sub_created?: boolean;
  trial_only?: boolean;
  watched_sec?: number;
  promoted_at?: number;
  temp_cloud_cid?: string;
  temp_cloud_fids?: string[];
  expires_at: number;
  archived_at?: number;
  cleaned_at?: number;
  created_at: number;
  updated_at: number;
}

export interface CategoryDirConfig {
  movie: string;
  tv: string;
  anime: string;
  documentary: string;
}

export interface SafeConfig {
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
  emby_standalone_server_name: string;
  emby_standalone_username: string;
  has_emby_standalone_password: boolean;
  poster_delivery_mode: PosterDeliveryMode;
  emby_proxy_enable: boolean;
  emby_proxy_port: number;
  emby_proxy_status?: {
    enabled: boolean;
    listening: boolean;
    mode?: EmbyServerMode;
    port: number;
    target: string;
    redirects302: number;
    proxied: number;
    cacheHits: number;
    fallbacks: number;
    wsConnections: number;
    lastError: string;
  };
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
  /** Round 5: Auto-route theatrical/special movies into main TV sub Season 00 (default true). */
  special_merge_to_tv_s00?: boolean;
  /** Round 5: Auto-clean out-of-range foreign episode STRM files (default true). */
  strm_auto_clean_out_of_range?: boolean;
  /** Round 5: Enable dead-link (502) STRM detection & recovery (default true). */
  strm_dead_check_enable?: boolean;
  /** Round 6: Max videos scanned per staging archive pass (default 800, range 100..5000). */
  staging_scan_max_videos?: number;
  /** Round 6: Prioritize offline_tasks (p115_file_id -> sub_id) ownership & dir ordering during staging archive (default true). */
  staging_offline_owner_first?: boolean;
  /** Round 6: Clean <1MB ad placeholder videos in staging while keeping real compilations blocked (default true). */
  staging_clean_small_ad_videos?: boolean;
  /** Round 6: Verify p115_file_id presence in staging before marking offline tasks archived (default true). */
  staging_reconcile_verify_presence?: boolean;
  /** Selective 115 offline BT download: fetch torrent file list and only download missing/upgrade episodes via `add_task_bt` (default false). */
  offline_selective_download?: boolean;
  strm_nfo_mode: StrmNfoMode;
  strm_nfo_download_images: boolean;
  strm_nfo_lockdata: boolean;
  strm_nfo_overwrite: boolean;
  strm_nfo_job?: StrmNfoJobState;
  strm_count?: number;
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
  /** Round 5: Interval in hours for full cloud-directory STRM reconcile (default 24h). */
  job_strm_cloud_reconcile_hours?: number;
  job_cloud_scan_hours: number;
  cloud_auto_enrich: boolean;
  cloud_scan_extra_roots: CloudScanExtraRoot[];
  cloud_scan_exclude_dirs: string;
  cloud_scan_read_nfo: boolean;
  job_daily_at: string;
  job_ai_review_min: number;
  job_lookback_min: number;
  cover_auto_enable: boolean;
  cover_auto_hours: number;
  cover_auto_sort: EmbyCoverPosterSort;
  cover_auto_last_at: number;
  cover_auto_last_msg: string;
  // Masked credential status flags (secrets never leave server)
  has_115cookie: boolean;
  p115_login_app: string;
  p115_uid_masked: string;
  checkin_115_enable: boolean;
  checkin_115_at: string;
  checkin_115_last_date: string;
  checkin_115_last_msg: string;
  has_ali: boolean;
  has_tmdb_key: boolean;
  has_emby_key: boolean;
  has_llm_key: boolean;
  has_llm_search_key: boolean;
  has_wecom_secret: boolean;
  ext_token_count: number;
  ali_auth_circuit_open: boolean;
  web_auth_enabled?: boolean;
  db_path?: string;
}

export interface P115DeviceOption {
  id: string;
  label: string;
  group: '常用 / 小程序' | '桌面 / 网页' | '移动 / 平板 / 电视';
  hint: string;
  recommended?: boolean;
}

export interface Qr115InitResponse {
  ok: boolean;
  uid?: string;
  time?: string | number;
  sign?: string;
  qrcode?: string;
  qr_data_url?: string;
  app?: string;
  app_label?: string;
  token_app?: string;
  error?: string;
}

export interface Qr115StatusResponse {
  status: -2 | -1 | 0 | 1 | 2;
  saved?: boolean;
  app?: string;
  uid_masked?: string;
  msg?: string;
}

export interface QrAliInitResponse {
  ok: boolean;
  t?: string;
  ck?: string;
  qrcode?: string;
  qr_data_url?: string;
  error?: string;
}

export interface QrAliStatusResponse {
  status: string | null;
  ok?: boolean;
  msg?: string;
}

export interface CloudDirItem {
  cid: string;
  name: string;
  count: number;
}

export interface MatcherGate {
  name: string;
  passed: boolean;
  detail: string;
}

export interface MatcherResult {
  normalized_title: string;
  stripped_note: string;
  score: number;
  passed_threshold: boolean;
  verdict: 'auto_transfer' | 'pending_review' | 'rejected';
  season: number;
  episode: string | null;
  is_special: boolean;
  mapped_from_absolute?: number;
  tags: Record<string, string[]>;
  tag_string: string;
  category: MediaCategory;
  sub_category: string;
  season_dir: string | null;
  formatted_dir: string;
  formatted_file: string;
  archive_path: string;
  quality_rank: number;
  gates: MatcherGate[];
}

export interface AuditFinding {
  id: string;
  category: 'security' | 'reliability' | 'architecture' | 'ux';
  severity: 'critical' | 'high' | 'medium' | 'low';
  title: string;
  original_location: string;
  issue_summary: string;
  remediation: string;
  status: 'fixed' | 'mitigated';
}

export interface DiagnosticCheckItem {
  key: string;
  label: string;
  status: 'ok' | 'warn' | 'error' | 'unconfigured';
  detail: string;
  latencyMs?: number;
}

export type LlmProfileMode = 'auto' | 'small' | 'large';
export type LlmEffectiveProfile = 'small' | 'large';
export type LlmSearchProvider = 'builtin' | 'tavily' | 'serper' | 'searxng' | 'bocha';

export type FunctionalAuditMode = 'incremental' | 'full';
export type FunctionalAuditAiScope = 'suspects_only' | 'all_batches';
export type FunctionalAuditFindingCategory =
  | 'title_mismatch'
  | 'missing_tmdb_tag'
  | 'mixed_files'
  | 'duplicate_tmdb'
  | 'dual_lib_gap'
  | 'category_mismatch'
  | 'empty_dir'
  | 'ai_semantic_mismatch';

export interface FunctionalAuditRecommendation {
  source: 'tmdb' | 'domestic' | 'manual';
  tmdbId: number;
  mediaType: MediaType;
  title: string;
  originalTitle?: string;
  year?: string;
  poster?: string;
  targetPath?: string;
  predictedCategory?: MediaCategory;
  predictedSubCategory?: string;
  verifiedByTmdb: boolean;
}

export interface FunctionalAuditFinding {
  id: string;
  entityKey: string;
  entityType: 'cloud115_dir' | 'library_item';
  scope: 'cloud_115' | 'local_strm' | 'dual_library';
  severity: 'high' | 'medium' | 'low';
  category: FunctionalAuditFindingCategory;
  title: string;
  currentPath: string;
  folderCid?: string;
  libraryItemId?: string;
  boundTmdbId?: number;
  boundTitle?: string;
  boundYear?: string;
  videoCount?: number;
  sampleFiles?: string[];
  detail: string;
  aiReason?: string;
  aiConfidence?: number;
  aiToolsUsed?: string[];
  recommendation?: FunctionalAuditRecommendation;
  fingerprint: string;
  status: 'open' | 'ignored' | 'queued_rectify';
  detectedBy: 'rule' | 'ai' | 'rule+ai';
  updatedAt: number;
}

export interface FunctionalAuditProgress {
  status: 'idle' | 'running' | 'paused' | 'completed' | 'error';
  mode: FunctionalAuditMode;
  aiEnabled: boolean;
  aiScope: FunctionalAuditAiScope;
  effectiveProfile: LlmEffectiveProfile;
  effectiveProfileReason: string;
  allowTools: boolean;
  batchSize: number;
  totalEntities: number;
  skippedByWatermark: number;
  targetEntities: number;
  processedEntities: number;
  currentBatch: number;
  totalBatches: number;
  ruleFlaggedCount: number;
  aiReviewedCount: number;
  aiToolCallsCount: number;
  startedAt: number;
  updatedAt: number;
  finishedAt?: number;
  lastMessage: string;
  errorMessage?: string;
}

export interface FunctionalAuditState {
  progress: FunctionalAuditProgress;
  serverMode: EmbyServerMode;
  effectiveProfile: LlmEffectiveProfile;
  effectiveProfileReason: string;
  stats: {
    cloud115Folders: number;
    cloud115Files: number;
    libraryItems: number;
    watermarkTotal: number;
    watermarkIgnored: number;
    openFindings: number;
    highFindings: number;
    mediumFindings: number;
    lowFindings: number;
    ignoredFindings: number;
    queuedFindings: number;
  };
  findings: FunctionalAuditFinding[];
}

export type EmbyCoverLayout =
  | 'slant_wall'
  | 'fan_deck'
  | 'split_mosaic'
  | 'filmstrip'
  | 'backdrop_cinema'
  | 'minimal_typo';

export type EmbyCoverBackground =
  | 'auto_blur'
  | 'mesh_gradient'
  | 'dark_obsidian'
  | 'frosted_light'
  | 'duotone_cinema';

export type EmbyCoverTitlePos = 'left' | 'bottom_left' | 'center' | 'top_left';

export type EmbyCoverTitleStyle = 'clean' | 'accent_bar' | 'glass_card' | 'editorial_rule';

export type EmbyCoverFont = 'sans' | 'serif' | 'heavy' | 'mono';

export type EmbyCoverTexture = 'none' | 'grain' | 'grid' | 'glow';

export type EmbyCoverPosterSort = 'random' | 'latest' | 'rating';

export interface EmbyCoverRecipe {
  layout: EmbyCoverLayout;
  background: EmbyCoverBackground;
  titlePosition: EmbyCoverTitlePos;
  titleStyle: EmbyCoverTitleStyle;
  fontFamily: EmbyCoverFont;
  texture: EmbyCoverTexture;
  title: string;
  subtitle: string;
  badgeText: string;
  showCountBadge: boolean;
  accentColor: string;
  secondaryColor: string;
  posterRadius: number;
  posterTilt: number;
  posterShadow: number;
  posterScale: number;
  scrimOpacity: number;
  blurStrength: number;
  posterSort: EmbyCoverPosterSort;
  selectedPosterIds: string[];
}

export interface EmbyCoverPosterCandidate {
  id: string;
  title: string;
  year: string;
  posterUrl: string;
  backdropUrl?: string;
}

export interface EmbyLibraryViewInfo {
  id: string;
  name: string;
  collectionType: string;
  itemCount: number;
  currentCoverUrl: string;
  posters: EmbyCoverPosterCandidate[];
  isDemo?: boolean;
}

export interface LibraryRectifyTargetRoot {
  cid: string;
  path: string;
}

export interface LibraryRectifyTargetShow {
  tmdbId: number;
  mediaType: MediaType;
  title: string;
  year?: string;
}

export type LibraryRectifyKind =
  | 'misclassified_dir'
  | 'season_misaligned'
  | 'duplicate_dir'
  | 'mixed_wrong_video'
  | 'duplicate_episode'
  | 'loose_video_archive'
  | 'broken_strm'
  | 'empty_or_junk';

export interface LibraryRectifyManualOverride {
  tmdbId: number;
  mediaType: MediaType;
  title: string;
  originalTitle?: string;
  year: string;
  category: MediaCategory;
  subCategory: string;
  poster?: string;
  seasonNumber?: number;
}

export interface RectifyMediaCandidate {
  tmdb_id: number;
  media_type: MediaType;
  title: string;
  original_title?: string;
  year: string;
  poster: string;
  overview?: string;
  genres: string[];
  region: MediaRegion;
  vote?: number;
  source: 'sub' | 'tmdb' | 'domestic';
  subId?: number;
  predictedCategory: MediaCategory;
  predictedCategoryFolder: string;
  predictedSubCategory: string;
  canonicalShowDir: string;
}

export interface LibraryRectifyItem {
  id: string;
  kind: LibraryRectifyKind;
  severity: 'high' | 'medium' | 'low';
  title: string;
  currentPath: string;
  targetPath: string;
  actionLabel: string;
  reason: string;
  selectedByDefault: boolean;
  fileCount?: number;
  canManualPick?: boolean;
  manualOverride?: LibraryRectifyManualOverride;
  isManualAdded?: boolean;
  findingId?: string;
  findingEntityKey?: string;
}

export interface LibraryRectifyScanResult {
  ok: boolean;
  scanId: string;
  scope?: 'cloud_115' | 'local_strm';
  targetShow?: LibraryRectifyTargetShow;
  scannedRoots: LibraryRectifyTargetRoot[];
  scannedDirs: number;
  scannedShows: number;
  scannedVideos: number;
  rateLimited?: boolean;
  items: LibraryRectifyItem[];
  msg: string;
}

export interface LibraryRectifyApplyResult {
  ok: boolean;
  totalSelected: number;
  succeeded: number;
  failed: number;
  strmSynced: boolean;
  strmSyncStats?: {
    moved: number;
    createdOrUpdated: number;
    removed: number;
    summary: string;
  };
  embyRefreshed: boolean;
  results: Array<{ id: string; ok: boolean; msg: string }>;
  msg: string;
}

export interface LibraryRectifyTaskState {
  phase: 'idle' | 'scanning' | 'applying' | 'done' | 'error' | 'cancelled';
  jobId: string;
  mode: 'full' | 'multi' | 'local_strm';
  targetShow?: LibraryRectifyTargetShow;
  startedAt: number;
  updatedAt: number;
  stageLabel: string;
  currentPath: string;
  scannedDirs: number;
  scannedShows: number;
  scannedVideos: number;
  foundIssues: number;
  appliedDone: number;
  appliedTotal: number;
  appliedSucceeded: number;
  appliedFailed: number;
  queueWaitHigh: number;
  queueWaitNormal: number;
  backoffSec: number;
  recentEvents: Array<{ ts: number; text: string }>;
  scanResult?: LibraryRectifyScanResult;
  applyResult?: LibraryRectifyApplyResult;
  errorMsg?: string;
}

export interface ArchivedWorkReceipt {
  subId: number;
  tmdbId: number;
  mediaType: MediaType;
  title: string;
  year: string;
  category: MediaCategory;
  subCategory: string;
  /** Relative archive directory without libraryRootPath, e.g. "电影/动画电影/海贼王：冬季绽放的奇迹之樱 (2008) {tmdb-44731}" or ".../Season 01" */
  archivePath: string;
  /** Relative show/movie folder without Season XX */
  showFolderPath: string;
  renamedFiles: Array<{ oldName: string; newName: string }>;
  specialRouted: boolean;
  isTargetSub: boolean;
  routedDoneUpgrade?: boolean;
  strmCount: number;
  sizeBytes: number;
}

export interface AppStatePayload {
  cfg: SafeConfig;
  subs: Subscription[];
  found: FoundRecord[];
  logs: LogEntry[];
  pending_count: number;
  suspect_count: number;
  library_count: number;
  transferred_count?: number;
  offline_active_count?: number;
  push_fail: string;
  now: number;
}
