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

/**
 * Computes a deterministic fingerprint (hash, totalBytes, fileCount, latestMtimeMs)
 * for a local save directory or file.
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

  const files = [];
  const walk = (dir) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      if (ent.name.startsWith('.')) continue;
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) walk(full);
      else if (ent.isFile()) files.push(full);
    }
  };
  walk(savePath);
  files.sort();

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

  let expanded = rawPath.trim();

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

