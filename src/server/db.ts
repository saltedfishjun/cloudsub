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
        have_eps INTEGER NOT NULL DEFAULT 0,
        missing_eps INTEGER NOT NULL DEFAULT 1,
        special_eps INTEGER NOT NULL DEFAULT 0,
        extra_json TEXT NOT NULL DEFAULT '[]',
        season_map_json TEXT NOT NULL DEFAULT '[]',
        tmdb_episode_group_id TEXT NOT NULL DEFAULT '',
        tmdb_episode_group_name TEXT NOT NULL DEFAULT '',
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
      ['have_eps', 'INTEGER NOT NULL DEFAULT 0'],
      ['missing_eps', 'INTEGER NOT NULL DEFAULT 1'],
      ['special_eps', 'INTEGER NOT NULL DEFAULT 0'],
      ['extra_json', "TEXT NOT NULL DEFAULT '[]'"],
      ['season_map_json', "TEXT NOT NULL DEFAULT '[]'"],
      ['tmdb_episode_group_id', "TEXT NOT NULL DEFAULT ''"],
      ['tmdb_episode_group_name', "TEXT NOT NULL DEFAULT ''"],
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

    const existingCloudFolderCols = new Set(
      (this.db.prepare('PRAGMA table_info(cloud115_folders)').all() as Array<{ name: string }>).map(
        (r) => r.name
      )
    );
    if (!existingCloudFolderCols.has('rel_path')) {
      try {
        this.db.exec("ALTER TABLE cloud115_folders ADD COLUMN rel_path TEXT NOT NULL DEFAULT ''");
      } catch {
        // Ignore if column already exists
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
        have_eps: Number(r.have_eps || 0),
        missing_eps: Number(r.missing_eps || 0),
        special_eps: Number(r.special_eps || 0),
        extra_list: Array.isArray(extraList) ? extraList : [],
        season_map: seasonMap,
        tmdb_episode_group_id: String(r.tmdb_episode_group_id || '').trim() || undefined,
        tmdb_episode_group_name: String(r.tmdb_episode_group_name || '').trim() || undefined,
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
          missing_eps, special_eps, extra_json, season_map_json, tmdb_episode_group_id, tmdb_episode_group_name, py, pyi, sub_source, created_at, last_poll_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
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
          s.have_eps,
          s.missing_eps,
          s.special_eps,
          JSON.stringify(s.extra_list || []),
          JSON.stringify(Array.isArray(s.season_map) ? s.season_map : []),
          s.tmdb_episode_group_id || '',
          s.tmdb_episode_group_name || '',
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
    } catch {
      // Non-fatal index persistence failure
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
    } catch {
      // Non-fatal index update failure
    }
  }

  deleteCloud115FilesByFids(fids: string[]): void {
    const clean = [...new Set(fids.map((f) => String(f || '').trim()).filter(Boolean))];
    if (clean.length === 0) return;
    try {
      this.db.exec('BEGIN IMMEDIATE');
      try {
        const delFile = this.db.prepare('DELETE FROM cloud115_files WHERE fid = ?');
        const delFolderFiles = this.db.prepare('DELETE FROM cloud115_files WHERE cid = ?');
        const delFolder = this.db.prepare('DELETE FROM cloud115_folders WHERE cid = ?');
        for (const fid of clean) {
          delFile.run(fid);
          delFolderFiles.run(fid);
          delFolder.run(fid);
        }
        this.db.exec('COMMIT');
      } catch (err) {
        this.db.exec('ROLLBACK');
        throw err;
      }
    } catch {
      // Non-fatal
    }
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
    } catch {
      // Non-fatal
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
    } catch {
      // Non-fatal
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
    } catch {
      // Non-fatal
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
    } catch {
      // Non-fatal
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
    } catch {
      // Non-fatal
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
    } catch {
      // Non-fatal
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
    } catch {
      // Non-fatal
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
    } catch {
      // Non-fatal
    }
  }

  clearAuditWatermarks(): void {
    try {
      this.db.exec('DELETE FROM audit_watermarks; DELETE FROM audit_findings;');
    } catch {
      // Non-fatal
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
          // skip corrupt row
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
    } catch {
      // Non-fatal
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
    } catch {
      // Non-fatal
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
    } catch {
      // Non-fatal
    }
  }
}
