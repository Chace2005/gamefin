import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * Zero-dependency binary VDF parser & writer for Steam's shortcuts.vdf
 * Allows adding "GameFin Duo" (or any game) directly into Steam Gaming Mode on Bazzite / SteamOS.
 */

function parseBinaryVdf(buf) {
  let offset = 0;
  function readNullStr() {
    const start = offset;
    while (offset < buf.length && buf[offset] !== 0x00) offset += 1;
    const str = buf.slice(start, offset).toString('utf8');
    offset += 1; // skip null
    return str;
  }
  function readMap() {
    const obj = {};
    while (offset < buf.length) {
      const type = buf[offset++];
      if (type === 0x08) break; // end of map
      const key = readNullStr();
      if (type === 0x00) {
        obj[key] = readMap();
      } else if (type === 0x01) {
        obj[key] = readNullStr();
      } else if (type === 0x02) {
        obj[key] = buf.readUInt32LE(offset);
        offset += 4;
      } else {
        break;
      }
    }
    return obj;
  }
  return readMap();
}

function serializeBinaryVdf(obj) {
  const chunks = [];
  const pushStr = (s) => {
    chunks.push(Buffer.from(String(s ?? ''), 'utf8'), Buffer.from([0x00]));
  };
  function writeMap(map) {
    for (const [k, v] of Object.entries(map || {})) {
      if (v !== null && typeof v === 'object') {
        chunks.push(Buffer.from([0x00]));
        pushStr(k);
        writeMap(v);
      } else if (typeof v === 'number') {
        chunks.push(Buffer.from([0x02]));
        pushStr(k);
        const b = Buffer.alloc(4);
        b.writeUInt32LE(v >>> 0, 0);
        chunks.push(b);
      } else {
        chunks.push(Buffer.from([0x01]));
        pushStr(k);
        pushStr(v);
      }
    }
    chunks.push(Buffer.from([0x08]));
  }
  writeMap(obj);
  return Buffer.concat(chunks);
}

/**
 * Standard Steam CRC32 shortcut AppID calculation (used for grid artwork filenames)
 */
export function computeSteamShortcutId(exe, appName) {
  const input = Buffer.from(`${exe}${appName}`, 'utf8');
  let crc = 0xffffffff;
  for (let i = 0; i < input.length; i += 1) {
    crc ^= input[i];
    for (let j = 0; j < 8; j += 1) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
  }
  crc = (crc ^ 0xffffffff) >>> 0;
  return ((crc | 0x80000000) >>> 0);
}

/**
 * Finds Steam userdata config directories on Bazzite / SteamOS / Linux / Windows
 */
export function findSteamUserConfigDirs() {
  const candidates =
    process.platform === 'win32'
      ? [
          path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Steam', 'userdata'),
          path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Steam', 'userdata'),
        ]
      : [
          path.join(os.homedir(), '.local', 'share', 'Steam', 'userdata'),
          path.join(os.homedir(), '.steam', 'steam', 'userdata'),
          path.join(os.homedir(), '.var', 'app', 'com.valvesoftware.Steam', '.local', 'share', 'Steam', 'userdata'),
        ];

  const found = [];
  for (const base of candidates) {
    if (!fs.existsSync(base)) continue;
    for (const ent of fs.readdirSync(base, { withFileTypes: true })) {
      if (!ent.isDirectory() || !/^\d+$/.test(ent.name)) continue;
      const cfgDir = path.join(base, ent.name, 'config');
      fs.mkdirSync(cfgDir, { recursive: true });
      found.push(cfgDir);
    }
    if (found.length > 0) break;
  }
  return found;
}

/**
 * Adds or updates a Non-Steam shortcut (e.g. GameFin Duo) in all local Steam userdata profiles
 */
export function addShortcutToSteam({
  appName = 'GameFin Duo',
  exe,
  startDir,
  launchOptions = '',
  iconPath = '',
  tags = ['GameFin'],
  steamConfigDirs = null,
  artwork = null,
}) {
  const dirs = steamConfigDirs || findSteamUserConfigDirs();
  if (!dirs.length) {
    throw new Error(
      'No se encontró la carpeta userdata de Steam. Abrí Steam al menos una vez en tu Bazzite/PC.'
    );
  }

  const quotedExe = exe.includes(' ') && !exe.startsWith('"') ? `"${exe}"` : exe;
  const quotedStart = startDir.includes(' ') && !startDir.startsWith('"') ? `"${startDir}"` : startDir;
  const appId = computeSteamShortcutId(quotedExe, appName);
  const updatedPaths = [];

  for (const cfgDir of dirs) {
    const vdfPath = path.join(cfgDir, 'shortcuts.vdf');
    let parsed = { shortcuts: {} };
    if (fs.existsSync(vdfPath)) {
      fs.copyFileSync(vdfPath, `${vdfPath}.gamefin-bak`);
      const raw = fs.readFileSync(vdfPath);
      if (raw.length > 2) {
        const res = parseBinaryVdf(raw);
        if (res && typeof res.shortcuts === 'object') parsed = res;
      }
    }

    const shortcuts = parsed.shortcuts || {};
    const keys = Object.keys(shortcuts);
    let targetKey = keys.find(
      (k) => String(shortcuts[k]?.AppName || shortcuts[k]?.appname || '').toLowerCase() === appName.toLowerCase()
    );
    if (!targetKey) {
      const maxIdx = keys.reduce((m, k) => Math.max(m, Number.isFinite(Number(k)) ? Number(k) : -1), -1);
      targetKey = String(maxIdx + 1);
    }

    // Write Steam Grid artwork (vertical poster, hero backdrop, horizontal capsule, icon)
    const gridDir = path.join(cfgDir, 'grid');
    let effectiveIconPath = iconPath || '';
    if (artwork && (artwork.posterBuf || artwork.heroBuf)) {
      fs.mkdirSync(gridDir, { recursive: true });
      const pExt = artwork.posterExt || '.jpg';
      const hExt = artwork.heroExt || pExt;
      if (artwork.posterBuf) {
        fs.writeFileSync(path.join(gridDir, `${appId}p${pExt}`), artwork.posterBuf);
        const iconFile = path.join(gridDir, `${appId}_icon${pExt}`);
        fs.writeFileSync(iconFile, artwork.posterBuf);
        if (!effectiveIconPath) effectiveIconPath = iconFile;
        if (!artwork.heroBuf) {
          fs.writeFileSync(path.join(gridDir, `${appId}${pExt}`), artwork.posterBuf);
          fs.writeFileSync(path.join(gridDir, `${appId}_hero${pExt}`), artwork.posterBuf);
        }
      }
      if (artwork.heroBuf) {
        fs.writeFileSync(path.join(gridDir, `${appId}_hero${hExt}`), artwork.heroBuf);
        fs.writeFileSync(path.join(gridDir, `${appId}${hExt}`), artwork.heroBuf);
        if (!artwork.posterBuf) {
          fs.writeFileSync(path.join(gridDir, `${appId}p${hExt}`), artwork.heroBuf);
        }
      }
    } else if (iconPath && fs.existsSync(iconPath)) {
      fs.mkdirSync(gridDir, { recursive: true });
      const ext = path.extname(iconPath) || '.png';
      fs.copyFileSync(iconPath, path.join(gridDir, `${appId}p${ext}`));
      fs.copyFileSync(iconPath, path.join(gridDir, `${appId}${ext}`));
    }

    const tagsMap = {};
    tags.forEach((t, i) => {
      tagsMap[String(i)] = t;
    });

    shortcuts[targetKey] = {
      appid: appId,
      AppName: appName,
      Exe: quotedExe,
      StartDir: quotedStart,
      icon: effectiveIconPath,
      ShortcutPath: '',
      LaunchOptions: launchOptions,
      IsHidden: 0,
      AllowDesktopConfig: 1,
      AllowOverlay: 1,
      OpenVR: 0,
      Devkit: 0,
      DevkitGameID: '',
      DevkitOverrideAppID: 0,
      LastPlayTime: Math.floor(Date.now() / 1000),
      FlatpakAppID: '',
      tags: tagsMap,
    };

    parsed.shortcuts = shortcuts;
    fs.writeFileSync(vdfPath, serializeBinaryVdf(parsed));
    updatedPaths.push(vdfPath);
  }

  return {
    ok: true,
    appName,
    appId,
    updatedPaths,
    message: `✓ "${appName}" agregado a Steam Gaming Mode (${updatedPaths.length} perfil/es). Reiniciá Steam para verlo en tu biblioteca.`,
  };
}

/**
 * Installs/updates ~/.local/bin/gamefin-steam-wrap so Steam Launch Options work permanently
 * even when GameFin Duo is updated via Gear Lever AppImage.
 */
export function ensureSteamWrapperScript({ appImagePath = '', nodePath = process.execPath, steamWrapJsPath = '' }) {
  const binDir = path.join(os.homedir(), '.local', 'bin');
  fs.mkdirSync(binDir, { recursive: true });
  const wrapperPath = path.join(binDir, 'gamefin-steam-wrap');
  const scriptBody = appImagePath
    ? `#!/usr/bin/env bash\nexec "${appImagePath}" --steam-wrap "$@"\n`
    : `#!/usr/bin/env bash\nexec "${nodePath}" "${steamWrapJsPath}" "$@"\n`;
  fs.writeFileSync(wrapperPath, scriptBody, { mode: 0o755 });
  try { fs.chmodSync(wrapperPath, 0o755); } catch {}
  return { wrapperPath };
}

/**
 * Injects GameFin Cloud Sync wrapper into Steam's localconfig.vdf LaunchOptions for given Steam AppIDs.
 * Preserves any existing user launch options (e.g. mangohud, gamemoderun, PROTON_*).
 */
export function applySteamLaunchOptions(appEntries, wrapperPath) {
  const configDirs = findSteamUserConfigDirs();
  if (!configDirs.length) {
    throw new Error('No se encontró la carpeta userdata de Steam en este equipo.');
  }

  let updatedApps = 0;
  const updatedFiles = [];

  for (const cfgDir of configDirs) {
    const vdfPath = path.join(cfgDir, 'localconfig.vdf');
    if (!fs.existsSync(vdfPath)) continue;

    let text = fs.readFileSync(vdfPath, 'utf8');
    let changed = false;

    for (const { steamAppId, gameId } of appEntries) {
      if (!steamAppId || !/^\d+$/.test(String(steamAppId))) continue;
      const appIdStr = String(steamAppId);
      const wrapPrefix = `${wrapperPath} ${gameId} --`;

      // Locate `"<appId>"\n\t\t\t\t\t{` inside localconfig.vdf
      const blockRegex = new RegExp(`("${appIdStr}"\\s*\\{)([\\s\\S]*?)(\\n\\t*\\})`, 'g');
      let matched = false;
      text = text.replace(blockRegex, (full, open, inner, close) => {
        // Avoid matching tiny non-app blocks if another section shares the numeric key
        if (matched) return full;
        matched = true;

        const loMatch = inner.match(/("LaunchOptions"\s+")([^"]*)(")/i);
        if (loMatch) {
          const existing = loMatch[2];
          if (existing.includes('gamefin-steam-wrap')) {
            // Update gameId / wrapper path if already present
            const updatedVal = existing.replace(/[^"]*gamefin-steam-wrap\s+\S+\s+--/, wrapPrefix);
            if (updatedVal !== existing) {
              changed = true;
              updatedApps += 1;
              return open + inner.replace(loMatch[0], `${loMatch[1]}${updatedVal}${loMatch[3]}`) + close;
            }
            return full;
          }
          const combined = existing.includes('%command%')
            ? `${wrapPrefix} ${existing}`
            : existing.trim()
            ? `${wrapPrefix} %command% ${existing.trim()}`
            : `${wrapPrefix} %command%`;
          changed = true;
          updatedApps += 1;
          return open + inner.replace(loMatch[0], `${loMatch[1]}${combined}${loMatch[3]}`) + close;
        }

        // Insert LaunchOptions right after opening brace
        const indentMatch = inner.match(/\n(\t+)"/);
        const indent = indentMatch ? indentMatch[1] : '\t\t\t\t\t\t';
        changed = true;
        updatedApps += 1;
        return `${open}\n${indent}"LaunchOptions"\t\t"${wrapPrefix} %command%"${inner}${close}`;
      });
    }

    if (changed) {
      const bakPath = `${vdfPath}.gamefin.bak`;
      if (!fs.existsSync(bakPath)) {
        try { fs.copyFileSync(vdfPath, bakPath); } catch {}
      }
      fs.writeFileSync(vdfPath, text, 'utf8');
      updatedFiles.push(vdfPath);
    }
  }

  return {
    ok: true,
    updatedApps,
    updatedFiles,
    wrapperPath,
    message:
      updatedApps > 0
        ? `✓ Parámetros de lanzamiento configurados en ${updatedApps} juego(s) de Steam. Cerrá y volvé a abrir Steam para aplicarlos.`
        : 'ℹ El wrapper ~/.local/bin/gamefin-steam-wrap quedó instalado. Si un juego aún no aparece en localconfig.vdf, pegá el comando en Steam → Propiedades → Parámetros de lanzamiento.',
  };
}

