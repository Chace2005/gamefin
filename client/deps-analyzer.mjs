import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * Known Windows runtime signatures detected by inspecting PE (.exe / .dll) import strings.
 * Maps each runtime to:
 * - Windows installer via winget (plus System32/SysWOW64 presence check)
 * - Bazzite/Linux installer via winetricks / protontricks inside per-game WINEPREFIX
 */
export const RUNTIME_RULES = [
  {
    id: 'directx9',
    name: 'DirectX 9.0c (d3dx9 / June 2010)',
    dllPatterns: [/d3dx9_\d+\.dll/i, /d3dx9\.dll/i],
    windowsCheckDlls: ['d3dx9_43.dll', 'd3dx9_42.dll'],
    wingetIds: ['Microsoft.DirectX'],
    winetricksVerbs: ['d3dx9'],
  },
  {
    id: 'directx_extras',
    name: 'DirectX 10/11 + XAudio2 / XInput / D3DCompiler',
    dllPatterns: [/d3dx10_\d+\.dll/i, /d3dx11_\d+\.dll/i, /d3dcompiler_\d+\.dll/i, /xaudio2_\d+\.dll/i, /xinput1_3\.dll/i],
    windowsCheckDlls: ['d3dcompiler_43.dll', 'xinput1_3.dll'],
    wingetIds: ['Microsoft.DirectX'],
    winetricksVerbs: ['d3dcompiler_43', 'd3dcompiler_47', 'xact', 'xinput'],
  },
  {
    id: 'vcrun2005',
    name: 'Visual C++ 2005 Redistributable',
    dllPatterns: [/msvcr80\.dll/i, /msvcp80\.dll/i],
    windowsCheckDlls: ['msvcr80.dll'],
    wingetIds: ['Microsoft.VCRedist.2005.x86', 'Microsoft.VCRedist.2005.x64'],
    winetricksVerbs: ['vcrun2005'],
  },
  {
    id: 'vcrun2008',
    name: 'Visual C++ 2008 Redistributable',
    dllPatterns: [/msvcr90\.dll/i, /msvcp90\.dll/i],
    windowsCheckDlls: ['msvcr90.dll'],
    wingetIds: ['Microsoft.VCRedist.2008.x86', 'Microsoft.VCRedist.2008.x64'],
    winetricksVerbs: ['vcrun2008'],
  },
  {
    id: 'vcrun2010',
    name: 'Visual C++ 2010 Redistributable',
    dllPatterns: [/msvcr100\.dll/i, /msvcp100\.dll/i],
    windowsCheckDlls: ['msvcr100.dll'],
    wingetIds: ['Microsoft.VCRedist.2010.x86', 'Microsoft.VCRedist.2010.x64'],
    winetricksVerbs: ['vcrun2010'],
  },
  {
    id: 'vcrun2012',
    name: 'Visual C++ 2012 Redistributable',
    dllPatterns: [/msvcr110\.dll/i, /msvcp110\.dll/i],
    windowsCheckDlls: ['msvcr110.dll'],
    wingetIds: ['Microsoft.VCRedist.2012.x86', 'Microsoft.VCRedist.2012.x64'],
    winetricksVerbs: ['vcrun2012'],
  },
  {
    id: 'vcrun2013',
    name: 'Visual C++ 2013 Redistributable',
    dllPatterns: [/msvcr120\.dll/i, /msvcp120\.dll/i],
    windowsCheckDlls: ['msvcr120.dll'],
    wingetIds: ['Microsoft.VCRedist.2013.x86', 'Microsoft.VCRedist.2013.x64'],
    winetricksVerbs: ['vcrun2013'],
  },
  {
    id: 'vcrun2022',
    name: 'Visual C++ 2015–2022 Redistributable',
    dllPatterns: [/vcruntime140(?:_1)?\.dll/i, /msvcp140\.dll/i, /concrt140\.dll/i],
    windowsCheckDlls: ['vcruntime140.dll', 'msvcp140.dll'],
    wingetIds: ['Microsoft.VCRedist.2015+.x64', 'Microsoft.VCRedist.2015+.x86'],
    winetricksVerbs: ['vcrun2022'],
  },
  {
    id: 'physx',
    name: 'NVIDIA PhysX Legacy / System Software',
    dllPatterns: [/physxloader\.dll/i, /physxcore\.dll/i, /physx3(?:_x64|_x86)?\.dll/i],
    windowsCheckDlls: ['PhysXLoader.dll'],
    wingetIds: ['Nvidia.PhysX'],
    winetricksVerbs: ['physx'],
  },
  {
    id: 'openal',
    name: 'OpenAL Audio Runtime',
    dllPatterns: [/openal32\.dll/i, /wrap_oal\.dll/i],
    windowsCheckDlls: ['OpenAL32.dll'],
    wingetIds: [],
    winetricksVerbs: ['openal'],
  },
  {
    id: 'dotnet',
    name: '.NET Framework / CLR (mscoree.dll)',
    dllPatterns: [/mscoree\.dll/i],
    windowsCheckDlls: ['mscoree.dll'],
    wingetIds: ['Microsoft.DotNet.DesktopRuntime.8'],
    winetricksVerbs: ['dotnet48'],
  },
  {
    id: 'xna40',
    name: 'Microsoft XNA Framework 4.0',
    dllPatterns: [/microsoft\.xna\.framework/i],
    windowsCheckDlls: [],
    wingetIds: [],
    winetricksVerbs: ['xna40'],
  },
  {
    id: 'gfwl',
    name: 'Games for Windows Live (xlive.dll — requiere parche xliveless)',
    dllPatterns: [/xlive\.dll/i],
    windowsCheckDlls: ['xlive.dll'],
    wingetIds: [],
    winetricksVerbs: [],
    advisory: 'Este juego antiguo usa GFWL (cerrado). Se recomienda colocar un parche xliveless/xlive.dll en la carpeta del juego.',
  },
];

const REDIST_DIR_REGEX = /^(_?commonredist|redist|redistributables?|directx|vcredist|support|prerequisites)$/i;
const REDIST_EXE_REGEX = /(dxsetup|vcredist|vc_redist|oalinst|physx|dotnet|xnafx|directx).*\.exe$/i;

export function getWinePrefixForGame(gameId) {
  return path.join(os.homedir(), '.gamefin', 'prefixes', `game_${gameId}`);
}

/**
 * Reads ASCII strings from a PE binary (.exe / .dll) up to 12 MB to find imported DLL names.
 * Only inspects valid MZ/PE files.
 */
function extractPeDllReferences(filePath) {
  const found = new Set();
  try {
    const stat = fs.statSync(filePath);
    const maxRead = Math.min(stat.size, 12 * 1024 * 1024);
    if (maxRead < 64) return found;

    const fd = fs.openSync(filePath, 'r');
    const buf = Buffer.allocUnsafe(maxRead);
    fs.readSync(fd, buf, 0, maxRead, 0);
    fs.closeSync(fd);

    // Check MZ header (0x4D 0x5A)
    if (buf[0] !== 0x4d || buf[1] !== 0x5a) return found;

    const text = buf.toString('latin1');
    const matches = text.match(/[A-Za-z0-9_.-]{3,50}\.dll\b|Microsoft\.Xna\.Framework/gi) || [];
    for (const m of matches) {
      found.add(m.toLowerCase());
    }
  } catch {
    // ignore unreadable binaries
  }
  return found;
}

function isInstalledOnSystem(rule, gameDir, winePrefix = '') {
  // 1. Check if bundled directly inside the game folder (portable override)
  if (rule.windowsCheckDlls.length > 0) {
    const localFiles = new Set();
    try {
      for (const f of fs.readdirSync(gameDir)) localFiles.add(f.toLowerCase());
    } catch {}
    if (rule.windowsCheckDlls.some((dll) => localFiles.has(dll.toLowerCase()))) {
      return { installed: true, where: 'incluido en carpeta del juego' };
    }
  }

  // 2. Check Windows System32 / SysWOW64
  if (process.platform === 'win32' && rule.windowsCheckDlls.length > 0) {
    const sysRoot = process.env.SystemRoot || 'C:\\Windows';
    const dirs = [path.join(sysRoot, 'System32'), path.join(sysRoot, 'SysWOW64')];
    for (const dll of rule.windowsCheckDlls) {
      if (dirs.some((d) => fs.existsSync(path.join(d, dll)))) {
        return { installed: true, where: 'Windows System32/SysWOW64' };
      }
    }
    return { installed: false, where: '' };
  }

  // 3. On Bazzite / Linux, check inside the game's dedicated Wine/Proton prefix
  if (process.platform === 'linux' && winePrefix && rule.windowsCheckDlls.length > 0) {
    const dirs = [
      path.join(winePrefix, 'drive_c', 'windows', 'system32'),
      path.join(winePrefix, 'drive_c', 'windows', 'syswow64'),
    ];
    for (const dll of rule.windowsCheckDlls) {
      if (dirs.some((d) => fs.existsSync(path.join(d, dll)))) {
        return { installed: true, where: `Prefijo Wine (${path.basename(winePrefix)})` };
      }
    }
    // Check winetricks.log marker
    const wtLog = path.join(winePrefix, 'winetricks.log');
    if (fs.existsSync(wtLog)) {
      const logText = fs.readFileSync(wtLog, 'utf8');
      if (rule.winetricksVerbs.length > 0 && rule.winetricksVerbs.every((v) => logText.includes(v))) {
        return { installed: true, where: 'winetricks.log del prefijo' };
      }
    }
    return { installed: false, where: '' };
  }

  return { installed: false, where: '' };
}

/**
 * Analyzes an installed game directory for PE (.exe/.dll) runtime dependencies and bundled redistributables.
 */
export function analyzeGameDependencies(gameDir, gameId = '') {
  if (!gameDir || !fs.existsSync(gameDir)) {
    throw new Error(`La carpeta del juego no existe: ${gameDir}`);
  }

  const allDllRefs = new Set();
  const bundledRedists = [];
  const scannedBinaries = [];

  const stack = [{ dir: gameDir, depth: 0 }];
  while (stack.length > 0) {
    const { dir, depth } = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (depth < 4) {
          stack.push({ dir: full, depth: depth + 1 });
        }
      } else if (e.isFile()) {
        const lower = e.name.toLowerCase();
        if (REDIST_EXE_REGEX.test(lower) || REDIST_DIR_REGEX.test(path.basename(dir))) {
          if (lower.endsWith('.exe') || lower.endsWith('.msi')) {
            bundledRedists.push(full);
          }
          continue;
        }
        if ((lower.endsWith('.exe') || lower.endsWith('.dll')) && scannedBinaries.length < 30) {
          scannedBinaries.push(e.name);
          const refs = extractPeDllReferences(full);
          for (const r of refs) allDllRefs.add(r);
        }
      }
    }
  }

  const winePrefix = gameId ? getWinePrefixForGame(gameId) : '';
  const detected = [];
  const dllArray = Array.from(allDllRefs);

  for (const rule of RUNTIME_RULES) {
    const matchedDlls = dllArray.filter((dll) => rule.dllPatterns.some((rx) => rx.test(dll)));
    if (matchedDlls.length > 0) {
      const check = isInstalledOnSystem(rule, gameDir, winePrefix);
      detected.push({
        id: rule.id,
        name: rule.name,
        matchedDlls: matchedDlls.slice(0, 6),
        installed: check.installed,
        where: check.where,
        wingetIds: rule.wingetIds,
        winetricksVerbs: rule.winetricksVerbs,
        advisory: rule.advisory || '',
      });
    }
  }

  return {
    platform: process.platform,
    gameDir,
    winePrefix: process.platform === 'linux' ? winePrefix : '',
    scannedBinariesCount: scannedBinaries.length,
    bundledRedists,
    detected,
    missing: detected.filter((d) => !d.installed && !d.advisory),
  };
}

function commandExists(cmd) {
  const checker = process.platform === 'win32' ? 'where' : 'which';
  return spawnSync(checker, [cmd], { stdio: 'ignore' }).status === 0;
}

/**
 * Installs missing dependencies automatically on Windows (bundled redist / winget)
 * or on Bazzite/Linux (winetricks / protontricks into dedicated per-game WINEPREFIX).
 */
export function installMissingDependencies(report, log = console.log) {
  const results = [];

  if (report.missing.length === 0 && report.bundledRedists.length === 0) {
    log('✓ No faltan dependencias detectadas para este juego.');
    return results;
  }

  // WINDOWS
  if (process.platform === 'win32') {
    if (report.bundledRedists.length > 0) {
      log(`📦 Instaladores incluidos detectados en el juego (${report.bundledRedists.length}):`);
      for (const exe of report.bundledRedists) {
        log(`   → Ejecutando ${path.basename(exe)}...`);
        const r = spawnSync(exe, ['/silent', '/quiet', '/norestart'], { stdio: 'inherit', shell: true });
        results.push({ target: path.basename(exe), ok: r.status === 0 });
      }
    }

    const wingetSet = new Set();
    for (const item of report.missing) {
      for (const id of item.wingetIds || []) wingetSet.add(id);
    }

    if (wingetSet.size > 0) {
      if (!commandExists('winget')) {
        log('⚠ No se encontró "winget" en Windows. Instalá los paquetes manualmente o actualizá App Installer desde Microsoft Store.');
        return results;
      }
      for (const pkgId of wingetSet) {
        log(`⬇ Instalando ${pkgId} vía winget...`);
        const r = spawnSync(
          'winget',
          ['install', '--id', pkgId, '-e', '--silent', '--accept-package-agreements', '--accept-source-agreements'],
          { stdio: 'inherit' }
        );
        results.push({ target: pkgId, ok: r.status === 0 });
      }
    }
    return results;
  }

  // BAZZITE / LINUX (Proton / Wine prefix)
  if (process.platform === 'linux') {
    const verbs = new Set();
    for (const item of report.missing) {
      for (const v of item.winetricksVerbs || []) verbs.add(v);
    }

    if (verbs.size === 0) {
      log('ℹ No hay verbos de winetricks pendientes para instalar.');
      return results;
    }

    const prefix = report.winePrefix || path.join(os.homedir(), '.gamefin', 'prefixes', 'default');
    fs.mkdirSync(prefix, { recursive: true });
    log(`🐧 Prefijo dedicado Bazzite/Linux: ${prefix}`);

    const verbList = Array.from(verbs);
    if (commandExists('winetricks')) {
      log(`⬇ Instalando con winetricks: ${verbList.join(' ')}...`);
      const r = spawnSync('winetricks', ['-q', ...verbList], {
        env: { ...process.env, WINEPREFIX: prefix },
        stdio: 'inherit',
      });
      results.push({ target: `winetricks ${verbList.join(' ')}`, ok: r.status === 0 });
    } else if (commandExists('protontricks')) {
      log(`⬇ Instalando con protontricks: ${verbList.join(' ')}...`);
      const r = spawnSync('protontricks', ['--no-bwrap', '-q', ...verbList], {
        env: { ...process.env, WINEPREFIX: prefix },
        stdio: 'inherit',
      });
      results.push({ target: `protontricks ${verbList.join(' ')}`, ok: r.status === 0 });
    } else {
      log(
        `⚠ No se encontró winetricks ni protontricks en el sistema.\n` +
          `  En Bazzite podés instalarlo con: flatpak install flathub com.github.Matoking.protontricks\n` +
          `  Verbos requeridos por este juego: ${verbList.join(' ')}`
      );
      results.push({ target: verbList.join(' '), ok: false });
    }
    return results;
  }

  return results;
}
