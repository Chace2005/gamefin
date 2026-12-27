import crypto from 'node:crypto';
import { claimLegacyDataForAdmin, getDb, isAdminUser } from '../db.js';

function hashPin(pin) {
  if (!pin) return '';
  return crypto.createHash('sha256').update(`gamefin_pin:${pin}`).digest('hex');
}

export function getActiveUserId(req) {
  const raw = req.headers['x-gamefin-user'] || req.query?.user_id;
  const id = Number(raw);
  return Number.isInteger(id) && id > 0 ? id : null;
}

export default async function usersRoutes(app) {
  app.get('/api/users', async () => {
    const db = getDb();
    const users = db
      .prepare(
        `SELECT id, name, avatar_color, is_admin, (pin_hash != '') AS has_pin, created_at
         FROM users ORDER BY is_admin DESC, name ASC`
      )
      .all()
      .map((u) => ({
        ...u,
        is_admin: Boolean(u.is_admin),
        has_pin: Boolean(u.has_pin),
      }));
    return { users };
  });

  app.post('/api/users', async (req, reply) => {
    const { name, pin = '', avatar_color = '#00a4dc', is_admin = false } = req.body || {};
    if (!name || !name.trim()) {
      return reply.code(400).send({ error: 'El nombre del perfil es obligatorio.' });
    }
    const db = getDb();
    const count = db.prepare('SELECT COUNT(*) as c FROM users').get().c;
    const reqUid = getActiveUserId(req);
    if (count > 0 && !isAdminUser(reqUid)) {
      return reply.code(403).send({ error: 'Solo el administrador puede crear perfiles.' });
    }
    const adminFlag = count === 0 ? 1 : is_admin ? 1 : 0;

    try {
      const info = db
        .prepare(
          'INSERT INTO users (name, pin_hash, avatar_color, is_admin) VALUES (?, ?, ?, ?)'
        )
        .run(name.trim(), hashPin(String(pin).trim()), avatar_color, adminFlag);

      const newId = Number(info.lastInsertRowid);
      if (count === 0) {
        claimLegacyDataForAdmin(newId);
      }

      const user = db
        .prepare(
          "SELECT id, name, avatar_color, is_admin, (pin_hash != '') AS has_pin, created_at FROM users WHERE id = ?"
        )
        .get(newId);
      return reply.code(201).send({
        user: { ...user, is_admin: Boolean(user.is_admin), has_pin: Boolean(user.has_pin) },
      });
    } catch (err) {
      if (String(err.message).includes('UNIQUE')) {
        return reply.code(409).send({ error: 'Ya existe un perfil con ese nombre.' });
      }
      throw err;
    }
  });

  app.post('/api/auth/login', async (req, reply) => {
    const { user_id, pin = '' } = req.body || {};
    const db = getDb();
    const user = db.prepare('SELECT * FROM users WHERE id = ?').get(Number(user_id));
    if (!user) {
      return reply.code(404).send({ error: 'Perfil no encontrado.' });
    }
    if (user.pin_hash && user.pin_hash !== hashPin(String(pin).trim())) {
      return reply.code(401).send({ error: 'PIN incorrecto.' });
    }
    return {
      user: {
        id: user.id,
        name: user.name,
        avatar_color: user.avatar_color,
        is_admin: Boolean(user.is_admin),
        has_pin: Boolean(user.pin_hash),
      },
    };
  });

  app.delete('/api/users/:id', async (req, reply) => {
    const id = Number(req.params.id);
    const db = getDb();
    const reqUid = getActiveUserId(req);
    const count = db.prepare('SELECT COUNT(*) as c FROM users').get().c;
    if (count > 0 && !isAdminUser(reqUid)) {
      return reply.code(403).send({ error: 'Solo el administrador puede eliminar perfiles.' });
    }
    const res = db.prepare('DELETE FROM users WHERE id = ?').run(id);
    if (res.changes === 0) {
      return reply.code(404).send({ error: 'Perfil no encontrado.' });
    }
    return { ok: true };
  });
}
