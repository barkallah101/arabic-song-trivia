// Small things remembered on this phone: profile, statistics and the room to rejoin.
export const AVATARS = ['🎤', '🎧', '🎸', '🥁', '🎺', '🎻', '🪕', '📻', '🌙', '⭐', '🐪', '🌴', '🦊', '🐱', '🦁', '🍉'];

function read(storage, key, fallback) {
  try {
    return JSON.parse(window[storage].getItem(key)) ?? fallback;
  } catch {
    return fallback;
  }
}

function write(storage, key, value) {
  try {
    if (value === null) window[storage].removeItem(key);
    else window[storage].setItem(key, JSON.stringify(value));
  } catch {
    // Private browsing: the game still works, it just forgets.
  }
}

const browserLanguage = () => ['ar', 'fr'].find((l) => navigator.language?.startsWith(l)) || 'en';

export const profile = {
  name: '',
  avatar: AVATARS[Math.floor(Math.random() * AVATARS.length)],
  lang: browserLanguage(),
  music: 0.9,
  sfx: 0.6,
  haptics: true,
  muted: false,
  ...read('localStorage', 'ast.profile', {}),
};

export function saveProfile(changes) {
  Object.assign(profile, changes);
  write('localStorage', 'ast.profile', profile);
}

export const readStats = () => ({ played: 0, wins: 0, best: 0, categories: {}, ...read('localStorage', 'ast.stats', {}) });

export function recordGame(gameId, { score, won, category }) {
  const stats = readStats();
  if (stats.last === gameId) return;
  stats.last = gameId;
  stats.played += 1;
  if (won) stats.wins += 1;
  stats.best = Math.max(stats.best, score);
  if (category) stats.categories[category] = (stats.categories[category] || 0) + 1;
  write('localStorage', 'ast.stats', stats);
}

// sessionStorage survives a reload of this tab; localStorage covers a phone that
// closed the tab while you were in another app.
export function saveSession(session) {
  const value = session && { ...session, at: Date.now() };
  write('sessionStorage', 'ast.session', value);
  write('localStorage', 'ast.session', value);
}

export function loadSession(code) {
  const mine = read('sessionStorage', 'ast.session', null);
  if (mine && (!code || mine.code === code)) return mine;
  const last = read('localStorage', 'ast.session', null);
  if (last && code && last.code === code && Date.now() - last.at < 30 * 60 * 1000) return { ...last, soft: true };
  return null;
}
