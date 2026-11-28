
import { $ } from './db.js';
import { S, pushHistory } from './state.js';
import { getFlattenedWords, fmt } from './src/playback-shim.js';
import { getState as getPlayerState, setState as setPlayerState } from './src/player/store.ts';
import * as playerService from './src/player/service.ts';
import * as config from './config.js';
import {
  getWordTapIndex,
  setWordTapIndex,
  findTapIndexNearTime,
  subscribeWordTap,
  getLineTapIndex,
  setLineTapIndex,
  findLineIndexNearTime,
} from './src/player/word-tap-store.ts';
import { posWord } from './drag.js';
import { updateSelectionCount } from './editing.js';

export { findTapIndexNearTime };

// When per-word timing is off, tapping times LINE starts instead of words.
const isLineTap = () => config.get('per_word_timing', true) === false;

export function wordTapMovePointer(delta) {
  if (isLineTap()) { lineTapMovePointer(delta); return; }
  const fw = getFlattenedWords();
  if (!fw.length) return;
  let idx = getWordTapIndex();
  if (idx < 0) {
    idx = findTapIndexNearTime(getPlayerState().positionMs);
    setWordTapIndex(idx);
  }
  const oldIdx = idx;
  idx = Math.max(0, Math.min(fw.length - 1, idx + delta));
  setWordTapIndex(idx);
  playerService.seek(fw[idx].word.startMs);
  if (oldIdx !== idx) {
    const oldEl = document.getElementById(`w-${fw[oldIdx].word.id}`);
    if (oldEl) oldEl.classList.remove('word-tap-pending');
    updateWordTapVisuals();
  }
  const el = document.getElementById(`w-${fw[idx].word.id}`);
  if (el) el.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
}

export function wordTapSetTimestamp() {
  if (isLineTap()) { lineTapSetTimestamp(); return; }
  const fw = getFlattenedWords();
  if (!fw.length) return;
  const pos = getPlayerState().positionMs;
  let idx = getWordTapIndex();
  if (idx < 0 || idx >= fw.length) {
    idx = findTapIndexNearTime(pos);
    setWordTapIndex(idx);
  }
  if (idx >= fw.length) return;

  const item = fw[idx];
  const tappedLine = item.line;
  const prevItem = idx > 0 ? fw[idx - 1] : null;

  const posMs = Math.round(pos);
  item.word.startMs = posMs;

  // Tap-to-sync never creates overlap (manual drags still can). The previous
  // word's end is trimmed to this word's start — but only when both words are
  // the same class (main/main or bg/bg), so background vocals can still
  // overlap main vocals by design. Within a line each tap sets the boundary;
  // across lines it only trims when the previous word is actually still
  // playing (so it's cut, not stretched into the inter-line gap).
  if (prevItem) {
    const sameClass = (item.word.role === 'x-bg') === (prevItem.word.role === 'x-bg');
    const trimAllowed = prevItem.lineIdx === item.lineIdx || prevItem.word.endMs > posMs;
    if (sameClass && trimAllowed) {
      prevItem.word.endMs = posMs;
      if (prevItem.word.endMs <= prevItem.word.startMs) {
        prevItem.word.endMs = prevItem.word.startMs + 50;
      }
    }
  }

  if (item.word.endMs <= item.word.startMs) {
    item.word.endMs = item.word.startMs + 100;
  }

  const ws = item.line.words;
  item.line.startMs = ws[0].startMs;
  item.line.endMs = ws[ws.length - 1].endMs;

  // Commit the tap as an undo checkpoint so a single undo reverts one tap
  // instead of jumping all the way back before the lyrics were loaded.
  pushHistory();

  let newIdx = idx + 1;
  if (newIdx >= fw.length) newIdx = fw.length - 1;

  // If line repeat is active and we've moved to a different line, loop back
  const ps = getPlayerState();
  if (ps.repeat.mode === "line" && ps.repeat.targetId != null && newIdx < fw.length) {
    const nextItem = fw[newIdx];
    const lockedIdx = S.lines.findIndex(l => l.id === ps.repeat.targetId);
    if (lockedIdx >= 0 && nextItem.lineIdx !== lockedIdx) {
      newIdx = fw.findIndex(f => f.lineIdx === lockedIdx);
    }
  }
  setWordTapIndex(newIdx);

  updateWordTapVisuals(tappedLine);
  const nextItem = fw[Math.min(newIdx, fw.length - 1)];
  if (nextItem) {
    const el = document.getElementById(`w-${nextItem.word.id}`);
    if (el) el.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }
}

// ── Line-level tap (per_word_timing off) ──

function lineTapSetTimestamp() {
  const lines = S.lines;
  if (!lines.length) return;
  const pos = getPlayerState().positionMs;
  let idx = getLineTapIndex();
  if (idx < 0 || idx >= lines.length) idx = findLineIndexNearTime(lines, pos);
  const line = lines[idx];
  line.startMs = Math.round(pos);
  if (idx > 0) {
    const prev = lines[idx - 1];
    prev.endMs = Math.round(pos);
    if (prev.endMs <= prev.startMs) prev.endMs = prev.startMs + 50;
  }
  if (line.endMs <= line.startMs) line.endMs = line.startMs + 100;
  pushHistory();
  let newIdx = idx + 1;
  if (newIdx >= lines.length) newIdx = lines.length - 1;
  const ps = getPlayerState();
  if (ps.repeat.mode === "line" && ps.repeat.targetId != null && newIdx < lines.length) {
    const nextLine = lines[newIdx];
    const lockedIdx = S.lines.findIndex(l => l.id === ps.repeat.targetId);
    if (lockedIdx >= 0 && nextLine.id !== lockedIdx) newIdx = lockedIdx;
  }
  setLineTapIndex(newIdx);
  updateWordTapVisuals(line);
  const nextLine = lines[Math.min(newIdx, lines.length - 1)];
  if (nextLine) {
    const el = document.getElementById(`trk-${nextLine.id}`);
    if (el) el.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }
}

function lineTapMovePointer(delta) {
  const lines = S.lines;
  if (!lines.length) return;
  let idx = getLineTapIndex();
  if (idx < 0) {
    idx = findLineIndexNearTime(lines, getPlayerState().positionMs);
    setLineTapIndex(idx);
  }
  const oldIdx = idx;
  idx = Math.max(0, Math.min(lines.length - 1, idx + delta));
  setLineTapIndex(idx);
  playerService.seek(lines[idx].startMs || 0);
  if (oldIdx !== idx) {
    const oldEl = document.getElementById(`w-pl-${lines[oldIdx].id}`);
    if (oldEl) oldEl.classList.remove('word-tap-pending');
    updateWordTapVisuals();
  }
  const el = document.getElementById(`trk-${lines[idx].id}`);
  if (el) el.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
}

function lineTapPrev() {
  const lines = S.lines;
  if (!lines.length) return;
  const ps = getPlayerState();
  let idx = getLineTapIndex();
  if (idx < 0) {
    idx = findLineIndexNearTime(lines, ps.positionMs);
    setLineTapIndex(idx);
  }
  const move = () => {
    setLineTapIndex(idx);
    playerService.seek(lines[idx].startMs || 0);
    updateWordTapVisuals();
    const el = document.getElementById(`trk-${lines[idx].id}`);
    if (el) el.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  };
  if (ps.repeat.mode === "line" && ps.repeat.targetId != null) {
    const lockedIdx = S.lines.findIndex(l => l.id === ps.repeat.targetId);
    if (lockedIdx < 0) return;
    if (idx > lockedIdx) { idx--; move(); }
  } else {
    if (idx > 0) { idx--; move(); }
  }
}

function lineTapNext() {
  const lines = S.lines;
  if (!lines.length) return;
  const ps = getPlayerState();
  let idx = getLineTapIndex();
  if (idx < 0) {
    idx = findLineIndexNearTime(lines, ps.positionMs);
    setLineTapIndex(idx);
  }
  const move = () => {
    setLineTapIndex(idx);
    playerService.seek(lines[idx].startMs || 0);
    updateWordTapVisuals();
    const el = document.getElementById(`trk-${lines[idx].id}`);
    if (el) el.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  };
  if (ps.repeat.mode === "line" && ps.repeat.targetId != null) {
    const lockedIdx = S.lines.findIndex(l => l.id === ps.repeat.targetId);
    if (lockedIdx < 0) return;
    if (idx < lockedIdx) { idx++; move(); }
  } else {
    if (idx < lines.length - 1) { idx++; move(); }
  }
}

function updateLineTapVisuals(tapLine) {
  const lines = S.lines;
  if (!lines.length) return;
  const idx = Math.min(getLineTapIndex(), lines.length - 1);
  if (idx < 0) return;
  const line = tapLine || lines[idx];
  document.querySelectorAll('.word-tap-pending').forEach(el => el.classList.remove('word-tap-pending'));
  const cur = getLineTapIndex();
  if (cur >= 0 && cur < lines.length) {
    const el = document.getElementById(`w-pl-${lines[cur].id}`);
    if (el) el.classList.add('word-tap-pending');
  }
  const tr = document.getElementById(`tc-${line.id}`);
  if (tr) {
    const startInfo = tr.querySelector('.track-info');
    if (startInfo) startInfo.textContent = fmt(line.startMs / 1000);
    const endInfo = tr.querySelector('.track-end-time');
    if (endInfo) endInfo.textContent = fmt(line.endMs / 1000);
  }
}

export function prevWord() {
  if (isLineTap()) { lineTapPrev(); return; }
  const fw = getFlattenedWords();
  if (!fw.length) return;
  const ps = getPlayerState();
  let idx = getWordTapIndex();
  if (idx < 0) {
    idx = findTapIndexNearTime(ps.positionMs);
    setWordTapIndex(idx);
  }

  if (ps.repeat.mode === "line" && ps.repeat.targetId != null) {
    const lockedIdx = S.lines.findIndex(l => l.id === ps.repeat.targetId);
    if (lockedIdx < 0) return;
    const firstInLine = fw.findIndex(f => f.lineIdx === lockedIdx);
    if (idx > firstInLine) {
      idx--;
      setWordTapIndex(idx);
      playerService.seek(fw[idx].word.startMs);
      updateWordTapVisuals();
      const el = document.getElementById(`w-${fw[idx].word.id}`);
      if (el) el.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    }
  } else {
    if (idx > 0) {
      idx--;
      setWordTapIndex(idx);
      playerService.seek(fw[idx].word.startMs);
      updateWordTapVisuals();
      const el = document.getElementById(`w-${fw[idx].word.id}`);
      if (el) el.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    }
  }
}

export function nextWord() {
  if (isLineTap()) { lineTapNext(); return; }
  const fw = getFlattenedWords();
  if (!fw.length) return;
  const ps = getPlayerState();
  let idx = getWordTapIndex();
  if (idx < 0) {
    idx = findTapIndexNearTime(ps.positionMs);
    setWordTapIndex(idx);
  }

  if (ps.repeat.mode === "line" && ps.repeat.targetId != null) {
    const lockedIdx = S.lines.findIndex(l => l.id === ps.repeat.targetId);
    if (lockedIdx < 0) return;
    const lastInLine = fw.map((f, i) => ({ f, i })).filter(x => x.f.lineIdx === lockedIdx).pop();
    if (lastInLine && idx < lastInLine.i) {
      idx++;
      setWordTapIndex(idx);
      playerService.seek(fw[idx].word.startMs);
      updateWordTapVisuals();
      const el = document.getElementById(`w-${fw[idx].word.id}`);
      if (el) el.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    }
  } else {
    if (idx < fw.length - 1) {
      idx++;
      setWordTapIndex(idx);
      playerService.seek(fw[idx].word.startMs);
      updateWordTapVisuals();
      const el = document.getElementById(`w-${fw[idx].word.id}`);
      if (el) el.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    }
  }
}

export function updateWordTapVisuals(tapLine) {
  if (isLineTap()) { updateLineTapVisuals(tapLine); return; }
  const fw = getFlattenedWords();
  if (!fw.length) return;
  const idx = Math.min(getWordTapIndex(), fw.length - 1);
  const item = fw[idx];
  if (!item) return;
  const line = tapLine || item.line;
  const tc = document.getElementById(`trk-${line.id}`);
  if (tc && line.words) {
    line.words.forEach(w => {
      const el = document.getElementById(`w-${w.id}`);
      if (el) {
        posWord(el, w, line);
        const durEl = el.querySelector('.word-duration');
        if (durEl) durEl.textContent = ((w.endMs - w.startMs) / 1000).toFixed(3) + 's';
      }
    });
  }
  document.querySelectorAll('.word-tap-pending').forEach(el => el.classList.remove('word-tap-pending'));
  const cur = getWordTapIndex();
  if (cur >= 0 && cur < fw.length) {
    const target = fw[cur];
    const el = document.getElementById(`w-${target.word.id}`);
    if (el) el.classList.add('word-tap-pending');
  }
  const tr = document.getElementById(`tc-${line.id}`);
  if (tr) {
    const startInfo = tr.querySelector('.track-info');
    if (startInfo) startInfo.textContent = fmt(line.startMs / 1000);
    const endInfo = tr.querySelector('.track-end-time');
    if (endInfo) endInfo.textContent = fmt(line.endMs / 1000);
  }
  let tw = 0;
  S.lines.forEach(l => { if (l.words) tw += l.words.length; });
}

export function setupWordTapClickHandler(container) {
  return (e) => {
    if (e.button && e.button !== 0) return;
    if (e.target.classList.contains('line-checkbox')) {
      updateSelectionCount();
      return;
    }
    if (isLineTap()) {
      // Line-level tap: clicking a line's placeholder block selects the line.
      const wb = e.target.closest('.word-block');
      if (wb && wb.id && wb.id.startsWith('w-pl-') && !S.dragJustFinished) {
        const lineId = Number(wb.id.slice('w-pl-'.length));
        const li = S.lines.findIndex(l => l.id === lineId);
        if (li >= 0) {
          setLineTapIndex(li);
          const ps = getPlayerState();
          const start = S.lines[li].startMs || 0;
          playerService.seek(ps.repeat.mode === "word" || ps.repeat.mode === "line" ? start : Math.max(0, start - 3000));
          updateWordTapVisuals();
          const el = document.getElementById(`trk-${lineId}`);
          if (el) el.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
        }
      }
      return;
    }
    const wb = e.target.closest('.word-block');
    if (wb && !S.dragJustFinished) {
      const wordId = Number(wb.id.replace('w-', ''));
      const fw = getFlattenedWords();
      const idx = fw.findIndex(item => item.word.id === wordId);
      if (idx >= 0) {
        setWordTapIndex(idx);
        const ps = getPlayerState();
        if (ps.repeat.mode === "word" || ps.repeat.mode === "line") {
          playerService.seek(fw[idx].word.startMs);
        } else {
          playerService.seek(Math.max(0, fw[idx].word.startMs - 3000));
        }
        setPlayerState({
          repeat: { ...ps.repeat, lockedWord: { startMs: fw[idx].word.startMs, endMs: fw[idx].word.endMs } },
        });
        updateWordTapVisuals();
        const el = document.getElementById(`w-${fw[idx].word.id}`);
        if (el) el.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      }
    }
  };
}
