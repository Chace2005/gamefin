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

## Instalación en Tablet Android (APK nativo)

Si tenés tu servidor (junto con Jellyfin y tu disco externo USB) en una **tablet Android**:

1. Descargá el APK `GameFin-Server-APK` desde la pestaña **Actions** (o **Releases**) de este repositorio en GitHub e instalalo en la tablet.
2. Abrí **GameFin Server** en la tablet:
   - Tocá **Conceder acceso a archivos** (para leer el disco externo USB).
   - Tocá **Iniciar Servidor** (corre en segundo plano con notificación fija).
3. En la pantalla de la tablet vas a ver:
   - La URL local (ej. `http://192.168.1.50:8097`).
   - La ruta exacta de tu disco externo USB (ej. `/storage/1A2B-3C4D`).
4. **Desde tu PC** abrí esa URL en el navegador, entrá a **Bibliotecas** y pegá la ruta del disco externo (ej. `/storage/1A2B-3C4D/Juegos`). ¡Listo!

## Lanzador Gráfico estilo Switch 2 en Bazzite / Linux (AppImage)

En **Bazzite** (o SteamOS / cualquier Linux x86_64):

1. Descargá **`GameFin-Duo-x86_64.AppImage`** desde la sección **Releases** de GitHub.
2. En Bazzite, abrilo con **Gear Lever** (o dale permisos con `chmod +x GameFin-Duo-x86_64.AppImage`) y opcionalmente agregalo como **Juego que no es de Steam** para usarlo en **Modo Juego** con mando.
3. Incluye Node.js 22 embebido, interfaz estilo **Nintendo Switch 2 (Hooandee Duo)** con modo claro/oscuro, navegación por mando y soporte automático de **`umu-run` (Proton)** / `wine` para lanzar juegos portables `.exe` sincronizando tus partidas con Google Drive y tu tablet.

---

## Cliente de escritorio (Instalación 1-clic + Modo `play` estilo Steam Cloud)

Desde cualquier PC de tu red local podés usar `client/gamefin-client.mjs`:

```bash
# Ver juegos disponibles en el servidor
node client/gamefin-client.mjs list --server http://192.168.1.10:8097

# Descargar (con reanudación) e instalar / extraer / montar ISO automáticamente
node client/gamefin-client.mjs install 1 --dest "C:\Juegos" --server http://192.168.1.10:8097

# Jugar con sincronización automática estilo Steam Cloud:
# (1) Baja tu última partida -> (2) Abre el juego -> (3) Sube tu progreso al cerrar
node client/gamefin-client.mjs play 1 --server http://192.168.1.10:8097

# Respaldo / restauración manual (si cargaste la ruta en la web, no hace falta pasarla)
node client/gamefin-client.mjs save-push 1 --server http://192.168.1.10:8097
node client/gamefin-client.mjs save-pull 1 --server http://192.168.1.10:8097
```

El cliente expande automáticamente variables multiplataforma en la **Ruta típica de partidas guardadas**:
`%APPDATA%`, `%LOCALAPPDATA%`, `%USERPROFILE%`, `%DOCUMENTS%`, `%GAME_DIR%` (carpeta del juego portable), `~` y `$HOME`.
