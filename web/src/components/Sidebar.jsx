import {
  BatteryCharging,
  Cloud,
  EyeOff,
  FolderPlus,
  Gamepad2,
  HardDrive,
  Heart,
  Library,
  Pencil,
  RefreshCw,
  Save,
  Settings,
  Tag,
  User,
  X,
} from 'lucide-react';
import { GENRE_TAGS, formatBytes } from '../api.js';

export default function Sidebar({
  serverName,
  activeUser,
  libraries,
  stats,
  systemStatus,
  activeView,
  selectedLibraryId,
  selectedTag,
  hiddenCount = 0,
  scanning,
  mobileOpen = false,
  onCloseMobile,
  onSelectView,
  onSelectLibrary,
  onSelectTag,
  onRenameLibrary,
  onOpenLibraryModal,
  onOpenProfileModal,
  onOpenSettings,
  onScanAll,
}) {
  const isAdmin = !activeUser || Boolean(activeUser.is_admin);
  const primaryDisk = systemStatus?.disks?.find((d) => d.online && d.total_bytes > 0) || systemStatus?.data_disk;
  const battery = systemStatus?.battery;

  return (
    <>
      {mobileOpen && (
        <div
          className="fixed inset-0 z-30 bg-black/60 backdrop-blur-xs md:hidden"
          onClick={onCloseMobile}
        />
      )}
      <aside
        className={`fixed inset-y-0 left-0 z-40 w-64 shrink-0 border-r border-jf-border bg-jf-surface/95 flex flex-col h-[100dvh] transition-transform duration-200 md:sticky md:top-0 md:translate-x-0 ${
          mobileOpen ? 'translate-x-0' : '-translate-x-full'
        }`}
      >
        {/* Brand + Profile Switcher */}
        <div className="px-4 py-3.5 border-b border-jf-border flex items-center gap-2.5">
          <div className="w-9 h-9 rounded-xl bg-gradient-to-br from-jf-cyan to-jf-purple flex items-center justify-center shadow-lg shadow-jf-cyan/20 shrink-0">
            <Gamepad2 className="w-5 h-5 text-white" />
          </div>
          <div className="min-w-0 flex-1">
            <h1 className="font-bold text-base tracking-tight text-white truncate">{serverName}</h1>
            <button
              onClick={() => { onOpenProfileModal(); onCloseMobile?.(); }}
              className="mt-0.5 inline-flex items-center gap-1.5 text-xs text-slate-300 hover:text-jf-cyan transition"
              title="Cambiar o crear perfil de usuario"
            >
              <span
                className="w-2.5 h-2.5 rounded-full inline-block"
                style={{ backgroundColor: activeUser?.avatar_color || '#64748b' }}
              />
              <span className="truncate">{activeUser ? activeUser.name : 'Perfil: Todos'}</span>
            </button>
          </div>
          <button
            onClick={() => { onOpenProfileModal(); onCloseMobile?.(); }}
            title="Perfiles de usuario"
            className="p-1.5 rounded-lg bg-jf-card hover:bg-jf-border text-slate-300 hover:text-white transition"
          >
            <User className="w-4 h-4" />
          </button>
          <button
            onClick={onCloseMobile}
            title="Cerrar menú"
            className="p-1.5 rounded-lg bg-jf-card hover:bg-jf-border text-slate-300 md:hidden"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

      {/* Main Navigation */}
      <nav className="p-3 space-y-1 flex-1 overflow-y-auto">
        <button
          onClick={() => {
            onSelectLibrary(null);
            onSelectTag?.('');
            onSelectView('all');
          }}
          className={`w-full flex items-center gap-3 px-3 py-2.5 rounded-lg text-sm font-medium transition ${
            activeView === 'all' && !selectedLibraryId && !selectedTag
              ? 'bg-gradient-to-r from-jf-cyan/20 to-jf-purple/20 text-white border border-jf-cyan/30'
              : 'text-slate-300 hover:bg-jf-card hover:text-white'
          }`}
        >
          <Library className="w-4 h-4 text-jf-cyan" />
          <span className="flex-1 text-left">Todos los juegos</span>
          <span className="text-xs text-slate-400">{stats?.games_count ?? 0}</span>
        </button>

        <button
          onClick={() => {
            onSelectLibrary(null);
            onSelectTag?.('');
            onSelectView('favorites');
          }}
          className={`w-full flex items-center gap-3 px-3 py-2.5 rounded-lg text-sm font-medium transition ${
            activeView === 'favorites'
              ? 'bg-gradient-to-r from-jf-cyan/20 to-jf-purple/20 text-white border border-jf-cyan/30'
              : 'text-slate-300 hover:bg-jf-card hover:text-white'
          }`}
        >
          <Heart className="w-4 h-4 text-rose-400" />
          <span className="flex-1 text-left">Favoritos</span>
        </button>

        <button
          onClick={() => {
            onSelectLibrary(null);
            onSelectTag?.('');
            onSelectView('saves');
          }}
          className={`w-full flex items-center gap-3 px-3 py-2.5 rounded-lg text-sm font-medium transition ${
            activeView === 'saves'
              ? 'bg-gradient-to-r from-jf-cyan/20 to-jf-purple/20 text-white border border-jf-cyan/30'
              : 'text-slate-300 hover:bg-jf-card hover:text-white'
          }`}
        >
          <Save className="w-4 h-4 text-emerald-400" />
          <span className="flex-1 text-left">Partidas guardadas</span>
          <span className="text-xs text-slate-400">{stats?.saves_count ?? 0}</span>
        </button>

        {isAdmin && (
          <button
            onClick={() => {
              onSelectLibrary(null);
              onSelectTag?.('');
              onSelectView('hidden');
            }}
            className={`w-full flex items-center gap-3 px-3 py-2 rounded-lg text-sm font-medium transition ${
              activeView === 'hidden'
                ? 'bg-rose-500/20 text-rose-200 border border-rose-500/40'
                : 'text-slate-400 hover:bg-jf-card hover:text-slate-200'
            }`}
            title="Juegos ocultos a otros perfiles (solo visibles para vos)"
          >
            <EyeOff className="w-4 h-4 text-rose-400" />
            <span className="flex-1 text-left">Ocultos (Admin)</span>
            {hiddenCount > 0 && <span className="text-xs text-rose-300">{hiddenCount}</span>}
          </button>
        )}

        {/* Genre Tags section */}
        <div className="pt-4 pb-1 px-3 flex items-center justify-between">
          <span className="inline-flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-slate-400">
            <Tag className="w-3 h-3 text-jf-cyan" />
            Etiquetas
          </span>
          {selectedTag && (
            <button
              onClick={() => onSelectTag?.('')}
              className="text-[10px] text-jf-cyan hover:underline"
            >
              Limpiar
            </button>
          )}
        </div>
        <div className="px-2 pb-1 flex flex-wrap gap-1.5">
          {GENRE_TAGS.map((t) => {
            const active = selectedTag === t.id && activeView === 'all';
            const isAdult = t.id === '+18';
            return (
              <button
                key={t.id}
                onClick={() => {
                  onSelectView('all');
                  onSelectTag?.(active ? '' : t.id);
                }}
                className={`inline-flex items-center gap-1 px-2 py-1 rounded-md text-[11px] font-medium border transition ${
                  active
                    ? isAdult
                      ? 'bg-rose-600/30 border-rose-400 text-rose-100'
                      : 'bg-jf-cyan/25 border-jf-cyan text-white'
                    : isAdult
                    ? 'bg-jf-bg/70 border-rose-500/30 text-rose-300/90 hover:border-rose-400'
                    : 'bg-jf-bg/70 border-jf-border text-slate-300 hover:border-jf-cyan/50 hover:text-white'
                }`}
                title={`Filtrar por ${t.label}`}
              >
                <span>{t.icon}</span>
                <span>{t.id === '+18' ? '+18' : t.label}</span>
              </button>
            );
          })}
        </div>

        {/* Libraries section */}
        <div className="pt-4 pb-1 px-3 flex items-center justify-between">
          <span className="text-[11px] font-semibold uppercase tracking-wider text-slate-400">
            Bibliotecas
          </span>
          {isAdmin && (
            <button
              onClick={onOpenLibraryModal}
              title="Agregar o gestionar bibliotecas"
              className="text-slate-400 hover:text-jf-cyan transition"
            >
              <FolderPlus className="w-4 h-4" />
            </button>
          )}
        </div>

        {libraries.length === 0 ? (
          isAdmin && (
            <button
              onClick={onOpenLibraryModal}
              className="w-full text-left px-3 py-2.5 rounded-lg border border-dashed border-jf-border text-xs text-slate-400 hover:border-jf-cyan hover:text-jf-cyan transition"
            >
              + Agregar carpeta de disco
            </button>
          )
        ) : (
          libraries.map((lib) => {
            const isDrive = lib.kind === 'gdrive' || String(lib.path || '').startsWith('gdrive://');
            return (
              <div
                key={lib.id}
                className={`group flex items-center gap-1 rounded-lg transition ${
                  selectedLibraryId === lib.id
                    ? 'bg-jf-card text-white border border-jf-cyan/40'
                    : 'text-slate-300 hover:bg-jf-card/70 hover:text-white'
                }`}
              >
                <button
                  onClick={() => {
                    onSelectView('all');
                    onSelectLibrary(lib.id);
                  }}
                  className="flex-1 min-w-0 flex items-center gap-2.5 px-3 py-2 text-sm text-left"
                >
                  {isDrive ? (
                    <Cloud className="w-4 h-4 shrink-0 text-emerald-400" />
                  ) : (
                    <HardDrive className="w-4 h-4 shrink-0 text-jf-purple" />
                  )}
                  <span className="flex-1 truncate">{lib.name}</span>
                  <span className="text-xs text-slate-500">{lib.game_count ?? 0}</span>
                </button>
                {isAdmin && onRenameLibrary && (
                  <button
                    onClick={(e) => {
                      e.stopPropagation();
                      onRenameLibrary(lib);
                    }}
                    title="Renombrar biblioteca"
                    className="opacity-0 group-hover:opacity-100 focus:opacity-100 p-1.5 mr-1 rounded-md text-slate-400 hover:text-jf-cyan hover:bg-jf-bg transition"
                  >
                    <Pencil className="w-3.5 h-3.5" />
                  </button>
                )}
              </div>
            );
          })
        )}
      </nav>

      {/* Bottom Server/Tablet Monitor & actions */}
      <div className="p-3 border-t border-jf-border space-y-2 bg-jf-bg/50">
        {primaryDisk && primaryDisk.total_bytes > 0 && (
          <div className="px-2 py-1.5 rounded-lg bg-jf-card/60 border border-jf-border/60 space-y-1">
            <div className="flex justify-between text-[11px] text-slate-400">
              <span className="truncate">{primaryDisk.name || 'Disco libre'}</span>
              <span className="text-slate-200 font-medium">
                {formatBytes(primaryDisk.free_bytes)} libre
              </span>
            </div>
            <div className="w-full h-1.5 rounded-full bg-jf-bg overflow-hidden">
              <div
                className="h-full bg-gradient-to-r from-jf-cyan to-jf-purple"
                style={{
                  width: `${Math.min(
                    100,
                    Math.round(
                      ((primaryDisk.total_bytes - primaryDisk.free_bytes) / primaryDisk.total_bytes) * 100
                    )
                  )}%`,
                }}
              />
            </div>
          </div>
        )}

        {battery && (
          <div className="px-2 py-1 text-[11px] text-slate-300 flex items-center justify-between">
            <span className="inline-flex items-center gap-1 text-emerald-400">
              <BatteryCharging className="w-3.5 h-3.5" />
              Tablet {battery.level}% {battery.charging ? '⚡' : ''}
            </span>
            {battery.temperature_c != null && (
              <span className="text-slate-400">{battery.temperature_c.toFixed(1)}°C</span>
            )}
          </div>
        )}

        {stats && (
          <div className="px-2 text-[11px] text-slate-400 flex justify-between">
            <span>Respaldo total</span>
            <span className="text-slate-200 font-medium">
              {formatBytes(stats.games_size_bytes)}
            </span>
          </div>
        )}

        <div className="flex gap-2 pt-1">
          {(!activeUser || activeUser.is_admin) && (
            <button
              onClick={onScanAll}
              disabled={scanning}
              className="flex-1 flex items-center justify-center gap-1.5 px-3 py-2 rounded-lg bg-jf-card hover:bg-jf-border text-xs font-medium text-slate-200 transition disabled:opacity-50"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${scanning ? 'animate-spin text-jf-cyan' : ''}`} />
              {scanning ? 'Escaneando...' : 'Escanear'}
            </button>
          )}
          <button
            onClick={onOpenSettings}
            title={activeUser && !activeUser.is_admin ? 'Configurar mi Google Drive' : 'Ajustes del servidor y cliente'}
            className={`${activeUser && !activeUser.is_admin ? 'flex-1 flex items-center justify-center gap-1.5 text-xs font-medium' : ''} px-3 py-2 rounded-lg bg-jf-card hover:bg-jf-border text-slate-300 hover:text-white transition`}
          >
            <Settings className="w-4 h-4" />
            {activeUser && !activeUser.is_admin && <span>Mi Google Drive</span>}
          </button>
        </div>
      </div>
      </aside>
    </>
  );
}
