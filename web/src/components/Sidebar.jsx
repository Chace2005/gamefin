import {
  BatteryCharging,
  FolderPlus,
  Gamepad2,
  HardDrive,
  Heart,
  Library,
  RefreshCw,
  Save,
  Settings,
  User,
} from 'lucide-react';
import { formatBytes } from '../api.js';

export default function Sidebar({
  serverName,
  activeUser,
  libraries,
  stats,
  systemStatus,
  activeView,
  selectedLibraryId,
  scanning,
  onSelectView,
  onSelectLibrary,
  onOpenLibraryModal,
  onOpenProfileModal,
  onOpenSettings,
  onScanAll,
}) {
  const primaryDisk = systemStatus?.disks?.find((d) => d.online && d.total_bytes > 0) || systemStatus?.data_disk;
  const battery = systemStatus?.battery;

  return (
    <aside className="w-64 shrink-0 border-r border-jf-border bg-jf-surface/95 flex flex-col h-screen sticky top-0">
      {/* Brand + Profile Switcher */}
      <div className="px-5 py-4 border-b border-jf-border flex items-center gap-3">
        <div className="w-10 h-10 rounded-xl bg-gradient-to-br from-jf-cyan to-jf-purple flex items-center justify-center shadow-lg shadow-jf-cyan/20 shrink-0">
          <Gamepad2 className="w-6 h-6 text-white" />
        </div>
        <div className="min-w-0 flex-1">
          <h1 className="font-bold text-lg tracking-tight text-white truncate">{serverName}</h1>
          <button
            onClick={onOpenProfileModal}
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
          onClick={onOpenProfileModal}
          title="Perfiles de usuario"
          className="p-1.5 rounded-lg bg-jf-card hover:bg-jf-border text-slate-300 hover:text-white transition"
        >
          <User className="w-4 h-4" />
        </button>
      </div>

      {/* Main Navigation */}
      <nav className="p-3 space-y-1 flex-1 overflow-y-auto">
        <button
          onClick={() => {
            onSelectLibrary(null);
            onSelectView('all');
          }}
          className={`w-full flex items-center gap-3 px-3 py-2.5 rounded-lg text-sm font-medium transition ${
            activeView === 'all' && !selectedLibraryId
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

        {/* Libraries section */}
        <div className="pt-5 pb-1 px-3 flex items-center justify-between">
          <span className="text-[11px] font-semibold uppercase tracking-wider text-slate-400">
            Bibliotecas
          </span>
          {(!activeUser || activeUser.is_admin) && (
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
          (!activeUser || activeUser.is_admin) && (
            <button
              onClick={onOpenLibraryModal}
              className="w-full text-left px-3 py-2.5 rounded-lg border border-dashed border-jf-border text-xs text-slate-400 hover:border-jf-cyan hover:text-jf-cyan transition"
            >
              + Agregar carpeta de disco
            </button>
          )
        ) : (
          libraries.map((lib) => (
            <button
              key={lib.id}
              onClick={() => {
                onSelectView('all');
                onSelectLibrary(lib.id);
              }}
              className={`w-full flex items-center gap-2.5 px-3 py-2 rounded-lg text-sm transition ${
                selectedLibraryId === lib.id
                  ? 'bg-jf-card text-white border border-jf-cyan/40'
                  : 'text-slate-300 hover:bg-jf-card/70 hover:text-white'
              }`}
            >
              <HardDrive className="w-4 h-4 shrink-0 text-jf-purple" />
              <span className="flex-1 text-left truncate">{lib.name}</span>
              <span className="text-xs text-slate-500">{lib.game_count ?? 0}</span>
            </button>
          ))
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
  );
}
