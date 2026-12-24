import { PlusCircle, Search, X } from 'lucide-react';
import { useState } from 'react';
import { api } from '../api.js';

export default function AddExternalGameModal({ onClose, onCreated }) {
  const [searchQ, setSearchQ] = useState('');
  const [results, setResults] = useState([]);
  const [searching, setSearching] = useState(false);

  const [title, setTitle] = useState('');
  const [platform, setPlatform] = useState('PC');
  const [releaseYear, setReleaseYear] = useState('');
  const [genres, setGenres] = useState('');
  const [coverUrl, setCoverUrl] = useState('');
  const [backdropUrl, setBackdropUrl] = useState('');
  const [description, setDescription] = useState('');
  const [savePathHint, setSavePathHint] = useState('');
  const [notes, setNotes] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  async function handleSteamSearch() {
    if (!searchQ.trim()) return;
    setSearching(true);
    setError('');
    try {
      const res = await api.searchMetadata(searchQ.trim(), 'steam');
      setResults(res.results || []);
    } catch (err) {
      setError(err.message);
    } finally {
      setSearching(false);
    }
  }

  async function handleSubmit(e) {
    e.preventDefault();
    if (!title.trim()) return;
    setSaving(true);
    setError('');
    try {
      const res = await api.createExternalGame({
        title: title.trim(),
        platform: platform.trim() || 'PC',
        release_year: releaseYear || null,
        genres,
        cover_url: coverUrl,
        backdrop_url: backdropUrl,
        description,
        save_path_hint: savePathHint,
        notes,
      });
      onCreated(res.game);
      onClose();
    } catch (err) {
      setError(err.message);
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="fixed inset-0 z-50 bg-black/80 backdrop-blur-sm flex items-center justify-center p-4">
      <div className="w-full max-w-2xl bg-jf-surface border border-jf-border rounded-2xl shadow-2xl overflow-hidden max-h-[92vh] flex flex-col">
        <div className="px-6 py-4 border-b border-jf-border flex items-center justify-between">
          <div className="flex items-center gap-2">
            <PlusCircle className="w-5 h-5 text-jf-cyan" />
            <h2 className="font-semibold text-lg text-white">
              Agregar Juego Externo (Sin archivos en el servidor)
            </h2>
          </div>
          <button onClick={onClose} className="text-slate-400 hover:text-white">
            <X className="w-5 h-5" />
          </button>
        </div>

        <div className="p-6 overflow-y-auto space-y-5">
          <p className="text-xs text-slate-400">
            Agregá cualquier juego que ya tengas instalado en tu PC o Bazzite (Steam, Epic, GOG,
            emulador, etc.) para tenerlo en tu catálogo y sincronizar sus{' '}
            <strong className="text-emerald-300">Partidas Guardadas (Disco Local + Google Drive)</strong>.
          </p>

          {error && (
            <div className="p-3 rounded-lg bg-red-500/15 border border-red-500/40 text-sm text-red-200">
              {error}
            </div>
          )}

          {/* Quick Steam Search */}
          <div className="p-4 rounded-xl bg-jf-card/60 border border-jf-border space-y-3">
            <label className="block text-xs font-semibold text-white">
              1. Buscar en Steam para autocompletar carátula y datos (opcional)
            </label>
            <div className="flex gap-2">
              <input
                type="text"
                value={searchQ}
                onChange={(e) => setSearchQ(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    handleSteamSearch();
                  }
                }}
                placeholder="Ej: Elden Ring, Hollow Knight, Cyberpunk 2077..."
                className="flex-1 px-3 py-2 rounded-lg bg-jf-bg border border-jf-border text-sm text-white"
              />
              <button
                type="button"
                onClick={handleSteamSearch}
                disabled={searching}
                className="px-4 py-2 rounded-lg bg-jf-card hover:bg-jf-border border border-jf-border text-sm text-white flex items-center gap-1.5"
              >
                <Search className="w-4 h-4 text-jf-cyan" />
                {searching ? 'Buscando...' : 'Buscar'}
              </button>
            </div>

            {results.length > 0 && (
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                {results.map((r, i) => (
                  <button
                    key={r.steam_appid || i}
                    type="button"
                    onClick={() => {
                      setTitle(r.title || '');
                      setReleaseYear(r.release_year || '');
                      setGenres(r.genres || '');
                      setCoverUrl(r.cover_url || '');
                      setBackdropUrl(r.backdrop_url || '');
                      setDescription(r.description || '');
                      setResults([]);
                    }}
                    className="flex items-center gap-3 p-2 rounded-lg bg-jf-bg hover:bg-jf-border/60 border border-jf-border text-left transition"
                  >
                    {(r.cover_url || r.header_url) && (
                      <img
                        src={r.cover_url || r.header_url}
                        alt=""
                        className="w-10 h-14 rounded object-cover shrink-0 bg-jf-card"
                      />
                    )}
                    <div className="min-w-0">
                      <p className="text-sm font-medium text-white truncate">{r.title}</p>
                      <p className="text-xs text-slate-400 truncate">
                        {r.release_year || '—'} • {r.genres || 'Steam'}
                      </p>
                    </div>
                  </button>
                ))}
              </div>
            )}
          </div>

          <form onSubmit={handleSubmit} className="space-y-3">
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
              <div className="sm:col-span-2">
                <label className="block text-xs text-slate-400 mb-1">Título del juego *</label>
                <input
                  type="text"
                  required
                  value={title}
                  onChange={(e) => setTitle(e.target.value)}
                  placeholder="Nombre del juego"
                  className="w-full px-3 py-2 rounded-lg bg-jf-bg border border-jf-border text-sm text-white"
                />
              </div>
              <div>
                <label className="block text-xs text-slate-400 mb-1">Plataforma</label>
                <input
                  type="text"
                  value={platform}
                  onChange={(e) => setPlatform(e.target.value)}
                  placeholder="PC, Switch, PS2..."
                  className="w-full px-3 py-2 rounded-lg bg-jf-bg border border-jf-border text-sm text-white"
                />
              </div>
            </div>

            <div>
              <label className="block text-xs text-slate-400 mb-1">
                Ruta de partidas guardadas (opcional — si la dejás vacía la detecta automáticamente)
              </label>
              <input
                type="text"
                value={savePathHint}
                onChange={(e) => setSavePathHint(e.target.value)}
                placeholder="Ej: %APPDATA%/EldenRing  ó  %DOCUMENTS%/My Games/..."
                className="w-full px-3 py-2 rounded-lg bg-jf-bg border border-jf-border text-sm text-white font-mono"
              />
            </div>

            <div>
              <label className="block text-xs text-slate-400 mb-1">URL de carátula (opcional)</label>
              <input
                type="text"
                value={coverUrl}
                onChange={(e) => setCoverUrl(e.target.value)}
                placeholder="Se completa sola si buscaste en Steam"
                className="w-full px-3 py-2 rounded-lg bg-jf-bg border border-jf-border text-sm text-white"
              />
            </div>

            <div>
              <label className="block text-xs text-slate-400 mb-1">Notas (opcional)</label>
              <input
                type="text"
                value={notes}
                onChange={(e) => setNotes(e.target.value)}
                placeholder="Ej: Instalado en Bazzite y Windows vía Steam/GOG"
                className="w-full px-3 py-2 rounded-lg bg-jf-bg border border-jf-border text-sm text-white"
              />
            </div>

            <button
              type="submit"
              disabled={saving || !title.trim()}
              className="w-full py-2.5 rounded-xl bg-gradient-to-r from-jf-cyan to-jf-purple text-white text-sm font-semibold hover:opacity-90 transition disabled:opacity-50"
            >
              {saving ? 'Agregando...' : 'Agregar al catálogo y habilitar Cloud Saves'}
            </button>
          </form>
        </div>
      </div>
    </div>
  );
}
