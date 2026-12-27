// Rules and fair-play tests against a real server with fake phones: npm test
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { WebSocket } from 'ws';
import { createServer } from '../server/index.js';
import { TIMING } from '../server/room.js';
import { points, trustedElapsed } from '../server/scoring.js';
import { sliceClip, parseWav } from '../server/audio.js';

Object.assign(TIMING, { leadIn: 60, allAnswered: 20, reveal: 250, grace: 60, loadTimeout: 1500, hostGraceLobby: 200, hostGraceGame: 200 });

let server;
let base;
const phones = [];

before(async () => {
  server = createServer();
  await new Promise((r) => server.listen(0, r));
  base = `localhost:${server.address().port}`;
});
after(() => {
  phones.forEach((p) => p.socket.close());
  server.close();
  server.closeAllConnections();
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function phone() {
  const socket = new WebSocket(`ws://${base}/ws`);
  await new Promise((r, j) => { socket.on('open', r); socket.on('error', j); });
  const p = { socket, state: null, welcome: null, messages: [] };
  socket.on('message', (raw) => {
    const msg = JSON.parse(raw);
    p.messages.push(msg);
    if (msg.type === 'state') p.state = msg;
    if (msg.type === 'welcome') p.welcome = msg;
  });
  p.send = (msg) => socket.send(JSON.stringify(msg));
  p.until = async (check, ms = 4000) => {
    const end = Date.now() + ms;
    while (!check(p)) {
      if (Date.now() > end) throw new Error(`timed out waiting: ${check}`);
      await sleep(5);
    }
  };
  p.error = (code) => p.until(() => p.messages.some((m) => m.type === 'error' && m.code === code));
  phones.push(p);
  return p;
}

async function room(count = 2, settings = { rounds: 3 }) {
  const players = [await phone()];
  players[0].send({ type: 'create', name: 'Host', avatar: '🎤' });
  await players[0].until((p) => p.state);
  for (let i = 1; i < count; i++) {
    const p = await phone();
    p.send({ type: 'join', code: players[0].welcome.code, name: `P${i}` });
    await p.until(() => p.state);
    players.push(p);
  }
  players[0].send({ type: 'settings', ...settings });
  await players[0].until((p) => p.state.settings.rounds === settings.rounds);
  return { players, code: players[0].welcome.code, game: () => server.rooms.get(players[0].welcome.code) };
}

async function toPlaying(players, n) {
  await Promise.all(players.map((p) => p.until(() => p.state.round?.n === n && p.state.phase === 'loading')));
  players.forEach((p) => p.send({ type: 'ready', round: n }));
  await Promise.all(players.map((p) => p.until(() => p.state.phase === 'playing')));
  await sleep(TIMING.leadIn + 10);
}

test('scoring: faster is worth more, wrong is zero, never negative', () => {
  assert.equal(points(true, 0, 10000), 1000);
  assert.equal(points(true, 5000, 10000), 750);
  assert.equal(points(true, 10000, 10000), 500);
  assert.equal(points(true, 99999, 10000), 500);
  assert.equal(points(false, 0, 10000), 0);
});

test('a phone cannot claim an impossible response time', () => {
  assert.equal(trustedElapsed(3000, 3400), 3000); // slow network: believed
  assert.equal(trustedElapsed(10, 8000), 8000); // made up: server time
  assert.equal(trustedElapsed(9000, 2000), 2000);
  assert.equal(trustedElapsed('x', 2000), 2000);
});

test('clips are cut to the round length', () => {
  const file = fs.readdirSync('songs/demo')[0];
  const mp3 = sliceClip(fs.readFileSync(`songs/demo/${file}`), '.mp3', 0, 5);
  assert.ok(mp3.body.length > 35000 && mp3.body.length < 45000, `5 s at 64 kbps, got ${mp3.body.length}`);
  const wav = sliceClip(makeWav(20), '.wav', 4, 2.5);
  assert.equal(parseWav(wav.body).duration, 2.5);
});

test('the answer stays secret until the reveal, and can only be given once', async () => {
  const { players: [host, guest], game } = await room(2);
  host.send({ type: 'start' });
  await toPlaying([host, guest], 1);
  const secret = game().game.round;
  assert.deepEqual(host.state.round.options, guest.state.round.options);
  assert.ok(!('correct' in guest.state.round) && !('results' in guest.state.round) && !('artist' in guest.state.round));
  assert.ok(!JSON.stringify(guest.state).includes('"score":1'));
  const clip = await fetch(`http://${base}${guest.state.round.clip}`);
  assert.equal(clip.status, 200);

  guest.send({ type: 'answer', round: 1, choice: (secret.correct + 1) % 4 });
  await guest.until(() => guest.state.round.yourChoice !== null);
  guest.send({ type: 'answer', round: 1, choice: secret.correct }); // second try
  guest.send({ type: 'skip', round: 1 }); // not the host
  guest.send({ type: 'settings', rounds: 50 });
  host.send({ type: 'answer', round: 1, choice: secret.correct, score: 999999 });
  await guest.until(() => guest.state.phase === 'reveal');
  const [h, g] = guest.state.players;
  assert.equal(g.score, 0, 'the first answer counted');
  assert.ok(h.score >= 990 && h.score <= 1000, `server computed ${h.score}`);
  assert.equal(guest.state.round.correct, secret.correct);
  assert.equal(guest.state.settings.rounds, 3);
});

test('a full game reaches the final table without repeating a song, then rematches', async () => {
  const { players: [host, guest], game } = await room(2);
  host.send({ type: 'start' });
  const songs = [];
  for (let n = 1; n <= 3; n++) {
    await toPlaying([host, guest], n);
    songs.push(game().game.round.song.key);
    host.send({ type: 'skip', round: n - 1 }); // stale tap: ignored
    host.send({ type: 'answer', round: n, choice: game().game.round.correct });
    guest.send({ type: 'answer', round: n, choice: game().game.round.correct });
  }
  await host.until(() => host.state.phase === 'final');
  assert.equal(new Set(songs).size, 3);
  assert.ok(host.state.players.every((p) => p.correct === 3));
  host.send({ type: 'rematch' });
  await guest.until(() => guest.state.phase === 'lobby');
  assert.ok(guest.state.players.every((p) => p.score === 0));
});

test('host transfer, reconnection and the creator taking the room back', async () => {
  const { players: [host, guest], code } = await room(2);
  const { token, playerId } = host.welcome;
  host.socket.close();
  await guest.until(() => guest.state.hostId === guest.welcome.playerId);
  const back = await phone();
  back.send({ type: 'resume', code, token });
  await back.until(() => back.state?.hostId === playerId);
  assert.equal(back.state.players.length, 2, 'same seat, not a new player');

  const tab = await phone();
  tab.send({ type: 'resume', code, token, soft: true });
  await tab.error('seat_in_use');
});

test('removed players stay removed, and rooms have a size limit', async () => {
  const { players: [host, guest], code } = await room(2);
  host.send({ type: 'settings', maxPlayers: 2 });
  await host.until(() => host.state.settings.maxPlayers === 2);
  const extra = await phone();
  extra.send({ type: 'join', code, name: 'Third' });
  await extra.error('room_full');

  host.send({ type: 'kick', playerId: guest.welcome.playerId });
  await guest.until(() => guest.messages.some((m) => m.type === 'kicked'));
  guest.send({ type: 'resume', code, token: guest.welcome.token });
  await guest.error('kicked');
});

function makeWav(seconds) {
  const rate = 22050;
  const data = Buffer.alloc(rate * 2 * seconds);
  const head = Buffer.alloc(44);
  head.write('RIFF', 0); head.writeUInt32LE(36 + data.length, 4); head.write('WAVEfmt ', 8);
  head.writeUInt32LE(16, 16); head.writeUInt16LE(1, 20); head.writeUInt16LE(1, 22);
  head.writeUInt32LE(rate, 24); head.writeUInt32LE(rate * 2, 28); head.writeUInt16LE(2, 32); head.writeUInt16LE(16, 34);
  head.write('data', 36); head.writeUInt32LE(data.length, 40);
  return Buffer.concat([head, data]);
}

test('host songs: only the host can upload, and only what the game needs', async () => {
  const { players: [host, guest], code, game } = await room(2);
  const songs = Array.from({ length: 6 }, (_, i) => ({ id: `s${i}`, title: `Title ${i}`, artist: 'A', categories: ['tounsi'] }));
  host.send({ type: 'library', songs, categories: [] });
  host.send({ type: 'settings', category: 'tounsi', difficulty: 'expert' });
  await host.until(() => host.state.settings.category === 'tounsi');
  assert.ok(!JSON.stringify(guest.state).includes('Title 0'), 'titles are not listed to players');
  host.send({ type: 'start' });
  await host.until(() => host.messages.some((m) => m.type === 'need'));
  const need = host.messages.find((m) => m.type === 'need');
  assert.equal(need.ids.length, 3);
  assert.equal(need.seconds, 2.5);

  const upload = (id, token) => fetch(`http://${base}/upload/${code}/${id}`, { method: 'POST', headers: { 'x-player-token': token }, body: makeWav(3) });
  assert.equal((await upload(need.ids[0], guest.welcome.token)).status, 403);
  const unused = songs.find((s) => !need.ids.includes(s.id)).id;
  assert.equal((await upload(unused, host.welcome.token)).status, 403);
  for (const id of need.ids) assert.equal((await upload(id, host.welcome.token)).status, 200);
  await host.until(() => host.state.phase === 'loading');
  assert.equal(parseWav(game().game.round.clip.body).duration, 2.5);
});
