import { Download, ExternalLink, Save, Trash2 } from 'lucide-react';
import { useEffect, useState } from 'react';
import { api, formatBytes, formatDate } from '../api.js';

export default function SavesView({ onOpenGame, onChanged }) {
  const [saves, setSaves] = useState([]);
  const [loading, setLoading] = useState(true);

  async function load() {
    setLoading(true);
    try {
      const res = await api.getAllSaves(100);
      setSaves(res.saves || []);
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    load();
  }, []);

  async function handleDelete(saveId) {
    if (!window.confirm('¿Eliminar esta copia de partida guardada?')) return;
    await api.deleteSave(saveId);
    await load();
    onChanged();
  }

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between">
        <div>
          <h2 className="text-xl font-bold text-white flex items-center gap-2">
            <Save className="w-5 h-5 text-emerald-400" />
            Partidas Guardadas (Cloud Saves)
          </h2>
          <p className="text-sm text-slate-400 mt-0.5">
            Historial centralizado de progresos respaldados desde tus PCs o desde la web.
          </p>
        </div>
      </div>

      {loading ? (
        <div className="p-10 text-center text-slate-400">Cargando partidas guardadas...</div>
      ) : saves.length === 0 ? (
        <div className="p-10 rounded-2xl border border-dashed border-jf-border bg-jf-surface/50 text-center space-y-2">
          <Save className="w-10 h-10 text-emerald-400/60 mx-auto" />
          <h3 className="font-semibold text-white">Todavía no hay partidas guardadas</h3>
          <p className="text-sm text-slate-400 max-w-md mx-auto">
            Abrí cualquier juego de tu biblioteca y entrá en la pestaña{' '}
            <strong className="text-slate-200">Partidas Guardadas</strong> para subir un backup, o
            usá el cliente de escritorio con <code className="text-emerald-300">save-push</code>.
          </p>
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-3">
          {saves.map((s) => (
            <div
              key={s.id}
              className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 p-4 rounded-xl bg-jf-card border border-jf-border hover:border-emerald-500/40 transition"
            >
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-2">
                  <button
                    onClick={() => onOpenGame(s.game_id)}
                    className="font-semibold text-white hover:text-jf-cyan transition inline-flex items-center gap-1"
                  >
                    {s.game_title}
                    <ExternalLink className="w-3.5 h-3.5 opacity-60" />
                  </button>
                  <span className="text-[11px] px-2 py-0.5 rounded bg-jf-bg text-slate-300">
                    {s.game_platform}
                  </span>
                  <span className="text-[11px] px-2 py-0.5 rounded bg-emerald-500/15 text-emerald-300 border border-emerald-500/20">
                    {s.slot_name} • {s.device_name}
                  </span>
                </div>
                <p className="text-xs text-slate-300 mt-1">
                  {s.file_name} • {formatBytes(s.size_bytes)} • {formatDate(s.created_at)}
                </p>
                {s.notes && <p className="text-xs text-slate-400 mt-0.5">{s.notes}</p>}
              </div>

              <div className="flex items-center gap-2 shrink-0">
                <a
                  href={api.saveDownloadUrl(s.id)}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-emerald-600/20 hover:bg-emerald-600/30 text-emerald-300 text-xs font-medium transition"
                >
                  <Download className="w-3.5 h-3.5" />
                  Descargar
                </a>
                <button
                  onClick={() => handleDelete(s.id)}
                  className="p-1.5 rounded-lg bg-jf-bg hover:bg-red-500/20 text-slate-400 hover:text-red-400 transition"
                  title="Eliminar copia"
                >
                  <Trash2 className="w-4 h-4" />
                </button>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
