import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { apiRequest, resolveDefaultApiTimeoutMs, validateSettingsForm } from '../src/lib/api.ts';
import {
  clearStoredFallbackToken,
  finalizeLoginCarrier,
  readStoredFallbackToken,
  resolveInitialAuthState,
  WEB_AUTH_FALLBACK_TOKEN_KEY,
  type StorageLike,
} from '../src/lib/authStorage.ts';
import {
  computeOngoingEpisodeGrace,
  evaluateSubscriptionOverflow,
  isSubscriptionAnomaly,
  resolveEffectiveSeriesBounds,
} from '../src/lib/subscriptionAnomaly.ts';
import {
  countDetailResources,
  countPendingItemsBySource,
  countSuspectItemsBySource,
  filterDetailResources,
  filterPendingItemsBySource,
  filterSuspectItemsBySource,
  isMagnetCandidate,
  parseReviewSourceFilter,
  resolveCandidateChannel,
  resolveCandidateSource,
  resolveFoundRecordSource,
  resolvePendingItemSource,
  resolveSuspectItemSources,
  resolveSuspectSampleSource,
} from '../src/lib/reviewSource.ts';
import {
  addYmdDays,
  evaluateSubscriptionPollingTier,
  getShanghaiYmd,
  inferAirCadenceDays,
  shanghaiMidnightUnixSec,
} from '../src/lib/pollingTier.ts';
import {
  compareQualityProfiles,
  DEFAULT_QUALITY_CEILING_DEFAULTS,
  evaluateSubscriptionGraduation,
  meetsQualityCeiling,
  parseQualityProfile,
  resolveEffectiveQualityCeiling,
  shouldRejectRemuxAboveCeiling,
} from '../src/lib/qualityProfile.ts';
import {
  buildCalendarIcsFeed,
  buildSubscriptionCalendar,
} from '../src/server/calendar.ts';
import {
  clearTmdbSpecialsCatalogCache,
  countAiredEpisodesFromTmdbSeasonPayload,
  deriveAiredSeasonsFromTmdbDetail,
  fetchTmdbSeasonEpisodes,
  fetchTmdbSpecialsCatalogReal,
  mapTmdbItem,
} from '../src/server/drivers/tmdb.ts';
import { matchesRectifyTargetShow } from '../src/hooks/useRectifyTask.ts';
import { CloudSubDatabase } from '../src/server/db.ts';
import {
  DEFAULT_SESSION_TTL_SEC,
  loadOrCreateWebAuthSecret,
  registerAuthRoutes,
  REMEMBER_SESSION_TTL_SEC,
  resolveLoginSessionPolicy,
  resolveWebAuthKeyPath,
  SHORT_SESSION_TTL_SEC,
  SIGN_SECRET_KV_KEY,
} from '../src/server/routes/auth.ts';
import { registerLibraryRoutes } from '../src/server/routes/library.ts';
import { registerPendingRoutes } from '../src/server/routes/pending.ts';
import { registerRectifyRoutes } from '../src/server/routes/rectify.ts';
import { registerSettingsRoutes } from '../src/server/routes/settings.ts';
import { registerStrmRoutes } from '../src/server/routes/strm.ts';
import { registerTmdbRoutes } from '../src/server/routes/tmdb.ts';
import { registerTransferRoutes } from '../src/server/routes/transfer.ts';
import { registerSubscriptionRoutes } from '../src/server/routes/subscriptions.ts';
import {
  planAndExecuteSpecialsMergeToTvS00Real,
  splitCloudPathSegments,
} from '../src/server/cloud115Rectify.ts';
import {
  archive115StagingReal,
  receiveAndArchive115Real,
  buildMikanMagnet,
  classifyIncomingAgainstExisting115Folder,
  clear115DirCache,
  clearMikanSearchCache,
  cloud115OfflineAddReal,
  cloud115OfflineFileListReal,
  decodeXmlEntities,
  extractEpisodeKeyFromFile,
  extractMagnetInfoHash,
  extractMikanInfoHash,
  extractMikanQualityTags,
  extractTmdbEpisodeGroupId,
  fetchEmbyLibraryReal,
  fetchMikanBangumiSubgroupsReal,
  isAdJunkDir,
  isAdJunkFile,
  isAdJunkVideoFile,
  isScrapedJunkDir,
  isScrapedJunkFile,
  isValidCloudShareUrl,
  isValidMagnetUrl,
  isValidTransferSourceUrl,
  list115FilesReal,
  MIKAN_DEFAULT_HTML_TIMEOUT_SEC,
  MIKAN_DEFAULT_MAX_RESULTS,
  MIKAN_DISCOVERY_TIMEOUT_MS,
  MIKAN_MAX_RESULTS_CAP,
  parse115OfflineAddResponse,
  parse115OfflineDeleteResponse,
  parse115OfflineTaskListResponse,
  parse115OfflineTorrentResponse,
  parseTorrentBufferFileList,
  parseMikanBangumiIdInput,
  parseMikanBangumiSearchHtml,
  parseMikanBangumiSearchRss,
  parseMikanBangumiSubgroupsHtml,
  parseMikanHtmlSearch,
  parseMikanRssXml,
  parseMikanSizeGb,
  registerCloud115IndexBackend,
  reset115RateLimitState,
  resolveLibraryItemTotalEps,
  runWith115Priority,
  searchMikanBangumiReal,
  searchPanSouReal,
  select115DuplicateEpisodeDeletions,
  selectOfflineTorrentFilesForSubscription,
} from '../src/server/drivers.ts';
import { reconcileOfflineTaskWithRemote } from '../src/server/store/transfer.ts';
import { trimPendingItems } from '../src/server/store/helpers.ts';
import { findDuplicatePendingForCandidate } from '../src/server/store/subscriptionPoll.ts';
import { copyTextToClipboard } from '../src/lib/clipboard.ts';
import { matchStandaloneVideoSubtitles } from '../src/server/embyStandalone.ts';
import { FunctionalAuditManager } from '../src/server/functionalAudit.ts';
import { collectProtected115Cids } from '../src/server/libraryManage.ts';
import { LibraryRectifyService } from '../src/server/libraryRectifyService.ts';
import { applyLocalStrmRectifyReal, scanLocalStrmAuditReal } from '../src/server/localStrmRectify.ts';
import {
  analyzeShareVideoOwnership,
  buildSpecialsEpisodeIndex,
  checkPerFileIngestSafety,
  compareSubscriptionMatchCandidates,
  computeTitleSimilarityFast,
  detectNonVideoResource,
  detectOverflowingSeasonBatches,
  evaluateCandidatePriorityAndDedup,
  evaluateMatchAndNaming,
  extractBareEpisodeFromFileName,
  extractFansubGroupFromTitle,
  extractReleaseTags,
  hasShareEntryFormatOrYearConflict,
  isWildlyOutOfRangeEpisodeForSeries,
  mapAbsoluteEpisodeToTmdbSeason,
  matchPreferredSubgroup,
  parseCandidateEpisodeRange,
  parseTheatricalSpecialCandidate,
  resolveTheatricalSpecialToTvSub,
  shouldRemapExplicitSeasonAsAbsolute,
  stripBracketNoiseSmart,
  type SpecialsTvSubCandidate,
} from '../src/server/matcher.ts';
import {
  createRectifyShowResolver,
  evaluateTvFileEpisodeBounds,
  evaluateTvFileSeasonMisalignment,
  parseSeasonFolderNumber,
  sanitizeSeasonMap,
  sortRectifyExecItemsByPhase,
  type LibraryRectifySubCorrection,
} from '../src/server/rectifyCore.ts';
import { readBoundedByteRangeResponse } from '../src/server/rapid115.ts';
import { resetSchedulerStateForTest, runScheduledTick } from '../src/server/scheduler.ts';
import { CloudSubStore, store } from '../src/server/store.ts';
import {
  cleanOutOfRangeStrmsReal,
  classify115ResolveFailure,
  deleteLocalStrmRelPaths,
  loadStrmManifest,
  reconcileStrmFromCloud115DbReal,
  removeStrmFilesInFolder,
  resolve115DirectUrlReal,
  resolve115ProDirectUrlReal,
  resolve115VideoPlayReal,
  saveStrmManifest,
  setM115ProApiDecoderForTest,
  signPickCode,
  sync115LibraryToStrmReal,
  syncLocalStrmForRectifiedPlansReal,
  verifyAndPruneDeadStrmsReal,
  writeStrmFile,
} from '../src/server/strm.ts';
import {
  buildEpisodeNfoXml,
  buildMovieNfoXml,
  buildTvShowNfoXml,
  clearNfoSeasonDetailCache,
  discoverLocalStrmShows,
  fetchTmdbTvShowForNfo,
  parseTmdbEpisodeGroupToSeasonEpisodes,
  scrapeDiscoveredStrmShowReal,
} from '../src/server/strmNfoScraper.ts';
import { convertSubtitleToWebVtt, decodeSubtitleBuffer } from '../src/server/subtitleVtt.ts';
import {
  ROUND5_CONFIG_DEFAULTS,
  type CategoryDirConfig,
  type DiscoveredSeriesCandidate,
  type LibraryItem,
  type OfflineDownloadTask,
  type PendingItem,
  type Subscription,
  type TmdbSeasonInfo,
  type TmdbSpecialEpisodeItem,
} from '../src/types/cloudsub.ts';

interface TestCase {
  name: string;
  fn: () => void | Promise<void>;
}

const tests: TestCase[] = [];
const test = (name: string, fn: () => void | Promise<void>) => tests.push({ name, fn });

const ONE_PIECE_SEASON_MAP: TmdbSeasonInfo[] = [
  { season_number: 1, episode_count: 61, name: '东海篇' },
  { season_number: 2, episode_count: 16, name: '进入伟大航路' },
  { season_number: 3, episode_count: 15, name: '冬岛篇' },
  { season_number: 4, episode_count: 38, name: '阿拉巴斯坦篇' },
];

const DEFAULT_CATEGORY_DIRS: CategoryDirConfig = {
  movie: '电影',
  tv: '剧集',
  anime: '动漫',
  documentary: '纪录片',
};

function makeBatchPending(
  id: number,
  subId: number | null,
  state: PendingItem['state'] = 'done'
): PendingItem {
  return {
    id,
    sub_id: subId,
    tmdb_id: 930000 + id,
    media_type: 'tv',
    title: `批1+2 待确认 ${id}`,
    year: '2026',
    poster: '',
    cloud: '115',
    source: 'pansou',
    url: `https://115.com/s/batch${id}`,
    pw: '',
    note: `batch pending ${id}`,
    score: 0.8,
    reason: 'batch regression',
    ai_verdict: 'batch regression',
    state,
    created_at: 1700000000 + id,
  };
}

function makeBatchOffline(id: number, subId: number): OfflineDownloadTask {
  const infoHash = id.toString(16).padStart(40, '0');
  return {
    id,
    sub_id: subId,
    tmdb_id: 940000 + id,
    media_type: 'tv',
    sub_title: `批1+2 离线 ${id}`,
    source: 'mikan',
    magnet: `magnet:?xt=urn:btih:${infoHash}`,
    info_hash: infoHash,
    note: `batch offline ${id}`,
    target_cid: 'batch-target',
    status: 'archived',
    percent: 100,
    msg: 'batch regression',
    created_at: 1700000000 + id,
    updated_at: 1700000000 + id,
    last_checked_at: 0,
  };
}

function makeOnePieceSub(overrides: Partial<Subscription> = {}): Subscription {
  return {
    id: 1,
    tmdb_id: 37854,
    media_type: 'tv',
    title: '航海王',
    official: '航海王',
    year: '1999',
    poster: '',
    overview: '草帽海贼团大冒险',
    genres: ['动画', '动作冒险'],
    region: '日韩',
    category_override: '',
    status: 'active',
    state: 'tracking',
    state_detail: '追更中',
    alias: '海贼王, One Piece',
    include_words: '',
    exclude_words: '',
    year_strict: false,
    total_eps: 1100,
    have_eps: 100,
    missing_eps: 1000,
    special_eps: 0,
    extra_list: [],
    season_map: ONE_PIECE_SEASON_MAP,
    py: 'hanghaiwang',
    pyi: 'hhw',
    sub_source: 'manual',
    created_at: 1700000000,
    last_poll_at: 0,
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// 1. Title & Alias Matching
// ---------------------------------------------------------------------------
test('Title & alias similarity matches translated names (航海王 / 海贼王 / One Piece)', () => {
  const s1 = computeTitleSimilarityFast('海贼王 S01E01 1080p.mkv', '航海王', '海贼王, One Piece');
  const s2 = computeTitleSimilarityFast('One.Piece.E110.2160p.WEB-DL.mkv', '航海王', '海贼王, One Piece');
  const s3 = computeTitleSimilarityFast('进击的巨人 S01E01.mkv', '航海王', '海贼王, One Piece');
  assert.ok(s1 >= 0.85, `Expected 海贼王 similarity >= 0.85, got ${s1}`);
  assert.ok(s2 >= 0.85, `Expected One Piece similarity >= 0.85, got ${s2}`);
  assert.ok(s3 < 0.5, `Expected unrelated title similarity < 0.5, got ${s3}`);
});

// ---------------------------------------------------------------------------
// 2. Absolute-Episode-to-Season Remapping (including explicit SxxExx overflow)
// ---------------------------------------------------------------------------
test('Explicit-season absolute-episode remapping handles overflow & guards ongoing last season', () => {
  const evalFile = (fileName: string, folderHint: string, seasonMap = ONE_PIECE_SEASON_MAP) =>
    evaluateMatchAndNaming({
      subTitle: '航海王',
      alias: '海贼王, One Piece',
      subYear: '1999',
      tmdbId: 37854,
      mediaType: 'tv',
      genres: ['动画'],
      region: '日韩',
      note: `${folderHint} ${fileName}`,
      fileNameOnly: fileName,
      seasonMap,
      ext: 'mkv',
    });

  // S01E110 -> 61 + 16 + 15 = 92 -> S04E18
  const t1 = evalFile('航海王 - S01E110.mkv', 'Season 01');
  assert.equal(t1.season, 4);
  assert.equal(Number(t1.episode), 18);
  assert.equal(t1.mapped_from_absolute, 110);
  assert.match(t1.formatted_file, /S04E18/);

  // Season 01 / 065.mkv -> S02E04
  const t2 = evalFile('065.mkv', 'Season 01');
  assert.equal(t2.season, 2);
  assert.equal(Number(t2.episode), 4);
  assert.equal(t2.mapped_from_absolute, 65);
  assert.match(t2.formatted_file, /S02E04/);

  // S02E65 (65 > 16 and 65 > prevOffset 61) -> S02E04
  const t3 = evalFile('航海王 - S02E65.mkv', 'Season 02');
  assert.equal(t3.season, 2);
  assert.equal(Number(t3.episode), 4);
  assert.equal(t3.mapped_from_absolute, 65);
  assert.match(t3.formatted_file, /S02E04/);

  // Normal S02E05 stays S02E05
  const t4 = evalFile('航海王 - S02E05.mkv', 'Season 02');
  assert.equal(t4.season, 2);
  assert.equal(Number(t4.episode), 5);
  assert.equal(t4.mapped_from_absolute, undefined);

  // Ongoing last-season S04E45 (45 <= prevOffset 92) must NOT be mis-mapped
  const t5 = evalFile('航海王 - S04E45.mkv', 'Season 04');
  assert.equal(t5.season, 4);
  assert.equal(Number(t5.episode), 45);
  assert.equal(t5.mapped_from_absolute, undefined);

  // Single-season show must never trigger explicit-season remap
  assert.equal(
    shouldRemapExplicitSeasonAsAbsolute(1, '65', [{ season_number: 1, episode_count: 24, name: 'S1' }]),
    false
  );
});

// ---------------------------------------------------------------------------
// 3. Shared Rectify Core: Season Folder Parser + Resolver + Evaluator
// ---------------------------------------------------------------------------
test('parseSeasonFolderNumber recognizes EN/CN/Specials/Year-anime season directory formats', () => {
  assert.equal(parseSeasonFolderNumber('Season 01'), 1);
  assert.equal(parseSeasonFolderNumber('S03'), 3);
  assert.equal(parseSeasonFolderNumber('Specials'), 0);
  assert.equal(parseSeasonFolderNumber('OVA'), 0);
  assert.equal(parseSeasonFolderNumber('番外'), 0);
  assert.equal(parseSeasonFolderNumber('第2季'), 2);
  assert.equal(parseSeasonFolderNumber('第三季'), 3);
  assert.equal(parseSeasonFolderNumber('年番4'), 4);
  assert.equal(parseSeasonFolderNumber('Extras_Misc'), null);
});

test('createRectifyShowResolver hydrates missing season_map from TMDB and records subCorrection', async () => {
  const subWithoutSeasons = makeOnePieceSub({ season_map: undefined, region: '其他' });
  const subCorrectionMap = new Map<number, LibraryRectifySubCorrection>();
  let detailCalls = 0;

  const resolver = createRectifyShowResolver({
    subs: [subWithoutSeasons],
    tmdbApiKey: 'test-key',
    subCorrectionMap,
    deps: {
      fetchTmdbDetail: async () => {
        detailCalls += 1;
        return {
          ok: true,
          item: {
            tmdb_id: 37854,
            media_type: 'tv',
            title: '航海王',
            original_title: 'ONE PIECE',
            year: '1999',
            poster: '',
            vote: 8.7,
            popularity: 100,
            overview: '',
            genres: ['动画'],
            region: '日韩',
            season_map: ONE_PIECE_SEASON_MAP,
            res: { total: 0, by: {} },
          },
        };
      },
      fetchTmdbAlternativeTitles: async () => [],
      smartResolveTmdbCandidate: async () => ({ item: null, matchedAliases: [] }),
    },
  });

  const meta1 = await resolver.resolveShowMeta('海贼王 (1999) {tmdb-37854}', true);
  assert.ok(meta1, 'Should resolve subscription by TMDB ID');
  assert.equal(meta1.region, '日韩');
  assert.equal(meta1.seasonMap?.length, 4);
  assert.equal(detailCalls, 1);

  // Second resolution for same show must hit in-memory cache (no second TMDB call)
  const meta2 = await resolver.resolveShowMeta('航海王 (1999) {tmdb-37854}', true);
  assert.ok(meta2);
  assert.equal(detailCalls, 1, 'Expected cached TMDB detail lookup');

  const corr = subCorrectionMap.get(1);
  assert.ok(corr, 'Expected subCorrectionMap to capture region + seasonMap healing');
  assert.equal(corr.region, '日韩');
  assert.equal(corr.seasonMap?.length, 4);

  const ev = evaluateTvFileSeasonMisalignment({
    meta: meta1,
    fileName: '航海王 - S01E065.mkv',
    ext: '.mkv',
    isSeasonSubdir: true,
    currentFolderName: 'Season 01',
    currentSeasonNum: 1,
    categoryDirs: DEFAULT_CATEGORY_DIRS,
  });
  assert.ok(ev && ev.misaligned && ev.mappedFromAbs);
  assert.equal(ev.seasonDir, 'Season 02');
  assert.equal(ev.absSample, 'E65→S02E04');
});

// ---------------------------------------------------------------------------
// 4. SQLite season_map_json Persistence Round-Trip
// ---------------------------------------------------------------------------
test('SQLite CloudSubDatabase persists and restores Subscription.season_map across restarts', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cloudsub-db-test-'));
  const dbPath = path.join(tmpDir, 'test.db');
  try {
    const db1 = new CloudSubDatabase(dbPath);
    const sub = makeOnePieceSub();
    db1.saveAll({
      cfg: {},
      secrets: {},
      wordsReplaceText: '',
      subs: [sub],
      found: [],
      pending: [],
      suspects: [],
      library: [],
      ingested: [],
      archiveLedger: [],
      instantTasks: [],
      logs: [],
      jobs: [],
    });

    // Simulate process restart with a fresh CloudSubDatabase instance
    const db2 = new CloudSubDatabase(dbPath);
    const snap = db2.loadSnapshot();
    assert.equal(snap.subs?.length, 1);
    assert.deepEqual(snap.subs?.[0].season_map, ONE_PIECE_SEASON_MAP);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 5. End-to-End Local STRM Rectify Scan -> Apply -> Re-Scan
// ---------------------------------------------------------------------------
test('Local STRM Rectify detects grouped season_misaligned items, moves files + sibling subtitles, and clears on re-scan', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cloudsub-strm-rectify-test-'));
  try {
    const showDir = path.join(tmpRoot, '动漫', '日本动漫', '航海王 (1999) {tmdb-37854}');
    const s01Dir = path.join(showDir, 'Season 01');
    fs.mkdirSync(s01Dir, { recursive: true });
    const writeStrm = (p: string, pc: string) =>
      fs.writeFileSync(p, `http://127.0.0.1:3000/api/strm/play?pc=${pc}\n`, 'utf8');

    writeStrm(path.join(s01Dir, '航海王 (1999) - S01E01.strm'), 'pc00000000001');
    writeStrm(path.join(s01Dir, '航海王 (1999) - S01E065.strm'), 'pc00000000065');
    fs.writeFileSync(path.join(s01Dir, '航海王 (1999) - S01E065.zh.ass'), '[Script Info]', 'utf8');
    writeStrm(path.join(s01Dir, '航海王 (1999) - S02E03.strm'), 'pc00000000203');
    writeStrm(path.join(showDir, '航海王 (1999) - S03E01.strm'), 'pc00000000301');

    const onePieceSub = makeOnePieceSub();
    const scan1 = await scanLocalStrmAuditReal({
      strmRoot: tmpRoot,
      strmBaseUrl: 'http://127.0.0.1:3000',
      strmSecret: '',
      subs: [onePieceSub],
      categoryDirs: DEFAULT_CATEGORY_DIRS,
    });
    assert.equal(scan1.ok, true);
    const seasonItems = scan1.items.filter((i) => i.kind === 'season_misaligned');
    assert.equal(seasonItems.length, 2, 'Expected 2 grouped season_misaligned items');
    assert.ok(seasonItems.every((i) => i.canManualPick === false));

    const applyRes = await applyLocalStrmRectifyReal({
      strmRoot: tmpRoot,
      strmBaseUrl: 'http://127.0.0.1:3000',
      strmSecret: '',
      selectedItems: seasonItems.map((i) => ({ id: i.id, title: i.title, plan: scan1.plans[i.id] })),
    });
    assert.equal(applyRes.succeeded, 2);
    assert.equal(applyRes.failed, 0);

    assert.equal(fs.existsSync(path.join(showDir, 'Season 01', '航海王 (1999) - S01E01.strm')), true);
    assert.equal(fs.existsSync(path.join(showDir, 'Season 02', '航海王 (1999) - S02E04.strm')), true);
    assert.equal(fs.existsSync(path.join(showDir, 'Season 02', '航海王 (1999) - S02E04.zh.ass')), true);
    assert.equal(fs.existsSync(path.join(showDir, 'Season 02', '航海王 (1999) - S02E03.strm')), true);
    assert.equal(fs.existsSync(path.join(showDir, 'Season 03', '航海王 (1999) - S03E01.strm')), true);
    assert.equal(fs.existsSync(path.join(showDir, 'Season 01', '航海王 (1999) - S01E065.strm')), false);
    assert.equal(fs.existsSync(path.join(showDir, 'Season 01', '航海王 (1999) - S01E065.zh.ass')), false);

    const scan2 = await scanLocalStrmAuditReal({
      strmRoot: tmpRoot,
      strmBaseUrl: 'http://127.0.0.1:3000',
      strmSecret: '',
      subs: [onePieceSub],
      categoryDirs: DEFAULT_CATEGORY_DIRS,
    });
    assert.equal(scan2.items.filter((i) => i.kind === 'season_misaligned').length, 0);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 6. Phase Ordering & sanitizeSeasonMap Validation
// ---------------------------------------------------------------------------
test('sortRectifyExecItemsByPhase orders dir moves before file moves, rewrites, and deletes stably', () => {
  const input = [
    { id: 'del1', plan: { op: 'trash_files' } },
    { id: 'rw1', plan: { op: 'local_rewrite_strm' } },
    { id: 'file1', plan: { op: 'route_video_to_sub' } },
    { id: 'dir1', plan: { op: 'move_or_merge_dir' } },
    { id: 'dir2', plan: { op: 'local_move_dir' } },
    { id: 'file2', plan: { op: 'local_move_files_batch' } },
    { id: 'del2', plan: { op: 'local_delete_files' } },
  ];
  const sorted = sortRectifyExecItemsByPhase(input).map((x) => x.id);
  assert.deepEqual(sorted, ['dir1', 'dir2', 'file1', 'file2', 'rw1', 'del1', 'del2']);
});

test('sanitizeSeasonMap validates season bounds and strips malformed entries', () => {
  assert.equal(sanitizeSeasonMap(null), undefined);
  assert.equal(sanitizeSeasonMap([]), undefined);
  const cleaned = sanitizeSeasonMap([
    { season_number: 1, episode_count: 24, name: '第一季' },
    { season_number: -1, episode_count: 10 }, // invalid negative
    { season_number: 2, episode_count: 0 }, // invalid 0 episodes
    { season_number: 2, episode_count: 16, name: '第二季' },
    'bad-row',
  ]);
  assert.deepEqual(cleaned, [
    { season_number: 1, episode_count: 24, name: '第一季' },
    { season_number: 2, episode_count: 16, name: '第二季' },
  ]);
});

// ---------------------------------------------------------------------------
// 7. Simultaneous Multi-Phase Local STRM Rectify (Reverse Order Input)
// ---------------------------------------------------------------------------
test('Local STRM Rectify executes misclassified_dir + season_misaligned + broken_strm cleanly even when selected in reverse order', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cloudsub-strm-multiphase-test-'));
  try {
    // Wrong category dir (剧集/日韩剧 instead of 动漫/日本动漫) containing:
    //  - S01E01 with broken/old base URL (broken_strm)
    //  - S01E065 with broken/old base URL AND absolute-episode season overflow (season_misaligned + broken_strm)
    const wrongShowDir = path.join(tmpRoot, '剧集', '日韩剧', '航海王 (1999) {tmdb-37854}');
    const s01Dir = path.join(wrongShowDir, 'Season 01');
    fs.mkdirSync(s01Dir, { recursive: true });

    const oldUrl = (pc: string) => `http://old-host:3000/api/strm/play?pc=${pc}\n`;
    fs.writeFileSync(path.join(s01Dir, '航海王 (1999) - S01E01.strm'), oldUrl('pc10000000001'), 'utf8');
    fs.writeFileSync(path.join(s01Dir, '航海王 (1999) - S01E065.strm'), oldUrl('pc10000000065'), 'utf8');

    const onePieceSub = makeOnePieceSub();
    const scan1 = await scanLocalStrmAuditReal({
      strmRoot: tmpRoot,
      strmBaseUrl: 'http://new-host:3000',
      strmSecret: 'my-secret',
      subs: [onePieceSub],
      categoryDirs: DEFAULT_CATEGORY_DIRS,
    });
    assert.equal(scan1.ok, true);

    const dirItem = scan1.items.find((i) => i.kind === 'misclassified_dir');
    const seasonItem = scan1.items.find((i) => i.kind === 'season_misaligned');
    const brokenItem = scan1.items.find((i) => i.kind === 'broken_strm');
    assert.ok(dirItem, 'Expected misclassified_dir issue');
    assert.ok(seasonItem, 'Expected season_misaligned issue');
    assert.ok(brokenItem, 'Expected broken_strm issue');

    // Deliberately pass in REVERSE order: broken_strm -> season_misaligned -> misclassified_dir
    const reverseSelected = [brokenItem, seasonItem, dirItem].map((i) => ({
      id: i.id,
      title: i.title,
      plan: scan1.plans[i.id],
    }));

    const applyRes = await applyLocalStrmRectifyReal({
      strmRoot: tmpRoot,
      strmBaseUrl: 'http://new-host:3000',
      strmSecret: 'my-secret',
      selectedItems: reverseSelected,
    });
    assert.equal(applyRes.succeeded, 3, `Expected all 3 multi-phase items to succeed, got ${JSON.stringify(applyRes.results)}`);
    assert.equal(applyRes.failed, 0);

    const canonicalShowDir = path.join(tmpRoot, '动漫', '日本动漫', '航海王 (1999) {tmdb-37854}');
    const ep1Path = path.join(canonicalShowDir, 'Season 01', '航海王 (1999) - S01E01.strm');
    const ep65MovedPath = path.join(canonicalShowDir, 'Season 02', '航海王 (1999) - S02E04.strm');
    assert.equal(fs.existsSync(wrongShowDir), false, 'Old wrong-category dir should be pruned');
    assert.equal(fs.existsSync(ep1Path), true, 'S01E01 should exist under canonical Anime dir');
    assert.equal(fs.existsSync(ep65MovedPath), true, 'S01E065 should be remapped to Season 02/S02E04 under canonical Anime dir');

    // Both moved files must ALSO have been rewritten to new-host + signed URL in Phase 3!
    const ep1Content = fs.readFileSync(ep1Path, 'utf8');
    const ep65Content = fs.readFileSync(ep65MovedPath, 'utf8');
    assert.match(ep1Content, /^http:\/\/new-host:3000\/api\/strm\/play\?.*sign=/);
    assert.match(ep65Content, /^http:\/\/new-host:3000\/api\/strm\/play\?.*sign=/);

    const scan2 = await scanLocalStrmAuditReal({
      strmRoot: tmpRoot,
      strmBaseUrl: 'http://new-host:3000',
      strmSecret: 'my-secret',
      subs: [onePieceSub],
      categoryDirs: DEFAULT_CATEGORY_DIRS,
    });
    assert.equal(scan2.items.length, 0, `Expected 0 remaining issues after multi-phase apply, got ${JSON.stringify(scan2.items)}`);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 8. LibraryRectifyService: Restart Cache Persistence & Partial-Apply Pruning
// ---------------------------------------------------------------------------
test('LibraryRectifyService persists scan cache to SQLite and prunes applied items across restarts', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cloudsub-rectify-svc-test-'));
  const dbPath = path.join(tmpDir, 'test.db');
  const strmRoot = path.join(tmpDir, 'strm');
  try {
    // Create two independent issues:
    //  1) misclassified_dir + broken_strm under wrong category
    //  2) season_misaligned S01E065
    const wrongShowDir = path.join(strmRoot, '剧集', '日韩剧', '航海王 (1999) {tmdb-37854}');
    const s01Dir = path.join(wrongShowDir, 'Season 01');
    fs.mkdirSync(s01Dir, { recursive: true });
    fs.writeFileSync(
      path.join(s01Dir, '航海王 (1999) - S01E01.strm'),
      'http://127.0.0.1:3000/api/strm/play?pc=pc20000000001\n',
      'utf8'
    );
    fs.writeFileSync(
      path.join(s01Dir, '航海王 (1999) - S01E065.strm'),
      'http://127.0.0.1:3000/api/strm/play?pc=pc20000000065\n',
      'utf8'
    );

    const onePieceSub = makeOnePieceSub();
    const makeCtx = (db: CloudSubDatabase) => ({
      db,
      getConfig: () => ({
        library_root_cid: '0',
        library_root_path: '/媒体库',
        cdir_cid: '',
        cdir_path: '/中转待整理',
        category_dirs: DEFAULT_CATEGORY_DIRS,
        tmdb_base: 'https://api.themoviedb.org/3',
        upgrade_delete_old: false,
        strm_dir: strmRoot,
        strm_base_url: 'http://127.0.0.1:3000',
        strm_enable: true,
        instant_temp_subdir: '_temp',
        emby_auto_refresh: false,
        emby_url: '',
      }),
      getSecrets: () => ({
        cookie115: '',
        tmdb_api_key: '',
        strm_secret: '',
        emby_api_key: '',
      }),
      getSubs: () => [onePieceSub],
      getPending: () => [],
      getWordsReplaceText: () => '',
      getProtected115Cids: () => new Set<string>(),
      applyRectifySubCorrections: () => 0,
      reconcileAllSubscriptionsRealCounts: () => {},
      addLog: () => {},
      persist: () => {},
    });

    const db1 = new CloudSubDatabase(dbPath);
    const svc1 = new LibraryRectifyService(makeCtx(db1));
    const scan1 = await svc1.scanLibraryRectifyLocalStrm();
    assert.equal(scan1.ok, true);
    assert.ok(scan1.items.length >= 2, `Expected >= 2 issues, got ${scan1.items.length}`);

    const dirItem = scan1.items.find((i) => i.kind === 'misclassified_dir')!;
    const seasonItem = scan1.items.find((i) => i.kind === 'season_misaligned')!;
    assert.ok(dirItem && seasonItem);

    // Apply ONLY the directory move (1 of N items)
    const partialRes = await svc1.applyRectify(scan1.scanId, [dirItem.id]);
    assert.equal(partialRes.succeeded, 1);
    assert.equal(partialRes.failed, 0);

    // Simulate container restart with fresh DB + fresh service instance
    const db2 = new CloudSubDatabase(dbPath);
    const svc2 = new LibraryRectifyService(makeCtx(db2));
    svc2.loadScanCacheFromDb();
    const restoredState = svc2.getTaskState();
    assert.equal(restoredState.phase, 'done');
    assert.equal(restoredState.scanResult?.scanId, scan1.scanId);
    assert.equal(
      restoredState.scanResult?.items.length,
      scan1.items.length - 1,
      'Applied dirItem must NOT resurrect after restart'
    );
    assert.equal(
      restoredState.scanResult?.items.some((i) => i.id === dirItem.id),
      false,
      'Applied dirItem should be absent after restart'
    );
    assert.equal(
      restoredState.scanResult?.items.some((i) => i.id === seasonItem.id),
      true,
      'Unapplied seasonItem should remain after restart'
    );

    // Re-applying already-done item must be safely rejected (plan was pruned)
    const doubleApply = await svc2.applyRectify(scan1.scanId, [dirItem.id]);
    assert.equal(doubleApply.ok, false);
    assert.equal(doubleApply.succeeded, 0);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 9. Cloud 115 Path Normalization & Season Map Dedup/Sorting
// ---------------------------------------------------------------------------
test('splitCloudPathSegments strips virtual 115 root prefixes cleanly and sanitizeSeasonMap deduplicates', () => {
  assert.deepEqual(splitCloudPathSegments('/115根目录/媒体库/动漫/日本动漫'), ['媒体库', '动漫', '日本动漫']);
  assert.deepEqual(splitCloudPathSegments('根目录/剧集/国产剧/'), ['剧集', '国产剧']);
  assert.deepEqual(splitCloudPathSegments('/媒体库/电影/'), ['媒体库', '电影']);

  // Deduplicate season_number keeping highest episode_count and sort ascending
  const deduped = sanitizeSeasonMap([
    { season_number: 3, episode_count: 15, name: '冬岛篇' },
    { season_number: 1, episode_count: 20, name: '旧缓存' },
    { season_number: 1, episode_count: 61, name: '东海篇' },
    { season_number: 2, episode_count: 16, name: '' },
  ]);
  assert.deepEqual(deduped, [
    { season_number: 1, episode_count: 61, name: '东海篇' },
    { season_number: 2, episode_count: 16, name: 'Season 2' },
    { season_number: 3, episode_count: 15, name: '冬岛篇' },
  ]);
});

// ---------------------------------------------------------------------------
// 10. Scheduler Non-Blocking Isolation, Error Sync & Stale-Lock Recovery
// ---------------------------------------------------------------------------
test('scheduler isolates slow jobs, advances AI with 0 pending, handles throws, and recovers stale locks', async () => {
  const origPersist = store.persist.bind(store);
  const origFlush = store.flushPersist.bind(store);
  const origSyncEmby = store.syncEmbyLibraryReal.bind(store);
  const origSkipWatch = store.runSkipWatchReal.bind(store);
  const origInstantClean = store.cleanupExpiredInstantTempReal.bind(store);
  const origDaily = store.runDailyReport.bind(store);
  const origCfg = structuredClone(store.cfg);
  const origSecrets = structuredClone(store.secrets);
  const origJobs = structuredClone(store.jobs);
  const origPending = structuredClone(store.pending);
  const origLogsLen = store.logs.length;

  let releaseSlowEmby!: () => void;
  const slowEmbyPromise = new Promise<{ items: number; files: number; live: boolean; msg: string }>((resolve) => {
    releaseSlowEmby = () => resolve({ items: 1, files: 1, live: true, msg: 'slow emby ok' });
  });

  try {
    // Prevent test from mutating disk SQLite state
    store.persist = () => {};
    store.flushPersist = () => {};
    resetSchedulerStateForTest();

    store.cfg.jobs_enable = true;
    store.cfg.emby_server_mode = 'proxy';
    store.cfg.emby_url = 'http://127.0.0.1:8096';
    store.secrets.emby_api_key = 'test-key';
    store.cfg.pansou_url = '';
    store.secrets.cookie115 = '';
    store.secrets.ali_refresh_token = '';
    store.cfg.llm_base = 'http://127.0.0.1:11434/v1';
    store.cfg.instant_enable = true;
    store.cfg.daily_report_last_date = '2099-12-31';
    store.pending = []; // 0 waiting items: AI job must still advance cleanly without calling LLM

    for (const j of store.jobs) {
      j.last_run_at = 0;
      j.last_status = 'idle';
    }

    let skipWatchCalled = 0;
    let instantCalled = 0;
    store.syncEmbyLibraryReal = () => slowEmbyPromise;
    store.runSkipWatchReal = () => {
      skipWatchCalled += 1;
      const j = store.jobs.find((x) => x.key === 'skipwatch');
      if (j) {
        j.last_run_at = Math.floor(Date.now() / 1000);
        j.last_status = 'ok';
        j.last_summary = 'mock skipwatch ok';
      }
      return { ok: true, count: 0, msg: 'mock skipwatch ok' };
    };
    store.cleanupExpiredInstantTempReal = async () => {
      instantCalled += 1;
      return { ok: true, cleanedTasks: 0, removedFiles: 0, msg: 'mock instant ok' };
    };
    store.runDailyReport = async () => ({ ok: true, pushed: false, msg: 'ok', report: '' });

    // Tick 1 (non-blocking): launches slow emby_sync + fast skipwatch/instant_cleanup/ai independently
    const launched = await runScheduledTick({ awaitAll: false });
    assert.ok(launched.includes('emby_sync'), 'emby_sync should launch');
    assert.ok(launched.includes('skipwatch'), 'skipwatch should launch alongside slow emby_sync');
    assert.ok(launched.includes('instant_cleanup'), 'instant_cleanup should launch alongside slow emby_sync');
    assert.ok(launched.includes('ai'), 'ai should launch even when pending queue is empty');

    // Give fast microtasks a brief tick to finish while emby_sync is still hanging
    await new Promise((r) => setTimeout(r, 40));

    store.syncJobsWithConfig();
    const now = Math.floor(Date.now() / 1000);
    const embyJob = store.jobs.find((j) => j.key === 'emby_sync')!;
    const skipJob = store.jobs.find((j) => j.key === 'skipwatch')!;
    const aiJob = store.jobs.find((j) => j.key === 'ai')!;
    const instantJob = store.jobs.find((j) => j.key === 'instant_cleanup')!;

    assert.equal(embyJob.running, true, 'slow emby_sync must expose running=true');
    assert.equal(embyJob.next_run_at, undefined, 'running job must not display misleading 1-min countdown');
    assert.equal(skipWatchCalled, 1, 'skipwatch must complete even while emby_sync is hung');
    assert.equal(instantCalled, 1, 'instant_cleanup must complete even while emby_sync is hung');
    assert.ok(skipJob.last_run_at > 0 && (skipJob.next_run_at || 0) > now + 60, 'skipwatch must advance next_run_at');
    assert.ok(
      instantJob.last_run_at > 0 && (instantJob.next_run_at || 0) > now + 60,
      'instant_cleanup must advance next_run_at'
    );
    assert.ok(
      aiJob.last_run_at > 0 && (aiJob.next_run_at || 0) > now + 60,
      'ai job with 0 pending must advance next_run_at instead of sticking at 1 min'
    );

    // Release slow emby_sync and verify lock clears cleanly
    releaseSlowEmby();
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(store.isJobRunning('emby_sync'), false, 'emby_sync lock should clear on resolve');

    // Exception path: throwing job MUST still update last_run_at, last_status='warn', and advance next_run_at
    resetSchedulerStateForTest();
    embyJob.last_run_at = 0;
    store.syncEmbyLibraryReal = async () => {
      throw new Error('simulated upstream timeout');
    };
    const launchedErr = await runScheduledTick({ awaitAll: true });
    assert.ok(launchedErr.includes('emby_sync'));
    assert.equal(store.isJobRunning('emby_sync'), false);
    assert.equal(embyJob.last_status, 'warn');
    assert.ok(embyJob.last_run_at > 0, 'throwing job must still advance last_run_at to avoid 1-min trap');
    assert.ok((embyJob.next_run_at || 0) > now + 60, 'throwing job must advance next_run_at to next interval');

    // Stale-lock watchdog recovery: simulate a job stuck running for > 20 minutes
    const staleStart = now - 25 * 60;
    store.setJobRunning('emby_sync', staleStart);
    embyJob.last_run_at = staleStart - 3600;
    await runScheduledTick({ awaitAll: true, nowSecOverride: now });
    assert.equal(store.isJobRunning('emby_sync'), false, 'stale lock (>20m) must be reclaimed automatically');
    assert.equal(embyJob.last_run_at, now, 'reclaimed stale job must advance last_run_at');
    assert.equal(embyJob.last_status, 'warn');
  } finally {
    releaseSlowEmby();
    resetSchedulerStateForTest();
    store.persist = origPersist;
    store.flushPersist = origFlush;
    store.syncEmbyLibraryReal = origSyncEmby;
    store.runSkipWatchReal = origSkipWatch;
    store.cleanupExpiredInstantTempReal = origInstantClean;
    store.runDailyReport = origDaily;
    store.cfg = origCfg;
    store.secrets = origSecrets;
    store.jobs = origJobs;
    store.pending = origPending;
    store.logs = store.logs.slice(store.logs.length - origLogsLen);
    store.syncJobsWithConfig();
  }
});

// ---------------------------------------------------------------------------
// 13. Out-of-range foreign episodes (e.g. 斗破苍穹 E1001~E1010 in a 200-ep show)
// ---------------------------------------------------------------------------
test('foreign out-of-range episodes (E1000+ in 200-ep show) flagged as grouped delete, NOT renamed', async () => {
  const doupoSeasons: TmdbSeasonInfo[] = [
    { season_number: 1, episode_count: 12, name: '第一季' },
    { season_number: 2, episode_count: 12, name: '第二季' },
    { season_number: 3, episode_count: 12, name: '第三季' },
    { season_number: 4, episode_count: 24, name: '第四季' },
    { season_number: 5, episode_count: 140, name: '年番' },
  ];

  // Bounded absolute mapper must reject wildly out-of-range E1050 and any >total E205 under zero grace
  assert.equal(mapAbsoluteEpisodeToTmdbSeason('1050', doupoSeasons), null);
  assert.equal(shouldRemapExplicitSeasonAsAbsolute(5, '1050', doupoSeasons), false);
  assert.equal(mapAbsoluteEpisodeToTmdbSeason('205', doupoSeasons), null);
  // While still mapping legitimate in-bounds episodes up to total=200 (200 -> S05E140)
  assert.deepEqual(mapAbsoluteEpisodeToTmdbSeason('200', doupoSeasons), {
    season: 5,
    episode: '140',
    mappedFromAbsolute: 200,
  });

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cloudsub-foreign-ep-'));
  try {
    const s5Dir = path.join(tmpDir, '动漫', '国产动画', '斗破苍穹 (2017) [tmdbid=70515]', 'Season 05');
    fs.mkdirSync(s5Dir, { recursive: true });
    // Legitimate S05E01..S05E03
    for (let i = 1; i <= 3; i++) {
      fs.writeFileSync(
        path.join(s5Dir, `斗破苍穹 - S05E${String(i).padStart(2, '0')}.strm`),
        `http://127.0.0.1:3000/api/strm/play?pc=ok${i}\n`
      );
    }
    // 10 foreign E1001..E1010 files mistakenly ingested from another show
    for (let i = 1001; i <= 1010; i++) {
      fs.writeFileSync(
        path.join(s5Dir, `斗破苍穹 - S05E${i}.strm`),
        `http://127.0.0.1:3000/api/strm/play?pc=bad${i}\n`
      );
    }

    const doupoSub = makeOnePieceSub({
      id: 705,
      tmdb_id: 70515,
      title: '斗破苍穹',
      official: '斗破苍穹',
      year: '2017',
      region: '华语',
      total_eps: 200,
      season_map: doupoSeasons,
      tmdb_status: 'Returning Series',
    });

    const scan = await scanLocalStrmAuditReal({
      strmRoot: tmpDir,
      strmBaseUrl: 'http://127.0.0.1:3000',
      strmSecret: '',
      subs: [doupoSub],
      categoryDirs: DEFAULT_CATEGORY_DIRS,
    });

    const foreignBatch = scan.items.filter((i) => i.kind === 'mixed_wrong_video');
    const seasonMisaligned = scan.items.filter((i) => i.kind === 'season_misaligned');
    assert.equal(seasonMisaligned.length, 0, 'E1001~E1010 must NEVER be renamed via season_misaligned');
    assert.equal(foreignBatch.length, 1, '10 foreign episodes should collapse into 1 grouped delete item');
    assert.equal(foreignBatch[0].fileCount, 10);
    assert.equal(foreignBatch[0].selectedByDefault, true);
    const plan = scan.plans[foreignBatch[0].id];
    assert.equal(plan?.op, 'local_delete_files');
    if (plan?.op === 'local_delete_files') {
      assert.equal(plan.relFiles.length, 10);
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 14. Complete (1) / （1） / 副本 duplicate detection + solo orphan (1) rename
// ---------------------------------------------------------------------------
test('catches all (1)/（1）/副本 duplicate files (even with >5% size diff) and cleans solo orphan (1)', async () => {
  const mkFile = (fid: string, name: string, size: number) => ({
    fid,
    cid: 'folder1',
    pid: 'folder1',
    pickCode: `pc_${fid}`,
    name,
    isDir: false,
    size,
  });

  // 14a. select115DuplicateEpisodeDeletions unit checks
  const dupes = select115DuplicateEpisodeDeletions(
    [
      mkFile('a1', '斗破苍穹 - S05E12.mp4', 1_000_000_000),
      mkFile('a2', '斗破苍穹 - S05E12(1).mp4', 1_090_000_000), // slightly larger (1) copy!
      mkFile('b1', '斗破苍穹 - S05E13_4K.mkv', 2_000_000_000),
      mkFile('b2', '斗破苍穹 - S05E13_4K（1）.mkv', 1_850_000_000), // 7.5% size diff + full-width （1）
      mkFile('c1', '第14集.mp4', 800_000_000),
      mkFile('c2', '第14集 - 副本.mp4', 750_000_000),
      mkFile('d1', '15.mp4', 600_000_000),
      mkFile('d2', '15(1).mp4', 590_000_000),
    ],
    'tv'
  );
  const deletedIds = new Set(dupes.map((d) => d.candidate.fid));
  assert.ok(deletedIds.has('a2'), 'should catch S05E12(1).mp4 even if slightly larger');
  assert.ok(deletedIds.has('b2'), 'should catch S05E13_4K（1）.mkv with 7.5% size diff');
  assert.ok(deletedIds.has('c2'), 'should catch 第14集 - 副本.mp4');
  assert.ok(deletedIds.has('d2'), 'should catch bare 15(1).mp4');
  assert.equal(dupes.length, 4);

  // 14b. Local STRM rectify: paired (1) -> delete duplicate_file; solo orphan (1) -> clean filename_rename
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cloudsub-dup-suffix-'));
  try {
    const s1Dir = path.join(tmpDir, '动漫', '国产动画', '灵笼 (2019) [tmdbid=91097]', 'Season 01');
    fs.mkdirSync(s1Dir, { recursive: true });
    fs.writeFileSync(path.join(s1Dir, '灵笼 - S01E01.strm'), 'http://127.0.0.1:3000/api/strm/play?pc=pc91097000001\n');
    fs.writeFileSync(path.join(s1Dir, '灵笼 - S01E01（1）.strm'), 'http://127.0.0.1:3000/api/strm/play?pc=pc9109700001d\n');
    fs.writeFileSync(path.join(s1Dir, '灵笼 - S01E02(1).strm'), 'http://127.0.0.1:3000/api/strm/play?pc=pc91097000002\n');

    const linglongSub = makeOnePieceSub({
      id: 910,
      tmdb_id: 91097,
      title: '灵笼',
      official: '灵笼',
      year: '2019',
      region: '华语',
      total_eps: 28,
      season_map: [
        { season_number: 1, episode_count: 16, name: '第一季' },
        { season_number: 2, episode_count: 12, name: '第二季' },
      ],
    });

    const scan = await scanLocalStrmAuditReal({
      strmRoot: tmpDir,
      strmBaseUrl: 'http://127.0.0.1:3000',
      strmSecret: '',
      subs: [linglongSub],
      categoryDirs: DEFAULT_CATEGORY_DIRS,
    });

    const dupItem = scan.items.find(
      (i) => i.kind === 'duplicate_episode' && scan.plans[i.id]?.op === 'local_delete_files'
    );
    const orphanRename = scan.items.find(
      (i) => i.kind === 'duplicate_episode' && scan.plans[i.id]?.op === 'local_move_file'
    );
    assert.ok(dupItem, 'paired S01E01（1）.strm should be flagged as duplicate_episode deletion');
    assert.equal(dupItem?.selectedByDefault, true);
    assert.ok(orphanRename, 'solo orphan S01E02(1).strm should be flagged for clean in-place rename');
    assert.ok(orphanRename?.targetPath.endsWith('灵笼 - S01E02.strm'));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 15. TMDB Episode Group binding + episode overflow + preview-in-season (灵笼)
// ---------------------------------------------------------------------------
test('TMDB Episode Group URL parsing, SQLite persistence, episode overflow & preview-in-season (灵笼)', async () => {
  // 15a. Exact URL format from user
  const egUrl =
    'https://www.themoviedb.org/tv/91097-ling-long/episode_group/613b1e8307faa20086bd38a5/group/613b1eabe27260002a94d9dd';
  assert.equal(extractTmdbEpisodeGroupId(egUrl), '613b1e8307faa20086bd38a5');
  assert.equal(extractTmdbEpisodeGroupId('613b1e8307faa20086bd38a5'), '613b1e8307faa20086bd38a5');
  assert.equal(extractTmdbEpisodeGroupId('not-a-group-id'), '');

  // 15b. SQLite persistence roundtrip for tmdb_episode_group_id / tmdb_episode_group_name
  const dbDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cloudsub-eg-db-'));
  const strmDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cloudsub-linglong-'));
  try {
    const dbPath = path.join(dbDir, 'test.sqlite');
    const db1 = new CloudSubDatabase(dbPath);
    const baseSub = makeOnePieceSub({
      id: 91097,
      tmdb_id: 91097,
      title: '灵笼',
      official: '灵笼',
      year: '2019',
      region: '华语',
      total_eps: 28,
      tmdb_episode_group_id: '613b1e8307faa20086bd38a5',
      tmdb_episode_group_name: 'B站播出版',
      season_map: [
        { season_number: 1, episode_count: 16, name: '第一季' },
        { season_number: 2, episode_count: 12, name: '第二季' },
      ],
    });
    db1.saveAll({
      cfg: {},
      secrets: {},
      wordsReplaceText: '',
      subs: [baseSub],
      found: [],
      pending: [],
      suspects: [],
      library: [],
      ingested: [],
      archiveLedger: [],
      instantTasks: [],
      logs: [],
      jobs: [],
    });

    const db2 = new CloudSubDatabase(dbPath);
    const loaded = db2.loadSnapshot();
    assert.equal(loaded.subs?.[0]?.tmdb_episode_group_id, '613b1e8307faa20086bd38a5');
    assert.equal(loaded.subs?.[0]?.tmdb_episode_group_name, 'B站播出版');
    assert.equal(loaded.subs?.[0]?.total_eps, 28);

    // 15c. Build 灵笼 folder with S01(16) + S02(12) + S02 preview ("第二季前瞻") = 29 files
    const showDir = path.join(strmDir, '动漫', '国产动画', '灵笼 (2019) [tmdbid=91097]');
    const s1Dir = path.join(showDir, 'Season 01');
    const s2Dir = path.join(showDir, 'Season 02');
    fs.mkdirSync(s1Dir, { recursive: true });
    fs.mkdirSync(s2Dir, { recursive: true });
    for (let i = 1; i <= 16; i++) {
      fs.writeFileSync(
        path.join(s1Dir, `灵笼 - S01E${String(i).padStart(2, '0')}.strm`),
        `http://127.0.0.1:3000/api/strm/play?pc=pc91097s1e${String(i).padStart(2, '0')}\n`
      );
    }
    for (let i = 1; i <= 12; i++) {
      fs.writeFileSync(
        path.join(s2Dir, `灵笼 - S02E${String(i).padStart(2, '0')}.strm`),
        `http://127.0.0.1:3000/api/strm/play?pc=pc91097s2e${String(i).padStart(2, '0')}\n`
      );
    }
    fs.writeFileSync(
      path.join(s2Dir, '灵笼 - 第二季前瞻.strm'),
      'http://127.0.0.1:3000/api/strm/play?pc=pc91097s2pv01\n'
    );

    // Case A: Under TMDB default (S01=12, S02=12, total=24) -> S01E13..16 overflow + preview_in_season caught!
    const defaultSub = makeOnePieceSub({
      id: 911,
      tmdb_id: 91097,
      title: '灵笼',
      official: '灵笼',
      year: '2019',
      region: '华语',
      total_eps: 24,
      tmdb_status: 'Ended',
      season_map: [
        { season_number: 1, episode_count: 12, name: '第一季' },
        { season_number: 2, episode_count: 12, name: '第二季' },
      ],
    });
    const scanDefault = await scanLocalStrmAuditReal({
      strmRoot: strmDir,
      strmBaseUrl: 'http://127.0.0.1:3000',
      strmSecret: '',
      subs: [defaultSub],
      categoryDirs: DEFAULT_CATEGORY_DIRS,
    });
    const overflowItems = scanDefault.items.filter((i) => i.kind === 'mixed_wrong_video');
    const previewItems = scanDefault.items.filter(
      (i) => i.kind === 'season_misaligned' && i.currentPath.includes('前瞻')
    );
    assert.ok(overflowItems.length >= 1, 'S01E13..16 exceeding TMDB default 12 eps must be flagged as overflow');
    assert.equal(overflowItems[0].fileCount, 4, '4 overflow episodes (S01E13..16) grouped together');
    assert.ok(overflowItems[0].reason.includes('剧集组'), 'overflow reason should hint about TMDB Episode Group');
    assert.equal(previewItems.length, 1, '第二季前瞻 in Season 02 should be routed to Season 00');
    assert.ok(previewItems[0].targetPath.includes('Season 00'));

    // Case B: Under bound TMDB Episode Group (S01=16, S02=12, total=28) -> ZERO overflow, preview STILL caught!
    const scanEg = await scanLocalStrmAuditReal({
      strmRoot: strmDir,
      strmBaseUrl: 'http://127.0.0.1:3000',
      strmSecret: '',
      subs: [baseSub],
      categoryDirs: DEFAULT_CATEGORY_DIRS,
    });
    const overflowAfterEg = scanEg.items.filter((i) => i.kind === 'mixed_wrong_video');
    const previewAfterEg = scanEg.items.filter(
      (i) => i.kind === 'season_misaligned' && i.currentPath.includes('前瞻')
    );
    assert.equal(overflowAfterEg.length, 0, 'with bound Episode Group (16+12=28), all 28 episodes must pass cleanly');
    assert.equal(previewAfterEg.length, 1, '第二季前瞻 must still be flagged and moved to Season 00');
  } finally {
    fs.rmSync(dbDir, { recursive: true, force: true });
    fs.rmSync(strmDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 16. Pre-ingest strengthening: preview/前瞻 -> Season 00 & E1000+ bounds guard
// ---------------------------------------------------------------------------
test('pre-ingest routes previews/前瞻 to Season 00 and rejects wildly out-of-range foreign episodes', () => {
  const linglongSeasons: TmdbSeasonInfo[] = [
    { season_number: 1, episode_count: 16, name: '第一季' },
    { season_number: 2, episode_count: 12, name: '第二季' },
  ];
  const pvEval = evaluateMatchAndNaming({
    subTitle: '灵笼',
    tmdbId: 91097,
    mediaType: 'tv',
    subYear: '2019',
    region: '华语',
    genres: ['动画'],
    note: '灵笼 - 第二季前瞻.mkv',
    fileNameOnly: '灵笼 - 第二季前瞻.mkv',
    seasonMap: linglongSeasons,
    ext: 'mkv',
  });
  assert.equal(pvEval.is_special, true, '前瞻 video should be flagged as special before ingest');
  assert.ok(
    pvEval.archive_path.includes('Season 00/'),
    `前瞻 video should archive directly into Season 00, got: ${pvEval.archive_path}`
  );

  // Regular episode must NOT be forced to Season 00
  const regularEval = evaluateMatchAndNaming({
    subTitle: '灵笼',
    tmdbId: 91097,
    mediaType: 'tv',
    subYear: '2019',
    region: '华语',
    genres: ['动画'],
    note: '灵笼.S02E05.2160p.WEB-DL.mkv',
    fileNameOnly: '灵笼.S02E05.2160p.WEB-DL.mkv',
    seasonMap: linglongSeasons,
    ext: 'mkv',
  });
  assert.equal(regularEval.is_special, false);
  assert.ok(regularEval.archive_path.includes('Season 02/'));

  const doupoSeasons: TmdbSeasonInfo[] = [
    { season_number: 1, episode_count: 12 },
    { season_number: 2, episode_count: 12 },
    { season_number: 3, episode_count: 12 },
    { season_number: 4, episode_count: 24 },
    { season_number: 5, episode_count: 140 },
  ];
  assert.equal(
    isWildlyOutOfRangeEpisodeForSeries(5, '1050', doupoSeasons, 200),
    true,
    'S05E1050 in a 200-ep show must be rejected pre-ingest'
  );
  assert.equal(
    isWildlyOutOfRangeEpisodeForSeries(5, '140', doupoSeasons, 200),
    false,
    'legitimate S05E140 must be allowed'
  );
  assert.equal(
    isWildlyOutOfRangeEpisodeForSeries(5, '141', doupoSeasons, 200),
    true,
    'over-cap S05E141 must be rejected under zero ongoing grace'
  );
  assert.equal(
    isWildlyOutOfRangeEpisodeForSeries(5, '148', doupoSeasons, 200),
    true,
    'over-cap S05E148 must be rejected under zero ongoing grace'
  );
});

// ---------------------------------------------------------------------------
// 17. 115 batch trash_files -> local STRM + subtitle cleanup & single-show scan
// ---------------------------------------------------------------------------
test('115 batch trash_files unlinks non-manifest local STRMs + companion subtitles, and single-show audit isolates target show', async () => {
  const strmDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cloudsub-strm-sync-'));
  try {
    const doupoS5 = path.join(strmDir, '动漫', '国产动画', '斗破苍穹 (2017) [tmdbid=70515]', 'Season 05');
    const siblingS1 = path.join(strmDir, '动漫', '国产动画', '灵笼 (2019) [tmdbid=91097]', 'Season 01');
    fs.mkdirSync(doupoS5, { recursive: true });
    fs.mkdirSync(siblingS1, { recursive: true });

    // Create legitimate S05E01 plus 5 foreign E1001..E1005 STRMs + companion subtitle (NOT in manifest)
    fs.writeFileSync(path.join(doupoS5, '斗破苍穹 - S05E01.strm'), 'http://127.0.0.1:3000/api/strm/play?pc=ok1\n');
    const badNames: string[] = [];
    for (let i = 1001; i <= 1005; i++) {
      const videoName = `斗破苍穹 - S05E${i}.mp4`;
      badNames.push(videoName);
      fs.writeFileSync(
        path.join(doupoS5, `斗破苍穹 - S05E${i}.strm`),
        `http://127.0.0.1:3000/api/strm/play?pc=bad${i}\n`
      );
    }
    fs.writeFileSync(path.join(doupoS5, '斗破苍穹 - S05E1001.zh.ass'), '[Script Info]\n');

    // Sibling show has an intentional preview inside Season 01 to test single-show isolation
    fs.writeFileSync(path.join(siblingS1, '灵笼 - S01E01.strm'), 'http://127.0.0.1:3000/api/strm/play?pc=ll1\n');
    fs.writeFileSync(path.join(siblingS1, '灵笼 - 第二季前瞻.strm'), 'http://127.0.0.1:3000/api/strm/play?pc=llpv\n');

    // 1) Test single-show isolation: scanning only 斗破苍穹 must NOT surface 灵笼's issue
    const doupoSub = makeOnePieceSub({
      id: 705,
      tmdb_id: 70515,
      title: '斗破苍穹',
      official: '斗破苍穹',
      year: '2017',
      region: '华语',
      total_eps: 200,
      season_map: [{ season_number: 5, episode_count: 140 }],
    });
    const linglongSub = makeOnePieceSub({
      id: 910,
      tmdb_id: 91097,
      title: '灵笼',
      official: '灵笼',
      year: '2019',
      region: '华语',
      total_eps: 24,
      season_map: [{ season_number: 1, episode_count: 12 }],
    });
    const singleScan = await scanLocalStrmAuditReal({
      strmRoot: strmDir,
      strmBaseUrl: 'http://127.0.0.1:3000',
      strmSecret: '',
      subs: [doupoSub, linglongSub],
      categoryDirs: DEFAULT_CATEGORY_DIRS,
      onlyShowRelDirs: ['动漫/国产动画/斗破苍穹 (2017) [tmdbid=70515]'],
    });
    assert.equal(singleScan.scannedShows, 1, 'single-show scan should inspect only 1 show');
    assert.ok(
      singleScan.items.every((it) => it.currentPath.includes('斗破苍穹')),
      'single-show scan must not leak sibling show items'
    );

    // 2) Test 115 batch trash_files -> local STRM sync fallback (by folderPath + fileNames)
    const syncRes = await syncLocalStrmForRectifiedPlansReal({
      strmRoot: strmDir,
      baseUrl: 'http://127.0.0.1:3000',
      secret: '',
      libraryRootPath: '/媒体库',
      executed: [
        {
          id: 'rect_batch_1',
          kind: 'mixed_wrong_video',
          currentPath: '/媒体库/动漫/国产动画/斗破苍穹 (2017) [tmdbid=70515]/Season 05 (5 个超范围异常集)',
          targetPath: '移入 115 回收站（清理 5 个疑似错剧/超集文件）',
          plan: {
            op: 'trash_files',
            fids: ['f1001', 'f1002', 'f1003', 'f1004', 'f1005'],
            folderPath: '/媒体库/动漫/国产动画/斗破苍穹 (2017) [tmdbid=70515]/Season 05',
            fileNames: badNames,
          },
        },
      ],
    });
    assert.equal(syncRes.ok, true);
    assert.equal(syncRes.removed, 5, 'all 5 batch-trashed STRMs must be removed locally');
    assert.equal(
      fs.existsSync(path.join(doupoS5, '斗破苍穹 - S05E01.strm')),
      true,
      'legitimate S05E01 STRM must remain untouched'
    );
    assert.equal(
      fs.existsSync(path.join(doupoS5, '斗破苍穹 - S05E1001.strm')),
      false,
      'foreign E1001 STRM must be deleted'
    );
    assert.equal(
      fs.existsSync(path.join(doupoS5, '斗破苍穹 - S05E1001.zh.ass')),
      false,
      'companion subtitle for deleted E1001 must also be cleaned up'
    );
  } finally {
    fs.rmSync(strmDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 18. Local STRM Sidecar NFO Scraper: TMDB Episode Group mapping, XML NFO & discovery
// ---------------------------------------------------------------------------
test('STRM sidecar NFO scraper maps Episode Group seasons/episodes, escapes XML cleanly, and discovers local STRM shows', () => {
  const parsed = parseTmdbEpisodeGroupToSeasonEpisodes({
    id: '613b1e8307faa20086bd38a5',
    name: 'B站播出版',
    groups: [
      {
        id: 'g_s1',
        name: '第一季（含终章）',
        order: 1,
        episodes: Array.from({ length: 16 }, (_, idx) => ({
          id: 9000 + idx + 1,
          name: idx < 12 ? `第${idx + 1}集` : `终章 第${idx - 11}集`,
          overview: idx === 12 ? '终章剧情 & <关键伏笔>' : '主线剧情',
          air_date: '2021-05-01',
          still_path: `/still_${idx + 1}.jpg`,
          vote_average: 8.9,
          runtime: 35,
          season_number: idx < 12 ? 1 : 0,
          episode_number: idx < 12 ? idx + 1 : idx - 11,
          order: idx,
        })),
      },
      {
        id: 'g_s2',
        name: '第二季',
        order: 2,
        episodes: Array.from({ length: 12 }, (_, idx) => ({
          id: 9200 + idx + 1,
          name: `第二季 第${idx + 1}集`,
          overview: '第二季剧情',
          air_date: '2025-05-23',
          still_path: `/s2_${idx + 1}.jpg`,
          vote_average: 9.1,
          runtime: 38,
          season_number: 2,
          episode_number: idx + 1,
          order: idx,
        })),
      },
    ],
  });

  assert.equal(parsed.episodes.size, 28, 'Episode Group should produce 16 + 12 = 28 mapped episodes');
  const s1e13 = parsed.episodes.get('S01E13');
  assert.ok(s1e13, 'S01E13 must exist in mapped Episode Group');
  assert.equal(s1e13.seasonNumber, 1);
  assert.equal(s1e13.episodeNumber, 13);
  assert.equal(s1e13.origSeason, 0, 'S01E13 remembers original TMDB Season 00 for zh-CN backfill');

  const epXml = buildEpisodeNfoXml(s1e13, '灵笼', { lockdata: true });
  assert.ok(epXml.includes('<season>1</season>'));
  assert.ok(epXml.includes('<episode>13</episode>'));
  assert.ok(epXml.includes('&amp; &lt;关键伏笔&gt;'), 'XML special characters must be escaped');
  assert.ok(epXml.includes('<lockdata>true</lockdata>'));

  const tvXml = buildTvShowNfoXml(
    {
      tmdbId: 91097,
      imdbId: 'tt10768532',
      tvdbId: '365692',
      title: '灵笼',
      originalTitle: '灵笼',
      overview: '末日科幻动画',
      premiered: '2019-07-13',
      year: '2019',
      rating: 8.8,
      genres: ['动画', '科幻'],
      studios: ['艺画开天'],
      actors: [{ name: '黄莺', role: '冉冰', order: 0 }],
      posterPath: '/poster.jpg',
      backdropPath: '/backdrop.jpg',
      episodeGroupId: '613b1e8307faa20086bd38a5',
      episodeGroupName: 'B站播出版',
      seasons: parsed.seasons,
      episodes: parsed.episodes,
    },
    { lockdata: true }
  );
  assert.ok(tvXml.includes('<tmdbid>91097</tmdbid>'));
  assert.ok(tvXml.includes('<lockdata>true</lockdata>'));

  const mvXml = buildMovieNfoXml(
    {
      tmdbId: 27205,
      imdbId: 'tt1375666',
      title: '盗梦空间',
      originalTitle: 'Inception',
      overview: '梦境潜行',
      premiered: '2010-07-16',
      year: '2010',
      rating: 8.4,
      runtime: 148,
      genres: ['科幻', '动作'],
      studios: ['Warner Bros.'],
      directors: ['Christopher Nolan'],
      actors: [{ name: 'Leonardo DiCaprio', role: 'Cobb', order: 0 }],
      posterPath: '/p.jpg',
      backdropPath: '/b.jpg',
    },
    { lockdata: false }
  );
  assert.ok(mvXml.includes('<director>Christopher Nolan</director>'));
  assert.ok(mvXml.includes('<lockdata>false</lockdata>'));

  const strmDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cloudsub-nfo-discover-'));
  try {
    const llS1 = path.join(strmDir, '动漫', '国产动画', '灵笼 (2019) [tmdbid=91097]', 'Season 01');
    const mvDir = path.join(strmDir, '电影', '欧美电影', '盗梦空间 (2010) [tmdbid=27205]');
    const tempDir = path.join(strmDir, '_temp', '临时测试');
    fs.mkdirSync(llS1, { recursive: true });
    fs.mkdirSync(mvDir, { recursive: true });
    fs.mkdirSync(tempDir, { recursive: true });
    fs.writeFileSync(path.join(llS1, '灵笼 - S01E13.strm'), 'http://127.0.0.1:3000/api/strm/play?pc=a1\n');
    fs.writeFileSync(path.join(mvDir, '盗梦空间 (2010).strm'), 'http://127.0.0.1:3000/api/strm/play?pc=m1\n');
    fs.writeFileSync(path.join(tempDir, 'temp.strm'), 'http://127.0.0.1:3000/api/strm/play?pc=t1\n');

    const linglongSub = makeOnePieceSub({
      id: 910,
      tmdb_id: 91097,
      title: '灵笼',
      official: '灵笼',
      year: '2019',
      region: '华语',
      total_eps: 28,
      tmdb_episode_group_id: '613b1e8307faa20086bd38a5',
      tmdb_episode_group_name: 'B站播出版',
    });

    const discovered = discoverLocalStrmShows({
      strmRoot: strmDir,
      skipTopDirs: ['_temp'],
      subs: [linglongSub],
    });
    assert.equal(discovered.length, 2, 'should discover 1 TV show + 1 movie and skip _temp');
    const foundLl = discovered.find((d) => d.tmdbId === 91097);
    assert.ok(foundLl, 'should discover 灵笼 with TMDB ID 91097');
    assert.equal(foundLl.mediaType, 'tv');
    assert.equal(foundLl.episodeGroupId, '613b1e8307faa20086bd38a5');
    assert.equal(foundLl.files[0]?.epKey, 'S01E13');
    const foundMv = discovered.find((d) => d.tmdbId === 27205);
    assert.ok(foundMv && foundMv.mediaType === 'movie', 'should discover Inception as movie');
  } finally {
    fs.rmSync(strmDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 19. Tightened episode upper-bound checks & unified checkPerFileIngestSafety
// ---------------------------------------------------------------------------
test('rejects over-total episodes across Ended/Ongoing/per-season bounds and enforces checkPerFileIngestSafety', () => {
  const twoSeasonShow: TmdbSeasonInfo[] = [
    { season_number: 1, episode_count: 12, name: '第一季' },
    { season_number: 2, episode_count: 12, name: '第二季' },
  ];
  // Ended 24-ep show: rejects E27/E35/S01E18/S03E01, allows S02E12
  assert.equal(isWildlyOutOfRangeEpisodeForSeries(1, '24', [{ season_number: 1, episode_count: 24 }], 24, 'Ended'), false);
  assert.equal(isWildlyOutOfRangeEpisodeForSeries(1, '28', [{ season_number: 1, episode_count: 24 }], 24, 'Ended'), true);
  assert.equal(isWildlyOutOfRangeEpisodeForSeries(1, '35', [{ season_number: 1, episode_count: 24 }], 24, 'Returning Series'), true);
  assert.equal(isWildlyOutOfRangeEpisodeForSeries(1, '20', twoSeasonShow, 24, 'Returning Series'), true, 'earlier season S01E20 must be rejected');
  assert.equal(isWildlyOutOfRangeEpisodeForSeries(3, '1', twoSeasonShow, 24, 'Ended'), true, 'Ended 2-season show must reject S03');
  assert.equal(isWildlyOutOfRangeEpisodeForSeries(4, '1', twoSeasonShow, 24, 'Returning Series'), true, 'Ongoing 2-season show must reject S04');

  // Long-running ongoing show (斗破苍穹 S05=140, total=200): zero grace -> allows S05E140, rejects S05E141/S05E148/S05E170/E250
  const doupoSeasons: TmdbSeasonInfo[] = [
    { season_number: 1, episode_count: 12 },
    { season_number: 2, episode_count: 12 },
    { season_number: 3, episode_count: 12 },
    { season_number: 4, episode_count: 24 },
    { season_number: 5, episode_count: 140 },
  ];
  assert.equal(isWildlyOutOfRangeEpisodeForSeries(5, '140', doupoSeasons, 200, 'Returning Series'), false);
  assert.equal(isWildlyOutOfRangeEpisodeForSeries(5, '141', doupoSeasons, 200, 'Returning Series'), true);
  assert.equal(isWildlyOutOfRangeEpisodeForSeries(5, '148', doupoSeasons, 200, 'Returning Series'), true);
  assert.equal(isWildlyOutOfRangeEpisodeForSeries(5, '170', doupoSeasons, 200, 'Returning Series'), true);
  assert.equal(isWildlyOutOfRangeEpisodeForSeries(5, '250', doupoSeasons, 200, 'Returning Series'), true);
  // With explicit aired_episode_count=130 on S05, strictly capped at 130
  const doupoAiredSeasons: TmdbSeasonInfo[] = [
    ...doupoSeasons.slice(0, 4).map((s) => ({ ...s, aired_episode_count: s.episode_count })),
    { season_number: 5, episode_count: 140, aired_episode_count: 130 },
  ];
  assert.equal(isWildlyOutOfRangeEpisodeForSeries(5, '130', doupoAiredSeasons, 200, 'Returning Series'), false);
  assert.equal(isWildlyOutOfRangeEpisodeForSeries(5, '131', doupoAiredSeasons, 200, 'Returning Series'), true);

  // Candidate-level PanSou evaluation rejects pack/single clearly exceeding total episodes
  const overPack = evaluateMatchAndNaming({
    subTitle: '成何体统',
    subYear: '2024',
    tmdbId: 245001,
    mediaType: 'tv',
    genres: ['动画'],
    region: '华语',
    note: '成何体统 4K 动漫 全80集',
    seasonMap: [{ season_number: 1, episode_count: 24 }],
    totalEps: 24,
    tmdbStatus: 'Ended',
  });
  assert.equal(overPack.verdict, 'rejected', '全80集 candidate for a 24-ep show must be rejected');

  const overUpdate = evaluateMatchAndNaming({
    subTitle: '成何体统',
    subYear: '2024',
    tmdbId: 245001,
    mediaType: 'tv',
    genres: ['动画'],
    region: '华语',
    note: '成何体统 4K 动漫 更新至120集',
    seasonMap: [{ season_number: 1, episode_count: 24 }],
    totalEps: 24,
    tmdbStatus: 'Returning Series',
  });
  assert.equal(overUpdate.verdict, 'rejected', '更新至120集 candidate for a 24-ep show must be rejected');

  // Folder range 1-200集 must NOT mask an individual S05E1050 file inside it
  const maskedOverEp = evaluateMatchAndNaming({
    subTitle: '斗破苍穹',
    subYear: '2017',
    tmdbId: 70515,
    mediaType: 'tv',
    genres: ['动画'],
    region: '华语',
    note: '斗破苍穹 1-200集 斗破苍穹 - S05E1050.mkv',
    fileNameOnly: '斗破苍穹 - S05E1050.mkv',
    seasonMap: doupoSeasons,
    totalEps: 200,
    tmdbStatus: 'Returning Series',
  });
  assert.equal(maskedOverEp.verdict, 'rejected', 'S05E1050 inside a 1-200集 folder must still be rejected');

  // 5-digit episode numbers must NOT be truncated to 4 digits
  const fiveDigit = evaluateMatchAndNaming({
    subTitle: '斗破苍穹',
    subYear: '2017',
    tmdbId: 70515,
    mediaType: 'tv',
    genres: ['动画'],
    region: '华语',
    note: '斗破苍穹 - S05E10050.mkv',
    fileNameOnly: '斗破苍穹 - S05E10050.mkv',
    seasonMap: doupoSeasons,
    totalEps: 200,
  });
  assert.equal(fiveDigit.episode, '10050');
  assert.equal(fiveDigit.verdict, 'rejected');

  // Unified checkPerFileIngestSafety blocks over-total, junk, excludeWords, movie trailers, and unnumbered pack files
  assert.equal(
    checkPerFileIngestSafety({
      fileName: '成何体统 - S01E35.mkv',
      mediaType: 'tv',
      season: 1,
      episode: '35',
      isSpecial: false,
      totalEps: 24,
      tmdbStatus: 'Ended',
    }).ok,
    false
  );
  assert.equal(
    checkPerFileIngestSafety({
      fileName: '成何体统 解说版.mp4',
      mediaType: 'tv',
      season: 1,
      episode: '01',
      isSpecial: false,
      totalEps: 24,
    }).ok,
    false
  );
  assert.equal(
    checkPerFileIngestSafety({
      fileName: '盗梦空间 预告片.mp4',
      mediaType: 'movie',
      season: 1,
      episode: null,
      isSpecial: false,
    }).ok,
    false
  );
  assert.equal(
    checkPerFileIngestSafety({
      fileName: '未知附赠视频.mp4',
      mediaType: 'tv',
      season: 1,
      episode: null,
      isSpecial: false,
      totalEps: 24,
      hasNumberedSiblingInBatch: true,
    }).ok,
    false,
    'unnumbered file inside numbered TV batch must be blocked from becoming S01E01'
  );
  assert.equal(
    checkPerFileIngestSafety({
      fileName: '灵笼 - 第二季前瞻.mkv',
      mediaType: 'tv',
      season: 0,
      episode: '01',
      isSpecial: true,
      totalEps: 28,
    }).ok,
    true,
    'legitimate Season 00 preview/special must remain allowed'
  );
});

// ---------------------------------------------------------------------------
// 20. Filtering rule loophole fixes (year bonus order, include_words boundary, dates/5.1/全4K)
// ---------------------------------------------------------------------------
test('fixes include_words word-boundary, pending leak, year-bonus cap bypass, and date/audio/全4K false parses', () => {
  // include_words ASCII boundary: "dv" must NOT falsely match "Adventure" or "DVD", and missingInc must NEVER enter pending_review even at low minScore
  const missInc = evaluateMatchAndNaming({
    subTitle: 'Adventure Time',
    subYear: '2010',
    tmdbId: 15260,
    mediaType: 'tv',
    genres: ['动画'],
    region: '欧美',
    includeWords: 'dv',
    minScore: 0.45,
    note: 'Adventure Time (2010) S01E01 1080p DVD',
  });
  assert.equal(missInc.verdict, 'rejected', 'missing include_words must be rejected even with low minScore and substring "dv" inside Adventure/DVD');

  const hitInc = evaluateMatchAndNaming({
    subTitle: 'Adventure Time',
    subYear: '2010',
    tmdbId: 15260,
    mediaType: 'tv',
    genres: ['动画'],
    region: '欧美',
    includeWords: 'dv',
    note: 'Adventure Time (2010) S01E01 2160p DV',
  });
  assert.equal(hitInc.verdict, 'auto_transfer');

  // Exact year bonus (+0.05) must NOT push formatSuspicious above minScore
  const susp = evaluateMatchAndNaming({
    subTitle: '灵笼',
    subYear: '2019',
    tmdbId: 91097,
    mediaType: 'tv',
    genres: ['动画'],
    region: '华语',
    minScore: 0.6,
    note: '灵笼 (2019) 动漫 真人剧 混包',
  });
  assert.notEqual(susp.verdict, 'auto_transfer');
  assert.ok(susp.score <= 0.55, `Expected suspicious score capped <= 0.55 even with exact year match, got ${susp.score}`);

  // parseCandidateEpisodeRange must ignore dates (2025-05-12), year spans (2019-2025), and "全4K / 全60帧"
  const dateCov = parseCandidateEpisodeRange('灵笼 2025-05-12 4K', 'tv');
  assert.equal(dateCov.maxEp, undefined, '2025-05-12 must NOT parse as episode range 5-12');
  const full4kCov = parseCandidateEpisodeRange('灵笼 全4K 全60帧 高码率', 'tv');
  assert.equal(full4kCov.maxEp, undefined, '全4K / 全60帧 must NOT parse as maxEp=4 or 60');

  // extractBareEpisodeFromFileName must ignore dates and 5.1/7.1 audio channels
  assert.equal(extractBareEpisodeFromFileName('灵笼 2025-05-12.mkv'), null);
  assert.equal(extractBareEpisodeFromFileName('灵笼 5.1.mkv'), null);
  assert.equal(extractBareEpisodeFromFileName('灵笼 - 05.mkv'), '05');

  // Upload date before show year must not trigger false yearMismatch
  const uploadDateOk = evaluateMatchAndNaming({
    subTitle: '灵笼',
    subYear: '2019',
    yearStrict: true,
    tmdbId: 91097,
    mediaType: 'tv',
    genres: ['动画'],
    region: '华语',
    note: '2025-05-12更新 灵笼 (2019) 动漫 4K',
  });
  assert.equal(uploadDateOk.verdict, 'auto_transfer', 'upload date 2025-05-12 must not override show year (2019)');
});

// ---------------------------------------------------------------------------
// 21. Full screening pipeline audit fixes (Movie<->TV, multi-season dedup, colon-prefix, short-title, tag bounds)
// ---------------------------------------------------------------------------
test('enforces movie/TV cross-type guards, multi-season dedup, colon-prefix & short-title guards, and release-tag boundaries', () => {
  // 1) Movie subscription rejects episodic TV pack; share conflict check rejects S01E05.mkv for movie
  const tvForMovie = evaluateMatchAndNaming({
    subTitle: '三体',
    subYear: '2024',
    tmdbId: 999001,
    mediaType: 'movie',
    genres: ['科幻'],
    region: '华语',
    note: '三体 (2024) 4K 全30集',
  });
  assert.equal(tvForMovie.verdict, 'rejected', 'Movie subscription must reject 全30集 TV pack');

  assert.equal(
    hasShareEntryFormatOrYearConflict('三体 - S01E05.mkv', {
      id: 999,
      status: 'active',
      title: '三体',
      year: '2024',
      mediaType: 'movie',
      category: '电影',
    }),
    true,
    'Share entry conflict check must reject episodic S01E05 file for movie sub'
  );

  // 2) TV subscription downgrades standalone theatrical movie to pending_review (not auto_transfer), while allowing pack mentioning 剧场版
  const movieForTv = evaluateMatchAndNaming({
    subTitle: '航海王',
    alias: '海贼王',
    subYear: '1999',
    tmdbId: 37854,
    mediaType: 'tv',
    genres: ['动画'],
    region: '日韩',
    note: '航海王 剧场版15：红发歌姬 4K',
  });
  assert.notEqual(movieForTv.verdict, 'auto_transfer', 'Standalone theatrical movie must not auto_transfer into TV sub');

  const packWithMovieForTv = evaluateMatchAndNaming({
    subTitle: '航海王',
    alias: '海贼王',
    subYear: '1999',
    tmdbId: 37854,
    mediaType: 'tv',
    genres: ['动画'],
    region: '日韩',
    note: '航海王 全集 更新至1120集 含剧场版 4K',
  });
  assert.equal(packWithMovieForTv.verdict, 'auto_transfer', 'TV full pack mentioning 含剧场版 should remain auto_transfer');

  // 3) Multi-season pack dedup: Season 2 pack (更新至12集) must NOT be skipped when haveEps = 16 (Season 1)
  const s2Note = '灵笼 第二季 更新至12集 4K';
  const s2Eval = evaluateMatchAndNaming({
    subTitle: '灵笼',
    subYear: '2019',
    tmdbId: 91097,
    mediaType: 'tv',
    genres: ['动画'],
    region: '华语',
    note: s2Note,
  });
  const s2Dec = evaluateCandidatePriorityAndDedup({
    cloud: '115',
    valid: 'ok',
    note: s2Note,
    mediaType: 'tv',
    evalRes: s2Eval,
    libCheck: true,
    haveEps: 16,
    missingEps: 12,
    existingQualityText: '4K',
  });
  assert.equal(s2Dec.allow, true, 'Season 2 pack 更新至12集 must NOT be skipped as <= haveEps(16)');

  const s1Note = '灵笼 第一季 更新至12集 4K';
  const s1Eval = evaluateMatchAndNaming({
    subTitle: '灵笼',
    subYear: '2019',
    tmdbId: 91097,
    mediaType: 'tv',
    genres: ['动画'],
    region: '华语',
    note: s1Note,
  });
  const s1Dec = evaluateCandidatePriorityAndDedup({
    cloud: '115',
    valid: 'ok',
    note: s1Note,
    mediaType: 'tv',
    evalRes: s1Eval,
    libCheck: true,
    haveEps: 16,
    missingEps: 12,
    existingQualityText: '4K',
  });
  assert.equal(s1Dec.allow, false, 'Season 1 pack 更新至12集 should still be skipped when haveEps=16');

  // 4) Unrelated franchise colon-prefix collision: "权力的游戏前传：龙族" must NOT match "龙族"
  const colonCollision = evaluateMatchAndNaming({
    subTitle: '龙族',
    subYear: '2022',
    tmdbId: 205001,
    mediaType: 'tv',
    genres: ['动画'],
    region: '华语',
    note: '权力的游戏前传：龙族 2022 4K',
  });
  assert.equal(colonCollision.verdict, 'rejected', 'Unrelated colon-prefix franchise must be rejected');

  // 5) Short title buried in long unrelated sentence must NOT auto_transfer
  const buriedShort = evaluateMatchAndNaming({
    subTitle: '三体',
    subYear: '2023',
    tmdbId: 108545,
    mediaType: 'tv',
    genres: ['科幻', '剧情'],
    region: '华语',
    note: '强烈推荐年度十大必看硬核科幻类似三体风格的佳作合集 4K',
  });
  assert.notEqual(buriedShort.verdict, 'auto_transfer', 'Short title buried deep inside long unrelated text must not auto_transfer');

  // 6) Release tag boundary: S01E720 / S01E1080 must NOT be tagged as 720P / 1080P
  const tags720 = extractReleaseTags('航海王 - S01E720.mkv');
  assert.equal((tags720.res || []).length, 0, 'S01E720 must not falsely detect 720P resolution');
  const tags1080 = extractReleaseTags('航海王 - S01E1080.mkv');
  assert.equal((tags1080.res || []).length, 0, 'S01E1080 must not falsely detect 1080P resolution');
  const tagsReal = extractReleaseTags('航海王 - S01E720 1080P.mkv');
  assert.deepEqual(tagsReal.res, ['1080P'], 'Explicit 1080P next to S01E720 must detect only 1080P');

  // 7) Share upload date must not cause false year conflict
  assert.equal(
    hasShareEntryFormatOrYearConflict('2025-05-12更新 灵笼 (2019) 动漫 4K', {
      id: 910,
      status: 'active',
      title: '灵笼',
      year: '2019',
      mediaType: 'tv',
      category: '动漫',
    }),
    false,
    'Upload date 2025-05-12 must not trigger false year conflict against 2019 show'
  );
});

// ---------------------------------------------------------------------------
// 22. Stage 1 DB persistence: tmdb_status/skip_rounds/miss_rounds + incremental saveAll()
// ---------------------------------------------------------------------------
test('persists tmdb_status/skip_rounds/miss_rounds across restarts and skips unchanged tables in saveAll()', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cloudsub-stage1-db-'));
  const dbPath = path.join(tmpDir, 'stage1.db');
  try {
    const db1 = new CloudSubDatabase(dbPath);
    const sub = makeOnePieceSub({
      id: 42,
      tmdb_id: 245001,
      title: '成何体统',
      official: '成何体统',
      year: '2024',
      total_eps: 24,
      tmdb_status: 'Ended',
      skip_rounds: 3,
      miss_rounds: 2,
    });
    const baseSnapshot = {
      cfg: { min_score: 0.72 },
      secrets: {},
      wordsReplaceText: '',
      subs: [sub],
      found: [],
      pending: [],
      suspects: [],
      library: [],
      ingested: [],
      archiveLedger: [],
      instantTasks: [],
      logs: [{ id: 1, ts: 1700000000, level: 'INFO' as const, stage: '系统', msg: 'init' }],
      jobs: [],
    };

    // First save writes all 14 tracked sections (including offline_tasks)
    db1.saveAll(baseSnapshot);
    const m1 = db1.getSaveMetrics();
    assert.equal(m1.transactions, 1);
    assert.equal(m1.sectionsWritten, 14);

    // Identical save should be a pure no-op (0 transactions)
    db1.saveAll(baseSnapshot);
    const m2 = db1.getSaveMetrics();
    assert.equal(m2.transactions, 1, 'identical snapshot must not open a new SQLite transaction');
    assert.equal(m2.noopSaves, 1);

    // Mutating only logs should rewrite ONLY 1 section (table:logs) and skip the other 13
    const logOnlySnapshot = {
      ...baseSnapshot,
      logs: [
        { id: 2, ts: 1700000005, level: 'INFO' as const, stage: '巡检', msg: 'tick' },
        ...baseSnapshot.logs,
      ],
    };
    db1.saveAll(logOnlySnapshot);
    const m3 = db1.getSaveMetrics();
    assert.equal(m3.transactions, 2);
    assert.equal(m3.sectionsWritten, 15, 'log-only update must write only 1 table (logs) instead of all 14');
    db1.close();

    // Reopen fresh DB instance to verify full persistence across restarts
    const db2 = new CloudSubDatabase(dbPath);
    const loaded = db2.loadSnapshot();
    const restoredSub = (loaded.subs || []).find((s) => s.id === 42);
    assert.ok(restoredSub, 'subscription #42 must be restored');
    assert.equal(restoredSub.tmdb_status, 'Ended', 'tmdb_status must survive restart');
    assert.equal(restoredSub.skip_rounds, 3, 'skip_rounds must survive restart');
    assert.equal(restoredSub.miss_rounds, 2, 'miss_rounds must survive restart');
    assert.equal((loaded.logs || []).length, 2, 'updated logs must be persisted');
    db2.close();
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 23. Stage 2 Transfer/Rapid115 hardening: bounded Range read & concurrent URL lock
// ---------------------------------------------------------------------------
test('prevents Range-ignored 200-OK OOM in readBoundedByteRangeResponse and blocks concurrent duplicate share transfers', async () => {
  // 1) Reject HTTP 200 response claiming huge multi-GB Content-Length without buffering
  let hugeStreamPulled = false;
  const hugeStream = new ReadableStream<Uint8Array>({
    pull(controller) {
      hugeStreamPulled = true;
      controller.enqueue(new Uint8Array(1024));
    },
  });
  const hugeRes = new Response(hugeStream, {
    status: 200,
    headers: { 'content-length': String(5 * 1024 * 1024 * 1024) },
  });
  await assert.rejects(
    () => readBoundedByteRangeResponse(hugeRes, 131072),
    /防内存溢出/,
    'HTTP 200 with huge Content-Length must abort immediately'
  );
  assert.equal(hugeStreamPulled, false, 'Huge HTTP 200 stream must be canceled before pulling chunks');

  // 2) Streaming 206 response reads exact expectedLen bytes and stops early
  let chunksPulled = 0;
  const partialStream = new ReadableStream<Uint8Array>({
    pull(controller) {
      chunksPulled += 1;
      controller.enqueue(new Uint8Array(64).fill(chunksPulled));
      if (chunksPulled >= 100) controller.close();
    },
  });
  const okRes = new Response(partialStream, { status: 206 });
  const buf = await readBoundedByteRangeResponse(okRes, 100);
  assert.equal(buf.length, 100, 'Should return exact expectedLen bytes');
  assert.ok(chunksPulled <= 3, `Should cancel stream once expectedLen bytes are read (pulled ${chunksPulled} chunks)`);

  // 3) Concurrent executeTransferReal on the same normalized share URL is deduplicated
  const s = store as unknown as {
    executeTransferRealUnlocked: (p: unknown) => Promise<{ ok: boolean; msg: string }>;
  };
  const origUnlocked = s.executeTransferRealUnlocked;
  let releaseFirst!: () => void;
  let startedCalls = 0;
  s.executeTransferRealUnlocked = async () => {
    startedCalls += 1;
    await new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    return { ok: true, msg: 'first done' };
  };
  try {
    const p1 = store.executeTransferReal({
      subId: 0,
      subTitle: '测试剧集',
      cloud: '115',
      url: 'https://115cdn.com/s/sw9999test/',
      pw: 'abcd',
      note: '测试',
      score: 0.9,
    });
    // Wait a microtask so p1 enters unlocked body
    await Promise.resolve();
    const p2 = await store.executeTransferReal({
      subId: 0,
      subTitle: '测试剧集',
      cloud: '115',
      url: 'https://115cdn.com/s/sw9999test?password=abcd',
      pw: 'abcd',
      note: '测试',
      score: 0.9,
    });
    assert.equal(p2.ok, false);
    assert.equal(p2.skippedDuplicate, true, 'Second concurrent transfer on same share URL must be blocked');
    assert.equal(startedCalls, 1, 'Underlying transfer must execute only once');
    releaseFirst();
    const r1 = await p1;
    assert.equal(r1.ok, true);
  } finally {
    s.executeTransferRealUnlocked = origUnlocked;
  }
});

// ---------------------------------------------------------------------------
// 24. Stage 3 STRM sidecar lifecycle (move/delete/prune) & category CID protection
// ---------------------------------------------------------------------------
test('moves and cleans companion NFO/thumb/subtitle sidecars safely without touching S01E010 or show metadata, and protects category CIDs', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cloudsub-stage3-strm-'));
  try {
    const showDir = path.join(tmpDir, '动漫', '国漫', '灵笼 (2019)');
    const s1Dir = path.join(showDir, 'Season 1');
    const s2Dir = path.join(showDir, 'Season 2');
    fs.mkdirSync(s1Dir, { recursive: true });
    fs.mkdirSync(s2Dir, { recursive: true });

    // Show-level metadata must NEVER be moved/deleted by episode operations
    fs.writeFileSync(path.join(showDir, 'tvshow.nfo'), '<tvshow/>', 'utf8');
    fs.writeFileSync(path.join(s1Dir, 'poster.jpg'), 'poster', 'utf8');

    // Episode 1 + companion sidecars
    fs.writeFileSync(path.join(s1Dir, '灵笼.S01E01.strm'), 'http://example/play/e01\n', 'utf8');
    fs.writeFileSync(path.join(s1Dir, '灵笼.S01E01.nfo'), '<episodedetails/>', 'utf8');
    fs.writeFileSync(path.join(s1Dir, '灵笼.S01E01-thumb.jpg'), 'thumb1', 'utf8');
    fs.writeFileSync(path.join(s1Dir, '灵笼.S01E01.zh.srt'), 'sub1', 'utf8');

    // Episode 10 + companion sidecars (prefix collision trap for S01E01!)
    fs.writeFileSync(path.join(s1Dir, '灵笼.S01E010.strm'), 'http://example/play/e10\n', 'utf8');
    fs.writeFileSync(path.join(s1Dir, '灵笼.S01E010.nfo'), '<episodedetails>10</episodedetails>', 'utf8');
    fs.writeFileSync(path.join(s1Dir, '灵笼.S01E010-thumb.jpg'), 'thumb10', 'utf8');
    fs.writeFileSync(path.join(s1Dir, '灵笼.S01E010.zh.srt'), 'sub10', 'utf8');

    // 1) local_move_files_batch moves S01E01 + .nfo + -thumb.jpg + .zh.srt together, leaves S01E010.* & poster.jpg untouched
    const moveRes = await applyLocalStrmRectifyReal({
      strmRoot: tmpDir,
      strmBaseUrl: 'http://127.0.0.1:3000',
      strmSecret: 'sec',
      selectedItems: [
        {
          id: 'mv-1',
          title: '灵笼 S01E01 -> S02E01',
          plan: {
            op: 'local_move_files_batch',
            moves: [
              {
                srcRelFile: '动漫/国漫/灵笼 (2019)/Season 1/灵笼.S01E01.strm',
                dstRelFile: '动漫/国漫/灵笼 (2019)/Season 2/灵笼.S02E01.strm',
              },
            ],
          },
        },
      ],
    });
    assert.equal(moveRes.succeeded, 1);
    assert.equal(fs.existsSync(path.join(s2Dir, '灵笼.S02E01.strm')), true);
    assert.equal(fs.existsSync(path.join(s2Dir, '灵笼.S02E01.nfo')), true, 'companion .nfo must move with .strm');
    assert.equal(fs.existsSync(path.join(s2Dir, '灵笼.S02E01-thumb.jpg')), true, 'companion -thumb.jpg must move with .strm');
    assert.equal(fs.existsSync(path.join(s2Dir, '灵笼.S02E01.zh.srt')), true, 'companion .zh.srt must move with .strm');
    assert.equal(fs.existsSync(path.join(s1Dir, '灵笼.S01E01.nfo')), false, 'old .nfo must not remain behind');
    assert.equal(fs.existsSync(path.join(s1Dir, '灵笼.S01E01-thumb.jpg')), false, 'old -thumb.jpg must not remain behind');
    // S01E010 & poster.jpg must remain intact!
    assert.equal(fs.existsSync(path.join(s1Dir, '灵笼.S01E010.strm')), true);
    assert.equal(fs.existsSync(path.join(s1Dir, '灵笼.S01E010.nfo')), true, 'S01E010.nfo must not be touched by S01E01 move');
    assert.equal(fs.existsSync(path.join(s1Dir, '灵笼.S01E010-thumb.jpg')), true);
    assert.equal(fs.existsSync(path.join(s1Dir, '灵笼.S01E010.zh.srt')), true);
    assert.equal(fs.existsSync(path.join(s1Dir, 'poster.jpg')), true);

    // 2) local_delete_files deletes S02E01 + all its companion sidecars and prunes now-empty Season 2
    const delRes = await applyLocalStrmRectifyReal({
      strmRoot: tmpDir,
      strmBaseUrl: 'http://127.0.0.1:3000',
      strmSecret: 'sec',
      selectedItems: [
        {
          id: 'del-1',
          title: '删除 S02E01',
          plan: {
            op: 'local_delete_files',
            relFiles: ['动漫/国漫/灵笼 (2019)/Season 2/灵笼.S02E01.strm'],
          },
        },
      ],
    });
    assert.equal(delRes.succeeded, 1);
    assert.equal(fs.existsSync(s2Dir), false, 'Season 2 directory should be pruned once .strm and its sidecars are deleted');

    // 3) deleteLocalStrmRelPaths cleans S01E010 + its companion sidecars while keeping poster.jpg & tvshow.nfo
    const removedViaLib = deleteLocalStrmRelPaths(tmpDir, ['动漫/国漫/灵笼 (2019)/Season 1/灵笼.S01E010.strm']);
    assert.equal(removedViaLib, 1);
    assert.equal(fs.existsSync(path.join(s1Dir, '灵笼.S01E010.nfo')), false);
    assert.equal(fs.existsSync(path.join(s1Dir, '灵笼.S01E010-thumb.jpg')), false);
    assert.equal(fs.existsSync(path.join(s1Dir, '灵笼.S01E010.zh.srt')), false);
    assert.equal(fs.existsSync(path.join(s1Dir, 'poster.jpg')), true, 'Season poster.jpg must not be deleted');
    assert.equal(fs.existsSync(path.join(showDir, 'tvshow.nfo')), true, 'tvshow.nfo must not be deleted');

    // 4) removeStrmFilesInFolder cleans up old-version .strm + companion sidecars + empty dir
    const movieDir = path.join(tmpDir, '电影', '华语电影', '流浪地球 (2019)');
    fs.mkdirSync(movieDir, { recursive: true });
    fs.writeFileSync(path.join(movieDir, '流浪地球.1080p.strm'), 'http://example/play/m1\n', 'utf8');
    fs.writeFileSync(path.join(movieDir, '流浪地球.1080p.nfo'), '<movie/>', 'utf8');
    fs.writeFileSync(path.join(movieDir, '流浪地球.1080p-thumb.jpg'), 't', 'utf8');
    fs.writeFileSync(path.join(movieDir, '流浪地球.1080p.chs.ass'), 's', 'utf8');
    const removedUpgrade = removeStrmFilesInFolder({
      strmRoot: tmpDir,
      relativeSegments: ['电影', '华语电影', '流浪地球 (2019)'],
      removedFileNames: ['流浪地球.1080p.mkv'],
    });
    assert.equal(removedUpgrade, 1);
    assert.equal(fs.existsSync(movieDir), false, 'Emptied movie folder should be pruned after sidecar cleanup');

    // 5) collectProtected115Cids protects indexed top-level category folder CIDs without blocking deeper show CIDs
    const protectedCids = collectProtected115Cids({
      cfg: {
        library_root_cid: '100',
        library_root_path: '媒体库',
        cdir_cid: '200',
        category_dirs: DEFAULT_CATEGORY_DIRS,
        strm_enable: true,
        strm_dir: tmpDir,
        strm_base_url: 'http://127.0.0.1:3000',
        emby_url: '',
        emby_auto_refresh: false,
      },
      secrets: { cookie115: '', emby_api_key: '', strm_sign_secret: '' },
      library: [],
      cloudLibrary: [],
      subs: [],
      db: {
        listCloud115FilesWithRelPath: () => [],
        deleteCloud115FilesByFids: () => {},
        listCloud115FolderPaths: () => [
          { cid: '1001', relPath: '媒体库/电影' },
          { cid: '1002', relPath: '媒体库/剧集' },
          { cid: '1003', relPath: '动漫' },
          { cid: '2001', relPath: '媒体库/剧集/国产剧/灵笼 (2019)' },
        ],
      },
      addLog: () => {},
      persist: () => {},
    });
    assert.equal(protectedCids.has('100'), true, 'library_root_cid must be protected');
    assert.equal(protectedCids.has('1001'), true, 'top-level category 电影 CID must be protected');
    assert.equal(protectedCids.has('1002'), true, 'top-level category 剧集 CID must be protected');
    assert.equal(protectedCids.has('1003'), true, 'top-level category 动漫 CID must be protected');
    assert.equal(protectedCids.has('2001'), false, 'individual show folder CID should remain deletable');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 25. Stage 4 Subtitle encoding auto-detection (GB18030/UTF-16/UTF-8) & standalone subtitle boundary
// ---------------------------------------------------------------------------
test('decodes GB18030/UTF-16LE/UTF-16BE/UTF-8 subtitles cleanly, normalizes SRT timestamps, and enforces standalone subtitle boundaries', () => {
  // 1) GB18030 / GBK encoded Chinese SRT ("你好世界")
  const gbkHeader = Buffer.from('1\r\n0:01:02,5 --> 00:01:05,25\r\n', 'ascii');
  const gbkChinese = Buffer.from([0xc4, 0xe3, 0xba, 0xc3, 0xca, 0xc0, 0xbd, 0xe7]); // 你好世界 in GBK/GB18030
  const gbkSrt = Buffer.concat([gbkHeader, gbkChinese, Buffer.from('\r\n', 'ascii')]);
  const gbkVtt = convertSubtitleToWebVtt(decodeSubtitleBuffer(gbkSrt), 'srt');
  assert.ok(gbkVtt.startsWith('WEBVTT'), 'Output must be WebVTT');
  assert.ok(gbkVtt.includes('00:01:02.500 --> 00:01:05.250'), 'Flexible SRT timestamps must normalize to HH:MM:SS.mmm');
  assert.ok(gbkVtt.includes('你好世界'), 'GB18030/GBK Chinese subtitle text must decode cleanly without mojibake');

  // 2) UTF-16LE with BOM
  const utf16lePayload = Buffer.concat([
    Buffer.from([0xff, 0xfe]),
    Buffer.from('1\n00:00:01,000 --> 00:00:03,000\n中文字幕测试\n', 'utf16le'),
  ]);
  const utf16leVtt = convertSubtitleToWebVtt(decodeSubtitleBuffer(utf16lePayload), 'srt');
  assert.ok(utf16leVtt.includes('中文字幕测试'), 'UTF-16LE BOM Chinese subtitle must decode cleanly');

  // 3) UTF-16BE with BOM
  const leBody = Buffer.from('1\n00:00:01,000 --> 00:00:03,000\n灵笼第二季\n', 'utf16le');
  const beBody = Buffer.allocUnsafe(leBody.length);
  for (let i = 0; i + 1 < leBody.length; i += 2) {
    beBody[i] = leBody[i + 1];
    beBody[i + 1] = leBody[i];
  }
  const utf16bePayload = Buffer.concat([Buffer.from([0xfe, 0xff]), beBody]);
  const utf16beVtt = convertSubtitleToWebVtt(decodeSubtitleBuffer(utf16bePayload), 'srt');
  assert.ok(utf16beVtt.includes('灵笼第二季'), 'UTF-16BE BOM Chinese subtitle must decode cleanly');

  // 4) Valid UTF-8 with BOM stays intact
  const utf8BomPayload = Buffer.concat([
    Buffer.from([0xef, 0xbb, 0xbf]),
    Buffer.from('1\n00:00:02,000 --> 00:00:04,500\n简体中文双语\n', 'utf8'),
  ]);
  assert.ok(decodeSubtitleBuffer(utf8BomPayload).includes('简体中文双语'));

  // 5) Standalone Emby subtitle matching respects delimiter boundary (E01 must NOT match E010)
  const subs = [
    { name: '灵笼.S01E01.zh.srt', pickCode: 'pc_e01_zh' },
    { name: '灵笼.S01E01.ass', pickCode: 'pc_e01_ass' },
    { name: '灵笼.S01E010.zh.srt', pickCode: 'pc_e10_zh' },
    { name: 'generic.srt', pickCode: 'pc_gen' },
  ];
  const ep1Subs = matchStandaloneVideoSubtitles('灵笼.S01E01.mkv', subs, false);
  assert.deepEqual(
    ep1Subs.map((s) => s.pickCode),
    ['pc_e01_zh', 'pc_e01_ass'],
    'S01E01 must match only its own subtitles and never steal S01E010.zh.srt'
  );
  const singleMovieSubs = matchStandaloneVideoSubtitles('流浪地球.mkv', [{ name: 'chs.srt', pickCode: 'pc_m' }], true);
  assert.equal(singleMovieSubs.length, 1, 'Single-video folder fallback should still attach folder subtitles');
});

// ---------------------------------------------------------------------------
// 26. Stage 5 Frontend API timeout/abort handling & Settings form validation
// ---------------------------------------------------------------------------
test('enforces smart API timeouts with friendly Chinese errors and validates Settings form inputs before submit', async () => {
  // 1) Default timeout differentiation
  assert.equal(resolveDefaultApiTimeoutMs('/api/state?slim=1'), 30_000);
  assert.equal(resolveDefaultApiTimeoutMs('/api/strm/sync'), 120_000);
  assert.equal(resolveDefaultApiTimeoutMs('/api/emby/standalone/scan-115'), 120_000);

  // 2) apiRequest aborts stalled fetch and throws friendly Chinese timeout error
  const origFetch = globalThis.fetch;
  try {
    globalThis.fetch = ((_input: unknown, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          reject(new DOMException('Aborted', 'AbortError'));
        });
      })) as typeof fetch;

    await assert.rejects(
      () => apiRequest('/api/state', { timeoutMs: 25 }),
      /请求超时/,
      'Stalled request must abort cleanly with Chinese timeout message'
    );

    globalThis.fetch = (async () => {
      throw new TypeError('Failed to fetch');
    }) as typeof fetch;

    await assert.rejects(
      () => apiRequest('/api/state', { timeoutMs: 1000 }),
      /网络连接失败/,
      'Network failure must map to friendly Chinese message'
    );
  } finally {
    globalThis.fetch = origFetch;
  }

  // 3) validateSettingsForm catches invalid port, bad URL, out-of-range score/cache, and bad HH:MM
  assert.equal(
    validateSettingsForm({
      emby_proxy_enable: true,
      emby_proxy_port: 8095,
      emby_url: 'http://192.168.1.10:8096',
      min_score: 0.72,
      poll_interval_min: 15,
      strm_cache_min: 15,
      job_daily_at: '04:30',
      checkin_115_enable: true,
      checkin_115_at: '08:30',
    }),
    null,
    'Valid settings should pass validation'
  );
  assert.match(
    validateSettingsForm({ emby_proxy_enable: true, emby_proxy_port: 80 }) || '',
    /1024–65535/,
    'Privileged proxy port must be rejected'
  );
  assert.match(
    validateSettingsForm({ emby_url: 'ftp://192.168.1.10' }) || '',
    /http:\/\/ 或 https:\/\//,
    'Non-HTTP Emby URL must be rejected'
  );
  assert.match(
    validateSettingsForm({ min_score: 1.5 }) || '',
    /0\.10–1\.00/,
    'Out-of-range min_score must be rejected'
  );
  assert.match(
    validateSettingsForm({ job_daily_at: '25:99' }) || '',
    /HH:MM/,
    'Invalid HH:MM schedule must be rejected'
  );
});

// ---------------------------------------------------------------------------
// 27. JOJO 6-season overflow parity between screening, pre-ingest, and rectify
// ---------------------------------------------------------------------------
test('aligns screening, pre-ingest safety, and rectify on JOJO 6-season bounds (S05E39 & S06E37/E38 rejected, S06E24 allowed)', () => {
  const jojo6Seasons: TmdbSeasonInfo[] = [
    { season_number: 1, episode_count: 26 },
    { season_number: 2, episode_count: 48 },
    { season_number: 3, episode_count: 39 },
    { season_number: 4, episode_count: 39 },
    { season_number: 5, episode_count: 38 },
    { season_number: 6, episode_count: 24, air_date: '2026-03-19' },
  ];
  const jojoMeta = {
    title: 'JOJO的奇妙冒险',
    alias: "JoJo's Bizarre Adventure",
    year: '2012',
    tmdbId: 45790,
    mediaType: 'tv' as const,
    genres: ['动画'],
    region: '日韩' as const,
    overview: '',
    seasonMap: jojo6Seasons,
    totalEps: 214,
    tmdbStatus: 'Returning Series',
    source: '订阅 #115',
  };

  // 1) Shared bounds guard matches rectifyCore on earlier completed S05 and ongoing last S06
  assert.equal(isWildlyOutOfRangeEpisodeForSeries(5, '38', jojo6Seasons, 214, 'Returning Series'), false, 'S05E38 must be allowed');
  assert.equal(isWildlyOutOfRangeEpisodeForSeries(5, '39', jojo6Seasons, 214, 'Returning Series'), true, 'S05E39 must be rejected (S05=38)');
  assert.equal(isWildlyOutOfRangeEpisodeForSeries(6, '24', jojo6Seasons, 214, 'Returning Series'), false, 'S06E24 must be allowed');
  assert.equal(isWildlyOutOfRangeEpisodeForSeries(6, '37', jojo6Seasons, 214, 'Returning Series'), true, 'S06E37 must be rejected (S06=24)');
  assert.equal(isWildlyOutOfRangeEpisodeForSeries(6, '38', jojo6Seasons, 214, 'Returning Series'), true, 'S06E38 must be rejected (S06=24)');

  // RectifyCore parity check across all five episodes
  const checkRectify = (season: number, fileName: string) =>
    evaluateTvFileEpisodeBounds({
      meta: jojoMeta,
      fileName,
      isSeasonSubdir: true,
      currentSeasonNum: season,
    });
  assert.equal(checkRectify(5, 'JOJO的奇妙冒险 (2012) - S05E38.mp4'), null);
  assert.equal(checkRectify(5, 'JOJO的奇妙冒险 (2012) - S05E39.2160P.WEB-DL.AVC.AAC.mp4')?.anomaly, 'episode_overflow');
  assert.equal(checkRectify(6, 'JOJO的奇妙冒险 (2012) - S06E24.mp4'), null);
  assert.equal(checkRectify(6, 'JOJO的奇妙冒险 (2012) - S06E37.mp4')?.anomaly, 'episode_overflow');
  assert.equal(checkRectify(6, 'JOJO的奇妙冒险 (2012) - S06E38.mp4')?.anomaly, 'episode_overflow');

  // 2) Candidate screening (evaluateMatchAndNaming) must enforce per-season bounds on S02+ single-season packs & singles
  const evalJojo = (note: string, fileNameOnly?: string) =>
    evaluateMatchAndNaming({
      subTitle: 'JOJO的奇妙冒险',
      subYear: '2012',
      tmdbId: 45790,
      mediaType: 'tv',
      genres: ['动画'],
      region: '日韩',
      note,
      fileNameOnly,
      seasonMap: jojo6Seasons,
      totalEps: 214,
      tmdbStatus: 'Returning Series',
    });

  assert.equal(evalJojo('JOJO的奇妙冒险 (2012) - S05E39.2160P.WEB-DL.AVC.AAC.mp4', 'JOJO的奇妙冒险 (2012) - S05E39.2160P.WEB-DL.AVC.AAC.mp4').verdict, 'rejected');
  assert.equal(evalJojo('JOJO的奇妙冒险 S05E01-E39 2160P WEB-DL').verdict, 'rejected', 'S05E01-E39 pack must not bypass per-season bound');
  assert.equal(evalJojo('JOJO的奇妙冒险 (2012) - S06E37.mp4', 'JOJO的奇妙冒险 (2012) - S06E37.mp4').verdict, 'rejected');
  assert.equal(evalJojo('JOJO的奇妙冒险 (2012) - S06E38.mp4', 'JOJO的奇妙冒险 (2012) - S06E38.mp4').verdict, 'rejected');
  assert.equal(evalJojo('JOJO的奇妙冒险 S06E13–E38 4K HEVC').verdict, 'rejected', 'S06E13–E38 (en-dash) pack must be rejected');
  assert.equal(evalJojo('JOJO的奇妙冒险 (2012) - S06E24.mp4', 'JOJO的奇妙冒险 (2012) - S06E24.mp4').verdict, 'auto_transfer', 'S06E24 must pass');

  // 3) Per-file safety + batch overflow guard:
  //    - S05E01..E39: only S05E39 blocked; valid S05E01..E38 remain allowed
  const s5Batch = Array.from({ length: 39 }, (_, i) => ({
    key: '115:5',
    season: 5,
    episode: String(i + 1).padStart(2, '0'),
    isSpecial: false,
    mediaType: 'tv' as const,
    seasonMap: jojo6Seasons,
    totalEps: 214,
    tmdbStatus: 'Returning Series',
  }));
  const s5BatchOverflow = detectOverflowingSeasonBatches(s5Batch);
  assert.equal(s5BatchOverflow.has('115:5'), false, 'Single extra S05E39 must not block valid S05E01..E38');
  assert.equal(
    checkPerFileIngestSafety({
      fileName: 'JOJO的奇妙冒险 (2012) - S05E38.mp4',
      mediaType: 'tv',
      season: 5,
      episode: '38',
      isSpecial: false,
      seasonMap: jojo6Seasons,
      totalEps: 214,
      tmdbStatus: 'Returning Series',
      batchOverflowReason: s5BatchOverflow.get('115:5'),
    }).ok,
    true
  );
  assert.equal(
    checkPerFileIngestSafety({
      fileName: 'JOJO的奇妙冒险 (2012) - S05E39.2160P.WEB-DL.AVC.AAC.mp4',
      mediaType: 'tv',
      season: 5,
      episode: '39',
      isSpecial: false,
      seasonMap: jojo6Seasons,
      totalEps: 214,
      tmdbStatus: 'Returning Series',
      batchOverflowReason: s5BatchOverflow.get('115:5'),
    }).ok,
    false
  );

  //    - S06E13..E38 (26 bare files 13.mp4..38.mp4): systematically overflows S06(24), whole batch blocked
  const s6Batch = Array.from({ length: 26 }, (_, i) => ({
    key: '115:6',
    season: 6,
    episode: String(13 + i),
    isSpecial: false,
    mediaType: 'tv' as const,
    seasonMap: jojo6Seasons,
    totalEps: 214,
    tmdbStatus: 'Returning Series',
  }));
  const s6BatchOverflow = detectOverflowingSeasonBatches(s6Batch);
  assert.equal(s6BatchOverflow.has('115:6'), true, 'Systematically overflowing S06E13..E38 batch must be flagged as a whole');
  assert.equal(
    checkPerFileIngestSafety({
      fileName: '13.mp4',
      mediaType: 'tv',
      season: 6,
      episode: '13',
      isSpecial: false,
      seasonMap: jojo6Seasons,
      totalEps: 214,
      tmdbStatus: 'Returning Series',
      batchOverflowReason: s6BatchOverflow.get('115:6'),
    }).ok,
    false,
    'Even E13 inside an overflowing S06E13..E38 batch must be blocked to prevent wrong-season pollution'
  );
});

// ---------------------------------------------------------------------------
// 28. Stale 5-season map (190 eps) + total 214 blocks S06E13–E38 without harming valid ongoing S06
// ---------------------------------------------------------------------------
test('blocks S06E13–E38 when seasonMap lacks Season 6 (5 seasons 190 eps + total 214) while preserving valid ongoing next season & cumulative packs', () => {
  const jojo5Seasons: TmdbSeasonInfo[] = [
    { season_number: 1, episode_count: 26 },
    { season_number: 2, episode_count: 48 },
    { season_number: 3, episode_count: 39 },
    { season_number: 4, episode_count: 39 },
    { season_number: 5, episode_count: 38 },
  ];

  // 1) Candidate-level screening: parseCandidateEpisodeRange + evaluateMatchAndNaming
  const cov = parseCandidateEpisodeRange('JOJO的奇妙冒险 S06E13–E38 4K HEVC', 'tv');
  assert.equal(cov.kind, 'pack');
  assert.equal(cov.season, 6);
  assert.equal(cov.maxEp, 38);

  const evalJojo5 = (note: string, totalEps = 214) =>
    evaluateMatchAndNaming({
      subTitle: 'JOJO的奇妙冒险',
      subYear: '2012',
      tmdbId: 45790,
      mediaType: 'tv',
      genres: ['动画'],
      region: '日韩',
      note,
      seasonMap: jojo5Seasons,
      totalEps,
      tmdbStatus: 'Returning Series',
    });

  // S06E13–E38 / 第六季 13-38集 rejected under BOTH totalEps=214 (implied S06=24, cap 27) and totalEps=190 (unindexed cap 12)
  assert.equal(evalJojo5('JOJO的奇妙冒险 S06E13–E38 4K HEVC', 214).verdict, 'rejected');
  assert.equal(evalJojo5('JOJO的奇妙冒险 S06E13-S06E38 4K HEVC', 214).verdict, 'rejected');
  assert.equal(evalJojo5('JOJO的奇妙冒险 第六季 13-38集 4K', 214).verdict, 'rejected');
  assert.equal(evalJojo5('JOJO的奇妙冒险 S06E13–E38 4K HEVC', 190).verdict, 'rejected');

  // 2) Per-file + batch ingest (bare 13.mp4..38.mp4 under Season 06 folder) with 5-season map + total=214
  assert.equal(isWildlyOutOfRangeEpisodeForSeries(6, '38', jojo5Seasons, 214, 'Returning Series'), true);
  assert.equal(isWildlyOutOfRangeEpisodeForSeries(6, '37', jojo5Seasons, 214, 'Returning Series'), true);
  assert.equal(isWildlyOutOfRangeEpisodeForSeries(6, '24', jojo5Seasons, 214, 'Returning Series'), false);

  const s6MissingBatch = Array.from({ length: 26 }, (_, i) => ({
    key: '115:6',
    season: 6,
    episode: String(13 + i),
    isSpecial: false,
    mediaType: 'tv' as const,
    seasonMap: jojo5Seasons,
    totalEps: 214,
    tmdbStatus: 'Returning Series',
  }));
  const overflowMap = detectOverflowingSeasonBatches(s6MissingBatch);
  assert.equal(overflowMap.has('115:6'), true, 'S06E13..E38 batch must be blocked when seasonMap lacks S06');
  for (let ep = 13; ep <= 38; ep++) {
    const res = checkPerFileIngestSafety({
      fileName: `${ep}.mp4`,
      mediaType: 'tv',
      season: 6,
      episode: String(ep),
      isSpecial: false,
      seasonMap: jojo5Seasons,
      totalEps: 214,
      tmdbStatus: 'Returning Series',
      batchOverflowReason: overflowMap.get('115:6'),
    });
    assert.equal(res.ok, false, `Expected ${ep}.mp4 in overflowing S06E13..E38 batch to be blocked`);
  }

  // 3) Zero grace on unindexed seasons:
  //    - When totalEps=190 matches 5-season map (0 implied S06 eps), unindexed S06 is strictly rejected
  //    - When totalEps=214 (stale 5-season map, 24 implied S06 eps) without aired data, S06E01..E24 is allowed & S06E25+ rejected
  //    - When airedEps=202 (12 implied aired S06 eps), S06E01..E12 is allowed & S06E13+ rejected
  assert.equal(
    evalJojo5('JOJO的奇妙冒险 第六季 更新至06集 4K', 190).verdict,
    'rejected',
    'Unindexed S06 with 0 implied delta (total=190 == map=190) must be rejected under zero grace'
  );
  assert.equal(
    evaluateMatchAndNaming({
      subTitle: 'JOJO的奇妙冒险',
      subYear: '2012',
      tmdbId: 45790,
      mediaType: 'tv',
      genres: ['动画'],
      region: '日韩',
      note: 'JOJO的奇妙冒险 第六季 更新至12集 4K',
      seasonMap: jojo5Seasons,
      totalEps: 214,
      airedEps: 202,
      tmdbStatus: 'Returning Series',
    }).verdict,
    'auto_transfer',
    'Stale 5-season map with airedEps=202 (12 aired S06 eps) must allow S06E01..E12'
  );
  assert.equal(
    evaluateMatchAndNaming({
      subTitle: 'JOJO的奇妙冒险',
      subYear: '2012',
      tmdbId: 45790,
      mediaType: 'tv',
      genres: ['动画'],
      region: '日韩',
      note: 'JOJO的奇妙冒险 第六季 更新至13集 4K',
      seasonMap: jojo5Seasons,
      totalEps: 214,
      airedEps: 202,
      tmdbStatus: 'Returning Series',
    }).verdict,
    'rejected',
    'Stale 5-season map with airedEps=202 (12 aired S06 eps) must reject S06E13'
  );
  assert.equal(
    evalJojo5('JOJO的奇妙冒险 S06E01-E24 4K', 214).verdict,
    'auto_transfer',
    'Valid S06E01-E24 matching implied 24-ep delta (when aired unknown) must remain allowed'
  );
  assert.equal(
    evalJojo5('JOJO的奇妙冒险 S06E01-E25 4K', 214).verdict,
    'rejected',
    'S06E01-E25 exceeding implied 24-ep delta must be rejected under zero grace'
  );
  assert.equal(
    evalJojo5('JOJO的奇妙冒险 第1-6季 全214集 4K', 214).verdict,
    'auto_transfer',
    'Multi-season bundle 全214集 must check against series total (when aired unknown), not single season'
  );

  // Valid S05E100 inside cumulative "1-200集" folder must NOT be falsely rejected as S05E200
  const doupoSeasons: TmdbSeasonInfo[] = [
    { season_number: 1, episode_count: 12 },
    { season_number: 2, episode_count: 12 },
    { season_number: 3, episode_count: 12 },
    { season_number: 4, episode_count: 24 },
    { season_number: 5, episode_count: 140 },
  ];
  const validInCumFolder = evaluateMatchAndNaming({
    subTitle: '斗破苍穹',
    subYear: '2017',
    tmdbId: 70515,
    mediaType: 'tv',
    genres: ['动画'],
    region: '华语',
    note: '斗破苍穹 1-200集 斗破苍穹 - S05E100.mkv',
    fileNameOnly: '斗破苍穹 - S05E100.mkv',
    seasonMap: doupoSeasons,
    totalEps: 200,
    tmdbStatus: 'Returning Series',
  });
  assert.equal(validInCumFolder.verdict, 'auto_transfer', 'Valid S05E100 inside 1-200集 folder must remain allowed');

  // Bound TMDB Episode Group (灵笼 S01=16, S02=12, total=28) must allow S01E16
  const linglongEg: TmdbSeasonInfo[] = [
    { season_number: 1, episode_count: 16 },
    { season_number: 2, episode_count: 12 },
  ];
  assert.equal(isWildlyOutOfRangeEpisodeForSeries(1, '16', linglongEg, 28, 'Ended'), false);
  assert.equal(isWildlyOutOfRangeEpisodeForSeries(1, '17', linglongEg, 28, 'Ended'), true);
});

// ---------------------------------------------------------------------------
// 29. Web Auth: Persistent HttpOnly Cookie + Bearer Compat + Restart Survival & Revocation
// ---------------------------------------------------------------------------
test('Web auth persists signing secret & revoked sessions in SQLite across restarts (Cookie + Bearer)', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cloudsub-auth-test-'));
  const dbPath = path.join(tmpDir, 'auth.db');
  const prevPassword = process.env.CLOUDSUB_WEB_PASSWORD;

  type RouteHandler = (req: any, res: any, next?: any) => void;
  const createMockApp = () => {
    const routes = new Map<string, RouteHandler>();
    const app: any = {
      get: (p: string, h: RouteHandler) => routes.set(`GET ${p}`, h),
      post: (p: string, h: RouteHandler) => routes.set(`POST ${p}`, h),
    };
    const invoke = (
      method: 'GET' | 'POST',
      urlPath: string,
      opts: { headers?: Record<string, string>; body?: any; secure?: boolean } = {}
    ) => {
      const handler = routes.get(`${method} ${urlPath}`);
      assert.ok(handler, `Route ${method} ${urlPath} not registered`);
      let statusCode = 200;
      let jsonBody: any = null;
      const setCookies: string[] = [];
      const req: any = {
        method,
        path: urlPath.replace(/^\/api/, ''),
        ip: '127.0.0.1',
        socket: { remoteAddress: '127.0.0.1' },
        secure: Boolean(opts.secure),
        headers: opts.headers || {},
        body: opts.body || {},
      };
      const res: any = {
        status(code: number) {
          statusCode = code;
          return res;
        },
        append(name: string, val: string) {
          if (name.toLowerCase() === 'set-cookie') setCookies.push(val);
          return res;
        },
        json(payload: any) {
          jsonBody = payload;
          return res;
        },
      };
      handler(req, res);
      return { statusCode, body: jsonBody, setCookies };
    };
    const invokeMiddleware = (
      mw: RouteHandler,
      apiSubPath: string,
      opts: { method?: string; headers?: Record<string, string> } = {}
    ) => {
      let statusCode = 200;
      let jsonBody: any = null;
      let nextCalled = false;
      const req: any = {
        method: opts.method || 'GET',
        path: apiSubPath,
        headers: opts.headers || {},
      };
      const res: any = {
        status(code: number) {
          statusCode = code;
          return res;
        },
        json(payload: any) {
          jsonBody = payload;
          return res;
        },
      };
      mw(req, res, () => {
        nextCalled = true;
      });
      return { statusCode, body: jsonBody, nextCalled };
    };
    return { app, invoke, invokeMiddleware };
  };

  try {
    process.env.CLOUDSUB_WEB_PASSWORD = 'super-secret-pass-2026';

    // Boot #1: Login issues both HttpOnly SameSite=Lax cookie AND Bearer token
    const db1 = new CloudSubDatabase(dbPath);
    const boot1 = createMockApp();
    const { webAuthMiddleware: mw1 } = registerAuthRoutes(boot1.app, { db: db1, dataDir: tmpDir });

    // Unauthenticated status & protected route fail
    const stUnauth = boot1.invoke('GET', '/api/auth/status');
    assert.deepEqual(stUnauth.body, { authRequired: true, authenticated: false });
    const protUnauth = boot1.invokeMiddleware(mw1, '/state');
    assert.equal(protUnauth.statusCode, 401);
    assert.equal(protUnauth.nextCalled, false);

    // Login over HTTPS proxy sets Secure + HttpOnly + SameSite=Lax + Max-Age=604800
    const loginRes = boot1.invoke('POST', '/api/auth/login', {
      body: { password: 'super-secret-pass-2026' },
      headers: { 'x-forwarded-proto': 'https' },
    });
    assert.equal(loginRes.statusCode, 200);
    assert.equal(loginRes.body.ok, true);
    assert.ok(typeof loginRes.body.token === 'string' && loginRes.body.token.includes('.'));
    assert.equal(loginRes.setCookies.length, 1);
    const cookieHeader = loginRes.setCookies[0];
    assert.match(cookieHeader, /^cloudsub_session=/);
    assert.match(cookieHeader, /HttpOnly/i);
    assert.match(cookieHeader, /SameSite=Lax/i);
    assert.match(cookieHeader, /Max-Age=604800/i);
    assert.match(cookieHeader, /Secure/i);
    const cookiePair = cookieHeader.split(';')[0];
    const token = loginRes.body.token as string;

    // Login over plain LAN HTTP omits Secure flag
    const lanLogin = boot1.invoke('POST', '/api/auth/login', {
      body: { password: 'super-secret-pass-2026' },
    });
    assert.equal(lanLogin.statusCode, 200);
    assert.doesNotMatch(lanLogin.setCookies[0], /;\s*Secure/i);

    db1.close();

    // Boot #2 (simulated container restart): Cookie & Bearer from Boot #1 MUST remain valid
    const db2 = new CloudSubDatabase(dbPath);
    const boot2 = createMockApp();
    const { webAuthMiddleware: mw2 } = registerAuthRoutes(boot2.app, { db: db2, dataDir: tmpDir });

    const stCookie = boot2.invoke('GET', '/api/auth/status', { headers: { cookie: cookiePair } });
    assert.deepEqual(stCookie.body, { authRequired: true, authenticated: true });
    assert.equal(
      boot2.invokeMiddleware(mw2, '/state', { headers: { cookie: cookiePair } }).nextCalled,
      true
    );

    const stBearer = boot2.invoke('GET', '/api/auth/status', {
      headers: { authorization: `Bearer ${token}` },
    });
    assert.deepEqual(stBearer.body, { authRequired: true, authenticated: true });
    assert.equal(
      boot2.invokeMiddleware(mw2, '/state', { headers: { authorization: `Bearer ${token}` } })
        .nextCalled,
      true
    );

    // Logout revokes token in SQLite & clears cookie
    const logoutRes = boot2.invoke('POST', '/api/auth/logout', {
      headers: { cookie: cookiePair },
    });
    assert.equal(logoutRes.statusCode, 200);
    assert.match(logoutRes.setCookies[0], /Max-Age=0/i);
    assert.equal(
      boot2.invokeMiddleware(mw2, '/state', { headers: { cookie: cookiePair } }).statusCode,
      401
    );
    assert.equal(
      boot2.invokeMiddleware(mw2, '/state', { headers: { authorization: `Bearer ${token}` } })
        .statusCode,
      401
    );

    // Issue a second valid session before Boot #3 to verify password-change invalidation
    const login2 = boot2.invoke('POST', '/api/auth/login', {
      body: { password: 'super-secret-pass-2026' },
    });
    const token2 = login2.body.token as string;
    db2.close();

    // Boot #3 (another restart): revoked token stays revoked, active token2 stays valid
    const db3 = new CloudSubDatabase(dbPath);
    const boot3 = createMockApp();
    const { webAuthMiddleware: mw3 } = registerAuthRoutes(boot3.app, { db: db3, dataDir: tmpDir });

    assert.equal(
      boot3.invokeMiddleware(mw3, '/state', { headers: { cookie: cookiePair } }).statusCode,
      401,
      'Revoked session must stay revoked across process restart'
    );
    assert.equal(
      boot3.invokeMiddleware(mw3, '/state', { headers: { authorization: `Bearer ${token2}` } })
        .nextCalled,
      true,
      'Unrevoked session must remain valid across process restart'
    );

    // Changing CLOUDSUB_WEB_PASSWORD immediately invalidates existing tokens
    process.env.CLOUDSUB_WEB_PASSWORD = 'rotated-new-password-2026';
    assert.equal(
      boot3.invokeMiddleware(mw3, '/state', { headers: { authorization: `Bearer ${token2}` } })
        .statusCode,
      401,
      'Changing CLOUDSUB_WEB_PASSWORD must invalidate previously issued tokens'
    );
    db3.close();
  } finally {
    if (prevPassword === undefined) delete process.env.CLOUDSUB_WEB_PASSWORD;
    else process.env.CLOUDSUB_WEB_PASSWORD = prevPassword;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 30. Single-Show Rectify: targetShow metadata & SQLite cache isolation
// ---------------------------------------------------------------------------
test('startShowRectifyScan tags targetShow in live task & SQLite cache and matches target show accurately', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cloudsub-show-rectify-test-'));
  const dbPath = path.join(tmpDir, 'rectify.db');
  const strmRoot = path.join(tmpDir, 'strm');
  try {
    const showDir = path.join(strmRoot, '剧集', '日韩剧', '航海王 (1999) {tmdb-37854}', 'Season 01');
    fs.mkdirSync(showDir, { recursive: true });
    fs.writeFileSync(
      path.join(showDir, '航海王 (1999) - S01E01.strm'),
      'http://127.0.0.1:3000/api/strm/play?pc=pc30000000001\n',
      'utf8'
    );

    const onePieceSub = makeOnePieceSub();
    const makeCtx = (db: CloudSubDatabase) => ({
      db,
      getConfig: () => ({
        library_root_cid: '0',
        library_root_path: '/媒体库',
        cdir_cid: '',
        cdir_path: '/中转待整理',
        category_dirs: DEFAULT_CATEGORY_DIRS,
        tmdb_base: 'https://api.themoviedb.org/3',
        upgrade_delete_old: false,
        strm_dir: strmRoot,
        strm_base_url: 'http://127.0.0.1:3000',
        strm_enable: true,
        instant_temp_subdir: '_temp',
        emby_auto_refresh: false,
        emby_url: '',
      }),
      getSecrets: () => ({
        cookie115: '',
        tmdb_api_key: '',
        strm_secret: '',
        emby_api_key: '',
      }),
      getSubs: () => [onePieceSub],
      getPending: () => [],
      getWordsReplaceText: () => '',
      getProtected115Cids: () => new Set<string>(),
      applyRectifySubCorrections: () => 0,
      reconcileAllSubscriptionsRealCounts: () => {},
      addLog: () => {},
      persist: () => {},
    });

    const db1 = new CloudSubDatabase(dbPath);
    const svc1 = new LibraryRectifyService(makeCtx(db1));
    const started = await svc1.startShowRectifyScan({
      tmdbId: 37854,
      mediaType: 'tv',
      title: '航海王',
      year: '1999',
      scope: 'local_strm',
    });
    assert.equal(started.ok, true);
    assert.equal(started.started, true);
    assert.equal(started.task.targetShow?.tmdbId, 37854);
    assert.equal(started.task.targetShow?.mediaType, 'tv');
    assert.equal(started.task.targetShow?.title, '航海王');

    // Wait briefly for the local scan promise to settle
    const deadline = Date.now() + 5000;
    while (svc1.getTaskState().phase === 'scanning' && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 25));
    }
    const doneTask = svc1.getTaskState();
    assert.equal(doneTask.phase, 'done');
    assert.equal(doneTask.scanResult?.targetShow?.tmdbId, 37854);
    assert.ok((doneTask.scanResult?.items.length || 0) >= 1, 'Expected at least 1 issue for misclassified 航海王');
    db1.close();

    // Verify targetShow survives SQLite cache reload across restarts
    const db2 = new CloudSubDatabase(dbPath);
    const svc2 = new LibraryRectifyService(makeCtx(db2));
    svc2.loadScanCacheFromDb();
    const restored = svc2.getTaskState();
    assert.equal(restored.targetShow?.tmdbId, 37854);
    assert.equal(restored.scanResult?.targetShow?.tmdbId, 37854);
    assert.equal(restored.scanResult?.targetShow?.title, '航海王');
    db2.close();

    // Verify modal scoping helper matches target show and isolates unrelated shows
    assert.equal(
      matchesRectifyTargetShow(restored.targetShow, { tmdbId: 37854, mediaType: 'tv', title: '航海王' }),
      true
    );
    assert.equal(
      matchesRectifyTargetShow(restored.targetShow, { tmdbId: 99999, mediaType: 'tv', title: '进击的巨人' }),
      false
    );
    assert.equal(matchesRectifyTargetShow(restored.targetShow, undefined), true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 31. Standalone Web Auth Key File (0600) + CLOUDSUB_DATA + Legacy KV Migration
// ---------------------------------------------------------------------------
test('Web auth signing secret uses standalone 0600 .web_auth_key file and migrates legacy kv without breaking sessions', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cloudsub-auth-key-'));
  const prevDataDir = process.env.CLOUDSUB_DATA;
  const prevPassword = process.env.CLOUDSUB_WEB_PASSWORD;
  try {
    // 31a. CLOUDSUB_DATA resolution points to <CLOUDSUB_DATA>/.web_auth_key
    process.env.CLOUDSUB_DATA = tmpDir;
    const expectedKeyPath = path.join(tmpDir, '.web_auth_key');
    assert.equal(resolveWebAuthKeyPath(), expectedKeyPath);

    // 31b. First boot generates 32-byte hex key file with 0600 permissions
    const fresh = loadOrCreateWebAuthSecret();
    assert.equal(fresh.source, 'generated');
    assert.equal(fresh.keyPath, expectedKeyPath);
    assert.equal(fresh.secret.length, 32);
    assert.equal(fs.existsSync(expectedKeyPath), true);
    assert.equal(fs.readFileSync(expectedKeyPath, 'utf8').trim(), fresh.secret.toString('hex'));
    if (process.platform !== 'win32') {
      const mode = fs.statSync(expectedKeyPath).mode & 0o777;
      assert.equal(mode, 0o600, `Expected .web_auth_key mode 0600, got ${mode.toString(8)}`);
    }

    // Subsequent boot reads the exact same key from file
    const loaded = loadOrCreateWebAuthSecret();
    assert.equal(loaded.source, 'file');
    assert.equal(loaded.secret.toString('hex'), fresh.secret.toString('hex'));

    // 31c. Seamless migration from legacy SQLite kv (web_auth_sign_secret_v1)
    const migDir = path.join(tmpDir, 'mig');
    fs.mkdirSync(migDir, { recursive: true });
    const migDbPath = path.join(migDir, 'cloudsub.db');
    const migKeyPath = path.join(migDir, '.web_auth_key');
    const legacyHex = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';

    const dbMig = new CloudSubDatabase(migDbPath);
    dbMig.setKv(SIGN_SECRET_KV_KEY, legacyHex);
    assert.equal(fs.existsSync(migKeyPath), false);

    // Pre-issue a session token signed with the legacy kv secret (simulating pre-upgrade cookie/token)
    process.env.CLOUDSUB_WEB_PASSWORD = 'migrate-pass-2026';
    const migrated = loadOrCreateWebAuthSecret({ db: dbMig, dataDir: migDir });
    assert.equal(migrated.source, 'migrated_kv');
    assert.equal(migrated.secret.toString('hex'), legacyHex);
    assert.equal(fs.existsSync(migKeyPath), true);
    assert.equal(fs.readFileSync(migKeyPath, 'utf8').trim(), legacyHex);
    assert.equal(
      dbMig.getKv<string>(SIGN_SECRET_KV_KEY),
      null,
      'Legacy kv entry should be removed after successful migration to .web_auth_key'
    );
    if (process.platform !== 'win32') {
      const mode = fs.statSync(migKeyPath).mode & 0o777;
      assert.equal(mode, 0o600, `Migrated .web_auth_key must have mode 0600, got ${mode.toString(8)}`);
    }

    // Booting registerAuthRoutes with the migrated key file keeps pre-upgrade sessions valid
    const legacySignKey = crypto
      .createHmac('sha256', Buffer.from(legacyHex, 'hex'))
      .update('pwd:migrate-pass-2026', 'utf8')
      .digest();
    const legacyPayload = Buffer.from(
      JSON.stringify({ jti: 'pre-upgrade-session-jti', exp: Math.floor(Date.now() / 1000) + 3600 }),
      'utf8'
    ).toString('base64url');
    const legacySig = crypto.createHmac('sha256', legacySignKey).update(legacyPayload).digest('base64url');
    const preUpgradeToken = `${legacyPayload}.${legacySig}`;

    const routes = new Map<string, (req: any, res: any) => void>();
    const mockApp: any = {
      get: (p: string, h: any) => routes.set(`GET ${p}`, h),
      post: (p: string, h: any) => routes.set(`POST ${p}`, h),
    };
    const { webAuthMiddleware } = registerAuthRoutes(mockApp, { db: dbMig, dataDir: migDir });

    let preUpgradeAccepted = false;
    webAuthMiddleware(
      { method: 'GET', path: '/state', headers: { authorization: `Bearer ${preUpgradeToken}` } } as any,
      { status: () => ({ json: () => {} }) } as any,
      () => {
        preUpgradeAccepted = true;
      }
    );
    assert.equal(
      preUpgradeAccepted,
      true,
      'Session issued before kv->file migration must remain valid after upgrade'
    );
    dbMig.close();
  } finally {
    if (prevDataDir === undefined) delete process.env.CLOUDSUB_DATA;
    else process.env.CLOUDSUB_DATA = prevDataDir;
    if (prevPassword === undefined) delete process.env.CLOUDSUB_WEB_PASSWORD;
    else process.env.CLOUDSUB_WEB_PASSWORD = prevPassword;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 32. Web Auth Remember-Me TTL & Cookie Max-Age Differentiation
// ---------------------------------------------------------------------------
test('Web auth login differentiates remember=true (30d Max-Age), remember=false (12h session cookie), and omitted (7d default)', () => {
  assert.deepEqual(resolveLoginSessionPolicy(true), {
    mode: 'remember',
    ttlSec: REMEMBER_SESSION_TTL_SEC,
    cookieMaxAgeSec: REMEMBER_SESSION_TTL_SEC,
  });
  assert.deepEqual(resolveLoginSessionPolicy(false), {
    mode: 'session',
    ttlSec: SHORT_SESSION_TTL_SEC,
    cookieMaxAgeSec: null,
  });
  assert.deepEqual(resolveLoginSessionPolicy(undefined), {
    mode: 'default',
    ttlSec: DEFAULT_SESSION_TTL_SEC,
    cookieMaxAgeSec: DEFAULT_SESSION_TTL_SEC,
  });

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cloudsub-auth-remember-'));
  const prevPassword = process.env.CLOUDSUB_WEB_PASSWORD;
  try {
    process.env.CLOUDSUB_WEB_PASSWORD = 'remember-secret-2026';
    const db = new CloudSubDatabase(path.join(tmpDir, 'auth.db'));
    const routes = new Map<string, (req: any, res: any) => void>();
    const mockApp: any = {
      get: (p: string, h: any) => routes.set(`GET ${p}`, h),
      post: (p: string, h: any) => routes.set(`POST ${p}`, h),
    };
    const { webAuthMiddleware } = registerAuthRoutes(mockApp, { db, dataDir: tmpDir });

    const doLogin = (body: Record<string, unknown>) => {
      let jsonBody: any = null;
      const setCookies: string[] = [];
      routes.get('POST /api/auth/login')!(
        {
          method: 'POST',
          ip: '127.0.0.1',
          socket: { remoteAddress: '127.0.0.1' },
          secure: false,
          headers: {},
          body,
        },
        {
          status: () => ({ json: (p: any) => (jsonBody = p) }),
          append: (k: string, v: string) => {
            if (k.toLowerCase() === 'set-cookie') setCookies.push(v);
          },
          json: (p: any) => {
            jsonBody = p;
          },
        }
      );
      const [payloadB64] = String(jsonBody.token).split('.');
      const payload = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8')) as {
        jti: string;
        exp: number;
      };
      return { body: jsonBody, cookie: setCookies[0] || '', payload };
    };

    const nowSec = Math.floor(Date.now() / 1000);

    // 1) remember: true -> 30 days TTL + Max-Age=2592000
    const remembered = doLogin({ password: 'remember-secret-2026', remember: true });
    assert.equal(remembered.body.ok, true);
    assert.equal(remembered.body.ttlSec, REMEMBER_SESSION_TTL_SEC);
    assert.equal(remembered.body.remember, true);
    assert.match(remembered.cookie, new RegExp(`Max-Age=${REMEMBER_SESSION_TTL_SEC}`, 'i'));
    assert.ok(
      Math.abs(remembered.payload.exp - (nowSec + REMEMBER_SESSION_TTL_SEC)) <= 5,
      'remember=true token exp should be ~30 days'
    );

    // 2) remember: false -> 12 hours TTL + Session Cookie (NO Max-Age)
    const sessionOnly = doLogin({ password: 'remember-secret-2026', remember: false });
    assert.equal(sessionOnly.body.ok, true);
    assert.equal(sessionOnly.body.ttlSec, SHORT_SESSION_TTL_SEC);
    assert.equal(sessionOnly.body.remember, false);
    assert.doesNotMatch(sessionOnly.cookie, /Max-Age=/i, 'remember=false must issue a session cookie without Max-Age');
    assert.match(sessionOnly.cookie, /HttpOnly/i);
    assert.match(sessionOnly.cookie, /SameSite=Lax/i);
    assert.ok(
      Math.abs(sessionOnly.payload.exp - (nowSec + SHORT_SESSION_TTL_SEC)) <= 5,
      'remember=false token exp should be ~12 hours'
    );

    // 3) remember omitted -> 7 days default TTL + Max-Age=604800 (Bearer/legacy compatibility)
    const legacy = doLogin({ password: 'remember-secret-2026' });
    assert.equal(legacy.body.ok, true);
    assert.equal(legacy.body.ttlSec, DEFAULT_SESSION_TTL_SEC);
    assert.match(legacy.cookie, new RegExp(`Max-Age=${DEFAULT_SESSION_TTL_SEC}`, 'i'));
    assert.ok(
      Math.abs(legacy.payload.exp - (nowSec + DEFAULT_SESSION_TTL_SEC)) <= 5,
      'omitted remember token exp should default to ~7 days'
    );

    // Verify all 3 issued tokens pass middleware
    for (const tok of [remembered.body.token, sessionOnly.body.token, legacy.body.token]) {
      let allowed = false;
      webAuthMiddleware(
        { method: 'GET', path: '/state', headers: { authorization: `Bearer ${tok}` } } as any,
        { status: () => ({ json: () => {} }) } as any,
        () => {
          allowed = true;
        }
      );
      assert.equal(allowed, true);
    }

    db.close();
  } finally {
    if (prevPassword === undefined) delete process.env.CLOUDSUB_WEB_PASSWORD;
    else process.env.CLOUDSUB_WEB_PASSWORD = prevPassword;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 33. Client Auth Carrier Fallback Pure Logic (Cookie-first + localStorage/sessionStorage)
// ---------------------------------------------------------------------------
test('Client auth fallback never writes storage on same-origin Cookie success, and falls back cleanly when Cookie is unavailable', async () => {
  const createMemoryStorage = (): StorageLike & { dump: () => Record<string, string> } => {
    const map = new Map<string, string>();
    return {
      getItem: (k) => (map.has(k) ? map.get(k)! : null),
      setItem: (k, v) => {
        map.set(k, v);
      },
      removeItem: (k) => {
        map.delete(k);
      },
      dump: () => Object.fromEntries(map.entries()),
    };
  };

  // 33a. Same-origin login: Cookie probe succeeds -> NEVER writes token to localStorage/sessionStorage
  {
    const local = createMemoryStorage();
    const session = createMemoryStorage();
    local.setItem(WEB_AUTH_FALLBACK_TOKEN_KEY, 'stale-old-token');
    let activeBearer = 'stale-bearer';

    const res = await finalizeLoginCarrier({
      token: 'fresh-token-same-origin',
      remember: true,
      storage: { local, session },
      setBearerToken: (t) => {
        activeBearer = t;
      },
      checkStatus: async (bearer) => {
        assert.equal(bearer, undefined, 'Cookie probe must NOT send Bearer header');
        return { authRequired: true, authenticated: true };
      },
    });
    assert.deepEqual(res, { mode: 'cookie', authenticated: true });
    assert.equal(activeBearer, '', 'Same-origin Cookie mode must keep Bearer empty');
    assert.equal(local.getItem(WEB_AUTH_FALLBACK_TOKEN_KEY), null, 'Same-origin must NOT store token in localStorage');
    assert.equal(session.getItem(WEB_AUTH_FALLBACK_TOKEN_KEY), null, 'Same-origin must NOT store token in sessionStorage');
  }

  // 33b. Cross-origin login (Cookie blocked) + remember=true -> persists in localStorage & sets Bearer
  {
    const local = createMemoryStorage();
    const session = createMemoryStorage();
    let activeBearer = '';

    const res = await finalizeLoginCarrier({
      token: 'cross-origin-token-30d',
      remember: true,
      storage: { local, session },
      setBearerToken: (t) => {
        activeBearer = t;
      },
      checkStatus: async () => ({ authRequired: true, authenticated: false }),
    });
    assert.deepEqual(res, { mode: 'storage', authenticated: true });
    assert.equal(activeBearer, 'cross-origin-token-30d');
    assert.equal(local.getItem(WEB_AUTH_FALLBACK_TOKEN_KEY), 'cross-origin-token-30d');
    assert.equal(session.getItem(WEB_AUTH_FALLBACK_TOKEN_KEY), null);

    // Page reload restores Bearer token from localStorage when Cookie is still unavailable
    activeBearer = '';
    const booted = await resolveInitialAuthState({
      storage: { local, session },
      setBearerToken: (t) => {
        activeBearer = t;
      },
      checkStatus: async (bearer) => ({
        authRequired: true,
        authenticated: bearer === 'cross-origin-token-30d',
      }),
    });
    assert.deepEqual(booted, { authRequired: true, authenticated: true, mode: 'storage' });
    assert.equal(activeBearer, 'cross-origin-token-30d');

    // Revoked/expired stored token is scrubbed automatically on reload
    activeBearer = 'cross-origin-token-30d';
    const revokedBoot = await resolveInitialAuthState({
      storage: { local, session },
      setBearerToken: (t) => {
        activeBearer = t;
      },
      checkStatus: async () => ({ authRequired: true, authenticated: false }),
    });
    assert.deepEqual(revokedBoot, { authRequired: true, authenticated: false, mode: 'cookie' });
    assert.equal(activeBearer, '');
    assert.equal(readStoredFallbackToken({ local, session }), null);
  }

  // 33c. Cross-origin login + remember=false -> stores in sessionStorage (NOT localStorage)
  {
    const local = createMemoryStorage();
    const session = createMemoryStorage();
    let activeBearer = '';

    const res = await finalizeLoginCarrier({
      token: 'cross-origin-token-12h',
      remember: false,
      storage: { local, session },
      setBearerToken: (t) => {
        activeBearer = t;
      },
      checkStatus: async () => ({ authRequired: true, authenticated: false }),
    });
    assert.deepEqual(res, { mode: 'storage', authenticated: true });
    assert.equal(activeBearer, 'cross-origin-token-12h');
    assert.equal(session.getItem(WEB_AUTH_FALLBACK_TOKEN_KEY), 'cross-origin-token-12h');
    assert.equal(local.getItem(WEB_AUTH_FALLBACK_TOKEN_KEY), null);

    // Explicit clear scrubs both storages
    clearStoredFallbackToken({ local, session });
    assert.equal(readStoredFallbackToken({ local, session }), null);
  }
});

// ---------------------------------------------------------------------------
// 34. Audit Finding Clearing + Watermark Invalidation on Local STRM Rectify
// ---------------------------------------------------------------------------
test('applyRectify (local_strm) clears linked & path-matched audit findings, invalidates watermarks for re-audit, and preserves ignored findings', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cloudsub-audit-rectify-local-'));
  const dbPath = path.join(tmpDir, 'test.db');
  const strmRoot = path.join(tmpDir, 'strm');
  const origFetch = globalThis.fetch;
  try {
    globalThis.fetch = (async () =>
      new Response(JSON.stringify([]), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })) as typeof fetch;
    // Prepare two misclassified local STRM directories + one ignored directory
    const dirOnePiece = path.join(strmRoot, '剧集', '日韩剧', '航海王 (1999) {tmdb-37854}', 'Season 01');
    const dirDragon = path.join(strmRoot, '剧集', '日韩剧', '龙族 (2022) {tmdb-208763}', 'Season 01');
    const dirIgnored = path.join(strmRoot, '电影', '华语电影', '已忽略测试片 (2020)');
    fs.mkdirSync(dirOnePiece, { recursive: true });
    fs.mkdirSync(dirDragon, { recursive: true });
    fs.mkdirSync(dirIgnored, { recursive: true });
    fs.writeFileSync(
      path.join(dirOnePiece, '航海王 (1999) - S01E01.strm'),
      'http://127.0.0.1:3000/api/strm/play?pc=pc34000000001\n',
      'utf8'
    );
    fs.writeFileSync(
      path.join(dirDragon, '龙族 (2022) - S01E01.strm'),
      'http://127.0.0.1:3000/api/strm/play?pc=pc34000000002\n',
      'utf8'
    );

    const db = new CloudSubDatabase(dbPath);
    const libItems: LibraryItem[] = [
      {
        id: 'lib_onepiece',
        tmdb_id: 0,
        media_type: 'tv',
        title: '航海王',
        year: '1999',
        poster: '',
        category: '剧集',
        sub_category: '日韩剧',
        library_path: '/剧集/日韩剧/航海王 (1999) {tmdb-37854}',
        quality: '1080p',
        have_eps: 1,
        total_eps: 1,
        special_eps: 0,
        file_count: 1,
        size_gb: 0.1,
        emby_item_id: 'emby_op',
        updated_at: 1700000000,
      },
      {
        id: 'lib_dragon',
        tmdb_id: 0,
        media_type: 'tv',
        title: '龙族',
        year: '2022',
        poster: '',
        category: '剧集',
        sub_category: '日韩剧',
        library_path: '/剧集/日韩剧/龙族 (2022) {tmdb-208763}',
        quality: '1080p',
        have_eps: 1,
        total_eps: 1,
        special_eps: 0,
        file_count: 1,
        size_gb: 0.1,
        emby_item_id: 'emby_dr',
        updated_at: 1700000000,
      },
      {
        id: 'lib_ignored',
        tmdb_id: 0,
        media_type: 'movie',
        title: '已忽略测试片',
        year: '2020',
        poster: '',
        category: '电影',
        sub_category: '华语电影',
        library_path: '/电影/华语电影/已忽略测试片 (2020)',
        quality: '1080p',
        have_eps: 1,
        total_eps: 1,
        special_eps: 0,
        file_count: 1,
        size_gb: 0.1,
        emby_item_id: 'emby_ig',
        updated_at: 1700000000,
      },
    ];

    const mgr = new FunctionalAuditManager({
      db,
      getServerMode: () => 'proxy',
      getLibraryItems: () => libItems,
      getSubs: () => [],
      getLlmConfig: () => ({
        base: '',
        model: '',
        apiKey: '',
        profileMode: 'auto',
        webSearchEnable: false,
        searchProvider: 'builtin',
        searchUrl: '',
        searchApiKey: '',
      }),
      getTmdbConfig: () => ({ base: '', apiKey: '', proxy: '' }),
      predictRectifyTarget: () => ({
        predictedCategory: '动漫',
        predictedCategoryFolder: '动漫',
        predictedSubCategory: '日本动漫',
        canonicalShowDir: '航海王 (1999) {tmdb-37854}',
        targetPath: '/媒体库/动漫/日本动漫/航海王 (1999) {tmdb-37854}',
      }),
      addLog: () => {},
    });

    const waitAuditDone = async () => {
      for (let i = 0; i < 200; i++) {
        if (mgr.getState().progress.status !== 'running') return mgr.getState();
        await new Promise((r) => setTimeout(r, 10));
      }
      throw new Error('FunctionalAuditManager did not finish in time');
    };

    // 1) Initial full audit produces 3 open findings + 3 issue watermarks
    mgr.start({ mode: 'full', aiEnabled: false });
    const st1 = await waitAuditDone();
    assert.equal(st1.findings.length, 3);
    const fOnePiece = st1.findings.find((f) => f.entityKey === 'lib:lib_onepiece')!;
    const fDragon = st1.findings.find((f) => f.entityKey === 'lib:lib_dragon')!;
    const fIgnored = st1.findings.find((f) => f.entityKey === 'lib:lib_ignored')!;
    assert.ok(fOnePiece && fDragon && fIgnored);

    mgr.ignoreFinding(fIgnored.id, true);
    mgr.markFindingQueued(fOnePiece.id);
    mgr.markFindingQueued(fDragon.id);
    assert.equal(mgr.getState().stats.queuedFindings, 2);
    assert.equal(mgr.getState().stats.ignoredFindings, 1);

    const onePieceSub = makeOnePieceSub();
    const dragonSub: Subscription = {
      ...makeOnePieceSub(),
      id: 99,
      tmdb_id: 208763,
      title: '龙族',
      official: '龙族',
      alias: 'Dragon Raja',
      year: '2022',
      genres: ['动画', '奇幻'],
      region: '华语',
    };
    const svc = new LibraryRectifyService({
      db,
      getConfig: () => ({
        library_root_cid: '0',
        library_root_path: '/媒体库',
        cdir_cid: '',
        cdir_path: '/中转待整理',
        category_dirs: DEFAULT_CATEGORY_DIRS,
        tmdb_base: 'https://api.themoviedb.org/3',
        upgrade_delete_old: false,
        strm_dir: strmRoot,
        strm_base_url: 'http://127.0.0.1:3000',
        strm_enable: true,
        instant_temp_subdir: '_temp',
        emby_auto_refresh: false,
        emby_url: '',
      }),
      getSecrets: () => ({ cookie115: '', tmdb_api_key: '', strm_secret: '', emby_api_key: '' }),
      getSubs: () => [onePieceSub, dragonSub],
      getPending: () => [],
      getWordsReplaceText: () => '',
      getProtected115Cids: () => new Set<string>(),
      applyRectifySubCorrections: () => 0,
      reconcileAllSubscriptionsRealCounts: () => {},
      addLog: () => {},
      persist: () => {},
    });

    // 2) Sequential pushes without scanId reuse the same active scanCache + dedup same finding
    const push1 = await svc.addManualItem({
      scope: 'local_strm',
      folderPath: fOnePiece.currentPath.replace(/^\/+/, ''),
      tmdbId: 37854,
      mediaType: 'tv',
      title: '航海王',
      year: '1999',
      findingId: fOnePiece.id,
      findingEntityKey: fOnePiece.entityKey,
    });
    assert.equal(push1.ok, true);
    assert.equal(push1.item?.findingId, fOnePiece.id);

    const push2 = await svc.addManualItem({
      scope: 'local_strm',
      folderPath: fDragon.currentPath.replace(/^\/+/, ''),
      tmdbId: 208763,
      mediaType: 'tv',
      title: '龙族',
      year: '2022',
      findingId: fDragon.id,
      findingEntityKey: fDragon.entityKey,
    });
    assert.equal(push2.ok, true);
    assert.equal(push2.scanId, push1.scanId, 'Second queued finding must merge into active scanId');
    assert.equal(push2.scanResult?.items.length, 2, 'Both queued findings must coexist in scanCache');

    // Re-pushing fOnePiece must deduplicate in place rather than create a 3rd entry
    const push1Dup = await svc.addManualItem({
      scope: 'local_strm',
      folderPath: fOnePiece.currentPath.replace(/^\/+/, ''),
      tmdbId: 37854,
      mediaType: 'tv',
      title: '航海王',
      year: '1999',
      findingId: fOnePiece.id,
      findingEntityKey: fOnePiece.entityKey,
    });
    assert.equal(push1Dup.ok, true);
    assert.equal(push1Dup.scanId, push1.scanId);
    assert.equal(push1Dup.scanResult?.items.length, 2, 'Duplicate push of same finding must deduplicate');

    // 3) Apply ONLY One Piece -> clears its finding & watermark, leaves Dragon & Ignored intact
    const applyRes1 = await svc.applyRectify(push1.scanId!, [push1.item!.id]);
    assert.equal(applyRes1.ok, true);
    assert.equal(applyRes1.succeeded, 1);

    const stAfterApply1 = mgr.getState();
    assert.equal(stAfterApply1.findings.some((f) => f.id === fOnePiece.id), false, 'Applied finding must be deleted');
    assert.equal(stAfterApply1.findings.some((f) => f.id === fDragon.id && f.status === 'queued_rectify'), true, 'Unapplied finding must remain queued_rectify');
    assert.equal(stAfterApply1.findings.some((f) => f.id === fIgnored.id && f.status === 'ignored'), true, 'Ignored finding must be preserved');
    assert.equal(stAfterApply1.stats.queuedFindings, 1);

    const wmAfterApply1 = db.getAuditWatermarks();
    assert.equal(wmAfterApply1.has('lib:lib_onepiece'), false, 'Rectified entity watermark must be cleared');
    assert.equal(wmAfterApply1.has('lib:lib_dragon'), true, 'Unapplied entity watermark must stay');
    assert.equal(wmAfterApply1.get('lib:lib_ignored')?.ignored, true, 'Ignored entity watermark must stay');

    // 4) Incremental re-audit must NOT skip lib:lib_onepiece (even with identical fingerprint!) and re-reports it as open
    mgr.start({ mode: 'incremental', aiEnabled: false });
    const stInc = await waitAuditDone();
    assert.equal(stInc.progress.targetEntities, 1, 'Only cleared entity should be re-audited in incremental mode');
    assert.equal(stInc.progress.skippedByWatermark, 2, 'Dragon and Ignored stay skipped by watermark');
    const reReported = stInc.findings.find((f) => f.entityKey === 'lib:lib_onepiece');
    assert.ok(reReported, 'Issue persisting on rectified entity must be freshly re-reported');
    assert.equal(reReported!.status, 'open');

    // 5) Path-fallback clearing (regular local scan WITHOUT findingId/findingEntityKey) clears Dragon queued_rectify finding
    const scanFallback = await svc.scanLibraryRectifyLocalStrm(['剧集/日韩剧/龙族 (2022) {tmdb-208763}']);
    assert.equal(scanFallback.ok, true);
    const dragonDirItem = scanFallback.items.find((i) => i.kind === 'misclassified_dir');
    assert.ok(dragonDirItem, 'Regular local scan should flag misclassified Dragon folder');
    assert.equal(dragonDirItem!.findingId, undefined, 'Regular scan item has no explicit findingId');

    const applyDragon = await svc.applyRectify(scanFallback.scanId, [dragonDirItem!.id]);
    assert.equal(applyDragon.ok, true);
    assert.equal(applyDragon.succeeded, 1);
    assert.equal(
      mgr.getState().findings.some((f) => f.id === fDragon.id),
      false,
      'Path-fallback match must clear queued_rectify finding even without explicit findingId'
    );
    assert.equal(db.getAuditWatermarks().has('lib:lib_dragon'), false, 'Dragon watermark must also be cleared');
  } finally {
    globalThis.fetch = origFetch;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 35. Audit Finding Clearing + Watermark Invalidation on 115 Cloud Rectify
// ---------------------------------------------------------------------------
test('applyRectify (cloud_115) clears queued c115:<cid> & Season-subfolder path findings, persists link across restart, and allows incremental re-check', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cloudsub-audit-rectify-c115-'));
  const dbPath = path.join(tmpDir, 'test.db');
  const origFetch = globalThis.fetch;
  try {
    const db = new CloudSubDatabase(dbPath);
    const swordCid = '3577402824536884646';
    const dragonCid = '3573795604205143556';
    const dragonSeasonCid = '3573795604205149999';

    // Seed 115 index mirroring real production mixed_files findings
    db.replaceCloud115FolderSnapshot(
      swordCid,
      [
        { fid: 'f_sw_1', cid: swordCid, pickCode: 'pc_sw1', name: '海贼王被诅咒的圣剑.2004.1080p.mkv', size: 1000, updatedAt: 1700000100 },
        { fid: 'f_sw_2', cid: swordCid, pickCode: 'pc_sw2', name: '灌篮高手剧场版.2022.1080p.mkv', size: 1000, updatedAt: 1700000100 },
      ],
      '电影/动画电影/海贼王：被诅咒的圣剑 (2004) {tmdb-44728}'
    );
    db.replaceCloud115FolderSnapshot(
      dragonCid,
      [],
      '动漫/国产动画/龙族 (2022) {tmdb-208763}'
    );
    db.replaceCloud115FolderSnapshot(
      dragonSeasonCid,
      [
        { fid: 'f_dr_1', cid: dragonSeasonCid, pickCode: 'pc_dr1', name: '龙族.S01E01.1080p.mkv', size: 1000, updatedAt: 1700000100 },
        { fid: 'f_dr_2', cid: dragonSeasonCid, pickCode: 'pc_dr2', name: '火影忍者疾风传.S01E01.1080p.mkv', size: 1000, updatedAt: 1700000100 },
      ],
      '动漫/国产动画/龙族 (2022) {tmdb-208763}/Season 01'
    );

    const mgr = new FunctionalAuditManager({
      db,
      getServerMode: () => 'proxy',
      getLibraryItems: () => [],
      getSubs: () => [],
      getLlmConfig: () => ({
        base: '',
        model: '',
        apiKey: '',
        profileMode: 'auto',
        webSearchEnable: false,
        searchProvider: 'builtin',
        searchUrl: '',
        searchApiKey: '',
      }),
      getTmdbConfig: () => ({ base: '', apiKey: '', proxy: '' }),
      predictRectifyTarget: () => ({
        predictedCategory: '电影',
        predictedCategoryFolder: '电影',
        predictedSubCategory: '动画电影',
        canonicalShowDir: '海贼王：被诅咒的圣剑 (2004) {tmdb-44728}',
        targetPath: '/媒体库/电影/动画电影/海贼王：被诅咒的圣剑 (2004) {tmdb-44728}',
      }),
      addLog: () => {},
    });

    const waitAuditDone = async () => {
      for (let i = 0; i < 200; i++) {
        if (mgr.getState().progress.status !== 'running') return mgr.getState();
        await new Promise((r) => setTimeout(r, 10));
      }
      throw new Error('FunctionalAuditManager did not finish in time');
    };

    mgr.start({ mode: 'full', aiEnabled: false });
    const st1 = await waitAuditDone();
    const fSword = st1.findings.find((f) => f.entityKey === `c115:${swordCid}`)!;
    const fDragon = st1.findings.find((f) => f.entityKey === `c115:${dragonCid}`)!;
    assert.ok(fSword && fDragon, 'Both 115 mixed_files findings must be detected');
    assert.equal(fSword.category, 'mixed_files');
    assert.equal(fDragon.category, 'mixed_files');

    mgr.markFindingQueued(fSword.id);
    mgr.markFindingQueued(fDragon.id);
    assert.equal(mgr.getState().stats.queuedFindings, 2);

    const makeCloudCtx = (database: CloudSubDatabase) => ({
      db: database,
      getConfig: () => ({
        library_root_cid: '100',
        library_root_path: '/媒体库',
        cdir_cid: '',
        cdir_path: '/中转待整理',
        category_dirs: DEFAULT_CATEGORY_DIRS,
        tmdb_base: 'https://api.themoviedb.org/3',
        upgrade_delete_old: false,
        strm_dir: '',
        strm_base_url: 'http://127.0.0.1:3000',
        strm_enable: false,
        instant_temp_subdir: '_temp',
        emby_auto_refresh: false,
        emby_url: '',
      }),
      getSecrets: () => ({
        cookie115: 'UID=test_uid; CID=test_cid; SEID=test_seid',
        tmdb_api_key: '',
        strm_secret: '',
        emby_api_key: '',
      }),
      getSubs: () => [],
      getPending: () => [],
      getWordsReplaceText: () => '',
      getProtected115Cids: () => new Set<string>(['100']),
      applyRectifySubCorrections: () => 0,
      reconcileAllSubscriptionsRealCounts: () => {},
      addLog: () => {},
      persist: () => {},
    });

    const svc1 = new LibraryRectifyService(makeCloudCtx(db));

    // Queue finding 1 with explicit link, then push same folderCid with /媒体库 prefix -> must deduplicate & keep link
    const q1 = await svc1.addManualItem({
      scope: 'cloud_115',
      folderCid: swordCid,
      parentCid: '202',
      folderPath: fSword.currentPath,
      tmdbId: 44728,
      mediaType: 'movie',
      title: '海贼王：被诅咒的圣剑',
      year: '2004',
      genres: ['动画'],
      findingId: fSword.id,
      findingEntityKey: fSword.entityKey,
    });
    assert.equal(q1.ok, true);
    assert.equal(q1.item?.findingId, fSword.id);

    const q1WithRootPrefix = await svc1.addManualItem({
      scope: 'cloud_115',
      folderCid: swordCid,
      parentCid: '202',
      folderPath: `/媒体库${fSword.currentPath}`,
      tmdbId: 44728,
      mediaType: 'movie',
      title: '海贼王：被诅咒的圣剑',
      year: '2004',
      genres: ['动画'],
    });
    assert.equal(q1WithRootPrefix.ok, true);
    assert.equal(q1WithRootPrefix.scanId, q1.scanId);
    assert.equal(q1WithRootPrefix.scanResult?.items.length, 1, 'Same folderCid with /媒体库 prefix must deduplicate');
    assert.equal(q1WithRootPrefix.item?.findingId, fSword.id, 'Existing findingId must be preserved on dedup update');

    // Simulate restart -> findingId & findingEntityKey persist in SQLite scan cache
    const svc2 = new LibraryRectifyService(makeCloudCtx(db));
    svc2.loadScanCacheFromDb();
    const restoredItem = svc2.getTaskState().scanResult?.items.find((i) => i.id === q1.item!.id);
    assert.equal(restoredItem?.findingId, fSword.id);
    assert.equal(restoredItem?.findingEntityKey, `c115:${swordCid}`);

    // Mock 115 API for move_or_merge_dir (rename in place inside targetSubCatCid '202') + trash_files
    globalThis.fetch = (async (input: unknown) => {
      const url = String(input);
      if (url.includes('webapi.115.com/files') && url.includes('cid=100')) {
        return new Response(
          JSON.stringify({ state: true, data: [{ cid: '201', pid: '100', n: '电影' }] }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (url.includes('webapi.115.com/files') && url.includes('cid=201')) {
        return new Response(
          JSON.stringify({ state: true, data: [{ cid: '202', pid: '201', n: '动画电影' }] }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (url.includes('webapi.115.com/files/edit') || url.includes('webapi.115.com/rb/delete')) {
        return new Response(JSON.stringify({ state: true }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ state: true, data: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as typeof fetch;

    const applyCloud1 = await svc2.applyRectify(q1.scanId!, [q1.item!.id]);
    assert.equal(applyCloud1.ok, true);
    assert.equal(applyCloud1.succeeded, 1);

    // Sword finding & watermark must be cleared; Dragon remains queued_rectify
    assert.equal(mgr.getState().findings.some((f) => f.id === fSword.id), false, '115 applied finding must be cleared');
    assert.equal(db.getAuditWatermarks().has(`c115:${swordCid}`), false, '115 applied watermark must be cleared');
    assert.equal(mgr.getState().findings.some((f) => f.id === fDragon.id), true, 'Unapplied Dragon finding stays');

    // Incremental audit on unchanged (still mixed) 115 index must re-detect Sword (NOT suppressed by old watermark!)
    mgr.start({ mode: 'incremental', aiEnabled: false });
    const stIncReReport = await waitAuditDone();
    assert.equal(stIncReReport.progress.targetEntities, 1);
    assert.equal(
      stIncReReport.findings.some((f) => f.entityKey === `c115:${swordCid}` && f.status === 'open'),
      true,
      'Cleared watermark must allow incremental audit to re-report recurring/unfixed 115 issue'
    );

    // Now test Season-subfolder trash_files path-fallback on Dragon (parentCid is Season 01 CID != show CID!)
    const scanCacheKey = 'rectify_scan_cache_v1';
    const seasonTrashScanId = 'scan_season_trash_test';
    db.setKv(scanCacheKey, [
      {
        scanId: seasonTrashScanId,
        createdAt: Date.now(),
        scope: 'cloud_115',
        items: [
          {
            id: 'trash_dragon_bad_ep',
            kind: 'mixed_wrong_video',
            severity: 'high',
            title: '火影忍者疾风传.S01E01.1080p.mkv',
            currentPath: '/媒体库/动漫/国产动画/龙族 (2022) {tmdb-208763}/Season 01/火影忍者疾风传.S01E01.1080p.mkv',
            targetPath: '移入 115 回收站',
            actionLabel: '移入回收站',
            reason: '混片清理',
            selectedByDefault: true,
          },
        ],
        plans: {
          trash_dragon_bad_ep: {
            op: 'trash_files',
            fids: ['f_dr_2'],
            parentCid: dragonSeasonCid,
            primaryFileName: '火影忍者疾风传.S01E01.1080p.mkv',
            folderPath: '/媒体库/动漫/国产动画/龙族 (2022) {tmdb-208763}/Season 01',
          },
        },
      },
    ]);
    const svc3 = new LibraryRectifyService(makeCloudCtx(db));
    svc3.loadScanCacheFromDb();
    const applyDragonTrash = await svc3.applyRectify(seasonTrashScanId, ['trash_dragon_bad_ep']);
    assert.equal(applyDragonTrash.ok, true);
    assert.equal(applyDragonTrash.succeeded, 1);
    assert.equal(
      mgr.getState().findings.some((f) => f.id === fDragon.id),
      false,
      'Season-subfolder trash_files must clear parent show c115:<showCid> finding via normalized show path'
    );
    assert.equal(
      db.getAuditWatermarks().has(`c115:${dragonCid}`),
      false,
      'Parent show watermark must also be cleared'
    );
  } finally {
    globalThis.fetch = origFetch;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 36. Grace-aware subscription overflow & anomaly detection (JOJO #115 vs real overflow)
// ---------------------------------------------------------------------------
test('evaluateSubscriptionOverflow & isSubscriptionAnomaly enforce zero grace & TMDB aired cap (JOJO 217 vs 202 aired / 214 fallback flagged)', () => {
  assert.equal(computeOngoingEpisodeGrace({ isEnded: false, seasonEpCount: 24, totalRegularEps: 214 }), 0);
  assert.equal(computeOngoingEpisodeGrace({ isEnded: false, seasonEpCount: 140, totalRegularEps: 200 }), 0);
  assert.equal(computeOngoingEpisodeGrace({ isEnded: true, seasonEpCount: 24, totalRegularEps: 24 }), 0);

  const jojoSeasonsNoAired: TmdbSeasonInfo[] = [
    { season_number: 1, episode_count: 26 },
    { season_number: 2, episode_count: 48 },
    { season_number: 3, episode_count: 39 },
    { season_number: 4, episode_count: 39 },
    { season_number: 5, episode_count: 38 },
    { season_number: 6, episode_count: 24 },
  ];
  const jojoSeasonsAired202: TmdbSeasonInfo[] = [
    { season_number: 1, episode_count: 26, aired_episode_count: 26 },
    { season_number: 2, episode_count: 48, aired_episode_count: 48 },
    { season_number: 3, episode_count: 39, aired_episode_count: 39 },
    { season_number: 4, episode_count: 39, aired_episode_count: 39 },
    { season_number: 5, episode_count: 38, aired_episode_count: 38 },
    { season_number: 6, episode_count: 24, aired_episode_count: 12 },
  ];

  const jojoBase: Pick<
    Subscription,
    'id' | 'media_type' | 'have_eps' | 'total_eps' | 'season_map' | 'tmdb_status' | 'state_detail'
  > &
    Partial<Pick<Subscription, 'aired_eps' | 'tmdb_episode_group_id'>> = {
    id: 115,
    media_type: 'tv',
    have_eps: 217,
    total_eps: 214,
    season_map: jojoSeasonsNoAired,
    tmdb_status: 'Returning Series',
    state_detail: '连载中 · 已追平 (217/214)',
  };

  // 1) Aired unknown fallback -> planned 214 (+0 grace): 217/214 is overflow (+3), 214/214 is OK
  const jojoFallback = evaluateSubscriptionOverflow(jojoBase);
  assert.equal(jojoFallback.ongoingGrace, 0);
  assert.equal(jojoFallback.withinOngoingGrace, false);
  assert.equal(jojoFallback.usedAiredCap, false);
  assert.equal(jojoFallback.allowedMaxEps, 214);
  assert.equal(jojoFallback.isRawOverflow, true);
  assert.equal(jojoFallback.isOverflow, true);
  assert.equal(jojoFallback.extraEps, 3);
  assert.equal(isSubscriptionAnomaly(jojoBase), true);
  assert.equal(evaluateSubscriptionOverflow({ ...jojoBase, have_eps: 214 }).isOverflow, false);
  assert.equal(isSubscriptionAnomaly({ ...jojoBase, have_eps: 214 }), false);

  // 2) With TMDB actually-aired 202 (S06 aired 12/24): cap = 202 (+0 grace) -> 217 is +15 overflow, 203 is +1 overflow, 202 is OK
  const jojoAired217 = { ...jojoBase, season_map: jojoSeasonsAired202, aired_eps: 202 };
  const jojoAiredEval = evaluateSubscriptionOverflow(jojoAired217);
  assert.equal(jojoAiredEval.usedAiredCap, true);
  assert.equal(jojoAiredEval.airedEps, 202);
  assert.equal(jojoAiredEval.allowedMaxEps, 202);
  assert.equal(jojoAiredEval.isOverflow, true);
  assert.equal(jojoAiredEval.extraEps, 15);
  assert.equal(isSubscriptionAnomaly(jojoAired217), true);
  assert.equal(evaluateSubscriptionOverflow({ ...jojoAired217, have_eps: 203 }).isOverflow, true);
  assert.equal(evaluateSubscriptionOverflow({ ...jojoAired217, have_eps: 202 }).isOverflow, false);
  assert.equal(isSubscriptionAnomaly({ ...jojoAired217, have_eps: 202 }), false);

  // 3) Ended show gets strict +0 grace -> even +1 episode is overflow anomaly
  const endedSub = {
    id: 201,
    media_type: 'tv' as const,
    have_eps: 25,
    total_eps: 24,
    season_map: [{ season_number: 1, episode_count: 24 }],
    tmdb_status: 'Ended',
    state_detail: '已齐 25/24 集',
  };
  const endedEval = evaluateSubscriptionOverflow(endedSub);
  assert.equal(endedEval.ongoingGrace, 0);
  assert.equal(endedEval.isOverflow, true);
  assert.equal(isSubscriptionAnomaly(endedSub), true);

  // 4) Empty/un-enriched tmdb_status is strictly +0 against total_eps
  const unknownStatusSub = { ...endedSub, id: 202, tmdb_status: '' };
  assert.equal(evaluateSubscriptionOverflow(unknownStatusSub).ongoingGrace, 0);
  assert.equal(evaluateSubscriptionOverflow(unknownStatusSub).isOverflow, true);

  // 5) Long-running single-season ongoing anime (>=100 eps) ALSO has zero grace (140 allowed, 141 flagged)
  const longAnime = {
    id: 203,
    media_type: 'tv' as const,
    have_eps: 140,
    total_eps: 140,
    season_map: [{ season_number: 1, episode_count: 140 }],
    tmdb_status: 'Returning Series',
    state_detail: '连载中 · 已追平 (140/140)',
  };
  assert.equal(evaluateSubscriptionOverflow(longAnime).ongoingGrace, 0);
  assert.equal(evaluateSubscriptionOverflow(longAnime).isOverflow, false);
  assert.equal(evaluateSubscriptionOverflow({ ...longAnime, have_eps: 141 }).isOverflow, true);
  assert.equal(evaluateSubscriptionOverflow({ ...longAnime, have_eps: 152 }).isOverflow, true);

  // 6) Suspect membership or anomaly state_detail still flags anomaly even when have_eps <= cap
  const jojoClean202 = { ...jojoAired217, have_eps: 202 };
  assert.equal(isSubscriptionAnomaly(jojoClean202, new Set([115])), true);
  assert.equal(isSubscriptionAnomaly({ ...jojoClean202, state_detail: 'Emby 点播无源 · 已自动加入追更' }), true);
});

// ---------------------------------------------------------------------------
// 37. applyCompletionPolicy & reconcileAllSubscriptionsRealCounts heal paused stale state_detail (#16 龙珠大魔)
// ---------------------------------------------------------------------------
test('applyCompletionPolicy & reconcileAllSubscriptionsRealCounts heal paused stale state_detail (#16 龙珠大魔) & preserve done_action=stop reopen', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-sub-state-'));
  const dbPath = path.join(tmpDir, 'test.db');
  const strmDir = path.join(tmpDir, 'strm');
  const prevDb = process.env.CLOUDSUB_DB;
  const prevClean = process.env.CLOUDSUB_CLEAN_START;
  const prevStrm = process.env.CLOUDSUB_STRM_DIR;

  let s1: CloudSubStore | null = null;
  let s2: CloudSubStore | null = null;
  try {
    // Prepare local STRM directory matching #16 龙珠大魔: S00=20 specials, S01=7 regular eps
    const showDir = path.join(strmDir, '动漫', '日本动漫', '龙珠大魔 (2024) {tmdb-236994}');
    fs.mkdirSync(path.join(showDir, 'Season 00'), { recursive: true });
    fs.mkdirSync(path.join(showDir, 'Season 01'), { recursive: true });
    for (let i = 1; i <= 20; i++) {
      fs.writeFileSync(
        path.join(showDir, 'Season 00', `龙珠大魔 - S00E${String(i).padStart(2, '0')}.strm`),
        'http://127.0.0.1/strm/s0'
      );
    }
    for (let i = 1; i <= 7; i++) {
      fs.writeFileSync(
        path.join(showDir, 'Season 01', `龙珠大魔 - S01E${String(i).padStart(2, '0')}.strm`),
        'http://127.0.0.1/strm/s1'
      );
    }

    process.env.CLOUDSUB_DB = dbPath;
    process.env.CLOUDSUB_CLEAN_START = 'true';
    process.env.CLOUDSUB_STRM_DIR = strmDir;

    s1 = new CloudSubStore();
    s1.cfg.strm_enable = true;
    s1.cfg.strm_dir = strmDir;

    // Seed #16 龙珠大魔 in exact production stale state (counts already match disk, ONLY state_detail is stale!)
    const daima = s1.addSubscription({
      tmdb_id: 236994,
      media_type: 'tv',
      title: '龙珠大魔',
      year: '2024',
    });
    daima.status = 'paused';
    daima.state = 'tracking';
    daima.state_detail = '已齐 27/20 集';
    daima.total_eps = 20;
    daima.have_eps = 7;
    daima.special_eps = 20;
    daima.missing_eps = 13;
    daima.tmdb_status = 'Ended';
    s1.persist({ immediate: true });

    const rec = s1.reconcileAllSubscriptionsRealCounts({ silent: true });
    assert.equal(rec.corrected, 1, 'Stale state_detail alone must count as corrected and persist');
    assert.equal(daima.status, 'paused');
    assert.equal(daima.state, 'tracking');
    assert.equal(daima.state_detail, '已暂停 · 缺 13 集');
    s1.persist({ immediate: true });

    // Verify done_action='stop' preserves '已完结' across repeated syncs and still auto-reopens on missing eps
    s1.cfg.done_action = 'stop';
    const endedSub = s1.addSubscription({
      tmdb_id: 990001,
      media_type: 'tv',
      title: '测试完结剧',
      year: '2024',
    });
    endedSub.status = 'active';
    endedSub.total_eps = 20;
    endedSub.have_eps = 20;
    endedSub.missing_eps = 0;
    endedSub.tmdb_status = 'Ended';

    s1.applyCompletionPolicy(endedSub);
    assert.equal(endedSub.status, 'paused');
    assert.equal(endedSub.state, 'complete');
    assert.match(endedSub.state_detail, /已完结/);

    // Second applyCompletionPolicy (simulating Emby sync) MUST keep '已完结'
    s1.applyCompletionPolicy(endedSub);
    assert.equal(endedSub.status, 'paused');
    assert.match(endedSub.state_detail, /已完结/, 'Repeated sync must not erase 已完结 on done_action=stop');

    // Now an episode goes missing -> MUST auto-reopen to active/tracking
    endedSub.have_eps = 18;
    endedSub.missing_eps = 2;
    const reopenRes = s1.applyCompletionPolicy(endedSub);
    assert.equal(reopenRes.reopened, true);
    assert.equal(endedSub.status, 'active');
    assert.equal(endedSub.state, 'tracking');
    assert.equal(endedSub.state_detail, '追更中 · 缺 2 集');

    // Paused ongoing series at missing_eps=0 updates state_detail accurately
    const ongoingPaused = s1.addSubscription({
      tmdb_id: 990002,
      media_type: 'tv',
      title: '测试暂停连载',
      year: '2025',
    });
    ongoingPaused.status = 'paused';
    ongoingPaused.total_eps = 24;
    ongoingPaused.have_eps = 24;
    ongoingPaused.missing_eps = 0;
    ongoingPaused.tmdb_status = 'Returning Series';
    ongoingPaused.state_detail = '追更中 · 缺 5 集';
    s1.applyCompletionPolicy(ongoingPaused);
    assert.equal(ongoingPaused.status, 'paused');
    assert.equal(ongoingPaused.state, 'tracking');
    assert.equal(ongoingPaused.state_detail, '已暂停 · 连载已追平 (24/24)');
    s1.persist({ immediate: true });
    s1.db.close();
    s1 = null;

    // Restart from SQLite -> #16 龙珠大魔 healed state_detail must survive restart
    s2 = new CloudSubStore();
    const reloaded = s2.subs.find((x) => x.tmdb_id === 236994);
    assert.equal(reloaded?.state_detail, '已暂停 · 缺 13 集');
    assert.equal(reloaded?.have_eps, 7);
    assert.equal(reloaded?.special_eps, 20);
    assert.equal(reloaded?.missing_eps, 13);
  } finally {
    if (s1) s1.db.close();
    if (s2) s2.db.close();
    if (prevDb === undefined) delete process.env.CLOUDSUB_DB;
    else process.env.CLOUDSUB_DB = prevDb;
    if (prevClean === undefined) delete process.env.CLOUDSUB_CLEAN_START;
    else process.env.CLOUDSUB_CLEAN_START = prevClean;
    if (prevStrm === undefined) delete process.env.CLOUDSUB_STRM_DIR;
    else process.env.CLOUDSUB_STRM_DIR = prevStrm;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 38. Suspects lifecycle: clear, rule edit, status change, delete & boot pruning leave zero zombies
// ---------------------------------------------------------------------------
test('suspects clear, rule edit, pause/done/delete, and startup boot never leave zombie suspects', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-suspect-life-'));
  const dbPath = path.join(tmpDir, 'test.db');
  const prevDb = process.env.CLOUDSUB_DB;
  const prevClean = process.env.CLOUDSUB_CLEAN_START;

  let st: CloudSubStore | null = null;
  let stBoot: CloudSubStore | null = null;
  try {
    process.env.CLOUDSUB_DB = dbPath;
    process.env.CLOUDSUB_CLEAN_START = 'true';
    st = new CloudSubStore();

    // Minimal Express route harness matching registerAuthRoutes pattern
    type RouteHandler = (req: any, res: any) => any;
    const postHandlers = new Map<string, RouteHandler>();
    const fakeApp: any = {
      get: () => {},
      post: (route: string, handler: RouteHandler) => {
        postHandlers.set(route, handler);
      },
    };
    const fakeDeps: any = {
      store: st,
      authMiddleware: (_req: any, _res: any, next: () => void) => next(),
      withJobLock: async (_k: string, fn: () => any) => fn(),
      getRuntimeMeta: () => ({}),
    };
    registerPendingRoutes(fakeApp, fakeDeps);
    registerSubscriptionRoutes(fakeApp, fakeDeps);

    const invokePost = async (route: string, body: Record<string, unknown>) => {
      const h = postHandlers.get(route);
      assert.ok(h, `Expected route ${route}`);
      let statusCode = 200;
      let jsonBody: any = null;
      const res = {
        status(code: number) {
          statusCode = code;
          return this;
        },
        json(payload: any) {
          jsonBody = payload;
          return this;
        },
      };
      await h({ body }, res);
      return { statusCode, body: jsonBody };
    };

    // (a) POST /api/suspect/clear resets skip_rounds & miss_rounds so runSkipWatchReal does NOT resurrect it
    const subA = st.addSubscription({ tmdb_id: 881001, media_type: 'tv', title: '疑似剧A', year: '2025' });
    subA.skip_rounds = 4;
    subA.miss_rounds = 3;
    st.upsertSuspect(subA, 'skip', 4, '连续 4 轮跳过', 'sample');
    assert.equal(st.suspects.length, 1);

    const clearRes = await invokePost('/api/suspect/clear', { id: st.suspects[0].id });
    assert.equal(clearRes.statusCode, 200);
    assert.equal(st.suspects.length, 0);
    assert.equal(subA.skip_rounds, 0);
    assert.equal(subA.miss_rounds, 0);
    st.runSkipWatchReal();
    assert.equal(st.suspects.length, 0, 'Cleared suspect must NOT resurrect on runSkipWatchReal');

    // (b) Editing matching rules (include_words) clears suspect & rounds
    subA.skip_rounds = 3;
    st.upsertSuspect(subA, 'skip', 3, '必含词过严', 'sample');
    assert.equal(st.suspects.length, 1);
    const editRes = await invokePost('/api/subscriptions/update', { id: subA.id, include_words: '' });
    // First set non-empty then clear to ensure change triggers clear
    assert.equal(editRes.statusCode, 200);
    const editRes2 = await invokePost('/api/subscriptions/update', { id: subA.id, include_words: '4K' });
    assert.equal(editRes2.statusCode, 200);
    assert.equal(st.suspects.length, 0, 'Editing include_words must clear stale suspect');
    assert.equal(subA.skip_rounds, 0);

    // (c) Marking status='done' updates state='complete', clears '无源' state_detail & suspects
    const subNoSrc = st.addSubscription({
      tmdb_id: 881002,
      media_type: 'movie',
      title: '无源电影B',
      year: '2025',
      sub_source: 'emby_no_source',
    });
    subNoSrc.state_detail = 'Emby 点播无源 · 已自动加入追更';
    subNoSrc.skip_rounds = 3;
    st.upsertSuspect(subNoSrc, 'skip', 3, 'skip', 'sample');
    assert.equal(isSubscriptionAnomaly(subNoSrc, new Set([subNoSrc.id])), true);

    const doneRes = await invokePost('/api/subscriptions/update', { id: subNoSrc.id, status: 'done' });
    assert.equal(doneRes.statusCode, 200);
    assert.equal(subNoSrc.status, 'done');
    assert.equal(subNoSrc.state, 'complete');
    assert.equal(isSubscriptionAnomaly(subNoSrc, new Set(st.suspects.map((x) => x.sub_id))), false);
    assert.equal(st.suspects.some((x) => x.sub_id === subNoSrc.id), false);

    // (d) Pausing clears suspect & rounds; resuming later does NOT resurrect pre-pause suspect
    subA.skip_rounds = 3;
    st.upsertSuspect(subA, 'skip', 3, 'skip', 'sample');
    await invokePost('/api/subscriptions/update', { id: subA.id, status: 'paused' });
    assert.equal(st.suspects.some((x) => x.sub_id === subA.id), false);
    assert.equal(subA.skip_rounds, 0);
    await invokePost('/api/subscriptions/update', { id: subA.id, status: 'active' });
    st.runSkipWatchReal();
    assert.equal(st.suspects.some((x) => x.sub_id === subA.id), false);

    // (e) Deleting subscription immediately prunes its suspect
    const subDel = st.addSubscription({ tmdb_id: 881003, media_type: 'tv', title: '待删剧C', year: '2025' });
    subDel.skip_rounds = 2;
    st.upsertSuspect(subDel, 'skip', 2, 'skip', 'sample');
    assert.equal(st.suspects.some((x) => x.sub_id === subDel.id), true);
    const delRes = await invokePost('/api/subscriptions/delete', { id: subDel.id });
    assert.equal(delRes.statusCode, 200);
    assert.equal(st.suspects.some((x) => x.sub_id === subDel.id), false, 'Delete sub must prune suspect immediately');

    // (f) Startup boot prunes orphan/non-active suspects persisted in DB
    subA.status = 'paused';
    subA.skip_rounds = 5;
    st.suspects.push({
      id: 999,
      sub_id: subA.id,
      title: subA.title,
      year: subA.year,
      media_type: 'tv',
      poster: '',
      kind: 'skip',
      rounds: 5,
      reason: 'stale',
      last_note: 'stale',
      updated_at: Math.floor(Date.now() / 1000),
    });
    st.persist({ immediate: true });
    st.db.close();
    st = null;

    stBoot = new CloudSubStore();
    assert.equal(stBoot.suspects.length, 0, 'Boot must prune suspects for non-active/deleted subs');
    const bootSubA = stBoot.subs.find((x) => x.id === subA.id);
    assert.equal(bootSubA?.skip_rounds, 0);
  } finally {
    if (st) st.db.close();
    if (stBoot) stBoot.db.close();
    if (prevDb === undefined) delete process.env.CLOUDSUB_DB;
    else process.env.CLOUDSUB_DB = prevDb;
    if (prevClean === undefined) delete process.env.CLOUDSUB_CLEAN_START;
    else process.env.CLOUDSUB_CLEAN_START = prevClean;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 39. pollSubscriptionReal clears suspect on positive lib-dedup match; deleteLibraryResourcesReal reconciles sub
// ---------------------------------------------------------------------------
test('pollSubscriptionReal clears suspect on positive match (skippedByLib) and deleteLibraryResourcesReal reconciles linked subscription', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-poll-del-'));
  const dbPath = path.join(tmpDir, 'test.db');
  const strmDir = path.join(tmpDir, 'strm');
  const prevDb = process.env.CLOUDSUB_DB;
  const prevClean = process.env.CLOUDSUB_CLEAN_START;
  const prevStrm = process.env.CLOUDSUB_STRM_DIR;
  const origFetch = globalThis.fetch;

  let st: CloudSubStore | null = null;
  try {
    process.env.CLOUDSUB_DB = dbPath;
    process.env.CLOUDSUB_CLEAN_START = 'true';
    process.env.CLOUDSUB_STRM_DIR = strmDir;

    st = new CloudSubStore();
    st.cfg.pansou_url = 'http://127.0.0.1:8888';
    st.cfg.auto_transfer = false;
    st.cfg.lib_check = true;
    st.cfg.strm_enable = true;
    st.cfg.strm_dir = strmDir;

    // 1. pollSubscriptionReal with candidate matched & skipped by Emby library dedup (transferred === 0, skippedByLib > 0)
    const subPoll = st.addSubscription({
      tmdb_id: 771001,
      media_type: 'movie',
      title: '星际穿越',
      year: '2014',
      genres: ['科幻', '剧情'],
      region: '欧美',
    });
    subPoll.status = 'active';
    subPoll.have_eps = 1;
    subPoll.total_eps = 1;
    subPoll.missing_eps = 0;
    subPoll.skip_rounds = 3;
    st.upsertSuspect(subPoll, 'skip', 3, '连续 3 轮跳过', 'old');
    st.library.push({
      id: 'lib_interstellar',
      tmdb_id: 771001,
      title: '星际穿越',
      year: '2014',
      media_type: 'movie',
      category: '电影',
      sub_category: '欧美电影',
      poster: '',
      library_path: '/媒体库/电影/欧美电影/星际穿越 (2014) {tmdb-771001}',
      quality: '4K · REMUX · HDR',
      have_eps: 1,
      total_eps: 1,
      special_eps: 0,
      file_count: 1,
      size_gb: 60,
      emby_item_id: 'emby_interstellar',
      updated_at: Math.floor(Date.now() / 1000),
    });

    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          code: 0,
          data: {
            merged_by_type: {
              '115': [
                {
                  url: 'https://115cdn.com/s/swinterstellar1',
                  password: '',
                  note: '星际穿越 2014 1080p WEB-DL H265 中字',
                  datetime: '2026-12-15T12:00:00Z',
                },
              ],
            },
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      )) as typeof fetch;

    const pollRes = await st.pollSubscriptionReal(subPoll.id);
    assert.equal(pollRes.ok, true);
    assert.equal(subPoll.skip_rounds, 0, 'Positive lib-dedup match must reset skip_rounds');
    assert.equal(subPoll.miss_rounds, 0);
    assert.equal(
      st.suspects.some((sp) => sp.sub_id === subPoll.id),
      false,
      'Positive lib-dedup match must clear stale suspect even when transferred === 0'
    );

    // 2. deleteLibraryResourcesReal on a completed subscription reopens sub & updates counts/state_detail
    const tvShowDir = path.join(strmDir, '剧集', '国产剧', '测试删库剧 (2025) {tmdb-771002}', 'Season 01');
    fs.mkdirSync(tvShowDir, { recursive: true });
    fs.writeFileSync(path.join(tvShowDir, '测试删库剧 - S01E01.strm'), 'http://127.0.0.1/strm/1');
    fs.writeFileSync(path.join(tvShowDir, '测试删库剧 - S01E02.strm'), 'http://127.0.0.1/strm/2');

    const subTv = st.addSubscription({
      tmdb_id: 771002,
      media_type: 'tv',
      title: '测试删库剧',
      year: '2025',
      genres: ['剧情'],
      region: '华语',
    });
    subTv.total_eps = 2;
    subTv.have_eps = 2;
    subTv.missing_eps = 0;
    subTv.status = 'done';
    subTv.state = 'complete';
    subTv.state_detail = '已齐 2/2 集';
    subTv.tmdb_status = 'Ended';

    st.library.push({
      id: 'lib_del_tv',
      tmdb_id: 771002,
      title: '测试删库剧',
      year: '2025',
      media_type: 'tv',
      category: '剧集',
      sub_category: '国产剧',
      poster: '',
      library_path: '/媒体库/剧集/国产剧/测试删库剧 (2025) {tmdb-771002}',
      quality: '1080P',
      have_eps: 2,
      total_eps: 2,
      special_eps: 0,
      file_count: 2,
      size_gb: 2,
      emby_item_id: 'emby_del_tv',
      updated_at: Math.floor(Date.now() / 1000),
    });

    const delRes = await st.deleteLibraryResourcesReal({
      itemIds: ['lib_del_tv'],
      deleteCloud: false,
      deleteStrm: true,
      removeRecord: true,
      triggerEmbyRefresh: false,
    });
    assert.equal(delRes.ok, true);
    assert.equal(subTv.have_eps, 0);
    assert.equal(subTv.missing_eps, 2);
    assert.equal(subTv.status, 'active', 'Deleting all STRM files must reopen completed subscription');
    assert.equal(subTv.state, 'tracking');
    assert.equal(subTv.state_detail, '追更中 · 缺 2 集');
  } finally {
    globalThis.fetch = origFetch;
    if (st) st.db.close();
    if (prevDb === undefined) delete process.env.CLOUDSUB_DB;
    else process.env.CLOUDSUB_DB = prevDb;
    if (prevClean === undefined) delete process.env.CLOUDSUB_CLEAN_START;
    else process.env.CLOUDSUB_CLEAN_START = prevClean;
    if (prevStrm === undefined) delete process.env.CLOUDSUB_STRM_DIR;
    else process.env.CLOUDSUB_STRM_DIR = prevStrm;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 40. TMDB aired-episode derivation & season payload counting
// ---------------------------------------------------------------------------
test('deriveAiredSeasonsFromTmdbDetail & countAiredEpisodesFromTmdbSeasonPayload derive exact aired caps & fallbacks', () => {
  const jojoSeasons: TmdbSeasonInfo[] = [
    { season_number: 1, episode_count: 26, air_date: '2012-10-06' },
    { season_number: 2, episode_count: 48, air_date: '2014-04-05' },
    { season_number: 3, episode_count: 39, air_date: '2016-04-02' },
    { season_number: 4, episode_count: 39, air_date: '2018-10-06' },
    { season_number: 5, episode_count: 38, air_date: '2021-12-01' },
    { season_number: 6, episode_count: 24, air_date: '2026-03-19' },
  ];

  // 1) Ongoing JOJO mid-S06 (last=S06E12, next=S06E13): 190 + 12 = 202, verify S06
  const jojoDerived = deriveAiredSeasonsFromTmdbDetail({
    seasons: jojoSeasons,
    tmdbStatus: 'Returning Series',
    lastEpisodeToAir: { season_number: 6, episode_number: 12, air_date: '2026-12-10' },
    nextEpisodeToAir: { season_number: 6, episode_number: 13, air_date: '2026-12-17' },
    hasLastEpisodeField: true,
    todayYmd: '2026-12-15',
  });
  assert.equal(jojoDerived.airedTotal, 202);
  assert.equal(jojoDerived.seasons[5].aired_episode_count, 12);
  assert.deepEqual(jojoDerived.verifySeasonNumbers, [6]);

  // 2) Ongoing show between seasons (S01=12 fully aired, S02 planned future): 0 extra /season calls needed
  const betweenDerived = deriveAiredSeasonsFromTmdbDetail({
    seasons: [
      { season_number: 1, episode_count: 12, air_date: '2025-01-05' },
      { season_number: 2, episode_count: 12, air_date: '2027-04-01' },
    ],
    tmdbStatus: 'Returning Series',
    lastEpisodeToAir: { season_number: 1, episode_number: 12, air_date: '2025-03-23' },
    nextEpisodeToAir: null,
    hasLastEpisodeField: true,
    todayYmd: '2026-12-15',
  });
  assert.equal(betweenDerived.airedTotal, 12);
  assert.equal(betweenDerived.seasons[0].aired_episode_count, 12);
  assert.equal(betweenDerived.seasons[1].aired_episode_count, 0);
  assert.deepEqual(betweenDerived.verifySeasonNumbers, []);

  // 3) Unaired In Production / Planned show (last_episode_to_air = null, future air_date): airedTotal = 0
  const unairedDerived = deriveAiredSeasonsFromTmdbDetail({
    seasons: [{ season_number: 1, episode_count: 16, air_date: '2027-06-01' }],
    tmdbStatus: 'In Production',
    lastEpisodeToAir: null,
    nextEpisodeToAir: { season_number: 1, episode_number: 1, air_date: '2027-06-01' },
    hasLastEpisodeField: true,
    todayYmd: '2026-12-15',
  });
  assert.equal(unairedDerived.airedTotal, 0);
  assert.equal(unairedDerived.seasons[0].aired_episode_count, 0);

  // 4) Ended show -> does not set aired cap (uses planned/final episode_count)
  const endedDerived = deriveAiredSeasonsFromTmdbDetail({
    seasons: [{ season_number: 1, episode_count: 24, air_date: '2024-01-01' }],
    tmdbStatus: 'Ended',
    lastEpisodeToAir: { season_number: 1, episode_number: 24, air_date: '2024-06-01' },
    nextEpisodeToAir: null,
    hasLastEpisodeField: true,
    todayYmd: '2026-12-15',
  });
  assert.equal(endedDerived.airedTotal, undefined);
  assert.deepEqual(endedDerived.verifySeasonNumbers, []);

  // 5) Continuous episode numbering across seasons (e.g. S01=100, S02=50, last=S02E120 -> inferred 20 + verify S02)
  const continuousDerived = deriveAiredSeasonsFromTmdbDetail({
    seasons: [
      { season_number: 1, episode_count: 100, air_date: '2020-01-01' },
      { season_number: 2, episode_count: 50, air_date: '2022-01-01' },
    ],
    tmdbStatus: 'Returning Series',
    lastEpisodeToAir: { season_number: 2, episode_number: 120, air_date: '2026-12-10' },
    nextEpisodeToAir: null,
    hasLastEpisodeField: true,
    todayYmd: '2026-12-15',
  });
  assert.equal(continuousDerived.airedTotal, 120);
  assert.equal(continuousDerived.seasons[1].aired_episode_count, 20);
  assert.deepEqual(continuousDerived.verifySeasonNumbers, [2]);

  // 6) Special S00 as last_episode_to_air -> schedules verification of latest regular past season, no false 0
  const specialLastDerived = deriveAiredSeasonsFromTmdbDetail({
    seasons: [
      { season_number: 1, episode_count: 12, air_date: '2024-01-01' },
      { season_number: 2, episode_count: 12, air_date: '2026-10-01' },
    ],
    tmdbStatus: 'Returning Series',
    lastEpisodeToAir: { season_number: 0, episode_number: 2, air_date: '2026-12-14' },
    nextEpisodeToAir: null,
    hasLastEpisodeField: true,
    todayYmd: '2026-12-15',
  });
  assert.equal(specialLastDerived.airedTotal, undefined);
  assert.equal(specialLastDerived.seasons[0].aired_episode_count, 12);
  assert.equal(specialLastDerived.seasons[1].aired_episode_count, undefined);
  assert.deepEqual(specialLastDerived.verifySeasonNumbers, [2]);

  // 7) Season episode payload air_date counting + all-missing-date safe fallback
  const counted = countAiredEpisodesFromTmdbSeasonPayload(
    [
      { episode_number: 1, air_date: '2026-10-01' },
      { episode_number: 2, air_date: '2026-12-15' },
      { episode_number: 3, air_date: '2026-12-22' },
      { episode_number: 4, air_date: null },
    ],
    '2026-12-15'
  );
  assert.deepEqual(counted, { ok: true, airedCount: 2, totalCount: 4 });

  const noDates = countAiredEpisodesFromTmdbSeasonPayload(
    [
      { episode_number: 1, air_date: null },
      { episode_number: 2, air_date: '' },
    ],
    '2026-12-15'
  );
  assert.equal(noDates.ok, false, 'Missing air_date on all episodes must return ok:false instead of false 0');
});

// ---------------------------------------------------------------------------
// 41. Four-way consistency (matcher / pre-ingest / rectifyCore / subscriptionAnomaly) & SQLite aired_eps persistence
// ---------------------------------------------------------------------------
test('four-way consistency on aired cap (JOJO 202/214, explicit airedEps distribution, In Production 0-aired, Episode Group) & SQLite aired_eps persistence', () => {
  const jojoSeasonsPlain: TmdbSeasonInfo[] = [
    { season_number: 1, episode_count: 26 },
    { season_number: 2, episode_count: 48 },
    { season_number: 3, episode_count: 39 },
    { season_number: 4, episode_count: 39 },
    { season_number: 5, episode_count: 38 },
    { season_number: 6, episode_count: 24 },
  ];

  // A) Explicit airedEps=202 WITHOUT per-season aired_episode_count must still distribute S06 cap = 12
  const boundsFromExplicit = resolveEffectiveSeriesBounds({
    seasonMap: jojoSeasonsPlain,
    totalEps: 214,
    airedEps: 202,
    tmdbStatus: 'Returning Series',
  });
  assert.equal(boundsFromExplicit.usedAiredCap, true);
  assert.equal(boundsFromExplicit.effectiveTotalEps, 202);
  assert.equal(boundsFromExplicit.seasonCaps.get(5), 38);
  assert.equal(boundsFromExplicit.seasonCaps.get(6), 12);

  // 1. Matcher screening (pack & single episode)
  const jojoScreen = (note: string, opts?: { airedEps?: number; hasEpisodeGroup?: boolean }) =>
    evaluateMatchAndNaming({
      subTitle: 'JOJO的奇妙冒险',
      subYear: '2012',
      tmdbId: 45790,
      mediaType: 'tv',
      genres: ['动画'],
      region: '日韩',
      note,
      seasonMap: jojoSeasonsPlain,
      totalEps: 214,
      airedEps: opts?.airedEps,
      tmdbStatus: 'Returning Series',
      hasEpisodeGroup: opts?.hasEpisodeGroup,
    });
  assert.equal(jojoScreen('JOJO的奇妙冒险 S06E01-E12 4K', { airedEps: 202 }).verdict, 'auto_transfer');
  assert.equal(jojoScreen('JOJO的奇妙冒险 S06E01-E13 4K', { airedEps: 202 }).verdict, 'rejected');
  assert.equal(jojoScreen('JOJO的奇妙冒险 全1-202集 4K', { airedEps: 202 }).verdict, 'auto_transfer');
  assert.equal(jojoScreen('JOJO的奇妙冒险 全1-214集 4K', { airedEps: 202 }).verdict, 'rejected');
  // Fallback when airedEps is unknown -> planned 214 (+0 grace)
  assert.equal(jojoScreen('JOJO的奇妙冒险 S06E01-E24 4K').verdict, 'auto_transfer');
  assert.equal(jojoScreen('JOJO的奇妙冒险 S06E01-E25 4K').verdict, 'rejected');
  // Bound Episode Group ignores airedEps cap and strictly follows episode-group total/seasons
  assert.equal(
    jojoScreen('JOJO的奇妙冒险 S06E01-E24 4K', { airedEps: 202, hasEpisodeGroup: true }).verdict,
    'auto_transfer'
  );

  // 2. Pre-ingest checkPerFileIngestSafety
  assert.equal(
    checkPerFileIngestSafety({
      fileName: 'JOJO的奇妙冒险 - S06E12.mkv',
      mediaType: 'tv',
      season: 6,
      episode: '12',
      isSpecial: false,
      seasonMap: jojoSeasonsPlain,
      totalEps: 214,
      airedEps: 202,
      tmdbStatus: 'Returning Series',
    }).ok,
    true
  );
  assert.equal(
    checkPerFileIngestSafety({
      fileName: 'JOJO的奇妙冒险 - S06E13.mkv',
      mediaType: 'tv',
      season: 6,
      episode: '13',
      isSpecial: false,
      seasonMap: jojoSeasonsPlain,
      totalEps: 214,
      airedEps: 202,
      tmdbStatus: 'Returning Series',
    }).ok,
    false
  );

  // 3. rectifyCore evaluateTvFileEpisodeBounds
  const jojoRectifyMeta = {
    title: 'JOJO的奇妙冒险',
    alias: '',
    year: '2012',
    tmdbId: 45790,
    mediaType: 'tv' as const,
    genres: ['动画'],
    region: '日韩' as const,
    overview: '',
    seasonMap: jojoSeasonsPlain,
    totalEps: 214,
    airedEps: 202,
    tmdbStatus: 'Returning Series',
    source: '订阅 #115',
  };
  assert.equal(
    evaluateTvFileEpisodeBounds({
      meta: jojoRectifyMeta,
      fileName: 'JOJO的奇妙冒险 - S06E12.strm',
      isSeasonSubdir: true,
      currentSeasonNum: 6,
    }),
    null
  );
  const s6e13Rectify = evaluateTvFileEpisodeBounds({
    meta: jojoRectifyMeta,
    fileName: 'JOJO的奇妙冒险 - S06E13.strm',
    isSeasonSubdir: true,
    currentSeasonNum: 6,
  });
  assert.ok(s6e13Rectify && s6e13Rectify.anomaly === 'episode_overflow' && s6e13Rectify.maxSeasonEp === 12);

  // 4. Unaired In Production / Planned (airedEps=0, have_eps=0): NOT overflow anomaly, yet blocks fake S01E01 pre-ingest & rectify
  const unairedSub = {
    id: 999,
    media_type: 'tv' as const,
    have_eps: 0,
    total_eps: 16,
    aired_eps: 0,
    season_map: [{ season_number: 1, episode_count: 16, aired_episode_count: 0 }],
    tmdb_status: 'In Production',
    state_detail: '追更中 · 缺 16 集',
  };
  assert.equal(evaluateSubscriptionOverflow(unairedSub).isOverflow, false);
  assert.equal(isSubscriptionAnomaly(unairedSub), false);
  assert.equal(evaluateSubscriptionOverflow({ ...unairedSub, have_eps: 1 }).isOverflow, true);
  assert.equal(
    checkPerFileIngestSafety({
      fileName: '未开播剧 - S01E01.mkv',
      mediaType: 'tv',
      season: 1,
      episode: '1',
      isSpecial: false,
      seasonMap: unairedSub.season_map,
      totalEps: 16,
      airedEps: 0,
      tmdbStatus: 'In Production',
    }).ok,
    false
  );
  assert.equal(
    evaluateTvFileEpisodeBounds({
      meta: {
        title: '未开播剧',
        alias: '',
        year: '2027',
        tmdbId: 888888,
        mediaType: 'tv',
        genres: ['剧情'],
        region: '华语',
        overview: '',
        seasonMap: [{ season_number: 1, episode_count: 16 }],
        totalEps: 16,
        airedEps: 0,
        tmdbStatus: 'In Production',
        source: '订阅 #999',
      },
      fileName: '未开播剧 - S01E01.strm',
      isSeasonSubdir: true,
      currentSeasonNum: 1,
    })?.anomaly,
    'episode_overflow'
  );

  // 5. SQLite persistence of Subscription.aired_eps & season_map[].aired_episode_count across restarts
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-aired-db-'));
  try {
    const dbPath = path.join(tmpDir, 'aired.db');
    const db1 = new CloudSubDatabase(dbPath);
    const persistedSub = makeOnePieceSub({
      id: 115,
      tmdb_id: 45790,
      title: 'JOJO的奇妙冒险',
      official: 'JOJO的奇妙冒险',
      year: '2012',
      total_eps: 214,
      aired_eps: 202,
      have_eps: 217,
      tmdb_status: 'Returning Series',
      season_map: jojoSeasonsPlain.map((s) => ({
        ...s,
        aired_episode_count: s.season_number === 6 ? 12 : s.episode_count,
      })),
    });
    const unknownAiredSub = makeOnePieceSub({
      id: 116,
      tmdb_id: 45791,
      title: '未知已播剧',
      official: '未知已播剧',
      total_eps: 24,
      aired_eps: undefined,
      tmdb_status: 'Returning Series',
    });
    const zeroAiredSub = makeOnePieceSub({
      id: 117,
      tmdb_id: 45792,
      title: '未开播剧',
      official: '未开播剧',
      total_eps: 12,
      aired_eps: 0,
      tmdb_status: 'In Production',
    });
    db1.saveAll({
      cfg: {},
      secrets: {},
      wordsReplaceText: '',
      subs: [persistedSub, unknownAiredSub, zeroAiredSub],
      found: [],
      pending: [],
      suspects: [],
      library: [],
      ingested: [],
      archiveLedger: [],
      instantTasks: [],
      logs: [],
      jobs: [],
    });
    db1.close();

    const db2 = new CloudSubDatabase(dbPath);
    const loaded = db2.loadSnapshot();
    db2.close();
    const loadedSubs = loaded.subs || [];
    const loadedJojo = loadedSubs.find((s) => s.id === 115);
    const loadedUnknown = loadedSubs.find((s) => s.id === 116);
    const loadedZero = loadedSubs.find((s) => s.id === 117);
    assert.equal(loadedJojo?.aired_eps, 202);
    assert.equal(loadedJojo?.season_map?.find((s) => s.season_number === 6)?.aired_episode_count, 12);
    assert.equal(loadedUnknown?.aired_eps, undefined, 'SQLite -1 sentinel must deserialize to undefined');
    assert.equal(loadedZero?.aired_eps, 0, 'SQLite 0 aired_eps must deserialize to 0 (not undefined)');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ===========================================================================
// 42. B1: T1-T5 tiered smart polling & air cadence inference
// ===========================================================================
test('B1 evaluateSubscriptionPollingTier classifies T1-T5, pauses PanSou in T3 until air_date-1d, and supports flat fallback', () => {
  const todayYmd = '2026-12-15';
  const nowSec = shanghaiMidnightUnixSec(todayYmd) + 12 * 3600; // 2026-12-15 12:00 UTC+8
  const stalePoll = nowSec - 3600;

  // T1: have_eps < aired_eps -> full speed PanSou
  const t1 = evaluateSubscriptionPollingTier({
    sub: {
      media_type: 'tv',
      status: 'active',
      total_eps: 24,
      aired_eps: 12,
      have_eps: 11,
      missing_eps: 13,
      tmdb_status: 'Returning Series',
      next_air_date: '2026-12-22',
      last_poll_at: stalePoll,
    },
    pollIntervalMin: 30,
    nowSec,
    todayYmd,
  });
  assert.equal(t1.tier, 'T1');
  assert.equal(t1.shouldPollPanSou, true);
  assert.equal(t1.panSouIntervalSec, 1800);

  // T2: caught up, next_air_date within [today-2d, today+1d] -> full speed PanSou
  const t2Tomorrow = evaluateSubscriptionPollingTier({
    sub: {
      media_type: 'tv',
      status: 'active',
      total_eps: 24,
      aired_eps: 12,
      have_eps: 12,
      missing_eps: 12,
      tmdb_status: 'Returning Series',
      next_air_date: '2026-12-16',
      next_air_ep: 'S01E13',
      last_poll_at: stalePoll,
    },
    pollIntervalMin: 30,
    nowSec,
    todayYmd,
  });
  assert.equal(t2Tomorrow.tier, 'T2');
  assert.equal(t2Tomorrow.shouldPollPanSou, true);
  assert.equal(t2Tomorrow.panSouIntervalSec, 1800);

  // T3: caught up, next_air_date in [today+2d, today+14d] -> STOP PanSou completely until air_date - 1d
  const t3 = evaluateSubscriptionPollingTier({
    sub: {
      media_type: 'tv',
      status: 'active',
      total_eps: 24,
      aired_eps: 12,
      have_eps: 12,
      missing_eps: 12,
      tmdb_status: 'Returning Series',
      next_air_date: '2026-12-20',
      next_air_ep: 'S01E13',
      last_poll_at: stalePoll,
    },
    pollIntervalMin: 30,
    nowSec,
    todayYmd,
  });
  assert.equal(t3.tier, 'T3');
  assert.equal(t3.shouldPollPanSou, false, 'T3 must completely stop PanSou');
  assert.equal(t3.panSouIntervalSec, null);
  assert.equal(t3.nextPollDueAt, shanghaiMidnightUnixSec('2026-12-19'), 'T3 wakes at air_date - 1d (UTC+8)');

  // T4a: In Production with aired_eps === 0 and > 1d away -> skip PanSou, daily TMDB
  const t4Unaired = evaluateSubscriptionPollingTier({
    sub: {
      media_type: 'tv',
      status: 'active',
      total_eps: 12,
      aired_eps: 0,
      have_eps: 0,
      missing_eps: 12,
      tmdb_status: 'In Production',
      next_air_date: '2027-04-01',
      last_poll_at: stalePoll,
    },
    pollIntervalMin: 30,
    nowSec,
    todayYmd,
  });
  assert.equal(t4Unaired.tier, 'T4');
  assert.equal(t4Unaired.shouldPollPanSou, false);
  assert.equal(t4Unaired.tmdbIntervalSec, 86400);

  // T4b: Hiatus > 14d away -> skip PanSou
  const t4Hiatus = evaluateSubscriptionPollingTier({
    sub: {
      media_type: 'tv',
      status: 'active',
      total_eps: 24,
      aired_eps: 12,
      have_eps: 12,
      missing_eps: 12,
      tmdb_status: 'Returning Series',
      next_air_date: '2027-01-10',
      last_poll_at: stalePoll,
    },
    pollIntervalMin: 30,
    nowSec,
    todayYmd,
  });
  assert.equal(t4Hiatus.tier, 'T4');
  assert.equal(t4Hiatus.shouldPollPanSou, false);

  // T5: Missing next_air_date -> last_air_date within 14d uses 2h/4h, else 24h
  const t5Recent = evaluateSubscriptionPollingTier({
    sub: {
      media_type: 'tv',
      status: 'active',
      total_eps: 24,
      aired_eps: 12,
      have_eps: 12,
      missing_eps: 12,
      tmdb_status: 'Returning Series',
      last_air_date: '2026-12-10',
      air_cadence_days: 7,
      last_poll_at: nowSec - 2 * 3600,
    },
    pollIntervalMin: 30,
    nowSec,
    todayYmd,
  });
  assert.equal(t5Recent.tier, 'T5');
  assert.equal(t5Recent.panSouIntervalSec, 4 * 3600);
  assert.equal(t5Recent.shouldPollPanSou, false);

  const t5Stale = evaluateSubscriptionPollingTier({
    sub: {
      media_type: 'tv',
      status: 'active',
      total_eps: 24,
      aired_eps: 12,
      have_eps: 12,
      missing_eps: 12,
      tmdb_status: 'Returning Series',
      last_air_date: '2026-11-01',
      last_poll_at: nowSec - 12 * 3600,
    },
    pollIntervalMin: 30,
    nowSec,
    todayYmd,
  });
  assert.equal(t5Stale.tier, 'T5');
  assert.equal(t5Stale.panSouIntervalSec, 24 * 3600);
  assert.equal(t5Stale.shouldPollPanSou, false);

  // Global disable switch falls back to flat polling even for T3
  const flatFallback = evaluateSubscriptionPollingTier({
    sub: {
      media_type: 'tv',
      status: 'active',
      total_eps: 24,
      aired_eps: 12,
      have_eps: 12,
      missing_eps: 12,
      tmdb_status: 'Returning Series',
      next_air_date: '2026-12-20',
      last_poll_at: stalePoll,
    },
    pollIntervalMin: 30,
    nowSec,
    todayYmd,
    smartPollingEnabled: false,
  });
  assert.equal(flatFallback.shouldPollPanSou, true);

  // Cadence inference
  assert.equal(inferAirCadenceDays(['2026-12-01', '2026-12-08', '2026-12-15', '2026-12-22']), 7);
  assert.equal(inferAirCadenceDays(['2026-12-01', '2026-12-02', '2026-12-03']), 1);
});

// ===========================================================================
// 43. B1: Calendar 4-state badges, same-day folding, .ics feed & SQLite cache
// ===========================================================================
test('B1 calendar builds 4-state badges, folds same-day drops, generates valid .ics, and persists SQLite schedule cache', () => {
  const todayYmd = '2026-12-15';
  const nowSec = shanghaiMidnightUnixSec(todayYmd) + 10 * 3600;
  const subAnime = makeOnePieceSub({
    id: 201,
    tmdb_id: 37854,
    title: '航海王',
    official: '航海王',
    genres: ['动画'],
    region: '日韩',
    status: 'active',
    have_eps: 1,
    total_eps: 20,
    aired_eps: 2,
    missing_eps: 19,
    tmdb_status: 'Returning Series',
  });
  const subNetflix = makeOnePieceSub({
    id: 202,
    tmdb_id: 99001,
    title: '怪奇物语',
    official: '怪奇物语',
    genres: ['剧情', '科幻'],
    region: '欧美',
    status: 'active',
    have_eps: 0,
    total_eps: 8,
    aired_eps: 0,
    missing_eps: 8,
    tmdb_status: 'Returning Series',
    next_air_date: '2026-12-18',
    next_air_ep: 'S02E01',
  });

  const rows = [
    { tmdb_id: 37854, media_type: 'tv' as const, season_number: 1, episode_number: 1, air_date: '2026-12-13', title: '第一话', still_path: '', updated_at: nowSec },
    { tmdb_id: 37854, media_type: 'tv' as const, season_number: 1, episode_number: 2, air_date: '2026-12-14', title: '第二话', still_path: '', updated_at: nowSec },
    { tmdb_id: 37854, media_type: 'tv' as const, season_number: 1, episode_number: 3, air_date: '2026-12-15', title: '今日更新集', still_path: '', updated_at: nowSec },
    // Same-day Netflix drop (3 episodes) -> should fold to S02E01–E03（共 3 集）
    { tmdb_id: 99001, media_type: 'tv' as const, season_number: 2, episode_number: 1, air_date: '2026-12-18', title: 'Chapter One', still_path: '', updated_at: nowSec },
    { tmdb_id: 99001, media_type: 'tv' as const, season_number: 2, episode_number: 2, air_date: '2026-12-18', title: 'Chapter Two', still_path: '', updated_at: nowSec },
    { tmdb_id: 99001, media_type: 'tv' as const, season_number: 2, episode_number: 3, air_date: '2026-12-18', title: 'Chapter Three', still_path: '', updated_at: nowSec },
  ];

  const cal = buildSubscriptionCalendar({
    subs: [subAnime, subNetflix],
    scheduleRows: rows,
    library: [],
    categoryDirs: DEFAULT_CATEGORY_DIRS,
    pollIntervalMin: 30,
    smartPollingEnabled: true,
    fromYmd: '2026-12-12',
    toYmd: '2026-12-25',
    todayYmd,
    nowSec,
    getLocalArchivedKeys: (sub) => (sub.id === 201 ? new Set(['S01E01']) : new Set()),
  });

  assert.equal(cal.items.length, 4, '3 single episodes + 1 folded Netflix drop');
  assert.equal(cal.items.find((i) => i.ep_label === 'S01E01')?.status, 'archived');
  assert.equal(cal.items.find((i) => i.ep_label === 'S01E02')?.status, 'aired_missing');
  assert.equal(cal.items.find((i) => i.ep_label === 'S01E03')?.status, 'today');
  const folded = cal.items.find((i) => i.sub_id === 202);
  assert.equal(folded?.status, 'upcoming');
  assert.equal(folded?.ep_label, 'S02E01–E03（共 3 集）');
  assert.equal(folded?.episode_count, 3);

  // RFC 5545 .ics export
  const ics = buildCalendarIcsFeed(cal.items, { nowMs: nowSec * 1000 });
  assert.ok(ics.startsWith('BEGIN:VCALENDAR\r\n'));
  assert.ok(ics.includes('DTSTART;VALUE=DATE:20261215\r\n'));
  assert.ok(ics.includes('SUMMARY:航海王 S01E03 · 今日更新集\r\n'));
  assert.ok(ics.includes('END:VCALENDAR\r\n'));

  // SQLite episode_schedule_cache + subs B1/B2 columns persistence
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-b1b2-db-'));
  try {
    const dbPath = path.join(tmpDir, 'b1b2.db');
    const db1 = new CloudSubDatabase(dbPath);
    db1.upsertEpisodeScheduleRows(37854, 'tv', 1, [
      { episode_number: 3, air_date: '2026-12-15', title: '今日更新集' },
    ], nowSec);
    const b1b2Sub = makeOnePieceSub({
      id: 210,
      tmdb_id: 37854,
      next_air_date: '2026-12-20',
      next_air_ep: 'S01E04',
      last_air_date: '2026-12-13',
      air_cadence_days: 7,
      next_poll_due_at: nowSec + 3600,
      quality_ceiling: '1080p_bluray',
      upgrade_graduated: true,
      upgrade_graduated_reason: '已达 1080P 蓝光 上限',
      completed_at: nowSec - 86400 * 30,
    });
    db1.saveAll({
      cfg: {},
      secrets: {},
      wordsReplaceText: '',
      subs: [b1b2Sub],
      found: [],
      pending: [],
      suspects: [],
      library: [],
      ingested: [],
      archiveLedger: [],
      instantTasks: [],
      logs: [],
      jobs: [],
    });
    db1.close();

    const db2 = new CloudSubDatabase(dbPath);
    const sched = db2.listEpisodeScheduleRows({ tmdbId: 37854, fromYmd: '2026-12-01', toYmd: '2026-12-31' });
    assert.equal(sched.length, 1);
    assert.equal(sched[0].air_date, '2026-12-15');
    const snap = db2.loadSnapshot();
    db2.close();
    const restored = (snap.subs || []).find((s) => s.id === 210);
    assert.equal(restored?.next_air_date, '2026-12-20');
    assert.equal(restored?.next_air_ep, 'S01E04');
    assert.equal(restored?.last_air_date, '2026-12-13');
    assert.equal(restored?.air_cadence_days, 7);
    assert.equal(restored?.next_poll_due_at, nowSec + 3600);
    assert.equal(restored?.quality_ceiling, '1080p_bluray');
    assert.equal(restored?.upgrade_graduated, true);
    assert.equal(restored?.upgrade_graduated_reason, '已达 1080P 蓝光 上限');
    assert.equal(restored?.completed_at, nowSec - 86400 * 30);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ===========================================================================
// 44. B2: qualityProfile parsing, structured comparison, ceilings & REMUX guard
// ===========================================================================
test('B2 qualityProfile parses tags, ranks 4K WEB-DL above 1080P REMUX+DV+Atmos, and enforces ceilings + REMUX guard', () => {
  const p4kWeb = parseQualityProfile('三体 S01E01 2160p 4K WEB-DL HEVC.mkv');
  const p1080RemuxAll = parseQualityProfile('三体 S01E01 1080p BluRay REMUX DoVi HDR10+ TrueHD Atmos 60fps.mkv');
  const p4kHdrDv = parseQualityProfile('三体 S01E01 2160p WEB-DL DoVi HDR10+.mkv');
  const p4kBluray = parseQualityProfile('沙丘 2160p UHD BluRay x265.mkv');
  const p4kRemux = parseQualityProfile('沙丘 2160p UHD BluRay REMUX TrueHD Atmos.mkv');
  const p1080Bluray = parseQualityProfile('葬送的芙莉莲 S01E01 1080p BDRip HEVC.mkv');
  const p1080Web = parseQualityProfile('葬送的芙莉莲 S01E01 1080p WEB-DL.mkv');

  // Structured comparison: 4K WEB-DL strictly beats 1080P REMUX+DV+HDR+Atmos+60FPS
  assert.ok(compareQualityProfiles(p4kWeb, p1080RemuxAll) > 0, '4K WEB-DL must outrank 1080P REMUX+DV+Atmos+60fps');
  assert.ok(compareQualityProfiles(p4kRemux, p4kBluray) > 0);
  assert.ok(compareQualityProfiles(p4kBluray, p4kHdrDv) > 0);
  assert.ok(compareQualityProfiles(p4kHdrDv, p4kWeb) > 0);

  // Ceiling checks
  assert.equal(meetsQualityCeiling(p1080Web, 'none'), true);
  assert.equal(meetsQualityCeiling(p4kRemux, 'unlimited'), false);
  assert.equal(meetsQualityCeiling(p1080Web, '1080p_web'), true);
  assert.equal(meetsQualityCeiling(p1080Web, '1080p_bluray'), false);
  assert.equal(meetsQualityCeiling(p1080Bluray, '1080p_bluray'), true);
  assert.equal(meetsQualityCeiling(p4kWeb, '1080p_bluray'), true, '4K exceeds 1080P BluRay ceiling');
  assert.equal(meetsQualityCeiling(p4kWeb, '4k_web'), true);
  assert.equal(meetsQualityCeiling(p4kWeb, '4k_hdr_dv'), false);
  assert.equal(meetsQualityCeiling(p4kHdrDv, '4k_hdr_dv'), true);
  assert.equal(meetsQualityCeiling(p4kHdrDv, '4k_bluray'), false);
  assert.equal(meetsQualityCeiling(p4kBluray, '4k_bluray'), true);
  assert.equal(meetsQualityCeiling(p4kBluray, '4k_remux'), false);
  assert.equal(meetsQualityCeiling(p4kRemux, '4k_remux'), true);

  // Confirmed default ceilings
  assert.equal(resolveEffectiveQualityCeiling({ category: '电影' }), '4k_remux');
  assert.equal(resolveEffectiveQualityCeiling({ category: '剧集' }), '4k_web');
  assert.equal(resolveEffectiveQualityCeiling({ category: '动漫' }), '1080p_bluray');
  assert.equal(resolveEffectiveQualityCeiling({ category: '纪录片' }), '4k_web');
  assert.equal(resolveEffectiveQualityCeiling({ subCeiling: '4k_hdr_dv', category: '剧集' }), '4k_hdr_dv');
  assert.deepEqual(DEFAULT_QUALITY_CEILING_DEFAULTS, {
    movie: '4k_remux',
    tv: '4k_web',
    anime: '1080p_bluray',
    documentary: '4k_web',
  });

  // Hard REMUX/BDMV protection switch for TV/Anime only
  assert.equal(
    shouldRejectRemuxAboveCeiling({ profile: p4kRemux, ceiling: '4k_web', category: '剧集', rejectAboveCeilingRemux: true }),
    true
  );
  assert.equal(
    shouldRejectRemuxAboveCeiling({ profile: p4kRemux, ceiling: '1080p_bluray', category: '动漫', rejectAboveCeilingRemux: true }),
    true
  );
  assert.equal(
    shouldRejectRemuxAboveCeiling({ profile: p4kRemux, ceiling: '4k_web', category: '电影', rejectAboveCeilingRemux: true }),
    false,
    'Hard REMUX switch applies to TV/Anime, not Movies'
  );
  assert.equal(
    shouldRejectRemuxAboveCeiling({ profile: p4kRemux, ceiling: '4k_remux', category: '剧集', rejectAboveCeilingRemux: true }),
    false,
    'Allowed when TV ceiling is explicitly 4k_remux'
  );
  assert.equal(
    shouldRejectRemuxAboveCeiling({ profile: p4kWeb, ceiling: '4k_web', category: '剧集', rejectAboveCeilingRemux: true }),
    false
  );
});

// ===========================================================================
// 45. B2: Graduation (movie/TV 100%/half-graduated protection), TTL & done_action isolation
// ===========================================================================
test('B2 graduation requires 100% TV reach, protects graduated episodes during half-upgrade, enforces TTL & isolates stop/remove', () => {
  const nowSec = 1_800_000_000;

  // 1. Movie graduates once reaching 4k_remux
  const movieGrad = evaluateSubscriptionGraduation({
    mediaType: 'movie',
    status: 'done',
    isOngoing: false,
    haveEps: 1,
    totalEps: 1,
    missingEps: 0,
    effectiveCeiling: '4k_remux',
    doneAction: 'keep',
    doneUpgradeMaxDays: 180,
    completedAt: nowSec - 86400 * 5,
    nowSec,
    localEpisodeProfiles: new Map([['__MOVIE__', parseQualityProfile('沙丘 2160p UHD REMUX.mkv')]]),
  });
  assert.equal(movieGrad.graduated, true);
  assert.equal(movieGrad.timedOut, false);

  // 2. TV half-graduated (3/4 at 4K, 1 at 1080P) does NOT graduate
  const tvHalf = evaluateSubscriptionGraduation({
    mediaType: 'tv',
    status: 'done',
    isOngoing: false,
    haveEps: 4,
    totalEps: 4,
    missingEps: 0,
    effectiveCeiling: '4k_web',
    doneAction: 'keep',
    doneUpgradeMaxDays: 180,
    completedAt: nowSec - 86400 * 10,
    nowSec,
    localEpisodeProfiles: new Map([
      ['S01E01', parseQualityProfile('剧 S01E01 2160p WEB-DL.mkv')],
      ['S01E02', parseQualityProfile('剧 S01E02 2160p WEB-DL.mkv')],
      ['S01E03', parseQualityProfile('剧 S01E03 2160p WEB-DL.mkv')],
      ['S01E04', parseQualityProfile('剧 S01E04 1080p WEB-DL.mkv')],
    ]),
  });
  assert.equal(tvHalf.graduated, false);
  assert.equal(tvHalf.reachedCount, 3);
  assert.equal(tvHalf.totalCount, 4);
  assert.deepEqual(tvHalf.missingCeilingKeys, ['S01E04']);

  // 3. Per-episode protection in classifyIncomingAgainstExisting115Folder:
  //    Already-graduated S01E01 (4K WEB-DL) MUST NOT be overwritten by 4K BluRay when ceiling is 4k_web,
  //    while ungraduated S01E04 (1080P) MUST be kept for upgrade!
  const existing115 = [
    { fid: 'e1', cid: 'c1', pickCode: 'p1', name: '三体 - S01E01 - 2160P WEB-DL.mkv', isDir: false, size: 3_000_000_000 },
    { fid: 'e4', cid: 'c1', pickCode: 'p4', name: '三体 - S01E04 - 1080P WEB-DL.mkv', isDir: false, size: 1_200_000_000 },
  ];
  const incoming115 = [
    {
      file: { fid: 'in1', cid: 's1', pickCode: 'pi1', name: 'ThreeBody.S01E01.2160p.BluRay.mkv', isDir: false, size: 8_000_000_000 },
      finalName: '三体 - S01E01 - 2160P BLURAY.mkv',
      isVideo: true,
    },
    {
      file: { fid: 'in4', cid: 's1', pickCode: 'pi4', name: 'ThreeBody.S01E04.2160p.WEB-DL.mkv', isDir: false, size: 3_200_000_000 },
      finalName: '三体 - S01E04 - 2160P WEB-DL.mkv',
      isVideo: true,
    },
    {
      file: { fid: 'in4r', cid: 's1', pickCode: 'pi4r', name: 'ThreeBody.S01E04.2160p.REMUX.mkv', isDir: false, size: 15_000_000_000 },
      finalName: '三体 - S01E04 - 2160P REMUX.mkv',
      isVideo: true,
    },
  ];
  const dedup = classifyIncomingAgainstExisting115Folder(incoming115, existing115, 'tv', {
    qualityCeiling: '4k_web',
    rejectAboveCeilingRemux: true,
    category: '剧集',
  });
  assert.deepEqual(
    dedup.keepItems.map((x) => x.file.fid),
    ['in4'],
    'Must skip already-graduated S01E01 and REMUX S01E04, keeping only 4K WEB-DL upgrade for S01E04'
  );

  // 4. TTL expiration after 180 days marks timedOut & graduated
  const tvExpired = evaluateSubscriptionGraduation({
    mediaType: 'tv',
    status: 'done',
    isOngoing: false,
    haveEps: 4,
    totalEps: 4,
    missingEps: 0,
    effectiveCeiling: '4k_web',
    doneAction: 'keep',
    doneUpgradeMaxDays: 180,
    completedAt: nowSec - 86400 * 181,
    nowSec,
    localEpisodeProfiles: new Map([
      ['S01E01', parseQualityProfile('剧 S01E01 1080p WEB-DL.mkv')],
      ['S01E02', parseQualityProfile('剧 S01E02 1080p WEB-DL.mkv')],
      ['S01E03', parseQualityProfile('剧 S01E03 1080p WEB-DL.mkv')],
      ['S01E04', parseQualityProfile('剧 S01E04 1080p WEB-DL.mkv')],
    ]),
  });
  assert.equal(tvExpired.graduated, true);
  assert.equal(tvExpired.timedOut, true);
  assert.ok(tvExpired.graduatedReason.includes('180 天'));

  // 5. done_action !== 'keep' -> unaffected (eligible === false)
  const stopMode = evaluateSubscriptionGraduation({
    mediaType: 'movie',
    status: 'done',
    isOngoing: false,
    haveEps: 1,
    totalEps: 1,
    missingEps: 0,
    effectiveCeiling: '1080p_web',
    doneAction: 'stop',
    doneUpgradeMaxDays: 180,
    completedAt: nowSec - 86400 * 300,
    nowSec,
    libraryQualityText: '4K REMUX',
  });
  assert.equal(stopMode.eligible, false);
  assert.equal(stopMode.graduated, false);
});

// ===========================================================================
// 46. B1 + B2 Scheduler watchdog integration (skips T3 & graduated done subs)
// ===========================================================================
test('scheduler watchdog skips T3 waiting subs & graduated done subs, and wakes sub when ceiling is raised', async () => {
  const origSubs = store.subs;
  const origLib = store.library;
  const origCfg = { ...store.cfg, quality_ceiling_defaults: { ...store.cfg.quality_ceiling_defaults } };
  const origPoll = store.pollSubscriptionReal;
  const origEnrich = store.enrichSubscriptionMetadata;
  const origPersist = store.persist;

  try {
    resetSchedulerStateForTest();
    const todayYmd = '2026-12-15';
    const fixedNow = shanghaiMidnightUnixSec(todayYmd) + 12 * 3600;
    const polledIds: number[] = [];

    store.cfg.jobs_enable = true;
    store.cfg.pansou_url = 'http://127.0.0.1:9999';
    store.cfg.poll_interval_min = 30;
    store.cfg.smart_polling_enable = true;
    store.cfg.done_action = 'keep';
    store.cfg.done_poll_hours = 24;
    store.cfg.done_upgrade_max_days = 180;
    store.cfg.strm_enable = false;
    store.cfg.quality_ceiling_defaults = { ...DEFAULT_QUALITY_CEILING_DEFAULTS };

    // Set other jobs' last_run_at so only watchdog runs during this tick
    for (const j of store.jobs) {
      j.last_run_at = j.key === 'watchdog' ? 0 : fixedNow;
    }

    const subT1 = makeOnePieceSub({
      id: 901,
      tmdb_id: 90101,
      title: '缺集热更剧',
      official: '缺集热更剧',
      status: 'active',
      total_eps: 20,
      aired_eps: 10,
      have_eps: 9,
      missing_eps: 11,
      tmdb_status: 'Returning Series',
      last_poll_at: fixedNow - 3600,
    });
    const subT3 = makeOnePieceSub({
      id: 902,
      tmdb_id: 90102,
      title: '常规等更剧',
      official: '常规等更剧',
      status: 'active',
      total_eps: 20,
      aired_eps: 10,
      have_eps: 10,
      missing_eps: 10,
      tmdb_status: 'Returning Series',
      next_air_date: '2026-12-20',
      next_air_ep: 'S01E11',
      last_poll_at: fixedNow - 3600,
    });
    const subDoneGraduated = makeOnePieceSub({
      id: 903,
      tmdb_id: 90103,
      title: '已毕业完结剧',
      official: '已毕业完结剧',
      genres: ['剧情'],
      region: '华语',
      status: 'done',
      total_eps: 12,
      have_eps: 12,
      missing_eps: 0,
      tmdb_status: 'Ended',
      completed_at: fixedNow - 86400 * 5,
      last_poll_at: fixedNow - 86400 * 10,
    });
    const subDoneNotGrad = makeOnePieceSub({
      id: 904,
      tmdb_id: 90104,
      title: '待洗版完结剧',
      official: '待洗版完结剧',
      genres: ['剧情'],
      region: '华语',
      status: 'done',
      total_eps: 12,
      have_eps: 12,
      missing_eps: 0,
      tmdb_status: 'Ended',
      completed_at: fixedNow - 86400 * 5,
      last_poll_at: fixedNow - 86400 * 10,
    });

    store.subs = [subT1, subT3, subDoneGraduated, subDoneNotGrad];
    store.library = [
      {
        id: 'lib_90103',
        tmdb_id: 90103,
        title: '已毕业完结剧',
        year: '2024',
        media_type: 'tv',
        category: '剧集',
        sub_category: '国产剧',
        poster: '',
        library_path: '',
        quality: '2160p WEB-DL',
        have_eps: 12,
        total_eps: 12,
        special_eps: 0,
        file_count: 12,
        size_gb: 30,
        emby_item_id: 'e903',
        updated_at: fixedNow,
      },
      {
        id: 'lib_90104',
        tmdb_id: 90104,
        title: '待洗版完结剧',
        year: '2024',
        media_type: 'tv',
        category: '剧集',
        sub_category: '国产剧',
        poster: '',
        library_path: '',
        quality: '1080p WEB-DL',
        have_eps: 12,
        total_eps: 12,
        special_eps: 0,
        file_count: 12,
        size_gb: 15,
        emby_item_id: 'e904',
        updated_at: fixedNow,
      },
    ];

    store.persist = () => {};
    store.enrichSubscriptionMetadata = async () => {};
    store.pollSubscriptionReal = async (id: number) => {
      polledIds.push(id);
      return { ok: true, msg: 'mocked' };
    };

    const launched = await runScheduledTick({ awaitAll: true, nowSecOverride: fixedNow });
    assert.ok(launched.includes('watchdog'));
    assert.deepEqual(
      polledIds.sort((a, b) => a - b),
      [901, 904],
      'Watchdog must poll T1 (#901) & ungraduated done (#904), skipping T3 (#902) & graduated done (#903)'
    );
    assert.equal(subDoneGraduated.upgrade_graduated, true);
    assert.equal(subDoneNotGrad.upgrade_graduated, false);

    // Raising TV default ceiling from 4k_web -> 4k_hdr_dv must un-graduate #903
    store.cfg.quality_ceiling_defaults.tv = '4k_hdr_dv';
    const recomp = store.recomputeAllDoneGraduations({ silent: true, nowSec: fixedNow });
    assert.equal(recomp.reopened, 1);
    assert.equal(subDoneGraduated.upgrade_graduated, false);
  } finally {
    store.subs = origSubs;
    store.library = origLib;
    store.cfg = origCfg;
    store.pollSubscriptionReal = origPoll;
    store.enrichSubscriptionMetadata = origEnrich;
    store.persist = origPersist;
    resetSchedulerStateForTest();
  }
});

test('GET /api/calendar reads local cache non-blocking (<200ms), deduplicates in-flight refresh, and queues refresh=1 asynchronously', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-cal-nonblock-'));
  const prevDb = process.env.CLOUDSUB_DB;
  const prevClean = process.env.CLOUDSUB_CLEAN_START;
  let st: CloudSubStore | null = null;
  try {
    process.env.CLOUDSUB_DB = path.join(tmpDir, 'cal.db');
    process.env.CLOUDSUB_CLEAN_START = 'true';
    const calStore = new CloudSubStore();
    st = calStore;
    calStore.persist = () => {};
    calStore.flushPersist = () => {};
    calStore.cfg.strm_enable = false;
    calStore.secrets.tmdb_api_key = 'test-tmdb-key';
    calStore.resetScheduleRefreshStateForTest();

    const todayYmd = '2026-12-15';
    const fixedNow = shanghaiMidnightUnixSec(todayYmd) + 12 * 3600;
    const subs: Subscription[] = [];
    for (let i = 1; i <= 12; i++) {
      subs.push(
        makeOnePieceSub({
          id: 500 + i,
          tmdb_id: 70000 + i,
          title: `追更测试剧 ${i}`,
          official: `追更测试剧 ${i}`,
          status: 'active',
          have_eps: 0,
          total_eps: 12,
          aired_eps: 2,
          missing_eps: 12,
          season_map: [{ season_number: 1, episode_count: 12, air_date: '2026-11-01' }],
          tmdb_status: 'Returning Series',
          last_poll_at: fixedNow - (20 - i) * 60,
        })
      );
    }
    calStore.subs = subs;
    // Seed local cache for 1 show so calendar has immediate cached content
    calStore.db.upsertEpisodeScheduleRows(
      70001,
      'tv',
      1,
      [{ episode_number: 1, air_date: todayYmd, title: '第一集缓存命中' }],
      Math.floor(Date.now() / 1000)
    );

    let batchGateResolve!: () => void;
    let batchGate = new Promise<void>((resolve) => {
      batchGateResolve = resolve;
    });
    const refreshedIds: number[] = [];

    calStore.refreshSubscriptionScheduleCacheReal = async (sub) => {
      await batchGate;
      refreshedIds.push(sub.id);
      calStore.db.upsertEpisodeScheduleRows(
        sub.tmdb_id,
        sub.media_type,
        1,
        [{ episode_number: 1, air_date: todayYmd, title: `刷新 ${sub.id}` }],
        Math.floor(Date.now() / 1000)
      );
      return { ok: true, updated: true, cachedCount: 1, attempted: true };
    };

    type RouteHandler = (req: any, res: any) => any;
    const getHandlers = new Map<string, RouteHandler>();
    const fakeApp: any = {
      get: (route: string, handler: RouteHandler) => {
        getHandlers.set(route, handler);
      },
      post: () => {},
    };
    registerSubscriptionRoutes(fakeApp, { store: calStore } as any);

    const invokeGet = (route: string, query: Record<string, string>) => {
      const h = getHandlers.get(route);
      assert.ok(h, `Expected GET route ${route}`);
      let statusCode = 200;
      let jsonBody: any = null;
      const res = {
        status(code: number) {
          statusCode = code;
          return this;
        },
        json(payload: any) {
          jsonBody = payload;
          return this;
        },
      };
      const t0 = performance.now();
      const maybePromise = h({ query, headers: {} }, res);
      assert.equal(maybePromise, undefined, 'GET /api/calendar handler must be synchronous (non-blocking)');
      const elapsedMs = performance.now() - t0;
      return { statusCode, body: jsonBody, elapsedMs };
    };

    // 1st GET /api/calendar: returns cached item immediately (<200ms) while TMDB is blocked, queues async batch
    const r1 = invokeGet('/api/calendar', { from: '2026-12-12', to: '2026-12-25' });
    assert.equal(r1.statusCode, 200);
    assert.ok(r1.elapsedMs < 200, `1st GET /api/calendar took ${r1.elapsedMs.toFixed(1)}ms, expected <200ms`);
    assert.equal(r1.body.ok, true);
    assert.equal(r1.body.items.length, 1, 'Must immediately serve cached episode row');
    assert.equal(r1.body.items[0].ep_title, '第一集缓存命中');
    assert.equal(typeof r1.body.refreshed_shows, 'number', 'refreshed_shows must remain compatible number');
    assert.equal(r1.body.refresh_queued, true, '1st call with missing cache should queue background refresh');
    assert.equal(r1.body.refresh_running, true);
    assert.equal(r1.body.refresh_reason, 'queued');

    // 2nd GET /api/calendar while batch is in-flight: must return immediately and deduplicate
    const r2 = invokeGet('/api/calendar', { from: '2026-12-12', to: '2026-12-25' });
    assert.equal(r2.statusCode, 200);
    assert.ok(r2.elapsedMs < 200, `2nd GET /api/calendar took ${r2.elapsedMs.toFixed(1)}ms, expected <200ms`);
    assert.equal(r2.body.refresh_queued, false, 'Must not queue duplicate batch while in-flight');
    assert.equal(r2.body.refresh_running, true);
    assert.equal(r2.body.refresh_reason, 'already_running');

    // Release 1st batch and wait for it to finish
    batchGateResolve();
    for (let i = 0; i < 40 && calStore.isScheduleRefreshRunning(); i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.equal(calStore.isScheduleRefreshRunning(), false, '1st background batch should finish cleanly');
    assert.equal(refreshedIds.length, 6, 'Passive calendar background refresh must cap at 6 shows per batch');

    // Manual refresh=1 when idle: must NOT block waiting for TMDB, and must queue forced batch (up to 12 shows)
    refreshedIds.length = 0;
    batchGate = new Promise<void>((resolve) => {
      batchGateResolve = resolve;
    });
    const rForce = invokeGet('/api/calendar', { from: '2026-12-12', to: '2026-12-25', refresh: '1' });
    assert.equal(rForce.statusCode, 200);
    assert.ok(
      rForce.elapsedMs < 200,
      `GET /api/calendar?refresh=1 took ${rForce.elapsedMs.toFixed(1)}ms, expected <200ms`
    );
    assert.equal(rForce.body.refresh_queued, true, 'refresh=1 must queue async forced refresh');
    assert.equal(rForce.body.refresh_running, true);
    assert.equal(rForce.body.refreshed_shows, 6, 'refreshed_shows reports previous completed batch count');

    batchGateResolve();
    for (let i = 0; i < 40 && calStore.isScheduleRefreshRunning(); i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.equal(calStore.isScheduleRefreshRunning(), false);
    assert.equal(refreshedIds.length, 12, 'Manual force refresh batch should refresh up to 12 shows asynchronously');
    assert.equal(calStore.getScheduleRefreshState().lastRefreshedShows, 12);
  } finally {
    st?.db.close();
    if (prevDb === undefined) delete process.env.CLOUDSUB_DB;
    else process.env.CLOUDSUB_DB = prevDb;
    if (prevClean === undefined) delete process.env.CLOUDSUB_CLEAN_START;
    else process.env.CLOUDSUB_CLEAN_START = prevClean;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('scheduler schedule_warm rate-limits per tick, prioritizes T1/T2 without cold-start starvation, avoids watchdog collision, and logs coverage', async () => {
  const origSubs = store.subs;
  const origCfg = structuredClone(store.cfg);
  const origSecrets = structuredClone(store.secrets);
  const origJobs = structuredClone(store.jobs);
  const origPersist = store.persist;
  const origRefreshOne = store.refreshSubscriptionScheduleCacheReal;
  const createdTmdbIds: number[] = [];

  try {
    resetSchedulerStateForTest();
    // Anchor simulated clock ahead of wall clock so memLastAttempt (wall clock) never masks synthetic tick advances
    const fixedNow = Math.floor(Date.now() / 1000) + 86400;
    const todayYmd = getShanghaiYmd(fixedNow * 1000);
    const t3NextAirYmd = addYmdDays(todayYmd, 7);

    store.persist = () => {};
    store.cfg.jobs_enable = true;
    store.cfg.pansou_url = '';
    store.cfg.smart_polling_enable = true;
    store.cfg.poll_interval_min = 30;
    store.secrets.tmdb_api_key = 'test-tmdb-key';

    // Pause all other jobs so only schedule_warm is due
    for (const j of store.jobs) {
      j.last_run_at = j.key === 'schedule_warm' ? 0 : fixedNow + 86400 * 30;
    }

    // Build 15 active subs: 3 T1 (missing eps), 2 T2 (hot window), 10 T3 (waiting)
    const testSubs: Subscription[] = [];
    for (let i = 1; i <= 3; i++) {
      const tmdbId = 880000 + i;
      createdTmdbIds.push(tmdbId);
      testSubs.push(
        makeOnePieceSub({
          id: 800 + i,
          tmdb_id: tmdbId,
          title: `T1剧 ${i}`,
          official: `T1剧 ${i}`,
          status: 'active',
          total_eps: 20,
          aired_eps: 10,
          have_eps: 8,
          missing_eps: 12,
          season_map: [{ season_number: 1, episode_count: 20, air_date: '2026-10-01' }],
          tmdb_status: 'Returning Series',
          last_poll_at: fixedNow - 1000 + i * 10,
        })
      );
    }
    for (let i = 1; i <= 2; i++) {
      const tmdbId = 880010 + i;
      createdTmdbIds.push(tmdbId);
      testSubs.push(
        makeOnePieceSub({
          id: 810 + i,
          tmdb_id: tmdbId,
          title: `T2热窗剧 ${i}`,
          official: `T2热窗剧 ${i}`,
          status: 'active',
          total_eps: 20,
          aired_eps: 10,
          have_eps: 10,
          missing_eps: 10,
          season_map: [{ season_number: 1, episode_count: 20, air_date: '2026-10-01' }],
          tmdb_status: 'Returning Series',
          next_air_date: todayYmd,
          next_air_ep: 'S01E11',
          last_poll_at: fixedNow - 2000 + i * 10,
        })
      );
    }
    for (let i = 1; i <= 10; i++) {
      const tmdbId = 880020 + i;
      createdTmdbIds.push(tmdbId);
      testSubs.push(
        makeOnePieceSub({
          id: 820 + i,
          tmdb_id: tmdbId,
          title: `T3等更剧 ${i}`,
          official: `T3等更剧 ${i}`,
          status: 'active',
          total_eps: 20,
          aired_eps: 10,
          have_eps: 10,
          missing_eps: 10,
          season_map: [{ season_number: 1, episode_count: 20, air_date: '2026-10-01' }],
          tmdb_status: 'Returning Series',
          next_air_date: t3NextAirYmd,
          next_air_ep: 'S01E11',
          // Reverse order so higher id has older last_poll_at
          last_poll_at: fixedNow - i * 100,
        })
      );
    }
    store.subs = testSubs;

    const callOrder: number[] = [];
    store.refreshSubscriptionScheduleCacheReal = async (sub, opts) => {
      const ts = opts?.nowSecOverride ?? fixedNow;
      callOrder.push(sub.id);
      store.db.upsertEpisodeScheduleRows(
        sub.tmdb_id,
        sub.media_type,
        1,
        [{ episode_number: 1, air_date: todayYmd, title: `暖机 ${sub.id}` }],
        ts
      );
      return { ok: true, updated: true, cachedCount: 1, attempted: true };
    };

    // 1) While watchdog is running, schedule_warm must defer to avoid overlapping PanSou polling
    store.setJobRunning('watchdog', fixedNow);
    const blockedLaunch = await runScheduledTick({ awaitAll: true, nowSecOverride: fixedNow });
    assert.equal(
      blockedLaunch.includes('schedule_warm'),
      false,
      'schedule_warm must not collide with running watchdog job'
    );
    store.setJobRunning('watchdog', null);

    // 2) Tick 1: warms max 10 subs -> 3 T1 + 2 T2 first, then 5 oldest-polled T3 (#830..#826)
    const l1 = await runScheduledTick({ awaitAll: true, nowSecOverride: fixedNow });
    assert.ok(l1.includes('schedule_warm'), 'schedule_warm should launch when watchdog is idle');
    assert.equal(callOrder.length, 10, 'schedule_warm must rate-limit to 10 subs per tick');
    assert.deepEqual(
      callOrder.slice(0, 3),
      [801, 802, 803],
      'T1 subs must be warmed first'
    );
    assert.deepEqual(
      callOrder.slice(3, 5),
      [811, 812],
      'T2 hot-window subs must follow T1'
    );
    assert.deepEqual(
      callOrder.slice(5, 10),
      [830, 829, 828, 827, 826],
      'Remaining slots must pick T3 subs from oldest last_poll_at to newest'
    );
    const warmJob = store.jobs.find((j) => j.key === 'schedule_warm')!;
    assert.equal(warmJob.last_status, 'ok');
    assert.ok(
      warmJob.last_summary.includes('10/15'),
      `Expected coverage 10/15 in last_summary, got: ${warmJob.last_summary}`
    );

    // 3) Tick 2 (+45m): warms only the remaining 5 uncached T3 subs (#825..#821)
    callOrder.length = 0;
    const tick2Now = fixedNow + 46 * 60;
    warmJob.last_run_at = fixedNow;
    const l2 = await runScheduledTick({ awaitAll: true, nowSecOverride: tick2Now });
    assert.ok(l2.includes('schedule_warm'));
    assert.deepEqual(
      callOrder,
      [825, 824, 823, 822, 821],
      'Tick 2 must cover the remaining 5 uncached subs and skip fresh (<6h) ones'
    );
    assert.ok(
      warmJob.last_summary.includes('15/15'),
      `Expected full coverage 15/15 in last_summary, got: ${warmJob.last_summary}`
    );

    // 4) Tick 3 (+92m): all 15 within 6h TTL -> 0 TMDB requests
    callOrder.length = 0;
    const tick3Now = fixedNow + 92 * 60;
    warmJob.last_run_at = tick2Now;
    await runScheduledTick({ awaitAll: true, nowSecOverride: tick3Now });
    assert.equal(callOrder.length, 0, 'All 15 subs are fresh within 6h TTL; must issue 0 refreshes');

    // 5) Tick 4 (+7h, all expired): re-prioritizes T1/T2 first again (capped at 10)
    callOrder.length = 0;
    const tick4Now = fixedNow + 7 * 3600;
    warmJob.last_run_at = tick3Now;
    await runScheduledTick({ awaitAll: true, nowSecOverride: tick4Now });
    assert.equal(callOrder.length, 10, 'Expired batch must still respect 10-sub cap');
    assert.deepEqual(callOrder.slice(0, 5), [801, 802, 803, 811, 812], 'Stale T1/T2 must refresh first');
  } finally {
    for (const tid of createdTmdbIds) {
      store.db.replaceAllEpisodeScheduleForShow(tid, 'tv', []);
    }
    store.subs = origSubs;
    store.cfg = origCfg;
    store.secrets = origSecrets;
    store.jobs = origJobs;
    store.persist = origPersist;
    store.refreshSubscriptionScheduleCacheReal = origRefreshOne;
    resetSchedulerStateForTest();
  }
});

test('Mikan RSS & HTML parsers extract btih magnet, size_gb, quality tags, and deduplicate by info_hash', () => {
  const hash1 = '8e4e8471b226e311eb7b3b77476eec7834052dbd';
  const hash2 = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678';
  const sampleRss = `<?xml version="1.0" encoding="utf-8"?>
<rss version="2.0">
  <channel>
    <title>Mikan Project - 葬送的芙莉莲</title>
    <item>
      <guid isPermaLink="false">item-1</guid>
      <link>https://mikanani.me/Home/Episode/${hash1.toUpperCase()}</link>
      <title><![CDATA[【喵萌奶茶屋】★01月新番★[葬送的芙莉莲 / Sousou no Frieren][29-38][BDRip][1080p][繁日双语]]]></title>
      <description><![CDATA[【喵萌奶茶屋】★01月新番★[葬送的芙莉莲 / Sousou no Frieren][29-38][BDRip][1080p][繁日双语][7.6GB]]]></description>
      <torrent xmlns="https://mikanani.me/0.1/">
        <link>https://mikanani.me/Home/Episode/${hash1}</link>
        <contentLength>8160437862</contentLength>
        <pubDate>2026-03-15T12:30:00.000</pubDate>
      </torrent>
      <enclosure type="application/x-bittorrent" length="8160437862" url="https://mikanani.me/Download/20260315/${hash1}.torrent" />
    </item>
    <item>
      <guid isPermaLink="false">item-dup</guid>
      <link>https://mikanani.me/Home/Episode/${hash1}</link>
      <title>Duplicate hash item should be skipped</title>
    </item>
    <item>
      <link>https://mikanani.me/Home/Episode/invalid-not-40-hex</link>
      <title>Broken item without valid btih</title>
    </item>
    <item>
      <link>https://mikanani.me/Home/Episode/no-hash-here</link>
      <title>[ANi] 葬送的芙莉莲 &amp; 特别篇 - 28 [1080P][WEB-DL][HEVC 10bit][CHT]</title>
      <description>[ANi] 葬送的芙莉莲 - 28 [512.0MB]</description>
      <enclosure type="application/x-bittorrent" url="https://mikanani.me/Download/20260316/${hash2}.torrent" />
    </item>
  </channel>
</rss>`;

  const rssItems = parseMikanRssXml(sampleRss, '葬送的芙莉莲', 20);
  assert.equal(rssItems.length, 2, 'should parse 2 valid unique items and drop duplicate/broken items');

  assert.equal(rssItems[0].cloud, '115');
  assert.equal(rssItems[0].source, 'mikan');
  assert.equal(rssItems[0].valid, 'ok');
  assert.equal(extractMagnetInfoHash(rssItems[0].url), hash1);
  assert.ok(rssItems[0].url.includes('&tr='), 'RSS magnet should include anime trackers');
  assert.equal(rssItems[0].size_gb, 7.6);
  assert.ok(rssItems[0].tags.includes('Mikan'));
  assert.ok(rssItems[0].tags.includes('1080P'));
  assert.ok(rssItems[0].tags.includes('BDRip'));
  assert.match(rssItems[0].datetime, /^2026-03-15/);

  assert.equal(extractMagnetInfoHash(rssItems[1].url), hash2, 'should fall back to enclosure torrent hash');
  assert.ok(rssItems[1].note.includes('葬送的芙莉莲 & 特别篇'), 'should decode XML entities');
  assert.equal(rssItems[1].size_gb, 0.5, 'should parse 512.0MB from description');
  assert.ok(rssItems[1].tags.includes('WEB-DL'));
  assert.ok(rssItems[1].tags.includes('HEVC'));
  assert.ok(rssItems[1].tags.includes('10bit'));

  // HTML search fallback parser
  const sampleHtml = `<table><tbody>
    <tr>
      <td><a class="magnet-link-wrap" href="/Home/Episode/${hash1}">[LoliHouse] 葬送的芙莉莲 - 01 [WebRip 1080p HEVC-10bit]</a>
          <a data-clipboard-text="magnet:?xt=urn:btih:${hash1}&amp;tr=http%3A%2F%2Ft.nyaatracker.com%2Fannounce">复制</a></td>
      <td>640.5 MB</td>
      <td>2026/03/10 21:00</td>
    </tr>
    <tr>
      <td><a class="magnet-link-wrap" href="/Home/Episode/${hash1}">Dup Row</a>
          <a data-clipboard-text="magnet:?xt=urn:btih:${hash1.toUpperCase()}">复制</a></td>
      <td>640.5 MB</td>
      <td>2026/03/10 21:00</td>
    </tr>
  </tbody></table>`;
  const htmlItems = parseMikanHtmlSearch(sampleHtml, '葬送的芙莉莲', 10);
  assert.equal(htmlItems.length, 1, 'HTML parser should deduplicate case-insensitively by info_hash');
  assert.equal(extractMagnetInfoHash(htmlItems[0].url), hash1);
  assert.equal(htmlItems[0].size_gb, 0.63);
  assert.ok(htmlItems[0].tags.includes('WebRip'));
  assert.equal(decodeXmlEntities('<![CDATA[A &amp; B]]>'), 'A & B');
  assert.equal(extractMikanInfoHash(`/Home/Episode/${hash1}`), hash1);
  assert.equal(parseMikanSizeGb('[1.5TB]'), 1536);
  assert.ok(buildMikanMagnet(hash1, 'Test').startsWith(`magnet:?xt=urn:btih:${hash1}`));
  clearMikanSearchCache();
});

test('Magnet URL validator normalizes hex/Base32 btih while keeping isValidCloudShareUrl strict', () => {
  // Known 20-byte hash: 8e4e8471b226e311eb7b3b77476eec7834052dbd
  // Base32 encoding of 0x8e4e8471b226e311eb7b3b77476eec7834052dbd is RZHII4NSE3RRD233HN3UO3XMPA2AKLN5
  const hexHash = '8e4e8471b226e311eb7b3b77476eec7834052dbd';
  const base32Hash = 'RZHII4NSE3RRD233HN3UO3XMPA2AKLN5';

  const hexMag = `magnet:?xt=urn:btih:${hexHash.toUpperCase()}&dn=Frieren`;
  const b32Mag = `magnet:?xt=urn:btih:${base32Hash}&tr=udp://tracker.opentrackr.org:1337/announce`;

  assert.equal(isValidMagnetUrl(hexMag), true);
  assert.equal(isValidMagnetUrl(b32Mag), true);
  assert.equal(extractMagnetInfoHash(hexMag), hexHash);
  assert.equal(extractMagnetInfoHash(b32Mag), hexHash, 'Base32 btih must decode to identical lowercase hex');

  assert.equal(isValidMagnetUrl('magnet:?dn=missing_hash'), false);
  assert.equal(isValidMagnetUrl('magnet:?xt=urn:btih:12345'), false);
  assert.equal(isValidMagnetUrl('https://115cdn.com/s/sw123456'), false);

  // isValidCloudShareUrl must NOT accept magnets (keeps instant/share checks safe)
  assert.equal(isValidCloudShareUrl(hexMag), false);
  assert.equal(isValidCloudShareUrl('https://115cdn.com/s/sw123456'), true);
  // isValidTransferSourceUrl accepts BOTH cloud shares and valid magnets
  assert.equal(isValidTransferSourceUrl(hexMag), true);
  assert.equal(isValidTransferSourceUrl('https://115cdn.com/s/sw123456'), true);
  assert.equal(isValidTransferSourceUrl('https://mikanani.me/Home/Episode/' + hexHash), false);
});

test('Mikan anime candidates obey total-episode bounds, B2 REMUX ceiling guard, and priority ranking', () => {
  // 1) Season-1 28-ep show rejects out-of-bounds Mikan pack [29-38]
  const overflowEval = evaluateMatchAndNaming({
    subTitle: '葬送的芙莉莲',
    alias: 'Sousou no Frieren,芙莉莲',
    subYear: '2023',
    tmdbId: 209867,
    mediaType: 'tv',
    genres: ['动画', '奇幻'],
    region: '日韩',
    minScore: 0.72,
    note: '【喵萌奶茶屋】★01月新番★[葬送的芙莉莲 / Sousou no Frieren][29-38][BDRip][1080p][繁日双语]',
    totalEps: 28,
    seasonMap: [{ season_number: 1, episode_count: 28 }],
    tmdbStatus: 'Ended',
  });
  assert.equal(overflowEval.verdict, 'rejected', 'Mikan pack 29-38 must be rejected when total_eps=28 Ended');

  // 2) Valid Mikan episode 28 passes and parses episode number cleanly
  const validEval = evaluateMatchAndNaming({
    subTitle: '葬送的芙莉莲',
    alias: 'Sousou no Frieren,芙莉莲',
    subYear: '2023',
    tmdbId: 209867,
    mediaType: 'tv',
    genres: ['动画', '奇幻'],
    region: '日韩',
    minScore: 0.72,
    note: '[ANi] 葬送的芙莉莲 / Sousou no Frieren - 28 [1080P][Baha][WEB-DL][AAC AVC][CHT]',
    totalEps: 28,
    seasonMap: [{ season_number: 1, episode_count: 28 }],
    tmdbStatus: 'Ended',
  });
  assert.equal(validEval.verdict, 'auto_transfer', 'valid Mikan anime episode should pass matching');
  assert.equal(validEval.episode, '28');

  // 3) B2 REMUX ceiling protection applies to Mikan candidates
  const remuxRejected = shouldRejectRemuxAboveCeiling({
    profile: parseQualityProfile('[VCB-Studio] 葬送的芙莉莲 [2160p][UHD BluRay REMUX]'),
    ceiling: '1080p_bluray',
    category: '动漫',
    rejectAboveCeilingRemux: true,
  });
  assert.equal(remuxRejected, true, 'Mikan 4K REMUX above 1080p_bluray ceiling must be blocked');

  // 4) Priority ranking: 115 instant share > Mikan 115 offline > Aliyun rapid at identical quality
  const ps115 = evaluateCandidatePriorityAndDedup({
    cloud: '115',
    source: 'pansou',
    valid: 'ok',
    note: validEval.stripped_note,
    mediaType: 'tv',
    evalRes: validEval,
    libCheck: false,
    haveEps: 0,
    missingEps: 28,
  });
  const mk115 = evaluateCandidatePriorityAndDedup({
    cloud: '115',
    source: 'mikan',
    valid: 'ok',
    note: validEval.stripped_note,
    mediaType: 'tv',
    evalRes: validEval,
    libCheck: false,
    haveEps: 0,
    missingEps: 28,
  });
  const psAli = evaluateCandidatePriorityAndDedup({
    cloud: 'aliyun',
    source: 'pansou',
    valid: 'ok',
    note: validEval.stripped_note,
    mediaType: 'tv',
    evalRes: validEval,
    libCheck: false,
    haveEps: 0,
    missingEps: 28,
  });
  assert.ok(ps115.priorityScore > mk115.priorityScore, '115 instant share should outrank async Mikan at equal quality');
  assert.ok(mk115.priorityScore > psAli.priorityScore, 'Mikan 115 offline should outrank Aliyun rapid at equal quality');
});

test('115 offline parsers & state reconciliation handle add/alreadyExists/downloading/completed/failed cleanly', () => {
  const hash = '8e4e8471b226e311eb7b3b77476eec7834052dbd';
  const mag = `magnet:?xt=urn:btih:${hash}`;

  // 1) add_task_url responses
  const okAdd = parse115OfflineAddResponse({ state: true, info_hash: hash, name: 'Frieren.S01E28' }, mag);
  assert.equal(okAdd.ok, true);
  assert.equal(okAdd.infoHash, hash);

  const dupAdd = parse115OfflineAddResponse(
    { state: false, errcode: 10008, error_msg: '任务已存在，请勿输入重复的链接地址。' },
    mag
  );
  assert.equal(dupAdd.ok, true, 'errcode 10008 (任务已存在) must be treated gracefully as ok+alreadyExists');
  assert.equal(dupAdd.alreadyExists, true);
  assert.equal(dupAdd.infoHash, hash);

  const failAdd = parse115OfflineAddResponse({ state: false, errcode: 10004, error_msg: '配额不足' }, mag);
  assert.equal(failAdd.ok, false);

  // 2) task_lists parser
  const parsedList = parse115OfflineTaskListResponse({
    state: true,
    count: 3,
    page_count: 1,
    tasks: [
      { info_hash: hash.toUpperCase(), name: 'Frieren 28', size: 1024 * 1024 * 800, status: 1, percentDone: 63.4, file_id: '', wp_path_id: '2901847561928374002' },
      { info_hash: '1111111111111111111111111111111111111111', name: 'Done Show', size: 2048, status: 2, percentDone: 100, file_id: 'fid999', wp_path_id: '2901847561928374002' },
      { info_hash: '2222222222222222222222222222222222222222', name: 'Dead Show', size: 0, status: -1, percentDone: 0 },
    ],
  });
  assert.equal(parsedList.ok, true);
  assert.equal(parsedList.tasks.length, 3);
  assert.equal(parsedList.tasks[0].infoHash, hash);
  assert.equal(parsedList.tasks[0].percentDone, 63.4);

  // 3) State transitions
  const task: OfflineDownloadTask = {
    id: 1,
    sub_id: 4,
    sub_title: '葬送的芙莉莲',
    source: 'mikan',
    magnet: mag,
    info_hash: hash,
    note: 'Frieren 28',
    target_cid: '2901847561928374002',
    status: 'submitted',
    percent: 0,
    msg: 'submitted',
    created_at: 1_700_000_000,
    updated_at: 1_700_000_000,
    last_checked_at: 0,
  };

  const d1 = reconcileOfflineTaskWithRemote(task, parsedList.tasks[0], 1_700_000_060);
  assert.equal(d1.changed, true);
  assert.equal(task.status, 'downloading');
  assert.equal(task.percent, 63);

  const d2 = reconcileOfflineTaskWithRemote(
    task,
    { ...parsedList.tasks[0], status: 2, percentDone: 100, fileId: 'fid_done_1' },
    1_700_000_300
  );
  assert.equal(d2.newlyCompleted, true);
  assert.equal(task.status, 'completed');
  assert.equal(task.percent, 100);
  assert.equal(task.p115_file_id, 'fid_done_1');

  const failTask = { ...task, id: 2, status: 'submitted' as const, percent: 0 };
  const d3 = reconcileOfflineTaskWithRemote(failTask, parsedList.tasks[2], 1_700_000_400);
  assert.equal(d3.newlyFailed, true);
  assert.equal(failTask.status, 'failed');
});

test('Mocked Mikan magnet transfer protects duplicate btih, stays async (no premature archive), preserves pending magnet, and persists to SQLite', async () => {
  const origSubs = store.subs;
  const origFound = store.found;
  const origPending = store.pending;
  const origIngested = store.ingested;
  const origLedger = store.archiveLedger;
  const origOffline = store.offlineTasks;
  const origCfg = { ...store.cfg };
  const origSecrets = { ...store.secrets };
  const origPersist = store.persist.bind(store);
  const origFetch = globalThis.fetch;

  const hash = '9f8e7d6c5b4a39281706f5e4d3c2b1a098765432';
  const mag1 = `magnet:?xt=urn:btih:${hash}&tr=http%3A%2F%2Ft.nyaatracker.com%2Fannounce`;
  const mag2SameHash = `magnet:?xt=urn:btih:${hash.toUpperCase()}&dn=DifferentName&tr=udp%3A%2F%2Fopen.stealth.si%3A80%2Fannounce`;

  let addCalls = 0;
  let listCalls = 0;

  try {
    reset115RateLimitState();
    store.persist = () => {};
    store.cfg = {
      ...store.cfg,
      cdir_cid: '2901847561928374002',
      library_root_cid: '2901847561928374001',
      mikan_enable: true,
      mikan_base_url: 'https://mikanani.me',
    };
    store.secrets = { ...store.secrets, cookie115: 'UID=123456_A1_1; CID=abc; SEID=xyz' };
    store.subs = [
      makeOnePieceSub({
        id: 701,
        tmdb_id: 209867,
        title: '葬送的芙莉莲',
        official: '葬送的芙莉莲',
        year: '2023',
        genres: ['动画', '奇幻'],
        region: '日韩',
        total_eps: 28,
        have_eps: 10,
        missing_eps: 18,
      }),
    ];
    store.found = [];
    store.pending = [];
    store.ingested = [];
    store.archiveLedger = [];
    store.offlineTasks = [];

    globalThis.fetch = (async (input: string | URL | Request) => {
      const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (urlStr.includes('ct=offline&ac=space')) {
        return new Response(JSON.stringify({ state: true, sign: 'mock_sign', time: 1700000100, uid: '123456' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (urlStr.includes('ac=add_task_url')) {
        addCalls += 1;
        return new Response(
          JSON.stringify({ state: true, info_hash: hash, name: '[ANi] 葬送的芙莉莲 - 11 [1080P]' }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (urlStr.includes('ac=task_lists')) {
        listCalls += 1;
        return new Response(
          JSON.stringify({
            state: true,
            count: 1,
            page_count: 1,
            tasks: [
              {
                info_hash: hash,
                name: '[ANi] 葬送的芙莉莲 - 11 [1080P]',
                size: 520_000_000,
                status: 2,
                percentDone: 100,
                file_id: 'fid_offline_11',
                wp_path_id: '2901847561928374002',
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      throw new Error(`Unexpected network call in unit test: ${urlStr}`);
    }) as typeof fetch;

    // 1) First magnet submission queues 115 offline task asynchronously
    const r1 = await store.executeTransferReal({
      subId: 701,
      tmdbId: 209867,
      mediaType: 'tv',
      subTitle: '葬送的芙莉莲',
      year: '2023',
      genres: ['动画', '奇幻'],
      region: '日韩',
      cloud: '115',
      source: 'mikan',
      url: mag1,
      pw: '',
      note: '[ANi] 葬送的芙莉莲 - 11 [1080P][WEB-DL]',
      score: 0.94,
    });
    assert.equal(r1.ok, true);
    assert.equal(r1.offlineQueued, true);
    assert.equal(addCalls, 1, 'should call 115 add_task_url exactly once');
    assert.equal(store.offlineTasks.length, 1);
    assert.equal(store.offlineTasks[0].status, 'submitted');
    assert.equal(store.offlineTasks[0].info_hash, hash);
    // Must NOT prematurely count as archived
    assert.equal(store.subs[0].have_eps, 10, 'async offline submission must NOT prematurely inflate have_eps');
    assert.equal(store.ingested.length, 0, 'async offline submission must NOT write ingested yet');
    assert.equal(store.found[0]?.transferred, false, 'found record must stay transferred=false until archived');

    // 2) Duplicate submission with different trackers / uppercase hash is blocked with 0 extra 115 calls
    const rDup = await store.executeTransferReal({
      subId: 701,
      tmdbId: 209867,
      mediaType: 'tv',
      subTitle: '葬送的芙莉莲',
      cloud: '115',
      source: 'mikan',
      url: mag2SameHash,
      pw: '',
      note: '[ANi] 葬送的芙莉莲 - 11 [1080P][WEB-DL]',
      score: 0.94,
    });
    assert.equal(rDup.ok, true);
    assert.equal(rDup.skippedDuplicate, true);
    assert.equal(addCalls, 1, 'duplicate btih must NOT hit 115 API again');

    // 3) Polling 115 task_lists transitions task -> completed
    const pollRes = await store.pollOfflineTasksReal({ triggerArchive: false });
    assert.equal(pollRes.ok, true);
    assert.equal(listCalls, 1);
    assert.equal(store.offlineTasks[0].status, 'completed');
    assert.equal(store.offlineTasks[0].percent, 100);

    // 4) Pending queue keeps valid Mikan magnet items alive (never pruned as dead)
    store.pending = [
      {
        id: 999,
        sub_id: 701,
        tmdb_id: 209867,
        media_type: 'tv',
        title: '葬送的芙莉莲',
        year: '2023',
        poster: '',
        cloud: '115',
        source: 'mikan',
        url: mag1,
        pw: '',
        note: '[ANi] 葬送的芙莉莲 - 12 [1080P]',
        score: 0.7,
        reason: '分数擦边',
        ai_verdict: '待核验',
        state: 'wait',
        created_at: 1700000000,
      },
    ];
    const waitItems = store.getPendingWaitItems();
    assert.equal(waitItems[0].link_status, 'ok', 'pending Mikan magnet must be recognized as ok, not dead');
    const pruneRes = store.pruneDeadPendingReal();
    assert.equal(pruneRes.pruned, 0, 'pruneDeadPendingReal must NOT delete valid Mikan magnets');

    // 5) SQLite persistence across restarts
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cloudsub-offline-'));
    try {
      const dbPath = path.join(tmpDir, 'offline.db');
      const db1 = new CloudSubDatabase(dbPath);
      db1.saveAll({
        cfg: store.cfg as unknown as Record<string, unknown>,
        secrets: {},
        wordsReplaceText: '',
        subs: store.subs,
        found: store.found,
        pending: store.pending,
        suspects: [],
        library: [],
        ingested: [],
        archiveLedger: [],
        instantTasks: [],
        offlineTasks: store.offlineTasks,
        logs: [],
        jobs: [],
      });
      db1.close();

      const db2 = new CloudSubDatabase(dbPath);
      const snap = db2.loadSnapshot();
      assert.equal((snap.offlineTasks || []).length, 1);
      assert.equal(snap.offlineTasks![0].info_hash, hash);
      assert.equal(snap.offlineTasks![0].status, 'completed');
      db2.close();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  } finally {
    globalThis.fetch = origFetch;
    store.subs = origSubs;
    store.found = origFound;
    store.pending = origPending;
    store.ingested = origIngested;
    store.archiveLedger = origLedger;
    store.offlineTasks = origOffline;
    store.cfg = origCfg;
    store.secrets = origSecrets;
    store.persist = origPersist;
    reset115RateLimitState();
  }
});


// ---------------------------------------------------------------------------
// Review source filter
// ---------------------------------------------------------------------------
test('review source helper: infer, filter & count for PendingItem and legacy records', () => {
  assert.equal(parseReviewSourceFilter('pansou'), 'pansou');
  assert.equal(parseReviewSourceFilter('MIKAN'), 'mikan');
  assert.equal(parseReviewSourceFilter(' mikan '), 'mikan');
  assert.equal(parseReviewSourceFilter('all'), 'all');
  assert.equal(parseReviewSourceFilter(''), 'all');
  assert.equal(parseReviewSourceFilter('unknown'), 'all');
  assert.equal(parseReviewSourceFilter(undefined), 'all');
  assert.equal(parseReviewSourceFilter(null), 'all');
  assert.equal(parseReviewSourceFilter(Object.create(null)), 'all');

  const mk = (over: any) => ({ source: undefined, url: '', from_staging: false, ...over });
  assert.equal(resolvePendingItemSource(mk({ source: 'mikan' })), 'mikan');
  assert.equal(resolvePendingItemSource(mk({ source: 'pansou' })), 'pansou');
  assert.equal(resolvePendingItemSource(mk({ source: 'pansou', url: 'magnet:?xt=urn:btih:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' })), 'pansou');
  assert.equal(resolvePendingItemSource(mk({ url: 'https://115.com/s/abc' })), 'pansou');
  assert.equal(resolvePendingItemSource(mk({ url: 'MAGNET:?xt=urn:btih:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' })), 'mikan');
  assert.equal(resolvePendingItemSource(mk({ url: '  MAGNET:?xt=urn:btih:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb  ' })), 'mikan');
  assert.equal(resolvePendingItemSource(mk({ from_staging: true, url: 'magnet:?x=1' })), 'pansou');

  const items: any[] = [
    { source: 'mikan', url: 'magnet:?xt=urn:btih:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', from_staging: false },
    { url: 'magnet:?xt=urn:btih:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb' },
    { source: 'pansou', url: 'https://115.com/s/x' },
    { url: 'https://alipan.com/s/y' },
  ];
  assert.equal(filterPendingItemsBySource(items, 'all').length, 4);
  assert.equal(filterPendingItemsBySource(items, 'mikan').length, 2);
  assert.equal(filterPendingItemsBySource(items, 'pansou').length, 2);
  assert.deepEqual(countPendingItemsBySource(items), { all: 4, pansou: 2, mikan: 2 });
});

test('review source helper: SuspectItem single-source, mixed-source & legacy fallback', () => {
  assert.equal(resolveSuspectSampleSource({ source: 'mikan', url: '' }), 'mikan');
  assert.equal(resolveSuspectSampleSource({ source: 'pansou', url: 'magnet:?x' }), 'pansou');
  assert.equal(resolveSuspectSampleSource({ url: 'magnet:?xt=urn:btih:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' }), 'mikan');
  assert.equal(resolveSuspectSampleSource({ url: 'https://115.com/s/a' }), 'pansou');

  const purePansou: any = { samples: [{ url: 'https://115.com/s/a' }] };
  const pureMikan: any = { samples: [{ url: 'magnet:?xt=urn:btih:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' }] };
  const mixed: any = { samples: [{ url: 'https://115.com/s/a' }, { url: 'magnet:?xt=urn:btih:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb' }] };
  const legacy: any = { samples: [] };
  const lastUrlMikanOnly: any = { last_url: 'magnet:?xt=urn:btih:cccccccccccccccccccccccccccccccccccccccc', samples: [] };
  const lastSourceAndMixed: any = { last_source: 'pansou', last_url: 'https://115.com/s/x', samples: [{ source: 'mikan', url: 'magnet:?xt=urn:btih:dddddddddddddddddddddddddddddddddddddddd' }] };

  assert.deepEqual(resolveSuspectItemSources(purePansou), ['pansou']);
  assert.deepEqual(resolveSuspectItemSources(pureMikan), ['mikan']);
  assert.deepEqual(resolveSuspectItemSources(mixed), ['pansou', 'mikan']);
  assert.deepEqual(resolveSuspectItemSources(legacy), ['pansou']);
  assert.deepEqual(resolveSuspectItemSources(lastUrlMikanOnly), ['mikan']);
  assert.deepEqual(resolveSuspectItemSources(lastSourceAndMixed), ['pansou', 'mikan']);

  const items = [purePansou, pureMikan, mixed, legacy, lastUrlMikanOnly];
  assert.equal(filterSuspectItemsBySource(items, 'pansou').length, 3);
  assert.equal(filterSuspectItemsBySource(items, 'mikan').length, 3);
  assert.deepEqual(countSuspectItemsBySource(items), { all: 5, pansou: 3, mikan: 3 });
});

test('pending & suspect store + routes: source normalization, legacy last_url priority, ETag 304 & ?source= filtering', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-review-source-'));
  const dbPath = path.join(tmpDir, 'test.db');
  const prevDb = process.env.CLOUDSUB_DB;
  const prevClean = process.env.CLOUDSUB_CLEAN_START;
  let st: CloudSubStore | null = null;
  try {
    process.env.CLOUDSUB_DB = dbPath;
    process.env.CLOUDSUB_CLEAN_START = 'true';
    st = new CloudSubStore();

    const now = Math.floor(Date.now() / 1000);
    const magA = 'magnet:?xt=urn:btih:1111111111111111111111111111111111111111';
    const magB = 'magnet:?xt=urn:btih:2222222222222222222222222222222222222222';
    const magC = 'magnet:?xt=urn:btih:3333333333333333333333333333333333333333';
    const magD = 'magnet:?xt=urn:btih:4444444444444444444444444444444444444444';

    st.pending = [
      { id: 1, sub_id: null, media_type: 'tv', title: 'Mikan等待', year: '2025', poster: '', cloud: '115', source: 'mikan', url: magA, pw: '', note: 'm', score: 0.7, reason: 'r', ai_verdict: '', state: 'wait', created_at: now },
      { id: 2, sub_id: null, media_type: 'tv', title: '旧等待', year: '2025', poster: '', cloud: '115', url: 'https://115.com/s/x', pw: '', note: 'p', score: 0.7, reason: 'r', ai_verdict: '', state: 'wait', created_at: now },
    ] as any;
    st.pending.push(
      { id: 3, sub_id: null, media_type: 'tv', title: 'Mikan历史', year: '2025', poster: '', cloud: '115', url: magB, pw: '', note: 'mh', score: 0.7, reason: 'r', ai_verdict: '', state: 'done', reviewed_by: 'user', reviewed_at: now - 100, created_at: now - 100 } as any
    );
    for (let i = 0; i < 12; i++) {
      st.pending.push(
        { id: 100 + i, sub_id: null, media_type: 'tv', title: 'PanSou历史' + i, year: '2025', poster: '', cloud: '115', url: `https://115.com/s/p${i}`, pw: '', note: 'p', score: 0.7, reason: 'r', ai_verdict: '', state: 'done', reviewed_by: 'user', reviewed_at: now - i, created_at: now - i } as any
      );
    }

    const waitAll = st.getPendingWaitItems();
    assert.equal(waitAll.length, 2);
    assert.equal(waitAll.find((x) => x.id === 1)?.source, 'mikan');
    assert.equal(waitAll.find((x) => x.id === 2)?.source, 'pansou', 'legacy wait row should normalize to pansou');
    assert.equal((st.pending[1] as any).source, undefined, 'getPendingWaitItems must be pure read without mutating in-memory pending');
    assert.equal(st.getPendingWaitItems({ source: 'mikan' }).length, 1);
    assert.equal(st.getPendingWaitItems({ source: 'pansou' }).length, 1);

    const mikanHist = st.getPendingHistoryItems(10, { source: 'mikan' });
    assert.equal(mikanHist.length, 1, 'mikan history must survive limit after source filtering');
    assert.equal(mikanHist[0].title, 'Mikan历史');

    const sub1 = st.addSubscription({ tmdb_id: 882001, media_type: 'tv', title: '纯Mikan嫌疑', year: '2025' });
    st.upsertSuspect(sub1, 'miss', 3, 'r', 'magnet note', [
      { cloud: '115', source: 'mikan', url: magC, pw: '', note: 'mn', score: 0.4, failed_gate: 'g', failed_detail: 'd' },
    ]);

    // Legacy suspect with last_url=PanSou but samples[0]=Mikan and missing last_source (P0 #4 regression guard)
    const sub2 = st.addSubscription({ tmdb_id: 882002, media_type: 'tv', title: '混合旧嫌疑', year: '2025' });
    st.suspects.push({
      id: 99,
      sub_id: sub2.id,
      title: '混合旧嫌疑',
      year: '2025',
      media_type: 'tv',
      poster: '',
      kind: 'miss',
      rounds: 3,
      reason: 'legacy',
      last_note: 'old pansou note',
      last_url: 'https://115cdn.com/s/swlegacy99',
      samples: [{ cloud: '115', url: magD, pw: '', note: 'mikan sample', score: 0.4 }],
      updated_at: now,
    });

    // Legacy suspect with no samples and no last_url, recovered from found backfill
    const sub3 = st.addSubscription({ tmdb_id: 882003, media_type: 'tv', title: '回填嫌疑', year: '2025' });
    st.found.push({
      id: 901,
      sub_id: sub3.id,
      sub_title: '回填嫌疑',
      cloud: '115',
      url: 'https://115cdn.com/s/swfound901',
      pw: '',
      note: 'found pansou',
      score: 0.5,
      matched: false,
      transferred: false,
      msg: 'skip',
      created_at: now,
      updated_at: now,
    });
    st.suspects.push({
      id: 100,
      sub_id: sub3.id,
      title: '回填嫌疑',
      year: '2025',
      media_type: 'tv',
      poster: '',
      kind: 'skip',
      rounds: 2,
      reason: 'skip',
      last_note: 'found pansou',
      updated_at: now,
    });

    const enrichedAll = st.getEnrichedSuspects();
    const mixedEnriched = enrichedAll.find((x) => x.id === 99);
    assert.equal(mixedEnriched?.last_source, 'pansou', 'last_source must align with sp.last_url before falling back to samples[0]');
    assert.deepEqual(resolveSuspectItemSources(mixedEnriched!), ['pansou', 'mikan']);

    const backfillEnriched = enrichedAll.find((x) => x.id === 100);
    assert.equal(backfillEnriched?.last_source, 'pansou');
    assert.equal(backfillEnriched?.samples?.length, 1);

    assert.equal(st.getEnrichedSuspects({ source: 'mikan' }).length, 2);
    assert.equal(st.getEnrichedSuspects({ source: 'pansou' }).length, 2);

    // Route query param & ETag 304 check
    const getHandlers = new Map<string, (req: any, res: any) => any>();
    const fakeApp: any = {
      get: (route: string, handler: any) => getHandlers.set(route, handler),
      post: () => {},
    };
    registerPendingRoutes(fakeApp, {
      store: st,
      authMiddleware: (_req: any, _res: any, next: () => void) => next(),
      withJobLock: async (_k: string, fn: () => any) => fn(),
      getRuntimeMeta: () => ({}),
    } as any);
    const invokeGet = async (route: string, query: any, reqHeaders: Record<string, string> = {}) => {
      const h = getHandlers.get(route);
      assert.ok(h, `Expected GET ${route}`);
      let statusCode = 200;
      let jsonBody: any = null;
      const respHeaders: Record<string, string> = {};
      const res: any = {
        setHeader: (k: string, v: string) => { respHeaders[k.toLowerCase()] = String(v); },
        status(code: number) { statusCode = code; return this; },
        json(p: any) { jsonBody = p; return this; },
        send(p: any) { jsonBody = p; return this; },
        end() { return this; },
      };
      await h({ query, headers: reqHeaders }, res);
      return { statusCode, body: jsonBody, headers: respHeaders };
    };

    const rMikan = await invokeGet('/api/pending', { source: 'mikan' });
    assert.equal(rMikan.statusCode, 200);
    assert.equal(rMikan.body.items.length, 1);
    assert.equal(rMikan.body.history.length, 1);
    assert.ok(rMikan.headers.etag, 'GET /api/pending must set ETag');

    const rMikan304 = await invokeGet('/api/pending', { source: 'mikan' }, { 'if-none-match': rMikan.headers.etag });
    assert.equal(rMikan304.statusCode, 304, 'Matching If-None-Match must return 304');

    const rPansou = await invokeGet('/api/pending', { source: 'pansou' });
    assert.equal(rPansou.statusCode, 200);
    assert.equal(rPansou.body.items.length, 1);
    assert.notEqual(rPansou.headers.etag, rMikan.headers.etag, 'Different ?source= filters must produce distinct ETags');

    const rBogus = await invokeGet('/api/pending', { source: 'bogus' });
    assert.equal(rBogus.body.items.length, 2);

    const rSusAll = await invokeGet('/api/suspect', { source: 'all' });
    assert.equal(rSusAll.body.items.length, 3);
    const rSusPansou = await invokeGet('/api/suspect', { source: 'pansou' });
    assert.equal(rSusPansou.body.items.length, 2);
    const rSusMikan = await invokeGet('/api/suspect', { source: 'mikan' });
    assert.equal(rSusMikan.body.items.length, 2);
  } finally {
    if (st) st.db?.close?.();
    if (prevDb === undefined) delete process.env.CLOUDSUB_DB; else process.env.CLOUDSUB_DB = prevDb;
    if (prevClean === undefined) delete process.env.CLOUDSUB_CLEAN_START; else process.env.CLOUDSUB_CLEAN_START = prevClean;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('transfer route & executeTransferReal E2E: persist mikan / pansou / manual source & update source on retry', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-transfer-source-'));
  const dbPath = path.join(tmpDir, 'test.db');
  const prevDb = process.env.CLOUDSUB_DB;
  const prevClean = process.env.CLOUDSUB_CLEAN_START;
  const origFetch = globalThis.fetch;
  let st: CloudSubStore | null = null;
  try {
    process.env.CLOUDSUB_DB = dbPath;
    process.env.CLOUDSUB_CLEAN_START = 'true';
    reset115RateLimitState();
    st = new CloudSubStore();
    st.secrets.cookie115 = 'UID=1001_A1_1; CID=testcid; SEID=testseid';
    st.cfg.cdir_cid = '998877';
    st.cfg.library_root_cid = '112233';

    globalThis.fetch = (async (input: any, init?: any) => {
      const url = String(input);
      if (url.includes('/web/lixian/?ct=lixian&ac=add_task_url')) {
        const bodyStr = String(init?.body || '');
        const decoded = decodeURIComponent(bodyStr);
        const hm = decoded.match(/btih:([0-9a-f]{40})/i);
        return new Response(
          JSON.stringify({ state: true, info_hash: hm ? hm[1].toLowerCase() : '', name: 'Mocked Anime Episode' }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      return new Response(JSON.stringify({ state: true }), { status: 200 });
    }) as typeof fetch;

    const postHandlers = new Map<string, (req: any, res: any) => any>();
    const fakeApp: any = { get: () => {}, post: (r: string, h: any) => postHandlers.set(r, h) };
    registerTransferRoutes(fakeApp, {
      store: st,
      authMiddleware: (_req: any, _res: any, next: () => void) => next(),
      withJobLock: async (_k: string, fn: () => any) => fn(),
      getRuntimeMeta: () => ({}),
    } as any);
    const h = postHandlers.get('/api/transfer');
    assert.ok(h);

    const invoke = async (body: any) => {
      let statusCode = 200;
      let jsonBody: any = null;
      const res: any = {
        setHeader: () => {},
        status(code: number) { statusCode = code; return this; },
        json(p: any) { jsonBody = p; return this; },
      };
      await h({ body }, res);
      return { statusCode, body: jsonBody };
    };

    const hashMikan = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
    const hashPansou = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
    const hashManual = 'cccccccccccccccccccccccccccccccccccccccc';
    const hashEvil = 'dddddddddddddddddddddddddddddddddddddddd';

    const r1 = await invoke({ title: '某番', year: '2025', media_type: 'tv', cloud: '115', url: `magnet:?xt=urn:btih:${hashMikan}`, source: 'mikan' });
    assert.equal(r1.statusCode, 200);
    assert.equal(r1.body.ok, true);
    assert.equal(st.offlineTasks.find((t) => t.info_hash === hashMikan)?.source, 'mikan');

    const r2 = await invoke({ title: '某番', year: '2025', media_type: 'tv', cloud: '115', url: `magnet:?xt=urn:btih:${hashPansou}`, source: 'pansou' });
    assert.equal(r2.statusCode, 200);
    assert.equal(r2.body.ok, true);
    assert.equal(st.offlineTasks.find((t) => t.info_hash === hashPansou)?.source, 'pansou');

    const r3 = await invoke({ title: '某番', year: '2025', media_type: 'tv', cloud: '115', url: `magnet:?xt=urn:btih:${hashManual}` });
    assert.equal(r3.statusCode, 200);
    assert.equal(r3.body.ok, true);
    assert.equal(st.offlineTasks.find((t) => t.info_hash === hashManual)?.source, 'manual');

    const r4 = await invoke({ title: '某番', year: '2025', media_type: 'tv', cloud: '115', url: `magnet:?xt=urn:btih:${hashEvil}`, source: 'evil' });
    assert.equal(r4.statusCode, 200);
    assert.equal(r4.body.ok, true);
    assert.equal(st.offlineTasks.find((t) => t.info_hash === hashEvil)?.source, 'manual', 'unknown/spoofed source must be discarded to manual');

    // Retry failed task with explicit source updates task.source
    const failedTask = st.offlineTasks.find((t) => t.info_hash === hashManual)!;
    failedTask.status = 'failed';
    const rRetry = await invoke({ title: '某番', year: '2025', media_type: 'tv', cloud: '115', url: `magnet:?xt=urn:btih:${hashManual}`, source: 'pansou' });
    assert.equal(rRetry.statusCode, 200);
    assert.equal(rRetry.body.ok, true);
    assert.equal(st.offlineTasks.find((t) => t.info_hash === hashManual)?.source, 'pansou', 'retrying failed offline task with explicit source should update source');
  } finally {
    globalThis.fetch = origFetch;
    if (st) st.db?.close?.();
    if (prevDb === undefined) delete process.env.CLOUDSUB_DB; else process.env.CLOUDSUB_DB = prevDb;
    if (prevClean === undefined) delete process.env.CLOUDSUB_CLEAN_START; else process.env.CLOUDSUB_CLEAN_START = prevClean;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Detail Modal Mikan + PanSou Magnet + Auto-Poll PanSou Magnet
// ---------------------------------------------------------------------------
test('searchPanSouReal: magnet support, channel quota isolation, BTIH dedup & link-check exclusion', async () => {
  const origFetch = globalThis.fetch;
  const searchUrls: string[] = [];
  let checkedPayloads: any[] = [];
  try {
    const share115 = Array.from({ length: 38 }, (_, i) => ({
      url: `https://115cdn.com/s/sw115item${i}`,
      password: '',
      note: `测试剧 115分享 #${i} 4K HEVC`,
      datetime: '2026-12-15T10:00:00Z',
    }));
    const shareAli = Array.from({ length: 30 }, (_, i) => ({
      url: `https://www.alipan.com/s/aliitem${i}`,
      password: 'abcd',
      note: `测试剧 阿里分享 #${i} 1080P`,
      datetime: '2026-12-15T09:00:00Z',
    }));
    const hash1 = '0123456789abcdef0123456789abcdef01234567';
    // Base32 equivalent of 20 zero-bytes (32 A's -> 40 hex 0's)
    const base32Hash = 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
    const magnets = [
      // Duplicate hash with different tracker & uppercase hex
      { url: `magnet:?xt=urn:btih:${hash1.toUpperCase()}&tr=http://t1.example`, note: '测试剧 S01E01 2160p HEVC [4.2GB]', datetime: '2026-12-15T12:00:00Z' },
      { url: `magnet:?xt=urn:btih:${hash1}&tr=http://t2.example`, note: '重复hash条目', datetime: '2026-12-15T11:00:00Z' },
      // Base32 BTIH + empty note with dn= fallback
      { url: `magnet:?xt=urn:btih:${base32Hash}&dn=${encodeURIComponent('测试剧.S01E02.1080p.WEB-DL')}`, note: '', datetime: '2026-12-15T11:30:00Z' },
      // Invalid non-magnet link should be silently dropped
      { url: 'ed2k://|file|bad.mkv|12345|abcdef|/', note: '非法电驴', datetime: '2026-12-15T11:00:00Z' },
      // Short invalid btih should be dropped
      { url: 'magnet:?xt=urn:btih:12345', note: '残缺磁力', datetime: '2026-12-15T11:00:00Z' },
      ...Array.from({ length: 32 }, (_, i) => ({
        url: `magnet:?xt=urn:btih:${String(i + 10).padStart(40, 'a')}`,
        note: `测试剧 磁力 #${i} 1080p`,
        datetime: '2026-12-15T08:00:00Z',
      })),
    ];

    globalThis.fetch = (async (input: any, init?: any) => {
      const u = String(input);
      if (u.includes('/api/search')) {
        searchUrls.push(u);
        return new Response(
          JSON.stringify({
            data: { merged_by_type: { '115': share115, aliyun: shareAli, magnet: magnets } },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (u.includes('/api/check/links')) {
        const body = JSON.parse(String(init?.body || '{}'));
        checkedPayloads.push(body);
        return new Response(
          JSON.stringify({
            results: (body.items || []).map((it: any) => ({ url: it.url, state: 'valid', summary: '链接有效' })),
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      return new Response('{}', { status: 404 });
    }) as typeof fetch;

    // 1) Default includeMagnet=false -> cloud_types=115,aliyun and no magnets returned
    const resDefault = await searchPanSouReal({ pansouUrl: 'http://127.0.0.1:8888', kw: '测试剧', checkLinks: false });
    assert.equal(resDefault.ok, true);
    assert.ok(searchUrls[0].includes('cloud_types=115%2Caliyun') && !searchUrls[0].includes('magnet'));
    assert.equal(resDefault.items.some((x) => x.link_type === 'magnet' || isValidMagnetUrl(x.url)), false);

    // 2) includeMagnet=true + checkLinks=true -> shares + magnets returned, magnets never sent to /api/check/links
    const resMag = await searchPanSouReal({
      pansouUrl: 'http://127.0.0.1:8888',
      kw: '测试剧',
      checkLinks: true,
      includeMagnet: true,
      magnetLimit: 25,
    });
    assert.equal(resMag.ok, true);
    assert.ok(searchUrls[1].includes('cloud_types=115%2Caliyun%2Cmagnet'));

    const shares = resMag.items.filter((x) => x.link_type === 'share');
    const mags = resMag.items.filter((x) => x.link_type === 'magnet');
    assert.equal(shares.length, 60, 'share quota should hold 60 items (35 of 115 + 25 of aliyun)');
    assert.equal(shares.filter((x) => x.cloud === '115').length, 35);
    assert.equal(shares.filter((x) => x.cloud === 'aliyun').length, 25);
    assert.equal(mags.length, 25, 'magnet quota should be isolated from 60-share cap and capped at magnetLimit');
    assert.equal(resMag.items.length, 85);

    const firstMag = mags[0];
    assert.equal(firstMag.cloud, '115');
    assert.equal(firstMag.source, 'pansou');
    assert.equal(firstMag.link_type, 'magnet');
    assert.equal(firstMag.valid, 'ok');
    assert.equal(firstMag.size_gb, 4.2);

    // Dedup check: hash1 must appear once
    assert.equal(mags.filter((m) => extractMagnetInfoHash(m.url) === hash1).length, 1);
    // Base32 dn= fallback check
    const dnFallback = mags.find((m) => m.note === '测试剧.S01E02.1080p.WEB-DL');
    assert.ok(dnFallback, 'empty magnet note must fall back to decoded dn= parameter');
    // Invalid ed2k / short magnet dropped
    assert.equal(mags.some((m) => m.note.includes('非法电驴') || m.note.includes('残缺磁力')), false);

    // /api/check/links must NEVER receive any magnet URL
    assert.equal(checkedPayloads.length, 1);
    assert.equal(checkedPayloads[0].items.length, 30);
    assert.equal(
      checkedPayloads[0].items.some((it: any) => isValidMagnetUrl(it.url)),
      false,
      'magnet items must never be sent to /api/check/links'
    );
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('detail resource helpers: channel/source classification, filtering & counts preserve PanSou magnet identity', () => {
  const items: any[] = [
    { id: 'ps_1', cloud: '115', source: 'pansou', link_type: 'share', url: 'https://115cdn.com/s/sw1' },
    { id: 'ps_2', cloud: 'aliyun', source: 'pansou', link_type: 'share', url: 'https://alipan.com/s/a1' },
    { id: 'ps_mag_1', cloud: '115', source: 'pansou', link_type: 'magnet', url: 'magnet:?xt=urn:btih:1111111111111111111111111111111111111111' },
    { id: 'mk_1', cloud: '115', source: 'mikan', link_type: 'magnet', url: 'magnet:?xt=urn:btih:2222222222222222222222222222222222222222' },
    // Legacy cache item without source/link_type
    { id: 'mk_legacy', cloud: '115', url: 'magnet:?xt=urn:btih:3333333333333333333333333333333333333333' },
  ];

  assert.equal(isMagnetCandidate(items[0]), false);
  assert.equal(isMagnetCandidate(items[2]), true);
  assert.equal(isMagnetCandidate(items[4]), true);

  assert.equal(resolveCandidateSource(items[2]), 'pansou', 'PanSou magnet must stay pansou, never misclassified as mikan');
  assert.equal(resolveCandidateSource(items[3]), 'mikan');
  assert.equal(resolveCandidateSource(items[4]), 'mikan');

  assert.equal(resolveCandidateChannel(items[0]), '115');
  assert.equal(resolveCandidateChannel(items[1]), 'aliyun');
  assert.equal(resolveCandidateChannel(items[2]), 'magnet');
  assert.equal(resolveCandidateChannel(items[3]), 'magnet');

  assert.equal(filterDetailResources(items, 'pansou', 'all').length, 3);
  assert.equal(filterDetailResources(items, 'pansou', 'magnet').length, 1);
  assert.equal(filterDetailResources(items, 'mikan', 'magnet').length, 2);
  assert.equal(filterDetailResources(items, 'mikan', '115').length, 0);

  const countsAll = countDetailResources(items, 'all');
  assert.deepEqual(countsAll.bySource, { all: 5, pansou: 3, mikan: 2 });
  assert.deepEqual(countsAll.byChannel, { all: 5, '115': 1, aliyun: 1, magnet: 3 });

  const countsPansou = countDetailResources(items, 'pansou');
  assert.deepEqual(countsPansou.byChannel, { all: 3, '115': 1, aliyun: 1, magnet: 1 });
});

test('searchDetailResourcesReal: multi-source aggregation, BTIH dedup, cache isolation, partial failures & demo fallback', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-detail-res-'));
  const dbPath = path.join(tmpDir, 'test.db');
  const prevDb = process.env.CLOUDSUB_DB;
  const prevClean = process.env.CLOUDSUB_CLEAN_START;
  const origFetch = globalThis.fetch;
  let st: CloudSubStore | null = null;
  try {
    process.env.CLOUDSUB_DB = dbPath;
    process.env.CLOUDSUB_CLEAN_START = 'true';
    clearMikanSearchCache();
    st = new CloudSubStore();
    st.cfg.pansou_url = 'http://127.0.0.1:8888';
    st.cfg.mikan_enable = true;
    st.cfg.mikan_base_url = 'https://mikanani.me';

    const sharedHash = '5555555555555555555555555555555555555555';
    const pansouOnlyHash = '6666666666666666666666666666666666666666';
    const mikanOnlyHash = '7777777777777777777777777777777777777777';

    let mode: 'both_ok' | 'mikan_fail' | 'pansou_fail' = 'both_ok';

    globalThis.fetch = (async (input: any) => {
      const u = String(input);
      if (u.includes('127.0.0.1:8888/api/search')) {
        if (mode === 'pansou_fail') return new Response('err', { status: 502 });
        return new Response(
          JSON.stringify({
            data: {
              merged_by_type: {
                '115': [{ url: 'https://115cdn.com/s/swanime1', note: '葬送的芙莉莲 1080p 115分享', datetime: '2026-12-15T10:00:00Z' }],
                aliyun: [{ url: 'https://www.alipan.com/s/alianime1', note: '葬送的芙莉莲 1080p 阿里分享', datetime: '2026-12-15T09:00:00Z' }],
                magnet: [
                  { url: `magnet:?xt=urn:btih:${sharedHash}`, note: '葬送的芙莉莲 PanSou重复磁力 1080p', datetime: '2026-12-15T08:00:00Z' },
                  { url: `magnet:?xt=urn:btih:${pansouOnlyHash}`, note: '葬送的芙莉莲 PanSou独有磁力 1080p', datetime: '2026-12-15T08:00:00Z' },
                ],
              },
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (u.includes('127.0.0.1:8888/api/check/links')) {
        return new Response(
          JSON.stringify({
            results: [
              { url: 'https://115cdn.com/s/swanime1', state: 'valid', summary: '链接有效' },
              { url: 'https://www.alipan.com/s/alianime1', state: 'valid', summary: '链接有效' },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (u.includes('mikanani.me/RSS/Search')) {
        if (mode === 'mikan_fail') return new Response('Internal Server Error', { status: 500 });
        const xml = `<?xml version="1.0" encoding="utf-8"?><rss version="2.0"><channel><title>Mikan</title>
          <item><title>[LoliHouse] 葬送的芙莉莲 - 01 [1080p]</title><link>https://mikanani.me/Home/Episode/${sharedHash}</link><pubDate>Tue, 15 Dec 2026 10:00:00 GMT</pubDate></item>
          <item><title>[ANi] 葬送的芙莉莲 - 02 [1080p]</title><link>https://mikanani.me/Home/Episode/${mikanOnlyHash}</link><pubDate>Tue, 15 Dec 2026 11:00:00 GMT</pubDate></item>
        </channel></rss>`;
        return new Response(xml, { status: 200, headers: { 'content-type': 'application/xml' } });
      }
      return new Response('', { status: 404 });
    }) as typeof fetch;

    // Scenario A: Anime (Bangumi synthetic ID) + both ok -> dedups sharedHash keeping Mikan + share-only instant cache
    const subAnime = st.addSubscription({
      tmdb_id: 80000123,
      media_type: 'tv',
      title: '葬送的芙莉莲',
      year: '2023',
      genres: ['动画'],
      region: '日韩',
    });
    const resA = await st.searchDetailResourcesReal({
      kw: '葬送的芙莉莲',
      tmdbId: subAnime.tmdb_id,
      mediaType: 'tv',
      includeMagnet: true,
      includeMikan: 'auto',
    });
    assert.equal(resA.source, 'mixed');
    assert.equal(resA.category, '动漫');
    assert.equal(resA.items.length, 5, '2 shares + 1 PanSou-only magnet + 2 Mikan magnets (sharedHash deduped)');
    assert.equal(resA.sources.pansou.count, 3);
    assert.equal(resA.sources.pansou.share_count, 2);
    assert.equal(resA.sources.pansou.magnet_count, 1);
    assert.equal(resA.sources.mikan.count, 2);
    const keptShared = resA.items.find((x) => extractMagnetInfoHash(x.url) === sharedHash);
    assert.equal(keptShared?.source, 'mikan', 'cross-source BTIH dedup must keep Mikan metadata');
    // Instant cache under bare `kw` must contain ONLY shares (no magnets)
    const instantCache = st.getPanSouSearchCache('葬送的芙莉莲');
    assert.ok(instantCache);
    assert.equal(instantCache.items.length, 2);
    assert.equal(instantCache.items.some((x) => isMagnetCandidate(x)), false, 'bare kw cache for instant.ts must exclude magnets');

    // Scenario B: Non-anime auto skips Mikan, includeMikan='1' forces Mikan
    const subMovie = st.addSubscription({
      tmdb_id: 778801,
      media_type: 'movie',
      title: '星际穿越',
      year: '2014',
      genres: ['科幻', '剧情'],
      region: '欧美',
    });
    const resNonAnimeAuto = await st.searchDetailResourcesReal({
      kw: '星际穿越',
      tmdbId: subMovie.tmdb_id,
      mediaType: 'movie',
      includeMikan: 'auto',
      forceRefresh: true,
    });
    assert.equal(resNonAnimeAuto.sources.mikan.queried, false);
    assert.ok(resNonAnimeAuto.sources.mikan.skipped_reason?.includes('非动漫'));

    const resNonAnimeForced = await st.searchDetailResourcesReal({
      kw: '星际穿越',
      tmdbId: subMovie.tmdb_id,
      mediaType: 'movie',
      includeMikan: '1',
      forceRefresh: true,
    });
    assert.equal(resNonAnimeForced.sources.mikan.queried, true);
    assert.equal(resNonAnimeForced.sources.mikan.count, 2);

    // Scenario C1: Mikan fails -> PanSou still returned with mikan error
    clearMikanSearchCache();
    mode = 'mikan_fail';
    const resMikanFail = await st.searchDetailResourcesReal({
      kw: '葬送的芙莉莲',
      tmdbId: subAnime.tmdb_id,
      mediaType: 'tv',
      includeMikan: 'auto',
      forceRefresh: true,
    });
    assert.equal(resMikanFail.sources.pansou.ok, true);
    assert.equal(resMikanFail.sources.pansou.count, 4);
    assert.equal(resMikanFail.sources.mikan.ok, false);
    assert.ok(resMikanFail.sources.mikan.error);

    // Scenario C2: PanSou fails + Mikan succeeds -> returns real Mikan, NO demo fallback
    clearMikanSearchCache();
    mode = 'pansou_fail';
    const resPsFail = await st.searchDetailResourcesReal({
      kw: '葬送的芙莉莲',
      tmdbId: subAnime.tmdb_id,
      mediaType: 'tv',
      includeMikan: 'auto',
      forceRefresh: true,
    });
    assert.notEqual(resPsFail.source, 'demo', 'must not fall back to demo when Mikan is enabled');
    assert.equal(resPsFail.sources.pansou.ok, false);
    assert.equal(resPsFail.sources.mikan.ok, true);
    assert.equal(resPsFail.sources.mikan.count, 2);

    // Scenario D: Neither PanSou nor Mikan configured -> Demo fallback
    st.cfg.pansou_url = '';
    st.cfg.mikan_enable = false;
    const resDemo = await st.searchDetailResourcesReal({ kw: '测试片名' });
    assert.equal(resDemo.source, 'demo');
    assert.ok(resDemo.items.length > 0);
  } finally {
    globalThis.fetch = origFetch;
    if (st) st.db?.close?.();
    if (prevDb === undefined) delete process.env.CLOUDSUB_DB; else process.env.CLOUDSUB_DB = prevDb;
    if (prevClean === undefined) delete process.env.CLOUDSUB_CLEAN_START; else process.env.CLOUDSUB_CLEAN_START = prevClean;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('GET /api/pansou route: query flags (include_pansou/include_magnet/include_mikan) & noise filter count consistency', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-route-pansou-'));
  const dbPath = path.join(tmpDir, 'test.db');
  const prevDb = process.env.CLOUDSUB_DB;
  const prevClean = process.env.CLOUDSUB_CLEAN_START;
  const origFetch = globalThis.fetch;
  let st: CloudSubStore | null = null;
  try {
    process.env.CLOUDSUB_DB = dbPath;
    process.env.CLOUDSUB_CLEAN_START = 'true';
    clearMikanSearchCache();
    st = new CloudSubStore();
    st.cfg.pansou_url = 'http://127.0.0.1:8888';
    st.cfg.mikan_enable = true;
    st.cfg.noise_words = '解说,抢先版';

    const hashClean = '8888888888888888888888888888888888888888';
    const hashNoise = '9999999999999999999999999999999999999999';

    globalThis.fetch = (async (input: any) => {
      const u = String(input);
      if (u.includes('/api/search')) {
        return new Response(
          JSON.stringify({
            data: {
              merged_by_type: {
                '115': [
                  { url: 'https://115cdn.com/s/swclean1', note: '咒术回战 1080p 正常版' },
                  { url: 'https://115cdn.com/s/swnoise1', note: '咒术回战 1080p 解说合集' },
                ],
                magnet: [
                  { url: `magnet:?xt=urn:btih:${hashClean}`, note: '咒术回战 1080p 磁力正常' },
                ],
              },
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (u.includes('/api/check/links')) {
        return new Response(JSON.stringify({ results: [] }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (u.includes('mikanani.me/RSS/Search')) {
        const xml = `<?xml version="1.0" encoding="utf-8"?><rss version="2.0"><channel><title>Mikan</title>
          <item><title>[LoliHouse] 咒术回战 - 01 [1080p] 抢先版</title><link>https://mikanani.me/Home/Episode/${hashNoise}</link></item>
        </channel></rss>`;
        return new Response(xml, { status: 200, headers: { 'content-type': 'application/xml' } });
      }
      return new Response('', { status: 404 });
    }) as typeof fetch;

    const getHandlers = new Map<string, (req: any, res: any) => any>();
    const fakeApp: any = { get: (r: string, h: any) => getHandlers.set(r, h), post: () => {} };
    registerTmdbRoutes(fakeApp, {
      store: st,
      authMiddleware: (_req: any, _res: any, next: () => void) => next(),
      withJobLock: async (_k: string, fn: () => any) => fn(),
      getRuntimeMeta: () => ({}),
    } as any);
    const h = getHandlers.get('/api/pansou');
    assert.ok(h);

    const invoke = async (query: any) => {
      let body: any = null;
      const res: any = { json(p: any) { body = p; return this; } };
      await h({ query }, res);
      return body;
    };

    // Filtered (all=0): noise items removed from both PanSou and Mikan, counts match items
    const rFiltered = await invoke({ kw: '咒术回战', all: '0', include_magnet: '1', include_mikan: '1' });
    assert.equal(rFiltered.items.length, 2);
    assert.equal(rFiltered.sources.pansou.count, 2);
    assert.equal(rFiltered.sources.mikan.count, 0);

    // Unfiltered (all=1): noise items preserved
    const rAll = await invoke({ kw: '咒术回战', all: '1', include_magnet: '1', include_mikan: '1' });
    assert.equal(rAll.items.length, 4);
    assert.equal(rAll.sources.pansou.count, 3);
    assert.equal(rAll.sources.mikan.count, 1);

    // Split mode: include_pansou=0 returns only Mikan
    const rMikanOnly = await invoke({ kw: '咒术回战', all: '1', include_pansou: '0', include_mikan: '1' });
    assert.equal(rMikanOnly.items.length, 1);
    assert.equal(rMikanOnly.items[0].source, 'mikan');
  } finally {
    globalThis.fetch = origFetch;
    if (st) st.db?.close?.();
    if (prevDb === undefined) delete process.env.CLOUDSUB_DB; else process.env.CLOUDSUB_DB = prevDb;
    if (prevClean === undefined) delete process.env.CLOUDSUB_CLEAN_START; else process.env.CLOUDSUB_CLEAN_START = prevClean;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('auto-poll PanSou magnet: priority order (115 > Mikan > Aliyun > PanSou magnet), source=pansou offline task & accurate miss reason', async () => {
  // 1) Priority ranking verification at identical quality
  const evalRes = evaluateMatchAndNaming({
    subTitle: '测试新番',
    subYear: '2025',
    tmdbId: 881234,
    yearStrict: false,
    mediaType: 'tv',
    genres: ['动画'],
    region: '日韩',
    minScore: 0.65,
    note: '测试新番 S01E01 1080p WEB-DL 简中',
  });
  const baseParams = { valid: 'ok' as const, note: evalRes.stripped_note, mediaType: 'tv' as const, evalRes, libCheck: false, haveEps: 0, missingEps: 12 };
  const p115 = evaluateCandidatePriorityAndDedup({ ...baseParams, cloud: '115', source: 'pansou', linkType: 'share' });
  const pMikan = evaluateCandidatePriorityAndDedup({ ...baseParams, cloud: '115', source: 'mikan', linkType: 'magnet' });
  const pAli = evaluateCandidatePriorityAndDedup({ ...baseParams, cloud: 'aliyun', source: 'pansou', linkType: 'share' });
  const pPsMag = evaluateCandidatePriorityAndDedup({ ...baseParams, cloud: '115', source: 'pansou', linkType: 'magnet' });
  assert.ok(p115.priorityScore > pMikan.priorityScore, '115 share > Mikan');
  assert.ok(pMikan.priorityScore > pAli.priorityScore, 'Mikan > Aliyun share');
  assert.ok(pAli.priorityScore > pPsMag.priorityScore, 'Aliyun share > PanSou magnet');

  // 2) pollSubscriptionReal with PanSou magnet -> auto offline task with source='pansou', plus P0 #5 miss label check
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-poll-psmag-'));
  const dbPath = path.join(tmpDir, 'test.db');
  const prevDb = process.env.CLOUDSUB_DB;
  const prevClean = process.env.CLOUDSUB_CLEAN_START;
  const origFetch = globalThis.fetch;
  let st: CloudSubStore | null = null;
  try {
    process.env.CLOUDSUB_DB = dbPath;
    process.env.CLOUDSUB_CLEAN_START = 'true';
    clearMikanSearchCache();
    reset115RateLimitState();
    st = new CloudSubStore();
    st.cfg.pansou_url = 'http://127.0.0.1:8888';
    st.cfg.mikan_enable = true;
    st.cfg.auto_transfer = true;
    st.secrets.cookie115 = 'UID=1001_A1_1; CID=testcid; SEID=testseid';
    st.cfg.cdir_cid = '998877';
    st.cfg.library_root_cid = '112233';

    const psMagHash = 'abababababababababababababababababababab';
    const mkMissHash = 'cdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcd';
    let lastSearchUrl = '';

    globalThis.fetch = (async (input: any, init?: any) => {
      const u = String(input);
      if (u.includes('/api/search')) {
        lastSearchUrl = u;
        if (u.includes(encodeURIComponent('纯Mikan未命中番'))) {
          // PanSou returns 0 items even though pansou_url is configured!
          return new Response(JSON.stringify({ data: { merged_by_type: {} } }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        return new Response(
          JSON.stringify({
            data: {
              merged_by_type: {
                magnet: [
                  {
                    url: `magnet:?xt=urn:btih:${psMagHash}`,
                    note: '沙丘电影 2025 1080p WEB-DL 中字',
                    datetime: '2026-12-15T12:00:00Z',
                  },
                ],
              },
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (u.includes('/web/lixian/?ct=lixian&ac=add_task_url')) {
        return new Response(
          JSON.stringify({ state: true, info_hash: psMagHash, name: '沙丘电影.2025.1080p.mkv' }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (u.includes('mikanani.me/RSS/Search')) {
        const xml = `<?xml version="1.0" encoding="utf-8"?><rss version="2.0"><channel><title>Mikan</title>
          <item><title>[SubGroup] 完全无关的其他作品 - 01 [1080p]</title><link>https://mikanani.me/Home/Episode/${mkMissHash}</link></item>
        </channel></rss>`;
        return new Response(xml, { status: 200, headers: { 'content-type': 'application/xml' } });
      }
      return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
    }) as typeof fetch;

    const subMovie = st.addSubscription({
      tmdb_id: 779901,
      media_type: 'movie',
      title: '沙丘电影',
      year: '2025',
      genres: ['科幻'],
      region: '欧美',
    });
    const pollMovieRes = await st.pollSubscriptionReal(subMovie.id);
    assert.equal(pollMovieRes.ok, true);
    assert.ok(lastSearchUrl.includes('magnet'), 'pollSubscriptionReal must pass includeMagnet=true to PanSou');
    const createdTask = st.offlineTasks.find((t) => t.info_hash === psMagHash);
    assert.ok(createdTask, 'PanSou magnet matched in auto-poll should create an OfflineDownloadTask');
    assert.equal(createdTask.source, 'pansou', 'PanSou magnet from auto-poll must record source=pansou');

    // P0 #5 check: when PanSou is configured but returns 0 items and Mikan returns 1 missed item,
    // suspect reason must say 'Mikan', NOT 'PanSou / Mikan'
    const subMiss = st.addSubscription({
      tmdb_id: 80000999,
      media_type: 'tv',
      title: '纯Mikan未命中番',
      year: '2025',
      genres: ['动画'],
      region: '日韩',
    });
    subMiss.miss_rounds = 2; // next miss reaches 3
    const pollMissRes = await st.pollSubscriptionReal(subMiss.id);
    assert.equal(pollMissRes.ok, true);
    const missSuspect = st.suspects.find((s) => s.sub_id === subMiss.id);
    assert.ok(missSuspect, 'miss_rounds=3 should create suspect');
    assert.ok(missSuspect.reason.includes('Mikan') && !missSuspect.reason.includes('PanSou / Mikan'), `Expected Mikan-only miss reason, got: ${missSuspect.reason}`);
  } finally {
    globalThis.fetch = origFetch;
    if (st) st.db?.close?.();
    if (prevDb === undefined) delete process.env.CLOUDSUB_DB; else process.env.CLOUDSUB_DB = prevDb;
    if (prevClean === undefined) delete process.env.CLOUDSUB_CLEAN_START; else process.env.CLOUDSUB_CLEAN_START = prevClean;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('pending act route (P1 #5): legacy magnet pending item missing source resolves to mikan on confirmation', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-pending-act-src-'));
  const dbPath = path.join(tmpDir, 'test.db');
  const prevDb = process.env.CLOUDSUB_DB;
  const prevClean = process.env.CLOUDSUB_CLEAN_START;
  const origFetch = globalThis.fetch;
  let st: CloudSubStore | null = null;
  try {
    process.env.CLOUDSUB_DB = dbPath;
    process.env.CLOUDSUB_CLEAN_START = 'true';
    reset115RateLimitState();
    st = new CloudSubStore();
    st.secrets.cookie115 = 'UID=1001_A1_1; CID=testcid; SEID=testseid';
    st.cfg.cdir_cid = '998877';
    st.cfg.library_root_cid = '112233';

    const legacyHash = 'efefefefefefefefefefefefefefefefefefefef';
    const sub = st.addSubscription({ tmdb_id: 882999, media_type: 'tv', title: '旧磁力待确认', year: '2025' });
    st.pending.push({
      id: 501,
      sub_id: sub.id,
      tmdb_id: sub.tmdb_id,
      media_type: 'tv',
      title: '旧磁力待确认',
      year: '2025',
      poster: '',
      cloud: '115',
      // legacy row: source intentionally omitted
      url: `magnet:?xt=urn:btih:${legacyHash}`,
      pw: '',
      note: '旧磁力待确认 S01E01 1080p',
      score: 0.72,
      reason: '分数擦边',
      ai_verdict: '待核验',
      state: 'wait',
      created_at: Math.floor(Date.now() / 1000),
    });

    globalThis.fetch = (async (input: any) => {
      const u = String(input);
      if (u.includes('/web/lixian/?ct=lixian&ac=add_task_url')) {
        return new Response(
          JSON.stringify({ state: true, info_hash: legacyHash, name: '旧磁力待确认.mkv' }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      return new Response('{}', { status: 200 });
    }) as typeof fetch;

    const postHandlers = new Map<string, (req: any, res: any) => any>();
    const fakeApp: any = { get: () => {}, post: (r: string, h: any) => postHandlers.set(r, h) };
    registerPendingRoutes(fakeApp, {
      store: st,
      authMiddleware: (_req: any, _res: any, next: () => void) => next(),
      withJobLock: async (_k: string, fn: () => any) => fn(),
      getRuntimeMeta: () => ({}),
    } as any);
    const h = postHandlers.get('/api/pending/act');
    assert.ok(h);

    let statusCode = 200;
    let body: any = null;
    await h(
      { body: { id: 501, act: 'go' } },
      {
        status(code: number) { statusCode = code; return this; },
        json(p: any) { body = p; return this; },
      }
    );
    assert.equal(statusCode, 200);
    assert.equal(body.ok, true);
    const task = st.offlineTasks.find((t) => t.info_hash === legacyHash);
    assert.ok(task);
    assert.equal(task.source, 'mikan', 'legacy magnet pending item without explicit source must resolve to mikan via resolvePendingItemSource');
  } finally {
    globalThis.fetch = origFetch;
    if (st) st.db?.close?.();
    if (prevDb === undefined) delete process.env.CLOUDSUB_DB; else process.env.CLOUDSUB_DB = prevDb;
    if (prevClean === undefined) delete process.env.CLOUDSUB_CLEAN_START; else process.env.CLOUDSUB_CLEAN_START = prevClean;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// FX Poll Fix Regressions (7 groups per plan-fx-poll-fix.md §5)
// ---------------------------------------------------------------------------

// Group 1: Bracket episode parsing, long-bracket handling & anti-silent-S01E01 ingest guard
test('FX-1: bracket episode numbers, long tech brackets, negative guards & checkPerFileIngestSafety no silent S01E01', () => {
  // 1) Square / CJK brackets, long trailing tech brackets, v2 revisions & hyphen forms
  assert.equal(
    extractBareEpisodeFromFileName('[Studio GreenTea] FX Senshi Kurumi-chan [11][1080p][HEVC].mp4'),
    '11'
  );
  assert.equal(
    extractBareEpisodeFromFileName('[LoliHouse] FX Senshi Kurumi-chan - 11 [WebRip 1080p HEVC-10bit AAC ASSx2].mkv'),
    '11'
  );
  assert.equal(
    extractBareEpisodeFromFileName('[北宇治字幕组] FX战士久留美 [11v2][1080p][简繁内封].mkv'),
    '11'
  );
  assert.equal(
    extractBareEpisodeFromFileName('[绿茶字幕组] FX战士久留美 【03】【1080P】.mp4'),
    '03'
  );
  assert.equal(
    extractBareEpisodeFromFileName('[ANi] FX战士久留美 - 11 [1080P][Baha][WEB-DL].mp4'),
    '11'
  );

  // Full naming verification for the production E11 -> S01E01 bug case
  const greenTeaEval = evaluateMatchAndNaming({
    subTitle: 'FX战士久留美',
    alias: 'FX Senshi Kurumi-chan, 股票战士久留美',
    subYear: '2026',
    tmdbId: 311842,
    mediaType: 'tv',
    genres: ['动画'],
    region: '日韩',
    totalEps: 24,
    airedEps: 11,
    note: '[Studio GreenTea] FX Senshi Kurumi-chan [11][1080p][HEVC].mp4',
    fileNameOnly: '[Studio GreenTea] FX Senshi Kurumi-chan [11][1080p][HEVC].mp4',
    ext: 'mp4',
  });
  assert.equal(greenTeaEval.episode, '11');
  assert.match(greenTeaEval.formatted_file, /S01E11/);

  // 2) Negative cases: resolutions, bit depths, years, and season packs must NOT be misparsed as single episodes
  assert.equal(
    extractBareEpisodeFromFileName('[LoliHouse] 葬送的芙莉莲 [1080p][10bit][2026].mkv'),
    null
  );
  assert.equal(
    extractBareEpisodeFromFileName('[VCB-Studio] XXX [01-12][1080p].mkv'),
    null
  );
  const packCov = parseCandidateEpisodeRange('[VCB-Studio] XXX [01-12][1080p]', 'tv');
  assert.equal(packCov.kind, 'pack');
  assert.equal(packCov.maxEp, 12);

  // 3) checkPerFileIngestSafety: standalone unnumbered file in multi-episode TV must be blocked (never silent S01E01)
  const blockedStandalone = checkPerFileIngestSafety({
    fileName: '[WeirdGroup] FX Senshi Kurumi-chan [1080p][HEVC].mp4',
    mediaType: 'tv',
    season: 1,
    episode: null,
    isSpecial: false,
    totalEps: 24,
    hasNumberedSiblingInBatch: false,
  });
  assert.equal(blockedStandalone.ok, false, 'multi-episode TV file without episode number must be blocked even without numbered siblings');
  assert.ok(blockedStandalone.reason?.includes('S01E01'));

  // Single-episode TV / movie still allowed
  const okSingleEpTv = checkPerFileIngestSafety({
    fileName: 'SpecialShow [1080p].mkv',
    mediaType: 'tv',
    season: 1,
    episode: null,
    isSpecial: false,
    totalEps: 1,
    hasNumberedSiblingInBatch: false,
  });
  assert.equal(okSingleEpTv.ok, true);

  const okMovie = checkPerFileIngestSafety({
    fileName: 'Interstellar.2014.1080p.HEVC.mkv',
    mediaType: 'movie',
    season: 1,
    episode: null,
    isSpecial: false,
    totalEps: 1,
    hasNumberedSiblingInBatch: false,
  });
  assert.equal(okMovie.ok, true);
});

// Group 2: All-bracket fansub title scoring & non-video (manga/novel/OST) Gate 1 blocking
test('FX-2: all-bracket fansub title matching (>=0.78) & non-video resource Gate 1 blocking', () => {
  // 1) All-bracket Chinese fansub releases must preserve the embedded title and pass auto_transfer
  const ailian = evaluateMatchAndNaming({
    subTitle: 'FX战士久留美',
    alias: 'FX Senshi Kurumi-chan',
    subYear: '2026',
    tmdbId: 311842,
    mediaType: 'tv',
    genres: ['动画'],
    region: '日韩',
    totalEps: 24,
    airedEps: 11,
    minScore: 0.72,
    note: '[爱恋&漫猫字幕组][10月新番][FX战士久留美][11][1080P][MP4][GB]',
  });
  assert.equal(ailian.verdict, 'auto_transfer', `Expected auto_transfer for 爱恋&漫猫, got ${ailian.verdict} (score=${ailian.score})`);
  assert.ok(ailian.score >= 0.78, `Expected score >= 0.78, got ${ailian.score}`);
  assert.equal(ailian.episode, '11');

  const huanying = evaluateMatchAndNaming({
    subTitle: 'FX战士久留美',
    alias: 'FX Senshi Kurumi-chan',
    subYear: '2026',
    tmdbId: 311842,
    mediaType: 'tv',
    genres: ['动画'],
    region: '日韩',
    totalEps: 24,
    airedEps: 11,
    minScore: 0.72,
    note: '[幻樱字幕组][4月新番][FX战士久留美][01][GB_MP4][1920X1080]',
  });
  assert.equal(huanying.verdict, 'auto_transfer');
  assert.ok(huanying.score >= 0.78);
  assert.equal(huanying.episode, '01');

  // Bracket-titled work protection: 【我推的孩子】
  assert.ok(stripBracketNoiseSmart('【我推的孩子】[05][1080p]').includes('我推的孩子'));
  const oshi = evaluateMatchAndNaming({
    subTitle: '【我推的孩子】',
    alias: '我推的孩子, Oshi no Ko',
    subYear: '2023',
    tmdbId: 203737,
    mediaType: 'tv',
    genres: ['动画'],
    region: '日韩',
    totalEps: 11,
    airedEps: 11,
    minScore: 0.72,
    note: '【我推的孩子】[05][1080p]',
  });
  assert.equal(oshi.verdict, 'auto_transfer');
  assert.ok(oshi.score >= 0.85, `Expected 【我推的孩子】 score >= 0.85, got ${oshi.score}`);
  assert.equal(oshi.episode, '05');

  // 2) Non-video resources (manga / light novel / OST) must be rejected at Gate 1
  for (const nonVideoNote of [
    'FX战士久留美 漫画 1-7卷 单行本 EPUB',
    'FX战士久留美 轻小说 全集 PDF',
    'FX战士久留美 原声带 OST 无损音乐',
  ]) {
    const res = evaluateMatchAndNaming({
      subTitle: 'FX战士久留美',
      subYear: '2026',
      tmdbId: 311842,
      mediaType: 'tv',
      genres: ['动画'],
      region: '日韩',
      totalEps: 24,
      airedEps: 11,
      minScore: 0.72,
      note: nonVideoNote,
    });
    assert.equal(res.verdict, 'rejected', `Non-video candidate should be rejected: ${nonVideoNote}`);
    assert.equal(res.gates[0].passed, false, `Gate 1 should fail for non-video candidate: ${nonVideoNote}`);
  }

  // 3) Legitimate manga-adapted anime with video markers must NOT be falsely blocked
  const animeAdaptation = evaluateMatchAndNaming({
    subTitle: 'FX战士久留美',
    subYear: '2026',
    tmdbId: 311842,
    mediaType: 'tv',
    genres: ['动画'],
    region: '日韩',
    totalEps: 24,
    airedEps: 11,
    minScore: 0.72,
    note: 'FX战士久留美 漫改动画 第05集 1080P HEVC',
  });
  assert.equal(animeAdaptation.verdict, 'auto_transfer');
  assert.equal(animeAdaptation.episode, '05');
});

// Group 3: Exact owned-episode dedup, multi-subgroup best-only selection, per-channel cap & failure fallback
test('FX-3: exact owned-episode dedup (have E11 -> allow E01, skip E11), same-ep best subgroup, per-channel cap (10 in 1 run) & failure fallback', async () => {
  // 1) Unit check on evaluateCandidatePriorityAndDedup with exact existingEpisodeKeys & inFlightEpisodeKeys
  const evalNote = (note: string) =>
    evaluateMatchAndNaming({
      subTitle: 'FX战士久留美',
      alias: 'FX Senshi Kurumi-chan',
      subYear: '2026',
      tmdbId: 311842,
      mediaType: 'tv',
      genres: ['动画'],
      region: '日韩',
      totalEps: 24,
      airedEps: 11,
      minScore: 0.72,
      note,
    });

  const existingKeys = new Set(['S01E11']);
  const inFlightKeys = new Set(['S01E10']);

  const e01Note = '[LoliHouse] FX战士久留美 - 01 [1080p][HEVC]';
  const e01Dec = evaluateCandidatePriorityAndDedup({
    cloud: '115',
    source: 'mikan',
    linkType: 'magnet',
    valid: 'ok',
    note: e01Note,
    mediaType: 'tv',
    evalRes: evalNote(e01Note),
    libCheck: true,
    haveEps: 1,
    missingEps: 23,
    existingEpisodeKeys: existingKeys,
    inFlightEpisodeKeys: inFlightKeys,
  });
  assert.equal(e01Dec.allow, true, 'E01 must be allowed when library only holds E11 (fixes haveEps=1 bug)');

  const e11Note = '[LoliHouse] FX战士久留美 - 11 [1080p][HEVC]';
  const e11Dec = evaluateCandidatePriorityAndDedup({
    cloud: '115',
    source: 'mikan',
    linkType: 'magnet',
    valid: 'ok',
    note: e11Note,
    mediaType: 'tv',
    evalRes: evalNote(e11Note),
    libCheck: true,
    haveEps: 1,
    missingEps: 23,
    existingEpisodeKeys: existingKeys,
    inFlightEpisodeKeys: inFlightKeys,
  });
  assert.equal(e11Dec.allow, false, 'E11 already in existingEpisodeKeys must be skipped when not an upgrade');

  const e10Note = '[LoliHouse] FX战士久留美 - 10 [1080p][HEVC]';
  const e10Dec = evaluateCandidatePriorityAndDedup({
    cloud: '115',
    source: 'mikan',
    linkType: 'magnet',
    valid: 'ok',
    note: e10Note,
    mediaType: 'tv',
    evalRes: evalNote(e10Note),
    libCheck: true,
    haveEps: 1,
    missingEps: 23,
    existingEpisodeKeys: existingKeys,
    inFlightEpisodeKeys: inFlightKeys,
  });
  assert.equal(e10Dec.allow, false, 'E10 already in inFlightEpisodeKeys must be skipped');
  assert.ok(e10Dec.skipReason?.includes('云下载'));

  // 2) Full poll simulation: 22 Mikan candidates (E01-E11 x 2 subgroups), E11 already on local STRM
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-fx3-poll-'));
  const dbPath = path.join(tmpDir, 'test.db');
  const strmRoot = path.join(tmpDir, 'strm');
  const prevDb = process.env.CLOUDSUB_DB;
  const prevClean = process.env.CLOUDSUB_CLEAN_START;
  const origFetch = globalThis.fetch;
  let st: CloudSubStore | null = null;
  try {
    process.env.CLOUDSUB_DB = dbPath;
    process.env.CLOUDSUB_CLEAN_START = 'true';
    clearMikanSearchCache();
    reset115RateLimitState();

    // Seed local STRM with ONLY S01E11 (simulating the post-fix library state)
    const s01Dir = path.join(strmRoot, '动漫', '日本动漫', 'FX战士久留美 (2026) {tmdb-311842}', 'Season 01');
    fs.mkdirSync(s01Dir, { recursive: true });
    fs.writeFileSync(
      path.join(s01Dir, 'FX战士久留美 (2026) - S01E11.1080P.WEBRIP.HEVC.AAC.strm'),
      'http://127.0.0.1:3000/api/strm/play?pc=pcfx000000011\n',
      'utf8'
    );

    st = new CloudSubStore();
    st.cfg.pansou_url = '';
    st.cfg.mikan_enable = true;
    st.cfg.mikan_base_url = 'https://mikanani.me';
    st.cfg.mikan_max_results = 100;
    st.cfg.mikan_preferred_subgroups = 'LoliHouse';
    st.cfg.poll_max_offline_per_run = 12;
    st.cfg.poll_dedup_episode_per_run = true;
    st.cfg.auto_transfer = true;
    st.cfg.strm_enable = true;
    st.cfg.strm_dir = strmRoot;
    st.secrets.cookie115 = 'UID=1001_A1_1; CID=testcid; SEID=testseid';
    st.cfg.cdir_cid = '998877';
    st.cfg.library_root_cid = '112233';

    // Build 22 Mikan RSS items (E01..E11 for both LoliHouse & Studio GreenTea)
    const rssItemsXml: string[] = [];
    for (let ep = 1; ep <= 11; ep += 1) {
      const epStr = String(ep).padStart(2, '0');
      const loliHash = `11111111111111111111111111111111111111${epStr}`;
      const gtHash = `22222222222222222222222222222222222222${epStr}`;
      rssItemsXml.push(
        `<item><title>[Studio GreenTea] FX战士久留美 [${epStr}][1080p][HEVC]</title><link>https://mikanani.me/Home/Episode/${gtHash}</link><pubDate>Tue, 15 Dec 2026 10:${epStr}:00 GMT</pubDate></item>`,
        `<item><title>[LoliHouse] FX战士久留美 - ${epStr} [WebRip 1080p HEVC-10bit AAC ASSx2]</title><link>https://mikanani.me/Home/Episode/${loliHash}</link><pubDate>Tue, 15 Dec 2026 10:${epStr}:00 GMT</pubDate></item>`
      );
    }

    const fbPrimaryHash = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa01';
    const fbBackupHash = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb01';
    const submittedHashes: string[] = [];

    globalThis.fetch = (async (input: any, init?: any) => {
      const u = String(input);
      if (u.includes('mikanani.me/RSS/Search')) {
        if (u.includes(encodeURIComponent('故障回退测试番'))) {
          const fbXml = `<?xml version="1.0" encoding="utf-8"?><rss version="2.0"><channel><title>Mikan</title>
            <item><title>[LoliHouse] 故障回退测试番 - 01 [1080p][HEVC]</title><link>https://mikanani.me/Home/Episode/${fbPrimaryHash}</link><pubDate>Tue, 15 Dec 2026 12:00:00 GMT</pubDate></item>
            <item><title>[北宇治字幕组] 故障回退测试番 [01][1080p][HEVC]</title><link>https://mikanani.me/Home/Episode/${fbBackupHash}</link><pubDate>Tue, 15 Dec 2026 11:00:00 GMT</pubDate></item>
          </channel></rss>`;
          return new Response(fbXml, { status: 200, headers: { 'content-type': 'application/xml' } });
        }
        const xml = `<?xml version="1.0" encoding="utf-8"?><rss version="2.0"><channel><title>Mikan</title>${rssItemsXml.join('')}</channel></rss>`;
        return new Response(xml, { status: 200, headers: { 'content-type': 'application/xml' } });
      }
      if (u.includes('/web/lixian/?ct=lixian&ac=add_task_url')) {
        const bodyText = String(init?.body || '');
        const decoded = decodeURIComponent(bodyText);
        const hMatch = decoded.match(/btih:([0-9a-fA-F]{40})/i);
        const hash = hMatch ? hMatch[1].toLowerCase() : '';
        submittedHashes.push(hash);
        if (hash === fbPrimaryHash) {
          return new Response(
            JSON.stringify({ state: false, errcode: 10004, error_msg: '模拟最优字幕组磁力离线失败' }),
            { status: 200, headers: { 'content-type': 'application/json' } }
          );
        }
        return new Response(
          JSON.stringify({ state: true, info_hash: hash, name: `task_${hash.slice(-4)}.mkv` }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
    }) as typeof fetch;

    const subFx = st.addSubscription({
      tmdb_id: 311842,
      media_type: 'tv',
      title: 'FX战士久留美',
      alias: 'FX Senshi Kurumi-chan',
      year: '2026',
      genres: ['动画'],
      region: '日韩',
    });
    subFx.total_eps = 24;
    subFx.aired_eps = 11;
    subFx.have_eps = 1;
    subFx.missing_eps = 23;

    const pollRes = await st.pollSubscriptionReal(subFx.id);
    assert.equal(pollRes.ok, true);

    const fxTasks = st.offlineTasks.filter((t) => t.sub_id === subFx.id);
    assert.equal(fxTasks.length, 10, `Expected 10 episodes (E01-E10) submitted in one round, got ${fxTasks.length}`);
    assert.ok(
      fxTasks.every((t) => t.note.includes('[LoliHouse]')),
      'All 10 selected tasks must be from preferred subgroup LoliHouse'
    );
    assert.equal(
      fxTasks.some((t) => t.info_hash.endsWith('11')),
      false,
      'Owned E11 must NOT be submitted again'
    );

    // 3) Failure fallback: preferred LoliHouse fails 115 offline add -> backup subgroup automatically takes over
    const subFb = st.addSubscription({
      tmdb_id: 311999,
      media_type: 'tv',
      title: '故障回退测试番',
      year: '2026',
      genres: ['动画'],
      region: '日韩',
    });
    subFb.total_eps = 12;
    subFb.aired_eps = 1;
    subFb.have_eps = 0;
    subFb.missing_eps = 12;
    const fbRes = await st.pollSubscriptionReal(subFb.id);
    assert.equal(fbRes.ok, true);
    assert.ok(submittedHashes.includes(fbPrimaryHash), 'Preferred subgroup should be attempted first');
    assert.ok(submittedHashes.includes(fbBackupHash), 'Suboptimal backup subgroup should take over after primary fails');
    const fbTasks = st.offlineTasks.filter((t) => t.sub_id === subFb.id);
    assert.equal(fbTasks.length, 1);
    assert.equal(fbTasks[0].info_hash, fbBackupHash);
    assert.ok(fbTasks[0].note.includes('北宇治字幕组'));
  } finally {
    globalThis.fetch = origFetch;
    if (st) st.db?.close?.();
    if (prevDb === undefined) delete process.env.CLOUDSUB_DB; else process.env.CLOUDSUB_DB = prevDb;
    if (prevClean === undefined) delete process.env.CLOUDSUB_CLEAN_START; else process.env.CLOUDSUB_CLEAN_START = prevClean;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// Group 4: Mikan item limit expansion (100/200 no longer truncated at 60) + settings route clamping
test('FX-4: Mikan result cap expansion (100/200 no longer truncated at 60) & POST /api/settings validation/clamping', async () => {
  assert.equal(MIKAN_DEFAULT_MAX_RESULTS, 100);
  assert.equal(MIKAN_MAX_RESULTS_CAP, 200);

  const items105 = Array.from({ length: 105 }, (_, i) => {
    const hash = String(i + 1).padStart(40, 'a');
    return `<item><title>[LoliHouse] 长番测试 - ${String(i + 1).padStart(2, '0')} [1080p]</title><link>https://mikanani.me/Home/Episode/${hash}</link><pubDate>Tue, 15 Dec 2026 10:00:00 GMT</pubDate></item>`;
  }).join('');
  const xml105 = `<?xml version="1.0" encoding="utf-8"?><rss version="2.0"><channel><title>Mikan</title>${items105}</channel></rss>`;

  const res100 = parseMikanRssXml(xml105, '长番测试', 100);
  assert.equal(res100.length, 100, 'parseMikanRssXml(xml, kw, 100) must return 100 items without truncating at 60');
  const res200 = parseMikanRssXml(xml105, '长番测试', 200);
  assert.equal(res200.length, 105, 'parseMikanRssXml(xml, kw, 200) must return all 105 items');

  // Client-side form validation checks
  assert.equal(validateSettingsForm({ mikan_max_results: 100 }), null);
  assert.equal(validateSettingsForm({ mikan_max_results: 200 }), null);
  assert.notEqual(validateSettingsForm({ mikan_max_results: 201 }), null);
  assert.notEqual(validateSettingsForm({ mikan_max_results: 5 }), null);

  // Server-side POST /api/settings route persistence & clamping [10, 200]
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-fx4-settings-'));
  const dbPath = path.join(tmpDir, 'test.db');
  const prevDb = process.env.CLOUDSUB_DB;
  const prevClean = process.env.CLOUDSUB_CLEAN_START;
  let st: CloudSubStore | null = null;
  try {
    process.env.CLOUDSUB_DB = dbPath;
    process.env.CLOUDSUB_CLEAN_START = 'true';
    st = new CloudSubStore();

    const postHandlers = new Map<string, (req: any, res: any) => any>();
    const fakeApp: any = { get: () => {}, post: (r: string, h: any) => postHandlers.set(r, h) };
    registerSettingsRoutes(fakeApp, {
      store: st,
      authMiddleware: (_req: any, _res: any, next: () => void) => next(),
      withJobLock: async (_k: string, fn: () => any) => fn(),
      getRuntimeMeta: () => ({}),
      embyProxyManager: { getStatus: () => ({ running: false }), clearMediaCache: () => {} } as any,
      reconcileEmbyProxy: async () => {},
    } as any);
    const saveSettings = postHandlers.get('/api/settings');
    assert.ok(saveSettings);

    const invokeSave = async (body: Record<string, unknown>) => {
      let status = 200;
      let payload: any = null;
      await saveSettings(
        { body },
        {
          status(code: number) { status = code; return this; },
          json(p: any) { payload = p; return this; },
        }
      );
      return { status, payload };
    };

    const r100 = await invokeSave({ mikan_max_results: 100 });
    assert.equal(r100.status, 200);
    assert.equal(st.cfg.mikan_max_results, 100);

    const r200 = await invokeSave({ mikan_max_results: 200 });
    assert.equal(r200.status, 200);
    assert.equal(st.cfg.mikan_max_results, 200);

    const rOver = await invokeSave({ mikan_max_results: 999 });
    assert.equal(rOver.status, 200);
    assert.equal(st.cfg.mikan_max_results, 200, 'mikan_max_results above 200 must clamp to 200');

    const rUnder = await invokeSave({ mikan_max_results: 3 });
    assert.equal(rUnder.status, 200);
    assert.equal(st.cfg.mikan_max_results, 10, 'mikan_max_results below 10 must clamp to 10');
  } finally {
    if (st) st.db?.close?.();
    if (prevDb === undefined) delete process.env.CLOUDSUB_DB; else process.env.CLOUDSUB_DB = prevDb;
    if (prevClean === undefined) delete process.env.CLOUDSUB_CLEAN_START; else process.env.CLOUDSUB_CLEAN_START = prevClean;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// Group 5: Mikan bangumi discovery, subgroup HTML parsing, ID input sanitization & prefer/only RSS polling
test('FX-5: Mikan bangumi discovery, subgroup HTML parsing, ID validation & prefer/only RSS polling modes', async () => {
  // 1) Pure HTML parsers & ID sanitizer
  const searchHtml = `
    <ul class="list-inline an-ul">
      <li>
        <a href="/Home/Bangumi/4059" target="_blank">
          <span data-src="/images/Bangumi/202604/fx.jpg" class="b-lazy"></span>
          <div class="an-text" title="FX战士久留美">FX战士久留美</div>
        </a>
      </li>
      <li>
        <a href="/Home/Bangumi/4059" title="FX战士久留美">重复链接去重</a>
      </li>
      <li>
        <a href="/Home/Bangumi/4060" target="_blank">
          <div class="an-text" title="另一部番">另一部番</div>
        </a>
      </li>
    </ul>
  `;
  const bangumiList = parseMikanBangumiSearchHtml(searchHtml);
  assert.equal(bangumiList.length, 2);
  assert.equal(bangumiList[0].bangumiId, '4059');
  assert.equal(bangumiList[0].title, 'FX战士久留美');
  assert.equal(bangumiList[0].coverUrl, '/images/Bangumi/202604/fx.jpg');

  const bangumiPageHtml = `
    <html><head><title>Mikan Project - FX战士久留美</title></head><body>
      <p class="bangumi-title">FX战士久留美 <a class="mikan-rss" href="/RSS/Bangumi?bangumiId=4059">RSS</a></p>
      <ul>
        <li class="leftbar-item">
          <a class="subgroup-name" data-anchor="#611">北宇治字幕组</a>
          <span class="date">2026/06/20</span>
        </li>
        <li class="leftbar-item">
          <a class="subgroup-name" data-anchor="#370">LoliHouse</a>
          <span class="date">2026/06/21</span>
        </li>
      </ul>
      <div class="subgroup-text" id="611"><a href="/Home/PublishGroup/611">北宇治字幕组</a></div>
      <a href="/RSS/Bangumi?bangumiId=4059&amp;subgroupid=611">RSS</a>
      <a href="/RSS/Bangumi?bangumiId=4059&amp;subgroupid=370">RSS</a>
      <a href="/RSS/Bangumi?bangumiId=4059&amp;subgroupid=999">RSS</a>
    </body></html>
  `;
  const parsedSg = parseMikanBangumiSubgroupsHtml(bangumiPageHtml, '4059');
  assert.equal(parsedSg.title, 'FX战士久留美');
  assert.equal(parsedSg.subgroups.length, 3, 'Should deduplicate 611/370 and include fallback 999');
  assert.equal(parsedSg.subgroups.find((s) => s.id === '611')?.name, '北宇治字幕组');
  assert.equal(parsedSg.subgroups.find((s) => s.id === '370')?.name, 'LoliHouse');

  assert.equal(parseMikanBangumiIdInput('4059'), '4059');
  assert.equal(parseMikanBangumiIdInput('https://mikanani.me/Home/Bangumi/4059'), '4059');
  assert.equal(parseMikanBangumiIdInput('/RSS/Bangumi?bangumiId=4059&subgroupid=611'), '4059');
  assert.equal(parseMikanBangumiIdInput('https://evil.example/ssrf?url=http://169.254.169.254'), '');
  assert.equal(parseMikanBangumiIdInput('../etc/passwd'), '');
  assert.equal(parseMikanBangumiIdInput('not-a-number'), '');

  // Also verify fansub extraction & preferred subgroup matcher helpers
  assert.equal(extractFansubGroupFromTitle('[北宇治字幕组] FX战士久留美 [01][1080p]'), '北宇治字幕组');
  assert.equal(matchPreferredSubgroup('北宇治字幕组', '[北宇治字幕组] FX战士久留美 [01]', ['LoliHouse', '北宇治字幕组']).rank, 1);

  // 2) Poll integration: prefer vs only modes
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-fx5-subgroup-'));
  const dbPath = path.join(tmpDir, 'test.db');
  const prevDb = process.env.CLOUDSUB_DB;
  const prevClean = process.env.CLOUDSUB_CLEAN_START;
  const origFetch = globalThis.fetch;
  let st: CloudSubStore | null = null;
  try {
    process.env.CLOUDSUB_DB = dbPath;
    process.env.CLOUDSUB_CLEAN_START = 'true';
    clearMikanSearchCache();
    reset115RateLimitState();

    st = new CloudSubStore();
    st.cfg.pansou_url = '';
    st.cfg.mikan_enable = true;
    st.cfg.mikan_base_url = 'https://mikanani.me';
    st.cfg.auto_transfer = true;
    st.cfg.poll_max_offline_per_run = 12;
    st.cfg.poll_dedup_episode_per_run = true;
    st.secrets.cookie115 = 'UID=1001_A1_1; CID=testcid; SEID=testseid';
    st.cfg.cdir_cid = '998877';
    st.cfg.library_root_cid = '112233';

    const sg611E01Hash = '6110000000000000000000000000000000000001';
    const otherE01Hash = '3700000000000000000000000000000000000001';
    const otherE02Hash = '3700000000000000000000000000000000000002';
    const requestedUrls: string[] = [];

    globalThis.fetch = (async (input: any, init?: any) => {
      const u = String(input);
      if (u.includes('mikanani.me/')) {
        requestedUrls.push(u);
        if (u.includes('RSS/Bangumi?bangumiId=4059&subgroupid=611')) {
          const xml = `<?xml version="1.0" encoding="utf-8"?><rss version="2.0"><channel><title>Mikan 611</title>
            <item><title>[北宇治字幕组] FX战士久留美 [01][1080p][HEVC]</title><link>https://mikanani.me/Home/Episode/${sg611E01Hash}</link><pubDate>Tue, 15 Dec 2026 10:00:00 GMT</pubDate></item>
          </channel></rss>`;
          return new Response(xml, { status: 200, headers: { 'content-type': 'application/xml' } });
        }
        if (u.includes('RSS/Bangumi?bangumiId=4059') && !u.includes('subgroupid=')) {
          const xml = `<?xml version="1.0" encoding="utf-8"?><rss version="2.0"><channel><title>Mikan All</title>
            <item><title>[LoliHouse] FX战士久留美 - 01 [1080p][HEVC]</title><link>https://mikanani.me/Home/Episode/${otherE01Hash}</link><pubDate>Tue, 15 Dec 2026 11:00:00 GMT</pubDate></item>
            <item><title>[LoliHouse] FX战士久留美 - 02 [1080p][HEVC]</title><link>https://mikanani.me/Home/Episode/${otherE02Hash}</link><pubDate>Tue, 15 Dec 2026 11:05:00 GMT</pubDate></item>
          </channel></rss>`;
          return new Response(xml, { status: 200, headers: { 'content-type': 'application/xml' } });
        }
        return new Response('', { status: 404 });
      }
      if (u.includes('/web/lixian/?ct=lixian&ac=add_task_url')) {
        const decoded = decodeURIComponent(String(init?.body || ''));
        const hMatch = decoded.match(/btih:([0-9a-fA-F]{40})/i);
        const hash = hMatch ? hMatch[1].toLowerCase() : '';
        return new Response(
          JSON.stringify({ state: true, info_hash: hash, name: `sg_${hash.slice(-4)}.mkv` }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
    }) as typeof fetch;

    // Mode A: prefer (requests subgroup 611 + all-group fallback; E01 picks 611, E02 falls back to LoliHouse)
    const subPrefer = st.addSubscription({
      tmdb_id: 311842,
      media_type: 'tv',
      title: 'FX战士久留美',
      year: '2026',
      genres: ['动画'],
      region: '日韩',
    });
    subPrefer.total_eps = 12;
    subPrefer.aired_eps = 2;
    subPrefer.mikan_bangumi_id = '4059';
    subPrefer.mikan_subgroup_ids = '611';
    subPrefer.mikan_subgroup_names = '北宇治字幕组';
    subPrefer.mikan_subgroup_mode = 'prefer';
    const resPrefer = await st.pollSubscriptionReal(subPrefer.id);
    assert.equal(resPrefer.ok, true);
    assert.ok(
      requestedUrls.some((u) => u.includes('/RSS/Bangumi?bangumiId=4059&subgroupid=611')),
      'prefer mode must query subgroup 611 RSS'
    );
    assert.ok(
      requestedUrls.some((u) => u.endsWith('/RSS/Bangumi?bangumiId=4059')),
      'prefer mode must also query full bangumi RSS as fallback'
    );
    const preferTasks = st.offlineTasks.filter((t) => t.sub_id === subPrefer.id);
    assert.equal(preferTasks.length, 2, 'prefer mode must submit E01 (from 611) + E02 (fallback from LoliHouse)');
    assert.ok(preferTasks.some((t) => t.info_hash === sg611E01Hash), 'E01 must pick preferred subgroup 611');
    assert.ok(preferTasks.some((t) => t.info_hash === otherE02Hash), 'E02 missing in 611 must fall back to LoliHouse');
    assert.equal(preferTasks.some((t) => t.info_hash === otherE01Hash), false, 'LoliHouse E01 must be deduped in favor of 611');

    // Mode B: only (ONLY requests subgroup 611 RSS; never queries all-group RSS or /RSS/Search; only E01 queued)
    requestedUrls.length = 0;
    clearMikanSearchCache();
    st.offlineTasks = [];
    st.found = [];
    const subOnly = st.addSubscription({
      tmdb_id: 311843,
      media_type: 'tv',
      title: 'FX战士久留美',
      year: '2026',
      genres: ['动画'],
      region: '日韩',
    });
    subOnly.total_eps = 12;
    subOnly.aired_eps = 2;
    subOnly.mikan_bangumi_id = '4059';
    subOnly.mikan_subgroup_ids = '611';
    subOnly.mikan_subgroup_names = '北宇治字幕组';
    subOnly.mikan_subgroup_mode = 'only';
    const resOnly = await st.pollSubscriptionReal(subOnly.id);
    assert.equal(resOnly.ok, true);
    assert.deepEqual(
      requestedUrls,
      ['https://mikanani.me/RSS/Bangumi?bangumiId=4059&subgroupid=611'],
      'only mode must strictly fetch ONLY subgroupid=611 RSS'
    );
    const onlyTasks = st.offlineTasks.filter((t) => t.sub_id === subOnly.id);
    assert.equal(onlyTasks.length, 1);
    assert.equal(onlyTasks[0].info_hash, sg611E01Hash);
  } finally {
    globalThis.fetch = origFetch;
    if (st) st.db?.close?.();
    if (prevDb === undefined) delete process.env.CLOUDSUB_DB; else process.env.CLOUDSUB_DB = prevDb;
    if (prevClean === undefined) delete process.env.CLOUDSUB_CLEAN_START; else process.env.CLOUDSUB_CLEAN_START = prevClean;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// Group 6: Found source field (mikan/pansou/manual), retryOfflineTaskReal preserving pansou & legacy source backfill
test('FX-6: FoundRecord.source persistence (mikan/pansou/manual), retryOfflineTaskReal preserving pansou & GET /api/found backfill', async () => {
  // 1) Pure resolveFoundRecordSource checks
  assert.equal(resolveFoundRecordSource({ source: 'mikan', url: 'magnet:?xt=urn:btih:1111', msg: '' }), 'mikan');
  assert.equal(resolveFoundRecordSource({ source: 'pansou', url: 'magnet:?xt=urn:btih:1111', msg: '' }), 'pansou');
  assert.equal(resolveFoundRecordSource({ source: 'manual', url: 'magnet:?xt=urn:btih:1111', msg: '' }), 'manual');
  assert.equal(resolveFoundRecordSource({ url: 'https://115cdn.com/s/sw123', msg: '' }), 'pansou');
  assert.equal(
    resolveFoundRecordSource({ url: 'magnet:?xt=urn:btih:1111111111111111111111111111111111111111', msg: '已提交 115 云下载' }),
    'unknown_magnet',
    'Historical magnet without explicit source or vendor keyword must return unknown_magnet, NEVER mikan'
  );

  // 2) Full store + SQLite + retryOfflineTaskReal + GET /api/found route checks
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-fx6-found-src-'));
  const dbPath = path.join(tmpDir, 'test.db');
  const prevDb = process.env.CLOUDSUB_DB;
  const prevClean = process.env.CLOUDSUB_CLEAN_START;
  const origFetch = globalThis.fetch;
  let st: CloudSubStore | null = null;
  try {
    process.env.CLOUDSUB_DB = dbPath;
    process.env.CLOUDSUB_CLEAN_START = 'true';
    reset115RateLimitState();

    st = new CloudSubStore();
    st.secrets.cookie115 = 'UID=1001_A1_1; CID=testcid; SEID=testseid';
    st.cfg.cdir_cid = '998877';
    st.cfg.library_root_cid = '112233';

    const mikanHash = '1212121212121212121212121212121212121212';
    const pansouHash = '3434343434343434343434343434343434343434';
    const manualHash = '5656565656565656565656565656565656565656';
    const legacyBackfillHash = '7878787878787878787878787878787878787878';
    const legacyOrphanHash = '9090909090909090909090909090909090909090';

    globalThis.fetch = (async (input: any, init?: any) => {
      const u = String(input);
      if (u.includes('/web/lixian/?ct=lixian&ac=add_task_url')) {
        const decoded = decodeURIComponent(String(init?.body || ''));
        const hMatch = decoded.match(/btih:([0-9a-fA-F]{40})/i);
        const hash = hMatch ? hMatch[1].toLowerCase() : '';
        return new Response(
          JSON.stringify({ state: true, info_hash: hash, name: `video_${hash.slice(0, 6)}.mkv` }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
    }) as typeof fetch;

    const sub = st.addSubscription({
      tmdb_id: 311842,
      media_type: 'tv',
      title: 'FX战士久留美',
      year: '2026',
      genres: ['动画'],
      region: '日韩',
    });

    await st.executeTransferReal({
      subId: sub.id,
      tmdbId: sub.tmdb_id,
      mediaType: 'tv',
      subTitle: sub.title,
      cloud: '115',
      source: 'mikan',
      url: `magnet:?xt=urn:btih:${mikanHash}`,
      pw: '',
      note: '[LoliHouse] FX战士久留美 - 01 [1080p]',
      score: 0.9,
    });
    await st.executeTransferReal({
      subId: sub.id,
      tmdbId: sub.tmdb_id,
      mediaType: 'tv',
      subTitle: sub.title,
      cloud: '115',
      source: 'pansou',
      url: `magnet:?xt=urn:btih:${pansouHash}`,
      pw: '',
      note: 'FX战士久留美 S01E02 1080p PanSou磁力',
      score: 0.9,
    });
    await st.executeTransferReal({
      subId: sub.id,
      tmdbId: sub.tmdb_id,
      mediaType: 'tv',
      subTitle: sub.title,
      cloud: '115',
      // source omitted -> manual
      url: `magnet:?xt=urn:btih:${manualHash}`,
      pw: '',
      note: 'FX战士久留美 S01E03 手动提交磁力',
      score: 0.9,
    });

    assert.equal(st.found.find((f) => f.url.includes(mikanHash))?.source, 'mikan');
    assert.equal(st.found.find((f) => f.url.includes(pansouHash))?.source, 'pansou');
    assert.equal(st.found.find((f) => f.url.includes(manualHash))?.source, 'manual');

    // Verify SQLite persistence round-trip
    st.flushPersist();
    const checkDb = new CloudSubDatabase(dbPath);
    const snap = checkDb.loadSnapshot();
    assert.equal(snap.found?.find((f) => f.url.includes(mikanHash))?.source, 'mikan');
    assert.equal(snap.found?.find((f) => f.url.includes(pansouHash))?.source, 'pansou');
    assert.equal(snap.found?.find((f) => f.url.includes(manualHash))?.source, 'manual');
    checkDb.close();

    // Retry failed PanSou offline task -> must keep source === 'pansou'
    const psTask = st.offlineTasks.find((t) => t.info_hash === pansouHash)!;
    assert.ok(psTask);
    assert.equal(psTask.source, 'pansou');
    psTask.status = 'failed';
    const retryRes = await st.retryOfflineTaskReal(psTask.id);
    assert.equal(retryRes.ok, true);
    assert.equal(retryRes.task?.source, 'pansou', 'retryOfflineTaskReal must preserve pansou source');
    const retriedFound = st.found.find((f) => f.url.includes(pansouHash));
    assert.equal(retriedFound?.source, 'pansou');

    // GET /api/found live backfill for legacy magnet records missing source
    st.offlineTasks.push({
      id: 9901,
      sub_id: sub.id,
      tmdb_id: sub.tmdb_id,
      media_type: 'tv',
      sub_title: sub.title,
      info_hash: legacyBackfillHash,
      magnet: `magnet:?xt=urn:btih:${legacyBackfillHash}`,
      note: '历史 PanSou 磁力',
      source: 'pansou',
      target_cid: '998877',
      status: 'archived',
      percent: 100,
      msg: '已归档',
      created_at: 1700000000,
      updated_at: 1700000000,
      last_checked_at: 1700000000,
    });
    st.found.unshift(
      {
        id: 8801,
        sub_id: sub.id,
        sub_title: sub.title,
        cloud: '115',
        // source intentionally omitted (legacy row)
        url: `magnet:?xt=urn:btih:${legacyBackfillHash}`,
        pw: '',
        note: '历史 PanSou 磁力',
        score: 0.9,
        matched: true,
        transferred: true,
        msg: '已提交 115 云下载',
        created_at: 1700000001,
        updated_at: 1700000001,
      },
      {
        id: 8802,
        sub_id: sub.id,
        sub_title: sub.title,
        cloud: '115',
        // source intentionally omitted and no matching offlineTask
        url: `magnet:?xt=urn:btih:${legacyOrphanHash}`,
        pw: '',
        note: '无关联旧磁力',
        score: 0.9,
        matched: true,
        transferred: true,
        msg: '已提交 115 云下载',
        created_at: 1700000002,
        updated_at: 1700000002,
      }
    );

    const getHandlers = new Map<string, (req: any, res: any) => any>();
    const fakeApp: any = { get: (r: string, h: any) => getHandlers.set(r, h), post: () => {} };
    registerPendingRoutes(fakeApp, {
      store: st,
      authMiddleware: (_req: any, _res: any, next: () => void) => next(),
      withJobLock: async (_k: string, fn: () => any) => fn(),
      getRuntimeMeta: () => ({}),
    } as any);
    const getFound = getHandlers.get('/api/found');
    assert.ok(getFound);

    let foundPayload: any = null;
    await getFound({ query: { limit: '50', offset: '0' } }, { json(p: any) { foundPayload = p; return this; } });
    const rowBackfilled = foundPayload.items.find((r: any) => r.id === 8801);
    const rowOrphan = foundPayload.items.find((r: any) => r.id === 8802);
    assert.equal(rowBackfilled?.source, 'pansou', 'GET /api/found must backfill legacy magnet source from offlineTasks');
    assert.equal(rowOrphan?.source, undefined, 'Orphan legacy magnet without offlineTask must NOT be fabricated as mikan');
    assert.equal(resolveFoundRecordSource(rowOrphan), 'unknown_magnet');
  } finally {
    globalThis.fetch = origFetch;
    if (st) st.db?.close?.();
    if (prevDb === undefined) delete process.env.CLOUDSUB_DB; else process.env.CLOUDSUB_DB = prevDb;
    if (prevClean === undefined) delete process.env.CLOUDSUB_CLEAN_START; else process.env.CLOUDSUB_CLEAN_START = prevClean;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// Group 7: SQLite legacy schema auto-migration + backup export/restore compatibility
test('FX-7: SQLite legacy schema auto-migration (missing subs.mikan_* & found.source) and backup round-trip', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-fx7-migrate-'));
  const dbPath = path.join(tmpDir, 'legacy.db');
  const prevDb = process.env.CLOUDSUB_DB;
  const prevClean = process.env.CLOUDSUB_CLEAN_START;
  let st: CloudSubStore | null = null;
  try {
    // 1) Construct a legacy SQLite DB missing subs.mikan_* and found.source
    const rawDb = new DatabaseSync(dbPath);
    rawDb.exec(`
      CREATE TABLE kv (k TEXT PRIMARY KEY, v TEXT NOT NULL);
      CREATE TABLE subs (
        id INTEGER PRIMARY KEY,
        tmdb_id INTEGER NOT NULL DEFAULT 0,
        media_type TEXT NOT NULL DEFAULT 'tv',
        title TEXT NOT NULL,
        official TEXT NOT NULL DEFAULT '',
        year TEXT NOT NULL DEFAULT '',
        poster TEXT NOT NULL DEFAULT '',
        overview TEXT NOT NULL DEFAULT '',
        genres_json TEXT NOT NULL DEFAULT '[]',
        region TEXT NOT NULL DEFAULT '其他',
        category_override TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'active',
        state TEXT NOT NULL DEFAULT 'tracking',
        state_detail TEXT NOT NULL DEFAULT '',
        alias TEXT NOT NULL DEFAULT '',
        include_words TEXT NOT NULL DEFAULT '',
        exclude_words TEXT NOT NULL DEFAULT '',
        year_strict INTEGER NOT NULL DEFAULT 0,
        total_eps INTEGER NOT NULL DEFAULT 1,
        aired_eps INTEGER NOT NULL DEFAULT -1,
        have_eps INTEGER NOT NULL DEFAULT 0,
        missing_eps INTEGER NOT NULL DEFAULT 1,
        special_eps INTEGER NOT NULL DEFAULT 0,
        extra_json TEXT NOT NULL DEFAULT '[]',
        season_map_json TEXT NOT NULL DEFAULT '[]',
        py TEXT NOT NULL DEFAULT '',
        pyi TEXT NOT NULL DEFAULT '',
        sub_source TEXT NOT NULL DEFAULT 'manual',
        created_at INTEGER NOT NULL DEFAULT 0,
        last_poll_at INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE found (
        id INTEGER PRIMARY KEY,
        sub_id INTEGER NOT NULL DEFAULT 0,
        sub_title TEXT NOT NULL DEFAULT '',
        cloud TEXT NOT NULL DEFAULT '115',
        url TEXT NOT NULL,
        pw TEXT NOT NULL DEFAULT '',
        note TEXT NOT NULL DEFAULT '',
        score REAL NOT NULL DEFAULT 0,
        matched INTEGER NOT NULL DEFAULT 0,
        transferred INTEGER NOT NULL DEFAULT 0,
        msg TEXT NOT NULL DEFAULT '',
        archive_path TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL DEFAULT 0
      );
    `);
    rawDb.prepare('INSERT INTO kv(k, v) VALUES(?, ?)').run('initialized_v2', 'true');
    rawDb.prepare('INSERT INTO kv(k, v) VALUES(?, ?)').run('cfg', JSON.stringify({ mikan_max_results: 20 }));
    rawDb
      .prepare(
        'INSERT INTO subs(id, tmdb_id, media_type, title, official, year, genres_json, region, total_eps, have_eps, missing_eps, created_at) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
      )
      .run(114, 311842, 'tv', 'FX战士久留美', 'FX战士久留美', '2026', '["动画"]', '日韩', 24, 1, 23, 1700000000);
    rawDb
      .prepare(
        'INSERT INTO found(id, sub_id, sub_title, cloud, url, note, score, matched, transferred, msg, created_at, updated_at) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
      )
      .run(
        1,
        114,
        'FX战士久留美',
        '115',
        'magnet:?xt=urn:btih:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
        '旧库磁力记录',
        0.9,
        1,
        1,
        '已提交 115 云下载',
        1700000000,
        1700000000
      );
    rawDb.close();

    // 2) Re-open via CloudSubDatabase and verify automatic ALTER TABLE migration
    const migratedDb = new CloudSubDatabase(dbPath);
    const snap1 = migratedDb.loadSnapshot();
    assert.equal(snap1.subs?.length, 1);
    assert.equal(snap1.subs?.[0].id, 114);
    assert.equal(snap1.subs?.[0].title, 'FX战士久留美');
    assert.equal(snap1.found?.length, 1);
    assert.equal(snap1.found?.[0].source, undefined, 'Legacy empty found.source column should deserialize as undefined');

    // Verify new columns exist and persist values across reopen
    const updatedSub: Subscription = {
      ...snap1.subs![0],
      mikan_bangumi_id: '4059',
      mikan_bangumi_title: 'FX战士久留美',
      mikan_subgroup_ids: '611,370',
      mikan_subgroup_names: '北宇治字幕组,LoliHouse',
      mikan_subgroup_mode: 'only',
    };
    migratedDb.saveAll({
      cfg: snap1.cfg || {},
      secrets: {},
      wordsReplaceText: '',
      subs: [updatedSub],
      found: [{ ...snap1.found![0], source: 'pansou' }],
      pending: [],
      suspects: [],
      library: [],
      ingested: [],
      archiveLedger: [],
      instantTasks: [],
      offlineTasks: [],
      logs: [],
      jobs: [],
    });
    migratedDb.close();

    const reopenedDb = new CloudSubDatabase(dbPath);
    const snap2 = reopenedDb.loadSnapshot();
    assert.equal(snap2.subs?.[0].mikan_bangumi_id, '4059');
    assert.equal(snap2.subs?.[0].mikan_bangumi_title, 'FX战士久留美');
    assert.equal(snap2.subs?.[0].mikan_subgroup_ids, '611,370');
    assert.equal(snap2.subs?.[0].mikan_subgroup_names, '北宇治字幕组,LoliHouse');
    assert.equal(snap2.subs?.[0].mikan_subgroup_mode, 'only');
    assert.equal(snap2.found?.[0].source, 'pansou');
    reopenedDb.close();

    // 3) Store load + backup export/restore compatibility
    process.env.CLOUDSUB_DB = dbPath;
    delete process.env.CLOUDSUB_CLEAN_START;
    st = new CloudSubStore();
    assert.equal(st.subs.length, 1);
    assert.equal(st.subs[0].mikan_bangumi_id, '4059');
    assert.equal(st.cfg.poll_max_offline_per_run, 12, 'Missing new cfg keys must fall back to defaults');
    assert.equal(st.cfg.poll_max_shares_per_run, 2);
    assert.equal(st.cfg.poll_max_pending_per_run, 2);
    assert.equal(st.cfg.poll_dedup_episode_per_run, true);

    st.cfg.poll_max_offline_per_run = 16;
    st.cfg.poll_max_shares_per_run = 4;
    st.cfg.poll_max_pending_per_run = 5;
    st.cfg.poll_dedup_episode_per_run = false;
    st.cfg.mikan_preferred_subgroups = '北宇治字幕组,LoliHouse';
    const exported = st.exportBackup();

    // Reset in-memory values and restore from exported backup
    st.cfg.poll_max_offline_per_run = 12;
    st.cfg.poll_max_shares_per_run = 2;
    st.cfg.poll_max_pending_per_run = 2;
    st.cfg.poll_dedup_episode_per_run = true;
    st.cfg.mikan_preferred_subgroups = '';
    st.subs = [];

    const restored = st.restoreBackup(exported);
    assert.equal(restored.ok, true);
    assert.equal(restored.restoredSubs, 1);
    assert.equal(st.cfg.poll_max_offline_per_run, 16);
    assert.equal(st.cfg.poll_max_shares_per_run, 4);
    assert.equal(st.cfg.poll_max_pending_per_run, 5);
    assert.equal(st.cfg.poll_dedup_episode_per_run, false);
    assert.equal(st.cfg.mikan_preferred_subgroups, '北宇治字幕组,LoliHouse');
    assert.equal(st.subs[0].mikan_bangumi_id, '4059');
    assert.equal(st.subs[0].mikan_subgroup_ids, '611,370');
    assert.equal(st.subs[0].mikan_subgroup_mode, 'only');
  } finally {
    if (st) st.db?.close?.();
    if (prevDb === undefined) delete process.env.CLOUDSUB_DB; else process.env.CLOUDSUB_DB = prevDb;
    if (prevClean === undefined) delete process.env.CLOUDSUB_CLEAN_START; else process.env.CLOUDSUB_CLEAN_START = prevClean;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('FX-8: 115 offline dead-link removal (>60s timeout / status=-1 / missing), task_del call, log & immediate same-ep subgroup fallback', async () => {
  // 1) Pure delete response parser checks
  assert.equal(parse115OfflineDeleteResponse({ state: true, errtype: 'suc', errcode: 0 }).ok, true);
  assert.equal(parse115OfflineDeleteResponse({ state: false, errcode: 99, error_msg: '请重新登录' }).ok, false);
  assert.equal(parse115OfflineDeleteResponse(null).ok, false);

  // 2) Pure reconcileOfflineTaskWithRemote 60s dead-link rules
  const baseTask: OfflineDownloadTask = {
    id: 1,
    sub_id: 10,
    sub_title: '测试新番',
    source: 'mikan' as const,
    magnet: 'magnet:?xt=urn:btih:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    info_hash: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    note: '[GroupA] 测试新番 - 05 [1080P]',
    target_cid: '998877',
    status: 'submitted' as const,
    percent: 0,
    msg: 'submitted',
    created_at: 1_700_000_000,
    updated_at: 1_700_000_000,
    last_checked_at: 0,
  };

  // Exactly 60s -> still downloading (not > 60s)
  const t60 = { ...baseTask };
  const r60 = reconcileOfflineTaskWithRemote(
    t60,
    {
      infoHash: baseTask.info_hash,
      name: baseTask.note,
      size: 100,
      status: 1,
      percentDone: 45,
      fileId: '',
      deleteFileId: '',
      wpPathId: '998877',
      addTime: 1_700_000_000,
      lastUpdate: 1_700_000_060,
      url: baseTask.magnet,
    },
    1_700_000_060
  );
  assert.equal(t60.status, 'downloading');
  assert.equal(r60.shouldDeleteRemote, false);

  // 61s and still <100% -> dead link!
  const t61 = { ...baseTask };
  const r61 = reconcileOfflineTaskWithRemote(
    t61,
    {
      infoHash: baseTask.info_hash,
      name: baseTask.note,
      size: 100,
      status: 1,
      percentDone: 45,
      fileId: '',
      deleteFileId: '',
      wpPathId: '998877',
      addTime: 1_700_000_000,
      lastUpdate: 1_700_000_061,
      url: baseTask.magnet,
    },
    1_700_000_061
  );
  assert.equal(t61.status, 'failed');
  assert.equal(r61.newlyFailed, true);
  assert.equal(r61.shouldDeleteRemote, true);
  assert.ok(t61.dead_removed_at === 1_700_000_061);

  // 61s and missing from 115 task_lists -> dead link!
  const tMiss = { ...baseTask };
  const rMiss = reconcileOfflineTaskWithRemote(tMiss, undefined, 1_700_000_061);
  assert.equal(tMiss.status, 'failed');
  assert.equal(rMiss.newlyFailed, true);
  assert.equal(rMiss.shouldDeleteRemote, true);

  // 90s but completed (status=2 / percentDone=100) -> completed, NOT dead!
  const tDone = { ...baseTask };
  const rDone = reconcileOfflineTaskWithRemote(
    tDone,
    {
      infoHash: baseTask.info_hash,
      name: baseTask.note,
      size: 500,
      status: 2,
      percentDone: 100,
      fileId: 'fid_ok',
      deleteFileId: '',
      wpPathId: '998877',
      addTime: 1_700_000_000,
      lastUpdate: 1_700_000_090,
      url: baseTask.magnet,
    },
    1_700_000_090
  );
  assert.equal(tDone.status, 'completed');
  assert.equal(rDone.newlyCompleted, true);
  assert.equal(rDone.shouldDeleteRemote, false);

  // status=-1 at 10s -> immediately failed + shouldDeleteRemote
  const tErr = { ...baseTask };
  const rErr = reconcileOfflineTaskWithRemote(
    tErr,
    {
      infoHash: baseTask.info_hash,
      name: baseTask.note,
      size: 0,
      status: -1,
      percentDone: 0,
      fileId: '',
      deleteFileId: '',
      wpPathId: '998877',
      addTime: 1_700_000_000,
      lastUpdate: 1_700_000_010,
      url: baseTask.magnet,
    },
    1_700_000_010
  );
  assert.equal(tErr.status, 'failed');
  assert.equal(rErr.newlyFailed, true);
  assert.equal(rErr.shouldDeleteRemote, true);

  // 3) Full mocked store E2E: pollSubscriptionReal -> dead-link timeout -> task_del -> immediate fallback to GroupB
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-fx8-deadlink-'));
  const dbPath = path.join(tmpDir, 'test.db');
  const prevDb = process.env.CLOUDSUB_DB;
  const prevClean = process.env.CLOUDSUB_CLEAN_START;
  const origFetch = globalThis.fetch;
  let st: CloudSubStore | null = null;
  try {
    process.env.CLOUDSUB_DB = dbPath;
    process.env.CLOUDSUB_CLEAN_START = 'true';
    reset115RateLimitState();

    st = new CloudSubStore();
    st.secrets.cookie115 = 'UID=9001_A1_1; CID=cid1; SEID=seid1';
    st.cfg.cdir_cid = '998877';
    st.cfg.library_root_cid = '112233';
    st.cfg.pansou_url = 'http://mock-pansou.local';
    st.cfg.mikan_enable = false;
    st.cfg.auto_transfer = true;
    st.cfg.min_score = 0.7;
    st.cfg.offline_dead_timeout_sec = 60;

    const hashA = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
    const hashB = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
    const hashNeg = 'cccccccccccccccccccccccccccccccccccccccc';
    const addedHashes: string[] = [];
    const deletedPayloads: Array<{ body: string; cookie: string; referer: string }> = [];

    globalThis.fetch = (async (input: any, init?: any) => {
      const u = String(input);
      if (u.includes('mock-pansou.local/api/search')) {
        return new Response(
          JSON.stringify({
            data: {
              merged_by_type: {
                magnet: [
                  {
                    url: `magnet:?xt=urn:btih:${hashA}`,
                    note: '[LoliHouse] 葬送的芙莉莲 - 05 [WebRip 2160p HEVC 10bit 简繁内封]',
                    datetime: '2026-05-01 12:00:00',
                  },
                  {
                    url: `magnet:?xt=urn:btih:${hashB}`,
                    note: '[ANi] 葬送的芙莉莲 - 05 [1080P][Baha][WEB-DL][AAC AVC][CHT]',
                    datetime: '2026-05-01 11:00:00',
                  },
                ],
              },
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (u.includes('ct=offline&ac=space')) {
        return new Response(JSON.stringify({ state: true, sign: 's1', time: 1700000100, uid: '9001' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (u.includes('/web/lixian/?ct=lixian&ac=add_task_url')) {
        const decoded = decodeURIComponent(String(init?.body || ''));
        const m = decoded.match(/btih:([0-9a-f]{40})/i);
        const h = m ? m[1].toLowerCase() : '';
        addedHashes.push(h);
        return new Response(JSON.stringify({ state: true, info_hash: h, name: `ep05_${h.slice(0, 6)}.mkv` }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (u.includes('/web/lixian/?ct=lixian&ac=task_lists')) {
        return new Response(
          JSON.stringify({
            state: true,
            count: 2,
            page_count: 1,
            tasks: [
              { info_hash: hashA, name: 'ep05_aaaaaa.mkv', status: 1, percentDone: 15, size: 1000 },
              { info_hash: hashNeg, name: 'ep04_cccccc.mkv', status: -1, percentDone: 0, size: 0 },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (u.includes('/web/lixian/?ct=lixian&ac=task_del')) {
        const hdrs = init?.headers || {};
        deletedPayloads.push({
          body: String(init?.body || ''),
          cookie: String(hdrs.Cookie || ''),
          referer: String(hdrs.Referer || ''),
        });
        return new Response(JSON.stringify({ state: true, errtype: 'suc', errcode: 0 }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
    }) as typeof fetch;

    const sub = st.addSubscription({
      tmdb_id: 209867,
      media_type: 'tv',
      title: '葬送的芙莉莲',
      year: '2023',
      genres: ['动画'],
      region: '日韩',
    });
    sub.total_eps = 28;
    sub.have_eps = 0;

    // Poll picks GroupA (4K) as winner and attaches GroupB (1080P) as fallback
    await st.pollSubscriptionReal(sub.id);
    assert.deepEqual(addedHashes, [hashA], 'initial poll must submit only winning GroupA for EP05');
    const taskA = st.offlineTasks.find((t) => t.info_hash === hashA)!;
    assert.ok(taskA);
    assert.equal(taskA.fallback_candidates?.length, 1, 'GroupB must be attached as same-episode fallback');

    // Also add a status=-1 task to confirm it gets deleted on 115 too
    st.offlineTasks.push({
      id: 99,
      sub_id: sub.id,
      tmdb_id: sub.tmdb_id,
      media_type: 'tv',
      sub_title: sub.title,
      source: 'pansou',
      magnet: `magnet:?xt=urn:btih:${hashNeg}`,
      info_hash: hashNeg,
      note: '[BadGroup] 葬送的芙莉莲 - 04 [1080P]',
      target_cid: '998877',
      status: 'submitted',
      percent: 0,
      msg: 'submitted',
      created_at: taskA.created_at,
      updated_at: taskA.created_at,
      last_checked_at: 0,
    });

    // Advance clock +65s -> hashA times out (>60s) & hashNeg has status=-1 -> both deleted on 115, GroupB retried immediately!
    const pollRes = await st.pollOfflineTasksReal({
      triggerArchive: false,
      nowSecOverride: taskA.created_at + 65,
    });
    assert.equal(pollRes.ok, true);
    assert.equal(pollRes.deadRemoved, 2, 'both timed-out hashA and status=-1 hashNeg must be dead-removed');
    assert.equal(pollRes.fallbackRetried, 1, 'GroupB fallback must be retried immediately');
    assert.equal(deletedPayloads.length, 1, 'batch task_del must be invoked');
    const delBody = decodeURIComponent(deletedPayloads[0].body);
    assert.ok(delBody.includes(`hash[0]=${hashA}`) || delBody.includes(`hash[1]=${hashA}`), 'task_del must include hashA');
    assert.ok(delBody.includes(`hash[0]=${hashNeg}`) || delBody.includes(`hash[1]=${hashNeg}`), 'task_del must include status=-1 hashNeg');
    assert.equal(deletedPayloads[0].cookie, st.secrets.cookie115);
    assert.equal(deletedPayloads[0].referer, 'https://115.com/');

    assert.equal(taskA.status, 'failed');
    assert.ok(st.logs.some((l) => l.stage === '死链移除' && l.msg.includes(hashA.slice(0, 12))), 'must log 死链移除');
    assert.equal(st.isDeadMagnetHash(hashA, taskA.created_at + 65), true, 'hashA must be persisted in dead blacklist');
    assert.equal(st.isDeadMagnetHash(hashNeg, taskA.created_at + 65), true, 'hashNeg must be persisted in dead blacklist');
    assert.deepEqual(addedHashes, [hashA, hashB], 'GroupB must be submitted right after GroupA removal');
    const taskB = st.offlineTasks.find((t) => t.info_hash === hashB);
    assert.equal(taskB?.status, 'submitted');
  } finally {
    globalThis.fetch = origFetch;
    if (st) st.db?.close?.();
    if (prevDb === undefined) delete process.env.CLOUDSUB_DB; else process.env.CLOUDSUB_DB = prevDb;
    if (prevClean === undefined) delete process.env.CLOUDSUB_CLEAN_START; else process.env.CLOUDSUB_CLEAN_START = prevClean;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('FX-9: Dead-magnet SQLite blacklist persistence (TTL), auto-poll/pending exclusion (without blocking other groups) & manual retry override', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-fx9-deadlist-'));
  const dbPath = path.join(tmpDir, 'test.db');
  const prevDb = process.env.CLOUDSUB_DB;
  const prevClean = process.env.CLOUDSUB_CLEAN_START;
  const origFetch = globalThis.fetch;
  let st1: CloudSubStore | null = null;
  let st2: CloudSubStore | null = null;
  try {
    process.env.CLOUDSUB_DB = dbPath;
    process.env.CLOUDSUB_CLEAN_START = 'true';
    reset115RateLimitState();

    const deadHash = '1111111111111111111111111111111111111111';
    const expiredHash = '2222222222222222222222222222222222222222';
    const aliveHash = '3333333333333333333333333333333333333333';

    st1 = new CloudSubStore();
    st1.secrets.cookie115 = 'UID=9002_A1_1; CID=cid2; SEID=seid2';
    st1.cfg.cdir_cid = '998877';
    st1.cfg.library_root_cid = '112233';
    st1.cfg.pansou_url = 'http://mock-pansou.local';
    st1.cfg.mikan_enable = false;
    st1.cfg.auto_transfer = true;
    st1.cfg.min_score = 0.7;

    const sub = st1.addSubscription({
      tmdb_id: 209867,
      media_type: 'tv',
      title: '葬送的芙莉莲',
      year: '2023',
      genres: ['动画'],
      region: '日韩',
    });
    sub.total_eps = 28;

    // Place a waiting pending item with deadHash -> recordDeadMagnetHash must mark it dead_link
    st1.pending.unshift({
      id: 501,
      sub_id: sub.id,
      tmdb_id: sub.tmdb_id,
      media_type: 'tv',
      title: sub.title,
      year: '2023',
      poster: '',
      cloud: '115',
      source: 'pansou',
      url: `magnet:?xt=urn:btih:${deadHash}`,
      pw: '',
      note: '[DeadGroup] 葬送的芙莉莲 - 06 [1080P]',
      score: 0.65,
      reason: '分数擦边',
      ai_verdict: '待核验',
      state: 'wait',
      created_at: 1_700_000_000,
    });

    const nowTs = Math.floor(Date.now() / 1000);
    st1.recordDeadMagnetHash({
      infoHash: deadHash,
      reason: '超过 60 秒未完成',
      subId: sub.id,
      note: '[DeadGroup] 葬送的芙莉莲 - 06 [1080P]',
      ttlDays: 30,
      nowEpochSec: nowTs,
    });
    assert.equal(st1.pending[0].state, 'ignored', 'waiting pending with deadHash must be auto-ignored');
    assert.equal(st1.pending[0].reviewed_by, 'dead_link');

    // Insert an already-expired dead hash directly to verify TTL pruning
    st1.db.upsertDeadMagnetHash({
      info_hash: expiredHash,
      reason: 'old',
      sub_id: sub.id,
      note: 'old',
      created_at: nowTs - 40 * 86400,
      expires_at: nowTs - 10,
    });
    assert.equal(st1.isDeadMagnetHash(expiredHash, nowTs), false, 'expired dead hash must not be active');
    assert.equal(st1.db.pruneExpiredDeadMagnetHashes(nowTs), 1, 'expired dead hash must be pruned');

    // Clear offlineTasks & found, flush & reopen fresh CloudSubStore to prove SQLite persistence across restarts
    st1.offlineTasks = [];
    st1.found = [];
    st1.flushPersist();
    st1.db.close();
    st1 = null;

    delete process.env.CLOUDSUB_CLEAN_START;
    st2 = new CloudSubStore();
    assert.equal(st2.isDeadMagnetHash(deadHash), true, 'deadHash must persist across restarts');

    const submittedHashes: string[] = [];
    globalThis.fetch = (async (input: any, init?: any) => {
      const u = String(input);
      if (u.includes('mock-pansou.local/api/search')) {
        return new Response(
          JSON.stringify({
            data: {
              merged_by_type: {
                magnet: [
                  {
                    url: `magnet:?xt=urn:btih:${deadHash}`,
                    note: '[DeadGroup] 葬送的芙莉莲 - 06 [2160P][4K]',
                    datetime: '2026-05-02 12:00:00',
                  },
                  {
                    url: `magnet:?xt=urn:btih:${aliveHash}`,
                    note: '[AliveGroup] 葬送的芙莉莲 - 06 [1080P][WEB-DL]',
                    datetime: '2026-05-02 11:00:00',
                  },
                ],
              },
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (u.includes('ct=offline&ac=space')) {
        return new Response(JSON.stringify({ state: true, sign: 's2', time: 1700000200, uid: '9002' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (u.includes('/web/lixian/?ct=lixian&ac=add_task_url')) {
        const decoded = decodeURIComponent(String(init?.body || ''));
        const m = decoded.match(/btih:([0-9a-f]{40})/i);
        const h = m ? m[1].toLowerCase() : '';
        submittedHashes.push(h);
        return new Response(JSON.stringify({ state: true, info_hash: h, name: `ep06_${h.slice(0, 6)}.mkv` }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
    }) as typeof fetch;

    const sub2 = st2.subs[0];
    // Poll must skip deadHash even though offlineTasks & found were empty, and submit aliveHash (other group unaffected!)
    await st2.pollSubscriptionReal(sub2.id);
    assert.deepEqual(submittedHashes, [aliveHash], 'poll must skip deadHash and still submit other group aliveHash');
    assert.equal(
      st2.pending.filter((p) => p.state === 'wait').length,
      0,
      'deadHash must NOT be re-queued into pending'
    );

    // Automated executeTransferReal (without allowDeadRetry) must block deadHash
    const blockedRes = await st2.executeTransferReal({
      subId: sub2.id,
      tmdbId: sub2.tmdb_id,
      mediaType: 'tv',
      subTitle: sub2.title,
      cloud: '115',
      source: 'pansou',
      url: `magnet:?xt=urn:btih:${deadHash}`,
      pw: '',
      note: '[DeadGroup] 葬送的芙莉莲 - 06 [2160P]',
      score: 0.9,
    });
    assert.equal(blockedRes.ok, false);
    assert.equal(blockedRes.skippedDuplicate, true);

    // Manual retry (/api/offline/retry -> retryOfflineTaskReal) overrides & clears deadHash from blacklist
    st2.offlineTasks.push({
      id: 777,
      sub_id: sub2.id,
      tmdb_id: sub2.tmdb_id,
      media_type: 'tv',
      sub_title: sub2.title,
      source: 'pansou',
      magnet: `magnet:?xt=urn:btih:${deadHash}`,
      info_hash: deadHash,
      note: '[DeadGroup] 葬送的芙莉莲 - 06 [2160P]',
      target_cid: '998877',
      status: 'failed',
      percent: 0,
      msg: '死链移除',
      created_at: nowTs - 3600,
      updated_at: nowTs - 3500,
      last_checked_at: nowTs - 3500,
    });
    const retryRes = await st2.retryOfflineTaskReal(777);
    assert.equal(retryRes.ok, true, 'manual retry must succeed and override dead blacklist');
    assert.equal(st2.isDeadMagnetHash(deadHash), false, 'manual retry must remove hash from dead blacklist');
    assert.equal(retryRes.task?.status, 'submitted');
    assert.ok((retryRes.task?.created_at || 0) >= nowTs, 'manual retry must reset created_at for fresh timeout window');
    assert.deepEqual(submittedHashes, [aliveHash, deadHash]);
  } finally {
    globalThis.fetch = origFetch;
    if (st1) st1.db?.close?.();
    if (st2) st2.db?.close?.();
    if (prevDb === undefined) delete process.env.CLOUDSUB_DB; else process.env.CLOUDSUB_DB = prevDb;
    if (prevClean === undefined) delete process.env.CLOUDSUB_CLEAN_START; else process.env.CLOUDSUB_CLEAN_START = prevClean;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('FX-10: Pending queue deduplication blocks dual-hash identical note (完美世界 EP287), picks best subgroup & respects user confirm/ignore', async () => {
  const hash223 = 'ce930ce979c814523608322a1165533558bc9cce';
  const hash224 = 'a11368972d3464ef4e334682e45647b145aa763b';
  const hashOtherSub = 'd22479083e4575fa5f445793f56758c256bb874c';
  const hashEp288 = 'e33580194f56860b60556804067869d367cc985d';
  const hashEp288Dup = 'f44691205067971c71667915178970e478dd096e';
  const notePw287 = '[Shridhuu][4K] Perfect World / 完美世界 / Wanmei Shijie - EP287';

  // 1) Pure findDuplicatePendingForCandidate checks mirroring prod sub_id=26 rows 223 & 224
  const existing223: PendingItem = {
    id: 223,
    sub_id: 26,
    tmdb_id: 124101,
    media_type: 'tv',
    title: '完美世界',
    year: '2021',
    poster: '',
    cloud: '115',
    source: 'pansou',
    url: `magnet:?xt=urn:btih:${hash223}`,
    pw: '',
    note: notePw287,
    score: 0.64,
    reason: '分数擦边（规格分 45）· 待人工核验',
    ai_verdict: '待核验',
    state: 'wait',
    created_at: 1_700_000_000,
  };

  // Same note, different info_hash -> blocked by same_note!
  const dup224 = findDuplicatePendingForCandidate({
    pendingList: [existing223],
    subId: 26,
    mediaType: 'tv',
    cloud: '115',
    source: 'pansou',
    url: `magnet:?xt=urn:btih:${hash224}`,
    note: notePw287,
  });
  assert.equal(dup224.duplicate, true);
  assert.equal(dup224.reason, 'same_note');

  // Different subgroup for same EP287 while 223 is waiting -> blocked by same_episode!
  const dupOtherSub = findDuplicatePendingForCandidate({
    pendingList: [existing223],
    subId: 26,
    mediaType: 'tv',
    cloud: '115',
    source: 'pansou',
    url: `magnet:?xt=urn:btih:${hashOtherSub}`,
    note: '[OtherSub][1080P] 完美世界 - EP287',
  });
  assert.equal(dupOtherSub.duplicate, true);
  assert.equal(dupOtherSub.reason, 'same_episode');

  // User manually ignored 223 -> same note with hash224 is still blocked, while different subgroup is allowed
  const ignored223: PendingItem = { ...existing223, state: 'ignored', reviewed_by: 'user' };
  assert.equal(
    findDuplicatePendingForCandidate({
      pendingList: [ignored223],
      subId: 26,
      mediaType: 'tv',
      cloud: '115',
      source: 'pansou',
      url: `magnet:?xt=urn:btih:${hash224}`,
      note: notePw287,
    }).duplicate,
    true,
    'user-ignored release must not re-enter via alternate hash'
  );
  assert.equal(
    findDuplicatePendingForCandidate({
      pendingList: [ignored223],
      subId: 26,
      mediaType: 'tv',
      cloud: '115',
      source: 'pansou',
      url: `magnet:?xt=urn:btih:${hashOtherSub}`,
      note: '[OtherSub][1080P] 完美世界 - EP287',
    }).duplicate,
    false,
    'user ignoring one subgroup should not block a different subgroup'
  );

  // Dead-link auto-pruned row -> blocks exact hash, does NOT block a different alive hash for same episode
  const deadPruned223: PendingItem = { ...existing223, state: 'ignored', reviewed_by: 'dead_link' };
  assert.equal(
    findDuplicatePendingForCandidate({
      pendingList: [deadPruned223],
      subId: 26,
      mediaType: 'tv',
      cloud: '115',
      source: 'pansou',
      url: `magnet:?xt=urn:btih:${hash223}`,
      note: notePw287,
    }).duplicate,
    true
  );
  assert.equal(
    findDuplicatePendingForCandidate({
      pendingList: [deadPruned223],
      subId: 26,
      mediaType: 'tv',
      cloud: '115',
      source: 'pansou',
      url: `magnet:?xt=urn:btih:${hash224}`,
      note: notePw287,
    }).duplicate,
    false
  );

  // User manually confirmed 223 (state=done) -> blocks duplicate hash for EP287 (non-upgrade)
  const done223: PendingItem = { ...existing223, state: 'done', reviewed_by: 'user' };
  assert.equal(
    findDuplicatePendingForCandidate({
      pendingList: [done223],
      subId: 26,
      mediaType: 'tv',
      cloud: '115',
      source: 'pansou',
      url: `magnet:?xt=urn:btih:${hash224}`,
      note: notePw287,
      isUpgrade: false,
    }).duplicate,
    true
  );

  // 2) Full pollSubscriptionReal E2E: two hashes for EP287 + lower-quality subgroup + EP288 -> queues 1 for EP287 (4K) + 1 for EP288
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-fx10-pending-dedup-'));
  const dbPath = path.join(tmpDir, 'test.db');
  const prevDb = process.env.CLOUDSUB_DB;
  const prevClean = process.env.CLOUDSUB_CLEAN_START;
  const origFetch = globalThis.fetch;
  let st: CloudSubStore | null = null;
  try {
    process.env.CLOUDSUB_DB = dbPath;
    process.env.CLOUDSUB_CLEAN_START = 'true';
    reset115RateLimitState();

    st = new CloudSubStore();
    st.cfg.pansou_url = 'http://mock-pansou.local';
    st.cfg.mikan_enable = false;
    st.cfg.auto_transfer = true;
    // Set min_score = 0.85 so score ~0.81 lands squarely in pending_review (borderline)
    st.cfg.min_score = 0.85;
    st.cfg.poll_max_pending_per_run = 2;

    const sub = st.addSubscription({
      tmdb_id: 124101,
      media_type: 'tv',
      title: '完美世界',
      year: '2021',
      genres: ['动画'],
      region: '华语',
    });
    sub.total_eps = 300;
    sub.have_eps = 280;

    let round = 1;
    globalThis.fetch = (async (input: any) => {
      const u = String(input);
      if (u.includes('mock-pansou.local/api/search')) {
        const magnets =
          round === 1
            ? [
                {
                  url: `magnet:?xt=urn:btih:${hashOtherSub}`,
                  note: '[LowSub][1080P] Perfect World / 完美世界 / Wanmei Shijie - EP287',
                  datetime: '2026-05-03 10:00:00',
                },
                { url: `magnet:?xt=urn:btih:${hash223}`, note: notePw287, datetime: '2026-05-03 12:00:00' },
                { url: `magnet:?xt=urn:btih:${hash224}`, note: notePw287, datetime: '2026-05-03 11:00:00' },
                {
                  url: `magnet:?xt=urn:btih:${hashEp288}`,
                  note: '[Shridhuu][4K] Perfect World / 完美世界 / Wanmei Shijie - EP288',
                  datetime: '2026-05-03 12:30:00',
                },
              ]
            : [
                { url: `magnet:?xt=urn:btih:${hash224}`, note: notePw287, datetime: '2026-05-03 11:00:00' },
                {
                  url: `magnet:?xt=urn:btih:${hashEp288Dup}`,
                  note: '[Shridhuu][4K] Perfect World / 完美世界 / Wanmei Shijie - EP288',
                  datetime: '2026-05-03 12:35:00',
                },
              ];
        return new Response(
          JSON.stringify({ data: { merged_by_type: { magnet: magnets } } }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
    }) as typeof fetch;

    await st.pollSubscriptionReal(sub.id);
    const waitRound1 = st.pending.filter((p) => p.state === 'wait');
    assert.equal(waitRound1.length, 2, 'must enqueue exactly 1 for EP287 and 1 for EP288');
    const ep287Item = waitRound1.find((p) => p.note.includes('EP287'))!;
    const ep288Item = waitRound1.find((p) => p.note.includes('EP288'))!;
    assert.ok(ep287Item, 'EP287 must be queued');
    assert.ok(ep287Item.note.includes('4K'), 'higher-quality 4K candidate must win over 1080P for EP287');
    assert.ok(ep288Item, 'EP288 must also fit into maxPendingPerRun without duplicate EP287 consuming quota');

    // Simulate user ignoring EP287 and confirming EP288, then re-poll with alternate hashes
    ep287Item.state = 'ignored';
    ep287Item.reviewed_by = 'user';
    ep288Item.state = 'done';
    ep288Item.reviewed_by = 'user';

    round = 2;
    await st.pollSubscriptionReal(sub.id);
    const waitRound2 = st.pending.filter((p) => p.state === 'wait');
    assert.equal(waitRound2.length, 0, 'neither user-ignored EP287 nor user-confirmed EP288 may re-enter pending via alternate hash');
  } finally {
    globalThis.fetch = origFetch;
    if (st) st.db?.close?.();
    if (prevDb === undefined) delete process.env.CLOUDSUB_DB; else process.env.CLOUDSUB_DB = prevDb;
    if (prevClean === undefined) delete process.env.CLOUDSUB_CLEAN_START; else process.env.CLOUDSUB_CLEAN_START = prevClean;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('FX-11: copyTextToClipboard handles HTTPS clipboard API, HTTP non-secure textarea+execCommand fallback, permission errors & failure', async () => {
  // 1) Empty string -> fails cleanly
  assert.deepEqual(await copyTextToClipboard(''), { ok: false, method: 'none' });

  // 2) Secure HTTPS context -> uses navigator.clipboard.writeText
  let written = '';
  const rSecure = await copyTextToClipboard('magnet:?xt=urn:btih:abc', {
    window: { isSecureContext: true },
    navigator: {
      clipboard: {
        writeText: async (t) => {
          written = t;
        },
      },
    },
  });
  assert.deepEqual(rSecure, { ok: true, method: 'clipboard' });
  assert.equal(written, 'magnet:?xt=urn:btih:abc');

  // Helper to build a lightweight mock DOM for execCommand tests
  const makeMockDom = (execResult: boolean) => {
    let appended: any = null;
    let removed = false;
    let selected = false;
    let rangeStart = -1;
    let rangeEnd = -1;
    let prevFocused = false;
    const attrs: Record<string, string> = {};
    const node = {
      value: '',
      tabIndex: 0,
      style: {} as Record<string, string>,
      setAttribute: (k: string, v: string) => {
        attrs[k] = v;
      },
      focus: () => {},
      select: () => {
        selected = true;
      },
      setSelectionRange: (s: number, e: number) => {
        rangeStart = s;
        rangeEnd = e;
      },
      remove: () => {
        removed = true;
      },
    };
    const doc = {
      body: {
        appendChild: (el: any) => {
          appended = el;
          return el;
        },
      },
      activeElement: {
        focus: () => {
          prevFocused = true;
        },
      },
      createElement: () => node,
      getSelection: () => null,
      execCommand: (cmd: string) => cmd === 'copy' && execResult,
    };
    return { doc, node, attrs, getState: () => ({ appended, removed, selected, rangeStart, rangeEnd, prevFocused }) };
  };

  // 3) HTTP NAS non-secure context (navigator.clipboard undefined) -> falls back to textarea + execCommand('copy')
  const domHttp = makeMockDom(true);
  const magText = 'magnet:?xt=urn:btih:ce930ce979c814523608322a1165533558bc9cce';
  const rHttp = await copyTextToClipboard(magText, {
    window: { isSecureContext: false },
    navigator: {},
    document: domHttp.doc,
  });
  assert.deepEqual(rHttp, { ok: true, method: 'execCommand' });
  assert.equal(domHttp.node.value, magText);
  assert.equal(domHttp.attrs.readonly, '');
  assert.equal(domHttp.getState().selected, true);
  assert.equal(domHttp.getState().rangeStart, 0);
  assert.equal(domHttp.getState().rangeEnd, magText.length);
  assert.equal(domHttp.getState().removed, true, 'temporary textarea must be cleaned up from DOM');
  assert.equal(domHttp.getState().prevFocused, true, 'previous activeElement focus must be restored');

  // 4) navigator.clipboard.writeText rejects (e.g. NotAllowedError) -> falls back to execCommand
  const domReject = makeMockDom(true);
  const rReject = await copyTextToClipboard('https://115cdn.com/s/sw123', {
    window: { isSecureContext: true },
    navigator: {
      clipboard: {
        writeText: async () => {
          throw new Error('NotAllowedError');
        },
      },
    },
    document: domReject.doc,
  });
  assert.deepEqual(rReject, { ok: true, method: 'execCommand' });
  assert.equal(domReject.getState().removed, true);

  // 5) Both clipboard & execCommand fail -> returns ok:false so UI shows manual-copy toast
  const domFail = makeMockDom(false);
  const rFail = await copyTextToClipboard('https://115cdn.com/s/sw123', {
    window: { isSecureContext: false },
    navigator: {},
    document: domFail.doc,
  });
  assert.deepEqual(rFail, { ok: false, method: 'none' });
  assert.equal(domFail.getState().removed, true);
});

// FX-12: Non-video resource filtering in pollSubscriptionReal (OST/FLAC, Comics/AVIF, Sub/Font/Drama/Artbook)
test('FX-12: pollSubscriptionReal filters out OST/FLAC & Comic/AVIF non-video resources while passing 9 videos & music-themed anime', async () => {
  // 1) Unit checks on detectNonVideoResource
  const ostCheck = detectNonVideoResource(
    '[2026.10.02] TVアニメ「FX戦士くるみちゃん」OP&EDテーマ「FXで億り人」[FLAC]',
    { subTitle: 'FX战士久留美' }
  );
  assert.equal(ostCheck.isNonVideo, true, 'OST OP&ED FLAC must be flagged non-video');
  assert.equal(ostCheck.category, 'music');

  const comicCheck = detectNonVideoResource(
    '[20210721][一般コミック] FX戦士くるみちゃん 1 [AVIF]',
    { subTitle: 'FX战士久留美' }
  );
  assert.equal(comicCheck.isNonVideo, true, 'Comic AVIF must be flagged non-video');
  assert.equal(comicCheck.category, 'comic');

  assert.equal(detectNonVideoResource('[MangaRoo] FX Senshi Kurumi-chan Vol.1-5 [CBZ]').isNonVideo, true);
  assert.equal(detectNonVideoResource('FX战士久留美 Original Soundtrack [WAV]').isNonVideo, true);
  assert.equal(detectNonVideoResource('FX战士久留美 サウンドトラック [ALAC]').isNonVideo, true);
  assert.equal(detectNonVideoResource('FX战士久留美 广播剧 Drama CD Vol.1').isNonVideo, true);
  assert.equal(detectNonVideoResource('FX战士久留美 官方画集 Artbook').isNonVideo, true);
  assert.equal(detectNonVideoResource('[某组] FX战士久留美 01-12 字幕包').isNonVideo, true);
  assert.equal(detectNonVideoResource('[某组] FX战士久留美 字体包 [Fonts]').isNonVideo, true);

  // Legitimate video releases MUST NOT be false-positived
  assert.equal(
    detectNonVideoResource('[LoliHouse] FX战士久留美 - 01 [BDRip 1080p HEVC-10bit FLAC]', { subTitle: 'FX战士久留美' }).isNonVideo,
    false,
    'BDRip 1080p HEVC video with FLAC audio track must NOT be blocked'
  );
  assert.equal(
    detectNonVideoResource('[澄空学园] 音乐少女 - 01 [1080p][MP4]', { subTitle: '音乐少女' }).isNonVideo,
    false,
    'Music-themed anime video must NOT be blocked'
  );
  assert.equal(
    detectNonVideoResource('音乐少女 第01集', { subTitle: '音乐少女' }).isNonVideo,
    false,
    'Music-themed anime without resolution tags must NOT be blocked'
  );
  assert.equal(
    detectNonVideoResource('[爱恋&漫猫字幕组][10月新番][FX战士久留美][05][1080P][MP4][GB]', { subTitle: 'FX战士久留美' }).isNonVideo,
    false
  );

  // 2) Full pollSubscriptionReal with 11-item batch (9 videos + 2 real non-video items)
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-fx12-nonvideo-'));
  const dbPath = path.join(tmpDir, 'test.db');
  const prevDb = process.env.CLOUDSUB_DB;
  const prevClean = process.env.CLOUDSUB_CLEAN_START;
  const origFetch = globalThis.fetch;
  let st: CloudSubStore | null = null;
  try {
    process.env.CLOUDSUB_DB = dbPath;
    process.env.CLOUDSUB_CLEAN_START = 'true';
    clearMikanSearchCache();
    reset115RateLimitState();

    st = new CloudSubStore();
    st.cfg.pansou_url = '';
    st.cfg.mikan_enable = true;
    st.cfg.mikan_base_url = 'https://mikanani.me';
    st.cfg.auto_transfer = true;
    st.cfg.poll_max_offline_per_run = 12;
    st.cfg.poll_dedup_episode_per_run = true;
    st.secrets.cookie115 = 'UID=1001_A1_1; CID=testcid; SEID=testseid';
    st.cfg.cdir_cid = '998877';
    st.cfg.library_root_cid = '112233';

    const videoHashes = Array.from({ length: 9 }, (_, i) =>
      `120000000000000000000000000000000000000${i + 1}`
    );
    const ostHash = '12000000000000000000000000000000000000aa';
    const comicHash = '12000000000000000000000000000000000000bb';
    const submittedHashes: string[] = [];

    const rssItemsXml = [
      ...videoHashes.map((h, idx) => {
        const ep = String(idx + 1).padStart(2, '0');
        const spec = idx === 0 ? '[BDRip 1080p HEVC-10bit FLAC]' : '[WebRip 1080p HEVC-10bit AAC]';
        return `<item><title>[LoliHouse] FX战士久留美 - ${ep} ${spec}</title><link>https://mikanani.me/Home/Episode/${h}</link><pubDate>Tue, 15 Dec 2026 10:0${idx}:00 GMT</pubDate></item>`;
      }),
      `<item><title>[2026.10.02] TVアニメ「FX戦士くるみちゃん」OP&amp;EDテーマ「FXで億り人」[FLAC]</title><link>https://mikanani.me/Home/Episode/${ostHash}</link><pubDate>Tue, 15 Dec 2026 11:00:00 GMT</pubDate></item>`,
      `<item><title>[20210721][一般コミック] FX戦士くるみちゃん 1 [AVIF]</title><link>https://mikanani.me/Home/Episode/${comicHash}</link><pubDate>Tue, 15 Dec 2026 11:05:00 GMT</pubDate></item>`,
    ].join('');
    const rssXml = `<?xml version="1.0" encoding="utf-8"?><rss version="2.0"><channel><title>Mikan FX12</title>${rssItemsXml}</channel></rss>`;

    globalThis.fetch = (async (input: any, init?: any) => {
      const u = String(input);
      if (u.includes('mikanani.me/RSS/Search')) {
        return new Response(rssXml, { status: 200, headers: { 'content-type': 'application/xml' } });
      }
      if (u.includes('/web/lixian/?ct=lixian&ac=add_task_url')) {
        const decoded = decodeURIComponent(String(init?.body || ''));
        const hMatch = decoded.match(/btih:([0-9a-fA-F]{40})/i);
        const hash = hMatch ? hMatch[1].toLowerCase() : '';
        submittedHashes.push(hash);
        return new Response(
          JSON.stringify({ state: true, info_hash: hash, name: `fx_${hash.slice(-2)}.mkv` }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
    }) as typeof fetch;

    const sub = st.addSubscription({
      tmdb_id: 311842,
      media_type: 'tv',
      title: 'FX战士久留美',
      alias: 'FX戦士くるみちゃん, FX Senshi Kurumi-chan',
      year: '2026',
      genres: ['动画'],
      region: '日韩',
    });
    sub.total_eps = 12;
    sub.aired_eps = 10;

    const res = await st.pollSubscriptionReal(sub.id);
    assert.equal(res.ok, true);
    assert.equal(submittedHashes.length, 9, `Exactly 9 video items must be submitted to 115, got ${submittedHashes.length}`);
    for (const vh of videoHashes) {
      assert.ok(submittedHashes.includes(vh), `Video hash ${vh} must be submitted`);
    }
    assert.equal(submittedHashes.includes(ostHash), false, 'OST FLAC must NOT be submitted to 115');
    assert.equal(submittedHashes.includes(comicHash), false, 'Comic AVIF must NOT be submitted to 115');
    assert.equal(st.offlineTasks.length, 9, 'Only 9 video offline tasks should exist');
    assert.equal(
      st.pending.some((p) => p.url.includes(ostHash) || p.url.includes(comicHash)),
      false,
      'Non-video items must NOT enter pending queue'
    );
    assert.ok(res.msg.includes('拦截非视频 2 条'), `Summary should report 2 blocked non-video items, got: ${res.msg}`);
  } finally {
    globalThis.fetch = origFetch;
    if (st) st.db?.close?.();
    if (prevDb === undefined) delete process.env.CLOUDSUB_DB; else process.env.CLOUDSUB_DB = prevDb;
    if (prevClean === undefined) delete process.env.CLOUDSUB_CLEAN_START; else process.env.CLOUDSUB_CLEAN_START = prevClean;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// FX-13: Media library card total_eps uses linked subscription total_eps (59/60 instead of 59/59)
test('FX-13: library total_eps maps from linked subscription (59/60, missing=1) across emby driver, /api/emby/library & standalone', async () => {
  // 1) Pure helper checks
  assert.equal(
    resolveLibraryItemTotalEps({
      mediaType: 'tv',
      haveEps: 59,
      linkedSub: { media_type: 'tv', total_eps: 60, aired_eps: 60 },
    }),
    60
  );
  assert.equal(
    resolveLibraryItemTotalEps({
      mediaType: 'tv',
      haveEps: 62,
      linkedSub: { media_type: 'tv', total_eps: 60, aired_eps: 60 },
    }),
    60,
    'Must preserve over-episode signal (62/60) instead of clamping up to 62'
  );
  assert.equal(
    resolveLibraryItemTotalEps({ mediaType: 'tv', haveEps: 10, airedEpsHint: 24 }),
    24,
    'Unsubscribed item with aired hint falls back to max(aired, regular)'
  );
  assert.equal(
    resolveLibraryItemTotalEps({ mediaType: 'tv', haveEps: 12 }),
    12,
    'Unsubscribed item without aired hint falls back to regularCount'
  );
  assert.equal(
    resolveLibraryItemTotalEps({ mediaType: 'movie', haveEps: 1 }),
    1
  );

  // 2) Mocked fetchEmbyLibraryReal + store.syncEmbyLibraryReal + GET /api/emby/library + standalone sync
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-fx13-lib-total-'));
  const dbPath = path.join(tmpDir, 'test.db');
  const prevDb = process.env.CLOUDSUB_DB;
  const prevClean = process.env.CLOUDSUB_CLEAN_START;
  const origFetch = globalThis.fetch;
  let st: CloudSubStore | null = null;
  try {
    process.env.CLOUDSUB_DB = dbPath;
    process.env.CLOUDSUB_CLEAN_START = 'true';
    st = new CloudSubStore();
    st.cfg.emby_url = 'http://192.168.1.8:8096';
    st.secrets.emby_api_key = 'mock-emby-key';
    st.cfg.strm_enable = false;
    st.cfg.strm_dir = path.join(tmpDir, 'empty_strm');

    const subXi = st.addSubscription({
      tmdb_id: 135790,
      media_type: 'tv',
      title: '喜羊羊与灰太狼之决战次时代',
      year: '2021',
      genres: ['动画'],
      region: '华语',
    });
    subXi.have_eps = 59;
    subXi.total_eps = 60;
    subXi.aired_eps = 60;
    subXi.missing_eps = 1;

    // Mock Emby returning 59 episodes for 喜羊羊 + 12 episodes for unsubscribed show
    const xiEpisodes = Array.from({ length: 59 }, (_, i) => ({
      Id: `ep_xi_${i + 1}`,
      SeriesId: 'emby_series_xi',
      ParentIndexNumber: 1,
      IndexNumber: i + 1,
      LocationType: 'FileSystem',
    }));
    const unsubEpisodes = Array.from({ length: 12 }, (_, i) => ({
      Id: `ep_other_${i + 1}`,
      SeriesId: 'emby_series_other',
      ParentIndexNumber: 1,
      IndexNumber: i + 1,
      LocationType: 'FileSystem',
    }));

    globalThis.fetch = (async (input: any) => {
      const u = String(input);
      if (u.includes('IncludeItemTypes=Movie%2CSeries') || u.includes('IncludeItemTypes=Movie,Series')) {
        return new Response(
          JSON.stringify({
            TotalRecordCount: 2,
            Items: [
              {
                Id: 'emby_series_xi',
                Name: '喜羊羊与灰太狼之决战次时代',
                Type: 'Series',
                ProductionYear: 2021,
                Path: '/media/动漫/国漫/喜羊羊与灰太狼之决战次时代 (2021)',
                Genres: ['Animation'],
                ProviderIds: { Tmdb: '135790' },
                DateCreated: '2026-12-15T00:00:00Z',
              },
              {
                Id: 'emby_series_other',
                Name: '未订阅番剧测试',
                Type: 'Series',
                ProductionYear: 2024,
                Path: '/media/动漫/日漫/未订阅番剧测试 (2024)',
                Genres: ['Animation'],
                ProviderIds: { Tmdb: '999001' },
                DateCreated: '2026-12-15T00:00:00Z',
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (u.includes('IncludeItemTypes=Episode')) {
        return new Response(
          JSON.stringify({
            TotalRecordCount: xiEpisodes.length + unsubEpisodes.length,
            Items: [...xiEpisodes, ...unsubEpisodes],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
    }) as typeof fetch;

    // 2a) Direct fetchEmbyLibraryReal with subs
    const directRes = await fetchEmbyLibraryReal({
      embyUrl: st.cfg.emby_url,
      apiKey: st.secrets.emby_api_key,
      subs: st.subs,
    });
    assert.equal(directRes.ok, true);
    const directXi = directRes.items.find((it) => it.tmdb_id === 135790);
    const directOther = directRes.items.find((it) => it.tmdb_id === 999001);
    assert.ok(directXi);
    assert.equal(directXi.have_eps, 59);
    assert.equal(directXi.total_eps, 60, 'fetchEmbyLibraryReal must map total_eps=60 from linked subscription');
    assert.equal(directXi.total_eps - directXi.have_eps, 1);
    assert.equal(directOther?.have_eps, 12);
    assert.equal(directOther?.total_eps, 12, 'Unsubscribed Emby series falls back to regularCount=12');

    // 2b) Full store.syncEmbyLibraryReal + GET /api/emby/library
    await st.syncEmbyLibraryReal();
    const getHandlers = new Map<string, (req: any, res: any) => any>();
    const fakeApp: any = { get: (r: string, h: any) => getHandlers.set(r, h), post: () => {} };
    registerLibraryRoutes(fakeApp, { store: st } as any);
    const libHandler = getHandlers.get('/api/emby/library');
    assert.ok(libHandler);

    const callLibApi = () => {
      let payload: any = null;
      libHandler(
        { query: {} },
        { json(p: any) { payload = p; return this; } }
      );
      return payload;
    };

    const apiRes1 = callLibApi();
    const cardXi1 = apiRes1.items.find((it: LibraryItem) => it.tmdb_id === 135790);
    assert.ok(cardXi1);
    assert.equal(cardXi1.have_eps, 59);
    assert.equal(cardXi1.total_eps, 60, '/api/emby/library card must show total_eps=60');
    assert.equal(cardXi1.total_eps - cardXi1.have_eps, 1, 'Card must show missing=1');

    // 2c) Even if persisted store.library has stale total_eps=59, getVisibleLibraryItems / /api/emby/library projects 60 dynamically
    const rawXi = st.library.find((it) => it.tmdb_id === 135790);
    assert.ok(rawXi);
    rawXi.total_eps = 59;
    const apiRes2 = callLibApi();
    const cardXi2 = apiRes2.items.find((it: LibraryItem) => it.tmdb_id === 135790);
    assert.equal(cardXi2.have_eps, 59);
    assert.equal(cardXi2.total_eps, 60, 'GET /api/emby/library must project live subscription total_eps=60 even on stale cache');

    // 2d) Standalone syncCloudLibraryAsTruthSource branch consistency
    st.saveStandaloneCloudTitles([
      {
        id: 'cs_cloud_xi',
        mediaType: 'tv',
        category: '动漫',
        subCategory: '国漫',
        title: '喜羊羊与灰太狼之决战次时代',
        year: '2021',
        tmdbId: 135790,
        poster: '',
        overview: '',
        genres: ['动画'],
        vote: 8.5,
        folderPath: '媒体库/动漫/国漫/喜羊羊与灰太狼之决战次时代 (2021)',
        episodes: Array.from({ length: 59 }, (_, i) => ({
          id: `cs_ep_${i + 1}`,
          pickCode: `pc${i + 1}`,
          fid: `fid${i + 1}`,
          fileName: `S01E${String(i + 1).padStart(2, '0')}.mp4`,
          relPath: `Season 01/S01E${String(i + 1).padStart(2, '0')}.mp4`,
          sizeBytes: 100_000_000,
          seasonNumber: 1,
          episodeNumber: i + 1,
          title: `第 ${i + 1} 集`,
          quality: '1080P',
          subtitles: [],
          addedAt: 1700000000,
        })),
        addedAt: 1700000000,
        updatedAt: 1700000000,
      },
    ]);
    st.syncCloudLibraryAsTruthSource();
    const standaloneXi = st.getVisibleLibraryItems().find((it) => it.tmdb_id === 135790);
    assert.ok(standaloneXi);
    assert.equal(standaloneXi.have_eps, 59);
    assert.equal(standaloneXi.total_eps, 60, 'Standalone branch must also map total_eps=60 with have_eps=59');
  } finally {
    globalThis.fetch = origFetch;
    if (st) st.db?.close?.();
    if (prevDb === undefined) delete process.env.CLOUDSUB_DB; else process.env.CLOUDSUB_DB = prevDb;
    if (prevClean === undefined) delete process.env.CLOUDSUB_CLEAN_START; else process.env.CLOUDSUB_CLEAN_START = prevClean;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// FX-14: Single-season subscription parent-folder "第1-2季 合集 全100集" fallback to S01 while keeping explicit S02E78 blocked
test('FX-14: single-season parent folder "第1-2季 合集 全100集" matches 100 .E##.mp4 files as S01E01..E100 while blocking explicit S02E78', () => {
  const seasonMap: TmdbSeasonInfo[] = [{ season_number: 1, episode_count: 152, aired_episode_count: 152 }];
  const parentDir = '[BBTTBA.COM]宗门里除了我都是卧底.第1-2季.合集.全100集.4K';

  // 1) All 100 files .E01.mp4 .. .E100.mp4 inside "第1-2季.合集.全100集" must match S01E01..S01E100 auto_transfer & pass safety
  for (let ep = 1; ep <= 100; ep += 1) {
    const epTag = String(ep).padStart(2, '0');
    const fileName = `宗门里除了我都是卧底.E${epTag}.mp4`;
    const note = `${parentDir} ${fileName}`;
    const ev = evaluateMatchAndNaming({
      subTitle: '宗门里除了我都是卧底',
      subYear: '2024',
      tmdbId: 246649,
      mediaType: 'tv',
      genres: ['动画'],
      region: '华语',
      totalEps: 152,
      airedEps: 152,
      seasonMap,
      minScore: 0.72,
      note,
      fileNameOnly: fileName,
      ext: 'mp4',
    });
    assert.equal(ev.verdict, 'auto_transfer', `E${epTag} expected auto_transfer, got ${ev.verdict} (${ev.gates[0].detail})`);
    assert.equal(ev.season, 1, `E${epTag} must resolve to Season 1, got S${ev.season}`);
    assert.equal(Number(ev.episode), ep, `E${epTag} episode number mismatch`);
    assert.equal(ev.season_dir, 'Season 01');

    const safety = checkPerFileIngestSafety({
      fileName,
      mediaType: 'tv',
      season: ev.season,
      episode: ev.episode,
      isSpecial: ev.is_special,
      seasonMap,
      totalEps: 152,
      airedEps: 152,
      hasNumberedSiblingInBatch: true,
    });
    assert.equal(safety.ok, true, `E${epTag} must pass checkPerFileIngestSafety, got: ${safety.reason}`);
  }

  // 2) Also works when parent dir literally says "第2季" for a 1-season TMDB show while filename has only E78 (no Sxx)
  const parentS2Only = evaluateMatchAndNaming({
    subTitle: '宗门里除了我都是卧底',
    subYear: '2024',
    tmdbId: 246649,
    mediaType: 'tv',
    genres: ['动画'],
    region: '华语',
    totalEps: 152,
    airedEps: 152,
    seasonMap,
    minScore: 0.72,
    note: '宗门里除了我都是卧底 第2季 宗门里除了我都是卧底.E78.mp4',
    fileNameOnly: '宗门里除了我都是卧底.E78.mp4',
    ext: 'mp4',
  });
  assert.equal(parentS2Only.verdict, 'auto_transfer');
  assert.equal(parentS2Only.season, 1);
  assert.equal(parentS2Only.episode, '78');

  // 3) Explicit S02E78 in filename MUST STILL BE BLOCKED by season-bounds guard
  const explicitS02 = evaluateMatchAndNaming({
    subTitle: '宗门里除了我都是卧底',
    subYear: '2024',
    tmdbId: 246649,
    mediaType: 'tv',
    genres: ['动画'],
    region: '华语',
    totalEps: 152,
    airedEps: 152,
    seasonMap,
    minScore: 0.72,
    note: `${parentDir} 宗门里除了我都是卧底.S02E78.mp4`,
    fileNameOnly: '宗门里除了我都是卧底.S02E78.mp4',
    ext: 'mp4',
  });
  assert.equal(explicitS02.verdict, 'rejected', 'Explicit S02E78 file must still be rejected');
  assert.equal(explicitS02.season, 2);
  assert.equal(explicitS02.gates[0].passed, false);
  assert.ok(explicitS02.gates[0].detail.includes('超出 TMDB 已知分季范围'));

  const explicitS02Safety = checkPerFileIngestSafety({
    fileName: '宗门里除了我都是卧底.S02E78.mp4',
    mediaType: 'tv',
    season: explicitS02.season,
    episode: explicitS02.episode,
    isSpecial: explicitS02.is_special,
    seasonMap,
    totalEps: 152,
    airedEps: 152,
  });
  assert.equal(explicitS02Safety.ok, false, 'Explicit S02E78 must fail checkPerFileIngestSafety');

  // 4) Absolute episode exceeding totalEps (E200 > 152) must still be blocked
  const overflowAbs = evaluateMatchAndNaming({
    subTitle: '宗门里除了我都是卧底',
    subYear: '2024',
    tmdbId: 246649,
    mediaType: 'tv',
    genres: ['动画'],
    region: '华语',
    totalEps: 152,
    airedEps: 152,
    seasonMap,
    minScore: 0.72,
    note: `${parentDir} 宗门里除了我都是卧底.E200.mp4`,
    fileNameOnly: '宗门里除了我都是卧底.E200.mp4',
    ext: 'mp4',
  });
  assert.equal(overflowAbs.verdict, 'rejected', 'E200 (>152) must still be rejected');

  // 5) Multi-season show protection must remain intact (parent "第2季" stays S02, S03 blocked)
  const multiMap: TmdbSeasonInfo[] = [
    { season_number: 1, episode_count: 24, aired_episode_count: 24 },
    { season_number: 2, episode_count: 24, aired_episode_count: 24 },
  ];
  const multiS2 = evaluateMatchAndNaming({
    subTitle: '咒术回战',
    subYear: '2020',
    tmdbId: 95479,
    mediaType: 'tv',
    genres: ['动画'],
    region: '日韩',
    totalEps: 48,
    airedEps: 48,
    seasonMap: multiMap,
    minScore: 0.72,
    note: '咒术回战 第2季 咒术回战.E05.mp4',
    fileNameOnly: '咒术回战.E05.mp4',
    ext: 'mp4',
  });
  assert.equal(multiS2.verdict, 'auto_transfer');
  assert.equal(multiS2.season, 2, 'Multi-season show parent dir 第2季 must remain S02');
  assert.equal(multiS2.episode, '05');

  const multiS3 = evaluateMatchAndNaming({
    subTitle: '咒术回战',
    subYear: '2020',
    tmdbId: 95479,
    mediaType: 'tv',
    genres: ['动画'],
    region: '日韩',
    totalEps: 48,
    airedEps: 48,
    seasonMap: multiMap,
    minScore: 0.72,
    note: '咒术回战 S03E05.mp4',
    fileNameOnly: '咒术回战 S03E05.mp4',
    ext: 'mp4',
  });
  assert.equal(multiS3.verdict, 'rejected', 'Multi-season S03 beyond 2-season map must still be rejected');
});

// FX-15: Mikan bangumi discovery RSS-first path, 120s configurable timeout, smart retry, caching & in-flight dedup
test('FX-15: Mikan discovery RSS-first path, slow/timeout retry policy, 10m cache, in-flight dedup & mikan_html_timeout_sec settings', async () => {
  // 1) Constants, client timeout & settings validation
  assert.equal(MIKAN_DEFAULT_HTML_TIMEOUT_SEC, 120);
  assert.equal(MIKAN_DISCOVERY_TIMEOUT_MS, 120_000);
  assert.equal(resolveDefaultApiTimeoutMs('/api/mikan/bangumi/search?kw=FX'), 120_000);
  assert.equal(resolveDefaultApiTimeoutMs('/api/mikan/bangumi/4059/subgroups'), 120_000);
  assert.equal(validateSettingsForm({ mikan_html_timeout_sec: 120 }), null);
  assert.equal(validateSettingsForm({ mikan_html_timeout_sec: 15 }), null);
  assert.equal(validateSettingsForm({ mikan_html_timeout_sec: 300 }), null);
  assert.notEqual(validateSettingsForm({ mikan_html_timeout_sec: 10 }), null);
  assert.notEqual(validateSettingsForm({ mikan_html_timeout_sec: 301 }), null);

  // 2) RSS bangumi parser unit check
  const rssWithBangumi = `<?xml version="1.0" encoding="utf-8"?><rss version="2.0"><channel><title>Mikan</title>
    <item>
      <title>[LoliHouse] FX战士久留美 - 01 [1080p]</title>
      <link>https://mikanani.me/Home/Bangumi/4059</link>
      <description><![CDATA[<a href="/Home/Bangumi/4059">FX战士久留美</a>]]></description>
    </item>
  </channel></rss>`;
  const parsedRssBangumi = parseMikanBangumiSearchRss(rssWithBangumi);
  assert.equal(parsedRssBangumi.length, 1);
  assert.equal(parsedRssBangumi[0].bangumiId, '4059');

  const standardEpisodeRss = `<?xml version="1.0" encoding="utf-8"?><rss version="2.0"><channel><title>Mikan</title>
    <item>
      <title>[LoliHouse] FX战士久留美 - 01 [1080p]</title>
      <link>https://mikanani.me/Home/Episode/1234567890abcdef1234567890abcdef12345678</link>
    </item>
  </channel></rss>`;
  assert.equal(parseMikanBangumiSearchRss(standardEpisodeRss).length, 0, 'Standard /Home/Episode RSS has no bangumiId');

  const origFetch = globalThis.fetch;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-fx15-mikan-'));
  const dbPath = path.join(tmpDir, 'test.db');
  const prevDb = process.env.CLOUDSUB_DB;
  const prevClean = process.env.CLOUDSUB_CLEAN_START;
  let st: CloudSubStore | null = null;
  try {
    clearMikanSearchCache();

    // 3) RSS-first fast path: when RSS contains bangumiId, HTML /Home/Search is NEVER requested
    const seenUrls: string[] = [];
    globalThis.fetch = (async (input: any) => {
      const u = String(input);
      seenUrls.push(u);
      if (u.includes('/RSS/Search?')) {
        return new Response(rssWithBangumi, { status: 200, headers: { 'content-type': 'application/xml' } });
      }
      throw new Error('Should not hit HTML when RSS already yielded bangumi items');
    }) as typeof fetch;

    const rssFast = await searchMikanBangumiReal({ baseUrl: 'https://mikanani.me', kw: 'FX快路径' });
    assert.equal(rssFast.ok, true);
    assert.equal(rssFast.via, 'rss');
    assert.equal(rssFast.items.length, 1);
    assert.equal(rssFast.items[0].bangumiId, '4059');
    assert.equal(seenUrls.length, 1);
    assert.ok(seenUrls[0].includes('/RSS/Search?'));

    // Cache hit avoids repeat fetch
    const rssCached = await searchMikanBangumiReal({ baseUrl: 'https://mikanani.me', kw: 'FX快路径' });
    assert.equal(rssCached.ok, true);
    assert.equal(rssCached.via, 'cache');
    assert.equal(seenUrls.length, 1, 'Cached search must not issue another network request');

    // 4) Standard RSS (no bangumiId) -> falls back to HTML /Home/Search; transient 502 retries & succeeds; 0-result HTML is ok:true
    clearMikanSearchCache();
    let htmlSearchAttempts = 0;
    globalThis.fetch = (async (input: any) => {
      const u = String(input);
      if (u.includes('/RSS/Search?')) {
        return new Response(standardEpisodeRss, { status: 200, headers: { 'content-type': 'application/xml' } });
      }
      if (u.includes('/Home/Search?') && u.includes(encodeURIComponent('FX战士久留美'))) {
        htmlSearchAttempts += 1;
        if (htmlSearchAttempts === 1) {
          return new Response('Bad Gateway', { status: 502 });
        }
        return new Response(
          '<a href="/Home/Bangumi/4059"><div class="an-text" title="FX战士久留美">FX战士久留美</div></a>',
          { status: 200, headers: { 'content-type': 'text/html' } }
        );
      }
      if (u.includes('/Home/Search?') && u.includes(encodeURIComponent('喜羊羊'))) {
        return new Response('<html><body><table><tr><td>无番组链接的混排条目</td></tr></table></body></html>', {
          status: 200,
          headers: { 'content-type': 'text/html' },
        });
      }
      return new Response('', { status: 404 });
    }) as typeof fetch;

    const htmlFallback = await searchMikanBangumiReal({ baseUrl: 'https://mikanani.me', kw: 'FX战士久留美' });
    assert.equal(htmlFallback.ok, true);
    assert.equal(htmlFallback.via, 'html');
    assert.equal(htmlFallback.items[0]?.bangumiId, '4059');
    assert.equal(htmlSearchAttempts, 2, 'Fast 502 error must trigger retry and succeed on attempt 2');

    const emptyOk = await searchMikanBangumiReal({ baseUrl: 'https://mikanani.me', kw: '喜羊羊' });
    assert.equal(emptyOk.ok, true, '0 bangumi links on valid 200 HTML must return ok:true, NOT error');
    assert.deepEqual(emptyOk.items, []);

    // 5) Timeout does NOT double-wait when retryOnTimeout is false (default for HTML discovery)
    clearMikanSearchCache();
    let timeoutAttempts = 0;
    globalThis.fetch = (async (input: any, init?: any) => {
      const u = String(input);
      if (u.includes('/Home/Bangumi/4059')) {
        timeoutAttempts += 1;
        await new Promise((_resolve, reject) => {
          const sig: AbortSignal | undefined = init?.signal;
          if (sig?.aborted) {
            reject(new Error('The operation was aborted due to timeout'));
            return;
          }
          // Hold a ref'd fallback timer so Node's unref'd AbortSignal.timeout() can fire cleanly
          const guardTimer = setTimeout(() => {
            reject(new Error('Mock guard timeout'));
          }, 2500);
          sig?.addEventListener(
            'abort',
            () => {
              clearTimeout(guardTimer);
              reject(new Error('The operation was aborted due to timeout'));
            },
            { once: true }
          );
        });
      }
      return new Response('', { status: 404 });
    }) as typeof fetch;

    const timedOut = await fetchMikanBangumiSubgroupsReal({
      baseUrl: 'https://mikanani.me',
      bangumiId: '4059',
      timeoutMs: 1000,
    });
    assert.equal(timedOut.ok, false);
    assert.equal(timeoutAttempts, 1, 'Full timeout must NOT retry blindly and double the wait time');

    // 6) Subgroups slow-but-ok response, in-flight deduplication, 10m cache & route/settings integration
    clearMikanSearchCache();
    let sgFetchCount = 0;
    globalThis.fetch = (async (input: any) => {
      const u = String(input);
      if (u.includes('/Home/Bangumi/4059')) {
        sgFetchCount += 1;
        await new Promise((r) => setTimeout(r, 80));
        return new Response(
          `<html><head><title>FX战士久留美 - Mikan Project</title></head><body>
            <p class="bangumi-title">FX战士久留美</p>
            <li class="leftbar-item"><a class="subgroup-name" data-anchor="#12">澄空学园</a><span class="date">2026/12/15</span></li>
          </body></html>`,
          { status: 200, headers: { 'content-type': 'text/html' } }
        );
      }
      return new Response('', { status: 404 });
    }) as typeof fetch;

    const [c1, c2] = await Promise.all([
      fetchMikanBangumiSubgroupsReal({ baseUrl: 'https://mikanani.me', bangumiId: '4059', timeoutMs: 5000 }),
      fetchMikanBangumiSubgroupsReal({ baseUrl: 'https://mikanani.me', bangumiId: '4059', timeoutMs: 5000 }),
    ]);
    assert.equal(c1.ok, true);
    assert.equal(c2.ok, true);
    assert.equal(sgFetchCount, 1, 'Concurrent subgroup fetches for same bangumiId must deduplicate in-flight');
    assert.equal(c1.subgroups[0]?.id, '12');

    const c3 = await fetchMikanBangumiSubgroupsReal({ baseUrl: 'https://mikanani.me', bangumiId: '4059' });
    assert.equal(c3.ok, true);
    assert.equal(c3.fromCache, true);
    assert.equal(sgFetchCount, 1, 'Cached subgroup lookup must not trigger another HTML fetch');

    // 7) Server Settings API clamping & subscription route using cfg.mikan_html_timeout_sec
    process.env.CLOUDSUB_DB = dbPath;
    process.env.CLOUDSUB_CLEAN_START = 'true';
    st = new CloudSubStore();
    assert.equal(st.cfg.mikan_html_timeout_sec, 120, 'Default mikan_html_timeout_sec must be 120');

    const postHandlers = new Map<string, (req: any, res: any) => any>();
    const getHandlers = new Map<string, (req: any, res: any) => any>();
    const fakeApp: any = {
      get: (r: string, h: any) => getHandlers.set(r, h),
      post: (r: string, h: any) => postHandlers.set(r, h),
    };
    registerSettingsRoutes(fakeApp, {
      store: st,
      authMiddleware: (_req: any, _res: any, next: () => void) => next(),
      withJobLock: async (_k: string, fn: () => any) => fn(),
      getRuntimeMeta: () => ({}),
      embyProxyManager: { getStatus: () => ({ running: false }), clearMediaCache: () => {} } as any,
      reconcileEmbyProxy: async () => {},
    } as any);
    registerSubscriptionRoutes(fakeApp, { store: st } as any);

    const saveSettings = postHandlers.get('/api/settings')!;
    const invokeSave = async (body: Record<string, unknown>) => {
      let status = 200;
      let payload: any = null;
      await saveSettings(
        { body },
        {
          status(code: number) { status = code; return this; },
          json(p: any) { payload = p; return this; },
        }
      );
      return { status, payload };
    };

    await invokeSave({ mikan_html_timeout_sec: 180 });
    assert.equal(st.cfg.mikan_html_timeout_sec, 180);
    await invokeSave({ mikan_html_timeout_sec: 999 });
    assert.equal(st.cfg.mikan_html_timeout_sec, 300, 'mikan_html_timeout_sec above 300 must clamp to 300');
    await invokeSave({ mikan_html_timeout_sec: 5 });
    assert.equal(st.cfg.mikan_html_timeout_sec, 15, 'mikan_html_timeout_sec below 15 must clamp to 15');

    const sgRoute = getHandlers.get('/api/mikan/bangumi/:bangumiId/subgroups')!;
    let sgRouteStatus = 200;
    let sgRoutePayload: any = null;
    await sgRoute(
      { params: { bangumiId: '4059' }, query: {} },
      {
        status(code: number) { sgRouteStatus = code; return this; },
        json(p: any) { sgRoutePayload = p; return this; },
      }
    );
    assert.equal(sgRouteStatus, 200);
    assert.equal(sgRoutePayload.ok, true);
    assert.equal(sgRoutePayload.subgroups[0]?.id, '12');
    assert.equal(sgRoutePayload.fromCache, true);
  } finally {
    globalThis.fetch = origFetch;
    clearMikanSearchCache();
    if (st) st.db?.close?.();
    if (prevDb === undefined) delete process.env.CLOUDSUB_DB; else process.env.CLOUDSUB_DB = prevDb;
    if (prevClean === undefined) delete process.env.CLOUDSUB_CLEAN_START; else process.env.CLOUDSUB_CLEAN_START = prevClean;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// Shared in-memory mock 115 drive helper for staging archive E2E tests (zero real network calls)
function createMock115Drive() {
  interface MockNode {
    fid: string;
    pid: string;
    name: string;
    isDir: boolean;
    size: number;
    pc: string;
    sha?: string;
  }
  const nodes = new Map<string, MockNode>();
  let nextId = 500000;
  const deletedFids: string[] = [];
  const renamedOps: Array<{ fid: string; newName: string }> = [];
  const movedOps: Array<{ fid: string; targetPid: string }> = [];

  const addDir = (fid: string, pid: string, name: string) => {
    nodes.set(fid, { fid, pid, name, isDir: true, size: 0, pc: `pc_${fid}` });
    return fid;
  };
  const addFile = (fid: string, pid: string, name: string, size = 100_000_000, sha?: string) => {
    nodes.set(fid, { fid, pid, name, isDir: false, size, pc: `pc_${fid}`, sha });
    return fid;
  };
  const listChildren = (pid: string) => [...nodes.values()].filter((n) => n.pid === pid);
  const deleteSubtree = (fid: string) => {
    const stack = [fid];
    while (stack.length > 0) {
      const cur = stack.pop()!;
      if (!nodes.has(cur)) continue;
      deletedFids.push(cur);
      nodes.delete(cur);
      for (const child of [...nodes.values()].filter((n) => n.pid === cur)) {
        stack.push(child.fid);
      }
    }
  };

  const mockFetch = (async (input: any, init?: any) => {
    const urlStr = String(input);
    const u = new URL(urlStr);
    if (u.hostname !== 'webapi.115.com') {
      throw new Error(`Unexpected external fetch in mock 115 test: ${urlStr}`);
    }
    if (u.pathname === '/files') {
      const cid = u.searchParams.get('cid') || '0';
      const offset = Number(u.searchParams.get('offset') || '0');
      const limit = Number(u.searchParams.get('limit') || '200');
      if (cid !== '0' && !nodes.has(cid)) {
        return new Response(JSON.stringify({ state: true, cid: '0', count: 0, data: [] }), { status: 200 });
      }
      const children = listChildren(cid);
      const page = children.slice(offset, offset + limit).map((n) =>
        n.isDir
          ? { cid: n.fid, n: n.name, pc: n.pc }
          : { fid: n.fid, cid: n.pid, n: n.name, s: n.size, pc: n.pc, sha: n.sha || '' }
      );
      return new Response(JSON.stringify({ state: true, cid, count: children.length, data: page }), { status: 200 });
    }
    const bodyText = init?.body instanceof URLSearchParams ? init.body.toString() : String(init?.body || '');
    const params = new URLSearchParams(bodyText);
    if (u.pathname === '/files/add') {
      const pid = params.get('pid') || '0';
      const cname = params.get('cname') || '';
      const existing = listChildren(pid).find((n) => n.isDir && n.name === cname);
      if (existing) {
        return new Response(JSON.stringify({ state: true, cid: existing.fid, file_name: existing.name }), { status: 200 });
      }
      const newCid = String(++nextId);
      addDir(newCid, pid, cname);
      return new Response(JSON.stringify({ state: true, cid: newCid, file_name: cname }), { status: 200 });
    }
    if (u.pathname === '/files/batch_rename') {
      for (const [k, v] of params.entries()) {
        const m = k.match(/^files_new_name\[(.+)\]$/);
        if (!m) continue;
        const node = nodes.get(m[1]);
        if (node) {
          node.name = v;
          renamedOps.push({ fid: m[1], newName: v });
        }
      }
      return new Response(JSON.stringify({ state: true }), { status: 200 });
    }
    if (u.pathname === '/files/move') {
      const targetPid = params.get('pid') || '0';
      for (const [k, v] of params.entries()) {
        if (!/^fid\[\d+\]$/.test(k)) continue;
        const node = nodes.get(v);
        if (node) {
          node.pid = targetPid;
          movedOps.push({ fid: v, targetPid });
        }
      }
      return new Response(JSON.stringify({ state: true }), { status: 200 });
    }
    if (u.pathname === '/rb/delete') {
      for (const [k, v] of params.entries()) {
        if (!/^fid\[\d+\]$/.test(k)) continue;
        deleteSubtree(v);
      }
      return new Response(JSON.stringify({ state: true }), { status: 200 });
    }
    return new Response(JSON.stringify({ state: false, error: `Unhandled 115 path: ${u.pathname}` }), { status: 404 });
  }) as typeof fetch;

  return { nodes, addDir, addFile, listChildren, deletedFids, renamedOps, movedOps, mockFetch };
}

// FX-16: Fabulous Beasts (有兽焉 #47) duplicated parent+file archive note & hex CRC32 still matches >=0.92 into Season 06
test('FX-16: Fabulous Beasts S06E05/E10/E12 matches >=0.92 under duplicated archive note + hex CRC32 & archives into Season 06', async () => {
  const fbSeasonMap: TmdbSeasonInfo[] = Array.from({ length: 6 }, (_, i) => ({
    season_number: i + 1,
    episode_count: 12,
    aired_episode_count: 12,
  }));
  const samples = [
    { ep: '05', crc: '6F12A3B4' },
    { ep: '10', crc: '7C8D9E0F' },
    { ep: '12', crc: '2A3B4C5D' },
  ];

  // 1) Direct evaluateMatchAndNaming with single filename, dirNoExt + fileName, and dirWithExt + fileName
  for (const { ep, crc } of samples) {
    const fileName = `[Gecko] Fabulous Beasts - S06E${ep} [BILI.WEB-DL 1080P HEVC, AAC, M-SUB][${crc}].mkv`;
    const dirNoExt = fileName.replace(/\.mkv$/, '');
    for (const note of [fileName, `${dirNoExt} ${fileName}`, `${fileName} ${fileName}`]) {
      const ev = evaluateMatchAndNaming({
        subTitle: '有兽焉',
        alias: 'Fabulous Beasts, You Shou Yan',
        subYear: '2023',
        tmdbId: 224604,
        mediaType: 'tv',
        genres: ['动画'],
        region: '华语',
        totalEps: 72,
        airedEps: 72,
        seasonMap: fbSeasonMap,
        minScore: 0.72,
        note,
        fileNameOnly: fileName,
        ext: 'mkv',
      });
      assert.equal(ev.verdict, 'auto_transfer', `S06E${ep} (${crc}) expected auto_transfer, got ${ev.verdict} (score=${ev.score})`);
      assert.ok(ev.score >= 0.92, `S06E${ep} (${crc}) expected score >= 0.92, got ${ev.score}`);
      assert.equal(ev.season, 6);
      assert.equal(ev.episode, ep);
      assert.equal(ev.season_dir, 'Season 06');
      assert.equal(ev.is_special, false);
    }
  }

  // 2) Full mocked archive115StagingReal where 115 wraps each file in an identically-named folder
  const origFetch = globalThis.fetch;
  const drive = createMock115Drive();
  const stagingCid = drive.addDir('910001', '0', '中转暂存');
  const libraryCid = drive.addDir('920001', '0', '媒体库');
  for (let i = 0; i < samples.length; i++) {
    const { ep, crc } = samples[i];
    const fn = `[Gecko] Fabulous Beasts - S06E${ep} [BILI.WEB-DL 1080P HEVC, AAC, M-SUB][${crc}].mkv`;
    const wrapCid = drive.addDir(String(911001 + i), stagingCid, fn.replace(/\.mkv$/, ''));
    drive.addFile(String(912001 + i), wrapCid, fn, 320_000_000, `SHA_FB_${ep}`);
  }

  const subFb: Subscription = {
    id: 47,
    title: '有兽焉',
    official: '有兽焉',
    alias: 'Fabulous Beasts, You Shou Yan',
    year: '2023',
    tmdb_id: 224604,
    media_type: 'tv',
    genres: ['动画'],
    region: '华语',
    status: 'active',
    total_eps: 72,
    aired_eps: 72,
    season_map: fbSeasonMap,
    include_words: '',
    exclude_words: '',
    year_strict: false,
  } as Subscription;

  try {
    registerCloud115IndexBackend(null);
    clear115DirCache();
    reset115RateLimitState();
    globalThis.fetch = drive.mockFetch;
    const res = await runWith115Priority('high', () =>
      archive115StagingReal({
        cookie: 'UID=mock_fx16',
        stagingCid,
        libraryRootCid: libraryCid,
        subs: [subFb],
        categoryDirs: { movie: '电影', tv: '剧集', anime: '动漫', documentary: '纪录片' },
        minScore: 0.72,
        dry: false,
      })
    );
    assert.equal(res.ok, true, res.msg);
    assert.equal(res.scannedVideos, 3);
    assert.equal(res.matchedCount, 3);
    assert.equal(res.archivedCount, 3);
    assert.equal(res.unmatchedCount, 0);
    assert.equal(res.preview.every((p) => p.targetPath.endsWith('有兽焉 (2023) {tmdb-224604}/Season 06')), true);
    assert.deepEqual(
      res.preview.map((p) => p.finalName).sort(),
      [
        '有兽焉 (2023) - S06E05.1080P.WEB-DL.HEVC.AAC.mkv',
        '有兽焉 (2023) - S06E10.1080P.WEB-DL.HEVC.AAC.mkv',
        '有兽焉 (2023) - S06E12.1080P.WEB-DL.HEVC.AAC.mkv',
      ]
    );
    // All 3 emptied wrapper folders in staging must be cleaned
    assert.equal(drive.listChildren(stagingCid).length, 0);
  } finally {
    globalThis.fetch = origFetch;
    reset115RateLimitState();
  }
});

// FX-17: Perfect World Movie (完美世界剧场版 火之灰烬 #65) matches 01/02/03 -> S01E01-E03 + 2160p priority / 1080p dedup skip
test('FX-17: Perfect World Movie 01/02/03 matches #65 as S01E01-E03 and keeps 2160p while skipping 1080p duplicates', async () => {
  const pwMovieSeasonMap: TmdbSeasonInfo[] = [{ season_number: 1, episode_count: 4, aired_episode_count: 4 }];
  const pwTvSeasonMap: TmdbSeasonInfo[] = [{ season_number: 1, episode_count: 260, aired_episode_count: 260 }];

  // 1) Matcher & safety checks: 01/02/03 match #65 (NOT regular TV 完美世界) as regular Season 01 E01/E02/E03
  for (const ep of ['01', '02', '03']) {
    const fn2160 = `完美世界剧场版${ep}.2160p.WEB-DL.H265.AAC.mp4`;
    const evMovie = evaluateMatchAndNaming({
      subTitle: '完美世界剧场版 火之灰烬',
      alias: '',
      subYear: '2024',
      tmdbId: 271413,
      mediaType: 'tv',
      genres: ['动画'],
      region: '华语',
      totalEps: 4,
      airedEps: 4,
      seasonMap: pwMovieSeasonMap,
      minScore: 0.72,
      note: `完美世界剧场版.2160p ${fn2160}`,
      fileNameOnly: fn2160,
      ext: 'mp4',
    });
    assert.equal(evMovie.verdict, 'auto_transfer', `EP${ep} expected auto_transfer, got ${evMovie.verdict} (${evMovie.score})`);
    assert.equal(evMovie.season, 1);
    assert.equal(evMovie.episode, ep);
    assert.equal(evMovie.is_special, false, `EP${ep} must NOT be routed to Season 00 Specials`);
    assert.equal(evMovie.season_dir, 'Season 01');

    const safe = checkPerFileIngestSafety({
      fileName: fn2160,
      mediaType: 'tv',
      season: evMovie.season,
      episode: evMovie.episode,
      isSpecial: evMovie.is_special,
      seasonMap: pwMovieSeasonMap,
      totalEps: 4,
      airedEps: 4,
    });
    assert.equal(safe.ok, true);

    // Main TV series 完美世界 without specialsCatalog (or on untitled 完美世界剧场版01 without subtitle) must NOT auto-transfer
    const evTv = evaluateMatchAndNaming({
      subTitle: '完美世界',
      subYear: '2021',
      tmdbId: 124101,
      mediaType: 'tv',
      genres: ['动画'],
      region: '华语',
      totalEps: 260,
      airedEps: 260,
      seasonMap: pwTvSeasonMap,
      minScore: 0.72,
      note: `完美世界剧场版.2160p ${fn2160}`,
      fileNameOnly: fn2160,
      ext: 'mp4',
    });
    assert.equal(evTv.verdict, 'rejected', 'Main TV sub 完美世界 must reject 完美世界剧场版');
  }

  // 2) Same-batch classifyIncomingAgainstExisting115Folder keeps 2160p even when 1080p appears first
  const batchCheck = classifyIncomingAgainstExisting115Folder(
    [
      {
        file: { fid: '101', cid: '1', pickCode: 'p1', name: '完美世界剧场版01.1080p.mp4', isDir: false, size: 600_000_000 },
        finalName: '完美世界剧场版 火之灰烬 (2024) - S01E01.1080P.mp4',
        isVideo: true,
      },
      {
        file: { fid: '201', cid: '1', pickCode: 'p2', name: '完美世界剧场版01.2160p.mp4', isDir: false, size: 1_800_000_000 },
        finalName: '完美世界剧场版 火之灰烬 (2024) - S01E01.2160P.mp4',
        isVideo: true,
      },
    ],
    [],
    'tv'
  );
  assert.equal(batchCheck.keepItems.length, 1);
  assert.equal(batchCheck.keepItems[0].file.fid, '201', '2160p must win over 1080p in same-batch dedup');
  assert.equal(batchCheck.skipItems.length, 1);
  assert.equal(batchCheck.skipItems[0].file.fid, '101');

  // 3) Full mocked archive115StagingReal with 1080p folder listed BEFORE 2160p folder & upgradeDeleteOld=false
  const origFetch = globalThis.fetch;
  const drive = createMock115Drive();
  const stagingCid = drive.addDir('930001', '0', '中转暂存');
  const libraryCid = drive.addDir('940001', '0', '媒体库');
  // Put 1080p folder FIRST to verify order-independent quality priority
  const dir1080 = drive.addDir('931001', stagingCid, '完美世界剧场版');
  const dir2160 = drive.addDir('931002', stagingCid, '完美世界剧场版.2160p');
  for (let i = 1; i <= 3; i++) {
    const ep = String(i).padStart(2, '0');
    drive.addFile(String(932000 + i), dir1080, `完美世界剧场版${ep}.1080p.WEB-DL.H264.AAC.mp4`, 650_000_000, `SHA_PW_1080_${ep}`);
    drive.addFile(String(933000 + i), dir2160, `完美世界剧场版${ep}.2160p.WEB-DL.H265.AAC.mp4`, 1_900_000_000, `SHA_PW_2160_${ep}`);
  }

  const subPwMovie: Subscription = {
    id: 65,
    title: '完美世界剧场版 火之灰烬',
    official: '完美世界剧场版 火之灰烬',
    alias: '',
    year: '2024',
    tmdb_id: 271413,
    media_type: 'tv',
    genres: ['动画'],
    region: '华语',
    status: 'active',
    total_eps: 4,
    aired_eps: 4,
    season_map: pwMovieSeasonMap,
    include_words: '',
    exclude_words: '',
    year_strict: false,
  } as Subscription;

  const subPwTv: Subscription = {
    id: 12,
    title: '完美世界',
    official: '完美世界',
    alias: '',
    year: '2021',
    tmdb_id: 124101,
    media_type: 'tv',
    genres: ['动画'],
    region: '华语',
    status: 'active',
    total_eps: 260,
    aired_eps: 260,
    season_map: pwTvSeasonMap,
    include_words: '',
    exclude_words: '',
    year_strict: false,
  } as Subscription;

  try {
    registerCloud115IndexBackend(null);
    clear115DirCache();
    reset115RateLimitState();
    globalThis.fetch = drive.mockFetch;

    // Dry preview must show only the 3 winning 2160p files
    const dryRes = await runWith115Priority('high', () =>
      archive115StagingReal({
        cookie: 'UID=mock_fx17_dry',
        stagingCid,
        libraryRootCid: libraryCid,
        subs: [subPwTv, subPwMovie],
        categoryDirs: { movie: '电影', tv: '剧集', anime: '动漫', documentary: '纪录片' },
        minScore: 0.72,
        upgradeDeleteOld: false,
        dry: true,
      })
    );
    assert.equal(dryRes.ok, true);
    assert.equal(dryRes.scannedVideos, 6);
    assert.equal(dryRes.preview.length, 3);
    assert.equal(dryRes.preview.every((p) => p.finalName.includes('.2160P.')), true);

    // Real run must archive ONLY the 3 2160p files and skip/delete the 3 1080p dupes
    const res = await runWith115Priority('high', () =>
      archive115StagingReal({
        cookie: 'UID=mock_fx17_real',
        stagingCid,
        libraryRootCid: libraryCid,
        subs: [subPwTv, subPwMovie],
        categoryDirs: { movie: '电影', tv: '剧集', anime: '动漫', documentary: '纪录片' },
        minScore: 0.72,
        upgradeDeleteOld: false,
        dry: false,
      })
    );
    assert.equal(res.ok, true, res.msg);
    assert.equal(res.scannedVideos, 6);
    assert.equal(res.archivedCount, 3, 'Only the 3 2160p episodes must be archived (never all 6)');
    assert.equal(res.unmatchedCount, 0);
    assert.ok(res.msg.includes('跳过库内重复并清理 3 个'), `Expected dup skip count in msg, got: ${res.msg}`);
    // Verify 1080p files were deleted and NOT moved to library
    assert.equal(drive.deletedFids.includes('932001'), true);
    assert.equal(drive.deletedFids.includes('932002'), true);
    assert.equal(drive.deletedFids.includes('932003'), true);
    const archivedFiles = [...drive.nodes.values()].filter((n) => !n.isDir);
    assert.equal(archivedFiles.length, 3);
    assert.deepEqual(
      archivedFiles.map((f) => f.name).sort(),
      [
        '完美世界剧场版 火之灰烬 (2024) - S01E01.2160P.WEB-DL.H265.AAC.mp4',
        '完美世界剧场版 火之灰烬 (2024) - S01E02.2160P.WEB-DL.H265.AAC.mp4',
        '完美世界剧场版 火之灰烬 (2024) - S01E03.2160P.WEB-DL.H265.AAC.mp4',
      ]
    );
    assert.equal(drive.listChildren(stagingCid).length, 0, 'Both emptied staging folders must be cleaned');
  } finally {
    globalThis.fetch = origFetch;
    reset115RateLimitState();
  }
});

// FX-18: History Cat (如果历史是一群喵 #44) 第九季第11第 -> S09E11 passes; 合集篇 held by safety gate; 嫂子直播-*.mp4 + ad files/dirs cleaned as junk
test('FX-18: History Cat 第九季第11第 parses S09E11, 合集篇 stays blocked, and ad video/files/dirs are cleaned without false positives', async () => {
  const catSeasonMap: TmdbSeasonInfo[] = Array.from({ length: 12 }, (_, i) => ({
    season_number: i + 1,
    episode_count: 13,
    aired_episode_count: 13,
  }));

  // 1) "第九季第11第陈桥兵变" (omitted 集) parses S09E11 and passes safety gate
  const epFn = '[简单动漫36dm.org][国漫]如果历史是一群喵 第九季第11第陈桥兵变无水印高清下载.mp4';
  const epDir = epFn.replace(/\.mp4$/, '');
  const evEp = evaluateMatchAndNaming({
    subTitle: '如果历史是一群喵',
    subYear: '2018',
    tmdbId: 116042,
    mediaType: 'tv',
    genres: ['动画'],
    region: '华语',
    totalEps: 156,
    airedEps: 156,
    seasonMap: catSeasonMap,
    minScore: 0.72,
    note: `${epDir} ${epFn}`,
    fileNameOnly: epFn,
    ext: 'mp4',
  });
  assert.equal(evEp.verdict, 'auto_transfer');
  assert.equal(evEp.season, 9);
  assert.equal(evEp.episode, '11');
  assert.equal(evEp.season_dir, 'Season 09');
  assert.equal(evEp.is_special, false);
  const epSafe = checkPerFileIngestSafety({
    fileName: epFn,
    mediaType: 'tv',
    season: evEp.season,
    episode: evEp.episode,
    isSpecial: evEp.is_special,
    seasonMap: catSeasonMap,
    totalEps: 156,
    airedEps: 156,
  });
  assert.equal(epSafe.ok, true);

  // 2) "如果历史是一群喵 合集篇 1080P.mp4" has no episode number -> MUST be blocked by safety gate (never S01E01)
  const compFn = '如果历史是一群喵 合集篇 1080P.mp4';
  const evComp = evaluateMatchAndNaming({
    subTitle: '如果历史是一群喵',
    subYear: '2018',
    tmdbId: 116042,
    mediaType: 'tv',
    genres: ['动画'],
    region: '华语',
    totalEps: 156,
    airedEps: 156,
    seasonMap: catSeasonMap,
    minScore: 0.72,
    note: compFn,
    fileNameOnly: compFn,
    ext: 'mp4',
  });
  assert.equal(evComp.episode, null);
  assert.equal(evComp.is_special, false);
  const compSafe = checkPerFileIngestSafety({
    fileName: compFn,
    mediaType: 'tv',
    season: evComp.season,
    episode: evComp.episode,
    isSpecial: evComp.is_special,
    seasonMap: catSeasonMap,
    totalEps: 156,
    airedEps: 156,
  });
  assert.equal(compSafe.ok, false, '合集篇 without episode number must be blocked by safety gate');
  assert.ok((compSafe.reason || '').includes('缺少有效集号'));
  // Even without totalEps/seasonMap, compilation file 合集篇 must still be blocked from becoming S01E01
  const compSafeBare = checkPerFileIngestSafety({
    fileName: compFn,
    mediaType: 'tv',
    season: 1,
    episode: null,
    isSpecial: false,
  });
  assert.equal(compSafeBare.ok, false);

  // 3) Ad junk detection (positive hits + strict negative guards for normal videos/folders)
  assert.equal(isAdJunkVideoFile('嫂子直播-uuf36.com.mp4'), true);
  assert.equal(isScrapedJunkFile('嫂子直播-uuf36.com.mp4'), true);
  assert.equal(isAdJunkFile('蜂窝加速器.html'), true);
  assert.equal(isAdJunkFile('台湾UU聊天室.jpg'), true);
  assert.equal(isAdJunkFile('导航.url'), true);
  assert.equal(isAdJunkFile('莆田鞋工厂直销.txt'), true);
  assert.equal(isAdJunkFile('微信扫一扫.png'), true);
  assert.equal(isAdJunkFile('关注公众号免费领.jpg'), true);
  assert.equal(isAdJunkDir('台湾UU聊天室'), true);
  assert.equal(isScrapedJunkDir('台湾UU聊天室'), true);
  assert.equal(isScrapedJunkDir('蜂窝加速器'), true);
  assert.equal(isScrapedJunkDir('莆田鞋'), true);
  assert.equal(isScrapedJunkDir('微信公众号'), true);
  assert.equal(isScrapedJunkDir('福利导航'), true);

  // Normal videos & folders must NEVER be misclassified as ad junk
  assert.equal(isAdJunkVideoFile(epFn), false);
  assert.equal(isAdJunkVideoFile(compFn), false);
  assert.equal(isAdJunkVideoFile('死亡直播 (2007).1080p.BluRay.mkv'), false);
  assert.equal(isAdJunkVideoFile('深夜直播.S01E01.1080p.mp4'), false);
  assert.equal(isAdJunkVideoFile('聊天室 (2010).1080p.BluRay.mkv'), false);
  assert.equal(isScrapedJunkFile('死亡直播 (2007).1080p.BluRay.mkv'), false);
  assert.equal(isScrapedJunkDir('死亡直播 (2007)'), false);
  assert.equal(isScrapedJunkDir('聊天室 (2010) {tmdb-45162}'), false);
  assert.equal(isScrapedJunkDir('直播间'), false);
  assert.equal(isScrapedJunkDir(epDir), false);

  // 4) Full mocked archive115StagingReal E2E: S09E11 archived, 合集篇 held, ad video + ad files/dirs + junk-only folder deleted
  const origFetch = globalThis.fetch;
  const drive = createMock115Drive();
  const stagingCid = drive.addDir('950001', '0', '中转暂存');
  const libraryCid = drive.addDir('960001', '0', '媒体库');

  // Folder 1: real episode + ad video + ad html/jpg/url/png + ad subdir
  const f1 = drive.addDir('951001', stagingCid, epDir);
  drive.addFile('952001', f1, epFn, 180_000_000, 'SHA_CAT_S9E11');
  drive.addFile('952002', f1, '嫂子直播-uuf36.com.mp4', 54_000_000, 'SHA_AD_VID1');
  drive.addFile('952003', f1, '蜂窝加速器.html', 2048);
  drive.addFile('952004', f1, '台湾UU聊天室.jpg', 45_000);
  drive.addFile('952005', f1, '导航.url', 512);
  drive.addFile('952006', f1, '微信扫一扫.png', 28_000);
  drive.addDir('952007', f1, '台湾UU聊天室');

  // Folder 2: compilation file without episode number (must stay in staging, never mis-archived as S01E01)
  const f2 = drive.addDir('951002', stagingCid, '如果历史是一群喵 合集篇 1080P');
  drive.addFile('952010', f2, compFn, 950_000_000, 'SHA_CAT_COMP');

  // Folder 3: junk-only remnant folder (only ad video + ad text -> must be cleaned & dir deleted)
  const f3 = drive.addDir('951003', stagingCid, '历史残留垃圾目录');
  drive.addFile('952020', f3, '嫂子直播-uuf36.com.mp4', 54_000_000, 'SHA_AD_VID2');
  drive.addFile('952021', f3, '莆田鞋工厂直销.txt', 1024);

  const subCat: Subscription = {
    id: 44,
    title: '如果历史是一群喵',
    official: '如果历史是一群喵',
    alias: '',
    year: '2018',
    tmdb_id: 116042,
    media_type: 'tv',
    genres: ['动画'],
    region: '华语',
    status: 'active',
    total_eps: 156,
    aired_eps: 156,
    season_map: catSeasonMap,
    include_words: '',
    exclude_words: '',
    year_strict: false,
  } as Subscription;

  try {
    registerCloud115IndexBackend(null);
    clear115DirCache();
    reset115RateLimitState();
    globalThis.fetch = drive.mockFetch;
    const res = await runWith115Priority('high', () =>
      archive115StagingReal({
        cookie: 'UID=mock_fx18',
        stagingCid,
        libraryRootCid: libraryCid,
        subs: [subCat],
        categoryDirs: { movie: '电影', tv: '剧集', anime: '动漫', documentary: '纪录片' },
        minScore: 0.72,
        dry: false,
      })
    );
    assert.equal(res.ok, true, res.msg);
    assert.equal(res.scannedVideos, 2, 'Ad videos must NOT be scanned as normal videos');
    assert.equal(res.matchedCount, 1);
    assert.equal(res.archivedCount, 1);
    assert.equal(res.unmatchedCount, 1);
    assert.equal(res.junkCleaned, 8, 'All 6 junk entries in f1 + 2 junk entries in f3 must be cleaned');
    assert.equal(res.preview.length, 1);
    assert.equal(res.preview[0].finalName, '如果历史是一群喵 (2018) - S09E11.mp4');
    assert.ok(res.preview[0].targetPath.endsWith('如果历史是一群喵 (2018) {tmdb-116042}/Season 09'));

    // Ad video & ad files deleted; f1 and f3 emptied and deleted; f2 holding 合集篇 preserved
    assert.equal(drive.nodes.has('952002'), false, 'Ad video 嫂子直播-uuf36.com.mp4 in f1 must be deleted');
    assert.equal(drive.nodes.has('952020'), false, 'Ad video 嫂子直播-uuf36.com.mp4 in f3 must be deleted');
    assert.equal(drive.nodes.has(f1), false, 'Emptied episode folder f1 must be deleted');
    assert.equal(drive.nodes.has(f3), false, 'Emptied junk-only folder f3 must be deleted');
    assert.equal(drive.nodes.has(f2), true, 'Folder f2 holding 合集篇 must remain intact');
    assert.equal(drive.nodes.has('952010'), true, '合集篇 video must remain in staging, never deleted or archived as S01E01');
    assert.equal(drive.nodes.get('952010')?.pid, f2);
  } finally {
    globalThis.fetch = origFetch;
    reset115RateLimitState();
  }
});

// FX-19: Order-independent subscription tie-break (#65 火之灰烬 tv vs #73 九劫焚天 movie) + movie dedup protection
test('FX-19: Subscription tie-break selects #65 火之灰烬 regardless of subs order and movie dedup preserves distinct files', async () => {
  const pwFireSeasonMap: TmdbSeasonInfo[] = [{ season_number: 1, episode_count: 4, aired_episode_count: 4 }];
  const subPwFire: Subscription = {
    id: 65,
    title: '完美世界剧场版 火之灰烬',
    official: '完美世界剧场版 火之灰烬',
    alias: '',
    year: '2024',
    tmdb_id: 271413,
    media_type: 'tv',
    genres: ['动画'],
    region: '华语',
    status: 'active',
    total_eps: 4,
    aired_eps: 4,
    season_map: pwFireSeasonMap,
    include_words: '',
    exclude_words: '',
    year_strict: false,
  } as Subscription;

  const subPwJiuJie: Subscription = {
    id: 73,
    title: '完美世界剧场版 九劫焚天',
    official: '完美世界剧场版 九劫焚天',
    alias: '',
    year: '2026',
    tmdb_id: 1598732,
    media_type: 'movie',
    genres: ['动画'],
    region: '华语',
    status: 'active',
    total_eps: 1,
    aired_eps: 1,
    include_words: '',
    exclude_words: '',
    year_strict: false,
  } as Subscription;

  // 1) Verify both subs produce the exact same score on untitled 完美世界剧场版01..03,
  //    and compareSubscriptionMatchCandidates strictly prefers #65 (TV with parsed episode) in BOTH directions.
  for (const ep of ['01', '02', '03']) {
    const fn = `完美世界剧场版${ep}.2160p.WEB-DL.H265.AAC.mp4`;
    const note = `完美世界剧场版.2160p ${fn}`;
    const evFire = evaluateMatchAndNaming({
      subTitle: subPwFire.official,
      subYear: subPwFire.year,
      tmdbId: subPwFire.tmdb_id,
      mediaType: 'tv',
      genres: subPwFire.genres,
      region: subPwFire.region,
      totalEps: subPwFire.total_eps,
      airedEps: subPwFire.aired_eps,
      seasonMap: subPwFire.season_map,
      minScore: 0.72,
      note,
      fileNameOnly: fn,
      ext: 'mp4',
    });
    const evJiuJie = evaluateMatchAndNaming({
      subTitle: subPwJiuJie.official,
      subYear: subPwJiuJie.year,
      tmdbId: subPwJiuJie.tmdb_id,
      mediaType: 'movie',
      genres: subPwJiuJie.genres,
      region: subPwJiuJie.region,
      minScore: 0.72,
      note,
      fileNameOnly: fn,
      ext: 'mp4',
    });
    assert.equal(evFire.verdict, 'auto_transfer');
    assert.equal(evJiuJie.verdict, 'auto_transfer');
    assert.equal(evFire.score, evJiuJie.score, `EP${ep} should tie in raw score (${evFire.score} vs ${evJiuJie.score})`);
    assert.ok(
      compareSubscriptionMatchCandidates(
        { sub: subPwFire, ev: evFire, fileName: fn },
        { sub: subPwJiuJie, ev: evJiuJie, fileName: fn }
      ) > 0,
      `EP${ep}: #65 tv must beat #73 movie`
    );
    assert.ok(
      compareSubscriptionMatchCandidates(
        { sub: subPwJiuJie, ev: evJiuJie, fileName: fn },
        { sub: subPwFire, ev: evFire, fileName: fn }
      ) < 0,
      `EP${ep}: comparator must be antisymmetric`
    );
  }

  // Full-title subtitle hit must beat main-title-only hit even if scores were equal
  const fnJiuJie = '完美世界剧场版 九劫焚天.2160p.WEB-DL.H265.mp4';
  const evFireOnJiuJie = evaluateMatchAndNaming({
    subTitle: subPwFire.official,
    subYear: subPwFire.year,
    tmdbId: subPwFire.tmdb_id,
    mediaType: 'tv',
    genres: subPwFire.genres,
    region: subPwFire.region,
    note: fnJiuJie,
    fileNameOnly: fnJiuJie,
    ext: 'mp4',
  });
  const evJiuJieOnJiuJie = evaluateMatchAndNaming({
    subTitle: subPwJiuJie.official,
    subYear: subPwJiuJie.year,
    tmdbId: subPwJiuJie.tmdb_id,
    mediaType: 'movie',
    genres: subPwJiuJie.genres,
    region: subPwJiuJie.region,
    note: fnJiuJie,
    fileNameOnly: fnJiuJie,
    ext: 'mp4',
  });
  assert.ok(
    compareSubscriptionMatchCandidates(
      { sub: subPwJiuJie, ev: { ...evJiuJieOnJiuJie, score: 0.9 }, fileName: fnJiuJie },
      { sub: subPwFire, ev: { ...evFireOnJiuJie, score: 0.9, episode: '01' }, fileName: fnJiuJie }
    ) > 0,
    'Exact full-title subtitle match must beat partial main-title match on equal score'
  );

  // 2) Full mocked archive115StagingReal with BOTH subs orders: [#65, #73] AND [#73, #65]
  //    Pre-populate #73 九劫焚天 directory in library with its existing 4K movie to replicate the production incident.
  const origFetch = globalThis.fetch;
  for (const [label, subsOrder] of [
    ['[#65, #73]', [subPwFire, subPwJiuJie]],
    ['[#73, #65]', [subPwJiuJie, subPwFire]],
  ] as Array<[string, Subscription[]]>) {
    const drive = createMock115Drive();
    const stagingCid = drive.addDir('970001', '0', '中转暂存');
    const libraryCid = drive.addDir('980001', '0', '媒体库');
    // Existing movie directory for #73 九劫焚天 with 1 existing 4K file
    const movieCatCid = drive.addDir('980101', libraryCid, '电影');
    const aniMovieCid = drive.addDir('980102', movieCatCid, '动画电影');
    const jiuJieDirCid = drive.addDir('980103', aniMovieCid, '完美世界剧场版 九劫焚天 (2026) {tmdb-1598732}');
    const jiuJieExistingFid = drive.addFile(
      '980201',
      jiuJieDirCid,
      '完美世界剧场版 九劫焚天 (2026).4K.WEB-DL.H265.mp4',
      2_400_000_000,
      'SHA_JIUJIE_4K'
    );

    // 6 staging files: 01/02/03 in both 1080p (listed first) and 2160p
    const dir1080 = drive.addDir('971001', stagingCid, '完美世界剧场版');
    const dir2160 = drive.addDir('971002', stagingCid, '完美世界剧场版.2160p');
    for (let i = 1; i <= 3; i++) {
      const ep = String(i).padStart(2, '0');
      drive.addFile(String(972000 + i), dir1080, `完美世界剧场版${ep}.1080p.WEB-DL.H264.AAC.mp4`, 650_000_000, `SHA_FX19_1080_${ep}`);
      drive.addFile(String(973000 + i), dir2160, `完美世界剧场版${ep}.2160p.WEB-DL.H265.AAC.mp4`, 1_900_000_000, `SHA_FX19_2160_${ep}`);
    }

    try {
      registerCloud115IndexBackend(null);
      clear115DirCache();
      reset115RateLimitState();
      globalThis.fetch = drive.mockFetch;

      const res = await runWith115Priority('high', () =>
        archive115StagingReal({
          cookie: `UID=mock_fx19_${label}`,
          stagingCid,
          libraryRootCid: libraryCid,
          subs: subsOrder,
          categoryDirs: { movie: '电影', tv: '剧集', anime: '动漫', documentary: '纪录片' },
          minScore: 0.72,
          upgradeDeleteOld: false,
          dry: false,
        })
      );

      assert.equal(res.ok, true, `${label}: ${res.msg}`);
      assert.equal(res.scannedVideos, 6, `${label}: scannedVideos`);
      assert.equal(res.archivedCount, 3, `${label}: must archive 3 winning 2160p episodes to #65, not delete all 6`);
      assert.equal(res.unmatchedCount, 0, `${label}: unmatchedCount`);
      assert.equal(
        res.preview.every((p) => p.matchedBy === '订阅 #65' && p.targetPath.endsWith('完美世界剧场版 火之灰烬 (2024) {tmdb-271413}/Season 01')),
        true,
        `${label}: every preview item must match #65 火之灰烬 Season 01, got ${JSON.stringify(res.preview)}`
      );
      // 1080p dupes skipped/deleted; 2160p files kept and renamed to S01E01-E03
      assert.equal(drive.deletedFids.includes('972001'), true, `${label}: 1080p E01 skipped`);
      assert.equal(drive.deletedFids.includes('972002'), true, `${label}: 1080p E02 skipped`);
      assert.equal(drive.deletedFids.includes('972003'), true, `${label}: 1080p E03 skipped`);
      assert.equal(drive.deletedFids.includes('973001'), false, `${label}: 2160p E01 must NOT be deleted`);
      assert.equal(drive.deletedFids.includes('973002'), false, `${label}: 2160p E02 must NOT be deleted`);
      assert.equal(drive.deletedFids.includes('973003'), false, `${label}: 2160p E03 must NOT be deleted`);

      const allFiles = [...drive.nodes.values()].filter((n) => !n.isDir);
      assert.equal(allFiles.length, 4, `${label}: 3 archived #65 episodes + 1 untouched #73 movie`);
      const fireFiles = allFiles.filter((f) => f.pid !== jiuJieDirCid).map((f) => f.name).sort();
      assert.deepEqual(fireFiles, [
        '完美世界剧场版 火之灰烬 (2024) - S01E01.2160P.WEB-DL.H265.AAC.mp4',
        '完美世界剧场版 火之灰烬 (2024) - S01E02.2160P.WEB-DL.H265.AAC.mp4',
        '完美世界剧场版 火之灰烬 (2024) - S01E03.2160P.WEB-DL.H265.AAC.mp4',
      ]);

      // #73 九劫焚天 directory and its existing 4K movie must be completely untouched
      assert.equal(drive.nodes.has(jiuJieDirCid), true, `${label}: #73 folder must remain intact`);
      assert.equal(drive.nodes.has(jiuJieExistingFid), true, `${label}: #73 existing 4K file must NOT be deleted`);
      assert.equal(drive.listChildren(jiuJieDirCid).length, 1, `${label}: #73 folder must still contain only its 1 original movie`);
      assert.equal(drive.listChildren(stagingCid).length, 0, `${label}: staging folders must be emptied`);
    } finally {
      globalThis.fetch = origFetch;
      reset115RateLimitState();
    }
  }

  // 3) Movie dedup protection: extractEpisodeKeyFromFile returns null for movie;
  //    classifyIncomingAgainstExisting115Folder & archive115StagingReal MUST NOT delete distinct movie files in same folder,
  //    while still deduplicating exact same-SHA1 and exact same-stem copies.
  assert.equal(extractEpisodeKeyFromFile('完美世界剧场版 九劫焚天 (2026).4K.mp4', 'movie'), null);

  const existingMovieFiles = [
    {
      fid: 'm_ex_1',
      cid: 'm_dir',
      pickCode: 'pc_m_ex_1',
      name: '完美世界剧场版 九劫焚天 (2026).4K.WEB-DL.H265.mp4',
      isDir: false,
      size: 2_400_000_000,
      sha1: 'SHA_MOVIE_ORIGINAL',
    },
  ];
  const movieDedupRes = classifyIncomingAgainstExisting115Folder(
    [
      {
        // Different video / another edition or another movie landing in same directory -> MUST KEEP!
        file: {
          fid: 'm_in_diff',
          cid: 'st_dir',
          pickCode: 'pc_m_in_diff',
          name: '另一部剧场版.2160p.mp4',
          isDir: false,
          size: 1_800_000_000,
          sha1: 'SHA_MOVIE_DIFFERENT',
        },
        finalName: '另一部剧场版 (2025).2160P.mp4',
        isVideo: true,
      },
      {
        // Different resolution / distinct stem -> MUST KEEP (never treated as same epKey='movie')
        file: {
          fid: 'm_in_1080',
          cid: 'st_dir',
          pickCode: 'pc_m_in_1080',
          name: '完美世界剧场版 九劫焚天.1080p.mp4',
          isDir: false,
          size: 1_100_000_000,
          sha1: 'SHA_MOVIE_1080P',
        },
        finalName: '完美世界剧场版 九劫焚天 (2026).1080P.mp4',
        isVideo: true,
      },
      {
        // Exact same SHA-1 -> MUST SKIP
        file: {
          fid: 'm_in_same_sha',
          cid: 'st_dir',
          pickCode: 'pc_m_in_same_sha',
          name: 'copy_same_sha.mp4',
          isDir: false,
          size: 2_400_000_000,
          sha1: 'SHA_MOVIE_ORIGINAL',
        },
        finalName: '不同文件名但同SHA1.mp4',
        isVideo: true,
      },
      {
        // Exact same canonical stem (with (1) collision suffix) & similar size -> MUST SKIP
        file: {
          fid: 'm_in_same_stem',
          cid: 'st_dir',
          pickCode: 'pc_m_in_same_stem',
          name: '完美世界剧场版 九劫焚天 (2026).4K.WEB-DL.H265(1).mp4',
          isDir: false,
          size: 2_380_000_000,
          sha1: 'SHA_MOVIE_STEM_COLLISION',
        },
        finalName: '完美世界剧场版 九劫焚天 (2026).4K.WEB-DL.H265(1).mp4',
        isVideo: true,
      },
    ],
    existingMovieFiles,
    'movie'
  );
  assert.deepEqual(
    movieDedupRes.keepItems.map((x) => x.file.fid).sort(),
    ['m_in_1080', 'm_in_diff'],
    'Movie dedup must keep distinct movie files in same target directory'
  );
  assert.deepEqual(
    movieDedupRes.skipItems.map((x) => x.file.fid).sort(),
    ['m_in_same_sha', 'm_in_same_stem'],
    'Movie dedup must still skip exact same-SHA1 and exact same-stem duplicates'
  );

  // Also verify select115DuplicateEpisodeDeletions never deletes a distinct second video in a movie folder even with deleteLowerQuality=true
  const movieFolderDels = select115DuplicateEpisodeDeletions(
    [
      existingMovieFiles[0],
      {
        fid: 'm_other_1',
        cid: 'm_dir',
        pickCode: 'pc_m_other_1',
        name: '完美世界剧场版 九劫焚天 (2026).1080P.mp4',
        isDir: false,
        size: 1_100_000_000,
        sha1: 'SHA_MOVIE_1080P',
      },
    ],
    'movie',
    { deleteLowerQuality: true }
  );
  assert.equal(movieFolderDels.length, 0, 'select115DuplicateEpisodeDeletions must not delete distinct videos in a movie folder');

  // 4) E2E archive115StagingReal movie folder test: existing 1 file in movie target dir, ingest another distinct video -> kept, NOT deleted
  const driveMovie = createMock115Drive();
  const stMovieCid = driveMovie.addDir('990001', '0', '中转暂存');
  const libMovieCid = driveMovie.addDir('991001', '0', '媒体库');
  const mCatCid = driveMovie.addDir('991101', libMovieCid, '电影');
  const mSubCatCid = driveMovie.addDir('991102', mCatCid, '动画电影');
  const mTargetDirCid = driveMovie.addDir('991103', mSubCatCid, '完美世界剧场版 九劫焚天 (2026) {tmdb-1598732}');
  driveMovie.addFile(
    '991201',
    mTargetDirCid,
    '完美世界剧场版 九劫焚天 (2026).4K.WEB-DL.H265.mp4',
    2_400_000_000,
    'SHA_MOVIE_E2E_EX'
  );
  driveMovie.addFile(
    '990201',
    stMovieCid,
    '完美世界剧场版 九劫焚天.1080p.WEB-DL.H264.AAC.mp4',
    1_100_000_000,
    'SHA_MOVIE_E2E_NEW'
  );

  try {
    registerCloud115IndexBackend(null);
    clear115DirCache();
    reset115RateLimitState();
    globalThis.fetch = driveMovie.mockFetch;

    const movieRes = await runWith115Priority('high', () =>
      archive115StagingReal({
        cookie: 'UID=mock_fx19_movie',
        stagingCid: stMovieCid,
        libraryRootCid: libMovieCid,
        subs: [subPwJiuJie],
        categoryDirs: { movie: '电影', tv: '剧集', anime: '动漫', documentary: '纪录片' },
        minScore: 0.72,
        upgradeDeleteOld: true,
        dry: false,
      })
    );
    assert.equal(movieRes.ok, true, movieRes.msg);
    assert.equal(movieRes.archivedCount, 1, 'Distinct incoming movie file must be archived, not dropped as duplicate');
    assert.equal(driveMovie.deletedFids.includes('990201'), false, 'Incoming distinct movie file must NOT be deleted');
    assert.equal(driveMovie.deletedFids.includes('991201'), false, 'Existing movie file must NOT be deleted');
    assert.equal(driveMovie.listChildren(mTargetDirCid).length, 2, 'Both distinct movie files must coexist in movie folder');
  } finally {
    globalThis.fetch = origFetch;
    reset115RateLimitState();
  }
});

// ============================================================================
// Round 5 Phase 1 Regression Tests (FX-20, FX-21, FX-22, FX-25)
// ============================================================================

// FX-20: TMDB Season 0 driver + Perfect World multi-part (火之灰烬 S00E01-E03) & single-part (九劫焚天 S00E04) auto-routing to main TV Season 00
test('FX-20: TMDB Season 0 catalog + Perfect World 火之灰烬 (S00E01-E03) & 九劫焚天 (S00E04) route cleanly to main TV Season 00', async () => {
  // 1) Round 5 config defaults match approved plan
  assert.equal(ROUND5_CONFIG_DEFAULTS.special_merge_to_tv_s00, true);
  assert.equal(ROUND5_CONFIG_DEFAULTS.strm_auto_clean_out_of_range, true);
  assert.equal(ROUND5_CONFIG_DEFAULTS.strm_dead_check_enable, true);
  assert.equal(ROUND5_CONFIG_DEFAULTS.job_strm_cloud_reconcile_hours, 24);

  // 2) mapTmdbItem exposes special_season_count while keeping season_map regular-only (>= 1)
  const mappedPw = mapTmdbItem(
    {
      id: 124101,
      name: '完美世界',
      first_air_date: '2021-04-23',
      number_of_seasons: 1,
      number_of_episodes: 260,
      status: 'Returning Series',
      origin_country: ['CN'],
      original_language: 'zh',
      genres: [{ id: 16, name: '动画' }],
      seasons: [
        { season_number: 0, episode_count: 4, name: '特别篇', air_date: '2024-09-14' },
        { season_number: 1, episode_count: 260, name: '第 1 季', air_date: '2021-04-23' },
      ],
    },
    'tv'
  );
  assert.equal(mappedPw.special_season_count, 4);
  assert.equal(mappedPw.season_map?.length, 1);
  assert.equal(mappedPw.season_map?.[0].season_number, 1);
  assert.equal(mappedPw.season_map?.[0].episode_count, 260);

  // 3) fetchTmdbSeasonEpisodes allows sn=0 (still rejects sn<0) & fetchTmdbSpecialsCatalogReal caches 12h + writes season_number=0 to DB writer
  const origFetch = globalThis.fetch;
  let tmdbCalls = 0;
  const dbWrites: Array<{ tmdbId: number; mediaType: string; seasonNumber: number; rows: Array<{ episode_number: number; air_date: string; title?: string }> }> = [];
  const mockDbWriter = {
    upsertEpisodeScheduleRows(
      tmdbId: number,
      mediaType: 'movie' | 'tv',
      seasonNumber: number,
      rows: Array<{ episode_number: number; air_date: string; title?: string; still_path?: string }>
    ) {
      dbWrites.push({ tmdbId, mediaType, seasonNumber, rows });
    },
  };

  try {
    clearTmdbSpecialsCatalogCache(124101);
    clearTmdbSpecialsCatalogCache(999123);
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      tmdbCalls += 1;
      if (url.includes('/tv/124101/season/0')) {
        return new Response(
          JSON.stringify({
            season_number: 0,
            episodes: [
              { episode_number: 1, name: '完美世界剧场版：火之灰烬（上）', air_date: '2024-09-14', still_path: '/s00e01.jpg' },
              { episode_number: 2, name: '完美世界剧场版：火之灰烬（中）', air_date: '2024-09-14', still_path: '/s00e02.jpg' },
              { episode_number: 3, name: '完美世界剧场版：火之灰烬（下）', air_date: '2024-09-14', still_path: '/s00e03.jpg' },
              { episode_number: 4, name: '完美世界剧场版：九劫焚天', air_date: '2026-01-10', still_path: '/s00e04.jpg' },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url.includes('/tv/999123/season/0')) {
        return new Response(JSON.stringify({ status_message: 'Not Found' }), { status: 404 });
      }
      return new Response('unexpected', { status: 500 });
    }) as typeof fetch;

    const negSn = await fetchTmdbSeasonEpisodes({
      base: 'https://api.themoviedb.org/3',
      apiKey: 'mock_key',
      tmdbId: 124101,
      seasonNumber: -1,
    });
    assert.equal(negSn.ok, false);

    const cat1 = await fetchTmdbSpecialsCatalogReal({
      base: 'https://api.themoviedb.org/3',
      apiKey: 'mock_key',
      tmdbId: 124101,
      db: mockDbWriter,
    });
    assert.equal(cat1.ok, true);
    assert.equal(cat1.fromCache, false);
    assert.equal(cat1.episodes.length, 4);
    assert.equal(cat1.episodes[0].season_number, 0);
    assert.equal(cat1.episodes[3].episode_number, 4);
    assert.equal(tmdbCalls, 1);
    assert.equal(dbWrites.length, 1);
    assert.equal(dbWrites[0].tmdbId, 124101);
    assert.equal(dbWrites[0].seasonNumber, 0);
    assert.equal(dbWrites[0].rows.length, 4);

    // Second call must hit 12h memory cache without extra fetch
    const cat2 = await fetchTmdbSpecialsCatalogReal({
      base: 'https://api.themoviedb.org/3',
      apiKey: 'mock_key',
      tmdbId: 124101,
      db: mockDbWriter,
    });
    assert.equal(cat2.ok, true);
    assert.equal(cat2.fromCache, true);
    assert.equal(cat2.episodes.length, 4);
    assert.equal(tmdbCalls, 1, '12h memory cache must prevent duplicate TMDB fetches');

    // 404 on show without Season 0 returns empty catalog cleanly
    const cat404 = await fetchTmdbSpecialsCatalogReal({
      base: 'https://api.themoviedb.org/3',
      apiKey: 'mock_key',
      tmdbId: 999123,
    });
    assert.equal(cat404.ok, true);
    assert.equal(cat404.episodes.length, 0);

    // 4) buildSpecialsEpisodeIndex groups multi-part and single-part specials accurately
    const idx = buildSpecialsEpisodeIndex(cat1.episodes, { showTitle: '完美世界', tmdbId: 124101 });
    assert.equal(idx.groups.length, 2);
    assert.equal(idx.groups[0].baseTitle, '火之灰烬');
    assert.deepEqual(idx.groups[0].episodeNumbers, [1, 2, 3]);
    assert.equal(idx.groups[0].isMultiPart, true);
    assert.deepEqual(idx.groups[0].years, ['2024']);
    assert.equal(idx.groups[1].baseTitle, '九劫焚天');
    assert.deepEqual(idx.groups[1].episodeNumbers, [4]);
    assert.equal(idx.groups[1].isMultiPart, false);
    assert.deepEqual(idx.groups[1].years, ['2026']);

    // Also verify numeric suffix variant ("火之灰烬", "火之灰烬2", "火之灰烬3" within 60 days)
    const idxNumVariant = buildSpecialsEpisodeIndex(
      [
        { episode_number: 1, name: '火之灰烬', air_date: '2024-09-14' },
        { episode_number: 2, name: '火之灰烬2', air_date: '2024-09-14' },
        { episode_number: 3, name: '火之灰烬3', air_date: '2024-09-14' },
      ],
      { showTitle: '完美世界', tmdbId: 124101 }
    );
    assert.equal(idxNumVariant.groups.length, 1);
    assert.deepEqual(idxNumVariant.groups[0].episodeNumbers, [1, 2, 3]);

    // 5) resolveTheatricalSpecialToTvSub + evaluateMatchAndNaming route 火之灰烬 01/02/03 -> S00E01..E03 & 九劫焚天 -> S00E04
    const pwSub: SpecialsTvSubCandidate = {
      id: 12,
      tmdb_id: 124101,
      media_type: 'tv',
      title: '完美世界',
      official: '完美世界',
      year: '2021',
      status: 'active',
      genres: ['动画'],
      region: '华语',
      specials: cat1.episodes,
    };
    const pwSeasonMap: TmdbSeasonInfo[] = [{ season_number: 1, episode_count: 260, aired_episode_count: 260 }];

    for (const [idxNum, fn, parent] of [
      ['01', '完美世界剧场版 火之灰烬 01.2160p.WEB-DL.H265.AAC.mp4', ''],
      ['02', '完美世界剧场版02.2160p.WEB-DL.H265.AAC.mp4', '完美世界剧场版 火之灰烬'],
      ['03', '完美世界剧场版 火之灰烬 (下).2160p.WEB-DL.H265.AAC.mp4', ''],
    ] as Array<[string, string, string]>) {
      const note = parent ? `${parent} ${fn}` : fn;
      const res = resolveTheatricalSpecialToTvSub({ note, fileNameOnly: fn, parentHint: parent || undefined, subs: [pwSub] });
      assert.equal(res.confidence, 'high', `Expected high confidence for ${note}, got ${res.confidence} (${res.reasonCode}: ${res.reason})`);
      assert.equal(res.season, 0);
      assert.equal(res.episodeStr, idxNum);
      assert.equal(res.matchedSub?.tmdb_id, 124101);

      const ev = evaluateMatchAndNaming({
        subTitle: '完美世界',
        subYear: '2021',
        tmdbId: 124101,
        mediaType: 'tv',
        genres: ['动画'],
        region: '华语',
        totalEps: 260,
        airedEps: 260,
        seasonMap: pwSeasonMap,
        minScore: 0.72,
        note,
        fileNameOnly: fn,
        ext: 'mp4',
        specialsCatalog: cat1.episodes,
      });
      assert.equal(ev.verdict, 'auto_transfer', `evaluateMatchAndNaming expected auto_transfer for ${note}, got ${ev.verdict}`);
      assert.equal(ev.season, 0);
      assert.equal(ev.episode, idxNum);
      assert.equal(ev.is_special, true);
      assert.equal(ev.season_dir, 'Season 00');
      assert.equal(ev.formatted_file, `完美世界 (2021) - S00E${idxNum}.2160P.WEB-DL.H265.AAC.mp4`);
      assert.ok(ev.archive_path.endsWith(`动漫/国产动画/完美世界 (2021) {tmdb-124101}/Season 00/完美世界 (2021) - S00E${idxNum}.2160P.WEB-DL.H265.AAC.mp4`));
    }

    // Single-episode theatrical movie 九劫焚天 (both prefixed and bare subtitle) -> S00E04
    for (const jjFn of ['完美世界剧场版 九劫焚天.2160p.WEB-DL.H265.AAC.mp4', '九劫焚天.2160p.WEB-DL.H265.AAC.mp4']) {
      const jjRes = resolveTheatricalSpecialToTvSub({ note: jjFn, fileNameOnly: jjFn, subs: [pwSub] });
      assert.equal(jjRes.confidence, 'high', `${jjFn}: ${jjRes.reason}`);
      assert.equal(jjRes.season, 0);
      assert.equal(jjRes.episodeStr, '04');
      assert.equal(jjRes.reasonCode, 'matched_s00_single');
    }

    const evJiuJie = evaluateMatchAndNaming({
      subTitle: '完美世界',
      subYear: '2021',
      tmdbId: 124101,
      mediaType: 'tv',
      genres: ['动画'],
      region: '华语',
      totalEps: 260,
      airedEps: 260,
      seasonMap: pwSeasonMap,
      minScore: 0.72,
      note: '完美世界剧场版 九劫焚天.2160p.WEB-DL.H265.AAC.mp4',
      fileNameOnly: '完美世界剧场版 九劫焚天.2160p.WEB-DL.H265.AAC.mp4',
      ext: 'mp4',
      specialsCatalog: cat1.episodes,
    });
    assert.equal(evJiuJie.verdict, 'auto_transfer');
    assert.equal(evJiuJie.season, 0);
    assert.equal(evJiuJie.episode, '04');
    assert.equal(evJiuJie.season_dir, 'Season 00');
    assert.equal(evJiuJie.formatted_file, '完美世界 (2021) - S00E04.2160P.WEB-DL.H265.AAC.mp4');

    // 6) S00 dedup: S00E01 2160p beats 1080p, while S00E01 and S00E04 coexist cleanly
    assert.equal(extractEpisodeKeyFromFile('完美世界 (2021) - S00E01.2160P.mp4', 'tv'), 'S0E1');
    assert.equal(extractEpisodeKeyFromFile('完美世界 (2021) - S00E04.2160P.mp4', 'tv'), 'S0E4');
    const s00Dedup = classifyIncomingAgainstExisting115Folder(
      [
        {
          file: { fid: 's00_1_1080', cid: 's0', pickCode: 'p1', name: '火之灰烬01.1080p.mp4', isDir: false, size: 600_000_000 },
          finalName: '完美世界 (2021) - S00E01.1080P.mp4',
          isVideo: true,
        },
        {
          file: { fid: 's00_1_2160', cid: 's0', pickCode: 'p2', name: '火之灰烬01.2160p.mp4', isDir: false, size: 1_800_000_000 },
          finalName: '完美世界 (2021) - S00E01.2160P.mp4',
          isVideo: true,
        },
        {
          file: { fid: 's00_4_2160', cid: 's0', pickCode: 'p4', name: '九劫焚天.2160p.mp4', isDir: false, size: 2_100_000_000 },
          finalName: '完美世界 (2021) - S00E04.2160P.mp4',
          isVideo: true,
        },
      ],
      [],
      'tv'
    );
    assert.deepEqual(s00Dedup.keepItems.map((x) => x.file.fid).sort(), ['s00_1_2160', 's00_4_2160']);
    assert.deepEqual(s00Dedup.skipItems.map((x) => x.file.fid), ['s00_1_1080']);

    // 7) Regular episode must remain completely unaffected by specialsCatalog
    const evRegular = evaluateMatchAndNaming({
      subTitle: '完美世界',
      subYear: '2021',
      tmdbId: 124101,
      mediaType: 'tv',
      genres: ['动画'],
      region: '华语',
      totalEps: 260,
      airedEps: 260,
      seasonMap: pwSeasonMap,
      minScore: 0.72,
      note: '完美世界 S01E200.2160p.WEB-DL.H265.mp4',
      fileNameOnly: '完美世界 S01E200.2160p.WEB-DL.H265.mp4',
      ext: 'mp4',
      specialsCatalog: cat1.episodes,
    });
    assert.equal(evRegular.verdict, 'auto_transfer');
    assert.equal(evRegular.season, 1);
    assert.equal(evRegular.episode, '200');
    assert.equal(evRegular.is_special, false);
  } finally {
    globalThis.fetch = origFetch;
    clearTmdbSpecialsCatalogCache();
  }
});

// FX-21: Cross-IP universality (斗破苍穹 + 吞噬星空 + 海贼王 synonym + emoji censorship) + discover_companion hints + Non-Video priority
test('FX-21: Cross-IP S00 resolution (斗破苍穹/吞噬星空/海贼王), share companion hints & Non-Video top priority', () => {
  const dpcqSub: SpecialsTvSubCandidate = {
    id: 21,
    tmdb_id: 76311,
    media_type: 'tv',
    title: '斗破苍穹',
    official: '斗破苍穹',
    year: '2017',
    status: 'active',
    genres: ['动画'],
    region: '华语',
    specials: [
      { episode_number: 1, name: '特别篇 沙之澜歌 第1集', air_date: '2019-04-14' },
      { episode_number: 2, name: '特别篇 沙之澜歌 第2集', air_date: '2019-04-21' },
      { episode_number: 3, name: '特别篇 沙之澜歌 第3集', air_date: '2019-04-28' },
      { episode_number: 4, name: '斗破苍穹剧场版：双帝之战', air_date: '2026-05-01' },
    ],
  };

  const tsxkSub: SpecialsTvSubCandidate = {
    id: 22,
    tmdb_id: 113878,
    media_type: 'tv',
    title: '吞噬星空',
    official: '吞噬星空',
    year: '2020',
    status: 'active',
    genres: ['动画'],
    region: '华语',
    specials: [
      { episode_number: 1, name: '吞噬星空剧场版 血洛大陆', air_date: '2024-12-07' },
      { episode_number: 2, name: '吞噬星空剧场版 决战原始星', air_date: '2025-11-01' },
    ],
  };

  const opSub: SpecialsTvSubCandidate = {
    id: 23,
    tmdb_id: 37854,
    media_type: 'tv',
    title: '海贼王',
    official: '海贼王',
    alias: 'ONE PIECE',
    year: '1999',
    status: 'active',
    genres: ['动画'],
    region: '日韩',
    specials: [{ episode_number: 15, name: '航海王：红发歌姬', air_date: '2022-08-06' }],
  };

  const allSubs = [dpcqSub, tsxkSub, opSub];

  // 1) 斗破苍穹 双帝之战 & 沙之澜歌 第2集 / Part 3
  const rShuangDi = resolveTheatricalSpecialToTvSub({
    note: '斗破苍穹剧场版 双帝之战.2160p.WEB-DL.H265.mp4',
    fileNameOnly: '斗破苍穹剧场版 双帝之战.2160p.WEB-DL.H265.mp4',
    subs: allSubs,
  });
  assert.equal(rShuangDi.confidence, 'high');
  assert.equal(rShuangDi.matchedSub?.id, 21);
  assert.equal(rShuangDi.episodeStr, '04');

  const rSha2 = resolveTheatricalSpecialToTvSub({
    note: '斗破苍穹 特别篇 沙之澜歌 第2集.2160p.mp4',
    subs: allSubs,
  });
  assert.equal(rSha2.confidence, 'high');
  assert.equal(rSha2.matchedSub?.id, 21);
  assert.equal(rSha2.episodeStr, '02');

  const rSha3 = resolveTheatricalSpecialToTvSub({
    note: '斗破苍穹 特别篇 沙之澜歌 Part 3.2160p.mp4',
    subs: allSubs,
  });
  assert.equal(rSha3.confidence, 'high');
  assert.equal(rSha3.episodeStr, '03');

  // 2) 吞噬星空 血洛大陆 (prefixed & bare) + 决战原始星
  const rXueLuo = resolveTheatricalSpecialToTvSub({
    note: '吞噬星空剧场版 血洛大陆 2024 4K.mkv',
    subs: allSubs,
  });
  assert.equal(rXueLuo.confidence, 'high');
  assert.equal(rXueLuo.matchedSub?.id, 22);
  assert.equal(rXueLuo.episodeStr, '01');

  const rXueLuoBare = resolveTheatricalSpecialToTvSub({
    note: '血洛大陆.2160p.mkv',
    subs: allSubs,
  });
  assert.equal(rXueLuoBare.confidence, 'high');
  assert.equal(rXueLuoBare.matchedSub?.id, 22);
  assert.equal(rXueLuoBare.episodeStr, '01');

  const rYuanShi = resolveTheatricalSpecialToTvSub({
    note: '吞噬星空剧场版 决战原始星 2025.2160p.mp4',
    subs: allSubs,
  });
  assert.equal(rYuanShi.confidence, 'high');
  assert.equal(rYuanShi.matchedSub?.id, 22);
  assert.equal(rYuanShi.episodeStr, '02');

  // 3) Builtin synonym matching: 航海王 -> 海贼王 S00E15
  const rRed = resolveTheatricalSpecialToTvSub({
    note: '航海王 剧场版 红发歌姬 2022.2160p.mp4',
    subs: allSubs,
  });
  assert.equal(rRed.confidence, 'high');
  assert.equal(rRed.matchedSub?.id, 23);
  assert.equal(rRed.episodeStr, '15');

  // 4) Share ownership discover_companion carries franchisePrefix/specialSubtitle hints & emoji censorship resolves to S00E01
  const shareAnalysis = analyzeShareVideoOwnership({
    entries: [
      { id: 'v1', fileName: '吞噬星空 S01E120.2160p.mp4', relFolders: ['吞噬星空'] },
      { id: 'v2', fileName: '🩸落大🦌.2160p.mp4', relFolders: ['吞噬星空', '吞噬星空剧场版 🩸落大🦌'] },
    ],
    targetSub: { id: 22, title: '吞噬星空', mediaType: 'tv', status: 'active', year: '2020', category: '动漫', subCategory: '国产动画' },
    allSubs: [{ id: 22, title: '吞噬星空', mediaType: 'tv', status: 'active', year: '2020', category: '动漫', subCategory: '国产动画' }],
  });
  const decV2 = shareAnalysis.decisions.get('v2');
  assert.equal(decV2?.action, 'discover_companion');
  if (decV2?.action === 'discover_companion') {
    assert.ok(decV2.franchisePrefix);
    assert.ok(decV2.specialSubtitle);
    const s00FromShare = resolveTheatricalSpecialToTvSub({
      note: `${decV2.rawFolderName} 🩸落大🦌.2160p.mp4`,
      fileNameOnly: '🩸落大🦌.2160p.mp4',
      parentHint: decV2.rawFolderName,
      subs: allSubs,
      lockedSub: tsxkSub,
      trustLockedSubFranchise: true,
    });
    assert.equal(s00FromShare.confidence, 'high', `Emoji-censored companion must resolve to S00E01, got ${s00FromShare.reason}`);
    assert.equal(s00FromShare.episodeStr, '01');
  }

  // 5) Non-Video Resource Guard keeps highest priority (OST/FLAC & Comic/AVIF NEVER enter S00)
  for (const badNote of [
    '完美世界剧场版 火之灰烬 OST FLAC',
    '吞噬星空 血洛大陆 设定集 漫画 AVIF',
  ]) {
    const nvRes = resolveTheatricalSpecialToTvSub({ note: badNote, subs: allSubs });
    assert.equal(nvRes.confidence, 'unmatched');
    assert.equal(nvRes.reasonCode, 'non_video_blocked');
    assert.equal(nvRes.blockMovieFallback, false);
  }
  const evOst = evaluateMatchAndNaming({
    subTitle: '吞噬星空',
    subYear: '2020',
    tmdbId: 113878,
    mediaType: 'tv',
    genres: ['动画'],
    region: '华语',
    note: '吞噬星空 血洛大陆 OST FLAC 无损音乐',
    specialsCatalog: tsxkSub.specials,
  });
  assert.equal(evOst.verdict, 'rejected');
});

// FX-22: S00 safety gates (missing subtitle, S00 not found, compilation, narrow gap, year conflict, multi-show ambiguity, cross-IP, cross-format) -> reject S00 auto-merge & allow movie fallback
test('FX-22: S00 safety gates reject ambiguous/unlisted/cross-IP/cross-format specials from S00 and allow movie fallback', async () => {
  const pwSpecials: TmdbSpecialEpisodeItem[] = [
    { episode_number: 1, name: '火之灰烬（上）', air_date: '2024-09-14' },
    { episode_number: 2, name: '火之灰烬（中）', air_date: '2024-09-14' },
    { episode_number: 3, name: '火之灰烬（下）', air_date: '2024-09-14' },
    { episode_number: 4, name: '九劫焚天', air_date: '2026-01-10' },
  ];
  const pwSub: SpecialsTvSubCandidate = {
    id: 12,
    tmdb_id: 124101,
    media_type: 'tv',
    title: '完美世界',
    official: '完美世界',
    year: '2021',
    status: 'active',
    genres: ['动画'],
    region: '华语',
    specials: pwSpecials,
  };
  const dragonSub: SpecialsTvSubCandidate = {
    id: 16,
    tmdb_id: 158101,
    media_type: 'tv',
    title: '龙族',
    official: '龙族',
    year: '2022',
    status: 'active',
    genres: ['动画'],
    region: '华语',
    specials: [{ episode_number: 1, name: '龙族特别篇 哀悼之翼', air_date: '2023-08-01' }],
  };
  const opSub: SpecialsTvSubCandidate = {
    id: 23,
    tmdb_id: 37854,
    media_type: 'tv',
    title: '海贼王',
    official: '海贼王',
    year: '1999',
    status: 'active',
    genres: ['动画'],
    region: '日韩',
    specials: [{ episode_number: 1, name: '黄金岛冒险', air_date: '2000-03-04' }],
  };
  const allSubs = [pwSub, dragonSub, opSub];

  // 1) Bare "完美世界剧场版01.2160p.mp4" without subtitle in parent or filename -> ambiguous, NEVER auto S00E01!
  const bareParsed = parseTheatricalSpecialCandidate(
    '完美世界剧场版.2160p 完美世界剧场版01.2160p.WEB-DL.H265.mp4',
    '完美世界剧场版01.2160p.WEB-DL.H265.mp4',
    '完美世界剧场版.2160p'
  );
  assert.equal(bareParsed.franchisePrefix, '完美世界');
  assert.equal(bareParsed.specialSubtitle, '');
  assert.equal(bareParsed.partIndex, 1);

  const rBare = resolveTheatricalSpecialToTvSub({
    note: '完美世界剧场版.2160p 完美世界剧场版01.2160p.WEB-DL.H265.mp4',
    fileNameOnly: '完美世界剧场版01.2160p.WEB-DL.H265.mp4',
    parentHint: '完美世界剧场版.2160p',
    subs: allSubs,
  });
  assert.equal(rBare.confidence, 'ambiguous');
  assert.equal(rBare.reasonCode, 's00_missing_subtitle');
  assert.equal(rBare.matchedSub?.id, 12);
  assert.equal(rBare.blockMovieFallback, false);
  assert.equal(rBare.episodeNumber, undefined);

  const evBare = evaluateMatchAndNaming({
    subTitle: '完美世界',
    subYear: '2021',
    tmdbId: 124101,
    mediaType: 'tv',
    genres: ['动画'],
    region: '华语',
    note: '完美世界剧场版.2160p 完美世界剧场版01.2160p.WEB-DL.H265.mp4',
    fileNameOnly: '完美世界剧场版01.2160p.WEB-DL.H265.mp4',
    specialsCatalog: pwSpecials,
  });
  assert.equal(evBare.verdict, 'rejected', 'Untitled theatrical file must be rejected on TV sub (original pre-Round5 behavior)');
  assert.equal(
    evBare.gates.some((g) => g.detail.includes('Season 00 候选待确认')),
    false,
    'Unresolved S00 must not force S00 pending_review override'
  );

  // 2) S00 does NOT list this new theatrical movie -> unmatched + blockMovieFallback=false -> auto-fallback to independent movie flow
  const rUnlisted = resolveTheatricalSpecialToTvSub({
    note: '完美世界剧场版 未知新篇章 2027.2160p.mp4',
    subs: allSubs,
  });
  assert.equal(rUnlisted.confidence, 'unmatched');
  assert.equal(rUnlisted.reasonCode, 's00_not_found');
  assert.equal(rUnlisted.matchedSub?.id, 12);
  assert.equal(rUnlisted.blockMovieFallback, false);
  assert.equal(rUnlisted.episodeNumber, undefined);
  assert.equal(rUnlisted.reason.includes('不自动回退独立电影'), false);

  const evUnlistedOnTv = evaluateMatchAndNaming({
    subTitle: '完美世界',
    subYear: '2021',
    tmdbId: 124101,
    mediaType: 'tv',
    genres: ['动画'],
    region: '华语',
    note: '完美世界剧场版 未知新篇章 2027.2160p.mp4',
    specialsCatalog: pwSpecials,
  });
  assert.equal(evUnlistedOnTv.verdict, 'rejected', 'Unlisted theatrical movie must be rejected on TV sub (not held as S00 pending_review)');
  assert.equal(
    evUnlistedOnTv.gates.some((g) => g.detail.includes('Season 00 候选待确认')),
    false,
    'Unlisted theatrical movie must not trigger S00 pending override'
  );

  const evUnlistedOnMovie = evaluateMatchAndNaming({
    subTitle: '完美世界剧场版 未知新篇章',
    subYear: '2027',
    tmdbId: 1599999,
    mediaType: 'movie',
    genres: ['动画'],
    region: '华语',
    note: '完美世界剧场版 未知新篇章 2027.2160p.mp4',
    fileNameOnly: '完美世界剧场版 未知新篇章 2027.2160p.mp4',
    ext: 'mp4',
  });
  assert.equal(evUnlistedOnMovie.verdict, 'auto_transfer', 'Unlisted theatrical movie must resolve cleanly in movie fallback flow');
  assert.equal(evUnlistedOnMovie.season_dir, null);
  assert.ok(evUnlistedOnMovie.archive_path.includes('电影/动画电影/完美世界剧场版 未知新篇章 (2027) {tmdb-1599999}'));

  // 3) Multi-part compilation / missing part index / out-of-range part index -> ambiguous, allow movie fallback
  const rComp = resolveTheatricalSpecialToTvSub({
    note: '完美世界剧场版 火之灰烬 完整合集.2160p.mp4',
    subs: allSubs,
  });
  assert.equal(rComp.confidence, 'ambiguous');
  assert.equal(rComp.reasonCode, 's00_compilation_ambiguous');
  assert.equal(rComp.blockMovieFallback, false);

  const rNoPart = resolveTheatricalSpecialToTvSub({
    note: '完美世界剧场版 火之灰烬.2160p.mp4',
    subs: allSubs,
  });
  assert.equal(rNoPart.confidence, 'ambiguous');
  assert.equal(rNoPart.reasonCode, 's00_missing_part_index');
  assert.equal(rNoPart.blockMovieFallback, false);

  const rBadPart = resolveTheatricalSpecialToTvSub({
    note: '完美世界剧场版 火之灰烬 05.2160p.mp4',
    subs: allSubs,
  });
  assert.equal(rBadPart.confidence, 'ambiguous');
  assert.equal(rBadPart.reasonCode, 's00_part_out_of_range');
  assert.equal(rBadPart.blockMovieFallback, false);

  // 4) Narrow score gap (< 0.10) between two similar S00 groups -> ambiguous
  const closeGapSub: SpecialsTvSubCandidate = {
    id: 30,
    tmdb_id: 300001,
    media_type: 'tv',
    title: '星辰变',
    official: '星辰变',
    year: '2018',
    genres: ['动画'],
    region: '华语',
    specials: [
      { episode_number: 1, name: '苍穹之战秘境篇', air_date: '2023-01-01' },
      { episode_number: 2, name: '苍穹之战终极篇', air_date: '2025-01-01' },
    ],
  };
  const rGap = resolveTheatricalSpecialToTvSub({
    note: '星辰变剧场版 苍穹之战.2160p.mp4',
    subs: [closeGapSub],
  });
  assert.equal(rGap.confidence, 'ambiguous');
  assert.equal(rGap.reasonCode, 's00_gap_too_small');
  assert.equal(rGap.blockMovieFallback, false);

  // 5) Year conflict (|Δy| > 1) -> ambiguous
  const rYear = resolveTheatricalSpecialToTvSub({
    note: '完美世界剧场版 九劫焚天 2020.2160p.mp4',
    subs: allSubs,
  });
  assert.equal(rYear.confidence, 'ambiguous');
  assert.equal(rYear.reasonCode, 's00_year_conflict');
  assert.equal(rYear.blockMovieFallback, false);

  // 6) Multi-show bare subtitle ambiguity -> ambiguous with both candidateSubs, allow movie fallback
  const multiA: SpecialsTvSubCandidate = {
    id: 41,
    tmdb_id: 410001,
    media_type: 'tv',
    title: '甲剧',
    genres: ['动画'],
    specials: [{ episode_number: 1, name: '星辰之战', air_date: '2025-01-01' }],
  };
  const multiB: SpecialsTvSubCandidate = {
    id: 42,
    tmdb_id: 420001,
    media_type: 'tv',
    title: '乙剧',
    genres: ['动画'],
    specials: [{ episode_number: 1, name: '星辰之战', air_date: '2025-02-01' }],
  };
  const rMultiShow = resolveTheatricalSpecialToTvSub({
    note: '星辰之战.2160p.mp4',
    subs: [multiA, multiB],
  });
  assert.equal(rMultiShow.confidence, 'ambiguous');
  assert.equal(rMultiShow.reasonCode, 'multi_tv_sub_ambiguous');
  assert.equal(rMultiShow.candidateSubs?.length, 2);
  assert.equal(rMultiShow.blockMovieFallback, false);

  // 7) Cross-IP collisions (权力的游戏前传：龙族 vs 龙族, 海贼王女 vs 海贼王) -> unmatched, NO blockMovieFallback
  const rGotDragon = resolveTheatricalSpecialToTvSub({
    note: '权力的游戏前传：龙族.2022.2160p.mp4',
    subs: allSubs,
  });
  assert.equal(rGotDragon.confidence, 'unmatched');
  assert.equal(rGotDragon.reasonCode, 'no_tv_sub_matched');
  assert.equal(rGotDragon.blockMovieFallback, false);

  const rPiratePrincess = resolveTheatricalSpecialToTvSub({
    note: '海贼王女.2021.1080p.mp4',
    subs: allSubs,
  });
  assert.equal(rPiratePrincess.confidence, 'unmatched');
  assert.equal(rPiratePrincess.reasonCode, 'no_tv_sub_matched');
  assert.equal(rPiratePrincess.blockMovieFallback, false);

  // 8) Cross-format conflict (live-action movie vs anime TV sub) -> cross_format_conflict
  const rLiveAction = resolveTheatricalSpecialToTvSub({
    note: '完美世界 真人电影 火之灰烬 2024.2160p.mp4',
    subs: allSubs,
  });
  assert.equal(rLiveAction.confidence, 'unmatched');
  assert.equal(rLiveAction.reasonCode, 'cross_format_conflict');
  assert.equal(rLiveAction.blockMovieFallback, false);

  // 9) Unrelated standalone movie -> untouched (no_tv_sub_matched, blockMovieFallback=false)
  const rStandalone = resolveTheatricalSpecialToTvSub({
    note: '流浪地球2.2023.2160p.WEB-DL.H265.mp4',
    subs: allSubs,
  });
  assert.equal(rStandalone.confidence, 'unmatched');
  assert.equal(rStandalone.reasonCode, 'no_tv_sub_matched');
  assert.equal(rStandalone.blockMovieFallback, false);

  // 10) Stock independent movie/theatrical sub -> main TV Season 00 migration E2E:
  //     dry (default true via POST /api/library/specials-merge) -> apply (Steps ①~⑥) -> idempotent re-run (0 changes) -> circuit breaker
  const origFetch = globalThis.fetch;
  const origDbEnv = process.env.CLOUDSUB_DB;
  const origCleanEnv = process.env.CLOUDSUB_CLEAN_START;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cloudsub-fx22-merge-'));
  const strmDir = path.join(tmpDir, 'strm');
  const dbPath = path.join(tmpDir, 'cloudsub.db');
  let testStore: CloudSubStore | null = null;

  try {
    process.env.CLOUDSUB_DB = dbPath;
    process.env.CLOUDSUB_CLEAN_START = 'true';
    testStore = new CloudSubStore();
    testStore.secrets.cookie115 = 'UID=mock_fx22_merge';
    testStore.secrets.tmdb_api_key = '';
    testStore.cfg.library_root_cid = '840001';
    testStore.cfg.strm_enable = true;
    testStore.cfg.strm_dir = strmDir;
    testStore.cfg.strm_base_url = 'http://127.0.0.1:3000';
    testStore.cfg.strm_nfo_mode = 'off';
    testStore.cfg.emby_auto_refresh = false;
    testStore.cfg.special_merge_to_tv_s00 = true;

    const mainPwSub: Subscription = {
      id: 12,
      tmdb_id: 124101,
      media_type: 'tv',
      title: '完美世界',
      official: '完美世界',
      alias: '',
      year: '2021',
      poster: '',
      overview: '',
      genres: ['动画'],
      region: '华语',
      status: 'active',
      state: '追更中',
      state_detail: '',
      include_words: '',
      exclude_words: '',
      year_strict: false,
      total_eps: 260,
      aired_eps: 260,
      have_eps: 1,
      missing_eps: 259,
      special_eps: 0,
      special_season_count: 4,
      season_map: [{ season_number: 1, episode_count: 260, aired_episode_count: 260 }],
      extra_list: [],
      py: 'wm',
      pyi: 'wm',
      created_at: 1700000000,
      last_poll_at: 0,
    };
    const oldJiuJieSub: Subscription = {
      ...mainPwSub,
      id: 73,
      tmdb_id: 1598732,
      media_type: 'movie',
      title: '完美世界剧场版 九劫焚天',
      official: '完美世界剧场版 九劫焚天',
      year: '2026',
      total_eps: 1,
      have_eps: 1,
      missing_eps: 0,
      special_season_count: undefined,
      season_map: undefined,
    };
    const oldFireSub: Subscription = {
      ...mainPwSub,
      id: 65,
      tmdb_id: 271413,
      media_type: 'tv',
      title: '完美世界剧场版 火之灰烬',
      official: '完美世界剧场版 火之灰烬',
      year: '2024',
      total_eps: 3,
      have_eps: 3,
      missing_eps: 0,
      special_season_count: 0,
      season_map: [{ season_number: 1, episode_count: 3, aired_episode_count: 3 }],
    };
    const lowConfSub: Subscription = {
      ...mainPwSub,
      id: 74,
      tmdb_id: 1599999,
      media_type: 'movie',
      title: '完美世界剧场版 未知新篇章',
      official: '完美世界剧场版 未知新篇章',
      year: '2026',
      total_eps: 1,
      have_eps: 1,
      missing_eps: 0,
      special_season_count: undefined,
      season_map: undefined,
    };
    const standaloneMovieSub: Subscription = {
      ...mainPwSub,
      id: 99,
      tmdb_id: 842675,
      media_type: 'movie',
      title: '流浪地球2',
      official: '流浪地球2',
      year: '2023',
      genres: ['科幻'],
      total_eps: 1,
      have_eps: 1,
      missing_eps: 0,
      special_season_count: undefined,
      season_map: undefined,
    };

    testStore.subs = [mainPwSub, oldJiuJieSub, oldFireSub, lowConfSub, standaloneMovieSub];
    testStore.found = [
      {
        id: 501,
        sub_id: 73,
        sub_title: '完美世界剧场版 九劫焚天',
        cloud: '115',
        url: 'https://115cdn.com/s/jiujie1',
        pw: '1234',
        note: '九劫焚天 4K',
        score: 0.95,
        matched: true,
        transferred: true,
        msg: 'ok',
        created_at: 1700000100,
        updated_at: 1700000100,
      },
      {
        id: 502,
        sub_id: 73,
        sub_title: '完美世界剧场版 九劫焚天',
        cloud: '115',
        url: 'https://115cdn.com/s/jiujie2',
        pw: '',
        note: '九劫焚天 1080p',
        score: 0.85,
        matched: true,
        transferred: false,
        msg: 'skip',
        created_at: 1700000200,
        updated_at: 1700000200,
      },
      {
        id: 503,
        sub_id: 65,
        sub_title: '完美世界剧场版 火之灰烬',
        cloud: '115',
        url: 'https://115cdn.com/s/fire1',
        pw: '',
        note: '火之灰烬 01-03',
        score: 0.96,
        matched: true,
        transferred: true,
        msg: 'ok',
        created_at: 1700000300,
        updated_at: 1700000300,
      },
    ];

    // Persist Season 0 catalog into SQLite episode_schedule_cache (offline cache path)
    testStore.db.upsertEpisodeScheduleRows(124101, 'tv', 0, [
      { episode_number: 1, air_date: '2024-09-14', title: '火之灰烬（上）' },
      { episode_number: 2, air_date: '2024-09-14', title: '火之灰烬（中）' },
      { episode_number: 3, air_date: '2024-09-14', title: '火之灰烬（下）' },
      { episode_number: 4, air_date: '2026-01-10', title: '九劫焚天' },
    ]);

    // Build mock 115 drive tree
    const drive = createMock115Drive();
    const libCid = drive.addDir('840001', '0', '媒体库');
    const movieCatCid = drive.addDir('840100', libCid, '电影');
    const aniMovieCid = drive.addDir('840101', movieCatCid, '动画电影');
    const cnMovieCid = drive.addDir('840102', movieCatCid, '华语电影');
    const animeCatCid = drive.addDir('840200', libCid, '动漫');
    const cnAnimeCid = drive.addDir('840201', animeCatCid, '国产动画');

    // #73 九劫焚天 movie dir on 115 + subtitle + scraped junk (assign valid alphanumeric 115 pickCodes for STRM generation)
    const jiuJieDirCid = drive.addDir('841073', aniMovieCid, '完美世界剧场版 九劫焚天 (2026) {tmdb-1598732}');
    const jiuJieVidFid = drive.addFile('842073', jiuJieDirCid, '完美世界剧场版 九劫焚天 (2026).2160P.WEB-DL.HEVC.mp4', 2_400_000_000, 'SHA_MERGE_JJ');
    drive.nodes.get(jiuJieVidFid)!.pc = 'fx22pc000000842073';
    const jiuJieSubFid = drive.addFile('842074', jiuJieDirCid, '完美世界剧场版 九劫焚天 (2026).2160P.WEB-DL.HEVC.chs.ass', 120_000);
    drive.addFile('842075', jiuJieDirCid, 'poster.jpg', 50_000);

    // #65 火之灰烬 standalone TV dir on 115 (Season 01 with 3 eps)
    const fireDirCid = drive.addDir('841065', cnAnimeCid, '完美世界剧场版 火之灰烬 (2024) {tmdb-271413}');
    const fireS01Cid = drive.addDir('841066', fireDirCid, 'Season 01');
    drive.addFile('842061', fireS01Cid, '完美世界剧场版 火之灰烬 (2024) - S01E01.2160P.WEB-DL.HEVC.mp4', 1_800_000_000, 'SHA_MERGE_F1');
    drive.addFile('842062', fireS01Cid, '完美世界剧场版 火之灰烬 (2024) - S01E02.2160P.WEB-DL.HEVC.mp4', 1_850_000_000, 'SHA_MERGE_F2');
    drive.addFile('842063', fireS01Cid, '完美世界剧场版 火之灰烬 (2024) - S01E03.2160P.WEB-DL.HEVC.mp4', 1_900_000_000, 'SHA_MERGE_F3');
    drive.nodes.get('842061')!.pc = 'fx22pc000000842061';
    drive.nodes.get('842062')!.pc = 'fx22pc000000842062';
    drive.nodes.get('842063')!.pc = 'fx22pc000000842063';

    // #74 low-confidence movie dir on 115 (must remain untouched!)
    const lowConfDirCid = drive.addDir('841074', aniMovieCid, '完美世界剧场版 未知新篇章 (2026) {tmdb-1599999}');
    drive.addFile('842079', lowConfDirCid, '完美世界剧场版 未知新篇章.2160p.mp4', 2_100_000_000, 'SHA_MERGE_UNK');

    // #99 truly independent movie dir on 115 (must remain untouched!)
    const earthDirCid = drive.addDir('841099', cnMovieCid, '流浪地球2 (2023) {tmdb-842675}');
    drive.addFile('842099', earthDirCid, '流浪地球2 (2023).2160P.WEB-DL.HEVC.mp4', 5_000_000_000, 'SHA_MERGE_EARTH');

    // Prepare local STRM files & old movie sidecars
    const mainS01Local = path.join(strmDir, '动漫', '国产动画', '完美世界 (2021) {tmdb-124101}', 'Season 01');
    const oldJiuJieLocal = path.join(strmDir, '电影', '动画电影', '完美世界剧场版 九劫焚天 (2026) {tmdb-1598732}');
    const oldFireLocal = path.join(strmDir, '动漫', '国产动画', '完美世界剧场版 火之灰烬 (2024) {tmdb-271413}', 'Season 01');
    fs.mkdirSync(mainS01Local, { recursive: true });
    fs.mkdirSync(oldJiuJieLocal, { recursive: true });
    fs.mkdirSync(oldFireLocal, { recursive: true });
    fs.writeFileSync(path.join(mainS01Local, '完美世界 (2021) - S01E01.2160P.strm'), 'http://127.0.0.1:3000/play/s1e1', 'utf8');
    fs.writeFileSync(path.join(oldJiuJieLocal, '完美世界剧场版 九劫焚天 (2026).2160P.WEB-DL.HEVC.strm'), 'http://127.0.0.1:3000/play/jj', 'utf8');
    fs.writeFileSync(path.join(oldJiuJieLocal, 'movie.nfo'), '<movie><title>九劫焚天</title></movie>', 'utf8');
    fs.writeFileSync(path.join(oldJiuJieLocal, 'poster.jpg'), 'fake-poster', 'utf8');
    fs.writeFileSync(path.join(oldJiuJieLocal, 'fanart.jpg'), 'fake-fanart', 'utf8');
    fs.writeFileSync(path.join(oldFireLocal, '完美世界剧场版 火之灰烬 (2024) - S01E01.2160P.WEB-DL.HEVC.strm'), 'http://127.0.0.1:3000/play/f1', 'utf8');

    registerCloud115IndexBackend(null);
    clear115DirCache();
    reset115RateLimitState();
    globalThis.fetch = drive.mockFetch;

    // Wire POST /api/library/specials-merge route to test default dry=true
    const postHandlers = new Map<string, (req: any, res: any) => any>();
    const fakeApp: any = {
      get: () => {},
      post: (r: string, h: any) => postHandlers.set(r, h),
    };
    registerRectifyRoutes(fakeApp, { store: testStore } as any);
    const mergeRoute = postHandlers.get('/api/library/specials-merge')!;
    const callMergeRoute = async (body: Record<string, unknown>) => {
      let status = 200;
      let payload: any = null;
      await mergeRoute(
        { body },
        {
          status(code: number) { status = code; return this; },
          json(p: any) { payload = p; return this; },
        }
      );
      return { status, payload };
    };

    // (a) Default dry=true: previews 2 eligible shows (#73, #65), blocks #74, zero mutations
    const dryResp = await callMergeRoute({});
    assert.equal(dryResp.status, 200);
    assert.equal(dryResp.payload.ok, true);
    assert.equal(dryResp.payload.dry, true, 'POST /api/library/specials-merge must default dry=true');
    assert.equal(dryResp.payload.eligibleCount, 2, 'Expected #73 九劫焚天 and #65 火之灰烬 eligible');
    assert.equal(dryResp.payload.skippedLowConfidenceCount, 1, 'Expected #74 未知新篇章 blocked as low confidence');
    assert.equal(dryResp.payload.mergedShowsCount, 0);
    assert.equal(drive.nodes.has(jiuJieDirCid), true, 'Dry-run must not mutate 115 drive');
    assert.equal(fs.existsSync(path.join(oldJiuJieLocal, 'movie.nfo')), true, 'Dry-run must not delete local sidecars');
    assert.equal(testStore.subs.length, 5, 'Dry-run must not modify subscriptions');

    // (b) Circuit breaker test in auto mode when eligible > circuitBreakShows
    const cbRes = await testStore.runSpecialsMergeToTvS00Real({
      dry: false,
      isAuto: true,
      circuitBreakShows: 1,
    });
    assert.equal(cbRes.circuitBroken, true, 'Circuit breaker must trip when auto eligible > circuitBreakShows');
    assert.equal(cbRes.mergedShowsCount, 0);
    assert.equal(testStore.subs.length, 5, 'Circuit break must execute 0 mutations');

    // (c) Real apply (dry: false): migrates #73 & #65 to main TV Season 00, cleans old dirs/STRM/sidecars, reassigns found, recalcs special_eps
    const applyResp = await callMergeRoute({ dry: false, triggerEmbyRefresh: false });
    assert.equal(applyResp.status, 200);
    assert.equal(applyResp.payload.ok, true, applyResp.payload.msg);
    assert.equal(applyResp.payload.dry, false);
    assert.equal(applyResp.payload.mergedShowsCount, 2);
    assert.equal(applyResp.payload.movedVideosCount, 4);
    assert.equal(applyResp.payload.cleanedSourceDirsCount, 2);
    assert.equal(applyResp.payload.deletedSubsCount, 2);
    assert.equal(applyResp.payload.reassignedFoundCount, 3);
    assert.equal(applyResp.payload.strmWrittenCount, 4);
    assert.ok(applyResp.payload.oldStrmRemovedCount >= 2);
    assert.ok(applyResp.payload.oldSidecarsRemovedCount >= 3);

    // Verify 115 Season 00 has S00E01..S00E04 + paired subtitle, and old dirs #73 & #65 deleted
    assert.equal(drive.nodes.has(jiuJieDirCid), false, 'Emptied #73 movie folder must be deleted on 115');
    assert.equal(drive.nodes.has(fireDirCid), false, 'Emptied #65 theatrical folder must be deleted on 115');
    assert.equal(drive.nodes.has(lowConfDirCid), true, 'Low-confidence #74 folder must stay untouched');
    assert.equal(drive.nodes.has(earthDirCid), true, 'Independent movie #99 folder must stay untouched');

    const movedJiuJie = drive.nodes.get(jiuJieVidFid);
    const movedJiuJieSub = drive.nodes.get(jiuJieSubFid);
    assert.equal(movedJiuJie?.name, '完美世界 (2021) - S00E04.2160P.WEB-DL.HEVC.mp4');
    assert.equal(movedJiuJieSub?.name, '完美世界 (2021) - S00E04.2160P.WEB-DL.HEVC.chs.ass');
    const s00Cid = movedJiuJie!.pid;
    assert.equal(drive.nodes.get(s00Cid)?.name, 'Season 00');
    const s00Files = drive.listChildren(s00Cid).map((n) => n.name).sort();
    assert.deepEqual(s00Files, [
      '完美世界 (2021) - S00E01.2160P.WEB-DL.HEVC.mp4',
      '完美世界 (2021) - S00E02.2160P.WEB-DL.HEVC.mp4',
      '完美世界 (2021) - S00E03.2160P.WEB-DL.HEVC.mp4',
      '完美世界 (2021) - S00E04.2160P.WEB-DL.HEVC.chs.ass',
      '完美世界 (2021) - S00E04.2160P.WEB-DL.HEVC.mp4',
    ]);

    // Verify local STRM: new Season 00 strms written, old movie.nfo/poster.jpg/fanart.jpg/dir removed
    const mainS00Local = path.join(strmDir, '动漫', '国产动画', '完美世界 (2021) {tmdb-124101}', 'Season 00');
    assert.equal(fs.existsSync(path.join(mainS00Local, '完美世界 (2021) - S00E01.2160P.WEB-DL.HEVC.strm')), true);
    assert.equal(fs.existsSync(path.join(mainS00Local, '完美世界 (2021) - S00E04.2160P.WEB-DL.HEVC.strm')), true);
    assert.equal(fs.existsSync(oldJiuJieLocal), false, 'Old movie local dir + movie.nfo/poster.jpg/fanart.jpg must be cleaned');
    assert.equal(fs.existsSync(oldFireLocal), false, 'Old theatrical local dir must be cleaned');

    // Verify subscriptions, found history reassignment & special_eps recalculation
    assert.deepEqual(
      testStore.subs.map((s) => s.id).sort((a, b) => a - b),
      [12, 74, 99],
      'Only #73 and #65 deleted; #12 main TV, #74 low-conf, #99 independent movie preserved'
    );
    assert.equal(
      testStore.found.every((f) => f.sub_id === 12),
      true,
      'All 3 found history records must be re-attached to main TV sub #12'
    );
    const updatedMain = testStore.subs.find((s) => s.id === 12)!;
    assert.equal(updatedMain.special_eps, 4, 'Main TV sub special_eps must recalculate to 4');
    assert.equal(updatedMain.have_eps, 1, 'Main TV sub regular have_eps must stay 1');

    // (d) Idempotent re-run: 0 eligible, 0 changes
    const rerunResp = await callMergeRoute({ dry: false, triggerEmbyRefresh: false });
    assert.equal(rerunResp.status, 200);
    assert.equal(rerunResp.payload.ok, true);
    assert.equal(rerunResp.payload.eligibleCount, 0, 'Idempotent re-run must have 0 eligible items');
    assert.equal(rerunResp.payload.mergedShowsCount, 0, 'Idempotent re-run must perform 0 merges');
    assert.equal(rerunResp.payload.movedVideosCount, 0);
    assert.equal(rerunResp.payload.deletedSubsCount, 0);
    assert.equal(rerunResp.payload.reassignedFoundCount, 0);
  } finally {
    globalThis.fetch = origFetch;
    reset115RateLimitState();
    testStore?.db.close();
    if (origDbEnv === undefined) delete process.env.CLOUDSUB_DB;
    else process.env.CLOUDSUB_DB = origDbEnv;
    if (origCleanEnv === undefined) delete process.env.CLOUDSUB_CLEAN_START;
    else process.env.CLOUDSUB_CLEAN_START = origCleanEnv;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// FX-25 (Phase 1 offline): Episode Group omitting Specials still scrapes Season 00 NFO via `/tv/{id}/season/0` fallback
test('FX-25: NFO scraper falls back to /tv/{id}/season/0 when bound Episode Group omits Specials', async () => {
  const origFetch = globalThis.fetch;
  const tmdbId = 551234;
  const egId = '64f000000000000000000001';
  let season0Fetched = 0;

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cloudsub-fx25-'));
  const showDir = path.join(tmpRoot, '动漫', '国产动画', `完美世界 (2021) {tmdb-${tmdbId}}`);
  const s01Dir = path.join(showDir, 'Season 01');
  const s00Dir = path.join(showDir, 'Season 00');
  fs.mkdirSync(s01Dir, { recursive: true });
  fs.mkdirSync(s00Dir, { recursive: true });
  fs.writeFileSync(path.join(s01Dir, '完美世界 (2021) - S01E01.2160P.strm'), 'http://localhost/play/1', 'utf8');
  fs.writeFileSync(path.join(s00Dir, '完美世界 (2021) - S00E01.2160P.strm'), 'http://localhost/play/s1', 'utf8');
  fs.writeFileSync(path.join(s00Dir, '完美世界 (2021) - S00E04.2160P.strm'), 'http://localhost/play/s4', 'utf8');

  try {
    clearNfoSeasonDetailCache(tmdbId);
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes(`/tv/episode_group/${egId}`)) {
        return new Response(
          JSON.stringify({
            id: egId,
            name: '标准年番分组（不含特别篇）',
            groups: [
              {
                id: 'g1',
                name: '第 1 季',
                order: 1,
                episodes: [
                  {
                    id: 90001,
                    name: '大荒石村',
                    overview: '石昊出生',
                    air_date: '2021-04-23',
                    season_number: 1,
                    episode_number: 1,
                    still_path: '/ep1.jpg',
                  },
                ],
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url.includes(`/tv/${tmdbId}/season/0`)) {
        season0Fetched += 1;
        return new Response(
          JSON.stringify({
            season_number: 0,
            name: '特别篇',
            overview: '完美世界剧场版特辑',
            air_date: '2024-09-14',
            poster_path: '/s00-poster.jpg',
            episodes: [
              {
                id: 91001,
                name: '火之灰烬（上）',
                overview: '火桑林之战',
                air_date: '2024-09-14',
                season_number: 0,
                episode_number: 1,
                still_path: '/s00e01.jpg',
              },
              {
                id: 91004,
                name: '九劫焚天',
                overview: '九劫焚天剧场版',
                air_date: '2026-01-10',
                season_number: 0,
                episode_number: 4,
                still_path: '/s00e04.jpg',
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url.includes(`/tv/${tmdbId}`)) {
        return new Response(
          JSON.stringify({
            id: tmdbId,
            name: '完美世界',
            original_name: '完美世界',
            overview: '一粒尘可填海',
            first_air_date: '2021-04-23',
            vote_average: 8.5,
            poster_path: '/poster.jpg',
            backdrop_path: '/backdrop.jpg',
            genres: [{ name: '动画' }],
            seasons: [
              { season_number: 0, name: '特别篇', overview: '特辑', air_date: '2024-09-14', poster_path: '/s00-poster.jpg' },
              { season_number: 1, name: '第 1 季', overview: '正片', air_date: '2021-04-23', poster_path: '/s01-poster.jpg' },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response('unexpected', { status: 404 });
    }) as typeof fetch;

    // 1) Direct fetchTmdbTvShowForNfo verification
    const fetched = await fetchTmdbTvShowForNfo({
      base: 'https://api.themoviedb.org/3',
      apiKey: 'mock_key',
      tmdbId,
      episodeGroupId: egId,
      neededSeasons: [0, 1],
    });
    assert.equal(fetched.ok, true, fetched.error);
    assert.equal(season0Fetched, 1, 'Must fall back to /tv/{id}/season/0 when Episode Group omits Season 0');
    assert.equal(fetched.show?.seasons.has(0), true);
    assert.equal(fetched.show?.seasons.has(1), true);
    assert.equal(fetched.show?.episodes.get('S00E01')?.title, '火之灰烬（上）');
    assert.equal(fetched.show?.episodes.get('S00E04')?.title, '九劫焚天');
    assert.equal(fetched.show?.episodes.get('S01E01')?.title, '大荒石村');

    // 2) Full local STRM directory scrape writes Season 00/season.nfo and S00E01/S00E04 .nfo
    const shows = discoverLocalStrmShows({ strmRoot: tmpRoot, skipTopDirs: [] });
    assert.equal(shows.length, 1);
    const scrapeRes = await scrapeDiscoveredStrmShowReal({
      show: shows[0],
      strmRoot: tmpRoot,
      tmdbBase: 'https://api.themoviedb.org/3',
      tmdbApiKey: 'mock_key',
      downloadImages: false,
      lockdata: false,
      force: true,
      episodeGroupIdOverride: egId,
    });
    assert.equal(scrapeRes.ok, true, scrapeRes.msg);
    assert.equal(scrapeRes.usedEpisodeGroup, true);
    assert.equal(scrapeRes.episodesMatched, 3);
    assert.equal(scrapeRes.episodesUnmatched, 0);
    assert.equal(fs.existsSync(path.join(s00Dir, 'season.nfo')), true, 'Season 00/season.nfo must be written');
    assert.equal(fs.existsSync(path.join(s00Dir, '完美世界 (2021) - S00E01.2160P.nfo')), true);
    assert.equal(fs.existsSync(path.join(s00Dir, '完美世界 (2021) - S00E04.2160P.nfo')), true);
    const s00e04Xml = fs.readFileSync(path.join(s00Dir, '完美世界 (2021) - S00E04.2160P.nfo'), 'utf8');
    assert.ok(s00e04Xml.includes('<title>九劫焚天</title>'));
    assert.ok(s00e04Xml.includes('<season>0</season>'));
    assert.ok(s00e04Xml.includes('<episode>4</episode>'));
  } finally {
    globalThis.fetch = origFetch;
    clearNfoSeasonDetailCache(tmdbId);
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

// FX-26 (Phase 2 E2E offline): Staging S00 routing + Share package companion absorption + Subscription creation merge + Settings & Scheduler Option B
test('FX-26: Phase 2 entry points (staging, share receive, companion handler, subscription creation, settings & scheduler auto-merge)', async () => {
  const origFetch = globalThis.fetch;
  const origDbEnv = process.env.CLOUDSUB_DB;
  const origCleanEnv = process.env.CLOUDSUB_CLEAN_START;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cloudsub-fx26-phase2-'));
  const strmDir = path.join(tmpDir, 'strm');
  const dbPath = path.join(tmpDir, 'cloudsub.db');
  let st: CloudSubStore | null = null;

  const pwSpecials: TmdbSpecialEpisodeItem[] = [
    { season_number: 0, episode_number: 1, name: '火之灰烬（上）', air_date: '2024-09-14' },
    { season_number: 0, episode_number: 2, name: '火之灰烬（中）', air_date: '2024-09-14' },
    { season_number: 0, episode_number: 3, name: '火之灰烬（下）', air_date: '2024-09-14' },
    { season_number: 0, episode_number: 4, name: '九劫焚天', air_date: '2026-01-10' },
  ];
  const swSpecials: TmdbSpecialEpisodeItem[] = [
    { season_number: 0, episode_number: 1, name: '血洛大陆', air_date: '2024-12-07' },
    { season_number: 0, episode_number: 2, name: '决战原始星', air_date: '2026-01-01' },
  ];

  const mainPwSub: Subscription = {
    id: 12,
    tmdb_id: 124101,
    media_type: 'tv',
    title: '完美世界',
    official: '完美世界',
    alias: '',
    year: '2021',
    poster: '',
    overview: '',
    genres: ['动画'],
    region: '华语',
    status: 'active',
    state: '追更中',
    state_detail: '',
    include_words: '',
    exclude_words: '',
    year_strict: false,
    total_eps: 260,
    aired_eps: 260,
    have_eps: 0,
    missing_eps: 260,
    special_eps: 0,
    special_season_count: 4,
    season_map: [{ season_number: 1, episode_count: 260, aired_episode_count: 260 }],
    extra_list: [],
    py: 'wm',
    pyi: 'wm',
    created_at: 1700000000,
    last_poll_at: 0,
  };
  const mainSwSub: Subscription = {
    ...mainPwSub,
    id: 15,
    tmdb_id: 114306,
    title: '吞噬星空',
    official: '吞噬星空',
    year: '2020',
    total_eps: 180,
    aired_eps: 180,
    missing_eps: 180,
    special_season_count: 2,
    season_map: [{ season_number: 1, episode_count: 180, aired_episode_count: 180 }],
  };

  try {
    // 1) Staging (archive115StagingReal): high-confidence S00 -> Season 00 + 2160p/1080p dedup + STRM/manifest;
    //    unlisted theatrical special -> NOT in S00 -> automatically falls back to TMDB movie lookup & archives to movie dir!
    const stgDrive = createMock115Drive();
    const stgCid = stgDrive.addDir('710001', '0', '中转暂存');
    const libCid = stgDrive.addDir('720001', '0', '媒体库');
    const fireDir2160 = stgDrive.addDir('711001', stgCid, '完美世界剧场版 火之灰烬 2160p');
    const fireDir1080 = stgDrive.addDir('711002', stgCid, '完美世界剧场版 火之灰烬 1080p');
    for (let i = 1; i <= 3; i++) {
      const ep = String(i).padStart(2, '0');
      const fid2160 = String(712000 + i);
      const fid1080 = String(712100 + i);
      stgDrive.addFile(fid2160, fireDir2160, `火之灰烬${ep}.2160p.WEB-DL.HEVC.AAC.mp4`, 1_900_000_000, `SHA_STG_2160_${ep}`);
      stgDrive.addFile(fid1080, fireDir1080, `火之灰烬${ep}.1080p.WEB-DL.H264.AAC.mp4`, 700_000_000, `SHA_STG_1080_${ep}`);
      stgDrive.nodes.get(fid2160)!.pc = `fx26pc000000${fid2160}`;
      stgDrive.nodes.get(fid1080)!.pc = `fx26pc000000${fid1080}`;
    }
    stgDrive.addFile('712201', fireDir2160, '火之灰烬01.2160p.WEB-DL.HEVC.AAC.chs.srt', 80_000);
    stgDrive.addFile('712301', stgCid, '完美世界剧场版 九劫焚天.2160p.WEB-DL.HEVC.mp4', 2_400_000_000, 'SHA_STG_JJ');
    stgDrive.nodes.get('712301')!.pc = 'fx26pc000000712301';
    stgDrive.addFile('712401', stgCid, '完美世界剧场版 未知新篇章 2027.2160p.WEB-DL.HEVC.mp4', 2_000_000_000, 'SHA_STG_UNK');
    stgDrive.nodes.get('712401')!.pc = 'fx26pc000000712401';

    let tmdbLookupHits = 0;
    const stgFetch = (async (input: any, init?: any) => {
      const urlStr = String(input);
      if (urlStr.includes('api.themoviedb.org')) {
        tmdbLookupHits += 1;
        if (urlStr.includes('/search/')) {
          return new Response(
            JSON.stringify({
              results: [
                {
                  id: 1599999,
                  media_type: 'movie',
                  title: '完美世界剧场版 未知新篇章',
                  original_title: '完美世界剧场版 未知新篇章',
                  release_date: '2027-01-15',
                  genre_ids: [16],
                  original_language: 'zh',
                  popularity: 92,
                  vote_average: 8.1,
                  poster_path: '/unk_movie.jpg',
                },
              ],
            }),
            { status: 200 }
          );
        }
        return new Response(JSON.stringify({ results: [], titles: [] }), { status: 200 });
      }
      return stgDrive.mockFetch(input, init);
    }) as typeof fetch;

    registerCloud115IndexBackend(null);
    clear115DirCache();
    reset115RateLimitState();
    globalThis.fetch = stgFetch;

    const stgRes = await runWith115Priority('high', () =>
      archive115StagingReal({
        cookie: 'UID=mock_fx26_stg',
        stagingCid: stgCid,
        libraryRootCid: libCid,
        subs: [mainPwSub, mainSwSub],
        categoryDirs: { movie: '电影', tv: '剧集', anime: '动漫', documentary: '纪录片' },
        tmdbBase: 'https://api.themoviedb.org/3',
        tmdbApiKey: 'mock_fx26_tmdb_key',
        minScore: 0.72,
        specialMergeToTvS00: true,
        specialsByTmdbId: new Map<number, TmdbSpecialEpisodeItem[]>([
          [124101, pwSpecials],
          [114306, swSpecials],
        ]),
        dry: false,
        strmConfig: {
          enable: true,
          dir: strmDir,
          baseUrl: 'http://127.0.0.1:3000',
          secret: 'mock_secret',
        },
      })
    );

    assert.equal(stgRes.ok, true, stgRes.msg);
    assert.equal(stgRes.archivedCount, 5, '3 winning 2160p 火之灰烬 + 1 九劫焚天 (S00) + 1 未知新篇章 (movie fallback) must archive');
    assert.equal(stgRes.unmatchedCount, 0, 'Unlisted 未知新篇章 must fall back to TMDB movie and archive cleanly');
    assert.ok(tmdbLookupHits >= 1, 'S00 miss must trigger TMDB movie fallback lookup');
    assert.equal(stgRes.pendingSpecialReviews, undefined, 'S00 miss must NOT hold file in pendingSpecialReviews');
    // Verify 1080p dupes deleted, 2160p S00E01..E04 + subtitle archived in Season 00, and STRM written
    assert.equal(stgDrive.deletedFids.includes('712101'), true);
    assert.equal(stgDrive.deletedFids.includes('712102'), true);
    assert.equal(stgDrive.deletedFids.includes('712103'), true);
    assert.equal(stgDrive.nodes.get('712301')?.name, '完美世界 (2021) - S00E04.2160P.WEB-DL.HEVC.mp4');
    assert.equal(stgDrive.nodes.get('712201')?.name, '完美世界 (2021) - S00E01.2160P.WEB-DL.HEVC.AAC.chs.srt');
    const stgS00Dir = path.join(strmDir, '动漫', '国产动画', '完美世界 (2021) {tmdb-124101}', 'Season 00');
    assert.equal(fs.existsSync(path.join(stgS00Dir, '完美世界 (2021) - S00E01.2160P.WEB-DL.HEVC.AAC.strm')), true);
    assert.equal(fs.existsSync(path.join(stgS00Dir, '完美世界 (2021) - S00E04.2160P.WEB-DL.HEVC.strm')), true);
    // Verify unlisted theatrical movie fell back to movie archive path & STRM
    assert.equal(stgDrive.nodes.get('712401')?.name, '完美世界剧场版 未知新篇章 (2027).2160P.WEB-DL.HEVC.mp4');
    const stgFallbackMovieDir = path.join(strmDir, '电影', '动画电影', '完美世界剧场版 未知新篇章 (2027) {tmdb-1599999}');
    assert.equal(
      fs.existsSync(path.join(stgFallbackMovieDir, '完美世界剧场版 未知新篇章 (2027).2160P.WEB-DL.HEVC.strm')),
      true,
      'Unlisted theatrical movie must write STRM in independent movie folder'
    );

    // 2) Share package receive (receiveAndArchive115Real):
    //    High-confidence discover_companion (吞噬星空剧场版 血洛大陆) absorbed directly into Season 00;
    //    Unlisted companion (吞噬星空剧场版 神秘未收录) stays in discoveredSeries with S00 explanation.
    const rxDrive = createMock115Drive();
    const rxStgCid = rxDrive.addDir('730001', '0', '暂存');
    const rxLibCid = rxDrive.addDir('740001', '0', '媒体库');
    const rxFetch = (async (input: any, init?: any) => {
      const urlStr = String(input);
      const u = new URL(urlStr);
      if (u.hostname === 'webapi.115.com' && u.pathname === '/share/receive') {
        const bodyText = init?.body instanceof URLSearchParams ? init.body.toString() : String(init?.body || '');
        const p = new URLSearchParams(bodyText);
        const destCid = p.get('cid') || rxStgCid;
        const rootShareDir = rxDrive.addDir('735000', destCid, '吞噬星空 4K合集');
        rxDrive.addFile('735001', rootShareDir, '吞噬星空.S01E10.2160p.WEB-DL.HEVC.mp4', 1_200_000_000, 'SHA_RX_S1E10');
        const xlDir = rxDrive.addDir('735010', rootShareDir, '吞噬星空剧场版 血洛大陆');
        rxDrive.addFile('735011', xlDir, '血洛大陆.2160p.WEB-DL.HEVC.mp4', 2_300_000_000, 'SHA_RX_XL');
        const unkDir = rxDrive.addDir('735020', rootShareDir, '吞噬星空剧场版 神秘未收录');
        rxDrive.addFile('735021', unkDir, '神秘未收录.2160p.WEB-DL.HEVC.mp4', 2_100_000_000, 'SHA_RX_UNK');
        return new Response(JSON.stringify({ state: true }), { status: 200 });
      }
      return rxDrive.mockFetch(input, init);
    }) as typeof fetch;

    clear115DirCache();
    reset115RateLimitState();
    globalThis.fetch = rxFetch;

    const rxRes = await runWith115Priority('high', () =>
      receiveAndArchive115Real({
        cookie: 'UID=mock_fx26_rx',
        shareUrl: 'https://115cdn.com/s/swMockShare1?password=abcd',
        sharePw: 'abcd',
        stagingCid: rxStgCid,
        libraryRootCid: rxLibCid,
        sourceSubId: 15,
        title: '吞噬星空',
        year: '2020',
        tmdbId: 114306,
        mediaType: 'tv',
        genres: ['动画'],
        region: '华语',
        seasonMap: mainSwSub.season_map,
        totalEps: 180,
        airedEps: 180,
        allSubs: [mainPwSub, mainSwSub],
        categoryDirs: { movie: '电影', tv: '剧集', anime: '动漫', documentary: '纪录片' },
        specialMergeToTvS00: true,
        specialsCatalog: swSpecials,
      })
    );
    assert.equal(rxRes.ok, true, rxRes.msg);
    assert.equal(rxRes.receivedCount, 2, 'Main S01E10 + absorbed special 血洛大陆 S00E01 must both archive');
    assert.equal(rxDrive.nodes.get('735011')?.name, '吞噬星空 (2020) - S00E01.2160P.WEB-DL.HEVC.mp4');
    const xlParent = rxDrive.nodes.get(rxDrive.nodes.get('735011')!.pid);
    assert.equal(xlParent?.name, 'Season 00');
    assert.equal(rxRes.discoveredSeries?.length, 1, 'Only unlisted 神秘未收录 should remain in discoveredSeries');
    assert.ok(rxRes.discoveredSeries![0].rawFolderName.includes('神秘未收录'));
    assert.ok(
      rxRes.discoveredSeries![0].relationReason.includes('Season 0'),
      `Expected S00 fallback explanation in relationReason, got: ${rxRes.discoveredSeries![0].relationReason}`
    );
    assert.equal(
      rxRes.discoveredSeries![0].relationReason.includes('不自动回退独立电影'),
      false,
      'relationReason must not claim blocking movie fallback'
    );

    // 3) Subscription creation route (POST /api/subscriptions) + Companion handler + Settings + Scheduler Option B
    process.env.CLOUDSUB_DB = dbPath;
    process.env.CLOUDSUB_CLEAN_START = 'true';
    st = new CloudSubStore();
    st.subs = [{ ...mainPwSub }, { ...mainSwSub }];
    (st as any).nextSubId = 20;
    st.secrets.tmdb_api_key = '';
    st.db.upsertEpisodeScheduleRows(124101, 'tv', 0, [
      { episode_number: 1, air_date: '2024-09-14', title: '火之灰烬（上）' },
      { episode_number: 2, air_date: '2024-09-14', title: '火之灰烬（中）' },
      { episode_number: 3, air_date: '2024-09-14', title: '火之灰烬（下）' },
      { episode_number: 4, air_date: '2026-01-10', title: '九劫焚天' },
    ]);
    st.db.upsertEpisodeScheduleRows(114306, 'tv', 0, [
      { episode_number: 1, air_date: '2024-12-07', title: '血洛大陆' },
      { episode_number: 2, air_date: '2026-01-01', title: '决战原始星' },
    ]);

    const postHandlers = new Map<string, (req: any, res: any) => any>();
    const fakeApp: any = {
      get: () => {},
      post: (r: string, h: any) => postHandlers.set(r, h),
    };
    registerSubscriptionRoutes(fakeApp, { store: st } as any);
    registerSettingsRoutes(fakeApp, {
      store: st,
      authMiddleware: (_req: any, _res: any, next: () => void) => next(),
      withJobLock: async (_k: string, fn: () => any) => fn(),
      getRuntimeMeta: () => ({}),
      embyProxyManager: { getStatus: () => ({ running: false }), clearMediaCache: () => {} } as any,
      reconcileEmbyProxy: async () => {},
    } as any);

    const invokePost = async (route: string, body: Record<string, unknown>) => {
      const handler = postHandlers.get(route)!;
      let status = 200;
      let payload: any = null;
      await handler(
        { body },
        {
          status(code: number) { status = code; return this; },
          json(p: any) { payload = p; return this; },
        }
      );
      return { status, payload };
    };

    // 3a) Creating movie sub for 九劫焚天 binds directly to main TV sub #12 (no standalone movie sub created!)
    const subCreateMerged = await invokePost('/api/subscriptions', {
      tmdb_id: 1598732,
      media_type: 'movie',
      title: '完美世界剧场版 九劫焚天',
      year: '2026',
    });
    assert.equal(subCreateMerged.status, 200);
    assert.equal(subCreateMerged.payload.ok, true);
    assert.equal(subCreateMerged.payload.merged_to_main_tv, true);
    assert.equal(subCreateMerged.payload.special_episode, 'S00E04');
    assert.equal(subCreateMerged.payload.item.id, 12);
    assert.equal(st.subs.length, 2, 'No standalone movie subscription may be created when S00 matches');

    // 3a2) Creating movie sub for unlisted 未知新篇章 (NOT in S00) automatically falls back to creating movie subscription!
    const subCreateFallbackMovie = await invokePost('/api/subscriptions', {
      tmdb_id: 1599999,
      media_type: 'movie',
      title: '完美世界剧场版 未知新篇章',
      year: '2027',
    });
    assert.equal(subCreateFallbackMovie.status, 200);
    assert.equal(subCreateFallbackMovie.payload.ok, true);
    assert.equal(subCreateFallbackMovie.payload.merged_to_main_tv, undefined);
    assert.equal(subCreateFallbackMovie.payload.item.media_type, 'movie');
    assert.equal(subCreateFallbackMovie.payload.item.tmdb_id, 1599999);
    assert.equal(st.subs.length, 3, 'Unlisted S00 theatrical movie must fall back to standalone movie subscription');

    // 3b) Creating genuinely independent movie 流浪地球2 still creates normally
    const subCreateNormal = await invokePost('/api/subscriptions', {
      tmdb_id: 842675,
      media_type: 'movie',
      title: '流浪地球2',
      year: '2023',
    });
    assert.equal(subCreateNormal.status, 200);
    assert.equal(subCreateNormal.payload.merged_to_main_tv, undefined);
    assert.equal(st.subs.length, 4);

    // 3c) handleDiscoveredCompanionSeries on unlisted 神秘未收录 falls back to TMDB movie lookup & creates movie pending item
    st.pending = [];
    st.secrets.tmdb_api_key = 'mock_fx26_companion_tmdb';
    let companionTmdbSearchHits = 0;
    globalThis.fetch = (async (input: any) => {
      const urlStr = String(input);
      if (urlStr.includes('api.themoviedb.org') && urlStr.includes('/search/')) {
        companionTmdbSearchHits += 1;
        return new Response(
          JSON.stringify({
            results: [
              {
                id: 1688888,
                media_type: 'movie',
                title: '吞噬星空剧场版 神秘未收录',
                original_title: '吞噬星空剧场版 神秘未收录',
                release_date: '2027-05-01',
                genre_ids: [16],
                original_language: 'zh',
                poster_path: '/sw_unk.jpg',
                popularity: 75,
              },
            ],
          }),
          { status: 200 }
        );
      }
      return new Response(JSON.stringify({ results: [] }), { status: 200 });
    }) as typeof fetch;

    const addedPending = await st.handleDiscoveredCompanionSeries(rxRes.discoveredSeries!);
    assert.equal(addedPending, 1);
    assert.ok(companionTmdbSearchHits >= 1, 'Unlisted companion must run TMDB movie fallback search');
    assert.equal(st.pending[0].media_type, 'movie', 'Unlisted same-IP theatrical movie must fall back to media_type=movie');
    assert.equal(st.pending[0].sub_id, null, 'Fallback movie pending item must not be forced onto main TV sub_id');
    assert.equal(st.pending[0].tmdb_id, 1688888, 'Fallback movie pending item must receive TMDB movie ID');
    assert.equal(st.pending[0].ai_verdict.includes('不自动回退独立电影'), false);
    st.secrets.tmdb_api_key = '';

    // 3d) Settings switches & clamping + getSafeConfig exposure
    assert.equal(st.getSafeConfig().special_merge_to_tv_s00, true);
    assert.equal(st.getSafeConfig().strm_auto_clean_out_of_range, true);
    assert.equal(st.getSafeConfig().strm_dead_check_enable, true);
    assert.equal(st.getSafeConfig().job_strm_cloud_reconcile_hours, 24);
    await invokePost('/api/settings', {
      special_merge_to_tv_s00: false,
      strm_auto_clean_out_of_range: false,
      strm_dead_check_enable: false,
      job_strm_cloud_reconcile_hours: 999,
    });
    assert.equal(st.cfg.special_merge_to_tv_s00, false);
    assert.equal(st.cfg.strm_auto_clean_out_of_range, false);
    assert.equal(st.cfg.strm_dead_check_enable, false);
    assert.equal(st.cfg.job_strm_cloud_reconcile_hours, 168, 'job_strm_cloud_reconcile_hours must clamp to 168');

    // 3e) Scheduler Option B: specials_merge respects special_merge_to_tv_s00 toggle
    const origStoreCookie = store.secrets.cookie115;
    const origStoreCfg = { ...store.cfg };
    const origRunSpecialsMerge = store.runSpecialsMergeToTvS00Real;
    let schedulerMergeCalls = 0;
    try {
      resetSchedulerStateForTest();
      store.cfg.jobs_enable = true;
      store.cfg.pansou_url = '';
      store.cfg.mikan_enable = false;
      store.cfg.emby_url = '';
      store.cfg.strm_enable = false;
      store.cfg.instant_enable = false;
      store.cfg.cover_auto_enable = false;
      store.cfg.checkin_115_enable = false;
      store.cfg.llm_base = '';
      store.cfg.cdir_cid = '';
      store.cfg.daily_report_last_date = '2099-12-31';
      store.secrets.cookie115 = 'UID=mock_sched_specials';
      store.runSpecialsMergeToTvS00Real = async (opts) => {
        schedulerMergeCalls += 1;
        assert.equal(opts?.dry, false);
        assert.equal(opts?.isAuto, true);
        return {
          ok: true,
          dry: false,
          scannedSources: 0,
          eligibleCount: 0,
          skippedLowConfidenceCount: 0,
          mergedShowsCount: 0,
          movedVideosCount: 0,
          skippedExistingVideosCount: 0,
          cleanedSourceDirsCount: 0,
          strmWrittenCount: 0,
          oldStrmRemovedCount: 0,
          oldSidecarsRemovedCount: 0,
          deletedSubsCount: 0,
          reassignedFoundCount: 0,
          reconciledTvSubIds: [],
          plans: [],
          msg: 'mock specials merge ok',
        };
      };

      // Toggle OFF -> specials_merge MUST NOT launch
      store.cfg.special_merge_to_tv_s00 = false;
      const offLaunched = await runScheduledTick({ awaitAll: true, nowSecOverride: 1800000000 });
      assert.equal(offLaunched.includes('specials_merge'), false, 'specials_merge must be disabled when toggle is false');
      assert.equal(schedulerMergeCalls, 0);

      // Toggle ON -> specials_merge launches and updates job status
      store.cfg.special_merge_to_tv_s00 = true;
      const onLaunched = await runScheduledTick({ awaitAll: true, nowSecOverride: 1800000100 });
      assert.equal(onLaunched.includes('specials_merge'), true, 'specials_merge must launch when toggle is true');
      assert.equal(schedulerMergeCalls, 1);
      const mergeJob = store.jobs.find((j) => j.key === 'specials_merge');
      assert.equal(mergeJob?.last_status, 'ok');
    } finally {
      store.runSpecialsMergeToTvS00Real = origRunSpecialsMerge;
      store.secrets.cookie115 = origStoreCookie;
      store.cfg = origStoreCfg;
      resetSchedulerStateForTest();
    }
  } finally {
    globalThis.fetch = origFetch;
    reset115RateLimitState();
    st?.db.close();
    if (origDbEnv === undefined) delete process.env.CLOUDSUB_DB;
    else process.env.CLOUDSUB_DB = origDbEnv;
    if (origCleanEnv === undefined) delete process.env.CLOUDSUB_CLEAN_START;
    else process.env.CLOUDSUB_CLEAN_START = origCleanEnv;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('FX-23: Round 5 Phase 3 — out-of-range fake-episode STRM 3-tier cleanup, circuit breaker, write gate, hygiene API & strm_sync trigger', async () => {
  const origFetch = globalThis.fetch;
  const origDbEnv = process.env.CLOUDSUB_DB;
  const origCleanEnv = process.env.CLOUDSUB_CLEAN_START;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cloudsub-fx23-hygiene-'));
  const strmDir = path.join(tmpDir, 'strm');
  const dbPath = path.join(tmpDir, 'cloudsub.db');
  let st: CloudSubStore | null = null;

  try {
    process.env.CLOUDSUB_DB = dbPath;
    process.env.CLOUDSUB_CLEAN_START = 'true';
    st = new CloudSubStore();
    st.secrets.cookie115 = 'UID=mock_fx23_hygiene';
    st.secrets.tmdb_api_key = '';
    st.secrets.strm_secret = 'fx23_test_secret';
    st.secrets.emby_api_key = 'fx23_emby_key';
    st.cfg.library_root_cid = '950001';
    st.cfg.strm_enable = true;
    st.cfg.strm_dir = strmDir;
    st.cfg.strm_base_url = 'http://127.0.0.1:3000';
    st.cfg.strm_nfo_mode = 'off';
    st.cfg.emby_url = 'http://127.0.0.1:8096';
    st.cfg.emby_auto_refresh = true;
    st.cfg.emby_server_mode = 'proxy';
    st.cfg.strm_auto_clean_out_of_range = true;

    const baseSub = {
      media_type: 'tv' as const,
      alias: '',
      poster: '',
      overview: '',
      genres: ['动画'],
      region: '华语' as const,
      status: 'active' as const,
      state: '追更中',
      state_detail: '',
      include_words: '',
      exclude_words: '',
      year_strict: false,
      have_eps: 0,
      missing_eps: 0,
      special_eps: 0,
      extra_list: [],
      py: 't',
      pyi: 't',
      created_at: 1700000000,
      last_poll_at: 0,
    };

    // 1) 斗破苍穹 (5 seasons, total 220 eps; S05 has 52 normal + 91 fake S05E1041..S05E1131 + Season 00/S00E01)
    const dpSub: Subscription = {
      ...baseSub,
      id: 20,
      tmdb_id: 77333,
      title: '斗破苍穹',
      official: '斗破苍穹',
      year: '2017',
      total_eps: 220,
      aired_eps: 220,
      have_eps: 143,
      missing_eps: 77,
      special_eps: 1,
      tmdb_status: 'Returning Series',
      season_map: [
        { season_number: 1, episode_count: 12, aired_episode_count: 12 },
        { season_number: 2, episode_count: 12, aired_episode_count: 12 },
        { season_number: 3, episode_count: 12, aired_episode_count: 12 },
        { season_number: 4, episode_count: 24, aired_episode_count: 24 },
        { season_number: 5, episode_count: 160, aired_episode_count: 160 },
      ],
    };

    // 2) 灵笼 (no episode group bound; TMDB default S01=12, S02=12; local has S01E01..16 + S02E01..12 -> Tier 3 protected!)
    const llSub: Subscription = {
      ...baseSub,
      id: 21,
      tmdb_id: 95566,
      title: '灵笼',
      official: '灵笼',
      year: '2019',
      total_eps: 24,
      aired_eps: 24,
      have_eps: 28,
      missing_eps: 0,
      tmdb_status: 'Returning Series',
      season_map: [
        { season_number: 1, episode_count: 12, aired_episode_count: 12 },
        { season_number: 2, episode_count: 12, aired_episode_count: 12 },
      ],
    };

    // 3) Ended show with bound episode group + 2 mild overflow eps -> Tier 2 eligible (below circuit breaker)
    const endedEgSub: Subscription = {
      ...baseSub,
      id: 22,
      tmdb_id: 88001,
      title: '完结剧集组测试',
      official: '完结剧集组测试',
      year: '2022',
      total_eps: 12,
      aired_eps: 12,
      have_eps: 14,
      tmdb_status: 'Ended',
      tmdb_episode_group_id: 'eg_ended_1',
      tmdb_episode_group_name: '默认剧集组',
      season_map: [{ season_number: 1, episode_count: 12, aired_episode_count: 12 }],
    };

    // 4) Ended show with bound episode group + 12 live overflow eps out of 17 (>50% && >=10) -> circuit breaker!
    const fuseSub: Subscription = {
      ...baseSub,
      id: 23,
      tmdb_id: 88002,
      title: '熔断保护测试剧',
      official: '熔断保护测试剧',
      year: '2022',
      total_eps: 10,
      aired_eps: 10,
      have_eps: 17,
      tmdb_status: 'Ended',
      tmdb_episode_group_id: 'eg_fuse_1',
      tmdb_episode_group_name: '熔断剧集组',
      season_map: [{ season_number: 1, episode_count: 10, aired_episode_count: 10 }],
    };

    // 5) Unbound show with 1 confirmed-dead overflow ep -> Tier 2 eligible + DB index deletion
    const deadOverflowSub: Subscription = {
      ...baseSub,
      id: 24,
      tmdb_id: 88003,
      title: '死链溢出测试剧',
      official: '死链溢出测试剧',
      year: '2023',
      total_eps: 12,
      aired_eps: 12,
      have_eps: 13,
      tmdb_status: 'Returning Series',
      season_map: [{ season_number: 1, episode_count: 12, aired_episode_count: 12 }],
    };

    st.subs = [dpSub, llSub, endedEgSub, fuseSub, deadOverflowSub];

    const manifest: Record<string, { relPath: string; fid: string; pickCode: string; fileName: string; syncedAt: number }> = {};
    const addLocalStrm = (
      relSegments: string[],
      mediaFileName: string,
      pickCode: string,
      fid: string,
      withSidecars: { nfo?: boolean; thumb?: boolean } = {}
    ): string => {
      const wr = writeStrmFile({
        strmRoot: strmDir,
        baseUrl: st!.cfg.strm_base_url,
        secret: st!.secrets.strm_secret,
        relativeSegments: relSegments,
        mediaFileName,
        pickCode,
      });
      assert.equal(wr.ok, true);
      const strmPath = wr.strmPath!;
      const relPath = path.relative(strmDir, strmPath).split(path.sep).join('/');
      manifest[relPath] = { relPath, fid, pickCode, fileName: mediaFileName, syncedAt: 1700000000 };
      const stem = strmPath.replace(/\.strm$/i, '');
      if (withSidecars.nfo) fs.writeFileSync(`${stem}.nfo`, '<episodedetails/>', 'utf8');
      if (withSidecars.thumb) fs.writeFileSync(`${stem}-thumb.jpg`, 'MOCK_JPG', 'utf8');
      return relPath;
    };

    // Populate 斗破苍穹: 52 normal S05 + 91 fake S05E1041..S05E1131 (each with .nfo + -thumb.jpg) + Season 00/S00E01
    const dpSegsS05 = ['动漫', '国产动画', '斗破苍穹 (2017) {tmdb-77333}', 'Season 05'];
    const dpSegsS00 = ['动漫', '国产动画', '斗破苍穹 (2017) {tmdb-77333}', 'Season 00'];
    for (let ep = 1; ep <= 52; ep++) {
      const epTag = String(ep).padStart(2, '0');
      addLocalStrm(dpSegsS05, `斗破苍穹 (2017) - S05E${epTag}.2160P.mp4`, `dpnorm${String(ep).padStart(4, '0')}`, `fid_dpn_${ep}`, { nfo: true });
    }
    const fakeDpRels: string[] = [];
    for (let ep = 1041; ep <= 1131; ep++) {
      const rel = addLocalStrm(
        dpSegsS05,
        `斗破苍穹 (2017) - S05E${ep}.2160P.mp4`,
        `dpfake${ep}`,
        `fid_dpf_${ep}`,
        { nfo: true, thumb: true }
      );
      fakeDpRels.push(rel);
    }
    assert.equal(fakeDpRels.length, 91);
    const dpSpecialRel = addLocalStrm(dpSegsS00, '斗破苍穹 (2017) - S00E01.2160P.mp4', 'dpspec0001', 'fid_dps_1', { nfo: true });

    // Populate 灵笼: S01E01..16 + S02E01..12
    const llSegsS01 = ['动漫', '国产动画', '灵笼 (2019) {tmdb-95566}', 'Season 01'];
    const llSegsS02 = ['动漫', '国产动画', '灵笼 (2019) {tmdb-95566}', 'Season 02'];
    for (let ep = 1; ep <= 16; ep++) {
      addLocalStrm(llSegsS01, `灵笼 (2019) - S01E${String(ep).padStart(2, '0')}.2160P.mp4`, `lls1e${String(ep).padStart(4, '0')}`, `fid_ll1_${ep}`);
    }
    for (let ep = 1; ep <= 12; ep++) {
      addLocalStrm(llSegsS02, `灵笼 (2019) - S02E${String(ep).padStart(2, '0')}.2160P.mp4`, `lls2e${String(ep).padStart(4, '0')}`, `fid_ll2_${ep}`);
    }

    // Populate 完结剧集组测试: S01E01..12 + S01E13..14 (Tier 2)
    const egSegs = ['剧集', '国产剧', '完结剧集组测试 (2022) {tmdb-88001}', 'Season 01'];
    for (let ep = 1; ep <= 14; ep++) {
      addLocalStrm(egSegs, `完结剧集组测试 (2022) - S01E${String(ep).padStart(2, '0')}.1080P.mp4`, `egep00${String(ep).padStart(4, '0')}`, `fid_eg_${ep}`, { nfo: true });
    }

    // Populate 熔断保护测试剧: S01E01..05 + S01E11..22 (12 live Tier 2 out of 17 -> circuit broken!)
    const fuseSegs = ['剧集', '国产剧', '熔断保护测试剧 (2022) {tmdb-88002}', 'Season 01'];
    for (let ep = 1; ep <= 5; ep++) {
      addLocalStrm(fuseSegs, `熔断保护测试剧 (2022) - S01E${String(ep).padStart(2, '0')}.1080P.mp4`, `fusenm${String(ep).padStart(4, '0')}`, `fid_fn_${ep}`);
    }
    for (let ep = 11; ep <= 22; ep++) {
      addLocalStrm(fuseSegs, `熔断保护测试剧 (2022) - S01E${String(ep).padStart(2, '0')}.1080P.mp4`, `fuseov${String(ep).padStart(4, '0')}`, `fid_fo_${ep}`);
    }

    // Populate 死链溢出测试剧: S01E01..12 + S01E13 (dead pickCode)
    const deadSegs = ['剧集', '国产剧', '死链溢出测试剧 (2023) {tmdb-88003}', 'Season 01'];
    for (let ep = 1; ep <= 13; ep++) {
      addLocalStrm(deadSegs, `死链溢出测试剧 (2023) - S01E${String(ep).padStart(2, '0')}.1080P.mp4`, `deadep${String(ep).padStart(4, '0')}`, `fid_de_${ep}`, { nfo: true });
    }
    saveStrmManifest(strmDir, manifest);

    // Mock Emby refresh fetch to count debounced refreshes (0 real network calls!)
    let embyRefreshCount = 0;
    globalThis.fetch = (async (input: string | URL | Request) => {
      const u = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (u.includes('/emby/Library/Refresh')) {
        embyRefreshCount += 1;
        return new Response(null, { status: 204 });
      }
      throw new Error(`Unexpected fetch in FX-23: ${u}`);
    }) as typeof fetch;

    // Register POST /api/strm/hygiene via lightweight mock express app
    type RouteHandler = (req: { body?: unknown }, res: { status: (c: number) => { json: (p: unknown) => void }; json: (p: unknown) => void }) => unknown;
    const postRoutes = new Map<string, RouteHandler>();
    const mockApp = {
      get: () => {},
      head: () => {},
      post: (routePath: string, handler: RouteHandler) => {
        postRoutes.set(routePath, handler);
      },
    } as unknown as import('express').Express;
    let clearedProxyCache = 0;
    registerStrmRoutes(mockApp, {
      store: st,
      embyProxyManager: {
        clearMediaCache: () => {
          clearedProxyCache += 1;
        },
        reconcile: () => {},
        getStatus: () => ({ running: false, port: 8095 }),
      } as unknown as import('../src/server/routes/types.ts').BaseRouteDeps['embyProxyManager'],
      port: 3000,
    });

    const invokeHygienePost = async (body: Record<string, unknown>) => {
      const handler = postRoutes.get('/api/strm/hygiene');
      assert.ok(handler, 'POST /api/strm/hygiene must be registered');
      let statusCode = 200;
      let payload: unknown = null;
      await handler(
        { body },
        {
          status(c: number) {
            statusCode = c;
            return {
              json(p: unknown) {
                payload = p;
              },
            };
          },
          json(p: unknown) {
            payload = p;
          },
        }
      );
      return { statusCode, payload: payload as Awaited<ReturnType<CloudSubStore['runStrmHygieneReal']>> };
    };

    // 1) POST /api/strm/hygiene with {} defaults to dry=true, cleanOutOfRange=true
    const dryResp = await invokeHygienePost({});
    assert.equal(dryResp.statusCode, 200);
    assert.equal(dryResp.payload.dry, true, 'POST /api/strm/hygiene must default to dry=true');
    assert.equal(dryResp.payload.cleanOutOfRange, true);
    assert.equal(dryResp.payload.checkDeadLinks, false);
    const dryOor = dryResp.payload.outOfRange!;
    assert.equal(dryOor.tier1ForeignCount, 91, 'Dry-run must report exact 91 foreign_episode files on 斗破苍穹');
    assert.equal(dryOor.deletedStrmCount, 0, 'Dry-run must delete 0 files');
    assert.equal(dryOor.deletedSidecarCount, 0, 'Dry-run must delete 0 sidecars');
    assert.equal(dryOor.circuitBrokenShows, 1, 'Dry-run must report 1 circuit-broken show (熔断保护测试剧)');
    assert.equal(
      dryOor.protectedFindings.filter((f) => f.tmdbId === 95566).length,
      4,
      '灵笼 S01E13..S01E16 must be classified as Tier 3 protected'
    );
    // Verify all 91 fake files still exist on disk after dry-run
    for (const rel of fakeDpRels) {
      assert.equal(fs.existsSync(path.join(strmDir, rel)), true);
    }

    // 1b) checkDeadLinks is implemented in Phase 4 (covered in FX-24); verify dry=true with cleanOutOfRange=false does not delete out-of-range files
    const dryOnlyCheckEmpty = await invokeHygienePost({ dry: true, cleanOutOfRange: false, checkDeadLinks: false });
    assert.equal(dryOnlyCheckEmpty.statusCode, 200);
    assert.equal(dryOnlyCheckEmpty.payload.cleanOutOfRange, false);
    assert.equal(dryOnlyCheckEmpty.payload.checkDeadLinks, false);

    // 2) Apply via POST /api/strm/hygiene { dry: false, cleanOutOfRange: true }
    const applyResp = await invokeHygienePost({ dry: false, cleanOutOfRange: true });
    assert.equal(applyResp.statusCode, 200);
    assert.equal(applyResp.payload.dry, false);
    const applyOor = applyResp.payload.outOfRange!;
    assert.equal(applyOor.tier1ForeignCount, 91);
    assert.equal(applyOor.deletedStrmCount, 93, 'Should delete 91 Tier 1 (斗破) + 2 Tier 2 (完结剧集组测试) = 93 STRMs');
    assert.equal(
      applyOor.deletedSidecarCount,
      91 * 2 + 2,
      'Should delete 91*.nfo + 91*-thumb.jpg + 2*.nfo = 184 sidecars'
    );
    assert.equal(applyOor.removedManifestCount, 93, 'Should prune all 93 deleted entries from manifest');
    assert.equal(applyOor.circuitBrokenShows, 1, '熔断保护测试剧 must trigger circuit breaker and delete 0');
    assert.equal(applyResp.payload.reconciledCounts, true);
    assert.equal(applyResp.payload.embyRefreshed, true);
    assert.equal(embyRefreshCount, 1, 'Should trigger 1 debounced Emby refresh');
    assert.equal(clearedProxyCache, 1);

    // Verify 斗破苍穹 disk state & manifest & reconciled subscription counts
    const afterManifest = loadStrmManifest(strmDir);
    for (const rel of fakeDpRels) {
      const full = path.join(strmDir, rel);
      const stem = full.replace(/\.strm$/i, '');
      assert.equal(fs.existsSync(full), false, `Fake STRM should be removed: ${rel}`);
      assert.equal(fs.existsSync(`${stem}.nfo`), false, `Fake sidecar .nfo should be removed: ${rel}`);
      assert.equal(fs.existsSync(`${stem}-thumb.jpg`), false, `Fake sidecar -thumb.jpg should be removed: ${rel}`);
      assert.equal(afterManifest[rel], undefined, `Fake manifest entry should be removed: ${rel}`);
    }
    for (let ep = 1; ep <= 52; ep++) {
      const epTag = String(ep).padStart(2, '0');
      const full = path.join(strmDir, ...dpSegsS05, `斗破苍穹 (2017) - S05E${epTag}.2160P.strm`);
      assert.equal(fs.existsSync(full), true, `Normal S05E${epTag} must be preserved`);
      assert.equal(fs.existsSync(full.replace(/\.strm$/i, '.nfo')), true, `Normal S05E${epTag} .nfo must be preserved`);
    }
    assert.equal(fs.existsSync(path.join(strmDir, dpSpecialRel)), true, 'Season 00/S00E01 must be immune & preserved');
    assert.equal(dpSub.have_eps, 52, '斗破苍穹 have_eps must be reconciled down to 52');
    assert.equal(dpSub.special_eps, 1, '斗破苍穹 special_eps must remain 1');

    // Verify 灵笼 mild overflow completely preserved + audit_findings recorded
    for (let ep = 1; ep <= 16; ep++) {
      assert.equal(
        fs.existsSync(path.join(strmDir, ...llSegsS01, `灵笼 (2019) - S01E${String(ep).padStart(2, '0')}.2160P.strm`)),
        true,
        `灵笼 S01E${ep} must be protected by Tier 3`
      );
    }
    const auditFindings = st.db.listAuditFindings<import('../src/types/cloudsub.ts').FunctionalAuditFinding>();
    assert.ok(
      auditFindings.some((f) => f.boundTmdbId === 95566 && f.id.startsWith('strm_hygiene_tier3:')),
      '灵笼 Tier 3 protection must be recorded in audit_findings'
    );
    assert.ok(
      auditFindings.some((f) => f.boundTmdbId === 88002 && f.id.startsWith('strm_hygiene_fuse:')),
      '熔断保护测试剧 circuit breaker must be recorded in audit_findings'
    );

    // Verify 熔断保护测试剧 all 17 files intact (0 deleted)
    for (let ep = 11; ep <= 22; ep++) {
      assert.equal(
        fs.existsSync(path.join(strmDir, ...fuseSegs, `熔断保护测试剧 (2022) - S01E${String(ep).padStart(2, '0')}.1080P.strm`)),
        true,
        `Circuit-broken live Tier 2 file S01E${ep} must NOT be deleted`
      );
    }

    // 2b) Second apply run is idempotent (0 deletions)
    const rerunResp = await invokeHygienePost({ dry: false, cleanOutOfRange: true });
    assert.equal(rerunResp.payload.outOfRange?.deletedStrmCount, 0, 'Idempotent re-run must delete 0 files');
    assert.equal(rerunResp.payload.outOfRange?.tier1ForeignCount, 0);

    // 3) Tier 2 confirmed dead on 115 + db.deleteCloud115FilesByPickCodesOrFids + empty Season 09 dir prune
    st.db.replaceCloud115FolderSnapshot(
      'cid_dead_s01',
      [
        { fid: 'fid_de_12', cid: 'cid_dead_s01', pickCode: 'deadep0012', name: '死链溢出测试剧 (2023) - S01E12.1080P.mp4', size: 1000, sha1: 's12' },
        { fid: 'fid_de_13', cid: 'cid_dead_s01', pickCode: 'deadep0013', name: '死链溢出测试剧 (2023) - S01E13.1080P.mp4', size: 1000, sha1: 's13' },
      ],
      deadSegs.join('/')
    );
    const dpSegsS09 = ['动漫', '国产动画', '斗破苍穹 (2017) {tmdb-77333}', 'Season 09'];
    const s09Rel = addLocalStrm(dpSegsS09, '斗破苍穹 (2017) - S09E01.2160P.mp4', 'dps09fake1', 'fid_dps09_1', { nfo: true });
    // Also verify cleanOutOfRangeStrmsReal directly in dry mode on Season 09
    const directDryS09 = cleanOutOfRangeStrmsReal({
      strmRoot: strmDir,
      subs: st.subs,
      dry: true,
      onlyTmdbIds: [77333],
    });
    assert.equal(directDryS09.tier1ForeignCount, 1);
    assert.equal(directDryS09.deletedStrmCount, 0);

    const deadAndS09Res = await st.runStrmHygieneReal({
      dry: false,
      cleanOutOfRange: true,
      onlyTmdbIds: [77333, 88003],
      confirmedDeadPickCodes: new Set(['deadep0013']),
    });
    assert.equal(deadAndS09Res.outOfRange?.deletedStrmCount, 2, 'Should clean confirmed-dead Tier 2 S01E13 + Tier 1 S09E01');
    assert.equal(deadAndS09Res.outOfRange?.deletedCloudIndexCount, 1, 'Should delete 1 dirty cloud115_files row by pickCode/fid');
    assert.equal(fs.existsSync(path.join(strmDir, s09Rel)), false);
    assert.equal(fs.existsSync(path.join(strmDir, ...dpSegsS09)), false, 'Empty Season 09 directory must be pruned');
    // Emby refresh must be debounced within 30s window -> count stays 1!
    assert.equal(embyRefreshCount, 1, 'Rapid follow-up Emby refresh must be debounced');
    const remainingDeadFolderFiles = st.db.listCloud115FilesWithRelPath().filter((r) => r.cid === 'cid_dead_s01');
    assert.equal(remainingDeadFolderFiles.length, 1);
    assert.equal(remainingDeadFolderFiles[0].pickCode, 'deadep0012');

    // Direct check of db.deleteCloud115FilesByPickCodes
    assert.equal(st.db.deleteCloud115FilesByPickCodes(['deadep0012']), 1);
    assert.equal(st.db.listCloud115FilesWithRelPath().filter((r) => r.cid === 'cid_dead_s01').length, 0);

    // 4) Write gate: reconcileStrmFromCloud115DbReal refuses to write back S05E1041 while allowing valid S05E53 & S00E02
    st.db.replaceCloud115FolderSnapshot(
      'cid_dp_s05',
      [
        { fid: 'fid_dpf_1041', cid: 'cid_dp_s05', pickCode: 'dpfake1041', name: '斗破苍穹 (2017) - S05E1041.2160P.mp4', size: 2000, sha1: 'sf1041' },
        { fid: 'fid_dpn_53', cid: 'cid_dp_s05', pickCode: 'dpnorm0053', name: '斗破苍穹 (2017) - S05E53.2160P.mp4', size: 2000, sha1: 'sn53' },
      ],
      dpSegsS05.join('/')
    );
    st.db.replaceCloud115FolderSnapshot(
      'cid_dp_s00',
      [
        { fid: 'fid_dps_2', cid: 'cid_dp_s00', pickCode: 'dpspec0002', name: '斗破苍穹 (2017) - S00E02.2160P.mp4', size: 2000, sha1: 'sp2' },
      ],
      dpSegsS00.join('/')
    );
    const dbGateRes = reconcileStrmFromCloud115DbReal({
      indexedFiles: st.db.listCloud115FilesWithRelPath(),
      strmRoot: strmDir,
      baseUrl: st.cfg.strm_base_url,
      secret: st.secrets.strm_secret,
      subs: st.subs,
    });
    assert.equal(dbGateRes.ok, true);
    assert.equal(dbGateRes.blockedForeignCount, 1, 'db_reconcile write gate must block S05E1041');
    assert.equal(
      fs.existsSync(path.join(strmDir, ...dpSegsS05, '斗破苍穹 (2017) - S05E1041.2160P.strm')),
      false,
      'S05E1041 MUST NOT be written back by db_reconcile'
    );
    assert.equal(
      fs.existsSync(path.join(strmDir, ...dpSegsS05, '斗破苍穹 (2017) - S05E53.2160P.strm')),
      true,
      'Valid S05E53 must be written normally'
    );
    assert.equal(
      fs.existsSync(path.join(strmDir, ...dpSegsS00, '斗破苍穹 (2017) - S00E02.2160P.strm')),
      true,
      'Season 00 S00E02 must pass write gate'
    );

    // 4b) Write gate in sync115LibraryToStrmReal (mocked 115 drive listing with S05E1041 + S05E54)
    const drive = createMock115Drive();
    const rootCid = drive.addDir('950001', '0', '媒体库');
    const c1 = drive.addDir('950100', rootCid, '动漫');
    const c2 = drive.addDir('950101', c1, '国产动画');
    const cShow = drive.addDir('950102', c2, '斗破苍穹 (2017) {tmdb-77333}');
    const cS05 = drive.addDir('950103', cShow, 'Season 05');
    const fakeFid = drive.addFile('950201', cS05, '斗破苍穹 (2017) - S05E1041.2160P.mp4', 2_000_000_000, 'SHAF1041');
    drive.nodes.get(fakeFid)!.pc = 'dpfake1041';
    const goodFid = drive.addFile('950202', cS05, '斗破苍穹 (2017) - S05E54.2160P.mp4', 2_000_000_000, 'SHAG0054');
    drive.nodes.get(goodFid)!.pc = 'dpnorm0054';
    globalThis.fetch = drive.mockFetch as unknown as typeof fetch;
    const cloudGateRes = await sync115LibraryToStrmReal({
      cookie: st.secrets.cookie115,
      libraryRootCid: rootCid,
      strmRoot: strmDir,
      baseUrl: st.cfg.strm_base_url,
      secret: st.secrets.strm_secret,
      pruneOrphans: false,
      syncSubtitles: false,
      subs: st.subs,
    });
    assert.equal(cloudGateRes.ok, true);
    assert.equal(cloudGateRes.blockedForeignCount, 1, 'sync115LibraryToStrmReal write gate must block S05E1041');
    assert.equal(
      fs.existsSync(path.join(strmDir, ...dpSegsS05, '斗破苍穹 (2017) - S05E1041.2160P.strm')),
      false,
      'S05E1041 MUST NOT be written by cloud sync'
    );
    assert.equal(
      fs.existsSync(path.join(strmDir, ...dpSegsS05, '斗破苍穹 (2017) - S05E54.2160P.strm')),
      true,
      'Valid S05E54 must be written by cloud sync'
    );

    // 5) strm_sync via store.syncStrmLibraryReal & scheduler respects strm_auto_clean_out_of_range
    const strayFakeRel = addLocalStrm(dpSegsS05, '斗破苍穹 (2017) - S05E1099.2160P.mp4', 'dpfake1099', 'fid_dpf_1099');
    st.cfg.strm_auto_clean_out_of_range = false;
    const syncNoClean = await st.syncStrmLibraryReal({ mode: 'db' });
    assert.equal(syncNoClean.ok, true);
    assert.equal(syncNoClean.outOfRangeCleaned, 0, 'Toggle OFF must skip out-of-range auto clean');
    assert.equal(fs.existsSync(path.join(strmDir, strayFakeRel)), true);

    st.cfg.strm_auto_clean_out_of_range = true;
    const syncWithClean = await st.syncStrmLibraryReal({ mode: 'db' });
    assert.equal(syncWithClean.ok, true);
    assert.equal(syncWithClean.outOfRangeCleaned, 1, 'Toggle ON must auto-clean stray S05E1099 at end of strm_sync');
    assert.equal(fs.existsSync(path.join(strmDir, strayFakeRel)), false);
    assert.ok(
      st.logs.some((l) => l.stage === 'STRM写门禁' && l.level === 'WARN'),
      'Write gate must emit WARN log in store.syncStrmLibraryReal'
    );

    // Verify scheduler strm_sync forwards strm_auto_clean_out_of_range flag
    const origStoreCookie = store.secrets.cookie115;
    const origStoreCfg = { ...store.cfg };
    const origSyncStrm = store.syncStrmLibraryReal;
    const capturedCleanFlags: Array<boolean | undefined> = [];
    try {
      resetSchedulerStateForTest();
      store.cfg.jobs_enable = true;
      store.cfg.pansou_url = '';
      store.cfg.mikan_enable = false;
      store.cfg.emby_url = '';
      store.cfg.strm_enable = true;
      store.cfg.emby_server_mode = 'proxy';
      store.cfg.instant_enable = false;
      store.cfg.cover_auto_enable = false;
      store.cfg.checkin_115_enable = false;
      store.cfg.special_merge_to_tv_s00 = false;
      store.cfg.llm_base = '';
      store.cfg.cdir_cid = '';
      store.cfg.daily_report_last_date = '2099-12-31';
      store.secrets.cookie115 = 'UID=mock_sched_strm_hygiene';
      store.syncStrmLibraryReal = async (opts) => {
        capturedCleanFlags.push(opts?.cleanOutOfRange);
        return {
          ok: true,
          mode: 'db_reconcile',
          scannedDirs: 1,
          scannedVideos: 1,
          createdOrUpdated: 0,
          skipped: 1,
          prunedOrphans: 0,
          syncedSubtitles: 0,
          deletedCloudFiles: 0,
          outOfRangeCleaned: opts?.cleanOutOfRange ? 1 : 0,
          strmCount: 1,
          msg: 'mock strm sync ok',
        };
      };

      store.cfg.strm_auto_clean_out_of_range = false;
      const offRun = await runScheduledTick({ awaitAll: true, nowSecOverride: 1850000000 });
      assert.equal(offRun.includes('strm_sync'), true);
      assert.equal(capturedCleanFlags[0], false);

      store.cfg.strm_auto_clean_out_of_range = true;
      const onRun = await runScheduledTick({ awaitAll: true, nowSecOverride: 1850050000 });
      assert.equal(onRun.includes('strm_sync'), true);
      assert.equal(capturedCleanFlags[1], true);
    } finally {
      store.syncStrmLibraryReal = origSyncStrm;
      store.secrets.cookie115 = origStoreCookie;
      store.cfg = origStoreCfg;
      resetSchedulerStateForTest();
    }
  } finally {
    globalThis.fetch = origFetch;
    reset115RateLimitState();
    st?.db.close();
    if (origDbEnv === undefined) delete process.env.CLOUDSUB_DB;
    else process.env.CLOUDSUB_DB = origDbEnv;
    if (origCleanEnv === undefined) delete process.env.CLOUDSUB_CLEAN_START;
    else process.env.CLOUDSUB_CLEAN_START = origCleanEnv;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ===========================================================================
// FX-24a: 115 errorKind classifier, auth_expired/rate_limited/batch fuses (0 delete),
//         30 dead-link STRM removal + idempotency + done reopen + reseek unlock
//         (while dead_magnet_hashes & permanent expired shares stay blocked)
// ===========================================================================
test('FX-24a: 115 errorKind classification, circuit breakers (0 delete), 30 dead STRMs cleanup + reopen/reseek closure', async () => {
  const origFetch = globalThis.fetch;
  const origDbEnv = process.env.CLOUDSUB_DB;
  const origCleanEnv = process.env.CLOUDSUB_CLEAN_START;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cloudsub-fx24a-'));
  const strmDir = path.join(tmpDir, 'strm');
  const dbPath = path.join(tmpDir, 'cloudsub.db');
  let st: CloudSubStore | null = null;

  try {
    // 1) Pure classifier classify115ResolveFailure coverage
    assert.equal(classify115ResolveFailure({ errno: 99 }), 'auth_expired');
    assert.equal(classify115ResolveFailure({ errno: 990001 }), 'auth_expired');
    assert.equal(classify115ResolveFailure({ message: '请重新登录 115 网盘' }), 'auth_expired');
    assert.equal(classify115ResolveFailure({ message: '未登录，无法获取直链' }), 'auth_expired');
    assert.equal(classify115ResolveFailure({ message: 'invalid cookie' }), 'auth_expired');
    assert.equal(classify115ResolveFailure({ emptyCookie: true }), 'auth_expired');
    assert.equal(classify115ResolveFailure({ httpStatus: 401 }), 'auth_expired');

    assert.equal(classify115ResolveFailure({ httpStatus: 405 }), 'rate_limited');
    assert.equal(classify115ResolveFailure({ httpStatus: 429 }), 'rate_limited');
    assert.equal(classify115ResolveFailure({ message: '操作过于频繁，请稍后再试' }), 'rate_limited');
    assert.equal(classify115ResolveFailure({ message: '触发安全风控，请输入验证码' }), 'rate_limited');
    assert.equal(classify115ResolveFailure({ message: '接口限流中' }), 'rate_limited');

    assert.equal(classify115ResolveFailure({ fileStatus: 0 }), 'not_transcoded');
    assert.equal(classify115ResolveFailure({ fileStatus: 2 }), 'not_transcoded');
    assert.equal(classify115ResolveFailure({ message: '115 云端视频仍在转码' }), 'not_transcoded');

    assert.equal(classify115ResolveFailure({ message: '文件不存在' }), 'not_found');
    assert.equal(classify115ResolveFailure({ message: '目标文件已被删除或移入回收站' }), 'not_found');
    assert.equal(classify115ResolveFailure({ invalidPickCode: true }), 'not_found');
    assert.equal(classify115ResolveFailure({ proApiStateTrueEmptyOrFalseUrl: true }), 'not_found');

    assert.equal(classify115ResolveFailure({ httpStatus: 502 }), 'transient');
    assert.equal(classify115ResolveFailure({ httpStatus: 500 }), 'transient');
    assert.equal(classify115ResolveFailure({ networkError: true, message: 'fetch failed: ETIMEDOUT' }), 'transient');
    assert.equal(classify115ResolveFailure({ message: '文件大小超出限制，请使用115电脑端下载' }), 'transient');

    // Safety priority: auth_expired & rate_limited MUST beat not_found
    assert.equal(
      classify115ResolveFailure({ errno: 99, message: '文件不存在', proApiStateTrueEmptyOrFalseUrl: true }),
      'auth_expired'
    );
    assert.equal(
      classify115ResolveFailure({ httpStatus: 429, message: '文件不存在', proApiStateTrueEmptyOrFalseUrl: true }),
      'rate_limited'
    );

    // 2) Live resolver errorKind checks (offline mocked fetch + mocked ProAPI decoder)
    setM115ProApiDecoderForTest((data) => Buffer.from(data, 'base64').toString('utf8'));
    let proMode: 'alive' | 'empty' | 'url_false' | 'auth990001' | 'http429' | 'timeout' = 'url_false';
    let downloadMode: 'size_limit' | 'not_found' | 'auth99' = 'not_found';
    let videoMode: 'not_transcoded' | 'not_found' | 'rate_limit' = 'not_transcoded';

    globalThis.fetch = (async (input: string | URL | Request) => {
      const u = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (u.includes('proapi.115.com/app/chrome/downurl')) {
        if (proMode === 'timeout') throw new Error('AbortError: request timed out');
        if (proMode === 'auth990001') {
          return new Response(JSON.stringify({ state: false, errno: 990001, msg: '登录失效' }), { status: 200 });
        }
        if (proMode === 'http429') {
          return new Response(JSON.stringify({ state: false, msg: 'too many requests' }), { status: 429 });
        }
        if (proMode === 'empty') {
          return new Response(JSON.stringify({ state: true, data: Buffer.from('{}').toString('base64') }), { status: 200 });
        }
        if (proMode === 'url_false') {
          const payload = JSON.stringify({ f1: { file_name: 'a.mp4', file_size: 100, url: false } });
          return new Response(JSON.stringify({ state: true, data: Buffer.from(payload).toString('base64') }), { status: 200 });
        }
        const okPayload = JSON.stringify({
          f1: { file_name: 'a.mp4', file_size: 100, url: { url: 'https://cdn.115cdn.net/ok.mp4?t=1999999999' } },
        });
        return new Response(JSON.stringify({ state: true, data: Buffer.from(okPayload).toString('base64') }), { status: 200 });
      }
      if (u.includes('webapi.115.com/files/download')) {
        if (downloadMode === 'auth99') {
          return new Response(JSON.stringify({ state: false, errno: 99, msg: '请重新登录' }), { status: 200 });
        }
        if (downloadMode === 'size_limit') {
          return new Response(JSON.stringify({ state: false, msg: '文件大小超出限制，请使用115电脑端下载' }), { status: 200 });
        }
        return new Response(JSON.stringify({ state: false, msg: '文件不存在' }), { status: 200 });
      }
      if (u.includes('webapi.115.com/files/video')) {
        if (videoMode === 'not_transcoded') {
          return new Response(JSON.stringify({ state: true, file_status: 0, video_url: '' }), { status: 200 });
        }
        if (videoMode === 'rate_limit') {
          return new Response(JSON.stringify({ state: false, msg: '请求过于频繁，请稍后再试' }), { status: 405 });
        }
        return new Response(JSON.stringify({ state: false, msg: '文件已被删除' }), { status: 200 });
      }
      throw new Error(`Unexpected fetch in FX-24a step 2: ${u}`);
    }) as typeof fetch;

    proMode = 'empty';
    const rEmpty = await resolve115ProDirectUrlReal({ cookie: 'UID=u1', pickCode: 'pc000001', forceRefresh: true });
    assert.equal(rEmpty.ok, false);
    assert.equal(rEmpty.errorKind, 'not_found');

    proMode = 'url_false';
    const rUrlFalse = await resolve115ProDirectUrlReal({ cookie: 'UID=u1', pickCode: 'pc000002', forceRefresh: true });
    assert.equal(rUrlFalse.ok, false);
    assert.equal(rUrlFalse.errorKind, 'not_found');

    proMode = 'auth990001';
    const rAuth = await resolve115ProDirectUrlReal({ cookie: 'UID=u1', pickCode: 'pc000003', forceRefresh: true });
    assert.equal(rAuth.ok, false);
    assert.equal(rAuth.errorKind, 'auth_expired');

    proMode = 'http429';
    const rRate = await resolve115ProDirectUrlReal({ cookie: 'UID=u1', pickCode: 'pc000004', forceRefresh: true });
    assert.equal(rRate.ok, false);
    assert.equal(rRate.errorKind, 'rate_limited');

    proMode = 'timeout';
    const rTimeout = await resolve115ProDirectUrlReal({ cookie: 'UID=u1', pickCode: 'pc000005', forceRefresh: true });
    assert.equal(rTimeout.ok, false);
    assert.equal(rTimeout.errorKind, 'transient');

    downloadMode = 'size_limit';
    const rDlSize = await resolve115DirectUrlReal({ cookie: 'UID=u1', pickCode: 'pc000006', forceRefresh: true });
    assert.equal(rDlSize.errorKind, 'transient', 'Legacy download size limit MUST be transient, never not_found');
    downloadMode = 'not_found';
    const rDlNf = await resolve115DirectUrlReal({ cookie: 'UID=u1', pickCode: 'pc000007', forceRefresh: true });
    assert.equal(rDlNf.errorKind, 'not_found');
    downloadMode = 'auth99';
    const rDlAuth = await resolve115DirectUrlReal({ cookie: 'UID=u1', pickCode: 'pc000008', forceRefresh: true });
    assert.equal(rDlAuth.errorKind, 'auth_expired');

    videoMode = 'not_transcoded';
    const rVidNt = await resolve115VideoPlayReal({ cookie: 'UID=u1', pickCode: 'pc000009', forceRefresh: true });
    assert.equal(rVidNt.notTranscoded, true);
    assert.equal(rVidNt.errorKind, 'not_transcoded');
    videoMode = 'not_found';
    const rVidNf = await resolve115VideoPlayReal({ cookie: 'UID=u1', pickCode: 'pc000010', forceRefresh: true });
    assert.equal(rVidNf.errorKind, 'not_found');
    videoMode = 'rate_limit';
    const rVidRl = await resolve115VideoPlayReal({ cookie: 'UID=u1', pickCode: 'pc000011', forceRefresh: true });
    assert.equal(rVidRl.errorKind, 'rate_limited');

    // 3) Full store + 200 STRM library (170 live + 30 dead) for auth/rate fuse, batch fuse, 30-dead cleanup & reseek
    process.env.CLOUDSUB_DB = dbPath;
    process.env.CLOUDSUB_CLEAN_START = 'true';
    st = new CloudSubStore();
    st.secrets.cookie115 = 'UID=mock_fx24a_cookie';
    st.secrets.tmdb_api_key = '';
    st.secrets.strm_secret = 'fx24a_secret';
    st.secrets.emby_api_key = 'fx24a_emby_key';
    st.cfg.strm_enable = true;
    st.cfg.strm_dir = strmDir;
    st.cfg.strm_base_url = 'http://127.0.0.1:3000';
    st.cfg.strm_nfo_mode = 'off';
    st.cfg.strm_dead_check_enable = true;
    st.cfg.emby_url = 'http://127.0.0.1:8096';
    st.cfg.emby_auto_refresh = true;
    st.cfg.emby_server_mode = 'proxy';
    st.cfg.pansou_url = 'http://127.0.0.1:18888';
    st.cfg.mikan_enable = false;
    st.cfg.auto_transfer = true;
    st.cfg.lib_check = true;

    const nowTs = 1860000000;
    // Done subscription (total 200 eps, 30 of them S01E01..S01E30 are 502 dead links, S01E31..S01E200 are live)
    const mainSub: Subscription = {
      id: 41,
      tmdb_id: 91041,
      media_type: 'tv',
      title: '死链补集测试剧',
      official: '死链补集测试剧',
      alias: '',
      year: '2024',
      poster: '',
      overview: '',
      genres: ['动画'],
      region: '华语',
      status: 'done',
      state: 'complete',
      state_detail: '已完结 · 齐集 (200/200)',
      include_words: '',
      exclude_words: '',
      year_strict: false,
      total_eps: 200,
      aired_eps: 200,
      have_eps: 200,
      missing_eps: 0,
      special_eps: 0,
      tmdb_status: 'Ended',
      upgrade_graduated: true,
      upgrade_graduated_reason: '全部 200 集均已达 2160P',
      next_poll_due_at: nowTs + 86400 * 7,
      skip_rounds: 2,
      miss_rounds: 3,
      season_map: [{ season_number: 1, episode_count: 200, aired_episode_count: 200 }],
      extra_list: [],
      py: 'sl',
      pyi: 'sl',
      created_at: nowTs - 86400,
      last_poll_at: nowTs - 3600,
    };
    st.subs = [mainSub];
    st.suspects = [
      {
        id: 1,
        sub_id: 41,
        title: '死链补集测试剧',
        year: '2024',
        media_type: 'tv',
        poster: '',
        kind: 'miss',
        rounds: 3,
        reason: 'old suspect',
        last_note: 'old',
        updated_at: nowTs - 1000,
      },
    ];

    const deadMagnetHash = 'abcdef0123456789abcdef0123456789abcdef01';
    const deadMagnetUrl = `magnet:?xt=urn:btih:${deadMagnetHash}`;
    st.db.upsertDeadMagnetHash({
      info_hash: deadMagnetHash,
      reason: '60s 无进度死磁力',
      sub_id: 41,
      note: '死链补集测试剧 S01E05 死磁力',
      created_at: nowTs - 600,
      expires_at: nowTs + 86400 * 14,
    });

    const libExistSkipUrl = 'https://115cdn.com/s/sw_alive_reseek01';
    const deletedEpTransferredUrl = 'https://115cdn.com/s/sw_ep05_reseek02';
    const healthyEpTransferredUrl = 'https://115cdn.com/s/sw_ep50_keep03';
    const permanentExpiredUrl = 'https://115cdn.com/s/sw_expired_stay04';

    st.found = [
      {
        id: 501,
        sub_id: 41,
        sub_title: '死链补集测试剧',
        cloud: '115',
        source: 'pansou',
        url: libExistSkipUrl,
        pw: '1111',
        note: '死链补集测试剧 S01E01-E30 2160P',
        score: 0.95,
        matched: false,
        transferred: false,
        msg: 'Emby 库已存在，跳过重复转存',
        created_at: nowTs - 5000,
        updated_at: nowTs - 5000,
      },
      {
        id: 502,
        sub_id: 41,
        sub_title: '死链补集测试剧',
        cloud: '115',
        source: 'pansou',
        url: deletedEpTransferredUrl,
        pw: '2222',
        note: '死链补集测试剧 S01E05 2160P',
        score: 0.95,
        matched: true,
        transferred: true,
        msg: '115 转存 → 规范改名 → 归档完成',
        created_at: nowTs - 4000,
        updated_at: nowTs - 4000,
      },
      {
        id: 503,
        sub_id: 41,
        sub_title: '死链补集测试剧',
        cloud: '115',
        source: 'pansou',
        url: healthyEpTransferredUrl,
        pw: '3333',
        note: '死链补集测试剧 S01E50 2160P',
        score: 0.95,
        matched: true,
        transferred: true,
        msg: '115 转存 → 规范改名 → 归档完成',
        created_at: nowTs - 3000,
        updated_at: nowTs - 3000,
      },
      {
        id: 504,
        sub_id: 41,
        sub_title: '死链补集测试剧',
        cloud: '115',
        source: 'pansou',
        url: permanentExpiredUrl,
        pw: '4444',
        note: '死链补集测试剧 S01E01-E30 过期分享',
        score: 0.92,
        matched: false,
        transferred: false,
        msg: '链接已过期 / 分享已取消',
        created_at: nowTs - 2000,
        updated_at: nowTs - 2000,
      },
      {
        id: 505,
        sub_id: 41,
        sub_title: '死链补集测试剧',
        cloud: '115',
        source: 'mikan',
        url: deadMagnetUrl,
        pw: '',
        note: '死链补集测试剧 S01E05 死磁力',
        score: 0.9,
        matched: false,
        transferred: false,
        msg: 'Emby 库已存在，跳过重复转存',
        created_at: nowTs - 1000,
        updated_at: nowTs - 1000,
      },
    ];

    const showSegs = ['动漫', '国产动画', '死链补集测试剧 (2024) {tmdb-91041}', 'Season 01'];
    const manifest: Record<string, { relPath: string; fid: string; pickCode: string; fileName: string; syncedAt: number }> = {};
    const deadPickCodes = new Set<string>();
    const deadRels: string[] = [];
    const dbFolderItems: Array<{ fid: string; cid: string; pickCode: string; name: string; size: number; sha1: string }> = [];

    for (let ep = 1; ep <= 200; ep++) {
      const epTag = String(ep).padStart(3, '0');
      const fileName = `死链补集测试剧 (2024) - S01E${epTag}.2160P.mp4`;
      const pc = ep <= 30 ? `deadpc${String(ep).padStart(4, '0')}` : `livepc${String(ep).padStart(4, '0')}`;
      const fid = `fid_fx24_${ep}`;
      const wr = writeStrmFile({
        strmRoot: strmDir,
        baseUrl: st.cfg.strm_base_url,
        secret: st.secrets.strm_secret,
        relativeSegments: showSegs,
        mediaFileName: fileName,
        pickCode: pc,
      });
      assert.equal(wr.ok, true);
      const strmAbs = wr.strmPath!;
      const relPath = path.relative(strmDir, strmAbs).split(path.sep).join('/');
      // Give dead STRMs older syncedAt so targeted probe batch of 30 hits them deterministically
      manifest[relPath] = { relPath, fid, pickCode: pc, fileName, syncedAt: ep <= 30 ? 1700000000 + ep : 1800000000 + ep };
      const stem = strmAbs.replace(/\.strm$/i, '');
      fs.writeFileSync(`${stem}.nfo`, '<episodedetails/>', 'utf8');
      fs.writeFileSync(`${stem}-thumb.jpg`, 'MOCK_THUMB', 'utf8');
      if (ep <= 30) {
        deadPickCodes.add(pc);
        deadRels.push(relPath);
      }
      dbFolderItems.push({ fid, cid: 'cid_fx24_s01', pickCode: pc, name: fileName, size: 1_000_000, sha1: `SHA${ep}` });
    }
    saveStrmManifest(strmDir, manifest);
    st.db.replaceCloud115FolderSnapshot('cid_fx24_s01', dbFolderItems, showSegs.join('/'));

    // Track probe behavior & sleep intervals
    let faultMode: 'normal' | 'auth_on_3rd' | 'rate_on_3rd' = 'auth_on_3rd';
    let proProbeCallCount = 0;
    let embyRefreshCount = 0;
    const sleepIntervals: number[] = [];
    const mockSleep = async (ms: number) => {
      sleepIntervals.push(ms);
    };

    const installProApiMock = () => {
      globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const u = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (u.includes('/emby/Library/Refresh')) {
          embyRefreshCount += 1;
          return new Response(null, { status: 204 });
        }
        if (u.includes('proapi.115.com/app/chrome/downurl')) {
          proProbeCallCount += 1;
          void init;
          if (faultMode === 'auth_on_3rd' && proProbeCallCount === 3) {
            return new Response(JSON.stringify({ state: false, errno: 990001, msg: 'cookie已失效请重新登录' }), { status: 200 });
          }
          if (faultMode === 'rate_on_3rd' && proProbeCallCount === 3) {
            return new Response(JSON.stringify({ state: false, msg: '操作过于频繁' }), { status: 429 });
          }
          // For batch of 30 oldest (ep 1..30), return state:true with url:false -> not_found
          const payload = JSON.stringify({ f: { file_name: 'x.mp4', file_size: 10, url: false } });
          return new Response(JSON.stringify({ state: true, data: Buffer.from(payload).toString('base64') }), { status: 200 });
        }
        throw new Error(`Unexpected fetch in FX-24a: ${u}`);
      }) as typeof fetch;
    };

    // 3a) auth_expired mid-batch -> global circuit break, 0 deletions, ERROR log!
    reset115RateLimitState();
    proProbeCallCount = 0;
    faultMode = 'auth_on_3rd';
    installProApiMock();
    const authRes = await st.runStrmHygieneReal({
      dry: false,
      cleanOutOfRange: false,
      checkDeadLinks: true,
      maxProbes: 30,
      sleepFn: mockSleep,
      nowSecOverride: nowTs,
    });
    assert.equal(authRes.ok, false);
    assert.equal(authRes.deadLinks?.circuitBroken, true);
    assert.equal(authRes.deadLinks?.abortedReason, 'auth_expired');
    assert.equal(authRes.deadLinks?.deletedStrmCount, 0, 'auth_expired MUST delete 0 STRMs even after earlier not_found hits');
    assert.equal(proProbeCallCount, 3, 'Must stop probing immediately upon auth_expired');
    assert.ok(st.logs.some((l) => l.level === 'ERROR' && l.stage === '死链STRM检测'), 'auth_expired MUST log ERROR');
    for (const rel of deadRels) {
      assert.equal(fs.existsSync(path.join(strmDir, rel)), true, 'All STRMs must remain untouched on auth_expired');
    }

    // 3b) rate_limited mid-batch -> abort batch + backoff, 0 deletions!
    reset115RateLimitState();
    proProbeCallCount = 0;
    faultMode = 'rate_on_3rd';
    installProApiMock();
    const rateRes = await st.runStrmHygieneReal({
      dry: false,
      cleanOutOfRange: false,
      checkDeadLinks: true,
      maxProbes: 30,
      sleepFn: mockSleep,
      nowSecOverride: nowTs,
    });
    assert.equal(rateRes.ok, false);
    assert.equal(rateRes.deadLinks?.circuitBroken, true);
    assert.equal(rateRes.deadLinks?.abortedReason, 'rate_limited');
    assert.equal(rateRes.deadLinks?.deletedStrmCount, 0, 'rate_limited MUST delete 0 STRMs');
    assert.equal(proProbeCallCount, 3, 'Must abort batch immediately upon rate_limited');

    // 3c) Batch circuit breaker (> max(20, total * 15%) when non-cloud_full) -> 0 deletions!
    reset115RateLimitState();
    const smallStrmDir = path.join(tmpDir, 'strm-small');
    const smallSegs = ['动漫', '国产动画', '小库熔断剧 (2024) {tmdb-91042}', 'Season 01'];
    for (let ep = 1; ep <= 25; ep++) {
      writeStrmFile({
        strmRoot: smallStrmDir,
        baseUrl: st.cfg.strm_base_url,
        secret: st.secrets.strm_secret,
        relativeSegments: smallSegs,
        mediaFileName: `小库熔断剧 (2024) - S01E${String(ep).padStart(2, '0')}.mp4`,
        pickCode: `smpc${String(ep).padStart(6, '0')}`,
      });
    }
    faultMode = 'normal';
    proProbeCallCount = 0;
    const smallFuseRes = await verifyAndPruneDeadStrmsReal({
      cookie: st.secrets.cookie115,
      strmRoot: smallStrmDir,
      dry: false,
      cloudFullConfirmed: false,
      maxProbes: 25,
      sleepFn: mockSleep,
    });
    assert.equal(smallFuseRes.circuitBroken, true, '25/25 > max(20, 25*0.15) must trip batch circuit breaker');
    assert.equal(smallFuseRes.abortedReason, 'batch_circuit_breaker');
    assert.equal(smallFuseRes.deletedStrmCount, 0, 'Batch circuit breaker MUST delete 0 files');

    // 3d) Dry-run via POST /api/strm/hygiene { dry: true, checkDeadLinks: true } -> 0 deletions
    reset115RateLimitState();
    faultMode = 'normal';
    proProbeCallCount = 0;
    sleepIntervals.length = 0;
    const dryHygieneRes = await st.runStrmHygieneReal({
      dry: true,
      cleanOutOfRange: false,
      checkDeadLinks: true,
      maxProbes: 30,
      sleepFn: mockSleep,
      nowSecOverride: nowTs,
    });
    assert.equal(dryHygieneRes.ok, true);
    assert.equal(dryHygieneRes.dry, true);
    assert.equal(dryHygieneRes.deadLinks?.probedCount, 30);
    assert.equal(dryHygieneRes.deadLinks?.confirmedDeadCount, 30);
    assert.equal(dryHygieneRes.deadLinks?.deletedStrmCount, 0, 'dry: true must delete 0 files');
    assert.equal(sleepIntervals.length, 29, '30 probes must sleep 29 times between requests');
    assert.ok(sleepIntervals.every((ms) => ms >= 800), 'Every probe interval MUST be >= 800ms');

    // 3e) Apply cleanup of 30 confirmed not_found dead STRMs (30 <= max(20, 200*0.15=30) -> allowed!)
    proProbeCallCount = 0;
    sleepIntervals.length = 0;
    const applyRes = await st.runStrmHygieneReal({
      dry: false,
      cleanOutOfRange: false,
      checkDeadLinks: true,
      maxProbes: 30,
      sleepFn: mockSleep,
      nowSecOverride: nowTs,
    });
    assert.equal(applyRes.ok, true);
    assert.equal(applyRes.deadLinks?.circuitBroken, false);
    assert.equal(applyRes.deadLinks?.deletedStrmCount, 30, 'Must delete all 30 dead STRMs');
    assert.equal(applyRes.deadLinks?.deletedSidecarCount, 60, 'Must delete 30 .nfo + 30 -thumb.jpg = 60 sidecars');
    assert.equal(applyRes.deadLinks?.removedManifestCount, 30, 'Must remove 30 manifest entries');
    assert.equal(applyRes.deadLinks?.deletedCloudIndexCount, 30, 'Must delete 30 cloud115_files dirty rows');
    assert.equal(embyRefreshCount, 1, 'Must trigger debounced Emby refresh');

    const manifestAfter = loadStrmManifest(strmDir);
    for (const rel of deadRels) {
      const abs = path.join(strmDir, rel);
      const stem = abs.replace(/\.strm$/i, '');
      assert.equal(fs.existsSync(abs), false, `Dead STRM removed: ${rel}`);
      assert.equal(fs.existsSync(`${stem}.nfo`), false, `Dead .nfo removed: ${rel}`);
      assert.equal(fs.existsSync(`${stem}-thumb.jpg`), false, `Dead -thumb.jpg removed: ${rel}`);
      assert.equal(manifestAfter[rel], undefined, `Manifest entry removed: ${rel}`);
    }
    const remainingDbRows = st.db.listCloud115FilesWithRelPath().filter((r) => r.cid === 'cid_fx24_s01');
    assert.equal(remainingDbRows.length, 170, '170 live cloud115_files rows must remain');
    assert.ok(remainingDbRows.every((r) => !deadPickCodes.has(r.pickCode)));

    // Verify done sub reopened + counts updated + upgrade_graduated cleared + next_poll_due_at due + suspects cleared
    assert.equal(mainSub.status, 'active', 'done subscription MUST reopen to active');
    assert.equal(mainSub.have_eps, 170, 'have_eps must drop 200 -> 170');
    assert.equal(mainSub.missing_eps, 30, 'missing_eps must increase 0 -> 30');
    assert.equal(mainSub.upgrade_graduated, false, 'upgrade_graduated MUST be cleared');
    assert.equal(mainSub.next_poll_due_at, nowTs, 'next_poll_due_at MUST be set to now');
    assert.equal(mainSub.skip_rounds, 0, 'skip_rounds MUST be zeroed');
    assert.equal(mainSub.miss_rounds, 0, 'miss_rounds MUST be zeroed');
    assert.equal(st.suspects.length, 0, 'suspects MUST be cleared');

    // Verify reseek unlock preserves audit history & respects permanent blocks
    assert.equal(st.found.length, 5, 'found audit history rows MUST NOT be deleted');
    assert.equal(st.found.find((f) => f.id === 501)?.reseek, true, 'Emby库已存在跳过 record MUST be unlocked (reseek=true)');
    assert.equal(st.found.find((f) => f.id === 502)?.reseek, true, 'Deleted-episode S01E05 transferred record MUST be unlocked');
    assert.equal(st.found.find((f) => f.id === 503)?.reseek, undefined, 'Healthy-episode S01E50 record MUST stay locked');
    assert.equal(st.found.find((f) => f.id === 504)?.reseek, undefined, 'Permanent expired share MUST NEVER be unlocked');
    assert.equal(st.found.find((f) => f.id === 505)?.reseek, undefined, 'dead_magnet_hashes record MUST NEVER be unlocked');

    // 3f) Idempotency: re-running with remaining 170 files alive deletes 0
    globalThis.fetch = (async (input: string | URL | Request) => {
      const u = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (u.includes('proapi.115.com/app/chrome/downurl')) {
        const okPayload = JSON.stringify({
          f: { file_name: 'ok.mp4', file_size: 100, url: { url: 'https://cdn.115cdn.net/ok.mp4?t=1999999999' } },
        });
        return new Response(JSON.stringify({ state: true, data: Buffer.from(okPayload).toString('base64') }), { status: 200 });
      }
      throw new Error(`Unexpected fetch in FX-24a idempotent rerun: ${u}`);
    }) as typeof fetch;

    const idempRes = await st.runStrmHygieneReal({
      dry: false,
      cleanOutOfRange: false,
      checkDeadLinks: true,
      maxProbes: 30,
      sleepFn: mockSleep,
      nowSecOverride: nowTs + 60,
    });
    assert.equal(idempRes.ok, true);
    assert.equal(idempRes.deadLinks?.deletedStrmCount, 0, 'Idempotent re-run must delete 0 files');
    assert.equal(idempRes.deadLinks?.aliveCount, 30);

    // 3g) Verify pollSubscriptionReal re-allows unlocked libExistSkipUrl while keeping dead_magnet_hashes & permanentExpiredUrl blocked!
    const attemptedTransferUrls: string[] = [];
    const origExecTransfer = st.executeTransferReal;
    st.executeTransferReal = async (p) => {
      attemptedTransferUrls.push(p.url);
      return { ok: true, msg: 'mock ok' };
    };
    globalThis.fetch = (async (input: string | URL | Request) => {
      const u = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (u.includes('127.0.0.1:18888/api/search')) {
        return new Response(
          JSON.stringify({
            code: 0,
            data: {
              merged_by_type: {
                '115': [
                  { url: libExistSkipUrl, password: '1111', note: '死链补集测试剧 S01E01-E30 2160P', datetime: '2026-12-17' },
                  { url: permanentExpiredUrl, password: '4444', note: '死链补集测试剧 S01E01-E30 2160P', datetime: '2026-12-17' },
                ],
                magnet: [
                  { url: deadMagnetUrl, password: '', note: '死链补集测试剧 S01E05 2160P', datetime: '2026-12-17' },
                ],
              },
            },
          }),
          { status: 200 }
        );
      }
      if (u.includes('127.0.0.1:18888/api/check/links')) {
        return new Response(JSON.stringify({ code: 0, data: {} }), { status: 200 });
      }
      if (u.includes('/emby/')) return new Response(null, { status: 204 });
      throw new Error(`Unexpected fetch in FX-24a poll: ${u}`);
    }) as typeof fetch;

    try {
      const pollRes = await st.pollSubscriptionReal(41);
      assert.equal(pollRes.ok, true);
      assert.equal(
        attemptedTransferUrls.includes(libExistSkipUrl),
        true,
        'Previously skipped-as-existing link MUST be re-allowed after reseek unlock'
      );
      assert.equal(
        attemptedTransferUrls.includes(deadMagnetUrl),
        false,
        'dead_magnet_hashes link MUST remain blocked even after reseek'
      );
      assert.equal(
        attemptedTransferUrls.includes(permanentExpiredUrl),
        false,
        'Permanent expired share MUST remain blocked even after reseek'
      );
    } finally {
      st.executeTransferReal = origExecTransfer;
    }
  } finally {
    setM115ProApiDecoderForTest(null);
    globalThis.fetch = origFetch;
    reset115RateLimitState();
    st?.db.close();
    if (origDbEnv === undefined) delete process.env.CLOUDSUB_DB;
    else process.env.CLOUDSUB_DB = origDbEnv;
    if (origCleanEnv === undefined) delete process.env.CLOUDSUB_CLEAN_START;
    else process.env.CLOUDSUB_CLEAN_START = origCleanEnv;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ===========================================================================
// FX-24b: Passive 502 handleStrmPlay enqueue -> parent-dir single-request verify,
//         orphan STRM >=60s + Cookie health probe, active 24h cloud_full upgrade
//         & max-3 subscription wake cap (Boss Decision 3 Option A)
// ===========================================================================
test('FX-24b: Passive 502 verify (parent dir & orphan >=60s + cookie probe) + active 24h cloud_full + 3-sub wake cap', async () => {
  const origFetch = globalThis.fetch;
  const origDbEnv = process.env.CLOUDSUB_DB;
  const origCleanEnv = process.env.CLOUDSUB_CLEAN_START;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cloudsub-fx24b-'));
  const strmDir = path.join(tmpDir, 'strm');
  const dbPath = path.join(tmpDir, 'cloudsub.db');
  let st: CloudSubStore | null = null;

  try {
    process.env.CLOUDSUB_DB = dbPath;
    process.env.CLOUDSUB_CLEAN_START = 'true';
    st = new CloudSubStore();
    st.secrets.cookie115 = 'UID=mock_fx24b_cookie';
    st.secrets.tmdb_api_key = '';
    st.secrets.strm_secret = 'fx24b_secret';
    st.cfg.library_root_cid = '960001';
    st.cfg.strm_enable = true;
    st.cfg.strm_dir = strmDir;
    st.cfg.strm_base_url = 'http://127.0.0.1:3000';
    st.cfg.strm_nfo_mode = 'off';
    st.cfg.strm_dead_check_enable = true;
    st.cfg.job_strm_cloud_reconcile_hours = 24;
    st.cfg.strm_auto_clean_out_of_range = false;

    const makeDoneSub = (id: number, tmdbId: number, title: string): Subscription => ({
      id,
      tmdb_id: tmdbId,
      media_type: 'tv',
      title,
      official: title,
      alias: '',
      year: '2024',
      poster: '',
      overview: '',
      genres: ['动画'],
      region: '华语',
      status: 'done',
      state: 'complete',
      state_detail: '已完结',
      include_words: '',
      exclude_words: '',
      year_strict: false,
      total_eps: 5,
      aired_eps: 5,
      have_eps: 5,
      missing_eps: 0,
      special_eps: 0,
      tmdb_status: 'Ended',
      upgrade_graduated: true,
      next_poll_due_at: 1999999999,
      skip_rounds: 1,
      miss_rounds: 1,
      season_map: [{ season_number: 1, episode_count: 5, aired_episode_count: 5 }],
      extra_list: [],
      py: 't',
      pyi: 't',
      created_at: 1700000000,
      last_poll_at: 1700000000,
    });

    const subA = makeDoneSub(61, 96061, '被动死链剧甲');
    const subB = makeDoneSub(62, 96062, '被动死链剧乙');
    const subC = makeDoneSub(63, 96063, '被动死链剧丙');
    const subD = makeDoneSub(64, 96064, '被动死链剧丁');
    st.subs = [subA, subB, subC, subD];

    // Setup 115 mock drive with 4 shows; subA S01E01 & S01E02 are dead on cloud (missing from cid_sA)
    const drive = createMock115Drive();
    const rootCid = drive.addDir('960001', '0', '媒体库');
    const cAnime = drive.addDir('960100', rootCid, '动漫');
    const cCn = drive.addDir('960101', cAnime, '国产动画');

    const manifest: Record<string, { relPath: string; fid: string; pickCode: string; fileName: string; syncedAt: number }> = {};
    const addStrmAndOptionalCloud = (
      showDirName: string,
      seasonCid: string,
      ep: number,
      pc: string,
      fid: string,
      aliveOnCloud: boolean
    ) => {
      const segs = ['动漫', '国产动画', showDirName, 'Season 01'];
      const fn = `${showDirName.replace(/\s*\{tmdb-\d+\}/, '')} - S01E${String(ep).padStart(2, '0')}.2160P.mp4`;
      const wr = writeStrmFile({
        strmRoot: strmDir,
        baseUrl: st!.cfg.strm_base_url,
        secret: st!.secrets.strm_secret,
        relativeSegments: segs,
        mediaFileName: fn,
        pickCode: pc,
      });
      const relPath = path.relative(strmDir, wr.strmPath!).split(path.sep).join('/');
      manifest[relPath] = { relPath, fid, pickCode: pc, fileName: fn, syncedAt: 1700000000 };
      if (aliveOnCloud) {
        const f = drive.addFile(fid, seasonCid, fn, 1_000_000, `SHA_${fid}`);
        drive.nodes.get(f)!.pc = pc;
      }
      return { relPath, fn, segs };
    };

    const showADir = '被动死链剧甲 (2024) {tmdb-96061}';
    const cidShowA = drive.addDir('960201', cCn, showADir);
    const cidSeasonA = drive.addDir('960202', cidShowA, 'Season 01');
    const dbRowsA: Array<{ fid: string; cid: string; pickCode: string; name: string; size: number; sha1: string }> = [];
    for (let ep = 1; ep <= 5; ep++) {
      const pc = `passa0000${ep}`;
      const fid = `fid_pa_${ep}`;
      // E01 & E02 deleted on 115, E03..E05 alive
      const { fn } = addStrmAndOptionalCloud(showADir, cidSeasonA, ep, pc, fid, ep >= 3);
      dbRowsA.push({ fid, cid: cidSeasonA, pickCode: pc, name: fn, size: 1_000_000, sha1: `SHA_${fid}` });
    }
    st.db.replaceCloud115FolderSnapshot(cidSeasonA, dbRowsA, `动漫/国产动画/${showADir}/Season 01`);

    // Add an orphan STRM (no DB row, no manifest entry -> unknown parentCid)
    const orphanSegs = ['动漫', '国产动画', showADir, 'Season 02'];
    const orphanWr = writeStrmFile({
      strmRoot: strmDir,
      baseUrl: st.cfg.strm_base_url,
      secret: st.secrets.strm_secret,
      relativeSegments: orphanSegs,
      mediaFileName: '被动死链剧甲 (2024) - S02E01.2160P.mp4',
      pickCode: 'orphanpc01',
    });
    const orphanRel = path.relative(strmDir, orphanWr.strmPath!).split(path.sep).join('/');
    saveStrmManifest(strmDir, manifest);

    // 1) Test passive handleStrmPlay 502 reporting via registerStrmRoutes
    type PlayHandler = (req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse) => Promise<void>;
    let getPlayHandler: PlayHandler | null = null;
    const mockApp = {
      get: (routePath: string, h: PlayHandler) => {
        if (routePath === '/api/strm/play') getPlayHandler = h;
      },
      head: () => {},
      post: () => {},
    } as unknown as import('express').Express;
    registerStrmRoutes(mockApp, {
      store: st,
      embyProxyManager: {
        clearMediaCache: () => {},
        reconcile: () => {},
        getStatus: () => ({ running: false, port: 8095 }),
      } as unknown as import('../src/server/routes/types.ts').BaseRouteDeps['embyProxyManager'],
      port: 3000,
    });
    assert.ok(getPlayHandler, 'GET /api/strm/play must be registered');

    setM115ProApiDecoderForTest((data) => Buffer.from(data, 'base64').toString('utf8'));
    let playFault: 'not_found' | 'auth_expired' = 'not_found';
    let folderListCalls = 0;
    let cookieHealthProbeCalls = 0;

    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const u = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (u.includes('proapi.115.com/app/chrome/downurl')) {
        if (playFault === 'auth_expired') {
          return new Response(JSON.stringify({ state: false, errno: 99, msg: '未登录' }), { status: 200 });
        }
        return new Response(JSON.stringify({ state: true, data: Buffer.from('{}').toString('base64') }), { status: 200 });
      }
      if (u.includes('webapi.115.com/files/download') || u.includes('webapi.115.com/files/video')) {
        if (playFault === 'auth_expired') {
          return new Response(JSON.stringify({ state: false, errno: 99, msg: '未登录' }), { status: 200 });
        }
        return new Response(JSON.stringify({ state: false, msg: '文件不存在' }), { status: 200 });
      }
      if (u.includes('webapi.115.com/files?')) {
        const parsed = new URL(u);
        const cid = parsed.searchParams.get('cid');
        const limit = parsed.searchParams.get('limit');
        if (cid === '0' && limit === '1') {
          cookieHealthProbeCalls += 1;
          return new Response(JSON.stringify({ state: true, cid: '0', count: 1, data: [] }), { status: 200 });
        }
        folderListCalls += 1;
        return drive.mockFetch(input, init);
      }
      throw new Error(`Unexpected fetch in FX-24b: ${u}`);
    }) as typeof fetch;

    const callPlay = async (pc: string) => {
      const sig = signPickCode(pc, st!.secrets.strm_secret);
      let statusCode = 0;
      let body = '';
      const req = {
        url: `/api/strm/play?pc=${pc}&sign=${sig}`,
        method: 'GET',
        headers: { 'user-agent': 'MockPlayer/1.0' },
      } as unknown as import('node:http').IncomingMessage;
      const res = {
        statusCode: 200,
        setHeader: () => {},
        end: (chunk?: string) => {
          statusCode = res.statusCode;
          body = String(chunk || '');
        },
      } as unknown as import('node:http').ServerResponse;
      await getPlayHandler!(req, res);
      // Let queueMicrotask run
      await new Promise((r) => setImmediate(r));
      return { statusCode, body };
    };

    // 1a) auth_expired 502 MUST NOT enqueue
    playFault = 'auth_expired';
    const authPlay = await callPlay('passa00001');
    assert.equal(authPlay.statusCode, 502);
    assert.equal(st.getDeadStrmVerifyQueueSize(), 0, 'auth_expired 502 MUST NOT enqueue dead verify');

    // 1b) not_found 502 on two files in same parent folder -> both enqueued, verified with 1 single folder listing!
    playFault = 'not_found';
    const nf1 = await callPlay('passa00001');
    const nf2 = await callPlay('passa00002');
    assert.equal(nf1.statusCode, 502);
    assert.equal(nf2.statusCode, 502);
    assert.equal(st.getDeadStrmVerifyQueueSize(), 2);

    const tBaseMs = 1861000000 * 1000;
    const flushParentRes = await st.flushDeadStrmVerifyQueueReal({
      nowMsOverride: tBaseMs,
      nowSecOverride: Math.floor(tBaseMs / 1000),
      sleepFn: async () => {},
    });
    assert.equal(flushParentRes.ok, true);
    assert.equal(flushParentRes.parentDirsListed, 1, '2 pickCodes in same folder MUST use only 1 list115AllFilesReal call');
    assert.equal(folderListCalls, 1);
    assert.equal(flushParentRes.deletedStrmCount, 2, 'Both confirmed-missing files must be deleted');
    assert.equal(subA.status, 'active', 'subA must reopen from done -> active');
    assert.equal(subA.have_eps, 4, '3 remaining S01 eps + 1 orphan S02E01 = 4 local eps');
    assert.equal(subA.missing_eps, 1);

    // 2) Orphan STRM (unknown parentCid): deferred at < 60s, then confirmed at >= 60s after Cookie health probe!
    st.enqueueDeadStrmVerify('orphanpc01', '502 not_found', tBaseMs);
    const flushTooSoon = await st.flushDeadStrmVerifyQueueReal({
      nowMsOverride: tBaseMs + 10_000,
      nowSecOverride: Math.floor((tBaseMs + 10_000) / 1000),
      sleepFn: async () => {},
    });
    assert.equal(flushTooSoon.orphanDeferredCount, 1, 'Orphan STRM < 60s MUST be deferred');
    assert.equal(flushTooSoon.deletedStrmCount, 0);
    assert.equal(fs.existsSync(path.join(strmDir, orphanRel)), true);

    // Second report after >= 60s
    st.enqueueDeadStrmVerify('orphanpc01', '502 not_found', tBaseMs + 65_000);
    const flushAfter60s = await st.flushDeadStrmVerifyQueueReal({
      nowMsOverride: tBaseMs + 65_000,
      nowSecOverride: Math.floor((tBaseMs + 65_000) / 1000),
      sleepFn: async () => {},
    });
    assert.equal(cookieHealthProbeCalls, 1, 'Orphan confirmation MUST run 1 lightweight Cookie health probe first');
    assert.equal(flushAfter60s.deletedStrmCount, 1, 'Orphan STRM confirmed dead after >=60s + healthy cookie');
    assert.equal(fs.existsSync(path.join(strmDir, orphanRel)), false);
    assert.equal(subA.have_eps, 3, 'After orphan S02E01 deleted, subA have_eps drops to 3');
    assert.equal(subA.missing_eps, 2);

    // 3) Active periodic cloud_full (24h window) & max-3 subscription wake cap!
    // Populate subB, subC, subD with 1 dead STRM each (missing on 115) + 4 live STRMs each, plus 1 more dead on subA
    const extraShows = [
      { sub: subB, dir: '被动死链剧乙 (2024) {tmdb-96062}', cidBase: '9603', pcPrefix: 'passb' },
      { sub: subC, dir: '被动死链剧丙 (2024) {tmdb-96063}', cidBase: '9604', pcPrefix: 'passc' },
      { sub: subD, dir: '被动死链剧丁 (2024) {tmdb-96064}', cidBase: '9605', pcPrefix: 'passd' },
    ];
    for (const sh of extraShows) {
      const cShow = drive.addDir(`${sh.cidBase}01`, cCn, sh.dir);
      const cS01 = drive.addDir(`${sh.cidBase}02`, cShow, 'Season 01');
      const rows: Array<{ fid: string; cid: string; pickCode: string; name: string; size: number; sha1: string }> = [];
      for (let ep = 1; ep <= 5; ep++) {
        const pc = `${sh.pcPrefix}0000${ep}`;
        const fid = `fid_${sh.pcPrefix}_${ep}`;
        const { fn } = addStrmAndOptionalCloud(sh.dir, cS01, ep, pc, fid, ep >= 2); // ep 1 dead on 115
        rows.push({ fid, cid: cS01, pickCode: pc, name: fn, size: 1_000_000, sha1: `SHA_${fid}` });
      }
      st.db.replaceCloud115FolderSnapshot(cS01, rows, `动漫/国产动画/${sh.dir}/Season 01`);
    }
    // Also add 1 more dead STRM on subA so 4 distinct subscriptions have dead links at once
    const subAExtraDead = addStrmAndOptionalCloud(showADir, cidSeasonA, 1, 'passa00099', 'fid_pa_99', false);
    assert.equal(fs.existsSync(path.join(strmDir, subAExtraDead.relPath)), true);

    const t0Sec = 1862000000;
    st.db.setKv('strm_last_cloud_full_at', t0Sec);

    // 3a) At t0 + 6h (< 24h): mode: 'auto' MUST stay on db_reconcile (0 cloud directory requests!)
    const prevListCalls = folderListCalls;
    const sync6h = await st.syncStrmLibraryReal({ mode: 'auto', nowSecOverride: t0Sec + 6 * 3600 });
    assert.equal(sync6h.ok, true);
    assert.equal(sync6h.mode, 'db_reconcile', 'Before 24h window, mode: auto must stay db_reconcile');
    assert.equal(sync6h.upgradedToCloudFull, false);
    assert.equal(folderListCalls, prevListCalls, 'db_reconcile must make 0 115 API calls');

    // 3b) At t0 + 25h (>= 24h): mode: 'auto' upgrades to cloud_full with pruneOrphans: true,
    //     prunes all 4 dead STRMs across 4 subs, and caps wokenSubIds to <= 3!
    const sync25h = await st.syncStrmLibraryReal({ mode: 'auto', nowSecOverride: t0Sec + 25 * 3600 });
    assert.equal(sync25h.ok, true);
    assert.equal(sync25h.mode, 'cloud_full', 'After 24h window, mode: auto MUST upgrade to cloud_full');
    assert.equal(sync25h.upgradedToCloudFull, true);
    assert.equal(sync25h.prunedOrphans, 4, 'cloud_full must prune all 4 orphan dead STRMs');
    assert.equal(sync25h.deadRecovery?.affectedSubIds.length, 4, 'All 4 subs should be reconciled');
    assert.equal(sync25h.deadRecovery?.wokenSubIds.length, 3, 'Wake cap MUST limit woken subs to at most 3 per batch');
    assert.equal(subB.status, 'active');
    assert.equal(subC.status, 'active');
    assert.equal(subD.status, 'active');
    assert.equal(subB.missing_eps, 1);

    // 3c) At t0 + 30h (5h after that cloud_full): back to db_reconcile!
    const listCallsAfter25h = folderListCalls;
    const sync30h = await st.syncStrmLibraryReal({ mode: 'auto', nowSecOverride: t0Sec + 30 * 3600 });
    assert.equal(sync30h.ok, true);
    assert.equal(sync30h.mode, 'db_reconcile', 'After cloud_full recorded timestamp, next run within 24h returns to db_reconcile');
    assert.equal(folderListCalls, listCallsAfter25h);
  } finally {
    setM115ProApiDecoderForTest(null);
    globalThis.fetch = origFetch;
    reset115RateLimitState();
    st?.db.close();
    if (origDbEnv === undefined) delete process.env.CLOUDSUB_DB;
    else process.env.CLOUDSUB_DB = origDbEnv;
    if (origCleanEnv === undefined) delete process.env.CLOUDSUB_CLEAN_START;
    else process.env.CLOUDSUB_CLEAN_START = origCleanEnv;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// FX-27: Round 6 — 115 staging 183-video non-truncation, offline_tasks owner attribution,
// English/titleless/arc_abs/_308集/<1MB ad placeholder handling, ledger-vs-reality rollback & switches
test('FX-27: Round 6 — 183-video non-truncation, offline_tasks owner priority, 4 naming/ad fixes, ledger-vs-reality rollback & switches', async () => {
  const { isSmallAdPlaceholderVideoFile } = await import('../src/server/drivers/fsUtils.ts');

  // 1) Unit checks: English titles (even with empty alias), episode encodings ([10_99], [1_90-12_101], _308集), <1MB ad videos
  const evImmortal = evaluateMatchAndNaming({
    subTitle: '凡人修仙传',
    subYear: '2025',
    tmdbId: 240001,
    mediaType: 'tv',
    genres: ['剧情'],
    region: '华语',
    totalEps: 30,
    airedEps: 30,
    minScore: 0.72,
    note: 'The.Immortal.Ascension.S01.1080p.NF.WEB-DL.DDP5.1.H.264 The.Immortal.Ascension.S01E01.1080p.NF.WEB-DL.mkv',
    fileNameOnly: 'The.Immortal.Ascension.S01E01.1080p.NF.WEB-DL.mkv',
    ext: 'mkv',
  });
  assert.equal(evImmortal.verdict, 'auto_transfer', `The Immortal Ascension must auto-match 凡人修仙传, got score=${evImmortal.score}`);
  assert.equal(evImmortal.season, 1);
  assert.equal(evImmortal.episode, '01');

  const evDragon = evaluateMatchAndNaming({
    subTitle: '龙族',
    subYear: '2022',
    tmdbId: 240004,
    mediaType: 'tv',
    genres: ['动画'],
    region: '华语',
    totalEps: 20,
    airedEps: 20,
    minScore: 0.72,
    note: '[Vampire] Dragon Raja (1080p HEVC) [Vampire] Dragon Raja - 05 [1080p HEVC].mkv',
    fileNameOnly: '[Vampire] Dragon Raja - 05 [1080p HEVC].mkv',
    ext: 'mkv',
  });
  assert.equal(evDragon.verdict, 'auto_transfer', `Dragon Raja must auto-match 龙族, got score=${evDragon.score}`);
  assert.equal(evDragon.episode, '05');

  // [10_99], [1_90-12_101] parent linear offset, and _308集
  assert.equal(extractBareEpisodeFromFileName('[MMWEB][狐妖小红娘][尾生篇][10_99][1080P].mp4'), '99');
  assert.equal(extractBareEpisodeFromFileName('[MMWEB][狐妖小红娘][1_90][1080P].mp4'), '90');
  assert.equal(extractBareEpisodeFromFileName('狐妖小红娘_12_101_1080p.mp4'), '101');
  const rangeCov = parseCandidateEpisodeRange('[MMWEB]狐妖小红娘 尾生篇 [1_90-12_101]', 'tv');
  assert.equal(rangeCov.kind, 'pack');
  assert.equal(rangeCov.maxEp, 101);

  const evFoxArcOffset = evaluateMatchAndNaming({
    subTitle: '狐妖小红娘',
    subYear: '2015',
    tmdbId: 240011,
    mediaType: 'tv',
    genres: ['动画'],
    region: '华语',
    totalEps: 160,
    airedEps: 160,
    minScore: 0.72,
    note: '[MMWEB]狐妖小红娘 尾生篇 [1_90-12_101] 02.mp4',
    fileNameOnly: '02.mp4',
    ext: 'mp4',
  });
  assert.equal(evFoxArcOffset.verdict, 'auto_transfer');
  assert.equal(evFoxArcOffset.episode, '91', 'Bare 02.mp4 inside [1_90-12_101] must map via +89 offset to ep 91');

  const evWushen = evaluateMatchAndNaming({
    subTitle: '武神主宰',
    subYear: '2020',
    tmdbId: 240007,
    mediaType: 'tv',
    genres: ['动画'],
    region: '华语',
    totalEps: 500,
    airedEps: 500,
    minScore: 0.72,
    note: '[嘀哩嘀哩]武神主宰_308集无水印高清下载.mp4',
    fileNameOnly: '[嘀哩嘀哩]武神主宰_308集无水印高清下载.mp4',
    ext: 'mp4',
  });
  assert.equal(evWushen.verdict, 'auto_transfer');
  assert.equal(evWushen.episode, '308', '_308集 must parse episode 308');
  assert.equal(
    checkPerFileIngestSafety({
      fileName: '[嘀哩嘀哩]武神主宰_308集无水印高清下载.mp4',
      mediaType: 'tv',
      season: evWushen.season,
      episode: evWushen.episode,
      isSpecial: evWushen.is_special,
      totalEps: 500,
      airedEps: 500,
    }).ok,
    true
  );

  // Pack phrases must NOT be misparsed as single episode numbers
  const evPackGuard = evaluateMatchAndNaming({
    subTitle: '庆余年',
    subYear: '2019',
    tmdbId: 240023,
    mediaType: 'tv',
    genres: ['剧情'],
    region: '华语',
    totalEps: 82,
    airedEps: 82,
    minScore: 0.72,
    note: '庆余年 全36集 1080p.mp4',
    fileNameOnly: '庆余年 全36集 1080p.mp4',
    ext: 'mp4',
  });
  assert.equal(evPackGuard.episode, null, '全36集 must NOT parse as single episode 36');

  // <1MB ad placeholder video detection + strict compilation/real-video protection
  assert.equal(isSmallAdPlaceholderVideoFile('【更多…】.mkv', 636 * 1024), true);
  assert.equal(isAdJunkVideoFile('【更多高清剧集请访问】.mkv', 636 * 1024), true);
  assert.equal(isAdJunkVideoFile('如果历史是一群喵 合集篇 1080P.mp4', 950_000_000), false);
  assert.equal(isAdJunkVideoFile('如果历史是一群喵 合集篇 1080P.mp4', 500_000), false);
  assert.equal(isAdJunkVideoFile('凡人修仙传.S01E01.mp4', 0), false);
  assert.equal(isAdJunkVideoFile('凡人修仙传.S01E01.mp4', 250_000_000), false);

  // 2) Full 183-video online-mirror E2E via CloudSubStore.archiveStaging115
  const origFetch = globalThis.fetch;
  const origDbEnv = process.env.CLOUDSUB_DB;
  const origCleanEnv = process.env.CLOUDSUB_CLEAN_START;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cloudsub-fx27-'));
  let st: CloudSubStore | null = null;
  try {
    process.env.CLOUDSUB_DB = path.join(tmpDir, 'fx27.db');
    process.env.CLOUDSUB_CLEAN_START = '1';
    st = new CloudSubStore();
    const drive = createMock115Drive();
    const stagingCid = drive.addDir('3573193495348774620', '0', '中转暂存');
    const libraryCid = drive.addDir('3573193495348779999', '0', '媒体库');

    st.secrets.cookie115 = 'UID=mock_fx27';
    st.cfg.cdir_cid = stagingCid;
    st.cfg.library_root_cid = libraryCid;
    st.cfg.strm_enable = false;
    st.cfg.special_merge_to_tv_s00 = false;
    st.cfg.min_score = 0.72;

    const mkSub = (partial: Partial<Subscription> & { id: number; title: string; tmdb_id: number; year: string }): Subscription =>
      ({
        official: partial.title,
        alias: '',
        media_type: 'tv',
        genres: ['动画'],
        region: '华语',
        status: 'active',
        state: '追更中',
        state_detail: '',
        include_words: '',
        exclude_words: '',
        year_strict: false,
        total_eps: 30,
        aired_eps: 30,
        have_eps: 0,
        missing_eps: 30,
        special_eps: 0,
        extra_list: [],
        py: '',
        pyi: '',
        poster: '',
        overview: '',
        created_at: 1700000000,
        last_poll_at: 0,
        ...partial,
      }) as Subscription;

    st.subs = [
      mkSub({ id: 1, title: '凡人修仙传', tmdb_id: 240001, year: '2025', genres: ['剧情'], total_eps: 30, aired_eps: 30 }),
      mkSub({ id: 4, title: '龙族', tmdb_id: 240004, year: '2022', genres: ['动画'], total_eps: 20, aired_eps: 20 }),
      mkSub({ id: 7, title: '武神主宰', tmdb_id: 240007, year: '2020', genres: ['动画'], total_eps: 500, aired_eps: 500 }),
      mkSub({ id: 11, title: '狐妖小红娘', tmdb_id: 240011, year: '2015', genres: ['动画'], total_eps: 160, aired_eps: 160 }),
      mkSub({
        id: 23,
        title: '庆余年',
        tmdb_id: 240023,
        year: '2019',
        genres: ['剧情'],
        total_eps: 82,
        aired_eps: 82,
        season_map: [
          { season_number: 1, episode_count: 46, aired_episode_count: 46 },
          { season_number: 2, episode_count: 36, aired_episode_count: 36 },
        ],
      }),
      mkSub({ id: 40, title: '鲲吞天下', tmdb_id: 240040, year: '2025', genres: ['动画'], total_eps: 24, aired_eps: 24 }),
      mkSub({
        id: 44,
        title: '如果历史是一群喵',
        tmdb_id: 116042,
        year: '2018',
        genres: ['动画'],
        total_eps: 156,
        aired_eps: 156,
      }),
    ];

    let nextFid = 8800000;
    const allocFid = () => String(++nextFid);
    const now = Math.floor(Date.now() / 1000);
    const mkTask = (
      id: number,
      subId: number,
      subTitle: string,
      p115FileId: string,
      status: 'completed' | 'archived',
      note: string
    ) => ({
      id,
      sub_id: subId,
      sub_title: subTitle,
      source: 'mikan' as const,
      magnet: `magnet:?xt=urn:btih:${String(id).padStart(40, 'a')}`,
      info_hash: String(id).padStart(40, 'a'),
      note,
      target_cid: stagingCid,
      status,
      percent: 100,
      p115_file_id: p115FileId,
      msg: status === 'archived' ? '旧版误标 archived' : '云下载完成',
      created_at: now - 3600,
      updated_at: now - 1800,
      last_checked_at: now - 60,
      completed_at: now - 1800,
      archived_at: status === 'archived' ? now - 1200 : undefined,
    });

    // (1) The.Immortal.Ascension: 30 videos (#208 completed -> #1 凡人修仙传)
    const dirImmortal = drive.addDir(allocFid(), stagingCid, 'The.Immortal.Ascension.S01.1080p.NF.WEB-DL.DDP5.1.H.264');
    for (let ep = 1; ep <= 30; ep++) {
      const e = String(ep).padStart(2, '0');
      drive.addFile(allocFid(), dirImmortal, `The.Immortal.Ascension.S01E${e}.1080p.NF.WEB-DL.mkv`, 900_000_000, `SHA_IMM_${e}`);
    }

    // (2) Dragon Raja: 17 + 3 = 20 videos (#203-206 phantom-archived -> #4 龙族)
    const dirDragonPack = drive.addDir(allocFid(), stagingCid, '[Vampire] Dragon Raja (1080p HEVC)');
    for (let ep = 1; ep <= 17; ep++) {
      const e = String(ep).padStart(2, '0');
      drive.addFile(allocFid(), dirDragonPack, `[Vampire] Dragon Raja - ${e} [1080p HEVC].mkv`, 450_000_000, `SHA_DR_${e}`);
    }
    const dirDragonSingles: string[] = [];
    for (let ep = 18; ep <= 20; ep++) {
      const e = String(ep).padStart(2, '0');
      const d = drive.addDir(allocFid(), stagingCid, `[Vampire] Dragon Raja - ${e}`);
      drive.addFile(allocFid(), d, `[Vampire] Dragon Raja - ${e} [1080p HEVC].mkv`, 450_000_000, `SHA_DR_${e}`);
      dirDragonSingles.push(d);
    }

    // (3) 庆余年 3 titleless parent dirs: 36 * 3 = 108 videos (#148-150 phantom-archived -> #23 庆余年)
    const dirQy2160 = drive.addDir(allocFid(), stagingCid, '第二季全.2160p');
    const dirQyPure1080 = drive.addDir(allocFid(), stagingCid, '第二季.纯净版.1080p');
    const dirQy1080 = drive.addDir(allocFid(), stagingCid, '第二季全.1080p');
    for (let ep = 1; ep <= 36; ep++) {
      const e = String(ep).padStart(2, '0');
      drive.addFile(allocFid(), dirQy2160, `${e}.2160p.mp4`, 2_200_000_000, `SHA_QY_4K_${e}`);
      drive.addFile(allocFid(), dirQyPure1080, `${e}.1080p.mp4`, 800_000_000, `SHA_QY_P1080_${e}`);
      drive.addFile(allocFid(), dirQy1080, `${e}.1080p.mp4`, 750_000_000, `SHA_QY_1080_${e}`);
    }

    // (4) 狐妖小红娘 5 dirs = 15 videos (#166-169 completed -> #11 狐妖小红娘)
    const dirFoxSingle = drive.addDir(allocFid(), stagingCid, '[MMWEB][狐妖小红娘][尾生篇][10_99]');
    drive.addFile(allocFid(), dirFoxSingle, '[MMWEB][狐妖小红娘][尾生篇][10_99][1080P].mp4', 320_000_000, 'SHA_FOX_99');

    const dirFoxPack = drive.addDir(allocFid(), stagingCid, '[MMWEB][狐妖小红娘][尾生篇][1_90-12_101]');
    // 11 files with [i_abs] + 1 bare arc file ("02.mp4" -> 91); skip 10_99 to avoid dup with dirFoxSingle, add 13_102
    const foxPackEps = [
      { name: '[MMWEB][狐妖小红娘][1_90][1080P].mp4', sha: 'SHA_FOX_90' },
      { name: '02.mp4', sha: 'SHA_FOX_91' }, // mapped via linear [1_90-12_101] offset +89 -> E91
      { name: '[MMWEB][狐妖小红娘][3_92][1080P].mp4', sha: 'SHA_FOX_92' },
      { name: '[MMWEB][狐妖小红娘][4_93][1080P].mp4', sha: 'SHA_FOX_93' },
      { name: '[MMWEB][狐妖小红娘][5_94][1080P].mp4', sha: 'SHA_FOX_94' },
      { name: '[MMWEB][狐妖小红娘][6_95][1080P].mp4', sha: 'SHA_FOX_95' },
      { name: '[MMWEB][狐妖小红娘][7_96][1080P].mp4', sha: 'SHA_FOX_96' },
      { name: '[MMWEB][狐妖小红娘][8_97][1080P].mp4', sha: 'SHA_FOX_97' },
      { name: '[MMWEB][狐妖小红娘][9_98][1080P].mp4', sha: 'SHA_FOX_98' },
      { name: '[MMWEB][狐妖小红娘][11_100][1080P].mp4', sha: 'SHA_FOX_100' },
      { name: '[MMWEB][狐妖小红娘][12_101][1080P].mp4', sha: 'SHA_FOX_101' },
    ];
    for (const fe of foxPackEps) {
      drive.addFile(allocFid(), dirFoxPack, fe.name, 310_000_000, fe.sha);
    }
    const dirFoxExtra1 = drive.addDir(allocFid(), stagingCid, '[MMWEB][狐妖小红娘][13_102]');
    drive.addFile(allocFid(), dirFoxExtra1, '[MMWEB][狐妖小红娘][13_102][1080P].mp4', 310_000_000, 'SHA_FOX_102');
    const dirFoxExtra2 = drive.addDir(allocFid(), stagingCid, '[MMWEB][狐妖小红娘][14_103]');
    drive.addFile(allocFid(), dirFoxExtra2, '[MMWEB][狐妖小红娘][14_103][1080P].mp4', 310_000_000, 'SHA_FOX_103');
    const dirFoxExtra3 = drive.addDir(allocFid(), stagingCid, '[MMWEB][狐妖小红娘][15_104]');
    drive.addFile(allocFid(), dirFoxExtra3, '[MMWEB][狐妖小红娘][15_104][1080P].mp4', 310_000_000, 'SHA_FOX_104');

    // (5) 武神主宰 _308集: 1 video (#194 completed -> #7 武神主宰)
    const dirWushen = drive.addDir(allocFid(), stagingCid, '[嘀哩嘀哩]武神主宰_308集无水印高清下载');
    drive.addFile(allocFid(), dirWushen, '[嘀哩嘀哩]武神主宰_308集无水印高清下载.mp4', 180_000_000, 'SHA_WS_308');

    // (6) 庆余年 3 【高清剧集网…】 dirs with 6 * 636KB ad placeholder videos (#152-154)
    const dirQyAd1 = drive.addDir(allocFid(), stagingCid, '【高清剧集网www.example.com】庆余年1');
    const dirQyAd2 = drive.addDir(allocFid(), stagingCid, '【高清剧集网www.example.com】庆余年2');
    const dirQyAd3 = drive.addDir(allocFid(), stagingCid, '【高清剧集网www.example.com】庆余年3');
    for (const [idx, d] of [dirQyAd1, dirQyAd2, dirQyAd3].entries()) {
      drive.addFile(allocFid(), d, `【更多高清剧集请访问】_${idx}a.mkv`, 636 * 1024, `SHA_QY_AD_${idx}A`);
      drive.addFile(allocFid(), d, `【更多…】_${idx}b.mkv`, 636 * 1024, `SHA_QY_AD_${idx}B`);
    }

    // (7) 鲲吞天下 2 【高清剧集网…第07/08集…】 dirs with 2 * 636KB ad placeholder videos (#143/#145)
    const dirKunAd1 = drive.addDir(allocFid(), stagingCid, '【高清剧集网】鲲吞天下第07集');
    drive.addFile(allocFid(), dirKunAd1, '【更多…】.mkv', 636 * 1024, 'SHA_KUN_AD_7');
    const dirKunAd2 = drive.addDir(allocFid(), stagingCid, '【高清剧集网】鲲吞天下第08集');
    drive.addFile(allocFid(), dirKunAd2, '【更多…】.mkv', 636 * 1024, 'SHA_KUN_AD_8');

    // (8) 如果历史是一群喵 合集篇 1080P.mp4: 1 * 950MB video (#70 completed -> #44, MUST stay blocked!)
    const fidCatComp = drive.addFile(allocFid(), stagingCid, '如果历史是一群喵 合集篇 1080P.mp4', 950_000_000, 'SHA_CAT_COMP_FX27');

    // Wire offlineTasks matching the online audit (30 + 20 + 108 + 15 + 1 + 6 + 2 + 1 = 183 videos!)
    st.offlineTasks = [
      mkTask(208, 1, '凡人修仙传', dirImmortal, 'completed', '凡人修仙传 2025 S01 1080p'),
      mkTask(203, 4, '龙族', dirDragonPack, 'archived', '龙族 1080p HEVC'),
      mkTask(204, 4, '龙族', dirDragonSingles[0], 'archived', '龙族 E18'),
      mkTask(205, 4, '龙族', dirDragonSingles[1], 'archived', '龙族 E19'),
      mkTask(206, 4, '龙族', dirDragonSingles[2], 'archived', '龙族 E20'),
      mkTask(148, 23, '庆余年', dirQy2160, 'archived', '庆余年 第二季 全36集 2160p'),
      mkTask(149, 23, '庆余年', dirQyPure1080, 'archived', '庆余年 第二季 纯净版 1080p'),
      mkTask(150, 23, '庆余年', dirQy1080, 'archived', '庆余年 第二季 全36集 1080p'),
      mkTask(152, 23, '庆余年', dirQyAd1, 'archived', '庆余年 高清剧集网 1'),
      mkTask(153, 23, '庆余年', dirQyAd2, 'archived', '庆余年 高清剧集网 2'),
      mkTask(154, 23, '庆余年', dirQyAd3, 'archived', '庆余年 高清剧集网 3'),
      mkTask(166, 11, '狐妖小红娘', dirFoxSingle, 'completed', '狐妖小红娘 尾生篇 10_99'),
      mkTask(167, 11, '狐妖小红娘', dirFoxPack, 'completed', '狐妖小红娘 尾生篇 1_90-12_101'),
      mkTask(168, 11, '狐妖小红娘', dirFoxExtra1, 'completed', '狐妖小红娘 13_102'),
      mkTask(169, 11, '狐妖小红娘', dirFoxExtra2, 'completed', '狐妖小红娘 14_103'),
      mkTask(170, 11, '狐妖小红娘', dirFoxExtra3, 'completed', '狐妖小红娘 15_104'),
      mkTask(194, 7, '武神主宰', dirWushen, 'completed', '武神主宰 308集'),
      mkTask(143, 40, '鲲吞天下', dirKunAd1, 'completed', '鲲吞天下 第07集'),
      mkTask(145, 40, '鲲吞天下', dirKunAd2, 'completed', '鲲吞天下 第08集'),
      mkTask(70, 44, '如果历史是一群喵', fidCatComp, 'completed', '如果历史是一群喵 合集篇 1080P'),
    ];

    registerCloud115IndexBackend(null);
    clear115DirCache();
    reset115RateLimitState();
    globalThis.fetch = drive.mockFetch;

    const res = await runWith115Priority('high', () => st!.archiveStaging115(false, { auto: true }));
    assert.equal(res.ok, true, res.msg);
    assert.equal(res.scanTruncated, undefined, '183 videos must NOT truncate under default staging_scan_max_videos=800');
    assert.equal(res.scannedVideos, 175, '183 total - 8 ad placeholder videos = 175 real videos scanned (no 160 cap!)');
    assert.equal(res.matchedCount, 174, 'All 174 valid videos must match (only 合集篇 blocked)');
    assert.equal(res.unmatchedCount, 1, 'Only 合集篇 remains unmatched/blocked');
    assert.equal(res.archivedCount, 102, '30 凡人 + 20 龙族 + 36 庆余年(2160p) + 15 狐妖 + 1 武神 = 102 archived');
    assert.equal(res.junkCleaned, 8, 'All 8 * 636KB ad placeholder videos must be cleaned');

    // Verify 合集篇 stayed in staging & task #70 stayed completed (NEVER archived!)
    assert.equal(drive.nodes.has(fidCatComp), true, '合集篇 video must remain untouched in staging');
    assert.equal(st.offlineTasks.find((t) => t.id === 70)?.status, 'completed', 'Task #70 must stay completed while 合集篇 remains in staging');

    // Verify all ad-only dirs & archived dirs were emptied and deleted
    for (const dirCid of [dirImmortal, dirDragonPack, ...dirDragonSingles, dirQy2160, dirQyPure1080, dirQy1080, dirFoxSingle, dirFoxPack, dirWushen, dirQyAd1, dirQyAd2, dirQyAd3, dirKunAd1, dirKunAd2]) {
      assert.equal(drive.nodes.has(dirCid), false, `Emptied staging dir ${dirCid} must be deleted`);
    }
    // Verify all completed tasks whose dirs were emptied became archived
    for (const id of [208, 203, 204, 205, 206, 148, 149, 150, 152, 153, 154, 166, 167, 168, 169, 170, 194, 143, 145]) {
      assert.equal(
        st.offlineTasks.find((t) => t.id === id)?.status,
        'archived',
        `Task #${id} must be archived after its staging folder was emptied`
      );
    }

    // 3) Ledger-vs-reality rollback: phantom-archived task still in staging MUST revert to completed!
    const dirPhantom = drive.addDir(allocFid(), stagingCid, '假归档残留目录');
    const fidPhantomVid = drive.addFile(allocFid(), dirPhantom, '如果历史是一群喵 合集篇 1080P.mp4', 900_000_000, 'SHA_PHANTOM');
    const dirStillCompleted = drive.addDir(allocFid(), stagingCid, '未识别残留目录');
    drive.addFile(allocFid(), dirStillCompleted, '完全未知无匹配视频.mp4', 500_000_000, 'SHA_UNKNOWN');
    const goneFid = '999999999999';

    st.offlineTasks = [
      mkTask(301, 44, '如果历史是一群喵', dirPhantom, 'archived', '如果历史是一群喵 假归档测试'),
      mkTask(302, 44, '如果历史是一群喵', dirStillCompleted, 'completed', '未识别残留测试'),
      mkTask(303, 1, '凡人修仙传', goneFid, 'completed', '目录已不在暂存区测试'),
    ];
    const resReconcile = await runWith115Priority('high', () => st!.archiveStaging115(false, { auto: true }));
    assert.equal(resReconcile.ok, true);
    assert.equal(drive.nodes.has(fidPhantomVid), true);
    assert.equal(
      st.offlineTasks.find((t) => t.id === 301)?.status,
      'completed',
      'Phantom-archived task #301 whose folder still has video MUST revert to completed'
    );
    assert.equal(st.offlineTasks.find((t) => t.id === 301)?.archived_at, undefined);
    assert.equal(
      st.offlineTasks.find((t) => t.id === 302)?.status,
      'completed',
      'Completed task #302 still in staging must NOT be marked archived'
    );
    assert.equal(
      st.offlineTasks.find((t) => t.id === 303)?.status,
      'archived',
      'Completed task #303 whose p115_file_id is absent from staging must be marked archived'
    );

    // 4) Pagination cursor + offline-task dir priority + incomplete-dir protection + rollback switches
    const drivePage = createMock115Drive();
    const stgP = drivePage.addDir('550001', '0', '中转分页');
    const libP = drivePage.addDir('560001', '0', '媒体库分页');
    const dirNonTask = drivePage.addDir('551001', stgP, '非任务普通目录');
    drivePage.addFile('552001', dirNonTask, '未识别普通A.mp4', 300_000_000, 'SHA_PA');
    drivePage.addFile('552002', dirNonTask, '未识别普通B.mp4', 300_000_000, 'SHA_PB');
    const dirTaskPrio = drivePage.addDir('551002', stgP, '第二季全.2160p');
    drivePage.addFile('552003', dirTaskPrio, '01.2160p.mp4', 2_000_000_000, 'SHA_PC');
    drivePage.addFile('552004', dirTaskPrio, '02.2160p.mp4', 2_000_000_000, 'SHA_PD');
    const dirSmallAd = drivePage.addDir('551003', stgP, '【高清剧集网】广告测试');
    drivePage.addFile('552005', dirSmallAd, '【更多…】.mkv', 636 * 1024, 'SHA_PE');

    globalThis.fetch = drivePage.mockFetch;
    clear115DirCache();

    // 4a) With offlineOwnerFirst=true & maxVideos=2: task dir (listed AFTER non-task dir!) MUST be scanned & archived first,
    //     non-task dir must be truncated with nextScanCursor set and NOT deleted!
    const page1 = await runWith115Priority('high', () =>
      archive115StagingReal({
        cookie: 'UID=mock_fx27_p1',
        stagingCid: stgP,
        libraryRootCid: libP,
        subs: [st!.subs.find((s) => s.id === 23)!],
        categoryDirs: { movie: '电影', tv: '剧集', anime: '动漫', documentary: '纪录片' },
        maxVideos: 2,
        offlineOwnerFirst: true,
        cleanSmallAdVideos: true,
        offlineTaskHints: [
          {
            taskId: 401,
            subId: 23,
            subTitle: '庆余年',
            note: '庆余年 第二季 2160p',
            p115FileId: dirTaskPrio,
            status: 'completed',
          },
        ],
        dry: false,
      })
    );
    assert.equal(page1.ok, true);
    assert.equal(page1.archivedCount, 2, 'Offline-task dir must be prioritized and archived first within maxVideos=2');
    assert.equal(page1.scanTruncated, true, 'Remaining non-task dir must trigger scanTruncated');
    assert.equal(page1.nextScanCursor, dirNonTask, 'nextScanCursor must point to skipped non-task dir');
    assert.equal(drivePage.nodes.has(dirNonTask), true, 'Truncated non-task dir must NEVER be deleted');
    assert.equal(page1.stagingPresence?.stillPresentFids.includes(dirNonTask), true);

    // 4b) Next pass with scanCursor visits remaining dirNonTask + cleans 636KB ad video
    const page2 = await runWith115Priority('high', () =>
      archive115StagingReal({
        cookie: 'UID=mock_fx27_p2',
        stagingCid: stgP,
        libraryRootCid: libP,
        subs: [st!.subs.find((s) => s.id === 23)!],
        categoryDirs: { movie: '电影', tv: '剧集', anime: '动漫', documentary: '纪录片' },
        maxVideos: 10,
        scanCursor: page1.nextScanCursor,
        offlineOwnerFirst: true,
        cleanSmallAdVideos: false, // rollback switch: do NOT delete 636KB ad video when switch is off
        dry: true,
      })
    );
    assert.equal(page2.ok, true);
    assert.equal(page2.scanTruncated, undefined);
    assert.equal(page2.scannedVideos, 3, 'With cleanSmallAdVideos=false, 636KB ad video is scanned as normal video (2+1=3)');

    // 4c) Rollback switch offlineOwnerFirst=false on titleless dir -> 0 matches
    const driveOff = createMock115Drive();
    const stgOff = driveOff.addDir('570001', '0', '中转回滚');
    const libOff = driveOff.addDir('580001', '0', '媒体库回滚');
    const dirNoTitle = driveOff.addDir('571001', stgOff, '第二季全.2160p');
    driveOff.addFile('572001', dirNoTitle, '01.2160p.mp4', 2_000_000_000, 'SHA_OFF1');
    globalThis.fetch = driveOff.mockFetch;
    clear115DirCache();
    const offRes = await runWith115Priority('high', () =>
      archive115StagingReal({
        cookie: 'UID=mock_fx27_off',
        stagingCid: stgOff,
        libraryRootCid: libOff,
        subs: [st!.subs.find((s) => s.id === 23)!],
        categoryDirs: { movie: '电影', tv: '剧集', anime: '动漫', documentary: '纪录片' },
        offlineOwnerFirst: false,
        offlineTaskHints: [
          {
            taskId: 402,
            subId: 23,
            subTitle: '庆余年',
            note: '庆余年 第二季 2160p',
            p115FileId: dirNoTitle,
            status: 'completed',
          },
        ],
        dry: true,
      })
    );
    assert.equal(offRes.matchedCount, 0, 'With offlineOwnerFirst=false, titleless dir must fall back to legacy matching');

    // 4d) Settings route clamping & toggles for all 4 Round 6 switches (offline fakeApp, 0 sockets)
    const postHandlers = new Map<string, (req: any, res: any) => any>();
    const fakeApp: any = { get: () => {}, post: (r: string, h: any) => postHandlers.set(r, h) };
    registerSettingsRoutes(fakeApp, {
      store: st,
      authMiddleware: (_req: any, _res: any, next: () => void) => next(),
      withJobLock: async (_k: string, fn: () => any) => fn(),
      getRuntimeMeta: () => ({}),
      embyProxyManager: { getStatus: () => ({ running: false }), clearMediaCache: () => {} } as any,
      reconcileEmbyProxy: async () => {},
    } as any);
    const saveSettings = postHandlers.get('/api/settings');
    assert.ok(saveSettings);
    const invokeSave = async (body: Record<string, unknown>) => {
      let status = 200;
      let payload: any = null;
      await saveSettings(
        { body },
        {
          status(code: number) { status = code; return this; },
          json(p: any) { payload = p; return this; },
        }
      );
      return { status, payload };
    };
    const r1 = await invokeSave({
      staging_scan_max_videos: 99999,
      staging_offline_owner_first: false,
      staging_clean_small_ad_videos: false,
      staging_reconcile_verify_presence: false,
    });
    assert.equal(r1.status, 200);
    assert.equal(st.cfg.staging_scan_max_videos, 5000);
    assert.equal(st.cfg.staging_offline_owner_first, false);
    assert.equal(st.cfg.staging_clean_small_ad_videos, false);
    assert.equal(st.cfg.staging_reconcile_verify_presence, false);

    const r2 = await invokeSave({
      staging_scan_max_videos: 10,
      staging_offline_owner_first: true,
      staging_clean_small_ad_videos: true,
      staging_reconcile_verify_presence: true,
    });
    assert.equal(r2.status, 200);
    assert.equal(st.cfg.staging_scan_max_videos, 100);
    assert.equal(st.cfg.staging_offline_owner_first, true);
    assert.equal(st.cfg.staging_clean_small_ad_videos, true);
    assert.equal(st.cfg.staging_reconcile_verify_presence, true);
  } finally {
    globalThis.fetch = origFetch;
    reset115RateLimitState();
    st?.db.close();
    if (origDbEnv === undefined) delete process.env.CLOUDSUB_DB;
    else process.env.CLOUDSUB_DB = origDbEnv;
    if (origCleanEnv === undefined) delete process.env.CLOUDSUB_CLEAN_START;
    else process.env.CLOUDSUB_CLEAN_START = origCleanEnv;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// FX-28: 115 selective BT offline download (file list -> episode selection, missing/upgrade only,
// full-package fallback, and default-off switch preserving legacy add_task_url behavior)
test('FX-28: 115 selective BT offline download — file list mapping, missing/upgrade selection, fallback & switch gate', async () => {
  const bencode = (val: unknown): Buffer => {
    if (typeof val === 'number') return Buffer.from(`i${Math.trunc(val)}e`, 'ascii');
    if (typeof val === 'string') {
      const b = Buffer.from(val, 'utf8');
      return Buffer.concat([Buffer.from(`${b.length}:`, 'ascii'), b]);
    }
    if (Buffer.isBuffer(val)) {
      return Buffer.concat([Buffer.from(`${val.length}:`, 'ascii'), val]);
    }
    if (Array.isArray(val)) {
      return Buffer.concat([Buffer.from('l'), ...val.map(bencode), Buffer.from('e')]);
    }
    if (val && typeof val === 'object') {
      const obj = val as Record<string, unknown>;
      const keys = Object.keys(obj).sort();
      const parts: Buffer[] = [Buffer.from('d')];
      for (const k of keys) {
        parts.push(bencode(k), bencode(obj[k]));
      }
      parts.push(Buffer.from('e'));
      return Buffer.concat(parts);
    }
    throw new Error('unsupported bencode type');
  };

  // Build synthetic multi-file torrent containing:
  // idx 0: Ep01 (owned)
  // idx 1: Ep02 (owned, upgrade target in upgrade test)
  // idx 2: Ep03 (missing)
  // idx 3: Ep03 subtitle (auto-paired with Ep03)
  // idx 4: BitComet padding file (wanted = -1, must keep index alignment!)
  // idx 5: small ad junk video (must be excluded)
  // idx 6: Ep04 (missing)
  const infoDict = {
    name: '[SubGroup] Sword of Coming S01 (01-04)',
    'piece length': 262144,
    pieces: Buffer.alloc(20, 0xab),
    files: [
      { length: 1_200_000_000, path: ['[SubGroup] Sword of Coming - 01 [1080p].mkv'] },
      { length: 1_250_000_000, path: ['[SubGroup] Sword of Coming - 02 [1080p].mkv'] },
      { length: 1_300_000_000, path: ['[SubGroup] Sword of Coming - 03 [1080p].mkv'] },
      { length: 120_000, path: ['[SubGroup] Sword of Coming - 03 [1080p].ass'] },
      { length: 65_536, path: ['_____padding_file_0_if you see this file, please update to BitComet'], attr: 'p' },
      { length: 500_000, path: ['【更多高清影视请访问 www.example.com】宣传.mp4'] },
      { length: 1_350_000_000, path: ['[SubGroup] Sword of Coming - 04 [1080p].mkv'] },
    ],
  };
  const infoRaw = bencode(infoDict);
  const infoHash = crypto.createHash('sha1').update(infoRaw).digest('hex').toLowerCase();
  const torrentBuf = Buffer.concat([
    Buffer.from('d8:announce'),
    bencode('http://tracker.test/ann'),
    Buffer.from('4:info'),
    infoRaw,
    Buffer.from('e'),
  ]);
  const magnetUrl = `magnet:?xt=urn:btih:${infoHash}&dn=SwordOfComing`;
  const torrentUrl = `https://mikanani.me/Download/20261217/${infoHash}.torrent`;

  // 1) Pure bencode parser & Mikan RSS torrent_url extraction
  const parsedTor = parseTorrentBufferFileList(torrentBuf, infoHash);
  assert.equal(parsedTor.ok, true, parsedTor.error);
  assert.equal(parsedTor.infoHash, infoHash);
  assert.equal(parsedTor.files.length, 7);
  assert.equal(parsedTor.files[4].index, 4);
  assert.equal(parsedTor.files[4].wanted, -1, 'BitComet padding file must be marked wanted=-1 while keeping index=4');
  assert.equal(parsedTor.files[6].index, 6);
  assert.equal(parsedTor.files[6].size, 1_350_000_000);

  const mismatchTor = parseTorrentBufferFileList(torrentBuf, '0'.repeat(40));
  assert.equal(mismatchTor.ok, false, 'mismatched info_hash must be rejected');

  const rssXml = `<?xml version="1.0" encoding="utf-8"?><rss version="2.0"><channel><item>
    <title>[SubGroup] 剑来 01-04 合集 [1080p]</title>
    <link>https://mikanani.me/Home/Episode/${infoHash}</link>
    <enclosure type="application/x-bittorrent" length="5100000000" url="${torrentUrl}"/>
  </item></channel></rss>`;
  const rssItems = parseMikanRssXml(rssXml, '剑来');
  assert.equal(rssItems.length, 1);
  assert.equal(rssItems[0].torrent_url, torrentUrl, 'Mikan RSS parser must preserve enclosure .torrent URL');

  // 2) Official 115 `ac=torrent` parser
  const parsed115Tor = parse115OfflineTorrentResponse(
    {
      state: true,
      info_hash: infoHash,
      torrent_name: 'Sword of Coming',
      file_size: 2_550_000_000,
      torrent_filelist_web: [
        { path: 'Sword of Coming S01E01.mkv', size: 1_200_000_000, wanted: 1 },
        { path: '_____padding_file_0', size: 1024, wanted: -1 },
        { path: 'Sword of Coming S01E02.mkv', size: 1_350_000_000, wanted: 1 },
      ],
    },
    infoHash
  );
  assert.equal(parsed115Tor.ok, true);
  assert.equal(parsed115Tor.files.length, 3);
  assert.equal(parsed115Tor.files[1].wanted, -1);
  assert.equal(parsed115Tor.files[2].index, 2);

  // 3) Selection mapping: missing episodes only, upgrade target, all-owned skip, movie/unparseable fallback
  const planMissing = selectOfflineTorrentFilesForSubscription(parsedTor.files, {
    mediaType: 'tv',
    subTitle: 'Sword of Coming',
    totalEps: 12,
    existingEpisodeKeys: ['S01E01', 'S01E02'],
  });
  assert.equal(planMissing.mode, 'selective');
  assert.deepEqual(planMissing.selectedEpisodes, ['S01E03', 'S01E04']);
  assert.deepEqual(planMissing.wantedIndices, [2, 3, 6], 'must select Ep03 video, Ep03 subtitle, and Ep04 video (skip Ep01/Ep02/padding/ad)');
  assert.deepEqual(planMissing.skippedOwnedEpisodes, ['S01E01', 'S01E02']);

  const planUpgrade = selectOfflineTorrentFilesForSubscription(parsedTor.files, {
    mediaType: 'tv',
    subTitle: 'Sword of Coming',
    totalEps: 12,
    existingEpisodeKeys: ['S01E01', 'S01E02', 'S01E03', 'S01E04'],
    upgradeEpisodeKeys: ['S01E02'],
  });
  assert.equal(planUpgrade.mode, 'selective');
  assert.deepEqual(planUpgrade.selectedEpisodes, ['S01E02']);
  assert.deepEqual(planUpgrade.wantedIndices, [1], 'upgrade mode must select ONLY the target upgrade episode index');

  const planAllOwned = selectOfflineTorrentFilesForSubscription(parsedTor.files, {
    mediaType: 'tv',
    subTitle: 'Sword of Coming',
    totalEps: 12,
    existingEpisodeKeys: ['S01E01', 'S01E02', 'S01E03', 'S01E04'],
  });
  assert.equal(planAllOwned.mode, 'skip_all_owned');
  assert.equal(planAllOwned.wantedIndices.length, 0);

  const planMovie = selectOfflineTorrentFilesForSubscription(parsedTor.files, {
    mediaType: 'movie',
    subTitle: 'Some Movie',
  });
  assert.equal(planMovie.mode, 'fallback_full');

  const planUnparseable = selectOfflineTorrentFilesForSubscription(
    [{ index: 0, name: 'random_bonus_clip.mkv', path: 'random_bonus_clip.mkv', size: 100_000_000, wanted: 1 }],
    { mediaType: 'tv', subTitle: 'Sword of Coming' }
  );
  assert.equal(planUnparseable.mode, 'fallback_full');

  // 4) E2E with CloudSubStore + mocked fetch: switch OFF (default) vs switch ON (selective / all-owned / fallback) + official ac=torrent
  const origFetch = globalThis.fetch;
  const origDbEnv = process.env.CLOUDSUB_DB;
  const origCleanEnv = process.env.CLOUDSUB_CLEAN_START;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cloudsub-fx28-'));
  let st: CloudSubStore | null = null;

  try {
    process.env.CLOUDSUB_DB = path.join(tmpDir, 'fx28.db');
    process.env.CLOUDSUB_CLEAN_START = '1';
    reset115RateLimitState();

    st = new CloudSubStore();
    assert.equal(st.cfg.offline_selective_download, false, 'offline_selective_download must default to false');
    st.secrets.cookie115 = 'UID=100986871_A1_1; CID=abc; SEID=def';
    st.cfg.cdir_cid = '3573193495348774620';
    st.cfg.library_root_cid = '999999999';
    st.subs = [
      {
        id: 88,
        tmdb_id: 88888,
        media_type: 'tv',
        title: 'Sword of Coming',
        official: 'Sword of Coming',
        year: '2026',
        poster: '',
        overview: '',
        genres: ['动画'],
        region: '华语',
        status: 'active',
        state: '追更中',
        state_detail: '',
        alias: '',
        include_words: '',
        exclude_words: '',
        year_strict: false,
        total_eps: 12,
        aired_eps: 12,
        have_eps: 2,
        missing_eps: 10,
        special_eps: 0,
        extra_list: [],
        py: 'jl',
        pyi: 'jl',
        created_at: 1700000000,
        last_poll_at: 0,
      },
    ];

    const calls: Array<{ url: string; body?: string }> = [];
    let torrentEndpointFail = false;

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const u = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const bodyStr = init?.body ? String(init.body) : undefined;
      calls.push({ url: u, body: bodyStr });

      if (u.includes('ct=offline&ac=space')) {
        return new Response(JSON.stringify({ state: true, sign: 'sig_fx28', time: 1797494000, uid: '100986871' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (u.includes('clouddownload.115.com/web/?ac=torrent')) {
        return new Response(
          JSON.stringify({
            state: true,
            info_hash: infoHash,
            torrent_name: 'Sword of Coming',
            file_size: 2_550_000_000,
            torrent_filelist_web: [
              { path: 'Sword of Coming - 01.mkv', size: 1_200_000_000, wanted: 1 },
              { path: 'Sword of Coming - 02.mkv', size: 1_350_000_000, wanted: 1 },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (u === torrentUrl || u.includes('itorrents.org/torrent/')) {
        if (torrentEndpointFail) {
          return new Response('Not Found', { status: 404 });
        }
        return new Response(new Uint8Array(torrentBuf), {
          status: 200,
          headers: { 'content-type': 'application/x-bittorrent' },
        });
      }
      if (u.includes('clouddownload.115.com/web/?ac=add_task_bt')) {
        const sp = new URLSearchParams(bodyStr || '');
        return new Response(
          JSON.stringify({
            state: true,
            errno: 0,
            errcode: 0,
            info_hash: sp.get('info_hash') || infoHash,
            name: '',
            start_torrent: 1,
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (u.includes('115.com/web/lixian/?ct=lixian&ac=add_task_url')) {
        return new Response(
          JSON.stringify({
            state: true,
            errno: 0,
            errcode: 0,
            info_hash: infoHash,
            name: 'Full Pack Fallback',
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      throw new Error(`Unexpected fetch in FX-28: ${u}`);
    }) as typeof fetch;

    // 4a) Official `cloud115OfflineFileListReal` with `torrentSha1` calls `clouddownload.115.com/web/?ac=torrent`
    const officialList = await cloud115OfflineFileListReal(st.secrets.cookie115, infoHash, {
      torrentSha1: '1AF0CBBE44FD361BAE324A17D47B4486245142D0',
    });
    assert.equal(officialList.ok, true);
    assert.equal(officialList.source, '115_torrent');
    assert.equal(officialList.files.length, 2);

    // 4b) Switch OFF (default): MUST call legacy add_task_url and NEVER touch torrent/add_task_bt
    calls.length = 0;
    const offRes = await st.executeTransferReal({
      subId: 88,
      tmdbId: 88888,
      mediaType: 'tv',
      subTitle: 'Sword of Coming',
      cloud: '115',
      source: 'mikan',
      url: magnetUrl,
      torrentUrl,
      pw: '',
      note: '[SubGroup] Sword of Coming 01-04',
      score: 0.9,
      existingEpisodeKeys: ['S01E01', 'S01E02'],
    });
    assert.equal(offRes.ok, true, offRes.msg);
    assert.equal(offRes.offlineQueued, true);
    assert.equal(calls.some((c) => c.url.includes('ac=add_task_url')), true, 'switch OFF must call legacy add_task_url');
    assert.equal(calls.some((c) => c.url.includes('ac=add_task_bt')), false, 'switch OFF must NEVER call add_task_bt');
    assert.equal(calls.some((c) => c.url === torrentUrl), false, 'switch OFF must NEVER fetch .torrent');
    assert.equal(offRes.offlineTask?.selective_wanted, undefined);

    // 4c) Switch ON via settings route -> selective missing-episode download via `add_task_bt`
    const postHandlers = new Map<string, (req: any, res: any) => any>();
    const fakeApp: any = { get: () => {}, post: (r: string, h: any) => postHandlers.set(r, h) };
    registerSettingsRoutes(fakeApp, {
      store: st,
      authMiddleware: (_req: any, _res: any, next: () => void) => next(),
      withJobLock: async (_k: string, fn: () => any) => fn(),
      getRuntimeMeta: () => ({}),
      embyProxyManager: { getStatus: () => ({ running: false }), clearMediaCache: () => {} } as any,
      reconcileEmbyProxy: async () => {},
    } as any);
    const saveSettings = postHandlers.get('/api/settings');
    assert.ok(saveSettings);
    let saveStatus = 200;
    await saveSettings!(
      { body: { offline_selective_download: true } },
      { status(code: number) { saveStatus = code; return this; }, json: (x: unknown) => x }
    );
    assert.equal(saveStatus, 200);
    assert.equal(st.cfg.offline_selective_download, true);

    st.offlineTasks = [];
    calls.length = 0;
    const onRes = await st.executeTransferReal({
      subId: 88,
      tmdbId: 88888,
      mediaType: 'tv',
      subTitle: 'Sword of Coming',
      cloud: '115',
      source: 'mikan',
      url: magnetUrl,
      torrentUrl,
      pw: '',
      note: '[SubGroup] Sword of Coming 01-04',
      score: 0.9,
      existingEpisodeKeys: ['S01E01', 'S01E02'],
    });
    assert.equal(onRes.ok, true, onRes.msg);
    assert.equal(onRes.offlineQueued, true);
    const btCall = calls.find((c) => c.url.includes('clouddownload.115.com/web/?ac=add_task_bt'));
    assert.ok(btCall, 'switch ON must call add_task_bt');
    const btParams = new URLSearchParams(btCall!.body || '');
    assert.equal(btParams.get('info_hash'), infoHash);
    assert.equal(btParams.get('wanted'), '2,3,6', 'wanted must contain only missing Ep03 + Ep03.ass + Ep04');
    assert.equal(btParams.get('wp_path_id'), '3573193495348774620');
    assert.equal(calls.some((c) => c.url.includes('ac=add_task_url')), false, 'selective hit must NOT call add_task_url');
    assert.equal(onRes.offlineTask?.selective_wanted, '2,3,6');
    assert.deepEqual(onRes.offlineTask?.selective_episodes, ['S01E03', 'S01E04']);

    // 4d) Switch ON + all episodes already owned -> skip without consuming 115 quota
    st.offlineTasks = [];
    calls.length = 0;
    const skipRes = await st.executeTransferReal({
      subId: 88,
      tmdbId: 88888,
      mediaType: 'tv',
      subTitle: 'Sword of Coming',
      cloud: '115',
      source: 'mikan',
      url: magnetUrl,
      torrentUrl,
      pw: '',
      note: '[SubGroup] Sword of Coming 01-04',
      score: 0.9,
      existingEpisodeKeys: ['S01E01', 'S01E02', 'S01E03', 'S01E04'],
    });
    assert.equal(skipRes.ok, true);
    assert.equal(skipRes.skippedDuplicate, true);
    assert.equal(calls.some((c) => c.url.includes('add_task_bt') || c.url.includes('add_task_url')), false, 'all-owned torrent must NOT spend 115 offline quota');

    // 4e) Switch ON + torrent fetch fails (404) -> graceful fallback to legacy full-package add_task_url
    st.offlineTasks = [];
    calls.length = 0;
    torrentEndpointFail = true;
    const fbRes = await st.executeTransferReal({
      subId: 88,
      tmdbId: 88888,
      mediaType: 'tv',
      subTitle: 'Sword of Coming',
      cloud: '115',
      source: 'mikan',
      url: magnetUrl,
      torrentUrl,
      pw: '',
      note: '[SubGroup] Sword of Coming 01-04',
      score: 0.9,
      existingEpisodeKeys: ['S01E01', 'S01E02'],
    });
    assert.equal(fbRes.ok, true, fbRes.msg);
    assert.equal(fbRes.offlineQueued, true);
    assert.equal(calls.some((c) => c.url.includes('ac=add_task_url')), true, '404 torrent fetch must gracefully fall back to add_task_url');
    assert.equal(calls.some((c) => c.url.includes('ac=add_task_bt')), false);
    assert.equal(fbRes.offlineTask?.selective_wanted, undefined);

    // 4f) Direct `cloud115OfflineAddReal` with empty wantedIndices keeps legacy add_task_url
    calls.length = 0;
    const directLegacy = await cloud115OfflineAddReal(st.secrets.cookie115, magnetUrl, '3573193495348774620', {
      wantedIndices: [],
    });
    assert.equal(directLegacy.ok, true);
    assert.equal(calls.some((c) => c.url.includes('ac=add_task_url')), true);
  } finally {
    globalThis.fetch = origFetch;
    reset115RateLimitState();
    st?.db.close();
    if (origDbEnv === undefined) delete process.env.CLOUDSUB_DB;
    else process.env.CLOUDSUB_DB = origDbEnv;
    if (origCleanEnv === undefined) delete process.env.CLOUDSUB_CLEAN_START;
    else process.env.CLOUDSUB_CLEAN_START = origCleanEnv;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('FX-29a: deleteCloud115FilesByFids handles folder and file ids in the unified 115 ID space', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cloudsub-fx29a-'));
  const db = new CloudSubDatabase(path.join(tmpDir, 'fx29a.db'));
  try {
    db.replaceCloud115FolderSnapshot(
      'cid-a',
      [
        { fid: 'fid-a1', cid: 'cid-a', pickCode: 'pc-a1', name: 'a1.mkv', size: 1 },
        { fid: 'fid-a2', cid: 'cid-a', pickCode: 'pc-a2', name: 'a2.mkv', size: 2 },
      ],
      'a'
    );
    db.replaceCloud115FolderSnapshot(
      'cid-b',
      [
        { fid: 'fid-b1', cid: 'cid-b', pickCode: 'pc-b1', name: 'b1.mkv', size: 1 },
        { fid: 'fid-b2', cid: 'cid-b', pickCode: 'pc-b2', name: 'b2.mkv', size: 2 },
      ],
      'b'
    );

    db.deleteCloud115FilesByFids(['cid-a']);

    assert.equal(db.getCloud115FolderSnapshot('cid-a'), null, 'Folder A and all its child rows must be deleted');
    const folderB = db.getCloud115FolderSnapshot('cid-b');
    assert.deepEqual(folderB?.items.map((f) => f.fid), ['fid-b1', 'fid-b2'], 'Folder B must remain intact');

    db.deleteCloud115FilesByFids(['fid-b1']);

    const remainingB = db.getCloud115FolderSnapshot('cid-b');
    assert.ok(remainingB, 'Deleting a file id must retain its parent folder row');
    assert.deepEqual(remainingB.items.map((f) => f.fid), ['fid-b2'], 'Only the requested file row must be deleted');
    assert.equal(db.listCloud115FoldersForAudit().find((f) => f.cid === 'cid-b')?.itemCount, 1);
  } finally {
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('FX-29b: deleting 115 index files recalculates item_count across folders in the same transaction', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cloudsub-fx29b-'));
  const db = new CloudSubDatabase(path.join(tmpDir, 'fx29b.db'));
  try {
    db.replaceCloud115FolderSnapshot(
      'cid-a',
      [
        { fid: 'fid-a1', cid: 'cid-a', pickCode: 'pc-a1', name: 'a1.mkv', size: 1 },
        { fid: 'fid-a2', cid: 'cid-a', pickCode: 'pc-a2', name: 'a2.mkv', size: 1 },
      ],
      'a'
    );
    db.replaceCloud115FolderSnapshot(
      'cid-b',
      [
        { fid: 'fid-b1', cid: 'cid-b', pickCode: 'pc-b1', name: 'b1.mkv', size: 1 },
        { fid: 'fid-b2', cid: 'cid-b', pickCode: 'pc-b2', name: 'b2.mkv', size: 1 },
      ],
      'b'
    );

    const deleted = db.deleteCloud115FilesByPickCodesOrFids({
      pickCodes: ['pc-a1'],
      fids: ['fid-b1', 'fid-b2'],
    });
    assert.equal(deleted, 3);
    const folders = db.listCloud115FoldersForAudit();
    const counts = new Map(folders.map((f) => [f.cid, f.itemCount]));
    assert.equal(counts.get('cid-a'), 1, 'cid-a item_count must equal its one remaining row');
    assert.equal(counts.get('cid-b'), 0, 'cid-b item_count must be recalculated after its rows are deleted');
    assert.deepEqual(folders.find((f) => f.cid === 'cid-a')?.files.map((f) => f.fid), ['fid-a2']);
    assert.deepEqual(folders.find((f) => f.cid === 'cid-b')?.files, []);
  } finally {
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('FX-29c: missing 115 folder invalidates its index, but cookie expiry does not', async () => {
  const origFetch = globalThis.fetch;
  const invalidated: string[] = [];
  try {
    registerCloud115IndexBackend({
      invalidateCloud115Folder: (cid: string) => invalidated.push(cid),
    } as any);
    reset115RateLimitState();
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const raw = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const cid = new URL(raw).searchParams.get('cid');
      const payload =
        cid === 'fx29-missing'
          ? { state: true, cid: '0', count: 0, data: [] }
          : { state: false, errno: 99, error: '登录已失效' };
      return new Response(JSON.stringify(payload), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as typeof fetch;

    const missing = await list115FilesReal('UID=fx29', 'fx29-missing', 200, 0);
    assert.equal(missing.ok, false);
    assert.match(missing.error || '', /不存在或已失效/);
    assert.deepEqual(invalidated, ['fx29-missing']);

    const expired = await list115FilesReal('UID=fx29', 'fx29-cookie-expired', 200, 0);
    assert.equal(expired.ok, false);
    assert.deepEqual(invalidated, ['fx29-missing'], 'Cookie expiry must not invalidate a folder index');
  } finally {
    globalThis.fetch = origFetch;
    registerCloud115IndexBackend(null);
    reset115RateLimitState();
  }
});

test('FX-30a: restore registers its 16mb JSON parser before the global 256kb parser', () => {
  const source = fs.readFileSync(path.resolve('server.ts'), 'utf8');
  const statements =
    source.match(/^[\t ]*app\.use\((?:'\/api\/[^']+', )?express\.json\(\{ limit: '[^']+' \}\)\);$/gm) || [];
  assert.equal(statements.length, 3, 'The server JSON parser registration extraction must stay aligned with server.ts');

  const registrations: unknown[][] = [];
  const fakeApp = { use: (...args: unknown[]) => registrations.push(args) };
  const fakeExpress = { json: (opts: { limit: string }) => ({ parser: 'json', limit: opts.limit }) };
  new Function('app', 'express', statements.join('\n'))(fakeApp, fakeExpress);

  const restoreIndex = registrations.findIndex((args) => args[0] === '/api/system/backup/restore');
  const globalIndex = registrations.findIndex(
    (args) => args.length === 1 && (args[0] as { limit?: string })?.limit === '256kb'
  );
  assert.ok(restoreIndex >= 0, 'Restore path must have a dedicated JSON parser');
  assert.equal((registrations[restoreIndex][1] as { limit?: string }).limit, '16mb');
  assert.ok(globalIndex >= 0, 'Global 256kb JSON parser must remain registered');
  assert.ok(restoreIndex < globalIndex, 'Restore 16mb parser must run before the global 256kb parser');
});

test('FX-30b: restoreBackup de-duplicates subscription IDs while preserving legal first occurrences', () => {
  const origDbEnv = process.env.CLOUDSUB_DB;
  const origCleanEnv = process.env.CLOUDSUB_CLEAN_START;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cloudsub-fx30b-'));
  let st: CloudSubStore | null = null;
  try {
    process.env.CLOUDSUB_DB = path.join(tmpDir, 'fx30b.db');
    process.env.CLOUDSUB_CLEAN_START = '1';
    st = new CloudSubStore();
    const restored = st.restoreBackup({
      version: 1,
      cfg: {},
      subs: [
        { id: 11, tmdb_id: 101, title: '十一', media_type: 'tv' },
        { id: 11, tmdb_id: 102, title: '十一重复', media_type: 'tv' },
        { id: 4, tmdb_id: 103, title: '四', media_type: 'movie' },
        { id: 4, tmdb_id: 104, title: '四重复', media_type: 'movie' },
        { id: 9, tmdb_id: 105, title: '九', media_type: 'tv' },
      ],
    });
    assert.equal(restored.ok, true, restored.msg);
    assert.equal(restored.restoredSubs, 5);
    assert.deepEqual(st.subs.map((s) => s.id), [11, 12, 4, 13, 9]);
    assert.equal(new Set(st.subs.map((s) => s.id)).size, 5, 'Restored subscription IDs must be unique');
    assert.equal(st.subs.find((s) => s.tmdb_id === 101)?.id, 11);
    assert.equal(st.subs.find((s) => s.tmdb_id === 103)?.id, 4);
    assert.equal(st.subs.find((s) => s.tmdb_id === 105)?.id, 9);
  } finally {
    st?.db.close();
    if (origDbEnv === undefined) delete process.env.CLOUDSUB_DB;
    else process.env.CLOUDSUB_DB = origDbEnv;
    if (origCleanEnv === undefined) delete process.env.CLOUDSUB_CLEAN_START;
    else process.env.CLOUDSUB_CLEAN_START = origCleanEnv;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('FX-31a: manual subscription deletion marks only matching pending/offline references orphaned', async () => {
  const prevDb = process.env.CLOUDSUB_DB;
  const prevClean = process.env.CLOUDSUB_CLEAN_START;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cloudsub-fx31a-'));
  let st: CloudSubStore | null = null;
  let stReload: CloudSubStore | null = null;
  try {
    process.env.CLOUDSUB_DB = path.join(tmpDir, 'fx31a.db');
    process.env.CLOUDSUB_CLEAN_START = 'true';
    st = new CloudSubStore();
    const target = st.addSubscription({ tmdb_id: 931001, media_type: 'tv', title: '手动删除目标', year: '2026' });
    const other = st.addSubscription({ tmdb_id: 931002, media_type: 'tv', title: '手动删除保留', year: '2026' });
    st.pending = [makeBatchPending(1, target.id, 'done'), makeBatchPending(2, other.id, 'wait')];
    st.offlineTasks = [makeBatchOffline(1, target.id), makeBatchOffline(2, other.id)];

    type RouteHandler = (req: any, res: any) => any;
    const postHandlers = new Map<string, RouteHandler>();
    const fakeApp: any = {
      get: () => {},
      post: (route: string, handler: RouteHandler) => postHandlers.set(route, handler),
    };
    registerSubscriptionRoutes(fakeApp, { store: st } as any);
    const handler = postHandlers.get('/api/subscriptions/delete');
    assert.ok(handler, 'Manual subscription deletion route must be registered');
    let statusCode = 200;
    let responseBody: any = null;
    const before = Math.floor(Date.now() / 1000);
    await handler(
      { body: { id: target.id } },
      {
        status(code: number) {
          statusCode = code;
          return this;
        },
        json(payload: any) {
          responseBody = payload;
          return this;
        },
      }
    );
    const after = Math.floor(Date.now() / 1000);
    assert.equal(statusCode, 200);
    assert.equal(responseBody?.ok, true);
    assert.equal(st.subs.some((s) => s.id === target.id), false);
    const targetPending = st.pending.find((p) => p.sub_id === target.id);
    const otherPending = st.pending.find((p) => p.sub_id === other.id);
    const targetOffline = st.offlineTasks.find((t) => t.sub_id === target.id);
    const otherOffline = st.offlineTasks.find((t) => t.sub_id === other.id);
    assert.equal(targetPending?.orphaned, true);
    assert.ok((targetPending?.orphaned_at || 0) >= before && (targetPending?.orphaned_at || 0) <= after);
    assert.equal(targetOffline?.orphaned, true);
    assert.equal(targetOffline?.orphaned_at, targetPending?.orphaned_at);
    assert.equal(otherPending?.orphaned, undefined);
    assert.equal(otherPending?.orphaned_at, undefined);
    assert.equal(otherOffline?.orphaned, undefined);
    assert.equal(otherOffline?.orphaned_at, undefined);

    st.persist({ immediate: true });
    st.db.close();
    st = null;
    stReload = new CloudSubStore();
    assert.equal(stReload.pending.find((p) => p.sub_id === target.id)?.orphaned, true);
    assert.equal(stReload.offlineTasks.find((t) => t.sub_id === target.id)?.orphaned, true);
    assert.equal(stReload.pending.find((p) => p.sub_id === other.id)?.orphaned, undefined);
    assert.equal(stReload.offlineTasks.find((t) => t.sub_id === other.id)?.orphaned, undefined);
  } finally {
    if (st) st.db.close();
    if (stReload) stReload.db.close();
    if (prevDb === undefined) delete process.env.CLOUDSUB_DB;
    else process.env.CLOUDSUB_DB = prevDb;
    if (prevClean === undefined) delete process.env.CLOUDSUB_CLEAN_START;
    else process.env.CLOUDSUB_CLEAN_START = prevClean;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("FX-31b: done_action='remove' marks only matching pending/offline references orphaned", () => {
  const prevDb = process.env.CLOUDSUB_DB;
  const prevClean = process.env.CLOUDSUB_CLEAN_START;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cloudsub-fx31b-'));
  let st: CloudSubStore | null = null;
  let stReload: CloudSubStore | null = null;
  try {
    process.env.CLOUDSUB_DB = path.join(tmpDir, 'fx31b.db');
    process.env.CLOUDSUB_CLEAN_START = 'true';
    st = new CloudSubStore();
    st.cfg.done_action = 'remove';
    const target = st.addSubscription({ tmdb_id: 931101, media_type: 'movie', title: '完结移除目标', year: '2026' });
    target.have_eps = 1;
    target.total_eps = 1;
    target.missing_eps = 0;
    target.status = 'active';
    target.tmdb_status = 'Ended';
    const other = st.addSubscription({ tmdb_id: 931102, media_type: 'tv', title: '完结移除保留', year: '2026' });
    st.pending = [makeBatchPending(11, target.id, 'wait'), makeBatchPending(12, other.id, 'ignored')];
    st.offlineTasks = [makeBatchOffline(11, target.id), makeBatchOffline(12, other.id)];

    const result = st.applyCompletionPolicy(target);
    assert.equal(result.removed, true);
    assert.equal(st.subs.some((s) => s.id === target.id), false);
    assert.equal(st.subs.some((s) => s.id === other.id), true);
    assert.equal(st.pending.find((p) => p.sub_id === target.id)?.orphaned, true);
    assert.ok((st.pending.find((p) => p.sub_id === target.id)?.orphaned_at || 0) > 0);
    assert.equal(st.offlineTasks.find((t) => t.sub_id === target.id)?.orphaned, true);
    assert.ok((st.offlineTasks.find((t) => t.sub_id === target.id)?.orphaned_at || 0) > 0);
    assert.equal(st.pending.find((p) => p.sub_id === other.id)?.orphaned, undefined);
    assert.equal(st.offlineTasks.find((t) => t.sub_id === other.id)?.orphaned, undefined);

    st.persist({ immediate: true });
    st.db.close();
    st = null;
    stReload = new CloudSubStore();
    assert.equal(stReload.pending.find((p) => p.sub_id === target.id)?.orphaned, true);
    assert.equal(stReload.offlineTasks.find((t) => t.sub_id === target.id)?.orphaned, true);
    assert.equal(stReload.pending.find((p) => p.sub_id === other.id)?.orphaned, undefined);
    assert.equal(stReload.offlineTasks.find((t) => t.sub_id === other.id)?.orphaned, undefined);
  } finally {
    if (st) st.db.close();
    if (stReload) stReload.db.close();
    if (prevDb === undefined) delete process.env.CLOUDSUB_DB;
    else process.env.CLOUDSUB_DB = prevDb;
    if (prevClean === undefined) delete process.env.CLOUDSUB_CLEAN_START;
    else process.env.CLOUDSUB_CLEAN_START = prevClean;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('FX-31c: persisted subscription counter never reuses the deleted maximum ID after reload', () => {
  const prevDb = process.env.CLOUDSUB_DB;
  const prevClean = process.env.CLOUDSUB_CLEAN_START;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cloudsub-fx31c-'));
  const counterKeys = ['sub', 'found', 'ledger', 'ingest', 'log'] as const;
  type CounterKey = (typeof counterKeys)[number];
  let st: CloudSubStore | null = null;
  let stReload: CloudSubStore | null = null;
  try {
    process.env.CLOUDSUB_DB = path.join(tmpDir, 'fx31c.db');
    process.env.CLOUDSUB_CLEAN_START = 'true';
    st = new CloudSubStore();
    const created = st.addSubscription({ tmdb_id: 931201, media_type: 'tv', title: '计数器目标', year: '2026' });
    const deletedId = created.id;
    st.subs.splice(st.subs.findIndex((s) => s.id === deletedId), 1);
    st.persist({ immediate: true });
    const countersBefore = st.db.getKv<Record<CounterKey, number>>('id_counters_v1');
    assert.ok(countersBefore, 'id_counters_v1 must be written on flush');
    assert.equal(countersBefore.sub, deletedId);
    for (const key of counterKeys) assert.ok(Number.isFinite(countersBefore[key]), `${key} counter must be numeric`);
    st.db.close();
    st = null;

    stReload = new CloudSubStore();
    assert.equal(stReload.subs.length, 0, 'The deleted maximum-ID subscription must stay deleted');
    const recreated = stReload.addSubscription({ tmdb_id: 931202, media_type: 'tv', title: '计数器新建', year: '2026' });
    assert.ok(recreated.id > deletedId, `Expected ID > ${deletedId}, got ${recreated.id}`);
    stReload.persist({ immediate: true });
    const countersAfter = stReload.db.getKv<Record<CounterKey, number>>('id_counters_v1');
    assert.ok(countersAfter);
    assert.equal(countersAfter.sub, recreated.id);
    for (const key of counterKeys) {
      assert.ok(countersAfter[key] >= countersBefore[key], `${key} counter must remain monotonic`);
    }
  } finally {
    if (st) st.db.close();
    if (stReload) stReload.db.close();
    if (prevDb === undefined) delete process.env.CLOUDSUB_DB;
    else process.env.CLOUDSUB_DB = prevDb;
    if (prevClean === undefined) delete process.env.CLOUDSUB_CLEAN_START;
    else process.env.CLOUDSUB_CLEAN_START = prevClean;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('FX-32a: ingested and ledger append 5001st row with matching 5000-row memory/disk caps', () => {
  const prevDb = process.env.CLOUDSUB_DB;
  const prevClean = process.env.CLOUDSUB_CLEAN_START;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cloudsub-fx32a-'));
  let st: CloudSubStore | null = null;
  let stReload: CloudSubStore | null = null;
  try {
    process.env.CLOUDSUB_DB = path.join(tmpDir, 'fx32a.db');
    process.env.CLOUDSUB_CLEAN_START = 'true';
    st = new CloudSubStore();
    st.ingested = Array.from({ length: 5000 }, (_, index) => {
      const id = 5000 - index;
      return {
        id,
        tmdb_id: 932000,
        title: '保留上限剧集',
        media_type: 'tv' as const,
        category: '动漫' as const,
        sub_category: '日韩',
        archive_path: '/media/anime/batch',
        quality: '1080P',
        episode_label: `S01E${String(id).padStart(2, '0')}`,
        emby_refresh_status: '等待下次扫描' as const,
        ts: 1700000000 + id,
      };
    });
    st.archiveLedger = Array.from({ length: 5000 }, (_, index) => {
      const id = 5000 - index;
      return {
        id,
        sub_id: 0,
        sub_title: '保留上限剧集',
        original_name: `batch-${id}.mkv`,
        renamed_name: `S01E${String(id).padStart(2, '0')}.mkv`,
        category: '动漫' as const,
        sub_category: '日韩',
        archive_path: '/media/anime/batch',
        special_routed: false,
        emby_refreshed: false,
        ts: 1700000000 + id,
      };
    });
    (st as any).syncSequenceCounters();
    st.recordTransfer({
      subId: 0,
      subTitle: '保留上限剧集',
      cloud: '115',
      source: 'pansou',
      url: 'https://115.com/s/fx32a',
      pw: '',
      note: '保留上限剧集 S01E01 1080P',
      score: 0.9,
      tmdbIdOverride: 932000,
      mediaTypeOverride: 'tv',
      actualArchivePath: '/media/anime/batch',
      actualRenamedName: 'S01E01.mkv',
    });
    assert.equal(st.ingested.length, 5000);
    assert.equal(st.archiveLedger.length, 5000);
    assert.equal(st.ingested[0].id, 5001);
    assert.equal(st.archiveLedger[0].id, 5001);
    assert.equal(st.ingested.at(-1)?.id, 2, 'Oldest ingested row must be evicted');
    assert.equal(st.archiveLedger.at(-1)?.id, 2, 'Oldest ledger row must be evicted');
    st.persist({ immediate: true });
    st.db.close();
    st = null;

    stReload = new CloudSubStore();
    assert.equal(stReload.ingested.length, 5000);
    assert.equal(stReload.archiveLedger.length, 5000);
    assert.equal(stReload.ingested[0].id, 5001);
    assert.equal(stReload.archiveLedger[0].id, 5001);
    assert.equal(stReload.ingested.at(-1)?.id, 2);
    assert.equal(stReload.archiveLedger.at(-1)?.id, 2);
  } finally {
    if (st) st.db.close();
    if (stReload) stReload.db.close();
    if (prevDb === undefined) delete process.env.CLOUDSUB_DB;
    else process.env.CLOUDSUB_DB = prevDb;
    if (prevClean === undefined) delete process.env.CLOUDSUB_CLEAN_START;
    else process.env.CLOUDSUB_CLEAN_START = prevClean;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('FX-32b: pending keeps every wait/approved row and trims oldest history consistently across reload', () => {
  const prevDb = process.env.CLOUDSUB_DB;
  const prevClean = process.env.CLOUDSUB_CLEAN_START;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cloudsub-fx32b-'));
  let st: CloudSubStore | null = null;
  let stReload: CloudSubStore | null = null;
  try {
    process.env.CLOUDSUB_DB = path.join(tmpDir, 'fx32b.db');
    process.env.CLOUDSUB_CLEAN_START = 'true';
    st = new CloudSubStore();
    st.pending = [];
    for (let id = 1; id <= 2001; id += 1) {
      st.pending.unshift(makeBatchPending(id, 1, 'done'));
      trimPendingItems(st.pending);
    }
    for (let id = 3001; id <= 3005; id += 1) {
      st.pending.unshift(makeBatchPending(id, 1, 'wait'));
      trimPendingItems(st.pending);
    }
    const waitIds = st.pending.filter((p) => p.state === 'wait').map((p) => p.id);
    const history = st.pending.filter((p) => p.state !== 'wait' && p.state !== ('approved' as any));
    assert.equal(st.pending.length, 2000);
    assert.deepEqual(waitIds.sort((a, b) => a - b), [3001, 3002, 3003, 3004, 3005]);
    assert.equal(history.length, 1995);
    assert.equal(Math.min(...history.map((p) => p.id)), 7, 'Six oldest historical rows must be removed');
    assert.deepEqual(st.pending.slice(0, 5).map((p) => p.id), [3005, 3004, 3003, 3002, 3001]);

    const activeOnly = Array.from({ length: 2005 }, (_, index) => ({
      state: index % 2 === 0 ? 'approved' : 'wait',
    }));
    trimPendingItems(activeOnly);
    assert.equal(activeOnly.length, 2005, 'Active-only queues must remain intact even above 2000');

    st.persist({ immediate: true });
    st.db.close();
    st = null;
    stReload = new CloudSubStore();
    assert.equal(stReload.pending.length, 2000);
    assert.equal(stReload.pending.filter((p) => p.state === 'wait').length, 5);
    assert.deepEqual(
      stReload.pending.filter((p) => p.state === 'wait').map((p) => p.id).sort((a, b) => a - b),
      [3001, 3002, 3003, 3004, 3005]
    );
    assert.equal(stReload.pending.filter((p) => p.state === 'done').length, 1995);
    assert.equal(Math.min(...stReload.pending.filter((p) => p.state === 'done').map((p) => p.id)), 7);
  } finally {
    if (st) st.db.close();
    if (stReload) stReload.db.close();
    if (prevDb === undefined) delete process.env.CLOUDSUB_DB;
    else process.env.CLOUDSUB_DB = prevDb;
    if (prevClean === undefined) delete process.env.CLOUDSUB_CLEAN_START;
    else process.env.CLOUDSUB_CLEAN_START = prevClean;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('FX-32c: offline task 1001st append has matching 1000-row memory/disk caps', async () => {
  const prevDb = process.env.CLOUDSUB_DB;
  const prevClean = process.env.CLOUDSUB_CLEAN_START;
  const origFetch = globalThis.fetch;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cloudsub-fx32c-'));
  let st: CloudSubStore | null = null;
  let stReload: CloudSubStore | null = null;
  let addCalls = 0;
  const newHash = 'f'.repeat(40);
  try {
    process.env.CLOUDSUB_DB = path.join(tmpDir, 'fx32c.db');
    process.env.CLOUDSUB_CLEAN_START = 'true';
    reset115RateLimitState();
    st = new CloudSubStore();
    st.offlineTasks = Array.from({ length: 1000 }, (_, index) => makeBatchOffline(1000 - index, 0));
    (st as any).syncSequenceCounters();
    st.cfg.cdir_cid = 'batch-target';
    st.secrets.cookie115 = 'UID=' + 'fx32c_A1_1; CID=fx32c; SEID=fx32c';
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const raw = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (raw.includes('ct=offline&ac=space')) {
        return new Response(JSON.stringify({ state: true, sign: 'fx32c', time: 1700000100, uid: 'fx32c' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (raw.includes('ac=add_task_url')) {
        addCalls += 1;
        return new Response(JSON.stringify({ state: true, info_hash: newHash, name: 'FX-32c offline' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      throw new Error(`Unexpected FX-32c network call: ${raw}`);
    }) as typeof fetch;

    const result = await st.executeTransferReal({
      subId: 0,
      tmdbId: 932100,
      mediaType: 'tv',
      subTitle: '离线上限剧集',
      cloud: '115',
      source: 'mikan',
      url: `magnet:?xt=urn:btih:${newHash}`,
      pw: '',
      note: '离线上限剧集 S01E01 1080P',
      score: 0.9,
    });
    assert.equal(result.ok, true, result.msg);
    assert.equal(result.offlineQueued, true);
    assert.equal(addCalls, 1);
    assert.equal(st.offlineTasks.length, 1000);
    assert.equal(st.offlineTasks[0].id, 1001);
    assert.equal(st.offlineTasks[0].info_hash, newHash);
    assert.equal(st.offlineTasks.at(-1)?.id, 2, 'Oldest offline task must be evicted');
    st.persist({ immediate: true });
    st.db.close();
    st = null;

    stReload = new CloudSubStore();
    assert.equal(stReload.offlineTasks.length, 1000);
    assert.equal(stReload.offlineTasks.some((t) => t.info_hash === newHash), true);
    assert.equal(stReload.offlineTasks.some((t) => t.id === 1), false);
    assert.equal(stReload.offlineTasks.some((t) => t.id === 2), true);
  } finally {
    globalThis.fetch = origFetch;
    reset115RateLimitState();
    if (st) st.db.close();
    if (stReload) stReload.db.close();
    if (prevDb === undefined) delete process.env.CLOUDSUB_DB;
    else process.env.CLOUDSUB_DB = prevDb;
    if (prevClean === undefined) delete process.env.CLOUDSUB_CLEAN_START;
    else process.env.CLOUDSUB_CLEAN_START = prevClean;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

function makeFx33Candidate(overrides: Partial<DiscoveredSeriesCandidate> = {}): DiscoveredSeriesCandidate {
  return {
    rawFolderName: 'FX-33 discovered movie',
    cleanedTitle: 'FX-33 discovered movie',
    year: '2026',
    mediaTypeGuess: 'movie',
    fileCount: 1,
    relationReason: 'FX-33 archived dedup regression',
    sourceSubId: 0,
    sourceSubTitle: 'FX-33 source series',
    cloud: '115',
    shareUrl: 'https://115.com/s/fx33',
    sharePw: '',
    fromStaging: true,
    ...overrides,
  };
}

function makeFx33LibraryItem(overrides: Partial<LibraryItem> = {}): LibraryItem {
  return {
    id: 'emby_fx33',
    tmdb_id: 933301,
    title: 'FX-33 archived movie',
    year: '2026',
    media_type: 'movie',
    category: '电影',
    sub_category: '动画电影',
    poster: '',
    library_path: '/电影/动画电影/FX-33 archived movie (2026)',
    quality: '2160P',
    have_eps: 1,
    total_eps: 1,
    special_eps: 0,
    file_count: 1,
    size_gb: 1,
    emby_item_id: 'emby_fx33',
    updated_at: 1700000000,
    ...overrides,
  };
}

test('FX-33a: discovered companion with exact archived TMDB ID is skipped without a subscription', async () => {
  const prevDb = process.env.CLOUDSUB_DB;
  const prevClean = process.env.CLOUDSUB_CLEAN_START;
  const origFetch = globalThis.fetch;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cloudsub-fx33a-'));
  let st: CloudSubStore | null = null;
  try {
    process.env.CLOUDSUB_DB = path.join(tmpDir, 'fx33a.db');
    process.env.CLOUDSUB_CLEAN_START = 'true';
    st = new CloudSubStore();
    st.subs = [];
    st.pending = [];
    st.library = [makeFx33LibraryItem({ title: '已归档但不同的显示标题' })];
    st.secrets.tmdb_api_key = 'mock_fx33_tmdb_key';
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const raw = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (raw.includes('api.themoviedb.org') && raw.includes('/search/')) {
        return new Response(
          JSON.stringify({
            results: [
              {
                id: 933301,
                media_type: 'movie',
                title: 'FX-33 archived movie',
                original_title: 'FX-33 archived movie',
                release_date: '2026-01-01',
                genre_ids: [16],
                original_language: 'en',
                poster_path: '',
                popularity: 75,
              },
            ],
          }),
          { status: 200 }
        );
      }
      throw new Error(`Unexpected FX-33a network call: ${raw}`);
    }) as typeof fetch;

    const added = await st.handleDiscoveredCompanionSeries([
      makeFx33Candidate({ cleanedTitle: 'FX-33 archived movie', rawFolderName: 'FX-33 archived movie' }),
    ]);
    assert.equal(added, 0);
    assert.equal(st.pending.length, 0);
    assert.equal(st.logs.filter((log) => log.msg === '《FX-33 archived movie》已在库，跳过重复发现').length, 1);
  } finally {
    globalThis.fetch = origFetch;
    if (st) st.db.close();
    if (prevDb === undefined) delete process.env.CLOUDSUB_DB;
    else process.env.CLOUDSUB_DB = prevDb;
    if (prevClean === undefined) delete process.env.CLOUDSUB_CLEAN_START;
    else process.env.CLOUDSUB_CLEAN_START = prevClean;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('FX-33b: unresolved companion exactly matching an archived manifest directory is skipped and log throttled', async () => {
  const prevDb = process.env.CLOUDSUB_DB;
  const prevClean = process.env.CLOUDSUB_CLEAN_START;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cloudsub-fx33b-'));
  let st: CloudSubStore | null = null;
  try {
    process.env.CLOUDSUB_DB = path.join(tmpDir, 'fx33b.db');
    process.env.CLOUDSUB_CLEAN_START = 'true';
    st = new CloudSubStore();
    st.subs = [];
    st.pending = [];
    st.secrets.tmdb_api_key = '';
    st.cfg.strm_dir = path.join(tmpDir, 'strm');
    st.library = [
      makeFx33LibraryItem({
        tmdb_id: 1653994,
        title: '遮天剧场版：背棺战王腾',
        library_path: '/电影/动画电影/Shrouding the Heavens The Imperial Path (2026)',
      }),
    ];
    saveStrmManifest(st.cfg.strm_dir, {
      '电影/动画电影/Shrouding the Heavens The Imperial Path (2026)/movie.strm': {
        relPath: '电影/动画电影/Shrouding the Heavens The Imperial Path (2026)/movie.strm',
        fid: 'fx33b-fid',
        pickCode: 'fx33bPickCode',
        fileName: 'movie.strm',
        syncedAt: 1700000000,
      },
    });
    const candidate = makeFx33Candidate({
      cleanedTitle: 'Shrouding the Heavens The Imperial Path',
      rawFolderName: 'Shrouding the Heavens The Imperial Path',
    });

    const added = await st.handleDiscoveredCompanionSeries([candidate, { ...candidate }]);
    assert.equal(added, 0);
    assert.equal(st.pending.length, 0);
    assert.equal(
      st.logs.filter(
        (log) => log.msg === '《Shrouding the Heavens The Imperial Path》已在库，跳过重复发现'
      ).length,
      1,
      'Same-title archived discoveries must emit at most one INFO log per handler run'
    );
  } finally {
    if (st) st.db.close();
    if (prevDb === undefined) delete process.env.CLOUDSUB_DB;
    else process.env.CLOUDSUB_DB = prevDb;
    if (prevClean === undefined) delete process.env.CLOUDSUB_CLEAN_START;
    else process.env.CLOUDSUB_CLEAN_START = prevClean;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('FX-33c: genuinely new companion without exact library or manifest match still enters pending', async () => {
  const prevDb = process.env.CLOUDSUB_DB;
  const prevClean = process.env.CLOUDSUB_CLEAN_START;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cloudsub-fx33c-'));
  let st: CloudSubStore | null = null;
  try {
    process.env.CLOUDSUB_DB = path.join(tmpDir, 'fx33c.db');
    process.env.CLOUDSUB_CLEAN_START = 'true';
    st = new CloudSubStore();
    st.subs = [];
    st.pending = [];
    st.secrets.tmdb_api_key = '';
    st.cfg.strm_dir = path.join(tmpDir, 'strm');
    st.library = [makeFx33LibraryItem({ title: 'Already Archived Other Movie' })];
    saveStrmManifest(st.cfg.strm_dir, {
      '电影/动画电影/Already Archived Other Movie (2025) {tmdb-933399}/movie.strm': {
        relPath: '电影/动画电影/Already Archived Other Movie (2025) {tmdb-933399}/movie.strm',
        fid: 'fx33c-fid',
        pickCode: 'fx33cPickCode',
        fileName: 'movie.strm',
        syncedAt: 1700000000,
      },
    });

    const added = await st.handleDiscoveredCompanionSeries([
      makeFx33Candidate({ cleanedTitle: 'A Genuinely New Movie', rawFolderName: 'A Genuinely New Movie' }),
    ]);
    assert.equal(added, 1);
    assert.equal(st.pending.length, 1);
    assert.equal(st.pending[0].title, 'A Genuinely New Movie');
    assert.equal(st.pending[0].sub_id, null);
  } finally {
    if (st) st.db.close();
    if (prevDb === undefined) delete process.env.CLOUDSUB_DB;
    else process.env.CLOUDSUB_DB = prevDb;
    if (prevClean === undefined) delete process.env.CLOUDSUB_CLEAN_START;
    else process.env.CLOUDSUB_CLEAN_START = prevClean;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Runner
// ---------------------------------------------------------------------------
(async () => {
  let passed = 0;
  let failed = 0;
  for (const tc of tests) {
    try {
      await tc.fn();
      passed += 1;
      console.log(`  PASS  ${tc.name}`);
    } catch (err) {
      failed += 1;
      console.error(`  FAIL  ${tc.name}`);
      console.error(err);
    }
  }
  console.log(`\nRegression summary: ${passed} passed, ${failed} failed (total ${tests.length})`);
  if (failed > 0) process.exit(1);
})();
