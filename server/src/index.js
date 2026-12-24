import fs from 'node:fs';
import path from 'node:path';
import cors from '@fastify/cors';
import multipart from '@fastify/multipart';
import fastifyStatic from '@fastify/static';
import Fastify from 'fastify';
import { COVERS_DIR, HOST, PORT, WEB_DIST_DIR, ensureDataDirs } from './config.js';
import { getDb, getSetting, setSetting } from './db.js';
import downloadsRoutes from './routes/downloads.js';
import gamesRoutes from './routes/games.js';
import librariesRoutes from './routes/libraries.js';
import savesRoutes from './routes/saves.js';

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

// Health & Settings
app.get('/api/health', async () => ({
  status: 'ok',
  name: getSetting('server_name', 'GameFin'),
  version: '0.1.0',
}));

app.get('/api/settings', async () => ({
  server_name: getSetting('server_name', 'GameFin'),
  has_rawg_key: Boolean(process.env.RAWG_API_KEY || getSetting('rawg_api_key', '')),
}));

app.put('/api/settings', async (req) => {
  const { server_name, rawg_api_key } = req.body || {};
  if (typeof server_name === 'string' && server_name.trim()) {
    setSetting('server_name', server_name.trim());
  }
  if (typeof rawg_api_key === 'string') {
    setSetting('rawg_api_key', rawg_api_key.trim());
  }
  return {
    server_name: getSetting('server_name', 'GameFin'),
    has_rawg_key: Boolean(process.env.RAWG_API_KEY || getSetting('rawg_api_key', '')),
  };
});

await app.register(librariesRoutes);
await app.register(gamesRoutes);
await app.register(downloadsRoutes);
await app.register(savesRoutes);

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
  app.log.info(`GameFin server escuchando en http://${HOST}:${PORT}`);
} catch (err) {
  app.log.error(err);
  process.exit(1);
}
