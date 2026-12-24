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

    const tagsMap = {};
    tags.forEach((t, i) => {
      tagsMap[String(i)] = t;
    });

    shortcuts[targetKey] = {
      appid: appId,
      AppName: appName,
      Exe: quotedExe,
      StartDir: quotedStart,
      icon: iconPath || '',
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

    // Copy icon into Steam grid artwork if provided
    if (iconPath && fs.existsSync(iconPath)) {
      const gridDir = path.join(cfgDir, 'grid');
      fs.mkdirSync(gridDir, { recursive: true });
      const ext = path.extname(iconPath) || '.png';
      fs.copyFileSync(iconPath, path.join(gridDir, `${appId}p${ext}`));
      fs.copyFileSync(iconPath, path.join(gridDir, `${appId}${ext}`));
    }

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
