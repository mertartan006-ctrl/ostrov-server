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

wss.on('connection', (ws, req) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress).split(',').pop().trim();
  let roomName = null;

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
        ws.pid = pid;
        ws.nick = String(msg.name || '').trim().slice(0, 15);
      } else if (msg.type === 'state') {
        // без ID игрока (старая версия игры) состояние не пересылается
        if (!ws.pid || bans.has(ws.pid)) return;
        const out = JSON.stringify({ type: 'state', data: msg.data });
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
          if (!bans.delete(t)) return reply(ws, 'Такого ID в бане нет');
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

server.listen(PORT, () => console.log(`Listening on ${PORT}`));
