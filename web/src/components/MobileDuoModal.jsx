import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Gamepad2, Monitor, Moon, Play, Power, RefreshCw, X } from 'lucide-react';
import { api } from '../api.js';

export default function MobileDuoModal({ games = [], onClose }) {
  const [devices, setDevices] = useState({});
  const [selectedDevice, setSelectedDevice] = useState('');
  const [wolMac, setWolMac] = useState('');
  const [showAllGames, setShowAllGames] = useState(false);
  const [selectedIdx, setSelectedIdx] = useState(0);
  const [streamApp, setStreamApp] = useState(() => localStorage.getItem('gamefin_stream_app') || 'com.limelight');
  const [statusMsg, setStatusMsg] = useState('');
  const [busy, setBusy] = useState(false);
  const carouselRef = useRef(null);

  const loadDevices = async () => {
    try {
      const res = await api.getDeviceInstalls();
      const map = res.devices || {};
      setDevices(map);
      if (res.wol_mac) setWolMac((prev) => prev || res.wol_mac);
      const names = Object.keys(map);
      if (names.length > 0) {
        setSelectedDevice((prev) => {
          if (prev && map[prev]) return prev;
          const win = names.find((n) => /win/i.test(map[n]?.platform || ''));
          return win || names[0];
        });
      }
    } catch {
      // ignore transient network errors
    }
  };

  useEffect(() => {
    loadDevices();
    const t = setInterval(loadDevices, 5000);
    return () => clearInterval(t);
  }, []);

  const deviceNames = useMemo(() => Object.keys(devices), [devices]);
  const activeDevInfo = selectedDevice ? devices[selectedDevice] : null;
  const isOnline = Boolean(activeDevInfo?.online);

  const installedSet = useMemo(() => {
    const arr = activeDevInfo?.games || [];
    return new Set(arr.map((x) => String(x)));
  }, [activeDevInfo]);

  const visibleGames = useMemo(() => {
    if (showAllGames || installedSet.size === 0) return games;
    const filtered = games.filter((g) => installedSet.has(String(g.id)));
    return filtered.length > 0 ? filtered : games;
  }, [games, installedSet, showAllGames]);

  useEffect(() => {
    if (selectedIdx >= visibleGames.length) setSelectedIdx(0);
  }, [visibleGames.length, selectedIdx]);

  const activeGame = visibleGames[selectedIdx] || null;
  const activeCover = activeGame?.effective_cover_url || '';

  // Keyboard + Bluetooth/USB-C Gamepad navigation
  useEffect(() => {
    const onKey = (e) => {
      if (e.key === 'Escape') onClose();
      else if (e.key === 'ArrowRight') setSelectedIdx((i) => Math.min(visibleGames.length - 1, i + 1));
      else if (e.key === 'ArrowLeft') setSelectedIdx((i) => Math.max(0, i - 1));
      else if (e.key === 'Enter' && activeGame) handlePlayRemote(activeGame);
    };
    window.addEventListener('keydown', onKey);

    let lastMove = 0;
    let lastA = false;
    let rafId = 0;
    const pollPad = () => {
      const pads = navigator.getGamepads ? navigator.getGamepads() : [];
      const pad = pads && Array.from(pads).find(Boolean);
      if (pad) {
        const now = performance.now();
        const ax = pad.axes?.[0] || 0;
        const left = pad.buttons?.[14]?.pressed || ax < -0.55;
        const right = pad.buttons?.[15]?.pressed || ax > 0.55;
        if (now - lastMove > 170) {
          if (right) {
            setSelectedIdx((i) => Math.min(visibleGames.length - 1, i + 1));
            lastMove = now;
          } else if (left) {
            setSelectedIdx((i) => Math.max(0, i - 1));
            lastMove = now;
          }
        }
        const aPressed = Boolean(pad.buttons?.[0]?.pressed);
        if (aPressed && !lastA && activeGame) {
          handlePlayRemote(activeGame);
        }
        lastA = aPressed;
      }
      rafId = requestAnimationFrame(pollPad);
    };
    rafId = requestAnimationFrame(pollPad);

    return () => {
      window.removeEventListener('keydown', onKey);
      cancelAnimationFrame(rafId);
    };
  }, [visibleGames.length, activeGame, selectedDevice, streamApp]);

  useEffect(() => {
    const el = carouselRef.current?.querySelector(`[data-duo-idx="${selectedIdx}"]`);
    if (el) el.scrollIntoView({ behavior: 'smooth', inline: 'center', block: 'nearest' });
  }, [selectedIdx]);

  const openMoonlightApp = (pkg = streamApp) => {
    // Standard Android Intent URI to open Moonlight (com.limelight) or Artemis (com.limelight.noir)
    const intentUrl = `intent://#Intent;package=${pkg};action=android.intent.action.MAIN;category=android.intent.category.LAUNCHER;end`;
    window.location.href = intentUrl;
  };

  const handleChangeStreamApp = (pkg) => {
    setStreamApp(pkg);
    localStorage.setItem('gamefin_stream_app', pkg);
  };

  const handleWakePc = async () => {
    let mac = wolMac.trim();
    if (!mac) {
      const entered = window.prompt('Ingresá la dirección MAC de tu PC Gamer (ej: AA:BB:CC:DD:EE:FF):');
      if (!entered || !entered.trim()) return;
      mac = entered.trim();
      setWolMac(mac);
    }
    setBusy(true);
    setStatusMsg('⚡ Enviando Wake-on-LAN a tu PC Gamer...');
    try {
      await api.wakePc(mac);
      setStatusMsg('✓ Paquete mágico enviado. Esperando que tu PC encienda (10–20 s)...');
    } catch (err) {
      setStatusMsg(`✖ Error WoL: ${err.message}`);
    } finally {
      setBusy(false);
    }
  };

  const handleSleepPc = async () => {
    if (!selectedDevice) return;
    if (!window.confirm(`¿Suspender ${selectedDevice} ahora?`)) return;
    setBusy(true);
    try {
      await api.sendRemoteCommand(selectedDevice, 'sleep');
      setStatusMsg(`🌙 Orden de suspensión enviada a ${selectedDevice}.`);
    } catch (err) {
      setStatusMsg(`✖ Error: ${err.message}`);
    } finally {
      setBusy(false);
    }
  };

  const handlePlayRemote = async (game) => {
    if (!game) return;
    if (!selectedDevice) {
      setStatusMsg('⚠ No hay ninguna PC registrada. Abrí GameFin Duo en tu PC Gamer primero.');
      return;
    }
    setBusy(true);
    setStatusMsg(`🎮 Enviando orden a ${selectedDevice} para iniciar "${game.title}" con Cloud Sync...`);
    try {
      await api.sendRemoteCommand(selectedDevice, 'play', game.id);
      setStatusMsg(`✓ Orden enviada a ${selectedDevice}. Abriendo ${streamApp === 'com.limelight.noir' ? 'Artemis' : 'Moonlight'}...`);
      setTimeout(() => openMoonlightApp(streamApp), 450);
    } catch (err) {
      setStatusMsg(`✖ Error: ${err.message}`);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 bg-[#0b0e14] text-white flex flex-col overflow-hidden select-none">
      {/* Blurred ambient backdrop */}
      {activeCover && (
        <div
          className="absolute inset-0 bg-center bg-cover opacity-25 blur-3xl scale-110 transition-all duration-500 pointer-events-none"
          style={{ backgroundImage: `url("${activeCover}")` }}
        />
      )}
      <div className="absolute inset-0 bg-gradient-to-b from-[#0b0e14]/80 via-[#0b0e14]/45 to-[#0b0e14] pointer-events-none" />

      {/* Top console HUD */}
      <header className="relative z-10 px-4 py-3 flex flex-wrap items-center justify-between gap-2 border-b border-white/10 bg-[#0b0e14]/60 backdrop-blur-md">
        <div className="flex items-center gap-2.5">
          <div className="w-8 h-8 rounded-xl bg-gradient-to-br from-jf-cyan to-purple-600 flex items-center justify-center font-black text-sm shadow">
            G
          </div>
          <div>
            <div className="text-sm font-bold leading-tight flex items-center gap-2">
              GameFin Duo Móvil
              <span
                className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-semibold ${
                  isOnline
                    ? 'bg-emerald-500/20 text-emerald-300 border border-emerald-500/40'
                    : 'bg-slate-700/60 text-slate-300 border border-slate-600'
                }`}
              >
                <span className={`w-1.5 h-1.5 rounded-full ${isOnline ? 'bg-emerald-400 animate-pulse' : 'bg-slate-400'}`} />
                {selectedDevice ? `${selectedDevice} • ${isOnline ? 'Online' : 'Offline'}` : 'Sin PC'}
              </span>
            </div>
          </div>
        </div>

        <div className="flex items-center gap-1.5 flex-wrap">
          {deviceNames.length > 1 && (
            <select
              value={selectedDevice}
              onChange={(e) => setSelectedDevice(e.target.value)}
              className="px-2.5 py-1.5 rounded-xl bg-white/10 border border-white/15 text-xs text-white"
            >
              {deviceNames.map((n) => (
                <option key={n} value={n} className="bg-slate-900">
                  🖥️ {n} {devices[n]?.online ? '(Online)' : ''}
                </option>
              ))}
            </select>
          )}

          <select
            value={streamApp}
            onChange={(e) => handleChangeStreamApp(e.target.value)}
            className="px-2.5 py-1.5 rounded-xl bg-white/10 border border-white/15 text-xs text-white"
            title="App de streaming en Android"
          >
            <option value="com.limelight" className="bg-slate-900">🌙 Moonlight</option>
            <option value="com.limelight.noir" className="bg-slate-900">⚡ Artemis</option>
          </select>

          <button
            onClick={handleWakePc}
            disabled={busy}
            className="px-3 py-1.5 rounded-xl bg-amber-500/20 hover:bg-amber-500/30 border border-amber-400/40 text-amber-200 text-xs font-semibold flex items-center gap-1"
            title="Encender PC Gamer por Wake-on-LAN"
          >
            <Power className="w-3.5 h-3.5" /> Encender PC
          </button>

          {isOnline && (
            <button
              onClick={handleSleepPc}
              disabled={busy}
              className="px-2.5 py-1.5 rounded-xl bg-white/10 hover:bg-white/15 border border-white/15 text-slate-200 text-xs font-semibold flex items-center gap-1"
              title="Suspender PC Gamer"
            >
              <Moon className="w-3.5 h-3.5" />
            </button>
          )}

          <button
            onClick={loadDevices}
            className="p-1.5 rounded-xl bg-white/10 hover:bg-white/15 text-slate-200"
            title="Actualizar estado"
          >
            <RefreshCw className="w-4 h-4" />
          </button>

          <button
            onClick={onClose}
            className="p-1.5 rounded-xl bg-white/10 hover:bg-red-500/30 text-slate-200"
            title="Salir del modo móvil"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      </header>

      {/* Filter pills + status */}
      <div className="relative z-10 px-4 pt-3 flex items-center justify-between gap-2 flex-wrap">
        <div className="flex items-center gap-2">
          <button
            onClick={() => { setShowAllGames(false); setSelectedIdx(0); }}
            className={`px-3 py-1 rounded-full text-xs font-semibold transition ${
              !showAllGames ? 'bg-jf-cyan text-slate-950' : 'bg-white/10 text-slate-300'
            }`}
          >
            <Monitor className="w-3.5 h-3.5 inline mr-1" />
            En {selectedDevice || 'PC'} ({installedSet.size})
          </button>
          <button
            onClick={() => { setShowAllGames(true); setSelectedIdx(0); }}
            className={`px-3 py-1 rounded-full text-xs font-semibold transition ${
              showAllGames ? 'bg-jf-cyan text-slate-950' : 'bg-white/10 text-slate-300'
            }`}
          >
            Todos ({games.length})
          </button>
        </div>
        {statusMsg && (
          <div className="text-xs text-jf-cyan font-medium truncate max-w-full">{statusMsg}</div>
        )}
      </div>

      {/* Main Switch 2 / Duo style cover carousel */}
      <div className="relative z-10 flex-1 flex flex-col justify-center min-h-0 px-4 py-2">
        {activeGame && (
          <div className="mb-3 px-1">
            <h2 className="text-xl sm:text-2xl font-extrabold tracking-tight truncate">{activeGame.title}</h2>
            <p className="text-xs text-slate-300">
              {installedSet.has(String(activeGame.id)) ? `💻 Instalado en ${selectedDevice}` : '☁ En biblioteca'} • {activeGame.platform || 'PC'} • Saves: {activeGame.save_count || 0}
            </p>
          </div>
        )}

        <div
          ref={carouselRef}
          className="flex items-center gap-4 overflow-x-auto py-3 px-2 snap-x snap-mandatory"
          style={{ scrollbarWidth: 'none' }}
        >
          {visibleGames.map((g, idx) => {
            const isSel = idx === selectedIdx;
            const inst = installedSet.has(String(g.id));
            return (
              <button
                key={g.id}
                data-duo-idx={idx}
                onClick={() => setSelectedIdx(idx)}
                onDoubleClick={() => handlePlayRemote(g)}
                className={`relative shrink-0 w-36 sm:w-44 aspect-[2/3] rounded-2xl overflow-hidden snap-center transition-all duration-300 bg-slate-900 border-2 text-left ${
                  isSel
                    ? 'scale-105 border-jf-cyan shadow-[0_0_28px_rgba(0,164,220,0.45)]'
                    : 'scale-95 opacity-70 border-white/10'
                }`}
              >
                {g.effective_cover_url ? (
                  <img src={g.effective_cover_url} alt={g.title} className="w-full h-full object-cover" loading="lazy" />
                ) : (
                  <div className="w-full h-full flex items-center justify-center p-3 text-center text-xs font-bold text-slate-300">
                    {g.title}
                  </div>
                )}
                {inst && (
                  <span className="absolute top-2 right-2 px-2 py-0.5 rounded-full bg-emerald-500/90 text-slate-950 text-[10px] font-extrabold">
                    EN PC
                  </span>
                )}
              </button>
            );
          })}
          {visibleGames.length === 0 && (
            <div className="text-sm text-slate-400 py-10">No hay juegos en esta vista.</div>
          )}
        </div>
      </div>

      {/* Bottom tactile action bar */}
      <footer className="relative z-10 px-4 py-3 border-t border-white/10 bg-[#0b0e14]/80 backdrop-blur-md flex flex-wrap items-center justify-between gap-2">
        <div className="text-[11px] text-slate-400 hidden sm:flex items-center gap-1.5">
          <Gamepad2 className="w-4 h-4 text-jf-cyan" /> Compatible con mando Bluetooth / USB-C y táctil
        </div>
        <div className="flex items-center gap-2 w-full sm:w-auto justify-end">
          <button
            onClick={() => openMoonlightApp(streamApp)}
            className="px-4 py-2.5 rounded-xl bg-white/10 hover:bg-white/15 border border-white/15 text-xs sm:text-sm font-semibold"
          >
            🌙 Abrir {streamApp === 'com.limelight.noir' ? 'Artemis' : 'Moonlight'}
          </button>
          <button
            onClick={() => handlePlayRemote(activeGame)}
            disabled={busy || !activeGame}
            className="flex-1 sm:flex-initial px-5 py-2.5 rounded-xl bg-gradient-to-r from-jf-cyan to-blue-500 hover:brightness-110 text-slate-950 font-extrabold text-sm flex items-center justify-center gap-2 shadow-lg disabled:opacity-50"
          >
            <Play className="w-4 h-4 fill-current" /> Jugar en PC por Moonlight
          </button>
        </div>
      </footer>
    </div>
  );
}
