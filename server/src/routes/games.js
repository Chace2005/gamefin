import fs from 'node:fs';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { COVERS_DIR } from '../config.js';
import { getDb } from '../db.js';
import { searchRawgMetadata, searchSteamMetadata } from '../metadata.js';
import { detectSavePathsForGame } from '../savePaths.js';
import { sanitizeFileName } from '../utils/files.js';
import { getActiveUserId } from './users.js';

function enrichGameRow(row) {
  if (!row) return null;
  let effectiveCover = row.cover_url || '';
  if (!effectiveCover && row.local_cover_path) {
    effectiveCover = `/api/games/${row.id}/cover`;
  }
  return {
    ...row,
    favorite: Boolean(row.favorite),
    is_missing: Boolean(row.is_missing),
    effective_cover_url: effectiveCover,
  };
}

export default async function gamesRoutes(app) {
  app.get('/api/games', async (req) => {
    const { q = '', library_id, game_type, platform, favorite, sort = 'title' } = req.query || {};
    const userId = getActiveUserId(req);
    const db = getDb();

    const conditions = [];
    const params = [];

    if (q.trim()) {
      conditions.push('(g.title LIKE ? OR g.platform LIKE ? OR g.genres LIKE ? OR g.notes LIKE ?)');
      const like = `%${q.trim()}%`;
      params.push(like, like, like, like);
    }
    if (library_id) {
      conditions.push('g.library_id = ?');
      params.push(Number(library_id));
    }
    if (game_type) {
      conditions.push('g.game_type = ?');
      params.push(game_type);
    }
    if (platform) {
      conditions.push('g.platform = ?');
      params.push(platform);
    }
    if (favorite === '1' || favorite === 'true') {
      if (userId) {
        conditions.push('EXISTS (SELECT 1 FROM user_favorites uf WHERE uf.user_id = ? AND uf.game_id = g.id)');
        params.push(userId);
      } else {
        conditions.push('g.favorite = 1');
      }
    }

    const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
    const orderByMap = {
      title: 'g.title COLLATE NOCASE ASC',
      recent: 'g.created_at DESC',
      size: 'g.size_bytes DESC',
      updated: 'g.updated_at DESC',
    };
    const orderBy = orderByMap[sort] || orderByMap.title;

    const favSelect = userId
      ? `EXISTS (SELECT 1 FROM user_favorites uf WHERE uf.user_id = ${userId} AND uf.game_id = g.id) AS favorite`
      : 'g.favorite';
    const saveFilter = userId ? `AND (s.user_id = ${userId} OR s.user_id IS NULL)` : '';

    const rows = db
      .prepare(`
        SELECT g.*,
               ${favSelect},
               l.name AS library_name,
               (SELECT COUNT(*) FROM saves s WHERE s.game_id = g.id ${saveFilter}) AS save_count,
               (SELECT COUNT(*) FROM game_files gf WHERE gf.game_id = g.id AND gf.role IN ('dlc', 'patch')) AS dlc_count
        FROM games g
        JOIN libraries l ON l.id = g.library_id
        ${where}
        ORDER BY ${orderBy}
      `)
      .all(...params);

    return { games: rows.map(enrichGameRow) };
  });

  app.get('/api/games/:id', async (req, reply) => {
    const id = Number(req.params.id);
    const userId = getActiveUserId(req);
    const db = getDb();
    const row = db
      .prepare(`
        SELECT g.*, l.name AS library_name, l.path AS library_path
        FROM games g
        JOIN libraries l ON l.id = g.library_id
        WHERE g.id = ?
      `)
      .get(id);

    if (!row) {
      return reply.code(404).send({ error: 'Juego no encontrado.' });
    }

    if (userId) {
      const uf = db
        .prepare('SELECT 1 FROM user_favorites WHERE user_id = ? AND game_id = ?')
        .get(userId, id);
      row.favorite = uf ? 1 : 0;
    }

    const files = db
      .prepare('SELECT * FROM game_files WHERE game_id = ? ORDER BY id ASC')
      .all(id);
    const saves = userId
      ? db
          .prepare(
            'SELECT * FROM saves WHERE game_id = ? AND (user_id = ? OR user_id IS NULL) ORDER BY created_at DESC, id DESC'
          )
          .all(id, userId)
      : db
          .prepare('SELECT * FROM saves WHERE game_id = ? ORDER BY created_at DESC, id DESC')
          .all(id);

    return {
      game: enrichGameRow(row),
      files,
      saves,
    };
  });

  app.get('/api/games/:id/detect-save-path', async (req, reply) => {
    const id = Number(req.params.id);
    const db = getDb();
    const game = db.prepare('SELECT * FROM games WHERE id = ?').get(id);
    if (!game) {
      return reply.code(404).send({ error: 'Juego no encontrado.' });
    }
    return { suggestions: detectSavePathsForGame(game) };
  });

  // Add a game that is NOT stored on the server disk (for catalog + Cloud Saves sync)
  app.post('/api/games/external', async (req, reply) => {
    const body = req.body || {};
    const title = String(body.title || '').trim();
    if (!title) {
      return reply.code(400).send({ error: 'El título del juego es obligatorio.' });
    }
    const db = getDb();
    let extLib = db.prepare("SELECT id FROM libraries WHERE path = '__external__'").get();
    if (!extLib) {
      const info = db
        .prepare("INSERT INTO libraries (name, path, kind, platform_hint) VALUES ('Juegos Externos (Solo Saves)', '__external__', 'external', 'PC')")
        .run();
      extLib = { id: Number(info.lastInsertRowid) };
    }

    const platform = String(body.platform || 'PC').trim() || 'PC';
    const virtualPath = `external://${sanitizeFileName(title)}_${Date.now()}`;
    let savePathHint = String(body.save_path_hint || '').trim();
    if (!savePathHint) {
      const detected = detectSavePathsForGame({ title, platform, game_type: 'external', entry_type: 'virtual' });
      if (detected[0]?.source === 'database') savePathHint = detected[0].path;
    }

    const info = db
      .prepare(`
        INSERT INTO games (
          library_id, title, rel_path, abs_path, entry_type, game_type,
          platform, size_bytes, cover_url, backdrop_url, description,
          release_year, genres, save_path_hint, notes, is_missing
        ) VALUES (?, ?, ?, ?, 'virtual', 'external', ?, 0, ?, ?, ?, ?, ?, ?, ?, 0)
      `)
      .run(
        extLib.id,
        title,
        title,
        virtualPath,
        platform,
        String(body.cover_url || ''),
        String(body.backdrop_url || ''),
        String(body.description || ''),
        body.release_year ? Number(body.release_year) : null,
        String(body.genres || ''),
        savePathHint,
        String(body.notes || '')
      );

    const created = db.prepare('SELECT * FROM games WHERE id = ?').get(Number(info.lastInsertRowid));
    return reply.code(201).send({ game: enrichGameRow(created) });
  });

  app.delete('/api/games/:id', async (req, reply) => {
    const id = Number(req.params.id);
    const db = getDb();
    const res = db.prepare('DELETE FROM games WHERE id = ?').run(id);
    if (res.changes === 0) {
      return reply.code(404).send({ error: 'Juego no encontrado.' });
    }
    return { ok: true };
  });

  app.patch('/api/games/:id', async (req, reply) => {
    const id = Number(req.params.id);
    const userId = getActiveUserId(req);
    const db = getDb();
    const existing = db.prepare('SELECT * FROM games WHERE id = ?').get(id);
    if (!existing) {
      return reply.code(404).send({ error: 'Juego no encontrado.' });
    }

    const allowed = [
      'title',
      'game_type',
      'platform',
      'cover_url',
      'backdrop_url',
      'description',
      'release_year',
      'genres',
      'save_path_hint',
      'notes',
      'favorite',
    ];

    const updates = [];
    const values = [];
    const body = req.body || {};

    if (userId && Object.prototype.hasOwnProperty.call(body, 'favorite')) {
      if (body.favorite) {
        db.prepare('INSERT OR IGNORE INTO user_favorites (user_id, game_id) VALUES (?, ?)').run(
          userId,
          id
        );
      } else {
        db.prepare('DELETE FROM user_favorites WHERE user_id = ? AND game_id = ?').run(userId, id);
      }
    }

    for (const key of allowed) {
      if (key === 'favorite' && userId) continue;
      if (Object.prototype.hasOwnProperty.call(body, key)) {
        updates.push(`${key} = ?`);
        if (key === 'favorite') {
          values.push(body[key] ? 1 : 0);
        } else if (key === 'release_year') {
          values.push(body[key] ? Number(body[key]) : null);
        } else {
          values.push(body[key] ?? '');
        }
      }
    }

    if (updates.length > 0) {
      updates.push("updated_at = datetime('now')");
      values.push(id);
      db.prepare(`UPDATE games SET ${updates.join(', ')} WHERE id = ?`).run(...values);
    }

    const updated = db.prepare('SELECT * FROM games WHERE id = ?').get(id);
    if (userId) {
      const uf = db
        .prepare('SELECT 1 FROM user_favorites WHERE user_id = ? AND game_id = ?')
        .get(userId, id);
      updated.favorite = uf ? 1 : 0;
    }
    return { game: enrichGameRow(updated) };
  });

  app.post('/api/games/:id/cover', async (req, reply) => {
    const id = Number(req.params.id);
    const db = getDb();
    const game = db.prepare('SELECT id FROM games WHERE id = ?').get(id);
    if (!game) {
      return reply.code(404).send({ error: 'Juego no encontrado.' });
    }

    const part = await req.file();
    if (!part) {
      return reply.code(400).send({ error: 'No se recibió ningún archivo de imagen.' });
    }

    const ext = path.extname(part.filename || '.jpg').toLowerCase() || '.jpg';
    const destName = `game_${id}_${Date.now()}_${sanitizeFileName(path.basename(part.filename || 'cover', ext))}${ext}`;
    const destPath = path.join(COVERS_DIR, destName);
    await pipeline(part.file, fs.createWriteStream(destPath));

    const publicUrl = `/api/covers/${destName}`;
    db.prepare("UPDATE games SET cover_url = ?, updated_at = datetime('now') WHERE id = ?").run(
      publicUrl,
      id
    );
    return { cover_url: publicUrl };
  });

  app.get('/api/games/:id/cover', async (req, reply) => {
    const id = Number(req.params.id);
    const db = getDb();
    const game = db.prepare('SELECT local_cover_path FROM games WHERE id = ?').get(id);
    if (!game || !game.local_cover_path || !fs.existsSync(game.local_cover_path)) {
      return reply.code(404).send({ error: 'Carátula local no encontrada.' });
    }

    const ext = path.extname(game.local_cover_path).toLowerCase();
    const mime =
      ext === '.png' ? 'image/png' : ext === '.webp' ? 'image/webp' : 'image/jpeg';
    reply.header('Content-Type', mime);
    reply.header('Cache-Control', 'public, max-age=3600');
    return reply.send(fs.createReadStream(game.local_cover_path));
  });

  app.get('/api/metadata/search', async (req, reply) => {
    const q = (req.query?.q || '').trim();
    const provider = (req.query?.provider || 'steam').toLowerCase();
    if (!q) {
      return reply.code(400).send({ error: 'Falta el parámetro "q".' });
    }
    try {
      const results =
        provider === 'rawg' ? await searchRawgMetadata(q) : await searchSteamMetadata(q);
      return { provider, results };
    } catch (err) {
      return reply.code(400).send({ error: err.message });
    }
  });

  // Batch fetch Steam covers & metadata for games missing a cover
  app.post('/api/games/auto-covers', async () => {
    const db = getDb();
    const games = db
      .prepare(
        "SELECT id, title FROM games WHERE is_missing = 0 AND (cover_url = '' OR cover_url IS NULL)"
      )
      .all();

    let updated = 0;
    const errors = [];
    for (const g of games) {
      try {
        const hits = await searchSteamMetadata(g.title);
        const top = hits[0];
        if (top && top.cover_url) {
          db.prepare(
            `UPDATE games
             SET cover_url = ?, backdrop_url = ?, genres = COALESCE(NULLIF(genres, ''), ?),
                 description = COALESCE(NULLIF(description, ''), ?),
                 release_year = COALESCE(release_year, ?),
                 updated_at = datetime('now')
             WHERE id = ?`
          ).run(
            top.cover_url,
            top.backdrop_url || '',
            top.genres || '',
            top.description || '',
            top.release_year || null,
            g.id
          );
          updated += 1;
        }
      } catch (err) {
        errors.push({ id: g.id, title: g.title, error: err.message });
      }
    }
    return { checked: games.length, updated, errors };
  });
}
