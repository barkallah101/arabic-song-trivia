// One game room. The server is the referee: it picks the songs, holds the right
// answers, keeps time and computes every score. Phones only send choices.
import fs from 'node:fs';
import { randomBytes, randomInt } from 'node:crypto';
import { sliceClip } from './audio.js';
import { DIFFICULTIES, points, trustedElapsed } from './scoring.js';

export const TIMING = {
  loadTimeout: 9000, // longest we wait for slow phones to download a clip
  leadIn: 1500, // gap between "everyone ready" and the music starting
  grace: 1200, // after the deadline, for answers still in flight
  allAnswered: 500,
  reveal: 8000,
  hostGraceLobby: 45000, // long, because sharing the code backgrounds the browser
  hostGraceGame: 12000,
  dropLobbyPlayer: 180000,
  uploadTimeout: 180000,
};

export const MAX_PLAYERS = 12;
const MAX_HOST_SONGS = 600;

export function shuffle(list) {
  const a = [...list];
  for (let i = a.length - 1; i > 0; i--) {
    const j = randomInt(i + 1);
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

const clean = (value, max) => String(value ?? '').replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, max);
const id = (bytes = 8) => randomBytes(bytes).toString('hex');
const sameTitle = (t) => t.trim().toLocaleLowerCase();

export class Room {
  constructor(code, library) {
    this.code = code;
    this.library = library;
    this.players = new Map();
    this.banned = new Set();
    this.hostId = null;
    this.creatorId = null;
    this.settings = { category: 'demo', rounds: 10, difficulty: 'normal', maxPlayers: 8 };
    this.hostSongs = new Map();
    this.customCategories = new Map();
    this.uploads = new Map(); // host song key -> { body, seconds }
    this.phase = 'lobby';
    this.game = null;
    this.pending = null;
    this.timers = {};
    this.emptySince = Date.now();
    this.gameNumber = 0;
  }

  // ---------- timers ----------
  after(name, ms, fn) {
    this.clear(name);
    // unref: a pending room timer alone never keeps the process alive.
    this.timers[name] = setTimeout(fn, ms).unref();
  }
  clear(name) {
    clearTimeout(this.timers[name]);
    delete this.timers[name];
  }
  dispose() {
    Object.keys(this.timers).forEach((name) => this.clear(name));
    for (const p of this.players.values()) p.send = null;
  }

  // ---------- players ----------
  get connected() {
    return [...this.players.values()].filter((p) => p.send);
  }

  join({ name, avatar }, send) {
    if (this.players.size >= this.settings.maxPlayers) return { error: 'room_full' };
    let display = clean(name, 18) || 'Player';
    const taken = new Set([...this.players.values()].map((p) => p.name));
    for (let n = 2; taken.has(display); n++) display = `${clean(name, 15) || 'Player'} ${n}`;
    const player = {
      id: id(4),
      token: id(16),
      name: display,
      avatar: clean(avatar, 8) || '🎧',
      score: 0,
      correct: 0,
      send,
    };
    this.players.set(player.id, player);
    this.creatorId ??= player.id;
    if (!this.hostId) this.hostId = player.id;
    this.emptySince = null;
    this.welcome(player);
    this.broadcast();
    return { player };
  }

  resume(token, send, soft = false) {
    if (this.banned.has(token)) return { error: 'kicked' };
    const player = [...this.players.values()].find((p) => p.token === token);
    if (!player) return { error: 'session_expired' };
    // "soft" comes from a new tab that only found the seat in storage: never steal a live one.
    if (soft && player.send) return { error: 'seat_in_use' };
    player.send = send;
    this.clear(`drop:${player.id}`);
    if (player.id === this.hostId) this.clear('host');
    this.emptySince = null;
    // The creator gets the room back between games: their phone holds the songs.
    if (player.id === this.creatorId && this.hostId !== player.id && (this.phase === 'lobby' || this.phase === 'final')) {
      this.clear('host');
      this.hostId = player.id;
      this.hostSongs.clear();
      this.customCategories.clear();
    }
    this.welcome(player);
    this.broadcast();
    if (player.id === this.hostId && this.phase === 'uploading') this.askForUploads();
    return { player };
  }

  welcome(player) {
    player.send({ type: 'welcome', code: this.code, playerId: player.id, token: player.token });
  }

  disconnect(player, send) {
    if (player.send !== send) return; // an older socket closing after a resume
    player.send = null;
    if (!this.connected.length) this.emptySince = Date.now();
    if (player.id === this.hostId) {
      const grace = this.phase === 'lobby' ? TIMING.hostGraceLobby : TIMING.hostGraceGame;
      this.after('host', grace, () => this.transferHost());
    }
    if (this.phase === 'lobby') {
      this.after(`drop:${player.id}`, TIMING.dropLobbyPlayer, () => this.remove(player.id));
    }
    this.broadcast();
    this.checkProgress();
  }

  transferHost() {
    const next = this.connected[0];
    if (!next || next.id === this.hostId) return;
    this.hostId = next.id;
    this.clear('host');
    // The old host's songs live on their phone, so they leave with them.
    if (this.phase === 'uploading') this.abortStart('host_changed');
    if (this.phase === 'lobby' || this.phase === 'final') {
      this.hostSongs.clear();
      this.customCategories.clear();
    }
    this.broadcast();
  }

  remove(playerId) {
    const player = this.players.get(playerId);
    if (!player) return;
    this.clear(`drop:${playerId}`);
    this.players.delete(playerId);
    if (playerId === this.hostId) {
      this.hostId = null;
      this.transferHost();
      if (!this.hostId) this.hostId = this.players.keys().next().value ?? null;
    }
    if (!this.connected.length) this.emptySince = Date.now();
    this.broadcast();
    this.checkProgress();
  }

  // ---------- messages ----------
  handle(player, msg) {
    const isHost = player.id === this.hostId;
    switch (msg.type) {
      case 'ready': return this.ready(player, msg.round);
      case 'answer': return this.answer(player, msg);
      case 'leave': return this.remove(player.id);
      default:
    }
    if (!isHost) return;
    switch (msg.type) {
      case 'settings': return this.updateSettings(msg);
      case 'library': return this.setHostLibrary(msg);
      case 'start': return this.start(player);
      case 'uploadFailed': return this.phase === 'uploading' && this.abortStart('upload_failed');
      case 'cancelStart': return this.phase === 'uploading' && this.abortStart(null);
      case 'skip': return this.skip(msg.round);
      case 'end': return this.end();
      case 'rematch': return this.rematch();
      case 'kick': {
        const target = this.players.get(msg.playerId);
        if (!target || target.id === this.hostId) return;
        this.banned.add(target.token);
        target.send?.({ type: 'kicked' });
        return this.remove(target.id);
      }
      default:
    }
  }

  updateSettings(msg) {
    if (this.phase !== 'lobby') return;
    const s = this.settings;
    if (typeof msg.category === 'string' && this.categoryIds().has(msg.category)) s.category = msg.category;
    if (Number.isInteger(msg.rounds)) s.rounds = Math.min(50, Math.max(1, msg.rounds));
    if (Object.hasOwn(DIFFICULTIES, msg.difficulty)) s.difficulty = msg.difficulty;
    if (Number.isInteger(msg.maxPlayers)) {
      s.maxPlayers = Math.min(MAX_PLAYERS, Math.max(2, this.players.size, msg.maxPlayers));
    }
    this.broadcast();
  }

  setHostLibrary(msg) {
    if (this.phase !== 'lobby' && this.phase !== 'final') return;
    this.customCategories.clear();
    for (const c of (Array.isArray(msg.categories) ? msg.categories : []).slice(0, 40)) {
      const cid = clean(c.id, 40);
      const name = clean(c.name, 30);
      if (!cid.startsWith('my-') || !name) continue;
      this.customCategories.set(cid, { id: cid, emoji: clean(c.emoji, 8) || '🎵', names: { en: name, fr: name, ar: name } });
    }
    this.hostSongs.clear();
    for (const song of (Array.isArray(msg.songs) ? msg.songs : []).slice(0, MAX_HOST_SONGS)) {
      const sid = clean(song.id, 40);
      const title = clean(song.title, 80);
      if (!/^[\w-]+$/.test(sid) || !title) continue;
      this.hostSongs.set(`host:${sid}`, {
        key: `host:${sid}`,
        title,
        artist: clean(song.artist, 60),
        categories: (Array.isArray(song.categories) ? song.categories : []).map((c) => clean(c, 40)),
      });
    }
    this.broadcast();
  }

  // ---------- catalogue ----------
  categoryIds() {
    return new Set([...this.library.categories.keys(), ...this.customCategories.keys()]);
  }

  pool(categoryId) {
    return [...this.library.songs, ...this.hostSongs.values()].filter((s) => s.categories.includes(categoryId));
  }

  categoryList() {
    return [...this.library.categories.values(), ...this.customCategories.values()].map((c) => {
      const songs = this.pool(c.id);
      return { ...c, count: songs.length, titles: new Set(songs.map((s) => sameTitle(s.title))).size };
    });
  }

  // ---------- starting ----------
  start(host) {
    if (this.phase !== 'lobby') return;
    const pool = this.pool(this.settings.category);
    if (new Set(pool.map((s) => sameTitle(s.title))).size < 4) {
      return host.send({ type: 'error', code: 'not_enough_songs' });
    }
    // No song twice until every song in the category has been played.
    const queue = [];
    while (queue.length < this.settings.rounds) {
      let batch = shuffle(pool);
      if (queue.length && batch[0] === queue[queue.length - 1]) batch.push(batch.shift());
      queue.push(...batch.slice(0, this.settings.rounds - queue.length));
    }
    const { clip } = DIFFICULTIES[this.settings.difficulty];
    this.pending = { queue, pool, seconds: clip };
    for (const p of this.players.values()) { p.score = 0; p.correct = 0; }

    if (this.missingUploads().length) {
      this.phase = 'uploading';
      this.after('upload', TIMING.uploadTimeout, () => this.abortStart('upload_failed'));
      this.broadcast();
      this.askForUploads();
    } else {
      this.launch();
    }
  }

  missingUploads() {
    if (!this.pending) return [];
    const keys = new Set(this.pending.queue.filter((s) => s.key.startsWith('host:')).map((s) => s.key));
    return [...keys].filter((key) => !(this.uploads.get(key)?.seconds >= this.pending.seconds));
  }

  askForUploads() {
    const host = this.players.get(this.hostId);
    host?.send?.({ type: 'need', ids: this.missingUploads().map((k) => k.slice(5)), seconds: this.pending.seconds });
  }

  receiveUpload(token, songId, body) {
    const host = this.players.get(this.hostId);
    if (!host || host.token !== token) return false;
    const key = `host:${songId}`;
    if (this.phase !== 'uploading' || !this.missingUploads().includes(key)) return false;
    let cut;
    try {
      cut = sliceClip(body, '.wav', 0, this.pending.seconds);
    } catch {
      return false;
    }
    this.uploads.set(key, { body: cut.body, seconds: this.pending.seconds });
    this.after('upload', TIMING.uploadTimeout, () => this.abortStart('upload_failed'));
    if (this.missingUploads().length) this.broadcast();
    else this.launch();
    return true;
  }

  abortStart(reason) {
    this.clear('upload');
    this.pending = null;
    this.phase = 'lobby';
    if (reason) this.players.get(this.hostId)?.send?.({ type: 'error', code: reason });
    this.broadcast();
  }

  launch() {
    this.clear('upload');
    const { queue, pool, seconds } = this.pending;
    this.pending = null;
    this.gameNumber += 1;
    const wanted = new Set(queue.map((s) => s.key));
    for (const key of this.uploads.keys()) if (!wanted.has(key)) this.uploads.delete(key);
    this.game = { queue, pool, seconds, index: -1, round: null, category: this.settings.category, difficulty: this.settings.difficulty };
    this.nextRound();
  }

  // ---------- rounds ----------
  clipFor(song) {
    const { seconds } = this.game;
    if (song.key.startsWith('host:')) {
      const stored = this.uploads.get(song.key);
      return sliceClip(stored.body, '.wav', 0, seconds);
    }
    return sliceClip(fs.readFileSync(song.file), song.ext, song.start, seconds);
  }

  nextRound() {
    this.clear('next');
    this.clear('reveal');
    const game = this.game;
    game.index += 1;
    if (game.index >= game.queue.length) return this.finish();

    const song = game.queue[game.index];
    let clip;
    try {
      clip = this.clipFor(song);
    } catch (err) {
      console.warn(`Skipping "${song.title}": ${err.message}`);
      return this.nextRound();
    }
    const others = new Map();
    for (const s of shuffle(game.pool)) {
      if (sameTitle(s.title) !== sameTitle(song.title)) others.set(sameTitle(s.title), s.title);
      if (others.size === 3) break;
    }
    const options = shuffle([song.title, ...others.values()]);
    game.round = {
      n: game.index + 1,
      clipId: id(12),
      clip,
      song,
      options,
      correct: options.indexOf(song.title),
      answers: new Map(),
      ready: new Set(),
      startAt: null,
    };
    this.phase = 'loading';
    this.after('load', TIMING.loadTimeout, () => this.play());
    this.broadcast();
  }

  ready(player, n) {
    if (this.phase !== 'loading' || n !== this.game.round.n) return;
    this.game.round.ready.add(player.id);
    this.checkProgress();
  }

  checkProgress() {
    const here = this.connected;
    if (!here.length || !this.game?.round) return;
    const round = this.game.round;
    if (this.phase === 'loading' && here.every((p) => round.ready.has(p.id))) this.play();
    else if (this.phase === 'playing' && here.every((p) => round.answers.has(p.id))) {
      this.after('reveal', TIMING.allAnswered, () => this.reveal());
    }
  }

  play() {
    if (this.phase !== 'loading') return;
    this.clear('load');
    const round = this.game.round;
    const { answer } = DIFFICULTIES[this.game.difficulty];
    round.startAt = Date.now() + TIMING.leadIn;
    round.limit = answer * 1000;
    this.phase = 'playing';
    this.after('reveal', TIMING.leadIn + round.limit + TIMING.grace, () => this.reveal());
    this.broadcast();
  }

  answer(player, msg) {
    if (this.phase !== 'playing') return;
    const round = this.game.round;
    if (msg.round !== round.n || round.answers.has(player.id)) return; // one answer, no changes
    if (!Number.isInteger(msg.choice) || msg.choice < 0 || msg.choice >= round.options.length) return;
    const serverElapsed = Date.now() - round.startAt;
    if (serverElapsed < -100) return;
    const elapsed = trustedElapsed(msg.elapsed, serverElapsed);
    if (elapsed > round.limit) return;
    const correct = msg.choice === round.correct;
    round.answers.set(player.id, { choice: msg.choice, elapsed, correct, points: points(correct, elapsed, round.limit) });
    this.broadcast();
    this.checkProgress();
  }

  reveal() {
    if (this.phase !== 'playing') return;
    this.clear('reveal');
    const round = this.game.round;
    for (const [playerId, a] of round.answers) {
      const player = this.players.get(playerId);
      if (!player) continue;
      player.score += a.points;
      if (a.correct) player.correct += 1;
    }
    this.phase = 'reveal';
    round.nextAt = Date.now() + TIMING.reveal;
    this.after('next', TIMING.reveal, () => this.nextRound());
    this.broadcast();
  }

  skip(n) {
    if (n !== this.game?.round?.n) return; // a tap meant for the round that just ended
    if (this.phase === 'loading' || this.phase === 'playing' || this.phase === 'reveal') {
      this.clear('load');
      this.nextRound();
    }
  }

  end() {
    if (this.phase === 'uploading') return this.abortStart(null);
    if (!this.game || this.phase === 'final' || this.phase === 'lobby') return;
    this.finish();
  }

  finish() {
    ['load', 'reveal', 'next'].forEach((t) => this.clear(t));
    this.phase = 'final';
    this.broadcast();
  }

  rematch() {
    if (this.phase !== 'final') return;
    this.game = null;
    this.phase = 'lobby';
    for (const p of this.players.values()) {
      p.score = 0;
      p.correct = 0;
      if (!p.send) this.after(`drop:${p.id}`, TIMING.dropLobbyPlayer, () => this.remove(p.id));
    }
    this.broadcast();
  }

  // ---------- state ----------
  clip(clipId) {
    const round = this.game?.round;
    return round && round.clipId === clipId && this.phase !== 'lobby' ? round.clip : null;
  }

  stateFor(player, shared) {
    const state = { ...shared, you: player.id };
    const round = this.game?.round;
    if (round && state.round) {
      const mine = round.answers.get(player.id);
      state.round = { ...state.round, yourChoice: mine ? mine.choice : null };
    }
    return state;
  }

  broadcast() {
    const round = this.game?.round;
    const inRound = round && ['loading', 'playing', 'reveal'].includes(this.phase);
    const shared = {
      type: 'state',
      code: this.code,
      hostId: this.hostId,
      phase: this.phase,
      settings: this.settings,
      gameNumber: this.gameNumber,
      gameCategory: this.game?.category ?? null,
      categories: this.categoryList(),
      players: [...this.players.values()].map((p) => ({
        id: p.id,
        name: p.name,
        avatar: p.avatar,
        score: p.score,
        correct: p.correct,
        connected: Boolean(p.send),
        answered: Boolean(round?.answers.has(p.id)),
      })),
    };
    if (this.phase === 'uploading') {
      const total = new Set(this.pending.queue.filter((s) => s.key.startsWith('host:')).map((s) => s.key)).size;
      shared.upload = { total, done: total - this.missingUploads().length };
    }
    if (inRound) {
      shared.round = {
        n: round.n,
        total: this.game.queue.length,
        clip: `/clip/${this.code}/${round.clipId}`,
        clipSeconds: this.game.seconds,
        answerSeconds: DIFFICULTIES[this.game.difficulty].answer,
      };
      // Titles appear when the music does; the right one only at the reveal.
      if (this.phase !== 'loading') {
        shared.round.startAt = round.startAt;
        shared.round.options = round.options;
      }
      if (this.phase === 'reveal') {
        shared.round.correct = round.correct;
        shared.round.artist = round.song.artist;
        shared.round.nextAt = round.nextAt;
        shared.round.results = [...round.answers].map(([playerId, a]) => ({
          id: playerId, choice: a.choice, points: a.points, ms: Math.round(a.elapsed),
        }));
      }
    }
    for (const player of this.players.values()) {
      player.send?.({ ...this.stateFor(player, shared), serverNow: Date.now() });
    }
  }
}
