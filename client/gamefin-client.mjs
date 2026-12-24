#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import archiver from 'archiver';

const args = process.argv.slice(2);
const command = args[0];

function getFlag(name, fallback = '') {
  const idx = args.indexOf(`--${name}`);
  if (idx !== -1 && args[idx + 1] && !args[idx + 1].startsWith('--')) {
    return args[idx + 1];
  }
  return fallback;
}

function hasFlag(name) {
  return args.includes(`--${name}`);
}

const SERVER = (getFlag('server', process.env.GAMEFIN_SERVER || 'http://localhost:8097')).replace(
  /\/$/,
  ''
);

function formatBytes(bytes) {
  if (!bytes || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
  return `${(bytes / 1024 ** i).toFixed(i >= 2 ? 2 : 0)} ${units[i]}`;
}

function printHelp() {
  console.log(`
GameFin Client — Instalador local y sincronizador de partidas guardadas

Uso:
  node gamefin-client.mjs list [--server http://IP:8097]
  node gamefin-client.mjs install <gameId> [--dest ./Juegos] [--no-launch] [--server http://IP:8097]
  node gamefin-client.mjs save-push <gameId> <ruta_carpeta_o_archivo> [--slot Principal] [--device MiPC] [--notes "..."]
  node gamefin-client.mjs save-pull <gameId> <carpeta_destino> [--save-id <id>]

También podés definir la variable de entorno GAMEFIN_SERVER=http://192.168.1.10:8097
`);
}

async function fetchJson(endpoint) {
  const res = await fetch(`${SERVER}${endpoint}`);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.error || `HTTP ${res.status} en ${endpoint}`);
  }
  return data;
}

async function downloadWithResume(url, destPath) {
  let existingSize = 0;
  if (fs.existsSync(destPath)) {
    existingSize = fs.statSync(destPath).size;
  }

  const headers = existingSize > 0 ? { Range: `bytes=${existingSize}-` } : {};
  const res = await fetch(url, { headers });

  if (res.status === 416) {
    console.log('✓ Archivo ya estaba completamente descargado.');
    return;
  }
  if (!res.ok && res.status !== 206) {
    throw new Error(`Error descargando (${res.status})`);
  }

  const isResumed = res.status === 206;
  const contentLength = Number(res.headers.get('content-length') || 0);
  const totalBytes = isResumed ? existingSize + contentLength : contentLength;
  let downloaded = isResumed ? existingSize : 0;

  if (isResumed) {
    console.log(`↻ Reanudando descarga desde ${formatBytes(existingSize)}...`);
  }

  const fileStream = fs.createWriteStream(destPath, { flags: isResumed ? 'a' : 'w' });
  const reader = res.body.getReader();

  let lastLog = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    fileStream.write(value);
    downloaded += value.length;

    const now = Date.now();
    if (now - lastLog > 400) {
      lastLog = now;
      const pct = totalBytes ? ` (${((downloaded / totalBytes) * 100).toFixed(1)}%)` : '';
      process.stdout.write(`\r⬇ Descargando: ${formatBytes(downloaded)}${pct}   `);
    }
  }
  fileStream.end();
  await new Promise((resolve) => fileStream.on('finish', resolve));
  process.stdout.write(`\r✓ Descarga completa: ${formatBytes(downloaded)}          \n`);
}

function extractZip(zipPath, targetDir) {
  fs.mkdirSync(targetDir, { recursive: true });
  // Windows 10/11 and Linux both ship with tar or unzip
  if (process.platform === 'win32') {
    const res = spawnSync('tar', ['-xf', zipPath, '-C', targetDir], { stdio: 'inherit' });
    if (res.status !== 0) {
      spawnSync(
        'powershell',
        ['-NoProfile', '-Command', `Expand-Archive -Path "${zipPath}" -DestinationPath "${targetDir}" -Force`],
        { stdio: 'inherit' }
      );
    }
  } else {
    let res = spawnSync('unzip', ['-o', '-q', zipPath, '-d', targetDir], { stdio: 'inherit' });
    if (res.error || res.status !== 0) {
      res = spawnSync('tar', ['-xf', zipPath, '-C', targetDir], { stdio: 'inherit' });
    }
  }
}

async function cmdList() {
  const { games } = await fetchJson('/api/games');
  if (!games.length) {
    console.log('No hay juegos en el servidor todavía.');
    return;
  }
  console.log(`\nJuegos en ${SERVER} (${games.length}):\n`);
  for (const g of games) {
    console.log(
      `  [${String(g.id).padStart(3)}] ${g.title} (${g.game_type.toUpperCase()} | ${g.platform} | ${formatBytes(g.size_bytes)} | Saves: ${g.save_count || 0})`
    );
  }
  console.log('');
}

async function cmdInstall() {
  const gameId = args[1];
  if (!gameId) {
    console.error('Falta el <gameId>. Ejecutá "list" para ver los IDs.');
    process.exit(1);
  }

  const destBase = path.resolve(getFlag('dest', path.join(os.homedir(), 'GameFinGames')));
  const noLaunch = hasFlag('no-launch');
  fs.mkdirSync(destBase, { recursive: true });

  const { game, files } = await fetchJson(`/api/games/${gameId}`);
  console.log(`\n🎮 Preparando: ${game.title} [${game.game_type.toUpperCase()} • ${formatBytes(game.size_bytes)}]`);

  const safeFolder = game.title.replace(/[^a-zA-Z0-9._-\s]/g, '_').trim() || `game_${game.id}`;
  const gameDestDir = path.join(destBase, safeFolder);
  fs.mkdirSync(gameDestDir, { recursive: true });

  const isDir = game.entry_type === 'dir';
  const downloadFileName = isDir ? `${safeFolder}.zip` : path.basename(game.abs_path);
  const downloadPath = path.join(gameDestDir, downloadFileName);

  await downloadWithResume(`${SERVER}/api/games/${gameId}/download`, downloadPath);

  const ext = path.extname(downloadPath).toLowerCase();
  if (ext === '.zip') {
    console.log(`📦 Extrayendo ${downloadFileName} en ${gameDestDir}...`);
    extractZip(downloadPath, gameDestDir);
    console.log('✓ Extracción completada.');
  } else if (ext === '.iso') {
    if (process.platform === 'win32' && !noLaunch) {
      console.log('💿 Montando imagen ISO en Windows...');
      spawnSync('powershell', ['-NoProfile', '-Command', `Mount-DiskImage -ImagePath "${downloadPath}"`], {
        stdio: 'inherit',
      });
    } else {
      console.log(`💿 Imagen ISO descargada en: ${downloadPath}`);
    }
  } else if ((ext === '.exe' || ext === '.msi') && process.platform === 'win32' && !noLaunch) {
    console.log(`🚀 Lanzando instalador: ${downloadPath}`);
    spawnSync(downloadPath, [], { stdio: 'inherit', shell: true });
  }

  const dlcFiles = (files || []).filter((f) => f.role === 'dlc' || f.role === 'patch');
  if (dlcFiles.length > 0) {
    console.log(`ℹ Este juego incluye ${dlcFiles.length} archivo(s) de DLC/Parche dentro de la carpeta.`);
  }
  if (game.notes) {
    console.log(`📝 Notas del juego: ${game.notes}`);
  }
  console.log(`\n✓ Listo en: ${gameDestDir}\n`);
}

async function cmdSavePush() {
  const gameId = args[1];
  const sourcePath = args[2];
  if (!gameId || !sourcePath) {
    console.error('Uso: save-push <gameId> <ruta_carpeta_o_archivo>');
    process.exit(1);
  }

  const resolved = path.resolve(sourcePath);
  if (!fs.existsSync(resolved)) {
    console.error(`La ruta no existe: ${resolved}`);
    process.exit(1);
  }

  const slotName = getFlag('slot', 'Principal');
  const deviceName = getFlag('device', os.hostname());
  const notes = getFlag('notes', '');

  let uploadPath = resolved;
  let cleanupTemp = false;

  if (fs.statSync(resolved).isDirectory()) {
    const tmpZip = path.join(os.tmpdir(), `gamefin_save_${gameId}_${Date.now()}.zip`);
    console.log(`📦 Comprimiendo carpeta de partidas: ${resolved}...`);
    await new Promise((resolve, reject) => {
      const output = fs.createWriteStream(tmpZip);
      const archive = archiver('zip', { zlib: { level: 6 } });
      output.on('close', resolve);
      archive.on('error', reject);
      archive.pipe(output);
      archive.directory(resolved, false);
      archive.finalize();
    });
    uploadPath = tmpZip;
    cleanupTemp = true;
  }

  const fileBuffer = fs.readFileSync(uploadPath);
  const fileName = path.basename(uploadPath);
  const formData = new FormData();
  formData.append('slot_name', slotName);
  formData.append('device_name', deviceName);
  formData.append('notes', notes);
  formData.append('file', new Blob([fileBuffer]), fileName);

  console.log(`☁ Subiendo partida guardada (${formatBytes(fileBuffer.length)}) a ${SERVER}...`);
  const res = await fetch(`${SERVER}/api/games/${gameId}/saves`, {
    method: 'POST',
    body: formData,
  });
  const data = await res.json().catch(() => ({}));
  if (cleanupTemp) fs.unlinkSync(uploadPath);

  if (!res.ok) {
    throw new Error(data.error || `Error HTTP ${res.status}`);
  }
  console.log(`✓ Partida guardada #${data.save.id} respaldada correctamente (SHA-256: ${data.save.sha256.slice(0, 12)}...).`);
}

async function cmdSavePull() {
  const gameId = args[1];
  const targetDir = args[2];
  if (!gameId || !targetDir) {
    console.error('Uso: save-pull <gameId> <carpeta_destino> [--save-id <id>]');
    process.exit(1);
  }

  const { game, saves } = await fetchJson(`/api/games/${gameId}/saves`);
  if (!saves.length) {
    console.error(`No hay partidas guardadas para "${game.title}".`);
    process.exit(1);
  }

  const requestedId = getFlag('save-id', '');
  const chosen = requestedId
    ? saves.find((s) => String(s.id) === String(requestedId))
    : saves[0];
  if (!chosen) {
    console.error(`No se encontró la partida guardada con ID ${requestedId}.`);
    process.exit(1);
  }

  const resolvedTarget = path.resolve(targetDir);
  if (fs.existsSync(resolvedTarget) && fs.readdirSync(resolvedTarget).length > 0) {
    const backupDir = `${resolvedTarget}.gamefin-bak-${Date.now()}`;
    fs.cpSync(resolvedTarget, backupDir, { recursive: true });
    console.log(`🛡 Respaldo local de seguridad creado en: ${backupDir}`);
  }

  fs.mkdirSync(resolvedTarget, { recursive: true });
  const tmpFile = path.join(os.tmpdir(), `gamefin_pull_${chosen.id}_${chosen.file_name}`);

  console.log(`⬇ Descargando save #${chosen.id} (${chosen.slot_name} / ${chosen.device_name})...`);
  const res = await fetch(`${SERVER}/api/saves/${chosen.id}/download`);
  if (!res.ok) throw new Error(`Error descargando save: HTTP ${res.status}`);
  await pipeline(Readable.fromWeb(res.body), fs.createWriteStream(tmpFile));

  if (path.extname(tmpFile).toLowerCase() === '.zip') {
    extractZip(tmpFile, resolvedTarget);
    fs.unlinkSync(tmpFile);
  } else {
    fs.renameSync(tmpFile, path.join(resolvedTarget, chosen.file_name));
  }

  console.log(`✓ Partida restaurada en: ${resolvedTarget}`);
}

try {
  if (!command || command === 'help' || command === '--help') {
    printHelp();
  } else if (command === 'list') {
    await cmdList();
  } else if (command === 'install') {
    await cmdInstall();
  } else if (command === 'save-push') {
    await cmdSavePush();
  } else if (command === 'save-pull') {
    await cmdSavePull();
  } else {
    console.error(`Comando desconocido: ${command}`);
    printHelp();
    process.exit(1);
  }
} catch (err) {
  console.error(`✖ Error: ${err.message}`);
  process.exit(1);
}
