const http = require('http');
const fs = require('fs');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');

const PORT = process.env.PORT || 8080;
// Здесь только отпечаток (SHA-256) кода админки, самого кода в файле нет
const ADMIN_HASH = Buffer.from('53b04218fca159850f5254d0e58ee2056cdec3c7a5d07bc203719aa0549e2471', 'hex');
const load = (f, d) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return d; } };
const save = (f, v) => { try { fs.writeFileSync(f, JSON.stringify(v)); } catch {} };
const bans = new Set((process.env.BANNED_IDS || '').split(',').map(s => s.trim()).filter(Boolean));
load('bans.json', []).forEach(id => bans.add(id));
const saveBans = () => save('bans.json', [...bans]);
const muted = new Set();

// ---------- Античит ----------
const LIMITS = {
  hoverHeight: 3.5, hoverTime: 4, jumpHeight: 2.6, jumpCount: 5, jumpWindow: 300000,
  footSpeed: 11, rideSpeed: 40, speedStrikes: 3, blockTime: 300000, deadMove: 8,
  msgPerSec: 30, hitsPerSec: 10,
};
const blocked = new Map();

function checkState(a, d, now) {
  const [x, y, z] = d.p;
  const dt = a.t ? Math.min((now - a.t) / 1000, 0.5) : 0;
  const fallen = a.t ? a.y - y : 0;
  a.t = now; a.y = y;
  if (d.x) {
    if (!a.dead) a.dead = { x, z };
    if (Math.hypot(x - a.dead.x, z - a.dead.z) <= LIMITS.deadMove) {
      a.air = 0; a.win = null; a.high = false; return null;
    }
  } else a.dead = null;
  // в воде (y около уровня моря и ниже) игрок плывёт, это не полёт
  const floating = !d.v && y > 0 && d.h > LIMITS.hoverHeight && fallen < 0.5 * dt;
  a.air = floating ? (a.air || 0) + dt : Math.max(0, (a.air || 0) - dt * 2);
  if (a.air >= LIMITS.hoverTime) return 'полёт';
  if (!d.v && !a.high && y > 0 && d.h > LIMITS.jumpHeight && fallen < -0.15) {
    a.high = true;
    a.jumps = (a.jumps || []).filter(t => now - t < LIMITS.jumpWindow);
    a.jumps.push(now);
    if (a.jumps.length >= LIMITS.jumpCount) return 'высокие прыжки';
  }
  if (d.h < 0.3) a.high = false;
  if (!a.win) a.win = { t: now, x, z, ride: d.v };
  a.win.ride = a.win.ride || d.v;
  const span = (now - a.win.t) / 1000;
  if (span >= 2) {
    const dist = Math.hypot(x - a.win.x, z - a.win.z);
    const max = a.win.ride ? LIMITS.rideSpeed : LIMITS.footSpeed;
    a.fast = dist <= 150 && dist / span > max ? (a.fast || 0) + 1 : 0;
    a.win = { t: now, x, z, ride: d.v };
    if (a.fast >= LIMITS.speedStrikes) return 'ускорение';
  }
  return null;
}

function allow(box, n, now) {
  if (now - (box.t || 0) >= 1000) { box.t = now; box.n = 0; }
  return ++box.n <= n;
}

// ---------- Мир хранится на сервере ----------
const worlds = load('world.json', {});
let dirty = false;
const worldOf = key => worlds[key] || (worlds[key] = { bp: {}, dr: {}, bg: {}, built: {}, gone: {}, cut: {} });
const list = v => Array.isArray(v) ? v.slice(0, 200) : [];
const okId = id => typeof id === 'string' && /^[\w-]{1,40}$/.test(id) && id !== '__proto__';
function remember(w, d) {
  const put = (map, id, val, max) => {
    if (!okId(id) || (!(id in map) && Object.keys(map).length >= max)) return;
    map[id] = val; dirty = true;
  };
  for (const id of list(d.bg)) { put(w.bg, id, 1, 5000); delete w.bp[id]; delete w.dr[id]; }
  for (const id of list(d.gone)) { put(w.gone, id, 1, 5000); delete w.built[id]; }
  for (const p of list(d.bp)) if (Array.isArray(p) && p.length === 12 && !w.bg[p[0]]) put(w.bp, p[0], p, 1500);
  for (const b of list(d.built)) if (Array.isArray(b) && b.length === 6 && !w.gone[b[0]]) put(w.built, b[0], b, 200);
  for (const q of list(d.dr)) if (Array.isArray(q) && (!w.dr[q[0]] || q[3] >= w.dr[q[0]][3])) put(w.dr, q[0], q, 500);
  for (const k of list(d.cut)) put(w.cut, String(k), k, 5000);
}
const sendWorld = (ws, w) => send(ws, {
  type: 'world', bg: Object.keys(w.bg), gone: Object.keys(w.gone), bp: Object.values(w.bp),
  built: Object.values(w.built), dr: Object.values(w.dr), cut: Object.values(w.cut),
});
setInterval(() => { if (dirty) { dirty = false; save('world.json', worlds); } }, 30000);

// ---------- Инвентарь и крафт ----------
// Рецепты берутся из блока catalog в HTML игры, который лежит рядом с server.js
function loadCatalog() {
  const files = fs.readdirSync(__dirname).filter(f => f.endsWith('.html')).sort();
  for (const f of files.reverse()) {
    const m = fs.readFileSync(`${__dirname}/${f}`, 'utf8').match(/<script type="application\/json" id="catalog">([\s\S]*?)<\/script>/);
    if (m) { console.log('Каталог из ' + f); return JSON.parse(m[1]); }
  }
  console.log('ВНИМАНИЕ: нет HTML игры рядом с server.js, крафт не работает');
  return {};
}
const CAT = loadCatalog();
const invs = load('inv.json', {});
let invDirty = false;
setInterval(() => { if (invDirty) { invDirty = false; save('inv.json', invs); } }, 5000);
const clean = slots => Array.from({ length: 30 }, (_, i) => {
  const t = Array.isArray(slots) && slots[i];
  if (!t || typeof t.id !== 'string' || !(t.n >= 1)) return null;
  return { ...t, n: Math.min(Math.floor(t.n), CAT[t.id]?.max || 1000) };
});
function craft(inv, id) {
  const r = Object.hasOwn(CAT, id) && CAT[id];
  if (!r) return false;
  const slots = inv.slots.map(t => t && { ...t });
  for (const [k, need] of Object.entries(r.cost)) {
    let n = need;
    for (let i = 29; i >= 0 && n > 0; i--) {
      const t = slots[i];
      if (t?.id !== k) continue;
      const q = Math.min(n, t.n); t.n -= q; n -= q;
      if (!t.n) slots[i] = null;
    }
    if (n > 0) return false;
  }
  let n = r.n;
  for (const t of slots) if (t?.id === id && n > 0) { const q = Math.min(n, r.max - t.n); t.n += q; n -= q; }
  for (let i = 0; i < 30 && n > 0; i++) if (!slots[i]) { const q = Math.min(n, r.max); slots[i] = { id, n: q }; n -= q; }
  if (n > 0) return false;
  inv.slots = slots;
  return true;
}

// ---------- Защита от дюпа в сундуках и печках ----------
const locks = new Map(); // комната:ключ -> { ws, at }
function guardStorage(ws, room, d, now) {
  if (d.lk && typeof d.lk.k === 'string') {
    const key = room + ':' + d.lk.k, l = locks.get(key);
    if (l && l.ws !== ws && now - l.at < 2000) delete d.lk;
    else locks.set(key, { ws, at: now });
  }
  if (!Array.isArray(d.sh)) return;
  d.sh = d.sh.slice(0, 40).filter(x => {
    if (!x || typeof x.k !== 'string' || !Array.isArray(x.s) || x.s.length > 40) return false;
    const l = locks.get(room + ':' + x.k);
    if (l && l.ws !== ws && now - l.at < 2000) return false; // занят другим игроком
    return x.s.every(t => !t || (typeof t.id === 'string' && Number.isInteger(t.n) && t.n > 0 && t.n <= 1000));
  });
}

const server = http.createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end('OK');
});
const wss = new WebSocketServer({ server, maxPayload: 256 * 1024 });
const rooms = new Map();
const fails = new Map();

const send = (ws, obj) => { if (ws.readyState === 1) ws.send(JSON.stringify(obj)); };
const reply = (ws, text, extra) => send(ws, { type: 'admin_msg', text, ...extra });
const isAdminPass = p => typeof p === 'string' &&
  crypto.timingSafeEqual(crypto.createHash('sha256').update(p).digest(), ADMIN_HASH);
function broadcastRoomStatus(name) {
  const clients = rooms.get(name);
  for (const c of clients || []) send(c, { type: 'peer_status', playersCount: clients.size });
}
function kick(ws) { send(ws, { type: 'banned' }); ws.close(4003, 'banned'); }
function antiKick(ws, reason) {
  send(ws, { type: 'kick', text: `Античит: ${reason}. Вход закрыт на 5 минут.` });
  ws.close(4004, 'anticheat');
}

const COMMANDS = ['players', 'ban', 'unban', 'bans', 'kick', 'mute', 'unmute', 'say'];
function command(ws, msg) {
  if (!ws.admin) return reply(ws, 'Нет прав: сначала /admin код');
  const all = [...wss.clients].filter(c => c.pid);
  const t = String(msg.target || '').trim();
  if (msg.type === 'players') return reply(ws, all.map(c => `${c.nick} (${c.pid})`).join(', ') || 'Никого нет');
  if (msg.type === 'bans') return reply(ws, [...bans].join(', ') || 'Банов нет');
  if (msg.type === 'say') return all.forEach(c => reply(c, 'Админ: ' + t.slice(0, 120)));
  if (msg.type === 'unban') {
    const was = blocked.delete(t);
    if (!bans.delete(t) && !was) return reply(ws, 'Такого ID в бане нет');
    saveBans();
    return reply(ws, 'Разбанен ' + t);
  }
  const found = all.filter(c => c.pid === t || c.nick.toLowerCase() === t.toLowerCase());
  const ids = [...new Set(found.map(c => c.pid))];
  if (/^\d{8}$/.test(t) && !ids.length) ids.push(t);
  if (!ids.length) return reply(ws, 'Игрок не найден в сети');
  if (ids.length > 1) return reply(ws, 'Несколько игроков с этим ником, укажи ID: ' + ids.join(', '));
  const id = ids[0];
  if (msg.type === 'unmute') { muted.delete(id); return reply(ws, 'Чат включён ' + id); }
  if (id === ws.pid || found.some(c => c.admin)) return reply(ws, 'Себя и админа трогать нельзя');
  if (msg.type === 'mute') { muted.add(id); return reply(ws, 'Чат отключён ' + id); }
  if (msg.type === 'kick') {
    found.forEach(c => { send(c, { type: 'kick', text: 'Вас кикнул админ' }); c.close(4005, 'kick'); });
    return reply(ws, 'Кикнут ' + id);
  }
  bans.add(id); saveBans(); found.forEach(kick);
  reply(ws, 'Забанен ID ' + id);
}

wss.on('connection', (ws, req) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress).split(',').pop().trim();
  let roomName = null, seed = '1';
  const ac = {}, rate = {}, hits = {};
  ws.alive = true;
  ws.on('pong', () => { ws.alive = true; });

  const leave = () => {
    const clients = rooms.get(roomName);
    if (!clients) return;
    clients.delete(ws);
    if (!clients.size) rooms.delete(roomName);
    else broadcastRoomStatus(roomName);
  };
  const joinRoom = target => {
    leave();
    roomName = String(target || 'ostrov-auto-room').slice(0, 80);
    if (!rooms.has(roomName)) rooms.set(roomName, new Set());
    rooms.get(roomName).add(ws);
    send(ws, { type: 'connected', playersCount: rooms.get(roomName).size });
    broadcastRoomStatus(roomName);
  };
  joinRoom(url.searchParams.get('room'));

  ws.on('message', raw => {
    try {
      const msg = JSON.parse(raw.toString());
      const now = Date.now();
      if (msg.type === 'hello' && msg.room) { seed = String(msg.seedKey || 1).slice(0, 40); return joinRoom(msg.room); }
      if (msg.type === 'auth') {
        const pid = String(msg.pid || '');
        if (!/^\d{8}$/.test(pid)) return;
        if (bans.has(pid)) return kick(ws);
        if (now < (blocked.get(pid) || 0)) return antiKick(ws, 'вы ещё заблокированы');
        // один ID игрока — одно подключение, иначе можно дюпать с двух вкладок
        for (const c of wss.clients) if (c !== ws && c.pid === pid) { c.pid = null; c.close(4006, 'replaced'); }
        ws.pid = pid;
        ws.nick = String(msg.name || '').trim().slice(0, 15);
        sendWorld(ws, worldOf(roomName + '|' + seed));
        ws.invKey = `${roomName}|${seed}|${pid}`;
        send(ws, { type: 'inv', ...invs[ws.invKey] });
      } else if ((msg.type === 'inv' || msg.type === 'craft') && ws.pid && ws.invKey) {
        if (!allow(ws.invRate || (ws.invRate = {}), 20, now)) return;
        const inv = { slots: clean(msg.slots), worn: msg.worn && typeof msg.worn === 'object' ? msg.worn : {} };
        const ok = msg.type === 'craft' && craft(inv, msg.id);
        invs[ws.invKey] = inv; invDirty = true;
        if (msg.type === 'craft') send(ws, { type: 'inv', ...inv, crafted: ok });
      } else if (msg.type === 'state') {
        const d = msg.data;
        if (!ws.pid || bans.has(ws.pid) || ws.readyState !== 1) return;
        if (!d || !Array.isArray(d.p) || !d.p.every(Number.isFinite) || !Number.isFinite(d.h)) return;
        if (!allow(rate, LIMITS.msgPerSec, now)) return;
        if (!ws.admin) {
          const reason = checkState(ac, d, now);
          if (reason) {
            blocked.set(ws.pid, now + LIMITS.blockTime);
            console.log(`anticheat: ${ws.nick} (${ws.pid}) ${reason}`);
            return antiKick(ws, reason);
          }
          if (d.hit && (d.x || !(d.hit.d >= 0 && d.hit.d <= 120) || !allow(hits, LIMITS.hitsPerSec, now))) delete d.hit;
        }
        if (muted.has(ws.pid)) delete d.chat;
        guardStorage(ws, roomName, d, now);
        remember(worldOf(roomName + '|' + seed), d);
        const out = JSON.stringify({ type: 'state', data: d });
        for (const c of rooms.get(roomName) || []) if (c !== ws && c.readyState === 1) c.send(out);
      } else if (msg.type === 'admin') {
        const f = fails.get(ip) || { n: 0, until: 0 };
        if (f.n >= 5 && now < f.until) return reply(ws, 'Слишком много попыток, подожди 10 минут');
        if (isAdminPass(msg.pass)) {
          ws.admin = true;
          fails.delete(ip);
          return reply(ws, 'Админка включена. Напиши /help', { admin: true });
        }
        fails.set(ip, { n: (now < f.until ? f.n : 0) + 1, until: now + 600000 });
        reply(ws, 'Неверный код');
      } else if (COMMANDS.includes(msg.type)) command(ws, msg);
    } catch {}
  });
  ws.on('close', leave);
});

// отключаем «мёртвые» соединения, чтобы не висели призраки в сети
setInterval(() => {
  for (const c of wss.clients) {
    if (!c.alive) { c.terminate(); continue; }
    c.alive = false; c.ping();
  }
}, 15000);

if (require.main === module) server.listen(PORT, () => console.log(`Listening on ${PORT}`));
module.exports = { checkState };
