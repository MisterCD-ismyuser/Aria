// ── CD Store - single source of truth for optical-disc state ──
//
// The Discs page and future CD player/bar subscribe here. Python returns
// snake_case JSON from cd_status(); this module normalizes it once so UI code
// never has to guess whether a field exists.

export type CdMediaKind = "none" | "audio" | "data" | "mixed" | "unknown";
export type CdRepeatMode = "off" | "one" | "all";

export interface CdTrack {
  number: number;
  start_lba: number;
  duration_ms: number;
  is_audio: boolean;
  title: string;
}

export interface CdTrackMeta {
  title: string;
  artist: string;
  duration_ms: number;
}

export interface CdCurrentTrack {
  index: number;
  number: number;
  title: string;
  artist: string;
  album: string;
  album_artist: string;
  cover_url: string;
  duration_ms: number;
  start_ms: number;
  stream_id: number;
  stream_url: string;
  visualizer_url: string;
  path: string;
}

export interface CdFileTrack {
  file_path: string;
  title: string;
  artist: string;
  album: string;
  album_artist: string;
  cover_art_path: string;
  duration_ms: number;
}

export interface CdMetadata {
  disc_id: string;
  found: boolean;
  album: string;
  artist: string;
  album_artist: string;
  year: string;
  genre: string;
  mbid: string;
  cover_url: string;
  tracks: Record<string, CdTrackMeta>;
  error: string;
}

export interface CdDrive {
  device: string;
  name: string;
  vendor: string;
  model: string;
  label: string;
  removable: boolean;
  drive_status: number | null;
  drive_status_label: string;
  has_media: boolean;
  media_kind: CdMediaKind;
  disc_status: number | null;
  tracks: CdTrack[];
  track_count: number;
  audio_track_count: number;
  total_duration_ms: number;
  media_size_bytes: number;
  leadout_lba: number | null;
  disc_id: string;
  error: string;
  toc_error: string;
}

export interface CdState {
  drives: CdDrive[];
  selectedDevice: string;
  activeDrive: CdDrive | null;
  loading: boolean;
  error: string | null;
  metadata: CdMetadata | null;
  metadataLoading: boolean;
  playerActive: boolean;
  playerState: string;
  isPlaying: boolean;
  isPaused: boolean;
  currentIndex: number;
  currentTrack: CdCurrentTrack | null;
  positionMs: number;
  durationMs: number;
  volume: number;
  repeat: CdRepeatMode;
  shuffle: boolean;
  fileQueue: CdFileTrack[];
  fileQueueActive: boolean;
  trackQueue: CdTrack[];
  trackQueueActive: boolean;
}

const INITIAL: CdState = {
  drives: [],
  selectedDevice: "",
  activeDrive: null,
  loading: false,
  error: null,
  metadata: null,
  metadataLoading: false,
  playerActive: false,
  playerState: "stopped",
  isPlaying: false,
  isPaused: false,
  currentIndex: -1,
  currentTrack: null,
  positionMs: 0,
  durationMs: 0,
  volume: 0.5,
  repeat: "off",
  shuffle: false,
  fileQueue: [],
  fileQueueActive: false,
  trackQueue: [],
  trackQueueActive: false,
};

let state: CdState = { ...INITIAL };
const listeners = new Set<(s: CdState) => void>();

function notify(): void {
  for (const fn of listeners) {
    try {
      fn(state);
    } catch (e) {
      console.error("[aria-player] cd-store subscriber error", e);
    }
  }
}

export function getCdState(): CdState {
  return state;
}

export function subscribeCd(fn: (s: CdState) => void): () => void {
  listeners.add(fn);
  fn(state);
  return () => listeners.delete(fn);
}

export function setCdLoading(loading: boolean): void {
  state = { ...state, loading };
  notify();
}

export function setCdError(error: string | null): void {
  state = { ...state, error, loading: false };
  notify();
}

function str(v: unknown, fallback = ""): string {
  return typeof v === "string" ? v : fallback;
}

function num(v: unknown, fallback = 0): number {
  return typeof v === "number" && Number.isFinite(v) ? v : fallback;
}

function normalizeTrack(raw: any): CdTrack {
  return {
    number: num(raw?.number),
    start_lba: num(raw?.start_lba),
    duration_ms: num(raw?.duration_ms),
    is_audio: raw?.is_audio !== false,
    title: str(raw?.title),
  };
}

function normalizeDrive(raw: any): CdDrive {
  const tracks: CdTrack[] = Array.isArray(raw?.tracks)
    ? raw.tracks.map(normalizeTrack)
    : [];
  return {
    device: str(raw?.device),
    name: str(raw?.name),
    vendor: str(raw?.vendor),
    model: str(raw?.model),
    label: str(raw?.label) || str(raw?.model) || str(raw?.device),
    removable: raw?.removable !== false,
    drive_status: typeof raw?.drive_status === "number" ? raw.drive_status : null,
    drive_status_label: str(raw?.drive_status_label, "unknown"),
    has_media: raw?.has_media === true,
    media_kind: (str(raw?.media_kind, "unknown") as CdMediaKind) || "unknown",
    disc_status: typeof raw?.disc_status === "number" ? raw.disc_status : null,
    tracks,
    track_count: num(raw?.track_count, tracks.length),
    audio_track_count: num(
      raw?.audio_track_count,
      tracks.filter((t) => t.is_audio).length,
    ),
    total_duration_ms: num(raw?.total_duration_ms),
    media_size_bytes: num(raw?.media_size_bytes),
    leadout_lba: typeof raw?.leadout_lba === "number" ? raw.leadout_lba : null,
    disc_id: str(raw?.disc_id),
    error: str(raw?.error),
    toc_error: str(raw?.toc_error),
  };
}

export function applyCdStatus(payload: unknown): void {
  let data: any = payload;
  if (typeof payload === "string") {
    try {
      data = JSON.parse(payload || "{}");
    } catch (_) {
      setCdError("Could not read the disk status response.");
      return;
    }
  }
  if (!data || typeof data !== "object") {
    setCdError("Could not read the disk status response.");
    return;
  }
  if (data.ok === false) {
    setCdError(str(data.error, "Disk detection failed."));
    return;
  }

  const drives: CdDrive[] = Array.isArray(data.drives)
    ? data.drives.map(normalizeDrive)
    : [];
  let selected = str(data.selected);
  if (!drives.some((d) => d.device === selected)) {
    selected = drives[0]?.device || "";
  }
  const active =
    drives.find((d) => d.device === selected) || drives[0] || null;

  const nextDiscId = active?.disc_id || "";
  const discKey = (drive: CdDrive | null): string =>
    drive
      ? `${drive.device}|${drive.disc_id || drive.label || ""}|${drive.media_size_bytes || 0}|${drive.media_kind}`
      : "";
  const discChanged = discKey(active) !== discKey(state.activeDrive);
  const keepMetadata = !!nextDiscId && state.metadata?.disc_id === nextDiscId;
  state = {
    ...state,
    drives,
    selectedDevice: selected,
    activeDrive: active,
    loading: false,
    error: null,
    metadata: keepMetadata ? state.metadata : null,
    metadataLoading: keepMetadata ? state.metadataLoading : false,
    fileQueue: discChanged ? [] : state.fileQueue,
    fileQueueActive: discChanged ? false : state.fileQueueActive,
    trackQueue: discChanged ? [] : state.trackQueue,
    trackQueueActive: discChanged ? false : state.trackQueueActive,
  };
  notify();
}

function normalizeMetadata(raw: any, fallbackDiscId: string): CdMetadata {
  const tracks: Record<string, CdTrackMeta> = {};
  const rawTracks = raw?.tracks;
  if (rawTracks && typeof rawTracks === "object") {
    for (const [key, value] of Object.entries(rawTracks as Record<string, any>)) {
      tracks[key] = {
        title: str(value?.title),
        artist: str(value?.artist),
        duration_ms: num(value?.duration_ms),
      };
    }
  }
  return {
    disc_id: str(raw?.disc_id) || fallbackDiscId,
    found: raw?.found === true,
    album: str(raw?.album),
    artist: str(raw?.artist),
    album_artist: str(raw?.album_artist),
    year: str(raw?.year),
    genre: str(raw?.genre),
    mbid: str(raw?.mbid),
    cover_url: str(raw?.cover_url),
    tracks,
    error: str(raw?.error),
  };
}

export function setCdMetadataLoading(loading: boolean): void {
  state = { ...state, metadataLoading: loading };
  notify();
}

export function applyCdMetadata(payload: unknown): void {
  let data: any = payload;
  if (typeof payload === "string") {
    try {
      data = JSON.parse(payload || "{}");
    } catch (_) {
      setCdMetadataLoading(false);
      return;
    }
  }
  if (!data || typeof data !== "object") {
    setCdMetadataLoading(false);
    return;
  }
  const activeDisc = state.activeDrive?.disc_id || "";
  const discId = str(data.disc_id) || activeDisc;
  if (activeDisc && discId !== activeDisc) {
    // A stale lookup from the previous disc; ignore it.
    return;
  }
  const metadata = normalizeMetadata(data, discId);
  state = { ...state, metadata, metadataLoading: false };
  notify();
}

function normalizeCurrentTrack(raw: any): CdCurrentTrack {
  return {
    index: num(raw?.index),
    number: num(raw?.number),
    title: str(raw?.title),
    artist: str(raw?.artist),
    album: str(raw?.album),
    album_artist: str(raw?.album_artist),
    cover_url: str(raw?.cover_url),
    duration_ms: num(raw?.duration_ms),
    start_ms: num(raw?.start_ms),
    stream_id: num(raw?.stream_id),
    stream_url: str(raw?.stream_url),
    visualizer_url: str(raw?.visualizer_url),
    path: str(raw?.path),
  };
}

export function applyCdPlayerState(playerState: string): void {
  const newState = str(playerState, "stopped") || "stopped";
  const active = ["loading", "playing", "paused"].includes(newState);
  const stopped = newState === "stopped" || newState === "ended";
  state = {
    ...state,
    playerState: newState,
    playerActive: active,
    isPlaying: newState === "playing",
    isPaused: newState === "paused",
    currentIndex: stopped ? -1 : state.currentIndex,
    currentTrack: stopped ? null : state.currentTrack,
    positionMs: stopped ? 0 : state.positionMs,
    durationMs: stopped ? 0 : state.durationMs,
  };
  notify();
}

export function applyCdTrack(payload: unknown): void {
  let data: any = payload;
  if (typeof payload === "string") {
    try {
      data = JSON.parse(payload || "{}");
    } catch (_) {
      return;
    }
  }
  if (!data || typeof data !== "object") return;
  const track = normalizeCurrentTrack(data);
  state = {
    ...state,
    currentTrack: track,
    currentIndex: track.index,
    durationMs: track.duration_ms,
    positionMs: 0,
  };
  notify();
}

export function applyCdPosition(payload: unknown): void {
  let data: any = payload;
  if (typeof payload === "string") {
    try {
      data = JSON.parse(payload || "{}");
    } catch (_) {
      return;
    }
  }
  if (!data || typeof data !== "object") return;
  const pos = num(data.position_ms);
  // Recover from a missed "playing" state event: observed playback progress
  // means the transport is playing, even if the state was still "loading".
  const playing =
    state.playerActive &&
    state.playerState !== "paused" &&
    state.playerState !== "stopped" &&
    state.playerState !== "ended";
  state = {
    ...state,
    positionMs: pos,
    durationMs: num(data.duration_ms, state.durationMs),
    isPlaying: playing ? true : state.isPlaying,
    isPaused: playing ? false : state.isPaused,
    playerState: playing ? "playing" : state.playerState,
  };
  notify();
}

export function setCdVolumeState(volume: number): void {
  state = { ...state, volume: Math.max(0, Math.min(1, Number(volume) || 0)) };
  notify();
}

export function setCdFileQueue(files: CdFileTrack[]): void {
  state = {
    ...state,
    fileQueue: Array.isArray(files) ? files.filter((file) => !!file?.file_path) : [],
    fileQueueActive: Array.isArray(files) && files.length > 0,
  };
  notify();
}

/** Reorder the mounted-file queue in place, keeping the cursor on the same
 *  track. Used by drag-and-drop in the CD playlist panel. */
export function moveCdFileInQueue(fromIndex: number, toIndex: number): void {
  const files = state.fileQueue;
  if (fromIndex === toIndex) return;
  if (fromIndex < 0 || fromIndex >= files.length) return;
  if (toIndex < 0 || toIndex >= files.length) return;
  const next = [...files];
  const [item] = next.splice(fromIndex, 1);
  next.splice(toIndex, 0, item);
  let currentIndex = state.currentIndex;
  if (fromIndex === currentIndex) {
    currentIndex = toIndex;
  } else if (fromIndex < currentIndex && toIndex >= currentIndex) {
    currentIndex--;
  } else if (fromIndex > currentIndex && toIndex <= currentIndex) {
    currentIndex++;
  }
  state = { ...state, fileQueue: next, currentIndex };
  notify();
}

export function removeCdFileFromQueue(index: number): void {
  const files = state.fileQueue;
  if (index < 0 || index >= files.length || index === state.currentIndex) return;
  const next = [...files];
  next.splice(index, 1);
  const currentIndex = index < state.currentIndex ? state.currentIndex - 1 : state.currentIndex;
  state = {
    ...state,
    fileQueue: next,
    fileQueueActive: next.length > 0,
    currentIndex: Math.max(0, currentIndex),
  };
  notify();
}

export function clearCdFileQueue(): void {
  state = { ...state, fileQueue: [], fileQueueActive: false };
  notify();
}

export function setCdTrackQueue(tracks: CdTrack[]): void {
  state = {
    ...state,
    trackQueue: Array.isArray(tracks) ? tracks.filter((track) => track && track.number > 0) : [],
    trackQueueActive: Array.isArray(tracks) && tracks.length > 0,
  };
  notify();
}

export function removeCdTrackFromQueue(index: number): void {
  const tracks = state.trackQueue;
  if (index < 0 || index >= tracks.length || index === state.currentIndex) return;
  const next = [...tracks];
  next.splice(index, 1);
  const currentIndex = index < state.currentIndex ? state.currentIndex - 1 : state.currentIndex;
  state = {
    ...state,
    trackQueue: next,
    trackQueueActive: next.length > 0,
    currentIndex: Math.max(0, currentIndex),
  };
  notify();
}

export function clearCdTrackQueue(): void {
  state = { ...state, trackQueue: [], trackQueueActive: false };
  notify();
}

export function moveCdTrackInQueue(fromIndex: number, toIndex: number): void {
  const tracks = state.trackQueue;
  if (fromIndex === toIndex) return;
  if (fromIndex < 0 || fromIndex >= tracks.length) return;
  if (toIndex < 0 || toIndex >= tracks.length) return;
  const next = [...tracks];
  const [item] = next.splice(fromIndex, 1);
  next.splice(toIndex, 0, item);
  let currentIndex = state.currentIndex;
  if (fromIndex === currentIndex) {
    currentIndex = toIndex;
  } else if (fromIndex < currentIndex && toIndex >= currentIndex) {
    currentIndex--;
  } else if (fromIndex > currentIndex && toIndex <= currentIndex) {
    currentIndex++;
  }
  state = { ...state, trackQueue: next, currentIndex };
  notify();
}

export function applyCdFileCovers(covers: Record<string, string>): void {
  if (!covers || !state.fileQueue.length) return;
  let changed = false;
  const queue = state.fileQueue.map((file) => {
    const cover = covers[file.file_path];
    if (cover && cover !== file.cover_art_path) {
      changed = true;
      return { ...file, cover_art_path: cover };
    }
    return file;
  });
  let currentTrack = state.currentTrack;
  if (currentTrack?.path && covers[currentTrack.path]) {
    const cover = covers[currentTrack.path];
    const url = "/local" + cover.split("/").map(encodeURIComponent).join("/");
    if (currentTrack.cover_url !== url) {
      currentTrack = { ...currentTrack, cover_url: url };
      changed = true;
    }
  }
  if (changed) {
    state = { ...state, fileQueue: queue, currentTrack };
    notify();
  }
}

export function setCdRepeatState(mode: CdRepeatMode): void {
  state = { ...state, repeat: mode };
  notify();
}

export function setCdShuffleState(enabled: boolean): void {
  state = { ...state, shuffle: !!enabled };
  notify();
}

export function selectCdDevice(device: string): void {
  const active = state.drives.find((d) => d.device === device) || null;
  state = {
    ...state,
    selectedDevice: device || state.selectedDevice,
    activeDrive: active,
  };
  notify();
}

export function resetCdState(): void {
  state = { ...INITIAL };
  notify();
}
