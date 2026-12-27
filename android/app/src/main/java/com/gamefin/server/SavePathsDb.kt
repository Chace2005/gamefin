package com.gamefin.server

import org.json.JSONArray
import org.json.JSONObject
import java.io.File

object SavePathsDb {
    private data class Rule(val regex: Regex, val paths: List<String>, val note: String)

    private val knownRules = listOf(
        Rule(Regex("sparking\\s*!?\\s*zero|dragon\\s*ball.*sparking", RegexOption.IGNORE_CASE), listOf("%LOCALAPPDATA%/SparkingZERO/Saved/SaveGames"), "Dragon Ball Sparking! ZERO UE5"),
        Rule(Regex("dragon\\s*ball\\s*z.*kakarot", RegexOption.IGNORE_CASE), listOf("%LOCALAPPDATA%/AT/Saved/SaveGames"), "DBZ Kakarot UE4"),
        Rule(Regex("dragon\\s*ball.*fighterz", RegexOption.IGNORE_CASE), listOf("%LOCALAPPDATA%/DBFighterZ/Saved/SaveGames"), "DB FighterZ"),
        Rule(Regex("bioshock\\s*2", RegexOption.IGNORE_CASE), listOf("%DOCUMENTS%/BioshockHD/Bioshock2/SaveGames", "%APPDATA%/Bioshock2/SaveGames"), "BioShock 2"),
        Rule(Regex("bioshock\\s*infinite", RegexOption.IGNORE_CASE), listOf("%DOCUMENTS%/My Games/BioShock Infinite/XGame/SaveData"), "BioShock Infinite"),
        Rule(Regex("bioshock", RegexOption.IGNORE_CASE), listOf("%DOCUMENTS%/BioshockHD/Bioshock/SaveGames", "%APPDATA%/Bioshock/SaveGames"), "BioShock / Remastered"),
        Rule(Regex("silksong", RegexOption.IGNORE_CASE), listOf("%USERPROFILE%/AppData/LocalLow/Team Cherry/Hollow Knight Silksong"), "Team Cherry Silksong"),
        Rule(Regex("hollow\\s*knight", RegexOption.IGNORE_CASE), listOf("%USERPROFILE%/AppData/LocalLow/Team Cherry/Hollow Knight"), "Team Cherry LocalLow"),
        Rule(Regex("wukong", RegexOption.IGNORE_CASE), listOf("%LOCALAPPDATA%/b1/Saved/SaveGames"), "Black Myth: Wukong"),
        Rule(Regex("spider-?man.*miles", RegexOption.IGNORE_CASE), listOf("%DOCUMENTS%/Marvel's Spider-Man Miles Morales"), "Insomniac Miles Morales"),
        Rule(Regex("spider-?man", RegexOption.IGNORE_CASE), listOf("%DOCUMENTS%/Marvel's Spider-Man Remastered"), "Insomniac Spider-Man"),
        Rule(Regex("ghost\\s*of\\s*tsushima", RegexOption.IGNORE_CASE), listOf("%DOCUMENTS%/Ghost of Tsushima DIRECTOR'S CUT"), "Ghost of Tsushima"),
        Rule(Regex("ragnar[oö]k", RegexOption.IGNORE_CASE), listOf("%USERPROFILE%/Saved Games/God of War Ragnarok"), "God of War Ragnarök"),
        Rule(Regex("lies\\s*of\\s*p", RegexOption.IGNORE_CASE), listOf("%LOCALAPPDATA%/LiesofP/Saved/SaveGames"), "Lies of P UE4"),
        Rule(Regex("persona\\s*5", RegexOption.IGNORE_CASE), listOf("%APPDATA%/SEGA/P5R/Steam"), "Persona 5 Royal"),
        Rule(Regex("persona\\s*3", RegexOption.IGNORE_CASE), listOf("%APPDATA%/SEGA/P3R/Steam"), "Persona 3 Reload"),
        Rule(Regex("expedition\\s*33|clair\\s*obscur", RegexOption.IGNORE_CASE), listOf("%LOCALAPPDATA%/Sandfall/Saved/SaveGames"), "Expedition 33 UE5"),
        Rule(Regex("elden\\s*ring", RegexOption.IGNORE_CASE), listOf("%APPDATA%/EldenRing"), "FromSoftware AppData"),
        Rule(Regex("dark\\s*souls\\s*(3|iii)", RegexOption.IGNORE_CASE), listOf("%APPDATA%/DarkSoulsIII"), "FromSoftware AppData"),
        Rule(Regex("sekiro", RegexOption.IGNORE_CASE), listOf("%APPDATA%/Sekiro"), "FromSoftware AppData"),
        Rule(Regex("stellar\\s*blade", RegexOption.IGNORE_CASE), listOf("%LOCALAPPDATA%/SB/Saved/SaveGames"), "Stellar Blade UE4 LocalAppData"),
        Rule(Regex("cyberpunk\\s*2077", RegexOption.IGNORE_CASE), listOf("%USERPROFILE%/Saved Games/CD Projekt Red/Cyberpunk 2077"), "Saved Games CDPR"),
        Rule(Regex("witcher\\s*3|wild\\s*hunt", RegexOption.IGNORE_CASE), listOf("%DOCUMENTS%/The Witcher 3/gamesaves"), "Documents Witcher 3"),
        Rule(Regex("gta\\s*(v|5)|grand\\s*theft\\s*auto\\s*(v|5)", RegexOption.IGNORE_CASE), listOf("%DOCUMENTS%/Rockstar Games/GTA V/Profiles"), "Rockstar Documents"),
        Rule(Regex("san\\s*andreas", RegexOption.IGNORE_CASE), listOf("%DOCUMENTS%/GTA San Andreas User Files"), "San Andreas User Files"),
        Rule(Regex("red\\s*dead\\s*redemption\\s*2|rdr2", RegexOption.IGNORE_CASE), listOf("%DOCUMENTS%/Rockstar Games/Red Dead Redemption 2/Profiles"), "Rockstar RDR2"),
        Rule(Regex("skyrim", RegexOption.IGNORE_CASE), listOf("%DOCUMENTS%/My Games/Skyrim Special Edition/Saves"), "Bethesda My Games"),
        Rule(Regex("fallout\\s*4", RegexOption.IGNORE_CASE), listOf("%DOCUMENTS%/My Games/Fallout4/Saves"), "Bethesda Fallout 4"),
        Rule(Regex("stardew\\s*valley", RegexOption.IGNORE_CASE), listOf("%APPDATA%/StardewValley/Saves"), "Stardew Valley AppData"),
        Rule(Regex("terraria", RegexOption.IGNORE_CASE), listOf("%DOCUMENTS%/My Games/Terraria"), "Terraria My Games"),
        Rule(Regex("minecraft", RegexOption.IGNORE_CASE), listOf("%APPDATA%/.minecraft/saves"), "Minecraft Worlds"),
        Rule(Regex("hades\\s*(2|ii)", RegexOption.IGNORE_CASE), listOf("%USERPROFILE%/Saved Games/Hades II"), "Supergiant Saved Games"),
        Rule(Regex("\\bhades\\b", RegexOption.IGNORE_CASE), listOf("%DOCUMENTS%/Saved Games/Hades"), "Supergiant Hades"),
        Rule(Regex("celeste", RegexOption.IGNORE_CASE), listOf("%GAME_DIR%/Saves"), "Carpeta Saves del juego"),
        Rule(Regex("cuphead", RegexOption.IGNORE_CASE), listOf("%APPDATA%/Cuphead"), "Cuphead AppData"),
        Rule(Regex("baldur.?s\\s*gate\\s*3", RegexOption.IGNORE_CASE), listOf("%LOCALAPPDATA%/Larian Studios/Baldur's Gate 3/PlayerProfiles"), "Larian LocalAppData"),
        Rule(Regex("god\\s*of\\s*war", RegexOption.IGNORE_CASE), listOf("%USERPROFILE%/Saved Games/God of War"), "Santa Monica Saved Games"),
        Rule(Regex("resident\\s*evil\\s*4", RegexOption.IGNORE_CASE), listOf("%DOCUMENTS%/My Games/RESIDENT EVIL 4"), "Capcom RE4"),
        Rule(Regex("factorio", RegexOption.IGNORE_CASE), listOf("%APPDATA%/Factorio/saves"), "Factorio AppData"),
        Rule(Regex("palworld", RegexOption.IGNORE_CASE), listOf("%LOCALAPPDATA%/Pal/Saved/SaveGames"), "Palworld LocalAppData"),
        Rule(Regex("valheim", RegexOption.IGNORE_CASE), listOf("%USERPROFILE%/AppData/LocalLow/IronGate/Valheim"), "Valheim LocalLow"),
        Rule(Regex("undertale", RegexOption.IGNORE_CASE), listOf("%LOCALAPPDATA%/UNDERTALE"), "Undertale LocalAppData"),
        Rule(Regex("project\\s*zomboid", RegexOption.IGNORE_CASE), listOf("%USERPROFILE%/Zomboid/Saves"), "Zomboid UserProfile"),
        Rule(Regex("sims\\s*4", RegexOption.IGNORE_CASE), listOf("%DOCUMENTS%/Electronic Arts/The Sims 4/saves"), "The Sims 4 Documents")
    )

    private val emulatorPaths = mapOf(
        "Nintendo Switch" to listOf("%APPDATA%/Ryujinx/bis/user/save", "%APPDATA%/yuzu/nand/user/save"),
        "PlayStation / Retro" to listOf("%DOCUMENTS%/PCSX2/memcards", "%APPDATA%/RetroArch/saves"),
        "PSP / PS1" to listOf("%DOCUMENTS%/PPSSPP/PSP/SAVEDATA", "%APPDATA%/RetroArch/saves"),
        "PSP" to listOf("%DOCUMENTS%/PPSSPP/PSP/SAVEDATA"),
        "GameCube / Wii" to listOf("%DOCUMENTS%/Dolphin Emulator/GC"),
        "Nintendo 3DS" to listOf("%APPDATA%/Citra/sdmc"),
        "Game Boy Advance" to listOf("%APPDATA%/RetroArch/saves")
    )

    fun detectForGame(game: JSONObject): JSONArray {
        val out = JSONArray()
        val seen = mutableSetOf<String>()
        fun add(path: String, source: String, note: String) {
            if (seen.add(path)) {
                out.put(JSONObject().apply {
                    put("path", path)
                    put("source", source)
                    put("note", note)
                })
            }
        }

        val title = game.optString("title", "")
        val platform = game.optString("platform", "PC")
        val gameType = game.optString("game_type", "portable")

        for (rule in knownRules) {
            if (rule.regex.containsMatchIn(title)) {
                rule.paths.forEach { add(it, "database", rule.note) }
            }
        }

        if (gameType == "rom") {
            emulatorPaths[platform]?.forEach { add(it, "emulator", "Saves / Memory Card ($platform)") }
        }

        val absPath = game.optString("abs_path", "")
        if (game.optString("entry_type") == "dir" && absPath.isNotEmpty()) {
            val dir = File(absPath)
            for (sub in listOf("saves", "save", "savegames", "savedata", "userdata", "profiles", "steam_settings")) {
                if (File(dir, sub).exists()) {
                    add("%GAME_DIR%/$sub", "portable_folder", "Carpeta local detectada ($sub)")
                }
            }
        }

        if (out.length() == 0) {
            val clean = title.replace(Regex("[^a-zA-Z0-9\\s-]"), "").trim().ifBlank { "MiJuego" }
            add("%DOCUMENTS%/My Games/$clean", "heuristic", "Ruta habitual en Documentos")
            add("%APPDATA%/$clean", "heuristic", "Ruta habitual en AppData")
            add("%GAME_DIR%/saves", "heuristic", "Carpeta portable dentro del juego")
        }
        return out
    }
}
