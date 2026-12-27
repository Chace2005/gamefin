import {
  ArrowUp,
  Check,
  Folder,
  FolderOpen,
  FolderPlus,
  HardDrive,
  Pencil,
  Plus,
  RefreshCw,
  Trash2,
  X,
} from 'lucide-react';
import { useEffect, useState } from 'react';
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
  const [driveRootInput, setDriveRootInput] = useState('');
  const [importingDrive, setImportingDrive] = useState(false);

  // Visual Folder Browser state
  const [showBrowser, setShowBrowser] = useState(() => libraries.length === 0);
  const [browserLoading, setBrowserLoading] = useState(false);
  const [fsState, setFsState] = useState({ roots: [], current_path: '', parent_path: '', entries: [] });

  async function loadFolder(dirPath = '') {
    setBrowserLoading(true);
    setError('');
    try {
      const res = await api.browseFs(dirPath);
      setFsState({
        roots: res.roots || [],
        current_path: res.current_path || '',
        parent_path: res.parent_path || '',
        entries: res.entries || [],
      });
    } catch (err) {
      setError(err.message);
    } finally {
      setBrowserLoading(false);
    }
  }

  useEffect(() => {
    if (showBrowser) {
      loadFolder(fsState.current_path || '');
    }
  }, [showBrowser]);

  function pickFolderPath(chosenPath, folderLabel = '') {
    setLibPath(chosenPath);
    if (!name.trim()) {
      let decoded = chosenPath;
      try {
        if (chosenPath.startsWith('content://')) {
          decoded = decodeURIComponent(chosenPath).split(':').pop() || 'Juegos USB';
        }
      } catch {}
      const base =
        folderLabel ||
        decoded
          .replace(/[/\\]+$/, '')
          .split(/[/\\]/)
          .pop() ||
        'Juegos';
      setName(base);
    }
    setMessage(`✓ Carpeta seleccionada: ${folderLabel || chosenPath}`);
  }

  async function handleCreateSubfolder() {
    if (!fsState.current_path) {
      setError('Entrá primero a tu disco USB o almacenamiento interno antes de crear una carpeta.');
      return;
    }
    const folderName = window.prompt('Nombre de la nueva carpeta (ej: Juegos PC, PS2, Switch):', 'Juegos PC');
    if (!folderName || !folderName.trim()) return;
    setError('');
    try {
      const created = await api.mkdirFs(fsState.current_path, folderName.trim());
      await loadFolder(created.path);
      pickFolderPath(created.path, created.name);
    } catch (err) {
      setError(err.message);
    }
  }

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

  async function handleImportDriveRoot(e) {
    e.preventDefault();
    if (!driveRootInput.trim()) return;
    setError('');
    setMessage('');
    setImportingDrive(true);
    try {
      const res = await api.importDriveRoot(driveRootInput.trim());
      setDriveRootInput('');
      setMessage(
        `☁️ Importadas ${res.count || 0} carpetas de Google Drive (${res.total_games || 0} juegos detectados).`
      );
      onChanged();
    } catch (err) {
      setError(err.message);
    } finally {
      setImportingDrive(false);
    }
  }

  return (
    <div className="fixed inset-0 z-50 bg-black/75 backdrop-blur-sm flex items-center justify-center p-4">
      <div className="w-full max-w-2xl bg-jf-surface border border-jf-border rounded-2xl shadow-2xl overflow-hidden max-h-[92vh] flex flex-col">
        <div className="px-6 py-4 border-b border-jf-border flex items-center justify-between">
          <div className="flex items-center gap-2.5">
            <FolderPlus className="w-5 h-5 text-jf-cyan" />
            <h2 className="font-semibold text-lg text-white">Gestionar Bibliotecas (Disco USB y Google Drive)</h2>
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

          {/* 1-click Google Drive root folder importer (e.g. 0Games) */}
          <form onSubmit={handleImportDriveRoot} className="space-y-3 bg-emerald-950/30 p-4 rounded-xl border border-emerald-500/30">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="text-sm font-semibold text-emerald-200">
                ☁️ Importar bibliotecas desde Google Drive (5 TB)
              </h3>
              <span className="text-[11px] text-emerald-300/80">
                Detecta Juegos PC, Switch, PS2, Xbox 360…
              </span>
            </div>
            <p className="text-xs text-slate-300">
              Pegá el enlace o ID de tu carpeta raíz en Google Drive (ej. <strong>0Games</strong>). GameFin creará una biblioteca por cada subcarpeta de juegos (ignorando <code>Savegame</code>) y las escaneará automáticamente.
            </p>
            <div className="flex flex-col sm:flex-row gap-2">
              <input
                type="text"
                value={driveRootInput}
                onChange={(e) => setDriveRootInput(e.target.value)}
                placeholder="https://drive.google.com/drive/folders/1vW0I1... o ID de carpeta"
                className="flex-1 px-3 py-2 rounded-lg bg-jf-bg border border-jf-border text-sm text-white font-mono focus:outline-none focus:border-emerald-400"
              />
              <button
                type="submit"
                disabled={importingDrive || !driveRootInput.trim()}
                className="px-4 py-2 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white text-sm font-semibold transition disabled:opacity-50 whitespace-nowrap"
              >
                {importingDrive ? 'Importando...' : '⚡ Importar subcarpetas'}
              </button>
            </div>
          </form>

          {/* New library form */}
          <form onSubmit={handleCreate} className="space-y-4 bg-jf-card/60 p-4 rounded-xl border border-jf-border">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="text-sm font-semibold text-white">Agregar carpeta del servidor</h3>
              <button
                type="button"
                onClick={() => setShowBrowser((v) => !v)}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-jf-cyan/20 hover:bg-jf-cyan/30 border border-jf-cyan/40 text-xs font-semibold text-cyan-300 transition"
              >
                <FolderOpen className="w-3.5 h-3.5" />
                {showBrowser ? 'Ocultar explorador' : 'Explorar disco USB / carpetas'}
              </button>
            </div>

            {showBrowser && (
              <div className="rounded-xl bg-jf-bg border border-jf-border p-3 space-y-2.5">
                {/* Drive roots bar */}
                <div className="flex flex-wrap items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => loadFolder('')}
                    className={`px-2.5 py-1 rounded-md text-xs font-medium border transition ${
                      !fsState.current_path
                        ? 'bg-jf-cyan/20 border-jf-cyan text-cyan-200'
                        : 'bg-jf-surface border-jf-border text-slate-300 hover:text-white'
                    }`}
                  >
                    💽 Discos
                  </button>
                  {fsState.roots.map((r) => (
                    <button
                      key={r.path}
                      type="button"
                      onClick={() => loadFolder(r.path)}
                      className={`px-2.5 py-1 rounded-md text-xs font-medium border transition ${
                        fsState.current_path.startsWith(r.path)
                          ? 'bg-jf-cyan/20 border-jf-cyan text-cyan-200'
                          : 'bg-jf-surface border-jf-border text-slate-300 hover:text-white'
                      }`}
                    >
                      {r.kind === 'usb' ? '🔌 ' : '📱 '}
                      {r.name}
                    </button>
                  ))}
                </div>
                {!fsState.roots.some((r) => r.kind === 'usb') && (
                  <p className="text-[11px] text-amber-300/90 px-1">
                    💡 ¿No aparece tu disco USB? En la app de la tablet tocá el botón verde{' '}
                    <strong>«🔌 Selector de Android (Disco USB Externo)»</strong> una sola vez para autorizarlo.
                  </p>
                )}

                {/* Current path + Up / New Folder / Select Current */}
                {fsState.current_path && (
                  <div className="flex flex-wrap items-center justify-between gap-2 px-2.5 py-2 rounded-lg bg-jf-surface border border-jf-border">
                    <span className="text-xs font-mono text-cyan-300 truncate max-w-full">
                      {fsState.current_path}
                    </span>
                    <div className="flex flex-wrap items-center gap-1.5 ml-auto">
                      <button
                        type="button"
                        onClick={() => loadFolder(fsState.parent_path || '')}
                        className="inline-flex items-center gap-1 px-2 py-1 rounded bg-jf-card hover:bg-jf-border text-xs text-slate-200"
                        title="Subir carpeta"
                      >
                        <ArrowUp className="w-3.5 h-3.5" />
                        Subir
                      </button>
                      <button
                        type="button"
                        onClick={handleCreateSubfolder}
                        className="inline-flex items-center gap-1 px-2 py-1 rounded bg-jf-card hover:bg-jf-border text-xs text-amber-300"
                        title="Crear carpeta nueva aquí"
                      >
                        <Plus className="w-3.5 h-3.5" />
                        Nueva carpeta
                      </button>
                      <button
                        type="button"
                        onClick={() => pickFolderPath(fsState.current_path)}
                        className="inline-flex items-center gap-1 px-2.5 py-1 rounded bg-emerald-600/30 hover:bg-emerald-600/40 border border-emerald-500/40 text-xs font-semibold text-emerald-200"
                      >
                        <Check className="w-3.5 h-3.5" />
                        Usar esta carpeta
                      </button>
                    </div>
                  </div>
                )}

                {/* Directory listing */}
                <div className="max-h-52 overflow-y-auto divide-y divide-jf-border/50 rounded-lg border border-jf-border/70 bg-jf-surface/60">
                  {browserLoading ? (
                    <div className="p-4 text-xs text-slate-400 text-center">Leyendo carpetas del disco...</div>
                  ) : fsState.entries.length === 0 ? (
                    <div className="p-4 text-xs text-slate-400 text-center">
                      No hay subcarpetas aquí. Podés tocar <strong>«Usar esta carpeta»</strong> o <strong>«+ Nueva carpeta»</strong>.
                    </div>
                  ) : (
                    fsState.entries.map((ent) => (
                      <div
                        key={ent.path}
                        className="flex items-center justify-between gap-2 px-3 py-2 hover:bg-jf-card/80 transition"
                      >
                        <button
                          type="button"
                          onClick={() => loadFolder(ent.path)}
                          className="flex-1 min-w-0 flex items-center gap-2 text-left"
                        >
                          {ent.kind === 'usb' ? (
                            <HardDrive className="w-4 h-4 text-emerald-400 shrink-0" />
                          ) : (
                            <Folder className="w-4 h-4 text-jf-cyan shrink-0" />
                          )}
                          <span className="text-xs font-medium text-slate-100 truncate">{ent.name}</span>
                          {ent.item_count != null && (
                            <span className="text-[11px] text-slate-500 shrink-0">
                              ({ent.item_count} elem.)
                            </span>
                          )}
                          {!ent.readable && (
                            <span className="text-[10px] text-amber-400 shrink-0">🔒 Sin permiso</span>
                          )}
                        </button>
                        <button
                          type="button"
                          onClick={() => pickFolderPath(ent.path, ent.name)}
                          className="px-2.5 py-1 rounded bg-jf-card hover:bg-emerald-600/30 border border-jf-border hover:border-emerald-500/40 text-[11px] font-medium text-slate-200 hover:text-emerald-200 shrink-0 transition"
                        >
                          Elegir
                        </button>
                      </div>
                    ))
                  )}
                </div>
              </div>
            )}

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
                  <option value="gdrive">☁️ Carpeta de Google Drive (URL o ID)</option>
                </select>
              </div>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
              <div className="sm:col-span-2">
                <label className="block text-xs text-slate-400 mb-1">
                  Ruta seleccionada en el disco del servidor
                </label>
                <input
                  type="text"
                  required
                  value={libPath}
                  onChange={(e) => setLibPath(e.target.value)}
                  placeholder="Elegí arriba con el explorador o escribí la ruta"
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
                      onClick={async () => {
                        const next = window.prompt('Nuevo nombre para esta biblioteca:', lib.name);
                        if (!next || !next.trim() || next.trim() === lib.name) return;
                        setError('');
                        try {
                          await api.renameLibrary(lib.id, next.trim());
                          setMessage(`✓ Biblioteca renombrada a "${next.trim()}".`);
                          onChanged();
                        } catch (err) {
                          setError(err.message);
                        }
                      }}
                      title="Renombrar biblioteca"
                      className="p-2 rounded-lg bg-jf-bg hover:bg-jf-border text-slate-300 hover:text-jf-cyan transition"
                    >
                      <Pencil className="w-4 h-4" />
                    </button>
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
