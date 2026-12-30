#!/usr/bin/env node
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import dgram from 'node:dgram';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { analyzeGameDependencies } from '../client/deps-analyzer.mjs';
import {
  detectSaveConflict,
  expandSavePath,
  extractVersionTag,
  fingerprintLocalSave,
  getActiveProfileFromConfig,
  getRegistryPathForActiveProfile,
  isMachineConfigFile,
  listPendingSaves,
  pruneLocalSaveBackups,
  removePendingSave,
} from '../client/save-sync.mjs';
import {
  addShortcutToSteam,
  applySteamLaunchOptions,
  ensureSteamWrapperScript,
} from '../client/steam-shortcuts.mjs';
import { scanAllInstalledStoreGames } from '../client/store-scanner.mjs';
import {
  diagnoseStreamingConnection,
  getStreamingStatus,
  installStreamingTool,
  launchMoonlightAuto,
  loadStreamingConfig,
  optimizeApolloForRtx5070Ti,
  saveStreamingConfig,
  sendRemotePowerCommand,
  syncGamesToSunshine,
  triggerLocalSleepOrShutdown,
} from '../client/streaming.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLIENT_SCRIPT = path.resolve(__dirname, '../client/gamefin-client.mjs');
const LAUNCHER_PORT = Number(process.env.GAMEFIN_LAUNCHER_PORT || 8099);
const LAUNCHER_VERSION = '0.19.3';
const GITHUB_REPO = 'Chace2005/gamefin';

const STATE_DIR = path.join(os.homedir(), '.gamefin');
const EMULATORS_PATH = path.join(STATE_DIR, 'emulators.json');
const CONFIG_PATH = path.join(STATE_DIR, 'launcher-config.json');
const CATALOG_CACHE_PATH = path.join(STATE_DIR, 'catalog-cache.json');

function getActiveRegistryPath() {
  return getRegistryPathForActiveProfile();
}

// Automatically attach active profile X-GameFin-User & optional X-GameFin-Pin to GameFin server fetches
const _origLauncherFetch = globalThis.fetch;
globalThis.fetch = function launcherGameFinFetch(input, init = {}) {
  const urlStr = typeof input === 'string' ? input : (input?.url || '');
  if (urlStr.includes('/api/')) {
    const prof = getActiveProfileFromConfig();
    if (prof.id || prof.lanPin) {
      const hdrs = new Headers(init?.headers || (typeof input !== 'string' ? input?.headers : undefined));
      if (prof.id && !hdrs.has('X-GameFin-User')) hdrs.set('X-GameFin-User', String(prof.id));
      if (prof.lanPin && !hdrs.has('X-GameFin-Pin')) hdrs.set('X-GameFin-Pin', prof.lanPin);
      return _origLauncherFetch(input, { ...init, headers: hdrs });
    }
  }
  return _origLauncherFetch(input, init);
};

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
const taskProcs = new Map();

function findActiveInstallTask(gameId) {
  for (const t of tasks.values()) {
    if (
      t.type === 'install' &&
      String(t.gameId) === String(gameId) &&
      (t.status === 'running' || t.status === 'paused')
    ) {
      return t;
    }
  }
  return null;
}

function runClientTask(type, gameId, argsList) {
  if (type === 'install') {
    const existing = findActiveInstallTask(gameId);
    if (existing) return existing;
  }
  const taskId = `${type}_${gameId}_${Date.now()}`;
  const task = {
    id: taskId,
    type,
    gameId: String(gameId),
    argsList: [...argsList],
    status: 'running',
    logs: [],
    exitCode: null,
    percent: 0,
    downloadedText: '',
    totalText: '',
  };
  tasks.set(taskId, task);

  const child = spawn(process.execPath, [CLIENT_SCRIPT, ...argsList], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  taskProcs.set(taskId, child);

  const pushChunk = (buf) => {
    const lines = buf.toString('utf8').replace(/\r/g, '\n').split('\n').filter(Boolean);
    for (const line of lines) {
      const pctMatch = line.match(/\((\d+(?:\.\d+)?)%\)/);
      if (pctMatch) task.percent = Math.min(100, Math.round(Number(pctMatch[1])));
      const sizeMatch = line.match(/Descargando:\s*([0-9.]+\s*[KMGT]?B)(?:\s*\/\s*([0-9.]+\s*[KMGT]?B))?/i);
      if (sizeMatch) {
        task.downloadedText = sizeMatch[1].trim();
        if (sizeMatch[2]) task.totalText = sizeMatch[2].trim();
      }
      task.logs.push(line);
      if (task.logs.length > 200) task.logs.shift();
    }
  };

  child.stdout.on('data', pushChunk);
  child.stderr.on('data', pushChunk);
  child.on('close', (code) => {
    taskProcs.delete(taskId);
    task.exitCode = code;
    if (task.status === 'cancelled' || task.status === 'paused') return;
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

    /* Double-layer GPU ambient backdrop (true crossfade + subtle parallax) */
    .ambient-bg {
      position: fixed;
      inset: -48px;
      background-position: center;
      background-size: cover;
      filter: blur(40px) saturate(1.25);
      opacity: 0;
      transform: translate3d(var(--bg-px, 0px), 0, 0) scale(1.08);
      transition: opacity 520ms cubic-bezier(.22,1,.36,1), transform 780ms cubic-bezier(.22,1,.36,1);
      pointer-events: none;
      z-index: 0;
      will-change: opacity, transform;
    }
    .ambient-bg.active {
      opacity: 0.30;
      transform: translate3d(var(--bg-px, 0px), 0, 0) scale(1.03);
    }
    html[data-theme="light"] .ambient-bg.active { opacity: 0.14; }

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

    /* Toolbar: Sleek Single-Row Console Bar (Segmented Filter Capsule + Compact Controls) */
    .duo-toolbar {
      display: flex;
      align-items: center;
      justify-content: space-between;
      flex-wrap: nowrap;
      gap: 12px;
      padding: 0 12px 10px;
      overflow-x: auto;
      scrollbar-width: none;
    }
    .duo-toolbar::-webkit-scrollbar { display: none; }
    .duo-segmented {
      display: inline-flex;
      align-items: center;
      gap: 3px;
      padding: 4px;
      border-radius: 999px;
      background: rgba(255, 255, 255, 0.06);
      border: 1px solid rgba(255, 255, 255, 0.09);
      backdrop-filter: blur(12px);
      flex-shrink: 0;
    }
    html[data-theme="light"] .duo-segmented {
      background: rgba(0, 0, 0, 0.05);
      border-color: rgba(0, 0, 0, 0.08);
    }
    .duo-segmented .tb-pill {
      border: 0;
      background: transparent;
      min-height: 36px;
      padding: 6px 14px;
      color: var(--hyb-muted);
    }
    .duo-segmented .tb-pill:hover {
      color: var(--hyb-fg);
      background: rgba(255, 255, 255, 0.07);
    }
    .duo-segmented .tb-pill.active {
      background: rgba(76, 201, 243, 0.22);
      color: var(--hyb-fg);
      box-shadow: 0 2px 10px rgba(76, 201, 243, 0.22);
    }
    .duo-toolbar-group {
      display: inline-flex;
      align-items: center;
      flex-wrap: nowrap;
      gap: 8px;
      flex-shrink: 0;
    }
    .tb-pill, .tb-select {
      min-height: 38px;
      padding: 7px 14px;
      border-radius: 999px;
      border: 1px solid rgba(255, 255, 255, 0.11);
      background: rgba(255, 255, 255, 0.06);
      color: var(--hyb-fg);
      font-size: 13px;
      font-weight: 600;
      cursor: pointer;
      white-space: nowrap;
      backdrop-filter: blur(10px);
      transition: transform 140ms cubic-bezier(.22,1,.36,1), background 160ms ease, border-color 160ms ease, color 160ms ease;
    }
    .tb-pill:hover, .tb-select:hover { border-color: var(--hyb-cyan); background: rgba(76, 201, 243, 0.14); }
    .tb-pill:active { transform: scale(0.94); }
    .tb-pill.active {
      background: rgba(76, 201, 243, 0.24);
      border-color: var(--hyb-cyan);
      color: var(--hyb-cyan);
      box-shadow: 0 3px 12px rgba(76, 201, 243, 0.18);
    }
    .tb-select option { background: #14171f; color: #fff; }

    /* Smooth Title/Subtitle Glide Animation on Cover Switch */
    @keyframes meta-slide-in {
      from { opacity: 0; transform: translateY(8px); }
      to   { opacity: 1; transform: translateY(0); }
    }
    .focused-meta.animate-in .focused-title,
    .focused-meta.animate-in .focused-sub {
      animation: meta-slide-in 260ms cubic-bezier(.22,1,.36,1) both;
    }

    /* Game Tile — Default 2:3 vertical poster (SteamGridDB 600x900) with Smooth Elastic Cover Animation */
    .tile {
      position: relative;
      width: clamp(156px, 21vh, 224px);
      height: clamp(234px, 31.5vh, 336px);
      border-radius: 20px;
      cursor: pointer;
      flex-shrink: 0;
      transform: scale(0.92);
      opacity: 0.78;
      filter: brightness(0.86);
      transition:
        transform 320ms cubic-bezier(.22,1,.36,1),
        opacity 260ms ease,
        filter 260ms ease,
        width 260ms cubic-bezier(.22,1,.36,1),
        height 260ms cubic-bezier(.22,1,.36,1);
      will-change: transform, opacity;
    }
    .carousel.ratio-square .tile {
      width: clamp(188px, 24.5vh, 258px);
      height: clamp(188px, 24.5vh, 258px);
    }
    .carousel.ratio-wide .tile {
      width: clamp(250px, 34.5vh, 345px);
      height: clamp(142px, 19.5vh, 196px);
    }
    .tile:active { transform: scale(0.96); }
    .tile.active {
      transform: translateY(-10px) scale(1.06);
      opacity: 1;
      filter: brightness(1.03);
      z-index: 4;
    }
    .carousel.reordering .tile:not(.dragging) {
      opacity: 0.92;
      filter: brightness(0.95);
    }
    .tile.dragging {
      transform: translateY(-18px) scale(1.09) rotate(1.6deg) !important;
      opacity: 0.96 !important;
      z-index: 20 !important;
      filter: brightness(1.08) drop-shadow(0 24px 36px rgba(6, 182, 212, 0.45)) !important;
    }
    .tile.dragging .tile-inner {
      outline: 3px dashed var(--hyb-cyan);
      outline-offset: -3px;
    }
    @keyframes tile-settle {
      0%   { transform: translateY(-14px) scale(1.08); }
      60%  { transform: translateY(-6px) scale(1.03); }
      100% { transform: translateY(-10px) scale(1.06); }
    }
    .tile.just-moved {
      animation: tile-settle 320ms cubic-bezier(.22,1,.36,1);
    }
    .tile-pill.other-pc {
      background: rgba(99, 102, 241, 0.88);
      border-color: rgba(199, 210, 254, 0.5);
    }
    .tile-pill.downloading {
      background: rgba(14, 165, 233, 0.92);
      border-color: rgba(186, 230, 253, 0.6);
    }
    .dl-banner {
      margin: 6px 14px 0;
      padding: 12px 16px;
      border-radius: 16px;
      background: rgba(15, 23, 42, 0.86);
      border: 1px solid rgba(56, 189, 248, 0.45);
      backdrop-filter: blur(14px);
      display: none;
      flex-direction: column;
      gap: 10px;
    }
    .dl-banner.visible { display: flex; }
    .dl-banner-top {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      flex-wrap: wrap;
    }
    .dl-progress-track {
      width: 100%;
      height: 10px;
      border-radius: 999px;
      background: rgba(255, 255, 255, 0.12);
      overflow: hidden;
    }
    .dl-progress-fill {
      height: 100%;
      border-radius: 999px;
      background: linear-gradient(90deg, #06b6d4, #3b82f6, #a855f7);
      transition: width 280ms cubic-bezier(.22,1,.36,1);
    }
    .dl-banner-details {
      display: none;
      flex-direction: column;
      gap: 8px;
      padding-top: 8px;
      border-top: 1px solid rgba(255, 255, 255, 0.1);
      font-size: 13px;
      color: var(--hyb-muted);
    }
    .dl-banner.expanded .dl-banner-details { display: flex; }

    /* Iridescent Duo/Switch 2 Conic Ring */
    .tile.active::before {
      content: "";
      position: absolute;
      inset: -7px;
      border-radius: 26px;
      background: conic-gradient(from 0deg, var(--hyb-ring-stops));
      animation: duo-spin 3.4s linear infinite;
      z-index: -2;
      filter: drop-shadow(0 0 16px rgba(76, 201, 243, 0.42));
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
      from { filter: hue-rotate(0deg) drop-shadow(0 0 16px rgba(76,201,243,.42)); }
      to   { filter: hue-rotate(360deg) drop-shadow(0 0 16px rgba(76,201,243,.42)); }
    }

    /* Diagonal glossy sheen sweep across active cover */
    @keyframes tile-sheen {
      0%   { transform: translateX(-140%) skewX(-22deg); opacity: 0; }
      25%  { opacity: 0.45; }
      100% { transform: translateX(220%) skewX(-22deg); opacity: 0; }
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
      box-shadow: 0 12px 30px rgba(0, 0, 0, 0.38);
      transition: box-shadow 320ms cubic-bezier(.22,1,.36,1);
    }
    .tile.active .tile-inner {
      box-shadow: 0 22px 48px rgba(0, 0, 0, 0.62);
    }
    .tile.active .tile-inner::after {
      content: "";
      position: absolute;
      inset: 0;
      width: 55%;
      background: linear-gradient(90deg, transparent, rgba(255,255,255,0.38), transparent);
      pointer-events: none;
      animation: tile-sheen 680ms cubic-bezier(.22,1,.36,1) 1 forwards;
    }
    .tile-inner img {
      width: 100%;
      height: 100%;
      object-fit: cover;
      display: block;
      transition: transform 420ms cubic-bezier(.22,1,.36,1);
    }
    .tile.active .tile-inner img {
      transform: scale(1.04);
    }
    .tile-fallback {
      padding: 18px;
      text-align: center;
      font-weight: 700;
      font-size: 16px;
      color: var(--hyb-fg);
      line-height: 1.3;
    }

    /* Clean glass status badge on tiles */
    .tile-pill {
      position: absolute;
      top: 10px;
      right: 10px;
      padding: 5px 11px;
      border-radius: 999px;
      font-size: 11px;
      font-weight: 700;
      background: rgba(10, 14, 24, 0.72);
      backdrop-filter: blur(8px);
      color: #fff;
      border: 1px solid rgba(255, 255, 255, 0.25);
      letter-spacing: .03em;
    }
    .tile-pill.installed {
      background: rgba(16, 185, 129, 0.88);
      color: #022c22;
      border-color: rgba(167, 243, 208, 0.65);
    }
    .tile-update-badge {
      position: absolute;
      top: 10px;
      left: 10px;
      padding: 4px 9px;
      border-radius: 999px;
      font-size: 11px;
      font-weight: 800;
      background: linear-gradient(135deg, #f59e0b, #10b981);
      color: #022c22;
      border: 1px solid rgba(255, 255, 255, 0.55);
      box-shadow: 0 4px 12px rgba(0, 0, 0, 0.35);
      letter-spacing: .02em;
    }
    .gp-focus {
      outline: 3px solid var(--hyb-cyan) !important;
      outline-offset: 2px;
      box-shadow: 0 0 0 4px rgba(0, 164, 220, 0.28) !important;
      border-radius: 10px;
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

    /* Switch 2 Circular Bottom Action Dock (Touch-Friendly) */
    .dock-wrap {
      display: flex;
      flex-direction: column;
      align-items: center;
      gap: 8px;
      margin: 0.6vh 0 1.4vh;
    }
    .dock {
      display: flex;
      align-items: center;
      justify-content: center;
      gap: clamp(14px, 2.2vw, 28px);
      padding: 12px 26px;
      border-radius: 999px;
      background: color-mix(in srgb, var(--hyb-dock) 72%, transparent);
      border: 1px solid rgba(255, 255, 255, 0.08);
      backdrop-filter: blur(14px);
    }
    .dock-btn {
      width: clamp(56px, 7.6vh, 72px);
      height: clamp(56px, 7.6vh, 72px);
      border-radius: 50%;
      border: 0;
      background: var(--hyb-dock);
      display: flex;
      align-items: center;
      justify-content: center;
      cursor: pointer;
      position: relative;
      transition: transform 180ms cubic-bezier(.22,1,.36,1), box-shadow 180ms ease;
      box-shadow: 0 6px 18px rgba(0, 0, 0, 0.32);
    }
    .dock-btn:hover, .dock-btn:focus-visible {
      transform: translateY(-5px) scale(1.1);
      outline: 3px solid var(--hyb-cyan);
      outline-offset: 3px;
    }
    .dock-btn:active { transform: scale(0.93); }
    .dock-btn svg { width: 29px; height: 29px; }
    .dock-label {
      font-size: 13.5px;
      font-weight: 600;
      color: var(--hyb-cyan);
      min-height: 19px;
    }

    /* Touch-Friendly Footer Bar with Pill Buttons */
    .footer {
      border-top: 1px solid rgba(255, 255, 255, 0.1);
      padding-top: 1.4vh;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      font-size: 14.5px;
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
      gap: 10px;
      flex-wrap: wrap;
    }
    .hint {
      display: inline-flex;
      align-items: center;
      gap: 9px;
      min-height: 44px;
      padding: 8px 18px;
      border-radius: 999px;
      background: rgba(255, 255, 255, 0.08);
      border: 1px solid rgba(255, 255, 255, 0.13);
      font-weight: 600;
      cursor: pointer;
      transition: transform 140ms cubic-bezier(.22,1,.36,1), background 160ms ease, border-color 160ms ease, color 160ms ease;
    }
    .hint:hover {
      background: rgba(76, 201, 243, 0.18);
      border-color: var(--hyb-cyan);
      color: var(--hyb-cyan);
    }
    .hint:active { transform: scale(0.95); }
    .footer-actions .hint:first-child {
      background: linear-gradient(135deg, #06b6d4, #3b82f6);
      border-color: rgba(186, 230, 253, 0.45);
      color: #fff;
      box-shadow: 0 6px 20px rgba(6, 182, 212, 0.28);
    }
    .footer-actions .hint:first-child:hover {
      color: #fff;
      filter: brightness(1.08);
    }
    .btn-glyph {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      min-width: 26px;
      height: 26px;
      padding: 0 7px;
      border-radius: 999px;
      background: var(--hyb-fg);
      color: var(--hyb-bg);
      font-size: 12.5px;
      font-weight: 800;
    }

    /* Switch 2 Modal Sheets (Server, Emulators, All Games, Activity) */
    .modal-backdrop {
      position: fixed;
      inset: 0;
      background: var(--hyb-overlay);
      backdrop-filter: blur(10px);
      z-index: 50;
      display: none;
      align-items: center;
      justify-content: center;
      padding: 20px;
    }
    .modal-backdrop.open { display: flex; }
    .modal {
      width: min(780px, 95vw);
      max-height: 86vh;
      background: var(--hyb-dialog);
      border: 1px solid var(--hyb-separator);
      border-radius: 24px;
      box-shadow: 0 24px 64px rgba(0, 0, 0, 0.55);
      display: flex;
      flex-direction: column;
      overflow: hidden;
      animation: duo-modal-in 220ms cubic-bezier(.22,1,.36,1);
    }
    @keyframes duo-modal-in {
      from { opacity: 0; transform: translateY(12px) scale(0.96); }
      to   { opacity: 1; transform: translateY(0) scale(1); }
    }
    .modal-header {
      padding: 18px 24px;
      border-bottom: 1px solid var(--hyb-separator);
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
    }
    .modal-header h2 { margin: 0; font-size: 19px; color: var(--hyb-fg); }
    .modal-body {
      padding: 20px 24px;
      overflow-y: auto;
      display: flex;
      flex-direction: column;
      gap: 14px;
    }
    .field-row { display: flex; gap: 10px; flex-wrap: wrap; align-items: center; }
    input[type="text"], input[type="url"] {
      flex: 1;
      min-width: 180px;
      min-height: 46px;
      padding: 11px 16px;
      border-radius: 14px;
      border: 1px solid var(--hyb-separator);
      background: var(--hyb-bg);
      color: var(--hyb-fg);
      font-size: 15px;
    }
    .action-btn {
      min-height: 46px;
      padding: 11px 20px;
      border-radius: 14px;
      border: 0;
      font-size: 14.5px;
      font-weight: 700;
      cursor: pointer;
      background: var(--hyb-cyan);
      color: #0b1220;
      transition: transform 140ms cubic-bezier(.22,1,.36,1), filter 150ms ease;
    }
    .action-btn:hover { filter: brightness(1.08); }
    .action-btn:active { transform: scale(0.95); }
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
  <div id="ambientBgA" class="ambient-bg active"></div>
  <div id="ambientBgB" class="ambient-bg"></div>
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
        <button id="profileBadgeBtn" class="tb-pill" onclick="openProfileModal()" title="Cambiar de perfil (saves, juegos externos y Google Drive separados)">👤 Perfil</button>
        <button id="pendingSyncBtn" class="tb-pill" style="display:none;background:rgba(245,158,11,0.22);border-color:rgba(245,158,11,0.55);color:#fde68a;font-weight:700" onclick="flushPendingSaves(true)" title="Partidas guardadas offline esperando subir a la nube">☁ 0 pendientes</button>
        <button id="updateBadgeBtn" class="tb-pill" style="display:none;background:linear-gradient(135deg,#059669,#00a4dc);color:#fff;font-weight:700" onclick="openModal('serverModal')" title="Nueva actualización de GameFin Duo disponible">⬆ Actualizar</button>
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
      <div class="duo-toolbar">
        <div class="duo-segmented" id="filterPills">
          <button class="tb-pill active" data-filter="all" onclick="setHomeFilter('all')">Todos</button>
          <button class="tb-pill" data-filter="installed" onclick="setHomeFilter('installed')">💻 Acá</button>
          <button class="tb-pill" data-filter="otherpc" onclick="setHomeFilter('otherpc')">🖥️ Otra PC</button>
          <button class="tb-pill" data-filter="cloud" onclick="setHomeFilter('cloud')">☁ Nube</button>
          <button class="tb-pill" data-filter="playing" onclick="setHomeFilter('playing')">🎮 Jugando</button>
        </div>
        <div class="duo-toolbar-group">
          <select id="sortSelect" class="tb-select" onchange="setHomeSort(this.value)" title="Ordenar biblioteca">
            <option value="manual">⇅ Manual</option>
            <option value="title">⇅ A-Z</option>
            <option value="installed">⇅ Instalados</option>
            <option value="recent">⇅ Recientes</option>
            <option value="playtime">⇅ Más jugados</option>
            <option value="platform">⇅ Plataforma</option>
          </select>
          <button id="btnRatioCycle" class="tb-pill" onclick="cycleTileRatio()" title="Cambiar forma de carátula (2:3 / 1:1 / 16:9)">▯ 2:3</button>
          <button id="btnReorderMode" class="tb-pill" onclick="toggleTouchReorderMode()" title="Ordenar manualmente arrastrando">✋ Ordenar</button>
          <button id="btnMoveLeft" class="tb-pill" style="display:none" onclick="moveFocusedGame(-1)" title="Mover a la izquierda">◀</button>
          <button id="btnMoveRight" class="tb-pill" style="display:none" onclick="moveFocusedGame(1)" title="Mover a la derecha">▶</button>
        </div>
      </div>

      <div class="focused-meta">
        <span id="focusedIcon" class="cartridge-icon"></span>
        <span id="focusedTitle" class="focused-title">Cargando biblioteca...</span>
        <span id="focusedSub" class="focused-sub" style="cursor:pointer" title="Clic o tecla C para etiquetar colección (Jugando / Terminado / Pendiente / Retro)" onclick="cycleFocusedCollection()"></span>
      </div>

      <div id="carouselWrap" class="carousel-wrap">
        <div id="carousel" class="carousel"></div>
      </div>

      <!-- Expandable live download progress bar (% + optional size & pause/cancel) -->
      <div id="dlBanner" class="dl-banner">
        <div class="dl-banner-top">
          <div style="display:flex;align-items:center;gap:10px;min-width:0">
            <strong id="dlBannerTitle" style="font-size:13px;color:var(--hyb-cyan)">⬇ Descargando...</strong>
            <span id="dlBannerPct" style="font-size:13px;font-weight:700;color:#fff">0%</span>
          </div>
          <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap">
            <button id="dlExpandBtn" class="tb-pill" onclick="toggleDlBannerExpand()">▼ Ver tamaño</button>
            <button id="dlPauseBtn" class="tb-pill" onclick="togglePauseDownload()">⏸ Pausar</button>
            <button class="tb-pill" style="border-color:rgba(239,68,68,.5);color:#fca5a5" onclick="cancelActiveDownload()">✖ Cancelar</button>
          </div>
        </div>
        <div class="dl-progress-track">
          <div id="dlBannerFill" class="dl-progress-fill" style="width:0%"></div>
        </div>
        <div class="dl-banner-details">
          <div style="display:flex;justify-content:space-between;gap:10px;flex-wrap:wrap">
            <span id="dlBannerSize">Tamaño: calculando...</span>
            <button class="tb-pill" onclick="openModal('taskModal')">Ver consola completa</button>
          </div>
          <div id="dlBannerLastLog" style="font-family:monospace;font-size:11px;color:#94a3b8;white-space:nowrap;overflow:hidden;text-overflow:ellipsis"></div>
        </div>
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
        <button class="dock-btn" onmouseenter="setDockLabel('Detectar juegos Steam / Epic / Xbox')" onclick="openStoreScan()" title="Detectar juegos Steam / Epic / Xbox">
          <svg viewBox="0 0 24 24" fill="none" stroke="var(--hyb-icon-orange)" stroke-width="2.2"><circle cx="11" cy="11" r="7"/><path d="M21 21l-4.35-4.35"/><path d="M8 11h6M11 8v6"/></svg>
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
        <span class="hint" onclick="openGameOptions(state.selectedIndex)" title="Clic derecho en cualquier juego o tecla O">
          <span class="btn-glyph">⋮</span>
          <span>Opciones / SteamGrid</span>
        </span>
        <span id="streamHint" class="hint" style="display:none" onclick="streamFocusedGame()">
          <span class="btn-glyph" style="background:#32acb3;color:#042f2e">L</span>
          <span id="streamHintLabel">Stream PC (Moonlight)</span>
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
      </div>
    </div>
  </div>

  <!-- Apollo / Sunshine / Moonlight Remote Play Modal -->
  <div id="streamModal" class="modal-backdrop" onclick="if(event.target===this)closeModals()">
    <div class="modal">
      <div class="modal-header">
        <h2>📡 Remote Play — LAN + Tailscale (Apollo / Moonlight)</h2>
        <button class="action-btn sec" onclick="closeModals()">Cerrar</button>
      </div>
      <div class="modal-body">
        <div id="streamStatusBox" style="font-size:13px;color:var(--hyb-muted);padding:10px 14px;border-radius:12px;background:var(--hyb-bg);border:1px solid var(--hyb-separator)">
          Detectando Moonlight y Apollo / Sunshine...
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
            <option value="av1">AV1 (RTX 40/50 / RX 7000+)</option>
            <option value="h264">H.264 (Compatibilidad)</option>
          </select>
        </div>
        <div style="font-size:12px;color:var(--hyb-muted)">
          Si estás en casa usa LAN (alta calidad). Si salís fuera, cambia solo a Tailscale con compresión HEVC/AV1 y audio estéreo.
        </div>

        <div class="field-row">
          <input id="streamWolMac" type="text" placeholder="MAC de la PC Gamer para encenderla a distancia (ej: AA:BB:CC:DD:EE:FF)" />
          <button class="action-btn sec" onclick="wakeHostPc()">⚡ Encender PC (WoL)</button>
        </div>

        <div class="field-row">
          <input id="streamPowerPin" type="text" placeholder="PIN de energía remota (ej: 1234 — el mismo en PC Host y Bazzite)" />
          <button class="action-btn sec" onclick="sleepHostPc()">🌙 Suspender PC</button>
          <button class="action-btn sec" onclick="diagnoseStreamNet()">📶 Diagnosticar Red / Tailscale</button>
        </div>
        <div id="streamDiagBox" style="display:none;font-size:12px;padding:10px 14px;border-radius:12px;background:var(--hyb-bg);border:1px solid var(--hyb-cyan);color:var(--hyb-text)"></div>

        <label style="display:flex;align-items:center;gap:10px;font-size:13px;color:var(--hyb-text);cursor:pointer">
          <input id="streamAutoRes" type="checkbox" checked style="width:16px;height:16px;accent-color:#32acb3" />
          <span>Ajustar automáticamente la resolución del monitor (en Apollo se usa Pantalla Virtual SudoVDA nativa)</span>
        </label>
        <label style="display:flex;align-items:center;gap:10px;font-size:13px;color:var(--hyb-text);cursor:pointer">
          <input id="streamAutoSleep" type="checkbox" style="width:16px;height:16px;accent-color:#32acb3" />
          <span>Suspender automáticamente la PC Gamer al cerrar Moonlight (ahorra electricidad jugando fuera de casa)</span>
        </label>

        <div class="field-row">
          <button class="action-btn" onclick="saveStreamCfg()">Guardar ajustes</button>
          <button class="action-btn sec" onclick="runStreamAction('pair')">🔗 Emparejar PC (PIN)</button>
          <button class="action-btn sec" onclick="runStreamAction('stream', 'Desktop')">🖥 Transmitir Escritorio</button>
        </div>

        <div style="border-top:1px solid var(--hyb-separator);padding-top:12px;display:flex;flex-direction:column;gap:8px">
          <strong style="font-size:13px;color:var(--hyb-fg)">Instalación y Optimización 1-clic (PC Host Windows + Bazzite)</strong>
          <div class="field-row">
            <button id="btnInstallApollo" class="action-btn" onclick="installStreamPkg('apollo')">⬇ Instalar Apollo (PC Host)</button>
            <button id="btnOptimizeApollo" class="action-btn" style="background:linear-gradient(135deg,#10b981,#06b6d4)" onclick="optimizeApolloRtx()">⚡ Configurar Apollo (RTX 5070 Ti)</button>
            <button class="action-btn sec" onclick="syncSunshineApps()">📤 Exportar juegos a Apollo / Sunshine</button>
            <button id="btnInstallMoonlight" class="action-btn sec" onclick="installStreamPkg('moonlight')">⬇ Instalar Moonlight</button>
            <button id="btnInstallSunshine" class="action-btn sec" onclick="installStreamPkg('sunshine')">⬇ Instalar Sunshine</button>
          </div>
          <div id="streamNotice" style="font-size:12px;color:#34d399"></div>
        </div>
      </div>
    </div>
  </div>

  <!-- Save Conflict Resolution Modal (Offline Protection) -->
  <div id="conflictModal" class="modal-backdrop" onclick="if(event.target===this)closeModals()">
    <div class="modal">
      <div class="modal-header">
        <h2>🛡 Conflicto de Partida Guardada (Modo Offline)</h2>
        <button class="action-btn sec" onclick="closeModals()">Cancelar</button>
      </div>
      <div class="modal-body">
        <div id="conflictDesc" style="font-size:13px;color:var(--hyb-text)">
          Detectamos cambios tanto en esta PC/Bazzite como en el servidor/Google Drive. Elegí qué partida querés usar (siempre guardamos un respaldo local antes):
        </div>
        <div id="conflictCompare" style="display:grid;grid-template-columns:1fr 1fr;gap:12px"></div>
        <div class="field-row">
          <button class="action-btn" onclick="resolveConflictPlay('cloud')">📥 Usar partida de la Nube / Drive</button>
          <button class="action-btn sec" onclick="resolveConflictPlay('local')">💾 Conservar partida Local y subirla</button>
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
        <h2>Servidor GameFin e Integración Steam</h2>
        <button class="action-btn sec" onclick="closeModals()">Cerrar</button>
      </div>
      <div class="modal-body">
        <div style="font-size:12px;color:var(--hyb-muted)">🏠 Servidor en Red Local (Wi-Fi de casa)</div>
        <div class="field-row">
          <input id="serverInput" type="url" placeholder="http://192.168.1.50:8097" />
          <button class="action-btn sec" onclick="discoverLan()">📡 Buscar en LAN</button>
        </div>
        <div style="font-size:12px;color:var(--hyb-muted);margin-top:4px">🌍 Servidor por Tailscale (fuera de casa — cambia automático si no hay LAN)</div>
        <div class="field-row">
          <input id="serverTailscaleInput" type="url" placeholder="http://100.x.y.z:8097" />
          <button class="action-btn" onclick="connectServer()">Guardar y Conectar</button>
        </div>
        <div id="lanStatusMsg" style="font-size:13px;color:var(--hyb-muted)"></div>
        <div style="border-top:1px solid var(--hyb-separator);padding-top:12px;display:flex;flex-direction:column;gap:8px">
          <strong style="font-size:13px;color:var(--hyb-fg)">📁 Carpeta predeterminada de instalación</strong>
          <div class="field-row">
            <input id="defaultInstallDirInput" type="text" placeholder="Ej: D:\Juegos o /run/media/deck/SD/GameFinGames" />
            <button class="action-btn sec" onclick="browseDefaultInstallDir()">📂 Elegir...</button>
            <button class="action-btn" onclick="saveDefaultInstallDir()">💾 Guardar</button>
          </div>
          <div id="defaultInstallDirMsg" style="font-size:12px;color:#34d399"></div>
        </div>
        <div style="border-top:1px solid var(--hyb-separator);padding-top:12px;display:flex;flex-direction:column;gap:8px">
          <strong style="font-size:13px;color:var(--hyb-fg)">🔄 Actualizador automático (Windows / Bazzite)</strong>
          <div id="launcherUpdateStatus" style="font-size:12px;color:var(--hyb-muted)">Versión instalada: v${LAUNCHER_VERSION}</div>
          <div class="field-row" style="flex-wrap:wrap">
            <button id="btnCheckLauncherUpdate" class="action-btn sec" onclick="checkLauncherUpdate(false)">🔍 Buscar actualización</button>
            <button id="btnApplyLauncherUpdate" class="action-btn" style="display:none;background:linear-gradient(135deg,#059669,#00a4dc)" onclick="applyLauncherUpdate()">⬇ Descargar y actualizar ahora</button>
          </div>
        </div>
        <div style="border-top:1px solid var(--hyb-separator);padding-top:12px;display:flex;flex-direction:column;gap:8px">
          <strong style="font-size:13px;color:var(--hyb-fg)">🧹 Mantenimiento y Seguridad LAN</strong>
          <div class="field-row" style="flex-wrap:wrap">
            <input id="serverPinInput" type="password" placeholder="PIN del servidor (opcional, si activaste PIN en la tablet)" style="max-width:340px" />
            <button class="action-btn sec" onclick="saveServerPin()">🔑 Guardar PIN</button>
            <button class="action-btn sec" onclick="cleanOrphanPartFiles()">🧹 Limpiar temporales (.part)</button>
          </div>
          <div id="maintMsg" style="font-size:12px;color:#34d399"></div>
        </div>
        <div style="border-top:1px solid var(--hyb-separator);padding-top:12px;display:flex;flex-direction:column;gap:8px">
          <strong style="font-size:13px;color:var(--hyb-fg)">🎮 Steam Gaming Mode (Bazzite / SteamOS)</strong>
          <div class="field-row" style="flex-wrap:wrap">
            <button class="action-btn sec" onclick="addGameFinToSteam()">🎮 Añadir GameFin Duo a Steam (1-clic)</button>
            <button class="action-btn" onclick="syncAllSteamLaunchOptions()">⚡ Activar Cloud Sync automático en juegos de Steam</button>
          </div>
          <div id="steamShortcutMsg" style="font-size:12px;color:#34d399;white-space:pre-line"></div>
        </div>
      </div>
    </div>
  </div>

  <!-- Steam / Epic / Microsoft Store + Standalone Local Game Modal -->
  <div id="storeScanModal" class="modal-backdrop" onclick="if(event.target===this)closeModals()">
    <div class="modal" style="width:min(860px,94vw)">
      <div class="modal-header">
        <h2>🔍 Agregar Juegos (Independientes / Steam / Epic / Xbox)</h2>
        <button class="action-btn sec" onclick="closeModals()">Cerrar</button>
      </div>
      <div class="modal-body">
        <div style="padding:12px;border-radius:12px;background:rgba(0,164,220,0.08);border:1px solid rgba(0,164,220,0.28);display:flex;flex-direction:column;gap:8px">
          <strong style="font-size:13px;color:var(--hyb-cyan)">📁 Agregar juego independiente (carpeta local / portable)</strong>
          <div class="field-row">
            <input id="indieFolderInput" type="text" placeholder="Elegí la carpeta del juego (detecta el .exe automáticamente)..." onkeydown="if(event.key==='Enter'){event.preventDefault();inspectIndieFolder(this.value);}" />
            <button class="action-btn sec" onclick="pickIndieGameFolder()">📂 Elegir carpeta...</button>
            <button class="action-btn sec" onclick="inspectIndieFolder(document.getElementById('indieFolderInput').value)">🔎 Detectar .exe</button>
          </div>
          <div id="indieDetectedBox" style="display:none;flex-direction:column;gap:8px;padding-top:6px;border-top:1px solid var(--hyb-separator)">
            <div class="field-row" style="flex-wrap:wrap">
              <input id="indieTitleInput" type="text" placeholder="Nombre del juego" style="min-width:200px" />
              <select id="indieExeSelect" class="tb-select" style="flex:1;min-width:220px;border-radius:10px;padding:10px"></select>
              <button class="action-btn" style="background:linear-gradient(135deg,#059669,#00a4dc)" onclick="addIndieGameFromFolder()">➕ Añadir a GameFin</button>
            </div>
          </div>
          <div id="indieAddMsg" style="font-size:12px;color:#34d399;white-space:pre-line"></div>
        </div>

        <div style="border-top:1px solid var(--hyb-separator);padding-top:10px;display:flex;flex-direction:column;gap:8px">
          <div id="storeScanSummary" style="font-size:13px;color:var(--hyb-muted)">Buscando juegos instalados...</div>
          <div class="field-row">
            <button class="action-btn sec" onclick="toggleAllStoreGames(true)">Marcar todos</button>
            <button class="action-btn sec" onclick="toggleAllStoreGames(false)">Desmarcar</button>
            <label style="font-size:13px;display:flex;gap:6px;align-items:center"><input id="storeSyncSunshine" type="checkbox" checked /> Exportar también a Sunshine (Moonlight)</label>
          </div>
          <div id="storeScanList" style="display:flex;flex-direction:column;gap:6px;max-height:38vh;overflow:auto"></div>
          <div class="field-row">
            <button class="action-btn" onclick="importStoreGames()">⬆ Importar seleccionados a GameFin (Saves + Moonlight)</button>
          </div>
          <div id="storeScanMsg" style="font-size:12px;color:#34d399;white-space:pre-line"></div>
        </div>
      </div>
    </div>
  </div>

  <!-- All Games / Search & Collections Modal -->
  <div id="libraryModal" class="modal-backdrop" onclick="if(event.target===this)closeModals()">
    <div class="modal" style="width:min(960px,94vw)">
      <div class="modal-header">
        <h2>Todos los Juegos y Colecciones</h2>
        <button class="action-btn sec" onclick="closeModals()">Cerrar</button>
      </div>
      <div class="modal-body">
        <div class="field-row">
          <button class="action-btn sec" onclick="setCollectionFilter('all')">Todos</button>
          <button class="action-btn sec" onclick="setCollectionFilter('recent')">⏱ Seguir Jugando</button>
          <button class="action-btn sec" onclick="setCollectionFilter('playing')">🎮 Jugando</button>
          <button class="action-btn sec" onclick="setCollectionFilter('completed')">✅ Terminados</button>
          <button class="action-btn sec" onclick="setCollectionFilter('retro')">👾 Retro</button>
        </div>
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
        <div style="display:flex;gap:8px;align-items:center">
          <button id="taskPauseBtn" class="action-btn sec" style="display:none" onclick="togglePauseDownload()">⏸ Pausar</button>
          <button id="taskCancelBtn" class="action-btn sec" style="display:none;color:#fca5a5" onclick="cancelActiveDownload()">✖ Cancelar</button>
          <button class="action-btn sec" onclick="closeModals()">Cerrar</button>
        </div>
      </div>
      <div class="modal-body">
        <div style="display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap">
          <div id="taskStatus" style="font-size:13px;color:var(--hyb-cyan);font-weight:600">Sin tareas activas</div>
          <div id="taskSizeInfo" style="font-size:12px;color:var(--hyb-muted)"></div>
        </div>
        <div class="dl-progress-track">
          <div id="taskProgressFill" class="dl-progress-fill" style="width:0%"></div>
        </div>
        <div id="taskSaveSuggestBox" style="display:none;padding:10px 12px;border-radius:10px;background:rgba(168,85,247,0.14);border:1px solid #a855f7;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap"></div>
        <pre id="taskLog" class="console">Esperando acciones...</pre>
      </div>
    </div>
  </div>

  <!-- First-Click Install Confirmation Modal (prevents accidental downloads + offers Moonlight Stream if on another PC) -->
  <div id="installConfirmModal" class="modal-backdrop" onclick="if(event.target===this)closeModals()">
    <div class="modal" style="width:min(540px,94vw)">
      <div class="modal-header">
        <h2 id="confirmInstallTitle">Juego no instalado en este equipo</h2>
        <button class="action-btn sec" onclick="closeModals()">Cerrar</button>
      </div>
      <div class="modal-body">
        <div style="display:flex;gap:14px;align-items:center">
          <img id="confirmInstallCover" src="" alt="" style="width:82px;height:122px;object-fit:cover;border-radius:12px;background:var(--hyb-bg);display:none" />
          <div style="flex:1;min-width:0;display:flex;flex-direction:column;gap:6px">
            <strong id="confirmInstallName" style="font-size:18px;color:var(--hyb-fg)"></strong>
            <div id="confirmInstallMeta" style="font-size:13px;color:var(--hyb-muted)"></div>
            <div id="confirmInstallOtherPc" style="display:none;font-size:12px;color:#a5b4fc;padding:6px 10px;border-radius:8px;background:rgba(99,102,241,0.16);border:1px solid rgba(99,102,241,0.35)"></div>
            <p style="font-size:13px;color:var(--hyb-muted);margin:4px 0 0">
              Este juego no está instalado localmente acá. ¿Qué querés hacer?
            </p>
          </div>
        </div>
        <div style="display:flex;flex-direction:column;gap:6px;margin-top:8px;padding-top:10px;border-top:1px solid var(--hyb-separator)">
          <span style="font-size:12px;color:var(--hyb-muted)">📁 Carpeta donde instalar (se crea subcarpeta del juego):</span>
          <div class="field-row">
            <input id="confirmInstallDirInput" type="text" placeholder="Ej: D:\Juegos o ~/GameFinGames" oninput="scheduleCheckConfirmDiskSpace()" onchange="checkConfirmDiskSpace()" />
            <button class="action-btn sec" onclick="browseConfirmInstallDir()">📂 Elegir...</button>
          </div>
          <div id="confirmDiskSpaceMsg" style="font-size:12px;color:var(--hyb-muted);margin-top:2px"></div>
          <label style="font-size:12px;color:var(--hyb-muted);display:flex;gap:6px;align-items:center;cursor:pointer">
            <input id="confirmSaveDefaultDir" type="checkbox" checked /> Recordar como carpeta predeterminada
          </label>
        </div>
        <div class="field-row" style="margin-top:6px;flex-wrap:wrap">
          <button id="confirmInstallBtn" class="action-btn" onclick="confirmStartInstall()">⬇ Descargar e instalar acá</button>
          <button id="confirmLinkBtn" class="action-btn sec" onclick="confirmLinkLocalFolder()" title="Si ya tenés este juego instalado en esta PC, vinculá su carpeta para sincronizar las mismas partidas">🔗 Ya lo tengo instalado acá</button>
          <button id="confirmStreamBtn" class="action-btn" style="display:none;background:linear-gradient(135deg,#6366f1,#06b6d4)" onclick="confirmStreamInstead()">🌙 Jugar por Stream (Moonlight)</button>
          <button class="action-btn sec" onclick="closeModals()">Cancelar</button>
        </div>
      </div>
    </div>
  </div>

  <!-- Right-Click / Second-Click Game Options & SteamGridDB Cover Modal -->
  <div id="gameOptionsModal" class="modal-backdrop" onclick="if(event.target===this)closeModals()">
    <div class="modal" style="width:min(760px,95vw)">
      <div class="modal-header">
        <h2 id="optGameHeader">Opciones del juego</h2>
        <button class="action-btn sec" onclick="closeModals()">Cerrar</button>
      </div>
      <div class="modal-body" style="gap:14px">
        <div class="field-row" style="flex-wrap:wrap">
          <button class="action-btn sec" onclick="moveOptionGame(-1)">◀ Mover izquierda</button>
          <button class="action-btn sec" onclick="moveOptionGame(1)">Mover derecha ▶</button>
          <button id="optUpdateGameBtn" class="action-btn" style="display:none;background:linear-gradient(135deg,#f59e0b,#10b981);color:#022c22;font-weight:700" onclick="updateOptionGameVersion()">⬆ Actualizar versión</button>
          <button id="optStreamBtn" class="action-btn sec" onclick="closeModals();streamFocusedGame()">🌙 Stream (Moonlight)</button>
          <button id="optUninstallBtn" class="action-btn sec" style="color:#fca5a5" onclick="closeModals();uninstallFocused()">🗑 Desinstalar local</button>
        </div>

        <div id="optInstallLocationSection" style="display:none;border-top:1px solid var(--hyb-separator);padding-top:12px;flex-direction:column;gap:8px">
          <strong style="font-size:13px;color:var(--hyb-cyan)">📦 Carpeta de instalación / ISO / Updates / Mover</strong>
          <div id="optCurrentInstallPath" style="font-size:12px;color:var(--hyb-muted);font-family:monospace;word-break:break-all"></div>
          <div id="optExtrasBar" class="field-row" style="flex-wrap:wrap"></div>
          <div class="field-row">
            <input id="optMoveTargetInput" type="text" placeholder="Nueva carpeta destino (ej: D:\Juegos o /run/media/.../Games)" />
            <button class="action-btn sec" onclick="browseMoveTargetDir()">📂 Elegir...</button>
            <button class="action-btn" onclick="moveInstalledGame()">📦 Mover</button>
          </div>
          <div id="optMoveMsg" style="font-size:12px;color:var(--hyb-muted)"></div>
        </div>

        <div style="border-top:1px solid var(--hyb-separator);padding-top:12px;display:flex;flex-direction:column;gap:8px">
          <strong style="font-size:13px;color:#34d399">🎨 Cambiar carátula con SteamGridDB (600×900 HD)</strong>
          <div class="field-row">
            <input id="optSgdbQuery" type="text" placeholder="Nombre del juego en SteamGridDB..." onkeydown="if(event.key==='Enter'){event.preventDefault();searchLauncherSgdb();}" />
            <select id="optMetaProvider" class="tb-select" style="border-radius:10px;padding:8px 10px">
              <option value="steamgriddb">SteamGridDB</option>
              <option value="steam">Steam</option>
            </select>
            <button class="action-btn" onclick="searchLauncherSgdb()">🔍 Buscar</button>
          </div>
          <div id="optSgdbMsg" style="font-size:12px;color:var(--hyb-muted)"></div>
          <div id="optSgdbResults" style="display:grid;grid-template-columns:repeat(auto-fill,minmax(118px,1fr));gap:10px;max-height:240px;overflow:auto"></div>
        </div>

        <div style="border-top:1px solid var(--hyb-separator);padding-top:12px;display:flex;flex-direction:column;gap:8px">
          <strong style="font-size:13px;color:var(--hyb-fg)">✏️ Modificar datos del juego</strong>
          <div class="field-row">
            <input id="optTitleInput" type="text" placeholder="Título" />
            <input id="optPlatformInput" type="text" placeholder="Plataforma (PC, Switch...)" style="max-width:170px" />
            <select id="optCollectionInput" class="tb-select" style="border-radius:10px;padding:8px 10px">
              <option value="">Sin colección</option>
              <option value="playing">🎮 Jugando</option>
              <option value="completed">✅ Terminado</option>
              <option value="backlog">📌 Pendiente</option>
              <option value="retro">👾 Retro</option>
            </select>
          </div>
          <div class="field-row">
            <input id="optCoverUrlInput" type="url" placeholder="URL de carátula personalizada (opcional)" />
            <button class="action-btn" onclick="saveLauncherGameMeta()">💾 Guardar cambios</button>
          </div>
          <div style="border-top:1px solid var(--hyb-separator);padding-top:10px;display:flex;flex-direction:column;gap:8px">
            <strong style="font-size:13px;color:var(--hyb-cyan)">💾 Partidas Guardadas (Auto-detección Proton / Steam / Windows)</strong>
            <div class="field-row" style="flex-wrap:wrap">
              <input id="optSavePathInput" type="text" placeholder="Ruta de saves (vacío = autodetección automática en Proton/Steam/PC)" />
              <button id="optAiDetectSaveBtn" class="action-btn sec" onclick="detectSavePathsSmart()" title="Busca con IA + verifica qué rutas existen realmente en este equipo">✨ IA + Disco</button>
              <button class="action-btn sec" onclick="closeModals();runAction('save-push', optionGameId)">⬆ Subir save ahora</button>
              <button class="action-btn sec" onclick="closeModals();runAction('save-pull', optionGameId)">⬇ Bajar save</button>
              <button class="action-btn sec" onclick="toggleCloudSavesList()" title="Ver y restaurar versiones guardadas en la tablet o Google Drive">☁ Historial nube</button>
              <button class="action-btn sec" onclick="toggleLocalBackupsList()" title="Ver y restaurar los últimos 5 respaldos locales automáticos">🕒 Respaldos locales</button>
            </div>
            <div id="optSmartSavesList" style="display:none;flex-direction:column;gap:6px;padding:8px;border-radius:10px;background:var(--hyb-bg);border:1px solid #a855f7"></div>
            <div id="optCloudSavesList" style="display:none;flex-direction:column;gap:6px;padding:8px;border-radius:10px;background:var(--hyb-bg);border:1px solid var(--hyb-cyan)"></div>
            <div id="optLocalBackupsList" style="display:none;flex-direction:column;gap:6px;padding:8px;border-radius:10px;background:var(--hyb-bg);border:1px solid var(--hyb-separator)"></div>
            <div style="display:flex;flex-direction:column;gap:5px;padding-top:4px">
              <span style="font-size:11px;color:var(--hyb-muted)">⚡ Parámetro para Steam (guarda en segundo plano al jugar desde Steam / Gaming Mode):</span>
              <div class="field-row">
                <input id="optSteamWrapCmd" type="text" readonly style="font-family:monospace;font-size:11px" />
                <button class="action-btn sec" onclick="copySteamWrapCmd()">📋 Copiar</button>
                <button class="action-btn sec" onclick="addOptionGameToSteam()">🎮 Activar en Steam</button>
              </div>
            </div>
          </div>
          <div id="optSaveMsg" style="font-size:12px;color:#34d399"></div>
        </div>
      </div>
    </div>
  </div>

  <!-- Built-in Cross-Platform Folder Browser Modal (Zero hangs on Windows & Bazzite Gaming Mode) -->
  <div id="folderBrowserModal" class="modal-backdrop" style="z-index:120" onclick="if(event.target===this)closeFolderBrowser(true)">
    <div class="modal" style="width:min(680px,95vw)">
      <div class="modal-header">
        <h2 id="fbTitle">📂 Elegir carpeta</h2>
        <button class="action-btn sec" onclick="closeFolderBrowser(true)">Cancelar</button>
      </div>
      <div class="modal-body" style="gap:10px">
        <div id="fbRootsRow" class="field-row" style="flex-wrap:wrap"></div>
        <div class="field-row">
          <button class="action-btn sec" onclick="fbGoUp()" title="Subir un nivel">⬆ Subir</button>
          <input id="fbCurrentPath" type="text" placeholder="Ruta actual..." onkeydown="if(event.key==='Enter'){event.preventDefault();fbNavigate(this.value);}" />
          <button class="action-btn sec" onclick="fbNavigate(document.getElementById('fbCurrentPath').value)">Ir</button>
        </div>
        <div id="fbList" style="display:flex;flex-direction:column;gap:4px;max-height:44vh;overflow:auto;padding:4px;border-radius:10px;background:var(--hyb-bg);border:1px solid var(--hyb-separator)"></div>
        <div id="fbMsg" style="font-size:12px;color:var(--hyb-muted)"></div>
        <div class="field-row" style="justify-content:flex-end">
          <button class="action-btn sec" onclick="closeFolderBrowser(true)">Cancelar</button>
          <button id="fbConfirmBtn" class="action-btn" style="background:linear-gradient(135deg,#059669,#00a4dc)" onclick="confirmFolderBrowser()">✓ Seleccionar esta carpeta</button>
        </div>
      </div>
    </div>
  </div>

  <!-- Profile Switcher Modal (Isolated Saves, External Games & Google Drive per Profile) -->
  <div id="profileModal" class="modal-backdrop" onclick="if(event.target===this)closeModals()">
    <div class="modal" style="width:min(560px,94vw)">
      <div class="modal-header">
        <h2>👤 Perfiles de GameFin</h2>
        <button class="action-btn sec" onclick="closeModals()">Cerrar</button>
      </div>
      <div class="modal-body" style="gap:12px">
        <p style="font-size:12px;color:var(--hyb-muted);margin:0">
          Cada perfil tiene sus propias <strong>partidas guardadas</strong>, sus propios <strong>juegos externos</strong>, su propia <strong>lista de instalados</strong> y su propio <strong>Google Drive</strong>.
        </p>
        <div id="profileList" style="display:flex;flex-direction:column;gap:8px"></div>
        <div id="profileMsg" style="font-size:12px;color:#34d399"></div>
        <div style="border-top:1px solid var(--hyb-separator);padding-top:10px;display:flex;flex-direction:column;gap:8px">
          <strong style="font-size:13px;color:var(--hyb-cyan)">➕ Crear nuevo perfil</strong>
          <div class="field-row" style="flex-wrap:wrap">
            <input id="newProfileName" type="text" placeholder="Nombre (ej: Invitado)" style="min-width:160px" />
            <input id="newProfilePin" type="password" placeholder="PIN (opcional)" style="max-width:140px" />
            <button class="action-btn" onclick="createLauncherProfile()">Crear</button>
          </div>
        </div>
      </div>
    </div>
  </div>

  <script>
    let state = {
      server: '',
      games: [],
      allGames: [],
      installed: {},
      otherDevices: {},
      emulators: {},
      selectedIndex: 0,
      activeTask: null,
      soundOn: true,
      homeFilter: localStorage.getItem('gamefin_home_filter') || 'all',
      homeSort: localStorage.getItem('gamefin_home_sort') || 'manual',
      tileRatio: localStorage.getItem('gamefin_tile_ratio') || 'poster',
      customOrder: JSON.parse(localStorage.getItem('gamefin_custom_order') || '[]'),
      dlExpanded: false,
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
      const target = state.activeServer || state.server || state.tailscaleServer;
      if (!target) { openModal('serverModal'); return; }
      let finalUrl = target;
      try {
        if (state.activeUser && state.activeUser.id && state.activeUser.name) {
          const payload = {
            id: state.activeUser.id,
            name: state.activeUser.name,
            avatar_color: state.activeUser.avatar_color || '#00a4dc',
            is_admin: Boolean(state.activeUser.is_admin),
          };
          const b64 = btoa(unescape(encodeURIComponent(JSON.stringify(payload))));
          finalUrl = target.replace(/#.*$/, '') + '#gf_profile=' + encodeURIComponent(b64);
        }
      } catch {}
      window.open(finalUrl, '_blank');
    }

    async function api(url, opts) {
      const r = await fetch(url, opts);
      return r.json();
    }

    function coverUrlOf(g) {
      if (!g?.effective_cover_url) return '';
      const base = state.activeServer || state.server || state.tailscaleServer || '';
      const raw = g.effective_cover_url.startsWith('http') ? g.effective_cover_url : base + g.effective_cover_url;
      if (!raw || raw.startsWith('data:')) return raw;
      return '/launcher/api/cover-cache?url=' + encodeURIComponent(raw);
    }

    function pulseGamepad(duration = 20, weak = 0.08, strong = 0.02) {
      try {
        const pads = navigator.getGamepads ? navigator.getGamepads() : [];
        for (const p of pads) {
          const act = p && p.vibrationActuator;
          if (act && typeof act.playEffect === 'function') {
            act.playEffect('dual-rumble', { startDelay: 0, duration, weakMagnitude: weak, strongMagnitude: strong }).catch(() => {});
          }
        }
      } catch {}
    }

    async function init() {
      const cfg = await api('/launcher/api/state');
      state.server = cfg.server || '';
      state.tailscaleServer = cfg.tailscaleServer || '';
      state.activeServer = cfg.activeServer || cfg.server || cfg.tailscaleServer || '';
      state.viaTailscale = Boolean(cfg.viaTailscale);
      state.installed = cfg.installed || {};
      state.activeUser = cfg.activeUser || null;
      state.emulators = cfg.emulators || {};
      state.installDir = cfg.installDir || '';
      document.getElementById('serverInput').value = state.server;
      const tsEl = document.getElementById('serverTailscaleInput');
      if (tsEl) tsEl.value = state.tailscaleServer;
      const defDirEl = document.getElementById('defaultInstallDirInput');
      if (defDirEl) defDirEl.value = state.installDir;
      renderEmulators();
      checkLauncherUpdate(true);
      if (state.server || state.tailscaleServer) await loadGames();
      else await discoverLan();
    }

    let pendingLauncherUpdate = null;
    async function checkLauncherUpdate(silent = false) {
      const st = document.getElementById('launcherUpdateStatus');
      const applyBtn = document.getElementById('btnApplyLauncherUpdate');
      const badge = document.getElementById('updateBadgeBtn');
      if (!silent && st) {
        st.style.color = 'var(--hyb-muted)';
        st.textContent = '🔍 Consultando GitHub Releases...';
      }
      try {
        const res = await api('/launcher/api/update/check');
        if (res.error) {
          if (!silent && st) { st.style.color = '#fca5a5'; st.textContent = '✖ ' + res.error; }
          return;
        }
        pendingLauncherUpdate = res;
        if (res.updateAvailable && res.downloadUrl) {
          if (st) {
            st.style.color = '#34d399';
            st.textContent = '✨ Nueva versión disponible: v' + res.latestVersion + ' (instalada: v' + res.currentVersion + ')';
          }
          if (applyBtn) {
            applyBtn.style.display = 'inline-flex';
            applyBtn.textContent = '⬇ Actualizar a v' + res.latestVersion;
          }
          if (badge) {
            badge.style.display = 'inline-flex';
            badge.textContent = '⬆ v' + res.latestVersion;
          }
        } else if (res.updateAvailable) {
          if (st) {
            st.style.color = '#fbbf24';
            st.textContent = '⏳ Nueva versión v' + res.latestVersion + ' publicada, pero el paquete aún se está compilando en GitHub. Probá en 1 min.';
          }
          if (applyBtn) applyBtn.style.display = 'none';
        } else {
          if (st) {
            st.style.color = '#34d399';
            st.textContent = '✓ Estás al día (v' + res.currentVersion + ')';
          }
          if (applyBtn) applyBtn.style.display = 'none';
          if (badge) badge.style.display = 'none';
        }
      } catch (err) {
        if (!silent && st) { st.style.color = '#fca5a5'; st.textContent = '✖ Error consultando GitHub: ' + err.message; }
      }
    }

    async function applyLauncherUpdate() {
      const info = pendingLauncherUpdate;
      if (!info || !info.downloadUrl) return;
      if (!confirm('¿Descargar e instalar GameFin Duo v' + info.latestVersion + ' ahora?\\n\\nGameFin se reiniciará automáticamente al terminar.')) return;
      const res = await api('/launcher/api/update/apply', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ downloadUrl: info.downloadUrl, latestVersion: info.latestVersion, assetName: info.assetName }),
      });
      if (res.error) {
        const st = document.getElementById('launcherUpdateStatus');
        if (st) { st.style.color = '#fca5a5'; st.textContent = '✖ ' + res.error; }
        return;
      }
      state.activeTask = res.task;
      document.getElementById('taskTitle').textContent = '🔄 Actualizando GameFin Duo a v' + info.latestVersion;
      closeModals();
      openModal('taskModal');
      pollTask();
    }

    let _fbResolve = null;
    let _fbCurrent = '';
    let _fbParent = '';
    let _fbFileExt = '';

    function openFolderBrowserModal(initialDir = '', title = '📂 Elegir carpeta', fileExt = '') {
      return new Promise((resolve) => {
        _fbResolve = resolve;
        _fbFileExt = fileExt || '';
        const tEl = document.getElementById('fbTitle');
        if (tEl) tEl.textContent = title;
        const cBtn = document.getElementById('fbConfirmBtn');
        if (cBtn) cBtn.style.display = _fbFileExt ? 'none' : 'inline-flex';
        document.getElementById('folderBrowserModal').classList.add('open');
        fbNavigate(initialDir || state.installDir || '');
      });
    }

    function fbPickFile(filePath) {
      if (!filePath) return;
      _fbCurrent = filePath;
      closeFolderBrowser(false);
    }

    function closeFolderBrowser(cancelled = true) {
      document.getElementById('folderBrowserModal').classList.remove('open');
      if (_fbResolve) {
        const fn = _fbResolve;
        _fbResolve = null;
        fn(cancelled ? { cancelled: true } : { ok: true, path: _fbCurrent });
      }
    }

    function confirmFolderBrowser() {
      const inp = document.getElementById('fbCurrentPath');
      const chosen = (inp && inp.value.trim()) || _fbCurrent;
      if (!chosen) return;
      _fbCurrent = chosen.replace(/^["']+|["']+$/g, '');
      closeFolderBrowser(false);
    }

    function fbGoUp() {
      if (_fbParent) fbNavigate(_fbParent);
    }

    async function fbNavigate(targetDir) {
      const listEl = document.getElementById('fbList');
      const rootsEl = document.getElementById('fbRootsRow');
      const msgEl = document.getElementById('fbMsg');
      const inp = document.getElementById('fbCurrentPath');
      if (msgEl) msgEl.textContent = _fbFileExt ? 'Cargando carpetas y archivos...' : 'Cargando carpetas...';
      try {
        const clean = String(targetDir || '').trim().replace(/^["']+|["']+$/g, '');
        const extQ = _fbFileExt ? ('&ext=' + encodeURIComponent(_fbFileExt)) : '';
        const res = await api('/launcher/api/browse-fs?dir=' + encodeURIComponent(clean) + extQ);
        if (res.error) {
          if (msgEl) msgEl.textContent = '✖ ' + res.error;
          return;
        }
        _fbCurrent = res.current || '';
        _fbParent = res.parent || '';
        if (inp) inp.value = _fbCurrent;
        if (rootsEl && Array.isArray(res.roots)) {
          window._fbRoots = res.roots;
          rootsEl.innerHTML = res.roots.map((r, i) =>
            '<button class="tb-pill" onclick="fbNavigate(window._fbRoots[' + i + '].path)">' + escHtml(r.label) + '</button>'
          ).join('');
        }
        const dirs = res.dirs || [];
        const files = res.files || [];
        window._fbDirs = dirs;
        window._fbFiles = files;
        const rows = [];
        dirs.forEach((d, i) => {
          rows.push(
            '<button type="button" onclick="fbNavigate(window._fbDirs[' + i + '].path)" style="display:flex;align-items:center;gap:10px;padding:10px 12px;border-radius:8px;background:transparent;border:1px solid transparent;color:var(--hyb-fg);cursor:pointer;text-align:left;font-size:14px;width:100%" onmouseover="this.style.background=\\'rgba(255,255,255,0.08)\\'" onmouseout="this.style.background=\\'transparent\\'">📁 <span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap">' + escHtml(d.name) + '</span></button>'
          );
        });
        files.forEach((f, i) => {
          rows.push(
            '<button type="button" onclick="fbPickFile(window._fbFiles[' + i + '].path)" style="display:flex;align-items:center;justify-content:space-between;gap:10px;padding:10px 12px;border-radius:8px;background:rgba(0,164,220,0.10);border:1px solid rgba(0,164,220,0.32);color:var(--hyb-fg);cursor:pointer;text-align:left;font-size:14px;width:100%" onmouseover="this.style.background=\\'rgba(0,164,220,0.22)\\'" onmouseout="this.style.background=\\'rgba(0,164,220,0.10)\\'"><span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap">🗜️ ' + escHtml(f.name) + '</span><span style="font-size:12px;color:var(--hyb-cyan);white-space:nowrap">' + fmtBytes(f.size || 0) + '</span></button>'
          );
        });
        if (!rows.length) {
          listEl.innerHTML = '<div style="padding:14px;color:var(--hyb-muted);font-size:13px">' +
            (_fbFileExt ? ('No hay archivos ' + escHtml(_fbFileExt) + ' ni subcarpetas acá.') : 'Sin subcarpetas acá. Tocá "✓ Seleccionar esta carpeta" para usarla.') +
            '</div>';
        } else {
          listEl.innerHTML = rows.join('');
        }
        if (msgEl) msgEl.textContent = dirs.length + ' carpeta(s)' + (_fbFileExt ? (' • ' + files.length + ' archivo(s) ' + _fbFileExt) : '') + ' en ' + _fbCurrent;
      } catch (err) {
        if (msgEl) msgEl.textContent = '✖ ' + err.message;
      }
    }

    async function pickFolderInto(inputId, msgId) {
      const inp = document.getElementById(inputId);
      const msg = msgId ? document.getElementById(msgId) : null;
      const picked = await openFolderBrowserModal(inp ? inp.value.trim() : (state.installDir || ''), '📂 Elegir carpeta');
      if (picked.path && inp) {
        inp.value = picked.path;
        if (msg) msg.textContent = '✓ Carpeta seleccionada: ' + picked.path;
        return picked.path;
      }
      return '';
    }

    async function browseDefaultInstallDir() {
      await pickFolderInto('defaultInstallDirInput', 'defaultInstallDirMsg');
    }

    async function saveDefaultInstallDir() {
      const inp = document.getElementById('defaultInstallDirInput');
      const msg = document.getElementById('defaultInstallDirMsg');
      const dir = inp ? inp.value.trim() : '';
      if (!dir) { if (msg) msg.textContent = 'Ingresá una ruta válida.'; return; }
      const res = await api('/launcher/api/install-dir', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ installDir: dir }),
      });
      if (res.error) { if (msg) msg.textContent = '✖ ' + res.error; return; }
      state.installDir = res.installDir || dir;
      if (inp) inp.value = state.installDir;
      if (msg) msg.textContent = '✓ Carpeta predeterminada guardada: ' + state.installDir;
    }

    async function saveServerPin() {
      const inp = document.getElementById('serverPinInput');
      const msg = document.getElementById('maintMsg');
      const pin = inp ? inp.value.trim() : '';
      const res = await api('/launcher/api/server', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ lanPin: pin }),
      });
      if (msg) msg.textContent = res.error ? ('✖ ' + res.error) : (pin ? '✓ PIN guardado para conectar con el servidor.' : '✓ PIN borrado.');
    }

    async function cleanOrphanPartFiles() {
      const msg = document.getElementById('maintMsg');
      if (msg) msg.textContent = '🧹 Buscando archivos temporales (.part) locales y en el servidor...';
      try {
        const res = await api('/launcher/api/maintenance/clean-orphans', { method: 'POST' });
        if (res.error) {
          if (msg) msg.textContent = '✖ ' + res.error;
          return;
        }
        const localCount = res.local?.count || 0;
        const localFreed = fmtBytes(res.local?.freedBytes || 0);
        const srvCount = res.server?.count || 0;
        const srvFreed = fmtBytes(res.server?.freedBytes || 0);
        if (msg) msg.textContent =
          '✓ Limpieza completa — Local: ' + localCount + ' archivo(s) (' + localFreed + ') • Servidor: ' + srvCount + ' archivo(s) (' + srvFreed + ').';
      } catch (err) {
        if (msg) msg.textContent = '✖ ' + err.message;
      }
    }

    async function loadActiveProfileBadge() {
      const btn = document.getElementById('profileBadgeBtn');
      if (!btn) return;
      try {
        const res = await api('/launcher/api/profiles');
        const active = res.activeUser;
        state.activeUser = active && active.id ? active : null;
        if (active && active.id) {
          btn.innerHTML =
            '<span style="display:inline-block;width:10px;height:10px;border-radius:50%;background:' + escHtml(active.avatar_color || '#00a4dc') + ';margin-right:6px"></span>' +
            escHtml(active.name || ('Perfil #' + active.id));
        } else {
          btn.textContent = '👤 Perfil';
        }
      } catch {}
    }

    async function openProfileModal() {
      openModal('profileModal');
      const listEl = document.getElementById('profileList');
      const msgEl = document.getElementById('profileMsg');
      if (msgEl) msgEl.textContent = '';
      if (listEl) listEl.innerHTML = '<span style="font-size:12px;color:var(--hyb-muted)">Cargando perfiles del servidor...</span>';
      try {
        const res = await api('/launcher/api/profiles');
        if (res.error) {
          if (listEl) listEl.innerHTML = '<span style="font-size:12px;color:#f87171">✖ ' + escHtml(res.error) + '</span>';
          return;
        }
        const users = res.users || [];
        const activeId = res.activeUser?.id || null;
        window._launcherProfiles = users;
        if (!users.length) {
          listEl.innerHTML = '<span style="font-size:12px;color:var(--hyb-muted)">Todavía no hay perfiles creados. Creá el primero abajo (será Admin y heredará tus partidas y Google Drive actuales).</span>';
          return;
        }
        listEl.innerHTML = users.map((u, idx) => {
          const isCur = Number(activeId) === Number(u.id);
          return '<button type="button" onclick="selectLauncherProfile(' + idx + ')" style="display:flex;align-items:center;justify-content:space-between;gap:10px;padding:10px 14px;border-radius:12px;border:1px solid ' +
            (isCur ? 'var(--hyb-cyan)' : 'var(--hyb-separator)') + ';background:' +
            (isCur ? 'rgba(0,164,220,0.16)' : 'var(--hyb-bg)') + ';color:var(--hyb-fg);cursor:pointer;width:100%;text-align:left">' +
            '<div style="display:flex;align-items:center;gap:10px">' +
              '<span style="width:32px;height:32px;border-radius:50%;background:' + escHtml(u.avatar_color || '#00a4dc') + ';display:flex;align-items:center;justify-content:center;font-weight:800;color:#fff">' + escHtml((u.name || 'U')[0].toUpperCase()) + '</span>' +
              '<div><strong>' + escHtml(u.name) + '</strong>' +
              (u.is_admin ? ' <span style="font-size:11px;color:#34d399">(Admin)</span>' : '') +
              '<div style="font-size:11px;color:var(--hyb-muted)">' + (u.has_pin ? '🔒 Protegido con PIN' : 'Sin PIN') + '</div></div>' +
            '</div>' +
            '<span style="font-size:12px;font-weight:700;color:' + (isCur ? 'var(--hyb-cyan)' : 'var(--hyb-muted)') + '">' + (isCur ? '✓ Activo' : 'Usar') + '</span>' +
          '</button>';
        }).join('');
      } catch (err) {
        if (listEl) listEl.innerHTML = '<span style="font-size:12px;color:#f87171">✖ ' + escHtml(err.message) + '</span>';
      }
    }

    async function selectLauncherProfile(idx) {
      const u = (window._launcherProfiles || [])[idx];
      if (!u) return;
      const msgEl = document.getElementById('profileMsg');
      let pin = '';
      if (u.has_pin) {
        const entered = prompt('Ingresá el PIN del perfil "' + u.name + '":', '');
        if (entered === null) return;
        pin = entered.trim();
      }
      if (msgEl) msgEl.textContent = 'Verificando perfil...';
      try {
        const res = await api('/launcher/api/profiles/select', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ user_id: u.id, pin }),
        });
        if (res.error) {
          if (msgEl) msgEl.textContent = '✖ ' + res.error;
          return;
        }
        closeModals();
        await loadActiveProfileBadge();
        await loadGames();
      } catch (err) {
        if (msgEl) msgEl.textContent = '✖ ' + err.message;
      }
    }

    async function createLauncherProfile() {
      const nameEl = document.getElementById('newProfileName');
      const pinEl = document.getElementById('newProfilePin');
      const msgEl = document.getElementById('profileMsg');
      const name = nameEl ? nameEl.value.trim() : '';
      const pin = pinEl ? pinEl.value.trim() : '';
      if (!name) {
        if (msgEl) msgEl.textContent = '⚠ Escribí un nombre para el perfil.';
        return;
      }
      const colors = ['#00a4dc', '#10b981', '#8b5cf6', '#f59e0b', '#ec4899', '#ef4444'];
      const color = colors[Math.floor(Math.random() * colors.length)];
      try {
        const res = await api('/launcher/api/profiles/create', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name, pin, avatar_color: color }),
        });
        if (res.error) {
          if (msgEl) msgEl.textContent = '✖ ' + res.error;
          return;
        }
        if (nameEl) nameEl.value = '';
        if (pinEl) pinEl.value = '';
        if (msgEl) msgEl.textContent = '✓ Perfil "' + name + '" creado. Tocá sobre él para activarlo.';
        openProfileModal();
      } catch (err) {
        if (msgEl) msgEl.textContent = '✖ ' + err.message;
      }
    }

    let diskSpaceTimer = null;
    function scheduleCheckConfirmDiskSpace() {
      if (diskSpaceTimer) clearTimeout(diskSpaceTimer);
      diskSpaceTimer = setTimeout(() => { checkConfirmDiskSpace(); }, 250);
    }

    async function checkConfirmDiskSpace() {
      const msgEl = document.getElementById('confirmDiskSpaceMsg');
      if (!msgEl || !pendingInstallGame) return;
      const dirEl = document.getElementById('confirmInstallDirInput');
      const targetDir = (dirEl ? dirEl.value.trim() : '') || state.installDir || '';
      msgEl.style.color = 'var(--hyb-muted)';
      msgEl.textContent = '💾 Verificando espacio libre en disco...';
      try {
        const res = await api('/launcher/api/disk-space?dir=' + encodeURIComponent(targetDir));
        if (!res.ok) {
          msgEl.textContent = '';
          return;
        }
        const gameBytes = Number(pendingInstallGame.size_bytes || 0);
        const rawPath = String(pendingInstallGame.rel_path || pendingInstallGame.abs_path || '').toLowerCase();
        const isArchive = /\\.(zip|7z|rar)$/i.test(rawPath);
        const factor = isArchive ? 2.1 : 1.1;
        const neededBytes = Math.round(gameBytes * factor);
        const freeBytes = Number(res.freeBytes || 0);
        if (gameBytes > 0 && freeBytes < neededBytes) {
          msgEl.style.color = '#f87171';
          msgEl.textContent =
            '⚠ Espacio insuficiente: libre ' + fmtBytes(freeBytes) +
            ' — se recomiendan ~' + fmtBytes(neededBytes) +
            (isArchive ? ' (descarga + descompresión .zip)' : '') + '. Elegí otro disco o liberá espacio.';
        } else {
          msgEl.style.color = '#34d399';
          msgEl.textContent =
            '✓ Espacio libre: ' + fmtBytes(freeBytes) +
            (neededBytes > 0 ? ' (requiere ~' + fmtBytes(neededBytes) + ')' : '');
        }
      } catch {
        msgEl.textContent = '';
      }
    }

    async function browseConfirmInstallDir() {
      await pickFolderInto('confirmInstallDirInput', null);
      checkConfirmDiskSpace();
    }

    async function browseMoveTargetDir() {
      await pickFolderInto('optMoveTargetInput', 'optMoveMsg');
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
      } else if (state.tailscaleServer) {
        document.getElementById('lanStatusMsg').textContent = 'Sin LAN — conectando vía Tailscale (' + state.tailscaleServer + ')...';
        await loadGames();
      } else {
        document.getElementById('onlineDot').classList.add('offline');
        document.getElementById('serverUrlLabel').textContent = 'Sin conexión — tocá aquí';
        document.getElementById('lanStatusMsg').textContent = 'No se detectó servidor en LAN. Ingresá la IP LAN o de Tailscale (100.x.y.z:8097).';
        renderCarousel();
      }
    }

    async function connectServer() {
      const url = document.getElementById('serverInput').value.trim().replace(/\\/$/, '');
      const tsEl = document.getElementById('serverTailscaleInput');
      const tsUrl = tsEl ? tsEl.value.trim().replace(/\\/$/, '') : (state.tailscaleServer || '');
      if (!url && !tsUrl) return;
      state.server = url;
      state.tailscaleServer = tsUrl;
      await api('/launcher/api/server', {
        method: 'POST', headers: {'Content-Type':'application/json'},
        body: JSON.stringify({ server: url, tailscaleServer: tsUrl })
      });
      await loadGames();
      closeModals();
    }

    function syncToolbarUi() {
      document.querySelectorAll('#filterPills .tb-pill').forEach((b) => {
        b.classList.toggle('active', b.dataset.filter === state.homeFilter);
      });
      const sortEl = document.getElementById('sortSelect');
      if (sortEl) sortEl.value = state.homeSort;
      const ml = document.getElementById('btnMoveLeft');
      const mr = document.getElementById('btnMoveRight');
      if (ml) ml.style.display = touchReorderMode ? 'inline-flex' : 'none';
      if (mr) mr.style.display = touchReorderMode ? 'inline-flex' : 'none';
      const ratioLabels = { poster: '▯ 2:3', square: '□ 1:1', wide: '▭ 16:9' };
      const rBtn = document.getElementById('btnRatioCycle');
      if (rBtn) rBtn.textContent = ratioLabels[state.tileRatio] || '▯ 2:3';
      const car = document.getElementById('carousel');
      if (car) {
        car.classList.remove('ratio-poster', 'ratio-square', 'ratio-wide');
        car.classList.add('ratio-' + (state.tileRatio || 'poster'));
      }
    }

    function setTileRatio(r) {
      state.tileRatio = r;
      localStorage.setItem('gamefin_tile_ratio', r);
      syncToolbarUi();
    }

    function cycleTileRatio() {
      const order = ['poster', 'square', 'wide'];
      const next = order[(order.indexOf(state.tileRatio || 'poster') + 1) % order.length];
      setTileRatio(next);
    }

    function setHomeFilter(f) {
      state.homeFilter = f;
      localStorage.setItem('gamefin_home_filter', f);
      state.selectedIndex = 0;
      applyFilterAndSort();
      renderCarousel();
    }

    function setHomeSort(s) {
      state.homeSort = s;
      localStorage.setItem('gamefin_home_sort', s);
      applyFilterAndSort();
      renderCarousel();
    }

    function applyFilterAndSort() {
      const prevId = state.games[state.selectedIndex]?.id;
      let list = [...(state.allGames || [])];

      if (state.homeFilter === 'installed') {
        list = list.filter((g) => Boolean(state.installed[String(g.id)]));
      } else if (state.homeFilter === 'otherpc') {
        list = list.filter((g) => !state.installed[String(g.id)] && (state.otherDevices[String(g.id)] || []).length > 0);
      } else if (state.homeFilter === 'cloud') {
        list = list.filter((g) => !state.installed[String(g.id)]);
      } else if (state.homeFilter === 'playing') {
        list = list.filter((g) => (g.collection_tag || '').toLowerCase() === 'playing');
      }

      if (state.homeSort === 'manual') {
        const orderMap = new Map((state.customOrder || []).map((id, i) => [String(id), i]));
        list.sort((a, b) => {
          const ia = orderMap.has(String(a.id)) ? orderMap.get(String(a.id)) : 999999;
          const ib = orderMap.has(String(b.id)) ? orderMap.get(String(b.id)) : 999999;
          if (ia !== ib) return ia - ib;
          return String(a.title || '').localeCompare(String(b.title || ''));
        });
      } else if (state.homeSort === 'title') {
        list.sort((a, b) => String(a.title || '').localeCompare(String(b.title || '')));
      } else if (state.homeSort === 'installed') {
        list.sort((a, b) => {
          const ia = state.installed[String(a.id)] ? 0 : (state.otherDevices[String(a.id)]?.length ? 1 : 2);
          const ib = state.installed[String(b.id)] ? 0 : (state.otherDevices[String(b.id)]?.length ? 1 : 2);
          if (ia !== ib) return ia - ib;
          return String(a.title || '').localeCompare(String(b.title || ''));
        });
      } else if (state.homeSort === 'recent') {
        list.sort((a, b) => String(b.last_played_at || '').localeCompare(String(a.last_played_at || '')));
      } else if (state.homeSort === 'playtime') {
        list.sort((a, b) => (b.playtime_seconds || 0) - (a.playtime_seconds || 0));
      } else if (state.homeSort === 'platform') {
        list.sort((a, b) => String(a.platform || '').localeCompare(String(b.platform || '')) || String(a.title || '').localeCompare(String(b.title || '')));
      }

      state.games = list;
      if (prevId != null) {
        const newIdx = state.games.findIndex((g) => String(g.id) === String(prevId));
        if (newIdx >= 0) state.selectedIndex = newIdx;
      }
      if (state.selectedIndex >= state.games.length) state.selectedIndex = Math.max(0, state.games.length - 1);
      syncToolbarUi();
    }

    let touchReorderMode = false;
    function toggleTouchReorderMode() {
      touchReorderMode = !touchReorderMode;
      if (touchReorderMode && state.homeSort !== 'manual') {
        state.homeSort = 'manual';
        localStorage.setItem('gamefin_home_sort', 'manual');
        applyFilterAndSort();
        renderCarousel();
      }
      const btn = document.getElementById('btnReorderMode');
      if (btn) {
        btn.classList.toggle('active', touchReorderMode);
        btn.textContent = touchReorderMode ? '✓ Listo' : '✋ Ordenar';
      }
      const row = document.getElementById('carousel');
      if (row) row.classList.toggle('reordering', touchReorderMode);
      syncToolbarUi();
    }

    function persistCurrentOrder() {
      const order = state.games.map((g) => String(g.id));
      const inOrder = new Set(order);
      for (const g of state.allGames || []) {
        if (!inOrder.has(String(g.id))) order.push(String(g.id));
      }
      state.customOrder = order;
      localStorage.setItem('gamefin_custom_order', JSON.stringify(order));
    }

    // FLIP animation: smoothly slides every neighboring cover into its new slot in real time!
    function flipReorderTile(fromIdx, toIdx, persist = true, animateSettle = false) {
      if (fromIdx === toIdx || fromIdx < 0 || toIdx < 0 || fromIdx >= state.games.length || toIdx >= state.games.length) {
        return;
      }
      if (state.homeSort !== 'manual') {
        state.homeSort = 'manual';
        localStorage.setItem('gamefin_home_sort', 'manual');
        syncToolbarUi();
      }
      const row = document.getElementById('carousel');
      const tiles = row ? Array.from(row.querySelectorAll('.tile')) : [];
      if (tiles.length !== state.games.length) {
        const [movedGame] = state.games.splice(fromIdx, 1);
        state.games.splice(toIdx, 0, movedGame);
        state.selectedIndex = toIdx;
        if (persist) persistCurrentOrder();
        renderCarousel();
        return;
      }

      // 1. FIRST: measure current left position of every tile
      const firstLeft = new Map();
      tiles.forEach((el) => firstLeft.set(el.dataset.gid, el.getBoundingClientRect().left));

      // 2. Move in state.games AND move DOM node in-place (zero innerHTML rebuild!)
      const [movedGame] = state.games.splice(fromIdx, 1);
      state.games.splice(toIdx, 0, movedGame);
      const movedEl = tiles[fromIdx];
      const refEl = toIdx < fromIdx ? tiles[toIdx] : tiles[toIdx].nextSibling;
      row.insertBefore(movedEl, refEl);

      // Update data-idx and active class on all tiles
      const updatedTiles = Array.from(row.querySelectorAll('.tile'));
      updatedTiles.forEach((el, i) => {
        el.dataset.idx = String(i);
        el.classList.toggle('active', i === toIdx);
      });
      state.selectedIndex = toIdx;

      // 3. LAST + INVERT + PLAY: slide every displaced cover smoothly
      updatedTiles.forEach((el) => {
        const prev = firstLeft.get(el.dataset.gid);
        if (prev == null) return;
        const curr = el.getBoundingClientRect().left;
        const dx = prev - curr;
        if (Math.abs(dx) > 0.5) {
          el.style.transition = 'none';
          el.style.transform = \`translateX(\${dx}px) \${el.classList.contains('active') ? 'translateY(-10px) scale(1.06)' : 'scale(0.92)'}\`;
        }
      });
      void row.offsetWidth; // force reflow
      updatedTiles.forEach((el) => {
        el.style.transition = '';
        el.style.transform = '';
      });

      if (animateSettle) {
        movedEl.classList.remove('just-moved');
        void movedEl.offsetWidth;
        movedEl.classList.add('just-moved');
        setTimeout(() => movedEl.classList.remove('just-moved'), 360);
      }

      playTone(540, 0.03, 0.035);
      if (persist) persistCurrentOrder();
      updateFocusedUi(false);
    }

    function moveFocusedGame(dir) {
      if (!state.games.length) return;
      const idx = state.selectedIndex;
      const target = idx + dir;
      if (target < 0 || target >= state.games.length) return;
      flipReorderTile(idx, target, true, true);
    }

    let dragFromIdx = null;
    let lastSwapAt = 0;

    function onTileDragStart(e, el) {
      const idx = Number(el.dataset.idx);
      dragFromIdx = idx;
      state.selectedIndex = idx;
      el.classList.add('dragging');
      const row = document.getElementById('carousel');
      if (row) row.classList.add('reordering');
      if (e.dataTransfer) {
        e.dataTransfer.effectAllowed = 'move';
        try { e.dataTransfer.setData('text/plain', String(idx)); } catch {}
      }
    }

    function onTileDragOver(e, el) {
      e.preventDefault();
      if (dragFromIdx == null) return;
      const targetIdx = Number(el.dataset.idx);
      if (Number.isNaN(targetIdx) || targetIdx === dragFromIdx) return;
      const now = Date.now();
      if (now - lastSwapAt < 110) return;
      lastSwapAt = now;
      // Live real-time preview: slide neighbors aside immediately as you hover!
      flipReorderTile(dragFromIdx, targetIdx, false, false);
      dragFromIdx = targetIdx;
    }

    function onTileDragEnd(el) {
      if (el) el.classList.remove('dragging');
      const row = document.getElementById('carousel');
      if (row && !touchReorderMode) row.classList.remove('reordering');
      if (dragFromIdx != null) {
        persistCurrentOrder();
        const settled = row?.querySelector(\`.tile[data-idx="\${dragFromIdx}"]\`);
        if (settled) {
          settled.classList.add('just-moved');
          setTimeout(() => settled.classList.remove('just-moved'), 360);
        }
        dragFromIdx = null;
      }
    }

    // Touch drag real-time reorder for Bazzite handheld touchscreen
    let touchDragIdx = null;
    function onTileTouchStart(e, el) {
      if (!touchReorderMode) return;
      touchDragIdx = Number(el.dataset.idx);
      state.selectedIndex = touchDragIdx;
      el.classList.add('dragging');
    }
    function onTileTouchMove(e) {
      if (!touchReorderMode || touchDragIdx == null || !e.touches?.[0]) return;
      e.preventDefault();
      const t = e.touches[0];
      const row = document.getElementById('carousel');
      if (!row) return;
      const tiles = Array.from(row.querySelectorAll('.tile'));
      for (const tile of tiles) {
        const r = tile.getBoundingClientRect();
        if (t.clientX >= r.left && t.clientX <= r.right) {
          const targetIdx = Number(tile.dataset.idx);
          const now = Date.now();
          if (targetIdx !== touchDragIdx && now - lastSwapAt >= 120) {
            lastSwapAt = now;
            flipReorderTile(touchDragIdx, targetIdx, false, false);
            touchDragIdx = targetIdx;
          }
          break;
        }
      }
    }
    function onTileTouchEnd() {
      if (touchDragIdx == null) return;
      const row = document.getElementById('carousel');
      row?.querySelectorAll('.tile.dragging').forEach((el) => el.classList.remove('dragging'));
      persistCurrentOrder();
      const settled = row?.querySelector(\`.tile[data-idx="\${touchDragIdx}"]\`);
      if (settled) {
        settled.classList.add('just-moved');
        setTimeout(() => settled.classList.remove('just-moved'), 360);
      }
      touchDragIdx = null;
    }

    async function loadGames() {
      try {
        const [res, sys, tasksRes] = await Promise.all([
          api('/launcher/api/games'),
          api('/launcher/api/system-status').catch(() => null),
          api('/launcher/api/tasks').catch(() => ({ tasks: [] })),
        ]);
        if (res.error) throw new Error(res.error);
        state.allGames = res.games || [];
        state.installed = res.installed || {};
        state.otherDevices = res.otherDevices || {};
        if (res.activeServer) state.activeServer = res.activeServer;
        state.viaTailscale = Boolean(res.viaTailscale);
        const runningInstall = (tasksRes.tasks || []).find((t) => t.type === 'install' && (t.status === 'running' || t.status === 'paused'));
        if (runningInstall && (!state.activeTask || state.activeTask.id !== runningInstall.id)) {
          state.activeTask = runningInstall;
          pollTask();
        }
        document.getElementById('onlineDot').classList.remove('offline');
        document.getElementById('serverName').textContent = res.driveFallbackMode ? 'GameFin Nube' : (sys?.hostname || 'GameFin');
        document.getElementById('serverUrlLabel').textContent = res.driveFallbackMode
          ? '☁️ Modo Respaldo (Google Drive) • Tablet apagada'
          : (state.viaTailscale ? '🌍 Tailscale • ' : '🏠 ') + (state.activeServer || state.server || state.tailscaleServer);

        const batEl = document.getElementById('tabletBattery');
        if (sys?.battery) {
          batEl.style.display = 'inline-flex';
          batEl.textContent = (sys.battery.charging ? '⚡ ' : '🔋 ') + sys.battery.level + '%' +
            (sys.battery.temperature_c != null ? ' • ' + sys.battery.temperature_c.toFixed(0) + '°C' : '');
        } else {
          batEl.style.display = 'none';
        }
        refreshPendingSavesUi(true);
        loadActiveProfileBadge();
      } catch {
        document.getElementById('onlineDot').classList.add('offline');
        document.getElementById('serverUrlLabel').textContent = 'Sin conexión — tocá para configurar';
        refreshPendingSavesUi(false);
      }
      applyFilterAndSort();
      renderCarousel();
      renderDownloadBanner();
    }

    let autoFlushTriggered = false;
    async function refreshPendingSavesUi(isOnline) {
      const btn = document.getElementById('pendingSyncBtn');
      if (!btn) return;
      try {
        const res = await api('/launcher/api/pending-sync');
        const items = res.items || [];
        if (items.length > 0) {
          btn.style.display = 'inline-flex';
          btn.textContent = '☁ ' + items.length + (items.length === 1 ? ' save pendiente' : ' saves pendientes');
          if (isOnline && !autoFlushTriggered) {
            autoFlushTriggered = true;
            flushPendingSaves(false);
          }
        } else {
          btn.style.display = 'none';
        }
      } catch {
        btn.style.display = 'none';
      }
    }

    async function flushPendingSaves(showModal) {
      const btn = document.getElementById('pendingSyncBtn');
      if (btn) btn.textContent = '☁ Sincronizando...';
      try {
        const res = await api('/launcher/api/pending-sync/flush', { method: 'POST' });
        if (res.task) {
          state.activeTask = res.task;
          if (showModal) {
            document.getElementById('taskTitle').textContent = '☁ Subiendo partidas pendientes...';
            openModal('taskModal');
          }
          pollTask();
        } else {
          refreshPendingSavesUi(false);
        }
      } catch {
        refreshPendingSavesUi(false);
      }
    }

    let lastBgUrl = '';
    let bgTimer = null;

    function updateFocusedUi(animate = false) {
      const row = document.getElementById('carousel');
      const active = state.games[state.selectedIndex];
      if (!active) return;

      const activeInstalled = Boolean(state.installed[String(active.id)]);
      const activeOtherPcs = state.otherDevices[String(active.id)] || [];
      const activeDownloading = isGameDownloading(active.id);
      const playtimeHrs = active.playtime_seconds ? (active.playtime_seconds / 3600).toFixed(1) + ' h' : '';
      const tagMap = { playing: '🎮 Jugando', completed: '✅ Terminado', backlog: '📌 Pendiente', retro: '👾 Retro' };
      const tagLabel = tagMap[active.collection_tag] || '';
      const locLabel = activeInstalled
        ? '💻 Instalado acá'
        : activeOtherPcs.length
        ? '🖥️ Instalado en ' + activeOtherPcs.join(', ')
        : '☁ En el servidor';

      document.getElementById('focusedTitle').textContent = active.title;
      document.getElementById('focusedSub').textContent =
        locLabel + ' • ' + active.platform + ' • ' + fmtBytes(active.size_bytes) + ' • Saves: ' + (active.save_count || 0) +
        (playtimeHrs ? ' • ⏱ ' + playtimeHrs : '') + (tagLabel ? ' • ' + tagLabel : '');
      document.getElementById('focusedIcon').className = 'cartridge-icon' + (activeInstalled ? '' : ' cloud');
      document.getElementById('primaryActionText').textContent = activeDownloading
        ? 'Ver descarga (' + (state.activeTask.percent || 0) + '%)'
        : activeInstalled
        ? 'Jugar (Cloud Sync)'
        : active.game_type === 'external'
        ? 'Vincular .exe local'
        : 'Instalar acá';
      document.getElementById('uninstallHint').style.display = activeInstalled ? 'inline-flex' : 'none';
      document.getElementById('depsHint').style.display = activeInstalled ? 'inline-flex' : 'none';
      const showStream = activeOtherPcs.length > 0 || Boolean(state.streaming?.config?.hostIp || state.streaming?.config?.tailscaleIp);
      document.getElementById('streamHint').style.display = showStream ? 'inline-flex' : 'none';
      const streamLbl = document.getElementById('streamHintLabel');
      if (streamLbl) {
        streamLbl.textContent = activeOtherPcs.length
          ? 'Stream desde ' + activeOtherPcs[0] + ' (Moonlight)'
          : 'Stream PC (Moonlight)';
      }

      if (animate) {
        const metaEl = document.querySelector('.focused-meta');
        if (metaEl) {
          metaEl.classList.remove('animate-in');
          void metaEl.offsetWidth;
          metaEl.classList.add('animate-in');
        }
      }

      // True double-layer GPU ambient backdrop crossfade + subtle parallax
      const bgCover = coverUrlOf(active);
      const pxShift = Math.max(-24, Math.min(24, (state.selectedIndex - Math.floor(state.games.length / 2)) * -4));
      const bgA = document.getElementById('ambientBgA');
      const bgB = document.getElementById('ambientBgB');
      if (bgA && bgB) {
        bgA.style.setProperty('--bg-px', pxShift + 'px');
        bgB.style.setProperty('--bg-px', pxShift + 'px');
        if (bgCover !== lastBgUrl) {
          lastBgUrl = bgCover;
          window._bgLayerToggle = !window._bgLayerToggle;
          const nextEl = window._bgLayerToggle ? bgB : bgA;
          const prevEl = window._bgLayerToggle ? bgA : bgB;
          nextEl.style.backgroundImage = bgCover ? \`url("\${bgCover}")\` : 'none';
          requestAnimationFrame(() => {
            nextEl.classList.add('active');
            prevEl.classList.remove('active');
          });
        }
      }

      // Update active tile class in-place so CSS elastic transform, opacity & sheen sweep animate smoothly!
      if (row) {
        row.querySelectorAll('.tile').forEach((el) => {
          const isSel = Number(el.dataset.idx) === state.selectedIndex;
          el.classList.toggle('active', isSel);
        });
        const activeEl = row.querySelector('.tile.active');
        if (activeEl) activeEl.scrollIntoView({ behavior: 'smooth', inline: 'center', block: 'nearest' });
      }
    }

    function selectIndex(idx) {
      if (!state.games.length) return;
      const clamped = Math.max(0, Math.min(state.games.length - 1, idx));
      const changed = clamped !== state.selectedIndex;
      if (changed) {
        playTone(420, 0.035, 0.04);
        pulseGamepad(18, 0.08, 0.02);
      }
      state.selectedIndex = clamped;
      const row = document.getElementById('carousel');
      if (row && row.querySelectorAll('.tile').length === state.games.length) {
        updateFocusedUi(changed);
      } else {
        renderCarousel();
      }
    }

    function isGameDownloading(gameId) {
      return state.activeTask &&
        state.activeTask.type === 'install' &&
        (state.activeTask.status === 'running' || state.activeTask.status === 'paused') &&
        String(state.activeTask.gameId) === String(gameId);
    }

    function extractVersionTagUi(raw) {
      const s = String(raw || '');
      const m = s.match(/\\[\\s*v?(\\d+(?:\\.\\d+){0,3}[a-z0-9._-]*)\\s*\\]|\\(\\s*v(\\d+(?:\\.\\d+){0,3}[a-z0-9._-]*)\\s*\\)/i);
      if (!m) return '';
      const val = (m[1] || m[2] || '').trim();
      return val ? ('v' + val.replace(/^v/i, '')) : '';
    }

    function compareVersionTagsUi(a, b) {
      const pa = String(a || '').replace(/^v/i, '').split(/[._-]+/).map((x) => (/^\\d+$/.test(x) ? Number(x) : x));
      const pb = String(b || '').replace(/^v/i, '').split(/[._-]+/).map((x) => (/^\\d+$/.test(x) ? Number(x) : x));
      const len = Math.max(pa.length, pb.length);
      for (let i = 0; i < len; i++) {
        const va = pa[i] ?? 0;
        const vb = pb[i] ?? 0;
        if (typeof va === 'number' && typeof vb === 'number') {
          if (va !== vb) return va - vb;
        } else {
          const cmp = String(va).localeCompare(String(vb), undefined, { numeric: true, sensitivity: 'base' });
          if (cmp !== 0) return cmp;
        }
      }
      return 0;
    }

    function getGameUpdateVersion(g, instEntry) {
      if (!g || !instEntry) return '';
      const srvVer = extractVersionTagUi(g.rel_path || g.abs_path || g.title || '');
      const instVer = instEntry.installedVersion || extractVersionTagUi(instEntry.dir || '');
      if (!srvVer) return '';
      if (!instVer) return '';
      return compareVersionTagsUi(srvVer, instVer) > 0 ? srvVer : '';
    }

    function renderCarousel() {
      const row = document.getElementById('carousel');
      syncToolbarUi();
      if (!state.games.length) {
        document.getElementById('focusedTitle').textContent = (state.allGames || []).length ? 'Sin juegos en este filtro' : 'Conectá tu servidor GameFin';
        document.getElementById('focusedSub').textContent = (state.allGames || []).length ? 'Probá cambiar el filtro arriba (Todos)' : 'Tocá el ícono rojo de red o el avatar arriba a la izquierda';
        row.innerHTML = Array.from({ length: 5 }).map(() => '<div class="tile-blank"></div>').join('');
        return;
      }

      updateFocusedUi(false);

      const tilesHtml = state.games.map((g, idx) => {
        const isSel = idx === state.selectedIndex;
        const instEntry = state.installed[String(g.id)] || null;
        const isInst = Boolean(instEntry);
        const otherPcs = state.otherDevices[String(g.id)] || [];
        const cover = coverUrlOf(g);
        const dl = isGameDownloading(g.id);
        const updVer = !dl ? getGameUpdateVersion(g, instEntry) : '';
        const pillClass = dl ? 'downloading' : isInst ? 'installed' : otherPcs.length ? 'other-pc' : '';
        const pillText = dl
          ? (state.activeTask.status === 'paused' ? '⏸ ' : '⬇ ') + (state.activeTask.percent || 0) + '%'
          : isInst
          ? '💻 ACÁ'
          : otherPcs.length
          ? '🖥️ ' + escHtml(otherPcs[0].slice(0, 12))
          : '☁ ' + escHtml((g.game_type || 'PC').toUpperCase());

        return \`
          <div class="tile \${isSel ? 'active' : ''}" data-idx="\${idx}" data-gid="\${g.id}" draggable="true"
               ondragstart="onTileDragStart(event, this)"
               ondragover="onTileDragOver(event, this)"
               ondragend="onTileDragEnd(this)"
               ondrop="event.preventDefault();onTileDragEnd(this)"
               ontouchstart="onTileTouchStart(event, this)"
               ontouchmove="onTileTouchMove(event)"
               ontouchend="onTileTouchEnd()"
               onclick="if(!touchReorderMode)onTileClick(Number(this.dataset.idx))"
               oncontextmenu="event.preventDefault();openGameOptions(Number(this.dataset.idx))"
               onmouseenter="if(dragFromIdx==null && Number(this.dataset.idx)!==state.selectedIndex)selectIndex(Number(this.dataset.idx))">
            <div class="tile-inner">
              \${cover ? \`<img src="\${cover}" loading="lazy" alt="" draggable="false" />\` : \`<div class="tile-fallback">\${escHtml(g.title)}</div>\`}
              \${updVer ? \`<span class="tile-update-badge" title="Nueva versión disponible en el servidor">⬆ \${escHtml(updVer)}</span>\` : ''}
              <span class="tile-pill \${pillClass}">\${pillText}</span>
              \${dl ? \`
                <div class="tile-download-bar">
                  <div class="tile-download-track">
                    <div class="tile-download-fill" style="width:\${state.activeTask.percent || 5}%"></div>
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

    let pendingConflictGameId = null;
    let pendingInstallGame = null;

    async function activateFocused() {
      const g = state.games[state.selectedIndex];
      if (!g) return;
      playTone(760, 0.07, 0.06);

      // NEVER restart a download if this game is already downloading or paused — show progress instead!
      if (isGameDownloading(g.id)) {
        state.dlExpanded = true;
        renderDownloadBanner();
        openModal('taskModal');
        return;
      }

      const isInst = Boolean(state.installed[String(g.id)]);
      if (!isInst && g.game_type === 'external') {
        const otherPcs = state.otherDevices[String(g.id)] || [];
        if (otherPcs.length > 0 && !confirm('"' + g.title + '" está instalado en ' + otherPcs.join(', ') + '. ¿Querés vincular un .exe local acá? (Cancelá para usar Stream Moonlight con tecla L)')) {
          return;
        }
        const exePath = prompt(
          'Pegá la ruta del ejecutable local de "' + g.title + '" en esta PC/Bazzite (ej: /home/user/Games/.../juego.exe):'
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

      // First-click confirmation before downloading a non-installed game
      if (!isInst) {
        pendingInstallGame = g;
        const otherPcs = state.otherDevices[String(g.id)] || [];
        const cover = coverUrlOf(g);
        const covEl = document.getElementById('confirmInstallCover');
        if (cover) { covEl.src = cover; covEl.style.display = 'block'; }
        else { covEl.style.display = 'none'; }
        document.getElementById('confirmInstallName').textContent = g.title;
        document.getElementById('confirmInstallMeta').textContent =
          (g.platform || 'PC') + ' • Tamaño: ' + fmtBytes(g.size_bytes) + ' • Saves en nube: ' + (g.save_count || 0);
        const otherEl = document.getElementById('confirmInstallOtherPc');
        const streamBtn = document.getElementById('confirmStreamBtn');
        if (otherPcs.length > 0) {
          otherEl.style.display = 'block';
          otherEl.textContent = '🖥️ Ya está instalado en: ' + otherPcs.join(', ') + ' — podés jugarlo ya por Sunshine/Moonlight sin descargarlo.';
          streamBtn.style.display = 'inline-flex';
        } else if (state.streaming?.config?.hostIp || state.streaming?.config?.tailscaleIp) {
          otherEl.style.display = 'none';
          streamBtn.style.display = 'inline-flex';
        } else {
          otherEl.style.display = 'none';
          streamBtn.style.display = 'none';
        }
        const dirEl = document.getElementById('confirmInstallDirInput');
        if (dirEl) dirEl.value = state.installDir || '';
        openModal('installConfirmModal');
        checkConfirmDiskSpace();
        return;
      }

      if (isInst) {
        try {
          const chk = await api('/launcher/api/saves/check-conflict/' + g.id);
          if (chk.hasConflict) {
            pendingConflictGameId = g.id;
            const localDate = chk.local?.latestMtimeMs ? new Date(chk.local.latestMtimeMs).toLocaleString() : 'Desconocida';
            const cloudDate = chk.cloud?.created_at || 'Desconocida';
            document.getElementById('conflictCompare').innerHTML =
              '<div style="padding:12px;border-radius:12px;background:var(--hyb-bg);border:1px solid var(--hyb-separator)">' +
              '<strong>💾 Esta PC / Bazzite (Local)</strong><div style="font-size:12px;color:var(--hyb-muted);margin-top:4px">' +
              'Fecha: ' + localDate + '<br>Archivos: ' + (chk.local?.fileCount || 0) + ' (' + fmtBytes(chk.local?.totalBytes || 0) + ')</div></div>' +
              '<div style="padding:12px;border-radius:12px;background:var(--hyb-bg);border:1px solid var(--hyb-cyan)">' +
              '<strong>☁ Servidor / Google Drive</strong><div style="font-size:12px;color:var(--hyb-muted);margin-top:4px">' +
              'Fecha: ' + cloudDate + '<br>Dispositivo: ' + (chk.cloud?.device_name || 'Nube') + ' (' + fmtBytes(chk.cloud?.size_bytes || 0) + ')</div></div>';
            openModal('conflictModal');
            return;
          }
        } catch {}
      }
      runAction('play', g.id);
    }

    function confirmStartInstall() {
      const g = pendingInstallGame;
      pendingInstallGame = null;
      const dirEl = document.getElementById('confirmInstallDirInput');
      const saveDefEl = document.getElementById('confirmSaveDefaultDir');
      const destDir = dirEl ? dirEl.value.trim() : '';
      const saveDefaultDir = Boolean(saveDefEl && saveDefEl.checked);
      if (saveDefaultDir && destDir) {
        state.installDir = destDir;
        const defEl = document.getElementById('defaultInstallDirInput');
        if (defEl) defEl.value = destDir;
      }
      closeModals();
      if (g) runAction('install', g.id, 'cloud', { destDir, saveDefaultDir });
    }

    function confirmStreamInstead() {
      pendingInstallGame = null;
      closeModals();
      streamFocusedGame();
    }

    async function confirmLinkLocalFolder() {
      const g = pendingInstallGame;
      if (!g) return;
      const picked = await openFolderBrowserModal(state.installDir || '', '🔗 Elegí la carpeta donde ya está instalado "' + g.title + '"');
      if (picked.cancelled || !picked.path) return;
      const insp = await api('/launcher/api/stores/inspect-folder', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ folderPath: picked.path }),
      });
      if (insp.error) { alert('✖ ' + insp.error); return; }
      const exe = insp.bestExe || '';
      if (!exe) {
        alert('⚠ No se encontró ningún .exe principal dentro de ' + picked.path + '. Elegí la subcarpeta donde está el .exe del juego.');
        return;
      }
      const res = await api('/launcher/api/link-local', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ gameId: g.id, title: g.title, exe, savePath: g.save_path_hint || '' }),
      });
      if (res.error) { alert('✖ ' + res.error); return; }
      pendingInstallGame = null;
      closeModals();
      await loadGames();
      alert('✓ "' + g.title + '" vinculado localmente a:\\n' + exe + '\\n\\n¡Tus partidas se sincronizan automáticamente con Bazzite y Google Drive!');
    }

    function resolveConflictPlay(policy) {
      const id = pendingConflictGameId;
      pendingConflictGameId = null;
      closeModals();
      if (id) runAction('play', id, policy);
    }

    async function uninstallFocused() {
      const g = state.games[state.selectedIndex];
      if (!g || !state.installed[String(g.id)]) return;
      if (!confirm('¿Borrar la copia instalada en esta PC? (Tu respaldo en el servidor/tablet NO se borra)')) return;
      await api('/launcher/api/uninstall/' + g.id, { method: 'DELETE' });
      await loadGames();
    }

    function toggleDlBannerExpand() {
      state.dlExpanded = !state.dlExpanded;
      renderDownloadBanner();
    }

    function renderDownloadBanner() {
      const banner = document.getElementById('dlBanner');
      if (!banner) return;
      const t = state.activeTask;
      const isDl = t && t.type === 'install' && (t.status === 'running' || t.status === 'paused');
      banner.classList.toggle('visible', Boolean(isDl));
      banner.classList.toggle('expanded', Boolean(isDl && state.dlExpanded));
      if (!isDl) return;

      const game = (state.allGames || []).find((g) => String(g.id) === String(t.gameId));
      const pct = t.percent || 0;
      const paused = t.status === 'paused';
      document.getElementById('dlBannerTitle').textContent = (paused ? '⏸ Pausado: ' : '⬇ Descargando: ') + (game?.title || ('Juego #' + t.gameId));
      document.getElementById('dlBannerPct').textContent = pct + '%';
      document.getElementById('dlBannerFill').style.width = pct + '%';
      document.getElementById('dlExpandBtn').textContent = state.dlExpanded ? '▲ Ocultar tamaño' : '▼ Ver tamaño';
      document.getElementById('dlPauseBtn').textContent = paused ? '▶ Reanudar' : '⏸ Pausar';
      const totalFallback = game?.size_bytes ? fmtBytes(game.size_bytes) : '';
      const sizeText = t.downloadedText
        ? (t.downloadedText + (t.totalText ? ' / ' + t.totalText : (totalFallback ? ' / ' + totalFallback : '')))
        : (totalFallback ? 'Total estimado: ' + totalFallback : 'Calculando tamaño...');
      document.getElementById('dlBannerSize').textContent = '📦 Tamaño: ' + sizeText;
      const lastLog = (t.logs || []).slice(-1)[0] || '';
      document.getElementById('dlBannerLastLog').textContent = lastLog;
    }

    async function togglePauseDownload() {
      if (!state.activeTask) return;
      const isPaused = state.activeTask.status === 'paused';
      const endpoint = isPaused ? '/resume' : '/pause';
      const res = await api('/launcher/api/task/' + state.activeTask.id + endpoint, { method: 'POST' });
      if (res.task) state.activeTask = res.task;
      renderDownloadBanner();
      renderCarousel();
      if (state.activeTask.status === 'running') pollTask();
    }

    async function cancelActiveDownload() {
      if (!state.activeTask) return;
      if (!confirm('¿Cancelar la descarga actual? (Si reanudás después, continúa desde donde quedó)')) return;
      const res = await api('/launcher/api/task/' + state.activeTask.id + '/cancel', { method: 'POST' });
      if (res.task) state.activeTask = res.task;
      renderDownloadBanner();
      renderCarousel();
    }

    async function runAction(type, gameId, conflictPolicy = 'newest', extra = {}) {
      const res = await api('/launcher/api/action', {
        method: 'POST', headers: {'Content-Type':'application/json'},
        body: JSON.stringify({ type, gameId, conflictPolicy, ...extra })
      });
      state.activeTask = res.task;
      const game = (state.allGames || []).find((g) => String(g.id) === String(gameId));
      document.getElementById('taskTitle').textContent =
        (type === 'play' ? '▶ Jugando (Cloud Sync)' : '⬇ Instalando') + ' — ' + (game?.title || ('Juego #' + gameId));
      if (type !== 'install') openModal('taskModal');
      renderDownloadBanner();
      pollTask();
    }

    async function moveInstalledGame() {
      if (!optionGameId) return;
      const inp = document.getElementById('optMoveTargetInput');
      const msg = document.getElementById('optMoveMsg');
      const targetBaseDir = inp ? inp.value.trim() : '';
      if (!targetBaseDir) {
        if (msg) msg.textContent = '⚠ Elegí o escribí la carpeta destino primero.';
        return;
      }
      const entry = state.installed[String(optionGameId)];
      if (!entry?.dir) {
        if (msg) msg.textContent = '⚠ Este juego no tiene carpeta local registrada.';
        return;
      }
      if (!confirm('¿Mover la carpeta del juego a:\\n' + targetBaseDir + '\\n\\n(GameFin actualizará automáticamente la ruta y el ejecutable)')) return;
      if (msg) msg.textContent = '📦 Iniciando traslado...';
      const res = await api('/launcher/api/move-install', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ gameId: optionGameId, targetBaseDir }),
      });
      if (res.error) {
        if (msg) msg.textContent = '✖ ' + res.error;
        return;
      }
      state.activeTask = res.task;
      const game = (state.allGames || []).find((g) => String(g.id) === String(optionGameId));
      document.getElementById('taskTitle').textContent = '📦 Moviendo juego — ' + (game?.title || ('Juego #' + optionGameId));
      closeModals();
      openModal('taskModal');
      pollTask();
    }

    async function pollTask() {
      if (!state.activeTask) return;
      const res = await api('/launcher/api/task/' + state.activeTask.id);
      if (!res.task) return;
      state.activeTask = res.task;
      const pct = res.task.percent || 0;
      document.getElementById('taskLog').textContent = (res.task.logs || []).join('\\n') || 'Iniciando...';
      document.getElementById('taskStatus').textContent =
        res.task.status === 'running'
          ? 'En progreso... ' + pct + '%'
          : res.task.status === 'paused'
          ? '⏸ Descarga en pausa (' + pct + '%)'
          : res.task.status === 'cancelled'
          ? '✖ Descarga cancelada'
          : (res.task.status === 'done' ? '✓ Completado (100%)' : '✖ Error');
      const fill = document.getElementById('taskProgressFill');
      if (fill) fill.style.width = pct + '%';
      const sz = document.getElementById('taskSizeInfo');
      if (sz) sz.textContent = res.task.downloadedText ? (res.task.downloadedText + (res.task.totalText ? ' / ' + res.task.totalText : '')) : '';
      const isDlActive = res.task.type === 'install' && (res.task.status === 'running' || res.task.status === 'paused');
      const pBtn = document.getElementById('taskPauseBtn');
      const cBtn = document.getElementById('taskCancelBtn');
      if (pBtn) { pBtn.style.display = isDlActive ? 'inline-flex' : 'none'; pBtn.textContent = res.task.status === 'paused' ? '▶ Reanudar' : '⏸ Pausar'; }
      if (cBtn) cBtn.style.display = isDlActive ? 'inline-flex' : 'none';
      renderDownloadBanner();
      renderCarousel();
      if (res.task.status === 'running') {
        const sbox = document.getElementById('taskSaveSuggestBox');
        if (sbox) sbox.style.display = 'none';
        setTimeout(pollTask, 650);
      } else if (res.task.status === 'done') {
        pulseGamepad(75, 0.28, 0.14);
        if (res.task.type === 'self-update') {
          document.getElementById('taskStatus').textContent = '🔄 Reiniciando GameFin Duo con la nueva versión...';
          const waitForRestart = async (tries = 0) => {
            if (tries > 25) { window.location.reload(); return; }
            try {
              const stRes = await fetch('/launcher/api/state', { cache: 'no-store' });
              if (stRes.ok && tries >= 3) { window.location.reload(); return; }
            } catch {}
            setTimeout(() => waitForRestart(tries + 1), 1000);
          };
          setTimeout(() => waitForRestart(0), 2500);
          return;
        }
        await loadGames();
        if (res.task.type === 'play' && res.task.gameId) {
          const played = (state.allGames || []).find((g) => String(g.id) === String(res.task.gameId));
          const hasHint = Boolean(played && played.save_path_hint && played.save_path_hint.trim());
          if (!hasHint) {
            checkPostSessionSave(res.task.gameId);
          }
        }
      }
    }

    async function checkPostSessionSave(gameId) {
      const sbox = document.getElementById('taskSaveSuggestBox');
      if (!sbox) return;
      try {
        const det = await api('/launcher/api/games/' + gameId + '/detect-saves-smart', { method: 'POST' });
        const best = (det.suggestions || []).find((s) => s.existsOnDisk && s.fileCount > 0);
        if (!best) return;
        window._postSessionSave = { gameId, path: best.path };
        sbox.style.display = 'flex';
        sbox.innerHTML =
          '<div style="display:flex;flex-direction:column;gap:2px;min-width:0">' +
          '<strong style="font-size:12px;color:#34d399">✨ Partida detectada al cerrar el juego (' + best.fileCount + ' arch. • ' + fmtBytes(best.totalBytes || 0) + ')</strong>' +
          '<span style="font-family:monospace;font-size:11px;word-break:break-all;color:var(--hyb-text)">' + escHtml(best.path) + '</span>' +
          '</div>' +
          '<button class="action-btn" style="padding:7px 12px;font-size:12px" onclick="applyPostSessionSave()">💾 Guardar ruta y subir</button>';
      } catch {}
    }

    async function applyPostSessionSave() {
      const ps = window._postSessionSave;
      if (!ps || !ps.gameId || !ps.path) return;
      const sbox = document.getElementById('taskSaveSuggestBox');
      if (sbox) sbox.style.display = 'none';
      await api('/launcher/api/games/' + ps.gameId, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ save_path_hint: ps.path }),
      });
      await loadGames();
      runAction('save-push', ps.gameId);
    }

    // Right-click / Options & SteamGridDB Cover Editor
    let optionGameId = null;
    function openGameOptions(idx) {
      if (typeof idx === 'number' && idx >= 0 && idx < state.games.length) {
        state.selectedIndex = idx;
        renderCarousel();
      }
      const g = state.games[state.selectedIndex];
      if (!g) return;
      optionGameId = g.id;
      const instEntry = state.installed[String(g.id)] || null;
      const isInst = Boolean(instEntry);
      document.getElementById('optGameHeader').textContent = '⋮ Opciones — ' + g.title;
      document.getElementById('optSgdbQuery').value = g.title || '';
      document.getElementById('optSgdbResults').innerHTML = '';
      document.getElementById('optSgdbMsg').textContent = 'Tocá Buscar para elegir una carátula HD 600×900 desde SteamGridDB.';
      document.getElementById('optTitleInput').value = g.title || '';
      document.getElementById('optPlatformInput').value = g.platform || 'PC';
      document.getElementById('optCollectionInput').value = g.collection_tag || '';
      document.getElementById('optCoverUrlInput').value = g.cover_url || '';
      const spEl = document.getElementById('optSavePathInput');
      if (spEl) spEl.value = g.save_path_hint || instEntry?.savePath || '';
      const swEl = document.getElementById('optSteamWrapCmd');
      if (swEl) swEl.value = '~/.local/bin/gamefin-steam-wrap ' + g.id + ' -- %command%';
      document.getElementById('optSaveMsg').textContent = '';
      document.getElementById('optUninstallBtn').style.display = isInst ? 'inline-flex' : 'none';
      const updBtn = document.getElementById('optUpdateGameBtn');
      const updVer = getGameUpdateVersion(g, instEntry);
      if (updBtn) {
        if (updVer) {
          updBtn.style.display = 'inline-flex';
          updBtn.textContent = '⬆ Actualizar a ' + updVer;
        } else {
          updBtn.style.display = 'none';
        }
      }
      const bakBox = document.getElementById('optLocalBackupsList');
      if (bakBox) {
        bakBox.style.display = 'none';
        bakBox.innerHTML = '';
      }
      const cloudBox = document.getElementById('optCloudSavesList');
      if (cloudBox) {
        cloudBox.style.display = 'none';
        cloudBox.innerHTML = '';
      }
      const locSec = document.getElementById('optInstallLocationSection');
      if (locSec) {
        locSec.style.display = isInst && instEntry?.dir ? 'flex' : 'none';
        if (isInst && instEntry?.dir) {
          const verTxt = instEntry.installedVersion ? (' • Versión instalada: ' + instEntry.installedVersion) : '';
          document.getElementById('optCurrentInstallPath').textContent = '📁 Ubicación actual: ' + instEntry.dir + verTxt;
          document.getElementById('optMoveTargetInput').value = state.installDir || '';
          document.getElementById('optMoveMsg').textContent =
            instEntry.store === 'Steam'
              ? 'ℹ Nota: este juego es de Steam; si lo movés acá, recordá actualizar la biblioteca de Steam si hace falta.'
              : 'Elegí la carpeta padre destino (se moverá la carpeta completa y se actualizará el acceso automáticamente).';
          loadInstallExtras(g.id, instEntry.dir);
        }
      }
      openModal('gameOptionsModal');
    }

    function updateOptionGameVersion() {
      if (!optionGameId) return;
      const g = (state.allGames || []).find((x) => String(x.id) === String(optionGameId));
      const inst = state.installed[String(optionGameId)];
      if (!g) return;
      const updVer = getGameUpdateVersion(g, inst);
      if (!confirm('¿Descargar e instalar la actualización ' + (updVer || '') + ' de "' + g.title + '" desde el servidor?\\n(Tus partidas guardadas NO se borran)')) return;
      const destDir = inst?.dir ? inst.dir.replace(/[\\\\/][^\\\\/]+$/, '') : (state.installDir || '');
      closeModals();
      runAction('install', g.id, 'cloud', { destDir, saveDefaultDir: false });
    }

    async function toggleCloudSavesList() {
      if (!optionGameId) return;
      const box = document.getElementById('optCloudSavesList');
      if (!box) return;
      if (box.style.display === 'flex') {
        box.style.display = 'none';
        return;
      }
      box.style.display = 'flex';
      box.innerHTML = '<span style="font-size:12px;color:var(--hyb-muted)">Consultando versiones en la tablet / Google Drive...</span>';
      try {
        const res = await api('/launcher/api/cloud-saves/' + optionGameId);
        const list = res.saves || [];
        if (!list.length) {
          box.innerHTML = '<span style="font-size:12px;color:var(--hyb-muted)">Todavía no hay partidas guardadas en la nube para este juego.</span>';
          return;
        }
        box.innerHTML = list.slice(0, 15).map((s) => {
          const dt = s.created_at ? new Date(s.created_at).toLocaleString() : ('Save #' + s.id);
          const dev = s.device_name || 'Nube';
          const driveBadge = s.drive_file_id ? ' • ☁ Drive' : '';
          return '<div style="display:flex;align-items:center;justify-content:space-between;gap:8px;padding:6px 8px;border-radius:8px;background:rgba(0,164,220,0.08)">' +
            '<div style="min-width:0;font-size:12px">' +
              '<strong>☁ ' + escHtml(dt) + '</strong>' +
              '<div style="font-size:11px;color:var(--hyb-muted);overflow:hidden;text-overflow:ellipsis;white-space:nowrap">' +
                escHtml(dev) + ' • ' + fmtBytes(s.size_bytes || 0) + driveBadge + (s.notes ? (' • ' + escHtml(s.notes)) : '') +
              '</div>' +
            '</div>' +
            '<button class="action-btn sec" style="padding:5px 10px;font-size:12px;white-space:nowrap" onclick="restoreCloudSave(' + Number(s.id) + ', ' + JSON.stringify(dt) + ')">⬇ Restaurar</button>' +
          '</div>';
        }).join('');
      } catch (err) {
        box.innerHTML = '<span style="font-size:12px;color:#f87171">✖ Error: ' + escHtml(err.message) + '</span>';
      }
    }

    function restoreCloudSave(saveId, label) {
      if (!optionGameId || !saveId) return;
      if (!confirm('¿Descargar y restaurar la partida de la nube del ' + label + '?\\n(Se creará un respaldo local de tu partida actual antes de reemplazar)')) return;
      closeModals();
      runAction('save-pull', optionGameId, 'cloud', { saveId });
    }

    async function toggleLocalBackupsList() {
      if (!optionGameId) return;
      const box = document.getElementById('optLocalBackupsList');
      if (!box) return;
      if (box.style.display === 'flex') {
        box.style.display = 'none';
        return;
      }
      box.style.display = 'flex';
      box.innerHTML = '<span style="font-size:12px;color:var(--hyb-muted)">Buscando respaldos locales (.gamefin-bak-*)...</span>';
      try {
        const res = await api('/launcher/api/local-backups/' + optionGameId);
        const list = res.backups || [];
        window._optLocalBackups = list;
        if (!list.length) {
          box.innerHTML = '<span style="font-size:12px;color:var(--hyb-muted)">No hay respaldos locales todavía (se crean automáticamente cada vez que GameFin baja un save de la nube).</span>';
          return;
        }
        box.innerHTML = list.map((b, i) => {
          const dt = b.mtimeMs ? new Date(b.mtimeMs).toLocaleString() : b.name;
          return '<div style="display:flex;align-items:center;justify-content:space-between;gap:8px;padding:6px 8px;border-radius:8px;background:rgba(255,255,255,0.04)">' +
            '<div style="min-width:0;font-size:12px">' +
              '<strong>🕒 ' + escHtml(dt) + '</strong>' +
              '<div style="font-size:11px;color:var(--hyb-muted);overflow:hidden;text-overflow:ellipsis;white-space:nowrap">' +
                escHtml(b.name) + ' • ' + fmtBytes(b.sizeBytes || 0) +
              '</div>' +
            '</div>' +
            '<button class="action-btn sec" style="padding:5px 10px;font-size:12px;white-space:nowrap" onclick="restoreLocalBackup(' + i + ')">↩ Restaurar</button>' +
          '</div>';
        }).join('');
      } catch (err) {
        box.innerHTML = '<span style="font-size:12px;color:#f87171">✖ Error: ' + escHtml(err.message) + '</span>';
      }
    }

    async function restoreLocalBackup(idx) {
      const list = window._optLocalBackups || [];
      const item = list[idx];
      if (!item) return;
      const dt = item.mtimeMs ? new Date(item.mtimeMs).toLocaleString() : item.name;
      if (!confirm('¿Restaurar el respaldo local del ' + dt + '?\\nSe guardará una copia de seguridad de tu partida actual antes de sobrescribir.')) return;
      const msg = document.getElementById('optSaveMsg');
      if (msg) msg.textContent = '↩ Restaurando respaldo local...';
      try {
        const res = await api('/launcher/api/local-backups/restore', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ backupPath: item.path, targetDir: item.targetDir }),
        });
        if (res.error) {
          if (msg) msg.textContent = '✖ ' + res.error;
        } else {
          if (msg) msg.textContent = '✓ Respaldo restaurado (' + (res.restoredFiles || 0) + ' archivos). Ya podés abrir el juego.';
          document.getElementById('optLocalBackupsList').style.display = 'none';
        }
      } catch (err) {
        if (msg) msg.textContent = '✖ ' + err.message;
      }
    }

    async function loadInstallExtras(gameId, baseDir) {
      const bar = document.getElementById('optExtrasBar');
      if (!bar) return;
      window._optExtrasPaths = { root: baseDir };
      const canUploadToServer = !state.activeUser || Boolean(state.activeUser.is_admin);
      const baseBtns = [
        '<button class="action-btn sec" onclick="openLocalFolder(window._optExtrasPaths.root)">📂 Abrir carpeta</button>',
        '<button class="action-btn sec" onclick="packInstalledGameZip()">🗜️ Empaquetar .zip</button>',
      ];
      if (canUploadToServer) {
        baseBtns.push(
          '<button class="action-btn sec" onclick="packAndUploadGameZip()" title="Empaqueta el juego en .zip, lo sube por Wi-Fi a tu tablet y borra el temporal">📦➜📡 Empaquetar y subir</button>',
          '<button class="action-btn sec" onclick="uploadZipToServerUi()">📡 Enviar .zip al servidor</button>'
        );
      }
      bar.innerHTML = baseBtns.join('');
      try {
        const res = await api('/launcher/api/install-extras/' + gameId);
        const btns = [...baseBtns];
        const isos = res.isos || [];
        if (isos.length > 0) {
          btns.push('<button class="action-btn" style="background:linear-gradient(135deg,#059669,#00a4dc)" onclick="closeModals();runAction(\\'install-iso\\', optionGameId)">⚡ Instalar desde ISO (+ Updates)</button>');
        }
        isos.slice(0, 2).forEach((iso, idx) => {
          const key = 'iso_' + idx;
          window._optExtrasPaths[key] = iso.path;
          const label = isos.length === 1 ? '💿 Montar ISO' : ('💿 Montar ' + escHtml(iso.name));
          btns.push('<button class="action-btn sec" onclick="mountLocalIso(window._optExtrasPaths[\\'' + key + '\\'])" title="' + escHtml(iso.name) + '">' + label + '</button>');
        });
        const extras = res.subfolders || [];
        extras.forEach((sf, idx) => {
          const key = 'sub_' + idx;
          window._optExtrasPaths[key] = sf.path;
          const icon = sf.kind === 'dlc' ? '🎁' : '🔄';
          btns.push('<button class="action-btn sec" onclick="openLocalFolder(window._optExtrasPaths[\\'' + key + '\\'])">' + icon + ' Abrir ' + escHtml(sf.name) + '</button>');
        });
        bar.innerHTML = btns.join('');
      } catch {}
    }

    async function pickServerLibraryId(libs) {
      if (libs.length === 1) return libs[0].id;
      const choices = libs.map((l, i) => {
        const isDrv = l.kind === 'gdrive' || String(l.path || '').startsWith('gdrive://');
        return (i + 1) + '. ' + (isDrv ? '☁️ ' : '💾 ') + l.name + ' (' + (isDrv ? 'Google Drive' : l.path) + ')';
      }).join('\\n');
      const pickedIdx = prompt('Elegí el número de biblioteca destino (Disco USB o Google Drive):\\n' + choices, '1');
      if (!pickedIdx) return null;
      const idxNum = Number(pickedIdx) - 1;
      return libs[idxNum] ? libs[idxNum].id : libs[0].id;
    }

    async function packAndUploadGameZip() {
      if (!optionGameId) return;
      const msg = document.getElementById('optMoveMsg');
      try {
        const libsRes = await api('/launcher/api/libraries');
        const libs = libsRes.libraries || [];
        if (!libs.length) {
          if (msg) msg.textContent = '✖ No se encontraron bibliotecas en el servidor. Agregá una carpeta primero en la app de la tablet.';
          return;
        }
        const libId = await pickServerLibraryId(libs);
        if (!libId) return;
        const versionInput = prompt('Versión del juego (opcional, ej: v1.06 — dejalo vacío si no querés agregar versión):', '');
        if (versionInput === null) return;
        const fastCompress = confirm('¿Usar compresión rápida para ahorrar espacio?\\n\\n• Aceptar = Compresión rápida (ahorra GB)\\n• Cancelar = Sin compresión / Store (súper rápido)');
        const res = await api('/launcher/api/pack-and-upload', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            gameId: optionGameId,
            libraryId: libId,
            storeOnly: !fastCompress,
            version: versionInput.trim(),
            deleteAfter: true,
          }),
        });
        if (res.error) {
          if (msg) msg.textContent = '✖ ' + res.error;
          return;
        }
        state.activeTask = res.task;
        document.getElementById('taskTitle').textContent = '📦➜📡 Empaquetando y subiendo a tu servidor...';
        closeModals();
        openModal('taskModal');
        pollTask();
      } catch (err) {
        if (msg) msg.textContent = '✖ ' + err.message;
      }
    }

    async function uploadZipToServerUi() {
      const msg = document.getElementById('optMoveMsg');
      try {
        const libsRes = await api('/launcher/api/libraries');
        const libs = libsRes.libraries || [];
        if (!libs.length) {
          if (msg) msg.textContent = '✖ No se encontraron bibliotecas en el servidor. Agregá una carpeta primero en la app de la tablet.';
          return;
        }
        const picked = await openFolderBrowserModal(state.installDir || '', '📡 Elegí el archivo .zip para enviar por Wi-Fi', '.zip');
        if (picked.cancelled || !picked.path) return;
        const libId = await pickServerLibraryId(libs);
        if (!libId) return;
        const res = await api('/launcher/api/upload-zip', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ zipPath: picked.path, libraryId: libId }),
        });
        if (res.error) {
          if (msg) msg.textContent = '✖ ' + res.error;
          return;
        }
        state.activeTask = res.task;
        document.getElementById('taskTitle').textContent = '📡 Enviando .zip al servidor por Wi-Fi (resumible)...';
        closeModals();
        openModal('taskModal');
        pollTask();
      } catch (err) {
        if (msg) msg.textContent = '✖ ' + err.message;
      }
    }

    async function packInstalledGameZip() {
      if (!optionGameId) return;
      const msg = document.getElementById('optMoveMsg');
      const picked = await openFolderBrowserModal(state.installDir || '', '📂 Elegí dónde guardar el .zip portable');
      if (picked.cancelled || !picked.path) {
        if (msg) msg.textContent = '';
        return;
      }
      const outputDir = picked.path;
      if (!outputDir || !outputDir.trim()) return;
      const versionInput = prompt('Versión del juego (opcional, ej: v1.06 — dejalo vacío si no querés agregar versión):', '');
      if (versionInput === null) return;
      const fastCompress = confirm('¿Usar compresión rápida para ahorrar espacio?\\n\\n• Aceptar = Compresión rápida (ahorra GB)\\n• Cancelar = Sin compresión / Store (súper rápido)');
      const res = await api('/launcher/api/pack-zip', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          gameId: optionGameId,
          outputDir: outputDir.trim(),
          storeOnly: !fastCompress,
          version: versionInput.trim(),
        }),
      });
      if (res.error) {
        if (msg) msg.textContent = '✖ ' + res.error;
        return;
      }
      state.activeTask = res.task;
      const game = (state.allGames || []).find((g) => String(g.id) === String(optionGameId));
      document.getElementById('taskTitle').textContent = '🗜️ Empaquetando .zip portable — ' + (game?.title || ('Juego #' + optionGameId));
      closeModals();
      openModal('taskModal');
      pollTask();
    }

    async function openLocalFolder(targetPath) {
      if (!targetPath) return;
      const msg = document.getElementById('optMoveMsg');
      const res = await api('/launcher/api/open-folder', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: targetPath }),
      });
      if (msg) msg.textContent = res.error ? ('✖ ' + res.error) : ('✓ Abriendo carpeta: ' + targetPath);
    }

    async function mountLocalIso(isoPath) {
      if (!isoPath) return;
      const msg = document.getElementById('optMoveMsg');
      if (msg) msg.textContent = '💿 Montando imagen ISO...';
      const res = await api('/launcher/api/mount-iso', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: isoPath }),
      });
      if (msg) msg.textContent = res.error ? ('✖ ' + res.error) : ('✓ ' + (res.message || 'ISO montada correctamente.'));
    }

    function moveOptionGame(dir) {
      moveFocusedGame(dir);
    }

    async function searchLauncherSgdb() {
      const q = document.getElementById('optSgdbQuery').value.trim();
      const provider = document.getElementById('optMetaProvider').value || 'steamgriddb';
      if (!q) return;
      document.getElementById('optSgdbMsg').textContent = '🔍 Buscando en ' + provider + '...';
      document.getElementById('optSgdbResults').innerHTML = '';
      const res = await api('/launcher/api/metadata/search?q=' + encodeURIComponent(q) + '&provider=' + encodeURIComponent(provider));
      if (res.error) {
        document.getElementById('optSgdbMsg').textContent = '✖ ' + res.error;
        return;
      }
      const list = res.results || [];
      if (!list.length) {
        document.getElementById('optSgdbMsg').textContent = 'Sin resultados. Probá otro nombre o cambiá de proveedor.';
        return;
      }
      document.getElementById('optSgdbMsg').textContent = 'Tocá una carátula para aplicarla al instante:';
      window._sgdbHits = list;
      document.getElementById('optSgdbResults').innerHTML = list.map((r, i) => \`
        <button type="button" onclick="applyLauncherCover(\${i})"
                style="display:flex;flex-direction:column;gap:5px;padding:6px;border-radius:10px;background:var(--hyb-bg);border:1px solid var(--hyb-separator);cursor:pointer;text-align:left;color:var(--hyb-fg)">
          \${(r.cover_url || r.header_url)
            ? \`<img src="\${escHtml(r.cover_url || r.header_url)}" style="width:100%;aspect-ratio:2/3;object-fit:cover;border-radius:7px" />\`
            : \`<div style="width:100%;aspect-ratio:2/3;display:flex;align-items:center;justify-content:center;font-size:11px;color:var(--hyb-muted)">Sin imagen</div>\`}
          <span style="font-size:11px;font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;width:100%">\${escHtml(r.title)}</span>
        </button>\`).join('');
    }

    async function applyLauncherCover(hitIdx) {
      const hit = (window._sgdbHits || [])[hitIdx];
      if (!hit || !optionGameId) return;
      document.getElementById('optSgdbMsg').textContent = '💾 Guardando carátula en el servidor...';
      const res = await api('/launcher/api/games/' + optionGameId, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          cover_url: hit.cover_url || hit.header_url || '',
          backdrop_url: hit.backdrop_url || '',
        }),
      });
      if (res.error) {
        document.getElementById('optSgdbMsg').textContent = '✖ ' + res.error;
        return;
      }
      document.getElementById('optCoverUrlInput').value = hit.cover_url || hit.header_url || '';
      document.getElementById('optSgdbMsg').textContent = '✓ Carátula actualizada y guardada.';
      await loadGames();
    }

    async function saveLauncherGameMeta() {
      if (!optionGameId) return;
      document.getElementById('optSaveMsg').textContent = 'Guardando...';
      const spEl = document.getElementById('optSavePathInput');
      const res = await api('/launcher/api/games/' + optionGameId, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          title: document.getElementById('optTitleInput').value.trim(),
          platform: document.getElementById('optPlatformInput').value.trim() || 'PC',
          collection_tag: document.getElementById('optCollectionInput').value,
          cover_url: document.getElementById('optCoverUrlInput').value.trim(),
          save_path_hint: spEl ? spEl.value.trim() : undefined,
        }),
      });
      if (res.error) {
        document.getElementById('optSaveMsg').textContent = '✖ ' + res.error;
        return;
      }
      document.getElementById('optSaveMsg').textContent = '✓ Cambios guardados.';
      await loadGames();
    }

    async function detectSavePathsSmart() {
      if (!optionGameId) return;
      const box = document.getElementById('optSmartSavesList');
      const btn = document.getElementById('optAiDetectSaveBtn');
      if (!box) return;
      box.style.display = 'flex';
      box.innerHTML = '<span style="font-size:12px;color:#c084fc">✨ Escaneando disco local + consultando base/IA...</span>';
      if (btn) btn.disabled = true;
      try {
        const res = await api('/launcher/api/games/' + optionGameId + '/detect-saves-smart', { method: 'POST' });
        if (res.error) {
          box.innerHTML = '<span style="font-size:12px;color:#f87171">✖ ' + escHtml(res.error) + '</span>';
          return;
        }
        const items = res.suggestions || [];
        if (!items.length) {
          box.innerHTML = '<span style="font-size:12px;color:var(--hyb-muted)">No se encontraron rutas sugeridas ni en disco.' + (res.aiError ? ' (IA: ' + escHtml(res.aiError) + ')' : '') + '</span>';
          return;
        }
        let html = '<div style="font-size:11px;color:#c084fc;display:flex;justify-content:space-between;align-items:center">' +
          '<span>✨ Rutas detectadas (clic para aplicar y guardar):</span>' +
          '<button class="action-btn sec" style="padding:2px 8px;font-size:11px" onclick="hideSmartSavesList()">✕</button>' +
          '</div>';
        items.forEach((s, idx) => {
          const badge = s.existsOnDisk
            ? '<span style="color:#34d399;font-weight:700">✅ ENCONTRADA (' + s.fileCount + ' arch. • ' + fmtBytes(s.totalBytes || 0) + ')</span>'
            : '<span style="color:#c084fc">' + (s.source === 'ai' ? '✨ IA' : '📚 Base') + '</span>';
          html += '<button class="action-btn sec" style="text-align:left;justify-content:flex-start;flex-direction:column;align-items:flex-start;gap:2px;padding:7px 10px" data-save-idx="' + idx + '" onclick="applySmartSavePath(' + idx + ')">' +
            '<div style="font-size:11px;display:flex;gap:8px;align-items:center">' + badge + (s.label ? '<span style="color:var(--hyb-muted)">' + escHtml(s.label) + '</span>' : '') + '</div>' +
            '<div style="font-family:monospace;font-size:11px;word-break:break-all">' + escHtml(s.path) + '</div>' +
            '</button>';
        });
        window._smartSaveSuggestions = items;
        box.innerHTML = html;
      } catch (e) {
        box.innerHTML = '<span style="font-size:12px;color:#f87171">✖ Error: ' + escHtml(e.message || e) + '</span>';
      } finally {
        if (btn) btn.disabled = false;
      }
    }

    function hideSmartSavesList() {
      const box = document.getElementById('optSmartSavesList');
      if (box) box.style.display = 'none';
    }

    async function applySmartSavePath(idx) {
      const s = (window._smartSaveSuggestions || [])[idx];
      if (!s || !s.path) return;
      const spEl = document.getElementById('optSavePathInput');
      if (spEl) spEl.value = s.path;
      hideSmartSavesList();
      await saveLauncherGameMeta();
    }

    let collectionFilter = 'all';
    function setCollectionFilter(f) {
      collectionFilter = f;
      renderAllGrid();
    }

    function renderAllGrid() {
      const q = (document.getElementById('searchInput').value || '').trim().toLowerCase();
      let list = state.games.map((g, idx) => ({ g, idx }));
      if (collectionFilter === 'recent') {
        list = list.filter(({ g }) => g.last_played_at || g.playtime_seconds > 0)
          .sort((a, b) => String(b.g.last_played_at || '').localeCompare(String(a.g.last_played_at || '')));
      } else if (collectionFilter !== 'all') {
        list = list.filter(({ g }) => (g.collection_tag || '').toLowerCase() === collectionFilter);
      }
      list = list.filter(({ g }) => !q || g.title.toLowerCase().includes(q) || (g.platform || '').toLowerCase().includes(q));
      document.getElementById('allGrid').innerHTML = list.map(({ g, idx }) => {
        const c = coverUrlOf(g);
        const hrs = g.playtime_seconds ? ' • ' + (g.playtime_seconds / 3600).toFixed(1) + 'h' : '';
        return \`
          <div class="mini-tile" onclick="selectIndex(\${idx});closeModals()">
            \${c ? \`<img src="\${c}" loading="lazy" />\` : \`<div style="aspect-ratio:1/1;display:flex;align-items:center;justify-content:center;padding:10px;text-align:center;font-size:12px">\${g.title}</div>\`}
            <div class="mini-name">\${g.title}\${hrs}</div>
          </div>\`;
      }).join('') || '<p style="color:var(--hyb-muted)">Sin resultados en esta colección.</p>';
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
        document.getElementById('streamPowerPin').value = cfg.powerPin || '';
        document.getElementById('streamAutoSleep').checked = Boolean(cfg.autoSleepOnExit);
        const ml = state.streaming.moonlight;
        const sun = state.streaming.sunshine;
        const isWin = state.streaming.platform === 'win32';
        const hostName = sun.flavor === 'apollo' ? 'Apollo' : sun.flavor === 'sunshine' ? 'Sunshine' : (isWin ? 'Apollo' : 'Sunshine');
        document.getElementById('streamStatusBox').innerHTML =
          'Moonlight (Cliente): <strong style="color:' + (ml.installed ? '#34d399' : '#fbbf24') + '">' +
          (ml.installed ? '✓ Instalado (' + ml.mode + ')' : 'No instalado') +
          '</strong> &nbsp;|&nbsp; ' + hostName + ' (Host PC): <strong style="color:' + (sun.installed ? '#34d399' : '#fbbf24') + '">' +
          (sun.installed ? '✓ Instalado' : 'No instalado') + '</strong>';
        const bApollo = document.getElementById('btnInstallApollo');
        const bOpt = document.getElementById('btnOptimizeApollo');
        const bSun = document.getElementById('btnInstallSunshine');
        if (bApollo) bApollo.style.display = isWin ? '' : 'none';
        if (bOpt) bOpt.style.display = isWin ? '' : 'none';
        if (bSun) bSun.style.display = isWin ? 'none' : '';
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
          powerPin: document.getElementById('streamPowerPin').value.trim(),
          autoSleepOnExit: document.getElementById('streamAutoSleep').checked,
        }),
      });
      await loadStreamingStatus();
      document.getElementById('streamNotice').textContent =
        '✓ Guardado (LAN + Tailscale Auto-Switch + WoL + Suspensión remota).';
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

    async function sleepHostPc() {
      if (!confirm('¿Suspender tu PC Gamer remotamente ahora?')) return;
      document.getElementById('streamNotice').textContent = '🌙 Enviando orden de suspensión segura...';
      const res = await api('/launcher/api/streaming/sleep', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'sleep', pin: document.getElementById('streamPowerPin').value.trim() }),
      });
      document.getElementById('streamNotice').textContent = res.error
        ? '✖ ' + res.error
        : '🌙 ' + (res.message || 'PC Host entrando en suspensión.');
    }

    let lastDiag = null;
    async function diagnoseStreamNet() {
      const box = document.getElementById('streamDiagBox');
      box.style.display = 'block';
      box.textContent = '📶 Midiendo latencia LAN / Tailscale (Direct P2P vs DERP Relay)...';
      const d = await api('/launcher/api/streaming/diagnose');
      lastDiag = d;
      box.innerHTML =
        '<div><strong>' + d.summary + '</strong></div>' +
        '<div style="margin-top:6px;display:flex;gap:8px;align-items:center;flex-wrap:wrap">' +
        '<span>LAN: ' + (d.lanLatencyMs != null ? d.lanLatencyMs + ' ms' : 'Offline') + '</span> • ' +
        '<span>Tailscale: ' + (d.tsLatencyMs != null ? d.tsLatencyMs + ' ms' : 'Offline') + '</span>' +
        (d.tailscale?.mode && d.tailscale.mode !== 'unknown' ? ' • <span>Modo TS: ' + d.tailscale.mode + '</span>' : '') +
        '<button class="action-btn" style="padding:4px 10px;font-size:12px" onclick="applyDiagBitrate()">✨ Aplicar recomendado</button>' +
        '</div>';
    }

    async function applyDiagBitrate() {
      if (!lastDiag) return;
      if (lastDiag.activeMode === 'tailscale') {
        document.getElementById('streamRemoteBitrate').value = String(lastDiag.recommendedBitrateKbps);
        document.getElementById('streamRemoteRes').value = lastDiag.recommendedResolution;
        document.getElementById('streamRemoteCodec').value = lastDiag.recommendedCodec;
      } else {
        document.getElementById('streamBitrate').value = String(lastDiag.recommendedBitrateKbps);
        document.getElementById('streamRes').value = lastDiag.recommendedResolution;
      }
      await saveStreamCfg();
    }

    async function addGameFinToSteam() {
      document.getElementById('steamShortcutMsg').textContent = 'Agregando GameFin Duo a Steam Gaming Mode...';
      const res = await api('/launcher/api/steam/add-launcher', { method: 'POST' });
      document.getElementById('steamShortcutMsg').textContent = res.error ? '✖ ' + res.error : res.message;
    }

    async function syncAllSteamLaunchOptions() {
      document.getElementById('steamShortcutMsg').textContent = '⚡ Instalando ~/.local/bin/gamefin-steam-wrap y configurando parámetros en Steam...';
      const res = await api('/launcher/api/steam/sync-launch-options', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      document.getElementById('steamShortcutMsg').textContent = res.error ? '✖ ' + res.error : res.message;
    }

    function copySteamWrapCmd() {
      const el = document.getElementById('optSteamWrapCmd');
      if (!el) return;
      navigator.clipboard?.writeText(el.value).catch(() => { el.select(); document.execCommand('copy'); });
      document.getElementById('optSaveMsg').textContent = '📋 Copiado! Pegalo en Steam → Propiedades → Parámetros de lanzamiento.';
    }

    async function addOptionGameToSteam() {
      if (!optionGameId) return;
      document.getElementById('optSaveMsg').textContent = '🎮 Configurando juego en Steam con Cloud Saves automático...';
      const res = await api('/launcher/api/steam/add-game', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ gameId: optionGameId }),
      });
      document.getElementById('optSaveMsg').textContent = res.error ? '✖ ' + res.error : res.message;
    }

    let storeScanGames = [];
    function escHtml(s) {
      return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
    }
    async function openStoreScan() {
      openModal('storeScanModal');
      document.getElementById('storeScanSummary').textContent = '🔍 Buscando juegos de Steam, Epic/Heroic, GOG, Lutris y Microsoft/Xbox...';
      document.getElementById('storeScanList').innerHTML = '';
      document.getElementById('storeScanMsg').textContent = '';
      const res = await api('/launcher/api/stores/scan');
      if (res.error) {
        document.getElementById('storeScanSummary').textContent = '✖ ' + res.error;
        return;
      }
      storeScanGames = res.games || [];
      const icons = {
        Steam: '🟦 Steam',
        'Epic Games': '⚡ Epic Games',
        'Epic Games (Heroic)': '🛡️ Epic (Heroic)',
        'GOG (Heroic)': '🟣 GOG (Heroic)',
        'Amazon (Heroic)': '📦 Amazon (Heroic)',
        'Heroic (Externo)': '🛡️ Heroic',
        'GOG Galaxy': '🟣 GOG Galaxy',
        Lutris: '🍷 Lutris',
        'Microsoft / Xbox': '🟩 Xbox / Microsoft',
      };
      document.getElementById('storeScanSummary').textContent =
        'Encontrados ' + res.total + ' juegos • Steam: ' + (res.counts.steam || 0) +
        ' • Epic/Heroic: ' + (res.counts.epic || 0) +
        ((res.counts.gog || 0) ? ' • GOG: ' + res.counts.gog : '') +
        ((res.counts.lutris || 0) ? ' • Lutris: ' + res.counts.lutris : '') +
        ((res.counts.microsoft || 0) ? ' • Xbox: ' + res.counts.microsoft : '') +
        (res.alreadyImported ? ' • Ya importados: ' + res.alreadyImported : '');
      document.getElementById('storeScanList').innerHTML = storeScanGames.map((g, i) =>
        '<label style="display:flex;gap:10px;align-items:center;padding:8px;border-radius:10px;background:var(--hyb-bg);border:1px solid var(--hyb-separator)">' +
        '<input type="checkbox" class="store-chk" data-idx="' + i + '" ' + (g.imported ? '' : 'checked') + ' />' +
        (g.cover_url ? '<img src="' + escHtml(g.cover_url) + '" style="width:72px;height:34px;object-fit:cover;border-radius:6px" onerror="this.style.display=\\'none\\'" />' : '') +
        '<div style="flex:1;min-width:0"><strong>' + escHtml(g.title) + '</strong>' + (g.imported ? ' <span style="color:#34d399;font-size:11px">✓ ya en GameFin</span>' : '') +
        '<div style="font-size:11px;color:var(--hyb-muted);overflow:hidden;text-overflow:ellipsis;white-space:nowrap">' + (icons[g.store] || g.store) + ' • ' + escHtml(g.exe || g.dir || '') + '</div></div></label>'
      ).join('') || '<div style="color:var(--hyb-muted)">No se detectaron juegos instalados en esta PC.</div>';
    }
    function toggleAllStoreGames(on) {
      document.querySelectorAll('.store-chk').forEach((c) => { c.checked = on; });
    }
    async function importStoreGames() {
      const picked = Array.from(document.querySelectorAll('.store-chk:checked')).map((c) => storeScanGames[Number(c.dataset.idx)]);
      if (!picked.length) { document.getElementById('storeScanMsg').textContent = 'Marcá al menos un juego.'; return; }
      document.getElementById('storeScanMsg').textContent = '⬆ Importando ' + picked.length + ' juegos a GameFin...';
      const res = await api('/launcher/api/stores/import', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ games: picked, syncSunshine: document.getElementById('storeSyncSunshine').checked }),
      });
      document.getElementById('storeScanMsg').textContent = res.error ? '✖ ' + res.error : res.message;
      if (!res.error) await loadGames();
    }

    let indieDetectedDir = '';
    async function pickIndieGameFolder() {
      const picked = await openFolderBrowserModal(
        document.getElementById('indieFolderInput').value.trim() || state.installDir || '',
        '📂 Elegir carpeta del juego'
      );
      if (picked.path) {
        document.getElementById('indieFolderInput').value = picked.path;
        await inspectIndieFolder(picked.path);
      }
    }

    async function inspectIndieFolder(rawFolder) {
      const folderPath = String(rawFolder || '').trim().replace(/^["']+|["']+$/g, '');
      const inp = document.getElementById('indieFolderInput');
      if (inp && folderPath) inp.value = folderPath;
      const msg = document.getElementById('indieAddMsg');
      const box = document.getElementById('indieDetectedBox');
      if (!folderPath) {
        if (msg) { msg.style.color = '#fbbf24'; msg.textContent = 'Elegí o pegá la carpeta del juego primero.'; }
        return;
      }
      if (msg) { msg.style.color = 'var(--hyb-muted)'; msg.textContent = '🔎 Buscando ejecutables dentro de la carpeta...'; }
      const res = await api('/launcher/api/stores/inspect-folder', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ folderPath }),
      });
      if (res.error) {
        if (box) box.style.display = 'none';
        if (msg) { msg.style.color = '#fca5a5'; msg.textContent = '✖ ' + res.error; }
        return;
      }
      indieDetectedDir = res.dir;
      document.getElementById('indieTitleInput').value = res.title || '';
      const sel = document.getElementById('indieExeSelect');
      const list = res.candidates || [];
      if (!list.length) {
        sel.innerHTML = '<option value="">(Sin .exe detectado — se vinculará la carpeta)</option>';
        if (msg) { msg.style.color = '#fbbf24'; msg.textContent = '⚠ No se encontró un .exe principal en esa carpeta (igual podés añadirlo o elegir una subcarpeta).'; }
      } else {
        sel.innerHTML = list.map((c) => '<option value="' + escHtml(c.full) + '">' + escHtml(c.rel) + ' (' + fmtBytes(c.size) + ')</option>').join('');
        if (msg) { msg.style.color = '#34d399'; msg.textContent = '✓ Detectado: ' + list[0].rel + ' (' + list.length + ' ejecutable(s)). Revisá el nombre y tocá Añadir.'; }
      }
      if (box) box.style.display = 'flex';
    }

    async function addIndieGameFromFolder() {
      const title = document.getElementById('indieTitleInput').value.trim();
      const exe = document.getElementById('indieExeSelect').value.trim();
      const dir = indieDetectedDir || document.getElementById('indieFolderInput').value.trim();
      const msg = document.getElementById('indieAddMsg');
      if (!title || !dir) {
        if (msg) { msg.style.color = '#fbbf24'; msg.textContent = 'Falta el nombre o la carpeta del juego.'; }
        return;
      }
      if (msg) { msg.style.color = 'var(--hyb-muted)'; msg.textContent = '⬆ Añadiendo "' + title + '" y buscando carátula en SteamGridDB...'; }
      const storeId = 'local_' + title.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '');
      const res = await api('/launcher/api/stores/import', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          games: [{
            title,
            store: 'Independiente',
            storeId,
            dir,
            exe,
            platform: 'PC',
            notes: 'Juego independiente agregado desde carpeta local',
          }],
          syncSunshine: document.getElementById('storeSyncSunshine').checked,
        }),
      });
      if (res.error) {
        if (msg) { msg.style.color = '#fca5a5'; msg.textContent = '✖ ' + res.error; }
        return;
      }
      if (msg) { msg.style.color = '#34d399'; msg.textContent = '✓ ' + (res.message || ('"' + title + '" añadido a GameFin.')); }
      document.getElementById('indieFolderInput').value = '';
      document.getElementById('indieDetectedBox').style.display = 'none';
      indieDetectedDir = '';
      await loadGames();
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
        const hostLabel = res.flavor === 'apollo' ? 'Apollo (con Pantalla Virtual)' : 'Sunshine';
        document.getElementById('streamNotice').textContent =
          '✓ Exportados a ' + hostLabel + ' (' + res.added + ' nuevos, ' + res.updated + ' actualizados).';
      }
    }

    async function optimizeApolloRtx() {
      document.getElementById('streamNotice').textContent = '⚡ Aplicando perfil óptimo RTX 5070 Ti (NVENC P1 + AV1/HEVC 10-bit HDR)...';
      try {
        const res = await api('/launcher/api/streaming/optimize-apollo', { method: 'POST' });
        if (res.error) {
          document.getElementById('streamNotice').textContent = '✖ ' + res.error;
        } else {
          document.getElementById('streamNotice').textContent =
            '✓ ' + (res.profile || 'Perfil RTX 5070 Ti aplicado') +
            (res.restarted ? ' — Apollo reiniciado automáticamente.' : ' — Reiniciá Apollo para aplicar cambios.');
        }
      } catch (err) {
        document.getElementById('streamNotice').textContent = '✖ ' + err.message;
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

    async function cycleFocusedCollection() {
      const g = state.games[state.selectedIndex];
      if (!g || !state.server) return;
      const order = ['', 'playing', 'completed', 'backlog', 'retro'];
      const cur = g.collection_tag || '';
      const next = order[(order.indexOf(cur) + 1) % order.length];
      await api('/launcher/api/collection/' + g.id, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ collection_tag: next }),
      });
      g.collection_tag = next;
      renderCarousel();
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
      else if (e.key.toLowerCase() === 'c') { cycleFocusedCollection(); }
      else if (e.key.toLowerCase() === 'x' || e.key.toLowerCase() === 'd') { uninstallFocused(); }
      else if (e.key.toLowerCase() === 'y' || e.key.toLowerCase() === 's') { e.preventDefault(); openModal('libraryModal'); }
    });

    // Gamepad API navigation (Xbox / Switch Pro / DualSense — Home + Modals)
    let lastPadMove = 0;
    let lastPadBtn = 0;
    let gpModalEl = null;

    function getTopOpenModal() {
      const fb = document.getElementById('folderBrowserModal');
      if (fb && fb.classList.contains('open')) return fb;
      const open = Array.from(document.querySelectorAll('.modal-backdrop.open'));
      return open.length ? open[open.length - 1] : null;
    }

    function getModalFocusables(modalEl) {
      if (!modalEl) return [];
      return Array.from(modalEl.querySelectorAll('button, input:not([type="hidden"]), select'))
        .filter((el) => el.offsetParent !== null && !el.disabled);
    }

    function setGpModalFocus(el) {
      document.querySelectorAll('.gp-focus').forEach((n) => n.classList.remove('gp-focus'));
      gpModalEl = el || null;
      if (gpModalEl) {
        gpModalEl.classList.add('gp-focus');
        gpModalEl.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
      }
    }

    function moveGpModalFocus(delta) {
      const modal = getTopOpenModal();
      if (!modal) { setGpModalFocus(null); return; }
      const list = getModalFocusables(modal);
      if (!list.length) return;
      let idx = gpModalEl ? list.indexOf(gpModalEl) : -1;
      if (idx < 0) idx = delta > 0 ? 0 : list.length - 1;
      else idx = (idx + delta + list.length) % list.length;
      setGpModalFocus(list[idx]);
    }

    function pollGamepad() {
      const pads = navigator.getGamepads ? navigator.getGamepads() : [];
      const pad = Array.from(pads).find(Boolean);
      const badge = document.getElementById('gamepadBadge');
      if (pad) {
        badge.style.display = 'inline';
        const now = Date.now();
        const axisX = pad.axes[0] || 0;
        const axisY = pad.axes[1] || 0;
        const dpadUp = pad.buttons[12]?.pressed;
        const dpadDown = pad.buttons[13]?.pressed;
        const dpadLeft = pad.buttons[14]?.pressed;
        const dpadRight = pad.buttons[15]?.pressed;
        const topModal = getTopOpenModal();

        if (!topModal) {
          if (gpModalEl) setGpModalFocus(null);
          if (now - lastPadMove > 180) {
            if (axisX > 0.5 || dpadRight) { selectIndex(state.selectedIndex + 1); lastPadMove = now; }
            else if (axisX < -0.5 || dpadLeft) { selectIndex(state.selectedIndex - 1); lastPadMove = now; }
          }
          if (now - lastPadBtn > 300) {
            if (pad.buttons[0]?.pressed) { activateFocused(); lastPadBtn = now; }
            else if (pad.buttons[2]?.pressed) { uninstallFocused(); lastPadBtn = now; }
            else if (pad.buttons[3]?.pressed) { openModal('libraryModal'); lastPadBtn = now; }
            else if (pad.buttons[9]?.pressed) { openGameOptions(state.selectedIndex); lastPadBtn = now; }
          }
        } else {
          if (now - lastPadMove > 170) {
            if (axisY > 0.5 || dpadDown || axisX > 0.65 || dpadRight) { moveGpModalFocus(1); lastPadMove = now; }
            else if (axisY < -0.5 || dpadUp || axisX < -0.65 || dpadLeft) { moveGpModalFocus(-1); lastPadMove = now; }
          }
          if (now - lastPadBtn > 280) {
            if (pad.buttons[0]?.pressed) {
              if (!gpModalEl || !topModal.contains(gpModalEl)) moveGpModalFocus(1);
              if (gpModalEl) {
                if (gpModalEl.tagName === 'INPUT' || gpModalEl.tagName === 'SELECT') gpModalEl.focus();
                else gpModalEl.click();
              }
              lastPadBtn = now;
            } else if (pad.buttons[1]?.pressed) {
              if (topModal.id === 'folderBrowserModal') closeFolderBrowser(true);
              else closeModals();
              setGpModalFocus(null);
              lastPadBtn = now;
            }
          }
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

let cachedRoute = { url: '', viaTailscale: false, checkedAt: 0 };

async function resolveActiveServer(cfg, forceRefresh = false) {
  const lan = String(cfg.server || process.env.GAMEFIN_SERVER || '').replace(/\/$/, '');
  const ts = String(cfg.tailscaleServer || process.env.GAMEFIN_TAILSCALE_SERVER || '').replace(/\/$/, '');
  if (!lan && !ts) return { url: '', viaTailscale: false };
  if (!forceRefresh && cachedRoute.url && Date.now() - cachedRoute.checkedAt < 15000) {
    return cachedRoute;
  }
  const probe = async (u, ms) => {
    try {
      const r = await fetch(`${u}/api/system/status`, { signal: AbortSignal.timeout(ms) });
      return r.ok;
    } catch {
      return false;
    }
  };
  if (lan && (await probe(lan, ts ? 1800 : 3000))) {
    cachedRoute = { url: lan, viaTailscale: /^https?:\/\/100\./.test(lan) || /\.ts\.net/i.test(lan), checkedAt: Date.now() };
    return cachedRoute;
  }
  if (ts && (await probe(ts, 4000))) {
    cachedRoute = { url: ts, viaTailscale: true, checkedAt: Date.now() };
    return cachedRoute;
  }
  const fallback = lan || ts;
  cachedRoute = { url: fallback, viaTailscale: fallback === ts && Boolean(ts), checkedAt: Date.now() - 10000 };
  return cachedRoute;
}

function getDefaultInstallDir(cfg = null) {
  const c = cfg || readJson(CONFIG_PATH, {});
  const raw = String(c.installDir || process.env.GAMEFIN_INSTALL_DIR || '').trim();
  if (raw) return path.resolve(raw.replace(/^~(?=$|[\\/])/, os.homedir()));
  return path.join(os.homedir(), 'GameFinGames');
}

function fmtBytesNode(bytes) {
  const b = Number(bytes || 0);
  if (!b) return '0 B';
  const u = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.min(u.length - 1, Math.floor(Math.log(b) / Math.log(1024)));
  return `${(b / 1024 ** i).toFixed(i > 1 ? 2 : 0)} ${u[i]}`;
}

function runCommandCapture(cmd, args, timeoutMs = 120000) {
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let settled = false;
    const child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: false });
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        try { child.kill(); } catch {}
        resolve({ code: -1, stdout, stderr: 'Tiempo de espera agotado' });
      }
    }, timeoutMs);
    child.stdout?.on('data', (d) => { stdout += d.toString('utf8'); });
    child.stderr?.on('data', (d) => { stderr += d.toString('utf8'); });
    child.on('error', (err) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        resolve({ code: -1, stdout, stderr: err.message, enoent: err.code === 'ENOENT' });
      }
    });
    child.on('close', (code) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        resolve({ code, stdout, stderr });
      }
    });
  });
}

async function pickFolderDialog(initialDir) {
  const initPath = initialDir
    ? path.resolve(String(initialDir).replace(/^~(?=$|[\\/])/, os.homedir()))
    : getDefaultInstallDir();
  const safeInit = fs.existsSync(initPath) ? initPath : os.homedir();

  if (process.platform === 'win32') {
    const escaped = safeInit.replace(/'/g, "''");
    const psScript = [
      'Add-Type -AssemblyName System.Windows.Forms;',
      '$f = New-Object System.Windows.Forms.Form;',
      '$f.TopMost = $true; $f.StartPosition = "Manual"; $f.Location = New-Object System.Drawing.Point(-32000,-32000); $f.ShowInTaskbar = $false;',
      '$d = New-Object System.Windows.Forms.FolderBrowserDialog;',
      '$d.Description = "Elegí la carpeta para instalar o mover tus juegos de GameFin";',
      '$d.UseDescriptionForTitle = $true;',
      '$d.ShowNewFolderButton = $true;',
      `$d.SelectedPath = '${escaped}';`,
      'if ($d.ShowDialog($f) -eq [System.Windows.Forms.DialogResult]::OK) { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8; Write-Output $d.SelectedPath }',
      '$f.Dispose();',
    ].join(' ');
    const r = await runCommandCapture('powershell.exe', ['-NoProfile', '-STA', '-Command', psScript]);
    const picked = r.stdout.trim().split(/\r?\n/).pop()?.trim() || '';
    if (picked) return { ok: true, path: picked };
    if (r.code === 0) return { ok: false, cancelled: true };
    return { ok: false, error: r.stderr.trim() || 'No se pudo abrir el selector de Windows.' };
  }

  // Linux / Bazzite / SteamOS: try kdialog (KDE/Bazzite native), then zenity
  const k = await runCommandCapture('kdialog', ['--getexistingdirectory', safeInit, '--title', 'Elegí la carpeta para GameFin']);
  if (!k.enoent) {
    const picked = k.stdout.trim();
    if (k.code === 0 && picked) return { ok: true, path: picked };
    return { ok: false, cancelled: true };
  }
  const z = await runCommandCapture('zenity', ['--file-selection', '--directory', `--filename=${safeInit}/`, '--title=Elegí la carpeta para GameFin']);
  if (!z.enoent) {
    const picked = z.stdout.trim();
    if (z.code === 0 && picked) return { ok: true, path: picked };
    return { ok: false, cancelled: true };
  }
  return { ok: false, error: 'No se encontró kdialog ni zenity. Escribí o pegá la ruta manualmente.' };
}

async function collectFilesRecursive(rootDir) {
  const files = [];
  let totalBytes = 0;
  const walk = async (dir) => {
    const entries = await fs.promises.readdir(dir, { withFileTypes: true });
    for (const ent of entries) {
      const full = path.join(dir, ent.name);
      const rel = path.relative(rootDir, full);
      if (ent.isDirectory()) {
        files.push({ type: 'dir', full, rel, size: 0 });
        await walk(full);
      } else if (ent.isSymbolicLink()) {
        const target = await fs.promises.readlink(full);
        files.push({ type: 'symlink', full, rel, target, size: 0 });
      } else if (ent.isFile()) {
        const st = await fs.promises.stat(full);
        totalBytes += st.size;
        files.push({ type: 'file', full, rel, size: st.size, mode: st.mode });
      }
    }
  };
  await walk(rootDir);
  return { files, totalBytes };
}

function startMoveInstallTask(gameId, rawTargetBaseDir) {
  const reg = readJson(getActiveRegistryPath(), {});
  const entry = reg[String(gameId)];
  if (!entry || !entry.dir) {
    return { error: 'Este juego no está instalado localmente.' };
  }
  const srcDir = path.resolve(entry.dir);
  if (!fs.existsSync(srcDir)) {
    return { error: `No existe la carpeta origen: ${srcDir}` };
  }
  const targetBase = path.resolve(String(rawTargetBaseDir || '').trim().replace(/^~(?=$|[\\/])/, os.homedir()));
  const folderName = path.basename(srcDir);
  const dstDir = path.join(targetBase, folderName);

  const normSrc = process.platform === 'win32' ? srcDir.toLowerCase() : srcDir;
  const normDst = process.platform === 'win32' ? dstDir.toLowerCase() : dstDir;
  if (normSrc === normDst) {
    return { error: 'El juego ya está en esa misma carpeta.' };
  }
  if (normDst.startsWith(normSrc + path.sep)) {
    return { error: 'La carpeta destino no puede estar adentro de la carpeta actual del juego.' };
  }
  if (fs.existsSync(dstDir)) {
    return { error: `Ya existe una carpeta en destino: ${dstDir}` };
  }

  const taskId = `move_${gameId}_${Date.now()}`;
  const task = {
    id: taskId,
    type: 'move',
    gameId: String(gameId),
    status: 'running',
    logs: [`📦 Moviendo "${entry.title || `Juego #${gameId}`}"`, `Origen: ${srcDir}`, `Destino: ${dstDir}`],
    exitCode: null,
    percent: 1,
    downloadedText: '',
    totalText: '',
  };
  tasks.set(taskId, task);

  (async () => {
    try {
      await fs.promises.mkdir(targetBase, { recursive: true });
      let movedFast = false;
      try {
        await fs.promises.rename(srcDir, dstDir);
        movedFast = true;
        task.logs.push('⚡ Movido al instante (mismo disco/partición).');
      } catch (renameErr) {
        if (renameErr.code !== 'EXDEV' && renameErr.code !== 'EPERM' && renameErr.code !== 'EBUSY') {
          throw renameErr;
        }
        task.logs.push('💿 Discos distintos detectados — copiando archivos con verificación...');
        const { files, totalBytes } = await collectFilesRecursive(srcDir);
        task.totalText = fmtBytesNode(totalBytes);
        task.logs.push(`📊 ${files.filter((f) => f.type === 'file').length} archivos (${task.totalText})`);
        await fs.promises.mkdir(dstDir, { recursive: true });
        let copiedBytes = 0;
        let lastLogPct = -1;
        for (const item of files) {
          const outPath = path.join(dstDir, item.rel);
          if (item.type === 'dir') {
            await fs.promises.mkdir(outPath, { recursive: true });
          } else if (item.type === 'symlink') {
            await fs.promises.mkdir(path.dirname(outPath), { recursive: true });
            try { await fs.promises.symlink(item.target, outPath); } catch {}
          } else if (item.type === 'file') {
            await fs.promises.mkdir(path.dirname(outPath), { recursive: true });
            await fs.promises.copyFile(item.full, outPath);
            copiedBytes += item.size;
            const pct = totalBytes > 0 ? Math.min(96, Math.round((copiedBytes / totalBytes) * 96)) : 50;
            task.percent = Math.max(1, pct);
            task.downloadedText = fmtBytesNode(copiedBytes);
            if (pct >= lastLogPct + 10) {
              lastLogPct = pct;
              task.logs.push(`Copiando: ${task.downloadedText} / ${task.totalText} (${pct}%)`);
            }
          }
        }
        task.logs.push('🧹 Eliminando copia anterior...');
        await fs.promises.rm(srcDir, { recursive: true, force: true });
      }

      // Update installed.json registry with new dir and updated exe path
      const freshReg = readJson(getActiveRegistryPath(), {});
      const cur = freshReg[String(gameId)] || entry;
      let newExe = cur.exe || '';
      if (newExe) {
        const resolvedExe = path.resolve(newExe);
        const normExe = process.platform === 'win32' ? resolvedExe.toLowerCase() : resolvedExe;
        if (normExe === normSrc || normExe.startsWith(normSrc + path.sep)) {
          newExe = path.join(dstDir, path.relative(srcDir, resolvedExe));
        }
      }
      freshReg[String(gameId)] = {
        ...cur,
        dir: dstDir,
        exe: newExe,
        updatedAt: new Date().toISOString(),
      };
      writeJson(getActiveRegistryPath(), freshReg);

      task.percent = 100;
      task.exitCode = 0;
      task.status = 'done';
      task.logs.push(`✓ Traslado completado (${movedFast ? 'instantáneo' : 'entre discos'}): ${dstDir}`);
    } catch (err) {
      task.exitCode = 1;
      task.status = 'error';
      task.logs.push(`✖ Error al mover: ${err.message}`);
    }
  })();

  return { task };
}

function inspectInstallExtras(gameDir) {
  const isos = [];
  const subfolders = [];
  if (!gameDir || !fs.existsSync(gameDir)) return { isos, subfolders };
  const isoExts = new Set(['.iso', '.mdf', '.nrg', '.img']);
  const dlcDirRe = /^(dlcs?|expansions?|bonus|season[\s._-]?pass)$/i;
  const updDirRe = /^(updates?|patch(?:es)?|hotfix(?:es)?|fix(?:es)?)$/i;
  try {
    const entries = fs.readdirSync(gameDir, { withFileTypes: true });
    for (const ent of entries) {
      const full = path.join(gameDir, ent.name);
      if (ent.isFile()) {
        const ext = path.extname(ent.name).toLowerCase();
        if (isoExts.has(ext)) {
          isos.push({ name: ent.name, path: full });
        }
      } else if (ent.isDirectory()) {
        if (dlcDirRe.test(ent.name)) {
          subfolders.push({ name: ent.name, path: full, kind: 'dlc' });
        } else if (updDirRe.test(ent.name)) {
          subfolders.push({ name: ent.name, path: full, kind: 'update' });
        }
      }
    }
    // Also check one level deep for main ISO and Update/DLC subfolders if wrapped inside a single subfolder
    for (const ent of entries) {
      if (!ent.isDirectory() || dlcDirRe.test(ent.name) || updDirRe.test(ent.name)) continue;
      try {
        const sub = fs.readdirSync(path.join(gameDir, ent.name), { withFileTypes: true });
        for (const s of sub) {
          const sFull = path.join(gameDir, ent.name, s.name);
          if (s.isFile() && isos.length === 0 && isoExts.has(path.extname(s.name).toLowerCase())) {
            isos.push({ name: s.name, path: sFull });
          } else if (s.isDirectory()) {
            if (dlcDirRe.test(s.name) && !subfolders.some((x) => x.path === sFull)) {
              subfolders.push({ name: s.name, path: sFull, kind: 'dlc' });
            } else if (updDirRe.test(s.name) && !subfolders.some((x) => x.path === sFull)) {
              subfolders.push({ name: s.name, path: sFull, kind: 'update' });
            }
          }
        }
      } catch {}
    }
  } catch {}
  return { isos, subfolders };
}

function openFolderNative(targetPath) {
  const resolved = path.resolve(String(targetPath || ''));
  if (!fs.existsSync(resolved)) return { error: `No existe la carpeta: ${resolved}` };
  if (process.platform === 'win32') {
    spawn('explorer.exe', [resolved], { detached: true, stdio: 'ignore' }).unref();
    return { ok: true, path: resolved };
  }
  if (process.platform === 'darwin') {
    spawn('open', [resolved], { detached: true, stdio: 'ignore' }).unref();
    return { ok: true, path: resolved };
  }
  spawn('xdg-open', [resolved], { detached: true, stdio: 'ignore' }).unref();
  return { ok: true, path: resolved };
}

async function mountIsoNative(isoPath) {
  const resolved = path.resolve(String(isoPath || ''));
  if (!fs.existsSync(resolved)) return { error: `No existe el archivo ISO: ${resolved}` };
  if (process.platform === 'win32') {
    const esc = resolved.replace(/'/g, "''");
    const ps = `$img = Mount-DiskImage -ImagePath '${esc}' -PassThru; Start-Sleep -Milliseconds 400; $vol = $img | Get-Volume; if ($vol -and $vol.DriveLetter) { $drv = ($vol.DriveLetter + ':\\'); Start-Process explorer.exe $drv; Write-Output $drv }`;
    const r = await runCommandCapture('powershell.exe', ['-NoProfile', '-Command', ps], 20000);
    if (r.code !== 0) return { error: r.stderr.trim() || 'No se pudo montar el ISO en Windows.' };
    const drv = r.stdout.trim().split(/\r?\n/).pop()?.trim() || '';
    return { ok: true, mountPoint: drv, message: drv ? `ISO montada y abierta en ${drv}` : 'ISO montada en Windows.' };
  }
  // Bazzite / Linux: udisksctl loop-setup + mount (works without root on Fedora/Bazzite/KDE)
  const loopRes = await runCommandCapture('udisksctl', ['loop-setup', '-f', resolved], 15000);
  if (loopRes.code === 0) {
    const devMatch = loopRes.stdout.match(/(\/dev\/loop\d+)/);
    if (devMatch) {
      const mRes = await runCommandCapture('udisksctl', ['mount', '-b', devMatch[1]], 15000);
      const mpMatch = mRes.stdout.match(/at\s+(.+?)\.?\s*$/m);
      const mp = mpMatch ? mpMatch[1].trim() : '';
      if (mp && fs.existsSync(mp)) {
        openFolderNative(mp);
        return { ok: true, mountPoint: mp, message: `ISO montada y abierta en ${mp}` };
      }
    }
  }
  // Fallback: open with desktop file manager (Dolphin on KDE/Bazzite mounts ISOs directly)
  spawn('xdg-open', [resolved], { detached: true, stdio: 'ignore' }).unref();
  return { ok: true, message: `ISO abierta con el gestor del sistema (${path.basename(resolved)}).` };
}

function startPackZipTask(gameId, rawOutputDir, storeOnly = false, rawVersion = '') {
  const reg = readJson(getActiveRegistryPath(), {});
  const entry = reg[String(gameId)];
  if (!entry || !entry.dir) {
    return { error: 'Este juego no está instalado localmente.' };
  }
  const srcDir = path.resolve(entry.dir);
  if (!fs.existsSync(srcDir)) {
    return { error: `No existe la carpeta del juego: ${srcDir}` };
  }
  const outputDir = path.resolve(String(rawOutputDir || '').trim().replace(/^~(?=$|[\\/])/, os.homedir()));
  const safeBase = String(entry.title || path.basename(srcDir)).replace(/[^a-zA-Z0-9._-\s]/g, '_').trim() || `game_${gameId}`;
  const cleanVer = String(rawVersion || '').trim().replace(/[^a-zA-Z0-9._-]/g, '');
  const verTag = cleanVer ? (/^v/i.test(cleanVer) ? cleanVer : `v${cleanVer}`) : '';
  const baseWithVer = verTag ? `${safeBase} [${verTag}]` : safeBase;
  let outZip = path.join(outputDir, `${baseWithVer}.zip`);
  let n = 2;
  while (fs.existsSync(outZip)) {
    outZip = path.join(outputDir, `${baseWithVer}_${n}.zip`);
    n += 1;
  }
  const partZip = `${outZip}.part`;

  const taskId = `packzip_${gameId}_${Date.now()}`;
  const task = {
    id: taskId,
    type: 'pack-zip',
    gameId: String(gameId),
    status: 'running',
    logs: [
      `🗜️ Empaquetando "${entry.title || safeBase}" en formato .zip portable (${storeOnly ? 'Sin compresión / Store' : 'Compresión rápida'})`,
      `Origen: ${srcDir}`,
      `Salida: ${outZip}`,
    ],
    exitCode: null,
    percent: 1,
    downloadedText: '',
    totalText: '',
  };
  tasks.set(taskId, task);

  (async () => {
    try {
      await fs.promises.mkdir(outputDir, { recursive: true });
      const { files, totalBytes } = await collectFilesRecursive(srcDir);
      const validFiles = files.filter((f) => f.type === 'file' && !/\.(part|tmp)$/i.test(f.rel) && !f.rel.includes('_iso_extract'));
      task.totalText = fmtBytesNode(totalBytes);
      task.logs.push(`📊 ${validFiles.length} archivos (${task.totalText})...`);

      const archiverMod = await import('../client/node_modules/archiver/index.js');
      const archiverFn = archiverMod.default || archiverMod;
      const output = fs.createWriteStream(partZip);
      const archive = archiverFn('zip', {
        store: Boolean(storeOnly),
        zlib: { level: storeOnly ? 0 : 1 },
        forceZip64: true,
      });

      let lastPct = -1;
      archive.on('progress', (prog) => {
        const processed = prog?.fs?.processedBytes || 0;
        const pct = totalBytes > 0 ? Math.min(98, Math.round((processed / totalBytes) * 98)) : 50;
        task.percent = Math.max(1, pct);
        task.downloadedText = fmtBytesNode(processed);
        if (pct >= lastPct + 10) {
          lastPct = pct;
          task.logs.push(`Empaquetando: ${task.downloadedText} / ${task.totalText} (${pct}%)`);
        }
      });

      const donePromise = new Promise((resolve, reject) => {
        output.on('close', resolve);
        output.on('error', reject);
        archive.on('error', reject);
      });

      archive.pipe(output);
      for (const f of validFiles) {
        archive.file(f.full, { name: f.rel.replace(/\\/g, '/') });
      }
      await archive.finalize();
      await donePromise;

      await fs.promises.rename(partZip, outZip);
      const finalStat = await fs.promises.stat(outZip);
      task.percent = 100;
      task.exitCode = 0;
      task.status = 'done';
      task.downloadedText = fmtBytesNode(finalStat.size);
      task.logs.push(`✓ ¡Listo! Archivo portable creado (${fmtBytesNode(finalStat.size)}):`);
      task.logs.push(outZip);
      task.logs.push('💡 Copiá este .zip a tu disco USB de la tablet y escaneá la biblioteca.');
      openFolderNative(outputDir);
    } catch (err) {
      try { if (fs.existsSync(partZip)) fs.rmSync(partZip, { force: true }); } catch {}
      task.exitCode = 1;
      task.status = 'error';
      task.logs.push(`✖ Error empaquetando .zip: ${err.message}`);
    }
  })();

  return { task };
}

function compareSemver(a, b) {
  const pa = String(a || '').replace(/^v/i, '').split('.').map((n) => parseInt(n, 10) || 0);
  const pb = String(b || '').replace(/^v/i, '').split('.').map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const diff = (pa[i] || 0) - (pb[i] || 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

async function checkLauncherGitHubUpdate() {
  const r = await fetch(`https://api.github.com/repos/${GITHUB_REPO}/releases/latest`, {
    headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'GameFin-Duo-Updater' },
    signal: AbortSignal.timeout(10000),
  });
  if (!r.ok) throw new Error(`GitHub devolvió HTTP ${r.status}`);
  const data = await r.json();
  const latestVersion = String(data.tag_name || '').replace(/^v/i, '').trim() || LAUNCHER_VERSION;
  const assets = Array.isArray(data.assets) ? data.assets : [];

  let asset = null;
  if (process.platform === 'win32') {
    asset = assets.find((a) => /windows.*portable.*\.zip$/i.test(a.name || ''))
      || assets.find((a) => /\.zip$/i.test(a.name || ''));
  } else if (process.platform === 'linux') {
    asset = assets.find((a) => /\.AppImage$/i.test(a.name || ''));
  }

  return {
    currentVersion: LAUNCHER_VERSION,
    latestVersion,
    updateAvailable: compareSemver(latestVersion, LAUNCHER_VERSION) > 0,
    releaseUrl: data.html_url || `https://github.com/${GITHUB_REPO}/releases`,
    downloadUrl: asset?.browser_download_url || '',
    assetName: asset?.name || '',
    platform: process.platform,
  };
}

function startSelfUpdateTask(downloadUrl, latestVersion, assetName) {
  if (!downloadUrl) return { error: 'No hay archivo de descarga disponible para esta plataforma.' };
  if (process.platform === 'linux' && !process.env.APPIMAGE) {
    return { error: `No estás ejecutando desde AppImage. Descargá v${latestVersion} desde GitHub Releases.` };
  }

  const taskId = `selfupdate_${Date.now()}`;
  const task = {
    id: taskId,
    type: 'self-update',
    gameId: latestVersion || 'update',
    status: 'running',
    logs: [
      `🔄 Descargando GameFin Duo v${latestVersion || ''} (${assetName || process.platform})...`,
      downloadUrl,
    ],
    exitCode: null,
    percent: 1,
    downloadedText: '',
    totalText: '',
  };
  tasks.set(taskId, task);

  (async () => {
    try {
      const tmpDir = path.join(os.tmpdir(), `gamefin-update-${Date.now()}`);
      await fs.promises.mkdir(tmpDir, { recursive: true });
      const dlFile = path.join(tmpDir, assetName || (process.platform === 'win32' ? 'GameFin-Duo-Windows.zip' : 'GameFin-Duo.AppImage'));

      const resp = await fetch(downloadUrl, {
        headers: { 'User-Agent': 'GameFin-Duo-Updater' },
        redirect: 'follow',
      });
      if (!resp.ok || !resp.body) throw new Error(`Descarga falló (HTTP ${resp.status})`);
      const totalBytes = Number(resp.headers.get('content-length') || 0);
      if (totalBytes > 0) task.totalText = fmtBytesNode(totalBytes);

      const ws = fs.createWriteStream(dlFile);
      let received = 0;
      let lastPct = -1;
      for await (const chunk of resp.body) {
        ws.write(chunk);
        received += chunk.length;
        task.downloadedText = fmtBytesNode(received);
        if (totalBytes > 0) {
          const pct = Math.min(85, Math.round((received / totalBytes) * 85));
          task.percent = Math.max(1, pct);
          if (pct >= lastPct + 15) {
            lastPct = pct;
            task.logs.push(`Descargando: ${task.downloadedText} / ${task.totalText} (${pct}%)`);
          }
        }
      }
      await new Promise((resolve, reject) => {
        ws.end(() => resolve());
        ws.on('error', reject);
      });
      task.logs.push(`✓ Descarga completada (${fmtBytesNode(received)}).`);

      if (process.platform === 'win32') {
        const extractDir = path.join(tmpDir, 'extracted');
        await fs.promises.mkdir(extractDir, { recursive: true });
        task.percent = 90;
        task.logs.push('📦 Extrayendo actualización...');
        let ex = await runCommandCapture('tar', ['-xf', dlFile, '-C', extractDir], 120000);
        if (ex.code !== 0) {
          const escZip = dlFile.replace(/'/g, "''");
          const escOut = extractDir.replace(/'/g, "''");
          ex = await runCommandCapture('powershell.exe', ['-NoProfile', '-Command', `Expand-Archive -Path '${escZip}' -DestinationPath '${escOut}' -Force`], 120000);
          if (ex.code !== 0) throw new Error(`Error extrayendo ZIP: ${ex.stderr}`);
        }

        const appRoot = path.resolve(__dirname, '..');
        task.percent = 94;
        task.logs.push(`📂 Instalando archivos en: ${appRoot}`);

        // Copy all extracted files directly from Node.js (launcher/*.mjs, client/*, GameFin-Duo.exe, *.ps1, etc.)
        // Only runtime/node.exe is locked while running (same Node 22 binary), so skip EBUSY on it safely.
        const copyTree = async (src, dst) => {
          let copied = 0;
          let skippedLocked = 0;
          const walk = async (curSrc, curDst) => {
            await fs.promises.mkdir(curDst, { recursive: true });
            const entries = await fs.promises.readdir(curSrc, { withFileTypes: true });
            for (const ent of entries) {
              const sPath = path.join(curSrc, ent.name);
              const dPath = path.join(curDst, ent.name);
              if (ent.isDirectory()) {
                await walk(sPath, dPath);
              } else if (ent.isFile()) {
                try {
                  await fs.promises.copyFile(sPath, dPath);
                  copied += 1;
                } catch (e) {
                  if (e.code === 'EBUSY' || e.code === 'EPERM' || e.code === 'EACCES') {
                    skippedLocked += 1;
                  } else {
                    throw e;
                  }
                }
              }
            }
          };
          await walk(src, dst);
          return { copied, skippedLocked };
        };

        const { copied, skippedLocked } = await copyTree(extractDir, appRoot);
        task.logs.push(`✓ ${copied} archivo(s) actualizados${skippedLocked ? ` (${skippedLocked} en uso omitidos)` : ''}.`);
        try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}

        task.percent = 100;
        task.exitCode = 0;
        task.status = 'done';
        task.logs.push(`✓ Actualizado a v${latestVersion}. Reiniciando servidor GameFin Duo...`);

        const nodeBin = path.join(appRoot, 'runtime', 'node.exe');
        const targetNode = fs.existsSync(nodeBin) ? nodeBin : process.execPath;
        const targetLauncher = path.join(appRoot, 'launcher', 'gamefin-launcher.mjs');
        const restartCmd = `ping 127.0.0.1 -n 3 >nul && start "" /B /D "${appRoot}" "${targetNode}" "${targetLauncher}"`;
        spawn('cmd.exe', ['/c', restartCmd], {
          detached: true,
          stdio: 'ignore',
          windowsHide: true,
          env: {
            ...process.env,
            GAMEFIN_NO_BROWSER: '1',
            GAMEFIN_LAUNCHER_PORT: String(LAUNCHER_PORT),
          },
        }).unref();

        setTimeout(() => process.exit(0), 900);
      } else {
        // Linux / Bazzite AppImage atomic swap + relaunch
        const currentAppImage = path.resolve(process.env.APPIMAGE);
        const stagedPath = `${currentAppImage}.new`;
        task.percent = 92;
        task.logs.push(`📦 Reemplazando AppImage en: ${currentAppImage}`);
        await fs.promises.copyFile(dlFile, stagedPath);
        await fs.promises.chmod(stagedPath, 0o755);
        await fs.promises.rename(stagedPath, currentAppImage);
        try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}

        task.percent = 100;
        task.exitCode = 0;
        task.status = 'done';
        task.logs.push(`✓ Actualizado a v${latestVersion}. Reiniciando GameFin Duo...`);

        const escApp = currentAppImage.replace(/'/g, "'\\''");
        spawn('bash', ['-c', `sleep 1.2 && exec '${escApp}'`], {
          detached: true,
          stdio: 'ignore',
        }).unref();

        setTimeout(() => process.exit(0), 1000);
      }
    } catch (err) {
      task.exitCode = 1;
      task.status = 'error';
      task.logs.push(`✖ Error actualizando: ${err.message}`);
    }
  })();

  return { task };
}

function getDiskSpaceInfo(rawDir) {
  let target = String(rawDir || '').trim().replace(/^["']+|["']+$/g, '');
  target = target ? path.resolve(target.replace(/^~(?=$|[\\/])/, os.homedir())) : getDefaultInstallDir();
  let cur = target;
  for (let i = 0; i < 20; i++) {
    if (fs.existsSync(cur)) break;
    const parent = path.dirname(cur);
    if (!parent || parent === cur) break;
    cur = parent;
  }
  if (!fs.existsSync(cur)) return { ok: false, error: 'Carpeta no encontrada' };
  const st = fs.statfsSync(cur);
  const bsize = Number(st.bsize || 4096);
  const freeBytes = Number(st.bavail ?? st.bfree ?? 0) * bsize;
  const totalBytes = Number(st.blocks ?? 0) * bsize;
  return { ok: true, path: cur, freeBytes, totalBytes };
}

function startPendingSyncFlushTask() {
  const pendingMap = listPendingSaves();
  const items = Object.values(pendingMap);
  if (!items.length) return { ok: true, count: 0 };

  const taskId = `flush_pending_${Date.now()}`;
  const task = {
    id: taskId,
    type: 'save-push',
    gameId: 'pending',
    argsList: [],
    status: 'running',
    logs: [`☁ Subiendo ${items.length} partida(s) guardada(s) offline...`],
    exitCode: null,
    percent: 1,
    downloadedText: `0/${items.length}`,
    totalText: `${items.length} saves`,
    startedAt: Date.now(),
  };
  tasks.set(taskId, task);

  (async () => {
    try {
      const cfg = readJson(CONFIG_PATH, {});
      const route = await resolveActiveServer(cfg);
      if (!route.url) {
        task.status = 'error';
        task.exitCode = 1;
        task.logs.push('✖ El servidor GameFin sigue sin conexión.');
        return;
      }
      let okCount = 0;
      for (let i = 0; i < items.length; i++) {
        const it = items[i];
        task.logs.push(`⬆ [${i + 1}/${items.length}] ${it.title || 'Juego #' + it.gameId}...`);
        const args = [CLIENT_SCRIPT, 'save-push', String(it.gameId)];
        if (it.saveDir) args.push(it.saveDir);
        args.push('--server', route.url, '--notes', 'Auto-sync diferido (offline -> online)');
        const env = { ...process.env };
        if (it.compatPath) env.STEAM_COMPAT_DATA_PATH = it.compatPath;
        const code = await new Promise((resolve) => {
          const child = spawn(process.execPath, args, { env });
          child.stdout.on('data', (d) => {
            const line = d.toString().trim();
            if (line) task.logs.push(line);
          });
          child.stderr.on('data', (d) => {
            const line = d.toString().trim();
            if (line) task.logs.push(line);
          });
          child.on('close', (c) => resolve(c ?? 1));
          child.on('error', () => resolve(1));
        });
        if (code === 0) {
          removePendingSave(it.gameId);
          okCount++;
        } else {
          task.logs.push(`⚠ Falló la subida de ${it.title || it.gameId}; seguirá en cola.`);
        }
        task.percent = Math.round(((i + 1) / items.length) * 100);
        task.downloadedText = `${okCount}/${items.length}`;
      }
      task.status = okCount > 0 ? 'done' : 'error';
      task.exitCode = okCount > 0 ? 0 : 1;
      task.logs.push(`✓ Sincronización diferida terminada (${okCount}/${items.length}).`);
    } catch (err) {
      task.status = 'error';
      task.exitCode = 1;
      task.logs.push(`✖ Error: ${err.message}`);
    }
  })();

  return { ok: true, task };
}

function dirSizeBytesSync(dir) {
  let total = 0;
  const walk = (d) => {
    try {
      for (const ent of fs.readdirSync(d, { withFileTypes: true })) {
        const full = path.join(d, ent.name);
        if (ent.isDirectory()) walk(full);
        else if (ent.isFile()) {
          try { total += fs.statSync(full).size; } catch {}
        }
      }
    } catch {}
  };
  walk(dir);
  return total;
}

function findLocalBackupsForGame(gameId, serverSaveHint = '') {
  const entry = readJson(getActiveRegistryPath(), {})[String(gameId)] || null;
  const rawHints = new Set();
  if (entry?.savePath) rawHints.add(entry.savePath);
  if (serverSaveHint) rawHints.add(serverSaveHint);

  const candidateTargets = new Set();
  for (const raw of rawHints) {
    const expanded = expandSavePath(raw, entry?.dir || '');
    if (expanded && !/%[A-Za-z_]+%/.test(expanded)) {
      candidateTargets.add(path.resolve(expanded));
    }
    // On Linux/Bazzite, also check Wine/Proton prefixes for Windows env-var save hints
    if (process.platform === 'linux' && /%(APPDATA|LOCALAPPDATA|USERPROFILE)%/i.test(raw)) {
      const m = raw.match(/^%(APPDATA|LOCALAPPDATA|USERPROFILE)%[\\/]*(.*)$/i);
      if (m) {
        const envKey = m[1].toUpperCase();
        const sub = m[2].replace(/\\/g, '/');
        const relInUser = envKey === 'APPDATA'
          ? path.join('AppData', 'Roaming', sub)
          : envKey === 'LOCALAPPDATA'
          ? path.join('AppData', 'Local', sub)
          : sub;
        const prefixRoots = [
          path.join(os.homedir(), '.gamefin', 'wine-prefixes', `game_${gameId}`),
          path.join(os.homedir(), '.gamefin', 'wine-prefixes', `game_${gameId}`, 'pfx'),
        ];
        const compatBase = path.join(os.homedir(), '.local', 'share', 'Steam', 'steamapps', 'compatdata');
        if (fs.existsSync(compatBase)) {
          try {
            for (const c of fs.readdirSync(compatBase)) {
              prefixRoots.push(path.join(compatBase, c, 'pfx'));
            }
          } catch {}
        }
        for (const pfx of prefixRoots) {
          const usersDir = path.join(pfx, 'drive_c', 'users');
          if (!fs.existsSync(usersDir)) continue;
          try {
            for (const u of fs.readdirSync(usersDir)) {
              if (u.toLowerCase() === 'public') continue;
              const cand = path.join(usersDir, u, relInUser);
              if (fs.existsSync(path.dirname(cand))) candidateTargets.add(path.resolve(cand));
            }
          } catch {}
        }
      }
    }
  }

  const seenPaths = new Set();
  const backups = [];
  for (const targetDir of candidateTargets) {
    const parent = path.dirname(targetDir);
    const base = path.basename(targetDir);
    const prefix = `${base}.gamefin-bak-`;
    if (!fs.existsSync(parent)) continue;
    try {
      for (const ent of fs.readdirSync(parent, { withFileTypes: true })) {
        if (!ent.isDirectory() || !ent.name.startsWith(prefix)) continue;
        const full = path.join(parent, ent.name);
        if (seenPaths.has(full)) continue;
        seenPaths.add(full);
        const tsNum = Number(ent.name.slice(prefix.length)) || 0;
        let mtimeMs = tsNum;
        if (!mtimeMs) {
          try { mtimeMs = fs.statSync(full).mtimeMs; } catch {}
        }
        backups.push({
          name: ent.name,
          path: full,
          targetDir,
          mtimeMs,
          sizeBytes: dirSizeBytesSync(full),
        });
      }
    } catch {}
  }
  backups.sort((a, b) => (b.mtimeMs || 0) - (a.mtimeMs || 0));
  return backups;
}

function restoreLocalBackupDir(backupPath, targetDir) {
  const src = path.resolve(String(backupPath || ''));
  const dst = path.resolve(String(targetDir || ''));
  if (!src || !fs.existsSync(src) || !fs.statSync(src).isDirectory()) {
    return { error: 'La carpeta de respaldo no existe.' };
  }
  if (!path.basename(src).includes('.gamefin-bak-')) {
    return { error: 'Ruta de respaldo inválida.' };
  }
  if (path.dirname(src) !== path.dirname(dst)) {
    return { error: 'La carpeta destino no coincide con el respaldo.' };
  }
  // Create safety backup of current state before restoring
  if (fs.existsSync(dst)) {
    const safetyBak = `${dst}.gamefin-bak-${Date.now()}`;
    fs.cpSync(dst, safetyBak, { recursive: true });
    pruneLocalSaveBackups(dst, 5);
  }
  fs.mkdirSync(dst, { recursive: true });
  let restoredFiles = 0;
  const copyWalk = (curSrc, curDst, relPrefix = '') => {
    for (const ent of fs.readdirSync(curSrc, { withFileTypes: true })) {
      const rel = relPrefix ? `${relPrefix}/${ent.name}` : ent.name;
      const sPath = path.join(curSrc, ent.name);
      const dPath = path.join(curDst, ent.name);
      if (ent.isDirectory()) {
        fs.mkdirSync(dPath, { recursive: true });
        copyWalk(sPath, dPath, rel);
      } else if (ent.isFile()) {
        if (isMachineConfigFile(rel)) continue;
        fs.mkdirSync(path.dirname(dPath), { recursive: true });
        fs.copyFileSync(sPath, dPath);
        restoredFiles++;
      }
    }
  };
  copyWalk(src, dst);
  return { ok: true, restoredFiles, targetDir: dst };
}

async function uploadFileResumableToServer(resolvedZip, libraryId, task, pctBase = 0, pctSpan = 99) {
  const st = fs.statSync(resolvedZip);
  const filename = path.basename(resolvedZip);
  const totalBytes = st.size;
  const cfg = readJson(CONFIG_PATH, {});
  const route = await resolveActiveServer(cfg);
  if (!route.url) throw new Error('No hay servidor GameFin conectado.');
  const prof = getActiveProfileFromConfig();
  const authHeaders = {
    ...(cfg.lanPin ? { 'X-GameFin-Pin': String(cfg.lanPin) } : {}),
    ...(prof && prof.id ? { 'X-GameFin-User': String(prof.id) } : {}),
  };

  // Check if target library is a Google Drive library -> direct Drive Resumable Upload API v3
  let targetLib = null;
  try {
    const lRes = await fetch(`${route.url}/api/libraries`, { headers: authHeaders, signal: AbortSignal.timeout(5000) });
    if (lRes.ok) {
      const lData = await lRes.json();
      const libs = Array.isArray(lData) ? lData : (lData.libraries || []);
      targetLib = libs.find((l) => String(l.id) === String(libraryId)) || null;
    }
  } catch {}

  if (targetLib && (targetLib.kind === 'gdrive' || String(targetLib.path || '').startsWith('gdrive://'))) {
    task.logs.push(`☁️ Destino Google Drive: ${targetLib.name} — solicitando sesión directa...`);
    const tokRes = await fetch(
      `${route.url}/api/libraries/${encodeURIComponent(String(libraryId))}/drive-upload-token`,
      { method: 'POST', headers: authHeaders, signal: AbortSignal.timeout(15000) }
    );
    const tokData = await tokRes.json().catch(() => ({}));
    if (!tokRes.ok || !tokData.access_token || !tokData.folder_id) {
      throw new Error(tokData.error || `No se pudo obtener token de Google Drive (HTTP ${tokRes.status})`);
    }
    const initRes = await fetch('https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${tokData.access_token}`,
        'Content-Type': 'application/json; charset=UTF-8',
        'X-Upload-Content-Type': 'application/zip',
        'X-Upload-Content-Length': String(totalBytes),
      },
      body: JSON.stringify({ name: filename, parents: [tokData.folder_id] }),
      signal: AbortSignal.timeout(20000),
    });
    const sessionUrl = initRes.headers.get('location');
    if (!initRes.ok || !sessionUrl) {
      const errTxt = await initRes.text().catch(() => '');
      throw new Error(`No se pudo iniciar subida a Google Drive (HTTP ${initRes.status}): ${errTxt.slice(0, 160)}`);
    }
    task.logs.push(`🚀 Subiendo ${filename} (${fmtBytesNode(totalBytes)}) directo a Google Drive...`);
    const uploadedBody = await new Promise((resolve, reject) => {
      const u = new URL(sessionUrl);
      const reqOut = https.request(
        u,
        {
          method: 'PUT',
          headers: {
            'Content-Type': 'application/zip',
            'Content-Length': String(totalBytes),
          },
        },
        (resIn) => {
          let body = '';
          resIn.on('data', (c) => { body += c.toString('utf8'); });
          resIn.on('end', () => {
            if (resIn.statusCode >= 200 && resIn.statusCode < 300) {
              task.logs.push(`✓ Archivo subido a Google Drive (${resIn.statusCode}).`);
              resolve(body);
            } else {
              reject(new Error(`Google Drive HTTP ${resIn.statusCode}: ${body.slice(0, 200)}`));
            }
          });
        }
      );
      reqOut.on('error', reject);
      let sentBytes = 0;
      let lastLogPct = 0;
      const rs = fs.createReadStream(resolvedZip, { highWaterMark: 1024 * 1024 });
      rs.on('data', (chunk) => {
        sentBytes += chunk.length;
        const frac = totalBytes > 0 ? Math.min(1, sentBytes / totalBytes) : 0.5;
        const pct = Math.min(99, Math.round(pctBase + frac * pctSpan));
        task.percent = Math.max(1, pct);
        const rawPct = Math.floor(frac * 100);
        if (rawPct >= lastLogPct + 10) {
          lastLogPct = rawPct;
          task.logs.push(`☁️ Subiendo a Drive: ${rawPct}% (${fmtBytesNode(sentBytes)} / ${fmtBytesNode(totalBytes)})`);
        }
      });
      rs.on('error', (err) => { reqOut.destroy(err); reject(err); });
      rs.pipe(reqOut);
    });
    // Move older .zip versions of the same game in this Drive folder to Trash (recoverable for 30 days)
    try {
      const newFileId = (() => { try { return JSON.parse(uploadedBody || '{}').id || ''; } catch { return ''; } })();
      const normZipBase = (n) => String(n || '')
        .replace(/\.zip$/i, '')
        .replace(/\[[^\]]*\]|\([^)]*\)/g, ' ')
        .replace(/\bv?\d+(?:\.\d+){1,3}\b/gi, ' ')
        .toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
      const myBase = normZipBase(filename);
      if (newFileId && myBase.length >= 3) {
        const q = `'${tokData.folder_id}' in parents and trashed = false`;
        const lsRes = await fetch(`https://www.googleapis.com/drive/v3/files?q=${encodeURIComponent(q)}&fields=files(id,name)&pageSize=200`, {
          headers: { Authorization: `Bearer ${tokData.access_token}` },
          signal: AbortSignal.timeout(15000),
        });
        const lsJson = await lsRes.json().catch(() => ({}));
        for (const f of (lsJson.files || [])) {
          if (!f.id || f.id === newFileId || !/\.zip$/i.test(f.name || '')) continue;
          if (normZipBase(f.name) === myBase) {
            const trRes = await fetch(`https://www.googleapis.com/drive/v3/files/${encodeURIComponent(f.id)}`, {
              method: 'PATCH',
              headers: { Authorization: `Bearer ${tokData.access_token}`, 'Content-Type': 'application/json' },
              body: JSON.stringify({ trashed: true }),
              signal: AbortSignal.timeout(12000),
            });
            if (trRes.ok) task.logs.push(`🗑️ Versión anterior movida a la Papelera de Drive: ${f.name}`);
          }
        }
      }
    } catch {}
    try {
      task.logs.push('🔄 Escaneando biblioteca de Google Drive en GameFin...');
      await fetch(`${route.url}/api/libraries/${encodeURIComponent(String(libraryId))}/scan`, {
        method: 'POST',
        headers: authHeaders,
        signal: AbortSignal.timeout(30000),
      });
    } catch {}
    return;
  }

  let lastErr = null;
  for (let attempt = 1; attempt <= 3; attempt++) {
    let offset = 0;
    try {
      const stRes = await fetch(
        `${route.url}/api/libraries/${encodeURIComponent(String(libraryId))}/upload-status?filename=${encodeURIComponent(filename)}`,
        { headers: authHeaders, signal: AbortSignal.timeout(5000) }
      );
      if (stRes.ok) {
        const stData = await stRes.json();
        const partBytes = Number(stData.part_bytes || 0);
        if (partBytes > 0 && partBytes < totalBytes) {
          offset = partBytes;
          task.logs.push(`⏩ Reanudando subida desde ${fmtBytesNode(offset)} / ${fmtBytesNode(totalBytes)}...`);
        }
      }
    } catch {}

    const remainingBytes = totalBytes - offset;
    const targetUrl = new URL(
      `/api/libraries/${encodeURIComponent(String(libraryId))}/upload-game?filename=${encodeURIComponent(filename)}&offset=${offset}`,
      route.url
    );
    if (attempt === 1) task.logs.push(`🎯 Destino: ${targetUrl.origin}${targetUrl.pathname}`);

    try {
      await new Promise((resolve, reject) => {
        const reqOut = http.request(
          targetUrl,
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/octet-stream',
              'Content-Length': String(remainingBytes),
              'X-GameFin-Filename': encodeURIComponent(filename),
              ...authHeaders,
            },
          },
          (resIn) => {
            let body = '';
            resIn.on('data', (c) => { body += c.toString('utf8'); });
            resIn.on('end', () => {
              if (resIn.statusCode >= 200 && resIn.statusCode < 300) {
                task.logs.push(`✓ Servidor recibió el archivo (${resIn.statusCode}) y actualizó la biblioteca.`);
                resolve(body);
              } else {
                reject(new Error(`HTTP ${resIn.statusCode}: ${body.slice(0, 200)}`));
              }
            });
          }
        );
        reqOut.on('error', reject);

        let sentBytes = offset;
        let lastLogPct = Math.floor((offset / Math.max(1, totalBytes)) * 100);
        const rs = fs.createReadStream(resolvedZip, { start: offset, highWaterMark: 1024 * 1024 });
        rs.on('data', (chunk) => {
          sentBytes += chunk.length;
          const frac = totalBytes > 0 ? Math.min(1, sentBytes / totalBytes) : 0.5;
          const pct = Math.min(99, Math.round(pctBase + frac * pctSpan));
          task.percent = Math.max(1, pct);
          task.downloadedText = fmtBytesNode(sentBytes);
          const rawPct = Math.round(frac * 100);
          if (rawPct >= lastLogPct + 10) {
            lastLogPct = rawPct;
            task.logs.push(`Subiendo por Wi-Fi: ${task.downloadedText} / ${fmtBytesNode(totalBytes)} (${rawPct}%)`);
          }
        });
        rs.on('error', (err) => {
          reqOut.destroy(err);
          reject(err);
        });
        rs.pipe(reqOut);
      });
      return;
    } catch (err) {
      lastErr = err;
      if (attempt < 3) {
        task.logs.push(`⚠ Corte en intento ${attempt}/3 (${err.message}). Reintentando y reanudando en 3s...`);
        await new Promise((r) => setTimeout(r, 3000));
      }
    }
  }
  throw lastErr || new Error('Error subiendo el archivo.');
}

function startUploadZipTask(rawZipPath, libraryId) {
  const resolvedZip = path.resolve(String(rawZipPath || '').trim().replace(/^["']+|["']+$/g, '').replace(/^~(?=$|[\\/])/, os.homedir()));
  if (!resolvedZip || !fs.existsSync(resolvedZip)) {
    return { error: `No se encontró el archivo: ${resolvedZip}` };
  }
  const st = fs.statSync(resolvedZip);
  if (!st.isFile()) return { error: 'La ruta indicada no es un archivo.' };
  const filename = path.basename(resolvedZip);
  const totalBytes = st.size;

  const taskId = `upload_zip_${Date.now()}`;
  const task = {
    id: taskId,
    type: 'upload-zip',
    gameId: String(libraryId || 'lib'),
    argsList: [],
    status: 'running',
    logs: [`📡 Enviando ${filename} (${fmtBytesNode(totalBytes)}) al servidor GameFin (resumible)...`],
    exitCode: null,
    percent: 1,
    downloadedText: '0 B',
    totalText: fmtBytesNode(totalBytes),
    startedAt: Date.now(),
  };
  tasks.set(taskId, task);

  (async () => {
    try {
      await uploadFileResumableToServer(resolvedZip, libraryId, task, 0, 99);
      task.percent = 100;
      task.exitCode = 0;
      task.status = 'done';
      task.logs.push(`✓ ¡Listo! "${filename}" ya está en tu servidor GameFin.`);
    } catch (err) {
      task.exitCode = 1;
      task.status = 'error';
      task.logs.push(`✖ Error al enviar .zip: ${err.message}`);
    }
  })();

  return { ok: true, task };
}

function startPackAndUploadTask(gameId, libraryId, storeOnly = false, rawVersion = '', deleteAfter = true) {
  const reg = readJson(getActiveRegistryPath(), {});
  const entry = reg[String(gameId)];
  if (!entry || !entry.dir) return { error: 'Este juego no está instalado localmente.' };
  const srcDir = path.resolve(entry.dir);
  if (!fs.existsSync(srcDir)) return { error: `No existe la carpeta del juego: ${srcDir}` };

  // Avoid os.tmpdir() (/tmp is RAM tmpfs on Bazzite/Linux and fills up at ~4-8 GB!)
  const tmpBase = path.dirname(srcDir) || path.join(STATE_DIR, 'tmp');
  const tmpStage = path.join(tmpBase, `.gamefin-pack-${Date.now()}`);
  const safeBase = String(entry.title || path.basename(srcDir)).replace(/[^a-zA-Z0-9._-\s]/g, '_').trim() || `game_${gameId}`;
  const cleanVer = String(rawVersion || '').trim().replace(/[^a-zA-Z0-9._-]/g, '');
  const verTag = cleanVer ? (/^v/i.test(cleanVer) ? cleanVer : `v${cleanVer}`) : '';
  const baseWithVer = verTag ? `${safeBase} [${verTag}]` : safeBase;
  const outZip = path.join(tmpStage, `${baseWithVer}.zip`);
  const partZip = `${outZip}.part`;

  const taskId = `pack_upload_${gameId}_${Date.now()}`;
  const task = {
    id: taskId,
    type: 'pack-upload',
    gameId: String(gameId),
    argsList: [],
    status: 'running',
    logs: [
      `📦➜📡 [1/2] Empaquetando "${entry.title || safeBase}" (${storeOnly ? 'Store rápido' : 'Compresión rápida'})...`,
    ],
    exitCode: null,
    percent: 1,
    downloadedText: '',
    totalText: '',
    startedAt: Date.now(),
  };
  tasks.set(taskId, task);

  (async () => {
    try {
      await fs.promises.mkdir(tmpStage, { recursive: true });
      const { files, totalBytes } = await collectFilesRecursive(srcDir);
      const validFiles = files.filter((f) => f.type === 'file' && !/\.(part|tmp)$/i.test(f.rel) && !f.rel.includes('_iso_extract'));
      task.totalText = fmtBytesNode(totalBytes);
      task.logs.push(`📊 ${validFiles.length} archivos (${task.totalText})...`);

      const archiverMod = await import('../client/node_modules/archiver/index.js');
      const archiverFn = archiverMod.default || archiverMod;
      const output = fs.createWriteStream(partZip);
      const archive = archiverFn('zip', {
        store: Boolean(storeOnly),
        zlib: { level: storeOnly ? 0 : 1 },
        forceZip64: true,
      });

      let lastPct = -1;
      archive.on('progress', (prog) => {
        const processed = prog?.fs?.processedBytes || 0;
        const pct = totalBytes > 0 ? Math.min(45, Math.round((processed / totalBytes) * 45)) : 20;
        task.percent = Math.max(1, pct);
        task.downloadedText = fmtBytesNode(processed);
        if (pct >= lastPct + 10) {
          lastPct = pct;
          task.logs.push(`Empaquetando: ${task.downloadedText} / ${task.totalText} (${Math.round((pct / 45) * 100)}%)`);
        }
      });

      const donePromise = new Promise((resolve, reject) => {
        output.on('close', resolve);
        output.on('error', reject);
        archive.on('error', reject);
      });
      archive.pipe(output);
      for (const f of validFiles) {
        archive.file(f.full, { name: f.rel.replace(/\\/g, '/') });
      }
      await archive.finalize();
      await donePromise;
      await fs.promises.rename(partZip, outZip);

      const finalStat = await fs.promises.stat(outZip);
      task.totalText = fmtBytesNode(finalStat.size);
      task.logs.push(`📡 [2/2] Subiendo ${path.basename(outZip)} (${task.totalText}) por Wi-Fi...`);
      await uploadFileResumableToServer(outZip, libraryId, task, 45, 53);

      if (deleteAfter) {
        task.logs.push('🧹 Eliminando .zip temporal local...');
        try { await fs.promises.rm(tmpStage, { recursive: true, force: true }); } catch {}
      }

      task.percent = 100;
      task.exitCode = 0;
      task.status = 'done';
      task.logs.push(`✓ ¡Listo! "${path.basename(outZip)}" empaquetado y subido a tu servidor.`);
    } catch (err) {
      try { fs.rmSync(partZip, { force: true }); } catch {}
      task.exitCode = 1;
      task.status = 'error';
      task.logs.push(`✖ Error en Empaquetar y Subir: ${err.message}`);
    }
  })();

  return { ok: true, task };
}

function cleanOrphanPartFilesLocal(baseDir) {
  let count = 0;
  let freedBytes = 0;
  const targets = [baseDir, os.tmpdir()].filter((d) => d && fs.existsSync(d));
  const walk = (dir, depth) => {
    if (depth > 3) return;
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const ent of entries) {
      const full = path.join(dir, ent.name);
      if (ent.isFile() && /\.(gamefin\.part|zip\.part)$/i.test(ent.name)) {
        try {
          const sz = fs.statSync(full).size;
          fs.rmSync(full, { force: true });
          count++;
          freedBytes += sz;
        } catch {}
      } else if (ent.isDirectory() && depth < 3) {
        if (dir === os.tmpdir() && !ent.name.startsWith('gamefin-pack-')) continue;
        if (ent.name.startsWith('gamefin-pack-')) {
          try {
            const sz = dirSizeBytesSync(full);
            fs.rmSync(full, { recursive: true, force: true });
            count++;
            freedBytes += sz;
          } catch {}
        } else {
          walk(full, depth + 1);
        }
      }
    }
  };
  for (const t of targets) walk(t, 0);
  return { count, freedBytes };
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
    if (url.pathname === '/launcher/api/update/check') {
      try {
        return json(await checkLauncherGitHubUpdate());
      } catch (err) {
        return json({ error: err.message }, 502);
      }
    }
    if (url.pathname === '/launcher/api/update/apply' && req.method === 'POST') {
      const body = await readBody(req);
      const r = startSelfUpdateTask(body.downloadUrl, body.latestVersion, body.assetName);
      if (r.error) return json({ error: r.error }, 400);
      return json({ ok: true, task: r.task });
    }
    if (url.pathname === '/launcher/api/state') {
      const cfg = readJson(CONFIG_PATH, {});
      return json({
        server: cfg.server || process.env.GAMEFIN_SERVER || '',
        tailscaleServer: cfg.tailscaleServer || process.env.GAMEFIN_TAILSCALE_SERVER || '',
        activeServer: cachedRoute.url || cfg.server || cfg.tailscaleServer || '',
        viaTailscale: cachedRoute.viaTailscale,
        installDir: getDefaultInstallDir(cfg),
        installed: readJson(getActiveRegistryPath(), {}),
        emulators: readJson(EMULATORS_PATH, {}),
        activeUser: getActiveProfileFromConfig(),
      });
    }
    if (url.pathname === '/launcher/api/cover-cache' && req.method === 'GET') {
      const targetUrl = String(url.searchParams.get('url') || '').trim();
      if (!/^https?:\/\//i.test(targetUrl)) {
        res.writeHead(400);
        res.end();
        return;
      }
      const cacheDir = path.join(STATE_DIR, 'covers');
      const key = crypto.createHash('sha1').update(targetUrl).digest('hex');
      const dataFile = path.join(cacheDir, `${key}.img`);
      const ctFile = path.join(cacheDir, `${key}.ct`);
      try {
        if (fs.existsSync(dataFile)) {
          const ct = fs.existsSync(ctFile) ? fs.readFileSync(ctFile, 'utf8').trim() : 'image/jpeg';
          res.writeHead(200, { 'Content-Type': ct || 'image/jpeg', 'Cache-Control': 'public, max-age=86400' });
          fs.createReadStream(dataFile).pipe(res);
          return;
        }
        const cfg = readJson(CONFIG_PATH, {});
        const hdrs = {};
        if (cfg.lanPin) hdrs['X-GameFin-Pin'] = String(cfg.lanPin);
        const r = await fetch(targetUrl, { headers: hdrs, signal: AbortSignal.timeout(8000) });
        if (!r.ok) {
          res.writeHead(r.status);
          res.end();
          return;
        }
        const ct = r.headers.get('content-type') || 'image/jpeg';
        const buf = Buffer.from(await r.arrayBuffer());
        if (buf.length > 0 && buf.length < 15 * 1024 * 1024 && ct.startsWith('image/')) {
          try {
            fs.mkdirSync(cacheDir, { recursive: true });
            fs.writeFileSync(dataFile, buf);
            fs.writeFileSync(ctFile, ct, 'utf8');
          } catch {}
        }
        res.writeHead(200, { 'Content-Type': ct, 'Cache-Control': 'public, max-age=86400' });
        res.end(buf);
      } catch {
        res.writeHead(502);
        res.end();
      }
      return;
    }
    if (url.pathname === '/launcher/api/profiles' && req.method === 'GET') {
      const cfg = readJson(CONFIG_PATH, {});
      const route = await resolveActiveServer(cfg);
      const activeUser = getActiveProfileFromConfig();
      if (!route.url) return json({ error: 'Servidor GameFin no conectado', users: [], activeUser }, 502);
      try {
        const r = await fetch(`${route.url}/api/users`, { signal: AbortSignal.timeout(5000) });
        const data = await r.json();
        return json({ users: data.users || [], activeUser });
      } catch (err) {
        return json({ error: err.message, users: [], activeUser }, 502);
      }
    }
    if (url.pathname === '/launcher/api/profiles/select' && req.method === 'POST') {
      const body = await readBody(req);
      const cfg = readJson(CONFIG_PATH, {});
      const route = await resolveActiveServer(cfg);
      if (!route.url) return json({ error: 'Servidor GameFin no conectado' }, 502);
      try {
        const r = await fetch(`${route.url}/api/auth/login`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ user_id: Number(body.user_id), pin: String(body.pin || '') }),
          signal: AbortSignal.timeout(5000),
        });
        const data = await r.json();
        if (!r.ok || data.error || !data.user) {
          return json({ error: data.error || 'PIN incorrecto.' }, r.status || 401);
        }
        cfg.activeUserId = data.user.id;
        cfg.activeUserName = data.user.name;
        cfg.activeUserColor = data.user.avatar_color || '#00a4dc';
        cfg.activeUserIsAdmin = Boolean(data.user.is_admin);
        writeJson(CONFIG_PATH, cfg);
        return json({ ok: true, user: data.user });
      } catch (err) {
        return json({ error: err.message }, 502);
      }
    }
    if (url.pathname === '/launcher/api/profiles/create' && req.method === 'POST') {
      const body = await readBody(req);
      const cfg = readJson(CONFIG_PATH, {});
      const route = await resolveActiveServer(cfg);
      if (!route.url) return json({ error: 'Servidor GameFin no conectado' }, 502);
      try {
        const r = await fetch(`${route.url}/api/users`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            name: String(body.name || '').trim(),
            pin: String(body.pin || '').trim(),
            avatar_color: String(body.avatar_color || '#00a4dc'),
          }),
          signal: AbortSignal.timeout(5000),
        });
        const data = await r.json();
        if (!r.ok || data.error) return json({ error: data.error || 'Error creando perfil.' }, r.status || 400);
        return json({ ok: true, user: data.user });
      } catch (err) {
        return json({ error: err.message }, 502);
      }
    }
    if (url.pathname === '/launcher/api/install-dir' && req.method === 'POST') {
      const body = await readBody(req);
      const raw = String(body.installDir || '').trim();
      if (!raw) return json({ error: 'Ingresá una ruta válida.' }, 400);
      const resolved = path.resolve(raw.replace(/^~(?=$|[\\/])/, os.homedir()));
      const cfg = readJson(CONFIG_PATH, {});
      cfg.installDir = resolved;
      writeJson(CONFIG_PATH, cfg);
      return json({ ok: true, installDir: resolved });
    }
    if (url.pathname === '/launcher/api/disk-space' && req.method === 'GET') {
      const dirParam = url.searchParams.get('dir') || '';
      try {
        return json(getDiskSpaceInfo(dirParam));
      } catch (err) {
        return json({ ok: false, error: err.message });
      }
    }
    if (url.pathname === '/launcher/api/pending-sync' && req.method === 'GET') {
      return json({ items: Object.values(listPendingSaves()) });
    }
    if (url.pathname === '/launcher/api/pending-sync/flush' && req.method === 'POST') {
      return json(startPendingSyncFlushTask());
    }
    if (url.pathname.startsWith('/launcher/api/local-backups/') && req.method === 'GET') {
      const id = url.pathname.split('/').pop();
      let saveHint = '';
      try {
        const cfg = readJson(CONFIG_PATH, {});
        const route = await resolveActiveServer(cfg);
        if (route.url) {
          const r = await fetch(`${route.url}/api/games/${encodeURIComponent(id)}`, { signal: AbortSignal.timeout(3000) });
          if (r.ok) {
            const gData = await r.json();
            saveHint = gData?.save_path_hint || gData?.game?.save_path_hint || '';
          }
        }
      } catch {}
      return json({ backups: findLocalBackupsForGame(id, saveHint) });
    }
    if (url.pathname === '/launcher/api/local-backups/restore' && req.method === 'POST') {
      const body = await readBody(req);
      const r = restoreLocalBackupDir(body.backupPath, body.targetDir);
      return json(r, r.error ? 400 : 200);
    }
    if (url.pathname === '/launcher/api/libraries' && req.method === 'GET') {
      const cfg = readJson(CONFIG_PATH, {});
      const route = await resolveActiveServer(cfg);
      if (!route.url) return json({ error: 'Servidor GameFin no conectado', libraries: [] }, 502);
      try {
        const r = await fetch(`${route.url}/api/libraries`, { signal: AbortSignal.timeout(5000) });
        const data = await r.json();
        return json({ libraries: Array.isArray(data) ? data : (data.libraries || []) });
      } catch (err) {
        return json({ error: err.message, libraries: [] }, 502);
      }
    }
    if (url.pathname === '/launcher/api/upload-zip' && req.method === 'POST') {
      const prof = getActiveProfileFromConfig();
      if (prof && prof.id && !prof.is_admin) {
        return json({ error: 'Solo el administrador puede subir juegos al servidor.' }, 403);
      }
      const body = await readBody(req);
      const r = startUploadZipTask(body.zipPath, body.libraryId);
      if (r.error) return json({ error: r.error }, 400);
      return json({ ok: true, task: r.task });
    }
    if (url.pathname === '/launcher/api/pack-and-upload' && req.method === 'POST') {
      const prof = getActiveProfileFromConfig();
      if (prof && prof.id && !prof.is_admin) {
        return json({ error: 'Solo el administrador puede subir juegos al servidor.' }, 403);
      }
      const body = await readBody(req);
      const r = startPackAndUploadTask(
        body.gameId,
        body.libraryId,
        Boolean(body.storeOnly),
        body.version || '',
        body.deleteAfter !== false
      );
      if (r.error) return json({ error: r.error }, 400);
      return json({ ok: true, task: r.task });
    }
    if (url.pathname.startsWith('/launcher/api/cloud-saves/') && req.method === 'GET') {
      const id = url.pathname.split('/').pop();
      const cfg = readJson(CONFIG_PATH, {});
      const route = await resolveActiveServer(cfg);
      if (!route.url) return json({ error: 'Servidor GameFin no conectado', saves: [] }, 502);
      try {
        const headers = cfg.lanPin ? { 'X-GameFin-Pin': String(cfg.lanPin) } : {};
        const r = await fetch(`${route.url}/api/games/${encodeURIComponent(id)}/saves`, { headers, signal: AbortSignal.timeout(5000) });
        const data = await r.json();
        return json({ saves: data.saves || [] });
      } catch (err) {
        return json({ error: err.message, saves: [] }, 502);
      }
    }
    if (url.pathname === '/launcher/api/maintenance/clean-orphans' && req.method === 'POST') {
      const cfg = readJson(CONFIG_PATH, {});
      const local = cleanOrphanPartFilesLocal(getDefaultInstallDir(cfg));
      let serverRes = { count: 0, freedBytes: 0 };
      try {
        const route = await resolveActiveServer(cfg);
        if (route.url) {
          const headers = cfg.lanPin ? { 'X-GameFin-Pin': String(cfg.lanPin) } : {};
          const r = await fetch(`${route.url}/api/maintenance/clean-orphans`, { method: 'POST', headers, signal: AbortSignal.timeout(8000) });
          if (r.ok) {
            const d = await r.json();
            serverRes = { count: Number(d.count || 0), freedBytes: Number(d.freed_bytes || d.freedBytes || 0) };
          }
        }
      } catch {}
      return json({ ok: true, local, server: serverRes });
    }
    if (url.pathname === '/launcher/api/browse-fs' && req.method === 'GET') {
      const raw = String(url.searchParams.get('dir') || '').trim().replace(/^["']+|["']+$/g, '');
      const extFilter = String(url.searchParams.get('ext') || '').trim().toLowerCase();
      const roots = [];
      if (process.platform === 'win32') {
        roots.push({ label: '🏠 Usuario', path: os.homedir() });
        for (let c = 67; c <= 90; c++) {
          const drv = `${String.fromCharCode(c)}:\\`;
          try {
            if (fs.existsSync(drv)) roots.push({ label: `💾 ${drv}`, path: drv });
          } catch {}
        }
      } else {
        roots.push({ label: '🏠 Home', path: os.homedir() });
        for (const cand of ['/var/mnt', '/run/media', '/mnt', '/']) {
          try {
            if (fs.existsSync(cand)) roots.push({ label: `💾 ${cand}`, path: cand });
          } catch {}
        }
      }

      let cur = raw ? path.resolve(raw.replace(/^~(?=$|[\\/])/, os.homedir())) : getDefaultInstallDir();
      if (!fs.existsSync(cur)) cur = os.homedir();
      try {
        if (fs.statSync(cur).isFile()) cur = path.dirname(cur);
      } catch {
        cur = os.homedir();
      }

      const dirs = [];
      const files = [];
      try {
        const entries = fs.readdirSync(cur, { withFileTypes: true });
        for (const ent of entries) {
          if (ent.name.startsWith('.') || ent.name === '$RECYCLE.BIN' || ent.name === 'System Volume Information') continue;
          const full = path.join(cur, ent.name);
          if (ent.isDirectory()) {
            dirs.push({ name: ent.name, path: full });
          } else if (ent.isFile() && extFilter && ent.name.toLowerCase().endsWith(extFilter)) {
            let size = 0;
            try { size = fs.statSync(full).size; } catch {}
            files.push({ name: ent.name, path: full, size });
          }
        }
        dirs.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }));
        files.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }));
      } catch (err) {
        return json({ error: `No se pudo leer la carpeta ${cur}: ${err.message}`, roots, current: cur, parent: path.dirname(cur), dirs: [], files: [] });
      }
      const parent = path.dirname(cur);
      return json({
        ok: true,
        current: cur,
        parent: parent !== cur ? parent : '',
        roots,
        dirs,
        files,
      });
    }
    if (url.pathname === '/launcher/api/pick-folder' && req.method === 'POST') {
      const body = await readBody(req);
      const picked = await pickFolderDialog(body.initialDir || '');
      return json(picked);
    }
    if (url.pathname === '/launcher/api/move-install' && req.method === 'POST') {
      const body = await readBody(req);
      const result = startMoveInstallTask(body.gameId, body.targetBaseDir);
      if (result.error) return json({ error: result.error }, 400);
      return json({ ok: true, task: result.task });
    }
    if (url.pathname === '/launcher/api/pack-zip' && req.method === 'POST') {
      const body = await readBody(req);
      const result = startPackZipTask(body.gameId, body.outputDir, Boolean(body.storeOnly), body.version || '');
      if (result.error) return json({ error: result.error }, 400);
      return json({ ok: true, task: result.task });
    }
    if (url.pathname.startsWith('/launcher/api/install-extras/') && req.method === 'GET') {
      const id = url.pathname.split('/').pop();
      const entry = readJson(getActiveRegistryPath(), {})[String(id)];
      if (!entry?.dir) return json({ isos: [], subfolders: [] });
      return json(inspectInstallExtras(entry.dir));
    }
    if (url.pathname === '/launcher/api/open-folder' && req.method === 'POST') {
      const body = await readBody(req);
      const r = openFolderNative(body.path);
      return json(r, r.error ? 400 : 200);
    }
    if (url.pathname === '/launcher/api/mount-iso' && req.method === 'POST') {
      const body = await readBody(req);
      const r = await mountIsoNative(body.path);
      return json(r, r.error ? 400 : 200);
    }
    if (url.pathname === '/launcher/api/discover') {
      const servers = await discoverLanServers(1200);
      return json({ servers });
    }
    if (url.pathname === '/launcher/api/server' && req.method === 'POST') {
      const body = await readBody(req);
      const cfg = readJson(CONFIG_PATH, {});
      if (body.server !== undefined) cfg.server = String(body.server || '').replace(/\/$/, '');
      if (body.tailscaleServer !== undefined) cfg.tailscaleServer = String(body.tailscaleServer || '').replace(/\/$/, '');
      if (body.lanPin !== undefined) cfg.lanPin = String(body.lanPin || '').trim();
      if (body.installDir !== undefined && String(body.installDir).trim()) {
        cfg.installDir = path.resolve(String(body.installDir).trim().replace(/^~(?=$|[\\/])/, os.homedir()));
      }
      writeJson(CONFIG_PATH, cfg);
      cachedRoute = { url: '', viaTailscale: false, checkedAt: 0 };
      const route = await resolveActiveServer(cfg, true);
      return json({ ok: true, server: cfg.server, tailscaleServer: cfg.tailscaleServer || '', installDir: getDefaultInstallDir(cfg), activeServer: route.url, viaTailscale: route.viaTailscale });
    }
    if (url.pathname === '/launcher/api/games') {
      const cfg = readJson(CONFIG_PATH, {});
      const route = await resolveActiveServer(cfg);
      const localInstalled = readJson(getActiveRegistryPath(), {});

      const loadDriveFallbackResponse = async () => {
        const fb = cfg.driveFallback || {};
        const bridgeUrl = fb.sharedBridgeUrl || fb.bridgeUrl || '';
        const bridgeSecret = fb.sharedBridgeSecret || fb.bridgeSecret || '';
        let fallbackGames = null;
        if (bridgeUrl) {
          try {
            const tu = new URL(bridgeUrl);
            tu.searchParams.set('action', 'token');
            if (bridgeSecret) tu.searchParams.set('secret', bridgeSecret);
            const tRes = await _origLauncherFetch(tu, { signal: AbortSignal.timeout(10000) });
            const tData = await tRes.json().catch(() => ({}));
            if (tRes.ok && tData.accessToken) {
              const parentClause = fb.catalogFolderId ? `'${fb.catalogFolderId}' in parents and ` : '';
              const q = encodeURIComponent(`${parentClause}name = 'gamefin-catalog.json' and trashed = false`);
              const sRes = await _origLauncherFetch(
                `https://www.googleapis.com/drive/v3/files?q=${q}&fields=files(id,name)&pageSize=1&supportsAllDrives=true&includeItemsFromAllDrives=true`,
                { headers: { Authorization: `Bearer ${tData.accessToken}` }, signal: AbortSignal.timeout(10000) }
              );
              const sData = sRes.ok ? await sRes.json().catch(() => ({})) : {};
              const fid = sData.files?.[0]?.id;
              if (fid) {
                const cRes = await _origLauncherFetch(
                  `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fid)}?alt=media`,
                  { headers: { Authorization: `Bearer ${tData.accessToken}` }, signal: AbortSignal.timeout(15000) }
                );
                if (cRes.ok) {
                  const snap = await cRes.json().catch(() => null);
                  if (snap && Array.isArray(snap.games)) {
                    fallbackGames = snap.games;
                    writeJson(CATALOG_CACHE_PATH, { updated_at: snap.updated_at || new Date().toISOString(), games: fallbackGames });
                  }
                }
              }
            }
          } catch {}
        }
        if (!fallbackGames) {
          const cached = readJson(CATALOG_CACHE_PATH, {});
          if (Array.isArray(cached.games) && cached.games.length > 0) {
            fallbackGames = cached.games;
          }
        }
        if (!fallbackGames) {
          return json({ games: [], installed: localInstalled, otherDevices: {} });
        }
        const prof = getActiveProfileFromConfig();
        const isAdmin = !prof.id || Boolean(prof.is_admin);
        const filtered = fallbackGames.filter((g) => {
          if (!isAdmin && g.is_hidden) return false;
          const isDrive = String(g.abs_path || '').startsWith('gdrive://');
          const isInst = Boolean(localInstalled[String(g.id)]);
          return isDrive || isInst;
        });
        return json({
          games: filtered,
          installed: localInstalled,
          otherDevices: {},
          activeServer: 'Google Drive (Respaldo)',
          viaTailscale: false,
          driveFallbackMode: true,
        });
      };

      if (!route.url) return await loadDriveFallbackResponse();
      const myHost = os.hostname();
      // Report our installed games in background so other PCs/Bazzite know what we have
      fetch(`${route.url}/api/devices/installs`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ device: myHost, platform: process.platform, games: Object.keys(localInstalled) }),
        signal: AbortSignal.timeout(3000),
      }).catch(() => {});

      // Sync Drive fallback credentials in background (so PC/Bazzite is ready if tablet goes offline)
      const lastFbSync = Number(cfg.driveFallback?.syncedAt || 0);
      if (Date.now() - lastFbSync > 10 * 60 * 1000) {
        fetch(`${route.url}/api/drive/fallback-credentials`, { signal: AbortSignal.timeout(4000) })
          .then((fr) => (fr.ok ? fr.json() : null))
          .then((fbData) => {
            if (fbData && (fbData.bridge_url || fbData.shared_bridge_url)) {
              const latestCfg = readJson(CONFIG_PATH, {});
              latestCfg.driveFallback = {
                enabled: Boolean(fbData.enabled),
                bridgeUrl: fbData.bridge_url || '',
                bridgeSecret: fbData.bridge_secret || '',
                folderId: fbData.folder_id || '',
                sharedBridgeUrl: fbData.shared_bridge_url || fbData.bridge_url || '',
                sharedBridgeSecret: fbData.shared_bridge_secret || fbData.bridge_secret || '',
                catalogFolderId: fbData.catalog_folder_id || '',
                syncedAt: Date.now(),
              };
              writeJson(CONFIG_PATH, latestCfg);
            }
          })
          .catch(() => {});
      }

      try {
        const [r, devRes] = await Promise.all([
          fetch(`${route.url}/api/games`, { signal: AbortSignal.timeout(8000) }),
          fetch(`${route.url}/api/devices/installs`, { signal: AbortSignal.timeout(3500) }).catch(() => null),
        ]);
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        const data = await r.json();
        const gamesList = data.games || [];
        try {
          writeJson(CATALOG_CACHE_PATH, { updated_at: new Date().toISOString(), games: gamesList });
        } catch {}
        const otherDevices = {};
        if (devRes && devRes.ok) {
          try {
            const devData = await devRes.json();
            for (const [devName, info] of Object.entries(devData.devices || {})) {
              if (devName === myHost) continue;
              for (const gid of info?.games || []) {
                const k = String(gid);
                if (!otherDevices[k]) otherDevices[k] = [];
                if (!otherDevices[k].includes(devName)) otherDevices[k].push(devName);
              }
            }
          } catch {}
        }
        return json({
          games: gamesList,
          installed: localInstalled,
          otherDevices,
          activeServer: route.url,
          viaTailscale: route.viaTailscale,
          driveFallbackMode: false,
        });
      } catch {
        return await loadDriveFallbackResponse();
      }
    }
    if (url.pathname.startsWith('/launcher/api/games/') && url.pathname.endsWith('/detect-saves-smart') && req.method === 'POST') {
      const id = url.pathname.replace('/launcher/api/games/', '').replace('/detect-saves-smart', '').replace(/\/+$/, '');
      const cfg = readJson(CONFIG_PATH, {});
      const route = await resolveActiveServer(cfg);
      if (!route.url) return json({ error: 'Servidor no configurado.' }, 400);
      const reg = readJson(getActiveRegistryPath(), {});
      const entry = reg[String(id)] || {};
      const gameDir = entry.dir && fs.existsSync(entry.dir) ? entry.dir : '';

      const candidates = [];
      const seen = new Set();
      const addCand = (rawPath, label, source) => {
        const clean = String(rawPath || '').trim();
        if (!clean) return;
        const key = clean.toLowerCase().replace(/[\\/]+/g, '/').replace(/\/+$/, '');
        if (seen.has(key)) return;
        seen.add(key);
        candidates.push({ path: clean, label: label || '', source: source || 'database' });
      };

      // 1. Scan inside installed game folder (depth <= 4) for real save directories (portable %GAME_DIR%/...)
      if (gameDir) {
        const SAVE_DIR_RE = /^(savegames?|saves?|savedata|userdata|profile|profiles)$/i;
        const SKIP_DIR_RE = /^(_commonredist|redist|directx|vcredist|logs?|crashes?|crashreports?|shadercache|cache|1realtime|2hourly|3daily|backups?|autobackups?|\..*)$/i;
        const scanLocalSaves = (dir, depth = 0) => {
          if (depth > 4) return;
          let ents = [];
          try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
          for (const ent of ents) {
            if (!ent.isDirectory() || SKIP_DIR_RE.test(ent.name)) continue;
            const full = path.join(dir, ent.name);
            if (SAVE_DIR_RE.test(ent.name)) {
              const fp = fingerprintLocalSave(full);
              if (fp.exists && fp.fileCount > 0) {
                const rel = path.relative(gameDir, full).replace(/\\/g, '/');
                addCand(`%GAME_DIR%/${rel}`, 'Carpeta local del juego', 'disk');
              }
            }
            scanLocalSaves(full, depth + 1);
          }
        };
        scanLocalSaves(gameDir, 0);
      }

      // 2. Server DB suggestions (also gives us canonical game title)
      let gameTitle = entry.title || (gameDir ? path.basename(gameDir) : '');
      try {
        const sr = await fetch(`${route.url}/api/games/${encodeURIComponent(id)}/detect-save-path`, { signal: AbortSignal.timeout(8000) });
        const sd = await sr.json().catch(() => ({}));
        if (sd.game?.title) gameTitle = sd.game.title;
        for (const s of (sd.suggestions || [])) addCand(s.path, s.label || s.notes || '', s.source || 'database');
      } catch {}

      // 2.5 Fuzzy disk scan across AppData / LocalAppData / Documents / Saved Games / Xbox Packages / Steam userdata / Proton compatdata
      const compatRoot = process.platform === 'linux' ? path.join(os.homedir(), '.local', 'share', 'Steam', 'steamapps', 'compatdata') : '';
      let compatDirs = [];
      if (compatRoot && fs.existsSync(compatRoot)) {
        try {
          compatDirs = fs.readdirSync(compatRoot, { withFileTypes: true })
            .filter((d) => d.isDirectory())
            .map((d) => path.join(compatRoot, d.name, 'pfx', 'drive_c', 'users', 'steamuser'))
            .filter((p) => fs.existsSync(p));
        } catch {}
      }

      const STOP_WORDS = new Set(['the', 'and', 'for', 'with', 'from', 'edition', 'complete', 'deluxe', 'definitive', 'remastered', 'goty', 'game', 'games', 'portable', 'steam', 'windows', 'version', 'repack', 'elamigos', 'fitgirl', 'dodi', 'update', 'dlc']);
      const rawWords = `${gameTitle} ${gameDir ? path.basename(gameDir) : ''}`
        .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
        .replace(/\[[^\]]*\]|\([^)]*\)/g, ' ')
        .toLowerCase()
        .split(/[^a-z0-9]+/)
        .filter((w) => w.length >= 4 && !STOP_WORDS.has(w) && !/^v?\d+$/.test(w));
      const compactTitle = String(gameTitle || '').toLowerCase().replace(/[^a-z0-9]+/g, '');
      const fuzzyTokens = Array.from(new Set([...rawWords, ...(compactTitle.length >= 5 ? [compactTitle] : [])]));
      const fuzzyMatchName = (name) => {
        const n = String(name || '').toLowerCase().replace(/[^a-z0-9]+/g, '');
        if (!n || n.length < 3) return false;
        return fuzzyTokens.some((t) => n.includes(t) || (n.length >= 5 && t.includes(n)));
      };

      const drillSaveSubdir = (baseDir) => {
        const preferred = ['Saved/SaveGames', 'SaveGames', 'Saves', 'SaveData', 'Save', 'SystemAppData/wgs', 'LocalState'];
        for (const sub of preferred) {
          const p = path.join(baseDir, sub);
          if (fs.existsSync(p)) {
            const fp = fingerprintLocalSave(p);
            if (fp.exists && fp.fileCount > 0) return { dir: p, sub };
          }
        }
        const fp = fingerprintLocalSave(baseDir);
        if (fp.exists && fp.fileCount > 0) return { dir: baseDir, sub: '' };
        return null;
      };

      const SKIP_ROOT_DIRS = /^(windows|windowsapps|google|temp|cache|crashdumps|nvidia|amd|intel|programs|discord|spotify|vscode|code|jetbrains|npm|node_modules|pip|python|opera|mozilla|brave|edge|chrome|adobe|steam|epicgameslauncher|gamefin|d3dscache|squirreltemp|packages|onedrive|teams|office|tokenbroker|vault|credentials|crypto|protect|internet explorer|media player|systemcertificates)$/i;
      const scanFuzzyRoot = (rootDir, prefixVar) => {
        if (!rootDir || !fs.existsSync(rootDir)) return;
        let ents = [];
        try { ents = fs.readdirSync(rootDir, { withFileTypes: true }); } catch { return; }
        for (const ent of ents) {
          if (!ent.isDirectory() || ent.name.startsWith('.')) continue;
          const full = path.join(rootDir, ent.name);
          if (ent.name.toLowerCase() === 'packages' && prefixVar === '%LOCALAPPDATA%') {
            // Check Xbox/UWP Packages matching game tokens
            let pkgs = [];
            try { pkgs = fs.readdirSync(full, { withFileTypes: true }); } catch {}
            for (const pkg of pkgs) {
              if (!pkg.isDirectory() || !fuzzyMatchName(pkg.name)) continue;
              const hit = drillSaveSubdir(path.join(full, pkg.name));
              if (hit) {
                const rel = path.relative(rootDir, hit.dir).replace(/\\/g, '/');
                addCand(`${prefixVar}/${rel}`, 'Xbox / Microsoft Store en disco', 'disk');
              }
            }
            continue;
          }
          if (SKIP_ROOT_DIRS.test(ent.name)) continue;
          if (fuzzyMatchName(ent.name)) {
            const hit = drillSaveSubdir(full);
            if (hit) {
              const rel = path.relative(rootDir, hit.dir).replace(/\\/g, '/');
              addCand(`${prefixVar}/${rel}`, 'Detectada en disco', 'disk');
            }
            continue;
          }
          // Check 1 level deeper for publisher folders (e.g. "Microsoft/Gears of War E-Day", "The Coalition/...", "FromSoftware/...")
          let subEnts = [];
          try { subEnts = fs.readdirSync(full, { withFileTypes: true }); } catch {}
          for (const sub of subEnts) {
            if (!sub.isDirectory() || sub.name.startsWith('.') || SKIP_ROOT_DIRS.test(sub.name)) continue;
            if (fuzzyMatchName(sub.name)) {
              const hit = drillSaveSubdir(path.join(full, sub.name));
              if (hit) {
                const rel = path.relative(rootDir, hit.dir).replace(/\\/g, '/');
                addCand(`${prefixVar}/${rel}`, 'Detectada en disco', 'disk');
              }
            }
          }
        }
      };

      if (fuzzyTokens.length > 0) {
        if (process.platform === 'win32') {
          const home = os.homedir();
          scanFuzzyRoot(process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local'), '%LOCALAPPDATA%');
          scanFuzzyRoot(process.env.APPDATA || path.join(home, 'AppData', 'Roaming'), '%APPDATA%');
          scanFuzzyRoot(path.join(home, 'Documents'), '%DOCUMENTS%');
          scanFuzzyRoot(path.join(home, 'Documents', 'My Games'), '%DOCUMENTS%/My Games');
          scanFuzzyRoot(path.join(home, 'Saved Games'), '%USERPROFILE%/Saved Games');
          scanFuzzyRoot(path.join(process.env.PUBLIC || 'C:\\Users\\Public', 'Documents'), '%PUBLIC%/Documents');
        } else if (compatDirs.length) {
          for (const su of compatDirs) {
            scanFuzzyRoot(path.join(su, 'AppData', 'Local'), '%LOCALAPPDATA%');
            scanFuzzyRoot(path.join(su, 'AppData', 'Roaming'), '%APPDATA%');
            scanFuzzyRoot(path.join(su, 'Documents'), '%DOCUMENTS%');
            scanFuzzyRoot(path.join(su, 'Documents', 'My Games'), '%DOCUMENTS%/My Games');
            scanFuzzyRoot(path.join(su, 'Saved Games'), '%USERPROFILE%/Saved Games');
          }
        }
      }

      // 2.6 Recent save-file scan (last 24h, depth <= 5) — catches games with studio/codename folders (like PowerShell LastWriteTime check)
      const RECENT_CUTOFF_MS = Date.now() - 24 * 60 * 60 * 1000;
      const RECENT_FILE_RE = /\.(sav|sl2|save|srm|ess|fos|slot|state)$/i;
      const RECENT_NAME_RE = /(save|slot|campaign|checkpoint)/i;
      const RECENT_SKIP_RE = /^(windows|windowsapps|google|temp|tmp|cache|caches|code cache|gpucache|shadercache|crashdumps|nvidia|amd|intel|programs|discord|spotify|vscode|code|jetbrains|npm|node_modules|pip|python|opera|mozilla|brave|edge|chrome|adobe|steam|epicgameslauncher|gamefin|d3dscache|squirreltemp|1realtime|2hourly|3daily|backups?|autobackups?|logs?|crashes?|webcache|blob_storage|indexeddb|local storage|session storage|onedrive|teams|office|tokenbroker|vault|credentials|crypto|protect|internet explorer|media player|systemcertificates)$/i;
      const recentHits = new Map(); // key -> { portablePath, mtimeMs }

      const scanRecentRoot = (rootDir, prefixVar) => {
        if (!rootDir || !fs.existsSync(rootDir)) return;
        const walkRecent = (dir, depth) => {
          if (depth > 5) return;
          let ents = [];
          try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
          for (const ent of ents) {
            if (ent.name.startsWith('.')) continue;
            const full = path.join(dir, ent.name);
            if (ent.isDirectory()) {
              if (ent.name.toLowerCase() === 'packages' && depth === 0 && prefixVar === '%LOCALAPPDATA%') {
                walkRecent(full, depth + 1);
                continue;
              }
              if (RECENT_SKIP_RE.test(ent.name)) continue;
              walkRecent(full, depth + 1);
            } else if (ent.isFile()) {
              const nameMatch = RECENT_FILE_RE.test(ent.name) || RECENT_NAME_RE.test(ent.name) || fuzzyMatchName(ent.name);
              if (!nameMatch) continue;
              const relFromRoot = path.relative(rootDir, full).replace(/\\/g, '/');
              if (isMachineConfigFile(relFromRoot)) continue;
              let st;
              try { st = fs.statSync(full); } catch { continue; }
              if (st.mtimeMs < RECENT_CUTOFF_MS || st.size === 0 || st.size > 200 * 1024 * 1024) continue;
              const parentDir = path.dirname(full);
              const parentRel = path.relative(rootDir, parentDir).replace(/\\/g, '/');
              if (!parentRel || parentRel === '.') continue;
              const portable = `${prefixVar}/${parentRel}`;
              const prev = recentHits.get(portable);
              if (!prev || st.mtimeMs > prev.mtimeMs) {
                recentHits.set(portable, { portablePath: portable, mtimeMs: st.mtimeMs });
              }
            }
          }
        };
        walkRecent(rootDir, 0);
      };

      if (process.platform === 'win32') {
        const home = os.homedir();
        scanRecentRoot(process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local'), '%LOCALAPPDATA%');
        scanRecentRoot(process.env.APPDATA || path.join(home, 'AppData', 'Roaming'), '%APPDATA%');
        scanRecentRoot(path.join(home, 'Documents'), '%DOCUMENTS%');
        scanRecentRoot(path.join(home, 'Saved Games'), '%USERPROFILE%/Saved Games');
      } else if (compatDirs.length) {
        for (const su of compatDirs) {
          scanRecentRoot(path.join(su, 'AppData', 'Local'), '%LOCALAPPDATA%');
          scanRecentRoot(path.join(su, 'AppData', 'Roaming'), '%APPDATA%');
          scanRecentRoot(path.join(su, 'Documents'), '%DOCUMENTS%');
          scanRecentRoot(path.join(su, 'Saved Games'), '%USERPROFILE%/Saved Games');
        }
      }

      const sortedRecent = Array.from(recentHits.values()).sort((a, b) => b.mtimeMs - a.mtimeMs).slice(0, 6);
      for (const hit of sortedRecent) {
        const minsAgo = Math.max(1, Math.round((Date.now() - hit.mtimeMs) / 60000));
        const ageLabel = minsAgo < 60 ? `hace ${minsAgo} min` : `hace ${Math.round(minsAgo / 60)} h`;
        addCand(hit.portablePath, `🕒 Save reciente (${ageLabel})`, 'disk');
      }

      // Check Steam userdata/<steamId>/<storeId>/remote if this is a Steam game with known AppID
      if (entry.storeId && /^\d+$/.test(String(entry.storeId))) {
        const steamUserdataRoots = process.platform === 'win32'
          ? ['C:\\Program Files (x86)\\Steam\\userdata', 'C:\\Program Files\\Steam\\userdata']
          : [path.join(os.homedir(), '.local', 'share', 'Steam', 'userdata')];
        for (const udRoot of steamUserdataRoots) {
          if (!fs.existsSync(udRoot)) continue;
          let uids = [];
          try { uids = fs.readdirSync(udRoot, { withFileTypes: true }); } catch {}
          for (const u of uids) {
            if (!u.isDirectory() || !/^\d+$/.test(u.name)) continue;
            const remoteDir = path.join(udRoot, u.name, String(entry.storeId), 'remote');
            if (fs.existsSync(remoteDir)) {
              const fp = fingerprintLocalSave(remoteDir);
              if (fp.exists && fp.fileCount > 0) addCand(remoteDir, 'Steam Userdata en disco', 'disk');
            }
          }
        }
      }

      // 3. Server AI suggestions (optional; skipped cleanly if AI is disabled)
      let aiUsed = false;
      let aiError = '';
      try {
        const osLabel = process.platform === 'win32' ? 'Windows' : 'Linux/Bazzite (Proton/Wine)';
        const ar = await fetch(`${route.url}/api/games/${encodeURIComponent(id)}/ai/suggest-saves`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ os: osLabel }),
          signal: AbortSignal.timeout(25000),
        });
        const ad = await ar.json().catch(() => ({}));
        if (ar.ok && Array.isArray(ad.suggestions)) {
          aiUsed = true;
          for (const s of ad.suggestions) addCand(s.path, s.notes || s.label || '', 'ai');
        } else if (ad.error) {
          aiError = ad.error;
        }
      } catch (err) {
        aiError = err.message || '';
      }

      // 4. Verify each candidate on real disk (Windows + Linux/Bazzite Proton compatdata)

      const verifyOnDisk = (rawPath) => {
        const direct = expandSavePath(rawPath, gameDir);
        if (direct && !/%[A-Za-z_]+%/.test(direct) && fs.existsSync(direct)) {
          const fp = fingerprintLocalSave(direct);
          return { existsOnDisk: true, resolvedPath: direct, fileCount: fp.fileCount, totalBytes: fp.totalBytes };
        }
        // On Linux/Bazzite, also test Windows env templates inside Proton compatdata prefixes
        if (compatDirs.length && /%(APPDATA|LOCALAPPDATA|USERPROFILE|DOCUMENTS)%/i.test(rawPath)) {
          let relSub = rawPath
            .replace(/^%APPDATA%[\\/]?/i, 'AppData/Roaming/')
            .replace(/^%LOCALAPPDATA%[\\/]?/i, 'AppData/Local/')
            .replace(/^%DOCUMENTS%[\\/]?/i, 'Documents/')
            .replace(/^%USERPROFILE%[\\/]?/i, '')
            .replace(/\\/g, '/');
          for (const su of compatDirs) {
            const p = path.join(su, relSub);
            if (fs.existsSync(p)) {
              const fp = fingerprintLocalSave(p);
              if (fp.fileCount > 0) {
                return { existsOnDisk: true, resolvedPath: p, fileCount: fp.fileCount, totalBytes: fp.totalBytes };
              }
            }
          }
        }
        return { existsOnDisk: false, resolvedPath: direct, fileCount: 0, totalBytes: 0 };
      };

      const verified = candidates.map((c) => ({ ...c, ...verifyOnDisk(c.path) }));
      verified.sort((a, b) => {
        if (a.existsOnDisk !== b.existsOnDisk) return a.existsOnDisk ? -1 : 1;
        if (a.fileCount !== b.fileCount) return b.fileCount - a.fileCount;
        return 0;
      });
      return json({ suggestions: verified.slice(0, 12), aiUsed, aiError });
    }
    if (url.pathname.startsWith('/launcher/api/games/') && req.method === 'PATCH') {
      const id = url.pathname.split('/').pop();
      const body = await readBody(req);
      const cfg = readJson(CONFIG_PATH, {});
      const route = await resolveActiveServer(cfg);
      if (!route.url) return json({ error: 'Servidor no configurado.' }, 400);
      const r = await fetch(`${route.url}/api/games/${id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(8000),
      });
      const respJson = await r.json().catch(() => ({}));
      if (r.ok && body.save_path_hint !== undefined) {
        const reg = readJson(getActiveRegistryPath(), {});
        if (reg[String(id)]) {
          reg[String(id)].savePath = String(body.save_path_hint || '').trim();
          writeJson(getActiveRegistryPath(), reg);
        }
      }
      return json(respJson, r.status);
    }
    if (url.pathname === '/launcher/api/metadata/search') {
      const cfg = readJson(CONFIG_PATH, {});
      const route = await resolveActiveServer(cfg);
      if (!route.url) return json({ error: 'Servidor no configurado.' }, 400);
      const q = url.searchParams.get('q') || '';
      const provider = url.searchParams.get('provider') || 'steamgriddb';
      const r = await fetch(
        `${route.url}/api/metadata/search?q=${encodeURIComponent(q)}&provider=${encodeURIComponent(provider)}`,
        { signal: AbortSignal.timeout(12000) }
      );
      return json(await r.json(), r.status);
    }
    if (url.pathname === '/launcher/api/system-status') {
      const cfg = readJson(CONFIG_PATH, {});
      const route = await resolveActiveServer(cfg);
      if (!route.url) return json({});
      const r = await fetch(`${route.url}/api/system/status`, { signal: AbortSignal.timeout(5000) });
      return json(await r.json());
    }
    if (url.pathname === '/launcher/api/action' && req.method === 'POST') {
      const body = await readBody(req);
      const cfg = readJson(CONFIG_PATH, {});
      const route = await resolveActiveServer(cfg);
      const argsList = [body.type, String(body.gameId)];
      if (route.url) argsList.push('--server', route.url);
      if (body.type === 'install') {
        const rawDest = String(body.destDir || '').trim();
        const destDir = rawDest
          ? path.resolve(rawDest.replace(/^~(?=$|[\\/])/, os.homedir()))
          : getDefaultInstallDir(cfg);
        if (body.saveDefaultDir && rawDest) {
          cfg.installDir = destDir;
          writeJson(CONFIG_PATH, cfg);
        }
        argsList.push('--dest', destDir);
      }
      if (body.type === 'play' && ['local', 'cloud', 'newest'].includes(body.conflictPolicy)) {
        argsList.push('--conflict', body.conflictPolicy);
      }
      if (body.type === 'save-pull' && body.saveId) {
        argsList.push('--save-id', String(body.saveId));
      }
      const task = runClientTask(body.type, body.gameId, argsList);
      return json({ task });
    }
    if (url.pathname === '/launcher/api/tasks') {
      return json({ tasks: Array.from(tasks.values()) });
    }
    if (url.pathname.startsWith('/launcher/api/task/') && req.method === 'POST') {
      const parts = url.pathname.split('/').filter(Boolean);
      const id = parts[3];
      const cmd = parts[4];
      const task = tasks.get(id);
      if (!task) return json({ error: 'Tarea no encontrada.' }, 404);
      const child = taskProcs.get(id);
      if (cmd === 'pause') {
        task.status = 'paused';
        task.logs.push('⏸ Descarga pausada por el usuario.');
        if (child && child.pid) {
          try {
            if (process.platform !== 'win32') process.kill(child.pid, 'SIGSTOP');
            else child.kill('SIGTERM');
          } catch {}
        }
        return json({ ok: true, task });
      }
      if (cmd === 'resume') {
        if (child && child.pid && process.platform !== 'win32') {
          try {
            process.kill(child.pid, 'SIGCONT');
            task.status = 'running';
            task.logs.push('▶ Descarga reanudada.');
            return json({ ok: true, task });
          } catch {}
        }
        // Re-spawn download (HTTP Range automatically resumes from partial file)
        task.status = 'cancelled';
        const resumed = runClientTask(task.type, task.gameId, task.argsList || ['install', String(task.gameId)]);
        return json({ ok: true, task: resumed });
      }
      if (cmd === 'cancel') {
        task.status = 'cancelled';
        task.logs.push('✖ Descarga cancelada por el usuario.');
        if (child && child.pid) {
          try {
            if (process.platform !== 'win32') {
              try { process.kill(child.pid, 'SIGCONT'); } catch {}
            }
            child.kill('SIGTERM');
          } catch {}
        }
        return json({ ok: true, task });
      }
    }
    if (url.pathname.startsWith('/launcher/api/task/')) {
      const id = url.pathname.split('/').pop();
      return json({ task: tasks.get(id) || null });
    }
    if (url.pathname === '/launcher/api/link-local' && req.method === 'POST') {
      const body = await readBody(req);
      const exe = String(body.exe || '').trim();
      if (!body.gameId || !exe) return json({ error: 'Falta gameId o ruta del ejecutable.' }, 400);
      const reg = readJson(getActiveRegistryPath(), {});
      reg[String(body.gameId)] = {
        title: body.title || `Juego #${body.gameId}`,
        dir: path.dirname(exe),
        exe,
        savePath: body.savePath || '',
        external: true,
        updatedAt: new Date().toISOString(),
      };
      writeJson(getActiveRegistryPath(), reg);
      return json({ ok: true, entry: reg[String(body.gameId)] });
    }
    if (url.pathname.startsWith('/launcher/api/uninstall/') && req.method === 'DELETE') {
      const id = url.pathname.split('/').pop();
      const reg = readJson(getActiveRegistryPath(), {});
      const entry = reg[id];
      if (entry?.dir && !entry.external && fs.existsSync(entry.dir)) {
        fs.rmSync(entry.dir, { recursive: true, force: true });
      }
      delete reg[id];
      writeJson(getActiveRegistryPath(), reg);
      return json({ ok: true });
    }
    if (url.pathname.startsWith('/launcher/api/deps/') && req.method === 'GET') {
      const id = url.pathname.split('/').pop();
      const reg = readJson(getActiveRegistryPath(), {});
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
      const saved = saveStreamingConfig(body);
      ensurePowerAgentServer();
      return json({ ok: true, config: saved });
    }
    if (url.pathname === '/launcher/api/streaming/sync-sunshine' && req.method === 'POST') {
      const cfg = readJson(CONFIG_PATH, {});
      const reg = readJson(getActiveRegistryPath(), {});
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
      child.on('close', async () => {
        const sc = loadStreamingConfig();
        if (sc.autoSleepOnExit && sc.powerPin && (body.action || 'stream') === 'stream') {
          try {
            task.logs.push('🌙 Sesión terminada: suspendiendo la PC Host en 15 s...');
            await new Promise((r) => setTimeout(r, 15000));
            await sendRemotePowerCommand('sleep', sc);
            task.logs.push('✓ PC Host suspendida.');
          } catch (err) {
            task.logs.push(`⚠ No se pudo suspender la PC Host: ${err.message}`);
          }
        }
      });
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
      const tool = body.tool === 'apollo' ? 'apollo' : body.tool === 'sunshine' ? 'sunshine' : 'moonlight';
      const child = installStreamingTool(tool);
      const task = attachChildTask('install-stream', tool, child, `⬇ Instalando ${tool}...`);
      return json({ task });
    }
    if (url.pathname === '/launcher/api/streaming/optimize-apollo' && req.method === 'POST') {
      try {
        const res = optimizeApolloForRtx5070Ti();
        return json(res);
      } catch (err) {
        return json({ error: err.message }, 500);
      }
    }
    if (url.pathname.startsWith('/launcher/api/saves/check-conflict/')) {
      const id = url.pathname.split('/').pop();
      try {
        const cfg = readJson(CONFIG_PATH, {});
        const entry = readJson(getActiveRegistryPath(), {})[id];
        if (!cfg.server || !entry) return json({ hasConflict: false, reason: 'not_installed' });
        const r = await fetch(`${cfg.server}/api/games/${id}/saves`, { signal: AbortSignal.timeout(4000) });
        const data = await r.json();
        const latest = (data.saves || [])[0] || null;
        const rawPath = data.game?.save_path_hint || entry.savePath || '';
        const localPath = expandSavePath(rawPath, entry.dir || '');
        if (!localPath || /%[A-Za-z_]+%/.test(localPath)) return json({ hasConflict: false, reason: 'no_save_path' });
        return json(detectSaveConflict(id, localPath, latest));
      } catch (err) {
        return json({ hasConflict: false, reason: 'error', error: err.message });
      }
    }
    if (url.pathname === '/launcher/api/streaming/sleep' && req.method === 'POST') {
      const body = await readBody(req);
      if (body.pin) saveStreamingConfig({ powerPin: String(body.pin).trim() });
      try {
        const r = await sendRemotePowerCommand(body.action === 'shutdown' ? 'shutdown' : 'sleep', loadStreamingConfig());
        return json({ ok: true, ...r });
      } catch (err) {
        return json({ error: err.message }, 502);
      }
    }
    if (url.pathname === '/launcher/api/streaming/diagnose') {
      return json(await diagnoseStreamingConnection(loadStreamingConfig()));
    }
    if (url.pathname === '/launcher/api/steam/add-launcher' && req.method === 'POST') {
      const iconCandidates = [
        path.resolve(__dirname, '../appimage/gamefin-duo.png'),
        path.resolve(__dirname, '../gamefin-duo.png'),
      ];
      const iconPath = iconCandidates.find((p) => fs.existsSync(p)) || '';
      let exe;
      let startDir;
      let launchOptions = '';
      const vbs = path.resolve(__dirname, '../windows/GameFin-Duo.vbs');
      if (process.env.APPIMAGE) {
        exe = process.env.APPIMAGE;
        startDir = path.dirname(exe);
      } else if (process.platform === 'win32' && fs.existsSync(vbs)) {
        exe = 'wscript.exe';
        startDir = path.dirname(vbs);
        launchOptions = `"${vbs}"`;
      } else {
        exe = process.execPath;
        startDir = path.resolve(__dirname, '..');
        launchOptions = `"${path.resolve(__dirname, 'gamefin-launcher.mjs')}"`;
      }
      try {
        return json(addShortcutToSteam({ appName: 'GameFin Duo', exe, startDir, launchOptions, iconPath, tags: ['GameFin'] }));
      } catch (err) {
        return json({ error: err.message }, 400);
      }
    }
    if (url.pathname === '/launcher/api/steam/sync-launch-options' && req.method === 'POST') {
      try {
        const steamWrapJsPath = path.resolve(__dirname, '../client/steam-wrap.mjs');
        const { wrapperPath } = ensureSteamWrapperScript({
          appImagePath: process.env.APPIMAGE || '',
          nodePath: process.execPath,
          steamWrapJsPath,
        });
        const reg = readJson(getActiveRegistryPath(), {});
        const appEntries = [];
        for (const [gameId, entry] of Object.entries(reg)) {
          if (entry?.store === 'Steam' && entry?.storeId && /^\d+$/.test(String(entry.storeId))) {
            appEntries.push({ steamAppId: String(entry.storeId), gameId: String(gameId) });
          }
        }
        const resObj = applySteamLaunchOptions(appEntries, wrapperPath);
        return json(resObj);
      } catch (err) {
        return json({ error: err.message }, 400);
      }
    }
    if (url.pathname === '/launcher/api/steam/add-game' && req.method === 'POST') {
      try {
        const body = await readBody(req);
        const gameId = String(body.gameId || '').trim();
        if (!gameId) return json({ error: 'Falta gameId.' }, 400);
        const steamWrapJsPath = path.resolve(__dirname, '../client/steam-wrap.mjs');
        const { wrapperPath } = ensureSteamWrapperScript({
          appImagePath: process.env.APPIMAGE || '',
          nodePath: process.execPath,
          steamWrapJsPath,
        });
        const reg = readJson(getActiveRegistryPath(), {});
        const entry = reg[gameId];
        if (!entry) {
          return json({
            ok: true,
            wrapperPath,
            message: `✓ Wrapper instalado en ${wrapperPath}. Pegá en Steam → Propiedades → Parámetros de lanzamiento:\n${wrapperPath} ${gameId} -- %command%`,
          });
        }
        if (entry.store === 'Steam' && entry.storeId && /^\d+$/.test(String(entry.storeId))) {
          const resObj = applySteamLaunchOptions([{ steamAppId: String(entry.storeId), gameId }], wrapperPath);
          return json(resObj);
        }
        // Non-Steam game: add directly to Steam shortcuts.vdf with Cloud Sync wrapper + Steam Grid artwork (poster, hero, capsule, icon)!
        const exe = entry.exe || entry.dir || '';
        if (!exe) return json({ error: 'Este juego no tiene un ejecutable local vinculado todavía.' }, 400);
        const exeStat = fs.existsSync(exe) && fs.statSync(exe).isFile();
        const startDir = exeStat ? path.dirname(exe) : (entry.dir || path.dirname(exe));

        let artwork = null;
        let displayTitle = entry.title || `Juego #${gameId}`;
        try {
          const cfg = readJson(CONFIG_PATH, {});
          const route = await resolveActiveServer(cfg);
          if (route.url) {
            const gr = await fetch(`${route.url}/api/games/${gameId}`, { signal: AbortSignal.timeout(5000) });
            if (gr.ok) {
              const gd = await gr.json();
              const g = gd.game || gd;
              if (g?.title) displayTitle = g.title;
              const toAbs = (u) => (!u ? '' : u.startsWith('http') ? u : `${route.url}${u}`);
              const posterUrl = toAbs(g?.effective_cover_url || g?.cover_url || '');
              const heroUrl = toAbs(g?.backdrop_url || '');
              const fetchImg = async (u) => {
                if (!u) return null;
                try {
                  const ir = await fetch(u, { signal: AbortSignal.timeout(8000) });
                  if (!ir.ok) return null;
                  const ct = (ir.headers.get('content-type') || '').toLowerCase();
                  const ext = ct.includes('png') ? '.png' : ct.includes('webp') ? '.webp' : '.jpg';
                  return { buf: Buffer.from(await ir.arrayBuffer()), ext };
                } catch {
                  return null;
                }
              };
              const [pImg, hImg] = await Promise.all([fetchImg(posterUrl), fetchImg(heroUrl)]);
              if (pImg || hImg) {
                artwork = {
                  posterBuf: pImg?.buf || null,
                  posterExt: pImg?.ext || '.jpg',
                  heroBuf: hImg?.buf || null,
                  heroExt: hImg?.ext || '.jpg',
                };
              }
            }
          }
        } catch {}

        const resObj = addShortcutToSteam({
          appName: displayTitle,
          exe,
          startDir,
          launchOptions: `${wrapperPath} ${gameId} -- %command%`,
          tags: ['GameFin'],
          artwork,
        });
        const artMsg = artwork ? ' + carátula, fondo Hero e ícono copiados a Steam' : '';
        return json({
          ...resObj,
          message: `✓ "${displayTitle}" agregado a Steam con Cloud Saves automático${artMsg}. Reiniciá Steam para verlo.`,
        });
      } catch (err) {
        return json({ error: err.message }, 400);
      }
    }
    if (url.pathname === '/launcher/api/stores/scan') {
      const result = scanAllInstalledStoreGames();
      const reg = readJson(getActiveRegistryPath(), {});
      const importedKeys = new Set(
        Object.values(reg)
          .filter((e) => e.storeKey)
          .map((e) => e.storeKey)
      );
      let alreadyImported = 0;
      for (const g of result.games) {
        g.imported = importedKeys.has(`${g.store}:${g.storeId}`);
        if (g.imported) alreadyImported += 1;
      }
      return json({ ...result, alreadyImported });
    }
    if (url.pathname === '/launcher/api/stores/inspect-folder' && req.method === 'POST') {
      const body = await readBody(req);
      const rawDir = String(body.folderPath || '').trim().replace(/^["']+|["']+$/g, '');
      if (!rawDir) return json({ error: 'Ingresá una carpeta válida.' }, 400);
      let dir = path.resolve(rawDir.replace(/^~(?=$|[\\/])/, os.homedir()));
      let directExe = '';
      if (!fs.existsSync(dir)) {
        return json({ error: `La ruta no existe: ${dir}` }, 400);
      }
      if (fs.statSync(dir).isFile()) {
        directExe = dir;
        dir = path.dirname(dir);
      }
      const skipDirs = /^(updates?|patch(?:es)?|dlcs?|bonus|soundtrack|ost|redist|_commonredist|directx|vcredist|crack|codex|rune|plaza|flt|tenoke|elamigos|__macosx|_iso_extract)$/i;
      const skipExes = /\b(unins\d*|uninstall|setup|install|installer|autorun|update|patch|hotfix|dlc|vcredist|dxsetup|redist|crash|unitycrashhandler|ue4prereq|dotNetFx|directx|quicksfv|md5)\b/i;
      const candidates = [];
      if (directExe) {
        try {
          const st = fs.statSync(directExe);
          candidates.push({ full: directExe, rel: path.relative(dir, directExe), depth: -1, size: st.size });
        } catch {}
      }
      const walk = (cur, depth) => {
        if (depth > 3) return;
        let entries;
        try { entries = fs.readdirSync(cur, { withFileTypes: true }); } catch { return; }
        for (const ent of entries) {
          const full = path.join(cur, ent.name);
          if (ent.isDirectory()) {
            if (skipDirs.test(ent.name)) continue;
            walk(full, depth + 1);
          } else if (ent.isFile()) {
            const ext = path.extname(ent.name).toLowerCase();
            const isWin = ext === '.exe' || ext === '.bat';
            const isLin = process.platform !== 'win32' && (ext === '.sh' || ext === '.appimage' || ext === '.x86_64');
            if ((isWin || isLin) && !skipExes.test(ent.name)) {
              try {
                const st = fs.statSync(full);
                candidates.push({ full, rel: path.relative(dir, full), depth, size: st.size });
              } catch {}
            }
          }
        }
      };
      walk(dir, 0);
      candidates.sort((a, b) => a.depth - b.depth || b.size - a.size);
      const cleanTitle = path.basename(dir)
        .replace(/[_]+/g, ' ')
        .replace(/\.(zip|rar|7z|iso)$/i, '')
        .replace(/\b(repack|elamigos|fitgirl|dodi|codex|rune|plaza|gog|portable|v\d+\.\d+[\w.-]*)\b/gi, '')
        .replace(/\s+/g, ' ')
        .trim() || path.basename(dir);
      return json({
        ok: true,
        dir,
        title: cleanTitle,
        bestExe: candidates[0]?.full || '',
        candidates: candidates.slice(0, 20),
      });
    }
    if (url.pathname === '/launcher/api/stores/import' && req.method === 'POST') {
      const body = await readBody(req);
      const cfg = readJson(CONFIG_PATH, {});
      const route = await resolveActiveServer(cfg);
      if (!route.url) return json({ error: 'Conectá primero tu servidor GameFin (botón Servidor).' }, 400);
      const serverBase = route.url;
      const games = Array.isArray(body.games) ? body.games : [];
      const reg = readJson(getActiveRegistryPath(), {});
      const existingByKey = new Map(
        Object.entries(reg)
          .filter(([, e]) => e.storeKey)
          .map(([id, e]) => [e.storeKey, id])
      );
      const normTitle = (s) =>
        String(s || '')
          .toLowerCase()
          .normalize('NFD')
          .replace(/[\u0300-\u036f]/g, '')
          .replace(/[^a-z0-9]+/g, ' ')
          .trim();
      const serverByNormTitle = new Map();
      try {
        const sr = await fetch(`${serverBase}/api/games`, { signal: AbortSignal.timeout(6000) });
        if (sr.ok) {
          const sd = await sr.json();
          for (const sg of sd.games || []) {
            const k = normTitle(sg.title);
            if (k && !serverByNormTitle.has(k)) serverByNormTitle.set(k, sg);
          }
        }
      } catch {}

      let created = 0;
      let updated = 0;
      const errors = [];
      for (const g of games) {
        if (!g?.title) continue;
        const storeKey = `${g.store}:${g.storeId}`;
        try {
          let gameId = existingByKey.get(storeKey);
          let savePath = gameId ? reg[gameId].savePath || '' : '';
          if (!gameId) {
            // Check if this game ALREADY exists on the GameFin server (e.g. from Bazzite or USB library)
            // so both PCs share the EXACT SAME gameId and Cloud Saves folder!
            const matchedServerGame = serverByNormTitle.get(normTitle(g.title));
            if (matchedServerGame?.id) {
              gameId = String(matchedServerGame.id);
              savePath = matchedServerGame.save_path_hint || savePath || '';
              updated += 1;
            }
          }
          if (!gameId) {
            let coverUrl = g.cover_url || '';
            let backdropUrl = g.backdrop_url || '';
            let releaseYear = g.release_year || null;
            let genres = g.genres || '';
            let description = g.description || '';
            if (!coverUrl) {
              try {
                const mr = await fetch(
                  `${serverBase}/api/metadata/search?q=${encodeURIComponent(g.title)}&provider=steamgriddb`,
                  { signal: AbortSignal.timeout(5000) }
                );
                if (mr.ok) {
                  const md = await mr.json();
                  const best = md.results?.[0];
                  if (best) {
                    coverUrl = best.cover_url || best.header_url || '';
                    backdropUrl = best.backdrop_url || '';
                    releaseYear = best.release_year || null;
                    genres = best.genres || '';
                    description = best.description || '';
                  }
                }
              } catch {
                // ignore metadata lookup failures
              }
            }
            const r = await fetch(`${serverBase}/api/games/external`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                title: g.title,
                platform: g.platform || 'PC',
                release_year: releaseYear,
                genres,
                description,
                cover_url: coverUrl,
                backdrop_url: backdropUrl,
                notes: g.notes || `Importado desde ${g.store}`,
              }),
            });
            const data = await r.json();
            if (!r.ok || !data.game?.id) throw new Error(data.error || `HTTP ${r.status}`);
            gameId = String(data.game.id);
            savePath = data.game.save_path_hint || '';
            if (!savePath) {
              try {
                const sr = await fetch(`${serverBase}/api/games/${gameId}/detect-save-path`);
                const sd = await sr.json();
                savePath = sd.suggestions?.[0]?.path || '';
              } catch {
                // ignore
              }
            }
            created += 1;
          } else {
            updated += 1;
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
        } catch (err) {
          errors.push(`${g.title}: ${err.message}`);
        }
      }
      writeJson(getActiveRegistryPath(), reg);
      let sunshineMsg = '';
      if (body.syncSunshine) {
        try {
          const s = syncGamesToSunshine(reg, CLIENT_SCRIPT, serverBase);
          sunshineMsg = s.error ? `\n⚠ Sunshine: ${s.error}` : `\n🌙 Sunshine/Moonlight: ${s.message || 'apps exportadas.'}`;
        } catch (err) {
          sunshineMsg = `\n⚠ Sunshine: ${err.message}`;
        }
      }
      const message =
        `✓ ${created} juegos nuevos importados, ${updated} actualizados.` +
        (errors.length ? `\n✖ Errores: ${errors.join('; ')}` : '') +
        sunshineMsg +
        '\n💾 Sus partidas se respaldan al disco del servidor y a Google Drive al cerrar cada juego desde GameFin.';
      return json({ ok: true, created, updated, errors, message });
    }
    if (url.pathname.startsWith('/launcher/api/collection/') && (req.method === 'POST' || req.method === 'PATCH')) {
      const id = url.pathname.split('/').pop();
      const body = await readBody(req);
      const cfg = readJson(CONFIG_PATH, {});
      const route = await resolveActiveServer(cfg);
      if (!route.url) return json({ error: 'Servidor no configurado.' }, 400);
      const r = await fetch(`${route.url}/api/games/${id}/collection`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ collection_tag: String(body.collection_tag || '') }),
      });
      return json(await r.json(), r.status);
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

let powerServer = null;
let powerServerPort = null;

function ensurePowerAgentServer() {
  const sc = loadStreamingConfig();
  const pin = String(sc.powerPin || '').trim();
  const port = Number(sc.powerPort) || 8096;
  if (!pin) {
    if (powerServer) {
      try { powerServer.close(); } catch {}
      powerServer = null;
      powerServerPort = null;
    }
    return;
  }
  if (powerServer && powerServerPort === port) return;
  if (powerServer) {
    try { powerServer.close(); } catch {}
    powerServer = null;
  }
  powerServerPort = port;
  powerServer = http.createServer(async (req, res) => {
    const send = (data, code = 200) => {
      res.writeHead(code, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(data));
    };
    const u = new URL(req.url, `http://127.0.0.1:${port}`);
    if (u.pathname === '/api/power/health') {
      return send({ ok: true, hostname: os.hostname(), platform: process.platform });
    }
    if (req.method === 'POST' && (u.pathname === '/api/power/sleep' || u.pathname === '/api/power/shutdown')) {
      const currentPin = String(loadStreamingConfig().powerPin || '').trim();
      const body = await readBody(req).catch(() => ({}));
      const provided = String(req.headers['x-power-pin'] || body.pin || '').trim();
      if (!currentPin || provided !== currentPin) {
        return send({ error: 'PIN de energía inválido.' }, 401);
      }
      const action = u.pathname.endsWith('/shutdown') ? 'shutdown' : 'sleep';
      const label = action === 'shutdown' ? 'Apagando' : 'Suspendiendo';
      send({ ok: true, action, hostname: os.hostname(), message: `${label} ${os.hostname()}...` });
      setTimeout(() => triggerLocalSleepOrShutdown(action), 400);
      return;
    }
    send({ error: 'Not found' }, 404);
  });
  powerServer.on('error', (err) => {
    console.warn(`⚠ Agente de energía remota no pudo abrir puerto ${port}: ${err.message}`);
    powerServer = null;
    powerServerPort = null;
  });
  powerServer.listen(port, '0.0.0.0', () => {
    console.log(`🌙 Agente de energía remota activo en 0.0.0.0:${port} (protegido con PIN)`);
  });
}

const activeQueueIds = new Set();
async function pollRemoteInstallQueue() {
  try {
    const cfg = readJson(CONFIG_PATH, {});
    const route = await resolveActiveServer(cfg);
    if (!route.url) return;
    const serverBase = route.url;
    const host = os.hostname();
    const r = await fetch(
      `${serverBase}/api/remote-queue?device=${encodeURIComponent(host)}&status=pending`,
      { signal: AbortSignal.timeout(4000) }
    );
    if (!r.ok) return;
    const data = await r.json();
    for (const item of data.items || []) {
      if (activeQueueIds.has(item.id)) continue;
      if (item.action !== 'install') continue;
      activeQueueIds.add(item.id);
      await fetch(`${serverBase}/api/remote-queue/${item.id}/ack`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status: 'running' }),
      }).catch(() => {});
      console.log(`📱 Instalación remota recibida desde la web: #${item.game_id} (${item.game_title || ''})`);
      const task = runClientTask('install', item.game_id, ['install', String(item.game_id), '--server', serverBase]);
      const watch = setInterval(async () => {
        if (task.status === 'done' || task.status === 'error') {
          clearInterval(watch);
          await fetch(`${serverBase}/api/remote-queue/${item.id}/ack`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ status: task.status === 'done' ? 'done' : 'error' }),
          }).catch(() => {});
          activeQueueIds.delete(item.id);
        }
      }, 1500);
      watch.unref?.();
    }
  } catch {
    // offline or unreachable
  }
}

async function pollRemoteDeviceCommand() {
  try {
    const cfg = readJson(CONFIG_PATH, {});
    const route = await resolveActiveServer(cfg);
    if (!route.url) return;
    const devName = os.hostname();
    const r = await fetch(
      `${route.url}/api/devices/remote-command?device=${encodeURIComponent(devName)}`,
      { signal: AbortSignal.timeout(4000) }
    );
    if (!r.ok) return;
    const data = await r.json().catch(() => ({}));
    const cmd = data?.command;
    if (!cmd || !cmd.action) return;
    if (cmd.action === 'play' && cmd.game_id) {
      console.log(`📱 Comando remoto recibido: iniciar juego #${cmd.game_id} con Cloud Sync...`);
      const argsList = ['play', String(cmd.game_id)];
      if (route.url) argsList.push('--server', route.url);
      runClientTask('play', String(cmd.game_id), argsList);
    } else if (cmd.action === 'sleep') {
      console.log('🌙 Comando remoto recibido: suspendiendo PC...');
      if (process.platform === 'win32') {
        spawn('rundll32.exe', ['powrprof.dll,SetSuspendState', '0,1,0'], { detached: true, stdio: 'ignore' }).unref();
      } else {
        spawn('systemctl', ['suspend'], { detached: true, stdio: 'ignore' }).unref();
      }
    }
  } catch {
    // offline or unreachable
  }
}

server.listen(LAUNCHER_PORT, '127.0.0.1', () => {
  const url = `http://127.0.0.1:${LAUNCHER_PORT}`;
  console.log(`\n🎮 GameFin Duo (Switch 2 PC Launcher) listo en ${url} (Dispositivo: ${os.hostname()})\n`);
  if (process.platform === 'linux') {
    try {
      ensureSteamWrapperScript({
        appImagePath: process.env.APPIMAGE || '',
        nodePath: process.execPath,
        steamWrapJsPath: path.resolve(__dirname, '../client/steam-wrap.mjs'),
      });
    } catch {}
  }
  ensurePowerAgentServer();
  const queueTimer = setInterval(pollRemoteInstallQueue, 20000);
  queueTimer.unref?.();
  setTimeout(pollRemoteInstallQueue, 3000).unref?.();
  const remoteCmdTimer = setInterval(pollRemoteDeviceCommand, 5000);
  remoteCmdTimer.unref?.();
  setTimeout(pollRemoteDeviceCommand, 2000).unref?.();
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
