// ── Playback Utilities (non-state) ──
//
// Replaces playback.js for the small, pure utilities it exported that
// weren't tied to the old 500ms-polled S.* state. The state itself now
// lives in src/player/store.ts.
//
// Modules that need fmt(), getFlattenedWords(), or the active-line
// computed value should import from here.

import { S } from "../state.js";

export function getFlattenedWords() {
  const fw = [];
  const lines = S.lines || [];
  lines.forEach((l, li) => {
    if (l.words) l.words.forEach((w, wi) => {
      fw.push({ line: l, word: w, lineIdx: li, wordIdx: wi });
    });
  });
  return fw;
}

export function fmt(s) {
  if (isNaN(s)) return "00:00.000";
  const m = Math.floor(s / 60);
  const sc = Math.floor(s % 60);
  const ms = Math.floor((s % 1) * 1000);
  const pad = (n, w) => String(n).padStart(w, "0");
  return `${pad(m, 2)}:${pad(sc, 2)}.${pad(ms, 3)}`;
}
