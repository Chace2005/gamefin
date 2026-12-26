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
        } else if (action == Intent.ACTION_MEDIA_MOUNTED || action == "android.hardware.usb.action.USB_DEVICE_ATTACHED") {
            // Auto-rescan libraries in background with delayed retry for slow-mounting USB disks
            thread(isDaemon = true, name = "GameFin-USB-Rescan") {
                runCatching {
                    Thread.sleep(3000)
                    LibraryScanner.scanAll(db)
                    Thread.sleep(9000)
                    LibraryScanner.scanAll(db)
                }
            }
        }
    }
}
