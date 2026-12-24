import { FolderPlus, HardDrive, RefreshCw, Trash2, X } from 'lucide-react';
import { useState } from 'react';
import { api, formatBytes } from '../api.js';

export default function LibraryModal({ libraries, onClose, onChanged }) {
  const [name, setName] = useState('');
  const [libPath, setLibPath] = useState('');
  const [kind, setKind] = useState('mixed');
  const [platformHint, setPlatformHint] = useState('');
  const [loading, setLoading] = useState(false);
  const [scanningId, setScanningId] = useState(null);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');

  async function handleCreate(e) {
    e.preventDefault();
    setError('');
    setMessage('');
    setLoading(true);
    try {
      const res = await api.createLibrary({
        name,
        path: libPath,
        kind,
        platform_hint: platformHint,
      });
      setName('');
      setLibPath('');
      setPlatformHint('');
      setMessage(
        `Biblioteca "${res.library.name}" creada. Detectados ${res.scanResult.total} juegos.`
      );
      onChanged();
    } catch (err) {
      setError(err.message);
    } finally {
      setLoading(false);
    }
  }

  async function handleScan(id) {
    setScanningId(id);
    setError('');
    setMessage('');
    try {
      const res = await api.scanLibrary(id);
      setMessage(
        `Escaneo completado: ${res.result.added} nuevos, ${res.result.updated} actualizados.`
      );
      onChanged();
    } catch (err) {
      setError(err.message);
    } finally {
      setScanningId(null);
    }
  }

  async function handleDelete(lib) {
    if (!window.confirm(`¿Quitar la biblioteca "${lib.name}" del catálogo? (No borra archivos del disco)`)) {
      return;
    }
    setError('');
    try {
      await api.deleteLibrary(lib.id);
      onChanged();
    } catch (err) {
      setError(err.message);
    }
  }

  return (
    <div className="fixed inset-0 z-50 bg-black/75 backdrop-blur-sm flex items-center justify-center p-4">
      <div className="w-full max-w-2xl bg-jf-surface border border-jf-border rounded-2xl shadow-2xl overflow-hidden max-h-[90vh] flex flex-col">
        <div className="px-6 py-4 border-b border-jf-border flex items-center justify-between">
          <div className="flex items-center gap-2.5">
            <FolderPlus className="w-5 h-5 text-jf-cyan" />
            <h2 className="font-semibold text-lg text-white">Gestionar Bibliotecas de Disco</h2>
          </div>
          <button onClick={onClose} className="text-slate-400 hover:text-white">
            <X className="w-5 h-5" />
          </button>
        </div>

        <div className="p-6 overflow-y-auto space-y-6">
          {error && (
            <div className="p-3 rounded-lg bg-red-500/15 border border-red-500/40 text-sm text-red-200">
              {error}
            </div>
          )}
          {message && (
            <div className="p-3 rounded-lg bg-emerald-500/15 border border-emerald-500/40 text-sm text-emerald-200">
              {message}
            </div>
          )}

          {/* New library form */}
          <form onSubmit={handleCreate} className="space-y-4 bg-jf-card/60 p-4 rounded-xl border border-jf-border">
            <h3 className="text-sm font-semibold text-white">Agregar carpeta del servidor</h3>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label className="block text-xs text-slate-400 mb-1">Nombre visible</label>
                <input
                  type="text"
                  required
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder="Ej: Juegos PC, Portables, ROMs PS2"
                  className="w-full px-3 py-2 rounded-lg bg-jf-bg border border-jf-border text-sm text-white focus:outline-none focus:border-jf-cyan"
                />
              </div>
              <div>
                <label className="block text-xs text-slate-400 mb-1">Tipo principal</label>
                <select
                  value={kind}
                  onChange={(e) => setKind(e.target.value)}
                  className="w-full px-3 py-2 rounded-lg bg-jf-bg border border-jf-border text-sm text-white focus:outline-none focus:border-jf-cyan"
                >
                  <option value="mixed">Mixto (PC, ISO, Portables, DLCs, ROMs)</option>
                  <option value="pc">Juegos de PC / Instaladores / ISOs</option>
                  <option value="portable">Juegos Portables</option>
                  <option value="rom">ROMs / Emuladores</option>
                </select>
              </div>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
              <div className="sm:col-span-2">
                <label className="block text-xs text-slate-400 mb-1">
                  Ruta absoluta en el disco del servidor
                </label>
                <input
                  type="text"
                  required
                  value={libPath}
                  onChange={(e) => setLibPath(e.target.value)}
                  placeholder="Ej: D:\Respaldos\Juegos  ó  /games/pc"
                  className="w-full px-3 py-2 rounded-lg bg-jf-bg border border-jf-border text-sm text-white font-mono focus:outline-none focus:border-jf-cyan"
                />
              </div>
              <div>
                <label className="block text-xs text-slate-400 mb-1">Plataforma (opcional)</label>
                <input
                  type="text"
                  value={platformHint}
                  onChange={(e) => setPlatformHint(e.target.value)}
                  placeholder="Ej: PC, PS2, Switch"
                  className="w-full px-3 py-2 rounded-lg bg-jf-bg border border-jf-border text-sm text-white focus:outline-none focus:border-jf-cyan"
                />
              </div>
            </div>

            <button
              type="submit"
              disabled={loading}
              className="px-4 py-2 rounded-lg bg-gradient-to-r from-jf-cyan to-jf-purple text-white text-sm font-semibold hover:opacity-90 transition disabled:opacity-50"
            >
              {loading ? 'Agregando y escaneando...' : 'Agregar biblioteca y escanear'}
            </button>
          </form>

          {/* Existing libraries */}
          <div className="space-y-2">
            <h3 className="text-sm font-semibold text-slate-300">
              Bibliotecas registradas ({libraries.length})
            </h3>
            {libraries.length === 0 ? (
              <p className="text-sm text-slate-500">Todavía no agregaste ninguna carpeta.</p>
            ) : (
              libraries.map((lib) => (
                <div
                  key={lib.id}
                  className="flex items-center justify-between gap-3 p-3.5 rounded-xl bg-jf-card border border-jf-border"
                >
                  <div className="min-w-0">
                    <div className="flex items-center gap-2">
                      <HardDrive className="w-4 h-4 text-jf-cyan shrink-0" />
                      <span className="font-medium text-sm text-white truncate">{lib.name}</span>
                      <span className="text-[11px] px-2 py-0.5 rounded bg-jf-bg text-slate-400 uppercase">
                        {lib.kind}
                      </span>
                    </div>
                    <p className="text-xs text-slate-400 font-mono truncate mt-1">{lib.path}</p>
                    <p className="text-[11px] text-slate-500 mt-0.5">
                      {lib.game_count ?? 0} juegos • {formatBytes(lib.total_size_bytes)}
                    </p>
                  </div>
                  <div className="flex items-center gap-1.5 shrink-0">
                    <button
                      onClick={() => handleScan(lib.id)}
                      disabled={scanningId === lib.id}
                      title="Re-escanear biblioteca"
                      className="p-2 rounded-lg bg-jf-bg hover:bg-jf-border text-slate-300 hover:text-jf-cyan transition"
                    >
                      <RefreshCw
                        className={`w-4 h-4 ${scanningId === lib.id ? 'animate-spin text-jf-cyan' : ''}`}
                      />
                    </button>
                    <button
                      onClick={() => handleDelete(lib)}
                      title="Quitar biblioteca"
                      className="p-2 rounded-lg bg-jf-bg hover:bg-red-500/20 text-slate-400 hover:text-red-400 transition"
                    >
                      <Trash2 className="w-4 h-4" />
                    </button>
                  </div>
                </div>
              ))
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
