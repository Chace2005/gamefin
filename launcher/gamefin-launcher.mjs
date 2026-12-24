#!/usr/bin/env node
import { spawn } from 'node:child_process';
import dgram from 'node:dgram';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { analyzeGameDependencies } from '../client/deps-analyzer.mjs';
import {
  getStreamingStatus,
  installStreamingTool,
  launchMoonlightAuto,
  loadStreamingConfig,
  saveStreamingConfig,
  syncGamesToSunshine,
} from '../client/streaming.mjs';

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
  const task = { id: taskId, type, gameId, status: 'running', logs: [], exitCode: null, percent: 0 };
  tasks.set(taskId, task);

  const child = spawn(process.execPath, [CLIENT_SCRIPT, ...argsList], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  const pushChunk = (buf) => {
    const lines = buf.toString('utf8').replace(/\r/g, '\n').split('\n').filter(Boolean);
    for (const line of lines) {
      const pctMatch = line.match(/\((\d+(?:\.\d+)?)%\)/);
      if (pctMatch) task.percent = Math.min(100, Math.round(Number(pctMatch[1])));
      task.logs.push(line);
      if (task.logs.length > 200) task.logs.shift();
    }
  };

  child.stdout.on('data', pushChunk);
  child.stderr.on('data', pushChunk);
  child.on('close', (code) => {
    task.exitCode = code;
    if (code === 0) task.percent = 100;
    task.status = code === 0 ? 'done' : 'error';
  });
  return task;
}

function attachChildTask(type, label, child, initialLog = '') {
  const taskId = `${type}_${Date.now()}`;
  const task = {
    id: taskId,
    type,
    gameId: label,
    status: 'running',
    logs: initialLog ? [initialLog] : [],
    exitCode: null,
    percent: 0,
  };
  tasks.set(taskId, task);

  const pushChunk = (buf) => {
    const lines = buf.toString('utf8').replace(/\r/g, '\n').split('\n').filter(Boolean);
    for (const line of lines) {
      task.logs.push(line);
      if (task.logs.length > 200) task.logs.shift();
    }
  };
  child.stdout?.on('data', pushChunk);
  child.stderr?.on('data', pushChunk);
  child.on('error', (err) => {
    task.logs.push(`Error: ${err.message}`);
    task.status = 'error';
  });
  child.on('close', (code) => {
    task.exitCode = code;
    task.status = code === 0 ? 'done' : 'error';
  });
  return task;
}

const HTML_UI = `<!doctype html>
<html lang="es" data-theme="dark">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>GameFin Duo — Switch 2 PC Launcher</title>
  <style>
    /* Exact Hooandee Duo / Nintendo Switch 2 Design Tokens */
    :root {
      --hyb-bg: #1c1c1c;
      --hyb-dock: #2f2f2f;
      --hyb-text: #ebebeb;
      --hyb-fg: #ffffff;
      --hyb-cyan: #4cc9f3;
      --hyb-selected: #00d2df;
      --hyb-muted: #bdbdbd;
      --hyb-dialog: #2d2d2d;
      --hyb-card: #3a3a3a;
      --hyb-separator: #4a4a4a;
      --hyb-home-blank: #282828;
      --hyb-avatar-ring: #4a4a4a;
      --hyb-status-text: #e2e2e2;
      --hyb-overlay: rgba(0, 0, 0, 0.72);
      --hyb-download-stripe: #3a3a3a;
      --hyb-download-track: #606060;
      --hyb-download-fill: #2f8cff;
      --hyb-ring-stops: #7484e5 0deg, #7c70f5 15deg, #8871f6 32deg, #8473ee 48deg,
        #9b86f6 64deg, #c9a6ef 78deg, #f1bccb 95deg, #fbeef0 118deg,
        #f4c4d6 142deg, #dcb6ee 166deg, #a8a4f0 183deg, #2f88ee 198deg,
        #157cf1 220deg, #3584e4 242deg, #6fbcfa 258deg, #a9e1fc 274deg,
        #d8f9f5 294deg, #c2f8f0 316deg, #a3d9f6 334deg, #84a8ee 350deg, #7484e5 360deg;
      --hyb-icon-red: #eb0419;
      --hyb-icon-orange: #de6f17;
      --hyb-icon-green: #2db663;
      --hyb-icon-blue: #4f99f2;
      --hyb-icon-purple: #dc69ed;
      --hyb-icon-neutral: #c2c1c9;
    }

    html[data-theme="light"] {
      --hyb-bg: #ebedef;
      --hyb-dock: #f5f7f9;
      --hyb-text: #0c0e10;
      --hyb-fg: #0c0e10;
      --hyb-cyan: #3f6ab0;
      --hyb-selected: #3f6ab0;
      --hyb-muted: #62666b;
      --hyb-dialog: #f5f7f9;
      --hyb-card: #ffffff;
      --hyb-separator: #c4c8cc;
      --hyb-home-blank: #fbfcfd;
      --hyb-avatar-ring: #d4d6d8;
      --hyb-status-text: #2a2c2e;
      --hyb-overlay: rgba(235, 237, 239, 0.86);
      --hyb-icon-neutral: #6b7280;
    }

    * { box-sizing: border-box; user-select: none; }
    html, body {
      margin: 0;
      padding: 0;
      width: 100%;
      height: 100%;
      overflow: hidden;
      background: var(--hyb-bg);
      color: var(--hyb-text);
      font-family: "Segoe UI", Inter, system-ui, -apple-system, sans-serif;
      transition: background 240ms ease, color 240ms ease;
    }

    /* Ambient blurred backdrop (Hooandee Duo signature) */
    #ambientBg {
      position: fixed;
      inset: -40px;
      background-position: center;
      background-size: cover;
      filter: blur(46px) saturate(1.15);
      opacity: 0.22;
      transition: background-image 500ms ease, opacity 500ms ease;
      pointer-events: none;
      z-index: 0;
    }
    html[data-theme="light"] #ambientBg { opacity: 0.12; }

    #ambientScrim {
      position: fixed;
      inset: 0;
      background: linear-gradient(
        to bottom,
        color-mix(in srgb, var(--hyb-bg) 82%, transparent) 0%,
        color-mix(in srgb, var(--hyb-bg) 35%, transparent) 38%,
        color-mix(in srgb, var(--hyb-bg) 88%, transparent) 85%,
        var(--hyb-bg) 100%
      );
      pointer-events: none;
      z-index: 1;
    }

    /* Main Switch 2 Home Canvas */
    #home {
      position: relative;
      z-index: 2;
      width: 100%;
      height: 100%;
      display: flex;
      flex-direction: column;
      justify-content: space-between;
      padding: 3.8vh 4.8vw 2.4vh;
    }

    /* Top Bar (Avatar left, Clock + Wi-Fi + Battery right) */
    .top-bar {
      display: flex;
      align-items: center;
      justify-content: space-between;
      min-height: 7.8vh;
    }
    .user-pill {
      display: flex;
      align-items: center;
      gap: 14px;
      cursor: pointer;
    }
    .avatar {
      width: 6.8vh;
      height: 6.8vh;
      min-width: 48px;
      min-height: 48px;
      border-radius: 50%;
      border: 3px solid var(--hyb-avatar-ring);
      background: linear-gradient(135deg, #00a4dc, #aa5cc3);
      display: flex;
      align-items: center;
      justify-content: center;
      font-weight: 800;
      font-size: 2.6vh;
      color: #fff;
      position: relative;
      transition: transform 180ms cubic-bezier(.2,.8,.2,1);
    }
    .user-pill:hover .avatar { transform: scale(1.06); }
    .online-dot {
      position: absolute;
      right: -2px;
      bottom: -2px;
      width: 14px;
      height: 14px;
      border-radius: 50%;
      background: #3fd13f;
      border: 2.5px solid var(--hyb-bg);
    }
    .online-dot.offline { background: #ef4444; }
    .server-label {
      display: flex;
      flex-direction: column;
      gap: 2px;
    }
    .server-label strong { font-size: 15px; color: var(--hyb-fg); letter-spacing: .01em; }
    .server-label span { font-size: 12px; color: var(--hyb-muted); }

    .status-bar {
      display: flex;
      align-items: center;
      gap: 22px;
      color: var(--hyb-status-text);
      font-size: 2.8vh;
      font-weight: 500;
      font-variant-numeric: tabular-nums;
      letter-spacing: .04em;
    }
    .status-chip {
      display: inline-flex;
      align-items: center;
      gap: 7px;
      font-size: 14px;
      color: var(--hyb-muted);
    }
    .status-chip svg { width: 20px; height: 20px; color: var(--hyb-status-text); }
    .battery-box {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      font-size: 15px;
      color: var(--hyb-status-text);
    }

    /* Center Stage: Floating Cyan Title + Horizontal Tile Row */
    .stage {
      flex: 1;
      display: flex;
      flex-direction: column;
      justify-content: center;
      min-height: 0;
      padding: 0 1vw;
    }

    .focused-meta {
      min-height: 5.5vh;
      margin-bottom: 1.8vh;
      padding-left: 14px;
      display: flex;
      align-items: baseline;
      gap: 14px;
    }
    .cartridge-icon {
      width: 18px;
      height: 22px;
      border-radius: 3px;
      background: var(--hyb-cyan);
      display: inline-block;
      position: relative;
      flex-shrink: 0;
      top: 2px;
    }
    .cartridge-icon.cloud {
      background: transparent;
      border: 2.5px solid var(--hyb-cyan);
      border-radius: 6px;
    }
    .focused-title {
      font-size: clamp(22px, 3.4vh, 36px);
      font-weight: 600;
      color: var(--hyb-cyan);
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .focused-sub {
      font-size: 14px;
      color: var(--hyb-muted);
      white-space: nowrap;
    }

    /* Horizontal Carousel */
    .carousel-wrap {
      position: relative;
      width: 100%;
      overflow-x: auto;
      overflow-y: visible;
      padding: 18px 14px 22px;
      scrollbar-width: none;
      scroll-behavior: smooth;
    }
    .carousel-wrap::-webkit-scrollbar { display: none; }

    .carousel {
      display: flex;
      align-items: center;
      gap: 22px;
      width: max-content;
    }

    /* Switch 2 Game Tile + Iridescent Rotating Focus Ring */
    .tile {
      position: relative;
      width: clamp(185px, 24vh, 265px);
      height: clamp(185px, 24vh, 265px);
      border-radius: 20px;
      cursor: pointer;
      flex-shrink: 0;
      transition: transform 200ms cubic-bezier(.2,.8,.2,1);
    }
    .tile.active {
      transform: translateY(-6px) scale(1.045);
      z-index: 4;
    }

    /* Iridescent Duo/Switch 2 Conic Ring */
    .tile.active::before {
      content: "";
      position: absolute;
      inset: -8px;
      border-radius: 26px;
      background: conic-gradient(from 0deg, var(--hyb-ring-stops));
      animation: duo-spin 3.4s linear infinite;
      z-index: -2;
      filter: drop-shadow(0 0 12px rgba(76, 201, 243, 0.35));
    }
    .tile.active::after {
      content: "";
      position: absolute;
      inset: -2px;
      border-radius: 22px;
      background: var(--hyb-bg);
      z-index: -1;
    }

    @keyframes duo-spin {
      from { filter: hue-rotate(0deg) drop-shadow(0 0 12px rgba(76,201,243,.35)); }
      to   { filter: hue-rotate(360deg) drop-shadow(0 0 12px rgba(76,201,243,.35)); }
    }

    .tile-inner {
      width: 100%;
      height: 100%;
      border-radius: 18px;
      overflow: hidden;
      background: var(--hyb-card);
      position: relative;
      display: flex;
      align-items: center;
      justify-content: center;
      box-shadow: 0 10px 26px rgba(0, 0, 0, 0.35);
    }
    .tile-inner img {
      width: 100%;
      height: 100%;
      object-fit: cover;
      display: block;
    }
    .tile-fallback {
      padding: 18px;
      text-align: center;
      font-weight: 700;
      font-size: 16px;
      color: var(--hyb-fg);
      line-height: 1.3;
    }

    /* Installed / Cloud pill & Switch 2 striped download bar */
    .tile-pill {
      position: absolute;
      top: 10px;
      right: 10px;
      padding: 4px 10px;
      border-radius: 999px;
      font-size: 11px;
      font-weight: 700;
      background: rgba(0, 0, 0, 0.78);
      color: #fff;
      border: 1.5px solid rgba(255, 255, 255, 0.75);
      letter-spacing: .03em;
    }
    .tile-pill.installed {
      background: rgba(16, 185, 129, 0.92);
      color: #022c22;
      border-color: #a7f3d0;
    }

    .tile-download-bar {
      position: absolute;
      left: 0; right: 0; bottom: 0;
      height: 28px;
      background-color: #111;
      background-image: repeating-linear-gradient(
        -60deg,
        #111 0 10px,
        var(--hyb-download-stripe) 10px 20px
      );
      display: flex;
      align-items: center;
      padding: 0 12px;
    }
    .tile-download-track {
      width: 100%;
      height: 7px;
      border-radius: 999px;
      background: var(--hyb-download-track);
      overflow: hidden;
    }
    .tile-download-fill {
      height: 100%;
      background: var(--hyb-download-fill);
      border-radius: inherit;
      transition: width 300ms linear;
    }

    /* Blank Switch 2 placeholder tiles & All Software circle */
    .tile-blank {
      width: clamp(185px, 24vh, 265px);
      height: clamp(185px, 24vh, 265px);
      border-radius: 20px;
      background: var(--hyb-home-blank);
      flex-shrink: 0;
      opacity: 0.7;
    }
    .tile-all-software {
      width: clamp(120px, 16vh, 160px);
      height: clamp(120px, 16vh, 160px);
      border-radius: 50%;
      background: var(--hyb-dock);
      display: flex;
      flex-direction: column;
      align-items: center;
      justify-content: center;
      gap: 6px;
      cursor: pointer;
      flex-shrink: 0;
      color: var(--hyb-muted);
      border: 2px solid transparent;
      transition: transform 180ms ease, border-color 180ms ease, color 180ms ease;
    }
    .tile-all-software:hover {
      transform: scale(1.07);
      border-color: var(--hyb-cyan);
      color: var(--hyb-cyan);
    }

    /* Switch 2 Circular Bottom Action Dock */
    .dock-wrap {
      display: flex;
      flex-direction: column;
      align-items: center;
      gap: 10px;
      margin: 1vh 0 2vh;
    }
    .dock {
      display: flex;
      align-items: center;
      justify-content: center;
      gap: clamp(14px, 2vw, 26px);
      padding: 10px 22px;
      border-radius: 999px;
      background: color-mix(in srgb, var(--hyb-dock) 72%, transparent);
      backdrop-filter: blur(10px);
    }
    .dock-btn {
      width: clamp(48px, 6.8vh, 64px);
      height: clamp(48px, 6.8vh, 64px);
      border-radius: 50%;
      border: 0;
      background: var(--hyb-dock);
      display: flex;
      align-items: center;
      justify-content: center;
      cursor: pointer;
      position: relative;
      transition: transform 160ms cubic-bezier(.2,.8,.2,1), box-shadow 160ms ease;
      box-shadow: 0 4px 14px rgba(0, 0, 0, 0.28);
    }
    .dock-btn:hover, .dock-btn:focus-visible {
      transform: translateY(-4px) scale(1.1);
      outline: 3px solid var(--hyb-cyan);
      outline-offset: 3px;
    }
    .dock-btn svg { width: 26px; height: 26px; }
    .dock-label {
      font-size: 13px;
      font-weight: 600;
      color: var(--hyb-cyan);
      min-height: 18px;
    }

    /* Switch 2 Footer Bar */
    .footer {
      border-top: 1px solid var(--hyb-separator);
      padding-top: 1.6vh;
      display: flex;
      align-items: center;
      justify-content: space-between;
      font-size: 14px;
      color: var(--hyb-text);
    }
    .footer-left {
      display: flex;
      align-items: center;
      gap: 10px;
      color: var(--hyb-muted);
      font-weight: 600;
    }
    .footer-actions {
      display: flex;
      align-items: center;
      gap: 22px;
      flex-wrap: wrap;
    }
    .hint {
      display: inline-flex;
      align-items: center;
      gap: 8px;
      cursor: pointer;
    }
    .hint:hover { color: var(--hyb-cyan); }
    .btn-glyph {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      min-width: 24px;
      height: 24px;
      padding: 0 6px;
      border-radius: 999px;
      background: var(--hyb-fg);
      color: var(--hyb-bg);
      font-size: 12px;
      font-weight: 800;
    }

    /* Switch 2 Modal Sheets (Server, Emulators, All Games, Activity) */
    .modal-backdrop {
      position: fixed;
      inset: 0;
      background: var(--hyb-overlay);
      backdrop-filter: blur(8px);
      z-index: 50;
      display: none;
      align-items: center;
      justify-content: center;
      padding: 24px;
    }
    .modal-backdrop.open { display: flex; }
    .modal {
      width: min(760px, 94vw);
      max-height: 84vh;
      background: var(--hyb-dialog);
      border: 1px solid var(--hyb-separator);
      border-radius: 22px;
      box-shadow: 0 24px 64px rgba(0, 0, 0, 0.55);
      display: flex;
      flex-direction: column;
      overflow: hidden;
      animation: duo-modal-in 180ms cubic-bezier(.2,.8,.2,1);
    }
    @keyframes duo-modal-in {
      from { opacity: 0; transform: scale(0.96); }
      to   { opacity: 1; transform: scale(1); }
    }
    .modal-header {
      padding: 18px 24px;
      border-bottom: 1px solid var(--hyb-separator);
      display: flex;
      align-items: center;
      justify-content: space-between;
    }
    .modal-header h2 { margin: 0; font-size: 18px; color: var(--hyb-fg); }
    .modal-body {
      padding: 20px 24px;
      overflow-y: auto;
      display: flex;
      flex-direction: column;
      gap: 14px;
    }
    .field-row { display: flex; gap: 10px; flex-wrap: wrap; }
    input[type="text"], input[type="url"] {
      flex: 1;
      min-width: 180px;
      padding: 10px 14px;
      border-radius: 12px;
      border: 1px solid var(--hyb-separator);
      background: var(--hyb-bg);
      color: var(--hyb-fg);
      font-size: 14px;
    }
    .action-btn {
      padding: 10px 18px;
      border-radius: 12px;
      border: 0;
      font-size: 14px;
      font-weight: 700;
      cursor: pointer;
      background: var(--hyb-cyan);
      color: #0b1220;
    }
    .action-btn.sec {
      background: var(--hyb-card);
      color: var(--hyb-fg);
      border: 1px solid var(--hyb-separator);
    }
    .action-btn.danger { background: #ef4444; color: #fff; }
    pre.console {
      margin: 0;
      padding: 14px;
      border-radius: 14px;
      background: #0c0e14;
      color: #86efac;
      font-size: 12px;
      max-height: 280px;
      overflow: auto;
      white-space: pre-wrap;
    }
    .all-grid {
      display: grid;
      grid-template-columns: repeat(auto-fill, minmax(145px, 1fr));
      gap: 14px;
    }
    .mini-tile {
      background: var(--hyb-card);
      border-radius: 14px;
      overflow: hidden;
      cursor: pointer;
      border: 2px solid transparent;
      transition: transform 150ms ease, border-color 150ms ease;
    }
    .mini-tile:hover { transform: translateY(-3px); border-color: var(--hyb-cyan); }
    .mini-tile img { width: 100%; aspect-ratio: 1/1; object-fit: cover; display: block; }
    .mini-tile .mini-name { padding: 8px; font-size: 12px; font-weight: 600; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  </style>
</head>
<body>
  <div id="ambientBg"></div>
  <div id="ambientScrim"></div>

  <div id="home">
    <!-- Top Status Bar -->
    <div class="top-bar">
      <div class="user-pill" onclick="openModal('serverModal')" title="Cambiar o buscar servidor GameFin en LAN">
        <div class="avatar">
          G
          <span id="onlineDot" class="online-dot offline"></span>
        </div>
        <div class="server-label">
          <strong id="serverName">GameFin</strong>
          <span id="serverUrlLabel">Buscando servidor en LAN...</span>
        </div>
      </div>

      <div class="status-bar">
        <span id="tabletBattery" class="battery-box" style="display:none"></span>
        <span class="status-chip" title="Conexión en Red Local (LAN)">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><path d="M5 12.55a11 11 0 0 1 14.08 0"/><path d="M1.42 9a16 16 0 0 1 21.16 0"/><path d="M8.53 16.11a6 6 0 0 1 6.95 0"/><circle cx="12" cy="20" r="1"/></svg>
          <span id="lanBadge">LAN</span>
        </span>
        <span id="clock">--:--</span>
      </div>
    </div>

    <!-- Center Stage -->
    <div class="stage">
      <div class="focused-meta">
        <span id="focusedIcon" class="cartridge-icon"></span>
        <span id="focusedTitle" class="focused-title">Cargando biblioteca...</span>
        <span id="focusedSub" class="focused-sub"></span>
      </div>

      <div id="carouselWrap" class="carousel-wrap">
        <div id="carousel" class="carousel"></div>
      </div>
    </div>

    <!-- Bottom Switch 2 Circular Action Dock -->
    <div class="dock-wrap">
      <div class="dock" onmouseleave="setDockLabel('')">
        <button class="dock-btn" onmouseenter="setDockLabel('Servidor y Red LAN')" onclick="openModal('serverModal')" title="Servidor y Red LAN">
          <svg viewBox="0 0 24 24" fill="none" stroke="var(--hyb-icon-red)" stroke-width="2.2"><path d="M5 12.55a11 11 0 0 1 14.08 0"/><path d="M8.53 16.11a6 6 0 0 1 6.95 0"/><circle cx="12" cy="20" r="1.5" fill="var(--hyb-icon-red)"/></svg>
        </button>
        <button class="dock-btn" onmouseenter="setDockLabel('Abrir Web de GameFin (Saves y Google Drive)')" onclick="openServerWeb()" title="Abrir Web de GameFin">
          <svg viewBox="0 0 24 24" fill="none" stroke="var(--hyb-icon-orange)" stroke-width="2.2"><path d="M19 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11l5 5v11a2 2 0 0 1-2 2z"/><polyline points="17 21 17 13 7 13 7 21"/><polyline points="7 3 7 8 15 8"/></svg>
        </button>
        <button class="dock-btn" onmouseenter="setDockLabel('Todos los Juegos (Buscar)')" onclick="openModal('libraryModal')" title="Todos los Juegos">
          <svg viewBox="0 0 24 24" fill="none" stroke="var(--hyb-icon-green)" stroke-width="2.2"><rect x="3" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="3" width="7" height="7" rx="1.5"/><rect x="3" y="14" width="7" height="7" rx="1.5"/><rect x="14" y="14" width="7" height="7" rx="1.5"/></svg>
        </button>
        <button class="dock-btn" onmouseenter="setDockLabel('Remote Play (Sunshine / Moonlight)')" onclick="openStreamModal()" title="Streaming PC -> Bazzite (Sunshine / Moonlight)">
          <svg viewBox="0 0 24 24" fill="none" stroke="#32acb3" stroke-width="2.2"><rect x="2" y="3" width="20" height="14" rx="2"/><path d="M8 21h8M12 17v4"/><polygon points="10 7 15 10 10 13 10 7" fill="#32acb3"/></svg>
        </button>
        <button class="dock-btn" onmouseenter="setDockLabel('Emuladores (ROMs)')" onclick="openModal('emuModal')" title="Emuladores">
          <svg viewBox="0 0 24 24" fill="none" stroke="var(--hyb-icon-blue)" stroke-width="2.2"><rect x="2" y="6" width="20" height="12" rx="4"/><path d="M6 12h4"/><path d="M8 10v4"/><circle cx="15" cy="11" r="1" fill="var(--hyb-icon-blue)"/><circle cx="17.5" cy="13" r="1" fill="var(--hyb-icon-blue)"/></svg>
        </button>
        <button class="dock-btn" onmouseenter="setDockLabel('Cambiar Tema Oscuro / Claro')" onclick="toggleTheme()" title="Tema Oscuro / Claro">
          <svg viewBox="0 0 24 24" fill="none" stroke="var(--hyb-icon-purple)" stroke-width="2.2"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41"/></svg>
        </button>
        <button class="dock-btn" onmouseenter="setDockLabel('Actividad / Descargas')" onclick="openModal('taskModal')" title="Actividad">
          <svg viewBox="0 0 24 24" fill="none" stroke="var(--hyb-icon-neutral)" stroke-width="2.2"><polyline points="22 12 18 12 15 21 9 3 6 12 2 12"/></svg>
        </button>
      </div>
      <div id="dockLabel" class="dock-label"></div>
    </div>

    <!-- Switch 2 Footer Bar -->
    <div class="footer">
      <div class="footer-left">
        <span>🎮 GameFin Duo</span>
        <span id="gamepadBadge" style="display:none;color:var(--hyb-cyan)">• Mando conectado</span>
      </div>
      <div class="footer-actions">
        <span class="hint" onclick="activateFocused()">
          <span class="btn-glyph">A</span>
          <span id="primaryActionText">Iniciar</span>
        </span>
        <span id="streamHint" class="hint" style="display:none" onclick="streamFocusedGame()">
          <span class="btn-glyph" style="background:#32acb3;color:#042f2e">L</span>
          <span>Stream PC (Moonlight)</span>
        </span>
        <span id="depsHint" class="hint" style="display:none" onclick="openDepsModal()">
          <span class="btn-glyph">R</span>
          <span>Dependencias (DX9/VC++)</span>
        </span>
        <span id="uninstallHint" class="hint" style="display:none" onclick="uninstallFocused()">
          <span class="btn-glyph">X</span>
          <span>Desinstalar</span>
        </span>
        <span class="hint" onclick="openModal('libraryModal')">
          <span class="btn-glyph">Y</span>
          <span>Buscar</span>
        </span>
        <span class="hint" onclick="openModal('emuModal')">
          <span class="btn-glyph">+</span>
          <span>Emuladores</span>
        </span>
      </div>
    </div>
  </div>

  <!-- Sunshine / Moonlight Remote Play Modal -->
  <div id="streamModal" class="modal-backdrop" onclick="if(event.target===this)closeModals()">
    <div class="modal">
      <div class="modal-header">
        <h2>📡 Remote Play — LAN + Tailscale (Sunshine / Moonlight)</h2>
        <button class="action-btn sec" onclick="closeModals()">Cerrar</button>
      </div>
      <div class="modal-body">
        <div id="streamStatusBox" style="font-size:13px;color:var(--hyb-muted);padding:10px 14px;border-radius:12px;background:var(--hyb-bg);border:1px solid var(--hyb-separator)">
          Detectando Moonlight y Sunshine...
        </div>

        <strong style="font-size:12px;color:var(--hyb-cyan);text-transform:uppercase;letter-spacing:0.04em">🏠 Perfil Red Local (LAN en casa)</strong>
        <div class="field-row">
          <input id="streamHostIp" type="text" placeholder="IP LAN de tu PC Gamer (ej: 192.168.1.20)" />
          <select id="streamRes" style="padding:10px;border-radius:12px;background:var(--hyb-bg);color:var(--hyb-fg);border:1px solid var(--hyb-separator)">
            <option value="720p">720p (1280×720)</option>
            <option value="800p" selected>800p (1280×800 — Lenovo 16:10)</option>
            <option value="1080p">1080p (1920×1080)</option>
            <option value="1440p">1440p (2560×1440)</option>
          </select>
          <select id="streamFps" style="padding:10px;border-radius:12px;background:var(--hyb-bg);color:var(--hyb-fg);border:1px solid var(--hyb-separator)">
            <option value="60" selected>60 FPS</option>
            <option value="120">120 FPS</option>
          </select>
          <select id="streamBitrate" style="padding:10px;border-radius:12px;background:var(--hyb-bg);color:var(--hyb-fg);border:1px solid var(--hyb-separator)">
            <option value="15000">15 Mbps</option>
            <option value="25000" selected>25 Mbps</option>
            <option value="40000">40 Mbps</option>
            <option value="80000">80 Mbps (LAN)</option>
          </select>
        </div>

        <strong style="font-size:12px;color:#34d399;text-transform:uppercase;letter-spacing:0.04em">🌍 Perfil Remoto a Distancia (Tailscale — Auto-Switch)</strong>
        <div class="field-row">
          <input id="streamTailscaleIp" type="text" placeholder="IP Tailscale de tu PC Gamer (ej: 100.64.x.y)" />
          <select id="streamRemoteRes" style="padding:10px;border-radius:12px;background:var(--hyb-bg);color:var(--hyb-fg);border:1px solid var(--hyb-separator)">
            <option value="720p" selected>720p (Óptimo Internet)</option>
            <option value="800p">800p (Lenovo 16:10)</option>
            <option value="1080p">1080p (Alta subida)</option>
          </select>
          <select id="streamRemoteBitrate" style="padding:10px;border-radius:12px;background:var(--hyb-bg);color:var(--hyb-fg);border:1px solid var(--hyb-separator)">
            <option value="8000">8 Mbps (4G/Wi-Fi lento)</option>
            <option value="10000" selected>10 Mbps (Recomendado)</option>
            <option value="15000">15 Mbps (Fibra)</option>
            <option value="20000">20 Mbps (Fibra alta)</option>
          </select>
          <select id="streamRemoteCodec" style="padding:10px;border-radius:12px;background:var(--hyb-bg);color:var(--hyb-fg);border:1px solid var(--hyb-separator)">
            <option value="hevc" selected>HEVC / H.265 (Ahorra 40%)</option>
            <option value="av1">AV1 (RTX 40 / RX 7000+)</option>
            <option value="h264">H.264 (Compatibilidad)</option>
          </select>
        </div>
        <div style="font-size:12px;color:var(--hyb-muted)">
          Si estás en casa usa LAN (alta calidad). Si salís fuera, cambia solo a Tailscale con compresión HEVC/AV1 y audio estéreo.
        </div>

        <div class="field-row">
          <input id="streamWolMac" type="text" placeholder="MAC de la PC Gamer para encenderla a distancia (ej: AA:BB:CC:DD:EE:FF)" />
          <button class="action-btn sec" onclick="wakeHostPc()">⚡ Encender PC (Wake-on-LAN)</button>
        </div>

        <label style="display:flex;align-items:center;gap:10px;font-size:13px;color:var(--hyb-text);cursor:pointer">
          <input id="streamAutoRes" type="checkbox" checked style="width:16px;height:16px;accent-color:#32acb3" />
          <span>Ajustar automáticamente la resolución del monitor de la PC Host a la de Bazzite (reduce carga de GPU y restaura al salir)</span>
        </label>

        <div class="field-row">
          <button class="action-btn" onclick="saveStreamCfg()">Guardar ajustes</button>
          <button class="action-btn sec" onclick="runStreamAction('pair')">🔗 Emparejar PC (PIN)</button>
          <button class="action-btn sec" onclick="runStreamAction('stream', 'Desktop')">🖥 Transmitir Escritorio</button>
        </div>

        <div style="border-top:1px solid var(--hyb-separator);padding-top:12px;display:flex;flex-direction:column;gap:8px">
          <strong style="font-size:13px;color:var(--hyb-fg)">Instalación y Sincronización 1-clic</strong>
          <div class="field-row">
            <button class="action-btn sec" onclick="syncSunshineApps()">📤 Exportar mis juegos a Sunshine (PC Host)</button>
            <button id="btnInstallMoonlight" class="action-btn sec" onclick="installStreamPkg('moonlight')">⬇ Instalar Moonlight</button>
            <button id="btnInstallSunshine" class="action-btn sec" onclick="installStreamPkg('sunshine')">⬇ Instalar Sunshine</button>
          </div>
          <div id="streamNotice" style="font-size:12px;color:#34d399"></div>
        </div>
      </div>
    </div>
  </div>

  <!-- Dependencies (DirectX 9 / VC++ / PhysX / Proton) Modal -->
  <div id="depsModal" class="modal-backdrop" onclick="if(event.target===this)closeModals()">
    <div class="modal">
      <div class="modal-header">
        <h2 id="depsTitle">Analizador de Dependencias (DX9 / VC++)</h2>
        <button class="action-btn sec" onclick="closeModals()">Cerrar</button>
      </div>
      <div class="modal-body">
        <div id="depsSummary" style="font-size:13px;color:var(--hyb-muted)">Analizando ejecutables (.exe/.dll)...</div>
        <div id="depsList" style="display:flex;flex-direction:column;gap:8px"></div>
        <div class="field-row" style="margin-top:6px">
          <button id="btnFixDeps" class="action-btn" style="display:none" onclick="fixFocusedDeps()">🛠 Instalar lo que falta automáticamente</button>
        </div>
      </div>
    </div>
  </div>

  <!-- Server & LAN Discovery Modal -->
  <div id="serverModal" class="modal-backdrop" onclick="if(event.target===this)closeModals()">
    <div class="modal">
      <div class="modal-header">
        <h2>Servidor GameFin en Red Local (LAN)</h2>
        <button class="action-btn sec" onclick="closeModals()">Cerrar</button>
      </div>
      <div class="modal-body">
        <div class="field-row">
          <input id="serverInput" type="url" placeholder="http://192.168.1.50:8097" />
          <button class="action-btn" onclick="connectServer()">Conectar</button>
          <button class="action-btn sec" onclick="discoverLan()">📡 Buscar en LAN</button>
        </div>
        <div id="lanStatusMsg" style="font-size:13px;color:var(--hyb-muted)"></div>
      </div>
    </div>
  </div>

  <!-- All Games / Search Modal -->
  <div id="libraryModal" class="modal-backdrop" onclick="if(event.target===this)closeModals()">
    <div class="modal" style="width:min(960px,94vw)">
      <div class="modal-header">
        <h2>Todos los Juegos</h2>
        <button class="action-btn sec" onclick="closeModals()">Cerrar</button>
      </div>
      <div class="modal-body">
        <input id="searchInput" type="text" placeholder="Buscar por nombre o plataforma..." oninput="renderAllGrid()" />
        <div id="allGrid" class="all-grid"></div>
      </div>
    </div>
  </div>

  <!-- Emulators Modal -->
  <div id="emuModal" class="modal-backdrop" onclick="if(event.target===this)closeModals()">
    <div class="modal">
      <div class="modal-header">
        <h2>Emuladores para ROMs (Play + Cloud Sync)</h2>
        <button class="action-btn sec" onclick="closeModals()">Cerrar</button>
      </div>
      <div class="modal-body">
        <div class="field-row">
          <input id="emuPlatform" type="text" placeholder="Plataforma (ej: Nintendo Switch, PlayStation / Retro)" />
          <input id="emuExe" type="text" placeholder="Ruta del emulador (ej: C:\\Ryujinx\\Ryujinx.exe)" />
          <input id="emuArgs" type="text" value="{rom}" style="max-width:130px" />
          <button class="action-btn" onclick="saveEmulator()">Guardar</button>
        </div>
        <div id="emuList" style="font-size:13px;color:var(--hyb-muted);display:flex;flex-direction:column;gap:6px"></div>
      </div>
    </div>
  </div>

  <!-- Live Activity / Download / Cloud Play Modal -->
  <div id="taskModal" class="modal-backdrop" onclick="if(event.target===this)closeModals()">
    <div class="modal">
      <div class="modal-header">
        <h2 id="taskTitle">Actividad reciente</h2>
        <button class="action-btn sec" onclick="closeModals()">Cerrar</button>
      </div>
      <div class="modal-body">
        <div id="taskStatus" style="font-size:13px;color:var(--hyb-cyan);font-weight:600">Sin tareas activas</div>
        <pre id="taskLog" class="console">Esperando acciones...</pre>
      </div>
    </div>
  </div>

  <script>
    let state = {
      server: '',
      games: [],
      installed: {},
      emulators: {},
      selectedIndex: 0,
      activeTask: null,
      soundOn: true,
    };

    // Subtle Nintendo Switch 2 synthesized UI sounds via Web Audio API
    let audioCtx = null;
    function playTone(freq, dur = 0.045, gainVal = 0.05) {
      if (!state.soundOn) return;
      try {
        audioCtx = audioCtx || new (window.AudioContext || window.webkitAudioContext)();
        const osc = audioCtx.createOscillator();
        const gain = audioCtx.createGain();
        osc.type = 'sine';
        osc.frequency.setValueAtTime(freq, audioCtx.currentTime);
        gain.gain.setValueAtTime(gainVal, audioCtx.currentTime);
        gain.gain.exponentialRampToValueAtTime(0.0001, audioCtx.currentTime + dur);
        osc.connect(gain);
        gain.connect(audioCtx.destination);
        osc.start();
        osc.stop(audioCtx.currentTime + dur);
      } catch {}
    }

    function fmtBytes(b) {
      if (!b) return '0 B';
      const u = ['B','KB','MB','GB','TB'];
      const i = Math.min(Math.floor(Math.log(b)/Math.log(1024)), u.length-1);
      return (b/Math.pow(1024,i)).toFixed(i>=2?2:0) + ' ' + u[i];
    }

    function updateClock() {
      const now = new Date();
      document.getElementById('clock').textContent =
        now.toLocaleTimeString('es-ES', { hour: '2-digit', minute: '2-digit' });
    }
    setInterval(updateClock, 10000);
    updateClock();

    function setDockLabel(text) {
      document.getElementById('dockLabel').textContent = text;
    }

    function toggleTheme() {
      const cur = document.documentElement.getAttribute('data-theme');
      const next = cur === 'dark' ? 'light' : 'dark';
      document.documentElement.setAttribute('data-theme', next);
      localStorage.setItem('gamefin_duo_theme', next);
      playTone(620, 0.05);
    }
    const savedTheme = localStorage.getItem('gamefin_duo_theme');
    if (savedTheme) document.documentElement.setAttribute('data-theme', savedTheme);

    function openModal(id) {
      closeModals();
      document.getElementById(id).classList.add('open');
      playTone(540, 0.05);
      if (id === 'libraryModal') {
        renderAllGrid();
        setTimeout(() => document.getElementById('searchInput').focus(), 50);
      }
    }
    function closeModals() {
      document.querySelectorAll('.modal-backdrop').forEach(el => el.classList.remove('open'));
    }
    function hasOpenModal() {
      return Boolean(document.querySelector('.modal-backdrop.open'));
    }

    function openServerWeb() {
      if (state.server) window.open(state.server, '_blank');
      else openModal('serverModal');
    }

    async function api(url, opts) {
      const r = await fetch(url, opts);
      return r.json();
    }

    function coverUrlOf(g) {
      if (!g?.effective_cover_url) return '';
      return g.effective_cover_url.startsWith('http') ? g.effective_cover_url : state.server + g.effective_cover_url;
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
      document.getElementById('serverUrlLabel').textContent = 'Buscando servidor en LAN...';
      document.getElementById('lanStatusMsg').textContent = 'Enviando broadcast UDP en tu red local...';
      const res = await api('/launcher/api/discover');
      if (res.servers && res.servers.length > 0) {
        state.server = res.servers[0].url;
        document.getElementById('serverInput').value = state.server;
        document.getElementById('lanStatusMsg').textContent = '✓ Detectado: ' + res.servers[0].name + ' (' + state.server + ')';
        await connectServer();
      } else {
        document.getElementById('onlineDot').classList.add('offline');
        document.getElementById('serverUrlLabel').textContent = 'Sin conexión — tocá aquí';
        document.getElementById('lanStatusMsg').textContent = 'No se detectó servidor automático. Ingresá la IP de tu tablet arriba.';
        renderCarousel();
      }
    }

    async function connectServer() {
      const url = document.getElementById('serverInput').value.trim().replace(/\\/$/, '');
      if (!url) return;
      state.server = url;
      await api('/launcher/api/server', {
        method: 'POST', headers: {'Content-Type':'application/json'},
        body: JSON.stringify({ server: url })
      });
      await loadGames();
      closeModals();
    }

    async function loadGames() {
      try {
        const [res, sys] = await Promise.all([
          api('/launcher/api/games'),
          api('/launcher/api/system-status').catch(() => null),
        ]);
        state.games = res.games || [];
        state.installed = res.installed || {};
        document.getElementById('onlineDot').classList.remove('offline');
        document.getElementById('serverName').textContent = sys?.hostname || 'GameFin';
        document.getElementById('serverUrlLabel').textContent = state.server;

        const batEl = document.getElementById('tabletBattery');
        if (sys?.battery) {
          batEl.style.display = 'inline-flex';
          batEl.textContent = (sys.battery.charging ? '⚡ ' : '🔋 ') + sys.battery.level + '%' +
            (sys.battery.temperature_c != null ? ' • ' + sys.battery.temperature_c.toFixed(0) + '°C' : '');
        } else {
          batEl.style.display = 'none';
        }
      } catch {
        document.getElementById('onlineDot').classList.add('offline');
      }
      if (state.selectedIndex >= state.games.length) state.selectedIndex = 0;
      renderCarousel();
    }

    function selectIndex(idx) {
      if (!state.games.length) return;
      const clamped = Math.max(0, Math.min(state.games.length - 1, idx));
      if (clamped !== state.selectedIndex) playTone(420, 0.035, 0.04);
      state.selectedIndex = clamped;
      renderCarousel();
    }

    function renderCarousel() {
      const row = document.getElementById('carousel');
      if (!state.games.length) {
        document.getElementById('focusedTitle').textContent = 'Conectá tu servidor GameFin';
        document.getElementById('focusedSub').textContent = 'Tocá el ícono rojo de red o el avatar arriba a la izquierda';
        row.innerHTML = Array.from({ length: 5 }).map(() => '<div class="tile-blank"></div>').join('');
        return;
      }

      const active = state.games[state.selectedIndex];
      const activeInstalled = Boolean(state.installed[String(active.id)]);
      document.getElementById('focusedTitle').textContent = active.title;
      document.getElementById('focusedSub').textContent =
        active.platform + ' • ' + fmtBytes(active.size_bytes) + ' • Saves: ' + (active.save_count || 0);
      document.getElementById('focusedIcon').className = 'cartridge-icon' + (activeInstalled ? '' : ' cloud');
      document.getElementById('primaryActionText').textContent = activeInstalled
        ? 'Jugar (Cloud Sync)'
        : active.game_type === 'external'
        ? 'Vincular .exe local'
        : 'Instalar por LAN';
      document.getElementById('uninstallHint').style.display = activeInstalled ? 'inline-flex' : 'none';
      document.getElementById('depsHint').style.display = activeInstalled ? 'inline-flex' : 'none';
      document.getElementById('streamHint').style.display =
        (state.streaming?.config?.hostIp || state.streaming?.config?.tailscaleIp) ? 'inline-flex' : 'none';

      const bgCover = coverUrlOf(active);
      document.getElementById('ambientBg').style.backgroundImage = bgCover ? \`url("\${bgCover}")\` : 'none';

      const tilesHtml = state.games.map((g, idx) => {
        const isSel = idx === state.selectedIndex;
        const isInst = Boolean(state.installed[String(g.id)]);
        const cover = coverUrlOf(g);
        const isDownloading = state.activeTask && state.activeTask.status === 'running' &&
          state.activeTask.type === 'install' && String(state.activeTask.gameId) === String(g.id);

        return \`
          <div class="tile \${isSel ? 'active' : ''}" data-idx="\${idx}"
               onclick="onTileClick(\${idx})" onmouseenter="if(\${idx}!==state.selectedIndex)selectIndex(\${idx})">
            <div class="tile-inner">
              \${cover ? \`<img src="\${cover}" loading="lazy" alt="" />\` : \`<div class="tile-fallback">\${g.title}</div>\`}
              <span class="tile-pill \${isInst ? 'installed' : ''}">\${isInst ? 'LISTO' : g.game_type.toUpperCase()}</span>
              \${isDownloading ? \`
                <div class="tile-download-bar">
                  <div class="tile-download-track">
                    <div class="tile-download-fill" style="width:\${state.activeTask.percent || 15}%"></div>
                  </div>
                </div>\` : ''}
            </div>
          </div>\`;
      }).join('');

      const blanks = state.games.length < 4
        ? Array.from({ length: 4 - state.games.length }).map(() => '<div class="tile-blank"></div>').join('')
        : '';

      const allCircle = \`
        <div class="tile-all-software" onclick="openModal('libraryModal')" title="Ver todos los juegos">
          <svg width="34" height="34" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="3" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="3" width="7" height="7" rx="1.5"/><rect x="3" y="14" width="7" height="7" rx="1.5"/><rect x="14" y="14" width="7" height="7" rx="1.5"/></svg>
          <span style="font-size:11px;font-weight:700">Todos</span>
        </div>\`;

      row.innerHTML = tilesHtml + blanks + allCircle;

      const activeEl = row.querySelector('.tile.active');
      if (activeEl) activeEl.scrollIntoView({ behavior: 'smooth', inline: 'center', block: 'nearest' });
    }

    function onTileClick(idx) {
      if (idx === state.selectedIndex) activateFocused();
      else selectIndex(idx);
    }

    async function activateFocused() {
      const g = state.games[state.selectedIndex];
      if (!g) return;
      playTone(760, 0.07, 0.06);
      const isInst = Boolean(state.installed[String(g.id)]);
      if (!isInst && g.game_type === 'external') {
        const exePath = prompt(
          'Pegá la ruta del ejecutable local de "' + g.title + '" en esta PC/Bazzite (ej: C:\\\\Juegos\\\\Juego.exe):'
        );
        if (!exePath || !exePath.trim()) return;
        await api('/launcher/api/link-local', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ gameId: g.id, title: g.title, exe: exePath.trim(), savePath: g.save_path_hint || '' }),
        });
        await loadGames();
        return;
      }
      runAction(isInst ? 'play' : 'install', g.id);
    }

    async function uninstallFocused() {
      const g = state.games[state.selectedIndex];
      if (!g || !state.installed[String(g.id)]) return;
      if (!confirm('¿Borrar la copia instalada en esta PC? (Tu respaldo en el servidor/tablet NO se borra)')) return;
      await api('/launcher/api/uninstall/' + g.id, { method: 'DELETE' });
      await loadGames();
    }

    async function runAction(type, gameId) {
      const res = await api('/launcher/api/action', {
        method: 'POST', headers: {'Content-Type':'application/json'},
        body: JSON.stringify({ type, gameId })
      });
      state.activeTask = res.task;
      document.getElementById('taskTitle').textContent =
        (type === 'play' ? '▶ Jugando (Cloud Sync)' : '⬇ Instalando por LAN') + ' — Juego #' + gameId;
      openModal('taskModal');
      pollTask();
    }

    async function pollTask() {
      if (!state.activeTask) return;
      const res = await api('/launcher/api/task/' + state.activeTask.id);
      if (!res.task) return;
      state.activeTask = res.task;
      document.getElementById('taskLog').textContent = (res.task.logs || []).join('\\n') || 'Iniciando...';
      document.getElementById('taskStatus').textContent =
        res.task.status === 'running'
          ? 'En progreso... ' + (res.task.percent ? res.task.percent + '%' : '')
          : (res.task.status === 'done' ? '✓ Completado' : '✖ Error');
      renderCarousel();
      if (res.task.status === 'running') setTimeout(pollTask, 650);
      else await loadGames();
    }

    function renderAllGrid() {
      const q = (document.getElementById('searchInput').value || '').trim().toLowerCase();
      const list = state.games
        .map((g, idx) => ({ g, idx }))
        .filter(({ g }) => !q || g.title.toLowerCase().includes(q) || (g.platform || '').toLowerCase().includes(q));
      document.getElementById('allGrid').innerHTML = list.map(({ g, idx }) => {
        const c = coverUrlOf(g);
        return \`
          <div class="mini-tile" onclick="selectIndex(\${idx});closeModals()">
            \${c ? \`<img src="\${c}" loading="lazy" />\` : \`<div style="aspect-ratio:1/1;display:flex;align-items:center;justify-content:center;padding:10px;text-align:center;font-size:12px">\${g.title}</div>\`}
            <div class="mini-name">\${g.title}</div>
          </div>\`;
      }).join('') || '<p style="color:var(--hyb-muted)">Sin resultados.</p>';
    }

    async function saveEmulator() {
      const platform = document.getElementById('emuPlatform').value.trim();
      const exe = document.getElementById('emuExe').value.trim();
      const args = document.getElementById('emuArgs').value.trim() || '{rom}';
      if (!platform || !exe) return;
      const res = await api('/launcher/api/emulators', {
        method: 'POST', headers: {'Content-Type':'application/json'},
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

    async function openDepsModal() {
      const g = state.games[state.selectedIndex];
      if (!g || !state.installed[String(g.id)]) return;
      openModal('depsModal');
      document.getElementById('depsTitle').textContent = 'Dependencias — ' + g.title;
      document.getElementById('depsSummary').textContent = 'Analizando binarios (.exe/.dll) instalados...';
      document.getElementById('depsList').innerHTML = '';
      document.getElementById('btnFixDeps').style.display = 'none';

      const res = await api('/launcher/api/deps/' + g.id);
      if (res.error) {
        document.getElementById('depsSummary').textContent = 'Error: ' + res.error;
        return;
      }
      const rep = res.report;
      document.getElementById('depsSummary').textContent =
        'Binarios PE analizados: ' + rep.scannedBinariesCount +
        (rep.winePrefix ? ' • Prefijo Bazzite/Wine: ' + rep.winePrefix : ' • Sistema: ' + rep.platform);

      if (!rep.detected.length) {
        document.getElementById('depsList').innerHTML =
          '<div style="padding:12px;border-radius:12px;background:var(--hyb-bg);color:#34d399;font-size:13px">✓ No se detectaron librerías antiguas faltantes (DX9/VC++/PhysX/OpenAL).</div>';
      } else {
        document.getElementById('depsList').innerHTML = rep.detected.map(d => {
          const ok = d.installed;
          const color = d.advisory ? '#fbbf24' : (ok ? '#34d399' : '#f87171');
          const tag = d.advisory ? 'AVISO' : (ok ? 'INSTALADO' : 'FALTA');
          return \`
            <div style="padding:10px 14px;border-radius:12px;background:var(--hyb-bg);border:1px solid var(--hyb-separator);display:flex;justify-content:space-between;align-items:center;gap:10px">
              <div>
                <div style="font-weight:700;font-size:13px;color:var(--hyb-fg)">\${d.name}</div>
                <div style="font-size:11px;color:var(--hyb-muted)">\${d.matchedDlls.join(', ')}\${d.advisory ? ' — ' + d.advisory : ''}</div>
              </div>
              <span style="font-size:11px;font-weight:800;color:\${color};white-space:nowrap">\${tag}</span>
            </div>\`;
        }).join('');
      }

      if (rep.missing.length > 0 || rep.bundledRedists.length > 0) {
        document.getElementById('btnFixDeps').style.display = 'inline-block';
      }
    }

    async function fixFocusedDeps() {
      const g = state.games[state.selectedIndex];
      if (!g) return;
      const res = await api('/launcher/api/deps/' + g.id + '/fix', { method: 'POST' });
      state.activeTask = res.task;
      document.getElementById('taskTitle').textContent = '🛠 Instalando dependencias (DX9 / VC++) — ' + g.title;
      openModal('taskModal');
      pollTask();
    }

    async function loadStreamingStatus() {
      try {
        state.streaming = await api('/launcher/api/streaming/status');
        const cfg = state.streaming.config || {};
        document.getElementById('streamHostIp').value = cfg.hostIp || '';
        document.getElementById('streamRes').value = String(cfg.resolution || '800p');
        document.getElementById('streamFps').value = String(cfg.fps || '60');
        document.getElementById('streamBitrate').value = String(cfg.bitrateKbps || '25000');
        document.getElementById('streamAutoRes').checked = cfg.autoMatchResolution !== false;
        document.getElementById('streamTailscaleIp').value = cfg.tailscaleIp || '';
        document.getElementById('streamRemoteRes').value = String(cfg.remoteResolution || '720p');
        document.getElementById('streamRemoteBitrate').value = String(cfg.remoteBitrateKbps || '10000');
        document.getElementById('streamRemoteCodec').value = String(cfg.remoteCodec || 'hevc');
        document.getElementById('streamWolMac').value = cfg.wolMac || '';
        const ml = state.streaming.moonlight;
        const sun = state.streaming.sunshine;
        document.getElementById('streamStatusBox').innerHTML =
          'Moonlight (Cliente): <strong style="color:' + (ml.installed ? '#34d399' : '#fbbf24') + '">' +
          (ml.installed ? '✓ Instalado (' + ml.mode + ')' : 'No instalado') +
          '</strong> &nbsp;|&nbsp; Sunshine (Host PC): <strong style="color:' + (sun.installed ? '#34d399' : '#fbbf24') + '">' +
          (sun.installed ? '✓ Instalado' : 'No instalado') + '</strong>';
        renderCarousel();
      } catch {}
    }

    async function openStreamModal() {
      openModal('streamModal');
      document.getElementById('streamNotice').textContent = '';
      await loadStreamingStatus();
    }

    async function saveStreamCfg() {
      await api('/launcher/api/streaming/config', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          hostIp: document.getElementById('streamHostIp').value.trim(),
          resolution: document.getElementById('streamRes').value,
          fps: document.getElementById('streamFps').value,
          bitrateKbps: Number(document.getElementById('streamBitrate').value),
          autoMatchResolution: document.getElementById('streamAutoRes').checked,
          tailscaleIp: document.getElementById('streamTailscaleIp').value.trim(),
          remoteResolution: document.getElementById('streamRemoteRes').value,
          remoteBitrateKbps: Number(document.getElementById('streamRemoteBitrate').value),
          remoteCodec: document.getElementById('streamRemoteCodec').value,
          wolMac: document.getElementById('streamWolMac').value.trim(),
        }),
      });
      await loadStreamingStatus();
      document.getElementById('streamNotice').textContent =
        '✓ Guardado (LAN + Tailscale Auto-Switch + WoL). Pulsá [L] en cualquier juego.';
    }

    async function wakeHostPc() {
      const mac = document.getElementById('streamWolMac').value.trim();
      document.getElementById('streamNotice').textContent = '⚡ Enviando Magic Packet (Wake-on-LAN) a tu PC...';
      const res = await api('/launcher/api/streaming/wol', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mac }),
      });
      if (res.error) {
        document.getElementById('streamNotice').textContent = '✖ ' + res.error;
      } else {
        document.getElementById('streamNotice').textContent =
          '⚡ ' + (res.message || 'Paquete Wake-on-LAN enviado. Esperá 15-20s a que encienda la PC.');
      }
    }

    async function runStreamAction(action, appName = 'Desktop') {
      const res = await api('/launcher/api/streaming/stream', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action, appName }),
      });
      if (res.error) {
        document.getElementById('streamNotice').textContent = '✖ ' + res.error;
        return;
      }
      state.activeTask = res.task;
      const modeTag = res.route?.mode === 'tailscale' ? '🌍 Tailscale' : '🏠 LAN';
      document.getElementById('taskTitle').textContent =
        action === 'pair'
          ? '🔗 Emparejando Moonlight (' + modeTag + ')'
          : '📡 Transmitiendo (' + modeTag + ') — ' + appName;
      openModal('taskModal');
      pollTask();
    }

    function streamFocusedGame() {
      const g = state.games[state.selectedIndex];
      if (!g) return;
      runStreamAction('stream', g.title);
    }

    async function syncSunshineApps() {
      const res = await api('/launcher/api/streaming/sync-sunshine', { method: 'POST' });
      if (res.error) {
        document.getElementById('streamNotice').textContent = '✖ ' + res.error;
      } else {
        document.getElementById('streamNotice').textContent =
          '✓ Exportados a Sunshine (' + res.added + ' nuevos, ' + res.updated + ' actualizados). Reiniciá Sunshine en tu PC Host.';
      }
    }

    async function installStreamPkg(tool) {
      const res = await api('/launcher/api/streaming/install', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ tool }),
      });
      state.activeTask = res.task;
      document.getElementById('taskTitle').textContent = '⬇ Instalando ' + tool + '...';
      openModal('taskModal');
      pollTask();
    }

    // Keyboard navigation (Switch 2 style)
    window.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') { closeModals(); return; }
      if (hasOpenModal()) return;
      if (e.key === 'ArrowRight') { e.preventDefault(); selectIndex(state.selectedIndex + 1); }
      else if (e.key === 'ArrowLeft') { e.preventDefault(); selectIndex(state.selectedIndex - 1); }
      else if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); activateFocused(); }
      else if (e.key.toLowerCase() === 'l') { streamFocusedGame(); }
      else if (e.key.toLowerCase() === 'r') { openDepsModal(); }
      else if (e.key.toLowerCase() === 'x' || e.key.toLowerCase() === 'd') { uninstallFocused(); }
      else if (e.key.toLowerCase() === 'y' || e.key.toLowerCase() === 's') { e.preventDefault(); openModal('libraryModal'); }
    });

    // Gamepad API navigation (Xbox / Switch Pro / DualSense)
    let lastPadMove = 0;
    let lastPadBtn = 0;
    function pollGamepad() {
      const pads = navigator.getGamepads ? navigator.getGamepads() : [];
      const pad = Array.from(pads).find(Boolean);
      const badge = document.getElementById('gamepadBadge');
      if (pad) {
        badge.style.display = 'inline';
        const now = Date.now();
        const axisX = pad.axes[0] || 0;
        const dpadLeft = pad.buttons[14]?.pressed;
        const dpadRight = pad.buttons[15]?.pressed;
        if (!hasOpenModal() && now - lastPadMove > 180) {
          if (axisX > 0.5 || dpadRight) { selectIndex(state.selectedIndex + 1); lastPadMove = now; }
          else if (axisX < -0.5 || dpadLeft) { selectIndex(state.selectedIndex - 1); lastPadMove = now; }
        }
        if (now - lastPadBtn > 300) {
          if (pad.buttons[0]?.pressed && !hasOpenModal()) { activateFocused(); lastPadBtn = now; }
          else if (pad.buttons[1]?.pressed && hasOpenModal()) { closeModals(); lastPadBtn = now; }
          else if (pad.buttons[2]?.pressed && !hasOpenModal()) { uninstallFocused(); lastPadBtn = now; }
          else if (pad.buttons[3]?.pressed && !hasOpenModal()) { openModal('libraryModal'); lastPadBtn = now; }
        }
      } else {
        badge.style.display = 'none';
      }
      requestAnimationFrame(pollGamepad);
    }
    requestAnimationFrame(pollGamepad);

    init();
    loadStreamingStatus();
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
    if (url.pathname === '/launcher/api/system-status') {
      const cfg = readJson(CONFIG_PATH, {});
      if (!cfg.server) return json({});
      const r = await fetch(`${cfg.server}/api/system/status`);
      return json(await r.json());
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
    if (url.pathname === '/launcher/api/link-local' && req.method === 'POST') {
      const body = await readBody(req);
      const exe = String(body.exe || '').trim();
      if (!body.gameId || !exe) return json({ error: 'Falta gameId o ruta del ejecutable.' }, 400);
      const reg = readJson(REGISTRY_PATH, {});
      reg[String(body.gameId)] = {
        title: body.title || `Juego #${body.gameId}`,
        dir: path.dirname(exe),
        exe,
        savePath: body.savePath || '',
        external: true,
        updatedAt: new Date().toISOString(),
      };
      writeJson(REGISTRY_PATH, reg);
      return json({ ok: true, entry: reg[String(body.gameId)] });
    }
    if (url.pathname.startsWith('/launcher/api/uninstall/') && req.method === 'DELETE') {
      const id = url.pathname.split('/').pop();
      const reg = readJson(REGISTRY_PATH, {});
      const entry = reg[id];
      if (entry?.dir && !entry.external && fs.existsSync(entry.dir)) {
        fs.rmSync(entry.dir, { recursive: true, force: true });
      }
      delete reg[id];
      writeJson(REGISTRY_PATH, reg);
      return json({ ok: true });
    }
    if (url.pathname.startsWith('/launcher/api/deps/') && req.method === 'GET') {
      const id = url.pathname.split('/').pop();
      const reg = readJson(REGISTRY_PATH, {});
      const entry = reg[id];
      if (!entry?.dir) return json({ error: 'El juego no está instalado localmente todavía.' }, 404);
      const report = analyzeGameDependencies(entry.dir, id);
      return json({ report });
    }
    if (url.pathname.startsWith('/launcher/api/deps/') && url.pathname.endsWith('/fix') && req.method === 'POST') {
      const parts = url.pathname.split('/');
      const id = parts[parts.length - 2];
      const task = runClientTask('deps', id, ['deps', String(id), '--fix']);
      return json({ task });
    }
    if (url.pathname === '/launcher/api/streaming/status') {
      return json(getStreamingStatus());
    }
    if (url.pathname === '/launcher/api/streaming/config' && req.method === 'POST') {
      const body = await readBody(req);
      return json({ ok: true, config: saveStreamingConfig(body) });
    }
    if (url.pathname === '/launcher/api/streaming/sync-sunshine' && req.method === 'POST') {
      const cfg = readJson(CONFIG_PATH, {});
      const reg = readJson(REGISTRY_PATH, {});
      const res = syncGamesToSunshine(reg, CLIENT_SCRIPT, cfg.server || '');
      return json(res);
    }
    if (url.pathname === '/launcher/api/streaming/stream' && req.method === 'POST') {
      const body = await readBody(req);
      const { child, command, route } = await launchMoonlightAuto(body.action || 'stream', body.appName || 'Desktop');
      const modeLabel = route.mode === 'tailscale' ? '🌍 Tailscale (Remoto HEVC/AV1)' : '🏠 Red Local (LAN)';
      const task = attachChildTask(
        'stream',
        body.appName || 'Desktop',
        child,
        `[${modeLabel} -> ${route.targetIp}]\n▶ ${command}`
      );
      return json({ task, route: { mode: route.mode, targetIp: route.targetIp } });
    }
    if (url.pathname === '/launcher/api/streaming/wol' && req.method === 'POST') {
      const body = await readBody(req);
      const streamCfg = loadStreamingConfig();
      const mac = String(body.mac || streamCfg.wolMac || '').trim();
      if (!mac) {
        return json({ error: 'Ingresá la dirección MAC de tu PC Gamer (ej: AA:BB:CC:DD:EE:FF).' }, 400);
      }
      saveStreamingConfig({ wolMac: mac });

      const cfg = readJson(CONFIG_PATH, {});
      if (cfg.server) {
        const r = await fetch(`${cfg.server}/api/wol`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ mac }),
        });
        const data = await r.json();
        return json(data, r.status);
      }

      // Fallback: local UDP Magic Packet when no GameFin server is connected
      const cleanHex = mac.replace(/[:-]/g, '');
      if (!/^[0-9a-fA-F]{12}$/.test(cleanHex)) {
        return json({ error: 'MAC inválida. Usá formato AA:BB:CC:DD:EE:FF.' }, 400);
      }
      const macBytes = Buffer.from(cleanHex, 'hex');
      const packet = Buffer.alloc(6 + 16 * 6);
      packet.fill(0xff, 0, 6);
      for (let i = 0; i < 16; i += 1) macBytes.copy(packet, 6 + i * 6);
      await new Promise((resolve, reject) => {
        const sock = dgram.createSocket('udp4');
        sock.bind(0, () => {
          sock.setBroadcast(true);
          sock.send(packet, 9, '255.255.255.255', (err) => {
            try { sock.close(); } catch {}
            if (err) reject(err);
            else resolve();
          });
        });
      });
      return json({ ok: true, mac: mac.toUpperCase(), message: `Magic Packet local enviado a ${mac.toUpperCase()}.` });
    }
    if (url.pathname === '/launcher/api/streaming/install' && req.method === 'POST') {
      const body = await readBody(req);
      const tool = body.tool === 'sunshine' ? 'sunshine' : 'moonlight';
      const child = installStreamingTool(tool);
      const task = attachChildTask('install-stream', tool, child, `⬇ Instalando ${tool}...`);
      return json({ task });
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
  console.log(`\n🎮 GameFin Duo (Switch 2 PC Launcher) listo en ${url}\n`);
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
