#!/usr/bin/env node
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { enqueuePendingSave, getRegistryPathForActiveProfile, removePendingSave } from './save-sync.mjs';

/**
 * GameFin Steam Launch Options Wrapper (Bazzite / SteamOS / Linux)
 *
 * Usage in Steam -> Properties -> Launch Options:
 *   ~/.local/bin/gamefin-steam-wrap <GAME_ID> -- %command%
 *   (or `~/.local/bin/gamefin-steam-wrap auto -- %command%` for Steam games)
 *
 * 1. Pulls latest cloud save (LAN or Tailscale fallback, never blocks launch if offline)
 * 2. Runs the exact Steam %command% natively (Proton, shaders, Steam Overlay, controller)
 * 3. On exit, pushes updated save to GameFin server + Google Drive (0SaveGames)
 */

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLIENT_SCRIPT = path.join(__dirname, 'gamefin-client.mjs');
const STATE_DIR = path.join(os.homedir(), '.gamefin');
const CONFIG_PATH = path.join(STATE_DIR, 'launcher-config.json');
const LEGACY_CONFIG_PATH = path.join(STATE_DIR, 'config.json');
const REGISTRY_PATH = getRegistryPathForActiveProfile();
const LOG_DIR = path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'gamefin-duo');
const LOG_FILE = path.join(LOG_DIR, 'steam-wrap.log');

function log(msg) {
  try {
    fs.mkdirSync(LOG_DIR, { recursive: true });
    fs.appendFileSync(LOG_FILE, `[${new Date().toISOString()}] ${msg}\n`, 'utf8');
  } catch {}
}

function readJson(p, fallback) {
  try {
    if (fs.existsSync(p)) return JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch {}
  return fallback;
}

function notify(title, body) {
  if (process.platform !== 'linux') return;
  try {
    spawnSync('notify-send', ['-a', 'GameFin', title, body], { stdio: 'ignore', timeout: 2000 });
  } catch {}
}

async function resolveServerUrl() {
  const cfg = { ...readJson(LEGACY_CONFIG_PATH, {}), ...readJson(CONFIG_PATH, {}) };
  const lan = String(cfg.server || process.env.GAMEFIN_SERVER || '').replace(/\/$/, '');
  const ts = String(cfg.tailscaleServer || process.env.GAMEFIN_TAILSCALE_SERVER || '').replace(/\/$/, '');
  const probe = async (u, ms) => {
    try {
      const r = await fetch(`${u}/api/system/status`, { signal: AbortSignal.timeout(ms) });
      return r.ok;
    } catch {
      return false;
    }
  };
  if (lan && (await probe(lan, ts ? 1800 : 2500))) return lan;
  if (ts && (await probe(ts, 3500))) return ts;
  return lan || ts || '';
}

function resolveGameId(rawArg) {
  if (rawArg && rawArg !== 'auto' && /^\d+$/.test(rawArg)) return rawArg;
  const steamAppId = String(process.env.SteamAppId || process.env.STEAM_APPID || '').trim();
  if (!steamAppId) return '';
  const reg = readJson(REGISTRY_PATH, {});
  for (const [id, entry] of Object.entries(reg)) {
    if (String(entry?.storeId || '') === steamAppId) return String(id);
  }
  return '';
}

function resolveSteamCompatDataPath(cmdParts) {
  const fromEnv = String(process.env.STEAM_COMPAT_DATA_PATH || '').trim();
  if (fromEnv && fs.existsSync(fromEnv)) return fromEnv;

  // Extract AppId from Steam's `reaper SteamLaunch AppId=123456 -- ...` or env vars
  let appId = '';
  for (const part of cmdParts || []) {
    const m = String(part || '').match(/^AppId=(\d+)$/i);
    if (m) { appId = m[1]; break; }
  }
  if (!appId) {
    const envId = String(process.env.SteamAppId || process.env.STEAM_APPID || process.env.SteamGameId || '').trim();
    if (/^\d+$/.test(envId)) appId = envId;
  }
  if (!appId) return '';

  const home = os.homedir();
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
  for (const sa of steamAppsDirs) {
    const cand = path.join(sa, 'compatdata', appId);
    if (fs.existsSync(cand)) return cand;
  }
  // If prefix doesn't exist yet (very first launch), return default Steam compatdata path
  const firstSa = Array.from(steamAppsDirs)[0];
  return firstSa ? path.join(firstSa, 'compatdata', appId) : '';
}

async function main() {
  const argv = process.argv.slice(2);
  const sepIdx = argv.indexOf('--');
  let rawGameId = 'auto';
  let cmdParts = [];

  if (sepIdx >= 0) {
    rawGameId = argv[0] && sepIdx > 0 ? argv[0] : 'auto';
    cmdParts = argv.slice(sepIdx + 1);
  } else if (argv.length >= 2 && (/^\d+$/.test(argv[0]) || argv[0] === 'auto')) {
    rawGameId = argv[0];
    cmdParts = argv.slice(1);
  } else {
    cmdParts = argv;
  }

  if (!cmdParts.length) {
    console.error('Uso: gamefin-steam-wrap <GAME_ID|auto> -- %command%');
    process.exit(1);
  }

  const gameId = resolveGameId(rawGameId);
  const serverUrl = await resolveServerUrl();
  const reg = readJson(REGISTRY_PATH, {});
  const gameTitle = (gameId && reg[gameId]?.title) || (gameId ? `Juego #${gameId}` : path.basename(cmdParts[0]));

  const compatPath = resolveSteamCompatDataPath(cmdParts);
  const wrapEnv = { ...process.env };
  if (compatPath) wrapEnv.STEAM_COMPAT_DATA_PATH = compatPath;

  log(`START gameId=${gameId || 'none'} title="${gameTitle}" server=${serverUrl || 'offline'} compat=${compatPath || 'none'} cmd=${cmdParts.join(' ')}`);

  // 1. Pre-launch Cloud Save Pull (never blocks game if offline/timeout)
  if (gameId && serverUrl) {
    try {
      const pullRes = spawnSync(
        process.execPath,
        [CLIENT_SCRIPT, 'save-pull', gameId, '--server', serverUrl, '--conflict', 'newest'],
        { encoding: 'utf8', timeout: 15000, env: wrapEnv }
      );
      log(`PULL exit=${pullRes.status} out=${(pullRes.stdout || '').trim().slice(-300)} err=${(pullRes.stderr || '').trim().slice(-200)}`);
    } catch (err) {
      log(`PULL error=${err.message}`);
    }
  }

  // 2. Run Steam's exact %command% asynchronously so we can trap SIGTERM/SIGHUP
  // (e.g. when user presses Steam -> "Salir del juego" in Bazzite Gaming Mode) and STILL push saves!
  const startMs = Date.now();
  const exePath = (gameId && reg[gameId]?.exe) || '';
  const exeDir = exePath && fs.existsSync(exePath) && fs.statSync(exePath).isFile() ? path.dirname(exePath) : '';

  let pushedAlready = false;
  const finalizeAndPush = async (exitCode, reason = 'normal') => {
    if (pushedAlready) return;
    pushedAlready = true;
    const elapsedSec = Math.max(1, Math.round((Date.now() - startMs) / 1000));
    log(`EXIT code=${exitCode ?? 0} elapsed=${elapsedSec}s reason=${reason}`);

    // Brief grace delay so the game finishes flushing S0000.sl2 / save files to disk
    await new Promise((r) => setTimeout(r, 800));

    const postCompat = resolveSteamCompatDataPath(cmdParts);
    if (postCompat) wrapEnv.STEAM_COMPAT_DATA_PATH = postCompat;

    if (gameId && serverUrl) {
      try {
        await fetch(`${serverUrl}/api/games/${gameId}/playtime`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ seconds: elapsedSec }),
          signal: AbortSignal.timeout(4000),
        }).catch(() => {});

        const pushRes = spawnSync(
          process.execPath,
          [CLIENT_SCRIPT, 'save-push', gameId, '--server', serverUrl],
          { encoding: 'utf8', timeout: 45000, env: wrapEnv }
        );
        const out = (pushRes.stdout || '').trim();
        const errOut = (pushRes.stderr || '').trim();
        log(`PUSH exit=${pushRes.status} compat=${postCompat || 'none'} out=${out.slice(-300)} err=${errOut.slice(-200)}`);
        if (pushRes.status === 0) {
          removePendingSave(gameId);
          notify('GameFin Cloud Saves', `✓ Partida de ${gameTitle} guardada en la nube`);
        } else {
          enqueuePendingSave(gameId, { title: gameTitle, compatPath: postCompat || '', reason: errOut.slice(0, 120) || 'push_failed' });
          notify('GameFin Cloud Saves', `📌 ${gameTitle} en cola offline (se subirá al reconectar)`);
        }
      } catch (err) {
        log(`PUSH error=${err.message}`);
        enqueuePendingSave(gameId, { title: gameTitle, compatPath: postCompat || '', reason: err.message });
      }
    } else if (gameId) {
      enqueuePendingSave(gameId, { title: gameTitle, compatPath: postCompat || '', reason: 'offline' });
      log(`OFFLINE queued pending save for gameId=${gameId}`);
      notify('GameFin Cloud Saves', `📌 Sin conexión: ${gameTitle} quedó en cola para subir al volver`);
    }
    process.exit(exitCode ?? 0);
  };

  const child = spawn(cmdParts[0], cmdParts.slice(1), {
    cwd: exeDir || process.cwd(),
    stdio: 'inherit',
    env: process.env,
  });

  const handleTermination = (sig) => {
    log(`SIGNAL ${sig} received — forwarding to game and syncing save...`);
    try { child.kill(sig); } catch {}
    // Wait up to 4s for child to close, then force push so Gaming Mode doesn't SIGKILL us first
    setTimeout(() => { finalizeAndPush(0, `signal:${sig}`); }, 3500);
  };
  process.on('SIGTERM', () => handleTermination('SIGTERM'));
  process.on('SIGINT', () => handleTermination('SIGINT'));
  process.on('SIGHUP', () => handleTermination('SIGHUP'));

  child.on('error', (err) => {
    log(`SPAWN error=${err.message}`);
    finalizeAndPush(1, 'spawn_error');
  });
  child.on('close', (code) => {
    finalizeAndPush(code ?? 0, 'close');
  });
}

main();
