import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { COVERS_DIR } from '../config.js';
import { getDb, isAdminUser } from '../db.js';
import { extractDriveFolderId, getFreshDriveAccessToken } from '../driveSync.js';
import { searchRawgMetadata, searchSteamGridDbMetadata, searchSteamMetadata } from '../metadata.js';
import { detectSavePathsForGame } from '../savePaths.js';
import { inferGenresFromTitle, normalizeGenresList } from '../scanner.js';
import { sanitizeFileName } from '../utils/files.js';
import { getSaveCountMap, getSharedGameIds, normalizeSaveTitle } from './saves.js';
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
    is_hidden: Boolean(row.is_hidden),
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

    if (userId) {
      conditions.push("(g.game_type != 'external' OR g.owner_user_id = ?)");
      params.push(userId);
    }
    const hasUsers = (db.prepare('SELECT COUNT(*) as c FROM users').get()?.c || 0) > 0;
    const canSeeHidden = !hasUsers || isAdminUser(userId);
    if (!canSeeHidden) {
      conditions.push('COALESCE(g.is_hidden, 0) = 0');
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
    const { byTitle: saveCountByTitle, byId: saveCountById } = getSaveCountMap(db, userId);

    const rows = db
      .prepare(`
        SELECT g.*,
               ${favSelect},
               l.name AS library_name,
               (SELECT COUNT(*) FROM game_files gf WHERE gf.game_id = g.id AND gf.role IN ('dlc', 'patch')) AS dlc_count
        FROM games g
        JOIN libraries l ON l.id = g.library_id
        ${where}
        ORDER BY ${orderBy}
      `)
      .all(...params);

    return {
      games: rows.map((row) => {
        const norm = normalizeSaveTitle(row.title);
        const save_count = norm ? (saveCountByTitle.get(norm) || 0) : (saveCountById.get(Number(row.id)) || 0);
        return enrichGameRow({ ...row, save_count });
      }),
    };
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
    const hasUsers = (db.prepare('SELECT COUNT(*) as c FROM users').get()?.c || 0) > 0;
    let saves = [];
    if (userId || !hasUsers) {
      const sharedIds = getSharedGameIds(db, id);
      const placeholders = sharedIds.map(() => '?').join(',');
      saves = userId
        ? db
            .prepare(
              `SELECT * FROM saves WHERE game_id IN (${placeholders}) AND user_id = ? ORDER BY created_at DESC, id DESC`
            )
            .all(...sharedIds, userId)
        : db
            .prepare(
              `SELECT * FROM saves WHERE game_id IN (${placeholders}) ORDER BY created_at DESC, id DESC`
            )
            .all(...sharedIds);
    }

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

  app.get('/api/games/:id/drive-download-info', async (req, reply) => {
    const id = Number(req.params.id);
    const db = getDb();
    const game = db.prepare('SELECT * FROM games WHERE id = ?').get(id);
    if (!game) return reply.code(404).send({ error: 'Juego no encontrado.' });
    const files = db.prepare('SELECT * FROM game_files WHERE game_id = ? ORDER BY id ASC').all(id);
    let targetUri = '';
    let targetName = game.rel_path || '';
    let targetSize = Number(game.size_bytes || 0);
    if (game.entry_type === 'file' && String(game.abs_path || '').startsWith('gdrive://')) {
      targetUri = game.abs_path;
      if (files[0]) {
        targetName = files[0].file_name || targetName;
        targetSize = Number(files[0].size_bytes || targetSize);
      }
    } else {
      const f = files.find((x) => String(x.abs_path || '').startsWith('gdrive://'));
      if (f) {
        targetUri = f.abs_path;
        targetName = f.file_name || targetName;
        targetSize = Number(f.size_bytes || targetSize);
      }
    }
    if (!targetUri) {
      return reply.code(400).send({ error: 'Este juego no está alojado en Google Drive.' });
    }
    try {
      const driveFileId = extractDriveFolderId(targetUri);
      const token = await getFreshDriveAccessToken(db, null);
      const downloadUrl = `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(driveFileId)}?alt=media&acknowledgeAbuse=true`;
      return {
        ok: true,
        drive_file_id: driveFileId,
        file_name: targetName || `${sanitizeFileName(game.title || 'game')}.zip`,
        size_bytes: targetSize,
        access_token: token,
        download_url: downloadUrl,
      };
    } catch (err) {
      return reply.code(502).send({ error: err.message });
    }
  });

  // Add a game that is NOT stored on the server disk (for catalog + Cloud Saves sync)
  app.post('/api/games/external', async (req, reply) => {
    const userId = getActiveUserId(req);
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
          release_year, genres, save_path_hint, notes, is_missing, owner_user_id
        ) VALUES (?, ?, ?, ?, 'virtual', 'external', ?, 0, ?, ?, ?, ?, ?, ?, ?, 0, ?)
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
        String(body.notes || ''),
        userId || null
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
      'collection_tag',
      'is_hidden',
    ];
    const hasUsers = (db.prepare('SELECT COUNT(*) as c FROM users').get()?.c || 0) > 0;
    const canEditHidden = !hasUsers || isAdminUser(userId);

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
      if (key === 'is_hidden' && !canEditHidden) continue;
      if (Object.prototype.hasOwnProperty.call(body, key)) {
        updates.push(`${key} = ?`);
        if (key === 'favorite' || key === 'is_hidden') {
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
        provider === 'steamgriddb'
          ? await searchSteamGridDbMetadata(q)
          : provider === 'rawg'
          ? await searchRawgMetadata(q)
          : await searchSteamMetadata(q);
      return { provider, results };
    } catch (err) {
      return reply.code(400).send({ error: err.message });
    }
  });

  // Batch fetch covers & metadata (SteamGridDB if configured, fallback Steam) for games missing a cover
  app.post('/api/games/auto-covers', async () => {
    const db = getDb();
    const games = db
      .prepare(
        "SELECT id, title FROM games WHERE is_missing = 0 AND (cover_url = '' OR cover_url IS NULL) AND (local_cover_path = '' OR local_cover_path IS NULL)"
      )
      .all();

    let updated = 0;
    const errors = [];
    for (const g of games) {
      try {
        let top = null;
        try {
          const sgHits = await searchSteamGridDbMetadata(g.title);
          if (sgHits[0]?.cover_url) top = sgHits[0];
        } catch {
          // SteamGridDB not configured or unavailable; fallback to Steam
        }
        if (!top) {
          const hits = await searchSteamMetadata(g.title);
          top = hits[0] || null;
        }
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

  app.post('/api/games/auto-tags', async () => {
    const db = getDb();
    const games = db
      .prepare("SELECT id, title FROM games WHERE is_missing = 0 AND (genres IS NULL OR genres = '')")
      .all();
    let updated = 0;
    for (const g of games) {
      const title = String(g.title || '').trim();
      if (!title) continue;
      const raw = [];
      try {
        const hits = await searchSteamMetadata(title);
        if (hits[0]?.genres) {
          raw.push(...String(hits[0].genres).split(',').map((s) => s.trim()).filter(Boolean));
        }
      } catch {}
      const fromTitle = inferGenresFromTitle(title);
      if (fromTitle) raw.push(...fromTitle.split(',').map((s) => s.trim()).filter(Boolean));
      const normalized = normalizeGenresList(raw);
      if (normalized) {
        db.prepare("UPDATE games SET genres = ?, updated_at = datetime('now') WHERE id = ?").run(normalized, g.id);
        updated += 1;
      }
    }
    return { ok: true, checked: games.length, updated };
  });

  app.post('/api/games/:id/ai/clean-name', async (req, reply) => {
    const id = Number(req.params.id);
    const db = getDb();
    const game = db.prepare('SELECT * FROM games WHERE id = ?').get(id);
    if (!game) return reply.code(404).send({ error: 'Juego no encontrado.' });
    try {
      const { cleanGameNameWithAi } = await import('../ai.js');
      const cleaned = await cleanGameNameWithAi(game.rel_path || game.title, game.platform || '');
      if (req.body?.apply !== false) {
        db.prepare(
          `UPDATE games SET title = ?, platform = ?, release_year = COALESCE(release_year, ?),
           genres = CASE WHEN genres IS NULL OR genres = '' THEN ? ELSE genres END,
           updated_at = datetime('now') WHERE id = ?`
        ).run(cleaned.title, cleaned.platform || game.platform, cleaned.release_year, cleaned.genres || '', id);
      }
      return { ok: true, cleaned, game: enrichGameRow(db.prepare('SELECT * FROM games WHERE id = ?').get(id)) };
    } catch (err) {
      return reply.code(400).send({ error: err.message });
    }
  });

  app.post('/api/games/ai/clean-names-batch', async (req, reply) => {
    const userId = getActiveUserId(req);
    const db = getDb();
    const hasUsers = (db.prepare('SELECT COUNT(*) as c FROM users').get()?.c || 0) > 0;
    if (hasUsers && !isAdminUser(userId)) {
      return reply.code(403).send({ error: 'Solo el administrador puede limpiar nombres en lote.' });
    }
    try {
      const { cleanGameNameWithAi } = await import('../ai.js');
      const limit = Math.min(30, Math.max(1, Number(req.body?.limit || 20)));
      const games = db.prepare('SELECT * FROM games WHERE is_missing = 0 ORDER BY id DESC LIMIT ?').all(limit);
      let updated = 0;
      const errors = [];
      for (const g of games) {
        try {
          const cleaned = await cleanGameNameWithAi(g.rel_path || g.title, g.platform || '');
          if (cleaned.title && (cleaned.title !== g.title || (!g.genres && cleaned.genres))) {
            db.prepare(
              `UPDATE games SET title = ?, platform = ?, release_year = COALESCE(release_year, ?),
               genres = CASE WHEN genres IS NULL OR genres = '' THEN ? ELSE genres END,
               updated_at = datetime('now') WHERE id = ?`
            ).run(cleaned.title, cleaned.platform || g.platform, cleaned.release_year, cleaned.genres || '', g.id);
            updated += 1;
          }
        } catch (e) {
          errors.push({ id: g.id, error: e.message });
          if (String(e.message).includes('401') || String(e.message).includes('403') || String(e.message).includes('desactivado')) break;
        }
      }
      return { ok: true, checked: games.length, updated, errors };
    } catch (err) {
      return reply.code(400).send({ error: err.message });
    }
  });

  app.post('/api/games/:id/ai/improve-metadata', async (req, reply) => {
    const id = Number(req.params.id);
    const db = getDb();
    const game = db.prepare('SELECT * FROM games WHERE id = ?').get(id);
    if (!game) return reply.code(404).send({ error: 'Juego no encontrado.' });
    try {
      const { cleanGameNameWithAi, generateSpanishSynopsisWithAi } = await import('../ai.js');
      const cleaned = await cleanGameNameWithAi(game.rel_path || game.title, game.platform || '');
      const targetTitle = cleaned.title || game.title;
      const targetPlatform = cleaned.platform || game.platform || 'PC';

      let coverUrl = game.cover_url || '';
      let backdropUrl = game.backdrop_url || '';
      let steamDesc = game.description || '';
      let releaseYear = game.release_year || cleaned.release_year || null;

      if (!coverUrl) {
        try {
          const sg = await searchSteamGridDbMetadata(targetTitle);
          if (sg[0]?.cover_url) {
            coverUrl = sg[0].cover_url;
            backdropUrl = backdropUrl || sg[0].backdrop_url || '';
          }
        } catch {}
      }
      try {
        const st = await searchSteamMetadata(targetTitle);
        if (st[0]) {
          if (!coverUrl && st[0].cover_url) coverUrl = st[0].cover_url;
          if (!backdropUrl && st[0].backdrop_url) backdropUrl = st[0].backdrop_url;
          if (!steamDesc && st[0].description) steamDesc = st[0].description;
          if (!releaseYear && st[0].release_year) releaseYear = st[0].release_year;
        }
      } catch {}

      const aiMeta = await generateSpanishSynopsisWithAi(targetTitle, steamDesc, targetPlatform);
      const finalDesc = aiMeta.description || steamDesc;
      const finalGenres = aiMeta.genres || cleaned.genres || game.genres || '';
      const finalYear = releaseYear || aiMeta.release_year || null;

      db.prepare(
        `UPDATE games
         SET title = ?, platform = ?, cover_url = ?, backdrop_url = ?,
             description = ?, genres = ?, release_year = ?, updated_at = datetime('now')
         WHERE id = ?`
      ).run(targetTitle, targetPlatform, coverUrl, backdropUrl, finalDesc, finalGenres, finalYear, id);

      return { ok: true, game: enrichGameRow(db.prepare('SELECT * FROM games WHERE id = ?').get(id)) };
    } catch (err) {
      return reply.code(400).send({ error: err.message });
    }
  });

  app.post('/api/games/:id/ai/suggest-saves', async (req, reply) => {
    const id = Number(req.params.id);
    const db = getDb();
    const game = db.prepare('SELECT * FROM games WHERE id = ?').get(id);
    if (!game) return reply.code(404).send({ error: 'Juego no encontrado.' });
    try {
      const { suggestSavePathsWithAi } = await import('../ai.js');
      const suggestions = await suggestSavePathsWithAi(game.title, game.platform || 'PC');
      return { ok: true, suggestions };
    } catch (err) {
      return reply.code(400).send({ error: err.message });
    }
  });

  // Record playtime (seconds) from Windows / Bazzite clients
  app.post('/api/games/:id/playtime', async (req, reply) => {
    const id = Number(req.params.id);
    const seconds = Math.max(0, Math.round(Number(req.body?.seconds || 0)));
    const db = getDb();
    const existing = db.prepare('SELECT id, playtime_seconds FROM games WHERE id = ?').get(id);
    if (!existing) return reply.code(404).send({ error: 'Juego no encontrado.' });

    db.prepare(
      `UPDATE games
       SET playtime_seconds = COALESCE(playtime_seconds, 0) + ?,
           last_played_at = datetime('now'),
           updated_at = datetime('now')
       WHERE id = ?`
    ).run(seconds, id);

    const updated = db.prepare('SELECT * FROM games WHERE id = ?').get(id);
    return { ok: true, game: enrichGameRow(updated) };
  });

  // Set collection tag (playing | completed | backlog | retro | '')
  app.patch('/api/games/:id/collection', async (req, reply) => {
    const id = Number(req.params.id);
    const tag = String(req.body?.collection_tag || '').trim().slice(0, 32);
    const db = getDb();
    const res = db
      .prepare("UPDATE games SET collection_tag = ?, updated_at = datetime('now') WHERE id = ?")
      .run(tag, id);
    if (res.changes === 0) return reply.code(404).send({ error: 'Juego no encontrado.' });
    const updated = db.prepare('SELECT * FROM games WHERE id = ?').get(id);
    return { ok: true, game: enrichGameRow(updated) };
  });

  // Verify or record SHA-256 integrity checksum for a backup on the external drive
  app.post('/api/games/:id/verify', async (req, reply) => {
    const id = Number(req.params.id);
    const db = getDb();
    const game = db.prepare('SELECT * FROM games WHERE id = ?').get(id);
    if (!game) return reply.code(404).send({ error: 'Juego no encontrado.' });
    if (game.game_type === 'external' || !game.abs_path || !fs.existsSync(game.abs_path)) {
      return reply.code(400).send({ error: 'Este juego no tiene archivos en el disco del servidor.' });
    }

    const hashFile = (filePath) =>
      new Promise((resolve, reject) => {
        const h = crypto.createHash('sha256');
        const s = fs.createReadStream(filePath);
        s.on('data', (chunk) => h.update(chunk));
        s.on('end', () => resolve(h.digest('hex')));
        s.on('error', reject);
      });

    let computed = '';
    const stat = fs.statSync(game.abs_path);
    if (stat.isFile()) {
      computed = await hashFile(game.abs_path);
    } else {
      // Deterministic hash over sorted relative file paths + their SHA-256
      const files = [];
      const walk = (dir) => {
        for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
          if (ent.name.startsWith('.')) continue;
          const full = path.join(dir, ent.name);
          if (ent.isDirectory()) walk(full);
          else if (ent.isFile()) files.push(full);
        }
      };
      walk(game.abs_path);
      files.sort();
      const master = crypto.createHash('sha256');
      for (const f of files) {
        const rel = path.relative(game.abs_path, f).replace(/\\/g, '/');
        const fh = await hashFile(f);
        master.update(`${rel}:${fh}\n`);
      }
      computed = master.digest('hex');
    }

    const expected = (game.sha256 || '').trim();
    if (!expected) {
      db.prepare("UPDATE games SET sha256 = ?, updated_at = datetime('now') WHERE id = ?").run(computed, id);
      return {
        ok: true,
        status: 'recorded',
        sha256: computed,
        message: 'Huella SHA-256 calculada y guardada como referencia íntegra.',
      };
    }

    const matches = expected === computed;
    return {
      ok: matches,
      status: matches ? 'verified' : 'corrupted',
      sha256: computed,
      expected_sha256: expected,
      message: matches
        ? '✓ Integridad verificada: el respaldo del disco coincide 100% con el SHA-256 guardado.'
        : '⚠ ALERTA: el archivo cambió o está corrupto (el SHA-256 no coincide con la referencia).',
    };
  });

  // Remote install queue (e.g. queue install from phone web UI -> picked up by PC / Bazzite)
  app.post('/api/remote-queue', async (req, reply) => {
    const gameId = Number(req.body?.game_id);
    const targetDevice = String(req.body?.target_device || '*').trim() || '*';
    const action = String(req.body?.action || 'install').trim();
    const db = getDb();
    const game = db.prepare('SELECT id, title FROM games WHERE id = ?').get(gameId);
    if (!game) return reply.code(404).send({ error: 'Juego no encontrado.' });

    const info = db
      .prepare('INSERT INTO remote_queue (game_id, target_device, action, status) VALUES (?, ?, ?, ?)')
      .run(gameId, targetDevice, action, 'pending');
    const item = db
      .prepare(
        `SELECT q.*, g.title AS game_title
         FROM remote_queue q JOIN games g ON g.id = q.game_id
         WHERE q.id = ?`
      )
      .get(Number(info.lastInsertRowid));
    return reply.code(201).send({ item });
  });

  app.get('/api/remote-queue', async (req) => {
    const device = String(req.query?.device || '').trim();
    const status = String(req.query?.status || 'pending').trim();
    const db = getDb();
    let sql = `
      SELECT q.*, g.title AS game_title
      FROM remote_queue q JOIN games g ON g.id = q.game_id
      WHERE q.status = ?
    `;
    const params = [status];
    if (device) {
      sql += " AND (q.target_device = '*' OR LOWER(q.target_device) = LOWER(?))";
      params.push(device);
    }
    sql += ' ORDER BY q.id ASC LIMIT 20';
    return { items: db.prepare(sql).all(...params) };
  });

  app.post('/api/remote-queue/:id/ack', async (req, reply) => {
    const id = Number(req.params.id);
    const status = String(req.body?.status || 'done').trim();
    const db = getDb();
    const res = db
      .prepare("UPDATE remote_queue SET status = ?, updated_at = datetime('now') WHERE id = ?")
      .run(status, id);
    if (res.changes === 0) return reply.code(404).send({ error: 'Tarea remota no encontrada.' });
    return { ok: true, id, status };
  });
}
