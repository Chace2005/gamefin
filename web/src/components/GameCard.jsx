import { Clock, Gamepad2, Heart, Layers, Save, ShieldCheck } from 'lucide-react';
import { COLLECTION_LABELS, GAME_TYPE_LABELS, formatBytes, formatPlaytime } from '../api.js';

export default function GameCard({ game, onClick, onToggleFavorite }) {
  const badge = GAME_TYPE_LABELS[game.game_type] || GAME_TYPE_LABELS.portable;
  const colBadge = game.collection_tag ? COLLECTION_LABELS[game.collection_tag] : null;
  const playtime = formatPlaytime(game.playtime_seconds);

  return (
    <div
      onClick={onClick}
      className="group relative rounded-xl overflow-hidden bg-jf-card border border-jf-border hover:border-jf-cyan/60 transition-all duration-200 cursor-pointer hover:-translate-y-1 hover:shadow-xl hover:shadow-jf-cyan/10 flex flex-col"
    >
      {/* Poster 2:3 */}
      <div className="relative aspect-[3/4] bg-gradient-to-br from-slate-800 via-jf-surface to-slate-900 overflow-hidden">
        {game.effective_cover_url ? (
          <img
            src={game.effective_cover_url}
            alt={game.title}
            loading="lazy"
            className="w-full h-full object-cover group-hover:scale-105 transition-transform duration-300"
          />
        ) : (
          <div className="w-full h-full flex flex-col items-center justify-center p-4 text-center">
            <div className="w-14 h-14 rounded-2xl bg-gradient-to-br from-jf-cyan/20 to-jf-purple/20 border border-jf-border flex items-center justify-center mb-3">
              <Gamepad2 className="w-7 h-7 text-jf-cyan/80" />
            </div>
            <span className="text-xs font-medium text-slate-300 line-clamp-3">{game.title}</span>
          </div>
        )}

        {/* Top gradient overlay */}
        <div className="absolute inset-x-0 top-0 h-16 bg-gradient-to-b from-black/70 to-transparent pointer-events-none" />

        {/* Type badge */}
        <span
          className={`absolute top-2.5 left-2.5 text-[10px] font-semibold uppercase tracking-wide px-2 py-0.5 rounded-md border backdrop-blur-sm ${badge.color}`}
        >
          {badge.label}
        </span>

        {/* Favorite button */}
        <button
          onClick={(e) => {
            e.stopPropagation();
            onToggleFavorite(game);
          }}
          title={game.favorite ? 'Quitar de favoritos' : 'Marcar como favorito'}
          className="absolute top-2 right-2 p-1.5 rounded-full bg-black/50 backdrop-blur-sm hover:bg-black/80 transition"
        >
          <Heart
            className={`w-4 h-4 ${
              game.favorite ? 'fill-rose-500 text-rose-500' : 'text-slate-300'
            }`}
          />
        </button>

        {/* Bottom badges (Hidden, Drive, +18, DLCs, Saves, Playtime, Verified) */}
        <div className="absolute bottom-2 left-2 right-2 flex items-center justify-between gap-1">
          <div className="flex flex-wrap items-center gap-1">
            {game.is_hidden && (
              <span className="inline-flex items-center gap-1 text-[10px] font-semibold px-1.5 py-0.5 rounded bg-rose-900/90 text-rose-200 border border-rose-500/50">
                🙈 Oculto
              </span>
            )}
            {String(game.abs_path || '').startsWith('gdrive://') && (
              <span className="inline-flex items-center gap-1 text-[10px] font-semibold px-1.5 py-0.5 rounded bg-emerald-900/80 text-emerald-200 border border-emerald-500/40">
                ☁️ Drive
              </span>
            )}
            {/\+18|18\+|mayores de 18|adult|nsfw/i.test(game.genres || '') && (
              <span className="inline-flex items-center gap-1 text-[10px] font-semibold px-1.5 py-0.5 rounded bg-red-950/90 text-red-200 border border-red-500/50">
                🔞 +18
              </span>
            )}
            {game.dlc_count > 0 && (
              <span className="inline-flex items-center gap-1 text-[10px] font-medium px-1.5 py-0.5 rounded bg-black/70 text-purple-300 border border-purple-500/30">
                <Layers className="w-3 h-3" />
                {game.dlc_count} DLC
              </span>
            )}
            {game.save_count > 0 && (
              <span className="inline-flex items-center gap-1 text-[10px] font-medium px-1.5 py-0.5 rounded bg-black/70 text-emerald-300 border border-emerald-500/30">
                <Save className="w-3 h-3" />
                {game.save_count}
              </span>
            )}
            {playtime && (
              <span className="inline-flex items-center gap-1 text-[10px] font-medium px-1.5 py-0.5 rounded bg-black/70 text-cyan-300 border border-cyan-500/30">
                <Clock className="w-3 h-3" />
                {playtime}
              </span>
            )}
            {game.sha256 && (
              <span title={`SHA-256: ${game.sha256}`} className="inline-flex items-center px-1 py-0.5 rounded bg-black/70 text-emerald-300 border border-emerald-500/30">
                <ShieldCheck className="w-3 h-3" />
              </span>
            )}
          </div>
          {game.is_missing && (
            <span className="text-[10px] font-semibold px-1.5 py-0.5 rounded bg-red-600/80 text-white">
              Disco desconectado
            </span>
          )}
        </div>
      </div>

      {/* Info footer */}
      <div className="p-3 flex-1 flex flex-col justify-between">
        <div>
          <h3 className="font-semibold text-sm text-white line-clamp-1 group-hover:text-jf-cyan transition">
            {game.title}
          </h3>
          <div className="flex items-center justify-between gap-1 mt-0.5">
            <p className="text-xs text-slate-400 line-clamp-1">
              {game.platform} {game.release_year ? `• ${game.release_year}` : ''}
            </p>
            {colBadge && (
              <span className={`text-[10px] font-medium px-1.5 py-0.2 rounded border shrink-0 ${colBadge.cls}`}>
                {colBadge.label}
              </span>
            )}
          </div>
        </div>
        <div className="mt-2 pt-2 border-t border-jf-border/60 flex items-center justify-between text-[11px] text-slate-400">
          <span className="truncate max-w-[60%]">{game.library_name}</span>
          <span className="font-medium text-slate-300">{formatBytes(game.size_bytes)}</span>
        </div>
      </div>
    </div>
  );
}
