// Web Audio: precise clip start times, separate music / effects volume, synthesized effects.
import { profile } from './store.js';

let ctx = null;
let musicGain = null;
let sfxGain = null;

function context() {
  if (ctx) return ctx;
  const Ctor = window.AudioContext || window.webkitAudioContext;
  ctx = new Ctor();
  musicGain = ctx.createGain();
  sfxGain = ctx.createGain();
  musicGain.connect(ctx.destination);
  sfxGain.connect(ctx.destination);
  applyVolumes();
  return ctx;
}

export function applyVolumes() {
  if (!ctx) return;
  musicGain.gain.value = profile.muted ? 0 : profile.music;
  sfxGain.gain.value = profile.muted ? 0 : profile.sfx;
}

/** Call from a tap: phones only allow sound after the user has touched the page. */
export function unlock() {
  try {
    // Lets iPhones play through the ringer's silent switch.
    if (navigator.audioSession) navigator.audioSession.type = 'playback';
    const c = context();
    if (c.state !== 'running') c.resume();
    const source = c.createBufferSource();
    source.buffer = c.createBuffer(1, 1, 22050);
    source.connect(c.destination);
    source.start();
  } catch {
    // No audio support; the round screen will say so.
  }
}

export const canPlay = () => ctx?.state === 'running';

export async function fetchClip(url) {
  const res = await fetch(url, { cache: 'no-store' });
  if (!res.ok) throw new Error(`clip ${res.status}`);
  const bytes = await res.arrayBuffer();
  return new Promise((resolve, reject) => context().decodeAudioData(bytes, resolve, reject));
}

export function playBuffer(buffer, delayMs = 0, offset = 0) {
  const c = context();
  const source = c.createBufferSource();
  const gain = c.createGain();
  source.buffer = buffer;
  source.connect(gain);
  gain.connect(musicGain);
  const at = c.currentTime + Math.max(0, delayMs) / 1000;
  const length = buffer.duration - offset;
  gain.gain.setValueAtTime(1, at);
  gain.gain.setValueAtTime(1, at + Math.max(0, length - 0.15));
  gain.gain.linearRampToValueAtTime(0, at + length); // no click at the cut
  source.start(at, offset);
  return {
    source,
    stop() {
      try { source.stop(); } catch { /* already stopped */ }
    },
  };
}

function beep(freq, at, length, type = 'sine', level = 0.3) {
  const c = context();
  const osc = c.createOscillator();
  const gain = c.createGain();
  osc.type = type;
  osc.frequency.value = freq;
  gain.gain.setValueAtTime(0.0001, c.currentTime + at);
  gain.gain.exponentialRampToValueAtTime(level, c.currentTime + at + 0.015);
  gain.gain.exponentialRampToValueAtTime(0.0001, c.currentTime + at + length);
  osc.connect(gain);
  gain.connect(sfxGain);
  osc.start(c.currentTime + at);
  osc.stop(c.currentTime + at + length + 0.02);
}

const EFFECTS = {
  tap: () => beep(520, 0, 0.07, 'triangle'),
  join: () => { beep(440, 0, 0.1); beep(660, 0.08, 0.14); },
  tick: () => beep(880, 0, 0.05, 'square', 0.08),
  correct: () => [523, 659, 784, 1047].forEach((f, i) => beep(f, i * 0.07, 0.22, 'triangle')),
  wrong: () => { beep(220, 0, 0.18, 'sawtooth', 0.15); beep(165, 0.14, 0.3, 'sawtooth', 0.15); },
  win: () => [523, 523, 784, 659, 784, 1047].forEach((f, i) => beep(f, i * 0.13, 0.28, 'triangle')),
};

export function sfx(name) {
  if (canPlay()) EFFECTS[name]?.();
}

export function buzz(pattern) {
  if (profile.haptics && navigator.vibrate && navigator.userActivation?.hasBeenActive !== false) navigator.vibrate(pattern);
}
