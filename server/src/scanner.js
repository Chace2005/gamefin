import fs from 'node:fs';
import path from 'node:path';
import { getDb } from './db.js';
import {
  ARCHIVE_EXTS,
  IMAGE_EXTS,
  INSTALLER_EXTS,
  ISO_EXTS,
  ROM_EXT_MAP,
  classifyFileRole,
  cleanTitle,
  inferGameTypeAndPlatform,
} from './utils/files.js';

const COVER_CANDIDATES = /^(cover|poster|folder|boxart|banner)\.(jpg|jpeg|png|webp)$/i;
const MAX_INDEXED_FILES = 300;

function isRecognizedSingleFile(ext) {
  const lower = ext.toLowerCase();
  return (
    Boolean(ROM_EXT_MAP[lower]) ||
    ARCHIVE_EXTS.has(lower) ||
    INSTALLER_EXTS.has(lower) ||
    ISO_EXTS.has(lower)
  );
}

function walkGameDir(rootDir, libraryKind) {
  let totalSize = 0;
  const files = [];
  let localCoverPath = '';

  const stack = [{ dir: rootDir, depth: 0 }];
  while (stack.length > 0) {
    const { dir, depth } = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue;
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (depth < 6) {
          stack.push({ dir: fullPath, depth: depth + 1 });
        }
      } else if (entry.isFile()) {
        let stat;
        try {
          stat = fs.statSync(fullPath);
        } catch {
          continue;
        }
        totalSize += stat.size;

        const relPath = path.relative(rootDir, fullPath).replace(/\\/g, '/');
        const ext = path.extname(entry.name).toLowerCase();

        if (!localCoverPath && depth <= 1 && IMAGE_EXTS.has(ext) && COVER_CANDIDATES.test(entry.name)) {
          localCoverPath = fullPath;
        }

        const role = classifyFileRole(relPath, entry.name, ext, libraryKind);
        // Prioritize indexing meaningful files; keep up to MAX_INDEXED_FILES
        if (files.length < MAX_INDEXED_FILES || role !== 'other') {
          files.push({
            rel_path: relPath,
            abs_path: fullPath,
            file_name: entry.name,
            ext,
            role,
            size_bytes: stat.size,
          });
        }
      }
    }
  }

  // Sort files so installers, ISOs, ROMs, DLCs, patches appear first
  const roleWeight = {
    installer: 1,
    iso: 2,
    rom: 3,
    main: 4,
    archive: 5,
    dlc: 6,
    patch: 7,
    other: 8,
  };
  files.sort((a, b) => (roleWeight[a.role] || 9) - (roleWeight[b.role] || 9) || b.size_bytes - a.size_bytes);

  return {
    totalSize,
    files: files.slice(0, MAX_INDEXED_FILES),
    localCoverPath,
  };
}

export function scanLibrary(libraryId) {
  const db = getDb();
  const library = db.prepare('SELECT * FROM libraries WHERE id = ?').get(libraryId);
  if (!library) {
    throw new Error(`Library ${libraryId} not found`);
  }
  if (library.kind === 'external' || library.path === '__external__') {
    return { libraryId: library.id, libraryName: library.name, added: 0, updated: 0, missing: 0, total: 0 };
  }

  if (!fs.existsSync(library.path)) {
    throw new Error(`La ruta de la biblioteca no existe en disco: ${library.path}`);
  }

  const entries = fs.readdirSync(library.path, { withFileTypes: true });
  const seenPaths = new Set();
  let added = 0;
  let updated = 0;

  const selectExisting = db.prepare('SELECT id, cover_url FROM games WHERE abs_path = ?');
  const insertGame = db.prepare(`
    INSERT INTO games (
      library_id, title, rel_path, abs_path, entry_type, game_type,
      platform, size_bytes, local_cover_path, is_missing, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, datetime('now'))
  `);
  const updateGame = db.prepare(`
    UPDATE games
    SET size_bytes = ?, game_type = ?,
        local_cover_path = CASE WHEN local_cover_path IS NULL OR local_cover_path = '' THEN ? ELSE local_cover_path END,
        is_missing = 0, updated_at = datetime('now')
    WHERE id = ?
  `);
  const deleteGameFiles = db.prepare('DELETE FROM game_files WHERE game_id = ?');
  const insertGameFile = db.prepare(`
    INSERT INTO game_files (game_id, rel_path, abs_path, file_name, ext, role, size_bytes)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `);

  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue;
    const absPath = path.join(library.path, entry.name);
    const relPath = entry.name;

    let entryType = 'dir';
    let totalSize = 0;
    let files = [];
    let localCoverPath = '';

    if (entry.isDirectory()) {
      const walked = walkGameDir(absPath, library.kind);
      totalSize = walked.totalSize;
      files = walked.files;
      localCoverPath = walked.localCoverPath;
    } else if (entry.isFile()) {
      const ext = path.extname(entry.name).toLowerCase();
      if (!isRecognizedSingleFile(ext)) continue;
      const stat = fs.statSync(absPath);
      entryType = 'file';
      totalSize = stat.size;
      const role = classifyFileRole(entry.name, entry.name, ext, library.kind);
      files = [
        {
          rel_path: entry.name,
          abs_path: absPath,
          file_name: entry.name,
          ext,
          role,
          size_bytes: stat.size,
        },
      ];
    } else {
      continue;
    }

    seenPaths.add(absPath);
    const { gameType, platform } = inferGameTypeAndPlatform(
      files,
      library.kind,
      library.platform_hint
    );

    const existing = selectExisting.get(absPath);
    let gameId;
    if (existing) {
      gameId = existing.id;
      updateGame.run(totalSize, gameType, localCoverPath, gameId);
      updated += 1;
    } else {
      const title = cleanTitle(entry.name);
      const info = insertGame.run(
        library.id,
        title,
        relPath,
        absPath,
        entryType,
        gameType,
        platform,
        totalSize,
        localCoverPath
      );
      gameId = Number(info.lastInsertRowid);
      added += 1;
    }

    deleteGameFiles.run(gameId);
    for (const f of files) {
      insertGameFile.run(
        gameId,
        f.rel_path,
        f.abs_path,
        f.file_name,
        f.ext,
        f.role,
        f.size_bytes
      );
    }
  }

  // Mark missing games instead of deleting them if they have saves; remove if empty & no saves
  const existingGames = db
    .prepare('SELECT id, abs_path FROM games WHERE library_id = ?')
    .all(library.id);
  let missing = 0;

  for (const g of existingGames) {
    if (!seenPaths.has(g.abs_path)) {
      const saveCount = db
        .prepare('SELECT COUNT(*) as c FROM saves WHERE game_id = ?')
        .get(g.id).c;
      if (saveCount > 0) {
        db.prepare('UPDATE games SET is_missing = 1 WHERE id = ?').run(g.id);
      } else {
        db.prepare('DELETE FROM games WHERE id = ?').run(g.id);
      }
      missing += 1;
    }
  }

  db.prepare("UPDATE libraries SET last_scanned_at = datetime('now') WHERE id = ?").run(
    library.id
  );

  return {
    libraryId: library.id,
    libraryName: library.name,
    added,
    updated,
    missing,
    total: seenPaths.size,
  };
}

export function scanAllLibraries() {
  const db = getDb();
  const libraries = db.prepare('SELECT id FROM libraries').all();
  return libraries.map((lib) => {
    try {
      return scanLibrary(lib.id);
    } catch (err) {
      return { libraryId: lib.id, error: err.message };
    }
  });
}
