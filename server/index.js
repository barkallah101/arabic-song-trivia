import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { randomInt } from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { WebSocketServer } from 'ws';
import { loadLibrary } from './library.js';
import { Room } from './room.js';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const PUBLIC = path.join(ROOT, 'public');
const CODE_LETTERS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no 0/O, 1/I
const MAX_ROOMS = 200;
const MAX_UPLOAD = 2 * 1024 * 1024;
const ROOM_IDLE_MS = 10 * 60 * 1000;
const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.woff2': 'font/woff2',
};

export function createServer({ songsDir = path.join(ROOT, 'songs') } = {}) {
  const builtin = JSON.parse(fs.readFileSync(path.join(ROOT, 'server', 'categories.json'), 'utf8'));
  const library = loadLibrary(songsDir, builtin);
  const rooms = new Map();

  const newCode = () => {
    let code;
    do code = Array.from({ length: 5 }, () => CODE_LETTERS[randomInt(CODE_LETTERS.length)]).join('');
    while (rooms.has(code));
    return code;
  };

  const reply = (res, status, body, type = 'text/plain', cache = 'no-store') => {
    res.writeHead(status, { 'Content-Type': type, 'Cache-Control': cache, 'X-Content-Type-Options': 'nosniff' });
    res.end(body);
  };

  const server = http.createServer((req, res) => {
    const { pathname } = new URL(req.url, 'http://localhost');
    const parts = pathname.split('/').filter(Boolean);

    if (pathname === '/healthz') return reply(res, 200, 'ok');
    if (pathname === '/api/categories') {
      return reply(res, 200, JSON.stringify([...library.categories.values()]), TYPES['.json']);
    }
    if (req.method === 'GET' && parts[0] === 'clip' && parts.length === 3) {
      const clip = rooms.get(parts[1])?.clip(parts[2]);
      return clip ? reply(res, 200, clip.body, clip.mime) : reply(res, 404, 'gone');
    }
    if (req.method === 'POST' && parts[0] === 'upload' && parts.length === 3) {
      const room = rooms.get(parts[1]);
      if (!room) return reply(res, 404, 'no room');
      const chunks = [];
      let size = 0;
      req.on('data', (chunk) => {
        size += chunk.length;
        if (size > MAX_UPLOAD) req.destroy();
        else chunks.push(chunk);
      });
      req.on('end', () => {
        const ok = room.receiveUpload(req.headers['x-player-token'], parts[2], Buffer.concat(chunks));
        reply(res, ok ? 200 : 403, ok ? 'ok' : 'rejected');
      });
      return;
    }
    if (req.method !== 'GET') return reply(res, 405, 'method not allowed');

    let file;
    try {
      file = path.join(PUBLIC, decodeURIComponent(pathname === '/' ? '/index.html' : pathname));
    } catch {
      return reply(res, 400, 'bad path');
    }
    if (!file.startsWith(PUBLIC + path.sep)) return reply(res, 403, 'forbidden');
    fs.readFile(file, (err, data) => {
      if (err) return reply(res, 404, 'not found');
      const ext = path.extname(file);
      reply(res, 200, data, TYPES[ext] || 'application/octet-stream', ext === '.woff2' || ext === '.png' ? 'max-age=604800' : 'no-cache');
    });
  });

  const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 512 * 1024 });
  wss.on('connection', (socket) => {
    let room = null;
    let player = null;
    const send = (msg) => { if (socket.readyState === 1) socket.send(JSON.stringify(msg)); };
    socket.isAlive = true;
    socket.on('pong', () => { socket.isAlive = true; });

    const leaveCurrent = () => {
      if (room && player) room.remove(player.id);
      room = player = null;
    };

    socket.on('message', (raw) => {
      let msg;
      try {
        msg = JSON.parse(raw);
        if (!msg || typeof msg.type !== 'string') return;
      } catch {
        return;
      }
      try {
        if (msg.type === 'ping') return send({ type: 'pong', t: msg.t, now: Date.now() });
        if (msg.type === 'create') {
          if (rooms.size >= MAX_ROOMS) return send({ type: 'error', code: 'server_full' });
          leaveCurrent();
          const created = new Room(newCode(), library);
          rooms.set(created.code, created);
          if (Number.isInteger(msg.maxPlayers)) created.settings.maxPlayers = Math.min(12, Math.max(2, msg.maxPlayers));
          ({ player } = created.join(msg, send));
          room = created;
          return;
        }
        if (msg.type === 'join' || msg.type === 'resume') {
          const target = rooms.get(String(msg.code || '').toUpperCase());
          if (!target) return send({ type: 'error', code: msg.type === 'resume' ? 'session_expired' : 'no_room' });
          if (msg.type === 'join' && room === target && room.players.has(player?.id)) return; // double tap
          const result = msg.type === 'join' ? target.join(msg, send) : target.resume(msg.token, send, msg.soft === true);
          if (result.error) return send({ type: 'error', code: result.error });
          if (room && room !== target) leaveCurrent();
          room = target;
          player = result.player;
          return;
        }
        if (!room || !player || !room.players.has(player.id)) return;
        room.handle(player, msg);
        if (msg.type === 'leave') room = player = null;
      } catch (err) {
        console.error(err);
        send({ type: 'error', code: 'server_error' });
      }
    });

    socket.on('close', () => { if (room && player) room.disconnect(player, send); });
    socket.on('error', () => {});
  });

  // Phones that vanish (tunnel, lift, battery) never close their socket politely.
  const heartbeat = setInterval(() => {
    for (const socket of wss.clients) {
      if (!socket.isAlive) { socket.terminate(); continue; }
      socket.isAlive = false;
      socket.ping();
    }
  }, 10000);
  const sweeper = setInterval(() => {
    for (const [code, room] of rooms) {
      if (!room.players.size || (room.emptySince && Date.now() - room.emptySince > ROOM_IDLE_MS)) {
        room.dispose();
        rooms.delete(code);
      }
    }
  }, 30000);

  server.on('close', () => {
    clearInterval(heartbeat);
    clearInterval(sweeper);
    rooms.forEach((room) => room.dispose());
    wss.close();
  });
  server.rooms = rooms;
  server.library = library;
  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const port = process.env.PORT || 3000;
  const server = createServer();
  server.listen(port, () => {
    console.log(`Arabic Song Trivia is running on http://localhost:${port} (${server.library.songs.length} built-in songs)`);
  });
}
