import dgram from 'node:dgram';
import os from 'node:os';
import { PORT } from './config.js';
import { getSetting } from './db.js';

export const DISCOVERY_PORT = 8098;
export const DISCOVERY_MAGIC = 'GAMEFIN_DISCOVER_V1';

export function getLocalIpv4() {
  const ifaces = os.networkInterfaces();
  for (const entries of Object.values(ifaces)) {
    for (const addr of entries || []) {
      if (addr.family === 'IPv4' && !addr.internal) {
        return addr.address;
      }
    }
  }
  return '127.0.0.1';
}

export function startLanDiscoveryResponder(logger) {
  const socket = dgram.createSocket({ type: 'udp4', reuseAddr: true });

  socket.on('error', (err) => {
    logger?.warn?.(`LAN discovery UDP error: ${err.message}`);
  });

  socket.on('message', (msg, rinfo) => {
    const text = msg.toString('utf8').trim();
    if (text !== DISCOVERY_MAGIC) return;

    const payload = JSON.stringify({
      magic: 'GAMEFIN_SERVER_V1',
      name: getSetting('server_name', 'GameFin'),
      version: '0.2.0',
      ip: getLocalIpv4(),
      port: PORT,
      platform: process.platform,
    });

    socket.send(Buffer.from(payload), rinfo.port, rinfo.address);
  });

  socket.bind(DISCOVERY_PORT, () => {
    try {
      socket.setBroadcast(true);
    } catch {
      // ignore
    }
    logger?.info?.(`LAN auto-discovery activo en UDP :${DISCOVERY_PORT}`);
  });

  return socket;
}
