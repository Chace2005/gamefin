import {
  Cloud,
  Download,
  ExternalLink,
  RefreshCw,
  Settings,
  Sparkles,
  Terminal,
  Wifi,
  X,
} from 'lucide-react';
import { useEffect, useState } from 'react';
import { api, getStoredUser } from '../api.js';

const AI_PROVIDERS = {
  gemini: {
    label: 'Google AI Studio / Gemini (Gratis)',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai/',
    model: 'gemini-2.5-flash-lite',
  },
  groq: {
    label: 'Groq (OpenAI-compatible)',
    baseUrl: 'https://api.groq.com/openai/v1',
    model: 'llama-3.3-70b-versatile',
  },
  openrouter: {
    label: 'OpenRouter',
    baseUrl: 'https://openrouter.ai/api/v1',
    model: 'google/gemini-2.5-flash-lite',
  },
  freellmapi: {
    label: 'FreeLLMAPI / Router local',
    baseUrl: 'http://localhost:8080/v1',
    model: 'auto',
  },
  custom: {
    label: 'Personalizado (OpenAI-compatible)',
    baseUrl: '',
    model: '',
  },
};

export default function SettingsModal({ onClose, onSaved }) {
  const activeUser = getStoredUser();
  const isAdmin = !activeUser || Boolean(activeUser.is_admin);
  const [tab, setTab] = useState(isAdmin ? 'general' : 'drive'); // 'general' | 'ai' | 'drive' | 'updates'
  const [settings, setSettings] = useState(null);
  const [serverName, setServerName] = useState('GameFin');
  const [steamKey, setSteamKey] = useState('');
  const [steamGridKey, setSteamGridKey] = useState('');
  const [rawgKey, setRawgKey] = useState('');

  // AI Assistant settings (optional)
  const [aiEnabled, setAiEnabled] = useState(false);
  const [aiProvider, setAiProvider] = useState('gemini');
  const [aiBaseUrl, setAiBaseUrl] = useState(AI_PROVIDERS.gemini.baseUrl);
  const [aiModel, setAiModel] = useState(AI_PROVIDERS.gemini.model);
  const [aiApiKey, setAiApiKey] = useState('');
  const [testingAi, setTestingAi] = useState(false);
  const [batchCleaningAi, setBatchCleaningAi] = useState(false);

  // Google Drive settings
  const [driveEnabled, setDriveEnabled] = useState(false);
  const [drivePreferRestore, setDrivePreferRestore] = useState(true);
  const [driveBridgeUrl, setDriveBridgeUrl] = useState('');
  const [driveBridgeSecret, setDriveBridgeSecret] = useState('');
  const [driveFolderId, setDriveFolderId] = useState('');
  const [driveOauthToken, setDriveOauthToken] = useState('');

  // Status
  const [saving, setSaving] = useState(false);
  const [testingDrive, setTestingDrive] = useState(false);
  const [syncingDrive, setSyncingDrive] = useState(false);
  const [backingUpCatalog, setBackingUpCatalog] = useState(false);
  const [autoCovering, setAutoCovering] = useState(false);
  const [autoTagging, setAutoTagging] = useState(false);
  const [checkingUpdate, setCheckingUpdate] = useState(false);
  const [updateInfo, setUpdateInfo] = useState(null);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');

  useEffect(() => {
    api.getSettings().then((s) => {
      setSettings(s);
      setServerName(s.server_name || 'GameFin');
      setAiEnabled(Boolean(s.ai_enabled));
      setAiProvider(s.ai_provider || 'gemini');
      setAiBaseUrl(s.ai_base_url || AI_PROVIDERS.gemini.baseUrl);
      setAiModel(s.ai_model || AI_PROVIDERS.gemini.model);
      setDriveEnabled(Boolean(s.drive_enabled));
      setDrivePreferRestore(s.drive_prefer_restore !== false);
      setDriveBridgeUrl(s.drive_bridge_url || '');
      setDriveFolderId(s.drive_folder_id || '');
    });
  }, []);

  async function handleSubmit(e) {
    e.preventDefault();
    setSaving(true);
    setNotice('');
    setError('');
    try {
      const payload = {
        server_name: serverName,
        ai_enabled: aiEnabled,
        ai_provider: aiProvider,
        ai_base_url: aiBaseUrl,
        ai_model: aiModel,
        drive_enabled: driveEnabled,
        drive_prefer_restore: drivePreferRestore,
        drive_bridge_url: driveBridgeUrl,
        drive_folder_id: driveFolderId,
      };
      if (steamKey.trim()) payload.steam_api_key = steamKey.trim();
      if (steamGridKey.trim()) payload.steamgriddb_api_key = steamGridKey.trim();
      if (rawgKey.trim()) payload.rawg_api_key = rawgKey.trim();
      if (aiApiKey.trim()) payload.ai_api_key = aiApiKey.trim();
      if (driveBridgeSecret.trim()) payload.drive_bridge_secret = driveBridgeSecret.trim();
      if (driveOauthToken.trim()) payload.drive_oauth_token = driveOauthToken.trim();

      const res = await api.updateSettings(payload);
      setAiApiKey('');
      setSettings(res);
      setSteamKey('');
      setSteamGridKey('');
      setRawgKey('');
      setDriveBridgeSecret('');
      setDriveOauthToken('');
      setNotice('Ajustes guardados correctamente.');
      onSaved(res.server_name);
    } catch (err) {
      setError(err.message);
    } finally {
      setSaving(false);
    }
  }

  async function handleTestDrive() {
    setTestingDrive(true);
    setNotice('');
    setError('');
    try {
      const res = await api.testDrive();
      setNotice(res.message || '✓ Conexión con Google Drive exitosa.');
    } catch (err) {
      setError(err.message);
    } finally {
      setTestingDrive(false);
    }
  }

  async function handleSyncAllDrive() {
    setSyncingDrive(true);
    setNotice('');
    setError('');
    try {
      const res = await api.syncAllDrive();
      const errTxt = res.errors?.length ? ` • Errores: ${res.errors.join('; ')}` : '';
      setNotice(`✓ Sincronización completa: ${res.synced || 0} partidas subidas a Drive (${res.skipped || 0} ya estaban o sin archivo local).${errTxt}`);
    } catch (err) {
      setError(err.message);
    } finally {
      setSyncingDrive(false);
    }
  }

  async function handleAutoCovers() {
    setAutoCovering(true);
    setNotice('');
    setError('');
    try {
      const res = await api.autoFetchCovers();
      setNotice(
        `Carátulas de Steam actualizadas: ${res.updated} de ${res.checked} juegos sin carátula.`
      );
      onSaved(serverName);
    } catch (err) {
      setError(err.message);
    } finally {
      setAutoCovering(false);
    }
  }

  async function handleAutoTags() {
    setAutoTagging(true);
    setNotice('');
    setError('');
    try {
      const res = await api.autoFetchTags();
      setNotice(
        `✨ Etiquetas detectadas automáticamente en ${res.updated} de ${res.checked} juegos sin géneros.`
      );
      onSaved(serverName);
    } catch (err) {
      setError(err.message);
    } finally {
      setAutoTagging(false);
    }
  }

  async function handleCheckUpdate() {
    setCheckingUpdate(true);
    setError('');
    try {
      const res = await api.checkUpdate();
      setUpdateInfo(res);
    } catch (err) {
      setError(err.message);
    } finally {
      setCheckingUpdate(false);
    }
  }

  return (
    <div className="fixed inset-0 z-50 bg-black/75 backdrop-blur-sm flex items-center justify-center p-4">
      <div className="w-full max-w-2xl bg-jf-surface border border-jf-border rounded-2xl shadow-2xl overflow-hidden max-h-[90vh] flex flex-col">
        <div className="px-6 py-4 border-b border-jf-border flex items-center justify-between">
          <div className="flex items-center gap-2">
            <Settings className="w-5 h-5 text-jf-cyan" />
            <h2 className="font-semibold text-lg text-white">Ajustes del Servidor</h2>
          </div>
          <button onClick={onClose} className="text-slate-400 hover:text-white">
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Tabs */}
        <div className="px-6 border-b border-jf-border flex gap-5 bg-jf-bg/40 text-sm">
          {isAdmin && (
            <button
              onClick={() => setTab('general')}
              className={`py-3 font-medium border-b-2 transition ${
                tab === 'general'
                  ? 'border-jf-cyan text-white'
                  : 'border-transparent text-slate-400 hover:text-slate-200'
              }`}
            >
              General y Steam
            </button>
          )}
          {isAdmin && (
            <button
              onClick={() => setTab('ai')}
              className={`py-3 font-medium border-b-2 transition flex items-center gap-1.5 ${
                tab === 'ai'
                  ? 'border-fuchsia-400 text-white'
                  : 'border-transparent text-slate-400 hover:text-slate-200'
              }`}
            >
              <Sparkles className="w-4 h-4 text-fuchsia-400" />
              Asistente IA
            </button>
          )}
          <button
            onClick={() => setTab('drive')}
            className={`py-3 font-medium border-b-2 transition flex items-center gap-1.5 ${
              tab === 'drive'
                ? 'border-emerald-400 text-white'
                : 'border-transparent text-slate-400 hover:text-slate-200'
            }`}
          >
            <Cloud className="w-4 h-4" />
            Google Drive (Saves)
          </button>
          {isAdmin && (
            <button
              onClick={() => setTab('updates')}
              className={`py-3 font-medium border-b-2 transition flex items-center gap-1.5 ${
                tab === 'updates'
                  ? 'border-jf-purple text-white'
                  : 'border-transparent text-slate-400 hover:text-slate-200'
              }`}
            >
              <RefreshCw className="w-4 h-4" />
              Actualizaciones y Red LAN
            </button>
          )}
        </div>

        <div className="p-6 overflow-y-auto space-y-5">
          {error && (
            <div className="p-3 rounded-lg bg-red-500/15 border border-red-500/40 text-sm text-red-200">
              {error}
            </div>
          )}
          {notice && (
            <div className="p-3 rounded-lg bg-emerald-500/15 border border-emerald-500/40 text-sm text-emerald-200">
              {notice}
            </div>
          )}

          {tab === 'ai' && isAdmin && (
            <form onSubmit={handleSubmit} className="space-y-4">
              <p className="text-xs text-slate-300">
                Módulo 100% opcional para <strong>limpiar nombres de carpetas/ISOs/ROMs</strong>,{' '}
                <strong>mejorar carátulas y generar sinopsis en español</strong>, y{' '}
                <strong>sugerir rutas de partidas guardadas</strong>. Tu API Key se guarda solo en la DB local.
              </p>

              <label className="flex items-center gap-3 p-3 rounded-xl bg-jf-card border border-jf-border cursor-pointer">
                <input
                  type="checkbox"
                  checked={aiEnabled}
                  onChange={(e) => setAiEnabled(e.target.checked)}
                  className="w-4 h-4 accent-fuchsia-500"
                />
                <span className="text-sm font-medium text-white">
                  Activar Asistente IA en GameFin
                </span>
              </label>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs text-slate-400 mb-1">Proveedor (OpenAI-compatible)</label>
                  <select
                    value={aiProvider}
                    onChange={(e) => {
                      const p = e.target.value;
                      setAiProvider(p);
                      if (AI_PROVIDERS[p]?.baseUrl) setAiBaseUrl(AI_PROVIDERS[p].baseUrl);
                      if (AI_PROVIDERS[p]?.model) setAiModel(AI_PROVIDERS[p].model);
                    }}
                    className="w-full px-3 py-2 rounded-lg bg-jf-bg border border-jf-border text-sm text-white"
                  >
                    {Object.entries(AI_PROVIDERS).map(([k, v]) => (
                      <option key={k} value={k}>{v.label}</option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="block text-xs text-slate-400 mb-1">Modelo</label>
                  <input
                    type="text"
                    value={aiModel}
                    onChange={(e) => setAiModel(e.target.value)}
                    placeholder="gemini-2.5-flash-lite"
                    className="w-full px-3 py-2 rounded-lg bg-jf-bg border border-jf-border text-sm text-white font-mono"
                  />
                </div>
              </div>

              <div>
                <label className="block text-xs text-slate-400 mb-1">URL base OpenAI-compatible</label>
                <input
                  type="url"
                  value={aiBaseUrl}
                  onChange={(e) => setAiBaseUrl(e.target.value)}
                  placeholder="https://generativelanguage.googleapis.com/v1beta/openai/"
                  className="w-full px-3 py-2 rounded-lg bg-jf-bg border border-jf-border text-sm text-white font-mono"
                />
              </div>

              <div>
                <div className="flex items-center justify-between mb-1">
                  <label className="text-xs text-slate-400">API Key (oculta, solo en tu DB local)</label>
                  <a
                    href="https://aistudio.google.com/apikey"
                    target="_blank"
                    rel="noreferrer"
                    className="text-xs text-fuchsia-300 hover:underline inline-flex items-center gap-1"
                  >
                    Obtener Key gratis en Google AI Studio <ExternalLink className="w-3 h-3" />
                  </a>
                </div>
                <input
                  type="password"
                  value={aiApiKey}
                  onChange={(e) => setAiApiKey(e.target.value)}
                  placeholder={
                    settings?.has_ai_key
                      ? '•••••••••••• (API Key guardada, escribí para reemplazar)'
                      : 'Pegá tu API Key (AIza..., gsk_..., sk-or-...)'
                  }
                  className="w-full px-3 py-2 rounded-lg bg-jf-bg border border-jf-border text-sm text-white font-mono"
                />
              </div>

              <div className="flex flex-wrap gap-2">
                <button
                  type="submit"
                  disabled={saving}
                  className="px-5 py-2 rounded-lg bg-gradient-to-r from-fuchsia-600 to-jf-purple text-white text-sm font-semibold hover:opacity-90 transition disabled:opacity-50"
                >
                  {saving ? 'Guardando...' : 'Guardar configuración IA'}
                </button>
                <button
                  type="button"
                  disabled={testingAi}
                  onClick={async () => {
                    setTestingAi(true);
                    setNotice('');
                    setError('');
                    try {
                      const res = await api.testAi({
                        ai_base_url: aiBaseUrl,
                        ai_model: aiModel,
                        ...(aiApiKey.trim() ? { ai_api_key: aiApiKey.trim() } : {}),
                      });
                      setNotice(`✓ Conexión IA exitosa (${res.model}): "${res.reply}"`);
                    } catch (err) {
                      setError(err.message);
                    } finally {
                      setTestingAi(false);
                    }
                  }}
                  className="px-4 py-2 rounded-lg bg-jf-card hover:bg-jf-border border border-jf-border text-jf-cyan text-sm font-semibold transition disabled:opacity-50"
                >
                  {testingAi ? 'Probando...' : '🔌 Probar conexión'}
                </button>
                <button
                  type="button"
                  disabled={batchCleaningAi}
                  onClick={async () => {
                    setBatchCleaningAi(true);
                    setNotice('');
                    setError('');
                    try {
                      const res = await api.aiCleanNamesBatch(20);
                      setNotice(
                        `🤖 Nombres limpiados con IA: ${res.updated} de ${res.checked} juegos actualizados.`
                      );
                      onSaved(serverName);
                    } catch (err) {
                      setError(err.message);
                    } finally {
                      setBatchCleaningAi(false);
                    }
                  }}
                  className="px-4 py-2 rounded-lg bg-jf-card hover:bg-jf-border border border-fuchsia-500/40 text-fuchsia-200 text-sm font-semibold transition disabled:opacity-50"
                >
                  {batchCleaningAi ? 'Limpiando nombres...' : '✨ Limpiar nombres en lote'}
                </button>
              </div>
            </form>
          )}

          {tab === 'general' && (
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

              <div className="p-4 rounded-xl bg-emerald-500/10 border border-emerald-500/30 space-y-3">
                <div className="flex items-center justify-between gap-2">
                  <label className="text-xs font-semibold text-emerald-300">
                    SteamGridDB API Key (carátulas HD 600×900 y fondos Hero para PC, Switch, PS, Retro)
                  </label>
                  <a
                    href="https://www.steamgriddb.com/profile/preferences/api"
                    target="_blank"
                    rel="noreferrer"
                    className="text-[11px] text-jf-cyan hover:underline inline-flex items-center gap-1"
                  >
                    Obtener Key <ExternalLink className="w-3 h-3" />
                  </a>
                </div>
                <input
                  type="password"
                  value={steamGridKey}
                  onChange={(e) => setSteamGridKey(e.target.value)}
                  placeholder={
                    settings?.has_steamgriddb_key
                      ? '•••••••••••• (SteamGridDB Key guardada, escribí para reemplazar)'
                      : 'Pegá tu SteamGridDB API Key aquí'
                  }
                  className="w-full px-3 py-2 rounded-lg bg-jf-bg border border-jf-border text-sm text-white font-mono"
                />
                <div className="flex flex-wrap gap-2">
                  <button
                    type="button"
                    onClick={handleAutoCovers}
                    disabled={autoCovering}
                    className="inline-flex items-center gap-2 px-3.5 py-2 rounded-lg bg-jf-bg hover:bg-jf-border border border-jf-border text-xs font-medium text-emerald-300 transition disabled:opacity-50"
                  >
                    <Sparkles className="w-3.5 h-3.5" />
                    {autoCovering
                      ? 'Buscando carátulas en SteamGridDB...'
                      : 'Descargar carátulas (solo sin portada)'}
                  </button>
                  <button
                    type="button"
                    onClick={handleAutoTags}
                    disabled={autoTagging}
                    className="inline-flex items-center gap-2 px-3.5 py-2 rounded-lg bg-jf-bg hover:bg-jf-border border border-jf-cyan/40 text-xs font-medium text-jf-cyan transition disabled:opacity-50"
                  >
                    <Sparkles className="w-3.5 h-3.5" />
                    {autoTagging
                      ? 'Detectando géneros (Steam + nombre)...'
                      : '✨ Auto-etiquetar juegos sin géneros'}
                  </button>
                </div>
              </div>

              <div>
                <label className="block text-xs text-slate-400 mb-1">
                  Clave RAWG (alternativa opcional para ROMs/juegos fuera de Steam)
                </label>
                <input
                  type="password"
                  value={rawgKey}
                  onChange={(e) => setRawgKey(e.target.value)}
                  placeholder={
                    settings?.has_rawg_key
                      ? '•••••••••••• (ya configurada)'
                      : 'Opcional — rawg.io/apidocs'
                  }
                  className="w-full px-3 py-2 rounded-lg bg-jf-bg border border-jf-border text-sm text-white"
                />
              </div>

              <button
                type="submit"
                disabled={saving}
                className="px-5 py-2 rounded-lg bg-gradient-to-r from-jf-cyan to-jf-purple text-white text-sm font-semibold hover:opacity-90 transition"
              >
                {saving ? 'Guardando...' : 'Guardar ajustes'}
              </button>
            </form>
          )}

          {tab === 'drive' && (
            <form onSubmit={handleSubmit} className="space-y-4">
              <p className="text-xs text-slate-300">
                Cada partida guardada se almacena en el <strong>disco local</strong> y también se
                respalda automáticamente en tu <strong>Google Drive</strong>. Al restaurar, GameFin
                prioriza la copia de Google Drive (más segura) y usa el disco local si no hay
                internet.
              </p>

              {activeUser && (
                <div className="p-3 rounded-xl bg-jf-cyan/10 border border-jf-cyan/30 text-xs text-slate-200 flex items-center gap-2">
                  <span
                    className="w-6 h-6 rounded-full flex items-center justify-center text-xs font-bold text-white shrink-0"
                    style={{ backgroundColor: activeUser.avatar_color || '#00a4dc' }}
                  >
                    {activeUser.name?.[0]?.toUpperCase() || 'U'}
                  </span>
                  <span>
                    Configuración de Google Drive exclusiva del perfil <strong>{activeUser.name}</strong>.
                    Otros perfiles usan su propia cuenta de Google Drive y no pueden ver tus partidas.
                  </span>
                </div>
              )}

              <label className="flex items-center gap-3 p-3 rounded-xl bg-jf-card border border-jf-border cursor-pointer">
                <input
                  type="checkbox"
                  checked={driveEnabled}
                  onChange={(e) => setDriveEnabled(e.target.checked)}
                  className="w-4 h-4 accent-emerald-500"
                />
                <span className="text-sm font-medium text-white">
                  Activar copia automática de partidas en Google Drive
                </span>
              </label>

              <label className="flex items-center gap-3 p-3 rounded-xl bg-jf-card border border-jf-border cursor-pointer">
                <input
                  type="checkbox"
                  checked={drivePreferRestore}
                  onChange={(e) => setDrivePreferRestore(e.target.checked)}
                  className="w-4 h-4 accent-emerald-500"
                />
                <span className="text-sm text-slate-200">
                  Preferir Google Drive al restaurar partidas (fallback automático al disco local)
                </span>
              </label>

              <div className="p-4 rounded-xl bg-jf-card/60 border border-jf-border space-y-3">
                <h3 className="text-xs font-semibold text-emerald-300 uppercase">
                  Opción recomendada: Puente Google Apps Script (sin vencimiento de sesión)
                </h3>
                <p className="text-xs text-slate-400">
                  Copiá el archivo <code className="text-slate-200">docs/google-drive-bridge.gs</code>{' '}
                  en <code className="text-slate-200">script.google.com</code>, publicalo como Web
                  App y pegá la URL aquí:
                </p>
                <input
                  type="url"
                  value={driveBridgeUrl}
                  onChange={(e) => setDriveBridgeUrl(e.target.value)}
                  placeholder="https://script.google.com/macros/s/.../exec"
                  className="w-full px-3 py-2 rounded-lg bg-jf-bg border border-jf-border text-sm text-white font-mono"
                />
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <input
                    type="password"
                    value={driveBridgeSecret}
                    onChange={(e) => setDriveBridgeSecret(e.target.value)}
                    placeholder={
                      settings?.has_drive_bridge_secret
                        ? '•••••••• (Token secreto guardado)'
                        : 'SECRET_TOKEN del script'
                    }
                    className="px-3 py-2 rounded-lg bg-jf-bg border border-jf-border text-sm text-white"
                  />
                  <input
                    type="text"
                    value={driveFolderId}
                    onChange={(e) => setDriveFolderId(e.target.value)}
                    placeholder="ID de carpeta Drive (opcional)"
                    className="px-3 py-2 rounded-lg bg-jf-bg border border-jf-border text-sm text-white font-mono"
                  />
                </div>
              </div>

              <details className="p-3 rounded-xl bg-jf-card/40 border border-jf-border text-xs text-slate-400">
                <summary className="cursor-pointer font-medium text-slate-300">
                  Avanzado: usar OAuth Bearer Token de Google Drive API v3
                </summary>
                <input
                  type="password"
                  value={driveOauthToken}
                  onChange={(e) => setDriveOauthToken(e.target.value)}
                  placeholder={
                    settings?.has_drive_oauth_token
                      ? '•••••••• (OAuth token guardado)'
                      : 'Bearer access token (ya29....)'
                  }
                  className="mt-2 w-full px-3 py-2 rounded-lg bg-jf-bg border border-jf-border text-sm text-white font-mono"
                />
              </details>

              <div className="flex flex-wrap gap-2">
                <button
                  type="submit"
                  disabled={saving}
                  className="px-5 py-2 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white text-sm font-semibold transition"
                >
                  {saving ? 'Guardando...' : 'Guardar configuración de Google Drive'}
                </button>
                <button
                  type="button"
                  onClick={handleTestDrive}
                  disabled={testingDrive}
                  className="px-4 py-2 rounded-lg bg-jf-card hover:bg-jf-border border border-jf-border text-jf-cyan text-sm font-semibold transition disabled:opacity-50"
                >
                  {testingDrive ? 'Probando...' : '🔌 Probar conexión'}
                </button>
                <button
                  type="button"
                  onClick={handleSyncAllDrive}
                  disabled={syncingDrive}
                  className="px-4 py-2 rounded-lg bg-indigo-600/80 hover:bg-indigo-500 text-white text-sm font-semibold transition disabled:opacity-50"
                >
                  {syncingDrive ? 'Subiendo partidas...' : '☁️ Subir partidas existentes ahora'}
                </button>
                <button
                  type="button"
                  onClick={async () => {
                    setBackingUpCatalog(true);
                    setNotice('');
                    setError('');
                    try {
                      const res = await api.backupCatalogToDrive();
                      setNotice(
                        `☁️ Catálogo respaldado en Google Drive (${res.games_count || 0} juegos en gamefin-catalog.json). Si la tablet se apaga, GameFin Duo podrá usar tus 5 TB en Modo Respaldo.`
                      );
                    } catch (err) {
                      setError(err.message);
                    } finally {
                      setBackingUpCatalog(false);
                    }
                  }}
                  disabled={backingUpCatalog}
                  className="px-4 py-2 rounded-lg bg-cyan-600/80 hover:bg-cyan-500 text-white text-sm font-semibold transition disabled:opacity-50"
                  title="Guarda gamefin-catalog.json en Google Drive para poder seguir jugando y descargando de tus 5 TB si la tablet está apagada"
                >
                  {backingUpCatalog ? 'Respaldando catálogo...' : '🛡️ Respaldar catálogo (Modo Respaldo)'}
                </button>
              </div>
            </form>
          )}

          {tab === 'updates' && (
            <div className="space-y-4">
              {/* GitHub Auto-Updater */}
              <div className="p-4 rounded-xl bg-jf-card/70 border border-jf-border space-y-3">
                <div className="flex items-center justify-between">
                  <div>
                    <h3 className="text-sm font-semibold text-white">
                      Actualizador conectado a GitHub
                    </h3>
                    <p className="text-xs text-slate-400">
                      Versión actual:{' '}
                      <strong className="text-jf-cyan">v{settings?.version || '0.2.0'}</strong> •
                      Repo: <code className="text-slate-300">{settings?.github_repo}</code>
                    </p>
                  </div>
                  <button
                    onClick={handleCheckUpdate}
                    disabled={checkingUpdate}
                    className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg bg-jf-bg hover:bg-jf-border border border-jf-border text-xs font-semibold text-white transition"
                  >
                    <RefreshCw className={`w-3.5 h-3.5 ${checkingUpdate ? 'animate-spin' : ''}`} />
                    {checkingUpdate ? 'Buscando...' : 'Buscar actualizaciones'}
                  </button>
                </div>

                {updateInfo && (
                  <div
                    className={`p-3 rounded-lg border text-xs space-y-2 ${
                      updateInfo.update_available
                        ? 'bg-jf-cyan/10 border-jf-cyan/40 text-slate-100'
                        : 'bg-emerald-500/10 border-emerald-500/30 text-emerald-200'
                    }`}
                  >
                    <p className="font-semibold">
                      {updateInfo.update_available
                        ? `¡Nueva versión disponible: v${updateInfo.latest_version}!`
                        : `Estás al día (v${updateInfo.current_version}).`}
                    </p>
                    {updateInfo.notes && <p className="text-slate-300">{updateInfo.notes}</p>}
                    <div className="flex flex-wrap gap-2 pt-1">
                      {updateInfo.apk_url && (
                        <a
                          href={updateInfo.apk_url}
                          className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-jf-cyan text-white font-semibold"
                        >
                          <Download className="w-3.5 h-3.5" />
                          Descargar APK Android
                        </a>
                      )}
                      <a
                        href={updateInfo.release_url}
                        target="_blank"
                        rel="noreferrer"
                        className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg bg-jf-bg border border-jf-border text-slate-200"
                      >
                        Ver en GitHub <ExternalLink className="w-3 h-3" />
                      </a>
                    </div>
                  </div>
                )}
              </div>

              {/* LAN Auto-Discovery */}
              <div className="p-4 rounded-xl bg-jf-card/70 border border-jf-border space-y-2">
                <h3 className="text-sm font-semibold text-white flex items-center gap-2">
                  <Wifi className="w-4 h-4 text-emerald-400" />
                  Transferencia directa por Red Local (LAN)
                </h3>
                <p className="text-xs text-slate-400">
                  Autodescubrimiento UDP activo en el puerto{' '}
                  <code className="text-emerald-300">:{settings?.discovery_port || 8098}</code>. Si
                  tu PC y tu tablet/servidor están en la misma red Wi-Fi, el cliente CLI detecta el
                  servidor automáticamente sin escribir la IP y transfiere directo por LAN:
                </p>
                <pre className="text-[11px] bg-jf-bg p-3 rounded-lg border border-jf-border text-slate-200 overflow-x-auto">
{`# Detectar servidores GameFin en tu red local
node client/gamefin-client.mjs discover

# Instalar y jugar SIN pasar --server (usa tu red local automáticamente)
node client/gamefin-client.mjs list
node client/gamefin-client.mjs install <ID>
node client/gamefin-client.mjs play <ID>`}
                </pre>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
