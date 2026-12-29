import fs from 'node:fs';
import { getUserSetting } from './db.js';

/**
 * Dual-mode Google Drive Cloud Saves connector (scoped per user profile):
 * - Mode 1 (Recommended for tablet/home server): Google Apps Script Web App Bridge
 *   (no expiring OAuth tokens, works identically on Android APK & Node.js)
 * - Mode 2: Direct Google Drive REST API v3 using an OAuth Bearer token + Folder ID
 */
export function getDriveConfig(userId = null) {
  return {
    enabled: getUserSetting(userId, 'drive_enabled', '0') === '1',
    preferDrive: getUserSetting(userId, 'drive_prefer_restore', '1') === '1',
    bridgeUrl: getUserSetting(userId, 'drive_bridge_url', '').trim(),
    bridgeSecret: getUserSetting(userId, 'drive_bridge_secret', '').trim(),
    oauthToken: getUserSetting(userId, 'drive_oauth_token', '').trim(),
    folderId: getUserSetting(userId, 'drive_folder_id', '').trim(),
  };
}

export async function testDriveConnection(userId = null) {
  const cfg = getDriveConfig(userId);
  if (cfg.bridgeUrl) {
    const url = new URL(cfg.bridgeUrl);
    url.searchParams.set('action', 'ping');
    if (cfg.bridgeSecret) url.searchParams.set('secret', cfg.bridgeSecret);
    const res = await fetch(url, { signal: AbortSignal.timeout(15000) });
    const raw = await res.text();
    if (raw.trimStart().startsWith('<')) {
      throw new Error(
        `Apps Script devolvió HTML (HTTP ${res.status}). Verificá que al implementar elegiste "Quién tiene acceso: Cualquier persona" y pegaste la URL /exec.`
      );
    }
    const data = JSON.parse(raw || '{}');
    if (!res.ok || data.error) throw new Error(data.error || `Drive Bridge HTTP ${res.status}`);
    return { ok: true, mode: 'apps_script', message: `✓ Conexión exitosa con Google Apps Script (${data.service || 'GameFin Drive Bridge'}).` };
  }
  if (cfg.oauthToken) {
    const res = await fetch('https://www.googleapis.com/drive/v3/about?fields=user', {
      headers: { Authorization: `Bearer ${cfg.oauthToken}` },
      signal: AbortSignal.timeout(10000),
    });
    if (!res.ok) throw new Error(`OAuth Token rechazado (HTTP ${res.status}).`);
    return { ok: true, mode: 'oauth', message: '✓ Conexión exitosa con Google Drive API v3.' };
  }
  throw new Error('Primero pegá la URL /exec de Apps Script y tocá Guardar configuración.');
}

export async function uploadSaveToDrive({ filePath, fileName, gameTitle, slotName, sha256, userId = null }) {
  const cfg = getDriveConfig(userId);
  if (!cfg.enabled) return null;

  const fileBytes = fs.readFileSync(filePath);
  const largeSave = fileBytes.length > 20 * 1024 * 1024;

  // Mode 1: Google Apps Script Bridge (only for saves <= 20 MB due to Apps Script 50 MB POST limit)
  if (cfg.bridgeUrl && !largeSave) {
    const res = await fetch(cfg.bridgeUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        action: 'upload',
        secret: cfg.bridgeSecret,
        folderId: cfg.folderId,
        gameTitle,
        slotName,
        fileName,
        sha256,
        contentBase64: fileBytes.toString('base64'),
      }),
      signal: AbortSignal.timeout(90000),
    });

    const data = await res.json().catch(() => ({}));
    if (!res.ok || data.error) {
      throw new Error(data.error || `Drive Bridge HTTP ${res.status}`);
    }
    return {
      drive_file_id: data.fileId || '',
      drive_url: data.downloadUrl || data.webViewLink || '',
    };
  }

  // Mode 2: Direct Google Drive REST API v3 multipart upload (OAuth token or Bridge action=token for large saves)
  const directToken = cfg.bridgeUrl
    ? await getFreshDriveAccessToken(getDb(), userId)
    : cfg.oauthToken;
  if (directToken) {
    const safeGame = String(gameTitle || 'Game').replace(/[\\/:*?"<>|]/g, '_').trim() || 'Game';
    let targetFolderId = cfg.folderId || '';
    if (targetFolderId && cfg.bridgeUrl) {
      try {
        targetFolderId = await ensureDriveSubfolderPath(directToken, targetFolderId, safeGame);
      } catch {
        // fallback to root folder
      }
    }
    const metadata = {
      name: cfg.bridgeUrl ? `${slotName}_${fileName}` : `${gameTitle}_${slotName}_${fileName}`,
      ...(targetFolderId ? { parents: [targetFolderId] } : {}),
    };

    const boundary = `gamefin_${Date.now()}`;
    const preamble =
      `--${boundary}\r\n` +
      `Content-Type: application/json; charset=UTF-8\r\n\r\n` +
      `${JSON.stringify(metadata)}\r\n` +
      `--${boundary}\r\n` +
      `Content-Type: application/octet-stream\r\n\r\n`;
    const epilogue = `\r\n--${boundary}--`;

    const body = Buffer.concat([
      Buffer.from(preamble, 'utf8'),
      fileBytes,
      Buffer.from(epilogue, 'utf8'),
    ]);

    const res = await fetch(
      'https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,webViewLink',
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${directToken}`,
          'Content-Type': `multipart/related; boundary=${boundary}`,
        },
        body,
        signal: AbortSignal.timeout(180000),
      }
    );
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.id) {
      throw new Error(data.error?.message || `Google Drive API HTTP ${res.status}`);
    }
    return {
      drive_file_id: data.id,
      drive_url: data.webViewLink || `https://drive.google.com/file/d/${data.id}/view`,
    };
  }

  return null;
}

export async function downloadSaveFromDrive(driveFileId, userId = null) {
  const cfg = getDriveConfig(userId);
  if (!cfg.enabled || !driveFileId) return null;

  // Mode 1: Apps Script Bridge
  if (cfg.bridgeUrl) {
    const url = new URL(cfg.bridgeUrl);
    url.searchParams.set('action', 'download');
    url.searchParams.set('fileId', driveFileId);
    if (cfg.bridgeSecret) url.searchParams.set('secret', cfg.bridgeSecret);

    const res = await fetch(url, { signal: AbortSignal.timeout(60000) });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || data.error || !data.contentBase64) {
      throw new Error(data.error || `Drive Bridge download HTTP ${res.status}`);
    }
    return Buffer.from(data.contentBase64, 'base64');
  }

  // Mode 2: Direct Google Drive REST API v3
  if (cfg.oauthToken) {
    const res = await fetch(
      `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(driveFileId)}?alt=media`,
      {
        headers: { Authorization: `Bearer ${cfg.oauthToken}` },
        signal: AbortSignal.timeout(60000),
      }
    );
    if (!res.ok) {
      throw new Error(`Google Drive download HTTP ${res.status}`);
    }
    return Buffer.from(await res.arrayBuffer());
  }

  return null;
}

let cachedDriveToken = { token: '', key: '', expiresAt: 0 };

export function extractDriveFolderId(raw = '') {
  const trimmed = String(raw || '').trim();
  if (!trimmed) return '';
  const withoutScheme = /^gdrive:\/\//i.test(trimmed)
    ? trimmed.slice('gdrive://'.length).trim().replace(/^\/+|\/+$/g, '')
    : trimmed;
  const m1 = withoutScheme.match(/drive\.google\.com\/(?:drive\/(?:u\/\d+\/)?folders|open\?id=)([a-zA-Z0-9_-]{10,})/);
  if (m1) return m1[1];
  const m2 = withoutScheme.match(/\/folders\/([a-zA-Z0-9_-]{10,})/);
  if (m2) return m2[1];
  return withoutScheme.split('?')[0].split('/')[0].trim();
}

export function inferPlatformFromFolderName(name = '') {
  const low = String(name || '').toLowerCase();
  if (low.includes('switch') || low.includes('nsw')) return 'Nintendo Switch';
  if (low.includes('xbox 360') || low.includes('x360') || low.includes('xbox360')) return 'Xbox 360';
  if (low.includes('xbox')) return 'Xbox';
  if (low.includes('ps5')) return 'PS5';
  if (low.includes('ps4')) return 'PS4';
  if (low.includes('ps3')) return 'PS3';
  if (low.includes('ps2')) return 'PS2';
  if (low.includes('ps1') || low.includes('psx')) return 'PS1';
  if (low.includes('psp')) return 'PSP';
  if (low.includes('vita')) return 'PS Vita';
  if (low.includes('wii u') || low.includes('wiiu')) return 'Wii U';
  if (low.includes('wii')) return 'Wii';
  if (low.includes('gamecube') || low.includes('gcn')) return 'GameCube';
  if (low.includes('3ds')) return 'Nintendo 3DS';
  if (low.includes('nds') || low.includes('nintendo ds')) return 'Nintendo DS';
  if (low.includes('gba')) return 'Game Boy Advance';
  if (low.includes('n64')) return 'Nintendo 64';
  if (low.includes('snes')) return 'SNES';
  if (low.includes('pc') || low.includes('windows') || low.includes('steam')) return 'PC';
  return '';
}

export function getSharedDriveConfig(db, preferredUserId = null) {
  if (preferredUserId) {
    const c = getDriveConfig(preferredUserId);
    if (c.bridgeUrl || c.oauthToken) return c;
  }
  try {
    const admins = db.prepare('SELECT id FROM users WHERE is_admin = 1').all();
    for (const a of admins) {
      const c = getDriveConfig(a.id);
      if (c.bridgeUrl || c.oauthToken) return c;
    }
  } catch {}
  return getDriveConfig(null);
}

export async function getFreshDriveAccessToken(db, userId = null, forceRefresh = false) {
  const cfg = getSharedDriveConfig(db, userId);
  const now = Date.now();
  const key = `${cfg.bridgeUrl}|${cfg.oauthToken}`;
  if (!forceRefresh && cachedDriveToken.token && cachedDriveToken.key === key && now < cachedDriveToken.expiresAt) {
    return cachedDriveToken.token;
  }
  if (cfg.bridgeUrl) {
    const url = new URL(cfg.bridgeUrl);
    url.searchParams.set('action', 'token');
    if (cfg.bridgeSecret) url.searchParams.set('secret', cfg.bridgeSecret);
    const res = await fetch(url, { signal: AbortSignal.timeout(15000) });
    const raw = await res.text();
    if (raw.trimStart().startsWith('<')) {
      throw new Error(`Apps Script devolvió HTML (HTTP ${res.status}). Verificá permisos 'Cualquier persona'.`);
    }
    const data = JSON.parse(raw || '{}');
    const tok = String(data.accessToken || '').trim();
    if (res.ok && tok) {
      const ttl = Math.max(300, Math.min(3300, Number(data.expiresIn || 2700)));
      cachedDriveToken = { token: tok, key, expiresAt: now + ttl * 1000 };
      return tok;
    }
    if (!cfg.oauthToken) {
      throw new Error(
        'Actualizá tu Google Apps Script con docs/google-drive-bridge.gs (v2) e implementá una Nueva versión para habilitar descargas/subidas de juegos grandes en Google Drive.'
      );
    }
  }
  if (cfg.oauthToken) return cfg.oauthToken;
  throw new Error('Google Drive no está configurado. Configuralo primero en Ajustes -> Google Drive.');
}

export async function listDriveFolder(db, rawFolderId, userId = null) {
  const folderId = extractDriveFolderId(rawFolderId);
  if (!folderId) throw new Error('ID de carpeta de Google Drive inválido.');
  const cfg = getSharedDriveConfig(db, userId);

  let token = '';
  try {
    token = await getFreshDriveAccessToken(db, userId);
  } catch {}

  if (token) {
    const folders = [];
    const files = [];
    let pageToken = '';
    for (let page = 0; page < 10; page++) {
      const q = encodeURIComponent(`'${folderId}' in parents and trashed = false`);
      const fields = encodeURIComponent('nextPageToken,files(id,name,mimeType,size)');
      const pt = pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : '';
      const res = await fetch(
        `https://www.googleapis.com/drive/v3/files?q=${q}&fields=${fields}&pageSize=1000&supportsAllDrives=true&includeItemsFromAllDrives=true${pt}`,
        { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(20000) }
      );
      if (!res.ok) {
        if (res.status === 401) cachedDriveToken = { token: '', key: '', expiresAt: 0 };
        break;
      }
      const data = await res.json();
      for (const f of data.files || []) {
        const isFolder = f.mimeType === 'application/vnd.google-apps.folder';
        const item = {
          id: f.id,
          name: f.name,
          size: Number(f.size || 0),
          mimeType: f.mimeType || '',
          isFolder,
        };
        if (isFolder) folders.push(item);
        else files.push(item);
      }
      pageToken = data.nextPageToken || '';
      if (!pageToken) return { folderId, folderName: folderId, folders, files };
    }
  }

  if (cfg.bridgeUrl) {
    const url = new URL(cfg.bridgeUrl);
    url.searchParams.set('action', 'list');
    url.searchParams.set('folderId', folderId);
    if (cfg.bridgeSecret) url.searchParams.set('secret', cfg.bridgeSecret);
    const res = await fetch(url, { signal: AbortSignal.timeout(20000) });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || data.error || !Array.isArray(data.files)) {
      throw new Error(data.error || 'Actualizá tu Apps Script con docs/google-drive-bridge.gs (v2) para listar carpetas de Google Drive.');
    }
    return {
      folderId,
      folderName: data.folderName || folderId,
      folders: (data.folders || []).map((f) => ({ id: f.id, name: f.name, size: 0, mimeType: 'application/vnd.google-apps.folder', isFolder: true })),
      files: (data.files || []).map((f) => ({ id: f.id, name: f.name, size: Number(f.size || 0), mimeType: f.mimeType || '', isFolder: false })),
    };
  }

  throw new Error('No se pudo listar la carpeta de Google Drive. Configurá Google Drive en Ajustes.');
}

export async function ensureDriveSubfolderPath(token, rootFolderId, subfolderPath = '') {
  const segments = String(subfolderPath || '')
    .replace(/\\/g, '/')
    .split('/')
    .map((s) => s.trim())
    .filter((s) => s && s !== '.' && s !== '..');
  let currentId = rootFolderId;
  for (const seg of segments) {
    const escaped = seg.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
    const q = encodeURIComponent(
      `'${currentId}' in parents and name = '${escaped}' and mimeType = 'application/vnd.google-apps.folder' and trashed = false`
    );
    const res = await fetch(
      `https://www.googleapis.com/drive/v3/files?q=${q}&fields=files(id,name)&pageSize=1&supportsAllDrives=true&includeItemsFromAllDrives=true`,
      { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(15000) }
    );
    const data = res.ok ? await res.json().catch(() => ({})) : {};
    const existing = data.files?.[0]?.id;
    if (existing) {
      currentId = existing;
    } else {
      const cRes = await fetch('https://www.googleapis.com/drive/v3/files?fields=id', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json; charset=UTF-8',
        },
        body: JSON.stringify({
          name: seg,
          mimeType: 'application/vnd.google-apps.folder',
          parents: [currentId],
        }),
        signal: AbortSignal.timeout(15000),
      });
      const cData = await cRes.json().catch(() => ({}));
      if (!cRes.ok || !cData.id) {
        throw new Error(`No se pudo crear la subcarpeta '${seg}' en Google Drive (HTTP ${cRes.status}).`);
      }
      currentId = cData.id;
    }
  }
  return currentId;
}

export async function uploadCatalogSnapshotToDrive(db, userId = null) {
  const cfg = getSharedDriveConfig(db, userId);
  const token = await getFreshDriveAccessToken(db, userId);
  const catalogFolderId =
    (db.prepare("SELECT value FROM settings WHERE key = 'drive_catalog_folder_id'").get()?.value || '').trim() ||
    cfg.folderId;

  const libraries = db.prepare('SELECT * FROM libraries ORDER BY name ASC').all();
  const games = db
    .prepare(
      `SELECT g.*, l.name AS library_name
       FROM games g JOIN libraries l ON l.id = g.library_id
       WHERE g.is_missing = 0
       ORDER BY g.title COLLATE NOCASE ASC`
    )
    .all()
    .map((g) => ({
      ...g,
      favorite: Boolean(g.favorite),
      is_missing: Boolean(g.is_missing),
      is_hidden: Boolean(g.is_hidden),
      effective_cover_url: g.cover_url || '',
    }));
  const serverName =
    db.prepare("SELECT value FROM settings WHERE key = 'server_name'").get()?.value || 'GameFin';
  const updatedAt = new Date().toISOString();
  const payload = JSON.stringify({
    version: 1,
    updated_at: updatedAt,
    server_name: serverName,
    libraries,
    games,
  });

  const parentClause = catalogFolderId ? `'${catalogFolderId}' in parents and ` : '';
  const q = encodeURIComponent(`${parentClause}name = 'gamefin-catalog.json' and trashed = false`);
  const sRes = await fetch(
    `https://www.googleapis.com/drive/v3/files?q=${q}&fields=files(id,name)&pageSize=1&supportsAllDrives=true&includeItemsFromAllDrives=true`,
    { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(15000) }
  );
  const sData = sRes.ok ? await sRes.json().catch(() => ({})) : {};
  const existingId = sData.files?.[0]?.id || '';

  let fileId = existingId;
  if (existingId) {
    const pRes = await fetch(
      `https://www.googleapis.com/upload/drive/v3/files/${encodeURIComponent(existingId)}?uploadType=media&fields=id`,
      {
        method: 'PATCH',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json; charset=UTF-8',
        },
        body: payload,
        signal: AbortSignal.timeout(30000),
      }
    );
    if (!pRes.ok) throw new Error(`Error actualizando gamefin-catalog.json en Drive (HTTP ${pRes.status})`);
  } else {
    const boundary = `gf_cat_${Date.now()}`;
    const meta = JSON.stringify({
      name: 'gamefin-catalog.json',
      ...(catalogFolderId ? { parents: [catalogFolderId] } : {}),
    });
    const body =
      `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${meta}\r\n` +
      `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${payload}\r\n--${boundary}--`;
    const cRes = await fetch('https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': `multipart/related; boundary=${boundary}`,
      },
      body,
      signal: AbortSignal.timeout(30000),
    });
    const cData = await cRes.json().catch(() => ({}));
    if (!cRes.ok || !cData.id) throw new Error(`Error creando gamefin-catalog.json en Drive (HTTP ${cRes.status})`);
    fileId = cData.id;
  }

  return { ok: true, file_id: fileId, games_count: games.length, updated_at: updatedAt };
}
