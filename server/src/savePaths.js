import fs from 'node:fs';
import path from 'node:path';

/**
 * Curated database of common PC & Emulator save locations (PCGamingWiki / Ludusavi style)
 * Supports GameFin cross-platform variables: %APPDATA%, %LOCALAPPDATA%, %USERPROFILE%, %DOCUMENTS%, %GAME_DIR%
 */
export const KNOWN_SAVE_PATHS = [
  { match: /sparking\s*!?\s*zero|dragon\s*ball.*sparking/i, paths: ['%LOCALAPPDATA%/SparkingZERO/Saved/SaveGames'], note: 'Dragon Ball Sparking! ZERO UE5' },
  { match: /dragon\s*ball\s*z.*kakarot/i, paths: ['%LOCALAPPDATA%/AT/Saved/SaveGames'], note: 'DBZ Kakarot UE4' },
  { match: /dragon\s*ball.*fighterz/i, paths: ['%LOCALAPPDATA%/DBFighterZ/Saved/SaveGames'], note: 'DB FighterZ' },
  { match: /bioshock\s*2/i, paths: ['%DOCUMENTS%/BioshockHD/Bioshock2/SaveGames', '%APPDATA%/Bioshock2/SaveGames'], note: 'BioShock 2' },
  { match: /bioshock\s*infinite/i, paths: ['%DOCUMENTS%/My Games/BioShock Infinite/XGame/SaveData'], note: 'BioShock Infinite' },
  { match: /bioshock/i, paths: ['%DOCUMENTS%/BioshockHD/Bioshock/SaveGames', '%APPDATA%/Bioshock/SaveGames'], note: 'BioShock / Remastered' },
  { match: /silksong/i, paths: ['%USERPROFILE%/AppData/LocalLow/Team Cherry/Hollow Knight Silksong'], note: 'Team Cherry Silksong' },
  { match: /hollow\s*knight/i, paths: ['%USERPROFILE%/AppData/LocalLow/Team Cherry/Hollow Knight'], note: 'Team Cherry LocalLow' },
  { match: /wukong/i, paths: ['%LOCALAPPDATA%/b1/Saved/SaveGames'], note: 'Black Myth: Wukong' },
  { match: /spider-?man.*miles/i, paths: ['%DOCUMENTS%/Marvel\'s Spider-Man Miles Morales'], note: 'Insomniac Miles Morales' },
  { match: /spider-?man/i, paths: ['%DOCUMENTS%/Marvel\'s Spider-Man Remastered'], note: 'Insomniac Spider-Man' },
  { match: /ghost\s*of\s*tsushima/i, paths: ['%DOCUMENTS%/Ghost of Tsushima DIRECTOR\'S CUT'], note: 'Ghost of Tsushima' },
  { match: /ragnar[oö]k/i, paths: ['%USERPROFILE%/Saved Games/God of War Ragnarok'], note: 'God of War Ragnarök' },
  { match: /lies\s*of\s*p/i, paths: ['%LOCALAPPDATA%/LiesofP/Saved/SaveGames'], note: 'Lies of P UE4' },
  { match: /persona\s*5/i, paths: ['%APPDATA%/SEGA/P5R/Steam'], note: 'Persona 5 Royal' },
  { match: /persona\s*3/i, paths: ['%APPDATA%/SEGA/P3R/Steam'], note: 'Persona 3 Reload' },
  { match: /expedition\s*33|clair\s*obscur/i, paths: ['%LOCALAPPDATA%/Sandfall/Saved/SaveGames'], note: 'Expedition 33 UE5' },
  { match: /elden\s*ring/i, paths: ['%APPDATA%/EldenRing'], note: 'FromSoftware AppData' },
  { match: /dark\s*souls\s*3|dark\s*souls\s*iii/i, paths: ['%APPDATA%/DarkSoulsIII'], note: 'FromSoftware AppData' },
  { match: /dark\s*souls\s*remastered/i, paths: ['%DOCUMENTS%/NBGI/DARK SOULS REMASTERED'], note: 'Documents NBGI' },
  { match: /sekiro/i, paths: ['%APPDATA%/Sekiro'], note: 'FromSoftware AppData' },
  { match: /stellar\s*blade/i, paths: ['%LOCALAPPDATA%/SB/Saved/SaveGames'], note: 'Stellar Blade UE4 LocalAppData' },
  { match: /cyberpunk\s*2077/i, paths: ['%USERPROFILE%/Saved Games/CD Projekt Red/Cyberpunk 2077'], note: 'Saved Games CDPR' },
  { match: /witcher\s*3|wild\s*hunt/i, paths: ['%DOCUMENTS%/The Witcher 3/gamesaves'], note: 'Documents Witcher 3' },
  { match: /gta\s*(v|5)|grand\s*theft\s*auto\s*(v|5)/i, paths: ['%DOCUMENTS%/Rockstar Games/GTA V/Profiles'], note: 'Rockstar Documents' },
  { match: /gta\s*san\s*andreas|san\s*andreas/i, paths: ['%DOCUMENTS%/GTA San Andreas User Files'], note: 'San Andreas User Files' },
  { match: /red\s*dead\s*redemption\s*2|rdr2/i, paths: ['%DOCUMENTS%/Rockstar Games/Red Dead Redemption 2/Profiles'], note: 'Rockstar RDR2' },
  { match: /skyrim/i, paths: ['%DOCUMENTS%/My Games/Skyrim Special Edition/Saves', '%DOCUMENTS%/My Games/Skyrim/Saves'], note: 'Bethesda My Games' },
  { match: /fallout\s*4/i, paths: ['%DOCUMENTS%/My Games/Fallout4/Saves'], note: 'Bethesda Fallout 4' },
  { match: /stardew\s*valley/i, paths: ['%APPDATA%/StardewValley/Saves'], note: 'Stardew Valley AppData' },
  { match: /terraria/i, paths: ['%DOCUMENTS%/My Games/Terraria'], note: 'Terraria Players & Worlds' },
  { match: /minecraft/i, paths: ['%APPDATA%/.minecraft/saves'], note: 'Minecraft Worlds' },
  { match: /hades\s*2|hades\s*ii/i, paths: ['%USERPROFILE%/Saved Games/Hades II'], note: 'Supergiant Saved Games' },
  { match: /\bhades\b/i, paths: ['%DOCUMENTS%/Saved Games/Hades'], note: 'Supergiant Hades' },
  { match: /celeste/i, paths: ['%GAME_DIR%/Saves'], note: 'Carpeta Saves del juego' },
  { match: /cuphead/i, paths: ['%APPDATA%/Cuphead'], note: 'Cuphead AppData' },
  { match: /baldur.?s\s*gate\s*3/i, paths: ['%LOCALAPPDATA%/Larian Studios/Baldur\'s Gate 3/PlayerProfiles'], note: 'Larian LocalAppData' },
  { match: /god\s*of\s*war/i, paths: ['%USERPROFILE%/Saved Games/God of War'], note: 'Santa Monica Saved Games' },
  { match: /resident\s*evil\s*4/i, paths: ['%USERPROFILE%/Documents/My Games/RESIDENT EVIL 4'], note: 'Capcom RE4' },
  { match: /resident\s*evil\s*2/i, paths: ['%USERPROFILE%/Documents/My Games/RESIDENT EVIL 2'], note: 'Capcom RE2' },
  { match: /subnautica/i, paths: ['%USERPROFILE%/AppData/LocalLow/Unknown Worlds/Subnautica/Subnautica/SavedGames'], note: 'Unknown Worlds LocalLow' },
  { match: /factorio/i, paths: ['%APPDATA%/Factorio/saves'], note: 'Factorio AppData' },
  { match: /rimworld/i, paths: ['%USERPROFILE%/AppData/LocalLow/Ludeon Studios/RimWorld by Ludeon Studios/Saves'], note: 'RimWorld LocalLow' },
  { match: /palworld/i, paths: ['%LOCALAPPDATA%/Pal/Saved/SaveGames'], note: 'Palworld LocalAppData' },
  { match: /valheim/i, paths: ['%USERPROFILE%/AppData/LocalLow/IronGate/Valheim'], note: 'Valheim LocalLow' },
  { match: /vampire\s*survivors/i, paths: ['%APPDATA%/Vampire_Survivors/saves'], note: 'Vampire Survivors' },
  { match: /dead\s*cells/i, paths: ['%GAME_DIR%/save'], note: 'Carpeta save local' },
  { match: /undertale/i, paths: ['%LOCALAPPDATA%/UNDERTALE'], note: 'Undertale LocalAppData' },
  { match: /project\s*zomboid/i, paths: ['%USERPROFILE%/Zomboid/Saves'], note: 'Zomboid UserProfile' },
  { match: /euro\s*truck\s*simulator\s*2|ets2/i, paths: ['%DOCUMENTS%/Euro Truck Simulator 2/profiles'], note: 'SCS Documents' },
  { match: /fifa|ea\s*sports\s*fc/i, paths: ['%DOCUMENTS%/FC 24', '%DOCUMENTS%/FIFA 23'], note: 'EA Sports Documents' },
  { match: /need\s*for\s*speed/i, paths: ['%DOCUMENTS%/Need For Speed'], note: 'NFS Documents' },
  { match: /sims\s*4/i, paths: ['%DOCUMENTS%/Electronic Arts/The Sims 4/saves'], note: 'The Sims 4 Documents' },
  { match: /darkest\s*dungeon/i, paths: ['%DOCUMENTS%/Darkest'], note: 'Darkest Dungeon' },
  { match: /slay\s*the\s*spire/i, paths: ['%GAME_DIR%/preferences'], note: 'Carpeta preferences local' },
  { match: /binding\s*of\s*isaac/i, paths: ['%DOCUMENTS%/My Games/Binding of Isaac Repentance'], note: 'Isaac My Games' },
  { match: /no\s*man.?s\s*sky/i, paths: ['%APPDATA%/HelloGames/NMS'], note: 'HelloGames AppData' },
  { match: /monster\s*hunter/i, paths: ['%DOCUMENTS%/My Games/Monster Hunter'], note: 'Capcom Monster Hunter' },
  { match: /forza\s*horizon/i, paths: ['%LOCALAPPDATA%/ForzaHorizon5'], note: 'Forza LocalAppData' },
  { match: /assassins?\s*creed/i, paths: ['%DOCUMENTS%/Assassin\'s Creed'], note: 'Ubisoft Documents' },
];

export const EMULATOR_SAVE_PATHS = {
  'Nintendo Switch': ['%APPDATA%/Ryujinx/bis/user/save', '%APPDATA%/yuzu/nand/user/save'],
  'PlayStation / Retro': ['%DOCUMENTS%/PCSX2/memcards', '%APPDATA%/RetroArch/saves'],
  'PSP / PS1': ['%DOCUMENTS%/PPSSPP/PSP/SAVEDATA', '%APPDATA%/RetroArch/saves'],
  'PSP': ['%DOCUMENTS%/PPSSPP/PSP/SAVEDATA'],
  'GameCube / Wii': ['%DOCUMENTS%/Dolphin Emulator/GC', '%DOCUMENTS%/Dolphin Emulator/Wii'],
  'Wii': ['%DOCUMENTS%/Dolphin Emulator/Wii'],
  'Nintendo 3DS': ['%APPDATA%/Citra/sdmc'],
  'Nintendo DS': ['%APPDATA%/RetroArch/saves'],
  'Game Boy Advance': ['%APPDATA%/RetroArch/saves'],
  'SNES': ['%APPDATA%/RetroArch/saves'],
  'NES': ['%APPDATA%/RetroArch/saves'],
  'Nintendo 64': ['%APPDATA%/RetroArch/saves'],
};

export function detectSavePathsForGame(game) {
  const suggestions = [];
  const title = game.title || '';
  const platform = game.platform || 'PC';

  // 1. Check curated PC/Game database
  for (const entry of KNOWN_SAVE_PATHS) {
    if (entry.match.test(title)) {
      for (const p of entry.paths) {
        suggestions.push({ path: p, source: 'database', note: entry.note });
      }
    }
  }

  // 2. Check emulator default save/memcard directories for ROMs
  if (game.game_type === 'rom' && EMULATOR_SAVE_PATHS[platform]) {
    for (const p of EMULATOR_SAVE_PATHS[platform]) {
      suggestions.push({ path: p, source: 'emulator', note: `Saves / Memory Card (${platform})` });
    }
  }

  // 3. Scan game directory on disk for local portable save folders
  if (game.entry_type === 'dir' && game.abs_path && fs.existsSync(game.abs_path)) {
    const portableCandidates = ['saves', 'save', 'savegames', 'savedata', 'userdata', 'profiles', 'steam_settings'];
    for (const sub of portableCandidates) {
      if (fs.existsSync(path.join(game.abs_path, sub))) {
        suggestions.push({
          path: `%GAME_DIR%/${sub}`,
          source: 'portable_folder',
          note: `Carpeta local detectada dentro del juego (${sub})`,
        });
      }
    }
  }

  // 4. Generic fallback suggestions
  if (suggestions.length === 0) {
    const clean = title.replace(/[^a-zA-Z0-9\s-]/g, '').trim() || 'MiJuego';
    suggestions.push(
      { path: `%DOCUMENTS%/My Games/${clean}`, source: 'heuristic', note: 'Ruta habitual en Documentos' },
      { path: `%APPDATA%/${clean}`, source: 'heuristic', note: 'Ruta habitual en AppData' },
      { path: '%GAME_DIR%/saves', source: 'heuristic', note: 'Carpeta portable dentro del juego' }
    );
  }

  // Deduplicate by path
  const seen = new Set();
  return suggestions.filter((s) => {
    if (seen.has(s.path)) return false;
    seen.add(s.path);
    return true;
  });
}
