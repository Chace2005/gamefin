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
import android.widget.Button
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.TextView
import android.widget.Toast
import androidx.appcompat.app.AlertDialog
import androidx.appcompat.app.AppCompatActivity
import androidx.core.app.ActivityCompat
import androidx.core.content.ContextCompat
import java.io.File

class MainActivity : AppCompatActivity() {

    private lateinit var tvStatus: TextView
    private lateinit var tvUrl: TextView
    private lateinit var btnToggleServer: Button
    private lateinit var btnCopyUrl: Button
    private lateinit var tvPermissionStatus: TextView
    private lateinit var btnGrantStorage: Button
    private lateinit var btnRefreshDrives: Button
    private lateinit var btnPickLibraryFolder: Button
    private lateinit var tvDrivesList: TextView
    private lateinit var tvUpdateStatus: TextView
    private lateinit var btnCheckUpdate: Button
    private lateinit var btnInstallUpdate: Button
    private var pendingApkUrl: String = ""
    private var pendingDownloadedApk: File? = null
    private var waitingInstallPermission: Boolean = false

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContentView(R.layout.activity_main)

        tvStatus = findViewById(R.id.tvStatus)
        tvUrl = findViewById(R.id.tvUrl)
        btnToggleServer = findViewById(R.id.btnToggleServer)
        btnCopyUrl = findViewById(R.id.btnCopyUrl)
        tvPermissionStatus = findViewById(R.id.tvPermissionStatus)
        btnGrantStorage = findViewById(R.id.btnGrantStorage)
        btnRefreshDrives = findViewById(R.id.btnRefreshDrives)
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
        btnRefreshDrives.setOnClickListener { refreshDrives() }
        btnPickLibraryFolder.setOnClickListener {
            if (!hasStoragePermission()) {
                Toast.makeText(this, "Concedé primero 'Acceso a archivos' para explorar tu disco USB.", Toast.LENGTH_LONG).show()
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
            if (volumes.isEmpty()) {
                Toast.makeText(this, "No se detectaron discos. Conectá tu USB y tocá Actualizar.", Toast.LENGTH_LONG).show()
                return
            }
            val labels = volumes.map { v ->
                val icon = if (v.kind == "usb") "🔌" else "📱"
                "$icon ${v.name}\n${v.path}"
            }.toTypedArray()

            AlertDialog.Builder(this)
                .setTitle("Elegí un disco")
                .setItems(labels) { _, which ->
                    showFolderBrowserDialog(volumes[which].path)
                }
                .setNegativeButton("Cancelar", null)
                .show()
            return
        }

        val dir = File(currentPath)
        val children = dir.listFiles()
        if (children == null) {
            Toast.makeText(this, "Sin permiso para leer ${dir.absolutePath}. Concedé acceso a archivos.", Toast.LENGTH_LONG).show()
            return
        }
        val subDirs = children
            .filter { it.isDirectory && !it.name.startsWith(".") }
            .sortedWith(compareBy(String.CASE_INSENSITIVE_ORDER) { it.name })

        val isRoot = volumes.any { it.path == dir.absolutePath } || dir.parentFile == null
        val actions = mutableListOf<Pair<String, () -> Unit>>()
        actions.add("⬆ .. (Volver / Elegir otro disco)" to {
            val next = if (isRoot) "" else (dir.parentFile?.absolutePath ?: "")
            showFolderBrowserDialog(next)
        })
        actions.add("➕ Crear carpeta nueva aquí..." to {
            showCreateFolderDialog(dir)
        })
        subDirs.forEach { sub ->
            val count = sub.listFiles()?.count { !it.name.startsWith(".") } ?: 0
            actions.add("📁 ${sub.name}  ($count elem.)" to {
                showFolderBrowserDialog(sub.absolutePath)
            })
        }

        val itemLabels = actions.map { it.first }.toTypedArray()
        AlertDialog.Builder(this)
            .setTitle("📂 ${dir.absolutePath}")
            .setItems(itemLabels) { _, which ->
                actions[which].second.invoke()
            }
            .setPositiveButton("✓ Usar esta carpeta") { _, _ ->
                showAddLibraryConfirmDialog(dir)
            }
            .setNegativeButton("Cancelar", null)
            .show()
    }

    private fun showCreateFolderDialog(parentDir: File) {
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
            .setTitle("Nueva carpeta en ${parentDir.name}")
            .setView(wrap)
            .setPositiveButton("Crear") { _, _ ->
                val name = input.text.toString().trim()
                val (code, res) = StorageHelper.mkdirJson(parentDir.absolutePath, name)
                if (code in 200..299) {
                    showFolderBrowserDialog(res.optString("path", parentDir.absolutePath))
                } else {
                    Toast.makeText(this, res.optString("error", "No se pudo crear"), Toast.LENGTH_LONG).show()
                    showFolderBrowserDialog(parentDir.absolutePath)
                }
            }
            .setNegativeButton("Volver") { _, _ ->
                showFolderBrowserDialog(parentDir.absolutePath)
            }
            .show()
    }

    private fun showAddLibraryConfirmDialog(chosenDir: File) {
        val nameInput = EditText(this).apply {
            hint = "Nombre de la biblioteca (ej: Juegos PC)"
            setText(chosenDir.name.ifBlank { "Juegos" })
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
        AlertDialog.Builder(this)
            .setTitle("Agregar biblioteca:\n${chosenDir.absolutePath}")
            .setView(wrap)
            .setPositiveButton("Agregar y escanear") { _, _ ->
                val libName = nameInput.text.toString().trim().ifBlank { chosenDir.name.ifBlank { "Juegos" } }
                val platform = platformInput.text.toString().trim()
                val kind = if (platform.isNotBlank() && !platform.equals("PC", ignoreCase = true)) "rom" else "mixed"
                Thread {
                    try {
                        GameFinDb(applicationContext).use { db ->
                            val id = db.insertLibrary(libName, chosenDir.absolutePath, kind, platform)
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
