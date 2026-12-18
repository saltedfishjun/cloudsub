import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type {
  ArchiveLedgerEntry,
  DeadMagnetRecord,
  EpisodeScheduleCacheRow,
  FoundRecord,
  FoundRecordSource,
  IngestedItem,
  InstantIngestTask,
  JobStatusItem,
  LibraryItem,
  LogEntry,
  MediaType,
  MikanSubgroupMode,
  OfflineDownloadTask,
  PendingItem,
  Subscription,
  SubscriptionQualityCeiling,
  SuspectItem,
} from '../types/cloudsub.ts';
import { trimPendingItems } from './store/helpers.ts';

export interface IdCounters {
  sub: number;
  found: number;
  ledger: number;
  ingest: number;
  log: number;
}

export interface PersistedSnapshot {
  cfg: Record<string, unknown>;
  secrets: Record<string, unknown>;
  wordsReplaceText: string;
  subs: Subscription[];
  found: FoundRecord[];
  pending: PendingItem[];
  suspects: SuspectItem[];
  library: LibraryItem[];
  ingested: IngestedItem[];
  archiveLedger: ArchiveLedgerEntry[];
  instantTasks?: InstantIngestTask[];
  offlineTasks?: OfflineDownloadTask[];
  logs: LogEntry[];
  jobs: JobStatusItem[];
  idCounters?: IdCounters;
}

export interface Cloud115IndexedFile {
  fid: string;
  cid: string;
  pickCode: string;
  name: string;
  size: number;
  sha1?: string;
  updatedAt?: number;
}

export class CloudSubDatabase {
  readonly dbPath: string;
  private db: DatabaseSync;
  private lastSavedDigests = new Map<string, string>();
  private saveMetrics = {
    transactions: 0,
    sectionsWritten: 0,
    sectionsSkipped: 0,
    noopSaves: 0,
  };
  private closed = false;

  constructor(customPath?: string) {
    const dataDir = process.env.CLOUDSUB_DATA
      ? path.resolve(process.env.CLOUDSUB_DATA)
      : path.resolve(process.cwd(), 'data');
    this.dbPath = customPath || process.env.CLOUDSUB_DB || path.join(dataDir, 'cloudsub.db');

    const parentDir = path.dirname(this.dbPath);
    if (!fs.existsSync(parentDir)) {
      fs.mkdirSync(parentDir, { recursive: true });
    }

    this.db = new DatabaseSync(this.dbPath);
    this.initSchema();
  }

  private initSchema(): void {
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA busy_timeout = 30000;
      PRAGMA synchronous = NORMAL;
      PRAGMA cache_size = -8000;
      PRAGMA temp_store = MEMORY;
      PRAGMA wal_autocheckpoint = 1000;
      PRAGMA journal_size_limit = 16777216;

      CREATE TABLE IF NOT EXISTS kv (
        k TEXT PRIMARY KEY,
        v TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS subs (
        id INTEGER PRIMARY KEY,
        tmdb_id INTEGER NOT NULL,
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
        tmdb_episode_group_id TEXT NOT NULL DEFAULT '',
        tmdb_episode_group_name TEXT NOT NULL DEFAULT '',
        mikan_bangumi_id TEXT NOT NULL DEFAULT '',
        mikan_bangumi_title TEXT NOT NULL DEFAULT '',
        mikan_subgroup_ids TEXT NOT NULL DEFAULT '',
        mikan_subgroup_names TEXT NOT NULL DEFAULT '',
        mikan_subgroup_mode TEXT NOT NULL DEFAULT 'prefer',
        tmdb_status TEXT NOT NULL DEFAULT '',
        next_air_date TEXT NOT NULL DEFAULT '',
        next_air_ep TEXT NOT NULL DEFAULT '',
        last_air_date TEXT NOT NULL DEFAULT '',
        air_cadence_days INTEGER NOT NULL DEFAULT 0,
        next_poll_due_at INTEGER NOT NULL DEFAULT 0,
        quality_ceiling TEXT NOT NULL DEFAULT 'inherit',
        upgrade_graduated INTEGER NOT NULL DEFAULT 0,
        upgrade_graduated_reason TEXT NOT NULL DEFAULT '',
        completed_at INTEGER NOT NULL DEFAULT 0,
        skip_rounds INTEGER NOT NULL DEFAULT 0,
        miss_rounds INTEGER NOT NULL DEFAULT 0,
        py TEXT NOT NULL DEFAULT '',
        pyi TEXT NOT NULL DEFAULT '',
        sub_source TEXT NOT NULL DEFAULT 'manual',
        created_at INTEGER NOT NULL DEFAULT 0,
        last_poll_at INTEGER NOT NULL DEFAULT 0
      );

      CREATE TABLE IF NOT EXISTS found (
        id INTEGER PRIMARY KEY,
        sub_id INTEGER NOT NULL DEFAULT 0,
        sub_title TEXT NOT NULL DEFAULT '',
        cloud TEXT NOT NULL DEFAULT '115',
        source TEXT NOT NULL DEFAULT '',
        url TEXT NOT NULL,
        pw TEXT NOT NULL DEFAULT '',
        note TEXT NOT NULL DEFAULT '',
        score REAL NOT NULL DEFAULT 0,
        matched INTEGER NOT NULL DEFAULT 0,
        transferred INTEGER NOT NULL DEFAULT 0,
        reseek INTEGER NOT NULL DEFAULT 0,
        msg TEXT NOT NULL DEFAULT '',
        archive_path TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL DEFAULT 0
      );

      CREATE TABLE IF NOT EXISTS pending (
        id INTEGER PRIMARY KEY,
        payload_json TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS suspects (
        id INTEGER PRIMARY KEY,
        payload_json TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS library (
        id TEXT PRIMARY KEY,
        tmdb_id INTEGER NOT NULL DEFAULT 0,
        payload_json TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS ingested (
        id INTEGER PRIMARY KEY,
        payload_json TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS archive_ledger (
        id INTEGER PRIMARY KEY,
        payload_json TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS offline_tasks (
        id INTEGER PRIMARY KEY,
        info_hash TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'submitted',
        updated_at INTEGER NOT NULL DEFAULT 0,
        payload_json TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_offline_tasks_hash ON offline_tasks(info_hash);
      CREATE INDEX IF NOT EXISTS idx_offline_tasks_status ON offline_tasks(status);

      CREATE TABLE IF NOT EXISTS dead_magnet_hashes (
        info_hash TEXT PRIMARY KEY,
        reason TEXT NOT NULL DEFAULT '',
        sub_id INTEGER NOT NULL DEFAULT 0,
        note TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL DEFAULT 0,
        expires_at INTEGER NOT NULL DEFAULT 0
      );

      CREATE INDEX IF NOT EXISTS idx_dead_magnet_expires ON dead_magnet_hashes(expires_at);

      CREATE TABLE IF NOT EXISTS logs (
        id INTEGER PRIMARY KEY,
        ts INTEGER NOT NULL,
        level TEXT NOT NULL,
        stage TEXT NOT NULL,
        msg TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS cloud115_folders (
        cid TEXT PRIMARY KEY,
        synced_at INTEGER NOT NULL DEFAULT 0,
        item_count INTEGER NOT NULL DEFAULT 0,
        rel_path TEXT NOT NULL DEFAULT ''
      );

      CREATE TABLE IF NOT EXISTS cloud115_files (
        fid TEXT PRIMARY KEY,
        cid TEXT NOT NULL,
        pick_code TEXT NOT NULL DEFAULT '',
        name TEXT NOT NULL,
        size INTEGER NOT NULL DEFAULT 0,
        sha1 TEXT NOT NULL DEFAULT '',
        updated_at INTEGER NOT NULL DEFAULT 0
      );

      CREATE INDEX IF NOT EXISTS idx_cloud115_files_cid ON cloud115_files(cid);
      CREATE INDEX IF NOT EXISTS idx_cloud115_files_sha1 ON cloud115_files(sha1);
      CREATE INDEX IF NOT EXISTS idx_cloud115_files_pick_code ON cloud115_files(pick_code);

      CREATE TABLE IF NOT EXISTS audit_watermarks (
        entity_key TEXT PRIMARY KEY,
        entity_type TEXT NOT NULL DEFAULT 'cloud115_dir',
        fingerprint TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'ok',
        ignored INTEGER NOT NULL DEFAULT 0,
        ignored_fp TEXT NOT NULL DEFAULT '',
        checked_at INTEGER NOT NULL DEFAULT 0,
        ai_checked_at INTEGER NOT NULL DEFAULT 0
      );

      CREATE TABLE IF NOT EXISTS audit_findings (
        id TEXT PRIMARY KEY,
        entity_key TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'open',
        severity TEXT NOT NULL DEFAULT 'medium',
        updated_at INTEGER NOT NULL DEFAULT 0,
        payload_json TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_audit_findings_entity ON audit_findings(entity_key);

      CREATE TABLE IF NOT EXISTS episode_schedule_cache (
        tmdb_id INTEGER NOT NULL,
        media_type TEXT NOT NULL DEFAULT 'tv',
        season_number INTEGER NOT NULL,
        episode_number INTEGER NOT NULL,
        air_date TEXT NOT NULL DEFAULT '',
        title TEXT NOT NULL DEFAULT '',
        still_path TEXT NOT NULL DEFAULT '',
        updated_at INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (tmdb_id, media_type, season_number, episode_number)
      );

      CREATE INDEX IF NOT EXISTS idx_episode_schedule_air_date ON episode_schedule_cache(air_date);
      CREATE INDEX IF NOT EXISTS idx_episode_schedule_tmdb ON episode_schedule_cache(tmdb_id, media_type, season_number);
    `);

    // Graceful migration if user mounts an older Python cloudsub.db
    const existingSubCols = new Set(
      (this.db.prepare('PRAGMA table_info(subs)').all() as Array<{ name: string }>).map((r) => r.name)
    );
    const subMigrations: Array<[string, string]> = [
      ['media_type', "TEXT NOT NULL DEFAULT 'tv'"],
      ['official', "TEXT NOT NULL DEFAULT ''"],
      ['year', "TEXT NOT NULL DEFAULT ''"],
      ['poster', "TEXT NOT NULL DEFAULT ''"],
      ['overview', "TEXT NOT NULL DEFAULT ''"],
      ['genres_json', "TEXT NOT NULL DEFAULT '[]'"],
      ['region', "TEXT NOT NULL DEFAULT '其他'"],
      ['category_override', "TEXT NOT NULL DEFAULT ''"],
      ['status', "TEXT NOT NULL DEFAULT 'active'"],
      ['state', "TEXT NOT NULL DEFAULT 'tracking'"],
      ['state_detail', "TEXT NOT NULL DEFAULT ''"],
      ['alias', "TEXT NOT NULL DEFAULT ''"],
      ['include_words', "TEXT NOT NULL DEFAULT ''"],
      ['exclude_words', "TEXT NOT NULL DEFAULT ''"],
      ['year_strict', 'INTEGER NOT NULL DEFAULT 0'],
      ['total_eps', 'INTEGER NOT NULL DEFAULT 1'],
      ['aired_eps', 'INTEGER NOT NULL DEFAULT -1'],
      ['have_eps', 'INTEGER NOT NULL DEFAULT 0'],
      ['missing_eps', 'INTEGER NOT NULL DEFAULT 1'],
      ['special_eps', 'INTEGER NOT NULL DEFAULT 0'],
      ['extra_json', "TEXT NOT NULL DEFAULT '[]'"],
      ['season_map_json', "TEXT NOT NULL DEFAULT '[]'"],
      ['tmdb_episode_group_id', "TEXT NOT NULL DEFAULT ''"],
      ['tmdb_episode_group_name', "TEXT NOT NULL DEFAULT ''"],
      ['mikan_bangumi_id', "TEXT NOT NULL DEFAULT ''"],
      ['mikan_bangumi_title', "TEXT NOT NULL DEFAULT ''"],
      ['mikan_subgroup_ids', "TEXT NOT NULL DEFAULT ''"],
      ['mikan_subgroup_names', "TEXT NOT NULL DEFAULT ''"],
      ['mikan_subgroup_mode', "TEXT NOT NULL DEFAULT 'prefer'"],
      ['tmdb_status', "TEXT NOT NULL DEFAULT ''"],
      ['next_air_date', "TEXT NOT NULL DEFAULT ''"],
      ['next_air_ep', "TEXT NOT NULL DEFAULT ''"],
      ['last_air_date', "TEXT NOT NULL DEFAULT ''"],
      ['air_cadence_days', 'INTEGER NOT NULL DEFAULT 0'],
      ['next_poll_due_at', 'INTEGER NOT NULL DEFAULT 0'],
      ['quality_ceiling', "TEXT NOT NULL DEFAULT 'inherit'"],
      ['upgrade_graduated', 'INTEGER NOT NULL DEFAULT 0'],
      ['upgrade_graduated_reason', "TEXT NOT NULL DEFAULT ''"],
      ['completed_at', 'INTEGER NOT NULL DEFAULT 0'],
      ['skip_rounds', 'INTEGER NOT NULL DEFAULT 0'],
      ['miss_rounds', 'INTEGER NOT NULL DEFAULT 0'],
      ['py', "TEXT NOT NULL DEFAULT ''"],
      ['pyi', "TEXT NOT NULL DEFAULT ''"],
      ['sub_source', "TEXT NOT NULL DEFAULT 'manual'"],
      ['created_at', 'INTEGER NOT NULL DEFAULT 0'],
      ['last_poll_at', 'INTEGER NOT NULL DEFAULT 0'],
    ];
    for (const [col, def] of subMigrations) {
      if (!existingSubCols.has(col)) {
        try {
          this.db.exec(`ALTER TABLE subs ADD COLUMN ${col} ${def}`);
        } catch (err) {
          // Column existence was already ruled out via PRAGMA table_info above, so this is a real
          // migration failure; a missing column breaks later subs reads/writes.
          console.warn(`[CloudSub:db] subs 表迁移新增列 ${col} 失败:`, err);
        }
      }
    }

    const existingFoundCols = new Set(
      (this.db.prepare('PRAGMA table_info(found)').all() as Array<{ name: string }>).map((r) => r.name)
    );
    const foundMigrations: Array<[string, string]> = [
      ['sub_title', "TEXT NOT NULL DEFAULT ''"],
      ['source', "TEXT NOT NULL DEFAULT ''"],
      ['reseek', 'INTEGER NOT NULL DEFAULT 0'],
      ['archive_path', "TEXT NOT NULL DEFAULT ''"],
      ['created_at', 'INTEGER NOT NULL DEFAULT 0'],
      ['updated_at', 'INTEGER NOT NULL DEFAULT 0'],
    ];
    for (const [col, def] of foundMigrations) {
      if (!existingFoundCols.has(col)) {
        try {
          this.db.exec(`ALTER TABLE found ADD COLUMN ${col} ${def}`);
        } catch (err) {
          // Column existence was already ruled out via PRAGMA table_info above, so this is a real
          // migration failure; a missing column breaks later found reads/writes.
          console.warn(`[CloudSub:db] found 表迁移新增列 ${col} 失败:`, err);
        }
      }
    }

    const existingCloudFolderCols = new Set(
      (this.db.prepare('PRAGMA table_info(cloud115_folders)').all() as Array<{ name: string }>).map(
        (r) => r.name
      )
    );
    if (!existingCloudFolderCols.has('rel_path')) {
      try {
        this.db.exec("ALTER TABLE cloud115_folders ADD COLUMN rel_path TEXT NOT NULL DEFAULT ''");
      } catch (err) {
        // Column existence was already ruled out via PRAGMA table_info above, so this is a real
        // migration failure; later cloud115_folders upserts referencing rel_path will fail.
        console.warn('[CloudSub:db] cloud115_folders 表迁移新增列 rel_path 失败:', err);
      }
    }

    try {
      this.db.exec("UPDATE subs SET official = title WHERE official IS NULL OR official = ''");
    } catch (err) {
      // Startup can continue (loadSnapshot falls back to title), but a failed data backfill must be visible.
      console.warn('[CloudSub:db] 回填 subs.official 字段失败:', err);
    }
  }

  getKv<T>(key: string): T | null {
    const row = this.db.prepare('SELECT v FROM kv WHERE k = ?').get(key) as { v: string } | undefined;
    if (!row?.v) return null;
    try {
      return JSON.parse(row.v) as T;
    } catch {
      return null;
    }
  }

  setKv(key: string, value: unknown): void {
    const serialized = JSON.stringify(value);
    this.db
      .prepare('INSERT INTO kv(k, v) VALUES(?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v')
      .run(key, serialized);
    this.lastSavedDigests.delete(`kv:${key}`);
  }

  deleteKv(key: string): void {
    this.db.prepare('DELETE FROM kv WHERE k = ?').run(key);
    this.lastSavedDigests.delete(`kv:${key}`);
  }

  hasInitialized(): boolean {
    if (this.getKv<boolean>('initialized_v2') === true) return true;
    try {
      const row = this.db.prepare('SELECT COUNT(*) AS cnt FROM subs').get() as { cnt: number } | undefined;
      if ((row?.cnt || 0) > 0) {
        this.markInitialized();
        return true;
      }
    } catch (err) {
      // Must NOT swallow: subs is created in initSchema(), so a failure here is a real DB error
      // (or markInitialized() failed). Returning false would make the store treat an existing
      // database as fresh and persist() default state over real data. Fail fast instead.
      throw new Error('[CloudSub:db] 检查数据库初始化状态失败', { cause: err });
    }
    return false;
  }

  markInitialized(): void {
    this.setKv('initialized_v2', true);
  }

  loadSnapshot(): Partial<PersistedSnapshot> {
    const cfg = this.getKv<Record<string, unknown>>('cfg') || undefined;
    const secrets = this.getKv<Record<string, unknown>>('secrets') || undefined;
    const wordsReplaceText = this.getKv<string>('words_replace') || undefined;
    const jobs = this.getKv<JobStatusItem[]>('jobs') || undefined;
    const instantTasks = this.getKv<InstantIngestTask[]>('instant_tasks') || undefined;
    const idCounters = this.getKv<IdCounters>('id_counters_v1') || undefined;

    const subRows = this.db.prepare('SELECT * FROM subs ORDER BY created_at DESC, id DESC').all() as Array<
      Record<string, unknown>
    >;
    const subs: Subscription[] = subRows.map((r) => {
      const title = String(r.title || r.official || '').trim() || `TMDB #${r.tmdb_id}`;
      const official = String(r.official || r.title || '').trim() || title;
      let genres: string[] = [];
      let extraList: string[] = [];
      let seasonMap: Subscription['season_map'] = undefined;
      try {
        genres = JSON.parse(String(r.genres_json || '[]'));
      } catch {
        genres = [];
      }
      try {
        extraList = JSON.parse(String(r.extra_json || '[]'));
      } catch {
        extraList = [];
      }
      try {
        const parsedSeasons = JSON.parse(String(r.season_map_json || '[]'));
        if (Array.isArray(parsedSeasons) && parsedSeasons.length > 0) {
          seasonMap = parsedSeasons;
        }
      } catch {
        seasonMap = undefined;
      }
      return {
        id: Number(r.id || 0),
        tmdb_id: Number(r.tmdb_id || 0),
        media_type: r.media_type === 'movie' ? 'movie' : 'tv',
        title,
        official,
        year: String(r.year || ''),
        poster: String(r.poster || ''),
        overview: String(r.overview || ''),
        genres: Array.isArray(genres) ? genres : [],
        region: (String(r.region || '其他') as Subscription['region']) || '其他',
        category_override: (String(r.category_override || '') as Subscription['category_override']) || '',
        status: (String(r.status || 'active') as Subscription['status']) || 'active',
        state: String(r.state || 'tracking'),
        state_detail: String(r.state_detail || '追更中'),
        alias: String(r.alias || ''),
        include_words: String(r.include_words || ''),
        exclude_words: String(r.exclude_words || ''),
        year_strict: Boolean(r.year_strict),
        total_eps: Number(r.total_eps || 1),
        aired_eps:
          r.aired_eps !== undefined && r.aired_eps !== null && Number(r.aired_eps) >= 0
            ? Math.floor(Number(r.aired_eps))
            : undefined,
        have_eps: Number(r.have_eps || 0),
        missing_eps: Number(r.missing_eps || 0),
        special_eps: Number(r.special_eps || 0),
        extra_list: Array.isArray(extraList) ? extraList : [],
        season_map: seasonMap,
        tmdb_episode_group_id: String(r.tmdb_episode_group_id || '').trim() || undefined,
        tmdb_episode_group_name: String(r.tmdb_episode_group_name || '').trim() || undefined,
        mikan_bangumi_id: String(r.mikan_bangumi_id || '').trim() || undefined,
        mikan_bangumi_title: String(r.mikan_bangumi_title || '').trim() || undefined,
        mikan_subgroup_ids: String(r.mikan_subgroup_ids || '').trim() || undefined,
        mikan_subgroup_names: String(r.mikan_subgroup_names || '').trim() || undefined,
        mikan_subgroup_mode:
          r.mikan_subgroup_mode === 'only'
            ? ('only' as MikanSubgroupMode)
            : r.mikan_subgroup_mode === 'prefer'
              ? ('prefer' as MikanSubgroupMode)
              : undefined,
        tmdb_status: String(r.tmdb_status || '').trim() || undefined,
        next_air_date: String(r.next_air_date || '').trim() || undefined,
        next_air_ep: String(r.next_air_ep || '').trim() || undefined,
        last_air_date: String(r.last_air_date || '').trim() || undefined,
        air_cadence_days: Number(r.air_cadence_days || 0) > 0 ? Math.floor(Number(r.air_cadence_days)) : undefined,
        next_poll_due_at: Number(r.next_poll_due_at || 0) > 0 ? Math.floor(Number(r.next_poll_due_at)) : undefined,
        quality_ceiling: (String(r.quality_ceiling || 'inherit').trim() || 'inherit') as SubscriptionQualityCeiling,
        upgrade_graduated: Boolean(r.upgrade_graduated),
        upgrade_graduated_reason: String(r.upgrade_graduated_reason || '').trim() || undefined,
        completed_at: Number(r.completed_at || 0) > 0 ? Math.floor(Number(r.completed_at)) : undefined,
        skip_rounds: Number(r.skip_rounds || 0),
        miss_rounds: Number(r.miss_rounds || 0),
        py: String(r.py || title.toLowerCase()),
        pyi: String(r.pyi || title.slice(0, 4).toLowerCase()),
        sub_source:
          r.sub_source === 'emby_favorite' ||
          r.sub_source === 'emby_watch' ||
          r.sub_source === 'emby_no_source' ||
          r.sub_source === 'instant' ||
          r.sub_source === 'manual'
            ? r.sub_source
            : 'manual',
        created_at: Number(r.created_at || 0),
        last_poll_at: Number(r.last_poll_at || r.last_run || 0),
      };
    });

    const foundRows = this.db.prepare('SELECT * FROM found ORDER BY updated_at DESC, id DESC LIMIT 500').all() as Array<
      Record<string, unknown>
    >;
    const found: FoundRecord[] = foundRows.map((r) => {
      const rawSrc = String(r.source || '').trim();
      const source: FoundRecordSource | undefined =
        rawSrc === 'mikan' || rawSrc === 'pansou' || rawSrc === 'manual' ? rawSrc : undefined;
      return {
        id: Number(r.id || 0),
        sub_id: Number(r.sub_id || 0),
        sub_title: String(r.sub_title || ''),
        cloud: r.cloud === 'aliyun' ? 'aliyun' : '115',
        source,
        url: String(r.url || ''),
        pw: String(r.pw || ''),
        note: String(r.note || ''),
        score: Number(r.score || 0),
        matched: Boolean(r.matched),
        transferred: Boolean(r.transferred),
        reseek: r.reseek ? true : undefined,
        msg: String(r.msg || ''),
        archive_path: String(r.archive_path || '') || undefined,
        created_at: Number(r.created_at || 0),
        updated_at: Number(r.updated_at || r.created_at || 0),
      };
    });

    const parseJsonRows = <T>(table: string, orderBy: string): T[] => {
      const rows = this.db.prepare(`SELECT payload_json FROM ${table} ORDER BY ${orderBy}`).all() as Array<{
        payload_json: string;
      }>;
      const out: T[] = [];
      for (const r of rows) {
        try {
          out.push(JSON.parse(r.payload_json) as T);
        } catch (err) {
          // Skipping keeps startup alive, but the row is dropped from memory and will be erased by the
          // next saveSnapshot() (DELETE + reinsert), so data loss must be logged.
          console.warn(`[CloudSub:db] ${table} 表存在无法解析的 payload_json 行，已跳过:`, err);
        }
      }
      return out;
    };

    const pending = parseJsonRows<PendingItem>('pending', 'id DESC');
    const suspects = parseJsonRows<SuspectItem>('suspects', 'id DESC');
    const library = parseJsonRows<LibraryItem>('library', 'rowid ASC');
    const ingested = parseJsonRows<IngestedItem>('ingested', 'id DESC');
    const archiveLedger = parseJsonRows<ArchiveLedgerEntry>('archive_ledger', 'id DESC');
    const offlineTasks = parseJsonRows<OfflineDownloadTask>('offline_tasks', 'updated_at DESC, id DESC');

    const logRows = this.db.prepare('SELECT id, ts, level, stage, msg FROM logs ORDER BY id DESC LIMIT 500').all() as Array<
      Record<string, unknown>
    >;
    const logs: LogEntry[] = logRows.map((r) => ({
      id: Number(r.id || 0),
      ts: Number(r.ts || 0),
      level: (String(r.level || 'INFO') as LogEntry['level']) || 'INFO',
      stage: String(r.stage || '系统'),
      msg: String(r.msg || ''),
    }));

    return {
      cfg,
      secrets,
      wordsReplaceText,
      jobs,
      subs,
      found,
      pending,
      suspects,
      library,
      ingested,
      archiveLedger,
      instantTasks,
      idCounters,
      offlineTasks,
      logs,
    };
  }

  private computeDigest(serialized: string): string {
    return crypto.createHash('sha256').update(serialized).digest('hex');
  }

  getSaveMetrics(): {
    transactions: number;
    sectionsWritten: number;
    sectionsSkipped: number;
    noopSaves: number;
  } {
    return { ...this.saveMetrics };
  }

  saveAll(snapshot: PersistedSnapshot): void {
    if (this.closed) return;

    type DirtySection = {
      key: string;
      digest: string;
      write: () => void;
    };

    const dirtySections: DirtySection[] = [];
    let skipped = 0;

    const consider = (key: string, serialized: string, write: () => void) => {
      const digest = this.computeDigest(serialized);
      if (this.lastSavedDigests.get(key) === digest) {
        skipped += 1;
        return;
      }
      dirtySections.push({ key, digest, write });
    };

    const setKvRaw = (k: string, serialized: string) => {
      this.db
        .prepare('INSERT INTO kv(k, v) VALUES(?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v')
        .run(k, serialized);
    };

    const cfgJson = JSON.stringify(snapshot.cfg);
    consider('kv:cfg', cfgJson, () => setKvRaw('cfg', cfgJson));

    const secretsJson = JSON.stringify(snapshot.secrets);
    consider('kv:secrets', secretsJson, () => setKvRaw('secrets', secretsJson));

    const wordsJson = JSON.stringify(snapshot.wordsReplaceText);
    consider('kv:words_replace', wordsJson, () => setKvRaw('words_replace', wordsJson));

    const jobsJson = JSON.stringify(snapshot.jobs);
    consider('kv:jobs', jobsJson, () => setKvRaw('jobs', jobsJson));

    if (snapshot.idCounters) {
      const idCountersJson = JSON.stringify(snapshot.idCounters);
      consider('kv:id_counters_v1', idCountersJson, () => setKvRaw('id_counters_v1', idCountersJson));
    }

    const instantTasksSlice = (snapshot.instantTasks || []).slice(0, 120);
    const instantJson = JSON.stringify(instantTasksSlice);
    consider('kv:instant_tasks', instantJson, () => setKvRaw('instant_tasks', instantJson));

    const subsJson = JSON.stringify(snapshot.subs);
    consider('table:subs', subsJson, () => {
      this.db.exec('DELETE FROM subs');
      const insSub = this.db.prepare(`
        INSERT INTO subs (
          id, tmdb_id, media_type, title, official, year, poster, overview,
          genres_json, region, category_override, status, state, state_detail, alias,
          include_words, exclude_words, year_strict, total_eps, aired_eps, have_eps,
          missing_eps, special_eps, extra_json, season_map_json, tmdb_episode_group_id, tmdb_episode_group_name,
          mikan_bangumi_id, mikan_bangumi_title, mikan_subgroup_ids, mikan_subgroup_names, mikan_subgroup_mode,
          tmdb_status, next_air_date, next_air_ep, last_air_date, air_cadence_days, next_poll_due_at,
          quality_ceiling, upgrade_graduated, upgrade_graduated_reason, completed_at,
          skip_rounds, miss_rounds, py, pyi, sub_source, created_at, last_poll_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      for (const s of snapshot.subs) {
        const safeTitle = (s.title || s.official || '').trim() || `TMDB #${s.tmdb_id}`;
        const safeOfficial = (s.official || s.title || '').trim() || safeTitle;
        const safeAiredEps =
          typeof s.aired_eps === 'number' && Number.isFinite(s.aired_eps) && s.aired_eps >= 0
            ? Math.floor(s.aired_eps)
            : -1;
        insSub.run(
          s.id,
          s.tmdb_id,
          s.media_type,
          safeTitle,
          safeOfficial,
          s.year || '',
          s.poster || '',
          s.overview || '',
          JSON.stringify(s.genres || []),
          s.region || '其他',
          s.category_override || '',
          s.status,
          s.state || 'tracking',
          s.state_detail || '',
          s.alias || '',
          s.include_words || '',
          s.exclude_words || '',
          s.year_strict ? 1 : 0,
          s.total_eps,
          safeAiredEps,
          s.have_eps,
          s.missing_eps,
          s.special_eps,
          JSON.stringify(s.extra_list || []),
          JSON.stringify(Array.isArray(s.season_map) ? s.season_map : []),
          s.tmdb_episode_group_id || '',
          s.tmdb_episode_group_name || '',
          s.mikan_bangumi_id || '',
          s.mikan_bangumi_title || '',
          s.mikan_subgroup_ids || '',
          s.mikan_subgroup_names || '',
          s.mikan_subgroup_mode === 'only' ? 'only' : 'prefer',
          s.tmdb_status || '',
          s.next_air_date || '',
          s.next_air_ep || '',
          s.last_air_date || '',
          Number(s.air_cadence_days || 0),
          Number(s.next_poll_due_at || 0),
          s.quality_ceiling || 'inherit',
          s.upgrade_graduated ? 1 : 0,
          s.upgrade_graduated_reason || '',
          Number(s.completed_at || 0),
          Number(s.skip_rounds || 0),
          Number(s.miss_rounds || 0),
          s.py || safeTitle.toLowerCase(),
          s.pyi || safeTitle.slice(0, 4).toLowerCase(),
          s.sub_source || 'manual',
          s.created_at,
          s.last_poll_at
        );
      }
    });

    const foundSlice = snapshot.found.slice(0, 500);
    const foundJson = JSON.stringify(foundSlice);
    consider('table:found', foundJson, () => {
      this.db.exec('DELETE FROM found');
      const insFound = this.db.prepare(`
        INSERT INTO found (
          id, sub_id, sub_title, cloud, source, url, pw, note, score,
          matched, transferred, reseek, msg, archive_path, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      for (const f of foundSlice) {
        insFound.run(
          f.id,
          f.sub_id,
          f.sub_title || '',
          f.cloud,
          f.source || '',
          f.url,
          f.pw || '',
          f.note || '',
          f.score,
          f.matched ? 1 : 0,
          f.transferred ? 1 : 0,
          f.reseek ? 1 : 0,
          f.msg || '',
          f.archive_path || '',
          f.created_at,
          f.updated_at
        );
      }
    });

    const considerJsonTable = <T extends { id: number | string }>(
      table: string,
      rows: T[],
      withTmdb = false
    ) => {
      const encoded = rows.map((row) => ({
        id: withTmdb ? String(row.id) : row.id,
        tmdbId: withTmdb ? Number((row as unknown as { tmdb_id?: number }).tmdb_id || 0) : 0,
        json: JSON.stringify(row),
      }));
      const combined = encoded.map((e) => e.json).join('\n');
      consider(`table:${table}`, combined, () => {
        this.db.exec(`DELETE FROM ${table}`);
        const stmt = withTmdb
          ? this.db.prepare(`INSERT INTO ${table} (id, tmdb_id, payload_json) VALUES (?, ?, ?)`)
          : this.db.prepare(`INSERT INTO ${table} (id, payload_json) VALUES (?, ?)`);
        for (const e of encoded) {
          if (withTmdb) {
            stmt.run(e.id, e.tmdbId, e.json);
          } else {
            stmt.run(e.id, e.json);
          }
        }
      });
    };

    const pendingSlice = snapshot.pending.slice();
    trimPendingItems(pendingSlice);
    considerJsonTable('pending', pendingSlice);
    considerJsonTable('suspects', snapshot.suspects.slice(0, 500));
    considerJsonTable('library', snapshot.library, true);
    considerJsonTable('ingested', snapshot.ingested.slice(0, 5000));
    considerJsonTable('archive_ledger', snapshot.archiveLedger.slice(0, 5000));

    const offlineSlice = (snapshot.offlineTasks || []).slice(0, 1000);
    const offlineEncoded = offlineSlice.map((row) => ({
      id: row.id,
      infoHash: String(row.info_hash || '').toLowerCase(),
      status: String(row.status || 'submitted'),
      updatedAt: Number(row.updated_at || row.created_at || 0),
      json: JSON.stringify(row),
    }));
    consider('table:offline_tasks', offlineEncoded.map((e) => e.json).join('\n'), () => {
      this.db.exec('DELETE FROM offline_tasks');
      const insOff = this.db.prepare(
        'INSERT INTO offline_tasks (id, info_hash, status, updated_at, payload_json) VALUES (?, ?, ?, ?, ?)'
      );
      for (const e of offlineEncoded) {
        insOff.run(e.id, e.infoHash, e.status, e.updatedAt, e.json);
      }
    });

    const logsSlice = snapshot.logs.slice(0, 500);
    const logsJson = JSON.stringify(logsSlice);
    consider('table:logs', logsJson, () => {
      this.db.exec('DELETE FROM logs');
      const insLog = this.db.prepare('INSERT INTO logs (id, ts, level, stage, msg) VALUES (?, ?, ?, ?, ?)');
      for (const l of logsSlice) {
        insLog.run(l.id, l.ts, l.level, l.stage, l.msg);
      }
    });

    if (dirtySections.length === 0) {
      this.saveMetrics.noopSaves += 1;
      this.saveMetrics.sectionsSkipped += skipped;
      return;
    }

    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const sec of dirtySections) {
        sec.write();
      }
      this.db.exec('COMMIT');
      // Only advance section digests AFTER the transaction commits cleanly
      for (const sec of dirtySections) {
        this.lastSavedDigests.set(sec.key, sec.digest);
      }
      this.saveMetrics.transactions += 1;
      this.saveMetrics.sectionsWritten += dirtySections.length;
      this.saveMetrics.sectionsSkipped += skipped;
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  /**
   * Low-spec 24/7 maintenance: runs a non-blocking PASSIVE WAL checkpoint and
   * SQLite query-planner optimize so WAL size and page cache stay bounded over months.
   */
  runMaintenance(): { walCheckpointed: boolean } {
    if (this.closed) return { walCheckpointed: false };
    try {
      this.db.exec('PRAGMA wal_checkpoint(PASSIVE); PRAGMA optimize;');
      return { walCheckpointed: true };
    } catch {
      return { walCheckpointed: false };
    }
  }

  /**
   * Gracefully checkpoints the WAL and closes the SQLite handle on server shutdown.
   */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    try {
      this.db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
    } catch (err) {
      // Committed data stays safe in the WAL and is replayed on next open, so shutdown proceeds,
      // but a failed checkpoint usually signals I/O or lock problems worth surfacing.
      console.warn('[CloudSub:db] 关闭前 WAL checkpoint 失败:', err);
    }
    try {
      this.db.close();
    } catch {
      // Safe to ignore: DatabaseSync.close() only throws when the handle is already closed, and the
      // `closed` guard above prevents double-close via this method. Nothing to recover at shutdown.
    }
  }

  // ==================== Persistent 115 File & SHA-1 Index ====================

  getCloud115FolderSnapshot(cid: string): { syncedAt: number; items: Cloud115IndexedFile[] } | null {
    const cleanCid = String(cid || '').trim();
    if (!cleanCid) return null;
    try {
      const folderRow = this.db
        .prepare('SELECT synced_at FROM cloud115_folders WHERE cid = ?')
        .get(cleanCid) as { synced_at: number } | undefined;
      if (!folderRow) return null;

      const rows = this.db
        .prepare('SELECT fid, cid, pick_code, name, size, sha1, updated_at FROM cloud115_files WHERE cid = ?')
        .all(cleanCid) as Array<{
        fid: string;
        cid: string;
        pick_code: string;
        name: string;
        size: number;
        sha1: string;
        updated_at: number;
      }>;

      return {
        syncedAt: Number(folderRow.synced_at || 0),
        items: rows.map((r) => ({
          fid: String(r.fid || ''),
          cid: String(r.cid || cleanCid),
          pickCode: String(r.pick_code || ''),
          name: String(r.name || ''),
          size: Number(r.size || 0),
          sha1: r.sha1 ? String(r.sha1).trim().toUpperCase() : undefined,
          updatedAt: r.updated_at ? Number(r.updated_at) : undefined,
        })),
      };
    } catch {
      return null;
    }
  }

  private normalizeCloudRelPath(relPath?: string): string {
    return String(relPath || '')
      .replace(/\\/g, '/')
      .replace(/^\/+|\/+$/g, '')
      .trim();
  }

  replaceCloud115FolderSnapshot(cid: string, items: Cloud115IndexedFile[], relPath?: string): void {
    const cleanCid = String(cid || '').trim();
    if (!cleanCid) return;
    const cleanRelPath = this.normalizeCloudRelPath(relPath);
    const now = Math.floor(Date.now() / 1000);
    try {
      this.db.exec('BEGIN IMMEDIATE');
      try {
        this.db.prepare('DELETE FROM cloud115_files WHERE cid = ?').run(cleanCid);
        const ins = this.db.prepare(`
          INSERT INTO cloud115_files (fid, cid, pick_code, name, size, sha1, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(fid) DO UPDATE SET
            cid = excluded.cid,
            pick_code = excluded.pick_code,
            name = excluded.name,
            size = excluded.size,
            sha1 = excluded.sha1,
            updated_at = excluded.updated_at
        `);
        for (const it of items) {
          const fid = String(it.fid || '').trim();
          if (!fid || !it.name) continue;
          ins.run(
            fid,
            cleanCid,
            String(it.pickCode || ''),
            String(it.name || ''),
            Number(it.size || 0),
            String(it.sha1 || '').trim().toUpperCase(),
            Number(it.updatedAt || 0)
          );
        }
        this.db
          .prepare(`
            INSERT INTO cloud115_folders (cid, synced_at, item_count, rel_path)
            VALUES (?, ?, ?, ?)
            ON CONFLICT(cid) DO UPDATE SET
              synced_at = excluded.synced_at,
              item_count = excluded.item_count,
              rel_path = CASE WHEN excluded.rel_path != '' THEN excluded.rel_path ELSE cloud115_folders.rel_path END
          `)
          .run(cleanCid, now, items.length, cleanRelPath);
        this.db.exec('COMMIT');
      } catch (err) {
        this.db.exec('ROLLBACK');
        throw err;
      }
    } catch (err) {
      // Index is a cache, so callers proceed, but a stale/missing folder snapshot must be visible.
      console.warn(`[CloudSub:db] 写入 115 目录快照失败 (cid=${cleanCid}):`, err);
    }
  }

  upsertCloud115Files(cid: string, items: Cloud115IndexedFile[], relPath?: string): void {
    const cleanCid = String(cid || '').trim();
    if (!cleanCid || items.length === 0) return;
    const cleanRelPath = this.normalizeCloudRelPath(relPath);
    const now = Math.floor(Date.now() / 1000);
    try {
      this.db.exec('BEGIN IMMEDIATE');
      try {
        const ins = this.db.prepare(`
          INSERT INTO cloud115_files (fid, cid, pick_code, name, size, sha1, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(fid) DO UPDATE SET
            cid = excluded.cid,
            pick_code = excluded.pick_code,
            name = excluded.name,
            size = excluded.size,
            sha1 = CASE WHEN excluded.sha1 != '' THEN excluded.sha1 ELSE cloud115_files.sha1 END,
            updated_at = excluded.updated_at
        `);
        for (const it of items) {
          const sha = String(it.sha1 || '').trim().toUpperCase();
          const fid =
            String(it.fid || '').trim() ||
            (sha ? `rapid:${cleanCid}:${sha}` : `rapid:${cleanCid}:${it.name}`);
          if (!it.name) continue;
          ins.run(
            fid,
            cleanCid,
            String(it.pickCode || ''),
            String(it.name || ''),
            Number(it.size || 0),
            sha,
            Number(it.updatedAt || now)
          );
        }
        const cntRow = this.db
          .prepare('SELECT COUNT(*) AS cnt FROM cloud115_files WHERE cid = ?')
          .get(cleanCid) as { cnt: number } | undefined;
        this.db
          .prepare(`
            INSERT INTO cloud115_folders (cid, synced_at, item_count, rel_path)
            VALUES (?, ?, ?, ?)
            ON CONFLICT(cid) DO UPDATE SET
              synced_at = excluded.synced_at,
              item_count = excluded.item_count,
              rel_path = CASE WHEN excluded.rel_path != '' THEN excluded.rel_path ELSE cloud115_folders.rel_path END
          `)
          .run(cleanCid, now, Number(cntRow?.cnt || 0), cleanRelPath);
        this.db.exec('COMMIT');
      } catch (err) {
        this.db.exec('ROLLBACK');
        throw err;
      }
    } catch (err) {
      // Index is a cache, so callers proceed, but missed upserts leave the SHA-1/file index stale.
      console.warn(`[CloudSub:db] 增量更新 115 文件索引失败 (cid=${cleanCid}):`, err);
    }
  }

  deleteCloud115FilesByFids(fids: string[]): void {
    const clean = [...new Set(fids.map((f) => String(f || '').trim()).filter(Boolean))];
    if (clean.length === 0) return;
    try {
      this.db.exec('BEGIN IMMEDIATE');
      try {
        const delFile = this.db.prepare('DELETE FROM cloud115_files WHERE fid = ?');
        // 115 unified ID space: an id is either a file or a folder, never both. These
        // cid-scoped statements are no-ops for file ids and clean up a folder and its
        // children for folder ids. Intentional dual semantics (G3 misdiagnosis reverted).
        const delFolderFiles = this.db.prepare('DELETE FROM cloud115_files WHERE cid = ?');
        const delFolder = this.db.prepare('DELETE FROM cloud115_folders WHERE cid = ?');
        const getCid = this.db.prepare('SELECT cid FROM cloud115_files WHERE fid = ?');
        const affectedCids = new Set<string>();
        for (const fid of clean) {
          const row = getCid.get(fid) as { cid?: string } | undefined;
          if (row?.cid) affectedCids.add(String(row.cid));
          delFile.run(fid);
          delFolderFiles.run(fid);
          delFolder.run(fid);
        }
        const cids = [...affectedCids];
        if (cids.length > 0) {
          this.db.prepare(`
            UPDATE cloud115_folders
            SET item_count = (SELECT COUNT(*) FROM cloud115_files f WHERE f.cid = cloud115_folders.cid)
            WHERE cid IN (${cids.map(() => '?').join(',')})
          `).run(...cids);
        }
        this.db.exec('COMMIT');
      } catch (err) {
        this.db.exec('ROLLBACK');
        throw err;
      }
    } catch (err) {
      // Non-fatal for the caller, but the index will keep listing files already deleted on 115.
      console.warn(`[CloudSub:db] 从 115 索引删除文件失败 (${clean.length} 个 fid):`, err);
    }
  }

  /**
   * Looks up indexed `cloud115_files` rows (with parent `cid` and folder `rel_path`) by `pick_code`.
   * Uses `idx_cloud115_files_pick_code` for O(1) indexed lookup during passive 502 verification.
   */
  findCloud115FilesByPickCodes(pickCodes: string[]): Array<{
    fid: string;
    cid: string;
    pickCode: string;
    name: string;
    size: number;
    relPath: string;
  }> {
    const cleanPcs = [...new Set(pickCodes.map((p) => String(p || '').trim()).filter(Boolean))];
    if (cleanPcs.length === 0) return [];
    const results: Array<{
      fid: string;
      cid: string;
      pickCode: string;
      name: string;
      size: number;
      relPath: string;
    }> = [];
    try {
      const stmt = this.db.prepare(`
        SELECT f.fid, f.cid, f.pick_code, f.name, f.size, COALESCE(d.rel_path, '') AS rel_path
        FROM cloud115_files f
        LEFT JOIN cloud115_folders d ON f.cid = d.cid
        WHERE f.pick_code = ?
      `);
      for (const pc of cleanPcs) {
        const rows = stmt.all(pc) as Array<{
          fid: string;
          cid: string;
          pick_code: string;
          name: string;
          size: number;
          rel_path: string;
        }>;
        for (const r of rows) {
          results.push({
            fid: String(r.fid || ''),
            cid: String(r.cid || ''),
            pickCode: String(r.pick_code || ''),
            name: String(r.name || ''),
            size: Number(r.size || 0),
            relPath: String(r.rel_path || ''),
          });
        }
      }
    } catch {
      return [];
    }
    return results;
  }

  /**
   * Deletes specific file rows from `cloud115_files` by `pick_code` (never deletes `cloud115_folders`).
   * Used by STRM hygiene / dead-link cleanup so stale DB rows do not regenerate deleted `.strm` files.
   */
  deleteCloud115FilesByPickCodes(pickCodes: string[]): number {
    return this.deleteCloud115FilesByPickCodesOrFids({ pickCodes });
  }

  /**
   * Deletes specific file rows from `cloud115_files` by `pick_code` and/or `fid`
   * without touching `cloud115_folders`. Returns total deleted row count.
   */
  deleteCloud115FilesByPickCodesOrFids(params: { pickCodes?: string[]; fids?: string[] }): number {
    const cleanPcs = [...new Set((params.pickCodes || []).map((p) => String(p || '').trim()).filter(Boolean))];
    const cleanFids = [...new Set((params.fids || []).map((f) => String(f || '').trim()).filter(Boolean))];
    if (cleanPcs.length === 0 && cleanFids.length === 0) return 0;
    let deleted = 0;
    try {
      this.db.exec('BEGIN IMMEDIATE');
      try {
        const affectedCids = new Set<string>();
        if (cleanPcs.length > 0) {
          const getCidByPc = this.db.prepare('SELECT cid FROM cloud115_files WHERE pick_code = ?');
          const delByPc = this.db.prepare('DELETE FROM cloud115_files WHERE pick_code = ?');
          for (const pc of cleanPcs) {
            const rows = getCidByPc.all(pc) as Array<{ cid?: string }>;
            for (const row of rows) {
              if (row.cid) affectedCids.add(String(row.cid));
            }
            const r = delByPc.run(pc);
            deleted += Number(r.changes || 0);
          }
        }
        if (cleanFids.length > 0) {
          const getCidByFid = this.db.prepare('SELECT cid FROM cloud115_files WHERE fid = ?');
          const delByFid = this.db.prepare('DELETE FROM cloud115_files WHERE fid = ?');
          for (const fid of cleanFids) {
            const row = getCidByFid.get(fid) as { cid?: string } | undefined;
            if (row?.cid) affectedCids.add(String(row.cid));
            const r = delByFid.run(fid);
            deleted += Number(r.changes || 0);
          }
        }
        const cids = [...affectedCids];
        if (cids.length > 0) {
          this.db.prepare(`
            UPDATE cloud115_folders
            SET item_count = (SELECT COUNT(*) FROM cloud115_files f WHERE f.cid = cloud115_folders.cid)
            WHERE cid IN (${cids.map(() => '?').join(',')})
          `).run(...cids);
        }
        this.db.exec('COMMIT');
      } catch (err) {
        this.db.exec('ROLLBACK');
        throw err;
      }
    } catch (err) {
      console.warn(
        `[CloudSub:db] 按 pick_code/fid 删除 115 索引行失败 (pc=${cleanPcs.length}, fid=${cleanFids.length}):`,
        err
      );
    }
    return deleted;
  }

  renameCloud115Files(entries: Array<{ fid: string; newName: string }>): void {
    if (entries.length === 0) return;
    const now = Math.floor(Date.now() / 1000);
    try {
      this.db.exec('BEGIN IMMEDIATE');
      try {
        const upd = this.db.prepare('UPDATE cloud115_files SET name = ?, updated_at = ? WHERE fid = ?');
        for (const e of entries) {
          const fid = String(e.fid || '').trim();
          const newName = String(e.newName || '').trim();
          if (!fid || !newName) continue;
          upd.run(newName, now, fid);
        }
        this.db.exec('COMMIT');
      } catch (err) {
        this.db.exec('ROLLBACK');
        throw err;
      }
    } catch (err) {
      // Non-fatal for the caller, but the index keeps the old names.
      console.warn(`[CloudSub:db] 更新 115 索引文件名失败 (${entries.length} 条):`, err);
    }
  }

  moveCloud115Files(fids: string[], targetCid: string): void {
    const cleanTarget = String(targetCid || '').trim();
    const cleanFids = [...new Set(fids.map((f) => String(f || '').trim()).filter(Boolean))];
    if (!cleanTarget || cleanFids.length === 0) return;
    const now = Math.floor(Date.now() / 1000);
    try {
      this.db.exec('BEGIN IMMEDIATE');
      try {
        const upd = this.db.prepare('UPDATE cloud115_files SET cid = ?, updated_at = ? WHERE fid = ?');
        for (const fid of cleanFids) {
          upd.run(cleanTarget, now, fid);
        }
        this.db.exec('COMMIT');
      } catch (err) {
        this.db.exec('ROLLBACK');
        throw err;
      }
    } catch (err) {
      // Non-fatal for the caller, but the index keeps the old parent cid.
      console.warn(`[CloudSub:db] 更新 115 索引文件所在目录失败 (target=${cleanTarget}):`, err);
    }
  }

  ensureCloud115AccountUid(uid: string): void {
    const cleanUid = String(uid || '').trim();
    if (!cleanUid) return;
    try {
      const prev = this.getKv<string>('cloud115_index_uid');
      if (prev && prev !== cleanUid) {
        this.clearCloud115Index();
      }
      if (prev !== cleanUid) {
        this.setKv('cloud115_index_uid', cleanUid);
      }
    } catch (err) {
      // Non-fatal: if clearing the old account's index failed, the uid is intentionally NOT updated,
      // so the next call retries the reset instead of serving another account's index.
      console.warn(`[CloudSub:db] 115 账号切换时重置索引失败 (uid=${cleanUid}):`, err);
    }
  }

  invalidateCloud115Folder(cid: string): void {
    const cleanCid = String(cid || '').trim();
    if (!cleanCid) return;
    try {
      this.db.exec('BEGIN IMMEDIATE');
      try {
        this.db.prepare('DELETE FROM cloud115_files WHERE cid = ?').run(cleanCid);
        this.db.prepare('DELETE FROM cloud115_folders WHERE cid = ?').run(cleanCid);
        this.db.exec('COMMIT');
      } catch (err) {
        this.db.exec('ROLLBACK');
        throw err;
      }
    } catch (err) {
      // Non-fatal for the caller, but the stale folder snapshot will keep being served.
      console.warn(`[CloudSub:db] 使 115 目录索引失效失败 (cid=${cleanCid}):`, err);
    }
  }

  clearCloud115Index(): void {
    try {
      this.db.exec('BEGIN IMMEDIATE');
      try {
        this.db.exec('DELETE FROM cloud115_files; DELETE FROM cloud115_folders;');
        this.db.exec('COMMIT');
      } catch (err) {
        this.db.exec('ROLLBACK');
        throw err;
      }
    } catch (err) {
      // Must propagate: the only caller (ensureCloud115AccountUid) records the new account uid right
      // after this; swallowing would mark the previous account's index as belonging to the new one.
      throw new Error('[CloudSub:db] 清空 115 文件索引失败', { cause: err });
    }
  }

  countCloud115IndexedFoldersWithPath(): number {
    try {
      const row = this.db
        .prepare("SELECT COUNT(*) AS cnt FROM cloud115_folders WHERE rel_path != ''")
        .get() as { cnt: number } | undefined;
      return Number(row?.cnt || 0);
    } catch {
      return 0;
    }
  }

  listCloud115FilesWithRelPath(): Array<{
    fid: string;
    cid: string;
    pickCode: string;
    name: string;
    size: number;
    sha1?: string;
    relPath: string;
  }> {
    try {
      const rows = this.db
        .prepare(`
          SELECT f.fid, f.cid, f.pick_code, f.name, f.size, f.sha1, d.rel_path
          FROM cloud115_files f
          INNER JOIN cloud115_folders d ON f.cid = d.cid
          WHERE d.rel_path != '' AND f.pick_code != ''
        `)
        .all() as Array<{
        fid: string;
        cid: string;
        pick_code: string;
        name: string;
        size: number;
        sha1: string;
        rel_path: string;
      }>;
      return rows.map((r) => ({
        fid: String(r.fid || ''),
        cid: String(r.cid || ''),
        pickCode: String(r.pick_code || ''),
        name: String(r.name || ''),
        size: Number(r.size || 0),
        sha1: r.sha1 ? String(r.sha1).trim().toUpperCase() : undefined,
        relPath: String(r.rel_path || ''),
      }));
    } catch {
      return [];
    }
  }

  getCloud115IndexStats(): { folderCount: number; pathFolderCount: number; fileCount: number; sha1Count: number } {
    try {
      const fRow = this.db.prepare('SELECT COUNT(*) AS cnt FROM cloud115_folders').get() as { cnt: number } | undefined;
      const pfRow = this.db
        .prepare("SELECT COUNT(*) AS cnt FROM cloud115_folders WHERE rel_path != ''")
        .get() as { cnt: number } | undefined;
      const fiRow = this.db.prepare('SELECT COUNT(*) AS cnt FROM cloud115_files').get() as { cnt: number } | undefined;
      const sRow = this.db
        .prepare("SELECT COUNT(DISTINCT sha1) AS cnt FROM cloud115_files WHERE sha1 != ''")
        .get() as { cnt: number } | undefined;
      return {
        folderCount: Number(fRow?.cnt || 0),
        pathFolderCount: Number(pfRow?.cnt || 0),
        fileCount: Number(fiRow?.cnt || 0),
        sha1Count: Number(sRow?.cnt || 0),
      };
    } catch {
      return { folderCount: 0, pathFolderCount: 0, fileCount: 0, sha1Count: 0 };
    }
  }

  listCloud115FolderPaths(): Array<{ cid: string; relPath: string }> {
    try {
      const rows = this.db
        .prepare("SELECT cid, rel_path FROM cloud115_folders WHERE rel_path != ''")
        .all() as Array<{ cid: string; rel_path: string }>;
      return rows
        .map((r) => ({ cid: String(r.cid || '').trim(), relPath: String(r.rel_path || '').trim() }))
        .filter((r) => Boolean(r.cid && r.relPath));
    } catch {
      return [];
    }
  }

  listCloud115FoldersForAudit(): Array<{
    cid: string;
    relPath: string;
    syncedAt: number;
    itemCount: number;
    files: Array<{ fid: string; name: string; size: number; updatedAt: number }>;
  }> {
    try {
      const folderRows = this.db
        .prepare("SELECT cid, synced_at, item_count, rel_path FROM cloud115_folders WHERE rel_path != '' ORDER BY rel_path ASC")
        .all() as Array<{ cid: string; synced_at: number; item_count: number; rel_path: string }>;
      if (folderRows.length === 0) return [];
      const fileRows = this.db
        .prepare('SELECT fid, cid, name, size, updated_at FROM cloud115_files ORDER BY cid, name ASC')
        .all() as Array<{ fid: string; cid: string; name: string; size: number; updated_at: number }>;
      const filesByCid = new Map<string, Array<{ fid: string; name: string; size: number; updatedAt: number }>>();
      for (const fr of fileRows) {
        const cid = String(fr.cid || '');
        if (!cid) continue;
        let arr = filesByCid.get(cid);
        if (!arr) {
          arr = [];
          filesByCid.set(cid, arr);
        }
        arr.push({
          fid: String(fr.fid || ''),
          name: String(fr.name || ''),
          size: Number(fr.size || 0),
          updatedAt: Number(fr.updated_at || 0),
        });
      }
      return folderRows.map((d) => ({
        cid: String(d.cid || ''),
        relPath: String(d.rel_path || ''),
        syncedAt: Number(d.synced_at || 0),
        itemCount: Number(d.item_count || 0),
        files: filesByCid.get(String(d.cid || '')) || [],
      }));
    } catch {
      return [];
    }
  }

  getAuditWatermarks(): Map<
    string,
    {
      entityKey: string;
      entityType: string;
      fingerprint: string;
      status: string;
      ignored: boolean;
      ignoredFp: string;
      checkedAt: number;
      aiCheckedAt: number;
    }
  > {
    const out = new Map<
      string,
      {
        entityKey: string;
        entityType: string;
        fingerprint: string;
        status: string;
        ignored: boolean;
        ignoredFp: string;
        checkedAt: number;
        aiCheckedAt: number;
      }
    >();
    try {
      const rows = this.db
        .prepare(
          'SELECT entity_key, entity_type, fingerprint, status, ignored, ignored_fp, checked_at, ai_checked_at FROM audit_watermarks'
        )
        .all() as Array<{
        entity_key: string;
        entity_type: string;
        fingerprint: string;
        status: string;
        ignored: number;
        ignored_fp: string;
        checked_at: number;
        ai_checked_at: number;
      }>;
      for (const r of rows) {
        out.set(String(r.entity_key), {
          entityKey: String(r.entity_key),
          entityType: String(r.entity_type || 'cloud115_dir'),
          fingerprint: String(r.fingerprint || ''),
          status: String(r.status || 'ok'),
          ignored: Boolean(r.ignored),
          ignoredFp: String(r.ignored_fp || ''),
          checkedAt: Number(r.checked_at || 0),
          aiCheckedAt: Number(r.ai_checked_at || 0),
        });
      }
    } catch (err) {
      // Returning an empty map keeps audits running, but every entity would be re-checked from scratch.
      console.warn('[CloudSub:db] 读取审计水位失败:', err);
    }
    return out;
  }

  upsertAuditWatermarks(
    rows: Array<{
      entityKey: string;
      entityType: string;
      fingerprint: string;
      status: string;
      checkedAt: number;
      aiCheckedAt?: number;
    }>
  ): void {
    if (rows.length === 0) return;
    try {
      this.db.exec('BEGIN IMMEDIATE');
      try {
        const stmt = this.db.prepare(`
          INSERT INTO audit_watermarks (entity_key, entity_type, fingerprint, status, checked_at, ai_checked_at)
          VALUES (?, ?, ?, ?, ?, ?)
          ON CONFLICT(entity_key) DO UPDATE SET
            entity_type = excluded.entity_type,
            fingerprint = excluded.fingerprint,
            status = excluded.status,
            checked_at = excluded.checked_at,
            ai_checked_at = CASE WHEN excluded.ai_checked_at > 0 THEN excluded.ai_checked_at ELSE audit_watermarks.ai_checked_at END,
            ignored = CASE WHEN audit_watermarks.ignored = 1 AND audit_watermarks.ignored_fp = excluded.fingerprint THEN 1 ELSE 0 END
        `);
        for (const r of rows) {
          stmt.run(
            r.entityKey,
            r.entityType,
            r.fingerprint,
            r.status,
            r.checkedAt,
            r.aiCheckedAt || 0
          );
        }
        this.db.exec('COMMIT');
      } catch (err) {
        this.db.exec('ROLLBACK');
        throw err;
      }
    } catch (err) {
      // Non-fatal, but lost watermarks cause redundant re-audits next round.
      console.warn(`[CloudSub:db] 写入审计水位失败 (${rows.length} 条):`, err);
    }
  }

  setAuditWatermarkIgnored(entityKey: string, ignored: boolean, fingerprint: string): void {
    try {
      this.db
        .prepare(`
          INSERT INTO audit_watermarks (entity_key, entity_type, fingerprint, status, ignored, ignored_fp, checked_at, ai_checked_at)
          VALUES (?, 'cloud115_dir', ?, ?, ?, ?, ?, 0)
          ON CONFLICT(entity_key) DO UPDATE SET
            ignored = excluded.ignored,
            ignored_fp = excluded.ignored_fp
        `)
        .run(
          entityKey,
          fingerprint,
          ignored ? 'ignored' : 'open',
          ignored ? 1 : 0,
          ignored ? fingerprint : '',
          Math.floor(Date.now() / 1000)
        );
    } catch (err) {
      // User-initiated ignore/unignore silently not persisting would resurface or hide findings.
      console.warn(`[CloudSub:db] 更新审计忽略状态失败 (${entityKey}):`, err);
    }
  }

  clearAuditWatermarks(): void {
    try {
      this.db.exec('DELETE FROM audit_watermarks; DELETE FROM audit_findings;');
    } catch (err) {
      // Non-fatal, but old audit state would survive a requested reset.
      console.warn('[CloudSub:db] 清空审计水位与审计结果失败:', err);
    }
  }

  getAuditWatermarkStats(): { total: number; ignored: number } {
    try {
      const t = this.db.prepare('SELECT COUNT(*) AS cnt FROM audit_watermarks').get() as { cnt: number } | undefined;
      const i = this.db
        .prepare('SELECT COUNT(*) AS cnt FROM audit_watermarks WHERE ignored = 1')
        .get() as { cnt: number } | undefined;
      return { total: Number(t?.cnt || 0), ignored: Number(i?.cnt || 0) };
    } catch {
      return { total: 0, ignored: 0 };
    }
  }

  listAuditFindings<T>(): T[] {
    try {
      const rows = this.db
        .prepare('SELECT payload_json FROM audit_findings ORDER BY updated_at DESC')
        .all() as Array<{ payload_json: string }>;
      const out: T[] = [];
      for (const r of rows) {
        try {
          out.push(JSON.parse(r.payload_json) as T);
        } catch {
          // Safe to skip: audit findings are derived data regenerated by the next audit run
          // (INSERT OR REPLACE by id), so a corrupt row only hides one stale finding until then.
        }
      }
      return out;
    } catch {
      return [];
    }
  }

  replaceAuditFindingsForEntities<T extends { id: string; entityKey: string; status: string; severity: string; updatedAt: number }>(
    entityKeys: string[],
    findings: T[]
  ): void {
    try {
      this.db.exec('BEGIN IMMEDIATE');
      try {
        const delStmt = this.db.prepare(
          "DELETE FROM audit_findings WHERE entity_key = ? AND status != 'ignored'"
        );
        for (const k of entityKeys) {
          delStmt.run(k);
        }
        const insStmt = this.db.prepare(`
          INSERT OR REPLACE INTO audit_findings (id, entity_key, status, severity, updated_at, payload_json)
          VALUES (?, ?, ?, ?, ?, ?)
        `);
        for (const f of findings) {
          insStmt.run(f.id, f.entityKey, f.status, f.severity, f.updatedAt, JSON.stringify(f));
        }
        this.db.exec('COMMIT');
      } catch (err) {
        this.db.exec('ROLLBACK');
        throw err;
      }
    } catch (err) {
      // Non-fatal, but this round's audit results are lost.
      console.warn(`[CloudSub:db] 写入审计结果失败 (${entityKeys.length} 个实体):`, err);
    }
  }

  upsertAuditFinding<T extends { id: string; entityKey: string; status: string; severity: string; updatedAt: number }>(
    finding: T
  ): void {
    try {
      this.db
        .prepare(`
          INSERT OR REPLACE INTO audit_findings (id, entity_key, status, severity, updated_at, payload_json)
          VALUES (?, ?, ?, ?, ?, ?)
        `)
        .run(
          finding.id,
          finding.entityKey,
          finding.status,
          finding.severity,
          finding.updatedAt,
          JSON.stringify(finding)
        );
    } catch (err) {
      // Non-fatal, but the finding update (e.g. status change) is lost.
      console.warn(`[CloudSub:db] 写入单条审计结果失败 (${finding.id}):`, err);
    }
  }

  deleteAuditFindingsNotInKeys(validEntityKeys: Set<string>): void {
    try {
      const rows = this.db
        .prepare('SELECT id, entity_key FROM audit_findings')
        .all() as Array<{ id: string; entity_key: string }>;
      const toDel = rows.filter((r) => !validEntityKeys.has(String(r.entity_key)));
      if (toDel.length === 0) return;
      this.db.exec('BEGIN IMMEDIATE');
      try {
        const del = this.db.prepare('DELETE FROM audit_findings WHERE id = ?');
        for (const r of toDel) del.run(r.id);
        this.db.exec('COMMIT');
      } catch (err) {
        this.db.exec('ROLLBACK');
        throw err;
      }
    } catch (err) {
      // Non-fatal, but findings for removed entities will linger.
      console.warn('[CloudSub:db] 清理失效审计结果失败:', err);
    }
  }

  /**
   * Clears non-ignored audit findings and invalidates non-ignored watermarks for entities
   * that were successfully rectified (either cloud_115 or local_strm), so UI queued/open
   * entries clear immediately and the next incremental audit re-verifies them freshly.
   */
  clearAuditFindingsByRectifyTargets(params: {
    findingIds?: Iterable<string>;
    entityKeys?: Iterable<string>;
    normalizedShowPaths?: Set<string>;
    normalizeFindingPath?: (rawPath: string) => string;
  }): {
    deletedFindings: number;
    clearedWatermarks: number;
    matchedFindingIds: string[];
    clearedEntityKeys: string[];
  } {
    const findingIdSet = new Set<string>();
    if (params.findingIds) {
      for (const id of params.findingIds) {
        const clean = String(id || '').trim();
        if (clean) findingIdSet.add(clean);
      }
    }
    const entityKeySet = new Set<string>();
    if (params.entityKeys) {
      for (const ek of params.entityKeys) {
        const clean = String(ek || '').trim();
        if (clean) entityKeySet.add(clean);
      }
    }
    const pathSet = params.normalizedShowPaths;
    const hasPaths = Boolean(pathSet && pathSet.size > 0 && params.normalizeFindingPath);

    if (findingIdSet.size === 0 && entityKeySet.size === 0 && !hasPaths) {
      return { deletedFindings: 0, clearedWatermarks: 0, matchedFindingIds: [], clearedEntityKeys: [] };
    }

    try {
      const rows = this.db
        .prepare("SELECT id, entity_key, payload_json FROM audit_findings WHERE status != 'ignored'")
        .all() as Array<{ id: string; entity_key: string; payload_json: string }>;

      const matchedFindingIds: string[] = [];
      const watermarksToClear = new Set<string>(entityKeySet);

      for (const r of rows) {
        const id = String(r.id || '');
        const ek = String(r.entity_key || '');
        let matched = findingIdSet.has(id) || entityKeySet.has(ek);
        if (!matched && hasPaths && params.normalizeFindingPath) {
          try {
            const payload = JSON.parse(r.payload_json) as { currentPath?: string };
            if (payload && typeof payload.currentPath === 'string') {
              const norm = params.normalizeFindingPath(payload.currentPath);
              if (norm && pathSet!.has(norm)) {
                matched = true;
              }
            }
          } catch {
            // Skip malformed JSON rows; they will be cleaned on next audit run.
          }
        }
        if (matched) {
          if (id) matchedFindingIds.push(id);
          if (ek) watermarksToClear.add(ek);
        }
      }

      if (matchedFindingIds.length === 0 && watermarksToClear.size === 0) {
        return { deletedFindings: 0, clearedWatermarks: 0, matchedFindingIds: [], clearedEntityKeys: [] };
      }

      let deletedFindings = 0;
      let clearedWatermarks = 0;
      const clearedEntityKeys: string[] = [];

      this.db.exec('BEGIN IMMEDIATE');
      try {
        if (matchedFindingIds.length > 0) {
          const delFinding = this.db.prepare(
            "DELETE FROM audit_findings WHERE id = ? AND status != 'ignored'"
          );
          for (const id of matchedFindingIds) {
            const res = delFinding.run(id);
            deletedFindings += Number(res.changes || 0);
          }
        }
        if (watermarksToClear.size > 0) {
          const delWatermark = this.db.prepare(
            'DELETE FROM audit_watermarks WHERE entity_key = ? AND ignored = 0'
          );
          for (const ek of watermarksToClear) {
            const res = delWatermark.run(ek);
            const changed = Number(res.changes || 0);
            if (changed > 0) {
              clearedWatermarks += changed;
              clearedEntityKeys.push(ek);
            }
          }
        }
        this.db.exec('COMMIT');
      } catch (err) {
        this.db.exec('ROLLBACK');
        throw err;
      }

      return { deletedFindings, clearedWatermarks, matchedFindingIds, clearedEntityKeys };
    } catch (err) {
      // Non-fatal: rectify already succeeded on disk/cloud; audit findings can still be refreshed by re-running audit.
      console.warn('[CloudSub:db] 清理已矫正审计异常与水位失败:', err);
      return { deletedFindings: 0, clearedWatermarks: 0, matchedFindingIds: [], clearedEntityKeys: [] };
    }
  }

  // =========================================================================
  // B1: Episode Schedule Cache (episode_schedule_cache)
  // =========================================================================

  upsertEpisodeScheduleRows(
    tmdbId: number,
    mediaType: MediaType,
    seasonNumber: number,
    rows: Array<{
      episode_number: number;
      air_date: string;
      title?: string;
      still_path?: string;
    }>,
    updatedAt = Math.floor(Date.now() / 1000)
  ): void {
    if (this.closed || !tmdbId || tmdbId <= 0) return;
    try {
      this.db.exec('BEGIN IMMEDIATE');
      try {
        this.db
          .prepare(
            'DELETE FROM episode_schedule_cache WHERE tmdb_id = ? AND media_type = ? AND season_number = ?'
          )
          .run(tmdbId, mediaType, seasonNumber);
        const ins = this.db.prepare(`
          INSERT INTO episode_schedule_cache (
            tmdb_id, media_type, season_number, episode_number, air_date, title, still_path, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(tmdb_id, media_type, season_number, episode_number) DO UPDATE SET
            air_date = excluded.air_date,
            title = excluded.title,
            still_path = excluded.still_path,
            updated_at = excluded.updated_at
        `);
        for (const row of rows) {
          if (!row.air_date) continue;
          ins.run(
            tmdbId,
            mediaType,
            seasonNumber,
            Math.floor(Number(row.episode_number || 0)),
            String(row.air_date || '').trim(),
            String(row.title || '').trim(),
            String(row.still_path || '').trim(),
            updatedAt
          );
        }
        this.db.exec('COMMIT');
      } catch (err) {
        this.db.exec('ROLLBACK');
        throw err;
      }
    } catch (err) {
      console.warn(`[CloudSub:db] 写入 episode_schedule_cache 失败 (tmdb=${tmdbId}):`, err);
    }
  }

  replaceAllEpisodeScheduleForShow(
    tmdbId: number,
    mediaType: MediaType,
    rows: Array<{
      season_number: number;
      episode_number: number;
      air_date: string;
      title?: string;
      still_path?: string;
    }>,
    updatedAt = Math.floor(Date.now() / 1000)
  ): void {
    if (this.closed || !tmdbId || tmdbId <= 0) return;
    try {
      this.db.exec('BEGIN IMMEDIATE');
      try {
        this.db
          .prepare('DELETE FROM episode_schedule_cache WHERE tmdb_id = ? AND media_type = ?')
          .run(tmdbId, mediaType);
        const ins = this.db.prepare(`
          INSERT INTO episode_schedule_cache (
            tmdb_id, media_type, season_number, episode_number, air_date, title, still_path, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(tmdb_id, media_type, season_number, episode_number) DO UPDATE SET
            air_date = excluded.air_date,
            title = excluded.title,
            still_path = excluded.still_path,
            updated_at = excluded.updated_at
        `);
        for (const row of rows) {
          if (!row.air_date) continue;
          ins.run(
            tmdbId,
            mediaType,
            Math.floor(Number(row.season_number || 0)),
            Math.floor(Number(row.episode_number || 0)),
            String(row.air_date || '').trim(),
            String(row.title || '').trim(),
            String(row.still_path || '').trim(),
            updatedAt
          );
        }
        this.db.exec('COMMIT');
      } catch (err) {
        this.db.exec('ROLLBACK');
        throw err;
      }
    } catch (err) {
      console.warn(`[CloudSub:db] 替换 episode_schedule_cache 失败 (tmdb=${tmdbId}):`, err);
    }
  }

  getEpisodeScheduleUpdatedAt(tmdbId: number, mediaType: MediaType, seasonNumber?: number): number {
    if (this.closed || !tmdbId || tmdbId <= 0) return 0;
    try {
      const row =
        typeof seasonNumber === 'number'
          ? (this.db
              .prepare(
                'SELECT MAX(updated_at) AS ts FROM episode_schedule_cache WHERE tmdb_id = ? AND media_type = ? AND season_number = ?'
              )
              .get(tmdbId, mediaType, seasonNumber) as { ts: number | null } | undefined)
          : (this.db
              .prepare(
                'SELECT MAX(updated_at) AS ts FROM episode_schedule_cache WHERE tmdb_id = ? AND media_type = ?'
              )
              .get(tmdbId, mediaType) as { ts: number | null } | undefined);
      return Number(row?.ts || 0);
    } catch {
      return 0;
    }
  }

  getEpisodeScheduleUpdatedAtMap(): {
    bySeason: Map<string, number>;
    byShow: Map<string, number>;
  } {
    const bySeason = new Map<string, number>();
    const byShow = new Map<string, number>();
    if (this.closed) return { bySeason, byShow };
    try {
      const rows = this.db
        .prepare(
          `SELECT tmdb_id, media_type, season_number, MAX(updated_at) AS ts
           FROM episode_schedule_cache
           GROUP BY tmdb_id, media_type, season_number`
        )
        .all() as Array<{
        tmdb_id: number;
        media_type: string;
        season_number: number;
        ts: number | null;
      }>;
      for (const r of rows) {
        const tmdbId = Number(r.tmdb_id || 0);
        const ts = Number(r.ts || 0);
        if (!tmdbId || ts <= 0) continue;
        const mt: MediaType = r.media_type === 'movie' ? 'movie' : 'tv';
        const sn = Math.floor(Number(r.season_number || 0));
        bySeason.set(`${mt}:${tmdbId}:${sn}`, ts);
        const showKey = `${mt}:${tmdbId}`;
        const prev = byShow.get(showKey) || 0;
        if (ts > prev) byShow.set(showKey, ts);
      }
    } catch (err) {
      console.warn('[CloudSub:db] 读取 episode_schedule_cache 更新时间索引失败:', err);
    }
    return { bySeason, byShow };
  }

  listEpisodeScheduleRows(params?: {
    tmdbId?: number;
    mediaType?: MediaType;
    seasonNumber?: number;
    fromYmd?: string;
    toYmd?: string;
  }): EpisodeScheduleCacheRow[] {
    if (this.closed) return [];
    const clauses: string[] = [];
    const values: Array<string | number> = [];
    if (params?.tmdbId && params.tmdbId > 0) {
      clauses.push('tmdb_id = ?');
      values.push(params.tmdbId);
    }
    if (params?.mediaType) {
      clauses.push('media_type = ?');
      values.push(params.mediaType);
    }
    if (typeof params?.seasonNumber === 'number' && Number.isFinite(params.seasonNumber)) {
      clauses.push('season_number = ?');
      values.push(Math.floor(params.seasonNumber));
    }
    if (params?.fromYmd) {
      clauses.push('air_date >= ?');
      values.push(params.fromYmd);
    }
    if (params?.toYmd) {
      clauses.push('air_date <= ?');
      values.push(params.toYmd);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    try {
      const rows = this.db
        .prepare(
          `SELECT tmdb_id, media_type, season_number, episode_number, air_date, title, still_path, updated_at
           FROM episode_schedule_cache ${where}
           ORDER BY air_date ASC, tmdb_id ASC, season_number ASC, episode_number ASC`
        )
        .all(...values) as Array<Record<string, unknown>>;
      return rows.map((r) => ({
        tmdb_id: Number(r.tmdb_id || 0),
        media_type: r.media_type === 'movie' ? 'movie' : 'tv',
        season_number: Number(r.season_number || 0),
        episode_number: Number(r.episode_number || 0),
        air_date: String(r.air_date || ''),
        title: String(r.title || ''),
        still_path: String(r.still_path || ''),
        updated_at: Number(r.updated_at || 0),
      }));
    } catch (err) {
      console.warn('[CloudSub:db] 读取 episode_schedule_cache 失败:', err);
      return [];
    }
  }

  pruneOldEpisodeScheduleRows(olderThanYmd: string): number {
    if (this.closed || !olderThanYmd) return 0;
    try {
      const res = this.db
        .prepare(
          "DELETE FROM episode_schedule_cache WHERE air_date != '' AND air_date < ? AND NOT (media_type = 'tv' AND season_number = 0)"
        )
        .run(olderThanYmd);
      return Number(res.changes || 0);
    } catch {
      return 0;
    }
  }

  upsertDeadMagnetHash(rec: DeadMagnetRecord): void {
    if (this.closed) return;
    const hash = String(rec.info_hash || '').trim().toLowerCase();
    if (!hash) return;
    try {
      this.db
        .prepare(
          `INSERT INTO dead_magnet_hashes (info_hash, reason, sub_id, note, created_at, expires_at)
           VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT(info_hash) DO UPDATE SET
             reason = excluded.reason,
             sub_id = excluded.sub_id,
             note = excluded.note,
             created_at = excluded.created_at,
             expires_at = excluded.expires_at`
        )
        .run(
          hash,
          String(rec.reason || '').slice(0, 300),
          Math.floor(Number(rec.sub_id || 0)),
          String(rec.note || '').slice(0, 500),
          Math.floor(Number(rec.created_at || 0)),
          Math.floor(Number(rec.expires_at || 0))
        );
    } catch (err) {
      console.warn(`[CloudSub:db] 写入 dead_magnet_hashes 失败 (${hash.slice(0, 12)}):`, err);
    }
  }

  removeDeadMagnetHash(infoHash: string): boolean {
    if (this.closed) return false;
    const hash = String(infoHash || '').trim().toLowerCase();
    if (!hash) return false;
    try {
      const res = this.db.prepare('DELETE FROM dead_magnet_hashes WHERE info_hash = ?').run(hash);
      return Number(res.changes || 0) > 0;
    } catch {
      return false;
    }
  }

  getDeadMagnetHash(infoHash: string, nowEpochSec = Math.floor(Date.now() / 1000)): DeadMagnetRecord | null {
    if (this.closed) return null;
    const hash = String(infoHash || '').trim().toLowerCase();
    if (!hash) return null;
    try {
      const row = this.db
        .prepare(
          `SELECT info_hash, reason, sub_id, note, created_at, expires_at
           FROM dead_magnet_hashes
           WHERE info_hash = ? AND (expires_at = 0 OR expires_at > ?)`
        )
        .get(hash, nowEpochSec) as Record<string, unknown> | undefined;
      if (!row) return null;
      return {
        info_hash: String(row.info_hash || ''),
        reason: String(row.reason || ''),
        sub_id: Number(row.sub_id || 0),
        note: String(row.note || ''),
        created_at: Number(row.created_at || 0),
        expires_at: Number(row.expires_at || 0),
      };
    } catch {
      return null;
    }
  }

  getActiveDeadMagnetHashes(nowEpochSec = Math.floor(Date.now() / 1000)): Set<string> {
    const out = new Set<string>();
    if (this.closed) return out;
    try {
      const rows = this.db
        .prepare(
          `SELECT info_hash FROM dead_magnet_hashes WHERE expires_at = 0 OR expires_at > ?`
        )
        .all(nowEpochSec) as Array<{ info_hash: string }>;
      for (const r of rows) {
        const h = String(r.info_hash || '').trim().toLowerCase();
        if (h) out.add(h);
      }
    } catch (err) {
      console.warn('[CloudSub:db] 读取 dead_magnet_hashes 失败:', err);
    }
    return out;
  }

  listDeadMagnetHashes(opts?: {
    includeExpired?: boolean;
    nowEpochSec?: number;
    limit?: number;
  }): DeadMagnetRecord[] {
    if (this.closed) return [];
    const now = opts?.nowEpochSec ?? Math.floor(Date.now() / 1000);
    const limit = Math.max(1, Math.min(2000, Math.floor(opts?.limit ?? 500)));
    try {
      const sql = opts?.includeExpired
        ? `SELECT info_hash, reason, sub_id, note, created_at, expires_at
           FROM dead_magnet_hashes ORDER BY created_at DESC LIMIT ?`
        : `SELECT info_hash, reason, sub_id, note, created_at, expires_at
           FROM dead_magnet_hashes WHERE expires_at = 0 OR expires_at > ? ORDER BY created_at DESC LIMIT ?`;
      const rows = (
        opts?.includeExpired
          ? this.db.prepare(sql).all(limit)
          : this.db.prepare(sql).all(now, limit)
      ) as Array<Record<string, unknown>>;
      return rows.map((r) => ({
        info_hash: String(r.info_hash || ''),
        reason: String(r.reason || ''),
        sub_id: Number(r.sub_id || 0),
        note: String(r.note || ''),
        created_at: Number(r.created_at || 0),
        expires_at: Number(r.expires_at || 0),
      }));
    } catch {
      return [];
    }
  }

  pruneExpiredDeadMagnetHashes(nowEpochSec = Math.floor(Date.now() / 1000)): number {
    if (this.closed) return 0;
    try {
      const res = this.db
        .prepare('DELETE FROM dead_magnet_hashes WHERE expires_at > 0 AND expires_at <= ?')
        .run(nowEpochSec);
      return Number(res.changes || 0);
    } catch {
      return 0;
    }
  }
}
