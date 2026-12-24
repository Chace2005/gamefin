import fs from 'node:fs';
import path from 'node:path';
import { getDb } from '../db.js';
import { scanAllLibraries, scanLibrary } from '../scanner.js';

export default async function librariesRoutes(app) {
  app.get('/api/libraries', async () => {
    const db = getDb();
    const libraries = db
      .prepare(`
        SELECT l.*,
               COUNT(DISTINCT g.id) AS game_count,
               COALESCE(SUM(g.size_bytes), 0) AS total_size_bytes
        FROM libraries l
        LEFT JOIN games g ON g.library_id = l.id AND g.is_missing = 0
        GROUP BY l.id
        ORDER BY l.name ASC
      `)
      .all();

    return { libraries };
  });

  app.post('/api/libraries', async (req, reply) => {
    const { name, path: libPath, kind = 'mixed', platform_hint = '' } = req.body || {};
    if (!name || !libPath) {
      return reply.code(400).send({ error: 'Los campos "name" y "path" son obligatorios.' });
    }

    const resolvedPath = path.resolve(libPath);
    if (!fs.existsSync(resolvedPath) || !fs.statSync(resolvedPath).isDirectory()) {
      return reply.code(400).send({
        error: `La carpeta no existe o no es accesible: ${resolvedPath}`,
      });
    }

    const db = getDb();
    try {
      const info = db
        .prepare(
          'INSERT INTO libraries (name, path, kind, platform_hint) VALUES (?, ?, ?, ?)'
        )
        .run(name.trim(), resolvedPath, kind, platform_hint.trim());

      const id = Number(info.lastInsertRowid);
      const scanResult = scanLibrary(id);
      const library = db.prepare('SELECT * FROM libraries WHERE id = ?').get(id);
      return reply.code(201).send({ library, scanResult });
    } catch (err) {
      if (String(err.message).includes('UNIQUE')) {
        return reply.code(409).send({ error: 'Esa carpeta ya está registrada como biblioteca.' });
      }
      throw err;
    }
  });

  app.delete('/api/libraries/:id', async (req, reply) => {
    const id = Number(req.params.id);
    const db = getDb();
    const res = db.prepare('DELETE FROM libraries WHERE id = ?').run(id);
    if (res.changes === 0) {
      return reply.code(404).send({ error: 'Biblioteca no encontrada.' });
    }
    return { ok: true };
  });

  app.post('/api/libraries/:id/scan', async (req, reply) => {
    const id = Number(req.params.id);
    try {
      const result = scanLibrary(id);
      return { result };
    } catch (err) {
      return reply.code(400).send({ error: err.message });
    }
  });

  app.post('/api/libraries/scan-all', async () => {
    const results = scanAllLibraries();
    return { results };
  });

  app.get('/api/stats', async () => {
    const db = getDb();
    const games = db
      .prepare(
        'SELECT COUNT(*) as count, COALESCE(SUM(size_bytes), 0) as size_bytes FROM games WHERE is_missing = 0'
      )
      .get();
    const libraries = db.prepare('SELECT COUNT(*) as count FROM libraries').get();
    const saves = db
      .prepare('SELECT COUNT(*) as count, COALESCE(SUM(size_bytes), 0) as size_bytes FROM saves')
      .get();
    const byType = db
      .prepare(
        'SELECT game_type, COUNT(*) as count FROM games WHERE is_missing = 0 GROUP BY game_type'
      )
      .all();

    return {
      games_count: games.count,
      games_size_bytes: games.size_bytes,
      libraries_count: libraries.count,
      saves_count: saves.count,
      saves_size_bytes: saves.size_bytes,
      by_type: byType,
    };
  });
}
