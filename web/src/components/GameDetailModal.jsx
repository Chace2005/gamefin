import {
  Check,
  Clock,
  Cloud,
  Copy,
  Download,
  Edit3,
  Eye,
  EyeOff,
  FileArchive,
  FolderOpen,
  Gamepad2,
  HardDrive,
  Heart,
  Image as ImageIcon,
  Layers,
  Play,
  Save,
  Search,
  ShieldCheck,
  Smartphone,
  Terminal,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import { useEffect, useState } from 'react';
import {
  GAME_TYPE_LABELS,
  GENRE_TAGS,
  api,
  formatBytes,
  formatDate,
  formatPlaytime,
  matchesGenreTag,
} from '../api.js';

const ROLE_LABELS = {
  installer: { label: 'Instalador', cls: 'bg-sky-500/20 text-sky-300' },
  iso: { label: 'ISO / Imagen', cls: 'bg-purple-500/20 text-purple-300' },
  rom: { label: 'ROM', cls: 'bg-amber-500/20 text-amber-300' },
  main: { label: 'Ejecutable', cls: 'bg-emerald-500/20 text-emerald-300' },
  dlc: { label: 'DLC', cls: 'bg-fuchsia-500/20 text-fuchsia-300' },
  patch: { label: 'Parche / Update', cls: 'bg-orange-500/20 text-orange-300' },
  archive: { label: 'Comprimido', cls: 'bg-indigo-500/20 text-indigo-300' },
  other: { label: 'Archivo', cls: 'bg-slate-700/60 text-slate-300' },
};

export default function GameDetailModal({ gameId, isAdmin = true, onClose, onUpdated }) {
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [tab, setTab] = useState('files'); // 'files' | 'saves' | 'edit'
  const [copiedCmd, setCopiedCmd] = useState('');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  // Save upload state
  const [saveFile, setSaveFile] = useState(null);
  const [slotName, setSlotName] = useState('Principal');
  const [deviceName, setDeviceName] = useState('Mi PC');
  const [saveNotes, setSaveNotes] = useState('');
  const [uploadingSave, setUploadingSave] = useState(false);

  // Edit metadata state
  const [form, setForm] = useState({});
  const [savingMeta, setSavingMeta] = useState(false);
  const [rawgQuery, setRawgQuery] = useState('');
  const [metadataProvider, setMetadataProvider] = useState('steamgriddb');
  const [rawgResults, setRawgResults] = useState([]);
  const [searchingRawg, setSearchingRawg] = useState(false);
  const [saveSuggestions, setSaveSuggestions] = useState([]);
  const [detectingSaves, setDetectingSaves] = useState(false);
  const [aiBusy, setAiBusy] = useState(''); // '' | 'clean' | 'meta' | 'saves'
  const [verifyingSha, setVerifyingSha] = useState(false);
  const [queuingInstall, setQueuingInstall] = useState(false);

  async function load() {
    setLoading(true);
    setError('');
    try {
      const res = await api.getGame(gameId);
      setData(res);
      setForm({
        title: res.game.title || '',
        game_type: res.game.game_type || 'portable',
        platform: res.game.platform || 'PC',
        release_year: res.game.release_year || '',
        genres: res.game.genres || '',
        cover_url: res.game.cover_url || '',
        backdrop_url: res.game.backdrop_url || '',
        description: res.game.description || '',
        save_path_hint: res.game.save_path_hint || '',
        notes: res.game.notes || '',
      });
      setRawgQuery(res.game.title || '');
      if (res.game.game_type === 'external') {
        setTab('saves');
      }
    } catch (err) {
      setError(err.message);
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    load();
  }, [gameId]);

  function copyCommand(cmd, key) {
    navigator.clipboard?.writeText(cmd);
    setCopiedCmd(key);
    setTimeout(() => setCopiedCmd(''), 1800);
  }

  async function handleToggleFavorite() {
    if (!data?.game) return;
    await api.updateGame(gameId, { favorite: !data.game.favorite });
    await load();
    onUpdated();
  }

  async function handleCollectionChange(e) {
    const val = e.target.value;
    try {
      await api.setGameCollection(gameId, val);
      await load();
      onUpdated();
    } catch (err) {
      setError(err.message);
    }
  }

  async function handleVerifySha256() {
    setVerifyingSha(true);
    setError('');
    setNotice('');
    try {
      const res = await api.verifyGameIntegrity(gameId);
      if (res.status === 'corrupted') {
        setError(`⚠ ¡Integridad comprometida! Esperado: ${res.expected_sha256?.slice(0, 14)}… Actual: ${res.sha256?.slice(0, 14)}…`);
      } else if (res.status === 'recorded') {
        setNotice(`🛡 Huella SHA-256 registrada por primera vez: ${res.sha256?.slice(0, 16)}…`);
      } else {
        setNotice(`✅ Integridad verificada (SHA-256 idéntico: ${res.sha256?.slice(0, 16)}…)`);
      }
      await load();
      onUpdated();
    } catch (err) {
      setError(err.message);
    } finally {
      setVerifyingSha(false);
    }
  }

  async function handleRemoteInstall() {
    const target = window.prompt(
      '¿En qué dispositivo instalar? Dejá * para la próxima PC o Bazzite abierta con GameFin Duo, o escribí el nombre del equipo:',
      '*'
    );
    if (target === null) return;
    setQueuingInstall(true);
    setError('');
    setNotice('');
    try {
      const res = await api.enqueueRemoteInstall(gameId, target.trim() || '*', 'install');
      setNotice(
        `📱 Instalación remota en cola (#${res.item?.id}) para "${target.trim() || 'cualquier PC/Bazzite'}". GameFin Duo iniciará la descarga automáticamente.`
      );
    } catch (err) {
      setError(err.message);
    } finally {
      setQueuingInstall(false);
    }
  }

  async function handleUploadSave(e) {
    e.preventDefault();
    if (!saveFile) return;
    setUploadingSave(true);
    setError('');
    setNotice('');
    try {
      await api.uploadSave(gameId, {
        file: saveFile,
        slot_name: slotName,
        device_name: deviceName,
        notes: saveNotes,
      });
      setSaveFile(null);
      setSaveNotes('');
      setNotice('Partida guardada respaldada correctamente.');
      await load();
      onUpdated();
    } catch (err) {
      setError(err.message);
    } finally {
      setUploadingSave(false);
    }
  }

  async function handleDeleteSave(saveId) {
    if (!window.confirm('¿Eliminar esta copia de partida guardada?')) return;
    try {
      await api.deleteSave(saveId);
      await load();
      onUpdated();
    } catch (err) {
      setError(err.message);
    }
  }

  async function handleSaveMeta(e) {
    e.preventDefault();
    setSavingMeta(true);
    setError('');
    setNotice('');
    try {
      await api.updateGame(gameId, form);
      setNotice('Metadatos actualizados.');
      await load();
      onUpdated();
    } catch (err) {
      setError(err.message);
    } finally {
      setSavingMeta(false);
    }
  }

  async function handleUploadCover(e) {
    const file = e.target.files?.[0];
    if (!file) return;
    setError('');
    try {
      const res = await api.uploadCover(gameId, file);
      setForm((prev) => ({ ...prev, cover_url: res.cover_url }));
      setNotice('Carátula subida correctamente.');
      await load();
      onUpdated();
    } catch (err) {
      setError(err.message);
    }
  }

  async function handleSearchRawg() {
    if (!rawgQuery.trim()) return;
    setSearchingRawg(true);
    setError('');
    try {
      const res = await api.searchMetadata(rawgQuery, metadataProvider);
      setRawgResults(res.results || []);
    } catch (err) {
      setError(err.message);
    } finally {
      setSearchingRawg(false);
    }
  }

  const serverOrigin = window.location.origin;
  const installCmd = `node client/gamefin-client.mjs install ${gameId} --server ${serverOrigin}`;
  const playCmd = `node client/gamefin-client.mjs play ${gameId} --server ${serverOrigin}`;
  const pushSaveCmd = data?.game?.save_path_hint
    ? `node client/gamefin-client.mjs save-push ${gameId} --server ${serverOrigin}`
    : `node client/gamefin-client.mjs save-push ${gameId} "./ruta/de/partidas" --server ${serverOrigin}`;

  return (
    <div className="fixed inset-0 z-50 bg-black/80 backdrop-blur-sm flex items-center justify-center p-3 sm:p-6">
      <div className="w-full max-w-4xl bg-jf-surface border border-jf-border rounded-2xl shadow-2xl overflow-hidden max-h-[92vh] flex flex-col">
        {loading || !data ? (
          <div className="p-12 text-center text-slate-400">Cargando detalles del juego...</div>
        ) : (
          <>
            {/* Hero Header */}
            <div className="relative p-6 border-b border-jf-border bg-gradient-to-r from-jf-card via-jf-surface to-jf-bg">
              {(data.game.backdrop_url || data.game.effective_cover_url) && (
                <img
                  src={data.game.backdrop_url || data.game.effective_cover_url}
                  alt=""
                  className="absolute inset-0 w-full h-full object-cover opacity-15 pointer-events-none"
                />
              )}
              <button
                onClick={onClose}
                className="absolute top-4 right-4 p-2 rounded-full bg-black/50 text-slate-300 hover:text-white hover:bg-black/80 transition z-10"
              >
                <X className="w-5 h-5" />
              </button>

              <div className="relative flex flex-col sm:flex-row gap-5">
                {/* Poster */}
                <div className="w-28 sm:w-36 aspect-[3/4] shrink-0 rounded-xl overflow-hidden bg-jf-bg border border-jf-border shadow-lg">
                  {data.game.effective_cover_url ? (
                    <img
                      src={data.game.effective_cover_url}
                      alt={data.game.title}
                      className="w-full h-full object-cover"
                    />
                  ) : (
                    <div className="w-full h-full flex items-center justify-center">
                      <Gamepad2 className="w-10 h-10 text-jf-cyan/60" />
                    </div>
                  )}
                </div>

                {/* Title & Primary Actions */}
                <div className="flex-1 min-w-0 flex flex-col justify-between">
                  <div>
                    <div className="flex flex-wrap items-center gap-2 mb-1.5">
                      <span
                        className={`text-[11px] font-semibold uppercase px-2 py-0.5 rounded border ${
                          (GAME_TYPE_LABELS[data.game.game_type] || GAME_TYPE_LABELS.portable).color
                        }`}
                      >
                        {(GAME_TYPE_LABELS[data.game.game_type] || GAME_TYPE_LABELS.portable).label}
                      </span>
                      <span className="text-xs text-slate-300 bg-jf-bg/70 px-2 py-0.5 rounded border border-jf-border">
                        {data.game.platform}
                      </span>
                      {data.game.release_year && (
                        <span className="text-xs text-slate-400">{data.game.release_year}</span>
                      )}
                      <span className="text-xs text-slate-400">
                        • {formatBytes(data.game.size_bytes)}
                      </span>
                      {formatPlaytime(data.game.playtime_seconds) && (
                        <span className="inline-flex items-center gap-1 text-xs text-cyan-300 bg-cyan-500/15 px-2 py-0.5 rounded border border-cyan-500/30">
                          <Clock className="w-3 h-3" />
                          {formatPlaytime(data.game.playtime_seconds)}
                          {data.game.last_played_at ? ` (${formatDate(data.game.last_played_at)})` : ''}
                        </span>
                      )}
                      {data.game.sha256 && (
                        <span
                          title={`SHA-256: ${data.game.sha256}`}
                          className="inline-flex items-center gap-1 text-xs text-emerald-300 bg-emerald-500/15 px-2 py-0.5 rounded border border-emerald-500/30"
                        >
                          <ShieldCheck className="w-3 h-3" />
                          SHA-256 OK
                        </span>
                      )}
                    </div>

                    <h2 className="text-2xl font-bold text-white pr-10">{data.game.title}</h2>
                    {data.game.genres && (
                      <p className="text-xs text-jf-cyan mt-1">{data.game.genres}</p>
                    )}
                    {data.game.description && (
                      <p className="text-sm text-slate-300 mt-2 line-clamp-2">
                        {data.game.description}
                      </p>
                    )}
                    <p className="text-[11px] text-slate-500 font-mono mt-2 truncate">
                      {data.game.abs_path}
                    </p>
                  </div>

                  <div className="flex flex-wrap items-center gap-2 mt-4">
                    {data.game.game_type !== 'external' && (
                      <>
                        <a
                          href={api.gameDownloadUrl(data.game.id)}
                          className="inline-flex items-center gap-2 px-4 py-2 rounded-lg bg-gradient-to-r from-jf-cyan to-jf-purple text-white text-sm font-semibold hover:opacity-90 transition shadow-lg shadow-jf-cyan/20"
                        >
                          <Download className="w-4 h-4" />
                          {data.game.entry_type === 'dir' ? 'Descargar todo (.ZIP)' : 'Descargar archivo'}
                        </a>

                        <button
                          onClick={handleRemoteInstall}
                          disabled={queuingInstall}
                          className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg bg-cyan-600/20 hover:bg-cyan-600/30 border border-cyan-500/30 text-xs font-medium text-cyan-300 transition"
                          title="Enviar orden de instalación remota a tu PC o Bazzite con GameFin Duo abierto"
                        >
                          <Smartphone className="w-3.5 h-3.5" />
                          {queuingInstall ? 'Encolando...' : 'Instalar en PC / Bazzite'}
                        </button>

                        <button
                          onClick={handleVerifySha256}
                          disabled={verifyingSha}
                          className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg bg-jf-card hover:bg-jf-border border border-jf-border text-xs font-medium text-slate-200 transition"
                          title="Verificar integridad SHA-256 de este respaldo en el disco externo"
                        >
                          <ShieldCheck className="w-3.5 h-3.5 text-emerald-400" />
                          {verifyingSha ? 'Verificando...' : 'Verificar SHA-256'}
                        </button>

                        <button
                          onClick={() => copyCommand(installCmd, 'install')}
                          className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg bg-jf-card hover:bg-jf-border border border-jf-border text-xs font-medium text-slate-200 transition"
                          title="Copiar comando para el cliente instalador automático"
                        >
                          {copiedCmd === 'install' ? (
                            <Check className="w-3.5 h-3.5 text-emerald-400" />
                          ) : (
                            <Terminal className="w-3.5 h-3.5 text-jf-cyan" />
                          )}
                          {copiedCmd === 'install' ? 'Comando copiado' : 'Instalar (CLI)'}
                        </button>
                      </>
                    )}

                    <button
                      onClick={() => copyCommand(playCmd, 'play')}
                      className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg bg-emerald-600/20 hover:bg-emerald-600/30 border border-emerald-500/30 text-xs font-medium text-emerald-300 transition"
                      title="Copiar comando para jugar con Cloud Sync automático (save-pull -> jugar -> save-push)"
                    >
                      {copiedCmd === 'play' ? (
                        <Check className="w-3.5 h-3.5 text-emerald-400" />
                      ) : (
                        <Play className="w-3.5 h-3.5 text-emerald-400" />
                      )}
                      {copiedCmd === 'play' ? 'Comando copiado' : 'Jugar (Cloud Sync)'}
                    </button>

                    <select
                      value={data.game.collection_tag || ''}
                      onChange={handleCollectionChange}
                      className="px-2.5 py-2 rounded-lg bg-jf-card border border-jf-border text-xs font-medium text-slate-200 focus:outline-none focus:border-jf-cyan"
                      title="Asignar a colección"
                    >
                      <option value="">Colección: Ninguna</option>
                      <option value="playing">🎮 Jugando</option>
                      <option value="completed">✅ Terminado</option>
                      <option value="backlog">📌 Pendiente</option>
                      <option value="retro">👾 Retro</option>
                    </select>

                    <button
                      onClick={handleToggleFavorite}
                      className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg bg-jf-card hover:bg-jf-border border border-jf-border text-xs font-medium text-slate-200 transition"
                    >
                      <Heart
                        className={`w-3.5 h-3.5 ${
                          data.game.favorite ? 'fill-rose-500 text-rose-500' : 'text-slate-400'
                        }`}
                      />
                      {data.game.favorite ? 'Favorito' : 'Me gusta'}
                    </button>

                    {isAdmin && (
                      <button
                        onClick={async () => {
                          const nextHidden = !data.game.is_hidden;
                          await api.updateGame(gameId, { is_hidden: nextHidden });
                          await load();
                          onUpdated();
                        }}
                        title={
                          data.game.is_hidden
                            ? 'Este juego está oculto a otros perfiles. Clic para hacerlo visible a todos.'
                            : 'Ocultar este juego a otros perfiles (solo vos como Admin podrás verlo)'
                        }
                        className={`inline-flex items-center gap-1.5 px-3 py-2 rounded-lg border text-xs font-medium transition ${
                          data.game.is_hidden
                            ? 'bg-rose-600/25 hover:bg-rose-600/35 border-rose-500/50 text-rose-200'
                            : 'bg-jf-card hover:bg-jf-border border-jf-border text-slate-300'
                        }`}
                      >
                        {data.game.is_hidden ? (
                          <Eye className="w-3.5 h-3.5 text-rose-300" />
                        ) : (
                          <EyeOff className="w-3.5 h-3.5 text-slate-400" />
                        )}
                        {data.game.is_hidden ? 'Oculto (Solo Admin)' : 'Ocultar'}
                      </button>
                    )}

                    {data.game.game_type === 'external' && (
                      <button
                        onClick={async () => {
                          if (!window.confirm(`¿Quitar "${data.game.title}" del catálogo?`)) return;
                          await api.deleteGame(data.game.id);
                          onUpdated();
                          onClose();
                        }}
                        className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg bg-red-600/20 hover:bg-red-600/30 text-xs font-medium text-red-300 transition"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                        Quitar
                      </button>
                    )}
                  </div>
                </div>
              </div>
            </div>

            {/* Tabs */}
            <div className="px-6 border-b border-jf-border flex gap-6 bg-jf-bg/40">
              <button
                onClick={() => setTab('files')}
                className={`py-3 text-sm font-medium border-b-2 transition flex items-center gap-2 ${
                  tab === 'files'
                    ? 'border-jf-cyan text-white'
                    : 'border-transparent text-slate-400 hover:text-slate-200'
                }`}
              >
                <FolderOpen className="w-4 h-4" />
                Archivos & DLCs ({data.files.length})
              </button>
              <button
                onClick={() => setTab('saves')}
                className={`py-3 text-sm font-medium border-b-2 transition flex items-center gap-2 ${
                  tab === 'saves'
                    ? 'border-emerald-400 text-white'
                    : 'border-transparent text-slate-400 hover:text-slate-200'
                }`}
              >
                <Save className="w-4 h-4" />
                Partidas Guardadas ({data.saves.length})
              </button>
              <button
                onClick={() => setTab('edit')}
                className={`py-3 text-sm font-medium border-b-2 transition flex items-center gap-2 ${
                  tab === 'edit'
                    ? 'border-jf-purple text-white'
                    : 'border-transparent text-slate-400 hover:text-slate-200'
                }`}
              >
                <Edit3 className="w-4 h-4" />
                Editar Metadatos
              </button>
            </div>

            {/* Tab Content */}
            <div className="p-6 overflow-y-auto flex-1 space-y-4">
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

              {/* FILES TAB */}
              {tab === 'files' && (
                <div className="space-y-3">
                  {data.game.notes && (
                    <div className="p-3.5 rounded-xl bg-jf-card/80 border border-jf-border text-sm text-slate-300">
                      <span className="text-xs font-semibold uppercase text-jf-cyan block mb-1">
                        Notas de instalación
                      </span>
                      {data.game.notes}
                    </div>
                  )}

                  {data.files.length === 0 ? (
                    <p className="text-sm text-slate-500">No se indexaron archivos en esta carpeta.</p>
                  ) : (
                    <div className="divide-y divide-jf-border/60 rounded-xl border border-jf-border overflow-hidden bg-jf-card/40">
                      {data.files.map((f) => {
                        const roleInfo = ROLE_LABELS[f.role] || ROLE_LABELS.other;
                        return (
                          <div
                            key={f.id}
                            className="flex items-center justify-between gap-3 px-4 py-2.5 hover:bg-jf-card/80 transition"
                          >
                            <div className="min-w-0 flex items-center gap-3">
                              {f.role === 'dlc' || f.role === 'patch' ? (
                                <Layers className="w-4 h-4 text-fuchsia-400 shrink-0" />
                              ) : (
                                <FileArchive className="w-4 h-4 text-slate-400 shrink-0" />
                              )}
                              <div className="min-w-0">
                                <p className="text-sm text-slate-100 truncate">{f.file_name}</p>
                                <p className="text-[11px] text-slate-500 font-mono truncate">
                                  {f.rel_path}
                                </p>
                              </div>
                            </div>
                            <div className="flex items-center gap-3 shrink-0">
                              <span
                                className={`text-[10px] font-semibold uppercase px-2 py-0.5 rounded ${roleInfo.cls}`}
                              >
                                {roleInfo.label}
                              </span>
                              <span className="text-xs text-slate-400 w-20 text-right">
                                {formatBytes(f.size_bytes)}
                              </span>
                              <a
                                href={api.fileDownloadUrl(f.id)}
                                className="p-1.5 rounded-lg bg-jf-bg hover:bg-jf-cyan/20 text-slate-300 hover:text-jf-cyan transition"
                                title="Descargar archivo individual (soporta reanudación)"
                              >
                                <Download className="w-4 h-4" />
                              </a>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              )}

              {/* SAVES TAB */}
              {tab === 'saves' && (
                <div className="space-y-5">
                  {/* Upload form */}
                  <form
                    onSubmit={handleUploadSave}
                    className="p-4 rounded-xl bg-jf-card/70 border border-jf-border space-y-3"
                  >
                    <div className="flex items-center justify-between">
                      <h3 className="text-sm font-semibold text-white flex items-center gap-2">
                        <Upload className="w-4 h-4 text-emerald-400" />
                        Subir nueva copia de partida guardada
                      </h3>
                      <button
                        type="button"
                        onClick={() => copyCommand(pushSaveCmd, 'pushSave')}
                        className="inline-flex items-center gap-1 text-xs text-jf-cyan hover:underline"
                      >
                        {copiedCmd === 'pushSave' ? (
                          <Check className="w-3.5 h-3.5 text-emerald-400" />
                        ) : (
                          <Copy className="w-3.5 h-3.5" />
                        )}
                        {copiedCmd === 'pushSave' ? 'Comando CLI copiado' : 'Copiar comando CLI'}
                      </button>
                    </div>

                    <div className="flex flex-wrap items-center justify-between gap-2">
                      {data.game.save_path_hint ? (
                        <p className="text-xs text-slate-400">
                          Ruta habitual de saves:{' '}
                          <code className="px-1.5 py-0.5 rounded bg-jf-bg text-emerald-300">
                            {data.game.save_path_hint}
                          </code>
                        </p>
                      ) : (
                        <p className="text-xs text-slate-500">Sin ruta de guardado configurada todavía.</p>
                      )}
                      <button
                        type="button"
                        disabled={Boolean(aiBusy)}
                        onClick={async () => {
                          setAiBusy('saves');
                          setError('');
                          setNotice('');
                          try {
                            const res = await api.aiSuggestSaves(gameId);
                            setSaveSuggestions(res.suggestions || []);
                            if (!(res.suggestions || []).length) {
                              setNotice('La IA no encontró rutas específicas para este juego.');
                            }
                          } catch (err) {
                            setError(err.message);
                          } finally {
                            setAiBusy('');
                          }
                        }}
                        className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-fuchsia-600/20 hover:bg-fuchsia-600/30 border border-fuchsia-500/40 text-xs font-medium text-fuchsia-200 transition disabled:opacity-50"
                      >
                        {aiBusy === 'saves' ? 'Consultando IA...' : '🤖 Sugerir ruta de guardado con IA'}
                      </button>
                    </div>

                    {saveSuggestions.length > 0 && (
                      <div className="space-y-1">
                        {saveSuggestions.map((s, idx) => (
                          <button
                            key={idx}
                            type="button"
                            onClick={async () => {
                              await api.updateGame(gameId, { save_path_hint: s.path });
                              setSaveSuggestions([]);
                              setNotice(`✓ Ruta de guardado aplicada: ${s.path}`);
                              await load();
                              onUpdated();
                            }}
                            className="w-full flex items-center justify-between gap-2 px-3 py-1.5 rounded-lg bg-jf-bg hover:bg-jf-border border border-fuchsia-500/30 text-left text-xs transition"
                          >
                            <code className="text-emerald-300 truncate">{s.path}</code>
                            <span className="text-[10px] text-slate-400 shrink-0">
                              {s.platform ? `${s.platform} • ` : ''}{s.note}
                            </span>
                          </button>
                        ))}
                      </div>
                    )}

                    <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                      <input
                        type="text"
                        value={slotName}
                        onChange={(e) => setSlotName(e.target.value)}
                        placeholder="Perfil / Slot (ej: Principal)"
                        className="px-3 py-2 rounded-lg bg-jf-bg border border-jf-border text-sm text-white focus:outline-none focus:border-emerald-400"
                      />
                      <input
                        type="text"
                        value={deviceName}
                        onChange={(e) => setDeviceName(e.target.value)}
                        placeholder="PC / Dispositivo (ej: PC Escritorio)"
                        className="px-3 py-2 rounded-lg bg-jf-bg border border-jf-border text-sm text-white focus:outline-none focus:border-emerald-400"
                      />
                      <input
                        type="text"
                        value={saveNotes}
                        onChange={(e) => setSaveNotes(e.target.value)}
                        placeholder="Nota (ej: Antes del jefe final)"
                        className="px-3 py-2 rounded-lg bg-jf-bg border border-jf-border text-sm text-white focus:outline-none focus:border-emerald-400"
                      />
                    </div>

                    <div className="flex flex-wrap items-center gap-3">
                      <input
                        type="file"
                        required
                        onChange={(e) => setSaveFile(e.target.files?.[0] || null)}
                        className="text-xs text-slate-300 file:mr-3 file:py-1.5 file:px-3 file:rounded-lg file:border-0 file:bg-jf-bg file:text-slate-200 hover:file:bg-jf-border"
                      />
                      <button
                        type="submit"
                        disabled={uploadingSave || !saveFile}
                        className="ml-auto px-4 py-2 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white text-sm font-semibold transition disabled:opacity-50"
                      >
                        {uploadingSave ? 'Subiendo...' : 'Guardar progreso'}
                      </button>
                    </div>
                  </form>

                  {/* Saves history list */}
                  <div className="space-y-2">
                    <h3 className="text-sm font-semibold text-slate-300">
                      Historial de versiones ({data.saves.length})
                    </h3>
                    {data.saves.length === 0 ? (
                      <p className="text-sm text-slate-500">
                        Todavía no hay partidas guardadas para este juego. Subí un archivo `.zip` o
                        usá el cliente CLI con <code className="text-slate-300">save-push</code>.
                      </p>
                    ) : (
                      data.saves.map((s) => (
                        <div
                          key={s.id}
                          className="flex items-center justify-between gap-3 p-3.5 rounded-xl bg-jf-card border border-jf-border"
                        >
                          <div className="min-w-0">
                            <div className="flex flex-wrap items-center gap-2">
                              <span className="font-semibold text-sm text-white">{s.slot_name}</span>
                              <span className="text-[11px] px-2 py-0.5 rounded bg-jf-bg text-emerald-300 border border-emerald-500/20">
                                {s.device_name}
                              </span>
                              {s.drive_file_id ? (
                                <span
                                  className="inline-flex items-center gap-1 text-[11px] px-2 py-0.5 rounded bg-sky-500/15 text-sky-300 border border-sky-500/30"
                                  title="Respaldado en Google Drive y Disco Local (restaura desde Drive por defecto)"
                                >
                                  <Cloud className="w-3 h-3" />
                                  Drive + Local
                                </span>
                              ) : (
                                <span className="text-[11px] px-2 py-0.5 rounded bg-jf-bg text-slate-400">
                                  Solo local
                                </span>
                              )}
                              <span className="text-xs text-slate-400">{formatDate(s.created_at)}</span>
                            </div>
                            <p className="text-xs text-slate-300 mt-1">
                              {s.file_name} • {formatBytes(s.size_bytes)}
                            </p>
                            {s.notes && <p className="text-xs text-slate-400 mt-0.5">{s.notes}</p>}
                          </div>
                          <div className="flex items-center gap-1.5 shrink-0">
                            <a
                              href={api.saveDownloadUrl(s.id)}
                              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-emerald-600/20 hover:bg-emerald-600/30 text-emerald-300 text-xs font-medium transition"
                            >
                              <Download className="w-3.5 h-3.5" />
                              Restaurar
                            </a>
                            <button
                              onClick={() => handleDeleteSave(s.id)}
                              className="p-1.5 rounded-lg bg-jf-bg hover:bg-red-500/20 text-slate-400 hover:text-red-400 transition"
                              title="Eliminar copia"
                            >
                              <Trash2 className="w-4 h-4" />
                            </button>
                          </div>
                        </div>
                      ))
                    )}
                  </div>
                </div>
              )}

              {/* EDIT METADATA TAB */}
              {tab === 'edit' && (
                <div className="space-y-5">
                  {/* SteamGridDB / Steam / RAWG lookup + AI Assistant */}
                  <div className="p-4 rounded-xl bg-jf-card/60 border border-jf-border space-y-3">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <h3 className="text-sm font-semibold text-white">
                        Descargar carátula y metadatos (SteamGridDB / Steam / RAWG)
                      </h3>
                      <div className="flex flex-wrap gap-1.5">
                        <button
                          type="button"
                          disabled={Boolean(aiBusy)}
                          onClick={async () => {
                            setAiBusy('clean');
                            setError('');
                            setNotice('');
                            try {
                              const res = await api.aiCleanName(gameId, true);
                              setNotice(`🤖 Nombre limpiado con IA: "${res.cleaned?.title || res.game?.title}"`);
                              await load();
                              onUpdated();
                            } catch (err) {
                              setError(err.message);
                            } finally {
                              setAiBusy('');
                            }
                          }}
                          className="px-2.5 py-1.5 rounded-lg bg-fuchsia-600/20 hover:bg-fuchsia-600/30 border border-fuchsia-500/40 text-xs font-semibold text-fuchsia-200 transition disabled:opacity-50"
                        >
                          {aiBusy === 'clean' ? 'Limpiando...' : '🤖 Arreglar nombre'}
                        </button>
                        <button
                          type="button"
                          disabled={Boolean(aiBusy)}
                          onClick={async () => {
                            setAiBusy('meta');
                            setError('');
                            setNotice('');
                            try {
                              await api.aiImproveMetadata(gameId);
                              setNotice('✨ Título, carátula, géneros y sinopsis en español mejorados con IA.');
                              await load();
                              onUpdated();
                            } catch (err) {
                              setError(err.message);
                            } finally {
                              setAiBusy('');
                            }
                          }}
                          className="px-2.5 py-1.5 rounded-lg bg-gradient-to-r from-fuchsia-600/80 to-jf-purple/80 hover:opacity-90 text-xs font-semibold text-white transition disabled:opacity-50"
                        >
                          {aiBusy === 'meta' ? 'Mejorando con IA...' : '✨ Mejorar carátula y sinopsis (ES)'}
                        </button>
                      </div>
                    </div>
                    <div className="flex flex-wrap gap-2">
                      <select
                        value={metadataProvider}
                        onChange={(e) => setMetadataProvider(e.target.value)}
                        className="px-3 py-2 rounded-lg bg-jf-bg border border-jf-border text-sm text-white"
                      >
                        <option value="steamgriddb">SteamGridDB (Carátulas HD)</option>
                        <option value="steam">Steam (Tienda)</option>
                        <option value="rawg">RAWG</option>
                      </select>
                      <input
                        type="text"
                        value={rawgQuery}
                        onChange={(e) => setRawgQuery(e.target.value)}
                        placeholder="Buscar título en Steam..."
                        className="flex-1 min-w-[180px] px-3 py-2 rounded-lg bg-jf-bg border border-jf-border text-sm text-white focus:outline-none focus:border-jf-cyan"
                      />
                      <button
                        type="button"
                        onClick={handleSearchRawg}
                        disabled={searchingRawg}
                        className="px-4 py-2 rounded-lg bg-jf-card hover:bg-jf-border border border-jf-border text-sm text-white flex items-center gap-1.5"
                      >
                        <Search className="w-4 h-4 text-jf-cyan" />
                        {searchingRawg ? 'Buscando...' : 'Buscar'}
                      </button>
                    </div>

                    {rawgResults.length > 0 && (
                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 pt-1">
                        {rawgResults.map((r, idx) => (
                          <button
                            key={r.steam_appid || r.rawg_id || idx}
                            type="button"
                            onClick={() => {
                              setForm((prev) => ({
                                ...prev,
                                title: r.title || prev.title,
                                release_year: r.release_year || prev.release_year,
                                genres: r.genres || prev.genres,
                                description: r.description || prev.description,
                                cover_url: r.cover_url || prev.cover_url,
                                backdrop_url: r.backdrop_url || prev.backdrop_url,
                              }));
                              setRawgResults([]);
                              setNotice('Carátula y datos cargados. Pulsá "Guardar cambios".');
                            }}
                            className="flex items-center gap-3 p-2 rounded-lg bg-jf-bg hover:bg-jf-border/60 text-left border border-jf-border transition"
                          >
                            {(r.cover_url || r.header_url) && (
                              <img
                                src={r.cover_url || r.header_url}
                                onError={(e) => {
                                  if (r.header_url && e.currentTarget.src !== r.header_url) {
                                    e.currentTarget.src = r.header_url;
                                  }
                                }}
                                alt=""
                                className="w-11 h-14 rounded object-cover shrink-0 bg-jf-card"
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

                  {/* Manual edit form */}
                  <form onSubmit={handleSaveMeta} className="space-y-3">
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                      <div>
                        <label className="block text-xs text-slate-400 mb-1">Título</label>
                        <input
                          type="text"
                          value={form.title || ''}
                          onChange={(e) => setForm({ ...form, title: e.target.value })}
                          className="w-full px-3 py-2 rounded-lg bg-jf-bg border border-jf-border text-sm text-white"
                        />
                      </div>
                      <div className="grid grid-cols-2 gap-2">
                        <div>
                          <label className="block text-xs text-slate-400 mb-1">Tipo</label>
                          <select
                            value={form.game_type || 'portable'}
                            onChange={(e) => setForm({ ...form, game_type: e.target.value })}
                            className="w-full px-3 py-2 rounded-lg bg-jf-bg border border-jf-border text-sm text-white"
                          >
                            <option value="installer">Instalador</option>
                            <option value="portable">Portable</option>
                            <option value="iso">ISO</option>
                            <option value="rom">ROM</option>
                            <option value="archive">Comprimido</option>
                          </select>
                        </div>
                        <div>
                          <label className="block text-xs text-slate-400 mb-1">Plataforma</label>
                          <input
                            type="text"
                            value={form.platform || ''}
                            onChange={(e) => setForm({ ...form, platform: e.target.value })}
                            className="w-full px-3 py-2 rounded-lg bg-jf-bg border border-jf-border text-sm text-white"
                          />
                        </div>
                      </div>
                    </div>

                    <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                      <div>
                        <label className="block text-xs text-slate-400 mb-1">Año</label>
                        <input
                          type="number"
                          value={form.release_year || ''}
                          onChange={(e) => setForm({ ...form, release_year: e.target.value })}
                          className="w-full px-3 py-2 rounded-lg bg-jf-bg border border-jf-border text-sm text-white"
                        />
                      </div>
                      <div className="sm:col-span-2">
                        <label className="block text-xs text-slate-400 mb-1">Géneros / Etiquetas</label>
                        <input
                          type="text"
                          value={form.genres || ''}
                          onChange={(e) => setForm({ ...form, genres: e.target.value })}
                          placeholder="Ej: Acción, RPG, Aventura, +18"
                          className="w-full px-3 py-2 rounded-lg bg-jf-bg border border-jf-border text-sm text-white"
                        />
                        <div className="mt-2 flex flex-wrap gap-1.5">
                          {GENRE_TAGS.map((t) => {
                            const active = matchesGenreTag(form.genres || '', t.id);
                            return (
                              <button
                                key={t.id}
                                type="button"
                                onClick={() => {
                                  const parts = String(form.genres || '')
                                    .split(',')
                                    .map((s) => s.trim())
                                    .filter(Boolean);
                                  let next;
                                  if (active) {
                                    next = parts.filter((p) => !matchesGenreTag(p, t.id));
                                  } else {
                                    next = [...parts, t.id];
                                  }
                                  setForm({ ...form, genres: next.join(', ') });
                                }}
                                className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[11px] font-medium border transition ${
                                  active
                                    ? t.id === '+18'
                                      ? 'bg-rose-600/30 border-rose-400 text-rose-100'
                                      : 'bg-jf-cyan/25 border-jf-cyan text-white'
                                    : 'bg-jf-card border-jf-border text-slate-300 hover:border-jf-cyan/50'
                                }`}
                              >
                                <span>{t.icon}</span>
                                <span>{t.label}</span>
                              </button>
                            );
                          })}
                        </div>
                      </div>
                    </div>

                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                      <div>
                        <label className="block text-xs text-slate-400 mb-1">URL de carátula</label>
                        <input
                          type="text"
                          value={form.cover_url || ''}
                          onChange={(e) => setForm({ ...form, cover_url: e.target.value })}
                          placeholder="https://... o subí una imagen"
                          className="w-full px-3 py-2 rounded-lg bg-jf-bg border border-jf-border text-sm text-white"
                        />
                      </div>
                      <div>
                        <label className="block text-xs text-slate-400 mb-1">
                          Subir imagen de carátula
                        </label>
                        <label className="flex items-center justify-center gap-2 px-3 py-2 rounded-lg bg-jf-card border border-dashed border-jf-border hover:border-jf-cyan cursor-pointer text-xs text-slate-300">
                          <ImageIcon className="w-4 h-4 text-jf-cyan" />
                          Elegir archivo (.jpg / .png / .webp)
                          <input
                            type="file"
                            accept="image/*"
                            onChange={handleUploadCover}
                            className="hidden"
                          />
                        </label>
                      </div>
                    </div>

                    <div>
                      <div className="flex items-center justify-between mb-1">
                        <label className="block text-xs text-slate-400">
                          Ruta típica de partidas guardadas (para sincronización rápida)
                        </label>
                        <button
                          type="button"
                          disabled={detectingSaves}
                          onClick={async () => {
                            setDetectingSaves(true);
                            try {
                              const res = await api.detectSavePath(gameId);
                              setSaveSuggestions(res.suggestions || []);
                            } finally {
                              setDetectingSaves(false);
                            }
                          }}
                          className="text-[11px] font-semibold text-jf-cyan hover:underline"
                        >
                          {detectingSaves ? 'Detectando...' : '✨ Detectar ruta automáticamente'}
                        </button>
                      </div>
                      <input
                        type="text"
                        value={form.save_path_hint || ''}
                        onChange={(e) => setForm({ ...form, save_path_hint: e.target.value })}
                        placeholder="Ej: %APPDATA%/MiJuego  ó  %GAME_DIR%/saves"
                        className="w-full px-3 py-2 rounded-lg bg-jf-bg border border-jf-border text-sm text-white font-mono"
                      />
                      {saveSuggestions.length > 0 && (
                        <div className="mt-2 space-y-1">
                          {saveSuggestions.map((s, idx) => (
                            <button
                              key={idx}
                              type="button"
                              onClick={() => {
                                setForm((prev) => ({ ...prev, save_path_hint: s.path }));
                                setSaveSuggestions([]);
                                setNotice('Ruta de saves aplicada. Pulsá "Guardar cambios".');
                              }}
                              className="w-full flex items-center justify-between gap-2 px-3 py-1.5 rounded-lg bg-jf-card hover:bg-jf-border border border-jf-border text-left text-xs transition"
                            >
                              <code className="text-emerald-300 truncate">{s.path}</code>
                              <span className="text-[10px] text-slate-400 shrink-0">{s.note}</span>
                            </button>
                          ))}
                        </div>
                      )}
                      <p className="text-[11px] text-slate-500 mt-1">
                        Variables soportadas automáticamente:{' '}
                        <code className="text-slate-300">%APPDATA%</code>,{' '}
                        <code className="text-slate-300">%LOCALAPPDATA%</code>,{' '}
                        <code className="text-slate-300">%USERPROFILE%</code>,{' '}
                        <code className="text-slate-300">%DOCUMENTS%</code>,{' '}
                        <code className="text-slate-300">%GAME_DIR%</code>,{' '}
                        <code className="text-slate-300">~</code>
                      </p>
                    </div>

                    <div>
                      <label className="block text-xs text-slate-400 mb-1">Descripción</label>
                      <textarea
                        rows={2}
                        value={form.description || ''}
                        onChange={(e) => setForm({ ...form, description: e.target.value })}
                        className="w-full px-3 py-2 rounded-lg bg-jf-bg border border-jf-border text-sm text-white"
                      />
                    </div>

                    <div>
                      <label className="block text-xs text-slate-400 mb-1">
                        Notas de instalación / serial / instrucciones de DLC
                      </label>
                      <textarea
                        rows={2}
                        value={form.notes || ''}
                        onChange={(e) => setForm({ ...form, notes: e.target.value })}
                        placeholder="Ej: Instalar primero el juego base y luego copiar el contenido de la carpeta DLC..."
                        className="w-full px-3 py-2 rounded-lg bg-jf-bg border border-jf-border text-sm text-white"
                      />
                    </div>

                    <button
                      type="submit"
                      disabled={savingMeta}
                      className="px-5 py-2 rounded-lg bg-gradient-to-r from-jf-cyan to-jf-purple text-white text-sm font-semibold hover:opacity-90 transition disabled:opacity-50"
                    >
                      {savingMeta ? 'Guardando...' : 'Guardar cambios'}
                    </button>
                  </form>
                </div>
              )}
            </div>
          </>
        )}
      </div>
    </div>
  );
}
