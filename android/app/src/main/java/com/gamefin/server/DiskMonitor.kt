package com.gamefin.server

import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.net.Uri
import android.os.BatteryManager
import android.os.Build
import android.os.Environment
import android.os.PowerManager
import android.os.StatFs
import android.provider.DocumentsContract
import android.system.Os
import java.io.File
import java.util.Locale

object DiskMonitor {

    data class DiskSpaceInfo(
        val name: String,
        val path: String,
        val kind: String,
        val totalBytes: Long,
        val availableBytes: Long,
        val online: Boolean
    ) {
        val usedBytes: Long get() = (totalBytes - availableBytes).coerceAtLeast(0L)
        val usedPercent: Int
            get() = if (totalBytes > 0L) ((usedBytes * 100L) / totalBytes).toInt().coerceIn(0, 100) else 0
    }

    data class ThermalInfo(
        val diskTempC: Float?,
        val diskTempSource: String,
        val deviceTempC: Float?,
        val batteryPercent: Int,
        val isCharging: Boolean,
        val thermalStatusLabel: String
    )

    /**
     * Resolves total & available bytes for both regular filesystem paths and SAF content:// tree URIs.
     */
    fun statPath(context: Context, rawPath: String): Pair<Long, Long>? {
        if (rawPath.isBlank()) return null

        if (!StorageHelper.isContentUri(rawPath)) {
            return runCatching {
                val st = StatFs(rawPath)
                if (st.totalBytes > 0L) Pair(st.totalBytes, st.availableBytes) else null
            }.getOrNull()
        }

        // SAF content:// URI -> try mapping treeId "<UUID>:subpath" to /storage/<UUID> first
        runCatching {
            val uri = Uri.parse(rawPath)
            val treeId = DocumentsContract.getTreeDocumentId(uri)
            val volId = treeId.substringBefore(':').trim()
            if (volId.equals("primary", ignoreCase = true)) {
                val st = StatFs(Environment.getExternalStorageDirectory().absolutePath)
                if (st.totalBytes > 0L) return Pair(st.totalBytes, st.availableBytes)
            } else if (volId.isNotBlank()) {
                val candidates = listOf(
                    "/storage/$volId",
                    "/mnt/runtime/default/$volId",
                    "/mnt/media_rw/$volId"
                )
                for (cand in candidates) {
                    val res = runCatching {
                        val st = StatFs(cand)
                        if (st.totalBytes > 0L) Pair(st.totalBytes, st.availableBytes) else null
                    }.getOrNull()
                    if (res != null) return res
                }
            }
        }

        // Fallback: Os.fstatvfs on an open SAF directory descriptor (works on Android 9+ even without /storage/<UUID>)
        return runCatching {
            val uri = Uri.parse(rawPath)
            val docId = DocumentsContract.getTreeDocumentId(uri)
            val docUri = DocumentsContract.buildDocumentUriUsingTree(uri, docId)
            context.contentResolver.openFileDescriptor(docUri, "r")?.use { pfd ->
                val vfs = Os.fstatvfs(pfd.fileDescriptor)
                val total = vfs.f_blocks * vfs.f_frsize
                val avail = vfs.f_bavail * vfs.f_frsize
                if (total > 0L) Pair(total, avail) else null
            }
        }.getOrNull()
    }

    /**
     * Collects capacity stats for all detected volumes (USB/SD/SAF external drives first, then internal).
     */
    fun getAllDiskStats(context: Context): List<DiskSpaceInfo> {
        val volumes = StorageHelper.detectVolumes(context)
        val result = mutableListOf<DiskSpaceInfo>()
        val seenStats = HashSet<String>()

        // Also include saved libraries in DB in case a USB SAF URI wasn't listed twice
        val candidates = mutableListOf<Triple<String, String, String>>()
        for (v in volumes) {
            candidates.add(Triple(v.name, v.path, v.kind))
        }
        runCatching {
            val db = GameFinDatabase(context)
            val libs = db.listLibraries()
            for (i in 0 until libs.length()) {
                val lib = libs.getJSONObject(i)
                val p = lib.optString("path", "")
                val name = lib.optString("name", "Biblioteca")
                if (p.isNotBlank()) {
                    val kind = if (StorageHelper.isContentUri(p) || !p.contains("/emulated")) "usb" else "internal"
                    candidates.add(Triple(name, p, kind))
                }
            }
        }

        for ((name, path, kind) in candidates) {
            val st = statPath(context, path) ?: continue
            // Deduplicate identical volumes (e.g. /storage/XXXX and content://.../tree/XXXX:)
            val dedupKey = "${kind}_${st.first}_${st.second / (1024 * 1024 * 64)}"
            if (!seenStats.add(dedupKey)) continue
            result.add(
                DiskSpaceInfo(
                    name = name,
                    path = path,
                    kind = kind,
                    totalBytes = st.first,
                    availableBytes = st.second,
                    online = true
                )
            )
        }

        // Always ensure internal storage is shown at least once
        if (result.none { it.kind == "internal" }) {
            val internalPath = Environment.getExternalStorageDirectory().absolutePath
            statPath(context, internalPath)?.let { (tot, avail) ->
                result.add(
                    DiskSpaceInfo(
                        name = "Almacenamiento Interno",
                        path = internalPath,
                        kind = "internal",
                        totalBytes = tot,
                        availableBytes = avail,
                        online = true
                    )
                )
            }
        }

        // Sort: external USB / SD / SAF drives first, internal last
        return result.sortedBy { if (it.kind == "internal") 1 else 0 }
    }

    /**
     * Reads storage/USB/device thermal sensors and Android thermal status.
     * Note: Non-rooted Android does not expose raw USB SMART temperature; when a storage/UFS
     * thermal zone is readable in /sys/class/thermal we display it, otherwise we report device/battery temp.
     */
    fun readThermalInfo(context: Context): ThermalInfo {
        var diskTemp: Float? = null
        var diskSource = ""
        var fallbackZoneTemp: Float? = null
        var fallbackZoneName = ""

        runCatching {
            val thermalRoot = File("/sys/class/thermal")
            val zones = thermalRoot.listFiles { f -> f.isDirectory && f.name.startsWith("thermal_zone") }
                ?.sortedBy { it.name }
                ?: emptyList()

            val storagePriority = listOf("ufs", "emmc", "storage", "ssd", "nvme", "usb", "flash")
            val skinPriority = listOf("skin", "quiet", "xo-therm", "ap", "soc", "battery")

            for (zone in zones) {
                val typeFile = File(zone, "type")
                val tempFile = File(zone, "temp")
                if (!typeFile.canRead() || !tempFile.canRead()) continue
                val typeStr = runCatching { typeFile.readText().trim().lowercase(Locale.US) }.getOrNull() ?: continue
                val rawVal = runCatching { tempFile.readText().trim().toDoubleOrNull() }.getOrNull() ?: continue
                val tempC = when {
                    rawVal > 1000.0 -> (rawVal / 1000.0).toFloat()
                    rawVal > 200.0 -> (rawVal / 10.0).toFloat()
                    else -> rawVal.toFloat()
                }
                if (tempC < 5f || tempC > 110f) continue

                if (diskTemp == null && storagePriority.any { typeStr.contains(it) }) {
                    diskTemp = tempC
                    diskSource = typeStr
                } else if (fallbackZoneTemp == null && skinPriority.any { typeStr.contains(it) }) {
                    fallbackZoneTemp = tempC
                    fallbackZoneName = typeStr
                }
            }
        }

        val batIntent = context.registerReceiver(null, IntentFilter(Intent.ACTION_BATTERY_CHANGED))
        val level = batIntent?.getIntExtra(BatteryManager.EXTRA_LEVEL, -1) ?: -1
        val scale = (batIntent?.getIntExtra(BatteryManager.EXTRA_SCALE, 100) ?: 100).coerceAtLeast(1)
        val batPct = if (level >= 0) (level * 100) / scale else -1
        val status = batIntent?.getIntExtra(BatteryManager.EXTRA_STATUS, -1) ?: -1
        val charging = status == BatteryManager.BATTERY_STATUS_CHARGING || status == BatteryManager.BATTERY_STATUS_FULL
        val tempTenths = batIntent?.getIntExtra(BatteryManager.EXTRA_TEMPERATURE, -1) ?: -1
        val batTempC = if (tempTenths > 0) tempTenths / 10.0f else fallbackZoneTemp

        val thermalStatusLabel = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            val pm = context.getSystemService(Context.POWER_SERVICE) as? PowerManager
            when (pm?.currentThermalStatus) {
                PowerManager.THERMAL_STATUS_NONE -> "Normal"
                PowerManager.THERMAL_STATUS_LIGHT -> "Tibio (Leve)"
                PowerManager.THERMAL_STATUS_MODERATE -> "Caliente (Moderada)"
                PowerManager.THERMAL_STATUS_SEVERE -> "Muy caliente (Alta)"
                PowerManager.THERMAL_STATUS_CRITICAL,
                PowerManager.THERMAL_STATUS_EMERGENCY,
                PowerManager.THERMAL_STATUS_SHUTDOWN -> "Crítica"
                else -> "Normal"
            }
        } else {
            when {
                batTempC == null -> "Normal"
                batTempC >= 45f -> "Caliente"
                batTempC >= 39f -> "Tibio"
                else -> "Normal"
            }
        }

        val resolvedSource = when {
            diskTemp != null -> "Sensor $diskSource"
            fallbackZoneName.isNotBlank() -> "Sensor equipo ($fallbackZoneName) • USB SMART no expuesto por Android"
            else -> "USB SMART no expuesto por Android sin root"
        }

        return ThermalInfo(
            diskTempC = diskTemp,
            diskTempSource = resolvedSource,
            deviceTempC = batTempC,
            batteryPercent = batPct,
            isCharging = charging,
            thermalStatusLabel = thermalStatusLabel
        )
    }

    fun formatBytes(bytes: Long): String {
        if (bytes <= 0L) return "0 B"
        val units = arrayOf("B", "KB", "MB", "GB", "TB")
        var value = bytes.toDouble()
        var idx = 0
        while (value >= 1024.0 && idx < units.lastIndex) {
            value /= 1024.0
            idx++
        }
        return if (idx >= 2) String.format(Locale.US, "%.1f %s", value, units[idx])
        else String.format(Locale.US, "%.0f %s", value, units[idx])
    }
}
