import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CloudSubDatabase } from '../src/server/db.ts';
import { splitCloudPathSegments } from '../src/server/cloud115Rectify.ts';
import {
  extractTmdbEpisodeGroupId,
  select115DuplicateEpisodeDeletions,
} from '../src/server/drivers.ts';
import { LibraryRectifyService } from '../src/server/libraryRectifyService.ts';
import { applyLocalStrmRectifyReal, scanLocalStrmAuditReal } from '../src/server/localStrmRectify.ts';
import {
  computeTitleSimilarityFast,
  evaluateMatchAndNaming,
  isWildlyOutOfRangeEpisodeForSeries,
  mapAbsoluteEpisodeToTmdbSeason,
  shouldRemapExplicitSeasonAsAbsolute,
} from '../src/server/matcher.ts';
import {
  createRectifyShowResolver,
  evaluateTvFileSeasonMisalignment,
  parseSeasonFolderNumber,
  sanitizeSeasonMap,
  sortRectifyExecItemsByPhase,
  type LibraryRectifySubCorrection,
} from '../src/server/rectifyCore.ts';
import { resetSchedulerStateForTest, runScheduledTick } from '../src/server/scheduler.ts';
import { store } from '../src/server/store.ts';
import { syncLocalStrmForRectifiedPlansReal } from '../src/server/strm.ts';
import {
  buildEpisodeNfoXml,
  buildMovieNfoXml,
  buildTvShowNfoXml,
  discoverLocalStrmShows,
  parseTmdbEpisodeGroupToSeasonEpisodes,
} from '../src/server/strmNfoScraper.ts';
import type { CategoryDirConfig, Subscription, TmdbSeasonInfo } from '../src/types/cloudsub.ts';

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

  // Bounded absolute mapper must reject wildly out-of-range E1050 (total=200)
  assert.equal(mapAbsoluteEpisodeToTmdbSeason('1050', doupoSeasons), null);
  assert.equal(shouldRemapExplicitSeasonAsAbsolute(5, '1050', doupoSeasons), false);
  // While still accepting legitimate ongoing episodes near boundary (205 <= 200+12)
  assert.deepEqual(mapAbsoluteEpisodeToTmdbSeason('205', doupoSeasons), {
    season: 5,
    episode: '145',
    mappedFromAbsolute: 205,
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
    isWildlyOutOfRangeEpisodeForSeries(5, '148', doupoSeasons, 200),
    false,
    'ongoing near-boundary episode S05E148 must be allowed'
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
