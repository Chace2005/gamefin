package com.gamefin.server

import android.content.ContentValues
import android.content.Context
import android.database.Cursor
import android.database.sqlite.SQLiteDatabase
import android.database.sqlite.SQLiteOpenHelper
import org.json.JSONArray
import org.json.JSONObject
import java.io.File

class GameFinDb(context: Context) : SQLiteOpenHelper(
    context,
    File(context.filesDir, "gamefin.db").absolutePath,
    null,
    6
) {
    val appContext: Context = context.applicationContext
    override fun onConfigure(db: SQLiteDatabase) {
        super.onConfigure(db)
        db.setForeignKeyConstraintsEnabled(true)
        db.enableWriteAheadLogging()
    }

    override fun onOpen(db: SQLiteDatabase) {
        super.onOpen(db)
        runCatching {
            db.rawQuery("SELECT id FROM users WHERE is_admin = 1 ORDER BY id ASC LIMIT 1", null).use { c ->
                if (c.moveToFirst()) {
                    claimLegacyDataOnDb(db, c.getLong(0))
                }
            }
        }
    }

    override fun onCreate(db: SQLiteDatabase) {
        db.execSQL(
            """
            CREATE TABLE IF NOT EXISTS libraries (
              id INTEGER PRIMARY KEY AUTOINCREMENT,
              name TEXT NOT NULL,
              path TEXT NOT NULL UNIQUE,
              kind TEXT NOT NULL DEFAULT 'mixed',
              platform_hint TEXT DEFAULT '',
              created_at TEXT NOT NULL DEFAULT (datetime('now')),
              last_scanned_at TEXT
            )
            """.trimIndent()
        )
        db.execSQL(
            """
            CREATE TABLE IF NOT EXISTS games (
              id INTEGER PRIMARY KEY AUTOINCREMENT,
              library_id INTEGER NOT NULL REFERENCES libraries(id) ON DELETE CASCADE,
              title TEXT NOT NULL,
              rel_path TEXT NOT NULL,
              abs_path TEXT NOT NULL UNIQUE,
              entry_type TEXT NOT NULL DEFAULT 'dir',
              game_type TEXT NOT NULL DEFAULT 'portable',
              platform TEXT NOT NULL DEFAULT 'PC',
              size_bytes INTEGER NOT NULL DEFAULT 0,
              cover_url TEXT DEFAULT '',
              backdrop_url TEXT DEFAULT '',
              local_cover_path TEXT DEFAULT '',
              description TEXT DEFAULT '',
              release_year INTEGER,
              genres TEXT DEFAULT '',
              save_path_hint TEXT DEFAULT '',
              notes TEXT DEFAULT '',
              favorite INTEGER NOT NULL DEFAULT 0,
              is_missing INTEGER NOT NULL DEFAULT 0,
              created_at TEXT NOT NULL DEFAULT (datetime('now')),
              updated_at TEXT NOT NULL DEFAULT (datetime('now'))
            )
            """.trimIndent()
        )
        db.execSQL(
            """
            CREATE TABLE IF NOT EXISTS game_files (
              id INTEGER PRIMARY KEY AUTOINCREMENT,
              game_id INTEGER NOT NULL REFERENCES games(id) ON DELETE CASCADE,
              rel_path TEXT NOT NULL,
              abs_path TEXT NOT NULL,
              file_name TEXT NOT NULL,
              ext TEXT NOT NULL DEFAULT '',
              role TEXT NOT NULL DEFAULT 'other',
              size_bytes INTEGER NOT NULL DEFAULT 0
            )
            """.trimIndent()
        )
        db.execSQL(
            """
            CREATE TABLE IF NOT EXISTS users (
              id INTEGER PRIMARY KEY AUTOINCREMENT,
              name TEXT NOT NULL UNIQUE,
              pin_hash TEXT NOT NULL DEFAULT '',
              avatar_color TEXT NOT NULL DEFAULT '#00a4dc',
              is_admin INTEGER NOT NULL DEFAULT 0,
              created_at TEXT NOT NULL DEFAULT (datetime('now'))
            )
            """.trimIndent()
        )
        db.execSQL(
            """
            CREATE TABLE IF NOT EXISTS user_favorites (
              user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
              game_id INTEGER NOT NULL REFERENCES games(id) ON DELETE CASCADE,
              PRIMARY KEY (user_id, game_id)
            )
            """.trimIndent()
        )
        db.execSQL(
            """
            CREATE TABLE IF NOT EXISTS saves (
              id INTEGER PRIMARY KEY AUTOINCREMENT,
              game_id INTEGER NOT NULL REFERENCES games(id) ON DELETE CASCADE,
              user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
              slot_name TEXT NOT NULL DEFAULT 'Principal',
              device_name TEXT NOT NULL DEFAULT 'Web',
              file_name TEXT NOT NULL,
              stored_path TEXT NOT NULL,
              size_bytes INTEGER NOT NULL DEFAULT 0,
              sha256 TEXT DEFAULT '',
              notes TEXT DEFAULT '',
              drive_file_id TEXT DEFAULT '',
              drive_url TEXT DEFAULT '',
              created_at TEXT NOT NULL DEFAULT (datetime('now'))
            )
            """.trimIndent()
        )
        db.execSQL(
            """
            CREATE TABLE IF NOT EXISTS settings (
              key TEXT PRIMARY KEY,
              value TEXT NOT NULL DEFAULT ''
            )
            """.trimIndent()
        )
        db.execSQL(
            """
            CREATE TABLE IF NOT EXISTS remote_queue (
              id INTEGER PRIMARY KEY AUTOINCREMENT,
              game_id INTEGER NOT NULL REFERENCES games(id) ON DELETE CASCADE,
              target_device TEXT NOT NULL DEFAULT '*',
              action TEXT NOT NULL DEFAULT 'install',
              status TEXT NOT NULL DEFAULT 'pending',
              created_at TEXT NOT NULL DEFAULT (datetime('now')),
              updated_at TEXT NOT NULL DEFAULT (datetime('now'))
            )
            """.trimIndent()
        )
        db.execSQL("CREATE INDEX IF NOT EXISTS idx_games_library ON games(library_id)")
        db.execSQL("CREATE INDEX IF NOT EXISTS idx_game_files_game ON game_files(game_id)")
        db.execSQL("CREATE INDEX IF NOT EXISTS idx_saves_game ON saves(game_id)")
        db.execSQL("CREATE INDEX IF NOT EXISTS idx_remote_queue_status ON remote_queue(status)")
        runCatching { db.execSQL("ALTER TABLE games ADD COLUMN playtime_seconds INTEGER NOT NULL DEFAULT 0") }
        runCatching { db.execSQL("ALTER TABLE games ADD COLUMN last_played_at TEXT DEFAULT ''") }
        runCatching { db.execSQL("ALTER TABLE games ADD COLUMN collection_tag TEXT DEFAULT ''") }
        runCatching { db.execSQL("ALTER TABLE games ADD COLUMN sha256 TEXT DEFAULT ''") }
        runCatching { db.execSQL("ALTER TABLE games ADD COLUMN owner_user_id INTEGER REFERENCES users(id) ON DELETE CASCADE") }
        runCatching { db.execSQL("ALTER TABLE games ADD COLUMN is_hidden INTEGER NOT NULL DEFAULT 0") }
    }

    override fun onUpgrade(db: SQLiteDatabase, oldVersion: Int, newVersion: Int) {
        if (oldVersion < 2) {
            runCatching { db.execSQL("ALTER TABLE saves ADD COLUMN drive_file_id TEXT DEFAULT ''") }
            runCatching { db.execSQL("ALTER TABLE saves ADD COLUMN drive_url TEXT DEFAULT ''") }
        }
        if (oldVersion < 3) {
            runCatching {
                db.execSQL(
                    """
                    CREATE TABLE IF NOT EXISTS users (
                      id INTEGER PRIMARY KEY AUTOINCREMENT,
                      name TEXT NOT NULL UNIQUE,
                      pin_hash TEXT NOT NULL DEFAULT '',
                      avatar_color TEXT NOT NULL DEFAULT '#00a4dc',
                      is_admin INTEGER NOT NULL DEFAULT 0,
                      created_at TEXT NOT NULL DEFAULT (datetime('now'))
                    )
                    """.trimIndent()
                )
            }
            runCatching {
                db.execSQL(
                    """
                    CREATE TABLE IF NOT EXISTS user_favorites (
                      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                      game_id INTEGER NOT NULL REFERENCES games(id) ON DELETE CASCADE,
                      PRIMARY KEY (user_id, game_id)
                    )
                    """.trimIndent()
                )
            }
            runCatching { db.execSQL("ALTER TABLE saves ADD COLUMN user_id INTEGER REFERENCES users(id) ON DELETE SET NULL") }
        }
        if (oldVersion < 4) {
            runCatching { db.execSQL("ALTER TABLE games ADD COLUMN playtime_seconds INTEGER NOT NULL DEFAULT 0") }
            runCatching { db.execSQL("ALTER TABLE games ADD COLUMN last_played_at TEXT DEFAULT ''") }
            runCatching { db.execSQL("ALTER TABLE games ADD COLUMN collection_tag TEXT DEFAULT ''") }
            runCatching { db.execSQL("ALTER TABLE games ADD COLUMN sha256 TEXT DEFAULT ''") }
            runCatching {
                db.execSQL(
                    """
                    CREATE TABLE IF NOT EXISTS remote_queue (
                      id INTEGER PRIMARY KEY AUTOINCREMENT,
                      game_id INTEGER NOT NULL REFERENCES games(id) ON DELETE CASCADE,
                      target_device TEXT NOT NULL DEFAULT '*',
                      action TEXT NOT NULL DEFAULT 'install',
                      status TEXT NOT NULL DEFAULT 'pending',
                      created_at TEXT NOT NULL DEFAULT (datetime('now')),
                      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
                    )
                    """.trimIndent()
                )
            }
            runCatching { db.execSQL("CREATE INDEX IF NOT EXISTS idx_remote_queue_status ON remote_queue(status)") }
        }
        if (oldVersion < 5) {
            runCatching { db.execSQL("ALTER TABLE games ADD COLUMN owner_user_id INTEGER REFERENCES users(id) ON DELETE CASCADE") }
        }
        if (oldVersion < 6) {
            runCatching { db.execSQL("ALTER TABLE games ADD COLUMN is_hidden INTEGER NOT NULL DEFAULT 0") }
        }
    }

    private fun claimLegacyDataOnDb(db: SQLiteDatabase, adminUserId: Long) {
        if (adminUserId <= 0L) return
        // Assign all legacy saves (user_id IS NULL) strictly to the admin profile
        runCatching {
            db.execSQL("UPDATE saves SET user_id = ? WHERE user_id IS NULL", arrayOf(adminUserId))
        }
        // Assign all legacy external games (owner_user_id IS NULL) strictly to the admin profile
        runCatching {
            db.execSQL("UPDATE games SET owner_user_id = ? WHERE game_type = 'external' AND owner_user_id IS NULL", arrayOf(adminUserId))
        }
        // Migrate existing global Drive settings into admin's per-user namespace once
        val migratedKey = "u_${adminUserId}_drive_migrated"
        val alreadyMigrated = db.rawQuery("SELECT value FROM settings WHERE key = ?", arrayOf(migratedKey)).use { c ->
            c.moveToFirst() && c.getString(0) == "1"
        }
        if (!alreadyMigrated) {
            val driveKeys = listOf(
                "drive_enabled",
                "drive_prefer_restore",
                "drive_bridge_url",
                "drive_bridge_secret",
                "drive_oauth_token",
                "drive_folder_id"
            )
            for (k in driveKeys) {
                val globalVal = db.rawQuery("SELECT value FROM settings WHERE key = ?", arrayOf(k)).use { c ->
                    if (c.moveToFirst()) c.getString(0) else null
                }
                if (globalVal != null) {
                    val cv = ContentValues().apply {
                        put("key", "u_${adminUserId}_$k")
                        put("value", globalVal)
                    }
                    db.insertWithOnConflict("settings", null, cv, SQLiteDatabase.CONFLICT_IGNORE)
                }
            }
            val flagCv = ContentValues().apply {
                put("key", migratedKey)
                put("value", "1")
            }
            db.insertWithOnConflict("settings", null, flagCv, SQLiteDatabase.CONFLICT_REPLACE)
        }
    }

    fun isAdminUser(userId: Long?): Boolean {
        if (userId == null || userId <= 0L) return false
        readableDatabase.rawQuery("SELECT is_admin FROM users WHERE id = ?", arrayOf(userId.toString())).use { c ->
            return c.moveToFirst() && c.getInt(0) == 1
        }
    }

    fun getSetting(key: String, fallback: String = ""): String {
        readableDatabase.rawQuery("SELECT value FROM settings WHERE key = ?", arrayOf(key)).use { c ->
            return if (c.moveToFirst()) c.getString(0) else fallback
        }
    }

    fun setSetting(key: String, value: String) {
        val cv = ContentValues().apply {
            put("key", key)
            put("value", value)
        }
        writableDatabase.insertWithOnConflict("settings", null, cv, SQLiteDatabase.CONFLICT_REPLACE)
    }

    fun getUserSetting(userId: Long?, key: String, fallback: String = ""): String {
        if (userId == null || userId <= 0L) return getSetting(key, fallback)
        val scopedKey = "u_${userId}_$key"
        readableDatabase.rawQuery("SELECT value FROM settings WHERE key = ?", arrayOf(scopedKey)).use { c ->
            if (c.moveToFirst()) return c.getString(0)
        }
        // Only the admin profile may inherit legacy global Drive settings; non-admin profiles stay isolated
        return if (isAdminUser(userId)) getSetting(key, fallback) else fallback
    }

    fun setUserSetting(userId: Long?, key: String, value: String) {
        if (userId == null || userId <= 0L) {
            setSetting(key, value)
            return
        }
        setSetting("u_${userId}_$key", value)
    }

    fun listLibraries(): JSONArray {
        val arr = JSONArray()
        readableDatabase.rawQuery(
            """
            SELECT l.*,
                   COUNT(DISTINCT g.id) AS game_count,
                   COALESCE(SUM(g.size_bytes), 0) AS total_size_bytes
            FROM libraries l
            LEFT JOIN games g ON g.library_id = l.id AND g.is_missing = 0
            GROUP BY l.id
            ORDER BY l.name ASC
            """.trimIndent(),
            null
        ).use { c ->
            while (c.moveToNext()) arr.put(cursorToJson(c))
        }
        return arr
    }

    fun getLibrary(id: Long): JSONObject? {
        readableDatabase.rawQuery("SELECT * FROM libraries WHERE id = ?", arrayOf(id.toString())).use { c ->
            return if (c.moveToFirst()) cursorToJson(c) else null
        }
    }

    fun insertLibrary(name: String, path: String, kind: String, platformHint: String): Long {
        val cv = ContentValues().apply {
            put("name", name)
            put("path", path)
            put("kind", kind)
            put("platform_hint", platformHint)
        }
        return writableDatabase.insertOrThrow("libraries", null, cv)
    }

    fun renameLibrary(id: Long, newName: String): JSONObject? {
        val clean = newName.trim()
        if (clean.isEmpty()) return null
        val cv = ContentValues().apply { put("name", clean) }
        val changed = writableDatabase.update("libraries", cv, "id = ?", arrayOf(id.toString()))
        return if (changed > 0) getLibrary(id) else null
    }

    fun deleteLibrary(id: Long): Int =
        writableDatabase.delete("libraries", "id = ?", arrayOf(id.toString()))

    fun hasAnyUsers(): Boolean {
        readableDatabase.rawQuery("SELECT COUNT(*) FROM users", null).use { c ->
            return c.moveToFirst() && c.getLong(0) > 0L
        }
    }

    fun getStats(userId: Long? = null): JSONObject {
        val db = readableDatabase
        val usersExist = hasAnyUsers()
        var gamesCount = 0L
        var gamesSize = 0L
        val gameSql = if (userId != null) {
            "SELECT COUNT(*), COALESCE(SUM(size_bytes), 0) FROM games WHERE is_missing = 0 AND (game_type != 'external' OR owner_user_id = ?)"
        } else {
            "SELECT COUNT(*), COALESCE(SUM(size_bytes), 0) FROM games WHERE is_missing = 0"
        }
        val gameArgs = if (userId != null) arrayOf(userId.toString()) else null
        db.rawQuery(gameSql, gameArgs).use { c ->
            if (c.moveToFirst()) {
                gamesCount = c.getLong(0)
                gamesSize = c.getLong(1)
            }
        }
        var libCount = 0L
        db.rawQuery("SELECT COUNT(*) FROM libraries", null).use { c ->
            if (c.moveToFirst()) libCount = c.getLong(0)
        }
        var savesCount = 0L
        var savesSize = 0L
        if (userId != null) {
            db.rawQuery(
                "SELECT COUNT(*), COALESCE(SUM(size_bytes), 0) FROM saves WHERE user_id = ?",
                arrayOf(userId.toString())
            ).use { c ->
                if (c.moveToFirst()) {
                    savesCount = c.getLong(0)
                    savesSize = c.getLong(1)
                }
            }
        } else if (!usersExist) {
            db.rawQuery("SELECT COUNT(*), COALESCE(SUM(size_bytes), 0) FROM saves", null).use { c ->
                if (c.moveToFirst()) {
                    savesCount = c.getLong(0)
                    savesSize = c.getLong(1)
                }
            }
        }
        val byType = JSONArray()
        db.rawQuery(
            "SELECT game_type, COUNT(*) as count FROM games WHERE is_missing = 0 GROUP BY game_type",
            null
        ).use { c ->
            while (c.moveToNext()) byType.put(cursorToJson(c))
        }
        return JSONObject().apply {
            put("games_count", gamesCount)
            put("games_size_bytes", gamesSize)
            put("libraries_count", libCount)
            put("saves_count", savesCount)
            put("saves_size_bytes", savesSize)
            put("by_type", byType)
        }
    }

    fun listGames(
        q: String?,
        libraryId: Long?,
        gameType: String?,
        platform: String?,
        favorite: Boolean,
        sort: String?,
        userId: Long? = null
    ): JSONArray {
        val conds = mutableListOf<String>()
        val args = mutableListOf<String>()

        if (!q.isNullOrBlank()) {
            conds.add("(g.title LIKE ? OR g.platform LIKE ? OR g.genres LIKE ? OR g.notes LIKE ?)")
            val like = "%${q.trim()}%"
            args.addAll(listOf(like, like, like, like))
        }
        if (libraryId != null) {
            conds.add("g.library_id = ?")
            args.add(libraryId.toString())
        }
        if (!gameType.isNullOrBlank()) {
            conds.add("g.game_type = ?")
            args.add(gameType)
        }
        if (!platform.isNullOrBlank()) {
            conds.add("g.platform = ?")
            args.add(platform)
        }
        if (favorite) {
            if (userId != null) {
                conds.add("EXISTS (SELECT 1 FROM user_favorites uf WHERE uf.user_id = ? AND uf.game_id = g.id)")
                args.add(userId.toString())
            } else {
                conds.add("g.favorite = 1")
            }
        }

        if (userId != null) {
            conds.add("(g.game_type != 'external' OR g.owner_user_id = ?)")
            args.add(userId.toString())
        }
        val canSeeHidden = !hasAnyUsers() || isAdminUser(userId)
        if (!canSeeHidden) {
            conds.add("COALESCE(g.is_hidden, 0) = 0")
        }

        val where = if (conds.isNotEmpty()) "WHERE ${conds.joinToString(" AND ")}" else ""
        val orderBy = when (sort) {
            "recent" -> "g.created_at DESC"
            "size" -> "g.size_bytes DESC"
            "updated" -> "g.updated_at DESC"
            else -> "g.title COLLATE NOCASE ASC"
        }

        val favSelect = if (userId != null) {
            "EXISTS (SELECT 1 FROM user_favorites uf WHERE uf.user_id = $userId AND uf.game_id = g.id) AS favorite"
        } else {
            "g.favorite"
        }
        val saveCountByTitle = mutableMapOf<String, Int>()
        val saveCountById = mutableMapOf<Long, Int>()
        if (userId != null || !hasAnyUsers()) {
            val scSql = if (userId != null) {
                "SELECT g.id, g.title, COUNT(s.id) FROM saves s JOIN games g ON g.id = s.game_id WHERE s.user_id = ? GROUP BY s.game_id"
            } else {
                "SELECT g.id, g.title, COUNT(s.id) FROM saves s JOIN games g ON g.id = s.game_id GROUP BY s.game_id"
            }
            val scArgs = if (userId != null) arrayOf(userId.toString()) else emptyArray()
            readableDatabase.rawQuery(scSql, scArgs).use { c ->
                while (c.moveToNext()) {
                    val gid = c.getLong(0)
                    val cnt = c.getInt(2)
                    saveCountById[gid] = (saveCountById[gid] ?: 0) + cnt
                    val norm = normalizeSaveTitle(c.getString(1))
                    if (norm.isNotEmpty()) saveCountByTitle[norm] = (saveCountByTitle[norm] ?: 0) + cnt
                }
            }
        }

        val arr = JSONArray()
        readableDatabase.rawQuery(
            """
            SELECT g.*,
                   $favSelect,
                   l.name AS library_name,
                   (SELECT COUNT(*) FROM game_files gf WHERE gf.game_id = g.id AND gf.role IN ('dlc', 'patch')) AS dlc_count
            FROM games g
            JOIN libraries l ON l.id = g.library_id
            $where
            ORDER BY $orderBy
            """.trimIndent(),
            args.toTypedArray()
        ).use { c ->
            while (c.moveToNext()) {
                val obj = cursorToJson(c)
                val norm = normalizeSaveTitle(obj.optString("title", ""))
                val cnt = if (norm.isNotEmpty()) (saveCountByTitle[norm] ?: 0) else (saveCountById[obj.optLong("id", 0L)] ?: 0)
                obj.put("save_count", cnt)
                arr.put(enrichGame(obj))
            }
        }
        return arr
    }

    fun getGameDetail(id: Long, userId: Long? = null): JSONObject? {
        val game = readableDatabase.rawQuery(
            """
            SELECT g.*, l.name AS library_name, l.path AS library_path
            FROM games g
            JOIN libraries l ON l.id = g.library_id
            WHERE g.id = ?
            """.trimIndent(),
            arrayOf(id.toString())
        ).use { c ->
            if (c.moveToFirst()) cursorToJson(c) else null
        } ?: return null

        if (userId != null) {
            var isFav = 0
            readableDatabase.rawQuery(
                "SELECT 1 FROM user_favorites WHERE user_id = ? AND game_id = ?",
                arrayOf(userId.toString(), id.toString())
            ).use { c -> if (c.moveToFirst()) isFav = 1 }
            game.put("favorite", isFav)
        }

        val files = JSONArray()
        readableDatabase.rawQuery(
            "SELECT * FROM game_files WHERE game_id = ? ORDER BY id ASC",
            arrayOf(id.toString())
        ).use { c ->
            while (c.moveToNext()) files.put(cursorToJson(c))
        }

        val saves = listGameSaves(id, userId)

        return JSONObject().apply {
            put("game", enrichGame(game))
            put("files", files)
            put("saves", saves)
        }
    }

    fun getGameRow(id: Long): JSONObject? {
        readableDatabase.rawQuery("SELECT * FROM games WHERE id = ?", arrayOf(id.toString())).use { c ->
            return if (c.moveToFirst()) enrichGame(cursorToJson(c)) else null
        }
    }

    fun updateGame(id: Long, body: JSONObject, userId: Long? = null): JSONObject? {
        if (userId != null && body.has("favorite")) {
            val isFav = body.optBoolean("favorite", false) || body.optInt("favorite", 0) == 1
            if (isFav) {
                writableDatabase.execSQL(
                    "INSERT OR IGNORE INTO user_favorites (user_id, game_id) VALUES (?, ?)",
                    arrayOf(userId, id)
                )
            } else {
                writableDatabase.delete(
                    "user_favorites",
                    "user_id = ? AND game_id = ?",
                    arrayOf(userId.toString(), id.toString())
                )
            }
        }

        val allowed = listOf(
            "title", "game_type", "platform", "cover_url", "backdrop_url",
            "description", "release_year", "genres", "save_path_hint", "notes", "favorite",
            "collection_tag", "is_hidden"
        )
        val canEditHidden = !hasAnyUsers() || isAdminUser(userId)
        val cv = ContentValues()
        for (key in allowed) {
            if (key == "favorite" && userId != null) continue
            if (key == "is_hidden" && !canEditHidden) continue
            if (!body.has(key)) continue
            when (key) {
                "favorite", "is_hidden" -> cv.put(key, if (body.optBoolean(key, false) || body.optInt(key, 0) == 1) 1 else 0)
                "release_year" -> {
                    val v = body.optString(key, "").trim()
                    if (v.isEmpty() || body.isNull(key)) cv.putNull(key)
                    else cv.put(key, v.toIntOrNull())
                }
                else -> cv.put(key, body.optString(key, ""))
            }
        }
        if (cv.size() > 0) {
            writableDatabase.update("games", cv, "id = ?", arrayOf(id.toString()))
            writableDatabase.execSQL(
                "UPDATE games SET updated_at = datetime('now') WHERE id = ?",
                arrayOf(id)
            )
        }
        val row = getGameRow(id) ?: return null
        if (userId != null) {
            var isFav = false
            readableDatabase.rawQuery(
                "SELECT 1 FROM user_favorites WHERE user_id = ? AND game_id = ?",
                arrayOf(userId.toString(), id.toString())
            ).use { c -> if (c.moveToFirst()) isFav = true }
            row.put("favorite", isFav)
        }
        return row
    }

    fun getGameFile(fileId: Long): JSONObject? {
        readableDatabase.rawQuery("SELECT * FROM game_files WHERE id = ?", arrayOf(fileId.toString())).use { c ->
            return if (c.moveToFirst()) cursorToJson(c) else null
        }
    }

    fun createExternalGame(body: JSONObject, ownerUserId: Long? = null): JSONObject {
        val title = body.optString("title", "").trim()
        val platform = body.optString("platform", "PC").trim().ifBlank { "PC" }
        var extLibId: Long? = null
        readableDatabase.rawQuery("SELECT id FROM libraries WHERE path = '__external__'", null).use { c ->
            if (c.moveToFirst()) extLibId = c.getLong(0)
        }
        if (extLibId == null) {
            extLibId = insertLibrary("Juegos Externos (Solo Saves)", "__external__", "external", "PC")
        }

        var saveHint = body.optString("save_path_hint", "").trim()
        if (saveHint.isEmpty()) {
            val probe = JSONObject().put("title", title).put("platform", platform).put("game_type", "external").put("entry_type", "virtual")
            val sugg = SavePathsDb.detectForGame(probe)
            if (sugg.length() > 0 && sugg.getJSONObject(0).optString("source") == "database") {
                saveHint = sugg.getJSONObject(0).optString("path", "")
            }
        }

        val safeTitle = title.replace(Regex("[^a-zA-Z0-9._-]"), "_").take(80).ifBlank { "game" }
        val cv = ContentValues().apply {
            put("library_id", extLibId!!)
            put("title", title)
            put("rel_path", title)
            put("abs_path", "external://${safeTitle}_${System.currentTimeMillis()}")
            put("entry_type", "virtual")
            put("game_type", "external")
            put("platform", platform)
            put("size_bytes", 0L)
            put("cover_url", body.optString("cover_url", ""))
            put("backdrop_url", body.optString("backdrop_url", ""))
            put("description", body.optString("description", ""))
            val yearStr = body.optString("release_year", "").trim()
            if (yearStr.isNotEmpty() && !body.isNull("release_year")) {
                yearStr.toIntOrNull()?.let { put("release_year", it) }
            }
            put("genres", body.optString("genres", ""))
            put("save_path_hint", saveHint)
            put("notes", body.optString("notes", ""))
            put("is_missing", 0)
            if (ownerUserId != null && ownerUserId > 0L) put("owner_user_id", ownerUserId)
        }
        val id = writableDatabase.insertOrThrow("games", null, cv)
        return getGameRow(id)!!
    }

    fun deleteGame(id: Long): Int =
        writableDatabase.delete("games", "id = ?", arrayOf(id.toString()))

    fun listAllSaves(limit: Int, userId: Long? = null): JSONArray {
        val arr = JSONArray()
        if (userId == null && hasAnyUsers()) return arr
        val sql = if (userId != null) {
            """
            SELECT s.*, g.title AS game_title, g.platform AS game_platform, g.cover_url, g.local_cover_path
            FROM saves s
            JOIN games g ON g.id = s.game_id
            WHERE s.user_id = ?
            ORDER BY s.created_at DESC, s.id DESC
            LIMIT ?
            """.trimIndent()
        } else {
            """
            SELECT s.*, g.title AS game_title, g.platform AS game_platform, g.cover_url, g.local_cover_path
            FROM saves s
            JOIN games g ON g.id = s.game_id
            ORDER BY s.created_at DESC, s.id DESC
            LIMIT ?
            """.trimIndent()
        }
        val args = if (userId != null) arrayOf(userId.toString(), limit.toString()) else arrayOf(limit.toString())
        readableDatabase.rawQuery(sql, args).use { c ->
            while (c.moveToNext()) arr.put(cursorToJson(c))
        }
        return arr
    }

    fun normalizeSaveTitle(title: String?): String {
        val raw = title ?: return ""
        val noAccents = java.text.Normalizer.normalize(raw, java.text.Normalizer.Form.NFD)
            .replace(Regex("[\\u0300-\\u036f]"), "")
        return noAccents
            .replace(Regex("\\[[^\\]]*\\]|\\([^)]*\\)"), " ")
            .replace(Regex("\\bv?\\d+(?:\\.\\d+){1,3}\\b", RegexOption.IGNORE_CASE), " ")
            .lowercase()
            .replace(Regex("[^a-z0-9]+"), " ")
            .trim()
    }

    private fun findSharedGameIds(gameId: Long): List<Long> {
        var targetTitle = ""
        readableDatabase.rawQuery("SELECT title FROM games WHERE id = ?", arrayOf(gameId.toString())).use { c ->
            if (c.moveToFirst()) targetTitle = c.getString(0) ?: ""
        }
        val norm = normalizeSaveTitle(targetTitle)
        if (norm.isEmpty()) return listOf(gameId)
        val ids = linkedSetOf(gameId)
        readableDatabase.rawQuery("SELECT id, title FROM games", null).use { c ->
            while (c.moveToNext()) {
                if (normalizeSaveTitle(c.getString(1)) == norm) ids.add(c.getLong(0))
            }
        }
        return ids.toList()
    }

    fun listGameSaves(gameId: Long, userId: Long? = null): JSONArray {
        val arr = JSONArray()
        if (userId == null && hasAnyUsers()) return arr
        val sharedIds = findSharedGameIds(gameId)
        val placeholders = sharedIds.joinToString(",") { "?" }
        val sql = if (userId != null) {
            "SELECT * FROM saves WHERE game_id IN ($placeholders) AND user_id = ? ORDER BY created_at DESC, id DESC"
        } else {
            "SELECT * FROM saves WHERE game_id IN ($placeholders) ORDER BY created_at DESC, id DESC"
        }
        val argsList = sharedIds.map { it.toString() }.toMutableList()
        if (userId != null) argsList.add(userId.toString())
        readableDatabase.rawQuery(sql, argsList.toTypedArray()).use { c ->
            while (c.moveToNext()) arr.put(cursorToJson(c))
        }
        return arr
    }

    fun insertSave(
        gameId: Long,
        slotName: String,
        deviceName: String,
        fileName: String,
        storedPath: String,
        sizeBytes: Long,
        sha256: String,
        notes: String,
        driveFileId: String = "",
        driveUrl: String = "",
        userId: Long? = null
    ): JSONObject {
        val cv = ContentValues().apply {
            put("game_id", gameId)
            if (userId != null) put("user_id", userId)
            put("slot_name", slotName)
            put("device_name", deviceName)
            put("file_name", fileName)
            put("stored_path", storedPath)
            put("size_bytes", sizeBytes)
            put("sha256", sha256)
            put("notes", notes)
            put("drive_file_id", driveFileId)
            put("drive_url", driveUrl)
        }
        val id = writableDatabase.insertOrThrow("saves", null, cv)
        return getSave(id)!!
    }

    fun getSave(saveId: Long): JSONObject? {
        readableDatabase.rawQuery("SELECT * FROM saves WHERE id = ?", arrayOf(saveId.toString())).use { c ->
            return if (c.moveToFirst()) cursorToJson(c) else null
        }
    }

    fun updateSaveDriveLink(saveId: Long, driveFileId: String, driveUrl: String) {
        val cv = ContentValues().apply {
            put("drive_file_id", driveFileId)
            put("drive_url", driveUrl)
        }
        writableDatabase.update("saves", cv, "id = ?", arrayOf(saveId.toString()))
    }

    fun deleteSave(saveId: Long): Int =
        writableDatabase.delete("saves", "id = ?", arrayOf(saveId.toString()))

    fun listUsers(): JSONArray {
        val arr = JSONArray()
        readableDatabase.rawQuery(
            "SELECT id, name, avatar_color, is_admin, (pin_hash != '') AS has_pin, created_at FROM users ORDER BY is_admin DESC, name ASC",
            null
        ).use { c ->
            while (c.moveToNext()) {
                val obj = cursorToJson(c)
                obj.put("is_admin", obj.optInt("is_admin", 0) == 1)
                obj.put("has_pin", obj.optInt("has_pin", 0) == 1)
                arr.put(obj)
            }
        }
        return arr
    }

    fun createUser(name: String, pinHash: String, avatarColor: String, isAdmin: Boolean): JSONObject {
        var count = 0L
        readableDatabase.rawQuery("SELECT COUNT(*) FROM users", null).use { c ->
            if (c.moveToFirst()) count = c.getLong(0)
        }
        val becomesAdmin = count == 0L || isAdmin
        val cv = ContentValues().apply {
            put("name", name)
            put("pin_hash", pinHash)
            put("avatar_color", avatarColor)
            put("is_admin", if (becomesAdmin) 1 else 0)
        }
        val id = writableDatabase.insertOrThrow("users", null, cv)
        if (count == 0L) {
            claimLegacyDataOnDb(writableDatabase, id)
        }
        readableDatabase.rawQuery(
            "SELECT id, name, avatar_color, is_admin, (pin_hash != '') AS has_pin, created_at FROM users WHERE id = ?",
            arrayOf(id.toString())
        ).use { c ->
            c.moveToFirst()
            val obj = cursorToJson(c)
            obj.put("is_admin", obj.optInt("is_admin", 0) == 1)
            obj.put("has_pin", obj.optInt("has_pin", 0) == 1)
            return obj
        }
    }

    fun getUserWithPin(id: Long): JSONObject? {
        readableDatabase.rawQuery("SELECT * FROM users WHERE id = ?", arrayOf(id.toString())).use { c ->
            return if (c.moveToFirst()) cursorToJson(c) else null
        }
    }

    fun deleteUser(id: Long): Int =
        writableDatabase.delete("users", "id = ?", arrayOf(id.toString()))

    fun addPlaytime(gameId: Long, seconds: Long): JSONObject? {
        writableDatabase.execSQL(
            "UPDATE games SET playtime_seconds = COALESCE(playtime_seconds, 0) + ?, last_played_at = datetime('now'), updated_at = datetime('now') WHERE id = ?",
            arrayOf(seconds.coerceAtLeast(0L), gameId)
        )
        return getGameRow(gameId)
    }

    fun setCollectionTag(gameId: Long, tag: String): JSONObject? {
        val cv = ContentValues().apply { put("collection_tag", tag.take(32)) }
        val rows = writableDatabase.update("games", cv, "id = ?", arrayOf(gameId.toString()))
        return if (rows > 0) getGameRow(gameId) else null
    }

    fun setGameSha256(gameId: Long, sha256: String) {
        val cv = ContentValues().apply { put("sha256", sha256) }
        writableDatabase.update("games", cv, "id = ?", arrayOf(gameId.toString()))
    }

    fun enqueueRemoteTask(gameId: Long, targetDevice: String, action: String): JSONObject {
        val cv = ContentValues().apply {
            put("game_id", gameId)
            put("target_device", targetDevice.ifBlank { "*" })
            put("action", action.ifBlank { "install" })
            put("status", "pending")
        }
        val id = writableDatabase.insertOrThrow("remote_queue", null, cv)
        readableDatabase.rawQuery(
            "SELECT q.*, g.title AS game_title FROM remote_queue q JOIN games g ON g.id = q.game_id WHERE q.id = ?",
            arrayOf(id.toString())
        ).use { c ->
            return if (c.moveToFirst()) cursorToJson(c) else JSONObject().put("id", id)
        }
    }

    fun listRemoteQueue(device: String, status: String = "pending"): JSONArray {
        val arr = JSONArray()
        val sql = if (device.isNotBlank()) {
            "SELECT q.*, g.title AS game_title FROM remote_queue q JOIN games g ON g.id = q.game_id WHERE q.status = ? AND (q.target_device = '*' OR LOWER(q.target_device) = LOWER(?)) ORDER BY q.id ASC LIMIT 20"
        } else {
            "SELECT q.*, g.title AS game_title FROM remote_queue q JOIN games g ON g.id = q.game_id WHERE q.status = ? ORDER BY q.id ASC LIMIT 20"
        }
        val args = if (device.isNotBlank()) arrayOf(status, device) else arrayOf(status)
        readableDatabase.rawQuery(sql, args).use { c ->
            while (c.moveToNext()) arr.put(cursorToJson(c))
        }
        return arr
    }

    fun ackRemoteTask(id: Long, status: String): Boolean {
        val cv = ContentValues().apply { put("status", status) }
        return writableDatabase.update("remote_queue", cv, "id = ?", arrayOf(id.toString())) > 0
    }

    private fun enrichGame(obj: JSONObject): JSONObject {
        val cover = obj.optString("cover_url", "")
        val localCover = obj.optString("local_cover_path", "")
        val effective = when {
            cover.isNotEmpty() -> cover
            localCover.isNotEmpty() -> "/api/games/${obj.optLong("id")}/cover"
            else -> ""
        }
        obj.put("favorite", obj.optInt("favorite", 0) == 1)
        obj.put("is_missing", obj.optInt("is_missing", 0) == 1)
        obj.put("is_hidden", obj.optInt("is_hidden", 0) == 1)
        obj.put("effective_cover_url", effective)
        return obj
    }

    private fun cursorToJson(c: Cursor): JSONObject {
        val obj = JSONObject()
        for (i in 0 until c.columnCount) {
            val name = c.getColumnName(i)
            when (c.getType(i)) {
                Cursor.FIELD_TYPE_NULL -> obj.put(name, JSONObject.NULL)
                Cursor.FIELD_TYPE_INTEGER -> obj.put(name, c.getLong(i))
                Cursor.FIELD_TYPE_FLOAT -> obj.put(name, c.getDouble(i))
                Cursor.FIELD_TYPE_STRING -> obj.put(name, c.getString(i))
                Cursor.FIELD_TYPE_BLOB -> obj.put(name, "")
            }
        }
        return obj
    }
}
