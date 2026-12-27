import fs from 'node:fs';
import path from 'node:path';
import { getDb } from './db.js';
import { listDriveFolder } from './driveSync.js';
import {
  ARCHIVE_EXTS,
  IMAGE_EXTS,
  INSTALLER_EXTS,
  ISO_EXTS,
  ROM_EXT_MAP,
  classifyFileRole,
  cleanTitle,
  inferGameTypeAndPlatform,
} from './utils/files.js';

const COVER_CANDIDATES = /^(cover|poster|folder|boxart|banner)\.(jpg|jpeg|png|webp)$/i;
const MAX_INDEXED_FILES = 300;

function isRecognizedSingleFile(ext) {
  const lower = ext.toLowerCase();
  return (
    Boolean(ROM_EXT_MAP[lower]) ||
    ARCHIVE_EXTS.has(lower) ||
    INSTALLER_EXTS.has(lower) ||
    ISO_EXTS.has(lower)
  );
}

export function normalizeGenresList(rawGenres = []) {
  const out = new Set();
  for (const raw of rawGenres) {
    const s = String(raw || '').toLowerCase().trim();
    if (!s) continue;
    if (s.includes('action') || s.includes('acción') || s.includes('accion') || s.includes('shooter')) out.add('Acción');
    else if (s.includes('adventure') || s.includes('aventura')) out.add('Aventura');
    else if (s.includes('sport') || s.includes('deporte')) out.add('Deportes');
    else if (s.includes('music') || s.includes('música') || s.includes('musica') || s.includes('rhythm')) out.add('Música');
    else if (s.includes('rpg') || s.includes('role') || s.includes('rol')) out.add('RPG');
    else if (s.includes('racing') || s.includes('carrera')) out.add('Carreras');
    else if (s.includes('horror') || s.includes('terror')) out.add('Terror');
    else if (s.includes('strateg') || s.includes('estrateg') || s.includes('tactics')) out.add('Estrategia');
    else if (s.includes('fight') || s.includes('lucha')) out.add('Lucha');
    else if (s.includes('platform') || s.includes('plataforma')) out.add('Plataformas');
    else if (s.includes('simulat') || s.includes('simulac')) out.add('Simulación');
    else if (s.includes('indie')) out.add('Indie');
    else if (s.includes('+18') || s.includes('18+') || s.includes('adult') || s.includes('nsfw') || s.includes('sexual')) out.add('+18');
  }
  return Array.from(out).join(', ');
}

export function inferGenresFromTitle(title = '') {
  const t = String(title || '').toLowerCase();
  const tags = new Set();
  if (/\b(sekiro|battlefield|gears|cyberpunk|god of war|gta|grand theft|call of duty|doom|halo|devil may cry|uncharted|batman|spider-?man|assassin|far cry|metal gear|hitman|red dead|tomb raider|max payne|mafia|crysis|wolfenstein|bioshock|borderlands|metro|sniper|titanfall|watch dogs|just cause|sleeping dogs|bayonetta|ninja gaiden|nioh|ghost of tsushima|control|hades|dead cells|katana|hotline miami|armored core|warhammer|helldivers|apex|valorant|counter-?strike|half-?life|portal|quake|unreal|prototype|infamous|yakuza|like a dragon)\b/.test(t)) tags.add('Acción');
  if (/\b(zelda|uncharted|tomb raider|red dead|assassin|god of war|spider-?man|sekiro|hollow knight|ori|metroid|castlevania|horizon|last of us|stray|it takes two|a way out|subnautica|outer wilds|firewatch|life is strange|plague tale|star wars|jedi|hogwarts|indiana jones|minecraft|terraria|no man's sky)\b/.test(t)) tags.add('Aventura');
  if (/\b(mega man|megaman|mario|sonic|hollow knight|celeste|rayman|crash bandicoot|spyro|kirby|donkey kong|ori |cuphead|metroid|castlevania|shovel knight|blasphemous|littlebigplanet|astro bot|sackboy|super meat boy|limbo|inside|klonoa|banjo|psychonauts|a hat in time)\b/.test(t)) tags.add('Plataformas');
  if (/\b(fifa|ea sports fc|fc 2[4-9]|pes |efootball|pro evolution|nba|wwe|ufc|tennis|golf|madden|nhl|mlb|rocket league|tony hawk|skate|virtua tennis|top spin|riders republic|steep|nba 2k|football manager|captain tsubasa|mario strikers)\b/.test(t)) tags.add('Deportes');
  if (/\b(need for speed|nfs|forza|gran turismo|mario kart|f1 |formula 1|dirt |burnout|assetto|wrc|trackmania|wipeout|grid |midnight club|project cars|crew |hot wheels|flatout|wreckfest|ridge racer|outrun|crazy taxi)\b/.test(t)) tags.add('Carreras');
  if (/\b(guitar hero|rock band|just dance|osu|beat saber|friday night funkin|rhythm|hatsune miku|taiko|hi-?fi rush|crypt of the necrodancer|patapon|parappa|dj hero|singstar|clone hero|muse dash|trombone champ)\b/.test(t)) tags.add('Música');
  if (/\b(dragon ball|mortal kombat|street fighter|tekken|smash bros|king of fighters|kof|guilty gear|injustice|soulcalibur|naruto|marvel vs|capcom vs|blazblue|skullgirls|brawlhalla|virtua fighter|dead or alive|samurai shodown|fatal fury|saint seiya|one piece|jump force|budokai|xenoverse|sparking|kakarot)\b/.test(t)) { tags.add('Lucha'); tags.add('Acción'); }
  if (/\b(final fantasy|elden ring|dark souls|demon's souls|bloodborne|witcher|skyrim|elder scrolls|fallout|persona|pokemon|pokémon|chrono|diablo|baldur|mass effect|dragon quest|monster hunter|xenoblade|octopath|nier|kingdom hearts|cyberpunk|starfield|divinity|pillars of eternity|pathfinder|dragon age|tales of|shin megami|ys |fire emblem|disgaea|suikoden|undertale|deltarune|sea of stars|chained echoes|lies of p|palworld)\b/.test(t)) tags.add('RPG');
  if (/\b(resident evil|silent hill|outlast|amnesia|dead space|fatal frame|phasmophobia|fnaf|five nights|alan wake|evil within|little nightmares|alien isolation|left 4 dead|dying light|dead by daylight|visage|layers of fear|soma|until dawn|the quarry|signalis|tormented souls|scorn|project zero|clock tower|manhunt|condemned)\b/.test(t)) tags.add('Terror');
  if (/\b(worms|age of empires|age of mythology|civilization|starcraft|warcraft|xcom|total war|command & conquer|red alert|fire emblem|advance wars|plants vs zombies|into the breach|simcity|cities:? skylines|factorio|rimworld|crusader kings|europa universalis|stellaris|hearts of iron|tactics|gears tactics|anno |company of heroes|stronghold|tropico|frostpunk|desperados|shadow tactics|balatro|slay the spire)\b/.test(t)) tags.add('Estrategia');
  if (/\b(the sims|sims |euro truck|american truck|flight simulator|farming simulator|stardew valley|animal crossing|harvest moon|story of seasons|planet coaster|planet zoo|two point|powerwash|house flipper|kerbal|rollercoaster|pc building|car mechanic|cooking simulator|goat simulator|truck simulator|football manager)\b/.test(t)) tags.add('Simulación');
  if (/\b(hollow knight|celeste|stardew|undertale|hades|cuphead|dead cells|balatro|vampire survivors|terraria|subnautica|outer wilds|shovel knight|blasphemous|katana zero|hotline miami|limbo|inside|stray|cult of the lamb|dave the diver|dredge|inscryption|slay the spire|risk of rain)\b/.test(t)) tags.add('Indie');
  if (/\b(\+18|18\+|nsfw|hentai|eroge|adult|lewd|honey select|koikatsu|illusion|summer clover|being a dik|lust|succubus|nekopara|senran kagura)\b/.test(t)) tags.add('+18');
  return Array.from(tags).join(', ');
}

function walkGameDir(rootDir, libraryKind) {
  let totalSize = 0;
  const files = [];
  let localCoverPath = '';

  const stack = [{ dir: rootDir, depth: 0 }];
  while (stack.length > 0) {
    const { dir, depth } = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue;
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (depth < 6) {
          stack.push({ dir: fullPath, depth: depth + 1 });
        }
      } else if (entry.isFile()) {
        let stat;
        try {
          stat = fs.statSync(fullPath);
        } catch {
          continue;
        }
        totalSize += stat.size;

        const relPath = path.relative(rootDir, fullPath).replace(/\\/g, '/');
        const ext = path.extname(entry.name).toLowerCase();

        if (!localCoverPath && depth <= 1 && IMAGE_EXTS.has(ext) && COVER_CANDIDATES.test(entry.name)) {
          localCoverPath = fullPath;
        }

        const role = classifyFileRole(relPath, entry.name, ext, libraryKind);
        // Prioritize indexing meaningful files; keep up to MAX_INDEXED_FILES
        if (files.length < MAX_INDEXED_FILES || role !== 'other') {
          files.push({
            rel_path: relPath,
            abs_path: fullPath,
            file_name: entry.name,
            ext,
            role,
            size_bytes: stat.size,
          });
        }
      }
    }
  }

  // Sort files so installers, ISOs, ROMs, DLCs, patches appear first
  const roleWeight = {
    installer: 1,
    iso: 2,
    rom: 3,
    main: 4,
    archive: 5,
    dlc: 6,
    patch: 7,
    other: 8,
  };
  files.sort((a, b) => (roleWeight[a.role] || 9) - (roleWeight[b.role] || 9) || b.size_bytes - a.size_bytes);

  return {
    totalSize,
    files: files.slice(0, MAX_INDEXED_FILES),
    localCoverPath,
  };
}

export function scanLibrary(libraryId) {
  const db = getDb();
  const library = db.prepare('SELECT * FROM libraries WHERE id = ?').get(libraryId);
  if (!library) {
    throw new Error(`Library ${libraryId} not found`);
  }
  if (library.kind === 'external' || library.path === '__external__') {
    return { libraryId: library.id, libraryName: library.name, added: 0, updated: 0, missing: 0, total: 0 };
  }
  if (library.kind === 'gdrive' || String(library.path || '').startsWith('gdrive://')) {
    return scanDriveLibrary(library.id);
  }

  if (!fs.existsSync(library.path)) {
    throw new Error(`La ruta de la biblioteca no existe en disco: ${library.path}`);
  }

  const entries = fs.readdirSync(library.path, { withFileTypes: true });
  const seenPaths = new Set();
  let added = 0;
  let updated = 0;

  const selectExisting = db.prepare('SELECT id, cover_url, title, genres FROM games WHERE abs_path = ?');
  const insertGame = db.prepare(`
    INSERT INTO games (
      library_id, title, rel_path, abs_path, entry_type, game_type,
      platform, size_bytes, local_cover_path, genres, is_missing, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, datetime('now'))
  `);
  const updateGame = db.prepare(`
    UPDATE games
    SET size_bytes = ?,
        local_cover_path = CASE WHEN local_cover_path IS NULL OR local_cover_path = '' THEN ? ELSE local_cover_path END,
        genres = CASE WHEN genres IS NULL OR genres = '' THEN ? ELSE genres END,
        is_missing = 0, updated_at = datetime('now')
    WHERE id = ?
  `);
  const deleteGameFiles = db.prepare('DELETE FROM game_files WHERE game_id = ?');
  const insertGameFile = db.prepare(`
    INSERT INTO game_files (game_id, rel_path, abs_path, file_name, ext, role, size_bytes)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `);

  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue;
    const absPath = path.join(library.path, entry.name);
    const relPath = entry.name;

    let entryType = 'dir';
    let totalSize = 0;
    let files = [];
    let localCoverPath = '';

    if (entry.isDirectory()) {
      const walked = walkGameDir(absPath, library.kind);
      totalSize = walked.totalSize;
      files = walked.files;
      localCoverPath = walked.localCoverPath;
    } else if (entry.isFile()) {
      const ext = path.extname(entry.name).toLowerCase();
      if (!isRecognizedSingleFile(ext)) continue;
      const stat = fs.statSync(absPath);
      entryType = 'file';
      totalSize = stat.size;
      const role = classifyFileRole(entry.name, entry.name, ext, library.kind);
      files = [
        {
          rel_path: entry.name,
          abs_path: absPath,
          file_name: entry.name,
          ext,
          role,
          size_bytes: stat.size,
        },
      ];
    } else {
      continue;
    }

    seenPaths.add(absPath);
    const { gameType, platform } = inferGameTypeAndPlatform(
      files,
      library.kind,
      library.platform_hint
    );

    const existing = selectExisting.get(absPath);
    let gameId;
    if (existing) {
      gameId = existing.id;
      const autoGenres = existing.genres ? existing.genres : inferGenresFromTitle(existing.title || cleanTitle(entry.name));
      updateGame.run(totalSize, localCoverPath, autoGenres, gameId);
      updated += 1;
    } else {
      const title = cleanTitle(entry.name);
      const autoGenres = inferGenresFromTitle(title);
      const info = insertGame.run(
        library.id,
        title,
        relPath,
        absPath,
        entryType,
        gameType,
        platform,
        totalSize,
        localCoverPath,
        autoGenres
      );
      gameId = Number(info.lastInsertRowid);
      added += 1;
    }

    deleteGameFiles.run(gameId);
    for (const f of files) {
      insertGameFile.run(
        gameId,
        f.rel_path,
        f.abs_path,
        f.file_name,
        f.ext,
        f.role,
        f.size_bytes
      );
    }
  }

  // Mark missing games instead of deleting them if they have saves; remove if empty & no saves
  const existingGames = db
    .prepare('SELECT id, abs_path FROM games WHERE library_id = ?')
    .all(library.id);
  let missing = 0;

  for (const g of existingGames) {
    if (!seenPaths.has(g.abs_path)) {
      const saveCount = db
        .prepare('SELECT COUNT(*) as c FROM saves WHERE game_id = ?')
        .get(g.id).c;
      if (saveCount > 0) {
        db.prepare('UPDATE games SET is_missing = 1 WHERE id = ?').run(g.id);
      } else {
        db.prepare('DELETE FROM games WHERE id = ?').run(g.id);
      }
      missing += 1;
    }
  }

  db.prepare("UPDATE libraries SET last_scanned_at = datetime('now') WHERE id = ?").run(
    library.id
  );

  return {
    libraryId: library.id,
    libraryName: library.name,
    added,
    updated,
    missing,
    total: seenPaths.size,
  };
}

export async function scanDriveLibrary(libraryId) {
  const db = getDb();
  const library = db.prepare('SELECT * FROM libraries WHERE id = ?').get(libraryId);
  if (!library) throw new Error(`Library ${libraryId} not found`);

  const listing = await listDriveFolder(db, library.path, null);
  const seenPaths = new Set();
  let added = 0;
  let updated = 0;

  const selectExisting = db.prepare('SELECT id, title, genres FROM games WHERE abs_path = ?');
  const insertGame = db.prepare(`
    INSERT INTO games (
      library_id, title, rel_path, abs_path, entry_type, game_type,
      platform, size_bytes, local_cover_path, genres, is_missing, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, '', ?, 0, datetime('now'))
  `);
  const updateGame = db.prepare(`
    UPDATE games
    SET size_bytes = ?,
        genres = CASE WHEN genres IS NULL OR genres = '' THEN ? ELSE genres END,
        is_missing = 0, updated_at = datetime('now')
    WHERE id = ?
  `);
  const deleteGameFiles = db.prepare('DELETE FROM game_files WHERE game_id = ?');
  const insertGameFile = db.prepare(`
    INSERT INTO game_files (game_id, rel_path, abs_path, file_name, ext, role, size_bytes)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `);

  const candidates = [];
  for (const fl of listing.files || []) {
    if (!fl.name || fl.name.startsWith('.')) continue;
    const ext = path.extname(fl.name).toLowerCase();
    if (!isRecognizedSingleFile(ext)) continue;
    const role = classifyFileRole(fl.name, fl.name, ext, library.kind);
    const uri = `gdrive://${fl.id}`;
    candidates.push({
      name: fl.name,
      absPath: uri,
      entryType: 'file',
      totalSize: Number(fl.size || 0),
      files: [{ rel_path: fl.name, abs_path: uri, file_name: fl.name, ext, role, size_bytes: Number(fl.size || 0) }],
    });
  }
  for (const sub of listing.folders || []) {
    if (!sub.name || sub.name.startsWith('.')) continue;
    let subListing = null;
    try {
      subListing = await listDriveFolder(db, sub.id, null);
    } catch {}
    if (!subListing) continue;
    const files = [];
    let totalSize = 0;
    for (const fl of subListing.files || []) {
      if (!fl.name || fl.name.startsWith('.')) continue;
      const ext = path.extname(fl.name).toLowerCase();
      const role = classifyFileRole(`${sub.name}/${fl.name}`, fl.name, ext, library.kind);
      const sz = Number(fl.size || 0);
      totalSize += sz;
      files.push({ rel_path: fl.name, abs_path: `gdrive://${fl.id}`, file_name: fl.name, ext, role, size_bytes: sz });
    }
    if (files.length === 0) continue;
    candidates.push({ name: sub.name, absPath: `gdrive://${sub.id}`, entryType: 'dir', totalSize, files });
  }

  for (const cand of candidates) {
    seenPaths.add(cand.absPath);
    const { gameType, platform } = inferGameTypeAndPlatform(cand.files, library.kind, library.platform_hint);
    const existing = selectExisting.get(cand.absPath);
    let gameId;
    if (existing) {
      const autoGenres = existing.genres ? existing.genres : inferGenresFromTitle(existing.title || cleanTitle(cand.name));
      updateGame.run(cand.totalSize, autoGenres, existing.id);
      gameId = existing.id;
      updated += 1;
    } else {
      const title = cleanTitle(cand.name);
      const autoGenres = inferGenresFromTitle(title);
      const info = insertGame.run(
        library.id,
        title,
        cand.name,
        cand.absPath,
        cand.entryType,
        gameType,
        platform,
        cand.totalSize,
        autoGenres
      );
      gameId = Number(info.lastInsertRowid);
      added += 1;
    }
    deleteGameFiles.run(gameId);
    for (const f of cand.files) {
      insertGameFile.run(gameId, f.rel_path, f.abs_path, f.file_name, f.ext, f.role, f.size_bytes);
    }
  }

  const existingGames = db.prepare('SELECT id, abs_path FROM games WHERE library_id = ?').all(library.id);
  let missing = 0;
  for (const g of existingGames) {
    if (!seenPaths.has(g.abs_path)) {
      const saveCount = db.prepare('SELECT COUNT(*) as c FROM saves WHERE game_id = ?').get(g.id).c;
      if (saveCount > 0) db.prepare('UPDATE games SET is_missing = 1 WHERE id = ?').run(g.id);
      else db.prepare('DELETE FROM games WHERE id = ?').run(g.id);
      missing += 1;
    }
  }

  db.prepare("UPDATE libraries SET last_scanned_at = datetime('now') WHERE id = ?").run(library.id);
  return { libraryId: library.id, libraryName: library.name, added, updated, missing, total: seenPaths.size };
}

export async function scanAllLibraries() {
  const db = getDb();
  const libraries = db.prepare('SELECT id FROM libraries').all();
  const results = [];
  for (const lib of libraries) {
    try {
      results.push(await scanLibrary(lib.id));
    } catch (err) {
      results.push({ libraryId: lib.id, error: err.message });
    }
  }
  return results;
}
