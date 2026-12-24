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
    2
) {
    override fun onConfigure(db: SQLiteDatabase) {
        super.onConfigure(db)
        db.setForeignKeyConstraintsEnabled(true)
        db.enableWriteAheadLogging()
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
            CREATE TABLE IF NOT EXISTS saves (
              id INTEGER PRIMARY KEY AUTOINCREMENT,
              game_id INTEGER NOT NULL REFERENCES games(id) ON DELETE CASCADE,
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
        db.execSQL("CREATE INDEX IF NOT EXISTS idx_games_library ON games(library_id)")
        db.execSQL("CREATE INDEX IF NOT EXISTS idx_game_files_game ON game_files(game_id)")
        db.execSQL("CREATE INDEX IF NOT EXISTS idx_saves_game ON saves(game_id)")
    }

    override fun onUpgrade(db: SQLiteDatabase, oldVersion: Int, newVersion: Int) {
        if (oldVersion < 2) {
            runCatching { db.execSQL("ALTER TABLE saves ADD COLUMN drive_file_id TEXT DEFAULT ''") }
            runCatching { db.execSQL("ALTER TABLE saves ADD COLUMN drive_url TEXT DEFAULT ''") }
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

    fun deleteLibrary(id: Long): Int =
        writableDatabase.delete("libraries", "id = ?", arrayOf(id.toString()))

    fun getStats(): JSONObject {
        val db = readableDatabase
        var gamesCount = 0L
        var gamesSize = 0L
        db.rawQuery(
            "SELECT COUNT(*), COALESCE(SUM(size_bytes), 0) FROM games WHERE is_missing = 0",
            null
        ).use { c ->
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
        db.rawQuery("SELECT COUNT(*), COALESCE(SUM(size_bytes), 0) FROM saves", null).use { c ->
            if (c.moveToFirst()) {
                savesCount = c.getLong(0)
                savesSize = c.getLong(1)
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
        sort: String?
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
            conds.add("g.favorite = 1")
        }

        val where = if (conds.isNotEmpty()) "WHERE ${conds.joinToString(" AND ")}" else ""
        val orderBy = when (sort) {
            "recent" -> "g.created_at DESC"
            "size" -> "g.size_bytes DESC"
            "updated" -> "g.updated_at DESC"
            else -> "g.title COLLATE NOCASE ASC"
        }

        val arr = JSONArray()
        readableDatabase.rawQuery(
            """
            SELECT g.*,
                   l.name AS library_name,
                   (SELECT COUNT(*) FROM saves s WHERE s.game_id = g.id) AS save_count,
                   (SELECT COUNT(*) FROM game_files gf WHERE gf.game_id = g.id AND gf.role IN ('dlc', 'patch')) AS dlc_count
            FROM games g
            JOIN libraries l ON l.id = g.library_id
            $where
            ORDER BY $orderBy
            """.trimIndent(),
            args.toTypedArray()
        ).use { c ->
            while (c.moveToNext()) arr.put(enrichGame(cursorToJson(c)))
        }
        return arr
    }

    fun getGameDetail(id: Long): JSONObject? {
        val game = readableDatabase.rawQuery(
            """
            SELECT g.*, l.name AS library_name, l.path AS library_path
            FROM games g
            JOIN libraries l ON l.id = g.library_id
            WHERE g.id = ?
            """.trimIndent(),
            arrayOf(id.toString())
        ).use { c ->
            if (c.moveToFirst()) enrichGame(cursorToJson(c)) else null
        } ?: return null

        val files = JSONArray()
        readableDatabase.rawQuery(
            "SELECT * FROM game_files WHERE game_id = ? ORDER BY id ASC",
            arrayOf(id.toString())
        ).use { c ->
            while (c.moveToNext()) files.put(cursorToJson(c))
        }

        val saves = JSONArray()
        readableDatabase.rawQuery(
            "SELECT * FROM saves WHERE game_id = ? ORDER BY created_at DESC, id DESC",
            arrayOf(id.toString())
        ).use { c ->
            while (c.moveToNext()) saves.put(cursorToJson(c))
        }

        return JSONObject().apply {
            put("game", game)
            put("files", files)
            put("saves", saves)
        }
    }

    fun getGameRow(id: Long): JSONObject? {
        readableDatabase.rawQuery("SELECT * FROM games WHERE id = ?", arrayOf(id.toString())).use { c ->
            return if (c.moveToFirst()) enrichGame(cursorToJson(c)) else null
        }
    }

    fun updateGame(id: Long, body: JSONObject): JSONObject? {
        val allowed = listOf(
            "title", "game_type", "platform", "cover_url", "backdrop_url",
            "description", "release_year", "genres", "save_path_hint", "notes", "favorite"
        )
        val cv = ContentValues()
        for (key in allowed) {
            if (!body.has(key)) continue
            when (key) {
                "favorite" -> cv.put(key, if (body.optBoolean(key, false) || body.optInt(key, 0) == 1) 1 else 0)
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
        return getGameRow(id)
    }

    fun getGameFile(fileId: Long): JSONObject? {
        readableDatabase.rawQuery("SELECT * FROM game_files WHERE id = ?", arrayOf(fileId.toString())).use { c ->
            return if (c.moveToFirst()) cursorToJson(c) else null
        }
    }

    fun listAllSaves(limit: Int): JSONArray {
        val arr = JSONArray()
        readableDatabase.rawQuery(
            """
            SELECT s.*, g.title AS game_title, g.platform AS game_platform, g.cover_url, g.local_cover_path
            FROM saves s
            JOIN games g ON g.id = s.game_id
            ORDER BY s.created_at DESC, s.id DESC
            LIMIT ?
            """.trimIndent(),
            arrayOf(limit.toString())
        ).use { c ->
            while (c.moveToNext()) arr.put(cursorToJson(c))
        }
        return arr
    }

    fun listGameSaves(gameId: Long): JSONArray {
        val arr = JSONArray()
        readableDatabase.rawQuery(
            "SELECT * FROM saves WHERE game_id = ? ORDER BY created_at DESC, id DESC",
            arrayOf(gameId.toString())
        ).use { c ->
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
        driveUrl: String = ""
    ): JSONObject {
        val cv = ContentValues().apply {
            put("game_id", gameId)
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

    fun deleteSave(saveId: Long): Int =
        writableDatabase.delete("saves", "id = ?", arrayOf(saveId.toString()))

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
