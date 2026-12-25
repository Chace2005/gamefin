import path from 'node:path';

export const ROM_EXT_MAP = {
  '.nsp': 'Nintendo Switch',
  '.xci': 'Nintendo Switch',
  '.nsz': 'Nintendo Switch',
  '.cia': 'Nintendo 3DS',
  '.3ds': 'Nintendo 3DS',
  '.nds': 'Nintendo DS',
  '.gba': 'Game Boy Advance',
  '.gbc': 'Game Boy Color',
  '.gb': 'Game Boy',
  '.sfc': 'SNES',
  '.smc': 'SNES',
  '.nes': 'NES',
  '.z64': 'Nintendo 64',
  '.n64': 'Nintendo 64',
  '.v64': 'Nintendo 64',
  '.rvz': 'GameCube / Wii',
  '.wbfs': 'Wii',
  '.gcm': 'GameCube',
  '.chd': 'PlayStation / Retro',
  '.pbp': 'PSP / PS1',
  '.cso': 'PSP',
  '.pkg': 'PlayStation',
  '.vpk': 'PS Vita',
  '.md': 'Sega Genesis',
  '.gen': 'Sega Genesis',
  '.gg': 'Game Gear',
  '.sms': 'Master System',
  '.cue': 'CD-ROM / Retro',
};

export const ARCHIVE_EXTS = new Set(['.zip', '.7z', '.rar', '.tar', '.gz', '.xz']);
export const INSTALLER_EXTS = new Set(['.exe', '.msi', '.bat', '.sh', '.appimage', '.deb']);
export const ISO_EXTS = new Set(['.iso', '.mdf', '.nrg', '.img', '.bin']);
export const IMAGE_EXTS = new Set(['.jpg', '.jpeg', '.png', '.webp']);

const DLC_REGEX = /\b(dlcs?|expansions?|season[\s._-]?pass|bonus|soundtrack|ost)\b/i;
const PATCH_REGEX = /\b(patch(?:es)?|updates?|hotfix(?:es)?|fix(?:es)?|crack|v\d+\.\d+)\b/i;
const SETUP_REGEX = /\b(setup|install|installer|autorun|repack)\b/i;

export function classifyFileRole(relPath, fileName, ext, libraryKind = 'mixed') {
  const lowerExt = ext.toLowerCase();
  const combined = `${relPath}/${fileName}`;

  if (DLC_REGEX.test(combined)) return 'dlc';
  if (PATCH_REGEX.test(combined) && (INSTALLER_EXTS.has(lowerExt) || ARCHIVE_EXTS.has(lowerExt) || ISO_EXTS.has(lowerExt))) {
    return 'patch';
  }
  if (ROM_EXT_MAP[lowerExt]) return 'rom';
  if (ISO_EXTS.has(lowerExt)) {
    return libraryKind === 'rom' ? 'rom' : 'iso';
  }
  if (INSTALLER_EXTS.has(lowerExt)) {
    if (SETUP_REGEX.test(fileName) || lowerExt === '.msi') return 'installer';
    return 'main';
  }
  if (ARCHIVE_EXTS.has(lowerExt)) return 'archive';
  return 'other';
}

export function inferGameTypeAndPlatform(files, libraryKind = 'mixed', platformHint = '') {
  if (libraryKind === 'rom') {
    const romFile = files.find((f) => ROM_EXT_MAP[f.ext.toLowerCase()]);
    return {
      gameType: 'rom',
      platform: platformHint || (romFile ? ROM_EXT_MAP[romFile.ext.toLowerCase()] : 'Retro / ROM'),
    };
  }

  const romFile = files.find((f) => ROM_EXT_MAP[f.ext.toLowerCase()]);
  if (romFile && files.length <= 4) {
    return {
      gameType: 'rom',
      platform: platformHint || ROM_EXT_MAP[romFile.ext.toLowerCase()],
    };
  }

  const hasIso = files.some((f) => f.role === 'iso');
  const hasInstaller = files.some((f) => f.role === 'installer');
  const hasArchive = files.some((f) => f.role === 'archive');
  const hasMainExe = files.some((f) => f.role === 'main');

  let gameType = libraryKind === 'portable' ? 'portable' : 'portable';
  if (hasIso) gameType = 'iso';
  else if (hasInstaller) gameType = 'installer';
  else if (hasMainExe) gameType = 'portable';
  else if (hasArchive) gameType = 'archive';

  return {
    gameType,
    platform: platformHint || 'PC',
  };
}

export function cleanTitle(rawName) {
  let name = rawName;
  // Strip known single-file extensions
  const ext = path.extname(name).toLowerCase();
  if (
    ROM_EXT_MAP[ext] ||
    ARCHIVE_EXTS.has(ext) ||
    INSTALLER_EXTS.has(ext) ||
    ISO_EXTS.has(ext)
  ) {
    name = name.slice(0, -ext.length);
  }

  name = name
    .replace(/\[[^\]]*\]/g, ' ')
    .replace(/\((?:USA|EUR|JPN|ESP|PAL|NTSC|GOG|Portable|Repack|v?\d[\d.]*)[^)]*\)/gi, ' ')
    .replace(/[._]+/g, ' ')
    .replace(/\b(repack|portable|gog|codex|fitgirl|dodi|elamigos|multilanguage|multi\d*|x64|x86|win64|setup)\b/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  return name || rawName;
}

export function isSubPath(parentDir, targetPath) {
  const rel = path.relative(path.resolve(parentDir), path.resolve(targetPath));
  return Boolean(rel && !rel.startsWith('..') && !path.isAbsolute(rel)) || path.resolve(parentDir) === path.resolve(targetPath);
}

export function sanitizeFileName(name) {
  return name.replace(/[^a-zA-Z0-9._-\s]/g, '_').replace(/\s+/g, '_').slice(0, 120) || 'file';
}
