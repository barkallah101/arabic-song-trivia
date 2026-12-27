export const DIFFICULTIES = {
  easy: { clip: 18, answer: 25 },
  normal: { clip: 10, answer: 18 },
  hard: { clip: 5, answer: 14 },
  expert: { clip: 2.5, answer: 12 },
};

export const MAX_POINTS = 1000;
export const MIN_CORRECT_POINTS = 500;

/** A correct answer earns 500–1000 depending on speed. Anything else earns 0. */
export function points(correct, elapsedMs, limitMs) {
  if (!correct) return 0;
  const left = Math.min(1, Math.max(0, 1 - elapsedMs / limitMs));
  return Math.round(MIN_CORRECT_POINTS + (MAX_POINTS - MIN_CORRECT_POINTS) * left);
}

// The phone measures time from the moment its audio starts. We believe it only
// if it is close to what the server saw, so a slow connection is forgiven but a
// made-up time is not.
export const TOLERANCE_MS = 1500;

export function trustedElapsed(reported, serverElapsed) {
  const server = Math.max(0, serverElapsed);
  if (typeof reported !== 'number' || !Number.isFinite(reported)) return server;
  if (reported > server + 250 || reported < server - TOLERANCE_MS) return server;
  return Math.max(0, reported);
}
