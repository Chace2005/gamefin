package com.gamefin.server

import android.content.Context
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
import io.ktor.server.request.receiveText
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
import java.net.HttpURLConnection
import java.net.URL
import java.net.URLEncoder
import java.security.DigestInputStream
import java.security.MessageDigest
import java.util.zip.ZipEntry
import java.util.zip.ZipOutputStream

class GameFinHttpServer(
    private val appContext: Context,
    private val port: Int = 8097
) {
    private val db = GameFinDb(appContext)
    private val coversDir = File(appContext.filesDir, "covers").apply { mkdirs() }
    private val savesDir = File(appContext.filesDir, "saves").apply { mkdirs() }
    private var engine: ApplicationEngine? = null

    fun start() {
        if (engine != null) return
        engine = embeddedServer(CIO, port = port, host = "0.0.0.0") {
            install(CORS) {
                anyHost()
                allowHeader(HttpHeaders.ContentType)
                allowHeader(HttpHeaders.Range)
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
                    call.respondJson(serializeSettings())
                }

                put("/api/settings") {
                    val body = JSONObject(call.receiveText().ifBlank { "{}" })
                    if (body.has("server_name")) {
                        val name = body.optString("server_name", "").trim()
                        if (name.isNotEmpty()) db.setSetting("server_name", name)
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
                    if (body.has("drive_enabled")) {
                        db.setSetting("drive_enabled", if (body.optBoolean("drive_enabled", false)) "1" else "0")
                    }
                    if (body.has("drive_prefer_restore")) {
                        db.setSetting("drive_prefer_restore", if (body.optBoolean("drive_prefer_restore", true)) "1" else "0")
                    }
                    if (body.has("drive_bridge_url")) {
                        db.setSetting("drive_bridge_url", body.optString("drive_bridge_url", "").trim())
                    }
                    if (body.has("drive_bridge_secret")) {
                        val sec = body.optString("drive_bridge_secret", "").trim()
                        if (sec.isNotEmpty()) db.setSetting("drive_bridge_secret", sec)
                    }
                    if (body.has("drive_oauth_token")) {
                        val tok = body.optString("drive_oauth_token", "").trim()
                        if (tok.isNotEmpty()) db.setSetting("drive_oauth_token", tok)
                    }
                    if (body.has("drive_folder_id")) {
                        db.setSetting("drive_folder_id", body.optString("drive_folder_id", "").trim())
                    }
                    call.respondJson(serializeSettings())
                }

                get("/api/update/check") {
                    try {
                        val repo = db.getSetting("github_repo", GitHubUpdater.DEFAULT_REPO)
                        call.respondJson(GitHubUpdater.checkUpdate(repo).toJson())
                    } catch (e: Exception) {
                        call.respondJson(JSONObject().put("error", e.message ?: "Error consultando GitHub"), HttpStatusCode.BadGateway)
                    }
                }

                get("/api/stats") {
                    call.respondJson(db.getStats())
                }

                // Libraries
                get("/api/libraries") {
                    call.respondJson(JSONObject().put("libraries", db.listLibraries()))
                }

                post("/api/libraries") {
                    val body = JSONObject(call.receiveText().ifBlank { "{}" })
                    val name = body.optString("name", "").trim()
                    val libPath = body.optString("path", "").trim()
                    val kind = body.optString("kind", "mixed")
                    val platformHint = body.optString("platform_hint", "").trim()

                    if (name.isEmpty() || libPath.isEmpty()) {
                        call.respondJson(JSONObject().put("error", "Los campos 'name' y 'path' son obligatorios."), HttpStatusCode.BadRequest)
                        return@post
                    }
                    val dir = File(libPath)
                    if (!dir.exists() || !dir.isDirectory) {
                        call.respondJson(
                            JSONObject().put("error", "La carpeta no existe o no es accesible: ${dir.absolutePath}"),
                            HttpStatusCode.BadRequest
                        )
                        return@post
                    }
                    try {
                        val id = db.insertLibrary(name, dir.absolutePath, kind, platformHint)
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

                delete("/api/libraries/{id}") {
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
                    call.respondJson(
                        JSONObject().put("games", db.listGames(q, libId, gameType, platform, fav, sort))
                    )
                }

                get("/api/games/{id}") {
                    val id = call.parameters["id"]?.toLongOrNull() ?: 0L
                    val detail = db.getGameDetail(id)
                    if (detail == null) {
                        call.respondJson(JSONObject().put("error", "Juego no encontrado."), HttpStatusCode.NotFound)
                    } else {
                        call.respondJson(detail)
                    }
                }

                patch("/api/games/{id}") {
                    val id = call.parameters["id"]?.toLongOrNull() ?: 0L
                    val body = JSONObject(call.receiveText().ifBlank { "{}" })
                    val updated = db.updateGame(id, body)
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
                        val out = if (provider == "rawg") searchRawg(q) else searchSteam(q)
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
                    for (i in 0 until games.length()) {
                        val g = games.getJSONObject(i)
                        if (g.optBoolean("is_missing", false)) continue
                        if (g.optString("cover_url", "").isNotBlank()) continue
                        checked++
                        try {
                            val hits = searchSteam(g.getString("title"))
                            if (hits.length() > 0) {
                                val top = hits.getJSONObject(0)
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

                // Downloads (HTTP Range via PartialContent + streaming ZIP for folders)
                get("/api/files/{fileId}/download") {
                    val fileId = call.parameters["fileId"]?.toLongOrNull() ?: 0L
                    val row = db.getGameFile(fileId)
                    val file = row?.let { File(it.getString("abs_path")) }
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

                get("/api/games/{id}/download") {
                    val id = call.parameters["id"]?.toLongOrNull() ?: 0L
                    val game = db.getGameRow(id)
                    val target = game?.let { File(it.getString("abs_path")) }
                    if (target == null || !target.exists()) {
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
                    call.respondJson(JSONObject().put("saves", db.listAllSaves(limit)))
                }

                get("/api/games/{id}/saves") {
                    val id = call.parameters["id"]?.toLongOrNull() ?: 0L
                    val game = db.getGameRow(id)
                    if (game == null) {
                        call.respondJson(JSONObject().put("error", "Juego no encontrado."), HttpStatusCode.NotFound)
                        return@get
                    }
                    call.respondJson(
                        JSONObject().apply {
                            put("game", game)
                            put("saves", db.listGameSaves(id))
                        }
                    )
                }

                post("/api/games/{id}/saves") {
                    val id = call.parameters["id"]?.toLongOrNull() ?: 0L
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
                            db, File(storedPath), origName, game.optString("title", "Game"), slotName, sha256
                        )
                        if (res != null) {
                            driveFileId = res.first
                            driveUrl = res.second
                        }
                    } catch (e: Exception) {
                        driveError = e.message ?: "Error subiendo a Google Drive"
                    }

                    val save = db.insertSave(
                        id, slotName, deviceName, origName, storedPath, sizeBytes, sha256, notes, driveFileId, driveUrl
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
                    val sourcePref = call.request.queryParameters["source"] ?: "auto"
                    val save = db.getSave(saveId)
                    if (save == null) {
                        call.respondJson(JSONObject().put("error", "Partida guardada no encontrada."), HttpStatusCode.NotFound)
                        return@get
                    }

                    val driveId = save.optString("drive_file_id", "")
                    val driveCfg = DriveSyncManager.getConfig(db)
                    val shouldTryDrive = driveId.isNotEmpty() &&
                        (sourcePref == "drive" || (sourcePref == "auto" && driveCfg.enabled && driveCfg.preferRestore))

                    val fileName = save.optString("file_name", "save.zip")
                    if (shouldTryDrive) {
                        try {
                            val bytes = DriveSyncManager.downloadSave(db, driveId)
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
                    val save = db.getSave(saveId)
                    if (save == null) {
                        call.respondJson(JSONObject().put("error", "Partida guardada no encontrada."), HttpStatusCode.NotFound)
                        return@delete
                    }
                    runCatching { File(save.getString("stored_path")).delete() }
                    db.deleteSave(saveId)
                    call.respondJson(JSONObject().put("ok", true))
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

    private fun serializeSettings(): JSONObject {
        val drive = DriveSyncManager.getConfig(db)
        return JSONObject().apply {
            put("server_name", db.getSetting("server_name", "GameFin Android"))
            put("version", GitHubUpdater.CURRENT_VERSION)
            put("lan_ip", GameFinService.getLocalIpAddress())
            put("port", port)
            put("discovery_port", LanDiscoveryResponder.DISCOVERY_PORT)
            put("github_repo", db.getSetting("github_repo", GitHubUpdater.DEFAULT_REPO))
            put("has_steam_key", db.getSetting("steam_api_key", "").isNotBlank())
            put("has_rawg_key", db.getSetting("rawg_api_key", "").isNotBlank())
            put("drive_enabled", drive.enabled)
            put("drive_prefer_restore", drive.preferRestore)
            put("drive_bridge_url", drive.bridgeUrl)
            put("has_drive_bridge_secret", drive.bridgeSecret.isNotBlank())
            put("has_drive_oauth_token", drive.oauthToken.isNotBlank())
            put("drive_folder_id", drive.folderId)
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

    private suspend fun ApplicationCall.respondJson(json: JSONObject, status: HttpStatusCode = HttpStatusCode.OK) {
        respondText(json.toString(), ContentType.Application.Json, status)
    }
}
