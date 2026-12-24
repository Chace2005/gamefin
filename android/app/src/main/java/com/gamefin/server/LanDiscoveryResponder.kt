package com.gamefin.server

import org.json.JSONObject
import java.net.DatagramPacket
import java.net.DatagramSocket
import kotlin.concurrent.thread

class LanDiscoveryResponder(
    private val serverNameProvider: () -> String,
    private val httpPort: Int = GameFinService.PORT
) {
    companion object {
        const val DISCOVERY_PORT = 8098
        const val DISCOVERY_MAGIC = "GAMEFIN_DISCOVER_V1"
    }

    @Volatile
    private var running = false
    private var socket: DatagramSocket? = null

    fun start() {
        if (running) return
        running = true
        thread(isDaemon = true, name = "GameFin-LAN-Discovery") {
            try {
                val ds = DatagramSocket(DISCOVERY_PORT).apply {
                    reuseAddress = true
                    broadcast = true
                }
                socket = ds
                val buf = ByteArray(256)
                while (running && !ds.isClosed) {
                    val packet = DatagramPacket(buf, buf.size)
                    ds.receive(packet)
                    val msg = String(packet.data, 0, packet.length, Charsets.UTF_8).trim()
                    if (msg == DISCOVERY_MAGIC) {
                        val payload = JSONObject().apply {
                            put("magic", "GAMEFIN_SERVER_V1")
                            put("name", serverNameProvider())
                            put("version", GitHubUpdater.CURRENT_VERSION)
                            put("ip", GameFinService.getLocalIpAddress())
                            put("port", httpPort)
                            put("platform", "android")
                        }.toString().toByteArray(Charsets.UTF_8)
                        val reply = DatagramPacket(payload, payload.size, packet.address, packet.port)
                        ds.send(reply)
                    }
                }
            } catch (_: Exception) {
                // Socket closed on stop()
            }
        }
    }

    fun stop() {
        running = false
        runCatching { socket?.close() }
        socket = null
    }
}
