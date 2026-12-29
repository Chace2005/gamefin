package com.gamefin.server

import org.json.JSONArray
import org.json.JSONObject
import java.net.HttpURLConnection
import java.net.URL

object AiAssistant {
    const val DEFAULT_BASE_URL = "https://generativelanguage.googleapis.com/v1beta/openai/"
    const val DEFAULT_MODEL = "gemini-3.5-flash-lite"

    data class AiConfig(
        val enabled: Boolean,
        val provider: String,
        val baseUrl: String,
        val apiKey: String,
        val model: String
    )

    fun getConfig(db: GameFinDb): AiConfig = AiConfig(
        enabled = db.getSetting("ai_enabled", "0") == "1",
        provider = db.getSetting("ai_provider", "gemini").trim().ifBlank { "gemini" },
        baseUrl = db.getSetting("ai_base_url", DEFAULT_BASE_URL).trim().ifBlank { DEFAULT_BASE_URL },
        apiKey = db.getSetting("ai_api_key", "").trim(),
        model = db.getSetting("ai_model", DEFAULT_MODEL).trim().ifBlank { DEFAULT_MODEL }
    )

    private fun isLocalUrl(url: String): Boolean =
        Regex("^https?://(localhost|127\\.0\\.0\\.1|192\\.168\\.|10\\.|100\\.)", RegexOption.IGNORE_CASE).containsMatchIn(url)

    private fun extractJsonObject(raw: String): JSONObject {
        val cleaned = raw.trim()
            .replace(Regex("^```(?:json)?\\s*", RegexOption.IGNORE_CASE), "")
            .replace(Regex("\\s*```$"), "")
            .trim()
        val start = cleaned.indexOf('{')
        val end = cleaned.lastIndexOf('}')
        if (start < 0 || end <= start) throw IllegalStateException("La IA no devolvió JSON válido.")
        return JSONObject(cleaned.substring(start, end + 1))
    }

    private fun callChat(
        cfg: AiConfig,
        systemPrompt: String,
        userPrompt: String,
        requireEnabled: Boolean = true,
        maxTokens: Int = 500
    ): String {
        if (requireEnabled && !cfg.enabled) {
            throw IllegalStateException("El Asistente IA está desactivado. Activalo en Ajustes -> Asistente IA.")
        }
        if (cfg.apiKey.isBlank() && !isLocalUrl(cfg.baseUrl)) {
            throw IllegalStateException("Falta la API Key de IA. Configurala en Ajustes -> Asistente IA.")
        }
        val endpoint = cfg.baseUrl.trimEnd('/') + "/chat/completions"
        val body = JSONObject().apply {
            put("model", cfg.model.ifBlank { DEFAULT_MODEL })
            put("temperature", 0.2)
            put("max_tokens", maxTokens)
            put("messages", JSONArray().apply {
                put(JSONObject().put("role", "system").put("content", systemPrompt))
                put(JSONObject().put("role", "user").put("content", userPrompt))
            })
        }.toString()

        val conn = URL(endpoint).openConnection() as HttpURLConnection
        conn.requestMethod = "POST"
        conn.doOutput = true
        conn.connectTimeout = 15000
        conn.readTimeout = 25000
        conn.setRequestProperty("Content-Type", "application/json; charset=UTF-8")
        if (cfg.apiKey.isNotBlank()) conn.setRequestProperty("Authorization", "Bearer ${cfg.apiKey}")
        conn.outputStream.use { it.write(body.toByteArray(Charsets.UTF_8)) }

        val code = conn.responseCode
        val raw = (if (code in 200..299) conn.inputStream else conn.errorStream)
            ?.bufferedReader()?.use { it.readText() } ?: "{}"
        conn.disconnect()

        val json = runCatching { JSONObject(raw.ifBlank { "{}" }) }.getOrElse { JSONObject() }
        if (code !in 200..299) {
            val apiMsg = json.optJSONObject("error")?.optString("message", "") ?: json.optString("message", "")
            when (code) {
                401, 403 -> throw IllegalStateException("API Key rechazada (HTTP $code). Revisá tu clave en Ajustes -> Asistente IA.")
                429 -> throw IllegalStateException("Límite de cuota/velocidad alcanzado (HTTP 429). Esperá unos segundos o probá otro modelo.")
                else -> throw IllegalStateException(if (apiMsg.isNotBlank()) "Error IA (HTTP $code): $apiMsg" else "Error IA HTTP $code")
            }
        }
        val content = json.optJSONArray("choices")
            ?.optJSONObject(0)
            ?.optJSONObject("message")
            ?.optString("content", "")
            ?.trim() ?: ""
        if (content.isBlank()) throw IllegalStateException("Respuesta vacía del proveedor de IA.")
        return content
    }

    fun testConnection(db: GameFinDb, override: JSONObject? = null): JSONObject {
        val base = getConfig(db)
        val cfg = if (override != null) {
            base.copy(
                baseUrl = override.optString("ai_base_url", "").trim().ifBlank { base.baseUrl },
                apiKey = override.optString("ai_api_key", "").trim().ifBlank { base.apiKey },
                model = override.optString("ai_model", "").trim().ifBlank { base.model }
            )
        } else base
        val reply = callChat(cfg, "Responde brevemente en español.", "Responde solo: OK", requireEnabled = false, maxTokens = 32)
        return JSONObject().apply {
            put("ok", true)
            put("model", cfg.model)
            put("reply", reply.take(60))
        }
    }

    fun cleanGameName(db: GameFinDb, rawName: String, platformHint: String = ""): JSONObject {
        val text = callChat(
            getConfig(db),
            "Eres un experto en videojuegos. Limpia nombres de carpetas, ISOs, repacks o ROMs y devuelve SOLO un JSON válido sin texto extra: {\"title\":\"Título oficial\",\"platform\":\"PC|Nintendo Switch|PS2|PS3|PS4|Xbox 360|PSP|Wii|GBA|...\",\"release_year\":2020,\"genres\":[\"Acción\",\"Aventura\"]}. Usa géneros en español de: Acción, Aventura, Deportes, Música, RPG, Carreras, Terror, Estrategia, Lucha, Plataformas, Simulación, Indie, +18.",
            "Nombre original: \"$rawName\"\nPista de plataforma: \"${platformHint.ifBlank { "desconocida" }}\"",
            maxTokens = 200
        )
        val parsed = extractJsonObject(text)
        val title = parsed.optString("title", "").trim()
        if (title.isBlank()) throw IllegalStateException("La IA no pudo identificar el título.")
        val rawGenres = mutableListOf<String>()
        val gArr = parsed.optJSONArray("genres")
        if (gArr != null) {
            for (i in 0 until gArr.length()) rawGenres.add(gArr.optString(i, ""))
        } else {
            rawGenres.addAll(parsed.optString("genres", "").split(','))
        }
        return JSONObject().apply {
            put("title", title)
            put("platform", parsed.optString("platform", platformHint.ifBlank { "PC" }).trim().ifBlank { "PC" })
            val yr = parsed.optInt("release_year", 0)
            if (yr > 1970) put("release_year", yr) else put("release_year", JSONObject.NULL)
            put("genres", LibraryScanner.normalizeGenresList(rawGenres))
        }
    }

    fun generateSpanishSynopsis(db: GameFinDb, title: String, currentDescription: String = "", platform: String = "PC"): JSONObject {
        val prompt = if (currentDescription.isNotBlank()) {
            "Traduce y resume en español (2-3 frases) esta sinopsis del juego \"$title\" ($platform):\n${currentDescription.take(1200)}"
        } else {
            "Escribe una sinopsis breve en español (2-3 frases) para el videojuego \"$title\" ($platform)."
        }
        val text = callChat(
            getConfig(db),
            "Eres un redactor de fichas de videojuegos en español. Devuelve SOLO un JSON válido sin texto extra: {\"description\":\"Sinopsis breve en español de 2 a 3 frases claras y atractivas.\",\"genres\":[\"Acción\",\"Aventura\"],\"release_year\":2020}. Usa géneros en español de: Acción, Aventura, Deportes, Música, RPG, Carreras, Terror, Estrategia, Lucha, Plataformas, Simulación, Indie, +18.",
            prompt,
            maxTokens = 320
        )
        val parsed = extractJsonObject(text)
        val rawGenres = mutableListOf<String>()
        val gArr = parsed.optJSONArray("genres")
        if (gArr != null) {
            for (i in 0 until gArr.length()) rawGenres.add(gArr.optString(i, ""))
        } else {
            rawGenres.addAll(parsed.optString("genres", "").split(','))
        }
        return JSONObject().apply {
            put("description", parsed.optString("description", "").trim())
            put("genres", LibraryScanner.normalizeGenresList(rawGenres))
            val yr = parsed.optInt("release_year", 0)
            if (yr > 1970) put("release_year", yr) else put("release_year", JSONObject.NULL)
        }
    }

    fun suggestSavePaths(db: GameFinDb, title: String, platform: String = "PC"): JSONArray {
        val text = callChat(
            getConfig(db),
            "Eres un experto en rutas de partidas guardadas (savegames) de videojuegos en Windows, Linux/Bazzite y Steam Proton/Wine. Devuelve SOLO un JSON válido sin texto extra: {\"suggestions\":[{\"path\":\"%LOCALAPPDATA%/...\",\"platform\":\"Windows / Proton\",\"note\":\"Breve explicación\"}]}. Usa variables estándar de Windows (%APPDATA%, %LOCALAPPDATA%, %DOCUMENTS%, %USERPROFILE%/Saved Games) porque GameFin las traduce automáticamente a prefijos Proton/Wine en Bazzite. Máximo 4 rutas ordenadas de más a menos probable.",
            "Juego: \"$title\"\nPlataforma: \"$platform\"",
            maxTokens = 420
        )
        val parsed = extractJsonObject(text)
        val arr = parsed.optJSONArray("suggestions") ?: JSONArray()
        val out = JSONArray()
        for (i in 0 until minOf(arr.length(), 5)) {
            val s = arr.optJSONObject(i) ?: continue
            val p = s.optString("path", "").trim()
            if (p.isEmpty()) continue
            out.put(JSONObject().apply {
                put("path", p)
                put("platform", s.optString("platform", "Windows / Proton").trim())
                put("note", s.optString("note", "Sugerido por IA").trim())
            })
        }
        return out
    }
}
