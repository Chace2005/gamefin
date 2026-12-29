package com.gamefin.server

import android.util.Base64
import org.json.JSONObject
import java.io.File
import java.net.HttpURLConnection
import java.net.URL
import java.net.URLEncoder

object DriveSyncManager {
    data class DriveConfig(
        val enabled: Boolean,
        val preferRestore: Boolean,
        val bridgeUrl: String,
        val bridgeSecret: String,
        val oauthToken: String,
        val folderId: String
    )

    fun getConfig(db: GameFinDb, userId: Long? = null): DriveConfig = DriveConfig(
        enabled = db.getUserSetting(userId, "drive_enabled", "0") == "1",
        preferRestore = db.getUserSetting(userId, "drive_prefer_restore", "1") == "1",
        bridgeUrl = db.getUserSetting(userId, "drive_bridge_url", "").trim(),
        bridgeSecret = db.getUserSetting(userId, "drive_bridge_secret", "").trim(),
        oauthToken = db.getUserSetting(userId, "drive_oauth_token", "").trim(),
        folderId = db.getUserSetting(userId, "drive_folder_id", "").trim()
    )

    /**
     * Executes an HTTP POST or GET following Google Apps Script 302 cross-host redirects properly.
     * Android's HttpURLConnection does NOT auto-follow 302 after POST to script.googleusercontent.com.
     */
    private fun requestWithRedirects(
        initialUrl: String,
        method: String,
        jsonBody: String? = null,
        headers: Map<String, String> = emptyMap()
    ): Pair<Int, String> {
        var currentUrl = initialUrl
        var currentMethod = method
        var body = jsonBody
        for (hop in 0 until 6) {
            val conn = URL(currentUrl).openConnection() as HttpURLConnection
            conn.requestMethod = currentMethod
            conn.instanceFollowRedirects = false
            conn.connectTimeout = 15000
            conn.readTimeout = 60000
            conn.setRequestProperty("User-Agent", "GameFin-Server")
            for ((k, v) in headers) conn.setRequestProperty(k, v)
            val bodyStr = body
            if (currentMethod == "POST" && bodyStr != null) {
                conn.doOutput = true
                conn.setRequestProperty("Content-Type", "application/json; charset=UTF-8")
                conn.outputStream.use { it.write(bodyStr.toByteArray(Charsets.UTF_8)) }
            }
            val code = conn.responseCode
            if (code in listOf(301, 302, 303, 307, 308)) {
                val loc = conn.getHeaderField("Location")
                conn.disconnect()
                if (loc.isNullOrBlank()) return code to ""
                currentUrl = URL(URL(currentUrl), loc).toString()
                if (code == 301 || code == 302 || code == 303) {
                    currentMethod = "GET"
                    body = null
                }
                continue
            }
            val raw = (if (code in 200..299) conn.inputStream else conn.errorStream)
                ?.bufferedReader()?.use { it.readText() } ?: ""
            conn.disconnect()
            return code to raw
        }
        throw IllegalStateException("Demasiadas redirecciones al conectar con Google Apps Script.")
    }

    fun testConnection(db: GameFinDb, userId: Long? = null): JSONObject {
        val cfg = getConfig(db, userId)
        if (cfg.bridgeUrl.isNotEmpty()) {
            val sep = if (cfg.bridgeUrl.contains("?")) "&" else "?"
            val url = "${cfg.bridgeUrl}${sep}action=ping" +
                if (cfg.bridgeSecret.isNotEmpty()) "&secret=${URLEncoder.encode(cfg.bridgeSecret, "UTF-8")}" else ""
            val (code, raw) = requestWithRedirects(url, "GET")
            if (raw.trimStart().startsWith("<")) {
                throw IllegalStateException(
                    "Apps Script devolvió HTML (HTTP $code). Verificá que al implementar elegiste 'Quién tiene acceso: Cualquier persona' y usaste la URL terminada en /exec."
                )
            }
            val json = try { JSONObject(raw.ifBlank { "{}" }) } catch (_: Exception) {
                throw IllegalStateException("Respuesta inesperada del puente (HTTP $code): ${raw.take(160)}")
            }
            if (code !in 200..299 || json.has("error")) {
                throw IllegalStateException(json.optString("error", "Drive Bridge HTTP $code"))
            }
            return JSONObject().apply {
                put("ok", true)
                put("mode", "apps_script")
                put("message", "✓ Conexión exitosa con Google Apps Script (${json.optString("service", "GameFin Drive Bridge")}).")
            }
        }
        if (cfg.oauthToken.isNotEmpty()) {
            val (code, _) = requestWithRedirects(
                "https://www.googleapis.com/drive/v3/about?fields=user",
                "GET",
                headers = mapOf("Authorization" to "Bearer ${cfg.oauthToken}")
            )
            if (code !in 200..299) throw IllegalStateException("OAuth Token rechazado (HTTP $code).")
            return JSONObject().put("ok", true).put("mode", "oauth").put("message", "✓ Conexión exitosa con Google Drive API v3.")
        }
        throw IllegalStateException("Primero pegá la URL /exec de Apps Script y tocá Guardar configuración.")
    }

    fun uploadSave(
        db: GameFinDb,
        file: File,
        fileName: String,
        gameTitle: String,
        slotName: String,
        sha256: String,
        userId: Long? = null
    ): Pair<String, String>? {
        val cfg = getConfig(db, userId)
        if (!cfg.enabled) return null
        val largeSave = file.length() > 20L * 1024L * 1024L

        if (cfg.bridgeUrl.isNotEmpty() && !largeSave) {
            val bytes = file.readBytes()
            val payload = JSONObject().apply {
                put("action", "upload")
                put("secret", cfg.bridgeSecret)
                put("folderId", cfg.folderId)
                put("gameTitle", gameTitle)
                put("slotName", slotName)
                put("fileName", fileName)
                put("sha256", sha256)
                put("contentBase64", Base64.encodeToString(bytes, Base64.NO_WRAP))
            }.toString()

            val (code, raw) = requestWithRedirects(cfg.bridgeUrl, "POST", payload)
            if (raw.trimStart().startsWith("<")) {
                throw IllegalStateException("Apps Script devolvió HTML (HTTP $code). Revisá permisos 'Cualquier persona' en script.google.com.")
            }
            val json = JSONObject(raw.ifBlank { "{}" })
            if (code !in 200..299 || json.has("error")) {
                throw IllegalStateException(json.optString("error", "Drive Bridge HTTP $code"))
            }
            return json.optString("fileId", "") to json.optString("webViewLink", "")
        }

        val directToken = when {
            cfg.bridgeUrl.isNotEmpty() -> getFreshAccessToken(db, userId)
            cfg.oauthToken.isNotEmpty() -> cfg.oauthToken
            else -> ""
        }
        if (directToken.isNotEmpty()) {
            val safeGame = gameTitle.replace(Regex("[\\\\/:*?\"<>|]"), "_").trim().ifBlank { "Game" }
            val targetFolderId = if (cfg.folderId.isNotEmpty() && cfg.bridgeUrl.isNotEmpty()) {
                runCatching { ensureSubfolderPath(directToken, cfg.folderId, safeGame) }.getOrDefault(cfg.folderId)
            } else {
                cfg.folderId
            }
            val uploadName = if (cfg.bridgeUrl.isNotEmpty()) "${slotName}_$fileName" else "${gameTitle}_${slotName}_$fileName"
            val boundary = "gamefin_${System.currentTimeMillis()}"
            val meta = JSONObject().apply {
                put("name", uploadName)
                if (targetFolderId.isNotEmpty()) put("parents", org.json.JSONArray().put(targetFolderId))
            }.toString()

            val conn = URL("https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,webViewLink")
                .openConnection() as HttpURLConnection
            conn.requestMethod = "POST"
            conn.doOutput = true
            conn.setChunkedStreamingMode(256 * 1024)
            conn.connectTimeout = 20000
            conn.readTimeout = 180000
            conn.setRequestProperty("Authorization", "Bearer $directToken")
            conn.setRequestProperty("Content-Type", "multipart/related; boundary=$boundary")

            conn.outputStream.use { out ->
                out.write("--$boundary\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n$meta\r\n".toByteArray())
                out.write("--$boundary\r\nContent-Type: application/octet-stream\r\n\r\n".toByteArray())
                file.inputStream().use { it.copyTo(out, 256 * 1024) }
                out.write("\r\n--$boundary--".toByteArray())
            }

            val raw = (if (conn.responseCode in 200..299) conn.inputStream else conn.errorStream)
                ?.bufferedReader()?.use { it.readText() } ?: "{}"
            val json = JSONObject(raw)
            if (conn.responseCode !in 200..299 || !json.has("id")) {
                throw IllegalStateException("Google Drive API HTTP ${conn.responseCode}")
            }
            val id = json.getString("id")
            return id to json.optString("webViewLink", "https://drive.google.com/file/d/$id/view")
        }

        return null
    }

    fun downloadSave(db: GameFinDb, driveFileId: String, userId: Long? = null): ByteArray? {
        val cfg = getConfig(db, userId)
        if (!cfg.enabled || driveFileId.isBlank()) return null

        if (cfg.bridgeUrl.isNotEmpty()) {
            val sep = if (cfg.bridgeUrl.contains("?")) "&" else "?"
            val url = "${cfg.bridgeUrl}${sep}action=download&fileId=${URLEncoder.encode(driveFileId, "UTF-8")}" +
                if (cfg.bridgeSecret.isNotEmpty()) "&secret=${URLEncoder.encode(cfg.bridgeSecret, "UTF-8")}" else ""
            val (code, raw) = requestWithRedirects(url, "GET")
            val json = JSONObject(raw.ifBlank { "{}" })
            if (code !in 200..299 || json.has("error") || !json.has("contentBase64")) {
                throw IllegalStateException(json.optString("error", "Drive Bridge download error (HTTP $code)"))
            }
            return Base64.decode(json.getString("contentBase64"), Base64.DEFAULT)
        }

        if (cfg.oauthToken.isNotEmpty()) {
            val conn = URL("https://www.googleapis.com/drive/v3/files/${URLEncoder.encode(driveFileId, "UTF-8")}?alt=media")
                .openConnection() as HttpURLConnection
            conn.connectTimeout = 15000
            conn.readTimeout = 60000
            conn.setRequestProperty("Authorization", "Bearer ${cfg.oauthToken}")
            if (conn.responseCode !in 200..299) {
                throw IllegalStateException("Google Drive download HTTP ${conn.responseCode}")
            }
            return conn.inputStream.use { it.readBytes() }
        }

        return null
    }

    data class DriveItem(
        val id: String,
        val name: String,
        val size: Long,
        val mimeType: String,
        val isFolder: Boolean
    )

    data class DriveFolderListing(
        val folderId: String,
        val folderName: String,
        val folders: List<DriveItem>,
        val files: List<DriveItem>
    )

    @Volatile private var cachedToken: String = ""
    @Volatile private var cachedTokenKey: String = ""
    @Volatile private var cachedTokenExpiresAt: Long = 0L

    fun extractFolderId(raw: String): String {
        val trimmed = raw.trim()
        if (trimmed.isEmpty()) return ""
        val withoutScheme = if (trimmed.startsWith("gdrive://", ignoreCase = true)) {
            trimmed.substring("gdrive://".length).trim().trim('/')
        } else trimmed
        val folderMatch = Regex("drive\\.google\\.com/(?:drive/(?:u/\\d+/)?folders|open\\?id=)([a-zA-Z0-9_-]{10,})").find(withoutScheme)
        if (folderMatch != null) return folderMatch.groupValues[1]
        val foldersSlash = Regex("/folders/([a-zA-Z0-9_-]{10,})").find(withoutScheme)
        if (foldersSlash != null) return foldersSlash.groupValues[1]
        return withoutScheme.substringBefore('?').substringBefore('/').trim()
    }

    fun inferPlatformFromFolderName(name: String): String {
        val low = name.lowercase()
        return when {
            low.contains("switch") || low.contains("nsw") -> "Nintendo Switch"
            low.contains("xbox 360") || low.contains("x360") || low.contains("xbox360") -> "Xbox 360"
            low.contains("xbox") -> "Xbox"
            low.contains("ps5") -> "PS5"
            low.contains("ps4") -> "PS4"
            low.contains("ps3") -> "PS3"
            low.contains("ps2") -> "PS2"
            low.contains("ps1") || low.contains("psx") -> "PS1"
            low.contains("psp") -> "PSP"
            low.contains("vita") -> "PS Vita"
            low.contains("wii u") || low.contains("wiiu") -> "Wii U"
            low.contains("wii") -> "Wii"
            low.contains("gamecube") || low.contains("gcn") -> "GameCube"
            low.contains("3ds") -> "Nintendo 3DS"
            low.contains("nds") || low.contains("nintendo ds") -> "Nintendo DS"
            low.contains("gba") -> "Game Boy Advance"
            low.contains("n64") -> "Nintendo 64"
            low.contains("snes") -> "SNES"
            low.contains("pc") || low.contains("windows") || low.contains("steam") -> "PC"
            else -> ""
        }
    }

    /**
     * Resolves the Admin's (or global) Drive config for shared Google Drive game libraries.
     */
    fun getSharedLibraryConfig(db: GameFinDb, preferredUserId: Long? = null): DriveConfig {
        if (preferredUserId != null) {
            val c = getConfig(db, preferredUserId)
            if (c.bridgeUrl.isNotEmpty() || c.oauthToken.isNotEmpty()) return c
        }
        val users = db.listUsers()
        for (i in 0 until users.length()) {
            val u = users.getJSONObject(i)
            if (u.optBoolean("is_admin", false) || u.optInt("is_admin", 0) == 1) {
                val c = getConfig(db, u.optLong("id"))
                if (c.bridgeUrl.isNotEmpty() || c.oauthToken.isNotEmpty()) return c
            }
        }
        return getConfig(db, null)
    }

    fun getFreshAccessToken(db: GameFinDb, userId: Long? = null, forceRefresh: Boolean = false): String {
        val cfg = getSharedLibraryConfig(db, userId)
        val now = System.currentTimeMillis()
        val cacheKey = "${cfg.bridgeUrl}|${cfg.oauthToken}"
        if (!forceRefresh && cachedToken.isNotEmpty() && cachedTokenKey == cacheKey && now < cachedTokenExpiresAt) {
            return cachedToken
        }

        if (cfg.bridgeUrl.isNotEmpty()) {
            val sep = if (cfg.bridgeUrl.contains("?")) "&" else "?"
            val url = "${cfg.bridgeUrl}${sep}action=token" +
                if (cfg.bridgeSecret.isNotEmpty()) "&secret=${URLEncoder.encode(cfg.bridgeSecret, "UTF-8")}" else ""
            val (code, raw) = requestWithRedirects(url, "GET")
            if (raw.trimStart().startsWith("<")) {
                throw IllegalStateException("Apps Script devolvió HTML (HTTP $code). Verificá permisos 'Cualquier persona'.")
            }
            val json = try { JSONObject(raw.ifBlank { "{}" }) } catch (_: Exception) { JSONObject() }
            val tok = json.optString("accessToken", "").trim()
            if (code in 200..299 && tok.isNotEmpty()) {
                cachedToken = tok
                cachedTokenKey = cacheKey
                val ttlSec = json.optLong("expiresIn", 2700L).coerceIn(300L, 3300L)
                cachedTokenExpiresAt = now + ttlSec * 1000L
                return tok
            }
            if (cfg.oauthToken.isEmpty()) {
                throw IllegalStateException(
                    "Actualizá tu Google Apps Script con docs/google-drive-bridge.gs (v2) e implementá una Nueva versión para habilitar descargas/subidas de juegos grandes en Google Drive."
                )
            }
        }

        if (cfg.oauthToken.isNotEmpty()) {
            return cfg.oauthToken
        }
        throw IllegalStateException("Google Drive no está configurado. Configuralo primero en Ajustes -> Google Drive.")
    }

    fun listDriveFolder(db: GameFinDb, rawFolderId: String, userId: Long? = null): DriveFolderListing {
        val folderId = extractFolderId(rawFolderId)
        if (folderId.isEmpty()) throw IllegalArgumentException("ID de carpeta de Google Drive inválido.")
        val cfg = getSharedLibraryConfig(db, userId)

        // Prefer Drive API v3 via fresh OAuth token (fast, paginated, returns exact sizes)
        val token = try { getFreshAccessToken(db, userId) } catch (_: Exception) { "" }
        if (token.isNotEmpty()) {
            val folders = mutableListOf<DriveItem>()
            val files = mutableListOf<DriveItem>()
            var pageToken: String? = null
            var pages = 0
            while (pages < 10) {
                pages++
                val q = URLEncoder.encode("'$folderId' in parents and trashed = false", "UTF-8")
                val fields = URLEncoder.encode("nextPageToken,files(id,name,mimeType,size)", "UTF-8")
                val pt = if (!pageToken.isNullOrBlank()) "&pageToken=${URLEncoder.encode(pageToken, "UTF-8")}" else ""
                val url = "https://www.googleapis.com/drive/v3/files?q=$q&fields=$fields&pageSize=1000&supportsAllDrives=true&includeItemsFromAllDrives=true$pt"
                val (code, raw) = requestWithRedirects(url, "GET", headers = mapOf("Authorization" to "Bearer $token"))
                if (code !in 200..299) {
                    if (code == 401) {
                        cachedToken = ""
                        cachedTokenExpiresAt = 0L
                    }
                    break
                }
                val json = JSONObject(raw.ifBlank { "{}" })
                val arr = json.optJSONArray("files") ?: org.json.JSONArray()
                for (i in 0 until arr.length()) {
                    val f = arr.getJSONObject(i)
                    val mime = f.optString("mimeType", "")
                    val isDir = mime == "application/vnd.google-apps.folder"
                    val item = DriveItem(
                        id = f.optString("id", ""),
                        name = f.optString("name", ""),
                        size = f.optString("size", "0").toLongOrNull() ?: 0L,
                        mimeType = mime,
                        isFolder = isDir
                    )
                    if (item.id.isNotEmpty() && item.name.isNotEmpty()) {
                        if (isDir) folders.add(item) else files.add(item)
                    }
                }
                pageToken = json.optString("nextPageToken", "").ifBlank { null }
                if (pageToken == null) {
                    return DriveFolderListing(folderId, folderId, folders, files)
                }
            }
        }

        // Fallback: Apps Script bridge action=list
        if (cfg.bridgeUrl.isNotEmpty()) {
            val sep = if (cfg.bridgeUrl.contains("?")) "&" else "?"
            val url = "${cfg.bridgeUrl}${sep}action=list&folderId=${URLEncoder.encode(folderId, "UTF-8")}" +
                if (cfg.bridgeSecret.isNotEmpty()) "&secret=${URLEncoder.encode(cfg.bridgeSecret, "UTF-8")}" else ""
            val (code, raw) = requestWithRedirects(url, "GET")
            val json = try { JSONObject(raw.ifBlank { "{}" }) } catch (_: Exception) { JSONObject() }
            if (code !in 200..299 || json.has("error") || !json.has("files")) {
                throw IllegalStateException(
                    json.optString("error", "Actualizá tu Apps Script con docs/google-drive-bridge.gs (v2) para listar carpetas de Google Drive.")
                )
            }
            val folders = mutableListOf<DriveItem>()
            val fArr = json.optJSONArray("folders") ?: org.json.JSONArray()
            for (i in 0 until fArr.length()) {
                val o = fArr.getJSONObject(i)
                folders.add(DriveItem(o.optString("id"), o.optString("name"), 0L, "application/vnd.google-apps.folder", true))
            }
            val files = mutableListOf<DriveItem>()
            val flArr = json.optJSONArray("files") ?: org.json.JSONArray()
            for (i in 0 until flArr.length()) {
                val o = flArr.getJSONObject(i)
                files.add(DriveItem(o.optString("id"), o.optString("name"), o.optLong("size", 0L), o.optString("mimeType", ""), false))
            }
            return DriveFolderListing(folderId, json.optString("folderName", folderId), folders, files)
        }

        throw IllegalStateException("No se pudo listar la carpeta de Google Drive. Configurá Google Drive en Ajustes.")
    }

    fun ensureSubfolderPath(token: String, rootFolderId: String, subfolderPath: String): String {
        val segments = subfolderPath.replace('\\', '/')
            .split('/')
            .map { it.trim() }
            .filter { it.isNotEmpty() && it != "." && it != ".." }
        var currentId = rootFolderId
        for (seg in segments) {
            val escaped = seg.replace("\\", "\\\\").replace("'", "\\'")
            val q = URLEncoder.encode(
                "'$currentId' in parents and name = '$escaped' and mimeType = 'application/vnd.google-apps.folder' and trashed = false",
                "UTF-8"
            )
            val url = "https://www.googleapis.com/drive/v3/files?q=$q&fields=files(id,name)&pageSize=1&supportsAllDrives=true&includeItemsFromAllDrives=true"
            val (code, raw) = requestWithRedirects(url, "GET", headers = mapOf("Authorization" to "Bearer $token"))
            var foundId = ""
            if (code in 200..299) {
                val arr = JSONObject(raw.ifBlank { "{}" }).optJSONArray("files")
                if (arr != null && arr.length() > 0) {
                    foundId = arr.getJSONObject(0).optString("id", "")
                }
            }
            if (foundId.isNotEmpty()) {
                currentId = foundId
            } else {
                val meta = JSONObject().apply {
                    put("name", seg)
                    put("mimeType", "application/vnd.google-apps.folder")
                    put("parents", org.json.JSONArray().put(currentId))
                }.toString()
                val (cCode, cRaw) = requestWithRedirects(
                    "https://www.googleapis.com/drive/v3/files?fields=id",
                    "POST",
                    jsonBody = meta,
                    headers = mapOf("Authorization" to "Bearer $token")
                )
                val createdId = if (cCode in 200..299) JSONObject(cRaw.ifBlank { "{}" }).optString("id", "") else ""
                if (createdId.isEmpty()) {
                    throw IllegalStateException("No se pudo crear la subcarpeta '$seg' en Google Drive (HTTP $cCode).")
                }
                currentId = createdId
            }
        }
        return currentId
    }

    /**
     * Uploads or updates a lightweight gamefin-catalog.json snapshot in Google Drive
     * so GameFin Duo can keep browsing/downloading 5TB Drive games & syncing saves even if the tablet is offline.
     */
    fun uploadCatalogSnapshotToDrive(db: GameFinDb, userId: Long? = null): JSONObject {
        val cfg = getSharedLibraryConfig(db, userId)
        val token = getFreshAccessToken(db, userId)
        val catalogFolderId = db.getSetting("drive_catalog_folder_id", "").trim().ifEmpty { cfg.folderId }

        val games = db.listGames(null, null, null, null, false, "title", userId)
        val libs = db.listLibraries()
        val snapshot = JSONObject().apply {
            put("version", 1)
            put("updated_at", java.text.SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss'Z'", java.util.Locale.US).apply {
                timeZone = java.util.TimeZone.getTimeZone("UTC")
            }.format(java.util.Date()))
            put("server_name", db.getSetting("server_name", "GameFin"))
            put("libraries", libs)
            put("games", games)
        }
        val payloadBytes = snapshot.toString().toByteArray(Charsets.UTF_8)

        // Find existing gamefin-catalog.json so we update in-place without duplicates
        val parentClause = if (catalogFolderId.isNotEmpty()) "'$catalogFolderId' in parents and " else ""
        val q = URLEncoder.encode("${parentClause}name = 'gamefin-catalog.json' and trashed = false", "UTF-8")
        val searchUrl = "https://www.googleapis.com/drive/v3/files?q=$q&fields=files(id,name)&pageSize=1&supportsAllDrives=true&includeItemsFromAllDrives=true"
        val (sCode, sRaw) = requestWithRedirects(searchUrl, "GET", headers = mapOf("Authorization" to "Bearer $token"))
        var existingFileId = ""
        if (sCode in 200..299) {
            val arr = JSONObject(sRaw.ifBlank { "{}" }).optJSONArray("files")
            if (arr != null && arr.length() > 0) {
                existingFileId = arr.getJSONObject(0).optString("id", "")
            }
        }

        val fileId: String = if (existingFileId.isNotEmpty()) {
            val conn = URL("https://www.googleapis.com/upload/drive/v3/files/${URLEncoder.encode(existingFileId, "UTF-8")}?uploadType=media&fields=id")
                .openConnection() as HttpURLConnection
            conn.requestMethod = "PATCH"
            conn.doOutput = true
            conn.connectTimeout = 15000
            conn.readTimeout = 30000
            conn.setRequestProperty("Authorization", "Bearer $token")
            conn.setRequestProperty("Content-Type", "application/json; charset=UTF-8")
            conn.outputStream.use { it.write(payloadBytes) }
            val c = conn.responseCode
            val r = (if (c in 200..299) conn.inputStream else conn.errorStream)?.bufferedReader()?.use { it.readText() } ?: "{}"
            conn.disconnect()
            if (c !in 200..299) throw IllegalStateException("Error actualizando gamefin-catalog.json en Drive (HTTP $c)")
            JSONObject(r).optString("id", existingFileId)
        } else {
            val boundary = "gf_cat_${System.currentTimeMillis()}"
            val meta = JSONObject().apply {
                put("name", "gamefin-catalog.json")
                if (catalogFolderId.isNotEmpty()) put("parents", org.json.JSONArray().put(catalogFolderId))
            }.toString()
            val conn = URL("https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id")
                .openConnection() as HttpURLConnection
            conn.requestMethod = "POST"
            conn.doOutput = true
            conn.connectTimeout = 15000
            conn.readTimeout = 30000
            conn.setRequestProperty("Authorization", "Bearer $token")
            conn.setRequestProperty("Content-Type", "multipart/related; boundary=$boundary")
            conn.outputStream.use { out ->
                out.write("--$boundary\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n$meta\r\n".toByteArray())
                out.write("--$boundary\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n".toByteArray())
                out.write(payloadBytes)
                out.write("\r\n--$boundary--".toByteArray())
            }
            val c = conn.responseCode
            val r = (if (c in 200..299) conn.inputStream else conn.errorStream)?.bufferedReader()?.use { it.readText() } ?: "{}"
            conn.disconnect()
            if (c !in 200..299) throw IllegalStateException("Error creando gamefin-catalog.json en Drive (HTTP $c)")
            JSONObject(r).optString("id", "")
        }

        return JSONObject().apply {
            put("ok", true)
            put("file_id", fileId)
            put("games_count", games.length())
            put("updated_at", snapshot.optString("updated_at"))
        }
    }
}
