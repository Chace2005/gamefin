import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const STATE_DIR = path.join(os.homedir(), '.gamefin');
const SYNC_STATE_PATH = path.join(STATE_DIR, 'save-sync-state.json');

export function loadSyncState() {
  try {
    if (fs.existsSync(SYNC_STATE_PATH)) {
      return JSON.parse(fs.readFileSync(SYNC_STATE_PATH, 'utf8'));
    }
  } catch {
    // ignore
  }
  return {};
}

export function saveSyncState(state) {
  fs.mkdirSync(STATE_DIR, { recursive: true });
  fs.writeFileSync(SYNC_STATE_PATH, JSON.stringify(state, null, 2), 'utf8');
}

export function recordSyncedSave(gameId, { saveId, localHash, syncedAt = new Date().toISOString() }) {
  const st = loadSyncState();
  st[String(gameId)] = { saveId: Number(saveId) || 0, localHash: localHash || '', syncedAt };
  saveSyncState(st);
}

const MACHINE_CONFIG_DIR_RE =
  /(^|\/)(logs?|crashes?|crashreports?|shadercache|pipelinecache|cache|temp|tmp|config\/windows(?:noeditor)?|config\/linux|saved\/logs|saved\/crashes|1realtime|2hourly|3daily|backups?|autobackups?)(\/|$)/i;

const MACHINE_CONFIG_FILE_RE = new RegExp(
  '^(' +
    [
      'graphicsconfig\\.xml',
      'hardware_settings_(?:config|info)\\.xml',
      'gameusersettings\\.ini',
      'engine\\.ini',
      'scalability\\.ini',
      'deviceprofiles\\.ini',
      'hardware\\.ini',
      'compat\\.ini',
      'input\\.ini',
      '(?:video|graphics|display|render|resolution|screen|monitor|audio|sound|system|local)[._-]?(?:config|settings|options|prefs)?\\.(?:ini|cfg|xml|json|txt)',
      '(?:config|settings|options|prefs|user\\.settings)\\.(?:ini|cfg|xml)',
      'steam_autocloud\\.vdf',
      '.*\\.(?:log|tmp|dmp|shadercache|upipelinecache|dxvk-cache|foz)',
    ].join('|') +
    ')$',
  'i'
);

/**
 * Returns true if a relative path inside a save directory is a machine-specific
 * graphics/display/cache/log file that should stay independent per PC/handheld.
 */
export function isMachineConfigFile(relPath) {
  const norm = String(relPath || '').replace(/\\/g, '/').replace(/^\/+/, '');
  if (!norm) return false;
  if (MACHINE_CONFIG_DIR_RE.test(norm)) return true;
  const base = path.posix.basename(norm);
  // Exclude machine/display/settings .sav files (e.g. StellarBladeSetting.sav, UserSettings.sav, GraphicsConfig.sav)
  if (/(?:^|[^a-z])(?:setting|settings|config|graphics|display|video|options|keybind|systemdata|usersettings)(?:s|\d*)?\.(?:sav|save)$/i.test(base) || /setting\.sav$/i.test(base)) {
    return true;
  }
  // Never exclude files that explicitly look like savegame slots
  if (/\.(sl2|sav|save|srm|ess|fos|slot|state)$/i.test(base)) return false;
  return MACHINE_CONFIG_FILE_RE.test(base);
}

/**
 * Computes a deterministic fingerprint (hash, totalBytes, fileCount, latestMtimeMs)
 * for a local save directory or file (ignoring machine-specific graphics/config files).
 */
export function fingerprintLocalSave(savePath) {
  if (!savePath || !fs.existsSync(savePath)) {
    return { exists: false, fileCount: 0, totalBytes: 0, latestMtimeMs: 0, hash: '' };
  }
  const stat = fs.statSync(savePath);
  const hash = crypto.createHash('sha256');
  let fileCount = 0;
  let totalBytes = 0;
  let latestMtimeMs = 0;

  if (stat.isFile()) {
    fileCount = 1;
    totalBytes = stat.size;
    latestMtimeMs = stat.mtimeMs;
    hash.update(fs.readFileSync(savePath));
    return { exists: true, fileCount, totalBytes, latestMtimeMs, hash: hash.digest('hex') };
  }

  const allFiles = [];
  const walk = (dir) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      if (ent.name.startsWith('.')) continue;
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) walk(full);
      else if (ent.isFile()) allFiles.push(full);
    }
  };
  walk(savePath);
  allFiles.sort();

  const saveOnly = allFiles.filter((f) => !isMachineConfigFile(path.relative(savePath, f)));
  const files = saveOnly.length > 0 ? saveOnly : allFiles;

  for (const f of files) {
    const st = fs.statSync(f);
    fileCount += 1;
    totalBytes += st.size;
    if (st.mtimeMs > latestMtimeMs) latestMtimeMs = st.mtimeMs;
    const rel = path.relative(savePath, f).replace(/\\/g, '/');
    const fh = crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex');
    hash.update(`${rel}:${st.size}:${fh}\n`);
  }

  return {
    exists: fileCount > 0,
    fileCount,
    totalBytes,
    latestMtimeMs,
    hash: fileCount > 0 ? hash.digest('hex') : '',
  };
}

/**
 * Checks whether local saves and cloud saves have diverged (e.g. after playing offline on Bazzite).
 * Returns { hasConflict, reason, local, cloud, lastSynced }.
 */
export function detectSaveConflict(gameId, localSavePath, latestCloudSave) {
  const local = fingerprintLocalSave(localSavePath);
  const st = loadSyncState();
  const lastSynced = st[String(gameId)] || null;

  if (!latestCloudSave || !local.exists) {
    return { hasConflict: false, reason: 'no_divergence', local, cloud: latestCloudSave || null, lastSynced };
  }

  const cloudId = Number(latestCloudSave.id);
  const localChanged = !lastSynced || (lastSynced.localHash && local.hash !== lastSynced.localHash);
  const cloudChanged = !lastSynced || Number(lastSynced.saveId) !== cloudId;

  // Conflict when BOTH local and cloud have changes since the last known sync
  // (or when there is no prior sync history on this device and local files already exist)
  if (localChanged && cloudChanged) {
    return {
      hasConflict: true,
      reason: lastSynced ? 'both_modified_offline' : 'untracked_local_and_cloud',
      local,
      cloud: latestCloudSave,
      lastSynced,
    };
  }

  return { hasConflict: false, reason: 'clean', local, cloud: latestCloudSave, lastSynced };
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

  if (expanded === '~' || expanded.startsWith('~/') || expanded.startsWith('~\\')) {
    expanded = path.join(home, expanded.slice(1));
  }

  expanded = expanded.replace(/%([A-Za-z0-9_]+)%/g, (match, key) => {
    const upper = key.toUpperCase();
    if (builtinVars[upper]) return builtinVars[upper];
    if (process.env[key]) return process.env[key];
    if (process.env[upper]) return process.env[upper];
    return match;
  });

  expanded = expanded.replace(/\$\{([A-Za-z0-9_]+)\}|\$([A-Za-z0-9_]+)/g, (match, k1, k2) => {
    const key = k1 || k2;
    const upper = key.toUpperCase();
    if (builtinVars[upper]) return builtinVars[upper];
    if (process.env[key]) return process.env[key];
    return match;
  });

  if (process.platform !== 'win32') {
    expanded = expanded.replace(/\\/g, '/');
  }
  return path.resolve(expanded);
}

const PENDING_SYNC_PATH = path.join(STATE_DIR, 'pending-sync.json');

export function listPendingSaves() {
  try {
    if (fs.existsSync(PENDING_SYNC_PATH)) {
      const data = JSON.parse(fs.readFileSync(PENDING_SYNC_PATH, 'utf8'));
      return data && typeof data === 'object' ? data : {};
    }
  } catch {}
  return {};
}

export function enqueuePendingSave(gameId, info = {}) {
  if (!gameId) return;
  const q = listPendingSaves();
  q[String(gameId)] = {
    gameId: String(gameId),
    title: info.title || `Juego #${gameId}`,
    saveDir: info.saveDir || '',
    compatPath: info.compatPath || '',
    reason: info.reason || 'offline',
    queuedAt: new Date().toISOString(),
  };
  fs.mkdirSync(STATE_DIR, { recursive: true });
  fs.writeFileSync(PENDING_SYNC_PATH, JSON.stringify(q, null, 2), 'utf8');
}

export function removePendingSave(gameId) {
  if (!gameId) return;
  const q = listPendingSaves();
  if (!(String(gameId) in q)) return;
  delete q[String(gameId)];
  fs.mkdirSync(STATE_DIR, { recursive: true });
  fs.writeFileSync(PENDING_SYNC_PATH, JSON.stringify(q, null, 2), 'utf8');
}

/**
 * Keeps only the N most recent `<base>.gamefin-bak-<timestamp>` directories next to resolvedTarget.
 */
export function pruneLocalSaveBackups(resolvedTarget, keepCount = 5) {
  try {
    if (!resolvedTarget) return 0;
    const parent = path.dirname(resolvedTarget);
    const prefix = `${path.basename(resolvedTarget)}.gamefin-bak-`;
    if (!fs.existsSync(parent)) return 0;
    const backups = fs
      .readdirSync(parent, { withFileTypes: true })
      .filter((e) => e.isDirectory() && e.name.startsWith(prefix))
      .map((e) => {
        const full = path.join(parent, e.name);
        const ts = Number(e.name.slice(prefix.length)) || 0;
        let mtime = ts;
        if (!mtime) {
          try { mtime = fs.statSync(full).mtimeMs; } catch {}
        }
        return { full, mtime };
      })
      .sort((a, b) => b.mtime - a.mtime);

    let removed = 0;
    for (const old of backups.slice(keepCount)) {
      try {
        fs.rmSync(old.full, { recursive: true, force: true });
        removed += 1;
      } catch {}
    }
    return removed;
  } catch {
    return 0;
  }
}

/**
 * Extracts a version tag like "v1.06" from a filename or path such as "Sekiro [v1.06].zip" or "Game (v2.1).zip".
 */
export function extractVersionTag(rawNameOrPath) {
  const s = String(rawNameOrPath || '');
  const m = s.match(/[\[(]\s*(v?\d+(?:\.\d+){1,3}[a-z0-9._-]*)\s*[\])]/i);
  if (!m) return '';
  const v = m[1].trim();
  return /^v/i.test(v) ? v : `v${v}`;
}

export function getActiveProfileFromConfig() {
  try {
    const cfgPath = path.join(STATE_DIR, 'launcher-config.json');
    if (fs.existsSync(cfgPath)) {
      const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
      const id = Number(process.env.GAMEFIN_USER_ID || cfg.activeUserId || 0);
      if (Number.isInteger(id) && id > 0) {
        return {
          id,
          name: String(cfg.activeUserName || ''),
          avatar_color: String(cfg.activeUserColor || '#00a4dc'),
          is_admin: Boolean(cfg.activeUserIsAdmin),
          lanPin: String(cfg.lanPin || ''),
        };
      }
      return { id: null, name: '', avatar_color: '#00a4dc', is_admin: true, lanPin: String(cfg.lanPin || '') };
    }
  } catch {}
  const envId = Number(process.env.GAMEFIN_USER_ID || 0);
  if (Number.isInteger(envId) && envId > 0) {
    return { id: envId, name: '', avatar_color: '#00a4dc', is_admin: false, lanPin: '' };
  }
  return { id: null, name: '', avatar_color: '#00a4dc', is_admin: true, lanPin: '' };
}

/**
 * Admin / default profile uses ~/.gamefin/installed.json so existing installs keep working seamlessly.
 * Non-admin profiles get an isolated ~/.gamefin/installed-user-<id>.json on the same PC.
 */
export function getRegistryPathForActiveProfile(profileOverride = null) {
  const prof = profileOverride || getActiveProfileFromConfig();
  if (prof?.id && !prof.is_admin) {
    return path.join(STATE_DIR, `installed-user-${prof.id}.json`);
  }
  return path.join(STATE_DIR, 'installed.json');
}


