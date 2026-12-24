import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { SAVES_DIR } from '../config.js';
import { getDb } from '../db.js';
import { sanitizeFileName } from '../utils/files.js';

export default async function savesRoutes(app) {
  // List all recent saves across all games
  app.get('/api/saves', async (req) => {
    const limit = Math.min(Number(req.query?.limit || 50), 200);
    const db = getDb();
    const saves = db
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

  // List saves for a specific game
  app.get('/api/games/:id/saves', async (req, reply) => {
    const gameId = Number(req.params.id);
    const db = getDb();
    const game = db.prepare('SELECT id, title, save_path_hint FROM games WHERE id = ?').get(gameId);
    if (!game) {
      return reply.code(404).send({ error: 'Juego no encontrado.' });
    }
    const saves = db
      .prepare('SELECT * FROM saves WHERE game_id = ? ORDER BY created_at DESC, id DESC')
      .all(gameId);
    return { game, saves };
  });

  // Upload a new save snapshot for a game (multipart form-data)
  app.post('/api/games/:id/saves', async (req, reply) => {
    const gameId = Number(req.params.id);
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

    const info = db
      .prepare(`
        INSERT INTO saves (game_id, slot_name, device_name, file_name, stored_path, size_bytes, sha256, notes)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        gameId,
        slotName,
        deviceName,
        savedFile.fileName,
        savedFile.storedPath,
        savedFile.sizeBytes,
        savedFile.sha256,
        notes
      );

    const save = db.prepare('SELECT * FROM saves WHERE id = ?').get(Number(info.lastInsertRowid));
    return reply.code(201).send({ save });
  });

  // Download a save snapshot
  app.get('/api/saves/:saveId/download', async (req, reply) => {
    const saveId = Number(req.params.saveId);
    const db = getDb();
    const save = db.prepare('SELECT * FROM saves WHERE id = ?').get(saveId);
    if (!save || !fs.existsSync(save.stored_path)) {
      return reply.code(404).send({ error: 'Partida guardada no encontrada.' });
    }

    const stat = fs.statSync(save.stored_path);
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
    const db = getDb();
    const save = db.prepare('SELECT * FROM saves WHERE id = ?').get(saveId);
    if (!save) {
      return reply.code(404).send({ error: 'Partida guardada no encontrada.' });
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
