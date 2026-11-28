// ── CD Actions - bridge commands for optical discs ──
//
// Phase 1 covers detection/eject. Playback, ripping, burning, backup, and
// restore actions will be added here in later phases, keeping UI modules free
// of direct bridge calls.

import * as bridge from "../../bridge.js";
import * as service from "./service.js";
import {
  applyCdMetadata,
  applyCdPlayerState,
  applyCdPosition,
  applyCdStatus,
  applyCdTrack,
  getCdState,
  selectCdDevice,
  clearCdFileQueue,
  setCdError,
  setCdFileQueue,
  setCdLoading,
  setCdMetadataLoading,
  setCdRepeatState,
  setCdShuffleState,
  setCdVolumeState,
} from "./cd-store.js";

let _refreshing = false;

function settle(
  raw: any,
  onValue: (value: any) => void,
  onFinally?: () => void,
): void {
  const finish = () => {
    try {
      onFinally?.();
    } catch (_) {}
  };
  if (raw && typeof raw.then === "function") {
    raw
      .then((value: any) => {
        try {
          onValue(value);
        } finally {
          finish();
        }
      })
      .catch((e: any) => {
        setCdError(String(e?.message || e));
        finish();
      });
  } else {
    try {
      onValue(raw);
    } finally {
      finish();
    }
  }
}

function localCdUrl(path: string): string {
  return path ? "/local" + path.split("/").map(encodeURIComponent).join("/") : "";
}

function cdFileTrack(index: number, file: any): any {
  const filePath = String(file?.path || file?.file_path || "");
  const artist = String(file?.artist || "");
  const album = String(file?.album || "");
  return {
    file_path: filePath,
    title: String(file?.title || file?.name || ""),
    artist,
    album,
    album_artist: String(file?.album_artist || artist),
    cover_art_path: String(file?.cover_art_path || ""),
    duration_ms: Number(file?.duration_ms) || 0,
  };
}

export async function playCdFiles(files: any[], index = 0): Promise<void> {
  const queue = (files || []).map((file, i) => cdFileTrack(i, file)).filter((file) => file.file_path);
  if (!queue.length) return;
  const safeIndex = Math.max(0, Math.min(Number(index) || 0, queue.length - 1));
  setCdFileQueue(queue);
  const file = queue[safeIndex];
  applyCdTrack({
    index: safeIndex,
    number: safeIndex + 1,
    title: file.title,
    artist: file.artist,
    album: file.album,
    album_artist: file.album_artist,
    cover_url: localCdUrl(file.cover_art_path),
    duration_ms: file.duration_ms,
    start_ms: 0,
    stream_id: 0,
    stream_url: "",
    visualizer_url: localCdUrl(file.file_path),
    path: file.file_path,
  });
  applyCdPlayerState("loading");
  try {
    const ok = await Promise.resolve(bridge.playCdFiles(safeIndex, JSON.stringify(queue)));
    if (!ok) {
      clearCdFileQueue();
      applyCdPlayerState("stopped");
    }
  } catch (_) {
    clearCdFileQueue();
    applyCdPlayerState("stopped");
  }
}

export async function playCdFile(index: number): Promise<void> {
  const state = getCdState();
  if (!state.fileQueueActive || index < 0 || index >= state.fileQueue.length) return;
  const file = state.fileQueue[index];
  applyCdTrack({
    index,
    number: index + 1,
    title: file.title,
    artist: file.artist,
    album: file.album,
    album_artist: file.album_artist,
    cover_url: localCdUrl(file.cover_art_path),
    duration_ms: file.duration_ms,
    start_ms: 0,
    stream_id: 0,
    stream_url: "",
    visualizer_url: localCdUrl(file.file_path),
    path: file.file_path,
  });
  applyCdPlayerState("loading");
  try {
    const ok = await Promise.resolve(bridge.playCdFileIndex(index));
    if (!ok) applyCdPlayerState("stopped");
  } catch (_) {
    applyCdPlayerState("stopped");
  }
}

export function refreshCd(silent = false): Promise<void> {
  if (_refreshing) return Promise.resolve();
  if (!bridge.isReady()) {
    if (!silent) setCdLoading(true);
    return Promise.resolve();
  }
  _refreshing = true;
  if (!silent) setCdLoading(true);
  return new Promise<void>((resolve) => {
    try {
      settle(
        bridge.getCdStatus(getCdState().selectedDevice),
        (raw) => applyCdStatus(raw),
        () => {
          _refreshing = false;
          resolve();
        },
      );
    } catch (e: any) {
      _refreshing = false;
      setCdError(String(e?.message || e));
      resolve();
    }
  });
}

export function lookupCd(discId: string, device = "", force = false): void {
  if (!bridge.isReady() || !discId) return;
  setCdMetadataLoading(true);
  try {
    bridge.lookupCd(discId, device, force);
  } catch (_) {
    setCdMetadataLoading(false);
    return;
  }
  // Safety net: never leave the UI saying "Looking up…" forever.
  setTimeout(() => {
    if (getCdState().metadataLoading) setCdMetadataLoading(false);
  }, 30000);
}

export function selectCdDrive(device: string): void {
  selectCdDevice(device);
  refreshCd();
}

export async function browseCdDevice(): Promise<void> {
  if (!bridge.isReady()) return;
  try {
    const picked = await Promise.resolve(bridge.pickCdDevice());
    const path = String(picked || "").trim();
    if (!path) return;
    selectCdDevice(path);
    refreshCd();
  } catch (_) {
    // Picker cancelled or unavailable.
  }
}

export async function playCd(index = 0): Promise<void> {
  clearCdFileQueue();
  const state = getCdState();
  const drive = state.activeDrive;
  if (!drive || !drive.tracks.length) return;

  if (document.body.classList.contains("radio-active")) {
    try {
      const { stopRadio } = await import("../ui/radio-browser.ts");
      stopRadio();
    } catch (_) {}
  }
  try {
    const ab = await import("./audiobook-queue.ts");
    if (ab.isAudiobookActive()) {
      const actions = await import("./audiobook-queue-actions.ts");
      await actions.stopAudiobook();
    }
  } catch (_) {}

  const meta =
    state.metadata && state.metadata.disc_id === drive.disc_id
      ? state.metadata
      : null;
  const safeIndex = Math.max(0, Math.min(index, drive.tracks.length - 1));
  const track = drive.tracks[safeIndex];
  const trackMeta = meta?.found
    ? meta.tracks[String(track.number)]
    : null;
  applyCdTrack({
    index: safeIndex,
    number: track.number,
    title: trackMeta?.title || track.title || `Track ${track.number}`,
    artist: trackMeta?.artist || meta?.artist || "",
    album: meta?.album || "",
    album_artist: meta?.album_artist || meta?.artist || "",
    cover_url: meta?.cover_url || "",
    duration_ms: track.duration_ms,
    start_ms: 0,
    stream_id: 0,
    stream_url: "",
    visualizer_url: "",
    path: "",
  });
  applyCdPlayerState("loading");

  try {
    const result = bridge.playCd(
      drive.device,
      safeIndex,
      JSON.stringify(drive.tracks),
      JSON.stringify(meta || {}),
    );
    const ok = await Promise.resolve(result);
    if (ok === false) {
      // Some drives need a second open immediately after TOC probing.
      await new Promise((resolve) => setTimeout(resolve, 700));
      const retry = await Promise.resolve(
        bridge.playCd(
          drive.device,
          safeIndex,
          JSON.stringify(drive.tracks),
          JSON.stringify(meta || {}),
        ),
      );
      if (retry === false) applyCdPlayerState("stopped");
    }
  } catch (_) {
    applyCdPlayerState("stopped");
  }
}

export function toggleCdPlay(): void {
  const state = getCdState();
  if (state.playerState === "loading") return;
  if (state.isPlaying || state.playerState === "playing") {
    pauseCd();
  } else if (state.isPaused || state.playerState === "paused") {
    resumeCd();
  } else {
    void playCd(state.currentIndex >= 0 ? state.currentIndex : 0);
  }
}

export function pauseCd(): void {
  if (bridge.isReady()) bridge.cdPause();
  applyCdPlayerState("paused");
}

export function resumeCd(): void {
  if (bridge.isReady()) bridge.cdResume();
  applyCdPlayerState("playing");
}

export function stopCd(): void {
  if (bridge.isReady()) bridge.cdStop();
  applyCdPlayerState("stopped");
}

export function nextCd(): void {
  if (bridge.isReady()) bridge.cdNext();
}

export function prevCd(): void {
  if (bridge.isReady()) bridge.cdPrev();
}

export function seekCd(positionMs: number): void {
  const state = getCdState();
  const duration = state.durationMs;
  const ms = Math.max(0, Math.min(Math.round(positionMs || 0), duration || 0));
  if (bridge.isReady()) bridge.cdSeek(ms);
  applyCdPosition({ position_ms: ms, duration_ms: duration });
}

export function setCdVolume(volume: number): void {
  const v = Math.max(0, Math.min(1, Number(volume) || 0));
  setCdVolumeState(v);
  service.setVolume(v);
}

export function cycleCdRepeat(): void {
  const order = ["off", "one", "all"] as const;
  const current = getCdState().repeat;
  const next = order[(order.indexOf(current) + 1) % order.length];
  if (bridge.isReady()) bridge.cdSetRepeat(next);
  setCdRepeatState(next);
}

export function toggleCdShuffle(): void {
  const next = !getCdState().shuffle;
  if (bridge.isReady()) bridge.cdSetShuffle(next);
  setCdShuffleState(next);
}

export function ejectCd(): void {
  clearCdFileQueue();
  const state = getCdState();
  const device = state.activeDrive?.device || state.selectedDevice;
  if (!device) {
    setCdError("No optical drive selected.");
    return;
  }
  applyCdPlayerState("stopped");
  try {
    settle(bridge.ejectCd(device), (raw) => {
      let result: any = raw;
      if (typeof raw === "string") {
        try {
          result = JSON.parse(raw || "{}");
        } catch (_) {
          result = { ok: false, error: "Could not read the eject response." };
        }
      }
      if (!result || result.ok === false) {
        setCdError(String(result?.error || "Could not eject the disk."));
        return;
      }
      refreshCd();
    });
  } catch (e: any) {
    setCdError(String(e?.message || e));
  }
}

/** Apply asynchronous CD pushes from Python. */
export function watchCdBridge(): () => void {
  const offState = bridge.onCdState((json: string) => applyCdStatus(json));
  const offMetadata = bridge.onCdMetadata((json: string) => {
    applyCdMetadata(json);
    bridge.cdSetMeta(json);
  });
  const offPlayerState = bridge.onCdPlayerState((state: string) =>
    applyCdPlayerState(state),
  );
  const offTrack = bridge.onCdTrackChanged((json: string) => applyCdTrack(json));
  const offPosition = bridge.onCdPositionChanged((json: string) =>
    applyCdPosition(json),
  );
  const offVolume = bridge.onCdVolumeChanged((v: number) => setCdVolumeState(v));
  const offPlayerError = bridge.onCdPlayerError((msg: string) =>
    setCdError(msg || "CD playback failed."),
  );
  const offError = bridge.onCdError((job: string) => {
    if (job === "metadata") setCdMetadataLoading(false);
  });
  return () => {
    offState();
    offMetadata();
    offPlayerState();
    offTrack();
    offPosition();
    offVolume();
    offPlayerError();
    offError();
  };
}
