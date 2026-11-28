// ── Player Store - single source of truth for playback state ──
//
// All UI subscribes to this store. The bridge-adapter updates it from
// Python events; the service dispatches user actions through the bridge.

export type PlayerState = "loading" | "playing" | "paused" | "stopped" | "ended";

export type RepeatMode = "off" | "line" | "word" | "song" | "playlist";

export interface Track {
  id: number | null;
  path: string;
  title: string;
  artist: string;
  album: string;
  durationMs: number;
  resumeMs: number;
  artPath: string;
  chapterStartMs: number;
  chapterDurationMs: number;
}

export interface RepeatState {
  mode: RepeatMode;
  targetId: number | null;
  lockedWord: { startMs: number; endMs: number } | null;
}

export interface PlayerStoreState {
  track: Track | null;
  positionMs: number;
  isPlaying: boolean;
  isPaused: boolean;
  isLoading: boolean;
  volume: number;
  speed: number;
  repeat: RepeatState;
  error: string | null;
}

const INITIAL: PlayerStoreState = {
  track: null,
  positionMs: 0,
  isPlaying: false,
  isPaused: false,
  isLoading: false,
  volume: 0.5,
  speed: 1,
  repeat: { mode: "off", targetId: null, lockedWord: null },
  error: null,
};

let state: PlayerStoreState = { ...INITIAL };
const listeners = new Set<(s: PlayerStoreState) => void>();

export function getState(): PlayerStoreState {
  return state;
}

export function setState(patch: Partial<PlayerStoreState>): void {
  const next = { ...state, ...patch };
  if (shallowEqual(state, next)) return;
  state = next;
  for (const fn of listeners) {
    try {
      fn(state);
    } catch (e) {
      console.error("[aria-player] subscriber error", e);
    }
  }
}

export function subscribe(fn: (s: PlayerStoreState) => void): () => void {
  listeners.add(fn);
  fn(state);
  return () => listeners.delete(fn);
}

export function reset(): void {
  setState({ ...INITIAL, repeat: { ...INITIAL.repeat } });
}

function shallowEqual(a: PlayerStoreState, b: PlayerStoreState): boolean {
  if (a === b) return true;
  if (a.track !== b.track) return false;
  if (a.positionMs !== b.positionMs) return false;
  if (a.isPlaying !== b.isPlaying) return false;
  if (a.isPaused !== b.isPaused) return false;
  if (a.isLoading !== b.isLoading) return false;
  if (a.volume !== b.volume) return false;
  if (a.speed !== b.speed) return false;
  if (a.error !== b.error) return false;
  if (a.repeat.mode !== b.repeat.mode) return false;
  if (a.repeat.targetId !== b.repeat.targetId) return false;
  return true;
}
