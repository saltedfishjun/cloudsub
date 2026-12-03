import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type {
  ArchiveLedgerEntry,
  FoundRecord,
  IngestedItem,
  InstantIngestTask,
  JobStatusItem,
  LibraryItem,
  LogEntry,
  PendingItem,
  Subscription,
  SuspectItem,
} from '../types/cloudsub.ts';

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
  logs: LogEntry[];
  jobs: JobStatusItem[];
}

export class CloudSubDatabase {
  readonly dbPath: string;
  private db: DatabaseSync;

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
        region TEXT NOT NULL DEFAULT '华语',
        category_override TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'active',
        state TEXT NOT NULL DEFAULT 'tracking',
        state_detail TEXT NOT NULL DEFAULT '',
        alias TEXT NOT NULL DEFAULT '',
        include_words TEXT NOT NULL DEFAULT '',
        exclude_words TEXT NOT NULL DEFAULT '',
        year_strict INTEGER NOT NULL DEFAULT 0,
        total_eps INTEGER NOT NULL DEFAULT 1,
        have_eps INTEGER NOT NULL DEFAULT 0,
        missing_eps INTEGER NOT NULL DEFAULT 1,
        special_eps INTEGER NOT NULL DEFAULT 0,
        extra_json TEXT NOT NULL DEFAULT '[]',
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

      CREATE TABLE IF NOT EXISTS logs (
        id INTEGER PRIMARY KEY,
        ts INTEGER NOT NULL,
        level TEXT NOT NULL,
        stage TEXT NOT NULL,
        msg TEXT NOT NULL
      );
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
      ['region', "TEXT NOT NULL DEFAULT '华语'"],
      ['category_override', "TEXT NOT NULL DEFAULT ''"],
      ['status', "TEXT NOT NULL DEFAULT 'active'"],
      ['state', "TEXT NOT NULL DEFAULT 'tracking'"],
      ['state_detail', "TEXT NOT NULL DEFAULT ''"],
      ['alias', "TEXT NOT NULL DEFAULT ''"],
      ['include_words', "TEXT NOT NULL DEFAULT ''"],
      ['exclude_words', "TEXT NOT NULL DEFAULT ''"],
      ['year_strict', 'INTEGER NOT NULL DEFAULT 0'],
      ['total_eps', 'INTEGER NOT NULL DEFAULT 1'],
      ['have_eps', 'INTEGER NOT NULL DEFAULT 0'],
      ['missing_eps', 'INTEGER NOT NULL DEFAULT 1'],
      ['special_eps', 'INTEGER NOT NULL DEFAULT 0'],
      ['extra_json', "TEXT NOT NULL DEFAULT '[]'"],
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
        } catch {
          // Ignore if column already exists
        }
      }
    }

    const existingFoundCols = new Set(
      (this.db.prepare('PRAGMA table_info(found)').all() as Array<{ name: string }>).map((r) => r.name)
    );
    const foundMigrations: Array<[string, string]> = [
      ['sub_title', "TEXT NOT NULL DEFAULT ''"],
      ['archive_path', "TEXT NOT NULL DEFAULT ''"],
      ['created_at', 'INTEGER NOT NULL DEFAULT 0'],
      ['updated_at', 'INTEGER NOT NULL DEFAULT 0'],
    ];
    for (const [col, def] of foundMigrations) {
      if (!existingFoundCols.has(col)) {
        try {
          this.db.exec(`ALTER TABLE found ADD COLUMN ${col} ${def}`);
        } catch {
          // Ignore if column already exists
        }
      }
    }

    try {
      this.db.exec("UPDATE subs SET official = title WHERE official IS NULL OR official = ''");
    } catch {
      // Safe fallback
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
  }

  hasInitialized(): boolean {
    if (this.getKv<boolean>('initialized_v2') === true) return true;
    try {
      const row = this.db.prepare('SELECT COUNT(*) AS cnt FROM subs').get() as { cnt: number } | undefined;
      if ((row?.cnt || 0) > 0) {
        this.markInitialized();
        return true;
      }
    } catch {
      // Ignore if table not ready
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

    const subRows = this.db.prepare('SELECT * FROM subs ORDER BY created_at DESC, id DESC').all() as Array<
      Record<string, unknown>
    >;
    const subs: Subscription[] = subRows.map((r) => {
      const title = String(r.title || r.official || '').trim() || `TMDB #${r.tmdb_id}`;
      const official = String(r.official || r.title || '').trim() || title;
      let genres: string[] = [];
      let extraList: string[] = [];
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
        region: (String(r.region || '华语') as Subscription['region']) || '华语',
        category_override: (String(r.category_override || '') as Subscription['category_override']) || '',
        status: (String(r.status || 'active') as Subscription['status']) || 'active',
        state: String(r.state || 'tracking'),
        state_detail: String(r.state_detail || '追更中'),
        alias: String(r.alias || ''),
        include_words: String(r.include_words || ''),
        exclude_words: String(r.exclude_words || ''),
        year_strict: Boolean(r.year_strict),
        total_eps: Number(r.total_eps || 1),
        have_eps: Number(r.have_eps || 0),
        missing_eps: Number(r.missing_eps || 0),
        special_eps: Number(r.special_eps || 0),
        extra_list: Array.isArray(extraList) ? extraList : [],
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
    const found: FoundRecord[] = foundRows.map((r) => ({
      id: Number(r.id || 0),
      sub_id: Number(r.sub_id || 0),
      sub_title: String(r.sub_title || ''),
      cloud: r.cloud === 'aliyun' ? 'aliyun' : '115',
      url: String(r.url || ''),
      pw: String(r.pw || ''),
      note: String(r.note || ''),
      score: Number(r.score || 0),
      matched: Boolean(r.matched),
      transferred: Boolean(r.transferred),
      msg: String(r.msg || ''),
      archive_path: String(r.archive_path || '') || undefined,
      created_at: Number(r.created_at || 0),
      updated_at: Number(r.updated_at || r.created_at || 0),
    }));

    const parseJsonRows = <T>(table: string, orderBy: string): T[] => {
      const rows = this.db.prepare(`SELECT payload_json FROM ${table} ORDER BY ${orderBy}`).all() as Array<{
        payload_json: string;
      }>;
      const out: T[] = [];
      for (const r of rows) {
        try {
          out.push(JSON.parse(r.payload_json) as T);
        } catch {
          // Skip malformed rows
        }
      }
      return out;
    };

    const pending = parseJsonRows<PendingItem>('pending', 'id DESC');
    const suspects = parseJsonRows<SuspectItem>('suspects', 'id DESC');
    const library = parseJsonRows<LibraryItem>('library', 'rowid ASC');
    const ingested = parseJsonRows<IngestedItem>('ingested', 'id DESC');
    const archiveLedger = parseJsonRows<ArchiveLedgerEntry>('archive_ledger', 'id DESC');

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
      logs,
    };
  }

  saveAll(snapshot: PersistedSnapshot): void {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.setKv('cfg', snapshot.cfg);
      this.setKv('secrets', snapshot.secrets);
      this.setKv('words_replace', snapshot.wordsReplaceText);
      this.setKv('jobs', snapshot.jobs);
      this.setKv('instant_tasks', (snapshot.instantTasks || []).slice(0, 120));

      this.db.exec('DELETE FROM subs');
      const insSub = this.db.prepare(`
        INSERT INTO subs (
          id, tmdb_id, media_type, title, official, year, poster, overview,
          genres_json, region, category_override, status, state, state_detail, alias,
          include_words, exclude_words, year_strict, total_eps, have_eps,
          missing_eps, special_eps, extra_json, py, pyi, sub_source, created_at, last_poll_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      for (const s of snapshot.subs) {
        const safeTitle = (s.title || s.official || '').trim() || `TMDB #${s.tmdb_id}`;
        const safeOfficial = (s.official || s.title || '').trim() || safeTitle;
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
          s.region || '华语',
          s.category_override || '',
          s.status,
          s.state || 'tracking',
          s.state_detail || '',
          s.alias || '',
          s.include_words || '',
          s.exclude_words || '',
          s.year_strict ? 1 : 0,
          s.total_eps,
          s.have_eps,
          s.missing_eps,
          s.special_eps,
          JSON.stringify(s.extra_list || []),
          s.py || safeTitle.toLowerCase(),
          s.pyi || safeTitle.slice(0, 4).toLowerCase(),
          s.sub_source || 'manual',
          s.created_at,
          s.last_poll_at
        );
      }

      this.db.exec('DELETE FROM found');
      const insFound = this.db.prepare(`
        INSERT INTO found (
          id, sub_id, sub_title, cloud, url, pw, note, score,
          matched, transferred, msg, archive_path, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      for (const f of snapshot.found.slice(0, 500)) {
        insFound.run(
          f.id,
          f.sub_id,
          f.sub_title || '',
          f.cloud,
          f.url,
          f.pw || '',
          f.note || '',
          f.score,
          f.matched ? 1 : 0,
          f.transferred ? 1 : 0,
          f.msg || '',
          f.archive_path || '',
          f.created_at,
          f.updated_at
        );
      }

      const replaceJsonTable = <T extends { id: number | string }>(
        table: string,
        rows: T[],
        withTmdb = false
      ) => {
        this.db.exec(`DELETE FROM ${table}`);
        const stmt = withTmdb
          ? this.db.prepare(`INSERT INTO ${table} (id, tmdb_id, payload_json) VALUES (?, ?, ?)`)
          : this.db.prepare(`INSERT INTO ${table} (id, payload_json) VALUES (?, ?)`);
        for (const row of rows) {
          if (withTmdb) {
            stmt.run(String(row.id), Number((row as unknown as { tmdb_id?: number }).tmdb_id || 0), JSON.stringify(row));
          } else {
            stmt.run(row.id, JSON.stringify(row));
          }
        }
      };

      replaceJsonTable('pending', snapshot.pending.slice(0, 300));
      replaceJsonTable('suspects', snapshot.suspects.slice(0, 200));
      replaceJsonTable('library', snapshot.library, true);
      replaceJsonTable('ingested', snapshot.ingested.slice(0, 500));
      replaceJsonTable('archive_ledger', snapshot.archiveLedger.slice(0, 500));

      this.db.exec('DELETE FROM logs');
      const insLog = this.db.prepare('INSERT INTO logs (id, ts, level, stage, msg) VALUES (?, ?, ?, ?, ?)');
      for (const l of snapshot.logs.slice(0, 500)) {
        insLog.run(l.id, l.ts, l.level, l.stage, l.msg);
      }

      this.db.exec('COMMIT');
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
    try {
      this.db.exec('PRAGMA wal_checkpoint(PASSIVE); PRAGMA optimize;');
      return { walCheckpointed: true };
    } catch {
      return { walCheckpointed: false };
    }
  }
}
