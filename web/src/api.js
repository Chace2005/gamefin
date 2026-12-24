const API_BASE = '';

async function request(path, options = {}) {
  const res = await fetch(`${API_BASE}${path}`, options);
  const contentType = res.headers.get('content-type') || '';
  const data = contentType.includes('application/json') ? await res.json() : null;
  if (!res.ok) {
    throw new Error(data?.error || `Error HTTP ${res.status}`);
  }
  return data;
}

export const api = {
  getStats: () => request('/api/stats'),
  getSettings: () => request('/api/settings'),
  updateSettings: (body) =>
    request('/api/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }),

  getLibraries: () => request('/api/libraries'),
  createLibrary: (body) =>
    request('/api/libraries', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }),
  deleteLibrary: (id) => request(`/api/libraries/${id}`, { method: 'DELETE' }),
  scanLibrary: (id) => request(`/api/libraries/${id}/scan`, { method: 'POST' }),
  scanAllLibraries: () => request('/api/libraries/scan-all', { method: 'POST' }),

  getGames: (params = {}) => {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) {
      if (v !== undefined && v !== null && v !== '') qs.set(k, String(v));
    }
    const query = qs.toString() ? `?${qs.toString()}` : '';
    return request(`/api/games${query}`);
  },
  getGame: (id) => request(`/api/games/${id}`),
  updateGame: (id, body) =>
    request(`/api/games/${id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }),
  uploadCover: (id, file) => {
    const fd = new FormData();
    fd.append('file', file);
    return request(`/api/games/${id}/cover`, { method: 'POST', body: fd });
  },
  searchMetadata: (q, provider = 'steam') =>
    request(`/api/metadata/search?q=${encodeURIComponent(q)}&provider=${encodeURIComponent(provider)}`),
  autoFetchCovers: () => request('/api/games/auto-covers', { method: 'POST' }),
  checkUpdate: () => request('/api/update/check'),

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

export const GAME_TYPE_LABELS = {
  installer: { label: 'Instalador', color: 'bg-sky-500/20 text-sky-300 border-sky-500/30' },
  portable: { label: 'Portable', color: 'bg-emerald-500/20 text-emerald-300 border-emerald-500/30' },
  iso: { label: 'ISO', color: 'bg-purple-500/20 text-purple-300 border-purple-500/30' },
  rom: { label: 'ROM', color: 'bg-amber-500/20 text-amber-300 border-amber-500/30' },
  archive: { label: 'Comprimido', color: 'bg-indigo-500/20 text-indigo-300 border-indigo-500/30' },
};
