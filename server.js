const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const { v4: uuidv4 } = require('uuid');
const path = require('path');

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  cors: { origin: '*' },
  pingInterval: 10000,
  pingTimeout: 5000,
});

app.use(express.static(path.join(__dirname, 'public')));

const CW = 72, CH = 100;
const TICK_MS = 50;         // 20hz physics + broadcast
const DAMPING = 0.80;       // velocity damping per tick
const ANG_DAMPING = 0.88;
const BOUNDARY_MARGIN = 8;
const COLLIDE_DIST = CW * 0.55;
const COLLIDE_FORCE = 0.07;

function createDeck() {
  const suits = ['♠', '♥', '♦', '♣'];
  const ranks = ['A', '2', '3', '4', '5', '6', '7', '8', '9', '10', 'J', 'Q', 'K'];
  const cards = [];
  let id = 0;
  const cx = 400, cy = 300;
  for (const suit of suits)
    for (const rank of ranks)
      cards.push({
        id: id++, suit, rank, faceUp: false,
        x: cx + (Math.random() - 0.5) * 4,
        y: cy + (Math.random() - 0.5) * 4,
        vx: 0, vy: 0,
        a: (Math.random() - 0.5) * 0.06,
        va: 0,
        z: id,
      });
  return cards;
}

function stepPhysics(room) {
  const cards = room.cards;
  const W = 1280, H = 800;

  for (const c of cards) {
    if (room.locks.has(c.id)) {
      const drag = room.dragTargets.get(c.id);
      if (drag) {
        c.x = drag.x;
        c.y = drag.y;
        c.a = drag.a;
        c.vx = drag.vx || 0;
        c.vy = drag.vy || 0;
        c.va = drag.va || 0;
      }
      continue;
    }

    c.x += c.vx;
    c.y += c.vy;
    c.a += c.va;
    c.vx *= DAMPING;
    c.vy *= DAMPING;
    c.va *= ANG_DAMPING;
    if (Math.abs(c.vx) < 0.01) c.vx = 0;
    if (Math.abs(c.vy) < 0.01) c.vy = 0;
    if (Math.abs(c.va) < 0.0002) c.va = 0;

    const hw = CW / 2 + 2, hh = CH / 2 + 2;
    if (c.x - hw < BOUNDARY_MARGIN) { c.x = hw + BOUNDARY_MARGIN; c.vx = Math.abs(c.vx) * 0.3; }
    if (c.x + hw > W - BOUNDARY_MARGIN) { c.x = W - hw - BOUNDARY_MARGIN; c.vx = -Math.abs(c.vx) * 0.3; }
    if (c.y - hh < BOUNDARY_MARGIN) { c.y = hh + BOUNDARY_MARGIN; c.vy = Math.abs(c.vy) * 0.3; }
    if (c.y + hh > H - BOUNDARY_MARGIN) { c.y = H - hh - BOUNDARY_MARGIN; c.vy = -Math.abs(c.vy) * 0.3; }
  }

  const lockedIds = room.locks;
  for (let i = 0; i < cards.length; i++) {
    const a = cards[i];
    if (lockedIds.has(a.id)) continue;
    const aspd = Math.abs(a.vx) + Math.abs(a.vy);
    if (aspd < 0.15) continue;
    for (let j = i + 1; j < cards.length; j++) {
      const b = cards[j];
      if (lockedIds.has(b.id)) continue;
      const dx = b.x - a.x, dy = b.y - a.y;
      const dist = Math.sqrt(dx * dx + dy * dy) || 1;
      const overlap = COLLIDE_DIST - dist;
      if (overlap > 0) {
        const f = overlap * COLLIDE_FORCE, nx = dx / dist, ny = dy / dist;
        a.vx -= nx * f; a.vy -= ny * f;
        b.vx += nx * f; b.vy += ny * f;
      }
    }
  }
}

const rooms = new Map();

function makeRoom(id, password) {
  return {
    id,
    password: password || null,
    players: new Map(),
    cards: createDeck(),
    locks: new Map(),
    dragTargets: new Map(),
    chat: [],
    created: Date.now(),
    bounds: { w: 1280, h: 800 },
  };
}

const COLORS = ['#e05555','#5599e0','#55c490','#e0a955','#b055e0','#e07755','#55d4e0','#e055a5'];

function assignPlayerMeta(room) {
  const idx = room.players.size % COLORS.length;
  return { color: COLORS[idx]};
}

setInterval(() => {
  for (const [roomId, room] of rooms) {
    if (room.players.size === 0) continue;
    stepPhysics(room);

    const cursors = [];
    for (const [, p] of room.players) {
      cursors.push({ id: p.id, name: p.name, color: p.color, emoji: p.emoji, x: p.x, y: p.y });
    }

    io.to(roomId).emit('tick', {
      cursors,
      cards: room.cards.map(c => ({ id: c.id, x: c.x, y: c.y, a: c.a, z: c.z, vx: c.vx, vy: c.vy })),
    });
  }
}, TICK_MS);

io.on('connection', (socket) => {
  let currentRoom = null;
  let playerId = uuidv4().slice(0, 8);

  socket.on('room:list', (cb) => {
    const list = [];
    for (const [id, room] of rooms) {
      list.push({ id, playerCount: room.players.size, hasPassword: !!room.password, created: room.created });
    }
    if (cb) cb(list);
  });

  socket.on('room:create', ({ name, password }, cb) => {
    const roomId = Math.random().toString(36).slice(2, 7).toUpperCase();
    const room = makeRoom(roomId, password || null);
    rooms.set(roomId, room);
    joinRoom(socket, room, name, cb);
  });

  socket.on('room:join', ({ roomId, name, password }, cb) => {
    const room = rooms.get(roomId);
    if (!room) return cb && cb({ error: 'Room not found' });
    if (room.password && room.password !== password) return cb && cb({ error: 'Wrong password' });
    joinRoom(socket, room, name, cb);
  });

  socket.on('room:solo', ({ name }, cb) => {
    const roomId = 'solo_' + playerId;
    const room = makeRoom(roomId, null);
    rooms.set(roomId, room);
    joinRoom(socket, room, name, cb);
  });

  function joinRoom(socket, room, name, cb) {
    const meta = assignPlayerMeta(room);
    const player = {
      id: playerId, socketId: socket.id,
      name: name || 'Player',
      color: meta.color, emoji: meta.emoji,
      x: 0, y: 0,
    };
    room.players.set(socket.id, player);
    currentRoom = room;
    socket.join(room.id);

    socket.to(room.id).emit('player:joined', {
      id: player.id, name: player.name, color: player.color, emoji: player.emoji,
    });

    if (cb) cb({
      ok: true,
      state: {
        roomId: room.id,
        player: { id: player.id, name: player.name, color: player.color, emoji: player.emoji },
        cards: room.cards,
        players: [...room.players.values()].map(p => ({
          id: p.id, name: p.name, color: p.color, emoji: p.emoji, x: p.x, y: p.y,
        })),
        locks: Object.fromEntries(room.locks),
        chat: room.chat.slice(-50),
      },
    });
  }

  socket.on('viewport', ({ w, h }) => {
    if (!currentRoom) return;
    const p = currentRoom.players.get(socket.id);
    if (!p) return;
    p.viewport = { w, h };
    let maxW = 800, maxH = 600;
    for (const pl of currentRoom.players.values()) {
      if (pl.viewport) { maxW = Math.max(maxW, pl.viewport.w); maxH = Math.max(maxH, pl.viewport.h); }
    }
    currentRoom.bounds = { w: maxW, h: maxH };
  });

  socket.on('cursor:move', ({ x, y }) => {
    if (!currentRoom) return;
    const p = currentRoom.players.get(socket.id);
    if (p) { p.x = x; p.y = y; }
  });

  socket.on('card:grab', ({ cardIds }, cb) => {
    if (!currentRoom) return;
    const denied = [], granted = [];
    for (const cid of cardIds) {
      const locker = currentRoom.locks.get(cid);
      if (locker && locker !== socket.id) {
        denied.push(cid);
      } else {
        currentRoom.locks.set(cid, socket.id);
        granted.push(cid);
      }
    }
    socket.to(currentRoom.id).emit('card:locked', { cardIds: granted, by: currentRoom.players.get(socket.id)?.id });
    if (cb) cb({ granted, denied });
  });

  socket.on('card:drag', ({ updates }) => {
    if (!currentRoom) return;
    for (const u of updates) {
      if (currentRoom.locks.get(u.id) !== socket.id) continue;
      currentRoom.dragTargets.set(u.id, { x: u.x, y: u.y, a: u.a, vx: u.vx || 0, vy: u.vy || 0, va: u.va || 0 });
      const card = currentRoom.cards.find(c => c.id === u.id);
      if (card) { card.x = u.x; card.y = u.y; card.a = u.a; }
    }
  });

  socket.on('card:release', ({ cardIds, throws }) => {
    if (!currentRoom) return;
    const throwMap = new Map((throws || []).map(t => [t.id, t]));
    for (const cid of cardIds) {
      if (currentRoom.locks.get(cid) !== socket.id) continue;
      currentRoom.locks.delete(cid);
      currentRoom.dragTargets.delete(cid);
      const card = currentRoom.cards.find(c => c.id === cid);
      if (card) {
        const t = throwMap.get(cid);
        card.vx = t ? t.vx : 0;
        card.vy = t ? t.vy : 0;
        card.va = t ? t.va : 0;
      }
    }
    io.to(currentRoom.id).emit('card:released', { cardIds });
  });

  socket.on('card:tofront', ({ cardId }) => {
    if (!currentRoom) return;
    const maxZ = Math.max(...currentRoom.cards.map(c => c.z));
    const card = currentRoom.cards.find(c => c.id === cardId);
    if (card) card.z = maxZ + 1;
  });

  socket.on('card:toback', ({ cardId }) => {
    if (!currentRoom) return;
    const card = currentRoom.cards.find(c => c.id === cardId);
    if (card) card.z = 0;
  });

  socket.on('card:fling', ({ cardId }) => {
    if (!currentRoom) return;
    const card = currentRoom.cards.find(c => c.id === cardId);
    if (!card) return;
    const ang = Math.random() * Math.PI * 2;
    card.vx = Math.cos(ang) * 18; card.vy = Math.sin(ang) * 18; card.va = (Math.random() - 0.5) * 0.5;
  });

  socket.on('card:straighten', ({ cardId }) => {
    if (!currentRoom) return;
    const card = currentRoom.cards.find(c => c.id === cardId);
    if (card) { card.a = 0; card.va = 0; }
  });

  socket.on('card:state', ({ cardId, faceUp }) => {
    if (!currentRoom) return;
    const card = currentRoom.cards.find(c => c.id === cardId);
    if (card) card.faceUp = faceUp;
    socket.to(currentRoom.id).emit('card:state', { cardId, faceUp });
  });

  socket.on('cards:bulk', ({ updates }) => {
    if (!currentRoom) return;
    for (const u of updates) {
      const card = currentRoom.cards.find(c => c.id === u.id);
      if (card) card.faceUp = u.faceUp;
    }
    socket.to(currentRoom.id).emit('cards:bulk', { updates });
  });

  socket.on('cards:shuffle', () => {
    if (!currentRoom) return;
    const cards = currentRoom.cards;
    for (let i = cards.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [cards[i], cards[j]] = [cards[j], cards[i]];
    }
    cards.forEach((c, i) => {
      c.z = i + 1;
      const cx = currentRoom.bounds.w / 2, cy = currentRoom.bounds.h / 2;
      c.x = cx + (Math.random() - 0.5) * 4;
      c.y = cy + (Math.random() - 0.5) * 4;
      c.a = (Math.random() - 0.5) * 0.06;
      c.vx = 0; c.vy = 0; c.va = 0;
    });
    io.to(currentRoom.id).emit('cards:shuffled');
  });

  socket.on('cards:reset', () => {
    if (!currentRoom) return;
    currentRoom.cards = createDeck();
    currentRoom.locks.clear();
    currentRoom.dragTargets.clear();
    io.to(currentRoom.id).emit('cards:reset', { cards: currentRoom.cards });
  });

  socket.on('chat:send', ({ text }) => {
    if (!currentRoom) return;
    if (!text || text.length > 300) return;
    const p = currentRoom.players.get(socket.id);
    const msg = {
      id: uuidv4().slice(0, 8),
      playerId: p?.id,
      name: p?.name || 'Unknown',
      color: p?.color || '#fff',
      emoji: p?.emoji || '🃏',
      text: text.trim(),
      time: Date.now(),
    };
    currentRoom.chat.push(msg);
    if (currentRoom.chat.length > 200) currentRoom.chat.shift();
    io.to(currentRoom.id).emit('chat:message', msg);
  });

  socket.on('disconnect', () => {
    if (!currentRoom) return;
    for (const [cid, sid] of currentRoom.locks) {
      if (sid === socket.id) {
        currentRoom.locks.delete(cid);
        currentRoom.dragTargets.delete(cid);
        const card = currentRoom.cards.find(c => c.id === cid);
        if (card) { card.vx = 0; card.vy = 0; card.va = 0; }
      }
    }
    const p = currentRoom.players.get(socket.id);
    currentRoom.players.delete(socket.id);
    socket.to(currentRoom.id).emit('player:left', { id: p?.id });

    if (currentRoom.players.size === 0) {
      const rid = currentRoom.id;
      setTimeout(() => {
        const r = rooms.get(rid);
        if (r && r.players.size === 0) rooms.delete(rid);
      }, rid.startsWith('solo_') ? 0 : 30000);
    }
  });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => console.log(`Card Sandbox server running on http://localhost:${PORT}`));
