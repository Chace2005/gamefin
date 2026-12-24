/**
 * GameFin Google Drive Cloud Saves Bridge (Google Apps Script)
 *
 * Cómo activarlo en 1 minuto (gratis, en tu propia cuenta de Google):
 * 1. Entrá a https://script.google.com y creá un proyecto nuevo.
 * 2. Pegá este código y cambiá SECRET_TOKEN por una clave tuya.
 * 3. Clic en "Implementar" -> "Nueva implementación" -> "Aplicación web":
 *    - Ejecutar como: "Yo"
 *    - Quién tiene acceso: "Cualquier persona" (protegido por tu SECRET_TOKEN)
 * 4. Copiá la URL terminada en /exec y pegala en Ajustes de GameFin.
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
    if (p.action === 'download' && p.fileId) {
      const file = DriveApp.getFileById(p.fileId);
      const bytes = file.getBlob().getBytes();
      return jsonOut_({
        ok: true,
        fileName: file.getName(),
        contentBase64: Utilities.base64Encode(bytes),
      });
    }
    return jsonOut_({ ok: true, service: 'GameFin Drive Bridge' });
  } catch (err) {
    return jsonOut_({ error: String(err) });
  }
}
