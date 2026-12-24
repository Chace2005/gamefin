#!/usr/bin/env node
import { spawn } from 'node:child_process';
import dgram from 'node:dgram';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLIENT_SCRIPT = path.resolve(__dirname, '../client/gamefin-client.mjs');
const LAUNCHER_PORT = Number(process.env.GAMEFIN_LAUNCHER_PORT || 8099);

const STATE_DIR = path.join(os.homedir(), '.gamefin');
const REGISTRY_PATH = path.join(STATE_DIR, 'installed.json');
const EMULATORS_PATH = path.join(STATE_DIR, 'emulators.json');
const CONFIG_PATH = path.join(STATE_DIR, 'launcher-config.json');

function readJson(p, fallback = {}) {
  try {
    if (fs.existsSync(p)) return JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch {
    // ignore
  }
  return fallback;
}

function writeJson(p, data) {
  fs.mkdirSync(STATE_DIR, { recursive: true });
  fs.writeFileSync(p, JSON.stringify(data, null, 2), 'utf8');
}

function discoverLanServers(timeoutMs = 1200) {
  return new Promise((resolve) => {
    const found = new Map();
    const socket = dgram.createSocket('udp4');
    socket.on('error', () => {
      try { socket.close(); } catch {}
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
      } catch {}
    });
    socket.bind(0, () => {
      try {
        socket.setBroadcast(true);
        const pkt = Buffer.from('GAMEFIN_DISCOVER_V1');
        socket.send(pkt, 8098, '255.255.255.255');
        socket.send(pkt, 8098, '127.0.0.1');
      } catch {}
      setTimeout(() => {
        try { socket.close(); } catch {}
        resolve(Array.from(found.values()));
      }, timeoutMs);
    });
  });
}

// Active background tasks (install / play)
const tasks = new Map();

function runClientTask(type, gameId, argsList) {
  const taskId = `${type}_${gameId}_${Date.now()}`;
  const task = { id: taskId, type, gameId, status: 'running', logs: [], exitCode: null };
  tasks.set(taskId, task);

  const child = spawn(process.execPath, [CLIENT_SCRIPT, ...argsList], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  const pushChunk = (buf) => {
    const lines = buf.toString('utf8').replace(/\r/g, '\n').split('\n').filter(Boolean);
    for (const line of lines) {
      task.logs.push(line);
      if (task.logs.length > 200) task.logs.shift();
    }
  };

  child.stdout.on('data', pushChunk);
  child.stderr.on('data', pushChunk);
  child.on('close', (code) => {
    task.exitCode = code;
    task.status = code === 0 ? 'done' : 'error';
  });
  return task;
}

const HTML_UI = `<!doctype html>
<html lang="es">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>GameFin Launcher — PC</title>
  <style>
    :root { --bg:#0b0e14; --surface:#121824; --card:#182030; --border:#253047; --cyan:#00a4dc; --purple:#aa5cc3; --green:#10b981; }
    * { box-sizing: border-box; font-family: Inter, system-ui, -apple-system, sans-serif; }
    body { margin:0; background:var(--bg); color:#e2e8f0; }
    header { position:sticky; top:0; z-index:10; display:flex; flex-wrap:wrap; align-items:center; gap:12px; padding:14px 22px; background:rgba(18,24,36,.95); border-bottom:1px solid var(--border); backdrop-filter:blur(8px); }
    .brand { font-weight:800; font-size:18px; background:linear-gradient(90deg,var(--cyan),var(--purple)); -webkit-background-clip:text; color:transparent; }
    input, select { background:var(--bg); border:1px solid var(--border); color:#fff; padding:8px 12px; border-radius:10px; font-size:13px; }
    button { border:0; border-radius:10px; padding:8px 14px; font-size:13px; font-weight:600; cursor:pointer; transition:.15s; }
    .btn-primary { background:linear-gradient(90deg,var(--cyan),var(--purple)); color:#fff; }
    .btn-play { background:var(--green); color:#042f2e; }
    .btn-sec { background:var(--card); color:#e2e8f0; border:1px solid var(--border); }
    .btn-danger { background:rgba(239,68,68,.18); color:#fca5a5; }
    button:hover { opacity:.9; }
    main { max-width:1360px; margin:0 auto; padding:22px; }
    .grid { display:grid; grid-template-columns:repeat(auto-fill, minmax(210px, 1fr)); gap:16px; }
    .card { background:var(--card); border:1px solid var(--border); border-radius:14px; overflow:hidden; display:flex; flex-direction:column; }
    .poster { aspect-ratio:3/4; background:#0f172a; position:relative; overflow:hidden; display:flex; align-items:center; justify-content:center; color:#64748b; }
    .poster img { width:100%; height:100%; object-fit:cover; }
    .badge { position:absolute; top:8px; left:8px; font-size:10px; font-weight:700; padding:3px 7px; border-radius:6px; background:rgba(0,0,0,.75); color:#38bdf8; text-transform:uppercase; }
    .installed-badge { position:absolute; top:8px; right:8px; font-size:10px; font-weight:700; padding:3px 7px; border-radius:6px; background:rgba(16,185,129,.9); color:#022c22; }
    .card-body { padding:12px; display:flex; flex-direction:column; gap:8px; flex:1; justify-content:space-between; }
    .title { font-weight:700; font-size:14px; color:#fff; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
    .meta { font-size:11px; color:#94a3b8; }
    .actions { display:flex; gap:6px; flex-wrap:wrap; }
    .panel { background:var(--surface); border:1px solid var(--border); border-radius:14px; padding:16px; margin-bottom:18px; }
    pre.log { background:#06090f; border:1px solid var(--border); border-radius:10px; padding:12px; max-height:180px; overflow:auto; font-size:12px; color:#86efac; margin:8px 0 0; }
    .row { display:flex; gap:10px; flex-wrap:wrap; align-items:center; }
  </style>
</head>
<body>
  <header>
    <span class="brand">🎮 GameFin Launcher</span>
    <input id="serverInput" placeholder="http://192.168.1.50:8097" style="min-width:240px" />
    <button class="btn-sec" onclick="discoverLan()">📡 Buscar en LAN</button>
    <button class="btn-primary" onclick="connectServer()">Conectar</button>
    <input id="searchInput" placeholder="Buscar juego..." oninput="renderGames()" style="margin-left:auto" />
    <button class="btn-sec" onclick="toggleEmulators()">🕹 Emuladores</button>
  </header>

  <main>
    <div id="emuPanel" class="panel" style="display:none">
      <div class="row" style="justify-content:space-between;margin-bottom:10px">
        <strong>Emuladores para ROMs (Play + Cloud Sync automático)</strong>
        <button class="btn-sec" onclick="toggleEmulators()">Cerrar</button>
      </div>
      <div class="row">
        <input id="emuPlatform" placeholder="Plataforma (ej: Nintendo Switch, PlayStation / Retro)" style="flex:1;min-width:200px" />
        <input id="emuExe" placeholder="Ruta del emulador (ej: C:\\Ryujinx\\Ryujinx.exe)" style="flex:2;min-width:260px" />
        <input id="emuArgs" placeholder="Args (por defecto: {rom})" value="{rom}" style="width:150px" />
        <button class="btn-primary" onclick="saveEmulator()">Guardar</button>
      </div>
      <div id="emuList" style="margin-top:10px;font-size:12px;color:#94a3b8"></div>
    </div>

    <div id="taskPanel" class="panel" style="display:none">
      <div class="row" style="justify-content:space-between">
        <strong id="taskTitle">Actividad en curso...</strong>
        <span id="taskStatus" style="font-size:12px;color:#38bdf8"></span>
      </div>
      <pre id="taskLog" class="log"></pre>
    </div>

    <div id="gamesGrid" class="grid"></div>
  </main>

  <script>
    let state = { server: '', games: [], installed: {}, emulators: {}, activeTaskId: null };

    function fmtBytes(b) {
      if (!b) return '0 B';
      const u = ['B','KB','MB','GB','TB'];
      const i = Math.min(Math.floor(Math.log(b)/Math.log(1024)), u.length-1);
      return (b/Math.pow(1024,i)).toFixed(i>=2?2:0) + ' ' + u[i];
    }

    async function api(url, opts) {
      const r = await fetch(url, opts);
      return r.json();
    }

    async function init() {
      const cfg = await api('/launcher/api/state');
      state.server = cfg.server || '';
      state.installed = cfg.installed || {};
      state.emulators = cfg.emulators || {};
      document.getElementById('serverInput').value = state.server;
      renderEmulators();
      if (state.server) await loadGames();
      else await discoverLan();
    }

    async function discoverLan() {
      const res = await api('/launcher/api/discover');
      if (res.servers && res.servers.length > 0) {
        state.server = res.servers[0].url;
        document.getElementById('serverInput').value = state.server;
        await connectServer();
      } else {
        document.getElementById('gamesGrid').innerHTML = '<p style="color:#94a3b8">No se detectó servidor automáticamente. Ingresá la IP de tu tablet arriba y pulsá Conectar.</p>';
      }
    }

    async function connectServer() {
      const url = document.getElementById('serverInput').value.trim().replace(/\\/$/, '');
      if (!url) return;
      state.server = url;
      await api('/launcher/api/server', { method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify({ server: url }) });
      await loadGames();
    }

    async function loadGames() {
      const res = await api('/launcher/api/games');
      state.games = res.games || [];
      state.installed = res.installed || {};
      renderGames();
    }

    function renderGames() {
      const q = document.getElementById('searchInput').value.trim().toLowerCase();
      const filtered = state.games.filter(g => !q || g.title.toLowerCase().includes(q) || (g.platform||'').toLowerCase().includes(q));
      const grid = document.getElementById('gamesGrid');
      if (!filtered.length) {
        grid.innerHTML = '<p style="color:#94a3b8">No hay juegos para mostrar.</p>';
        return;
      }
      grid.innerHTML = filtered.map(g => {
        const inst = state.installed[String(g.id)];
        const cover = g.effective_cover_url ? (g.effective_cover_url.startsWith('http') ? g.effective_cover_url : state.server + g.effective_cover_url) : '';
        return \`
          <div class="card">
            <div class="poster">
              \${cover ? \`<img src="\${cover}" loading="lazy" />\` : \`<span>🎮 \${g.title}</span>\`}
              <span class="badge">\${g.game_type}</span>
              \${inst ? '<span class="installed-badge">INSTALADO ✓</span>' : ''}
            </div>
            <div class="card-body">
              <div>
                <div class="title" title="\${g.title}">\${g.title}</div>
                <div class="meta">\${g.platform} • \${fmtBytes(g.size_bytes)} • Saves: \${g.save_count || 0}</div>
              </div>
              <div class="actions">
                \${inst
                  ? \`<button class="btn-play" style="flex:1" onclick="runAction('play', \${g.id})">▶ Jugar</button>
                     <button class="btn-danger" onclick="uninstallGame(\${g.id})">✕</button>\`
                  : \`<button class="btn-primary" style="flex:1" onclick="runAction('install', \${g.id})">⬇ Instalar</button>\`
                }
              </div>
            </div>
          </div>\`;
      }).join('');
    }

    async function runAction(type, gameId) {
      const res = await api('/launcher/api/action', {
        method:'POST', headers:{'Content-Type':'application/json'},
        body: JSON.stringify({ type, gameId })
      });
      state.activeTaskId = res.task.id;
      document.getElementById('taskPanel').style.display = 'block';
      document.getElementById('taskTitle').textContent = (type === 'play' ? '▶ Jugando (Cloud Sync)' : '⬇ Instalando juego') + ' #' + gameId;
      pollTask();
    }

    async function pollTask() {
      if (!state.activeTaskId) return;
      const res = await api('/launcher/api/task/' + state.activeTaskId);
      const t = res.task;
      if (!t) return;
      document.getElementById('taskLog').textContent = (t.logs || []).join('\\n');
      document.getElementById('taskStatus').textContent = t.status === 'running' ? 'En progreso...' : (t.status === 'done' ? '✓ Completado' : '✖ Error');
      if (t.status === 'running') {
        setTimeout(pollTask, 800);
      } else {
        await loadGames();
      }
    }

    async function uninstallGame(gameId) {
      if (!confirm('¿Borrar la copia instalada en esta PC? (El respaldo en el servidor/tablet NO se toca)')) return;
      await api('/launcher/api/uninstall/' + gameId, { method:'DELETE' });
      await loadGames();
    }

    function toggleEmulators() {
      const p = document.getElementById('emuPanel');
      p.style.display = p.style.display === 'none' ? 'block' : 'none';
    }

    async function saveEmulator() {
      const platform = document.getElementById('emuPlatform').value.trim();
      const exe = document.getElementById('emuExe').value.trim();
      const args = document.getElementById('emuArgs').value.trim() || '{rom}';
      if (!platform || !exe) return;
      const res = await api('/launcher/api/emulators', {
        method:'POST', headers:{'Content-Type':'application/json'},
        body: JSON.stringify({ platform, exe, args })
      });
      state.emulators = res.emulators;
      document.getElementById('emuPlatform').value = '';
      document.getElementById('emuExe').value = '';
      renderEmulators();
    }

    function renderEmulators() {
      const entries = Object.entries(state.emulators || {});
      document.getElementById('emuList').innerHTML = entries.length
        ? entries.map(([k, v]) => \`<div>• <strong>\${k}</strong>: <code>\${v.exe}</code> (\${v.args || '{rom}'})</div>\`).join('')
        : 'Todavía no configuraste emuladores.';
    }

    init();
  </script>
</body>
</html>`;

async function readBody(req) {
  let raw = '';
  for await (const chunk of req) raw += chunk;
  return raw ? JSON.parse(raw) : {};
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://127.0.0.1:${LAUNCHER_PORT}`);
  const json = (data, code = 200) => {
    res.writeHead(code, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(data));
  };

  try {
    if (url.pathname === '/' || url.pathname === '/index.html') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(HTML_UI);
      return;
    }
    if (url.pathname === '/launcher/api/state') {
      const cfg = readJson(CONFIG_PATH, {});
      return json({
        server: cfg.server || process.env.GAMEFIN_SERVER || '',
        installed: readJson(REGISTRY_PATH, {}),
        emulators: readJson(EMULATORS_PATH, {}),
      });
    }
    if (url.pathname === '/launcher/api/discover') {
      const servers = await discoverLanServers(1200);
      return json({ servers });
    }
    if (url.pathname === '/launcher/api/server' && req.method === 'POST') {
      const body = await readBody(req);
      const cfg = readJson(CONFIG_PATH, {});
      cfg.server = String(body.server || '').replace(/\/$/, '');
      writeJson(CONFIG_PATH, cfg);
      return json({ ok: true, server: cfg.server });
    }
    if (url.pathname === '/launcher/api/games') {
      const cfg = readJson(CONFIG_PATH, {});
      if (!cfg.server) return json({ games: [], installed: readJson(REGISTRY_PATH, {}) });
      const r = await fetch(`${cfg.server}/api/games`);
      const data = await r.json();
      return json({ games: data.games || [], installed: readJson(REGISTRY_PATH, {}) });
    }
    if (url.pathname === '/launcher/api/action' && req.method === 'POST') {
      const body = await readBody(req);
      const cfg = readJson(CONFIG_PATH, {});
      const argsList = [body.type, String(body.gameId)];
      if (cfg.server) argsList.push('--server', cfg.server);
      const task = runClientTask(body.type, body.gameId, argsList);
      return json({ task });
    }
    if (url.pathname.startsWith('/launcher/api/task/')) {
      const id = url.pathname.split('/').pop();
      return json({ task: tasks.get(id) || null });
    }
    if (url.pathname.startsWith('/launcher/api/uninstall/') && req.method === 'DELETE') {
      const id = url.pathname.split('/').pop();
      const reg = readJson(REGISTRY_PATH, {});
      const entry = reg[id];
      if (entry?.dir && fs.existsSync(entry.dir)) {
        fs.rmSync(entry.dir, { recursive: true, force: true });
      }
      delete reg[id];
      writeJson(REGISTRY_PATH, reg);
      return json({ ok: true });
    }
    if (url.pathname === '/launcher/api/emulators' && req.method === 'POST') {
      const body = await readBody(req);
      const emus = readJson(EMULATORS_PATH, {});
      emus[body.platform] = { exe: body.exe, args: body.args || '{rom}' };
      writeJson(EMULATORS_PATH, emus);
      return json({ emulators: emus });
    }
    res.writeHead(404);
    res.end('Not found');
  } catch (err) {
    json({ error: err.message }, 500);
  }
});

server.listen(LAUNCHER_PORT, '127.0.0.1', () => {
  const url = `http://127.0.0.1:${LAUNCHER_PORT}`;
  console.log(`\n🎮 GameFin PC Launcher listo en ${url}\n`);
  if (!process.env.GAMEFIN_NO_BROWSER) {
    const opener =
      process.platform === 'win32'
        ? ['cmd', ['/c', 'start', '', url]]
        : process.platform === 'darwin'
        ? ['open', [url]]
        : ['xdg-open', [url]];
    spawn(opener[0], opener[1], { detached: true, stdio: 'ignore' }).unref();
  }
});
