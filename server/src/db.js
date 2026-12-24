import { DatabaseSync } from 'node:sqlite';
import { DB_PATH, ensureDataDirs } from './config.js';

let dbInstance = null;

export function getDb() {
  if (dbInstance) return dbInstance;
  ensureDataDirs();
  const db = new DatabaseSync(DB_PATH);
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA foreign_keys = ON;');

  db.exec(`
    CREATE TABLE IF NOT EXISTS libraries (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      path TEXT NOT NULL UNIQUE,
      kind TEXT NOT NULL DEFAULT 'mixed',
      platform_hint TEXT DEFAULT '',
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      last_scanned_at TEXT
    );

    CREATE TABLE IF NOT EXISTS games (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      library_id INTEGER NOT NULL REFERENCES libraries(id) ON DELETE CASCADE,
      title TEXT NOT NULL,
      rel_path TEXT NOT NULL,
      abs_path TEXT NOT NULL UNIQUE,
      entry_type TEXT NOT NULL DEFAULT 'dir',
      game_type TEXT NOT NULL DEFAULT 'portable',
      platform TEXT NOT NULL DEFAULT 'PC',
      size_bytes INTEGER NOT NULL DEFAULT 0,
      cover_url TEXT DEFAULT '',
      backdrop_url TEXT DEFAULT '',
      local_cover_path TEXT DEFAULT '',
      description TEXT DEFAULT '',
      release_year INTEGER,
      genres TEXT DEFAULT '',
      save_path_hint TEXT DEFAULT '',
      notes TEXT DEFAULT '',
      favorite INTEGER NOT NULL DEFAULT 0,
      is_missing INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS game_files (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      game_id INTEGER NOT NULL REFERENCES games(id) ON DELETE CASCADE,
      rel_path TEXT NOT NULL,
      abs_path TEXT NOT NULL,
      file_name TEXT NOT NULL,
      ext TEXT NOT NULL DEFAULT '',
      role TEXT NOT NULL DEFAULT 'other',
      size_bytes INTEGER NOT NULL DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS saves (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      game_id INTEGER NOT NULL REFERENCES games(id) ON DELETE CASCADE,
      slot_name TEXT NOT NULL DEFAULT 'Principal',
      device_name TEXT NOT NULL DEFAULT 'Web',
      file_name TEXT NOT NULL,
      stored_path TEXT NOT NULL,
      size_bytes INTEGER NOT NULL DEFAULT 0,
      sha256 TEXT DEFAULT '',
      notes TEXT DEFAULT '',
      drive_file_id TEXT DEFAULT '',
      drive_url TEXT DEFAULT '',
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL DEFAULT ''
    );

    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL UNIQUE,
      pin_hash TEXT NOT NULL DEFAULT '',
      avatar_color TEXT NOT NULL DEFAULT '#00a4dc',
      is_admin INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS user_favorites (
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      game_id INTEGER NOT NULL REFERENCES games(id) ON DELETE CASCADE,
      PRIMARY KEY (user_id, game_id)
    );

    CREATE TABLE IF NOT EXISTS remote_queue (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      game_id INTEGER NOT NULL REFERENCES games(id) ON DELETE CASCADE,
      target_device TEXT NOT NULL DEFAULT '*',
      action TEXT NOT NULL DEFAULT 'install',
      status TEXT NOT NULL DEFAULT 'pending',
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE INDEX IF NOT EXISTS idx_games_library ON games(library_id);
    CREATE INDEX IF NOT EXISTS idx_game_files_game ON game_files(game_id);
    CREATE INDEX IF NOT EXISTS idx_saves_game ON saves(game_id);
    CREATE INDEX IF NOT EXISTS idx_remote_queue_status ON remote_queue(status);
  `);

  // Safe migrations for existing databases
  const saveCols = db.prepare('PRAGMA table_info(saves)').all().map((c) => c.name);
  if (!saveCols.includes('drive_file_id')) {
    db.exec("ALTER TABLE saves ADD COLUMN drive_file_id TEXT DEFAULT '';");
  }
  if (!saveCols.includes('drive_url')) {
    db.exec("ALTER TABLE saves ADD COLUMN drive_url TEXT DEFAULT '';");
  }
  if (!saveCols.includes('user_id')) {
    db.exec('ALTER TABLE saves ADD COLUMN user_id INTEGER REFERENCES users(id) ON DELETE SET NULL;');
  }

  const gameCols = db.prepare('PRAGMA table_info(games)').all().map((c) => c.name);
  if (!gameCols.includes('playtime_seconds')) {
    db.exec('ALTER TABLE games ADD COLUMN playtime_seconds INTEGER NOT NULL DEFAULT 0;');
  }
  if (!gameCols.includes('last_played_at')) {
    db.exec("ALTER TABLE games ADD COLUMN last_played_at TEXT DEFAULT '';");
  }
  if (!gameCols.includes('collection_tag')) {
    db.exec("ALTER TABLE games ADD COLUMN collection_tag TEXT DEFAULT '';");
  }
  if (!gameCols.includes('sha256')) {
    db.exec("ALTER TABLE games ADD COLUMN sha256 TEXT DEFAULT '';");
  }

  dbInstance = db;
  return db;
}

export function getSetting(key, fallback = '') {
  const db = getDb();
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key);
  return row ? row.value : fallback;
}

export function setSetting(key, value) {
  const db = getDb();
  db.prepare(
    `INSERT INTO settings (key, value) VALUES (?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value`
  ).run(key, String(value ?? ''));
}
