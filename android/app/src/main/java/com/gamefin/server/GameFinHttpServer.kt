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
                // Health & Settings
                get("/api/health") {
                    call.respondJson(
                        JSONObject().apply {
                            put("status", "ok")
                            put("name", db.getSetting("server_name", "GameFin Android"))
                            put("version", "0.1.0-android")
                        }
                    )
                }

                get("/api/settings") {
                    call.respondJson(
                        JSONObject().apply {
                            put("server_name", db.getSetting("server_name", "GameFin Android"))
                            put("has_rawg_key", db.getSetting("rawg_api_key", "").isNotBlank())
                        }
                    )
                }

                put("/api/settings") {
                    val body = JSONObject(call.receiveText().ifBlank { "{}" })
                    if (body.has("server_name")) {
                        val name = body.optString("server_name", "").trim()
                        if (name.isNotEmpty()) db.setSetting("server_name", name)
                    }
                    if (body.has("rawg_api_key")) {
                        db.setSetting("rawg_api_key", body.optString("rawg_api_key", "").trim())
                    }
                    call.respondJson(
                        JSONObject().apply {
                            put("server_name", db.getSetting("server_name", "GameFin Android"))
                            put("has_rawg_key", db.getSetting("rawg_api_key", "").isNotBlank())
                        }
                    )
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
                    val apiKey = db.getSetting("rawg_api_key", "")
                    if (q.isEmpty()) {
                        call.respondJson(JSONObject().put("error", "Falta parámetro q"), HttpStatusCode.BadRequest)
                        return@get
                    }
                    if (apiKey.isEmpty()) {
                        call.respondJson(
                            JSONObject().put("error", "Configurá tu clave gratuita de RAWG en Ajustes."),
                            HttpStatusCode.BadRequest
                        )
                        return@get
                    }
                    try {
                        val encQ = URLEncoder.encode(q, "UTF-8")
                        val conn = URL("https://api.rawg.io/api/games?key=$apiKey&search=$encQ&page_size=5")
                            .openConnection() as HttpURLConnection
                        conn.connectTimeout = 8000
                        conn.readTimeout = 8000
                        val raw = conn.inputStream.bufferedReader().use { it.readText() }
                        val items = JSONObject(raw).optJSONArray("results") ?: JSONArray()
                        val out = JSONArray()
                        for (i in 0 until items.length()) {
                            val it = items.getJSONObject(i)
                            val genresArr = it.optJSONArray("genres") ?: JSONArray()
                            val genres = (0 until genresArr.length()).joinToString(", ") { idx ->
                                genresArr.getJSONObject(idx).optString("name", "")
                            }
                            val rel = it.optString("released", "")
                            out.put(JSONObject().apply {
                                put("rawg_id", it.optLong("id"))
                                put("title", it.optString("name"))
                                put("release_year", if (rel.length >= 4) rel.substring(0, 4).toIntOrNull() else JSONObject.NULL)
                                put("cover_url", it.optString("background_image", ""))
                                put("backdrop_url", it.optString("background_image", ""))
                                put("genres", genres)
                            })
                        }
                        call.respondJson(JSONObject().put("results", out))
                    } catch (e: Exception) {
                        call.respondJson(JSONObject().put("error", "Error consultando RAWG: ${e.message}"), HttpStatusCode.BadRequest)
                    }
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
                                zos.setLevel(0) // Max LAN throughput on tablet CPU
                                val rootPrefix = sanitizeFileName(game.optString("title", "game"))
                                addDirToZip(zos, target, rootPrefix)
                            }
                        }
                    }
                }

                // Cloud Saves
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
                    if (db.getGameRow(id) == null) {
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
                    val save = db.insertSave(id, slotName, deviceName, origName, storedPath, sizeBytes, sha256, notes)
                    call.respondJson(JSONObject().put("save", save), HttpStatusCode.Created)
                }

                get("/api/saves/{saveId}/download") {
                    val saveId = call.parameters["saveId"]?.toLongOrNull() ?: 0L
                    val save = db.getSave(saveId)
                    val file = save?.let { File(it.getString("stored_path")) }
                    if (file == null || !file.exists()) {
                        call.respondJson(JSONObject().put("error", "Partida guardada no encontrada."), HttpStatusCode.NotFound)
                        return@get
                    }
                    call.response.header(
                        HttpHeaders.ContentDisposition,
                        ContentDisposition.Attachment.withParameter(
                            ContentDisposition.Parameters.FileName,
                            save.optString("file_name", file.name)
                        ).toString()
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

    private suspend fun ApplicationCall.respondJson(json: JSONObject, status: HttpStatusCode = HttpStatusCode.OK) {
        respondText(json.toString(), ContentType.Application.Json, status)
    }
}
