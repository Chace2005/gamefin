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
        val bytes = file.readBytes()

        if (cfg.bridgeUrl.isNotEmpty()) {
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

        if (cfg.oauthToken.isNotEmpty()) {
            val boundary = "gamefin_${System.currentTimeMillis()}"
            val meta = JSONObject().apply {
                put("name", "${gameTitle}_${slotName}_$fileName")
                if (cfg.folderId.isNotEmpty()) put("parents", org.json.JSONArray().put(cfg.folderId))
            }.toString()

            val conn = URL("https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,webViewLink")
                .openConnection() as HttpURLConnection
            conn.requestMethod = "POST"
            conn.doOutput = true
            conn.connectTimeout = 15000
            conn.readTimeout = 60000
            conn.setRequestProperty("Authorization", "Bearer ${cfg.oauthToken}")
            conn.setRequestProperty("Content-Type", "multipart/related; boundary=$boundary")

            conn.outputStream.use { out ->
                out.write("--$boundary\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n$meta\r\n".toByteArray())
                out.write("--$boundary\r\nContent-Type: application/octet-stream\r\n\r\n".toByteArray())
                out.write(bytes)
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
}
