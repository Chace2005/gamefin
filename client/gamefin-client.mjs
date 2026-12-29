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
  enqueuePendingSave,
  extractVersionTag,
  fingerprintLocalSave,
  getActiveProfileFromConfig,
  getRegistryPathForActiveProfile,
  isMachineConfigFile,
  pruneLocalSaveBackups,
  recordSyncedSave,
  removePendingSave,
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
const ACTIVE_PROFILE = getActiveProfileFromConfig();
const ACTIVE_USER_ID = Number(getFlag('user', String(ACTIVE_PROFILE.id || ''))) || null;

// Automatically attach X-GameFin-User & X-GameFin-Pin to all GameFin server HTTP requests
const _origFetch = globalThis.fetch;
globalThis.fetch = function gamefinFetch(input, init = {}) {
  const urlStr = typeof input === 'string' ? input : (input?.url || '');
  if (SERVER && urlStr.startsWith(SERVER)) {
    const hdrs = new Headers(init?.headers || (typeof input !== 'string' ? input?.headers : undefined));
    if (ACTIVE_USER_ID && !hdrs.has('X-GameFin-User')) {
      hdrs.set('X-GameFin-User', String(ACTIVE_USER_ID));
    }
    if (ACTIVE_PROFILE.lanPin && !hdrs.has('X-GameFin-Pin')) {
      hdrs.set('X-GameFin-Pin', ACTIVE_PROFILE.lanPin);
    }
    return _origFetch(input, { ...init, headers: hdrs });
  }
  return _origFetch(input, init);
};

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
const REGISTRY_PATH = getRegistryPathForActiveProfile(ACTIVE_PROFILE);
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

  let expanded = rawPath.trim().replace(/<GAME_DIR>|\{GAME_DIR\}/gi, '%GAME_DIR%');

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

const IGNORED_DIR_REGEX =
  /^(updates?|patch(?:es)?|dlcs?|bonus|soundtrack|ost|redist|_commonredist|directx|vcredist|crack|codex|rune|plaza|flt|tenoke|elamigos|hoodlum|skidrow|empress|__macosx|_iso_extract)$/i;

const IGNORED_EXE_REGEX =
  /\b(unins\d*|uninstall|setup|install|installer|autorun|update|patch|hotfix|dlc|vcredist|dxsetup|redist|crash|unitycrashhandler|ue4prereq|dotNetFx|directx|quicksfv|md5)\b/i;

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
        if (IGNORED_DIR_REGEX.test(entry.name)) continue;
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

async function downloadWithResume(url, destPath, extraHeaders = {}) {
  let existingSize = 0;
  if (fs.existsSync(destPath)) {
    existingSize = fs.statSync(destPath).size;
  }

  const headers = {
    ...extraHeaders,
    ...(existingSize > 0 ? { Range: `bytes=${existingSize}-` } : {}),
  };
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
  // Map Windows env vars OR previously stored Wine/Proton prefix paths to relative paths inside drive_c/users/<user>/
  const clean = rawHint.trim().replace(/\\/g, '/');
  let winRel = '';
  if (/^%APPDATA%\//i.test(clean)) winRel = 'AppData/Roaming/' + clean.replace(/^%APPDATA%\//i, '');
  else if (/^%LOCALAPPDATA%\//i.test(clean)) winRel = 'AppData/Local/' + clean.replace(/^%LOCALAPPDATA%\//i, '');
  else if (/^%DOCUMENTS%\//i.test(clean)) winRel = 'Documents/' + clean.replace(/^%DOCUMENTS%\//i, '');
  else if (/^%USERPROFILE%\//i.test(clean)) winRel = clean.replace(/^%USERPROFILE%\//i, '');
  else {
    const driveCMatch = clean.match(/\/drive_c\/users\/[^/]+\/(.+)$/i);
    if (driveCMatch) winRel = driveCMatch[1];
    else return '';
  }

  const userDirs = ['steamuser', os.userInfo().username, 'Public'];
  const prefixCandidates = [];

  // 0. Active Steam Proton prefix (set by Steam or derived from reaper AppId in gamefin-steam-wrap!)
  const activeCompat = String(process.env.STEAM_COMPAT_DATA_PATH || '').trim();
  if (activeCompat) {
    const activePfx = path.join(activeCompat, 'pfx');
    for (const u of userDirs) {
      const exact = path.join(activePfx, 'drive_c', 'users', u, winRel);
      if (fs.existsSync(exact)) return exact;
    }
    return path.join(activePfx, 'drive_c', 'users', 'steamuser', winRel);
  }

  // 1. Collect all Steam compatdata roots (including secondary libraries / SD cards)
  const steamRoots = [
    path.join(home, '.local', 'share', 'Steam'),
    path.join(home, '.steam', 'steam'),
    path.join(home, '.var', 'app', 'com.valvesoftware.Steam', '.local', 'share', 'Steam'),
  ];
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
  prefixCandidates.push(getWinePrefixForGame(gameId));
  prefixCandidates.push(path.join(getWinePrefixForGame(gameId), 'pfx'));

  // Gather ALL existing matching save folders across GameFin prefix, Steam compatdata, and Heroic
  // and pick the one with the MOST RECENTLY modified save file!
  const foundDirs = new Set();
  for (const pfx of prefixCandidates) {
    for (const u of userDirs) {
      const candidate = path.join(pfx, 'drive_c', 'users', u, winRel);
      if (fs.existsSync(candidate)) foundDirs.add(candidate);
    }
  }
  for (const sa of steamAppsDirs) {
    const compatRoot = path.join(sa, 'compatdata');
    if (!fs.existsSync(compatRoot)) continue;
    try {
      for (const ent of fs.readdirSync(compatRoot, { withFileTypes: true })) {
        if (!ent.isDirectory()) continue;
        const candidate = path.join(compatRoot, ent.name, 'pfx', 'drive_c', 'users', 'steamuser', winRel);
        if (fs.existsSync(candidate)) foundDirs.add(candidate);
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
          if (fs.existsSync(c1)) foundDirs.add(c1);
          const c2 = path.join(heroicPfxRoot, ent.name, 'drive_c', 'users', u, winRel);
          if (fs.existsSync(c2)) foundDirs.add(c2);
        }
      }
    } catch {}
  }

  if (foundDirs.size > 0) {
    let bestDir = '';
    let bestMtime = -1;
    for (const d of foundDirs) {
      const fp = fingerprintLocalSave(d);
      if (fp.exists && fp.latestMtimeMs > bestMtime) {
        bestMtime = fp.latestMtimeMs;
        bestDir = d;
      }
    }
    return bestDir || Array.from(foundDirs)[0];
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
  let rawHint = explicitPath || game.save_path_hint || entry.savePath || '';

  if (!rawHint && SERVER) {
    try {
      const suggRes = await fetchJson(`/api/games/${gameId}/save-suggestions`);
      const firstSugg = (suggRes.suggestions || [])[0]?.path || '';
      if (firstSugg) {
        rawHint = firstSugg;
        console.log(`💡 Ruta sugerida por GameFin para "${game.title || gameId}": ${rawHint}`);
      }
    } catch {
      // ignore suggestion fetch errors
    }
  }

  if (rawHint) {
    // When running inside Steam's Proton session (gamefin-steam-wrap), ALWAYS target Steam's active prefix first!
    if (process.env.STEAM_COMPAT_DATA_PATH) {
      const activeSteamSave = findProtonSavePathOnLinux(rawHint, gameId, entry);
      if (activeSteamSave) return activeSteamSave;
    }

    // On Bazzite/Linux, if rawHint is a Windows %VAR% or a cached Wine/Proton drive_c path,
    // scan ALL Proton/Wine prefixes and pick the one with the most recently modified save!
    if (process.platform === 'linux' && (/^%[A-Za-z_]+%/.test(rawHint) || /\/drive_c\/users\//i.test(rawHint))) {
      const newestProton = findProtonSavePathOnLinux(rawHint, gameId, {
        ...entry,
        storeId: entry.storeId || detectSteamAppIdFromPath(entry.exe || gameDir),
      });
      if (newestProton && fs.existsSync(newestProton)) return newestProton;
    }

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
    console.log(`📦 Comprimiendo partidas guardadas: ${resolvedSource}...`);
    const allFiles = [];
    const walkSave = (dir) => {
      for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
        if (ent.name.startsWith('.')) continue;
        const full = path.join(dir, ent.name);
        if (ent.isDirectory()) walkSave(full);
        else if (ent.isFile()) allFiles.push({ full, rel: path.relative(resolvedSource, full).replace(/\\/g, '/') });
      }
    };
    walkSave(resolvedSource);
    const excluded = allFiles.filter((f) => isMachineConfigFile(f.rel));
    const included = allFiles.filter((f) => !isMachineConfigFile(f.rel));
    const toPack = included.length > 0 ? included : allFiles;
    if (included.length > 0 && excluded.length > 0) {
      const sample = excluded.slice(0, 3).map((e) => path.basename(e.rel)).join(', ');
      console.log(`🖥 Omitidos ${excluded.length} archivo(s) de config de máquina (${sample}) para mantener tus gráficos independientes.`);
    }
    await new Promise((resolve, reject) => {
      const output = fs.createWriteStream(tmpZip);
      const archive = archiver('zip', { zlib: { level: 6 } });
      output.on('close', resolve);
      archive.on('error', reject);
      archive.pipe(output);
      for (const f of toPack) {
        archive.file(f.full, { name: f.rel });
      }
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
  let res;
  try {
    res = await fetch(`${SERVER}/api/games/${gameId}/saves`, {
      method: 'POST',
      body: formData,
      signal: AbortSignal.timeout(180000),
    });
  } catch (netErr) {
    // Tablet offline -> Fallback directly to Google Drive if configured
    const fb = loadDriveFallbackConfig();
    const cachedGame = loadCachedGame(gameId);
    if (fb && fb.bridgeUrl) {
      console.log('☁️ Tablet sin conexión — subiendo partida directo a tu Google Drive (Modo Respaldo)...');
      try {
        let upData = {};
        const gameTitle = cachedGame?.title || `Game_${gameId}`;
        if (fileBuffer.length > 20 * 1024 * 1024) {
          // > 20 MB: Apps Script doPost has a 50 MB limit (~35 MB raw before base64) -> use direct Drive API via action=token
          const sep = fb.bridgeUrl.includes('?') ? '&' : '?';
          const tokUrl = `${fb.bridgeUrl}${sep}action=token&secret=${encodeURIComponent(fb.bridgeSecret || '')}`;
          const tokRes = await fetch(tokUrl, { signal: AbortSignal.timeout(20000) });
          const tokJson = await tokRes.json().catch(() => ({}));
          if (!tokRes.ok || !tokJson.accessToken) {
            throw new Error(tokJson.error || `No se pudo obtener token Drive (HTTP ${tokRes.status})`);
          }
          const token = tokJson.accessToken;
          let parentId = fb.folderId || '';
          if (parentId) {
            const safeGame = gameTitle.replace(/[\\/:*?"<>|]/g, '_').trim() || `Game_${gameId}`;
            const q = `'${parentId}' in parents and name = '${safeGame.replace(/'/g, "\\'")}' and mimeType = 'application/vnd.google-apps.folder' and trashed = false`;
            const lsRes = await fetch(`https://www.googleapis.com/drive/v3/files?q=${encodeURIComponent(q)}&fields=files(id)&pageSize=1`, {
              headers: { Authorization: `Bearer ${token}` },
              signal: AbortSignal.timeout(15000),
            });
            const lsJson = await lsRes.json().catch(() => ({}));
            if (lsJson.files?.[0]?.id) {
              parentId = lsJson.files[0].id;
            } else {
              const mkRes = await fetch('https://www.googleapis.com/drive/v3/files?fields=id', {
                method: 'POST',
                headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
                body: JSON.stringify({ name: safeGame, mimeType: 'application/vnd.google-apps.folder', parents: [parentId] }),
                signal: AbortSignal.timeout(15000),
              });
              const mkJson = await mkRes.json().catch(() => ({}));
              if (mkJson.id) parentId = mkJson.id;
            }
          }
          const boundary = `gamefin_${Date.now()}`;
          const meta = {
            name: `${slotName}_${fileName}`,
            ...(parentId ? { parents: [parentId] } : {}),
          };
          const body = Buffer.concat([
            Buffer.from(`--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(meta)}\r\n--${boundary}\r\nContent-Type: application/octet-stream\r\n\r\n`, 'utf8'),
            fileBuffer,
            Buffer.from(`\r\n--${boundary}--`, 'utf8'),
          ]);
          const dRes = await fetch('https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,webViewLink', {
            method: 'POST',
            headers: { Authorization: `Bearer ${token}`, 'Content-Type': `multipart/related; boundary=${boundary}` },
            body,
            signal: AbortSignal.timeout(180000),
          });
          const dJson = await dRes.json().catch(() => ({}));
          if (!dRes.ok || !dJson.id) {
            throw new Error(dJson.error?.message || `Google Drive API HTTP ${dRes.status}`);
          }
          upData = { fileId: dJson.id, webViewLink: dJson.webViewLink || '' };
        } else {
          const upRes = await fetch(fb.bridgeUrl, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              action: 'upload',
              secret: fb.bridgeSecret || '',
              folderId: fb.folderId || '',
              gameTitle,
              slotName,
              fileName,
              sha256: '',
              contentBase64: fileBuffer.toString('base64'),
            }),
            signal: AbortSignal.timeout(90000),
          });
          upData = await upRes.json().catch(() => ({}));
          if (!upRes.ok || upData.error) {
            throw new Error(upData.error || `Drive Bridge HTTP ${upRes.status}`);
          }
        }
        if (cleanupTemp) fs.unlinkSync(uploadPath);
        console.log('✓ Partida guardada directo en Google Drive (Modo Respaldo).');
        try {
          const fp = fingerprintLocalSave(resolvedSource);
          recordSyncedSave(gameId, { saveId: `drive_${upData.fileId || Date.now()}`, localHash: fp.hash });
        } catch {}
        return { id: upData.fileId || 0, drive_synced: true, fallback: true };
      } catch (fbErr) {
        if (cleanupTemp && fs.existsSync(uploadPath)) fs.unlinkSync(uploadPath);
        throw new Error(`Tablet sin conexión y respaldo Drive falló: ${fbErr.message}`);
      }
    }
    if (cleanupTemp && fs.existsSync(uploadPath)) fs.unlinkSync(uploadPath);
    throw netErr;
  }
  const data = await res.json().catch(() => ({}));
  if (cleanupTemp && fs.existsSync(uploadPath)) fs.unlinkSync(uploadPath);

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
    removePendingSave(gameId);
  } catch {
    // non-fatal
  }
  return data.save;
}

function parseCloudTimestampMs(raw) {
  if (!raw) return 0;
  const s = String(raw).trim();
  // SQLite datetime('now') produces "YYYY-MM-DD HH:MM:SS" in UTC without 'T' or 'Z'
  const iso = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/.test(s) ? s.replace(' ', 'T') + 'Z' : s;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : 0;
}

async function pullSave(
  gameId,
  resolvedTarget,
  { requestedId = '', silentIfEmpty = false, conflictPolicy = 'newest' } = {}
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
  const localFp = conflict.local;
  const cloudMs = parseCloudTimestampMs(chosen.created_at);

  // Automatic sync ('newest'): NEVER overwrite a newer local save with an older cloud save!
  if (!requestedId && conflictPolicy === 'newest' && localFp?.exists) {
    if (conflict.lastSynced && Number(conflict.lastSynced.saveId) === Number(chosen.id) && conflict.lastSynced.localHash === localFp.hash) {
      console.log(`✓ Tu partida local ya está sincronizada con la última versión de la nube (#${chosen.id}).`);
      return { skippedAlreadySynced: true };
    }
    if (cloudMs > 0 && localFp.latestMtimeMs > cloudMs + 5000) {
      console.log(
        `🛡 Tu partida LOCAL (${new Date(localFp.latestMtimeMs).toLocaleString()}) es más reciente que la nube (${new Date(cloudMs).toLocaleString()}). Conservando tu progreso local.`
      );
      return { skippedForLocalNewer: true };
    }
  }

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
    const pruned = pruneLocalSaveBackups(resolvedTarget, 5);
    if (pruned > 0) console.log(`🧹 Rotación automática: ${pruned} respaldo(s) antiguo(s) eliminados (se conservan los últimos 5).`);
  }

  fs.mkdirSync(resolvedTarget, { recursive: true });
  const tmpFile = path.join(os.tmpdir(), `gamefin_pull_${chosen.id}_${chosen.file_name}`);

  console.log(`⬇ Descargando save #${chosen.id} (${chosen.slot_name} / ${chosen.device_name})...`);
  const res = await fetch(`${SERVER}/api/saves/${chosen.id}/download`);
  if (!res.ok) throw new Error(`Error descargando save: HTTP ${res.status}`);
  const origin = res.headers.get('x-gamefin-source') || 'local-disk';
  await pipeline(Readable.fromWeb(res.body), fs.createWriteStream(tmpFile));

  if (path.extname(tmpFile).toLowerCase() === '.zip') {
    // Extract into temp staging dir and copy only savegame files, preserving local machine graphics/config files
    const stageDir = path.join(os.tmpdir(), `gamefin_pull_stage_${chosen.id}_${Date.now()}`);
    fs.mkdirSync(stageDir, { recursive: true });
    try {
      extractZip(tmpFile, stageDir);
      const stagedFiles = [];
      const walkStage = (dir) => {
        for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
          const full = path.join(dir, ent.name);
          if (ent.isDirectory()) walkStage(full);
          else if (ent.isFile()) stagedFiles.push({ full, rel: path.relative(stageDir, full).replace(/\\/g, '/') });
        }
      };
      walkStage(stageDir);
      const saveOnly = stagedFiles.filter((f) => !isMachineConfigFile(f.rel));
      const toCopy = saveOnly.length > 0 ? saveOnly : stagedFiles;
      let skippedCfg = 0;
      for (const f of stagedFiles) {
        if (!toCopy.includes(f)) {
          skippedCfg += 1;
          continue;
        }
        const outPath = path.join(resolvedTarget, f.rel);
        fs.mkdirSync(path.dirname(outPath), { recursive: true });
        fs.copyFileSync(f.full, outPath);
      }
      if (skippedCfg > 0) {
        console.log(`🖥 Conservados tus ajustes gráficos locales (${skippedCfg} archivo(s) de config del otro equipo omitidos).`);
      }
    } finally {
      try { fs.rmSync(stageDir, { recursive: true, force: true }); } catch {}
      try { fs.unlinkSync(tmpFile); } catch {}
    }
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

function hasSystemCmd(cmd) {
  const check = process.platform === 'win32' ? 'where' : 'which';
  return spawnSync(check, [cmd], { stdio: 'ignore' }).status === 0;
}

function findProtonBinLinux() {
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
}

function toWineWindowsPath(linuxPath) {
  const abs = path.resolve(linuxPath);
  return 'Z:' + abs.replace(/\//g, '\\');
}

function runInstallerExe(exePath, gameId, suggestedDestDir = '') {
  const spawnEnv = { ...process.env };
  const destArg = suggestedDestDir
    ? (process.platform === 'win32'
        ? `/DIR=${path.resolve(suggestedDestDir)}`
        : `/DIR=${toWineWindowsPath(suggestedDestDir)}`)
    : '';
  const extraArgs = destArg ? [destArg] : [];

  if (process.platform === 'win32') {
    console.log(`🚀 Ejecutando instalador: ${path.basename(exePath)}`);
    const res = spawnSync(exePath, extraArgs, {
      cwd: path.dirname(exePath),
      env: spawnEnv,
      stdio: 'inherit',
    });
    return res.status === 0;
  }

  const winePrefix = getWinePrefixForGame(gameId);
  fs.mkdirSync(winePrefix, { recursive: true });
  spawnEnv.WINEPREFIX = winePrefix;

  const customRunner = process.env.GAMEFIN_WINE_RUNNER || '';
  const protonBin = findProtonBinLinux();
  let bin = '';
  let argsList = [];

  if (customRunner) {
    bin = customRunner;
    argsList = [exePath, ...extraArgs];
  } else if (hasSystemCmd('umu-run')) {
    console.log(`🐧 Bazzite/umu-run → ejecutando ${path.basename(exePath)} (WINEPREFIX=${winePrefix})`);
    bin = 'umu-run';
    argsList = [exePath, ...extraArgs];
  } else if (protonBin) {
    console.log(`🐧 Bazzite/${path.basename(path.dirname(protonBin))} → ejecutando ${path.basename(exePath)}`);
    spawnEnv.STEAM_COMPAT_DATA_PATH = winePrefix;
    spawnEnv.STEAM_COMPAT_CLIENT_INSTALL_PATH = path.join(os.homedir(), '.local', 'share', 'Steam');
    bin = protonBin;
    argsList = ['run', exePath, ...extraArgs];
  } else if (hasSystemCmd('wine')) {
    console.log(`🐧 Wine → ejecutando ${path.basename(exePath)} (WINEPREFIX=${winePrefix})`);
    bin = 'wine';
    argsList = [exePath, ...extraArgs];
  } else {
    throw new Error('No se encontró umu-run, Proton ni Wine en este sistema para ejecutar el instalador .exe.');
  }

  if (suggestedDestDir) {
    console.log(`📁 Carpeta destino sugerida en el instalador: ${toWineWindowsPath(suggestedDestDir)}`);
  }
  const res = spawnSync(bin, argsList, {
    cwd: path.dirname(exePath),
    env: spawnEnv,
    stdio: 'inherit',
  });
  return !res.error;
}

function mountIsoSync(isoPath, fallbackTempBase) {
  const absIso = path.resolve(isoPath);
  if (process.platform === 'win32') {
    const esc = absIso.replace(/'/g, "''");
    const ps = `$img = Mount-DiskImage -ImagePath '${esc}' -PassThru; Start-Sleep -Milliseconds 500; $vol = $img | Get-Volume; if ($vol -and $vol.DriveLetter) { Write-Output ($vol.DriveLetter + ':\\') }`;
    const r = spawnSync('powershell.exe', ['-NoProfile', '-Command', ps], { encoding: 'utf8' });
    const mountDir = (r.stdout || '').trim().split(/\r?\n/).pop()?.trim() || '';
    if (mountDir && fs.existsSync(mountDir)) {
      return {
        mountDir,
        unmount: () => {
          console.log(`💿 Desmontando ISO: ${path.basename(absIso)}...`);
          spawnSync('powershell.exe', ['-NoProfile', '-Command', `Dismount-DiskImage -ImagePath '${esc}'`], { stdio: 'ignore' });
        },
      };
    }
    throw new Error(`No se pudo montar el ISO en Windows: ${(r.stderr || '').trim()}`);
  }

  // Bazzite / Linux: udisksctl loop-setup + mount (no root needed)
  if (hasSystemCmd('udisksctl')) {
    const loopRes = spawnSync('udisksctl', ['loop-setup', '-f', absIso], { encoding: 'utf8' });
    const devMatch = (loopRes.stdout || '').match(/(\/dev\/loop\d+)/);
    if (loopRes.status === 0 && devMatch) {
      const loopDev = devMatch[1];
      const mountRes = spawnSync('udisksctl', ['mount', '-b', loopDev], { encoding: 'utf8' });
      const mpMatch = (mountRes.stdout || '').match(/at\s+(.+?)\.?\s*$/m);
      const mountDir = mpMatch ? mpMatch[1].trim() : '';
      if (mountDir && fs.existsSync(mountDir)) {
        return {
          mountDir,
          unmount: () => {
            console.log(`💿 Desmontando ISO (${loopDev})...`);
            spawnSync('udisksctl', ['unmount', '-b', loopDev], { stdio: 'ignore' });
            spawnSync('udisksctl', ['loop-delete', '-b', loopDev], { stdio: 'ignore' });
          },
        };
      }
      spawnSync('udisksctl', ['loop-delete', '-b', loopDev], { stdio: 'ignore' });
    }
  }

  // Fallback: extract ISO into temporary directory using 7z or bsdtar
  const tempDir = path.join(fallbackTempBase, '_iso_extract');
  fs.mkdirSync(tempDir, { recursive: true });
  if (hasSystemCmd('7z')) {
    console.log(`📦 Extrayendo ISO temporalmente con 7z...`);
    const r = spawnSync('7z', ['x', '-y', `-o${tempDir}`, absIso], { stdio: 'inherit' });
    if (r.status === 0) {
      return {
        mountDir: tempDir,
        unmount: () => {
          console.log('🧹 Limpiando extracción temporal del ISO...');
          try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch {}
        },
      };
    }
  }
  if (hasSystemCmd('bsdtar')) {
    console.log(`📦 Extrayendo ISO temporalmente con bsdtar...`);
    const r = spawnSync('bsdtar', ['-xf', absIso, '-C', tempDir], { stdio: 'inherit' });
    if (r.status === 0) {
      return {
        mountDir: tempDir,
        unmount: () => {
          console.log('🧹 Limpiando extracción temporal del ISO...');
          try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch {}
        },
      };
    }
  }
  throw new Error('No se pudo montar ni extraer el archivo .iso (falta udisksctl, 7z o bsdtar).');
}

function findMainIsoInDir(rootDir) {
  const isos = [];
  const walk = (dir, depth) => {
    if (depth > 2) return;
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const ent of entries) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        if (IGNORED_DIR_REGEX.test(ent.name)) continue;
        walk(full, depth + 1);
      } else if (ent.isFile() && path.extname(ent.name).toLowerCase() === '.iso') {
        const st = fs.statSync(full);
        isos.push({ full, size: st.size, depth });
      }
    }
  };
  walk(rootDir, 0);
  isos.sort((a, b) => b.size - a.size || a.depth - b.depth);
  return isos[0]?.full || '';
}

function findSetupExeInDir(dir) {
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return ''; }
  const exes = [];
  for (const ent of entries) {
    if (!ent.isFile()) continue;
    const ext = path.extname(ent.name).toLowerCase();
    if (ext !== '.exe' && ext !== '.msi') continue;
    const lower = ent.name.toLowerCase();
    let score = 0;
    if (/^setup\.(exe|msi)$/.test(lower)) score = 100;
    else if (/^install(er)?\.(exe|msi)$/.test(lower)) score = 90;
    else if (/setup|install/.test(lower)) score = 75;
    else if (/^autorun\.exe$/.test(lower)) score = 60;
    else score = 30;
    exes.push({ full: path.join(dir, ent.name), score, size: fs.statSync(path.join(dir, ent.name)).size });
  }
  exes.sort((a, b) => b.score - a.score || b.size - a.size);
  return exes[0]?.full || '';
}

function findExtraSubdirs(rootDir) {
  const updateRe = /^(updates?|patch(?:es)?|hotfix(?:es)?|fix(?:es)?)$/i;
  const dlcRe = /^(dlcs?|expansions?|bonus|season[\s._-]?pass)$/i;
  const found = [];
  const walk = (dir, depth) => {
    if (depth > 2) return;
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const ent of entries) {
      if (!ent.isDirectory()) continue;
      const full = path.join(dir, ent.name);
      if (updateRe.test(ent.name)) found.push({ full, name: ent.name, kind: 'update', order: 1 });
      else if (dlcRe.test(ent.name)) found.push({ full, name: ent.name, kind: 'dlc', order: 2 });
      else if (!IGNORED_DIR_REGEX.test(ent.name)) walk(full, depth + 1);
    }
  };
  walk(rootDir, 0);
  found.sort((a, b) => a.order - b.order || a.name.localeCompare(b.name, undefined, { numeric: true }));
  return found;
}

function collectInstallersInSubdir(subdir) {
  const items = [];
  const walk = (dir, depth) => {
    if (depth > 2) return;
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    entries.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
    for (const ent of entries) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        walk(full, depth + 1);
      } else if (ent.isFile()) {
        const ext = path.extname(ent.name).toLowerCase();
        if (ext === '.exe' || ext === '.msi' || ext === '.iso') {
          items.push({ full, ext, name: ent.name });
        }
      }
    }
  };
  walk(subdir, 0);
  return items;
}

function runIsoInstallPipeline(gameId, gameDestDir) {
  const mainIso = findMainIsoInDir(gameDestDir);
  if (!mainIso) return { handled: false, detectedExe: '' };

  console.log(`\n💿 ISO principal detectado: ${path.basename(mainIso)}`);
  const extraDirs = findExtraSubdirs(gameDestDir);

  let mountHandle = null;
  try {
    mountHandle = mountIsoSync(mainIso, gameDestDir);
    console.log(`✓ ISO montado en: ${mountHandle.mountDir}`);

    const setupExe = findSetupExeInDir(mountHandle.mountDir);
    if (!setupExe) {
      throw new Error(`No se encontró setup.exe dentro de ${mountHandle.mountDir}`);
    }
    console.log(`\n▶ Paso 1/3: Instalando juego principal (${path.basename(setupExe)})...`);
    console.log(`ℹ Cuando se abra el asistente, instalalo en: ${process.platform === 'win32' ? gameDestDir : toWineWindowsPath(gameDestDir)}`);
    runInstallerExe(setupExe, gameId, gameDestDir);
  } finally {
    if (mountHandle) {
      try { mountHandle.unmount(); } catch {}
    }
  }

  // Detect where the game actually got installed (gameDestDir or Wine prefix drive_c fallback)
  let detectedExe = findLikelyExecutable(gameDestDir);
  let resolvedGameDir = detectedExe ? path.dirname(detectedExe) : gameDestDir;

  if (!detectedExe && process.platform !== 'win32') {
    const prefixDriveC = path.join(getWinePrefixForGame(gameId), 'drive_c');
    const probeDirs = [
      path.join(prefixDriveC, 'Games'),
      path.join(prefixDriveC, 'Program Files'),
      path.join(prefixDriveC, 'Program Files (x86)'),
    ];
    for (const pd of probeDirs) {
      const candidate = findLikelyExecutable(pd);
      if (candidate) {
        detectedExe = candidate;
        resolvedGameDir = path.dirname(candidate);
        console.log(`✓ Juego detectado dentro del prefijo Wine/Proton: ${candidate}`);
        break;
      }
    }
  }

  // Step 2: Run Updates and DLCs pointing to the installed game folder
  if (extraDirs.length > 0 && detectedExe) {
    console.log(`\n▶ Paso 2/3: Aplicando ${extraDirs.length} carpeta(s) de Updates/DLC en ${resolvedGameDir}...`);
    for (const extra of extraDirs) {
      const installers = collectInstallersInSubdir(extra.full);
      for (const inst of installers) {
        console.log(`🔄 Ejecutando ${extra.name}/${inst.name}...`);
        if (inst.ext === '.iso') {
          let updMount = null;
          try {
            updMount = mountIsoSync(inst.full, gameDestDir);
            const updSetup = findSetupExeInDir(updMount.mountDir);
            if (updSetup) runInstallerExe(updSetup, gameId, resolvedGameDir);
          } finally {
            if (updMount) {
              try { updMount.unmount(); } catch {}
            }
          }
        } else {
          runInstallerExe(inst.full, gameId, resolvedGameDir);
        }
      }
    }
    // Re-scan exe in case update replaced/moved it
    const refreshedExe = findLikelyExecutable(resolvedGameDir) || findLikelyExecutable(gameDestDir);
    if (refreshedExe) detectedExe = refreshedExe;
  }

  // Step 3: Safe cleanup — ONLY delete ISO & Update/DLC folders if the real game .exe was found!
  if (detectedExe) {
    console.log(`\n▶ Paso 3/3: Limpiando archivos de instalación (.iso y Updates/DLC)...`);
    try {
      if (fs.existsSync(mainIso)) {
        fs.rmSync(mainIso, { force: true });
        console.log(`🧹 Eliminado ISO: ${path.basename(mainIso)}`);
      }
    } catch (e) {
      console.log(`⚠ No se pudo eliminar el ISO (${e.message})`);
    }
    for (const extra of extraDirs) {
      try {
        if (fs.existsSync(extra.full)) {
          fs.rmSync(extra.full, { recursive: true, force: true });
          console.log(`🧹 Eliminada carpeta: ${extra.name}`);
        }
      } catch (e) {
        console.log(`⚠ No se pudo eliminar ${extra.name}: ${e.message}`);
      }
    }
  } else {
    console.log(`\n⚠ No se detectó ningún ejecutable instalado del juego.`);
    console.log(`  Se conservaron ${path.basename(mainIso)} y Updates/DLC sin borrar para que puedas reintentar.`);
  }

  return { handled: true, detectedExe, resolvedGameDir };
}

function loadDriveFallbackConfig() {
  try {
    const cfgPath = path.join(os.homedir(), '.gamefin', 'launcher-config.json');
    if (!fs.existsSync(cfgPath)) return null;
    const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    return cfg?.driveFallback || null;
  } catch {
    return null;
  }
}

function loadCachedGame(gameId) {
  try {
    const cachePath = path.join(os.homedir(), '.gamefin', 'catalog-cache.json');
    if (!fs.existsSync(cachePath)) return null;
    const cache = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
    return (cache?.games || []).find((g) => String(g.id) === String(gameId)) || null;
  } catch {
    return null;
  }
}

async function getDriveFallbackToken(fb) {
  const bridgeUrl = fb?.sharedBridgeUrl || fb?.bridgeUrl || '';
  const bridgeSecret = fb?.sharedBridgeSecret || fb?.bridgeSecret || '';
  if (!bridgeUrl) throw new Error('No hay puente Google Drive de respaldo configurado.');
  const u = new URL(bridgeUrl);
  u.searchParams.set('action', 'token');
  if (bridgeSecret) u.searchParams.set('secret', bridgeSecret);
  const res = await fetch(u, { signal: AbortSignal.timeout(15000) });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.accessToken) {
    throw new Error(data.error || `No se pudo obtener token de Google Drive (HTTP ${res.status})`);
  }
  return data.accessToken;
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

  let game = null;
  let files = [];
  let offlineFallback = false;
  try {
    const res = await fetchJson(`/api/games/${gameId}`);
    game = res.game;
    files = res.files || [];
  } catch (err) {
    const cached = loadCachedGame(gameId);
    if (!cached) throw err;
    game = cached;
    files = [];
    offlineFallback = true;
    console.log('☁️ Tablet sin conexión — usando Modo Respaldo (Google Drive)...');
  }
  console.log(
    `\n🎮 Preparando: ${game.title} [${String(game.game_type || 'portable').toUpperCase()} • ${formatBytes(game.size_bytes)}]`
  );

  const safeFolder = game.title.replace(/[^a-zA-Z0-9._-\s]/g, '_').trim() || `game_${game.id}`;
  const gameDestDir = path.join(destBase, safeFolder);
  fs.mkdirSync(gameDestDir, { recursive: true });

  const isDriveGame =
    String(game.abs_path || '').startsWith('gdrive://') ||
    (Array.isArray(files) && files.some((f) => String(f.abs_path || '').startsWith('gdrive://')));

  const isDir = game.entry_type === 'dir';
  let downloadFileName = isDir ? `${safeFolder}.zip` : path.basename(game.abs_path);
  let downloadPath = path.join(gameDestDir, downloadFileName);

  if (isDriveGame) {
    console.log('☁️ Juego alojado en Google Drive — preparando descarga directa...');
    let driveInfo = null;
    if (!offlineFallback) {
      try {
        driveInfo = await fetchJson(`/api/games/${gameId}/drive-download-info`);
      } catch {
        offlineFallback = true;
      }
    }
    if (!driveInfo) {
      const fb = loadDriveFallbackConfig();
      const token = await getDriveFallbackToken(fb);
      let fileId = String(game.abs_path || '').replace(/^gdrive:\/\//i, '').trim();
      let fileName = game.rel_path || `${safeFolder}.zip`;
      if (isDir) {
        const q = encodeURIComponent(`'${fileId}' in parents and trashed = false`);
        const lRes = await fetch(
          `https://www.googleapis.com/drive/v3/files?q=${q}&fields=files(id,name,size,mimeType)&pageSize=20&supportsAllDrives=true&includeItemsFromAllDrives=true`,
          { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(15000) }
        );
        const lData = lRes.ok ? await lRes.json().catch(() => ({})) : {};
        const firstFile = (lData.files || []).find((f) => f.mimeType !== 'application/vnd.google-apps.folder');
        if (!firstFile) throw new Error('No se encontraron archivos descargables en la carpeta de Google Drive.');
        fileId = firstFile.id;
        fileName = firstFile.name || fileName;
      }
      driveInfo = {
        drive_file_id: fileId,
        file_name: fileName,
        access_token: token,
        download_url: `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?alt=media&acknowledgeAbuse=true`,
      };
    }
    downloadFileName = driveInfo.file_name || game.rel_path || `${safeFolder}.zip`;
    downloadPath = path.join(gameDestDir, downloadFileName);
    await downloadWithResume(driveInfo.download_url, downloadPath, {
      Authorization: `Bearer ${driveInfo.access_token}`,
    });
  } else {
    if (offlineFallback) {
      throw new Error('Este juego está en el disco USB de la tablet (actualmente apagada). Solo los juegos en ☁️ Google Drive se pueden descargar en Modo Respaldo.');
    }
    await downloadWithResume(`${SERVER}/api/games/${gameId}/download`, downloadPath);
  }

  const ext = path.extname(downloadPath).toLowerCase();
  if (ext === '.zip' || ext === '.7z' || ext === '.rar') {
    console.log(`📦 Extrayendo ${downloadFileName} en ${gameDestDir}...`);
    extractZip(downloadPath, gameDestDir);
    console.log('✓ Extracción completada.');
    try {
      const remaining = fs.readdirSync(gameDestDir).filter((name) => path.join(gameDestDir, name) !== downloadPath);
      if (remaining.length > 0 && fs.existsSync(downloadPath)) {
        fs.rmSync(downloadPath, { force: true });
        console.log(`🧹 Archivo comprimido eliminado para ahorrar espacio: ${downloadFileName}`);
      }
    } catch {}
  } else if ((ext === '.exe' || ext === '.msi') && !noLaunch) {
    console.log(`🚀 Lanzando instalador: ${downloadPath}`);
    runInstallerExe(downloadPath, gameId, gameDestDir);
  }

  // If the downloaded game is (or contains) an .iso and has no game exe yet, run full ISO + Updates pipeline
  let detectedExe = findLikelyExecutable(gameDestDir);
  let finalDir = gameDestDir;
  if (!detectedExe && !noLaunch) {
    const isoResult = runIsoInstallPipeline(gameId, gameDestDir);
    if (isoResult.handled && isoResult.detectedExe) {
      detectedExe = isoResult.detectedExe;
      finalDir = isoResult.resolvedGameDir || gameDestDir;
    }
  }

  // Register installation locally for `play <gameId>`
  const reg = loadRegistry();
  const installedVersion = extractVersionTag(game.rel_path || game.abs_path || '');
  reg[String(gameId)] = {
    title: game.title,
    dir: finalDir,
    exe: detectedExe,
    savePath: game.save_path_hint || '',
    installedVersion,
    updatedAt: new Date().toISOString(),
  };
  saveRegistry(reg);

  const dlcFiles = (files || []).filter((f) => f.role === 'dlc' || f.role === 'patch');
  if (dlcFiles.length > 0 && !detectedExe) {
    console.log(`ℹ Este juego incluye ${dlcFiles.length} archivo(s) de DLC/Parche dentro de la carpeta.`);
  }
  if (game.notes) {
    console.log(`📝 Notas del juego: ${game.notes}`);
  }
  console.log(`\n✓ Listo en: ${finalDir}`);
  if (detectedExe) {
    console.log(`▶ Ejecutable detectado: ${detectedExe}`);
    try {
      const depReport = analyzeGameDependencies(finalDir, gameId);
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

async function cmdInstallIso() {
  const gameId = getPositionalArg(1);
  if (!gameId) {
    console.error('Falta el <gameId>.');
    process.exit(1);
  }
  const reg = loadRegistry();
  const entry = reg[String(gameId)];
  if (!entry?.dir || !fs.existsSync(entry.dir)) {
    console.error(`No se encontró carpeta local descargada para el juego #${gameId}.`);
    process.exit(1);
  }
  const isoResult = runIsoInstallPipeline(gameId, entry.dir);
  if (!isoResult.handled) {
    console.log('ℹ No se encontró ningún archivo .iso en la carpeta del juego.');
    return;
  }
  if (isoResult.detectedExe) {
    reg[String(gameId)] = {
      ...entry,
      dir: isoResult.resolvedGameDir || entry.dir,
      exe: isoResult.detectedExe,
      updatedAt: new Date().toISOString(),
    };
    saveRegistry(reg);
    console.log(`\n✓ ¡Listo para jugar! Ejecutable detectado: ${isoResult.detectedExe}`);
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
  const conflictPolicy = getFlag('conflict', 'newest');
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
      try {
        await pushSave(gameId, saveDir, {
          slotName,
          deviceName,
          notes: getFlag('notes', `Auto-sync al cerrar sesión (~${minutes} min)`),
        });
      } catch (err) {
        enqueuePendingSave(gameId, {
          title: entry.title || `Juego #${gameId}`,
          saveDir,
          compatPath: process.env.STEAM_COMPAT_DATA_PATH || '',
          reason: err.message || 'Sin conexión al servidor',
        });
        console.log(`⚠ No se pudo subir ahora (${err.message}). Quedó en cola pendiente para subir automáticamente al reconectar.`);
      }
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

  await pullSave(gameId, resolvedTarget, {
    requestedId: getFlag('save-id', ''),
    silentIfEmpty: true,
    conflictPolicy: getFlag('conflict', 'newest'),
  });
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
    } else if (command === 'install-iso') {
      await cmdInstallIso();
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
