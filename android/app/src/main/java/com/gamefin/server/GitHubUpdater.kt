package com.gamefin.server

import android.content.Context
import android.content.Intent
import androidx.core.content.FileProvider
import org.json.JSONObject
import java.io.File
import java.io.FileOutputStream
import java.net.HttpURLConnection
import java.net.URL

object GitHubUpdater {
    const val CURRENT_VERSION = "0.6.0"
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

    fun downloadAndInstallApk(context: Context, apkUrl: String) {
        val updatesDir = File(context.cacheDir, "updates").apply { mkdirs() }
        val apkFile = File(updatesDir, "GameFin-Server-update.apk")

        val conn = URL(apkUrl).openConnection() as HttpURLConnection
        conn.instanceFollowRedirects = true
        conn.connectTimeout = 15000
        conn.readTimeout = 60000
        conn.setRequestProperty("User-Agent", "GameFin-Android-Updater")

        conn.inputStream.use { input ->
            FileOutputStream(apkFile).use { output ->
                input.copyTo(output)
            }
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
    }
}
