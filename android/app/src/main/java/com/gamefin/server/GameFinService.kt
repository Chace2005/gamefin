package com.gamefin.server

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder
import android.os.PowerManager
import androidx.core.app.NotificationCompat
import java.net.Inet4Address
import java.net.NetworkInterface

class GameFinService : Service() {
    companion object {
        const val PORT = 8097
        const val CHANNEL_ID = "gamefin_server_channel"
        const val NOTIF_ID = 8097
        const val ACTION_START = "com.gamefin.server.START"
        const val ACTION_STOP = "com.gamefin.server.STOP"

        @Volatile
        var isRunning: Boolean = false
            private set

        fun getLocalIpAddress(): String {
            return try {
                val interfaces = NetworkInterface.getNetworkInterfaces()
                while (interfaces.hasMoreElements()) {
                    val iface = interfaces.nextElement()
                    if (iface.isLoopback || !iface.isUp) continue
                    val addrs = iface.inetAddresses
                    while (addrs.hasMoreElements()) {
                        val addr = addrs.nextElement()
                        if (!addr.isLoopbackAddress && addr is Inet4Address) {
                            val ip = addr.hostAddress
                            if (!ip.isNullOrBlank()) return ip
                        }
                    }
                }
                "127.0.0.1"
            } catch (_: Exception) {
                "127.0.0.1"
            }
        }
    }

    private var httpServer: GameFinHttpServer? = null
    private var lanDiscovery: LanDiscoveryResponder? = null
    private var wakeLock: PowerManager.WakeLock? = null

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (intent?.action == ACTION_STOP) {
            stopServer()
            stopSelf()
            return START_NOT_STICKY
        }

        createNotificationChannel()
        val url = "http://${getLocalIpAddress()}:$PORT"
        val notification = buildNotification(url)

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            startForeground(NOTIF_ID, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC)
        } else {
            startForeground(NOTIF_ID, notification)
        }

        startServer()
        return START_STICKY
    }

    private fun startServer() {
        if (httpServer != null) return
        val pm = getSystemService(Context.POWER_SERVICE) as PowerManager
        wakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "GameFin::ServerWakeLock").apply {
            setReferenceCounted(false)
            acquire()
        }
        val db = GameFinDb(applicationContext)
        httpServer = GameFinHttpServer(applicationContext, PORT).also { it.start() }
        lanDiscovery = LanDiscoveryResponder(
            serverNameProvider = { db.getSetting("server_name", "GameFin Android") },
            httpPort = PORT
        ).also { it.start() }
        isRunning = true
    }

    private fun stopServer() {
        lanDiscovery?.stop()
        lanDiscovery = null
        httpServer?.stop()
        httpServer = null
        wakeLock?.let { if (it.isHeld) it.release() }
        wakeLock = null
        isRunning = false
    }

    override fun onDestroy() {
        stopServer()
        super.onDestroy()
    }

    private fun createNotificationChannel() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val channel = NotificationChannel(
                CHANNEL_ID,
                "GameFin Server",
                NotificationManager.IMPORTANCE_LOW
            ).apply {
                description = "Mantiene el servidor GameFin activo en tu red local"
            }
            val nm = getSystemService(NotificationManager::class.java)
            nm.createNotificationChannel(channel)
        }
    }

    private fun buildNotification(url: String): Notification {
        val openIntent = PendingIntent.getActivity(
            this,
            0,
            Intent(this, MainActivity::class.java),
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT
        )
        val stopIntent = PendingIntent.getService(
            this,
            1,
            Intent(this, GameFinService::class.java).setAction(ACTION_STOP),
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT
        )
        return NotificationCompat.Builder(this, CHANNEL_ID)
            .setContentTitle("GameFin Server activo")
            .setContentText("Configurá desde tu PC en $url")
            .setSmallIcon(R.drawable.ic_launcher_gamefin)
            .setOngoing(true)
            .setContentIntent(openIntent)
            .addAction(0, "Detener", stopIntent)
            .build()
    }
}
