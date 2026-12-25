#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import dgram from 'node:dgram';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import archiver from 'archiver';
import {
  analyzeGameDependencies,
  getWinePrefixForGame,
  installMissingDependencies,
} from './deps-analyzer.mjs';
import {
  detectSaveConflict,
  fingerprintLocalSave,
  recordSyncedSave,
} from './save-sync.mjs';
import { scanAllInstalledStoreGames } from './store-scanner.mjs';
import {
  loadStreamingConfig,
  saveStreamingConfig,
  syncGamesToSunshine,
  triggerLocalSleepOrShutdown,
} from './streaming.mjs';

const args = process.argv.slice(2);
const command = args[0];

const DISCOVERY_PORT = 8098;
const DISCOVERY_MAGIC = 'GAMEFIN_DISCOVER_V1';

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

function getPositionalArg(index) {
  const val = args[index];
  if (!val || val.startsWith('--')) return '';
  return val;
}

let SERVER = (getFlag('server', process.env.GAMEFIN_SERVER || '')).replace(/\/$/, '');

async function discoverLanServers(timeoutMs = 1200) {
  return new Promise((resolve) => {
    const found = new Map();
    const socket = dgram.createSocket('udp4');

    socket.on('error', () => {
      try {
        socket.close();
      } catch {
        // ignore
      }
      resolve([]);
    });

    socket.on('message', (msg, rinfo) => {
      try {
        const data = JSON.parse(msg.toString('utf8'));
        if (data.magic === 'GAMEFIN_SERVER_V1' && data.port) {
          const ip = rinfo.address || data.ip;
          const url = `http://${ip}:${data.port}`;
          found.set(url, { ...data, ip, url });
        }
      } catch {
        // ignore invalid packets
      }
    });

    socket.bind(0, () => {
      try {
        socket.setBroadcast(true);
        const packet = Buffer.from(DISCOVERY_MAGIC);
        socket.send(packet, DISCOVERY_PORT, '255.255.255.255');
        socket.send(packet, DISCOVERY_PORT, '127.0.0.1');
      } catch {
        // ignore
      }
      setTimeout(() => {
        try {
          socket.close();
        } catch {
          // ignore
        }
        resolve(Array.from(found.values()));
      }, timeoutMs);
    });
  });
}

async function ensureServer() {
  if (SERVER) return SERVER;
  const servers = await discoverLanServers(1200);
  if (servers.length > 0) {
    SERVER = servers[0].url;
    console.log(`📡 Servidor detectado en tu red local (LAN): ${servers[0].name} -> ${SERVER}`);
    return SERVER;
  }
  SERVER = 'http://localhost:8097';
  return SERVER;
}

const STATE_DIR = path.join(os.homedir(), '.gamefin');
const REGISTRY_PATH = path.join(STATE_DIR, 'installed.json');
const EMULATORS_PATH = path.join(STATE_DIR, 'emulators.json');

function loadJsonFile(filePath) {
  try {
    if (fs.existsSync(filePath)) {
      return JSON.parse(fs.readFileSync(filePath, 'utf8'));
    }
  } catch {
    // ignore corrupt file
  }
  return {};
}

function saveJsonFile(filePath, data) {
  fs.mkdirSync(STATE_DIR, { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(data, null, 2), 'utf8');
}

function loadRegistry() {
  return loadJsonFile(REGISTRY_PATH);
}

function saveRegistry(reg) {
  saveJsonFile(REGISTRY_PATH, reg);
}

function loadEmulators() {
  return loadJsonFile(EMULATORS_PATH);
}

function saveEmulators(emus) {
  saveJsonFile(EMULATORS_PATH, emus);
}

const ROM_EXTS = new Set([
  '.nsp', '.xci', '.nsz', '.cia', '.3ds', '.nds', '.gba', '.gbc', '.gb',
  '.sfc', '.smc', '.nes', '.z64', '.n64', '.rvz', '.wbfs', '.chd', '.pbp',
  '.cso', '.iso', '.cue', '.md',
]);

function findLikelyRom(rootDir) {
  if (!rootDir || !fs.existsSync(rootDir)) return '';
  const entries = fs.readdirSync(rootDir, { withFileTypes: true });
  for (const e of entries) {
    if (e.isFile() && ROM_EXTS.has(path.extname(e.name).toLowerCase())) {
      return path.join(rootDir, e.name);
    }
  }
  return '';
}

function formatBytes(bytes) {
  if (!bytes || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
  return `${(bytes / 1024 ** i).toFixed(i >= 2 ? 2 : 0)} ${units[i]}`;
}

/**
 * Expands cross-platform variables in save paths:
 * %USERPROFILE%, %APPDATA%, %LOCALAPPDATA%, %DOCUMENTS%, %GAME_DIR%, ~, $HOME, ${VAR}
 */
export function expandSavePath(rawPath, gameDir = '') {
  if (!rawPath) return '';
  const home = os.homedir();
  const builtinVars = {
    USERPROFILE: home,
    HOME: home,
    DOCUMENTS: path.join(home, 'Documents'),
    APPDATA: process.env.APPDATA || path.join(home, '.config'),
    LOCALAPPDATA: process.env.LOCALAPPDATA || path.join(home, '.local', 'share'),
    PUBLIC: process.env.PUBLIC || (process.platform === 'win32' ? 'C:\\Users\\Public' : '/tmp'),
    GAME_DIR: gameDir || '',
  };

  let expanded = rawPath.trim();

  // Leading ~
  if (expanded === '~' || expanded.startsWith('~/') || expanded.startsWith('~\\')) {
    expanded = path.join(home, expanded.slice(1));
  }

  // Windows %VAR%
  expanded = expanded.replace(/%([A-Za-z0-9_]+)%/g, (match, key) => {
    const upper = key.toUpperCase();
    if (builtinVars[upper]) return builtinVars[upper];
    if (process.env[key]) return process.env[key];
    if (process.env[upper]) return process.env[upper];
    return match;
  });

  // Unix ${VAR} or $VAR
  expanded = expanded.replace(/\$\{([A-Za-z0-9_]+)\}|\$([A-Za-z0-9_]+)/g, (match, k1, k2) => {
    const key = k1 || k2;
    const upper = key.toUpperCase();
    if (builtinVars[upper]) return builtinVars[upper];
    if (process.env[key]) return process.env[key];
    return match;
  });

  // Normalize separators for current OS
  if (process.platform !== 'win32') {
    expanded = expanded.replace(/\\/g, '/');
  }
  return path.resolve(expanded);
}

const IGNORED_EXE_REGEX =
  /\b(unins|uninstall|setup|install|vcredist|dxsetup|redist|crash|unitycrashhandler|ue4prereq|dotNetFx|directx)\b/i;

function findLikelyExecutable(rootDir) {
  if (!rootDir || !fs.existsSync(rootDir)) return '';
  const candidates = [];
  const stack = [{ dir: rootDir, depth: 0 }];

  while (stack.length > 0) {
    const { dir, depth } = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory() && depth < 3) {
        stack.push({ dir: full, depth: depth + 1 });
      } else if (entry.isFile()) {
        const ext = path.extname(entry.name).toLowerCase();
        const isWinExe = ext === '.exe' || ext === '.bat';
        const isUnixExe =
          process.platform !== 'win32' &&
          (ext === '.sh' || ext === '.appimage' || ext === '.x86_64');
        if ((isWinExe || isUnixExe) && !IGNORED_EXE_REGEX.test(entry.name)) {
          const stat = fs.statSync(full);
          candidates.push({ full, depth, size: stat.size });
        }
      }
    }
  }

  // Prefer shallower executables, then larger binary size
  candidates.sort((a, b) => a.depth - b.depth || b.size - a.size);
  return candidates[0]?.full || '';
}

function printHelp() {
  console.log(`
GameFin Client — Instalador local, lanzador Steam Cloud y sincronizador de partidas

Uso:
  node gamefin-client.mjs list [--server http://IP:8097]
  node gamefin-client.mjs install <gameId> [--dest ./Juegos] [--no-launch] [--server http://IP:8097]
  node gamefin-client.mjs play <gameId> [--conflict cloud|local] [--exe <ruta_ejecutable>] [--save-dir <ruta>] [--slot Principal] [--no-pull] [--no-push]
  node gamefin-client.mjs save-push <gameId> [ruta_opcional] [--slot Principal] [--device MiPC] [--notes "..."]
  node gamefin-client.mjs save-pull <gameId> [ruta_opcional] [--save-id <id>]
  node gamefin-client.mjs scan-stores [--import] [--sunshine] [--server http://IP:8097]
  node gamefin-client.mjs power-agent [--pin 1234] [--port 8096]

Notas:
  - Si omitís [ruta_opcional] en save-push / save-pull / play, usa automáticamente la "Ruta típica de saves" configurada en GameFin.
  - Soporta variables: %APPDATA%, %LOCALAPPDATA%, %USERPROFILE%, %DOCUMENTS%, %GAME_DIR%, ~ y $HOME.
  - Podés definir GAMEFIN_SERVER=http://192.168.1.10:8097 para no repetir --server.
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
    if (now - lastLog > 350) {
      lastLog = now;
      const pctNum = totalBytes ? Math.min(100, (downloaded / totalBytes) * 100) : 0;
      const pct = totalBytes ? ` (${pctNum.toFixed(1)}%)` : '';
      const totalStr = totalBytes ? ` / ${formatBytes(totalBytes)}` : '';
      process.stdout.write(`\r⬇ Descargando: ${formatBytes(downloaded)}${totalStr}${pct}   \n`);
    }
  }
  fileStream.end();
  await new Promise((resolve) => fileStream.on('finish', resolve));
  process.stdout.write(`\r✓ Descarga completa: ${formatBytes(downloaded)}${totalBytes ? ` / ${formatBytes(totalBytes)}` : ''} (100.0%)\n`);
}

function extractZip(zipPath, targetDir) {
  fs.mkdirSync(targetDir, { recursive: true });
  const ext = path.extname(zipPath).toLowerCase();

  if (ext === '.7z' || ext === '.rar') {
    const has7z = spawnSync(process.platform === 'win32' ? 'where' : 'which', ['7z'], { stdio: 'ignore' }).status === 0;
    if (has7z) {
      spawnSync('7z', ['x', '-y', `-o${targetDir}`, zipPath], { stdio: 'inherit' });
      return;
    }
    if (ext === '.rar') {
      const hasUnrar = spawnSync(process.platform === 'win32' ? 'where' : 'which', ['unrar'], { stdio: 'ignore' }).status === 0;
      if (hasUnrar) {
        spawnSync('unrar', ['x', '-o+', zipPath, targetDir], { stdio: 'inherit' });
        return;
      }
    }
    // Windows 11 tar (libarchive) natively supports .7z and .rar!
    const tarRes = spawnSync('tar', ['-xf', zipPath, '-C', targetDir], { stdio: 'inherit' });
    if (tarRes.status !== 0) {
      console.log(`⚠ Instalá 7-Zip (7z) para extraer archivos ${ext} automáticamente.`);
    }
    return;
  }

  if (process.platform === 'win32') {
    const res = spawnSync('tar', ['-xf', zipPath, '-C', targetDir], { stdio: 'inherit' });
    if (res.status !== 0) {
      spawnSync(
        'powershell',
        [
          '-NoProfile',
          '-Command',
          `Expand-Archive -Path "${zipPath}" -DestinationPath "${targetDir}" -Force`,
        ],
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

function findProtonSavePathOnLinux(rawHint, gameId, entry = {}) {
  if (process.platform !== 'linux' || !rawHint) return '';
  const home = os.homedir();
  // Map Windows env vars to relative paths inside Proton/Wine drive_c/users/<user>/
  const clean = rawHint.trim().replace(/\\/g, '/');
  let winRel = '';
  if (/^%APPDATA%\//i.test(clean)) winRel = 'AppData/Roaming/' + clean.replace(/^%APPDATA%\//i, '');
  else if (/^%LOCALAPPDATA%\//i.test(clean)) winRel = 'AppData/Local/' + clean.replace(/^%LOCALAPPDATA%\//i, '');
  else if (/^%DOCUMENTS%\//i.test(clean)) winRel = 'Documents/' + clean.replace(/^%DOCUMENTS%\//i, '');
  else if (/^%USERPROFILE%\//i.test(clean)) winRel = clean.replace(/^%USERPROFILE%\//i, '');
  else return '';

  const userDirs = ['steamuser', os.userInfo().username, 'Public'];
  const prefixCandidates = [];

  // 1. Exact Steam compatdata prefix if we know the Steam AppID
  const steamRoots = [
    path.join(home, '.local', 'share', 'Steam'),
    path.join(home, '.steam', 'steam'),
    path.join(home, '.var', 'app', 'com.valvesoftware.Steam', '.local', 'share', 'Steam'),
  ];
  // Also parse libraryfolders.vdf for SD card / secondary Steam libraries
  const steamAppsDirs = new Set();
  for (const r of steamRoots) {
    const sa = path.join(r, 'steamapps');
    if (fs.existsSync(sa)) {
      steamAppsDirs.add(sa);
      const vdf = path.join(sa, 'libraryfolders.vdf');
      if (fs.existsSync(vdf)) {
        try {
          for (const m of fs.readFileSync(vdf, 'utf8').matchAll(/"path"\s+"([^"]+)"/g)) {
            const extraSa = path.join(m[1], 'steamapps');
            if (fs.existsSync(extraSa)) steamAppsDirs.add(extraSa);
          }
        } catch {}
      }
    }
  }

  if (entry.storeId && /^\d+$/.test(String(entry.storeId))) {
    for (const sa of steamAppsDirs) {
      prefixCandidates.push(path.join(sa, 'compatdata', String(entry.storeId), 'pfx'));
    }
  }

  // 2. GameFin's own Wine/Proton prefix for this game
  prefixCandidates.push(getWinePrefixForGame(gameId));
  prefixCandidates.push(path.join(getWinePrefixForGame(gameId), 'pfx'));

  // 3. Check exact prefix candidates first
  for (const pfx of prefixCandidates) {
    for (const u of userDirs) {
      const candidate = path.join(pfx, 'drive_c', 'users', u, winRel);
      if (fs.existsSync(candidate)) return candidate;
    }
  }

  // 4. Scan all Steam compatdata prefixes & Heroic prefixes for this exact relative save folder
  for (const sa of steamAppsDirs) {
    const compatRoot = path.join(sa, 'compatdata');
    if (!fs.existsSync(compatRoot)) continue;
    try {
      for (const ent of fs.readdirSync(compatRoot, { withFileTypes: true })) {
        if (!ent.isDirectory()) continue;
        const candidate = path.join(compatRoot, ent.name, 'pfx', 'drive_c', 'users', 'steamuser', winRel);
        if (fs.existsSync(candidate)) return candidate;
      }
    } catch {}
  }

  const heroicPfxRoot = path.join(home, 'Games', 'Heroic', 'Prefixes');
  if (fs.existsSync(heroicPfxRoot)) {
    try {
      for (const ent of fs.readdirSync(heroicPfxRoot, { withFileTypes: true })) {
        if (!ent.isDirectory()) continue;
        for (const u of userDirs) {
          const c1 = path.join(heroicPfxRoot, ent.name, 'pfx', 'drive_c', 'users', u, winRel);
          if (fs.existsSync(c1)) return c1;
          const c2 = path.join(heroicPfxRoot, ent.name, 'drive_c', 'users', u, winRel);
          if (fs.existsSync(c2)) return c2;
        }
      }
    } catch {}
  }

  // Fallback: if Steam AppID is known, return its Proton path even if not created yet
  if (entry.storeId && /^\d+$/.test(String(entry.storeId))) {
    for (const sa of steamAppsDirs) {
      const pfx = path.join(sa, 'compatdata', String(entry.storeId), 'pfx');
      if (fs.existsSync(pfx)) {
        return path.join(pfx, 'drive_c', 'users', 'steamuser', winRel);
      }
    }
  }
  return '';
}

function detectSteamAppIdFromPath(exeOrDir) {
  if (!exeOrDir) return '';
  const norm = exeOrDir.replace(/\\/g, '/');
  const m = norm.match(/^(.*\/steamapps)\/common\/([^/]+)/i);
  if (!m) return '';
  const saDir = m[1];
  const folderName = m[2].toLowerCase();
  try {
    const files = fs.readdirSync(saDir).filter((f) => /^appmanifest_\d+\.acf$/i.test(f));
    for (const f of files) {
      const raw = fs.readFileSync(path.join(saDir, f), 'utf8');
      const installdir = raw.match(/"installdir"\s+"([^"]+)"/i)?.[1] || '';
      if (installdir.toLowerCase() === folderName) {
        return raw.match(/"appid"\s+"(\d+)"/i)?.[1] || '';
      }
    }
  } catch {}
  return '';
}

function getAllSteamRootsLinux() {
  const home = os.homedir();
  return [
    path.join(home, '.local', 'share', 'Steam'),
    path.join(home, '.steam', 'steam'),
    path.join(home, '.var', 'app', 'com.valvesoftware.Steam', '.local', 'share', 'Steam'),
  ].filter((d) => fs.existsSync(d));
}

function dirHasFiles(dir) {
  try {
    return fs.readdirSync(dir).some((f) => !f.startsWith('.'));
  } catch {
    return false;
  }
}

export function autoDiscoverLocalSaveDir(gameTitle = '', gameId = '', entry = {}) {
  const home = os.homedir();
  const appId = (entry.storeId && /^\d+$/.test(String(entry.storeId)) ? String(entry.storeId) : '') || detectSteamAppIdFromPath(entry.exe || entry.dir || '');
  const IGNORE_DIRS = new Set([
    'microsoft', 'temp', 'cache', 'caches', 'fontconfig', 'mesa_shader_cache', 'nvidia', 'amd',
    'intel', 'vulkan', 'steam', 'valve', 'd3dscache', 'glcache', 'crashdumps', 'packages',
    'programs', 'local', 'roaming', 'locallow', 'public', 'default', 'desktop', 'downloads',
    'music', 'pictures', 'videos', 'templates', 'contacts', 'favorites', 'links', 'searches',
    'application data', 'local settings', 'my documents', 'my music', 'my pictures', 'my videos',
    'start menu', 'appdata', 'wine', 'pulse', 'dconf', 'gtk-3.0', 'kde.org',
  ]);

  // 1. Check portable save folders inside the game directory itself
  if (entry.dir && fs.existsSync(entry.dir)) {
    for (const sub of ['Saves', 'saves', 'Save', 'save', 'SaveGames', 'savegames', 'Saved/SaveGames', 'steam_settings']) {
      const p = path.join(entry.dir, sub);
      if (fs.existsSync(p) && dirHasFiles(p)) return p;
    }
  }

  // 2. Steam Cloud local cache: userdata/<uid>/<appid>/remote
  if (appId) {
    const steamRoots = process.platform === 'win32'
      ? [path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Steam')]
      : getAllSteamRootsLinux();
    for (const sr of steamRoots) {
      const ud = path.join(sr, 'userdata');
      if (!fs.existsSync(ud)) continue;
      try {
        for (const uid of fs.readdirSync(ud)) {
          const remoteDir = path.join(ud, uid, appId, 'remote');
          if (fs.existsSync(remoteDir) && dirHasFiles(remoteDir)) return remoteDir;
        }
      } catch {}
    }
  }

  // Build normalized search tokens from game title (e.g. "Dragon Ball: Sparking! ZERO" -> ["dragonball", "sparkingzero", "sparking", "dragon"])
  const cleanFull = String(gameTitle || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  const stop = new Set(['the', 'and', 'for', 'with', 'edition', 'remastered', 'definitive', 'goty', 'complete', 'deluxe', 'hd', 'pc', 'game', 'zero']);
  const tokens = String(gameTitle || '')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length >= 4 && !stop.has(w));

  const matchesTitle = (folderName) => {
    const norm = folderName.toLowerCase().replace(/[^a-z0-9]/g, '');
    if (!norm || IGNORE_DIRS.has(folderName.toLowerCase())) return false;
    if (cleanFull.length >= 5 && (norm.includes(cleanFull) || cleanFull.includes(norm) && norm.length >= 5)) return true;
    return tokens.some((t) => norm.includes(t));
  };

  const findBestSubInUserRoot = (userRoot, acceptAnyNonSystem = false) => {
    const subBases = [
      path.join(userRoot, 'AppData', 'Local'),
      path.join(userRoot, 'AppData', 'LocalLow'),
      path.join(userRoot, 'AppData', 'Roaming'),
      path.join(userRoot, 'Documents', 'My Games'),
      path.join(userRoot, 'Documents'),
      path.join(userRoot, 'Saved Games'),
    ];
    let anyCandidate = '';
    for (const base of subBases) {
      if (!fs.existsSync(base)) continue;
      let entries;
      try { entries = fs.readdirSync(base, { withFileTypes: true }); } catch { continue; }
      for (const ent of entries) {
        if (!ent.isDirectory() || ent.name.startsWith('.') || IGNORE_DIRS.has(ent.name.toLowerCase())) continue;
        const full = path.join(base, ent.name);
        // Check UE4/UE5 Saved/SaveGames pattern inside matching folder
        const ueSave = path.join(full, 'Saved', 'SaveGames');
        if (matchesTitle(ent.name)) {
          if (fs.existsSync(ueSave)) return ueSave;
          if (dirHasFiles(full)) return full;
        }
        // Check 1 level deeper (e.g. AppData/LocalLow/Team Cherry/Hollow Knight)
        try {
          for (const sub of fs.readdirSync(full, { withFileTypes: true })) {
            if (!sub.isDirectory()) continue;
            if (matchesTitle(sub.name)) {
              const subFull = path.join(full, sub.name);
              const subUe = path.join(subFull, 'Saved', 'SaveGames');
              if (fs.existsSync(subUe)) return subUe;
              if (dirHasFiles(subFull)) return subFull;
            }
          }
        } catch {}
        if (acceptAnyNonSystem && !anyCandidate && dirHasFiles(full)) {
          anyCandidate = fs.existsSync(ueSave) ? ueSave : full;
        }
      }
    }
    return anyCandidate;
  };

  if (process.platform === 'linux') {
    const steamAppsDirs = new Set();
    for (const sr of getAllSteamRootsLinux()) {
      const sa = path.join(sr, 'steamapps');
      if (fs.existsSync(sa)) {
        steamAppsDirs.add(sa);
        const vdf = path.join(sa, 'libraryfolders.vdf');
        if (fs.existsSync(vdf)) {
          try {
            for (const m of fs.readFileSync(vdf, 'utf8').matchAll(/"path"\s+"([^"]+)"/g)) {
              const extraSa = path.join(m[1], 'steamapps');
              if (fs.existsSync(extraSa)) steamAppsDirs.add(extraSa);
            }
          } catch {}
        }
      }
    }

    // 3a. Exact Proton prefix for this Steam AppID (accept any non-system game folder inside its own prefix!)
    if (appId) {
      for (const sa of steamAppsDirs) {
        const uRoot = path.join(sa, 'compatdata', appId, 'pfx', 'drive_c', 'users', 'steamuser');
        if (fs.existsSync(uRoot)) {
          const hit = findBestSubInUserRoot(uRoot, true);
          if (hit) return hit;
        }
      }
    }

    // 3b. Scan all Proton prefixes + Heroic prefixes by title match
    for (const sa of steamAppsDirs) {
      const compat = path.join(sa, 'compatdata');
      if (!fs.existsSync(compat)) continue;
      try {
        for (const ent of fs.readdirSync(compat, { withFileTypes: true })) {
          if (!ent.isDirectory()) continue;
          const uRoot = path.join(compat, ent.name, 'pfx', 'drive_c', 'users', 'steamuser');
          if (!fs.existsSync(uRoot)) continue;
          const hit = findBestSubInUserRoot(uRoot, false);
          if (hit) return hit;
        }
      } catch {}
    }

    // 3c. Native Linux saves (~/.config, ~/.local/share, ~/.config/unity3d)
    for (const base of [path.join(home, '.config', 'unity3d'), path.join(home, '.local', 'share'), path.join(home, '.config')]) {
      if (!fs.existsSync(base)) continue;
      try {
        for (const ent of fs.readdirSync(base, { withFileTypes: true })) {
          if (!ent.isDirectory() || ent.name.startsWith('.')) continue;
          if (matchesTitle(ent.name) && dirHasFiles(path.join(base, ent.name))) {
            return path.join(base, ent.name);
          }
        }
      } catch {}
    }
  } else if (process.platform === 'win32') {
    const hit = findBestSubInUserRoot(home, false);
    if (hit) return hit;
  }

  return '';
}

async function resolveSavePathForGame(gameId, explicitPath, gameObj = null) {
  const reg = loadRegistry();
  const entry = reg[String(gameId)] || {};
  const gameDir = entry.dir || '';

  const game = gameObj || (await fetchJson(`/api/games/${gameId}`).catch(() => ({}))).game || {};
  const rawHint = explicitPath || game.save_path_hint || entry.savePath || '';

  if (rawHint) {
    const nativeExpanded = expandSavePath(rawHint, gameDir);
    if (fs.existsSync(nativeExpanded)) return nativeExpanded;

    // On Bazzite/Linux, search inside Proton (Steam compatdata), Heroic, and Wine prefixes!
    const protonPath = findProtonSavePathOnLinux(rawHint, gameId, {
      ...entry,
      storeId: entry.storeId || detectSteamAppIdFromPath(entry.exe || gameDir),
    });
    if (protonPath && fs.existsSync(protonPath)) return protonPath;
  }

  // Smart local auto-discovery (Steam userdata, Proton compatdata, Heroic, native Linux, Windows)
  const discovered = autoDiscoverLocalSaveDir(game.title || entry.title || '', gameId, entry);
  if (discovered) {
    console.log(`🔎 Carpeta de saves autodetectada en este equipo: ${discovered}`);
    reg[String(gameId)] = { ...entry, savePath: discovered };
    saveRegistry(reg);
    return discovered;
  }

  if (rawHint) {
    const protonFallback = findProtonSavePathOnLinux(rawHint, gameId, entry);
    if (protonFallback) return protonFallback;
    return expandSavePath(rawHint, gameDir);
  }
  return '';
}

async function pushSave(gameId, resolvedSource, { slotName, deviceName, notes }) {
  if (!fs.existsSync(resolvedSource)) {
    throw new Error(`La ruta de partidas no existe: ${resolvedSource}`);
  }

  let uploadPath = resolvedSource;
  let cleanupTemp = false;

  if (fs.statSync(resolvedSource).isDirectory()) {
    const tmpZip = path.join(os.tmpdir(), `gamefin_save_${gameId}_${Date.now()}.zip`);
    console.log(`📦 Comprimiendo carpeta de partidas: ${resolvedSource}...`);
    await new Promise((resolve, reject) => {
      const output = fs.createWriteStream(tmpZip);
      const archive = archiver('zip', { zlib: { level: 6 } });
      output.on('close', resolve);
      archive.on('error', reject);
      archive.pipe(output);
      archive.directory(resolvedSource, false);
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
  console.log(
    `✓ Partida guardada #${data.save.id} respaldada en disco local (SHA-256: ${data.save.sha256.slice(0, 12)}...).`
  );
  if (data.drive_synced) {
    console.log('☁ Copia espejo subida también a tu Google Drive.');
  } else if (data.drive_error) {
    console.log(`⚠ No se pudo subir a Google Drive (${data.drive_error}), pero la copia local está a salvo.`);
  }
  try {
    const fp = fingerprintLocalSave(resolvedSource);
    recordSyncedSave(gameId, { saveId: data.save.id, localHash: fp.hash });
  } catch {
    // non-fatal
  }
  return data.save;
}

async function pullSave(
  gameId,
  resolvedTarget,
  { requestedId = '', silentIfEmpty = false, conflictPolicy = 'cloud' } = {}
) {
  const { game, saves } = await fetchJson(`/api/games/${gameId}/saves`);
  if (!saves.length) {
    if (silentIfEmpty) {
      console.log(`ℹ No hay partidas previas en el servidor para "${game.title}". Se iniciará con tu progreso local.`);
      return null;
    }
    throw new Error(`No hay partidas guardadas para "${game.title}".`);
  }

  const chosen = requestedId
    ? saves.find((s) => String(s.id) === String(requestedId))
    : saves[0];
  if (!chosen) {
    throw new Error(`No se encontró la partida guardada con ID ${requestedId}.`);
  }

  const conflict = detectSaveConflict(gameId, resolvedTarget, chosen);
  if (conflict.hasConflict) {
    if (conflictPolicy === 'local') {
      console.log('🛡 Conflicto resuelto: conservando tu partida LOCAL (offline) y omitiendo descarga de la nube.');
      return { skippedForLocal: true };
    }
    console.log('⚠ Conflicto detectado (cambios offline + nube): creando respaldo local antes de restaurar la nube...');
  }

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
  const origin = res.headers.get('x-gamefin-source') || 'local-disk';
  await pipeline(Readable.fromWeb(res.body), fs.createWriteStream(tmpFile));

  if (path.extname(tmpFile).toLowerCase() === '.zip') {
    extractZip(tmpFile, resolvedTarget);
    fs.unlinkSync(tmpFile);
  } else {
    fs.renameSync(tmpFile, path.join(resolvedTarget, chosen.file_name));
  }

  try {
    const fp = fingerprintLocalSave(resolvedTarget);
    recordSyncedSave(gameId, { saveId: chosen.id, localHash: fp.hash });
  } catch {
    // non-fatal
  }

  console.log(
    `✓ Partida restaurada en: ${resolvedTarget} (origen: ${
      origin === 'google-drive' ? '☁ Google Drive' : '💾 Disco local'
    })`
  );
  return chosen;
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
  const gameId = getPositionalArg(1);
  if (!gameId) {
    console.error('Falta el <gameId>. Ejecutá "list" para ver los IDs.');
    process.exit(1);
  }

  const destBase = path.resolve(getFlag('dest', path.join(os.homedir(), 'GameFinGames')));
  const noLaunch = hasFlag('no-launch');
  fs.mkdirSync(destBase, { recursive: true });

  const { game, files } = await fetchJson(`/api/games/${gameId}`);
  console.log(
    `\n🎮 Preparando: ${game.title} [${game.game_type.toUpperCase()} • ${formatBytes(game.size_bytes)}]`
  );

  const safeFolder = game.title.replace(/[^a-zA-Z0-9._-\s]/g, '_').trim() || `game_${game.id}`;
  const gameDestDir = path.join(destBase, safeFolder);
  fs.mkdirSync(gameDestDir, { recursive: true });

  const isDir = game.entry_type === 'dir';
  const downloadFileName = isDir ? `${safeFolder}.zip` : path.basename(game.abs_path);
  const downloadPath = path.join(gameDestDir, downloadFileName);

  await downloadWithResume(`${SERVER}/api/games/${gameId}/download`, downloadPath);

  const ext = path.extname(downloadPath).toLowerCase();
  if (ext === '.zip' || ext === '.7z' || ext === '.rar') {
    console.log(`📦 Extrayendo ${downloadFileName} en ${gameDestDir}...`);
    extractZip(downloadPath, gameDestDir);
    console.log('✓ Extracción completada.');
  } else if (ext === '.iso') {
    if (process.platform === 'win32' && !noLaunch) {
      console.log('💿 Montando imagen ISO en Windows...');
      spawnSync(
        'powershell',
        ['-NoProfile', '-Command', `Mount-DiskImage -ImagePath "${downloadPath}"`],
        { stdio: 'inherit' }
      );
    } else {
      console.log(`💿 Imagen ISO descargada en: ${downloadPath}`);
    }
  } else if ((ext === '.exe' || ext === '.msi') && process.platform === 'win32' && !noLaunch) {
    console.log(`🚀 Lanzando instalador: ${downloadPath}`);
    spawnSync(downloadPath, [], { stdio: 'inherit', shell: true });
  }

  // Register installation locally for `play <gameId>`
  const detectedExe = findLikelyExecutable(gameDestDir);
  const reg = loadRegistry();
  reg[String(gameId)] = {
    title: game.title,
    dir: gameDestDir,
    exe: detectedExe,
    savePath: game.save_path_hint || '',
    updatedAt: new Date().toISOString(),
  };
  saveRegistry(reg);

  const dlcFiles = (files || []).filter((f) => f.role === 'dlc' || f.role === 'patch');
  if (dlcFiles.length > 0) {
    console.log(`ℹ Este juego incluye ${dlcFiles.length} archivo(s) de DLC/Parche dentro de la carpeta.`);
  }
  if (game.notes) {
    console.log(`📝 Notas del juego: ${game.notes}`);
  }
  console.log(`\n✓ Listo en: ${gameDestDir}`);
  if (detectedExe) {
    console.log(`▶ Ejecutable detectado: ${detectedExe}`);
    try {
      const depReport = analyzeGameDependencies(gameDestDir, gameId);
      if (depReport.missing.length > 0) {
        console.log(`⚠ Dependencias faltantes detectadas: ${depReport.missing.map((m) => m.name).join(', ')}`);
        console.log(`  Podés instalarlas automáticamente con: node client/gamefin-client.mjs deps ${gameId} --fix`);
      }
    } catch {
      // ignore analysis errors on install
    }
    console.log(`  Ahora podés jugar con sincronización automática usando:`);
    console.log(`  node client/gamefin-client.mjs play ${gameId} --server ${SERVER}\n`);
  } else {
    console.log('');
  }
}

async function cmdPlay() {
  const gameId = getPositionalArg(1);
  if (!gameId) {
    console.error('Uso: play <gameId> [--exe <ruta_ejecutable>] [--save-dir <ruta>]');
    process.exit(1);
  }

  const { game } = await fetchJson(`/api/games/${gameId}`);
  const reg = loadRegistry();
  const entry = reg[String(gameId)] || {};

  const explicitExe = getFlag('exe', '');
  const emulators = loadEmulators();
  const emuConfig = game.game_type === 'rom' ? emulators[game.platform] : null;
  let romPath = '';
  let exePath = '';
  let launchArgs = [];

  if (game.game_type === 'rom' && emuConfig?.exe) {
    romPath = findLikelyRom(entry.dir || '') || entry.exe || '';
    exePath = expandSavePath(emuConfig.exe, entry.dir || '');
    const rawArgs = (emuConfig.args || '{rom}').split(/\s+/).filter(Boolean);
    launchArgs = rawArgs.map((a) => a.replace(/\{rom\}/g, romPath));
  } else {
    exePath = explicitExe
      ? expandSavePath(explicitExe, entry.dir || '')
      : entry.exe || findLikelyExecutable(entry.dir || '');
  }

  if (!exePath || !fs.existsSync(exePath)) {
    console.error(
      `✖ No se encontró el ejecutable local para "${game.title}".\n` +
        (game.game_type === 'rom'
          ? `  Configurá el emulador para "${game.platform}" con:\n` +
            `  node client/gamefin-client.mjs emulator set "${game.platform}" "C:\\ruta\\emulador.exe"\n`
          : `  Instalalo primero con "install ${gameId}" o pasá la ruta una vez con:\n` +
            `  node client/gamefin-client.mjs play ${gameId} --exe "C:\\ruta\\al\\juego.exe"`)
    );
    process.exit(1);
  }

  // Persist exe & dir in local registry so future `play <id>` needs no flags
  const gameDir = entry.dir || path.dirname(exePath);
  const explicitSaveDir = getFlag('save-dir', '') || emuConfig?.saveDir || '';
  reg[String(gameId)] = {
    ...entry,
    title: game.title,
    dir: gameDir,
    exe: romPath || exePath,
    savePath: explicitSaveDir || game.save_path_hint || entry.savePath || '',
    updatedAt: new Date().toISOString(),
  };
  saveRegistry(reg);

  const saveDir = await resolveSavePathForGame(gameId, explicitSaveDir, game);
  const slotName = getFlag('slot', 'Principal');
  const deviceName = getFlag('device', os.hostname());
  const conflictPolicy = getFlag('conflict', 'cloud');
  const noPull = hasFlag('no-pull');
  const noPush = hasFlag('no-push');

  console.log(`\n🎮 GameFin Cloud Play — ${game.title}`);
  console.log(`   Ejecutable: ${exePath}${romPath ? ` [ROM: ${path.basename(romPath)}]` : ''}`);
  if (saveDir) {
    console.log(`   Carpeta de saves: ${saveDir}`);
  } else {
    console.log(
      '   ⚠ Sin ruta de saves configurada (editala en la web o pasá --save-dir). Se jugará sin Cloud Sync.'
    );
  }

  // 1. Pre-launch Cloud Save Pull
  if (saveDir && !noPull) {
    console.log('\n[1/3] Sincronizando última partida desde el servidor...');
    await pullSave(gameId, saveDir, { silentIfEmpty: true, conflictPolicy });
  }

  // 2. Launch game (or emulator with ROM; on Linux/Bazzite support Steam -applaunch, umu-run, GE-Proton/Proton, wine)
  console.log('\n[2/3] Iniciando juego... (cuando cierres el juego se subirá tu progreso)\n');
  const startTime = Date.now();
  let spawnBin = exePath;
  let spawnArgs = launchArgs;

  let spawnEnv = { ...process.env };
  const hasCmd = (c) => spawnSync('which', [c], { stdio: 'ignore' }).status === 0;
  let launchedViaSteam = false;
  let steamAppId =
    entry.store === 'Steam' && entry.storeId && /^\d+$/.test(String(entry.storeId))
      ? String(entry.storeId)
      : detectSteamAppIdFromPath(exePath);

  // Support Bazzite/Linux .desktop shortcuts (e.g. Desktop icons created by Steam/Heroic/Lutris)
  if (process.platform === 'linux' && path.extname(exePath).toLowerCase() === '.desktop' && fs.existsSync(exePath)) {
    try {
      const desktopTxt = fs.readFileSync(exePath, 'utf8');
      const steamUri = desktopTxt.match(/steam:\/\/rungameid\/(\d+)/i)?.[1];
      if (steamUri) {
        steamAppId = steamUri;
      } else {
        const execLine = desktopTxt.match(/^Exec=(.+)$/m)?.[1]?.replace(/%[uUfFk]/g, '').trim();
        if (execLine) {
          console.log(`🐧 Acceso directo .desktop detectado: ${execLine}`);
          spawnBin = 'bash';
          spawnArgs = ['-lc', execLine];
        }
      }
    } catch {}
  }

  if (process.platform === 'linux' && steamAppId) {
    launchedViaSteam = true;
    console.log(`🎮 Steam detectado (AppID ${steamAppId}): lanzando vía Steam...`);
    if (hasCmd('steam')) {
      spawnBin = 'steam';
      spawnArgs = ['-applaunch', steamAppId];
    } else if (hasCmd('flatpak') && spawnSync('flatpak', ['info', 'com.valvesoftware.Steam'], { stdio: 'ignore' }).status === 0) {
      spawnBin = 'flatpak';
      spawnArgs = ['run', 'com.valvesoftware.Steam', '-applaunch', steamAppId];
    } else {
      spawnBin = 'xdg-open';
      spawnArgs = [`steam://rungameid/${steamAppId}`];
    }
  } else if (process.platform === 'linux' && path.extname(exePath).toLowerCase() === '.exe') {
    const winePrefix = getWinePrefixForGame(gameId);
    fs.mkdirSync(winePrefix, { recursive: true });
    spawnEnv.WINEPREFIX = winePrefix;
    // Pass SteamAppId if steam_appid.txt is present in the game directory
    const appIdTxt = path.join(path.dirname(exePath), 'steam_appid.txt');
    if (fs.existsSync(appIdTxt)) {
      try {
        const idVal = fs.readFileSync(appIdTxt, 'utf8').trim();
        if (/^\d+$/.test(idVal)) spawnEnv.SteamAppId = idVal;
      } catch {}
    }

    const findProtonBin = () => {
      const home = os.homedir();
      const searchDirs = [
        path.join(home, '.steam', 'root', 'compatibilitytools.d'),
        path.join(home, '.local', 'share', 'Steam', 'compatibilitytools.d'),
        path.join(home, '.local', 'share', 'Steam', 'steamapps', 'common'),
        path.join(home, '.var', 'app', 'com.valvesoftware.Steam', '.local', 'share', 'Steam', 'compatibilitytools.d'),
        path.join(home, '.var', 'app', 'com.valvesoftware.Steam', '.local', 'share', 'Steam', 'steamapps', 'common'),
      ];
      for (const dir of searchDirs) {
        if (!fs.existsSync(dir)) continue;
        try {
          const entries = fs
            .readdirSync(dir, { withFileTypes: true })
            .filter((e) => e.isDirectory() && /proton/i.test(e.name))
            .map((e) => e.name)
            .sort()
            .reverse();
          for (const name of entries) {
            const pBin = path.join(dir, name, 'proton');
            if (fs.existsSync(pBin)) return pBin;
          }
        } catch {}
      }
      return '';
    };

    const customRunner = process.env.GAMEFIN_WINE_RUNNER || '';
    const protonBin = findProtonBin();
    if (customRunner) {
      spawnBin = customRunner;
      spawnArgs = [exePath, ...launchArgs];
    } else if (hasCmd('umu-run')) {
      console.log(`🐧 Bazzite/Linux detectado: lanzando .exe con umu-run (WINEPREFIX=${winePrefix})...`);
      spawnBin = 'umu-run';
      spawnArgs = [exePath, ...launchArgs];
    } else if (protonBin) {
      console.log(`🐧 Bazzite/Proton detectado: lanzando .exe con ${path.basename(path.dirname(protonBin))}...`);
      spawnEnv.STEAM_COMPAT_DATA_PATH = winePrefix;
      spawnEnv.STEAM_COMPAT_CLIENT_INSTALL_PATH = path.join(os.homedir(), '.local', 'share', 'Steam');
      spawnBin = protonBin;
      spawnArgs = ['run', exePath, ...launchArgs];
    } else if (hasCmd('wine')) {
      console.log(`🐧 Linux detectado: lanzando .exe con wine (WINEPREFIX=${winePrefix})...`);
      spawnBin = 'wine';
      spawnArgs = [exePath, ...launchArgs];
    } else {
      throw new Error('No se encontró umu-run, Proton ni Wine en este sistema para ejecutar un .exe de Windows.');
    }
  }

  const res = spawnSync(spawnBin, spawnArgs, {
    cwd: fs.existsSync(path.dirname(exePath)) ? path.dirname(exePath) : os.homedir(),
    env: spawnEnv,
    stdio: 'inherit',
    shell: process.platform === 'win32' && path.extname(exePath).toLowerCase() === '.bat',
  });
  if (res.error) {
    throw new Error(`No se pudo ejecutar ${exePath}: ${res.error.message}`);
  }

  // When launched via `steam -applaunch`, Steam returns immediately while the game boots in background.
  // Wait for the game process to appear and exit so Cloud Save Push runs AFTER the session ends!
  if (launchedViaSteam && process.platform === 'linux' && hasCmd('pgrep')) {
    const exeBase = path.basename(exePath, path.extname(exePath));
    const watchPattern = exeBase && exeBase.length >= 4 && !/\.desktop$/i.test(exePath) ? exeBase : `AppId=${steamAppId}`;
    console.log(`⏳ Esperando que cierre el juego en Steam (${watchPattern}) para subir tu partida...`);
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    let seenRunning = false;
    for (let i = 0; i < 20; i += 1) {
      await sleep(1500);
      if (spawnSync('pgrep', ['-fi', watchPattern], { stdio: 'ignore' }).status === 0) {
        seenRunning = true;
        break;
      }
    }
    if (seenRunning) {
      while (spawnSync('pgrep', ['-fi', watchPattern], { stdio: 'ignore' }).status === 0) {
        await sleep(3000);
      }
    }
  }
  const elapsedSeconds = Math.max(1, Math.round((Date.now() - startTime) / 1000));
  const minutes = Math.max(1, Math.round(elapsedSeconds / 60));
  console.log(`\n✓ Sesión finalizada (${minutes} min, código ${res.status ?? 0}).`);

  // Report playtime to GameFin server
  try {
    await fetch(`${SERVER}/api/games/${gameId}/playtime`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ seconds: elapsedSeconds }),
    });
    console.log(`⏱ Tiempo de juego registrado (+${minutes} min).`);
  } catch {
    // non-fatal if offline
  }

  // 3. Post-exit Cloud Save Push
  if (saveDir && !noPush) {
    console.log('\n[3/3] Subiendo progreso actualizado al servidor...');
    if (!fs.existsSync(saveDir)) {
      console.log(`⚠ La carpeta de saves todavía no existe (${saveDir}), no hay nada que subir.`);
    } else {
      await pushSave(gameId, saveDir, {
        slotName,
        deviceName,
        notes: getFlag('notes', `Auto-sync al cerrar sesión (~${minutes} min)`),
      });
    }
  }
  console.log('\n☁ ¡Sincronización terminada!\n');
}

async function cmdSavePush() {
  const gameId = getPositionalArg(1);
  const sourceArg = getPositionalArg(2);
  if (!gameId) {
    console.error('Uso: save-push <gameId> [ruta_carpeta_o_archivo]');
    process.exit(1);
  }

  const resolved = await resolveSavePathForGame(gameId, sourceArg);
  if (!resolved) {
    console.error(
      'No pasaste una ruta y el juego no tiene "Ruta típica de saves" configurada en el servidor.'
    );
    process.exit(1);
  }

  await pushSave(gameId, resolved, {
    slotName: getFlag('slot', 'Principal'),
    deviceName: getFlag('device', os.hostname()),
    notes: getFlag('notes', ''),
  });
}

async function cmdSavePull() {
  const gameId = getPositionalArg(1);
  const targetArg = getPositionalArg(2);
  if (!gameId) {
    console.error('Uso: save-pull <gameId> [carpeta_destino] [--save-id <id>]');
    process.exit(1);
  }

  const resolvedTarget = await resolveSavePathForGame(gameId, targetArg);
  if (!resolvedTarget) {
    console.error(
      'No pasaste una carpeta destino y el juego no tiene "Ruta típica de saves" configurada en el servidor.'
    );
    process.exit(1);
  }

  await pullSave(gameId, resolvedTarget, { requestedId: getFlag('save-id', '') });
}

async function cmdDiscover() {
  console.log('📡 Buscando servidores GameFin en tu red local (LAN)...');
  const servers = await discoverLanServers(1500);
  if (!servers.length) {
    console.log('No se detectaron servidores GameFin en la red local.');
    return;
  }
  console.log(`\nServidores encontrados (${servers.length}):\n`);
  for (const s of servers) {
    console.log(`  • ${s.name} (v${s.version || '?'}) -> ${s.url} [${s.platform || 'lan'}]`);
  }
  console.log('');
}

function cmdEmulator() {
  const sub = getPositionalArg(1);
  const emus = loadEmulators();
  if (!sub || sub === 'list') {
    const keys = Object.keys(emus);
    if (!keys.length) {
      console.log('No hay emuladores configurados todavía.');
      console.log('Ejemplo: node client/gamefin-client.mjs emulator set "Nintendo Switch" "C:\\Ryujinx\\Ryujinx.exe"');
      return;
    }
    console.log('\nEmuladores configurados:\n');
    for (const k of keys) {
      console.log(`  • ${k}: ${emus[k].exe} (args: ${emus[k].args || '{rom}'})`);
    }
    console.log('');
    return;
  }
  if (sub === 'set') {
    const platform = getPositionalArg(2);
    const exe = getPositionalArg(3);
    if (!platform || !exe) {
      console.error('Uso: emulator set "<Plataforma>" "<ruta_emulador.exe>" [--args "{rom}"] [--save-dir "<ruta>"]');
      process.exit(1);
    }
    emus[platform] = {
      exe,
      args: getFlag('args', '{rom}'),
      saveDir: getFlag('save-dir', ''),
    };
    saveEmulators(emus);
    console.log(`✓ Emulador configurado para "${platform}": ${exe}`);
    return;
  }
  console.error(`Subcomando desconocido: ${sub}`);
}

function cmdDeps() {
  const gameId = getPositionalArg(1);
  if (!gameId) {
    console.error('Uso: deps <gameId> [--fix] [--dir <ruta_opcional>]');
    process.exit(1);
  }
  const reg = loadRegistry();
  const entry = reg[String(gameId)];
  const dir = getFlag('dir', entry?.dir || '');
  if (!dir || !fs.existsSync(dir)) {
    console.error(`No se encontró instalación local para el juego #${gameId}. Instalalo primero o pasá --dir.`);
    process.exit(1);
  }

  console.log(`\n🔍 Analizando binarios (.exe/.dll) en: ${dir}...`);
  const report = analyzeGameDependencies(dir, gameId);
  console.log(`   Binarios PE analizados: ${report.scannedBinariesCount}`);
  if (report.winePrefix) console.log(`   Prefijo Wine/Proton: ${report.winePrefix}`);

  if (report.detected.length === 0) {
    console.log('\n✓ No se detectaron dependencias antiguas problemáticas (DirectX 9 / VC++ / PhysX / OpenAL).\n');
  } else {
    console.log('\nDependencias detectadas:');
    for (const d of report.detected) {
      const status = d.advisory ? 'ℹ AVISO' : d.installed ? `✓ INSTALADO (${d.where})` : '✖ FALTA';
      console.log(`  [${status}] ${d.name} (${d.matchedDlls.join(', ')})`);
      if (d.advisory) console.log(`     → ${d.advisory}`);
    }
    console.log('');
  }

  if (report.bundledRedists.length > 0) {
    console.log(`📦 Redistributables incluidos en la carpeta: ${report.bundledRedists.map((f) => path.basename(f)).join(', ')}`);
  }

  if (hasFlag('fix')) {
    console.log('\n🛠 Instalando dependencias faltantes...\n');
    installMissingDependencies(report, console.log);
  } else if (report.missing.length > 0) {
    console.log(`💡 Ejecutá con --fix para instalarlas automáticamente:`);
    console.log(`   node client/gamefin-client.mjs deps ${gameId} --fix\n`);
  }
}

async function cmdScanStores() {
  const res = scanAllInstalledStoreGames();
  console.log(`\n🔍 Juegos detectados: ${res.total} (Steam: ${res.counts.steam} • Epic: ${res.counts.epic} • Xbox/MS: ${res.counts.microsoft})\n`);
  for (const g of res.games) {
    console.log(`  [${g.store.toUpperCase()}] ${g.title} -> ${g.exe || g.dir}`);
  }
  if (!hasFlag('import')) {
    console.log('\n💡 Usá --import (y opcionalmente --sunshine) para registrarlos en GameFin y Sunshine.\n');
    return;
  }
  await ensureServer();
  const reg = loadRegistry();
  const existingByKey = new Map(
    Object.entries(reg)
      .filter(([, e]) => e.storeKey)
      .map(([id, e]) => [e.storeKey, id])
  );
  let created = 0;
  for (const g of res.games) {
    const storeKey = `${g.store}:${g.storeId}`;
    let gameId = existingByKey.get(storeKey);
    let savePath = gameId ? reg[gameId].savePath || '' : '';
    if (!gameId) {
      const r = await fetch(`${SERVER}/api/games/external`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          title: g.title,
          platform: g.platform || 'PC',
          cover_url: g.cover_url || '',
          backdrop_url: g.backdrop_url || '',
          notes: g.notes || `Importado desde ${g.store}`,
        }),
      });
      const data = await r.json();
      if (!r.ok || !data.game?.id) continue;
      gameId = String(data.game.id);
      savePath = data.game.save_path_hint || '';
      created += 1;
    }
    reg[gameId] = {
      ...(reg[gameId] || {}),
      title: g.title,
      dir: g.dir || (g.exe ? path.dirname(g.exe) : ''),
      exe: g.exe || '',
      savePath,
      external: true,
      store: g.store,
      storeId: g.storeId,
      storeKey,
      updatedAt: new Date().toISOString(),
    };
  }
  saveRegistry(reg);
  console.log(`\n✓ Importados ${created} juegos nuevos a GameFin (${SERVER}).`);
  if (hasFlag('sunshine')) {
    const s = syncGamesToSunshine(reg, fileURLToPath(import.meta.url), SERVER);
    console.log(s.error ? `⚠ Sunshine: ${s.error}` : `🌙 Sunshine: ${s.message}`);
  }
}

function cmdPowerAgent() {
  const cfg = loadStreamingConfig();
  const pin = String(getFlag('pin', cfg.powerPin || '')).trim();
  const port = Number(getFlag('port', String(cfg.powerPort || 8096))) || 8096;
  if (!pin) {
    throw new Error('Indicá --pin <PIN> o configurá el PIN de energía en GameFin Duo.');
  }
  saveStreamingConfig({ powerPin: pin, powerPort: port });
  const srv = http.createServer(async (req, res) => {
    const send = (data, code = 200) => {
      res.writeHead(code, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(data));
    };
    const u = new URL(req.url, `http://127.0.0.1:${port}`);
    if (u.pathname === '/api/power/health') {
      return send({ ok: true, hostname: os.hostname(), platform: process.platform });
    }
    if (req.method === 'POST' && (u.pathname === '/api/power/sleep' || u.pathname === '/api/power/shutdown')) {
      let raw = '';
      for await (const c of req) raw += c;
      const body = raw ? JSON.parse(raw) : {};
      const provided = String(req.headers['x-power-pin'] || body.pin || '').trim();
      if (provided !== pin) return send({ error: 'PIN de energía inválido.' }, 401);
      const action = u.pathname.endsWith('/shutdown') ? 'shutdown' : 'sleep';
      send({ ok: true, action, hostname: os.hostname(), message: `${action} ejecutado en ${os.hostname()}.` });
      setTimeout(() => triggerLocalSleepOrShutdown(action), 400);
      return;
    }
    send({ error: 'Not found' }, 404);
  });
  srv.listen(port, '0.0.0.0', () => {
    console.log(`🌙 Agente de energía remota GameFin escuchando en 0.0.0.0:${port} (PIN activo)`);
  });
}

// Run CLI only when executed directly
if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith('gamefin-client.mjs')) {
  try {
    if (!command || command === 'help' || command === '--help') {
      printHelp();
    } else if (command === 'discover') {
      await cmdDiscover();
    } else if (command === 'emulator') {
      cmdEmulator();
    } else if (command === 'deps') {
      cmdDeps();
    } else if (command === 'scan-stores') {
      await cmdScanStores();
    } else if (command === 'power-agent') {
      cmdPowerAgent();
    } else {
      await ensureServer();
      if (command === 'list') {
        await cmdList();
      } else if (command === 'install') {
        await cmdInstall();
      } else if (command === 'play') {
        await cmdPlay();
      } else if (command === 'save-push') {
        await cmdSavePush();
      } else if (command === 'save-pull') {
        await cmdSavePull();
      } else {
        console.error(`Comando desconocido: ${command}`);
        printHelp();
        process.exit(1);
      }
    }
  } catch (err) {
    console.error(`✖ Error: ${err.message}`);
    process.exit(1);
  }
}
