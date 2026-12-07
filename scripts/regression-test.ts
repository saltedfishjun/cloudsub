import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CloudSubDatabase } from '../src/server/db.ts';
import { applyLocalStrmRectifyReal, scanLocalStrmAuditReal } from '../src/server/localStrmRectify.ts';
import {
  computeTitleSimilarityFast,
  evaluateMatchAndNaming,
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
