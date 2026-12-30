import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

const STATE_DIR = path.join(os.homedir(), '.gamefin');
export const STREAMING_CONFIG_PATH = path.join(STATE_DIR, 'streaming.json');

const DEFAULT_STREAMING_CONFIG = {
  hostIp: '',
  resolution: '800p',
  fps: '60',
  bitrateKbps: 25000,
  codec: 'auto', // auto | hevc | av1 | h264
  fullscreen: true,
  autoMatchResolution: true,
  // Remote (Tailscale / WAN) optimized profile
  tailscaleIp: '',
  remoteResolution: '720p',
  remoteFps: '60',
  remoteBitrateKbps: 10000,
  remoteCodec: 'hevc', // hevc | av1 | h264
  wolMac: '',
  // Remote Host Sleep / Power Agent (complement to Wake-on-LAN)
  powerPin: '',
  powerPort: 8096,
  autoSleepOnExit: false,
};

export function loadStreamingConfig() {
  try {
    if (fs.existsSync(STREAMING_CONFIG_PATH)) {
      const parsed = JSON.parse(fs.readFileSync(STREAMING_CONFIG_PATH, 'utf8'));
      return { ...DEFAULT_STREAMING_CONFIG, ...parsed };
    }
  } catch {
    // ignore
  }
  return { ...DEFAULT_STREAMING_CONFIG };
}

export function saveStreamingConfig(cfg) {
  fs.mkdirSync(STATE_DIR, { recursive: true });
  const merged = { ...loadStreamingConfig(), ...cfg };
  fs.writeFileSync(STREAMING_CONFIG_PATH, JSON.stringify(merged, null, 2), 'utf8');
  return merged;
}

function cmdExists(cmd) {
  const checker = process.platform === 'win32' ? 'where' : 'which';
  return spawnSync(checker, [cmd], { stdio: 'ignore' }).status === 0;
}

/**
 * Detects installed Moonlight binary (native or Flatpak on Bazzite/Linux, or Program Files on Windows)
 */
export function detectMoonlight() {
  if (process.platform === 'win32') {
    const candidates = [
      path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Moonlight Game Streaming', 'Moonlight.exe'),
      path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Moonlight Game Streaming', 'Moonlight.exe'),
      path.join(os.homedir(), 'AppData', 'Local', 'Programs', 'Moonlight Game Streaming', 'Moonlight.exe'),
    ];
    for (const p of candidates) {
      if (fs.existsSync(p)) return { installed: true, bin: p, prefixArgs: [], mode: 'native' };
    }
    if (cmdExists('moonlight')) return { installed: true, bin: 'moonlight', prefixArgs: [], mode: 'path' };
    return { installed: false, bin: '', prefixArgs: [], mode: 'none' };
  }

  // Linux / Bazzite
  if (cmdExists('moonlight-qt')) {
    return { installed: true, bin: 'moonlight-qt', prefixArgs: [], mode: 'native' };
  }
  if (cmdExists('moonlight')) {
    return { installed: true, bin: 'moonlight', prefixArgs: [], mode: 'native' };
  }
  const mlFlatpakDirs = [
    '/var/lib/flatpak/app/com.moonlight_stream.Moonlight',
    path.join(os.homedir(), '.local', 'share', 'flatpak', 'app', 'com.moonlight_stream.Moonlight'),
  ];
  if (
    mlFlatpakDirs.some((d) => fs.existsSync(d)) ||
    (cmdExists('flatpak') &&
      (spawnSync('flatpak', ['info', 'com.moonlight_stream.Moonlight'], { stdio: 'ignore' }).status === 0 ||
        spawnSync('flatpak', ['info', '--user', 'com.moonlight_stream.Moonlight'], { stdio: 'ignore' }).status === 0))
  ) {
    return {
      installed: true,
      bin: 'flatpak',
      prefixArgs: ['run', 'com.moonlight_stream.Moonlight'],
      mode: 'flatpak',
    };
  }
  // Check AppImage locations (Gear Lever / Applications / AppImages)
  for (const dir of [
    path.join(os.homedir(), 'AppImages'),
    path.join(os.homedir(), 'Applications'),
  ]) {
    if (!fs.existsSync(dir)) continue;
    try {
      const hit = fs.readdirSync(dir).find((f) => /moonlight.*\.appimage$/i.test(f));
      if (hit) {
        return { installed: true, bin: path.join(dir, hit), prefixArgs: [], mode: 'appimage' };
      }
    } catch {}
  }
  return { installed: false, bin: '', prefixArgs: [], mode: 'none' };
}

/**
 * Detects installed Apollo (preferred on Windows) or Sunshine binary & config paths
 */
export function detectSunshine() {
  if (process.platform === 'win32') {
    const pf = process.env.ProgramFiles || 'C:\\Program Files';
    const apolloBin = path.join(pf, 'Apollo', 'apollo.exe');
    const apolloBinAlt = path.join(pf, 'Apollo', 'sunshine.exe');
    const sunBin = path.join(pf, 'Sunshine', 'sunshine.exe');
    const apolloApps = path.join(pf, 'Apollo', 'config', 'apps.json');
    const apolloConf = path.join(pf, 'Apollo', 'config', 'sunshine.conf');
    const sunApps = path.join(pf, 'Sunshine', 'config', 'apps.json');
    const sunConf = path.join(pf, 'Sunshine', 'config', 'sunshine.conf');

    const hasApollo =
      fs.existsSync(apolloBin) ||
      fs.existsSync(apolloBinAlt) ||
      fs.existsSync(path.join(pf, 'Apollo', 'config'));
    if (hasApollo) {
      return {
        installed: true,
        flavor: 'apollo',
        bin: fs.existsSync(apolloBin) ? apolloBin : apolloBinAlt,
        appsJson: apolloApps,
        confPath: apolloConf,
      };
    }

    const hasSunshine = fs.existsSync(sunBin) || cmdExists('sunshine');
    if (hasSunshine) {
      const appdataApps = path.join(process.env.APPDATA || '', 'Sunshine', 'apps.json');
      return {
        installed: true,
        flavor: 'sunshine',
        bin: fs.existsSync(sunBin) ? sunBin : 'sunshine',
        appsJson: fs.existsSync(sunApps) ? sunApps : fs.existsSync(appdataApps) ? appdataApps : sunApps,
        confPath: sunConf,
      };
    }

    return { installed: false, flavor: 'none', bin: '', appsJson: apolloApps, confPath: apolloConf };
  }

  // Linux / Bazzite: native binary, Flatpak (system/user), systemd user unit, or existing config
  const nativeAppsJson = path.join(os.homedir(), '.config', 'sunshine', 'apps.json');
  const nativeConf = path.join(os.homedir(), '.config', 'sunshine', 'sunshine.conf');
  const flatpakAppsJson = path.join(
    os.homedir(),
    '.var',
    'app',
    'dev.lizardbyte.app.Sunshine',
    'config',
    'sunshine',
    'apps.json'
  );
  const flatpakConf = path.join(path.dirname(flatpakAppsJson), 'sunshine.conf');
  const sunFlatpakDirs = [
    '/var/lib/flatpak/app/dev.lizardbyte.app.Sunshine',
    path.join(os.homedir(), '.local', 'share', 'flatpak', 'app', 'dev.lizardbyte.app.Sunshine'),
  ];
  const hasNativeBin = cmdExists('sunshine') || fs.existsSync('/usr/bin/sunshine');
  const hasFlatpak =
    sunFlatpakDirs.some((d) => fs.existsSync(d)) ||
    (cmdExists('flatpak') &&
      (spawnSync('flatpak', ['info', 'dev.lizardbyte.app.Sunshine'], { stdio: 'ignore' }).status === 0 ||
        spawnSync('flatpak', ['info', '--user', 'dev.lizardbyte.app.Sunshine'], { stdio: 'ignore' }).status === 0));
  const hasConfig =
    fs.existsSync(nativeAppsJson) ||
    fs.existsSync(nativeConf) ||
    fs.existsSync(flatpakAppsJson);

  const installed = hasNativeBin || hasFlatpak || hasConfig;
  const useFlatpak = hasFlatpak && !hasNativeBin && !fs.existsSync(nativeAppsJson);
  const appsJson = useFlatpak ? flatpakAppsJson : nativeAppsJson;
  const confPath = useFlatpak ? flatpakConf : nativeConf;
  const bin = hasNativeBin ? 'sunshine' : hasFlatpak ? 'flatpak run dev.lizardbyte.app.Sunshine' : '';
  return {
    installed,
    flavor: installed ? 'sunshine' : 'none',
    bin,
    appsJson,
    confPath,
    mode: hasNativeBin ? 'native' : hasFlatpak ? 'flatpak' : 'none',
  };
}

export function getStreamingStatus() {
  return {
    platform: process.platform,
    config: loadStreamingConfig(),
    moonlight: detectMoonlight(),
    sunshine: detectSunshine(),
  };
}

/**
 * Exports all locally installed GameFin games into Sunshine's apps.json
 * so the Bazzite/Legion Go Moonlight client can launch them directly with Cloud Saves!
 */
export function syncGamesToSunshine(installedRegistry, clientScriptPath, serverUrl = '') {
  const sun = detectSunshine();
  const isApollo = sun.flavor === 'apollo';
  const appsJsonPath = sun.appsJson;
  fs.mkdirSync(path.dirname(appsJsonPath), { recursive: true });

  let data = { env: {}, apps: [{ name: 'Desktop', 'image-path': 'desktop.png' }] };
  if (fs.existsSync(appsJsonPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(appsJsonPath, 'utf8'));
      if (parsed && Array.isArray(parsed.apps)) data = parsed;
    } catch {
      // keep default structure
    }
  }

  const cfg = loadStreamingConfig();
  const rootDir = path.resolve(path.dirname(clientScriptPath), '..');
  const displayScriptCandidates = [
    path.join(rootDir, 'display-res.ps1'),
    path.join(rootDir, 'windows', 'display-res.ps1'),
  ];
  const displayScript =
    displayScriptCandidates.find((p) => fs.existsSync(p)) || displayScriptCandidates[1];

  // Apollo handles client resolution & Hz natively via built-in SudoVDA virtual display
  const autoResPrepCmd =
    !isApollo && cfg.autoMatchResolution !== false
      ? [
          {
            do: `powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "${displayScript}" set %SUNSHINE_CLIENT_WIDTH% %SUNSHINE_CLIENT_HEIGHT% %SUNSHINE_CLIENT_FPS%`,
            undo: `powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "${displayScript}" restore`,
            elevated: false,
          },
        ]
      : [];

  // Also apply automatic resolution matching to Desktop app in Sunshine (skip on Apollo)
  const desktopApp = data.apps.find((a) => String(a.name || '').toLowerCase() === 'desktop');
  if (desktopApp && autoResPrepCmd.length > 0) {
    desktopApp['prep-cmd'] = autoResPrepCmd;
  }

  let added = 0;
  let updated = 0;
  const nodeBin = process.execPath;

  // Always include "GameFin Duo" as a console-mode app so Moonlight/Artemis can launch
  // straight into the full-screen GameFin Duo carousel with 1 home-screen shortcut!
  const ps1Candidates = [
    path.join(rootDir, 'GameFin-Duo.ps1'),
    path.join(rootDir, 'windows', 'GameFin-Duo.ps1'),
  ];
  const ps1Path = ps1Candidates.find((p) => fs.existsSync(p));
  const launcherScript = path.join(rootDir, 'launcher', 'gamefin-launcher.mjs');
  const duoCmd =
    process.platform === 'win32' && ps1Path
      ? `powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "${ps1Path}" -Fullscreen`
      : `"${nodeBin}" "${launcherScript}"`;
  const duoApp = {
    name: 'GameFin Duo',
    cmd: duoCmd,
    'working-dir': rootDir,
    'exclude-global-prep-cmd': false,
    ...(isApollo ? { 'virtual-display': true } : {}),
    ...(autoResPrepCmd.length > 0 ? { 'prep-cmd': autoResPrepCmd } : {}),
  };
  const duoIdx = data.apps.findIndex((a) => String(a.name || '').toLowerCase() === 'gamefin duo');
  if (duoIdx !== -1) {
    data.apps[duoIdx] = { ...data.apps[duoIdx], ...duoApp };
    updated += 1;
  } else {
    data.apps.splice(Math.min(1, data.apps.length), 0, duoApp);
    added += 1;
  }

  for (const [gameId, entry] of Object.entries(installedRegistry || {})) {
    const title = entry.title || `GameFin #${gameId}`;
    const serverArg = serverUrl ? ` --server "${serverUrl}"` : '';
    const cmd = `"${nodeBin}" "${clientScriptPath}" play ${gameId}${serverArg}`;

    const appEntry = {
      name: title,
      cmd,
      'working-dir': entry.dir || path.dirname(entry.exe || clientScriptPath),
      'exclude-global-prep-cmd': false,
      ...(isApollo ? { 'virtual-display': true } : {}),
      ...(autoResPrepCmd.length > 0 ? { 'prep-cmd': autoResPrepCmd } : {}),
    };

    const existingIdx = data.apps.findIndex(
      (a) => String(a.name || '').toLowerCase() === title.toLowerCase()
    );
    if (existingIdx !== -1) {
      data.apps[existingIdx] = { ...data.apps[existingIdx], ...appEntry };
      updated += 1;
    } else {
      data.apps.push(appEntry);
      added += 1;
    }
  }

  try {
    fs.writeFileSync(appsJsonPath, JSON.stringify(data, null, 2), 'utf8');
  } catch (err) {
    if (err && (err.code === 'EACCES' || err.code === 'EPERM')) {
      throw new Error(
        `Windows requiere permisos de Administrador para escribir en "${appsJsonPath}". Abrí GameFin Duo como Administrador y tocá Exportar de nuevo.`
      );
    }
    throw err;
  }

  return {
    appsJsonPath,
    flavor: sun.flavor || 'sunshine',
    added,
    updated,
    autoMatchResolution: isApollo || autoResPrepCmd.length > 0,
    totalSunshineApps: data.apps.length,
  };
}

const RESOLUTION_MAP = {
  '720': '1280x720',
  '720p': '1280x720',
  '800': '1280x800',
  '800p': '1280x800',
  '1080': '1920x1080',
  '1080p': '1920x1080',
  '1440': '2560x1440',
  '1440p': '2560x1440',
};

/**
 * Probes Sunshine TCP ports (47989 / 47984) on a host IP with a short timeout
 * to detect whether the PC is reachable over local LAN before falling back to Tailscale.
 */
export function isHostReachable(ip, ports = [47989, 47984], timeoutMs = 350) {
  const cleanIp = String(ip || '').trim();
  if (!cleanIp) return Promise.resolve(false);
  return new Promise((resolve) => {
    let settled = false;
    let remaining = ports.length;
    const sockets = [];
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      for (const s of sockets) {
        try { s.destroy(); } catch {}
      }
      resolve(ok);
    };
    for (const port of ports) {
      const sock = new net.Socket();
      sockets.push(sock);
      sock.setTimeout(timeoutMs);
      sock.once('connect', () => finish(true));
      const onFail = () => {
        try { sock.destroy(); } catch {}
        remaining -= 1;
        if (remaining <= 0) finish(false);
      };
      sock.once('timeout', onFail);
      sock.once('error', onFail);
      try {
        sock.connect(port, cleanIp);
      } catch {
        onFail();
      }
    }
  });
}

/**
 * Resolves the optimal streaming route:
 * - If LAN hostIp responds on Sunshine ports -> uses LAN profile (high bitrate).
 * - Else if tailscaleIp is configured -> switches automatically to Tailscale IP with
 *   bandwidth-optimized Remote profile (720p/HEVC/AV1, lower bitrate, stereo audio).
 */
export async function resolveBestStreamingRoute(cfg = loadStreamingConfig(), probeFn = isHostReachable) {
  const hostIp = String(cfg.hostIp || '').trim();
  const tailscaleIp = String(cfg.tailscaleIp || '').trim();

  if (hostIp) {
    const lanReachable = await probeFn(hostIp);
    if (lanReachable) {
      return {
        mode: 'lan',
        targetIp: hostIp,
        effectiveCfg: { ...cfg, hostIp, stereoOnly: false },
      };
    }
  }

  if (tailscaleIp) {
    return {
      mode: 'tailscale',
      targetIp: tailscaleIp,
      effectiveCfg: {
        ...cfg,
        hostIp: tailscaleIp,
        resolution: cfg.remoteResolution || '720p',
        fps: cfg.remoteFps || '60',
        bitrateKbps: Number(cfg.remoteBitrateKbps) || 10000,
        codec: cfg.remoteCodec || 'hevc',
        stereoOnly: true,
      },
    };
  }

  if (hostIp) {
    return {
      mode: 'lan',
      targetIp: hostIp,
      effectiveCfg: { ...cfg, hostIp, stereoOnly: false },
    };
  }

  throw new Error('Configurá primero la IP LAN o IP Tailscale (100.x.y.z) de tu PC Host (Sunshine).');
}

/**
 * Builds the Moonlight CLI arguments for streaming a game or Desktop from a Sunshine host
 */
export function buildMoonlightStreamArgs(appName, cfg = loadStreamingConfig()) {
  const args = [];
  if (cfg.resolution) {
    const mapped = RESOLUTION_MAP[String(cfg.resolution).toLowerCase()] || String(cfg.resolution);
    args.push('--resolution', mapped);
  }
  if (cfg.fps) args.push('--fps', String(cfg.fps));
  if (cfg.bitrateKbps) args.push('--bitrate', String(cfg.bitrateKbps));
  if (cfg.codec && cfg.codec !== 'auto') args.push('--video-codec', String(cfg.codec));
  if (cfg.stereoOnly) args.push('--audio-config', 'stereo');
  if (cfg.fullscreen !== false) args.push('--fullscreen');
  args.push('stream', cfg.hostIp, appName);
  return args;
}

/**
 * Spawns Moonlight to stream an app (or Desktop) or pair with a Sunshine host
 */
export function launchMoonlight(action, appName = 'Desktop', cfg = loadStreamingConfig()) {
  const ml = detectMoonlight();
  if (!ml.installed) {
    throw new Error(
      process.platform === 'linux'
        ? 'Moonlight no está instalado. Tocá "Instalar Moonlight" (Flatpak) en este panel.'
        : 'Moonlight no está instalado. Tocá "Instalar Moonlight" (winget) en este panel.'
    );
  }
  if (!cfg.hostIp) {
    throw new Error('Configurá primero la IP LAN o Tailscale de tu PC Host (Sunshine), ej: 192.168.1.20');
  }

  const cliArgs =
    action === 'pair'
      ? ['pair', cfg.hostIp]
      : buildMoonlightStreamArgs(appName, cfg);

  const child = spawn(ml.bin, [...ml.prefixArgs, ...cliArgs], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return { child, command: `${ml.bin} ${[...ml.prefixArgs, ...cliArgs].join(' ')}` };
}

/**
 * Async version that auto-switches between LAN and Tailscale remote profile before launching Moonlight
 */
export async function launchMoonlightAuto(action, appName = 'Desktop', cfg = loadStreamingConfig()) {
  const route = await resolveBestStreamingRoute(cfg);
  const { child, command } = launchMoonlight(action, appName, route.effectiveCfg);
  return { child, command, route };
}

/**
 * Spawns platform-native installer for Apollo, Sunshine or Moonlight
 * (winget on Windows, flatpak on Bazzite/Linux)
 */
export function installStreamingTool(tool) {
  if (process.platform === 'win32') {
    const pkgId =
      tool === 'apollo'
        ? 'ClassicOldSong.Apollo'
        : tool === 'sunshine'
        ? 'LizardByte.Sunshine'
        : 'MoonlightGameStreamingProject.Moonlight';
    return spawn(
      'winget',
      ['install', '--id', pkgId, '-e', '--accept-package-agreements', '--accept-source-agreements'],
      { stdio: ['ignore', 'pipe', 'pipe'], shell: true }
    );
  }

  // Bazzite / Linux (Flatpak --user avoids polkit/root errors on immutable OS)
  const appId = tool === 'moonlight' ? 'com.moonlight_stream.Moonlight' : 'dev.lizardbyte.app.Sunshine';
  const script = [
    'flatpak remote-add --user --if-not-exists flathub https://dl.flathub.org/repo/flathub.flatpakrepo 2>/dev/null || true',
    `flatpak install --user --noninteractive -y flathub ${appId} || flatpak install --noninteractive -y flathub ${appId}`,
  ].join(' && ');
  return spawn('bash', ['-lc', script], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

/**
 * Applies optimal NVENC + AV1 10-bit + HEVC 10-bit + safe Virtual Display settings
 * for an NVIDIA RTX 5070 Ti (Blackwell 9th-Gen NVENC) into Apollo/Sunshine's sunshine.conf.
 * Preserves existing user keys (name, web UI, etc.) and creates a .bak backup first.
 */
export function optimizeApolloForRtx5070Ti() {
  const sun = detectSunshine();
  const confPath = sun.confPath;
  if (!confPath) {
    throw new Error('No se encontró la carpeta de configuración de Apollo/Sunshine.');
  }

  // Blackwell RTX 5070 Ti optimal streaming profile:
  // - P1 + quarter_res two-pass: <3 ms encode latency with crisp detail
  // - AV1 & HEVC 10-bit HDR enabled (mode 3) for both LAN and Tailscale
  // - headless_mode disabled to avoid cold-boot driver bugcheck with physical monitor attached
  //   (Apollo creates SudoVDA virtual display per-app / Virtual Desktop automatically)
  const preset = {
    encoder: 'nvenc',
    nvenc_preset: '1',
    nvenc_twopass: 'quarter_res',
    nvenc_spatial_aq: 'enabled',
    nvenc_h264_cavlc: 'disabled',
    hevc_mode: '3',
    av1_mode: '3',
    fec_percentage: '20',
    min_threads: '2',
    headless_mode: 'disabled',
    upnp: 'disabled',
  };

  let existingLines = [];
  if (fs.existsSync(confPath)) {
    existingLines = fs.readFileSync(confPath, 'utf8').split(/\r?\n/);
  }

  const seen = new Set();
  const mergedLines = existingLines.map((line) => {
    const m = line.match(/^\s*([a-zA-Z0-9_]+)\s*=/);
    if (m && Object.prototype.hasOwnProperty.call(preset, m[1])) {
      seen.add(m[1]);
      return `${m[1]} = ${preset[m[1]]}`;
    }
    return line;
  });

  for (const [k, v] of Object.entries(preset)) {
    if (!seen.has(k)) mergedLines.push(`${k} = ${v}`);
  }
  const content = mergedLines.filter((l, i, arr) => !(i === arr.length - 1 && l === '')).join('\n') + '\n';

  try {
    fs.mkdirSync(path.dirname(confPath), { recursive: true });
    if (fs.existsSync(confPath) && !fs.existsSync(`${confPath}.bak`)) {
      fs.copyFileSync(confPath, `${confPath}.bak`);
    }
    fs.writeFileSync(confPath, content, 'utf8');
  } catch (err) {
    if (err && (err.code === 'EACCES' || err.code === 'EPERM')) {
      fs.mkdirSync(STATE_DIR, { recursive: true });
      const fallbackPath = path.join(STATE_DIR, 'apollo-rtx5070ti.conf');
      fs.writeFileSync(fallbackPath, content, 'utf8');
      throw new Error(
        `Windows requiere permisos de Administrador para escribir en "${confPath}". ` +
          `Abrí GameFin Duo como Administrador y tocá el botón de nuevo (copia lista guardada en ${fallbackPath}).`
      );
    }
    throw err;
  }

  let restarted = false;
  if (process.platform === 'win32') {
    const svc = sun.flavor === 'apollo' ? 'ApolloService' : 'SunshineService';
    const r = spawnSync(
      'powershell.exe',
      ['-NoProfile', '-Command', `Restart-Service -Name '${svc}' -ErrorAction Stop`],
      { stdio: 'ignore', timeout: 8000 }
    );
    restarted = r.status === 0;
  }

  return {
    ok: true,
    flavor: sun.flavor || 'apollo',
    confPath,
    restarted,
    profile: 'RTX 5070 Ti (NVENC P1 + AV1/HEVC 10-bit HDR + Virtual Display seguro)',
    settings: preset,
  };
}

/**
 * Measures TCP handshake RTT to a host IP on Sunshine ports (returns ms or null if unreachable)
 */
export function measureTcpLatency(ip, ports = [47989, 47984], timeoutMs = 600) {
  const cleanIp = String(ip || '').trim();
  if (!cleanIp) return Promise.resolve(null);
  return new Promise((resolve) => {
    let settled = false;
    let remaining = ports.length;
    const sockets = [];
    const finish = (ms) => {
      if (settled) return;
      settled = true;
      for (const s of sockets) {
        try { s.destroy(); } catch {}
      }
      resolve(ms);
    };
    for (const port of ports) {
      const started = Date.now();
      const sock = new net.Socket();
      sockets.push(sock);
      sock.setTimeout(timeoutMs);
      sock.once('connect', () => finish(Math.max(1, Date.now() - started)));
      const onFail = () => {
        try { sock.destroy(); } catch {}
        remaining -= 1;
        if (remaining <= 0) finish(null);
      };
      sock.once('timeout', onFail);
      sock.once('error', onFail);
      try {
        sock.connect(port, cleanIp);
      } catch {
        onFail();
      }
    }
  });
}

/**
 * Inspects Tailscale CLI status (if installed) to determine Direct P2P vs DERP Relay for target IP
 */
export function inspectTailscalePeer(tailscaleIp) {
  const ip = String(tailscaleIp || '').trim();
  if (!ip || !cmdExists('tailscale')) {
    return { available: false, mode: 'unknown', relay: '', curAddr: '' };
  }
  try {
    const res = spawnSync('tailscale', ['status', '--json'], { encoding: 'utf8', timeout: 2500 });
    if (res.status !== 0 || !res.stdout) {
      return { available: true, mode: 'unknown', relay: '', curAddr: '' };
    }
    const data = JSON.parse(res.stdout);
    const peers = Object.values(data.Peer || {});
    const peer = peers.find((p) => Array.isArray(p.TailscaleIPs) && p.TailscaleIPs.includes(ip));
    if (!peer) {
      return { available: true, mode: 'peer_not_found', relay: '', curAddr: '' };
    }
    const curAddr = String(peer.CurAddr || '').trim();
    const relay = String(peer.Relay || '').trim();
    return {
      available: true,
      online: Boolean(peer.Online),
      mode: curAddr ? 'direct_p2p' : relay ? 'derp_relay' : 'idle',
      curAddr,
      relay,
    };
  } catch {
    return { available: false, mode: 'unknown', relay: '', curAddr: '' };
  }
}

/**
 * Runs a full network diagnostic for LAN + Tailscale and recommends optimal bitrate & codec
 */
export async function diagnoseStreamingConnection(cfg = loadStreamingConfig()) {
  const [lanLatencyMs, tsLatencyMs] = await Promise.all([
    cfg.hostIp ? measureTcpLatency(cfg.hostIp, [47989, 47984], 450) : Promise.resolve(null),
    cfg.tailscaleIp ? measureTcpLatency(cfg.tailscaleIp, [47989, 47984], 900) : Promise.resolve(null),
  ]);

  const tailscale = inspectTailscalePeer(cfg.tailscaleIp);
  let activeMode = 'offline';
  let recommendedBitrateKbps = 10000;
  let recommendedResolution = '720p';
  let recommendedCodec = 'hevc';
  let summary = 'No se detectó la PC Host encendida ni en LAN ni en Tailscale.';

  if (lanLatencyMs !== null) {
    activeMode = 'lan';
    recommendedBitrateKbps = lanLatencyMs <= 5 ? 40000 : 25000;
    recommendedResolution = '800p';
    recommendedCodec = 'auto';
    summary = `🏠 Red Local (LAN) óptima (${lanLatencyMs} ms). Recomendado: 800p @ ${recommendedBitrateKbps / 1000} Mbps.`;
  } else if (tsLatencyMs !== null) {
    activeMode = 'tailscale';
    if (tailscale.mode === 'derp_relay' || tsLatencyMs > 85) {
      recommendedBitrateKbps = 8000;
      recommendedResolution = '720p';
      recommendedCodec = 'hevc';
      summary = `🌍 Tailscale vía Relay DERP (${tailscale.relay || 'relay'}, ${tsLatencyMs} ms). Recomendado: 720p @ 8 Mbps HEVC para evitar tirones.`;
    } else if (tsLatencyMs <= 35) {
      recommendedBitrateKbps = 15000;
      recommendedResolution = '800p';
      recommendedCodec = 'hevc';
      summary = `🌍 Tailscale Directo P2P excelente (${tsLatencyMs} ms). Recomendado: 800p @ 15 Mbps HEVC.`;
    } else {
      recommendedBitrateKbps = 10000;
      recommendedResolution = '720p';
      recommendedCodec = 'hevc';
      summary = `🌍 Tailscale Directo P2P (${tsLatencyMs} ms). Recomendado: 720p @ 10 Mbps HEVC.`;
    }
  }

  return {
    activeMode,
    lanLatencyMs,
    tsLatencyMs,
    tailscale,
    recommendedBitrateKbps,
    recommendedResolution,
    recommendedCodec,
    summary,
  };
}

/**
 * Triggers Sleep or Shutdown on the local host PC (used by the PIN-protected Host Power Agent)
 */
export function triggerLocalSleepOrShutdown(action = 'sleep') {
  if (process.platform === 'win32') {
    if (action === 'shutdown') {
      spawn('shutdown', ['/s', '/t', '5'], { detached: true, stdio: 'ignore' }).unref();
    } else {
      spawn('rundll32.exe', ['powrprof.dll,SetSuspendState', '0,1,0'], {
        detached: true,
        stdio: 'ignore',
      }).unref();
    }
    return;
  }
  const cmd = action === 'shutdown' ? 'poweroff' : 'suspend';
  spawn('systemctl', [cmd], { detached: true, stdio: 'ignore' }).unref();
}

/**
 * Sends a PIN-protected Sleep or Shutdown command to the PC Host over LAN or Tailscale
 */
export async function sendRemotePowerCommand(action = 'sleep', cfg = loadStreamingConfig()) {
  const pin = String(cfg.powerPin || '').trim();
  if (!pin) {
    throw new Error('Configurá primero el PIN de energía remota (en tu PC Host y en este panel).');
  }
  const route = await resolveBestStreamingRoute(cfg);
  const port = Number(cfg.powerPort) || 8096;
  const targetUrl = `http://${route.targetIp}:${port}/api/power/${action === 'shutdown' ? 'shutdown' : 'sleep'}`;

  const res = await fetch(targetUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Power-Pin': pin },
    body: JSON.stringify({ pin }),
    signal: AbortSignal.timeout(5000),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.error || `Error HTTP ${res.status} en el agente de energía (${route.targetIp}:${port})`);
  }
  return { ...data, targetIp: route.targetIp, mode: route.mode };
}

