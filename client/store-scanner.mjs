import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * Automatically detects locally installed PC games from:
 * - Steam (Windows & Linux/Bazzite libraryfolders.vdf + appmanifest_*.acf)
 * - Epic Games Store (Windows ProgramData Manifests *.item + Heroic on Bazzite/Linux)
 * - Microsoft Store / Xbox Game Pass PC (XboxGames folders + MicrosoftGame.config)
 *
 * Detected games can be registered in GameFin with 1 click for Cloud Saves (Disk + Google Drive)
 * and exported directly to Sunshine for Moonlight Remote Play!
 */

function findLikelyExeInDir(dir, hintName = '') {
  if (!dir || !fs.existsSync(dir)) return '';
  const skipRegex = /(unins|crash|redist|vcredist|dxsetup|ue4prereq|easyanticheat|battleye|launcher_helper|unitycrash)/i;
  const candidates = [];

  const scan = (current, depth = 0) => {
    if (depth > 2) return;
    let entries;
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      const full = path.join(current, ent.name);
      if (ent.isFile() && ent.name.toLowerCase().endsWith('.exe')) {
        if (skipRegex.test(ent.name)) continue;
        let size = 0;
        try {
          size = fs.statSync(full).size;
        } catch {}
        candidates.push({ full, name: ent.name.toLowerCase(), size, depth });
      } else if (ent.isDirectory() && depth < 2 && !ent.name.startsWith('.')) {
        scan(full, depth + 1);
      }
    }
  };

  scan(dir, 0);
  if (!candidates.length) return '';

  const cleanHint = hintName.toLowerCase().replace(/[^a-z0-9]/g, '');
  candidates.sort((a, b) => {
    const aMatch = cleanHint && a.name.replace(/[^a-z0-9]/g, '').includes(cleanHint) ? 1 : 0;
    const bMatch = cleanHint && b.name.replace(/[^a-z0-9]/g, '').includes(cleanHint) ? 1 : 0;
    if (aMatch !== bMatch) return bMatch - aMatch;
    if (a.depth !== b.depth) return a.depth - b.depth;
    return b.size - a.size;
  });

  return candidates[0].full;
}

/**
 * 1. Detect Steam games via libraryfolders.vdf + appmanifest_*.acf
 */
export function scanSteamGames(customRoots = null) {
  const roots =
    customRoots ||
    (process.platform === 'win32'
      ? [
          path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Steam'),
          path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Steam'),
          'D:\\SteamLibrary',
          'E:\\SteamLibrary',
        ]
      : [
          path.join(os.homedir(), '.local', 'share', 'Steam'),
          path.join(os.homedir(), '.steam', 'steam'),
          path.join(os.homedir(), '.var', 'app', 'com.valvesoftware.Steam', '.local', 'share', 'Steam'),
        ]);

  const steamAppsDirs = new Set();
  for (const root of roots) {
    if (!fs.existsSync(root)) continue;
    const direct = path.join(root, 'steamapps');
    if (fs.existsSync(direct)) steamAppsDirs.add(direct);

    // Parse libraryfolders.vdf for secondary drives (D:\, E:\, SD cards on Bazzite)
    const vdfPath = path.join(direct, 'libraryfolders.vdf');
    if (fs.existsSync(vdfPath)) {
      try {
        const text = fs.readFileSync(vdfPath, 'utf8');
        const matches = text.matchAll(/"path"\s+"([^"]+)"/g);
        for (const m of matches) {
          const libPath = m[1].replace(/\\\\/g, '\\');
          const sa = path.join(libPath, 'steamapps');
          if (fs.existsSync(sa)) steamAppsDirs.add(sa);
        }
      } catch {}
    }
  }

  const games = [];
  const seenAppIds = new Set();

  for (const saDir of steamAppsDirs) {
    let files;
    try {
      files = fs.readdirSync(saDir).filter((f) => /^appmanifest_\d+\.acf$/i.test(f));
    } catch {
      continue;
    }
    for (const f of files) {
      try {
        const raw = fs.readFileSync(path.join(saDir, f), 'utf8');
        const appid = raw.match(/"appid"\s+"(\d+)"/i)?.[1];
        const name = raw.match(/"name"\s+"([^"]+)"/i)?.[1];
        const installdir = raw.match(/"installdir"\s+"([^"]+)"/i)?.[1];
        if (!appid || !name || seenAppIds.has(appid)) continue;
        // Skip Steamworks Common Redistributables & Proton runtimes
        if (/^(Proton |Steam Linux Runtime|Steamworks Common)/i.test(name)) continue;

        seenAppIds.add(appid);
        const dir = installdir ? path.join(saDir, 'common', installdir) : '';
        const exe = findLikelyExeInDir(dir, name);
        games.push({
          store: 'Steam',
          storeId: appid,
          title: name,
          platform: 'PC',
          dir,
          exe: exe || dir,
          cover_url: `https://cdn.cloudflare.steamstatic.com/steam/apps/${appid}/library_600x900_2x.jpg`,
          backdrop_url: `https://cdn.cloudflare.steamstatic.com/steam/apps/${appid}/library_hero.jpg`,
          notes: `Detectado automáticamente desde Steam (AppID ${appid})`,
        });
      } catch {}
    }
  }

  return games;
}

/**
 * 2. Detect Epic Games Store (Windows Manifests *.item + Heroic on Bazzite/Linux)
 */
export function scanEpicGames(customManifestDirs = null) {
  const games = [];
  const seen = new Set();

  const manifestDirs =
    customManifestDirs ||
    (process.platform === 'win32'
      ? [path.join(process.env.ProgramData || 'C:\\ProgramData', 'Epic', 'EpicGamesLauncher', 'Data', 'Manifests')]
      : []);

  for (const dir of manifestDirs) {
    if (!fs.existsSync(dir)) continue;
    let items;
    try {
      items = fs.readdirSync(dir).filter((f) => f.toLowerCase().endsWith('.item'));
    } catch {
      continue;
    }
    for (const f of items) {
      try {
        const data = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
        const title = data.DisplayName;
        const installLoc = data.InstallLocation;
        if (!title || !installLoc || seen.has(title.toLowerCase())) continue;
        seen.add(title.toLowerCase());
        const launchRel = data.LaunchExecutable || '';
        const exe =
          launchRel && fs.existsSync(path.join(installLoc, launchRel))
            ? path.join(installLoc, launchRel)
            : findLikelyExeInDir(installLoc, title);
        games.push({
          store: 'Epic Games',
          storeId: data.AppName || title,
          title,
          platform: 'PC',
          dir: installLoc,
          exe: exe || installLoc,
          cover_url: '',
          backdrop_url: '',
          notes: 'Detectado automáticamente desde Epic Games Store',
        });
      } catch {}
    }
  }

  // Heroic Games Launcher (Bazzite / Linux Epic & GOG)
  const heroicInstalled = path.join(os.homedir(), '.config', 'heroic', 'legendaryConfig', 'legendary', 'installed.json');
  if (fs.existsSync(heroicInstalled)) {
    try {
      const data = JSON.parse(fs.readFileSync(heroicInstalled, 'utf8'));
      for (const [appName, info] of Object.entries(data || {})) {
        const title = info.title || appName;
        const installLoc = info.install_path || '';
        if (!installLoc || seen.has(title.toLowerCase())) continue;
        seen.add(title.toLowerCase());
        const exe =
          info.executable && fs.existsSync(path.join(installLoc, info.executable))
            ? path.join(installLoc, info.executable)
            : findLikelyExeInDir(installLoc, title);
        games.push({
          store: 'Epic Games (Heroic)',
          storeId: appName,
          title,
          platform: 'PC',
          dir: installLoc,
          exe: exe || installLoc,
          cover_url: '',
          backdrop_url: '',
          notes: 'Detectado automáticamente desde Heroic / Epic Games',
        });
      }
    } catch {}
  }

  return games;
}

/**
 * 3. Detect Microsoft Store / Xbox Game Pass PC games (C:\XboxGames, D:\XboxGames, etc.)
 */
export function scanMicrosoftXboxGames(customXboxDirs = null) {
  const dirs =
    customXboxDirs ||
    (process.platform === 'win32'
      ? ['C:\\XboxGames', 'D:\\XboxGames', 'E:\\XboxGames', 'F:\\XboxGames']
      : []);

  const games = [];
  const seen = new Set();

  for (const base of dirs) {
    if (!fs.existsSync(base)) continue;
    let entries;
    try {
      entries = fs.readdirSync(base, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of entries) {
      if (!ent.isDirectory() || ent.name.startsWith('.')) continue;
      const gameRoot = path.join(base, ent.name);
      const contentDir = fs.existsSync(path.join(gameRoot, 'Content'))
        ? path.join(gameRoot, 'Content')
        : gameRoot;

      let title = ent.name;
      let exe = '';

      // Read MicrosoftGame.config if present for exact display name & executable
      const cfgPath = path.join(contentDir, 'MicrosoftGame.config');
      if (fs.existsSync(cfgPath)) {
        try {
          const xml = fs.readFileSync(cfgPath, 'utf8');
          const dn = xml.match(/DefaultDisplayName="([^"]+)"/i)?.[1];
          const execName = xml.match(/Executable\s+Name="([^"]+)"/i)?.[1];
          if (dn && !dn.startsWith('ms-resource:')) title = dn;
          if (execName && fs.existsSync(path.join(contentDir, execName))) {
            exe = path.join(contentDir, execName);
          }
        } catch {}
      }

      if (!exe) exe = findLikelyExeInDir(contentDir, title);
      if (seen.has(title.toLowerCase())) continue;
      seen.add(title.toLowerCase());

      games.push({
        store: 'Microsoft / Xbox',
        storeId: ent.name,
        title,
        platform: 'PC',
        dir: contentDir,
        exe: exe || contentDir,
        cover_url: '',
        backdrop_url: '',
        notes: 'Detectado automáticamente desde Microsoft Store / Xbox App',
      });
    }
  }

  return games;
}

/**
 * Runs all 3 store scanners (Steam + Epic Games + Microsoft/Xbox) and returns combined list
 */
export function scanAllInstalledStoreGames(opts = {}) {
  const steam = scanSteamGames(opts.steamRoots || null);
  const epic = scanEpicGames(opts.epicDirs || null);
  const xbox = scanMicrosoftXboxGames(opts.xboxDirs || null);
  return {
    total: steam.length + epic.length + xbox.length,
    counts: { steam: steam.length, epic: epic.length, microsoft: xbox.length },
    games: [...steam, ...epic, ...xbox],
  };
}
