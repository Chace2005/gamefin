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
import android.widget.TextView
import android.widget.Toast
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
    private lateinit var tvDrivesList: TextView
    private lateinit var tvUpdateStatus: TextView
    private lateinit var btnCheckUpdate: Button
    private lateinit var btnInstallUpdate: Button
    private var pendingApkUrl: String = ""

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

        btnCheckUpdate.setOnClickListener { checkForUpdates() }
        btnInstallUpdate.setOnClickListener {
            if (pendingApkUrl.isNotEmpty()) {
                tvUpdateStatus.text = "Descargando nuevo APK desde GitHub..."
                btnInstallUpdate.isEnabled = false
                Thread {
                    try {
                        GitHubUpdater.downloadAndInstallApk(this, pendingApkUrl)
                        runOnUiThread {
                            tvUpdateStatus.text = "Instalador abierto. Confirmá la actualización."
                            btnInstallUpdate.isEnabled = true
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
        val roots = mutableListOf<String>()
        val storageDir = File("/storage")
        storageDir.listFiles()?.forEach { f ->
            if (f.isDirectory && f.name !in listOf("self", "emulated")) {
                val readable = if (f.canRead()) "✓" else "🔒"
                roots.add("$readable ${f.absolutePath}  (USB / SD)")
            }
        }
        val internal = Environment.getExternalStorageDirectory()
        if (internal != null && internal.exists()) {
            val readable = if (internal.canRead()) "✓" else "🔒"
            roots.add("$readable ${internal.absolutePath}  (Interno)")
        }
        tvDrivesList.text = if (roots.isEmpty()) {
            "No se detectaron volúmenes todavía. Conectá tu disco USB y tocá Actualizar."
        } else {
            roots.joinToString("\n")
        }
    }
}
