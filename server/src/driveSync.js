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

  // Mode 1: Google Apps Script Bridge
  if (cfg.bridgeUrl) {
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
      signal: AbortSignal.timeout(60000),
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

  // Mode 2: Direct Google Drive REST API v3 multipart upload
  if (cfg.oauthToken) {
    const metadata = {
      name: `${gameTitle}_${slotName}_${fileName}`,
      ...(cfg.folderId ? { parents: [cfg.folderId] } : {}),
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
          Authorization: `Bearer ${cfg.oauthToken}`,
          'Content-Type': `multipart/related; boundary=${boundary}`,
        },
        body,
        signal: AbortSignal.timeout(60000),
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
