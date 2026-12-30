const http = require('http');
const fs = require('fs');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');

const PORT = process.env.PORT || 8080;
// Пароль задаётся только в настройках Render (Environment → ADMIN_PASSWORD), не в коде
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || '';
const BANS_FILE = 'bans.json';
const bans = new Set((process.env.BANNED_IDS || '').split(',').map(s => s.trim()).filter(Boolean));
try { JSON.parse(fs.readFileSync(BANS_FILE, 'utf8')).forEach(id => bans.add(id)); } catch {}
const saveBans = () => { try { fs.writeFileSync(BANS_FILE, JSON.stringify([...bans])); } catch {} };

// ---------- Античит ----------
const LIMITS = {
  hoverHeight: 3.5,   // метров над опорой
  hoverTime: 4,       // секунд висеть без падения
  jumpHeight: 2.6,    // обычный прыжок около 1 м
  jumpCount: 5,       // высоких прыжков...
  jumpWindow: 300000, // ...за 5 минут
  footSpeed: 11,      // бег в игре 7 м/с
  rideSpeed: 40,
  speedStrikes: 3,    // плохих 2-секундных отрезков подряд
  blockTime: 300000,  // на сколько не пускать после кика
};
const blocked = new Map(); // pid -> время окончания

// Возвращает причину кика или null
function checkState(a, d, now) {
  const [x, y, z] = d.p;
  const dt = a.t ? Math.min((now - a.t) / 1000, 0.5) : 0;
  const fallen = a.t ? a.y - y : 0;
  a.t = now; a.y = y;
  if (d.x) { a.air = 0; a.win = null; a.high = false; return null; }

  // Флай: высоко над опорой и не падает. Падение со скалы сюда не попадает.
  const floating = !d.v && d.h > LIMITS.hoverHeight && fallen < 0.5 * dt;
  a.air = floating ? (a.air || 0) + dt : Math.max(0, (a.air || 0) - dt * 2);
  if (a.air >= LIMITS.hoverTime) return 'полёт';

  // Подброс вверх (не падение с высоты)
  if (!d.v && !a.high && d.h > LIMITS.jumpHeight && fallen < -0.15) {
    a.high = true;
    a.jumps = (a.jumps || []).filter(t => now - t < LIMITS.jumpWindow);
    a.jumps.push(now);
    if (a.jumps.length >= LIMITS.jumpCount) return 'высокие прыжки';
  }
  if (d.h < 0.3) a.high = false;

  // Скорость по отрезкам в 2 секунды, чтобы лаг не считался читом
  if (!a.win) a.win = { t: now, x, z, ride: d.v };
  a.win.ride = a.win.ride || d.v;
  const span = (now - a.win.t) / 1000;
  if (span >= 2) {
    const dist = Math.hypot(x - a.win.x, z - a.win.z);
    const max = a.win.ride ? LIMITS.rideSpeed : LIMITS.footSpeed;
    // dist > 150 — это респавн или телепорт в меню, не скорость
    a.fast = dist <= 150 && dist / span > max ? (a.fast || 0) + 1 : 0;
    a.win = { t: now, x, z, ride: d.v };
    if (a.fast >= LIMITS.speedStrikes) return 'ускорение';
  }
  return null;
}

const server = http.createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end('OK');
});
const wss = new WebSocketServer({ server, maxPayload: 256 * 1024 });
const rooms = new Map();
const fails = new Map(); // неудачные попытки входа в админку по IP

const send = (ws, obj) => { if (ws.readyState === 1) ws.send(JSON.stringify(obj)); };
const reply = (ws, text, extra) => send(ws, { type: 'admin_msg', text, ...extra });
const same = (a, b) => {
  const h = s => crypto.createHash('sha256').update(s).digest();
  return crypto.timingSafeEqual(h(a), h(b));
};
function broadcastRoomStatus(roomName) {
  const clients = rooms.get(roomName);
  if (!clients) return;
  for (const c of clients) send(c, { type: 'peer_status', playersCount: clients.size });
}
function kick(ws) {
  send(ws, { type: 'banned' });
  ws.close(4003, 'banned');
}
function antiKick(ws, reason) {
  send(ws, { type: 'kick', text: `Античит: ${reason}. Вход закрыт на 5 минут.` });
  ws.close(4004, 'anticheat');
}

wss.on('connection', (ws, req) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress).split(',').pop().trim();
  let roomName = null;
  const ac = {};

  const leave = () => {
    const clients = rooms.get(roomName);
    if (!clients) return;
    clients.delete(ws);
    if (clients.size === 0) rooms.delete(roomName);
    else broadcastRoomStatus(roomName);
  };
  const joinRoom = (target) => {
    leave();
    roomName = target || 'ostrov-auto-room';
    if (!rooms.has(roomName)) rooms.set(roomName, new Set());
    rooms.get(roomName).add(ws);
    send(ws, { type: 'connected', playersCount: rooms.get(roomName).size });
    broadcastRoomStatus(roomName);
  };
  joinRoom(url.searchParams.get('room'));

  ws.on('message', (raw) => {
    try {
      const msg = JSON.parse(raw.toString());
      if (msg.type === 'hello' && msg.room) return joinRoom(String(msg.room).slice(0, 80));

      if (msg.type === 'auth') {
        const pid = String(msg.pid || '');
        if (!/^\d{8}$/.test(pid)) return;
        if (bans.has(pid)) return kick(ws);
        if (Date.now() < (blocked.get(pid) || 0)) return antiKick(ws, 'вы ещё заблокированы');
        ws.pid = pid;
        ws.nick = String(msg.name || '').trim().slice(0, 15);
      } else if (msg.type === 'state') {
        // без ID игрока или без данных для античита (старая версия) не пересылаем
        const d = msg.data;
        if (!ws.pid || bans.has(ws.pid) || ws.readyState !== 1) return;
        if (!d || !Array.isArray(d.p) || !d.p.every(Number.isFinite) || !Number.isFinite(d.h)) return;
        if (!ws.admin) {
          const reason = checkState(ac, d, Date.now());
          if (reason) {
            blocked.set(ws.pid, Date.now() + LIMITS.blockTime);
            console.log(`anticheat: ${ws.nick} (${ws.pid}) ${reason}`);
            return antiKick(ws, reason);
          }
          if (d.hit && !(d.hit.d >= 0 && d.hit.d <= 120)) delete d.hit; // невозможный урон
        }
        const out = JSON.stringify({ type: 'state', data: d });
        for (const c of rooms.get(roomName) || []) if (c !== ws && c.readyState === 1) c.send(out);
      } else if (msg.type === 'admin') {
        const f = fails.get(ip) || { n: 0, until: 0 };
        if (f.n >= 5 && Date.now() < f.until) return reply(ws, 'Слишком много попыток, подожди 10 минут');
        if (ADMIN_PASSWORD && same(String(msg.pass || ''), ADMIN_PASSWORD)) {
          ws.admin = true;
          fails.delete(ip);
          return reply(ws, 'Админка включена: /players, /ban ник, /unban ID', { admin: true });
        }
        fails.set(ip, { n: (Date.now() < f.until ? f.n : 0) + 1, until: Date.now() + 600000 });
        reply(ws, ADMIN_PASSWORD ? 'Неверный пароль' : 'На сервере не задан ADMIN_PASSWORD');
      } else if (msg.type === 'players' || msg.type === 'ban' || msg.type === 'unban') {
        if (!ws.admin) return reply(ws, 'Нет прав: сначала /admin пароль');
        const all = [...wss.clients].filter(c => c.pid);
        if (msg.type === 'players') return reply(ws, all.map(c => `${c.nick} (${c.pid})`).join(', ') || 'Никого нет');
        const t = String(msg.target || '').trim();
        if (msg.type === 'unban') {
          const wasBlocked = blocked.delete(t);
          if (!bans.delete(t) && !wasBlocked) return reply(ws, 'Такого ID в бане нет');
          saveBans();
          return reply(ws, 'Разбанен ' + t);
        }
        const found = all.filter(c => c.pid === t || c.nick.toLowerCase() === t.toLowerCase());
        const ids = [...new Set(found.map(c => c.pid))];
        if (/^\d{8}$/.test(t) && !ids.length) ids.push(t);
        if (!ids.length) return reply(ws, 'Игрок не найден в сети');
        if (ids.length > 1) return reply(ws, 'Несколько игроков с этим ником, бань по ID: ' + ids.join(', '));
        if (ids[0] === ws.pid || found.some(c => c.admin)) return reply(ws, 'Себя и админа банить нельзя');
        bans.add(ids[0]);
        saveBans();
        found.forEach(kick);
        reply(ws, 'Забанен ID ' + ids[0]);
      }
    } catch {}
  });
  ws.on('close', leave);
});

if (require.main === module) server.listen(PORT, () => console.log(`Listening on ${PORT}`));
module.exports = { checkState };
