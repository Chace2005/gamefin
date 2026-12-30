import dgram from 'node:dgram';
import fs from 'node:fs';
import os from 'node:os';
import cors from '@fastify/cors';
import multipart from '@fastify/multipart';
import fastifyStatic from '@fastify/static';
import Fastify from 'fastify';
import { COVERS_DIR, DATA_DIR, HOST, PORT, WEB_DIST_DIR, ensureDataDirs } from './config.js';
import { getDb, getSetting, isAdminUser, setSetting, setUserSetting } from './db.js';
import { getDriveConfig } from './driveSync.js';
import { DISCOVERY_PORT, getLocalIpv4, startLanDiscoveryResponder } from './lanDiscovery.js';
import { APP_VERSION, GITHUB_REPO, checkGithubUpdate } from './metadata.js';
import downloadsRoutes from './routes/downloads.js';
import gamesRoutes from './routes/games.js';
import librariesRoutes from './routes/libraries.js';
import savesRoutes from './routes/saves.js';
import uploadsRoutes from './routes/uploads.js';
import usersRoutes, { getActiveUserId } from './routes/users.js';

ensureDataDirs();
getDb();

const app = Fastify({ logger: { level: 'info' } });

await app.register(cors, { origin: true });
await app.register(multipart, {
  limits: {
    fileSize: 2 * 1024 * 1024 * 1024, // 2 GB max for save backups
    files: 1,
  },
});

// Serve uploaded custom cover images
await app.register(fastifyStatic, {
  root: COVERS_DIR,
  prefix: '/api/covers/',
  decorateReply: false,
});

function serializeSettings(userId = null) {
  const drive = getDriveConfig(userId);
  return {
    server_name: getSetting('server_name', 'GameFin'),
    version: APP_VERSION,
    lan_ip: getLocalIpv4(),
    port: PORT,
    discovery_port: DISCOVERY_PORT,
    github_repo: getSetting('github_repo', GITHUB_REPO),
    has_steam_key: Boolean(process.env.STEAM_API_KEY || getSetting('steam_api_key', '')),
    has_rawg_key: Boolean(process.env.RAWG_API_KEY || getSetting('rawg_api_key', '')),
    has_steamgriddb_key: Boolean(process.env.STEAMGRIDDB_API_KEY || getSetting('steamgriddb_api_key', '')),
    ai_enabled: getSetting('ai_enabled', '0') === '1',
    ai_provider: getSetting('ai_provider', 'gemini'),
    ai_base_url: getSetting('ai_base_url', 'https://generativelanguage.googleapis.com/v1beta/openai/'),
    ai_model: getSetting('ai_model', 'gemini-3.5-flash-lite'),
    has_ai_key: Boolean(getSetting('ai_api_key', '').trim()),
    drive_enabled: drive.enabled,
    drive_prefer_restore: drive.preferDrive,
    drive_bridge_url: drive.bridgeUrl,
    has_drive_bridge_secret: Boolean(drive.bridgeSecret),
    has_drive_oauth_token: Boolean(drive.oauthToken),
    drive_folder_id: drive.folderId,
    drive_user_id: userId || null,
  };
}

// Health, Settings & GitHub Auto-Updater
app.get('/api/health', async () => ({
  status: 'ok',
  name: getSetting('server_name', 'GameFin'),
  version: APP_VERSION,
  lan_ip: getLocalIpv4(),
  port: PORT,
}));

app.get('/api/settings', async (req) => serializeSettings(getActiveUserId(req)));

app.put('/api/settings', async (req) => {
  const userId = getActiveUserId(req);
  const isAdminOrGlobal = !userId || isAdminUser(userId);
  const body = req.body || {};
  if (isAdminOrGlobal) {
    if (typeof body.server_name === 'string' && body.server_name.trim()) {
      setSetting('server_name', body.server_name.trim());
    }
    if (typeof body.github_repo === 'string' && body.github_repo.trim()) {
      setSetting('github_repo', body.github_repo.trim());
    }
    if (typeof body.steam_api_key === 'string') {
      setSetting('steam_api_key', body.steam_api_key.trim());
    }
    if (typeof body.rawg_api_key === 'string') {
      setSetting('rawg_api_key', body.rawg_api_key.trim());
    }
    if (typeof body.steamgriddb_api_key === 'string') {
      setSetting('steamgriddb_api_key', body.steamgriddb_api_key.trim());
    }
    if (typeof body.ai_enabled === 'boolean') {
      setSetting('ai_enabled', body.ai_enabled ? '1' : '0');
    }
    if (typeof body.ai_provider === 'string' && body.ai_provider.trim()) {
      setSetting('ai_provider', body.ai_provider.trim());
    }
    if (typeof body.ai_base_url === 'string' && body.ai_base_url.trim()) {
      setSetting('ai_base_url', body.ai_base_url.trim());
    }
    if (typeof body.ai_model === 'string' && body.ai_model.trim()) {
      setSetting('ai_model', body.ai_model.trim());
    }
    if (body.clear_ai_key === true) {
      setSetting('ai_api_key', '');
    } else if (typeof body.ai_api_key === 'string' && body.ai_api_key.trim()) {
      setSetting('ai_api_key', body.ai_api_key.trim());
    }
  }
  if (typeof body.drive_enabled === 'boolean') {
    setUserSetting(userId, 'drive_enabled', body.drive_enabled ? '1' : '0');
  }
  if (typeof body.drive_prefer_restore === 'boolean') {
    setUserSetting(userId, 'drive_prefer_restore', body.drive_prefer_restore ? '1' : '0');
  }
  if (typeof body.drive_bridge_url === 'string') {
    setUserSetting(userId, 'drive_bridge_url', body.drive_bridge_url.trim());
  }
  if (typeof body.drive_bridge_secret === 'string' && body.drive_bridge_secret.trim()) {
    setUserSetting(userId, 'drive_bridge_secret', body.drive_bridge_secret.trim());
  }
  if (typeof body.drive_oauth_token === 'string' && body.drive_oauth_token.trim()) {
    setUserSetting(userId, 'drive_oauth_token', body.drive_oauth_token.trim());
  }
  if (typeof body.drive_folder_id === 'string') {
    setUserSetting(userId, 'drive_folder_id', body.drive_folder_id.trim());
  }
  return serializeSettings(userId);
});

app.post('/api/ai/test', async (req, reply) => {
  try {
    const { testAiConnection } = await import('./ai.js');
    return await testAiConnection(req.body || null);
  } catch (err) {
    return reply.code(400).send({ error: err.message });
  }
});

app.post('/api/drive/test', async (req, reply) => {
  try {
    const userId = getActiveUserId(req);
    const { testDriveConnection } = await import('./driveSync.js');
    return await testDriveConnection(userId);
  } catch (err) {
    return reply.code(400).send({ error: err.message });
  }
});

app.post('/api/drive/sync-all', async (req, reply) => {
  const userId = getActiveUserId(req);
  const { getDriveConfig: getCfg, uploadSaveToDrive } = await import('./driveSync.js');
  const cfg = getCfg(userId);
  if (!cfg.enabled || (!cfg.bridgeUrl && !cfg.oauthToken)) {
    return reply.code(400).send({ error: 'Activá Google Drive y guardá la URL /exec primero.' });
  }
  const db = getDb();
  const rows = userId
    ? db
        .prepare(
          `SELECT s.*, g.title AS game_title
           FROM saves s JOIN games g ON g.id = s.game_id
           WHERE s.user_id = ?
           ORDER BY s.created_at DESC LIMIT 200`
        )
        .all(userId)
    : db
        .prepare(
          `SELECT s.*, g.title AS game_title
           FROM saves s JOIN games g ON g.id = s.game_id
           ORDER BY s.created_at DESC LIMIT 200`
        )
        .all();
  let synced = 0;
  let skipped = 0;
  const errors = [];
  for (const s of rows) {
    const localPath = s.stored_path || s.storage_path || '';
    if (s.drive_file_id || !localPath || !fs.existsSync(localPath)) {
      skipped += 1;
      continue;
    }
    try {
      const up = await uploadSaveToDrive({
        filePath: localPath,
        fileName: s.file_name,
        gameTitle: s.game_title || `Juego_${s.game_id}`,
        slotName: s.slot_name || 'Principal',
        sha256: s.sha256 || '',
        userId,
      });
      if (up?.drive_file_id) {
        db.prepare('UPDATE saves SET drive_file_id = ?, drive_url = ? WHERE id = ?').run(
          up.drive_file_id,
          up.drive_url || '',
          s.id
        );
        synced += 1;
      }
    } catch (err) {
      errors.push(`${s.game_title || 'Save'}: ${err.message}`);
    }
  }
  return { ok: true, synced, skipped, errors };
});

app.post('/api/drive/backup-catalog', async (req, reply) => {
  try {
    const userId = getActiveUserId(req);
    const { uploadCatalogSnapshotToDrive } = await import('./driveSync.js');
    return await uploadCatalogSnapshotToDrive(getDb(), userId);
  } catch (err) {
    return reply.code(400).send({ error: err.message });
  }
});

app.get('/api/drive/fallback-credentials', async (req) => {
  const userId = getActiveUserId(req);
  const db = getDb();
  const { getDriveConfig: getCfg, getSharedDriveConfig } = await import('./driveSync.js');
  const userCfg = getCfg(userId);
  const sharedCfg = getSharedDriveConfig(db, userId);
  const catFolder =
    (db.prepare("SELECT value FROM settings WHERE key = 'drive_catalog_folder_id'").get()?.value || '').trim() ||
    sharedCfg.folderId;
  return {
    ok: true,
    enabled: Boolean(userCfg.enabled || sharedCfg.enabled),
    bridge_url: userCfg.bridgeUrl || sharedCfg.bridgeUrl,
    bridge_secret: userCfg.bridgeSecret || sharedCfg.bridgeSecret,
    folder_id: userCfg.folderId || sharedCfg.folderId,
    shared_bridge_url: sharedCfg.bridgeUrl,
    shared_bridge_secret: sharedCfg.bridgeSecret,
    catalog_folder_id: catFolder,
  };
});

const remoteCommands = new Map();
const deviceHeartbeats = new Map();

app.get('/api/devices/installs', async () => {
  try {
    const raw = getSetting('device_installs_json', '{}');
    const devices = JSON.parse(raw || '{}');
    const now = Date.now();
    for (const [name, info] of Object.entries(devices)) {
      const last = deviceHeartbeats.get(name) || 0;
      info.online = last > 0 && now - last < 25000;
      info.lastSeenMs = last;
    }
    return { devices, wol_mac: getSetting('wol_mac', '') };
  } catch {
    return { devices: {}, wol_mac: getSetting('wol_mac', '') };
  }
});

app.post('/api/devices/remote-command', async (req, reply) => {
  const body = req.body || {};
  const device = String(body.device || '').trim();
  const action = String(body.action || '').trim().toLowerCase();
  if (!device || !['play', 'sleep'].includes(action)) {
    return reply.code(400).send({ error: 'Indicá dispositivo y acción válida (play o sleep).' });
  }
  const cmd = {
    id: `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
    device,
    action,
    game_id: body.game_id ? String(body.game_id) : '',
    created_at: Date.now(),
  };
  remoteCommands.set(device, cmd);
  return { ok: true, command: cmd };
});

app.get('/api/devices/remote-command', async (req) => {
  const device = String(req.query?.device || '').trim();
  if (!device) return { command: null };
  const now = Date.now();
  deviceHeartbeats.set(device, now);
  const cmd = remoteCommands.get(device);
  if (!cmd) return { command: null };
  remoteCommands.delete(device);
  if (now - cmd.created_at > 120000) return { command: null };
  return { command: cmd };
});

app.post('/api/devices/installs', async (req, reply) => {
  const body = req.body || {};
  const device = String(body.device || '').trim();
  if (!device) return reply.code(400).send({ error: 'Falta el nombre del dispositivo.' });
  deviceHeartbeats.set(device, Date.now());
  let map = {};
  try {
    map = JSON.parse(getSetting('device_installs_json', '{}') || '{}');
  } catch {
    map = {};
  }
  map[device] = {
    platform: String(body.platform || ''),
    games: Array.isArray(body.games) ? body.games.map(String) : [],
    updatedAt: new Date().toISOString(),
  };
  setSetting('device_installs_json', JSON.stringify(map));
  return { ok: true, devices: map };
});

app.get('/api/update/check', async (_req, reply) => {
  try {
    return await checkGithubUpdate();
  } catch (err) {
    return reply.code(502).send({ error: err.message });
  }
});

// Wake-on-LAN: sends a 102-byte UDP Magic Packet on the home LAN to wake up the Gaming PC
app.post('/api/wol', async (req, reply) => {
  const body = req.body || {};
  const macRaw = String(body.mac || getSetting('wol_mac', '')).trim();
  const cleanHex = macRaw.replace(/[^0-9a-fA-F]/g, '');
  if (cleanHex.length !== 12) {
    return reply.code(400).send({
      error: 'Dirección MAC inválida. Usá el formato AA:BB:CC:DD:EE:FF.',
    });
  }
  if (body.mac) setSetting('wol_mac', macRaw);

  const macBytes = Buffer.from(cleanHex, 'hex');
  const magicPacket = Buffer.alloc(6 + 16 * 6, 0xff);
  for (let i = 0; i < 16; i += 1) {
    macBytes.copy(magicPacket, 6 + i * 6);
  }

  const broadcast = String(body.broadcast || '255.255.255.255');
  const port = Number(body.port || 9);

  await new Promise((resolve, reject) => {
    const sock = dgram.createSocket('udp4');
    sock.bind(0, () => {
      try {
        sock.setBroadcast(true);
        sock.send(magicPacket, port, broadcast, (err) => {
          sock.close();
          if (err) reject(err);
          else resolve();
        });
      } catch (err) {
        sock.close();
        reject(err);
      }
    });
  });

  return { ok: true, mac: macRaw, broadcast, port };
});

app.get('/api/system/status', async () => {
  const db = getDb();
  const libraries = db.prepare('SELECT id, name, path FROM libraries').all();
  const disks = libraries.map((lib) => {
    try {
      const st = fs.statfsSync(lib.path);
      const total = st.blocks * st.bsize;
      const free = st.bavail * st.bsize;
      return { id: lib.id, name: lib.name, path: lib.path, online: true, total_bytes: total, free_bytes: free };
    } catch {
      return { id: lib.id, name: lib.name, path: lib.path, online: false, total_bytes: 0, free_bytes: 0 };
    }
  });

  let dataDisk = null;
  try {
    const st = fs.statfsSync(DATA_DIR);
    dataDisk = { total_bytes: st.blocks * st.bsize, free_bytes: st.bavail * st.bsize };
  } catch {
    // ignore
  }

  return {
    platform: process.platform,
    hostname: os.hostname(),
    lan_ip: getLocalIpv4(),
    port: PORT,
    uptime_seconds: Math.floor(process.uptime()),
    memory_total_bytes: os.totalmem(),
    memory_free_bytes: os.freemem(),
    battery: null,
    data_disk: dataDisk,
    disks,
  };
});

await app.register(librariesRoutes);
await app.register(gamesRoutes);
await app.register(downloadsRoutes);
await app.register(savesRoutes);
await app.register(usersRoutes);
await app.register(uploadsRoutes);

// Serve built React frontend in production / Docker
if (fs.existsSync(WEB_DIST_DIR)) {
  await app.register(fastifyStatic, {
    root: WEB_DIST_DIR,
    prefix: '/',
  });

  app.setNotFoundHandler((req, reply) => {
    if (req.url.startsWith('/api/')) {
      return reply.code(404).send({ error: 'Endpoint no encontrado.' });
    }
    return reply.sendFile('index.html', WEB_DIST_DIR);
  });
}

try {
  await app.listen({ port: PORT, host: HOST });
  startLanDiscoveryResponder(app.log);
  app.log.info(`GameFin server escuchando en http://${HOST}:${PORT}`);
} catch (err) {
  app.log.error(err);
  process.exit(1);
}
