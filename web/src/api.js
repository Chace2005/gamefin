const API_BASE = '';
const USER_STORAGE_KEY = 'gamefin_active_user';

export function getStoredUser() {
  try {
    const raw = localStorage.getItem(USER_STORAGE_KEY);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

export function setStoredUser(user) {
  if (!user) {
    localStorage.removeItem(USER_STORAGE_KEY);
  } else {
    localStorage.setItem(USER_STORAGE_KEY, JSON.stringify(user));
  }
}

async function request(path, options = {}) {
  const activeUser = getStoredUser();
  const headers = new Headers(options.headers || {});
  if (activeUser?.id) {
    headers.set('X-GameFin-User', String(activeUser.id));
  }
  const res = await fetch(`${API_BASE}${path}`, { ...options, headers });
  const contentType = res.headers.get('content-type') || '';
  const data = contentType.includes('application/json') ? await res.json() : null;
  if (!res.ok) {
    throw new Error(data?.error || `Error HTTP ${res.status}`);
  }
  return data;
}

export const api = {
  getStats: () => request('/api/stats'),
  getSystemStatus: () => request('/api/system/status'),
  getSettings: () => request('/api/settings'),
  updateSettings: (body) =>
    request('/api/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }),
  testDrive: () => request('/api/drive/test', { method: 'POST' }),
  syncAllDrive: () => request('/api/drive/sync-all', { method: 'POST' }),
  backupCatalogToDrive: () => request('/api/drive/backup-catalog', { method: 'POST' }),

  // Users & Profiles
  getUsers: () => request('/api/users'),
  createUser: (body) =>
    request('/api/users', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }),
  loginUser: (user_id, pin = '') =>
    request('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ user_id, pin }),
    }),
  deleteUser: (id) => request(`/api/users/${id}`, { method: 'DELETE' }),

  // Libraries & Filesystem Browser
  browseFs: (dirPath = '') =>
    request(`/api/fs/browse${dirPath ? `?path=${encodeURIComponent(dirPath)}` : ''}`),
  mkdirFs: (parent_path, name) =>
    request('/api/fs/mkdir', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ parent_path, name }),
    }),
  getLibraries: () => request('/api/libraries'),
  createLibrary: (body) =>
    request('/api/libraries', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }),
  importDriveRoot: (folder) =>
    request('/api/libraries/import-drive-root', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ folder }),
    }),
  renameLibrary: (id, name) =>
    request(`/api/libraries/${id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name }),
    }),
  deleteLibrary: (id) => request(`/api/libraries/${id}`, { method: 'DELETE' }),
  scanLibrary: (id) => request(`/api/libraries/${id}/scan`, { method: 'POST' }),
  scanAllLibraries: () => request('/api/libraries/scan-all', { method: 'POST' }),

  // Games & Metadata
  getGames: (params = {}) => {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) {
      if (v !== undefined && v !== null && v !== '') qs.set(k, String(v));
    }
    const query = qs.toString() ? `?${qs.toString()}` : '';
    return request(`/api/games${query}`);
  },
  getGame: (id) => request(`/api/games/${id}`),
  createExternalGame: (body) =>
    request('/api/games/external', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }),
  deleteGame: (id) => request(`/api/games/${id}`, { method: 'DELETE' }),
  detectSavePath: (id) => request(`/api/games/${id}/detect-save-path`),
  updateGame: (id, body) =>
    request(`/api/games/${id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }),
  setGameCollection: (id, collection_tag) =>
    request(`/api/games/${id}/collection`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ collection_tag }),
    }),
  verifyGameIntegrity: (id) =>
    request(`/api/games/${id}/verify`, {
      method: 'POST',
    }),
  enqueueRemoteInstall: (game_id, target_device = '*', action = 'install') =>
    request('/api/remote-queue', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ game_id, target_device, action }),
    }),
  uploadCover: (id, file) => {
    const fd = new FormData();
    fd.append('file', file);
    return request(`/api/games/${id}/cover`, { method: 'POST', body: fd });
  },
  searchMetadata: (q, provider = 'steam') =>
    request(`/api/metadata/search?q=${encodeURIComponent(q)}&provider=${encodeURIComponent(provider)}`),
  autoFetchCovers: () => request('/api/games/auto-covers', { method: 'POST' }),
  autoFetchTags: () => request('/api/games/auto-tags', { method: 'POST' }),
  testAi: (body = null) =>
    request('/api/ai/test', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body || {}),
    }),
  aiCleanName: (id, apply = true) =>
    request(`/api/games/${id}/ai/clean-name`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ apply }),
    }),
  aiCleanNamesBatch: (limit = 20) =>
    request('/api/games/ai/clean-names-batch', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ limit }),
    }),
  aiImproveMetadata: (id) =>
    request(`/api/games/${id}/ai/improve-metadata`, { method: 'POST' }),
  aiSuggestSaves: (id) =>
    request(`/api/games/${id}/ai/suggest-saves`, { method: 'POST' }),
  checkUpdate: () => request('/api/update/check'),
  getDeviceInstalls: () => request('/api/devices/installs'),
  sendRemoteCommand: (device, action, game_id = '') =>
    request('/api/devices/remote-command', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ device, action, game_id }),
    }),
  wakePc: (mac = '') =>
    request('/api/wol', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(mac ? { mac } : {}),
    }),

  // Cloud Saves
  getAllSaves: (limit = 100) => request(`/api/saves?limit=${limit}`),
  uploadSave: (gameId, { file, slot_name, device_name, notes }) => {
    const fd = new FormData();
    fd.append('slot_name', slot_name || 'Principal');
    fd.append('device_name', device_name || 'Web');
    fd.append('notes', notes || '');
    fd.append('file', file);
    return request(`/api/games/${gameId}/saves`, { method: 'POST', body: fd });
  },
  deleteSave: (saveId) => request(`/api/saves/${saveId}`, { method: 'DELETE' }),

  // Chunked upload directly to external disk (4 MB chunks) OR directly to Google Drive (8 MB resumable chunks)
  uploadGameFile: async ({ libraryId, subfolder, file, isDrive = false, onProgress, signal }) => {
    if (isDrive) {
      const tok = await request(`/api/libraries/${libraryId}/drive-upload-token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ subfolder: subfolder || '' }),
      });
      if (!tok.access_token || !tok.folder_id) {
        throw new Error(tok.error || 'No se pudo obtener token de Google Drive.');
      }

      const initRes = await fetch(
        'https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable',
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${tok.access_token}`,
            'Content-Type': 'application/json; charset=UTF-8',
            'X-Upload-Content-Type': file.type || 'application/octet-stream',
            'X-Upload-Content-Length': String(file.size),
          },
          body: JSON.stringify({
            name: file.name,
            parents: [tok.folder_id],
          }),
          signal,
        }
      );
      const sessionUrl = initRes.headers.get('location');
      if (!initRes.ok || !sessionUrl) {
        const errTxt = await initRes.text().catch(() => '');
        throw new Error(`No se pudo iniciar subida a Google Drive (HTTP ${initRes.status}): ${errTxt.slice(0, 160)}`);
      }

      // Single continuous PUT stream via XHR saturates full fiber bandwidth (no 8 MB round-trip stalls)
      // while still reporting smooth real-time progress and supporting instant cancellation.
      const startTime = Date.now();
      await new Promise((resolve, reject) => {
        const xhr = new XMLHttpRequest();
        xhr.open('PUT', sessionUrl, true);
        xhr.setRequestHeader('Content-Type', file.type || 'application/octet-stream');

        const onAbort = () => {
          try { xhr.abort(); } catch {}
          reject(new Error('Subida cancelada por el usuario.'));
        };
        if (signal) {
          if (signal.aborted) return onAbort();
          signal.addEventListener('abort', onAbort, { once: true });
        }

        xhr.upload.onprogress = (ev) => {
          const loaded = ev.loaded || 0;
          const total = ev.lengthComputable && ev.total > 0 ? ev.total : file.size;
          const elapsedSec = Math.max(0.1, (Date.now() - startTime) / 1000);
          onProgress?.({
            uploaded: loaded,
            total,
            percent: Math.min(99, Math.round((loaded / Math.max(1, total)) * 100)),
            speedBps: loaded / elapsedSec,
          });
        };

        xhr.onload = () => {
          if (signal) signal.removeEventListener('abort', onAbort);
          if (xhr.status >= 200 && xhr.status < 300) {
            const elapsedSec = Math.max(0.1, (Date.now() - startTime) / 1000);
            onProgress?.({
              uploaded: file.size,
              total: file.size,
              percent: 100,
              speedBps: file.size / elapsedSec,
            });
            resolve();
          } else {
            reject(
              new Error(`Error subiendo a Google Drive (HTTP ${xhr.status}): ${(xhr.responseText || '').slice(0, 160)}`)
            );
          }
        };

        xhr.onerror = () => {
          if (signal) signal.removeEventListener('abort', onAbort);
          reject(new Error('Error de red durante la subida directa a Google Drive.'));
        };

        xhr.send(file);
      });

      await request(`/api/libraries/${libraryId}/scan`, { method: 'POST' }).catch(() => {});
      return { ok: true, size_bytes: file.size, drive: true };
    }

    const CHUNK_SIZE = 4 * 1024 * 1024;
    const init = await request('/api/uploads/init', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        library_id: libraryId,
        subfolder,
        file_name: file.name,
        total_size: file.size,
      }),
    });

    const uploadId = init.upload_id;
    const startTime = Date.now();
    let offset = 0;

    try {
      while (offset < file.size) {
        if (signal?.aborted) {
          await request(`/api/uploads/${uploadId}`, { method: 'DELETE' });
          throw new Error('Subida cancelada por el usuario.');
        }
        const chunk = file.slice(offset, Math.min(offset + CHUNK_SIZE, file.size));
        const fd = new FormData();
        fd.append('chunk', chunk, 'chunk.bin');
        await request(`/api/uploads/${uploadId}/chunk`, { method: 'POST', body: fd });
        offset += chunk.size;
        const elapsedSec = Math.max(0.1, (Date.now() - startTime) / 1000);
        onProgress?.({
          uploaded: offset,
          total: file.size,
          percent: Math.round((offset / file.size) * 100),
          speedBps: offset / elapsedSec,
        });
      }
      return await request(`/api/uploads/${uploadId}/complete`, { method: 'POST' });
    } catch (err) {
      await request(`/api/uploads/${uploadId}`, { method: 'DELETE' }).catch(() => {});
      throw err;
    }
  },

  gameDownloadUrl: (gameId) => `${API_BASE}/api/games/${gameId}/download`,
  fileDownloadUrl: (fileId) => `${API_BASE}/api/files/${fileId}/download`,
  saveDownloadUrl: (saveId, source = 'auto') =>
    `${API_BASE}/api/saves/${saveId}/download${source !== 'auto' ? `?source=${source}` : ''}`,
};

export function formatBytes(bytes) {
  if (!bytes || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
  return `${(bytes / 1024 ** i).toFixed(i >= 2 ? 2 : 0)} ${units[i]}`;
}

export function formatDate(iso) {
  if (!iso) return '—';
  const normalized = iso.includes('T') ? iso : `${iso.replace(' ', 'T')}Z`;
  const d = new Date(normalized);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString('es-ES', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

export function formatPlaytime(seconds) {
  const sec = Number(seconds) || 0;
  if (sec <= 0) return '';
  if (sec < 3600) return `${Math.max(1, Math.round(sec / 60))} min`;
  return `${(sec / 3600).toFixed(1)} h`;
}

export const GENRE_TAGS = [
  { id: 'Acción', label: 'Acción', icon: '⚔️', aliases: ['accion', 'action', 'shooter', 'hack and slash'] },
  { id: 'Aventura', label: 'Aventura', icon: '🧭', aliases: ['aventura', 'adventure'] },
  { id: 'Deportes', label: 'Deportes', icon: '⚽', aliases: ['deportes', 'sports', 'futbol', 'soccer'] },
  { id: 'Música', label: 'Música', icon: '🎵', aliases: ['musica', 'music', 'rhythm', 'ritmo'] },
  { id: 'RPG', label: 'RPG', icon: '🧙', aliases: ['rpg', 'rol', 'role-playing', 'jrpg'] },
  { id: 'Carreras', label: 'Carreras', icon: '🏎️', aliases: ['carreras', 'racing', 'conduccion'] },
  { id: 'Terror', label: 'Terror', icon: '👻', aliases: ['terror', 'horror', 'survival horror'] },
  { id: 'Estrategia', label: 'Estrategia', icon: '♟️', aliases: ['estrategia', 'strategy', 'tactics'] },
  { id: 'Lucha', label: 'Lucha', icon: '🥊', aliases: ['lucha', 'fighting', 'pelea'] },
  { id: 'Plataformas', label: 'Plataformas', icon: '🍄', aliases: ['plataformas', 'platform', 'platformer', 'metroidvania'] },
  { id: 'Simulación', label: 'Simulación', icon: '✈️', aliases: ['simulacion', 'simulation', 'sim'] },
  { id: 'Indie', label: 'Indie', icon: '✨', aliases: ['indie'] },
  { id: '+18', label: 'Mayores de 18', icon: '🔞', aliases: ['+18', '18+', 'mayores de 18', 'adult', 'adulto', 'nsfw', 'eroge'] },
];

export function matchesGenreTag(genresText, tagId) {
  if (!tagId) return true;
  const norm = String(genresText || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '');
  if (!norm) return false;
  const tag = GENRE_TAGS.find((t) => t.id === tagId);
  const aliases = tag ? tag.aliases : [tagId.toLowerCase()];
  return aliases.some((a) => norm.includes(a));
}

export const COLLECTION_LABELS = {
  playing: { label: '🎮 Jugando', cls: 'bg-cyan-500/20 text-cyan-300 border-cyan-500/30' },
  completed: { label: '✅ Terminado', cls: 'bg-emerald-500/20 text-emerald-300 border-emerald-500/30' },
  backlog: { label: '📌 Pendiente', cls: 'bg-amber-500/20 text-amber-300 border-amber-500/30' },
  retro: { label: '👾 Retro', cls: 'bg-purple-500/20 text-purple-300 border-purple-500/30' },
};

export const GAME_TYPE_LABELS = {
  installer: { label: 'Instalador', color: 'bg-sky-500/20 text-sky-300 border-sky-500/30' },
  portable: { label: 'Portable', color: 'bg-emerald-500/20 text-emerald-300 border-emerald-500/30' },
  iso: { label: 'ISO', color: 'bg-purple-500/20 text-purple-300 border-purple-500/30' },
  rom: { label: 'ROM', color: 'bg-amber-500/20 text-amber-300 border-amber-500/30' },
  archive: { label: 'Comprimido', color: 'bg-indigo-500/20 text-indigo-300 border-indigo-500/30' },
  external: { label: 'Externo / Saves', color: 'bg-cyan-500/20 text-cyan-300 border-cyan-500/30' },
};
