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
                wdb.rawQuery("SELECT id, local_cover_path, save_path_hint, title FROM games WHERE abs_path = ?", arrayOf(absPath)).use { c ->
                    if (c.moveToFirst()) {
                        existingId = c.getLong(0)
                        existingLocalCover = c.getString(1) ?: ""
                        existingSaveHint = c.getString(2) ?: ""
                        existingTitle = c.getString(3) ?: ""
                    }
                }

                val resolvedTitle = existingTitle.ifBlank { cleanTitle(entryName) }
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
                        put("game_type", gameType)
                        if (existingLocalCover.isBlank() && localCoverPath.isNotBlank()) {
                            put("local_cover_path", localCoverPath)
                        }
                        if (existingSaveHint.isBlank() && autoSaveHint.isNotBlank()) {
                            put("save_path_hint", autoSaveHint)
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
