# GameFin

**GameFin** es un servidor local de copias de seguridad de juegos y partidas guardadas inspirado en **Jellyfin**. Te permite organizar en un disco tus respaldos de juegos (PC instaladores, portables, ISOs, DLCs/parches y ROMs), verlos con carátulas desde el navegador, descargarlos por red local con reanudación e instalarlos o sincronizar tus partidas guardadas desde cualquier PC.

## Características principales

- **Bibliotecas de disco estilo Jellyfin:** Agregá una o varias carpetas de tu disco (`PC`, `Portables`, `ROMs`, o mixtas) y escaneá automáticamente.
- **Soporte para todo tipo de respaldos:** Detecta instaladores (`.exe`, `.msi`), imágenes `.iso`, juegos portables, archivos comprimidos (`.zip`, `.7z`, `.rar`), subcarpetas de `DLC / Parches` y ROMs de consolas (`.nsp`, `.xci`, `.chd`, `.rvz`, `.gba`, `.nds`, etc.).
- **Partidas Guardadas (Cloud Saves):** Historial versionado de progreso por juego, con perfil/slot, nombre del dispositivo, notas, verificación SHA-256, subida/descarga web y sincronización por CLI (`save-push` / `save-pull`).
- **Descargas rápidas en LAN:** Streaming directo desde disco con `HTTP Range` (pausa y reanudación para archivos de decenas de GB) y empaquetado `.zip` al vuelo para carpetas completas sin duplicar espacio en disco.
- **Metadatos y carátulas:** Detecta carátulas locales (`cover.jpg`, `poster.png`), permite subir imágenes propias o buscar metadatos automáticamente vía RAWG API (opcional).
- **Multiplataforma:** Corre en Windows, Linux y Docker (puerto por defecto `8097`, justo al lado de Jellyfin `8096`).

---

## Instalación rápida (Windows / Linux)

Requiere **Node.js 22+**.

```bash
# 1. Instalar dependencias de servidor, web y cliente
npm run install:all

# 2. Compilar la interfaz web
npm run build:web

# 3. Iniciar el servidor (puerto 8097)
npm start
```

Abrí `http://localhost:8097` (o `http://<IP-de-tu-servidor>:8097` desde otra PC de tu casa).

## Instalación con Docker (al lado de Jellyfin)

Editá el volumen `/ruta/a/tus/juegos:/games:ro` en `docker-compose.yml` y ejecutá:

```bash
docker compose up -d --build
```

Luego en la web de GameFin agregá `/games` como biblioteca.

---

## Cliente de escritorio (Instalación 1-clic + Cloud Saves)

Desde cualquier PC de tu red local podés usar `client/gamefin-client.mjs`:

```bash
# Ver juegos disponibles en el servidor
node client/gamefin-client.mjs list --server http://192.168.1.10:8097

# Descargar (con reanudación) e instalar / extraer / montar ISO automáticamente
node client/gamefin-client.mjs install 1 --dest "C:\Juegos" --server http://192.168.1.10:8097

# Subir copia de partidas guardadas de una carpeta al servidor
node client/gamefin-client.mjs save-push 1 "C:\Users\TuUsuario\Documents\My Games\MiJuego" --slot "Principal" --notes "Nivel 45" --server http://192.168.1.10:8097

# Restaurar la última partida guardada (crea respaldo local de seguridad antes de sobrescribir)
node client/gamefin-client.mjs save-pull 1 "C:\Users\TuUsuario\Documents\My Games\MiJuego" --server http://192.168.1.10:8097
```
