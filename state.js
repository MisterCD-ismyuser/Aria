
import { $ } from './db.js';
import * as bridge from './bridge.js';

// ── Global State (mutable object for ES module compatibility) ──
// Playback state (position, isPlaying, volume, speed, repeat) lives in
// src/player/store.ts as the single source of truth.

export const S = {
  // ── Lyrics Data ──
  lines: [],
  editingLine: null,
  dragJustFinished: false,

  // ── Active line tracking (computed from player position by editor) ──
  activeLineId: null,
  prevActiveLineId: null,

  // ── File Info ──
  audioFilename: '',
  audioFullname: '',
  lyricsFilename: '',
  lyricsFullname: '',
  originalFilename: 'lyrics',
  lastAudioFile: null,
  lastLyricsFile: null,
  lastImportFormat: 'lrc',

  // ── History / Undo ──
  history: [{lines:[], audioFN:'', lyricsFN:'', audioFull:'', lyricsFull:'', origFN:'lyrics'}],
  histIdx: 0,
  // History index of the last loaded/saved state. dirty = histIdx !== this,
  // so undoing back to the baseline reads as clean.
  baselineHistIdx: 0,
  modalHistory: [],
  modalHistIdx: -1,
  // True while the editor content differs from the baseline (last loaded or
  // saved state). Drives the "resume unsaved work?" prompt on the next visit.
  dirty: false,

  // ── Waveform Rendering ──
  audioBuffer: null,
  audioBlob: null,
  waveformCache: new Map(),
  waveformObserver: null,
  isWaveformEnabled: true,
  isWordHighlightEnabled: true,

  // ── Auto-Time / Whisper / Demucs ──
  whisperRunning: false,
  whisperAbortController: null,
  pendingWhisperResult: null,
  demucsSession: null,
};

// ── History ──
export function pushHistory() {
  const { lines, audioFilename, lyricsFilename, audioFullname, lyricsFullname, originalFilename, history, histIdx } = S;
  const snap = {
    lines: JSON.parse(JSON.stringify(lines)),
    audioFN: audioFilename,
    lyricsFN: lyricsFilename,
    audioFull: audioFullname,
    lyricsFull: lyricsFullname,
    origFN: originalFilename
  };

  const current = history[histIdx];
  if (current && JSON.stringify(current.lines) === JSON.stringify(snap.lines)) {
      if (current.audioFN === snap.audioFN && current.lyricsFN === snap.lyricsFN) {
        return;
      }
  }

  S.history = history.slice(0, S.histIdx + 1);
  S.history.push(snap);
  if (S.history.length > 50) {
    S.history.shift();
    // The oldest entry (index 0) was removed, so every index shifted down.
    // If the baseline itself was that entry, it no longer exists - treat the
    // editor as unsaved until the next save re-baselines.
    if (S.baselineHistIdx > 0) S.baselineHistIdx--;
    else S.baselineHistIdx = -1;
  }
  S.histIdx = S.history.length - 1;
  syncDirty();
  saveSession();
  scheduleHistorySave();
  if (typeof document !== 'undefined') {
    document.dispatchEvent(new CustomEvent('lyrics-data-changed'));
  }
}

let _saveTimeout = null;      // session flush (~2s)
let _historyTimeout = null;   // undo history flush (~30s)

// The editor is dirty when the current history position differs from the
// baseline (last loaded/saved state). Undoing back to the baseline reads clean.
function syncDirty() {
  S.dirty = S.histIdx !== S.baselineHistIdx;
  bridge.setEditorDirty(S.dirty);
}

function _writeSession() {
    try {
        const session = {
            lines: S.lines,
            audioFN: S.audioFilename,
            lyricsFN: S.lyricsFilename,
            audioFull: S.audioFullname,
            lyricsFull: S.lyricsFullname,
            origFN: S.originalFilename,
            lastImportFormat: S.lastImportFormat,
            isWaveformEnabled: S.isWaveformEnabled,
            audioPath: (typeof window !== 'undefined' && window._nativeAudioPath) || '',
            dirty: !!S.dirty,
        };
        bridge.saveEditorSession(session);
    } catch(e) { console.error("Auto-save failed", e); }
}

function _writeHistory() {
    try {
        const histSession = {
            history: S.history,
            histIdx: S.histIdx
        };
        bridge.saveEditorHistory(histSession);
    } catch(e) { console.error("Auto-save failed", e); }
}

// Session flushes quickly (it's the crash-resume data); undo history keeps a
// longer cadence (it's the multi-MB blob).
export function saveSession() {
    if (_saveTimeout) clearTimeout(_saveTimeout);
    _saveTimeout = setTimeout(() => { _saveTimeout = null; _writeSession(); }, 2000);
}

export function scheduleHistorySave() {
    if (_historyTimeout) clearTimeout(_historyTimeout);
    _historyTimeout = setTimeout(() => { _historyTimeout = null; _writeHistory(); }, 30000);
}

export function flushSession() {
    if (_saveTimeout) clearTimeout(_saveTimeout);
    if (_historyTimeout) clearTimeout(_historyTimeout);
    _saveTimeout = null;
    _historyTimeout = null;
    _writeSession();
    _writeHistory();
}

// Mark the current editor state as saved/exported (no unsaved-work prompt).
// The current history position becomes the baseline, so an undo back to it
// reads as clean.
export function markClean() {
    S.baselineHistIdx = S.histIdx;
    S.dirty = false;
    bridge.setEditorDirty(false);
    _writeSession();
}

export async function loadSession() {
    const data = await bridge.getEditorSession();
    if (!data) return false;
    try {
        const snap = data;
        S.lines = snap.lines || [];
        S.audioFilename = snap.audioFN || '';
        S.lyricsFilename = snap.lyricsFN || '';
        S.audioFullname = snap.audioFull || '';
        S.lyricsFullname = snap.lyricsFull || '';
        S.originalFilename = snap.origFN || 'lyrics';
        S.lastImportFormat = snap.lastImportFormat || 'lrc';
        S.dirty = !!snap.dirty;
        bridge.setEditorDirty(S.dirty);
        if (snap.isWaveformEnabled !== undefined) {
            S.isWaveformEnabled = snap.isWaveformEnabled;
            const btn = $('btn-toggle-waveform');
            if (btn) btn.style.color = S.isWaveformEnabled ? 'var(--accent)' : 'var(--text-muted)';
        }

        const histData = await bridge.getEditorHistory();
        if (histData) {
            try {
                if (histData && Array.isArray(histData.history) && histData.history.length > 0) {
                    S.history = histData.history;
                    S.histIdx = typeof histData.histIdx === 'number' ? histData.histIdx : S.history.length - 1;
                } else {
                    initializeFallbackHistory();
                }
            } catch(_e) {
                initializeFallbackHistory();
            }
        } else {
            initializeFallbackHistory();
        }

        function initializeFallbackHistory() {
            S.history = [{
                lines: JSON.parse(JSON.stringify(S.lines)),
                audioFN: S.audioFilename,
                lyricsFN: S.lyricsFilename,
                audioFull: S.audioFullname,
                lyricsFull: S.lyricsFullname,
                origFN: S.originalFilename
            }];
            S.histIdx = 0;
        }

        // A resumed session with unsaved work has no baseline (it stays dirty
        // until saved/exported); a clean one re-baselines at its current head.
        S.baselineHistIdx = S.dirty ? -1 : S.histIdx;

        const { renderTimeline } = await import('./script.js');
        renderTimeline();
        return snap;
    } catch(e) {
        console.error("Session load failed", e);
        return false;
    }
}

// ── Modal History (Local to Edit Modal) ──
export function pushModalHistory() {
  const val = $('edit-text-input').value;
  if (S.modalHistIdx >= 0 && S.modalHistory[S.modalHistIdx] === val) return;
  S.modalHistory = S.modalHistory.slice(0, S.modalHistIdx + 1);
  S.modalHistory.push(val);
  if (S.modalHistory.length > 100) S.modalHistory.shift();
  S.modalHistIdx = S.modalHistory.length - 1;
}

export async function modalUndo() {
  if (S.modalHistIdx > 0) {
    S.modalHistIdx--;
    $('edit-text-input').value = S.modalHistory[S.modalHistIdx];
    const { updateEditHighlighter } = await import('./editing.js');
    updateEditHighlighter();
  }
}

export async function modalRedo() {
  if (S.modalHistIdx < S.modalHistory.length - 1) {
    S.modalHistIdx++;
    $('edit-text-input').value = S.modalHistory[S.modalHistIdx];
    const { updateEditHighlighter } = await import('./editing.js');
    updateEditHighlighter();
  }
}

export async function applySnapshot(snap) {
  if (!snap) return;
  S.lines = JSON.parse(JSON.stringify(snap.lines));
  S.audioFilename = snap.audioFN;
  S.lyricsFilename = snap.lyricsFN;
  S.audioFullname = snap.audioFull;
  S.lyricsFullname = snap.lyricsFull;
  S.originalFilename = snap.origFN;

  S.waveformCache.clear();

  const { renderTimeline } = await import('./script.js');
  renderTimeline();
  saveSession();
  // Let the lyrics overlay re-merge its translation display after undo/redo.
  if (typeof document !== 'undefined') {
    document.dispatchEvent(new CustomEvent('lyrics-data-changed'));
  }
}

export function undo() { if(S.histIdx>0){S.histIdx--; syncDirty(); applySnapshot(S.history[S.histIdx]);} }
export function redo() { if(S.histIdx<S.history.length-1){S.histIdx++; syncDirty(); applySnapshot(S.history[S.histIdx]);} }
