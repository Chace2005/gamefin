package com.gamefin.server

import android.content.Context
import android.os.Build
import android.os.Environment
import android.os.storage.StorageManager
import org.json.JSONArray
import org.json.JSONObject
import java.io.File

object StorageHelper {

    data class VolumeRoot(
        val name: String,
        val path: String,
        val kind: String,
        val readable: Boolean
    )

    /**
     * Reliably detects internal storage, SD cards, and USB OTG drives across Android 8-14+,
     * even when /storage itself has 0751 (execute-only) permissions.
     */
    fun detectVolumes(context: Context): List<VolumeRoot> {
        val seen = LinkedHashMap<String, VolumeRoot>()

        fun addCandidate(label: String, dir: File?, kind: String) {
            if (dir == null || !dir.exists() || !dir.isDirectory) return
            val canonical = runCatching { dir.canonicalPath }.getOrDefault(dir.absolutePath)
            if (seen.containsKey(canonical)) return
            val canList = runCatching { dir.listFiles() != null }.getOrDefault(false) || dir.canRead()
            seen[canonical] = VolumeRoot(
                name = label,
                path = dir.absolutePath,
                kind = kind,
                readable = canList
            )
        }

        // 1. StorageManager.storageVolumes (Android 11+ exposes exact mount directory & description)
        runCatching {
            val sm = context.getSystemService(Context.STORAGE_SERVICE) as? StorageManager
            sm?.storageVolumes?.forEach { vol ->
                val desc = vol.getDescription(context)?.takeIf { it.isNotBlank() }
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                    val dir = vol.directory
                    if (dir != null) {
                        val isRemovable = vol.isRemovable
                        val kind = if (isRemovable) "usb" else "internal"
                        val label = desc ?: if (isRemovable) "Disco USB / SD (${dir.name})" else "Almacenamiento Interno"
                        addCandidate(label, dir, kind)
                    }
                }
            }
        }

        // 2. getExternalFilesDirs(null) works on Android 8-14 even when /storage is 0751
        runCatching {
            context.getExternalFilesDirs(null)?.filterNotNull()?.forEach { appDir ->
                val full = appDir.absolutePath
                val markerIdx = full.indexOf("/Android/data/")
                val rootFile = if (markerIdx > 0) File(full.substring(0, markerIdx)) else appDir
                val isEmulated = rootFile.absolutePath.contains("/emulated")
                val kind = if (isEmulated) "internal" else "usb"
                val label = if (isEmulated) {
                    "Almacenamiento Interno"
                } else {
                    "Disco USB / SD (${rootFile.name})"
                }
                addCandidate(label, rootFile, kind)
            }
        }

        // 3. Direct /storage scan fallback
        runCatching {
            File("/storage").listFiles()?.forEach { f ->
                if (f.isDirectory && f.name !in listOf("self", "emulated", "knox-emulated", "enc_emulated")) {
                    addCandidate("Disco USB / SD (${f.name})", f, "usb")
                }
            }
        }

        // 4. Primary internal storage fallback
        runCatching {
            val internal = Environment.getExternalStorageDirectory()
            addCandidate("Almacenamiento Interno", internal, "internal")
        }

        // Put USB / SD drives first so external game disks appear at the top
        return seen.values.sortedBy { if (it.kind == "usb") 0 else 1 }
    }

    fun browseJson(context: Context, rawPath: String): Pair<Int, JSONObject> {
        val roots = detectVolumes(context)
        val rootsArr = JSONArray().apply {
            roots.forEach { r ->
                put(
                    JSONObject().apply {
                        put("name", r.name)
                        put("path", r.path)
                        put("kind", r.kind)
                        put("readable", r.readable)
                    }
                )
            }
        }

        val clean = rawPath.trim()
        if (clean.isEmpty()) {
            val entriesArr = JSONArray().apply {
                roots.forEach { r ->
                    put(
                        JSONObject().apply {
                            put("name", r.name)
                            put("path", r.path)
                            put("kind", r.kind)
                            put("readable", r.readable)
                            put("item_count", JSONObject.NULL)
                        }
                    )
                }
            }
            return 200 to JSONObject().apply {
                put("roots", rootsArr)
                put("current_path", "")
                put("parent_path", "")
                put("entries", entriesArr)
            }
        }

        val dir = File(clean)
        if (!dir.exists() || !dir.isDirectory) {
            return 404 to JSONObject().put("error", "La carpeta no existe: ${dir.absolutePath}")
        }
        val children = dir.listFiles()
            ?: return 403 to JSONObject().put(
                "error",
                "Sin permiso para abrir '${dir.absolutePath}'. Tocá 'Conceder acceso a archivos' en la app GameFin Server."
            )

        val subDirs = children
            .filter { it.isDirectory && !it.name.startsWith(".") }
            .sortedWith(compareBy(String.CASE_INSENSITIVE_ORDER) { it.name })

        val entriesArr = JSONArray().apply {
            subDirs.forEach { sub ->
                val subList = sub.listFiles()
                val count = subList?.count { !it.name.startsWith(".") } ?: 0
                put(
                    JSONObject().apply {
                        put("name", sub.name)
                        put("path", sub.absolutePath)
                        put("readable", subList != null)
                        put("item_count", count)
                    }
                )
            }
        }

        val isVolumeRoot = roots.any { it.path == dir.absolutePath } || dir.parentFile == null
        val parentPath = if (isVolumeRoot) "" else (dir.parentFile?.absolutePath ?: "")

        return 200 to JSONObject().apply {
            put("roots", rootsArr)
            put("current_path", dir.absolutePath)
            put("parent_path", parentPath)
            put("entries", entriesArr)
        }
    }

    fun mkdirJson(parentPath: String, folderName: String): Pair<Int, JSONObject> {
        val cleanParent = parentPath.trim()
        val cleanName = folderName.trim()
        if (cleanParent.isEmpty() || cleanName.isEmpty()) {
            return 400 to JSONObject().put("error", "Indicá la carpeta base y el nombre de la nueva carpeta.")
        }
        if (cleanName.contains("/") || cleanName.contains("\\") || cleanName.contains("..")) {
            return 400 to JSONObject().put("error", "Nombre de carpeta inválido.")
        }
        val target = File(File(cleanParent), cleanName)
        if (!target.exists() && !target.mkdirs()) {
            return 400 to JSONObject().put("error", "No se pudo crear la carpeta en '${target.absolutePath}'. Verificá permisos de almacenamiento.")
        }
        return 201 to JSONObject().apply {
            put("ok", true)
            put("name", cleanName)
            put("path", target.absolutePath)
        }
    }
}
