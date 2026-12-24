import { Lock, Plus, Trash2, User, X } from 'lucide-react';
import { useEffect, useState } from 'react';
import { api } from '../api.js';

const COLORS = ['#00a4dc', '#aa5cc3', '#10b981', '#f59e0b', '#ef4444', '#6366f1'];

export default function ProfileModal({ activeUser, onSelectUser, onClose }) {
  const [users, setUsers] = useState([]);
  const [selectedForPin, setSelectedForPin] = useState(null);
  const [pinInput, setPinInput] = useState('');
  const [newName, setNewName] = useState('');
  const [newPin, setNewPin] = useState('');
  const [newColor, setNewColor] = useState(COLORS[0]);
  const [error, setError] = useState('');

  async function loadUsers() {
    const res = await api.getUsers();
    setUsers(res.users || []);
  }

  useEffect(() => {
    loadUsers();
  }, []);

  async function handlePickUser(u) {
    setError('');
    if (u.has_pin) {
      setSelectedForPin(u);
      setPinInput('');
      return;
    }
    try {
      const res = await api.loginUser(u.id, '');
      onSelectUser(res.user);
      onClose();
    } catch (err) {
      setError(err.message);
    }
  }

  async function handlePinLogin(e) {
    e.preventDefault();
    if (!selectedForPin) return;
    setError('');
    try {
      const res = await api.loginUser(selectedForPin.id, pinInput);
      onSelectUser(res.user);
      onClose();
    } catch (err) {
      setError(err.message);
    }
  }

  async function handleCreateUser(e) {
    e.preventDefault();
    if (!newName.trim()) return;
    setError('');
    try {
      const res = await api.createUser({
        name: newName.trim(),
        pin: newPin.trim(),
        avatar_color: newColor,
      });
      setNewName('');
      setNewPin('');
      await loadUsers();
      onSelectUser(res.user);
    } catch (err) {
      setError(err.message);
    }
  }

  async function handleDelete(u) {
    if (!window.confirm(`¿Eliminar el perfil "${u.name}"?`)) return;
    await api.deleteUser(u.id);
    if (activeUser?.id === u.id) onSelectUser(null);
    await loadUsers();
  }

  return (
    <div className="fixed inset-0 z-50 bg-black/80 backdrop-blur-sm flex items-center justify-center p-4">
      <div className="w-full max-w-lg bg-jf-surface border border-jf-border rounded-2xl shadow-2xl overflow-hidden">
        <div className="px-6 py-4 border-b border-jf-border flex items-center justify-between">
          <div className="flex items-center gap-2">
            <User className="w-5 h-5 text-jf-cyan" />
            <h2 className="font-semibold text-lg text-white">Perfiles de Usuario (estilo Jellyfin)</h2>
          </div>
          <button onClick={onClose} className="text-slate-400 hover:text-white">
            <X className="w-5 h-5" />
          </button>
        </div>

        <div className="p-6 space-y-5 max-h-[85vh] overflow-y-auto">
          <p className="text-xs text-slate-400">
            Cada perfil mantiene sus propios <strong>Favoritos</strong> y{' '}
            <strong>Partidas Guardadas</strong> separados, compartiendo el mismo disco de juegos.
          </p>

          {error && (
            <div className="p-3 rounded-lg bg-red-500/15 border border-red-500/40 text-sm text-red-200">
              {error}
            </div>
          )}

          {selectedForPin ? (
            <form onSubmit={handlePinLogin} className="p-4 rounded-xl bg-jf-card border border-jf-border space-y-3">
              <p className="text-sm text-white font-medium">
                Ingresá el PIN de <strong>{selectedForPin.name}</strong>
              </p>
              <input
                type="password"
                autoFocus
                value={pinInput}
                onChange={(e) => setPinInput(e.target.value)}
                placeholder="PIN"
                className="w-full px-3 py-2 rounded-lg bg-jf-bg border border-jf-border text-sm text-white"
              />
              <div className="flex gap-2">
                <button
                  type="submit"
                  className="px-4 py-2 rounded-lg bg-jf-cyan text-white text-sm font-semibold"
                >
                  Entrar
                </button>
                <button
                  type="button"
                  onClick={() => setSelectedForPin(null)}
                  className="px-4 py-2 rounded-lg bg-jf-bg text-slate-300 text-sm"
                >
                  Volver
                </button>
              </div>
            </form>
          ) : (
            <div className="grid grid-cols-2 sm:grid-cols-3 gap-3">
              <button
                onClick={() => {
                  onSelectUser(null);
                  onClose();
                }}
                className={`p-3 rounded-xl border text-center transition ${
                  !activeUser
                    ? 'bg-jf-cyan/15 border-jf-cyan text-white'
                    : 'bg-jf-card border-jf-border text-slate-300 hover:border-slate-500'
                }`}
              >
                <div className="w-11 h-11 rounded-full mx-auto mb-2 bg-slate-700 flex items-center justify-center font-bold text-white">
                  *
                </div>
                <p className="text-xs font-semibold truncate">Todos / Invitado</p>
              </button>

              {users.map((u) => (
                <div
                  key={u.id}
                  onClick={() => handlePickUser(u)}
                  className={`relative p-3 rounded-xl border text-center cursor-pointer transition ${
                    activeUser?.id === u.id
                      ? 'bg-jf-cyan/15 border-jf-cyan text-white'
                      : 'bg-jf-card border-jf-border text-slate-200 hover:border-jf-cyan/50'
                  }`}
                >
                  <button
                    onClick={(e) => {
                      e.stopPropagation();
                      handleDelete(u);
                    }}
                    title="Eliminar perfil"
                    className="absolute top-2 right-2 text-slate-500 hover:text-red-400"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                  <div
                    className="w-11 h-11 rounded-full mx-auto mb-2 flex items-center justify-center font-bold text-white text-lg"
                    style={{ backgroundColor: u.avatar_color || '#00a4dc' }}
                  >
                    {u.name.slice(0, 1).toUpperCase()}
                  </div>
                  <p className="text-xs font-semibold truncate flex items-center justify-center gap-1">
                    {u.has_pin && <Lock className="w-3 h-3 text-amber-400" />}
                    {u.name}
                  </p>
                </div>
              ))}
            </div>
          )}

          {/* Create new profile */}
          <form onSubmit={handleCreateUser} className="p-4 rounded-xl bg-jf-card/60 border border-jf-border space-y-3">
            <h3 className="text-xs font-semibold uppercase text-slate-300 flex items-center gap-1.5">
              <Plus className="w-3.5 h-3.5 text-jf-cyan" /> Crear nuevo perfil
            </h3>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
              <input
                type="text"
                required
                value={newName}
                onChange={(e) => setNewName(e.target.value)}
                placeholder="Nombre (ej: Carlos, Invitado)"
                className="px-3 py-2 rounded-lg bg-jf-bg border border-jf-border text-sm text-white"
              />
              <input
                type="password"
                value={newPin}
                onChange={(e) => setNewPin(e.target.value)}
                placeholder="PIN opcional (ej: 1234)"
                className="px-3 py-2 rounded-lg bg-jf-bg border border-jf-border text-sm text-white"
              />
            </div>
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-1.5">
                {COLORS.map((c) => (
                  <button
                    key={c}
                    type="button"
                    onClick={() => setNewColor(c)}
                    className={`w-6 h-6 rounded-full border-2 ${
                      newColor === c ? 'border-white scale-110' : 'border-transparent'
                    }`}
                    style={{ backgroundColor: c }}
                  />
                ))}
              </div>
              <button
                type="submit"
                className="px-4 py-1.5 rounded-lg bg-gradient-to-r from-jf-cyan to-jf-purple text-white text-xs font-semibold"
              >
                Crear perfil
              </button>
            </div>
          </form>
        </div>
      </div>
    </div>
  );
}
