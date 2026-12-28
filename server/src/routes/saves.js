import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { SAVES_DIR } from '../config.js';
import { getDb, isAdminUser } from '../db.js';
import { downloadSaveFromDrive, getDriveConfig, uploadSaveToDrive } from '../driveSync.js';
import { sanitizeFileName } from '../utils/files.js';
import { getActiveUserId } from './users.js';

export function normalizeSaveTitle(title) {
  return String(title || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/\[[^\]]*\]|\([^)]*\)/g, ' ')
    .replace(/\bv?\d+(?:\.\d+){1,3}\b/gi, ' ')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

export function getSharedGameIds(db, gameId) {
  const target = db.prepare('SELECT id, title FROM games WHERE id = ?').get(gameId);
  if (!target) return [gameId];
  const norm = normalizeSaveTitle(target.title);
  if (!norm) return [gameId];
  const ids = new Set([Number(gameId)]);
  const all = db.prepare('SELECT id, title FROM games').all();
  for (const row of all) {
    if (normalizeSaveTitle(row.title) === norm) ids.add(Number(row.id));
  }
  return Array.from(ids);
}

export function getSaveCountMap(db, userId) {
  const byTitle = new Map();
  const byId = new Map();
  const hasUsers = (db.prepare('SELECT COUNT(*) as c FROM users').get()?.c || 0) > 0;
  if (!userId && hasUsers) return { byTitle, byId };
  const rows = userId
    ? db
        .prepare(
          'SELECT g.id, g.title, COUNT(s.id) AS c FROM saves s JOIN games g ON g.id = s.game_id WHERE s.user_id = ? GROUP BY s.game_id'
        )
        .all(userId)
    : db
        .prepare(
          'SELECT g.id, g.title, COUNT(s.id) AS c FROM saves s JOIN games g ON g.id = s.game_id GROUP BY s.game_id'
        )
        .all();
  for (const r of rows) {
    const cnt = Number(r.c || 0);
    byId.set(Number(r.id), (byId.get(Number(r.id)) || 0) + cnt);
    const norm = normalizeSaveTitle(r.title);
    if (norm) byTitle.set(norm, (byTitle.get(norm) || 0) + cnt);
  }
  return { byTitle, byId };
}

export default async function savesRoutes(app) {
  // List all recent saves across all games (strictly scoped to active user profile if set)
  app.get('/api/saves', async (req) => {
    const limit = Math.min(Number(req.query?.limit || 50), 200);
    const userId = getActiveUserId(req);
    const db = getDb();
    const hasUsers = (db.prepare('SELECT COUNT(*) as c FROM users').get()?.c || 0) > 0;
    if (!userId && hasUsers) return { saves: [] };
    const saves = userId
      ? db
          .prepare(`
            SELECT s.*, g.title AS game_title, g.platform AS game_platform, g.cover_url, g.local_cover_path
            FROM saves s
            JOIN games g ON g.id = s.game_id
            WHERE s.user_id = ?
            ORDER BY s.created_at DESC, s.id DESC
            LIMIT ?
          `)
          .all(userId, limit)
      : db
          .prepare(`
            SELECT s.*, g.title AS game_title, g.platform AS game_platform, g.cover_url, g.local_cover_path
            FROM saves s
            JOIN games g ON g.id = s.game_id
            ORDER BY s.created_at DESC, s.id DESC
            LIMIT ?
          `)
          .all(limit);
    return { saves };
  });

  // List saves for a specific game (shared across copies with the same normalized title)
  app.get('/api/games/:id/saves', async (req, reply) => {
    const gameId = Number(req.params.id);
    const userId = getActiveUserId(req);
    const db = getDb();
    const game = db.prepare('SELECT id, title, save_path_hint FROM games WHERE id = ?').get(gameId);
    if (!game) {
      return reply.code(404).send({ error: 'Juego no encontrado.' });
    }
    const hasUsers = (db.prepare('SELECT COUNT(*) as c FROM users').get()?.c || 0) > 0;
    if (!userId && hasUsers) return { game, saves: [] };
    const sharedIds = getSharedGameIds(db, gameId);
    const placeholders = sharedIds.map(() => '?').join(',');
    const saves = userId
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
    return { game, saves };
  });

  // Upload a new save snapshot: stores on local disk AND mirrors to active profile's Google Drive if configured
  app.post('/api/games/:id/saves', async (req, reply) => {
    const gameId = Number(req.params.id);
    const userId = getActiveUserId(req);
    const db = getDb();
    const game = db.prepare('SELECT id, title FROM games WHERE id = ?').get(gameId);
    if (!game) {
      return reply.code(404).send({ error: 'Juego no encontrado.' });
    }

    const parts = req.parts();
    let slotName = 'Principal';
    let deviceName = 'Web';
    let notes = '';
    let savedFile = null;

    const gameSaveDir = path.join(SAVES_DIR, `game_${gameId}`);
    fs.mkdirSync(gameSaveDir, { recursive: true });

    for await (const part of parts) {
      if (part.type === 'field') {
        if (part.fieldname === 'slot_name' && part.value.trim()) slotName = part.value.trim();
        if (part.fieldname === 'device_name' && part.value.trim()) deviceName = part.value.trim();
        if (part.fieldname === 'notes') notes = part.value.trim();
      } else if (part.type === 'file' && !savedFile) {
        const originalName = part.filename || 'save.zip';
        const safeName = sanitizeFileName(originalName);
        const storedName = `${Date.now()}_${safeName}`;
        const storedPath = path.join(gameSaveDir, storedName);

        const hash = crypto.createHash('sha256');
        let bytes = 0;
        const meter = new Transform({
          transform(chunk, _enc, cb) {
            bytes += chunk.length;
            hash.update(chunk);
            cb(null, chunk);
          },
        });

        await pipeline(part.file, meter, fs.createWriteStream(storedPath));
        savedFile = {
          fileName: originalName,
          storedPath,
          sizeBytes: bytes,
          sha256: hash.digest('hex'),
        };
      }
    }

    if (!savedFile) {
      return reply.code(400).send({ error: 'No se recibió ningún archivo de partida guardada.' });
    }

    // Mirror to active profile's Google Drive (non-fatal if offline; local copy is always safe)
    let driveFileId = '';
    let driveUrl = '';
    let driveError = '';
    try {
      const driveRes = await uploadSaveToDrive({
        filePath: savedFile.storedPath,
        fileName: savedFile.fileName,
        gameTitle: game.title,
        slotName,
        sha256: savedFile.sha256,
        userId,
      });
      if (driveRes) {
        driveFileId = driveRes.drive_file_id || '';
        driveUrl = driveRes.drive_url || '';
      }
    } catch (err) {
      driveError = err.message;
      app.log.warn(`Google Drive mirror failed for game ${gameId}: ${err.message}`);
    }

    const info = db
      .prepare(`
        INSERT INTO saves (game_id, user_id, slot_name, device_name, file_name, stored_path, size_bytes, sha256, notes, drive_file_id, drive_url)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        gameId,
        userId,
        slotName,
        deviceName,
        savedFile.fileName,
        savedFile.storedPath,
        savedFile.sizeBytes,
        savedFile.sha256,
        notes,
        driveFileId,
        driveUrl
      );

    const save = db.prepare('SELECT * FROM saves WHERE id = ?').get(Number(info.lastInsertRowid));
    return reply.code(201).send({
      save,
      drive_synced: Boolean(driveFileId),
      drive_error: driveError || undefined,
    });
  });

  // Download a save snapshot: prefers profile's Google Drive when configured & available, falls back to local disk
  app.get('/api/saves/:saveId/download', async (req, reply) => {
    const saveId = Number(req.params.saveId);
    const userId = getActiveUserId(req);
    const sourcePref = req.query?.source || 'auto'; // 'auto' | 'drive' | 'local'
    const db = getDb();
    const save = db.prepare('SELECT * FROM saves WHERE id = ?').get(saveId);
    if (!save) {
      return reply.code(404).send({ error: 'Partida guardada no encontrada.' });
    }
    if (userId && save.user_id && Number(save.user_id) !== userId) {
      return reply.code(403).send({ error: 'Esta partida pertenece a otro perfil.' });
    }
    const effectiveUid = userId || save.user_id || null;

    const driveCfg = getDriveConfig(effectiveUid);
    const shouldTryDrive =
      save.drive_file_id &&
      (sourcePref === 'drive' || (sourcePref === 'auto' && driveCfg.enabled && driveCfg.preferDrive));

    if (shouldTryDrive) {
      try {
        const buffer = await downloadSaveFromDrive(save.drive_file_id, effectiveUid);
        if (buffer) {
          reply.header('X-GameFin-Source', 'google-drive');
          reply.header('Content-Type', 'application/octet-stream');
          reply.header('Content-Length', buffer.length);
          reply.header(
            'Content-Disposition',
            `attachment; filename*=UTF-8''${encodeURIComponent(save.file_name)}`
          );
          return reply.send(buffer);
        }
      } catch (err) {
        app.log.warn(`Google Drive download failed, falling back to local disk: ${err.message}`);
        if (sourcePref === 'drive') {
          return reply.code(502).send({ error: `Error descargando desde Google Drive: ${err.message}` });
        }
      }
    }

    if (!fs.existsSync(save.stored_path)) {
      return reply.code(404).send({ error: 'El archivo local de la partida no existe en disco.' });
    }

    const stat = fs.statSync(save.stored_path);
    reply.header('X-GameFin-Source', 'local-disk');
    reply.header('Content-Type', 'application/octet-stream');
    reply.header('Content-Length', stat.size);
    reply.header(
      'Content-Disposition',
      `attachment; filename*=UTF-8''${encodeURIComponent(save.file_name)}`
    );
    return reply.send(fs.createReadStream(save.stored_path));
  });

  // Delete a save snapshot
  app.delete('/api/saves/:saveId', async (req, reply) => {
    const saveId = Number(req.params.saveId);
    const userId = getActiveUserId(req);
    const db = getDb();
    const save = db.prepare('SELECT * FROM saves WHERE id = ?').get(saveId);
    if (!save) {
      return reply.code(404).send({ error: 'Partida guardada no encontrada.' });
    }
    if (userId && save.user_id && Number(save.user_id) !== userId && !isAdminUser(userId)) {
      return reply.code(403).send({ error: 'No podés borrar una partida de otro perfil.' });
    }
    try {
      if (fs.existsSync(save.stored_path)) fs.unlinkSync(save.stored_path);
    } catch {
      // ignore disk cleanup errors
    }
    db.prepare('DELETE FROM saves WHERE id = ?').run(saveId);
    return { ok: true };
  });
}
