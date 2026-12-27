/**
 * GameFin Google Drive Bridge (Google Apps Script) — v2 (Savegames + Bibliotecas 5 TB)
 *
 * Cómo activarlo o actualizarlo en 30 segundos (gratis, en tu propia cuenta de Google):
 * 1. Entrá a https://script.google.com y abrí tu proyecto de GameFin (o creá uno nuevo).
 * 2. Pegá este código y mantené tu mismo SECRET_TOKEN.
 * 3. Clic en "Implementar" -> "Administrar implementaciones" -> lápiz (Editar) -> "Nueva versión" -> "Implementar"
 *    (Si es nuevo: "Implementar" -> "Nueva implementación" -> "Aplicación web",
 *     Ejecutar como: "Yo", Quién tiene acceso: "Cualquier persona").
 * 4. Si te pide volver a autorizar permisos de Google Drive, aceptá.
 *
 * Qué habilita esta versión:
 * - Respaldo automático de partidas guardadas (Savegame)
 * - Escaneo de carpetas de juegos en Google Drive (Juegos PC, Switch, PS2, Xbox 360...)
 * - Token OAuth temporal automático para descargar y subir .zip de cualquier tamaño (sin límite de 50 MB)
 */

const SECRET_TOKEN = 'cambia-esta-clave-secreta';
const ROOT_FOLDER_NAME = 'GameFin_Saves';

function getOrCreateFolder_(parent, name) {
  const it = parent.getFoldersByName(name);
  return it.hasNext() ? it.next() : parent.createFolder(name);
}

function jsonOut_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}

function doPost(e) {
  try {
    const body = JSON.parse(e.postData.contents || '{}');
    if (SECRET_TOKEN && body.secret !== SECRET_TOKEN) {
      return jsonOut_({ error: 'Token secreto inválido' });
    }

    const root = body.folderId
      ? DriveApp.getFolderById(body.folderId)
      : getOrCreateFolder_(DriveApp.getRootFolder(), ROOT_FOLDER_NAME);

    const gameFolder = getOrCreateFolder_(root, body.gameTitle || 'SinNombre');
    const bytes = Utilities.base64Decode(body.contentBase64 || '');
    const blob = Utilities.newBlob(
      bytes,
      'application/octet-stream',
      `${body.slotName || 'Principal'}_${body.fileName || 'save.zip'}`
    );
    const file = gameFolder.createFile(blob);

    return jsonOut_({
      ok: true,
      fileId: file.getId(),
      webViewLink: file.getUrl(),
      downloadUrl: file.getDownloadUrl(),
    });
  } catch (err) {
    return jsonOut_({ error: String(err) });
  }
}

function doGet(e) {
  try {
    const p = e.parameter || {};
    if (SECRET_TOKEN && p.secret !== SECRET_TOKEN) {
      return jsonOut_({ error: 'Token secreto inválido' });
    }

    // 1. Download small savegame zip via Apps Script
    if (p.action === 'download' && p.fileId) {
      const file = DriveApp.getFileById(p.fileId);
      const bytes = file.getBlob().getBytes();
      return jsonOut_({
        ok: true,
        fileName: file.getName(),
        contentBase64: Utilities.base64Encode(bytes),
      });
    }

    // 2. Return fresh OAuth2 access token (~60 min) for direct Drive API v3 large file download/upload
    if (p.action === 'token') {
      // Touch DriveApp so Apps Script includes the full Drive OAuth scope
      DriveApp.getRootFolder().getName();
      return jsonOut_({
        ok: true,
        accessToken: ScriptApp.getOAuthToken(),
        expiresIn: 3000,
      });
    }

    // 3. List subfolders and files inside a Drive folder (for scanning 0Games / console libraries)
    if (p.action === 'list' && p.folderId) {
      const folder = DriveApp.getFolderById(p.folderId);
      const folders = [];
      const files = [];
      const fIt = folder.getFolders();
      while (fIt.hasNext()) {
        const sub = fIt.next();
        if (!sub.isTrashed()) {
          folders.push({ id: sub.getId(), name: sub.getName() });
        }
      }
      const fileIt = folder.getFiles();
      while (fileIt.hasNext()) {
        const fl = fileIt.next();
        if (!fl.isTrashed()) {
          files.push({
            id: fl.getId(),
            name: fl.getName(),
            size: fl.getSize(),
            mimeType: fl.getMimeType(),
          });
        }
      }
      return jsonOut_({
        ok: true,
        folderId: folder.getId(),
        folderName: folder.getName(),
        folders: folders,
        files: files,
      });
    }

    return jsonOut_({ ok: true, service: 'GameFin Drive Bridge v2', supportsDriveLibraries: true });
  } catch (err) {
    return jsonOut_({ error: String(err) });
  }
}
