import { Settings, Terminal, X } from 'lucide-react';
import { useEffect, useState } from 'react';
import { api } from '../api.js';

export default function SettingsModal({ onClose, onSaved }) {
  const [serverName, setServerName] = useState('GameFin');
  const [rawgKey, setRawgKey] = useState('');
  const [hasRawgKey, setHasRawgKey] = useState(false);
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState('');

  useEffect(() => {
    api.getSettings().then((s) => {
      setServerName(s.server_name || 'GameFin');
      setHasRawgKey(Boolean(s.has_rawg_key));
    });
  }, []);

  async function handleSubmit(e) {
    e.preventDefault();
    setSaving(true);
    setNotice('');
    try {
      const payload = { server_name: serverName };
      if (rawgKey.trim()) payload.rawg_api_key = rawgKey.trim();
      const res = await api.updateSettings(payload);
      setHasRawgKey(res.has_rawg_key);
      setRawgKey('');
      setNotice('Ajustes guardados.');
      onSaved(res.server_name);
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="fixed inset-0 z-50 bg-black/75 backdrop-blur-sm flex items-center justify-center p-4">
      <div className="w-full max-w-xl bg-jf-surface border border-jf-border rounded-2xl shadow-2xl overflow-hidden">
        <div className="px-6 py-4 border-b border-jf-border flex items-center justify-between">
          <div className="flex items-center gap-2">
            <Settings className="w-5 h-5 text-jf-cyan" />
            <h2 className="font-semibold text-lg text-white">Ajustes del Servidor</h2>
          </div>
          <button onClick={onClose} className="text-slate-400 hover:text-white">
            <X className="w-5 h-5" />
          </button>
        </div>

        <div className="p-6 space-y-6">
          {notice && (
            <div className="p-3 rounded-lg bg-emerald-500/15 border border-emerald-500/40 text-sm text-emerald-200">
              {notice}
            </div>
          )}

          <form onSubmit={handleSubmit} className="space-y-4">
            <div>
              <label className="block text-xs text-slate-400 mb-1">Nombre del servidor</label>
              <input
                type="text"
                value={serverName}
                onChange={(e) => setServerName(e.target.value)}
                className="w-full px-3 py-2 rounded-lg bg-jf-bg border border-jf-border text-sm text-white"
              />
            </div>

            <div>
              <label className="block text-xs text-slate-400 mb-1">
                Clave de API RAWG (opcional, para buscar carátulas automáticamente)
              </label>
              <input
                type="password"
                value={rawgKey}
                onChange={(e) => setRawgKey(e.target.value)}
                placeholder={
                  hasRawgKey
                    ? '•••••••••••• (ya configurada, escribí para reemplazar)'
                    : 'Obtené una gratis en rawg.io/apidocs'
                }
                className="w-full px-3 py-2 rounded-lg bg-jf-bg border border-jf-border text-sm text-white"
              />
            </div>

            <button
              type="submit"
              disabled={saving}
              className="px-4 py-2 rounded-lg bg-gradient-to-r from-jf-cyan to-jf-purple text-white text-sm font-semibold hover:opacity-90 transition"
            >
              {saving ? 'Guardando...' : 'Guardar ajustes'}
            </button>
          </form>

          <div className="p-4 rounded-xl bg-jf-card/70 border border-jf-border space-y-2">
            <h3 className="text-sm font-semibold text-white flex items-center gap-2">
              <Terminal className="w-4 h-4 text-jf-cyan" />
              Cliente de escritorio (Instalación 1-clic + Cloud Saves)
            </h3>
            <p className="text-xs text-slate-400">
              Desde cualquier PC en tu red local podés instalar juegos o sincronizar partidas:
            </p>
            <pre className="text-[11px] bg-jf-bg p-3 rounded-lg border border-jf-border text-slate-200 overflow-x-auto">
{`# Listar juegos del servidor
node client/gamefin-client.mjs list --server ${window.location.origin}

# Descargar e instalar/extraer/montar ISO automáticamente
node client/gamefin-client.mjs install <ID> --server ${window.location.origin}

# Jugar estilo Steam Cloud (save-pull -> abre juego -> save-push al cerrar)
node client/gamefin-client.mjs play <ID> --server ${window.location.origin}

# Respaldar / restaurar saves (usa la ruta guardada en el juego si omitís la ruta)
node client/gamefin-client.mjs save-push <ID> --server ${window.location.origin}
node client/gamefin-client.mjs save-pull <ID> --server ${window.location.origin}`}
            </pre>
          </div>
        </div>
      </div>
    </div>
  );
}
