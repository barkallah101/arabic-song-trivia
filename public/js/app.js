import { t, setLanguage, language, LANGUAGES } from './i18n.js';
import { AVATARS, profile, saveProfile, readStats, recordGame, saveSession, loadSession } from './store.js';
import { Net } from './net.js';
import * as audio from './audio.js';
import * as lib from './mylibrary.js';
import { h, cassette, confetti, stopConfetti, confirmButton, toast } from './ui.js';

const $app = document.getElementById('app');
const $net = document.getElementById('net');

const ui = {
  screen: 'splash', // where we are when not in a room
  sub: null, // screen layered over the lobby
  room: null, // latest state from the server
  joinCode: '',
  pending: false,
};
let session = null; // { code, token }
let builtinCategories = [];
let view = null;
let viewKey = '';

// ---------------------------------------------------------------- helpers
const me = () => ui.room.players.find((p) => p.id === ui.room.you);
const isHost = () => ui.room.you === ui.room.hostId;
const catName = (c) => (c ? c.names[language()] || c.names.en : '');
const findCategory = (id) => ui.room?.categories.find((c) => c.id === id)
  || [...builtinCategories, ...lib.customCategories().map((c) => ({ ...c, names: { en: c.name } }))].find((c) => c.id === id);
const send = (msg) => net.send(msg);
const list = (items) => items.join(language() === 'ar' ? '، ' : ', ');

function go(screen) {
  ui.pending = false;
  if (ui.room) ui.sub = screen;
  else ui.screen = screen;
  if (screen && screen !== 'home') guardBack();
  render();
}

// Keeps the phone's back button inside the game instead of leaving the site.
function guardBack() {
  if (!history.state?.guard) history.pushState({ guard: true }, '');
}
window.addEventListener('popstate', () => {
  if (ui.room) {
    ui.sub = null;
    guardBack();
  } else {
    ui.screen = 'home';
  }
  render();
});

/** Rebuilds `el` only when `signature` changes, so typing and animations survive server updates. */
function live(el, signature, build) {
  let last;
  return () => {
    const next = JSON.stringify(signature());
    if (next === last) return;
    last = next;
    el.replaceChildren(...[build()].flat().filter(Boolean));
  };
}

const header = (title, onBack, extra) => h('header.bar', {},
  onBack ? h('button.icon', { onclick: onBack, 'aria-label': t('back') }, h('span.chevron', {}, '‹')) : h('span.icon'),
  h('h1', {}, title),
  extra || h('span.icon'));

// ---------------------------------------------------------------- network
const net = new Net({
  onOpen() {
    librarySent = '';
    if (session) send({ type: 'resume', code: session.code, token: session.token, soft: session.soft });
  },
  onStatus(connected) {
    $net.hidden = connected || !(session || ui.pending);
    $net.textContent = t('reconnecting');
  },
  onMessage(msg) {
    if (msg.type === 'welcome') {
      session = { code: msg.code, token: msg.token };
      saveSession(session);
      ui.pending = false;
      history.replaceState(history.state, '', `/?room=${msg.code}`);
      guardBack();
    } else if (msg.type === 'state') {
      const before = ui.room;
      ui.room = msg;
      $net.hidden = true;
      onState(before, msg);
      render();
    } else if (msg.type === 'need') {
      uploadSongs(msg);
    } else if (msg.type === 'kicked') {
      leaveLocal();
      toast(t('err_kicked'));
    } else if (msg.type === 'error') {
      ui.pending = false;
      if (msg.code === 'seat_in_use') {
        session = null; // that seat belongs to another open tab: join as someone new
        ui.screen = 'join';
      } else if (msg.code === 'session_expired') {
        const code = session?.code;
        const wasPlaying = Boolean(ui.room);
        leaveLocal();
        if (!wasPlaying && code && code === ui.joinCode) ui.screen = 'join';
        else if (wasPlaying) toast(t('err_session_expired'));
      } else {
        toast(t(`err_${msg.code}`));
      }
      render();
    }
  },
});

function leaveLocal() {
  session = null;
  saveSession(null);
  stopClip();
  keepAwake(false);
  ui.room = null;
  ui.sub = null;
  ui.screen = 'home';
  ui.pending = false;
  librarySent = '';
  history.replaceState(history.state, '', '/');
  render();
}

function leave() {
  send({ type: 'leave' });
  leaveLocal();
}

// ---------------------------------------------------------------- my songs → room
let libraryVersion = 0;
let librarySent = '';

async function syncLibrary() {
  const room = ui.room;
  if (!room || !isHost()) {
    librarySent = '';
    return;
  }
  if (!['lobby', 'final'].includes(room.phase)) return;
  const signature = `${room.code}:${libraryVersion}`;
  if (signature === librarySent) return;
  librarySent = signature;
  const songs = await lib.listSongs();
  send({
    type: 'library',
    songs: songs.map(({ id, title, artist, categories }) => ({ id, title, artist, categories })),
    categories: lib.customCategories(),
  });
}

let uploading = false;
async function uploadSongs({ ids, seconds }) {
  if (uploading) return;
  uploading = true;
  try {
    for (const id of ids) {
      const song = await lib.getSong(id);
      if (!song) throw new Error('song missing');
      const body = await lib.cutWav(song.wav, seconds);
      let sent = false;
      for (let attempt = 0; attempt < 3 && !sent; attempt++) {
        if (!session || ui.room?.phase !== 'uploading') return;
        try {
          const res = await fetch(`/upload/${session.code}/${id}`, {
            method: 'POST', headers: { 'x-player-token': session.token }, body,
          });
          sent = res.ok;
        } catch { /* retry */ }
        if (!sent) await new Promise((r) => setTimeout(r, 1500));
      }
      if (!sent) throw new Error('upload failed');
    }
  } catch (err) {
    console.warn(err);
    send({ type: 'uploadFailed' });
  } finally {
    uploading = false;
  }
}

// ---------------------------------------------------------------- round audio
let clip = null;
const roundKey = (room) => `${room.code}-${room.gameNumber}-${room.round.n}`;

function prepareClip(room) {
  const key = roundKey(room);
  if (clip?.key === key) return clip;
  stopClip();
  const mine = { key, choice: null, sawLoading: room.phase === 'loading' };
  const url = room.round.clip;
  const load = () => {
    mine.failed = false;
    mine.promise = audio.fetchClip(url)
      .catch(() => audio.fetchClip(url))
      .then((buffer) => { mine.buffer = buffer; })
      .catch((err) => { console.warn(err); mine.failed = true; });
    return mine.promise;
  };
  mine.load = load;
  clip = mine;
  load().then(() => {
    if (clip !== mine) return;
    send({ type: 'ready', round: room.round.n });
    render();
  });
  return mine;
}

async function startClip() {
  const mine = clip;
  await mine.promise;
  const room = ui.room;
  if (clip !== mine || !mine.buffer || mine.handle || room?.phase !== 'playing') return;
  if (!audio.canPlay()) {
    mine.blocked = true;
    return render();
  }
  mine.blocked = false;
  let delay = room.round.startAt - net.serverNow();
  let offset = 0;
  if (delay < 0) {
    // Slightly late: play it all. Very late (joined or reloaded mid-round): only what is left.
    if (mine.sawLoading && delay > -1500) delay = 0;
    else offset = -delay / 1000;
  }
  if (offset >= mine.buffer.duration - 0.2) return;
  mine.handle = audio.playBuffer(mine.buffer, delay, offset);
  mine.startedAt = performance.now() + Math.max(0, delay) - offset * 1000;
  render();
}

function stopClip() {
  clip?.handle?.stop();
}

function choose(choice) {
  const room = ui.room;
  if (room.phase !== 'playing' || !clip || clip.choice !== null || room.round.yourChoice !== null) return;
  if (net.serverNow() < room.round.startAt) return;
  clip.choice = choice;
  send({
    type: 'answer',
    round: room.round.n,
    choice,
    elapsed: clip.startedAt === undefined ? undefined : Math.round(performance.now() - clip.startedAt),
  });
  audio.buzz(20);
  audio.sfx('tap');
  render();
}

// ---------------------------------------------------------------- state changes
let wakeLock = null;
async function keepAwake(on) {
  try {
    if (on && !wakeLock && navigator.wakeLock) {
      wakeLock = await navigator.wakeLock.request('screen');
      wakeLock.addEventListener('release', () => { wakeLock = null; });
    } else if (!on && wakeLock) {
      await wakeLock.release();
    }
  } catch { /* not allowed right now */ }
}

let revealed = '';
let finished = '';

function onState(before, room) {
  keepAwake(room.phase !== 'final');
  if (before && before.phase === 'lobby' && room.phase === 'lobby' && room.players.length > before.players.length) audio.sfx('join');
  if (room.phase !== 'lobby') ui.sub = null;
  if (room.phase === 'loading') prepareClip(room);
  else if (room.phase === 'playing') {
    prepareClip(room);
    if (!clip.scheduled) {
      clip.scheduled = true;
      startClip();
    }
  } else stopClip();

  if (room.phase === 'reveal' && revealed !== roundKey(room)) {
    revealed = roundKey(room);
    const mine = room.round.results.find((r) => r.id === room.you);
    const right = mine?.choice === room.round.correct;
    audio.sfx(right ? 'correct' : 'wrong');
    audio.buzz(right ? [30, 50, 30] : 120);
  }
  const gameId = `${room.code}-${room.gameNumber}`;
  if (room.phase === 'final' && finished !== gameId) {
    finished = gameId;
    const ranked = ranking(room.players);
    const mine = room.players.find((p) => p.id === room.you);
    const won = ranked.length > 1 && mine.score > 0 && mine.score === ranked[0].score;
    recordGame(`${gameId}-${room.you}`, { score: mine.score, won, category: room.gameCategory });
    audio.sfx('win');
    confetti();
  }
  if (room.phase !== 'final') stopConfetti();
  syncLibrary();
}

const ranking = (players) => [...players].sort((a, b) => b.score - a.score || b.correct - a.correct);

// ---------------------------------------------------------------- views
function splash() {
  const tape = cassette(t('appName'));
  tape.spin(true);
  return { el: h('section.screen.splash', {}, tape.el) };
}

function home() {
  const tape = cassette('90 min');
  tape.spin(true);
  tape.el.classList.add('slow');
  return {
    el: h('section.screen.home', {},
      h('div.topline', {},
        h('div.langs', {}, Object.entries(LANGUAGES).map(([code, name]) => h('button.chip', {
          class: code === language() ? 'on' : '',
          lang: code,
          onclick: () => { saveProfile({ lang: code }); setLanguage(code); render(); },
        }, name))),
        h('button.avatar-button', { onclick: () => go('profile'), 'aria-label': t('profile') }, profile.avatar)),
      h('div.hero', {}, tape.el, h('h1', {}, t('appName')), h('p', {}, t('tagline'))),
      h('nav.stack', {},
        h('button.btn.primary', { onclick: () => go('create') }, t('create')),
        h('button.btn.secondary', { onclick: () => go('join') }, t('join')),
        h('button.btn.quiet', { onclick: () => go('songs') }, t('mySongs')))),
  };
}

function identityFields() {
  const name = h('input', {
    type: 'text', maxlength: 18, autocomplete: 'nickname', dir: 'auto', value: profile.name,
    oninput: (e) => saveProfile({ name: e.target.value.trim() }),
  });
  const grid = h('div.avatars', {});
  const draw = () => grid.replaceChildren(...AVATARS.map((a) => h('button', {
    type: 'button', class: a === profile.avatar ? 'on' : '', 'aria-pressed': String(a === profile.avatar),
    onclick: () => { saveProfile({ avatar: a }); draw(); },
  }, a)));
  draw();
  return [h('label.field', {}, h('span', {}, t('nickname')), name), h('div.field', {}, h('span', {}, t('avatar')), grid)];
}

const requireName = (form) => {
  if (profile.name) return true;
  form.querySelector('input[autocomplete=nickname]').focus();
  return false;
};

function stepper(value, min, max, onChange) {
  const out = h('output', {}, String(value));
  const step = (d) => {
    value = Math.min(max, Math.max(min, value + d));
    out.textContent = value;
    onChange(value);
  };
  return h('div.stepper', {},
    h('button', { type: 'button', onclick: () => step(-1), 'aria-label': '−' }, '−'), out,
    h('button', { type: 'button', onclick: () => step(1), 'aria-label': '+' }, '+'));
}

function enterRoom(message) {
  if (ui.pending) return;
  audio.unlock();
  ui.pending = true;
  send(message);
  if (!net.open) {
    $net.hidden = false;
    $net.textContent = t('reconnecting');
  }
}

function createView() {
  let maxPlayers = 8;
  const form = h('form.stack', {
    onsubmit: (e) => {
      e.preventDefault();
      if (requireName(form)) enterRoom({ type: 'create', name: profile.name, avatar: profile.avatar, maxPlayers });
    },
  },
  identityFields(),
  h('div.field.row', {}, h('span', {}, t('maxPlayers')), stepper(maxPlayers, 2, 12, (v) => { maxPlayers = v; })),
  h('button.btn.primary', { type: 'submit' }, t('createRoom')));
  return { el: h('section.screen', {}, header(t('create'), () => go('home')), form) };
}

function joinView() {
  const code = h('input.code-input', {
    type: 'text', maxlength: 5, autocapitalize: 'characters', autocomplete: 'off', spellcheck: false, dir: 'ltr',
    value: ui.joinCode, placeholder: '•••••',
    oninput: (e) => { ui.joinCode = e.target.value = e.target.value.toUpperCase().replace(/[^A-Z0-9]/g, ''); },
  });
  const form = h('form.stack', {
    onsubmit: (e) => {
      e.preventDefault();
      if (ui.joinCode.length !== 5) return code.focus();
      if (requireName(form)) enterRoom({ type: 'join', code: ui.joinCode, name: profile.name, avatar: profile.avatar });
    },
  },
  h('label.field', {}, h('span', {}, t('roomCode')), code),
  identityFields(),
  h('button.btn.primary', { type: 'submit' }, t('joinRoom')));
  return { el: h('section.screen', {}, header(t('join'), () => go('home')), form) };
}

function profileView() {
  const slider = (label, key, after) => h('label.field', {}, h('span', {}, label), h('input', {
    type: 'range', min: 0, max: 1, step: 0.05, value: profile[key],
    oninput: (e) => { saveProfile({ [key]: Number(e.target.value), muted: false }); audio.applyVolumes(); },
    onchange: () => { audio.unlock(); after?.(); },
  }));
  const stats = readStats();
  const favourites = Object.entries(stats.categories).sort((a, b) => b[1] - a[1]).slice(0, 3);
  return {
    el: h('section.screen', {}, header(t('profile'), () => go('home')),
      h('div.stack', {},
        identityFields(),
        h('div.field', {}, h('span', {}, t('language')), h('div.segmented', {}, Object.entries(LANGUAGES).map(([code, name]) => h('button', {
          type: 'button', class: code === language() ? 'on' : '',
          onclick: () => { saveProfile({ lang: code }); setLanguage(code); render(); },
        }, name)))),
        slider(t('musicVolume'), 'music'),
        slider(t('sfxVolume'), 'sfx', () => audio.sfx('correct')),
        h('label.field.row', {}, h('span', {}, t('haptics')), h('input.switch', {
          type: 'checkbox', checked: profile.haptics, onchange: (e) => saveProfile({ haptics: e.target.checked }),
        })),
        h('h2', {}, t('stats')),
        stats.played
          ? [h('dl.stats', {},
              h('div', {}, h('dt', {}, t('played')), h('dd', {}, String(stats.played))),
              h('div', {}, h('dt', {}, t('wins')), h('dd', {}, String(stats.wins))),
              h('div', {}, h('dt', {}, t('best')), h('dd', {}, String(stats.best)))),
            favourites.length ? h('p.muted', {}, `${t('favourites')}: `, list(favourites.map(([id, n]) => `${catName(findCategory(id)) || id} (${n})`))) : null]
          : h('p.muted', {}, t('noStats')))),
  };
}

// ---------- my songs ----------
function songsView() {
  const drafts = [];
  const player = new Audio();
  let playing = null;
  let stopTimer = 0;
  const status = h('p.muted', { role: 'status' });
  const review = h('div.stack');
  const saved = h('div.stack');
  const categories = () => [
    ...builtinCategories.filter((c) => c.id !== 'demo'),
    ...lib.customCategories().map((c) => ({ ...c, names: { en: c.name } })),
  ];
  const stop = () => {
    clearTimeout(stopTimer);
    player.pause();
    if (playing) playing.textContent = t('preview');
    playing = null;
  };
  const clock = (s) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
  let lastPicked = [];

  const picker = h('input', {
    type: 'file', multiple: true, accept: 'audio/*,.mp3,.m4a,.wav,.ogg,.aac', hidden: true,
    onchange: async (e) => {
      const files = [...e.target.files];
      e.target.value = '';
      for (const file of files) {
        status.textContent = t('reading', { name: file.name });
        try {
          // Decoding (not just reading the header) also proves this phone can use the file.
          const duration = (await lib.decodeFile(file)).length / lib.RATE;
          const url = URL.createObjectURL(file);
          const max = Math.max(0, Math.floor(duration - lib.STORED_SECONDS));
          drafts.push({
            file, url, max, start: Math.min(max, Math.floor(duration * 0.3)),
            ...lib.fromFileName(file.name), categories: new Set(lastPicked),
          });
          drawReview();
        } catch {
          toast(t('badFile', { name: file.name }));
        }
      }
      status.textContent = '';
    },
  });

  function draftCard(draft) {
    const startLabel = h('span', {}, t('startAt', { s: clock(draft.start) }));
    const chips = h('div.chips');
    const drawChips = () => chips.replaceChildren(...categories().map((c) => h('button.chip', {
      type: 'button', class: draft.categories.has(c.id) ? 'on' : '', 'aria-pressed': String(draft.categories.has(c.id)),
      onclick: () => {
        if (!draft.categories.delete(c.id)) draft.categories.add(c.id);
        lastPicked = [...draft.categories];
        drawChips();
      },
    }, `${c.emoji} ${catName(c)}`)));
    drawChips();
    const field = (key) => h('label.field', {}, h('span', {}, t(key)), h('input', {
      type: 'text', dir: 'auto', maxlength: 80, value: draft[key], oninput: (e) => { draft[key] = e.target.value; },
    }));
    const listen = h('button.btn.small.secondary', {
      type: 'button',
      onclick: () => {
        const same = playing === listen;
        stop();
        if (same) return;
        playing = listen;
        listen.textContent = t('stop');
        player.src = draft.url;
        player.onloadedmetadata = () => { player.currentTime = draft.start; };
        player.play().catch(stop);
        stopTimer = setTimeout(stop, 10000);
      },
    }, t('preview'));
    return h('article.draft', {},
      field('title'), field('artist'),
      h('div.field', {}, h('span', {}, t('categories')), chips),
      h('label.field', {}, startLabel, h('input', {
        type: 'range', min: 0, max: draft.max, step: 1, value: draft.start,
        oninput: (e) => { draft.start = Number(e.target.value); startLabel.textContent = t('startAt', { s: clock(draft.start) }); },
      })),
      h('div.row', {}, listen, h('button.btn.small.quiet', {
        type: 'button', onclick: () => { stop(); drafts.splice(drafts.indexOf(draft), 1); drawReview(); },
      }, t('del'))));
  }

  function drawReview() {
    if (!drafts.length) return review.replaceChildren();
    review.replaceChildren(...drafts.map(draftCard),
      h('button.btn.primary', { type: 'button', onclick: save }, t('save', { n: drafts.length })));
  }

  async function save(e) {
    if (drafts.some((d) => !d.title.trim() || !d.categories.size)) return toast(t('pickCategory'));
    stop();
    navigator.storage?.persist?.(); // ask the phone not to clear the songs
    const button = e.target;
    button.disabled = true;
    try {
      while (drafts.length) {
        const d = drafts[0];
        status.textContent = t('reading', { name: d.file.name });
        const samples = await lib.decodeFile(d.file);
        const from = Math.floor(d.start * lib.RATE);
        await lib.putSong({
          id: lib.newId(), title: d.title.trim(), artist: d.artist.trim(), categories: [...d.categories],
          wav: lib.makeWav(samples.subarray(from, from + lib.STORED_SECONDS * lib.RATE)),
        });
        URL.revokeObjectURL(d.url);
        drafts.shift();
        libraryVersion++;
      }
      toast(t('saved'));
    } catch (err) {
      console.warn(err);
      toast(t('saveFailed'));
    }
    status.textContent = '';
    button.disabled = false;
    drawReview();
    await drawSaved();
    syncLibrary();
  }

  async function drawSaved() {
    const songs = await lib.listSongs();
    if (!songs.length) return saved.replaceChildren(h('p.empty', {}, t('noSongs')));
    const groups = categories().map((c) => ({ c, songsInGroup: songs.filter((s) => s.categories.includes(c.id)) })).filter((g) => g.songsInGroup.length);
    saved.replaceChildren(...groups.map(({ c, songsInGroup }) => h('details', {},
      h('summary', {}, `${c.emoji} ${catName(c)}`, h('span.muted', {}, t('songCount', { n: songsInGroup.length }))),
      h('ul.rows', {}, songsInGroup.map((song) => h('li', {},
        h('span.grow', {}, h('b', {}, h('bdi', {}, song.title)), song.artist ? h('small', {}, h('bdi', {}, song.artist)) : null),
        confirmButton('btn.small.quiet', t('del'), t('sure'), async () => {
          await lib.deleteSong(song.id);
          libraryVersion++;
          await drawSaved();
          syncLibrary();
        })))))));
  }
  drawSaved();

  const newName = h('input', { type: 'text', dir: 'auto', maxlength: 30, placeholder: t('newCategory'), 'aria-label': t('newCategory') });
  return {
    el: h('section.screen', {},
      header(t('mySongs'), () => go(ui.room ? null : 'home')),
      h('p.muted', {}, t('songsNote')),
      h('button.btn.secondary', { onclick: () => picker.click() }, t('addSongs')),
      picker, status, review,
      h('form.inline', {
        onsubmit: (e) => {
          e.preventDefault();
          const name = newName.value.trim();
          if (!name) return;
          lib.addCustomCategory(name);
          newName.value = '';
          libraryVersion++;
          drawReview();
          syncLibrary();
          toast(`🎵 ${name}`);
        },
      }, newName, h('button.btn.small.secondary', { type: 'submit' }, t('addCategory'))),
      saved),
    destroy() {
      stop();
      drafts.forEach((d) => URL.revokeObjectURL(d.url));
    },
  };
}

// ---------- lobby ----------
async function invite() {
  const url = `${location.origin}/?room=${ui.room.code}`;
  const text = t('inviteText', { code: ui.room.code });
  try {
    if (navigator.share) return await navigator.share({ title: t('appName'), text, url });
    await navigator.clipboard.writeText(`${text}\n${url}`);
    toast(t('copied'));
  } catch (err) {
    if (err.name !== 'AbortError') toast(url);
  }
}

function lobby() {
  const body = h('div.stack');
  const footer = h('footer.dock');
  const update = live(body, () => [ui.room.players, ui.room.settings, ui.room.hostId, ui.room.categories], () => {
    const { room } = ui;
    const s = room.settings;
    const category = findCategory(s.category);
    const row = (label, value, target) => h(isHost() ? 'button.setting' : 'div.setting', isHost() ? { onclick: () => go(target) } : {},
      h('span', {}, label), h('b', {}, value), isHost() ? h('span.chevron.forward', {}, '›') : null);
    footer.replaceChildren(isHost()
      ? h('button.btn.primary', {
        disabled: (category?.titles ?? 0) < 4,
        onclick: () => { audio.unlock(); send({ type: 'start' }); },
      }, (category?.titles ?? 0) < 4 ? t('err_not_enough_songs') : t('start'))
      : h('p.waiting', {}, t('waitingHost')));
    return [
      h('div.ticket', {},
        h('span', {}, t('roomCode')),
        h('strong', { dir: 'ltr' }, room.code),
        h('button.btn.small.secondary', { onclick: invite }, t('invite'))),
      h('h2', {}, t('players', { n: room.players.length, max: s.maxPlayers })),
      h('ul.rows', {}, room.players.map((p) => h('li', { class: p.connected ? '' : 'away' },
        h('span.face', {}, p.avatar),
        h('span.grow', {}, h('b', {}, h('bdi', {}, p.name)),
          h('small', {}, list([p.id === room.hostId ? t('host') : null, p.id === room.you ? t('you') : null, p.connected ? null : t('offline')].filter(Boolean)))),
        isHost() && p.id !== room.you
          ? confirmButton('icon', '✕', '?', () => send({ type: 'kick', playerId: p.id }), t('remove', { name: p.name }))
          : null))),
      h('div.settings', {},
        row(t('category'), `${category?.emoji ?? ''} ${catName(category)}`, 'categories'),
        row(t('rounds'), String(s.rounds), 'settings'),
        row(t('difficulty'), t(s.difficulty), 'settings')),
      h('button.btn.small.quiet', { onclick: () => { audio.unlock(); setTimeout(() => audio.sfx('win'), 60); } }, `🔊 ${t('testSound')}`),
    ];
  });
  return {
    el: h('section.screen.docked', {}, header(t('appName'), null, confirmButton('icon.leave', t('leave'), t('leave') + '?', leave)), body, footer),
    update,
  };
}

function categoriesView() {
  const body = h('div.tiles');
  return {
    el: h('section.screen', {}, header(t('chooseCategory'), () => go(null)), body,
      h('button.btn.secondary', { onclick: () => go('songs') }, t('addOwnSongs'))),
    update: live(body, () => [ui.room.categories, ui.room.settings.category], () => ui.room.categories.map((c) => h('button.tile', {
      class: c.id === ui.room.settings.category ? 'on' : '',
      disabled: c.titles < 4,
      onclick: () => { send({ type: 'settings', category: c.id }); go(null); },
    },
    h('span.emoji', {}, c.emoji),
    h('b', {}, catName(c)),
    h('small', {}, t(c.titles < 4 ? 'needFour' : 'songCount', { n: c.count }))))),
  };
}

function settingsView() {
  const body = h('div.stack');
  let custom = ![5, 10, 15, 20].includes(ui.room.settings.rounds);
  const set = (change) => send({ type: 'settings', ...change });
  const times = { easy: [18, 25], normal: [10, 18], hard: [5, 14], expert: [2.5, 12] };
  const update = live(body, () => [ui.room.settings, custom, ui.room.players.length], () => {
    const s = ui.room.settings;
    return [
      h('div.field', {}, h('span', {}, t('rounds')),
        h('div.segmented', {}, [5, 10, 15, 20].map((n) => h('button', {
          type: 'button', class: !custom && s.rounds === n ? 'on' : '',
          onclick: () => { custom = false; set({ rounds: n }); update(); },
        }, String(n))), h('button', { type: 'button', class: custom ? 'on' : '', onclick: () => { custom = true; update(); } }, t('custom'))),
        custom ? h('input', {
          type: 'number', inputmode: 'numeric', min: 1, max: 50, value: s.rounds, 'aria-label': t('rounds'),
          onchange: (e) => set({ rounds: Math.round(Number(e.target.value)) || s.rounds }),
        }) : null),
      h('div.field', {}, h('span', {}, t('difficulty')), h('div.choices', {}, Object.entries(times).map(([level, [clipS, answerS]]) => h('button', {
        type: 'button', class: s.difficulty === level ? 'on' : '', onclick: () => set({ difficulty: level }),
      }, h('b', {}, t(level)), h('small', {}, t('clipHint', { s: clipS, a: answerS })))))),
      h('div.field.row', {}, h('span', {}, t('maxPlayers')),
        stepper(s.maxPlayers, Math.max(2, ui.room.players.length), 12, (v) => set({ maxPlayers: v }))),
    ];
  });
  return {
    el: h('section.screen', {}, header(t('settings'), () => go(null)), body,
      h('button.btn.primary', { onclick: () => go(null) }, t('done'))),
    update,
  };
}

function uploadingView() {
  const bar = h('progress', { max: 1, value: 0 });
  const count = h('p.big-number', { dir: 'ltr' });
  const tape = cassette('REC');
  tape.spin(true);
  const title = h('h2', {});
  return {
    el: h('section.screen.center', {}, tape.el, title, count, bar,
      h('div.host-only')),
    update() {
      const { done, total } = ui.room.upload;
      title.textContent = t(isHost() ? 'sendingSongs' : 'hostSending');
      count.textContent = `${done} / ${total}`;
      bar.value = total ? done / total : 0;
      const slot = this.el.querySelector('.host-only');
      if (isHost() && !slot.firstChild) slot.append(h('button.btn.quiet', { onclick: () => send({ type: 'cancelStart' }) }, t('cancel')));
    },
  };
}

// ---------- game ----------
function hostControls() {
  return h('div.row.host-tools', {},
    confirmButton('btn.small.quiet', t('skip'), t('sure'), () => send({ type: 'skip', round: ui.room.round.n })),
    confirmButton('btn.small.quiet', t('end'), t('sure'), () => send({ type: 'end' })));
}

function muteButton() {
  const button = h('button.icon', {
    'aria-label': t('mute'),
    onclick: () => { saveProfile({ muted: !profile.muted }); audio.unlock(); audio.applyVolumes(); button.textContent = profile.muted ? '🔇' : '🔊'; },
  }, profile.muted ? '🔇' : '🔊');
  return button;
}

function gameView() {
  const title = h('h1', {});
  const scores = h('ul.scores');
  const tape = cassette('');
  const timeBar = h('i');
  const timeText = h('output.seconds', { dir: 'ltr' });
  const prompt = h('p.prompt', { role: 'status' });
  const retry = h('button.btn.secondary', { hidden: true });
  const options = h('div.options');
  const tools = h('div');
  let frame = 0;
  let lastTick = 0;
  let buttons = [];

  const drawScores = live(scores, () => ui.room.players, () => ui.room.players.map((p) => h('li', {
    class: [p.answered ? 'answered' : '', p.connected ? '' : 'away', p.id === ui.room.you ? 'mine' : ''].join(' '),
  }, h('span.face', {}, p.avatar), h('span.name', { dir: 'auto' }, p.name), h('b', {}, String(p.score)), h('span.tick', {}, p.answered ? '✓' : ''))));

  function tickClock() {
    frame = requestAnimationFrame(tickClock);
    const { room } = ui;
    if (!room?.round) return;
    const { round } = room;
    if (room.phase === 'loading') {
      tape.label(t('loading'));
      tape.progress(0);
      tape.spin(false);
      timeBar.style.transform = 'scaleX(1)';
      timeText.textContent = '';
      return;
    }
    const since = (net.serverNow() - round.startAt) / 1000;
    const left = Math.max(0, round.answerSeconds - since);
    const listening = since >= 0 && since < round.clipSeconds && Boolean(clip?.handle);
    tape.spin(listening);
    tape.progress(Math.min(1, Math.max(0, since / round.answerSeconds)));
    tape.label(since < 0 ? t('getReady') : left <= 0 ? t('timeUp') : listening ? t('listen') : t('answerNow'));
    timeBar.style.transform = `scaleX(${left / round.answerSeconds})`;
    const whole = Math.ceil(Math.min(left, round.answerSeconds));
    timeText.textContent = whole;
    timeText.classList.toggle('hurry', whole <= 5);
    if (whole <= 5 && whole > 0 && whole !== lastTick && since > round.clipSeconds) {
      lastTick = whole;
      audio.sfx('tick');
    }
    const locked = clip?.choice !== null || round.yourChoice !== null;
    buttons.forEach((b) => { b.disabled = locked || since < 0 || left <= 0; });
    options.classList.toggle('waiting', since < 0);
  }

  return {
    el: h('section.screen.game', {},
      h('header.bar', {}, h('span.icon'), title, muteButton()),
      scores,
      h('div.deck', {}, tape.el, h('div.timer', {}, h('div.track', {}, timeBar), timeText)),
      retry, options, prompt, tools),
    update() {
      const { room } = ui;
      const { round } = room;
      title.textContent = t('roundOf', { n: round.n, total: round.total });
      drawScores();
      if (isHost() && !tools.firstChild) tools.append(hostControls());
      if (!isHost()) tools.replaceChildren();

      if (round.options && !buttons.length) {
        buttons = round.options.map((text, i) => h('button.option', { dir: 'auto', onclick: () => choose(i) }, text));
        options.replaceChildren(...buttons);
      } else if (!round.options) {
        options.replaceChildren(...[0, 1, 2, 3].map(() => h('div.option.ghost')));
      }
      const picked = round.yourChoice ?? clip?.choice ?? null;
      buttons.forEach((b, i) => b.classList.toggle('picked', picked === i));
      prompt.textContent = picked !== null ? t('locked') : '';

      retry.hidden = !(clip?.failed || clip?.blocked);
      retry.textContent = t(clip?.failed ? 'audioFailed' : 'tapToHear');
      retry.onclick = async () => {
        audio.unlock();
        if (clip.failed) await clip.load();
        await new Promise((r) => setTimeout(r, 80));
        startClip();
        render();
      };
      if (!frame) tickClock();
    },
    destroy() { cancelAnimationFrame(frame); },
  };
}

function revealView() {
  const { room } = ui;
  const { round } = room;
  const mine = round.results.find((r) => r.id === room.you);
  const right = mine?.choice === round.correct;
  const countdown = h('p.muted', { role: 'status' });
  const list = h('ul.rows.board');
  const tools = h('div');
  const last = round.n === round.total;
  let timer = 0;
  const tickDown = () => {
    const s = Math.max(0, Math.ceil((ui.room.round?.nextAt - net.serverNow()) / 1000) || 0);
    countdown.textContent = t(last ? 'finalIn' : 'nextRound', { s });
  };
  const drawBoard = live(list, () => ui.room.players, () => ranking(ui.room.players).map((p, i) => {
    const r = ui.room.round.results.find((x) => x.id === p.id);
    const ok = r && r.choice === ui.room.round.correct;
    return h('li', { class: p.id === ui.room.you ? 'mine' : '' },
      h('span.place', {}, String(i + 1)),
      h('span.face', {}, p.avatar),
      h('span.grow', {}, h('b', {}, h('bdi', {}, p.name)),
        h('small', { class: ok ? 'good' : 'bad' }, r ? h('bdi', { dir: 'ltr' }, `${ok ? '✓' : '✗'} ${(r.ms / 1000).toFixed(1)} s`) : t('noAnswer'))),
      h('span.gain', { class: r?.points ? 'good' : '', dir: 'ltr' }, `+${r?.points ?? 0}`),
      h('b.total', {}, String(p.score)));
  }));
  return {
    el: h('section.screen.reveal', {},
      h('header.bar', {}, h('span.icon'), h('h1', {}, t('roundOf', { n: round.n, total: round.total })), muteButton()),
      h('div.verdict', { class: right ? 'right' : 'wrong' },
        h('h2', {}, t(right ? 'correct' : mine ? 'wrong' : 'noAnswer')),
        h('p.points', { dir: 'ltr' }, `+${mine?.points ?? 0}`),
        h('p.answer', { dir: 'auto' }, round.options[round.correct]),
        round.artist ? h('p.muted', { dir: 'auto' }, round.artist) : null,
        mine && !right ? h('p.muted', { dir: 'auto' }, t('youPicked', { title: round.options[mine.choice] })) : null),
      list, countdown, tools),
    update() {
      drawBoard();
      tickDown();
      if (!timer) timer = setInterval(tickDown, 250);
      if (isHost() && !tools.firstChild) {
        tools.append(h('div.row.host-tools', {},
          h('button.btn.small.secondary', { onclick: () => send({ type: 'skip', round: ui.room.round.n }) }, t('nextNow')),
          confirmButton('btn.small.quiet', t('end'), t('sure'), () => send({ type: 'end' }))));
      }
    },
    destroy() { clearInterval(timer); },
  };
}

function finalView() {
  const body = h('div.stack');
  const rounds = ui.room.settings.rounds;
  const update = live(body, () => [ui.room.players, ui.room.hostId], () => {
    const ranked = ranking(ui.room.players);
    const tied = ranked.length > 1 && ranked[0].score === ranked[1].score;
    const podium = [ranked[1], ranked[0], ranked[2]].map((p, i) => (p
      ? h(`div.step.p${[2, 1, 3][i]}`, {},
        h('span.face', {}, p.avatar), h('span.name', { dir: 'auto' }, p.name), h('b', {}, String(p.score)),
        h('div.block', {}, String([2, 1, 3][i])))
      : h('div.step')));
    return [
      h('h2.winner', { dir: 'auto' }, tied ? t('tie') : t('winner', { name: ranked[0].name })),
      h('div.podium', { dir: 'ltr' }, podium),
      h('ul.rows.board', {}, ranked.map((p, i) => h('li', { class: p.id === ui.room.you ? 'mine' : '' },
        h('span.place', {}, String(i + 1)), h('span.face', {}, p.avatar),
        h('span.grow', {}, h('b', {}, h('bdi', {}, p.name)), h('small', {}, t('correctCount', { n: p.correct, total: rounds }))),
        h('b.total', {}, String(p.score))))),
      isHost()
        ? h('button.btn.primary', { onclick: () => { audio.unlock(); send({ type: 'rematch' }); } }, t('playAgain'))
        : h('p.waiting', {}, t('waitingRematch')),
    ];
  });
  return {
    el: h('section.screen', {}, header(t('finalTitle'), null, confirmButton('icon.leave', t('leave'), t('leave') + '?', leave)), body),
    update,
  };
}

// ---------------------------------------------------------------- render
const VIEWS = {
  splash, home, create: createView, join: joinView, profile: profileView, songs: songsView,
  lobby, categories: categoriesView, settings: settingsView, uploading: uploadingView,
  game: gameView, reveal: revealView, final: finalView,
};

function currentView() {
  const { room } = ui;
  if (!room) return [ui.screen, ''];
  if (room.phase === 'lobby') return [(isHost() || ui.sub === 'songs' ? ui.sub : null) || 'lobby', room.code];
  if (room.phase === 'uploading') return ['uploading', room.code];
  if (room.phase === 'final') return ['final', `${room.code}-${room.gameNumber}`];
  return [room.phase === 'reveal' ? 'reveal' : 'game', roundKey(room)];
}

function render() {
  const [name, id] = currentView();
  const key = `${name}|${id}|${language()}`;
  if (key !== viewKey) {
    view?.destroy?.();
    viewKey = key;
    view = VIEWS[name]();
    $app.replaceChildren(view.el);
    window.scrollTo(0, 0);
  }
  view.update?.();
}

// ---------------------------------------------------------------- start
document.addEventListener('pointerdown', () => { if (!audio.canPlay()) audio.unlock(); }, { capture: true });
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && ui.room && ui.room.phase !== 'final') keepAwake(true);
});

setLanguage(profile.lang);
const invited = new URLSearchParams(location.search).get('room')?.toUpperCase().slice(0, 5) || '';
ui.joinCode = invited;
session = loadSession(invited || undefined);
render();
fetch('/api/categories').then((r) => r.json()).then((list) => { builtinCategories = list; }).catch(() => {});
net.connect();
setTimeout(() => {
  if (ui.screen === 'splash') {
    ui.screen = invited ? 'join' : 'home';
    if (invited) guardBack();
    render();
  }
}, 1100);
