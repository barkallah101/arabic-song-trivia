// Loads the songs that ship with the server: songs/<category-id>/*.mp3|*.wav
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';

const AUDIO = new Set(['.mp3', '.wav']);

function readJson(file) {
  if (!fs.existsSync(file)) return {};
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    console.warn(`Ignoring ${file}: ${err.message}`);
    return {};
  }
}

export function fromFileName(fileName) {
  const base = fileName.replace(/\.[^.]+$/, '').replace(/_/g, ' ').trim();
  const cut = base.indexOf(' - ');
  if (cut === -1) return { artist: '', title: base };
  return { artist: base.slice(0, cut).trim(), title: base.slice(cut + 3).trim() };
}

export function loadLibrary(songsDir, builtinCategories) {
  const categories = new Map(builtinCategories.map((c) => [c.id, c]));
  const songs = [];
  if (!fs.existsSync(songsDir)) return { categories, songs };

  for (const entry of fs.readdirSync(songsDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const id = entry.name.toLowerCase();
    const dir = path.join(songsDir, entry.name);
    const meta = readJson(path.join(dir, 'category.json'));
    const details = readJson(path.join(dir, 'songs.json'));
    if (!categories.has(id) || meta.names) {
      const name = entry.name;
      categories.set(id, {
        id,
        emoji: meta.emoji || categories.get(id)?.emoji || '🎵',
        names: { en: name, fr: name, ar: name, ...categories.get(id)?.names, ...meta.names },
      });
    }
    for (const file of fs.readdirSync(dir).sort()) {
      const ext = path.extname(file).toLowerCase();
      if (!AUDIO.has(ext)) continue;
      const info = { ...fromFileName(file), ...details[file] };
      songs.push({
        key: 'lib:' + createHash('sha1').update(`${id}/${file}`).digest('hex').slice(0, 12),
        title: info.title,
        artist: info.artist,
        start: Number(info.start) || 0,
        categories: [id, ...(Array.isArray(info.also) ? info.also : [])],
        file: path.join(dir, file),
        ext,
      });
    }
  }
  return { categories, songs };
}
