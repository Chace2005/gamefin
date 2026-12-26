package com.gamefin.server

import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.provider.Settings
import androidx.core.content.FileProvider
import org.json.JSONObject
import java.io.File
import java.io.FileInputStream
import java.io.FileOutputStream
import java.net.HttpURLConnection
import java.net.URL

object GitHubUpdater {
    const val CURRENT_VERSION = "0.10.10"
    const val DEFAULT_REPO = "Chace2005/gamefin"

    data class UpdateInfo(
        val currentVersion: String,
        val latestVersion: String,
        val updateAvailable: Boolean,
        val releaseUrl: String,
        val apkUrl: String,
        val notes: String
    ) {
        fun toJson(): JSONObject = JSONObject().apply {
            put("current_version", currentVersion)
            put("latest_version", latestVersion)
            put("update_available", updateAvailable)
            put("release_url", releaseUrl)
            put("apk_url", apkUrl)
            put("notes", notes)
        }
    }

    private fun openFollowingRedirects(startUrl: String, maxHops: Int = 6): HttpURLConnection {
        var currentUrl = startUrl
        repeat(maxHops) {
            val conn = (URL(currentUrl).openConnection() as HttpURLConnection).apply {
                instanceFollowRedirects = false
                connectTimeout = 15000
                readTimeout = 90000
                setRequestProperty("User-Agent", "GameFin-Android-Updater")
            }
            val code = conn.responseCode
            if (code in listOf(301, 302, 303, 307, 308)) {
                val loc = conn.getHeaderField("Location")
                conn.disconnect()
                if (loc.isNullOrBlank()) throw IllegalStateException("Redirección HTTP $code sin Location")
                currentUrl = URL(URL(currentUrl), loc).toString()
            } else {
                return conn
            }
        }
        throw IllegalStateException("Demasiadas redirecciones descargando APK")
    }

    fun checkUpdate(repo: String = DEFAULT_REPO): UpdateInfo {
        val cleanRepo = repo.ifBlank { DEFAULT_REPO }
        val conn = URL("https://api.github.com/repos/$cleanRepo/releases/latest")
            .openConnection() as HttpURLConnection
        conn.connectTimeout = 8000
        conn.readTimeout = 8000
        conn.setRequestProperty("Accept", "application/vnd.github+json")
        conn.setRequestProperty("User-Agent", "GameFin-Android-Updater")

        if (conn.responseCode == 404) {
            return UpdateInfo(
                currentVersion = CURRENT_VERSION,
                latestVersion = CURRENT_VERSION,
                updateAvailable = false,
                releaseUrl = "https://github.com/$cleanRepo/releases",
                apkUrl = "",
                notes = "Todavía no hay releases publicados en GitHub."
            )
        }
        if (conn.responseCode !in 200..299) {
            throw IllegalStateException("GitHub API devolvió HTTP ${conn.responseCode}")
        }

        val raw = conn.inputStream.bufferedReader().use { it.readText() }
        val json = JSONObject(raw)
        val latestTag = json.optString("tag_name", "").removePrefix("v").removePrefix("V")
        val assets = json.optJSONArray("assets")
        var apkUrl = ""
        if (assets != null) {
            for (i in 0 until assets.length()) {
                val a = assets.getJSONObject(i)
                if (a.optString("name", "").endsWith(".apk", ignoreCase = true)) {
                    apkUrl = a.optString("browser_download_url", "")
                    break
                }
            }
        }
        return UpdateInfo(
            currentVersion = CURRENT_VERSION,
            latestVersion = latestTag.ifBlank { CURRENT_VERSION },
            updateAvailable = latestTag.isNotBlank() && latestTag != CURRENT_VERSION,
            releaseUrl = json.optString("html_url", "https://github.com/$cleanRepo/releases"),
            apkUrl = apkUrl,
            notes = json.optString("body", "")
        )
    }

    fun downloadApk(context: Context, apkUrl: String): File {
        val updatesDir = File(context.cacheDir, "updates").apply { mkdirs() }
        val tempFile = File(updatesDir, "GameFin-Server-update.apk.part")
        val apkFile = File(updatesDir, "GameFin-Server-update.apk")

        val conn = openFollowingRedirects(apkUrl)
        if (conn.responseCode !in 200..299) {
            throw IllegalStateException("Descarga falló con HTTP ${conn.responseCode}")
        }

        conn.inputStream.use { input ->
            FileOutputStream(tempFile).use { output ->
                input.copyTo(output)
            }
        }

        if (tempFile.length() < 200_000L) {
            tempFile.delete()
            throw IllegalStateException("El archivo descargado es demasiado pequeño o incompleto.")
        }
        val magic = ByteArray(2)
        FileInputStream(tempFile).use { it.read(magic) }
        if (magic[0] != 'P'.code.toByte() || magic[1] != 'K'.code.toByte()) {
            tempFile.delete()
            throw IllegalStateException("El archivo descargado no es un APK válido.")
        }

        if (apkFile.exists()) apkFile.delete()
        tempFile.renameTo(apkFile)
        return apkFile
    }

    /**
     * Returns true if the system package installer was launched, or false if Android first
     * opened the "Allow unknown apps" permission screen for GameFin Server.
     */
    fun promptInstallApk(context: Context, apkFile: File): Boolean {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && !context.packageManager.canRequestPackageInstalls()) {
            val permIntent = Intent(
                Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                Uri.parse("package:${context.packageName}")
            ).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            context.startActivity(permIntent)
            return false
        }

        val uri = FileProvider.getUriForFile(
            context,
            "${context.packageName}.fileprovider",
            apkFile
        )
        val intent = Intent(Intent.ACTION_VIEW).apply {
            setDataAndType(uri, "application/vnd.android.package-archive")
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_GRANT_READ_URI_PERMISSION)
        }
        context.startActivity(intent)
        return true
    }
}
