package com.gamefin.server

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import androidx.core.content.ContextCompat
import kotlin.concurrent.thread

class BootAndUsbReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent?) {
        val action = intent?.action ?: return
        val db = GameFinDb(context.applicationContext)

        if (action == Intent.ACTION_BOOT_COMPLETED) {
            val autoStart = db.getSetting("auto_start_on_boot", "1") == "1"
            if (autoStart) {
                val svc = Intent(context, GameFinService::class.java).setAction(GameFinService.ACTION_START)
                runCatching { ContextCompat.startForegroundService(context, svc) }
            }
        } else if (action == Intent.ACTION_MEDIA_MOUNTED) {
            // Auto-rescan libraries in background when external USB disk is plugged in
            thread(isDaemon = true, name = "GameFin-USB-Rescan") {
                runCatching {
                    Thread.sleep(2500)
                    LibraryScanner.scanAll(db)
                }
            }
        }
    }
}
