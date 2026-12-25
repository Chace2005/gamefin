package com.gamefin.server

import android.Manifest
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Environment
import android.provider.Settings
import android.content.res.ColorStateList
import android.widget.Button
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.ProgressBar
import android.widget.TextView
import android.widget.Toast
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AlertDialog
import androidx.appcompat.app.AppCompatActivity
import androidx.core.app.ActivityCompat
import androidx.core.content.ContextCompat
import java.io.File
import java.util.Locale

class MainActivity : AppCompatActivity() {

    private lateinit var tvStatus: TextView
    private lateinit var tvUrl: TextView
    private lateinit var btnToggleServer: Button
    private lateinit var btnCopyUrl: Button
    private lateinit var tvPermissionStatus: TextView
    private lateinit var btnGrantStorage: Button
    private lateinit var btnRefreshHealth: Button
    private lateinit var tvDiskTemp: TextView
    private lateinit var tvTempHint: TextView
    private lateinit var llDiskCapacities: LinearLayout
    private lateinit var btnRefreshDrives: Button
    private lateinit var btnPickUsbSystem: Button
    private lateinit var btnPickLibraryFolder: Button
    private lateinit var tvDrivesList: TextView
    private lateinit var tvUpdateStatus: TextView
    private lateinit var btnCheckUpdate: Button
    private lateinit var btnInstallUpdate: Button
    private var pendingApkUrl: String = ""
    private var pendingDownloadedApk: File? = null
    private var waitingInstallPermission: Boolean = false

    private val safTreeLauncher = registerForActivityResult(ActivityResultContracts.OpenDocumentTree()) { treeUri ->
        if (treeUri == null) return@registerForActivityResult
        runCatching {
            contentResolver.takePersistableUriPermission(
                treeUri,
                Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_GRANT_WRITE_URI_PERMISSION
            )
        }.onFailure {
            runCatching {
                contentResolver.takePersistableUriPermission(treeUri, Intent.FLAG_GRANT_READ_URI_PERMISSION)
            }
        }
        val (resolvedPath, suggestedName) = StorageHelper.resolvePickedTreeUri(this, treeUri)
        refreshDrives()
        showAddLibraryConfirmDialog(resolvedPath, suggestedName)
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContentView(R.layout.activity_main)

        tvStatus = findViewById(R.id.tvStatus)
        tvUrl = findViewById(R.id.tvUrl)
        btnToggleServer = findViewById(R.id.btnToggleServer)
        btnCopyUrl = findViewById(R.id.btnCopyUrl)
        tvPermissionStatus = findViewById(R.id.tvPermissionStatus)
        btnGrantStorage = findViewById(R.id.btnGrantStorage)
        btnRefreshHealth = findViewById(R.id.btnRefreshHealth)
        tvDiskTemp = findViewById(R.id.tvDiskTemp)
        tvTempHint = findViewById(R.id.tvTempHint)
        llDiskCapacities = findViewById(R.id.llDiskCapacities)
        btnRefreshDrives = findViewById(R.id.btnRefreshDrives)
        btnPickUsbSystem = findViewById(R.id.btnPickUsbSystem)
        btnPickLibraryFolder = findViewById(R.id.btnPickLibraryFolder)
        tvDrivesList = findViewById(R.id.tvDrivesList)
        tvUpdateStatus = findViewById(R.id.tvUpdateStatus)
        btnCheckUpdate = findViewById(R.id.btnCheckUpdate)
        btnInstallUpdate = findViewById(R.id.btnInstallUpdate)

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            if (ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS)
                != PackageManager.PERMISSION_GRANTED
            ) {
                ActivityCompat.requestPermissions(this, arrayOf(Manifest.permission.POST_NOTIFICATIONS), 101)
            }
        }

        btnToggleServer.setOnClickListener {
            if (GameFinService.isRunning) {
                val intent = Intent(this, GameFinService::class.java).setAction(GameFinService.ACTION_STOP)
                startService(intent)
                tvStatus.postDelayed({ refreshUi() }, 300)
            } else {
                val intent = Intent(this, GameFinService::class.java).setAction(GameFinService.ACTION_START)
                ContextCompat.startForegroundService(this, intent)
                tvStatus.postDelayed({ refreshUi() }, 400)
            }
        }

        btnCopyUrl.setOnClickListener {
            val cb = getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
            cb.setPrimaryClip(ClipData.newPlainText("GameFin URL", tvUrl.text.toString()))
            Toast.makeText(this, "URL copiada al portapapeles", Toast.LENGTH_SHORT).show()
        }

        btnGrantStorage.setOnClickListener { requestStorageAccess() }
        btnRefreshHealth.setOnClickListener { refreshDiskHealth() }
        btnRefreshDrives.setOnClickListener {
            refreshDrives()
            refreshDiskHealth()
        }
        btnPickUsbSystem.setOnClickListener {
            try {
                Toast.makeText(
                    this,
                    "Tocá ☰ arriba a la izquierda en Archivos, elegí tu Disco USB y pulsá 'Usar esta carpeta'",
                    Toast.LENGTH_LONG
                ).show()
                safTreeLauncher.launch(null)
            } catch (e: Exception) {
                Toast.makeText(this, "No se pudo abrir el selector del sistema: ${e.message}", Toast.LENGTH_LONG).show()
            }
        }
        btnPickLibraryFolder.setOnClickListener {
            if (!hasStoragePermission()) {
                Toast.makeText(this, "Concedé primero 'Acceso a archivos' para explorar.", Toast.LENGTH_LONG).show()
                requestStorageAccess()
            } else {
                showFolderBrowserDialog("")
            }
        }

        btnCheckUpdate.setOnClickListener { checkForUpdates() }
        btnInstallUpdate.setOnClickListener {
            val readyApk = pendingDownloadedApk
            if (readyApk != null && readyApk.exists()) {
                val launched = GitHubUpdater.promptInstallApk(this, readyApk)
                waitingInstallPermission = !launched
                tvUpdateStatus.text = if (launched) {
                    "Instalador abierto. Confirmá la actualización."
                } else {
                    "Activá 'Permitir desde esta fuente' y volvé atrás para instalar."
                }
                return@setOnClickListener
            }
            if (pendingApkUrl.isNotEmpty()) {
                tvUpdateStatus.text = "Descargando nuevo APK desde GitHub..."
                btnInstallUpdate.isEnabled = false
                Thread {
                    try {
                        val apkFile = GitHubUpdater.downloadApk(this, pendingApkUrl)
                        pendingDownloadedApk = apkFile
                        runOnUiThread {
                            btnInstallUpdate.isEnabled = true
                            val launched = GitHubUpdater.promptInstallApk(this, apkFile)
                            waitingInstallPermission = !launched
                            tvUpdateStatus.text = if (launched) {
                                "Instalador abierto. Confirmá la actualización."
                            } else {
                                "Activá 'Permitir desde esta fuente' para GameFin Server."
                            }
                        }
                    } catch (e: Exception) {
                        runOnUiThread {
                            tvUpdateStatus.text = "Error descargando APK: ${e.message}"
                            btnInstallUpdate.isEnabled = true
                        }
                    }
                }.start()
            }
        }

        refreshUi()
    }

    private fun checkForUpdates() {
        tvUpdateStatus.text = "Consultando GitHub Releases..."
        btnCheckUpdate.isEnabled = false
        Thread {
            try {
                val info = GitHubUpdater.checkUpdate()
                runOnUiThread {
                    btnCheckUpdate.isEnabled = true
                    if (info.updateAvailable && info.apkUrl.isNotEmpty()) {
                        pendingApkUrl = info.apkUrl
                        pendingDownloadedApk = null
                        tvUpdateStatus.text = "Nueva versión disponible: v${info.latestVersion} (actual: v${info.currentVersion})"
                        tvUpdateStatus.setTextColor(0xFF00A4DC.toInt())
                        btnInstallUpdate.visibility = android.view.View.VISIBLE
                    } else if (info.updateAvailable) {
                        tvUpdateStatus.text = "Nueva versión v${info.latestVersion} publicada, pero el APK aún se está compilando en GitHub. Probá en 1 min."
                        tvUpdateStatus.setTextColor(0xFFFBBF24.toInt())
                        btnInstallUpdate.visibility = android.view.View.GONE
                    } else {
                        tvUpdateStatus.text = "✓ Estás al día (v${info.currentVersion})"
                        tvUpdateStatus.setTextColor(0xFF34D399.toInt())
                        btnInstallUpdate.visibility = android.view.View.GONE
                    }
                }
            } catch (e: Exception) {
                runOnUiThread {
                    btnCheckUpdate.isEnabled = true
                    tvUpdateStatus.text = "Error consultando GitHub: ${e.message}"
                    tvUpdateStatus.setTextColor(0xFFF87171.toInt())
                }
            }
        }.start()
    }

    override fun onResume() {
        super.onResume()
        refreshUi()
        val readyApk = pendingDownloadedApk
        if (waitingInstallPermission && readyApk != null && readyApk.exists()) {
            if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O || packageManager.canRequestPackageInstalls()) {
                waitingInstallPermission = false
                GitHubUpdater.promptInstallApk(this, readyApk)
                tvUpdateStatus.text = "Instalador abierto. Confirmá la actualización."
            }
        }
    }

    private fun refreshUi() {
        val url = "http://${GameFinService.getLocalIpAddress()}:${GameFinService.PORT}"
        tvUrl.text = url

        if (GameFinService.isRunning) {
            tvStatus.text = "ESTADO: ACTIVO EN RED LOCAL"
            tvStatus.setTextColor(0xFF34D399.toInt())
            btnToggleServer.text = "Detener Servidor"
        } else {
            tvStatus.text = "ESTADO: DETENIDO"
            tvStatus.setTextColor(0xFFF87171.toInt())
            btnToggleServer.text = "Iniciar Servidor"
        }

        val hasStorage = hasStoragePermission()
        if (hasStorage) {
            tvPermissionStatus.text = "✓ Permiso concedido (puede leer discos externos USB)"
            tvPermissionStatus.setTextColor(0xFF34D399.toInt())
            btnGrantStorage.text = "Cambiar permisos"
        } else {
            tvPermissionStatus.text = "⚠ Falta permiso para leer archivos del disco externo"
            tvPermissionStatus.setTextColor(0xFFFBBF24.toInt())
            btnGrantStorage.text = "Conceder acceso a archivos"
        }

        refreshDrives()
        refreshDiskHealth()
    }

    private fun refreshDiskHealth() {
        tvDiskTemp.text = "Leyendo sensores..."
        Thread {
            val thermal = runCatching { DiskMonitor.readThermalInfo(this) }.getOrNull()
            val disks = runCatching { DiskMonitor.getAllDiskStats(this) }.getOrDefault(emptyList())

            runOnUiThread {
                if (thermal != null) {
                    val primaryTemp = thermal.diskTempC ?: thermal.deviceTempC
                    val tempColor = when {
                        primaryTemp == null -> 0xFF94A3B8.toInt()
                        primaryTemp >= 45f -> 0xFFF87171.toInt()
                        primaryTemp >= 39f -> 0xFFFBBF24.toInt()
                        else -> 0xFF34D399.toInt()
                    }
                    val parts = mutableListOf<String>()
                    if (thermal.diskTempC != null) {
                        parts.add(String.format(Locale.US, "💾 Disco: %.1f°C", thermal.diskTempC))
                    }
                    if (thermal.deviceTempC != null) {
                        parts.add(String.format(Locale.US, "📱 Equipo/Batería: %.1f°C", thermal.deviceTempC))
                    }
                    if (thermal.batteryPercent >= 0) {
                        val chg = if (thermal.isCharging) " ⚡" else ""
                        parts.add("🔋 ${thermal.batteryPercent}%$chg")
                    }
                    parts.add("Estado: ${thermal.thermalStatusLabel}")
                    tvDiskTemp.text = parts.joinToString("  •  ")
                    tvDiskTemp.setTextColor(tempColor)
                    tvTempHint.text = thermal.diskTempSource
                } else {
                    tvDiskTemp.text = "No se pudieron leer sensores térmicos"
                    tvDiskTemp.setTextColor(0xFF94A3B8.toInt())
                    tvTempHint.text = ""
                }

                llDiskCapacities.removeAllViews()
                if (disks.isEmpty()) {
                    val emptyTv = TextView(this).apply {
                        text = "No se detectaron volúmenes montados."
                        setTextColor(0xFF94A3B8.toInt())
                        textSize = 13f
                    }
                    llDiskCapacities.addView(emptyTv)
                } else {
                    val dp = resources.displayMetrics.density
                    for (disk in disks) {
                        val card = LinearLayout(this).apply {
                            orientation = LinearLayout.VERTICAL
                            setBackgroundColor(0xFF0B0E14.toInt())
                            val pad = (12 * dp).toInt()
                            setPadding(pad, pad, pad, pad)
                            layoutParams = LinearLayout.LayoutParams(
                                LinearLayout.LayoutParams.MATCH_PARENT,
                                LinearLayout.LayoutParams.WRAP_CONTENT
                            ).apply {
                                topMargin = (8 * dp).toInt()
                            }
                        }

                        val icon = if (disk.kind == "internal") "📱" else "🔌"
                        val titleTv = TextView(this).apply {
                            text = "$icon ${disk.name}  (${disk.usedPercent}% usado)"
                            setTextColor(0xFFFFFFFF.toInt())
                            textSize = 13f
                            setTypeface(null, android.graphics.Typeface.BOLD)
                        }
                        card.addView(titleTv)

                        val barColor = when {
                            disk.usedPercent >= 90 -> 0xFFF87171.toInt()
                            disk.usedPercent >= 75 -> 0xFFFBBF24.toInt()
                            else -> 0xFF00A4DC.toInt()
                        }
                        val bar = ProgressBar(this, null, android.R.attr.progressBarStyleHorizontal).apply {
                            max = 100
                            progress = disk.usedPercent
                            progressTintList = ColorStateList.valueOf(barColor)
                            progressBackgroundTintList = ColorStateList.valueOf(0xFF1E293B.toInt())
                            layoutParams = LinearLayout.LayoutParams(
                                LinearLayout.LayoutParams.MATCH_PARENT,
                                (10 * dp).toInt()
                            ).apply {
                                topMargin = (6 * dp).toInt()
                                bottomMargin = (6 * dp).toInt()
                            }
                        }
                        card.addView(bar)

                        val detailTv = TextView(this).apply {
                            text = "Libre: ${DiskMonitor.formatBytes(disk.availableBytes)}  •  Usado: ${DiskMonitor.formatBytes(disk.usedBytes)} / ${DiskMonitor.formatBytes(disk.totalBytes)}"
                            setTextColor(0xFF34D399.toInt())
                            textSize = 12f
                        }
                        card.addView(detailTv)

                        llDiskCapacities.addView(card)
                    }
                }
            }
        }.start()
    }

    private fun hasStoragePermission(): Boolean {
        return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            Environment.isExternalStorageManager()
        } else {
            ContextCompat.checkSelfPermission(this, Manifest.permission.READ_EXTERNAL_STORAGE) ==
                PackageManager.PERMISSION_GRANTED
        }
    }

    private fun requestStorageAccess() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            try {
                val intent = Intent(Settings.ACTION_MANAGE_APP_ALL_FILES_ACCESS_PERMISSION).apply {
                    data = Uri.parse("package:$packageName")
                }
                startActivity(intent)
            } catch (_: Exception) {
                startActivity(Intent(Settings.ACTION_MANAGE_ALL_FILES_ACCESS_PERMISSION))
            }
        } else {
            ActivityCompat.requestPermissions(
                this,
                arrayOf(Manifest.permission.READ_EXTERNAL_STORAGE, Manifest.permission.WRITE_EXTERNAL_STORAGE),
                102
            )
        }
    }

    private fun refreshDrives() {
        val volumes = StorageHelper.detectVolumes(this)
        val lines = mutableListOf<String>()
        if (volumes.isEmpty()) {
            lines.add("No se detectaron volúmenes todavía. Conectá tu disco USB y tocá Actualizar.")
        } else {
            volumes.forEach { v ->
                val icon = if (v.readable) "✓" else "🔒"
                val tag = if (v.kind == "usb") "USB / SD" else "Interno"
                lines.add("$icon ${v.path}  ($tag)")
            }
        }
        runCatching {
            GameFinDb(applicationContext).use { db ->
                val libs = db.listLibraries()
                if (libs.length() > 0) {
                    lines.add("")
                    lines.add("Bibliotecas activas (${libs.length()}):")
                    for (i in 0 until libs.length()) {
                        val l = libs.getJSONObject(i)
                        if (l.optString("path") == "__external__") continue
                        lines.add("📂 ${l.optString("name")}: ${l.optString("path")} (${l.optInt("game_count", 0)} juegos)")
                    }
                }
            }
        }
        tvDrivesList.text = lines.joinToString("\n")
    }

    private fun showFolderBrowserDialog(currentPath: String) {
        val volumes = StorageHelper.detectVolumes(this)
        if (currentPath.isBlank()) {
            val actions = mutableListOf<Pair<String, () -> Unit>>()
            actions.add("🔌 Abrir selector de Android (Disco USB / OTG)" to {
                safTreeLauncher.launch(null)
            })
            volumes.forEach { v ->
                val icon = if (v.kind == "usb") "💾" else "📱"
                val shortPath = if (StorageHelper.isContentUri(v.path)) "(USB SAF autorizado)" else v.path
                actions.add("$icon ${v.name}\n$shortPath" to {
                    showFolderBrowserDialog(v.path)
                })
            }
            actions.add("⌨ Escribir / pegar ruta manual (ej. Jellyfin / Termux)" to {
                showManualPathDialog()
            })

            AlertDialog.Builder(this)
                .setTitle("Elegí un disco o método")
                .setItems(actions.map { it.first }.toTypedArray()) { _, which ->
                    actions[which].second.invoke()
                }
                .setNegativeButton("Cancelar", null)
                .show()
            return
        }

        val (code, payload) = StorageHelper.browseJson(this, currentPath)
        if (code !in 200..299) {
            Toast.makeText(this, payload.optString("error", "No se pudo abrir la carpeta."), Toast.LENGTH_LONG).show()
            return
        }

        val curResolved = payload.optString("current_path", currentPath)
        val parentPath = payload.optString("parent_path", "")
        val entries = payload.optJSONArray("entries")

        val actions = mutableListOf<Pair<String, () -> Unit>>()
        actions.add("⬆ .. (Volver / Elegir otro disco)" to {
            showFolderBrowserDialog(parentPath)
        })
        actions.add("➕ Crear carpeta nueva aquí..." to {
            showCreateFolderDialog(curResolved)
        })
        if (entries != null) {
            for (i in 0 until entries.length()) {
                val ent = entries.getJSONObject(i)
                val name = ent.optString("name", "Carpeta")
                val path = ent.optString("path", "")
                val cnt = if (ent.isNull("item_count")) "" else "  (${ent.optInt("item_count")} elem.)"
                actions.add("📁 $name$cnt" to {
                    showFolderBrowserDialog(path)
                })
            }
        }

        val titleLabel = if (StorageHelper.isContentUri(curResolved)) {
            "📂 USB SAF: ${StorageHelper.getSafInfo(this, curResolved)?.name ?: "Carpeta"}"
        } else {
            "📂 $curResolved"
        }
        val defaultName = if (StorageHelper.isContentUri(curResolved)) {
            StorageHelper.getSafInfo(this, curResolved)?.name ?: "Juegos USB"
        } else {
            File(curResolved).name.ifBlank { "Juegos" }
        }

        AlertDialog.Builder(this)
            .setTitle(titleLabel)
            .setItems(actions.map { it.first }.toTypedArray()) { _, which ->
                actions[which].second.invoke()
            }
            .setPositiveButton("✓ Usar esta carpeta") { _, _ ->
                showAddLibraryConfirmDialog(curResolved, defaultName)
            }
            .setNegativeButton("Cancelar", null)
            .show()
    }

    private fun showManualPathDialog() {
        val pathInput = EditText(this).apply {
            hint = "Ej: /storage/1234-5678/Juegos"
            setText("/storage/")
        }
        val wrap = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(48, 24, 48, 8)
            addView(pathInput)
        }
        AlertDialog.Builder(this)
            .setTitle("Pegá la ruta exacta de tu disco")
            .setView(wrap)
            .setPositiveButton("Explorar / Agregar") { _, _ ->
                val raw = pathInput.text.toString().trim()
                if (raw.isNotEmpty()) {
                    val f = File(raw)
                    if (f.exists() && f.isDirectory) {
                        StorageHelper.saveCustomRoot(this, f.absolutePath)
                        refreshDrives()
                        showFolderBrowserDialog(f.absolutePath)
                    } else {
                        Toast.makeText(
                            this,
                            "Android no ve '$raw' directo. Probá el botón verde '🔌 Selector de Android (Disco USB Externo)'.",
                            Toast.LENGTH_LONG
                        ).show()
                    }
                }
            }
            .setNegativeButton("Cancelar", null)
            .show()
    }

    private fun showCreateFolderDialog(parentPath: String) {
        val input = EditText(this).apply {
            hint = "Ej: Juegos PC, PS2, Switch"
            setText("Juegos PC")
        }
        val wrap = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(48, 24, 48, 8)
            addView(input)
        }
        AlertDialog.Builder(this)
            .setTitle("Crear nueva carpeta")
            .setView(wrap)
            .setPositiveButton("Crear") { _, _ ->
                val name = input.text.toString().trim()
                val (code, res) = StorageHelper.mkdirJson(this, parentPath, name)
                if (code in 200..299) {
                    showFolderBrowserDialog(res.optString("path", parentPath))
                } else {
                    Toast.makeText(this, res.optString("error", "No se pudo crear"), Toast.LENGTH_LONG).show()
                    showFolderBrowserDialog(parentPath)
                }
            }
            .setNegativeButton("Volver") { _, _ ->
                showFolderBrowserDialog(parentPath)
            }
            .show()
    }

    private fun showAddLibraryConfirmDialog(chosenPath: String, suggestedName: String) {
        val nameInput = EditText(this).apply {
            hint = "Nombre de la biblioteca (ej: Juegos PC)"
            setText(suggestedName.ifBlank { "Juegos" })
        }
        val platformInput = EditText(this).apply {
            hint = "Plataforma opcional (ej: PC, PS2, Switch)"
        }
        val wrap = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(48, 24, 48, 8)
            addView(nameInput)
            addView(platformInput)
        }
        val shortTitle = if (StorageHelper.isContentUri(chosenPath)) "USB SAF ($suggestedName)" else chosenPath
        AlertDialog.Builder(this)
            .setTitle("Agregar biblioteca:\n$shortTitle")
            .setView(wrap)
            .setPositiveButton("Agregar y escanear") { _, _ ->
                val libName = nameInput.text.toString().trim().ifBlank { suggestedName.ifBlank { "Juegos" } }
                val platform = platformInput.text.toString().trim()
                val kind = if (platform.isNotBlank() && !platform.equals("PC", ignoreCase = true)) "rom" else "mixed"
                Thread {
                    try {
                        if (!StorageHelper.isContentUri(chosenPath)) {
                            StorageHelper.saveCustomRoot(applicationContext, chosenPath)
                        }
                        GameFinDb(applicationContext).use { db ->
                            val id = db.insertLibrary(libName, chosenPath, kind, platform)
                            val scan = LibraryScanner.scanLibrary(db, id)
                            val total = scan.optInt("total", 0)
                            runOnUiThread {
                                Toast.makeText(
                                    this,
                                    "✓ Biblioteca '$libName' agregada ($total juegos detectados)",
                                    Toast.LENGTH_LONG
                                ).show()
                                refreshDrives()
                            }
                        }
                    } catch (e: Exception) {
                        val msg = if (e.message?.contains("UNIQUE", true) == true) {
                            "Esa carpeta ya está agregada como biblioteca."
                        } else {
                            "Error: ${e.message}"
                        }
                        runOnUiThread {
                            Toast.makeText(this, msg, Toast.LENGTH_LONG).show()
                        }
                    }
                }.start()
            }
            .setNegativeButton("Cancelar", null)
            .show()
    }
}
