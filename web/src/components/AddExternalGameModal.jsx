import { CheckCircle2, FolderSearch, Gamepad2, Image, PlusCircle, Search, Sparkles, X } from 'lucide-react';
import { useState } from 'react';
import { api } from '../api.js';

const STORE_PRESETS = [
  { id: 'Steam', label: 'Steam', icon: '🎮', platform: 'PC', badge: 'bg-sky-500/20 text-sky-300 border-sky-500/40' },
  { id: 'Epic Games', label: 'Epic Games', icon: '⚡', platform: 'PC', badge: 'bg-slate-500/25 text-slate-200 border-slate-400/40' },
  { id: 'Xbox / Game Pass', label: 'Xbox / MS Store', icon: '🟩', platform: 'PC', badge: 'bg-emerald-500/20 text-emerald-300 border-emerald-500/40' },
  { id: 'GOG', label: 'GOG', icon: '🟣', platform: 'PC', badge: 'bg-purple-500/20 text-purple-300 border-purple-500/40' },
  { id: 'Heroic (Bazzite)', label: 'Heroic / Bazzite', icon: '🛡️', platform: 'PC', badge: 'bg-cyan-500/20 text-cyan-300 border-cyan-500/40' },
  { id: 'Lutris', label: 'Lutris', icon: '🍷', platform: 'PC', badge: 'bg-amber-500/20 text-amber-300 border-amber-500/40' },
  { id: 'Nintendo Switch', label: 'Switch', icon: '🔴', platform: 'Nintendo Switch', badge: 'bg-red-500/20 text-red-300 border-red-500/40' },
  { id: 'PlayStation', label: 'PlayStation', icon: '🔷', platform: 'PlayStation', badge: 'bg-blue-500/20 text-blue-300 border-blue-500/40' },
  { id: 'Emulador / Retro', label: 'Retro / Emu', icon: '👾', platform: 'Retro', badge: 'bg-fuchsia-500/20 text-fuchsia-300 border-fuchsia-500/40' },
  { id: 'PC (Sin tienda)', label: 'PC Independiente', icon: '💻', platform: 'PC', badge: 'bg-zinc-500/20 text-zinc-200 border-zinc-400/40' },
];

const SAVE_TEMPLATES = {
  PC: [
    { label: '%APPDATA%', value: '%APPDATA%/' },
    { label: '%LOCALAPPDATA%', value: '%LOCALAPPDATA%/' },
    { label: 'Documentos / My Games', value: '%DOCUMENTS%/My Games/' },
    { label: 'Proton (Bazzite)', value: '~/.local/share/Steam/steamapps/compatdata/APPID/pfx/drive_c/users/steamuser/AppData/Roaming/' },
  ],
  'Nintendo Switch': [
    { label: 'Ryujinx (PC/Bazzite)', value: '%APPDATA%/Ryujinx/bis/user/save/' },
    { label: 'Eden / Citron / Yuzu', value: '%APPDATA%/yuzu/nand/user/save/' },
  ],
  PlayStation: [
    { label: 'PCSX2 (PS2)', value: '%DOCUMENTS%/PCSX2/memcards/' },
    { label: 'RPCS3 (PS3)', value: '%APPDATA%/RPCS3/dev_hdd0/home/00000001/savedata/' },
    { label: 'PPSSPP (PSP)', value: '%DOCUMENTS%/PPSSPP/PSP/SAVEDATA/' },
  ],
  Retro: [
    { label: 'RetroArch Saves', value: '%APPDATA%/RetroArch/saves/' },
    { label: 'Dolphin (GC/Wii)', value: '%DOCUMENTS%/Dolphin Emulator/GC/' },
  ],
};

function extractSteamAppId(input) {
  const s = String(input || '').trim();
  const urlMatch = s.match(/store\.steampowered\.com\/app\/(\d+)/i);
  if (urlMatch) return urlMatch[1];
  if (/^\d{3,8}$/.test(s)) return s;
  return null;
}

export default function AddExternalGameModal({ onClose, onCreated }) {
  const [searchQ, setSearchQ] = useState('');
  const [searchSource, setSearchSource] = useState('steamgriddb');
  const [results, setResults] = useState([]);
  const [searching, setSearching] = useState(false);

  const [storeOrigin, setStoreOrigin] = useState('Steam');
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
  const [addedList, setAddedList] = useState([]);

  function selectStorePreset(preset) {
    setStoreOrigin(preset.id);
    setPlatform(preset.platform);
  }

  async function handleMetadataSearch() {
    const q = searchQ.trim();
    if (!q) return;
    setSearching(true);
    setError('');
    try {
      const directAppId = extractSteamAppId(q);
      if (directAppId) {
        setCoverUrl(`https://cdn.cloudflare.steamstatic.com/steam/apps/${directAppId}/library_600x900_2x.jpg`);
        setBackdropUrl(`https://cdn.cloudflare.steamstatic.com/steam/apps/${directAppId}/library_hero.jpg`);
        if (!storeOrigin || storeOrigin === 'PC (Sin tienda)') setStoreOrigin('Steam');
      }
      const res = await api.searchMetadata(q, searchSource);
      const list = res.results || [];
      setResults(list);
      if (list.length === 0 && !directAppId) {
        setError('Sin resultados en esa fuente. Probá cambiando a RAWG/Steam o escribí el título abajo.');
      }
    } catch (err) {
      setError(err.message);
    } finally {
      setSearching(false);
    }
  }

  function applySearchResult(r) {
    setTitle(r.title || '');
    setReleaseYear(r.release_year || '');
    setGenres(r.genres || '');
    setCoverUrl(r.cover_url || r.header_url || '');
    setBackdropUrl(r.backdrop_url || '');
    setDescription(r.description || '');
    setResults([]);
    setError('');
  }

  function resetFormForNext() {
    setSearchQ('');
    setResults([]);
    setTitle('');
    setReleaseYear('');
    setGenres('');
    setCoverUrl('');
    setBackdropUrl('');
    setDescription('');
    setSavePathHint('');
    setNotes('');
    setError('');
  }

  async function submitGame(keepOpen = false) {
    if (!title.trim()) return;
    setSaving(true);
    setError('');
    try {
      const originPrefix = storeOrigin ? `Origen: ${storeOrigin}` : '';
      const finalNotes = notes.trim()
        ? (notes.toLowerCase().includes(storeOrigin.toLowerCase()) ? notes.trim() : `${originPrefix} • ${notes.trim()}`)
        : originPrefix;

      const res = await api.createExternalGame({
        title: title.trim(),
        platform: platform.trim() || 'PC',
        release_year: releaseYear || null,
        genres,
        cover_url: coverUrl,
        backdrop_url: backdropUrl,
        description,
        save_path_hint: savePathHint,
        notes: finalNotes,
      });
      onCreated(res.game);
      if (keepOpen) {
        setAddedList((prev) => [res.game.title, ...prev]);
        resetFormForNext();
      } else {
        onClose();
      }
    } catch (err) {
      setError(err.message);
    } finally {
      setSaving(false);
    }
  }

  const activePreset = STORE_PRESETS.find((p) => p.id === storeOrigin) || STORE_PRESETS[0];
  const templates = SAVE_TEMPLATES[platform] || SAVE_TEMPLATES.PC;

  return (
    <div className="fixed inset-0 z-50 bg-black/80 backdrop-blur-sm flex items-center justify-center p-4">
      <div className="w-full max-w-3xl bg-jf-surface border border-jf-border rounded-2xl shadow-2xl overflow-hidden max-h-[93vh] flex flex-col">
        <div className="px-6 py-4 border-b border-jf-border flex items-center justify-between">
          <div className="flex items-center gap-2.5">
            <PlusCircle className="w-5 h-5 text-jf-cyan" />
            <div>
              <h2 className="font-semibold text-lg text-white leading-tight">
                Agregar Juego de Otra Plataforma
              </h2>
              <p className="text-xs text-slate-400">
                Steam, Epic, Xbox, GOG, Heroic/Bazzite, Lutris o Emuladores — con Cloud Saves y Moonlight
              </p>
            </div>
          </div>
          <div className="flex items-center gap-2">
            {addedList.length > 0 && (
              <span className="px-2.5 py-1 rounded-full bg-emerald-500/20 border border-emerald-500/40 text-xs font-medium text-emerald-300">
                +{addedList.length} agregado{addedList.length > 1 ? 's' : ''}
              </span>
            )}
            <button onClick={onClose} className="text-slate-400 hover:text-white p-1">
              <X className="w-5 h-5" />
            </button>
          </div>
        </div>

        <div className="p-6 overflow-y-auto space-y-5">
          {addedList.length > 0 && (
            <div className="p-3 rounded-xl bg-emerald-500/10 border border-emerald-500/30 text-xs text-emerald-200 flex items-center gap-2">
              <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0" />
              <span>
                Agregado correctamente: <strong>{addedList[0]}</strong>. Podés cargar el siguiente o cerrar.
              </span>
            </div>
          )}

          {error && (
            <div className="p-3 rounded-xl bg-red-500/15 border border-red-500/40 text-sm text-red-200">
              {error}
            </div>
          )}

          {/* Step 1: Store / Platform Selector */}
          <div className="space-y-2">
            <label className="block text-xs font-semibold text-slate-200 uppercase tracking-wider">
              1. Elegí la tienda o plataforma
            </label>
            <div className="flex flex-wrap gap-2">
              {STORE_PRESETS.map((p) => {
                const selected = storeOrigin === p.id;
                return (
                  <button
                    key={p.id}
                    type="button"
                    onClick={() => selectStorePreset(p)}
                    className={`px-3 py-1.5 rounded-xl text-xs font-medium border transition flex items-center gap-1.5 ${
                      selected
                        ? `${p.badge} ring-2 ring-jf-cyan/60`
                        : 'bg-jf-card/60 border-jf-border text-slate-300 hover:bg-jf-border/50'
                    }`}
                  >
                    <span>{p.icon}</span>
                    <span>{p.label}</span>
                  </button>
                );
              })}
            </div>
          </div>

          {/* Step 2: Smart Search (Steam / RAWG / Steam URL or AppID) */}
          <div className="p-4 rounded-xl bg-jf-card/60 border border-jf-border space-y-3">
            <div className="flex items-center justify-between gap-2 flex-wrap">
              <label className="text-xs font-semibold text-white flex items-center gap-1.5">
                <Sparkles className="w-3.5 h-3.5 text-jf-cyan" />
                2. Buscá el juego o pegá link/AppID de Steam para autocompletar carátula y datos
              </label>
              <div className="flex items-center gap-1 bg-jf-bg p-0.5 rounded-lg border border-jf-border text-xs">
                <button
                  type="button"
                  onClick={() => setSearchSource('steamgriddb')}
                  className={`px-2.5 py-1 rounded-md transition ${
                    searchSource === 'steamgriddb' ? 'bg-emerald-500/30 text-white font-semibold' : 'text-slate-400 hover:text-white'
                  }`}
                >
                  SteamGridDB
                </button>
                <button
                  type="button"
                  onClick={() => setSearchSource('steam')}
                  className={`px-2.5 py-1 rounded-md transition ${
                    searchSource === 'steam' ? 'bg-jf-cyan/25 text-white font-semibold' : 'text-slate-400 hover:text-white'
                  }`}
                >
                  Steam
                </button>
                <button
                  type="button"
                  onClick={() => setSearchSource('rawg')}
                  className={`px-2.5 py-1 rounded-md transition ${
                    searchSource === 'rawg' ? 'bg-jf-purple/30 text-white font-semibold' : 'text-slate-400 hover:text-white'
                  }`}
                >
                  RAWG
                </button>
              </div>
            </div>

            <div className="flex gap-2">
              <input
                type="text"
                value={searchQ}
                onChange={(e) => setSearchQ(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    handleMetadataSearch();
                  }
                }}
                placeholder="Ej: Hollow Knight, Zelda TOTK, 367520 o https://store.steampowered.com/app/..."
                className="flex-1 px-3 py-2 rounded-lg bg-jf-bg border border-jf-border text-sm text-white"
              />
              <button
                type="button"
                onClick={handleMetadataSearch}
                disabled={searching}
                className="px-4 py-2 rounded-lg bg-jf-card hover:bg-jf-border border border-jf-border text-sm text-white flex items-center gap-1.5 shrink-0"
              >
                <Search className="w-4 h-4 text-jf-cyan" />
                {searching ? 'Buscando...' : 'Buscar'}
              </button>
            </div>

            {results.length > 0 && (
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 max-h-56 overflow-y-auto pr-1">
                {results.map((r, i) => (
                  <button
                    key={r.steam_appid || r.id || i}
                    type="button"
                    onClick={() => applySearchResult(r)}
                    className="flex items-center gap-3 p-2 rounded-lg bg-jf-bg hover:bg-jf-border/60 border border-jf-border text-left transition"
                  >
                    {(r.cover_url || r.header_url) ? (
                      <img
                        src={r.cover_url || r.header_url}
                        alt=""
                        className="w-11 h-15 rounded object-cover shrink-0 bg-jf-card"
                      />
                    ) : (
                      <div className="w-11 h-14 rounded bg-jf-card flex items-center justify-center shrink-0">
                        <Gamepad2 className="w-5 h-5 text-slate-500" />
                      </div>
                    )}
                    <div className="min-w-0">
                      <p className="text-sm font-medium text-white truncate">{r.title}</p>
                      <p className="text-xs text-slate-400 truncate">
                        {r.release_year || '—'} • {r.genres || (searchSource === 'rawg' ? 'RAWG' : 'Steam')}
                      </p>
                    </div>
                  </button>
                ))}
              </div>
            )}
          </div>

          {/* Live Preview Banner when title or cover is filled */}
          {(title || coverUrl) && (
            <div className="relative rounded-xl overflow-hidden border border-jf-border bg-jf-bg p-3 flex items-center gap-4">
              {backdropUrl && (
                <img
                  src={backdropUrl}
                  alt=""
                  className="absolute inset-0 w-full h-full object-cover opacity-20 pointer-events-none"
                />
              )}
              <div className="relative w-14 h-20 rounded-lg overflow-hidden bg-jf-card border border-jf-border shrink-0 flex items-center justify-center">
                {coverUrl ? (
                  <img src={coverUrl} alt="" className="w-full h-full object-cover" />
                ) : (
                  <Image className="w-6 h-6 text-slate-500" />
                )}
              </div>
              <div className="relative min-w-0 flex-1">
                <div className="flex items-center gap-2 flex-wrap">
                  <span className={`px-2 py-0.5 rounded-md text-[11px] font-medium border ${activePreset.badge}`}>
                    {activePreset.icon} {activePreset.label}
                  </span>
                  <span className="text-xs text-slate-400">{platform || 'PC'}</span>
                  {releaseYear && <span className="text-xs text-slate-400">• {releaseYear}</span>}
                </div>
                <p className="text-base font-semibold text-white truncate mt-1">
                  {title || 'Sin título'}
                </p>
                {genres && <p className="text-xs text-slate-300 truncate">{genres}</p>}
              </div>
            </div>
          )}

          {/* Step 3: Form Fields */}
          <form
            onSubmit={(e) => {
              e.preventDefault();
              submitGame(false);
            }}
            className="space-y-3"
          >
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
                  placeholder="PC, Nintendo Switch, PS2..."
                  className="w-full px-3 py-2 rounded-lg bg-jf-bg border border-jf-border text-sm text-white"
                />
              </div>
            </div>

            <div>
              <div className="flex items-center justify-between gap-2 mb-1 flex-wrap">
                <label className="text-xs text-slate-400 flex items-center gap-1">
                  <FolderSearch className="w-3.5 h-3.5 text-emerald-400" />
                  Ruta de partidas guardadas (opcional — vacío = autodetección)
                </label>
              </div>
              <input
                type="text"
                value={savePathHint}
                onChange={(e) => setSavePathHint(e.target.value)}
                placeholder="Ej: %APPDATA%/EldenRing  ó  %DOCUMENTS%/My Games/..."
                className="w-full px-3 py-2 rounded-lg bg-jf-bg border border-jf-border text-sm text-white font-mono"
              />
              <div className="flex flex-wrap gap-1.5 mt-1.5">
                {templates.map((t) => (
                  <button
                    key={t.label}
                    type="button"
                    onClick={() => setSavePathHint(t.value)}
                    className="px-2 py-0.5 rounded-md bg-jf-card hover:bg-jf-border border border-jf-border text-[11px] text-slate-300 transition"
                  >
                    + {t.label}
                  </button>
                ))}
              </div>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label className="block text-xs text-slate-400 mb-1">URL de carátula (opcional)</label>
                <input
                  type="text"
                  value={coverUrl}
                  onChange={(e) => setCoverUrl(e.target.value)}
                  placeholder="Se completa sola al buscar"
                  className="w-full px-3 py-2 rounded-lg bg-jf-bg border border-jf-border text-sm text-white"
                />
              </div>
              <div>
                <label className="block text-xs text-slate-400 mb-1">Notas (opcional)</label>
                <input
                  type="text"
                  value={notes}
                  onChange={(e) => setNotes(e.target.value)}
                  placeholder="Ej: Instalado en Bazzite + PC Windows"
                  className="w-full px-3 py-2 rounded-lg bg-jf-bg border border-jf-border text-sm text-white"
                />
              </div>
            </div>

            <div className="flex flex-col sm:flex-row gap-2 pt-2">
              <button
                type="button"
                disabled={saving || !title.trim()}
                onClick={() => submitGame(true)}
                className="flex-1 py-2.5 px-4 rounded-xl bg-jf-card hover:bg-jf-border border border-jf-border text-white text-sm font-semibold transition disabled:opacity-50"
              >
                {saving ? 'Guardando...' : '+ Guardar y agregar otro'}
              </button>
              <button
                type="submit"
                disabled={saving || !title.trim()}
                className="flex-1 py-2.5 px-4 rounded-xl bg-gradient-to-r from-jf-cyan to-jf-purple text-white text-sm font-semibold hover:opacity-90 transition disabled:opacity-50"
              >
                {saving ? 'Agregando...' : 'Agregar y habilitar Cloud Saves'}
              </button>
            </div>
          </form>
        </div>
      </div>
    </div>
  );
}
