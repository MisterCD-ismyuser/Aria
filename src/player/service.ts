// ── Player Service - dispatches user actions to the bridge ──
//
// All commands go through bridge.* once each. The store is updated
// optimistically (so UI feels instant); the bridge-adapter reconciles
// with events from Python.

import * as bridge from "../../bridge.js";
import * as config from "../../config.js";
import { getState, setState } from "./store.js";
import { getQueueState, setCurrent } from "./queue.js";
import type { RepeatMode } from "./store.js";

export function isReady(): boolean {
  return bridge.isReady();
}

export function loadTrack(path: string, autoPlay = true, editorMode = false, chapterStartMs = -1): void {
  if (!bridge.isReady()) return;
  setState({
    isLoading: true,
    positionMs: 0,
    error: null,
  });
  if (chapterStartMs >= 0) {
    bridge.loadAudioChapter(path, autoPlay, editorMode, chapterStartMs);
  } else {
    bridge.loadAudio(path, autoPlay, editorMode);
  }
}

export function preloadStandby(path: string): void {
  if (!bridge.isReady() || !path) return;
  bridge.preloadStandby(path);
}

/**
 * Update the track's display metadata (artist, album) after the track
 * has been loaded. Call this when loading from the library where you have
 * full song metadata beyond just the filename.
 */
export function updateTrackMeta(artist: string, album: string): void {
  const s = getState();
  const base = s.track || { path: "", title: "", artist: "", album: "", artPath: "", durationMs: 0, resumeMs: 0 };
  setState({ track: { ...base, artist: artist || "", album: album || "" } });
}

/**
 * Update the track's cover art path after loading from the library.
 */
export function updateTrackArt(artPath: string): void {
  const s = getState();
  const base = s.track || { path: "", title: "", artist: "", album: "", artPath: "", durationMs: 0, resumeMs: 0 };
  setState({ track: { ...base, artPath: artPath || "" } });
}

export function play(): void {
  if (!bridge.isReady()) return;
  bridge.play();
  // Don't optimistically flip isPlaying - let the bridge event drive it.
  // Avoids races where a "loading" event arriving after would clobber it.
}

export function pause(): void {
  if (!bridge.isReady()) return;
  bridge.pause();
  setState({ isPlaying: false, isPaused: true });
}

export function stop(): void {
  if (!bridge.isReady()) return;
  bridge.stop();
  setState({ isPlaying: false, isPaused: true, positionMs: 0 });
}

export function togglePlay(): void {
  const s = getState();
  if (s.isPlaying) {
    pause();
  } else if (!s.track) {
    // No track loaded - play from queue
    const qs = getQueueState();
    if (qs.items.length > 0) {
      const idx = Math.max(0, qs.currentIndex);
      const item = qs.items[idx];
      if (item) {
        setCurrent(idx);
        updateTrackMeta(item.artist, item.album);
        updateTrackArt(item.cover_art_path);
        loadTrack(item.file_path);
        play();
      }
    }
  } else {
    play();
  }
}

export function seek(positionMs: number): void {
  if (!bridge.isReady()) return;
  if (positionMs == null || isNaN(positionMs)) return;
  const ms = Math.max(0, Math.round(positionMs));
  setState({ positionMs: ms });
  bridge.seek(ms);
}

// Throttle the actual bridge.setVolume call so a fast slider drag doesn't spam
// a QWebChannel round-trip (plus mpv IPC) on every input event. The store/UI
// updates immediately; the last volume is flushed shortly after.
let _volTimer: ReturnType<typeof setTimeout> | null = null;
let _volPending: number | null = null;
function flushVolume(): void {
  if (_volPending !== null && bridge.isReady()) {
    // Audio taper - expand low end so slider feels natural
    const curved = _volPending <= 0 ? 0 : Math.pow(_volPending, 0.5);
    bridge.setVolume(curved);
    _volPending = null;
  }
}
function scheduleVolumeUpdate(v: number): void {
  _volPending = v;
  if (!_volTimer) {
    _volTimer = setTimeout(() => {
      _volTimer = null;
      flushVolume();
    }, 80);
  }
}

export function setVolume(volume: number): void {
  const v = Math.max(0, Math.min(1, volume));
  setState({ volume: v });
  if (bridge.isReady()) scheduleVolumeUpdate(v);
  if (!_skipPersist) persistPrefs();
}

export function setSpeed(speed: number): void {
  const s = Math.max(0.1, Math.min(4, speed));
  setState({ speed: s });
  if (bridge.isReady()) bridge.setSpeed(s);
  if (!_skipPersist) persistPrefs();
}

// Temporarily suppress persistPrefs() calls from setVolume/setSpeed.
// Used during startup restoration so we don't overwrite the saved
// config values with the store's initial defaults.
let _skipPersist = false;
export function setSkipPersist(v: boolean) { _skipPersist = v; }

// Debounced so a rapid volume drag sends one saveConfig over the bridge
// instead of one per input event (the JS->bridge call isn't otherwise throttled).
let _persistTimer: ReturnType<typeof setTimeout> | null = null;
function persistPrefs(): void {
  if (_persistTimer) clearTimeout(_persistTimer);
  _persistTimer = setTimeout(() => {
    _persistTimer = null;
    try {
      const s = getState();
      config.set("volume", s.volume);
      config.set("playback_speed", s.speed);
    } catch (e) {
      // Fallback: if config isn't loaded yet, send a raw saveConfig.
      if (bridge.isReady()) {
        const s = getState();
        bridge.saveConfig(JSON.stringify({ volume: s.volume, playback_speed: s.speed }));
      }
    }
  }, 300);
}

export interface RepeatWindow {
  startMs: number;
  endMs: number;
}

const REPEAT_TOAST: Record<RepeatMode, string> = {
  off: 'Repeat Off',
  song: 'Repeat Song',
  playlist: 'Repeat Playlist',
  word: 'Repeat Word',
  line: 'Repeat Line',
};

function showToast(msg: string): void {
  const el = document.createElement('div');
  el.textContent = msg;
  el.className = 'aria-toast';
  document.body.appendChild(el);
  setTimeout(() => el.remove(), 2500);
}

export function setRepeat(mode: RepeatMode, targetId: number | null = null, window: RepeatWindow | null = null): void {
  const prev = getState().repeat;
  if (mode !== prev.mode) showToast(REPEAT_TOAST[mode]);
  const nextLockedWord = mode === "word" ? (window ?? prev.lockedWord) : prev.lockedWord;
  setState({ repeat: { mode, targetId, lockedWord: nextLockedWord } });
  if (!bridge.isReady()) return;
  bridge.setRepeatMode(JSON.stringify({
    mode,
    target_id: targetId,
    start_ms: window?.startMs,
    end_ms: window?.endMs,
  }));
}

export function clearRepeat(): void {
  setRepeat("off", null);
}

/** Stop playback, unload the current track, and reset player state.
 *  Does NOT clear the queue - call clearQueue() separately if needed. */
export function clearAll(): void {
  if (bridge.isReady()) {
    bridge.stop();
  }
  setState({ track: null, isPlaying: false, isPaused: false, positionMs: 0, isLoading: false });
}
