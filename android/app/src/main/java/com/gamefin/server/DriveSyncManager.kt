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

    fun getConfig(db: GameFinDb): DriveConfig = DriveConfig(
        enabled = db.getSetting("drive_enabled", "0") == "1",
        preferRestore = db.getSetting("drive_prefer_restore", "1") == "1",
        bridgeUrl = db.getSetting("drive_bridge_url", "").trim(),
        bridgeSecret = db.getSetting("drive_bridge_secret", "").trim(),
        oauthToken = db.getSetting("drive_oauth_token", "").trim(),
        folderId = db.getSetting("drive_folder_id", "").trim()
    )

    fun uploadSave(
        db: GameFinDb,
        file: File,
        fileName: String,
        gameTitle: String,
        slotName: String,
        sha256: String
    ): Pair<String, String>? {
        val cfg = getConfig(db)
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

            val conn = URL(cfg.bridgeUrl).openConnection() as HttpURLConnection
            conn.requestMethod = "POST"
            conn.doOutput = true
            conn.instanceFollowRedirects = true
            conn.connectTimeout = 15000
            conn.readTimeout = 60000
            conn.setRequestProperty("Content-Type", "application/json; charset=UTF-8")
            conn.outputStream.use { it.write(payload.toByteArray(Charsets.UTF_8)) }

            val raw = (if (conn.responseCode in 200..299) conn.inputStream else conn.errorStream)
                ?.bufferedReader()?.use { it.readText() } ?: "{}"
            val json = JSONObject(raw)
            if (conn.responseCode !in 200..299 || json.has("error")) {
                throw IllegalStateException(json.optString("error", "Drive Bridge HTTP ${conn.responseCode}"))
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

    fun downloadSave(db: GameFinDb, driveFileId: String): ByteArray? {
        val cfg = getConfig(db)
        if (!cfg.enabled || driveFileId.isBlank()) return null

        if (cfg.bridgeUrl.isNotEmpty()) {
            val sep = if (cfg.bridgeUrl.contains("?")) "&" else "?"
            val url = "${cfg.bridgeUrl}${sep}action=download&fileId=${URLEncoder.encode(driveFileId, "UTF-8")}" +
                if (cfg.bridgeSecret.isNotEmpty()) "&secret=${URLEncoder.encode(cfg.bridgeSecret, "UTF-8")}" else ""
            val conn = URL(url).openConnection() as HttpURLConnection
            conn.instanceFollowRedirects = true
            conn.connectTimeout = 15000
            conn.readTimeout = 60000
            val raw = conn.inputStream.bufferedReader().use { it.readText() }
            val json = JSONObject(raw)
            if (json.has("error") || !json.has("contentBase64")) {
                throw IllegalStateException(json.optString("error", "Drive Bridge download error"))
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
