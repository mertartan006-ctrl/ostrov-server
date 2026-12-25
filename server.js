const http = require('http');
const { WebSocketServer } = require('ws');

const PORT = process.env.PORT || 8080;
const server = http.createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end('OK');
});

const wss = new WebSocketServer({ server });
const rooms = new Map();

function broadcastRoomStatus(roomName) {
  const clients = rooms.get(roomName);
  if (!clients) return;
  const playersCount = clients.size;
  const payload = JSON.stringify({ type: 'peer_status', playersCount });
  for (const client of clients) {
    if (client.readyState === 1) client.send(payload);
  }
}

wss.on('connection', (ws, req) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  let roomName = url.searchParams.get('room') || 'ostrov-auto-room';

  const joinRoom = (targetRoom) => {
    if (rooms.get(roomName)) {
      rooms.get(roomName).delete(ws);
      broadcastRoomStatus(roomName);
    }
    roomName = targetRoom || 'ostrov-auto-room';
    if (!rooms.has(roomName)) rooms.set(roomName, new Set());
    rooms.get(roomName).add(ws);
    ws.send(JSON.stringify({ type: 'connected', playersCount: rooms.get(roomName).size }));
    broadcastRoomStatus(roomName);
  };

  joinRoom(roomName);

  ws.on('message', (raw) => {
    try {
      const msg = JSON.parse(raw.toString());
      if (msg.type === 'hello' && msg.room) {
        joinRoom(String(msg.room));
      } else if (msg.type === 'state') {
        const clients = rooms.get(roomName);
        if (!clients) return;
        const out = JSON.stringify({ type: 'state', data: msg.data });
        for (const client of clients) {
          if (client !== ws && client.readyState === 1) client.send(out);
        }
      }
    } catch {}
  });

  ws.on('close', () => {
    const clients = rooms.get(roomName);
    if (clients) {
      clients.delete(ws);
      if (clients.size === 0) rooms.delete(roomName);
      else broadcastRoomStatus(roomName);
    }
  });
});

server.listen(PORT, () => console.log(`Listening on ${PORT}`));
