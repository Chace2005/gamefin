package com.gamefin.server

import android.content.ContentValues
import org.json.JSONArray
import org.json.JSONObject
import java.io.File

object LibraryScanner {
    private val romExtMap = mapOf(
        ".nsp" to "Nintendo Switch",
        ".xci" to "Nintendo Switch",
        ".nsz" to "Nintendo Switch",
        ".cia" to "Nintendo 3DS",
        ".3ds" to "Nintendo 3DS",
        ".nds" to "Nintendo DS",
        ".gba" to "Game Boy Advance",
        ".gbc" to "Game Boy Color",
        ".gb" to "Game Boy",
        ".sfc" to "SNES",
        ".smc" to "SNES",
        ".nes" to "NES",
        ".z64" to "Nintendo 64",
        ".n64" to "Nintendo 64",
        ".rvz" to "GameCube / Wii",
        ".wbfs" to "Wii",
        ".chd" to "PlayStation / Retro",
        ".pbp" to "PSP / PS1",
        ".cso" to "PSP",
        ".pkg" to "PlayStation",
        ".vpk" to "PS Vita",
        ".md" to "Sega Genesis",
        ".cue" to "CD-ROM / Retro"
    )

    private val archiveExts = setOf(".zip", ".7z", ".rar", ".tar", ".gz", ".xz")
    private val installerExts = setOf(".exe", ".msi", ".bat", ".sh", ".appimage", ".deb", ".apk")
    private val isoExts = setOf(".iso", ".mdf", ".nrg", ".img", ".bin")
    private val imageExts = setOf(".jpg", ".jpeg", ".png", ".webp")

    private val coverRegex = Regex("^(cover|poster|folder|boxart|banner)\\.(jpg|jpeg|png|webp)$", RegexOption.IGNORE_CASE)
    private val dlcRegex = Regex("\\b(dlcs?|expansions?|season[\\s._-]?pass|bonus|soundtrack|ost)\\b", RegexOption.IGNORE_CASE)
    private val patchRegex = Regex("\\b(patch(?:es)?|updates?|hotfix(?:es)?|fix(?:es)?|crack|v\\d+\\.\\d+)\\b", RegexOption.IGNORE_CASE)
    private val setupRegex = Regex("\\b(setup|install|installer|autorun|repack)\\b", RegexOption.IGNORE_CASE)

    private const val MAX_INDEXED_FILES = 300

    private data class IndexedFile(
        val relPath: String,
        val absPath: String,
        val fileName: String,
        val ext: String,
        val role: String,
        val sizeBytes: Long
    )

    private fun extOf(name: String): String {
        val idx = name.lastIndexOf('.')
        return if (idx > 0) name.substring(idx).lowercase() else ""
    }

    private fun isRecognizedSingleFile(ext: String): Boolean =
        romExtMap.containsKey(ext) || archiveExts.contains(ext) || installerExts.contains(ext) || isoExts.contains(ext)

    private fun classifyRole(relPath: String, fileName: String, ext: String, libraryKind: String): String {
        val combined = "$relPath/$fileName"
        if (dlcRegex.containsMatchIn(combined)) return "dlc"
        if (patchRegex.containsMatchIn(combined) && (installerExts.contains(ext) || archiveExts.contains(ext) || isoExts.contains(ext))) {
            return "patch"
        }
        if (romExtMap.containsKey(ext)) return "rom"
        if (isoExts.contains(ext)) return if (libraryKind == "rom") "rom" else "iso"
        if (installerExts.contains(ext)) {
            return if (setupRegex.containsMatchIn(fileName) || ext == ".msi") "installer" else "main"
        }
        if (archiveExts.contains(ext)) return "archive"
        return "other"
    }

    private fun inferTypeAndPlatform(
        files: List<IndexedFile>,
        libraryKind: String,
        platformHint: String
    ): Pair<String, String> {
        val romFile = files.firstOrNull { romExtMap.containsKey(it.ext) }
        if (libraryKind == "rom" || (romFile != null && files.size <= 4)) {
            val plat = platformHint.ifBlank { romFile?.let { romExtMap[it.ext] } ?: "Retro / ROM" }
            return "rom" to plat
        }
        val type = when {
            files.any { it.role == "iso" } -> "iso"
            files.any { it.role == "installer" } -> "installer"
            files.any { it.role == "main" } -> "portable"
            files.any { it.role == "archive" } -> "archive"
            else -> "portable"
        }
        return type to platformHint.ifBlank { "PC" }
    }

    private fun cleanTitle(rawName: String): String {
        val ext = extOf(rawName)
        var name = if (isRecognizedSingleFile(ext)) rawName.dropLast(ext.length) else rawName
        name = name
            .replace(Regex("\\[[^\\]]*\\]"), " ")
            .replace(Regex("\\((?:USA|EUR|JPN|ESP|PAL|NTSC|GOG|Portable|Repack|v?\\d[\\d.]*)[^)]*\\)", RegexOption.IGNORE_CASE), " ")
            .replace(Regex("[._]+"), " ")
            .replace(Regex("\\b(repack|portable|gog|codex|fitgirl|dodi|elamigos|multilanguage|multi\\d*|x64|x86|win64|setup)\\b", RegexOption.IGNORE_CASE), " ")
            .replace(Regex("\\s+"), " ")
            .trim()
        return name.ifBlank { rawName }
    }

    fun normalizeGenresList(rawGenres: Collection<String>): String {
        val out = LinkedHashSet<String>()
        for (raw in rawGenres) {
            val s = raw.lowercase().trim()
            if (s.isEmpty()) continue
            when {
                s.contains("action") || s.contains("acción") || s.contains("accion") || s.contains("shooter") -> out.add("Acción")
                s.contains("adventure") || s.contains("aventura") -> out.add("Aventura")
                s.contains("sport") || s.contains("deporte") -> out.add("Deportes")
                s.contains("music") || s.contains("música") || s.contains("musica") || s.contains("rhythm") -> out.add("Música")
                s.contains("rpg") || s.contains("role") || s.contains("rol") -> out.add("RPG")
                s.contains("racing") || s.contains("carrera") -> out.add("Carreras")
                s.contains("horror") || s.contains("terror") -> out.add("Terror")
                s.contains("strateg") || s.contains("estrateg") || s.contains("tactics") -> out.add("Estrategia")
                s.contains("fight") || s.contains("lucha") -> out.add("Lucha")
                s.contains("platform") || s.contains("plataforma") -> out.add("Plataformas")
                s.contains("simulat") || s.contains("simulac") -> out.add("Simulación")
                s.contains("indie") -> out.add("Indie")
                s.contains("+18") || s.contains("18+") || s.contains("adult") || s.contains("nsfw") || s.contains("sexual") -> out.add("+18")
            }
        }
        return out.joinToString(", ")
    }

    fun inferGenresFromTitle(title: String): String {
        val t = title.lowercase()
        val tags = LinkedHashSet<String>()
        if (Regex("\\b(sekiro|battlefield|gears|cyberpunk|god of war|gta|grand theft|call of duty|doom|halo|devil may cry|uncharted|batman|spider-?man|assassin|far cry|metal gear|hitman|red dead|tomb raider|max payne|mafia|crysis|wolfenstein|bioshock|borderlands|metro|sniper|titanfall|watch dogs|just cause|sleeping dogs|bayonetta|ninja gaiden|nioh|ghost of tsushima|control|hades|dead cells|katana|hotline miami|armored core|warhammer|helldivers|apex|valorant|counter-?strike|half-?life|portal|quake|unreal|f\\.e\\.a\\.r|prototype|infamous|yakuza|like a dragon)\\b").containsMatchIn(t)) {
            tags.add("Acción")
        }
        if (Regex("\\b(zelda|uncharted|tomb raider|red dead|assassin|god of war|spider-?man|sekiro|hollow knight|ori|metroid|castlevania|horizon|last of us|stray|it takes two|a way out|subnautica|outer wilds|firewatch|life is strange|plague tale|star wars|jedi|hogwarts|indiana jones|minecraft|terraria|no man's sky)\\b").containsMatchIn(t)) {
            tags.add("Aventura")
        }
        if (Regex("\\b(mega man|megaman|mario|sonic|hollow knight|celeste|rayman|crash bandicoot|spyro|kirby|donkey kong|ori |cuphead|metroid|castlevania|shovel knight|blasphemous|littlebigplanet|astro bot|sackboy|super meat boy|limbo|inside|klonoa|banjo|psychonauts|a hat in time)\\b").containsMatchIn(t)) {
            tags.add("Plataformas")
        }
        if (Regex("\\b(fifa|ea sports fc|fc 2[4-9]|pes |efootball|pro evolution|nba|wwe|ufc|tennis|golf|madden|nhl|mlb|rocket league|tony hawk|skate|virtua tennis|top spin|riders republic|steep|nba 2k|football manager|captain tsubasa|mario strikers)\\b").containsMatchIn(t)) {
            tags.add("Deportes")
        }
        if (Regex("\\b(need for speed|nfs|forza|gran turismo|mario kart|f1 |formula 1|dirt |burnout|assetto|wrc|trackmania|wipeout|grid |midnight club|project cars|crew |hot wheels|flatout|wreckfest|split/second|ridge racer|outrun|crazy taxi)\\b").containsMatchIn(t)) {
            tags.add("Carreras")
        }
        if (Regex("\\b(guitar hero|rock band|just dance|osu|beat saber|friday night funkin|rhythm|hatsune miku|taiko|hi-?fi rush|crypt of the necrodancer|patapon|parappa|dj hero|singstar|clone hero|muse dash|trombone champ)\\b").containsMatchIn(t)) {
            tags.add("Música")
        }
        if (Regex("\\b(dragon ball|mortal kombat|street fighter|tekken|smash bros|king of fighters|kof|guilty gear|injustice|soulcalibur|naruto|marvel vs|capcom vs|blazblue|skullgirls|brawlhalla|virtua fighter|dead or alive|samurai shodown|fatal fury|saint seiya|one piece|jump force|budokai|xenoverse|sparking|kakarot)\\b").containsMatchIn(t)) {
            tags.add("Lucha")
            tags.add("Acción")
        }
        if (Regex("\\b(final fantasy|elden ring|dark souls|demon's souls|bloodborne|witcher|skyrim|elder scrolls|fallout|persona|pokemon|pokémon|chrono|diablo|baldur|mass effect|dragon quest|monster hunter|xenoblade|octopath|nier|kingdom hearts|cyberpunk|starfield|divinity|pillars of eternity|pathfinder|dragon age|tales of|shin megami|ys |fire emblem|disgaea|suikoden|undertale|deltarune|sea of stars|chained echoes|lies of p|palworld)\\b").containsMatchIn(t)) {
            tags.add("RPG")
        }
        if (Regex("\\b(resident evil|silent hill|outlast|amnesia|dead space|fatal frame|phasmophobia|fnaf|five nights|alan wake|evil within|little nightmares|alien isolation|left 4 dead|dying light|dead by daylight|visage|layers of fear|soma|until dawn|the quarry|signalis|tormented souls|scorn|fatal|project zero|clock tower|manhunt|condemned)\\b").containsMatchIn(t)) {
            tags.add("Terror")
        }
        if (Regex("\\b(worms|age of empires|age of mythology|civilization|starcraft|warcraft|xcom|total war|command & conquer|red alert|fire emblem|advance wars|plants vs zombies|into the breach|simcity|cities:? skylines|factorio|rimworld|crusader kings|europa universalis|stellaris|hearts of iron|tactics|gears tactics|anno |company of heroes|stronghold|tropico|frostpunk|civilization|desperados|shadow tactics|balatro|slay the spire)\\b").containsMatchIn(t)) {
            tags.add("Estrategia")
        }
        if (Regex("\\b(the sims|sims |euro truck|american truck|flight simulator|farming simulator|stardew valley|animal crossing|harvest moon|story of seasons|planet coaster|planet zoo|two point|powerwash|house flipper|kerbal|rollercoaster|pc building|car mechanic|cooking simulator|goat simulator|truck simulator|football manager)\\b").containsMatchIn(t)) {
            tags.add("Simulación")
        }
        if (Regex("\\b(hollow knight|celeste|stardew|undertale|hades|cuphead|dead cells|balatro|vampire survivors|terraria|subnautica|outer wilds|shovel knight|blasphemous|katana zero|hotline miami|limbo|inside|stray|cult of the lamb|dave the diver|dredge|inscryption|slay the spire|risk of rain)\\b").containsMatchIn(t)) {
            tags.add("Indie")
        }
        if (Regex("\\b(\\+18|18\\+|nsfw|hentai|eroge|adult|lewd|honey select|koikatsu|illusion|summer clover|being a dik|lust|succubus|nekopara|senran kagura)\\b").containsMatchIn(t)) {
            tags.add("+18")
        }
        return tags.joinToString(", ")
    }

    private fun sortIndexedFiles(files: MutableList<IndexedFile>): List<IndexedFile> {
        val roleWeight = mapOf(
            "installer" to 1, "iso" to 2, "rom" to 3, "main" to 4,
            "archive" to 5, "dlc" to 6, "patch" to 7, "other" to 8
        )
        files.sortWith(compareBy<IndexedFile> { roleWeight[it.role] ?: 9 }.thenByDescending { it.sizeBytes })
        return files.take(MAX_INDEXED_FILES)
    }

    private fun walkDir(rootDir: File, libraryKind: String): Triple<Long, List<IndexedFile>, String> {
        var totalSize = 0L
        val files = mutableListOf<IndexedFile>()
        var localCoverPath = ""

        val stack = ArrayDeque<Pair<File, Int>>()
        stack.addLast(rootDir to 0)
        val rootPath = rootDir.absolutePath

        while (stack.isNotEmpty()) {
            val (dir, depth) = stack.removeLast()
            val children = dir.listFiles() ?: continue
            for (child in children) {
                if (child.name.startsWith(".")) continue
                if (child.isDirectory) {
                    if (depth < 6) stack.addLast(child to (depth + 1))
                } else if (child.isFile) {
                    val size = child.length()
                    totalSize += size
                    val relPath = child.absolutePath.removePrefix(rootPath).trimStart('/', '\\').replace('\\', '/')
                    val ext = extOf(child.name)

                    if (localCoverPath.isEmpty() && depth <= 1 && imageExts.contains(ext) && coverRegex.matches(child.name)) {
                        localCoverPath = child.absolutePath
                    }

                    val role = classifyRole(relPath, child.name, ext, libraryKind)
                    if (files.size < MAX_INDEXED_FILES || role != "other") {
                        files.add(IndexedFile(relPath, child.absolutePath, child.name, ext, role, size))
                    }
                }
            }
        }

        return Triple(totalSize, sortIndexedFiles(files), localCoverPath)
    }

    private fun walkSafDir(
        context: android.content.Context,
        rootUriStr: String,
        libraryKind: String
    ): Triple<Long, List<IndexedFile>, String> {
        var totalSize = 0L
        val files = mutableListOf<IndexedFile>()
        var localCoverPath = ""

        // Stack holds (dirUri, relativePrefix, depth)
        val stack = ArrayDeque<Triple<String, String, Int>>()
        stack.addLast(Triple(rootUriStr, "", 0))

        while (stack.isNotEmpty()) {
            val (dirUri, relPrefix, depth) = stack.removeLast()
            val children = StorageHelper.listSafChildren(context, dirUri)
            for (child in children) {
                if (child.name.startsWith(".")) continue
                val relPath = if (relPrefix.isEmpty()) child.name else "$relPrefix/${child.name}"
                if (child.isDir) {
                    if (depth < 6) stack.addLast(Triple(child.uri, relPath, depth + 1))
                } else {
                    totalSize += child.size
                    val ext = extOf(child.name)
                    if (localCoverPath.isEmpty() && depth <= 1 && imageExts.contains(ext) && coverRegex.matches(child.name)) {
                        localCoverPath = child.uri
                    }
                    val role = classifyRole(relPath, child.name, ext, libraryKind)
                    if (files.size < MAX_INDEXED_FILES || role != "other") {
                        files.add(IndexedFile(relPath, child.uri, child.name, ext, role, child.size))
                    }
                }
            }
        }

        return Triple(totalSize, sortIndexedFiles(files), localCoverPath)
    }

    fun scanLibrary(db: GameFinDb, libraryId: Long): JSONObject {
        val lib = db.getLibrary(libraryId) ?: throw IllegalArgumentException("Biblioteca $libraryId no encontrada.")
        val rawLibPath = lib.optString("path", "")
        if (lib.optString("kind") == "external" || rawLibPath == "__external__") {
            return JSONObject().apply {
                put("libraryId", libraryId)
                put("libraryName", lib.optString("name", "Juegos Externos"))
                put("added", 0)
                put("updated", 0)
                put("missing", 0)
                put("total", 0)
            }
        }

        val kind = lib.optString("kind", "mixed")
        val platformHint = lib.optString("platform_hint", "")
        val isDrive = kind == "gdrive" || rawLibPath.startsWith("gdrive://", ignoreCase = true)
        val isSaf = !isDrive && StorageHelper.isContentUri(rawLibPath)

        data class TopCandidate(
            val name: String,
            val absPath: String,
            val entryType: String,
            val totalSize: Long,
            val files: List<IndexedFile>,
            val localCoverPath: String
        )

        val candidates = mutableListOf<TopCandidate>()
        if (isDrive) {
            val listing = DriveSyncManager.listDriveFolder(db, rawLibPath, null)
            for (fl in listing.files) {
                if (fl.name.startsWith(".")) continue
                val ext = extOf(fl.name)
                if (!isRecognizedSingleFile(ext)) continue
                val role = classifyRole(fl.name, fl.name, ext, kind)
                val uri = "gdrive://${fl.id}"
                val single = listOf(IndexedFile(fl.name, uri, fl.name, ext, role, fl.size))
                candidates.add(TopCandidate(fl.name, uri, "file", fl.size, single, ""))
            }
            for (sub in listing.folders) {
                if (sub.name.startsWith(".")) continue
                val subListing = try { DriveSyncManager.listDriveFolder(db, sub.id, null) } catch (_: Exception) { null }
                if (subListing == null) continue
                val idxFiles = mutableListOf<IndexedFile>()
                var totalBytes = 0L
                for (fl in subListing.files) {
                    if (fl.name.startsWith(".")) continue
                    val ext = extOf(fl.name)
                    val role = classifyRole("${sub.name}/${fl.name}", fl.name, ext, kind)
                    totalBytes += fl.size
                    idxFiles.add(IndexedFile(fl.name, "gdrive://${fl.id}", fl.name, ext, role, fl.size))
                }
                if (idxFiles.isEmpty()) continue
                val sorted = sortIndexedFiles(idxFiles)
                candidates.add(TopCandidate(sub.name, "gdrive://${sub.id}", "dir", totalBytes, sorted, ""))
            }
        } else if (isSaf) {
            val safRoot = StorageHelper.getSafInfo(db.appContext, rawLibPath)
            if (safRoot == null || !safRoot.isDir) {
                throw IllegalStateException("El disco USB SAF no está conectado o perdió permiso: $rawLibPath")
            }
            for (child in StorageHelper.listSafChildren(db.appContext, rawLibPath)) {
                if (child.name.startsWith(".")) continue
                if (child.isDir) {
                    val walked = walkSafDir(db.appContext, child.uri, kind)
                    candidates.add(TopCandidate(child.name, child.uri, "dir", walked.first, walked.second, walked.third))
                } else {
                    val ext = extOf(child.name)
                    if (!isRecognizedSingleFile(ext)) continue
                    val role = classifyRole(child.name, child.name, ext, kind)
                    val single = listOf(IndexedFile(child.name, child.uri, child.name, ext, role, child.size))
                    candidates.add(TopCandidate(child.name, child.uri, "file", child.size, single, ""))
                }
            }
        } else {
            val libDir = File(rawLibPath)
            if (!libDir.exists() || !libDir.isDirectory) {
                throw IllegalStateException("La ruta de la biblioteca no existe o no es accesible: ${libDir.absolutePath}")
            }
            val entries = libDir.listFiles() ?: emptyArray()
            for (entry in entries) {
                if (entry.name.startsWith(".")) continue
                if (entry.isDirectory) {
                    val walked = walkDir(entry, kind)
                    candidates.add(TopCandidate(entry.name, entry.absolutePath, "dir", walked.first, walked.second, walked.third))
                } else if (entry.isFile) {
                    val ext = extOf(entry.name)
                    if (!isRecognizedSingleFile(ext)) continue
                    val size = entry.length()
                    val role = classifyRole(entry.name, entry.name, ext, kind)
                    val single = listOf(IndexedFile(entry.name, entry.absolutePath, entry.name, ext, role, size))
                    candidates.add(TopCandidate(entry.name, entry.absolutePath, "file", size, single, ""))
                }
            }
        }

        val seenPaths = mutableSetOf<String>()
        var added = 0
        var updated = 0

        val wdb = db.writableDatabase
        wdb.beginTransaction()
        try {
            for (cand in candidates) {
                val absPath = cand.absPath
                val entryType = cand.entryType
                val totalSize = cand.totalSize
                val files = cand.files
                val localCoverPath = cand.localCoverPath
                val entryName = cand.name

                seenPaths.add(absPath)
                val (gameType, platform) = inferTypeAndPlatform(files, kind, platformHint)

                var existingId: Long? = null
                var existingLocalCover = ""
                var existingSaveHint = ""
                var existingTitle = ""
                var existingGenres = ""
                wdb.rawQuery("SELECT id, local_cover_path, save_path_hint, title, genres FROM games WHERE abs_path = ?", arrayOf(absPath)).use { c ->
                    if (c.moveToFirst()) {
                        existingId = c.getLong(0)
                        existingLocalCover = c.getString(1) ?: ""
                        existingSaveHint = c.getString(2) ?: ""
                        existingTitle = c.getString(3) ?: ""
                        existingGenres = c.getString(4) ?: ""
                    }
                }

                val resolvedTitle = existingTitle.ifBlank { cleanTitle(entryName) }
                val autoGenres = if (existingGenres.isBlank()) inferGenresFromTitle(resolvedTitle) else existingGenres
                val autoSaveHint = if (existingSaveHint.isBlank()) {
                    val probe = JSONObject().apply {
                        put("title", resolvedTitle)
                        put("platform", platform)
                        put("game_type", gameType)
                    }
                    val sugg = SavePathsDb.detectForGame(probe)
                    if (sugg.length() > 0) sugg.getJSONObject(0).optString("path", "") else ""
                } else {
                    existingSaveHint
                }

                val gameId: Long = if (existingId != null) {
                    val cv = ContentValues().apply {
                        put("size_bytes", totalSize)
                        // Never overwrite manually edited game_type, platform, title, or genres on rescan
                        if (existingLocalCover.isBlank() && localCoverPath.isNotBlank()) {
                            put("local_cover_path", localCoverPath)
                        }
                        if (existingSaveHint.isBlank() && autoSaveHint.isNotBlank()) {
                            put("save_path_hint", autoSaveHint)
                        }
                        if (existingGenres.isBlank() && autoGenres.isNotBlank()) {
                            put("genres", autoGenres)
                        }
                        put("is_missing", 0)
                    }
                    wdb.update("games", cv, "id = ?", arrayOf(existingId.toString()))
                    wdb.execSQL("UPDATE games SET updated_at = datetime('now') WHERE id = ?", arrayOf(existingId))
                    updated++
                    existingId!!
                } else {
                    val cv = ContentValues().apply {
                        put("library_id", libraryId)
                        put("title", resolvedTitle)
                        put("rel_path", entryName)
                        put("abs_path", absPath)
                        put("entry_type", entryType)
                        put("game_type", gameType)
                        put("platform", platform)
                        put("size_bytes", totalSize)
                        put("local_cover_path", localCoverPath)
                        if (autoGenres.isNotBlank()) {
                            put("genres", autoGenres)
                        }
                        if (autoSaveHint.isNotBlank()) {
                            put("save_path_hint", autoSaveHint)
                        }
                        put("is_missing", 0)
                    }
                    added++
                    wdb.insertOrThrow("games", null, cv)
                }

                wdb.delete("game_files", "game_id = ?", arrayOf(gameId.toString()))
                for (f in files) {
                    val fcv = ContentValues().apply {
                        put("game_id", gameId)
                        put("rel_path", f.relPath)
                        put("abs_path", f.absPath)
                        put("file_name", f.fileName)
                        put("ext", f.ext)
                        put("role", f.role)
                        put("size_bytes", f.sizeBytes)
                    }
                    wdb.insert("game_files", null, fcv)
                }
            }

            // Preserve missing games that have saves; delete empty ones
            val existingGames = mutableListOf<Pair<Long, String>>()
            wdb.rawQuery("SELECT id, abs_path FROM games WHERE library_id = ?", arrayOf(libraryId.toString())).use { c ->
                while (c.moveToNext()) existingGames.add(c.getLong(0) to c.getString(1))
            }
            var missing = 0
            for ((gid, path) in existingGames) {
                if (!seenPaths.contains(path)) {
                    var saveCount = 0L
                    wdb.rawQuery("SELECT COUNT(*) FROM saves WHERE game_id = ?", arrayOf(gid.toString())).use { c ->
                        if (c.moveToFirst()) saveCount = c.getLong(0)
                    }
                    if (saveCount > 0) {
                        wdb.execSQL("UPDATE games SET is_missing = 1 WHERE id = ?", arrayOf(gid))
                    } else {
                        wdb.delete("games", "id = ?", arrayOf(gid.toString()))
                    }
                    missing++
                }
            }

            wdb.execSQL("UPDATE libraries SET last_scanned_at = datetime('now') WHERE id = ?", arrayOf(libraryId))
            wdb.setTransactionSuccessful()

            return JSONObject().apply {
                put("libraryId", libraryId)
                put("libraryName", lib.getString("name"))
                put("added", added)
                put("updated", updated)
                put("missing", missing)
                put("total", seenPaths.size)
            }
        } finally {
            wdb.endTransaction()
        }
    }

    fun scanAll(db: GameFinDb): JSONArray {
        val libs = db.listLibraries()
        val results = JSONArray()
        for (i in 0 until libs.length()) {
            val id = libs.getJSONObject(i).getLong("id")
            try {
                results.put(scanLibrary(db, id))
            } catch (e: Exception) {
                results.put(JSONObject().apply {
                    put("libraryId", id)
                    put("error", e.message ?: "Error al escanear")
                })
            }
        }
        return results
    }
}
