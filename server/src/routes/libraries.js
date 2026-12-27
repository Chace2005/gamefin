import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { getDb, isAdminUser } from '../db.js';
import {
  ensureDriveSubfolderPath,
  extractDriveFolderId,
  getFreshDriveAccessToken,
  inferPlatformFromFolderName,
  listDriveFolder,
} from '../driveSync.js';
import { scanAllLibraries, scanLibrary } from '../scanner.js';

function detectFilesystemRoots() {
  const roots = [];
  const addRoot = (name, p, kind = 'disk') => {
    try {
      if (p && fs.existsSync(p) && fs.statSync(p).isDirectory()) {
        let readable = true;
        try {
          fs.readdirSync(p);
        } catch {
          readable = false;
        }
        if (!roots.some((r) => r.path === p)) {
          roots.push({ name, path: p, kind, readable });
        }
      }
    } catch {
      // ignore inaccessible root
    }
  };

  if (process.platform === 'win32') {
    for (let code = 67; code <= 90; code += 1) {
      const letter = String.fromCharCode(code);
      addRoot(`Disco (${letter}:)`, `${letter}:\\`, letter === 'C' ? 'internal' : 'usb');
    }
    addRoot('Carpeta de Usuario', os.homedir(), 'home');
    return roots;
  }

  // Android / Linux USB & SD mounts
  if (fs.existsSync('/storage')) {
    try {
      for (const ent of fs.readdirSync('/storage', { withFileTypes: true })) {
        if (!ent.isDirectory() || ent.name === 'self' || ent.name === 'emulated') continue;
        addRoot(`Disco USB / SD (${ent.name})`, path.join('/storage', ent.name), 'usb');
      }
    } catch {}
    addRoot('Almacenamiento Interno', '/storage/emulated/0', 'internal');
  }

  for (const mountParent of ['/media', '/mnt', '/run/media']) {
    if (!fs.existsSync(mountParent)) continue;
    try {
      for (const ent of fs.readdirSync(mountParent, { withFileTypes: true })) {
        if (!ent.isDirectory()) continue;
        const sub = path.join(mountParent, ent.name);
        addRoot(`Volumen (${ent.name})`, sub, 'usb');
        try {
          for (const inner of fs.readdirSync(sub, { withFileTypes: true })) {
            if (inner.isDirectory()) {
              addRoot(`Volumen (${inner.name})`, path.join(sub, inner.name), 'usb');
            }
          }
        } catch {}
      }
    } catch {}
  }

  addRoot('Carpeta Principal (Home)', os.homedir(), 'home');
  addRoot('Raíz del Sistema (/)', '/', 'root');
  return roots;
}

export default async function librariesRoutes(app) {
  app.get('/api/fs/browse', async (req, reply) => {
    const roots = detectFilesystemRoots();
    const rawPath = String(req.query?.path || '').trim();
    if (!rawPath) {
      return {
        roots,
        current_path: '',
        parent_path: '',
        entries: roots.map((r) => ({
          name: r.name,
          path: r.path,
          readable: r.readable,
          kind: r.kind,
          item_count: null,
        })),
      };
    }

    const resolved = path.resolve(rawPath);
    if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
      return reply.code(404).send({ error: `La carpeta no existe: ${resolved}` });
    }

    let dirents;
    try {
      dirents = fs.readdirSync(resolved, { withFileTypes: true });
    } catch (err) {
      return reply.code(403).send({
        error: `Sin permiso para abrir "${resolved}". En Android concedé "Acceso a todos los archivos" en GameFin Server.`,
      });
    }

    const entries = [];
    for (const ent of dirents) {
      if (!ent.isDirectory() || ent.name.startsWith('.')) continue;
      const full = path.join(resolved, ent.name);
      let readable = true;
      let itemCount = 0;
      try {
        const sub = fs.readdirSync(full);
        itemCount = sub.filter((n) => !n.startsWith('.')).length;
      } catch {
        readable = false;
      }
      entries.push({ name: ent.name, path: full, readable, item_count: itemCount });
    }
    entries.sort((a, b) => a.name.localeCompare(b.name, 'es', { sensitivity: 'base' }));

    const parsed = path.parse(resolved);
    const isDriveRoot = resolved === parsed.root || roots.some((r) => r.path === resolved && r.kind === 'usb');
    const parentPath = isDriveRoot ? '' : path.dirname(resolved);

    return {
      roots,
      current_path: resolved,
      parent_path: parentPath === resolved ? '' : parentPath,
      entries,
    };
  });

  app.post('/api/fs/mkdir', async (req, reply) => {
    const parentPath = String(req.body?.parent_path || '').trim();
    const folderName = String(req.body?.name || '').trim();
    if (!parentPath || !folderName) {
      return reply.code(400).send({ error: 'Indicá la carpeta base y el nombre de la nueva carpeta.' });
    }
    if (/[/\\]|\.\./.test(folderName)) {
      return reply.code(400).send({ error: 'Nombre de carpeta inválido.' });
    }
    const target = path.join(path.resolve(parentPath), folderName);
    try {
      fs.mkdirSync(target, { recursive: true });
      return reply.code(201).send({ ok: true, name: folderName, path: target });
    } catch (err) {
      return reply.code(400).send({ error: `No se pudo crear la carpeta: ${err.message}` });
    }
  });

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
    const db = getDb();
    const hasUsers = (db.prepare('SELECT COUNT(*) as c FROM users').get()?.c || 0) > 0;
    const rawUid = Number(req.headers['x-gamefin-user'] || req.query?.user_id || 0);
    if (hasUsers && rawUid > 0 && !isAdminUser(rawUid)) {
      return reply.code(403).send({ error: 'Solo el administrador puede agregar bibliotecas.' });
    }
    const { name, path: libPath, kind: rawKind = 'mixed', platform_hint: rawPlat = '' } = req.body || {};
    if (!name || !libPath) {
      return reply.code(400).send({ error: 'Los campos "name" y "path" son obligatorios.' });
    }

    const isDrive =
      rawKind === 'gdrive' ||
      String(libPath).startsWith('gdrive://') ||
      String(libPath).includes('drive.google.com/');

    let resolvedPath = '';
    let kind = rawKind;
    let platformHint = String(rawPlat || '').trim();
    if (isDrive) {
      const folderId = extractDriveFolderId(libPath);
      if (!folderId) {
        return reply.code(400).send({ error: 'ID o enlace de carpeta de Google Drive inválido.' });
      }
      kind = 'gdrive';
      if (!platformHint) platformHint = inferPlatformFromFolderName(name);
      resolvedPath = `gdrive://${folderId}`;
    } else {
      resolvedPath = path.resolve(libPath);
      if (!fs.existsSync(resolvedPath) || !fs.statSync(resolvedPath).isDirectory()) {
        return reply.code(400).send({
          error: `La carpeta no existe o no es accesible: ${resolvedPath}`,
        });
      }
    }

    try {
      const info = db
        .prepare(
          'INSERT INTO libraries (name, path, kind, platform_hint) VALUES (?, ?, ?, ?)'
        )
        .run(name.trim(), resolvedPath, kind, platformHint);

      const id = Number(info.lastInsertRowid);
      const scanResult = await scanLibrary(id);
      const library = db.prepare('SELECT * FROM libraries WHERE id = ?').get(id);
      return reply.code(201).send({ library, scanResult });
    } catch (err) {
      if (String(err.message).includes('UNIQUE')) {
        return reply.code(409).send({ error: 'Esa carpeta ya está registrada como biblioteca.' });
      }
      throw err;
    }
  });

  app.post('/api/libraries/import-drive-root', async (req, reply) => {
    const db = getDb();
    const hasUsers = (db.prepare('SELECT COUNT(*) as c FROM users').get()?.c || 0) > 0;
    const rawUid = Number(req.headers['x-gamefin-user'] || req.query?.user_id || 0);
    if (hasUsers && !isAdminUser(rawUid)) {
      return reply.code(403).send({ error: 'Solo el administrador puede importar bibliotecas de Google Drive.' });
    }
    const rawFolder = String(req.body?.folder || req.body?.folder_id || '').trim();
    const rootId = extractDriveFolderId(rawFolder);
    if (!rootId) {
      return reply.code(400).send({ error: 'Pegá el enlace o ID de tu carpeta raíz (ej. 0Games) en Google Drive.' });
    }
    try {
      const listing = await listDriveFolder(db, rootId, rawUid || null);
      const existingByPath = new Map(
        db.prepare('SELECT id, path FROM libraries').all().map((l) => [l.path, l.id])
      );
      const imported = [];
      let totalGames = 0;
      for (const sub of listing.folders || []) {
        const low = String(sub.name || '').toLowerCase().trim();
        if (low === 'savegame' || low === 'savegames' || low === '0savegames' || low.startsWith('.')) continue;
        const gPath = `gdrive://${sub.id}`;
        const plat = inferPlatformFromFolderName(sub.name);
        let libId = existingByPath.get(gPath);
        if (!libId) {
          const info = db
            .prepare('INSERT INTO libraries (name, path, kind, platform_hint) VALUES (?, ?, ?, ?)')
            .run(sub.name, gPath, 'gdrive', plat);
          libId = Number(info.lastInsertRowid);
        }
        let scanRes = { total: 0 };
        try {
          scanRes = await scanLibrary(libId);
        } catch {}
        totalGames += Number(scanRes.total || 0);
        imported.push({ id: libId, name: sub.name, path: gPath, platform_hint: plat, games: Number(scanRes.total || 0) });
      }
      return { ok: true, imported, count: imported.length, total_games: totalGames };
    } catch (err) {
      return reply.code(400).send({ error: err.message });
    }
  });

  app.post('/api/libraries/:id/drive-upload-token', async (req, reply) => {
    const db = getDb();
    const hasUsers = (db.prepare('SELECT COUNT(*) as c FROM users').get()?.c || 0) > 0;
    const rawUid = Number(req.headers['x-gamefin-user'] || req.query?.user_id || 0);
    if (hasUsers && !isAdminUser(rawUid)) {
      return reply.code(403).send({ error: 'Solo el administrador puede subir juegos a Google Drive.' });
    }
    const id = Number(req.params.id);
    const lib = db.prepare('SELECT * FROM libraries WHERE id = ?').get(id);
    if (!lib) return reply.code(404).send({ error: 'Biblioteca no encontrada.' });
    if (lib.kind !== 'gdrive' && !String(lib.path || '').startsWith('gdrive://')) {
      return reply.code(400).send({ error: 'Esta biblioteca no es de Google Drive.' });
    }
    try {
      const subfolder = String(req.body?.subfolder || '').trim();
      const baseFolderId = extractDriveFolderId(lib.path);
      const token = await getFreshDriveAccessToken(db, rawUid || null);
      const folderId = subfolder
        ? await ensureDriveSubfolderPath(token, baseFolderId, subfolder)
        : baseFolderId;
      return { ok: true, library_id: id, library_name: lib.name, folder_id: folderId, access_token: token };
    } catch (err) {
      return reply.code(502).send({ error: err.message });
    }
  });

  app.patch('/api/libraries/:id', async (req, reply) => {
    const db = getDb();
    const hasUsers = (db.prepare('SELECT COUNT(*) as c FROM users').get()?.c || 0) > 0;
    const rawUid = Number(req.headers['x-gamefin-user'] || req.query?.user_id || 0);
    if (hasUsers && !isAdminUser(rawUid)) {
      return reply.code(403).send({ error: 'Solo el administrador puede renombrar bibliotecas.' });
    }
    const id = Number(req.params.id);
    const name = String(req.body?.name || '').trim();
    if (!name) return reply.code(400).send({ error: 'El nombre de la biblioteca no puede estar vacío.' });
    const res = db.prepare('UPDATE libraries SET name = ? WHERE id = ?').run(name, id);
    if (res.changes === 0) return reply.code(404).send({ error: 'Biblioteca no encontrada.' });
    const library = db.prepare('SELECT * FROM libraries WHERE id = ?').get(id);
    return { ok: true, library };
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

  app.addContentTypeParser('application/octet-stream', (req, payload, done) => {
    done(null, payload);
  });

  app.get('/api/libraries/:id/upload-status', async (req, reply) => {
    const id = Number(req.params.id);
    const db = getDb();
    const lib = db.prepare('SELECT * FROM libraries WHERE id = ?').get(id);
    if (!lib) return reply.code(404).send({ error: 'Biblioteca no encontrada.' });
    const rawName = String(req.query?.filename || '').trim();
    const safeName = rawName.replace(/[/\\:*?"<>|]/g, '_').trim();
    if (!safeName || safeName === '.' || safeName === '..') {
      return reply.code(400).send({ error: 'Nombre de archivo inválido.' });
    }
    const partPath = path.join(lib.path, `${safeName}.gamefin.part`);
    const finalPath = path.join(lib.path, safeName);
    let partBytes = 0;
    try { if (fs.existsSync(partPath)) partBytes = fs.statSync(partPath).size; } catch {}
    return { ok: true, filename: safeName, exists: fs.existsSync(finalPath), part_bytes: partBytes };
  });

  app.post('/api/libraries/:id/upload-game', async (req, reply) => {
    const id = Number(req.params.id);
    const db = getDb();
    const hasUsers = (db.prepare('SELECT COUNT(*) as c FROM users').get()?.c || 0) > 0;
    const rawUid = Number(req.headers['x-gamefin-user'] || req.query?.user_id || 0);
    const isAdmin = rawUid > 0 && Boolean(db.prepare('SELECT 1 FROM users WHERE id = ? AND is_admin = 1').get(rawUid));
    if (hasUsers && !isAdmin) {
      return reply.code(403).send({ error: 'Solo el administrador puede subir juegos al servidor.' });
    }
    const lib = db.prepare('SELECT * FROM libraries WHERE id = ?').get(id);
    if (!lib) {
      return reply.code(404).send({ error: 'Biblioteca no encontrada.' });
    }
    const rawName = String(req.query?.filename || '').trim();
    const safeName = rawName.replace(/[/\\:*?"<>|]/g, '_').trim();
    if (!safeName || safeName === '.' || safeName === '..') {
      return reply.code(400).send({ error: 'Nombre de archivo inválido.' });
    }
    if (!fs.existsSync(lib.path) || !fs.statSync(lib.path).isDirectory()) {
      return reply.code(400).send({ error: `La carpeta de biblioteca no es accesible: ${lib.path}` });
    }
    const reqOffset = Math.max(0, Number(req.query?.offset || 0) || 0);
    const partPath = path.join(lib.path, `${safeName}.gamefin.part`);
    const finalPath = path.join(lib.path, safeName);
    let appendMode = false;
    if (reqOffset > 0 && fs.existsSync(partPath)) {
      try {
        const curSize = fs.statSync(partPath).size;
        if (curSize === reqOffset) appendMode = true;
      } catch {}
    }
    try {
      const stream = req.body && typeof req.body.pipe === 'function' ? req.body : req.raw;
      await pipeline(stream, fs.createWriteStream(partPath, { flags: appendMode ? 'a' : 'w' }));
      if (fs.existsSync(finalPath)) fs.rmSync(finalPath, { force: true });
      fs.renameSync(partPath, finalPath);
      const sizeBytes = fs.statSync(finalPath).size;
      let scanResult = null;
      try { scanResult = scanLibrary(id); } catch {}
      return { ok: true, filename: safeName, size_bytes: sizeBytes, resumed: appendMode, scanResult };
    } catch (err) {
      // Keep partPath intact so client can resume from part_bytes on retry
      return reply.code(500).send({ error: err.message || 'Error guardando el archivo.' });
    }
  });

  app.post('/api/maintenance/clean-orphans', async () => {
    const db = getDb();
    const libs = db.prepare('SELECT path FROM libraries').all();
    let count = 0;
    let freedBytes = 0;
    for (const lib of libs) {
      if (!lib.path || !fs.existsSync(lib.path)) continue;
      try {
        for (const ent of fs.readdirSync(lib.path, { withFileTypes: true })) {
          if (ent.isFile() && /\.(gamefin\.part|zip\.part)$/i.test(ent.name)) {
            const full = path.join(lib.path, ent.name);
            try {
              const sz = fs.statSync(full).size;
              fs.rmSync(full, { force: true });
              count++;
              freedBytes += sz;
            } catch {}
          }
        }
      } catch {}
    }
    return { ok: true, count, freed_bytes: freedBytes };
  });

  app.post('/api/libraries/:id/scan', async (req, reply) => {
    const id = Number(req.params.id);
    try {
      const result = await scanLibrary(id);
      return { result };
    } catch (err) {
      return reply.code(400).send({ error: err.message });
    }
  });

  app.post('/api/libraries/scan-all', async () => {
    const results = await scanAllLibraries();
    return { results };
  });

  app.get('/api/stats', async (req) => {
    const db = getDb();
    const rawUid = req.headers['x-gamefin-user'] || req.query?.user_id;
    const userId = Number.isInteger(Number(rawUid)) && Number(rawUid) > 0 ? Number(rawUid) : null;
    const hasUsers = (db.prepare('SELECT COUNT(*) as c FROM users').get()?.c || 0) > 0;
    const games = userId
      ? db
          .prepare(
            "SELECT COUNT(*) as count, COALESCE(SUM(size_bytes), 0) as size_bytes FROM games WHERE is_missing = 0 AND (game_type != 'external' OR owner_user_id = ?)"
          )
          .get(userId)
      : db
          .prepare(
            'SELECT COUNT(*) as count, COALESCE(SUM(size_bytes), 0) as size_bytes FROM games WHERE is_missing = 0'
          )
          .get();
    const libraries = db.prepare('SELECT COUNT(*) as count FROM libraries').get();
    const saves = userId
      ? db
          .prepare(
            'SELECT COUNT(*) as count, COALESCE(SUM(size_bytes), 0) as size_bytes FROM saves WHERE user_id = ?'
          )
          .get(userId)
      : hasUsers
      ? { count: 0, size_bytes: 0 }
      : db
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
