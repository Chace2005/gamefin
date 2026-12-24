import fs from 'node:fs';
import path from 'node:path';
import archiver from 'archiver';
import { getDb } from '../db.js';
import { sanitizeFileName } from '../utils/files.js';

function streamFileWithRange(req, reply, filePath, downloadName) {
  if (!fs.existsSync(filePath)) {
    return reply.code(404).send({ error: 'El archivo ya no existe en el disco.' });
  }

  const stat = fs.statSync(filePath);
  const totalSize = stat.size;
  const safeName = encodeURIComponent(downloadName || path.basename(filePath));

  reply.header('Accept-Ranges', 'bytes');
  reply.header('Content-Disposition', `attachment; filename*=UTF-8''${safeName}`);
  reply.header('Content-Type', 'application/octet-stream');

  const rangeHeader = req.headers.range;
  if (rangeHeader) {
    const match = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader);
    if (!match) {
      return reply.code(416).header('Content-Range', `bytes */${totalSize}`).send();
    }
    const start = match[1] ? Number(match[1]) : 0;
    const end = match[2] ? Math.min(Number(match[2]), totalSize - 1) : totalSize - 1;

    if (start >= totalSize || end < start) {
      return reply.code(416).header('Content-Range', `bytes */${totalSize}`).send();
    }

    const chunkSize = end - start + 1;
    reply.code(206);
    reply.header('Content-Range', `bytes ${start}-${end}/${totalSize}`);
    reply.header('Content-Length', chunkSize);
    return reply.send(fs.createReadStream(filePath, { start, end }));
  }

  reply.header('Content-Length', totalSize);
  return reply.send(fs.createReadStream(filePath));
}

export default async function downloadsRoutes(app) {
  // Download a single indexed file with HTTP Range (pause/resume) support
  app.get('/api/files/:fileId/download', async (req, reply) => {
    const fileId = Number(req.params.fileId);
    const db = getDb();
    const file = db.prepare('SELECT * FROM game_files WHERE id = ?').get(fileId);
    if (!file) {
      return reply.code(404).send({ error: 'Archivo no encontrado.' });
    }
    return streamFileWithRange(req, reply, file.abs_path, file.file_name);
  });

  // Download an entire game: direct stream if single file, or on-the-fly ZIP stream if folder
  app.get('/api/games/:id/download', async (req, reply) => {
    const id = Number(req.params.id);
    const db = getDb();
    const game = db.prepare('SELECT * FROM games WHERE id = ?').get(id);
    if (!game) {
      return reply.code(404).send({ error: 'Juego no encontrado.' });
    }
    if (!fs.existsSync(game.abs_path)) {
      return reply.code(404).send({ error: 'La carpeta o archivo del juego no existe en disco.' });
    }

    const stat = fs.statSync(game.abs_path);
    if (stat.isFile()) {
      return streamFileWithRange(req, reply, game.abs_path, path.basename(game.abs_path));
    }

    // Stream directory as ZIP on the fly (store mode level 0 for max LAN speed!)
    const zipName = `${sanitizeFileName(game.title)}.zip`;
    reply.hijack();
    reply.raw.writeHead(200, {
      'Content-Type': 'application/zip',
      'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(zipName)}`,
      'Cache-Control': 'no-store',
    });

    const archive = archiver('zip', { zlib: { level: 0 } });
    archive.on('error', (err) => {
      app.log.error(err, 'ZIP streaming error');
      if (!reply.raw.headersSent) {
        reply.raw.statusCode = 500;
      }
      reply.raw.end();
    });

    req.raw.on('close', () => {
      if (!reply.raw.writableEnded) {
        archive.abort();
      }
    });

    archive.pipe(reply.raw);
    archive.directory(game.abs_path, sanitizeFileName(game.title));
    await archive.finalize();
  });
}
