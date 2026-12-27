// The host's own songs. They live in this phone's browser storage (IndexedDB),
// already trimmed to a short mono clip, so they are small and carry no file tags.
export const RATE = 22050;
export const STORED_SECONDS = 20; // the longest round plays 18

let dbPromise = null;

function db() {
  dbPromise ||= new Promise((resolve, reject) => {
    const req = indexedDB.open('ast-library', 1);
    req.onupgradeneeded = () => req.result.createObjectStore('songs', { keyPath: 'id' });
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbPromise;
}

async function run(mode, action) {
  const tx = (await db()).transaction('songs', mode);
  const req = action(tx.objectStore('songs'));
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve(req.result);
    tx.onerror = tx.onabort = () => reject(tx.error);
  });
}

export const listSongs = () => run('readonly', (s) => s.getAll()).catch(() => []);
export const getSong = (id) => run('readonly', (s) => s.get(id));
export const putSong = (song) => run('readwrite', (s) => s.put(song));
export const deleteSong = (id) => run('readwrite', (s) => s.delete(id));

export function customCategories() {
  try {
    return JSON.parse(localStorage.getItem('ast.categories')) || [];
  } catch {
    return [];
  }
}

export function addCustomCategory(name) {
  const category = { id: `my-${Date.now().toString(36)}`, name, emoji: '🎵' };
  localStorage.setItem('ast.categories', JSON.stringify([...customCategories(), category]));
  return category;
}

export const newId = () => Array.from(crypto.getRandomValues(new Uint8Array(8)), (b) => b.toString(16).padStart(2, '0')).join('');

/** Decodes any audio file this phone can play into mono samples at RATE. */
export async function decodeFile(file) {
  const Ctor = window.OfflineAudioContext || window.webkitOfflineAudioContext;
  const context = new Ctor(1, 1, RATE);
  const bytes = await file.arrayBuffer();
  const audio = await new Promise((resolve, reject) => context.decodeAudioData(bytes, resolve, reject));
  const mono = new Float32Array(audio.length);
  for (let c = 0; c < audio.numberOfChannels; c++) {
    const channel = audio.getChannelData(c);
    for (let i = 0; i < mono.length; i++) mono[i] += channel[i] / audio.numberOfChannels;
  }
  return mono;
}

export function makeWav(samples) {
  const view = new DataView(new ArrayBuffer(44 + samples.length * 2));
  const text = (at, s) => [...s].forEach((ch, i) => view.setUint8(at + i, ch.charCodeAt(0)));
  text(0, 'RIFF');
  view.setUint32(4, 36 + samples.length * 2, true);
  text(8, 'WAVE');
  text(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, RATE, true);
  view.setUint32(28, RATE * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  text(36, 'data');
  view.setUint32(40, samples.length * 2, true);
  samples.forEach((s, i) => view.setInt16(44 + i * 2, Math.max(-1, Math.min(1, s)) * 32767, true));
  return new Blob([view], { type: 'audio/wav' });
}

/** The first `seconds` of a WAV made by makeWav. */
export async function cutWav(blob, seconds) {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  const length = Math.min(bytes.length - 44, Math.floor(seconds * RATE) * 2);
  const out = bytes.slice(0, 44 + length);
  const view = new DataView(out.buffer);
  view.setUint32(4, 36 + length, true);
  view.setUint32(40, length, true);
  return new Blob([out], { type: 'audio/wav' });
}

export function fromFileName(name) {
  const base = name.replace(/\.[^.]+$/, '').replace(/_/g, ' ').trim();
  const cut = base.indexOf(' - ');
  return cut === -1 ? { artist: '', title: base } : { artist: base.slice(0, cut).trim(), title: base.slice(cut + 3).trim() };
}
