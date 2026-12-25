package com.gamefin.server

import android.content.Context
import android.net.Uri
import android.os.Build
import android.os.Environment
import android.os.storage.StorageManager
import android.provider.DocumentsContract
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.util.zip.ZipEntry
import java.util.zip.ZipOutputStream

object StorageHelper {

    private const val PREFS_NAME = "gamefin_storage_roots"
    private const val KEY_CUSTOM_PATHS = "custom_paths"

    data class VolumeRoot(
        val name: String,
        val path: String,
        val kind: String,
        val readable: Boolean
    )

    data class SafEntry(
        val uri: String,
        val docId: String,
        val name: String,
        val isDir: Boolean,
        val size: Long,
        val mimeType: String
    )

    fun isContentUri(path: String): Boolean = path.startsWith("content://")

    fun saveCustomRoot(context: Context, path: String) {
        if (path.isBlank() || isContentUri(path)) return
        val prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
        val existing = prefs.getStringSet(KEY_CUSTOM_PATHS, emptySet())?.toMutableSet() ?: mutableSetOf()
        existing.add(path.trim())
        prefs.edit().putStringSet(KEY_CUSTOM_PATHS, existing).apply()
    }

    private fun getSavedCustomRoots(context: Context): Set<String> {
        val prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
        return prefs.getStringSet(KEY_CUSTOM_PATHS, emptySet()) ?: emptySet()
    }

    /**
     * Exhaustive 7-layer USB / SD / Internal volume detector across Android 8-14+,
     * Samsung One UI, Lenovo ZUI, Xiaomi HyperOS, /proc/mounts, and SAF DocumentTrees.
     */
    fun detectVolumes(context: Context): List<VolumeRoot> {
        val seen = LinkedHashMap<String, VolumeRoot>()

        fun addFileCandidate(label: String, dir: File?, kind: String) {
            if (dir == null) return
            val exists = runCatching { dir.exists() && dir.isDirectory }.getOrDefault(false)
            val canList = runCatching { dir.listFiles() != null }.getOrDefault(false)
            if (!exists && !canList) return
            val key = runCatching { dir.canonicalPath }.getOrDefault(dir.absolutePath)
            if (key == "/" || key == "/storage" || key == "/mnt" || key == "/storage/emulated") return
            val prev = seen[key]
            if (prev != null && (prev.readable || !canList)) return
            seen[key] = VolumeRoot(
                name = label,
                path = dir.absolutePath,
                kind = kind,
                readable = canList || dir.canRead()
            )
        }

        val sm = context.getSystemService(Context.STORAGE_SERVICE) as? StorageManager

        // 1. StorageManager.storageVolumes (API 24+: directory on R+, reflection getPath() & uuid on Android 8-14)
        runCatching {
            sm?.storageVolumes?.forEach { vol ->
                val desc = runCatching { vol.getDescription(context) }.getOrNull()?.takeIf { it.isNotBlank() }
                val isRemovable = runCatching { vol.isRemovable }.getOrDefault(true)
                val kind = if (isRemovable && !vol.isPrimary) "usb" else "internal"
                val uuid = runCatching { vol.uuid }.getOrNull()?.takeIf { it.isNotBlank() }

                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                    val dir = vol.directory
                    if (dir != null) {
                        val label = desc ?: if (kind == "usb") "Disco USB / SD (${dir.name})" else "Almacenamiento Interno"
                        addFileCandidate(label, dir, kind)
                    }
                }
                // Reflection getPath() / getPathFile() for Android 8/9/10 & OEM ROMs
                runCatching {
                    val pathStr = vol.javaClass.getMethod("getPath").invoke(vol) as? String
                    if (!pathStr.isNullOrBlank()) {
                        val f = File(pathStr)
                        val label = desc ?: if (kind == "usb") "Disco USB / SD (${f.name})" else "Almacenamiento Interno"
                        addFileCandidate(label, f, kind)
                    }
                }
                // Probe by UUID (/storage/<UUID>, /mnt/media_rw/<UUID>, /mnt/runtime/default/<UUID>)
                if (uuid != null) {
                    val label = desc ?: "Disco USB / SD ($uuid)"
                    addFileCandidate(label, File("/storage/$uuid"), "usb")
                    addFileCandidate(label, File("/mnt/runtime/default/$uuid"), "usb")
                    addFileCandidate(label, File("/mnt/media_rw/$uuid"), "usb")
                }
            }
        }

        // 2. StorageManager.getVolumePaths() & getVolumes() reflection
        runCatching {
            val paths = sm?.javaClass?.getMethod("getVolumePaths")?.invoke(sm) as? Array<*>
            paths?.filterIsInstance<String>()?.forEach { p ->
                if (p.isNotBlank()) {
                    val isInternal = p.contains("/emulated")
                    val f = File(p)
                    val label = if (isInternal) "Almacenamiento Interno" else "Disco USB / SD (${f.name})"
                    addFileCandidate(label, f, if (isInternal) "internal" else "usb")
                }
            }
        }
        runCatching {
            val vols = sm?.javaClass?.getMethod("getVolumes")?.invoke(sm) as? Iterable<*>
            vols?.filterNotNull()?.forEach { vInfo ->
                val pFile = runCatching { vInfo.javaClass.getMethod("getPath").invoke(vInfo) as? File }.getOrNull()
                val fsUuid = runCatching { vInfo.javaClass.getField("fsUuid").get(vInfo) as? String }.getOrNull()
                if (pFile != null && !pFile.absolutePath.contains("/emulated")) {
                    addFileCandidate("Disco USB / SD (${pFile.name})", pFile, "usb")
                }
                if (!fsUuid.isNullOrBlank()) {
                    addFileCandidate("Disco USB / SD ($fsUuid)", File("/storage/$fsUuid"), "usb")
                }
            }
        }

        // 3. Parse /proc/mounts (world-readable Linux kernel mount table)
        runCatching {
            val fsTypes = setOf("vfat", "exfat", "sdfat", "texfat", "ntfs", "ntfs3", "ufsd", "fuseblk")
            File("/proc/mounts").takeIf { it.canRead() }?.forEachLine { line ->
                val parts = line.split(' ')
                if (parts.size < 3) return@forEachLine
                val mp = parts[1].replace("\\040", " ")
                val fsType = parts[2].lowercase()
                val isInterestingPath =
                    mp.startsWith("/storage/") ||
                    mp.startsWith("/mnt/media_rw/") ||
                    mp.startsWith("/mnt/usb") ||
                    mp.startsWith("/mnt/udisk") ||
                    mp.startsWith("/mnt/otg") ||
                    mp.startsWith("/mnt/extsd") ||
                    mp.startsWith("/mnt/pass_through/") ||
                    mp.startsWith("/mnt/runtime/default/")
                if (!isInterestingPath && !fsTypes.contains(fsType)) return@forEachLine
                if (mp.contains("/emulated") || mp.endsWith("/self")) return@forEachLine

                val f = File(mp)
                val seg = f.name
                if (seg.isNotBlank() && seg !in listOf("self", "emulated", "default", "0", "obb", "asec")) {
                    // Always probe /storage/<seg> first since /mnt/media_rw/<seg> is root-owned
                    addFileCandidate("Disco USB / SD ($seg)", File("/storage/$seg"), "usb")
                    addFileCandidate("Disco USB / SD ($seg)", f, "usb")
                }
            }
        }

        // 4. getExternalFilesDirs(null)
        runCatching {
            context.getExternalFilesDirs(null)?.filterNotNull()?.forEach { appDir ->
                val full = appDir.absolutePath
                val markerIdx = full.indexOf("/Android/data/")
                val rootFile = if (markerIdx > 0) File(full.substring(0, markerIdx)) else appDir
                val isEmulated = rootFile.absolutePath.contains("/emulated")
                val kind = if (isEmulated) "internal" else "usb"
                val label = if (isEmulated) "Almacenamiento Interno" else "Disco USB / SD (${rootFile.name})"
                addFileCandidate(label, rootFile, kind)
            }
        }

        // 5. Known OEM USB OTG mount paths (Samsung UsbDriveA..F, Xiaomi/Lenovo usbotg, etc.)
        val oemPaths = listOf(
            "/storage/UsbDriveA", "/storage/UsbDriveB", "/storage/UsbDriveC",
            "/storage/UsbDriveD", "/storage/UsbDriveE", "/storage/UsbDriveF",
            "/storage/usbotg", "/storage/usbdisk", "/storage/usb0", "/storage/usb1", "/storage/usb2",
            "/storage/sdcard1", "/storage/extSdCard", "/mnt/usb_storage", "/mnt/usb", "/mnt/otg"
        )
        oemPaths.forEach { p ->
            val f = File(p)
            addFileCandidate("Disco USB / OTG (${f.name})", f, "usb")
        }

        // Direct /storage scan fallback
        runCatching {
            File("/storage").listFiles()?.forEach { f ->
                if (f.isDirectory && f.name !in listOf("self", "emulated", "knox-emulated", "enc_emulated")) {
                    addFileCandidate("Disco USB / SD (${f.name})", f, "usb")
                }
            }
        }

        // 6. Saved custom paths
        getSavedCustomRoots(context).forEach { p ->
            val f = File(p)
            addFileCandidate("Disco Externo (${f.name})", f, "usb")
        }

        // 7. Persisted SAF DocumentTrees (content:// USB OTG / NTFS providers)
        runCatching {
            context.contentResolver.persistedUriPermissions
                .filter { it.isReadPermission }
                .forEach { perm ->
                    val treeUri = perm.uri
                    val docId = runCatching { DocumentsContract.getTreeDocumentId(treeUri) }.getOrDefault("")
                    val volId = docId.substringBefore(':', "")
                    if (volId.isNotBlank() && !volId.equals("primary", ignoreCase = true)) {
                        addFileCandidate("Disco USB / SD ($volId)", File("/storage/$volId"), "usb")
                    }
                    val selfDocUri = runCatching {
                        DocumentsContract.buildDocumentUriUsingTree(treeUri, docId).toString()
                    }.getOrDefault(treeUri.toString())
                    val info = getSafInfo(context, selfDocUri)
                    val display = info?.name?.takeIf { it.isNotBlank() } ?: docId.ifBlank { "USB SAF" }
                    if (!seen.containsKey(selfDocUri)) {
                        seen[selfDocUri] = VolumeRoot(
                            name = "USB Android SAF ($display)",
                            path = selfDocUri,
                            kind = "usb",
                            readable = true
                        )
                    }
                }
        }

        // Primary internal storage fallback
        runCatching {
            addFileCandidate("Almacenamiento Interno", Environment.getExternalStorageDirectory(), "internal")
        }

        return seen.values.sortedBy { if (it.kind == "usb") 0 else 1 }
    }

    /**
     * Given a treeUri selected in Android's native ACTION_OPEN_DOCUMENT_TREE picker:
     * 1. Tries resolving to a direct readable File path (/storage/<UUID>/...) and remembers its USB root.
     * 2. Falls back to a self-contained SAF DocumentUri (content://...) so USB OTG / NTFS providers work 100%.
     */
    fun resolvePickedTreeUri(context: Context, treeUri: Uri): Pair<String, String> {
        val docId = runCatching { DocumentsContract.getTreeDocumentId(treeUri) }.getOrDefault("")
        val volId = docId.substringBefore(':', "")
        val relSub = docId.substringAfter(':', "").trim('/')

        val rootCandidates = mutableListOf<File>()
        if (volId.equals("primary", ignoreCase = true)) {
            Environment.getExternalStorageDirectory()?.let { rootCandidates.add(it) }
        } else if (volId.isNotBlank()) {
            rootCandidates.add(File("/storage/$volId"))
            rootCandidates.add(File("/mnt/runtime/default/$volId"))
            rootCandidates.add(File("/mnt/media_rw/$volId"))
            listOf("UsbDriveA", "UsbDriveB", "usbotg", "usb1").forEach {
                rootCandidates.add(File("/storage/$it"))
            }
        }

        for (root in rootCandidates) {
            if (root.exists() && root.listFiles() != null) {
                if (!volId.equals("primary", ignoreCase = true)) {
                    saveCustomRoot(context, root.absolutePath)
                }
                val target = if (relSub.isNotEmpty()) File(root, relSub) else root
                if (target.exists() && target.isDirectory && target.listFiles() != null) {
                    return target.absolutePath to target.name.ifBlank { "Juegos USB" }
                }
            }
        }

        // Fallback: use SAF DocumentUri directly (works on restricted Android 13/14 USB OTG & NTFS drivers!)
        val selfDocUri = runCatching {
            DocumentsContract.buildDocumentUriUsingTree(treeUri, docId).toString()
        }.getOrDefault(treeUri.toString())
        val info = getSafInfo(context, selfDocUri)
        val fallbackName = info?.name?.takeIf { it.isNotBlank() }
            ?: relSub.substringAfterLast('/').ifBlank { volId.ifBlank { "Juegos USB" } }
        return selfDocUri to fallbackName
    }

    fun getSafInfo(context: Context, uriStr: String): SafEntry? {
        return runCatching {
            val uri = Uri.parse(uriStr)
            val docId = if (DocumentsContract.isDocumentUri(context, uri)) {
                DocumentsContract.getDocumentId(uri)
            } else {
                DocumentsContract.getTreeDocumentId(uri)
            }
            val docUri = DocumentsContract.buildDocumentUriUsingTree(uri, docId)
            val proj = arrayOf(
                DocumentsContract.Document.COLUMN_DOCUMENT_ID,
                DocumentsContract.Document.COLUMN_DISPLAY_NAME,
                DocumentsContract.Document.COLUMN_MIME_TYPE,
                DocumentsContract.Document.COLUMN_SIZE
            )
            context.contentResolver.query(docUri, proj, null, null, null)?.use { c ->
                if (c.moveToFirst()) {
                    val id = c.getString(0) ?: docId
                    val name = c.getString(1) ?: id.substringAfterLast('/')
                    val mime = c.getString(2) ?: ""
                    val size = if (c.isNull(3)) 0L else c.getLong(3)
                    SafEntry(
                        uri = docUri.toString(),
                        docId = id,
                        name = name,
                        isDir = mime == DocumentsContract.Document.MIME_TYPE_DIR,
                        size = size,
                        mimeType = mime
                    )
                } else null
            }
        }.getOrNull()
    }

    fun listSafChildren(context: Context, uriStr: String): List<SafEntry> {
        val out = mutableListOf<SafEntry>()
        runCatching {
            val uri = Uri.parse(uriStr)
            val docId = if (DocumentsContract.isDocumentUri(context, uri)) {
                DocumentsContract.getDocumentId(uri)
            } else {
                DocumentsContract.getTreeDocumentId(uri)
            }
            val childrenUri = DocumentsContract.buildChildDocumentsUriUsingTree(uri, docId)
            val proj = arrayOf(
                DocumentsContract.Document.COLUMN_DOCUMENT_ID,
                DocumentsContract.Document.COLUMN_DISPLAY_NAME,
                DocumentsContract.Document.COLUMN_MIME_TYPE,
                DocumentsContract.Document.COLUMN_SIZE
            )
            context.contentResolver.query(childrenUri, proj, null, null, null)?.use { c ->
                while (c.moveToNext()) {
                    val childId = c.getString(0) ?: continue
                    val name = c.getString(1) ?: childId.substringAfterLast('/')
                    val mime = c.getString(2) ?: ""
                    val size = if (c.isNull(3)) 0L else c.getLong(3)
                    val childUri = DocumentsContract.buildDocumentUriUsingTree(uri, childId).toString()
                    out.add(
                        SafEntry(
                            uri = childUri,
                            docId = childId,
                            name = name,
                            isDir = mime == DocumentsContract.Document.MIME_TYPE_DIR,
                            size = size,
                            mimeType = mime
                        )
                    )
                }
            }
        }
        return out
    }

    fun addSafDirToZip(context: Context, zos: ZipOutputStream, dirUriStr: String, prefix: String) {
        val buf = ByteArray(64 * 1024)
        for (child in listSafChildren(context, dirUriStr)) {
            if (child.name.startsWith(".")) continue
            val entryPath = "$prefix/${child.name}"
            if (child.isDir) {
                addSafDirToZip(context, zos, child.uri, entryPath)
            } else {
                val input = context.contentResolver.openInputStream(Uri.parse(child.uri)) ?: continue
                zos.putNextEntry(ZipEntry(entryPath))
                input.use { ins ->
                    var len: Int
                    while (ins.read(buf).also { len = it } > 0) {
                        zos.write(buf, 0, len)
                    }
                }
                zos.closeEntry()
            }
        }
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

        // SAF content:// directory browsing
        if (isContentUri(clean)) {
            val info = getSafInfo(context, clean)
                ?: return 404 to JSONObject().put("error", "No se pudo acceder al volumen USB SAF.")
            val children = listSafChildren(context, clean)
                .filter { it.isDir && !it.name.startsWith(".") }
                .sortedWith(compareBy(String.CASE_INSENSITIVE_ORDER) { it.name })

            val entriesArr = JSONArray().apply {
                children.forEach { sub ->
                    put(
                        JSONObject().apply {
                            put("name", sub.name)
                            put("path", sub.uri)
                            put("readable", true)
                            put("item_count", JSONObject.NULL)
                        }
                    )
                }
            }

            val uri = Uri.parse(clean)
            val treeId = runCatching { DocumentsContract.getTreeDocumentId(uri) }.getOrDefault("")
            val curId = info.docId
            val parentPath = if (curId == treeId || !curId.contains('/')) {
                ""
            } else {
                val parentDocId = curId.substringBeforeLast('/')
                DocumentsContract.buildDocumentUriUsingTree(uri, parentDocId).toString()
            }

            return 200 to JSONObject().apply {
                put("roots", rootsArr)
                put("current_path", info.uri)
                put("parent_path", parentPath)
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
                "Sin permiso directo en '${dir.absolutePath}'. En la app de la tablet tocá '🔌 Abrir selector de Android (USB Externo)'."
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

    fun mkdirJson(context: Context, parentPath: String, folderName: String): Pair<Int, JSONObject> {
        val cleanParent = parentPath.trim()
        val cleanName = folderName.trim()
        if (cleanParent.isEmpty() || cleanName.isEmpty()) {
            return 400 to JSONObject().put("error", "Indicá la carpeta base y el nombre de la nueva carpeta.")
        }
        if (cleanName.contains("/") || cleanName.contains("\\") || cleanName.contains("..")) {
            return 400 to JSONObject().put("error", "Nombre de carpeta inválido.")
        }

        if (isContentUri(cleanParent)) {
            return try {
                val parentUri = Uri.parse(cleanParent)
                val docId = if (DocumentsContract.isDocumentUri(context, parentUri)) {
                    DocumentsContract.getDocumentId(parentUri)
                } else {
                    DocumentsContract.getTreeDocumentId(parentUri)
                }
                val targetParent = DocumentsContract.buildDocumentUriUsingTree(parentUri, docId)
                val created = DocumentsContract.createDocument(
                    context.contentResolver,
                    targetParent,
                    DocumentsContract.Document.MIME_TYPE_DIR,
                    cleanName
                ) ?: return 400 to JSONObject().put("error", "Android no permitió crear la carpeta en el USB.")
                201 to JSONObject().apply {
                    put("ok", true)
                    put("name", cleanName)
                    put("path", created.toString())
                }
            } catch (e: Exception) {
                400 to JSONObject().put("error", "No se pudo crear carpeta en USB: ${e.message}")
            }
        }

        val target = File(File(cleanParent), cleanName)
        if (!target.exists() && !target.mkdirs()) {
            return 400 to JSONObject().put("error", "No se pudo crear la carpeta en '${target.absolutePath}'.")
        }
        return 201 to JSONObject().apply {
            put("ok", true)
            put("name", cleanName)
            put("path", target.absolutePath)
        }
    }
}
