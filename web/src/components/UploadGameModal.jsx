import { Upload, X } from 'lucide-react';
import { useRef, useState } from 'react';
import { api, formatBytes } from '../api.js';

export default function UploadGameModal({ libraries, onClose, onUploaded }) {
  const [libraryId, setLibraryId] = useState(libraries[0]?.id || '');
  const [subfolder, setSubfolder] = useState('');
  const [file, setFile] = useState(null);
  const [uploading, setUploading] = useState(false);
  const [progress, setProgress] = useState(null);
  const [error, setError] = useState('');
  const [doneMsg, setDoneMsg] = useState('');
  const abortRef = useRef(null);

  const selectedLib = libraries.find((l) => String(l.id) === String(libraryId));
  const isDrive = Boolean(
    selectedLib && (selectedLib.kind === 'gdrive' || String(selectedLib.path || '').startsWith('gdrive://'))
  );

  async function handleSubmit(e) {
    e.preventDefault();
    if (!file || !libraryId) return;
    setUploading(true);
    setError('');
    setDoneMsg('');
    setProgress({ percent: 0, uploaded: 0, total: file.size, speedBps: 0 });
    abortRef.current = new AbortController();

    try {
      const res = await api.uploadGameFile({
        libraryId: Number(libraryId),
        subfolder,
        file,
        isDrive,
        onProgress: setProgress,
        signal: abortRef.current.signal,
      });
      setDoneMsg(
        isDrive
          ? `☁️ ¡Subido a Google Drive y biblioteca re-escaneada! (${formatBytes(res.size_bytes)})`
          : `¡Subido al disco y biblioteca re-escaneada! (${formatBytes(res.size_bytes)})`
      );
      setFile(null);
      onUploaded();
    } catch (err) {
      setError(err.message);
    } finally {
      setUploading(false);
    }
  }

  return (
    <div className="fixed inset-0 z-50 bg-black/80 backdrop-blur-sm flex items-center justify-center p-4">
      <div className="w-full max-w-lg bg-jf-surface border border-jf-border rounded-2xl shadow-2xl overflow-hidden">
        <div className="px-6 py-4 border-b border-jf-border flex items-center justify-between">
          <div className="flex items-center gap-2">
            <Upload className="w-5 h-5 text-jf-cyan" />
            <h2 className="font-semibold text-lg text-white">
              {isDrive ? '☁️ Subir Juego / DLC a Google Drive' : 'Subir Juego / DLC al Disco'}
            </h2>
          </div>
          <button onClick={onClose} disabled={uploading} className="text-slate-400 hover:text-white">
            <X className="w-5 h-5" />
          </button>
        </div>

        <form onSubmit={handleSubmit} className="p-6 space-y-4">
          <p className="text-xs text-slate-400">
            {isDrive
              ? 'Subida directa en flujo continuo a máxima velocidad hacia tu Google Drive (sin límite de tamaño y sin pasar por el disco de la tablet).'
              : 'Transferencia por bloques (4 MB) directa por red local al disco externo de tu servidor sin saturar memoria ni desconectar el disco.'}
          </p>

          {error && (
            <div className="p-3 rounded-lg bg-red-500/15 border border-red-500/40 text-sm text-red-200">
              {error}
            </div>
          )}
          {doneMsg && (
            <div className="p-3 rounded-lg bg-emerald-500/15 border border-emerald-500/40 text-sm text-emerald-200">
              {doneMsg}
            </div>
          )}

          <div>
            <label className="block text-xs text-slate-400 mb-1">Biblioteca destino</label>
            <select
              required
              value={libraryId}
              onChange={(e) => setLibraryId(e.target.value)}
              disabled={uploading}
              className="w-full px-3 py-2 rounded-lg bg-jf-bg border border-jf-border text-sm text-white"
            >
              {libraries.map((lib) => (
                <option key={lib.id} value={lib.id}>
                  {lib.name} ({lib.path})
                </option>
              ))}
            </select>
          </div>

          <div>
            <label className="block text-xs text-slate-400 mb-1">
              Subcarpeta (opcional — ej: <code className="text-slate-300">Hollow Knight/DLC</code>)
            </label>
            <input
              type="text"
              value={subfolder}
              onChange={(e) => setSubfolder(e.target.value)}
              disabled={uploading}
              placeholder="Dejá vacío para raíz de la biblioteca"
              className="w-full px-3 py-2 rounded-lg bg-jf-bg border border-jf-border text-sm text-white"
            />
          </div>

          <div>
            <label className="block text-xs text-slate-400 mb-1">
              Archivo (.zip, .7z, .iso, .exe, .nsp, .chd, etc.)
            </label>
            <input
              type="file"
              required
              disabled={uploading}
              onChange={(e) => setFile(e.target.files?.[0] || null)}
              className="w-full text-xs text-slate-300 file:mr-3 file:py-2 file:px-3 file:rounded-lg file:border-0 file:bg-jf-card file:text-slate-200 hover:file:bg-jf-border"
            />
          </div>

          {progress && (
            <div className="space-y-1.5">
              <div className="flex justify-between text-xs text-slate-300">
                <span>
                  {progress.percent}% ({formatBytes(progress.uploaded)} / {formatBytes(progress.total)})
                </span>
                <span className="text-jf-cyan">{formatBytes(progress.speedBps)}/s</span>
              </div>
              <div className="w-full h-2.5 rounded-full bg-jf-bg overflow-hidden border border-jf-border">
                <div
                  className="h-full bg-gradient-to-r from-jf-cyan to-jf-purple transition-all"
                  style={{ width: `${progress.percent}%` }}
                />
              </div>
            </div>
          )}

          <div className="flex gap-2 pt-2">
            <button
              type="submit"
              disabled={uploading || !file || !libraryId}
              className="flex-1 py-2.5 rounded-lg bg-gradient-to-r from-jf-cyan to-jf-purple text-white text-sm font-semibold hover:opacity-90 transition disabled:opacity-50"
            >
              {uploading
                ? isDrive
                  ? '☁️ Subiendo a Google Drive...'
                  : 'Subiendo por LAN...'
                : isDrive
                ? '☁️ Iniciar subida a Google Drive'
                : 'Iniciar subida al disco'}
            </button>
            {uploading && (
              <button
                type="button"
                onClick={() => abortRef.current?.abort()}
                className="px-4 py-2.5 rounded-lg bg-red-600/20 text-red-300 text-sm font-medium"
              >
                Cancelar
              </button>
            )}
          </div>
        </form>
      </div>
    </div>
  );
}
