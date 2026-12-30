import { FolderPlus, Gamepad2, Menu, PlusCircle, Search, Upload, X } from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import { api, getStoredUser, matchesGenreTag, setStoredUser } from './api.js';
import AddExternalGameModal from './components/AddExternalGameModal.jsx';
import GameCard from './components/GameCard.jsx';
import GameDetailModal from './components/GameDetailModal.jsx';
import LibraryModal from './components/LibraryModal.jsx';
import ProfileModal from './components/ProfileModal.jsx';
import SavesView from './components/SavesView.jsx';
import MobileDuoModal from './components/MobileDuoModal.jsx';
import SettingsModal from './components/SettingsModal.jsx';
import Sidebar from './components/Sidebar.jsx';
import UploadGameModal from './components/UploadGameModal.jsx';

function readInitialUser() {
  try {
    const hash = window.location.hash || '';
    if (hash.startsWith('#gf_profile=')) {
      const b64 = decodeURIComponent(hash.slice('#gf_profile='.length));
      const parsed = JSON.parse(decodeURIComponent(escape(atob(b64))));
      if (parsed && parsed.id && parsed.name) {
        setStoredUser(parsed);
        window.history.replaceState(null, '', window.location.pathname + window.location.search);
        return parsed;
      }
    }
  } catch {}
  return getStoredUser();
}

export default function App() {
  const [serverName, setServerName] = useState('GameFin');
  const [activeUser, setActiveUser] = useState(() => readInitialUser());
  const [forceProfileSelect, setForceProfileSelect] = useState(false);
  const [libraries, setLibraries] = useState([]);
  const [stats, setStats] = useState(null);
  const [systemStatus, setSystemStatus] = useState(null);
  const [games, setGames] = useState([]);
  const [loading, setLoading] = useState(true);
  const [scanning, setScanning] = useState(false);

  // Navigation & filters
  const [activeView, setActiveView] = useState('all'); // 'all' | 'favorites' | 'saves' | 'hidden'
  const [selectedLibraryId, setSelectedLibraryId] = useState(null);
  const [selectedTag, setSelectedTag] = useState('');
  const [search, setSearch] = useState('');
  const [gameType, setGameType] = useState('');
  const [platformFilter, setPlatformFilter] = useState('');
  const [sourceFilter, setSourceFilter] = useState(''); // '' | 'usb' | 'gdrive' | 'external'
  const [collectionFilter, setCollectionFilter] = useState('');
  const [sort, setSort] = useState('title');

  // Modals & mobile drawer
  const [mobileSidebarOpen, setMobileSidebarOpen] = useState(false);
  const [selectedGameId, setSelectedGameId] = useState(null);
  const [showLibraryModal, setShowLibraryModal] = useState(false);
  const [showExternalModal, setShowExternalModal] = useState(false);
  const [showProfileModal, setShowProfileModal] = useState(false);
  const [showUploadModal, setShowUploadModal] = useState(false);
  const [showSettingsModal, setShowSettingsModal] = useState(false);
  const [showMobileDuo, setShowMobileDuo] = useState(
    () => new URLSearchParams(window.location.search).get('duo') === '1'
  );

  const loadMeta = useCallback(async () => {
    const [libRes, statsRes, settingsRes, sysRes, usersRes] = await Promise.all([
      api.getLibraries(),
      api.getStats(),
      api.getSettings(),
      api.getSystemStatus().catch(() => null),
      api.getUsers().catch(() => ({ users: [] })),
    ]);
    setLibraries(libRes.libraries || []);
    setStats(statsRes);
    setServerName(settingsRes.server_name || 'GameFin');
    if (sysRes) setSystemStatus(sysRes);
    const allUsers = usersRes?.users || [];
    if (allUsers.length > 0) {
      const cur = getStoredUser();
      const valid = cur && allUsers.find((u) => Number(u.id) === Number(cur.id));
      if (!valid) {
        setStoredUser(null);
        setActiveUser(null);
        setForceProfileSelect(true);
        setShowProfileModal(true);
      } else if (Boolean(valid.is_admin) !== Boolean(cur.is_admin)) {
        setStoredUser(valid);
        setActiveUser(valid);
      }
    }
  }, [activeUser?.id]);

  const loadGames = useCallback(async () => {
    if (activeView === 'saves') return;
    setLoading(true);
    try {
      const res = await api.getGames({
        q: search,
        library_id: selectedLibraryId || undefined,
        game_type: gameType || undefined,
        favorite: activeView === 'favorites' ? '1' : undefined,
        sort,
      });
      setGames(res.games || []);
    } finally {
      setLoading(false);
    }
  }, [activeView, search, selectedLibraryId, gameType, sort, activeUser]);

  useEffect(() => {
    loadMeta();
    const interval = setInterval(() => {
      api.getSystemStatus().then(setSystemStatus).catch(() => {});
    }, 30000);
    return () => clearInterval(interval);
  }, [loadMeta]);

  useEffect(() => {
    const timer = setTimeout(() => {
      loadGames();
    }, 150);
    return () => clearTimeout(timer);
  }, [loadGames]);

  function handleSelectUser(user) {
    setStoredUser(user);
    setActiveUser(user);
    if (user) setForceProfileSelect(false);
  }

  async function handleScanAll() {
    setScanning(true);
    try {
      await api.scanAllLibraries();
      await loadMeta();
      await loadGames();
    } finally {
      setScanning(false);
    }
  }

  async function handleToggleFavorite(game) {
    await api.updateGame(game.id, { favorite: !game.favorite });
    await loadGames();
  }

  async function handleRenameLibrary(lib) {
    const next = window.prompt('Nuevo nombre para esta biblioteca:', lib.name);
    if (!next || !next.trim() || next.trim() === lib.name) return;
    try {
      await api.renameLibrary(lib.id, next.trim());
      await loadMeta();
      await loadGames();
    } catch (err) {
      window.alert(err.message);
    }
  }

  const isAdmin = !activeUser || Boolean(activeUser.is_admin);
  const currentLibrary = libraries.find((l) => l.id === selectedLibraryId);
  const hiddenCount = games.filter((g) => g.is_hidden).length;
  const availablePlatforms = Array.from(
    new Set(games.map((g) => String(g.platform || '').trim()).filter(Boolean))
  ).sort((a, b) => a.localeCompare(b));

  const continuePlaying = games
    .filter((g) => !g.is_hidden && (g.last_played_at || (g.playtime_seconds || 0) > 0 || g.collection_tag === 'playing'))
    .sort((a, b) => String(b.last_played_at || '').localeCompare(String(a.last_played_at || '')))
    .slice(0, 6);

  const visibleGames = games.filter((g) => {
    if (activeView === 'hidden') {
      if (!g.is_hidden) return false;
    }
    if (selectedTag && !matchesGenreTag(g.genres, selectedTag)) {
      return false;
    }
    if (platformFilter && String(g.platform || '').trim() !== platformFilter) {
      return false;
    }
    if (sourceFilter) {
      const isDrv = String(g.abs_path || '').startsWith('gdrive://');
      const isExt = g.game_type === 'external';
      if (sourceFilter === 'gdrive' && !isDrv) return false;
      if (sourceFilter === 'external' && !isExt) return false;
      if (sourceFilter === 'usb' && (isDrv || isExt)) return false;
    }
    if (!collectionFilter) return true;
    if (collectionFilter === 'recent') {
      return Boolean(g.last_played_at || (g.playtime_seconds || 0) > 0 || g.collection_tag === 'playing');
    }
    return g.collection_tag === collectionFilter;
  });

  const hasActiveFilters = Boolean(
    search || gameType || platformFilter || sourceFilter || collectionFilter || selectedTag
  );

  function clearAllFilters() {
    setSearch('');
    setGameType('');
    setPlatformFilter('');
    setSourceFilter('');
    setCollectionFilter('');
    setSelectedTag('');
  }

  return (
    <div className="min-h-screen flex bg-jf-bg text-slate-100">
      <Sidebar
        serverName={serverName}
        activeUser={activeUser}
        libraries={libraries}
        stats={stats}
        systemStatus={systemStatus}
        activeView={activeView}
        selectedLibraryId={selectedLibraryId}
        selectedTag={selectedTag}
        hiddenCount={hiddenCount}
        scanning={scanning}
        mobileOpen={mobileSidebarOpen}
        onCloseMobile={() => setMobileSidebarOpen(false)}
        onSelectView={(v) => { setActiveView(v); setMobileSidebarOpen(false); }}
        onSelectLibrary={(id) => { setSelectedLibraryId(id); setMobileSidebarOpen(false); }}
        onSelectTag={(t) => { setSelectedTag(t); setMobileSidebarOpen(false); }}
        onRenameLibrary={handleRenameLibrary}
        onOpenLibraryModal={() => { setShowLibraryModal(true); setMobileSidebarOpen(false); }}
        onOpenProfileModal={() => { setShowProfileModal(true); setMobileSidebarOpen(false); }}
        onOpenSettings={() => { setShowSettingsModal(true); setMobileSidebarOpen(false); }}
        onScanAll={() => { setMobileSidebarOpen(false); handleScanAll(); }}
      />

      <main className="flex-1 min-w-0 flex flex-col">
        {/* Top bar */}
        <header className="sticky top-0 z-20 px-3 sm:px-6 py-2.5 sm:py-3.5 bg-jf-bg/90 backdrop-blur-md border-b border-jf-border flex flex-wrap items-center gap-2 sm:gap-2.5">
          <button
            onClick={() => setMobileSidebarOpen(true)}
            className="md:hidden p-2 rounded-xl bg-jf-surface border border-jf-border text-slate-200 hover:bg-jf-card shrink-0"
            title="Abrir menú"
            aria-label="Abrir menú"
          >
            <Menu className="w-5 h-5" />
          </button>

          {activeView !== 'saves' ? (
            <>
              <div className="relative flex-1 min-w-[140px] max-w-sm">
                <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
                <input
                  type="text"
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  placeholder="Buscar juego..."
                  className="w-full pl-9 pr-3 py-2 rounded-xl bg-jf-surface border border-jf-border text-sm text-white placeholder:text-slate-500 focus:outline-none focus:border-jf-cyan"
                />
              </div>

              <button
                onClick={() => setShowMobileDuo(true)}
                className="inline-flex items-center gap-1.5 px-2.5 sm:px-3 py-2 rounded-xl bg-gradient-to-r from-jf-cyan/20 to-purple-500/20 hover:from-jf-cyan/30 hover:to-purple-500/30 border border-jf-cyan/40 text-xs sm:text-sm font-semibold text-jf-cyan transition shrink-0"
                title="Modo Consola Móvil para jugar tus juegos de PC por Moonlight"
              >
                📱 <span className="hidden sm:inline">Duo Móvil</span><span className="sm:hidden">Duo</span>
              </button>

              <div className="flex items-center gap-2 overflow-x-auto w-full sm:w-auto sm:contents pb-0.5 sm:pb-0">
                <select
                  value={sourceFilter}
                  onChange={(e) => setSourceFilter(e.target.value)}
                  className="px-2.5 py-1.5 sm:py-2 rounded-xl bg-jf-surface border border-jf-border text-xs sm:text-sm text-slate-200 focus:outline-none focus:border-jf-cyan shrink-0"
                  title="Filtrar por origen"
                >
                  <option value="">Todos los orígenes</option>
                  <option value="usb">💾 Disco USB</option>
                  <option value="gdrive">☁️ Google Drive</option>
                  <option value="external">🔗 Externos</option>
                </select>

                {availablePlatforms.length > 1 && (
                  <select
                    value={platformFilter}
                    onChange={(e) => setPlatformFilter(e.target.value)}
                    className="px-2.5 py-1.5 sm:py-2 rounded-xl bg-jf-surface border border-jf-border text-xs sm:text-sm text-slate-200 focus:outline-none focus:border-jf-cyan shrink-0"
                    title="Filtrar por plataforma"
                  >
                    <option value="">Todas las plataformas</option>
                    {availablePlatforms.map((p) => (
                      <option key={p} value={p}>{p}</option>
                    ))}
                  </select>
                )}

                <select
                  value={gameType}
                  onChange={(e) => setGameType(e.target.value)}
                  className="px-2.5 py-1.5 sm:py-2 rounded-xl bg-jf-surface border border-jf-border text-xs sm:text-sm text-slate-200 focus:outline-none focus:border-jf-cyan shrink-0"
                >
                  <option value="">Todos los tipos</option>
                  <option value="installer">Instaladores</option>
                  <option value="portable">Portables</option>
                  <option value="iso">Imágenes ISO</option>
                  <option value="rom">ROMs</option>
                  <option value="archive">Comprimidos</option>
                  <option value="external">Externos (Solo Saves)</option>
                </select>

                <select
                  value={collectionFilter}
                  onChange={(e) => setCollectionFilter(e.target.value)}
                  className="px-2.5 py-1.5 sm:py-2 rounded-xl bg-jf-surface border border-jf-border text-xs sm:text-sm text-slate-200 focus:outline-none focus:border-jf-cyan shrink-0"
                >
                  <option value="">Todas las colecciones</option>
                  <option value="recent">▶ Seguir Jugando</option>
                  <option value="playing">🎮 Jugando</option>
                  <option value="completed">✅ Terminados</option>
                  <option value="backlog">📌 Pendientes</option>
                  <option value="retro">👾 Retro</option>
                </select>

                <select
                  value={sort}
                  onChange={(e) => setSort(e.target.value)}
                  className="px-2.5 py-1.5 sm:py-2 rounded-xl bg-jf-surface border border-jf-border text-xs sm:text-sm text-slate-200 focus:outline-none focus:border-jf-cyan shrink-0"
                >
                  <option value="title">Ordenar: A-Z</option>
                  <option value="recent">Más recientes</option>
                  <option value="size">Mayor tamaño</option>
                </select>

                {hasActiveFilters && (
                  <button
                    onClick={clearAllFilters}
                    className="inline-flex items-center gap-1 px-2.5 py-1.5 sm:py-2 rounded-xl bg-rose-500/15 hover:bg-rose-500/25 border border-rose-500/30 text-xs font-medium text-rose-200 transition shrink-0"
                    title="Limpiar todos los filtros activos"
                  >
                    <X className="w-3.5 h-3.5" />
                    Limpiar
                  </button>
                )}
              </div>
            </>
          ) : (
            <div className="flex-1 text-xs sm:text-sm text-slate-400 truncate">
              Copias de seguridad
              {activeUser ? ` — ${activeUser.name}` : ''}
            </div>
          )}

          <div className="hidden sm:flex ml-auto items-center gap-2">
            <button
              onClick={() => setShowExternalModal(true)}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-jf-card hover:bg-jf-border border border-jf-border text-sm font-medium text-cyan-300 transition"
              title="Agregar un juego que NO está en el disco del servidor para guardar sus partidas"
            >
              <PlusCircle className="w-4 h-4" />
              <span className="hidden md:inline">Juego Externo</span>
            </button>
            {(!activeUser || activeUser.is_admin) && libraries.some((l) => l.kind !== 'external') && (
              <button
                onClick={() => setShowUploadModal(true)}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-jf-card hover:bg-jf-border border border-jf-border text-sm font-medium text-slate-100 transition"
                title="Subir juego, portable, DLC o ROM directo al disco externo por red local"
              >
                <Upload className="w-4 h-4 text-emerald-400" />
                <span className="hidden sm:inline">Subir Juego/DLC</span>
              </button>
            )}
            {(!activeUser || activeUser.is_admin) && (
              <button
                onClick={() => setShowLibraryModal(true)}
                className="inline-flex items-center gap-2 px-3.5 py-2 rounded-xl bg-gradient-to-r from-jf-cyan to-jf-purple text-white text-sm font-semibold hover:opacity-90 transition shadow-md shadow-jf-cyan/15"
              >
                <FolderPlus className="w-4 h-4" />
                <span className="hidden sm:inline">Bibliotecas</span>
              </button>
            )}
          </div>
        </header>

        {/* Main content */}
        <div className="p-3 sm:p-6 flex-1">
          {activeView === 'saves' ? (
            <SavesView
              key={activeUser?.id || 'none'}
              onOpenGame={(id) => setSelectedGameId(id)}
              onChanged={loadMeta}
            />
          ) : (
            <>
              {!loading && activeView === 'all' && !search && !collectionFilter && continuePlaying.length > 0 && (
                <div className="mb-6 sm:mb-7">
                  <h3 className="text-xs sm:text-sm font-semibold uppercase tracking-wider text-jf-cyan mb-2.5 sm:mb-3">
                    ▶ Seguir Jugando
                  </h3>
                  <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-6 gap-3 sm:gap-4">
                    {continuePlaying.map((g) => (
                      <GameCard
                        key={`cont-${g.id}`}
                        game={g}
                        onClick={() => setSelectedGameId(g.id)}
                        onToggleFavorite={handleToggleFavorite}
                      />
                    ))}
                  </div>
                </div>
              )}

              <div className="mb-4 sm:mb-5 flex items-baseline justify-between gap-2">
                <div className="min-w-0">
                  <h2 className="text-lg sm:text-xl font-bold text-white truncate">
                    {activeView === 'favorites'
                      ? 'Juegos Favoritos'
                      : activeView === 'hidden'
                      ? '🙈 Juegos Ocultos (Solo Administrador)'
                      : selectedTag
                      ? `Etiqueta: ${selectedTag}`
                      : currentLibrary
                      ? currentLibrary.name
                      : 'Biblioteca de Juegos'}
                  </h2>
                  {currentLibrary && (
                    <p className="text-xs text-slate-400 font-mono mt-0.5 truncate">{currentLibrary.path}</p>
                  )}
                </div>
                <span className="text-xs text-slate-400 shrink-0">{visibleGames.length} elementos</span>
              </div>

              {loading ? (
                <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 xl:grid-cols-6 gap-3 sm:gap-4">
                  {Array.from({ length: 6 }).map((_, i) => (
                    <div
                      key={i}
                      className="aspect-[3/4] rounded-xl bg-jf-card/60 animate-pulse border border-jf-border"
                    />
                  ))}
                </div>
              ) : visibleGames.length === 0 ? (
                <div className="my-12 p-10 rounded-2xl border border-dashed border-jf-border bg-jf-surface/50 text-center max-w-lg mx-auto space-y-4">
                  <div className="w-16 h-16 rounded-2xl bg-gradient-to-br from-jf-cyan/20 to-jf-purple/20 border border-jf-border flex items-center justify-center mx-auto">
                    <Gamepad2 className="w-8 h-8 text-jf-cyan" />
                  </div>
                  <div>
                    <h3 className="text-lg font-semibold text-white">
                      {libraries.length === 0
                        ? '¡Bienvenido a GameFin!'
                        : 'No se encontraron juegos'}
                    </h3>
                    <p className="text-sm text-slate-400 mt-1">
                      {libraries.length === 0
                        ? 'Agregá la carpeta de tu disco donde guardás tus juegos (instaladores, portables, ISOs, DLCs o ROMs) para empezar.'
                        : 'Probá limpiando los filtros o re-escaneando tus bibliotecas.'}
                    </p>
                  </div>
                  {libraries.length === 0 && (
                    <button
                      onClick={() => setShowLibraryModal(true)}
                      className="inline-flex items-center gap-2 px-5 py-2.5 rounded-xl bg-gradient-to-r from-jf-cyan to-jf-purple text-white text-sm font-semibold hover:opacity-90 transition"
                    >
                      <FolderPlus className="w-4 h-4" />
                      Agregar primera biblioteca
                    </button>
                  )}
                </div>
              ) : (
                <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 xl:grid-cols-6 gap-3 sm:gap-4">
                  {visibleGames.map((g) => (
                    <GameCard
                      key={g.id}
                      game={g}
                      onClick={() => setSelectedGameId(g.id)}
                      onToggleFavorite={handleToggleFavorite}
                    />
                  ))}
                </div>
              )}
            </>
          )}
        </div>
      </main>

      {selectedGameId && (
        <GameDetailModal
          gameId={selectedGameId}
          isAdmin={isAdmin}
          onClose={() => setSelectedGameId(null)}
          onUpdated={() => {
            loadMeta();
            loadGames();
          }}
        />
      )}

      {showLibraryModal && (
        <LibraryModal
          libraries={libraries}
          onClose={() => setShowLibraryModal(false)}
          onChanged={() => {
            loadMeta();
            loadGames();
          }}
        />
      )}

      {showExternalModal && (
        <AddExternalGameModal
          onClose={() => setShowExternalModal(false)}
          onCreated={(game) => {
            loadMeta();
            loadGames();
            if (game?.id) setSelectedGameId(game.id);
          }}
        />
      )}

      {showProfileModal && (
        <ProfileModal
          activeUser={activeUser}
          forceSelect={forceProfileSelect}
          onSelectUser={handleSelectUser}
          onClose={() => { if (!forceProfileSelect) setShowProfileModal(false); }}
        />
      )}

      {showUploadModal && (
        <UploadGameModal
          libraries={libraries}
          onClose={() => setShowUploadModal(false)}
          onUploaded={() => {
            loadMeta();
            loadGames();
          }}
        />
      )}

      {showSettingsModal && (
        <SettingsModal
          onClose={() => setShowSettingsModal(false)}
          onSaved={(newName) => {
            setServerName(newName);
            loadMeta();
            loadGames();
          }}
        />
      )}

      {showMobileDuo && (
        <MobileDuoModal
          games={games}
          onClose={() => setShowMobileDuo(false)}
        />
      )}
    </div>
  );
}
