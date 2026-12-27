import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { getDb, isAdminUser } from '../db.js';
import { scanLibrary } from '../scanner.js';
import { isSubPath, sanitizeFileName } from '../utils/files.js';
import { getActiveUserId } from './users.js';

// In-memory active chunked upload sessions
const activeUploads = new Map();

export default async function uploadsRoutes(app) {
  // 1. Initialize a chunked upload directly onto the library disk (Admin only)
  app.post('/api/uploads/init', async (req, reply) => {
    const db = getDb();
    const hasUsers = (db.prepare('SELECT COUNT(*) as c FROM users').get()?.c || 0) > 0;
    const reqUid = getActiveUserId(req);
    if (hasUsers && !isAdminUser(reqUid)) {
      return reply.code(403).send({ error: 'Solo el administrador puede subir juegos al servidor.' });
    }
    const { library_id, subfolder = '', file_name, total_size = 0 } = req.body || {};
    if (!library_id || !file_name) {
      return reply.code(400).send({ error: 'Faltan library_id o file_name.' });
    }
    const lib = db.prepare('SELECT * FROM libraries WHERE id = ?').get(Number(library_id));
    if (!lib) {
      return reply.code(404).send({ error: 'Biblioteca no encontrada.' });
    }

    const cleanSub = String(subfolder)
      .split(/[/\\]+/)
      .filter((s) => s && s !== '.' && s !== '..')
      .map((s) => sanitizeFileName(s))
      .join(path.sep);

    const safeFile = sanitizeFileName(path.basename(file_name));
    const destDir = cleanSub ? path.join(lib.path, cleanSub) : lib.path;

    if (!isSubPath(lib.path, destDir)) {
      return reply.code(400).send({ error: 'Subcarpeta inválida.' });
    }

    try {
      fs.mkdirSync(destDir, { recursive: true });
    } catch (err) {
      return reply.code(400).send({
        error: `No se puede escribir en el disco de la biblioteca (${err.message}). Verificá permisos de escritura.`,
      });
    }

    const finalPath = path.join(destDir, safeFile);
    const tempPath = `${finalPath}.gamefin-uploading-${Date.now()}`;
    fs.writeFileSync(tempPath, Buffer.alloc(0));

    const uploadId = crypto.randomUUID();
    activeUploads.set(uploadId, {
      uploadId,
      libraryId: lib.id,
      finalPath,
      tempPath,
      totalSize: Number(total_size),
      receivedBytes: 0,
      createdAt: Date.now(),
    });

    return reply.code(201).send({ upload_id: uploadId, final_path: finalPath });
  });

  // 2. Append a binary chunk (application/octet-stream or multipart)
  app.post('/api/uploads/:uploadId/chunk', async (req, reply) => {
    const session = activeUploads.get(req.params.uploadId);
    if (!session) {
      return reply.code(404).send({ error: 'Sesión de subida no encontrada o expirada.' });
    }

    const part = await req.file();
    if (!part) {
      return reply.code(400).send({ error: 'No se recibió el bloque de datos.' });
    }

    await pipeline(part.file, fs.createWriteStream(session.tempPath, { flags: 'a' }));
    const stat = fs.statSync(session.tempPath);
    session.receivedBytes = stat.size;

    return {
      ok: true,
      received_bytes: session.receivedBytes,
      total_size: session.totalSize,
    };
  });

  // 3. Finalize upload and automatically rescan the library
  app.post('/api/uploads/:uploadId/complete', async (req, reply) => {
    const session = activeUploads.get(req.params.uploadId);
    if (!session) {
      return reply.code(404).send({ error: 'Sesión de subida no encontrada.' });
    }

    fs.renameSync(session.tempPath, session.finalPath);
    activeUploads.delete(req.params.uploadId);

    let scanResult = null;
    try {
      scanResult = scanLibrary(session.libraryId);
    } catch {
      // ignore scan error
    }

    return {
      ok: true,
      final_path: session.finalPath,
      size_bytes: session.receivedBytes,
      scanResult,
    };
  });

  // Cancel & clean up temp file
  app.delete('/api/uploads/:uploadId', async (req) => {
    const session = activeUploads.get(req.params.uploadId);
    if (session) {
      try {
        if (fs.existsSync(session.tempPath)) fs.unlinkSync(session.tempPath);
      } catch {
        // ignore
      }
      activeUploads.delete(req.params.uploadId);
    }
    return { ok: true };
  });
}
