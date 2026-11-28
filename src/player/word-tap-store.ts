// ── Word Tap Index Store ──
//
// Tiny store for the word-tap cursor. Lives next to the player store but
// is independent - it doesn't relate to the mpv process, only to the
// editor's UI state.

import { getFlattenedWords } from "../playback-shim.js";

let index = -1;
const listeners = new Set<(i: number) => void>();

export function getWordTapIndex(): number {
  return index;
}

export function setWordTapIndex(i: number): void {
  if (i === index) return;
  index = i;
  for (const fn of listeners) {
    try { fn(index); } catch (e) { console.error("[aria-tap] subscriber", e); }
  }
}

export function subscribeWordTap(fn: (i: number) => void): () => void {
  listeners.add(fn);
  fn(index);
  return () => listeners.delete(fn);
}

export function findTapIndexNearTime(ms: number): number {
  const fw = getFlattenedWords();
  if (!fw.length) return 0;
  let best = 0, bestDist = Infinity;
  fw.forEach((item, i) => {
    const d = Math.abs(item.word.startMs - ms);
    if (d < bestDist) { bestDist = d; best = i; }
  });
  return best;
}

// ── Line-level tap cursor (per_word_timing off) ──

let lineIndex = -1;
const lineListeners = new Set<(i: number) => void>();

export function getLineTapIndex(): number {
  return lineIndex;
}

export function setLineTapIndex(i: number): void {
  if (i === lineIndex) return;
  lineIndex = i;
  for (const fn of lineListeners) {
    try { fn(lineIndex); } catch (e) { console.error("[aria-tap] line subscriber", e); }
  }
}

export function subscribeLineTap(fn: (i: number) => void): () => void {
  lineListeners.add(fn);
  fn(lineIndex);
  return () => lineListeners.delete(fn);
}

export function findLineIndexNearTime(lines: { startMs?: number }[], ms: number): number {
  if (!lines.length) return 0;
  let best = 0, bestDist = Infinity;
  lines.forEach((l, i) => {
    const d = Math.abs((l.startMs || 0) - ms);
    if (d < bestDist) { bestDist = d; best = i; }
  });
  return best;
}
