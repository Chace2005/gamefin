package com.gamefin.server

import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.net.Uri
import android.os.BatteryManager
import android.os.Build
import android.os.Environment
import android.os.StatFs
import android.provider.DocumentsContract
import io.ktor.http.ContentDisposition
import io.ktor.http.ContentType
import io.ktor.http.HttpHeaders
import io.ktor.http.HttpMethod
import io.ktor.http.HttpStatusCode
import io.ktor.http.content.PartData
import io.ktor.http.content.forEachPart
import io.ktor.http.content.streamProvider
import io.ktor.server.application.ApplicationCall
import io.ktor.server.application.call
import io.ktor.server.application.install
import io.ktor.server.cio.CIO
import io.ktor.server.engine.ApplicationEngine
import io.ktor.server.engine.embeddedServer
import io.ktor.server.plugins.autohead.AutoHeadResponse
import io.ktor.server.plugins.cors.routing.CORS
import io.ktor.server.plugins.partialcontent.PartialContent
import io.ktor.server.request.path
import io.ktor.server.request.receiveMultipart
import io.ktor.server.request.receiveStream
import io.ktor.server.request.receiveText
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import io.ktor.server.response.header
import io.ktor.server.response.respondBytes
import io.ktor.server.response.respondFile
import io.ktor.server.response.respondOutputStream
import io.ktor.server.response.respondText
import io.ktor.server.routing.delete
import io.ktor.server.routing.get
import io.ktor.server.routing.patch
import io.ktor.server.routing.post
import io.ktor.server.routing.put
import io.ktor.server.routing.routing
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.io.FileInputStream
import java.io.FileOutputStream
import java.net.DatagramPacket
import java.net.DatagramSocket
import java.net.HttpURLConnection
import java.net.InetAddress
import java.net.URL
import java.net.URLEncoder
import java.security.DigestInputStream
import java.security.MessageDigest
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap
import java.util.zip.ZipEntry
import java.util.zip.ZipOutputStream

class GameFinHttpServer(
    private val appContext: Context,
    private val port: Int = 8097
) {
    private data class UploadSession(
        val uploadId: String,
        val libraryId: Long,
        val finalFile: File,
        val tempFile: File,
        val totalSize: Long,
        @Volatile var receivedBytes: Long = 0L
    )

    private val db = GameFinDb(appContext)
    private val coversDir = File(appContext.filesDir, "covers").apply { mkdirs() }
    private val savesDir = File(appContext.filesDir, "saves").apply { mkdirs() }
    private val activeUploads = ConcurrentHashMap<String, UploadSession>()
    private val remoteCommands = ConcurrentHashMap<String, JSONObject>()
    private val deviceHeartbeats = ConcurrentHashMap<String, Long>()
    private var engine: ApplicationEngine? = null

    fun start() {
        if (engine != null) return
        engine = embeddedServer(CIO, port = port, host = "0.0.0.0") {
            install(CORS) {
                anyHost()
                allowHeader(HttpHeaders.ContentType)
                allowHeader(HttpHeaders.Range)
                allowHeader("X-GameFin-User")
                allowHeader("X-GameFin-Pin")
                allowMethod(HttpMethod.Get)
                allowMethod(HttpMethod.Post)
                allowMethod(HttpMethod.Put)
                allowMethod(HttpMethod.Patch)
                allowMethod(HttpMethod.Delete)
                allowMethod(HttpMethod.Options)
            }
            install(PartialContent)
            install(AutoHeadResponse)

            routing {
                // Health, Settings & GitHub Auto-Updater
                get("/api/health") {
                    call.respondJson(
                        JSONObject().apply {
                            put("status", "ok")
                            put("name", db.getSetting("server_name", "GameFin Android"))
                            put("version", GitHubUpdater.CURRENT_VERSION)
                            put("lan_ip", GameFinService.getLocalIpAddress())
                            put("port", port)
                        }
                    )
                }

                get("/api/settings") {
                    val uid = call.request.headers["X-GameFin-User"]?.toLongOrNull()
                    call.respondJson(serializeSettings(uid))
                }

                put("/api/settings") {
                    if (!call.checkLanPin()) return@put
                    val uid = call.request.headers["X-GameFin-User"]?.toLongOrNull()
                    val isAdminOrGlobal = uid == null || db.isAdminUser(uid)
                    val body = JSONObject(call.receiveText().ifBlank { "{}" })
                    if (isAdminOrGlobal) {
                        if (body.has("server_name")) {
                            val name = body.optString("server_name", "").trim()
                            if (name.isNotEmpty()) db.setSetting("server_name", name)
                        }
                        if (body.has("lan_pin")) {
                            db.setSetting("lan_pin", body.optString("lan_pin", "").trim())
                        }
                        if (body.has("github_repo")) {
                            val repo = body.optString("github_repo", "").trim()
                            if (repo.isNotEmpty()) db.setSetting("github_repo", repo)
                        }
                        if (body.has("steam_api_key")) {
                            db.setSetting("steam_api_key", body.optString("steam_api_key", "").trim())
                        }
                        if (body.has("rawg_api_key")) {
                            db.setSetting("rawg_api_key", body.optString("rawg_api_key", "").trim())
                        }
                        if (body.has("steamgriddb_api_key")) {
                            db.setSetting("steamgriddb_api_key", body.optString("steamgriddb_api_key", "").trim())
                        }
                        if (body.has("ai_enabled")) {
                            db.setSetting("ai_enabled", if (body.optBoolean("ai_enabled", false)) "1" else "0")
                        }
                        if (body.has("ai_provider")) {
                            val p = body.optString("ai_provider", "").trim()
                            if (p.isNotEmpty()) db.setSetting("ai_provider", p)
                        }
                        if (body.has("ai_base_url")) {
                            val u = body.optString("ai_base_url", "").trim()
                            if (u.isNotEmpty()) db.setSetting("ai_base_url", u)
                        }
                        if (body.has("ai_model")) {
                            val m = body.optString("ai_model", "").trim()
                            if (m.isNotEmpty()) db.setSetting("ai_model", m)
                        }
                        if (body.optBoolean("clear_ai_key", false)) {
                            db.setSetting("ai_api_key", "")
                        } else if (body.has("ai_api_key")) {
                            val k = body.optString("ai_api_key", "").trim()
                            if (k.isNotEmpty()) db.setSetting("ai_api_key", k)
                        }
                    }
                    // Google Drive configuration is strictly per-profile!
                    if (body.has("drive_enabled")) {
                        db.setUserSetting(uid, "drive_enabled", if (body.optBoolean("drive_enabled", false)) "1" else "0")
                    }
                    if (body.has("drive_prefer_restore")) {
                        db.setUserSetting(uid, "drive_prefer_restore", if (body.optBoolean("drive_prefer_restore", true)) "1" else "0")
                    }
                    if (body.has("drive_bridge_url")) {
                        db.setUserSetting(uid, "drive_bridge_url", body.optString("drive_bridge_url", "").trim())
                    }
                    if (body.has("drive_bridge_secret")) {
                        val sec = body.optString("drive_bridge_secret", "").trim()
                        if (sec.isNotEmpty()) db.setUserSetting(uid, "drive_bridge_secret", sec)
                    }
                    if (body.has("drive_oauth_token")) {
                        val tok = body.optString("drive_oauth_token", "").trim()
                        if (tok.isNotEmpty()) db.setUserSetting(uid, "drive_oauth_token", tok)
                    }
                    if (body.has("drive_folder_id")) {
                        db.setUserSetting(uid, "drive_folder_id", body.optString("drive_folder_id", "").trim())
                    }
                    call.respondJson(serializeSettings(uid))
                }

                post("/api/ai/test") {
                    try {
                        val body = JSONObject(call.receiveText().ifBlank { "{}" })
                        val res = AiAssistant.testConnection(db, if (body.length() > 0) body else null)
                        call.respondJson(res)
                    } catch (e: Exception) {
                        call.respondJson(JSONObject().put("error", e.message ?: "Error probando conexión IA"), HttpStatusCode.BadRequest)
                    }
                }

                post("/api/drive/test") {
                    val uid = call.request.headers["X-GameFin-User"]?.toLongOrNull()
                    try {
                        val res = DriveSyncManager.testConnection(db, uid)
                        call.respondJson(res)
                    } catch (e: Exception) {
                        call.respondJson(JSONObject().put("error", e.message ?: "Error conectando con Google Drive"), HttpStatusCode.BadRequest)
                    }
                }

                post("/api/drive/sync-all") {
                    val uid = call.request.headers["X-GameFin-User"]?.toLongOrNull()
                    val cfg = DriveSyncManager.getConfig(db, uid)
                    if (!cfg.enabled || (cfg.bridgeUrl.isBlank() && cfg.oauthToken.isBlank())) {
                        call.respondJson(JSONObject().put("error", "Activá Google Drive y guardá la URL /exec primero."), HttpStatusCode.BadRequest)
                        return@post
                    }
                    val saves = db.listAllSaves(200, uid)
                    var synced = 0
                    var skipped = 0
                    val errors = JSONArray()
                    for (i in 0 until saves.length()) {
                        val s = saves.getJSONObject(i)
                        if (s.optString("drive_file_id", "").isNotBlank()) {
                            skipped++
                            continue
                        }
                        val localPath = s.optString("stored_path", s.optString("storage_path", ""))
                        val file = File(localPath)
                        if (localPath.isBlank() || !file.exists()) {
                            skipped++
                            continue
                        }
                        try {
                            val uploaded = DriveSyncManager.uploadSave(
                                db = db,
                                file = file,
                                fileName = s.optString("file_name", file.name),
                                gameTitle = s.optString("game_title", "Juego_${s.optLong("game_id")}"),
                                slotName = s.optString("slot_name", "Principal"),
                                sha256 = s.optString("sha256", ""),
                                userId = uid
                            )
                            if (uploaded != null && uploaded.first.isNotBlank()) {
                                db.updateSaveDriveLink(s.getLong("id"), uploaded.first, uploaded.second)
                                synced++
                            }
                        } catch (e: Exception) {
                            errors.put("${s.optString("game_title", "Save")}: ${e.message}")
                        }
                    }
                    call.respondJson(JSONObject().apply {
                        put("ok", true)
                        put("synced", synced)
                        put("skipped", skipped)
                        put("errors", errors)
                    })
                }

                post("/api/drive/backup-catalog") {
                    val uid = call.request.headers["X-GameFin-User"]?.toLongOrNull()
                    try {
                        val res = DriveSyncManager.uploadCatalogSnapshotToDrive(db, uid)
                        call.respondJson(res)
                    } catch (e: Exception) {
                        call.respondJson(JSONObject().put("error", e.message ?: "Error respaldando catálogo en Google Drive"), HttpStatusCode.BadRequest)
                    }
                }

                get("/api/drive/fallback-credentials") {
                    val uid = call.request.headers["X-GameFin-User"]?.toLongOrNull()
                    val userCfg = DriveSyncManager.getConfig(db, uid)
                    val sharedCfg = DriveSyncManager.getSharedLibraryConfig(db, uid)
                    call.respondJson(JSONObject().apply {
                        put("ok", true)
                        put("enabled", userCfg.enabled || sharedCfg.enabled)
                        put("bridge_url", userCfg.bridgeUrl.ifEmpty { sharedCfg.bridgeUrl })
                        put("bridge_secret", userCfg.bridgeSecret.ifEmpty { sharedCfg.bridgeSecret })
                        put("folder_id", userCfg.folderId.ifEmpty { sharedCfg.folderId })
                        put("shared_bridge_url", sharedCfg.bridgeUrl)
                        put("shared_bridge_secret", sharedCfg.bridgeSecret)
                        put("catalog_folder_id", db.getSetting("drive_catalog_folder_id", "").ifEmpty { sharedCfg.folderId })
                    })
                }

                get("/api/devices/installs") {
                    val raw = db.getSetting("device_installs_json", "{}").ifBlank { "{}" }
                    val devices = try { JSONObject(raw) } catch (_: Exception) { JSONObject() }
                    val now = System.currentTimeMillis()
                    val keys = devices.keys()
                    while (keys.hasNext()) {
                        val name = keys.next()
                        val info = devices.optJSONObject(name) ?: continue
                        val last = deviceHeartbeats[name] ?: 0L
                        info.put("online", last > 0L && (now - last) < 25000L)
                        info.put("lastSeenMs", last)
                    }
                    call.respondJson(
                        JSONObject()
                            .put("devices", devices)
                            .put("wol_mac", db.getSetting("wol_mac", ""))
                    )
                }

                post("/api/devices/remote-command") {
                    val body = JSONObject(call.receiveText().ifBlank { "{}" })
                    val device = body.optString("device", "").trim()
                    val action = body.optString("action", "").trim().lowercase()
                    if (device.isEmpty() || action !in setOf("play", "sleep")) {
                        call.respondJson(JSONObject().put("error", "Indicá dispositivo y acción válida (play o sleep)."), HttpStatusCode.BadRequest)
                        return@post
                    }
                    val cmd = JSONObject().apply {
                        put("id", "${System.currentTimeMillis()}_${UUID.randomUUID().toString().take(6)}")
                        put("device", device)
                        put("action", action)
                        put("game_id", body.optString("game_id", ""))
                        put("created_at", System.currentTimeMillis())
                    }
                    remoteCommands[device] = cmd
                    call.respondJson(JSONObject().put("ok", true).put("command", cmd))
                }

                get("/api/devices/remote-command") {
                    val device = call.request.queryParameters["device"]?.trim() ?: ""
                    if (device.isEmpty()) {
                        call.respondJson(JSONObject().put("command", JSONObject.NULL))
                        return@get
                    }
                    val now = System.currentTimeMillis()
                    deviceHeartbeats[device] = now
                    val cmd = remoteCommands.remove(device)
                    if (cmd == null || (now - cmd.optLong("created_at", 0L)) > 120000L) {
                        call.respondJson(JSONObject().put("command", JSONObject.NULL))
                        return@get
                    }
                    call.respondJson(JSONObject().put("command", cmd))
                }

                post("/api/devices/installs") {
                    val body = JSONObject(call.receiveText().ifBlank { "{}" })
                    val device = body.optString("device", "").trim()
                    if (device.isEmpty()) {
                        call.respondJson(JSONObject().put("error", "Falta el nombre del dispositivo."), HttpStatusCode.BadRequest)
                        return@post
                    }
                    deviceHeartbeats[device] = System.currentTimeMillis()
                    val raw = db.getSetting("device_installs_json", "{}").ifBlank { "{}" }
                    val map = try { JSONObject(raw) } catch (_: Exception) { JSONObject() }
                    val entry = JSONObject().apply {
                        put("platform", body.optString("platform", ""))
                        put("games", body.optJSONArray("games") ?: JSONArray())
                        put("updatedAt", java.time.Instant.now().toString())
                    }
                    map.put(device, entry)
                    db.setSetting("device_installs_json", map.toString())
                    call.respondJson(JSONObject().put("ok", true).put("devices", map))
                }

                get("/api/update/check") {
                    try {
                        val repo = db.getSetting("github_repo", GitHubUpdater.DEFAULT_REPO)
                        call.respondJson(GitHubUpdater.checkUpdate(repo).toJson())
                    } catch (e: Exception) {
                        call.respondJson(JSONObject().put("error", e.message ?: "Error consultando GitHub"), HttpStatusCode.BadGateway)
                    }
                }

                // Wake-on-LAN: sends 102-byte UDP Magic Packet on home LAN from the tablet to wake up Gaming PC
                post("/api/wol") {
                    val body = JSONObject(call.receiveText().ifBlank { "{}" })
                    val macRaw = body.optString("mac", db.getSetting("wol_mac", "")).trim()
                    val hex = macRaw.replace(Regex("[^0-9a-fA-F]"), "")
                    if (hex.length != 12) {
                        call.respondJson(
                            JSONObject().put("error", "Dirección MAC inválida. Usá el formato AA:BB:CC:DD:EE:FF."),
                            HttpStatusCode.BadRequest
                        )
                        return@post
                    }
                    if (body.has("mac") && macRaw.isNotEmpty()) db.setSetting("wol_mac", macRaw)

                    val macBytes = ByteArray(6) { idx -> hex.substring(idx * 2, idx * 2 + 2).toInt(16).toByte() }
                    val packetBytes = ByteArray(6 + 16 * 6) { i ->
                        if (i < 6) 0xFF.toByte() else macBytes[(i - 6) % 6]
                    }
                    val broadcast = body.optString("broadcast", "255.255.255.255").ifBlank { "255.255.255.255" }
                    val wolPort = body.optInt("port", 9)

                    try {
                        DatagramSocket().use { sock ->
                            sock.broadcast = true
                            val pkt = DatagramPacket(packetBytes, packetBytes.size, InetAddress.getByName(broadcast), wolPort)
                            sock.send(pkt)
                        }
                        call.respondJson(
                            JSONObject().apply {
                                put("ok", true)
                                put("mac", macRaw)
                                put("broadcast", broadcast)
                                put("port", wolPort)
                            }
                        )
                    } catch (e: Exception) {
                        call.respondJson(JSONObject().put("error", "Error enviando WoL: ${e.message}"), HttpStatusCode.InternalServerError)
                    }
                }

                get("/api/stats") {
                    val uid = call.request.headers["X-GameFin-User"]?.toLongOrNull()
                    call.respondJson(db.getStats(uid))
                }

                // Tablet System Monitor (Disks, Battery, Temperature)
                get("/api/system/status") {
                    val libs = db.listLibraries()
                    val disks = JSONArray()
                    for (i in 0 until libs.length()) {
                        val lib = libs.getJSONObject(i)
                        val p = lib.getString("path")
                        val diskObj = JSONObject().apply {
                            put("id", lib.getLong("id"))
                            put("name", lib.getString("name"))
                            put("path", p)
                        }
                        val stPair = DiskMonitor.statPath(appContext, p)
                        if (stPair != null) {
                            diskObj.put("online", true)
                            diskObj.put("total_bytes", stPair.first)
                            diskObj.put("free_bytes", stPair.second)
                        } else {
                            diskObj.put("online", false)
                            diskObj.put("total_bytes", 0L)
                            diskObj.put("free_bytes", 0L)
                        }
                        disks.put(diskObj)
                    }

                    val thermal = DiskMonitor.readThermalInfo(appContext)
                    val batteryJson = JSONObject().apply {
                        if (thermal.batteryPercent >= 0) put("level", thermal.batteryPercent)
                        put("charging", thermal.isCharging)
                        thermal.deviceTempC?.let { put("temperature_c", it.toDouble()) }
                        thermal.diskTempC?.let { put("disk_temperature_c", it.toDouble()) }
                        put("thermal_status", thermal.thermalStatusLabel)
                    }

                    val dataSt = runCatching { StatFs(appContext.filesDir.absolutePath) }.getOrNull()
                    val dataDisk = dataSt?.let {
                        JSONObject().put("total_bytes", it.totalBytes).put("free_bytes", it.availableBytes)
                    }

                    call.respondJson(
                        JSONObject().apply {
                            put("platform", "android")
                            put("hostname", Build.MODEL ?: "Android Tablet")
                            put("lan_ip", GameFinService.getLocalIpAddress())
                            put("port", port)
                            put("battery", batteryJson ?: JSONObject.NULL)
                            put("data_disk", dataDisk ?: JSONObject.NULL)
                            put("disks", disks)
                        }
                    )
                }

                // User Profiles (Jellyfin-style PIN)
                get("/api/users") {
                    call.respondJson(JSONObject().put("users", db.listUsers()))
                }

                post("/api/users") {
                    val reqUid = call.request.headers["X-GameFin-User"]?.toLongOrNull()
                    if (db.hasAnyUsers() && !db.isAdminUser(reqUid)) {
                        call.respondJson(JSONObject().put("error", "Solo el administrador puede crear perfiles."), HttpStatusCode.Forbidden)
                        return@post
                    }
                    val body = JSONObject(call.receiveText().ifBlank { "{}" })
                    val name = body.optString("name", "").trim()
                    if (name.isEmpty()) {
                        call.respondJson(JSONObject().put("error", "El nombre del perfil es obligatorio."), HttpStatusCode.BadRequest)
                        return@post
                    }
                    val pin = body.optString("pin", "").trim()
                    val pinHash = if (pin.isEmpty()) "" else sha256Text("gamefin_pin:$pin")
                    val color = body.optString("avatar_color", "#00a4dc")
                    val isAdmin = body.optBoolean("is_admin", false)
                    try {
                        val user = db.createUser(name, pinHash, color, isAdmin)
                        call.respondJson(JSONObject().put("user", user), HttpStatusCode.Created)
                    } catch (e: Exception) {
                        val code = if (e.message?.contains("UNIQUE", true) == true) HttpStatusCode.Conflict else HttpStatusCode.BadRequest
                        call.respondJson(JSONObject().put("error", e.message ?: "Error creando perfil"), code)
                    }
                }

                post("/api/auth/login") {
                    val body = JSONObject(call.receiveText().ifBlank { "{}" })
                    val uid = body.optLong("user_id", 0L)
                    val pin = body.optString("pin", "").trim()
                    val user = db.getUserWithPin(uid)
                    if (user == null) {
                        call.respondJson(JSONObject().put("error", "Perfil no encontrado."), HttpStatusCode.NotFound)
                        return@post
                    }
                    val storedHash = user.optString("pin_hash", "")
                    if (storedHash.isNotEmpty() && storedHash != sha256Text("gamefin_pin:$pin")) {
                        call.respondJson(JSONObject().put("error", "PIN incorrecto."), HttpStatusCode.Unauthorized)
                        return@post
                    }
                    call.respondJson(
                        JSONObject().put(
                            "user",
                            JSONObject().apply {
                                put("id", user.getLong("id"))
                                put("name", user.getString("name"))
                                put("avatar_color", user.optString("avatar_color", "#00a4dc"))
                                put("is_admin", user.optInt("is_admin", 0) == 1)
                                put("has_pin", storedHash.isNotEmpty())
                            }
                        )
                    )
                }

                delete("/api/users/{id}") {
                    val reqUid = call.request.headers["X-GameFin-User"]?.toLongOrNull()
                    if (db.hasAnyUsers() && !db.isAdminUser(reqUid)) {
                        call.respondJson(JSONObject().put("error", "Solo el administrador puede eliminar perfiles."), HttpStatusCode.Forbidden)
                        return@delete
                    }
                    val id = call.parameters["id"]?.toLongOrNull() ?: 0L
                    if (db.deleteUser(id) == 0) {
                        call.respondJson(JSONObject().put("error", "Perfil no encontrado."), HttpStatusCode.NotFound)
                    } else {
                        call.respondJson(JSONObject().put("ok", true))
                    }
                }

                // Save-path Auto-Detector
                get("/api/games/{id}/detect-save-path") {
                    val id = call.parameters["id"]?.toLongOrNull() ?: 0L
                    val game = db.getGameRow(id)
                    if (game == null) {
                        call.respondJson(JSONObject().put("error", "Juego no encontrado."), HttpStatusCode.NotFound)
                        return@get
                    }
                    call.respondJson(JSONObject().put("suggestions", SavePathsDb.detectForGame(game)))
                }

                // External / Non-Server Games (Catalog + Cloud Saves only)
                post("/api/games/external") {
                    val uid = call.request.headers["X-GameFin-User"]?.toLongOrNull()
                    val body = JSONObject(call.receiveText().ifBlank { "{}" })
                    if (body.optString("title", "").trim().isEmpty()) {
                        call.respondJson(JSONObject().put("error", "El título del juego es obligatorio."), HttpStatusCode.BadRequest)
                        return@post
                    }
                    val created = db.createExternalGame(body, uid)
                    call.respondJson(JSONObject().put("game", created), HttpStatusCode.Created)
                }

                delete("/api/games/{id}") {
                    val id = call.parameters["id"]?.toLongOrNull() ?: 0L
                    val uid = call.request.headers["X-GameFin-User"]?.toLongOrNull()
                    val existing = db.getGameRow(id)
                    if (existing != null && uid != null && !db.isAdminUser(uid)) {
                        val ownerId = if (existing.isNull("owner_user_id")) null else existing.optLong("owner_user_id", 0L).takeIf { it > 0L }
                        if (ownerId != null && ownerId != uid) {
                            call.respondJson(JSONObject().put("error", "Este juego externo pertenece a otro perfil."), HttpStatusCode.Forbidden)
                            return@delete
                        }
                    }
                    if (db.deleteGame(id) == 0) {
                        call.respondJson(JSONObject().put("error", "Juego no encontrado."), HttpStatusCode.NotFound)
                    } else {
                        call.respondJson(JSONObject().put("ok", true))
                    }
                }

                // Chunked Upload directly onto external USB library disk (Admin only)
                post("/api/uploads/init") {
                    val reqUid = call.request.headers["X-GameFin-User"]?.toLongOrNull()
                    if (db.hasAnyUsers() && !db.isAdminUser(reqUid)) {
                        call.respondJson(JSONObject().put("error", "Solo el administrador puede subir juegos al servidor."), HttpStatusCode.Forbidden)
                        return@post
                    }
                    val body = JSONObject(call.receiveText().ifBlank { "{}" })
                    val libId = body.optLong("library_id", 0L)
                    val fileName = body.optString("file_name", "").trim()
                    val subfolder = body.optString("subfolder", "").trim()
                    val totalSize = body.optLong("total_size", 0L)
                    val lib = db.getLibrary(libId)
                    if (lib == null || fileName.isEmpty()) {
                        call.respondJson(JSONObject().put("error", "Biblioteca o archivo inválido."), HttpStatusCode.BadRequest)
                        return@post
                    }
                    val libDir = File(lib.getString("path"))
                    val cleanSub = subfolder.split('/', '\\').filter { it.isNotBlank() && it != "." && it != ".." }
                        .joinToString(File.separator) { sanitizeFileName(it) }
                    val destDir = if (cleanSub.isNotEmpty()) File(libDir, cleanSub) else libDir
                    try {
                        destDir.mkdirs()
                        val finalFile = File(destDir, sanitizeFileName(File(fileName).name))
                        val tempFile = File(destDir, "${finalFile.name}.gamefin-uploading-${System.currentTimeMillis()}")
                        tempFile.createNewFile()
                        val uploadId = UUID.randomUUID().toString()
                        activeUploads[uploadId] = UploadSession(uploadId, libId, finalFile, tempFile, totalSize)
                        call.respondJson(
                            JSONObject().put("upload_id", uploadId).put("final_path", finalFile.absolutePath),
                            HttpStatusCode.Created
                        )
                    } catch (e: Exception) {
                        call.respondJson(
                            JSONObject().put("error", "No se puede escribir en el disco: ${e.message}"),
                            HttpStatusCode.BadRequest
                        )
                    }
                }

                post("/api/uploads/{uploadId}/chunk") {
                    val uploadId = call.parameters["uploadId"] ?: ""
                    val session = activeUploads[uploadId]
                    if (session == null) {
                        call.respondJson(JSONObject().put("error", "Sesión de subida no encontrada."), HttpStatusCode.NotFound)
                        return@post
                    }
                    call.receiveMultipart().forEachPart { part ->
                        if (part is PartData.FileItem) {
                            part.streamProvider().use { input ->
                                FileOutputStream(session.tempFile, true).use { out ->
                                    input.copyTo(out)
                                }
                            }
                        }
                        part.dispose()
                    }
                    session.receivedBytes = session.tempFile.length()
                    call.respondJson(
                        JSONObject().apply {
                            put("ok", true)
                            put("received_bytes", session.receivedBytes)
                            put("total_size", session.totalSize)
                        }
                    )
                }

                post("/api/uploads/{uploadId}/complete") {
                    val uploadId = call.parameters["uploadId"] ?: ""
                    val session = activeUploads.remove(uploadId)
                    if (session == null) {
                        call.respondJson(JSONObject().put("error", "Sesión de subida no encontrada."), HttpStatusCode.NotFound)
                        return@post
                    }
                    if (session.finalFile.exists()) session.finalFile.delete()
                    session.tempFile.renameTo(session.finalFile)
                    val scanResult = runCatching { LibraryScanner.scanLibrary(db, session.libraryId) }.getOrNull()
                    call.respondJson(
                        JSONObject().apply {
                            put("ok", true)
                            put("final_path", session.finalFile.absolutePath)
                            put("size_bytes", session.receivedBytes)
                            if (scanResult != null) put("scanResult", scanResult)
                        }
                    )
                }

                delete("/api/uploads/{uploadId}") {
                    val uploadId = call.parameters["uploadId"] ?: ""
                    activeUploads.remove(uploadId)?.tempFile?.delete()
                    call.respondJson(JSONObject().put("ok", true))
                }

                // Filesystem browser for selecting USB / internal game folders
                get("/api/fs/browse") {
                    val rawPath = call.request.queryParameters["path"] ?: ""
                    val (code, payload) = StorageHelper.browseJson(appContext, rawPath)
                    call.respondJson(payload, HttpStatusCode.fromValue(code))
                }

                post("/api/fs/mkdir") {
                    val body = JSONObject(call.receiveText().ifBlank { "{}" })
                    val (code, payload) = StorageHelper.mkdirJson(
                        appContext,
                        body.optString("parent_path", ""),
                        body.optString("name", "")
                    )
                    call.respondJson(payload, HttpStatusCode.fromValue(code))
                }

                // Libraries
                get("/api/libraries") {
                    call.respondJson(JSONObject().put("libraries", db.listLibraries()))
                }

                post("/api/libraries") {
                    val reqUid = call.request.headers["X-GameFin-User"]?.toLongOrNull()
                    if (db.hasAnyUsers() && reqUid != null && !db.isAdminUser(reqUid)) {
                        call.respondJson(JSONObject().put("error", "Solo el administrador puede agregar bibliotecas."), HttpStatusCode.Forbidden)
                        return@post
                    }
                    val body = JSONObject(call.receiveText().ifBlank { "{}" })
                    val name = body.optString("name", "").trim()
                    val libPath = body.optString("path", "").trim()
                    var kind = body.optString("kind", "mixed")
                    var platformHint = body.optString("platform_hint", "").trim()

                    if (name.isEmpty() || libPath.isEmpty()) {
                        call.respondJson(JSONObject().put("error", "Los campos 'name' y 'path' son obligatorios."), HttpStatusCode.BadRequest)
                        return@post
                    }

                    val isDriveReq = kind == "gdrive" ||
                        libPath.startsWith("gdrive://", ignoreCase = true) ||
                        libPath.contains("drive.google.com/", ignoreCase = true)

                    val normalizedPath: String
                    if (isDriveReq) {
                        val folderId = DriveSyncManager.extractFolderId(libPath)
                        if (folderId.isEmpty()) {
                            call.respondJson(JSONObject().put("error", "ID o enlace de carpeta de Google Drive inválido."), HttpStatusCode.BadRequest)
                            return@post
                        }
                        kind = "gdrive"
                        if (platformHint.isEmpty()) {
                            platformHint = DriveSyncManager.inferPlatformFromFolderName(name)
                        }
                        normalizedPath = "gdrive://$folderId"
                    } else if (StorageHelper.isContentUri(libPath)) {
                        val safInfo = StorageHelper.getSafInfo(appContext, libPath)
                        if (safInfo == null || !safInfo.isDir) {
                            call.respondJson(
                                JSONObject().put("error", "La carpeta USB SAF no es accesible o perdió permiso."),
                                HttpStatusCode.BadRequest
                            )
                            return@post
                        }
                        normalizedPath = safInfo.uri
                    } else {
                        val dir = File(libPath)
                        if (!dir.exists() || !dir.isDirectory) {
                            call.respondJson(
                                JSONObject().put("error", "La carpeta no existe o no es accesible: ${dir.absolutePath}"),
                                HttpStatusCode.BadRequest
                            )
                            return@post
                        }
                        normalizedPath = dir.absolutePath
                        StorageHelper.saveCustomRoot(appContext, normalizedPath)
                    }

                    try {
                        val id = db.insertLibrary(name, normalizedPath, kind, platformHint)
                        val scanResult = LibraryScanner.scanLibrary(db, id)
                        val library = db.getLibrary(id)
                        call.respondJson(
                            JSONObject().apply {
                                put("library", library)
                                put("scanResult", scanResult)
                            },
                            HttpStatusCode.Created
                        )
                    } catch (e: Exception) {
                        val code = if (e.message?.contains("UNIQUE", true) == true) HttpStatusCode.Conflict else HttpStatusCode.BadRequest
                        call.respondJson(JSONObject().put("error", e.message ?: "Error creando biblioteca"), code)
                    }
                }

                // Import all console/PC subfolders from a root Google Drive folder (e.g. 0Games) in 1 click (Admin only)
                post("/api/libraries/import-drive-root") {
                    val reqUid = call.request.headers["X-GameFin-User"]?.toLongOrNull()
                    if (db.hasAnyUsers() && !db.isAdminUser(reqUid)) {
                        call.respondJson(JSONObject().put("error", "Solo el administrador puede importar bibliotecas de Google Drive."), HttpStatusCode.Forbidden)
                        return@post
                    }
                    val body = JSONObject(call.receiveText().ifBlank { "{}" })
                    val rawFolder = body.optString("folder", body.optString("folder_id", "")).trim()
                    val rootId = DriveSyncManager.extractFolderId(rawFolder)
                    if (rootId.isEmpty()) {
                        call.respondJson(JSONObject().put("error", "Pegá el enlace o ID de tu carpeta raíz (ej. 0Games) en Google Drive."), HttpStatusCode.BadRequest)
                        return@post
                    }
                    try {
                        val listing = DriveSyncManager.listDriveFolder(db, rootId, reqUid)
                        val existingLibs = db.listLibraries()
                        val existingByPath = mutableMapOf<String, Long>()
                        for (i in 0 until existingLibs.length()) {
                            val l = existingLibs.getJSONObject(i)
                            existingByPath[l.optString("path", "")] = l.optLong("id")
                        }
                        val imported = JSONArray()
                        var totalGames = 0
                        for (sub in listing.folders) {
                            val low = sub.name.lowercase().trim()
                            if (low == "savegame" || low == "savegames" || low == "0savegames" || low.startsWith(".")) continue
                            val gPath = "gdrive://${sub.id}"
                            val plat = DriveSyncManager.inferPlatformFromFolderName(sub.name)
                            val libId = existingByPath[gPath] ?: db.insertLibrary(sub.name, gPath, "gdrive", plat)
                            val scanRes = try { LibraryScanner.scanLibrary(db, libId) } catch (_: Exception) { JSONObject().put("total", 0) }
                            totalGames += scanRes.optInt("total", 0)
                            imported.put(JSONObject().apply {
                                put("id", libId)
                                put("name", sub.name)
                                put("path", gPath)
                                put("platform_hint", plat)
                                put("games", scanRes.optInt("total", 0))
                            })
                        }
                        db.setSetting("drive_catalog_folder_id", rootId)
                        Thread { runCatching { DriveSyncManager.uploadCatalogSnapshotToDrive(db, reqUid) } }.start()
                        call.respondJson(JSONObject().apply {
                            put("ok", true)
                            put("imported", imported)
                            put("count", imported.length())
                            put("total_games", totalGames)
                        })
                    } catch (e: Exception) {
                        call.respondJson(JSONObject().put("error", e.message ?: "Error importando carpetas de Google Drive"), HttpStatusCode.BadRequest)
                    }
                }

                // Fresh Google Drive OAuth token + folder ID for direct resumable upload from GameFin Duo (Admin only)
                post("/api/libraries/{id}/drive-upload-token") {
                    if (!call.checkLanPin()) return@post
                    val reqUid = call.request.headers["X-GameFin-User"]?.toLongOrNull()
                    if (db.hasAnyUsers() && !db.isAdminUser(reqUid)) {
                        call.respondJson(JSONObject().put("error", "Solo el administrador puede subir juegos a Google Drive."), HttpStatusCode.Forbidden)
                        return@post
                    }
                    val id = call.parameters["id"]?.toLongOrNull() ?: 0L
                    val lib = db.getLibrary(id)
                    if (lib == null) {
                        call.respondJson(JSONObject().put("error", "Biblioteca no encontrada."), HttpStatusCode.NotFound)
                        return@post
                    }
                    val rawPath = lib.optString("path", "")
                    if (lib.optString("kind") != "gdrive" && !rawPath.startsWith("gdrive://", ignoreCase = true)) {
                        call.respondJson(JSONObject().put("error", "Esta biblioteca no es de Google Drive."), HttpStatusCode.BadRequest)
                        return@post
                    }
                    try {
                        val reqBody = JSONObject(call.receiveText().ifBlank { "{}" })
                        val subfolder = reqBody.optString("subfolder", "").trim()
                        val baseFolderId = DriveSyncManager.extractFolderId(rawPath)
                        val token = DriveSyncManager.getFreshAccessToken(db, reqUid)
                        val targetFolderId = if (subfolder.isNotEmpty()) {
                            DriveSyncManager.ensureSubfolderPath(token, baseFolderId, subfolder)
                        } else {
                            baseFolderId
                        }
                        call.respondJson(JSONObject().apply {
                            put("ok", true)
                            put("library_id", id)
                            put("library_name", lib.optString("name", ""))
                            put("folder_id", targetFolderId)
                            put("access_token", token)
                        })
                    } catch (e: Exception) {
                        call.respondJson(JSONObject().put("error", e.message ?: "No se pudo obtener token de Google Drive"), HttpStatusCode.BadGateway)
                    }
                }

                patch("/api/libraries/{id}") {
                    val reqUid = call.request.headers["X-GameFin-User"]?.toLongOrNull()
                    if (db.hasAnyUsers() && !db.isAdminUser(reqUid)) {
                        call.respondJson(JSONObject().put("error", "Solo el administrador puede renombrar bibliotecas."), HttpStatusCode.Forbidden)
                        return@patch
                    }
                    val id = call.parameters["id"]?.toLongOrNull() ?: 0L
                    val body = JSONObject(call.receiveText().ifBlank { "{}" })
                    val newName = body.optString("name", "").trim()
                    if (newName.isEmpty()) {
                        call.respondJson(JSONObject().put("error", "El nombre de la biblioteca no puede estar vacío."), HttpStatusCode.BadRequest)
                        return@patch
                    }
                    val updated = db.renameLibrary(id, newName)
                    if (updated == null) {
                        call.respondJson(JSONObject().put("error", "Biblioteca no encontrada."), HttpStatusCode.NotFound)
                    } else {
                        call.respondJson(JSONObject().put("ok", true).put("library", updated))
                    }
                }

                delete("/api/libraries/{id}") {
                    if (!call.checkLanPin()) return@delete
                    val id = call.parameters["id"]?.toLongOrNull() ?: 0L
                    if (db.deleteLibrary(id) == 0) {
                        call.respondJson(JSONObject().put("error", "Biblioteca no encontrada."), HttpStatusCode.NotFound)
                    } else {
                        call.respondJson(JSONObject().put("ok", true))
                    }
                }

                post("/api/libraries/{id}/scan") {
                    val id = call.parameters["id"]?.toLongOrNull() ?: 0L
                    try {
                        call.respondJson(JSONObject().put("result", LibraryScanner.scanLibrary(db, id)))
                    } catch (e: Exception) {
                        call.respondJson(JSONObject().put("error", e.message ?: "Error al escanear"), HttpStatusCode.BadRequest)
                    }
                }

                get("/api/libraries/{id}/upload-status") {
                    val id = call.parameters["id"]?.toLongOrNull() ?: 0L
                    val lib = db.getLibrary(id)
                    if (lib == null) {
                        call.respondJson(JSONObject().put("error", "Biblioteca no encontrada."), HttpStatusCode.NotFound)
                        return@get
                    }
                    val rawName = (call.request.queryParameters["filename"] ?: "").trim()
                    val safeName = rawName.replace(Regex("[/\\\\:*?\"<>|]"), "_").trim()
                    val libPath = lib.optString("path", "").trim()
                    var exists = false
                    var partBytes = 0L
                    if (!StorageHelper.isContentUri(libPath) && safeName.isNotEmpty()) {
                        val dir = File(libPath)
                        exists = File(dir, safeName).exists()
                        val pf = File(dir, "$safeName.gamefin.part")
                        if (pf.exists()) partBytes = pf.length()
                    }
                    call.respondJson(
                        JSONObject().apply {
                            put("ok", true)
                            put("filename", safeName)
                            put("exists", exists)
                            put("part_bytes", partBytes)
                        }
                    )
                }

                post("/api/libraries/{id}/upload-game") {
                    if (!call.checkLanPin()) return@post
                    val reqUid = call.request.headers["X-GameFin-User"]?.toLongOrNull()
                    if (db.hasAnyUsers() && !db.isAdminUser(reqUid)) {
                        call.respondJson(JSONObject().put("error", "Solo el administrador puede subir juegos al servidor."), HttpStatusCode.Forbidden)
                        return@post
                    }
                    val id = call.parameters["id"]?.toLongOrNull() ?: 0L
                    val lib = db.getLibrary(id)
                    if (lib == null) {
                        call.respondJson(JSONObject().put("error", "Biblioteca no encontrada."), HttpStatusCode.NotFound)
                        return@post
                    }
                    val rawName = (call.request.queryParameters["filename"] ?: "").trim()
                    val safeName = rawName.replace(Regex("[/\\\\:*?\"<>|]"), "_").trim()
                    if (safeName.isEmpty() || safeName == "." || safeName == "..") {
                        call.respondJson(JSONObject().put("error", "Nombre de archivo inválido."), HttpStatusCode.BadRequest)
                        return@post
                    }
                    val reqOffset = (call.request.queryParameters["offset"]?.toLongOrNull() ?: 0L).coerceAtLeast(0L)
                    val libPath = lib.optString("path", "").trim()
                    try {
                        val writtenBytes: Long = withContext(Dispatchers.IO) {
                            var total = 0L
                            val buf = ByteArray(64 * 1024)
                            if (StorageHelper.isContentUri(libPath)) {
                                val parentUri = Uri.parse(libPath)
                                val docId = if (DocumentsContract.isDocumentUri(appContext, parentUri)) {
                                    DocumentsContract.getDocumentId(parentUri)
                                } else {
                                    DocumentsContract.getTreeDocumentId(parentUri)
                                }
                                val targetParent = DocumentsContract.buildDocumentUriUsingTree(parentUri, docId)
                                val mime = if (safeName.endsWith(".zip", true)) "application/zip" else "application/octet-stream"
                                val createdUri = DocumentsContract.createDocument(
                                    appContext.contentResolver,
                                    targetParent,
                                    mime,
                                    safeName
                                ) ?: throw IllegalStateException("No se pudo crear el archivo en el disco USB (SAF).")
                                val outStream = appContext.contentResolver.openOutputStream(createdUri, "w")
                                    ?: throw IllegalStateException("No se pudo abrir flujo de escritura en SAF.")
                                call.receiveStream().use { input ->
                                    outStream.use { out ->
                                        while (true) {
                                            val n = input.read(buf)
                                            if (n <= 0) break
                                            out.write(buf, 0, n)
                                            total += n
                                        }
                                        out.flush()
                                    }
                                }
                            } else {
                                val dir = File(libPath)
                                if (!dir.exists() || !dir.isDirectory) {
                                    throw IllegalStateException("La carpeta de biblioteca no está accesible: $libPath")
                                }
                                val partFile = File(dir, "$safeName.gamefin.part")
                                val finalFile = File(dir, safeName)
                                val appendMode = reqOffset > 0L && partFile.exists() && partFile.length() == reqOffset
                                if (appendMode) total = reqOffset
                                call.receiveStream().use { input ->
                                    FileOutputStream(partFile, appendMode).use { out ->
                                        while (true) {
                                            val n = input.read(buf)
                                            if (n <= 0) break
                                            out.write(buf, 0, n)
                                            total += n
                                        }
                                        out.flush()
                                    }
                                }
                                if (finalFile.exists()) finalFile.delete()
                                if (!partFile.renameTo(finalFile)) {
                                    throw IllegalStateException("No se pudo mover el archivo temporal a $safeName")
                                }
                            }
                            total
                        }
                        val scanResult = runCatching { LibraryScanner.scanLibrary(db, id) }.getOrNull()
                        call.respondJson(
                            JSONObject().apply {
                                put("ok", true)
                                put("filename", safeName)
                                put("size_bytes", writtenBytes)
                                if (scanResult != null) put("scanResult", scanResult)
                            }
                        )
                    } catch (e: Exception) {
                        call.respondJson(
                            JSONObject().put("error", e.message ?: "Error al recibir archivo"),
                            HttpStatusCode.InternalServerError
                        )
                    }
                }

                post("/api/maintenance/clean-orphans") {
                    if (!call.checkLanPin()) return@post
                    val libs = db.listLibraries()
                    var count = 0
                    var freedBytes = 0L
                    for (i in 0 until libs.length()) {
                        val libPath = libs.optJSONObject(i)?.optString("path", "")?.trim() ?: ""
                        if (libPath.isEmpty() || StorageHelper.isContentUri(libPath)) continue
                        val dir = File(libPath)
                        if (!dir.exists() || !dir.isDirectory) continue
                        dir.listFiles()?.forEach { f ->
                            if (f.isFile && (f.name.endsWith(".gamefin.part", true) || f.name.endsWith(".zip.part", true))) {
                                val sz = f.length()
                                if (f.delete()) {
                                    count++
                                    freedBytes += sz
                                }
                            }
                        }
                    }
                    call.respondJson(
                        JSONObject().apply {
                            put("ok", true)
                            put("count", count)
                            put("freed_bytes", freedBytes)
                        }
                    )
                }

                post("/api/libraries/scan-all") {
                    call.respondJson(JSONObject().put("results", LibraryScanner.scanAll(db)))
                }

                // Games
                get("/api/games") {
                    val q = call.request.queryParameters["q"]
                    val libId = call.request.queryParameters["library_id"]?.toLongOrNull()
                    val gameType = call.request.queryParameters["game_type"]
                    val platform = call.request.queryParameters["platform"]
                    val fav = call.request.queryParameters["favorite"] in listOf("1", "true")
                    val sort = call.request.queryParameters["sort"]
                    val uid = call.request.headers["X-GameFin-User"]?.toLongOrNull()
                    call.respondJson(
                        JSONObject().put("games", db.listGames(q, libId, gameType, platform, fav, sort, uid))
                    )
                }

                get("/api/games/{id}") {
                    val id = call.parameters["id"]?.toLongOrNull() ?: 0L
                    val uid = call.request.headers["X-GameFin-User"]?.toLongOrNull()
                    val detail = db.getGameDetail(id, uid)
                    if (detail == null) {
                        call.respondJson(JSONObject().put("error", "Juego no encontrado."), HttpStatusCode.NotFound)
                    } else {
                        call.respondJson(detail)
                    }
                }

                patch("/api/games/{id}") {
                    val id = call.parameters["id"]?.toLongOrNull() ?: 0L
                    val uid = call.request.headers["X-GameFin-User"]?.toLongOrNull()
                    val body = JSONObject(call.receiveText().ifBlank { "{}" })
                    val updated = db.updateGame(id, body, uid)
                    if (updated == null) {
                        call.respondJson(JSONObject().put("error", "Juego no encontrado."), HttpStatusCode.NotFound)
                    } else {
                        call.respondJson(JSONObject().put("game", updated))
                    }
                }

                post("/api/games/{id}/cover") {
                    val id = call.parameters["id"]?.toLongOrNull() ?: 0L
                    if (db.getGameRow(id) == null) {
                        call.respondJson(JSONObject().put("error", "Juego no encontrado."), HttpStatusCode.NotFound)
                        return@post
                    }
                    var coverUrl = ""
                    call.receiveMultipart().forEachPart { part ->
                        if (part is PartData.FileItem && coverUrl.isEmpty()) {
                            val orig = part.originalFileName ?: "cover.jpg"
                            val ext = orig.substringAfterLast('.', "jpg").lowercase()
                            val destName = "game_${id}_${System.currentTimeMillis()}.$ext"
                            val destFile = File(coversDir, destName)
                            part.streamProvider().use { input ->
                                FileOutputStream(destFile).use { output -> input.copyTo(output) }
                            }
                            coverUrl = "/api/covers/$destName"
                        }
                        part.dispose()
                    }
                    if (coverUrl.isEmpty()) {
                        call.respondJson(JSONObject().put("error", "No se recibió imagen."), HttpStatusCode.BadRequest)
                    } else {
                        db.updateGame(id, JSONObject().put("cover_url", coverUrl))
                        call.respondJson(JSONObject().put("cover_url", coverUrl))
                    }
                }

                get("/api/games/{id}/cover") {
                    val id = call.parameters["id"]?.toLongOrNull() ?: 0L
                    val game = db.getGameRow(id)
                    val path = game?.optString("local_cover_path", "") ?: ""
                    if (StorageHelper.isContentUri(path)) {
                        val bytes = appContext.contentResolver.openInputStream(Uri.parse(path))?.use { it.readBytes() }
                        if (bytes == null) {
                            call.respondJson(JSONObject().put("error", "Carátula no encontrada."), HttpStatusCode.NotFound)
                        } else {
                            call.respondBytes(bytes, ContentType.Image.JPEG)
                        }
                        return@get
                    }
                    val file = if (path.isNotEmpty()) File(path) else null
                    if (file == null || !file.exists()) {
                        call.respondJson(JSONObject().put("error", "Carátula no encontrada."), HttpStatusCode.NotFound)
                    } else {
                        call.respondFile(file)
                    }
                }

                get("/api/covers/{name}") {
                    val name = call.parameters["name"] ?: ""
                    val file = File(coversDir, File(name).name)
                    if (!file.exists()) {
                        call.respondJson(JSONObject().put("error", "Imagen no encontrada."), HttpStatusCode.NotFound)
                    } else {
                        call.respondFile(file)
                    }
                }

                get("/api/metadata/search") {
                    val q = call.request.queryParameters["q"]?.trim() ?: ""
                    val provider = (call.request.queryParameters["provider"] ?: "steam").lowercase()
                    if (q.isEmpty()) {
                        call.respondJson(JSONObject().put("error", "Falta parámetro q"), HttpStatusCode.BadRequest)
                        return@get
                    }
                    try {
                        val out = when (provider) {
                            "steamgriddb" -> searchSteamGridDb(q)
                            "rawg" -> searchRawg(q)
                            else -> searchSteam(q)
                        }
                        call.respondJson(JSONObject().apply {
                            put("provider", provider)
                            put("results", out)
                        })
                    } catch (e: Exception) {
                        call.respondJson(JSONObject().put("error", e.message ?: "Error buscando metadatos"), HttpStatusCode.BadRequest)
                    }
                }

                post("/api/games/auto-covers") {
                    val games = db.listGames(null, null, null, null, false, "title")
                    var checked = 0
                    var updated = 0
                    val errors = JSONArray()
                    val hasSgdb = db.getSetting("steamgriddb_api_key", "").isNotBlank()
                    for (i in 0 until games.length()) {
                        val g = games.getJSONObject(i)
                        if (g.optBoolean("is_missing", false)) continue
                        if (g.optString("cover_url", "").isNotBlank() || g.optString("local_cover_path", "").isNotBlank()) continue
                        checked++
                        try {
                            var top: JSONObject? = null
                            if (hasSgdb) {
                                try {
                                    val sgHits = searchSteamGridDb(g.getString("title"))
                                    if (sgHits.length() > 0 && sgHits.getJSONObject(0).optString("cover_url", "").isNotBlank()) {
                                        top = sgHits.getJSONObject(0)
                                    }
                                } catch (_: Exception) {
                                }
                            }
                            if (top == null) {
                                val hits = searchSteam(g.getString("title"))
                                if (hits.length() > 0) top = hits.getJSONObject(0)
                            }
                            if (top != null && top.optString("cover_url", "").isNotBlank()) {
                                val patch = JSONObject().apply {
                                    put("cover_url", top.optString("cover_url", ""))
                                    put("backdrop_url", top.optString("backdrop_url", ""))
                                    if (g.optString("genres", "").isBlank()) put("genres", top.optString("genres", ""))
                                    if (g.optString("description", "").isBlank()) put("description", top.optString("description", ""))
                                    if (g.isNull("release_year") && !top.isNull("release_year")) {
                                        put("release_year", top.optInt("release_year"))
                                    }
                                }
                                db.updateGame(g.getLong("id"), patch)
                                updated++
                            }
                        } catch (e: Exception) {
                            errors.put(JSONObject().put("id", g.getLong("id")).put("error", e.message ?: ""))
                        }
                    }
                    call.respondJson(JSONObject().apply {
                        put("checked", checked)
                        put("updated", updated)
                        put("errors", errors)
                    })
                }

                // Auto-detect genre tags for all games missing genres (Steam Store + smart title dictionary)
                post("/api/games/auto-tags") {
                    val games = db.listGames(null, null, null, null, false, "title")
                    var checked = 0
                    var updated = 0
                    for (i in 0 until games.length()) {
                        val g = games.getJSONObject(i)
                        if (g.optBoolean("is_missing", false)) continue
                        if (g.optString("genres", "").isNotBlank()) continue
                        checked++
                        val title = g.optString("title", "").trim()
                        if (title.isEmpty()) continue
                        val rawList = mutableListOf<String>()
                        try {
                            val hits = searchSteam(title)
                            if (hits.length() > 0) {
                                val gStr = hits.getJSONObject(0).optString("genres", "")
                                if (gStr.isNotBlank()) {
                                    rawList.addAll(gStr.split(',').map { it.trim() }.filter { it.isNotEmpty() })
                                }
                            }
                        } catch (_: Exception) {}
                        val fromTitle = LibraryScanner.inferGenresFromTitle(title)
                        if (fromTitle.isNotBlank()) {
                            rawList.addAll(fromTitle.split(',').map { it.trim() }.filter { it.isNotEmpty() })
                        }
                        val normalized = LibraryScanner.normalizeGenresList(rawList)
                        if (normalized.isNotBlank()) {
                            db.updateGame(g.getLong("id"), JSONObject().put("genres", normalized))
                            updated++
                        }
                    }
                    call.respondJson(JSONObject().apply {
                        put("ok", true)
                        put("checked", checked)
                        put("updated", updated)
                    })
                }

                post("/api/games/{id}/ai/clean-name") {
                    val id = call.parameters["id"]?.toLongOrNull() ?: 0L
                    val game = db.getGameRow(id)
                    if (game == null) {
                        call.respondJson(JSONObject().put("error", "Juego no encontrado."), HttpStatusCode.NotFound)
                        return@post
                    }
                    try {
                        val body = JSONObject(call.receiveText().ifBlank { "{}" })
                        val rawName = game.optString("rel_path", "").ifBlank { game.optString("title", "") }
                        val cleaned = AiAssistant.cleanGameName(db, rawName, game.optString("platform", ""))
                        if (body.optBoolean("apply", true)) {
                            val patch = JSONObject().apply {
                                put("title", cleaned.optString("title", game.optString("title")))
                                put("platform", cleaned.optString("platform", game.optString("platform", "PC")))
                                if (game.isNull("release_year") && !cleaned.isNull("release_year")) {
                                    put("release_year", cleaned.optInt("release_year"))
                                }
                                if (game.optString("genres", "").isBlank() && cleaned.optString("genres", "").isNotBlank()) {
                                    put("genres", cleaned.optString("genres"))
                                }
                            }
                            db.updateGame(id, patch)
                        }
                        call.respondJson(JSONObject().apply {
                            put("ok", true)
                            put("cleaned", cleaned)
                            put("game", db.getGameRow(id))
                        })
                    } catch (e: Exception) {
                        call.respondJson(JSONObject().put("error", e.message ?: "Error limpiando nombre con IA"), HttpStatusCode.BadRequest)
                    }
                }

                post("/api/games/ai/clean-names-batch") {
                    val uid = call.request.headers["X-GameFin-User"]?.toLongOrNull()
                    if (db.hasAnyUsers() && !db.isAdminUser(uid)) {
                        call.respondJson(JSONObject().put("error", "Solo el administrador puede limpiar nombres en lote."), HttpStatusCode.Forbidden)
                        return@post
                    }
                    try {
                        val body = JSONObject(call.receiveText().ifBlank { "{}" })
                        val limit = body.optInt("limit", 20).coerceIn(1, 30)
                        val games = db.listGames(null, null, null, null, false, "recent")
                        var checked = 0
                        var updated = 0
                        val errors = JSONArray()
                        for (i in 0 until minOf(games.length(), limit)) {
                            val g = games.getJSONObject(i)
                            if (g.optBoolean("is_missing", false)) continue
                            checked++
                            try {
                                val rawName = g.optString("rel_path", "").ifBlank { g.optString("title", "") }
                                val cleaned = AiAssistant.cleanGameName(db, rawName, g.optString("platform", ""))
                                val newTitle = cleaned.optString("title", "")
                                if (newTitle.isNotBlank() && (newTitle != g.optString("title") || (g.optString("genres", "").isBlank() && cleaned.optString("genres", "").isNotBlank()))) {
                                    val patch = JSONObject().apply {
                                        put("title", newTitle)
                                        put("platform", cleaned.optString("platform", g.optString("platform", "PC")))
                                        if (g.isNull("release_year") && !cleaned.isNull("release_year")) {
                                            put("release_year", cleaned.optInt("release_year"))
                                        }
                                        if (g.optString("genres", "").isBlank() && cleaned.optString("genres", "").isNotBlank()) {
                                            put("genres", cleaned.optString("genres"))
                                        }
                                    }
                                    db.updateGame(g.getLong("id"), patch)
                                    updated++
                                }
                            } catch (e: Exception) {
                                val msg = e.message ?: ""
                                errors.put(JSONObject().put("id", g.getLong("id")).put("error", msg))
                                if (msg.contains("401") || msg.contains("403") || msg.contains("desactivado")) break
                            }
                        }
                        call.respondJson(JSONObject().apply {
                            put("ok", true)
                            put("checked", checked)
                            put("updated", updated)
                            put("errors", errors)
                        })
                    } catch (e: Exception) {
                        call.respondJson(JSONObject().put("error", e.message ?: "Error en limpieza por lote"), HttpStatusCode.BadRequest)
                    }
                }

                post("/api/games/{id}/ai/improve-metadata") {
                    val id = call.parameters["id"]?.toLongOrNull() ?: 0L
                    val game = db.getGameRow(id)
                    if (game == null) {
                        call.respondJson(JSONObject().put("error", "Juego no encontrado."), HttpStatusCode.NotFound)
                        return@post
                    }
                    try {
                        val rawName = game.optString("rel_path", "").ifBlank { game.optString("title", "") }
                        val cleaned = AiAssistant.cleanGameName(db, rawName, game.optString("platform", ""))
                        val targetTitle = cleaned.optString("title", "").ifBlank { game.optString("title", "") }
                        val targetPlatform = cleaned.optString("platform", "").ifBlank { game.optString("platform", "PC") }

                        var coverUrl = game.optString("cover_url", "")
                        var backdropUrl = game.optString("backdrop_url", "")
                        var steamDesc = game.optString("description", "")
                        var releaseYear = if (!game.isNull("release_year")) game.optInt("release_year", 0) else cleaned.optInt("release_year", 0)

                        if (coverUrl.isBlank() && db.getSetting("steamgriddb_api_key", "").isNotBlank()) {
                            runCatching {
                                val sg = searchSteamGridDb(targetTitle)
                                if (sg.length() > 0) {
                                    val first = sg.getJSONObject(0)
                                    if (first.optString("cover_url", "").isNotBlank()) coverUrl = first.optString("cover_url")
                                    if (backdropUrl.isBlank()) backdropUrl = first.optString("backdrop_url", "")
                                }
                            }
                        }
                        runCatching {
                            val st = searchSteam(targetTitle)
                            if (st.length() > 0) {
                                val first = st.getJSONObject(0)
                                if (coverUrl.isBlank()) coverUrl = first.optString("cover_url", "")
                                if (backdropUrl.isBlank()) backdropUrl = first.optString("backdrop_url", "")
                                if (steamDesc.isBlank()) steamDesc = first.optString("description", "")
                                if (releaseYear <= 1970 && !first.isNull("release_year")) releaseYear = first.optInt("release_year", 0)
                            }
                        }

                        val aiMeta = AiAssistant.generateSpanishSynopsis(db, targetTitle, steamDesc, targetPlatform)
                        val finalDesc = aiMeta.optString("description", "").ifBlank { steamDesc }
                        val finalGenres = aiMeta.optString("genres", "").ifBlank { cleaned.optString("genres", "").ifBlank { game.optString("genres", "") } }
                        if (releaseYear <= 1970 && !aiMeta.isNull("release_year")) releaseYear = aiMeta.optInt("release_year", 0)

                        val patch = JSONObject().apply {
                            put("title", targetTitle)
                            put("platform", targetPlatform)
                            if (coverUrl.isNotBlank()) put("cover_url", coverUrl)
                            if (backdropUrl.isNotBlank()) put("backdrop_url", backdropUrl)
                            if (finalDesc.isNotBlank()) put("description", finalDesc)
                            if (finalGenres.isNotBlank()) put("genres", finalGenres)
                            if (releaseYear > 1970) put("release_year", releaseYear)
                        }
                        db.updateGame(id, patch)
                        call.respondJson(JSONObject().put("ok", true).put("game", db.getGameRow(id)))
                    } catch (e: Exception) {
                        call.respondJson(JSONObject().put("error", e.message ?: "Error mejorando metadatos con IA"), HttpStatusCode.BadRequest)
                    }
                }

                post("/api/games/{id}/ai/suggest-saves") {
                    val id = call.parameters["id"]?.toLongOrNull() ?: 0L
                    val game = db.getGameRow(id)
                    if (game == null) {
                        call.respondJson(JSONObject().put("error", "Juego no encontrado."), HttpStatusCode.NotFound)
                        return@post
                    }
                    try {
                        val suggestions = AiAssistant.suggestSavePaths(db, game.optString("title", ""), game.optString("platform", "PC"))
                        call.respondJson(JSONObject().put("ok", true).put("suggestions", suggestions))
                    } catch (e: Exception) {
                        call.respondJson(JSONObject().put("error", e.message ?: "Error sugiriendo rutas con IA"), HttpStatusCode.BadRequest)
                    }
                }

                // Downloads (HTTP Range via PartialContent + streaming ZIP for folders + SAF USB support)
                get("/api/files/{fileId}/download") {
                    val fileId = call.parameters["fileId"]?.toLongOrNull() ?: 0L
                    val row = db.getGameFile(fileId)
                    val absPath = row?.optString("abs_path", "") ?: ""
                    if (StorageHelper.isContentUri(absPath)) {
                        val fileName = row?.optString("file_name", "archivo.bin") ?: "archivo.bin"
                        val size = row?.optLong("size_bytes", 0L) ?: 0L
                        val ins = appContext.contentResolver.openInputStream(Uri.parse(absPath))
                        if (ins == null) {
                            call.respondJson(JSONObject().put("error", "Archivo USB SAF no disponible."), HttpStatusCode.NotFound)
                            return@get
                        }
                        call.response.header(
                            HttpHeaders.ContentDisposition,
                            ContentDisposition.Attachment.withParameter(ContentDisposition.Parameters.FileName, fileName).toString()
                        )
                        if (size > 0L) call.response.header(HttpHeaders.ContentLength, size.toString())
                        call.respondOutputStream(ContentType.Application.OctetStream) {
                            ins.use { it.copyTo(this, 64 * 1024) }
                        }
                        return@get
                    }

                    val file = if (absPath.isNotEmpty()) File(absPath) else null
                    if (file == null || !file.exists()) {
                        call.respondJson(JSONObject().put("error", "Archivo no encontrado en disco."), HttpStatusCode.NotFound)
                        return@get
                    }
                    call.response.header(
                        HttpHeaders.ContentDisposition,
                        ContentDisposition.Attachment.withParameter(ContentDisposition.Parameters.FileName, file.name).toString()
                    )
                    call.respondFile(file)
                }

                get("/api/games/{id}/drive-download-info") {
                    val id = call.parameters["id"]?.toLongOrNull() ?: 0L
                    val detail = db.getGameDetail(id)
                    val game = detail?.optJSONObject("game")
                    if (game == null) {
                        call.respondJson(JSONObject().put("error", "Juego no encontrado."), HttpStatusCode.NotFound)
                        return@get
                    }
                    val absPath = game.optString("abs_path", "")
                    val filesArr = detail.optJSONArray("files") ?: JSONArray()
                    var targetUri = ""
                    var targetName = game.optString("rel_path", "")
                    var targetSize = game.optLong("size_bytes", 0L)
                    if (game.optString("entry_type") == "file" && absPath.startsWith("gdrive://", ignoreCase = true)) {
                        targetUri = absPath
                        if (filesArr.length() > 0) {
                            val f0 = filesArr.getJSONObject(0)
                            if (f0.optString("file_name").isNotBlank()) targetName = f0.optString("file_name")
                            if (f0.optLong("size_bytes", 0L) > 0L) targetSize = f0.optLong("size_bytes")
                        }
                    } else {
                        for (i in 0 until filesArr.length()) {
                            val f = filesArr.getJSONObject(i)
                            val fa = f.optString("abs_path", "")
                            if (fa.startsWith("gdrive://", ignoreCase = true)) {
                                targetUri = fa
                                targetName = f.optString("file_name", targetName)
                                targetSize = f.optLong("size_bytes", targetSize)
                                break
                            }
                        }
                    }
                    if (targetUri.isEmpty()) {
                        call.respondJson(JSONObject().put("error", "Este juego no está alojado en Google Drive."), HttpStatusCode.BadRequest)
                        return@get
                    }
                    try {
                        val driveFileId = DriveSyncManager.extractFolderId(targetUri)
                        val token = DriveSyncManager.getFreshAccessToken(db, null)
                        val downloadUrl = "https://www.googleapis.com/drive/v3/files/${URLEncoder.encode(driveFileId, "UTF-8")}?alt=media&acknowledgeAbuse=true"
                        call.respondJson(JSONObject().apply {
                            put("ok", true)
                            put("drive_file_id", driveFileId)
                            put("file_name", targetName.ifBlank { sanitizeFileName(game.optString("title", "game")) + ".zip" })
                            put("size_bytes", targetSize)
                            put("access_token", token)
                            put("download_url", downloadUrl)
                        })
                    } catch (e: Exception) {
                        call.respondJson(JSONObject().put("error", e.message ?: "No se pudo preparar descarga de Google Drive"), HttpStatusCode.BadGateway)
                    }
                }

                get("/api/games/{id}/download") {
                    val id = call.parameters["id"]?.toLongOrNull() ?: 0L
                    val game = db.getGameRow(id)
                    val absPath = game?.optString("abs_path", "") ?: ""
                    if (game != null && StorageHelper.isContentUri(absPath)) {
                        val info = StorageHelper.getSafInfo(appContext, absPath)
                        if (info == null) {
                            call.respondJson(JSONObject().put("error", "Archivo o carpeta USB SAF no disponible."), HttpStatusCode.NotFound)
                            return@get
                        }
                        if (!info.isDir) {
                            val ins = appContext.contentResolver.openInputStream(Uri.parse(absPath))
                            if (ins == null) {
                                call.respondJson(JSONObject().put("error", "No se pudo abrir archivo en USB SAF."), HttpStatusCode.NotFound)
                                return@get
                            }
                            call.response.header(
                                HttpHeaders.ContentDisposition,
                                ContentDisposition.Attachment.withParameter(ContentDisposition.Parameters.FileName, info.name).toString()
                            )
                            if (info.size > 0L) call.response.header(HttpHeaders.ContentLength, info.size.toString())
                            call.respondOutputStream(ContentType.Application.OctetStream) {
                                ins.use { it.copyTo(this, 64 * 1024) }
                            }
                        } else {
                            val safeName = sanitizeFileName(game.optString("title", "game")) + ".zip"
                            call.response.header(
                                HttpHeaders.ContentDisposition,
                                ContentDisposition.Attachment.withParameter(ContentDisposition.Parameters.FileName, safeName).toString()
                            )
                            call.respondOutputStream(ContentType.Application.Zip) {
                                ZipOutputStream(this).use { zos ->
                                    zos.setLevel(0)
                                    val rootPrefix = sanitizeFileName(game.optString("title", "game"))
                                    StorageHelper.addSafDirToZip(appContext, zos, absPath, rootPrefix)
                                }
                            }
                        }
                        return@get
                    }

                    val target = if (absPath.isNotEmpty()) File(absPath) else null
                    if (game == null || target == null || !target.exists()) {
                        call.respondJson(JSONObject().put("error", "Archivo o carpeta del juego no encontrado."), HttpStatusCode.NotFound)
                        return@get
                    }
                    if (target.isFile) {
                        call.response.header(
                            HttpHeaders.ContentDisposition,
                            ContentDisposition.Attachment.withParameter(ContentDisposition.Parameters.FileName, target.name).toString()
                        )
                        call.respondFile(target)
                    } else {
                        val safeName = sanitizeFileName(game.optString("title", "game")) + ".zip"
                        call.response.header(
                            HttpHeaders.ContentDisposition,
                            ContentDisposition.Attachment.withParameter(ContentDisposition.Parameters.FileName, safeName).toString()
                        )
                        call.respondOutputStream(ContentType.Application.Zip) {
                            ZipOutputStream(this).use { zos ->
                                zos.setLevel(0)
                                val rootPrefix = sanitizeFileName(game.optString("title", "game"))
                                addDirToZip(zos, target, rootPrefix)
                            }
                        }
                    }
                }

                // Cloud Saves (Local + Google Drive Mirror)
                get("/api/saves") {
                    val limit = (call.request.queryParameters["limit"]?.toIntOrNull() ?: 50).coerceAtMost(200)
                    val uid = call.request.headers["X-GameFin-User"]?.toLongOrNull()
                    call.respondJson(JSONObject().put("saves", db.listAllSaves(limit, uid)))
                }

                get("/api/games/{id}/saves") {
                    val id = call.parameters["id"]?.toLongOrNull() ?: 0L
                    val uid = call.request.headers["X-GameFin-User"]?.toLongOrNull()
                    val game = db.getGameRow(id)
                    if (game == null) {
                        call.respondJson(JSONObject().put("error", "Juego no encontrado."), HttpStatusCode.NotFound)
                        return@get
                    }
                    call.respondJson(
                        JSONObject().apply {
                            put("game", game)
                            put("saves", db.listGameSaves(id, uid))
                        }
                    )
                }

                post("/api/games/{id}/saves") {
                    val id = call.parameters["id"]?.toLongOrNull() ?: 0L
                    val uid = call.request.headers["X-GameFin-User"]?.toLongOrNull()
                    val game = db.getGameRow(id)
                    if (game == null) {
                        call.respondJson(JSONObject().put("error", "Juego no encontrado."), HttpStatusCode.NotFound)
                        return@post
                    }
                    var slotName = "Principal"
                    var deviceName = "Web"
                    var notes = ""
                    var origName = ""
                    var storedPath = ""
                    var sizeBytes = 0L
                    var sha256 = ""

                    val gameSaveDir = File(savesDir, "game_$id").apply { mkdirs() }
                    call.receiveMultipart().forEachPart { part ->
                        when (part) {
                            is PartData.FormItem -> {
                                when (part.name) {
                                    "slot_name" -> if (part.value.isNotBlank()) slotName = part.value.trim()
                                    "device_name" -> if (part.value.isNotBlank()) deviceName = part.value.trim()
                                    "notes" -> notes = part.value.trim()
                                }
                            }
                            is PartData.FileItem -> {
                                if (storedPath.isEmpty()) {
                                    origName = part.originalFileName ?: "save.zip"
                                    val safe = sanitizeFileName(origName)
                                    val destFile = File(gameSaveDir, "${System.currentTimeMillis()}_$safe")
                                    val md = MessageDigest.getInstance("SHA-256")
                                    part.streamProvider().use { input ->
                                        DigestInputStream(input, md).use { dis ->
                                            FileOutputStream(destFile).use { out ->
                                                sizeBytes = dis.copyTo(out)
                                            }
                                        }
                                    }
                                    sha256 = md.digest().joinToString("") { "%02x".format(it) }
                                    storedPath = destFile.absolutePath
                                }
                            }
                            else -> {}
                        }
                        part.dispose()
                    }

                    if (storedPath.isEmpty()) {
                        call.respondJson(JSONObject().put("error", "No se recibió archivo de partida."), HttpStatusCode.BadRequest)
                        return@post
                    }

                    var driveFileId = ""
                    var driveUrl = ""
                    var driveError = ""
                    try {
                        val res = DriveSyncManager.uploadSave(
                            db, File(storedPath), origName, game.optString("title", "Game"), slotName, sha256, uid
                        )
                        if (res != null) {
                            driveFileId = res.first
                            driveUrl = res.second
                        }
                    } catch (e: Exception) {
                        driveError = e.message ?: "Error subiendo a Google Drive"
                    }

                    val save = db.insertSave(
                        id, slotName, deviceName, origName, storedPath, sizeBytes, sha256, notes, driveFileId, driveUrl, uid
                    )
                    call.respondJson(
                        JSONObject().apply {
                            put("save", save)
                            put("drive_synced", driveFileId.isNotEmpty())
                            if (driveError.isNotEmpty()) put("drive_error", driveError)
                        },
                        HttpStatusCode.Created
                    )
                }

                get("/api/saves/{saveId}/download") {
                    val saveId = call.parameters["saveId"]?.toLongOrNull() ?: 0L
                    val uid = call.request.headers["X-GameFin-User"]?.toLongOrNull()
                    val sourcePref = call.request.queryParameters["source"] ?: "auto"
                    val save = db.getSave(saveId)
                    if (save == null) {
                        call.respondJson(JSONObject().put("error", "Partida guardada no encontrada."), HttpStatusCode.NotFound)
                        return@get
                    }
                    val saveOwnerId = if (save.isNull("user_id")) null else save.optLong("user_id", 0L).takeIf { it > 0L }
                    if (uid != null && saveOwnerId != null && saveOwnerId != uid) {
                        call.respondJson(JSONObject().put("error", "Esta partida pertenece a otro perfil."), HttpStatusCode.Forbidden)
                        return@get
                    }
                    val effectiveUid = uid ?: saveOwnerId

                    val driveId = save.optString("drive_file_id", "")
                    val driveCfg = DriveSyncManager.getConfig(db, effectiveUid)
                    val shouldTryDrive = driveId.isNotEmpty() &&
                        (sourcePref == "drive" || (sourcePref == "auto" && driveCfg.enabled && driveCfg.preferRestore))

                    val fileName = save.optString("file_name", "save.zip")
                    if (shouldTryDrive) {
                        try {
                            val bytes = DriveSyncManager.downloadSave(db, driveId, effectiveUid)
                            if (bytes != null) {
                                call.response.header("X-GameFin-Source", "google-drive")
                                call.response.header(
                                    HttpHeaders.ContentDisposition,
                                    ContentDisposition.Attachment.withParameter(ContentDisposition.Parameters.FileName, fileName).toString()
                                )
                                call.respondBytes(bytes, ContentType.Application.OctetStream)
                                return@get
                            }
                        } catch (e: Exception) {
                            if (sourcePref == "drive") {
                                call.respondJson(JSONObject().put("error", "Error Drive: ${e.message}"), HttpStatusCode.BadGateway)
                                return@get
                            }
                        }
                    }

                    val file = File(save.getString("stored_path"))
                    if (!file.exists()) {
                        call.respondJson(JSONObject().put("error", "Archivo local de la partida no encontrado."), HttpStatusCode.NotFound)
                        return@get
                    }
                    call.response.header("X-GameFin-Source", "local-disk")
                    call.response.header(
                        HttpHeaders.ContentDisposition,
                        ContentDisposition.Attachment.withParameter(ContentDisposition.Parameters.FileName, fileName).toString()
                    )
                    call.respondFile(file)
                }

                delete("/api/saves/{saveId}") {
                    val saveId = call.parameters["saveId"]?.toLongOrNull() ?: 0L
                    val uid = call.request.headers["X-GameFin-User"]?.toLongOrNull()
                    val save = db.getSave(saveId)
                    if (save == null) {
                        call.respondJson(JSONObject().put("error", "Partida guardada no encontrada."), HttpStatusCode.NotFound)
                        return@delete
                    }
                    val saveOwnerId = if (save.isNull("user_id")) null else save.optLong("user_id", 0L).takeIf { it > 0L }
                    if (uid != null && saveOwnerId != null && saveOwnerId != uid && !db.isAdminUser(uid)) {
                        call.respondJson(JSONObject().put("error", "No podés borrar una partida de otro perfil."), HttpStatusCode.Forbidden)
                        return@delete
                    }
                    runCatching { File(save.getString("stored_path")).delete() }
                    db.deleteSave(saveId)
                    call.respondJson(JSONObject().put("ok", true))
                }

                // Playtime, Collections, SHA-256 Integrity & Remote Install Queue (v0.8.0)
                post("/api/games/{id}/playtime") {
                    val id = call.parameters["id"]?.toLongOrNull() ?: 0L
                    val body = runCatching { JSONObject(call.receiveText()) }.getOrDefault(JSONObject())
                    val seconds = body.optLong("seconds", 0L).coerceAtLeast(0L)
                    val updated = db.addPlaytime(id, seconds)
                    if (updated == null) {
                        call.respondJson(JSONObject().put("error", "Juego no encontrado."), HttpStatusCode.NotFound)
                        return@post
                    }
                    call.respondJson(JSONObject().put("ok", true).put("game", updated))
                }

                patch("/api/games/{id}/collection") {
                    val id = call.parameters["id"]?.toLongOrNull() ?: 0L
                    val body = runCatching { JSONObject(call.receiveText()) }.getOrDefault(JSONObject())
                    val tag = body.optString("collection_tag", "").trim()
                    val updated = db.setCollectionTag(id, tag)
                    if (updated == null) {
                        call.respondJson(JSONObject().put("error", "Juego no encontrado."), HttpStatusCode.NotFound)
                        return@patch
                    }
                    call.respondJson(JSONObject().put("ok", true).put("game", updated))
                }

                post("/api/games/{id}/verify") {
                    val id = call.parameters["id"]?.toLongOrNull() ?: 0L
                    val game = db.getGameRow(id)
                    if (game == null) {
                        call.respondJson(JSONObject().put("error", "Juego no encontrado."), HttpStatusCode.NotFound)
                        return@post
                    }
                    val absPath = game.optString("abs_path", "")
                    if (game.optString("game_type") == "external" || absPath.isBlank()) {
                        call.respondJson(
                            JSONObject().put("error", "Este juego no tiene archivos en el disco del servidor."),
                            HttpStatusCode.BadRequest
                        )
                        return@post
                    }
                    fun shaStream(ins: java.io.InputStream): String {
                        val md = MessageDigest.getInstance("SHA-256")
                        val buf = ByteArray(64 * 1024)
                        ins.use { s ->
                            var len: Int
                            while (s.read(buf).also { len = it } > 0) md.update(buf, 0, len)
                        }
                        return md.digest().joinToString("") { "%02x".format(it) }
                    }
                    val computed: String
                    if (StorageHelper.isContentUri(absPath)) {
                        val info = StorageHelper.getSafInfo(appContext, absPath)
                        if (info == null) {
                            call.respondJson(JSONObject().put("error", "El archivo en el disco USB SAF no está disponible."), HttpStatusCode.BadRequest)
                            return@post
                        }
                        computed = if (!info.isDir) {
                            val ins = appContext.contentResolver.openInputStream(Uri.parse(absPath))
                                ?: throw IllegalStateException("No se pudo leer el archivo USB SAF")
                            shaStream(ins)
                        } else {
                            val entries = mutableListOf<Pair<String, String>>()
                            fun walkSaf(dirUri: String, prefix: String) {
                                StorageHelper.listSafChildren(appContext, dirUri).forEach { c ->
                                    if (c.name.startsWith(".")) return@forEach
                                    val rel = if (prefix.isEmpty()) c.name else "$prefix/${c.name}"
                                    if (c.isDir) walkSaf(c.uri, rel) else entries.add(rel to c.uri)
                                }
                            }
                            walkSaf(absPath, "")
                            entries.sortBy { it.first }
                            val master = MessageDigest.getInstance("SHA-256")
                            for ((rel, u) in entries) {
                                val ins = appContext.contentResolver.openInputStream(Uri.parse(u)) ?: continue
                                master.update("$rel:${shaStream(ins)}\n".toByteArray())
                            }
                            master.digest().joinToString("") { "%02x".format(it) }
                        }
                    } else {
                        val target = File(absPath)
                        if (!target.exists()) {
                            call.respondJson(
                                JSONObject().put("error", "Este juego no tiene archivos en el disco del servidor."),
                                HttpStatusCode.BadRequest
                            )
                            return@post
                        }
                        computed = if (target.isFile) {
                            shaStream(FileInputStream(target))
                        } else {
                            val files = mutableListOf<File>()
                            fun walk(d: File) {
                                d.listFiles()?.forEach { c ->
                                    if (c.name.startsWith(".")) return@forEach
                                    if (c.isDirectory) walk(c) else if (c.isFile) files.add(c)
                                }
                            }
                            walk(target)
                            files.sortBy { it.absolutePath }
                            val master = MessageDigest.getInstance("SHA-256")
                            for (f in files) {
                                val rel = f.relativeTo(target).path.replace("\\", "/")
                                master.update("$rel:${shaStream(FileInputStream(f))}\n".toByteArray())
                            }
                            master.digest().joinToString("") { "%02x".format(it) }
                        }
                    }
                    val expected = game.optString("sha256", "").trim()
                    if (expected.isEmpty()) {
                        db.setGameSha256(id, computed)
                        call.respondJson(
                            JSONObject()
                                .put("ok", true)
                                .put("status", "recorded")
                                .put("sha256", computed)
                                .put("message", "Huella SHA-256 calculada y guardada como referencia íntegra.")
                        )
                    } else {
                        val matches = expected == computed
                        call.respondJson(
                            JSONObject()
                                .put("ok", matches)
                                .put("status", if (matches) "verified" else "corrupted")
                                .put("sha256", computed)
                                .put("expected_sha256", expected)
                                .put(
                                    "message",
                                    if (matches) "✓ Integridad verificada: el respaldo coincide 100% con el SHA-256."
                                    else "⚠ ALERTA: el respaldo cambió o está corrupto."
                                )
                        )
                    }
                }

                post("/api/remote-queue") {
                    val body = runCatching { JSONObject(call.receiveText()) }.getOrDefault(JSONObject())
                    val gameId = body.optLong("game_id", 0L)
                    if (db.getGameRow(gameId) == null) {
                        call.respondJson(JSONObject().put("error", "Juego no encontrado."), HttpStatusCode.NotFound)
                        return@post
                    }
                    val item = db.enqueueRemoteTask(
                        gameId,
                        body.optString("target_device", "*"),
                        body.optString("action", "install")
                    )
                    call.respondJson(JSONObject().put("item", item), HttpStatusCode.Created)
                }

                get("/api/remote-queue") {
                    val device = call.request.queryParameters["device"] ?: ""
                    val status = call.request.queryParameters["status"] ?: "pending"
                    call.respondJson(JSONObject().put("items", db.listRemoteQueue(device, status)))
                }

                post("/api/remote-queue/{id}/ack") {
                    val id = call.parameters["id"]?.toLongOrNull() ?: 0L
                    val body = runCatching { JSONObject(call.receiveText()) }.getOrDefault(JSONObject())
                    val status = body.optString("status", "done")
                    if (!db.ackRemoteTask(id, status)) {
                        call.respondJson(JSONObject().put("error", "Tarea remota no encontrada."), HttpStatusCode.NotFound)
                        return@post
                    }
                    call.respondJson(JSONObject().put("ok", true).put("id", id).put("status", status))
                }

                // Embedded React Web UI served from Android assets/web/
                get("{...}") {
                    val reqPath = call.request.path().trimStart('/')
                    if (reqPath.startsWith("api/")) {
                        call.respondJson(JSONObject().put("error", "Endpoint no encontrado."), HttpStatusCode.NotFound)
                        return@get
                    }
                    val assetPath = if (reqPath.isEmpty()) "web/index.html" else "web/$reqPath"
                    val resolvedPath = try {
                        appContext.assets.open(assetPath).close()
                        assetPath
                    } catch (_: Exception) {
                        "web/index.html"
                    }
                    val bytes = appContext.assets.open(resolvedPath).use { it.readBytes() }
                    val contentType = when {
                        resolvedPath.endsWith(".html") -> ContentType.Text.Html
                        resolvedPath.endsWith(".js") -> ContentType.Application.JavaScript
                        resolvedPath.endsWith(".css") -> ContentType.Text.CSS
                        resolvedPath.endsWith(".svg") -> ContentType.Image.SVG
                        resolvedPath.endsWith(".png") -> ContentType.Image.PNG
                        resolvedPath.endsWith(".jpg") || resolvedPath.endsWith(".jpeg") -> ContentType.Image.JPEG
                        resolvedPath.endsWith(".json") -> ContentType.Application.Json
                        else -> ContentType.Application.OctetStream
                    }
                    call.respondBytes(bytes, contentType)
                }
            }
        }.start(wait = false)
    }

    fun stop() {
        engine?.stop(500, 1500)
        engine = null
    }

    private fun addDirToZip(zos: ZipOutputStream, dir: File, basePath: String) {
        val children = dir.listFiles() ?: return
        val buf = ByteArray(64 * 1024)
        for (child in children) {
            if (child.name.startsWith(".")) continue
            val entryPath = "$basePath/${child.name}"
            if (child.isDirectory) {
                addDirToZip(zos, child, entryPath)
            } else if (child.isFile) {
                zos.putNextEntry(ZipEntry(entryPath))
                FileInputStream(child).use { fis ->
                    var len: Int
                    while (fis.read(buf).also { len = it } > 0) {
                        zos.write(buf, 0, len)
                    }
                }
                zos.closeEntry()
            }
        }
    }

    private fun sanitizeFileName(name: String): String =
        name.replace(Regex("[^a-zA-Z0-9._\\-\\s]"), "_").replace(Regex("\\s+"), "_").take(120).ifBlank { "file" }

    private fun serializeSettings(userId: Long? = null): JSONObject {
        val drive = DriveSyncManager.getConfig(db, userId)
        return JSONObject().apply {
            put("server_name", db.getSetting("server_name", "GameFin Android"))
            put("version", GitHubUpdater.CURRENT_VERSION)
            put("lan_ip", GameFinService.getLocalIpAddress())
            put("port", port)
            put("discovery_port", LanDiscoveryResponder.DISCOVERY_PORT)
            put("github_repo", db.getSetting("github_repo", GitHubUpdater.DEFAULT_REPO))
            put("has_steam_key", db.getSetting("steam_api_key", "").isNotBlank())
            put("has_rawg_key", db.getSetting("rawg_api_key", "").isNotBlank())
            put("has_steamgriddb_key", db.getSetting("steamgriddb_api_key", "").isNotBlank())
            val aiCfg = AiAssistant.getConfig(db)
            put("ai_enabled", aiCfg.enabled)
            put("ai_provider", aiCfg.provider)
            put("ai_base_url", aiCfg.baseUrl)
            put("ai_model", aiCfg.model)
            put("has_ai_key", aiCfg.apiKey.isNotBlank())
            put("drive_enabled", drive.enabled)
            put("drive_prefer_restore", drive.preferRestore)
            put("drive_bridge_url", drive.bridgeUrl)
            put("has_drive_bridge_secret", drive.bridgeSecret.isNotBlank())
            put("has_drive_oauth_token", drive.oauthToken.isNotBlank())
            put("drive_folder_id", drive.folderId)
            put("drive_user_id", userId ?: JSONObject.NULL)
            put("lan_pin_enabled", db.getSetting("lan_pin", "").isNotBlank())
        }
    }

    private fun searchSteam(query: String): JSONArray {
        val encQ = URLEncoder.encode(query, "UTF-8")
        val conn = URL("https://store.steampowered.com/api/storesearch/?term=$encQ&l=spanish&cc=US")
            .openConnection() as HttpURLConnection
        conn.connectTimeout = 8000
        conn.readTimeout = 8000
        val raw = conn.inputStream.bufferedReader().use { it.readText() }
        val items = JSONObject(raw).optJSONArray("items") ?: JSONArray()
        val out = JSONArray()
        val limit = minOf(items.length(), 6)
        for (i in 0 until limit) {
            val item = items.getJSONObject(i)
            val appId = item.optLong("id")
            out.put(JSONObject().apply {
                put("source", if (db.getSetting("steam_api_key", "").isNotBlank()) "steam_api" else "steam_store")
                put("steam_appid", appId)
                put("title", item.optString("name"))
                put("release_year", JSONObject.NULL)
                put("cover_url", "https://cdn.cloudflare.steamstatic.com/steam/apps/$appId/library_600x900_2x.jpg")
                put("backdrop_url", "https://cdn.cloudflare.steamstatic.com/steam/apps/$appId/library_hero.jpg")
                put("header_url", item.optString("tiny_image", "https://cdn.cloudflare.steamstatic.com/steam/apps/$appId/header.jpg"))
                put("genres", "")
                put("description", "")
            })
        }
        return out
    }

    private fun searchRawg(query: String): JSONArray {
        val apiKey = db.getSetting("rawg_api_key", "")
        if (apiKey.isEmpty()) throw IllegalStateException("Configurá tu clave gratuita de RAWG en Ajustes.")
        val encQ = URLEncoder.encode(query, "UTF-8")
        val conn = URL("https://api.rawg.io/api/games?key=$apiKey&search=$encQ&page_size=5")
            .openConnection() as HttpURLConnection
        conn.connectTimeout = 8000
        conn.readTimeout = 8000
        val raw = conn.inputStream.bufferedReader().use { it.readText() }
        val items = JSONObject(raw).optJSONArray("results") ?: JSONArray()
        val out = JSONArray()
        for (i in 0 until items.length()) {
            val item = items.getJSONObject(i)
            val genresArr = item.optJSONArray("genres") ?: JSONArray()
            val genres = (0 until genresArr.length()).joinToString(", ") { idx ->
                genresArr.getJSONObject(idx).optString("name", "")
            }
            val rel = item.optString("released", "")
            out.put(JSONObject().apply {
                put("source", "rawg")
                put("rawg_id", item.optLong("id"))
                put("title", item.optString("name"))
                put("release_year", if (rel.length >= 4) rel.substring(0, 4).toIntOrNull() else JSONObject.NULL)
                put("cover_url", item.optString("background_image", ""))
                put("backdrop_url", item.optString("background_image", ""))
                put("genres", genres)
                put("description", "")
            })
        }
        return out
    }

    private fun sgdbGet(urlStr: String, apiKey: String): JSONObject? {
        val conn = URL(urlStr).openConnection() as HttpURLConnection
        conn.connectTimeout = 8000
        conn.readTimeout = 8000
        conn.setRequestProperty("Authorization", "Bearer $apiKey")
        conn.setRequestProperty("User-Agent", "GameFin-Server")
        val code = conn.responseCode
        if (code == 401 || code == 403) {
            throw IllegalStateException("Clave de SteamGridDB inválida o rechazada (HTTP $code).")
        }
        if (code !in 200..299) return null
        val raw = conn.inputStream.bufferedReader().use { it.readText() }
        return JSONObject(raw)
    }

    private fun searchSteamGridDb(query: String): JSONArray {
        val apiKey = db.getSetting("steamgriddb_api_key", "").trim()
        if (apiKey.isEmpty()) {
            throw IllegalStateException("Configurá tu clave de SteamGridDB en Ajustes → SteamGridDB API Key.")
        }
        val encQ = URLEncoder.encode(query, "UTF-8").replace("+", "%20")
        val searchObj = sgdbGet("https://www.steamgriddb.com/api/v2/search/autocomplete/$encQ", apiKey)
            ?: return JSONArray()
        val items = searchObj.optJSONArray("data") ?: JSONArray()
        val out = JSONArray()
        val limit = minOf(items.length(), 6)
        for (i in 0 until limit) {
            val g = items.getJSONObject(i)
            val gid = g.optLong("id")
            var coverUrl = ""
            var backdropUrl = ""
            try {
                val gObj = sgdbGet("https://www.steamgriddb.com/api/v2/grids/game/$gid?dimensions=600x900&limit=1", apiKey)
                coverUrl = gObj?.optJSONArray("data")?.optJSONObject(0)?.optString("url", "") ?: ""
                if (coverUrl.isEmpty()) {
                    val fgObj = sgdbGet("https://www.steamgriddb.com/api/v2/grids/game/$gid?limit=1", apiKey)
                    coverUrl = fgObj?.optJSONArray("data")?.optJSONObject(0)?.optString("url", "") ?: ""
                }
                val hObj = sgdbGet("https://www.steamgriddb.com/api/v2/heroes/game/$gid?limit=1", apiKey)
                backdropUrl = hObj?.optJSONArray("data")?.optJSONObject(0)?.optString("url", "") ?: ""
            } catch (_: Exception) {
            }
            val relSec = g.optLong("release_date", 0L)
            val year = if (relSec > 0L) {
                java.util.Calendar.getInstance(java.util.TimeZone.getTimeZone("UTC")).apply {
                    timeInMillis = relSec * 1000L
                }.get(java.util.Calendar.YEAR)
            } else null
            val typesArr = g.optJSONArray("types")
            val typesStr = if (typesArr != null && typesArr.length() > 0) {
                (0 until typesArr.length()).joinToString(", ") { typesArr.optString(it, "") }
            } else "SteamGridDB"
            out.put(JSONObject().apply {
                put("source", "steamgriddb")
                put("steamgriddb_id", gid)
                put("title", g.optString("name"))
                put("release_year", year ?: JSONObject.NULL)
                put("cover_url", coverUrl)
                put("backdrop_url", backdropUrl)
                put("header_url", coverUrl.ifBlank { backdropUrl })
                put("genres", typesStr)
                put("description", "")
            })
        }
        return out
    }

    private fun sha256Text(text: String): String {
        val md = MessageDigest.getInstance("SHA-256")
        return md.digest(text.toByteArray(Charsets.UTF_8)).joinToString("") { "%02x".format(it) }
    }

    private suspend fun ApplicationCall.respondJson(json: JSONObject, status: HttpStatusCode = HttpStatusCode.OK) {
        respondText(json.toString(), ContentType.Application.Json, status)
    }

    private suspend fun ApplicationCall.checkLanPin(): Boolean {
        val expected = db.getSetting("lan_pin", "").trim()
        if (expected.isEmpty()) return true
        val provided = (request.headers["X-GameFin-Pin"] ?: request.queryParameters["pin"] ?: "").trim()
        if (provided == expected) return true
        respondJson(
            JSONObject().put("error", "PIN LAN requerido o incorrecto (configuralo en GameFin Duo o enviá X-GameFin-Pin)."),
            HttpStatusCode.Unauthorized
        )
        return false
    }
}
