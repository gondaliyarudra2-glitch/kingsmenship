
import { resolve } from 'node:path';
import express from 'express';
import { createServer } from 'node:http';
import { Server } from 'socket.io';
import { randomBytes } from 'node:crypto';

const app = express();
const httpServer = createServer(app);

const PORT = Number(process.env.PORT || 3001);
const CLIENT_ORIGIN = process.env.CLIENT_ORIGIN || '*';

app.use(express.static(resolve('dist')));

app.get('/health', (_, res) => {
  res.status(200).json({
    ok: true,
    game: 'Kings of the Arena',
    protocol: 1,
    server: 'online'
  });
});

const io = new Server(httpServer, {
  cors: {
    origin: CLIENT_ORIGIN === '*'
      ? '*'
      : CLIENT_ORIGIN.split(',').map(url => url.trim()),
    methods: ['GET', 'POST']
  },
  transports: ['websocket', 'polling'],
  pingInterval: 5000,
  pingTimeout: 10000
});

const rooms = new Map();
const sockets = new Map();

const now = () => Date.now();
const code = () => randomBytes(3).toString('hex').toUpperCase();
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const dist2 = (a, b) => Math.hypot(a.x - b.x, a.z - b.z);

function player(id, slot) {
  return {
    id,
    slot,
    bot: id === 'ARENA_AI',
    x: slot === 0 ? -2.2 : 2.2,
    z: 0,
    yaw: slot === 0 ? Math.PI / 2 : -Math.PI / 2,
    hp: 200,
    alive: true,
    blocking: false,
    parryUntil: 0,
    riposteUntil: 0,
    attackUntil: 0,
    attackId: 0,
    attackKind: 'slash',
    dodgeUntil: 0,
    stunUntil: 0,
    weapon: true,
    weaponId: `${id}-sword`,
    weaponPos: null,
    lastMove: 0,
    lastAttack: 0,
    lastDodge: 0,
    lastJump: 0
  };
}

function publicPlayer(p) {
  const {
    lastMove,
    lastAttack,
    lastDodge,
    lastJump,
    aiThinkAt,
    _wasBlocking,
    ...visible
  } = p;

  return visible;
}

function snapshot(room) {
  return {
    code: room.code,
    status: room.status,
    players: [...room.players.values()].map(publicPlayer),
    weapons: [...room.weapons.values()],
    winner: room.winner || null,
    serverTime: now()
  };
}

function emitState(room) {
  io.to(room.code).emit('state', snapshot(room));
}

function finish(room, winner) {
  if (room.status === 'finished') return;

  room.status = 'finished';
  room.winner = winner;

  emitState(room);

  io.to(room.code).emit('match:result', {
    winner,
    reason: 'knockout'
  });
}

function joinRoom(socket, room) {
  if (room.players.size >= 2) {
    socket.emit('error:game', 'Room is full.');
    return;
  }

  const p = player(socket.id, 0);

  room.players.set(socket.id, p);
  sockets.set(socket.id, room.code);

  socket.join(room.code);

  socket.emit('match:joined', {
    roomCode: room.code,
    playerId: socket.id,
    slot: p.slot
  });

  if (room.bot) {
    const bot = player('ARENA_AI', 1);

    room.players.set(bot.id, bot);
    room.status = 'playing';
    room.startedAt = now();

    io.to(room.code).emit('match:start', snapshot(room));
  } else if (room.players.size === 2) {
    room.status = 'playing';
    room.startedAt = now();

    io.to(room.code).emit('match:start', snapshot(room));
  }

  emitState(room);
}

function getMatch(socket) {
  const id = sockets.get(socket.id);
  return id ? rooms.get(id) : null;
}

function opponent(room, p) {
  return [...room.players.values()].find(x => x.id !== p.id);
}

function reject(socket, reason) {
  socket.emit('action:rejected', { reason });
}

io.on('connection', socket => {
  console.log('Player connected:', socket.id);

  socket.emit('server:ready', {
    connected: true,
    game: 'Kings of the Arena'
  });

  socket.on('room:create', () => {
    let c;

    do {
      c = code();
    } while (rooms.has(c));

    const room = {
      code: c,
      status: 'waiting',
      players: new Map(),
      weapons: new Map(),
      createdAt: now(),
      private: true,
      winner: null
    };

    rooms.set(c, room);
    joinRoom(socket, room);
  });

  socket.on('room:bot', () => {
    let c;

    do {
      c = code();
    } while (rooms.has(c));

    const room = {
      code: c,
      status: 'waiting',
      players: new Map(),
      weapons: new Map(),
      createdAt: now(),
      private: true,
      bot: true,
      winner: null
    };

    rooms.set(c, room);
    joinRoom(socket, room);
  });

  socket.on('room:join', raw => {
    const c = String(raw?.code || '').trim().toUpperCase();
    const room = rooms.get(c);

    if (!room) return reject(socket, 'Room code not found.');

    if (room.status !== 'waiting' || room.players.size >= 2) {
      return reject(socket, 'This room is already in a match.');
    }

    joinRoom(socket, room);
  });

  socket.on('match:find', () => {
    let room = [...rooms.values()].find(
      r => r.status === 'waiting' && r.players.size === 1 && !r.private
    );

    if (!room) {
      room = {
        code: code(),
        status: 'waiting',
        players: new Map(),
        weapons: new Map(),
        createdAt: now(),
        private: false,
        winner: null
      };

      rooms.set(room.code, room);
    }

    joinRoom(socket, room);
  });

  socket.on('input:move', data => {
    const r = getMatch(socket);
    const p = r?.players.get(socket.id);

    if (!p || r.status !== 'playing' || now() < p.stunUntil) return;

    const t = now();

    if (t - p.lastMove < 35) return;

    const x = clamp(Number(data?.x) || 0, -1, 1);
    const z = clamp(Number(data?.z) || 0, -1, 1);

    const mag = Math.hypot(x, z) || 1;
    const speed = 4.8;
    const dt = clamp((t - (p.lastMove || t - 50)) / 1000, 0.035, 0.10);

    p.x = clamp(p.x + x / mag * speed * dt, -8.5, 8.5);
    p.z = clamp(p.z + z / mag * speed * dt, -8.5, 8.5);

    if (Number.isFinite(data?.yaw)) p.yaw = data.yaw;

    p.lastMove = t;
  });

  socket.on('action:block', data => {
    const r = getMatch(socket);
    const p = r?.players.get(socket.id);

    if (!p || r.status !== 'playing') return;

    const t = now();
    const active = !!data?.active;

    if (active && !p.blocking) p.parryUntil = t + 190;

    p.blocking = active;
    emitState(r);
  });

  socket.on('action:dodge', () => {
    const r = getMatch(socket);
    const p = r?.players.get(socket.id);

    if (!p || r.status !== 'playing' || now() - p.lastDodge < 850 || now() < p.stunUntil) return;

    const t = now();

    p.dodgeUntil = t + 330;
    p.lastDodge = t;

    p.x = clamp(p.x + Math.sin(p.yaw) * 0.9, -8.5, 8.5);
    p.z = clamp(p.z + Math.cos(p.yaw) * 0.9, -8.5, 8.5);

    emitState(r);
  });

  socket.on('action:jump', () => {
    const r = getMatch(socket);
    const p = r?.players.get(socket.id);

    if (!p || r.status !== 'playing' || now() - p.lastJump < 700) return;

    p.lastJump = now();

    io.to(r.code).emit('event:jump', { id: p.id });
  });

  socket.on('action:attack', data => {
    const r = getMatch(socket);
    const p = r?.players.get(socket.id);

    if (!p || r.status !== 'playing' || !p.alive) return;

    const t = now();

    if (t - p.lastAttack < 560 || t < p.stunUntil) return;

    const target = opponent(r, p);

    if (!target) return;

    p.lastAttack = t;
    p.attackUntil = t + 360;
    p.attackId++;

    p.attackKind = data?.kind === 'heavy' ? 'heavy' : 'slash';

    const range = p.weapon ? 2.65 : 1.45;
    const d = dist2(p, target);

    const forward = {
      x: Math.sin(p.yaw),
      z: Math.cos(p.yaw)
    };

    const dx = target.x - p.x;
    const dz = target.z - p.z;

    const facing = (forward.x * dx + forward.z * dz) /
      (Math.hypot(dx, dz) || 1);

    if (d > range || facing < 0.35 || t < target.dodgeUntil) {
      io.to(r.code).emit('event:attack', {
        id: p.id,
        hit: false,
        attackId: p.attackId
      });

      return;
    }

    if (target.bot && target.weapon && t > target.stunUntil) {
      const read = p.attackId % 4;

      target.blocking = read !== 1;
      target.parryUntil = read === 0 ? t + 115 : 0;
    }

    if (target.blocking && t > target.parryUntil) {
      if (target.bot) target.blocking = false;

      io.to(r.code).emit('event:blocked', {
        attacker: p.id,
        defender: target.id
      });

      return;
    }

    if (target.blocking && t <= target.parryUntil) {
      if (target.bot) target.blocking = false;

      p.stunUntil = t + 850;
      target.riposteUntil = t + 850;

      io.to(r.code).emit('event:parry', {
        attacker: p.id,
        defender: target.id
      });

      emitState(r);
      return;
    }

    const aimY = clamp(Number(data?.aimY) || 1.2, 0.15, 2.25);

    const hitboxes = [
      { part: 'head', y: 1.98, r: 0.19 },
      { part: 'body', y: 1.28, r: 0.48 },
      { part: 'arms', y: 1.22, r: 0.22 },
      { part: 'legs', y: 0.43, r: 0.29 }
    ];

    const nearest = hitboxes
      .map(h => ({ ...h, error: Math.abs(aimY - h.y) }))
      .sort((a, b) => a.error - b.error)[0];

    const body = nearest.error <= nearest.r ? nearest.part : 'body';

    const damage = body === 'head' ? 150 :
      body === 'arms' ? 20 :
      body === 'legs' ? 20 : 35;

    const critical = t < p.riposteUntil && p.weapon && body === 'arms';

    target.hp = Math.max(0, target.hp - damage);

    if (critical && target.weapon) {
      target.weapon = false;

      const wid = target.weaponId;

      const wp = {
        id: wid,
        owner: target.id,
        x: target.x + Math.sin(target.yaw) * 0.6,
        y: 0.65,
        z: target.z + Math.cos(target.yaw) * 0.6,
        vx: Math.sin(target.yaw) * 2.2,
        vz: Math.cos(target.yaw) * 2.2,
        grounded: false,
        droppedAt: t
      };

      r.weapons.set(wid, wp);
      target.weaponPos = { x: wp.x, y: wp.y, z: wp.z };

      target.stunUntil = t + 1050;

      io.to(r.code).emit('event:disarm', {
        playerId: target.id,
        weapon: wp,
        critical: true
      });
    }

    io.to(r.code).emit('event:hit', {
      attacker: p.id,
      defender: target.id,
      body,
      damage,
      critical,
      remaining: target.hp
    });

    if (target.hp <= 0) {
      target.alive = false;
      finish(r, p.id);
    } else {
      emitState(r);
    }
  });

  socket.on('weapon:pickup', data => {
    const r = getMatch(socket);
    const p = r?.players.get(socket.id);

    if (!p || r.status !== 'playing' || p.weapon) return;

    const w = r.weapons.get(String(data?.id || ''));

    if (!w || dist2(p, w) > 2.0) {
      return reject(socket, 'Move closer to the dropped sword.');
    }

    p.weapon = true;
    p.weaponId = w.id;
    p.weaponPos = null;

    r.weapons.delete(w.id);

    io.to(r.code).emit('event:pickup', {
      playerId: p.id,
      weaponId: w.id
    });

    emitState(r);
  });

  socket.on('disconnect', reason => {
    console.log('Player disconnected:', socket.id, reason);

    const c = sockets.get(socket.id);
    const r = c && rooms.get(c);

    sockets.delete(socket.id);

    if (!r) return;

    r.players.delete(socket.id);

    io.to(c).emit('match:opponent-left');

    if (r.bot || r.players.size === 0) {
      rooms.delete(c);
    } else {
      r.status = 'finished';
      r.winner = [...r.players.keys()][0];
      emitState(r);
    }
  });

  socket.on('error', error => {
    console.error('Socket error:', error.message);
  });
});

setInterval(() => {
  const t = now();

  for (const r of rooms.values()) {
    if (r.bot && r.status === 'playing') {
      const bot = r.players.get('ARENA_AI');
      const human = [...r.players.values()].find(p => !p.bot);

      if (bot && human && bot.alive && human.alive) {
        const dx = human.x - bot.x;
        const dz = human.z - bot.z;
        const d = Math.hypot(dx, dz) || 1;

        if (!bot.weapon) {
          const dropped = [...r.weapons.values()].find(
            w => w.owner === bot.id && dist2(bot, w) < 1.65
          );

          if (dropped) {
            bot.weapon = true;
            bot.weaponId = dropped.id;
            bot.weaponPos = null;

            r.weapons.delete(dropped.id);

            io.to(r.code).emit('event:pickup', {
              playerId: bot.id,
              weaponId: dropped.id
            });
          }
        }

        bot.yaw = Math.atan2(dx, dz);

        const think = bot.aiThinkAt || 0;

        if (t >= think) {
          bot.aiThinkAt = t + 115;

          if (d > (bot.weapon ? 2.05 : 1.15)) {
            const speed = 3.9;

            bot.x = clamp(bot.x + dx / d * speed * 0.115, -8.5, 8.5);
            bot.z = clamp(bot.z + dz / d * speed * 0.115, -8.5, 8.5);

            bot.blocking = false;
          } else if (d < 1.35) {
            const side = Math.floor(t / 700) % 2 ? 1 : -1;

            bot.x = clamp(bot.x + (-dz / d) * side * 0.18, -8.5, 8.5);
            bot.z = clamp(bot.z + (dx / d) * side * 0.18, -8.5, 8.5);
          }

          if (d < (bot.weapon ? 2.7 : 1.55) &&
              t - bot.lastAttack > 760 &&
              t > bot.stunUntil) {
            bot.lastAttack = t;
            bot.attackId++;
            bot.attackUntil = t + 340;

            const aimed = human.blocking && t <= human.parryUntil;

            if (aimed) {
              bot.stunUntil = t + 720;
              human.riposteUntil = t + 850;

              io.to(r.code).emit('event:parry', {
                attacker: bot.id,
                defender: human.id
              });
            } else if (human.blocking) {
              io.to(r.code).emit('event:blocked', {
                attacker: bot.id,
                defender: human.id
              });
            } else if (t >= human.dodgeUntil) {
              const part = 'body';
              const damage = 35;

              human.hp = Math.max(0, human.hp - damage);

              io.to(r.code).emit('event:hit', {
                attacker: bot.id,
                defender: human.id,
                body: part,
                damage,
                critical: false,
                remaining: human.hp
              });

              if (human.hp <= 0) {
                human.alive = false;
                finish(r, bot.id);
              }
            }
          }

          bot.blocking =
            d < 2.35 &&
            t - human.lastAttack < 240 &&
            t > bot.stunUntil;

          if (bot.blocking && !bot._wasBlocking) {
            bot.parryUntil = t + 155;
          }

          bot._wasBlocking = bot.blocking;
        }
      }
    }

    for (const [id, w] of r.weapons) {
      if (!w.grounded) {
        w.vy = (w.vy || 0) - 9.8 * 0.05;
        w.y = Math.max(0.18, w.y + (w.vy || 0) * 0.05);

        w.x += w.vx * 0.05;
        w.z += w.vz * 0.05;

        w.vx *= 0.88;
        w.vz *= 0.88;

        if (w.y <= 0.18) {
          w.grounded = true;
          w.vy = 0;
          w.vx = 0;
          w.vz = 0;
        }
      }
    }

    if (r.status === 'playing') emitState(r);

    if (r.status === 'waiting' && t - r.createdAt > 15 * 60 * 1000) {
      rooms.delete(r.code);
    }
  }
}, 50);

io.engine.on('connection_error', err => {
  console.error('Socket.IO connection error:', err.message);
});

httpServer.listen(PORT, '0.0.0.0', () => {
  console.log(`Kings of the Arena server listening on :${PORT}`);
});

import { resolve } from 'node:path';
import express from 'express';
import { createServer } from 'node:http';
import { Server } from 'socket.io';
import { randomBytes } from 'node:crypto';

const app = express();
const httpServer = createServer(app);

const PORT = Number(process.env.PORT || 3001);
const CLIENT_ORIGIN = process.env.CLIENT_ORIGIN || '*';

app.use(express.static(resolve('dist')));

app.get('/health', (_, res) => {
  res.status(200).json({
    ok: true,
    game: 'Kings of the Arena',
    protocol: 1,
    server: 'online'
  });
});

const io = new Server(httpServer, {
  cors: {
    origin: CLIENT_ORIGIN === '*'
      ? '*'
      : CLIENT_ORIGIN.split(',').map(url => url.trim()),
    methods: ['GET', 'POST']
  },
  transports: ['websocket', 'polling'],
  pingInterval: 5000,
  pingTimeout: 10000
});

const rooms = new Map();
const sockets = new Map();

const now = () => Date.now();
const code = () => randomBytes(3).toString('hex').toUpperCase();
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const dist2 = (a, b) => Math.hypot(a.x - b.x, a.z - b.z);

function player(id, slot) {
  return {
    id,
    slot,
    bot: id === 'ARENA_AI',
    x: slot === 0 ? -2.2 : 2.2,
    z: 0,
    yaw: slot === 0 ? Math.PI / 2 : -Math.PI / 2,
    hp: 200,
    alive: true,
    blocking: false,
    parryUntil: 0,
    riposteUntil: 0,
    attackUntil: 0,
    attackId: 0,
    attackKind: 'slash',
    dodgeUntil: 0,
    stunUntil: 0,
    weapon: true,
    weaponId: `${id}-sword`,
    weaponPos: null,
    lastMove: 0,
    lastAttack: 0,
    lastDodge: 0,
    lastJump: 0
  };
}

function publicPlayer(p) {
  const {
    lastMove,
    lastAttack,
    lastDodge,
    lastJump,
    aiThinkAt,
    _wasBlocking,
    ...visible
  } = p;

  return visible;
}

function snapshot(room) {
  return {
    code: room.code,
    status: room.status,
    players: [...room.players.values()].map(publicPlayer),
    weapons: [...room.weapons.values()],
    winner: room.winner || null,
    serverTime: now()
  };
}

function emitState(room) {
  io.to(room.code).emit('state', snapshot(room));
}

function finish(room, winner) {
  if (room.status === 'finished') return;

  room.status = 'finished';
  room.winner = winner;

  emitState(room);

  io.to(room.code).emit('match:result', {
    winner,
    reason: 'knockout'
  });
}

function joinRoom(socket, room) {
  if (room.players.size >= 2) {
    socket.emit('error:game', 'Room is full.');
    return;
  }

  const p = player(socket.id, 0);

  room.players.set(socket.id, p);
  sockets.set(socket.id, room.code);

  socket.join(room.code);

  socket.emit('match:joined', {
    roomCode: room.code,
    playerId: socket.id,
    slot: p.slot
  });

  if (room.bot) {
    const bot = player('ARENA_AI', 1);

    room.players.set(bot.id, bot);
    room.status = 'playing';
    room.startedAt = now();

    io.to(room.code).emit('match:start', snapshot(room));
  } else if (room.players.size === 2) {
    room.status = 'playing';
    room.startedAt = now();

    io.to(room.code).emit('match:start', snapshot(room));
  }

  emitState(room);
}

function getMatch(socket) {
  const id = sockets.get(socket.id);
  return id ? rooms.get(id) : null;
}

function opponent(room, p) {
  return [...room.players.values()].find(x => x.id !== p.id);
}

function reject(socket, reason) {
  socket.emit('action:rejected', { reason });
}

io.on('connection', socket => {
  console.log('Player connected:', socket.id);

  socket.emit('server:ready', {
    connected: true,
    game: 'Kings of the Arena'
  });

  socket.on('room:create', () => {
    let c;

    do {
      c = code();
    } while (rooms.has(c));

    const room = {
      code: c,
      status: 'waiting',
      players: new Map(),
      weapons: new Map(),
      createdAt: now(),
      private: true,
      winner: null
    };

    rooms.set(c, room);
    joinRoom(socket, room);
  });

  socket.on('room:bot', () => {
    let c;

    do {
      c = code();
    } while (rooms.has(c));

    const room = {
      code: c,
      status: 'waiting',
      players: new Map(),
      weapons: new Map(),
      createdAt: now(),
      private: true,
      bot: true,
      winner: null
    };

    rooms.set(c, room);
    joinRoom(socket, room);
  });

  socket.on('room:join', raw => {
    const c = String(raw?.code || '').trim().toUpperCase();
    const room = rooms.get(c);

    if (!room) return reject(socket, 'Room code not found.');

    if (room.status !== 'waiting' || room.players.size >= 2) {
      return reject(socket, 'This room is already in a match.');
    }

    joinRoom(socket, room);
  });

  socket.on('match:find', () => {
    let room = [...rooms.values()].find(
      r => r.status === 'waiting' && r.players.size === 1 && !r.private
    );

    if (!room) {
      room = {
        code: code(),
        status: 'waiting',
        players: new Map(),
        weapons: new Map(),
        createdAt: now(),
        private: false,
        winner: null
      };

      rooms.set(room.code, room);
    }

    joinRoom(socket, room);
  });

  socket.on('input:move', data => {
    const r = getMatch(socket);
    const p = r?.players.get(socket.id);

    if (!p || r.status !== 'playing' || now() < p.stunUntil) return;

    const t = now();

    if (t - p.lastMove < 35) return;

    const x = clamp(Number(data?.x) || 0, -1, 1);
    const z = clamp(Number(data?.z) || 0, -1, 1);

    const mag = Math.hypot(x, z) || 1;
    const speed = 4.8;
    const dt = clamp((t - (p.lastMove || t - 50)) / 1000, 0.035, 0.10);

    p.x = clamp(p.x + x / mag * speed * dt, -8.5, 8.5);
    p.z = clamp(p.z + z / mag * speed * dt, -8.5, 8.5);

    if (Number.isFinite(data?.yaw)) p.yaw = data.yaw;

    p.lastMove = t;
  });

  socket.on('action:block', data => {
    const r = getMatch(socket);
    const p = r?.players.get(socket.id);

    if (!p || r.status !== 'playing') return;

    const t = now();
    const active = !!data?.active;

    if (active && !p.blocking) p.parryUntil = t + 190;

    p.blocking = active;
    emitState(r);
  });

  socket.on('action:dodge', () => {
    const r = getMatch(socket);
    const p = r?.players.get(socket.id);

    if (!p || r.status !== 'playing' || now() - p.lastDodge < 850 || now() < p.stunUntil) return;

    const t = now();

    p.dodgeUntil = t + 330;
    p.lastDodge = t;

    p.x = clamp(p.x + Math.sin(p.yaw) * 0.9, -8.5, 8.5);
    p.z = clamp(p.z + Math.cos(p.yaw) * 0.9, -8.5, 8.5);

    emitState(r);
  });

  socket.on('action:jump', () => {
    const r = getMatch(socket);
    const p = r?.players.get(socket.id);

    if (!p || r.status !== 'playing' || now() - p.lastJump < 700) return;

    p.lastJump = now();

    io.to(r.code).emit('event:jump', { id: p.id });
  });

  socket.on('action:attack', data => {
    const r = getMatch(socket);
    const p = r?.players.get(socket.id);

    if (!p || r.status !== 'playing' || !p.alive) return;

    const t = now();

    if (t - p.lastAttack < 560 || t < p.stunUntil) return;

    const target = opponent(r, p);

    if (!target) return;

    p.lastAttack = t;
    p.attackUntil = t + 360;
    p.attackId++;

    p.attackKind = data?.kind === 'heavy' ? 'heavy' : 'slash';

    const range = p.weapon ? 2.65 : 1.45;
    const d = dist2(p, target);

    const forward = {
      x: Math.sin(p.yaw),
      z: Math.cos(p.yaw)
    };

    const dx = target.x - p.x;
    const dz = target.z - p.z;

    const facing = (forward.x * dx + forward.z * dz) /
      (Math.hypot(dx, dz) || 1);

    if (d > range || facing < 0.35 || t < target.dodgeUntil) {
      io.to(r.code).emit('event:attack', {
        id: p.id,
        hit: false,
        attackId: p.attackId
      });

      return;
    }

    if (target.bot && target.weapon && t > target.stunUntil) {
      const read = p.attackId % 4;

      target.blocking = read !== 1;
      target.parryUntil = read === 0 ? t + 115 : 0;
    }

    if (target.blocking && t > target.parryUntil) {
      if (target.bot) target.blocking = false;

      io.to(r.code).emit('event:blocked', {
        attacker: p.id,
        defender: target.id
      });

      return;
    }

    if (target.blocking && t <= target.parryUntil) {
      if (target.bot) target.blocking = false;

      p.stunUntil = t + 850;
      target.riposteUntil = t + 850;

      io.to(r.code).emit('event:parry', {
        attacker: p.id,
        defender: target.id
      });

      emitState(r);
      return;
    }

    const aimY = clamp(Number(data?.aimY) || 1.2, 0.15, 2.25);

    const hitboxes = [
      { part: 'head', y: 1.98, r: 0.19 },
      { part: 'body', y: 1.28, r: 0.48 },
      { part: 'arms', y: 1.22, r: 0.22 },
      { part: 'legs', y: 0.43, r: 0.29 }
    ];

    const nearest = hitboxes
      .map(h => ({ ...h, error: Math.abs(aimY - h.y) }))
      .sort((a, b) => a.error - b.error)[0];

    const body = nearest.error <= nearest.r ? nearest.part : 'body';

    const damage = body === 'head' ? 150 :
      body === 'arms' ? 20 :
      body === 'legs' ? 20 : 35;

    const critical = t < p.riposteUntil && p.weapon && body === 'arms';

    target.hp = Math.max(0, target.hp - damage);

    if (critical && target.weapon) {
      target.weapon = false;

      const wid = target.weaponId;

      const wp = {
        id: wid,
        owner: target.id,
        x: target.x + Math.sin(target.yaw) * 0.6,
        y: 0.65,
        z: target.z + Math.cos(target.yaw) * 0.6,
        vx: Math.sin(target.yaw) * 2.2,
        vz: Math.cos(target.yaw) * 2.2,
        grounded: false,
        droppedAt: t
      };

      r.weapons.set(wid, wp);
      target.weaponPos = { x: wp.x, y: wp.y, z: wp.z };

      target.stunUntil = t + 1050;

      io.to(r.code).emit('event:disarm', {
        playerId: target.id,
        weapon: wp,
        critical: true
      });
    }

    io.to(r.code).emit('event:hit', {
      attacker: p.id,
      defender: target.id,
      body,
      damage,
      critical,
      remaining: target.hp
    });

    if (target.hp <= 0) {
      target.alive = false;
      finish(r, p.id);
    } else {
      emitState(r);
    }
  });

  socket.on('weapon:pickup', data => {
    const r = getMatch(socket);
    const p = r?.players.get(socket.id);

    if (!p || r.status !== 'playing' || p.weapon) return;

    const w = r.weapons.get(String(data?.id || ''));

    if (!w || dist2(p, w) > 2.0) {
      return reject(socket, 'Move closer to the dropped sword.');
    }

    p.weapon = true;
    p.weaponId = w.id;
    p.weaponPos = null;

    r.weapons.delete(w.id);

    io.to(r.code).emit('event:pickup', {
      playerId: p.id,
      weaponId: w.id
    });

    emitState(r);
  });

  socket.on('disconnect', reason => {
    console.log('Player disconnected:', socket.id, reason);

    const c = sockets.get(socket.id);
    const r = c && rooms.get(c);

    sockets.delete(socket.id);

    if (!r) return;

    r.players.delete(socket.id);

    io.to(c).emit('match:opponent-left');

    if (r.bot || r.players.size === 0) {
      rooms.delete(c);
    } else {
      r.status = 'finished';
      r.winner = [...r.players.keys()][0];
      emitState(r);
    }
  });

  socket.on('error', error => {
    console.error('Socket error:', error.message);
  });
});

setInterval(() => {
  const t = now();

  for (const r of rooms.values()) {
    if (r.bot && r.status === 'playing') {
      const bot = r.players.get('ARENA_AI');
      const human = [...r.players.values()].find(p => !p.bot);

      if (bot && human && bot.alive && human.alive) {
        const dx = human.x - bot.x;
        const dz = human.z - bot.z;
        const d = Math.hypot(dx, dz) || 1;

        if (!bot.weapon) {
          const dropped = [...r.weapons.values()].find(
            w => w.owner === bot.id && dist2(bot, w) < 1.65
          );

          if (dropped) {
            bot.weapon = true;
            bot.weaponId = dropped.id;
            bot.weaponPos = null;

            r.weapons.delete(dropped.id);

            io.to(r.code).emit('event:pickup', {
              playerId: bot.id,
              weaponId: dropped.id
            });
          }
        }

        bot.yaw = Math.atan2(dx, dz);

        const think = bot.aiThinkAt || 0;

        if (t >= think) {
          bot.aiThinkAt = t + 115;

          if (d > (bot.weapon ? 2.05 : 1.15)) {
            const speed = 3.9;

            bot.x = clamp(bot.x + dx / d * speed * 0.115, -8.5, 8.5);
            bot.z = clamp(bot.z + dz / d * speed * 0.115, -8.5, 8.5);

            bot.blocking = false;
          } else if (d < 1.35) {
            const side = Math.floor(t / 700) % 2 ? 1 : -1;

            bot.x = clamp(bot.x + (-dz / d) * side * 0.18, -8.5, 8.5);
            bot.z = clamp(bot.z + (dx / d) * side * 0.18, -8.5, 8.5);
          }

          if (d < (bot.weapon ? 2.7 : 1.55) &&
              t - bot.lastAttack > 760 &&
              t > bot.stunUntil) {
            bot.lastAttack = t;
            bot.attackId++;
            bot.attackUntil = t + 340;

            const aimed = human.blocking && t <= human.parryUntil;

            if (aimed) {
              bot.stunUntil = t + 720;
              human.riposteUntil = t + 850;

              io.to(r.code).emit('event:parry', {
                attacker: bot.id,
                defender: human.id
              });
            } else if (human.blocking) {
              io.to(r.code).emit('event:blocked', {
                attacker: bot.id,
                defender: human.id
              });
            } else if (t >= human.dodgeUntil) {
              const part = 'body';
              const damage = 35;

              human.hp = Math.max(0, human.hp - damage);

              io.to(r.code).emit('event:hit', {
                attacker: bot.id,
                defender: human.id,
                body: part,
                damage,
                critical: false,
                remaining: human.hp
              });

              if (human.hp <= 0) {
                human.alive = false;
                finish(r, bot.id);
              }
            }
          }

          bot.blocking =
            d < 2.35 &&
            t - human.lastAttack < 240 &&
            t > bot.stunUntil;

          if (bot.blocking && !bot._wasBlocking) {
            bot.parryUntil = t + 155;
          }

          bot._wasBlocking = bot.blocking;
        }
      }
    }

    for (const [id, w] of r.weapons) {
      if (!w.grounded) {
        w.vy = (w.vy || 0) - 9.8 * 0.05;
        w.y = Math.max(0.18, w.y + (w.vy || 0) * 0.05);

        w.x += w.vx * 0.05;
        w.z += w.vz * 0.05;

        w.vx *= 0.88;
        w.vz *= 0.88;

        if (w.y <= 0.18) {
          w.grounded = true;
          w.vy = 0;
          w.vx = 0;
          w.vz = 0;
        }
      }
    }

    if (r.status === 'playing') emitState(r);

    if (r.status === 'waiting' && t - r.createdAt > 15 * 60 * 1000) {
      rooms.delete(r.code);
    }
  }
}, 50);

io.engine.on('connection_error', err => {
  console.error('Socket.IO connection error:', err.message);
});

httpServer.listen(PORT, '0.0.0.0', () => {
  console.log(`Kings of the Arena server listening on :${PORT}`);
});

import { resolve } from 'node:path';
import express from 'express';
import { createServer } from 'node:http';
import { Server } from 'socket.io';
import { randomBytes } from 'node:crypto';

const app = express();
const httpServer = createServer(app);

const PORT = Number(process.env.PORT || 3001);
const CLIENT_ORIGIN = process.env.CLIENT_ORIGIN || '*';

app.use(express.static(resolve('dist')));

app.get('/health', (_, res) => {
  res.status(200).json({
    ok: true,
    game: 'Kings of the Arena',
    protocol: 1,
    server: 'online'
  });
});

const io = new Server(httpServer, {
  cors: {
    origin: CLIENT_ORIGIN === '*'
      ? '*'
      : CLIENT_ORIGIN.split(',').map(url => url.trim()),
    methods: ['GET', 'POST']
  },
  transports: ['websocket', 'polling'],
  pingInterval: 5000,
  pingTimeout: 10000
});

const rooms = new Map();
const sockets = new Map();

const now = () => Date.now();
const code = () => randomBytes(3).toString('hex').toUpperCase();
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const dist2 = (a, b) => Math.hypot(a.x - b.x, a.z - b.z);

function player(id, slot) {
  return {
    id,
    slot,
    bot: id === 'ARENA_AI',
    x: slot === 0 ? -2.2 : 2.2,
    z: 0,
    yaw: slot === 0 ? Math.PI / 2 : -Math.PI / 2,
    hp: 200,
    alive: true,
    blocking: false,
    parryUntil: 0,
    riposteUntil: 0,
    attackUntil: 0,
    attackId: 0,
    attackKind: 'slash',
    dodgeUntil: 0,
    stunUntil: 0,
    weapon: true,
    weaponId: `${id}-sword`,
    weaponPos: null,
    lastMove: 0,
    lastAttack: 0,
    lastDodge: 0,
    lastJump: 0
  };
}

function publicPlayer(p) {
  const {
    lastMove,
    lastAttack,
    lastDodge,
    lastJump,
    aiThinkAt,
    _wasBlocking,
    ...visible
  } = p;

  return visible;
}

function snapshot(room) {
  return {
    code: room.code,
    status: room.status,
    players: [...room.players.values()].map(publicPlayer),
    weapons: [...room.weapons.values()],
    winner: room.winner || null,
    serverTime: now()
  };
}

function emitState(room) {
  io.to(room.code).emit('state', snapshot(room));
}

function finish(room, winner) {
  if (room.status === 'finished') return;

  room.status = 'finished';
  room.winner = winner;

  emitState(room);

  io.to(room.code).emit('match:result', {
    winner,
    reason: 'knockout'
  });
}

function joinRoom(socket, room) {
  if (room.players.size >= 2) {
    socket.emit('error:game', 'Room is full.');
    return;
  }

  const p = player(socket.id, 0);

  room.players.set(socket.id, p);
  sockets.set(socket.id, room.code);

  socket.join(room.code);

  socket.emit('match:joined', {
    roomCode: room.code,
    playerId: socket.id,
    slot: p.slot
  });

  if (room.bot) {
    const bot = player('ARENA_AI', 1);

    room.players.set(bot.id, bot);
    room.status = 'playing';
    room.startedAt = now();

    io.to(room.code).emit('match:start', snapshot(room));
  } else if (room.players.size === 2) {
    room.status = 'playing';
    room.startedAt = now();

    io.to(room.code).emit('match:start', snapshot(room));
  }

  emitState(room);
}

function getMatch(socket) {
  const id = sockets.get(socket.id);
  return id ? rooms.get(id) : null;
}

function opponent(room, p) {
  return [...room.players.values()].find(x => x.id !== p.id);
}

function reject(socket, reason) {
  socket.emit('action:rejected', { reason });
}

io.on('connection', socket => {
  console.log('Player connected:', socket.id);

  socket.emit('server:ready', {
    connected: true,
    game: 'Kings of the Arena'
  });

  socket.on('room:create', () => {
    let c;

    do {
      c = code();
    } while (rooms.has(c));

    const room = {
      code: c,
      status: 'waiting',
      players: new Map(),
      weapons: new Map(),
      createdAt: now(),
      private: true,
      winner: null
    };

    rooms.set(c, room);
    joinRoom(socket, room);
  });

  socket.on('room:bot', () => {
    let c;

    do {
      c = code();
    } while (rooms.has(c));

    const room = {
      code: c,
      status: 'waiting',
      players: new Map(),
      weapons: new Map(),
      createdAt: now(),
      private: true,
      bot: true,
      winner: null
    };

    rooms.set(c, room);
    joinRoom(socket, room);
  });

  socket.on('room:join', raw => {
    const c = String(raw?.code || '').trim().toUpperCase();
    const room = rooms.get(c);

    if (!room) return reject(socket, 'Room code not found.');

    if (room.status !== 'waiting' || room.players.size >= 2) {
      return reject(socket, 'This room is already in a match.');
    }

    joinRoom(socket, room);
  });

  socket.on('match:find', () => {
    let room = [...rooms.values()].find(
      r => r.status === 'waiting' && r.players.size === 1 && !r.private
    );

    if (!room) {
      room = {
        code: code(),
        status: 'waiting',
        players: new Map(),
        weapons: new Map(),
        createdAt: now(),
        private: false,
        winner: null
      };

      rooms.set(room.code, room);
    }

    joinRoom(socket, room);
  });

  socket.on('input:move', data => {
    const r = getMatch(socket);
    const p = r?.players.get(socket.id);

    if (!p || r.status !== 'playing' || now() < p.stunUntil) return;

    const t = now();

    if (t - p.lastMove < 35) return;

    const x = clamp(Number(data?.x) || 0, -1, 1);
    const z = clamp(Number(data?.z) || 0, -1, 1);

    const mag = Math.hypot(x, z) || 1;
    const speed = 4.8;
    const dt = clamp((t - (p.lastMove || t - 50)) / 1000, 0.035, 0.10);

    p.x = clamp(p.x + x / mag * speed * dt, -8.5, 8.5);
    p.z = clamp(p.z + z / mag * speed * dt, -8.5, 8.5);

    if (Number.isFinite(data?.yaw)) p.yaw = data.yaw;

    p.lastMove = t;
  });

  socket.on('action:block', data => {
    const r = getMatch(socket);
    const p = r?.players.get(socket.id);

    if (!p || r.status !== 'playing') return;

    const t = now();
    const active = !!data?.active;

    if (active && !p.blocking) p.parryUntil = t + 190;

    p.blocking = active;
    emitState(r);
  });

  socket.on('action:dodge', () => {
    const r = getMatch(socket);
    const p = r?.players.get(socket.id);

    if (!p || r.status !== 'playing' || now() - p.lastDodge < 850 || now() < p.stunUntil) return;

    const t = now();

    p.dodgeUntil = t + 330;
    p.lastDodge = t;

    p.x = clamp(p.x + Math.sin(p.yaw) * 0.9, -8.5, 8.5);
    p.z = clamp(p.z + Math.cos(p.yaw) * 0.9, -8.5, 8.5);

    emitState(r);
  });

  socket.on('action:jump', () => {
    const r = getMatch(socket);
    const p = r?.players.get(socket.id);

    if (!p || r.status !== 'playing' || now() - p.lastJump < 700) return;

    p.lastJump = now();

    io.to(r.code).emit('event:jump', { id: p.id });
  });

  socket.on('action:attack', data => {
    const r = getMatch(socket);
    const p = r?.players.get(socket.id);

    if (!p || r.status !== 'playing' || !p.alive) return;

    const t = now();

    if (t - p.lastAttack < 560 || t < p.stunUntil) return;

    const target = opponent(r, p);

    if (!target) return;

    p.lastAttack = t;
    p.attackUntil = t + 360;
    p.attackId++;

    p.attackKind = data?.kind === 'heavy' ? 'heavy' : 'slash';

    const range = p.weapon ? 2.65 : 1.45;
    const d = dist2(p, target);

    const forward = {
      x: Math.sin(p.yaw),
      z: Math.cos(p.yaw)
    };

    const dx = target.x - p.x;
    const dz = target.z - p.z;

    const facing = (forward.x * dx + forward.z * dz) /
      (Math.hypot(dx, dz) || 1);

    if (d > range || facing < 0.35 || t < target.dodgeUntil) {
      io.to(r.code).emit('event:attack', {
        id: p.id,
        hit: false,
        attackId: p.attackId
      });

      return;
    }

    if (target.bot && target.weapon && t > target.stunUntil) {
      const read = p.attackId % 4;

      target.blocking = read !== 1;
      target.parryUntil = read === 0 ? t + 115 : 0;
    }

    if (target.blocking && t > target.parryUntil) {
      if (target.bot) target.blocking = false;

      io.to(r.code).emit('event:blocked', {
        attacker: p.id,
        defender: target.id
      });

      return;
    }

    if (target.blocking && t <= target.parryUntil) {
      if (target.bot) target.blocking = false;

      p.stunUntil = t + 850;
      target.riposteUntil = t + 850;

      io.to(r.code).emit('event:parry', {
        attacker: p.id,
        defender: target.id
      });

      emitState(r);
      return;
    }

    const aimY = clamp(Number(data?.aimY) || 1.2, 0.15, 2.25);

    const hitboxes = [
      { part: 'head', y: 1.98, r: 0.19 },
      { part: 'body', y: 1.28, r: 0.48 },
      { part: 'arms', y: 1.22, r: 0.22 },
      { part: 'legs', y: 0.43, r: 0.29 }
    ];

    const nearest = hitboxes
      .map(h => ({ ...h, error: Math.abs(aimY - h.y) }))
      .sort((a, b) => a.error - b.error)[0];

    const body = nearest.error <= nearest.r ? nearest.part : 'body';

    const damage = body === 'head' ? 150 :
      body === 'arms' ? 20 :
      body === 'legs' ? 20 : 35;

    const critical = t < p.riposteUntil && p.weapon && body === 'arms';

    target.hp = Math.max(0, target.hp - damage);

    if (critical && target.weapon) {
      target.weapon = false;

      const wid = target.weaponId;

      const wp = {
        id: wid,
        owner: target.id,
        x: target.x + Math.sin(target.yaw) * 0.6,
        y: 0.65,
        z: target.z + Math.cos(target.yaw) * 0.6,
        vx: Math.sin(target.yaw) * 2.2,
        vz: Math.cos(target.yaw) * 2.2,
        grounded: false,
        droppedAt: t
      };

      r.weapons.set(wid, wp);
      target.weaponPos = { x: wp.x, y: wp.y, z: wp.z };

      target.stunUntil = t + 1050;

      io.to(r.code).emit('event:disarm', {
        playerId: target.id,
        weapon: wp,
        critical: true
      });
    }

    io.to(r.code).emit('event:hit', {
      attacker: p.id,
      defender: target.id,
      body,
      damage,
      critical,
      remaining: target.hp
    });

    if (target.hp <= 0) {
      target.alive = false;
      finish(r, p.id);
    } else {
      emitState(r);
    }
  });

  socket.on('weapon:pickup', data => {
    const r = getMatch(socket);
    const p = r?.players.get(socket.id);

    if (!p || r.status !== 'playing' || p.weapon) return;

    const w = r.weapons.get(String(data?.id || ''));

    if (!w || dist2(p, w) > 2.0) {
      return reject(socket, 'Move closer to the dropped sword.');
    }

    p.weapon = true;
    p.weaponId = w.id;
    p.weaponPos = null;

    r.weapons.delete(w.id);

    io.to(r.code).emit('event:pickup', {
      playerId: p.id,
      weaponId: w.id
    });

    emitState(r);
  });

  socket.on('disconnect', reason => {
    console.log('Player disconnected:', socket.id, reason);

    const c = sockets.get(socket.id);
    const r = c && rooms.get(c);

    sockets.delete(socket.id);

    if (!r) return;

    r.players.delete(socket.id);

    io.to(c).emit('match:opponent-left');

    if (r.bot || r.players.size === 0) {
      rooms.delete(c);
    } else {
      r.status = 'finished';
      r.winner = [...r.players.keys()][0];
      emitState(r);
    }
  });

  socket.on('error', error => {
    console.error('Socket error:', error.message);
  });
});

setInterval(() => {
  const t = now();

  for (const r of rooms.values()) {
    if (r.bot && r.status === 'playing') {
      const bot = r.players.get('ARENA_AI');
      const human = [...r.players.values()].find(p => !p.bot);

      if (bot && human && bot.alive && human.alive) {
        const dx = human.x - bot.x;
        const dz = human.z - bot.z;
        const d = Math.hypot(dx, dz) || 1;

        if (!bot.weapon) {
          const dropped = [...r.weapons.values()].find(
            w => w.owner === bot.id && dist2(bot, w) < 1.65
          );

          if (dropped) {
            bot.weapon = true;
            bot.weaponId = dropped.id;
            bot.weaponPos = null;

            r.weapons.delete(dropped.id);

            io.to(r.code).emit('event:pickup', {
              playerId: bot.id,
              weaponId: dropped.id
            });
          }
        }

        bot.yaw = Math.atan2(dx, dz);

        const think = bot.aiThinkAt || 0;

        if (t >= think) {
          bot.aiThinkAt = t + 115;

          if (d > (bot.weapon ? 2.05 : 1.15)) {
            const speed = 3.9;

            bot.x = clamp(bot.x + dx / d * speed * 0.115, -8.5, 8.5);
            bot.z = clamp(bot.z + dz / d * speed * 0.115, -8.5, 8.5);

            bot.blocking = false;
          } else if (d < 1.35) {
            const side = Math.floor(t / 700) % 2 ? 1 : -1;

            bot.x = clamp(bot.x + (-dz / d) * side * 0.18, -8.5, 8.5);
            bot.z = clamp(bot.z + (dx / d) * side * 0.18, -8.5, 8.5);
          }

          if (d < (bot.weapon ? 2.7 : 1.55) &&
              t - bot.lastAttack > 760 &&
              t > bot.stunUntil) {
            bot.lastAttack = t;
            bot.attackId++;
            bot.attackUntil = t + 340;

            const aimed = human.blocking && t <= human.parryUntil;

            if (aimed) {
              bot.stunUntil = t + 720;
              human.riposteUntil = t + 850;

              io.to(r.code).emit('event:parry', {
                attacker: bot.id,
                defender: human.id
              });
            } else if (human.blocking) {
              io.to(r.code).emit('event:blocked', {
                attacker: bot.id,
                defender: human.id
              });
            } else if (t >= human.dodgeUntil) {
              const part = 'body';
              const damage = 35;

              human.hp = Math.max(0, human.hp - damage);

              io.to(r.code).emit('event:hit', {
                attacker: bot.id,
                defender: human.id,
                body: part,
                damage,
                critical: false,
                remaining: human.hp
              });

              if (human.hp <= 0) {
                human.alive = false;
                finish(r, bot.id);
              }
            }
          }

          bot.blocking =
            d < 2.35 &&
            t - human.lastAttack < 240 &&
            t > bot.stunUntil;

          if (bot.blocking && !bot._wasBlocking) {
            bot.parryUntil = t + 155;
          }

          bot._wasBlocking = bot.blocking;
        }
      }
    }

    for (const [id, w] of r.weapons) {
      if (!w.grounded) {
        w.vy = (w.vy || 0) - 9.8 * 0.05;
        w.y = Math.max(0.18, w.y + (w.vy || 0) * 0.05);

        w.x += w.vx * 0.05;
        w.z += w.vz * 0.05;

        w.vx *= 0.88;
        w.vz *= 0.88;

        if (w.y <= 0.18) {
          w.grounded = true;
          w.vy = 0;
          w.vx = 0;
          w.vz = 0;
        }
      }
    }

    if (r.status === 'playing') emitState(r);

    if (r.status === 'waiting' && t - r.createdAt > 15 * 60 * 1000) {
      rooms.delete(r.code);
    }
  }
}, 50);

io.engine.on('connection_error', err => {
  console.error('Socket.IO connection error:', err.message);
});

httpServer.listen(PORT, '0.0.0.0', () => {
  console.log(`Kings of the Arena server listening on :${PORT}`);
});
