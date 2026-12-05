// ── Bridge Adapter - translates Python player events into store updates ──
//
// Wires window.bridge.player_event to the player store. Single connection
// at app init. The store is the only thing UI reads.

import * as bridge from "../../bridge.js";
import { setState, getState } from "./store.js";
import { advance, hasUpcoming, setCurrent, getQueueState, isSmartDjEnabled, smartDjRefill, getAllQueueIds, getSmartDjGenre, shuffle as shuffleQueue } from "./queue.js";
import { preloadNextIfPossible } from "./queue-actions.js";
import * as service from "./service.js";
import { isAudiobookActive, advanceChapter } from "./audiobook-queue-actions.ts";
import { getAudiobookState } from "./audiobook-queue.ts";

let _connected = false;
let _skipAutoAdvance = false;
let _lastCountedTrackId: number | null = null;
let _accumulatedMs = 0;

export function skipAutoAdvance(): void {
  _skipAutoAdvance = true;
}

export function resetAutoAdvance(): void {
  _skipAutoAdvance = false;
}

function playItem(item: { file_path: string; artist: string; album: string; cover_art_path: string }): void {
  service.updateTrackMeta(item.artist, item.album);
  service.updateTrackArt(item.cover_art_path);
  service.loadTrack(item.file_path);
  service.play();
}

async function refillSmartDj(seed: { id?: number; file_path?: string }, excludeIds: number[], wasIdle: boolean): Promise<void> {
  import("../../bridge.js").then(b => {
    const genre = getSmartDjGenre();
    const raw = genre
      ? b.getSmartDjByGenre(genre, excludeIds)
      : b.getSmartDj(seed.id ?? 0, excludeIds);
    const promise = raw && typeof raw.then === "function" ? raw : Promise.resolve(raw);
    promise.then((rawStr: string) => {
      try {
        const picks = JSON.parse(rawStr || "[]");
        if (picks.length > 0) {
          const added = smartDjRefill(picks.map((p: any) => ({
            id: p.id,
            file_path: p.file_path || "",
            title: p.title || "",
            artist: p.artist || "",
            album: p.album || "",
            cover_art_path: p.cover_art_path || "",
          })));
          // If the player was idle before refill (no more songs), start the first new one
          if (wasIdle && added.length > 0) {
            const qs = getQueueState();
            if (qs.currentIndex + 1 < qs.items.length) {
              _skipAutoAdvance = true;
              const item = advance();
              if (item) { playItem(item); }
            }
          }
        }
      } catch (_) {}
    });
  });
}

export function connectBridge(): void {
  if (_connected) return;
  if (!bridge.isReady()) {
    document.addEventListener("bridge-ready", connectBridge, { once: true });
    return;
  }
  bridge.onPlayerEvent((name: string, payload: any) => {
    if (!payload) payload = {};
    switch (name) {
      case "position_changed": {
        _skipAutoAdvance = false;
        const prevMs = getState().positionMs;
        const ms = payload.position_ms ?? 0;
        if (ms !== prevMs) {
          setState({ positionMs: ms });

          // Sync visualizer position (conditional - high-frequency event)
          if (document.getElementById('section-visualizer')?.style.display !== 'none') {
            import('../ui/visualizer.ts').then(m => m.onPositionChanged(ms));
          }

          const track = getState().track;
          if (track && track.id != null) {
            const dur = track.durationMs;
            if (dur > 0) {
              // Accumulate forward playback time (ignore seeks).
              // Deltas > 5s are treated as seeks and not counted.
              const delta = ms - prevMs;
              if (delta > 0 && delta < 5000) {
                _accumulatedMs += delta;
              }
              const threshold = dur * 0.5;
              if (_accumulatedMs >= threshold && _lastCountedTrackId !== track.id) {
                _lastCountedTrackId = track.id;
                bridge.recordSongPlay(track.id);
              }
            }
          }
        }
        break;
      }
      case "state_changed": {
        const st = payload.state;
        setState({
          isPlaying: st === "playing",
          isPaused: st === "paused",
          isLoading: st === "loading",
        });

        // Notify visualizer of state change (it checks internally if on visualizer page)
        import('../ui/visualizer.ts').then(m => m.onStateChanged(st));

        if (st === "ended") {
          // On the lyrics editor page, the edited track must stop and rewind
          // rather than advance the queue. Python normally handles this and
          // never emits "ended" for that track; this is a fallback in case it
          // slipped through. Other tracks playing while the editor is open
          // still advance normally.
          const hash = typeof window !== "undefined" ? (window.location.hash || "") : "";
          const editorPath = typeof window !== "undefined"
            ? ((window as any)._nativeAudioPath || "")
            : "";
          const endedPath = getState().track?.path || "";
          const normPath = (p: string) => p.replace(/\\/g, "/").replace(/\/+/g, "/").replace(/\/$/, "");
          if (hash.startsWith("#/editor") && endedPath && editorPath &&
              normPath(endedPath) === normPath(editorPath)) {
            service.stop();
            break;
          }

          // Audiobook auto-advance
          if (isAudiobookActive()) {
            advanceChapter().then(hasMore => {
              if (!hasMore) {
                setState({ isPlaying: false, isPaused: true });
              }
            });
            break;
          }

          // Smart DJ refill - capture state before advance moves the cursor
          let _wasIdle = false;
          const needsRefill = isSmartDjEnabled()
            ? (() => {
                const qs = getQueueState();
                const upcoming = qs.items.length - qs.currentIndex - 1;
                _wasIdle = qs.currentIndex + 1 >= qs.items.length;
                return upcoming < 5;
              })()
            : false;

          if (!_skipAutoAdvance) {
            if (hasUpcoming()) {
              const item = advance();
              if (item) {
                playItem(item);
              } else {
              }
            } else {
              const rm = getState().repeat.mode;
              if (rm === "playlist" && getQueueState().items.length > 0) {
                const item = setCurrent(0);
                if (item) { playItem(item); }
              }
            }
          } else {
          }
          _skipAutoAdvance = false;

          if (needsRefill) {
            const qs = getQueueState();
            let seed: { id?: number; file_path?: string } | null = null;
            if (qs.currentIndex >= 0 && qs.currentIndex < qs.items.length) {
              seed = qs.items[qs.currentIndex];
            } else {
              const track = getState().track;
              if (track) {
                seed = { file_path: track.path, id: undefined };
              }
            }
            if (seed && seed.file_path) {
              refillSmartDj(seed, getAllQueueIds(), _wasIdle);
            }
          }
        }
        break;
      }
      case "track_loaded": {
        _skipAutoAdvance = false;
        _accumulatedMs = 0;
        const prev = getState().track;
        const newPath = payload.path ?? prev?.path ?? "";
        const pathChanged = newPath !== (prev?.path ?? "");
        const loadedQueueItem = getQueueState().items.find(i => i.file_path === newPath) || null;

        // Check audiobook queue first, then music queue for chapter offsets
        let chapterStartMs = 0;
        let chapterDurationMs = 0;
        if (isAudiobookActive()) {
          const abState = getAudiobookState();
          const ch = abState.chapters[abState.currentChapterIndex];
          if (ch) {
            chapterStartMs = ch.start_ms ?? 0;
            chapterDurationMs = ch.duration_ms ?? 0;
          }
        } else {
          const _qs = getQueueState();
          const currentItem = _qs.currentIndex >= 0 ? _qs.items[_qs.currentIndex] : null;
          chapterStartMs = currentItem?.start_ms ?? 0;
          chapterDurationMs = (currentItem?.duration_ms && currentItem.start_ms != null)
              ? currentItem.duration_ms : 0;
        }

        const loadedId = payload.id != null
          ? payload.id
          : (loadedQueueItem
              ? (loadedQueueItem.id ?? 0)
              : (pathChanged ? 0 : (prev?.id ?? null)));

        setState({
          track: {
            id: loadedId,
            path: newPath,
            title: loadedQueueItem?.title || payload.title || (pathChanged ? "" : (prev?.title || "")),
            artist: loadedQueueItem?.artist || payload.artist || (pathChanged ? "" : (prev?.artist || "")),
            album: loadedQueueItem?.album || payload.album || (pathChanged ? "" : (prev?.album || "")),
            artPath: loadedQueueItem?.cover_art_path || payload.cover_art_path || (pathChanged ? "" : (prev?.artPath || "")),
            durationMs: payload.duration_ms ?? 0,
            resumeMs: payload.resume_ms ?? 0,
            chapterStartMs,
            chapterDurationMs,
          },
          isLoading: false,
        });

        // After a swap (or normal load), sync the queue cursor forward to a
        // matching item ONLY when the currently-indexed item doesn't already
        // match the loaded path. Otherwise a backward "previous" to a file
        // that also appears later in the queue (duplicate path) would snap
        // the cursor right back to that later copy.
        const qs = getQueueState();
        const curItem = qs.items[qs.currentIndex];
        if (!curItem || curItem.file_path !== newPath) {
          for (let i = qs.currentIndex + 1; i < qs.items.length; i++) {
            if (qs.items[i]?.file_path === newPath) {
              setCurrent(i);
              break;
            }
          }
        }

        // Notify visualizer of track change (it checks internally if on the visualizer page)
        if (newPath) {
          bridge.getHttpPort().then((port: number) => {
            if (port) {
              import('../ui/visualizer.ts').then(m => m.loadVisualizerTrack(newPath, port));
            }
          });
        }
        // Preload next-next track into standby for continuous gapless chain.
        // Only when the path actually changed (skip duplicate events like duration updates).
        if (newPath !== prev?.path) {
          preloadNextIfPossible();
        }
        break;
      }
      case "error": {
        setState({ error: payload.message ?? "unknown error" });
        console.error("[aria-player] error:", payload.message);
        break;
      }
      case "repeat_mode_changed": {
        const s = getState();
        setState({ repeat: { ...s.repeat, mode: payload.mode ?? "off" } });
        break;
      }
      case "repeat_target_changed": {
        const s = getState();
        setState({ repeat: { ...s.repeat, targetId: payload.target_id ?? null } });
        break;
      }
      case "library_import_done":
        // Background folder import completed - let the UI refresh
        if (typeof document !== "undefined") {
          document.dispatchEvent(new CustomEvent("library-import-done"));
        }
        break;
      case "metadata_progress":
      case "scan_progress":
      case "enhancement_progress":
        if (typeof document !== "undefined") {
          document.dispatchEvent(new CustomEvent("metadata-progress", {
            detail: { current: payload.current, total: payload.total, status: payload.status }
          }));
        }
        break;
      case "cover_art_conflicts":
        if (typeof document !== "undefined") {
          document.dispatchEvent(new CustomEvent("cover-art-conflicts", {
            detail: { conflicts: payload.conflicts || [] }
          }));
        }
        break;
      case "scan_finished":
        if (typeof document !== "undefined") {
          document.dispatchEvent(new CustomEvent("scan-finished", {
            detail: payload || {}
          }));
        }
        break;
      case "missing_metadata_count":
        if (typeof document !== "undefined") {
          document.dispatchEvent(new CustomEvent("missing-metadata-count", {
            detail: { count: payload.count ?? 0 }
          }));
        }
        break;
      case "metadata_absent_changed":
        if (typeof document !== "undefined") {
          document.dispatchEvent(new CustomEvent("metadata-absent-changed", {
            detail: { count: payload.count ?? 0 }
          }));
        }
        break;
      case "audiobooks-changed":
        if (typeof document !== "undefined") {
          document.dispatchEvent(new CustomEvent("audiobooks-changed"));
        }
        break;
      case "ab_position_changed": {
        // Audiobook position update from book mpv
        const abMs = payload.position_ms ?? 0;
        import("./audiobook-queue-actions.ts").then(m => m.updatePosition(abMs));
        break;
      }
      case "ab_state_changed": {
        // Audiobook state update from book mpv - keep the store's isPlaying /
        // mode in sync so MPRIS/widget-initiated pause/play/stop are reflected
        // in the audiobook bar.
        const abState = payload.state ?? "";
        if (abState === "ended") {
          import("./audiobook-queue-actions.ts").then(m => m.advanceChapter());
        } else if (abState === "playing") {
          import("./audiobook-queue.ts").then(m => m.setAudiobookState({ isPlaying: true, mode: "playing" }));
        } else if (abState === "paused") {
          import("./audiobook-queue.ts").then(m => m.setAudiobookState({ isPlaying: false }));
        } else if (abState === "stopped") {
          import("./audiobook-queue.ts").then(m => m.setAudiobookState({ isPlaying: false, mode: "idle" }));
        }
        break;
      }
      case "ab_volume_changed": {
        // Audiobook volume from the book service (in-app or MPRIS-driven).
        const vol = Number(payload.volume ?? 0.5);
        import("./audiobook-queue.ts").then(m => {
          const st = m.getAudiobookState();
          m.setAudiobookState({ volume: vol, lastVolume: vol > 0 ? vol : st.lastVolume });
        });
        break;
      }
      case "ab_rate_changed": {
        // Audiobook speed from the book service (in-app or MPRIS-driven).
        const rate = payload.rate ?? 1;
        import("./audiobook-queue.ts").then(m => m.setAudiobookState({ speed: Number(rate) }));
        break;
      }
      case "player_command": {
        const cmd = payload.command ?? "";
        if (cmd === "next") {
          import("./queue.js").then(m => {
            const qs = getQueueState();
            if (qs.currentIndex + 1 < qs.items.length) {
              const item = m.advance();
              if (item) { import("./service.ts").then(s => s.loadTrack(item.file_path, true)); }
            }
          });
        } else if (cmd === "previous") {
          import("./queue.js").then(m => {
            const item = m.previous();
            if (item) { import("./service.ts").then(s => s.loadTrack(item.file_path, true)); }
          });
        }
        break;
      }
      case "shuffle_command": {
        // MPRIS Shuffle: Aria's shuffle is a one-shot reorder (not a mode),
        // so only react when it's turned on.
        if (payload.enabled) {
          shuffleQueue();
        }
        break;
      }
      case "volume_changed": {
        // Python stores the tapered (sqrt) volume; invert to linear so the
        // app's volume slider keeps its natural position/feel.
        const tapered = payload.volume ?? 0;
        setState({ volume: Math.max(0, Math.min(1, tapered * tapered)) });
        break;
      }
      default:
        break;
    }
  });
  _connected = true;
}

if (typeof window !== "undefined") {
  connectBridge();
}
